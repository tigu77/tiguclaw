/**
 * `schedule-limit-rerun` 의 자식 — **앞 회차의 전달 재전송과 다시 켠 타이머가 겹친 채 데몬이 죽는다** (2026-12-26).
 * ★왜 두 프로세스인가: 실행 중 표시·재전송 대기는 메모리에 있다. 진짜로 끝내고(정산 없는 `process.exit`) 같은 홈으로 다시 떠야 부팅이 보는 것만 남는다.
 * 순서는 시간이 아니라 문(gate)으로 잡는다. argv: `<죽는 순서> <run|boot> <홈>` · 출력: 마지막 줄 JSON.
 */
import { assertIsolated, loadPluginModule } from "./_framework.js";

/** 부모가 실패를 설명할 때 읽는 «어디까지 갔나» 표식(stderr) — 시각은 이 프로세스가 뜬 뒤. */
const stage = (name: string): void => { process.stderr.write(`@stage ${name} +${Math.round(performance.now())}ms\n`); };
stage("본문 시작");
const [order, phase, home] = process.argv.slice(2) as [string, string, string];
process.env.TIGUCLAW_HOME = home;
assertIsolated();
const { initStore, getDb, saveSession } = await import("../../store/sessions.js");
initStore();
stage("저장소 준비");
const { getEventBus } = await import("../../core/eventbus.js");
const { __setMainHandlerForTest, enqueueThreadTurn } = await import("../../core/worker-jobs.js");
const { addSchedule, getSchedule, listSchedules, recordFiring } = await import("../../store/schedules.js");
const Plugin = (await loadPluginModule<{ default: new () => { startTrigger(b: unknown, d: unknown): Promise<void> } }>("../../../plugins/scheduler/src/index.ts")).default;
const { runScheduleFiring } = await loadPluginModule<{ runScheduleFiring: (r: unknown, b: unknown, d: unknown) => Promise<void> }>("../../../plugins/scheduler/src/runner.ts");
const { createSchedulerMcpServer } = await loadPluginModule<{ createSchedulerMcpServer: (h?: unknown) => { instance: unknown } }>("../../../plugins/scheduler/src/mcp.js");
stage("모듈 적재");
type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[] }> }>;
/** 도구는 그것을 부른 대화를 안다 — `move_here` 는 그 대화로 옮긴다. */
const callFrom = async (tk: string, name: string, args: unknown) => {
  const tools = (createSchedulerMcpServer({ turnSession: () => tk }).instance as { _registeredTools: Tools })._registeredTools;
  return JSON.parse((await tools[name]!.handler(args, {})).content[0]!.text) as { ok?: boolean };
};
const call = (name: string, args: unknown) => callFrom("dashboard:regr", name, args);
// 메인 핸들러처럼 그 대화의 줄에 세우고, 차례가 오면 «아직 유효한가» 만 묻는다(모델 없음).
__setMainHandlerForTest(async (m) => { await enqueueThreadTurn(m.threadKey, async () => { m.beforeTurn?.(); }); });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean): Promise<void> => { const end = Date.now() + 5000; while (!cond()) { if (Date.now() > end) throw new Error("시한"); await sleep(5); } };
const bus = getEventBus();
const row = () => { const r = listSchedules()[0]; return r === undefined ? null : [r.enabled, r.lastStatus]; };
const finish = (extra: object = {}): never => { console.log(`\n${JSON.stringify({ runs, sent, row: row(), err: listSchedules()[0]?.lastError ?? null, ...extra })}`); process.exit(0); };
let runs = 0;
const sent: string[] = [];

if (phase === "boot") {
  const p = new Plugin();
  await p.startTrigger(bus, { cwd: process.cwd(), recordFiring, aliveBeatMs: 30, runClaude: async () => { runs += 1; return { text: "재시작 뒤" }; }, dispatch: async (a: { text: string }) => { sent.push(a.text); } });
  stage("트리거 시작");
  const due = listSchedules()[0]?.runAt ?? 0;
  await sleep(Math.max(0, due - Date.now()) + 300);
  finish();
}

let release: () => void = () => {};
const gate = new Promise<void>((r) => { release = r; });
let retrying = false;
let sending = false;
let recovered = false;
let openSecond: () => void = () => {};
const secondGate = new Promise<void>((r) => { openSecond = r; });
let secondFailed = false;
bus.subscribe((e) => {
  if (e.type === "scheduler.recovered" || (e.type === "scheduler.error" && (e.payload as { phase?: string }).phase === "dispatch_retry")) {
    recovered = true;
    if (order === "window") finish({ late: Date.now() >= due });
  }
});
/** 다음 행 읽기 한 번이 던진다. */
const breakNextRead = (): void => {
  const db = getDb() as unknown as { prepare: (s: string) => unknown };
  const real = db.prepare.bind(db);
  db.prepare = (s) => { if (/FROM schedules WHERE id = \?/.test(s)) { db.prepare = real; throw new Error("합성 DB 읽기 실패"); } return real(s); };
};
const deps = {
  cwd: process.cwd(), recordFiring, retryDelayMs: 40,
  runClaude: async () => {
    runs += 1;
    const n = runs;
    if (n === 2 && (order === "running-ok" || order === "running-fail")) await new Promise(() => {});
    if (n === 2 && order.startsWith("off-running")) await secondGate;
    if (n === 2 && order === "off-running-fail") throw new Error("합성 둘째 실행 실패");
    return { text: `답${n}` };
  },
  dispatch: async (a: { text: string }) => {
    if (a.text === "답1" && order !== "run-now") {
      if (!retrying) { retrying = true; throw new Error("합성 전달 실패"); }
      sending = true;
      await gate;
      // 문이 열린 뒤 울릴 시각을 지나도록 붙잡는다 — 타이머 콜백보다 재전송 기록이 먼저 적힌다.
      if (order === "window") while (Date.now() < due + 20) { /* 이벤트 루프를 막는다 */ }
      if (order === "running-fail" || order === "accept-fails-both" || order === "moved-twice-fail") throw new Error("합성 재전송 실패");
    }
    if (a.text === "답2" && order === "second-fails" && !sent.includes("답1")) throw new Error("합성 둘째 전달 실패");
    if (a.text === "답2" && order === "off-running" && !secondFailed) { secondFailed = true; throw new Error("합성 둘째 전달 실패"); }
    sent.push(a.text);
  },
};
/** 그 대화의 줄을 막는다 → 여는 함수. */
const block = (tk: string): (() => void) => {
  let open: () => void = () => {};
  void enqueueThreadTurn(tk, () => new Promise<void>((r) => { open = r; }));
  return () => open();
};
const due = Date.now() + 1500;
const breakDelete = (): void => {
  const db = getDb() as unknown as { prepare: (s: string) => unknown };
  const real = db.prepare.bind(db);
  db.prepare = (s) => { if (/DELETE FROM schedules/.test(s)) throw new Error("합성 지우기 실패"); return real(s); };
};
const plugin = new Plugin();
// 옮긴 타이머는 진짜 «만든 대화에서 처리» 경로로(전용 세션 실행이 아니라 모델에 닿지 않는다).
await plugin.startTrigger(bus, { ...deps, aliveBeatMs: 30, ...(order.startsWith("moved-twice") ? { runClaude: undefined } : {}), ...(order === "moved-twice-db" ? { recordFiring: (...a: Parameters<typeof recordFiring>) => { recordFiring(...a); breakNextRead(); } } : {}) });
stage("트리거 시작");
const t = addSchedule({ label: "겹친타이머", cronExpr: "", triggerType: "once", runAt: due, prompt: "p", destChannel: "regr", destTarget: "c" });
if (order === "run-now") breakDelete();
await runScheduleFiring(t, bus, deps); // 울릴 시각 전의 «지금 실행» — 전달만 실패해 꺼진다
stage("첫 실행 끝");
if (order === "run-now") finish();
const on = (await call("update_schedule", { id: t.id, enabled: true })).ok === true;
stage("다시 켬");
switch (order) {
  case "before": // 재전송이 울릴 시각 전에 끝나고 그 전에 죽는다
    await until(() => sending);
    release();
    await until(() => recovered);
    finish({ on, early: Date.now() < due });
    break;
  case "window": // 울릴 시각은 지났는데 새 회차가 아직 시작 전 — 이벤트 구독에서 죽는다
    await until(() => sending);
    release();
    await sleep(3000);
    break;
  case "running-ok": case "running-fail": // 새 회차가 도는 사이 재전송이 끝나고 죽는다
    await until(() => runs === 2);
    release();
    await until(() => recovered);
    finish({ on });
    break;
  case "done": // 새 회차가 끝났는데 지우기만 못 했다 → 그 뒤 재전송이 끝나고 죽는다
    breakDelete();
    await until(() => sent.includes("답2"));
    release();
    await until(() => recovered);
    finish({ on });
    break;
  case "paused": // 재전송이 성공한 뒤 사람이 끈 타이머 — 재시작이 지우지 않는다
    await until(() => sending);
    release();
    await until(() => recovered);
    await call("update_schedule", { id: t.id, enabled: false });
    finish({ on });
    break;
  case "skipped": { // 새 회차가 줄에서 기다리다 꺼져 돌지 않았다 → 앞 회차 재전송이 종전대로 정산한다
    await until(() => sending);
    let open: () => void = () => {};
    const ahead = enqueueThreadTurn(`scheduler:${t.id}`, () => new Promise<void>((r) => { open = r; }));
    const second = runScheduleFiring(getSchedule(t.id), bus, deps);
    await call("update_schedule", { id: t.id, enabled: false });
    open();
    await ahead;
    await second;
    release();
    await until(() => recovered);
    finish({ on });
    break;
  }
  case "off-running": case "off-running-fail": { // 새 회차가 **도는 사이** 사람이 끄고 앞 회차 재전송이 성공했다 → 행은 새 회차의 것이라 지우지 않는다
    await until(() => sending);
    const second = runScheduleFiring(getSchedule(t.id), bus, deps);
    await until(() => runs === 2);
    await call("update_schedule", { id: t.id, enabled: false });
    release();
    await until(() => recovered);
    const kept = row();
    openSecond();
    await second;
    if (order === "off-running") await until(() => row() === null);
    await sleep(100); // 새 회차의 재전송이 나갈 시간
    finish({ on, kept });
    break;
  }
  case "off-queued": { // 새 회차가 줄에서 기다리는 사이 끄고 재전송이 성공했다 → 돌지 않고, 끈 행은 거짓 실패 없이 남는다
    await until(() => sending);
    const open = block(`scheduler:${t.id}`);
    const second = runScheduleFiring(getSchedule(t.id), bus, deps);
    await call("update_schedule", { id: t.id, enabled: false });
    release();
    await until(() => recovered);
    open();
    await second;
    finish({ on });
    break;
  }
  case "moved-twice": case "moved-twice-fail": case "moved-twice-db": { // 새 회차가 줄에서 두 번 옮겨져 건너뛰었다 → 그 실패 기록을 앞 회차 재전송(성공·실패)이 덮거나 지우지 않는다
    await until(() => sending);
    const chats = ["a", "b", "c"].map((k) => `dashboard:regr-${k}`);
    for (const c of chats) saveSession({ channel: "http-bridge", threadKey: c, claudeSessionId: c, model: null, systemPromptHash: null } as never);
    const open = chats.map(block);
    const move = async (i: number) => (await callFrom(chats[i]!, "update_schedule", { id: t.id, move_here: true })).ok === true;
    const moves = [await move(0)];
    const started = (await call("run_schedule", { id: t.id })).ok === true;
    await sleep(50);
    moves.push(await move(1));
    open[0]!();
    await sleep(50);
    moves.push(await move(2));
    open[1]!();
    await until(() => listSchedules()[0]?.lastError?.startsWith("dispatch") === false); // 앞 회차의 실패가 아닌 새 기록
    const skipped = listSchedules()[0]!.lastError;
    release();
    await until(() => recovered);
    finish({ on, moves, started, skipped });
    break;
  }
  case "accept-fails": case "accept-fails-both": { // 새 회차가 수락 단계의 DB 오류로 실패했다 → 앞 회차 재전송(성공·실패)이 그 실패를 덮거나 지우지 않는다
    await until(() => sending);
    const latest = getSchedule(t.id);
    breakNextRead();
    await runScheduleFiring(latest, bus, deps);
    release();
    await until(() => recovered);
    finish({ on });
    break;
  }
  case "second-fails": // 새 회차도 전달 실패로 재전송을 기다린다 → 앞 회차 재전송 성공이 그것을 지우지 않는다
    await until(() => sending);
    await runScheduleFiring(getSchedule(t.id), bus, { ...deps, retryDelayMs: 400 }); // 울릴 시각 전의 «지금 실행» — 짧은 재전송으로
    release();
    await until(() => recovered);
    { const kept = row(); await until(() => row() === null); finish({ on, kept }); }
}
