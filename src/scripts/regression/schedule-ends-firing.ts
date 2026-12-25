/**
 * 회귀: **기간 반복 예약의 종료 — 실제 발화** (2026-12-21, 설계 docs/decisions/2026-12-20-schedule-review-next-release.md §4.2·§8 사례 1·2·3·4·5·6·8·9).
 *
 * 끝은 «이 시각부터 받지 않는다». 판정은 실행 입구(동기 수락, 최신 행)이고, 박동이 30초 안에 행을 끄고 크론을 내린다(지우지 않는다).
 * 대조군(끝 없는 같은 식)을 함께 두고 실제 실행 여부·활성 목록을 같이 본다.
 *
 * 시계: 반복 예약의 시계는 전역 `Date`·`setTimeout` 을 쓰므로 실제 시계 + 지금 기준 상대 시각 + 초 단위 크론(6필드) + `aliveBeatMs` 주입으로 짧게 돈다.
 *  수락 시각만 바꿔야 하는 `run_schedule` 경계는 플러그인 시계 주입(`SchedulerPluginDeps.now`)으로 본다.
 * 등급: **동작** — 진짜 플러그인·실행기·파사드·코어 이음·저장소·MCP 핸들러·슬래시 명령. 모델·배달만 모의(대화 갈래는 사람 대화의 문만 가짜).
 */
import { registerChannelOutbound, unregisterChannelOutbound } from "../../core/channel-outbound.js";
import { handleSchedule } from "../../core/entry/slash-commands.js";
import { runHealthSweep } from "../../core/health-sweep.js";
import { scheduleTiming } from "../../core/schedule-timing.js";
import { enqueueThreadTurn, mainMessageHandler, __setMainHandlerForTest } from "../../core/worker-jobs.js";
import { getDb, initStore, saveSession } from "../../store/sessions.js";
import { addSchedule, deleteSchedule, expireSchedules, getSchedule, listSchedules, markSchedulerAlive, recordFiring, updateSchedule, type ScheduleRow } from "../../store/schedules.js";
import { assert, assertIsolated, loadPluginModule, type Assertion, type RegressionCheck } from "./_framework.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 3000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(15);
  }
  return cond();
};
/** 초 단위 크론의 다음 틱 직후 — 끝을 여기 두면 끝 전 실행이 반드시 한 번 있고 기다림은 1초 안이다. */
const afterNextTick = (): number => Math.ceil((Date.now() + 100) / 1000) * 1000 + 250;
const iso = (n: number | null | undefined): string | null => (typeof n === "number" ? new Date(n).toISOString() : null);
type Plugin = { startTrigger: (b: unknown, d?: unknown) => Promise<void>; stop: () => Promise<void>; startSchedule: (id: number) => boolean };
type Fire = { id: number; at: number; tk: string };
type RunnerDepsLike = Record<string, unknown>;

export const check: RegressionCheck = {
  name: "schedule-ends-firing",
  guards:
    "기간 반복 예약이 끝난 뒤에도 늦게 깬 콜백·보충·`!say`·지금 실행으로 다시 돌거나, 자동 만료가 이미 받아들인 실행·마지막 결과 재전송을 사용자 «끄기» 처럼 취소하거나, 연장·해제한 예약이 옛 끝으로 꺼지던 위험(#198)",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    initStore();
    const out: Assertion[] = [];
    const cleanup: number[] = [];
    const prevHandler = mainMessageHandler();
    const Plugin = (await loadPluginModule<{ default: new () => Plugin }>("../../../plugins/scheduler/src/index.ts")).default;
    const runner = await loadPluginModule<{
      runScheduleFiring: (r: unknown, b: unknown, d: unknown, o?: unknown) => Promise<void>;
      startScheduleFiring: (r: unknown, b: unknown, d: unknown, o?: unknown) => string;
      expiryBusyIds: () => number[];
    }>("../../../plugins/scheduler/src/runner.ts");
    const mcp = await loadPluginModule<{ createSchedulerMcpServer: (h?: unknown) => { instance: unknown } }>("../../../plugins/scheduler/src/mcp.js");
    type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[] }> }>;
    const tools = (mcp.createSchedulerMcpServer({ turnSession: () => null }).instance as { _registeredTools: Tools })._registeredTools;
    const call = async (name: string, args: unknown) => JSON.parse((await tools[name]!.handler(args, {})).content[0]!.text) as Record<string, unknown>;
    let onEvent: ((e: { type: string; payload?: unknown }) => void) | undefined;
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const bus = { publish: (e: { type: string; payload: Record<string, unknown> }) => published.push(e), subscribe: (fn: typeof onEvent) => { onEvent = fn; return () => {}; } };
    const fired: Fire[] = [];
    const firedOf = (id: number) => fired.filter((f) => f.id === id);
    const failing = new Set<number>();
    const dispatched: Array<{ id: number; at: number }> = [];
    const dispatchFail = new Map<number, number>(); // id → 남은 실패 횟수(-1 = 늘)
    const dispatch = async (a: { scheduleId: number }) => {
      const n = dispatchFail.get(a.scheduleId) ?? 0;
      if (n !== 0) { if (n > 0) dispatchFail.set(a.scheduleId, n - 1); throw new Error("합성 전달 실패"); }
      dispatched.push({ id: a.scheduleId, at: Date.now() });
    };
    const runClaude = async (i: { threadKey: string; triggerRun?: { id?: number } }) => {
      const id = i.triggerRun?.id ?? -1;
      fired.push({ id, at: Date.now(), tk: i.threadKey });
      if (failing.has(id)) throw new Error("합성 실행 실패");
      return { text: "합성 답" };
    };
    const baseDeps = { cwd: process.cwd(), recordFiring, dispatch, runClaude };
    const crons = (p: Plugin) => (p as unknown as { crons: Map<number, unknown> }).crons;
    const row = (label: string, extra: Partial<Parameters<typeof addSchedule>[0]> = {}): ScheduleRow => {
      const r = addSchedule({ label, cronExpr: "* * * * * *", prompt: `${label} 지시`, destChannel: "regr-endf", destTarget: "c", ...extra });
      cleanup.push(r.id);
      return r;
    };
    const backdate = (id: number, createdAt: number) => getDb().prepare(`UPDATE schedules SET created_at = ? WHERE id = ?`).run(createdAt, id);
    const retire = (...ids: number[]) => { for (const id of ids) deleteSchedule(id); };
    // 1분 전 한 번만 있는 슬롯(매일) — 분 경계와 무관하게 «직전 예정» 이 결정적이다.
    const minuteAgo = (): { expr: string; slot: number } => {
      const d = new Date(Date.now() - 60_000);
      d.setUTCSeconds(0, 0);
      return { expr: `${d.getUTCMinutes()} ${d.getUTCHours()} * * *`, slot: d.getTime() };
    };
    registerChannelOutbound("regr-endf", { deliver: async () => ({ messageIds: [1] }), defaultOutboundTarget: async () => "c" } as never);
    const A = "dashboard:regr-endf-a";
    const B = "dashboard:regr-endf-b";
    for (const k of [A, B]) saveSession({ channel: "http-bridge", threadKey: k, claudeSessionId: `regr-endf-${k}`, model: null, systemPromptHash: null } as never);

    try {
      // ── 사례 1·2·3 — 끝 전엔 돌고, 끝 뒤엔 박동 한 번 안에 꺼지고 크론 맵에서 빠진다 · 마지막 실패는 보존 ─────────────
      __setMainHandlerForTest(async () => {});
      markSchedulerAlive(Date.now());
      const start = Date.now();
      const endL = afterNextTick();
      const L = row("regr-endf-정상", { endAt: endL });
      const F = row("regr-endf-실패", { endAt: endL });
      const C = row("regr-endf-대조");
      failing.add(F.id);
      const p1 = new Plugin();
      await p1.startTrigger(bus, { ...baseDeps, aliveBeatMs: 100 });
      await until(() => Date.now() > endL + 250 && getSchedule(L.id)?.enabled === false && getSchedule(F.id)?.enabled === false, 4000);
      const cAfterEnd = firedOf(C.id).filter((f) => f.at > L.endAt! + 200).length;
      const inMap = { L: crons(p1).has(L.id), F: crons(p1).has(F.id), C: crons(p1).has(C.id) };
      await until(() => firedOf(C.id).filter((f) => f.at > L.endAt! + 200).length > 0, 1500);
      await p1.stop();
      const lListed = (await call("list_schedules", { id: L.id })).items as Array<Record<string, unknown>>;
      out.push(
        assert(
          "★★사례1·3 끝 전엔 실행되고(≥1) 끝 뒤 시작한 실행은 0 · 박동 한 번 안에 **꺼지고 크론 맵에서 빠진다**(지우지 않는다) · 목록 next_run null·ended:true · 대조군(끝 없음)은 끝 뒤에도 계속 돈다",
          firedOf(L.id).length >= 1 && firedOf(L.id).every((f) => f.at < L.endAt! + 100) && getSchedule(L.id)?.enabled === false && !inMap.L &&
            lListed[0]?.next_run === null && lListed[0]?.ended === true && inMap.C && firedOf(C.id).filter((f) => f.at > L.endAt! + 200).length >= 1,
          { L: firedOf(L.id).map((f) => f.at - L.endAt!), inMap, cAfterEnd, listed: lListed[0] && [lListed[0].enabled, lListed[0].next_run, lListed[0].ended] },
        ),
      );
      const sweep = runHealthSweep(start - 1).filter((f) => f.kind === "schedule_failure" && f.summary.includes(F.label));
      out.push(
        assert(
          "★사례2 마지막 실행이 실패해도 끝은 집행된다 — `last_status=error`·`last_error` 보존 · 끝 뒤 박동에서 꺼짐 · 자가 진단 1건",
          firedOf(F.id).length >= 1 && getSchedule(F.id)?.lastStatus === "error" && String(getSchedule(F.id)?.lastError).includes("합성 실행 실패") &&
            getSchedule(F.id)?.enabled === false && !inMap.F && sweep.length === 1,
          { F: getSchedule(F.id) && [getSchedule(F.id)!.enabled, getSchedule(F.id)!.lastStatus, getSchedule(F.id)!.lastError], sweep },
        ),
      );
      retire(L.id, F.id, C.id);
      failing.clear();

      // ── 사례 3 — 박동 전 입구: 늦게 깬 콜백·`!say` 를 거절, 대조군은 실행 ───────────────────────
      const lateCb = row("regr-endf-늦은콜백", { endAt: Date.now() - 5 });
      const sayEnded = row("regr-endf-say끝", { prompt: "!say 끝났다", endAt: Date.now() - 5 });
      const sayCtl = row("regr-endf-say대조", { prompt: "!say 대조" });
      const lateCtl = row("regr-endf-콜백대조");
      dispatched.length = 0;
      for (const r of [lateCb, sayEnded, sayCtl, lateCtl]) await runner.runScheduleFiring(r, bus, baseDeps);
      out.push(
        assert(
          "★사례3 박동 전(켜진 채 끝 지남) 입구가 **늦게 깬 크론 콜백**·`!say` 직송을 받지 않는다(발화·배달 0, 기록 0) · 끝 없는 대조군은 실행",
          firedOf(lateCb.id).length === 0 && !dispatched.some((d) => d.id === sayEnded.id) && getSchedule(sayEnded.id)?.lastStatus === null && getSchedule(lateCb.id)?.lastStatus === null &&
            dispatched.some((d) => d.id === sayCtl.id) && firedOf(lateCtl.id).length === 1,
          { late: firedOf(lateCb.id).length, say: dispatched.map((d) => d.id), ids: [sayEnded.id, sayCtl.id] },
        ),
      );
      retire(lateCb.id, sayEnded.id, sayCtl.id, lateCtl.id);

      // ── 사례 3 — `run_schedule` 경계: 실제 MCP 핸들러, 수락 시각만 주입 ─────────────────────────
      const E = Date.now() + 3_600_000; // 실제 시계로는 아직 끝 전 — 도구·훅이 따로 판정하면 «started» 가 된다
      const R = row("regr-endf-지금실행", { cronExpr: "0 8 * * *", endAt: E });
      let fakeNow = E - 1;
      const p2 = new Plugin();
      await p2.startTrigger(bus, { ...baseDeps, aliveBeatMs: 100, now: () => fakeNow });
      const r1 = await call("run_schedule", { id: R.id });
      await until(() => firedOf(R.id).length === 1, 2000);
      await sleep(50);
      fakeNow = E;
      const r2 = await call("run_schedule", { id: R.id });
      fakeNow = E + 1;
      const r3 = await call("run_schedule", { id: R.id });
      await sleep(150);
      await p2.stop();
      out.push(
        assert(
          "★★사례3 `run_schedule` 을 끝 1ms 전·정확히 끝·끝 뒤에 부르면 응답 started/ended/ended 와 실제 발화 1/0/0 이 일치 — 수락 시각만 끝 이후여도 «시작했다» 가 거짓이 되지 않는다(판정 한 번)",
          r1.ok === true && r1.started === true && r2.ok === false && r2.error === "ended" && r3.error === "ended" && String(r3.note).includes("ends_at") &&
            firedOf(R.id).length === 1 && getSchedule(R.id)?.enabled === true,
          { r1, r2, r3, fired: firedOf(R.id).length },
        ),
      );
      retire(R.id);

      // ── 사례 4 — 꺼진 동안 만료 후 재기동: 등록 0·보충 0·꺼짐, 대조군은 보충 ───────────────────────
      const ma = minuteAgo();
      const now4 = Date.now();
      markSchedulerAlive(now4 - 3 * 3_600_000);
      const M = row("regr-endf-꺼진동안만료", { cronExpr: ma.expr, timezone: "UTC", endAt: ma.slot + 1000 });
      const M0 = row("regr-endf-보충대조", { cronExpr: ma.expr, timezone: "UTC" });
      for (const r of [M, M0]) backdate(r.id, now4 - 4 * 3_600_000);
      __setMainHandlerForTest(async () => {});
      const p4 = new Plugin();
      await p4.startTrigger(bus, { ...baseDeps, aliveBeatMs: 100 });
      await until(() => firedOf(M0.id).length > 0, 1500);
      await sleep(100);
      const m4 = { M: crons(p4).has(M.id), M0: crons(p4).has(M0.id) };
      await p4.stop();
      out.push(
        assert(
          "★★사례4 직전 생존 < 마지막 예정 < 끝 < 지금 → 재기동 때 **등록 0·보충 0·꺼짐** · 끝 없는 대조군은 G3 대로 보충 1회",
          firedOf(M.id).length === 0 && !m4.M && getSchedule(M.id)?.enabled === false && firedOf(M0.id).length === 1 && m4.M0,
          { M: firedOf(M.id).length, M0: firedOf(M0.id).length, m4 },
        ),
      );
      retire(M.id, M0.id);
      // `startTrigger` 와 `daemon.boot` 사이에 끝이 지남 → 첫 박동이 보충 전에 끄고 입구도 거절 → 보충 0
      const mb = minuteAgo();
      const now4b = Date.now();
      markSchedulerAlive(now4b - 3 * 3_600_000);
      const N = row("regr-endf-부팅사이만료", { cronExpr: mb.expr, timezone: "UTC", endAt: now4b + 300 });
      const N0 = row("regr-endf-부팅사이대조", { cronExpr: mb.expr, timezone: "UTC" });
      const Q = row("regr-endf-시작때이미끝", { cronExpr: mb.expr, timezone: "UTC", endAt: now4b - 1 });
      for (const r of [N, N0, Q]) backdate(r.id, now4b - 4 * 3_600_000);
      __setMainHandlerForTest(undefined);
      const p4b = new Plugin();
      await p4b.startTrigger(bus, { ...baseDeps, aliveBeatMs: 100 });
      const beforeBoot = { N: crons(p4b).has(N.id), Q: crons(p4b).has(Q.id), qEnabled: getSchedule(Q.id)?.enabled };
      await sleep(Math.max(0, now4b + 400 - Date.now()));
      __setMainHandlerForTest(async () => {});
      onEvent?.({ type: "daemon.boot" });
      await until(() => firedOf(N0.id).length > 0, 1500);
      await sleep(100);
      const afterBoot = { N: crons(p4b).has(N.id) };
      await p4b.stop();
      out.push(
        assert(
          "★사례4 시작할 때 이미 끝난 행은 **`daemon.boot` 전에도** 크론에 걸리지 않고 꺼진다 · 시작과 부팅 사이에 끝난 행은 첫 박동이 보충 전에 끄고 보충 0 · 대조군은 보충 1",
          !beforeBoot.Q && beforeBoot.qEnabled === false && beforeBoot.N && !afterBoot.N && firedOf(N.id).length === 0 && getSchedule(N.id)?.enabled === false &&
            firedOf(Q.id).length === 0 && firedOf(N0.id).length === 1,
          { beforeBoot, afterBoot, N: firedOf(N.id).length, N0: firedOf(N0.id).length, Q: firedOf(Q.id).length },
        ),
      );
      retire(N.id, N0.id, Q.id);

      // ── 사례 5 — 끝 전에 재기동: 재등록·정상 보충·next_run 은 끝 반영 ─────────────────────────
      const mc = minuteAgo();
      const now5 = Date.now();
      markSchedulerAlive(now5 - 3 * 3_600_000);
      const S = row("regr-endf-끝전재기동", { cronExpr: mc.expr, timezone: "UTC", endAt: now5 + 2 * 86_400_000 });
      backdate(S.id, now5 - 4 * 3_600_000);
      __setMainHandlerForTest(async () => {});
      const p5 = new Plugin();
      await p5.startTrigger(bus, { ...baseDeps, aliveBeatMs: 100 });
      await until(() => firedOf(S.id).length > 0, 1500);
      const s5 = crons(p5).has(S.id);
      await p5.stop();
      const sListed = ((await call("list_schedules", { id: S.id })).items as Array<Record<string, unknown>>)[0];
      const sExpected = iso(scheduleTiming(getSchedule(S.id)!, Date.now()).nextRun);
      out.push(
        assert(
          "사례5 끝 전 재기동은 다시 걸리고(크론 맵) 놓친 실행을 정상 보충 · next_run 은 끝을 반영한 값(끝 전)",
          s5 && firedOf(S.id).length === 1 && getSchedule(S.id)?.enabled === true && sListed?.next_run === sExpected && sExpected !== null && Date.parse(sExpected) < S.endAt!,
          { s5, fired: firedOf(S.id).length, next: sListed?.next_run, sExpected },
        ),
      );
      retire(S.id);

      // ── 사례 6 — 연장·해제·다시 켜기·켜기 거절·전환·시간대·지시만 수정 ──────────────────────────
      markSchedulerAlive(Date.now());
      __setMainHandlerForTest(async () => {});
      const s6 = afterNextTick();
      const E1 = row("regr-endf-연장", { endAt: s6 });
      const E2 = row("regr-endf-해제", { endAt: s6 });
      const E3 = row("regr-endf-다시켜기", { endAt: s6 });
      const p6 = new Plugin() as Plugin;
      await p6.startTrigger(bus, { ...baseDeps, aliveBeatMs: 100 });
      await sleep(30);
      // 도구 훅을 거치지 않는 저장소 직접 변경 — 크론 클로저는 **옛 행(옛 끝)** 을 쥔 채다. 입구가 최신 행을 봐야 통과한다.
      updateSchedule(E1.id, { endAt: Date.now() + 3_600_000 });
      updateSchedule(E2.id, { endAt: null });
      await until(() => getSchedule(E3.id)?.enabled === false && firedOf(E1.id).some((f) => f.at > s6 + 100) && firedOf(E2.id).some((f) => f.at > s6 + 100), 4000);
      const after6 = { E1: firedOf(E1.id).filter((f) => f.at > s6 + 100).length, E2: firedOf(E2.id).filter((f) => f.at > s6 + 100).length, e1On: getSchedule(E1.id)?.enabled, e2On: getSchedule(E2.id)?.enabled };
      out.push(
        assert(
          "★★사례6 박동 전에 끝을 미래로 바꾸거나 지우면(도구를 안 거친 변경 — 크론은 옛 행을 쥔 채) **꺼지지 않고** 다음 발화가 입구를 통과한다(최신 행)",
          after6.e1On === true && after6.e2On === true && after6.E1 >= 1 && after6.E2 >= 1,
          after6,
        ),
      );
      const reArm = await call("update_schedule", { id: E3.id, ends_at: new Date(Date.now() + 3_600_000).toISOString(), enabled: true });
      const reArmAt = Date.now();
      await until(() => firedOf(E3.id).some((f) => f.at > reArmAt), 2500);
      const e3Armed = crons(p6).has(E3.id);
      // 끝난 예약 단독 켜기 — 세 길 모두 거절
      const E4 = row("regr-endf-끝난것", { cronExpr: "0 8 * * *", endAt: Date.now() - 10 });
      updateSchedule(E4.id, { enabled: false });
      const viaTool = await call("update_schedule", { id: E4.id, enabled: true });
      const slash: string[] = [];
      await handleSchedule({ msg: { channel: "cli", threadKey: "cli:regr-endf", reply: async (t: string) => { slash.push(t); } }, args: `enable ${E4.id}`, trimmed: "", sidChannel: "cli" } as never);
      const viaStart = p6.startSchedule(E4.id);
      await p6.stop();
      out.push(
        assert(
          "★사례6 만료로 꺼진 뒤 `ends_at` 미래 + `enabled` 를 같은 호출로 주면 다시 켜지고 다시 걸려 돈다 · 끝난 예약 **단독 켜기**는 세 길(`update_schedule`·`/schedule enable`·`startSchedule`) 모두 거절(꺼진 채)",
          reArm.ok === true && reArm.enabled === true && reArm.ended === false && e3Armed && firedOf(E3.id).some((f) => f.at > reArmAt) &&
            viaTool.ok === false && viaTool.error === "ended" && (slash[0] ?? "").includes(String(E4.id)) && viaStart === false && getSchedule(E4.id)?.enabled === false,
          { reArm, e3Armed, viaTool: viaTool.error, slash, viaStart, e4: getSchedule(E4.id)?.enabled },
        ),
      );
      const tz0 = row("regr-endf-시간대", { cronExpr: "0 8 * * *", endAt: Date.now() + 5 * 86_400_000 });
      const tzResp = await call("update_schedule", { id: tz0.id, timezone: "America/New_York" });
      const tzEndAfter = getSchedule(tz0.id)?.endAt;
      const toReboot = await call("update_schedule", { id: tz0.id, trigger_type: "reboot" });
      const toRebootOk = await call("update_schedule", { id: tz0.id, trigger_type: "reboot", ends_at: null });
      const in2h = new Date(Date.now() + 2 * 3_600_000);
      const lastDone = row("regr-endf-마지막뒤", { cronExpr: `${in2h.getUTCMinutes()} ${in2h.getUTCHours()} * * *`, timezone: "UTC", endAt: Date.now() + 3_600_000 });
      const promptOnly = await call("update_schedule", { id: lastDone.id, prompt: "새 지시" });
      const planChange = await call("update_schedule", { id: lastDone.id, timezone: "UTC" });
      const endedEdit = await call("update_schedule", { id: E4.id, label: "regr-endf-끝난것2", prompt: "새 지시", enabled: false });
      out.push(
        assert(
          "★사례6 `timezone` 만 바꾸면 끝 순간 불변 · `cron→reboot` 은 `ends_at:null` 없으면 거절(있으면 허용, 끝 지움) · 마지막 실행 뒤·끝 전, 끝난 행에 **지시·라벨만** 바꾸는 수정은 허용 · 같은 행의 계획 변경(timezone)은 «끝 전 실행 없음» 으로 거절",
          tzResp.ok === true && tzResp.ends_at === iso(tz0.endAt) && tzEndAfter === tz0.endAt &&
            toReboot.ok === false && toReboot.error === "ends_at_not_allowed" && toRebootOk.ok === true && getSchedule(tz0.id)?.endAt === null && getSchedule(tz0.id)?.triggerType === "reboot" &&
            promptOnly.ok === true && getSchedule(lastDone.id)?.prompt === "새 지시" && planChange.ok === false && planChange.error === "no_run_before_end" &&
            endedEdit.ok === true && endedEdit.ended === true && getSchedule(E4.id)?.label === "regr-endf-끝난것2",
          { tzResp: [tzResp.ok, tzResp.ends_at], toReboot: toReboot.error, toRebootOk: toRebootOk.ok, promptOnly: promptOnly.ok, planChange: planChange.error, endedEdit: [endedEdit.ok, endedEdit.ended] },
        ),
      );
      const addPast = await call("add_schedule", { label: "regr-endf-지난끝", cron_expr: "0 8 * * *", prompt: "p", dest_channel: "regr-endf", ends_at: "2020-01-01" });
      const addNone = await call("add_schedule", { label: "regr-endf-끝전없음", cron_expr: `${in2h.getUTCMinutes()} ${in2h.getUTCHours()} * * *`, timezone: "UTC", prompt: "p", dest_channel: "regr-endf", ends_at: new Date(Date.now() + 3_600_000).toISOString() });
      const addOnce = await call("add_schedule", { label: "regr-endf-타이머끝", trigger_type: "once", in_minutes: 5, prompt: "p", dest_channel: "regr-endf", ends_at: "2030-01-01" });
      const add198 = await call("add_schedule", { label: "regr-endf-198", cron_expr: "30 9 * * *", prompt: "p", dest_channel: "regr-endf", ends_at: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10) });
      if (typeof add198.id === "number") cleanup.push(add198.id);
      out.push(
        assert(
          "사례6·§4.1 등록 검증: 지난 `ends_at` 거절 · 끝 전 실행이 없으면 거절 · 타이머·reboot 에 `ends_at` 거절 · 날짜만 `ends_at` 은 받아 응답에 ends_at(그날 다음 00:00 KST)·next_run·ended:false",
          addPast.error === "ends_at_past" && addNone.error === "no_run_before_end" && addOnce.error === "ends_at_not_allowed" &&
            add198.ok === true && typeof add198.ends_at === "string" && String(add198.ends_at).endsWith("T15:00:00.000Z") && typeof add198.next_run === "string" && add198.ended === false,
          { addPast: addPast.error, addNone: addNone.error, addOnce: addOnce.error, add198 },
        ),
      );
      retire(E1.id, E2.id, E3.id, E4.id, tz0.id, lastDone.id);
      if (typeof add198.id === "number") retire(add198.id);

      // ── 사례 8 — 받아들인 실행 보존(전용 세션 줄·대화 줄 양쪽) · 사용자가 끄면 건너뜀 · 옮겨져 다시 한 번은 끝 뒤에도 1회 ───────────
      const held = async (disableWhileHeld: boolean) => {
        markSchedulerAlive(Date.now());
        __setMainHandlerForTest(async () => {});
        const t0 = afterNextTick();
        const O = row(`regr-endf-줄${disableWhileHeld ? "끔" : "보존"}`, { endAt: t0 });
        let rel: () => void = () => {};
        const gate = new Promise<void>((x) => (rel = x));
        const head = enqueueThreadTurn(`scheduler:${O.id}`, async () => { await gate; });
        const p = new Plugin();
        await p.startTrigger(bus, { ...baseDeps, aliveBeatMs: 50 });
        await sleep(Math.max(0, t0 + 250 - Date.now())); // 끝이 지나고 박동이 여러 번 돌았다(실행 중이라 내리지 않아야 한다)
        const enabledWhileHeld = getSchedule(O.id)?.enabled;
        if (disableWhileHeld) updateSchedule(O.id, { enabled: false });
        rel();
        await head;
        await sleep(300);
        await p.stop();
        const r = { fired: firedOf(O.id).length, enabledWhileHeld, enabledEnd: getSchedule(O.id)?.enabled };
        retire(O.id);
        return r;
      };
      const keep = await held(false);
      const offHeld = await held(true);
      // 대화 갈래 — 진짜 파사드(만든 대화의 문)에서 앞 턴이 줄을 붙잡는다.
      const heldConv = async (disableWhileHeld: boolean) => {
        markSchedulerAlive(Date.now());
        const t0 = afterNextTick();
        const OC = row(`regr-endf-대화줄${disableWhileHeld ? "끔" : "보존"}`, { endAt: t0, originThreadKey: A });
        let rel: () => void = () => {};
        const gate = new Promise<void>((x) => (rel = x));
        let ran = 0;
        let calls = 0;
        __setMainHandlerForTest(async (m) => {
          calls += 1;
          await gate;
          if (m.beforeTurn?.() === null) { ran += 1; await m.reply("대화 답"); }
        });
        const p = new Plugin();
        await p.startTrigger(bus, { cwd: process.cwd(), recordFiring, dispatch, aliveBeatMs: 50 });
        await sleep(Math.max(0, t0 + 250 - Date.now()));
        const enabledWhileHeld = getSchedule(OC.id)?.enabled;
        if (disableWhileHeld) updateSchedule(OC.id, { enabled: false });
        rel();
        await sleep(400);
        await p.stop();
        const r = { calls, ran, enabledWhileHeld, enabledEnd: getSchedule(OC.id)?.enabled };
        retire(OC.id);
        return r;
      };
      const keepConv = await heldConv(false);
      const offConv = await heldConv(true);
      out.push(
        assert(
          "★★사례8 끝 전에 받아들인 실행은 줄에서 끝을 넘겨 기다려도 **한 번 돈다**(박동이 실행 중인 행을 끄지 않는다 — 전용 세션 줄·대화 줄 모두) · 그 뒤 박동에서 꺼짐 · 같은 조건에서 사용자가 끄면 건너뜀(대조)",
          keep.fired === 1 && keep.enabledWhileHeld === true && keep.enabledEnd === false && offHeld.fired === 0 &&
            keepConv.ran === 1 && keepConv.calls === 1 && keepConv.enabledWhileHeld === true && keepConv.enabledEnd === false && offConv.ran === 0,
          { keep, offHeld, keepConv, offConv },
        ),
      );
      const R8 = row("regr-endf-옮겨짐", { cronExpr: "0 8 * * *", endAt: Date.now() + 200, originThreadKey: A });
      const r8calls: number[] = [];
      await runner.runScheduleFiring(R8, bus, { cwd: process.cwd(), recordFiring, dispatch, runClaude: async () => {
        r8calls.push(Date.now());
        if (r8calls.length === 1) { await sleep(Math.max(0, R8.endAt! + 50 - Date.now())); updateSchedule(R8.id, { originThreadKey: B }); return { text: "", skipped: "moved" }; }
        return { text: "", inOrigin: { replied: 1 } };
      } } as RunnerDepsLike);
      await sleep(150);
      out.push(
        assert(
          "★사례8 이미 받아들인 실행의 «옮겨져 다시 한 번»(refired)은 끝 뒤에도 **1회만** 돈다(받은 실행의 연속 — 끝을 다시 보지 않는다)",
          r8calls.length === 2 && r8calls[1]! >= R8.endAt!,
          { calls: r8calls.map((t) => t - R8.endAt!) },
        ),
      );
      retire(R8.id);

      // ── 사례 9 — 마지막 결과 재전송은 자동 만료로 취소되지 않는다 · 개수로 센다 · 겹침 판정과 분리 ──────────────
      dispatched.length = 0;
      const Rt = row("regr-endf-재전송", { cronExpr: "0 8 * * *", endAt: Date.now() + 150 });
      dispatchFail.set(Rt.id, 1);
      await runner.runScheduleFiring(Rt, bus, { ...baseDeps, retryDelayMs: 350 });
      await sleep(Math.max(0, Rt.endAt! + 50 - Date.now()));
      const exp1 = expireSchedules(Date.now(), runner.expiryBusyIds());
      await until(() => dispatched.some((d) => d.id === Rt.id), 1500);
      await sleep(20);
      const exp2 = expireSchedules(Date.now(), runner.expiryBusyIds());
      // 대조: 같은 조건에서 사용자가 끄면 재전송은 취소된다(종전) · 취소로 끝나도 개수 해제
      const Rd = row("regr-endf-재전송끔", { cronExpr: "0 8 * * *", endAt: Date.now() + 150 });
      dispatchFail.set(Rd.id, 1);
      await runner.runScheduleFiring(Rd, bus, { ...baseDeps, retryDelayMs: 250 });
      updateSchedule(Rd.id, { enabled: false });
      const rdPending = runner.expiryBusyIds().includes(Rd.id);
      await sleep(450);
      out.push(
        assert(
          "★★사례9 끝 직전 실행의 전달 실패 뒤 끝이 지나도 박동(만료)이 행을 **끄지 않아** 재전송 1회가 나가고, 그 뒤 박동에서 꺼진다 · 사용자가 끄면 재전송 취소(대조) · 취소로 끝나도 대기 개수 해제",
          exp1.length === 0 && dispatched.filter((d) => d.id === Rt.id).length === 1 && JSON.stringify(exp2) === JSON.stringify([Rt.id]) &&
            !dispatched.some((d) => d.id === Rd.id) && rdPending && !runner.expiryBusyIds().includes(Rd.id),
          { exp1, exp2, sent: dispatched.map((d) => d.id), rdPending, busyAfter: runner.expiryBusyIds() },
        ),
      );
      const Rm = row("regr-endf-재전송둘", { cronExpr: "0 8 * * *", endAt: Date.now() + 200 });
      dispatchFail.set(Rm.id, 2);
      await runner.runScheduleFiring(Rm, bus, { ...baseDeps, retryDelayMs: 300 });
      await runner.runScheduleFiring(Rm, bus, { ...baseDeps, retryDelayMs: 700 });
      await until(() => dispatched.filter((d) => d.id === Rm.id).length === 1, 1500);
      await sleep(20);
      const expM1 = expireSchedules(Date.now(), runner.expiryBusyIds());
      await until(() => dispatched.filter((d) => d.id === Rm.id).length === 2, 1500);
      await sleep(20);
      const expM2 = expireSchedules(Date.now(), runner.expiryBusyIds());
      const Rf = row("regr-endf-재전송실패", { cronExpr: "0 8 * * *" });
      dispatchFail.set(Rf.id, -1);
      await runner.runScheduleFiring(Rf, bus, { ...baseDeps, retryDelayMs: 100 });
      const rfPending = runner.expiryBusyIds().includes(Rf.id);
      await sleep(300);
      const rfAfter = runner.expiryBusyIds().includes(Rf.id);
      out.push(
        assert(
          "★사례9 다중: 같은 id 전달 실패 2회 → 첫 재전송 끝 → 박동(안 꺼짐) → 둘째 재전송 발송 → 박동(꺼짐) · 재전송이 실패로 끝나도 대기 개수 해제",
          dispatched.filter((d) => d.id === Rm.id).length === 2 && expM1.length === 0 && JSON.stringify(expM2) === JSON.stringify([Rm.id]) && rfPending && !rfAfter,
          { sentM: dispatched.filter((d) => d.id === Rm.id).length, expM1, expM2, rfPending, rfAfter },
        ),
      );
      const Rn = row("regr-endf-대기중발화", { cronExpr: "0 8 * * *" });
      dispatchFail.set(Rn.id, 1);
      await runner.runScheduleFiring(Rn, bus, { ...baseDeps, retryDelayMs: 2000 });
      const pendingN = runner.expiryBusyIds().includes(Rn.id);
      const nextFire = runner.startScheduleFiring(getSchedule(Rn.id)!, bus, { ...baseDeps, retryDelayMs: 2000 });
      await until(() => firedOf(Rn.id).length === 2, 1500);
      out.push(
        assert(
          "★사례9 재전송 대기 중의 정상 다음 발화·지금 실행은 `busy` 가 아니다(대기 개수는 만료 판정에만 쓰고 겹침 판정에 섞지 않는다)",
          pendingN && nextFire === "started" && firedOf(Rn.id).length === 2,
          { pendingN, nextFire, fired: firedOf(Rn.id).length },
        ),
      );
      retire(Rt.id, Rd.id, Rm.id, Rf.id, Rn.id);
      void listSchedules;
    } finally {
      __setMainHandlerForTest(prevHandler);
      unregisterChannelOutbound("regr-endf");
      for (const id of cleanup) deleteSchedule(id);
    }
    return out;
  },
};
