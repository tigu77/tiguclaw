/**
 * scheduler plugin entry — trigger capability.
 *
 * lifecycle:
 *  - startTrigger(bus, deps?) — listSchedules({onlyEnabled:true}) → 각 row 마다 시계(startCronClock)
 *    + Map<id, 시계> 캐시. add_schedule MCP 호출 → onScheduleAdded hook 으로 동적 등록.
 *    delete → onScheduleDeleted 로 stop+삭제.
 *    + `scheduler.toggle` EventBus subscribe (daemon-engineer 합의) — action=enable|disable|delete.
 *  - stop() — 모든 cron 객체 stop + bus unsubscribe.
 *
 * /schedule 슬래시 토글 — daemon-engineer 합의 채택: EventBus `scheduler.toggle` event publish 패턴.
 *   src/index.ts 가 `bus.publish({type:"scheduler.toggle", payload:{id, action}})` 만 호출,
 *   plugin runtime 이 본 모듈의 subscribe 핸들러로 cron lifecycle 매핑.
 *
 * MCP server 노출 — daemon-engineer 합의: capability 무관 옵셔널 instance method `getMcpServer()`.
 *   src/index.ts 가 plugin 발견 후 `inst.getMcpServer?.()` 호출 → 정적 import 회피.
 *   named export `createSchedulerMcpServer`(팩토리) 도 외부 alt-plugin 재사용 위해 보존.
 *
 * named export `startSchedule(id)`/`stopSchedule(id)` 는 외부 호환을 위해 그대로 둡니다
 *   (V2 외부 trigger plugin / alt-frontend 가 직접 호출하는 경우). daemon-engineer 의 슬래시
 *   핸들러는 EventBus 만 사용 — 본 named export 호출 0.
 *
 * spike 가 deps 주입 가능 — runClaude/recordFiring mock 으로 라이브 cron 검증.
 */
import { Cron } from "croner";
import {
  safeUnsubscribe,
  type EventBus,
  type EventBusEvent,
} from "../../../src/core/eventbus.js";
import {
  deleteSchedule,
  expireSchedules,
  getSchedule,
  isTimer,
  listSchedules,
  markSchedulerAlive,
  recordFiring as defaultRecordFiring,
  schedulerLastAlive,
  startWait,
  updateSchedule,
  waitStarted,
  type ScheduleRow,
} from "../../../src/store/schedules.js";
import type { PluginHost } from "../../../src/core/plugins/host.js";
import { runTriggerInSession } from "../../../src/core/trigger-in-session.js";
import { mainMessageHandler } from "../../../src/core/worker-jobs.js";
import { runClaude } from "../../../src/core/claude.js";
import { attachmentSenderFor, optionsPresenterFor, sessionOfDestination } from "../../../src/core/outbound.js";
import { withPromptOptionsObservation } from "../../../src/core/prompt-options-observe.js";
import { withExternalTurn } from "../../../src/core/inflight-turns.js";
import { expiryBusyIds, inFlightIds, runScheduleFiring, startScheduleFiring, type RunnerDeps } from "./runner.js";
import { enableBlock, scheduleTiming } from "../../../src/core/schedule-timing.js";
import { CATCH_UP_WINDOW_MS, whyNoRerun } from "../../../src/core/schedule-rerun.js";
import { waitPathState } from "../../../src/core/wait-path.js";
import { translate } from "../../../src/core/i18n.js";
import { setSchedulerLifecycleHooks, createSchedulerMcpServer } from "./mcp.js";

export interface SchedulerPluginDeps {
  /** spike 시 runClaude/recordFiring mock 주입 — 데몬 정상 부팅 시 undefined. */
  runClaude?: RunnerDeps["runClaude"];
  recordFiring?: RunnerDeps["recordFiring"];
  /** 회귀에서 배달을 모의할 때 — 데몬 정상 부팅 시 undefined(실제 배달). */
  dispatch?: RunnerDeps["dispatch"];
  /** 회귀에서 생존 박동 주기를 줄일 때 — 미지정 = 30초. */
  aliveBeatMs?: number;
  /** cwd. 기본 process.cwd() (Phase 2 cwd_isolation 정합). */
  cwd?: string;
  /** 회귀 전용 시계 — 실행 수락(`RunnerDeps.now`)과 한도 뒤 다시 실행의 시각만 바꾼다. 데몬 정상 부팅 시 undefined(Date.now). */
  now?: () => number;
}

/** 이만큼 넘게 지나 울리면 «늦게 실행» 표식을 싣는다(타이머의 평범한 몇 ms 지연은 늦은 게 아니다). */
const LATE_MS = 60 * 1000;
/** setTimeout 상한(2^31-1 ms ≈ 24.8일) — 그보다 먼 시각은 나눠서 기다린다. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** 살아 있음을 적는 주기 — 갑자기 죽었을 때 보충 구간의 시작이 이만큼 이르다(그 사이 시각은 «살아 있던 동안» 으로 친다). */
const ALIVE_BEAT_MS = 30_000;
/** 반복 예약이 한 번에 기다리는 상한 — 잠자기·시계 변경 뒤에도 이 안에 다시 본다(`croner` 자체 타이머와 같은 값). */
const CRON_WAIT_MS = 30_000;
/** 지난 후보를 건너뛰는 상한 — 겹치는 한 시간을 초 단위 식으로 덮는다(`schedule-timing` 과 같은 값). */
const MAX_PAST_CANDIDATES = 4000;

/**
 * 반복 예약의 시계 (2026-12-25) — `croner` 는 **다음 시각 계산**만 하고, 기다림과 «왔는가» 판정은 여기서 한다.
 *  `croner` 10 의 자체 타이머는 첫 실행 전에 깰 때마다 목표를 «지금» 부터 다시 구한다. 조금 일찍 깨 «아직» 이라 한 뒤 다시 구하는 사이
 *  정각이 지나면 그 회차를 말없이 건너뛰었다(매일 예약이면 하루). ★그래서 목표를 한 번 정하면 **올 때까지 붙잡는다**.
 *  다시 정하는 때는 둘뿐이다 — 돌고 난 뒤(그 시각부터 · 시계가 뒤로 가도 같은 회차를 다시 돌지 않는다), 첫 실행 전에 시계가 뒤로 갔을 때.
 *  목표는 늘 기준 시각보다 뒤다 — `croner` 10 은 DST 로 겹치는 시간 안에서 지난 시각을 돌려준다(그대로 쓰면 그 시간 내내 연달아 돈다).
 *  식·시간대가 잘못됐으면 던진다(호출부가 등록 실패로 알린다).
 */
const startCronClock = (expr: string, timezone: string, onDue: () => void): { stop(): void } => {
  const cron = new Cron(expr, { timezone, paused: true });
  const nextAfter = (from: number): number | null => {
    let t = cron.nextRun(new Date(from))?.getTime();
    for (let i = 0; t !== undefined && t <= from && i < MAX_PAST_CANDIDATES; i++) t = cron.nextRun(new Date(t))?.getTime();
    return t !== undefined && t > from ? t : null;
  };
  let from = Date.now();
  let target = nextAfter(from);
  let ran = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (now: number): void => {
    if (target !== null) timer = setTimeout(wake, Math.min(Math.max(0, target - now), CRON_WAIT_MS));
  };
  const wake = (): void => {
    const now = Date.now();
    const due = target !== null && now >= target;
    if (due || (!ran && now < from)) {
      from = now;
      target = nextAfter(from);
    }
    if (due) {
      ran = true;
      onDue();
      if (stopped) return;
    }
    wait(now);
  };
  wait(from);
  return { stop: () => { stopped = true; clearTimeout(timer); } };
};

class SchedulerPlugin {
  readonly name = "scheduler";

  private bus: EventBus | null = null;
  private busUnsubscribe: (() => void) | null = null;
  private deps: SchedulerPluginDeps = {};
  private readonly crons = new Map<number, { stop(): void }>();
  /** 한 번 타이머(`once`) — 울릴 시각까지 setTimeout 하나. 재시작하면 저장된 `run_at` 으로 다시 건다. */
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
  /** 놓친 실행 보충은 시작마다 한 번 — 부팅(`daemon.boot`)과 플러그인 재시작 두 길이 있어 겹치지 않게. */
  private catchUpDone = false;
  /** 직전에 살아 있던 마지막 시각(시작할 때 읽는다) — 보충은 (이 시각, 지금] 구간의 예정 시각만 본다. null = 모름(보충 안 함). */
  private lastAlive: number | null = null;
  private aliveTimer: ReturnType<typeof setInterval> | null = null;

  /** daemon-engineer 합의 — capability 무관 옵셔널 instance method. */
  // ★매 호출 새 인스턴스 — 데몬이 턴마다 부른다(싱글턴이면 동시 턴에서 깨진다). 호스트 = 이 턴의 좌표(만든 대화를 서버가 적는다).
  getMcpServer(host?: PluginHost): ReturnType<typeof createSchedulerMcpServer> {
    return createSchedulerMcpServer(host);
  }

  /** 실행 의존성 — cron·부팅·지금 실행이 **같은 것**을 쓴다(세 곳이 각자 만들면 갈린다). */
  private firingDeps(): RunnerDeps {
    return {
      runClaude: this.deps.runClaude ?? defaultRunClaude,
      recordFiring: this.deps.recordFiring ?? defaultRecordFiring,
      cwd: this.deps.cwd ?? process.cwd(),
      ...(this.deps.dispatch !== undefined ? { dispatch: this.deps.dispatch } : {}),
      ...(this.deps.now !== undefined ? { now: this.deps.now } : {}),
    };
  }

  /**
   * 종료 시각이 지난 반복 예약을 **목록에서 내린다**(끈다 — 지우지 않는다, 설계 §4.2-3). 시작할 때(크론을 걸기 전)와 생존 박동마다.
   *  새 실행을 막는 정본은 실행 입구(`startScheduleFiring`)다 — 여기는 30초 안에 크론을 내리고 행을 끄는 정리다.
   */
  private expireEnded(): void {
    for (const id of expireSchedules(Date.now(), expiryBusyIds())) {
      this.unregisterCron(id);
      console.log(`[scheduler:${id}] 종료 시각 지남 — 껐다(기록 보존)`);
    }
  }

  /** trigger capability — loader 가 startTrigger(bus, deps) 호출. */
  async startTrigger(bus: EventBus, deps?: SchedulerPluginDeps): Promise<void> {
    this.bus = bus;
    this.deps = deps ?? {};

    // MCP add_schedule / delete_schedule → cron Map 동적 토글 hook 등록.
    setSchedulerLifecycleHooks({
      onScheduleAdded: (row) => {
        this.armRow(row);
      },
      onScheduleDeleted: (id) => {
        this.unregisterCron(id);
      },
      // MCP update_schedule → 갱신된 row 기준 cron 재등록/해제.
      //   비활성(enabled=0) 또는 reboot → cron 객체 불필요 → unregister.
      //   활성 cron → registerCron 재실행(내부에서 기존 cron stop 후 새 row 로 재등록,
      //   갱신된 cron_expr/timezone/prompt/dest 가 발화 클로저에 반영됨).
      onScheduleUpdated: (row) => {
        this.armRow(row);
      },
      // MCP run_schedule → 지금 한 번. cron·reboot 과 **같은** 실행 입구(겹침 방지·종료 판정·이력 정책·목적지 그대로).
      //  ★판정은 입구 한 번 — 여기서 따로 보지 않고 수락 결과를 그대로 전한다(2026-12-21, 설계 §4.2-2).
      onScheduleRunNow: (row) => {
        const live = this.bus;
        if (live === null) return "unavailable";
        console.log(`[scheduler:${row.id}] 지금 실행 요청 — '${row.label}'`);
        return startScheduleFiring(row, live, this.firingDeps());
      },
    });

    // daemon-engineer 합의 — `scheduler.toggle` + scheduler v1.1 `daemon.boot` subscribe.
    // 슬래시 `/schedule enable|disable|delete` 시점에 src/index.ts 가 scheduler.toggle publish.
    // daemon.boot 은 코어 `src/index.ts` 가 "tiguclaw daemon: ready" 직후 1회 publish
    // (contract `_workspace/reboot_architect_contract.md` §3).
    this.busUnsubscribe = bus.subscribe((event) => {
      if (event.type === "scheduler.toggle") {
        this.handleToggleEvent(event);
      } else if (event.type === "daemon.boot") {
        this.handleDaemonBoot();
      }
    });

    // 끝난 반복 예약은 걸지도 않는다 — 크론 등록 전에 내린다(만료 실패가 시작을 막지 않는다).
    try { this.expireEnded(); } catch (e) { console.error("scheduler: 종료 시각 정리 실패", e); }
    // 부팅 시 활성 schedule 분기:
    //   triggerType='cron'   → registerCron (반복 예약의 시계 시작)
    //   triggerType='reboot' → cron 객체 0 — daemon.boot subscribe 가 발화 담당
    const rows = listSchedules({ onlyEnabled: true });
    let cronCount = 0;
    let rebootCount = 0;
    let timerCount = 0;
    for (const row of rows) {
      if (row.triggerType === "reboot") {
        rebootCount += 1;
        continue;
      }
      if (isTimer(row)) {
        timerCount += 1;
        // 지난 타이머는 부팅이 끝난 뒤 울린다(아래 runBootCatchUp) — 만든 대화의 문(메인 핸들러)이 아직 없을 수 있다.
        if (row.runAt !== null && row.runAt > Date.now()) this.armTimer(row);
        continue;
      }
      cronCount += 1;
      this.registerCron(row);
    }
    this.catchUpDone = false;
    // 직전 생존 시각(보충 구간의 시작)을 읽어 둔다. ★박동은 **보충을 마친 뒤** 시작한다(`runBootCatchUp`) — 여기서 «지금» 을 적으면
    //  `daemon.boot` 전에 죽은 부팅이 다음 부팅의 보충 몫을 지운다(재검토 10-20 R1). 적기 실패는 보충만 보수적으로 만든다(스케줄은 돈다).
    try { this.lastAlive = schedulerLastAlive(); } catch { this.lastAlive = null; }
    // 부팅 중이면 `daemon.boot` 에서, 이미 떠 있는 데몬에서 플러그인만 다시 시작했으면 지금.
    if (mainMessageHandler() !== undefined) this.runBootCatchUp();
    console.log(
      `scheduler: started, ${cronCount} active cron + ${rebootCount} active reboot schedule(s) + ${timerCount} timer(s) registered`,
    );
  }

  /** 단일 capability fallback — loader 가 start(bus) 만 호출하는 경우 호환. */
  async start(bus: EventBus): Promise<void> {
    await this.startTrigger(bus);
  }

  async stop(): Promise<void> {
    this.busUnsubscribe = safeUnsubscribe(this.busUnsubscribe);
    for (const [, cron] of this.crons) {
      try {
        cron.stop();
      } catch {
        // 무시 — 이미 stop 된 cron.
      }
    }
    this.crons.clear();
    for (const [, t] of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.aliveTimer !== null) {
      clearInterval(this.aliveTimer);
      this.aliveTimer = null;
      try { markSchedulerAlive(Date.now()); } catch { /* 마지막 박동이 남는다 */ }
    }
    this.bus = null;
  }

  // ─── EventBus `scheduler.toggle` 처리 ─────────────────────────────────────
  //   payload: { id: number, action: "enable" | "disable" | "delete" }
  // daemon-engineer 합의:
  //   - enable  → DB row 읽고 registerCron (DB enabled flag 는 슬래시 핸들러가 이미 update)
  //   - disable → unregisterCron 만 (DB enabled=0 도 슬래시 핸들러 책임)
  //   - delete  → unregisterCron 만 (DB row 삭제도 슬래시 핸들러 책임)
  // 본 plugin 은 cron 객체 lifecycle 만 — DB 변경은 호출자.
  private handleToggleEvent(event: EventBusEvent): void {
    const payload = event.payload as { id?: unknown; action?: unknown };
    if (typeof payload.id !== "number" || typeof payload.action !== "string") {
      return;
    }
    const id = payload.id;
    const action = payload.action;
    if (action === "enable") {
      const row = getSchedule(id);
      if (row === undefined) return;
      // scheduler v1.1: reboot row 면 cron 객체 등록 안 함 — 다음 daemon.boot 까지 대기.
      // 사용자가 즉시 발화 원하면 V2 의 fire_reboot_schedule MCP 사용 (contract §5).
      this.armRow(row);
    } else if (action === "disable" || action === "delete") {
      this.unregisterCron(id);
    }
  }

  // ─── scheduler v1.1 — `daemon.boot` event 처리 ─────────────────────────────
  // 코어 src/index.ts 가 "tiguclaw daemon: ready" 직후 1회 publish.
  // 활성 reboot row 모두 즉시 발화 (격리 try/catch — 한 row throw 가 다른 row 막지 않음).
  // overlap inFlight 가드는 runScheduleFiring 안 — runner.ts 그대로 재사용 (cron/reboot 발화 흐름 동일).
  private handleDaemonBoot(): void {
    const bus = this.bus;
    if (bus === null) return;
    this.runBootCatchUp();
    let rebootRows: ScheduleRow[];
    try {
      // store-auth 확정 shape — listSchedules({triggerType, onlyEnabled}) AND 결합 SQL filter.
      rebootRows = listSchedules({
        onlyEnabled: true,
        triggerType: "reboot",
      });
    } catch (e) {
      console.error("scheduler: handleDaemonBoot listSchedules failed", e);
      return;
    }
    for (const row of rebootRows) {
      // 격리 try/catch — 한 row 의 발화 throw 가 다른 row 진행 막지 않음.
      try {
        void runScheduleFiring(row, bus, this.firingDeps());
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        console.error(
          `scheduler: reboot firing failed for id=${row.id}: ${reason}`,
        );
        bus.publish({
          type: "scheduler.error",
          ts: Date.now(),
          payload: {
            scheduleId: row.id,
            phase: "reboot-fire",
            error: reason,
          },
        });
      }
    }
  }

  private registerCron(row: ScheduleRow): void {
    // 중복 등록 가드 — 기존 cron stop 후 재등록.
    this.unregisterCron(row.id);
    const bus = this.bus;
    if (bus === null) {
      console.warn(
        `scheduler: registerCron(${row.id}) before startTrigger — skipping`,
      );
      return;
    }
    try {
      const clock = startCronClock(row.cronExpr, row.timezone, () => {
        void runScheduleFiring(row, bus, this.firingDeps());
      });
      this.crons.set(row.id, clock);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(
        `scheduler: failed to register cron for schedule id=${row.id}: ${reason}`,
      );
      if (this.bus !== null) {
        this.bus.publish({
          type: "scheduler.error",
          ts: Date.now(),
          payload: {
            scheduleId: row.id,
            phase: "register",
            error: reason,
          },
        });
      }
    }
  }

  /**
   * 행 하나를 시계에 건다 — **종류 판정은 여기 한 곳**(2026-10-21). 꺼짐·reboot(=`daemon.boot` 에서만 발화) → 걸지 않음 ·
   *  타이머 → `armTimer` · cron → `registerCron`. ★종전엔 호출부마다 따로 갈랐고 추가 경로만 reboot 을 안 걸러 `new Cron('')` 이 실패해
   *  등록할 때마다 거짓 «스케줄 실행 실패» 알림이 나갔다(외부 인스턴스 보고 — id 18·19·21). 외부용 `startSchedule` 은 타이머를 cron 으로 걸었다.
   *  ★`registerCron` 안에서 조용히 돌려보내지 않는 이유: 그러면 잘못 온 타이머가 **안 걸린 채** 넘어간다.
   */
  private armRow(row: ScheduleRow): void {
    this.unregisterCron(row.id);
    if (!row.enabled || row.triggerType === "reboot") return;
    if (isTimer(row)) this.armTimer(row);
    else this.registerCron(row);
  }

  /** 꺼져 있던 동안 지난 타이머·cron 을 보충한다 — 시작마다 한 번. */
  private runBootCatchUp(): void {
    if (this.catchUpDone) return;
    this.catchUpDone = true;
    // 보충 대상을 정했으니 이제부터 «살아 있음» 을 적는다(위 R1). 멈출 때(stop)도 박동이 돌던 경우에만 적는다.
    // 만료는 생존 기록과 **다른 try** — 생존 기록 실패가 만료를 건너뛰지 않게(설계 §4.2-3). 첫 박동은 아래 보충 목록을 읽기 전에 돈다.
    const beat = (): void => {
      try { markSchedulerAlive(Date.now()); } catch { /* 다음 박동에 */ }
      try { this.expireEnded(); } catch { /* 다음 박동에 */ }
    };
    if (this.aliveTimer !== null) clearInterval(this.aliveTimer);
    this.aliveTimer = setInterval(() => {
      beat();
      // 부팅 순간엔 보지 않는다(아래 직접 호출은 beat 만) — 놓친 실행 보충·reboot 발화가 먼저 시작되어 칸을 비운다.
      try { this.fireDueReruns(); } catch (e) { console.error("scheduler: 다시 실행할 회차를 못 읽었다 — 다음 박동에 다시 본다", e); }
      try { this.fireReadyWaits(); } catch (e) { console.error("scheduler: 기다리는 경로를 못 봤다 — 다음 박동에 다시 본다", e); }
    }, this.deps.aliveBeatMs ?? ALIVE_BEAT_MS);
    this.aliveTimer.unref?.();
    beat(); // 보충 판정은 읽어 둔 직전 값(this.lastAlive)을 쓴다 — 여기서 덮어도 된다
    let rows: ScheduleRow[];
    try {
      rows = listSchedules({ onlyEnabled: true });
    } catch (e) {
      console.error("scheduler: 놓친 실행 보충 — 목록을 못 읽었다", e);
      return;
    }
    for (const row of rows) {
      // ★켜진 타이머는 언제나 건다 — 결과가 적힌 시각으로 «이미 울렸다» 를 짐작하지 않는다. 앞 회차 재전송의 기록이 그 시각을 옮겨, 다시 켠 회차를 잃었다.
      if (isTimer(row)) this.armTimer(row);
      else if (row.triggerType === "cron") this.catchUpMissed(row);
    }
    // 성공해 꺼졌는데 지우기만 못 한 전용 세션 타이머·대기 — 지난 실행이 못 한 지우기를 마친다. 결과가 적힌 뒤 사람이 바꾼 행(끈 타이머)은 남긴다.
    try {
      const busy = new Set(inFlightIds()); // 플러그인만 다시 시작했을 때 아직 도는 대기는 끊긴 것이 아니다
      for (const row of listSchedules({ triggerType: "once" })) {
        if (waitStarted(row) && !busy.has(row.id)) {
          // 이어가던 중 데몬이 죽었다 — 어디까지 했는지 모르니 다시 돌리지 않고 실패로 남긴다(자가 진단이 알린다).
          this.firingDeps().recordFiring(row.id, { ok: false, error: translate("srv.schedule.waitInterrupted"), disable: true });
          console.warn(`[scheduler:${row.id}] 대기 '${row.label}' — 이어가던 중 끊김 · 다시 돌리지 않는다`);
          continue;
        }
        if (row.enabled || (row.originThreadKey !== null && row.waitPath === null) || row.lastStatus !== "ok" || (row.lastFiredAt ?? 0) < row.updatedAt) continue;
        if (deleteSchedule(row.id)) console.log(`[scheduler:${row.id}] 타이머 '${row.label}' — 이미 끝났다. 남은 지우기를 마쳤다`);
      }
    } catch { /* 다음 부팅에 다시 본다 */ }
  }

  /**
   * 한도로 실패한 회차 중 다시 실행할 시각이 된 것을 돌린다 (2026-12-26) — 박동마다. ★메모리 타이머를 두지 않는다: 수정·재시작·잠자기마다
   *  다시 거는 규칙이 필요 없고, 칸(`rerun_at`)이 비면 그대로 취소다. 한 번 타이머는 울릴 시각을 같이 옮겨 두어 `armTimer` 가 맡는다.
   *  ★칸은 여기서 비우지 않는다 — 실행이 실제로 시작될 때 실행기가 비운다(줄에서 기다리다 죽어도 잃지 않는다).
   */
  private fireDueReruns(): void {
    const bus = this.bus;
    if (bus === null) return;
    const now = (this.deps.now ?? Date.now)();
    const busy = new Set(inFlightIds());
    for (const row of listSchedules()) {
      const at = row.rerunAt;
      if (at === null || at > now || busy.has(row.id)) continue;
      if (isTimer(row)) {
        // 타이머는 `armTimer` 가 맡는다 — 정산 중 DB 오류로 다시 걸지 못한 것만 여기서 건다(안 걸면 재시작 전까지 안 울린다).
        if (row.enabled && !this.timers.has(row.id)) this.armTimer(row);
        continue;
      }
      if (this.dropRerun(row, at, now)) continue;
      // 자동 만료로 꺼진 뒤 종료 시각만 늘린 행 — 꺼져 있으니 돌지 않는다.
      if (!row.enabled) { updateSchedule(row.id, { rerunAt: null }); continue; }
      // 잠자기 등으로 그사이 정기 시각도 지났다 — 정기 실행이 맡는다(시작되며 칸을 비운다).
      const next = scheduleTiming(row, at).nextRun;
      if (next !== null && next <= now) continue;
      console.log(`[scheduler:${row.id}] '${row.label}' 한도로 실패한 회차 다시 실행`);
      void runScheduleFiring(row, bus, this.firingDeps(), { rerunAt: at });
    }
  }

  /**
   * 사용자가 할 일의 대기 — 기다리던 경로가 생겼으면 시한 전에 울린다(2026-12-26). 모델은 부르지 않는다. 최신 행·경로는 차례에서 다시 본다(`runInOrigin`).
   *  시한이 도는 사이 와서 «합침» 으로 사라졌으면 여기서 다시 건다 — 안 걸면 재시작 전까지 시한 안내가 없다.
   *  ★시한이 24시간 넘게 지났으면 경로가 있어도 울리지 않는다 — 부팅이 그 실패를 못 적었으면(DB 오류) 켜진 채 남아 여기로 온다. `armTimer` 가 다시 적는다.
   */
  private fireReadyWaits(): void {
    const bus = this.bus;
    if (bus === null) return;
    const busy = new Set(inFlightIds());
    for (const row of listSchedules({ onlyEnabled: true, triggerType: "once" })) {
      if (row.waitPath === null || busy.has(row.id)) continue;
      if ((row.runAt ?? 0) < Date.now() - CATCH_UP_WINDOW_MS) this.armTimer(row);
      else if (waitPathState(row.waitPath) === "present") {
        console.log(`[scheduler:${row.id}] 대기 '${row.label}' — 기다리던 경로가 생겼다`);
        void runScheduleFiring(row, bus, this.firingDeps());
      } else if (!this.timers.has(row.id)) this.armTimer(row);
    }
  }

  /** 기다리는 사이 다시 실행하면 안 되게 됐으면 이유를 실패로 적고 알린다 — 적었으면 true. */
  private dropRerun(row: ScheduleRow, at: number, now: number): boolean {
    const deps = this.firingDeps();
    const why = whyNoRerun(row, at, now, deps.cwd);
    if (why === null) return false;
    console.warn(`[scheduler:${row.id}] '${row.label}' ${why}`);
    deps.recordFiring(row.id, { ok: false, error: why, rerunAt: null, ...(isTimer(row) ? { disable: true as const } : {}) });
    this.bus?.publish({ type: "scheduler.error", ts: Date.now(), payload: { scheduleId: row.id, phase: "runClaude", error: why, label: row.label, destTarget: row.destTarget, willRetry: false } });
    return true;
  }

  /**
   * 한 번 타이머를 건다 (2026-10-20). 울릴 시각이 지났으면 바로 울린다 — 데몬이 꺼져 있던 동안 지난 것은 **24시간 안이면 늦게 한 번**,
   *  그보다 오래면 울리지 않고 **실패로 꺼 둔 채 남긴다**(2026-12-21 사용자 D3 — 종전엔 로그 한 줄만 남기고 지워 사용자가 안 울린 걸 몰랐다.
   *  실패 기록을 자가 진단이 한 번 알리고, 꺼진 행은 다음 부팅에 다시 걸리지 않는다). setTimeout 상한(약 24.8일)을 넘는 시각은 상한마다 다시 건다.
   */
  private armTimer(row: ScheduleRow, minWaitMs = 0): void {
    this.unregisterCron(row.id);
    const bus = this.bus;
    if (bus === null || row.runAt === null) return;
    const now = Date.now();
    if (row.runAt < now - CATCH_UP_WINDOW_MS) {
      try {
        this.firingDeps().recordFiring(row.id, { ok: false, error: translate("srv.schedule.timerMissed", { at: new Date(row.runAt).toISOString() }), disable: true });
        updateSchedule(row.id, { enabled: false });
      } catch { /* 다음 부팅에 다시 본다 */ }
      console.warn(`[scheduler:${row.id}] 타이머 '${row.label}' — 울릴 시각(${new Date(row.runAt).toISOString()})이 24시간 넘게 지나 울리지 않음 · 실패로 꺼 둔 채 남긴다(자가 진단이 알린다)`);
      return;
    }
    const id = row.id;
    const t = setTimeout(() => {
      this.timers.delete(id);
      let cur: ScheduleRow | undefined;
      try {
        cur = getSchedule(id);
        if (cur === undefined || !cur.enabled || cur.runAt === null) return;
        if (cur.runAt > Date.now()) { this.armTimer(cur); return; } // 상한에 걸려 일찍 깼다 — 남은 만큼 다시
        if (cur.rerunAt !== null && this.dropRerun(cur, cur.rerunAt, (this.deps.now ?? Date.now)())) return;
      } catch (e) {
        // DB 를 못 읽었다 — 여기서 던지면 데몬이 종료된다. 타이머는 다음 회차가 없으니 버리지 않고 조금 뒤 다시 본다.
        console.error(`[scheduler:${id}] 타이머 행을 못 읽었다 — ${CRON_WAIT_MS / 1000}초 뒤 다시 본다:`, e);
        this.armTimer(row, CRON_WAIT_MS);
        return;
      }
      const late = Date.now() - cur.runAt >= LATE_MS ? { lateFrom: cur.runAt } : undefined;
      if (late !== undefined) console.log(`[scheduler:${id}] 타이머 '${cur.label}' 늦게 울림 — 원래 시각 ${new Date(cur.runAt).toISOString()}(데몬이 꺼져 있었다)`);
      void runScheduleFiring(cur, bus, this.firingDeps(), late);
    }, Math.min(Math.max(minWaitMs, row.runAt - now), MAX_TIMEOUT_MS));
    t.unref?.();
    this.timers.set(id, t);
  }

  /**
   * 꺼져 있던 동안 놓친 cron 실행을 **한 번만** 보충한다 (2026-10-20, 설계 §5-2). 기준 = 예정 시각이 **데몬이 꺼져 있던 구간**(직전 생존 시각 뒤)에
   *  있었고, 그 뒤로 돈 적이 없고(마지막 실행·만든 시각보다 뒤), 24시간 안인가. 여러 번 놓쳤어도 마지막 한 번이다.
   *  ★«마지막 기록 이후» 만 보면 `/stop` 한 실행·꺼 뒀다 켠 스케줄까지 재시작마다 다시 돌았다(적대 검토 #5·#6) — 살아 있던 동안의 시각은 놓친 게 아니다.
   */
  private catchUpMissed(row: ScheduleRow): void {
    const bus = this.bus;
    if (bus === null) return;
    let prev: Date | undefined;
    try {
      const probe = new Cron(row.cronExpr, { timezone: row.timezone, paused: true });
      prev = probe.previousRuns(1, new Date())[0];
      probe.stop();
    } catch {
      return; // 등록 실패는 registerCron 이 이미 알렸다
    }
    if (prev === undefined) return;
    const at = prev.getTime();
    if (this.lastAlive === null || at <= this.lastAlive) return; // 살아 있던 동안의 시각 — 놓친 게 아니다(모르면 보충 안 함)
    if (at <= Math.max(row.lastFiredAt ?? 0, row.createdAt)) return;
    if (Date.now() - at > CATCH_UP_WINDOW_MS) {
      console.log(`[scheduler:${row.id}] '${row.label}' 놓친 실행(${prev.toISOString()})이 24시간보다 오래돼 보충하지 않음`);
      return;
    }
    console.log(`[scheduler:${row.id}] '${row.label}' 놓친 실행 보충 — 원래 시각 ${prev.toISOString()}(데몬이 꺼져 있었다)`);
    void runScheduleFiring(row, bus, this.firingDeps(), { lateFrom: at });
  }

  private unregisterCron(id: number): void {
    const timer = this.timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    const existing = this.crons.get(id);
    if (existing === undefined) return;
    try {
      existing.stop();
    } catch {
      // 무시.
    }
    this.crons.delete(id);
  }

  // ─── /schedule enable/disable 외부 토글 entry ─────────────────────────────
  /**
   * id 의 cron 객체 등록 (DB enabled=1 update 포함).
   * scheduler v1.1: reboot row 면 cron 객체 만들지 않음 (DB enabled 만 update) — 다음 daemon.boot 까지 대기.
   */
  startSchedule(id: number): boolean {
    const row = getSchedule(id);
    if (row === undefined) return false;
    // 켜기 판단은 한 함수(지난 타이머·끝난 반복 예약은 켜지 않는다).
    if (enableBlock(row, Date.now()) !== null) return false;
    if (!row.enabled) {
      updateSchedule(id, { enabled: true });
    }
    const updated = getSchedule(id);
    if (updated === undefined) return false;
    this.armRow(updated);
    return true;
  }

  /** id 의 cron 객체 중단 (DB enabled=0 update 포함). */
  stopSchedule(id: number): boolean {
    const row = getSchedule(id);
    if (row === undefined) return false;
    if (row.enabled) {
      updateSchedule(id, { enabled: false });
    }
    this.unregisterCron(id);
    return true;
  }
}

/** 스케줄 목적지로 묶은 선택지·파일 통로 — 채널이 그 능력이 없으면 비운다(종전 동작). */
export const scheduleChannels = (
  dest: Parameters<RunnerDeps["runClaude"]>[0]["notifyDest"],
  threadKey: string,
): { presentOptions?: NonNullable<ReturnType<typeof optionsPresenterFor>>; sendAttachment?: NonNullable<ReturnType<typeof attachmentSenderFor>> } => {
  if (dest === undefined) return {};
  // 표시는 최종 답 글(dispatch)과 같은 대화에, 답 처리는 실행 스레드에. 발급 대장이 원세션을 보존하므로 대시보드 답도 같은 곳으로 간다.
  // 질문은 목적지 대화에 보이는 «그 밖의 선택지»이므로 그 표시 대화 라벨(기본 세션도 포함)을 명시한다.
  const presentOptions = withPromptOptionsObservation(
    optionsPresenterFor(dest.channel, dest.target ?? null, threadKey, sessionOfDestination(dest.channel, dest.target ?? null)),
    { channel: dest.channel, threadKey: sessionOfDestination(dest.channel, dest.target ?? null), replyToSession: threadKey },
  );
  // 파일은 답 글자(dispatch)와 같은 규칙 — 발원 세션 없이 목적지로.
  const sendAttachment = attachmentSenderFor(dest.channel, dest.target ?? null);
  return {
    ...(presentOptions !== undefined ? { presentOptions } : {}),
    ...(sendAttachment !== undefined ? { sendAttachment } : {}),
  };
};

// 데몬 정상 부팅 시 runClaude default — 영역 A 직접 호출.
// spike 는 deps.runClaude mock 으로 대체.
/**
 * **만든 대화 안에서 처리한다** (2026-10-20) — 문·좌표·차례 확인·배달은 코어 한 곳(`runTriggerInSession` — 감시와 공용).
 *  여기 남는 것은 스케줄만의 판정(«아직 유효한가»: 지워짐·꺼짐·처리 자리 바뀜)과 표식 문구뿐이다.
 */
const runInOrigin = async (input: Parameters<RunnerDeps["runClaude"]>[0], origin: string): ReturnType<RunnerDeps["runClaude"]> => {
  const run = input.triggerRun;
  if (run?.kind !== "schedule") throw new Error("스케줄 발화가 아닙니다");
  const late = run.lateFrom !== undefined ? ` · 늦게 — 원래 ${new Date(run.lateFrom).toISOString()}` : "";
  const r = await runTriggerInSession({
    origin,
    marker: `${run.wait === true ? "대기" : run.once === true ? "타이머" : "스케줄"} #${run.id} 실행${late}`,
    triggerRun: run,
    label: "scheduler",
    turnOrigin: "schedule",
    ...(run.wait === true ? { onStart: () => startWait(run.id) } : {}),
    // 차례가 왔을 때 **최신 행**으로 — 기다리는 사이 바뀐 지시·목적지를 쓴다(아스트라 10-20 P1). 전용 세션 줄의 Object.assign 과 같은 판단.
    atTurn: () => {
      const latest = getSchedule(run.id);
      if (latest === undefined) return "deleted";
      if (!latest.enabled) return "disabled";
      if (latest.originThreadKey !== origin) return "moved";
      // ★줄에서 기다리는 사이 예정 시각이 **미래로 바뀌었다**(2026-10-23 한도 자동 이어가기 §3.9-a) — 옛 차례로 돌지 않는다. 실행기가 새 시각에 다시 건다.
      //  «미래» 만 보면 안 된다 — 미래 타이머의 «지금 실행»(`run_schedule`)도 같은 문을 지나는데, 시각이 그대로면 미뤄진 게 아니다(GPT 검토 R1).
      if (isTimer(latest) && latest.runAt !== null && latest.runAt > Date.now() && latest.runAt !== input.slot?.firedRunAt) return "rescheduled";
      let seen = "";
      if (latest.waitPath !== null) {
        const present = waitPathState(latest.waitPath) === "present";
        if (!present && latest.runAt !== null && latest.runAt > Date.now()) return "waiting"; // 그새 사라졌다 — 시한까지 계속 기다린다
        seen = `${present ? "기다리던 경로가 있음" : "시한까지 경로가 확인되지 않음"}: ${latest.waitPath}\n메모: `;
      }
      // 이 실행이 실제로 쓴 행 상태 — 실행기가 정산 기준으로 읽는다(반환값이 아니라 실행기가 만든 칸: 핸들러가 던져도 남는다).
      if (input.slot !== undefined) input.slot.turnRunAt = latest.runAt;
      return { text: `${seen}${latest.prompt}`, ...(latest.reportDefault === "omit" ? { reportDefault: "omit" as const } : {}), dest: { channel: latest.destChannel, target: latest.destTarget } };
    },
  });
  if ("skipped" in r) return { text: "", skipped: r.skipped as "deleted" | "disabled" | "moved" | "origin-gone" | "not-run" | "rescheduled" | "waiting" };
  return { text: "", inOrigin: r };
};

const defaultRunClaude: RunnerDeps["runClaude"] = async (input) => {
  const { originThreadKey, ...turn } = input;
  if (originThreadKey !== null && originThreadKey !== undefined) return runInOrigin(input, originThreadKey);
  // ★진행 중 턴으로 **등록**한다 (2026-09-01). 스케줄 발화는 핸들러를 우회하므로 종전엔
  //  `/health` 의 `active_turns` 에 안 잡혔고, 배포 가드가 *"진행 중 턴 0건 — 재시작 안전"*
  //  을 찍었다. 실측: 이 경로로 도는 정리 작업이 매일 20분인데 그 창 전체가 0이었다.
  //  ★`signal` 을 **실제로 넘긴다** — 종료 경로가 `ac.abort()` 를 부르므로, 안 넘기면
  //   «끊었다» 가 거짓이 된다(등록만 하고 안 끊기는 것보다 나쁘다).
  const ac = new AbortController();
  // ★줄은 실행기(`runner.ts`)가 이미 세웠다 — 이력 정책을 줄 안에서 적용하려고 거기 둔다(2026-10-14 P3). 여기서 또 서면 같은 스레드에
  //  두 번 서서 교착이다. 여기선 진행 중 등록만.
  return withExternalTurn(
    turn.threadKey,
    // 실행 채널은 scheduler지만 중단 통지는 설정된 배달 목적지로 보낸다.
    { ac, channel: turn.channel, target: null, notifyDest: turn.notifyDest },
    () =>
      runClaude({
        // ★실행기가 채운 입력을 **통째로** 넘긴다 (2026-10-02 재검토) — 필드를 골라 넘기던 때 새로 더한 발화 표식(지금 `triggerRun`)이
        //  여기서 떨어져, 실제 발화엔 «정기 스케줄 실행» 표식이 한 번도 안 붙었다(회귀는 이 파사드를 모의로 갈아 못 봤다).
        //  notifyDest(매니저 통지 좌표)·triggerRun(발화 턴 표식) 모두 실행기가 채우는 값이다.
        ...turn,
        abortSignal: ac.signal,
        // ★선택지·파일도 스케줄의 목적지로 (2026-10-01) — 이 발화는 핸들러를 우회해 채널이 주는 통로가 없어, 선택지 도구가
        //  아예 안 붙고(글로만) `send_file` 도 막혔다. 매니저 완료 보고(worker-jobs)와 같은 처방. 고른 값은 물어본 이 스레드로.
        ...scheduleChannels(turn.notifyDest, turn.threadKey),
      }),
  );
};

export default class SchedulerPluginFactory extends SchedulerPlugin {
  constructor() {
    super();
  }
}
