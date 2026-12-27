/**
 * `trigger-steered-words` 의 자식 — 진짜 스케줄러·파일 감시 플러그인과 실행기, 저장소, 한도 재개, `runTriggerInSession`, 대화 줄(`admitTurn`), 끼워넣기 출구(`endTurn`)로 돌린다.
 *  모델과 배달만 대역이다. 자동 실행 턴이 끝나기 직전에 사용자가 말을 끼워 넣고, 그사이 그 자동 실행의 행이 바뀐다.
 * 출력: 마지막 줄 JSON — 장면마다 `turns` = 모델을 부르는 자리에 닿은 턴([트리거 종류, 글 이름]) · `away` = 그중 원래 대화가 아닌 곳에서 돈 것.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated, loadPluginModule } from "./_framework.js";

assertIsolated();
const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "trigger-steered-"));
process.env.TIGUCLAW_HOME = home;
writeFileSync(path.join(home, "settings.json"), JSON.stringify({ locale: "ko", limitResume: { enabled: true } }));
const { initStore, saveSession } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { registerChannelOutbound } = await import("../../core/channel-outbound.js");
const { __setMainHandlerForTest, enqueueThreadTurn, threadHasQueuedTurn } = await import("../../core/worker-jobs.js");
const { admitTurn, endTurn, isSteerableMessage, openTurnSteering } = await import("../../core/entry/turn-lifecycle.js");
const lr = await import("../../core/limit-resume.js");
const { markLimitResume } = await import("../../core/llm-runtime/resume-signal.js");
const { addSchedule, deleteSchedule, getSchedule, updateSchedule } = await import("../../store/schedules.js");
const { getLimitResume, putLimitResume } = await import("../../store/limit-resumes.js");
const { addWatch, deleteWatch, getWatch, updateWatch } = await import("../../store/watches.js");
type Plugin = { startTrigger(b: unknown, d: unknown): Promise<void>; startWatch(id: number): boolean };
const load = async (p: string): Promise<Plugin> => new (await loadPluginModule<{ default: new () => Plugin }>(p)).default();
const { createSchedulerMcpServer } = await loadPluginModule<{ createSchedulerMcpServer: (h?: unknown) => { instance: unknown } }>("../../../plugins/scheduler/src/mcp.ts");

type Msg = import("../../channels/types.js").IncomingMessage;
const S = "dashboard:regr-steered-a";
const OTHER = "dashboard:regr-steered-b";
for (const k of [S, OTHER]) saveSession({ channel: "http-bridge", threadKey: k, claudeSessionId: k, model: null, systemPromptHash: null } as never);
const sent: string[] = [];
registerChannelOutbound("regr-steered", { deliver: async (target: unknown, text: string) => { sent.push(`${String(target)}:${text}`); return { messageIds: [1] }; }, defaultOutboundTarget: async () => "c" } as never);
lr.setLimitResumeRuntime({ schedulerLive: () => true });

const WORDS = "잠깐, 이것도 봐 줘";
/** 글을 짧게 부른다 — 재개 글은 실린 일감, 그 밖은 마지막 줄. */
const nameOf = (text: string): string => ["일감 하나", "일감 둘"].filter((x) => text.includes(`"${x}"`)).join("+") || text.split("\n").pop()!;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean): Promise<void> => { const end = Date.now() + 5000; while (!cond()) { if (Date.now() > end) throw new Error("시한"); await sleep(5); } };

// 메인 핸들러 대역 — `run` 의 한도 재개 분기는 `src/index.ts` 와 같은 줄(`user-step-wait` 가 소스로 대조한다).
let turns: Array<[string | null, string]> = [];
let away: string[] = [];
let steered = 0;
/** 자동 실행 턴이 도는 동안 할 일(한 번) — 그 뒤 턴은 답만 한다. */
let during: ((m: Msg) => Promise<void> | void) | undefined;
let userTurn: ((m: Msg) => Promise<void>) | undefined;
const channels = new Map();
const inflight = new Map<string, object>();
const handler = async (m: Msg): Promise<void> => {
  turns.push([m.triggerRun?.kind ?? null, nameOf(m.text)]);
  if (m.threadKey !== S || lr.turnSessionOf(m) !== S) away.push(nameOf(m.text));
  const ac = new AbortController(), entry = {};
  inflight.set(m.threadKey, entry);
  const steering = openTurnSteering(m, channels, ac.signal, true);
  try {
    const d = during;
    during = undefined;
    if (d !== undefined) { await d(m); return; }
    if (m.text === WORDS && userTurn !== undefined) { await userTurn(m); return; }
    await m.reply(`답: ${nameOf(m.text)}`);
  } finally { endTurn({ msg: m, entry, inflight, steering, steeringChannels: channels, signal: ac.signal, reinject: onMessage }); }
};
const onMessage = async (msg: Msg): Promise<void> => {
  await admitTurn(msg, {
    steeringEnabled: true, steerable: isSteerableMessage, channels, onSteered: () => { steered += 1; }, onQueued: () => {}, onSkipped: () => {},
    queuedBehind: threadHasQueuedTurn, enqueue: enqueueThreadTurn,
    run: (m) => {
      if (m.triggerRun?.kind === "schedule" && m.triggerRun.wait !== true) {
        const run = { id: m.triggerRun.id, session: lr.turnSessionOf(m) };
        if (!lr.claimLimitResume(run.id, run.session)) return Promise.resolve();
        return handler(m).finally(() => lr.releaseLimitResume(run.id, run.session));
      }
      return handler(m);
    },
  });
};
__setMainHandlerForTest(onMessage);
const say = (): void => { void onMessage({ channel: "http-bridge", channelUserId: "u", threadKey: S, channelAddress: S, receivedAt: Date.now(), text: WORDS, reply: async () => {} } as Msg); };

const bus = getEventBus();
const deps = { cwd: process.cwd(), aliveBeatMs: 20 };
await (await load("../../../plugins/scheduler/src/index.ts")).startTrigger(bus, deps);
const watcher = await load("../../../plugins/file-watch/src/index.ts");
await watcher.startTrigger(bus, deps);
const arm = (id: number): void => { bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id, action: "enable" } }); };
const HOUR = 3_600_000;
const dest = { destChannel: "regr-steered", destTarget: "c" };

const out: Record<string, unknown> = {};
/** 한 장면 — `fire` 로 울리고, 자동 턴 안에서 사용자가 끼워 넣은 뒤 `change` 가 일어난다. 잠잠해진 뒤의 결과를 적는다. */
const scene = async (name: string, fire: () => Promise<void> | void, change: (m: Msg) => Promise<void> | void, after: () => unknown): Promise<void> => {
  turns = []; away = []; sent.length = 0; steered = 0;
  during = async (m) => { say(); await change(m); };
  await fire();
  await until(() => turns.length > 0);
  await sleep(350);
  during = undefined; userTurn = undefined;
  out[name] = { steered, turns, away, sent: [...sent], row: after() };
};
const answer = (f: () => void = () => {}) => async (m: Msg): Promise<void> => { f(); await m.reply("자동 답"); };

{ // 정기 예약 — 도는 사이 끄기·지우기·옮기기
  const run = (id: number) => async (): Promise<void> => {
    const tools = (createSchedulerMcpServer({ turnSession: () => S, turn: { threadKey: S } }).instance as { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<unknown> }> })._registeredTools;
    await tools.run_schedule!.handler({ id }, {});
  };
  for (const how of ["same", "disable", "delete", "move"] as const) {
    const id = addSchedule({ label: "정기", cronExpr: "0 0 1 1 *", originThreadKey: S, prompt: "예약 지시", ...dest }).id;
    await scene(`cron:${how}`, run(id), answer(() => {
      if (how === "disable") updateSchedule(id, { enabled: false });
      if (how === "delete") deleteSchedule(id);
      if (how === "move") updateSchedule(id, { originThreadKey: OTHER });
    }), () => { const r = getSchedule(id); return r === undefined ? null : [r.enabled, r.lastStatus]; });
    deleteSchedule(id);
  }
}
for (const how of ["behind", "postpone", "consumed"] as const) { // 한 번 타이머 — 뒤에 줄 선 턴이 있어 먼저 정산됨 · 뒤로 미룸 · 이미 읽은 말
  const id = addSchedule({ label: "타이머", cronExpr: "", triggerType: "once", runAt: Date.now() + 30, originThreadKey: S, prompt: "타이머 지시", ...dest }).id;
  await scene(`timer:${how}`, () => arm(id), answer(() => {
    if (how === "behind") void enqueueThreadTurn(S, () => sleep(80));
    if (how === "postpone") updateSchedule(id, { runAt: Date.now() + HOUR });
    if (how === "consumed") (channels.get(S) as { drain(): unknown[] }).drain();
  }), () => { const r = getSchedule(id); return r === undefined ? null : [r.enabled, (r.runAt ?? 0) > Date.now()]; });
  deleteSchedule(id);
}
for (const how of ["same", "disable", "delete", "move"] as const) { // 파일 감시
  const dir = mkdtempSync(path.join(home, "watch-"));
  const id = addWatch({ label: "감시", path: dir, debounceMs: 20, eventFilter: "add", prompt: "감시 지시", originThreadKey: S, ...dest }).id;
  watcher.startWatch(id);
  await sleep(300);
  await scene(`watch:${how}`, () => writeFileSync(path.join(dir, "a.txt"), "x"), answer(() => {
    if (how === "disable") updateWatch(id, { enabled: false });
    if (how === "delete") deleteWatch(id);
    if (how === "move") updateWatch(id, { originThreadKey: OTHER });
  }), () => { const r = getWatch(id); return r === undefined ? null : [r.enabled, r.lastStatus]; });
  bus.publish({ type: "file-watch.toggle", ts: Date.now(), payload: { id, action: "delete" } });
  deleteWatch(id);
}
{ // 한도 재개
  const stop = (text: string, resumeAtMs: number): number =>
    (lr.noteLimitStop({ session: S, resumeAtMs, item: { kind: "turn", at: Date.now(), text }, dest: { channel: "regr-steered", target: "c" } }) as { scheduleId: number }).scheduleId;
  const fire = (id: number) => (): void => { updateSchedule(id, { runAt: Date.now() + 30 }); arm(id); };
  const limited = async (m: Msg): Promise<void> => {
    const e = new Error('429 usage_limit_reached {"resets_in_seconds": 600}');
    markLimitResume(e, Date.now() + HOUR);
    lr.noteTurnLimitStop(e, m);
    await m.reply("한도", { turnFailed: true });
  };
  const waiting = (id: number) => () => { const r = getSchedule(id); return { row: r === undefined ? null : [r.enabled, (r.runAt ?? 0) > Date.now()], items: getLimitResume(S)?.items.map((it) => it.text) ?? [] }; };
  const one = stop("일감 하나", Date.now());
  await scene("limit:one", fire(one), answer(), waiting(one));
  const two = stop("일감 하나", Date.now());
  stop("일감 둘", Date.now() + 24 * HOUR);
  await scene("limit:later", fire(two), answer(), waiting(two));
  lr.cancelLimitResume(S);
  // 다음 묶음의 시각이 이 턴이 끝나기 전에 이미 왔다
  const due = stop("일감 하나", Date.now());
  stop("일감 둘", Date.now() + 24 * HOUR);
  const st = getLimitResume(S)!;
  putLimitResume({ ...st, items: st.items.map((it, i) => ({ ...it, wakeAt: Date.now() + (i === 0 ? 30 : 60) })) });
  await scene("limit:due", fire(due), async (m) => { await sleep(120); await answer()(m); }, waiting(due));
  lr.cancelLimitResume(S);
  // 재개 턴도, 이어진 사용자 턴도 다시 한도에 걸린다
  const again = stop("일감 하나", Date.now());
  userTurn = limited;
  await scene("limit:again", fire(again), limited, waiting(again));
  lr.cancelLimitResume(S);
}
console.log(`\n${JSON.stringify(out)}`);
process.exit(0);
