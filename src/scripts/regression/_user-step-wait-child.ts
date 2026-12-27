/**
 * `user-step-wait` 의 자식 — 진짜 스케줄러 플러그인·도구·실행기·저장소·`runTriggerInSession`·대화 줄(`admitTurn`)로 돌린다. 모델과 배달만 대역이다.
 * ★두 수를 따로 센다: `entered` = 메인 핸들러에 넣은 횟수(줄에 섬) · `turns` = `beforeTurn` 과 한도 재개 분기를 모두 지나 **모델을 부르는 자리**에 닿은 횟수.
 * argv: `main` | `<죽는 지점> <run|boot> <홈>` · 출력: 마지막 줄 JSON.
 */
import { chmodSync, existsSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated, loadPluginModule } from "./_framework.js";

const [mode, phase, homeArg] = process.argv.slice(2) as [string, string?, string?];
assertIsolated();
const home = homeArg ?? mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "user-step-wait-"));
process.env.TIGUCLAW_HOME = home;
const { initStore, getDb, saveSession, setThreadArchived } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { registerChannelOutbound } = await import("../../core/channel-outbound.js");
const { __setMainHandlerForTest, enqueueThreadTurn, threadHasQueuedTurn } = await import("../../core/worker-jobs.js");
const { admitTurn, endTurn, isSteerableMessage, openTurnSteering } = await import("../../core/entry/turn-lifecycle.js");
const { claimLimitResume, releaseLimitResume, turnSessionOf } = await import("../../core/limit-resume.js");
const { enableBlock } = await import("../../core/schedule-timing.js");
const { addSchedule, deleteSchedule, getSchedule, listSchedules, startWait, updateSchedule } = await import("../../store/schedules.js");
const { handleTimers } = await loadPluginModule<{ handleTimers: (c: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-work.ts");
const Plugin = (await loadPluginModule<{ default: new () => { startTrigger(b: unknown, d: unknown): Promise<void>; stop(): Promise<void>; startSchedule(id: number): boolean } }>("../../../plugins/scheduler/src/index.ts")).default;
const { createSchedulerMcpServer } = await loadPluginModule<{ createSchedulerMcpServer: (h?: unknown) => { instance: unknown } }>("../../../plugins/scheduler/src/mcp.ts");

type Msg = import("../../channels/types.js").IncomingMessage;
type Reply = { ok?: boolean; error?: string; id?: number; note?: string; items?: Array<Record<string, unknown>> };
type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[] }> }>;
/** `turnKey` = 도구를 부른 턴의 스레드 — 매니저 턴은 소유 대화(`owner`)와 다르다. */
const callAs = async (owner: string | null, turnKey: string, name: string, args: unknown): Promise<Reply> => {
  const tools = (createSchedulerMcpServer({ turnSession: () => owner, turn: { threadKey: turnKey } }).instance as { _registeredTools: Tools })._registeredTools;
  return JSON.parse((await tools[name]!.handler(args, {})).content[0]!.text) as Reply;
};
const S = "dashboard:regr-wait-a";
const OTHER = "dashboard:regr-wait-b";
const GONE = "dashboard:regr-wait-gone";
for (const k of [S, OTHER, GONE]) saveSession({ channel: "http-bridge", threadKey: k, claudeSessionId: k, model: null, systemPromptHash: null } as never);
const call = (name: string, args: unknown): Promise<Reply> => callAs(S, S, name, args);

const sent: string[] = [];
let failDelivery = false;
registerChannelOutbound("regr-wait", {
  deliver: async (_t: unknown, text: string) => { if (failDelivery) throw new Error("합성 전달 실패"); sent.push(text); return { messageIds: [1] }; },
  defaultOutboundTarget: async () => "c",
} as never);

let entered = 0;
const turns: Array<{ text: string; wait: boolean; thread: string; kind: string | null }> = [];
let body: (m: Msg) => Promise<void> = async (m) => { await m.reply("이어서 했습니다"); };
// 메인 핸들러 대역 — 줄·차례·끼워넣기·출구는 진짜 `admitTurn`·`openTurnSteering`·`endTurn`, `run` 의 한도 재개 분기는 `src/index.ts` 와 같은 줄(부모가 소스로 대조한다).
const channels = new Map();
const inflight = new Map<string, object>();
const onMessage = async (m: Msg): Promise<void> => {
  entered += 1;
  await admitTurn(m, {
    steeringEnabled: true, steerable: isSteerableMessage, channels, onSteered: () => undefined, onQueued: () => {}, onSkipped: () => {},
    queuedBehind: threadHasQueuedTurn, enqueue: enqueueThreadTurn,
    run: (x) => {
      const handler = async (y: Msg): Promise<void> => {
        turns.push({ text: y.text, wait: y.triggerRun?.kind === "schedule" && y.triggerRun.wait === true, thread: y.threadKey, kind: y.triggerRun?.kind ?? null });
        const ac = new AbortController(), entry = {};
        inflight.set(y.threadKey, entry);
        const steering = openTurnSteering(y, channels, ac.signal, true);
        try { await body(y); } finally { endTurn({ msg: y, entry, inflight, steering, steeringChannels: channels, signal: ac.signal, reinject: onMessage }); }
      };
      if (x.triggerRun?.kind === "schedule" && x.triggerRun.wait !== true) {
        const run = { id: x.triggerRun.id, session: turnSessionOf(x) };
        if (!claimLimitResume(run.id, run.session)) return Promise.resolve();
        return handler(x).finally(() => releaseLimitResume(run.id, run.session));
      }
      return handler(x);
    },
  });
};
__setMainHandlerForTest(onMessage);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, what = "시한"): Promise<void> => { const end = Date.now() + 5000; while (!cond()) { if (Date.now() > end) throw new Error(what); await sleep(5); } };
const BEATS = 200; // 박동(20ms) 여러 번
let seq = 0;
const newPath = (): string => path.join(home, `signal-${++seq}`);
const rowOf = (id: number) => { const r = getSchedule(id); return r === undefined ? null : { on: r.enabled, status: r.lastStatus, err: r.lastError, at: r.lastFiredAt, runAt: r.runAt }; };
const HOUR = 3_600_000;
const wait = (p: string, runAt = Date.now() + HOUR, origin = S) => {
  const r = addSchedule({ label: "대기", cronExpr: "", triggerType: "once", runAt, waitPath: p, originThreadKey: origin, prompt: "이어서 할 일", destChannel: "regr-wait", destTarget: "c" });
  bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id: r.id, action: "enable" } });
  return r.id;
};
/** 그 대화의 줄을 막는다 → 여는 함수. */
const block = (): (() => void) => { let open: () => void = () => {}; void enqueueThreadTurn(S, () => new Promise<void>((r) => { open = r; })); return () => open(); };
/** `re` 에 맞는 SQL 을 던지게 한다 → 푸는 함수. */
const breakSql = (re: RegExp): (() => void) => {
  const db = getDb() as unknown as { prepare: (s: string) => unknown };
  const real = db.prepare.bind(db);
  db.prepare = (s) => { if (re.test(s)) throw new Error("합성 DB 오류"); return real(s); };
  return () => { db.prepare = real; };
};
const START_SQL = /SET enabled = 0, last_fired_at = \?/;
const bus = getEventBus();
const plugin = new Plugin();
const boot = (): Promise<void> => plugin.startTrigger(bus, { cwd: process.cwd(), aliveBeatMs: 20 });
const print = (v: unknown): never => { console.log(`\n${JSON.stringify(v)}`); process.exit(0); };

if (mode !== "main") {
  const p = path.join(home, "restart-signal");
  if (phase === "boot") {
    const id = listSchedules()[0]?.id ?? 0;
    const fix = mode === "too-late-db" ? breakSql(/last_status = '/) : () => {}; // 부팅이 실패를 못 적는다 → 곧 풀린다
    await boot();
    await sleep(100);
    fix();
    await sleep(300);
    print({ turns: turns.length, text: turns[0]?.text ?? null, row: rowOf(id) });
  }
  if (mode === "late" || mode.startsWith("too-late")) { // 데몬이 꺼진 채 시한이 지났다
    if (mode !== "late") writeFileSync(p, "");
    wait(p, Date.now() - (mode === "late" ? 1 : 25) * HOUR);
    print({ turns: turns.length });
  }
  await boot();
  if (mode === "queued") block(); // 줄에서 기다리다 죽는다
  if (mode === "started") body = async () => { print({ turns: turns.length, row: rowOf(id) }); };
  if (mode === "failed") body = async (m) => { await m.reply("합성 실패", { turnFailed: true }); };
  if (mode === "done") breakSql(/DELETE FROM schedules/);
  const id = wait(p);
  if (mode === "created-off") { await sleep(BEATS); const before = turns.length; writeFileSync(p, ""); print({ turns: before }); } // 같은 동기 구간에서 끝난다 — 박동이 못 본다
  writeFileSync(p, "");
  if (mode === "queued") await until(() => entered === 1);
  else await until(() => getSchedule(id)?.lastStatus !== null && turns.length === 1);
  await sleep(50);
  print({ turns: turns.length, row: rowOf(id) });
}

const out: Record<string, unknown> = {};
const mark = (): { entered: number; turns: number } => ({ entered, turns: turns.length });
const since = (m: { entered: number; turns: number }): [number, number] => [entered - m.entered, turns.length - m.turns];
await boot();

{ // 기본 — 도구로 걸고, 생기면 한 번
  const p = newPath();
  const m = mark();
  const r = await call("add_schedule", { label: "설치 대기", trigger_type: "once", in_minutes: 5, wait_path: `${p}/`, prompt: "설치 확인하고 이어서", dest_channel: "regr-wait", dest_target: "c" });
  const listed = (await call("list_schedules", { id: r.id })).items?.[0]?.wait_path;
  await sleep(BEATS);
  const waiting = since(m);
  writeFileSync(p, "");
  await until(() => turns.length > m.turns);
  await until(() => getSchedule(r.id!) === undefined);
  await sleep(BEATS);
  out.basic = { ok: r.ok, note: r.note, listed: listed === p, waiting, after: since(m), last: turns.at(-1), path: p, sent: sent.length };
}
{ // 거절 — 행이 생기지 않는다
  const base = { label: "x", trigger_type: "once", in_minutes: 5, prompt: "p", dest_channel: "regr-wait", dest_target: "c" };
  const exists = newPath(); writeFileSync(exists, "");
  const locked = path.join(home, "locked");
  const { mkdirSync, readdirSync } = await import("node:fs");
  mkdirSync(locked); chmodSync(locked, 0o000);
  // Windows 의 `chmod` 는 폴더를 가리지 못한다(12-27 실측) — 정말 가려진 환경에서만 «볼 수 없는 경로» 를 잰다. 아니면 그 경로는 그냥 «아직 없음» 이다.
  const hidden = ((): boolean => { try { readdirSync(locked); return false; } catch { return true; } })();
  const dup = newPath();
  const first = await call("add_schedule", { ...base, wait_path: dup });
  const n = listSchedules().length;
  const err = async (a: object, owner: string | null = S, key = S): Promise<unknown> => (await callAs(owner, key, "add_schedule", { ...base, wait_path: newPath(), ...a })).error;
  const again = await call("add_schedule", { ...base, wait_path: dup });
  out.refuse = {
    cron: await err({ trigger_type: "cron", cron_expr: "0 0 * * *" }), relative: await err({ wait_path: "a/b" }), exists: await err({ wait_path: exists }),
    omit: await err({ report_default: "omit" }), say: await err({ prompt: "!say 끝" }), manager: await err({}, S, "worker:1"), own: await err({}, null, "scheduler:1"),
    dup: [again.error, again.id === first.id], rows: listSchedules().length - n,
  };
  if (hidden) out.locked = { error: await err({ wait_path: path.join(locked, "x") }), rows: listSchedules().length - n };
  chmodSync(locked, 0o700);
  out.doneOk = await call("update_schedule", { id: first.id, wait_done: true });
  out.doneGone = getSchedule(first.id!) === undefined;
}
for (const how of ["delete", "disable", "wait_done", "vanish"] as const) { // 줄에서 기다리는 사이
  const p = newPath(), m = mark(), open = block(), id = wait(p);
  writeFileSync(p, "");
  await until(() => entered > m.entered);
  if (how === "delete") deleteSchedule(id);
  if (how === "disable") updateSchedule(id, { enabled: false });
  if (how === "wait_done") await call("update_schedule", { id, wait_done: true });
  if (how === "vanish") unlinkSync(p);
  open();
  await sleep(BEATS);
  const queued = since(m), row = rowOf(id);
  if (how === "vanish") { writeFileSync(p, ""); await until(() => turns.length > m.turns); await sleep(BEATS); }
  out[`queue:${how}`] = { queued, row, total: since(m)[1] };
}
{ // 시한 — 안 생기면 한 번 안내, 그 뒤 생겨도 다시 안 돈다
  const p = newPath(), m = mark(), id = wait(p, Date.now() + 300);
  await sleep(150);
  const early = since(m)[1];
  await until(() => turns.length > m.turns);
  const text = turns.at(-1)!.text;
  await until(() => getSchedule(id) === undefined);
  writeFileSync(p, "");
  await sleep(BEATS);
  out.deadline = { early, total: since(m)[1], text };
}
{ // 감지와 시한이 겹침 — 줄에 서 있는 사이 시한이 와 합쳐진다
  const p = newPath(), m = mark(), open = block();
  writeFileSync(p, "");
  const id = wait(p, Date.now() + 200);
  await until(() => entered > m.entered);
  await sleep(300);
  open();
  await sleep(BEATS);
  out.overlap = { n: since(m), gone: getSchedule(id) === undefined };
}
{ // 시작을 못 적음 — 모델 0회, 성공으로 정산되지 않는다
  const p = newPath(), m = mark(), fix = breakSql(START_SQL), id = wait(p);
  writeFileSync(p, "");
  await until(() => getSchedule(id)?.lastStatus === "error");
  fix();
  await sleep(BEATS);
  out.startFails = { n: since(m), row: rowOf(id) };
}
{ // 시한에 시작도 실패도 못 적음(그냥 끄기는 된다) — 못 적었으면 켜진 채 남아, 풀리면 한 번 안내한다(시한 타이머 다시 걸기)
  const p = newPath(), m = mark(), id = wait(p, Date.now() + 100), fix = breakSql(/last_fired_at = \?/);
  await until(() => entered > m.entered);
  await sleep(100);
  const blocked = { turns: since(m)[1], on: getSchedule(id)?.enabled };
  fix();
  await until(() => turns.length > m.turns);
  await sleep(BEATS);
  out.writeBlocked = { blocked, total: since(m)[1], gone: getSchedule(id) === undefined };
}
{ // 결과만 못 적음 — 한 번 돈 일은 다시 돌지 않는다
  const p = newPath(), m = mark(), id = wait(p);
  let fix = (): void => {};
  const old = body;
  body = async (x) => { fix = breakSql(/last_status = '/); await old(x); };
  writeFileSync(p, "");
  await until(() => turns.length > m.turns);
  await sleep(BEATS);
  fix(); body = old;
  await sleep(BEATS);
  out.resultFails = { total: since(m)[1], row: rowOf(id) };
  deleteSchedule(id);
}
for (const how of ["delivery", "turn-failed", "archived"] as const) { // 실패 — 다시 돌리지 않는다
  const p = newPath(), m = mark(), old = body;
  if (how === "delivery") failDelivery = true;
  if (how === "turn-failed") body = async (x) => { await x.reply("합성 한도", { turnFailed: true }); };
  const id = wait(p, undefined, how === "archived" ? GONE : S);
  if (how === "archived") setThreadArchived(GONE, Date.now());
  writeFileSync(p, "");
  await until(() => getSchedule(id)?.lastStatus === "error");
  await sleep(BEATS);
  failDelivery = false; body = old;
  const row = getSchedule(id)!;
  out[`fail:${how}`] = { total: since(m)[1], row: rowOf(id), enable: enableBlock(row, Date.now()), external: plugin.startSchedule(id), again: (await call("update_schedule", { id, wait_done: true })).error };
}
{ // 한도 재개 저장소 오류 — 대기는 지나지 않아 시한이 그대로고 바로 돈다 · 보통 타이머는 종전대로 미뤄진다
  const p = newPath(), m = mark(), old = body, runAt = Date.now() + HOUR;
  const fix = breakSql(/limit_resumes/);
  let during: number | null | undefined;
  const id = wait(p, runAt);
  body = async (x) => { during = getSchedule(id)?.runAt; await old(x); };
  writeFileSync(p, "");
  await until(() => turns.length > m.turns);
  body = old;
  const m2 = mark(), due = Date.now() + 50;
  const t = addSchedule({ label: "보통", cronExpr: "", triggerType: "once", runAt: due, originThreadKey: S, prompt: "p", destChannel: "regr-wait", destTarget: "c" });
  bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id: t.id, action: "enable" } });
  await until(() => (getSchedule(t.id)?.runAt ?? 0) > due + 1000);
  fix();
  out.limitStore = { waitTurns: since(m)[1] - since(m2)[1], same: during === runAt, plainTurns: since(m2)[1] };
  deleteSchedule(t.id);
}
{ // 끝내기·고치기의 경계
  const p = newPath(), id = wait(p);
  const plain = addSchedule({ label: "보통", cronExpr: "", triggerType: "once", runAt: Date.now() + HOUR, originThreadKey: S, prompt: "p", destChannel: "regr-wait", destTarget: "c" });
  const e = async (name: string, a: object): Promise<unknown> => (await call(name, { id, ...a })).error;
  const guards = {
    other: (await callAs(OTHER, OTHER, "update_schedule", { id, wait_done: true })).error, manager: (await callAs(S, "worker:1", "update_schedule", { id, wait_done: true })).error,
    plain: (await call("update_schedule", { id: plain.id, wait_done: true })).error, plainKept: getSchedule(plain.id) !== undefined,
    prompt: await e("update_schedule", { prompt: "!say x" }), move: (await callAs(OTHER, OTHER, "update_schedule", { id, move_here: true })).error, enabled: await e("update_schedule", { enabled: false }), omit: await e("update_schedule", { report_default: "omit" }), run: await e("run_schedule", {}),
    untouched: JSON.stringify(rowOf(id)) === JSON.stringify({ on: true, status: null, err: null, at: null, runAt: getSchedule(id)!.runAt }),
  };
  deleteSchedule(plain.id);
  const timersNow = async (): Promise<boolean> => {
    let text = "";
    await handleTimers({ res: { writeHead: () => {}, setHeader: () => {}, end: (s: string) => { text = s; } } });
    return (JSON.parse(text) as { timers: Array<{ id: number }> }).timers.some((t) => t.id === id);
  };
  const shownWaiting = await timersNow();
  const m = mark(), old = body;
  let started: unknown;
  body = async (x) => { started = { done: await e("update_schedule", { wait_done: true }), block: enableBlock(getSchedule(id)!, Date.now()), shown: await timersNow() }; await old(x); };
  writeFileSync(p, "");
  await until(() => turns.length > m.turns && getSchedule(id) === undefined);
  body = old;
  // 시작 전에 끈 것은 다시 켤 수 있다
  const p2 = newPath(), off = wait(p2);
  updateSchedule(off, { enabled: false });
  const reenable = enableBlock(getSchedule(off)!, Date.now());
  deleteSchedule(off);
  out.bounds = { guards, shownWaiting, started, total: since(m)[1], reenable };
}
{ // 이어 가는 중에 플러그인만 다시 시작 — 아직 도는 대기를 «끊김» 으로 적지 않는다
  const p = newPath(), m = mark(), old = body, id = wait(p);
  let during: unknown;
  body = async (x) => { await plugin.stop(); await boot(); await sleep(BEATS); during = rowOf(id)?.status; await old(x); };
  writeFileSync(p, "");
  await until(() => turns.length > m.turns && getSchedule(id) === undefined);
  body = old;
  out.pluginRestart = { during, total: since(m)[1] };
}
for (const how of ["wait", "plain"] as const) { // 이어 가는 턴이 끝나기 직전에 사용자가 끼워 넣은 말
  const p = newPath(), m = mark(), old = body, sentBefore = sent.length;
  body = async (x) => {
    if (turns.length === m.turns + 1) void onMessage({ channel: "http-bridge", channelUserId: "u", threadKey: S, channelAddress: S, receivedAt: Date.now(), text: "잠깐, 이것도 봐 줘", reply: async () => {} } as Msg);
    await old(x);
  };
  let id: number;
  if (how === "wait") { id = wait(p); writeFileSync(p, ""); }
  else {
    id = addSchedule({ label: "보통", cronExpr: "", triggerType: "once", runAt: Date.now() + 50, originThreadKey: S, prompt: "p", destChannel: "regr-wait", destTarget: "c" }).id;
    bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id, action: "enable" } });
  }
  await until(() => turns.length > m.turns);
  await sleep(BEATS);
  body = old;
  out[`steered:${how}`] = { turns: turns.slice(m.turns).map((x) => [x.text.split("\n").pop(), x.kind]), sent: sent.length - sentBefore, row: rowOf(id) };
}
{ // 시작 기록은 대기 한 건에 한 번만 — 두 번째와 보통 타이머는 던진다
  const throws = (id: number): boolean => { try { startWait(id); return false; } catch { return true; } };
  const w = addSchedule({ label: "w", cronExpr: "", triggerType: "once", runAt: Date.now() + HOUR, waitPath: newPath(), originThreadKey: S, prompt: "p", destChannel: "regr-wait", destTarget: "c" }).id;
  const t = addSchedule({ label: "t", cronExpr: "", triggerType: "once", runAt: Date.now() + HOUR, originThreadKey: S, prompt: "p", destChannel: "regr-wait", destTarget: "c" }).id;
  out.startOnce = [throws(w), throws(w), throws(t), getSchedule(t)?.enabled];
  deleteSchedule(w); deleteSchedule(t);
}
out.leftovers = listSchedules().filter((r) => r.enabled).length;
out.home = existsSync(home);
print(out);
