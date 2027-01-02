import { failureNoticeOf, partialReportOf, withFailureNotice, withPartialReport, withReceivedUsage } from "../partial-failure.js";
/**
 * 영역 A 세 번째 어댑터 — OpenAI Codex backend (ChatGPT OAuth).
 *
 * 진실 소스:
 *  - `_workspace/region_a_v31_oauth_architect_contract.md` §4 (V3.1 OAuth flow)
 *  - `_workspace/codex_strengthening_v51prime_architect_contract.md` (V5.1' 강화 —
 *    OpenClaw payload 답습 + V3.3 raw fetch 복원 + input 누적 세션 재개)
 *
 * V5.1' 강화 (2026-05-23):
 *  - V5.1 의 `@openai/agents` SDK 위임 폐기 — raw fetch + SSE 본체 V3.3 답습.
 *  - payload 최소 필드 (`{model, instructions, input, stream:true, store:false,
 *    prompt_cache_key, tools}`). 그 밖은 안 보낸다.
 *
 * ★★**«금지 필드» 목록을 정정한다 (2026-09-10 실측).** 종전 이 자리는
 *  `parallel_tool_calls·tool_choice·truncation·max_output_tokens` 등을 **«금지»** 라고
 *  적고 있었는데, 그건 재본 적 없는 말이었다 — OpenClaw payload 모양을 답습하며 «안
 *  보낸다» 가 «못 보낸다» 로 굳은 것이다. 격리 프로브로 직접 쏴 본 결과는 두 갈래다:
 *
 *   백엔드가 **실제로 거절**하는 것(400):
 *     `store: true`                → `Store must be set to false`
 *     `previous_response_id`       → `Unsupported parameter`
 *     `prompt_cache_options`(ttl·mode·breakpoint) → `Unsupported parameter`
 *     `service_tier: "flex"|"auto"` → `Unsupported service_tier`
 *     `reasoning.effort: "none"` on gpt-6-astra → `Unsupported value`
 *
 *   **받아 주는데 우리가 안 보내던** 것(200):
 *     `tool_choice: "none"|"auto"` · `tool_choice.allowed_tools` ·
 *     `parallel_tool_calls: false` · `service_tier: "priority"|"default"`
 *
 * ★이 구분이 중요한 이유: 공식 문서가 «도구를 배열에서 **빼지 말고** `allowed_tools`·
 *  `tool_choice` 로 제한하라»(프리픽스 캐시 보존)고 처방하는데, 위 «금지» 한 줄 때문에
 *  그 처방을 **시도조차 안 하게** 된다. 재지 않은 말을 금지선으로 적어 두면 그건 결정이
 *  아니라 벽이다([[feedback_verify_before_asserting]]).
 * ★그렇다고 지금 final flush 의 `tools: []` 를 `tool_choice:"none"` 으로 바꿔도 **이득은
 *  0이다** — 같은 요청이 `reasoning.effort` 도 바꾸고, 문서상 그것만으로도 프리픽스가
 *  무효가 된다. 바꿀 값이 생기는 건 «턴마다 도구 집합이 흔들리는» 자리다.
 *  - `previous_response_id` 폐기 → `input` 배열에 prior user/assistant 누적으로 세션 재개.
 *  - `prompt_cache_key` + session/thread headers: stable account/thread UUID (unknown account keeps legacy key).
 *  - SSE parser 의 `response.completed` event 에서 `response.id` 추출 → sessionId 매핑.
 *  - SYSTEM_PROMPT 인라인 (claude 어댑터 동일 본문, 단일 인격 보존) — carry-over.
 *  - AGENT.md / memory index / context snippet user prompt prepend — carry-over.
 *  - `codex-${response.id}` prefix sid + V3 hex sid 가드 (`resp_` prefix) — carry-over.
 *  - `_mcp-bridge.ts` 보존 (V5.2+ 도구 통합용 — import 만 제거).
 *
 * OpenClaw 참조 (사용자 명시 영구 원칙):
 *  - `openai-transport-stream.ts` L802-828 `buildOpenAIResponsesParams` — payload 본체
 *  - `openai-transport-stream.ts` L822-826 — `model / input / stream / prompt_cache_key`
 *  - `openai-responses-payload-policy.ts` L109-119 — `storeMode:"disable"` 분기 → store:false
 *  - `openai-codex-provider.ts` L44 — `OPENAI_CODEX_BASE_URL`
 *
 * 위험 layer (V3.1 4 layer + V5.1' 갱신):
 *  (1) ToS 회색지대 — personal use only, multi-user/production 미보장.
 *  (2) 비공식 endpoint 깨짐 — backend 정책 변화 시 즉시 영향. OpenClaw 정합으로 완화.
 *  (3) token 만료 — V3.3 auto refresh 박힘.
 *  (4) V4.0 어댑터 풀 폴백 — claude 어댑터 자동 합류.
 *  (5) store:false (V5.1 의 store:true 폐기) — OpenAI 서버 저장 0, 클라이언트 측 누적.
 *
 * 라이선스 정합:
 *  - `@openauthjs/openauth` MIT — PKCE 표준 위임.
 *  - 본 어댑터의 transform 층 (HTTP + JSON payload + SSE event 파싱) = 직접 구현
 *    (README §직접 만들 것 vs 라이브러리 의 "채널 어댑터" 면).
 */
import { codexSessionIdentity } from "./_codex-session-identity.js";
import { randomBytes, randomUUID } from "node:crypto";
import {
  prefixFingerprint,
  describeFingerprint,
  rememberFingerprint,
  rememberToolNames,
  describeToolChange,
} from "../prefix-fingerprint.js";
import {
  agentSizeWarning,
  readAgent,
  readSystem,
} from "../../identity.js";
import {
  assembleUserPrompt,
  composeSystemChannel,
  formatAttachments,
  formatConversationContext,
  formatMemoryIndex,
  memoryScopeFor,
  formatMemorySnippet,
  formatModelProfiles,
  splitSystemContext,
} from "../../prompt-assembly.js";
import { withoutPromptAnswer } from "../../prompt-answer-context.js";
import { claimToolNames, keepClaimed, probeBridgeTools } from "../tool-name-claim.js";
import { formatEnvContext, localTimeZone } from "../../runtime-env.js";
import { createMemoryMcpServer } from "../../memory-mcp.js";
import { retrieveContext } from "../../memory.js";
import { translate } from "../../i18n.js";
import { describeFailureBody, redactSecrets } from "../../outbound-sanitize.js";
import { createSteeringLedger } from "./_steering-ledger.js";
import { isAuthRejected, isRateLimited } from "../rate-limit.js";
import { createFileOpsMcpServer } from "../capabilities/file-ops-mcp.js";
import { createTodoMcpServer } from "../capabilities/todo-mcp.js";
import { createSessionToolsMcpServer } from "../capabilities/session-tools-mcp.js";
import { createDirectivesMcpServer } from "../capabilities/directives-mcp.js";
import {
  createSkillInvokeMcpServer,
  discoverSkills,
  formatSkillIndex,
} from "../capabilities/skill-registry.js";
import {
  createSpawnAgentMcpServer,
  discoverAgents,
  formatAgentIndex,
} from "../capabilities/agent-registry.js";
import { createWorkerMcpServer } from "../capabilities/worker-registry.js";
import { createEndpointToolsMcpServer } from "../capabilities/endpoint-tools-mcp.js";
import { createCommandToolsMcpServer } from "../capabilities/command-tools-mcp.js";
import { createMcpAdminMcpServer } from "../capabilities/mcp-admin-mcp.js";
import { createModelSettingsMcpServer } from "../capabilities/model-settings-mcp.js";
import { reaches, turnKindOf } from "../capability-reach.js";
import { canReplay, isReplaySafeTool, markToolDispatch } from "../replay-safety.js";
import { createHomeWidgetsMcpServer } from "../capabilities/home-widgets-mcp.js";
import { getConnectedExternalMcpBridges, isProjectMcpCwd } from "../../external-mcp.js";
import { createUpdateSelfMcpServer } from "../capabilities/update-self-mcp.js";
import { createMaintenanceMcpServer } from "../capabilities/maintenance-mcp.js";
import { notifyDestFromCoords } from "../../self-update.js";
import { createReplyIntentMcpServer } from "../capabilities/reply-intent-mcp.js";
import { createSendFileMcpServer } from "../capabilities/send-file-mcp.js";
import { createNotifyOwnerMcpServer } from "../capabilities/notify-owner-mcp.js";
import { createToolRecallMcpServer } from "../capabilities/tool-recall-mcp.js";
import { createToolOutputLedger } from "../tool-output-ledger.js";
import {
  CodexContextLimitError, hasExplicitContextLimit, pressureSnapshot,
  committedPressureAnchor, matchedPressureChars, currentPressureCeiling,
  type PressureAnchor, type PressureSnapshot,
} from "./_codex-pressure.js";
import { oldToolOutputCandidates, compactOldToolOutputs, incomingToolResultChars } from "./openai-codex-oauth-history.js";
import { recordTokenDensity, tokenDensityOf } from "../../../store/token-density.js";
import { createPromptOptionsMcpServer } from "../capabilities/prompt-options-mcp.js";
import { createProjectRegistryMcpServer } from "../capabilities/project-registry.js";
import { createFindCapabilitiesMcpServer } from "../capabilities/find-capabilities-mcp.js";
import { getPaths } from "../../paths.js";
import { createGaugeReporter } from "../../context-gauge.js";
import { getEventBus } from "../../eventbus.js";
import { loadModelInputLimits } from "../../settings.js";
import { resolveReasoningEffort,
  catalogReasoningFloor,
  catalogSupportsToolSearch,
} from "../model-catalog.js";
import { foldCodexTools, namespaceMatches, toolSearchStats, withoutToolSearch, withRestoredToolSearch } from "./_codex-tool-folding.js";
import {
  runPreToolUseHooks,
  runPostToolUseHooks,
  formatToolBlock,
} from "../../entry/hook-runner.js";
import type {
  RegionAActivityPayload,
  RegionASdkInput,
  RegionASdkOutput,
  RegionAToolCallDeltaPayload,
  RequestUsageEntry,
} from "../types.js";
import { REGION_A_SYSTEM_PROMPT as SYSTEM_PROMPT } from "./_shared-sysprompt.js";
import { adaptClaudeMcpServer, adaptSharedClaudeMcpServer } from "./_mcp-bridge.js";
import { placeInstructions, type CodexWireItem } from "./_codex-instructions-placement.js";
import { summarizeInputComposition } from "./_codex-input-composition.js";
import { formatRequestSpans, formatTurnTiming, requestSpans, summarizeTurnTiming, type RequestSpans, type TurnBounds } from "./_request-timing.js";
import { codexSpeedBody } from "./_openai-speed.js";
import { buildActivityDetail, buildActivityDetailFromJson } from "./_activity-detail.js";
import { buildActivityDiffFromJson, buildActivityFileFromJson } from "./_activity-diff.js";
import { buildActivityInput, buildActivityInputFromJson } from "./_activity-input.js";
import { buildActivityOutput } from "./_activity-output.js";
import { createDeltaStream } from "./_delta-stream.js";
import { createIdleTimer, IdleTimeoutError } from "../idle-timeout.js";
import { linkAbort, TurnTimeoutError } from "../turn-timeout.js";
import { composeSwallowedFailure } from "../swallowed-failure.js";
import { watchToolStart } from "../tool-watchdog.js";
import { needsClosingReport, onlyTurnEndingTools, TURN_MAX_MODEL_CALLS } from "./_turn-completion.js";
import { hasVisibleReply } from "../../next-message-suggestion.js";
import {
  isCheckinGuardedThread,
  JOB_OWNING_TOOL_CALL_TIMEOUT_MS,
} from "../../worker-jobs.js";
import {
  extractAccountId,
  sleep,
} from "./openai-codex-oauth-auth.js";
import {
  getAuthProvider,
  AuthProviderMissingError,
} from "../auth-registry.js";
import {
  CODEX_BASE_URL,
  parseCapEnv,
  parsePosIntEnv,
  buildMediaContentItems,
  type ResponseMediaItem,
  buildTurnHistory, turnCompaction,
  historyCapUsedFor,
  mediaCharsOf,
  requestCeilingChars,
  buildSteeringInputItem,
  appendToolResultsToInput,
  collectTurnItems,
  newSseObservation,
  parseCodexSseObserved,
  newCodexItemObservation,
  compatibleReplayOutput,
  formatCodexDebugInput,
  type CodexProgressKind,
  type CodexSseResult,
  type ResponseInputItem,
} from "./openai-codex-oauth-history.js";
import { splitMcpToolContent, emptyToolText, readObservationFromContent, withoutReadObservation } from "./_mcp-content.js";
import {
  addUsage,
  describeTally,
  hitPct,
  newTally,
} from "../cache-collapse.js";

// ★순수 구조 분해 (2026-07-16) — 공개 export 표면 100% 보존용 배럴 re-export.
// 외부 importer(index.ts·llm-runtime/index.ts·scripts/{doctor,codex-auth,e2e-compaction})
// 는 계속 이 파일에서 import 한다. auth/history 로 이동한 공개 심볼을 그대로 재노출.
export * from "./openai-codex-oauth-auth.js";
import {
  capAdvice,
  isCheckpointDue,
  isWindowEnd,
  iterLabel,
  shouldStopContinuing,
  willAutoContinue,
  capFlushPrompt,
  withinWindow,
} from "./openai-codex-oauth-loop.js";
export * from "./openai-codex-oauth-history.js";
export * from "./openai-codex-oauth-loop.js";

const CODEX_DEFAULT_MODEL = "gpt-5.5";

/** codex 모델 해석 — 턴 밖(예: /compact)에서도 같은 규칙을 쓰도록 단일화(상수 중복 0). */
export const resolveCodexModel = (explicit?: string): string =>
  explicit ?? process.env.OPENAI_CODEX_MODEL ?? CODEX_DEFAULT_MODEL;

// fetch 전송 견고성 parity — claude/openai 어댑터는 SDK 내장 retry 가 있으나
// codex 는 raw fetch → transient 전송 실패(undici throw)·일시 backend 에러를
// 흡수해 불필요한 풀 폴백을 줄인다. transient 만 재시도(4xx 429 제외는 즉시 throw).
/**
 * ★백엔드가 200 스트림 안에서 보고한 실패 (2026-07-30).
 *
 * HTTP 5xx 와 **같은 부류**다 — 요청은 도달했고 백엔드가 처리에 실패했다. 다만 이 백엔드는
 * 상태코드가 아니라 `error`/`response.failed` 이벤트로 알려서 기존 transient 게이트를
 * 비껴갔고, 그 결과 "모델이 침묵" 으로 오진돼 nudge 3회를 태운 뒤 턴이 죽었다.
 * 같은 요청 재전송은 **부작용이 없다** — 도구는 로컬에서 이미 실행됐고 inputArray 에
 * 결과가 들어 있어, 재전송은 "다음 스텝을 다시 물어보는 것" 일 뿐이다.
 */
class CodexBackendFailureError extends Error {
  /**
   * @param why      사람이 읽는 사유(내부 로그용 — 원문 raw 를 포함할 수 있다).
   * @param userWhy  사용자 대면 사유. raw 원문을 뺀 판. 이 둘을 나누지 않았을 때
   *                 백엔드 JSON 400자가 그대로 텔레그램 답장에 실렸다.
   * @param retryable `response.incomplete`(max_output_tokens·content_filter)처럼
   *                 **같은 body 를 다시 보내면 같은 결과**인 실패는 false. 재전송이
   *                 27초를 태우고 같은 곳에 도착할 뿐이라, 즉시 올려 복구 경로에 맡긴다.
   *                 일시적 실패라도 글이 이미 화면에 흘렀으면 false 다(다시 보내면 두 번 쓰인다).
   * @param deterministic 같은 요청은 같은 벽인가 — **안내 문구**만 이걸로 고른다. `retryable` 과 따로 둔다:
   *                 «지금 재전송할 수 있나» 와 «사용자가 다시 시도하면 되나» 는 다른 질문이라, 하나로 묶으니
   *                 글이 흐른 뒤의 과부하에 «요청을 바꿔서» 를 권했다(2026-10-10 재검토).
   */
  constructor(
    readonly why: string,
    readonly userWhy: string,
    readonly retryable: boolean,
    readonly deterministic: boolean,
  ) {
    super(`The codex backend reported a request failure — ${userWhy}`);
    this.name = "CodexBackendFailureError";
  }
}

/**
 * ★백엔드 보고 실패 전용 백오프 (2026-07-30 실측 기반).
 *
 * 처음엔 전송 재시도와 같은 [500, 1500] 을 썼는데 **실측에서 5초 만에 포기**했다
 * (외부 설치본 17:59:08 실패 → 17:59:10 → 17:59:13 소진). 백엔드 메시지 자체가
 * "Our servers are currently overloaded. **Please try again later**" 인데 2초를 기다리고
 * 포기한 셈이다. 과부하는 초~분 단위로 풀리므로 더 길게·더 많이 기다린다.
 * 총 대기 = 1+3+8+15 = 27초. 턴 타임아웃 안에서 소화되고, 그동안 사용자는 "진행 중"으로 본다
 * (조르는 게 아니라 같은 요청 재전송이라 토큰도 안 태운다).
 */
const CODEX_BACKEND_FAIL_BACKOFF_MS = [1_000, 3_000, 8_000, 15_000];

/**
 * 백엔드 실패별 **실효 대책**. 재시도가 무의미한 실패에 "다시 시도" 를 권하지 않는다.
 * `max_output_tokens` = 모델 내장 출력 상한을 reasoning 이 다 태운 것 → 요청을 쪼개는 게
 * 유일한 대책인데 종전엔 그 말이 어디에도 안 나갔다(검토 지적 2026-07-31).
 */
/** 회귀 검사용 — 안내 문구를 **동작으로** 볼 수 있게(에러 객체 없이 두 축만 준다). */
export const codexFailureAdviceForTest = (userWhy: string, deterministic: boolean): string =>
  codexFailureAdvice({ userWhy, deterministic } as CodexBackendFailureError);

const codexFailureAdvice = (e: CodexBackendFailureError): string => {
  if (!e.deterministic) return translate("srv.codex.advice.retry");
  if (e.userWhy.includes("max_output_tokens")) return translate("srv.codex.advice.outputLimit");
  if (e.userWhy.includes("content_filter")) return translate("srv.codex.advice.contentFilter");
  return translate("srv.codex.advice.changeRequest");
};


const CODEX_FETCH_MAX_RETRIES = 2;
const CODEX_FETCH_BACKOFF_MS = [500, 1500];

/**
 * **서버가 응답 도중 연결을 끊었다** — 헤더(200)를 받은 뒤 본문을 읽다가 소켓이 닫힌 것(undici `TypeError: terminated` ←
 * `SocketError: other side closed` · `ECONNRESET` 류). 이유는 서버 쪽이라 알 수 없지만, **끊긴 뒤 무엇을 할지는 우리가 정한다**
 * (2026-10-10 사용자 — 맥·윈도우 돌쇠에서 10-07 부터 하루 1~4건, 전부 사용자 손으로 «이어서 진행해줘» 가 필요했다).
 * ★우리 쪽 중단(유휴·턴 시한·/stop)은 여기 안 온다 — 호출부가 signal 로 먼저 거른다.
 */
const CUT_CODES = new Set(["UND_ERR_SOCKET", "ECONNRESET", "EPIPE"]);
/** 사슬의 오류 코드 — 판정과 로그(«왜 끊겼나» 를 로그만으로 가르게)가 같이 쓴다. */
const causeCodes = (e: unknown): string[] => {
  const out: string[] = [];
  for (let cur: unknown = e, depth = 0; cur !== null && typeof cur === "object" && depth < 4; depth += 1) {
    const c = cur as { code?: unknown; cause?: unknown };
    if (typeof c.code === "string") out.push(c.code);
    cur = c.cause;
  }
  return out;
};
export const isCodexStreamCut = (e: unknown): boolean => {
  const codes = causeCodes(e);
  // undici 본문 시한은 우리 쪽 무진전과 같은 성질 — 무진전 재개의 몫이다(끊김으로 세면 그 관측이 빠진다, 재검토 F5).
  if (codes.includes("UND_ERR_BODY_TIMEOUT")) return false;
  if (codes.some((c) => CUT_CODES.has(c))) return true;
  for (let cur: unknown = e, depth = 0; cur !== null && typeof cur === "object" && depth < 4; depth += 1) {
    const c = cur as { name?: unknown; message?: unknown; cause?: unknown };
    if (c.name === "TypeError" && c.message === "terminated") return true;
    cur = c.cause;
  }
  return false;
};
/** 끊김 복구 — 요청 하나당 횟수와 대기. 그래도 끊기면 종전처럼 정직하게 실패한다(결과 확인·다시 요청 안내). */
const CODEX_CUT_BACKOFF_MS = [1_000, 3_000];
/** 글을 쓰던 중 끊겼을 때 이어 쓰게 하는 지시 — 모델 대면 문장. */
const CODEX_CUT_CONTINUE_NUDGE =
  "[연결이 끊겨 바로 앞 답변이 중간에 잘렸습니다] 잘린 바로 그 지점부터 이어서 쓰세요. 앞에 쓴 내용을 다시 쓰지 말고, 잘린 문장이면 그 문장의 나머지부터 시작하세요.";
const RETRIABLE_STATUS = new Set([429, 500, 502, 503, 504]);

// soft checkpoint 간격 (25·50·75… 마다 진행 nudge). 강제 마무리 아님.
const CODEX_MAX_TOOL_ITERATIONS = parseCapEnv(
  process.env.CODEX_MAX_TOOL_ITERATIONS,
);

// ★절대 백스톱(HARD ceiling) — agentic 루프의 진짜 상한. 런어웨이 최후 방어(무한 루프
//  0 보장). 일상에선 도달 안 함: 모델이 자연히 도구를 멈추면(toolCalls.length===0 →
//  break, claude 동형) 그게 진짜 완료 신호이고, 그 전에 stall 가드/턴 타임아웃이 무진전을
//  컷하기 때문. 여기까지 도달할 때만 마지막 슬롯에서 강제 "tools:[] 마무리"(final-flush).
//  기본 150 = 옛 25 cap 의 6배 → 위키급 대작업(도구 30~50+)도 자연 완주 여유 충분.
//  parsePosIntEnv 재사용(양수 정수만, 아니면 150). CODEX_MAX_TOOL_ITERATIONS(간격)와
//  독립 env override — 둘 다 데몬 재시작만으로 조정. 매직넘버 금지(상수+주석).
/**
 * **누적 백스톱** — 이어가기를 포함한 한 턴의 절대 상한 (2026-08-31, 적대 검토 P4).
 *
 * ★`CODEX_MAX_TOOL_ITERATIONS_HARD` 는 이제 *한 창*의 상한이고 이어가면 창이 옮겨진다.
 *  그러면 무엇이 진짜 런어웨이를 막나 — 처음엔 *"잡 점검이 활동 기준으로 맡는다"* 고
 *  적었는데 **양끝을 확인하니 거짓이었다**: 점검의 종료 조건이
 *  `toolEvents===0 && textEvents===0 && inFlight.size===0` 이라 **도구를 계속 도는
 *  런어웨이는 원리적으로 `silent` 가 아니고**, `WORKER_TIMEOUT_MS` 기본값은 무한이다.
 * ★실측 최대 정당 작업이 **149회**였다(`Read×75·Bash×75·Grep×33·Edit×32`). 그 10배를
 *  둔다 — 정당한 대작업은 안 닿고 진짜 런어웨이는 멈춘다. 닿으면 **크게 로그**한다
 *  (종전 백스톱은 아무 줄도 안 찍고 발동해 "자꾸 걸린다" 를 역추론해야 했다).
 */
// 값은 세 어댑터 공용(`_turn-completion.ts` — openai 의 `maxTurns` 도 이것이다).
const CODEX_MAX_TOTAL_ITERATIONS = TURN_MAX_MODEL_CALLS;

const CODEX_MAX_TOOL_ITERATIONS_HARD = parsePosIntEnv(
  process.env.CODEX_MAX_TOOL_ITERATIONS_HARD,
  150,
);

// ── codex 무진전(no-progress) 감지 + 같은 컨텍스트 스텝 재개 (ADR 2026-07-02) ──────────
// codex raw fetch + 수동 SSE 리더는 read 타임아웃이 없어 백엔드 무응답 시 영원히 대기한다.
// ★진전 기준 가드: SSE 실측 결과 codex 는 "생각 중" response.in_progress heartbeat 만 흘리고
// (output/tool 0), 답/도구가 시작되면 output_text.delta·function_call 이 온다. 그래서 타이머를
// *진전 이벤트(output_text.delta·function_call)에만* reset — in_progress 엔 안 함. 그러면:
//   · 답/도구가 흐르는 스트림 = 아무리 길어도 안 잘림(진전 beat).
//   · in_progress 만 N분(dead=무바이트 포함) = 진짜 무진전 → 컷 → 같은 body 로 재개.
// blunt 시간 cap(정상 긴 작업도 자름)의 위험을 없앤 정밀 가드. 모델 폴백 아님(codex 안에서
// 닫음). 남는 한계: 답 전 *순수 reasoning* 이 N분 초과면 컷(codex 가 생각을 content 로 안 흘림
// = 근본 한계) — N 넉넉+env 튜닝으로 극단만.
const READ_ONLY_VERB = /^(?:read|list|find|search|get|describe|show)_/;
/**
 * ★우리 도구 이름 규약은 **하나가 아니다** (2026-07-31 3차 검토, 재현됨).
 *  `list_projects`(동사_명사)와 `project_list`(명사_동사)가 공존하는데 위 정규식은
 *  앞쪽만 안다. 그래서 순수 읽기 전용인 `project_capabilities`(라이브 124회)·
 *  `project_list`·`maintenance_status` 가 부작용으로 분류돼 **502 에서 claude 폴백을
 *  잃었다**. 부작용이 0인 도구라 순손실이었다.
 *
 *  뒤쪽 규약도 판정한다. 단 **변형 동사로 시작하면 제외**한다 — `update_status` 같은
 *  이름이 생겼을 때 읽기 전용으로 오판하면 폴백이 부작용을 **중복 실행**하기 때문이다.
 *  두 오판의 대가가 비대칭이라(폴백 상실 < 중복 실행) 이쪽만 보수적으로 막는다.
 */
const READ_ONLY_SUFFIX = /_(?:list|status|capabilities|info)$/;
const MUTATION_VERB =
  /^(?:add|create|write|edit|update|set|delete|remove|register|unregister|cancel|kill|stop|start|restart|run|send|spawn|steer|invoke|install|uninstall|move|rename|approve|reject)_/;
const READ_ONLY_EXACT = new Set<string>([
  // 이름 규약 밖의 SDK/빌트인 도구(대문자 시작) — 규약이 없으니 여기 명시.
  "Read",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "NotebookRead",
  // 부작용이 있지만 **재실행이 무해**한 것들(멱등·표시 전용).
  "reply_to_current_message",
  "update_todos",
  // ★`look` — 화면을 보기만 한다(클릭·입력 없음). 폴백이 되불러도 무해하다.
  //  ★**형제인 `do` 는 여기 없다** — 되돌릴 수 없는 조작이라 폴백이 되부르면 **두 번 누른다.**
  //   이름이 둘로 갈린 덕에 그 구분이 이 목록에서 한눈에 보인다(2026-09-19, `look`/`do`).
  //  ★**정규식으로 넓히지 않았다**: 그러면 앞으로 생길 이름이 아무도 결정하지 않은 채
  //   읽기전용이 된다. `fix-fallout` 회귀가 강제하는 성질이 정확히 «새 도구마다 사람이
  //   결정한다» 라, 규약을 넓히면 그 성질을 무력화한다.
  "look",
]);
export const isReadOnlyTool = (name: string): boolean =>
  READ_ONLY_EXACT.has(name) ||
  READ_ONLY_VERB.test(name) ||
  (READ_ONLY_SUFFIX.test(name) && !MUTATION_VERB.test(name));
const isSideEffectTool = (name: string): boolean => !isReadOnlyTool(name);

/** codex 무진전(output/tool 무수신) 한계(ms). first/idle 공통. env override. */
const CODEX_NO_PROGRESS_MS = parsePosIntEnv(
  process.env.CODEX_NO_PROGRESS_MS,
  300_000,
);
/** 무진전 시 같은 스텝(같은 body) 최대 재개 횟수. env override. */
const CODEX_STALL_MAX_RETRIES = parsePosIntEnv(
  process.env.CODEX_STALL_MAX_RETRIES,
  2,
);
/** 재개 사이 backoff(ms) — 백엔드 회복 여유. env override. */
const CODEX_STALL_BACKOFF_MS = parsePosIntEnv(
  process.env.CODEX_STALL_BACKOFF_MS,
  5_000,
);

// ── codex 단일 SSE 턴 절대 wall-clock 캡 (trickle 가드, 2026-07-03) ─────────────────────
// ★근본 원인(실측): 위 progressTimer(CODEX_NO_PROGRESS_MS)는 진전 이벤트
// (output_text.delta·function_call)마다 beat=리셋된다. 그래서 codex 백엔드가 델타를
// *찔끔찔끔*(trickle; 예: 2분마다 한 조각) 흘리면 5분 무진전 가드가 *영영 안 터지고*
// 한 SSE 턴이 8~22분을 끈다(라이브 2026-07-03: 위키 매니저 한 턴 8분 + 22분 trickle 정지
// → 30분 매니저 wall-clock 상한만이 죽임). no-progress 가드도 도구 타임아웃(v0.3.12)도
// 못 잡음(도구 hang 아니라 SSE trickle이라).
//
// 이건 progressTimer(dead=무진전)와 *직교*하는 단일 SSE 턴 절대 wall-clock 캡이다:
//   · dead(무진전 5분)  = progressTimer(리셋됨) 담당.
//   · trickle(느리게 흐름 10분) = 이 캡(리셋 안 됨) 담당.
// 무장 시각부터 리셋 없이 이 시간을 넘으면, 진전 여부와 무관하게 idleAc 를 abort →
// effectiveAc(linkAbort) 전파 → fetch/parseCodexSse throw → 기존 catch 의
// IdleTimeoutError 분기가 그대로 *같은 컨텍스트 재개*(progressTimer 발화와 동일 경로,
// 실패 아님). IdleTimeoutError 재사용(shared idle-timeout.ts·facade MODEL_REJECTED_PATTERNS
// 불변식 미변경).
//
// codex 수동 raw-fetch 루프 전용 — claude/openai 는 SDK가 스트림/타임아웃을 관리하므로
// 이미 이 보호를 가진다(parity 복구, cross-adapter 폴백 아님 — codex 안에서 닫음).
//
// ★blunt-cap 트레이드오프: 정상적으로 10분+ 스트리밍하는 긴 생성을 오살할 위험이 있다.
// 단일 codex 턴이 10분+ 순수 스트리밍은 극히 드물고, 컷 후 *실패가 아니라 같은 컨텍스트
// 재개*(위 stall-resume 경로)라 정당한 긴 턴도 spiky 열화에서 완주 기회를 얻는다.
// 넉넉한 10분 기본값 + env 튜닝으로 이 오살을 완화한다.
/** codex 단일 SSE 턴 절대 wall-clock 상한(ms) — 리셋 안 됨(trickle 가드). env override. */
const CODEX_TURN_MAX_MS = parsePosIntEnv(
  process.env.CODEX_TURN_MAX_MS,
  600_000,
);

// codex 개별 도구 호출의 wall-clock 상한은 **폐기됐다** (2026-07-28, 근본 수정).
// 경계가 역전돼 있었다 — 도구 자체(Bash 120~600s) < MCP 브리지(11분) 로 설계해 놓고
// 그보다 바깥인 어댑터가 8분으로 조여, 정상 진행 중인 작업(특히 서브에이전트)을
// "무응답"으로 잘랐다. 모델은 그 에러를 보고 같은 일을 매니저로 다시 띄웠다(작업 충돌).
// 이제 경계는 각 층이 소유한다: 도구 자체 → 잡 상한(WORKER_TIMEOUT_MS) → MCP callTool 천장 →
// 사용자 /stop. 잡을 소유하는 브리지는 JOB_OWNING_TOOL_CALL_TIMEOUT_MS 로 천장을 넘긴다.
// 이 순서(안쪽이 조이고 바깥이 느슨)는 `scripts/regression/timeout-layering.ts` 가 지킨다.
// env CODEX_TOOL_TIMEOUT_MS 는 더 이상 읽지 않는다.

// 도구 조기 경고(tool-slow)는 **공통 엔진**으로 이관됐다 (2026-07-28, 딥리뷰 D):
// `core/llm-runtime/tool-watchdog.ts`. 임계·도구별 override·경고 문구·llm.tool_slow 이벤트가
// 거기 한 곳에 있고 claude/openai 도 같은 것을 쓴다. env 는 TOOL_SLOW_WARN_MS
// (구 CODEX_TOOL_SLOW_WARN_MS 도 계속 읽음 — 기존 설정 무파손).

// persistence 보강 (2026-05-27, contract Q1(B)) — codex 전용 instructions delta.
// claude 는 SDK 도구 루프가 작업 완료까지 자율 persistence (코드 차원). codex 는 우리
// 수동 while 루프라 모델이 도구를 일찍 끊지 않도록 prompt 로 유도하는 책임이 추가.
// 이건 인격 분기가 아니라 *행동을 claude 에 맞추는 parity 정합* (사용자가 보는 행동 = 둘 다
// 끝까지 일함). 공유 SYSTEM_PROMPT 뒤에 append → 공유 헌법 우선, persistence 는 codex 전용
// 보강. claude 어댑터(options.systemPrompt = SYSTEM_PROMPT)는 무영향 → SYSTEM_PROMPT_HASH
// 무변 → claude 세션 회귀 0. 공유 sysprompt 의 「사용자 동사 보호」 정정(턴 경계 vs 턴 내부)과
// 의미 정합 — 아래 4번째 bullet 이 두 문서의 일관성을 명시.
const CODEX_PERSISTENCE_PROMPT = [
  "작업 수행 지속성 (persistence):",
  "- 주어진 작업이 완료될 때까지 필요한 도구를 계속 사용하세요. 한 도구를 쓰고 중간 보고만 한 뒤 멈추지 마세요.",
  "- 작업이 아직 끝나지 않았는데 텍스트만 내고 멈추려는 충동을 억제하세요. 다음 필요한 도구 호출을 이어서 수행하세요.",
  "- 중간에 사용자에게 「계속할까요?」 류의 확인을 구하려고 멈추지 마세요 — 이미 받은 요청은 자율적으로 완수합니다. 단, 위험 도구(파일·디렉터리 삭제, 외부 메시지 발송, 시스템 변경, 자격 증명, 자기 코어·헌법 수정 등) 사전 승인은 「보안 책임」 섹션대로 예외로 유지하고, 그 외 일상 작업은 묻지 말고 진행하세요.",
  "- 위 「사용자 동사 보호」와 충돌하지 않습니다: 동사 보호는 *다른 종류의 작업으로 전환*을 막는 것이고, persistence 는 *주어진 그 작업을 끝까지* 하라는 것입니다. 현재 동사 범위 안에서는 끝까지, 다음 동사로는 넘어가지 않습니다.",
  "- 모든 작업이 실제로 완료되고 더 호출할 도구가 없을 때, 사용자에게 결과를 요약한 최종 텍스트를 반드시 작성하세요. 빈 응답으로 끝내지 마세요.",
].join("\n");

/**
 * V5.3 — MCP tool list → OpenAI Responses `tools` shape 변환.
 *
 * MCP JSON Schema를 그대로 매핑하고 strict:false로 선택 필드를 보존한다.
 * 2026-09-20 실제 백엔드에서 생략 시 선택 region/frameId까지 강제 생성됨을 재현했다.
 *
 * MCP Tool shape (modelcontextprotocol/sdk):
 *   { name, description?, inputSchema: { type:"object", properties?, required? } }
 *
 * Codex Responses tools 원소:
 *   { type:"function", name, description, parameters }
 */
/**
 * 브리지의 도구를 **등록한다** — 이름→브리지 지도와 노출 목록을 한 번에 채운다.
 *
 * ★같은 세 조각(선언·지도·push)이 **열아홉 번** 반복됐다(실측 278줄). 하나만 빠져도
 *  조용하다: 지도에 없으면 모델이 부를 때 «모르는 도구» 가 되고, 목록에 없으면 있는 능력이
 *  안 보인다. 세 곳을 손으로 맞추는 자리는 언젠가 어긋난다.
 * ★**플러그인 브리지는 이 문을 안 쓴다** — 거긴 «먼저 잡은 쪽이 갖는다»(`claimToolNames`)가
 *  더 붙어 모양이 다르다. 다른 것을 같게 만들면 그게 다음 사고다.
 * ★순서는 호출 순서 그대로다 — 모델에 보이는 도구 목록 순서를 바꾸지 않는다.
 */
const registerBridgeTools = async <B extends { listTools: () => Promise<unknown[]> }>(
  bridge: B,
  map: Map<string, B>,
  out: unknown[],
): Promise<void> => {
  const tools = await bridge.listTools();
  for (const t of tools) map.set((t as { name: string }).name, bridge);
  out.push(...tools);
};

const convertMcpToolsToResponsesTools = (
  mcpTools: ReadonlyArray<{
    name: string;
    description?: string;
    inputSchema?: unknown;
  }>,
): Array<{
  type: "function";
  name: string;
  description: string;
  parameters: unknown;
  strict: false;
}> =>
  mcpTools.map((t) => ({
    type: "function" as const,
    // MCP/외부 앱의 optional 계약을 보존한다. 검증은 실행 경계의 원래 스키마가 맡는다.
    strict: false as const,
    name: t.name,
    description: t.description ?? "",
    // inputSchema 는 MCP 표준 JSON Schema → Responses `parameters` 직접 매핑.
    // null/undefined 방어: 빈 object schema 로 폴백.
    parameters:
      t.inputSchema !== undefined && t.inputSchema !== null
        ? t.inputSchema
        : { type: "object", properties: {}, required: [] },
  }));

// V3.1 = hello world 1 case 라이브 PASS. V3.3 = token auto refresh.
// V5.1' = raw fetch + SSE 본체 V3.3 답습 + payload 6 필드 + input 누적 + response.id 추출.
// V5.3 = MCP memory 도구 1종 통합 — payload 에 tools 필드 + function_call SSE 3 분기 +
//        agentic loop (max 10) 자체 구현. 도구 turn 은 transcripts 미박음 (role 필터로 자동 격리).
// V5.5 = file-ops MCP server (Read/Glob/Grep 3 종 읽기 전용) 추가 — codex 어댑터만 회수
//        (claude 어댑터는 SDK builtin 그대로). 두 서버 tools 한 배열에 합쳐 8 도구 노출,
//        tool name → bridge 라우팅 테이블로 callTool 디스패치. cwd 외부 path 접근 거부.
// 깨짐 시 error throw — V4 폴백 (claude 어댑터 자동 합류) 후속.

/** 완료된 요청의 원장 사본 — 성공 반환(`withTurnTotals`)과 실패·취소 시도(`withReceivedUsage`)가 같은 모양을 쓴다. */
const requestLedger = (requests: readonly NonNullable<CodexSseResult["usage"]>[]): RequestUsageEntry[] =>
  requests.map(({ inputTokens, outputTokens, cachedTokens, reasoningTokens }) => ({
    inputTokens, outputTokens,
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }));

/**
 * 턴 usage = 마지막 iteration 값(기존 계약 보존) + **턴 전체 합계**(신규, additive).
 *
 * ★왜 합계가 필요한가: codex 는 resume 이 없어 매 iteration 마다 누적 입력을 통째로
 *  재전송한다. 도구를 10번 쓰는 턴은 입력을 10번 보낸다. 그런데 종전엔 마지막 한 번만
 *  기록해 "이 턴이 얼마나 썼나" 를 iteration 수만큼 과소평가했다.
 *  캐시 적중률도 마찬가지 — 합계 기준이라야 "재전송분 중 얼마가 캐시로 처리됐나" 가 된다.
 *
 * iterations<=1 이면 합계가 마지막 값과 같으므로 키를 붙이지 않는다(노이즈 0).
 */
export const withTurnTotals = (
  last: { inputTokens: number; outputTokens: number; cachedTokens?: number } | undefined,
  totals: { iterations: number; inputTokens: number; outputTokens: number; cachedTokens: number },
  requests: readonly NonNullable<CodexSseResult["usage"]>[],
  attemptedRequests?: number,
): RegionASdkOutput["usage"] => {
  // 마지막 요청의 사용량은 없지만 앞서 완료된 요청은 보고됐다(예: 완료 뒤 끊긴 요청 → usage 없는 재전송 성공) — 원장·합계는 살리고
  //  자리값(마지막으로 **관측한** 요청)을 마지막 호출로 내지 않는다(`lastCallUnknown`, openai-agents-sdk 와 같은 계약). 보고된 요청이 없으면 종전대로 없음.
  if (last === undefined) {
    const seen = requests[requests.length - 1];
    if (seen === undefined) return undefined;
    last = { inputTokens: seen.inputTokens, outputTokens: seen.outputTokens, ...(seen.cachedTokens !== undefined ? { cachedTokens: seen.cachedTokens } : {}) };
    const known = withTurnTotals(last, totals, requests, attemptedRequests);
    return known === undefined ? undefined : { ...known, lastCallUnknown: true };
  }
  // 요청별 관측값은 반환 시 복사한다. 이후 루프/호출자의 변경이 기록을 바꾸지 않는다.
  // ★`reasoningTokens` 를 여기서 **버리고 있었다** (2026-09-22, Codex 검토 ②).
  //  파서는 `output_tokens_details.reasoning_tokens` 를 이미 읽어 `usage` 에 담는데,
  //  이 한 줄의 구조분해가 그 키를 안 꺼내서 **요청별 추론 토큰이 소비처에 영영 안 갔다.**
  //  `RunMetrics.reasoningTokens` 필드는 존재했지만 채우는 쪽이 없었다 — 타입에 자리가
  //  있는 것과 값이 흐르는 것은 다르다.
  //  ★미보고는 **생략**이다(0으로 채우지 않는다).
  const requestUsageEntries = requestLedger(requests);
  const coverage = attemptedRequests === undefined ? {} : {
    unreportedRequests: Math.max(0, attemptedRequests - requests.length),
  };
  if (totals.iterations <= 1) return { ...last, requestUsageEntries, ...coverage };
  return {
    ...last,
    requestUsageEntries,
    ...coverage,
    iterations: totals.iterations,
    inputTokensTotal: totals.inputTokens,
    outputTokensTotal: totals.outputTokens,
    cachedTokensTotal: totals.cachedTokens,
  };
};

import { assertLiveModelAllowed } from "../regression-model-guard.js";
import { publishTurnMeta, REASONING_NOT_SENT } from "../turn-meta.js";

export const runOpenAiCodex = async (
  input: RegionASdkInput,
): Promise<RegionASdkOutput> => {
  assertLiveModelAllowed({ fetchOnly: true }); // fetch 로만 통신 — 스텁을 끼운 검사는 통과
  // ★**어댑터 실행 ID** (2026-09-21, Codex 설계). 이 함수 호출 하나를 가리킨다 —
  //  facade 전체 턴도, 서버 response id 도 아니다. 같은 호출 안의 요청 반복·재시도·
  //  closing 에는 유지되고, 새 호출엔 새 값이다.
  //  ★전역 Map·카운터·`prompt_cache_key` 변경 없음. **요청 payload 엔 안 실린다.**
  const run = randomUUID();
  // 턴 시작 — 요청 루프 **앞**(이력 로딩·압축 잠금 대기·도구 준비)을 «턴 준비» 로 재는 기준(`_request-timing.ts`).
  const turnStartAt = Date.now();
  /**
   * ★**직렬화할 그 `body.tools` 에 `send_file` 이 있나** (0/1). 마지막 요청 기준 값을
   *  `[codex-turn-end]` 가 `lastSendFileTool` 로 싣는다 — 기존 `tools=` 노트는 **턴 첫
   *  호출 기준**이라 이름을 달리해 차이를 명시한다.
   * ★`attachmentCallback`(콜백 유무)으로 **대체하지 않는다.** 둘은 다른 것이다 —
   *  `toolsNone`·정책 필터·final flush(`tools:[]`)가 콜백과 무관하게 목록을 바꾼다.
   */
  let lastSendFileTool = 0;
  // ★출처는 라우터가 정한다 — 여기서 추론하지 않는다(`worker:` 접두·본문 금지).
  const origin: string = input.turnOrigin ?? "unknown";
  const attachmentCallback = input.sendAttachment !== undefined ? 1 : 0;
  // 채널/세션 분리(ADR 2026-07-15 §D1) — 세션-정체성(context/transcripts)은 canonical
  // 저장 채널로 키잉(sessionChannel, 미지정 → channel 폴백·회귀 0). 표시/감사는 input.channel
  // 유지 — claude/openai 어댑터와 parity(#2).
  const idChannel = input.sessionChannel ?? input.channel;

  // auth-provider 심(2026-07-18, 계약 §2·§4) — 직접 import 대신 provider-id 레지스트리 조회.
  // "codex" = 이 어댑터 자기 정체성. 부재(Business EXCLUDE 빌드/미인증) → typed 에러 → 기존
  // 폴백(claude 합류). getAccessToken 은 codexAuthProvider→ensureFreshAccessToken 위임이라
  // refresh·만료·토큰저장 경로 무결(간접 경유). 데몬 크래시 0.
  const codexAuth = getAuthProvider("codex");
  if (codexAuth === undefined) {
    throw new AuthProviderMissingError("codex");
  }
  const accessToken = await codexAuth.getAccessToken();
  const accountId = extractAccountId(accessToken);
  const sessionIdentity = codexSessionIdentity(accountId, input.threadKey, getPaths().data);
  // model 우선순위: facade 주입(input.model) > env > 디폴트.
  const model =
    input.model ?? process.env.OPENAI_CODEX_MODEL ?? CODEX_DEFAULT_MODEL;

  // V5.1 carry-over + V7.0 — user prompt prefix 조립 (claude 어댑터 L150-167 동형):
  //   [AGENT body] + [AGENT warning] + [memory index] + [formatMemorySnippet]
  //   + [skill index]  ← V7.0 추가: 현재 turn 의 의도 매칭 면, memorySnippet 다음.
  //   + [user text]
  const agent = readAgent();
  const agentWarn = agentSizeWarning(agent);
  // leanMemory (2026-06-15, architect §2c I-5) — lean child 는 메모리 스니펫·인덱스
  // prepend 생략(장기기억 = 단순작업 잡음). persona(SYSTEM.md/AGENT.md)는 불가침(I-4).
  // openai/claude 어댑터와 동형 신호(I-2).
  // ★역할별 기억 범위 — 판정은 코어 한 곳(`memoryScopeFor`). 자식(서브에이전트·매니저)은
  //  **목록(index)은 안 받고 검색(snippet)만 받는다** — 상수 32.4KB 를 걷되 «필요하면
  //  닿는다» 는 유지한다. `leanMemory`(에이전트가 tools:none 선언)는 종전대로 둘 다 끊는다.
  const memScope = memoryScopeFor(input);
  const memoryIndex = memScope.index ? formatMemoryIndex() : "";
  const memorySnippet = !memScope.snippet
    ? ""
    : formatMemorySnippet(
        retrieveContext(idChannel, input.threadKey, input.text, {
          limit: 5,
        }),
      );
  // V7.0 — 스킬 인덱스 (auto-invoke 가능 스킬만, `disable-model-invocation: true`
  // 제외). 빈 list 면 prepend 0 — 헤더 자체 안 박음.
  // V7.1 — discoverSkills 가 user/project + `plugins/<plugin>/skills/` 모두 회수
  // (source: "plugin" 자동 포함). 본 호출 본문 변경 0, 효력은 자동 반영.
  // V9.3 — input.cwd 전파 → 프로젝트 스킬(`<cwd>/skills`) 발견 정합. 미지정 시 홈.
  // β (2026-05-25): 폴백 cwd 를 process.cwd() → getPaths().home 으로 (claude 어댑터
  //  L131 cwd=home 과 parity — 두 어댑터가 같은 base 에서 스킬·에이전트·프로젝트 스코프
  //  발견). input.cwd 우선순위 유지.
  const discoveryCwd = input.cwd ?? getPaths().home;
  const skills = await discoverSkills(discoveryCwd);
  const skillIndex = formatSkillIndex(skills, turnKindOf(input));
  // V7.2.b — sub-agent 인덱스. depth 0 turn 만 노출 (child turn 은 spawn 도구
  // 미등록 → 인덱스도 박지 않음, 재spawn 유도 0). 빈 list 면 prepend 0.
  const depth = input.subagentDepth ?? 0;
  // ★도구 노출 사다리 — 판정은 `capability-reach.ts` 한 곳(claude·openai 와 같은 표).
  const turnKind = turnKindOf(input);
  // 스킬 서버(`invoke_skill`·`find_skills`)와 `find_capabilities` 의 플러그인 스킬 항목이 **같은** cwd·칸을 쓴다 — 한 번 만들어 둘에 넘긴다(⑥).
  const skillScope = { cwd: discoveryCwd, turn: turnKind };
  const agentIndex =
    depth === 0
      ? formatAgentIndex(await discoverAgents(discoveryCwd))
      : "";
  // 모델 프로파일 인지 — depth 0 만 (agentIndex 게이트 parity). 부재/오류 시 ""(graceful).
  const modelProfiles = depth === 0 ? formatModelProfiles(discoveryCwd) : "";
  // 현재 대화 컨텍스트 — depth 0(실제 사용자 대화)만. sub-agent 는 dest 무관.
  const convoContext =
    depth === 0
      ? formatConversationContext(input)
      : "";

  // 멀티모달 V1 — 현재 turn 첨부 placeholder (경로+메타). 미지정/빈 배열 → "" (회귀 0).
  // codex 는 file-ops MCP read 로 절대경로를 읽음. 이미지 vision 해석 격차는
  // formatAttachments 가 명시 안내(claude 전환)로 처리 (조용한 격차 0, contract Q4).
  const attachmentBlock = formatAttachments(input.attachments);

  // SYSTEM.md(작동 헌법) — 매 turn 최상단 (on-demand Read 아님, 2026-05-27). claude parity.
  const system = readSystem();
  // 환경 자기인지(env 블록, runtime-env.ts) — depth 게이트 없음(전 depth, 계약 §1.4).
  const env = formatEnvContext({ cwd: discoveryCwd });
  // 시스템 컨텍스트(매 turn 주입 스캐폴딩) ↔ 사용자 turn 분리 (2026-05-28 딴소리 fix,
  //  claude 어댑터와 동일 — parity). 첨부 블록은 사용자 turn 쪽으로 그룹.
  // ★안정/휘발 채널 분리 (2026-07-30) — 안정 조각은 `instructions` 로 올라가 프리픽스
  //  캐시를 탄다(아래 payload). 여기 남는 건 턴마다 변하는 조각뿐이라 히스토리 적재량도
  //  같이 줄어든다(헌법이 히스토리에 91번 복제되던 것 — codex 압축 붕괴의 재료였다).
  // 중립 override(게이트웨이) 지정 시 tiguclaw context prefix 전부 스킵(페르소나·컨텍스트 누수 0).
  const { stable: stableContext, volatileParts } =
    input.systemPromptOverride !== undefined
      ? { stable: "", volatileParts: [] as string[] }
      : splitSystemContext({
          system,
          env,
          agent,
          agentWarn,
          convoContext,
          memoryIndex,
          memorySnippet,
          skillIndex,
          agentIndex,
          modelProfiles,
          // 역할 판정의 재료만 넘긴다 — 문구는 코어가 만든다. 넘기는 값이 **하나**라
          // 뒤바꿀 수 없고, 필수 필드라 지우면 타입체크가 막는다(적대 검토 A-F1).
          roleSource: input,
        });
  const userTurnParts = [attachmentBlock, input.text];
  const promptWithMemory = assembleUserPrompt(volatileParts, userTurnParts);

  // instructions = [공유 헌법 + codex persistence delta] + [안정 스캐폴딩]. 턴 안 모든
  // iteration 이 같은 문자열을 보내야 프리픽스 캐시가 걸리므로 루프 밖에서 1회 조립한다.
  const instructions =
    input.systemPromptOverride ??
    composeSystemChannel(
      `${SYSTEM_PROMPT}\n${CODEX_PERSISTENCE_PROMPT}`,
      stableContext,
    );
  const placement = placeInstructions(instructions, { model, neutral: input.systemPromptOverride !== undefined });

  // V5.1' 신규 — input 누적 (prior turn 들 + 현재 turn).
  // V5.3 — agentic loop 중 function_call / function_call_output 을 같은 배열에 append.
  // 멀티모달 — 현재 turn 미디어 첨부(image/PDF)를 native content 로 인코딩해 전달.
  const mediaItems = await buildMediaContentItems(input.attachments);
  // 6b — 롤링 요약 압축 통합 (async — 압축 트리거 시 summarizeViaCodex 1회). 요약
  // 호출은 isolated(히스토리 로딩 X, 도구 X) → 재귀 없음. 실패 시 oldest-drop 폴백.
  /**
   * **이 턴의 추론 강도 — 한 번만 정한다** (2026-09-15 사용자 지적).
   *
   * ★종전엔 본 턴만 프로파일을 탔고 **요약 호출은 `effort:"none"` 을 스스로 박아** 넣었다.
   *  같은 비서의 같은 모델인데 판단이 둘이었고, `gpt-6-astra` 가 'none' 을 거부하자
   *  **요약만 조용히 죽었다** — 매 턴 400 → oldest-drop 으로 오래된 맥락이 잘려나갔다.
   *  사용자는 프로파일을 `low` 로 해뒀는데 요약은 그 값을 **아예 안 읽고** 있었다.
   * ★그래서 값을 **변수 하나로** 묶는다. 두 곳이 같은 함수를 부르게 하는 것보다 낫다 —
   *  부르는 것은 갈릴 수 있지만 변수는 갈릴 수가 없다([[feedback_simple_composable_no_duplication]]).
   * ★`undefined`(미인증·조회 실패·모르는 모델)면 **양쪽 다 필드를 안 보낸다** — 모르는 것에
   *  추측값을 씌우지 않는 종전 규칙 그대로다.
   */
  const turnReasoning = input.reasoning ?? resolveReasoningEffort("codex", model, input.cwd);
  // 턴 시작에 «이 모델 · 이 강도» — 보낼 변수 그대로, 안 보내면 «기본» 표식(`turn-meta.ts`).
  publishTurnMeta({ threadKey: input.threadKey, internal: input.internal, adapter: "codex", model, reasoning: turnReasoning ?? REASONING_NOT_SENT });

  // V5.3 — MCP memory server (claude 어댑터와 동일 instance) in-memory bridge 회수.
  // V5.5 — file-ops MCP server (codex 어댑터 전용 — claude 는 SDK builtin Read/Glob/Grep)
  // 추가. 두 서버의 listTools() 결과를 한 배열에 합쳐 OpenAI Responses tools shape 박음.
  // callTool 디스패치는 tool name → server 매핑 (memory 5종 + file-ops 3종 = 8종).
  // 모든 bridge 를 모아 finally 에서 일괄 close — in-memory transport 누수 방지.
  // (그간 memory/file-ops/reply-intent 3개만 닫혀 todo·skill·send-file·agents·workers·
  // endpoints·commands·extra bridge 가 매 turn 누적됐음, P1.) openai 어댑터의 mcpServers
  // 일괄 close(openai-agents-sdk) 와 동형. 생성하는 모든 bridge 를 여기 push 한다.
  const allBridges: Array<{ close: () => Promise<void> }> = [];
  // 이 실행의 도구 결과 보관함 — 생략된 결과를 같은 턴에서 다시 읽는다(`tool-output-ledger.ts`). 실행이 끝나면 버린다.
  const toolOutputLedger = createToolOutputLedger();
  const memoryBridge = await adaptClaudeMcpServer(createMemoryMcpServer(), "memory");
  // 3b — baseCwd=discoveryCwd(input.cwd ?? home) 주입 → 상대경로 기준점이 턴 cwd
  // (프로젝트). claude(SDK options.cwd) 와 대칭 = #2 parity(ADR 2026-07-06 §3b).
  // threadKey(ADR 2026-07-17 §Phase 2/§6 마감) — codex 백그라운드 셸의
  // shell.started.threadKey 가 실 세션이 되도록 전파(이전엔 baseCwd 만 넘겨 "" 폴백).
  const fileOpsBridge = await adaptClaudeMcpServer(
    // abortSignal — /stop·취소가 실행 중인 포그라운드 셸까지 끊게(G, 2026-07-28).
    createFileOpsMcpServer(discoveryCwd, input.threadKey, {
      abortSignal: input.abortSignal,
    }),
    "file-ops",
  );
  // V7.7 — 태스크 관리 (TodoWrite 동등). claude 는 SDK builtin, codex 만 등록.
  const todoBridge = await adaptClaudeMcpServer(createTodoMcpServer(input.threadKey), "todo");
  // 세션 이름 도구(2026-08-07) — claude/openai 와 동일 의미 등록(#2).
  const sessionToolsBridge = await adaptClaudeMcpServer(
    createSessionToolsMcpServer(input.threadKey, input.userWaiting !== undefined),
    "session-tools",
  );
  // 확정 지침 쓰기(2026-10-13) — confirm_feedback. 등록은 아래에서 표를 거친다(메인만).
  const directivesBridge = await adaptClaudeMcpServer(createDirectivesMcpServer(), "directives");
  // 프로젝트 레지스트리 (register/list/update/forget) — 양 어댑터 공통(#2). 진실은
  // 각 폴더 PROJECT.md, 이 도구는 파싱→얇은 store 인덱스 upsert(단방향, 코어 무참조).
  const projectBridge = await adaptClaudeMcpServer(
    createProjectRegistryMcpServer(input.threadKey, discoveryCwd),
    "projects",
  );
  // V7.8 — invoke_skill 단일 정의(skill-registry) bridge. claude 어댑터도 동일
  // server 등록 (양 어댑터 공통, file-ops 중복 정의 제거 후 통일).
  // V9.3 — 싱글톤 → factory. cwd 는 위 스킬 인덱스(discoverSkills(discoveryCwd))와
  // 동일 소스로 호출 → 인덱스↔invoke cwd 정합(비대칭 해소). β: discoveryCwd = home 폴백.
  const skillBridge = await adaptClaudeMcpServer(
    createSkillInvokeMcpServer(skillScope.cwd, {
      channel: input.channel,
      threadKey: input.threadKey,
      adapter: "codex",
          // 이 턴의 칸 — find_skills 가 자기 칸 스킬만 돌려주게(인덱스와 같은 규칙).
          turn: skillScope.turn,
    }),
    "skills",
  );
  // reply-intent — per-call factory. 무인자 도구 실행 시 클로저로 플래그 set
  // (bridge tool 이라 callTool → onCalled). 함수 지역 변수 → turn 별 격리 (contract §5.2).
  let replyToTrigger = false;
  // 보고 표시 — 보고 기본 생략 턴(`input.reportOmittable`)에만 `report_to_user` 가 실린다(notify-owner-report-contract §3-2). 시도마다 새 클로저.
  let reportMarked = false;
  const replyIntentBridge = await adaptClaudeMcpServer(
    createReplyIntentMcpServer(() => {
      replyToTrigger = true;
    }, input.reportOmittable === true ? { onReport: () => { reportMarked = true; } } : undefined),
    "reply-intent",
  );
  // 런타임 유지보수 detect (2026-07-12, P1) — maintenance_status. 읽기전용·저위험 =
  // memory/projects/skills 와 동일 무조건 등록(claude/openai 와 parity, 계약서 §3.1).
  const maintenanceBridge = await adaptClaudeMcpServer(
    createMaintenanceMcpServer(),
    "maintenance",
  );
  // 무조건 생성되는 bridge 9종 등록 (close 누락 방지).
  allBridges.push(
    memoryBridge,
    fileOpsBridge,
    todoBridge,
    sessionToolsBridge,
    directivesBridge,
    projectBridge,
    skillBridge,
    replyIntentBridge,
    maintenanceBridge,
  );
  // send-file — 네이티브 멱등 아웃바운드 전송 (claude 어댑터와 parity). per-turn
  // dedup Set(클로저 지역) → 같은 경로 재호출 시 실제 전송 차단(멱등 핵심).
  // 채널 전송 클로저가 있을 때만 bridge 생성 → undefined 면 미등록(도구 노출 0).
  const sentFiles = new Set<string>();
  const sendFileBridge =
    input.sendAttachment !== undefined
      ? await adaptClaudeMcpServer(
          createSendFileMcpServer(input.sendAttachment, sentFiles),
          "send-file",
        )
      : undefined;
  if (sendFileBridge !== undefined) allBridges.push(sendFileBridge);
  // notify_owner(2026-10-25) — 자기 잡이 있는 턴(매니저·서브)만. 판정은 팩토리 한 곳(claude/openai 와 같은 조건, 설계 §6).
  const notifyOwnerServer = createNotifyOwnerMcpServer(input);
  const notifyOwnerBridge =
    notifyOwnerServer !== undefined ? await adaptClaudeMcpServer(notifyOwnerServer, "notify-owner") : undefined;
  if (notifyOwnerBridge !== undefined) allBridges.push(notifyOwnerBridge);
  // 앞선 도구 결과 다시 읽기(2026-09-30) — 이력이 요약돼도 원문(`turn_items`)을 되찾는 길. 대화를 클로저로 잡는다(세션 정체성 채널).
  //  ★이 실행의 결과 보관함을 같이 넘긴다(2026-11-19) — 진입 상한·턴 안 압축으로 생략된 결과를 같은 턴에서 읽는다(결과 진입이 같은 보관함에 넣는다).
  const toolRecallBridge = await adaptClaudeMcpServer(
    createToolRecallMcpServer(input, toolOutputLedger),
    "tool-recall",
  );
  allBridges.push(toolRecallBridge);
  // prompt-options(축1, 2026-06-25) — 객관식 선택지 제시 (claude 어댑터와 parity).
  // per-turn dedup Set(클로저 지역) → 같은 질문 재호출 시 중복 렌더 차단. 채널 렌더
  // 클로저가 있을 때만 bridge 생성 → undefined 면 미등록(도구 노출 0). send-file 1:1 동형.
  const askedQuestions = new Set<string>();
  // 선택지를 전달하지 못해 텍스트로 대신 물어야 하는 질문 — 비어 있지 않으면 보고 생략을 증명하지 않는다(판정은 prompt-options 팩토리).
  const fallbackQuestions = new Set<string>();
  const promptOptionsBridge =
    input.presentOptions !== undefined
      ? await adaptClaudeMcpServer(
          createPromptOptionsMcpServer(input.presentOptions, askedQuestions, input.threadKey, fallbackQuestions),
          "prompt-options",
        )
      : undefined;
  if (promptOptionsBridge !== undefined) allBridges.push(promptOptionsBridge);
  // lean 도구 정책 (2026-06-15, architect §2a I-2). 중립 신호 toolPolicy 를 *codex
  // 도구 집합*(bridge MCP 도구들)에서 해석 — 도구명 매핑은 어댑터 안(추상 누수 0, I-3).
  //  - {mode:"none"}: bridge 도구 배열을 빈 배열로 → 도구 0 lean child.
  //    (= gemma 400 graceful·로컬 nano 경로 자연 해결, architect §2a.)
  //  - {mode:"allow"}: 정밀 allowlist 필터 후속(YAGNI §2a) — 안전 degrade = 전체 유지.
  //  - undefined: 현행 전체 도구 (회귀 0). openai/claude 동형 규칙(I-2).
  const toolsNone = input.toolPolicy?.mode === "none";

  // externalTools 패스스루 (ADR 2026-07-25 §Decision-5, 스파이크 §1) — LLM 게이트웨이
  // 전용, tiguclaw 내장 도구(toolPolicy)와 직교(별개 축, architect 결정 불요). 이름 집합은
  // 아래 "unknown tool" 분기 앞 판별에, 스키마는 responsesTools 조립부에서 concat
  // (toolsNone/webSearchEnabled 게이팅 밖 — !toolsNone 이어도 tiguclaw MCP 도구 0 +
  // 앱 함수만 노출이 자연히 성립). 미지정/빈 배열 = 이 turn 은 완전히 무영향(회귀 0).
  const externalToolNames = new Set((input.externalTools ?? []).map((t) => t.name));
  /** 외부 MCP 서버가 제공하는 도구 이름 — 이들은 **언제나 replay 불가**로 본다. */
  const externalMcpToolNames = new Set<string>();
  /** 그중 **외부 MCP 서버**(mcp.json·.mcp.json)의 도구만 — 도구 접기가 서버별 묶음으로 접는다(플러그인은 Claude 처럼 펼친다). */
  const externalServerToolNames = new Set<string>();
  const externalFunctionTools = (input.externalTools ?? []).map((t) => ({
    type: "function" as const,
    // MCP/외부 앱의 optional 계약을 보존한다. 검증은 실행 경계의 원래 스키마가 맡는다.
    strict: false as const,
    name: t.name,
    description: t.description ?? "",
    parameters:
      t.parameters !== undefined && t.parameters !== null
        ? t.parameters
        : { type: "object", properties: {}, required: [] },
  }));
  // 이 turn 에서 모델이 실제로 부른 externalTools 호출 수집(tiguclaw 는 실행하지 않음).
  // 값이 있으면 run() 이 finalText==="" 폴백 유도보다 먼저 조기 반환한다(§ 아래).
  const pendingExternalToolCalls: NonNullable<RegionASdkOutput["externalToolCalls"]> = [];

  // tool name → bridge 라우팅 테이블. function_call 도착 시 어느 server 의 도구인지 판별.
  const toolBridgeMap = new Map<string, typeof memoryBridge>();
  const mcpTools: Awaited<ReturnType<typeof memoryBridge.listTools>> = [];

  if (!toolsNone) {
    // ★여덟은 전부 `subagent` 라 **게이트가 오늘 아무것도 안 바꾼다** — codex 에만 달면
    //  «모델을 바꾸면 서브에이전트가 다른 권한을 갖는» 비대칭만 생긴다(원칙 #2). 등급이
    //  갈리는 것만 게이트한다 — 지금은 `session-tools`·`directives` 이고, 아래에서 건다.
    for (const b of [
      memoryBridge,
      fileOpsBridge,
      todoBridge,
      projectBridge,
      skillBridge,
      replyIntentBridge,
      maintenanceBridge,
      toolRecallBridge,
    ]) {
      await registerBridgeTools(b, toolBridgeMap, mcpTools);
    }
    // ★**사용자의 대화를 고치는 도구는 위임에 안 닿는다** (2026-09-10 사용자). 종전엔 이
    //  브리지가 «항상 켜지는» 목록에 있어 `REACH` 를 안 거쳤고, 그래서 위임받아 1턴 도는
    //  서브에이전트가 `rename_session`·`archive_session` 으로 사용자의 대화를 이름 바꾸거나
    //  보관 처리할 수 있었다. 크기가 아니라 **권한** 문제다. 세 어댑터 동일 게이트.
    if (reaches("session-tools", turnKind)) {
      await registerBridgeTools(sessionToolsBridge, toolBridgeMap, mcpTools);
    }
    // 확정 지침 쓰기 — 사용자 앞에서만 올라가므로 위임 턴엔 안 닿는다(세 어댑터 동일 게이트).
    if (reaches("directives", turnKind)) {
      await registerBridgeTools(directivesBridge, toolBridgeMap, mcpTools);
    }

    // send-file — 채널 전송 클로저가 있을 때만 등록 (claude 어댑터 조건부 주입과 parity).
    if (sendFileBridge !== undefined) {
      await registerBridgeTools(sendFileBridge, toolBridgeMap, mcpTools);
    }

    // notify_owner — 자기 잡이 있는 턴만(팩토리가 정한다).
    if (notifyOwnerBridge !== undefined) {
      await registerBridgeTools(notifyOwnerBridge, toolBridgeMap, mcpTools);
    }

    // prompt-options(축1) — 채널 렌더 클로저가 있을 때만 등록 (claude 어댑터와 parity).
    if (promptOptionsBridge !== undefined) {
      await registerBridgeTools(promptOptionsBridge, toolBridgeMap, mcpTools);
    }

    // V7.2.b — depth 0 turn 만 spawn_agent 등록. child(depth 1) 는 미등록 →
    // 재spawn 물리적 불가. runner = runOpenAiCodex 자기 자신 (circular 회피 인자 주입).
    if (reaches("agents", turnKind)) {
      const spawnServer = createSpawnAgentMcpServer(input);
      // 잡 소유 브리지 — 안쪽 경계(잡 상한 WORKER_TIMEOUT_MS)보다 넉넉한 천장을 넘긴다.
      // 기본 11분을 그대로 쓰면 정상 진행 중인 서브에이전트를 바깥이 먼저 자른다.
      const spawnBridge = await adaptClaudeMcpServer(
        spawnServer,
        "agents",
        JOB_OWNING_TOOL_CALL_TIMEOUT_MS(),
      );
      allBridges.push(spawnBridge);
      await registerBridgeTools(spawnBridge, toolBridgeMap, mcpTools);
    }

    // 백그라운드 매니저 발사 도구 (2026-06-17) — run_in_background/list_workers.
    // depth 0(서브에이전트 아님) + workerDepth 0(매니저 안 아님) turn 만 등록 →
    // 매니저가 또 매니저를 발사 불가(W-I5). spawn_agent depth 가드와 동형. claude/openai
    // 어댑터와 동일 의미(W-I3 — 어댑터 분기 0).
    if (reaches("workers", turnKind)) {
      const workerServer = createWorkerMcpServer(input);
      const workerBridge = await adaptClaudeMcpServer(workerServer, "workers");
      allBridges.push(workerBridge);
      await registerBridgeTools(workerBridge, toolBridgeMap, mcpTools);
    }

    // 커스텀 HTTP 엔드포인트 등록/조회/삭제 도구 (2026-06-18) — register_endpoint/
    // list_endpoints/delete_endpoint. worker 와 *동일* 가드(이 블록은 !toolsNone 안 +
    // depth 0 && workerDepth 0). lean(none = restricted 엔드포인트 턴)이면 이 블록
    // 자체가 미실행 → 엔드포인트가 또 엔드포인트를 만드는 재귀 자연 차단. claude/openai
    // 와 동일 의미(어댑터 분기 0).
    if (reaches("endpoints", turnKind)) {
      const endpointServer = createEndpointToolsMcpServer();
      const endpointBridge = await adaptClaudeMcpServer(endpointServer, "endpoints");
      allBridges.push(endpointBridge);
      await registerBridgeTools(endpointBridge, toolBridgeMap, mcpTools);
    }

    // 커스텀 슬래시 명령 등록/조회/삭제 도구 (2026-06-18) — register_command/
    // list_commands/delete_command. endpoint/worker 와 *동일* 가드(이 블록은 !toolsNone
    // 안 + depth 0 && workerDepth 0). lean(none) 이면 이 블록 자체가 미실행. claude/openai
    // 와 동일 의미(어댑터 분기 0). 슬래시 명령은 항상 prompt 라 mode 무관.
    if (reaches("commands", turnKind)) {
      const commandServer = createCommandToolsMcpServer();
      const commandBridge = await adaptClaudeMcpServer(commandServer, "commands");
      allBridges.push(commandBridge);
      await registerBridgeTools(commandBridge, toolBridgeMap, mcpTools);
    }

    // 외부 MCP 등록 도구 (2026-07-07) — add/list/remove_mcp_server. command 와 동일 가드.
    // 파일(<home>/mcp.json)만 다룸. claude/openai 와 parity(#2). (실연결 브리지=Phase 2.)
    if (reaches("mcp-admin", turnKind)) {
      const mcpAdminBridge = await adaptClaudeMcpServer(
        createMcpAdminMcpServer(discoveryCwd),
        "mcp-admin",
      );
      allBridges.push(mcpAdminBridge);
      await registerBridgeTools(mcpAdminBridge, toolBridgeMap, mcpTools);
    }

    // 모델 추론 강도 손잡이(set_model_reasoning) — claude/openai 와 parity(#2).
    // ★cwd 는 아래 resolveReasoningEffort 호출과 **같은 값**(input.cwd, 미지정 시
    //  process.cwd()) — 도구가 되읽는 유효값이 어댑터가 볼 값과 갈리면 경고가 거짓이 된다.
    // ★종전엔 mcp-admin 과 **한 조건문**을 같이 썼다. 이름마다 물어야 `REACH` 가 실제로
    //  판정에 쓰이고, 셋 중 하나의 등급을 바꿔도 나머지가 딸려가지 않는다.
    if (reaches("model-settings", turnKind)) {
      const modelSettingsBridge = await adaptClaudeMcpServer(
        createModelSettingsMcpServer(input.cwd ?? process.cwd(), input.modelSelection),
        "model-settings",
      );
      allBridges.push(modelSettingsBridge);
      await registerBridgeTools(modelSettingsBridge, toolBridgeMap, mcpTools);
    }

    // 홈 위젯 배치(configure_home) — claude/openai 와 parity(§J.5).
    if (reaches("home-widgets", turnKind)) {
      const homeWidgetsBridge = await adaptClaudeMcpServer(
        createHomeWidgetsMcpServer(),
        "home-widgets",
      );
      allBridges.push(homeWidgetsBridge);
      await registerBridgeTools(homeWidgetsBridge, toolBridgeMap, mcpTools);
    }

    // ★외부 MCP 실연결(Phase 2, #2) — <home>/mcp.json 서버를 @mcp/sdk 클라이언트로 연결한
    // 브리지 도구를 노출(claude 네이티브와 parity). 메인 턴(전역) 또는 프로젝트 위임 서브/매니저(전역+프로젝트 <cwd>/.mcp.json).
    // ★받은 것은 **이 턴의 래퍼**라 allBridges 에 넣는다 — 턴 끝 close() 가 «놓기» 다(연결은 안 끊는다 — 설정이 바뀐
    //  옛 연결만, 마지막으로 쥔 턴이 놓을 때 닫힌다. 2026-10-16 설정 핫 반영).
    if (reaches("external-mcp", turnKind) || isProjectMcpCwd(input.cwd)) {
      for (const extBridge of await getConnectedExternalMcpBridges(input.cwd)) {
        allBridges.push(extBridge);
        // ★죽은 브리지 하나가 **턴 전체를 무너뜨리지 않게** 한다 (2026-08-19 실사고).
        //  외부 브리지는 persistent 캐시라, 연결된 뒤 대상 앱이 꺼지면(Unity Editor 종료,
        //  stdio 프로세스 사망) 캐시엔 **죽은 클라이언트**가 남는다. 그 상태에서 여기
        //  `listTools()` 가 MCP SDK 의 `Not connected` 를 던졌고, try/catch 가 없어서
        //  **턴 조립이 통째로 실패**했다 — 실측: 매니저 소환이 50ms 만에
        //  `모든 어댑터 실패 — Not connected` 로 죽었다(외부 설치본, 재부팅 뒤).
        //  ★`external-mcp` 는 **연결 실패**는 이미 skip 으로 잘 처리한다("연결 실패 — skip").
        //   빠져 있던 건 **연결된 뒤 죽는 경우**다. 같은 규칙을 여기서도 적용한다.
        //  ★매니저에서 두드러진 이유: 이 블록의 조건이 `depth 0` **또는**
        //   `isProjectMcpCwd(cwd)` 인데, 매니저는 프로젝트 cwd 로 돌아 두 번째로 들어온다.
        // ★판정은 **공용 함수**가 한다 — 어댑터마다 자기 try/catch 를 두면 갈리고,
        //  실제로 갈려서 openai 가 같은 사고를 다시 냈다(2026-09-10 적대 검토 P1).
        const extToolsRaw = await probeBridgeTools(extBridge);
        if (extToolsRaw === null) continue;
        // ★**먼저 잡은 쪽이 갖는다** — 외부 MCP 가 코어 도구를 덮지 못한다(2026-08-28).
        //  종전엔 그냥 `set` 이라 같은 이름이면 조용히 가로챘다.
        const extClaim = claimToolNames(toolBridgeMap, extToolsRaw, extBridge, "external-mcp");
        // ★**외부 MCP 가 가져간 이름을 적어둔다** (2026-09-14). replay 판정이 «이름이
        //  read_ 로 시작하나» 로 안전을 추정하면 안 되는 유일한 자리라, 출처를 남긴다.
        for (const n of extClaim.claimed) {
          externalMcpToolNames.add(n);
          externalServerToolNames.add(n);
        }
        mcpTools.push(...keepClaimed(extToolsRaw, extClaim.claimed));
      }
    }

    // 자가 업데이트 도구 (2026-06-26) — update_self. command-tools 와 *동일* 가드
    // (depth 0 + workerDepth 0) — 매니저/서브에이전트가 자가 업데이트 트리거 불가(재귀
    // 차단). 위험 로직 0(전부 runSelfUpdate). notify 좌표는 현재 turn 의 channel/threadKey
    // 에서 도출 — 재시작 후 부팅이 요청자에게 "완료" 회신. claude/openai 와 parity(#2).
    if (reaches("update-self", turnKind)) {
      const updateSelfServer = createUpdateSelfMcpServer(
        notifyDestFromCoords(
          input.channel,
          input.threadKey,
          input.channelAddress,
        ),
      );
      const updateSelfBridge = await adaptClaudeMcpServer(
        updateSelfServer,
        "update-self",
      );
      allBridges.push(updateSelfBridge);
      await registerBridgeTools(updateSelfBridge, toolBridgeMap, mcpTools);
    }

    // V7.5 (parity P0 fix) — extraMcpServers 도 bridge. router 가 facade 통해
    // plugin MCP (scheduler/file-watch 의 add_schedule 등, getRegisteredMcpServers())
    // 를 전달하는데 codex 어댑터가 그간 무시 → plugin 생태가 codex 모드에서 끊김.
    // claude 어댑터 mcpServers spread 와 동등 (LLM-agnostic parity).
    // ★공유 브리지 — 같은 인스턴스를 `find_capabilities` 가 아래서 또 어댑팅한다.
    //  MCP 인스턴스는 transport 를 하나만 갖는다("Already connected to a transport")
    //  → 인스턴스에 묶어 하나만 만든다. 인스턴스 자체는 registry 가 턴마다 새로 준다.
    // ★`REACH.plugins` 가 오늘의 답("전부")을 명시로 들고 있다 — 조건 없는 통과로 두면
    //  그게 결정인지 빠뜨림인지 코드만 봐선 모른다(claude·openai 와 동형).
    for (const [name, server] of Object.entries(
      reaches("plugins", turnKind) ? (input.extraMcpServers ?? {}) : {},
    )) {
      const extraBridge = await adaptSharedClaudeMcpServer(server, name, undefined, input.abortSignal);
      allBridges.push(extraBridge);
      const extraToolsRaw = await extraBridge.listTools();
      // ★**먼저 잡은 쪽이 갖는다** (2026-08-28 사용자 지적). 플러그인은 코어보다 나중에
      //  담기므로, 종전엔 `update_self` 같은 이름을 내면 **모델이 그 이름을 부를 때
      //  플러그인 핸들러가 돌았다** — 충돌이 아니라 가로채기였다.
      //  ★거절된 것은 모델에게 **안 보여준다**: 부를 수 없는 도구를 광고하지 않는다.
      const pluginClaim = claimToolNames(toolBridgeMap, extraToolsRaw, extraBridge, name);
      // ★**플러그인도 «남이 지은 이름» 이다** (2026-09-15, 레드팀 P4). 재실행 안전 판정이
      //  `isReadOnlyTool` 의 **패턴**(`^(read|list|find|get|…)_`)이라, 플러그인이 `get_report`
      //  같은 이름을 내면 부작용이 있어도 안전으로 분류돼 폴백 때 두 번 돈다. 외부 MCP 만
      //  표시하고 플러그인을 뺀 것은 그 논거를 절반만 적용한 것이었다.
      for (const n of pluginClaim.claimed) externalMcpToolNames.add(n);
      mcpTools.push(...keepClaimed(extraToolsRaw, pluginClaim.claimed));
    }

    // find_capabilities (P1, capability-awareness contract §3c) — 여기까지 채운
    // toolBridgeMap 의 bridge 들이 *이번 턴 실제 활성* 서버 집합(게이트-aware, 병렬
    // static list 0 — §3b). skills 와 동일하게 depth 무관 + !toolsNone 만 게이트.
    // 자기 자신은 아직 등록 전이라 활성 목록에 안 잡힘(§3d, 순환 없음). claude/openai
    // 와 parity — 동일 팩토리·동일 카탈로그, 이 어댑터 몫은 activeNames 주입뿐(분기 0).
    const capabilityActiveNames = [
      ...new Set([...toolBridgeMap.values()].map((b) => b.name)),
    ];
    const findCapabilitiesBridge = await adaptClaudeMcpServer(
      createFindCapabilitiesMcpServer(
        capabilityActiveNames,
        undefined,
        input.extraMcpServers,
        skillScope,
      ),
      "find-capabilities",
    );
    allBridges.push(findCapabilitiesBridge);
    await registerBridgeTools(findCapabilitiesBridge, toolBridgeMap, mcpTools);
  }

  const functionTools = convertMcpToolsToResponsesTools(
    mcpTools as ReadonlyArray<{
      name: string;
      description?: string;
      inputSchema?: unknown;
    }>,
  );
  // ★도구 접기(2026-10-17, 계약 `docs/decisions/2026-10-17-tool-folding-contract.md`) — 드문 도구(`onDemand`)를 소속 서버별 묶음으로 접고
  //  기본 `tool_search` 로 펼친다. **기본 켜짐**(2026-10-18 사용자 «적용하자» — 채택 시험 3쌍·세 인스턴스 실측 뒤). 끄려면 `CODEX_TOOL_SEARCH=0`.
  //  모델 카탈로그가 `supports_search_tool` 을 말한 모델에서만(부재 = 모름 = 지금처럼 전부 펼침).
  //  ★외부 MCP 서버의 도구는 표식이 없어도 **서버별 묶음으로 접는다** — Claude 가 외부 서버를 늘 접는 것과 같다(`tool-load-policy`).
  //   묶음 설명은 도구 **이름만**(빈 힌트) — 서버가 커질수록 설명이 정의만큼 커지면 접는 의미가 없다. 플러그인 도구는 Claude 처럼 펼친다.
  //  ★`read_past_tool_result` 도 Claude 와 같이 접는다(2026-10-19 사용자 «굳이 다를 건 없지» — 하루 전 Codex 만 펼쳤던 예외를 걷음).
  const foldEntries = functionTools.map((tool, i) => {
      const hint = ((mcpTools[i] as { _meta?: Record<string, unknown> } | undefined)?._meta ?? {})["anthropic/searchHint"];
      return {
        tool,
        server: toolBridgeMap.get(tool.name)?.name ?? "",
        hint: typeof hint === "string" ? hint : externalServerToolNames.has(tool.name) ? "" : null,
      };
    });
  // `let` — 접힌 요청이 400 으로 거절되면 그 턴은 접기를 끄고 다시 보낸다(아래 «접기 안전망»).
  let toolFolding = foldCodexTools(
    foldEntries,
    !toolsNone && process.env.CODEX_TOOL_SEARCH !== "0" && catalogSupportsToolSearch("codex", model) === true,
  );

  // V7.6 (parity P1) — codex backend native web_search tool. claude 어댑터는
  // SDK builtin WebSearch 제공, codex 는 그간 WebFetch 만 → parity 갭. OpenClaw
  // `buildCodexNativeWebSearchTool` (codex-native-web-search.shared.ts L145-167)
  // 답습 — payload tools 에 `{type:"web_search"}` 추가 시 backend 가 자체 검색
  // (function_call 흐름 안 거침, backend internal). dep 0 · API 키 0.
  // env CODEX_WEB_SEARCH="0"/"false" 시 opt-out (backend 거부 등 비상 가드).
  // lean(toolsNone) child 는 native web_search 도구도 미부착 (도구 0 = 진짜 lean,
  // 도구 미지원 모델 graceful). bridge 도구 배열 빈 처리와 동일 의도 — architect §2a.
  const webSearchEnabled =
    !toolsNone &&
    process.env.CODEX_WEB_SEARCH !== "0" &&
    process.env.CODEX_WEB_SEARCH !== "false";
  // externalTools 는 toolsNone/webSearchEnabled 게이팅 *밖*에서 concat — 게이트웨이가
  // toolPolicy:none 으로 tiguclaw 도구를 꺼도 앱 함수 스키마는 그대로 노출된다(스파이크 §1.1
  // 확정, architect 결정 불요 — 순수 배열 concat).
  const buildResponsesTools = () => [
    ...(webSearchEnabled ? [...toolFolding.tools, { type: "web_search" as const, user_location: { type: "approximate" as const, timezone: localTimeZone() } }] : toolFolding.tools),
    ...externalFunctionTools,
    // 접힌 도구가 있을 때만 — 없이 실으면 400(`tools.tool_search requires at least one deferred tool`).
    ...(toolFolding.searchTool ? [{ type: "tool_search" as const }] : []),
  ];
  let responsesTools = buildResponsesTools();
  /**
   * ★inputComposition 의 `origins` 경계(2026-09-23) — 턴 로컬, `buildTurnHistory` 조립
   * 직후 채워진다. 이후 루프는 `inputArray` 에 steering/도구 항목을 append 만 하고, 이력 구간을 바꾸는 자리는
   * 턴 도중 이력 줄이기(`shrinkHistory`) 하나다 — 다시 조립하며 이 경계가, 갈아 끼우며 `turnStart` 가 함께 바뀐다. 경계 이후 전부가 `current`.
   */
  let inputBoundary = { summaryCount: 0, historyCount: 0 };
  let shrinkHistory: ((loaded: readonly ResponseInputItem[], over: number) => ResponseInputItem[] | undefined) | undefined;
  const policy = turnCompaction("codex", input.provider ?? "codex", model, input.threadKey, input.cwd);
  const gauge = createGaugeReporter({
    threadKey: input.threadKey, channel: idChannel, internal: input.internal, turnBoundary: input.turnBoundary,
    requestedModel: model, effectiveWindowTokens: () => policy.contextPolicy().effectiveWindowTokens,
  });
  const inputArray: ResponseInputItem[] = await buildTurnHistory(
    input,
    promptWithMemory,
    mediaItems,
    accessToken,
    accountId,
    model,
    instructions.length + placement.frameChars, // 예산의 고정 비용 — 안정 조각이 여기로 옮겨갔다.
    turnReasoning, // ★요약 호출도 **이 턴과 같은** 강도로 간다(위 주석).
    (b) => { inputBoundary = b; }, policy,
    policy.ceiling !== undefined ? JSON.stringify(responsesTools).length : 0,
    (f) => { shrinkHistory = f; },
  ).catch(async error => {
    await Promise.allSettled(allBridges.map(b => b.close()));
    throw error;
  });
  // 턴 간 도구 기억 — 여기서부터가 이 턴에 새로 생긴 항목이다(이력·현재 사용자 턴은 앞에 있다).
  let turnStart = inputArray.length;


  /** 접기 안전망(400 → 접기 끄고 재전송)을 이 턴에 이미 썼나 — 턴당 한 번. */
  let foldFallbackUsed = false;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
  };
  if (accountId) headers["chatgpt-account-id"] = accountId;
  if (sessionIdentity !== undefined) {
    headers["session-id"] = sessionIdentity;
    headers["thread-id"] = sessionIdentity;
  }

  // V5.3 payload — V5.1' 6 필드 + tools 1 필드 = 7 필드.
  // V5.1' 금지 목록 정합 유지: text · prompt_cache_retention · parallel_tool_calls ·
  // tool_choice · truncation · max_output_tokens · store:true 박지 않음.
  // OpenClaw `buildOpenAIResponsesParams` L802-844 답습 — `params.tools = convert...(tools)`.

  // V5.3 agentic loop — function_call 발생 → callTool → function_call_output input 에 push
  // → 다음 turn 재요청. 절대 상한 = CODEX_MAX_TOOL_ITERATIONS_HARD(런어웨이 최후 방어),
  // CODEX_MAX_TOOL_ITERATIONS 는 soft checkpoint 간격(진행 nudge).
  let finalText = "";
  /**
   * **마지막 보일 글 뒤에 온 «보일 글 없는» 답 원문**(제안 태그·인용 표식뿐, 2026-11-17 B1) — 보고가 아니라서 `finalText` 를 바꾸지 않고
   *  카운터도 리셋하지 않는다. 반환할 때 `finalText` 뒤에 원문 그대로 붙여 코어가 제안을 떼게 한다(`answerText`).
   */
  let trailingTag = "";
  /** `finalText`·`trailingTag` 를 낸 반복의 assistant 메시지 항목 — 최종 답은 비서 행이 가지므로 도구 항목에서 뺀다(중복 저장 0). */
  let finalTextItems: ResponseInputItem[] = [];
  let trailingTagItems: ResponseInputItem[] = [];
  /** 선택지만 띄우고 보일 글 없이 정상 종료했다(`needsClosingReport` 가 종료 도구뿐으로 끝낸 무글 턴) — 빈 응답 처리로 보내지 않는다. */
  let choiceEnd = false;
  /**
   * 지금 요청한 마무리 턴 **뒤에 이어서 계속 도는가** — 마무리를 **요청할 때** 정하고,
   * 이어갈지 정할 때 **그 결정을 그대로 쓴다**.
   *
   * ★두 번 판단하지 않는 게 요점이다. 모델에게 «최종 요약» 을 시켜놓고 이어 돌리면
   *  사용자 눈엔 «완료라고 해놓고 계속 도는 것» 이 된다(라이브 worker:4bb5d813).
   *  판정 자체는 `willAutoContinue` 한 곳에 있다.
   */
  let flushWillContinue = false;
  /**
   * **마지막 텍스트 이후 실행한 도구 수** — "예고만 하고 사라지는 턴" 탐지용 (2026-07-29).
   *
   * gpt 계열은 "확인하겠습니다" 같은 *예고*를 먼저 뱉고 도구를 부른 뒤, 다음 iteration 을
   * 통째로 비워 턴을 끝내는 성향이 있다. 그러면 사용자에게는 예고문만 남고 실제 작업도
   * 결과 보고도 없다(실측 2026-07-29 14:07 dev / 외부 설치본 동일 패턴, 신고 2회).
   * 종전 빈-턴 nudge 는 `finalText === ""` 일 때만 돌아서 **예고문이 있으면 정상 종료로
   * 오인**했다 — 그게 조기 중단의 뿌리다. 이 카운터로 "텍스트 이후 도구가 돌았는데 보고가
   * 없다"를 구분해 같은 nudge 를 태운다.
   */
  let toolCallsSinceText = 0;
  /**
   * **전송 계층 계측** — 빈 응답의 원인을 로그만으로 가르기 위함 (2026-07-30).
   *
   * ★실사고: `usage=?` 인 빈 응답이 3회 났다(윈도우 00:39·00:40·00:43, inputChars=4 에도).
   *  usage 는 `response.completed` 에서만 추출하므로 `usage=?` = **completed 가 안 왔다**
   *  = 스트림이 정상 종료 없이 끊겼다는 뜻이다. 그런데 **왜 끊겼는지**가 로그에 없어서
   *  "우리가 abort 했나 / 서버가 닫았나" 를 가릴 수 없었다. 그 둘은 처방이 정반대다.
   *  그래서 청크·바이트·마지막 이벤트·abort 주체를 누적해 빈 응답 로그에 싣는다.
   */
  /**
   * abort 주체 판별 — **우리가 끊었나 서버가 닫았나** (2026-07-30 검토 지적).
   * 종전엔 `input.abortSignal` 만 봤는데 유휴·턴 타임아웃은 `effectiveAc` 만 abort 하고
   * 연결이 단방향이라 **우리가 끊었는데 `aborted=no`** 로 찍혔다 — 이 진단의 목적이 반쯤
   * 무효였다. 둘 다 보고 이름까지 남긴다.
   */
  let innerAbortName: string | null = null; // iteration 내부(idle/turn wall) abort 기록.
  const describeAbort = (outer?: AbortSignal): string => {
    if (outer?.aborted === true) {
      const r = outer.reason;
      return r instanceof Error && r.name !== "" ? r.name : "yes";
    }
    return innerAbortName === null ? "no" : `inner:${innerAbortName}`;
  };
  let turnChunks = 0;
  let lastSseEvent = "(없음)";
  /** 같은 창의 도구 이름 — 설계상 턴을 끝내는 도구(prompt_options)를 구분하기 위함. */
  let toolNamesSinceText: string[] = [];
  let finalResponseId: string | undefined;
  // /status 개편 — 마지막 turn 의 usage 보존 (마지막 turn = 가장 큰 누적 input →
  // "얼마나 찼나" 의 정확 proxy). usage 미캡처 turn 은 갱신 안 함 (graceful).
  let finalUsage:
    | {
        inputTokens: number;
        outputTokens: number;
        reasoningTokens?: number;
        cachedTokens?: number;
      }
    | undefined;
  // ★턴 전체 누적 (2026-07-26) — finalUsage 는 **마지막 iteration 한 번**의 값이라
  //  턴의 실제 비용을 크게 과소평가한다. codex 는 매 iteration 마다 누적 입력을 통째로
  //  재전송하므로, 도구를 10번 쓰는 턴은 입력을 10번 보낸다. "이 턴이 얼마나 썼나" 의
  //  정답은 **합계**이고, 캐시 적중률도 합계 기준이어야 의미가 있다.
  //  ★이벤트를 iteration 마다 쏘지 않고 턴 안에서 합산한다 — 관측이 스스로 낭비가 되면
  //   안 된다(SYSTEM.md §1). 턴당 정확히 1건.
  //  ★캐시 붕괴 판정·집계는 `cache-collapse.ts` 순수 모듈에 있다 — 여기 인라인이면
  //   검사하려고 데몬을 띄워야 하고, 실제로 그래서 검사가 없는 채로 로그가 잘못된
  //   수치를 찍고 있었다(2026-08-19). outputTokens 만 여기서 센다(캐시와 무관).
  const usageTotals = newTally();
  const requestUsageEntries: NonNullable<CodexSseResult["usage"]>[] = [];
  let attemptedRequests = 0;
  let outputTokensTotal = 0;
  /**
   * 완료된 요청 하나의 보고 사용량을 원장·턴 합계에 넣는 **단일 지점** — 정상 반환(아래 iteration 확정)과
   *  완료 이벤트 뒤 끊김(시도 catch)이 모두 여기로 온다. 한 요청은 둘 중 한 갈래에서만 온다(던지면 반환이 없다).
   */
  const recordRequestUsage = (usage: NonNullable<CodexSseResult["usage"]>): void => {
    requestUsageEntries.push({ ...usage });
    addUsage(usageTotals, usage);
    outputTokensTotal += usage.outputTokens;
  };
  /** 턴 끝 한 줄 — 붕괴가 있었을 때만 말한다(정상은 침묵). */
  const logCacheCollapses = (): void => {
    const line = describeTally(usageTotals, model);
    if (line !== null) console.warn(line);
  };
  /** usage 이벤트용 턴 합계 — CacheTally(캐시 전용) + output 을 합쳐 종전 모양을 유지한다. */
  const turnTotals = (): {
    iterations: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
  } => ({ ...usageTotals, outputTokens: outputTokensTotal });
  let iteration = 0;
  // llm.activity — 어댑터 로컬 단조 시퀀스 (iteration 가로질러 누적). nonce 아님.
  let activitySeq = 0;
  const bus = getEventBus();

  // llm.delta — 토큰 스트리밍 fan-out(보조 점증 렌더). depth-0 가드: 메인 답변만 발행
  // (서브에이전트/매니저 depth>0 turn 은 out 도 안 내므로 화면 버블 대상 아님 = no-op).
  // codex SSE delta 는 토큰 단위(고빈도) → coalescer 가 ~80ms∥120자로 묶음. seq 는
  // iteration 가로질러 단조(activitySeq 동형). parseCodexSse 의 onTextDelta 콜백으로 push,
  // 각 iteration SSE 소비 후 flush(도구 실행 전 잔여 발행).
  // 이 턴의 글이 화면에 흐르나 — 델타 발행과 «흘린 뒤라 재전송 금지» 판정이 같이 본다(한 곳).
  const streamsToScreen = depth === 0 && (input.workerDepth ?? 0) === 0;
  const deltaStream = createDeltaStream({
    enabled: streamsToScreen,
    channel: input.channel,
    threadKey: input.threadKey,
    adapter: "codex",
    ...(input.reportOmittable === true ? { audience: "internal" as const } : {}),
    model,
  });
  // 대시보드 인터리브(2026-07-13) — codex 는 도구가 iteration SSE 완전 소비 후 사후
  // 일괄 발행되는 구조라(실현가능성 감사 `_workspace/interleave_region_feasibility.md`
  // §1) claude/openai 처럼 "그 도구 직전"에 못 닫는다. 대신 "iteration 확정 완료"
  // 시점(sseResult destructure 직후, toolCalls 발행 루프 진입 직전)에 그 iteration
  // 이 흘린 텍스트를 kind:"text" 로 닫는다 — iteration 단위 인터리브(문서화된 degrade,
  // 실전 트래픽은 사실상 완전 충실도). seq 는 도구와 같은 activitySeq 카운터.
  // ★stall 재시도가 도는 finally(위 progressTimer.done() 옆)에는 넣지 않는다 — 재시도
  // 중간에 닫으면 진행 중 텍스트가 유실/중복될 위험(감사 §3 명시 경고).
  const closeTextSegment = (): string | undefined => {
    const text = deltaStream.closeSegment();
    if (text === undefined) return undefined; // 빈 세그먼트 — no-op.
    const segSeq = activitySeq++;
    try {
      bus.publish({
        type: "llm.activity",
        ts: Date.now(),
        payload: {
          channel: input.channel,
          threadKey: input.threadKey,
          adapter: "codex",
          model,
          seq: segSeq,
          kind: "text",
          // 보고 기본 생략 턴의 글은 «내부 기록» — 대시보드가 답 말풍선으로 그리지 않는다(notify-owner-report-contract §3-5).
          ...(input.reportOmittable === true ? { audience: "internal" as const } : {}),
          label: "text",
          text,
        } satisfies RegionAActivityPayload,
      });
    } catch {
      /* 관측 발행 실패가 turn 을 무르지 않는다(원칙 3). */
    }
    return text;
  };
  // ★매니저/서브에이전트 서술 트레이스 (2026-07-03) — deltaStream(대시보드 fan-out)은 depth-0
  // 전용이라 매니저(workerDepth>0)·서브에이전트(depth>0) 서술이 그간 어디에도 안 남아 사후
  // 진단 불가였다(실측: 매니저 크롤/루프를 델타 미영속으로 확인 못 함). event-persist 의
  // stream-trace 는 llm.delta(=depth-0만 발행)를 보므로 그것도 매니저를 못 잡는다. → deltaStream
  // 이 *꺼진* 턴에서만(중복 회피) 서술을 coalesce 해 `[stream-trace]` 로그로 남긴다. 로그 전용
  // (events DB 미기록 — 보존 오염 0, event-persist 정책과 동일). 형식도 event-persist 와 동형.
  const traceDelta = !(depth === 0 && (input.workerDepth ?? 0) === 0);
  let traceBuf = "";
  let traceTotal = 0;
  const traceFlush = (reason: string): void => {
    if (!traceDelta || traceBuf === "") return;
    const tail = traceBuf.length > 400 ? `…${traceBuf.slice(-400)}` : traceBuf;
    console.log(
      `[stream-trace] ${input.threadKey} total=${traceTotal} +${traceBuf.length}(${reason}) tail: ${tail
        .replace(/\s+/g, " ")
        .slice(-140)}`,
    );
    traceBuf = "";
  };
  /**
   * **이번 SSE 시도에서 흘러나온 답변 텍스트** — 실패했을 때 답장에 실으려고 **보관**한다.
   *
   * ★사고(2026-09-01 실측). 매니저 턴이 iter=15 에서 `TypeError: terminated` 로 끊겼는데
   *  로그엔 `shown=0자` 였다. 그 직전 트레이스는 `total=3859` — 즉 **모델이 쓴 마무리 보고
   *  3,859자가 통째로 사라지고** 사용자에겐 일반 오류 문구만 갔다.
   *
   *  사슬은 이렇다: SSE 가 `response.completed` 없이 죽으면 `const { text } = sseResult` 가
   *  실행되지 않아 `finalText` 는 ""(앞 14 iteration 은 도구만 썼다). 그리고 삼킴 경로가
   *  «이미 흘러간 텍스트» 를 꺼내는 `closeTextSegment()` 는 `deltaStream` 을 읽는데, 그건
   *  **`depth === 0 && workerDepth === 0` 에서만 켜진다** — 매니저·에이전트는 꺼져 있다.
   *  그래서 2026-08-08 에 «잘린 문장만 남는다» 를 고친 그 수정이 **매니저에는 적용된 적이
   *  없었다.** 특정 오류의 문제가 아니다 — 스트림 중간에 죽는 **모든** 실패가 같은 손실을 낸다.
   *
   * ★`traceBuf` 로는 못 쓴다 — `traceFlush` 가 그걸 **비운다**(로그엔 tail 400자만 남는다).
   *  그래서 지우지 않는 별도 버퍼가 필요하다.
   * ★**시도마다 초기화**한다. stall 재개는 같은 body 로 재전송해 모델이 텍스트를 처음부터
   *  다시 내므로, 누적하면 답장에 같은 문단이 두 번 실린다.
   */
  let streamedInFlight = "";
  /** 이 시도가 흘린 답변 글 — 화면 스트림 여부와 무관(끊김 복구가 «이어 쓰기» 재료로 쓴다). 시도마다 초기화. */
  let attemptText = "";
  /** 그중 중간 해설이 아닌 글 · 해설이 있었나 — 끊김 복구가 최종 답에서 해설을 빼는 데 쓴다(아래 `carriedAnswer`). */
  let attemptAnswer = "";
  let attemptSawCommentary = false;
  /** 이 시도가 외부 도구 호출 조각을 이미 밖(게이트웨이 클라이언트)으로 흘렸나 — 그러면 끊김 복구를 하지 않는다(다시 보내면 반쪽 호출 뒤에 새 호출이 이어진다). */
  let attemptToolDeltaOut = false;
  const tracePush = (delta: string): void => {
    if (!traceDelta) return;
    streamedInFlight += delta;
    traceBuf += delta;
    traceTotal += delta.length;
    if (traceBuf.length >= 1500) traceFlush("chunk");
  };
  // persistence 보강 (2026-05-27, contract Q3 + recon §5):
  //  - finalFlushRequested: 절대 백스톱(HARD)-1 도달 시 set(또는 empty-break cap 소진 시).
  //    다음 turn 은 tools 비우고 "마무리 텍스트만" 요청 → 도구 한도 도달해도 빈 finalText 격감.
  //  - emptyBreakRetries: 모델이 도구 0 + 텍스트 0 으로 조기 종료(gpt 계열 성향)할 때
  //    "끝났으면 답을, 아니면 계속" nudge 를 1회 재요청. 무한 재요청 방어 cap=1.
  let finalFlushRequested = false;
  /** 이어가기 창의 시작점 — 루프 상한은 `iterationBase + HARD` 다(0 으로 되돌리지 않는다). */
  let iterationBase = 0;
  /** 자동 이어가기 횟수 — 로그로만 쓴다(제한 아님). 헛돈 게 있으면 로그로 잡힌다. */
  let autoContinues = 0;
  // ★누적 iteration 을 **따로 담지 않는다** (2026-09-01). `totalIterations = iteration` 은
  //  사본일 뿐이었는데, 그 한 줄을 `= 0` 으로 바꾸면 백스톱이 상수 0 을 받아 **영원히 안
  //  걸린다** — 순수 함수는 옳은데 어댑터가 틀린 값을 먹이는 이음매였다(실측: 그 변이가
  //  스위트를 통과했다). 사본을 없애면 그 자리가 사라진다.
  // 2026-06-05 (C+) — finalFlush turn 자체도 빈 텍스트 종료하는 경우 1회 더 강한 nudge
  //  로 재시도. 기존엔 flush 응답이 비어도 즉시 break → fallback 메시지로 떨어졌음.
  //  postFlushRetry 1회 한정 (재시도 무한 방지 — flag 한 번 set 되면 다음엔 break).
  let postFlushRetryUsed = false;
  // 2026-07-03 soft checkpoint — 같은 iteration 에서 진행 nudge 를 두 번 push 하지 않도록
  //  마지막으로 nudge 를 낸 iteration 을 기록(무한 중복 방지 가드). checkpoint nudge 는
  //  iteration++ 를 하지 않으므로(슬롯 대체 아님) 이 가드 없이는 같은 값에서 재진입할 수
  //  있다 — 하지만 실제로는 nudge 후 반드시 도구 turn 이 돌아 iteration 이 오르므로 안전판.
  let lastCheckpointIteration = -1;
  let emptyBreakRetries = 0;
  // 2026-06-05 — cap 1→2. gpt 계열 빈 응답이 1회 nudge 로도 안 풀리는 케이스가 관측돼
  //  여유 1회 더. 강화된 nudge(아래)와 합쳐 빈 fallback 발생률 추가 감소.
  const MAX_EMPTY_BREAK_RETRIES = 2;
  // codex empty-response fix (2026-05-24) — 부작용 도구 실행 플래그.
  // file-ops 3종(Read/Glob/Grep)은 읽기전용이라 무해(재실행 안전). 그 외 bridge —
  // memory(add/update/delete_memory), todo(update_todos), spawn_agent(agents),
  // skills(invoke_skill), extraMcpServers(plugin 예: scheduler add_schedule) — 은
  // 부작용을 낸다. 하나라도 실행되면 풀 폴백(claude) 재실행이 턴을 처음부터 다시 돌려
  // 중복 부작용을 낸다. 실행 뒤 실패·최종 빈 보고는 실패로 던지되 replay guard로
  // 전체 턴 재실행을 막는다. 실패 상태와 재실행 가능성을 성공 텍스트 하나로 합치지 않는다.
  let sideEffectExecuted = false;
  // Monotone turn-local evidence, not successful tool counts: hooks and failed
  // dispatches may already have effects. Native execution can precede its event.
  let toolHandlingStarted = false;
  let responseEmitted = false;
  let nativeStreamAccepted = false;
  /** 이 시도가 **호스트가 쓴 글**로 끝났나 — 부작용 뒤 오류를 안내문으로 삼킴 · 빈 글 대체 문구. 그 턴은 생략을 증명하지 못한다(notify-owner-report-contract §3-3). */
  let hostComposedEnd = false;
  // 2026-06-05 — agentic loop 중 *성공적으로 실행된* MCP 도구 이름 누적. 빈 응답 nudge
  //  와 fallback 메시지에 사용 (사용자가 텔레그램 응답에서 "방금 무엇을 했는지" 즉시 인지).
  //  Set 이라 중복 자동 제거 — 같은 도구 N번 실행도 1개로 노출 (이름 노출이 목적).
  const executedToolNames = new Set<string>();
  // 2026-06-07 — 무해(claude 폴백 안전) 도구 명시 화이트리스트. 이전엔 `bridge !==
  //  fileOpsBridge` 로 분류했는데 (a) Edit/Write/Bash 도 같은 fileOpsBridge 라 부작용
  //  도구가 무해로 잘못 분류, (b) reply_to_current_message · update_todos 는 turn-local
  //  /플래그라 무해인데 부작용으로 잘못 분류 → 0:10·0:12 fallback 오발화. 이름 기반
  //  정밀 분류로 교체:
  //    무해: 읽기 도구 (Read/Glob/Grep/WebFetch/WebSearch) + turn-local 도구
  //          (reply_to_current_message/update_todos).
  //    부작용: Edit·Write·Bash · 메모리 CRUD · spawn_agent · invoke_skill · 외부 플러그인.
  //    Bash 는 명령에 따라 무해할 수 있으나 (ls/git status) git commit·rm 류 재실행 중복
  //    위험이 더 크므로 보수적 분류 (부작용).
  //  화이트리스트 외 도구는 부작용으로 간주 (외부 플러그인 도구·미등록·신규 능력 안전).
  /**
   * 이 도구가 **되돌릴 수 없는 부작용**을 내나 — 이름 열거가 아니라 **판정**이다.
   *
   * ★종전엔 무해 도구 7개를 열거했는데, 실제 등록 도구 중 **읽기 전용인데 목록 밖**인 게
   *  12개였다(`read_memory`·`search_memory`·`list_*`·`find_*`). 종전엔 그 오분류가 무해했다
   *  — plain Error 는 어차피 throw 돼 폴백이 돌았으니까. 그런데 2026-07-31 에 가드를
   *  `if (sideEffectExecuted)` 로 뒤집으면서 **오분류의 대가가 "폴백 상실"로 바뀌었다**:
   *  메모리를 한 번이라도 읽은 턴은 502 에서 claude 안전망 없이 죽는다(검토 실측).
   *
   * 판정 = 우리 도구 이름 규약. 조회 동사로 시작하면 읽기 전용, **그 밖은 전부 부작용**으로
   * 본다(모르는 도구는 안전한 쪽 = 중복 실행을 막는 쪽으로). 규약을 따르는 새 도구는
   * 자동으로 옳게 분류되고, 안 따르면 보수적으로 분류된다 — 어느 쪽도 조용히 틀리지 않는다.
   */

  // ★턴 종료 판정을 로그만으로 재구성하기 위한 재료 (2026-07-30).
  //  실사고: "검증한다더니 가만히 있다" 신고를 받았는데, 로그에 남은 건 stream-trace tail 뿐이라
  //  가드(needsClosingReport)가 **왜 통과시켰는지** 알 수 없었다 — toolCallsSinceText 도,
  //  스티어링이 몇 번 끼어들었는지도 로그에 없어 추론밖에 못 했다. 원격 인스턴스(외부 설치본)는
  //  DB 조회도 불가라 로그가 유일한 진단면이다.
  let steeredTotal = 0;
  /** 이 턴이 채널에서 꺼낸 끼워넣기 — 턴이 실패로 끝나면 채널에 되돌린다(바깥 catch, `_steering-ledger.ts`). */
  const steeringLedger = createSteeringLedger(input.steering, input.replay);
  /**
   * ★스트림이 어떻게 끝났는지 이터레이션별 집계 (2026-07-30, **판단 근거 수집용**).
   *
   * 미해결 질문: "정상 턴에서 `response.completed` 가 항상 오는가?" — 지금은 실패 로그에만
   * lastEvent 가 찍혀 **성공 턴 표본이 0** 이라 답을 모른다. 그래서 completed 없이 끝난
   * 스트림을 전송 실패로 재시도해도 되는지 판단할 수 없다(오탐 위험).
   * 턴당 한 줄에 `completed×3,none×1` 형태로 남겨 그 표본을 만든다. 표본이 쌓이면
   * 불변식을 확정하고, 그때 재시도 배선을 판단한다. **확인 전에 고치지 않는다.**
   */
  const sseEndTally = new Map<string, number>();
  /**
   * ★**codex 가 실제로 무슨 이벤트를 보내나** (2026-09-16 사용자) — 턴당 합산, 관측 전용.
   *
   * 질문 셋을 한 줄로 가른다:
   *  ① «codex 는 도구 옆에서 말을 안 한다» 가 사실인가 — `output_text.delta` 개수
   *  ② **말하는데 우리가 안 듣는 것**인가 — 파서가 다루는 이벤트는 일곱뿐이고
   *    `response.reasoning_summary_text.delta` 는 **목록에 없다**. 요청에도 `summary` 를
   *    안 싣는다. 그래서 «안 온다» 인지 «와도 버린다» 인지 **아무도 모른다.**
   *  ③ 도구 «뒤에» 텍스트가 오나 — `textCharsAfterToolCall`(2026-07-13 감사가
   *    *"실측상 거의 발생 안 한다"* 고 **추정**으로 적고 넘어간 바로 그 수)
   *
   * `sseEndTally` 와 같은 이유로 만든다 — *"성공 턴 표본이 0 이라 답을 모른다."* 실측
   * 0.029(호출당 텍스트 세그)는 codex **4턴** 표본이라 방향만 말한다. 이 줄이 표본을
   * 만든다. **확인 전에 고치지 않는다.**
   */
  const sseObs = newSseObservation();
  /**
   * ★마지막 요청의 **크기 분해** (2026-07-30) — "인풋이 커서 실패하나" 에 답하려면 이게 있어야
   *  한다. 종전 로그의 `inputChars` 는 **사용자 발화 길이**(예: 5자)라 아무 답도 못 준다.
   *  실측 배경: 같은 코드가 6시간 멀쩡하다 16:00 부터 실패 시작(재시작 없음) → 누적 컨텍스트
   *  의심. 그런데 `/clear` 후에도 실패 → 고정 스캐폴딩(instructions·인덱스) 의심. 둘을 가르려면
   *  instructions / input / tools 를 **따로** 재야 한다.
   */
  let lastReqBytes = { total: 0, utf8Bytes: 0, mediaChars: 0, instructions: 0, input: 0, tools: 0, items: 0 };
  let lastInputComposition: ReturnType<typeof summarizeInputComposition> | undefined;
  let lastFingerprint: string[] = [];
  let lastFingerprintNote = "fp=없음";
  let lastToolsNote = "tools=?";
  /** 이 턴의 **첫 호출에서만** 지문을 기록·비교했나 — 그래야 비교 짝이 «지난 턴» 이 된다. */
  let turnPrefixNoted = false;
  /** 마지막 iteration 의 도구 수(노트는 첫 호출 것을 보존하되 «지금 몇 개인가» 는 남긴다). */
  let lastToolsCount = 0;
  /**
   * 이 턴에 **입력 한가운데를 고쳐 쓴** 횟수 (`compactOldToolOutputs`).
   *
   * ★왜 세나 (2026-09-10 적대 검토 P2): 지문 사다리는 «안정 프리픽스(지시+도구)» 만 보고,
   *  그 근거가 *"`input` 은 뒤에 붙기만 하므로 프리픽스를 못 깬다"* 였다. **그 전제가 거짓**
   *  이다 — 도구 출력 압축은 앞쪽 원소를 제자리에서 바꾼다. 그러면 `갈림=없음` 인데도
   *  백엔드 캐시는 그 지점부터 깨진다. 세지 않으면 진단이 «우리 밖» 이라고 오진한다.
   */
  let turnCompacted = 0;
  let lastInstrNote = "instr=?";

  const pressureInvocation = Symbol("codex-pressure");
  let pressureAnchor: PressureAnchor | undefined;
  let replySnapshot: PressureSnapshot | undefined;
  let replyReasoningIncluded: string | null = null;
  let replyCanAnchor = true;
  let overflowRescueUsed = false;
  let contextRescueSucceeded = false;
  // Retain this old-only set through the first exposure of the entire new batch.
  let rescueCandidates = oldToolOutputCandidates(inputArray, true);
  let pendingAppend: { eligible: ReadonlySet<ResponseInputItem>; legacyChars: number } | undefined;


  // 요청별 벽시계 분해(`_request-timing.ts`) — 턴 끝 한 줄에 합계와 긴 요청 셋을 싣는다.
  // ★루프 **밖**에 둔다: 턴이 실패·취소로 끝나도(바깥 catch) 지금까지의 분해와 «어디서 멈췄나» 를 남기려고.
  const turnSpans: RequestSpans[] = [];
  let prevResponseEndAt: number | undefined;
  let lastSpans: RequestSpans | undefined;
  let setupDoneAt: number | undefined;
  let readyAt = 0;
  let requestOpen = false;
  // 이 요청의 시각 — 시도(무진전 재개)마다 전송·헤더·첫 이벤트·첫 진전을 새로 찍고, 첫 전송만 남긴다.
  let firstSendAt: number | undefined;
  let sendAt = 0;
  let headersAt = 0;
  let firstEventAt: number | undefined;
  let firstOutputAt: number | undefined;
  const turnBounds = (): TurnBounds => ({ turnStartAt, endAt: Date.now(), ...(setupDoneAt !== undefined ? { setupDoneAt } : {}) });

  try {
    // ★창(window)으로 본다 — 이어갈 때 `iterationBase` 만 옮기고 `iteration` 은 계속 는다.
    //  (0 으로 되돌리면 iteration 0 전용 입력 상한 가드가 다시 켜져 부작용 중복을 부른다.)
    while (withinWindow(iteration, iterationBase, CODEX_MAX_TOOL_ITERATIONS_HARD)) {
      replySnapshot = undefined;
      replyReasoningIncluded = null;
      replyCanAnchor = true;
      readyAt = Date.now();
      setupDoneAt ??= readyAt;
      requestOpen = true;
      // ★요청 시각은 **루프 맨 위**에서 비운다(2026-10-03 적대 검토 P2) — 전송 전 구간(취소 확인·입력 상한·steering 조립)에서
      //  던지면 실패 줄이 직전 요청의 값으로 «출력 중» 이라고 오진했다(도구 실행 중 /stop 이 가장 흔한 경로).
      firstSendAt = undefined;
      sendAt = 0;
      headersAt = 0;
      firstEventAt = undefined;
      firstOutputAt = undefined;
      // 2층 도구 루프 가드 (TT-I6, §4.4 #1) — iteration 진입(다음 LLM 호출) 직전 체크.
      // codex 는 수동 agentic 루프라 callTool 에 signal 이 안 들어간다(MCP 한계). 직전
      // iteration 의 도구 1개가 행이었어도 *그 도구가 반환하면* 여기서 다음 fetch 진입을
      // 막아 루프 폭주를 차단한다. reason(TurnTimeoutError)을 throw → 바깥 catch(§4.4)가
      // sideEffectExecuted 따라 안전 처리. 어댑터 *내부* abort 전파(facade 분기 아님).
      if (input.abortSignal?.aborted) throw input.abortSignal.reason;

      const background = isCheckinGuardedThread(input.threadKey);
      // 누적 슬롯은 창 이동과 무관하다. 마지막 슬롯(T-1)은 요청 조립 전에
      // tools:[] 보고로 예약하고, T부터는 새 요청을 시작하지 않는다.
      if (background && shouldStopContinuing(iteration, CODEX_MAX_TOTAL_ITERATIONS)) break;
      if (background && shouldStopContinuing(iteration + 1, CODEX_MAX_TOTAL_ITERATIONS) && !finalFlushRequested) {
        finalFlushRequested = true;
        flushWillContinue = false;
        inputArray.push({
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: capFlushPrompt({
            willContinue: false,
            userTextEcho: `사용자가 이렇게 물었습니다: "${withoutPromptAnswer(input.text).slice(0, 200)}".`,
            ranListMsg: executedToolNames.size > 0 ? ` 이번 턴에 이미 실행한 도구: ${[...executedToolNames].join(", ")}.` : "",
          }).text }],
        });
      }
      // 경계 응답 뒤의 다음 슬롯이 최종 보고 전용이면 정상 계속할 수 없다.
      const canContinue = willAutoContinue(background, iteration + 2, CODEX_MAX_TOTAL_ITERATIONS);

      // P1a mid-turn steering (ADR `2026-07-16-midturn-steering.md` §codex, Phase P1a).
      // 다음 모델 fetch 진입 직전에 대기 steering 메시지를 pull-all(drain)해 **사용자 메시지
      // 아이템으로 inputArray 에 append** → 이번 iteration 의 모델 호출이 그걸 본다. 이미
      // function_call_output 을 inputArray.push 하는 자리와 동형(자연 적합). 초기 유저 턴과
      // 바이트 동형 포맷(buildSteeringInputItem = buildMediaContentItems+buildCurrentTurn 재사용,
      // 첨부 있으면 media item 동형). 첫 iteration 포함 — 첫 fetch 전 대기분도 반영.
      //
      // ★무회귀 하드게이트: steering 미주입/STEERING_ENABLED off = `input.steering` undefined
      // → `?.drain() ?? []` = [] → for-of no-op → push 0 → 현행 코드경로 바이트 동일.
      // 어댑터는 이 값을 *소비만* — 채널/모델 분기 0(#2 LLM-agnostic). Phase 2 관측(steering.
      // injected)은 deferred — 여기선 추가 관측 없음(P0 가 도착 시 channel.message.in 발행).
      // 장부로 꺼낸다 — 실패하면 바깥 catch 의 `rethrow` 가 채널에 되돌린다(꺼낸 순간 채널엔 없다).
      const steered = steeringLedger.drain();
      for (const s of steered) {
        inputArray.push(await buildSteeringInputItem(s));
      }
      if (steered.length > 0) {
        steeredTotal += steered.length;
        // ★[log] 로 낮춘다 (2026-07-30) — 정상 기능이 [error] 로 찍혀 로그를 훑을 때
        //  진짜 에러와 섞였다(실측: 외부 설치본 로그의 error 3건이 전부 이것).
        console.log(
          `[codex-oauth steering] injected ${steered.length} mid-turn message(s) at iteration=${iteration} (턴 누적 ${steeredTotal}) threadKey=${input.threadKey}`,
        );
      }

      // ★웹 검색 도구가 없는 요청엔 다시 실은 검색 항목을 빼고 보낸다 (2026-10-12). 상한 마무리(`tools: []`)·검색이 꺼진 턴에
      //  검색 항목이 있으면 서버가 «response protection is unavailable» 로 거부한다(실측 2/2, 빼면 200). 검색 도구가 있으면
      //  `inputArray` **그 배열**을 그대로 쓴다 — 끊김 복구가 같은 배열에 덧붙인 뒤 본문을 다시 만든다(아래 `requestInput()`).
      const searchToolOn = webSearchEnabled && !finalFlushRequested;
      // 이력 구간의 접힌 도구 호출을 이번 요청에 맞춘다(첫 호출 앞에 현재 정의로 검색 항목 재구성 · 이번엔 없는 묶음이면 `namespace` 떼기) —
      //  배열을 바꾸지 않고 **보낼 사본**에만(`turnStart`·구성 경계 같은 위치값이 그대로 유효하다).
      //  ★도구를 싣지 않는 요청(마무리)·접기를 끈 요청은 **이 턴 구간까지** 접기 흔적을 뺀다(`withoutToolSearch`).
      const foldedHistory = (): ResponseInputItem[] =>
        (finalFlushRequested || !toolFolding.searchTool
          ? withoutToolSearch(inputArray)
          : withRestoredToolSearch(inputArray, turnStart, toolFolding.namespaces)) as ResponseInputItem[];
      // 옮긴 지침은 **여기서만** 붙는다 — 본문을 다시 만드는 자리가 모두 이 함수를 지난다.
      const requestInput = (): CodexWireItem[] => [
        ...placement.lead,
        ...(searchToolOn ? foldedHistory() : foldedHistory().filter((it) => it.type !== "web_search_call")),
      ];
      const body: Record<string, unknown> = {
        model,
        // persistence 보강 — 공유 헌법 + codex 전용 persistence delta (claude 무영향)
        // + 안정 스캐폴딩(위에서 1회 조립). 중립 override 시 그 값이 전부 대체.
        instructions: placement.field,
        input: requestInput(),
        stream: true,
        store: false,
        prompt_cache_key: sessionIdentity ?? input.threadKey,
        // persistence 보강 — final-flush turn 은 tools 를 비워 모델이 도구 못 부르고
        // 텍스트만 내게 강제 (빈 응답 근절). V5.1' 금지 목록(parallel_tool_calls·
        // tool_choice 등)은 절대 안 박음 — tools:[] 만으로 도구 사용을 차단(OpenClaw 답습
        // payload shape 보존). 🔬 라이브 검증 필요: codex backend 가 `tools: []` 를
        // 거부하면(거부 시 res.ok=false → throw → 풀 폴백) 대안 = tools 키 omit. 현재는
        // 빈 배열 우선 (function tools shape 와 동일 키 보존, 안전한 1차 시도).
        tools: finalFlushRequested ? [] : responsesTools,
        // 검색 출처(URL 목록)는 요청해야 온다 — 카드의 «출력» 자리(위 onWebSearchCompleted). 검색을 켠 요청에만 건다
        //  (실측 2026-09-28: gpt-6-sol·gpt-6-astra·gpt-5.6-terra 200, 도구 없는 요청도 200). 다음 요청에 검색 항목을 다시 실을 땐 출처 목록을 뺀다(`toReplayItem`).
        ...(webSearchEnabled && !finalFlushRequested ? { include: ["web_search_call.action.sources"] } : {}),
        // ★프로파일이 «빠르게» 라고 했을 때만 (2026-09-10). 중립 의도(`speed:"fast"`)를
        //  이 백엔드의 낱말로 옮긴다 — 공용 계약에 `service_tier` 를 박지 않는 이유는
        //  그게 OpenAI 말이라서다(다른 provider 를 붙일 때 남의 벤더 말을 쓰게 된다).
        //  실측: `priority`·`default` 는 200, `flex`·`auto` 는 400(Unsupported service_tier).
        //  ★기본으로 켜지 않는다 — 백엔드 설명이 «1.5~2x speed, **increased usage**» 라
        //   구독 한도를 더 빨리 쓴다. 사용자가 프로파일에 적었을 때만 켠다.
        // ★번역을 `_openai-speed.ts` 로 꺼냈다 (2026-09-12, 외부 사냥 H3). 인라인이던 동안
        //  이 축의 그물 둘이 **소스 문자열 대조**였다(리터럴 정규식 · `/service_tier/` 포함
        //  여부). 그건 양쪽으로 틀린다 — 무해한 리팩터에 빨개지고, 진짜 고장엔 초록이다.
        //  꺼내 두면 «켤 때만 켠다» 를 **돌려서** 잰다.
        ...codexSpeedBody(input.speed),
      };
      // 가설 A (2026-06-07): finalFlush turn 에서 reasoning.effort=minimal 강제.
      //  ChatGPT 백엔드 기본 = medium. medium 은 reasoning 토큰을 충분히 소비해 final
      //  output_text 슬롯이 0자로 끝나는 케이스가 관측됨 (0:10·0:12 fallback 사례).
      //  마지막 마무리 슬롯은 *생각* 이 아니라 *텍스트 출력* 이 목적이므로 reasoning
      //  최소화 → 텍스트 슬롯 확보. 일반 도구 호출 turn (~iteration cap-1) 은 기본값
      //  유지 (도구 인자 추론 품질 보존).
      //  ⚠️ 2026-06-11 회귀 수정: gpt-5.5 는 'minimal' 미지원(400 unsupported_value —
      //   'minimal' 은 gpt-5 전용, 5.1+ 에서 'none' 으로 대체). finalFlush 의도(reasoning
      //   0 → 텍스트 슬롯 최대)와도 'none' 이 정확히 일치.
      //  ★★**그런데 'none' 도 모든 모델이 받는 게 아니다** (2026-09-10 실측):
      //   `gpt-6-astra` + `effort:"none"` → **400** `Unsupported value: 'none' is not
      //   supported with the 'gpt-6-astra' model. Supported: low, medium, high, xhigh, max`.
      //   같은 요청이 `gpt-5.6-sol` 에선 200 이다. 400 은 RETRIABLE_STATUS(429·5xx)에 없어
      //   즉시 throw → `runPool` 이 **턴을 통째로 다음 모델에 다시 돌린다**(37 iteration
      //   짜리 작업이면 그걸 다 버린다). 마지막 안전망이 오히려 작업을 날리는 자리였다.
      //   ★아직 한 번도 안 터졌다 — 로그 9개에서 `flush=true` 0건(발동 조건이 150 iteration
      //    또는 빈응답 cap 소진뿐이라 아직 안 닿았다). **잠복 결함**이다.
      //  ★고치는 방식: 모델 이름으로 분기하지 않는다. 백엔드 `/models` 가 모델마다
      //   `supported_reasoning_levels` 를 주므로 **그 첫 원소(=최저)** 를 쓴다.
      //   `"low"` 를 코드에 박는 것도 손 목록이다([[feedback_hand_maintained_lists]]).
      //  ★모르면(옛 캐시·미인증·조회 실패) **종전값 'none'** 으로 간다 — 회귀 0.
      //  ★«medium 으로 떨어뜨리자» 는 안 된다: 이 로직이 생긴 이유가 바로 medium 이
      //   reasoning 을 다 써서 final output_text 가 0자로 끝나던 것이다(위 문단).
      if (finalFlushRequested) {
        body.reasoning = { effort: catalogReasoningFloor("codex", model) ?? "none" };
      } else {
        // ★일반 턴의 추론 강도 — **모델이 설계된 값**을 명시해 보낸다 (2026-08-14).
        //  종전엔 이 필드를 아예 안 보내 백엔드 기본을 받았는데, 그건 모델 카탈로그가
        //  말하는 기본과 **달랐다**: codex `/models` 는 모델마다 `default_reasoning_level`
        //  을 주고(실측 sol=low · terra/luna/5.5=medium) 정품 CLI 는 그걸 그대로 보낸다.
        //  그래서 우리는 "빠르라고 만든 모델"(sol)을 더 무겁게 굴리고 있었다 — 고른 적
        //  없이. 실측(XL): 명시 low 로 바꾸니 출력 7,229 → 4,567(−37%).
        //  ★값이 없으면(미인증·조회 실패·옛 캐시·모르는 모델) **여전히 안 보낸다** —
        //   모르는 것에 추측값을 씌우는 것보다 종전 동작이 낫다.
        // ★프로파일 값이 우선(2026-08-24) — 세 어댑터 같은 순서: 풀 원소 > 전역 > 카탈로그.
        if (turnReasoning !== undefined) body.reasoning = { effort: turnReasoning };
      }

      if (process.env.CODEX_DEBUG_INPUT === "1") {
        console.error(
          `[codex-oauth debug] input turns=${inputArray.length} iteration=${iteration} threadKey=${input.threadKey}`,
        );
        console.error(
          `[codex-oauth debug] input body=${formatCodexDebugInput(inputArray)}`,
        );
      }

      // 유휴 타임아웃 — iteration(LLM 스트림 1회)마다 새 ac/timer (I-4: 도구 실행
      // 구간은 timer.done() 후라 타임아웃 대상 아님). fetch 에 signal 주입(현재 미주입 =
      // ~20분 행의 직접 원인) + parseCodexSse chunk 수신마다 heartbeat. abort 시 undici
      // reader.read() 가 reject → parseCodexSse throw → 아래 catch 가 IdleTimeoutError 로.
      // codex 는 resume 없음 → 매 iteration 전체 input 재전송. 단일 stringify 로 sizing +
      // fetch body 둘 다 사용(이중 직렬화 회피). 스톨 재개 시 같은 body 를 재전송한다.
      let bodyJson = JSON.stringify(body);
      if (pendingAppend !== undefined) {
        const snapshot = pressureSnapshot(bodyJson, pressureInvocation, attemptedRequests + 1);
        const limit = loadModelInputLimits().get(`codex:${model}`);
        const matchedCeiling = currentPressureCeiling(model, limit);
        const matched = matchedCeiling === undefined ? undefined : matchedPressureChars(pressureAnchor, snapshot);
        if (matched === undefined) pressureAnchor = undefined;
        const force = bodyJson.length > (policy.ceiling ?? Infinity) || (matched === undefined || matchedCeiling === undefined
          ? pendingAppend.legacyChars > Math.min(policy.ceiling ?? Infinity, requestCeilingChars(model, input.threadKey, limit))
          : matched > matchedCeiling);
        // General batch and pressure gates share exactly one compactor call for this append.
        const compacted = compactOldToolOutputs(inputArray, {
          eligible: pendingAppend.eligible, ...(force ? { batchChars: 0 } : {}),
        });
        pendingAppend = undefined;
        if (compacted > 0) {
          turnCompacted += compacted;
          console.log(`[codex-compact] text=${compacted} gate=${matched === undefined ? "legacy" : "matched"} — prefix rewritten thread=${input.threadKey}`);
          pressureAnchor = undefined;
          body.input = requestInput();
          bodyJson = JSON.stringify(body);
        }
      } // 끊김 복구(이어 쓰기)만 다시 만든다 — 그 밖의 재전송은 같은 body.
      // ★옛 도구 결과를 줄여도 한도를 넘으면 이력을 줄인다 — 아래 `policy.check` 가 답을 거절하기 전에.
      if (policy.ceiling !== undefined && bodyJson.length > policy.ceiling) {
        const loaded = inputBoundary.summaryCount + inputBoundary.historyCount;
        const shrunk = shrinkHistory?.(inputArray.slice(0, loaded), bodyJson.length - policy.ceiling);
        if (shrunk !== undefined) {
          inputArray.splice(0, loaded, ...shrunk);
          turnStart += shrunk.length - loaded;
          rescueCandidates = new Set([...rescueCandidates, ...oldToolOutputCandidates(shrunk, true)]);
          pressureAnchor = undefined;
          turnCompacted += 1;
          body.input = requestInput();
          bodyJson = JSON.stringify(body);
        }
      }
      /**
       * 보내는 본문의 크기·구성 계측 — **실제로 보낸 마지막 본문** 기준이어야 한다. 이어 쓰기가 본문을 다시 만들면 다시 잰다
       * (2026-10-10 아스트라 검토: 옛 본문 크기가 남아 성공 응답의 토큰과 짝지어져 토큰 밀도 → 이력 예산을 낮게 잡았다).
       */
      const measureRequest = (): void => {
        // 옮긴 지침은 «대화» 가 아니라 «지침» 으로 센다 — 안 그러면 무엇이 큰지 로그가 거꾸로 말한다.
        const items = (Array.isArray(body.input) ? body.input : []).slice(placement.lead.length) as ResponseInputItem[];
        lastInputComposition = process.env.CODEX_CACHE_CURVE === "1"
          ? summarizeInputComposition(items, inputBoundary)
          : undefined;
        lastReqBytes = {
          total: bodyJson.length,
          utf8Bytes: Buffer.byteLength(bodyJson, "utf8"),
          mediaChars: mediaCharsOf(body.input),
          instructions: String(body.instructions ?? "").length + placement.lead.reduce((n, it) => n + JSON.stringify(it).length, 0),
          input: JSON.stringify(items).length,
          tools: JSON.stringify(body.tools ?? []).length,
          items: items.length,
        };
      };
      measureRequest();
      // ★**캐시가 끊긴 자리를 로그가 말하게 한다** (2026-09-09). 종전엔 바이트 수만 남아서
      //  «크기는 같은데 내용이 다른가» 를 못 가렸다 — 같은 분에 같은 크기의 두 요청이
      //  65% 와 8% 로 갈린 것을 설명할 수 없었다. 프리픽스를 **보내는 순서 그대로**
      //  이어붙여 사다리로 해시한다(지시 → 입력. 도구는 프리픽스 뒤라 제외).
      // ★**도구도 지문에 넣는다** (2026-09-10 실측). 첫 판은 `instructions + input` 만
      //  덮었는데, 실측해 보니 **도구 블록이 28,889자 — 지시(27,293자)와 맞먹는다.** 그리고
      //  도구야말로 변하기 쉬운 쪽이다(플러그인 로드 순서·MCP 연결·역할별 세트: 실측 34KB
      //  ↔ 90KB). 가장 변하기 쉬운 것을 계측기가 못 보고 있었다 — 그러면 «갈림=없음» 이
      //  거짓 안심이 된다.
      //  ★순서는 **보내는 대로**다(도구 → 지시 → 입력이 아니라, 우리가 무엇이 변했는지만
      //   알면 되므로 일관된 순서면 족하다).
      // ★**도구는 개수와 지문을 따로 남긴다** (2026-09-10 실측). 메인 스레드가 29초 만에
      //  도구 블록이 425자 줄면서 자기 캐시를 깼다(95% → 10%). 그런데 로그엔 **바이트 수만**
      //  있어서 «어느 도구가 빠졌나» 를 못 짚었다 — 프리픽스 지문은 도구+지시를 뭉쳐 보므로
      //  «도구가 변했다» 와 «지시가 변했다» 도 못 가른다.
      //  개수 + 도구만의 해시를 남기면 다음 발생에서 **로그 두 줄을 나란히 놓는 것만으로**
      //  «12개→11개» 가 보인다([[feedback_logs_must_stand_alone]]).
      // ★**지시도 따로 뽑는다** (2026-09-10 실측). 메인이 1k·4k·16k·64k 네 칸이 전부
      //  동일한데도 10%였다 — 즉 64,000자까지 같은데 안 데워진다. 남은 구간은
      //  64k~256k(지시 뒤쪽 + 사용자 메시지)인데 사다리로는 그 둘을 못 가른다.
      //  도구를 따로 뽑았듯 지시도 따로 뽑아야 «지시가 변했나 / 사용자 글만 변했나» 가
      //  갈린다. 크기도 같이 남긴다 — 해시만으론 «얼마나» 를 모른다.
      const instrStr = String(body.instructions ?? "") + placement.lead.map((it) => it.content[0]!.text).join("");
      lastInstrNote = `instr=${instrStr.length.toLocaleString()}자/${prefixFingerprint(instrStr)[4] ?? "?"}`;
      const toolsJson = JSON.stringify(body.tools ?? []);
      // ★**어느 도구가** 바뀌었나 (2026-09-10, 외부 설치본 로그가 요구했다). 개수와 해시는
      //  «변했다» 까지만 말한다. 외부 설치본 메인이 `64개↔63개` 를 턴마다 오가며 캐시를
      //  바닥(3,712)에 붙여 뒀는데, 원격 접속이 안 되는 기계라 **로그가 이름을 말하지
      //  않으면 영영 못 짚는다**([[feedback_logs_must_stand_alone]]).
      //  `web_search` 처럼 이름이 없는 네이티브 도구는 `type` 으로 부른다.
      const toolNames = (Array.isArray(body.tools) ? body.tools : []).map((t) => {
        const o = t as { name?: unknown; type?: unknown };
        return typeof o.name === "string" ? o.name : `<${String(o.type ?? "?")}>`;
      });
      // ★**이 요청이 실제로 보내는 목록**으로 잰다(`type:"function"` + `name:"send_file"`).
      //  이름만 훑지 않고 type 도 본다 — 다른 종류의 항목이 같은 이름을 쓸 수 있다.
      const sendFileTool = (Array.isArray(body.tools) ? body.tools : []).some((t) => {
        const o = t as { name?: unknown; type?: unknown };
        return o.type === "function" && o.name === "send_file";
      })
        ? 1
        : 0;
      lastSendFileTool = sendFileTool;
      // ★★**턴의 첫 호출에서만 비교한다** (2026-09-10 적대 검토 P1). 이 값들은 while 루프
      //  밖에 선언되고 **매 iteration 덮인다.** 그런데 로그에 실리는 건 턴당 한 줄
      //  (`[codex-turn-end]`)이라 담기는 것은 **마지막 iteration** 의 값이다. `tools`·
      //  `instructions` 는 루프 전에 한 번 만들어져 iteration 사이엔 **정의상 안 변하므로**,
      //  도구를 한 번이라도 쓴 턴(=대부분)은 구조적으로 «갈림=없음 · 도구변화 없음» 이 찍혔다.
      //  ★즉 이 관측이 만들려던 신호(«지난 턴과 견줘 변했나»)가 **iteration 1 에서 덮여
      //   사라졌다.** 외부 설치본의 `64개↔63개` 가 정확히 그렇게 안 보인 것이다.
      //  ★고침은 «기억을 언제 갱신하나» 하나다 — 첫 호출에서만 비교·기록하면 짝이 «지난 턴» 이
      //   된다. 이후 iteration 은 노트를 **안 건드린다**(덮으면 다시 같은 병이다).
      const firstCallOfTurn = !turnPrefixNoted;
      const toolChange = firstCallOfTurn
        ? describeToolChange(toolNames, rememberToolNames(input.threadKey, toolNames))
        : "";
      if (!firstCallOfTurn) {
        // 이번 iteration 의 바이트만 갱신하고(위 measureRequest) 지문 노트는 보존한다.
        lastToolsCount = Array.isArray(body.tools) ? body.tools.length : 0;
      }
      if (firstCallOfTurn) {
        lastToolsNote =
          `tools=${Array.isArray(body.tools) ? body.tools.length : 0}개/` +
          `${prefixFingerprint(toolsJson)[4] ?? "?"}` +
          (toolChange === "" ? "" : ` ★${toolChange}`);
      }
      // ★**사다리는 안정 프리픽스(지시+도구)만 본다 — `input` 을 넣지 않는다** (2026-09-10).
      //  이 지문은 매 model-call 마다 갱신되므로 비교 짝이 «지난 턴» 이 아니라 **같은 턴의
      //  직전 call** 이다. 거기서 변하는 건 언제나 `input`(도구 결과가 뒤에 붙는다)뿐이라
      //  로그가 **늘 «갈림=5칸»** 만 찍었다(외부 설치본 6턴 중 5턴). 뒤에 붙는 것은 원리적으로
      //  프리픽스 캐시를 못 깨므로 판별력이 0이다 — 빼면 질문이 정확히 하나로 좁혀진다:
      //  **«우리 안정 프리픽스가 변했나»**.
      //  ★★**그렇다고 «없음» = «우리 밖» 은 아니다** (2026-09-10 적대 검토 P2, 내 첫 판이
      //   틀렸다). `compactOldToolOutputs` 가 **앞쪽 도구 출력을 제자리에서 고쳐 쓴다** —
      //   `input` 은 append-only 가 아니다. 그래서 같은 줄에 `압축=N건` 을 싣는다: N>0 이면
      //   «없음» 이어도 **우리가 프리픽스를 깬 것**이다.
      if (firstCallOfTurn) {
        lastFingerprint = prefixFingerprint(instrStr + toolsJson);
        lastFingerprintNote = describeFingerprint(
          lastFingerprint,
          rememberFingerprint(input.threadKey, lastFingerprint),
        );
        turnPrefixNoted = true;
      }
      // ★조립된 입력 상한 검사 (2026-07-26) — 호출 *전에* 끊는다.
      //
      //  왜 여기인가: facade 의 용량 스킵(withinCapacity)은 `input.text` 즉 **현재
      //  메시지만** 본다. 긴 스레드에서 부피의 대부분은 히스토리라 그쪽으로는 안 걸린다.
      //  여기서는 **실제로 보낼 body** 를 재므로 추정이 아니라 사실이다.
      //
      //  왜 필요한가: 이 백엔드는 입력이 한도를 넘으면 오류가 아니라 **빈 응답**을 준다
      //  (실측 성공 상한 594,960자 / 실패 하한 825,885자). 그대로 두면 20초를 버리고
      //  빈 응답을 받은 뒤에야 폴백한다 — 사용자에겐 그냥 느린 턴으로 보인다.
      //  여기서 끊으면 **즉시·이유와 함께** 다음 모델로 넘어간다.
      //
      //  ★iteration 0 에서만 검사한다. 도구가 한 번이라도 돌면 부작용이 났을 수 있고,
      //   그때 throw 하면 폴백 모델이 턴을 처음부터 재실행해 **부작용이 중복**된다
      //   (기존 sideEffectExecuted 가드와 같은 이유). 이후 iteration 의 비대는
      //   compactOldToolOutputs 가 맡는다.
      if (iteration === 0) {
        const cap = loadModelInputLimits().get(`codex:${model}`);
        if (cap !== undefined && bodyJson.length > cap) {
          throw new Error(
            `codex: the assembled input (${bodyJson.length.toLocaleString("en-US")} chars) is over the ${cap.toLocaleString("en-US")}-char limit, so it wasn't sent ` +
              `(this backend returns an empty response instead of an error when over the limit — moving to the next model now instead of losing 20 seconds).`,
          );
        }
      }
      // 무진전(no-progress) 감지 + 같은 컨텍스트 스텝 재개 (ADR 2026-07-02). ★메인·매니저
      // 한방향 — codex 스핀은 매니저뿐 아니라 메인 인터랙티브 턴도 때리므로 분기 없이 통일.
      // 타이머는 *진전 이벤트(output_text.delta·function_call)에만* reset(onProgress) —
      // response.in_progress heartbeat 로는 reset 안 됨. 그래서 답/도구가 흐르면(진전) 아무리
      // 길어도 안 잘리고, in_progress 만 N분(dead=무바이트 포함) = 진짜 무진전만 컷 → 같은
      // body(=같은 대화 컨텍스트)로 재개(이전 완료 스텝은 inputArray 보존). 타이머는 스트림
      // (fetch) 단위 + 도구 실행 전 done()(finally) 이라 긴 도구 오살 0. per-iteration idleAc
      // 발화는 turn/매니저 예산(input.abortSignal)과 별개라 재개에 예산이 남는다. 모델 폴백 아님.
      let sseResult: CodexSseResult;
      // Function/namespace tools only execute locally after a completed response.
      // Unknown/provider tool kinds are not assumed safe, even with no SSE event.
      const hasProviderTools = (): boolean => (Array.isArray(body.tools) ? body.tools : [])
        .some((t: { type?: string }) => t.type !== "function" && t.type !== "namespace");
      const rescueContextLimit = (): boolean => {
        pressureAnchor = undefined;
        replySnapshot = undefined;
        replyCanAnchor = false;
        if (overflowRescueUsed || input.abortSignal?.aborted || attemptToolDeltaOut ||
            (streamsToScreen && (attemptText !== "" || carriedText !== ""))) return false;
        overflowRescueUsed = true;
        const beforeChars = bodyJson.length;
        const beforeBytes = Buffer.byteLength(bodyJson, "utf8");
        const compacted = compactOldToolOutputs(inputArray, { batchChars: 0, includeRestored: true, eligible: rescueCandidates });
        turnCompacted += compacted;
        body.input = requestInput();
        bodyJson = JSON.stringify(body);
        measureRequest();
        if (!(bodyJson.length < beforeChars || Buffer.byteLength(bodyJson, "utf8") < beforeBytes)) return false;
        contextRescueSucceeded = true;
        // Replay prohibition is state, not a replacement failure cause. Even Read-only
        // turns must not restart through another account/model after rewriting input.
        if (input.replay !== undefined) input.replay.blockedReason ??= "codex context rescue already rewrote this turn";
        console.log(`[codex-context-rescue] prefix rewritten outputs=${compacted} thread=${input.threadKey}`);
        return true;
      };
      let stallAttempt = 0;
      /**
       * 백엔드 보고 실패로 **이 요청**의 같은 body 를 재전송한 횟수.
       * ★요청 단위다(2026-10-09 전체 적대 검토 P4) — 전송 재시도(`attempt`)·무진전 재개(`stallAttempt`)와 같다.
       *  종전엔 턴 전체가 4회·27초를 나눠 써서, 도구를 오래 쓴 턴은 앞 요청들이 한 번씩 과부하를 맞기만 해도
       *  뒤 요청의 첫 과부하가 **재전송 없이** 턴 실패가 됐다(검토 재현: 5번째 요청의 과부하에서 사망).
       */
      let backendFailAttempt = 0;
      /** 서버가 도중에 끊어 이 요청을 다시 보낸 횟수(요청 단위) — 아래 `isCodexStreamCut` 분기. */
      let cutAttempt = 0;
      /** 끊기기 전에 이미 흘린 글 — 이어 쓰기로 복구하면 이번 요청의 글 = 이것 + 이어 쓴 것. */
      let carriedText = "";
      /** 그중 중간 해설이 아닌 글 · 해설이 섞였나 — 최종 답은 해설을 뺀 것으로 만든다(끊김 전 해설이 답에 붙던 것, 리뷰 10-18). */
      let carriedAnswer = "";
      let carriedSawCommentary = false;
      /** 이어 쓰기로 inputArray 에 붙인 첫 자리(-1 = 없음) — 이 요청이 끝내 실패하면 떼어 낸다(다음 턴 이력에 부분 글이 겹치지 않게, 재검토 F2). */
      let cutInsertStart = -1;
      /** 무진전으로 재시도를 시작한 시각 — 결과(완료·소진·취소)를 로그에 남길 때 쓴다. 0 = 이 요청은 재시도 안 함. */
      let stallRetryAt = 0;
      /** 재시도 결과를 이미 한 줄 남겼나 — 루프를 빠져나가는 예외가 무엇이든 한 번은 남긴다. */
      let stallOutcomeLogged = false;
      try {
      for (;;) {
        const idleAc = new AbortController();
        // no-progress 타이머 — onProgress(진전)에만 beat. abort 시 linkAbort 가 fetch signal 로.
        const progressTimer = createIdleTimer(idleAc, {
          idleMs: CODEX_NO_PROGRESS_MS,
          firstMs: CODEX_NO_PROGRESS_MS,
        });
        // trickle 가드 — 단일 SSE 턴 절대 wall-clock 캡(리셋 안 됨). progressTimer(진전마다
        // 리셋)와 직교: 델타가 찔끔찔끔 흘러 progressTimer 가 영영 안 터지는 trickle 를 잡는다.
        // 초과 시 idleAc 를 IdleTimeoutError("idle") 로 abort → effectiveAc(linkAbort) 전파 →
        // fetch/parseCodexSse throw → 기존 catch 의 IdleTimeoutError 분기가 *같은 컨텍스트 재개*
        // (실패 아님). turnWallExceeded 는 catch 에서 dead/spinning 과 trickle 을 구분(관측).
        let turnWallExceeded = false;
        const turnWallTimer = setTimeout(() => {
          turnWallExceeded = true;
          if (!idleAc.signal.aborted) {
            innerAbortName = "IdleTimeoutError(turn-wall)"; // 빈 응답 진단용 기록.
            idleAc.abort(new IdleTimeoutError("idle", CODEX_TURN_MAX_MS));
          }
        }, CODEX_TURN_MAX_MS);
        (turnWallTimer as { unref?: () => void }).unref?.();
        // 계측 — 이 iteration 스트림의 청크 수·마지막청크 시각 (dead=chunks0 vs spinning 판별).
        let iterChunks = 0;
        let iterLastChunkAt = 0;
        // ★이 시도에 온 이벤트 종류별 개수 + 마지막 진전 — 무진전으로 끊겨도 남는다(2026-10-05). 종전엔 «청크 97개» 만 남아
        //  그게 생존 신호인지 진행 이벤트인지, 긴 추론인지 정체인지 가를 수 없었다(외부 설치본 10-05 · 맥 돌쇠 9~10월 spinning 19건).
        const iterEvents = new Map<string, number>();
        const iterItems = newCodexItemObservation();
        // 이 시도의 요청이 완료 이벤트로 보고한 사용량 — 그 뒤 끊기거나 실패로 던지면 아래 catch 가 한 번 센다.
        const iterReceived: { usage?: CodexSseResult["usage"]; completed?: boolean; model?: string } = {};
        const reportGauge = (): void => gauge.finish({ model: iterReceived.model, inputTokens: iterReceived.usage?.inputTokens });
        let lastProgressKind: CodexProgressKind | undefined;
        let lastProgressAt = 0;
        const iterStart = Date.now();
        firstSendAt ??= iterStart;
        sendAt = iterStart;
        headersAt = 0; // 시도마다 — 무진전 재개 시도의 «헤더 대기» 를 앞 시도 값으로 보지 않게.
        firstEventAt = undefined;
        firstOutputAt = undefined;
        // 2층 합성 (TT-I2) — 1층 idle AC 와 핸들러 turn signal 을 OR 결합해 fetch signal 로.
        const effectiveAc = linkAbort(idleAc.signal, input.abortSignal);
        try {
        // 전송 견고성 retry — *초기 fetch + res.ok 확인*만 감싼다. parseCodexSse
        // (SSE 스트림 소비)는 retry 밖(스트림 중간 실패 재시도는 별개). transient 만
        // 재시도: (a) fetch 자체 throw(전송 실패), (b) status ∈ {429,500,502,503,504}.
        // 4xx(429 제외)는 진짜 에러 → 즉시 throw. cause 보존(throw fe — 원본 그대로).
        // abort 된 fetch 는 transient 아님(IdleTimeoutError) → retry 대상 아님(throw).
        let res: Response;
        let lastErrorBody: string | undefined;
        let attempt = 0;
        while (true) {
          // sleep resolves on abort; never send one more request after cancellation.
          if (effectiveAc.signal.aborted) throw effectiveAc.signal.reason;
          policy.check(bodyJson.length);
          try {
            attemptedRequests += 1;
            replySnapshot = pressureSnapshot(bodyJson, pressureInvocation, attemptedRequests);
            replyReasoningIncluded = null;
            gauge.begin();
            res = await fetch(`${CODEX_BASE_URL}/responses`, {
              method: "POST",
              headers,
              body: bodyJson,
              signal: effectiveAc.signal,
            });
          } catch (fe) {
            // 유휴(1층)·턴(2층) abort 면 retry 금지(즉시 해당 에러 승격) — first 타임아웃이
            // 연결 스톨을 잡는 경로, 턴 백스톱은 전체 중단. 그 외 전송 실패만 기존 retry.
            const reason = effectiveAc.signal.reason;
            if (input.abortSignal?.aborted) throw input.abortSignal.reason ?? fe;
            if (
              effectiveAc.signal.aborted &&
              (reason instanceof IdleTimeoutError ||
                reason instanceof TurnTimeoutError)
            ) {
              throw reason;
            }
            if (attempt < CODEX_FETCH_MAX_RETRIES) {
              await sleep(CODEX_FETCH_BACKOFF_MS[attempt], effectiveAc.signal);
              attempt += 1;
              continue;
            }
            throw fe;
          }
          // Parse each 4xx body once, before folding fallback or the generic retry ladder.
          const errorBody = lastErrorBody = !res.ok && res.status >= 400 && res.status < 500
            ? await res.text().catch(() => "") : undefined;
          if (errorBody !== undefined && hasExplicitContextLimit(errorBody)) {
            if (rescueContextLimit()) continue;
            throw new CodexContextLimitError();
          }
          // ★접기 안전망 (적대 검토 10-19) — 접힌 요청이 400 이면(공급자가 묶음·검색 항목 모양을 거절) 이 턴은 접기를 끄고 본문을 다시 만들어
          //  **같은 재시도 루프로** 다시 보낸다(재전송의 5xx·네트워크 오류도 재시도가 흡수한다 · 크기 측정도 다시). 안 그러면 기본 켜짐인 접기
          //  하나 때문에 매 턴 다른 어댑터로 넘어간다. 마무리 요청(`tools: []`)은 이미 흔적이 없어 다시 보내도 같은 본문이라 제외.
          if (!res.ok && res.status === 400 && toolFolding.searchTool && !finalFlushRequested && !foldFallbackUsed && !contextRescueSucceeded) {
            foldFallbackUsed = true; // 턴당 한 번 — 조건이 어떻게 바뀌어도 이 갈래가 요청 루프를 붙잡지 않게
            const detail = errorBody ?? await res.text().catch(() => "");
            pressureAnchor = undefined;
            replySnapshot = undefined;
            replyCanAnchor = false;
            console.warn(`[codex-tool-search] 접힌 요청 거절(400) — 이 턴은 접기를 끄고 다시 보냄: ${detail.slice(0, 200)} threadKey=${input.threadKey}`);
            toolFolding = foldCodexTools(foldEntries, false);
            responsesTools = buildResponsesTools();
            body.tools = responsesTools;
            body.input = requestInput();
            bodyJson = JSON.stringify(body);
            measureRequest();
            continue;
          }
          if (
            !res.ok &&
            RETRIABLE_STATUS.has(res.status) &&
            attempt < CODEX_FETCH_MAX_RETRIES
          ) {
            await sleep(CODEX_FETCH_BACKOFF_MS[attempt], effectiveAc.signal);
            attempt += 1;
            continue;
          }
          break;
        }
        if (!res.ok) {
          throw new Error(
            `Codex backend request failed: ${res.status} ${describeFailureBody(lastErrorBody ?? await res.text().catch(() => ""))}`,
          );
        }
        if (res.body === null) {
          throw new Error("Codex backend response.body is null — no SSE stream.");
        }
        replyReasoningIncluded = res.headers.get("x-reasoning-included");
        headersAt = Date.now();

        // externalTools 스트리밍(2026-07-26) — index → "이 index 가 externalTools 이름과
        // 매치되는가" 판정 캐시. added 이벤트가 name 을 처음 알려주므로 거기서 채우고,
        // 이후 arguments.delta 조각은 이 캐시로 필터(파서는 이름 모름, 필터는 어댑터 몫).
        // 매 재시도(stall-resume)마다 새 parseCodexSse 호출 = index 재출발이라 로컬 재선언.
        const toolDeltaIsExternal = new Map<number, boolean>();
        if (hasProviderTools()) nativeStreamAccepted = true;
        // 이 시도가 흘린 텍스트만 담는다 — 위 선언의 «시도마다 초기화» 참조.
        // 끊김 뒤 이어 쓰는 시도면 앞에 흘린 글을 안고 시작한다 — 끝내 실패하면 삼킴 안내가 앞부분까지 싣는다(화면 스트림이 꺼진 턴의 유일한 재료).
        streamedInFlight = carriedText;
        attemptText = "";
        attemptAnswer = "";
        attemptSawCommentary = false;
        attemptToolDeltaOut = false;
        sseResult = await parseCodexSseObserved(
          sseObs,
          res.body,
          () => {
            // onChunk — 계측만(진전 아님, 타이머 beat X). in_progress heartbeat 도 여기 잡힘.
            iterChunks += 1;
            turnChunks += 1;
            iterLastChunkAt = Date.now();
            firstEventAt ??= iterLastChunkAt;
          },
          (delta, commentary) => {
            if (streamsToScreen && delta !== "") responseEmitted = true;
            attemptText += delta;
            if (commentary === true) attemptSawCommentary = true;
            else attemptAnswer += delta;
            deltaStream.push(delta); // llm.delta fan-out (coalesce → publish, depth-0).
            tracePush(delta); // 매니저/서브에이전트 서술 로그 트레이스(deltaStream 꺼진 턴만).
          },
          (kind) => {
            firstOutputAt ??= Date.now();
            lastProgressKind = kind;
            lastProgressAt = Date.now();
            progressTimer.beat(); // onProgress — 실제 output/tool = 진전 → 타이머 reset.
          },
          externalToolNames.size === 0
            ? undefined
            : (info) => {
                // 이름이 새로 확정되는 시점(added 조각)에 매치 여부 캐시.
                if (info.name !== undefined) {
                  toolDeltaIsExternal.set(info.index, externalToolNames.has(info.name));
                }
                if (toolDeltaIsExternal.get(info.index) !== true) return; // 내장 도구 조각은 무시.
                attemptToolDeltaOut = true;
                responseEmitted = true;
                try {
                  bus.publish({
                    type: "llm.tool_call_delta",
                    ts: Date.now(),
                    payload: {
                      channel: input.channel,
                      threadKey: input.threadKey,
                      adapter: "codex",
                      seq: activitySeq++,
                      index: info.index,
                      ...(info.id !== undefined ? { id: info.id } : {}),
                      ...(info.name !== undefined ? { name: info.name } : {}),
                      ...(info.argumentsDelta !== undefined
                        ? { argumentsDelta: info.argumentsDelta }
                        : {}),
                    } satisfies RegionAToolCallDeltaPayload,
                  });
                } catch {
                  /* best-effort — 스트리밍 관측 실패가 turn 을 무르지 않는다(원칙 3). */
                }
              },
          ({ durationMs, queries, sources }) => {
            // 검색 완료 관측: 로컬 도구 실행/재주입/사용량 계수에는 넣지 않는다.
            // ★카드는 검색어(입력)·출처(출력)를 싣는다(2026-09-28 사용자 «입력 출력이 나오는 게 별로 없네») — 종전엔
            //  «Provider web search completed» 한 줄이라 무엇을 찾았는지도 안 보였다. claude `WebSearch` 와 같은
            //  빌더(detail=`query=…`, output=결과 텍스트)를 탄다. 출처는 요청에 `include` 를 걸어야 온다(아래 body).
            // ★시작과 끝을 **같은 seq 로 한 쌍** 발행한다 (2026-09-26 적대 검토 P3). 시작만 보내면
            //  대시보드는 도구 스텝을 «실행 중» 으로 켜고 같은 seq 의 끝이 와야 끄므로, 끝난 검색이
            //  잡이 끝날 때까지 «⏳ 실행 중» 으로 남았다. 발행 시점은 여전히 **완료 뒤**다 —
            //  시작·진행 이벤트는 «도구를 썼다» 의 증거가 아니다(서브에이전트 도구 미사용 판정).
            const seq = activitySeq++;
            const base = {
              channel: input.channel,
              threadKey: input.threadKey,
              adapter: "codex",
              model,
              seq,
              kind: "tool",
              label: "web_search",
            } as const;
            bus.publish({
              type: "llm.activity",
              ts: Date.now(),
              payload: {
                ...base,
                phase: "start",
                detail: (queries !== undefined ? buildActivityDetail({ query: queries.join(" · ") }) : undefined) ?? "Provider web search completed",
                ...(() => {
                  const shown = queries !== undefined ? buildActivityInput("web_search", { query: queries.join("\n") }) : undefined;
                  return shown !== undefined ? { input: shown } : {};
                })(),
              } satisfies RegionAActivityPayload,
            });
            bus.publish({
              type: "llm.activity",
              ts: Date.now(),
              payload: {
                ...base,
                phase: "end",
                durationMs,
                ...(() => {
                  const out = sources !== undefined ? buildActivityOutput("web_search", sources.join("\n")) : undefined;
                  return out !== undefined ? { output: out } : {};
                })(),
              } satisfies RegionAActivityPayload,
            });
          },
          (kind) => {
            iterEvents.set(kind, (iterEvents.get(kind) ?? 0) + 1);
          },
          iterItems,
          iterReceived,
        );
        if (typeof sseResult.lastEvent === "string") lastSseEvent = sseResult.lastEvent;
        {
          // 이 스트림이 어떻게 끝났는지 집계(턴 종료 줄에 요약해 남긴다).
          const endKey =
            sseResult.lastEvent === "response.completed" ? "completed" : "none";
          sseEndTally.set(endKey, (sseEndTally.get(endKey) ?? 0) + 1);
          // ★관측 합산은 `parseCodexSseObserved` 안에서 **파싱과 한 몸**으로 일어난다
          //  (위 sseObs 선언 주석). 여기 따로 두면 그 한 줄만 조건으로 감쌀 수 있다.
          // ★completed 없이 끝난 스트림만 상세 1줄 — 정의상 드물어 소음 0. 무엇이 왔는지
          //  (reasoning 만? in_progress 만? 아예 조기 절단?) 를 이벤트 히스토그램으로 남긴다.
          //  이 표본이 "전송 실패로 재시도해도 되는가" 판단의 재료다.
          // ★백엔드가 사유를 말했으면 **그걸 쓴다** — 먹지 않는다.
          //  종전 흐름: 사유 폐기 → 빈 텍스트 → "모델이 침묵" 오진 → nudge 3회(17.8초)
          //  → "최종 응답 텍스트 비어있음" 이라는 틀린 에러.
          //  사유는 그대로 올리고 실행 증거가 있으면 논리 턴 replay guard가 재실행을 막는다.
          // ★히스토그램을 실패 판정보다 **먼저** 찍는다. 종전엔 아래 throw 가 이 블록보다
          //  앞서서, 정작 실패한 스트림(= 히스토그램이 필요한 유일한 경우)에서는 한 줄도
          //  안 남았다 — 성공적으로 끝난 스트림에서만 찍히는 진단이었다.
          if (endKey === "none") {
            const hist = Object.entries(sseResult.eventCounts ?? {})
              .sort((a, b) => b[1] - a[1])
              .slice(0, 8)
              .map(([k, v]) => `${k}×${v}`)
              .join(",");
            console.warn(
              `[codex-sse-incomplete] response.completed 없이 스트림 종료 — ` +
                `iteration=${iteration} text=${sseResult.text.length} ` +
                `toolCalls=${sseResult.toolCalls.length} usage=${sseResult.usage ? "있음" : "없음"} ` +
                `thread=${input.threadKey} events=[${hist || "없음"}]`,
            );
          }
          if (sseResult.failure !== undefined) {
            const f = sseResult.failure;
            if (f.code === "context_length_exceeded") throw new CodexContextLimitError();
            // 사용자에게 갈 판 — 백엔드 원문(raw)은 빼고 사유만.
            const userWhy =
              `${f.source}${f.code !== undefined ? `/${f.code}` : ""}` +
              `${f.message !== undefined ? `: ${describeFailureBody(f.message)}` : ""}` +
              `${f.param !== undefined ? ` (param=${f.param})` : ""}`;
            // 로그용 판 — 문서 형상과 실물이 다를 수 있어 원문을 함께 남긴다(실패 경로에서만).
            const why =
              userWhy +
              `${f.code === undefined && f.message === undefined && f.raw !== undefined ? ` raw=${f.raw}` : ""}`;
            console.error(
              `[codex-backend-failure] ${why} — iteration=${iteration} ` +
                `text=${sseResult.text.length} toolCalls=${sseResult.toolCalls.length} ` +
                `model=${model} sideEffect=${sideEffectExecuted} ` +
                `req=${lastReqBytes.total.toLocaleString()}자` +
                `(instructions ${lastReqBytes.instructions.toLocaleString()}` +
                ` + input ${lastReqBytes.input.toLocaleString()}/${lastReqBytes.items}건` +
                ` + tools ${lastReqBytes.tools.toLocaleString()}) ` +
                `thread=${input.threadKey}`,
            );
            // 실패면 typed throw 로 올려 바깥 catch 가 **같은 body 로 재시도**한다(부작용 판단도 거기서 한 번에).
            // ★**생성 실패(`error`·`response.failed`)는 텍스트가 있어도 실패다** (2026-10-09 전체 적대 검토 P3).
            //  종전엔 «건진 게 없을 때만» 던져서, 과부하가 답을 쓰던 **도중**에 오면 잘린 문장이 성공으로 확정됐다
            //  (검토 재현: «결론부터 말씀드리면, 첫째» 가 최종 답·이력에 박힘). 요약 경로가 10-05 에 같은 결함을
            //  고친 규칙(`openai-codex-oauth-history.ts` 요약 호출)과 맞춘다 — 출력 상한(`response.incomplete`)만
            //  받은 부분을 쓰고, 그것도 텍스트·도구가 다 비었으면 던진다.
            //  ★재전송은 안전하다 — 이 응답의 도구는 **아직 실행 전**이고(실행은 이 블록 뒤), 앞 스텝의 결과는
            //   inputArray 에 있다. 같은 이유로 실패한 응답의 도구 호출은 실행하지 않는다.
            if (
              f.source !== "response.incomplete" ||
              (sseResult.text === "" && sseResult.toolCalls.length === 0)
            ) {
              // ★`response.incomplete` 는 **결정적 실패**다 — 사유가 max_output_tokens
              //  이든 content_filter 든 같은 body 를 다시 보내면 같은 벽에 부딪힌다.
              //  transient 로 취급하면 27초를 태우고 같은 자리에 온다.
              // ★재전송은 **아직 아무 글도 안 흘렸을 때만** (2026-10-09 수정분 재검토 P3). 글이 이미 흘러간 뒤 다시 보내면
              //  대시보드·게이트웨이 스트림에 «잘린 앞부분 + 새 전체» 가 이어붙고 되돌릴 길이 없다(델타는 이미 나갔다).
              //  그때는 정직하게 실패로 올린다 — 잘린 답을 성공으로 확정하지도, 두 번 쓰지도 않는다.
              //  ★글을 **화면에 흘리지 않는 턴**(매니저·에이전트 — deltaStream 꺼짐)은 받은 글이 이 응답 안에만 있어
              //   다시 보내도 두 번 쓰이지 않는다 — 거기선 글이 있어도 재전송한다(2026-10-10 재검토).
              const deterministic = f.source === "response.incomplete" ||
                [f.code, f.errorType].some(code => /^(?:content_filter|content_policy_violation|policy_violation|safety_violation|invalid_request_error|invalid_parameter|unsupported_parameter|invalid_tool_schema)$/.test(code ?? ""));
              if (deterministic && input.replay !== undefined) {
                input.replay.blockedReason ??= "codex deterministic rejection";
              }
              const streamed = sseResult.text !== "" && streamsToScreen;
              throw new CodexBackendFailureError(why, userWhy, !deterministic && !streamed, deterministic);
            }
          }
        }
        if (iterReceived.completed === true) reportGauge(); // 완료 신호 없이 닫힌 스트림은 끝난 요청이 아니다
        break; // 스트림 소비 완료 → 전송 재시도 루프 탈출.
      } catch (e) {
        // abort 가 유휴(1층)·턴(2층) 타임아웃이면 해당 에러로 승격 (facade 일관 신호,
        // 둘 다 비매칭 — I-3/TT-I3). reason 은 linkAbort 가 effectiveAc 로 보존.
        // sideEffectExecuted 시 throw 대신 fallback 텍스트는 함수 바깥 catch (§4.4)에서.
        // 완료 이벤트까지 받은 요청이 그 뒤 끊김·보고 실패로 던져졌다 — 반환이 없어 아래 iteration 확정에 못 닿으므로 여기서 한 번 센다
        //  (재전송·이어 쓰기·실패 rethrow 어느 쪽이든). 재시도 판정·오류 객체는 그대로다.
        if (iterReceived.completed === true) reportGauge();
        if (iterReceived.usage !== undefined) {
          recordRequestUsage(iterReceived.usage);
          iterReceived.usage = undefined;
        }
        const reason = effectiveAc.signal.reason;
        if (e instanceof CodexContextLimitError) {
          if (!effectiveAc.signal.aborted && rescueContextLimit()) continue;
          throw e;
        }
        pressureAnchor = undefined;
        replySnapshot = undefined;
        replyCanAnchor = false;
        // Rescue blocks whole-turn replay, not a bounded retry of this step.
        // No partial response or provider execution may be replayed. Keeping the
        // existing ladders below also keeps their attempt/time budgets unchanged.
        if (contextRescueSucceeded &&
            (attemptText !== "" || attemptToolDeltaOut || hasProviderTools())) {
          if (effectiveAc.signal.aborted && (reason instanceof IdleTimeoutError || reason instanceof TurnTimeoutError)) throw reason;
          throw e;
        }
        // ★백엔드 보고 실패 — HTTP 5xx 와 같은 부류라 **같은 body 로 재전송**한다.
        //  종전엔 이 실패가 "모델 빈 응답" 경로로 흘러 nudge 3회(17.8초)를 태우고 턴이
        //  죽었다(실측: 사용자가 하던 작업이 중간에 멈춤). 이전 로컬 도구 결과는 inputArray 에
        //  있어 다시 dispatch하지 않는다. 단 같은 body라도 provider 실행/응답 방출까지
        //  안전하다는 뜻은 아니다 — 복구 후 재시도는 위의 별도 안전 경계를 통과해야 한다.
        //  전송 재시도와 같은 cap·같은 백오프를 쓴다(무한루프 0).
        if (e instanceof CodexBackendFailureError) {
          // ★재전송은 **조건 없이 사다리 끝까지** (2026-08-13, 사용자: "모델 돌리는 거 빼는
          //  게 낫겠어"). 8/12 에 과부하 시 1회로 줄였던 건 "어차피 다음 모델로 회전하니까"
          //  가 근거였는데, 그 회전을 뺐으므로 근거가 사라졌다. 옮겨 갈 데가 없으면 기다리는
          //  것이 유일한 대책이다 — 여기서 빨리 포기하면 일시적 과부하가 턴 실패가 된다.
          if (
            e.retryable &&
            // 게이트웨이 외부 도구 조각이 이미 밖으로 나갔으면 재전송하지 않는다 — 반쪽 호출 뒤에 새 호출이 이어진다(끊김 복구와 같은 규칙, 재검토)
            !attemptToolDeltaOut &&
            backendFailAttempt < CODEX_BACKEND_FAIL_BACKOFF_MS.length &&
            input.abortSignal?.aborted !== true &&
            !effectiveAc.signal.aborted
          ) {
            const wait = CODEX_BACKEND_FAIL_BACKOFF_MS[backendFailAttempt] ?? 8000;
            backendFailAttempt += 1;
            console.warn(
              `[codex-backend-retry] ${model} ${backendFailAttempt}/${CODEX_BACKEND_FAIL_BACKOFF_MS.length} ` +
                `${wait}ms 뒤 같은 요청 재전송 — ${e.why} thread=${input.threadKey}`,
            );
            await sleep(wait, effectiveAc.signal); // /stop·턴 타임아웃이면 즉시 깬다.
            if (effectiveAc.signal.aborted) throw effectiveAc.signal.reason ?? e;
            continue; // 같은 body 로 재전송.
          }
          // 재시도 소진 → **그냥 throw**. 부작용 유무 판단은 함수 바깥 catch(§4.4)가
          // 이미 한다 — sideEffectExecuted 면 throw 대신 정직한 fallback 텍스트를 내고,
          // 아니면 풀 폴백으로 안전 재실행. 여기서 중복 구현하지 않는다.
          // (안쪽에서 break 하면 `for(;;)` 스톨 루프만 빠져나가 sseResult 미할당 지점으로
          //  떨어진다 — tsc 가 잡았다.)
          throw e;
        }
        // ★서버가 응답 도중 연결을 끊었다 — 같은 요청을 다시 보내거나, 글을 쓰던 중이면 **이어 쓰게** 한다 (2026-10-10).
        //  안전 근거: 이 응답의 도구 호출은 스트림을 다 받은 **뒤에** 실행되므로(아래) 끊긴 응답의 도구는 아직 아무것도 안 했다 —
        //  버리고 다시 물어도 부작용이 두 번 일어나지 않는다. 앞 단계 도구 결과는 이미 입력에 있다.
        //  글이 이미 흘렀으면 같은 요청을 다시 보내면 화면에 두 번 찍힌다 → 흘린 글을 비서 자신의 말로 입력에 붙이고 «잘린 지점부터
        //  이어 쓰라» 를 더해 보낸다(사용자가 손으로 하던 «이어서 진행해줘» 를 한 번 대신 해 준다). 화면의 글은 그대로 두고 뒤에 이어진다.
        //  우리 쪽 중단(유휴·턴 시한·/stop)은 여기 오지 않는다(signal 로 거른다 — 그건 아래 분기들의 몫이다).
        if (
          isCodexStreamCut(e) &&
          // 헤더를 받은 **뒤에** 끊긴 것만 — 연결 단계 실패는 위 전송 재시도의 몫이고, 거기서 소진된 걸 여기서 받으면 앞 시도에서
          //  남은 글을 «방금 잘린 글» 로 다시 붙였다(재검토 F1: 최종 답 «앞글 앞글 뒷글»).
          headersAt > 0 &&
          !attemptToolDeltaOut &&
          !effectiveAc.signal.aborted &&
          input.abortSignal?.aborted !== true &&
          cutAttempt < CODEX_CUT_BACKOFF_MS.length
        ) {
          const wait = CODEX_CUT_BACKOFF_MS[cutAttempt] ?? 3_000;
          cutAttempt += 1;
          const partial = attemptText;
          if (partial !== "") {
            carriedText += partial;
            carriedAnswer += attemptAnswer;
            if (attemptSawCommentary) carriedSawCommentary = true;
            if (cutInsertStart < 0) cutInsertStart = inputArray.length;
            inputArray.push(
              { type: "message", role: "assistant", content: [{ type: "output_text", text: partial }] },
              { type: "message", role: "user", content: [{ type: "input_text", text: CODEX_CUT_CONTINUE_NUDGE }] },
            );
            body.input = requestInput();
            bodyJson = JSON.stringify(body);
            measureRequest(); // 마지막 전송 본문 기준으로 — 첫 호출 프리픽스 비교 상태는 건드리지 않는다(목적이 다르다).
          }
          console.warn(
            `[codex-cut] 서버가 응답 도중 연결을 끊음(${causeCodes(e).join("←") || "code 없음"}) — ${partial === "" ? "같은 요청 재전송" : `흘린 글 ${partial.length}자 뒤부터 이어 쓰기`} ` +
              `${cutAttempt}/${CODEX_CUT_BACKOFF_MS.length} (${wait}ms 뒤) iteration=${iteration} model=${model} thread=${input.threadKey}`,
          );
          await sleep(wait, input.abortSignal);
          const turnSignal: AbortSignal | undefined = input.abortSignal;
          if (turnSignal?.aborted === true) throw turnSignal.reason ?? e;
          continue;
        }
        // 마지막 소진/취소와 겹친 중단도 기록. 모델은 요청값이지 서버가 제공한 모델 관측이 아니다.
        if (reason instanceof IdleTimeoutError) {
          console.warn(`[codex-stall-items] ${JSON.stringify({
            threadKey: input.threadKey, iteration, requestOrdinal: attemptedRequests,
            requestedModel: model, items: iterItems.snapshot(),
          })}`);
        }
        // 무진전(IdleTimeoutError = no-progress 타이머)이고 매니저/턴 예산이 아직 살아있고
        // 재시도 여유가 있으면 → turn 을 죽이지 말고 *같은 body(같은 대화 컨텍스트)로* 스텝
        // 재개(모델 폴백 아님). 계측을 로그·이벤트로 남겨 dead(chunks=0) vs spinning(chunks>0,
        // in_progress 만 흐름)을 드러낸다.
        if (
          reason instanceof IdleTimeoutError &&
          // 게이트웨이 외부 도구 조각이 이미 밖으로 나갔으면 재개하지 않는다 — 반쪽 호출 뒤에 새 호출이 이어진다(끊김·백엔드 실패와 같은 규칙). 무진전 오류로 그대로 올린다.
          !attemptToolDeltaOut &&
          stallAttempt < CODEX_STALL_MAX_RETRIES &&
          input.abortSignal?.aborted !== true
        ) {
          stallAttempt += 1;
          const now = Date.now();
          const iterSec = Math.round((now - iterStart) / 1000);
          const lastChunkAgoSec =
            iterLastChunkAt > 0
              ? Math.round((now - iterLastChunkAt) / 1000)
              : -1;
          // turnWallExceeded 면 trickle(느리게 흐르다 wall-clock 캡 초과) — dead/spinning
          // (progressTimer 발화)과 구분해 관측 정확성 확보. resume 동작은 세 경우 모두 동일.
          const kind = turnWallExceeded
            ? "trickle"
            : iterChunks > 0
              ? "무진전(spinning)"
              : "무응답(dead)";
          const eventKind = turnWallExceeded
            ? "trickle"
            : iterChunks > 0
              ? "spinning"
              : "dead";
          // ★이 시도에 무엇이 왔나 — 종류·개수만(본문·인자·추론 내용은 싣지 않는다). 정체와 긴 추론을 가르는 재료.
          const events = Object.fromEntries([...iterEvents.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8));
          const eventsText = Object.entries(events).map(([k, v]) => `${k.replace(/^response\./, "")}×${v}`).join(",") || "없음";
          const sinceProgressMs = lastProgressAt > 0 ? now - lastProgressAt : now - iterStart;
          const progressText = lastProgressKind === undefined ? "진전=이 시도엔 없음" : `마지막진전=${lastProgressKind} ${Math.round(sinceProgressMs / 1000)}s 전`;
          console.warn(
            turnWallExceeded
              ? `codex 턴 wall-clock 상한 초과(trickle, ${
                  now - iterStart
                }ms; chunks=${iterChunks}, ${progressText}, 이벤트=[${eventsText}], iteration=${iteration}, thread=${input.threadKey}) — 같은 컨텍스트로 스텝 재개 ${stallAttempt}/${CODEX_STALL_MAX_RETRIES}`
              : `codex ${kind} (chunks=${iterChunks}, iter=${iterSec}s, 마지막청크 ${
                  lastChunkAgoSec < 0 ? "없음" : `${lastChunkAgoSec}s 전`
                }, ${progressText}, 이벤트=[${eventsText}], iteration=${iteration}, thread=${input.threadKey}) — 같은 컨텍스트로 스텝 재개 ${stallAttempt}/${CODEX_STALL_MAX_RETRIES}`,
          );
          // progressTimer.done()·deltaStream.flush() 는 아래 finally 가 continue 시에도 수행.
          // ★signal 은 `input.abortSignal`(턴 예산)이다. `effectiveAc.signal` 을 주면
          //  **항상 0ms** 가 된다 — 이 분기는 `reason instanceof IdleTimeoutError` 일 때만
          //  들어오는데, signal 이 reason 을 가지려면 이미 aborted 여야 하기 때문이다.
          //  그래서 문서화된 knob(`CODEX_STALL_BACKOFF_MS`, ADR 2026-07-02)이 말없이
          //  no-op 이 됐었다 — 과부하 경로의 유일한 회복 유예가 사라진 채로.
          await sleep(CODEX_STALL_BACKOFF_MS, input.abortSignal);
          // 대기 중 /stop·턴 타임아웃이 왔으면 재개하지 않는다. (지역 변수로 읽는 이유:
          //  위쪽 게이트가 이 값을 좁혀놔서 tsc 가 await 뒤 재확인을 죽은 코드로 본다 —
          //  narrowing 은 await 를 건너 유효하지 않은데 컴파일러는 그걸 모른다.)
          const turnSignal: AbortSignal | undefined = input.abortSignal;
          // ★abort 사유를 **그대로** 올린다(2026-07-31 검토, 재현됨). 아래 catch 의 취소
          //  판정은 이름 목록이 아니라 **동일성**(`e === input.abortSignal.reason`)이라,
          //  여기서 `reason`(이 분기의 진입 조건상 항상 IdleTimeoutError)을 던지면 그
          //  판정을 **원리적으로 통과할 수 없다** → `sideEffectExecuted` 가 취소를 삼켜
          //  `/stop` 후 답장이 한 통 더 가고 취소된 턴이 성공으로 적재된다.
          //  `?? reason` 은 안전망일 뿐이다(aborted 면 spec 상 reason 이 항상 있다).
          if (turnSignal?.aborted === true) {
            // 재개 전이라 «재시도» 가 아니다 — 누적에도 안 센다(발행 전). 이름표는 사유대로(턴 시한 ≠ 사용자 취소, 적대 검토 F3).
            stallOutcomeLogged = true;
            console.warn(`[codex-stall] 재시도 결과=${turnSignal.reason instanceof TurnTimeoutError ? "턴 시한" : "취소"} — 이 요청 재시도 ${stallAttempt}/${CODEX_STALL_MAX_RETRIES} 직전, iteration=${iteration}, thread=${input.threadKey}`);
            throw turnSignal.reason ?? reason;
          }
          // ★알림 이벤트는 **실제로 재시도를 시작할 때** 낸다(2026-10-05) — 대기 중 취소된 건 재개가 아니다(작업 누적에 안 센다).
          //  `stallId` 로 소비자가 중복을 거른다(같은 사건을 두 번 세지 않게).
          stallRetryAt = Date.now();
          try {
            bus.publish({
              type: "llm.stream_stall",
              ts: stallRetryAt,
              payload: {
                channel: input.channel,
                threadKey: input.threadKey,
                adapter: "codex",
                model,
                iteration,
                kind: eventKind,
                trickle: turnWallExceeded,
                chunks: iterChunks,
                iterMs: now - iterStart,
                lastChunkAgoMs:
                  iterLastChunkAt > 0 ? now - iterLastChunkAt : -1,
                attempt: stallAttempt,
                maxRetries: CODEX_STALL_MAX_RETRIES,
                stallId: randomUUID(),
                noProgressMs: CODEX_NO_PROGRESS_MS,
                sinceProgressMs,
                ...(lastProgressKind !== undefined ? { lastProgressKind } : {}),
                events,
              },
            });
          } catch {
            /* 관측 발행 실패는 재개를 막지 않는다. */
          }
          continue; // 같은 body 로 iteration 재시도.
        }
        if (
          effectiveAc.signal.aborted &&
          (reason instanceof IdleTimeoutError ||
            reason instanceof TurnTimeoutError)
        ) {
          if (reason instanceof IdleTimeoutError && stallAttempt >= CODEX_STALL_MAX_RETRIES) {
            stallOutcomeLogged = true;
            console.warn(`[codex-stall] 재시도 결과=소진 — 이 요청 재시도 ${stallAttempt}/${CODEX_STALL_MAX_RETRIES} 모두 무진전, 재개 후 ${Math.round((Date.now() - stallRetryAt) / 1000)}s, iteration=${iteration}, thread=${input.threadKey}`);
          }
          throw reason;
        }
        throw e;
      } finally {
        // 타이머 누수 0 (I-6) + 도구 실행 구간 진입 전 해제 (I-4 — LLM 스트림만 대상).
        progressTimer.done();
        // trickle 가드 타이머도 매 iteration 정리(재시도 루프라 매번 새로 무장·정리 → 누수 0).
        clearTimeout(turnWallTimer);
        // 이 iteration SSE 잔여 델타 flush(도구 실행/다음 iteration 전 발행) + 타이머 정리.
        // best-effort — 실패해도 out 전체본이 권위 교체. seq 는 다음 iteration 으로 단조 유지.
        deltaStream.flush();
        traceFlush("iter"); // 매니저 서술 트레이스도 iteration 경계마다 flush(길게 끄는 턴도 로그).
      }
      }
      } catch (err) {
        // 끊김 복구가 끝내 실패했다 — 결과를 남기고(감지 줄만 있으면 끝을 모른다), 이어 쓰기로 붙인 부분 글은 떼어 낸다
        //  (실패 안내가 그 글을 따로 싣는다 — 남겨 두면 다음 턴 이력에 같은 글이 두 번 실린다, 재검토 F2·F4).
        if (cutAttempt > 0) {
          console.warn(`[codex-cut] 결과=실패(${err instanceof Error ? err.name : String(err)}) — 복구 ${cutAttempt}/${CODEX_CUT_BACKOFF_MS.length}, iteration=${iteration}, thread=${input.threadKey}`);
        }
        if (cutInsertStart >= 0) inputArray.splice(cutInsertStart);
        // ★재시도한 요청이 **어떤 경로로든** 예외로 끝나면 결과를 남긴다(2026-10-05 적대 검토 F2) — 재시도 중 취소·턴 시한·네트워크·
        //  백엔드 실패 소진이 종전엔 «감지» 줄만 남기고 끝을 안 알렸다. 경로마다 로그를 다는 대신 루프를 한 번 감싼다(빠뜨릴 자리가 없다).
        if (stallRetryAt > 0 && !stallOutcomeLogged) {
          const why = input.abortSignal?.aborted === true
            ? input.abortSignal.reason instanceof TurnTimeoutError ? "턴 시한" : "취소"
            : err instanceof Error ? err.name : String(err);
          console.warn(`[codex-stall] 재시도 결과=실패(${why}) — 이 요청 재시도 ${stallAttempt}/${CODEX_STALL_MAX_RETRIES}, 재개 후 ${Math.round((Date.now() - stallRetryAt) / 1000)}s, iteration=${iteration}, thread=${input.threadKey}`);
        }
        throw err;
      }
      if (stallRetryAt > 0) {
        console.log(`[codex-stall] 재시도 결과=완료 — 이 요청 재시도 ${stallAttempt}/${CODEX_STALL_MAX_RETRIES}, 재개 후 ${Math.round((Date.now() - stallRetryAt) / 1000)}s, iteration=${iteration}, thread=${input.threadKey}`);
      }
      if (cutAttempt > 0) {
        console.log(`[codex-cut] 결과=복구 — ${carriedText === "" ? "재전송" : `이어 쓰기(앞 ${carriedText.length}자)`} ${cutAttempt}회, iteration=${iteration}, thread=${input.threadKey}`);
      }
      // ★`text` 는 사용자에게 가는 이번 요청의 글 전체다 — 끊김 뒤 이어 쓰기로 복구했으면 앞에 흘린 글 + 이어 쓴 글.
      //  이력(inputArray)에는 이어 쓴 글만 넣는다(`continuationText`) — 흘린 글과 이어 쓰라는 지시는 재전송 때 이미 들어갔다.
      const { text: continuationText, responseId, toolCalls, usage } = sseResult;
      const text = carriedText + continuationText;
      {
        const endAt = Date.now();
        lastSpans = requestSpans(
          turnSpans.length + 1,
          {
            readyAt,
            ...(firstSendAt !== undefined ? { firstSendAt, sendAt, headersAt } : {}),
            ...(firstEventAt !== undefined ? { firstEventAt } : {}),
            ...(firstOutputAt !== undefined ? { firstOutputAt } : {}),
            endAt,
          },
          prevResponseEndAt,
        );
        turnSpans.push(lastSpans);
        prevResponseEndAt = endAt;
        requestOpen = false;
      }
      if (usage !== undefined) {
        finalUsage = usage;
        // 이 대화의 글자당 토큰 — 이력 상한(`historyCapChars`)이 창에 맞게 잡히는 재료. 보낸 요청 전체와 그 입력 토큰(같은 호출)의 비.
        //  ★그림·PDF 가 실린 요청은 재지 않는다 — base64 는 글자가 많고 토큰은 거의 안 들어 비율이 부푼다(적대 검토 실측: 300KB 그림 하나로
        //   5.25 → 다음 요청 상한 포화 → 창 초과). 직전 값을 그대로 둔다(없으면 보수값).
        if (lastReqBytes.mediaChars === 0) recordTokenDensity(input.threadKey, lastReqBytes.total, usage.inputTokens);
        recordRequestUsage(usage);
        // ★캐시 붕괴 계수 (2026-08-13) — 턴 합계(84%)만 보면 "왜 낮은지" 를 못 가른다.
        //  실측 곡선(XL 15 iteration): 96·14·94·92·13·81·89·82·10·79·10·9·98·94·62%.
        //  낮은 회차의 `cached` 는 **매번 정확히 3,456** 이었다 — 맨 앞 최소 조각만 걸린 것.
        //  같은 턴의 `instructions`(24,800자)·`tools`(21,689자)는 **바이트 동일**했으므로
        //  고정 영역이 같다는 관측만으로 원인을 백엔드로 단정하지 않는다.
        //  input 내부 수정·요청 순서·캐시 가용성은 별도 관측이 필요하다.
        //  ★관측이 스스로 낭비가 되면 안 되므로(SYSTEM.md §1) iteration 마다 찍지 않고
        //   **턴당 한 줄**로 센다. 원시 곡선이 필요하면 CODEX_CACHE_CURVE=1.
        //  (판정·집계는 위 addUsage — cache-collapse.ts. 여기선 곡선만 찍는다.)
        if (process.env.CODEX_CACHE_CURVE === "1") {
          console.log(
            `[cache-curve] ${input.threadKey} ${model} i${usageTotals.iterations} ` +
              `in=${usage.inputTokens.toLocaleString()} cached=${(usage.cachedTokens ?? 0).toLocaleString()} ` +
              `적중=${Math.round(hitPct(usage))}% req=${lastReqBytes.total.toLocaleString()}자` +
              `(i${lastReqBytes.instructions.toLocaleString()}/n${lastReqBytes.input.toLocaleString()}/t${lastReqBytes.tools.toLocaleString()}) ` +
              `${lastToolsNote} ${lastInstrNote} ${lastFingerprintNote} ` +
              // 요청별 벽시계 분해 — `attribution=` 이 줄 끝이라는 계약을 지키려고 앞에 둔다.
              `${lastSpans !== undefined ? `${formatRequestSpans(lastSpans)} ` : ""}` +
              // 출력 구간이 길 때 «길게 썼나 · 중간에 다시 생각했나» 를 가르는 재료.
              `out=${usage.outputTokens.toLocaleString()}(추론 ${(usage.reasoningTokens ?? 0).toLocaleString()}) ` +
              // ★진단 전용 — 요청 body 엔 안 들어간다.
              `run=${run} origin=${origin} attachmentCallback=${String(attachmentCallback)} ` +
              `sendFileTool=${String(lastSendFileTool)}` +
              ` inputComposition=${JSON.stringify(lastInputComposition)}` +
              ` attribution=${sseResult.cacheAttribution === undefined ? "unavailable" : JSON.stringify(sseResult.cacheAttribution)}`,
          );
        }
      }
      // 이 iteration 이 흘린 텍스트를 kind:"text" 로 닫는다 — "iteration 확정 완료"
      // 시점(재시도 루프 아님, 여기 도달 = SSE 완전 소비·결과 확정)에서, 이번 iteration
      // 의 toolCalls 보다 앞선 seq 를 받게 도구 발행 루프 진입 전에 닫는다.
      closeTextSegment();
      // 정상 완료 출력은 추론·메시지 phase·도구 호출 순서까지 보존한다.
      // 암호문은 이 실행의 inputArray에만 두며 공용 이력/로그에는 쓰지 않는다.
      const replayOutput = compatibleReplayOutput(sseResult);
      const replayStart = inputArray.length;
      if (replayOutput !== undefined && toolCalls.length === 0) inputArray.push(...replayOutput);
      // 호출은 아래 실제 실행 진입에서만 넣는다. 한도 마무리/외부 반환은 도구를
      // 실행하지 않으므로 여기서 호출을 넣으면 결과 없는 function_call이 남는다.
      else if (continuationText !== "") {
        inputArray.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: continuationText }],
        });
      }
      // 최종 텍스트 = **마지막 non-empty**(2026-07-26). 종전엔 전 iteration 을 `\n\n` 로 누적
      //  했는데(2026-05-24 empty-response fix), 그건 위 재주입 부재로 서두가 반복되던 시절의
      //  증상 완화였고 지금은 중복 노출의 주범이다. claude(resultText=최종 result 1건)·
      //  openai(finalOutput 1건)와 semantics 를 맞춘다 = #2 parity. 원래 막으려던 회귀(빈
      //  iteration 이 앞 텍스트를 지움)는 `text !== ""` 가드가 그대로 막는다 —
      //  빈 응답이면 덮어쓰지 않고 마지막 실질 텍스트를 유지. 완전 무텍스트 턴은 아래 폴백 관할.
      // 이번 반복에 **사용자에게 보일 글**이 있었나 — 제안 태그·인용 표식뿐인 글은 보고가 아니다(2026-11-17, REPORT §6-3).
      let shownThisIteration = false;
      /** 이번 반복의 글이 최종 답의 어느 몫이 됐나 — 도구 실행 때 메시지 항목이 정상 완료 출력으로 교체되면 그 항목으로 다시 잡는다. */
      let answerSlot: "final" | "tag" | null = null;
      if (text !== "") {
        // ★중간 해설(phase:"commentary")은 최종 답에 넣지 않는다 — 최종 답 글이 있을 때만(해설뿐인 응답은 지금처럼 그 글).
        //  한 응답에 최종 답과 해설이 같이 오면 둘이 이어 붙어 사용자 답에 작성용 메모가 섞였다(외부 설치본 10-17 텔레그램).
        //  ★끊김 뒤 이어 쓴 요청이면 앞에 흘린 글에도 해설이 있을 수 있다 — 이어받은 글도 해설을 뺀 것(`carriedAnswer`)으로 잇는다.
        const answer = sseResult.answerText;
        const answerPart = carriedAnswer + (answer ?? continuationText);
        const candidate = (answer !== undefined || carriedSawCommentary) && answerPart.trim() !== "" ? answerPart : text;
        const iterItems = inputArray.slice(replayStart).filter((it) => it.type === "message" && it.role === "assistant");
        if (hasVisibleReply(candidate)) {
          shownThisIteration = true;
          answerSlot = "final";
          finalText = candidate;
          finalTextItems = iterItems;
          trailingTag = "";
          trailingTagItems = [];
          toolCallsSinceText = 0; // 보고가 나왔다 — 이후 도구부터 다시 센다.
          toolNamesSinceText = [];
        } else {
          // ★태그만 낸 반복은 보고가 아니다 — 앞 보일 글(`finalText`)과 그 뒤 도구 카운터를 그대로 둔다(B1). 원문은 반환 때 붙인다.
          answerSlot = "tag";
          trailingTag = candidate;
          trailingTagItems = iterItems;
        }
      }
      if (responseId !== undefined) finalResponseId = responseId;

      // externalTools 패스스루 실행 가로채기 (ADR 2026-07-25 §Decision-5, 스파이크 §1.2) —
      // 이 iteration 의 toolCalls 중 externalTools 이름과 일치하는 것들은 toolBridgeMap 에
      // 없어 원래 "unknown tool" throw 로 갔을 자리다. 그 앞에서 가로채 tiguclaw 가 실행하지
      // 않고(bridge.callTool 미호출) 수집만 한 뒤 루프를 그대로 종료한다 —
      // toolCalls.length===0 자연종료 분기와 나란한 별도 조기종료 경로. 위에서 이미 이번
      // iteration 의 텍스트(도구 호출 *전* assistant 텍스트, 있으면)를 finalText 에 누적했다 —
      // 스파이크 §4 계약("text 는 도구 호출 전 텍스트만") 충족. 아래 실행 루프의 function_call
      // push 와 시작 활동은 이 break 로 도달하지 않으므로 스킵(inputArray 는 이 호출 반환 후
      // 폐기 — 다음 라운드 재구성은
      // 게이트웨이/§3 관할, 이 어댑터는 관여 안 함).
      if (externalToolNames.size > 0) {
        const externalMatched = toolCalls.filter((tc) => externalToolNames.has(tc.name));
        if (externalMatched.length > 0) {
          for (const tc of externalMatched) {
            pendingExternalToolCalls.push({
              id: tc.callId || tc.id || randomBytes(8).toString("hex"),
              name: tc.name,
              argumentsJson: tc.partialJson === "" ? "{}" : tc.partialJson,
            });
          }
          // ★이 종료는 로그에 남아야 한다 (2026-08-14). `[codex-turn-end]` 는 **아래
          //  `toolCalls.length === 0` 분기 안에서만** 찍힌다 — 이 break 는 그 앞이라
          //  패스스루로 끝난 턴은 **로그에 한 줄도 안 남았다.** 그 결과 게이트웨이 로그에
          //  보이는 turn-end 는 전부 "도구 0회" 턴뿐이고, 정작 도구를 돌려준 라운드는
          //  통째로 안 보였다 — 클라이언트가 도구 호출 한도에 걸린다는 신고를 우리 로그로는
          //  **원리적으로 확인할 수 없었다**(게이트웨이 사용자는 원격이라 로그가 유일한 면).
          console.log(
            `[codex-ext-tools] 외부 도구 ${externalMatched.length}건 반환(실행 안 함) — ` +
              `thread=${input.threadKey} model=${model} iter=${iteration} ` +
              `호출(${externalMatched.map((tc) => tc.name).join(",")}) ` +
              `선행텍스트=${text.length}자 — 루프는 호출자(게이트웨이 클라이언트) 몫입니다.`,
          );
          break;
        }
      }

      // 2026-06-11 (Fix 2 — 가설 B) — nudge 에 사용자 원 입력 재주입. 큰 컨텍스트
      //  (216k+) 안에서 짧은 입력("어 진행해") 이 묻혀 모델이 "결국 뭘 답해야" 하는지
      //  잃는 케이스 관측. nudge 마다 input.text 다시 보여줘 의도 고정.
      const userTextEcho = `사용자가 이렇게 물었습니다: "${withoutPromptAnswer(input.text).slice(0, 200)}".`;
      const ranListMsg =
        executedToolNames.size > 0
          ? ` 이번 턴에 이미 실행한 도구: ${[...executedToolNames].join(", ")}.`
          : "";

      // persistence 보강 — final-flush turn 의 응답을 받았으면 종료. tools:[] 였으므로
      // 모델은 텍스트만 냈을 것 (위 누적에 반영됨). flush 턴인데도 도구를 시도했더라도
      // 실행하지 않고 방어적 종료 — 무한 루프 0 보장.
      // 2026-06-05 (C+) — flush turn 도 빈 텍스트면 fallback 으로 직행하기 전에 1회 더
      //  강한 nudge 로 재시도. tools:[] 유지(flag true) → 도구 우회 불가. 1회 한정.
      // 자연 종료와 tools=[] 마무리가 같은 관측 계약을 사용한다.
      // 최종 마무리는 아래 자연 종료 분기 전에 빠져나가므로 여기서 함께 정의한다.
      const logTurnEnd = (closing: boolean): void => {
        // 도구 접기 관측(계약 F) — 접기가 켜진 턴만 한 줄.
        const foldNote = toolSearchStats(inputArray.slice(turnStart), toolFolding);
        if (foldNote !== null) console.log(`${foldNote} threadKey=${input.threadKey}`);
        const tail = finalText.replace(/\s+/g, " ").slice(-100);
        console.log(
          `[codex-turn-end] ${input.threadKey} model=${model} iter=${iteration} steered=${steeredTotal} ` +
            // ★요청별 벽시계 분해 (2026-10-02) — «도구 밖 시간» 이 서버 대기·생각·조립·무진전 중 어디인지(`_request-timing.ts`).
            //  줄 **앞쪽**에 둔다 — `/logs` 가 긴 줄을 400자에서 자르는데, 뒤에 두면 비서가 자가진단할 때 안 보인다(적대 검토).
            `${formatTurnTiming(turnSpans, turnBounds())} ` +
            `closing=${closing ? "재요청" : "종료"} ` +
            `text=${text.length} finalText=${finalText.length} ` +
            `toolsSinceText=${toolCallsSinceText}${
              toolNamesSinceText.length > 0 ? `(${toolNamesSinceText.join(",")})` : ""
            } ` +
            `retries=${emptyBreakRetries}/${MAX_EMPTY_BREAK_RETRIES} flush=${finalFlushRequested} ` +
            `sseEnd=${[...sseEndTally.entries()].map(([k, v]) => `${k}×${v}`).join(",") || "없음"} ` +
            // ★이벤트 히스토그램 — 접두 `response.` 는 떼고 짧은 이름으로(줄이 이미 길다).
            //  낯선 이름이 보이면 그게 답이다: `reasoning_summary_text.delta` 가 있으면
            //  **모델은 말하는데 우리가 안 듣는 것**이고, 없으면 정말 안 오는 것이다.
            `sseEv=${[...sseObs.events.entries()]
              .map(([k, v]) => `${k.replace(/^response\./, "")}×${v}`)
              .join(",") || "없음"} ` +
            `도구뒤텍스트=${sseObs.textAfterToolChars}자 ` +
            `req=${lastReqBytes.total.toLocaleString()}(i${lastReqBytes.instructions.toLocaleString()}/n${lastReqBytes.input.toLocaleString()}/t${lastReqBytes.tools.toLocaleString()}) ` +
            `${lastToolsNote}${lastToolsCount > 0 && !lastToolsNote.startsWith(`tools=${lastToolsCount}개`) ? `(현재 ${lastToolsCount}개)` : ""} ${lastInstrNote} ${lastFingerprintNote}${turnCompacted > 0 ? ` ★압축=${turnCompacted}건(입력 한가운데를 고쳐 씀 — 캐시가 여기서 깨진다)` : ""} ` +
            // ★**캐시 수치를 같은 줄에 싣는다** (2026-09-08). 이 줄엔 이미 요청 바이트가
            //  쪼개져 있었는데 `cached` 가 없어서, «프리픽스가 어디서 끊겼나» 를 물으면
            //  로그로는 답이 안 나왔다 — 프로브를 새로 짜서 반나절을 썼다. 세 필드면
            //  다음부터는 **로그만으로** 판정된다([[feedback_logs_must_stand_alone]]).
            //  `last`=마지막 호출 한 번(프리픽스가 걸렸나) · `turn`=iteration 합계(비용).
            //  둘을 절대 섞지 마라([[project_prompt_prefix_cache_position]]).
            `cache=last ${(finalUsage?.cachedTokens ?? 0).toLocaleString()}/${(finalUsage?.inputTokens ?? 0).toLocaleString()}` +
            `(${finalUsage !== undefined && finalUsage.inputTokens > 0 ? Math.round(((finalUsage.cachedTokens ?? 0) / finalUsage.inputTokens) * 100) : 0}%)` +
            ` turn ${usageTotals.cachedTokens.toLocaleString()}/${usageTotals.inputTokens.toLocaleString()}` +
            `(${usageTotals.inputTokens > 0 ? Math.round((usageTotals.cachedTokens / usageTotals.inputTokens) * 100) : 0}%) ` +
            // ★**출처·실행 ID·콜백·실제 도구 유무** (2026-09-21, Codex 설계). 이 줄엔
            //  요청 바이트·도구 노트·캐시가 **이미** 있으므로, 이 네 칸이 붙으면
            //  「출처 ↔ 도구 ↔ 사용량」이 **한 줄에서** 만난다. 진단 전용이고 요청
            //  payload·헤더·`prompt_cache_key` 엔 들어가지 않는다.
            //  ★`lastSendFileTool` 은 **마지막 요청의 실제 `body.tools`** 기준이다 —
            //   위 `tools=` 노트(턴 첫 호출 기준)와 다를 수 있어 이름을 달리했다.
            // 이력 상한과 그 재료(글자당 토큰) — «왜 이 대화는 자주/드물게 접히나» 를 로그만으로 답하게.
            `이력상한=${historyCapUsedFor(input.threadKey)?.toLocaleString() ?? "?"}자(이번 요청 · 지금 글자/토큰 ${tokenDensityOf(input.threadKey)?.toFixed(2) ?? "미측정"}) ` +
            `run=${run} origin=${origin} attachmentCallback=${String(attachmentCallback)} ` +
            `lastSendFileTool=${String(lastSendFileTool)} ` +
            `thread=${input.threadKey} tail: ${tail}`,
        );
      };
      if (finalFlushRequested) {
        logTurnEnd(text === "");
        if (finalText === "" && !shownThisIteration && !postFlushRetryUsed) {
          postFlushRetryUsed = true;
          inputArray.push({
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: `**FINAL CHANCE** — ${userTextEcho} 도구 호출 0 으로 강제된 마지막 슬롯도 빈 텍스트로 끝났습니다.${ranListMsg} 지금 응답 텍스트를 작성하지 않으면 사용자에게 fallback 메시지("요약 텍스트 생성 실패")가 전송됩니다. 도구 사용 없이 *반드시* 1~3 줄로 위 질문에 직접 답하세요 — 빈 응답 절대 금지.`,
              },
            ],
          });
          continue;
        }
        // ★**한도에 걸린 작업은 «멈춘 것» 이 아니라 «잘린 것» 이다** (2026-08-31 사용자).
        //  실측: 매니저 하나가 `iter=149/150` 에서 잘렸는데 도구 구성이
        //  `Read×75,Bash×75,Grep×33,BashOutput×32,Edit×32` — **읽고·찾고·실행하고·고치는**
        //  정상 개발 사이클이었다(공회전이면 한 도구가 압도한다. `Edit×32` 는 진전의 증거다).
        //  이 레포는 같은 판단을 이미 두 번 했다 — **턴 시계도 잡 시계도 kill 에서 점검으로**
        //  뒤집었다(`turn-timeout.ts`·`JOB_CHECKIN_INTERVAL_MS`). iteration 만 kill 로 남아
        //  있었다.
        //
        // ★**비용 걱정은 실측으로 사라졌다** — codex 는 매번 누적 입력을 재전송하지만
        //  프리픽스 캐시 적중률이 **86~89%**다(실측: cached 37,989,888 / input 42,615,205).
        //  그래서 이어가도 실효 입력은 11% 뿐이다.
        // ★**그래서 접두사를 건드리면 안 된다** — 요약으로 갈아끼우면 그 89%가 통째로 깨진다.
        //  이어갈 때도 **뒤에 붙이기만** 한다(마무리 텍스트도 자연히 대화에 남아 압축 역할을
        //  한다).
        //
        // ★**런어웨이 방어는 누적 백스톱이 맡는다**(`CODEX_MAX_TOTAL_ITERATIONS`).
        //  처음엔 *"잡 점검이 활동 기준으로 맡는다"* 고 적었는데 **양끝을 확인하니 거짓**이었다
        //  — 점검은 `toolEvents===0 && textEvents===0 && inFlight.size===0` 인 **조용한** 잡만
        //  죽이고, 도구를 계속 도는 런어웨이는 원리적으로 그 조건에 안 든다.
        //  `WORKER_TIMEOUT_MS` 기본값도 무한이다. 즉 그때는 **아무도 안 막고 있었다.**
        // ★**메인 턴엔 안 붙인다** — 그 방어가 매니저·에이전트에만 있기 때문이다. 사용자가
        //  기다리는 대화가 혼자 무한히 도는 것은 다른 문제다.
        // ★**마무리를 요청할 때 정한 그 결정을 쓴다** (2026-09-01). 종전엔 여기서 다시
        //  `isCheckinGuardedThread` 를 물었고, 백스톱도 여기서 따로 쟀다 — 즉 «뭐라고
        //  시킬까» 와 «이어갈까» 가 **두 번 판단**됐다. 그래서 모델에겐 «최종 요약» 을
        //  시켜놓고 이어 돌리는 상태가 성립했다. 판정은 `willAutoContinue` 한 곳이다.
        if (flushWillContinue) {
          autoContinues += 1;
          // ★**누적 백스톱** (적대 검토 P4). 종전 주석은 *"런어웨이 방어는 잡 점검이 맡는다"*
          //  고 적었는데 **양끝을 확인하니 거짓이었다**: 점검의 종료 조건은
          //  `silent = toolEvents===0 && textEvents===0 && inFlight.size===0` 이라
          //  **도구를 계속 도는 런어웨이는 원리적으로 `silent` 가 아니고**,
          //  `WORKER_TIMEOUT_MS` 기본값은 `POSITIVE_INFINITY` 다. 즉 **아무도 안 막았다.**
          // ★실측 최대 정당 작업은 **149회**였다. 그 10배를 백스톱으로 둔다 — 정당한
          //  대작업은 안 닿고(이 상한이 원래 지키려던 것), 진짜 런어웨이는 멈춘다.
          // 방어적 재확인 — `flushWillContinue` 는 마무리 요청 시점 값이라 한 iteration
          // 이르다. 여기서 넘겼으면 멈춘다(이중 판정이 아니라 **같은 방향의 안전망**이다).
          if (shouldStopContinuing(iteration, CODEX_MAX_TOTAL_ITERATIONS)) {
            console.error(
              `[codex-tool-cap-runaway] 누적 도구 반복 ${String(iteration)}회가 백스톱 ` +
                `${String(CODEX_MAX_TOTAL_ITERATIONS)} 에 닿아 **이어가기를 멈춥니다** — ` +
                `thread=${input.threadKey} model=${model} 이어가기 ${String(autoContinues)}회. ` +
                `정당하게 긴 작업이면 CODEX_MAX_TOTAL_ITERATIONS 를 올리세요.`,
            );
            break;
          }
          console.warn(
            `[codex-tool-cap-continue] 한도 마무리 후 **자동 이어가기** ${String(autoContinues)}회째 — ` +
              `thread=${input.threadKey} model=${model} 누적 iteration=${String(iteration)}/` +
              `백스톱 ${String(CODEX_MAX_TOTAL_ITERATIONS)}.`,
          );
          finalFlushRequested = false;
          postFlushRetryUsed = false;
          // ★**`iteration` 을 0 으로 되돌리지 않는다** (적대 검토 P4). 되돌리면 위쪽의
          //  *iteration 0 전용* 입력 상한 가드가 **다시 켜진다** — 그 가드의 주석이 왜
          //  0 에서만 도는지 적어뒀다: *"도구가 한 번이라도 돌면 부작용이 났을 수 있고,
          //  그때 throw 하면 폴백 모델이 턴을 처음부터 재실행해 **부작용이 중복**된다."*
          //  이어간 뒤엔 도구가 이미 수십~수백 번 돈 상태다. `Edit×32` 짜리 작업이면
          //  파일 편집이 통째로 두 번 난다.
          // ★대신 **창(window)을 옮긴다** — 루프 조건은 `iteration < base + HARD` 로 보고,
          //  누적 iteration 은 계속 는다. 그래서 0 전용 가드는 다시 안 켜지고, 아래
          //  **누적 백스톱**이 진짜 런어웨이를 막는다.
          iterationBase = iteration;
          // ★-1 이 아니라 iteration 이다 (2026-09-01 적대 검토 F5). 방금 «이어서 계속
          //  진행하세요» 를 넣었으니 이 iteration 에서는 이미 nudge 를 준 것이다. -1 로
          //  두면 `(iteration - iterationBase) % 25 === 0` 이 창을 옮긴 직후 즉시 참이라
          //  체크포인트 nudge 가 한 줄 더 붙는다(종전엔 iteration=0 가드가 막았다).
          lastCheckpointIteration = iteration;
          inputArray.push({
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: `방금 중간 정리를 마쳤습니다. 작업이 아직 끝나지 않았으면 **이어서 계속 진행하세요** — 처음부터 다시 하지 말고 남은 것부터. 정말 다 끝났으면 그렇다고만 답하세요.`,
              },
            ],
          });
          continue;
        }
        break;
      }

      // 도구 호출 0 — 모델이 도구 없이 turn 종료.
      if (toolCalls.length === 0) {
        // persistence 보강 (recon §5) — 도구 0 + 텍스트 0 (gpt 계열 조기 종료 성향:
        // reasoning 만 하거나 "이제 끝" 신호로 빈 turn) + 누적 텍스트도 0 + 재요청 여유 →
        // "끝났으면 답을, 아니면 계속" nudge. 텍스트가 조금이라도 있으면(중간 보고)
        // nudge 0 — 정상 종료로 취급(과도 재요청 회피).
        // 판정은 `_turn-completion.ts` 단일 규칙 — 왜 예고문이 정상 종료가 아닌지는 거기 주석.
        const closing = needsClosingReport({
          text: shownThisIteration ? text : "",
          finalText,
          toolCallsSinceText,
          toolNamesSinceText,
        });
        // ★판정 재료를 한 줄로 남긴다 (2026-07-30) — "왜 이 턴이 여기서 끝났나"를 **로그만으로**
        //  재구성할 수 있어야 한다. 종전엔 stream-trace tail 뿐이라, 사용자가 "검증한다더니
        //  가만히 있다"고 신고했을 때 가드가 어느 조건에서 빠져나갔는지 추론밖에 못 했다
        //  (needsClosingReport 첫 줄 `text !== ""` 인지, toolCallsSinceText 0 인지 구분 불가).
        //  tail 은 예고형("~하겠습니다")인지 보고형인지 사람이 판단할 최소 재료.
        logTurnEnd(closing);
        // 보일 글 없이 선택지만 띄우고 끝났다 — 정상 종료(카드가 답이다). 추가 모델 호출도 빈 응답 처리도 없다.
        if (!closing && finalText === "" && onlyTurnEndingTools(toolNamesSinceText)) choiceEnd = true;
        if (closing) {
          if (emptyBreakRetries < MAX_EMPTY_BREAK_RETRIES) {
            emptyBreakRetries += 1;
            // 2026-06-05/06-11 — nudge 에 실행 도구 목록 + 사용자 원 입력 재주입.
            inputArray.push({
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: `당신의 마지막 응답이 비어있습니다 — 사용자에게 *반드시* 텍스트 답변이 필요합니다. ${userTextEcho}${ranListMsg} 작업이 끝났으면 위 질문에 답하는 형식으로 1~3 줄 요약. 아직 작업이 남았으면 도구로 계속 진행하세요. 빈 응답은 금지.`,
                },
              ],
            });
            iteration += 1;
            continue;
          }
          // 2026-06-11 (Fix 1) — emptyBreak cap 도달했는데도 빈 응답 → 그냥 break 하면
          //  finalFlush 우회한 채 fallback 직행. 대신 finalFlush 로 강제 전환 (tools:[]
          //  + reasoning minimal + FINAL-CHANCE 류 nudge). 마지막 안전망까지 거치게.
          //  이미 flush 트리거됐으면 (위 분기에서) 그냥 break.
          if (!finalFlushRequested) {
            finalFlushRequested = true;
            // ★이 경로에서도 **같은 판정으로** 정한다 (2026-09-01). 안 세우면 기본값
            //  false 라 빈-응답 마무리 뒤의 이어가기가 **조용히 사라진다** — 계약을
            //  바꿨으면 그 계약을 세우는 자리를 전수로 본다([[feedback_scope_of_a_fix]]).
            //  이 경로의 넛지는 «빈 응답» 전용이라 문구는 그대로 둔다(«최종» 을 안 시킨다).
            flushWillContinue = canContinue;
            inputArray.push({
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: `당신은 빈 응답을 ${MAX_EMPTY_BREAK_RETRIES} 회 연속으로 냈습니다. 이번엔 도구가 금지됐고 (tools:[]) 이게 *마지막 기회* 입니다. ${userTextEcho}${ranListMsg} 도구 없이 위 질문에 1~3 줄로 직접 답하세요 — 빈 응답 금지.`,
                },
              ],
            });
            continue;
          }
        }
        break;
      }

      // persistence 보강 (contract Q3) — 절대 백스톱(HARD ceiling)-1 도달: 이번 turn 의
      // 도구는 실행하지 않고 "도구 한도 도달, 마무리하라" system note 를 박은 뒤 다음
      // turn 을 tools:[] 로 돌려 마무리 텍스트만 받는다. 도구를 실행하면 백스톱 안에 또
      // 도구 turn 이 끼어 마무리 기회를 잃으므로, 마지막 슬롯은 마무리 전용으로 비운다.
      //
      // ★2026-07-03 재타겟: 이 강제 마무리 트리거를 CODEX_MAX_TOOL_ITERATIONS(옛 25 cap)
      // 에서 CODEX_MAX_TOOL_ITERATIONS_HARD(절대 백스톱, 기본 150)-1 로 옮겼다. 즉 강제
      // "tools:[] 마무리"는 *절대 백스톱에서만* 발동하고 일상에선 도달하지 않는다 — 정당한
      // 긴 작업은 모델의 자연 종료(toolCalls.length===0 → break)로 완주한다. flush
      // 메커니즘(tools:[]·reasoning none·postFlushRetry·nudge)은 그대로, 트리거 지점만 이동.
      //
      // ⚠ iteration 을 *증가시키지 않는다* — flush turn 이 곧 마지막 슬롯이다. HARD-1 에서
      // iteration++ 하면 while(iteration < HARD) 가 즉시 거짓이 되어 flush 요청이 영영
      // 전송 안 됨(빈 finalText 그대로 종료). flush 는 HARD-1 슬롯을 *대체*하므로 다음
      // 루프 진입이 보장돼야 한다. flush turn 응답은 위 `if (finalFlushRequested) break`
      // 가 종료를 보장 → 무한 루프 0.
      if (isWindowEnd(iteration, iterationBase, CODEX_MAX_TOOL_ITERATIONS_HARD)) {
        if (canContinue) {
          // 이 응답의 batch는 종전처럼 미실행 폐기한다. inputArray에는 실제 실행한
          // call/output/reasoning만 남기며, 폐기한 제안의 재제안·실행은 보장하지 않는다.
          // 중간 정리를 위한 tools:[] 모델 왕복 없이 다음 누적 슬롯부터 새 창으로 간다.
          iteration += 1;
          iterationBase = iteration;
          lastCheckpointIteration = iteration;
          autoContinues += 1;
          finalFlushRequested = false;
          postFlushRetryUsed = false;
          inputArray.push({
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "작업이 아직 끝나지 않았으면 **이어서 계속 진행하세요** — 처음부터 다시 하지 말고 남은 것부터. 정말 다 끝났으면 그렇다고만 답하세요." }],
          });
          console.warn(
            `[codex-tool-cap-continue] 중간 정리 없이 **자동 이어가기** ${String(autoContinues)}회째 — ` +
              `thread=${input.threadKey} model=${model} 누적 iteration=${String(iteration)}/백스톱 ${String(CODEX_MAX_TOTAL_ITERATIONS)}.`,
          );
          continue;
        }
        finalFlushRequested = true;
        flushWillContinue = false;
        // ★로그를 남긴다 (2026-08-14). 종전엔 이 백스톱이 **아무 줄도 안 찍고** 발동했다 —
        //  모델은 사용자에게 "도구 호출 한도에 도달했습니다" 라고 말하는데(이 nudge 문구를
        //  그대로 옮겨 적는다) 로그엔 그 사건이 없어서, "자꾸 한도에 걸린다"는 신고를
        //  `[codex-turn-end]` 의 iter 값으로 **역추론**할 수밖에 없었다. 판정 수치를 싣는다:
        //  어느 스레드가 · 몇 회에 · 무슨 도구를 반복하다 걸렸는지(상위 5종).
        const freq = new Map<string, number>();
        for (const n of toolNamesSinceText) freq.set(n, (freq.get(n) ?? 0) + 1);
        const top = [...freq.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([n, c]) => `${n}×${c}`)
          .join(",");
        console.warn(
          `[codex-tool-cap] 도구 반복 상한 도달 — iter=${iterLabel(iteration, iterationBase, CODEX_MAX_TOOL_ITERATIONS_HARD)} ` +
            `thread=${input.threadKey} model=${model} 마지막텍스트이후=${toolCallsSinceText}회` +
            `${top !== "" ? ` 상위(${top})` : ""} — 다음 턴은 tools:[] 로 마무리만 시킵니다. ` +
            capAdvice(
              isCheckinGuardedThread(input.threadKey),
              CODEX_MAX_TOOL_ITERATIONS_HARD,
              CODEX_MAX_TOTAL_ITERATIONS,
            ),
        );
        // 2026-06-11 (Fix 2) — flush nudge 에도 사용자 원 입력 재주입.
        inputArray.push({
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: capFlushPrompt({ willContinue: flushWillContinue, userTextEcho, ranListMsg })
                .text,
            },
          ],
        });
        continue;
      }

      // ★2026-07-03 soft checkpoint nudge — CODEX_MAX_TOOL_ITERATIONS(옛 25 cap = 이제
      // "간격") 의 배수마다(25·50·75…) 가벼운 진행 nudge 1개를 push. 강제 마무리(위 HARD-1
      // flush) 와 달리 tools:[] 로 막지 *않는다* — 도구를 계속 쓸 수 있고 iteration++ 도
      // 하지 않는다(슬롯 대체 아님, 그냥 다음 fetch 컨텍스트에 추가). 문구는 조기 종료를
      // 유발하지 않게 "안 끝났으면 계속"을 주문장으로 두고(과거 cap-1 문구처럼 "마무리하라"를
      // 앞세우지 않음), update_todos 로 진행을 추적하도록 안내. lastCheckpointIteration
      // 가드로 같은 iteration 에서 두 번 push 하지 않는다(무한 중복 방지).
      if (
        isCheckpointDue(
          iteration,
          iterationBase,
          CODEX_MAX_TOOL_ITERATIONS,
          lastCheckpointIteration,
        )
      ) {
        lastCheckpointIteration = iteration;
        // 25·50·75… 마다 한 줄. 상한(150)에 부딪히기 **전에** 커지는 턴이 보여야 한다 —
        // 이 줄이 없으면 진단 재료가 "걸렸다/안 걸렸다" 둘뿐이다. 25회 간격이라 소음 아님.
        console.log(
          `[codex-tool-progress] iter=${iterLabel(iteration, iterationBase, CODEX_MAX_TOOL_ITERATIONS_HARD)} ` +
            `thread=${input.threadKey} model=${model} — 진행 점검 안내(남았으면 계속 · 끝났으면 마무리).`,
        );
        inputArray.push({
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              // ★양쪽을 다 말한다 (2026-10-12). 종전 «중단하지 마세요 · 정말 다 끝났을 때에만» 은 한쪽(조기 종료)만 막아서, 할 일이
              //  «3/3 완료» 인데도 같은 검증·같은 쓰기를 1시간 반 되풀이하던 아침 브리핑 턴을 25회마다 더 밀었다.
              text: `지금까지 도구를 ${iteration}회 사용했습니다. 남은 일이 있으면 이어서 하세요. 이미 끝났으면 같은 확인이나 같은 쓰기를 되풀이하지 말고 지금 결과를 요약해 마무리하세요. 진행 상황은 update_todos 로 추적하세요.`,
            },
          ],
        });
      }

      // 이번 iteration 의 도구는 "마지막 텍스트 이후" 에 속한다(위 카운터 주석 참조).
      toolCallsSinceText += toolCalls.length;
      toolNamesSinceText.push(...toolCalls.map((tc) => tc.name));

      // V5.3 — 도구 호출 lifecycle: 각 function_call 을 input 배열에 그대로 push
      // (OpenClaw L300-311 shape) → callTool 실행 → function_call_output push
      // (L324-342 shape). 도구 에러는 output 에 "Error: <msg>" 박고 loop 계속.
      // Phase D (2026-07-04) — 한 turn 의 도구들을 *병렬* 실행(Claude Code parity: 독립
      // tool_use 동시 실행 → 서브에이전트 팬아웃 등). 동시 callTool 안전은 probe-concurrent-
      // calltool 로 검증(요청↔응답 매칭 정확), MCP 인스턴스는 v0.3.16 팩토리로 turn 격리 →
      // 한 브리지에 동시 요청 안전. 단일 도구 turn 은 Promise.all([1]) = 순차와 동일(회귀 0).
      // 순서: function_call 을 먼저 순서대로 push(의도 보존) → 병렬 실행 → output 을 결과
      // 배열 순서대로 push(call_id 매칭). per-tool 타임아웃·slow·side-effect·에러는 각 콜백 내.
      // 2층 도구 루프 가드(TT-I6, §4.4 #2) — 배치 시작 *직전* 1회 체크(이미 시작된 배치는
      // callTool 에 signal 이 없어 못 끊음 = orphan §4.4 #3, 기존 순차와 동일 한계). abort 시
      // reason(TurnTimeoutError) throw → 다음 배치 미시작.
      if (input.abortSignal?.aborted) throw input.abortSignal.reason;
      // 위에서 임시로 붙인 텍스트 한 항목만 정상 완료 출력으로 교체한다.
      // 중간 체크포인트 메시지는 지우지 않으며, 기존 이력 프리픽스도 그대로다.
      if (replayOutput !== undefined) {
        inputArray.splice(replayStart, continuationText !== "" ? 1 : 0, ...replayOutput);
        // 임시 텍스트 항목이 교체됐다 — 최종 답 몫으로 잡아 둔 항목도 교체된 메시지로 다시 잡는다(도구 항목에서 뺄 대상).
        const msgs = replayOutput.filter((it) => it.type === "message" && it.role === "assistant");
        if (answerSlot === "final") finalTextItems = msgs;
        else if (answerSlot === "tag") trailingTagItems = msgs;
      }
      pressureAnchor = replyCanAnchor && replayOutput !== undefined
        ? committedPressureAnchor(replySnapshot, sseResult, replyReasoningIncluded, requestInput())
        : undefined;
      // function_call item 순서대로 누적 — assistant 가 보낸 호출 의도 보존 (다음 turn 필수).
      for (const tc of replayOutput === undefined ? toolCalls : []) {
        inputArray.push({
          type: "function_call",
          ...(tc.id !== undefined ? { id: tc.id } : {}),
          call_id: tc.callId,
          name: tc.name,
          arguments: tc.partialJson === "" ? "{}" : tc.partialJson,
          ...(tc.namespace !== undefined ? { namespace: tc.namespace } : {}),
        });
      }
      // 실행 진입한 호출만 seq 를 받는다. 경계에서 버린 batch/외부 반환에는 시작 활동이 없다.
      const callIdToSeq = new Map<string, number>();
      const toolOutputs = await Promise.all(
        toolCalls.map(
          // ★`name` 은 **필수다** (2026-09-21 적대 검토 F3) — 선택이면 `name:` 한 줄을 지워도
          //  회귀가 전부 초록이었다(라벨이 «어느 도구인가» 를 잃는다). 타입이 막게 한다.
          async (tc): Promise<{ callId: string; name: string; output: string; media: ResponseMediaItem[]; savedScreens: string[] }> => {
            // 앞선 콜백의 동기 start 구독자가 취소했으면 나머지는 실행 진입하지 않는다.
            if (input.abortSignal?.aborted) throw input.abortSignal.reason;
            toolHandlingStarted = true; // Before activity/hooks, not after callTool succeeds.
            // hook 거절·인자 파싱 실패도 실행 시도다 — 기존 end 와 같은 seq 로 짝짓는다.
            const seq = activitySeq++;
            if (tc.callId) callIdToSeq.set(tc.callId, seq);
            const toolT0 = Date.now(); // 실행시간(#3) — 시작을 알리기 **전에** 잰다(다른 어댑터와 같다). 화면이 «끝 − 실행시간» 으로 제 시작을 가려낸다.
            bus.publish({
              type: "llm.activity",
              ts: Date.now(),
              payload: {
                channel: input.channel,
                threadKey: input.threadKey,
                adapter: "codex",
                model,
                seq,
                kind: "tool",
                label: tc.name || "tool",
                detail: buildActivityDetailFromJson(tc.partialJson),
                ...(() => {
                  const diff = buildActivityDiffFromJson(
                    tc.name || "tool",
                    tc.partialJson,
                    input.cwd,
                  );
                  return diff !== undefined ? { diff } : {};
                })(),
                // file-ops 가 실제로 경로를 푸는 discoveryCwd 를 그대로 쓴다.
                ...(() => {
                  const file = buildActivityFileFromJson(tc.name || "tool", tc.partialJson, discoveryCwd);
                  return file !== undefined ? { file } : {};
                })(),
                ...(() => {
                  const shown = buildActivityInputFromJson(tc.name || "tool", tc.partialJson);
                  return shown !== undefined ? { input: shown } : {};
                })(),
              } satisfies RegionAActivityPayload,
            });
            let output: string;
            let readObservation: import("../types.js").ActivityRead | undefined;
            let readText: string | undefined;
            const toolMedia: ResponseMediaItem[] = [];
            const savedScreens: string[] = [];
            let toolErr = false; // 리치 출력 프리뷰 isError 표기용.
            let blocked = false; // 실행 없이 막힘(PreToolUse 차단·브리지 호출 전 취소) — Post 스킵(계약 §3.1).
            let args: Record<string, unknown> = {}; // try 밖(catch 이후 Post) 에서도 참조.
            try {
              args =
                tc.partialJson === ""
                  ? {}
                  : (JSON.parse(tc.partialJson) as Record<string, unknown>);
              // Phase 1 훅 (2026-07-24) — PreToolUse, callTool 직전. 계약:
              // _workspace/hooks_phase1_architect_contract.md §3.1. 훅 미설정(대부분)이면
              // runPreToolUseHooks 가 {block:false} 를 반환한다(켜진 플러그인 폴더
              // 훑기 ~2.3ms 만 든다 — 2026-11-03 플러그인 훅). block=true 면 실제 도구를 실행하지
              // 않고 formatToolBlock 문자열을 그대로 function_call_output 으로 push(모델이
              // 거부를 인지) — bridge 조회·sideEffectExecuted·callTool·타임아웃/슬로우 타이머
              // 전부 스킵(계약 §3.1: 차단된 도구는 sideEffectExecuted set 하지 말 것 — claude
              // 폴백 판정 정합).
              const pre = await runPreToolUseHooks({
                toolName: tc.name,
                toolInput: args,
                cwd: discoveryCwd,
                channel: input.channel,
                threadKey: input.threadKey,
              });
              if (pre.block) {
                blocked = true;
                output = formatToolBlock(tc.name, pre.blockReason);
                toolErr = true;
              } else {
                // ★실행 기준은 시작 표시가 아니라 **실제 브리지 호출**이다 (2026-12-15, SIWC 단계 A 판정 4 ② —
                //  `docs/decisions/2026-12-15-siwc-minimal-validation/stage-a/REPORT.md`). 시작 표시 뒤·승인 훅을 기다리는
                //  사이에 온 취소(/stop)는 훅이 허용해도 여기서 막는다. 여기서 `bridge.callTool` 까지 await 가 없어 이 검사와
                //  호출 사이에 취소가 끼어들 틈이 없다. 던진 사유는 아래 catch 가 결과·끝 표시로 남기고, 다음 요청 직전 검사가
                //  턴을 취소로 끝낸다(재전송·폴백 없음). 이미 브리지에 들어간 호출은 못 끊는다(위 orphan 한계 그대로).
                if (input.abortSignal?.aborted) {
                  blocked = true;
                  throw input.abortSignal.reason;
                }
                // V5.5 — bridge 라우팅. memory 도구는 memoryBridge, file-ops 도구는 fileOpsBridge.
                // 미등록 tool 명 시 명확 에러 (LLM 환각 호출 방어).
                const bridge = toolBridgeMap.get(tc.name);
                // 펼친 도구 호출은 묶음 이름이 등록 정보의 소속 서버와 같아야 한다 — 검색 결과·기록이 실행 권한을 주지 않는다(계약 B).
                if (bridge === undefined || !namespaceMatches(tc.namespace, bridge.name)) {
                  throw new Error(`unknown tool: ${tc.namespace !== undefined ? `${tc.namespace}.` : ""}${tc.name}`);
                }
                // 부작용 도구가 돌았으면 표시 — 아래 catch 가 이걸 보고 throw 여부를 정한다.
                //  판정 근거는 위 `isSideEffectTool` 주석 참조(열거 아님).
                if (isSideEffectTool(tc.name)) sideEffectExecuted = true;
                // ★어댑터 층 per-tool wall-clock **폐기** (2026-07-28, 근본 수정).
                //  왜 있었나: hung 도구가 턴을 영영 얼리는 것을 막으려고 8분 시계를 뒀다.
                //  왜 틀렸나: 경계가 **역전**돼 있었다 —
                //    도구 자체(Bash 120~600s) < MCP 브리지(11분) 가 되도록 설계해 놓고
                //    (`_mcp-bridge.ts` 상수 주석: "바깥은 넉넉히 잡아 도구 자체 타임아웃이
                //     먼저 발화하게 한다"), 그보다 **더 바깥인** 어댑터가 8분으로 조였다.
                //    바깥이 안쪽보다 조이면 정상 진행 중인 작업이 "무응답"으로 잘린다.
                //    2026-06-19 위키 11h outage(MCP 60s 가 정상 도구를 자름)와 같은 구조이고,
                //    2026-06-23 에 메인 턴 wall-clock 을 폐기한 결정과도 어긋난다.
                //  실측 피해: 서브에이전트가 멀쩡히 일하는데 부모가 끊고, 모델은 그 에러를
                //    보고 같은 작업을 매니저로 다시 띄웠다 = 중복 실행·작업 충돌(사용자 신고 3회).
                //  이제 경계는 각자 소유한다: 도구 자체 타임아웃 → 잡 상한(WORKER_TIMEOUT_MS, 잡 소유
                //    브리지는 그보다 넉넉한 천장) → MCP callTool 천장 → 사용자 /stop·취소.
                //  재무장·자식 관측 같은 보정 장치도 함께 제거한다(그건 역전을 덮던 땜빵이다).
                // 도구 지연 **경고**는 남긴다 — 끊지 않고 알리기만 하므로 위 폐기와 무관하다.
                // (공통 엔진 tool-watchdog: 임계·문구·llm.tool_slow 발행이 3어댑터 공통.)
                const stopSlowWatch = watchToolStart({
                  channel: input.channel,
                  threadKey: input.threadKey,
                  tool: tc.name,
                });
                // ★**dispatch 직전에 표시한다** (2026-09-14) — 성공 후가 아니다. 도구는
                //  효과를 낸 뒤에 실패할 수 있고, 그때 폴백이 돌면 두 번 실행된다.
                //  ★읽기 전용 판정은 **우리 분류표**만 믿는다(`isReadOnlyTool`). 외부 MCP
                //   도구는 이름이 `read_` 여도 남의 부작용을 우리가 모르므로 안전하지 않다.
                markToolDispatch(
                  input.replay,
                  tc.name,
                  isReplaySafeTool({
                    external: externalMcpToolNames.has(tc.name),
                    readOnlyByName: isReadOnlyTool(tc.name),
                  }),
                );
                const result = await bridge
                  .callTool(tc.name, args)
                  .finally(() => {
                    stopSlowWatch();
                  });
                // 도구 실행 성공 — 이름 누적 (빈응답 nudge·fallback 에 사용). 실패는 카운트 X.
                executedToolNames.add(tc.name);
                // MCP CallToolResult.content 를 텍스트/미디어로 가른다 — **판단은 공유**
                // (`_mcp-content.ts`). 종전엔 이 로직이 여기에만 있어서 agents-SDK 어댑터엔
                // 아예 없었고, 거기선 SDK 가 이미지 블록을 그대로 도구 출력에 실어
                // base64 가 텍스트로 쏟아졌다(원칙 2 — 모든 기능은 LLM 무관).
                // ★이미지 블록을 **비전 채널로** 옮기는 이유는 그대로다 (2026-08-01):
                //  function_call_output 은 문자열 전용이라 이미지를 실을 수 없어, 도구 결과
                //  옆에 input_image 를 나란히 push 해야 모델이 실제로 본다.
                const split = splitMcpToolContent(result);
                if (bridge === fileOpsBridge && tc.name === "Read") {
                  readObservation = readObservationFromContent(result);
                  if (readObservation !== undefined) readText = split.text;
                }
                output = split.text;
                for (const m of split.media) {
                  if (m.savedScreen !== undefined) savedScreens.push(m.savedScreen);
                  toolMedia.push({
                    type: "input_image",
                    image_url: `data:${m.mimeType};base64,${m.data}`,
                  });
                }
                if (output === "") output = emptyToolText(bridge === fileOpsBridge && tc.name === "Read" ? withoutReadObservation(result) : result, toolMedia.length);
              }
            } catch (e) {
              output = `Error: ${e instanceof Error ? e.message : String(e)}`;
              toolErr = true;
            }
            // Phase 1 훅 (2026-07-24) — PostToolUse, callTool 결과 확정 직후. 결함 C
            // 수정(2026-07-24): try 내부 성공 else브랜치에서만 발행하면 callTool
            // throw/타임아웃(catch 진입) 시 Post 가 스킵돼 openai/claude 와 비대칭
            // (계약 §3.1 "에러 케이스 포함"). try/catch 이후 단일 지점에서 !blocked
            // 이면 성공/에러 무관 1회 발행(toolResponse=최종 output, 에러 포함).
            // 차단(blocked)된 도구는 실행 자체가 없었으므로 Post 미발행(claude/openai
            // 와 동일 — PreToolUse deny 는 PostToolUse 를 트리거하지 않음). 관찰 전용
            // (반환 무시), 실패해도 무시 — runPostToolUseHooks 내부 try/catch 로 이미
            // 격리(계약 §1.2). 훅 미설정 시 runHooks 조기반환 → 오버헤드 0.
            if (!blocked) {
              await runPostToolUseHooks({
                toolName: tc.name,
                toolInput: args,
                toolResponse: output,
                cwd: discoveryCwd,
                channel: input.channel,
                threadKey: input.threadKey,
              });
            }
            // 실행시간(#3) — 성공/실패/타임아웃 무관 도구 실행 벽시계를 phase:"end" 로 발행.
            // 같은 seq → 대시보드가 시작 스텝에 실행시간 주석. best-effort(원칙 3).
            const endSeq = tc.callId ? callIdToSeq.get(tc.callId) : undefined;
            if (endSeq !== undefined) {
              const outPreview = buildActivityOutput(tc.name || "tool", readText ?? output, toolErr, readObservation, readObservation !== undefined);
              try {
                bus.publish({
                  type: "llm.activity",
                  ts: Date.now(),
                  payload: {
                    channel: input.channel,
                    threadKey: input.threadKey,
                    adapter: "codex",
                    model,
                    seq: endSeq,
                    kind: "tool",
                    label: tc.name || "tool",
                    phase: "end",
                    durationMs: Date.now() - toolT0,
                    ...(outPreview !== undefined ? { output: outPreview } : {}),
                  } satisfies RegionAActivityPayload,
                });
              } catch {
                /* 관측 발행 실패가 turn 을 무르지 않는다(원칙 3). */
              }
            }
            // ★이름을 같이 넘긴다 — 아래 `appendToolResultsToInput` 이 «어느 도구의 그림인가» 를 적는다.
            return { callId: tc.callId, name: tc.name || "tool", output, media: toolMedia, savedScreens };
          },
        ),
      );

      // ★이 스텝의 도구 결과를 요청에 싣는다 — **압축·cap·미디어 순서가 한 함수 안에**
      //  있다(`appendToolResultsToInput`). 종전엔 이 셋이 여기 인라인이라, 순서를 바꾸는
      //  편집을 회귀가 볼 수 없었다(검사가 루프를 자기가 다시 지어야 했다).
      const oldEligible = oldToolOutputCandidates(inputArray);
      rescueCandidates = oldToolOutputCandidates(inputArray, true);
      pendingAppend = {
        eligible: oldEligible,
        legacyChars: Math.max(0, lastReqBytes.total - lastReqBytes.mediaChars) +
          incomingToolResultChars(toolOutputs),
      };
      turnCompacted += appendToolResultsToInput(inputArray, toolOutputs, {
        deferTextCompaction: true,
        // 그림·PDF base64 는 빼고 잰다 — 상한이 토큰 기준(창×95%×비율)인데 base64 는 글자만 많고 토큰은 거의 안 든다.
        requestChars: lastReqBytes.total - lastReqBytes.mediaChars,
        // 턴 안 상한도 토큰을 안다 — 창 × 95% × 이 대화의 글자당 토큰(설정·실측 상한과 작은 쪽). 이력 상한과 같은 비율을 본다.
        ceilingChars: requestCeilingChars(model, input.threadKey, loadModelInputLimits().get(`codex:${model}`)),
        label: input.threadKey,
      }, toolOutputLedger);


      iteration += 1;
    }
  } catch (e) {
    // ★던지기 전에 이 턴이 꺼낸 끼워넣기를 채널에 되돌린다(2026-10-09 전체 적대 검토 P3 — 규칙은 `_steering-ledger.ts`).
    //  이 catch 의 모든 throw 가 이 함수를 지난다 — 삼키는 갈래(아래)만 안 지난다(그 턴은 답장으로 끝난다).
    const rethrow = (err: unknown): never => {
      const n = steeringLedger.giveBack();
      if (n > 0) console.warn(`[steer] ${input.threadKey} 실패한 턴이 꺼낸 끼워넣기 ${n}건을 채널에 되돌림 — 다음 후보나 새 턴이 받는다`);
      const partial = partialReportOf(err) ?? composeSwallowedFailure(finalText, closeTextSegment() ?? streamedInFlight, "").shown;
      if ((sideEffectExecuted || toolHandlingStarted || nativeStreamAccepted || responseEmitted || executedToolNames.size > 0 || partial !== "") && input.replay !== undefined && !input.replay.unsafe) {
        input.replay.blockedReason ??= "codex failed after execution or partial output";
      }
      if (err instanceof CodexBackendFailureError && failureNoticeOf(err) === undefined) {
        withFailureNotice(err, `${translate("srv.codex.backendFailed", { why: err.userWhy })}\n\n${codexFailureAdvice(err)}`);
      }
      const failure = withPartialReport(err, partial);
      // 이 시도에서 이미 완료된 요청의 보고 사용량 — 시도 자체는 퍼사드·장부에서 계속 «미확인» 이다.
      withReceivedUsage(failure, input, requestLedger(requestUsageEntries));
      throw failure;
    };
    // ★실패·취소로 끝난 턴도 분해를 남긴다 (2026-10-03, 외부 설치본 후속 보고) — 지금까지 끝난 요청 + 끝나지 않은 요청이
    //  어디서 멈췄나(조립 · 헤더 대기 · 첫출력 대기 · 출력 중). 성공 턴만 찍으면 가장 궁금한 턴이 안 보인다.
    try {
      const stuck =
        !requestOpen ? "" : ` 미완=${((Date.now() - readyAt) / 1000).toFixed(1)}s(${
          firstSendAt === undefined ? "조립" : headersAt === 0 ? "헤더 대기" : firstOutputAt === undefined ? "첫출력 대기" : "출력 중"
        })`;
      console.log(`[codex-turn-fail] ${input.threadKey} model=${model} ${formatTurnTiming(turnSpans, turnBounds())}${stuck}`);
    } catch {
      /* 관측 실패가 실패 처리를 막지 않는다 */
    }
    // 유휴 타임아웃 (§4.4) — 부작용 도구 상호작용. LLM 스트림이 idle abort 되어
    // IdleTimeoutError 가 올라온 경우, codex 의 부작용 모델 차이에 따른 native 처리:
    //  - sideEffectExecuted === true: throw 하면 풀 폴백이 턴을 처음부터 재실행 →
    //    memory/todo/schedule 등 부작용 *중복* 위험(기존 빈-응답 분기 L1519 동일 논리).
    //    따라서 throw 대신 정직한 timeout fallback 텍스트 반환(중복 회피, claude 폴백 X
    //    = feedback_no_cross_adapter_fallback 명시 예외). 빈 응답 분기와 동형 안전 처리.
    //  - false: 부작용 없음 → throw 로 풀 폴백 안전 재실행(중복 없음).
    // 이건 어댑터 *내부* 안전 처리(facade 분기 아님) — 동작(타임아웃→안전 종료)은 동일.
    // 2층 턴 타임아웃(§4.4, TT-I6) — IdleTimeoutError 와 달리 *항상 throw*. facade 는
    // TurnTimeoutError 를 isModelRejected 비매칭으로 보아 폴백하지 않고(중복 재실행 0,
    // §6 runPool 단락) 핸들러로 그대로 올려 "⏱️ 중단" 정직 보고를 시킨다. orphan 도구는
    // 이미 실행됐어도 facade 가 턴을 재실행하지 않으므로 중복 위험 없음 — 즉 1층의
    // sideEffectExecuted 중복 방어가 2층엔 불요. 큐 무한 점유 해소가 핵심 목적(TT-I6).
    if (e instanceof TurnTimeoutError) {
      rethrow(e);
    }
    // ★진입 조건은 **부작용 유무**다 — 에러 종류가 아니다 (2026-07-31 전체검토 P0).
    //
    //  두 번 같은 방식으로 틀렸다. 처음엔 `IdleTimeoutError` 만 열거했고, 07-30 에
    //  `CodexBackendFailureError` 를 **손으로 하나 더 추가**했다. 그런데 형제인
    //  **HTTP-status 실패**(`Codex backend 호출 실패: 502`·`response.body 가 null`·
    //  전송 재시도 소진)는 전부 plain `Error` 라 여전히 비껴갔다 — 같은 파일 주석이
    //  스스로 "백엔드 200-스트림 실패는 HTTP 5xx 와 **같은 부류**" 라고 적어놓고도.
    //
    //  실패 시나리오(검토자 확인): 일정 3건 + 메모를 이미 등록한 뒤 iteration 4 의 POST 가
    //  502 → plain Error throw → `isModelRejected` 비매칭이지만 `runPool` 은 취소류만
    //  단락하므로 **다음 spec(claude)이 턴 전체를 재실행** → 일정·메모가 **한 번 더** 등록.
    //  사용자에겐 정상 응답으로 보인다.
    //
    //  → 실패는 원본 그대로 throw하고, 실행 증거는 replay guard로 분리한다.
    //   부분 보고도 오류 문자열에 섞지 않고 별도 메타데이터로 보존한다.
    // ★취소류는 **부작용과 무관하게** 그대로 올린다 (2026-07-31 검토, 재현됨).
    //  바로 위 주석이 "취소류는 이미 단락됐으니 여기 안 온다" 고 단언했는데 **거짓이었다** —
    //  단락되는 건 TurnTimeoutError 하나뿐이고, UserCancelled/WorkerCancelled/WorkerTimeout
    //  은 `throw input.abortSignal.reason` 으로 이 catch 에 **도달한다**.
    //  삼킨 결과: ①`/stop` 후 가짜 에러 답장이 한 통 더 가고 취소된 턴이 **성공으로**
    //  히스토리·턴 기록에 적재 ②**매니저 타임아웃이 "완료" 로 보고**(markFailed 를 건너뛰어
    //  onWorkerComplete 가 markDone) ③서브에이전트 취소가 부모에게 성공으로 보고.
    //  판정은 이름 목록이 아니라 **동일성**이다: 이 에러가 곧 abort 사유면 취소다.
    const abortReason: unknown = input.abortSignal?.reason;
    if (input.abortSignal?.aborted === true && e === abortReason) {
      rethrow(e);
    }
    // ★★**계정 축 실패(사용량 한도·인증 거부)는 삼키지 않는다** (2026-10-09 전체 적대 검토 P4).
    //  아래 삼킴은 «끊긴 연결·과부하» 처럼 **이어서 하면 되는** 실패를 위한 것이다(부분 보고 보존 — 회귀
    //  `partial-report-survives-cut`). 그런데 도구 뒤 429 usage_limit·401 까지 성공 답장으로 바꾸면 facade 의
    //  후처리가 통째로 빠졌다: turn_done 만 나고 **쿨다운 0**, 성공 처리(`clearCooldownOnSuccess`)가 기존
    //  쿨다운까지 지우고, 해제 시각 안내 없이 «이어서 진행해줘» 를 권해 사용자는 **같은 벽**을 또 때렸다.
    //  ★던져도 중복 실행은 없다 — 부작용 도구는 dispatch 직전에 논리 턴 guard(`markToolDispatch`)에 찍혀
    //   facade 가 재실행을 막고(`replayBlocked`), 쿨다운·안내·turn_error 를 **지난 뒤** 단락한다. claude·openai
    //   는 원래 이 길로 간다(이 어댑터만 삼키던 비대칭).
    //  ★판정은 facade 쿨다운과 **같은 분류기**(`isRateLimited`·`isAuthRejected`)다 — 두 벌이면 한쪽만 걸린다.
    //   입력은 백엔드 문장(메시지+cause)뿐이다 — 도구 이름 같은 외부 글자를 섞지 않는다(facade 레드팀 P2 와 같은 이유).
    const failText = ((): string => {
      const m = e instanceof Error ? e.message : String(e);
      const c = e instanceof Error ? (e as { cause?: unknown }).cause : undefined;
      return c === undefined || c === null ? m : `${m} (cause: ${c instanceof Error ? c.message : String(c)})`;
    })();
    const accountLevel = isRateLimited(failText) || isAuthRejected(failText);
    if ((sideEffectExecuted || contextRescueSucceeded) && accountLevel) {
      // 화면에 흘러간 조각은 턴 뷰 세그먼트로 남긴다(안 닫으면 이 어댑터 호출과 함께 버려진다).
      closeTextSegment();
      console.error(
        `[codex-account-failure] ${input.threadKey} 도구 실행 뒤 계정 축 실패 — 삼키지 않고 올린다(쿨다운·안내는 facade) ` +
          `model=${model} iter=${iteration} tools=[${[...executedToolNames].join(",")}] ` +
          `${redactSecrets(failText).slice(0, 200)}`,
      );
      rethrow(e);
    }
    // Successful rescue forbids a whole-turn replay independently of the next
    // failure cause. Do not swallow that failure in the partial-result path.
    if (contextRescueSucceeded) rethrow(e);
    // Only a proven pre-dispatch initial rejection may select another candidate.
    // A successful rescue, hooks, emitted response or accepted native-capable
    // stream is not a zero-effect turn, regardless of successful tool counts.
    if (e instanceof CodexContextLimitError && !toolHandlingStarted &&
        !responseEmitted && !nativeStreamAccepted && canReplay(input.replay)) rethrow(e);
    if (sideEffectExecuted || e instanceof CodexContextLimitError) {
      hostComposedEnd = true;
      const ranList =
        executedToolNames.size > 0
          ? `\n\n${translate("srv.codex.toolsRan", { tools: [...executedToolNames].join(", ") })}`
          : "";
      // ★삼키기 전에 남긴다 (2026-08-08). 이 분기는 에러를 **답장 텍스트로 바꿔** 정상 종료
      //  시킨다(폴백 중복 실행 방지 = 옳은 설계). 그런데 바꾸면서 **아무것도 안 남겨서**,
      //  사용자에겐 실패가 보이는데 운영자 로그는 깨끗했다. 실측(윈도우 2026-08-08):
      //  5분간 도구 8종을 쓴 턴이 `terminated` 로 끊겼는데 그날 로그 61줄 중 관련 0줄 —
      //  "왜 끊겼나" 를 **원격에서 답할 수 없었다**(로그가 1차 진단면이라는 우리 규칙 위반).
      //  3주간 이런 삼킴이 13건이었고 12건은 사유조차 답장 문구를 긁어야 알 수 있었다.
      //  ★판정 수치를 같이 싣는다 — 증상만 적힌 로그는 두 번째로 볼 때 쓸모가 없다.
      // 문구만 에러 종류로 고른다(진입 판정에는 안 쓴다).
      let notice: string;
      if (e instanceof CodexBackendFailureError) {
        // userWhy = raw 원문 제외판. why 를 쓰면 백엔드 JSON 400자가 그대로 답장에 실린다.
        //  안내는 retryable 로 갈린다 — `retryable=false` 의 근거가 "같은 요청은 같은 벽"
        //  이라, 거기에 "잠시 후 다시 시도" 를 권하면 자기모순이다.
        notice = `${translate("srv.codex.backendFailed", { why: e.userWhy })}${ranList}\n\n${codexFailureAdvice(e)}`;
      } else if (e instanceof IdleTimeoutError) {
        notice = `${translate("srv.codex.idleStopped")}${ranList}\n\n${translate("srv.codex.checkOrAskAgain")}`;
      } else {
        // HTTP 실패·전송 실패·그 밖의 일반 에러. 종전엔 이 갈래가 통째로 throw 로 빠져
        // 폴백이 부작용을 중복 실행했다.
        // ★답장에 실리므로 비밀을 가린다 — 백엔드 JSON 원문이 그대로 나가던 자리다(2026-10-09 전체 적대 검토).
        const detail = redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 200);
        // ★«이어서 진행해줘» 를 권하지 않는다(2026-10-28) — 이 자리는 시작한 작업(백그라운드 잡 등)이 아직 도는지 모른다.
        //  근거 없이 재개를 권하면 같은 일을 또 시작하게 된다. 무진전 중단과 같은 안내(결과 확인 → 다시 요청)를 쓴다.
        notice = `${translate("srv.codex.requestFailed", { detail })}${ranList}\n\n${translate("srv.codex.checkOrAskAgain")}`;
      }

      // ★이미 화면에 흘러간 텍스트 **뒤에 붙인다** (2026-08-08).
      //  종전엔 `finalText` 를 **덮어썼다.** 그런데 그때까지 스트리밍된 부분 텍스트는 이미
      //  화면에 있고, 덮어쓴 문구는 저장 경로로만 갔다 — 그래서 사용자는 **잘린 문장**만
      //  보고 끝난 줄 알았다(실측 윈도우 2026-08-08: 도구 8종을 5분 쓰다 끊겼는데 화면엔
      //  "네, M6-a 부터 시작하겠습니다…" 90자만 남았다. 조기 종료와 구분이 안 된다).
      //  ★그래서 delta 로도 밀어 넣는다 — 저장본만 고치면 **화면은 그대로**다. 사용자가
      //   끊긴 걸 알아야 "이어서 해줘" 라고 말할 수 있다.
      // ★`deltaStream.closeSegment()` 를 직접 부르면 **세그먼트를 훔친다** (2026-08-08 실측).
      //  대시보드 턴 뷰는 텍스트를 `llm.activity kind:"text"` **세그먼트**로 그리는데,
      //  원시 함수는 버퍼만 비우고 그 활동을 발행하지 않는다. 그래서 이 경로로 끝난 턴은
      //  **도구 카드만 남고 텍스트가 통째로 사라졌다**(사용자: "도구가 마지막이야, 에러 없어").
      //  레이어가 준 `closeTextSegment()` 를 쓴다 — 뽑기와 발행이 한 몸이다.
      // ★판정은 `composeSwallowedFailure`(순수)로 뽑았다 — 여기 인라인으로 두면 "무엇이
      //  화면에 가고 무엇이 저장되나" 를 **실행으로 물어볼 수가 없어** 회귀가 소스 정규식이
      //  되고, 그래서 이 자리에서 하루에 사용자 대면 결함이 세 번 났다.
      //  `closeTextSegment()` 를 쓰는 이유: 원시 `closeSegment()` 는 버퍼만 비우고 대시보드
      //  턴 뷰가 읽는 `llm.activity kind:"text"` 세그먼트를 **발행하지 않는다**(실측 사고).
      // ★`deltaStream` 이 꺼진 턴(매니저·에이전트)에서는 이게 **유일한 재료**다.
      const streamedSoFar = closeTextSegment() ?? streamedInFlight;
      const view = composeSwallowedFailure(finalText, streamedSoFar, notice);
      // ★**`cause` 를 남긴다** (2026-09-10 사용자: *"왜 끊긴지는 알 수 없는거고?"*).
      //  `TypeError: terminated` 는 undici 의 **껍데기**다 — 진짜 이유(`ECONNRESET` ·
      //  `UND_ERR_BODY_TIMEOUT` · `SocketError` · 우리 스톨 가드)는 전부 `cause` 사슬에
      //  들어 있는데 종전엔 그걸 안 찍었다. 그래서 실사고에서 «끊겼다» 만 알고 **왜인지는
      //  영영 못 가렸다**(외부 설치본, 원격 불가 기계 — 로그가 유일한 창이다).
      //  ★요청 크기와 SSE 종료 집계도 같이 남긴다: 크기 축(대형 입력)과 연결 축을 로그
      //   한 줄로 가르기 위해서다. 둘을 안 가르면 다음에 또 추측한다.
      const causeChain = (err: unknown, depth = 0): string => {
        if (depth > 3 || err === null || typeof err !== "object") return "";
        const c = (err as { cause?: unknown }).cause;
        if (c === undefined) return "";
        const name = c instanceof Error ? `${c.name}: ${c.message.slice(0, 80)}` : String(c).slice(0, 80);
        const rest = causeChain(c, depth + 1);
        return ` ← ${name}${rest}`;
      };
      const codeOf = (err: unknown): string => {
        const v = (err as { code?: unknown } | null)?.code;
        return typeof v === "string" ? ` code=${v}` : "";
      };
      console.error(
        `[codex-swallowed] ${input.threadKey} ${e instanceof Error ? e.name : "unknown"}: ` +
          `${e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200)}` +
          `${codeOf(e)}${causeChain(e)} ` +
          `iter=${iteration} tools=${executedToolNames.size} shown=${view.shown.length}자 ` +
          `req=${lastReqBytes.total.toLocaleString()}(i${lastReqBytes.instructions.toLocaleString()}/n${lastReqBytes.input.toLocaleString()}/t${lastReqBytes.tools.toLocaleString()}) ` +
          `sseEnd=${[...sseEndTally.entries()].map(([k, v]) => `${k}×${v}`).join(",") || "없음"}`,
      );
      // Failure is never a successful RegionASdkOutput. Keep partial evidence and
      // original classification separate; the logical-turn guard blocks replay.
      const failure = withPartialReport(e, view.shown);
      withFailureNotice(failure, notice);
      rethrow(failure);
    } else {
      rethrow(e); // 부작용 없음 → 정직 throw (풀 폴백으로 안전 재실행 / 정직 에러).
    }
  } finally {
    // 생성한 모든 bridge 일괄 close (in-memory transport 누수 0). 개별 try 로 격리 —
    // 한 bridge close 실패가 나머지 정리를 막지 않음. 실패해도 응답 흐름 영향 0.
    for (const bridge of allBridges) {
      try {
        await bridge.close();
      } catch {
        /* noop */
      }
    }
  }

  // externalTools 패스스루 얼리 리턴 (ADR 2026-07-25 §Decision-5) — finalText==="" 폴백/
  // 풀 폴백 throw 로직(아래)보다 *먼저* 처리해야 한다: 패스스루는 부작용이 아예 없으므로
  // (tiguclaw 가 실행 안 함) "부작용 도구 미실행 + 빈 텍스트 = throw" 분기를 타면 안 되고,
  // "요약 텍스트 못 만듦" fallback 문구도 붙이면 안 된다(그건 정상 tool_calls 반환이지 실패가
  // 아니다). sessionId/usage 는 일반 경로와 동일 값을 채워 세션 연속성·토큰 관측을 보존.
  // 반환할 답 원문 — 마지막 보일 글 + 그 뒤의 태그만 답 원문(코어가 제안을 뗀다). 보일 글이 없으면 태그 원문(없으면 "").
  const answerText = finalText === "" ? trailingTag : trailingTag === "" ? finalText : `${finalText}\n\n${trailingTag}`;
  // 최종 답을 이룬 메시지가 앞 반복에 있으면(B1) 그 항목은 비서 행이 가진다 — 도구 항목에서 뺀다(끝 이어 붙임 비교는 그대로).
  const answerItems = trailingTag === "" ? undefined : new Set<ResponseInputItem>([...finalTextItems, ...trailingTagItems]);
  if (pendingExternalToolCalls.length > 0) {
    return {
      text: answerText,
      sessionId:
        finalResponseId !== undefined
          ? `codex-${finalResponseId}`
          : `codex-${randomBytes(16).toString("hex")}`,
      model,
      reasoning: turnReasoning ?? REASONING_NOT_SENT,
      replyToTrigger,
      usage: (logCacheCollapses(), withTurnTotals(finalUsage, turnTotals(), requestUsageEntries, attemptedRequests)),
      timing: summarizeTurnTiming(turnSpans, turnBounds()),
      contextPolicy: policy.contextPolicy(),
      externalToolCalls: pendingExternalToolCalls,
      turnItems: collectTurnItems(inputArray.slice(turnStart), answerText, answerItems),
      sentUserText: promptWithMemory,
    };
  }

  // V5.1' sid 매핑 — `codex-${response.id}` 박음. response.id 부재 시 randomBytes
  // fallback (V3 hex sid 형식). V5.1 의 `resp_` prefix 가드는 input 누적 lookup
  // 시점에서 처리 (buildTurnHistory) — 응답에서 받은 response.id 는 항상 `resp_` 형식.
  // transcripts 엔 최종 답 텍스트 한 줄, 이 턴의 도구 호출·출력·작업 중 지시는 `turnItems` 로 그 행에 묶인다
  // (2026-09-27 턴 간 도구 기억 — 종전엔 여기서 버려져 이전 턴에 읽은 내용이 다음 턴에 없었다).
  // ★대형 입력 의심 단서 (2026-07-26) — 빈 응답의 *원인*을 메시지에 남긴다.
  //
  //  관측(실측, 같은 엔드포인트 16건): 요청 크기로 성공/실패가 **완전히 갈렸다**.
  //    실패 4건 = 1,324,574 / 1,324,357 / 1,324,357 / 825,885자
  //    성공 12건 = 594,960자 이하 (섞인 구간 0)
  //  특히 594,960자(성공)와 825,885자(실패)는 **50초 간격 같은 엔드포인트** = 사실상 대조쌍.
  //  이 백엔드는 컨텍스트 한도를 넘겨도 오류를 주지 않고 **빈 응답**을 돌려주는 것으로 보인다
  //  (usage 도 비어서 온다). 종전 메시지는 "비어있음" 뿐이라 원인 추적이 불가능했다.
  //
  //  ★단정하지 않는다 — 상관은 매우 강하나 통제 실험을 못 했다(실호출 비용). "가능성" 으로
  //   적어 다음 사람이 오진하지 않게 한다.
  const OVERSIZE_SUSPECT_CHARS = 600_000;
  const describeOversizeSuspicion = (chars: number): string =>
    chars >= OVERSIZE_SUSPECT_CHARS
      ? ` (the request is very large at ${chars.toLocaleString("en-US")} chars — this backend has been seen to return an empty response instead of an error when over its context limit; the largest observed success was about 600,000 chars)`
      : "";

  // codex empty-response fix (2026-05-24) Fix 2 — 최종 빈 출력 처리.
  // 기존 `"(빈 응답)"` 플레이스홀더를 텔레그램에 그대로 보내던 성공 반환이 폴백을
  // 가로막았다(runRegionA 풀 폴백은 throw 시에만 작동). 누적(Fix 1) 후에도 finalText 가
  // 비면:
  //  - 부작용 도구 0 (순수 읽기/빈 단일 턴): throw → runRegionA(facade) catch → 다음 풀
  //    모델(anthropic:claude-opus-4-7) 로 턴 전체 안전 재실행. 부작용이 없으니 중복 없음.
  //  - 부작용 도구 1+ 실행됨: throw 시 claude 재실행이 memory/todo/spawn/schedule 등을
  //    중복 실행하므로 throw 금지. 요청은 처리됐으나 모델이 사용자용 요약 텍스트를 0 생성한
  //    상태 → 정직한 비어있지 않은 fallback 텍스트 반환(중복 회피).
  if (finalText === "" && !choiceEnd) {
    // 2026-06-07 — 빈 응답 진단 캡처 (env gate 없이 자동 — 희귀 이벤트, 노이즈 0).
    //  가설 A(reasoning effort 가 텍스트 슬롯 잠식) 검증 + 다음 가설 진단에 사용.
    //  데몬 stderr 로 한 줄 — 사용자 텔레그램 노출 X.
    console.error(
      `[codex empty-response] threadKey=${input.threadKey} iteration=${iterLabel(iteration, iterationBase, CODEX_MAX_TOOL_ITERATIONS_HARD)}` +
        ` finalFlush=${finalFlushRequested} postFlushRetry=${postFlushRetryUsed}` +
        ` emptyBreakRetries=${emptyBreakRetries}/${MAX_EMPTY_BREAK_RETRIES}` +
        ` sideEffect=${sideEffectExecuted}` +
        ` usage=input:${finalUsage?.inputTokens ?? "?"}/output:${finalUsage?.outputTokens ?? "?"}` +
        `/reasoning:${finalUsage?.reasoningTokens ?? "?"}` +
        ` tools=[${[...executedToolNames].join(",")}]` +
        ` chunks=${turnChunks} lastEvent=${lastSseEvent}` +
        ` aborted=${describeAbort(input.abortSignal)}` +
        ` inputChars=${input.text.length}` +
        ` userText=${JSON.stringify(input.text.slice(0, 80))}`,
    );
    if ((sideEffectExecuted || toolHandlingStarted || nativeStreamAccepted || responseEmitted || executedToolNames.size > 0) && input.replay !== undefined) input.replay.blockedReason ??= "codex empty report after tools";
    // 빈 답도 실패 시도다 — 완료된 요청의 보고 사용량은 오류에 실어 보낸다(위 `rethrow` 와 같은 규칙).
    const emptyFailure = (message: string): Error => {
      const failure = new Error(message);
      withReceivedUsage(failure, input, requestLedger(requestUsageEntries));
      return failure;
    };
    if (!sideEffectExecuted) {
      throw emptyFailure(
        `codex: the final response text was empty (no side-effecting tool ran) — falling back to the next model${describeOversizeSuspicion(input.text.length)}`,
      );
    }
    // 2026-06-05 — 실행된 도구 이름을 fallback 텍스트에 자동 포함. 사용자가 텔레그램
    //  응답에서 "방금 무엇이 처리됐는지" 즉시 인지 (이전엔 본문 0 = UX 깜깜).
    const ranList =
      executedToolNames.size > 0
        ? `\n\n${translate("srv.codex.toolsRan", { tools: [...executedToolNames].join(", ") })}`
        : "";
    throw emptyFailure(`${translate("srv.codex.noSummary")}${ranList}\n\n${translate("srv.codex.checkOrAskAgain")}`);
  }

  return {
    text: answerText,
    sessionId:
      finalResponseId !== undefined
        ? `codex-${finalResponseId}`
        : `codex-${randomBytes(16).toString("hex")}`,
    model,
    reasoning: turnReasoning ?? REASONING_NOT_SENT,
    replyToTrigger,
    // 생략 증명(notify-owner-report-contract §3-3) — 보고 기본 생략 턴 · 표시 없음 · **모델이 낸 최종 글로** 끝남
    //  (오류 삼킴 안내·빈 글 대체 문구·도구 한도 강제 마무리는 호스트가 끝낸 것이라 평소대로 전달).
    ...(input.reportOmittable === true && !reportMarked && fallbackQuestions.size === 0 && !hostComposedEnd && !finalFlushRequested ? { reportOmitted: true as const } : {}),
    usage: (logCacheCollapses(), withTurnTotals(finalUsage, turnTotals(), requestUsageEntries, attemptedRequests)),
    timing: summarizeTurnTiming(turnSpans, turnBounds()),
    contextPolicy: policy.contextPolicy(),
    turnItems: collectTurnItems(inputArray.slice(turnStart), answerText, answerItems),
    sentUserText: promptWithMemory,
    ...(choiceEnd && finalText === "" ? { choiceEnd: true as const } : {}),
  };
};
