// ★**반드시 첫 줄** — 다른 모듈이 env 를 읽기 전에 <home>/.env(레포 폴백)를 올린다 (2026-10-09 적대 검토).
//  종전엔 «가장 먼저» 라는 주석을 단 채 16번째 줄에 있었다. ESM 은 앞선 import 를 **의존성째 먼저 평가**하므로
//  reply-command·slash-commands 가 끌고 온 worker-jobs·codex 압축·idle-timeout 등이 모듈 상단에서 env 를 이미
//  읽어 굳혔고, 홈 .env 의 29개 키(WORKER_TIMEOUT_MS·MCP_CALL_TIMEOUT_MS·CODEX_* 등)가 **조용히 무시**됐다.
//  회귀 `env-loads-before-any-read` 가 이 파일의 import 순서 그대로 모듈을 올려 «로드 전에 읽힌 키 0» 을 잰다.
import "./core/load-env.js";
import { EVENT_TEXT_MAX, deliverTurnReply, finishTurnOutput, replyCommand, type OutCoords } from "./core/entry/reply-command.js";
import { migrateLegacyModelEnv } from "./core/legacy-model-env.js";
import {
  handleCompact,
  handleFork,
  handleCooldown,
  handleForget,
  handleMemo,
  handleMemos,
  handlePlugins,
  handleSchedule,
  handleSessions,
  handleStatus,
} from "./core/entry/slash-commands.js";
import { formatResetAt, parseCooldownMs } from "./core/llm-runtime/rate-limit.js";
import { signInGuideFor } from "./core/llm-runtime/sign-in-guide.js";
import { flushEnvLoadLog } from "./core/load-env.js";
import { installNextRequests, nextRequests } from './core/next-requests.js';
import { onSessionArchived, sessionArchived } from './store/channel-session.js';
import { markAsked, withTurnSettle, admitTurn, endTurn, isSteerableMessage, openTurnSteering, placeUnsteerable, queuedMessageNotice, refuseWhileClosing } from "./core/entry/turn-lifecycle.js";
import { repairRipgrepAtBoot } from "./core/ripgrep.js";
import "./core/net-config.js"; // ★네트워크 전 — IPv4 우선(IPv6 블랙홀 환경서 텔레그램 전멸 방지).
import os from "node:os";
import {
  DEFAULT_SESSION_ID,
  setChannelSessionBindingLookup,
} from "./core/threadkey.js";
import {
  getChannelSessionBinding,
} from "./store/channel-session.js";
import path from "node:path";
import { promises as fsp } from "node:fs";
import type {
  Channel,
  ChannelName,
  IncomingMessage,
  MessageHandler,
} from "./channels/types.js";
import { initEventBus, type EventBus } from "./core/eventbus.js";
import { formatDuration } from "./core/format-duration.js";
import { translate } from "./core/i18n.js";
import {
  setChannelPresence,
  type ChannelPresence,
} from "./core/channel-registry.js";
import {
  isEphemeralCommandText,
  parseSlashCommand,
} from "./core/entry/command-registry.js";
import { dispatchCommandSlash, stopProjectRuns } from "./core/entry/project-command.js";
import {
  runStopFailureHooks,
  runStopHooks,
  runUserPromptSubmitHooks,
  setHookObserver,
} from "./core/entry/hook-runner.js";
import { awaitWhileStarting, requestStopStarting } from "./core/entry/turn-starting.js";
import {
  cancelLimitResume,
  claimLimitResume,
  noteTurnLimitStop,
  releaseLimitResume,
  resetLimitResumeClaims,
  setLimitResumeRuntime,
  turnSessionOf,
  withResumeNote,
} from "./core/limit-resume.js";
import { loadPlugins } from "./core/plugins/loader.js";
import { seedDefaultHomeWidgets } from "./core/home-widgets.js";
import {
  bundledPluginNames,
  initPluginManager,
  listAvailableHomeWidgets,
  listLivePlugins,
  trackPlugin,
} from "./core/plugins/manager.js";
import { channelPluginName, drainStops, wirePlugin } from "./core/plugins/wire.js";
import {
  startSelfMaintenance,
  stopSelfMaintenance,
} from "./core/self-maintenance.js";
import { stripInternalRuntimeScaffolding, redactSecrets } from "./core/outbound-sanitize.js";
import { presentFailure } from "./core/llm-runtime/swallowed-failure.js";
import { route } from "./core/router.js";
import { type SteeringChannel } from "./core/steering.js";
import { followHomeCredentials, unresolvedModelSpecs, unresolvedOverrideNote } from "./core/llm-runtime/index.js";
import { appVersion, appBuildId } from "./core/version.js";
import {
  listSchedules,
} from "./store/schedules.js";
import {
  canonicalSessionChannel,
  clearSessionModelOverride,
  getMostRecentTelegramChatId,
  getSessionChannelMeta,
  getThreadName,
  telegramTargetFor,
  getSessionModelOverride,
  initStore,
  SESSION_STORAGE_CHANNEL,
} from "./store/sessions.js";
// 컨텍스트 리셋 — `/clear` 가 claude(세션)·codex/openai(재전송 히스토리 경계·롤링 요약)를
// 모두 끊는다. 세 걸음은 `thread-reset.ts` 한 곳(스케줄 이력 정책과 공유).
import { resetThreadContext } from "./store/thread-reset.js";
import {
  builtinModelProfiles,
  effectiveDefaultProfileName,
} from "./core/llm-runtime/builtin-profiles.js";
import {
  speedCostKeyFor,
  specLabel,
  errorDetail,
  resolveModelSpecs,
  poolDiversityWarning,
  restoreCooldowns,
} from "./core/llm-runtime/index.js";
import { appRoot, ensureHome, getPaths, migrateLegacyAgent } from "./core/paths.js";
import { readSystem } from "./core/identity.js";
import {
  diagnoseModelProfiles,
  loadModelProviders,
  loadModelProfiles,
} from "./core/settings.js";
import { renderModelProfiles } from "./core/entry/models-command.js";
import { handleModelMenu, handleModelRawCommand } from "./core/entry/model-command.js";
import { renderProviders } from "./core/entry/providers-command.js";
import {
  hasSupervisorRespawn,
  shouldExitForRestart,
  cleanupSelfRestartTask,
  createShutdownProgress,
} from "./core/restart.js";
import { initFileLogging, logFatal, logToFileOnly } from "./core/logging.js";
import { acquireHomeLock } from "./store/home-lock.js";
import { channelRefsField, startEventPersistence } from "./core/event-persist.js";
import { startSessionMessages } from "./core/session-message.js";
import { attachRecoveryNotice, reconcileNoticeStatesAtBoot, recoverUndeliveredNotices, returnRecoveryNotice } from "./core/job-report-delivery.js";
import { takeOnceNotices } from "./core/prompt-assembly.js";
import { replyPreviewOf } from "./core/reply-preview.js";
import { chatRowCoords } from "./store/chat-log.js";
import {
  enqueueThreadTurn,
  registerWorkerHandler,
  registerWorkerEgress,
  recoverInterruptedJobs,
  listJobs,
  getJobActivity,
  STEERED_TURN_RESULT,
  threadHasQueuedTurn, onThreadIdle,
  failureKind,
} from "./core/worker-jobs.js";
import {
  runSelfUpdate,
  endBootUpdateResults,
  setSelfUpdateRestart,
  getUpdateBoot,
  UPDATE_FAILED_MARKER,
  updateFailedText,
  updateOriginSession,
  formatSelfUpdateResult,
  type SelfUpdateNotifyDest,
} from "./core/self-update.js";
import { deliverOutbound } from "./core/outbound.js";
const { consumeUpdateMarker } = await import(new URL("../bin/update-marker.mjs", import.meta.url).href);
import { attachPromptAnswer, withPromptAnswer } from "./core/prompt-answer-context.js";
import { replyQuoteRefOf, withReplyQuote } from "./core/reply-quote.js";
import {
  stopReplyIdleWithJobs,
  stopReplyText,
  stoppedByUser,
  UserCancelledError,
} from "./core/steering.js";
import {
  shouldSuggestForThread,
  readSuggestionSettings,
  publishSuggestion,
} from "./core/next-message-suggestion.js";
import {
  setInflightTurnReporter,
  notifyInterruptedTurns,
  activeExternalTurn,
  listExternalTurns,
  DAEMON_RESTART_INTERRUPTED,
} from "./core/inflight-turns.js";
import {
  registerChannelOutbound,
  getChannelOutbound,
} from "./core/channel-outbound.js";
import {
  beginChannelActivity,
  stopAllChannelActivity,
  DEFAULT_ACTIVITY_OPTIONS,
} from "./core/channel-activity.js";
import {
  egressSourcePrefix,
  resolveTurnEgressTargets,
  type EgressTarget,
} from "./core/egress-targets.js";
import { withEgressPromptOptions } from "./core/prompt-options-egress.js";
import { promptObservationSeat, withPromptOptionsObservation } from "./core/prompt-options-observe.js";
import { reopenPromptAnswer } from "./core/prompt-answer-claims.js";
import { readEgressChannels } from "./core/settings.js";
import { catalogModelKeys, modelCapsFor } from "./core/llm-runtime/model-catalog.js";
import { providerAuthAvailable } from "./core/llm-runtime/provider-availability.js";
import { listProviderNames, resolveProviderConn } from "./core/llm-runtime/provider-registry.js";
import { isExecutorId } from "./core/llm-runtime/executor-registry.js";
import { formatInboundLog, type InboundRoute } from "./core/inbound-log.js";

// 파일 로깅 최우선 활성화 — 이후 모든 console.*(부팅·plugin·route·handler 스택)가
// <home>/logs/daemon-<날짜>.log 에 미러됨 (터미널 전용 한계 해소 → 영구 파일, 사후 진단).
const logFile = initFileLogging();

// ★최후 그물은 **로그가 열리자마자** 건다 (2026-08-11 윈도우 신규 설치 실사고).
//  종전엔 이 파일 맨 아래(≈2,350행)에 등록했다 — `initStore()` 를 비롯한 **부팅 전체가
//  그물 밖**이었다. 실측: 신규 설치 기계에서 데몬이 8번 연속으로 `작동 헌법 로드` 직후
//  죽었는데 로그에 **에러가 한 줄도 없었다**. 핸들러가 없으니 node 가 스택을 console 을
//  거치지 않고 raw stderr 로 찍고, 윈도우 런처는 창을 숨겨(`sh.Run …, 0, False`) 그걸
//  버린다 → 사용자에게도 우리에게도 아무것도 안 남는다.
//  ★부류: **그물이 있다 ≠ 필요한 창에 쳐져 있다.** 가장 깨지기 쉬운 구간(부팅·첫 설치)이
//   하필 그물 밖이었다 — 잘 도는 기계에선 영영 안 보이는 종류의 구멍이다.
//
// "항상 떠있다"는 *수퍼바이저 respawn* 이 보장하는 것이지 코어가 모든 예외를 삼켜서가
// 아니다. 손상된 상태로 계속 도느니 crash-fast — 로그를 남기고 exit(1) → 깨끗이 재기동.
// (정상 경로의 턴 에러는 채널 입구 핸들러가 이미 catch·redact 해 데몬을 보존한다.)
// ★`logFatal` 을 쓴다(`console.error` 아님) — 그 미러는 **비동기 큐잉**이라 곧바로
// `process.exit(1)` 하면 큐가 통째로 버려진다. 실측: 직전 줄은 남고 **크래시 줄만 사라짐**.
process.on("unhandledRejection", (reason) => {
  logFatal("daemon: unhandledRejection — crash-fast for supervisor respawn:", reason);
  process.exit(1);
});
process.on("uncaughtException", (err) => {
  logFatal("daemon: uncaughtException — crash-fast for supervisor respawn:", err);
  process.exit(1);
});

// ★env 로드 요약을 **여기서** 찍는다 (2026-08-01 A4b). load-env 는 import 부작용이라
//  위 initFileLogging 보다 먼저 돌아, 종전엔 이 줄이 데몬 로그에 영원히 안 남았다
//  (부팅 206회 중 0건). "어느 .env 를 쓰는가" 는 409 봇 충돌 사고의 전제였다.
//  파일 전용 쓰기를 넘긴다 — 폴백이 먼저 콘솔로만 냈어도 파일에 한 번 남는다(Windows 실측).
flushEnvLoadLog(logToFileOnly);
// ★검색 도구(ripgrep) 해소 결과 — 같은 이유로 여기서 흘린다. 없으면 codex 계열 검색이
//  통째로 죽는데, 그 사실이 로그에 없으면 사용자는 "왜 못 찾지" 만 겪는다(윈도우 실측).
// ★진단에서 **조치**로 (2026-08-27). 종전엔 없어도 경고 한 줄이 전부였고, 그 줄을 볼
//  사람이 없어서 rg 없는 기계는 검색이 죽은 채 영원히 돌았다. 이제 없으면 받는다.
//  ★`void` — **기다리지 않는다.** 여기서 await 하면 사내 프록시·오프라인에서 데몬 기동이
//   그만큼 늦어진다. 다운로드가 끝나면 다음 Grep 호출이 알아서 새 경로를 집는다.
//   값도 굳히지 않는다(런타임은 첫 사용 때 다시 푼다).
void repairRipgrepAtBoot(getPaths().home);

// ★부팅 첫 줄이 **무엇이 어디서 도는가**를 말한다 (2026-09-06 사용자 지적으로 추가).
//  종전엔 `starting` 한 마디뿐이라, 원격 인스턴스(외부 설치본·윈도우처럼 붙을 수 없는 곳)에서
//  «지금 어느 버전이 도는가» 를 **로그만으로는 알 수 없었다.** 이 레포의 1차 진단면이
//  로그인데(붙을 수 없는 인스턴스가 여럿이다) 그 면에 버전이 없었다.
//  ★런타임은 **선언(env)이 아니라 실물 경로에서 파생**한다 — `TIGUCLAW_RUNTIME` 은 실행기가
//   적어주는 값이라 실제로 무엇이 도는지와 갈릴 수 있고, 이 레포는 «선언과 실물이 갈려»
//   데인 전례가 있다. `dist/` 에서 돌고 있으면 built 다, 누가 뭐라고 적었든.
// ★★그리고 **진단 한 줄이 부팅을 죽일 수는 없다.** `appBuildId()` 는 `git` 을 실행하고
//  `import.meta.url` 은 문맥에 따라 없을 수 있다(`tsx -e` 에서 실제로 undefined 였다).
//  실패하면 옛 한 줄로 물러난다 — 배너를 못 찍는 것과 데몬이 안 뜨는 것은 격이 다르다.
try {
  const runtimeKind = (import.meta.url ?? "").includes("/dist/") ? "built" : "source";
  console.log(
    `tiguclaw daemon: starting — v${appVersion()} · ${runtimeKind} · ${appBuildId()} · node ${process.version} · pid ${process.pid}`,
  );
} catch {
  console.log("tiguclaw daemon: starting");
}

// ── event-loop wedge 진단 (2026-07-03, gated: LOOP_DIAG=1) ──────────────────
// 데몬이 매니저 실행 중 응답불능(wedge)되는 원인 규명용. event-loop lag(타이머 드리프트)
// + active handles/requests 수 + rss 를 주기 로그 → 누수(handles 단조 증가) vs 블록
// (lag 급증 후 로그 멈춤) 판별. 평시 off, 디버깅 시만 켠다.
if (process.env.LOOP_DIAG === "1") {
  const DIAG_MS = 3000;
  let last = Date.now();
  const diagTimer = setInterval(() => {
    const now = Date.now();
    const lag = now - last - DIAG_MS;
    last = now;
    const p = process as unknown as {
      _getActiveHandles?: () => unknown[];
      _getActiveRequests?: () => unknown[];
    };
    const h = p._getActiveHandles?.().length ?? -1;
    const r = p._getActiveRequests?.().length ?? -1;
    const rss = Math.round(process.memoryUsage().rss / 1e6);
    console.log(`[loop-diag] lag=${lag}ms handles=${h} reqs=${r} rss=${rss}MB`);
  }, DIAG_MS);
  diagTimer.unref();
}
if (logFile !== null) console.log(`tiguclaw logs: ${logFile}`);

// V9.1 — 런타임 홈 준비 (TIGUCLAW_HOME ?? ~/.tiguclaw). 부재 시 생성·시드.
await ensureHome();
console.log(`tiguclaw home: ${getPaths().home}`);

// ★홈 하나에 데몬 하나 (2026-10-09 적대 검토 P4) — 홈이 생긴 직후·홈에 쓰기 시작하기(마이그레이션·DB) **전**.
//  종전엔 두 번째 데몬이 막히지 않고 반쯤 살아, 부팅 복구가 첫 데몬의 돌던 잡을 «재시작으로 중단» 으로 덮고
//  리퍼가 그 셸을 죽이고 스케줄이 두 번 발화했다. 이미 살아 있으면 **분명히 말하고** 나간다 — 감독자가 있으면
//  스로틀대로 다시 시도하고, 첫 데몬이 내려가면 그때 쥔다. `logFatal` = 동기 기록(곧바로 exit 해도 남는다).
{
  const lock = acquireHomeLock(getPaths().home);
  if (!lock.ok) {
    logFatal(
      `tiguclaw daemon: 이 홈(${getPaths().home})은 이미 다른 데몬${lock.holderPid > 0 ? `(pid ${lock.holderPid})` : ""}이 쓰고 있습니다 — ` +
        `시작하지 않고 종료합니다(${lock.why}). 두 데몬이 한 홈을 쓰면 서로의 작업·셸·스케줄을 덮습니다. ` +
        `그 데몬이 이미 꺼졌다면 ${getPaths().home}/daemon.lock 을 지우고 다시 시작하세요.`,
    );
    process.exit(1);
  }
  if (lock.reclaimed !== undefined) console.log(`[home-lock] 남은 잠금 회수 — ${lock.reclaimed}`);
}

// V9.4 — readAgent 경로가 홈으로 전환되므로, 레포 ./AGENT.md(사용자 인격)를 홈으로 1회
// 마이그레이션 (홈이 untouched 시드일 때만 — 멱등·비클로버, 원본 보존). ensureHome 직후 필수.
await migrateLegacyAgent(process.cwd());

// ★빈 헌법을 조용히 두지 않는다 (2026-08-05, 프롬프트 P2 정리와 한 쌍).
//  `readSystem()` 은 미러 실패·경로 오설정이면 **조용히 ""** 를 반환한다(turn 생존 우선).
//  종전엔 sysprompt 가 같은 규칙을 중복 진술해 헌법이 비어도 안전 규칙이 남았는데, 판단을
//  SYSTEM.md 한 곳으로 모은 지금은 **부재 = 위임·동사·확인 규칙 0** 이다. 그런데 그 상태가
//  에러 하나 없이 조용하다 — 그래서 부팅에서 한 번 소리내고 `/status` 가 계속 들고 있는다.
//  ★홈 미러를 없앤 뒤(2026-08-20) 이 경로가 실제로 밟히긴 훨씬 어렵다 — 정본은 appRoot
//   마커라 존재가 보장된다. 그래도 남긴다: 배포 누락·권한으로 못 읽는 경우가 남고, 그건
//   여전히 **조용하다**. 게이트를 없앨 이유가 아니라 덜 밟힐 이유일 뿐이다.
const constitutionBytes = Buffer.byteLength(readSystem(), "utf8");
if (constitutionBytes === 0) {
  console.error(
    `[boot] ★작동 헌법이 비었습니다 — ${getPaths().systemMd} 를 읽지 못했습니다. ` +
      `비서가 위임·동사·확인 규칙 없이 돕니다(/status 에 표시). 앱 정본 SYSTEM.md 배포를 확인하세요.`,
  );
} else {
  console.log(`작동 헌법 로드: ${constitutionBytes.toLocaleString()}B`);
}

initStore();
// 채널→세션 바인딩 조회 등록 (2026-07-28) — 코어(threadkey)가 store 를 직접 import 하지
// 않도록 부팅 시 주입한다. ★미등록이면 바인딩이 **조용히 무시**되고 전부 기본 세션으로
// 가므로(사용자는 "왜 세션이 안 바뀌지" 만 겪는다), initStore 직후 = DB 준비된 가장 이른
// 지점에 붙인다. 등록 실패는 그 자체가 기능 부재이므로 로그로 드러낸다.
try {
  setChannelSessionBindingLookup((channel, address) =>
    getChannelSessionBinding(channel, address),
  );
} catch (e) {
  console.error(
    `채널→세션 바인딩 조회 등록 실패 — /sessions 로 고른 세션이 무시됩니다: ${
      e instanceof Error ? e.message : String(e)
    }`,
  );
}
// 쿨다운 복원(2026-07-28) — 메모리 Map 에만 있던 쿨다운이 재시작마다 사라져 매 부팅 직후
// 죽은 백엔드를 다시 두드렸다(실측 07-27: 부팅 22회 ↔ 429 22건). initStore 직후 = DB 준비된
// 가장 이른 지점. 실패해도 빈 상태로 진행(종전 동작).
restoreCooldowns();
// 한도 자동 이어가기 (2026-10-23) — 끊긴 재개 턴의 «넘겨받음» 표시를 풀고(플러그인 시작 전 = 시작된 재개 턴이 있을 수 없다),
//  «스케줄러가 떠 있나» 를 꽂는다(안 떠 있으면 걸지 않는다 — 걸어도 안 운다).
resetLimitResumeClaims();
// 완료 보고 전달 상태 — 이전 프로세스가 보내다 끊긴 것(`sending`·`recovering`)을 **채널 시작 전에** 되돌린다(2026-10-31 §5-3). 채널이 받는 첫
//  메시지 시점에 이전 프로세스의 그 상태가 남아 있으면, 회수 선점과 정리가 같은 행을 두 번 보내게 된다.
reconcileNoticeStatesAtBoot();
setLimitResumeRuntime({ schedulerLive: () => listLivePlugins().some((p) => p.name === "scheduler" && p.wired.includes("trigger")) });

// ★구독 인증은 **번들 플러그인**이 등록한다 (2026-09-01) — 여기엔 없다.
//  종전엔 `auth-providers.ts` 를 optional dynamic import 하는 코어 배선이었는데, 그러면
//  코어가 먼저 잡아(이 자리 < 플러그인 적재) 플러그인이 원리적으로 그 id 를 못 가져간다.
//  «플러그인으로 뺀다» 가 이름뿐이 되지 않으려면 등록 자체가 플러그인이어야 한다.
//  이제 Business 판이 빼는 단위는 코어 파일 하나가 아니라 **플러그인 디렉터리**다
//  (`plugins/weather/`·`plugins/map/` 를 배포에서 빼는 것과 같은, 이미 도는 기제).

// 잔존 self-restart 예약작업 정리 (win32 only, best-effort). 직전 /restart 가 만든 1회성
// schtasks 작업이 이 부팅을 띄운 뒤 목록에 남아있으면 제거(멱등 — 없으면 no-op). 재발화는
// /sc once 라 어차피 안 하지만 죽은 작업 누적 방지. 실패해도 부팅 무중단.
cleanupSelfRestartTask();

// EventBus 부트 (channels 만들기 전 — region 측 module-level publish 안전).
const bus = initEventBus({ bufferSize: 1000 });

// 관측 이벤트 영속 sink — ring buffer 는 hot cache 로 두고 의미있는 이벤트를 DB 에 기록
// (감사·메트릭). publish() 무수정, subscriber 하나만 추가 (코어는 데이터로 확장).
startEventPersistence(bus);

// 훅 발화 → EventBus 배선 (self-update 의 `setSelfUpdateRestart` 와 동형 — 부팅 1회
// 레지스트리 등록, 어댑터 시그니처 불변). `hook-runner.ts` 는 매칭된 훅을 실제 spawn
// 했을 때만 emit(미설정/미매칭 훅은 콜백 0회 — 노이즈 0). 프런트 렌더는 별도 소비자
// 몫 — 여기선 `hook.activity` 로 EventBus/SSE 에 얹기만 한다.
setHookObserver((ev) => {
  bus.publish({
    type: "hook.activity",
    ts: Date.now(),
    payload: ev as unknown as Record<string, unknown>,
  });
});

// 백그라운드 셸(file-ops run_in_background) 부팅 reaper — ADR 2026-07-17 §4, Unit 1 Phase 1.
// 이전 세대(재시작 전 데몬)가 띄운 detached 셸이 `daemon:restart`(kickstart -k) 잡그룹 이탈·hard-kill·크래시·
// 전원상실로 살아남았을 수 있는 고아를 PID 재사용 신원검증 후 정리한다. never-throw — 실패해도 부팅 계속.
// ★자리: **플러그인·채널을 열기 전** (2026-10-09 적대 검토 P3). 종전엔 채널 start 뒤에 돌아, 그 사이 이 세대가
//  띄운 셸(스케줄·`/project run`)까지 «running 잔류 = 이전 세대» 로 보고 SIGKILL 했다. 지금은 아직 아무도 셸을
//  못 띄운 자리에서 돌고, 리퍼 자신도 메모리에 있는 셸(=이 세대)은 건너뛴다(두 겹).
try {
  const { reapPreviousGeneration } = await import(
    "./core/llm-runtime/capabilities/file-ops-mcp.js"
  );
  await reapPreviousGeneration();
} catch (e) {
  console.error(
    `bg-shells reaper failed (부팅 계속): ${e instanceof Error ? e.message : String(e)}`,
  );
}

const channels: Channel[] = [];

// service capability plugin 의 stop() 수집 — shutdown 이 일괄 호출(채널과 대칭).
const serviceStops: Array<{ name: string; stop: () => Promise<void> }> = [];

// ★코어 하드코딩 채널 0 (2026-07-18) — cli·telegram 모두 채널 플러그인으로 이전
// (plugins/cli-channel name="cli-channel", plugins/telegram-channel name="telegram-channel"). 로더가
// 발견·기동한다. telegram 무토큰이면 플러그인이 self-disable(status:"disabled").
// presence 는 채널 self-report(c.status ?? "up") — 코어가 특정 채널명 모름(§0).

// 통합 로더 — 한 plugin 인스턴스를 capability 별로 분기 등록 (contract §3 보강 D-(ii)).
// hybrid plugin (channel + observer 등) 의 인스턴스 1개 보장.
try {
  // α (2026-05-25) — plugins 는 앱 배포 아티팩트 → cwd 가 아니라 appRoot 기준 로드
  // (dev=레포=cwd 동치라 회귀 0, prod 독립앱에서 cwd≠레포여도 plugins 정상 발견).
  // ★**뿌리가 둘이다** (2026-08-28, 설치 형태). 번들은 앱과 함께 오고, 사용자가 깐 것은
  //  홈에 산다 — 그 자리(`<home>/plugins`)는 이미 부팅 때 만들어지고 인벤토리·스킬·에이전트
  //  등 다섯 곳이 이미 읽고 있었는데, **코드만 안 실리고 있었다.**
  //  ★홈이지 앱 폴더가 아닌 이유: 레포 `plugins/` 에 쓰면 `/update` 의 `git pull --ff-only`
  //   가 충돌해 **영구 업데이트 불능**이 된다([[project_self_dev_flag_gate]]).
  //  ★**번들이 이긴다.** 같은 이름이면 홈 것을 버린다 — 홈에서 코어 플러그인을 가로채는 건
  //   그 자체가 공격면이다(설치는 신뢰가 아니다).
  // ★관리자에 배선 재료를 한 번 넘긴다 — 이후 설치·켜기는 인자 없이 부른다.
  initPluginManager({ bus, channels, serviceStops });
  const bundled = await loadPlugins(path.join(appRoot(), "plugins"), bus);
  // ★**로드 성공이 아니라 이름의 존재**로 예약한다(2026-08-30, B-1). 종전엔 `bundled` 에서
  //  이름을 뽑아, 번들 하나가 깨지면 그 이름이 홈에 열렸다. 판정은 매니저가 소유한다 —
  //  설치 문도 같은 것을 부른다(같은 질문에 두 답이 있어서 난 사고다).
  const bundledNames = await bundledPluginNames();
  const homeRoot = getPaths().commonPlugins;
  const home = (await loadPlugins(homeRoot, bus)).filter((p) => {
    if (!bundledNames.has(p.manifest.name)) return true;
    console.warn(
      `[plugin-loader] 홈 플러그인 '${p.manifest.name}' 를 건너뜁니다 — 같은 이름의 번들 ` +
        `플러그인이 있습니다(번들이 이깁니다).`,
    );
    return false;
  });
  if (home.length > 0) {
    console.log(`[plugin-loader] 홈 플러그인 ${home.length}개 로드 (${homeRoot})`);
  }
  const loaded = [...bundled, ...home];
  for (const lp of loaded) {
    // ★배선은 **플러그인별로 격리**된다(`core/plugins/wire.ts`) — 하나가 kind 를 잘못
    //  선언하거나 start 에서 던져도 나머지는 그대로 붙는다. 종전엔 이 루프 본문 전체가
    //  아래 catch 하나에 묶여 있어서, 앞선 플러그인의 TypeError 가 **뒤의 전부**를
    //  미등록으로 만들 수 있었다(남는 흔적은 `loadPlugins failed:` 한 줄).
    // ★부팅 배선도 관리자에 등록한다 — 그래야 홈 것을 나중에 뺄 수 있다(런타임 제거).
    const wired = await wirePlugin(lp, { bus, channels, serviceStops });
    trackPlugin(lp, bundledNames.has(lp.manifest.name) ? "bundled" : "home", wired);
  }
  // ★선언이 `default: true` 인 위젯을 홈에 **한 번** 놓는다 (2026-09-08). 여기가 자리인
  //  이유: 위 루프가 끝나야 «지금 돌고 있는 것» 이 확정된다. 이미 놓였거나 사용자가
  //  껐으면(seeded) 파일을 안 건드리므로, 부팅마다 설정이 다시 쓰이지 않는다.
  const seededNow = seedDefaultHomeWidgets(listAvailableHomeWidgets());
  if (seededNow.length > 0) {
    console.log(`[plugin-loader] 홈 위젯 자동 편입: ${seededNow.join(", ")}`);
  }
} catch (e) {
  console.error("loadPlugins failed:", e);
}

// 옛 .env 모델 설정(REGION_A_MODELS·MODEL_TIER_*)을 프로파일로 한 번 옮긴다(2026-09-29) — 런타임은 이제 그 env 를
//  읽지 않는다. 그 값이 실제로 모델을 정하던 설치(홈 프로파일 0개)만 옮긴다(`legacy-model-env.ts`).
//  ★자리: **플러그인 로드 뒤·채널 시작 전.** 메인 풀이 없던 설치는 지금 빌트인 메인 풀을 적는데, 빌트인은 인증된 provider 로
//   조립되고 구독 인증은 플러그인이 등록한다 — 앞에서 부르면 codex·claude 구독이 빠진 풀이 굳는다. 채널은 아래에서 열리므로
//   그 사이에 턴은 없다.
//  ★모델 미지정 자리표시(`DEFAULT_MODEL_SPEC`, 인증 0 일 때)는 거른다 — 라벨 `anthropic:(default)` 가 실제 모델명으로 굳었다(재검토 P-A).
migrateLegacyModelEnv(process.env, () => resolveModelSpecs().filter((s) => s.model !== "").map(specLabel));

// ★자기 보전 — DB 백업 + 자가 진단 (2026-08-12, 사용자: "기본적인 부분은 코어에").
//  **loadPlugins 의 try 바깥**이 자리다. 종전엔 이 둘의 시계가 self-growth 플러그인에
//  있어서, 플러그인 로드가 실패하면(로더는 조용히 skip 한다) 백업과 진단이 함께 멎었다 —
//  데이터 안전이 부가 기능에 얹혀 있었다. 위 catch 가 삼킨 뒤에도 여기는 반드시 돈다.
startSelfMaintenance(bus);

// channel.message.in/out 관측 이벤트의 본문 상한 — 실채팅엔 사실상 무제한(긴 답변·
// 보고서 전체 보존: 대시보드 표시·chat_log 영속·스트리밍 치환 모두 전체본). 천장은
// 인메모리 ring/SSE 가 병적으로 거대한 모델 출력에 부풀지 않게 하는 폭주 방어용일 뿐.
// (구 500자 미리보기 캡은 대시보드=로그 시절 잔재 — 진짜 채팅이 된 지금 제거.)

/** 진행 중이던 턴을 사용자·잡 취소로 멈췄을 때의 짧은 통지(인입 응답·egress 공용). 언어는 보낼 때 정한다. */
const STOPPED_NOTICE = (): string => translate("srv.turn.stopped");

// 영역 A 에러 → 사용자 친화 메시지. 사용 한도/레이트리밋(codex usage_limit_reached·429·quota 등)은
// 원문 JSON 덤프 대신 *명확한 안내*(어느 백엔드·리셋까지 대략 N분·전환/다중풀 제안)로. provider 무관
// (codex·claude·openai 등 어느 백엔드가 한도에 걸려도 동일). 그 외 에러는 원 detail 그대로 노출.
const formatRegionAError = (detail: string, errorName?: string): string => {
  const d = detail || "";
  // 모델이 답 없이 끝냈다(`EmptyAnswerError` — 채널 출구 판정) — 내부 오류 문장 대신 무슨 일인지와 할 일을 말한다. 이름으로만 가른다.
  if (errorName === "EmptyAnswerError") return translate("srv.turn.emptyAnswer");
  // 처리불가 이미지(400 invalid_request + image) — 원문 JSON 대신 명확한 안내. 스레드 자가치유는
  // 어댑터가 처리(resume 무효화)하므로 여기선 사용자 안내만. [[project_bad_image_poisons_claude_resume]]
  if (/\b400\b/.test(d) && /invalid_request_error/i.test(d) && /\bimage\b/i.test(d)) {
    return translate("srv.turn.imageRejected");
  }
  // ★공용 판정을 쓴다 (2026-07-30 검토 지적) — 사본이 3곳이었고 그중 llm-runtime 만 claude
  //  문구를 고쳐서, 사용자에겐 여전히 "⚠️ 요청 처리 중 오류" + 원문 덤프가 나갔다(한도 안내·
  //  ETA 없음). 실측: `claude-agent-sdk error: You've hit your limit · resets 2:20am` 이
  //  이 정규식엔 false 였다. 주석은 "진실 통일"이라 적혀 있었는데 사실이 아니었다.
  // 이름이 먼저(`failureKind`) — 우리 타입 오류의 문장엔 서드파티 이름이 섞인다(도구 이름에 `rate_limit` 이 있으면 도구 멈춤이
  //  «사용량 한도» 안내로 나갔다, 2026-10-05 재검토). 이름이 없는 상류 오류는 종전처럼 문자열로 판정한다.
  // 계정이 없거나 거절됐으면 **다시 로그인** 으로 잇는다(판정은 리프 `sign-in-guide.ts`).
  const signIn = signInGuideFor(d, errorName);
  if (signIn !== undefined) return signIn;
  const isLimit = failureKind(d, errorName) === "limit";
  if (!isLimit) return translate("srv.turn.error", { detail });
  const provMatch = d.match(/codex|anthropic|claude|openai|gemini|ollama/i);
  const prov = provMatch ? provMatch[0].toLowerCase() : "LLM";
  // ★리셋 시점 문구는 `formatResetAt` 한 곳에서 만든다 (2026-08-14) — 종전엔 여기와
  //  worker-jobs 가 각자 "N분 후" 를 만들어, 5.6일 한도가 `약 8118분 후` 로 나갔다.
  const cooldownMs = parseCooldownMs(d);
  return cooldownMs !== null
    ? translate("srv.turn.rateLimitResets", { provider: prov, when: formatResetAt(cooldownMs) })
    : translate("srv.turn.rateLimit", { provider: prov });
};

// 빌트인 슬래시 명령(라우터 우회·조기 return)의 응답 통로 — msg.reply 로 보내고 **channel.message.out
// 도 발행**한다. 그래야 대시보드 '작업 중' 표시가 꺼지고(활성=channel.message.in↔완료=out/turn_done),
// 명령 답도 대시보드 채팅/이력에 보인다. (2026-07-10: /status 등이 out 미발행이라 in 만 떠서 대시보드가
// 계속 '작업 중'이던 갭 — [[project_active_send_dashboard_visibility]] 동일 패턴.) 관측 발행 실패는 격리.
/**
 * `/logs` 본문 — 오늘 데몬 로그의 **마지막 N줄** (2026-07-31, 검토 지적 반영).
 *
 * ★세 가지를 동시에 지킨다.
 *  ①**전체를 메모리에 안 올린다.** 종전엔 `readFileSync` 로 파일 전량을 읽었다. dev 에 이미
 *   5.8MB 짜리가 있고 stream-trace·turn-end 는 턴마다 쌓인다 — 커지면 이벤트 루프가 멈추고
 *   V8 문자열 상한을 넘으면 throw 한다(**로그가 가장 필요한 순간에만 실패**). 끝에서
 *   512KB 한 번만 읽는다.
 *  ②**대화 본문을 안 내보낸다.** `sanitizeLogTail` 이 담당한다 — 판정 기준은 캐리어 이름이
 *   아니라 **로그 접두사 유무**다(그 모듈 주석 참조). 캐리어를 열거했다가 실로그의 주력
 *   형상(다중 줄 객체 덤프)을 통째로 놓친 적이 있다.
 *  ③**그래도 `replyCommand` 로 발행한다.** 발행을 끊었더니 대시보드에 아무것도 안 보였다
 *   — 발행이 곧 화면이다(대시보드는 `channel.message.out` 만 본다). ② 로 소독한 뒤라
 *   chat_log·events 에 적재돼도 안전하다.
 *  ④**헤더가 거짓말하지 않는다.** 종전엔 자르기 *전* 줄 수를 단언해 `/logs 200` 이 "200줄"
 *   이라 답하고 실제로는 36줄만 보였다(3500자 한도). 진단 도구가 표본 크기를 속이면
 *   "200줄 봤는데 아무 일도 없었다" 는 **틀린 결론**을 만든다 — 실제로 표시된 수를 센다.
 */
const LOG_TAIL_MAX_LINES = 200;
const LOG_TAIL_READ_BYTES = 512 * 1024; // 끝에서 이만큼만 본다(200줄에 차고도 남음).
const LOG_TAIL_REPLY_CHARS = 3500; // 채널 길이 한도.

const buildLogTail = async (argRaw: string): Promise<string> => {
  try {
    const n = Math.min(Math.max(parseInt(argRaw.trim(), 10) || 40, 1), LOG_TAIL_MAX_LINES);
    const { open, stat } = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const d = new Date();
    const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const file = pathMod.join(getPaths().home, "logs", `daemon-${ymd}.log`);
    const size = (await stat(file)).size;
    const readFrom = Math.max(0, size - LOG_TAIL_READ_BYTES);
    const len = size - readFrom;
    const fh = await open(file, "r");
    let chunk: string;
    try {
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, readFrom);
      chunk = buf.toString("utf8");
    } finally {
      await fh.close();
    }
    // 앞이 잘린 첫 줄은 버린다(파일 처음부터 읽은 게 아니면).
    const all = chunk.split(/\r?\n/).filter((l) => l !== "");
    const lines = (readFrom > 0 ? all.slice(1) : all).slice(-n);
    const { redactSecrets } = await import("./core/outbound-sanitize.js");
    const { sanitizeLogTail } = await import("./core/log-sanitize.js");
    const { out, dropped } = sanitizeLogTail(lines);
    const full = redactSecrets(out.join("\n"));
    // 3500자 한도로 앞에서 자른다 — 자른 뒤 **실제로 남은 줄 수**를 세서 헤더에 쓴다.
    const body = full.length > LOG_TAIL_REPLY_CHARS ? full.slice(-LOG_TAIL_REPLY_CHARS) : full;
    const truncated = body.length < full.length;
    // 잘린 첫 줄은 파편이라 버린다(헤더의 줄 수와 화면이 어긋나지 않게).
    const shown = truncated ? body.slice(body.indexOf("\n") + 1) : body;
    const shownLines = shown === "" ? 0 : shown.split("\n").length;
    // 헤더는 «표시 · (잘림) — 파일» 칸을 잇는 상태 줄이다 — 칸마다 키 하나(값은 자리표시자).
    const shownCell = translate(shownLines === 1 ? "srv.logs.shown.one" : "srv.logs.shown.other", { date: ymd, count: shownLines });
    const cutCell = truncated ? ` ${translate("srv.logs.cut", { requested: n, cut: out.length - shownLines })}` : "";
    const kb = Math.round(size / 1024);
    const fileCell = translate(readFrom > 0 ? "srv.logs.fileTail" : "srv.logs.file", { kb });
    const omitted =
      dropped > 0
        ? translate(dropped === 1 ? "srv.logs.omittedCount.one" : "srv.logs.omittedCount.other", { count: dropped })
        : translate("srv.logs.omitted");
    return `${shownCell}${cutCell} — ${fileCell}\n${omitted}\n\n\`\`\`\n${shown}\n\`\`\``;
  } catch (e) {
    return translate("srv.logs.readFailed", { error: e instanceof Error ? e.message : String(e) });
  }
};



// 진행 중 메인 채널 턴의 AbortController 레지스트리 (threadKey → turnAc). enqueueThreadTurn 이
// thread 별 직렬화하므로 thread 당 최대 1개. /stop(아웃오브밴드)이 여기서 turnAc 를 찾아 abort =
// 클로드코드식 인터럽트(옵션 c). 재시작 정직(메모리 레지스트리, 영속 0). 어댑터 분기 0(LLM-agnostic).
// ★2026-08-01: 값이 AbortController 하나였는데, 그러면 **누구에게 알려야 하는지**를 모른다.
//  위 "재시작 정직" 은 주석에만 있었고 실제로는 아무도 안 알렸다 — 실사고(A5): 배포 재시작이
//  진행 중이던 claude 턴을 죽였고 사용자는 그냥 답이 안 오는 걸로 겪었다(7분 무응답 신고).
//  통지 좌표를 같이 들고 다녀야 shutdown 이 정직해질 수 있다. 자매 레지스트리를 하나 더 만들면
//  둘이 어긋나므로(손목록 병) 값에 담는다.
interface InflightTurn {
  readonly ac: AbortController;
  readonly channel: ChannelName;
  readonly target: string | null;
  /** 슬래시 명령(`/compact`) — 잡을 띄우지 않으므로 `/stop` 이 이 세션의 잡까지 끊지 않는다. */
  readonly command?: true;
  /** 이 턴에 끼워 넣은(steer) 사용자 메시지 수 — `/stop` 답이 «함께 버렸다» 고 알린다(2026-10-06). */
  steered?: number;
}
const inflightTurns = new Map<string, InflightTurn>();

// 관측 심에 **Map 자신을 보는 getter** 를 꽂는다(사본 0 — inflight-turns.ts 주석 참조).
// ★직렬화 밖 턴(엔드포인트 등)까지 **합쳐서** 답한다 — 둘 중 하나만 세면 `/health` 가
//  "지금 재시작해도 안전" 이라고 거짓말한다(2026-08-01 엔드포인트 응답 유실).
setInflightTurnReporter({
  count: () => inflightTurns.size + listExternalTurns().length,
  keys: () => [...inflightTurns.keys(), ...listExternalTurns().map(([k]) => k)],
});

// mid-turn steering (ADR 2026-07-16-midturn-steering §5) — 진행 중 턴에 새 사용자 메시지를
// "다음 model-call 경계에서 append"(손실 0)하기 위한 turn 별 SteeringChannel 레지스트리
// (inflightTurns 자매 — threadKey → SteeringChannel, thread 당 최대 1개). 핸들러가 turn 시작 시
// 생성·등록, finally 에서 close+삭제. 개입점(serializedHandler)이 진행 턴 있으면 여기로 push.
const steeringChannels = new Map<string, SteeringChannel>();
// ★feature flag — mid-turn steering. ADR §안전은 처음에 "기본 off"(라이브 대공사 안전)였으나,
// 3어댑터 구현(P1a codex/P1b openai/P1c claude) + 작업중 조기-OFF 버그픽스(2026-07-20)까지
// 검증돼 **기본 on 으로 승격**(2026-07-20). opt-out = `STEERING_ENABLED=0`(그때만 개입점 no-op·
// steeringCh 미생성·route input 미주입 = **현행 큐 바이트 동일**, 회귀 0 하드게이트 유지).
const STEERING_ENABLED = process.env.STEERING_ENABLED !== "0";

// 인바운드 첨부 → 영속용 참조 메타(base64 아님). 실제 바이트는 이미 <attachmentsDir>/<rel> 파일로
// 저장돼 있어, 대시보드가 rel 로 서빙 엔드포인트를 통해 렌더(새로고침·과거 이력 보존). rel 은
// attachmentsDir 기준 상대경로 — 그 밖(절대·상위)이면 스킵(path traversal 방어 + 서빙 키 정합).
const attachmentsMeta = (
  atts: IncomingMessage["attachments"],
): Array<{ rel: string; mime: string; name: string; kind: string; bytes?: number }> => {
  if (atts === undefined || atts.length === 0) return [];
  const dir = getPaths().attachmentsDir;
  const out: Array<{ rel: string; mime: string; name: string; kind: string; bytes?: number }> = [];
  for (const a of atts) {
    const rel = path.relative(dir, a.path);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue; // dir 밖 = 스킵.
    out.push({
      rel: rel.split(path.sep).join("/"), // URL 경로 정규화(윈도우 \ → /).
      mime: a.mimeType,
      name: a.filename,
      kind: a.kind,
      bytes: a.bytes,
    });
  }
  return out;
};

// 인바운드 echo 발행 — 대시보드 낙관적 "대기 중" 버블 승격 신호(js/sse.js 가 correlationId 로
// 매칭해 클리어). handler(in-band) 정상 경로와 serializedHandler 의 out-of-band 슬래시
// (/restart, /stop, /update — 직렬 큐를 건너뛰어 handler 를 아예 호출하지 않음) 양쪽이
// 이 헬퍼로 **배타적으로** 1회씩만 호출한다(이중발행 0). 합성(synthetic) turn 은 항상 스킵
// (버그 트레이스 2026-07-16: out-of-band 분기가 이 echo 를 안 내보내 /stop 후 "대기 중"
// 버블이 클리어 신호를 못 받아 스턱 — [[project_dashboard_multisession]] 인접 갭).
const publishInboundEcho = (
  msg: {
    synthetic?: boolean;
    channel: string;
    threadKey: string;
    text: string;
    attachments?: IncomingMessage["attachments"];
    correlationId?: string;
    nextRequest?: IncomingMessage["nextRequest"];
    channelMessageRef?: IncomingMessage["channelMessageRef"];
    replyToText?: string;
    replyToRef?: IncomingMessage["replyToRef"];
    replyToAt?: number;
    receivedAt?: number;
  },
  /** `ephemeral: true` = 발행은 하되 **적재는 안 한다**(event-persist 가 판정). */
  opts?: { ephemeral?: boolean },
): void => {
  // ★합성 턴도 **발행은 한다 — 텍스트 없이** (2026-08-13, 사용자: "매니저가 일을 끝내고
  //  메인이 정리하는 시점이 딱 빈 공간인 느낌"). 종전엔 통째로 `return` 이었다.
  //
  //  스킵의 의도는 옳았다(스캐폴딩 텍스트가 "나(user)" 버블로 새면 안 된다). 문제는 그
  //  하나의 이벤트가 **두 가지 일**을 하고 있었다는 것 — ①버블을 그린다 ②진행 표시를 켠다.
  //  버블을 막으려고 이벤트를 통째로 끄니 진행 표시까지 같이 꺼졌고, 매니저가 끝나고 메인이
  //  결과를 맥락 입혀 정리하는 **가장 긴 구간**이 화면상 완전한 공백이 됐다(사용자 버블도
  //  없고 작업중도 없고, 결과가 뜰 때까지 아무것도 안 바뀜).
  //
  //  그래서 신호를 가른다: `synthetic: true` + **text 미포함**으로 발행한다. 텍스트가 아예
  //  없으므로 순진한 소비자도 스캐폴딩을 흘릴 수 없고(막는 방식이 표식이 아니라 **부재**다
  //  — 표식은 안 보는 소비자가 뚫지만 없는 값은 못 그린다), 대시보드는 이 표식으로
  //  "그리지 말고 켜기만" 을 안다.
  const inAttachments = attachmentsMeta(msg.attachments);
  if (msg.synthetic === true) {
    bus.publish({
      type: "channel.message.in",
      ts: Date.now(),
      payload: {
        channel: msg.channel,
        threadKey: msg.threadKey,
        synthetic: true,
        // 무엇 때문에 도는지 한 마디 — 진행 표시가 "왜" 를 같이 말할 수 있게.
        reason: "결과 정리 중",
      },
    });
    return;
  }
  const replyTo = replyPreviewOf(msg, (id) => chatRowCoords(msg.threadKey, id));
  bus.publish({
    type: "channel.message.in",
    ts: Date.now(),
    payload: {
      channel: msg.channel,
      threadKey: msg.threadKey,
      text: msg.text.slice(0, EVENT_TEXT_MAX),
      ...(msg.nextRequest ? { nextRequest: true } : {}),
      // 채널 메시지 id(텔레그램 등) — 적재가 이 행에 묶어, 나중에 이 메시지에 단 답글이 원문을 정확히 짚는다(2026-10-19).
      ...channelRefsField(msg.channel, msg.channelMessageRef),
      // 답글 표시(2026-10-23) — 카드 위 «↩ 원문 앞부분» 의 재료. 화면과 대화 기록(`chat_log.data.replyTo`)에만 간다(모델 무관).
      ...(replyTo !== undefined ? { replyTo } : {}),
      // 휘발성 표식 — 발행은 그대로(버블 승격·진행 표시 살아있음), 적재만 안 한다.
      ...(opts?.ephemeral === true ? { ephemeral: true } : {}),
      ...(inAttachments.length > 0 ? { attachments: inAttachments } : {}),
      // 큐-취소(ADR 2026-07-15) — echo 에 correlationId 를 실어 대시보드가 낙관적
      // "대기 중" 버블 승격을 텍스트 대신 id 로 정확 매칭(동일 텍스트 오매칭 해소).
      // additive — 미부여(텔레그램 등)면 미포함 → 대시보드 텍스트-매칭 폴백(회귀 0).
      ...(msg.correlationId !== undefined && msg.correlationId !== ""
        ? { correlationId: msg.correlationId }
        : {}),
      // 채널이 받은 시각(2026-11-24) — 발행 시각(`ts`)과 다르다(줄에 섰거나 묶였던 메시지는 늦게 발행된다). 실시간 구독자용이고
      //  적재엔 안 간다(`event-persist` 는 이 이벤트를 선별 필드로만 적재). 소비처: computer-use 의 Esc 잠금 해제(«Esc 뒤에 받은 메시지»).
      ...(typeof msg.receivedAt === "number" ? { receivedAt: msg.receivedAt } : {}),
    },
  });
};

/**
 * egress fan-out — 해석된 좌표로 배달. 한 채널 실패가 다른 채널·인입 응답을 무르지 않게 격리.
 *
 * ★성공 경로와 실패 경로가 **둘 다** 부른다. 종전엔 성공 경로에만 있어서, 턴이 실패하면
 *  텔레그램 쪽엔 "입력 중이더니 아무 말 없음"만 남았다(인바운드는 에러 메시지가 가는데
 *  egress 는 안 갔다 — 활동 표시가 붙으면 그 비대칭이 유령 신호가 된다).
 */
const fanOutEgress = async (
  targets: EgressTarget[],
  text: string,
  bus: EventBus,
  originThreadKey?: string,
  /**
   * 이 사본의 **원본 송신 이벤트 좌표**(2026-10-25) — 있으면 사본의 채널 메시지 id 가 그 원본 행에 묶여, 사본에 단 답글도 원문을 짚는다.
   *  원본 발행이 돌려준 값을 그대로 넘긴다(`publishReplyOut`·`replyCommand`). 같은 글의 원본 행이 없는 사본(멈춤 안내)은 안 넘긴다.
   */
  copyOf?: OutCoords,
): Promise<void> => {
  // 타 채널 사본은 기존 라벨 정책을 유지한다. 텔레그램만 자기 송신 경계에서 새 기준(기본 세션 포함)을 적용한다.
  let prefix = "";
  try { prefix = egressSourcePrefix(originThreadKey, getThreadName(originThreadKey ?? "")); } catch { /* 라벨 실패는 배달을 막지 않는다 */ }
  for (const t of targets) {
    try {
      await deliverOutbound({
        channel: t.channel,
        // 좌표는 턴 시작에 이미 해석됐다(기본 좌표까지) — 표시와 배달이 같은 값을 쓴다.
        // null 이면(해석 실패) deliverOutbound 가 한 번 더 시도한다.
        target: t.target,
        text: prefix + text,
        ...(originThreadKey !== undefined ? { labelSession: originThreadKey } : {}),
        bus,
        // ★이 복사본도 **어느 세션이 낸 말인지**는 안다 (2026-08-11 실사고). 표시
        //  (observeThreadKey)는 그대로 두고 귀속만 싣는다 — 안 실으면 사용자가 텔레그램에서
        //  이 답에 답장했을 때 원래 세션을 못 찾아 공통 세션으로 떨어진다.
        originThreadKey,
        // ★이 배달은 **이미 인입 채널에 기록된 말의 사본**이다 — 적재는 원본 한 줄만.
        copyOfRecorded: true,
        ...(copyOf !== undefined ? { copyOf } : {}),
      });
    } catch (e) {
      console.error(
        `egress fan-out to "${t.channel}" failed (인입 응답은 정상):`,
        e instanceof Error ? e.message : String(e),
      );
    }
  }
};


const maybeSuggestNextMessage = (
  msg: IncomingMessage,
  suggestion: string | undefined,
): void => {
  try {
    if (suggestion === undefined || suggestion === "") return;
    if (!shouldSuggestForThread(msg.threadKey)) return;
    if (!readSuggestionSettings().enabled) return;
    publishSuggestion(msg.threadKey, suggestion, { elapsedMs: 0 });
  } catch (e) {
    // 제안 실패가 턴에 영향을 주면 안 된다 — 이미 답은 나갔다. 로그만(조용한 실패 금지).
    console.warn(
      `next-message-suggestion 실패(무해): ${e instanceof Error ? e.message : String(e)}`,
    );
  }
};

/** 이 턴의 답을 «함께 보낼» 좌표 — 서버 설정 ∪ 메시지가 실어온 것(보내는 쪽이 `noEgress` 로 끌 수 있다). 근거는 핸들러의 egress 주석. */
const resolveTurnEgress = (msg: Parameters<typeof resolveTurnEgressTargets>[0]): ReturnType<typeof resolveTurnEgressTargets> =>
  resolveTurnEgressTargets(msg, () => readEgressChannels(), {
    getOutbound: getChannelOutbound,
    getSessionMeta: (threadKey) =>
      getSessionChannelMeta(SESSION_STORAGE_CHANNEL, threadKey),
  });

const handler: MessageHandler = withTurnSettle(async (msg, mark) => {
  // ★인증값은 **입구에서** 따라간다 (2026-09-29 전체 검토) — `runRegionA` 입구만으로는 그보다 먼저 자격을 읽는 곳
  //  (라우터의 모델 풀 조립·`/compact`)이 재발급 전 값을 봤다. 바뀐 자격의 쉼도 여기서 같이 풀린다.
  followHomeCredentials();
  // 내부 기원 합성 turn(매니저 done 재주입 등)은 인바운드 관측 발행을 스킵 — 합성 텍스트는
  // 내부 스캐폴딩(buildCompletionPrompt)이라 대시보드 chat_log 에 "나(user)"로 새면 안 된다.
  // 라우팅·발송 등 나머지 처리는 실 인바운드와 동일. 아웃바운드 관측은 아래 성공분기 단일 발행.
  // ★휘발성 명령은 **인바운드도** 안 남긴다 (2026-08-23 적대 검토 D-2). 종전엔 응답만
  //  건너뛰어 절반만 휘발했다 — 답은 사라지는데 명령은 남아 대화 기록에 *답 없는 명령
  //  버블*이 됐다. 판정은 `isEphemeralCommandText` 한 곳(command-registry).
  //
  // ★그런데 **발행을 끄면 안 된다** (2026-08-23 2라운드 E3). 이 이벤트는 기록만 하는 게
  //  아니라 대시보드의 낙관 버블 승격(correlationId)·진행 표시·에러 클리어까지 켠다 —
  //  통째로 끄면 사용자가 친 명령이 "대기 중" 버블로 **영구히 굳는다**(2026-07-16 `/stop`
  //  사고와 같은 기제, 바로 아래 주석이 그 사고를 적어둔 자리다). 그래서 **발행은 하고,
  //  표식만 단다** — `event-persist` 가 그 표식을 보고 적재만 건너뛴다. 안 남기는 판단은
  //  한 곳(저장 계층)에 있고, 여기선 그 성질을 말하기만 한다.
  publishInboundEcho(msg, { ephemeral: isEphemeralCommandText(msg.text) });
  const trimmed = msg.text.trim();
  // ★세션-정체성 저장 채널(채널/세션 분리 ADR 2026-07-15, QA BLOCKER 후속) — 슬래시 핸들러가
  // route() 정규화와 **동일 키**로 세션-정체성(resume/context boundary/model override/summary)
  // 을 read/write 하도록 canonical 채널을 산출한다. 텔레그램 정규화 turn(msg.channel=telegram,
  // msg.threadKey=dashboard:default)이면 SESSION_STORAGE_CHANNEL(http-bridge) → route 가 쓰는
  // 실세션 행 명중. 내부 파생/레거시 스레드면 msg.channel 그대로(회귀 0). 표시·응답·관측은
  // msg.channel(실채널) 유지 — 정체성/표시 2분리(§D3).
  const sidChannel = canonicalSessionChannel(msg.threadKey, msg.channel);
  // V7.3 — 영역 A(LLM) 로 넘길 실효 텍스트. 사용자 정의 슬래시 매크로 매치 시
  // 확장된 prompt 로 교체 (기본 = 원본). 채널 입구 단일 지점 = LLM-agnostic.
  let effectiveText = msg.text;
  // `/clear` — 컨텍스트 초기화. LLM-agnostic 이어야 하므로 세 어댑터를 모두 끊는다:
  // clearSessionContext(claude resume 끊기) → setContextBoundary(codex/openai 는 세션 대신 매 턴
  // 히스토리 재전송 → 이 ts 이전 턴 컷) → clearThreadSummary(codex 롤링 요약 드롭). 순서 고정.
  // 채널 무관 단일 지점(원칙 4). command-registry expandCommand(파일 매크로) 앞이라 커스텀
  // 매크로가 이 이름을 가릴 수 없다.
  //
  // ★사고와 그 뒤 (2026-08-20). 사용자 신고: "/clear 하니까 세션이 날아간다". 원인은 `/clear`
  //  가 `deleteSession` 을 불러 `threads` 행을 통째로 지운 것 — **대화 이름과 탭까지** 없앴다.
  //  근거 주석은 "이 세션의 모든 상태 초기화(사용자 결정 2026-05-28)" 였는데, 그때는 세션이
  //  하나뿐이라 지울 이름도 탭도 없었다. 멀티세션(2026-07-15)이 들어오며 같은 코드의 의미가
  //  조용히 바뀌었다 — **결정이 아니라 전제가 늙었다.**
  //  1차 수정은 `/clear`(맥락만)와 `/reset`(세션까지)로 갈랐는데, 사용자 판정은 **`/reset` 을
  //  빼자** 였다("/reset 도 /clear 랑 같은데"). 맞다 — 맥락이 다 지워지고 나면 남는 차이는
  //  이름·모델 override·탭뿐이고, 그걸 **명령 한 줄로 되돌릴 수 없게 지우는 것**은 이 레포의
  //  유지 철학(정리≠삭제)과 반대다. 대화를 치우고 싶으면 **보관**(archive)이 있다.
  if (trimmed === "/clear") {
    mark.kind = "cleared";
    // 세 걸음(이어가기 끊기 → 경계 → 요약 삭제)은 한 함수다 — 스케줄 이력 정책과 같이 쓴다.
    const had = resetThreadContext(sidChannel, msg.threadKey);
    await replyCommand(
      msg,
      // ★"세션은 그대로" 라고만 하면 **다음에 뭘 해야 하는지**를 안 준다 (2026-08-22 신고).
      //  실제로 세션을 없애려던 사용자가 `/clear` 를 쓰고, 안 없어지니 같은 이름으로 새로
      //  만들어 목록에 중복이 남았다. 여기가 그 갈림길이므로 대안을 같은 줄에 둔다.
      translate(had ? "srv.clear.done" : "srv.clear.nothing"),
    );
    return;
  }
  // `/agents` — 진행 중인 백그라운드 작업(매니저+서브에이전트) 요약. 채널 입구 fast-path
  // (LLM 턴 0, 즉답·무료·결정적). 서브·매니저 통합 잡 모델(kind) 기반 — listJobs 단일 소스.
  // 원칙 4: 상태 조회를 모델에게 안 시킴(원칙 1 슈퍼셋의 사용자-driven 갈래).
  if (trimmed === "/agents") {
    const running = listJobs({ runningOnly: true });
    if (running.length === 0) {
      await replyCommand(msg, translate("srv.agents.none"));
      return;
    }
    const now = Date.now();
    // 경과 문구는 `core/format-duration` 한 곳에서 — 종전엔 여기·정체 보고·그 로그가 각자
    // 분 단위 나눗셈을 했고, 그러면 한 곳만 늙는다(`reset-time-is-readable` 가 잡으려던 바로
    // 그 부류). 시간 단위도 여기서 같이 얻는다(2시간짜리 잡이 "125분째" 로 보이던 것).
    const fmtElapsed = (startedAt: number): string => translate("srv.agents.elapsed", { elapsed: formatDuration(now - startedAt) });
    // 최신 먼저(listJobs 가 startedAt 내림차순). 매니저/서브 구분 라벨.
    const lines = running.map((j) => {
      // ★아이콘은 **카탈로그에서** (2026-09-10 사용자: *"코드에 박힌 걸 빼면 되지 않을까"*).
      //  이모지가 이미 로케일에 있어 `<home>/locales/<lang>.json` 으로 덮을 수 있는데
      //  잡 아이콘만 코드에 박혀 그것만 못 바꿨다. `translate` 는 키 부재 시 키를 그대로
      //  돌려주므로(옛 배포본·반쯤 번역된 파일) 폴백을 둔다 — 글자가 키 이름이 되면 안 된다.
      const iconKey = j.kind === "agent" ? "job.kind.agent.icon" : "job.kind.worker.icon";
      const iconT = translate(iconKey);
      const icon = iconT !== iconKey ? iconT : j.kind === "agent" ? "🤖" : "🎖️";
      const kindLabel = translate(j.kind === "agent" ? "srv.agents.kind.agent" : "srv.agents.kind.worker");
      const name = j.kind === "agent" ? (j.agentName ?? j.label) : j.label;
      // 모델 티어 표시(low/mid/high 등) — 매니저·서브 공통. modelTier 있고 default/빈값 아닐 때만.
      const tier =
        j.modelTier !== undefined &&
        j.modelTier !== "" &&
        String(j.modelTier).toLowerCase() !== "default"
          ? ` · ${j.modelTier}`
          : "";
      // ★지금 뭘 하고 있는지 한 줄 더 (2026-08-23). 점검은 조용한 잡에만 나가므로
      //  "잘 돌고 있나?" 가 궁금한 순간엔 통지가 없다 — 그때 답이 여기 있어야 한다.
      //  점검이 쓰는 것과 **같은 증거**를 읽는다(계측 중복 0).
      const act = getJobActivity(j.jobId);
      const doing =
        act === undefined
          ? ""
          : act.inFlight.length > 0
            ? `\n   └ ${act.inFlight
                .map((f) => translate("srv.agents.toolFor", { tool: f.tool, elapsed: formatDuration(now - f.since) }))
                .join(", ")}`
            : `\n   └ ${translate("srv.agents.lastActivity", { elapsed: formatDuration(now - act.lastActivityAt) })}`;
      return `${icon} ${kindLabel} \`${name}\`${tier} — ${fmtElapsed(j.startedAt)}${doing}`;
    });
    await replyCommand(msg,
      `${translate(running.length === 1 ? "srv.agents.header.one" : "srv.agents.header.other", { count: running.length })}\n\n${lines.join("\n")}`,
    );
    return;
  }
  // 주: `/restart` 는 serializedHandler 에서 enqueueThreadTurn 큐를 건너뛰고 아웃오브밴드로
  // 처리된다(멈춘 턴에 막히지 않게). 여기 in-band 핸들러까지 도달하는 일은 없다(serialized
  // 분기가 선점). 단일 재시작 진실 소스 = restartDaemon() (아래 정의).
  // `/model` — Claude Code 슈퍼셋: 세션별 메인 모델 override. 채널 입구에서 처리
  // (원칙 4: 모델 슬래시 처리 안 시킴).
  // 결정노트 2026-05-27-region-unification §gap "메인 모델 동적 전환"의 사용자-driven 갈래.
  if (trimmed === "/model" || trimmed.startsWith("/model ")) {
    const args = trimmed === "/model" ? "" : trimmed.slice("/model ".length).trim();
    if (await handleModelMenu(msg, args)) return;
    if (args === "reset") {
      const had = clearSessionModelOverride(sidChannel, msg.threadKey, "command");
      await replyCommand(msg,
        translate(had ? "srv.model.resetDone" : "srv.model.resetNone"),
      );
      return;
    }
    // 직접 지정(raw) 경로는 `model-command.ts` 로 옮겼다(2026-12-04 — 동작 불변, 실제 입구를 회귀가 부를 수 있게).
    await handleModelRawCommand(msg, args, sidChannel);
    return;
  }
  // `/models` (복수) — 모델 프로파일 *목록 표시*. `/model`(단수, 설정)과 짝. 읽기 전용·
  // LLM-agnostic(순수 텍스트, prompt_options 아님)·채널 무관 단일 지점(원칙 2·4). 홈은
  // loadModelProfiles 가 getPaths().settings 로 자동 사용, cwd(기본)는 프로젝트 스코프 병합.
  // 렌더는 순수 함수(models-command)로 위임 — 격리 테스트 가능. args 는 무시(정보 조회).
  if (trimmed === "/models" || trimmed.startsWith("/models ")) {
    const userProfiles = loadModelProfiles();
    // ★설정이 0개면 런타임이 실제로 쓰는 것(빌트인 자동 조립)을 보여준다 (2026-08-13).
    //  종전엔 "프로파일 없음 + 레거시 env 안내"만 나와, 정작 그 순간 답하고 있는 모델을
    //  `/models` 로는 알 수 없었다(화면과 실행이 갈림).
    const builtin = Object.keys(userProfiles).length === 0;
    const profiles = builtin ? builtinModelProfiles() : userProfiles;
    const defaultName = effectiveDefaultProfileName();
    const sessionOverride = getSessionModelOverride(sidChannel, msg.threadKey);
    const overrideNote = sessionOverride !== null ? unresolvedOverrideNote(sessionOverride) : "";
    await replyCommand(
      msg,
      (overrideNote === "" ? "" : `${overrideNote}\n\n`) +
      renderModelProfiles(
        profiles,
        sessionOverride,
        defaultName,
        process.env,
        builtin,
        // ★조회는 모듈에 있다 — 여기 인라인으로 두면 그 배선을 재려고 데몬을 띄워야 한다.
        modelCapsFor,
        // «빠름» 을 **실제로 싣는 자리**만 대가를 적는다 — 판정은 런타임과 같은 함수다
        // (사용자 정의 provider 도 claude 어댑터를 타고, ollama·google 은 openai 어댑터로
        //  오지만 그 손잡이가 없다). 클로저로 여기서 다시 조립하면 운반과 표시가 갈린다.
        speedCostKeyFor,
      ),
    );
    return;
  }
  // `/providers [이름] [검색어]` — 붙은 provider 와 그들이 주는 모델 (2026-09-02).
  // ★`/models`(내가 설정한 프로파일)의 짝이다. 종전엔 카탈로그를 부팅·매시 받아두고도
  //  그걸 읽는 곳이 비서의 도구뿐이라, 사용자는 «무슨 모델이 있는지» 볼 곳이 없었다.
  // ★조립은 여기, 판단은 렌더에. provider 이름을 코드에 적지 않는다 — 카탈로그 키와
  //  `listProviderNames()` 에서 파생시킨다(원칙 2: 새 provider 가 저절로 나타난다).
  if (trimmed === "/providers" || trimmed.startsWith("/providers ")) {
    const byProvider = new Map<string, string[]>();
    for (const key of catalogModelKeys()) {
      const at = key.indexOf(":");
      if (at <= 0) continue;
      const p = key.slice(0, at);
      const list = byProvider.get(p);
      if (list === undefined) byProvider.set(p, [key.slice(at + 1)]);
      else list.push(key.slice(at + 1));
    }
    // ★설정된 것 ∪ 카탈로그가 답한 것 — 설정했는데 0개인 provider 도 **보여준다**.
    //  안 보여주면 "왜 내 openrouter 가 없지" 에 답할 길이 없다(빈손이 곧 진단이다).
    const names = [...new Set([...listProviderNames(), ...byProvider.keys()])].sort();
    await replyCommand(
      msg,
      renderProviders(
        names.map((name) => ({
          name,
          models: byProvider.get(name) ?? [],
          authed: providerAuthAvailable(name),
          external: isExecutorId(resolveProviderConn(name)?.adapter ?? ""),
        })),
        trimmed.slice("/providers".length),
        modelCapsFor,
      ),
    );
    return;
  }

  // 슬래시 명령은 채널 입구에서 파싱 (원칙 4 다채널 단일 인격, 원칙: 모델에게
  // 슬래시 처리 시키지 않는다). 첫 토큰 = 명령, 나머지 = args.
  if (trimmed.startsWith("/")) {
    // ★파서는 하나다 — 휘발성 판정(`isEphemeralCommandText`)이 같은 함수를 쓴다.
    //  여기서 손으로 가르면 그 판정과 갈리고, 갈리면 명령과 답 중 한쪽만 사라진다.
    const { cmd, args } = parseSlashCommand(trimmed);
    // 명령 **본문**은 `core/entry/slash-commands.ts` 에 있다(구조 감사 ③). 여기 남는 건
    // 조건과 폴스루뿐이고, 문맥은 한 벌로 만들어 넘긴다.
    const slashCtx = { msg, args, trimmed, sidChannel };

    if (cmd === "/memo") {
      await handleMemo(slashCtx);
      return;
    }

    if (cmd === "/forget") {
      await handleForget(slashCtx);
      return;
    }

    if (cmd === "/memos") {
      await handleMemos(slashCtx);
      return;
    }

    if (cmd === "/schedule") {
      await handleSchedule(slashCtx);
      return;
    }

    // ── /sessions — 채널 대화방을 어느 세션에 묶을지 (2026-07-28) ────────────────
    // 세션 셀렉터가 없는 채널(텔레그램·CLI)용. 대시보드 탭과 같은 일을 하되 **서버에**
    // 기억하므로 재시작·기기교체와 무관하게 유지된다. LLM 미경유(결정론) — 슬래시는
    // 모델에게 시키지 않는다는 기존 원칙 그대로.
    // 채널 무관: 텔레그램 전용이 아니라 channelAddress 를 가진 모든 채널에서 동작한다.
    if (cmd === "/sessions") {
      await handleSessions(slashCtx);
      return;
    }

    // ── /fork — 지금 대화를 여기서 갈라 새 대화로(2026-10-15). 본문은 slash-commands.ts.
    if (cmd === "/fork") {
      await handleFork(slashCtx);
      return;
    }

    // ── /cooldown — 백엔드 쿨다운 조회·해제 (2026-07-28) ─────────────────────────
    // 쿨다운은 "호출 성공 시" 풀리는데 쿨다운 중엔 그 백엔드를 안 부르므로 스스로는 안 풀린다.
    // 재인증·요금제 변경처럼 **전제가 바뀐 경우**를 위한 명시적 해제 수단(LLM 미경유).
    // 수동 압축 (2026-07-29) — /clear 가 "다 버림"이면 이건 "요약해서 보존".
    // 자동 압축과 같은 경로·같은 규칙(최근 턴은 안 접는다). codex 히스토리 전용 —
    // claude/openai 는 SDK 가 자기 컨텍스트를 관리하므로 대상이 아니다(정직 고지).
    if (cmd === "/compact") {
      // ★진행 중 작업으로 등록한다 (2026-09-29). 앞선 요약이 끝나길 기다리는 동안 이 대화의
      //  큐가 막히는데, 등록이 없으면 `/stop` 이 «진행 중인 작업이 없어요» 로 답하고
      //  재시작 안전 판정(`/health`)도 0건으로 셌다.
      const compactEntry: InflightTurn = {
        ac: new AbortController(),
        channel: msg.channel,
        target: msg.channelAddress ?? null,
        command: true,
      };
      inflightTurns.set(msg.threadKey, compactEntry);
      try {
        await handleCompact({ ...slashCtx, signal: compactEntry.ac.signal });
      } finally {
        if (inflightTurns.get(msg.threadKey) === compactEntry) inflightTurns.delete(msg.threadKey);
      }
      return;
    }

    if (cmd === "/cooldown") {
      await handleCooldown(slashCtx);
      return;
    }

    if (cmd === "/plugins") {
      await handlePlugins(slashCtx);
      return;
    }

    if (cmd === "/status") {
      await handleStatus(slashCtx);
      return;
    }

    // `/project …` 과 사용자 정의 슬래시(전역 커맨드 파일 · 이 대화에 연결한 프로젝트의 커맨드) — 판단·응답은
    // `dispatchCommandSlash` 한 곳(동작 검사가 닿는 자리). 프롬프트형은 펼친 글로 아래 비서 턴에, 실행형은 셸로.
    // 미발견이면 원문 그대로 fall-through (기존 동작).
    const dispatched = await dispatchCommandSlash(slashCtx, cmd);
    if (dispatched.kind === "handled") return;
    if (dispatched.kind === "prompt") effectiveText = dispatched.text;
  }
  mark.kind = "model";
  // V7.4.a — UserPromptSubmit 훅 (데몬에서 강제, 채널 입구 단일 지점 = LLM-agnostic).
  // 슬래시 확장 후의 실효 prompt 기준. exit 2 → 차단, exit 0 stdout → 컨텍스트 prepend.
  // hook 0개면 오버헤드 0. hook 실패는 격리 (데몬 생존, 원칙 3).
  // ★훅을 기다리는 동안에도 `/stop` 이 이 턴에 닿는다 (2026-10-23, 설계 2026-10-22-limit-auto-resume §3.10) — 종전엔 훅 뒤에야 «진행 중» 으로
  //  등록돼, 그 사이 `/stop` 은 «진행 중 없음» 으로 답하고 턴은 그대로 모델을 불렀다. 훅 뒤 등록까지는 await 가 없다(끼어들 틈 없음).
  const { value: hookOut, stopped: stoppedWhileStarting } = await awaitWhileStarting(msg.threadKey, () =>
    runUserPromptSubmitHooks({
      prompt: effectiveText,
      cwd: process.cwd(),
      channel: msg.channel,
      threadKey: msg.threadKey,
    }),
  );
  // 멈춤 요청이 **훅 차단 판정보다 먼저**다 — 사용자가 먼저 멈췄으니 차단 안내도 안 나간다. 등록된 턴의 `/stop` 과 같은 출구:
  //  egress 에 «멈춤» · 실패 표식 없음 · 모델 호출 0(`/stop` 답은 `/stop` 이 이미 냈다).
  if (stoppedWhileStarting) {
    mark.kind = "stopped";
    // 멈춘 요청 몫의 직전 질문·회수 안내도 여기서 끝난다 — 안 꺼내면 다음 요청이 받는다(모델까지 간 요청의 취소와 같은 결과).
    takeOnceNotices({ threadKey: turnSessionOf(msg), ...(msg.promptAnswer !== undefined ? { answersPrompt: true as const } : {}), ...(msg.recoveryNotice !== undefined ? { recoveryNotice: msg.recoveryNotice } : {}), ...(msg.reportDefault === "omit" ? { reportOmittable: true as const } : {}) });
    await fanOutEgress(await resolveTurnEgress(msg), STOPPED_NOTICE(), bus, msg.threadKey);
    return;
  }
  if (hookOut.block) {
    releaseUnstarted(msg);
    // 실패 표식 — 완료 턴이 차단되면 결과가 전해지지 않았다(raw 안전망이 대신 보낸다).
    await replyCommand(msg, translate("srv.turn.hookBlocked", { reason: hookOut.blockReason ?? "" }), { turnFailed: true });
    return;
  }
  // 끼워넣기 재주입의 질문 카드는 훅이 본 뒤에 붙인다 — 훅은 새 턴과 같이 사용자 글만 받는다.
  if (msg.textWithCards !== undefined) effectiveText = msg.textWithCards;
  if (hookOut.additionalContext.length > 0) {
    effectiveText = `${hookOut.additionalContext}\n\n${effectiveText}`;
  }
  // 답글 인용 주입 (채널 무관 단일 지점 = LLM-agnostic, claude·codex 동일). 채널이
  // reply_to 원문을 실으면(telegram) "어느 메시지에 이어가는지"를 LLM 에 명시 —
  // 지시어("이거 이어서") 의 대상 모호성 해소. 미설정 채널(cli·http-bridge)은 무영향.
  // 슬래시 확장·훅 처리 후라 덮어쓰임 0. input.text 에 들어가 user turn 으로 persist.
  effectiveText = withPromptAnswer(withReplyQuote(effectiveText, msg.replyToText, replyQuoteRefOf(msg)), msg.promptAnswer);
  // 턴 AbortController — idle(1층, region 어댑터 createIdleTimer)·외부 cancel 경로용.
  // signal 을 route→runRegionA→어댑터로 운반(어댑터가 자기 1층 idle AC 와 OR 결합).
  //
  // 2층 wall-clock 시간컷 제거 (2026-06-23) — 메인 비서 인터랙티브 턴의 wall-clock
  // 상한(createTurnTimer 무장 + Promise.race 하드데드라인)을 폐기했다. 그 하드데드라인은
  // a05c368(11h outage)에서 "hung 턴이 grammy 순차 폴러를 동결 → 채널 전체 무응답" 을
  // 푸는 band-aid 였다(폴러가 await 하므로 풀어줄 탈출구 필요). 이제 telegram.ts 폴러가
  // 비차단(턴을 절대 await 안 함, cli.ts 동형)이라 hung 턴이 채널·다른 thread 를
  // 구조적으로 막지 못한다 — 그 한 thread 의 버려진 promise 로 격리된다. 따라서 시간컷의
  // 존재 이유(채널-동결 회피)가 사라졌고, 정상 긴 작업을 자르던 부작용도 제거된다.
  // turnAc 는 idle·외부 cancel 로만 abort, wall-clock 으로는 abort 안 한다.
  const turnAc = new AbortController();
  // /stop 이 찾아 abort 하고, shutdown 이 중단 통지를 보낼 수 있게 등록(좌표 포함).
  const turnEntry: InflightTurn = {
    ac: turnAc,
    channel: msg.channel,
    target: msg.channelAddress ?? null,
  };
  inflightTurns.set(msg.threadKey, turnEntry);
  // ── egress 활동 표시 (2026-08-10) ──────────────────────────────────────────
  // "이 답도 함께 보낼" 채널에, 답이 나가기 전부터 "작업 중" 신호를 준다(텔레그램
  // "입력 중…"). 좌표는 여기서 한 번 풀어 fan-out 까지 그대로 쓴다.
  // ★표시 정책(지연 시작·주기·좌표별 refcount·상한)은 전부 core/channel-activity.ts —
  //  여기선 "켠다/끈다"만. egressChannels 없으면 배열이 비어 전부 no-op(회귀 0).
  // ★egress 채널 = **서버 설정**(전역) ∪ 이 메시지가 실어온 것.
  //  종전엔 브라우저가 매 전송에 실어보내는 것뿐이라, 서버가 스스로 만드는 발화
  //  (매니저 완료 재주입·스케줄·파일감시)는 사용자가 켠 걸 몰라 fan-out 을 못 탔다.
  //  실사고(2026-08-10): 몇 시간짜리 매니저 완료가 텔레그램으로 안 왔다 — 정작 그
  //  자리에 없을 확률이 가장 높은 경우다. 설정을 서버에 두니 **모든 발화가 같은 규칙**
  //  을 얻는다(합성 메시지에 플래그를 일일이 실어 나르는 배관이 아니라).
  // ★**보내는 쪽이 끌 수 있다** (2026-09-02 사용자: *"아직 텔레그램에 [probe:cache]
  //  메시지가 온다"*). 위 합집합은 «서버가 만드는 발화도 fan-out 을 타게» 하려고 넣은
  //  것인데, 그 대가로 **끌 방법이 사라졌다** — 설정에 telegram 이 있으면 프로그램이
  //  띄운 턴까지 전부 사용자 폰으로 간다(오늘 하루 내 프로브가 그렇게 울렸다).
  //  ★한 방향만 연다: `noEgress` 는 **덜 보내는** 쪽이라 안전하다(더 보내게는 못 한다).
  //   같은 규범이 오늘 플러그인 `readOnly` 에도 있다 — 조이는 건 되고 푸는 건 안 된다.
  //  ★자동 판정(이름·접두사로 «기계 세션» 을 가려내기)은 **하지 않는다**: 그건 손목록이고,
  //   무엇보다 스케줄 실패 알림처럼 **정말 가야 하는 것**을 조용히 막을 수 있다.
  //   보내는 쪽이 자기 의도를 안다.
  const egressTargets = await resolveTurnEgress(msg);
  const activityReleases = egressTargets
    // 좌표를 못 푼 채널은 표시하지 않는다 — 어디에 띄울지 모르는데 띄울 수 없다.
    .filter((t) => t.outbound.signalActivity !== undefined && t.target !== null)
    .map((t) =>
      beginChannelActivity(
        `${t.channel}:${t.target ?? ""}`,
        () => {
          // 표시 실패는 삼킨다 — 신호일 뿐이고, 여기서 던지면 턴이 죽는다.
          void t.outbound.signalActivity?.(t.target).catch(() => {});
        },
        DEFAULT_ACTIVITY_OPTIONS,
      ),
    );
  const releaseActivity = (): void => {
    for (const release of activityReleases) release();
  };
  // ── mid-turn 질문도 egress 를 탄다 (2026-08-12) ────────────────────────────
  // 답이 가는 곳이면 질문도 간다. 종전엔 선택지가 **인입 채널 클로저 하나**뿐이라,
  // 대시보드에서 시킨 작업 도중 뜬 질문이 텔레그램엔 영영 안 갔다(사용자 보고).
  // 정책·폴백은 전부 core/prompt-options-egress.ts — 여기선 좌표와 배달 통로만 준다.
  // ★관측은 코어 래퍼가 한 번 낸다(2026-10-26) — 어느 채널에서 시작한 턴이든 그 턴의 답이 보이는 세션(`msg.threadKey`)에
  //  `prompt.options` 1건. 종전엔 http-bridge 가 직접 그릴 때만 떠서 텔레그램발 턴의 선택지가 대시보드에 0건이었다.
  const presentOptionsForTurn = markAsked(withPromptOptionsObservation(
    withEgressPromptOptions(
      msg.presentOptions,
      egressTargets,
      {
        deliverText: async (t, text) => {
          await deliverOutbound({
            channel: t.channel,
            target: t.target,
            text,
            bus,
            originThreadKey: msg.threadKey,
            // 선택지 텍스트 사본도 «그 밖의 선택지» — 물어본 세션 라벨(글 사본과 같은 세션).
            labelSession: msg.threadKey,
          });
        },
        // 답이 돌아와야 할 자리 = 물어본 세션(지금 도는 대화 — 발급 좌표 `promptObservationSeat` 와 같은 값). 채널이 보기와 함께 들고 있다가 실어준다.
        originThreadKey: turnSessionOf(msg),
      },
    ),
    // 대화 밖(스케줄) 작업 턴은 목적지 대화에 보이고 답은 실행 스레드로(2026-10-28 B4) — 판정은 `promptObservationSeat` 한 곳.
    { channel: msg.channel, ...promptObservationSeat(msg), bus },
  ), mark);
  // mid-turn steering 채널 등록(ADR 2026-07-16 §5) — flag on 일 때만 생성·등록·주입한다.
  // ★flag off = steeringCh 미생성 + steering 필드 미주입 = route input 현행 동일(회귀 0).
  // 개입점(serializedHandler)이 진행 턴을 감지하면 steeringChannels.get(threadKey).push 로 이
  // 채널에 적재 → (P1)어댑터가 drain/stream 소비. P0 에선 어댑터 미소비라 사실상 no-op.
  let steeringCh: SteeringChannel | undefined;
  // 가지 결론 정리 턴은 끼워넣기를 받지 않는다 — 그 사이 친 말이 정리에 섞여 «결론» 으로 원래 대화에 갔다(릴리스 레드팀 F2). 채널이 없으면
  //  들어온 말은 다음 턴으로 줄을 선다.
  // ★끼워넣기를 받지 않는 턴(가지 결론 정리 · 보고 기본 생략 작업자 알림 턴)엔 채널을 안 만든다 — 판정은 `turnTakesSteering` 한 곳.
  //  채널이 없으니 그 사이 사람 메시지는 새 턴으로 줄 선다(아래 인입 분기의 fall-through).
  //  `/stop` 뒤에 온 메시지는 이 턴에 끼우지 않고 새 턴으로 — 위 await 사이에 이미 멈췄어도 같다(`closeWhenStopped`, 안에서 건다).
  steeringCh = openTurnSteering(msg, steeringChannels, turnAc.signal, STEERING_ENABLED);
  // 세션 정규화 지시(채널/세션 분리 ADR 2026-07-15) — 사용자 대면 채널이 msg.session 을
  // 채워 보내면 route 가 인입을 canonical 세션으로 정규화한다. 미지정(스케줄러·매니저 재주입·
  // 서브에이전트·엔드포인트 등 내부 파생 turn)이면 forward 안 함 = 현행 passthrough(회귀 0).
  const routeP = route(
    {
      ...msg,
      ...(effectiveText === msg.text ? {} : { text: effectiveText }),
      // 선택지 통로가 없는 턴(인입 클로저·egress 둘 다 없음)이면 undefined — 도구 미등록(종전 그대로).
      ...(presentOptionsForTurn !== undefined
        ? { presentOptions: presentOptionsForTurn }
        : {}),

    },
    {
      abortSignal: turnAc.signal,
      ...(msg.session !== undefined ? { session: msg.session } : {}),
      // steering 소스 주입 — flag on 일 때만 존재(off 면 미포함 = 현행 opts 동일, 회귀 0).
      ...(steeringCh !== undefined ? { steering: steeringCh } : {}),
    },
  );
  try {
    const out = await routeP;
    // Stop 훅 — 응답 후처리/관측 (채널 출구 단일 지점, UserPromptSubmit 대칭).
    // 데몬은 turn 단발이라 block(계속) 의미는 무시. stdout 은 응답에 덧붙임.
    let replyText = out.text;
    const stopHook = await runStopHooks({
      response: out.text,
      cwd: process.cwd(),
      channel: msg.channel,
      threadKey: msg.threadKey,
    });
    if (stopHook.additionalContext.length > 0) {
      replyText = `${replyText}\n\n${stopHook.additionalContext}`;
    }
    // 채널 발송 직전 단일 지점 sanitize — 모델(특히 codex)이 자기 input 의
    // <system-reminder> 태그를 echo 했을 때 사용자 화면에 안 새게 한다.
    // OpenClaw `stripInternalRuntimeScaffolding` 패턴 답습. 방어 2단계 — sysprompt
    // 가 첫 방어선, 이게 두 번째. 마커가 응답 전체였던 극단(strip 후 빈 문자열)
    // 케이스는 원본 유지 + 경고 로그 — 무응답 회피, 모니터링으로 가시화.
    const sanitized = stripInternalRuntimeScaffolding(replyText);
    if (sanitized.trim() === "" && replyText.trim() !== "") {
      console.warn(
        `outbound-sanitize: response was entirely internal markers (channel=${msg.channel} thread=${msg.threadKey}) — sending raw, sysprompt/model review needed`,
      );
    } else {
      replyText = sanitized;
    }
    // ★결과의 마지막 단계 — 보고 기본 생략 턴이 **깨끗하게** 끝났고 보고 표시가 없으면(판정 `omitsTurnReport`: 허용 × 증명 × Stop 훅이 덧붙인 글 없음)
    //  «내부 처리» 통지만 남기고 끝낸다(notify-owner-report-contract §3-4). 채널 답·기록·사본·제안은 **전부 `deliver` 안에만** 있다 —
    //  생략 갈래는 구조상 그걸 부를 수 없다. 허용 없는 메시지(일반·완료 재주입·점검)는 출력에 증명이 있어도 늘 `deliver` 다.
    const fate = await finishTurnOutput({
      msg,
      out,
      appended: stopHook.additionalContext,
      bus,
      // 채널 답 → 기록·화면 → 사본 → 제안(순서·필드는 `deliverTurnReply` 한 곳). 사본 좌표·제안 설정만 여기 클로저에서 넘긴다.
      deliver: () =>
        deliverTurnReply({
          msg,
          out,
          replyText,
          bus,
          turnMarkable: () => (steeringCh?.pending() ?? 0) === 0,
          fanOut: (text, original) => fanOutEgress(egressTargets, text, bus, msg.threadKey, original),
          suggest: () => maybeSuggestNextMessage(msg, out.nextSuggestion),
        }),
    });
    mark.kind = "ok";
    if (fate === "omitted") {
      console.log(`[report] ${msg.threadKey} 작업자 알림 턴 — 내부 처리, 사용자 보고 생략(최종 글 ${out.text.length}자는 모델 대화 기록에만)`);
    }
  } catch (e) {
    // 사용자 /stop 으로 중단된 턴 — 에러 아님. /stop 이 이미 안내·out 발행했으므로 조용히 종료
    // (에러 메시지 이중 발신 방지). turnAc.signal.reason 으로 판별(어댑터가 뭘 throw 하든 무관).
    if (
      stoppedByUser(turnAc.signal)
    ) {
      mark.kind = "stopped";
      // egress 에도 알린다 — 활동 표시만 떴다 사라지고 아무 말이 없으면 유령이다.
      await fanOutEgress(egressTargets, STOPPED_NOTICE(), bus, msg.threadKey);
      return;
    }
    // 잡 취소(WorkerCancelledError, U-I4 개정) — 대시보드 잡 카드에서 native Task 를 ⏹️ 중지하면
    // SDK per-Task abort 한계상 부모 턴 전체(effectiveAc)가 coarse 취소돼 이 에러가 올라온다.
    // 여기선 turnAc(부모 /stop 신호)가 아닌 effectiveAc 가 abort 된 것이라 위 UserCancelledError
    // 분기가 안 잡는다 → 던져진 에러 name 으로 판별. 잡 카드는 이미 worker.cancelled lifecycle 로
    // '취소' 표시되므로, 부모 턴엔 에러(⚠️)가 아닌 짧은 중립 통지만 보낸다(작업중 인디케이터도
    // 이 out 으로 꺼짐). 내부 토큰("모델 거부 아님") 노출 없이 깔끔히.
    if (e instanceof Error && e.name === "WorkerCancelledError") {
      mark.kind = "stopped";
      // 실패 표식 — 완료 턴이 이어 하던 일이 중지되면 매니저 결과는 아직 안 전해졌다(raw 안전망이 대신 보낸다).
      const original = await replyCommand(msg, STOPPED_NOTICE(), { turnFailed: true });
      await fanOutEgress(egressTargets, STOPPED_NOTICE(), bus, msg.threadKey, original);
      return;
    }
    // wall-clock 시간컷 제거(2026-06-23) 후 이 catch 는 어댑터/도구가 실제 던진 에러
    // (네트워크·모델 거부·idle abort 등)만 받는다 — 폴백 없이 끝나므로 사용자 노출 필수.
    // 콘솔엔 full 진단 — 스택·cause(undici "fetch failed" 등) 통째로 보존(운영자 로컬 경계).
    // ★채널·스레드 병기 (2026-07-30) — 종전엔 스택은 다 있는데 **누구 턴이 죽었는지**가
    //  없어 로그만으로 역추적이 안 됐다(바로 위 관측 발행은 둘 다 쓰고 있었다).
    console.error(
      `handler route failed (channel=${msg.channel} thread=${msg.threadKey}):`,
      e,
    );
    // 사용자엔 redact 된 detail 노출 (사용자=운영자 단일 인격, "에러가 다 보이는 게 좋겠어").
    // 보안 불변식: errorDetail 결과는 무조건 redactSecrets 통과 후에만 reply (게이트 없음).
    // 톤은 폴백 고지(⚠️)와 통일 — 성공경로(폴백)/실패경로(이 catch) 상호배타라 중복 아님.
    // reply 자체가 또 실패해도 핸들러가 throw로 죽지 않게 격리.
    const detail = redactSecrets(errorDetail(e));
    // 에러 응답도 replyCommand 로 — 실패 턴에서도 대시보드 '작업 중'이 꺼지고(out 발행) 에러가
    // 대시보드 채팅에 보인다. (성공 경로는 923+929 에서 이미 발행하므로 중복 없음 — 상호배타.)
    // ★실패 표식 — 매니저 완료 턴이 이 오류 안내를 «결과 전달» 로 세지 않게(raw 안전망이 결과를 대신 보낸다).
    const errName = e instanceof Error && e.name !== "Error" ? e.name : undefined;
    // ★한도 자동 이어가기 (2026-10-23 §3.6) — 한도로 끝난 턴이면 재개를 걸고 «{when} 이어서 · 취소 길» 을 **같은 메시지**에(옵션 꺼짐·한도 아님 = 바이트 동일).
    //  위 두 `return`(사용자 중지·작업 취소)을 지난 뒤라 그 몫은 걸리지 않는다.
    const failText = withResumeNote(formatRegionAError(detail, errName), noteTurnLimitStop(e, msg));
    const shownFailure = presentFailure(e, failText);
    const original = await replyCommand(msg, shownFailure, { turnFailed: true });
    // 성공 경로와 대칭 — 실패도 egress 로 나간다(유령 신호 방지, fanOutEgress 주석 참조). 인입 응답과 같은 글.
    await fanOutEgress(egressTargets, shownFailure, bus, msg.threadKey, original);
    // ★StopFailure 훅 — `Stop` 의 짝 (2026-09-08). `Stop` 은 위 `try` 안에 있어 **실패한
    //  턴에는 어떤 훅도 안 났다.** 그런데 훅으로 하려는 일 중 «턴이 실패했을 때 알려줘» 가
    //  가장 흔하다(실측 분모: 실패 130 / 1,594 턴 = 8.2%). 상류(Claude Code)에도 같은 이름의
    //  훅이 있어 «누락은 버그» 대상이었다.
    // ★**응답을 보낸 뒤**에 부른다 — 훅은 임의 셸이고 최대 60초 걸릴 수 있다. 앞에 두면
    //  사용자가 에러를 그만큼 늦게 본다(견고함 > 단순함).
    // ★위 두 `return` 이 이미 사용자·매니저 취소를 걸러냈다 — 여기 오는 건 실제 에러뿐이고,
    //  상류도 user interrupt 엔 이 훅을 안 띄운다.
    // ★`detail` 은 이미 redact 를 통과해 채널로 나간 값이다(보안 불변식). 훅이 새로 보는
    //  게 아니라 같은 것을 받는다.
    await runStopFailureHooks({
      error: detail,
      cwd: process.cwd(),
      channel: msg.channel,
      threadKey: msg.threadKey,
    });
  } finally {
    // 활동 표시 해제 — 마지막 참조일 때만 실제로 멈춘다(좌표 단위 refcount).
    releaseActivity();
    // 출구 정리 — in-flight 해제 · 끼워넣기 채널 닫기 · 남은 끼워넣기 재주입. 판정은 `core/entry/turn-lifecycle.ts`
    //  한 곳(그물 `turn-lifecycle-ends-cleanly` 가 실제로 돌려 본다). 재주입은 serializedHandler 경유 = 직렬 큐 합류.
    endTurn({
      msg,
      entry: turnEntry,
      inflight: inflightTurns,
      steering: steeringCh,
      steeringChannels,
      signal: turnAc.signal,
      reinject: (m) => serializedHandler(m),
    });
  }
}, { begin: m => nextRequests.begin(m), settle: (key, mark) => nextRequests.settle(key, mark) });

// 백그라운드 매니저 — thread 별 turn 직렬 큐로 채널 핸들러 래핑 (architect §4, W-I4).
// 현 핸들러엔 turn 직렬화 락이 없어, 매니저 완료-turn 재주입이 유저 interim 메시지와 같은
// thread 의 세션 resume 을 동시에 건드리면 race. enqueueThreadTurn(threadKey, …) 가
// threadKey 별로 직렬화(전역 락 아님 — 다른 thread 병렬). 같은 thread 단일 스트림인
// 일반 동작은 회귀 0(앞 turn 없으면 즉시 실행). 매니저 완료 재주입(onWorkerComplete)도
// 같은 큐에 합류해 race 0.
// ── 재시작 단일 진실 소스 ────────────────────────────────────────────────
// 텔레그램 /restart(B)·대시보드 버튼(A, control.restart)·자가업데이트(/update·도구) 모두
// 이 한 곳으로 수렴 — 한 곳을 고치면 일괄 적용. 파괴적 작업이라 명시 트리거로만 호출.
//
// 재시작은 **graceful exit 하나**로 끝난다 — 세 OS 다 supervisor 가 되살린다:
//  mac = launchd KeepAlive · linux = systemd Restart=always ·
//  win32 = 예약작업 KeepAlive(감독자 프로세스 + 1분 반복 트리거, 2026-08-22).
//
// ★종전엔 윈도우만 갈래가 따로 있었다 — 죽기 직전에 자기를 되살릴 예약작업을 **그 자리에서
//  만들어야** 했고, 그 자리가 세 번 다른 이유로 터진 끝에 Defender 가 그 패턴(런타임 작업
//  생성 + ping 지연 + 숨김 스크립트)을 악성으로 막았다. 재기동 책임을 죽는 쪽에서 **살아
//  있는 쪽**(감독자)으로 옮기자 그 갈래가 통째로 사라졌다. 여기서 코드가 줄어든 게 그 결과다.
// 재시작 완료 알림은 reboot 스케줄(id=3)이 부팅 후 자동 발화.
let restartAccepted = false;
const restartDaemon = (source: string, beforeExit?: () => Promise<unknown>): boolean => {
  // ★재기동이 보장될 때만 죽는다 (2026-08-15). "spawn 실패해도 최소한 종료는 보장" 이라는
  //  종전 근거가 **거꾸로**였다: supervisor 가 있으면 확실한 종료가 곧 확실한 재기동이지만,
  //  없으면 **확실한 사망**이다. 이 가드가 08-22 Defender 차단 때 데몬을 살렸다.
  //  supervisor 를 아는 플랫폼(mac·linux·win)에선 참 — 모르는 플랫폼에서만 죽지 않는다.
  const respawnArranged = hasSupervisorRespawn();
  if (!shouldExitForRestart({ platform: process.platform, respawnArranged })) {
    // 안 죽는다. 재시작이 안 된 건 눈에 보이지만, 사라진 건 안 보인다.
    console.error(
      `daemon: 재시작 **중단** (${source}) — 재기동 수단을 확보하지 못했고 이 OS(${process.platform})엔 ` +
        `supervisor 가 없다. 지금 종료하면 자동으로 다시 뜨지 않는다. 데몬은 그대로 유지한다.`,
    );
    return false;
  }
  restartAccepted = true;
  console.log(
    `daemon: restart requested (${source}) — graceful exit (` +
      (hasSupervisorRespawn()
        ? "supervisor respawn"
        : "detached helper respawn") +
      ")",
  );
  const exit = () => {
    void shutdown("RESTART");
    // force-exit 백스톱 — 이 경로의 존재 이유는 "멈춘 턴에서도 무조건 죽는 탈출구"다.
    // graceful shutdown 의 server.close() 는 미추적 keep-alive 연결(예: in-flight
    // POST /messages)을 기다리며 지연될 수 있으므로, 열린 연결과 무관하게 종료를 보장한다.
    // unref() — 정상 graceful 종료가 더 빠르면 이 타이머는 프로세스를 붙잡지 않는다.
    setTimeout(() => {
      // 동기 기록 — 바로 아래 exit(0)이 비동기 큐를 버린다(위 crash 핸들러와 같은 이유).
      // 어느 단계에서 멈췄는지 같이 적는다(2026-11-17) — 종전엔 통지 뒤로 기록이 없어 지연 자리를 가를 수 없었다.
      logFatal(`daemon: graceful shutdown 지연 — force exit (${shutdownProgress.describe()})`);
      process.exit(0);
    }, 1500).unref();
  };
  // 채팅의 수락 안내는 기존처럼 송신을 시도한 뒤 종료한다. 거부 때는 이 안내를 만들지 않는다.
  if (beforeExit) void beforeExit().finally(exit).catch(() => {});
  else exit();
  return true;
};

// 자가 업데이트 도구(update_self) 경로용 전역 restart 콜백 등록 (index→core 단방향, 1회).
// 도구는 채널-특정 클로저로 restart 를 받기 어려워(restart=데몬 전역) 이 레지스트리에
// 의존한다 — 등록 후 update_self 는 runSelfUpdate({ notify }) 만 호출해도 재시작된다.
// 슬래시(/update)는 명시 restart 주입(우선) — 레지스트리와 공존(명시 > 레지스트리 > noop).
setSelfUpdateRestart(() => restartDaemon("self-update:tool"));

// 슬래시·통지가 쓰는 notify dest 도출 — 메시지의 channel/threadKey 에서 generic 좌표 추출.
// telegram threadKey "tg:<chatId>" → chatId(worker-jobs deriveTargetFromThreadKey 동형, 비트 동일).
// 마커에 적재돼 *다음 부팅* 이 "업데이트 완료" 통지를 이 좌표로 보낸다(요청자에게 회신).
// ★채널/세션 분리(ADR 2026-07-15 §D3): 세션 id 가 채널 무관(dashboard:*)이 되면
// threadKey 파싱으로는 telegram chatId 를 못 얻는다. 그래서 (1) 인입 시 캡처된 배달 좌표
// `channelAddress`(telegram=chatId) 를 **최우선** 쓰고, (2) 없으면 세션 메타
// `getSessionChannelMeta(SESSION_STORAGE_CHANNEL, sessionId).lastChannelTarget`(route 가 인입
// 턴에 캡처) 로, (3) 그래도 없으면 텔레그램은 `telegramTargetFor`(세션 id 를 chatId 로 쓰지 않는다),
// 그 밖은 threadKey 로 내려간다. notifyDestFromCoords(self-update.ts)와 동형 우선순위.
const notifyDestFromMessage = (
  channel: string,
  threadKey: string,
  channelAddress?: string,
): SelfUpdateNotifyDest => {
  // (1) 캡처된 배달 좌표 우선(telegram=chatId, http=sessionId).
  const captured = channelAddress?.trim();
  if (captured !== undefined && captured !== "") {
    return { channel, target: captured, threadKey };
  }
  // (2) 세션 메타 폴백 — 인입 턴이 setSessionChannelMeta 로 적재한 last_channel_target.
  // 실채널이 이 통지 채널과 같을 때만(다른 채널 좌표를 잘못 쓰지 않게). 조회 실패는 무해.
  try {
    const meta = getSessionChannelMeta(SESSION_STORAGE_CHANNEL, threadKey);
    if (
      meta !== null &&
      meta.lastChannel === channel &&
      meta.lastChannelTarget !== null &&
      meta.lastChannelTarget !== ""
    ) {
      return { channel, target: meta.lastChannelTarget, threadKey };
    }
  } catch {
    /* 세션 메타 조회 실패 — 아래 파싱 폴백으로 */
  }
  // (3) 텔레그램=telegramTargetFor(유일 판정) · 그 밖=threadKey.
  return {
    channel,
    target:
      channel === "telegram"
        ? telegramTargetFor(threadKey)
        : // http-bridge(대시보드 등)는 target=threadKey 를 그대로 보존해야 통지가 *원래 대화*
          // (예: dashboard:default)에 뜬다. null 로 버리면 deliverOutbound 가 "http-bridge:default"
          // generic 그룹으로 발행해 통지가 엉뚱한 스레드에 붙었다. telegram 외 채널도 threadKey 유지.
          channel !== "cli"
          ? threadKey
          : null,
    threadKey,
  };
};

// control.restart — 채널/제어 차원 재시작 이벤트(A: http-bridge 가 토큰 게이트된 POST /restart
// 수신 시 publish). 어댑터 무관(LLM-agnostic) — 메시지 큐를 타지 않으므로 멈춘 턴에도 동작.
bus.subscribe((event) => {
  if (event.type === "control.restart") {
    const src =
      typeof event.payload.source === "string"
        ? event.payload.source
        : "control.restart";
    restartDaemon(src);
  }
});

// mid-turn steering 개입 판정(ADR 2026-07-16 §5) — 판정은 `isSteerableMessage`(turn-lifecycle) 한 곳. 입구의 자리 확정(`placeUnsteerable`)도 같은 것을 쓴다.
/** 이 대화가 띄워 아직 도는 백그라운드 작업 수 — `/stop` 이 끊지 않고 알린다. */
const continuingJobs = (threadKey: string): number => listJobs({ runningOnly: true, ownerThreadKey: threadKey }).length;

const steerable = (msg: IncomingMessage): boolean => isSteerableMessage(msg);

// steering framing 과 채널 메시지 → 중립 SteeringInput 변환은 `core/steering.ts`(toSteeringInput)가 한다 — 답글 원문까지
//  한 곳에서 싣고 회귀가 순수 함수로 재게 하려고 옮겼다(2026-10-06).

const inboundLine = (msg: IncomingMessage, route: InboundRoute): string =>
  formatInboundLog({
    channel: msg.channel,
    threadKey: msg.threadKey,
    textLength: msg.text.length,
    attachments: msg.attachments?.length ?? 0,
    route,
    synthetic: msg.synthetic === true,
  });

// ★종료가 시작되면 새 턴을 열지 않는다(아래 `serializedHandler` 가 이 값을 본다 — 판정은 turn-lifecycle).
let shuttingDown = false;
/** 종료 단계·경과 — force-exit 백스톱이 «어디서 멈췄나» 를 적는다(정상 종료엔 쓰지 않는다). */
const shutdownProgress = createShutdownProgress();

/** 모델에 닿지 못하고 끝난 메시지(줄에서 취소 · 훅 차단)가 쥔 것을 놓는다 — 답한 질문은 다시 열고, 회수 안내는 다음 턴이 받는다. */
const releaseUnstarted = (msg: IncomingMessage): void => {
  returnRecoveryNotice(msg);
  if (msg.promptAnswerId !== undefined) reopenPromptAnswer(msg.promptAnswerId);
};

const queueHandler: MessageHandler = (msg) => {
  attachPromptAnswer(msg);
  // 사람의 일반 메시지 — 그 대화의 미전달 완료 보고를 **이 메시지가 온 곳으로** 다시 보낸다(2026-10-31 §5-4). 선점은 동기, 발송은 기다리지 않는다.
  if (steerable(msg)) void recoverUndeliveredNotices(msg);
  // 아웃오브밴드 /restart — enqueueThreadTurn 직렬 큐를 건너뛰고 즉시 재시작.
  // 멈춘 턴(앞 턴 미완)이 있어도 큐 무관하게 프로세스를 죽여 respawn. /restart 는 프로세스를
  // 종료하므로 인플라이트 턴과 race 없음(다른 상태변경 명령 /clear 등은 in-band 유지).
  if (msg.text.trim() === "/restart") {
    // handler(in-band) 를 우회하므로 대시보드 낙관적 "대기 중" 버블을 클리어할 echo 를
    // 여기서 직접 낸다(2026-07-16 /stop 스턱 버블 픽스와 동형 — handler 는 절대 호출되지
    // 않으므로 이중발행 걱정 없음).
    console.log(inboundLine(msg, "command"));
    publishInboundEcho(msg);
    const accepted = restartDaemon(`telegram:${msg.channel}`, () =>
      msg.reply(translate("srv.restart.soon")),
    );
    if (accepted) return Promise.resolve();
    // HTTP 의 replyText 뿐 아니라 원 대화의 실시간 답변·이력도 남긴다.
    return replyCommand(msg, translate("srv.restart.cancelled")).then(() => {});
  }
  // ─── 아웃오브밴드 `/logs` · `/diagnose` — 진단은 큐를 타면 안 된다 ─────────────
  //  ★검토 지적(2026-07-31): 이 둘을 in-band 로 뒀더니 **직렬 큐 뒤에 섰다.** 턴이 멈춰
  //   있을 때 쓰라고 만든 도구가 정확히 그때 같이 막힌다 — "진단 수단이 진단 대상에
  //   의존하면 안 된다" 를 커밋 메시지에 써놓고 배관을 안 봤다. /restart·/stop 과 동형으로
  //   큐를 건너뛴다.
  //  ★노출 가드: 로그에는 **다른 세션의 대화 조각**(`tail:` 서술)·chatId·절대경로가 들어간다.
  //   redactSecrets 는 env 값·토큰 패턴만 지우므로 그것만으론 부족하다. 대화 본문 캐리어를
  //   따로 지우고, 관측 발행(chat_log·events 영구 적재)도 하지 않는다.
  if (msg.text.trim().split(/\s+/)[0] === "/logs") {
    console.log(inboundLine(msg, "command"));
    publishInboundEcho(msg);
    return (async (): Promise<void> => {
      const text = await buildLogTail(msg.text.trim().slice(5));
    // ★replyCommand 로 발행한다 — 발행이 곧 화면이다(대시보드는 channel.message.out 만
    //  본다). 직접 reply 로 바꿨더니 대시보드에서 아무것도 안 보였다(실측).
    //  적재해도 안전한 이유: sanitizeLogTail 이 대화 본문·chatId·raw 를 이미 지웠고,
    //  남는 건 시각·모듈·수치뿐이다.
    //
    // ★**await 한다**(fire-and-forget 금지). `void (async …)()` 로 띄우고 즉시 return
    //  했더니 http-bridge 의 동기 요청/응답이 답보다 먼저 끝나 **`replyText: ""`** 였다
    //  (실측 — 배포 직후 라이브에서 발각). out-of-band 의 목적은 *직렬 큐를 안 타는 것*
    //  이지 *답을 안 기다리는 것*이 아니다. 이 작업은 512KB 상한 파일 읽기라 짧다.
    //  (`/diagnose` 는 최대 2분이라 fire-and-forget 이 맞다 — 먼저 "진단 중" 을 보낸다.)
      await replyCommand(msg, text).catch(() => {});
    })();
  }
  // 아웃오브밴드 `/mcp_login <주소>` — 원격 MCP OAuth 로그인 완료(다른 기기에서 로그인해 루프백 콜백이 못 온 경우의 붙여넣기).
  //  ★모델에 보내지 않는다 — 주소에 일회용 code·state 가 있다(아스트라 회신 D: 대화·모델 입력·도구 기록에 남기지 않는다).
  //  입력 메아리는 **가려서, 적재 없이**(ephemeral) — 대시보드 «대기 중» 버블만 풀어 준다. 답에도 서버 이름·결과 이름만.
  if (msg.text.trim().split(/\s+/)[0] === "/mcp_login") {
    console.log(inboundLine(msg, "command"));
    publishInboundEcho({ ...msg, text: "/mcp_login …" }, { ephemeral: true });
    return (async (): Promise<void> => {
      const { runMcpLoginCommand } = await import("./core/mcp-oauth.js");
      await replyCommand(msg, await runMcpLoginCommand(msg.text)).catch(() => {});
    })();
  }
  // @unlisted diagnose — 사용자가 할 수 있는 일이 없는 내부 진단이다(아래 근거).
  // ★**일부러 명령 목록에 안 넣는다** (2026-09-05 사용자 지적으로 되돌림).
  //  오늘 `commands-have-handlers` 가 «처리기는 있는데 목록에 없다» 를 보고했고, 내가 그걸
  //  판단 없이 «목록에 추가» 로 해소해 **전 사용자 자동완성에 내부 진단이 떴다**(공개본까지
  //  나갔다). 그 검사는 스스로 *"내부 전용 이름이 생길 수 있으므로 실패가 아니라 보고로
  //  남긴다"* 고 적어뒀는데, 보고를 조치로 바꾼 게 잘못이다.
  //  ★기준은 [[prompt-audit ⑧]] 이다 — «그게 있어서 사용자의 행동이 달라지나». 이 진단의
  //   결론은 «무게가 원인 / 계정이 원인» 둘인데, 어느 쪽이든 사용자가 할 수 있는 일이
  //   없다(대책이 우리 쪽 도구 축소·instructions 분할이다). 우리 원격 인스턴스에는 꼭
  //   필요하고, **목록에 없어도 명령은 그대로 동작한다** — 안 보이는 것이지 없는 게 아니다.
  if (msg.text.trim() === "/diagnose") {
    console.log(inboundLine(msg, "command"));
    publishInboundEcho(msg);
    void (async (): Promise<void> => {
      await replyCommand(msg, translate("srv.diagnose.running")).catch(
        () => {},
      );
      let out: string;
      try {
        const { runCodexWeightProbe } = await import(
          "./core/llm-runtime/codex-weight-probe.js"
        );
        const r = await runCodexWeightProbe();
        out = `${r.lines.join("\n")}\n\n→ ${r.verdict}`;
      } catch (e) {
        out = translate("srv.diagnose.failed", { error: e instanceof Error ? e.message : String(e) });
      }
      await replyCommand(msg, out).catch(() => {});
    })();
    return Promise.resolve();
  }

  // 아웃오브밴드 /stop — 진행 중인 이 thread 의 턴을 프로세스 안 죽이고 abort(클로드코드식 인터럽트,
  // 옵션 c). 직렬 큐를 타면 앞 턴이 끝나야 실행돼 무의미하므로 /restart 동형 out-of-band. 중단 후
  // 이어서 새 메시지를 보내면 그게 새 턴으로 처리(멈추고 방향 틀기). 진행 턴 없으면 안내만.
  if (msg.text.trim() === "/stop") {
    nextRequests.noteStop(msg.threadKey, "stopped");
    // 버그 픽스(2026-07-16) — 이 분기는 handler(in-band) 를 호출하지 않으므로 handler 의
    // channel.message.in echo 가 안 나가 대시보드 낙관적 "대기 중" 버블이 클리어 신호를
    // 영영 못 받아 스턱됐다(새로고침해야 사라짐). replyCommand(out) 전에 echo(in) 를 내
    // js/sse.js 가 correlationId 매칭으로 버블을 정상 유저 버블로 승격하게 한다.
    console.log(inboundLine(msg, "command"));
    publishInboundEcho(msg);
    void (async (): Promise<void> => {
      // ★한도 자동 이어가기 (2026-10-23 §3.10, 사용자 결정 ⑤) — `/stop` 은 그 대화의 **대기 중** 재개도 지운다. 세 갈래 모두 답 끝에 한 줄(같은 메시지).
      const resumeCancelled = cancelLimitResume(turnSessionOf(msg));
      const withCancel = (text: string): string =>
        resumeCancelled === undefined
          ? text
          : `${text}\n${translate("srv.limitResume.cancelledByStop", { when: formatResetAt(Math.max(0, resumeCancelled.wakeAt - Date.now())) })}`;
      const entry = inflightTurns.get(msg.threadKey);
      if (entry !== undefined && !entry.ac.signal.aborted) {
        entry.ac.abort(new UserCancelledError());
        // ★**턴만 끊는다 — 백그라운드 작업(매니저·서브에이전트)은 계속 돈다** (2026-10-14 사용자: «/stop 이 비서 턴만 끊는 게 맞는
        //  것 같아»). 2026-08-19 에는 «중단했습니다» 를 받았는데 작업이 계속 돌아 헷갈린다는 이유로 그 대화의 잡까지 끊었다.
        //  그 혼란은 **말해서** 푼다 — 계속 도는 작업이 몇 개인지 답에 싣는다. 끊으려면 작업을 지목한다(카드 중지·«그 작업 멈춰»).
        //  ★서브에이전트는 2026-09-03 부터 항상 비동기라 턴에 묶인 하위 작업이 따로 없다(Claude SDK 내장 Task 만 턴과 함께 멈춘다).
        const runs = await stopProjectRuns(msg.threadKey);
        const text = stopReplyText(continuingJobs(msg.threadKey), entry.steered ?? 0);
        await replyCommand(msg, withCancel(runs > 0 ? `${text}\n${translate("srv.project.runsStopped", { n: runs })}` : text)).catch(() => {});
      } else if (activeExternalTurn(msg.threadKey) !== undefined) {
        // ★핸들러를 우회한 턴(파일감시·스케줄)도 이 대화의 진행 중 턴이다 (2026-10-14 적대 검토 P2). 그 턴들이 스레드 줄에 서면서
        //  같은 대화의 사용자 메시지가 그 뒤에서 기다리게 됐는데, `/stop` 은 핸들러 턴만 봐서 «진행 중 없음» 이라 답했다 — 막힘을
        //  풀 수단이 없었다. 등록된 컨트롤러로 끊는다(종료 통지가 쓰는 바로 그 신호). 작업은 위와 같이 안 끊는다.
        activeExternalTurn(msg.threadKey)?.ac.abort(new UserCancelledError());
        const runs = await stopProjectRuns(msg.threadKey);
        const text = stopReplyText(continuingJobs(msg.threadKey), 0);
        await replyCommand(msg, withCancel(runs > 0 ? `${text}\n${translate("srv.project.runsStopped", { n: runs })}` : text)).catch(() => {});
      } else if (requestStopStarting(msg.threadKey)) {
        // ★훅을 기다리는 «시작 중» 턴 (2026-10-23 §3.10) — 아직 등록 전이라 위 두 갈래가 못 본다. 멈춤을 요청하면 훅이 끝나는 대로 모델 없이 끝난다.
        //  답은 진행 중 턴과 같다(사용자에겐 같은 일이다).
        const runs = await stopProjectRuns(msg.threadKey);
        const text = stopReplyText(continuingJobs(msg.threadKey), 0);
        await replyCommand(msg, withCancel(runs > 0 ? `${text}\n${translate("srv.project.runsStopped", { n: runs })}` : text)).catch(() => {});
      } else {
        // 비서 턴은 없어도 이 대화에서 띄운 실행형 커맨드(`run:`)가 돌고 있을 수 있다 — 그것도 `/stop` 의 대상이다.
        //  계속 도는 백그라운드 작업이 있으면 «진행 중 없음» 대신 그 사실을 말한다(턴이 없을 뿐 일은 돌고 있다).
        const runs = await stopProjectRuns(msg.threadKey);
        const jobsLeft = continuingJobs(msg.threadKey);
        const idle = jobsLeft > 0 ? stopReplyIdleWithJobs(jobsLeft) : translate("srv.stop.idle");
        await replyCommand(msg, withCancel(runs > 0 ? translate("srv.project.runsStopped", { n: runs }) : idle)).catch(() => {});
      }
    })();
    return Promise.resolve();
  }
  // 아웃오브밴드 /update — /restart 동형으로 직렬 큐를 건너뛴다(자가 업데이트가 재시작을
  // 트리거하므로 멈춘 턴에 막히면 안 됨). 위험 로직(git/npm/typecheck/롤백/재시작 판단)은
  // 전부 runSelfUpdate 안에 닫혀 LLM 무경유(원칙 #2). 재시작 트리거도 루틴 안에 있으므로
  // 핸들러는 restartDaemon 을 직접 부르지 않는다(이중 트리거 방지) — reply 만 하고 끝.
  if (msg.text.trim() === "/update") {
    // handler 우회 — /stop 과 동형 픽스(위 주석 참고).
    console.log(inboundLine(msg, "command"));
    publishInboundEcho(msg);
    void (async (): Promise<void> => {
      try {
        const r = await runSelfUpdate({
          restart: () => restartDaemon(`self-update:${msg.channel}`),
          notify: notifyDestFromMessage(
            msg.channel,
            msg.threadKey,
            msg.channelAddress,
          ),
        });
        await replyCommand(msg,formatSelfUpdateResult(r)).catch(() => {});
      } catch (e) {
        // runSelfUpdate 는 throw 0 설계지만 방어적으로 catch — 데몬 생존.
        const err = redactSecrets(e instanceof Error ? e.message : String(e));
        await replyCommand(msg, translate("srv.update.crashed", { error: err })).catch(() => {});
      }
    })();
    return Promise.resolve();
  }
  // ── mid-turn steering 개입점(ADR 2026-07-16-midturn-steering §5, §"완료 데드락 + 수정" Part B) ──
  // 진행 중인 이 thread 의 채널이 존재하고 열려 있으면(=진행 턴 있음) 일반 대화 메시지(슬래시
  // 아님)를 새 별도 턴으로 큐잉하는 대신 그 SteeringChannel 로 push 해 "다음 model-call 경계에서
  // append"(손실 0, 진행 작업 유지)한다. 사용자 메시지 landed 는 publishInboundEcho 로 표시
  // (별도 턴 X — 대시보드 낙관적 버블 승격). 슬래시(/stop·/restart·/update 등 제어)는 위에서
  // 이미 out-of-band 처리됐고, 여기 도달한 슬래시(예 /clear·/model 등 in-band 명령)는 steerable
  // =false 로 걸러 현행 큐 경로 유지 — 제어 명령은 steering 대상 아님.
  // ★flag off(기본) → 이 분기 통째 skip → 아래 enqueueThreadTurn = **현행 바이트 동일**(회귀 0).
  // ★Part B — push 반환값이 진짜 게이트(채널 존재+open). 종전 `inflightTurns.has` 게이트는
  // 제거: claude 어댑터가 result 수신 시 채널을 즉시 close 하므로(Part A), result 후 턴 finally
  // 의 map delete 사이(수 초 가능한 async 구간)에 도착한 메시지는 채널이 이미 닫혀 있어
  // push 가 false 를 반환한다 — 이때 fall-through 해 아래 enqueueThreadTurn = **새 턴**(ADR
  // "result 후 도착 = 다음 턴" 시맨틱 정합, 조용한 드롭 0).
  // ★끼워넣기 → 아니면 직렬 줄 → 차례에 `beforeTurn` → 턴 — 순서·판정은 `admitTurn` 한 곳(2026-11-01 뽑음, 실행으로 잰다).
  //  ★Part B — 끼워넣기 게이트는 push 반환값(채널 존재+open). 결과 뒤 꼬리 창(채널이 이미 닫힘)·받지 않는 턴(채널 없음)에 온 말은 **새 턴**이다
  //   (ADR "result 후 도착 = 다음 턴", 조용한 드롭 0). flag off 면 끼워넣기 판정을 건너뛴다 = 줄 경로 그대로.
  // 큐-취소(ADR 2026-07-15) — 클라 correlationId 를 큐 항목 식별 키로 전달. 미부여(텔레그램·cli·스케줄·합성 turn)는 익명 항목 = 취소 불가.
  return admitTurn(msg, {
    steeringEnabled: STEERING_ENABLED,
    steerable: m => steerable(m) && !nextRequests.divert(m.threadKey, m.seenNextStarts),
    channels: steeringChannels,
    onSteered: (m) => {
      console.log(inboundLine(m, "steer"));
      const turn = inflightTurns.get(m.threadKey);
      if (turn !== undefined) turn.steered = (turn.steered ?? 0) + 1;
      publishInboundEcho(m); // 사용자 메시지 landed 표시(별도 턴 안 만듦).
      // ★이 핸들러는 *즉시* resolve 하므로 POST /messages 가 원래 턴 종료 전에 반환한다 — STEERED_TURN_RESULT 로 http-bridge 가
      //  `{steered:true}` 를 답해 대시보드가 작업 중을 유지한다(2026-07-20). 비-대시보드 채널은 반환값을 안 쓴다.
      return STEERED_TURN_RESULT as unknown as void;
    },
    onQueued: (m, behind) => {
      console.log(inboundLine(m, behind ? "queued" : "new"));
      if (steerable(m)) attachRecoveryNotice(m);
      // 도착 알림 — 진행 중 도구가 «그 대화에 사람이 말을 걸었다» 를 줄 선 말의 턴 시작 전에 알게(§17 R1-1 · `queuedMessageNotice`).
      bus.publish(queuedMessageNotice(m));
    },
    onSkipped: (m, skip) => console.log(`${inboundLine(m, "skipped")} — ${skip}`),
    queuedBehind: threadHasQueuedTurn,
    enqueue: enqueueThreadTurn,
    run: (m) => {
      // ★재개 턴이 **실제로 시작됐다** — 차례의 `beforeTurn` 이 통과한 바로 다음(한도 자동 이어가기 §3.4 «울렸다» 의 정의).
      //  끝나면(무엇으로 끝나든) 그 턴이 맡은 세대를 내려놓는다 — 안 그러면 끝난 항목이 재시작 때 대기로 돌아온다.
      //  넘겨받기를 못 적었으면 이 차례는 돌지 않는다(fail-closed — 행은 뒤로 미뤄져 실행기가 정산 없이 다시 건다 · `claimLimitResume`).
      //  사용자가 할 일의 대기(`wait`)는 재개 타이머가 아니라 지나지 않는다 — 못 적을 때 미루는 행 시각이 대기에선 시한이다(2026-12-26).
      if (m.triggerRun?.kind === "schedule" && m.triggerRun.wait !== true) {
        const run = { id: m.triggerRun.id, session: turnSessionOf(m) };
        if (!claimLimitResume(run.id, run.session)) return Promise.resolve();
        return handler(m).finally(() => releaseLimitResume(run.id, run.session));
      }
      return handler(m);
    },
    // ★시작 전에 취소되면 그 메시지가 쥔 것(선택지 질문 · 회수 안내)을 놓는다(2026-10-28) — 이 항목은 이후 절대 시작되지 않는다(`gatedTask` 의 sentinel).
    queueOpts: {
      id: msg.correlationId,
      onCancel: () => releaseUnstarted(msg),
    },
  });
};

// 채널·재주입이 받는 입구 — 종료 중이면 맨 앞에서 거절한다(2026-10-09 적대 검토: 종료 중 도착한 메시지가 새 턴을
//  열어 셸·잡을 만들다 force-exit 에 잘렸고, 종료 통지는 이미 지나가 그 턴은 아무에게도 «중단» 을 말하지 못했다).
const serializedHandler: MessageHandler = refuseWhileClosing(() => shuttingDown, placeUnsteerable(queueHandler));

// 완료 재주입(onWorkerComplete)이 메인 핸들러를 재진입할 수 있게 등록 (W-I1 단일 인격).
// 재주입도 직렬 큐를 타도록 serializedHandler 를 넘긴다(완료-turn ↔ 유저 turn 직렬).
installNextRequests({
  busy: threadHasQueuedTurn, archived: sessionArchived, closing: () => shuttingDown || restartAccepted,
  submit: serializedHandler,
  changed: data => bus.publish({ type: 'next-requests.changed', ts: Date.now(), payload: { ...data, bootId: getUpdateBoot().bootId } }),
});
onThreadIdle(nextRequests.idle);
onSessionArchived(key => nextRequests.noteStop(key, 'archived'));
registerWorkerHandler(serializedHandler);
// 핸들러를 안 거치는 잡 통지(실패 raw 통지·완료 안전망)의 egress 사본 — 완료 보고 합성 턴과 **같은 해석·발송**(2026-12-15).
registerWorkerEgress(async (input, noticeText, copyOf) => {
  await fanOutEgress(await resolveTurnEgress(input), noticeText, bus, input.threadKey, copyOf);
});

const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownProgress.step("중단 기록·통지");
  console.log(
    `tiguclaw daemon: received ${signal}, shutting down (진행 중 턴 ${inflightTurns.size + listExternalTurns().length}건)`,
  );
  // ★자기 보전 시계를 **맨 먼저** 세운다 (2026-11-17). 아래 중단 기록(`llm.turn_error`)이 그 구독을 깨워, 종료 중에 점검이
  //  새로 돌았다 — 백업 단계는 동기 `VACUUM INTO` 라 그동안 종료 전체가 멈춘다(실측 07:37:33 종료 시작 → 07:37:39 503MB 백업 완료).
  //  평상시의 실패 깨우기는 그대로다(종료가 시작된 뒤에만 멈춘다). 이미 돌던 틱은 동기라 끝난 뒤에야 여기 온다.
  stopSelfMaintenance();
  // ★진행 중이던 메인 턴에 **정직 통지** (2026-08-01 A5, 실사고).
  //  종전엔 레지스트리 주석만 "재시작 정직" 이라고 적혀 있었고 알리는 코드는 없었다. 그래서
  //  배포 재시작이 사용자 턴을 죽였을 때 사용자는 **그냥 답이 안 오는 것**으로 겪었다
  //  (00:10:42 질문 → 00:13:22 재시작 → 7분 뒤 "응답이 없다" 신고).
  //  매니저 잡은 이미 부팅 복구가 "데몬 재시작으로 중단" 을 통지한다(recoverInterruptedJobs).
  //  메인 턴만 없었다 — 그 비대칭을 없앤다.
  //  ★채널 stop() **전에** 해야 한다(아래에서 채널이 닫히면 발송 경로가 사라진다).
  //  발송 실패는 삼킨다 — 통지 실패가 종료를 막으면 안 된다(force-exit 백스톱 1500ms).
  // ★슬래시 명령(`/compact`)은 모델 턴이 아니다 (2026-09-29 전체 검토) — 진행 중 목록엔 있어야 하지만(`/stop`·
  //  `/health`) 여기서 «생성 중이던 응답이 사라졌다» 는 기록(`llm.turn_error` — 건강 점검이 실패 턴으로 센다)과
  //  통지를 받으면 거짓이다. 로그만 남긴다.
  for (const [k, v] of inflightTurns) {
    if (v.command === true) console.log(`daemon: 진행 중이던 명령 중단 — ${k}(모델 턴 아님, 중단 기록·통지 없음)`);
  }
  const allInflight = [
    ...[...inflightTurns.entries()].filter(([, v]) => v.command !== true).map(([k, v]) => [k, v] as const),
    ...listExternalTurns().map(([k, v]) => [k, v] as const),
  ];
  if (allInflight.length > 0) {
    const keys = allInflight.map(([k]) => k);
    console.log(`daemon: 진행 중 턴 ${keys.length}건 중단 통지 — ${keys.join(", ")}`);
    // ★통지보다 먼저 **기록**을 남긴다 (2026-08-01 두 번째 실사고).
    //  통지는 채널이 있어야 닿는다 — 엔드포인트·게이트웨이 호출은 이미 죽은 HTTP 연결이라
    //  아무도 못 받는다. 그런데 그 호출들은 **경계(iteration close·turn_done) 전에** 죽으면
    //  이벤트가 하나도 발행되지 않아 DB 에 흔적이 0 이었다 — 나중에 "왜 답이 없었나" 를
    //  DB 로도 못 밝혔다. 실패했는데 *아무것도* 안 보이는 형상. 통지가 닿든 안 닿든
    //  `llm.turn_error` 는 남긴다(SKIP_TYPES 밖이라 영속된다).
    for (const [key, t] of allInflight) {
      try {
        bus.publish({
          type: "llm.turn_error",
          ts: Date.now(),
          payload: {
            threadKey: key,
            channel: t.channel,
            error: `${DAEMON_RESTART_INTERRUPTED} (${signal}) — the response being generated was not kept.`,
            reason: "daemon-restart",
          },
        });
      } catch (e) {
        console.error(`daemon: 중단 기록 실패(${key}): ${String(e)}`);
      }
    }
    const n = await notifyInterruptedTurns(
      allInflight.map(([, v]) => v),
      deliverOutbound,
      (channel, reason) => console.error(`daemon: 중단 통지 실패(${channel}): ${reason}`),
    );
    console.log(`daemon: 중단 기록 ${keys.length}건 · 통지 ${n}/${keys.length}건 성공.`);
  }
  // ★자식 프로세스 정리를 **맨 앞으로** (2026-07-28). 종전엔 채널·서비스 정지가 끝난 뒤에야
  //  외부 MCP·백그라운드 셸을 정리했는데, 그 앞단이 1500ms force-exit 백스톱을 넘기면
  //  자식 정리에 **도달하지 못했다**(실측 2건: 종료 시작 2초 뒤 force exit, 사이에 자식
  //  정리 로그 없음). 채널·서비스는 소켓이라 프로세스가 죽으면 OS 가 회수하지만, 자식
  //  프로세스는 우리가 안 죽이면 영구 고아다(외부 MCP 는 부팅 reaper 도 없음).
  //  → 되돌릴 수 없는 것(고아)을 먼저, 저절로 회수되는 것(소켓)을 나중에.
  // 활동 표시 타이머 정리 — 소켓과 달리 OS 가 회수해 주지 않고, 남으면 graceful
  // shutdown 의 이벤트 루프가 안 비어 force exit 로 밀린다. 동기·무해.
  stopAllChannelActivity();
  shutdownProgress.step("외부 MCP 정리");
  try {
    const { closeAllExternalMcp } = await import("./core/external-mcp.js");
    await closeAllExternalMcp();
  } catch (e) {
    console.error(
      `external-mcp close failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // ★await 필수 — killAllBgShells 가 async(내부 process.kill/taskkill)라 시그널 발송이
  //  실제로 끝나야 한다. killTree(그룹 전체)라 손자까지 함께 정리된다.
  shutdownProgress.step("백그라운드 셸 정리");
  try {
    const { killAllBgShells } = await import(
      "./core/llm-runtime/capabilities/file-ops-mcp.js"
    );
    await killAllBgShells();
  } catch (e) {
    console.error(
      `bg-shells kill failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // 채널 → 서비스. ★항목을 배열에서 **꺼낸 뒤** 부른다(`drainStops`) — 끄기·제거와 겹쳐도 stop 1회, 순회 중
  //  앞 항목이 빠져도 뒤를 안 건너뛴다(2026-11-20, C1). 채널 소비가 끝난 뒤 새로 붙은 채널은 보지 못한다(한계).
  await drainStops(
    channels,
    (name) => shutdownProgress.step(`채널 ${name} 정지`),
    (name, err) => console.error(`${name} stop failed: ${err}`),
  );
  await drainStops(
    serviceStops,
    (name) => shutdownProgress.step(`서비스 ${name} 정지`),
    (name, err) => console.error(`service ${name} stop failed: ${err}`),
  );
  // (자식 정리는 위로 옮겼다 — force-exit 백스톱에 잘리지 않게. 아래 exit 훅이 최후 그물.)
  process.exit(0);
};

// (최후 그물 = 자식을 spawn 하는 모듈이 자기 exit 훅을 등록한다 — file-ops-mcp.ts 의
//  백그라운드 셸, external-mcp.ts 의 stdio 자식. 소유자가 정리한다 = index 가 캡처할
//  static import 를 늘리지 않고, 자식이 없는 런타임엔 훅도 안 걸린다.)

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

// 최후 그물은 **파일 로깅 직후**(≈200행)로 옮겼다 — 부팅 구간이 그물 밖이던 것을 닫는다
// (2026-08-11). 데몬이 재기동됐는데 로그에 원인이 없으면 `/logs` 로도 못 본다.

for (const ch of channels) {
  // 아웃바운드 능력 등록(ADR 2026-07-16 §D1/§D3) — 코어 채널(cli/telegram)이 `outbound` 를
  // 표명하면 코어 레지스트리에 등록(switch→데이터 등록). plugin 채널은 위 loader 가 이미 등록
  // (여기 push 된 plugin 객체엔 outbound 없음 → 이중 등록 0). start 성공 여부와 무관하게 등록.
  if (ch.outbound !== undefined) registerChannelOutbound(ch.name, ch.outbound);
  try {
    await ch.start(serializedHandler);
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    console.error(`${ch.name} failed: ${err}`);
  }
}

// 채널 presence 등록 (ADR 2026-07-16 §D4 Phase A / U4) — 산 channels[] 를 진실원으로
// http-bridge GET /channels 에 노출(순수 가시성, outbound 라우팅 무관). 코어·플러그인 채널
// 모두 로드된 것을 "up" 으로. ★텔레그램 토큰 부재로 push 안 된 경우(위 line 183 warn 분기)는
// "존재하나 꺼짐"을 사용자가 보도록 disabled 로 명시 추가(토큰 있으면 이미 channels[] 에 있어
// 중복 추가 금지). kind 는 표시용 — Phase A 는 채널별 특수 로직 없이 c.name 을 그대로 쓴다.
{
  // outbound 능력 플래그(ADR 2026-07-16 §D4 Phase B2) — 코어 레지스트리(위 등록 완료)를 조회해
  // canDeliver(`deliver` 표명)·hasDefaultTarget(`defaultOutboundTarget()` non-null)을 채운다.
  // 컴포저 egress 셀렉터가 hasDefaultTarget 채널만 노출(U3). defaultOutboundTarget 은 sync|async
  // 둘 다 허용(interface) — await 로 통일. 조회 실패(예외)는 false(무해·안전 기본). §0: 채널명
  // 하드코딩 0(레지스트리 조회만).
  const outboundFlags = async (
    name: string,
  ): Promise<{ canDeliver: boolean; hasDefaultTarget: boolean }> => {
    const o = getChannelOutbound(name);
    if (o === undefined) return { canDeliver: false, hasDefaultTarget: false };
    let hasDefaultTarget = false;
    try {
      const t =
        o.defaultOutboundTarget !== undefined
          ? await o.defaultOutboundTarget()
          : null;
      hasDefaultTarget = typeof t === "string" && t.trim() !== "";
    } catch {
      hasDefaultTarget = false;
    }
    return { canDeliver: o.deliver !== undefined, hasDefaultTarget };
  };
  // 범용 presence — 채널이 스스로 status 선언(§12.4). 미선언 채널(cli·http-bridge)은
  // `?? "up"` 폴백(회귀 0). 무토큰 telegram 플러그인은 자기 channels[] 에 있고 status:
  // "disabled" 를 보고하므로, 옛 `name:"telegram"` 하드코딩 특수분기가 불필요(§0 순개선).
  const presence: ChannelPresence[] = await Promise.all(
    channels.map(async (c) => ({
      name: c.name,
      kind: c.name,
      // ★지금 값을 읽는다 — 채널이 뒤에 status 를 내려도(폴링 사망 등) 부팅 때 값으로 굳지 않게(2026-10-09 적대 검토).
      get status() {
        return c.status ?? "up";
      },
      // 이 채널을 제공하는 플러그인 — **나르기만** 한다(2026-09-08). 화면이 아이콘을
      // 부르려면 필요하다. 표시 이름은 카탈로그가 만든다(별도 필드 없음).
      ...((): { plugin?: string } => {
        const p = channelPluginName(c.name);
        return p === undefined ? {} : { plugin: p };
      })(),
      ...(await outboundFlags(c.name)),
    })),
  );
  setChannelPresence(presence);
}

// 재시작으로 중단된 백그라운드 매니저를 사용자에게 정직 통지 (채널 start 후 — raw 아웃바운드).
await recoverInterruptedJobs();

// 재시작 전에 전달됐지만 아직 시작하지 못한 세션 간 메시지를 받은 대화의 줄에 다시 넣는다(2026-12-26).
startSessionMessages({ closing: () => shuttingDown });

// 자가 업데이트 실패 통지 — 위임 CLI update(telegram /update)가 실패·롤백하면 조용히 옛
// 버전으로 재가동될 뿐 요청자는 원인을 못 봤다(윈도우 "빌드 실패"). CLI 가 롤백 전 남긴
// <home>/.update-failed 마커를 부팅 시 1회 소비해 실패 단계+로그 경로를 요청자에게 통지 후
// 삭제(멱등). best-effort — 파싱·발송 실패해도 마커는 삭제(재시도 루프 없음).
// ★귀속은 마커의 요청 세션(`notify.threadKey`)이다 (2026-11-25 Windows 관측: 실패가 요청 대화 대신 `dashboard:default` 에 기록됐다).
//  세션이 없는 옛 마커는 종전대로 기본 세션 — 지어내지 않는다. 판정은 `updateOriginSession` 하나(직접 모드 즉시 통지와 같이 쓴다).
// ★«읽었다» 와 «배달됐다» 를 가른다 — 배달 결과(`delivered`)를 보고, 안 갔으면 그렇다고 남긴다.
const deliverUpdateNotice = async (notify: unknown, text: string, what: string): Promise<boolean> => {
  const n = (notify ?? {}) as { channel?: unknown; target?: unknown };
  const origin = updateOriginSession(notify);
  try {
    const r = await deliverOutbound({
      channel: typeof n.channel === "string" ? n.channel : "cli",
      target: typeof n.target === "string" ? n.target : null,
      text,
      bus,
      observeThreadKey: origin ?? DEFAULT_SESSION_ID,
      ...(origin !== undefined ? { originThreadKey: origin } : {}),
    });
    if (r?.delivered === true) return true;
    console.error(`self-update: ${what} 기록은 읽었지만 통지는 배달되지 않았습니다: ${r?.reason ?? "unknown"}`);
  } catch (e) {
    console.error(`self-update: ${what} 기록은 읽었지만 통지 배달이 실패했습니다: ${e instanceof Error ? e.message : String(e)}`);
  }
  return false;
};
/**
 * 실패 마커 하나를 소비·통지한다. 고정 경로를 **원자적 rename 으로 선점**한 뒤 선점한 파일만 읽고·통지하고·지운다 — 비교 뒤 지우는 사이에
 *  CLI 가 새 기록을 쓰면 그것까지 지웠다(설계 R2-1). 선점 뒤 쓰인 기록은 고정 경로에 남아 다음 소비자 몫이다. 한 홈의 소비자는 하나다(홈 잠금).
 * `observed` = 대기 중 이 시도의 실패를 이미 봤다 — 그 사이 기록이 옮겨졌어도(`.unsent-*` 보존) «실패였다» 는 사실로 성공·일반 통지를 막는다.
 * consumed: 실패 기록이 있었다(읽기 오류 포함 — 성공·일반 재시작 통지를 억제) · failure: 시도 판정용({}=못 읽음/깨짐) · attempted: 배달을 시도했다(읽고 해석함) · delivered: 실제 배달(`delivered:true`).
 */
const deliverUpdateFailure = async (
  observed = false,
  source = path.join(getPaths().home, UPDATE_FAILED_MARKER),
  tag = "",
): Promise<{ consumed: boolean; failure: Record<string, unknown> | null; attempted: boolean; delivered: boolean }> => {
  const markerPath = source;
  const claim = `${path.join(getPaths().home, UPDATE_FAILED_MARKER)}.claim-${process.pid}-${Date.now()}${tag}`;
  try {
    await fsp.rename(markerPath, claim);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      // 마커 없음 = 실패 아님. 대기 중 봤던 기록이 그 사이 옮겨졌으면 옆 보존본이다 — 아래 쓸기가 그 좌표로 따로 보낸다.
      if (observed) console.error("self-update: 대기 중 본 실패 기록이 통지 전에 옆 보존본(.update-failed.unsent-*)으로 옮겨졌습니다 — 보존본 쓸기에서 따로 배달합니다.");
      return { consumed: observed, failure: observed ? {} : null, attempted: false, delivered: false };
    }
    console.error(`self-update: 실패 기록을 선점하지 못했습니다(성공 통지는 보류, 파일은 그대로): ${e instanceof Error ? e.message : String(e)}`);
    return { consumed: true, failure: {}, attempted: false, delivered: false };
  }
  let raw: string;
  // ★디렉터리 기록(2026-11-27 §15 G3) — POSIX 에서 link 를 못 쓰는 홈의 옆 보존은 «완성본 `record.json` 을 담은 디렉터리» 다(대체하지 않는 공개 수단).
  let isDir = false;
  // ★symlink 공개(2026-11-27 §16 b) — POSIX 에서 link 를 못 쓰는 홈의 고정 슬롯은 같은 폴더의 완성 임시본(`.update-failed.next-*`)을 가리키는 상대 링크일 수 있다.
  //  선점은 링크 자체를 옮기고 읽기는 따라간다. 배달 뒤 그 임시본도 지운다(옛 판 소비자는 링크만 지워 임시본이 남는다 — 다시 나가지는 않는다).
  let linkTarget: string | null = null;
  try {
    const t = await fsp.readlink(claim);
    if (/^\.update-failed\.next-[^/\\]+$/.test(t)) linkTarget = path.join(path.dirname(claim), t);
    else console.error(`self-update: 실패 기록 링크의 대상이 임시본 이름이 아니라 대상은 지우지 않습니다(${t}).`);
  } catch {
    /* 링크가 아니다(EINVAL) — 파일·디렉터리 기록 */
  }
  try {
    try {
      raw = await fsp.readFile(claim, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EISDIR") throw e;
      isDir = true;
      raw = await fsp.readFile(path.join(claim, "record.json"), "utf8");
    }
  } catch (e) {
    // ★못 읽은 것과 읽어서 깨진 것은 다르다(구현 검토 I1 #3) — 유일한 기록을 지우지 않는다. 성공·일반 통지는 막는다.
    console.error(`self-update: 선점한 실패 기록을 읽지 못했습니다(${claim} 에 보존, 통지 안 함): ${e instanceof Error ? e.message : String(e)}`);
    return { consumed: true, failure: {}, attempted: false, delivered: false };
  }
  let data: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object") data = parsed as Record<string, unknown>;
  } catch {
    /* 아래에서 남긴다 */
  }
  let delivered = false;
  if (data === null) console.error("self-update: 실패 기록이 깨져 통지하지 못했습니다(선점본은 지웁니다).");
  else delivered = await deliverUpdateNotice(data.notify, updateFailedText(data as Parameters<typeof updateFailedText>[0]), "업데이트 실패");
  try {
    // 디렉터리 기록은 소비한 `record.json` 만 지우고 빈 디렉터리만 치운다 — 다른 항목이 있으면 선점본째 보존(재귀 삭제하지 않는다 — §15 I1 #6).
    if (isDir) {
      await fsp.unlink(path.join(claim, "record.json"));
      await fsp.rmdir(claim).catch((e: unknown) => console.error(`self-update: 소비한 디렉터리 기록에 다른 항목이 있어 남겨 둡니다(${claim}): ${e instanceof Error ? e.message : String(e)}`));
    } else await fsp.unlink(claim);
    if (linkTarget !== null) await fsp.unlink(linkTarget);
  } catch {
    /* 권한 — 선점본이 남을 뿐 고정 경로는 비어 있다 */
  }
  return { consumed: true, failure: data ?? {}, attempted: data !== null, delivered };
};
const bootUpdateFailure = await deliverUpdateFailure();
const updateFailedNotified = bootUpdateFailure.consumed;

// 성공 통지는 현재 boot/revision 증거만 허용한다. legacy/비성공 기록의 보존과
// 이번 boot의 일반 재시작 알림은 별개다. pending 대기 소진은 별도 receipt로 남겨
// 생산자가 원문 CAS로 늦게 confirmed를 쓰는 경로를 막지 않는다.
// ★다른 시도의 실패는 이 시도의 성공을 막지 않는다(`sameUpdateAttempt`) — 대기 중 이 시도의 실패가 나타나면 **이번 부팅에** 그 원문을 통지한다
//  (종전엔 대기만 끝내고 실패는 다음 부팅까지 남았다).
const updateNotified = await (async (): Promise<boolean> => {
  const result = await consumeUpdateMarker({
    boot: getUpdateBoot(),
    failure: bootUpdateFailure.consumed ? bootUpdateFailure.failure : null,
    read: async (name: string) => {
      try { return await fsp.readFile(path.join(getPaths().home, name), "utf8"); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
    },
    write: async (name: string, raw: string) => {
      await fsp.writeFile(path.join(getPaths().home, name), raw, "utf8");
    },
    remove: async (name: string, raw: string) => {
      const file = path.join(getPaths().home, name);
      if (await fsp.readFile(file, "utf8") === raw) await fsp.unlink(file);
    },
  });
  if (result.data) await deliverUpdateNotice(result.data.notify, translate("srv.update.complete"), "업데이트 완료");
  // 대기 중 이 시도의 실패를 봤다 — 이번 부팅에 통지한다(선점한 원문으로). 그때 `handled` 는 이미 참이다.
  if (typeof result.failureRaw === "string") await deliverUpdateFailure(true);
  // Only this boot's success, failure or first bounded wait suppresses Restart complete.
  return result.handled;
})();

// ★옆 보존본도 각자 한 번 (2026-11-25 §14). 미소비 실패가 겹치면 생산자는 앞선 기록을 덮지 않고 `.update-failed.unsent-*` 로 옮긴다 —
//  그 이름엔 완성본만 들어간다(빈 예약을 rename 으로 덮는다). 종전엔 «보존만» 이라 두 요청 중 하나는 결과를 영영 못 받았다(승인된 손실이 아니었다).
//  고정 경로와 **같은 함수**(선점 → 읽기 → 그 기록의 좌표로 배달 → 삭제)로 하나씩 보낸다. 성공 판정 뒤에 돈다 — 같은 시도에 성공과 실패가 함께 있을 수 없다
//  (생산자는 재가동 실패일 때만 실패를 쓰고 pending 을 failed 로 바꾼다). 일반 재시작 통지는 고정 경로와 같은 규칙: 실패 기록을 소비했으면 보내지 않는다.
//  `.claim-*`(중단된 소비 — 배달됐는지 모른다)·`.next-*`(쓰는 중·공개 미확정)는 대상이 아니다. 옛 판 소비자는 이 이름을 읽지 않는다 — 현 판 이상의 첫 부팅이 보낸다.
const updateAsideNotified = await (async (): Promise<boolean> => {
  const unsentPrefix = `${UPDATE_FAILED_MARKER}.unsent-`;
  let names: string[] = [];
  try {
    names = (await fsp.readdir(getPaths().home)).filter((n) => n.startsWith(unsentPrefix) && !n.includes(".claim-")).sort();
  } catch (e) {
    console.error(`self-update: 옆 보존 실패 기록 목록을 읽지 못했습니다(배달 안 함, 파일은 그대로): ${e instanceof Error ? e.message : String(e)}`);
  }
  let tried = 0;
  let sent = 0;
  let consumed = false;
  for (const [i, n] of names.entries()) {
    const r = await deliverUpdateFailure(false, path.join(getPaths().home, n), `-u${i}`);
    if (r.consumed) consumed = true;
    if (r.attempted) tried++;
    if (r.delivered) sent++;
  }
  // 발견·시도·배달을 가른다 — 빈 예약·깨짐·읽기 실패는 시도가 아니다(설계 D2 구현 검토 I1-1).
  if (names.length > 0) console.error(`self-update: 옆 보존 실패 기록 — 발견 ${names.length}건 · 요청 좌표로 배달 시도 ${tried}건 · 배달 ${sent}건.`);
  return consumed;
})();
// ★부팅 결과 처리 끝 (2026-11-27 §15 G1 (2)) — 여기까지는 `/update` 를 받지 않고(`runSelfUpdate` busy) `/health` 가 처리 중이라 알린다(터미널 CLI 가
//  정지·재시작 직전에 본다). 단조: 한 번 끝이면 이 부팅에선 다시 처리 중이 되지 않는다. 일반 재시작 통지는 업데이트 결과와 무관해 이 구간 밖이다.
endBootUpdateResults();

// 매 부팅 재시작 통지 — 업데이트 통지가 없었던 부팅(=일반 /restart · 크래시 · launchd
// 자동재시작)이면 가장 최근 텔레그램 상대에게 "✅ Restart complete" 1회. 대상은 DB 의 최근
// 대화(설정·seed 불필요 — /restart 명령자도 최근 thread 라 자동 커버). best-effort —
// 대상 없거나(설치 직후) 발송 실패해도 부팅 무영향. v1: 디바운스 없음(크래시 루프는
// launchd/schtasks respawn 스로틀에 의존, "계속 죽는다" 신호로도 유용).
// ★사용자가 자기 reboot 스케줄로 재시작 통지를 이미 굴리면(대개 이름 들어간 개인화 문구)
// built-in 은 물러나 중복을 피한다. 그런 스케줄이 없을 때(신규 설치 등)만 built-in 이 기본
// 통지를 담당 — /restart '완료 알림' 약속을 제로 셋업으로 충족하면서 중복 0.
if (!updateNotified && !updateFailedNotified && !updateAsideNotified) {
  try {
    const hasRebootSchedule =
      listSchedules({ onlyEnabled: true, triggerType: "reboot" }).length > 0;
    if (!hasRebootSchedule) {
      const chatId = getMostRecentTelegramChatId();
      const text = translate("srv.restart.complete");
      // 단일 통로 — telegram 이면 발송+관측(대시보드 표시), 대상 없으면(설치 직후) cli 로 콘솔만.
      // 세션 귀속 = 기본 세션(재시작 통지 = 세션 없는 시스템 발화 → dashboard:default 표시).
      await deliverOutbound({
        channel: chatId !== null ? "telegram" : "cli",
        target: chatId,
        text,
        bus,
        observeThreadKey: DEFAULT_SESSION_ID,
      });
    }
  } catch (e) {
    console.error(
      `restart-notify: 부팅 통지 실패: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
}

// 모델 풀 단일-provider 소프트 경고 (부팅 1회) — 폴백 그물 부재 가시화.
const poolWarn = poolDiversityWarning();
if (poolWarn !== null) console.warn(poolWarn);

// 모델 프로파일 검증 진단 (부팅 1회, ADR model-profiles (d)) — 댕글링 fallback·순환·빈 풀·
// 무효 shape 를 로그로 표면화. never-throw at boot: 경고+강등만(데몬 거부 금지). resolve-time
// cycle-guard(resolveProfileChain)가 실집행이라 여기서는 사용자 가시화가 목적.
// provider 설정 검증 경고(무시되는 항목·모르는 필드)도 여기서 낸다 — `diagnose=true` 로 부르는 곳이 없어 경고가 죽어 있었다(재검토 P2).
loadModelProviders(process.cwd(), true);
for (const issue of [...diagnoseModelProfiles(), ...unresolvedModelSpecs()]) {
  console.warn(`⚠️ [model-profiles] ${issue}`);
}

console.log("tiguclaw daemon: ready");

// daemon.boot event — scheduler v1.1 reboot trigger contract §3.
// 모든 채널·plugin 이 wire 된 후 publish (race 0). reboot trigger subscribe 가
// 이미 startTrigger 시점에 박힘 (synchronous subscribe). publisher 격리는
// EventBus 의 try/catch 가 흡수 — 데몬 부팅 자체에 영향 0.
bus.publish({
  type: "daemon.boot",
  ts: Date.now(),
  payload: {
    pid: process.pid,
    channels: channels.map((c) => c.name),
    hostname: os.hostname(),
  },
});
