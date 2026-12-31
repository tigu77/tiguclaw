/**
 * `prompt-answer-original-question` 의 자식 — 실제 질문 도구·발급 대장·HTTP 입구·텔레그램 버튼·직렬 줄·라우터·풀 폴백을 이어, 모델에 나간 **이번 사용자 글**을 본다.
 *  진입점(`src/index.ts`)의 두 줄(입구에서 카드 싣기 · 글 앞에 붙이기)만 여기서 같은 함수로 부르고, 그 자리는 본 검사가 대조한다. 실모델·실발송 0.
 */
import http from "node:http";
import { check, done, rt, settings } from "./_executor-harness.js";
import { codexFetch, hooks, PATHS, wireLog } from "./_adapter-wire.js";
import { loadPluginModule } from "./_framework.js";
import { callbackUpdate, fakeChannel, loadTelegram, settle, startWithOwners, textUpdate } from "./_fake-telegram.js";
import type { IncomingMessage } from "../../channels/types.js";
import type { SteeringChannel } from "../../core/steering.js";

const claims = await import("../../core/prompt-answer-claims.js");
const { attachPromptAnswer, withPromptAnswer, withoutPromptAnswer } = await import("../../core/prompt-answer-context.js");
const { promptObservationSeat, withPromptOptionsObservation } = await import("../../core/prompt-options-observe.js");
const { createPromptOptionsMcpServer } = await import("../../core/llm-runtime/capabilities/prompt-options-mcp.js");
const { toSteeringInput, buildReinjectMessage } = await import("../../core/steering.js");
const { endTurn, openTurnSteering, steerIntoTurn } = await import("../../core/entry/turn-lifecycle.js");
const { setChannelSessionBindingLookup } = await import("../../core/threadkey.js");
const { withReplyQuote } = await import("../../core/reply-quote.js");
const { route } = await import("../../core/router.js");
const { setSessionModelOverride } = await import("../../store/sessions.js");
const q = await import("../../core/worker-jobs.js");
settings();
globalThis.fetch = codexFetch as never;

type Path = "claude" | "codex" | "openai" | "executor";
const SPEC: Record<Path, string> = { claude: "anthropic:claude-opus-5-6", codex: "codex:gpt-6-sol", openai: "openai:gpt-regression", executor: "ex:m1" };
rt.__setAdapterForTest(async (a, i) => (await PATHS[a === "codex-oauth" ? "codex" : a.startsWith("plugin:") ? "executor" : a]!(i)) as never);
const times = (t: string, n: string): number => t.split(n).length - 1;
/** 이번에 새로 실린 글만 — Claude·외부 실행기는 다른 모델이 답한 지난 턴을 같은 글 안에 기록으로 싣는다(그 안의 카드는 지난 답의 것이다). */
const current = (t: string): string => t.slice(Math.max(0, t.lastIndexOf("〔이전 대화 기록 끝〕"))).replace(/\n## 지난 대화 \(다른 응답 포함\)[\s\S]*?(?=<\/system-reminder>)/, "\n");
const turnsOf = (): string[] => wireLog.map((x) => current(x.turn));
const CARD = "〔사용자가 질문 카드에 답했습니다";
const LAST = "직전에 네가 물은 것";

/** 진입점이 하는 일 — 입구에서 카드를 싣고, 차례가 오면 글 앞에 붙여 라우터로. */
const arrive = (m: IncomingMessage): IncomingMessage => { attachPromptAnswer(m); return m; };
const run = async (m: IncomingMessage): Promise<void> => {
  await route({ ...m, text: withPromptAnswer(withReplyQuote(m.textWithCards ?? m.text, m.replyToText), m.promptAnswer) }, { ...(m.session !== undefined ? { session: m.session } : {}) });
};
const models = (session: string, ...order: Path[]): void => setSessionModelOverride("http-bridge", session, order.map((p) => SPEC[p]).join(","), "command" as never);
/** 실제 질문 도구로 묻는다 — 발급 id 를 돌려준다. */
const ask = async (session: string, question: string, options: { label: string; value?: string }[], note?: string, inbound: unknown = async () => ({ ok: true }), channel = "http-bridge", seat: { threadKey: string; replyToSession?: string } = { threadKey: session }): Promise<string> => {
  let id = "";
  const present = withPromptOptionsObservation(inbound as never, { channel, ...seat, bus: { publish: (e: { payload: { promptId: string } }) => { id = e.payload.promptId; } } as never });
  const srv = createPromptOptionsMcpServer(present, new Set(), session, new Set()) as unknown as { instance: { _registeredTools: Record<string, { handler: (a: unknown, x: unknown) => Promise<unknown> }> } };
  await srv.instance._registeredTools.prompt_options!.handler({ question, options, ...(note !== undefined ? { note } : {}) }, {});
  return id;
};

// ── 실제 HTTP 입구 ──
const { handleMessages } = await loadPluginModule<{ handleMessages: (ctx: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-chat.ts");
let intake: (m: IncomingMessage) => Promise<unknown> = async (m) => run(arrive(m));
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  void handleMessages({ req, res, url, pathname: url.pathname, channelName: "http-bridge", bus: { publish: () => {} }, sseClients: new Set(), channelHandler: (m: IncomingMessage) => intake(m) });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;
// 하네스가 `fetch` 를 막아 두므로(외부망 차단) 로컬 요청은 `node:http` 로 보낸다.
const post = (body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> =>
  new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path: "/messages", method: "POST", headers: { "Content-Type": "application/json" } }, (res) => {
      let t = ""; res.on("data", (d: Buffer) => { t += d.toString(); }); res.on("end", () => { let j = {}; try { j = JSON.parse(t); } catch { /* 본문 없음 */ } resolve({ status: res.statusCode ?? 0, body: j }); });
    });
    r.on("error", reject); r.end(JSON.stringify(body));
  });
/** 보내고, 그 요청이 모델에 낸 이번 사용자 글들을 받는다. */
const send = async (session: string, text: string, promptId?: string, by?: "option" | "typed"): Promise<{ status: number; reason: unknown; turns: string[]; paths: string }> => {
  wireLog.length = 0;
  const r = await post({ text, threadKey: session, ...(promptId !== undefined ? { promptId } : {}), ...(by !== undefined ? { promptAnswerBy: by } : {}) });
  return { status: r.status, reason: r.body.reason, turns: turnsOf(), paths: wireLog.map((s) => s.path).join(",") };
};

const A = "차단 훅을 어떻게 처리할까요?"; const B = "태그 모양을 바꿀까요?";
const OA = [{ label: "보류", value: "hold-all" }, { label: "그대로" }]; const OB = [{ label: "바꾸기" }, { label: "두기" }];
const EXPLAIN = "이거 쉽게 설명해줘봐";
let n = 0;
const fresh = (...order: Path[]): string => { const s = `dashboard:regr-paq-${++n}`; hooks.afterSent = undefined; models(s, ...order); return s; };
const only = (t: string | undefined, want: string, other: string): boolean => t !== undefined && times(t, CARD) === 1 && times(t, want) === 1 && !t.includes(other) && !t.includes(LAST);

for (const order of [["codex", "claude"], ["claude", "codex"], ["openai", "codex"], ["codex", "executor"]] as Path[][]) {
  const s = fresh(...order); const failFirst = (): void => { hooks.afterSent = (x) => { if (x.path === order[0]) throw new Error("regression boundary failure"); }; };
  const a = await ask(s, A, OA, "훅은 막을 수도 기록만 할 수도 있습니다"); failFirst();
  const other = await send(s, "딴 얘기인데 오늘 할 일이 뭐지");
  const b = await ask(s, B, OB); failFirst();
  const ansA = await send(s, EXPLAIN, a, "typed");
  const ansB = await send(s, "바꾸기", b, "option");
  const name = order.join("→");
  check(`${name}: 다른 주제·새 질문 뒤에 A 카드에 직접 쓰면 두 요청 모두 A 만 한 번 받는다`, other.status === 200 && ansA.status === 200 && ansA.paths === order.join(",") && ansA.turns.every((t) => only(t, A, B) && t.includes("훅은 막을 수도 기록만 할 수도") && t.includes("보기를 고르지 않고 직접 쓴 글") && !t.includes("고른 보기는") && times(t, EXPLAIN) === 1), { ansA, other: other.status });
  check(`${name}: 이어서 B 버튼은 B 만 한 번 받는다`, ansB.status === 200 && ansB.paths === order.join(",") && ansB.turns.every((t) => only(t, B, A) && t.includes("고른 보기는 «바꾸기» 입니다")), ansB);
  const after = await send(s, "그럼 다음은");
  check(`${name}: 답한 질문은 다음 일반 글에 다시 붙지 않는다`, after.turns.length > 0 && after.turns.every((t) => !t.includes(LAST) && !t.includes(CARD)), after);
}
{
  const s = fresh("codex"); const a = await ask(s, A, OA); await send(s, "딴 얘기"); const r = await send(s, "hold-all", a, "option");
  check("표시 문구와 전송 값이 다른 버튼은 둘 다 알려 준다", r.turns.length === 1 && r.turns[0]!.includes("«보류»(전송 값: hold-all)") && r.turns[0]!.includes("고른 보기는 «보류» 입니다") && r.turns[0]!.trimEnd().endsWith("hold-all"), r);
}
{
  const s = fresh("codex"); await ask(s, A, OA); await send(s, "딴 얘기"); const plain = await send(s, EXPLAIN);
  check("대조: 다른 주제 뒤의 일반 입력에는 옛 질문을 붙이지 않는다", plain.turns.length === 1 && !plain.turns[0]!.includes(A) && !plain.turns[0]!.includes(CARD), plain);
  const s2 = fresh("codex"); const b = await ask(s2, B, OB); const direct = await send(s2, EXPLAIN); const late = await send(s2, "두기", b);
  check("질문 바로 다음의 일반 입력은 종전처럼 직전 질문을 한 번 받고, 카드로 답할 기회는 남는다", times(direct.turns[0] ?? "", LAST) === 1 && !direct.turns[0]!.includes(CARD) && late.status === 200 && only(late.turns[0], B, A), { direct, late });
}
{
  const s = fresh("codex"); const a = await ask(s, A, OA); const b = await ask(s, B, OB); await send(s, EXPLAIN, a); const plain = await send(s, "응 바꾸기");
  check("A 에 답해도 아직 답하지 않은 직전 질문 B 는 남아 있다", times(plain.turns[0] ?? "", LAST) === 1 && plain.turns[0]!.includes(B), { plain, b: claims.claimPromptAnswer(b) });
}

{
  const s = fresh("codex"); const a = await ask(s, A, OA); const typed = await send(s, "hold-all", a, "typed"); const b = await ask(s, A, OA); const unknown = await send(s, "hold-all", b);
  check("보기의 값과 똑같이 직접 쓴 글은 고른 것이 아니고, 어떻게 냈는지 모르는 답은 모른다고 적는다", typed.turns.length === 1 && typed.turns[0]!.includes("보기를 고르지 않고 직접 쓴 글") && !typed.turns[0]!.includes("고른 보기는") && unknown.turns.length === 1 && unknown.turns[0]!.includes("알 수 없습니다") && !unknown.turns[0]!.includes("고른 보기는"), { typed, unknown });
  const t = withPromptAnswer(EXPLAIN, arrive({ threadKey: s, text: EXPLAIN, promptAnswerId: b } as never).promptAnswer);
  check("모델에 사용자의 말을 되짚을 때는 카드를 뺀 원문이다", t.includes(CARD) && withoutPromptAnswer(t) === EXPLAIN && withoutPromptAnswer(EXPLAIN) === EXPLAIN && withoutPromptAnswer(`훅 배경\n\n${t}\n\n${t}`) === `훅 배경\n\n${EXPLAIN}\n\n${EXPLAIN}`, { t });
}
{
  const s = fresh("codex"); const a = await ask(s, A, OA); await send(s, "그대로", a, "option"); for (let i = 0; i < claims.PROMPT_ID_CAP; i++) claims.issuePromptId("다른 대화");
  const later = await send(s, "그럼 다음은");
  check("답한 질문이 대장에서 밀려나도 다음 일반 글에 다시 붙지 않는다", later.turns.length === 1 && !later.turns[0]!.includes(A) && !later.turns[0]!.includes(LAST), later);
}
{
  // 받은 뒤 넘기기 전에 대장에서 밀려났다 — 카드는 못 찾지만 최신 질문 B 를 붙이지도 소진하지도 않는다.
  const s = fresh("codex"); const a = await ask(s, A, OA); const b = await ask(s, B, OB); const m = arrive({ channel: "http-bridge", channelUserId: "u", threadKey: s, text: "그대로", promptAnswerId: `${a}-밀려남`, reply: async () => undefined } as never);
  wireLog.length = 0; await run(m); const t = turnsOf()[0]; const next = await send(s, "응 바꾸기");
  check("카드를 못 찾은 답에도 최신 질문을 붙이지 않고 그 질문의 기회를 남긴다", t !== undefined && !t.includes(B) && !t.includes(CARD) && times(next.turns[0] ?? "", B) === 1 && claims.claimPromptAnswer(b) === "ok", { t, next });
}

// ── 중복·만료·다른 대화 ──
{
  const s = fresh("codex"); const a = await ask(s, A, OA); await send(s, "그대로", a); const dup = await send(s, "보류", a); const b = await ask(s, B, OB); const gone = await send(s, "그대로", "없는-id");
  check("중복 클릭과 만료된 id 는 모델에 가지 않고, 최신 질문으로 바뀌지 않는다", dup.status === 409 && dup.reason === "answered" && dup.turns.length === 0 && gone.status === 409 && gone.reason === "expired" && gone.turns.length === 0 && claims.claimPromptAnswer(b) === "ok", { dup, gone });
}
{
  const s = fresh("codex"); const o = fresh("codex"); const a = await ask(s, A, OA); const seen: string[] = []; const prev = intake; intake = async (m) => { seen.push(m.threadKey); return prev(m); };
  const r = await send(o, EXPLAIN, a); intake = prev;
  const forged = arrive({ threadKey: o, text: EXPLAIN, promptAnswerId: a } as never);
  check("다른 탭에서 온 답은 물어본 대화에서 처리하고, 다른 대화의 메시지에는 그 카드도 다른 직전 질문도 싣지 않는다", seen[0] === s && only(r.turns[0], A, B) && forged.promptAnswer === "", { seen, r, forged: forged.promptAnswer });
}

// ── 줄에서 기다리다 취소 → 다시 답 ──
{
  const s = fresh("codex"); const a = await ask(s, A, OA); let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
  const prev = intake; let arrived = 0;
  intake = (m) => { arrive(m); arrived++; return q.enqueueThreadTurn(m.threadKey, () => run(m), { id: m.correlationId, ...(m.promptAnswerId !== undefined ? { onCancel: () => { claims.reopenPromptAnswer(m.promptAnswerId!); } } : {}) }); };
  const until = async (k: number): Promise<void> => { for (let i = 0; i < 400 && arrived < k; i++) await new Promise((r) => setTimeout(r, 5)); };
  void q.enqueueThreadTurn(s, () => gate); wireLog.length = 0;
  const first = post({ text: "그대로", threadKey: s, promptId: a, correlationId: "c1" }); await until(1);
  const second = await post({ text: "보류", threadKey: s, promptId: a, correlationId: "c2" });
  const cancelled = q.cancelQueuedTurn(s, "c1");
  const third = post({ text: EXPLAIN, threadKey: s, promptId: a, correlationId: "c3" }); await until(2);
  claims.__resetPromptClaimsForTest(); // 줄에서 기다리는 사이 대장에서 밀려나도 카드는 메시지에 있다
  open(); await Promise.all([first, third]); intake = prev;
  check("줄에서 취소하면 다시 답할 수 있고, 실행된 답 하나만 그 카드를 한 번 받는다", second.status === 409 && cancelled === "cancelled" && wireLog.length === 1 && only(turnsOf()[0], A, B) && times(turnsOf()[0]!, EXPLAIN) === 1, { second, cancelled, turns: wireLog.map((x) => x.turn.slice(0, 400)) });
}
{
  const s = fresh("codex"); const a = await ask(s, A, OA); claims.claimPromptAnswer(a); const queued = await send(s, "앞에 줄 서 있던 말"); claims.reopenPromptAnswer(a); const next = await send(s, "그대로");
  check("답이 줄 선 질문은 다른 글에 붙지 않고, 취소·훅 차단으로 다시 열리면 직전 질문으로 남아 있다", !queued.turns[0]!.includes(LAST) && times(next.turns[0] ?? "", LAST) === 1, { queued, next });
}

// ── 도는 턴에 끼워 넣기와 잔여 재주입 ──
{
  const s = fresh("codex"); const a = await ask(s, A, OA); claims.claimPromptAnswer(a); await ask(s, B, OB);
  const m = arrive({ channel: "http-bridge", channelUserId: "u", threadKey: s, text: EXPLAIN, promptAnswerId: a, reply: async () => undefined } as never); const input = toSteeringInput(m);
  check("도는 턴에 끼워 넣은 답도 카드를 한 번 들고 가고 원문은 그대로다", times(input.text, CARD) === 1 && input.text.includes(A) && input.raw === EXPLAIN && m.text === EXPLAIN, input);
  const opener = { ...m, text: "연 말", promptAnswerId: "다른-id", promptAnswer: "다른 카드", textWithCards: "다른 카드 본문" } as IncomingMessage;
  const re = buildReinjectMessage(opener, [input])!; wireLog.length = 0; await run(arrive(re));
  const t = turnsOf()[0];
  const plain = buildReinjectMessage(opener, [{ text: "말", raw: "말", ts: 1 }])!;
  check("끼워넣기 잔여의 새 턴은 자기 카드만 한 번 받고, 턴을 연 메시지의 카드·다른 직전 질문을 물려받지 않는다", only(t, A, B) && !t!.includes("다른 카드") && plain.promptAnswer === undefined && plain.promptAnswerId === undefined && plain.textWithCards === undefined, { t, plain });
  const ab = await ask(s, B, OB); const mB = arrive({ ...m, text: "바꾸기", promptAnswerId: ab, promptAnswerBy: "option", promptAnswer: undefined } as never);
  const mixed = buildReinjectMessage(opener, [{ text: "먼저 말", raw: "먼저 말", ts: 1 }, input, toSteeringInput(mB)])!; const w = mixed.textWithCards ?? "";
  const at = ["먼저 말", A, EXPLAIN, B, "\n\n바꾸기"].map((x) => w.indexOf(x));
  check("재주입 글의 `text`(훅이 받는 글)는 사용자 말만이고, 모델용 본문은 메시지마다 자기 카드를 바로 앞에 둔다", re.text === EXPLAIN && mixed.text === `먼저 말\n\n${EXPLAIN}\n\n바꾸기` && times(w, CARD) === 2 && at.every((x, i) => x >= 0 && (i === 0 || x > at[i - 1]!)), { re: re.text, text: mixed.text, w });
}

{
  // 방 연결로만 정해지는 턴(텔레그램 일반 글)에 A 카드 답이 끼고, 재주입이 `/sessions use B` 뒤에 선다 — 실제 줄·턴 출구로.
  const s = fresh("codex"), o = fresh("codex"); const a = await ask(s, A, OA); let bound = s; setChannelSessionBindingLookup(() => bound);
  const base = { channel: "telegram", channelUserId: "u", threadKey: s, channelAddress: "room", receivedAt: 1, reply: async () => undefined };
  const opener = { ...base, text: "연 말", session: { channelAddress: "room" } } as unknown as IncomingMessage;
  const answer = arrive({ ...base, text: EXPLAIN, promptAnswerId: a, promptAnswerBy: "typed", session: { channelAddress: "room", explicitSessionId: s, fromPromptAnswer: true } } as never);
  const chans = new Map<string, SteeringChannel>(); const ac = new AbortController(); const again: IncomingMessage[] = []; let last: Promise<unknown> = Promise.resolve(); wireLog.length = 0;
  await q.enqueueThreadTurn(s, async () => {
    const ch = openTurnSteering(opener, chans, ac.signal, true)!; steerIntoTurn(chans, answer);
    void q.enqueueThreadTurn(s, async () => { bound = o; });
    endTurn({ msg: opener, entry: {}, inflight: new Map(), steering: ch, steeringChannels: chans, signal: ac.signal, reinject: (m) => { again.push(m); last = q.enqueueThreadTurn(m.threadKey, () => run(arrive(m))); return last; } });
  }); await last;
  const plain = buildReinjectMessage(opener, [{ text: "말", raw: "말", ts: 1 }])!;
  // 이제 방은 `o` 에 묶였다 — 받을 땐 `s` 였던 일반 글의 턴이 `o` 에서 돈다. A 카드 답은 끼지 않고, 카드 없는 말은 종전처럼 낀다.
  const moved = openTurnSteering(opener, chans, ac.signal, true)!; const refused = steerIntoTurn(chans, answer); const words = steerIntoTurn(chans, { ...answer, promptAnswerId: undefined, promptAnswer: undefined } as IncomingMessage); const inMoved = moved.drain().length;
  bound = s; const home = openTurnSteering(opener, chans, ac.signal, true)!; const joined = steerIntoTurn(chans, answer); const inHome = home.drain().length; setChannelSessionBindingLookup(null);
  check("다른 대화에서 도는 턴에는 카드 답을 끼우지 않는다 — 물어본 대화의 턴과 카드 없는 말은 종전처럼 끼운다", !refused && words && inMoved === 1 && joined && inHome === 1, { refused, words, inMoved, joined, inHome });
  check("재주입이 기다리는 사이 방 연결이 바뀌어도 카드 답은 물어본 대화에서 처리하고, 카드 없는 재주입의 세션은 종전 그대로다", again.length === 1 && wireLog.length === 1 && only(turnsOf()[0], A, B) && wireLog[0]!.turn.includes(s) && !wireLog[0]!.turn.includes(o) && plain.session === opener.session, { session: again[0]?.session, s, o, turn: wireLog[0]?.turn.slice(0, 900) });
}

{
  // 받을 땐 `s` 였던 글의 턴이 `/sessions` 뒤 `o` 에서 돌며 새로 묻는다 — 그 질문의 답은 `o` 로 간다(`s` 의 모델은 물은 적이 없다). 보이는 자리는 종전 그대로다.
  const s = fresh("codex"), o = fresh("codex"); let bound = o; setChannelSessionBindingLookup(() => bound);
  const base = { channel: "telegram", channelUserId: "u", threadKey: s, channelAddress: "room", receivedAt: 1, reply: async () => undefined };
  const opener = { ...base, text: "연 말", session: { channelAddress: "room" } } as unknown as IncomingMessage;
  const seat = promptObservationSeat(opener); const id = await ask(o, A, OA, undefined, undefined, "telegram", seat); const to = claims.promptReplySession(id);
  const back = arrive({ ...base, threadKey: to, text: EXPLAIN, promptAnswerId: id, promptAnswerBy: "typed", session: { channelAddress: "room", explicitSessionId: to, fromPromptAnswer: true } } as never); wireLog.length = 0; await run(back);
  bound = s; const still = promptObservationSeat(opener);
  check("다른 대화로 옮겨 도는 턴이 새로 물은 질문의 답은 그 대화로 간다 — 보이는 자리는 그대로이고, 옮기지 않은 턴은 종전 좌표다", to === o && seat.threadKey === s && wireLog.length === 1 && only(turnsOf()[0], A, B) && claims.promptCardFor(id, s) === undefined && still.threadKey === s && (still.replyToSession ?? s) === s, { to, s, o, seat, still, turn: wireLog[0]?.turn.slice(0, 600) });
  // 카드 답 때문에 고정한 재주입이 또 재주입될 때 — 고정은 그 카드의 것이라 카드 없는 다음 말에 남지 않는다. 채널이 처음부터 정해 온 세션은 남는다.
  const card = toSteeringInput(arrive({ ...base, text: EXPLAIN, promptAnswerId: await ask(s, A, OA), promptAnswerBy: "typed" } as never)); const words = { text: "말", raw: "말", ts: 1 };
  const first = buildReinjectMessage(opener, [card])!; const second = buildReinjectMessage(first, [words])!; const again = buildReinjectMessage(first, [card])!;
  const button = { ...opener, session: { channelAddress: "room", explicitSessionId: s, fromPromptAnswer: true } } as unknown as IncomingMessage; const kept = buildReinjectMessage(buildReinjectMessage(button, [card])!, [words])!;
  bound = o; wireLog.length = 0; await run(second); const at = wireLog[0]?.turn ?? ""; setChannelSessionBindingLookup(null);
  check("카드 답의 대화 고정은 다음 재주입의 카드 없는 말에 남지 않는다 — 카드가 또 있으면 다시 고정하고, 처음부터 명시된 세션은 남긴다", JSON.stringify(second.session) === JSON.stringify(opener.session) && at.includes(o) && !at.includes(s) && first.session?.explicitSessionId === s && again.session?.explicitSessionId === s && kept.session?.explicitSessionId === s && kept.session?.fromPromptAnswer === true, { first: first.session, second: second.session, again: again.session, kept: kept.session, s, o });
}

// ── 텔레그램 버튼 ──
{
  const OWNER = 333; const { channel, bot, calls } = fakeChannel(await loadTelegram("paq")); const got: IncomingMessage[] = [];
  await startWithOwners(channel, String(OWNER), async (m) => { got.push(arrive(m as never)); });
  try {
    await bot.handleUpdate(textUpdate(OWNER, "질문 턴") as never); await settle();
    const s = got[0]!.threadKey; models(s, "codex", "claude"); const show = got[0]!.presentOptions;
    const buttons = (): string => { const kb = ([...calls].reverse().find((c) => c.payload.reply_markup !== undefined)?.payload.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard; return kb[0]![0]!.callback_data; };
    await ask(s, A, OA, undefined, show, "telegram"); const btnA = buttons(); await ask(s, B, OB, undefined, show, "telegram");
    hooks.afterSent = (x) => { if (x.path === "codex") throw new Error("regression boundary failure"); };
    const k = got.length; await bot.handleUpdate(callbackUpdate(OWNER, btnA) as never); await settle(); await bot.handleUpdate(callbackUpdate(OWNER, btnA) as never); await settle();
    wireLog.length = 0; for (const m of got.slice(k)) await run(m);
    check("텔레그램: 질문 B 뒤에 A 버튼을 두 번 눌러도 A 답 하나가 A 카드와 함께 폴백까지 간다", got.length === k + 1 && got[k]!.text === "hold-all" && wireLog.map((x) => x.path).join() === "codex,claude" && turnsOf().every((t) => only(t, A, B) && t.includes("고른 보기는 «보류» 입니다")), { n: got.length - k, text: got[k]?.text, turns: wireLog.map((x) => x.turn.slice(0, 400)) });
  } finally { await (channel as unknown as { stop?: () => Promise<void> }).stop?.(); }
}
server.close();
done();
