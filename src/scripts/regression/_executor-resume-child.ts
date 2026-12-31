/** `executor-resume` 의 자식 — 언제 상대 대화를 이어 쓰고 언제 새로 여는가. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { check, connect, done, home, mock, rt, run, serviceStops, sleep, until, use, wire, writeMockPlugin } from "./_executor-harness.js";
import { createSteeringChannel, UserCancelledError } from "../../core/steering.js";
import { linkProject, unlinkProject } from "../../core/session-projects.js";
import { addMemory, appendApiTurn, getMemory, loadThreadHistoryWithIds, updateMemory } from "../../store/memory.js";
import { saveSession, setThreadArchived } from "../../store/sessions.js";
import { upsertProject } from "../../store/projects.js";
import { resetThreadContext } from "../../store/thread-reset.js";
import { getThreadSummary, upsertThreadSummary } from "../../store/thread-summaries.js";
import { settleThreadCompaction } from "../../core/llm-runtime/adapters/openai-codex-oauth-history.js";
import { __resumeForTest, dropConversation } from "../../core/llm-runtime/adapters/_executor-resume.js";
import type { ExecutorOpenOptions, ExecutorPrompt, ExecutorResult } from "../../core/llm-runtime/executor-registry.js";

const EX = "regr-exec";
writeMockPlugin(EX);
await wire(EX);
const solo = [rt.parseModelSpecList("ex:m1")];
const chainOf = (s: string) => [rt.parseModelSpecList(s)];
const infos: string[] = [];
const realLog = console.log.bind(console);
console.log = (...a: unknown[]) => { const s = a.map(String).join(" "); if (s.startsWith("[executor]")) infos.push(s); else realLog(...a); };
const lastWhy = (): string => infos.at(-1) ?? "";

/** 상대 — 대화마다 받은 글을 전부 기억한다. 표는 «대화:받은 글 수» 이고, 수가 다르면 `stale` 이다. */
const peers = new Map<string, string[]>();
const isSummary = (p: ExecutorPrompt): boolean => p.text.startsWith("다음 대화 조각");
interface Turn { conv: string; resumed: boolean; text: string; opts: ExecutorOpenOptions }
const turns: Turn[] = [];
interface Hooks {
  context?: (n: number) => { first: number; peak: number; last: number } | undefined;
  answer?: (n: number) => string;
  before?: (t: Turn) => Promise<ExecutorResult | void>;
  summary?: (p: ExecutorPrompt) => Promise<ExecutorResult>;
  ticket?: boolean;
  applied?: { model?: string; reasoning?: string };
  stale?: boolean;
  steer?: () => Promise<"sent" | "ended">;
}
let h: Hooks = {};
const SUMMARY = `요약입니다. ${"지금까지의 진행 상황을 정리했습니다. ".repeat(8)}`;
const convOf = new WeakMap<ExecutorOpenOptions, string>();
let made = 0;
use(EX, mock({
  applied: () => h.applied,
  open: async (o) => {
    if (o.resume !== undefined) {
      const [conv, n] = o.resume.split(":") as [string, string];
      if (h.stale === true || peers.get(conv)?.length !== Number(n)) return { ok: false, reason: "stale", detail: "differs" };
      convOf.set(o, conv);
    } else convOf.set(o, `c${++made}`);
    return undefined;
  },
  send: async (p, o) => {
    if (isSummary(p)) return h.summary !== undefined ? h.summary(p) : { ok: true, text: SUMMARY };
    const conv = convOf.get(o)!;
    const got = peers.get(conv) ?? [];
    peers.set(conv, got);
    got.push(p.text);
    const t = { conv, resumed: o.resume !== undefined, text: p.text, opts: o };
    turns.push(t);
    const early = await h.before?.(t);
    if (early !== undefined) return early;
    const n = got.length;
    const context = h.context !== undefined ? h.context(n) : { first: 10_000 + n * 100, peak: 10_050 + n * 100, last: 10_050 + n * 100 };
    return { ok: true, text: h.answer?.(n) ?? `답${turns.length}`, ...(h.ticket === false ? {} : { resume: `${conv}:${got.length}` }), ...(context !== undefined ? { context } : {}) };
  },
  steer: async (p) => { const r = (await h.steer?.()) ?? "sent"; if (r === "sent") peers.get(turns.at(-1)!.conv)!.push(p.text); return r; },
}));
let n = 0;
const thread = (): string => `dashboard:resume-${++n}`;
const seed = (tk: string, talk: [string, string][]): void => {
  const sid = `seed-${tk}`;
  saveSession({ channel: "dashboard" as never, threadKey: tk, claudeSessionId: sid, model: null, systemPromptHash: null });
  for (const [u, a] of talk) appendApiTurn({ channel: "dashboard" as never, threadKey: tk, claudeSessionId: sid, userContent: u, assistantContent: a });
};
type In = Parameters<typeof run>[0];
const say = async (tk: string, text: string, extra: Partial<In> = {}, chain = solo): Promise<Turn> => {
  const r = await run({ text, threadKey: tk, ...extra }, { chain });
  if (r.error !== undefined) throw r.error;
  await settleThreadCompaction(tk);
  return turns.at(-1)!;
};
const count = (texts: string[] | undefined, s: string): number => (texts ?? []).join("\n").split(s).length - 1;

// ── 1. 이어 열기 ──────────────────────────────────────────────────────────────
{
  const tk = thread();
  seed(tk, [["옛질문-A1", "옛답-A2"]]);
  const a = await say(tk, "물음-B1");
  const deadBridge = a.opts.tools!;
  const whyFirst = lastWhy();
  let late: unknown;
  h = { before: async () => { late = await connect(deadBridge).then(() => "붙음", (e: unknown) => String(e)); } };
  const b = await say(tk, "물음-B2");
  h = {};
  const c = await say(tk, "물음-B3");
  check("1 두 번째 메시지부터 같은 상대 대화를 이어 쓴다", !a.resumed && b.resumed && c.resumed && a.conv === b.conv && b.conv === c.conv, [a.conv, b.conv, c.conv, infos.slice(-3)]);
  check("1 이어 쓸 때는 이번 요청만 보낸다 — 이력도 앞 요청도 없다", b.text.includes("물음-B2") && !/옛질문|옛답|물음-B1|이전 대화/.test(b.text) && Buffer.byteLength(b.text) < 5_000, b.text);
  check("1 지침·도구는 이번 턴의 값을 다시 주고 다리의 주소와 토큰은 새것이다", b.opts.system === a.opts.system && b.opts.tools!.url !== deadBridge.url && b.opts.tools!.headers.Authorization !== deadBridge.headers.Authorization && b.opts.tools!.list.length === deadBridge.list.length, b.opts.tools?.url);
  check("1 이어진 턴이 도는 중에도 앞 턴의 다리에는 붙을 수 없다", late !== "붙음", late);
  check("1 이어 썼는지와 새로 연 까닭이 본문 없이 로그에 남는다", whyFirst.includes("새 상대 대화로 시작합니다(이을 대화 없음)") && lastWhy().includes("상대 대화를 이어 썼습니다(앞선 2턴)") && !infos.some((l) => /물음|옛/.test(l)), infos);
  check("1 요청은 «/» 로 시작하지 않고, 앞선 상황과 사용자의 말을 가르는 문장이 앞에 있다", b.text.startsWith("〔이어지는 대화입니다.") && b.text.includes("아래에 없는 것은 끝났거나 해제된 것") && b.text.includes("부탁한 것은 그대로 이어집니다"), b.text.slice(0, 300));
}

{
  // 상대가 알려 준 강도를 기억해도(프로필 화면용) 다음 턴의 구성은 그대로다 — 새 대화가 되지 않고 `open` 에도 실리지 않는다.
  const tk = thread();
  h = { applied: { model: "m1", reasoning: "high" } };
  const a = await say(tk, "강도-1");
  const { modelCapsFor } = await import("../../core/llm-runtime/model-catalog.js");
  const kept = modelCapsFor("ex:m1")?.reasoning;
  const b = await say(tk, "강도-2");
  h = {};
  check("1 기억한 강도는 이어 열기 판정을 바꾸지 않고 요청에도 실리지 않는다", kept === "high" && !a.resumed && b.resumed && a.conv === b.conv && !("reasoning" in b.opts), { kept, conv: [a.conv, b.conv], reasoning: b.opts.reasoning ?? null, why: lastWhy() });
}

// ── 2. 두 번 실리지 않음 ───────────────────────────────────────────────────────
{
  const tk = thread();
  seed(tk, [["표식-01", "표식-02"], ["표식-03", "표식-04"]]);
  await say(tk, "표식-05");
  await say(tk, "표식-06");
  const ch = createSteeringChannel();
  h = { before: async () => { ch.push({ text: "표식-07" } as never); await until(() => count(peers.get(turns.at(-1)!.conv), "표식-07") > 0, 2_000); } };
  const steeredTurn = await say(tk, "표식-08", { steering: ch } as never);
  h = {};
  const after = await say(tk, "표식-09");
  const marks = ["01", "02", "03", "04", "05", "06", "07", "08", "09"].map((m) => count(peers.get(after.conv), `표식-${m}`));
  check("2 상대가 받은 글 전체에서 이력·요청·추가 지시가 저마다 한 번이다", steeredTurn.resumed && after.resumed && marks.every((c) => c === 1), marks);
  h = { stale: true };
  const re = await say(tk, "표식-10");
  h = {};
  const whyStale = infos.at(-1)!;
  const again = await say(tk, "표식-11");
  const marks2 = ["01", "03", "05", "06", "07", "08", "09", "10", "11"].map((m) => count(peers.get(again.conv), `표식-${m}`));
  check("2 이어 열지 못하면 새 대화에 이력을 전부 싣고(한 번씩), 그다음부터 다시 잇는다", !re.resumed && re.conv !== after.conv && again.resumed && marks2.every((c) => c === 1) && whyStale.includes("상대 대화를 확인하지 못함: differs"), { marks2, whyStale });
}

// ── 3. 새 대화가 되는 조건 ─────────────────────────────────────────────────────
{
  const wrong: unknown[] = [];
  /** 두 턴을 이은 뒤 `change` 를 하고 다시 말한다 — 새 대화여야 하고 앞의 말이 모두 실려야 한다. 그다음은 다시 이어진다. */
  const breaks = async (name: string, why: string, change: (tk: string) => unknown, o: { extra?: Partial<In>; chain?: typeof solo; lost?: boolean } = {}): Promise<void> => {
    const tk = thread();
    await say(tk, `첫말-${n}`);
    const two = await say(tk, `둘째말-${n}`);
    await change(tk);
    h = {};
    const t = await say(tk, `셋째말-${n}`, o.extra, o.chain);
    const reason = infos.at(-1)!;
    const next = await say(tk, `넷째말-${n}`, o.extra, o.chain);
    const carried = o.lost === true ? !/첫말|둘째말/.test(t.text) : count([t.text], `첫말-${n}`) === 1 && count([t.text], `둘째말-${n}`) === 1;
    if (!two.resumed || t.resumed || !carried || !reason.includes(why) || !next.resumed || next.conv !== t.conv) wrong.push({ name, two: two.resumed, t: t.resumed, carried, reason, next: next.resumed });
  };
  /** 도중에 끝나지 못한 턴 하나. */
  const broken = async (tk: string, hooks: Hooks, extra: Partial<In> = {}): Promise<void> => { h = hooks; await run({ text: "도중에 끝난 말", threadKey: tk, ...extra }, { chain: solo }); h = {}; };
  await breaks("모델", "구성이 바뀜: 모델", () => {}, { chain: chainOf("ex:m2") });
  await breaks("추론 강도", "구성이 바뀜: 추론 강도", () => {}, { extra: { reasoning: "high" } as never });
  const other = path.join(home, "other");
  mkdirSync(other, { recursive: true });
  await breaks("작업 폴더", "작업 폴더", () => {}, { extra: { cwd: other } });
  await breaks("지침", "구성이 바뀜: 지침", () => writeFileSync(path.join(home, "AGENT.md"), `이름: 새돌쇠-${n}\n`));
  await breaks("도구 목록", "구성이 바뀜: 도구 목록", () => {}, { extra: { sendAttachment: async () => ({ ok: true }) } as never });
  await breaks("다른 모델의 답", "우리 기록과 다름", (tk) => run({ text: "다른 모델에게", threadKey: tk }, { chain: chainOf("anthropic:x") }));
  await breaks("/clear", "우리 기록과 다름", async (tk) => { await sleep(5); resetThreadContext("dashboard" as never, tk); await sleep(5); }, { lost: true });
  await breaks("/compact", "/compact", (tk) => dropConversation("dashboard" as never, tk, "/compact"));
  await breaks("도는 중의 /compact", "/compact", (tk) => broken(tk, { before: async () => dropConversation("dashboard" as never, tk, "/compact") }));
  await breaks("실패", "앞 턴이 답을 마치지 못했거나", (tk) => broken(tk, { before: async () => ({ ok: false, reason: "failed", detail: "x" }) }));
  const stop = new AbortController();
  await breaks("취소", "앞 턴이 답을 마치지 못했거나", (tk) => broken(tk, { before: async () => { stop.abort(new UserCancelledError()); await sleep(20); } }, { abortSignal: stop.signal }));
  await breaks("저장되지 않은 조용한 턴", "우리 기록과 다름", (tk) => broken(tk, { answer: () => "" }));
  await breaks("조용한 턴 뒤 다른 모델의 답", "우리 기록과 다름", async (tk) => { await broken(tk, { answer: () => "" }); await run({ text: "다른 모델에게", threadKey: tk }, { chain: chainOf("anthropic:x") }); });
  await breaks("오래 쉼", "오래 쉼", () => __resumeForTest.age(46 * 60_000));
  await breaks("재시작", "이을 대화 없음", () => __resumeForTest.clear());
  await breaks("메모리 추가", "메모리", () => addMemory({ type: "project", name: `resume-note-${n}`, description: "메모", body: "옛 값" }));
  addMemory({ type: "project", name: "resume-body", description: "메모", body: "옛 값" });
  await breaks("메모리 본문만 수정", "구성이 바뀜: 메모리", async () => { await sleep(5); updateMemory("resume-body", { body: "새 값" }); });
  await breaks("턴을 준비하는 사이의 메모리 수정", "구성이 바뀜: 메모리", async (tk) => { const t = run({ text: "준비 중", threadKey: tk }, { chain: solo }); await new Promise((r) => setImmediate(r)); updateMemory("resume-body", { body: `그 사이 값 ${n}` }); await t; });
  const twice = (v: { first: number; peak: number; last: number }) => async (tk: string): Promise<void> => { h = { context: () => v }; await say(tk, "커지는 말"); };
  await breaks("처음의 3배를 넘음", "커짐(10100→30400토큰)", twice({ first: 10_300, peak: 30_400, last: 30_400 }));
  await breaks("턴 안의 압축", "스스로 압축함", twice({ first: 10_300, peak: 25_000, last: 12_000 }));
  await breaks("턴 사이의 압축", "스스로 압축함", twice({ first: 4_000, peak: 4_100, last: 4_100 }));
  await breaks("크기를 모름", "크기를 모름", async (tk) => { h = { context: () => undefined }; await say(tk, "모르는 말"); });
  await breaks("받았는지 모르는 추가 지시", "추가 지시가 전달됐는지 모름", async (tk) => {
    const ch = createSteeringChannel();
    let tried = false;
    h = { before: async () => { ch.push({ text: "사라진 말" } as never); await until(() => tried, 2_000); await sleep(10); }, steer: async () => { tried = true; throw new Error("pipe"); } };
    await say(tk, "추가 지시가 있는 말", { steering: ch } as never);
  });
  check("3 새 대화가 되는 조건 23가지: 까닭이 로그에 있고, 앞의 말이 모두 실리고, 그다음부터 다시 이어진다", wrong.length === 0, wrong);

  // 큰 대화의 절대 상한 — 이미 크게 열린 대화는 3배까지 두지 않는다.
  const tk = thread();
  h = { context: (k) => ({ first: k === 1 ? 90_000 : 199_500, peak: 201_000, last: k === 1 ? 199_000 : 201_000 }) };
  const seen = [(await say(tk, "a")).resumed, (await say(tk, "b")).resumed, (await say(tk, "c")).resumed];
  h = {};
  check("3 처음 크기와 상관없이 20만 토큰을 넘으면 새 대화다", seen.join() === "false,true,false" && lastWhy().includes("커짐(90000→201000토큰)"), { seen, infos: infos.slice(-3) });
}
{
  // 마지막 턴은 그대로인데 그 앞의 기록이 달라졌다.
  const tk = thread();
  for (const t of ["지울 말", "남길 말"]) await say(tk, t);
  const c = new (await import("better-sqlite3")).default(path.join(home, "data", "tiguclaw.db"));
  const gone = c.prepare("DELETE FROM transcripts WHERE role = 'user' AND content LIKE '%지울 말%'").run().changes;
  c.close();
  const t = await say(tk, "지운 뒤의 말");
  check("3 앞선 기록 하나만 달라져도 새 대화다", gone === 1 && !t.resumed && !t.text.includes("지울 말") && lastWhy().includes("우리 기록과 다름"), { gone, why: lastWhy() });
}
{
  // 끊지 않는 변화와 최신 값.
  const tk = thread();
  await say(tk, "하나");
  setThreadArchived(tk, Date.now());
  setThreadArchived(tk, null);
  const kept = await say(tk, "둘");
  const dir = path.join(home, "proj-x");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "PROJECT.md"), "---\nname: proj-x\ndescription: d\nstatus: active\n---\n");
  upsertProject({ path: dir, name: "proj-x", description: "d", status: "active" } as never);
  const linked = linkProject(tk, dir);
  const withLink = await say(tk, "셋");
  if (linked.ok) unlinkProject(tk, dir);
  const without = await say(tk, "넷");
  getMemory("resume-body");
  const read = await say(tk, "다섯");
  check("3 보관·복원과 메모리 읽기는 끊지 않는다", kept.resumed && read.resumed, [kept.resumed, read.resumed, infos.slice(-2)]);
  check("3 프로젝트 연결·해제는 끊지 않고, 이번 요청에 지금 상태만 실린다", linked.ok && withLink.resumed && withLink.text.includes("proj-x") && without.resumed && !without.text.includes("proj-x"), { linked, a: withLink.resumed, b: without.resumed, t: without.text.slice(0, 600) });
}

{
  // 채널마다 다른 상황 안내(대시보드에만 실리는 파일 링크 지침 등)는 턴마다 보내는 글에 있다 — 지침이 아니라 끊지 않고, 어느 채널에서 말해도 한 대화다.
  const tk = thread();
  const at = { channel: "http-bridge", sessionChannel: "http-bridge" } as never;
  const a = await say(tk, "대시보드에서 하나", at);
  const b = await say(tk, "대시보드에서 둘", at);
  const c = await say(tk, "텔레그램에서 셋", { channel: "telegram", sessionChannel: "http-bridge" } as never);
  const d = await say(tk, "대시보드에서 넷", at);
  const link = (t: Turn): boolean => t.text.includes("](</전체 경로>)");
  check("3 파일 링크 지침은 매 턴의 글에만 있어 대시보드 대화가 이어지고, 텔레그램에서 이어 말해도 같은 대화다", b.resumed && c.resumed && d.resumed && new Set([a, b, c, d].map((t) => t.conv)).size === 1 && link(a) && link(b) && !link(c) && link(d) && !a.opts.system.includes("](</전체 경로>)"), [a, b, c, d].map((t) => [t.conv, t.resumed, link(t)]));
}

// ── 4. 요약 ───────────────────────────────────────────────────────────────────
{
  const tk = thread();
  const long = (k: number): string => `긴답${k}-끝 ${"가나다라마 ".repeat(1_500)}`;
  let sums = 0;
  let release: () => void = () => {};
  h = { answer: (k) => long(k), summary: async () => { sums += 1; if (sums === 1) await new Promise<void>((r) => { release = r; }); return { ok: true, text: `${SUMMARY} 요약표식-${sums}` }; } };
  const got: Turn[] = [];
  for (let k = 0; k < 4 && sums === 0; k += 1) { await run({ text: `긴물음-${k}`, threadKey: tk }, { chain: solo }); got.push(turns.at(-1)!); await sleep(50); }
  const t0 = Date.now();
  await run({ text: "요약이 도는 중의 말", threadKey: tk }, { chain: solo });
  const during = turns.at(-1)!;
  const waited = Date.now() - t0;
  const stillFolding = getThreadSummary(tk) === undefined;
  release();
  await settleThreadCompaction(tk);
  const next = await say(tk, "요약 뒤의 말");
  check("4 답한 뒤 요약이 도는 동안에도 기다리지 않고 이어 쓴다", sums > 0 && during.resumed && stillFolding && waited < 3_000, { sums, resumed: during.resumed, stillFolding, waited });
  check("4 요약이 생겨도 이어진다", getThreadSummary(tk) !== undefined && next.resumed && next.conv === got[0]!.conv, infos.slice(-1));
  const foldedAt = getThreadSummary(tk)!.compactedThrough;
  for (let k = 0; k < 4; k += 1) await say(tk, `더 긴물음-${k}`);
  check("4 이어 쓰는 동안에도 답한 뒤 접기는 계속 돈다", getThreadSummary(tk)!.compactedThrough > foldedAt, [foldedAt, getThreadSummary(tk)!.compactedThrough]);
  h = { ...h, stale: true };
  const fresh = await say(tk, "새 대화의 말");
  h = {};
  check("4 새 대화를 열면 요약과 요약 뒤 원문으로 시작한다", !fresh.resumed && fresh.text.includes("요약표식-") && fresh.text.includes("## 이전 대화") && !fresh.text.includes("긴물음-0\n"), fresh.text.slice(0, 400));
}
{
  // 다 못 싣고 연 대화 — 정리되지 않는 동안엔 그대로 잇고, 정리돼 이제 들어가면 **한 번만** 새로 연다(2026-12-25).
  const tk = thread();
  seed(tk, Array.from({ length: 24 }, (_, i) => [`묵은말${i} ${"가나다라마 ".repeat(700)}`, `묵은답${i} ${"가나다라마 ".repeat(700)}`] as [string, string]));
  h = { summary: async () => ({ ok: false, reason: "failed", detail: "x" }) };
  const a = await say(tk, "하나");
  const b = await say(tk, "둘");
  h = { summary: async () => ({ ok: true, text: `${SUMMARY} 정리표식` }) };
  const c = await say(tk, "셋");
  const d = await say(tk, "넷");
  const why = lastWhy();
  const e = await say(tk, "다섯");
  const f = await say(tk, "여섯");
  h = {};
  check("4 요약이 실패해도 최근 이력으로 답하고, 정리되지 않은 동안엔 매번 다시 열지 않고 그대로 잇는다", a.text.includes("길이 때문에 이번 입력에서") && a.text.includes("묵은말0 ") && a.text.includes("묵은답23") && !a.resumed && b.resumed && c.resumed && c.conv === a.conv, [a, b, c].map((t) => [t.conv, t.resumed]));
  check("4 정리가 끝나 빠졌던 이력이 들어가면 한 번만 새로 열고(요약·그 사이의 말 포함), 그 뒤로는 계속 잇는다", !d.resumed && why.includes("빠졌던 이력이 정리돼 이제 들어감") && d.text.includes("정리표식") && ["하나", "둘", "셋"].every((m) => d.text.includes(m)) && !d.text.includes("길이 때문에") && e.resumed && f.resumed && f.conv === d.conv, { why, seen: [d, e, f].map((t) => [t.conv, t.resumed]) });
}
{
  // 덜 빠지게 됐을 때마다 — 통째로 빠짐·요약 생략(2) → 가운데만 생략(1) → 없음(0).
  const big = `긴말-머리 ${"바".repeat(70_000)} 긴말-꼬리`;
  const olds = Array.from({ length: 24 }, (_, i) => [`묵은말${i} ${"가나다라마 ".repeat(700)}`, `묵은답${i} ${"가나다라마 ".repeat(700)}`] as [string, string]);
  /** 심은 대화를 열어 한 번 잇고, 요약을 놓은 뒤(까지 접음) 다시 말한다 — 새로 여나. */
  const steps = async (talk: [string, string][], first: string | undefined, puts: [string, (ids: number[]) => number][], secondAnswer?: string): Promise<boolean[]> => {
    const tk = thread();
    seed(tk, talk);
    if (first !== undefined) upsertThreadSummary({ threadKey: tk, summary: first, compactedThrough: 0 });
    h = { summary: async () => ({ ok: false, reason: "failed", detail: "x" }) };
    const got = [await say(tk, "하나")];
    if (secondAnswer !== undefined) h = { ...h, answer: () => secondAnswer };
    got.push(await say(tk, "둘"));
    h = { summary: h.summary! };
    for (const [summary, upTo] of puts) { upsertThreadSummary({ threadKey: tk, summary, compactedThrough: upTo(loadThreadHistoryWithIds("dashboard" as never, tk).map((t) => t.id)) }); got.push(await say(tk, "또"), await say(tk, "또또")); }
    h = {};
    return got.map((t) => t.resumed);
  };
  const all = (ids: number[]): number => ids.at(-1)!;
  const seen = {
    "통째로 → 가운데만": await steps(olds, undefined, [[SUMMARY, (ids) => ids.at(-3)!]], big),
    "가운데만 → 없음": await steps([[big, "짧은 답"]], undefined, [[SUMMARY, all]]),
    "요약 생략 → 없음": await steps([["짧은 질문", "짧은 답"]], `요약머리 ${"사".repeat(70_000)}`, [[SUMMARY, all]]),
  };
  check("4 빠진 정도가 낮아질 때마다 한 번 새로 열어 채운다(통째로 빠짐·요약 생략 → 가운데만 → 없음)",
    seen["통째로 → 가운데만"].join() === "false,true,false,true" && seen["가운데만 → 없음"].join() === "false,true,false,true" && seen["요약 생략 → 없음"].join() === "false,true,false,true", seen);
}
{
  // 도구 기록이 자리보다 많으면 빠진 수를 적는다.
  const { assembleExecutorPrompt } = await import("../../core/llm-runtime/adapters/_executor-prompt.js");
  const items = Array.from({ length: 200 }, (_, k) => [{ seq: k * 2, item: { type: "function_call" as const, call_id: `c${k}`, name: "Read", arguments: "{}" } }, { seq: k * 2 + 1, item: { type: "function_call_output" as const, call_id: `c${k}`, output: "나".repeat(1_500) } }]).flat();
  const built = assembleExecutorPrompt({ current: "q", summary: "", promptBytes: 180_000, turns: [{ id: 1, role: "user", content: "u" }, { id: 2, role: "assistant", content: "a", foldItems: items }] })!;
  const shown = built.text.split("[도구] ").length - 1;
  // 작업 중 추가 지시는 사용자의 말이다 — 도구 기록에 밀려나지 않고, 끝내 못 실으면 «줄었다» 로 알려 그 대화를 잇지 않게 한다.
  const told = (text: string) => assembleExecutorPrompt({ current: "q", summary: "", promptBytes: 180_000, turns: [{ id: 2, role: "assistant", content: "a", foldItems: [{ seq: 900, item: { role: "user" as const, text } }, ...items] as never }] })!;
  const [kept, lost] = [told(`표식-지시${"하".repeat(2_500)}`), told(`긴지시-머리${"하".repeat(70_000)}긴지시-꼬리`)];
  check("4 추가 지시는 도구 기록보다 먼저 싣고, 다 못 실으면 앞·뒤를 남기고 줄인 것으로 센다", kept.text.includes("추가 지시] 표식-지시") && kept.text.indexOf("표식-지시") < kept.text.indexOf("[도구]") && kept.clippedTurns === 0 && lost.clippedTurns === 1 && lost.text.includes("긴지시-머리") && lost.text.includes("긴지시-꼬리") && lost.text.includes("(앞선 대화 1개는 길이 때문에") && !kept.text.includes("길이 때문에 이번 입력에서") && Buffer.byteLength(lost.text) <= 180_000, [kept.clippedTurns, lost.clippedTurns]);
  const small = assembleExecutorPrompt({ current: "q", summary: "", promptBytes: 180_000, turns: [{ id: 2, role: "assistant", content: "a", foldItems: items.slice(0, 4) }] })!;
  check("4 자리가 모자라 빠진 도구 기록은 개수를 적고, 다 실렸으면 적지 않는다", shown > 10 && built.text.includes(`(앞선 도구 기록 ${200 - shown}개가 길이 때문에 빠졌습니다)`) && Buffer.byteLength(built.text) <= 180_000 && !small.text.includes("도구 기록"), { shown, bytes: Buffer.byteLength(built.text) });
}

// ── 5. 섞이지 않음 · 대상 ──────────────────────────────────────────────────────
{
  const [x, y] = [thread(), thread()];
  const first = await Promise.all([run({ text: "엑스-1", threadKey: x }, { chain: solo }), run({ text: "와이-1", threadKey: y }, { chain: solo })]);
  await Promise.all([run({ text: "엑스-2", threadKey: x }, { chain: solo }), run({ text: "와이-2", threadKey: y }, { chain: solo })]);
  await run({ text: "엑스-3", threadKey: x }, { chain: solo });
  await run({ text: "와이-3", threadKey: y }, { chain: solo });
  const convs = [...peers.entries()].filter(([, t]) => /엑스-|와이-/.test(t.join()));
  check("5 두 대화를 나란히·번갈아 돌려도 섞이지 않는다", first.every((r) => r.error === undefined) && convs.length === 2 && convs.every(([, t]) => t.length === 3 && !(/엑스-/.test(t.join()) && /와이-/.test(t.join()))), convs.map(([c, t]) => [c, t.length]));

  const tk = thread();
  await say(tk, "밑말");
  let inside = 0;
  h = { before: async () => { inside += 1; await until(() => inside === 2, 2_000); } };
  const from = turns.length;
  await Promise.all([run({ text: "동시-1", threadKey: tk }, { chain: solo }), run({ text: "동시-2", threadKey: tk }, { chain: solo })]);
  h = {};
  const pair = turns.slice(from);
  const later = await say(tk, "나중말");
  check("5 같은 대화의 동시 턴은 하나만 잇고, 다음 턴은 둘을 모두 담은 새 대화다", pair.filter((t) => t.resumed).length === 1 && !later.resumed && ["밑말", "동시-1", "동시-2"].every((m) => count([later.text], m) === 1), { pair: pair.map((t) => t.resumed), later: later.resumed });
}
{
  const wrong: unknown[] = [];
  const never = async (name: string, tk: string, extra: Partial<In>): Promise<void> => {
    const from = turns.length;
    await run({ text: "가", threadKey: tk, ...extra }, { chain: solo });
    await run({ text: "나", threadKey: tk, ...extra }, { chain: solo });
    const got = turns.slice(from);
    if (got.length !== 2 || got.some((t) => t.resumed)) wrong.push({ name, got: got.map((t) => t.resumed) });
  };
  const size = __resumeForTest.size();
  const before = infos.length;
  await never("서브에이전트", "agent:job-1", { subagentDepth: 1 });
  await never("매니저", "worker:job-1", { workerDepth: 1 });
  await never("스케줄 전용 대화", "scheduler:1", {});
  await never("내부 호출", thread(), { internal: true });
  await never("도구 없는 호출", thread(), { toolPolicy: { mode: "none" } } as never);
  check("5 매니저·서브에이전트·스케줄·내부·도구 없는 호출은 잇지도 적지도 않는다", wrong.length === 0 && __resumeForTest.size() === size && infos.length === before, { wrong, d: __resumeForTest.size() - size, infos: infos.slice(before) });
  h = { ticket: false };
  const plain = thread();
  await say(plain, "가");
  const b = await say(plain, "나");
  h = {};
  check("5 표를 내지 않는 실행기는 지금처럼 매번 전부 받는다", !b.resumed && lastWhy().includes("표를 내지 않음") && b.text.includes("〔이전 대화 기록") && count([b.text], "가\n") >= 1, b.text.slice(0, 200));
}
{
  // 껐다 켜면 새 등록이다.
  const tk = thread();
  await say(tk, "가");
  for (const s of serviceStops.splice(0)) await s.stop();
  await wire(EX);
  const t = await say(tk, "나");
  check("5 플러그인을 껐다 켜면 새 대화다", !t.resumed && lastWhy().includes("실행기가 다시 켜짐"), lastWhy());
}
done();
