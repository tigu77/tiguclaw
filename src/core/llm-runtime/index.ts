import { failureNoticeOf, markReplayBlocked, takeReceivedUsage } from "./partial-failure.js";
/**
 * 영역 A facade — 모델 풀 + 응답 후 통합 처리 (V5 / 2026-05-24 provider:model 통일).
 *
 * 모델 선택 — `provider:model` 문법 (영역 B `MODELS_*` 와 동일, OpenClaw
 * StaticModelRef 답습). provider 가 어댑터(런타임) 결정, model 이 버전:
 *   anthropic:claude-opus-4-7  → claude 어댑터 (Claude Agent SDK)
 *   codex:gpt-5.5              → codex-oauth 어댑터 (비공식 ChatGPT backend)
 *   openai:gpt-4o              → openai 어댑터 (@openai/agents)
 *
 * 우선순위:
 *  1. `opts.specs` 명시 (호출자 지정 — 단일 또는 풀)
 *  2. 세션 기본 모델 프로파일(settings.json `models.default` → `models.profiles`)
 *  3. 빌트인 프로파일(인증된 provider 의 최신 — `builtin-profiles.ts`)
 *  (옛 `.env` 의 REGION_A_MODELS·MODEL_TIER_* 는 2026-09-29 부터 읽지 않는다 — 부팅이 프로파일로 옮긴다.)
 *
 * 풀 모드: 순서대로 시도, 첫 성공 즉시 통합 처리 → return. 모두 실패 시 마지막 throw.
 *
 * V5 통합 처리 (어댑터 무관):
 *  1. saveSession({channel, threadKey, claudeSessionId: output.sessionId, model, hash})
 *  2. transcripts 인덱싱:
 *     - output.jsonlPath 있음 (claude) → indexJsonlIfNeeded (jsonl catch-up, 진실 소스)
 *     - 없음 (codex-oauth·openai) → appendTranscript user + assistant 직접 INSERT
 */
import { turnBoundaryOf } from "../context-gauge.js";
import { credentialAdapterOf, refreshHomeCredentials } from "../credential-env.js";
import { turnSpend } from "./turn-spend.js";
import { stoppedByUser } from "../steering.js";
import { getRegisteredMcpServers } from "../mcp-registry.js";
import {
  canReplay,
  createReplayGuard,
  replayBlockedReason,
  type ReplayGuard,
} from "./replay-safety.js";
import { runClaude } from "./adapters/claude-agent-sdk.js";
import { deliverOutbound } from "../outbound.js";
import { runOpenAi } from "./adapters/openai-agents-sdk.js";
import { openaiCarriesSpeed } from "./adapters/_openai-speed.js";
import { listProviderNames, resolveProviderConn } from "./provider-registry.js";
import { assertLiveModelAllowed, regressionModel, hasRegressionExecutor } from "./regression-model-guard.js";
import { runOpenAiCodex } from "./adapters/openai-codex-oauth.js";
import { runPluginExecutor } from "./adapters/plugin-executor.js";
import { isExecutorId, type ExecutorId } from "./executor-registry.js";
import { compactHistoryAfterTurn, turnItemsReplayedChars } from "./adapters/openai-codex-oauth-history.js";
import { blendTokenDensity } from "../../store/token-density.js";
import { setSummarizerCooldownPort, type CooldownPort } from "./adapters/openai-codex-oauth-history.js";
import { getSession, saveSession } from "../../store/sessions.js";
import { formatAttachments, takeOnceNotices } from "../prompt-assembly.js";
import { enrichTranscripts } from "./transcription/index.js";
import {
  appendApiTurn,
  indexJsonlIfNeeded,
} from "../../store/memory.js";
import { randomUUID } from "node:crypto";
import { apiTurnMark, claudeTurnMark } from "../../store/turn-marks.js";
import type {
  RegionASdkInput,
  RegionASdkOutput,
  RegionATurnDonePayload,
  RegionATurnErrorPayload,
  RequestUsageEntry,
} from "./types.js";
import { builtinPool, isSelectableProfile } from "./builtin-profiles.js";
import { TurnTimeoutError } from "./turn-timeout.js";
import { IdleTimeoutError } from "./idle-timeout.js";
import { ToolHangError } from "./tool-watchdog.js";
import { markLimitResume } from "./resume-signal.js";
import {
  saveCooldown,
  deleteCooldown,
  loadLiveCooldowns,
  getCooldownRow,
  markCooldownProbe,
} from "../../store/cooldowns.js";
import { getEventBus } from "../eventbus.js";
import { translate } from "../i18n.js";
import { contextWindowContradiction, lookupContextWindow } from "./context-windows.js";
import { recordSessionContext } from "../session-context.js";
// 통지 좌표 도출 — 어댑터 3종·update_self 와 **같은 함수**를 쓴다(좌표 판정 단일 진실).
import { notifyDestFromCoords } from "../self-update.js";
import {
  DEFAULT_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  isRateLimited,
  classifyCooldown,
  limitCooldownMs,
  parseCooldownMs,
  AUTH_COOLDOWN_MS,
  isAuthRejected,
  formatResetAt,
  ProviderUnavailableError,
} from "./rate-limit.js";
import { applyInlineSuggestion, readSuggestionSettings, withInlineSuggestion } from "../next-message-suggestion.js";
import { redactSecrets } from "../outbound-sanitize.js";
import {
  resolveProfileChain,
  getDefaultProfileName,
  loadModelProviders,
  loadModelInputLimits,
  loadModelProfiles,
  loadGatewayConfig,
  writtenProviderNames,
  type PoolEntry,
} from "../settings.js";

// undici fetch 실패는 표면 message "fetch failed", 진짜 원인은 e.cause 에 있음.
// cause 까지 펼쳐 진단 소실 차단.
// export (2026-06-02) — daemon catch 가 사용자 채널 에러 노출에 재사용 (중복 구현 금지).
/**
 * **알려진 상류 한계** — 우리 설정으로 못 고치는 실패에 그 사실을 붙인다 (2026-08-31).
 *
 * ★사고: `google` provider 로 도구를 쓰면 Gemini 가 400 을 준다 — 함수 호출 파트마다
 *  `thought_signature` 를 되돌려받아야 한다. 당시 `@openai/agents`(0.17.0)의 **스트리밍**
 *  조립기가 그 벤더 확장 필드를 떨어뜨렸다(실측: 버리면 400, 되돌려주면 200).
 * ★2026-12-01 정정: 0.23.0 은 스트리밍에서도 그 값을 보존해 다음 요청에 싣는다(합성 응답 →
 *  다음 요청 실행으로 확인 — `upstream-limits-are-current`). 그래서 해설은 **원인을 SDK 로
 *  단정하지 않고** 오류가 말하는 사실만 옮긴다. 실제 공급자 요청의 성공은 확인하지 않았다.
 *
 * ★사용자에게 이 구분이 중요한 이유: 상류 원문만 보면 **자기 설정을 의심하게 된다.**
 *  실제로 이 결함을 진단하던 나 자신이 두 번 *"구조적 한계"* 로 오판했다. 모델명 오타나
 *  키 문제가 아니라는 것을 말해줘야 한다 — 단, 확인하지 않은 원인은 말하지 않는다.
 *
 * ★**provider 이름으로 분기하지 않는다** — 오류의 *모양*으로 잡는다(위 두 분류와 같은 방식).
 *  벤더 확장을 요구하는 다른 provider 가 와도 같은 자리에 걸린다.
 * ★**이 목록은 부채다** — 사실이 바뀌면 거짓이 된다. 그래서 짝이 되는 회귀
 *  (`upstream-limits-are-current`)가 해설과 설치된 SDK 의 실제 직렬화를 함께 본다.
 */
const KNOWN_UPSTREAM_LIMITS: ReadonlyArray<{ match: RegExp; note: string }> = [
  {
    match: /thought_signature/,
    note:
      "The provider reported a problem with the tool call's signature (`thought_signature`). " +
      "It expects that signature in the follow-up request.",
  },
];

/** 알려진 상류 한계면 그 해설, 아니면 빈 문자열. */
export const upstreamLimitNote = (errStr: string): string =>
  KNOWN_UPSTREAM_LIMITS.find((k) => k.match.test(errStr))?.note ?? "";

/**
 * 폴백 고지에 실릴 **사유 한 줄**을 만든다 — 해설을 앞에, 상류 원문은 뒤에서 200자.
 *
 * ★조립을 여기로 뽑은 이유 (2026-09-01). 종전엔 `runRegionA` 안에 네 줄로 흩어져 있어서,
 *  회귀가 **소스 문자열**로만 확인할 수 있었다. 그래서 `const note = upstreamLimitNote(...)`
 *  를 `= ""` 한 줄로 바꾸면 P1 이 통째로 죽는데(해설이 다시 뒤에 붙어 200자에 잘린다)
 *  스위트가 초록이었다 — 부품(`upstreamLimitNote`)만 실행하고 **조립은 안 봤다.**
 *
 * ★**해설이 자르기보다 앞이다.** 동기가 된 실측 오류(Gemini 400 JSON)가 **485자**라,
 *  해설을 뒤에 붙이고 전체를 자르면 정작 그 사례에서 해설이 안 보인다.
 * ★**해설은 전부 걷어낸다** — `replace` 는 첫 하나만 지운다. `errorDetail` 을 두 번 지난
 *  오류면 해설이 두 번 들어가고 하나가 본문에 남아 200자를 잡아먹는다.
 * ★자르는 것은 **상류 원문뿐**이고, 그 원문만 재액터를 지난다(해설은 우리가 쓴 고정 문자열).
 */
export const fallbackReason = (rawDetail: string): string => {
  const note = upstreamLimitNote(rawDetail);
  const stripped = note === "" ? rawDetail : rawDetail.split(`\n\n★ ${note}`).join("");
  const body = redactSecrets(stripped).replace(/\s+/g, " ").trim().slice(0, 200);
  return note === "" ? body : `★ ${note}\n${body}`;
};

// undici fetch 실패는 표면 message "fetch failed", 진짜 원인은 e.cause 에 있음.
// cause 까지 펼쳐 진단 소실 차단.
// export (2026-06-02) — daemon catch 가 사용자 채널 에러 노출에 재사용 (중복 구현 금지).
// ★**여기가 오류가 글자가 되는 한 자리다** — 그래서 상류 한계 해설도 여기 붙인다.
//  로그·폴백 고지·사용자 채널 노출이 전부 이 함수를 지나므로 소비처마다 다시 안 붙인다.
export const errorDetail = (e: unknown): string => {
  const base = !(e instanceof Error)
    ? String(e)
    : (() => {
        const cause = (e as { cause?: unknown }).cause;
        if (cause === undefined || cause === null) return e.message;
        return `${e.message} (cause: ${cause instanceof Error ? cause.message : String(cause)})`;
      })();
  const note = upstreamLimitNote(base);
  return note === "" ? base : `${base}\n\n★ ${note}`;
};

// 모델-거부 식별 — 어댑터 무관 문자열 휴리스틱 1개 (facade 단일 지점).
// 어댑터별 분기 절대 금지 (LLM-agnostic 하드게이트, feedback_every_feature_llm_agnostic).
// 이건 "에러 종류 분류" 이지 모델 카탈로그가 아님 — 화이트리스트가 아니므로
// 정당한 신모델은 영향 없음 (Q5 카탈로그 재구현 회피).
//
// 실측 표면화 (probe 2026-06-02 + codex/openai 소스 — errorDetail 가 .cause 까지
// 펼친 합본 문자열):
//  - claude: SDK result.is_error 시 어댑터가 `claude-agent-sdk error: ${result}` throw.
//    result 본문 = Anthropic CLI raw API 에러. 미존재 모델 실측 원문:
//    `API Error: 404 {"type":"error","error":{"type":"not_found_error",
//     "message":"model: claude-sonnet-4-7"},"request_id":"..."}`
//    (주의: SDK 가 거부를 throw 가 아니라 subtype "success"+is_error=true+result 본문
//     으로 표면화 → 어댑터가 is_error 를 throw 로 승격. 이전 추정 패턴이 빗나간 원인.)
//  - codex : `Codex backend request failed: 404 <body>` (openai-codex-oauth.ts · 옛 판 `호출 실패`)
//  - openai: `@openai/agents` 가 던지는 model_not_found 류
const MODEL_REJECTED_PATTERNS: RegExp[] = [
  // 세 어댑터 공통 — Anthropic/OpenAI API 의 모델 부재 에러 코드.
  /not_found_error/i,
  /model_not_found/i,
  // claude 실측 — API 에러 본문의 `"message":"model: <id>"`.
  /"message"\s*:\s*"model:/i,
  // 일반형 — "model:" 토큰 + 인근 부재/무효 키워드 (오탐 축소).
  /model:[^"]{0,60}(not found|does not exist|invalid|unknown)/i,
  /unknown model/i,
  // 404 + 모델/에러 문맥 — claude `API Error: 404 {...}` / codex `request failed: 404` 공통.
  //  ★`호출 실패` 는 2026-10-05 영어 전환 이전 codex 문구 — 옛 기록용으로 남긴다.
  /(api error|request failed|호출 실패)[\s\S]{0,40}404/i,
  /404[\s\S]{0,120}(not_found_error|model)/i,
  // codex narrowing 보강 (QA 2차 P3) — OpenAI Responses backend 가 무효 모델 param 을
  // 404 가 아닌 400/422 로 거부하고 code 가 model_not_found 가 아닐 때(예 invalid_value/
  // null) 본문 시그니처. `호출 실패`(codex 어댑터 throw prefix) 가 동반될 때만 적용해
  // 일반 4xx/네트워크 에러 오탐 차단. 콤마 깨진 모델명 거부가 비-404 일 가능성 커버.
  //  (a) OpenAI 구조화 param 지목 — `"param":"model"` (code 무관 모델 거부 신호).
  /(request failed|호출 실패)[\s\S]{0,200}"param"\s*:\s*"model"/i,
  //  (b) OpenAI 모델 부재 정형 문구 — code 없이도 메시지 본문에 항상 등장.
  /does not exist or you do not have access/i,
  // claude 실측 (2026-09-23) — 번들 CLI 가 새 모델보다 낡으면 API 가 400 으로 거절한다:
  //  `API Error: 400 Claude Code 2.1.278 does not support this model; version 2.1.280 or
  //   newer is required.` 404 도 `model:` 도 없어 위 패턴이 전부 빗나갔고, 풀 간 폴백
  //  (프로파일 체인·override)이 안 돌았다(이틀에 두 번 — fable-5-1, opus-5-5).
  /does not support this model/i,
];

export const isModelRejected = (errStr: string): boolean =>
  MODEL_REJECTED_PATTERNS.some((re) => re.test(errStr));

// provider-미가용 식별 — 어댑터 사전 인증 가드(키/토큰 부재)로 인한 실패. isModelRejected 와
// 별개의 "설정 에러" 클래스. 런타임 결함(스톨·hang·타임아웃·부분응답)이 아니라 "이 어댑터를
// 애초에 쓸 수 없음"(자격증명 부재)만 좁게 잡는다 — 그래야 override/tier 를 사용자 기본 풀로
// 폴백해도 어댑터 결함을 가리지 않는다(feedback_no_cross_adapter_fallback: claude 폴백 =
// 최후 안전망 only, 결함 마스킹 금지). 세 어댑터의 실측 사전-가드 문구(API 호출 前 throw):
//  - claude : "Claude credentials missing — set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN." (claude-agent-sdk.ts)
//  - openai : "'<provider>' credentials missing — <ENV> is required." (openai-agents-sdk.ts)
//  - codex  : "OpenAI Codex OAuth token missing — …" (openai-codex-oauth-auth.ts)
// ★1차 판정은 **이름**(`ProviderUnavailableError`, 아래 `providerUnavailable`) — 문구는 감싸진 오류용 폴백이다.
//  옛 한국어 문구(`인증 없음`·`토큰 없음`)도 계속 알아본다(2026-10-05 영어 전환 이전 판).
const PROVIDER_UNAVAILABLE_PATTERNS: RegExp[] = [
  /\bcredentials missing\b/i,
  /\bOAuth token missing\b/i,
  /인증 없음/,
  /토큰 없음/,
];

export const isProviderUnavailable = (errStr: string): boolean =>
  PROVIDER_UNAVAILABLE_PATTERNS.some((re) => re.test(errStr));

/** 자격 증명 부재인가 — 이름 먼저, 문구는 폴백. */
export const providerUnavailable = (e: unknown): boolean =>
  e instanceof ProviderUnavailableError || (e instanceof Error && e.name === "ProviderUnavailableError") || isProviderUnavailable(errorDetail(e));

/** 내장 셋, 또는 플러그인이 내는 외부 실행기(`plugin:<이름>` — `executor-registry.ts`). */
export type RegionAAdapter = "claude" | "openai" | "codex-oauth" | ExecutorId;

/** 모델 스펙 — provider 가 결정한 어댑터(런타임) + 모델 버전. model "" = 어댑터 디폴트. */
export interface ModelSpec {
  adapter: RegionAAdapter;
  model: string;
  /**
   * 신규(additive, 2026-06-15) — round-trip·연결 해석용 provider id.
   * 다대일(openai 어댑터 ← openai/google/사용자 정의) 에서 adapter→provider 역산이
   * 불가능하므로 명시 운반. 미지정 = adapter 의 canonical provider(레거시 spec 호환).
   * 어댑터는 이 값으로 provider-registry self-lookup → baseURL/apiKey 해석.
   */
  provider?: string;
  /**
   * 신규(additive, 2026-08-24) — **이 풀 원소에만** 적용할 추론 강도. 프로파일이 정한 값이
   * 여기 실려 어댑터까지 간다. 미지정 = 어댑터가 `resolveReasoningEffort`(전역 → 카탈로그)로
   * 내려간다 = 종전 동작(회귀 0). 유효값 검증은 하지 않는다 — 판정은 API 가 한다.
   */
  reasoning?: string;
  /**
   * 신규(additive, 2026-09-10) — **이 풀 원소만** 빠른 티어로 굴린다. 미지정 = 끔(회귀 0).
   * 낱말은 중립이다(`service_tier` 는 OpenAI 말) — 어댑터가 자기 이름으로 옮긴다.
   */
  speed?: "fast";
}

// provider id → 어댑터(런타임). 다대일 허용 (openai 어댑터 ← openai/google/사용자 정의).
// 진실 소스는 provider-registry.ts (이 맵은 parse lookup 용 호환 view) — 하드코딩 4종.
// 사용자 정의 provider(settings.json models.providers, 2026-07-18)는 이 맵에 없고
// parseModelSpec 이 loadModelProviders 폴백으로 adapter 를 해석한다(config-driven 개방).
// principle-check: 하드코딩 4종 authoritative — 사용자는 새 이름만 추가(override 불가).
// 프로토타입 없는 표 — 사용자 입력 provider 이름으로 조회한다(`constructor:m` 이 상속 속성을 어댑터로 받던 것, 2026-12-03).
const PROVIDER_TO_ADAPTER: Record<string, RegionAAdapter> = Object.assign(Object.create(null) as Record<string, RegionAAdapter>, {
  anthropic: "claude",
  codex: "codex-oauth",
  openai: "openai",
  google: "openai",
} satisfies Record<string, RegionAAdapter>);

// known adapter 판정 — RegionAAdapter union 의 런타임 미러(exhaustive record 로 union 변경 시
// 컴파일 에러). ★provider-registry.ts 에도 같은 record 가 있으나 provider-registry→index 는
// type-only(런타임 미로드)로 유지해야 순환이 안 나므로 value import 대신 각자 소유한다
// (cycle-forced 중복, 3키·안정). 사용자 정의 provider 의 미지 adapter 는 여기서 거부한다.
const KNOWN_ADAPTERS: Record<RegionAAdapter, true> = {
  claude: true,
  openai: true,
  "codex-oauth": true,
};
const isKnownAdapter = (a: string): a is RegionAAdapter =>
  isExecutorId(a) || Object.prototype.hasOwnProperty.call(KNOWN_ADAPTERS, a);

// 사용자 정의 provider → 어댑터. 하드코딩 5종에 없는 provider 만 settings.json models.providers
// 에서 해석(known adapter 검증). 미지 provider·미지 adapter → undefined(parseModelSpec 이 drop).
const userProviderAdapter = (
  provider: string,
  cwd?: string,
): RegionAAdapter | undefined => {
  const cfg = loadModelProviders(cwd)[provider];
  if (cfg === undefined || !isKnownAdapter(cfg.adapter)) return undefined;
  return cfg.adapter;
};

// adapter id → provider 라벨 (PROVIDER_TO_ADAPTER 역매핑). specLabel 이 사용자 친화
// `provider:model` 복원에 사용. 내부 adapter id(claude/codex-oauth)는 사용자에게 안 노출.
const ADAPTER_TO_PROVIDER: Record<RegionAAdapter, string> = {
  claude: "anthropic",
  "codex-oauth": "codex",
  openai: "openai",
};

// ModelSpec → 사용자 친화 canonical `provider:model` 문자열.
// export (2026-06-02) — daemon 이 `/model` 풀 canonical 저장(round-trip 안전:
// 결과를 다시 parseModelSpecList 에 넣으면 동일 풀)·고지에 사용.
// 주의: provider 라벨 복원(adapter→provider) — codex-oauth 어댑터는 `codex:` 로 표기되어
// parseModelSpec(PROVIDER_TO_ADAPTER) 가 다시 받아낼 수 있어야 round-trip 성립.
// model === "" (DEFAULT_MODEL_SPEC, override 로는 저장 안 됨)만 `(default)` 표시 — 이 경우는
// 고지 display 전용이고 canonical 저장 경로엔 등장 안 함.
// provider 명시 우선(다대일 round-trip 보존), 없으면 canonical 역산(레거시 spec 하위호환).
// openai 어댑터로 가는 google·사용자 정의 provider 는 역산이 불가능하므로 s.provider 가 필수 경로.
export const specLabel = (s: ModelSpec): string => {
  const provider = s.provider ?? ADAPTER_TO_PROVIDER[s.adapter];
  return `${provider}:${s.model === "" ? "(default)" : s.model}`;
};

export const DEFAULT_MODEL_SPEC: ModelSpec = { adapter: "claude", model: "" };

// "provider:model" → ModelSpec (OpenClaw parseStaticModelRef 답습).
// 형식 불일치·미지 provider·빈 model → null (drop).
// V1.1 (2026-05-28) — `/model` 슬래시가 형식 검증·spec 변환에 재사용 (export).
// 2026-07-18 — 하드코딩 5종에 없으면 settings.json models.providers(config-driven) 폴백.
//   precedence: 하드코딩 우선(authoritative). cwd = 프로젝트 스코프 provider 해석용(옵셔널).
export const parseModelSpec = (raw: string, cwd?: string): ModelSpec | null => {
  const trimmed = raw.trim();
  const idx = trimmed.indexOf(":");
  if (idx === -1) return null;
  const provider = trimmed.slice(0, idx).trim();
  const model = trimmed.slice(idx + 1).trim();
  const adapter = PROVIDER_TO_ADAPTER[provider] ?? userProviderAdapter(provider, cwd);
  if (adapter === undefined || model === "") return null;
  // provider 운반(round-trip 핵심) — specLabel 이 역산 대신 이 값을 직접 사용,
  // 어댑터가 provider-registry self-lookup 으로 baseURL/apiKey 해석.
  return { adapter, model, provider };
};

/**
 * spec 문자열 → **«빠름» 대가 표의 키**(`SPEED_TIER_COST`). 안 읽는 자리면 `undefined`.
 *
 * ★화면(`/models`)이 이걸 쓴다. 종전엔 호출부가 `parseModelSpec(s)?.adapter` 를 직접 꽂았는데,
 *  `openai` 어댑터가 `speed` 를 읽기 시작하면서(2026-09-12 N6) **어댑터만으로는 부족해졌다** —
 *  같은 어댑터로 `ollama`·`google` 도 오는데 그쪽은 `service_tier` 라는 손잡이 자체가 없다.
 *  어댑터 이름으로 찍으면 `ollama:qwen3:8b` 에 **없는 비용**이 뜬다(2026-09-10 P4 재발).
 * ★그렇다고 화면이 자기 판정을 새로 만들면 **운반과 표시가 갈린다.** 그래서 가르는 규칙은
 *  `_openai-speed.ts` 한 곳에 두고 여기·어댑터가 **같은 함수**를 부른다.
 * ★claude 는 어댑터 이름 그대로다 — 사용자 정의 provider 가 claude 어댑터를 타도 대가는 난다
 *  (2026-09-11 P1: 이름으로 판정하면 «안 읽음» 이라 하면서 2배가 청구됐다).
 */
export const speedCostKeyFor = (raw: string, cwd?: string): string | undefined => {
  const spec = parseModelSpec(raw, cwd);
  if (spec === null || isExecutorId(spec.adapter)) return undefined; // 외부 실행기는 «빠름» 을 읽지 않는다(계약에 없다).
  if (spec.adapter !== "openai") return spec.adapter;
  const conn = resolveProviderConn(spec.provider, cwd);
  if (conn === null) return undefined;
  return openaiCarriesSpeed(conn.baseURL) ? "openai" : undefined;
};

// export (2026-06-02) — `/model` 슬래시(daemon)·router 가 콤마 풀 파싱에 사용.
// 무효 part 는 drop (로직 무변경). 빈/전부무효 → []. cwd = 프로젝트 스코프 user provider 해석용.
/**
 * 풀 원소(`{spec, reasoning?}`) 배열 → ModelSpec 배열 (2026-08-24).
 *
 * ★종전엔 `pool.join(",")` 으로 **콤마 문자열을 만들어 다시 파싱**했다. 파싱해 둔 것을
 *  문자열로 되돌려 또 파싱하는 자리였고, 원소가 객체가 되는 순간 `[object Object]` 가 된다.
 *  즉 이 기능이 그 왕복을 강제로 걷어내게 했다 — 강도는 문자열을 통과할 수 없다.
 */
export const poolToSpecs = (
  pool: readonly PoolEntry[],
  cwd?: string,
): ModelSpec[] => {
  const out: ModelSpec[] = [];
  for (const e of pool) {
    const spec = parseModelSpec(e.spec, cwd);
    if (spec === null) continue; // 무효 원소는 drop(종전 parseModelSpecList 동작 그대로).
    out.push({
      ...spec,
      ...(e.reasoning === undefined ? {} : { reasoning: e.reasoning }),
      ...(e.speed === undefined ? {} : { speed: e.speed }),
    });
  }
  return out;
};

/**
 * 세션 `/model` override 가 **해석되지 않을 때** 붙일 한 줄 — 없으면 "". 판정은 라우터와 같은 `parseModelSpecList`(콤마 풀 중 하나라도 풀리면 그걸 쓴다 — 재검토 P2).
 * ★라우터는 풀리지 않는 override 를 건너뛰고 기본 모델로 가는데, `/model`·`/models` 는 그 override 를 «현재» 로 보여 줬다
 *  (내장 ollama 를 뺀 뒤 `ollama:…` 로 고정해 둔 대화 — 적대 검토 2026-09-28 P4-2).
 */
export const unresolvedOverrideNote = (override: string, cwd?: string): string =>
  parseModelSpecList(override, cwd).length > 0
    ? ""
    : `${translate("srv.model.overrideUnusable", { override })}\n` +
      splitSpecs(override).map((t) => specIssue("override", t, cwd)).filter((x): x is string => x !== undefined).join("\n");

/**
 * spec 하나가 풀리지 않는 사유(사람이 읽을 문장) — 풀리면 undefined. `where` = 그 spec 이 적힌 자리.
 * ★사유를 **셋**으로 가른다 — 없는 provider / 적혀 있는데 설정 검증에서 버려짐 / 적혀 있는데 모르는 adapter. 뭉뚱그리면
 *  «정의하세요» 나 «위 경고를 보세요» 가 틀린 안내가 된다(재검토 2026-09-28: 모르는 adapter 는 경고 없이 버려져, 가리킨 경고가
 *  없었다). override 경고도 이 함수를 쓴다(한쪽만 가르던 것 — 재검토 F4).
 */
const specIssue = (where: string, spec: string, cwd?: string, locale?: string): string | undefined => {
  if (parseModelSpec(spec, cwd) !== null) return undefined;
  const idx = spec.indexOf(":");
  const provider = idx === -1 ? "" : spec.slice(0, idx).trim();
  if (idx === -1 || provider === "" || spec.slice(idx + 1).trim() === "") {
    return translate("srv.model.specIssue.form", { spec, where }, locale);
  }
  if (!writtenProviderNames(cwd).has(provider)) {
    return translate("srv.model.specIssue.noProvider", { spec, where, provider }, locale);
  }
  const cfg = loadModelProviders(cwd)[provider];
  if (cfg !== undefined && !isKnownAdapter(cfg.adapter)) {
    return translate(
      "srv.model.specIssue.unknownAdapter",
      { spec, where, provider, adapter: cfg.adapter, known: Object.keys(KNOWN_ADAPTERS).join(" · ") },
      locale,
    );
  }
  return translate("srv.model.specIssue.misconfigured", { spec, where, provider }, locale);
};

const splitSpecs = (raw: string | undefined): string[] =>
  (raw ?? "").split(",").map((t) => t.trim()).filter((t) => t !== "");

/**
 * **해석되지 않아 버려지는 모델 지정** — 부팅 진단용(사람이 읽을 문장). 모델을 적는 자리 **전부**를 본다:
 * 프로파일 · 옛 `MODEL_TIER_*`(프로파일 설치본에선 어차피 안 읽으므로 제외) · `REGION_A_MODELS` · 게이트웨이 풀.
 *
 * ★`poolToSpecs`·`parseModelSpecList` 는 무효 원소를 **조용히** 버린다(실행은 그래야 한다 — 한 원소 때문에 턴을 죽이지
 *  않는다). 그래서 없는 provider 를 가리키는 지정은 설정에 멀쩡히 적혀 있는데 한 번도 안 쓰였다. 내장 `ollama` 를 뺀 날
 *  (2026-09-28) `ollama:…` 를 쓰던 설치본이 정확히 이 모양이 된다. ★처음엔 프로파일만 봤다 — 옛 `.env` 의
 *  `MODEL_TIER_NANO=ollama:…` 는 진단 없이 유료 모델로 넘어갔다(적대 검토 P4-2). 자리를 하나 더 만들면 여기에 더한다.
 */
export const unresolvedModelSpecs = (cwd?: string): string[] => {
  const issues: string[] = [];
  // 부팅 로그 전용이라 영어로 고정한다(로그는 번역하지 않는다 — `/model` 응답의 같은 사유는 사용자 언어).
  const add = (where: string, spec: string) => { const i = specIssue(where, spec, cwd, "en"); if (i !== undefined) issues.push(i); };
  const profiles = loadModelProfiles(cwd);
  for (const [name, prof] of Object.entries(profiles)) for (const e of prof.pool) add(`profile '${name}'`, e.spec);
  // 옛 `.env` 모델 풀(REGION_A_MODELS·MODEL_TIER_*)은 더 읽지 않으므로 진단하지 않는다(부팅이 프로파일로 옮긴다).
  const gw = loadGatewayConfig(cwd)?.models;
  if (gw !== undefined && gw.length > 0) for (const t of gw) add("settings.json gateway.models", t);
  else for (const t of splitSpecs(process.env.LLM_GATEWAY_MODELS)) add(".env LLM_GATEWAY_MODELS", t);
  return issues;
};

/**
 * 풀 원소가 정한 것을 **턴 입력에 얹어** 어댑터가 받는 최종 모양을 만든다.
 *
 * ★인라인 객체 리터럴이었다가 함수로 꺼냈다 (2026-09-12, 외부 사냥 #3). 그 자리에서
 *  `...(spec.speed !== undefined ? { speed: spec.speed } : {})` 를 `...({})` 로 바꾸면
 *  **«빠름» 이 어댑터에 아예 안 실리는데**(기능 0·로그 0) 전체 스위트가 초록이었다.
 *  리터럴 안이라 «돌려서» 잴 방법이 없었기 때문이다 — 남는 수단은 소스를 모양으로 훑는 것뿐인데,
 *  오늘 그 부류로 다섯 번 뚫렸다. 그래서 **잴 수 있는 자리로 꺼냈다.**
 * ★형제 `poolToSpecs` 와 한 쌍이다: 저기서 프로파일 → spec 으로 옮기고, 여기서 spec → 턴
 *  입력으로 옮긴다. 둘 중 하나만 끊겨도 기능이 죽으므로 회귀가 **연쇄로** 잰다
 *  (`speed-tier-is-adapter-agnostic`).
 * ★새 객체를 만드는 것이 중요하다 — claude 어댑터가 이 객체의 **identity 를 턴 토큰**으로
 *  쓴다(`fast-mode-view.ts`). 호출마다 새로 만들어야 턴 경계가 선다.
 */
export const adapterInputFor = (
  input: RegionASdkInput,
  spec: ModelSpec,
): RegionASdkInput => ({
  ...input,
  // model "" → undefined (어댑터 디폴트).
  model: spec.model === "" ? undefined : spec.model,
  // provider 운반 — openai 어댑터가 self-lookup 으로 baseURL/apiKey 해석.
  // claude/codex 어댑터는 이 필드를 읽지 않음(무시).
  provider: spec.provider,
  // 프로파일이 정한 강도(있으면) — 어댑터가 전역·카탈로그보다 우선한다.
  ...(spec.reasoning !== undefined ? { reasoning: spec.reasoning } : {}),
  // 프로파일이 «빠르게» 라고 했으면 그 의도를 운반한다 — 낱말은 어댑터가 정한다.
  ...(spec.speed !== undefined ? { speed: spec.speed } : {}),
});

export const parseModelSpecList = (raw: string, cwd?: string): ModelSpec[] => {
  const out: ModelSpec[] = [];
  for (const part of raw.split(",")) {
    const spec = parseModelSpec(part, cwd);
    if (spec !== null) out.push(spec);
  }
  return out;
};

/**
 * **지금 기본 풀이 무엇이고 어디서 왔나** — `/model`·doctor 가 같이 쓴다 (2026-09-29 적대 검토 P-8).
 * ★`resolveModelSpecs` 와 **같은 순서**로 판정한다: 기본 프로파일의 첫 풀이 풀리면 그 프로파일, 아니면 빌트인. 종전엔 두 곳이
 *  «사용자 프로파일이 있나» 만 보고 «프로파일 'x'» 라고 적어서, 기본 프로파일이 안 풀려 빌트인으로 도는데도 프로파일이라 말했다.
 */
export const describeBasePool = (
  cwd?: string,
): { specs: ModelSpec[]; source: "profile" | "builtin"; profile?: string; profileUnresolved?: string } => {
  const specs = resolveModelSpecs(undefined, cwd);
  if (Object.keys(loadModelProfiles(cwd)).length === 0) return { specs, source: "builtin" };
  const name = getDefaultProfileName(cwd);
  const chain = resolveProfileChain(name, cwd);
  const pool = chain.length > 0 ? poolToSpecs(chain[0]!, cwd) : [];
  return pool.length > 0 ? { specs, source: "profile", profile: name } : { specs, source: "builtin", profileUnresolved: name };
};

/** 지금 고를 풀을 기억해 두고, 나중에 부르면 그때도 같은지 답한다(모델·강도·속도까지) — 턴 입력 `modelUnchanged` 를 만드는 한 곳. */
export const watchPool = (read: () => readonly ModelSpec[]): (() => boolean) => {
  const then = JSON.stringify(read());
  return () => JSON.stringify(read()) === then;
};

/**
 * **기본 풀** — 기본 프로파일의 첫 풀, 안 풀리면 빌트인, 둘 다 없으면 `[]`. 메인 턴(`resolveModelSpecs`)과
 * 프로파일이 없는 등급 이름(`resolveTier`)이 **같은 답**을 쓴다(2026-10-22 — 두 곳이 갈려 화면과 실행이 달랐다).
 */
const defaultPool = (cwd?: string): ModelSpec[] => {
  // (2026-07-14 ADR model-profiles / 2026-07-16 models.default 포인터) 기본 풀은 체인의 자기 pool(chain[0])만
  //  사용(메인 턴은 인터-프로파일 폴백 없이 풀 내 폴백만).
  const defaultChain = resolveProfileChain(getDefaultProfileName(cwd), cwd);
  if (defaultChain.length > 0) {
    const pool = poolToSpecs(defaultChain[0], cwd);
    if (pool.length > 0) return pool;
  }
  // ★옛 `.env` 의 `REGION_A_MODELS` 는 더 읽지 않는다 (2026-09-29) — 부팅이 프로파일로 옮긴다(`legacy-model-env.ts`).
  // ★설정이 하나도 없으면 **인증된 provider 로 조립한다** (2026-08-13, 사용자 요청). 사용자 설정이 먼저고 여기는
  //  그 뒤다 — 즉 "적어둔 게 있으면 그게 이긴다" 는 불변.
  return parseModelSpecList(builtinPool(cwd).join(","), cwd);
};

export const resolveModelSpecs = (
  override?: ModelSpec[],
  cwd?: string,
): ModelSpec[] => {
  if (override !== undefined && override.length > 0) return override;
  const pool = defaultPool(cwd);
  return pool.length > 0 ? pool : [DEFAULT_MODEL_SPEC];
};

// 풀의 provider 다양성 — 단일 provider 면 그 백엔드가 흔들릴 때(예: idle 타임아웃)
// 폴백 그물 없이 전 풀이 동시에 전멸한다. 소프트 경고만(차단 아님) — 진짜 한 provider
// 만 가진 사용자도 정상이므로 정보 제공에 그친다(원칙: 가드는 sysprompt·문구 차원).
// 풀이 비었거나 단일 spec(폴백 자체가 없는 별개 사안)이면 null.
export const poolDiversityWarning = (): string | null => {
  const specs = resolveModelSpecs();
  if (specs.length < 2) return null;
  const providers = new Set(specs.map((s) => s.provider ?? s.adapter));
  if (providers.size > 1) return null; // cross-provider 그물 있음 — OK
  return (
    `⚠️ 기본 모델 풀(models.default 가 가리키는 프로파일 또는 빌트인)이 단일 provider` +
    `(${[...providers][0]})뿐 — 그 백엔드가 흔들리면(idle 타임아웃 등) 폴백 그물 없이 ` +
    `전 풀이 동시에 실패합니다. cross-provider 최후 안전망 권장(예: 풀 끝에 codex:gpt-5.5 추가).`
  );
};

// 등급(티어) → 모델 풀. 등급 이름(high/mid/low…)이면 같은 이름의 **프로파일**, 없으면 **기본 풀**.
// provider:model 직접 지정도 허용 (고급 — 특정 모델 강제). 빈/미지 → [] (어댑터 디폴트).
// ★옛 `.env` 의 `MODEL_TIER_*` 는 더 읽지 않는다 (2026-09-29) — 부팅이 프로파일로 옮긴다(`legacy-model-env.ts`).
// ★`default` 도 이 목록이다 — 빌트인 프로파일의 이름이고, 매니저·서브에이전트 도구는 원래 «기본 모델» 로 받아 왔다.
// ★`nano` 는 등급이 아니다 (2026-10-22 사용자 «나노는 아예 빼기로») — 사용자가 `nano` 라는 프로파일을 적으면 그 이름으로 풀릴 뿐이다.
const TIER_NAMES: readonly string[] = ["default", "high", "mid", "low"];
/** 표준 등급 이름인가 — 같은 이름의 프로파일이 없으면 기본 풀로 풀린다(그래서 게이트웨이는 따로 광고하지 않는다). */
export const isTierAlias = (name: string): boolean => TIER_NAMES.includes(name.trim().toLowerCase());

/**
 * **세션 프로파일 → 풀** — 지금 **고를 수 있는 이름일 때만** 푼다(화면 목록과 같은 판정 `isSelectableProfile`).
 * ★`resolveTier` 를 그냥 부르면 사용자 프로파일이 생긴 뒤에도 옛 등급 이름(`mid`)이 **빌트인** 풀로 풀린다 —
 *  «사용자 설정이 통째로 이긴다» 가 세션 단위로 깨지고 화면(«기본»)과 실행이 조용히 갈렸다(2026-10-14 적대 검토 P3).
 *  고를 수 없는 이름(지운 프로파일·전환 전 등급)은 빈 풀 → 라우터가 기본으로 간다(종전 동작).
 */
export const resolveSessionProfilePool = (name: string, cwd?: string): ModelSpec[] =>
  isSelectableProfile(name, cwd) ? resolveTier(name, cwd) : [];

export const resolveTier = (
  modelStr: string | undefined,
  cwd?: string,
): ModelSpec[] => {
  const raw = (modelStr ?? "").trim();
  if (raw === "") return [];
  // (신규 2026-07-14, ADR model-profiles D3) 이름 앞단 프로파일 lookup — models.profiles[token]
  //  이 있으면 그 프로파일의 자기 pool(intra 폴백)을 단일 풀로 반환. .fallback 체인(inter,
  //  프로파일 간)은 resolveModelChain 이 조립하며, resolveTier 는 하위호환 시그니처 유지를 위해
  //  단일 풀만 반환한다(레거시 티어 이름·직접 spec 폴백은 프로파일 부재 시 아래로 존치).
  //  프로파일 이름은 대소문자 구분(settings 키 그대로) — 티어 소문자화보다 앞에서 원문으로 조회.
  const profileChain = resolveProfileChain(raw, cwd);
  if (profileChain.length > 0) {
    // ★첫 풀**만** — 체인은 늘 기본 프로파일로 끝나므로(`resolveProfileChain`), 비지 않은 풀까지 내려가면 이 함수가 거의
    //  항상 비지 않게 되고, 호출부의 «비면 다음 후보» 가 죽는다. 실측: `nano` 가 안 풀리면 내부 싼 호출이 `low` 를 건너뛰고
    //  기본(비싼) 모델로 갔다(2026-09-28 재검토 P3 — 그 변경을 되돌림). 게이트웨이의 거짓 광고는 «풀리지 않으면 광고하지
    //  않는다» 로 닫는다(목록이 이 함수를 부른다).
    return poolToSpecs(profileChain[0]!, cwd);
  }
  // ★등급 이름 — 같은 이름의 프로파일이 없으면 **기본 풀** (2026-10-22 사용자). 종전엔 빌트인의 그 등급(haiku 등)이라,
  //  사용자가 high 하나만 적으면 화면엔 high 만 남는데 `low` 서브에이전트는 빌트인 haiku 로 돌았다(실측). 이제 «적힌 게
  //  이긴다» 가 실행에도 그대로다 — `low` 를 따로 쓰고 싶으면 그 이름의 프로파일을 적는다.
  if (isTierAlias(raw)) return defaultPool(cwd);
  // provider:model 직접 (티어 아님) — 단일 spec.
  const direct = parseModelSpec(raw);
  return direct !== null ? [direct] : [];
};

/**
 * 토큰 → 순서 있는 풀 체인(ModelSpec[][]) — 프로파일 간(.fallback) 폴백을 분리 운반.
 *  (1) models.profiles[token] → 프로파일 체인(pool + .fallback 풀들). 빈/전부무효 풀은 drop.
 *  (2) 프로파일 아님 → resolveTier(레거시 티어 or 직접 provider:model) 단일 풀 → [pool].
 *  (3) 둘 다 빔 → [](호출자가 어댑터 디폴트로 강등).
 *
 * runRegionA(input, { chain }) 가 chain[0] 을 runPool, 구조적 실패면 chain[1] 로 전진한다.
 * ★ 절대 하나의 ModelSpec[] 로 평탄화하지 마라 — 그러면 프로파일 간 폴백이 런타임 결함
 *  (스톨·타임아웃)에도 터져 feedback_no_cross_adapter_fallback 을 깬다(회귀). 풀 안(runPool)=
 *  임의 실패 폴백 / 풀 간(runRegionA)=구조적 불가만. 이 경계 유지를 위해 체인을 분리해 넘긴다.
 */
export const resolveModelChain = (
  modelStr: string | undefined,
  cwd?: string,
): ModelSpec[][] => {
  const raw = (modelStr ?? "").trim();
  if (raw === "") return [];
  const profileChain = resolveProfileChain(raw, cwd);
  if (profileChain.length > 0) {
    return profileChain
      .map((pool) => poolToSpecs(pool, cwd))
      .filter((pool) => pool.length > 0); // 빈/전부무효 풀은 체인에서 제거(다음 풀로 흐름).
  }
  // ★등급 이름인데 그 프로파일이 없다 — **기본 프로파일의 체인**(그 .fallback 까지). 첫 풀은 메인 턴과 같은 판정이다:
  //  기본 프로파일의 첫 풀이 안 풀리면 메인 턴처럼 기본 풀(빌트인)로 간다(`resolveTier` → `defaultPool`).
  if (isTierAlias(raw)) {
    const chain = resolveProfileChain(getDefaultProfileName(cwd), cwd).map((p) => poolToSpecs(p, cwd));
    if (chain.length > 0 && chain[0]!.length > 0) return chain.filter((p) => p.length > 0);
  }
  // 프로파일 아님 — 등급 이름(기본 풀)/직접 spec 단일 풀. (resolveTier 가 프로파일 재조회하나 무음.)
  const pool = resolveTier(raw, cwd);
  return pool.length > 0 ? [pool] : [];
};

/**
 * ★**모델 호출만 갈아끼우는 이음매** (2026-09-14) — `worker-registry.ts` 의 `__runForTest` 와
 *  같은 관용구·같은 근거다. 풀의 **폴백 행동**(실패 뒤 다음 후보로 가는가 / 부작용 뒤에
 *  멈추는가)은 어댑터를 실제로 불러야 관측되는데, 그러려면 네트워크가 필요하다. 그래서
 *  여기 한 곳만 주입 가능하게 둔다 — 프로덕션 경로는 이 값을 **안 넘기므로 동작 변화 0**.
 */
let adapterForTest:
  | ((adapter: RegionAAdapter, input: RegionASdkInput) => Promise<RegionASdkOutput>)
  | undefined;

/** 검사 전용 — 주입하고 돌린 뒤 반드시 `undefined` 로 되돌린다(반환값이 그 해제 함수다). */
export const __setAdapterForTest = (
  fn: (adapter: RegionAAdapter, input: RegionASdkInput) => Promise<RegionASdkOutput>,
): (() => void) => {
  adapterForTest = fn;
  return () => { adapterForTest = undefined; };
};

const callAdapter = (
  adapter: RegionAAdapter,
  input: RegionASdkInput,
): Promise<RegionASdkOutput> => {
  if (adapterForTest !== undefined) return adapterForTest(adapter, input);
  switch (adapter) {
    case "claude":
      return runClaude(input);
    case "openai":
      return runOpenAi(input);
    case "codex-oauth":
      return runOpenAiCodex(input);
    default:
      return runPluginExecutor(adapter, input);
  }
};

// turn_done/turn_error 의 adapter 라벨 도메인 — 내부 "codex-oauth" → 관측 "codex"
// (llm.activity payload 와 동일 라벨). claude/openai 는 그대로.
const adapterLabel = (
  a: RegionAAdapter,
): RegionATurnDonePayload["adapter"] =>
  a === "codex-oauth" ? "codex" : a;

// turn_error message cap — PII/대형 본문이 버스 버퍼에 쌓이지 않게.
const TURN_ERROR_MESSAGE_CAP = 500;

// 실패 분류 — facade 단일 휴리스틱 (어댑터별 분기 0, 원칙 2). timeout(1·2층) >
// model_rejected > error 순으로 판정.
const classifyTurnError = (e: unknown): RegionATurnErrorPayload["errorKind"] => {
  if (e instanceof TurnTimeoutError || e instanceof IdleTimeoutError) {
    return "timeout";
  }
  if (isModelRejected(errorDetail(e))) return "model_rejected";
  return "error";
};

/**
 * 프리픽스 캐시가 **식었다**는 판정 — 나쁠 때만 로그 한 줄 (2026-07-30).
 *
 * ★왜 조건부인가: 매 턴 같은 줄을 찍으면 배경소음이 돼 실제로 12일간 묻힌 전례가 있다.
 *  그래서 "정상 = 침묵, 이상 = 판정 수치와 함께 한 줄".
 *
 * 무엇을 지키나: 안정 스캐폴딩(SYSTEM.md·스킬/에이전트 인덱스·AGENT.md ~30KB)을 어댑터
 *  시스템 채널로 올려 프리픽스 캐시를 타게 했는데(prompt-assembly splitSystemContext),
 *  누군가 그 자리에 **턴마다 변하는 값**을 끼워 넣으면 배치 회귀는 전부 초록인 채로
 *  캐시가 다시 죽는다. 그때 남는 유일한 신호가 이 줄이다. 어댑터 무관(#2).
 *
 * ★임계는 **직감이 아니라 실측**으로 잡았다 (첫 판에 10% *비율*로 뒀다가, 정작 이 작업을
 *  촉발한 조건(단일턴 11.7%)이 임계를 넘어 침묵한다는 걸 데이터로 확인하고 갈아엎었다):
 *
 *    배포 전 codex 표본의 `cachedTokens` 분포 — 0:13턴 / 1~3,999:48턴 / 4,000~9,999:8턴
 *    / 10,000~19,999:31턴 / 20,000+:46턴.  **정확히 3,456 인 턴이 48개** = 사고의 지문
 *    (instructions=sysprompt 19,385B 만 적중, 조립 프리픽스는 캐시 밖).
 *
 *  그래서 *비율*이 아니라 **절대 바닥**으로 본다. 비율은 다중 iteration 턴의 턴-내 재사용이
 *  분자를 부풀려 두 모집단(단일턴 11.7% vs 다중 49~62%)이 섞여 신호가 죽는다. 반면
 *  "안정 프리픽스가 걸렸나" 는 절대량으로 깨끗이 갈린다:
 *    - 깨진 상태 = instructions 만 적중 ≈ 3,456 (또는 0)
 *    - 정상 상태 = sysprompt + 안정 스캐폴딩 49,468B ≈ 8,800 토큰 이상
 *  6,000 은 그 사이. 위/아래 어느 쪽에도 붙지 않게 뒀다.
 *
 * 콜드 오탐 방지: 유휴 후 첫 턴은 캐시 TTL 만료로 **정상적으로** 0 이다. 그래서 한 번은
 *  세기만 하고, 같은 대화에서 연속 3턴이면 그때 운다(진짜 회귀는 지속적이다).
 */
const PREFIX_CACHE_MIN_INPUT_TOKENS = 8_000;
/** 이 아래면 "안정 스캐폴딩이 캐시에 안 걸렸다" — 위 주석의 실측 분포에서 유도. */
const PREFIX_CACHE_MIN_CACHED_TOKENS = 6_000;
/** 연속 몇 턴이면 콜드가 아니라 회귀로 볼지. */
const PREFIX_CACHE_COLD_STREAK = 3;

/**
 * 순수 판정 — "이 턴은 안정 프리픽스를 못 탔다". 판정 불가(미보고)·소형 턴은 false.
 * 회귀 검사가 실측 수치로 이 경계를 고정한다(regression/prefix-cache-threshold).
 */
export const isPrefixCacheCold = (usage: {
  inputTokens?: number;
  cachedTokens?: number;
}): boolean => {
  const { inputTokens, cachedTokens } = usage;
  if (inputTokens === undefined || cachedTokens === undefined) return false;
  if (inputTokens < PREFIX_CACHE_MIN_INPUT_TOKENS) return false;
  return cachedTokens < PREFIX_CACHE_MIN_CACHED_TOKENS;
};

/** threadKey → 연속 콜드 턴 수. 정상 턴이 오면 지운다(핫 워킹셋만 바운드). */
const coldStreak = new Map<string, number>();

/**
 * 주기 롤업 — **정상일 때도 로그에 수치를 남긴다** (2026-07-30).
 *
 * ★왜 필요한가(실제로 막혔던 일): 위 경고는 "나쁠 때만" 운다. 그래서 **원격 접속이 안 되는
 *  인스턴스**(외부 설치본·윈도우)에서는 개선이 됐는지 **영영 확인할 수 없다** — 망가진
 *  것만 알 수 있다. 실제로 외부 설치본 로그 284줄을 받았는데 `usage`·`cached` 문자열이 0건이라
 *  적중률을 못 쟀다(디버그 라인은 `CODEX_DEBUG_USAGE=1` 게이트 뒤).
 *  운영 원칙이 "로그가 1차 진단면 / **성공도 남기고**, 반복은 세라" 인데 뒤쪽만 지켰던 것.
 *
 * 매 턴이 아니라 N턴마다 **집계 한 줄** — 배경소음 0, 로그만으로 판정 가능.
 * 분모는 **턴 합계**(Total 우선)다: "이 하네스가 실제로 태운 입력 중 얼마가 캐시였나"가
 * 알고 싶은 값이라, 마지막 호출 1회가 아니라 턴 전체가 맞다.
 */
/**
 * ★임계는 **프로세스 수명**보다 짧아야 한다 (2026-07-31 실측 교정).
 *
 * 처음엔 50턴/6시간으로 잡았는데 **하루 한 줄도 안 나왔다.** 집계 상태가 인메모리라
 * 프로세스가 죽으면 통째로 사라지는데, dev 데몬은 07-29 에 **32번 재부팅**했다
 * (턴 114 ÷ 부팅 32 = **부팅당 3.6턴**, 평균 수명 45분). 50턴에도 6시간에도 닿을 수가
 * 없었다 — "N턴마다 한 줄" 이라 써놓고 분모를 프로세스 수명과 비교해보지 않았다.
 * 임계를 낮추는 것만으론 부족하다(3.6턴 < 어떤 합리적 N). **종료 시 flush 가 본체**고,
 * 아래 두 수치는 오래 사는 인스턴스(prod)용 상한이다.
 */
const ROLLUP_EVERY_TURNS = 20;
const ROLLUP_MAX_WINDOW_MS = 60 * 60 * 1000;

interface RollupBucket {
  turns: number;
  input: number;
  cached: number;
}
const rollup = new Map<string, RollupBucket>();
let rollupTurns = 0;
let rollupUnreported = 0;
let rollupWindowStart = 0;

const flushPrefixCacheRollup = (now: number): void => {
  const parts: string[] = [];
  let totalIn = 0;
  let totalCached = 0;
  for (const [adapter, b] of [...rollup.entries()].sort()) {
    totalIn += b.input;
    totalCached += b.cached;
    const pct = b.input > 0 ? ((b.cached / b.input) * 100).toFixed(1) : "—";
    parts.push(`${adapter} ${b.turns}턴 ${pct}%`);
  }
  const overall = totalIn > 0 ? ((totalCached / totalIn) * 100).toFixed(1) : "—";
  const mins = Math.round((now - rollupWindowStart) / 60000);
  console.log(
    `[prefix-cache] 최근 ${rollupTurns}턴/${mins}분 적중률 ${overall}% ` +
      `(cached ${totalCached.toLocaleString("en-US")} / input ${totalIn.toLocaleString("en-US")})` +
      (parts.length > 0 ? ` — ${parts.join(" · ")}` : "") +
      (rollupUnreported > 0 ? ` · usage 미보고 ${rollupUnreported}턴` : ""),
  );
  rollup.clear();
  rollupTurns = 0;
  rollupUnreported = 0;
  rollupWindowStart = now;
};

const accumulatePrefixCacheRollup = (
  spec: ModelSpec,
  output: RegionASdkOutput,
): void => {
  const now = Date.now();
  if (rollupWindowStart === 0) rollupWindowStart = now;
  rollupTurns += 1;
  // 턴 전체 소비 기준 — 호출 1회가 아니라 "이 턴이 태운 총량". 층 선택은 `turnSpend` 한 곳
  //  (채팅 줄·잡 합계·게이트웨이와 같은 값). 캐시를 보고하지 않은 턴은 적중률에서 뺀다.
  const spend = turnSpend(output.usage);
  const input = spend?.input;
  const cached = spend?.cached;
  if (typeof input === "number" && typeof cached === "number" && input > 0) {
    const adapter = adapterLabel(spec.adapter);
    const b = rollup.get(adapter) ?? { turns: 0, input: 0, cached: 0 };
    b.turns += 1;
    b.input += input;
    b.cached += cached;
    rollup.set(adapter, b);
  } else {
    rollupUnreported += 1; // 미보고 어댑터도 세어 둔다(그 자체가 관측 갭 신호).
  }
  if (
    rollupTurns >= ROLLUP_EVERY_TURNS ||
    now - rollupWindowStart >= ROLLUP_MAX_WINDOW_MS
  ) {
    flushPrefixCacheRollup(now);
  }
};

// ★종료 flush — 이게 짧게 사는 인스턴스의 **주 배출 경로**다(위 임계는 상한).
//  소유자가 자기 훅을 등록한다(index.ts 의 자식 정리 컨벤션과 같은 규약).
//  `beforeExit` 가 아니라 `exit` 인 이유: shutdown() 이 `process.exit(0)` 로 끝내므로
//  beforeExit 는 발화하지 않는다. exit 훅은 동기만 허용 — console.log 뿐이라 충족.
process.on("exit", () => {
  if (rollupTurns > 0) flushPrefixCacheRollup(Date.now());
});

/**
 * 세션에 저장할 «현재 컨텍스트» 값 — usage 미캡처면 undefined(기존값 보존) · 마지막 호출을 모르면 null(비움) · 아니면 마지막 호출 값.
 * ★두 저장 자리가 같은 규칙을 쓰게 한 곳에 둔다.
 */
const currentUsage = (output: RegionASdkOutput): { input: number | null | undefined; output: number | null | undefined } =>
  output.usage === undefined
    ? { input: undefined, output: undefined }
    : output.usage.lastCallUnknown === true
      ? { input: null, output: null }
      : { input: output.usage.inputTokens, output: output.usage.outputTokens };

const warnIfPrefixCacheCold = (
  spec: ModelSpec,
  input: RegionASdkInput,
  output: RegionASdkOutput,
): void => {
  // 턴-내 재사용이 섞이지 않도록 **호출 단위** 값으로 본다(Total 은 iteration 합계).
  // 마지막 호출을 모르면 판정하지 않는다(그 값은 마지막 호출이 아니다 — `lastCallUnknown`).
  if (output.usage?.lastCallUnknown === true) return;
  const inputTokens = output.usage?.inputTokens;
  const cached = output.usage?.cachedTokens;
  if (!isPrefixCacheCold({ inputTokens, cachedTokens: cached })) {
    coldStreak.delete(input.threadKey);
    return;
  }
  // 스레드가 많아져도 무한 성장하지 않게 — 휘발성 카운터라 통째로 버려도 무해.
  if (coldStreak.size > 500) coldStreak.clear();
  const streak = (coldStreak.get(input.threadKey) ?? 0) + 1;
  coldStreak.set(input.threadKey, streak);
  if (streak < PREFIX_CACHE_COLD_STREAK) return;
  console.warn(
    `[prefix-cache] 안정 프리픽스가 ${streak}턴 연속 캐시에 안 걸린다 — ` +
      `cached=${cached} (기대 ${PREFIX_CACHE_MIN_CACHED_TOKENS}+), input=${inputTokens}, ` +
      `adapter=${adapterLabel(spec.adapter)} thread=${input.threadKey}. ` +
      // ★**«모델을 바꿔 보라» 를 지웠다** (2026-09-10). 종전 이 자리는 «실측상 모델 단위
      //  문제였다(sol 12% ↔ terra 95%+)» 라고 단언했는데, 그 근거는 **11턴짜리 프로브 한
      //  번**이었다. 46일치 실사용(`llm.turn_done`)은 그 말을 뒷받침하지 않는다:
      //  sol 메인 227턴 가중 42%(적중 79턴) · sol 서브 75턴 45% · terra 서브 119턴 52%.
      //  차이가 있어도 7%p 수준이지 8배가 아니다. **틀린 처방을 헌법처럼 적어 두면
      //  모든 사용자가 그 길로 간다** — 실제로 사용자가 이 문구를 받고 «솔이 필요한
      //  상황인데 테라로 내리긴 힘들지» 라고 되물었다([[feedback_verify_before_asserting]]).
      // ★대신 **로그가 이미 답을 갖고 있다.** `codex-turn-end` 의 `갈림=` 이 그 판정이다:
      //  «없음» 이면 우리 프리픽스는 그대로인데 안 걸린 것(우리가 손댈 데가 없다),
      //  «N칸» 이면 우리가 깬 것이고 같은 줄의 `★도구변화=` 가 **어느 도구인지** 말한다.
      //  실측 2026-09-10: 한 설치본의 메인이 `64개↔63개` 를 턴마다 오가며 캐시를
      //  3,712 바닥에 붙여 뒀다 — 모델을 바꿔도 안 고쳐질 부류였다.
      // ★«없음» 을 **«우리 밖»으로 단정하지 않는다** (2026-09-10 적대 검토 P2, 실증).
      //  지문은 **지시+도구**만 덮는다. `input` 앞머리를 바꾸는 경로가 셋인데 그중
      //  하나(도구 출력 압축)만 센다:
      //   ① `compactOldToolOutputs` — 입력 한가운데를 고쳐 쓴다. **센다**(`★압축=N건`).
      //     ★같은 카운터에 `compactOldToolMedia`(도구 이미지 창)도 더해진다 (2026-09-15).
      //      그것도 **입력 한가운데를 고쳐 쓰므로** 여기 세는 것이 맞다 — 다만 `★압축=N건`
      //      한 숫자가 «텍스트 + 미디어» 합계라는 뜻이다(어느 쪽인지는 안 가른다).
      //   ② `CODEX_TURN_HISTORY_CHAR_CAP` 의 oldest-drop — 창이 한 칸 미끄러지면
      //      `input[0]` 부터 바뀐다. **안 센다.** 프로브 실측: 요약 0회·압축 0건인데도
      //      `input[0]` 이 `턴000`→`턴003` 으로 바뀌었다(지시 45,000자 고정).
      //   ③ 롤링 요약 폴드 — 앞부분이 요약문으로 치환된다. **안 센다.**
      //  ★그래서 «없음» 은 «우리 밖» 이 아니라 **«우리가 재는 자리에선 안 변했다»** 다.
      //   긴 스레드일수록 ②·③ 이 흔하므로, 단정하면 가장 흔한 원인을 백엔드 탓으로
      //   돌린다. 이 문구가 지운 «모델을 바꿔 보라» 와 **같은 부류의 재지 않은 단언**이
      //   될 뻔했다([[feedback_verify_before_asserting]]).
      "같은 줄의 `갈림=` 을 보라 — **«N칸»이면 우리가 깬 것이다**(같은 줄 " +
      "`★도구변화=` 가 어느 도구인지 말한다: 턴마다 도구가 붙었다 떨어지면 " +
      "그 뒤 프리픽스가 통째로 무효가 된다). " +
      "★**«없음»은 «우리 밖»이 아니다** — 이 지문은 **지시+도구**만 덮는다. " +
      "같은 줄에 `★압축=N건` 이 있으면 «없음»이어도 **우리가 깬 것**이고, " +
      "그것이 0이어도 **긴 스레드에선 히스토리 창이 미끄러지거나 앞부분이 요약으로 " +
      "치환되면서 입력 앞머리가 바뀔 수 있다**(그 둘은 아직 안 센다). " +
      "예열 2턴 안이거나 짧게 살고 끝나는 위임일 수도 있다.",
  );
};

// 견고성(임무 §4) — 발행은 try/catch boundary. 발행 실패가 어댑터 턴/데몬을 절대
// 못 죽이게 (관측은 best-effort). EventBus 자체도 subscriber throw 를 격리하지만
// publish 호출 자체(getEventBus 등)의 만일을 위해 한 겹 더 감싼다.
export const publishTurnDone = (
  spec: ModelSpec,
  input: RegionASdkInput,
  output: RegionASdkOutput,
  durationMs: number,
): void => {
  try {
    warnIfPrefixCacheCold(spec, input, output);
    accumulatePrefixCacheRollup(spec, output);
    const payload: RegionATurnDonePayload = {
      channel: input.channel,
      threadKey: input.threadKey,
      adapter: adapterLabel(spec.adapter),
      durationMs,
      ok: true,
      // 거짓값 금지 — 어댑터가 보고한 경우만 포함(미보고 시 키 생략).
      ...(output.model !== undefined && output.model !== null && output.model !== ""
        ? { model: output.model }
        : spec.model !== "" && output.modelUnknown !== true
          ? { model: spec.model }
          : {}),
      // 실제로 보낸 추론 강도 — 어댑터가 알려준 값만(화면이 설정을 다시 읽어 계산하지 않는다).
      ...(output.reasoning !== undefined && output.reasoning !== "" ? { reasoning: output.reasoning } : {}),
      // ★시대 표식 (2026-07-30) — 같은 컬럼에 **두 의미**가 섞였다. 07-30 이전 claude 행은
      //  캐시 읽기를 뺀 증분(평균 199), 이후는 호출 단위 전체 입력. 스케일이 수천 배 다르다.
      //  사후 집계(context-windows.ts 주석의 "실사용 358턴" 같은 실측)가 시대를 가르려면
      //  날짜 손목록이 아니라 판정 가능한 필드가 있어야 한다.
      usageSchema: 2,
      ...(output.usage?.unreportedRequests !== undefined
        ? { unreportedRequests: output.usage.unreportedRequests } : {}),
      ...(output.usage?.requestUsageEntries !== undefined
        ? { requestUsageEntries: output.usage.requestUsageEntries }
        : {}),
      ...(output.timing !== undefined ? { timing: output.timing } : {}),
      // 마지막 호출 값 — 관측했다고 증명할 수 없으면(`lastCallUnknown`) 싣지 않는다(«거짓값 금지 — 못 얻으면 생략», 2026-10-19 아스트라 인계).
      ...(output.usage?.inputTokens !== undefined && output.usage.lastCallUnknown !== true
        ? { inputTokens: output.usage.inputTokens }
        : {}),
      ...(output.usage?.outputTokens !== undefined && output.usage.lastCallUnknown !== true
        ? { outputTokens: output.usage.outputTokens }
        : {}),
      ...(output.usage?.cachedTokens !== undefined && output.usage.lastCallUnknown !== true
        ? { cachedTokens: output.usage.cachedTokens }
        : {}),
      ...(output.usage?.iterations !== undefined
        ? {
            iterations: output.usage.iterations,
            inputTokensTotal: output.usage.inputTokensTotal,
            // ★출력 합계도 함께 (2026-08-09). 어댑터에만 넣고 여기를 안 봐서 이벤트에
            //  안 실렸다 — 페이로드가 **필드별 명시 복사**라 새 필드는 여기도 고쳐야 한다.
            //  "계약 바꿨으면 소비처 전수" 를 오늘만 세 번째로 밟았다.
            outputTokensTotal: output.usage.outputTokensTotal,
            cachedTokensTotal: output.usage.cachedTokensTotal,
          }
        : {}),
      // 턴 실비용 — 층 선택을 여기서 한 번(`turn-spend.ts`). 화면·잡 합계는 이걸 읽는다.
      ...(() => {
        const spend = turnSpend(output.usage);
        return spend !== undefined ? { spend } : {};
      })(),
      ...(input.subagentDepth !== undefined
        ? { subagentDepth: input.subagentDepth }
        : {}),
      ...(input.workerDepth !== undefined
        ? { workerDepth: input.workerDepth }
        : {}),
    };
    // ★표 반증 탐지 — 성공한 호출의 입력이 표의 상한을 넘으면 그 칸은 확실히 틀렸다.
    //  손으로 관리하는 앵커 목록 없이 **모든 모델**이 덮인다(적대 검토 B-F4).
    {
      const inTok = (payload as { inputTokens?: unknown }).inputTokens;
      if (typeof inTok === "number" && Number.isFinite(inTok)) {
        const msg = contextWindowContradiction(spec.model, inTok);
        if (msg !== null) console.warn(msg);
      }
    }
    getEventBus().publish({
      type: "llm.turn_done",
      ts: Date.now(),
      payload: payload as unknown as Record<string, unknown>,
    });
  } catch (pubErr) {
    console.error("llm-runtime: turn_done publish failed:", pubErr);
  }
};

/**
 * 취소로 끝난 시도 — 실패가 아니므로 `turn_error` 를 내지 않지만(건강 점검·실패 집계 제외),
 * 그 시도가 쓴 사용량은 보고되지 않았다는 사실은 남긴다. 없으면 잡 합계가 완전한 값처럼 보인다.
 */
const publishTurnCancelled = (
  spec: ModelSpec, input: RegionASdkInput, durationMs: number, received?: RequestUsageEntry[],
): void => {
  if (input.internal === true) return;
  try {
    getEventBus().publish({
      type: "llm.turn_cancelled",
      ts: Date.now(),
      payload: {
        channel: input.channel,
        threadKey: input.threadKey,
        adapter: adapterLabel(spec.adapter),
        durationMs,
        ...(spec.model !== "" ? { model: spec.model } : {}),
        // 취소 전에 이미 완료된 요청의 보고 사용량 — 시도 전체는 여전히 미확인이다(장부가 하한으로 센다).
        ...(received !== undefined && received.length > 0 ? { requestUsageEntries: received } : {}),
      },
    });
  } catch (pubErr) {
    console.error("llm-runtime: turn_cancelled publish failed:", pubErr);
  }
};

const publishTurnError = (
  spec: ModelSpec,
  /**
   * ★이 실패 뒤에 **실제로 시도할 다음 모델이 있는가** (2026-07-30).
   * 대시보드는 지금까지 무조건 "다른 모델로 이어서 시도합니다" 를 붙였는데, 단일 모델
   * 세션(의도적 설정)에서는 **항상 거짓말**이었다 — 사용자는 오지 않을 답을 기다린다.
   * 실측(외부 설치본 27분 과부하): `시도=codex-oauth:gpt-5.6-sol` 7회 전부 후보 0인데 그 문구가 떴다.
   */
  hasFallback: boolean,
  input: RegionASdkInput,
  e: unknown,
  durationMs: number,
  /**
   * 부작용 이후 폴백을 막은 사유 — 있으면 **머리에** 놓는다 (2026-09-15, 레드팀 P3).
   * ★꼬리에 붙이면 아래 `TURN_ERROR_MESSAGE_CAP` 이 **머리부터** 자르므로 긴 오류에선
   *  사유가 통째로 사라진다. 같은 파일이 이미 겪은 실패 모양이다(485자에 해설 유실).
   */
  blockedReason?: string,
  /** 실패 전에 이미 완료된 요청의 보고 사용량(`takeReceivedUsage`). 시도 전체는 여전히 미확인이다. */
  received?: RequestUsageEntry[],
): void => {
  try {
    const raw = errorDetail(e);
    const detail =
      blockedReason === undefined ? raw : `${blockedReason}\n${raw}`;
    // 상한을 넘는 글은 **자르기 전에 가린다** — 출구의 가림은 자른 뒤라, 상한에 걸친 비밀값은 반쪽이 되어 빠져나간다.
    //  줄 단위로 — 출구는 줄바꿈이 이스케이프된 글을 보므로, 통째로 가리면 `Bearer\nBearer <토큰>` 에서 라벨만 먹는다.
    const shown = detail.length > TURN_ERROR_MESSAGE_CAP
      ? detail.replace(/[^\x00-\x1f]+/g, (line) => redactSecrets(line))
      : detail;
    const truncated = shown.length > TURN_ERROR_MESSAGE_CAP;
    // 해제 시각 — **등록된 쿨다운을 조회**한다(문자열을 여기서 다시 파싱하지 않는다:
    //  같은 판단이 두 곳에 생기면 반드시 갈린다). 0 이면 한도 실패가 아니거나 미등록.
    const remainMs = cooldownRemainingMs(spec);
    const payload: RegionATurnErrorPayload = {
      channel: input.channel,
      threadKey: input.threadKey,
      adapter: adapterLabel(spec.adapter),
      ...(remainMs > 0 ? { cooldownUntilTs: Date.now() + remainMs } : {}),
      // 등록과 같은 판정(`registerCooldownIfRateLimited`) — 이 턴의 오류가 어느 쪽인지 모르면 싣지 않는다.
      ...(remainMs > 0 && classifyCooldown(e, raw) !== null ? { cooldownReason: classifyCooldown(e, raw)! } : {}),
      durationMs,
      ok: false,
      errorKind: classifyTurnError(e),
      hasFallback,
      ...(e instanceof Error && e.name !== "Error" ? { errorName: e.name } : {}),
      message: truncated ? `${shown.slice(0, TURN_ERROR_MESSAGE_CAP - 1)}…` : shown,
      ...(truncated ? { messageTruncated: true as const } : {}),
      ...(spec.model !== "" ? { model: spec.model } : {}),
      ...(input.subagentDepth !== undefined
        ? { subagentDepth: input.subagentDepth }
        : {}),
      ...(input.workerDepth !== undefined
        ? { workerDepth: input.workerDepth }
        : {}),
      ...(received !== undefined && received.length > 0 ? { requestUsageEntries: received } : {}),
    };
    getEventBus().publish({
      type: "llm.turn_error",
      ts: Date.now(),
      payload: payload as unknown as Record<string, unknown>,
    });
  } catch (pubErr) {
    console.error("llm-runtime: turn_error publish failed:", pubErr);
  }
};

// ─── 어댑터 쿨다운(서킷 브레이커) — 2026-07-17, 사용자 확정 ───────────────────
// "폴백되면 에러 안 올려도 됨, 대신 죽은 어댑터 ~10분 쿨다운" — rate-limit/사용량한도로
// 죽은 어댑터를 매 턴 재두드리는 통신 낭비 제거. 키는 provider(운반값 있으면)·adapter
// (레거시 spec) — poolDiversityWarning/cooldownKey 와 동일 관용구(다대일 openai 어댑터도
// provider 로 구분). 어댑터별 분기 0(문자열 휴리스틱만, 원칙 2 LLM-agnostic 하드게이트).
// 429/사용량한도만 대상 — 일반 에러·모델거부·네트워크는 미등록(기존 폴백 로직 그대로).
const cooldownUntil = new Map<string, number>();

/**
 * 긴 쿨다운을 실제로 찔러보는 간격(ms). env `COOLDOWN_PROBE_INTERVAL_MS`. **기본 4시간.**
 *
 * ★2시간 → 4시간 (2026-08-01, 사용자 결정). 탐침은 공짜가 아니다 — 실패하면 그 턴이
 *  `llm.turn_error` 로 기록되고(실측: 4일 한도 중 하루 12건), 폴백까지 한 박자 늦어진다.
 *  조기 회복을 놓치는 최대 지연이 2h→4h 로 늘지만, 실측 한도는 수일 단위라 그 비율에서
 *  4시간은 여전히 촘촘하다. **탐침 빈도는 "얼마나 빨리 알고 싶은가" 와 "얼마나 자주
 *  헛치는가" 의 교환**이고, 수일짜리 한도에선 후자가 크다.
 */
export const COOLDOWN_PROBE_INTERVAL_MS = ((): number => {
  const raw = process.env.COOLDOWN_PROBE_INTERVAL_MS;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 4 * 60 * 60_000;
})();

// 명시 값(resets_in_seconds/retry-after) 없을 때 기본. 상한은 오파싱·비정상 값 방어일 뿐
// (실측 codex usage_limit_reached 는 수일(예 5.7일=492480s) 지속 — 그 값은 "정확히" 존중해야
// 무의미 재탐 0 이 성립한다. 24h 로 잡으면 실측 사례 자체가 잘려나가 모순 → 7일로 넉넉히
// 잡아 정상 다일(多日) 한도는 그대로 통과시키고, 진짜 비정상(파싱버그로 인한 천문학적 값)만 방어).

// rate-limit/사용량한도 식별 — src/index.ts formatRegionAError · worker-jobs.ts
// humanizeWorkerError 와 동형 문자열 휴리스틱(진실 통일, 신규 분류축 아님).
// resets_in_seconds(codex 실측) / retry-after(HTTP 표준) 초 단위 파싱 → ms. 없으면 null
// (호출자가 DEFAULT_COOLDOWN_MS 로 강등). src/index.ts 의 동일 정규식과 진실 통일.
// 쿨다운 키 — provider 명시 우선(다대일 openai 어댑터를 ollama/google/openai 로 구분),
// 없으면 adapter(레거시 spec). specLabel/poolDiversityWarning 과 동일 관용구.
const cooldownKey = (spec: ModelSpec): string => spec.provider ?? spec.adapter;

// 남은 쿨다운(ms). 만료됐으면 엔트리 정리하고 0 반환(다음 조회부터 쿨다운 아님).
// export — 격리 검증(_workspace)이 등록/해제 결과를 직접 조회.
//
// ★**모델 축은 두지 않는다** (2026-08-13, 사용자 결정: "모델 돌리는 거 빼는 게 낫겠어").
//  하루 전엔 과부하난 모델을 쉬게 해 다음 턴부터 **다른 모델로 회전**시켰는데, 그러면
//  사용자가 모르는 사이에 답하는 모델이 바뀐다 — "이 모델을 쓸 때 어떤가" 가 흐려진다.
//  이제 매 턴은 **항상 선호 모델에서 시작**하고, 그 턴이 실패하면 그 턴 안에서만 풀의
//  다음 spec 으로 넘어간다(원래 있던 동작 · 사용자에게 폴백 통지가 나간다).
//  한도(계정 축)는 그대로 provider 단위로 쉰다 — 같은 계정의 다른 모델로 옮겨봐야 소용없다.
export const cooldownStatus = (
  spec: ModelSpec,
): { key: string; remainingMs: number } => ({
  key: cooldownKey(spec),
  remainingMs: remainingForKey(cooldownKey(spec)),
});

export const cooldownRemainingMs = (spec: ModelSpec): number =>
  cooldownStatus(spec).remainingMs;

const remainingForKey = (key: string): number => {
  const now = Date.now();
  // ★진실은 DB (2026-07-28). 메모리 Map 만 보면 **다른 프로세스가 지운 것**(재인증 CLI,
  //  다른 인스턴스)이 돌고 있는 데몬에 안 먹혀 "인증했는데 왜 계속 폴백하지" 가 된다
  //  (실사고: codex 재인증 후에도 4일치 쿨다운이 그대로 남음). Map 은 DB 조회 실패 시의
  //  폴백 캐시로만 둔다 — 조회는 PK 단건이라 비용 무시.
  try {
    const row = getCooldownRow(key, now);
    if (row === null) {
      cooldownUntil.delete(key); // 캐시 동기화.
      // ★통지 표시도 같이 푼다 (2026-09-29 전체 검토). 다른 프로세스(터미널 `claude-auth`·`codex-auth`)가 DB 에서
      //  풀면 이 데몬의 표시는 그대로라, 새 토큰도 거부될 때 재등록이 «이미 알렸다» 로 **조용히** 끝났다.
      //  쉼이 끝났으면 다음 쉼은 새 사건이다 — 해제·만료·다른 프로세스 전부 여기 한 곳에서.
      announcedUntil.delete(key);
      return 0;
    }
    cooldownUntil.set(key, row.untilTs);
    // ★주기 탐침 (2026-07-28, 사용자 실측) — 백엔드가 알려준 해제 시각은 **힌트지 사실이
    //  아니다**. codex 는 그 날짜보다 일찍 풀리는 경우가 관측됐다. 시계만 믿고 며칠을
    //  기다리면 이미 풀린 백엔드를 계속 놀린다(그동안 폴백 비용을 계속 낸다).
    //  긴 쿨다운에 한해 일정 간격으로 **실제로 한 번 찔러본다** — 성공하면
    //  clearCooldownOnSuccess 가 즉시 해제하고, 아직이면 429 로 다시 등록될 뿐이다
    //  (자기교정). 탐침 시각을 영속해 재시작이 탐침 폭주가 되지 않게 한다.
    const remaining = row.untilTs - now;
    if (
      remaining > COOLDOWN_PROBE_INTERVAL_MS &&
      now - row.lastProbeTs >= COOLDOWN_PROBE_INTERVAL_MS
    ) {
      markCooldownProbe(key, now);
      console.log(
        `llm-runtime: '${key}' 쿨다운 탐침 — 남은 ${Math.round(remaining / 3600000)}시간이지만 ` +
          `${Math.round(COOLDOWN_PROBE_INTERVAL_MS / 3600000)}시간마다 한 번 실제로 시도합니다(조기 회복 감지).`,
      );
      return 0; // 이번 한 번만 통과 — 실패하면 429 로 재등록된다.
    }
    return remaining;
  } catch {
    // DB 조회 실패 — 쿨다운을 "없음" 으로 오판하면 죽은 백엔드를 다시 두드린다.
    // 메모리 캐시로 폴백(보수적).
    const cached = cooldownUntil.get(key);
    if (cached === undefined) return 0;
    const remaining = cached - now;
    if (remaining <= 0) {
      cooldownUntil.delete(key);
      return 0;
    }
    return remaining;
  }
};

// 관측 — 진입/스킵/해제를 이벤트로(대시보드/진단 "N분 남음" 가시화). best-effort
// (publishTurnDone/Error 와 동형 try/catch) — 발행 실패가 쿨다운 로직·턴에 무영향.
const publishCooldownEvent = (
  action: "enter" | "skip" | "clear",
  key: string,
  remainingMs: number,
): void => {
  try {
    getEventBus().publish({
      type: "llm.cooldown",
      ts: Date.now(),
      payload: { action, key, remainingMs },
    });
  } catch (pubErr) {
    console.error("llm-runtime: cooldown event publish failed:", pubErr);
  }
};

// 쿨다운 스킵 선별 — runPool 이 쓴다(로직 단일 소스). 용량 필터(`withinCapacity`) → 쿨다운 필터(`eligibleOf`) 두 단계이고, rate-limit 걸린
// spec 은 제외하되 ★전부 쿨다운이면 용량을 지난 풀 그대로(last-resort) — 유효 풀이 비어 턴이 응답 0 으로 죽으면 안 됨(쿨다운은 최적화일 뿐,
// 하드 차단 아님). ★두 단계로 나눈 이유(2026-10-23): 재개 시각 판정(`poolReadyAt`)이 **같은 용량 필터 결과**를 봐야 한다. 합친 함수
// `selectEligiblePool` 은 그 뒤로 부르는 곳이 없어 지웠다(죽은 export).
/**
 * 용량 필터 — 쿨다운 선별의 앞 단계. ★재개 시각 판정(`poolReadyAt`)이 **같은 후보 집합**을 보도록 뺐다(같은 판단 두 벌 금지,
 *  2026-10-23 한도 자동 이어가기 §3.2). 동작은 그대로다.
 */
const withinCapacity = (
  pool: ModelSpec[],
  inputChars: number,
  cwd?: string,
): ModelSpec[] => {
  // ★용량 스킵 (2026-07-26) — 입력이 그 모델의 관측 상한을 넘으면 **아예 호출하지 않는다**.
  //
  //  동기(실측): 60만자 넘는 요청이 codex 에서 매번 빈 응답으로 돌아왔고(오류조차 아님),
  //  20초를 버린 뒤 다음 모델로 폴백해 결국 성공했다. 앱은 멀쩡해 보이지만 매 호출 20초를
  //  버리고, 사용자는 원인을 모른다.
  //
  //  ★이건 "폴백으로 결함 덮기" 가 아니라 **처음부터 감당 가능한 모델을 고르는 것**이다.
  //   [[feedback_no_cross_adapter_fallback]] 이 금지하는 건 결함을 가리는 폴백이지,
  //   용량에 맞는 라우팅이 아니다. 한도는 관측값이라 코드가 아닌 settings 에서 온다.
  //
  //  한도 미설정 모델은 그대로 통과 — 모르는 것에 추측 한도를 씌우지 않는다.
  const limits = inputChars > 0 ? loadModelInputLimits(cwd) : new Map<string, number>();
  const fits = pool.filter((spec) => {
    // ★키는 `provider:model`(specLabel) — 쿨다운 키(provider 단위)와 다르다. 용량은
    //  같은 provider 안에서도 모델마다 다르므로 모델까지 구분해야 한다.
    const cap = limits.get(specLabel(spec));
    if (cap === undefined || inputChars <= cap) return true;
    console.warn(
      `llm-runtime: '${specLabel(spec)}' 입력 ${inputChars.toLocaleString()}자 > 상한 ` +
        `${cap.toLocaleString()}자 — 호출 없이 스킵(용량 초과).`,
    );
    return false;
  });
  // 전부 초과여도 풀을 비우지 않는다 — 상한은 관측값(추정)이라 하드 차단이면 오관측 하나가
  // 턴을 통째로 죽인다. 마지막엔 그냥 시도해 본다(쿨다운의 last-resort 와 같은 태도).
  return fits.length > 0 ? fits : pool;
};

/** 쿨다운 필터 — 쿨다운 선별의 뒤 단계(전부 쉬는 중이면 받은 풀 그대로 = last-resort). */
const eligibleOf = (sized: ModelSpec[]): ModelSpec[] => {
  const eligible = sized.filter((spec) => {
    const { key, remainingMs: remaining } = cooldownStatus(spec);
    if (remaining <= 0) return true;
    console.warn(
      `llm-runtime: '${key}' 쿨다운 중(${Math.ceil(remaining / 60000)}분 남음) — 스킵.`,
    );
    publishCooldownEvent("skip", key, remaining);
    return false;
  });
  return eligible.length > 0 ? eligible : sized;
};

/**
 * 현재 쿨다운 중인 provider 목록 — `/status` 표시용 (2026-07-27).
 *
 * ★왜 필요한가(실사고): ChatGPT Plus 주간 한도 소진으로 codex 가 **6일간** 쿨다운에
 *  들어갔는데, 그 사실이 로그 외 어디에도 안 보였다. 폴백(claude)이 받아내 서비스는
 *  안 끊겼지만 사용자는 "왜 codex 를 안 쓰지?" 를 확인할 방법이 없었다.
 *  **푸시는 안 한다**(폴백이 정상 동작하므로 알림은 노이즈 — 사용자 판단).
 *  물어봤을 때 보이기만 하면 된다.
 *
 * 만료분은 자연히 빠진다(cooldownRemainingMs 가 만료 엔트리를 정리).
 */
export const listActiveCooldowns = (): { key: string; remainingMs: number }[] => {
  const now = Date.now();
  // ★표시도 **집행과 같은 소스**를 본다 (2026-07-29 검토). 종전엔 메모리 Map 만 읽어,
  //  집행(cooldownRemainingMs)은 DB 를 보는데 /status·/cooldown 은 다른 답을 했다.
  //  실측 시나리오: 다른 프로세스(codex-auth)가 DB 를 지우면 표시엔 계속 남고, 반대로
  //  DB 에만 있으면 표시는 비었는데 집행은 계속 막는다 = 자기 잠금 재발 경로.
  try {
    const rows = loadLiveCooldowns(now);
    for (const r of rows) cooldownUntil.set(r.key, r.untilTs); // 캐시 동기화.
    for (const key of [...cooldownUntil.keys()]) {
      if (!rows.some((r) => r.key === key)) cooldownUntil.delete(key);
    }
    return rows
      .map((r) => ({ key: r.key, remainingMs: r.untilTs - now }))
      .filter((c) => c.remainingMs > 0)
      .sort((a, b) => b.remainingMs - a.remainingMs);
  } catch {
    // DB 조회 실패 — 메모리 폴백(보수적: 있는 것을 없다고 하지 않는다).
    const out: { key: string; remainingMs: number }[] = [];
    for (const [key, until] of cooldownUntil) {
      const remaining = until - now;
      if (remaining > 0) out.push({ key, remainingMs: remaining });
    }
    return out.sort((a, b) => b.remainingMs - a.remainingMs);
  }
};

// 실패가 rate-limit 이면 쿨다운 등록(문자열 미매칭 → no-op, 기존 폴백 로직 그대로).
// errorDetail(cause 포함) 문자열로 판정 — isModelRejected 와 동일 지점(facade 단일 휴리스틱).
// export — 격리 검증(_workspace)이 mock 어댑터 없이 직접 호출.
/**
 * 부팅 복원 — 만료 전 쿨다운을 메모리 Map 으로 되살린다. 데몬 부팅 1회 호출.
 * 실패해도 빈 상태로 시작(종전 동작) — 쿨다운은 최적화지 정합성 요건이 아니다.
 */
export const restoreCooldowns = (): void => {
  const live = loadLiveCooldowns(Date.now());
  for (const { key, untilTs } of live) cooldownUntil.set(key, untilTs);
  if (live.length > 0) {
    console.log(
      `llm-runtime: 쿨다운 ${live.length}건 복원 — ${live
        .map((c) => `${c.key}(${Math.ceil((c.untilTs - Date.now()) / 60000)}분 남음)`)
        .join(", ")}`,
    );
  }
};

export { isRateLimited, parseCooldownMs };

/**
 * @returns 이번 호출로 **새로 쿨다운에 들어갔으면** 그 정보, 아니면 null.
 *
 * ★"새로" 를 구분하는 이유 (2026-08-01): 쿨다운 중에도 4시간마다 탐침이 돈다. 탐침이
 *  실패하면 429 로 여기 다시 들어와 쿨다운을 재등록하는데, 그걸 전부 "진입" 으로 치면
 *  사용자에게 **4시간마다 같은 통지**가 간다(4일 한도면 24통). 상태가 바뀐 순간에만
 *  알려야 한다 — 알림의 기준은 "실패했다" 가 아니라 **"상태가 바뀌었다"** 다.
 */
// ★요약 호출도 같은 쿨다운 규칙을 지키게 한다 (2026-08-01).
//  히스토리 압축은 codex 어댑터 **안**에서 일어나 이 판정에 닿을 수 없었다(어댑터→index 는
//  순환). 그래서 메인 턴이 쿨다운으로 건너뛰는 동안에도 요약만 계속 때려 실패했고, 그때마다
//  oldest-drop 으로 맥락이 잘렸다. 판정은 여기 하나로 두고 **포트로 내려보낸다**
//  (index→history 는 순환이 아니다 — history 는 index 를 import 하지 않는다).
const summarizerCooldownPort: CooldownPort = {
  remainingMs: (key) => {
    const now = Date.now();
    try {
      const row = getCooldownRow(key, now);
      return row === null ? 0 : Math.max(0, row.untilTs - now);
    } catch {
      return 0; // 조회 실패가 요약을 막지 않는다(관측 심이 기능을 죽이면 안 된다).
    }
  },
  register: (key, detail) => {
    const auth = !isRateLimited(detail) && isAuthRejected(detail);
    if (!isRateLimited(detail) && !auth) return; // 한도·인증 거부가 아닌 실패는 쿨다운 대상이 아니다.
    const ms = auth ? AUTH_COOLDOWN_MS : parseCooldownMs(detail) ?? DEFAULT_COOLDOWN_MS;
    const untilTs = Date.now() + ms;
    cooldownUntil.set(key, untilTs);
    saveCooldown(key, untilTs);
    console.warn(
      `llm-runtime: '${key}' ${auth ? "인증 거부" : "rate-limited"}(요약 경로) — ${Math.ceil(ms / 60000)}분 쿨다운 등록 ` +
        `(해제 ${new Date(untilTs).toLocaleString("ko-KR")}).`,
    );
    publishCooldownEvent("enter", key, ms);
  },
};
setSummarizerCooldownPort(summarizerCooldownPort);
/** 검사용 — 요약 경로의 쿨다운 등록을 실제 객체로 부른다(레드팀 M3: 이 분기가 무검사였다). */
export const __summarizerCooldownPortForTest = summarizerCooldownPort;

/**
 * 이 실패가 쿨다운 대상인가(한도·인증 거부) — 등록(`registerCooldownIfRateLimited`)과 재개 시각 판정(`runPool`)이 같이 쓴다(2026-10-23).
 * ★도구 하드 상한은 우리가 끊은 것이라 백엔드 한도·인증과 무관하다 — 그리고 문장에 **서드파티 도구 이름**이 들어간다
 *  (`rate_limit_status` 같은 이름이면 아래 패턴이 «한도» 로 읽고 그 모델을 쉬게 한다). 분류 전에 뺀다.
 * ★인증 거부도 쉬게 한다 (2026-09-26) — 재로그인 전까지 매 턴 다시 해도 같은 401 이다.
 *  판정은 `classifyCooldown` 한 곳 — 어댑터의 구조화 한도 신호(SDK rate_limit_event)가 문구보다 먼저다(2026-10-10).
 */
const cooldownKindOf = (e: unknown): "limit" | "auth" | null =>
  e instanceof ToolHangError ? null : classifyCooldown(e, errorDetail(e));

/**
 * **이 풀을 언제 다시 쓸 수 있나** — 한도로 끝난 턴의 재개 시각 (2026-10-23, 설계 §3.2).
 * 용량 필터를 지난 후보 중 **이번 실행에서 한도 아닌 이유로 실패하지 않은** 후보마다 장부의 해제 시각(없으면 지금)의 최솟값.
 * ★«쿨다운이 없다» ≠ «쓸 수 있다» — 이번 턴에서 구조적으로 실패한 후보(자격 증명 없음·모델 거부·인증 거부)는 쿨다운 행이 없어
 *  세면 «지금 가능» 이 되므로 뺀다(사전 조회 없이 그 턴이 이미 본 결과만 쓴다). 탐침 부작용(`markCooldownProbe`) 없음.
 * 모두 빠지면 undefined(재개하지 않는다).
 */
const poolReadyAt = (
  sized: readonly ModelSpec[],
  failedOther: ReadonlySet<ModelSpec>,
  now: number = Date.now(),
): number | undefined => {
  let best: number | undefined;
  for (const spec of sized) {
    if (failedOther.has(spec)) continue;
    const key = cooldownKey(spec);
    let at: number;
    try {
      at = getCooldownRow(key, now)?.untilTs ?? now;
    } catch {
      at = cooldownUntil.get(key) ?? now; // DB 조회 실패 — 집행과 같은 보수적 폴백(메모리 캐시).
    }
    const ready = Math.max(now, at);
    if (best === undefined || ready < best) best = ready;
  }
  return best;
};

export const registerCooldownIfRateLimited = (
  spec: ModelSpec,
  e: unknown,
): { key: string; untilTs: number; reason: "limit" | "auth" } | null => {
  const kind = cooldownKindOf(e);
  if (kind === null) return null;
  const detail = errorDetail(e);
  const auth = kind === "auth";
  const limitMs = auth ? null : limitCooldownMs(e, detail);
  const parsed = limitMs?.ms ?? null;
  const ms = auth ? AUTH_COOLDOWN_MS : parsed ?? DEFAULT_COOLDOWN_MS;
  const key = cooldownKey(spec);
  const untilTs = Date.now() + ms;
  cooldownUntil.set(key, untilTs);
  saveCooldown(key, untilTs); // 영속 — 재시작해도 죽은 백엔드를 다시 두드리지 않게.
  console.warn(
    // ★출처 분기 병기 (2026-07-30) — "8228분"이 백엔드가 말한 값인지, 파싱 실패로 기본값
    //  인지, 비정상 값이 7일 상한에 잘린 건지 로그만으로는 구분이 안 됐다. 상수를 외워야
    //  산술로 추론해야 했고, 그게 "6일 공백" 사고에서 답을 못 낸 질문이었다.
    `llm-runtime: '${key}' ${auth ? "인증 거부" : "rate-limited"} — ${Math.ceil(ms / 60000)}분 쿨다운 등록 ` +
      `(${auth ? "인증 거부 기본값 — 재로그인·성공·4시간 탐침이 먼저 푼다" : parsed === null ? "기본값" : ms >= MAX_COOLDOWN_MS ? "상한 클램프" : limitMs?.source === "event" ? "SDK 한도 신호" : "백엔드 지정(문구)"}, ` +
      `해제 ${new Date(untilTs).toLocaleString("ko-KR")}).`,
  );
  publishCooldownEvent("enter", key, ms);
  // ★«이 턴에서 처음 등록했나» 가 아니라 «이 쿨다운을 **이미 알렸나**» 로 가른다 (2026-09-26 싱크
  //  레드팀 P4). 종전엔 요약 경로·내부 호출이 먼저 **조용히** 등록하면 본 턴이 «이미 쉬는 중» 으로
  //  보고 통지를 건너뛰어, 인증 거부 안내가 바로 그 사고 경로(요약이 본 호출보다 먼저 401)에서 영영
  //  안 나갔다. 알렸다는 표시는 **실제로 알린 자리**(markCooldownAnnounced)만 남긴다.
  //  탐침 실패의 재등록은 표시가 살아 있으므로 여전히 조용하다(4시간마다 같은 말 = 소음).
  if ((announcedUntil.get(key) ?? 0) > Date.now()) {
    // 이미 알린 사건이 연장됐다(탐침 실패의 재등록) — 표시도 새 해제 시각까지 늘린다. 안 늘리면 첫 해제
    //  시각이 지나는 순간 같은 사건을 새 사건으로 보고 다시 알렸다(인증 12시간마다 재통지 — 재검토 F2).
    announcedUntil.set(key, untilTs);
    return null;
  }
  return { key, untilTs, reason: auth ? "auth" : "limit" };
};

/** 알린 쿨다운 — 키 → 알린 에피소드의 해제 시각. 메모리만(재시작 뒤 첫 실패는 한 번 다시 알린다). */
const announcedUntil = new Map<string, number>();
/** 쿨다운 통지를 **실제로 보낸** 자리가 부른다. */
export const markCooldownAnnounced = (key: string, untilTs: number): void => {
  announcedUntil.set(key, untilTs);
};

// 성공 시 조기 회복 — 만료 전이라도 실제 성공하면 즉시 해제(재탐 낭비 축소). 엔트리
// 없으면 no-op(쿨다운 아니었던 정상 어댑터 — 매 턴 no-op 오버헤드 0에 가까움).
// export — 격리 검증(_workspace)이 직접 호출.
export const clearCooldownOnSuccess = (spec: ModelSpec): void => {
  const key = cooldownKey(spec);
  announcedUntil.delete(key); // 회복했다 — 다음 쿨다운은 새 사건이라 다시 알린다.
  if (cooldownUntil.delete(key)) {
    deleteCooldown(key);
    publishCooldownEvent("clear", key, 0);
  }
};

/**
 * 쿨다운 강제 해제 — 사용자 명시 조치용(`/cooldown clear`).
 *
 * ★왜 필요한가 (2026-07-28): 쿨다운은 "호출이 성공하면" 풀리는데(clearCooldownOnSuccess),
 *  쿨다운 중엔 그 백엔드를 **아예 안 부르므로** 스스로는 절대 안 풀린다 = 자기 잠금.
 *  종전엔 재시작이 메모리를 비워 우연히 탈출구 역할을 했지만, 쿨다운을 영속으로 바꾸면서
 *  (죽은 백엔드를 매 부팅 다시 두드리던 낭비 차단) 그 우연한 탈출구가 사라졌다.
 *  그래서 **재인증·요금제 변경처럼 전제가 바뀐 경우**를 위한 명시적 해제가 필요하다.
 *  메모리와 DB 를 함께 지운다 — 한쪽만 지우면 재시작 때 되살아나거나 즉시 안 먹는다.
 *
 * @param prefix 비우면 전체. 주면 그 접두(예 "codex")로 시작하는 키만.
 * @returns 해제된 키 목록.
 */
export const clearCooldowns = (prefix?: string): string[] => {
  const want = prefix?.trim() ?? "";
  return clearCooldownsWhere((key) => want === "" || key.startsWith(want));
};

/**
 * **정확한 키만** 푼다 — 재인증처럼 «이 인증을 쓰는 쉼» 이 정해져 있을 때 (2026-09-29).
 * ★접두로 풀면(`clearCooldowns("anthropic")`) 자기 키를 쓰는 사용자 정의 provider(`anthropic-work`)까지 풀린다.
 * ★DB 행만 지우지 않는다 — 통지 표시(`announcedUntil`)가 남으면 새 토큰도 거부될 때 재등록이 **조용히** 끝났다
 *  (적대 검토 P2). 해제는 이 루틴 하나가 한다.
 */
export const clearCooldownKeys = (keys: readonly string[]): string[] =>
  clearCooldownsWhere((key) => keys.includes(key));

/**
 * **한 인증을 쓰는 쉼 전부** — 어댑터 이름(모델 미지정 기본 spec 의 키) + 그 어댑터를 타는 provider 전부.
 * ★손 목록을 두지 않는다 — 사용자 정의 provider 가 claude·codex 어댑터를 타면 **같은 자격**을 쓴다(claude 어댑터는
 *  provider 연결 정보를 안 읽고, codex 는 OAuth 하나다). 종전엔 `anthropic`·`claude` 만 풀어 `work:*` 같은 provider 는
 *  재인증 뒤에도 12시간 건너뛰었다(2026-09-29 전체 검토).
 */
export const authCooldownKeysFor = (adapter: RegionAAdapter): string[] => {
  const keys = new Set<string>([adapter]);
  for (const p of listProviderNames()) {
    if ((PROVIDER_TO_ADAPTER[p] ?? userProviderAdapter(p)) === adapter) keys.add(p);
  }
  return [...keys];
};

/** 재인증·자격 변경 = 이전 판정 무효 — 그 인증을 쓰는 쉼을 한 루틴으로 푼다(claude·codex 로그인, 인증값 따라가기 공용). */
export const clearAuthCooldowns = (adapter: RegionAAdapter): string[] => clearCooldownKeys(authCooldownKeysFor(adapter));

/**
 * **홈 `.env` 의 인증값을 따라가고, 바뀐 자격의 쉼을 푼다** — 입구마다 부른다(인바운드 핸들러·`runRegionA`).
 * ★자격이 바뀌면 쉼도 끝이다 — 전용 재인증 도구만 풀면 `.env` 를 손으로 고친 경우·옛 플러그인 경로는 고친 뒤에도
 *  12시간 쉬었다(2026-09-29 전체 검토). 어느 쓰기든 여기서 같이 풀린다.
 */
export const followHomeCredentials = (): void => {
  const adapters = new Set(refreshHomeCredentials().map((k) => credentialAdapterOf(k)));
  for (const a of adapters) {
    if (a === undefined) continue;
    const cleared = clearAuthCooldowns(a);
    if (cleared.length > 0) console.log(`[env] 자격이 바뀌어 쉼을 풀었습니다: ${cleared.join(", ")}`);
  }
};

const clearCooldownsWhere = (match: (key: string) => boolean): string[] => {
  const cleared: string[] = [];
  // ★DB 에만 있는 행도 대상 (2026-07-29 검토). 메모리 Map 만 순회하면, 다른 프로세스가
  //  등록했거나 이 프로세스가 아직 안 읽은 쿨다운은 "해제할 게 없습니다" 라고 답해 놓고
  //  집행은 계속 막힌다 — c8a702e 가 없애려던 자기 잠금이 그대로 재발한다.
  try {
    for (const r of loadLiveCooldowns(Date.now())) cooldownUntil.set(r.key, r.untilTs);
  } catch {
    /* DB 조회 실패 — 메모리에 있는 것만이라도 해제 */
  }
  for (const key of [...cooldownUntil.keys()]) {
    if (!match(key)) continue;
    cooldownUntil.delete(key);
    announcedUntil.delete(key); // 사람이 풀었다 — 다시 막히면 새 사건으로 알린다.
    try {
      deleteCooldown(key);
    } catch {
      /* DB 실패해도 메모리는 풀렸다 — 다음 부팅에 되살아나면 다시 해제 가능 */
    }
    publishCooldownEvent("clear", key, 0);
    cleared.push(key);
  }
  return cleared;
};


// V5 — 응답 후 어댑터 무관 통합 처리. 어댑터 차이는 jsonlPath 유무로 표현.
/**
 * «현재 세션 컨텍스트» 묶음 — **이 요청**의 값만(`core/session-context.ts`). 창·압축 기준은 어댑터가 그 시도에서 확정해 실은 것
 *  (`output.contextPolicy`)을 그대로 쓴다 — 응답 뒤 설정을 다시 읽지 않는다(요청 중 설정 변경·보고 모델명 차이로 기준이 갈린다).
 *  어댑터가 싣지 않았으면 기준 모름(입력만). 모델 최대치는 `/status` 와 같은 표(`lookupContextWindow`).
 */
const recordMainContext = (spec: ModelSpec, input: RegionASdkInput, output: RegionASdkOutput): void => {
  try {
    const provider = spec.provider ?? ADAPTER_TO_PROVIDER[spec.adapter];
    const model = output.model !== undefined && output.model !== null && output.model !== "" ? output.model : output.modelUnknown === true ? "" : spec.model;
    const input_ = currentUsage(output).input;
    const policy = output.contextPolicy;
    const c = policy?.compaction;
    recordSessionContext(input.threadKey, {
      provider,
      adapter: adapterLabel(spec.adapter),
      model,
      measuredAt: Date.now(),
      // 미보고(undefined)·마지막 호출 모름(null) 모두 «미측정» — 세션 행과 달리 이전 값을 들고 오지 않는다.
      inputTokens: typeof input_ === "number" ? input_ : null,
      modelMaxTokens: lookupContextWindow(model) ?? null,
      effectiveWindowTokens: policy?.effectiveWindowTokens ?? null,
      compaction: c?.kind ?? null,
      compactionTriggerChars: c?.kind === "history" ? c.triggerChars : null,
      keepPercent: c?.kind === "history" ? c.keepPercent : null,
    });
  } catch (e) {
    console.error("llm-runtime: session context record failed:", e);
  }
};

/** 이력에 남기는 사용자 글 — 어댑터가 프롬프트에 붙이는 것과 같은 첨부 블록을 앞에 둔다. */
const storedUserText = (input: RegionASdkInput): string => {
  const attachmentBlock = formatAttachments(input.attachments);
  return attachmentBlock.length > 0 ? `${attachmentBlock}\n\n${input.text}` : input.text;
};

/**
 * 되돌릴 수 없는 도구가 시작된 뒤 실패한 턴을 이력에 남긴다(2026-12-22). `persistOutput` 은 성공만 적어서, 연결이 돌아온 뒤
 *  «이어서 해줘» 를 받은 모델이 원 요청도 이미 시작된 도구도 몰랐다 — 사용자가 요청을 되풀이하면 같은 도구가 또 돈다.
 */
const persistFailedTurn = (input: RegionASdkInput, replay: ReplayGuard, e: unknown): void => {
  try {
    const channel = input.sessionChannel ?? input.channel;
    const sid = `failed-${randomUUID()}`;
    // 부분 답변 전문은 넣지 않는다 — 길면 이력 글자 상한에 걸려 이 행이나 바로 앞 원 요청이 통째로 빠진다. 원인·안내는 공급자
    //  오류 본문이 그대로 들어와 길어질 수 있어 자른다(가린 뒤에 잘라야 비밀값이 반 토막으로 남지 않는다).
    const brief = (s: string): string => redactSecrets(s).slice(0, 2_000);
    // 다른 차단 사유(문맥 구조 등)가 먼저 적혔으면 거기엔 도구 이름이 없다 — «어느 도구가 시작됐나» 는 늘 따로, 자르지 않고 적는다.
    const started = replayBlockedReason({ ...replay, blockedReason: undefined });
    appendApiTurn({
      channel,
      threadKey: input.threadKey,
      claudeSessionId: sid,
      userContent: storedUserText(input),
      assistantContent: [
        brief(errorDetail(e)),
        brief(failureNoticeOf(e) ?? ""),
        redactSecrets(replay.blockedReason ?? ""),
        redactSecrets(started),
      ].filter((part) => part !== "").join("\n\n"),
    });
    // Claude 어댑터는 세션 행이 있을 때만 이력을 싣는다 — 첫 턴이 실패한 대화엔 행이 없어 만든다(해시 없음 = resume 안 함).
    //  이미 있는 행은 건드리지 않는다(resume sid·모델 보존).
    if (getSession(channel, input.threadKey) === undefined) {
      saveSession({
        channel, threadKey: input.threadKey, claudeSessionId: sid, model: null, systemPromptHash: null, preserveSessionId: true,
      });
    }
  } catch (err) {
    console.error(`llm-runtime: failed-turn persist failed (thread=${input.threadKey}):`, err);
  }
};

const persistOutput = (
  spec: ModelSpec,
  input: RegionASdkInput,
  output: RegionASdkOutput,
): void => {
  // ★저장 여부는 «보낼 본문이 있나» 가 아니라 «정상으로 끝난 대화 턴인가» 다 (2026-11-17, `docs/decisions/2026-11-17-empty-reply-after-suggestion/REPORT.md` §12-1).
  //  본문 없이 선택지만 띄우고 정상 종료한 턴(`choiceEnd` — 제안 태그 유무와 무관)도 사용자 질문·도구 기록·세션 연결을 남긴다.
  //  그 밖의 빈 글(외부 도구 패스스루·무글 종료·명시 보고 생략 무글 턴·예상 밖 빈 결과)은 지금처럼 건너뛴다. 내부 호출·실패·취소는 여기 오지 않는다.
  if (output.sessionId === undefined) return;
  if (output.text === "" && output.choiceEnd !== true) return;
  // 건넬 것이 없는 종료(`emptyAnswer` — 보일 글도 돈 도구도 없다)는 공백뿐인 글이어도 남기지 않는다(2026-12-18) — 빈 비서 답이 다음 턴 이력에 실리지 않게.
  if (output.emptyAnswer === true) return;
  const sessionId = output.sessionId;

  // 채널/세션 분리(ADR 2026-07-15 §D1) — 세션-정체성(threads resume sid / transcript_index)
  // 은 canonical 저장 채널로 키잉. route() 가 채널 인입을 세션으로 정규화할 때 sessionChannel
  // (=SESSION_STORAGE_CHANNEL)을 실어보낸다. 미지정(매니저·스케줄러·서브에이전트·엔드포인트·
  // Phase 1 이전 채널) → channel 폴백(현행 (channel, threadKey) 키잉 그대로, 회귀 0).
  // 어댑터의 getSession(idChannel) 과 대칭 — 저장·조회가 같은 canonical 키를 봐야 계승됨.
  const idChannel = input.sessionChannel ?? input.channel;
  // 세션 행을 실제로 저장했나 — «현재 세션 컨텍스트» 는 저장 **뒤**에만 알린다.
  let saved = false;

  if (output.jsonlPath !== undefined) {
    // claude 어댑터 — SDK 자체 jsonl 이 진실 소스. saveSession 으로 claude resume sid
    // 갱신 (기존 동작 그대로) + catch-up 인덱싱 (fire-and-forget).
    try {
      saveSession({
        channel: idChannel,
        threadKey: input.threadKey,
        claudeSessionId: sessionId,
        model: output.model ?? null,
        systemPromptHash: output.systemPromptHash ?? null,
        // /status 개편 — usage 미캡처 시 undefined → store NULL-clobber 가드로 기존값 보존.
        // ★마지막 호출을 모르면 null 로 **비운다** — 보존하면 지난 턴의 숫자가 이번 턴의 현재 컨텍스트처럼 남는다(2026-10-19 아스트라 인계).
        lastInputTokens: currentUsage(output).input,
        lastOutputTokens: currentUsage(output).output,
      });
      saved = true;
    } catch (e) {
      console.error("llm-runtime: saveSession failed:", e);
    }
    // ★적재를 **그 자리에서** 한다 (2026-10-15 메시지 지점 가지치기) — 원래도 동기 함수를 마이크로태스크 뒤로 미뤄 부를 뿐이었다(꼬리만 읽음).
    //  답이 전달되기 전에 이번 답까지 적재돼 있어야 완료 턴 표식을 낼 수 있다. 실패해도 답은 그대로 간다 — 표식만 없다.
    try {
      indexJsonlIfNeeded({ channel: idChannel, threadKey: input.threadKey, claudeSessionId: sessionId, jsonlPath: output.jsonlPath });
      const mark = claudeTurnMark(randomUUID(), {
        channel: idChannel, threadKey: input.threadKey, sid: sessionId, uuid: output.lastMessageUuid, systemPromptHash: output.systemPromptHash ?? null,
      });
      if (mark !== undefined) output.turn = mark;
      else console.log(`[turn-mark] 표식 없음 — 적재 기록의 마지막 메시지가 이번 답이 아니다 thread=${input.threadKey} sid=${sessionId} uuid=${output.lastMessageUuid ?? "(없음)"}`);
    } catch (e) {
      console.error("llm-runtime: indexJsonlIfNeeded failed:", e);
    }
  } else {
    // codex·openai 어댑터 — jsonl 없음. (contract Part B v2 §B-4·B-5)
    //  - preserveSessionId:true → codex 가 threads.claude_session_id (claude SDK resume
    //    전용) 를 자기 sid 로 clobber 하지 않음 (model/last_used_at 만 갱신). claude
    //    연속 resume 무손상.
    //  - transcripts 직접 INSERT (user + assistant) 후 indexCodexTurn 으로
    //    transcript_index 에 (channel, threadKey, codex sid) 등록 → loadThreadHistory
    //    가 이 codex turn 을 thread 횡단 회수 가능 (cross-adapter 연속성 완성).
    try {
      saveSession({
        channel: idChannel,
        threadKey: input.threadKey,
        claudeSessionId: sessionId,
        model: output.model ?? null,
        systemPromptHash: output.systemPromptHash ?? null,
        preserveSessionId: true,
        // /status 개편 — codex(preserve) 경로도 usage 전달. 미캡처 시 undefined → 보존 · 마지막 호출을 모르면 null(위와 같다).
        lastInputTokens: currentUsage(output).input,
        lastOutputTokens: currentUsage(output).output,
      });
      saved = true;
    } catch (e) {
      console.error("llm-runtime: saveSession failed:", e);
    }
    try {
      // cross-adapter 0유실 — claude jsonl 은 placeholder(첨부 경로+메타)를 자연
      // 인덱싱하나 codex 는 raw text 만 INSERT 하면 이후 claude turn 의
      // loadThreadHistory 가 과거 codex 첨부 사실·경로를 소실. 어댑터가 prompt 에
      // prepend 하는 것과 *동일* formatAttachments 결과를 persist content 에도 prepend
      // (의미적으로 claude jsonl 과 동등, 중복/불일치 0). 첨부 없으면 "" → 현행 동등.
      const userContent = storedUserText(input);
      // 기록은 모델이 낸 모양 그대로(제안 태그 포함) — Claude 기록과 같은 모양이라 다음 턴 이력이 어댑터마다 갈리지 않는다.
      //  ★제안을 껐으면 다시 붙이지 않는다 — 안 그러면 «지난 답 모방» 이 꺼진 기능의 태그를 계속 낳는다(적대 검토).
      const storedAssistant = readSuggestionSettings().enabled ? withInlineSuggestion(output.text, output.nextSuggestion) : output.text;
      // 한 턴 = 한 트랜잭션(사용자 행·비서 행·도구 항목·색인) — 일부만 남지 않는다.
      appendApiTurn({
        channel: idChannel,
        threadKey: input.threadKey,
        claudeSessionId: sessionId,
        userContent,
        assistantContent: storedAssistant,
        ...(output.turnItems !== undefined ? { items: output.turnItems } : {}),
        ...(output.sentUserText !== undefined ? { userSent: output.sentUserText } : {}),
      });
      output.turn = apiTurnMark(randomUUID()); // 저장 성공 뒤에만 — 실패하면 아래 catch 로 가고 표식이 없다
    } catch (e) {
      console.error("llm-runtime: appendTranscript/indexCodexTurn failed:", e);
    }
  }
  // ★저장이 끝났으니 **다음 요청 전에 뒤에서 미리 접는다** — 요청 직전에 돌면 사용자가 그대로 기다린다(2026-09-29,
  //  외부 설치본 매 턴 3~6분). 이번 턴에 이력을 조립한 어댑터가 없으면(claude 단독 등) 아무것도 안 한다. 기다리지 않는다.
  // ★두 저장 갈래 **뒤**에 둔다 (2026-10-15 적대 검토 P1) — Codex 가 이력을 조립하고 실패해 Claude 가 답하면 저장은 Claude 갈래로
  //  가는데, 이 호출이 Codex 갈래 안에만 있어 정리가 빠졌다. 요청 때 접기는 «들어가면 멈춤» 이라 그동안 경계에서 매번 접었다.
  // ★뒤 요약을 걸기 **전**에 넣는다 — 그 요약이 저장되면 스레드 리비전이 올라 이 측정을 무효로 알린다(순서가 반대면 요약 뒤 측정이 남는다).
  if (saved) recordMainContext(spec, input, output);
  void compactHistoryAfterTurn(input.threadKey, { provider: cooldownKey(spec), modelUnchanged: input.modelUnchanged });
};

/**
 * 영역 A 통합 진입점. 어댑터 풀 폴백 + 응답 후 saveSession·transcripts 자동.
 */
// 풀 1개를 순서대로 시도 — 첫 성공 즉시 persist 후 반환. 모두 실패 시 lastError throw.
// override 경로와 env-풀 폴백 경로가 *동일* 코드로 돌아 parity 보존 (어댑터별 분기 0).
const runPool = async (
  input: RegionASdkInput,
  pool: ModelSpec[],
): Promise<RegionASdkOutput> => {
  let lastError: unknown;
  // ★★**guard 는 여기서 만들지 않는다** (2026-09-14 2차 정정, 외부 검토 P1).
  //  첫 판은 여기서 만들었는데 **풀 순회는 이 함수 바깥**(`runRegionA` 의 chain 루프)이라
  //  풀이 바뀔 때마다 새 guard 가 생겼다 — 같은 풀 안에서만 막고 **다음 풀에서 부작용이
  //  다시 일어났다**(실측: 효과 2회). 소유자는 **논리 턴**이어야 한다.
  //  여기 `??` 는 `runPool` 을 단독으로 부르는 경로의 안전망일 뿐이다.
  const replay = input.replay ?? createReplayGuard();
  // 쿨다운 스킵 — rate-limit 걸린 어댑터를 매 턴 재두드리지 않음(호출 자체를 안 함,
  // 레이턴시+통신 낭비 제거). 전부 쿨다운이면 eligibleOf 가 용량을 지난 풀 그대로
  // 반환(last-resort, 유효 풀이 비어 턴이 응답 0 으로 죽지 않게).
  const sized = withinCapacity(pool, input.text?.length ?? 0, input.cwd);
  const effectivePool = eligibleOf(sized);
  // ★한도 자동 이어가기 (2026-10-23, 설계 §3.2) — 이번 실행에서 **한도가 아닌 이유로** 실패한 후보. 재개 시각 판정이 이들을 «지금 가능» 으로 세지 않게 한다.
  //  기록만 하고 성공 경로에선 아무도 안 읽는다(평소 비용 0).
  const failedOther = new Set<ModelSpec>();
  let lastKind: "limit" | "auth" | null = null;
  /** 한도 오류를 던지기 직전 — 그 풀의 재개 시각(과 부분 실행 사유)을 오류 객체에 싣는다. 분류 호출(internal)은 재개 대상이 아니다. */
  const markResumable = (e: unknown, partialReason?: string): void => {
    if (input.internal === true) return;
    const at = poolReadyAt(sized, failedOther);
    if (at !== undefined) markLimitResume(e, at, partialReason);
  };
  /** 시도한 spec 체인 — 실패 통보가 "왜 이 어댑터냐"를 설명할 수 있게(2026-07-30). */
  const attemptChain: string[] = [];
  const poolStartedAt = Date.now();
  let specIndex = -1;
  for (const spec of effectivePool) {
    specIndex += 1;
    attemptChain.push(`${spec.adapter}:${spec.model}`);
    // 턴 종료 신호 — 한 어댑터 run() 호출(=한 턴) wall-clock 측정. 발행은 아래
    // 성공/실패 경로에서 정확히 1회 (turn_done XOR turn_error). 발행 자체는 best-effort
    // (publishTurnDone/Error 내부 try/catch) — 턴/데몬 안 죽임(임무 §4).
    const startedAt = Date.now();
    // model "" → undefined (어댑터 디폴트). input.model 로 주입.
    // provider 운반 — openai 어댑터가 self-lookup 으로 baseURL/apiKey 해석.
    // claude/codex 어댑터는 이 필드를 읽지 않음(무시) → 회귀 0.
    // ★이 객체가 곧 «이 어댑터 호출» 이다 — 실패·취소 시도의 수신 사용량을 이 호출 몫으로만 꺼낸다(`takeReceivedUsage`).
    const adapterInput: RegionASdkInput = {
      ...adapterInputFor(input, spec),
      replay, // 어댑터 내부 재시작(claude fresh·openai no-tools)도 같은 상태를 본다.
    };
    try {
      const output = await callAdapter(spec.adapter, adapterInput);
      // ★인라인 제안 뜯기 — **persist·publish 보다 앞**, 어댑터별 분기 0 (2026-08-25).
      //  여기가 세 어댑터의 유일한 합류점이라, 여기서 벗기면 transcripts·turn_done·
      //  channel.message.out·응답이 **전부** 깨끗하다. 아래 한 곳이라도 놓치면 사용자
      //  화면이나 다음 턴 히스토리에 태그가 샌다(그게 이 방식의 유일한 실패 모드다).
      //  모델이 안 붙였으면 no-op — `includes` 한 번으로 끝난다.
      // 인용 표식(Codex 웹 검색 출처 자리) — 화면·텔레그램·기록 어디에도 «citeturn0search…» 를 남기지 않는다(`citation-markers.ts`).
      //  ★표식 제거와 제안 분리는 한 함수(`visibleReply`)가 소유한다 — 어댑터의 «보일 글» 판정과 같은 정제(2026-11-17).
      applyInlineSuggestion(output);
      // turn_done — 성공 종료 1회 (parity: 세 어댑터 동일 지점). persist 전에 발행해
      // persist 예외와 무관하게 효율 지표가 남게(persist 는 자체 try/catch 라 throw 0이나
      // 안전 우선).
      // internal(분류·요약 같은 내부 단발 호출) — turn 이벤트 미발행 + persist skip. 내부 호출이
      // 사용자 턴처럼 집계·관측되지 않게 + 대화가 아니므로 transcripts/sessions 미오염. 모델 선택/폴백은 동일 경로라
      // 어댑터 락인 0.
      if (input.internal !== true) {
        publishTurnDone(spec, input, output, Date.now() - startedAt);
        // 글자당 토큰은 Codex 만 잰다 — 다른 어댑터가 늘린 글자는 보수값으로 섞는다(`token-density.ts`). ★저장보다 **먼저** — 저장이 부르는
        //  턴 뒤 요약이 섞인 비율로 상한을 잡아야 한다(늦으면 뒤에선 안 접고 다음 요청 때 접는다 — 적대 재검토 P2).
        if (spec.adapter !== "codex-oauth") {
          // 섞는 양 = 이 턴이 이력에 붙이는 것 — 발화 둘 + **도구 항목이 다음 요청에 실려 갈 크기**(OpenAI 턴은 도구 기록을 남긴다).
          try { blendTokenDensity(input.threadKey, input.text.length + output.text.length + turnItemsReplayedChars(output.turnItems)); } catch { /* 저장소 실패가 턴을 무르지 않는다 */ }
        }
        persistOutput(spec, input, output);
      }
      // 성공 — 조기 회복(만료 전이라도 쿨다운 해제). internal 호출도 해제(어댑터 헬스는
      // 대화 여부와 무관) — 엔트리 없으면 no-op.
      clearCooldownOnSuccess(spec);
      // 도구 없이 답했다(도구 미지원 모델) — 사용자에게 **한 번** 알린다. 자리는 저장 **뒤**(모델이 다음 턴에 읽는 기록엔 안 넣는다,
      //  아래 `runRegionA` 폴백 고지와 같은 규칙). 내부 호출은 값으로 쓰이니 건드리지 않는다.
      if (output.toolsDropped === true && input.internal !== true) {
        const notice = translate("srv.openai.answeredWithoutTools", { model: output.model || spec.model });
        return { ...output, text: output.text === "" ? notice : `${output.text}\n\n${notice}`, runtimeNotice: notice };
      }
      // 외부 실행기가 실은 안내(전달 여부를 모르는 추가 지시) — 자리는 위와 같이 저장 **뒤**.
      if (output.runtimeNotice !== undefined && input.internal !== true) {
        return { ...output, text: output.text === "" ? output.runtimeNotice : `${output.text}\n\n${output.runtimeNotice}` };
      }
      return output;
    } catch (e) {
      // 이 시도에서 이미 완료된 요청의 보고 사용량(어댑터가 오류에 실었으면) — 꺼내면서 지운다(한 번만 집계).
      const received = takeReceivedUsage(e, adapterInput);
      // 사용자 /stop 취소 = 실패 아님 → turn_error 미발행(실패 집계·건강 점검 오염 방지) +
      // 폴백 단락(같은 abortSignal 이라 다음 모델도 즉시 죽음 = 무의미). abort reason 의 name 으로
      // 판별 — 판정은 `stoppedByUser`(core/steering.ts) 한 곳. 핸들러가
      // turnAc.signal.reason 으로 조용히 종료(사용자엔 /stop 이 이미 안내).
      if (stoppedByUser(input.abortSignal)) {
        publishTurnCancelled(spec, input, Date.now() - startedAt, received);
        throw e;
      }
      // 잡 취소(WorkerCancelledError) = 실패 아님 (U-I4 개정) — worker 취소, 그리고 claude
      // native Task 취소(cancelJob → 부모 턴 effectiveAc abort → 어댑터가 이 에러로 승격)가
      // 여기 온다. 후자는 input.abortSignal(부모 turn 신호)이 아닌 effectiveAc 가 abort 된
      // 것이라 위 UserCancelledError 분기가 안 잡는다 → 던져진 에러의 name 으로 duck-typing.
      // turn_error 미발행(취소는 실패 집계 대상 아님) + 폴백 단락(같은 abort 라
      // 다음 모델도 즉시 죽음 = 무의미, 또 Task 취소는 폴백=재실행이라 "stop 이 실제 stop" 위반).
      // worker 경로는 onWorkerComplete 가 이미 status="cancelled" 를 보존한다.
      if (e instanceof Error && e.name === "WorkerCancelledError") {
        publishTurnCancelled(spec, input, Date.now() - startedAt, received);
        throw e;
      }
      // ★★**부작용이 시작됐으면 다음 후보로 넘기지 않는다** (2026-09-14).
      //  폴백은 «같은 요청을 처음부터 다시» 돌리는 것이라, 도구가 이미 실행에 들어갔으면
      //  그 도구가 **두 번** 실행된다(파일 쓰기·발송·외부 API). 되돌릴 수 없는 쪽이므로
      //  «한 번 더 시도해 본다» 의 기대값이 음수다. 실패는 실패로 올리되 **어디까지 갔는지**
      //  를 이유에 실어, 사용자가 «부분 실행» 을 알 수 있게 한다.
      // ★★**«재실행 금지» 와 «오류 후처리» 는 다른 일이다** (2026-09-15 외부 검토 지적).
      //  종전엔 여기서 **곧장 throw** 해서, 도구 실행 뒤 429 를 맞으면 재실행은 막았지만
      //  **쿨다운 등록·한도 안내·`turn_error` 까지 통째로 건너뛰었다.** 사용자는 왜 멈췄는지
      //  못 듣고, 다음 턴은 한도를 모른 채 같은 벽을 또 때린다. 아래 `TurnTimeoutError` 가
      //  이미 쓰는 모양이 정답이다 — **후처리를 지나고 나서 단락한다.**
      //  사유는 지금 싣는다(그래야 `errorDetail`·`turn_error` 가 «어디까지 갔는지» 를 담는다).
      const replayBlocked = !canReplay(replay);
      // ★★**메시지를 여기서 고치지 않는다** (2026-09-15 2차 정정, 레드팀 P2).
      //  종전 판은 사유를 `e.message` 에 **바로 붙였는데**, 그러면 아래 분류기
      //  (`isRateLimited`·`isModelRejected`)가 **우리가 끼워 넣은 글자까지** 파싱한다.
      //  그 사유에는 `guard.firstTool` 이 들어가고 그건 **서드파티 MCP 가 지은 이름**이다 —
      //  도구명이 `quota`·`rate-limit` 이면 `isRateLimited` 가 false→true 로 뒤집혀
      //  **그 모델에 쿨다운을 DB 에 쓰고** «사용량 한도» 를 사용자에게 밀어낸다.
      //  이 변경의 나머지 절반이 «외부 이름으로 안전을 추정하지 마라» 인데, 여기서 그
      //  이름을 우리 분류기의 입력에 넣고 있었다. 사유는 **분류가 끝난 뒤** 붙인다.
      const blockedReason = replayBlocked ? replayBlockedReason(replay) : undefined;
      // ★★**밖에서 끊긴 턴은 다음 후보로 안 간다** (2026-10-09, 전체 적대 검토 P2~3).
      //  위 두 단락은 **이름**으로 고른다(UserCancelled·WorkerCancelled, 아래 TurnTimeout).
      //  그런데 신호를 끊는 주체는 그 셋만이 아니다 — 매니저 시한(WorkerTimeoutError)·재시작
      //  중단·분류 8초 시한도 같은 `abortSignal` 을 끊는다. 그 이름들은 목록에 없어서 풀의
      //  나머지 후보를 **다 시도**했다(실측: [codex,claude,openai] 에서 어댑터 3회 ·
      //  turn_error 3건 · 그중 둘이 «다른 모델로 이어서 시도합니다»). 같은 신호가 이미
      //  끊겼으니 다음 후보도 즉시 죽는다 — 시도 자체가 무의미하고, 안내는 거짓이다.
      // ★판정은 이름이 아니라 **신호의 상태**다 — 다음에 생길 abort 주체도 목록 없이 잡힌다
      //  ([[feedback_hand_maintained_lists]]). 후처리(쿨다운·turn_error)는 지나고 단락한다.
      const externallyAborted = input.abortSignal?.aborted === true;
      // turn_error — 실패·타임아웃 종료 1회 (성공 경로의 turn_done 과 상호배타).
      // 폴백 단락(TurnTimeoutError) 전에 발행 — 타임아웃도 실패 집계 대상.
      // internal(내부 단발 호출)은 미발행 — 내부 호출 실패는 호출자가 대신할 값으로 받지,
      // 사용자 턴 실패로 집계되면 안 된다.
      // ★쿨다운 등록을 **발행보다 먼저** 한다 (2026-08-01, 사용자 지적).
      //  종전엔 발행이 먼저라, 알림을 만드는 시점에 우리도 해제 시각을 **아직 몰랐다** —
      //  그래서 사용자에게 "언제 풀리는지" 를 못 알려줬다(429 원문은 200자 컷에 `resets_at`
      //  바로 앞에서 잘려 사람이 읽을 수도 없었다). 등록은 순수 장부라 앞당겨도 안전하고,
      //  앞당기면 **아는 것을 말할 수 있게** 된다.
      // 재개 판정의 재료 — **꾸미기 전** 오류로 한 번(설계 §3.2: 사유 문장에 든 도구 이름이 한도로 읽히면 안 된다).
      const kind = cooldownKindOf(e);
      if (kind !== "limit") failedOther.add(spec);
      const entered = registerCooldownIfRateLimited(spec, e);
      // ★채널 무관 통지 (2026-08-01, 사용자 지적: "텔레그램으로 작업하는 상황에서도
      //  알아야 하는 정보"). 종전엔 대시보드 SSE 렌더에만 있어 폰에서는 모델이 왜
      //  바뀌었는지 알 길이 없었다 — 기능이 채널에 묶이면 안 된다.
      //  ★상태 전이에만 보낸다: 탐침 실패로 인한 **재등록은 통지하지 않는다**
      //   (4시간마다 같은 말 = 배경 소음). 내부 분류 호출도 제외.
      //  LLM 무경유 raw 통지 — 한도가 걸린 상황에서 알리려고 모델을 또 태울 수는 없다.
      if (entered !== null && input.internal !== true) {
        markCooldownAnnounced(entered.key, entered.untilTs);
        // 리셋 시점 문구는 `formatResetAt` 한 곳에서(채널 오류 응답·매니저 통지와 같은 문장 — 2026-10-05 영어 통일 때 합침).
        const when = formatResetAt(Math.max(0, entered.untilTs - Date.now()));
        // ★★**«다른 모델로 자동 전환합니다» 는 전환할 후보가 있을 때만 참이다** (2026-10-23).
        //  종전엔 후보가 하나뿐인 풀(`frontier-claude`·`frontier-gpt` 같은 단일 모델 프로파일)에서도 이 문장을 붙였다.
        //  판정은 새로 만들지 않고 재개 시각 판정(`poolReadyAt`)을 그대로 쓴다 — 그 후보의 쿨다운이 지금 풀려 있으면 «지금» 이 나온다.
        //  ★대상은 **이번 순회에 실제로 남은 후보**다(`effectivePool` 의 뒤쪽) — 시작 때 쉬어서 빠진 후보는 도중에 풀려도 이 턴에선
        //   시도되지 않는다(GPT 검토 R1). ★방금 쉬게 된 쿨다운 키(provider 단위)의 후보는 장부 쓰기 성패와 무관하게 뺀다 —
        //   같은 계정의 다른 모델은 같이 쉰다(쓰기만 실패하면 DB 조회가 «없음» 을 줘서 남았다, 같은 검토).
        const canSwitch =
          (poolReadyAt(effectivePool.slice(specIndex + 1).filter((s) => cooldownKey(s) !== entered.key), failedOther) ?? Infinity) <=
          Date.now();
        // ★통지 좌표는 **`notifyDest` 가 있으면 그것**이다 (2026-08-06, 로그 실측 유실).
        //  스케줄 턴은 `channel="scheduler"` 로 돈다 — 그건 발송 채널이 아니라 *트리거
        //  이름*이라, 이 알림이 `deliverOutbound: 발송 채널 "scheduler" 이 등록돼 있지
        //  않습니다 — 미배달 87자 [cooldown]` 로 끝났다. 즉 위 주석이 "채널 무관 통지"라고
        //  선언한 바로 그 경로가 **비채널 트리거에서만 조용히 안 갔다**.
        //  스케줄러는 자기 목적지를 이미 `notifyDest`(destChannel/destTarget)로 주입하고
        //  있었다 — 매니저 완료 통지는 그걸 쓰고 이것만 안 썼다. 좌표 도출은 새로 만들지
        //  않고 기존 단일 판정(`notifyDestFromCoords`: 캡처 좌표 → threadKey 파싱)에 맡긴다.
        const notifyAt =
          input.notifyDest ??
          notifyDestFromCoords(
            input.channel,
            input.threadKey,
            input.channelAddress,
          );
        void deliverOutbound({
          channel: notifyAt.channel,
          target: notifyAt.target,
          // ★**차단된 턴에서는 «이어집니다» 가 거짓이다** (2026-09-15, 레드팀 P1).
          //  종전엔 이 경로가 조기 throw 로 아예 안 돌아서 문제가 없었는데, 후처리를
          //  지나게 고치자 **새로 도달 가능해진 문구**가 됐다. 부작용 도구가 이미 돌아
          //  이 턴은 여기서 끝나는데 «대화는 그대로 이어집니다» 를 받으면, 사용자는
          //  오지 않을 답을 기다린다(바로 아래 `hasFallback` 에 같은 이유로 `!replayBlocked`
          //  를 달아놨는데 이 문구만 빠져 있었다 — 같은 catch 안 스무 줄 위다).
          // 인증 거부는 «언제 풀린다» 가 아니라 «다시 로그인해야 한다» 가 사실이다.
          // 줄마다 키 하나 — 첫 줄(무엇이 막혔나)과 둘째 줄(이 요청은 어떻게 되나)이 서로 독립이다.
          text:
            (entered.reason === "auth"
              ? translate("srv.limit.authRejected", { adapter: adapterLabel(spec.adapter) })
              : translate("srv.limit.reached", { adapter: adapterLabel(spec.adapter), when })) +
            (replayBlocked
              ? "\n" + (replay.handedOff === true ? translate("srv.limit.handedOff") : translate("srv.limit.replayBlocked"))
              : !canSwitch
                ? ""
                : "\n" +
                  (entered.reason === "auth"
                    ? translate("srv.limit.switchMeanwhile")
                    : translate("srv.limit.switchUntil"))),
          label: "cooldown",
          // 턴 밖 통지 — 그 대화의 진행 턴 답으로 흡수되지 않게(독립 출력 표식, 2026-12-15). 메인 턴에서도 진행 말풍선·작업 중 표시를 건드리지 않는다.
          standalone: true,
        }).catch(() => undefined); // 통지 실패가 턴을 무르지 않는다.
      }
      if (input.internal !== true) {
        publishTurnError(
          spec,
          // ★"다음 후보가 남아있나" 가 아니라 **"실제로 다음 후보를 시도하나"** 여야 한다.
          //  바로 아래 TurnTimeoutError 는 폴백을 명시 단락하므로, 후보가 남아 있어도
          //  시도되지 않는다 — 그런데도 "다른 모델로 이어서 시도합니다" 를 띄우면
          //  단일 모델 세션에서 잡았던 것과 **같은 거짓말**이 타임아웃 경로로 되살아난다.
          //  ★재실행 차단도 같은 부류다 — 막아놓고 "이어서 시도합니다" 를 띄우면
          //   그게 바로 이 주석이 말하는 거짓말이다(2026-09-15).
          specIndex < effectivePool.length - 1 &&
            !(e instanceof TurnTimeoutError) &&
            !replayBlocked &&
            !externallyAborted,
          input,
          e,
          Date.now() - startedAt,
          blockedReason,
          received,
        );
      }
      // 2층 턴 타임아웃(§6) — 폴백 단락. 턴 전체가 wall-clock 초과로 죽은 것이라
      // 다음 spec 으로 폴백해봐야 같은 turn signal 이 이미 abort 라 즉시 또 죽는다(무의미).
      // TurnTimeoutError 는 isModelRejected 비매칭(TT-I3)이라 runRegionA 의 override
      // 자동폴백도 안 타고 핸들러로 직행 → "⏱️ 중단" 정직 보고. 여기서 명시 단락해 깔끔히.
      if (e instanceof TurnTimeoutError || externallyAborted) {
        // 외부 실행기에 이미 넘긴 요청은 남긴다 — 다음 턴이 모르면 같은 일을 또 시킨다. 내장 실행기는 종전 그대로(안 남긴다).
        if (replay.handedOff === true && input.internal !== true) persistFailedTurn(input, replay, e);
        throw e;
      }
      // 부작용 이후 폴백 금지 — 후처리(쿨다운·안내·turn_error)를 **지나고 나서** 단락한다.
      if (replayBlocked) {
        // Keep the cause intact for downstream workers as well as this facade.
        // Replay prohibition is separately available to displays and failure consumers.
        if (blockedReason !== undefined) markReplayBlocked(e, blockedReason);
        // 차단 사유만 있고 부작용은 없는 실패(읽기·부분 글 뒤)는 남기지 않는다 — 다시 해도 두 번 실행될 것이 없다.
        if ((replay.unsafe || replay.handedOff === true) && input.internal !== true) persistFailedTurn(input, replay, e);
        if (kind === "limit") markResumable(e, blockedReason);
        throw e;
      }
      // (쿨다운 등록은 위 turn_error 발행 **전에** 끝났다 — 발행이 해제 시각을 실어야 해서.)
      lastError = e;
      lastKind = kind;
      if (effectivePool.length > 1) {
        // ★진단 수치 병기 (2026-07-30) — 종전엔 "무엇이 실패했다"만 있어 **어느 대화가
        //  죽었는지** 알 수 없었다(동시에 dashboard:*·scheduler:*·worker:* 가 도는 데몬에서
        //  주인 없는 줄). 로그만으로 원인을 좁힐 수 있어야 한다.
        console.warn(
          `llm-runtime: '${spec.adapter}:${spec.model}' failed — ${errorDetail(e)}. 다음 모델로 폴백. ` +
            `(thread=${input.threadKey} ${Date.now() - startedAt}ms in=${input.text?.length ?? 0}자 ` +
            `풀=${specIndex + 1}/${effectivePool.length})`,
        );
      }
    }
  }
  // 풀 크기 무관 진짜 원인 보존 — warn 은 pool.length>1 에서만 찍혀 단일 어댑터
  // 풀이면 cause 가 안 남음. 이 1줄로 풀 크기 무관하게 진짜 원인을 콘솔에 박는다.
  if (lastError !== undefined) {
    console.error(
      `llm-runtime: 모든 어댑터 실패 — ${errorDetail(lastError)} ` +
        `(thread=${input.threadKey} 시도=${attemptChain.join(" → ")} ${Date.now() - poolStartedAt}ms)`,
    );
  }
  if (lastError !== undefined && lastKind === "limit") markResumable(lastError);
  throw lastError ?? new Error("llm-runtime: the model pool is empty.");
};

// Internal helpers may select a profile before entering runRegionA.
// ★facade 는 `fetch` 스텁이면 통과시킨다 — 그 뒤 실제 어댑터 입구가 각자 다시 판정한다
//  (Claude·OpenAI 는 스텁과 무관하게 막힌다). 명시적 fake 어댑터는 종전대로 통과.
//  회귀가 OpenAI 용 가짜 Model 을 주입했으면(`injectRegressionModel`, 회귀 모드에서만) facade 도 통과 — 모델 호출은 OpenAI 입구가
//  그 주입으로 받고, Codex·Claude 입구는 각자의 규칙으로 다시 막는다. ★facade 앞단(전사·자격증명 따라가기·티어 해석)도 함께 열리므로
//  주입은 `fetch` 를 표식 없이 막은 회귀 자식에서만 쓴다(적대 검토 지적 — «OpenAI 경로만 연다» 는 부정확했다).
export const assertRuntimeModelAllowed = (): void => {
  if (!adapterForTest && regressionModel() === undefined && !hasRegressionExecutor()) assertLiveModelAllowed({ fetchOnly: true });
};

export const runRegionA = async (
  rawInput: RegionASdkInput,
  opts?: { specs?: ModelSpec[]; chain?: ModelSpec[][] },
): Promise<RegionASdkOutput> => {
  // Before enrichment/profile selection: these can discover authentication or call services.
  assertRuntimeModelAllowed();
  // 터미널에서 재발급한 인증값을 재시작 없이 따라간다(바뀐 인증 키만 — `credential-env.ts`).
  followHomeCredentials();
  // 한 번짜리 안내(직전 질문·재전달)는 **요청마다 한 번** 꺼낸다 — 시도마다 꺼내면 폴백한 모델이 못 받는다. 첫 `await` 전이라
  //  겹친 요청이 끼어들지 못한다.
  const onceNotices = takeOnceNotices(rawInput);
  // 전사 seam(contract §1) — 오디오/음성 첨부를 chain 루프 *전* 1회 전사해 Attachment.transcript 를
  // 채운다. best-effort(enrichTranscripts 자체가 첨부 단위 격리·never-throw). 다운스트림 3 어댑터
  // formatAttachments + persistOutput 이 분기 0 으로 동일 소비 → #2 구조보장·resume 재전사 0.
  // 미설정/실패/비대상 = Attachment.transcript 미설정 → path-reference 폴백(회귀 0).
  await enrichTranscripts(rawInput.attachments, rawInput.cwd);
  // ★**플러그인 도구를 여기서 채운다** (2026-08-29). 종전엔 `router.ts` **한 곳**만 채웠고,
  //  그래서 router 를 안 지나는 호출은 전부 플러그인 도구가 **0개**였다:
  //
  //    scheduler · file-watch  → `runClaude({text, threadKey, channel, cwd})` 직접 호출
  //    서브에이전트 · 매니저   → 스폰 입력에 `extraMcpServers` **0건**(실측)
  //
  //  `REACH.plugins` 는 `"subagent"`(=전부)라고 **선언**하고 있었는데 실제로는 메인 턴만
  //  받고 있었다 — 선언과 현실이 갈려 있었다. 사용자에게 보이는 모습은 이렇다: 서드파티가
  //  플러그인을 만들고 "매일 아침 그걸로 알려줘" 스케줄을 걸면, 그 턴의 모델에겐 그 도구가
  //  없다.
  //
  // ★호출부마다 한 줄씩 더하지 않고 **여기 한 곳**에 둔다. 두 트리거가 이미 각자 빠뜨렸고,
  //  세 번째가 생기면 또 빠뜨린다([[feedback_hand_maintained_lists]] · "이음매에서 새면
  //  린트 말고 이음매를 없애라"). 좌표는 이 입력에 이미 다 있다.
  //
  // ★**도구가 없어야 하는 호출은 안 다친다** — `toolPolicy:{mode:"none"}` 이 어댑터에서
  //  플러그인 MCP 를 이미 걷어낸다(세 어댑터 동형). 실측으로 그 부류(분류·webfetch 추출·
  //  엔드포인트·`host.ask` 기본)는 전부 `none` 을 명시하고 있다. 즉 이 기본값은 **도구를
  //  받기로 되어 있던 턴에만** 닿는다.
  // ★그래서 `none` 이면 **팩토리를 아예 안 부른다** (2026-10-09, 전체 적대 검토 P4). 어차피
  //  걷어낼 것을 만들려고 남의 코드를 돌리면, 그 코드가 던질 때 도구가 필요 없던 분류
  //  호출까지 같이 죽는다(실측: 분류 8초 시한 안에서 어댑터 호출 0). 만든 뒤 버리는 것도 낭비다.
  const input: RegionASdkInput =
    rawInput.extraMcpServers !== undefined
      ? rawInput
      : rawInput.toolPolicy?.mode === "none"
        ? { ...rawInput, extraMcpServers: {} }
        : {
            ...rawInput,
            extraMcpServers: getRegisteredMcpServers({
              threadKey: rawInput.threadKey,
              channel: rawInput.channel,
              target: rawInput.channelAddress ?? null,
              // 플러그인 도구 안의 `host.ask` 가 이 턴의 외부 취소를 따라 끊기게(호스트가 `turn` 과 따로 받는다).
              ...(rawInput.abortSignal !== undefined ? { abortSignal: rawInput.abortSignal } : {}),
            }),
          };
  // 풀 체인 조립 — 프로파일 간(inter) 폴백을 *분리된 풀들*로 운반한다(평탄화 금지).
  //  (1) opts.chain(신규 — 프로파일 .fallback 체인): 그대로. chain[0]=요청 풀.
  //  (2) opts.specs(레거시 — /model override·서브에이전트 단일 풀): [override, 기본 풀] 2단.
  //      = 기존 "override → env(또는 default 프로파일) 기본 풀 1회 폴백"을 체인으로 표현(의미 불변).
  //  (3) 둘 다 없음: [기본 풀] 단일 — 폴백 대상 없음(일반 turn, 무한 폴백 금지, 현행 동일).
  // hadOverride = chain[0] 이 명시 요청 풀인가(폴백 고지·트리거 게이트).
  let chain: ModelSpec[][];
  let hadOverride: boolean;
  let modelUnchanged = input.modelUnchanged;
  if (opts?.chain !== undefined && opts.chain.length > 0) {
    chain = opts.chain.filter((p) => p.length > 0);
    if (chain.length === 0) chain = [resolveModelSpecs(undefined, input.cwd)];
    hadOverride = true;
  } else if (opts?.specs !== undefined && opts.specs.length > 0) {
    chain = [opts.specs, resolveModelSpecs(undefined, input.cwd)];
    hadOverride = true;
  } else {
    chain = [resolveModelSpecs(undefined, input.cwd)];
    hadOverride = false;
    // 라우터를 거치지 않고 기본 풀을 쓰는 턴(전용 세션 파일 감시) — 풀을 여기서 골랐으니 «그대로인가» 도 여기서 답한다(`modelUnchanged`).
    modelUnchanged ??= watchPool(() => resolveModelSpecs(undefined, input.cwd));
  }

  const requestedLabel = chain[0].map(specLabel).join(",");
  let lastError: unknown;

  // ★★**논리 턴의 replay 상태는 여기서 만든다** — 풀 순회보다 **바깥**이다 (2026-09-14).
  //  모든 풀·모든 후보·어댑터 내부 재시작이 **같은 객체**를 본다. 호출자가 이미 실어
  //  보냈으면(중첩 호출) 그것을 쓴다 — 그래야 «한 논리 턴» 이 위에서부터 성립한다.
  const turnReplay = input.replay ?? createReplayGuard();
  const turnBoundary = input.turnBoundary ?? turnBoundaryOf(input.sessionChannel ?? input.channel, input.threadKey);
  const inputWithReplay: RegionASdkInput = { ...input, replay: turnReplay, onceNotices, ...(turnBoundary !== undefined ? { turnBoundary } : {}), ...(modelUnchanged !== undefined ? { modelUnchanged } : {}) };

  for (let i = 0; i < chain.length; i++) {
    const isLast = i === chain.length - 1;
    try {
      const output = await runPool(inputWithReplay, chain[i]);
      // 요청 풀(chain[0]) 성공, 또는 폴백 아님(hadOverride=false) → 고지 없이 그대로 반환.
      if (i === 0 || !hadOverride) return output;
      // 프로파일 간/override 폴백 성공 — 조용한 폴백 금지. 명확 고지 + modelOverrideRejected
      // 신호(router 가 깨진 override 를 DB 에서 제거해 매 turn 경고 반복 방지).
      const fellBackToLabel =
        output.model !== undefined &&
        output.model !== null &&
        output.model !== ""
          ? output.model
          : chain[i].map(specLabel).join(",");
      // ★**왜 못 쓰는지도 말한다** (2026-08-31). 종전엔 *"쓸 수 없어"* 만 말하고 사유는
      //  데몬 로그에만 남았다 — 사용자는 화면만 보고 "왜?" 를 알 길이 없었고, 원격 인스턴스
      //  (외부 설치본·윈도우)에선 로그도 못 본다. 실측 사례: `google:gemini-3.6-flash` 가 도구
      //  호출에서 400 을 받았는데(업스트림 SDK 가 벤더 확장 필드를 스트리밍에서 떨어뜨린다)
      //  화면엔 "쓸 수 없어" 뿐이라 **모델 이름을 잘못 쓴 것과 구분이 안 됐다.**
      // ★provider 별 분기는 두지 않는다 — 사유는 그 어댑터가 낸 것을 **그대로** 옮긴다
      //  (LLM 무관). 다만 상류 오류 본문에 자격증명이 섞일 수 있어 **기존 재액터를 지난다**
      //  (`redactSecrets` — 새로 만들지 않는다).
      // ★**해설을 먼저 놓는다** (적대 검토 P1). 종전엔 `errorDetail` 이 해설을 본문 **뒤에**
      //  붙였고 여기서 200자로 잘랐다 — 그런데 동기가 된 실측 오류(Gemini 400 JSON)가
      //  **485자**라 해설이 통째로 잘려나갔다. 즉 *"사용자가 자기 설정을 의심한다"* 를
      //  고치려고 넣은 문장이 **정작 그 사례에서 안 보였다.**
      //  이제 해설을 따로 뽑아 **앞에** 두고, 자르는 건 상류 원문뿐이다.
      const reason = fallbackReason(lastError === undefined ? "" : errorDetail(lastError));
      const notice =
        `\n\n${translate("srv.model.fallback", { model: requestedLabel })}` +
        (reason === "" ? "" : `\n${translate("srv.model.fallbackReason", { reason })}`) +
        `\n${translate("srv.model.fallbackHowTo")}`;
      // ★사용자에게 갈 안내를 본문에 덧붙였다 — 어댑터의 생략 증명은 «그 시도» 것이라 여기서 지운다(notify-owner-report-contract §3-3).
      const { reportOmitted: _attemptOmitted, ...kept } = output;
      return {
        ...kept,
        // 건넬 것이 없는 종료(`emptyAnswer` — 공백뿐인 글 포함)엔 빈 글과 똑같이 고지를 붙이지 않는다(2026-12-18) — 고지만 답으로 나가 «전달됨» 이 되지 않게.
        text: output.text === "" || output.emptyAnswer === true ? output.text : `${output.text}${notice}`,
        modelOverrideRejected: {
          requested: requestedLabel,
          fellBackTo: fellBackToLabel,
        },
      };
    } catch (e) {
      // 사용자 /stop 취소 = 실패 아님 → 폴백 없이 그대로 propagate(runPool 이 이미 rethrow).
      // 판정은 `stoppedByUser` 한 곳(위 runPool 과 같다).
      if (stoppedByUser(input.abortSignal)) {
        throw e;
      }
      // 잡 취소(WorkerCancelledError) = 실패 아님 (U-I4 개정) — 프로파일 간 폴백 없이 그대로
      // propagate. isModelRejected 비매칭이라 아래 structural 게이트도 어차피 통과 못 하지만,
      // 명시 단락으로 취소 의도를 분명히 한다(runPool 분류와 대칭).
      if (e instanceof Error && e.name === "WorkerCancelledError") {
        throw e;
      }
      // 2층 턴 타임아웃 단락 — 런타임 결함이라 다음 풀로 폴백해봐야 같은 turn signal 이 이미
      // abort 라 무의미 + 어댑터 결함 마스킹 방지(feedback_no_cross_adapter_fallback).
      if (e instanceof TurnTimeoutError) throw e;
      // 밖에서 끊긴 신호도 같다 — 다음 풀도 같은 신호라 즉시 죽는다(위 runPool 과 대칭).
      if (input.abortSignal?.aborted === true) throw e;
      // ★★**부작용이 시작됐으면 다음 «풀» 로도 가지 않는다** (2026-09-14 2차 정정).
      //  풀 간 전환도 «원 요청을 처음부터 다시» 이므로 후보 전환과 위험이 같다. 그리고
      //  다음 풀이 성공하면 앞 풀의 **부분 실행 실패가 정상 응답에 가려진다** — 조용한
      //  오답이라 더 나쁘다. 사유는 `runPool` 이 이미 메시지에 실었다.
      if (!canReplay(turnReplay)) throw e;
      // 프로파일 간(inter) 폴백은 *구조적 불가*(모델부재 isModelRejected · 자격증명부재
      // isProviderUnavailable)만 트리거. 런타임 스톨/hang/타임아웃은 비트리거 — 그대로 throw.
      // 요청 풀(hadOverride)이면서 구조적 실패이고 다음 풀이 남아있을 때만 전진.
      const detail = errorDetail(e);
      const structural = isModelRejected(detail) || providerUnavailable(e);
      if (isLast || !hadOverride || !structural) throw e;
      lastError = e;
      console.warn(
        `llm-runtime: 요청 풀 '${requestedLabel}' 구조적 실패(모델/자격증명 부재) — 체인의 다음 풀로 1회 폴백.`,
      );
    }
  }
  // 도달 불가(마지막 풀 실패는 위에서 throw) — 방어적 안전망.
  throw lastError ?? new Error("llm-runtime: the model pool chain is empty.");
};

// 기존 export 보존 — 회귀 0.
export { runClaude, runOpenAi, runOpenAiCodex };
export type {
  RegionASdk,
  RegionASdkInput,
  RegionASdkOutput,
  ClaudeRunInput,
  ClaudeRunOutput,
} from "./types.js";
