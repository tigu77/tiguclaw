/**
 * `session-message` 의 자식 — 진짜 도구·전달·`runTriggerInSession`·대화 줄(`admitTurn`)·턴 출구(`endTurn`)·이력 적재로 돌린다. 모델과 외부 배달만 대역이다.
 * `turns` = 모델을 부르는 자리에 닿은 턴. argv: `main` | `<죽는 지점> <run|boot> <홈>` · 출력: 마지막 줄 JSON.
 */
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { assertIsolated } from "./_framework.js";

const [mode, phase, homeArg] = process.argv.slice(2) as [string, string?, string?];
assertIsolated();
process.env.TIGUCLAW_HOME = homeArg ?? mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "session-message-"));
const { initStore, getDb, saveSession, setSessionChannelMeta, setThreadArchived, setThreadName } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { startEventPersistence } = await import("../../core/event-persist.js");
const { registerChannelOutbound } = await import("../../core/channel-outbound.js");
const { __setMainHandlerForTest, enqueueThreadTurn, threadHasQueuedTurn } = await import("../../core/worker-jobs.js");
const { admitTurn, endTurn, isSteerableMessage, openTurnSteering, refuseWhileClosing } = await import("../../core/entry/turn-lifecycle.js");
const { getRecentChatLog } = await import("../../store/chat-log.js");
const { createSessionToolsMcpServer } = await import("../../core/llm-runtime/capabilities/session-tools-mcp.js");
const { startSessionMessages } = await import("../../core/session-message.js");
const { triggerRunLine } = await import("../../core/prompt-assembly.js");
const { route } = await import("../../core/router.js");
const { __setAdapterForTest } = await import("../../core/llm-runtime/index.js");
const { executorToolServers } = await import("../../core/llm-runtime/adapters/_executor-bridge.js");

type Msg = import("../../channels/types.js").IncomingMessage;
const A = "dashboard:regr-sm-a";
const B = "dashboard:regr-sm-b";
const C = "dashboard:regr-sm-c";
const bus = getEventBus();
startEventPersistence(bus);
if (phase !== "boot") {
  for (const [k, n] of [[A, "보내는 대화"], [B, "받는 대화"], [C, "셋째 대화"]] as const) {
    saveSession({ channel: "http-bridge", threadKey: k, claudeSessionId: k, model: null, systemPromptHash: null } as never);
    setThreadName(k, n);
  }
  setSessionChannelMeta({ channel: "http-bridge", threadKey: B, lastChannel: "regr-sm" as never, lastChannelTarget: "room-b" });
}
const sent: Array<{ target: unknown; text: string }> = [];
registerChannelOutbound("regr-sm", { deliver: async (target: unknown, text: string) => { sent.push({ target, text }); return { messageIds: [1] }; } } as never);
registerChannelOutbound("http-bridge", {} as never);

let closing = false;
const turns: Array<{ thread: string; text: string; kind: string | null; line: string | null }> = [];
let body: (m: Msg) => Promise<void> = async (m) => { await m.reply("처리했습니다"); };
const channels = new Map();
const inflight = new Map<string, object>();
const handler = refuseWhileClosing(() => closing, (msg) =>
  admitTurn(msg, {
    steeringEnabled: true, steerable: isSteerableMessage, channels, onSteered: () => undefined, onQueued: () => {}, onSkipped: () => {},
    queuedBehind: threadHasQueuedTurn, enqueue: enqueueThreadTurn,
    run: async (m) => {
      turns.push({ thread: m.threadKey, text: m.text, kind: m.triggerRun?.kind ?? null, line: m.triggerRun ? triggerRunLine(m.triggerRun) : null });
      const ac = new AbortController();
      const entry = {};
      inflight.set(m.threadKey, entry);
      const steering = openTurnSteering(m, channels, ac.signal, true);
      try { await body(m); } finally { endTurn({ msg: m, entry, inflight, steering, steeringChannels: channels, signal: ac.signal, reinject: handler }); }
    },
  }) as Promise<void>);
__setMainHandlerForTest(handler);

type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }>;
/** 한 턴의 도구 서버 — 어댑터가 턴마다 하나 만든다. */
const turnTools = (from: string, human = true) => {
  const tools = (createSessionToolsMcpServer(from, human).instance as unknown as { _registeredTools: Tools })._registeredTools;
  return {
    names: Object.keys(tools),
    send: async (to: string, text: string) => { const r = await tools.send_session_message!.handler({ threadKey: to, text }, {}); return { err: r.isError === true, text: r.content[0]!.text }; },
  };
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, what = "시한"): Promise<void> => { const end = Date.now() + 5000; while (!cond()) { if (Date.now() > end) throw new Error(what); await sleep(5); } };
const SETTLE = 60;
/** 그 대화의 줄을 막는다 → 여는 함수. */
const block = (key: string): (() => void) => { let open: () => void = () => {}; void enqueueThreadTurn(key, () => new Promise<void>((r) => { open = r; })); return () => open(); };
/** `re` 에 맞는 SQL 을 n번째부터 던지게 한다 → 푸는 함수. */
const breakSql = (re: RegExp, from = 1): (() => void) => {
  const db = getDb() as unknown as { prepare: (s: string) => unknown };
  const real = db.prepare.bind(db);
  let seen = 0;
  db.prepare = (s) => { if (re.test(s) && ++seen >= from) throw new Error("합성 DB 오류"); return real(s); };
  return () => { db.prepare = real; };
};
const states = (): string[] => (getDb().prepare(`SELECT state FROM session_messages ORDER BY id`).all() as { state: string }[]).map((r) => r.state);
const cards = (key: string) => getRecentChatLog({ threadKey: key, limit: 100 }).filter((e) => e.kind === "session.message");
const notes = (key: string): string[] => getRecentChatLog({ threadKey: key, limit: 100 }).filter((e) => e.notice === true && e.kind === undefined).map((e) => e.text);
const counts = () => [states().length, cards(A).length + cards(B).length + cards(C).length];
const print = (v: unknown): never => { console.log(`\n${JSON.stringify(v)}`); process.exit(0); };
const boot = (): void => startSessionMessages({ closing: () => closing });

if (mode !== "main") {
  if (phase === "boot") {
    boot();
    await sleep(200);
    print({ turns: turns.map((t) => t.text.split("\n").pop()), states: states() });
  }
  if (mode === "early") { // 채널은 열렸고 재투입은 아직 — 지난번에 남은 것이 먼저다
    getDb().prepare(`INSERT INTO session_messages (from_key, to_key, body, state, created_at) VALUES (?, ?, '지난번 것', 'waiting', 1)`).run(A, B);
    await turnTools(A).send(B, "새로 온 것");
    await sleep(SETTLE);
    const before = turns.length;
    const fix = phase === "broken" ? breakSql(/FROM session_messages WHERE state = 'waiting' ORDER/) : () => {};
    boot();
    await sleep(200);
    fix();
    if (phase === "broken") { await turnTools(A).send(B, "복구 뒤 것"); await sleep(200); }
    print({ before, turns: turns.map((t) => t.text.split("\n").pop()), states: states() });
  }
  boot();
  if (mode === "waiting" || mode === "archived") {
    block(B);
    await turnTools(A).send(B, "첫째");
    await turnTools(A).send(B, "둘째");
    if (mode === "archived") setThreadArchived(B, Date.now());
    await sleep(SETTLE);
  }
  if (mode === "started") {
    body = async () => { print({ turns: turns.length, states: states() }); };
    await turnTools(A).send(B, "시작함");
    await sleep(2000);
  }
  if (mode === "closing") { // 줄에 선 뒤 종료가 시작되고, 앞 턴이 끝난다
    const open = block(B);
    await turnTools(A).send(B, "종료 중");
    await sleep(SETTLE);
    closing = true;
    open();
    await sleep(SETTLE);
  }
  print({ turns: turns.length, states: states() });
}

const out: Record<string, unknown> = {};
const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
bus.subscribe((e) => { if (e.type === "session.message") events.push(e as never); });
boot();

{ // 거절 — 아무것도 남기지 않는다
  const t = turnTools(A);
  setThreadArchived(C, Date.now());
  saveSession({ channel: "http-bridge", threadKey: "worker:live", claudeSessionId: "w", model: null, systemPromptHash: null } as never);
  const errs = [await t.send("worker:live", "x"), await t.send(A, "x"), await t.send("dashboard:없음", "x"), await t.send("worker:abc", "x"), await t.send(C, "x"), await t.send(B, "  "), await turnTools(A, false).send(B, "x"), await turnTools("worker:abc").send(B, "x")];
  setThreadArchived(C, null);
  out.refuse = { err: errs.map((e) => e.err), counts: counts(), turns: turns.length, sameTools: JSON.stringify(turnTools(A, false).names) === JSON.stringify(t.names) };
}
{ // 원자성 — 두 번째 카드만 못 적는다 · 행 적기가 실패한다
  const r: unknown[] = [];
  for (const [re, n] of [[/INSERT INTO chat_log/, 2], [/INSERT INTO session_messages/, 1]] as const) {
    const fix = breakSql(re, n);
    const s = await turnTools(A).send(B, "원자성");
    fix();
    await sleep(SETTLE);
    r.push([s.err, counts(), turns.length, events.length]);
  }
  out.atomic = r;
}
{ // 기본 — B 가 바쁘면 기다리고, 한 번 돌고, 답은 B 의 좌표로만
  const open = block(B);
  const t = turnTools(A);
  const r = await t.send(B, "보고서를 정리해 줘");
  bus.publish({ type: "channel.message.in", ts: Date.now(), payload: { threadKey: A, channel: "http-bridge", text: "상관없는 말" } }); // 두 호출 사이 끼워넣기
  const again = await t.send(B, "보고서를 정리해 줘 ");
  await sleep(SETTLE);
  const whileBusy = turns.length;
  open();
  await until(() => turns.length === 1);
  await sleep(SETTLE);
  const [a] = cards(A); const [b] = cards(B);
  out.basic = {
    r, again, whileBusy, turns: [...turns], sent: [...sent], states: states(), cards: [cards(A).length, cards(B).length],
    a: { ...a?.data, col: a?.text }, b: { ...b?.data, col: b?.text }, sameTs: a?.ts === b?.ts, events: events.map((e) => [e.payload.threadKey, e.payload.direction]),
    asReply: b?.notice === true,
  };
  await turnTools(A).send(B, "보고서를 정리해 줘"); // 다음 턴 — 새로 전달
  await until(() => turns.length === 2);
  await sleep(SETTLE);
  out.nextTurn = { turns: turns.length, inA: turns.filter((x) => x.thread === A).length };
}
{ // 줄에 선 사이 받는 대화의 사용자가 채널을 옮겼다 → 답은 옮긴 곳으로
  const n = turns.length;
  const open = block(B);
  await turnTools(A).send(B, "좌표 시험");
  await sleep(SETTLE);
  const move = (target: string) => setSessionChannelMeta({ channel: "http-bridge", threadKey: B, lastChannel: "regr-sm" as never, lastChannelTarget: target });
  move("room-new");
  const k = sent.length;
  open();
  await until(() => turns.length > n);
  await sleep(SETTLE);
  move("room-b");
  out.moved = sent.slice(k).map((s) => s.target);
}
{ // 순환 — 턴이 진짜 라우터를 지나 만든 도구로 되보낸다. 모델 호출만 대역이다.
  const n = turns.length;
  const c0 = counts();
  const tried: unknown[] = [];
  const off = __setAdapterForTest(async (_a, input) => {
    const servers = await executorToolServers({ input, adapter: "claude" as never, native: [], cwd: process.cwd(), signal: new AbortController().signal, onReplyIntent: () => {}, onReport: () => {}, fallbackQuestions: new Set() });
    const s = servers.map((x) => x.server).find((x) => x.name === "session-tools")!;
    const r = JSON.stringify(await s.callTool("send_session_message", { threadKey: C, text: `되보냄 ${tried.length}` }));
    tried.push([input.threadKey, input.triggerRun?.kind ?? null, r.includes("에 #")]);
    await Promise.all(servers.map((x) => x.server.close?.()));
    return { text: "답", sessionId: "s", toolCallCount: 0 } as never;
  });
  const plain = body;
  const say = (text: string) => void handler({ channel: "http-bridge", channelUserId: "u", threadKey: B, channelAddress: B, session: { explicitSessionId: B, channelAddress: B }, receivedAt: Date.now(), text, reply: async () => {} } as Msg);
  let once = true;
  body = async (m) => {
    if (m.threadKey !== B) return;
    if (m.triggerRun !== undefined && once) { once = false; say("끼어든 말"); }
    await route(m, m.session !== undefined ? { session: m.session } : {});
  };
  await turnTools(A).send(B, "순환 시험");
  await until(() => tried.length === 2, "순환").catch(() => {});
  await sleep(SETTLE);
  off();
  body = plain;
  const c1 = counts();
  out.loop = { tried, added: [c1[0]! - c0[0]!, c1[1]! - c0[1]!], turnsInC: turns.slice(n).filter((x) => x.thread === C).length };
}
{ // 서로 동시에
  const n = turns.length;
  await Promise.all([turnTools(A).send(B, "가"), turnTools(B).send(A, "나")]);
  await until(() => turns.length === n + 2);
  await sleep(SETTLE);
  out.cross = turns.slice(n).map((x) => [x.thread, x.text.split("\n").pop()]).sort();
}
{ // 받은 턴 끝에 남은 사용자 말 · 받은 턴의 선택지 통로 · 실패
  const n = turns.length;
  let canSteer = false;
  body = async (m) => {
    if (m.triggerRun?.kind === "session") {
      canSteer = true;
      void handler({ channel: "http-bridge", channelUserId: "u", threadKey: B, channelAddress: B, receivedAt: Date.now(), text: "잠깐, 이것도 봐 줘", reply: async () => {} } as Msg);
    }
    await m.reply("답");
  };
  await turnTools(A).send(B, "끼워넣기 시험");
  await until(() => turns.length >= n + 2).catch(() => {});
  await sleep(SETTLE);
  out.steer = { canSteer, turns: turns.slice(n).map((x) => [x.thread, x.text.split("\n").pop(), x.kind]), states: states().at(-1) };
  body = async (m) => { await m.reply("한도 초과", { turnFailed: true }); throw new Error("합성 모델 실패"); };
  const k = turns.length;
  await turnTools(A).send(B, "실패 시험");
  await until(() => turns.length > k);
  await sleep(SETTLE);
  out.failed = { turns: turns.length - k, state: states().at(-1), notes: notes(B).length, inA: turns.slice(k).filter((x) => x.thread === A).length };
  body = async (m) => { await m.reply("처리했습니다"); };
}
{ // 줄에 선 사이 보관 → 돌지 않고, 되살려도 안 돈다
  const n = turns.length;
  const open = block(B);
  await turnTools(A).send(B, "보관 시험");
  await sleep(SETTLE);
  setThreadArchived(B, Date.now());
  open();
  await sleep(SETTLE);
  const at = { turns: turns.length - n, state: states().at(-1), notes: notes(B).length };
  setThreadArchived(B, null);
  boot();
  await sleep(SETTLE);
  out.archivedInQueue = { ...at, revived: turns.length - n };
}
{ // 시작을 못 적음 → 돌지 않고 기다림으로 남는다
  const n = turns.length;
  const m = notes(B).length;
  const fix = breakSql(/UPDATE session_messages/);
  await turnTools(A).send(B, "시작 실패");
  await sleep(SETTLE);
  fix();
  out.startFail = { turns: turns.length - n, state: states().at(-1), notes: notes(B).length - m };
}
print(out);
