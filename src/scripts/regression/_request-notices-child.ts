/**
 * `request-notices-survive-fallback` 의 자식 — 실제 `runRegionA` 의 풀 폴백으로 네 실행 경로를 돌리고, 나간 요청마다 직전 질문과 재전달 안내를 센다.
 *  실패는 «요청을 받은 뒤» 경계에서 낸다(도구 실행 0 → 폴백 허용). 외부 실행기는 넘긴 뒤엔 폴백하지 않는 계약이라 «열리지 않음» 으로 넘긴다.
 */
import type { RecoveryNotice } from "../../core/job-report-delivery.js";
import { check, done, home, mock, rt, settings, use } from "./_executor-harness.js";
import { codexFetch, hooks, loseReport, PATHS, prepareOnce, QUESTION, RECOVERY, seen, wireLog, type Sent } from "./_adapter-wire.js";
import type { RegionASdkInput } from "../../core/llm-runtime/types.js";

const { rememberPendingOptions } = await import("../../core/pending-options.js");
const { attachRecoveryNotice, recoverUndeliveredNotices, returnRecoveryNotice } = await import("../../core/job-report-delivery.js");
const { takeOnceNotices } = await import("../../core/prompt-assembly.js");
const { buildReinjectMessage } = await import("../../core/steering.js");
const { route } = await import("../../core/router.js");
const { markToolDispatch } = await import("../../core/llm-runtime/replay-safety.js");
settings();
globalThis.fetch = codexFetch as never;

type Path = "claude" | "codex" | "openai" | "executor";
const SPEC: Record<Path, { adapter: string; provider: string; model: string }> = {
  claude: { adapter: "claude", provider: "anthropic", model: "claude-opus-5-6" },
  codex: { adapter: "codex-oauth", provider: "codex", model: "gpt-6-sol" },
  openai: { adapter: "openai", provider: "openai", model: "gpt-regression" },
  executor: { adapter: "plugin:regr-exec", provider: "ex", model: "m1" },
};
const pathOf = (adapter: string): Path => (Object.keys(SPEC) as Path[]).find((p) => SPEC[p].adapter === adapter)!;
/** 어댑터를 부르기 직전 — 아래 «도구가 이미 돌았다» 검사만 쓴다. */
let beforeAdapter: ((p: Path, i: RegionASdkInput) => void) | undefined;
rt.__setAdapterForTest(async (a, i) => { const p = pathOf(a); beforeAdapter?.(p, i); return (await PATHS[p]!(i)) as never; });

const human = (threadKey: string, extra: Partial<RegionASdkInput> = {}): RegionASdkInput => ({ text: "해줘", threadKey, channel: "http-bridge", channelAddress: threadKey, cwd: home, ...extra } as RegionASdkInput);
/** 요청 하나를 그 순서의 후보로. 오류는 글로 돌려준다. `pools` 면 풀을 후보마다 하나씩(풀 사이 폴백). */
const ask = async (i: RegionASdkInput, order: Path[], pools = false): Promise<string> => {
  const specs = order.map((p) => SPEC[p]);
  try { await rt.runRegionA(i, (pools ? { chain: specs.map((s) => [s]) } : { chain: [specs] }) as never); return ""; } catch (e) { return `${(e as Error).name}: ${(e as Error).message}`; }
};
const times = (t: string, n: string): number => t.split(n).length - 1;
/** 요청별 «질문/복구» — **이번 사용자 턴**에 실린 횟수(지난 턴의 글은 이력으로 그대로 재생된다). 시스템 글에 있으면 `!` 를 붙인다. */
const tally = (log: Sent[] = wireLog): string => log.map((s) => `${s.path}:${times(s.turn, QUESTION)}/${times(s.turn, RECOVERY)}${times(s.sys, QUESTION) + times(s.sys, RECOVERY) > 0 ? "!" : ""}`).join(" ");
const failAt = (...paths: Path[]): void => { hooks.afterSent = (s) => { if (paths.includes(s.path as Path)) throw new Error("regression boundary failure"); }; };
const reset = (): void => { wireLog.length = 0; hooks.afterSent = undefined; beforeAdapter = undefined; };
let n = 0;
const fresh = async (): Promise<string> => { reset(); const s = `dashboard:regr-rn-${++n}`; await prepareOnce(s); return s; };
/** 그 대화의 다음 요청 — 앞 요청의 안내가 남았나. */
const next = async (s: string, p: Path = "codex"): Promise<string> => { reset(); await ask(human(s), [p]); return tally(); };

// ── 폴백 ──
for (const [a, b] of [["codex", "claude"], ["claude", "codex"], ["openai", "codex"], ["codex", "openai"], ["codex", "executor"]] as [Path, Path][]) {
  const s = await fresh(); failAt(a);
  const err = await ask(human(s), [a, b]);
  const got = tally();
  check(`${a}→${b}: 두 요청이 직전 질문과 재전달 안내를 각각 한 번 받는다`, err === "" && got === `${a}:1/1 ${b}:1/1`, { got, err });
  const after = await next(s);
  check(`${a}→${b}: 끝난 뒤 별도 요청에는 이전 안내가 없다`, after === "codex:0/0", after);
}
{
  const s = await fresh(); use("regr-exec", mock({ open: async () => ({ ok: false, reason: "failed", detail: "열리지 않음" }) }));
  const err = await ask(human(s), ["executor", "codex"]); const got = tally(); use("regr-exec", seen);
  check("executor→codex: 실행기가 열리지 않으면 이어받은 모델이 두 안내를 한 번 받는다", err === "" && got === "codex:1/1", { got, err });
}
{
  const s = await fresh(); failAt("codex", "openai");
  const err = await ask(human(s), ["codex", "openai", "claude"]);
  check("세 번째 후보까지 넘어가도 모두 한 번씩 받는다", err === "" && tally() === "codex:1/1 openai:1/1 claude:1/1", { got: tally(), err });
}
{
  const s = await fresh(); hooks.afterSent = (x) => { if (x.path === "codex") throw new Error("The model `gpt-6-sol` does not exist (model_not_found)"); };
  const err = await ask(human(s), ["codex", "claude"], true);
  check("요청 풀이 통째로 막혀 다음 풀로 넘어가도 같다", err === "" && tally() === "codex:1/1 claude:1/1", { got: tally(), err });
}

// ── 끝난 요청의 안내는 남지 않는다 ──
{
  const s = await fresh(); failAt("codex", "claude");
  const err = await ask(human(s), ["codex", "claude"]); const got = tally();
  const after = await next(s);
  check("전부 실패: 시도마다 한 번, 별도 요청에는 0번", err !== "" && got === "codex:1/1 claude:1/1" && after === "codex:0/0", { got, err, after });
}
{
  const s = await fresh(); const ac = new AbortController();
  hooks.afterSent = () => { const e = new Error("stop"); e.name = "UserCancelledError"; ac.abort(e); throw e; };
  const err = await ask(human(s, { abortSignal: ac.signal }), ["codex", "claude"]); const got = tally();
  const after = await next(s, "claude");
  check("취소: 다음 후보로 가지 않고, 별도 요청에는 0번", err !== "" && got === "codex:1/1" && after === "claude:0/0", { got, err, after });
}
{
  const s = await fresh(); const ac = new AbortController(); ac.abort(new Error("시작 전 취소"));
  const err = await ask(human(s, { abortSignal: ac.signal }), ["codex"]); const after = await next(s, "claude");
  check("보내기 전에 끊긴 요청의 안내도 별도 요청에 따라붙지 않는다", err !== "" && after === "claude:0/0", { err, after });
}

// ── 섞이지 않는다 ──
{
  const a = await fresh(); const b = `dashboard:regr-rn-${++n}`;
  rememberPendingOptions(b, "다른 대화의 질문", ["다"]);
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); let arrived!: () => void; const first = new Promise<void>((r) => { arrived = r; });
  let held = false;
  hooks.afterSent = async (s) => { if (!held && s.path === "openai") { held = true; arrived(); await gate; throw new Error("regression boundary failure"); } };
  const pa = ask(human(a), ["openai", "codex"]); await first;
  const errB = await ask(human(b), ["codex"]); const mine = wireLog.splice(1);
  // 같은 대화의 겹친 요청 — 앞 요청이 떠 있는 동안 새로 놓인 질문은 새 요청 것이다.
  rememberPendingOptions(a, "겹친 요청의 질문", ["라"]);
  const errC = await ask(human(a), ["codex"]); const overlap = wireLog.splice(1);
  release(); const errA = await pa;
  check("동시에 도는 다른 대화는 자기 안내만 받는다", errB === "" && tally(mine) === "codex:0/0" && times(mine[0]?.turn ?? "", "다른 대화의 질문") === 1, { got: tally(mine), errB });
  check("같은 대화의 겹친 요청도 자기 질문만 받고, 먼저 떠난 요청의 폴백은 처음 안내를 그대로 쓴다", errA === "" && errC === "" && tally(overlap) === "codex:0/0" && times(overlap[0]?.turn ?? "", "겹친 요청의 질문") === 1 && tally() === "openai:1/1 codex:1/1" && wireLog.every((s) => !s.turn.includes("겹친 요청의 질문")), { a: tally(), c: tally(overlap), errA, errC });
}
{
  const s = await fresh(); failAt("codex"); const inner = hooks.afterSent!;
  hooks.afterSent = (x) => { if (x.path === "codex") rememberPendingOptions(s, "도중에 새로 물은 것", ["마"]); return inner(x); };
  await ask(human(s), ["codex", "claude"]); const during = wireLog.some((x) => x.turn.includes("도중에 새로 물은 것")); const got = tally();
  await next(s);
  check("시도 도중 새로 놓인 질문은 그 요청의 폴백이 아니라 다음 요청이 받는다", !during && got === "codex:1/1 claude:1/1" && times(wireLog[0]?.turn ?? "", "도중에 새로 물은 것") === 1, { got, during, next: wireLog[0]?.turn.slice(0, 600) });
}

// ── 회수 안내는 그것을 회수한 메시지의 것이다 — 진입점과 같은 순서(회수 → 줄 서며 싣기 → 차례)로 실제 함수를 부른다 ──
{
  const s = `dashboard:regr-rn-${++n}`; reset();
  const { recordChatMessage } = await import("../../store/chat-log.js"); recordChatMessage({ ts: Date.now(), threadKey: s, channel: "http-bridge", role: "user", text: "안녕" } as never);
  const arrive = (label: string, queue = true): { recoveryNotice?: RecoveryNotice } & Record<string, unknown> => {
    loseReport(s, label); const m = { channel: "http-bridge", threadKey: s, channelAddress: s, text: label } as { channel: string; threadKey: string; channelAddress: string; recoveryNotice?: RecoveryNotice };
    void recoverUndeliveredNotices(m); if (queue) attachRecoveryNotice(m); return m as never;
  };
  const carry = (m: { recoveryNotice?: RecoveryNotice }): Partial<RegionASdkInput> => (m.recoveryNotice !== undefined ? { recoveryNotice: m.recoveryNotice } : {});
  const a = arrive("앞 메시지의 일"); const b = arrive("뒤 메시지의 일"); // 앞 메시지는 아직 시작 훅을 기다린다
  failAt("codex"); const errA = await ask(human(s, carry(a)), ["codex", "claude"]); const sentA = wireLog.splice(0).map((x) => x.turn);
  reset(); const errB = await ask(human(s, carry(b)), ["codex"]); const sentB = wireLog.map((x) => x.turn);
  check("같은 대화에 겹쳐 온 두 메시지는 자기가 회수한 보고의 안내만 받고, 폴백도 그대로다", errA === "" && errB === "" && sentA.length === 2 && sentA.every((t) => times(t, "앞 메시지의 일") === 1 && !t.includes("뒤 메시지의 일")) && sentB.length === 1 && times(sentB[0]!, "뒤 메시지의 일") === 1 && !sentB[0]!.includes("앞 메시지의 일"), { errA, errB, a: sentA.map((t) => t.slice(0, 500)), b: sentB.map((t) => t.slice(0, 500)) });

  const steered = arrive("끼워 넣은 말의 일", false); const got = await next(s);
  check("도는 턴에 끼워진 메시지가 회수한 안내는 종전대로 다음 턴이 받는다", steered.recoveryNotice === undefined && got === "codex:0/1", got);

  // 시작 훅을 기다리다 멈춘 요청 — 진입점의 그 출구가 부르는 것과 같은 호출(자리는 `request-notices-survive-fallback.ts` 가 본다).
  rememberPendingOptions(s, QUESTION, ["가"]); const c = arrive("멈춘 메시지의 일"); const d = arrive("그 뒤 메시지의 일");
  takeOnceNotices({ threadKey: s, ...carry(c) }); reset(); await ask(human(s, carry(d)), ["codex"]); const afterStop = wireLog[0]?.turn ?? "";
  check("시작 전에 멈춘 요청의 안내는 다음 요청에 없고, 뒤 메시지의 안내는 남는다", times(afterStop, QUESTION) === 0 && !afterStop.includes("멈춘 메시지의 일") && times(afterStop, "그 뒤 메시지의 일") === 1, afterStop.slice(0, 600));

  const e = arrive("훅이 막은 메시지의 일"); returnRecoveryNotice(e as never); const back = await next(s);
  check("훅이 막아 모델에 닿지 않은 메시지의 안내는 다음 요청이 받는다", back === "codex:0/1", back);

  // 훅이 막아 돌려놓은 것 위에 새 회수가 온다 · 이미 자기 것을 들고 줄 선 뒤 메시지가 있다
  const f = arrive("막힌 일 하나"); returnRecoveryNotice(f as never); const g = arrive("새로 회수한 일"); reset(); await ask(human(s, carry(g)), ["codex"]); const both = wireLog[0]?.turn ?? "";
  check("돌려놓은 안내 뒤에 새 회수가 와도 덮이지 않고 한 줄로 함께 간다", times(both, "막힌 일 하나") === 1 && times(both, "새로 회수한 일") === 1 && times(both, "앞서 전달되지 못한 작업 보고") === 1, both.slice(0, 600));
  const h = arrive("먼저 막힌 일"); const k = arrive("이미 줄 선 말의 일"); returnRecoveryNotice(h as never); reset(); await ask(human(s, carry(k)), ["codex"]); const held = wireLog[0]?.turn ?? ""; const rest = await next(s);
  check("뒤 메시지가 자기 안내를 들고 줄 선 사이 앞 메시지가 막혀도 다음 턴이 둘 다 한 번 받는다", times(held, "먼저 막힌 일") === 1 && times(held, "이미 줄 선 말의 일") === 1 && rest === "codex:0/0", { held: held.slice(0, 600), rest });
  // 줄에서 기다리는 사이 채널 연결이 다른 대화로 바뀌었다
  const o = `${s}-b`; const moved = arrive("원래 대화의 일"); reset(); await ask(human(o, carry(moved)), ["codex"]); const there = wireLog[0]?.turn ?? ""; const home = await next(s);
  check("회수한 대화가 아닌 곳에서 처리되면 그 안내를 싣지 않고 원래 대화의 다음 턴이 받는다", there !== "" && !there.includes("원래 대화의 일") && home === "codex:0/1", { there: there.slice(0, 600), home });

  const inputs: RegionASdkInput[] = []; rt.__setAdapterForTest(async (_a, i) => { inputs.push(i); return { text: "답" } as never; });
  await route({ channel: "http-bridge", channelUserId: "u", threadKey: s, channelAddress: s, text: "해줘", recoveryNotice: { session: s, items: [{ label: "메시지가 들고 온 일", jobId: "j-1" }], remaining: 0 }, reply: async () => undefined } as never).catch(() => undefined);
  check("라우터가 메시지의 안내를 그 요청에 넘긴다", times(inputs[0]?.onceNotices?.recovering ?? "", "메시지가 들고 온 일") === 1, inputs[0]?.onceNotices);
  rt.__setAdapterForTest(async (x, i) => { const p = pathOf(x); beforeAdapter?.(p, i); return (await PATHS[p]!(i)) as never; });
  const re = buildReinjectMessage({ channel: "http-bridge", threadKey: s, text: "t", recoveryNotice: { session: s, items: [{ label: "앞 턴 것", jobId: "j-2" }], remaining: 0 } } as never, [{ text: "남은 말", raw: "남은 말", ts: 1 }] as never);
  check("끼워넣기 잔여로 새로 여는 턴은 앞 턴의 안내를 물려받지 않는다", re !== null && !("recoveryNotice" in re), re);
}

// ── 받지 않는 요청은 꺼내지도 않는다 — 같은 대화 키로 와도 다음 사람 턴이 그대로 받는다 ──
for (const [who, extra] of [["보고 생략 턴", { reportOmittable: true }], ["서브", { subagentDepth: 1 }], ["지침을 바꾼 호출", { systemPromptOverride: "OVERRIDE" }], ["지침을 빈 글로 바꾼 호출", { systemPromptOverride: "" }]] as [string, Partial<RegionASdkInput>][]) for (const p of ["claude", "codex"] as Path[]) {
  const s = await fresh();
  const err = await ask(human(s, extra), [p]); const got = tally();
  const after = await next(s);
  check(`${who}(${p}): 안내를 받지 않고, 다음 사람 턴이 온전히 받는다`, err === "" && got === `${p}:0/0` && after === "codex:1/1", { got, err, after });
}
{
  const s = await fresh();
  const err = await ask(human(s, { onceNotices: { asked: "- 윗 요청이 이미 꺼낸 질문", recovering: "" } }), ["codex"]); const got = wireLog[0]?.turn ?? ""; const after = await next(s);
  check("이미 꺼낸 안내를 받은 중첩 호출은 새로 꺼내지 않는다", err === "" && times(got, "윗 요청이 이미 꺼낸 질문") === 1 && times(got, QUESTION) === 0 && after === "codex:1/1", { err, after });
}

for (const extra of [{ reportOmittable: true }, { subagentDepth: 1 }, { systemPromptOverride: "OVERRIDE" }] as Partial<RegionASdkInput>[]) {
  const s = await fresh();
  await ask(human(s, { ...extra, onceNotices: { asked: "- 윗 요청이 이미 꺼낸 질문", recovering: "" } }), ["claude"]);
  check(`받지 않는 턴은 이미 꺼낸 안내를 물려받아도 싣지 않는다(${Object.keys(extra)[0]})`, wireLog.length === 1 && !wireLog[0]!.turn.includes("윗 요청이"), wireLog[0]?.turn.slice(0, 400));
}
for (const p of ["claude", "codex", "openai"] as Path[]) {
  const s = await fresh();
  await PATHS[p]!(human(s, { systemPromptOverride: "OVERRIDE" })); const after = await next(s);
  check(`어댑터를 직접 부른 지침 교체 호출(${p})도 다음 사람 턴 몫을 꺼내지 않는다`, after === "codex:1/1", after);
}

// ── 재시도 허용 조건은 그대로 ──
{
  const s = await fresh(); failAt("codex"); beforeAdapter = (p, i) => { if (p === "codex") markToolDispatch(i.replay, "Bash", false); };
  const err = await ask(human(s), ["codex", "claude"]);
  check("부작용 도구가 이미 돈 요청은 종전대로 다른 모델로 넘어가지 않는다", err !== "" && tally() === "codex:1/1", { got: tally(), err });
}
{
  const s = await fresh(); failAt("executor");
  const err = await ask(human(s), ["executor", "codex"]);
  check("외부 실행기에 넘긴 뒤 실패하면 종전대로 다른 모델로 넘어가지 않는다", err !== "" && tally() === "executor:1/1", { got: tally(), err });
}
done();
