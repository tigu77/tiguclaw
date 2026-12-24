/**
 * 회귀: **예약 입력 해석·수정 검증·보관 대화·오래 놓친 타이머** (2026-12-21, 설계 docs/decisions/2026-12-20-schedule-review-next-release.md §5·§7 · §8 사례 13·14 + 정태님 D2·D3).
 *
 *  P2(사례13) — 타이머 `run_at` 이 오프셋 없으면 예약 `timezone` 기준(종전: 데몬 호스트 시간), 날짜만이면 거절(종전: UTC 자정). 오프셋 있는 ISO 입력은 그대로.
 *       ISO 8601 만 받는다 — 잘못된 달력·24시·DST 공백·ISO 아닌 형식은 엔진 해석으로 새지 않고 거절(R1). 소문자 `t`·`z` 는 ISO 로 읽는다.
 *  P3(사례14) — 등록·수정의 `dest_channel` 이 같은 레지스트리 검증(검증 함수 하나) — 두 입구 모두 실제 호출로 확인(R1).
 *  R1 — 시간대가 잘못된 행 하나가 목록 전체를 실패시키지 않는다(그 행만 다음 실행 미정).
 *  D2 — 보관(죽은) 대화에서 처리되는 반복 예약은 첫 `origin-gone` 실패 때 꺼 둔 채 남긴다(실패 기록은 남김, 되살린 뒤 켜면 다시 돈다).
 *       정상 실패·`/stop` 은 종전대로 켜진 채.
 *  D3 — 24시간 넘게 놓친 타이머는 지우지 않고 실패로 꺼 둔 채 남긴다 — 자가 진단이 한 번 알린다. 24시간 안은 종전대로 늦게 한 번.
 *
 * 등급: **동작** — 진짜 MCP 핸들러·플러그인·실행기·파사드·저장소·자가 진단. 모델·배달만 모의.
 */
import { listOutboundChannels, getChannelOutbound, registerChannelOutbound, unregisterChannelOutbound } from "../../core/channel-outbound.js";
import { runHealthSweep } from "../../core/health-sweep.js";
import { parseScheduleTime } from "../../core/schedule-timing.js";
import { UserCancelledError } from "../../core/steering.js";
import { mainMessageHandler, __setMainHandlerForTest } from "../../core/worker-jobs.js";
import { initStore, saveSession, setThreadArchived } from "../../store/sessions.js";
import { addSchedule, deleteSchedule, getSchedule, listSchedules, markSchedulerAlive, recordFiring } from "../../store/schedules.js";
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
/** 순간 `t` 를 시간대 `tz` 의 오프셋 없는 벽시계 문자열로(분 단위). */
const wallIn = (t: number, tz: string): string => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(t));
  const v = (k: string) => parts.find((p) => p.type === k)!.value;
  return `${v("year")}-${v("month")}-${v("day")}T${v("hour")}:${v("minute")}`;
};
type Plugin = { startTrigger: (b: unknown, d?: unknown) => Promise<void>; stop: () => Promise<void> };

export const check: RegressionCheck = {
  name: "schedule-inputs-and-gone",
  guards:
    "타이머 `run_at` 이 예약 시간대를 무시해 오프셋 없는 시각은 데몬 호스트 시간·날짜만은 UTC 자정으로 울리고, 수정이 발송 채널을 검증하지 않고, 보관한 대화의 반복 예약이 발화마다 실패를 기록·통지하고, 24시간 넘게 놓친 타이머가 흔적 없이 지워지던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    initStore();
    const out: Assertion[] = [];
    const cleanup: number[] = [];
    const prevHandler = mainMessageHandler();
    const mcp = await loadPluginModule<{ createSchedulerMcpServer: (h?: unknown) => { instance: unknown } }>("../../../plugins/scheduler/src/mcp.js");
    const Plugin = (await loadPluginModule<{ default: new () => Plugin }>("../../../plugins/scheduler/src/index.ts")).default;
    const runner = await loadPluginModule<{ runScheduleFiring: (r: unknown, b: unknown, d: unknown, o?: unknown) => Promise<void> }>("../../../plugins/scheduler/src/runner.ts");
    type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> }>;
    const tools = (mcp.createSchedulerMcpServer({ turnSession: () => null }).instance as { _registeredTools: Tools })._registeredTools;
    const raw = async (name: string, args: unknown) => tools[name]!.handler(args, {});
    const call = async (name: string, args: unknown) => {
      const r = await raw(name, args);
      try { return JSON.parse(r.content[0]!.text) as Record<string, unknown>; } catch { return { isError: r.isError === true, text: r.content[0]!.text }; }
    };
    const track = (r: Record<string, unknown>) => { if (typeof r.id === "number") cleanup.push(r.id); return r; };
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];
    // 실제 EventBus 처럼 구독자에게 **동기로** 전달한다 — 실행기의 끄기 통보(`scheduler.toggle`)가 플러그인에 닿아야 크론이 내려간다.
    let onEvent: ((e: { type: string; payload?: unknown }) => void) | undefined;
    const bus = { publish: (e: { type: string; payload: Record<string, unknown> }) => { published.push(e); onEvent?.(e); }, subscribe: (fn: typeof onEvent) => { onEvent = fn; return () => { onEvent = undefined; }; } };
    registerChannelOutbound("regr-ig", { deliver: async () => ({ messageIds: [1] }), defaultOutboundTarget: async () => "c" } as never);
    registerChannelOutbound("regr-ig2", { deliver: async () => ({ messageIds: [1] }) } as never);

    try {
      // ── 사례 13 — P2 `run_at` 해석 ─────────────────────────────────────────
      const X = Math.floor((Date.now() + 2 * 86_400_000) / 60_000) * 60_000; // 이틀 뒤 정분
      const nyWall = wallIn(X, "America/New_York");
      const ny = track(await call("add_schedule", { label: "regr-ig-NY", trigger_type: "once", run_at: nyWall, timezone: "America/New_York", prompt: "p", dest_channel: "regr-ig" }));
      const seoul = track(await call("add_schedule", { label: "regr-ig-서울", trigger_type: "once", run_at: nyWall, timezone: "Asia/Seoul", prompt: "p", dest_channel: "regr-ig" }));
      const seoulExpected = parseScheduleTime(nyWall, "Asia/Seoul", "reject");
      const dateOnly = await call("add_schedule", { label: "regr-ig-날짜만", trigger_type: "once", run_at: nyWall.slice(0, 10), timezone: "America/New_York", prompt: "p", dest_channel: "regr-ig" });
      const offset = track(await call("add_schedule", { label: "regr-ig-오프셋", trigger_type: "once", run_at: new Date(X).toISOString(), timezone: "America/New_York", prompt: "p", dest_channel: "regr-ig" }));
      const rfc = track(await call("add_schedule", { label: "regr-ig-RFC", trigger_type: "once", run_at: new Date(X).toUTCString(), prompt: "p", dest_channel: "regr-ig" }));
      const gapRunAt = await call("add_schedule", { label: "regr-ig-공백", trigger_type: "once", run_at: "2027-03-14T02:30", timezone: "America/New_York", prompt: "p", dest_channel: "regr-ig" });
      // R1 — ISO 모양이지만 무효인 입력이 `Date.parse` 로 새지 않는다(종전 폴백: 2027-02-30 → 3/2 UTC 자정, 24시·소문자 → 호스트 시간).
      const lower = track(await call("add_schedule", { label: "regr-ig-소문자", trigger_type: "once", run_at: nyWall.replace("T", "t"), timezone: "America/New_York", prompt: "p", dest_channel: "regr-ig" }));
      const lowerZ = track(await call("add_schedule", { label: "regr-ig-소문자z", trigger_type: "once", run_at: new Date(X).toISOString().replace("T", "t").replace("Z", "z"), timezone: "America/New_York", prompt: "p", dest_channel: "regr-ig" }));
      const badInputs: Array<[string, string]> = [["2027-02-30", "invalid_run_at"], ["2027-02-30T09:00", "invalid_run_at"], [`${nyWall.slice(0, 10)}T24:00`, "invalid_run_at"], ["2027-03-14t02:30", "run_at_gap"]];
      const badRes: Array<[string, unknown, unknown]> = [];
      for (const [input] of badInputs) {
        const r = track(await call("add_schedule", { label: `regr-ig-무효-${input}`, trigger_type: "once", run_at: input, timezone: "America/New_York", prompt: "p", dest_channel: "regr-ig" }));
        badRes.push([input, r.ok, r.error]);
      }
      const badSaved = listSchedules().filter((r) => r.label.startsWith("regr-ig-무효-")).length;
      out.push(
        assert(
          "★★사례13 P2: 오프셋 없는 `run_at` 은 **예약 timezone 기준**(NY 벽시계 → 그 순간, 같은 글을 서울로 주면 서울 기준) · 날짜만 거절 · 오프셋 있는 ISO 는 그대로 · ISO 아닌 형식(RFC)은 거절(미저장) · DST 공백 벽시계 거절",
          ny.ok === true && ny.next_run === new Date(X).toISOString() && getSchedule(ny.id as number)?.runAt === X &&
            seoul.ok === true && seoulExpected.ok && getSchedule(seoul.id as number)?.runAt === seoulExpected.ms && seoulExpected.ms !== X &&
            dateOnly.ok === false && dateOnly.error === "run_at_date_only" &&
            offset.ok === true && getSchedule(offset.id as number)?.runAt === X && rfc.ok === false && rfc.error === "invalid_run_at" &&
            gapRunAt.ok === false && gapRunAt.error === "run_at_gap",
          { nyWall, ny: [ny.ok, ny.next_run], seoul: getSchedule(seoul.id as number)?.runAt, dateOnly: dateOnly.error, offset: offset.ok, rfc: [rfc.ok, rfc.error], gap: gapRunAt.error },
        ),
      );
      out.push(
        assert(
          "★★사례13 R1: ISO 모양이지만 무효인 `run_at`(2027-02-30 날짜만·시각 포함 · 24:00 · 소문자 DST 공백)은 **폴백 없이 거절되고 저장되지 않는다** · 소문자 `t`·`z` 는 ISO 로 읽어 예약 timezone·오프셋 그대로(호스트 시간으로 새지 않음)",
          badRes.every(([input, ok, error], i) => ok === false && error === badInputs[i]![1] && input === badInputs[i]![0]) && badSaved === 0 &&
            lower.ok === true && getSchedule(lower.id as number)?.runAt === X && lowerZ.ok === true && getSchedule(lowerZ.id as number)?.runAt === X,
          { badRes, badSaved, lower: [lower.ok, lower.id !== undefined ? getSchedule(lower.id as number)?.runAt : null, X], lowerZ: [lowerZ.ok, lowerZ.error] },
        ),
      );

      // ── 사례 14 — P3 수정의 발송 채널 검증 ───────────────────────────────────
      const base = track(await call("add_schedule", { label: "regr-ig-채널", cron_expr: "0 8 * * *", prompt: "p", dest_channel: "regr-ig" }));
      const okCh = await call("update_schedule", { id: base.id, dest_channel: "regr-ig2" });
      const badCh = await raw("update_schedule", { id: base.id, dest_channel: "regr-ig-오타" });
      const afterBad = getSchedule(base.id as number)?.destChannel;
      const noCh = await call("update_schedule", { id: base.id, prompt: "새 지시" });
      // 등록 입구도 실제 호출로 — 공통 함수 추출 뒤 등록부만 건너뛰는 변이를 잡는다(R1).
      const addBad = await raw("add_schedule", { label: "regr-ig-등록오타", cron_expr: "0 8 * * *", prompt: "p", dest_channel: "regr-ig-오타" });
      const addBadSaved = listSchedules().filter((r) => r.label === "regr-ig-등록오타");
      for (const r of addBadSaved) cleanup.push(r.id);
      // 레지스트리가 비면 종전처럼 통과 — 지금 등록을 잠시 빼고(객체 보관) 되돌린다.
      const saved = listOutboundChannels().map((n) => [n, getChannelOutbound(n)!] as const);
      for (const [n] of saved) unregisterChannelOutbound(n);
      let emptyCh: Record<string, unknown>;
      try {
        emptyCh = await call("update_schedule", { id: base.id, dest_channel: "아무거나" });
      } finally {
        for (const [n, o] of saved) registerChannelOutbound(n, o);
      }
      out.push(
        assert(
          "★사례14 P3: 등록된 채널로 수정 통과 · 미등록 채널은 **등록·수정 모두 같은 오류로 거절**(저장 안 됨) · 레지스트리가 비면 통과(종전) · `dest_channel` 없는 수정은 검증 안 함",
          okCh.ok === true && badCh.isError === true && badCh.content[0]!.text.includes("regr-ig-오타") && afterBad === "regr-ig2" && noCh.ok === true && emptyCh.ok === true &&
            addBad.isError === true && addBad.content[0]!.text === badCh.content[0]!.text && addBadSaved.length === 0,
          { okCh: okCh.ok, bad: [badCh.isError, badCh.content[0]!.text.slice(0, 80)], afterBad, noCh: noCh.ok, emptyCh: emptyCh.ok, saved: saved.length, addBad: [addBad.isError, addBad.content[0]!.text.slice(0, 80)], addBadSaved: addBadSaved.length },
        ),
      );

      // ── R1 — 시간대가 잘못된 행 하나가 목록을 깨지 않는다(croner 는 잘못된 시간대를 `nextRun` 에서 던진다) ─────────────
      const badTz = addSchedule({ label: "regr-ig-잘못된시간대", cronExpr: "0 8 * * *", timezone: "Not/AZone", prompt: "p", destChannel: "regr-ig" });
      cleanup.push(badTz.id);
      const listed = await raw("list_schedules", {});
      let listedJson: { ok?: boolean; items?: Array<{ id: number; next_run: string | null }> } = {};
      try { listedJson = JSON.parse(listed.content[0]!.text); } catch { /* 실패면 아래 단언이 빨강 */ }
      const badItem = listedJson.items?.find((r) => r.id === badTz.id);
      const goodItem = listedJson.items?.find((r) => r.id === base.id);
      deleteSchedule(badTz.id); // 뒤 사례의 플러그인 기동에 섞이지 않게 바로 지운다(정리 목록의 두 번째 삭제는 무해)
      out.push(
        assert(
          "★R1 시간대가 잘못된 반복 예약 행 하나가 `list_schedules` 전체를 실패시키지 않는다 — 그 행만 다음 실행 null, 다른 행은 정상",
          listedJson.ok === true && badItem !== undefined && badItem.next_run === null && goodItem !== undefined && typeof goodItem.next_run === "string",
          { isError: listed.isError, head: listed.content[0]!.text.slice(0, 120), bad: badItem?.next_run, good: goodItem?.next_run },
        ),
      );

      // ── D2 — 보관 대화의 반복 예약: 실행기 갈래(정상 실패·/stop 대조) ──────────────────────────
      const goneRow = addSchedule({ label: "regr-ig-보관", cronExpr: "0 8 * * *", prompt: "p", destChannel: "regr-ig", originThreadKey: "dashboard:regr-ig-x" });
      const failRow = addSchedule({ label: "regr-ig-보통실패", cronExpr: "0 8 * * *", prompt: "p", destChannel: "regr-ig", originThreadKey: "dashboard:regr-ig-x" });
      const stopRow = addSchedule({ label: "regr-ig-중지", cronExpr: "0 8 * * *", prompt: "p", destChannel: "regr-ig", originThreadKey: "dashboard:regr-ig-x" });
      const rebootGone = addSchedule({ label: "regr-ig-보관reboot", cronExpr: "", triggerType: "reboot", prompt: "p", destChannel: "regr-ig", originThreadKey: "dashboard:regr-ig-x" });
      cleanup.push(goneRow.id, failRow.id, stopRow.id, rebootGone.id);
      const deps = (behave: () => Promise<unknown>) => ({ cwd: process.cwd(), recordFiring, dispatch: async () => {}, runClaude: behave });
      published.length = 0;
      await runner.runScheduleFiring(goneRow, bus, deps(async () => ({ text: "", skipped: "origin-gone" })));
      await runner.runScheduleFiring(rebootGone, bus, deps(async () => ({ text: "", skipped: "origin-gone" })));
      await runner.runScheduleFiring(failRow, bus, deps(async () => ({ text: "", inOrigin: { replied: 0, failed: "합성 실패" } })));
      await runner.runScheduleFiring(stopRow, bus, deps(async () => { throw new UserCancelledError(); }));
      const toggles = published.filter((e) => e.type === "scheduler.toggle").map((e) => e.payload);
      out.push(
        assert(
          "★★D2 보관(죽은) 대화의 반복 예약(cron·reboot)은 **첫 `origin-gone` 실패 때 꺼 둔 채 남긴다** — 실패 기록·`scheduler.error` 는 남기고 크론 내림 통보 · 정상 실패와 `/stop` 은 종전대로 켜진 채(대조)",
          getSchedule(goneRow.id)?.enabled === false && getSchedule(goneRow.id)?.lastStatus === "error" && getSchedule(rebootGone.id)?.enabled === false &&
            published.some((e) => e.type === "scheduler.error" && e.payload.scheduleId === goneRow.id && e.payload.phase === "origin") &&
            toggles.some((p) => p.id === goneRow.id && p.action === "disable") &&
            getSchedule(failRow.id)?.enabled === true && getSchedule(failRow.id)?.lastStatus === "error" &&
            getSchedule(stopRow.id)?.enabled === true && getSchedule(stopRow.id)?.lastStatus === null,
          { gone: getSchedule(goneRow.id) && [getSchedule(goneRow.id)!.enabled, getSchedule(goneRow.id)!.lastStatus], rebootGone: getSchedule(rebootGone.id)?.enabled, fail: getSchedule(failRow.id)?.enabled, stop: getSchedule(stopRow.id)?.enabled, toggles },
        ),
      );

      // ── D2 — 진짜 파사드: 보관한 탭에서 처리되는 매초 예약은 발화 1회 실패 후 꺼지고 크론에서 빠진다 · 되살려 켜면 다시 돈다 ─────────────
      const G = "dashboard:regr-ig-archived";
      saveSession({ channel: "http-bridge", threadKey: G, claudeSessionId: "regr-ig-g", model: null, systemPromptHash: null } as never);
      setThreadArchived(G, Date.now());
      let replies = 0;
      __setMainHandlerForTest(async (m) => { if (m.beforeTurn?.() === null) { replies += 1; await m.reply("되살린 답"); } });
      markSchedulerAlive(Date.now());
      const every = addSchedule({ label: "regr-ig-매초보관", cronExpr: "* * * * * *", prompt: "p", destChannel: "regr-ig", originThreadKey: G });
      cleanup.push(every.id);
      published.length = 0;
      const p = new Plugin();
      await p.startTrigger(bus, { cwd: process.cwd(), recordFiring, dispatch: async () => {}, aliveBeatMs: 100 });
      await until(() => getSchedule(every.id)?.enabled === false, 2500);
      await sleep(1300); // 다음 틱이 와도 다시 돌지 않는다
      const errs = published.filter((e) => e.type === "scheduler.error" && e.payload.scheduleId === every.id).length;
      const inMap = (p as unknown as { crons: Map<number, unknown> }).crons.has(every.id);
      setThreadArchived(G, null);
      const revived = await call("update_schedule", { id: every.id, enabled: true });
      await until(() => replies > 0, 2500);
      await p.stop();
      out.push(
        assert(
          "★D2 진짜 파사드: 보관한 탭의 매초 예약은 실패 **1건**(기록·이벤트) 뒤 꺼지고 크론 맵에서 빠진다 — 발화마다 반복 실패하지 않는다 · 탭을 되살린 뒤 켜면 다시 돈다",
          errs === 1 && !inMap && getSchedule(every.id)?.lastStatus !== null && revived.ok === true && replies >= 1,
          { errs, inMap, revived: revived.ok, replies, last: getSchedule(every.id)?.lastStatus },
        ),
      );

      // ── D3 — 24시간 넘게 놓친 타이머: 지우지 않고 실패로 꺼 둔다 · 자가 진단 한 번 · 24시간 안은 늦게 한 번(대조) ─────────────
      const sinceD3 = Date.now() - 1;
      const old = addSchedule({ label: "regr-ig-오랜타이머", cronExpr: "", triggerType: "once", runAt: Date.now() - 25 * 3_600_000, prompt: "p", destChannel: "regr-ig" });
      const recent = addSchedule({ label: "regr-ig-최근타이머", cronExpr: "", triggerType: "once", runAt: Date.now() - 23 * 3_600_000, prompt: "p", destChannel: "regr-ig" });
      cleanup.push(old.id, recent.id);
      const firedIds: number[] = [];
      __setMainHandlerForTest(async () => {});
      const startD3 = async () => {
        const q = new Plugin();
        await q.startTrigger(bus, { cwd: process.cwd(), recordFiring, dispatch: async () => {}, aliveBeatMs: 100, runClaude: async (i: { triggerRun?: { id?: number } }) => { firedIds.push(i.triggerRun?.id ?? -1); return { text: "늦은 답" }; } });
        await sleep(300);
        await q.stop();
      };
      await startD3();
      const oldAfter = getSchedule(old.id);
      const sweep1 = runHealthSweep(sinceD3).filter((f) => f.kind === "schedule_failure" && f.summary.includes(old.label));
      const sinceSecond = Date.now();
      await sleep(5);
      await startD3();
      const sweep2 = runHealthSweep(sinceSecond).filter((f) => f.kind === "schedule_failure" && f.summary.includes(old.label));
      out.push(
        assert(
          "★★D3 24시간 넘게 놓친 타이머는 울리지 않고 **지우지 않고 실패로 꺼 둔 채** 남는다(사유 기록) · 자가 진단이 **한 번** 알리고 다음 재시작엔 다시 기록·통지하지 않는다 · 24시간 안 타이머는 종전대로 늦게 한 번 울고 지워진다(대조)",
          oldAfter !== undefined && oldAfter.enabled === false && oldAfter.lastStatus === "error" && String(oldAfter.lastError).length > 0 && !firedIds.includes(old.id) &&
            sweep1.length === 1 && sweep2.length === 0 && getSchedule(old.id)?.lastFiredAt === oldAfter.lastFiredAt &&
            firedIds.filter((x) => x === recent.id).length === 1 && getSchedule(recent.id) === undefined,
          { old: oldAfter && [oldAfter.enabled, oldAfter.lastStatus, oldAfter.lastError], sweep1, sweep2, fired: firedIds },
        ),
      );
    } finally {
      __setMainHandlerForTest(prevHandler);
      unregisterChannelOutbound("regr-ig");
      unregisterChannelOutbound("regr-ig2");
      for (const id of cleanup) deleteSchedule(id);
    }
    return out;
  },
};
