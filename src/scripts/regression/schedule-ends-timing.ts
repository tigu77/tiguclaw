/**
 * 회귀: **기간 반복 예약의 종료 — 계산·저장·표시** (2026-12-21, 설계 docs/decisions/2026-12-20-schedule-review-next-release.md §4·§8 사례 1·7·10·11·12).
 *
 * #198: «12/12~12/18 매일 09:30» 이 끝을 담을 칸이 없어 `30 9 12-18 12 *` 매년 반복으로 저장됐다(2026-12-20 기준 다음 실행 2027-12-12).
 * 지키는 것:
 *  ① 순수 계산 — `scheduleTiming` 의 다음 실행은 끝 이후면 null(#198 값) · DST 반복 구간에서 지난 후보를 예정으로 인정하지 않고 미래 후보는 놓치지 않는다 ·
 *     벽시계 해석(날짜만 = 그날 포함, 오프셋 그대로, DST 공백·중복·잘못된 날짜·시간대 거절) · 입구 술어의 ms 경계.
 *  ② 저장 — 만료 문장은 대상만 끈다(종류 조건·busy 제외·옛 id 재사용 없음) · `last_*`·발화 기록을 쓰지도 지우지도 않는다 · 옛 제약 DB 마이그레이션.
 *  ③ 표시 — `list_schedules`·`/timers`·`/inventory`·`/schedule list` 가 같은 값을 내고, 수정 응답·꺼진 행의 기존 표시 정책은 그대로.
 *
 * 등급: **동작** — 진짜 코어 함수·저장소·라우트·MCP 핸들러·슬래시 명령. 실데몬·실채널·실모델 0.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { registerChannelOutbound, unregisterChannelOutbound } from "../../core/channel-outbound.js";
import { handleSchedule } from "../../core/entry/slash-commands.js";
import { isPastEnd, parseScheduleTime, scheduleTiming } from "../../core/schedule-timing.js";
import { getDb, initStore } from "../../store/sessions.js";
import { addSchedule, deleteSchedule, expireSchedules, getSchedule, recordFiring, recordScheduleRun, scheduleRunTimes, updateSchedule } from "../../store/schedules.js";
import { assert, assertIsolated, loadPluginModule, type Assertion, type RegressionCheck } from "./_framework.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const iso = (n: number | null | undefined): string | null => (typeof n === "number" ? new Date(n).toISOString() : null);
const cronRow = (expr: string, tz: string, endAt: number | null, enabled = true) => ({ triggerType: "cron" as const, cronExpr: expr, timezone: tz, enabled, endAt });

export const check: RegressionCheck = {
  name: "schedule-ends-timing",
  guards: "기간이 정해진 반복 예약(#198 «12/18까지 매일»)이 끝을 담을 칸이 없어 매년 반복으로 남고, 끝을 더하면 다음 실행 계산·표시 세 자리 중 한 곳만 고쳐지던 위험",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    initStore();
    const out: Assertion[] = [];
    const cleanup: number[] = [];

    // ── ① 사례 1(#198 값) — 끝 전 마지막 예정은 남고, 끝 뒤 다음 해 실행은 없다 ─────────────────────
    const end198 = parseScheduleTime("2026-12-18", "Asia/Seoul", "endOfDay");
    const e198 = end198.ok ? end198.ms : null;
    const nextOn = (now: string, endAt: number | null) => iso(scheduleTiming(cronRow("30 9 12-18 12 *", "Asia/Seoul", endAt), Date.parse(now)).nextRun);
    out.push(
      assert(
        "★★사례1 #198: `ends_at=2026-12-18`(Asia/Seoul) = 2026-12-19 00:00 KST · 12-18 09:00 KST 기준 다음 실행은 그날 09:30 · 12-20 기준 null(대조군 끝 없음 = 2027-12-12T00:30Z)",
        iso(e198) === "2026-12-18T15:00:00.000Z" && nextOn("2026-12-18T09:00:00+09:00", e198) === "2026-12-18T00:30:00.000Z" &&
          nextOn("2026-12-20T00:00:00+09:00", e198) === null && nextOn("2026-12-20T00:00:00+09:00", null) === "2027-12-12T00:30:00.000Z",
        { end: iso(e198), before: nextOn("2026-12-18T09:00:00+09:00", e198), after: nextOn("2026-12-20T00:00:00+09:00", e198), control: nextOn("2026-12-20T00:00:00+09:00", null) },
      ),
    );

    // ── ① 사례 10 — 경계 해석 ─────────────────────────────────────────────
    const NY = "America/New_York";
    const nyEnd = parseScheduleTime("2026-11-01T01:15-05:00", NY, "endOfDay");
    const nyAt = (now: string) => iso(scheduleTiming(cronRow("30 1 * * *", NY, nyEnd.ok ? nyEnd.ms : null), Date.parse(now)).nextRun);
    const ny = { "04:00": nyAt("2026-11-01T04:00:00Z"), "05:29": nyAt("2026-11-01T05:29:00Z"), "06:01": nyAt("2026-11-01T06:01:00Z"), "06:15": nyAt("2026-11-01T06:15:00Z"), "06:20": nyAt("2026-11-01T06:20:00Z") };
    out.push(
      assert(
        "★★사례10 DST 중복 구간 끝(`30 1 * * *`·NY·끝 01:15-05:00=06:15Z): 04:00Z·05:29Z → 05:30Z · 06:01Z·06:15Z·06:20Z → null(지난 후보를 예정으로 인정하지 않는다)",
        iso(nyEnd.ok ? nyEnd.ms : null) === "2026-11-01T06:15:00.000Z" && ny["04:00"] === "2026-11-01T05:30:00.000Z" && ny["05:29"] === "2026-11-01T05:30:00.000Z" &&
          ny["06:01"] === null && ny["06:15"] === null && ny["06:20"] === null,
        ny,
      ),
    );
    const rev = iso(scheduleTiming(cronRow("10,20 1,2 * * *", NY, Date.parse("2026-11-01T07:15:00Z")), Date.parse("2026-11-01T06:01:00Z")).nextRun);
    const everyMin = iso(scheduleTiming(cronRow("* * * * *", NY, Date.parse("2026-11-01T07:15:00Z")), Date.parse("2026-11-01T06:01:00Z")).nextRun);
    out.push(
      assert(
        "★사례10 반대 방향: 과거 후보가 여럿인 식도 첫 **미래** 후보를 찾는다(`10,20 1,2 * * *`·끝 07:15Z·지금 06:01Z → 07:10Z · 매분 → 07:00Z)",
        rev === "2026-11-01T07:10:00.000Z" && everyMin === "2026-11-01T07:00:00.000Z",
        { rev, everyMin },
      ),
    );
    const p = (s: string, tz = NY) => parseScheduleTime(s, tz, "endOfDay");
    const parsed = {
      dateOnlySeoul: p("2026-12-18", "Asia/Seoul"),
      offset: p("2026-12-19T09:30:00+09:00", NY),
      gap: p("2026-03-08T02:30", NY),
      overlap: p("2026-11-01T01:30", NY),
      badDate: p("2026-02-30", "Asia/Seoul"),
      badTime: p("2026-12-19T25:00", "Asia/Seoul"),
      badTz: p("2026-12-19T09:00", "Mars/Olympus"),
      text: p("next friday", "Asia/Seoul"),
    };
    out.push(
      assert(
        "★사례10 입력 해석: 날짜만(Asia/Seoul) → 다음 날 00:00 · 오프셋 있는 입력 그대로 · NY DST 공백(02:30)·중복(01:30) 오프셋 없는 벽시계 거절 · 잘못된 날짜·시각·시간대·글 거절",
        parsed.dateOnlySeoul.ok && parsed.dateOnlySeoul.ms === Date.parse("2026-12-19T00:00:00+09:00") &&
          parsed.offset.ok && parsed.offset.ms === Date.parse("2026-12-19T00:30:00Z") &&
          !parsed.gap.ok && parsed.gap.error === "gap" && !parsed.overlap.ok && parsed.overlap.error === "ambiguous" &&
          !parsed.badDate.ok && !parsed.badTime.ok && !parsed.badTz.ok && parsed.badTz.error === "invalid_timezone" && !parsed.text.ok,
        parsed,
      ),
    );
    const e930 = Date.parse("2026-12-18T00:30:00.000Z");
    const edge = [
      isPastEnd({ triggerType: "cron", endAt: e930 }, e930), isPastEnd({ triggerType: "cron", endAt: e930 + 500 }, e930), isPastEnd({ triggerType: "cron", endAt: null }, e930),
      isPastEnd({ triggerType: "once", endAt: e930 - 1 }, e930), isPastEnd({ triggerType: "reboot", endAt: e930 - 1 }, e930),
    ].join(",");
    out.push(
      assert(
        "사례10 ms 경계(입구 술어): 끝 09:30:00.000 이면 09:30:00 에 깬 실행 거절 · 끝 09:30:00.500 이면 받음 · 끝 없는 행·타이머·reboot 은 늘 받음",
        edge === "true,false,false,false,false",
        `끝=정각,정각+500ms,없음,타이머,reboot → ${edge}`,
      ),
    );

    // ── ② 사례 7 — 만료가 남을 건드리지 않음 ───────────────────────────────────
    const T = Date.now() - 1000;
    const mk = (label: string, extra: Partial<Parameters<typeof addSchedule>[0]> = {}) => {
      const r = addSchedule({ label, cronExpr: "0 8 * * *", prompt: "p", destChannel: "regr-ends", ...extra });
      cleanup.push(r.id);
      return r;
    };
    const target = mk("regr-ends-대상", { endAt: T });
    const sameEndOff = mk("regr-ends-같은끝-꺼짐", { endAt: T });
    updateSchedule(sameEndOff.id, { enabled: false });
    const future = mk("regr-ends-미래끝", { endAt: Date.now() + 3_600_000 });
    const endless = mk("regr-ends-끝없음");
    const timer = mk("regr-ends-타이머", { cronExpr: "", triggerType: "once", runAt: Date.now() + 600_000 });
    const resumeTimer = mk("regr-ends-한도재개", { cronExpr: "", triggerType: "once", runAt: Date.now() + 900_000, originThreadKey: "dashboard:regr-ends" });
    const reboot = mk("regr-ends-부팅", { cronExpr: "", triggerType: "reboot" });
    // 정상 도구로는 만들 수 없는 방어용 행 — 켜진 reboot·once 에 지난 end_at. 만료 문장의 **종류 조건**만이 이것을 지킨다.
    const guardReboot = mk("regr-ends-방어reboot", { cronExpr: "", triggerType: "reboot" });
    const guardOnce = mk("regr-ends-방어once", { cronExpr: "", triggerType: "once", runAt: Date.now() + 600_000 });
    getDb().prepare(`UPDATE schedules SET end_at = ? WHERE id IN (?, ?)`).run(T, guardReboot.id, guardOnce.id);
    // 지운 옛 예약(끝 지남)의 id 를 새 예약이 물려받지 않는다(G7) — 새 예약은 그대로.
    const gone = mk("regr-ends-지운옛것", { endAt: T });
    deleteSchedule(gone.id);
    const fresh = mk("regr-ends-새것");
    recordFiring(target.id, { ok: false, error: "합성 마지막 실패" });
    recordScheduleRun(target.id, T - 10);
    const before = getSchedule(target.id)!;
    const runsBefore = scheduleRunTimes(target.id, 10);
    const busyKept = expireSchedules(Date.now(), [target.id]);
    const changed = expireSchedules(Date.now(), []);
    const after = getSchedule(target.id)!;
    const again = expireSchedules(Date.now(), []);
    const untouched = [sameEndOff, future, endless, timer, resumeTimer, reboot, guardReboot, guardOnce, fresh].map((r) => ({ id: r.id, enabled: getSchedule(r.id)?.enabled, upd: getSchedule(r.id)?.updatedAt === r.updatedAt || r.id === sameEndOff.id }));
    out.push(
      assert(
        "★★사례7 만료 문장은 **대상만** 끈다 — busy 로 넘긴 id 는 건드리지 않고 · 같은 끝의 꺼진 행·미래 끝·끝 없음·타이머·한도 재개 타이머·reboot·방어용 행(켜진 reboot/once + 지난 end_at)·옛 id 뒤 새 예약 불변 · 두 번째 실행은 0건",
        busyKept.length === 0 && JSON.stringify(changed) === JSON.stringify([target.id]) && again.length === 0 && after.enabled === false &&
          untouched.every((u) => u.upd) && [future, endless, timer, resumeTimer, reboot, guardReboot, guardOnce, fresh].every((r) => getSchedule(r.id)?.enabled === true) && fresh.id > gone.id,
        { busyKept, changed, again, untouched },
      ),
    );
    out.push(
      assert(
        "★사례7·§4.2 «끝남» = 삭제가 아니라 꺼짐 — 만료가 `last_status`·`last_error`·`last_fired_at`·발화 기록(schedule_runs)을 쓰지도 지우지도 않는다(갱신 시각만)",
        after.lastStatus === "error" && after.lastError === before.lastError && after.lastFiredAt === before.lastFiredAt &&
          JSON.stringify(scheduleRunTimes(target.id, 10)) === JSON.stringify(runsBefore) && runsBefore.length === 1 && after.endAt === T,
        { before: [before.lastStatus, before.lastFiredAt], after: [after.lastStatus, after.lastFiredAt], runsBefore, runsAfter: scheduleRunTimes(target.id, 10) },
      ),
    );

    // ── ③ 사례 12 — 표시 일치 ────────────────────────────────────────────
    registerChannelOutbound("regr-ends", { deliver: async () => ({ messageIds: [1] }), defaultOutboundTarget: async () => "c" } as never);
    try {
      const mcp = await loadPluginModule<{ createSchedulerMcpServer: (h?: unknown) => { instance: unknown } }>("../../../plugins/scheduler/src/mcp.ts");
      type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[] }> }>;
      const tools = (mcp.createSchedulerMcpServer({ turnSession: () => null }).instance as { _registeredTools: Tools })._registeredTools;
      const call = async (name: string, args: unknown) => JSON.parse((await tools[name]!.handler(args, {})).content[0]!.text) as Record<string, unknown>;
      const routes = await loadPluginModule<{ handleTimers: (c: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-work.ts");
      const inv = await loadPluginModule<{ handleInventory: (c: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-inventory.ts");
      const res = () => { const r = { status: 0, body: "", writeHead(s: number) { r.status = s; return r; }, setHeader() {}, end(b?: string) { r.body = b ?? ""; } }; return r; };
      // 끝 전 실행이 남은 행 · 마지막 실행 뒤·끝 전(켜짐, 다음 실행 없음 — 끝 없는 옛 계산이면 1월 1일이 보인다) · 끝나서 꺼진 행(위 target) · 끝 없는 대조군
      const live = mk("regr-ends-표시-진행", { cronExpr: "0 8 * * *", endAt: Date.now() + 3 * 86_400_000 });
      const in2h = new Date(Date.now() + 2 * 3_600_000);
      const lastDone = mk("regr-ends-표시-마지막뒤", { cronExpr: `${in2h.getUTCMinutes()} ${in2h.getUTCHours()} * * *`, timezone: "UTC", endAt: Date.now() + 3_600_000 });
      const ids = [live.id, lastDone.id, target.id, endless.id];
      const now = Date.now();
      const expected = Object.fromEntries(ids.map((id) => {
        const r = getSchedule(id)!;
        const t = scheduleTiming(r, now);
        return [id, { next: r.enabled ? iso(t.nextRun) : null, ends: iso(t.endsAt), ended: t.ended }];
      }));
      const listed = await call("list_schedules", {});
      const lItems = (listed.items as Array<Record<string, unknown>>).filter((x) => ids.includes(x.id as number));
      const one = await call("list_schedules", { id: target.id });
      const rT = res();
      await routes.handleTimers({ res: rT });
      const tItems = (JSON.parse(rT.body).schedules as Array<Record<string, unknown>>).filter((x) => ids.includes(x.id as number));
      const rI = res();
      await inv.handleInventory({ res: rI });
      const iItems = ((JSON.parse(rI.body).schedules ?? []) as Array<{ source: string; description: { params?: { state?: { key?: string } } }; metadata: Record<string, unknown> }>).filter((x) => ids.some((id) => x.source === `schedule:${id}`));
      const slash: string[] = [];
      await handleSchedule({ msg: { channel: "cli", threadKey: "cli:regr-ends", reply: async (t: string) => { slash.push(t); } }, args: "list", trimmed: "", sidChannel: "cli" } as never);
      const line = (id: number) => (slash[0] ?? "").split("\n").find((l) => l.startsWith(`#${id} `)) ?? "";
      const agree = ids.every((id) => {
        const e = expected[id]!;
        const l = lItems.find((x) => x.id === id);
        const t = tItems.find((x) => x.id === id);
        const i = iItems.find((x) => x.source === `schedule:${id}`);
        return l?.next_run === e.next && l?.ends_at === e.ends && l?.ended === e.ended &&
          iso(t?.nextRun as number | null) === e.next && iso(t?.endsAt as number | null) === e.ends && t?.ended === e.ended &&
          (i?.metadata.next_run ?? null) === e.next && (i?.metadata.ends_at ?? null) === e.ends && (i?.metadata.ended ?? false) === e.ended;
      });
      out.push(
        assert(
          "★★사례12 표시 일치: `list_schedules`·`/timers`·`/inventory` 가 같은 `scheduleTiming` 값을 낸다 — 끝 전 실행 있음 · **마지막 실행 뒤·끝 전(다음 실행 없음)** · 끝나서 꺼짐(ended) · 끝 없는 대조군",
          rI.status === 200 && agree && lItems.length === 4 && tItems.length === 4 && iItems.length === 4 && expected[lastDone.id]!.next === null && expected[live.id]!.next !== null && expected[target.id]!.ended === true,
          { expected, list: lItems.map((x) => [x.id, x.next_run, x.ends_at, x.ended]), timers: tItems.map((x) => [x.id, x.nextRun, x.endsAt, x.ended]), inv: iItems.map((x) => [x.source, x.metadata.next_run, x.metadata.ends_at, x.metadata.ended]), invStatus: rI.status },
        ),
      );
      out.push(
        assert(
          "사례12 «종료됨» 표식: 인벤토리 상태 = `common.ended` · `/schedule list` 는 `[ended]` 와 끝 시각 · 한 건 상세(`id`)도 ended:true · 끝 없는 행엔 ends_at:null·ended:false",
          iItems.find((x) => x.source === `schedule:${target.id}`)?.description.params?.state?.key === "common.ended" &&
            line(target.id).includes("[ended]") && line(target.id).includes(`| ends ${iso(T)}`) && line(endless.id).includes("[on]") && !line(endless.id).includes("| ends ") &&
            (one.items as Array<Record<string, unknown>>)[0]?.ended === true &&
            lItems.find((x) => x.id === endless.id)?.ends_at === null && lItems.find((x) => x.id === endless.id)?.ended === false,
          { invState: iItems.find((x) => x.source === `schedule:${target.id}`)?.description, ended: line(target.id), endless: line(endless.id), one: one.items, endlessListed: lItems.find((x) => x.id === endless.id) },
        ),
      );
      // 수정 응답은 끄는 호출에도 다음 실행을 계산한다(종전 정책) · 목록은 꺼진 행에 null(종전 정책) · 둘 다 끝을 반영
      const offResp = await call("update_schedule", { id: live.id, enabled: false });
      const offListed = (await call("list_schedules", { id: live.id })).items as Array<Record<string, unknown>>;
      out.push(
        assert(
          "사례12 기존 표시 정책 유지: 끄는 `update_schedule` 응답은 다음 실행(끝 반영)을 계산하고 · 꺼진 행의 목록 `next_run` 은 null · 꺼졌지만 끝 전이면 ended:false",
          offResp.ok === true && offResp.next_run === expected[live.id]!.next && offResp.ends_at === expected[live.id]!.ends && offResp.ended === false &&
            offListed[0]?.next_run === null && offListed[0]?.ended === false,
          { offResp, offListed: offListed[0] },
        ),
      );
    } finally {
      unregisterChannelOutbound("regr-ends");
    }

    // ── ② 사례 11 — 마이그레이션(별도 프로세스·별도 홈) ─────────────────────────
    const mig = mkdtempSync(path.join(tmpdir(), "tiguclaw-regression-sched-endmig-"));
    let migOut: Record<string, unknown> = {};
    try {
      mkdirSync(path.join(mig, "data"), { recursive: true });
      const db = new Database(path.join(mig, "data", "tiguclaw.db"));
      db.exec(`
        CREATE TABLE schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, cron_expr TEXT NOT NULL, timezone TEXT NOT NULL DEFAULT 'Asia/Seoul',
          prompt TEXT NOT NULL, dest_channel TEXT NOT NULL, dest_target TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL, last_fired_at INTEGER, last_status TEXT, last_error TEXT
        , trigger_type TEXT NOT NULL DEFAULT 'cron' CHECK(trigger_type IN ('cron','reboot')), keep_runs INTEGER);
        CREATE TABLE schedule_runs (schedule_id INTEGER NOT NULL, ts INTEGER NOT NULL);
        INSERT INTO schedules (id, label, cron_expr, prompt, dest_channel, created_at, updated_at, last_fired_at, last_status, last_error) VALUES (5, '옛 연례', '30 9 12-18 12 *', 'p', 'telegram', 1, 1, 7, 'error', '옛 실패');
        INSERT INTO schedule_runs (schedule_id, ts) VALUES (5, 7);
        UPDATE sqlite_sequence SET seq = 40 WHERE name = 'schedules';
      `);
      db.close();
      const code = `
        const st = await import(${JSON.stringify(pathToFileURL(path.join(repo, "src/store/sessions.ts")).href)});
        const s = await import(${JSON.stringify(pathToFileURL(path.join(repo, "src/store/schedules.ts")).href)});
        st.initStore();
        const cols1 = st.getDb().prepare("PRAGMA table_info(schedules)").all().map((c) => c.name);
        const old = s.getSchedule(5);
        st.closeStore(); st.initStore();
        const cols2 = st.getDb().prepare("PRAGMA table_info(schedules)").all().map((c) => c.name);
        const t = s.addSchedule({ label: "t", cronExpr: "0 8 * * *", prompt: "p", destChannel: "telegram", endAt: 123 });
        console.log(JSON.stringify({ hasEnd1: cols1.includes("end_at"), hasRerun1: cols1.includes("rerun_at"), oldRerun: old && old.rerunAt, hasWait1: cols1.includes("wait_path"), oldWait: old && old.waitPath, endCols2: cols2.filter((c) => c === "end_at").length, old: old && [old.id, old.label, old.endAt, old.lastStatus, old.lastError, old.lastFiredAt], runs: s.scheduleRunTimes(5, 5), newId: t.id, newEnd: t.endAt }));
      `;
      const raw = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
        env: { ...process.env, TIGUCLAW_HOME: mig }, encoding: "utf8", timeout: 60_000,
      });
      migOut = JSON.parse(raw.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
    } catch (e) {
      migOut = { error: e instanceof Error ? e.message.slice(0, 300) : String(e) };
    } finally {
      rmSync(mig, { recursive: true, force: true });
    }
    out.push(
      assert(
        "★사례11 옛 제약 DB → 열기(표 재생성) 뒤 `end_at`·`rerun_at`·`wait_path` 가 **첫 열기에** 있다 · 기존 행 끝 없음(null)·id·last_*·발화 기록 보존 · 다시 열기 멱등 · 순번 보존 · 새 행에 끝 저장",
        migOut.hasEnd1 === true && migOut.hasRerun1 === true && migOut.oldRerun === null && migOut.hasWait1 === true && migOut.oldWait === null && migOut.endCols2 === 1 && JSON.stringify(migOut.old) === JSON.stringify([5, "옛 연례", null, "error", "옛 실패", 7]) &&
          JSON.stringify(migOut.runs) === JSON.stringify([7]) && migOut.newId === 41 && migOut.newEnd === 123,
        migOut,
      ),
    );

    for (const id of cleanup) deleteSchedule(id);
    return out;
  },
};
