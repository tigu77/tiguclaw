/**
 * 자가 업데이트 공유 루틴 — `git pull` + (조건부)`npm install` + (built)재빌드 +
 * 분리 재시작을 한 번에 수행하는 *단일 결정론 함수*.
 *
 * 진실 소스: architect contract `_workspace/self-update_architect.md` (§2 9단계 ·
 * Q3 4 안전 불변식: 설치·빌드 실패 롤백 · 분리 재시작 · 동시 가드. typecheck 는 2026-07-02 부터 조언(막지 않음)).
 *
 * 호출 경로 2개가 *이 함수 하나* 만 부른다 — region 의 `update_self` 도구 / daemon 의
 * `/update` 슬래시. 위험 로직(git/npm/tsc/롤백/재시작 판단)은 전부 여기 닫혀 LLM 손을
 * 안 탄다(원칙 #2 LLM-agnostic 하드게이트 — claude·codex 어느 쪽이 호출해도 바이트 동일 실행).
 *
 * ★단방향 불변식: 이 모듈은 코어/하위만 의존하고 `src/index.ts`·플러그인을 import 하지
 * 않는다. 재시작은 `deps.restart` 콜백으로 *주입* 받는다(self-update 는 "언제 재시작"만
 * 알고 "어떻게"는 호출부가 넘김). 마커 통지 dest 도 호출부가 데이터로만 넘긴다.
 *
 * ★견고성 최우선(Q3): 모든 단계 try/catch — 어떤 경우도 throw 로 데몬을 죽이지 않는다.
 * 실패는 전부 `SelfUpdateResult` 상태 객체로 수렴. 깨진 코드(typecheck 실패)는 절대 재시작
 * 트리거 안 함(먹통 = respawn 루프 방지) — 대신 작업트리를 `git reset --hard` 로 롤백한다.
 */
import { execFileSync, execFile, spawn, type SpawnOptions } from "node:child_process";
import net from "node:net";
import { notifySessionThreadKey, telegramTargetFor } from "../store/sessions.js";
import { randomUUID } from "node:crypto";
import { promises as fs, existsSync, lstatSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { appRoot, sourceRoot, getPaths } from "./paths.js";
import { ensureRipgrep } from "./ripgrep.js";
import { keepAliveServiceOwnsProcess } from "./restart.js";
import { redactSecrets } from "./outbound-sanitize.js";
import { translate } from "./i18n.js";
const { getProcessIdentity, setBootRevision } = await import(new URL("../../bin/runtime-identity.mjs", import.meta.url).href);
export const { UPDATE_PENDING_MARKER } = await import(new URL("../../bin/update-marker.mjs", import.meta.url).href);
const { updateSlotState, updateRunPipeName, updateHandoffPipeName } = await import(new URL("../../bin/update-marker.mjs", import.meta.url).href);

/** 마커파일 — 위임 CLI update(telegram /update) 가 실패·롤백했을 때의 "업데이트 실패"
 *  통지 좌표. 위임 실행은 stdio 가 버려져 실패가 조용히 사라졌다 → 롤백 후 재가동한 데몬이
 *  부팅 시 1회 소비해 요청자에게 실패 단계+로그 경로를 통지한다. (옛 `.update-complete` 는 성공 근거가 아니다 — `bin/update-marker.mjs`.) */
export const UPDATE_FAILED_MARKER = ".update-failed";

/**
 * 빌드 산출물의 «어느 커밋으로 빌드했나» 기록 — `bin/copy-dist-assets.mjs` 가 빌드를 끝까지 마쳤을 때만 쓴다
 * (dep-free 라 import 못 해 이름을 맞춘다 — 회귀 `update-sees-running-build` 가 그 스크립트가 쓴 것을 아래 함수로 읽는다).
 */
export const BUILD_COMMIT_FILE = ".build-commit";

/** `dir` 의 빌드 커밋(소문자 전체 SHA). 없거나 못 읽거나 형식이 아니면 null — 모르는 것이다. */
export const readBuildCommit = (dir: string): string | null => {
  try {
    const v = readFileSync(path.join(dir, BUILD_COMMIT_FILE), "utf8").trim().toLowerCase();
    return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v) ? v : null;
  } catch {
    return null;
  }
};

/**
 * ★이 프로세스가 **실제로 싣고 있는** 빌드 — 모듈 로드(= 부팅: `index.ts` 가 정적 import) 때 한 번 읽는다 (2026-10-30).
 *  디스크의 dist 는 배포·업데이트가 바꾸므로 나중에 읽으면 «돌고 있는 것» 이 아니다.
 *  빌드 산출물로 돌 때(`appRoot()` = `<repo>/dist` ≠ `sourceRoot()`)만 뜻이 있고, 소스로 돌면 undefined(판정 대상 아님).
 *  env(`TIGUCLAW_RUNTIME`)가 아니라 배치를 보는 이유: `npm run dev` 는 env 없이 소스로 돈다.
 */
const BOOT_RUNNING_BUILD: string | null | undefined =
  appRoot() !== sourceRoot() ? readBuildCommit(appRoot()) : undefined;
// Source also freezes its revision once at module load, not after an update pull.
const BOOT_RUNNING_REVISION = BOOT_RUNNING_BUILD !== undefined ? BOOT_RUNNING_BUILD : (() => {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: sourceRoot(), encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(sha) ? sha : null;
  } catch { return null; }
})();
setBootRevision(BOOT_RUNNING_REVISION);
export const getUpdateBoot = () => getProcessIdentity({ home: getPaths().home, repoRoot: sourceRoot(), runtime: process.env.TIGUCLAW_RUNTIME ?? "built" });


/**
 * 실패 통지 문장 — 마커의 `outcome`(CLI 가 **실제로 한 일**)대로 말한다 (2026-10-05 적대 검토).
 * 종전엔 늘 «이전 판으로 되돌리고 다시 띄웠다» 였는데, 손대기 전에 멈춘 경로·되돌리기를 건너뛴 경로에선 거짓이었다.
 * `outcome` 이 없는 마커(옛 CLI)는 무엇을 했는지 모르므로 단정하지 않는다.
 */
export const updateFailedText = (m: { stage?: string; outcome?: string; detail?: string; logPath?: string | null }): string => {
  const stage = typeof m.stage === "string" ? m.stage : "unknown";
  const what = translate(
    m.outcome === "unchanged"
      ? "srv.update.outcome.unchanged"
      : m.outcome === "rolled-back"
        ? "srv.update.outcome.rolledBack"
        : m.outcome === "needs-check"
          ? "srv.update.outcome.needsCheck"
          : m.outcome === "restart-unconfirmed"
            ? "srv.update.outcome.restartUnconfirmed"
            : m.outcome === "restart-error"
              ? "srv.update.outcome.restartError"
              : m.outcome === "not-started"
                ? "srv.update.outcome.notStarted"
                : "srv.update.outcome.unknown",
  );
  // 줄 단위로 잇는다 — 상세는 CLI 가 남긴 원문, 로그 줄은 경로만 끼운다.
  const lines = [translate("srv.update.failedNotice", { stage, what })];
  if (typeof m.detail === "string" && m.detail) lines.push(m.detail);
  if (typeof m.logPath === "string" && m.logPath) lines.push(translate("srv.update.logLine", { path: m.logPath }));
  return lines.join("\n");
};

export type SelfUpdateStatus =
  | "up-to-date" // 변경 0 — 재시작 X
  | "updating" // 게이트 통과 → 통지 적재 + 분리 재시작 트리거됨
  | "failed" // 어느 단계 실패 → 바꾼 뒤면 되돌리기 시도(결과는 `rollback`) — 재시작 X
  | "busy" // 동시 가드 — 이번 요청은 시작하지 않았다(사유 `reason`)
  | "unconfirmed"; // Windows 위임 — 업데이트 프로세스에 넘겼지만 시작을 확인하지 못했다(결과는 그 프로세스의 알림이 잇는다 — §15)

/** 부팅 완료 통지를 보낼 generic 좌표 (worker-jobs 의 WorkerNotifyDest 와 동형 — 단방향). */
export interface SelfUpdateNotifyDest {
  /** 통지 채널명(예 "telegram"). 부팅 소비부가 이 값으로 dispatch. */
  channel: string;
  /** 채널 내 목적지(telegram=chatId, cli=무시). null = 채널 디폴트/무시. */
  target: string | null;
  /**
   * 업데이트를 요청한 세션(threadKey) — 결과 통지를 그 대화에 귀속한다(2026-11-25 Windows 관측: 실패가 `dashboard:default` 에 기록됐다).
   * 없으면(옛 데몬·옛 마커) 소비자는 종전대로 기본 세션에 둔다 — 지어내지 않는다. 판정은 `updateOriginSession` 하나.
   */
  threadKey?: string;
}

/**
 * 업데이트 결과 통지의 **발원 세션** — 부팅 성공·실패 통지와 직접 모드 즉시 통지가 같이 쓴다(같은 판단을 한 곳에).
 * 세션 판정은 매니저 통지와 같은 `notifySessionThreadKey`(내부·서브 키는 기본 세션). 좌표에 세션이 없으면 undefined.
 */
export const updateOriginSession = (notify: unknown): string | undefined => {
  const key = (notify as { threadKey?: unknown } | null | undefined)?.threadKey;
  return typeof key === "string" && key !== "" ? notifySessionThreadKey(key) : undefined;
};

/**
 * Windows 위임 CLI 를 띄우는 인자 — **요청 좌표(`deps.notify`)를 env 로 옮기는 자리가 여기 하나**다(구현 검토 I2 #4: 호출부에서 좌표 전달만
 *  빠져도 검사가 몰랐다). `runSelfUpdate` 는 이 결과를 그대로 `spawn` 에 넘긴다. ★고아화(`cmd /c start /b`)는 아래 호출부 주석.
 */
export const delegatedUpdateSpawnArgs = (
  deps: Pick<SelfUpdateDeps, "notify">,
  prevSha: string,
  reportFrom: string,
  base: NodeJS.ProcessEnv = process.env,
  token?: string,
) => ({
  command: "cmd",
  // ★`update-delegated` — 인계 규약을 아는 CLI 만 받는 명령(§15). 옛 CLI(디스크 소스가 실행 빌드보다 옛것)는 모르는 명령이라 아무것도 안 한다.
  //  토큰이 없으면(회귀의 옛 모양 호출) 종전 `update`.
  args: ["/c", "start", "/b", "", process.execPath, path.join(sourceRoot(), "bin", "daemon.mjs"), token !== undefined ? "update-delegated" : "update"],
  options: {
    cwd: sourceRoot(),
    env: updateDelegationEnv(base, { prevSha, reportFrom, ...(deps.notify !== undefined ? { notify: deps.notify } : {}), ...(token !== undefined ? { token } : {}) }),
    detached: true,
    stdio: "ignore" as const,
    windowsHide: true,
  },
});

/**
 * Windows 위임 CLI 에 넘기는 환경 — spawn 과 검사가 같은 함수를 쓴다(이음매를 검사가 본다).
 * ★좌표가 있으면 세 키를 **언제나** 함께 쓴다(빈 값 포함) — 데몬 자신의 환경에 남은 값이 새어 들지 않게.
 */
export const updateDelegationEnv = (
  base: NodeJS.ProcessEnv,
  a: { prevSha: string; reportFrom: string; notify?: SelfUpdateNotifyDest; token?: string },
): NodeJS.ProcessEnv => ({
  // ★일회성 위임 키는 **이번 요청 값만** 싣는다 (2026-11-25 구현 검토 I1 #2). 위임 CLI 가 띄운 감독자·데몬은 그 환경을 물려받아
  //  `TIGUCLAW_UPDATE_*` 를 지닌 채 돈다 — 그대로 퍼뜨리면 좌표 없는 다음 요청(HTTP `/update`)의 결과가 이전 대화로 갔다.
  ...Object.fromEntries(Object.entries(base).filter(([k]) => !k.startsWith("TIGUCLAW_UPDATE_"))),
  TIGUCLAW_UPDATE_PREV_SHA: a.prevSha,
  TIGUCLAW_UPDATE_REPORT_FROM: a.reportFrom,
  ...(a.token !== undefined ? { TIGUCLAW_UPDATE_HANDOFF_TOKEN: a.token } : {}),
  ...(a.notify !== undefined
    ? {
        TIGUCLAW_UPDATE_NOTIFY_CHANNEL: a.notify.channel,
        TIGUCLAW_UPDATE_NOTIFY_TARGET: a.notify.target ?? "",
        TIGUCLAW_UPDATE_NOTIFY_THREAD: a.notify.threadKey ?? "",
      }
    : {}),
});

/**
 * 현재 turn 의 채널/threadKey(+캡처 좌표)에서 완료 통지 좌표를 도출 — update_self·매니저
 * notify 캡처 공용. update_self 도구가 이 좌표를 runSelfUpdate.notify 로 운반해, 재시작 후
 * 부팅이 "업데이트 완료" 를 *요청자에게* 회신한다. 채널 미지원(cli 등)은 target=null.
 *
 * ★채널/세션 분리(ADR 2026-07-15 §D3): `channelAddress`(배달 좌표 캡처, telegram=chatId)가
 * 있으면 **그걸 우선** 쓴다 — 세션 id 가 채널 무관(dashboard:*)이 되면 threadKey 파싱으로는
 * telegram chatId 를 못 얻기 때문. 미지정이면 `telegramTargetFor`(옛 `tg:` 키 → 세션의 마지막
 * 텔레그램 chatId → null=채널 기본). §0 단방향: 좌표는 캡처된 generic 데이터.
 */
export const notifyDestFromCoords = (
  channel: string,
  threadKey: string,
  channelAddress?: string,
): SelfUpdateNotifyDest => {
  const captured = channelAddress?.trim();
  if (captured !== undefined && captured !== "") {
    return { channel, target: captured, threadKey };
  }
  return {
    channel,
    target:
      channel === "telegram" ? telegramTargetFor(threadKey) : null,
    threadKey,
  };
};

export interface SelfUpdateDeps {
  /**
   * 분리 재시작 콜백 — 게이트 통과 시에만, 답 전송 시간 확보 후(restartDelayMs) 호출.
   * 단방향 불변식: index.ts 의 restartDaemon 을 호출부가 주입(self-update 는 index 를 안 봄).
   *
   * ★선택(2026-06-26) — 명시 주입이 *우선*. 미지정 시 모듈 레지스트리
   * (`setSelfUpdateRestart` 로 부팅 시 1회 박힌 전역 restartDaemon)로 폴백한다.
   * 도구(update_self) 경로는 채널-특정 클로저로 restart 를 받기 어려워(restart=데몬 전역)
   * `notify` 만 넘기고 restart 는 레지스트리에 의존한다. 슬래시(/update) 는 명시 주입(우선).
   * 둘 다 없으면 noop(재시작 없음 — 안전 기본값, "updating" 이어도 프로세스는 안 죽음).
   */
  restart?: () => void;
  /**
   * 완료 통지 dest — 마커에 적재되어 *다음 부팅* 이 "업데이트 완료" 통지를 보낼 좌표.
   * 호출부(슬래시·도구)가 자기 msg.channel/threadKey 에서 도출해 넘긴다. 미지정 가능(통지 best-effort).
   */
  notify?: SelfUpdateNotifyDest;
  /** 테스트·격리용 — 기본 sourceRoot()(소스 빌드 루트 = 레포 루트, built 서도). */
  cwd?: string;
  /** 답 전송 후 분리 재시작까지 지연(ms). 기본 5000. */
  restartDelayMs?: number;
  /**
   * 테스트·격리용 — 이 프로세스가 싣고 있는 빌드 커밋(null = 빌드로 도는데 기록이 없다).
   * 미지정이면 부팅 때 읽은 값이고, 소스로 돌면 판정하지 않는다.
   */
  runningBuild?: string | null;
  /** 테스트·격리용 — 이 프로세스를 KeepAlive 서비스가 관리하는가. 미지정이면 측정(`keepAliveServiceOwnsProcess`). */
  keepAlive?: boolean;
  /** 테스트·격리용 — 플랫폼·런타임·소켓·자식 실행(Windows 인계를 맥에서 실행해 본다). */
  platform?: NodeJS.Platform;
  builtRuntime?: boolean;
  net?: Pick<typeof net, "createServer" | "connect">;
  spawnChild?: (command: string, args: string[], options: SpawnOptions) => { unref: () => void; once?: (ev: "error", fn: (e: Error) => void) => unknown };
  pipeNames?: { run: string; handoff: string };
  handoffWaitMs?: number;
}

export interface SelfUpdateResult {
  status: SelfUpdateStatus;
  /** 이전 short SHA. */
  from?: string;
  /** 새 short SHA. */
  to?: string;
  /** pull 로 바뀐 파일 수(요약용). */
  changedFiles?: number;
  ranNpmInstall?: boolean;
  /** failed 뒤 되돌리기의 실제 결과 — 없으면 되돌리기를 시도하지 않은 실패다. */
  rollback?: SelfUpdateRollback;
  /** 실패 단계 redact 된 메시지. */
  error?: string;
  /** updating 시 = restartDelayMs. */
  restartInMs?: number;
  /** busy 의 사유 — 문구 함수(`selfUpdateBusyText`)가 고른다. 없으면 프로세스 안 잠금(종전). */
  reason?: SelfUpdateBusyReason;
}

/**
 * 실패 뒤 되돌리기가 **실제로 어디까지 됐나** (2026-12-13). 종전 `rolledBack: boolean` 은 코드만 되돌리고 의존성 재설치가 실패해도 참이었고,
 *  거짓은 «되돌리기를 안 했다» 와 «못 했다» 를 «데몬은 그대로 정상 동작합니다» 한 문장으로 덮었다.
 *  restored = 코드(+바뀌었으면 의존성 — 네이티브 모듈까지 열어 확인)를 이전 판으로 · deps-failed = 코드는 되돌렸지만 의존성 재설치·확인 실패 ·
 *  build-failed = 코드는 되돌렸지만 교체 중 옮긴 이전 실행 빌드(dist)를 제자리에 못 돌림 · code-failed = 코드를 되돌리지 못함(상태 확인·reset 실패) ·
 *  skipped = 추적 파일의 미커밋 변경을 지우지 않으려고 되돌리지 않음 · not-attempted = pull·설치·빌드를 시작한 뒤 멈췄는데 되돌리기를 시도하지 않음
 *  (새 커밋을 받았는지는 경로마다 다르다 — 단정하지 않는다).
 *  필드가 없으면 의존성 설치·빌드·재시작 전에 멈춘 실패다 — «아무것도 안 바꿨다» 는 아니다(생성물 lock 되돌리기·pull 시도·ripgrep 확보는
 *  이미 했을 수 있다).
 */
export type SelfUpdateRollback = "restored" | "deps-failed" | "build-failed" | "code-failed" | "skipped" | "not-attempted";

/** 되돌리기 결과 → 실패 안내의 상태 문장 키(한 곳). `Record` 라 결과 종류를 늘리면 여기서 컴파일이 막힌다. */
const ROLLBACK_STATE_KEY: Record<SelfUpdateRollback, string> = {
  restored: "srv.update.state.rolledBack",
  "deps-failed": "srv.update.state.depsNotRestored",
  "build-failed": "srv.update.state.buildNotRestored",
  "code-failed": "srv.update.state.codeNotRestored",
  skipped: "srv.update.state.rollbackSkipped",
  "not-attempted": "srv.update.state.notRolledBack",
};

/**
 * busy 사유 (2026-11-27 §15) — running = 다른 업데이트가 실행 중 · results = 이 데몬이 직전 업데이트 결과를 아직 처리 중 ·
 * slot = 이전 결과 기록이 남아 있거나 확인 불가 · lock = 업데이트 잠금을 만들 수 없음 · child = 넘겨받은 프로세스가 설치를 시작하지 않음(`detail`).
 */
export type SelfUpdateBusyReason = "running" | "results" | "slot" | "lock" | "child";

/** busy 한 문장 — 슬래시(/update)·도구(update_self)·HTTP(대시보드)가 같이 쓴다(판단 한 곳). */
export const selfUpdateBusyText = (r: Pick<SelfUpdateResult, "reason" | "error">): string =>
  r.reason === "results"
    ? translate("srv.update.busyResults")
    : r.reason === "slot"
      ? translate("srv.update.busyUndelivered")
      : r.reason === "lock"
        ? translate("srv.update.busyLock")
        : r.reason === "child"
          ? translate("srv.update.busyChild", { detail: r.error ?? "" })
          : translate("srv.update.busy");

// ── 부팅 결과 처리 구간 (2026-11-27 §15 G1 (2)) ─────────────────────────────────
// ★기본값이 «처리 중» 이다 — 부팅 통지 영역(`index.ts`)이 옆 보존 쓸기 직후 한 번 «끝» 으로 바꾼다(단조). 시작 표지를 둘 자리가 없게 해
//  놓쳐도 «막힌 쪽» 으로 실패한다. 그 사이 `/update` 를 받으면 새 실행이 데몬을 멈춰 배달 중인 선점본을 남기거나 직전 CLI 꼬리를 깬다.
//  `/health` 가 이 값을 싣고, 터미널 CLI 는 정지·재시작 직전에 본다. `runSelfUpdate` 를 직접 부르는 회귀는 먼저 끝낸다.
let bootUpdateResultsDone = false;
export const endBootUpdateResults = (): void => {
  bootUpdateResultsDone = true;
};
export const bootUpdateResultsPending = (): boolean => !bootUpdateResultsDone;

/**
 * `updating` 의 «언제 재시작하나» 한 문장 — 슬래시(/update)와 도구(update_self)가 같이 쓴다(판단·카탈로그 한 곳).
 * ★재시작 시각을 아는 건 이 프로세스가 직접 예약했을 때(`restartInMs`)뿐이다 (2026-10-30 v0.79.1 잔여). Windows 위임은 별도 CLI 가
 *  정지·설치·빌드 뒤에 다시 띄우므로 걸리는 시간이 기기마다 다르다(실측 약 2분 49초) — 종전 기본값 «약 5초» 는 거짓이었다. 숫자를 지어내지 않는다.
 */
export const restartNotice = (r: Pick<SelfUpdateResult, "restartInMs">): string =>
  r.restartInMs !== undefined
    ? translate("srv.update.restartingIn", { sec: Math.round(r.restartInMs / 1000) })
    : translate("srv.update.restartingAfterBuild");

// 자가 업데이트 결과 → 사용자 친화 문구 (LLM 무경유 결정론 렌더 — 채널 무관, 슬래시(/update)가 쓴다.
// 2026-10-30 index.ts 에서 옮김 — 회귀가 문구를 실행으로 재도록). status 4종 each. updating 은 from→to·파일수·"곧 재시작" 고지.
export const formatSelfUpdateResult = (r: SelfUpdateResult): string => {
  if (r.status === "busy") {
    return selfUpdateBusyText(r);
  }
  if (r.status === "unconfirmed") {
    return translate("srv.update.handoffUnconfirmed");
  }
  if (r.status === "up-to-date") {
    return translate("srv.update.upToDate");
  }
  if (r.status === "updating") {
    const span =
      r.from !== undefined && r.to !== undefined ? `${r.from} → ${r.to}` : translate("srv.update.latest");
    // 버전 뒤에 붙는 주석 칸(파일 수 · 의존성) — 칸마다 키 하나, 앞 공백·쉼표까지 카탈로그 값이다.
    const files =
      r.changedFiles !== undefined
        ? translate(r.changedFiles === 1 ? "srv.update.fileCount.one" : "srv.update.fileCount.other", { count: r.changedFiles })
        : "";
    const deps = r.ranNpmInstall === true ? translate("srv.update.depsUpdated") : "";
    return `${translate("srv.update.applied", { span, files, deps })}\n${restartNotice(r)}`;
  }
  // failed — 되돌리기의 실제 결과대로 말한다. 되돌리기가 없는 실패는 의존성 설치·빌드·재시작 전에 멈췄다는 것만 말하고
  //  (데몬 상태는 보지 않았다 — «그대로 정상» 이라 하지 않는다), 되돌리기가 끝나지 못했으면 어느 단계에서 멈췄는지와 복구 방법을 말한다.
  const state = translate(r.rollback !== undefined ? ROLLBACK_STATE_KEY[r.rollback] : "srv.update.state.running");
  return r.error !== undefined && r.error !== ""
    ? translate("srv.update.failedWithCause", { state, error: r.error })
    : translate("srv.update.failed", { state });
};

// ── 동시 업데이트 가드 (단계 1, module-private 인프로세스 락) ───────────────────
// 진행 중 재호출은 git 작업트리를 동시에 건드리지 못하게 즉시 busy 반환. 재시작이
// 프로세스를 죽이므로(updating 경로) 자연 해제 — 단 모든 실패 경로도 finally 로 복구.
let updating = false;

const DEFAULT_RESTART_DELAY_MS = 5000;

// ── 재시작 콜백 레지스트리 (도구 경로용 — restart 는 데몬 전역) ────────────────
// 도구(update_self)는 채널-특정 클로저(sendAttachment 식)로 restart 를 받기 어렵다
// (restart=데몬 전역 동작, 채널과 무관). 부팅 시 index.ts 가 `setSelfUpdateRestart(
// restartDaemon)` 로 1회 박으면(index→core 단방향 정합), 도구는 restart 를 안 넘겨도
// 이 레지스트리로 재시작이 일어난다. 슬래시(/update)의 명시 deps.restart 가 *우선*.
let registeredRestart: (() => void) | undefined;

/**
 * 부팅 시 1회 호출 — 전역 restart 콜백 등록(index→core 단방향). 이후 `runSelfUpdate`
 * 가 deps.restart 미지정 시 이 콜백으로 분리 재시작한다(도구 경로 핵심).
 */
export const setSelfUpdateRestart = (fn: () => boolean | void): void => {
  registeredRestart = fn;
};

/** 재시작 콜백 해석 — 명시 deps.restart > 레지스트리 > noop(안전 기본값). */
const resolveRestart = (deps: SelfUpdateDeps): (() => boolean | void) =>
  deps.restart ?? registeredRestart ?? ((): void => {});

// Windows 는 npm 이 실행파일이 아니라 `npm.cmd`(배치 스크립트)라 `execFile("npm")` 이
// ENOENT 로 터진다. npm 호출만 shell 경유로(cmd.exe 가 PATHEXT 로 npm.cmd 해석). git 은
// git.exe 라 무관. npm 인자는 전부 고정 상수("install"/플래그)이고 외부 입력이 안 섞이므로
// shell:true 여도 인젝션 0 (동적값은 git reset 의 prevSha 뿐 — git 은 무shell). typecheck 는
// npm 을 안 거치고 `node <tsc.js>` 직접(Windows tsc PATH 이슈 회피, 단계 6 참조).
const isWindows = process.platform === "win32";

/** execFile Promise 래퍼 — 기본 쉘 미경유(인자 배열, 인젝션 0). opts.shell 시에만 쉘 경유
 *  (Windows npm.cmd 용 — 인자 고정 상수 전제). exit≠0 도 reject(stderr 보존). */
/**
 * 단계 하나의 시한 — ★종전엔 없어서, 원격이 응답하지 않으면 `git pull` 이 끝나지 않고 업데이트 잠금이 영구히 잡혔다
 *  (그 뒤 모든 `/update` 가 «진행 중», 재시작 전까지 — 2026-10-09 적대 검토, 응답 없는 원격으로 재현). git 은 네트워크 한 번이라
 *  짧게, npm·빌드는 길게. 시한에 걸리면 실패로 끝나고 기존 실패 처리(롤백·잠금 해제)를 그대로 탄다.
 */
const STEP_TIMEOUT_MS = { git: 3 * 60_000, other: 20 * 60_000 } as const;

const run = (
  cmd: string,
  args: readonly string[],
  cwd: string,
  opts: { shell?: boolean } = {},
): Promise<{ stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const isGit = cmd === "git";
    execFile(
      cmd,
      args,
      {
        cwd,
        maxBuffer: 16 * 1024 * 1024,
        shell: opts.shell ?? false,
        timeout: isGit ? STEP_TIMEOUT_MS.git : STEP_TIMEOUT_MS.other,
        killSignal: "SIGKILL",
        // git 이 자격증명을 물으며 멈추지 않게(데몬엔 답할 터미널이 없다).
        ...(isGit ? { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } } : {}),
      },
      (err, stdout, stderr) => {
        if (err !== null) {
          // err.message 는 명령·exit 코드를 담음. stdout+stderr 를 붙여 진단성 확보 — tsc 는
          // 진단(에러 목록)을 **stdout** 으로 낸다(stderr 아님). stdout 을 빼면 "왜 실패했나"가
          // 통째로 유실돼 호출자·사용자에게 "진입점 미생성"만 남는다(외부 설치본 /update 실사고).
          const detail = [err.message, stdout.trim(), stderr.trim()]
            .filter((s) => s !== "")
            .join("\n");
          reject(new Error(detail));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });

/**
 * `git reset --hard` 가 **실제로 파괴할** 미커밋 변경 목록(경로만). 없으면 빈 배열.
 *
 * ★`--untracked-files=no` 인 이유(2026-07-31): 원래 `git status --porcelain` 이라
 *  **untracked 까지 셌다.** 그런데 `reset --hard` 는 untracked 를 지우지 않는다 — 위험과
 *  무관한 것을 세는 바람에, untracked 가 하나라도 있는 작업트리(이 레포는 352개)에서는
 *  가드가 **항상** 발동해 롤백이 통째로 꺼져 있었다. 안전장치가 기능을 죽인 것이다.
 *
 * ★export 인 이유: 이걸 지킨다는 회귀 검사가 소스 정규식이었고, 그래서 위 결함을
 *  통째로 놓쳤다(코드 문구는 멀쩡했으니까). 임시 레포에 실제 git 을 돌려 볼 수 있게 연다.
 */
export const listDestructiveUncommitted = async (cwd: string): Promise<string[]> => {
  const { stdout } = await run(
    "git",
    ["status", "--porcelain", "--untracked-files=no"],
    cwd,
  );
  // ★줄 단위로 자른 뒤에 다듬는다 — 전체 `trim()` 은 **첫 줄의 상태 칸 앞 공백**을 먹어
  //  (` M path` → `M path`) 이어지는 `slice(3)` 을 한 칸 밀어 경로 첫 글자를 잘랐다
  //  (`tracked.txt` → `racked.txt`). 옛 검사는 `.slice(3)` 이 소스에 있는지만 봐서 못 봤다.
  return stdout
    .split("\n")
    .map((l) => l.replace(/\r$/, "")) // 윈도우 CRLF
    .filter((l) => l.trim() !== "")
    .map((l) => l.slice(3));
};

/** git rev-parse HEAD → short SHA. */
const headSha = async (cwd: string): Promise<string> => {
  const { stdout } = await run("git", ["rev-parse", "--short", "HEAD"], cwd);
  return stdout.trim();
};

/** prev..HEAD 변경 파일 목록 (npm install 필요 판정 + 파일수 요약). */
const changedFilesBetween = async (
  prev: string,
  cwd: string,
): Promise<string[]> => {
  const { stdout } = await run(
    "git",
    ["diff", "--name-only", `${prev}`, "HEAD"],
    cwd,
  );
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
};

/** built 런타임 모드 여부 — 명시 env 만 진실(daemon.ts runtimeMode 와 동일 판정).
 *  Amendment 2026-07-14: **기본 built**(뒤집힘). 정확히 "source" 일 때만 skip(재빌드 없음),
 *  나머지(미설정·오타 포함)는 built = pull 후 재빌드+dist 원자 교체.
 *  ★유닛에 새겨진 TIGUCLAW_RUNTIME(install 시 mode-persistence)을 데몬 process.env 로 읽어
 *   판정하므로, source 로 설치된 dev 데몬은 여기서 skip 되고 built 설치는 재빌드된다. */
const isBuiltRuntime = (): boolean =>
  process.env.TIGUCLAW_RUNTIME?.trim() !== "source";

/**
 * ★built 모드 재빌드 + 원자 dist 교체 (ADR 2026-07-14 D3).
 *
 * built 인스턴스는 `dist/` 산출물로 돌기 때문에 `git pull` 만으론 새 코드가 반영되지
 * 않는다(stale). 새 버전을 돌리려면 on-instance 재빌드가 필수다(D6 — built 인스턴스는
 * 정의상 툴체인 보유).
 *
 * ★원자성 불변식: 도는 데몬의 `dist/` 는 교체 성공 직전까지 무손상. 반쯤 빌드된 dist 로
 * 절대 재시작하지 않는다. 그래서 **스테이징 디렉터리에 완전 빌드 → 진입점 검증 → dist 를
 * 원자 rename 으로 교체**한다. 빌드 도중 크래시가 나도 옛 산출물은 그대로 살아있다.
 *
 * 성공 판정 = 스테이징에 **실행 진입점(src/index.js)** 이 emit 되었는가.
 *  tsconfig.build.json 은 noEmitOnError=false 라 잔여 *타입* 에러가 있어도 .js 는 나온다
 *  (typecheck 를 조언으로 강등한 결정 계승 — 타입에러로 정당 업데이트를 막지 않음).
 *  진짜 실패 = "실행 가능한 산출물 생산 불가"(진입점 미emit / tsc 실행 불가 / 자산 복사
 *  실패 / 플러그인 미러 실패). 이건 npm install 실패와 동류의 정당한 블로킹 신호.
 *
 * throw 0 — 결과 객체 반환(호출부가 실패 시 롤백 + no-restart 결정).
 */
const rebuildBuiltDist = async (
  cwd: string,
): Promise<{ ok: true } | { ok: false; error: string; previousBuildLost?: true }> => {
  const stamp = `${process.pid}-${Date.now()}`;
  const staging = path.join(cwd, `.dist-staging-${stamp}`);
  const distDir = path.join(cwd, "dist");
  const backup = path.join(cwd, `.dist-old-${stamp}`);
  const rmrf = async (p: string): Promise<void> => {
    try {
      await fs.rm(p, { recursive: true, force: true });
    } catch {
      /* best-effort 정리 — 실패해도 치명 아님 */
    }
  };

  try {
    // 1) tsc → staging. noEmitOnError=false 라 타입에러여도 .js emit → exit code 로 막지
    //    않고(조언), 진입점 emit 여부로 판정. tsc 는 built 인스턴스 필수 툴체인(D6).
    const tscBin = path.join(cwd, "node_modules", "typescript", "bin", "tsc");
    // tsc 출력을 캡처해 진입점 미생성 시 **실제 원인**을 사용자에게 전달(외부 설치본 /update 가
    // "진입점 미생성"만 뜨고 이유가 안 보이던 문제 — 이유는 데몬 로그에만 남았다).
    let tscOutput = "";
    try {
      const r = await run(
        "node",
        [tscBin, "-p", "tsconfig.build.json", "--outDir", staging],
        cwd,
      );
      tscOutput = `${r.stdout}\n${r.stderr}`.trim();
    } catch (e) {
      tscOutput = redactSecrets(e instanceof Error ? e.message : String(e));
      console.warn(
        `self-update: built 재빌드 tsc 비정상 종료(진입점 emit 로 최종 판정) — ${tscOutput}`,
      );
    }

    // 2) 진입점 emit 검증 — 없으면 "실행 가능한 산출물 생산 불가" = 실패. tsc 마지막 출력을
    //    실어 원인 노출(무출력이면 node_modules/tsc 손상 의심 → CLI `tiguclaw update`(npm ci 선행) 유도).
    const entryJs = path.join(staging, "src", "index.js");
    if (!existsSync(entryJs)) {
      await rmrf(staging);
      const tail = redactSecrets(tscOutput)
        .split("\n")
        .filter((l) => l.trim() !== "")
        .slice(-6)
        .join("\n")
        .slice(-600);
      return {
        ok: false,
        error: tail
          ? translate("srv.update.err.entryNotBuiltTail", { tail })
          : translate("srv.update.err.entryNotBuilt"),
      };
    }

    // 3) 비-.ts 자산(SYSTEM.md·skills·agents·플러그인 package.json) 복사 → staging.
    const copyBin = path.join(cwd, "bin", "copy-dist-assets.mjs");
    try {
      await run("node", [copyBin, staging], cwd);
    } catch (e) {
      await rmrf(staging);
      return {
        ok: false,
        error: translate("srv.update.err.copyAssets", { error: e instanceof Error ? e.message : String(e) }),
      };
    }

    // 4) 플러그인 미러 검증 — dist/plugins 부재면 부팅 시 플러그인 0개(맥락 §2 블로커).
    if (!existsSync(path.join(staging, "plugins"))) {
      await rmrf(staging);
      return { ok: false, error: translate("srv.update.err.pluginsMissing") };
    }

    // 5) ★원자 교체 — dist→backup, staging→dist. 둘 다 cwd 하위(동일 파일시스템)라
    //    rename 원자. 이 순간 이후로만 새 코드가 재시작 대상이 된다.
    let distMovedOut = false;
    try {
      if (existsSync(distDir)) {
        await fs.rename(distDir, backup);
        distMovedOut = true;
      }
      await fs.rename(staging, distDir);
    } catch (e) {
      // 교체 중 실패 — 옛 dist 복원 시도 후 스테이징 폐기(도는 데몬 무손상 유지).
      //  ★복원도 실패하면 실행 자리에 이전 빌드가 없다 — «옛 빌드 유지» 가 아니므로 호출부에 알린다(백업은 `backup` 에 남는다).
      //  자리에 다른 dist 가 생겼으면(그 사이 다른 빌드) 덮지 않는다 — 그것도 이전 빌드가 돌아온 게 아니다.
      let previousBuildLost = false;
      if (distMovedOut) {
        if (existsSync(distDir)) {
          previousBuildLost = true;
          console.error(`self-update: 실행 자리(dist)에 다른 빌드가 생겨 이전 dist 를 되돌리지 않았습니다. 백업: ${backup}`);
        } else {
          try {
            await fs.rename(backup, distDir);
          } catch (re) {
            previousBuildLost = true;
            console.error(
              `self-update: 이전 dist 복원 실패 — 실행 자리(dist)에 빌드가 없습니다. 백업: ${backup} (${re instanceof Error ? re.message : String(re)})`,
            );
          }
        }
      }
      await rmrf(staging);
      return {
        ok: false,
        error: translate("srv.update.err.swap", { error: e instanceof Error ? e.message : String(e) }),
        ...(previousBuildLost ? { previousBuildLost: true as const } : {}),
      };
    }

    // 6) 옛 dist 백업 정리(best-effort — 실패해도 새 dist 는 이미 자리).
    await rmrf(backup);
    return { ok: true };
  } catch (e) {
    await rmrf(staging);
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
};

/**
 * ripgrep 확보 — **업데이트 경로 공용** (2026-08-09).
 *
 * 두 자리에서 부른다: ①재빌드 뒤(정상 업데이트) ②변경 0 조기 반환 직전. ②가 필요한 이유는
 * self-update 변경이 **다음 업데이트부터** 듣기 때문이다(수행 주체가 돌고 있던 옛 코드다) —
 * 그 다음 호출엔 pull 할 게 없어 조기 반환으로 가고, 그러면 영영 못 받는다. 실측(윈도우):
 * 6c 를 넣고 `/update` 를 돌렸더니 코드는 갱신됐는데 rg 는 안 받아졌다.
 *
 * ★실패도 지연도 업데이트를 막지 않는다 — 예외는 catch, 시간은 상한으로.
 */
const ensureRipgrepBestEffort = async (): Promise<void> => {
  try {
    const rg = await Promise.race([
      ensureRipgrep(getPaths().home),
      new Promise<{ ok: false; detail: string; installed: false; path: null }>((resolve) =>
        setTimeout(
          () => resolve({ ok: false, detail: "45초 내 미완료 — 계속합니다", installed: false, path: null }),
          45_000,
        ).unref(),
      ),
    ]);
    console.log(
      rg.ok
        ? `self-update: ripgrep ${rg.installed ? "설치함" : "확인"} — ${rg.detail}`
        : `self-update: ★ripgrep 확보 실패 — ${rg.detail} (Grep/Glob 이 실패합니다)`,
    );
  } catch (e) {
    console.warn(
      `self-update: ripgrep 확보 중 예외 — 계속합니다: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
};


// ── Windows 실행권·인계 (2026-11-27 §15) ────────────────────────────────────────
// ★한 홈에 업데이트 실행은 하나 — 실행 파이프(OS 보장: 두 번째 `listen` 은 EADDRINUSE, 주인이 죽으면 즉시 회수)를 쥔 프로세스만 설치를 바꾼다.
//  이 데몬은 위임 전 단계(pull 등) 동안 쥐고, 인계 파이프를 먼저 연 뒤 놓고 자식을 `update-delegated` 로 띄운다. 자식이 쥐고 보고하면 `ok` 로 받는다 —
//  `ok` 를 보냈으면 응답은 이 데몬이, `ok` 없이 끊겼으면 자식이 진다(그때 자식은 실행하지 않고 `not-started` 기록을 남긴다). 판정은 `bin/daemon.mjs` `runUpdateCommand` 와 짝.
// ★거절(`refused`)엔 `ok` 를 쓰지 않는다 (2026-11-27 §16). `ok` 가 자식에게 닿았는지는 어느 쪽도 확정하지 못해(로컬 송신 완료 ≠ 수신) 둘 다 살아 있어도
//  거절 통지가 0 이 되는 순서가 있었다. 자식은 보고 **전에** `not-started` 기록을 남기고 그 이름(`record`)을 싣는다 — 이 데몬은 그 기록을 **선점했을 때만**
//  직접 거절을 알리고(rename 한 번 — 결과를 이 프로세스가 안다), 못 했으면 기록이 다음 부팅에 그 요청 좌표로 나간다.
//  record: 이름 = 놓였거나 놓였을 수 있는 곳 · null = 쓸기 대상에 기록이 없음이 확실 · undefined = 필드 없음(모르는 보고 — 단정하지 않는다).
type HandoffReport = { result: "acquired" } | { result: "refused"; reason: string; record: string | null | undefined };
/** 자식이 남긴 거절 기록을 가져간다 — true = 선점해 지웠다(이 데몬이 거절을 알린다) · false = 못 가져갔다(형식 밖·없음·오류 — 놓였으면 다음 부팅이 보낸다).
 *  선점 이름은 요청마다 고유하고 쓸기 제외(`.claim-`)다 — 남은 선점본을 대체하지 않고, 지우지 못해도 다시 나가지 않는다. */
const takeRefusalRecord = (home: string, name: string): boolean => {
  if (!/^\.update-failed\.unsent-[0-9A-Za-z-]+$/.test(name)) return false;
  const claim = path.join(home, `${UPDATE_FAILED_MARKER}.claim-${process.pid}-${Date.now()}-r-${randomUUID().slice(0, 8)}`);
  try {
    renameSync(path.join(home, name), claim);
  } catch {
    return false;
  }
  // 지우기는 부팅 소비와 같은 규칙(`src/index.ts` `deliverUpdateFailure`) — 파일 · 디렉터리 기록이면 `record.json` 뒤 빈 디렉터리만.
  try {
    if (lstatSync(claim).isDirectory()) {
      unlinkSync(path.join(claim, "record.json"));
      rmdirSync(claim);
    } else unlinkSync(claim);
  } catch (e) {
    console.error(`self-update: 가져간 거절 기록을 지우지 못했습니다(${claim} 에 남음, 다시 보내지 않음): ${e instanceof Error ? e.message : String(e)}`);
  }
  return true;
};
const listenPipe = (netApi: Pick<typeof net, "createServer">, name: string, onConn?: (sock: net.Socket) => void): Promise<net.Server> =>
  new Promise((resolve, reject) => {
    const server = netApi.createServer((sock) => {
      sock.on("error", () => undefined);
      if (onConn !== undefined) onConn(sock);
      else sock.end();
    });
    server.once("error", reject);
    server.listen(name, () => resolve(server));
  });
/** 인계 파이프 — 자기 토큰의 첫 보고 하나만 받는다(빈 연결·다른 토큰·두 번째 보고는 그 연결만 `ok` 없이 닫는다). */
const openHandoff = async (netApi: Pick<typeof net, "createServer">, name: string, token: string) => {
  const sockets = new Set<net.Socket>();
  let accepted: { report: HandoffReport; sock: net.Socket } | null = null;
  let acked = false;
  /** `ok` 가 로컬에서 끝까지 나갔다 — 닫을 때 그 연결만 남긴다(나가지 못했으면 끊어 자식이 «끊김» 으로 보게). */
  let ackedOk = false;
  let closed = false;
  const waiters: Array<(a: typeof accepted) => void> = [];
  const server = await listenPipe(netApi, name, (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let buf = "";
    sock.on("data", (d) => {
      buf += String(d);
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      type Wire = { token?: unknown; result?: unknown; reason?: unknown; record?: unknown };
      let msg: Wire | null = null;
      try {
        msg = JSON.parse(buf.slice(0, nl)) as Wire;
      } catch {
        /* 깨진 보고 — 아래에서 닫는다 */
      }
      const ok = msg !== null && msg.token === token && accepted === null && !closed && (msg.result === "acquired" || msg.result === "refused");
      if (!ok) {
        sock.destroy();
        return;
      }
      accepted = {
        report: msg!.result === "acquired"
          ? { result: "acquired" }
          : { result: "refused", reason: typeof msg!.reason === "string" ? msg!.reason : "unknown", record: msg!.record === null ? null : typeof msg!.record === "string" ? msg!.record : undefined },
        sock,
      };
      for (const w of waiters.splice(0)) w(accepted);
    });
  });
  return {
    /** 기한까지 자기 토큰의 보고를 기다린다 — null = 기한. */
    wait: (ms: number): Promise<{ report: HandoffReport; ack: () => Promise<boolean> } | null> =>
      new Promise((resolve) => {
        // `ack` 는 `ok` 의 **로컬 송신 결과**를 돌려준다(I1 #1) — 쓰기가 끝나기 전에 연결이 끊기거나 오류면 false(그때 책임은 자식에게 간다).
        const ack = (sock: net.Socket) => (): Promise<boolean> =>
          new Promise((res) => {
            if (closed || acked) return res(false);
            acked = true;
            let done = false;
            const finish = (v: boolean) => { if (!done) { done = true; if (v) ackedOk = true; res(v); } };
            sock.once("error", () => finish(false));
            sock.once("close", () => finish(false));
            // 종료 콜백이 오류를 받는 순서(오류 콜백 → error)도 실패다 — 오류 없는 로컬 완료만 성공(I2 #1).
            sock.end("ok\n", (err?: Error | null) => finish(err === undefined || err === null));
          });
        const give = (a: typeof accepted) => resolve(a === null ? null : { report: a.report, ack: ack(a.sock) });
        if (accepted !== null) return give(accepted);
        const t = setTimeout(() => {
          const i = waiters.indexOf(give);
          if (i >= 0) waiters.splice(i, 1);
          resolve(null);
        }, ms);
        waiters.push((a) => {
          clearTimeout(t);
          give(a);
        });
      }),
    /** 닫는다 — `ok` 송신이 로컬에서 끝난 연결만 남기고 나머지는 끊는다. 송신을 **시작하지 않은** 연결은 `ok` 없이 끊겨 자식이 책임을 진다 ·
     *  시작했지만 완료를 못 본 연결은 자식이 `ok` 를 읽었을 수도 있다(결과 불명 — §15-7 ②, I5). */
    close: (): void => {
      closed = true;
      server.close();
      for (const sock of sockets) if (!(ackedOk && accepted?.sock === sock)) sock.destroy();
    },
  };
};

/**
 * 단일 결정론 자가 업데이트 루틴 — architect §2 9단계.
 *
 * 어떤 단계도 throw 로 데몬을 죽이지 않는다(견고성 불변식). 모든 외부 호출은 execFile.
 * 재시작은 설치·빌드가 성공했을 때만, 답 전송 시간 확보를 위해 restartDelayMs 지연 후.
 */
export const runSelfUpdate = async (
  deps: SelfUpdateDeps,
): Promise<SelfUpdateResult> => {
  // ── 단계 1: 동시 가드 ──────────────────────────────────────────────────────
  if (updating) {
    return { status: "busy" };
  }
  // ★부팅 결과 처리 중 · 결과 기록이 남은 슬롯이면 아무것도 바꾸기 전에 거절한다 (2026-11-27 §15 G1 (2)(4)).
  //  고정 슬롯의 기록은 그 시도의 것이다 — 이 데몬의 부팅 소비는 이미 지나 그 기록은 다음 부팅까지 안 나간다. 새 실행을 들이면 그 슬롯을 두 시도가 나눈다.
  if (bootUpdateResultsPending()) return { status: "busy", reason: "results" };
  const isWinHost = (deps.platform ?? process.platform) === "win32";
  const netApi = deps.net ?? net;
  const pipes = deps.pipeNames ?? { run: updateRunPipeName(getPaths().home), handoff: updateHandoffPipeName(getPaths().home) };
  // ★Windows: 실행 파이프를 쥐고 인계 파이프를 먼저 연다(§15 G1 (3)) — 다른 CLI 가 돌고 있으면 EADDRINUSE. 이 뒤의 판정·변경은 모두 쥔 채 한다.
  let runLock: net.Server | null = null;
  let handoff: Awaited<ReturnType<typeof openHandoff>> | null = null;
  const handoffToken = randomUUID();
  if (isWinHost) {
    try {
      runLock = await listenPipe(netApi, pipes.run);
    } catch (e) {
      return { status: "busy", reason: (e as NodeJS.ErrnoException).code === "EADDRINUSE" ? "running" : "lock" };
    }
    try {
      handoff = await openHandoff(netApi, pipes.handoff, handoffToken);
    } catch {
      runLock.close();
      return { status: "busy", reason: "lock" };
    }
  }
  const releasePipes = (): void => {
    handoff?.close();
    handoff = null;
    runLock?.close();
    runLock = null;
  };
  // 고정 슬롯 판정은 실행 파이프를 쥔 뒤(Windows) — 판정 뒤 다른 생산자가 끼지 못한다.
  if (updateSlotState(getPaths().home) !== "empty") {
    releasePipes();
    return { status: "busy", reason: "slot" };
  }
  updating = true;

  // ★sourceRoot() (not appRoot()) — 재빌드는 소스 툴체인(node_modules·tsconfig.build.json·
  // bin·.git) 위치가 필요하다. built 런타임은 appRoot()=dist 라 거기엔 그게 없어 전체 실패했다
  // (Windows /update MODULE_NOT_FOUND). sourceRoot 는 built 서도 repo root 로 해소된다.
  const cwd = deps.cwd ?? sourceRoot();
  const restartDelayMs = deps.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS;
  let triggeredRestart = false;

  try {
    // ── 단계 2: 현재 커밋 capture (롤백 앵커) ─────────────────────────────────
    let prevSha: string;
    try {
      prevSha = await headSha(cwd);
    } catch (e) {
      return {
        status: "failed",
        error: redactSecrets(e instanceof Error ? e.message : String(e)),
      };
    }
    // 사용자에게 알리는 «무엇에서» — 대개 pull 전 HEAD, 빌드가 뒤처졌으면 돌고 있는 빌드(아래 단계 4). 롤백·위임 앵커는 언제나 prevSha.
    let reportFrom = prevSha;

    // ── 단계 3: git pull --ff-only (현재 브랜치 origin — install/dev 자동, 분기 0) ──
    // 선처리: package-lock.json 로컬 드리프트 폐기. 이 파일은 npm install 이 재생성하는
    // *생성물*이라 플랫폼·npm 버전차로 로컬이 쉽게 더러워지고("local changes to
    // package-lock.json would be overwritten by merge"), 그게 ff-only pull 을 막아 자가
    // 업데이트가 영영 깨진다(Windows 실사고 `e7e8716a`). 생성물 한 파일만 origin 기준으로 되돌린다 —
    // pull 후 (단계 5)npm install 이 필요시 다시 만든다. best-effort: 없거나 이미 clean 이면 무시.
    // ★2026-10-05 에 한 번 «lock 도 사용자 편집일 수 있다» 며 지웠다가 되살렸다 — 위 단계 5 의 우리 `npm install` 이
    //  다시 쓴 lock 을 사용자 편집으로 읽어 다음 업데이트부터 **영구히** 거절했다(적대 검토).
    try {
      await run("git", ["checkout", "--", "package-lock.json"], cwd);
    } catch {
      /* 파일 없음·이미 clean·git 미지원 — 아래 판정이 본다 */
    }
    // 다른 추적 파일의 미커밋 변경은 보존하고 거절한다(암묵 파괴 0). ★무엇이 막는지 이름을 댄다 — 이름이 없으면
    //  사용자는 무엇을 정리해야 할지 모른다.
    let dirty: string[];
    try {
      dirty = await listDestructiveUncommitted(cwd);
    } catch (e) {
      // 상태 확인 실패는 «깨끗함» 이 아니다 — 멈추고 사유를 돌려준다(이 함수는 던지지 않는다).
      return {
        status: "failed",
        from: reportFrom,
        error: redactSecrets(translate("srv.update.err.dirtyCheck", { error: e instanceof Error ? e.message : String(e) })),
      };
    }
    if (dirty.length > 0) {
      const first = dirty.slice(0, 3).join(", ");
      const named = dirty.length > 3 ? translate("srv.update.err.filesAndMore", { files: first, count: dirty.length - 3 }) : first;
      return {
        status: "failed",
        from: reportFrom,
        error: translate("srv.update.err.dirty", { files: named }),
      };
    }
    try {
      await run("git", ["pull", "--ff-only"], cwd);
    } catch (e) {
      // ff-only 실패(로컬 미커밋 변경·충돌·detached 등) → 정직 반환. 작업트리는 pull
      // 이 보존(부분 적용 0). 자동 stash/merge 는 파괴적·암묵이라 하지 않음(§1·O1).
      return {
        status: "failed",
        from: reportFrom,
        error: redactSecrets(e instanceof Error ? e.message : String(e)),
      };
    }

    // ── 단계 4: 변경 0 판정 (HEAD 동일) → 재시작 X 즉시 반환 ───────────────────
    let newSha: string;
    try {
      newSha = await headSha(cwd);
    } catch (e) {
      // pull 은 이미 성공했다 — 코드가 바뀌었는지 모르는 채 되돌리지 않았다(«손대기 전» 이 아니다).
      return {
        status: "failed",
        from: reportFrom,
        rollback: "not-attempted",
        error: redactSecrets(e instanceof Error ? e.message : String(e)),
      };
    }
    // ★«받을 커밋 없음» ≠ «최신» (2026-10-30). built 는 dist 로 돈다 — HEAD 가 그대로여도 **돌고 있는 빌드**나 **디스크 dist**
    //  가 다른 커밋이면(빌드 없이 checkout·pull · 빌드만 하고 재시작 안 함 · 빌드 실패) 여기서 끝내는 순간 `/update` 로는 영영 못
    //  맞춘다(`/restart` 도 옛 dist 를 다시 싣는다). 실측: 소스 0.79.0 · `/health` 0.78.0 인데 «이미 최신». 그때는 아래 정상 경로
    //  (설치·재빌드·재시작, Windows 는 위임)로 보낸다. 기록이 없으면 모르는 것이라 «뒤처짐» 쪽이다.
    //  설계: docs/decisions/2026-10-30-update-uptodate-running-build.md
    const running = deps.runningBuild !== undefined ? deps.runningBuild : BOOT_RUNNING_BUILD;
    let staleBuild = false;
    if (newSha === prevSha && isBuiltRuntime() && running !== undefined) {
      let head: string;
      try {
        head = (await run("git", ["rev-parse", "HEAD"], cwd)).stdout.trim().toLowerCase();
      } catch (e) {
        return {
          status: "failed",
          from: reportFrom,
          error: redactSecrets(e instanceof Error ? e.message : String(e)),
        };
      }
      const onDisk = readBuildCommit(path.join(cwd, "dist"));
      staleBuild = running !== head || onDisk !== head;
      if (staleBuild) {
        console.log(
          `self-update: 받을 커밋은 없지만 빌드가 HEAD(${head.slice(0, 8)})와 다릅니다 — ` +
            `실행 중 ${running?.slice(0, 8) ?? "기록 없음"} · 디스크 ${onDisk?.slice(0, 8) ?? "기록 없음"} → 의존성·빌드를 다시 맞춥니다.`,
        );
        if (running !== null) reportFrom = running.slice(0, newSha.length);
      }
    }
    // ★감독자가 **측정되지 않으면** 이 갈래는 손대지 않는다 (2026-10-30 R2). 종전 이 입력은 «최신» 으로 살아 있었다 — 여기서
    //  재빌드 뒤 종료하면 감독자 없이 띄운 설치(LaunchAgent 없는 맥 등)는 **살아 있던 프로세스가 사라진다.** 일반 재시작·HEAD 가
    //  움직인 업데이트는 그대로(종전 계약). Windows 는 아래 CLI 위임이 정지·기동을 맡는다.
    if (staleBuild && process.platform !== "win32") {
      const kept =
        deps.keepAlive !== undefined
          ? deps.keepAlive
          : keepAliveServiceOwnsProcess({ platform: process.platform, pid: process.pid });
      if (!kept) {
        console.error(
          "self-update: 빌드를 맞추려면 재시작해야 하는데 이 프로세스를 다시 띄울 서비스(KeepAlive)를 확인하지 못했습니다 — " +
            "의존성 설치·재빌드·재시작을 하지 않고 지금 빌드로 계속 돕니다.",
        );
        await ensureRipgrepBestEffort();
        return { status: "failed", from: reportFrom, to: prevSha, error: translate("srv.update.err.staleNoSupervisor") };
      }
    }
    if (newSha === prevSha && !staleBuild) {
      // ★코드가 최신이어도 **환경은 아닐 수 있다** (2026-08-09 윈도우 실측). 여기서 조기
      //  반환하면 이미 최신인 인스턴스는 ripgrep 을 영영 못 받는다 — 그리고 그게 정확히
      //  "검색이 죽은 채 오래 살던" 기계들이다. self-update 변경은 원래 **다음 업데이트부터**
      //  듣는데(수행 주체가 돌고 있던 옛 코드다), 그 뒤엔 pull 할 게 없어 여기로 온다.
      //  best-effort + 짧은 상한 — 업데이트 응답을 잡아두지 않는다.
      await ensureRipgrepBestEffort();
      return { status: "up-to-date", from: reportFrom, to: prevSha };
    }

    // 바뀐 파일 목록 — 요약 + npm install 필요 판정. 실패해도 치명 아님(빈 목록 폴백).
    //  빌드가 뒤처진 경우엔 돌고 있는 빌드 기준으로 센다(알림용).
    let changed: string[] = [];
    try {
      changed = await changedFilesBetween(staleBuild && typeof running === "string" ? running : prevSha, cwd);
    } catch {
      changed = [];
    }
    // ★빌드가 뒤처졌으면 **언제나** 설치한다 — `node_modules` 는 실행 빌드·디스크 빌드와 따로 움직여(빌드 없이 checkout,
    //  설치 없이 빌드) 어느 기록으로도 단정할 수 없다. HEAD 의 lock 이 이미 맞으면 npm 이 그대로 둔다.
    //  아래 정상 설치 블록과 rollback() 재설치가 이 한 값을 같이 본다.
    const depsChanged = staleBuild || changed.some(
      (f) =>
        f === "package.json" ||
        f === "package-lock.json" ||
        f.endsWith("/package.json") ||
        f.endsWith("/package-lock.json"),
    );

    // ── 위임 (Windows+built 만): in-process dist 교체가 EBUSY(실행 데몬이 dist 잠금)로
    //    실패한다 — Windows 는 사용 중 디렉터리 rename 불가 + in-daemon 은 자기 프로세스라
    //    stop-first 불가. 그래서 데몬 env 를 물려받은 detached CLI `bin/daemon.mjs update`
    //    (stop-first)로 위임한다. CLI 는 별 프로세스라 데몬을 stop 하고(잠금 해제) dist 를
    //    in-place 덮어쓰기·재시작한다(rename 없음 = EBUSY 없음).
    //    ★고아화(`cmd /c start /b`): CLI 가 데몬의 자식으로 남으면 stop 의 taskkill /F /T 가
    //    동반살해 → cmd 중간프로세스로 재부모화해 데몬 프로세스트리 밖으로.
    //    unix 는 위임 안 함(mac in-process 검증됨 · linux systemd cgroup 이 detached 도 kill).
    //    완료 통지: CLI 가 build 성공 후 마커 write(notify 좌표는 아래 env 2키). 계약 §2·§4·§5.
    if (isWinHost && (deps.builtRuntime ?? isBuiltRuntime())) {
      try {
        // ★**pull 이전 SHA 를 넘긴다** (2026-08-22). 여기까지 오는 동안 이미
        //  `git pull` 을 했으므로(단계 3), CLI 가 스스로 읽는 HEAD 는 *갱신된* SHA 다.
        //  그걸 롤백 앵커로 쓰면 `git reset --hard <새 SHA>` = 아무것도 안 되돌린다 —
        //  빌드가 깨졌을 때 되돌아갈 곳이 사라진다. 롤백은 그때만 쓰이므로 이 결함은
        //  **조용했다**(실측 로그가 `X → X · 코드 변경 없음` 인데 HEAD 는 옮겨져 있었다).
        // 완료 로그·마커의 «무엇에서»(reportFrom) — 빌드가 뒤처졌으면 돌고 있던 빌드(위 즉시 응답과 같은 값). **표시 전용**, 앵커는 prevSha 다.
        const d = delegatedUpdateSpawnArgs(deps, prevSha, reportFrom, process.env, handoffToken);
        // 인계 파이프는 이미 열려 있다 — 이제 실행 파이프를 놓고 자식을 띄운다(현 판 터미널은 인계 파이프를 보고 물러난다).
        runLock?.close();
        runLock = null;
        const child = (deps.spawnChild ?? spawn)(d.command, d.args, d.options);
        child.unref();
        // ★띄우기 실패가 `error` 이벤트로 늦게 와도(다음 턴) 데몬을 죽이지 않고 인계 판정으로 모은다(I1 #3) — 안 그러면 처리되지 않은 오류로 종료한다.
        let spawnFailed: Error | null = null;
        const spawnError = new Promise<"spawn-error">((res) => {
          child.once?.("error", (e: Error) => {
            spawnFailed = e;
            res("spawn-error");
          });
        });
        // 기한은 하나 — 자식을 띄운 때부터, **단조 시계**로(I3 #1: 벽시계는 시각 조정에 따라 기한을 늘리거나 기한 안의 보고를 버렸다).
        //  보고 대기와 `ok` 송신이 같은 마감을 나눠 쓴다(I2 #2).
        const handoffDeadline = performance.now() + (deps.handoffWaitMs ?? 20000);
        const left = () => handoffDeadline - performance.now();
        const waited = handoff !== null ? await Promise.race([handoff.wait(Math.max(0, left())), spawnError]) : null;
        if (waited === "spawn-error") {
          releasePipes();
          return {
            status: "failed",
            from: reportFrom,
            rollback: "not-attempted", // pull 뒤 — 받은 코드를 되돌리지 않았다
            error: redactSecrets(translate("srv.update.err.handoff", { error: (spawnFailed as Error | null)?.message ?? "spawn error" })),
          };
        }
        const got = waited;
        // 거절 — `ok` 를 쓰지 않고(연결은 닫는다) 자식이 먼저 남긴 기록을 선점해 응답 책임을 정한다(§16): 선점했거나 기록이 없음이 확실하면(`null`)
        //  이 데몬이 즉시 응답으로 알리고, 못 했으면(없음·형식 밖·오류·필드 없음) 단정하지 않는다 — 놓인 기록이 다음 부팅에 그 요청 좌표로 나간다.
        //  즉시 응답의 채널 송달은 다른 즉시 응답(busy·최신·미커밋)과 같은 성질이다(§15-7 ①).
        //  보고가 **마감 안에 관측됐을 때만** 판정한다 — 루프가 밀려 마감 뒤에 처리된 보고는 그 기록에 손대지 않는다(놓인 기록은 다음 부팅이 보낸다 — §16 I1 #1).
        if (got !== null && got.report.result === "refused") {
          releasePipes();
          const rec = got.report.record;
          if (left() >= 0 && (rec === null || (rec !== undefined && takeRefusalRecord(getPaths().home, rec)))) return { status: "busy", reason: "child", from: reportFrom, error: got.report.reason };
          return { status: "unconfirmed", from: reportFrom, to: newSha, changedFiles: changed.length };
        }
        // `ok` 송신(acquired) — 마감이 남았을 때만 **시작**하고(안 남았으면 보내지 않는다: 연결은 `ok` 없이 끊겨 자식이 실행 0·`not-started` 를 진다),
        //  시작했으면 남은 시간까지만 기다리고 그 완료도 **마감 안에 관측돼야** 인정한다(I3 #1). 그 밖(보고 없음·송신 실패·송신 결과 불명)은
        //  자식이 돌았는지 이 데몬이 단정할 수 없으니 단정하지 않는 상태로 답한다(I1 #1) — 결과는 자식의 실행 결과나 `not-started` 기록이 잇는다.
        let acked = false;
        if (got !== null && left() > 0) {
          const sent = await Promise.race([got.ack(), new Promise<boolean>((res) => setTimeout(() => res(false), Math.max(0, left())).unref())]);
          acked = sent && left() >= 0;
        }
        if (got === null || !acked) {
          releasePipes();
          return { status: "unconfirmed", from: reportFrom, to: newSha, changedFiles: changed.length };
        }
        releasePipes();
        return {
          status: "updating",
          from: reportFrom,
          to: newSha,
          changedFiles: changed.length,
        };
      } catch (e) {
        return {
          status: "failed",
          from: reportFrom,
          rollback: "not-attempted", // pull 뒤 — 받은 코드를 되돌리지 않았다
          error: redactSecrets(
            translate("srv.update.err.handoff", { error: e instanceof Error ? e.message : String(e) }),
          ),
        };
      }
    }

    // 네이티브 모듈을 실제로 열어 본다 — 설치 직후와 되돌리기 재설치 뒤가 같은 확인을 쓴다.
    const checkNative = () => run(process.execPath, [path.join(cwd, "bin", "check-native.cjs")], cwd, { shell: false });

    // 롤백 헬퍼 — reset --keep <prev> + (deps 바뀌었으면) npm install 재실행.
    // 현재 도는 데몬은 손대지 않는다(재시작 X). 롤백 자체 실패도 throw 0 — 어디까지 됐는지를 돌려준다(`SelfUpdateRollback`).
    const rollback = async (): Promise<SelfUpdateRollback> => {
      try {
        // ★미커밋 작업물을 지우지 않는다 (2026-07-31 검토, 재현됨).
        //  `git pull --ff-only`(위)는 **업데이트가 건드리지 않은 파일의 dirty 상태와
        //  공존한다** — 그래서 pull 이 성공한 뒤 게이트가 실패하면, 여기 `reset --hard` 가
        //  사용자의 미커밋 편집을 **비가역으로** 지웠다. `/update` 한 번에 작업이 증발한다.
        //  재현: tracked 파일 수정 → 다른 파일만 바뀐 커밋 pull(성공) → reset → 수정분 소실.
        //
        //  더티면 reset 대신 **되돌리지 않고 정직 보고**한다. 코드는 새 커밋 상태로 남지만
        //  그건 되돌릴 수 있고(사용자가 직접 reset), 지워진 작업은 못 되돌린다.
        //  선택 기준은 "확신" 이 아니라 **어느 쪽이 비가역인가** 다.
        // 생성물(lock) 은 먼저 원래대로 — 위 단계 5 의 `npm install` 이 다시 썼을 수 있고, 그대로면 아래 판정이
        //  사용자 편집으로 읽어 롤백을 건너뛴다(단계 3 과 같은 근거).
        await run("git", ["checkout", "--", "package-lock.json"], cwd).catch(() => undefined);
        const lines = await listDestructiveUncommitted(cwd);
        if (lines.length > 0) {
          const files = lines.slice(0, 8).join(", ");
          console.error(
            `self-update: ★롤백 생략 — 추적 중인 파일에 미커밋 변경이 있습니다(${lines.length}개: ${files}). ` +
              `\`git reset --hard\` 는 그걸 지웁니다. 코드는 ${prevSha.slice(0, 8)} 이 아니라 ` +
              `업데이트된 상태로 남아 있으니, 직접 확인 후 필요하면 되돌리세요.`,
          );
          return "skipped";
        }
        await run("git", ["reset", "--keep", prevSha], cwd);
        if (depsChanged) {
          // deps 도 prev 상태로 되돌림 — 게이트 실패가 새 deps 였을 수도. ★실패하면 «되돌림» 이 아니다 — 코드만 이전 판이고
          //  node_modules 는 새 판·반쯤 깔린 상태일 수 있어 다음 시작이 죽을 수 있다(2026-12-13: 종전엔 로그만 남기고 성공으로 보고).
          const depsRestored = await run("npm", ["install", "--no-audit", "--no-fund", "--include=dev", "--ignore-scripts=false"], cwd, {
            shell: isWindows,
          }).then(
            () => true,
            (e) => {
              console.error(
                `self-update: 롤백 중 npm install 실패(작업트리는 reset 됨): ${
                  e instanceof Error ? e.message : String(e)
                }`,
              );
              return false;
            },
          );
          if (!depsRestored) return "deps-failed";
          // 설치 성공 ≠ 사용 가능 — 정상 설치 블록과 같은 확인(네이티브 모듈을 실제로 연다). 열리지 않으면 복원이 아니다.
          const loads = await checkNative().then(
            () => true,
            (e) => {
              console.error(`self-update: 롤백 뒤 네이티브 모듈 확인 실패: ${e instanceof Error ? e.message : String(e)}`);
              return false;
            },
          );
          if (!loads) return "deps-failed";
        }
        return "restored";
      } catch (e) {
        console.error(
          `self-update: 롤백(reset --hard ${prevSha}) 실패: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
        return "code-failed";
      }
    };

    // ── 단계 5: npm install (조건부) ──────────────────────────────────────────
    let ranNpmInstall = false;
    if (depsChanged) {
      try {
        // ★`--ignore-scripts=false` 명시 (2026-08-20 적대 검토 B-F1). install.sh·install.ps1·
        //  daemon.mjs 셋엔 있었는데 **여기엔 없었다** — 그런데 여기가 unix 의 `/update` 본체다
        //  (win32 만 daemon.mjs 로 위임). 사내 정책이 켜져 있거나 Node 메이저를 올린 뒤면
        //  npm 은 성공하는데 네이티브가 안 붙고, `/update` 는 "완료" 를 답하며 재시작한다 —
        //  그 다음부터 데몬이 부팅마다 죽는다. 조용하고, 되돌리는 법도 안 알려준다.
        await run("npm", ["install", "--no-audit", "--no-fund", "--include=dev", "--ignore-scripts=false"], cwd, {
          shell: isWindows,
        });
        // ★설치 성공 ≠ 사용 가능. 열어보고, 안 되면 한 번 자가 복구하고, 그래도 안 되면
        //  **롤백**한다(옛 버전은 최소한 돌고 있었다). 종료코드만 보면 이 상태를 통과시킨다.
        try {
          await checkNative();
        } catch {
          try {
            await run("npm", ["rebuild", "better-sqlite3", "--ignore-scripts=false"], cwd, {
              shell: isWindows,
            });
            await checkNative();
          } catch (e2) {
            const rolled = await rollback();
            return {
              status: "failed",
              from: reportFrom,
              to: newSha,
              changedFiles: changed.length,
              rollback: rolled,
              error: redactSecrets(
                translate("srv.update.err.nativeModule", { error: e2 instanceof Error ? e2.message : String(e2) }),
              ),
            };
          }
        }
        ranNpmInstall = true;
      } catch (e) {
        const rolled = await rollback();
        return {
          status: "failed",
          from: reportFrom,
          to: newSha,
          changedFiles: changed.length,
          rollback: rolled,
          error: redactSecrets(
            translate("srv.update.err.npmInstall", { error: e instanceof Error ? e.message : String(e) }),
          ),
        };
      }
    }

    // ── 단계 6: typecheck — 조언(advisory)만, 업데이트를 *절대 막지 않음* (사용자 B안, 2026-07-02) ──
    // 배경: 결정론 게이트가 환경 차이(npm.cmd·tsc PATH·typescript 미설치)마다 깨져 3연타 버그.
    // 그때마다 게이트가 *코드가 아닌 환경 문제*로 실패해 **멀쩡한 pull 을 롤백** — 즉 게이트+
    // 롤백이 도움보다 해를 끼침(정당한 업데이트를 반복 차단). 배포본은 릴리스 클린룸(§7)+
    // verify:plugins 로 이미 typecheck 통과 = *안전은 상류에 있다*. → 온-인스턴스 typecheck 는
    // *조언*으로 강등: tsc 있으면 돌려 결과를 로그로만 남기고, 통과/타입에러/부재/환경실패 무관
    // 하게 업데이트는 진행(재시작). 이로써 환경 브리틀니스로 정당한 업데이트가 막히는 일 0.
    // (실 broken 코드는 릴리스 상류에서 걸러진다. npm install 실패는 여전히 롤백 — 그건 진짜
    // "deps 설치 불가" 이지 환경 브리틀 아님. git pull 은 §3 에서 lockfile-safe.) 절대경로=cwd 무관.
    try {
      const tscPath = path.join(cwd, "node_modules", "typescript", "bin", "tsc");
      await fs.access(tscPath); // 부재 시 catch → 조언 skip(업데이트 진행)
      await run("node", [tscPath, "--noEmit"], cwd);
      console.log("self-update: typecheck 통과(조언).");
    } catch (e) {
      // 게이트가 아니라 조언 — 타입에러·tsc 부재·환경실패 어느 것도 업데이트를 막지 않는다.
      console.warn(
        `self-update: typecheck 조언 비통과/미실행(업데이트는 그대로 진행) — ${redactSecrets(
          e instanceof Error ? e.message : String(e),
        )}`,
      );
    }

    // ── 단계 6b: built 모드 재빌드 + 원자 dist 교체 (ADR 2026-07-14 D3) ─────────
    // source 모드: 이 블록 통째 skip — pull 이 곧 반영(현행 동작 완전 불변).
    // built 모드: dist/ 산출물로 돌므로 재빌드 없이는 stale. 스테이징 빌드 → 진입점
    //  검증 → dist 원자 교체. ★빌드 실패 = 스테이징 폐기 + reset --hard(prev) + 재시작
    //  안 함 → 옛 dist 가 계속 산다(먹통 0). 이건 npm install 실패와 동류의 정당한 블로킹.
    if (isBuiltRuntime()) {
      const rebuild = await rebuildBuiltDist(cwd);
      if (!rebuild.ok) {
        const rolled = await rollback();
        // 교체 중 이전 빌드까지 잃었으면 코드·의존성을 되돌렸어도 복원이 아니고, 원인 문구도 «옛 빌드 유지» 가 아니다.
        const lost = rebuild.previousBuildLost === true;
        return {
          status: "failed",
          from: reportFrom,
          to: newSha,
          changedFiles: changed.length,
          ranNpmInstall,
          rollback: lost && rolled === "restored" ? "build-failed" : rolled,
          error: redactSecrets(
            translate(lost ? "srv.update.err.rebuildBuildLost" : "srv.update.err.rebuild", { error: rebuild.error }),
          ),
        };
      }
      console.log("self-update: built 재빌드 + dist 원자 교체 완료.");
    }

    // ── 단계 6c: 검색 도구(ripgrep) 확보 — best-effort ────────────────────────
    // ★기존 설치본은 **`/update` 로 올라오지 doctor 를 안 돌린다** (2026-08-09 사용자 지적).
    //  doctor 에만 두면 윈도우·외부 설치본처럼 rg 없는 기계는 업데이트를 받아도 검색이 계속
    //  죽어 있다 — 이 변경이 겨냥한 바로 그 인스턴스들이다.
    //  ★실패해도 업데이트를 막지 않는다(견고성 불변식). 네트워크 없는 환경에서 업데이트가
    //   이것 때문에 멈추면 그게 더 나쁘다 — 못 받으면 로그에 남기고 넘어간다.
    await ensureRipgrepBestEffort();

    // ── 단계 7: 완료 마커 작성 (부팅 통지용, best-effort) ───────────────────────
    // 이번 요청의 시도 id — 다른 시도의 실패 마커가 이 성공을 막지 않게(`sameUpdateAttempt`), 재시작 실패 표시도 이 시도의 것만 바꾼다.
    const attempt = randomUUID();
    try {
      const marker = path.join(getPaths().home, UPDATE_PENDING_MARKER);
      const payload = {
        from: reportFrom,
        to: newSha,
        changedFiles: changed.length,
        ts: Date.now(),
        mode: "direct",
        state: "ready",
        attempt,
        expected: { instanceId: getUpdateBoot().instanceId, notBefore: Date.now(), oldBootIds: [getUpdateBoot().bootId], revision: newSha },
        ...(deps.notify !== undefined ? { notify: deps.notify } : {}),
      };
      await fs.writeFile(marker, `${JSON.stringify(payload, null, 2)}\n`);
    } catch (e) {
      // 통지 마커 실패는 치명 아님 — 업데이트는 계속(통지만 안 옴). 로그만.
      console.error(
        `self-update: 완료 마커 작성 실패(업데이트는 계속): ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }

    // ── 단계 8: 5초 지연 분리 재시작 (답 전송 시간 확보 + 정상 종료 비차단) ───────
    // restartDaemon(주입) 이 OS별로 재시작(mac/linux=graceful exit→supervisor respawn,
    // win32=detached daemon.ts restart). 새 코드는 디스크에 이미 반영(pull 완료).
    // unref() 로 이 타이머가 정상 종료를 안 붙잡는다.
    const restart = resolveRestart(deps);
    const markRestartFailed = () => {
      try {
        const marker = path.join(getPaths().home, UPDATE_PENDING_MARKER);
        const data = JSON.parse(readFileSync(marker, "utf8"));
        if (data.mode === "direct" && data.attempt === attempt && data.expected?.oldBootIds?.includes(getUpdateBoot().bootId)) {
          writeFileSync(marker, JSON.stringify({ ...data, state: "failed" }));
        }
      } catch { /* failure remains unconfirmed */ }
    };
    try {
      setTimeout(() => {
        try {
          // ★재시작이 **중단**되면 사용자에게 말한다 (2026-08-15, 적대 검토 P10).
          //  종전엔 반환값을 버렸다 — 윈도우에서 재기동 수단을 못 잡으면 새 코드는 디스크에
          //  있고 데몬은 **옛 코드를 물고 계속 살아** 있는데, 사용자는 방금 "약 5초 후
          //  재시작합니다 — 잠시 후 완료 알림이 옵니다" 를 받았고 **그 알림은 영영 안 온다**
          //  (마커는 다음 부팅에만 소비된다). 사용자 신고 "업데이트해도 시작이 안 되고" 의
          //  절반이 이 형태였다.
          if (restart() === false) {
            markRestartFailed();
            console.error(
              "self-update: 재시작이 중단됐습니다 — 새 코드는 받았지만 **옛 코드로 계속 돕니다**.",
            );
            const dest = deps.notify;
            if (dest !== undefined) {
              void (async () => {
                try {
                  const { deliverOutbound } = await import("./outbound.js");
                  // 요청한 세션에 귀속 — 세션을 모르면(옛 좌표) 종전대로 물리 채널 키.
                  const origin = updateOriginSession(dest);
                  await deliverOutbound({
                    channel: dest.channel,
                    target: dest.target,
                    label: "self-update",
                    text: translate("srv.update.restartUnavailable"),
                    ...(origin !== undefined ? { observeThreadKey: origin, originThreadKey: origin } : {}),
                  });
                } catch {
                  // 통지 실패는 치명 아님 — 위 console.error 가 이미 남겼다.
                }
              })();
            }
          }
        } catch (e) {
          markRestartFailed();
          console.error(
            `self-update: 재시작 트리거 실패: ${
              e instanceof Error ? e.message : String(e)
            }`,
          );
        }
      }, restartDelayMs).unref();
      triggeredRestart = true;
    } catch (e) {
      // setTimeout 자체 실패는 사실상 불가 — 방어적 처리.
      markRestartFailed();
      return {
        status: "failed",
        from: reportFrom,
        to: newSha,
        changedFiles: changed.length,
        ranNpmInstall,
        rollback: "not-attempted", // 설치·빌드는 끝났고 되돌리지 않았다 — «그대로 정상» 이 아니다
        error: redactSecrets(
          translate("srv.update.err.scheduleRestart", { error: e instanceof Error ? e.message : String(e) }),
        ),
      };
    }

    // ── 단계 9: updating 반환 ──────────────────────────────────────────────────
    return {
      status: "updating",
      from: reportFrom,
      to: newSha,
      changedFiles: changed.length,
      ranNpmInstall,
      restartInMs: restartDelayMs,
    };
  } finally {
    // 락 해제 — updating(재시작 예약됨) 경로는 프로세스가 곧 죽지만, 5s 창에서의 중복
    // 호출도 막아야 하므로 *재시작을 예약한 경우엔 락을 유지* 한다(죽을 때까지). 그 외
    // (up-to-date·failed·예약 전 throw) 경로는 즉시 해제해 다음 시도를 허용.
    // Windows 실행·인계 파이프도 여기서 놓는다(위임 갈래는 이미 놓았다 — 두 번 놓아도 무해).
    releasePipes();
    if (!triggeredRestart) {
      updating = false;
    }
  }
};
