/**
 * `schedule-limit-rerun` 의 자식 — 진짜 스케줄러 플러그인·실행기·저장소·MCP 도구·자가 점검. 모델과 배달만 모의한다.
 * ★왜 자식인가: `limitResume.enabled` 를 홈 settings.json 으로 켜고 끈다.
 * 시각: 플러그인 시계(`SchedulerPluginDeps.now`)를 옮기고 박동을 짧게 한다 — 실제로 기다리지 않는다. 출력: 마지막 줄 JSON.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated, loadPluginModule } from "./_framework.js";

assertIsolated();
const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "sched-rerun-"));
process.env.TIGUCLAW_HOME = home;
const setEnabled = (on: boolean, locale = "ko"): void =>
  writeFileSync(path.join(home, "settings.json"), JSON.stringify({ locale, limitResume: { enabled: on } }));
setEnabled(true);

const { initStore, getDb, saveSession } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { markLimitResume } = await import("../../core/llm-runtime/resume-signal.js");
const { UserCancelledError } = await import("../../core/steering.js");
const { runHealthSweep } = await import("../../core/health-sweep.js");
const { __setMainHandlerForTest, enqueueThreadTurn } = await import("../../core/worker-jobs.js");
const st = await import("../../store/schedules.js");
const { addSchedule, deleteSchedule, getSchedule, listSchedules, markSchedulerAlive, recordFiring, updateSchedule } = st;
type Row = NonNullable<ReturnType<typeof getSchedule>>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 4000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(10); }
  return cond();
};
const BEAT = 30;
const beats = (): Promise<void> => sleep(BEAT * 6);

let offset = 0;
const now = (): number => Date.now() + offset;
type Outcome = "ok" | { limitAt: number; partial?: string } | "stop" | "fail";
const plans = new Map<number, Outcome[]>();
const runs: Array<{ id: number; text: string; late: boolean; tk: string }> = [];
let during: ((id: number) => void) | undefined;
const runClaude = async (i: { text: string; threadKey: string; triggerRun?: { id?: number; lateFrom?: number } }) => {
  const id = i.triggerRun?.id ?? -1;
  runs.push({ id, text: i.text, late: i.triggerRun?.lateFrom !== undefined, tk: i.threadKey });
  const p = plans.get(id)?.shift() ?? "ok";
  during?.(id);
  if (p === "ok") return { text: "합성 답" };
  if (p === "stop") throw new UserCancelledError();
  if (p === "fail") throw new Error("합성 실패");
  const e = new Error("합성 한도 — 모든 모델 " + "x".repeat(200));
  markLimitResume(e, p.limitAt, p.partial);
  throw e;
};
const sent: Array<{ id: number; text: string; to: string | null }> = [];
let dispatchFails = 0;
const dispatch = async (a: { scheduleId: number; text: string; destTarget: string | null }) => {
  if (dispatchFails > 0) { dispatchFails -= 1; throw new Error("합성 전달 실패"); }
  sent.push({ id: a.scheduleId, text: a.text, to: a.destTarget });
};
const bus = getEventBus();
const events: Array<{ id: number; error: string; willRetry: unknown }> = [];
bus.subscribe((e) => {
  const p = e.payload as { scheduleId?: number; error?: string; willRetry?: unknown };
  if (e.type === "scheduler.error") events.push({ id: p.scheduleId ?? -1, error: String(p.error), willRetry: p.willRetry });
});
const Plugin = (await loadPluginModule<{ default: new () => { startTrigger(b: unknown, d: unknown): Promise<void>; stop(): Promise<void> } }>("../../../plugins/scheduler/src/index.ts")).default;
const runner = await loadPluginModule<{ runScheduleFiring: (r: unknown, b: unknown, d: unknown, o?: unknown) => Promise<void>; startScheduleFiring: (r: unknown, b: unknown, d: unknown) => string }>("../../../plugins/scheduler/src/runner.ts");
const mcp = await loadPluginModule<{ createSchedulerMcpServer: (h?: unknown) => { instance: unknown } }>("../../../plugins/scheduler/src/mcp.js");
const deps = { cwd: process.cwd(), recordFiring, dispatch, runClaude, now };
type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[] }> }>;
const CHAT = "dashboard:regr-rerun";
saveSession({ channel: "http-bridge", threadKey: CHAT, claudeSessionId: "regr-rerun", model: null, systemPromptHash: null } as never);
const tools = (mcp.createSchedulerMcpServer({ turnSession: () => CHAT }).instance as { _registeredTools: Tools })._registeredTools;
const call = async (name: string, args: unknown) => JSON.parse((await tools[name]!.handler(args, {})).content[0]!.text) as Record<string, unknown>;
__setMainHandlerForTest(async () => {});

let plugin: InstanceType<typeof Plugin> | undefined;
const start = async (): Promise<void> => { plugin = new Plugin(); await plugin.startTrigger(bus, { ...deps, aliveBeatMs: BEAT }); };
const stop = async (): Promise<void> => { await plugin?.stop(); plugin = undefined; };
// 다음 정기 실행이 늘 20시간 뒤인 매일 식 — 검사 시각과 무관하다.
const dailyAt = (inMs: number): string => { const d = new Date(Date.now() + inMs); return `${d.getUTCMinutes()} ${d.getUTCHours()} * * *`; };
const daily = (label: string, extra: Partial<Parameters<typeof addSchedule>[0]> = {}): Row =>
  addSchedule({ label, cronExpr: dailyAt(20 * HOUR), timezone: "UTC", prompt: `${label} 지시`, destChannel: "regr", destTarget: "c", ...extra });
const fire = (r: Row): Promise<void> => runner.runScheduleFiring(getSchedule(r.id) ?? r, bus, deps);
const n = (r: { id: number }): number => runs.filter((x) => x.id === r.id).length;
const lastEvent = (r: { id: number }) => events.filter((e) => e.id === r.id).at(-1);
const limited = async (r: Row, inMs = 5 * HOUR, partial?: string): Promise<Row> => {
  plans.set(r.id, [{ limitAt: now() + inMs, ...(partial !== undefined ? { partial } : {}) }]);
  await fire(r);
  return getSchedule(r.id)!;
};
const out: Record<string, unknown> = {};
const section = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
  offset = 0; during = undefined; dispatchFails = 0; setEnabled(true);
  try { out[name] = await fn(); } catch (e) { out[name] = { threw: e instanceof Error ? `${e.message} ${e.stack?.split("\n")[1] ?? ""}` : String(e) }; }
  await stop();
  for (const r of listSchedules()) deleteSchedule(r.id);
};

await section("once", async () => {
  const r = daily("한번만", { keepRuns: 0 });
  const t0 = Date.now();
  const f = await limited(r);
  const sweep = runHealthSweep(t0 - 1).filter((x) => x.summary.includes("한번만")).map((x) => x.summary);
  const ev = lastEvent(r);
  const listed = (await call("list_schedules", { id: r.id })).items as Array<Record<string, unknown>>;
  await start();
  await beats();
  const early = n(r);
  updateSchedule(r.id, { prompt: "바꾼 지시", destTarget: "d", label: "바꾼 이름" });
  offset = 5 * HOUR + 3 * MIN;
  await until(() => n(r) === 2);
  await beats();
  const a = getSchedule(r.id)!;
  return { gapMin: Math.round((f.rerunAt! - t0) / MIN), status: f.lastStatus, raw: String(f.lastError).startsWith("runClaude: 합성 한도"), sweep, ev, listed: typeof listed[0]?.rerun_at === "string", early, total: n(r), text: runs.filter((x) => x.id === r.id).at(-1)!.text, to: sent.filter((x) => x.id === r.id), after: [a.rerunAt, a.lastStatus] };
});

await section("why", async () => {
  const res: Record<string, unknown> = {};
  const probe = async (name: string, r: Row, partial?: string) => {
    const t0 = Date.now();
    const f = await limited(r, 5 * HOUR, partial);
    res[name] = { rerunAt: f.rerunAt, err: f.lastError, ev: lastEvent(r)?.error, sweep: runHealthSweep(t0 - 1).filter((x) => x.summary.includes(r.label)).map((x) => x.summary)[0] };
  };
  await probe("partial", daily("부분"), "'Bash' had already started running");
  await probe("next", daily("다음먼저", { cronExpr: dailyAt(2 * HOUR) }));
  await probe("ended", daily("끝먼저", { endAt: Date.now() + 3 * HOUR }));
  setEnabled(false);
  await probe("off", daily("꺼짐"));
  // 한도가 아닌 실패는 종전 그대로.
  setEnabled(true);
  const plain = daily("일반실패");
  plans.set(plain.id, ["fail"]);
  await fire(plain);
  res.plain = [getSchedule(plain.id)!.rerunAt, getSchedule(plain.id)!.lastError];
  return res;
});

await section("again", async () => {
  const r = daily("재한도");
  await limited(r);
  await start();
  // 두 번째는 새 해제 시각, 세 번째는 지난 해제 시각 — 즉시 되풀이하지 않는다.
  plans.set(r.id, [{ limitAt: Date.now() + 9 * HOUR }, { limitAt: Date.now() }]);
  offset = 5 * HOUR + 3 * MIN;
  await until(() => n(r) === 2 && getSchedule(r.id)!.rerunAt !== null);
  const second = Math.round((getSchedule(r.id)!.rerunAt! - Date.now()) / MIN);
  await beats();
  const held = n(r);
  offset = 9 * HOUR + 3 * MIN;
  await until(() => n(r) === 3 && getSchedule(r.id)!.rerunAt !== null);
  const third = Math.round((getSchedule(r.id)!.rerunAt! - now()) / 1000);
  await beats();
  const held3 = n(r);
  offset += 3 * MIN;
  await until(() => n(r) === 4);
  await beats();
  return { second, held, third, held3, total: n(r), left: getSchedule(r.id)!.rerunAt };
});

await section("cancel", async () => {
  const ids: Record<string, number> = {};
  const mk = async (name: string, act: (id: number) => unknown) => { const r = daily(`취소-${name}`); await limited(r); ids[name] = r.id; await act(r.id); };
  await start();
  await mk("disable", (id) => call("update_schedule", { id, enabled: false }));
  await mk("offOn", async (id) => { await call("update_schedule", { id, enabled: false }); await call("update_schedule", { id, enabled: true }); });
  await mk("cron", (id) => call("update_schedule", { id, cron_expr: dailyAt(19 * HOUR) }));
  await mk("tz", (id) => updateSchedule(id, { timezone: "Etc/UTC" }));
  await mk("reboot", (id) => call("update_schedule", { id, trigger_type: "reboot" }));
  await mk("move", (id) => call("update_schedule", { id, move_here: true }));
  await mk("delete", (id) => call("delete_schedule", { id }));
  await mk("keep", async (id) => { const c = getSchedule(id)!; await call("update_schedule", { id, prompt: "새 지시", label: "취소-keep2", keep_runs: 0, cron_expr: c.cronExpr, timezone: c.timezone }); });
  const slots = Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, getSchedule(id)?.rerunAt === undefined ? "gone" : getSchedule(id)!.rerunAt !== null]));
  const moved = getSchedule(ids.move!)?.originThreadKey;
  const before = events.length;
  offset = 5 * HOUR + 3 * MIN;
  await until(() => runs.filter((x) => x.id === ids.keep).length === 2);
  await beats();
  return { slots, moved, runs: Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, runs.filter((x) => x.id === id).length])), noise: events.length - before };
});

await section("restart", async () => {
  // ① 대기 중 재시작 — 아직이면 그대로, 되면 한 번.
  const a = daily("재시작");
  await start();
  await limited(a);
  await stop();
  await start();
  await beats();
  const held = [n(a), getSchedule(a.id)!.rerunAt !== null];
  await stop();
  offset = 5 * HOUR + 3 * MIN;
  await start();
  await until(() => n(a) === 2);
  await beats();
  const one = n(a);
  await stop();
  offset = 0;
  // ② 다시 실행 시각과 그 뒤 정기 시각이 모두 꺼진 사이 지났다 — 보충 한 번뿐(늦은 실행 표식 유지).
  const slot = new Date(Date.now() - 2 * MIN); slot.setUTCSeconds(0, 0);
  const b = daily("겹침", { cronExpr: `${slot.getUTCMinutes()} ${slot.getUTCHours()} * * *` });
  getDb().prepare("UPDATE schedules SET created_at = ?, last_fired_at = ? WHERE id = ?").run(Date.now() - 48 * HOUR, Date.now() - 10 * HOUR, b.id);
  updateSchedule(b.id, { rerunAt: Date.now() - 5 * HOUR });
  markSchedulerAlive(Date.now() - 9 * HOUR);
  await start();
  await until(() => n(b) === 1);
  await beats();
  return { held, one, both: runs.filter((x) => x.id === b.id), slotLeft: getSchedule(b.id)!.rerunAt };
});

await section("wait", async () => {
  await start();
  const stale = daily("오래됨"); const ended = daily("끝남"); const off = daily("끔"); const extended = daily("만료뒤연장");
  updateSchedule(stale.id, { rerunAt: Date.now() - 25 * HOUR });
  await beats();
  const r1 = [n(stale), getSchedule(stale.id)!.rerunAt, getSchedule(stale.id)!.lastError, lastEvent(stale)?.error];
  // 기다리는 사이 종료 시각을 앞당겼다 — 박동이 행을 끄고, 이유를 알린다.
  updateSchedule(ended.id, { rerunAt: Date.now() - 1, endAt: Date.now() - 2 });
  await beats();
  const e = getSchedule(ended.id)!;
  const r2 = [n(ended), e.rerunAt, e.enabled, e.lastError];
  // 자동 만료로 꺼진 뒤 종료 시각만 늘린 행 — 돌지도, 박동마다 되풀이하지도 않는다.
  updateSchedule(extended.id, { enabled: false });
  updateSchedule(extended.id, { rerunAt: Date.now() - 1 });
  await beats();
  const r4 = [n(extended), getSchedule(extended.id)!.rerunAt, lastEvent(extended) ?? null];
  setEnabled(false);
  updateSchedule(off.id, { rerunAt: Date.now() - 1 });
  await beats();
  const r3 = [n(off), getSchedule(off.id)!.rerunAt, getSchedule(off.id)!.lastError];
  setEnabled(true);
  await beats();
  // 잠자기: 다시 실행 시각 뒤로 정기 시각까지 지났다 — 정기 실행에 맡긴다.
  const slot = new Date(Date.now() - 2 * MIN); slot.setUTCSeconds(0, 0);
  const sleepRow = daily("잠자기", { cronExpr: `${slot.getUTCMinutes()} ${slot.getUTCHours()} * * *` });
  updateSchedule(sleepRow.id, { rerunAt: Date.now() - HOUR });
  await beats();
  return { stale: r1, ended: r2, off: [...r3, n(off)], extended: r4, sleep: [n(sleepRow), getSchedule(sleepRow.id)!.rerunAt !== null] };
});

await section("say", async () => {
  await start();
  const r = daily("직송"); const empty = daily("빈직송");
  await limited(r); await limited(empty);
  updateSchedule(r.id, { prompt: "!say 오늘은 없음" });
  updateSchedule(empty.id, { prompt: "!say  " });
  const base = events.length;
  offset = 5 * HOUR + 3 * MIN;
  await until(() => sent.some((x) => x.id === r.id));
  await beats();
  return { sent: sent.filter((x) => x.id === r.id).length, emptyEvents: events.slice(base).filter((e) => e.id === empty.id).length, left: [getSchedule(r.id)!.rerunAt, getSchedule(empty.id)!.rerunAt] };
});

await section("others", async () => {
  await start();
  // 지금 실행이 먼저 성공 — 그 회차는 끝났다.
  const m = daily("지금"); await limited(m);
  const started = await call("run_schedule", { id: m.id });
  await until(() => n(m) === 2 && getSchedule(m.id)!.lastStatus === "ok");
  // /stop — 멈춘 회차는 다시 돌지 않는다.
  const s = daily("멈춤"); await limited(s);
  plans.set(s.id, ["stop"]);
  // 도는 사이 끔 — 걸지 않는다.
  const d = daily("도는중끔");
  plans.set(d.id, [{ limitAt: Date.now() + 5 * HOUR }]);
  during = (id) => { if (id === d.id) updateSchedule(id, { enabled: false }); };
  await fire(d);
  during = undefined;
  offset = 5 * HOUR + 3 * MIN;
  await until(() => n(s) === 2);
  await beats();
  offset = 0;
  // 전달 재전송 대기 중 다음 실행이 한도 — 재전송 성공이 다시 실행을 지우지 않는다.
  const q = daily("재전송");
  dispatchFails = 1;
  await runner.runScheduleFiring(q, bus, { ...deps, retryDelayMs: 150 });
  await limited(q);
  await until(() => sent.some((x) => x.id === q.id));
  await sleep(30);
  return { started: started.ok, manual: [n(m), getSchedule(m.id)!.rerunAt], stop: [n(s), getSchedule(s.id)!.rerunAt], offDuring: [n(d), getSchedule(d.id)!.rerunAt], retry: [getSchedule(q.id)!.lastStatus, getSchedule(q.id)!.rerunAt !== null] };
});

await section("kinds", async () => {
  await start();
  const b = daily("부팅", { triggerType: "reboot", cronExpr: "" });
  await limited(b);
  const bSet = getSchedule(b.id)!.rerunAt !== null;
  offset = 5 * HOUR + 3 * MIN;
  await until(() => n(b) === 2);
  await beats();
  const boot = [bSet, n(b), getSchedule(b.id)!.rerunAt, getSchedule(b.id)!.enabled];
  // 타이머 — 실행기 시계를 2분 당겨, 여유 2분 뒤가 곧 오게 한다.
  const mkTimer = (label: string) => addSchedule({ label, cronExpr: "", triggerType: "once", runAt: Date.now() + 60 * HOUR, prompt: "p", destChannel: "regr", destTarget: "c" });
  offset = -2 * MIN;
  const t = mkTimer("타이머");
  await limited(t, 700);
  const mid = getSchedule(t.id);
  const midState = [mid?.enabled, mid !== undefined && mid.rerunAt === mid.runAt, mid !== undefined && mid.runAt! - Date.now() < 1000];
  await until(() => getSchedule(t.id) === undefined, 3000);
  const timer = [n(t), getSchedule(t.id) === undefined];
  // 같은 해제 시각으로 두 번 실패해도 꺼지지 않는다.
  offset = 0;
  const same = mkTimer("같은시각");
  const at = Date.now() + 5 * HOUR;
  plans.set(same.id, [{ limitAt: at }, { limitAt: at }]);
  await fire(same);
  await call("run_schedule", { id: same.id });
  await until(() => n(same) === 2);
  await sleep(50);
  const sm = getSchedule(same.id)!;
  // 다시 실행하지 않는 실패는 종전대로 꺼 둔다.
  const no = mkTimer("부분타이머");
  await limited(no, 5 * HOUR, "'Bash' had already started running");
  const nr = getSchedule(no.id)!;
  // 다시 실행을 기다리는 타이머도 설정을 끄면 돌지 않는다.
  offset = -2 * MIN;
  const toff = mkTimer("끈타이머");
  await limited(toff, 700);
  setEnabled(false);
  await until(() => getSchedule(toff.id)!.enabled === false, 3000);
  const tr = getSchedule(toff.id)!;
  setEnabled(true);
  offset = 0;
  return { boot, midState, timer, timerOff: [n(toff), tr.enabled, tr.rerunAt, tr.lastError], same: [n(same), sm.enabled, sm.rerunAt === at + 2 * MIN, sm.runAt === at + 2 * MIN], no: [nr.enabled, nr.rerunAt, nr.lastStatus] };
});

await section("text", async () => {
  const len: Record<string, number> = {};
  for (const loc of ["ko", "en"]) {
    const c = JSON.parse(readFileSync(new URL(`../../../locales/${loc}.json`, import.meta.url), "utf8")) as Record<string, string>;
    // 가장 긴 시각 표현을 넣어 잰다(자가 점검은 90자에서 자른다).
    const when = c["srv.resetAt.date"]!.replace("{month}", c["srv.resetAt.month12"]!).replace("{day}", "27").replace("{time}", c["srv.resetAt.timeAm"]!.replace("{h}", "12").replace("{mm}", "59")).replace("{rel}", c["srv.resetAt.inHours.other"]!.replace("{n}", "23"));
    for (const k of ["off", "partial", "next", "ended", "stale"]) len[`${loc}.${k}`] = c["srv.schedule.limitNoRerun"]!.replace("{why}", c[`srv.schedule.noRerun.${k}`]!.replace("{when}", when)).length;
  }
  return len;
});

// ── B: 실행기의 DB 읽기·쓰기가 던진다 ───────────────────────────────────────
const leaked: string[] = [];
process.on("unhandledRejection", (e) => { leaked.push(`rejection ${String(e)}`); });
process.on("uncaughtException", (e) => { leaked.push(`exception ${String(e)}`); });
const db = getDb();
const realPrepare = db.prepare.bind(db);
/** `re` 에 맞는 문장을 `skip` 번 지나친 뒤 `times` 번 던진다. */
const breakSql = (re: RegExp, times: number, skip = 0): (() => number) => {
  let hit = 0;
  (db as { prepare: unknown }).prepare = (sql: string) => {
    if (re.test(sql)) { hit += 1; if (hit > skip && hit <= skip + times) throw new Error("합성 DB 읽기 실패"); }
    return realPrepare(sql);
  };
  return () => { (db as { prepare: unknown }).prepare = realPrepare; return Math.min(Math.max(0, hit - skip), times); };
};
const READ_ONE = /FROM schedules WHERE id = \?/;

await section("dbAccept", async () => {
  const r = daily("수락실패");
  const fix = breakSql(READ_ONE, 1);
  void runner.runScheduleFiring(r, bus, deps);
  await sleep(30);
  const broke = fix();
  const a = getSchedule(r.id)!;
  const ev = lastEvent(r)?.error;
  await fire(r);
  return { broke, first: [a.lastStatus, a.lastError, a.enabled], ev, next: [n(r), getSchedule(r.id)!.lastStatus] };
});
await section("dbCron", async () => {
  const r = daily("매초", { cronExpr: "* * * * * *" });
  await start();
  const fix = breakSql(READ_ONE, 1);
  const status = () => (realPrepare("SELECT last_status s FROM schedules WHERE id = ?").get(r.id) as { s: string | null }).s;
  await until(() => status() !== null, 2500);
  const err = status();
  const broke = fix();
  await until(() => n(r) >= 1, 2500);
  return { broke, err, ran: n(r) >= 1 };
});
await section("dbBody", async () => {
  // 수락은 지나고 본문의 첫 읽기가 던진다 — `run_schedule` 처럼 본문 Promise 를 버리는 호출.
  const r = daily("본문실패");
  let fix = breakSql(READ_ONE, 1, 1);
  const outcome = runner.startScheduleFiring(r, bus, deps);
  await sleep(50);
  const broke = fix();
  const body = [getSchedule(r.id)!.lastStatus, n(r)];
  // 적기까지 못 한다 — 그래도 데몬은 산다. 다음 회차는 돈다(겹침 표시가 남지 않는다).
  fix = breakSql(/UPDATE schedules|FROM schedules WHERE id/, 50);
  void runner.runScheduleFiring(r, bus, deps);
  await sleep(50);
  const broke2 = fix();
  await fire(r);
  return { outcome, broke, body, broke2: broke2 >= 2, next: [n(r), getSchedule(r.id)!.lastStatus] };
});
await section("dbTimer", async () => {
  // 울림 콜백의 읽기 — 던지지 않고, 타이머를 잃지 않는다.
  const t = addSchedule({ label: "타이머읽기", cronExpr: "", triggerType: "once", runAt: Date.now() + 200, prompt: "p", destChannel: "regr", destTarget: "c" });
  await start();
  const fix = breakSql(READ_ONE, 1);
  await sleep(400);
  const broke = fix();
  const armed = (plugin as unknown as { timers: Map<number, unknown> }).timers.has(t.id);
  // 수락 단계의 실패는 다른 실패처럼 꺼 둔다.
  const u = addSchedule({ label: "타이머수락", cronExpr: "", triggerType: "once", runAt: Date.now() + HOUR, prompt: "p", destChannel: "regr", destTarget: "c" });
  const fix2 = breakSql(READ_ONE, 1);
  await runner.runScheduleFiring(u, bus, deps);
  fix2();
  const ur = getSchedule(u.id)!;
  return { broke, armed, enabled: getSchedule(t.id)?.enabled, accept: [ur.enabled, ur.lastStatus] };
});
await section("dbSettle", async () => {
  await start();
  const mk = (label: string) => addSchedule({ label, cronExpr: "", triggerType: "once", runAt: Date.now() + HOUR, prompt: "p", destChannel: "regr", destTarget: "c" });
  // 결과를 적은 직후의 읽기를 던지게 한다 — 기록이 끝난 순간부터 `times` 번.
  const afterRecord = (skip: number) => {
    let fix: (() => number) | undefined;
    return { rec: (id: number, r: Parameters<typeof recordFiring>[1]) => { recordFiring(id, r); fix ??= breakSql(READ_ONE, 1, skip); }, done: () => fix?.() ?? 0 };
  };
  // ① 성공을 적은 뒤 정산 읽기 실패 — 결과를 실패로 덮지 않는다.
  const okRow = mk("성공뒤");
  const a = afterRecord(0);
  const base = events.length;
  await runner.runScheduleFiring(okRow, bus, { ...deps, recordFiring: a.rec });
  const okBroke = a.done();
  const okState = [getSchedule(okRow.id)?.lastStatus, events.slice(base).filter((e) => e.id === okRow.id).length];
  deleteSchedule(okRow.id);
  // ② 다시 실행을 건 뒤 다시 걸기가 실패(실행기의 읽기 · 스케줄러의 toggle 읽기) — 박동이 회수해 울린다.
  const rearm: unknown[] = [];
  for (const skip of [0, 1]) {
    offset = -2 * MIN;
    const t = mk(`다시걸기${skip}`);
    const b = afterRecord(skip);
    plans.set(t.id, [{ limitAt: now() + 400 }]);
    await runner.runScheduleFiring(t, bus, { ...deps, recordFiring: b.rec });
    const broke = b.done();
    const armed = (plugin as unknown as { timers: Map<number, unknown> }).timers.has(t.id);
    offset = 0;
    await until(() => getSchedule(t.id) === undefined, 3000);
    rearm.push([broke, armed, n(t), getSchedule(t.id) === undefined]);
  }
  return { okBroke, okState, rearm };
});
await section("dst", async () => {
  // 서머타임이 끝나 겹치는 한 시간 — `croner` 는 이미 지난 01:30 을 «다음» 으로 준다.
  const { whyNoRerun } = await import("../../core/schedule-rerun.js");
  const { scheduleTiming } = await import("../../core/schedule-timing.js");
  const r = daily("겹치는시간", { cronExpr: "30 1 * * *", timezone: "America/New_York" });
  const at = Date.parse("2026-11-01T06:02:00Z");
  return { set: whyNoRerun(r, at, Date.parse("2026-11-01T05:30:05Z"), process.cwd()), due: whyNoRerun(r, at, at + 10_000, process.cwd()), next: new Date(scheduleTiming(r, at).nextRun!).toISOString() };
});
await section("timerMove", async () => {
  // 기다리는 타이머를 옮기면 그 한 번은 새 자리에서 한 번 — 설정을 끄면 옮긴 뒤에도 돌지 않는다.
  await start();
  const mk = (label: string) => addSchedule({ label, cronExpr: "", triggerType: "once", runAt: Date.now() + HOUR, prompt: "p", destChannel: "regr", destTarget: "c" });
  const res: unknown[] = [];
  for (const off of [false, true]) {
    offset = -2 * MIN;
    const t = mk(`옮긴타이머${off}`);
    await limited(t, 600);
    const mv = await call("update_schedule", { id: t.id, move_here: true });
    if (off) setEnabled(false);
    await until(() => (off ? getSchedule(t.id)!.enabled === false : getSchedule(t.id) === undefined), 3000);
    res.push([mv.ok, runs.filter((x) => x.id === t.id).map((x) => (x.tk === CHAT ? "새 자리" : "전용")), getSchedule(t.id)?.enabled ?? "gone"]);
    setEnabled(true);
  }
  return res;
});
await section("dbDrop", async () => {
  // 포기 기록 뒤의 읽기가 던져도 되살아나지 않는다(기록·끄기가 한 문장).
  offset = -2 * MIN;
  const t = addSchedule({ label: "포기타이머", cronExpr: "", triggerType: "once", runAt: Date.now() + HOUR, prompt: "p", destChannel: "regr", destTarget: "c" });
  let fix: (() => number) | undefined;
  await limited(t, 500);
  plugin = new Plugin();
  await plugin.startTrigger(bus, { ...deps, aliveBeatMs: BEAT, recordFiring: (id: number, r: Parameters<typeof recordFiring>[1]) => { recordFiring(id, r); fix ??= breakSql(READ_ONE, 1); } });
  setEnabled(false);
  await until(() => fix !== undefined, 3000);
  await sleep(20);
  fix?.();
  const r = getSchedule(t.id)!;
  return [n(t), r.enabled, r.rerunAt, (plugin as unknown as { timers: Map<number, unknown> }).timers.has(t.id)];
});
await section("dbSettled", async () => {
  // 결과는 적었는데 정산만 못 한 채 재시작 — 다시 울리지 않고 정산만 마친다. 울리기 전에 죽은 것은 종전대로 늦게 한 번.
  const mk = (label: string) => addSchedule({ label, cronExpr: "", triggerType: "once", runAt: Date.now() - 1000, prompt: "p", destChannel: "regr", destTarget: "c" });
  const okT = mk("성공정산"); const badT = mk("실패정산"); const never = mk("안울림");
  let fix: (() => number) | undefined;
  await runner.runScheduleFiring(okT, bus, { ...deps, recordFiring: (id: number, r: Parameters<typeof recordFiring>[1]) => { recordFiring(id, r); fix ??= breakSql(READ_ONE, 1); } });
  const broke = fix!();
  const left = getSchedule(okT.id)?.enabled;
  plans.set(badT.id, ["fail"]);
  fix = undefined;
  await runner.runScheduleFiring(badT, bus, { ...deps, recordFiring: (id: number, r: Parameters<typeof recordFiring>[1]) => { recordFiring(id, r); fix ??= breakSql(READ_ONE, 1); } });
  fix!();
  // 대화의 타이머(한도 이어가기의 다음 묶음)는 같은 모양이어도 종전대로 울린다.
  const chat = addSchedule({ label: "대화타이머", cronExpr: "", triggerType: "once", runAt: Date.now() - 1000, prompt: "p", destChannel: "regr", destTarget: "c", originThreadKey: CHAT });
  recordFiring(chat.id, { ok: true });
  await start();
  await until(() => n(never) === 1 && n(chat) === 1);
  await beats();
  return { broke, left, chat: n(chat), ok: [n(okT), getSchedule(okT.id) === undefined], bad: [n(badT) - 1, getSchedule(badT.id)?.enabled], never: n(never) };
});
await section("queued", async () => {
  // 다시 실행이 줄에서 기다리는 사이 취소 — 모델을 부르지 않는다. 그대로 둔 것은 돈다(대조).
  await start();
  const res: Record<string, number> = {};
  for (const [name, act] of [["cron", (id: number) => call("update_schedule", { id, cron_expr: dailyAt(18 * HOUR) })], ["move", (id: number) => call("update_schedule", { id, move_here: true })], ["keep", async () => {}]] as const) {
    const r = daily(`줄-${name}`);
    let release: () => void = () => {};
    const blocker = enqueueThreadTurn(`scheduler:${r.id}`, () => new Promise<void>((ok) => { release = ok; }));
    updateSchedule(r.id, { rerunAt: Date.now() - 1 });
    await beats();
    await act(r.id);
    release();
    await blocker;
    await beats();
    res[name] = n(r);
  }
  return res;
});
await section("retryTimer", async () => {
  // 앞 전달의 재전송이 성공해도, 그사이 다시 켜져 다시 실행을 기다리는 타이머는 지우지 않는다.
  const t = addSchedule({ label: "재전송타이머", cronExpr: "", triggerType: "once", runAt: Date.now() + HOUR, prompt: "p", destChannel: "regr", destTarget: "c" });
  dispatchFails = 1;
  await runner.runScheduleFiring(t, bus, { ...deps, retryDelayMs: 150 });
  const offAfterFail = getSchedule(t.id)!.enabled;
  updateSchedule(t.id, { enabled: true });
  await limited(t);
  await until(() => sent.some((x) => x.id === t.id));
  await sleep(30);
  const r = getSchedule(t.id);
  // 대조 — 그대로 꺼져 있으면 종전대로 지운다.
  const c = addSchedule({ label: "재전송대조", cronExpr: "", triggerType: "once", runAt: Date.now() + HOUR, prompt: "p", destChannel: "regr", destTarget: "c" });
  dispatchFails = 1;
  await runner.runScheduleFiring(c, bus, { ...deps, retryDelayMs: 60 });
  await until(() => getSchedule(c.id) === undefined, 1500);
  return { offAfterFail, kept: [r?.enabled, r !== undefined && r.rerunAt !== null], control: getSchedule(c.id) === undefined };
});
await section("dbSay", async () => {
  // 칸을 못 비우면 보내지 않는다 — 보낸 뒤에 비우면, 쓰기가 막힌 동안 박동마다 같은 문구가 나간다.
  const r = daily("직송쓰기", { prompt: "!say 한 번만" });
  updateSchedule(r.id, { rerunAt: Date.now() - 1 });
  await start();
  const fix = breakSql(/UPDATE schedules/, 1e9);
  await beats();
  const broke = fix() > 0;
  const during = sent.filter((x) => x.id === r.id).length;
  await until(() => sent.some((x) => x.id === r.id));
  await beats();
  return { broke, during, after: sent.filter((x) => x.id === r.id).length };
});
await section("dbRetry", async () => {
  const r = daily("재전송기록");
  dispatchFails = 2;
  await runner.runScheduleFiring(r, bus, { ...deps, retryDelayMs: 60 });
  const fix = breakSql(/UPDATE schedules/, 1);
  await sleep(200);
  return { broke: fix() };
});
await sleep(50);
out.leaked = leaked;
console.log(`\n${JSON.stringify(out)}`);
process.exit(0);
