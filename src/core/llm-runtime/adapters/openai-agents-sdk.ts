/**
 * 영역 A 세 번째 어댑터 — OpenAI Agents SDK 위임 (production). 정품 OpenAI 와
 * **OpenAI-compat 로컬/원격**(ollama·google gemini)을 단일 어댑터로 서빙한다 —
 * provider id → 이 어댑터(다대일). baseURL/apiKey 는 `resolveProviderConn` 단일
 * 지점 해석(어댑터별 if 분기 0). facade dispatch 는 `llm-runtime/index.ts` 가 이미 배선.
 *
 * 계보: V3 spike(hello world)에서 출발 → 2026-06-15 이후 codex/claude 와 *동형 규칙*
 * 으로 production 능력을 배선. 현재 구현된 parity(claude/codex 와 동일 의미):
 *  - 인격(공유 sysprompt) · SYSTEM.md/AGENT.md prepend · 자동 메모리(memoryMcpServer
 *    +retrieveContext) · `.claude` 자동발견(skills/agents) · 전 capability 도구
 *    (file-ops·todo·skills·agents·workers·endpoints·commands·update-self·send-file·
 *    prompt-options·reply-intent, depth/workerDepth 게이트 동형) · extraMcpServers.
 *  - 세션 연속성: ChatCompletions(ollama/gemini)는 Responses 의 previous_response_id
 *    미지원 → loadThreadHistory 로 prior turn 을 명시 주입(cross-adapter 연속성, 정답).
 *  - 토큰 스트리밍(llm.delta) + idle/turn 타임아웃 + abort 전파.
 *  - **per-tool activity(llm.activity kind="tool")** — run_item_stream_event 소비,
 *    detail 은 codex 와 동일 빌더(아래 run 루프).
 *
 * 후속(별건, 실수요 시):
 *  - DISALLOWED_TOOLS 구조 parity — 현재 그 리스트가 빈 배열(β 무벽: 기술차단 안 박음,
 *    prompt 가드가 유일 방어)이라 claude 도 실효 0. 채워질 미래 대비 구조 nicety 뿐.
 *  - usage 추출은 graceful(SDK 가 노출하면 캡처, 없으면 "측정 전").
 *  - 라이브 e2e(실 ollama/gemini/openai 모델 end-to-end) 실측 — 코드 parity 는 완료.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { Agent, run, tool, OpenAIProvider, setTracingDisabled } from "@openai/agents";
import type {
  MCPServer,
  AgentInputItem,
  CallModelInputFilterArgs,
  ModelInputData,
} from "@openai/agents-core";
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
import { resolveReasoningEffort } from "../model-catalog.js";
import { formatEnvContext } from "../../runtime-env.js";
import { createMemoryMcpServer } from "../../memory-mcp.js";
import OpenAI from "openai";
import { retrieveContext } from "../../memory.js";
import { stripInternalRuntimeScaffolding } from "../../outbound-sanitize.js";
import {
  buildSteeringInputItem,
  preservedToolOutputItem,
  collectTurnItems,
  compactThreadHistory,
  turnCompaction,
  historyForRequest,
  historyShrinker,
  summarizeInstructions,
  type ResponseInputItem } from "./openai-codex-oauth-history.js";
import {
  readObservationFromContent,
  ownReadCustomData,
  validateReadObservation,
  READ_RESULT_META,
  toolResultForAdapter,
  toolMediaNote,
  createToolMediaWindow,
} from "./_mcp-content.js";
import { createGaugeReporter } from "../../context-gauge.js";
import { getEventBus } from "../../eventbus.js";
import { getPaths } from "../../paths.js";
import { envValue, resolveProviderConn } from "../provider-registry.js";
import { createOpenAiAgent } from "./_openai-agent.js";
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
import { createMcpAdminMcpServer } from "../capabilities/mcp-admin-mcp.js";
import { createModelSettingsMcpServer } from "../capabilities/model-settings-mcp.js";
import { reaches, turnKindOf } from "../capability-reach.js";
import { createHomeWidgetsMcpServer } from "../capabilities/home-widgets-mcp.js";
import { getConnectedExternalMcpBridges, isProjectMcpCwd } from "../../external-mcp.js";
import { createCommandToolsMcpServer } from "../capabilities/command-tools-mcp.js";
import { createUpdateSelfMcpServer } from "../capabilities/update-self-mcp.js";
import { createMaintenanceMcpServer } from "../capabilities/maintenance-mcp.js";
import { notifyDestFromCoords } from "../../self-update.js";
import { createReplyIntentMcpServer } from "../capabilities/reply-intent-mcp.js";
import { createSendFileMcpServer } from "../capabilities/send-file-mcp.js";
import { createNotifyOwnerMcpServer } from "../capabilities/notify-owner-mcp.js";
import { createToolRecallMcpServer } from "../capabilities/tool-recall-mcp.js";
import { createPromptOptionsMcpServer } from "../capabilities/prompt-options-mcp.js";
import { createProjectRegistryMcpServer } from "../capabilities/project-registry.js";
import { createFindCapabilitiesMcpServer } from "../capabilities/find-capabilities-mcp.js";
import { adaptClaudeMcpServer, adaptSharedClaudeMcpServer } from "./_mcp-bridge.js";
import { claimToolNames, hideTakenTools, probeBridgeTools } from "../tool-name-claim.js";
import { buildActivityDetailFromJson } from "./_activity-detail.js";
import { createRequestTimeline, openAiStreamMark } from "./_request-timing.js";
import { buildActivityDiffFromJson, buildActivityFileFromJson } from "./_activity-diff.js";
import { buildActivityInputFromJson } from "./_activity-input.js";
import { buildActivityOutput } from "./_activity-output.js";
import { createDeltaStream } from "./_delta-stream.js";
import { pickVisibleAnswer, TURN_MAX_MODEL_CALLS, type AnswerStep } from "./_turn-completion.js";
import { hasVisibleReply } from "../../next-message-suggestion.js";
import { createSteeringLedger } from "./_steering-ledger.js";
import { REGION_A_SYSTEM_PROMPT as SYSTEM_PROMPT } from "./_shared-sysprompt.js";
import {
  createIdleTimer,
  IdleTimeoutError,
  IDLE_TIMEOUT_CONFIG,
  idleConfigExempt,
} from "../idle-timeout.js";
import { linkAbort, TurnTimeoutError } from "../turn-timeout.js";
import { watchToolStart } from "../tool-watchdog.js";
import { JOB_OWNING_TOOL_CALL_TIMEOUT_MS } from "../../worker-jobs.js";
import {
  canReplay,
  isReplaySafeTool,
  markToolDispatch,
} from "../replay-safety.js";
import { markReplayBlocked, withPartialReport, withReceivedUsage } from "../partial-failure.js";
import { translate } from "../../i18n.js";
import { isReadOnlyTool } from "./openai-codex-oauth.js";
import {
  runPreToolUseHooks,
  runPostToolUseHooks,
  formatToolBlock,
} from "../../entry/hook-runner.js";
import type { SteeringInput } from "../../steering.js";
import { catalogContextTokens, catalogSupportsTools } from "../model-catalog.js";
import {
  detectTruncation,
  predictTruncation,
  truncationNote,
  willTruncateNote,
} from "../truncation.js";
import type {
  RequestUsageEntry,
  RegionAActivityPayload,
  RegionASdkInput,
  RegionASdkOutput,
  RegionAToolCallDeltaPayload,
} from "../types.js";

// 멀티모달 (2026-07-10) — 현재 turn 이미지 첨부를 SDK `input_image` content 로 주입. @openai/agents
// 가 OpenAI(Responses) native + ChatCompletions(gemini/ollama)는 openaiChatCompletionsConverter 로
// `image_url` 로 자동 번역(node_modules 실측). codex 어댑터 buildMediaContentItems 의 agents-SDK 대응.
// ★과거 turn 은 텍스트로만 재구성(loadThreadHistory) → 이미지 재주입 0 = claude 식 오염 없음.
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
type SdkImageItem = { type: "input_image"; image: string };
const buildImageContentItems = async (
  attachments: RegionASdkInput["attachments"],
): Promise<SdkImageItem[]> => {
  if (attachments === undefined) return [];
  const items: SdkImageItem[] = [];
  for (const a of attachments) {
    if (a.kind !== "image" || a.bytes > MAX_INLINE_IMAGE_BYTES) continue;
    try {
      const b64 = (await fs.readFile(a.path)).toString("base64");
      items.push({ type: "input_image", image: `data:${a.mimeType};base64,${b64}` });
    } catch {
      /* 읽기 실패 → 텍스트 경로 블록(formatAttachments)이 경로/메타 인지 보장(조용한 실패 0). */
    }
  }
  return items;
};

// 비전 가능 모델 휴리스틱 — 이 어댑터는 이질 모델(openai·gemini·ollama)을 한 몸으로 굴리고
// vision 은 모델별이라, 비전 없는 모델에 이미지를 넣으면 그 turn 이 에러난다. 매치 시에만 이미지
// 주입, 아니면 텍스트 경로 폴백(현행·회귀 0). 미매치(비전인데 누락)=텍스트 폴백(안전), 오탐(비전
// 아닌데 매치)=그 turn 실패→풀 폴백이라 보수적으로. 새 비전 모델은 여기 패턴만 추가하면 된다.
const VISION_MODEL_RE =
  /gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|chatgpt-4o|gemini|llava|bakllava|vision|llama-?4|minicpm-v|moondream|qwen[\d.]*-?vl|pixtral|gemma-?3|mistral-small-?3|internvl/i;
const modelSupportsVision = (model: string): boolean => VISION_MODEL_RE.test(model);

// 도구(function calling) 미지원 모델 에러 감지 — 다수 로컬 비전/소형 모델(ollama llava·moondream
// 등)이 tools 를 넘기면 400 "does not support tools" 로 거부한다. 감지 시 도구 없이 1회 재시도해
// (텍스트/vision 만) 그 모델도 최소한 응답하게 한다. 도구가 정말 필요한 작업은 그 모델로 애초에
// 불가하므로 no-tools 폴백이 최선. openai/gemini(도구 지원)엔 무영향(이 에러 안 남).
const isToolsUnsupported = (e: unknown): boolean =>
  e instanceof Error &&
  /does not support tools|tools?\b[^.]{0,20}not support|not support[^.]{0,20}\btools?\b|does not support function/i.test(
    e.message,
  );

// PostToolUse 관찰용 문자열화(Phase 1, 2026-07-24) — MCP CallToolResult.content =
// Array<{type:"text", text:string} | ...>. codex 어댑터(openai-codex-oauth.ts
// "MCP CallToolResult.content" 주석)와 동일 규칙: text 노드만 join, 빈 결과면
// JSON.stringify 폴백(관찰 전용이라 손실 있어도 무해 — 계약 §1.1 "요약" 허용).
const summarizeMcpToolResult = (result: unknown): string => {
  const arr = Array.isArray(result) ? result : [];
  const text = arr
    .filter(
      (c) =>
        c !== null && typeof c === "object" && (c as { type?: string }).type === "text",
    )
    .map((c) => String((c as { text?: unknown }).text ?? ""))
    .join("");
  if (text !== "") return text;
  // ★비-텍스트 블록(이미지 등)을 통째로 stringify 하지 않는다 (2026-08-01).
  //  file-ops Read 가 이미지를 image 블록으로 돌려주기 시작했는데, 여기서 stringify 하면
  //  **base64 가 텍스트 토큰으로 쏟아진다**(codex 에서 겪은 입력 토큰 4~5만 폭증의 정체).
  //  ⚠parity 갭(정직하게): 이 어댑터는 아직 이미지를 **비전 채널로 옮기지 않는다** —
  //   codex 는 옮긴다. 실사용 0건이라 미룬 것이고, 옮길 때까지는 "못 본다" 고 말한다.
  //   조용히 못 보는 것보다 못 본다고 말하는 게 낫다.
  const nonText = arr.filter(
    (c) => c !== null && typeof c === "object" && (c as { type?: string }).type !== "text",
  );
  if (nonText.length > 0) {
    const kinds = [...new Set(nonText.map((c) => String((c as { type?: string }).type)))];
    return `(이 어댑터는 ${kinds.join("·")} 결과를 읽을 수 없습니다 — 이미지 판독이 필요하면 claude 로 전환하세요.)`;
  }
  return JSON.stringify(result ?? {});
};

/** SDK 공개 요청 목록만 정규화한다. 합계나 requests 횟수로 가상의 요청을 만들지 않는다. */
export const extractRequestUsageEntries = (raw: unknown): RequestUsageEntry[] | undefined => {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const entries: RequestUsageEntry[] = [];
  const tokenCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const hasFields = (v: unknown): boolean => v !== null && typeof v === "object" && Object.keys(v).length > 0;
  for (const value of raw) {
    if (value === null || typeof value !== "object") return undefined;
    const u = value as Record<string, unknown>;
    if (!tokenCount(u.inputTokens) || !tokenCount(u.outputTokens)) return undefined;
    // ★보고 근거 없는 0·0 항목은 보고가 아니다 — Responses 모델은 응답에 usage 가 없어도 0·0 항목을 만든다(`toRequestUsageEntry` 의 `?? 0`).
    //  그 자리값은 상세가 빈 객체이고, 공급자가 보고한 usage 의 상세(`input_tokens_details`·`output_tokens_details`)는 항목에 남는다
    //  (SDK 0.21 객체 전개 · 0.24 `TokenDetails.parse` — 둘 다 키 보존). 그래서 0·0 이어도 상세 필드가 있으면 보고된 요청으로 둔다.
    //  상세조차 없는 명시 0·0 은 기본 설정에선 자리값과 구별 불가라 미보고로 둔다 — `modelSettings.preserveRawUsage`(응답의 `rawUsage`)로
    //  가를 수는 있으나 설정 변경과 응답↔요청 항목 대응이 새로 필요해(새 추적) 이번 범위 밖이라 채택하지 않았다.
    //  빠진 요청은 보고된 항목이 하나라도 남으면 `requests` 와의 차이(`unreportedRequests`)로, 전부 빠지면 원장 없음(턴 비용 없음 → 미보고 턴)으로
    //  «미확인» 에 남는다. (2026-12-22 usage5 · r5)
    if (u.inputTokens === 0 && u.outputTokens === 0 && !(typeof u.totalTokens === "number" && u.totalTokens > 0) &&
        !hasFields(u.inputTokensDetails) && !hasFields(u.outputTokensDetails)) continue;
    const details = u.inputTokensDetails as Record<string, unknown> | undefined;
    const cached = details?.cached_tokens ?? details?.cachedTokens;
    if (cached !== undefined && (!tokenCount(cached) || cached > u.inputTokens)) return undefined;
    entries.push({
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      ...(cached !== undefined ? { cachedTokens: cached as number } : {}),
      ...(typeof u.endpoint === "string" ? { endpoint: u.endpoint } : {}),
    });
  }
  return entries.length > 0 ? entries : undefined;
};

/**
 * SDK `result` 에서 usage 를 **graceful** 하게 뽑는다. 못 뽑으면 `undefined`(정직 →
 * `/status` "측정 전"). 형상 결합 0 — 런타임 가드 + 옵셔널 체이닝.
 *
 * ★**자리를 고쳤다** (2026-08-27). 종전엔 `result.context.usage` 를 읽었는데 **그런 필드가
 *  없다** — `RunResult` 의 공개 표면은 `state` 하나이고 usage 는 `RunState.usage`(공개
 *  getter)로 나온다. 즉 openai 어댑터의 usage 는 **한 번도 안 잡히고 있었고**, graceful
 *  폴백이라 "측정 전" 으로 조용히 보였다. 실측: 같은 턴이 옛 경로 `null` / 새 경로
 *  `{inputTokens:4095, outputTokens:3}`.
 *  ★`state._context.usage` 도 같은 값을 주지만 **사설 필드**라 안 쓴다 — 그걸 읽으면 다음
 *   SDK 업그레이드가 조용히 깨뜨린다(이 파일이 이미 그 부류로 두 번 데었다).
 *  `StreamedRunResult` 도 같은 base 를 상속하므로 스트리밍 경로도 이 함수가 덮는다.
 *
 * ★**밖으로 뺀 이유는 검사다.** 인라인이던 동안 이 판정을 부를 방법이 없어 소스 grep 말고는
 *  검증 수단이 없었고, 그래서 "안 잡힌다" 를 아무도 못 봤다
 *  ([[feedback_simple_composable_no_duplication]] — 검사가 껄끄러우면 코드가 잘못 놓인 것).
 */
export const extractUsage = (
  result: unknown,
): RegionASdkOutput["usage"] => {
  const rawUsage = (result as { state?: { usage?: unknown } })?.state?.usage;
  if (rawUsage === null || typeof rawUsage !== "object") return undefined;
  const u = rawUsage as {
    requests?: unknown;
    inputTokens?: unknown;
    outputTokens?: unknown;
    inputTokensDetails?: unknown;
    requestUsageEntries?: unknown;
  };
  if (typeof u.inputTokens !== "number" || typeof u.outputTokens !== "number") return undefined;
  // 캐시 적중(2026-07-30) — codex/claude 는 이미 cachedTokens 를 싣는데 여기만 빠져 있어서,
  // 프리픽스 캐시가 openai 어댑터에서 걸리는지 **원리적으로 확인 불가**였다(관측 비대칭 =
  // 원칙 #2 위반). SDK 는 상세를 inputTokensDetails 로 넘긴다(배열 또는 단일 객체, provider
  // 별 키 표기도 갈림) — 있는 것만 긁고 없으면 미설정.
  const details = Array.isArray(u.inputTokensDetails)
    ? u.inputTokensDetails
    : u.inputTokensDetails !== undefined
      ? [u.inputTokensDetails]
      : [];
  let cached: number | undefined = details.length > 0 ? 0 : undefined;
  for (const d of details) {
    if (d === null || typeof d !== "object") { cached = undefined; break; }
    const rec = d as Record<string, unknown>;
    const v = rec.cached_tokens ?? rec.cachedTokens;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) { cached = undefined; break; }
    cached = (cached ?? 0) + v;
  }
  const requestUsageEntries = extractRequestUsageEntries(u.requestUsageEntries);
  const requests = typeof u.requests === "number" && Number.isSafeInteger(u.requests) && u.requests > 0 ? u.requests : undefined;
  // ★계약(types.ts): inputTokens·outputTokens·cachedTokens = **마지막 호출 1회**, *Total = 턴 합계 (동등성 감사 7번 · 아스트라 회신 Q5).
  //  `state.usage` 의 inputTokens 는 run 안 모든 호출의 **합**이다.
  // ★★마지막 호출을 **관측했다고 증명할 수 있을 때만** 그 값을 마지막 호출로 낸다 (2026-10-19 아스트라 인계). 개수로는 «중간 누락» 과
  //  «마지막 누락» 을 못 가른다 — SDK 가 요청 순서대로 남기는 응답 목록(`rawResponses`)의 **마지막 응답 사용량**으로 판정한다.
  //  목록이 없으면 «한 번 호출» 이거나 «모든 요청 관측» 일 때만 확정. 그 밖엔 `lastCallUnknown` — 합계·원장은 보존한다.
  const n = requests ?? requestUsageEntries?.length ?? 1;
  const raws = (result as { rawResponses?: unknown })?.rawResponses;
  const lastRaw = Array.isArray(raws) && raws.length > 0 ? (raws[raws.length - 1] as { usage?: unknown } | null)?.usage : undefined;
  let last: { inputTokens: number; outputTokens: number; cachedTokens?: number } | undefined;
  if (Array.isArray(raws) && raws.length > 0) {
    const lu = lastRaw as { inputTokens?: unknown; outputTokens?: unknown; totalTokens?: unknown; inputTokensDetails?: unknown } | undefined;
    const observed = lu !== undefined && typeof lu.inputTokens === "number" && typeof lu.outputTokens === "number" &&
      ((typeof lu.totalTokens === "number" && lu.totalTokens > 0) || lu.inputTokens > 0 || lu.outputTokens > 0);
    if (observed) {
      const d = Array.isArray(lu.inputTokensDetails) ? lu.inputTokensDetails[0] : lu.inputTokensDetails;
      const c = (d as Record<string, unknown> | undefined)?.cached_tokens ?? (d as Record<string, unknown> | undefined)?.cachedTokens;
      last = { inputTokens: lu.inputTokens as number, outputTokens: lu.outputTokens as number, ...(typeof c === "number" ? { cachedTokens: c } : {}) };
    }
  } else if (n <= 1) {
    last = { inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...(cached !== undefined ? { cachedTokens: cached } : {}) };
  } else if (requestUsageEntries !== undefined && requestUsageEntries.length === n) {
    const e = requestUsageEntries[requestUsageEntries.length - 1]!;
    last = { inputTokens: e.inputTokens, outputTokens: e.outputTokens, ...(e.cachedTokens !== undefined ? { cachedTokens: e.cachedTokens } : {}) };
  }
  // 모를 때 자리값 — 마지막으로 **관측한** 요청(없으면 합계). 소비처는 `lastCallUnknown` 을 보고 현재 컨텍스트로 안 쓴다.
  const seen = requestUsageEntries?.[requestUsageEntries.length - 1];
  const shown = last ?? (seen !== undefined
    ? { inputTokens: seen.inputTokens, outputTokens: seen.outputTokens, ...(seen.cachedTokens !== undefined ? { cachedTokens: seen.cachedTokens } : {}) }
    : { inputTokens: u.inputTokens, outputTokens: u.outputTokens });
  const many = n >= 2;
  return {
    ...(requests !== undefined ? { requests } : {}),
    ...shown,
    ...(last === undefined ? { lastCallUnknown: true as const } : {}),
    // 합계는 도구 루프가 2회 이상 돈 턴에만(codex·claude 와 같은 규칙) — run 합계는 관측분의 합이다(못 받은 요청이 있으면 하한).
    ...(many
      ? {
          iterations: n,
          inputTokensTotal: u.inputTokens,
          outputTokensTotal: u.outputTokens,
          ...(cached !== undefined ? { cachedTokensTotal: cached } : {}),
        }
      : {}),
    // 요청 수가 목록보다 많으면 사용량을 못 받은 요청이 있다.
    ...(requests !== undefined && requestUsageEntries !== undefined && requests > requestUsageEntries.length ? { unreportedRequests: requests - requestUsageEntries.length } : {}),
    ...(requestUsageEntries !== undefined ? { requestUsageEntries } : {}),
  };
};

/**
 * **모델 호출 직전에 이 턴의 입력을 보태는 필터** — mid-turn steering + 도구 이미지.
 *
 * ★SDK 가 필터에 주는 `modelData` 는 **매 호출 clone** 이다(`run.js` items.js:232
 *  `[...toAgentInputList, ...outputItems]`). 그래서 여기서 push 한 것은 그 호출에만 있고
 *  다음 호출엔 없다 — steering 도 이미지도 **어댑터 로컬 누적기**를 두고 매번 전량을
 *  다시 싣는다(codex 의 `inputArray` 영속과 같은 결과).
 *
 * ★**항상 건다** (2026-09-15). 종전엔 steering 이 없으면 훅 자체를 안 걸었는데, 이제
 *  도구가 돌려준 이미지도 이 자리로 들어오고 **어떤 턴이든 도구가 이미지를 줄 수 있다.**
 *  둘 다 없으면 push 를 한 번도 안 해 `modelData` 가 그대로 나간다.
 *
 * ★**밖으로 뺀 이유**(적대 검토 F1): `run()` 설정 리터럴 안에 익명 함수로 있었더니
 *  실행 검사가 SDK 런 없이는 닿지 않았고, 「이미지 싣는 줄 삭제」·「steering 없으면 조기
 *  return」 두 변이가 전체 스위트 3,890건 초록으로 통과했다. 둘 다 이 수정이 고치려던
 *  바로 그 결함이다. 이름 있는 함수면 회귀가 가짜 `modelData` 로 **직접 부른다.**
 */
/**
 * **본 턴 `run()` 의 실행 옵션** — 스트림·취소·모델 호출 상한.
 *
 * ★상한을 **명시한다** (2026-10-09 전체 적대 검토 P4) — 안 주면 SDK 기본 **10** 이라 도구를 10번 넘게 쓰는 평범한
 *  작업이 `MaxTurnsExceededError` 로 죽었다(OpenRouter·Gemini·Ollama 공통). codex 누적 백스톱과 같은 상수다
 *  (`_turn-completion.ts`). ★이름 있는 함수로 둔 이유: `run()` 리터럴 안에 있으면 실행 검사가 SDK 런을 띄워야 닿는다
 *  (`createTurnInputFilter` 와 같은 이유) — 회귀가 이 값을 **실제 SDK `run()`** 에 넣어 도구 15회 턴을 돌린다.
 */
export const openAiTurnRunOptions = (signal: AbortSignal): { stream: true; signal: AbortSignal; maxTurns: number } => ({
  stream: true,
  signal,
  maxTurns: TURN_MAX_MODEL_CALLS,
});

/** SDK 가 요청 본문으로 바꿀 때 덧붙는 글자 — 도구 하나의 틀 · 모델·옵션 필드. 실제 본문은 `boundedClient` 가 다시 잰다. */
const TOOL_WIRE_FRAME_CHARS = 60;
const REQUEST_WIRE_FRAME_CHARS = 1_000;

export const createTurnInputFilter = (deps: {
  steering?: { drain: () => SteeringInput[] };
  buildSteeringItem: (s: SteeringInput) => Promise<AgentInputItem>;
  accumulatedSteering: AgentInputItem[];
  /** 새로 도착한 추가 지시 하나 — `outputs` 는 그때까지 이 턴에서 끝난 도구 결과 수(저장할 때의 자리). */
  onSteering?: (s: SteeringInput, outputs: number) => Promise<void>;
  mediaWindow: {
    takeForRequest: () => { tools: string[]; items: SdkImageItem[]; dropped: number }[];
  };
  threadKey: string;
  /** 다 실은 입력이 요청 한도를 넘으면 앞쪽 이력을 줄인다. */
  fitHistory?: (data: ModelInputData) => void;
}) => {
  return async (args: CallModelInputFilterArgs): Promise<ModelInputData> => {
    // 이번 turn 새로 도착한 steer 를 축적(조립 1회) 후, accumulator 전량을
    // 이 turn 의 (clone) input 에 재-append → N/N+1/N+2 모든 후속 호출 present.
    const drained = deps.steering?.drain() ?? [];
    const outputs = args.modelData.input.filter((it) => it.type === "function_call_result").length;
    for (const s of drained) {
      deps.accumulatedSteering.push(await deps.buildSteeringItem(s));
      await deps.onSteering?.(s, outputs);
    }
    if (drained.length > 0) {
      console.error(
        `[openai-agents steering] injected ${drained.length} mid-turn message(s) ` +
          `(accumulated=${deps.accumulatedSteering.length}) threadKey=${deps.threadKey}`,
      );
    }
    for (const item of deps.accumulatedSteering) {
      args.modelData.input.push(item);
    }
    // ★도구가 돌려준 이미지를 **비전 채널로** 잇는다 — codex 가 function_call_output 뒤에
    //  user 메시지를 붙이는 것과 같은 일이다. 창 밖을 버리는 것도 스텝 경계를 긋는 것도
    //  `takeForRequest()` 안에 있다(같은 판단이 두 곳에 있으면 갈린다).
    // ★**어느 도구의 이미지인지·더 있었는지를 글로 밝힌다**(적대 검토 F5·F6).
    //  ★2026-09-21: codex 도 같은 글을 단다. 종전엔 «codex 는 자리로 말한다» 고 적어뒀는데
    //   모델이 자기 `look` 화면을 사용자 첨부로 읽으면서 그 전제가 깨졌다 — 자리는 순서를
    //   말할 뿐 출처를 말하지 않는다. 여기선 매 호출 끝에 다시 싣느라 순서마저 없다.
    for (const batch of deps.mediaWindow.takeForRequest()) {
      args.modelData.input.push({
        role: "user",
        content: [
          {
            type: "input_text",
            text: toolMediaNote(batch.tools, batch.items.length, batch.dropped),
          },
          ...batch.items,
        ],
      } as AgentInputItem);
    }
    deps.fitHistory?.(args.modelData);
    return args.modelData;
  };
};

import { assertLiveModelAllowed, regressionModel } from "../regression-model-guard.js";
import { publishTurnMeta, REASONING_NOT_SENT } from "../turn-meta.js";
import { beginSummaryUsage } from "../auxiliary-usage.js";
import { ProviderUnavailableError } from "../rate-limit.js";

/**
 * 이 턴이 실제로 붙을 연결 — 주소·키가 여기서 정해진다.
 * ★**턴의 폴더(cwd)를 같이 넘긴다** (2026-10-10 아스트라 검토). 종전엔 cwd 없이 데몬 폴더 설정만 읽어, 프로젝트에만 정의한 서버로
 *  위임하면 고르는 쪽(인증 판정은 cwd 를 본다)과 붙는 쪽이 갈렸다 — 로컬 서버 대신 정품 OpenAI 로 가거나 키 없음으로 멈췄다.
 * ★**이름을 줬는데 못 찾으면 실패다** — 조용히 정품 OpenAI 로 바꾸지 않는다(다른 서버·다른 키로 간다). 미지정(레거시 호출)만
 *  정품 openai 다.
 */
export const pickOpenAiConn = (
  provider: string | undefined,
  cwd: string | undefined,
): NonNullable<ReturnType<typeof resolveProviderConn>> => {
  if (provider === undefined) return resolveProviderConn("openai")!;
  // 턴 폴더에 없으면 **데몬 폴더**(믿는 폴더) 기준으로 한 번 더 — 모델 이름을 직접 적은 경로(`provider:model`)는 데몬 폴더 기준으로
  //  해석되므로, 거기서 고른 서버를 여기서 못 찾으면 고르는 쪽과 붙는 쪽이 또 갈린다(2026-10-10 재검토 F1: 그렇게 회귀했다).
  const conn = resolveProviderConn(provider, cwd) ?? (cwd !== undefined ? resolveProviderConn(provider) : null);
  if (conn === null) {
    throw new ProviderUnavailableError(`'${provider}' is not a configured provider for this folder — check models.providers in settings.json.`);
  }
  return conn;
};

// ★SDK 실행 추적을 끈다 (2026-10-06). 기본값이 «켜짐» 이라 프로세스 환경에 `OPENAI_API_KEY` 가 있으면 매 턴의 추적을
//  **입력·출력 내용까지** `api.openai.com/v1/traces/ingest` 로 올렸다 — 그 턴이 OpenRouter·Google·Ollama 로 돌았어도.
//  키가 없으면 대신 «No API key provided for OpenAI tracing exporter» 가 매 턴 로그에 찍혔다(6월부터 21일치).
//  우리는 이 추적을 쓰지 않는다(관측은 우리 이벤트·로그가 한다). 모듈이 로드될 때 한 번이면 전역이다.
setTracingDisabled(true);

/**
 * SDK 도구 결과(`rawItem.output`)의 글 — string / `{text}` 노드 / **text 노드 배열**(MCP CallToolResult). 활동 미리보기와 기록이 같은 글을 쓴다.
 * ★배열 처리 누락 (2026-07-29): `{text}` 만 보던 종전 코드는 배열에서 "" 를 만들어 openai 에서만 출력이 안 붙었다.
 */
export const openAiToolOutputText = (rawOut: unknown): string => {
  const textOf = (n: unknown): string =>
    typeof n === "string" ? n : n && typeof n === "object" ? String((n as { text?: unknown }).text ?? "") : "";
  return Array.isArray(rawOut) ? rawOut.map(textOf).filter((t) => t !== "").join("\n") : textOf(rawOut);
};

/**
 * 스트림 이벤트 → 이 턴의 기록 항목(2026-09-30) — `tool_called` → 호출, `tool_output` → 결과(가린 보존본 — Codex 와 같은 보존 상한). 그 밖은 undefined.
 * ★순수 함수로 둔 이유: 이 어댑터는 실모델 금지 가드 때문에 실경로 회귀가 못 돈다 — 이음매를 **실행해서** 검사할 자리가 여기다
 *  (소스 모양만 보던 그물을 변이 6개가 전부 통과했다 — 적대 검토 G4).
 */
export const openAiTurnToolItem = (ev: unknown): ResponseInputItem | undefined => {
  const e = ev as { type?: unknown; name?: unknown; item?: { rawItem?: unknown } } | null;
  if (e?.type !== "run_item_stream_event") return undefined;
  const raw = e.item?.rawItem as
    | { type?: unknown; name?: unknown; arguments?: unknown; callId?: unknown; call_id?: unknown; output?: unknown }
    | undefined;
  const callId = typeof raw?.callId === "string" ? raw.callId : typeof raw?.call_id === "string" ? raw.call_id : "";
  if (callId === "") return undefined;
  if (e.name === "tool_called") {
    if (raw?.type !== "function_call" || typeof raw.name !== "string") return undefined;
    return { type: "function_call", call_id: callId, name: raw.name, arguments: typeof raw.arguments === "string" ? raw.arguments : "" };
  }
  // 저장 모양 = 가린 보존본(2026-11-19) — 모델은 그 턴에 SDK 를 통해 결과를 본다. 종전엔 저장만 진입 상한으로 잘라 이력 요약 뒤 가운데를 못 되찾았다.
  if (e.name === "tool_output") return preservedToolOutputItem(callId, openAiToolOutputText(raw?.output));
  return undefined;
};

/**
 * 스트림 이벤트 → 최종 답 선택(B1)의 순서 기록 한 칸(2026-11-17) — 모델 응답 메시지(`message_output_created`)는 그 글, 도구 호출은 그 이름.
 *  순수 함수 — 검사가 실행으로 본다(`openAiTurnToolItem` 과 같은 이유).
 */
export const openAiAnswerStep = (ev: unknown): AnswerStep | undefined => {
  const e = ev as { type?: unknown; name?: unknown; item?: { rawItem?: unknown } } | null;
  if (e?.type !== "run_item_stream_event") return undefined;
  const raw = e.item?.rawItem as { type?: unknown; role?: unknown; name?: unknown; content?: unknown } | undefined;
  if (e.name === "tool_called") return raw?.type === "function_call" && typeof raw.name === "string" ? { tool: raw.name } : undefined;
  if (e.name !== "message_output_created" || raw?.role !== "assistant" || !Array.isArray(raw.content)) return undefined;
  const text = (raw.content as Array<{ type?: unknown; text?: unknown }>)
    .filter((c) => c?.type === "output_text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("");
  return { text };
};

/** 반환에 싣는 이 턴의 기록 — Codex 와 같은 `collectTurnItems`(짝 맞추기·비밀값 가림). 없으면 필드를 안 싣는다. */
export const openAiTurnItemsField = (slice: readonly ResponseInputItem[], finalText: string): { turnItems?: ReturnType<typeof collectTurnItems> } => {
  const turnItems = collectTurnItems(slice, finalText);
  return turnItems.length > 0 ? { turnItems } : {};
};

/**
 * 도구 기록에 작업 중 추가 지시를 **받은 자리에** 끼운다(2026-12-30) — 종전엔 이 턴의 요청에만 싣고 저장하지 않아 다음 턴부터 이력에 없었다.
 * 스트림 이벤트가 요청보다 늦게 도착할 수 있어 도착 순서가 아니라 «그때까지 끝난 도구 결과 수» 로 자리를 정한다.
 */
export const withSteering = (items: readonly ResponseInputItem[], said: readonly { item: ResponseInputItem; outputs: number }[]): ResponseInputItem[] => {
  const out: ResponseInputItem[] = [];
  let next = 0;
  let outputs = 0;
  const place = (): void => { while (next < said.length && said[next]!.outputs <= outputs) out.push(said[next++]!.item); };
  place();
  for (const it of items) {
    out.push(it);
    if (it.type === "function_call_output") { outputs += 1; place(); }
  }
  return [...out, ...said.slice(next).map((s) => s.item)];
};

// ★스캐폴딩 스트립 (2026-07-28) — transcripts 의 user 턴에는 SYSTEM.md·system-reminder 등
//  런타임 주입물이 함께 박혀 있다(실측: 최근 14일 282행 평균 41,132자·최대 1,324,574자).
//  그대로 재주입하면 **캡의 대부분을 헌법 재전송이 먹어** 정작 대화 히스토리가 밀려난다
//  (charCap 200,000 기준 스캐폴딩 5턴이면 대화 0). codex 는 같은 자리에서 이미 스트립한다
//  (openai-codex-oauth-history.ts) — 어댑터 간 동작이 갈리던 것을 맞춘다(원칙 2).
//  스트립 결과가 비면 원문 유지(정보 손실 방지) — codex 와 같은 폴백.
const stripped = (c: string): string => stripInternalRuntimeScaffolding(c).trim() || c;
/**
 * 이력 턴을 SDK 입력으로 — 도구 기록은 되살리지 않지만 작업 중 추가 지시(`said`)는 사용자의 말이라 그 답 앞에 싣는다(2026-12-30, 종전엔 조용히 빠졌다).
 * 본문이 빈 비서 행(선택지만 띄운 턴의 도구 항목 그릇, `appendApiTurn`)은 글로 낼 것이 없다.
 */
export const openAiHistoryItems = (turns: ReturnType<typeof historyForRequest>["turns"]): AgentInputItem[] => {
  const user = (text: string): AgentInputItem => ({ role: "user", content: [{ type: "input_text", text }] });
  return turns.flatMap((t): AgentInputItem[] =>
    t.role === "user"
      ? [user(stripped(t.content))]
      : [
          ...(t.said ?? []).map(user),
          ...(t.content === "" ? [] : [{ role: "assistant" as const, status: "completed" as const, content: [{ type: "output_text" as const, text: stripped(t.content) }] }]),
        ],
  );
};

// Guard the SDK's final serialized payload, including tools and subsequent run steps.
export function boundedClient(apiKey: string, baseURL: string | undefined, check: (chars: number) => void) {
  return new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}), maxRetries: 0,
    fetch: async (url, init) => {
      if (typeof init?.body !== "string") throw new Error("Cannot measure assembled input");
      try { check(init.body.length); }
      catch (error) {
        // Throwing here becomes a generic SDK connection failure. Preserve the actionable reason.
        return Response.json({ error: { message: (error as Error).message } }, { status: 400 });
      }
      return fetch(url, init);
    },
  });
}

export async function openAiModelForTurn(model: string, apiKey: string, baseURL: string | undefined, policy: ReturnType<typeof turnCompaction>) {
  return policy.ceiling !== undefined
      ? await new OpenAIProvider({
          openAIClient: boundedClient(apiKey, baseURL, policy.check),
          useResponses: baseURL === undefined,
        }).getModel(model)
      : baseURL === undefined
      ? model
      : await new OpenAIProvider({
          apiKey,
          baseURL,
          useResponses: false,
        }).getModel(model);
}

export const runOpenAi = async (
  input: RegionASdkInput,
): Promise<RegionASdkOutput> => {
  // 턴 시작 — 첫 요청 전(프롬프트 조립·도구 준비)을 «턴 준비» 로 재는 기준(`_request-timing.ts`).
  const turnStartAt = Date.now();
  // 회귀가 주입한 가짜 Model(회귀 모드에서만 설정 가능) — 있으면 아래 모든 모델 생성 자리가 그걸 쓴다.
  const injectedModel = regressionModel();
  if (injectedModel === undefined) assertLiveModelAllowed();
  // 채널/세션 분리(ADR 2026-07-15 §D1) — 세션-정체성(context/transcripts)은 canonical
  // 저장 채널로 키잉. route() 가 정규화 시 sessionChannel 실어보냄, 미지정 → channel 폴백
  // (회귀 0). 표시/감사는 input.channel 유지 — claude 어댑터와 parity(#2).
  const idChannel = input.sessionChannel ?? input.channel;

  // provider 연결 해석 — google·사용자 서버는 baseURL/apiKey 가 여기서 단일 지점 해석된다(어댑터별 if 분기 0).
  const conn = pickOpenAiConn(input.provider, input.cwd);

  // 인증 가드 — provider conn 기반(기존 OPENAI_API_KEY 직접 throw 완화).
  // 키 없는 서버(사용자 정의, apiKeyEnv 없음)는 자리표시 키로 통과. 정품 openai/google 은 키 필요.
  if (conn.apiKey === undefined || conn.apiKey === "") {
    throw new ProviderUnavailableError(
      `'${input.provider ?? "openai"}' credentials missing — ${conn.apiKeyEnv} is required.`,
    );
  }

  // V3 spike = hello world. instructions·tools·MCP·session resume·자동 메모리 모두 V5+.
  // model 우선순위: facade 주입(input.model) > env > 디폴트.
  const model = input.model ?? envValue("OPENAI_MODEL") ?? "gpt-4o-mini"; // 빈 `OPENAI_MODEL=` 은 «없음»

  // baseURL 지정(ollama/google 등 compat) → OpenAIProvider 로 Model 인스턴스 생성 후 주입.
  //  - 동시성 안전: provider/Model 이 호출 스코프 지역 변수(전역 setDefaultOpenAIClient 금지).
  //  - Chat Completions 강제(useResponses:false): Ollama/Gemini 가 OpenAI Responses API
  //    미지원 → compat 안전 경로. provider 가 baseURL/apiKey 로 OpenAI 클라이언트를 내부 생성
  //    (cross-package OpenAI 타입 동일성 충돌 회피 — node_modules 실측 반영. §2 경로 B 동치).
  //  - Model 인스턴스를 Agent.model 에 주입하므로 전역 run() 그대로 사용(현행 흐름 보존).
  // baseURL 미지정(정품 openai) → 현행 string model 유지(Responses 경로·회귀 0).
  const policy = turnCompaction("openai", input.provider ?? "openai", model, input.threadKey, input.cwd);
  const gauge = createGaugeReporter({
    threadKey: input.threadKey, channel: idChannel, internal: input.internal, turnBoundary: input.turnBoundary,
    requestedModel: model, effectiveWindowTokens: () => policy.contextPolicy().effectiveWindowTokens,
  });
  const modelArg = injectedModel ?? await openAiModelForTurn(model, conn.apiKey, conn.baseURL, policy);

  // 2b (2026-06-15) — 도구 능력 parity (층 1). codex 어댑터가 depth 0 turn 에 등록하는
  // 도구 세트와 *동일 능력*을 등록한다. 분기 A(직접 주입): 기존 capability 팩토리 +
  // `_mcp-bridge.ts` 가 만든 `MCPServer` 인스턴스를 `Agent.mcpServers` 에 그대로 주입.
  //  - 핸들러 로직 단일 소스: codex/claude 와 동일 팩토리·동일 bridge 재사용(재구현 0).
  //  - agents SDK 가 run() 루프에서 listTools/callTool 을 자동 구동(codex 의 수동 raw-fetch
  //    agentic loop 재현 불필요) — getMcpToolsFromServer 가 listTools 직접 호출,
  //    bridge listTools 는 lazy 자동 connect(_mcp-bridge.ts ensureConnected).
  //  - 어댑터별 특수 분기 0: depth 가드·sendAttachment 조건부·extraMcpServers 는 codex
  //    (openai-codex-oauth.ts L820~953)와 *동일 규칙* 답습.
  // discoveryCwd — 스킬/스폰 발견 cwd. codex 답습(input.cwd ?? home). β: home 폴백.
  const discoveryCwd = input.cwd ?? getPaths().home;
  const depth = input.subagentDepth ?? 0;
  // ★도구 노출 사다리 — 판정은 `capability-reach.ts` 한 곳(claude·codex 와 같은 표).
  const turnKind = turnKindOf(input);
  // 스킬 서버(`invoke_skill`·`find_skills`)와 `find_capabilities` 의 플러그인 스킬 항목이 **같은** cwd·칸을 쓴다 — 한 번 만들어 둘에 넘긴다(⑥).
  const skillScope = { cwd: discoveryCwd, turn: turnKind };

  // lean 도구 정책 (2026-06-15, architect §2a I-2). 중립 신호 toolPolicy 를 *이 어댑터의
  // 도구 집합*(MCP 서버들)에서 해석한다 — 도구명 매핑은 어댑터 안(추상 누수 0, I-3).
  //  - {mode:"none"}: capability/spawn/extra 서버 0개 등록 → 도구 없는 lean child.
  //    (= 로컬 nano 가 실제 타는 경로. 도구 미지원 모델 graceful 도 자연 해결.)
  //  - {mode:"allow"}: 정밀 allowlist 필터는 후속(YAGNI §2a). 안전 degrade = 전체 유지.
  //  - undefined: 현행 전체 도구 (회귀 0).
  // codex/claude 와 *동형 규칙* — 한쪽만 적용 시 미완성(I-2).
  const toolsNone = input.toolPolicy?.mode === "none";

  // externalTools 패스스루 (ADR 2026-07-25 §Decision-5, 스파이크 §2) — LLM 게이트웨이 전용,
  // toolsNone(=tiguclaw MCP 서버 0)과 완전 독립인 `Agent.tools`(native FunctionTool[]) 필드에
  // 등록한다(§2.3 확정 — mcpServers 와 서로 다른 필드라 toolPolicy 게이팅과 애초에 안 만남).
  // execute() 는 부작용 0 — 실제 실행 대신 `{callId, name, argumentsJson}` 을 클로저 배열에
  // 수집만 하고 마커 문자열을 반환한다. `stopAtToolNames` 가 그 반환값을 finalOutput 으로
  // 승격해(§2.1) 즉시 턴을 멈추지만, 우리는 finalOutput 을 안 쓰고 이 수집 배열로 판정한다
  // (실제 실행 자체를 막는 원시기능이 SDK 에 없어 "실행되지만 부작용 0"으로 동등 효과, 확인됨).
  // 병렬 tool_call 도 SDK 가 각 호출마다 execute() 를 1회씩 부르므로(§2.2 코드 확정) 전량 수집.
  const externalToolNames = new Set((input.externalTools ?? []).map((t) => t.name));
  const externalToolCallsCollected: NonNullable<RegionASdkOutput["externalToolCalls"]> = [];
  const nativeExternalTools = (input.externalTools ?? []).map((t) =>
    tool({
      name: t.name,
      description: t.description ?? "",
      // 앱 함수 스키마(JSON Schema) 원본 그대로 통과 — non-strict(스키마를 tiguclaw 가
      // 임의로 조이지 않는다). 런타임 형상 검증은 model+SDK 가 수행, 여기선 캐스팅만.
      parameters: (t.parameters ?? {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: true,
      }) as never,
      strict: false,
      execute: async (
        _args: unknown,
        _ctx?: unknown,
        details?: { toolCall?: { callId?: string; arguments?: string } },
      ) => {
        const callId = details?.toolCall?.callId ?? randomUUID();
        const argumentsJson =
          details?.toolCall?.arguments ?? JSON.stringify(_args ?? {});
        externalToolCallsCollected.push({ id: callId, name: t.name, argumentsJson });
        return JSON.stringify({ __passthrough: true, name: t.name });
      },
    } as Parameters<typeof tool>[0]),
  );

  // reply-intent — 무인자 도구 호출 시 클로저로 플래그 set (turn 별 격리, 함수 지역).
  let replyToTrigger = false;
  // 보고 표시 — 보고 기본 생략 턴(`input.reportOmittable`)에만 `report_to_user` 가 실린다(notify-owner-report-contract §3-2).
  let reportMarked = false;
  /** 도구 미지원으로 도구 없이 다시 물었나 — 그 시도는 생략을 증명하지 못한다(§3-3). */
  let toolsDropped = false;
  /** 이 턴에서 모델이 부른 도구 이름 · 흘려보낸 글 — 도구 미지원 거부가 «진행 뒤» 에 왔는지 가른다(그때는 도구 없이 다시 묻지 않는다). */
  const calledTools = new Set<string>();
  let streamedText = "";
  // 선택지를 전달하지 못해 텍스트로 대신 물어야 하는 질문 — 비어 있지 않으면 보고 생략을 증명하지 않는다(판정은 prompt-options 팩토리).
  const fallbackQuestions = new Set<string>();

  let ownFileOpsBridge: MCPServer | undefined;
  const mcpServers: MCPServer[] = toolsNone
    ? []
    : [
        await adaptClaudeMcpServer(createMemoryMcpServer(), "memory"),
        // 3b — baseCwd=discoveryCwd(input.cwd ?? home) 주입 → 상대경로 기준점이 턴 cwd
        // (프로젝트). claude(SDK options.cwd) 와 대칭 = #2 parity(ADR 2026-07-06 §3b).
        // threadKey(ADR 2026-07-17 §Phase 2/§6 마감) — openai 백그라운드 셸의
        // shell.started.threadKey 가 실 세션이 되도록 전파(이전엔 baseCwd 만 넘겨 "" 폴백).
        ownFileOpsBridge = await adaptClaudeMcpServer(
          // ★includeWebSearch — openai 어댑터는 자체 웹 검색 수단이 없다(claude=SDK
          //  builtin, codex=backend native). 여기만 config-driven provider 로 닫는다
          //  (settings.json search.provider + 키 env, 미설정이면 도구 미등록).
          createFileOpsMcpServer(discoveryCwd, input.threadKey, {
            includeWebSearch: true,
            // abortSignal — /stop·취소가 포그라운드 셸까지 끊게(G, 2026-07-28).
            abortSignal: input.abortSignal,
          }),
          "file-ops",
        ),
        await adaptClaudeMcpServer(createTodoMcpServer(input.threadKey), "todo"),
        // 세션 이름 도구(2026-08-07) — ★**표를 거친다**(2026-09-10, claude/codex 와 parity).
        //  위임받은 턴이 사용자의 대화를 고칠 수 있던 것을 닫는다 — 권한 문제다.
        ...(reaches("session-tools", turnKindOf(input))
          ? [
              await adaptClaudeMcpServer(
                createSessionToolsMcpServer(input.threadKey, input.userWaiting !== undefined),
                "session-tools",
              ),
            ]
          : []),
        // 확정 지침 쓰기(2026-10-13, claude/codex 와 parity) — 메인만(표가 정한다).
        ...(reaches("directives", turnKindOf(input))
          ? [await adaptClaudeMcpServer(createDirectivesMcpServer(), "directives")]
          : []),
        await adaptClaudeMcpServer(createProjectRegistryMcpServer(input.threadKey, discoveryCwd), "projects"),
        // 런타임 유지보수 detect (2026-07-12, P1) — maintenance_status. 읽기전용·저위험 =
        // memory/projects/skills 와 동일 무조건 등록(claude/codex 와 parity, 계약서 §3.1).
        await adaptClaudeMcpServer(createMaintenanceMcpServer(), "maintenance"),
        await adaptClaudeMcpServer(
          createSkillInvokeMcpServer(skillScope.cwd, {
            channel: input.channel,
            threadKey: input.threadKey,
            adapter: "openai",
          // 이 턴의 칸 — find_skills 가 자기 칸 스킬만 돌려주게(인덱스와 같은 규칙).
          turn: skillScope.turn,
          }),
          "skills",
        ),
        await adaptClaudeMcpServer(
          createReplyIntentMcpServer(() => {
            replyToTrigger = true;
          }, input.reportOmittable === true ? { onReport: () => { reportMarked = true; } } : undefined),
          "reply-intent",
        ),
      ];

  // send-file — 채널 전송 클로저가 있을 때만 등록 (codex/claude 조건부 주입과 parity).
  // per-turn dedup Set(클로저 지역) → 같은 경로 재호출 멱등. lean(none) 은 전부 생략.
  if (!toolsNone && input.sendAttachment !== undefined) {
    const sentFiles = new Set<string>();
    mcpServers.push(
      await adaptClaudeMcpServer(
        createSendFileMcpServer(input.sendAttachment, sentFiles),
        "send-file",
      ),
    );
  }

  // notify_owner(2026-10-25) — 자기 잡이 있는 턴(매니저·서브)만. 판정은 팩토리 한 곳(claude/codex 와 같은 조건, 설계 §6).
  const notifyOwnerServer = toolsNone ? undefined : createNotifyOwnerMcpServer(input);
  if (notifyOwnerServer !== undefined) {
    mcpServers.push(await adaptClaudeMcpServer(notifyOwnerServer, "notify-owner"));
  }

  // 앞선 도구 결과 다시 읽기(2026-09-30) — codex 와 같은 도구. 대화를 클로저로 잡는다(세션 정체성 채널).
  if (!toolsNone) {
    mcpServers.push(
      await adaptClaudeMcpServer(
        createToolRecallMcpServer(input),
        "tool-recall",
      ),
    );
  }

  // prompt-options(축1, 2026-06-25) — 객관식 선택지 제시. 채널 렌더 클로저가 있을 때만
  // 등록 (claude 조건부 주입과 parity). per-turn dedup Set(클로저 지역) → 같은 질문
  // 재호출 멱등. lean(none) 은 생략. 한쪽만 등록 = #2 차단이라 send-file 과 1:1 동형.
  if (!toolsNone && input.presentOptions !== undefined) {
    const askedQuestions = new Set<string>();
    mcpServers.push(
      await adaptClaudeMcpServer(
        createPromptOptionsMcpServer(input.presentOptions, askedQuestions, input.threadKey, fallbackQuestions),
        "prompt-options",
      ),
    );
  }

  // spawn_agent — depth 0 turn 만 등록(child depth≥1 미등록 → 재spawn 물리 차단).
  // codex L932-940 답습. runner 인자 주입(circular 회피)은 팩토리 내부 처리.
  if (!toolsNone && reaches("agents", turnKind)) {
    mcpServers.push(
      // 잡 소유 브리지 — 안쪽 경계(잡 상한)보다 넉넉한 천장(codex 어댑터와 동형).
      await adaptClaudeMcpServer(
        createSpawnAgentMcpServer(input),
        "agents",
        JOB_OWNING_TOOL_CALL_TIMEOUT_MS(),
      ),
    );
  }

  // 백그라운드 매니저 발사 도구 (2026-06-17) — run_in_background/list_workers.
  // depth 0 + workerDepth 0 turn 만 등록 → 매니저가 또 매니저 발사 불가(W-I5). lean(none)
  // 은 미등록(toolsNone). codex/claude 와 동일 의미(W-I3 — 어댑터 분기 0).
  if (!toolsNone && reaches("workers", turnKind)) {
    mcpServers.push(
      await adaptClaudeMcpServer(createWorkerMcpServer(input), "workers"),
    );
  }

  // 커스텀 HTTP 엔드포인트 등록/조회/삭제 도구 (2026-06-18) — register_endpoint/
  // list_endpoints/delete_endpoint. worker 와 *동일* 가드(!toolsNone && depth 0 &&
  // workerDepth 0). lean(none = restricted 엔드포인트 턴)이면 미등록 → 엔드포인트가
  // 또 엔드포인트를 만드는 재귀 자연 차단. claude/codex 와 동일 의미(어댑터 분기 0).
  if (!toolsNone && reaches("endpoints", turnKind)) {
    mcpServers.push(
      await adaptClaudeMcpServer(createEndpointToolsMcpServer(), "endpoints"),
    );
  }

  // 커스텀 슬래시 명령 등록/조회/삭제 도구 (2026-06-18) — register_command/
  // list_commands/delete_command. endpoint/worker 와 *동일* 가드(!toolsNone && depth 0
  // && workerDepth 0). lean(none) 이면 미등록. claude/codex 와 동일 의미(어댑터 분기 0).
  // 슬래시 명령은 항상 prompt 라 mode 무관.
  if (!toolsNone && reaches("commands", turnKind)) {
    mcpServers.push(
      await adaptClaudeMcpServer(createCommandToolsMcpServer(), "commands"),
    );
  }

  // 외부 MCP 등록 도구 (2026-07-07) — add/list/remove_mcp_server. endpoint/command 와
  // *동일* 가드. 파일(<home>/mcp.json)만 다룸. claude/codex 와 parity(#2 — 도구 분기 0).
  // (외부 MCP 실연결 브리지는 Phase 2 — 지금은 등록 도구만 3어댑터 대칭.)
  if (!toolsNone && reaches("mcp-admin", turnKind)) {
    mcpServers.push(
      await adaptClaudeMcpServer(createMcpAdminMcpServer(discoveryCwd), "mcp-admin"),
    );
  }

  // 모델 추론 강도 손잡이(set_model_reasoning) — claude/codex 와 parity(#2).
  // ★cwd 는 위 resolveReasoningEffort 호출과 **같은 값**을 준다(input.cwd, 미지정 시
  //  process.cwd()) — 도구가 쓰고 나서 되읽는 유효값이 어댑터가 실제로 볼 값과 갈리면,
  //  "프로젝트 층이 덮고 있다" 경고가 거짓말을 한다.
  // ★종전엔 mcp-admin 과 **한 조건문**을 같이 썼다. 이름마다 물어야 표(`REACH`)가 실제로
  //  판정에 쓰이고, 셋 중 하나의 등급을 바꿔도 나머지가 딸려가지 않는다.
  if (!toolsNone && reaches("model-settings", turnKind)) {
    mcpServers.push(
      await adaptClaudeMcpServer(
        createModelSettingsMcpServer(input.cwd ?? process.cwd(), input.modelSelection),
        "model-settings",
      ),
    );
  }

  // 홈 위젯 배치(configure_home) — claude/codex 와 parity(§J.5).
  if (!toolsNone && reaches("home-widgets", turnKind)) {
    mcpServers.push(
      await adaptClaudeMcpServer(createHomeWidgetsMcpServer(), "home-widgets"),
    );
  }

  // ★외부 MCP 실연결(Phase 2, #2) — <home>/mcp.json 의 서버를 @mcp/sdk 클라이언트로 연결한
  // persistent 브리지를 도구로 노출(claude 네이티브와 parity). depth0 메인 턴만. 이 브리지는
  // close()=no-op 이라 아래 finally 의 일괄 close 가 외부 연결을 끊지 않는다(캐시 재사용).
  // 메인 턴(전역) 또는 프로젝트 위임 서브/매니저(전역+프로젝트 <cwd>/.mcp.json — 지연연결 캐시).
  /**
   * **이름을 우리가 안 지은 MCP 서버** — 재실행 안전 판정이 출처를 봐야 한다.
   * 외부 MCP(`.mcp.json`)와 **플러그인** 둘 다 담는다(레드팀 P4).
   * ★`mcpServers` 에 **실제로 들어가는 값**을 담는다 — 래핑된 사본을 push 하면서 원본을
   *  담으면 객체 동일성이 어긋나 판정이 조용히 false 가 된다(레드팀 P5).
   */
  const externalMcpBridges = new Set<MCPServer>();

  if (
    !toolsNone &&
    (reaches("external-mcp", turnKind) || isProjectMcpCwd(input.cwd))
  ) {
    for (const bridge of await getConnectedExternalMcpBridges(input.cwd)) {
      // ★죽은 브리지 하나가 **턴 전체를 무너뜨리지 않게** 한다 — codex 와 *같은 규칙*
      //  (`openai-codex-oauth.ts` 의 external-mcp 블록, 2026-08-19 실사고).
      //  외부 브리지는 persistent 캐시라 연결된 뒤 대상 앱이 꺼지면(Unity Editor 종료·
      //  stdio 프로세스 사망) 캐시에 **죽은 클라이언트**가 남는다. 그 상태로 push 하면
      //  SDK 의 `getAllMcpTools` 가 제 손으로 `listTools()` 를 불러 `Not connected` 를
      //  던지고, `isToolsUnsupported` 에 안 걸려 rethrow → **턴이 통째로 죽는다.**
      //  ★선점 스캔의 `listSafely` 는 **스캔만** 지킨다 — 죽은 브리지는 그 뒤로도
      //   `mcpServers` 에 남아 있었다. 여기서 빼야 비로소 턴이 산다.
      //  ★최악은 «이 턴에서 그 서버를 못 쓴다» 여야지 «턴이 죽는다» 가 아니다.
      //   다시 켜면 다음 턴에 복구된다(끊긴 연결은 다음 맞추기가 다시 연결한다 — external-mcp.ts).
      //  ★건너뛰는 래퍼는 **여기서 놓는다** — mcpServers 에 안 들어가 턴 끝 close 에 안 닿는다(놓지 않으면 설정이 바뀐
      //   옛 연결이 shutdown 까지 안 닫힌다).
      if ((await probeBridgeTools(bridge)) === null) {
        await bridge.close();
        continue;
      }
      mcpServers.push(bridge);
      // ★**출처를 적어둔다** (2026-09-15 아스트라 지적) — 재실행 안전 판정이 «외부 MCP 인가»
      //  를 봐야 하는데, 이 어댑터의 브리지는 무접두사 규약이라 이름만으론 구분이 안 된다.
      //  이름 목록을 만들지 않고 **서버 객체 자체**를 표시한다(이름이 겹쳐도 안 틀린다).
      externalMcpBridges.add(bridge);
    }
  }

  // 자가 업데이트 도구 (2026-06-26) — update_self. command-tools 와 *동일* 가드
  // (depth 0 + workerDepth 0) — 매니저/서브에이전트가 자가 업데이트 트리거 불가(재귀 차단).
  // 위험 로직 0(전부 runSelfUpdate). notify 좌표는 현재 turn 의 channel/threadKey 에서
  // 도출 — 재시작 후 부팅이 요청자에게 "완료" 회신. claude/codex 와 parity(#2).
  if (!toolsNone && reaches("update-self", turnKind)) {
    mcpServers.push(
      await adaptClaudeMcpServer(
        createUpdateSelfMcpServer(
          notifyDestFromCoords(
            input.channel,
            input.threadKey,
            input.channelAddress,
          ),
        ),
        "update-self",
      ),
    );
  }

  // extraMcpServers — router 가 facade 통해 전달하는 plugin MCP(scheduler add_schedule 등).
  // codex L946-953 / claude mcpServers spread 와 동등(LLM-agnostic parity). lean 은 생략.
  // ★`REACH.plugins` 가 오늘의 답("전부")을 명시로 들고 있다 — 조건 없는 통과로 두면
  //  그게 결정인지 빠뜨림인지 코드만 봐선 모른다.
  if (!toolsNone && reaches("plugins", turnKind)) {
    // ★공유 브리지 — 인스턴스당 하나(codex 와 동일). MCP 인스턴스는 transport 를
    //  하나만 갖고, 같은 인스턴스를 find_capabilities 가 또 어댑팅한다.
    // ★**먼저 잡은 쪽이 갖는다** (2026-09-10). 종전엔 그냥 뒤에 붙였는데, 이 SDK 는
    //  이름이 겹치면 **던진다**: `UserError: Duplicate tool names found across MCP
    //  servers`(agents-core/dist/mcp.js L438·L462, `includeServerInToolNames` 기본 false).
    //  즉 코어와 이름이 겹치는 플러그인 하나가 **그 턴을 통째로 죽인다** — codex 는
    //  거절+경고로 부드럽게 막고, claude 는 SDK 이름공간(`mcp__<server>__<tool>`)이라
    //  애초에 안 겹친다. 같은 플러그인이 어댑터마다 셋 다 다르게 굴렀다
    //  ([[feedback_every_feature_llm_agnostic]]).
    // ★codex 와 **같은 함수·같은 규칙**을 쓴다(`claimToolNames`). 판정을 두 벌 만들면
    //  언젠가 갈린다 — 접두사를 붙이는 길은 openai 에서만 이름이 달라져 parity 를
    //  반대로 깨므로 안 쓴다.
    // ★★**하나가 죽어도 턴은 산다** (2026-09-10 적대 검토 P3). 이 사전 스캔은
    //  `mcpServers` 전부를 도는데 거기엔 **외부 MCP 브리지**가 이미 들어 있다. 외부 브리지는
    //  persistent 캐시라, 연결된 뒤 대상 앱이 꺼지면(Unity Editor 종료·stdio 프로세스 사망)
    //  `listTools()` 가 `Not connected` 를 던진다 — codex 는 2026-08-19 에 **그것으로 턴 조립이
    //  통째로 실패**했고(매니저 소환이 50ms 만에 죽었다) 그래서 거기엔 try/catch 가 있다.
    //  내가 이 스캔을 추가하며 **같은 사고를 openai 쪽에 그대로 되살렸다**.
    //  ★못 읽은 서버는 «이름을 안 잡은 것» 으로 둔다 — 최악이 «플러그인 이름을 못 막는다» 이지
    //   «턴이 죽는다» 가 아니어야 한다.
    const listSafely = async (s: { name?: string; listTools: () => Promise<unknown[]> }) => {
      try {
        return await s.listTools();
      } catch (e) {
        console.warn(
          `[tools] '${s.name ?? "?"}' 도구 목록을 못 읽었습니다(${e instanceof Error ? e.message : String(e)}) — ` +
            "이름 선점 스캔에서 건너뜁니다(그 서버의 이름은 못 막습니다).",
        );
        return [];
      }
    };
    const taken = new Set<string>();
    for (const s of mcpServers) {
      for (const t of await listSafely(s as never)) {
        const n = (t as { name?: unknown }).name;
        if (typeof n === "string" && n !== "") taken.add(n);
      }
    }
    for (const [name, server] of Object.entries(input.extraMcpServers ?? {})) {
      // ★이 턴의 취소 신호를 플러그인 도구 요청까지 잇는다(codex 와 같은 호출) — 없으면 /stop 뒤에도 진행 중인
      //  플러그인 도구(computer-use 입력 등)가 끝까지 돈다. SDK 의 4번째 인자는 아래 훅 래퍼를 지나며 버려지므로 여기서 묶는다.
      const bridge = await adaptSharedClaudeMcpServer(server, name, undefined, input.abortSignal);
      const claim = claimToolNames(
        // 코어가 잡은 이름 집합을 `ToolClaimMap` 면으로 넘긴다(값은 안 쓴다 — 존재만 본다).
        { has: (n) => taken.has(n), set: (n) => taken.add(n) },
        await listSafely(bridge as never),
        bridge,
        name,
      );
      // 거절이 없으면 원본 그대로(래핑 0 = 회귀 0).
      // ★**플러그인도 외부다** (2026-09-15, 레드팀 P4) — 이름을 우리가 안 지었다.
      //  ★래핑되면 **다른 객체**가 되므로, push 하는 바로 그 값을 표시한다(P5 도 같이 막는다).
      const pluginServer =
        claim.rejected.length === 0
          ? bridge
          : hideTakenTools(bridge, new Set(claim.rejected));
      externalMcpBridges.add(pluginServer);
      mcpServers.push(pluginServer);
    }
  }

  // find_capabilities (P1, capability-awareness contract §3c) — 여기까지 push 된
  // mcpServers 가 *이번 턴 실제 활성* 서버 집합(게이트-aware, 병렬 static list 0 —
  // §3b). skills 와 동일하게 depth 무관 + !toolsNone 만 게이트. 자기 자신은 아직
  // push 전이라 활성 목록에 안 잡힘(§3d, 순환 없음). claude/codex 와 parity — 동일
  // 팩토리·동일 카탈로그, 이 어댑터 몫은 activeNames 주입뿐(분기 0).
  if (!toolsNone) {
    const capabilityActiveNames = mcpServers.map((s) => s.name);
    mcpServers.push(
      await adaptClaudeMcpServer(
        createFindCapabilitiesMcpServer(
          capabilityActiveNames,
          undefined,
          input.extraMcpServers,
          skillScope,
        ),
        "find-capabilities",
      ),
    );
  }

  // PreToolUse/PostToolUse 훅 배선 — Phase 1 (2026-07-24, 계약 §3.3 실측 갱신).
  // 계약 초안은 ToolInputGuardrail(tool 정의 시 부착)+AgentHooks onToolEnd 를 지시했으나,
  // node_modules 실측(`@openai/agents-core/dist/mcp.js` mcpToFunctionTool → `tool({...})`
  // 호출에 inputGuardrails/outputGuardrails 옵션 미전달)상 **MCP 로 노출되는 도구는 guardrail
  // 이 물리적으로 안 붙는다** — 이 어댑터의 전 capability(file-ops/memory/todo/skills/...) 와
  // 외부 MCP 브리지가 전부 MCP 경로라 guardrail 방식으론 커버리지 0%. 대신 실제 실행
  // choke-point 인 `MCPServer.callTool()` 자체를 **이 파일 로컬에서만** wrap 한다 — 원본
  // 팩토리(`_mcp-bridge.ts`/`external-mcp.ts`, codex 어댑터와 공유)는 원본 그대로 두고
  // (다른 어댑터 무영향·회귀 0), 여기서 만든 `mcpServers` 배열 원소만 감싼다. 결과: 이
  // 어댑터가 등록하는 **모든** MCP 도구(capability + extraMcpServers + 외부 MCP 브리지)가
  // 예외 없이 한 지점에서 Pre(차단)/Post(관찰)를 통과 — guardrail 방식보다 오히려 커버리지가
  // 넓다(§한계 없음, MCP 기반이 아닌 native `tool()` 을 이 어댑터가 쓰지 않으므로 100%).
  //  - Pre: block 이면 실제 callTool 을 스킵하고 `formatToolBlock` 문자열을 content 로 반환
  //    (모델이 tool_result 자리에서 거부를 인지 — claude/codex 와 동일 시맨틱, 계약 §2).
  //    codex parity — 차단된 호출은 Post 를 발행하지 않는다(도구가 실행되지 않았으므로).
  //  - Post: callTool 성공/실패(에러 포함) 양쪽에서 발행(계약 §3.1 "에러 케이스 포함" 과
  //    동형) — 관찰 전용, fire-and-forget(`void`, claude 콜백과 동일 — 도구 결과 반환을
  //    지연시키지 않는다). 훅 미설정(대부분) 이면 `runHooks` 조기반환으로 오버헤드 0.
  //  - tool_name 정규화(계약 §4-3)는 `runPreToolUseHooks`/`runPostToolUseHooks` 내부에서
  //    이미 수행(hook-runner.ts) — 이 어댑터의 MCP 브리지가 노출하는 이름은 애초에
  //    `mcp__` 접두사가 없어(codex 와 동일 무접두사 규약) normalize 는 no-op, 원본 이름을
  //    그대로 넘긴다(claude 의 `mcp__server__tool` 접두사 케이스와 무관).
  /**
   * **도구가 돌려준 이미지** — 이 턴 동안만 산다 (2026-09-15).
   *
   * ★종전엔 이 어댑터에 이 경로가 **아예 없었다.** SDK 가 MCP 콘텐츠 블록을 그대로 도구
   *  출력으로 넘기므로(`@openai/agents-core/dist/mcp.js` — `content.length === 1 ?
   *  content[0] : content`), 이미지가 오면 **base64 가 텍스트로** 실렸다. codex 가
   *  2026-08-01 에 고친 사고와 같은 것이고, 어댑터마다 결과가 갈리는 건 원칙 2 위반이다.
   * ★창 규칙과 스텝 경계는 `createToolMediaWindow` 안에 있다 — codex 의
   *  `compactOldToolMedia` 와 **같은 규칙**이고 숫자도 같은 상수에서 온다.
   */
  const toolMediaWindow = createToolMediaWindow<SdkImageItem>();
  const wireToolHooks = (server: MCPServer, external: boolean): MCPServer => ({
    ...server,
    ...(server === ownFileOpsBridge ? { customDataExtractor: ownReadCustomData } : {}),
    async callTool(toolName, args, meta) {
      const toolInput = (args ?? {}) as Record<string, unknown>;
      const pre = await runPreToolUseHooks({
        toolName,
        toolInput,
        cwd: discoveryCwd,
        channel: input.channel,
        threadKey: input.threadKey,
      });
      if (pre.block) {
        return [
          { type: "text", text: formatToolBlock(toolName, pre.blockReason) },
        ] as Awaited<ReturnType<MCPServer["callTool"]>>;
      }
      // ★실행 기준은 **실제 `server.callTool`** 이다 (2026-12-15, Codex 와 같은 판정 — SIWC 단계 A 판정 4 ②). SDK 는 이
      //  `callTool` 을 부르기 직전에만 신호를 보므로(`agents-core` `toolExecution.js` `throwIfAborted`), 승인 훅을 기다리는
      //  사이에 온 취소(/stop·턴 시한)는 훅이 허용해도 여기서 막는다. 이 검사와 `server.callTool` 사이에 await 가 없다.
      //  취소된 run 은 아래 `runOnce` 가 사유째 던진다(모델 재요청 0 — `openai-hook-wait-cancel` 실측).
      //  표식·PostToolUse 를 남기지 않는다 — 도구가 실행되지 않았다. 이미 들어간 호출은 못 끊는다(기존 한계 그대로).
      if (input.abortSignal?.aborted) throw input.abortSignal.reason;
      // ★**dispatch 직전 표시** (2026-09-14, `replay-safety.ts`) — 차단을 지난 뒤, 실행
      //  **전**이다. 성공 후에 찍으면 «효과를 내고 실패한» 호출이 안전해 보인다.
      // ★외부 MCP 는 **이름으로 안전을 추정하지 않는다**(2026-09-15). 판정은 한 곳이다.
      markToolDispatch(
        input.replay,
        toolName,
        isReplaySafeTool({ external, readOnlyByName: isReadOnlyTool(toolName) }),
      );
      try {
        const result = await server.callTool(toolName, args, meta);
        void runPostToolUseHooks({
          toolName,
          toolInput,
          toolResponse: summarizeMcpToolResult(result),
          cwd: discoveryCwd,
          channel: input.channel,
          threadKey: input.threadKey,
        });
        // ★판정은 `toolResultForAdapter`(순수) 가 한다 — 여기 인라인으로 두면 실행 검사가
        //  닿지 않는다(적대 검토 F1: `media.length === 0` → `>= 0` 변이가 스위트 초록으로
        //  통과했다). 어댑터가 하는 일은 **wire 모양으로 옮기는 것**뿐이다.
        const decided = toolResultForAdapter(result, {
          vision: modelSupportsVision(model),
        });
        if (decided.passthrough) return result;
        // ★**배치 = 한 모델 호출 스텝**이다(한 도구 호출이 아니라). 같은 스텝의 병렬 도구
        //  둘이 이미지를 주면 둘 다 살아야 한다 — codex 는 그 둘을 한 메시지에 담으므로,
        //  여기서 도구마다 덮어쓰면 **어댑터 간 동작이 갈린다.** 스텝 경계는
        //  `callModelInputFilter`(모델 호출 직전)가 긋는다.
        toolMediaWindow.add(
          toolName,
          decided.media.map((m) => ({
            type: "input_image" as const,
            image: `data:${m.mimeType};base64,${m.data}`,
          })),
        );
        const read = server === ownFileOpsBridge && toolName === "Read" ? readObservationFromContent(result) : undefined;
        return [{ type: "text", text: decided.text, ...(read ? { _meta: { [READ_RESULT_META]: read } } : {}) }] as Awaited<
          ReturnType<MCPServer["callTool"]>
        >;
      } catch (e) {
        void runPostToolUseHooks({
          toolName,
          toolInput,
          toolResponse: `Error: ${e instanceof Error ? e.message : String(e)}`,
          cwd: discoveryCwd,
          channel: input.channel,
          threadKey: input.threadKey,
        });
        throw e;
      }
    },
  });
  for (let i = 0; i < mcpServers.length; i++) {
    const server = mcpServers[i] as MCPServer;
    mcpServers[i] = wireToolHooks(server, externalMcpBridges.has(server));
  }

  // 2c+2d (2026-06-15) — 세션 연속성 + 메모리/정체성 parity (층 1).
  // codex 어댑터(openai-codex-oauth.ts L785-841)와 *동일 조립 함수*를 그대로 배선:
  // 어댑터 무관 단일 소스(readSystem/readAgent/retrieveContext/...)로 user prompt prefix
  // 를 조립한다. openai 전용 조립 로직 신규 작성 0 — 차이는 "SDK 에 넘기는 형태"(아래
  // AgentInputItem[] 메시지 배열)뿐.
  //
  //   [SYSTEM.md body] + [AGENT.md body] + [AGENT warning] + [agentPathHint]
  //   + [conversation context] + [memory index] + [memory snippet] + [skill index]
  //   + [agent index]  → systemContextParts (system-reminder 스캐폴딩)
  //   [attachment block] + [user text]  → userTurnParts
  // (codex L829-841 의 순서·구성과 1:1. skillIndex/agentIndex 는 위에서 이미 계산됨.)
  const agentBody = readAgent();
  const agentWarn = agentSizeWarning(agentBody);
  // leanMemory (2026-06-15, architect §2c I-5) — lean child 는 메모리 스니펫·인덱스
  // prepend 를 생략(장기기억은 단순작업의 잡음). persona(SYSTEM.md/AGENT.md)는 불가침
  // (I-4) — 아래 systemContextParts 의 system/agentBody 는 그대로. codex/claude 동형(I-2).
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
  // 현재 대화 컨텍스트 — depth 0(실제 사용자 대화)만 (codex L814-818 parity).
  const convoContext =
    depth === 0
      ? formatConversationContext(input)
      : "";
  // 스킬/에이전트 인덱스 — depth 0 turn 만 (codex L805-813 parity). depth≥1 child 는
  // spawn 도구 미등록과 정합해 인덱스도 박지 않음 (재spawn 유도 0).
  const skills = await discoverSkills(discoveryCwd);
  const skillIndex = formatSkillIndex(skills, turnKindOf(input));
  const agentIndex =
    depth === 0 ? formatAgentIndex(await discoverAgents(discoveryCwd)) : "";
  // 모델 프로파일 인지 — depth 0 만 (agentIndex 게이트 parity). 부재/오류 시 ""(graceful).
  const modelProfiles = depth === 0 ? formatModelProfiles(discoveryCwd) : "";

  // SYSTEM.md(작동 헌법) — 매 turn 최상단 (codex/claude parity).
  const system = readSystem();
  // 환경 자기인지(env 블록, runtime-env.ts) — depth 게이트 없음(전 depth, 계약 §1.4).
  const env = formatEnvContext({ cwd: discoveryCwd });
  // 멀티모달 V1 — 현재 turn 첨부 placeholder (경로+메타). 미지정/빈 배열 → "" (회귀 0).
  const attachmentBlock = formatAttachments(input.attachments);

  // 중립 override(게이트웨이) 지정 시 tiguclaw context prefix 전부 스킵(페르소나·컨텍스트 누수 0).
  const { stable: stableContext, volatileParts } =
    input.systemPromptOverride !== undefined
      ? { stable: "", volatileParts: [] as string[] }
      : splitSystemContext({
          system,
          env,
          agent: agentBody,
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

  // 2a (2026-06-15) — 인격(sysprompt) parity. 더미 instructions 폐기, 세 어댑터
  // 공유 작동헌법(`_shared-sysprompt.ts` REGION_A_SYSTEM_PROMPT)을 그대로 주입.
  //  - claude 어댑터: options.systemPrompt (claude-agent-sdk.ts)
  //  - codex 어댑터: instructions = `${SYSTEM_PROMPT}\n${CODEX_PERSISTENCE_PROMPT}`
  //    (persistence 는 codex 전용 append)
  //  - openai 어댑터(본): instructions = SYSTEM_PROMPT (동일 소스, 어댑터 분기 0).
  // ★2026-07-30 — 셋 다 여기에 **안정 스캐폴딩**(SYSTEM.md·AGENT.md·스킬/에이전트 인덱스·
  //  모델 프로파일)을 이어붙인다(composeSystemChannel). 프리픽스 캐시는 앞에서만 매칭해서
  //  user 턴 끝에 실린 48.8KB 가 구조적으로 캐시 불가였다 — splitSystemContext 주석 참조.
  //  휘발 조각(env·대화 컨텍스트·메모리)만 user `<system-reminder>` 에 남는다.
  const instructions =
    input.systemPromptOverride ??
    composeSystemChannel(SYSTEM_PROMPT, stableContext);
  // ★추론 강도 — codex·claude 와 **같은 함수**를 쓴다 (2026-08-15, 적대 검토 F10).
  //  종전엔 이 어댑터만 `models.reasoning` 을 안 읽어서, 사용자가 `openai:<모델>` 로 적으면
  //  **아무 신호 없이 무시**됐다. 회귀 파일이 claude 를 배선할 때 적어둔 근거가 그대로
  //  걸린다 — "설정을 적었는데 어댑터를 바꾸니 무시된다" 는 원칙 #2(모든 기능 LLM 무관)
  //  위반이다. 그때 세 번째 어댑터엔 같은 질문을 안 했다(손으로 어댑터를 열거한 대가).
  //  카탈로그엔 openai 기본값이 없으므로 자연히 "덮어쓰기가 있을 때만" 이 된다.
  // ★프로파일 값이 우선(2026-08-24) — 세 어댑터 같은 순서: 풀 원소 > 전역 > 카탈로그.
  const reasoningEffort =
    input.reasoning ??
    resolveReasoningEffort(input.provider ?? "openai", input.model ?? "", input.cwd);
  // 턴 시작에 «이 모델 · 이 강도» — 보낼 변수 그대로, 안 보내면 «기본» 표식(`turn-meta.ts`).
  publishTurnMeta({ threadKey: input.threadKey, internal: input.internal, adapter: "openai", model: input.model, reasoning: reasoningEffort ?? REASONING_NOT_SENT });
  // ★**보내기 전에** 잘릴 걸 안다 (2026-08-31). 벤더가 `/models` 로 컨텍스트를 알려준
  //  경우에만 — 모르면 침묵한다(추측하면 멀쩡한 모델을 못 쓰게 막는 것처럼 읽힌다).
  //  ★막지 않는다. 말할 뿐이다 — 코드가 판단을 가로채지 않는다
  //  ([[feedback_capability_not_routing]]). 사후 판정(`detectTruncation`)은 그대로 둔다:
  //  컨텍스트를 안 알려주는 provider 는 그쪽으로 잡힌다.
  // ★**도구를 보내는데 그 모델이 도구를 안 한다고 선언했으면** 말한다 (2026-08-31).
  //  벤더가 `/models` 로 선언한 경우에만 — **모르면 침묵한다**(부재 ≠ 지원 안 함).
  //  ★막지 않는다. 선언이 틀릴 수도 있고, 막으면 코드가 판단을 가로채는 것이다.
  const declaresTools = catalogSupportsTools(input.provider ?? "openai", input.model ?? "");
  if (declaresTools === false && mcpServers.length > 0) {
    console.warn(
      `[openai] 이 모델(${input.model ?? "?"})은 **도구를 지원하지 않는다고 선언**했는데 ` +
        `도구 ${String(mcpServers.length)}종을 보냅니다 — 무시되거나 오류가 날 수 있습니다. ` +
        `도구가 필요하면 다른 모델을 쓰세요.`,
    );
  }

  const willTruncate = predictTruncation(
    Buffer.byteLength(instructions, "utf8") + Buffer.byteLength(promptWithMemory, "utf8"),
    catalogContextTokens(input.provider ?? "openai", input.model ?? ""),
  );
  if (willTruncate !== null) {
    console.warn(`[openai] ${willTruncateNote(willTruncate, input.model ?? "?")}`);
  }

  // ★Agent 조립은 `_openai-agent.ts` 가 한다 (2026-09-12, 외부 사냥 H1·H2). 여기 인라인이던
  //  동안 그물이 **모양으로밖에** 못 쟀고, 인자 하나를 바꾸거나(`conn.baseURL`→`undefined`)
  //  조건을 영영 거짓으로 만들어도(`>0`→`>99`) 스위트가 초록이었다. 술어를 더 얹는 대신
  //  **돌려서 잴 수 있는 자리로 옮겼다** — 형제 `adapterInputFor` 와 같은 수다.
  // ★`input`·`conn` 을 **통째로** 넘긴다. `conn.baseURL` 만 떼어 넘기면 «어느 연결인가» 판정이
  //  다시 이 호출부로 올라와 사각이 된다(H1 이 정확히 그 자리였다).
  const agent = createOpenAiAgent({
    name: "tiguclaw-spike",
    instructions,
    model,
    modelArg,
    mcpServers,
    input,
    conn,
    reasoningEffort,
    externalTools: nativeExternalTools,
    externalToolNames: [...externalToolNames],
  });

  // 2c 세션 연속성 — thread 단위 단일 소스(loadThreadHistory) 로 prior turn 들을 로드해
  // @openai/agents 입력 메시지 배열로 주입(node_modules run.d.ts L204: run(agent,
  // input: string | AgentInputItem[])). ChatCompletions 경로(로컬 ollama/google)는
  // Responses 전용 previousResponseId/session 미지원 → 명시적 히스토리 주입이 정답.
  //  - 데이터 소스는 codex/claude 와 동일(cross-adapter 연속성): 폴백으로 끼어든 다른
  //    어댑터 turn 도 같은 thread 타임라인에서 함께 회수된다.
  //  - 한도(turn/char)는 loadThreadHistory 내부 디폴트에 위임 — openai 전용 매직넘버 0.
  //  - wrap shape: user→input_text, assistant→output_text(+status:"completed")
  //    (protocol.d.ts UserMessageItem/AssistantMessageItem 실측).
  // ★**압축한다 — codex 와 같은 판정으로** (2026-09-15 정태님 지적).
  //
  //  종전엔 `loadThreadHistory` 기본값(40턴/200,000자)으로 **요약 없이 오래된 턴을 버렸다.**
  //  이벤트도 화면 표시도 0이라 사용자는 잃는 줄도 몰랐다 — 「모든 기능 LLM 무관」·「정리는
  //  삭제가 아니다」를 동시에 어기던 자리다. 2026-06-16 결정이 *"openai=SDK"* 를 전제로
  //  일부러 뺐는데, 이 어댑터는 서버측 상태를 안 쓰고(`previousResponseId` 사용처 0) 히스토리를
  //  **우리가 주입**한다 — 그 전제가 거짓이었다.
  //  ★판정은 **어댑터 무관 드라이버** 한 곳이고 여기선 요약 호출만 준다. 요약기는 이 턴과
  //   **같은 모델**을 탄다(codex 가 그걸 안 해서 매 턴 400 으로 죽은 게 같은 날 사고였다).
  // 이력 상한 — 요약 기준과 창 안전망이 **같은 값**(codex 와 같은 판정, `historyCapChars`). 이 어댑터는 요청 글자를 따로 재지
  //  않아 대화 실측 비율 대신 보수값으로 잡힌다(Codex 턴이 섞인 대화면 그 실측을 쓴다).
  let toolChars = 0;
  if (policy.ceiling !== undefined) {
    // MCP definitions are estimates; SDK conversion and additional steps are checked at fetch.
    const lists = await Promise.all(mcpServers.map(server => server.listTools().catch(() => [])));
    //  도구마다 변환이 덧붙이는 틀(`type`·`strict` 등)도 센다.
    toolChars = JSON.stringify(lists.flat()).length + lists.flat().length * TOOL_WIRE_FRAME_CHARS;
  }
  let capFor: () => number;
  try {
    capFor = policy.withFixed(instructions.length + promptWithMemory.length, toolChars);
  } catch (error) {
    await Promise.allSettled(mcpServers.map(server => server.close()));
    throw error;
  }
  const capChars = capFor();
  const compacted = await compactThreadHistory({
    channel: idChannel,
    threadKey: input.threadKey,
    // ★쿨다운 키는 **이 어댑터의 기본값**으로 채운다 (2026-09-15, 구조 감사). 드라이버가
    //  `?? "codex-oauth"` 로 떨어뜨리던 것을 걷었다 — 이 어댑터의 다른 다섯 자리는 이미
    //  `?? "openai"` 로 채우는데 여기만 raw 로 넘기고 있었다. 레거시 호출처럼 `provider` 가
    //  빈 경로에선 openai 요약 실패가 **codex 쿨다운**을 등록한다.
    provider: input.provider ?? "openai",
    adapter: "openai",
    // 요약 기준 = 보낼 수 있는 이력 예산 — codex 와 같은 판정(historyTriggerChars).
    budget: policy.noteBudget({ ...policy.budget, instructionsChars: instructions.length, promptChars: promptWithMemory.length, capChars }),
    capFor,
    signal: input.abortSignal, // 앞선 요약을 기다리는 동안에도 이 턴의 취소를 듣는다.
    summarize: async (text, targetChars, batch) => {
      // ★**본 턴과 같은 조립 경로를 쓴다** (2026-09-15 2차 정정, 회사 아스트라 지적).
      //  첫 판은 `new Agent({...})` 로 직접 만들어 `modelSettings` 를 통째로 생략했다 —
      //  그러면 추론 강도도, 벤더 기본값 보존(`_openai-agent.ts` 머리말)도 다 잃는다.
      //  **같은 날 codex 에서 고친 바로 그 부류**를 여기 새로 심은 것이다.
      //  도구는 안 준다(요약기가 도구를 쓰면 안 된다) — 그것만 다르다.
      const summarizer = createOpenAiAgent({
        name: "history-summarizer",
        instructions: summarizeInstructions(targetChars),
        model,
        modelArg,
        mcpServers: [],
        input,
        conn,
        reasoningEffort,
        externalTools: [],
        externalToolNames: [],
      });
      // ★**취소와 시간 예산이 여기까지 온다** (같은 지적). `maxTurns` 는 실행 시간 제한이
      //  아니다 — 부모 턴을 끊어도 요약 호출은 계속 돌고 있었다.
      //  codex 요약기와 **같은 수단**을 쓴다(`createIdleTimer` — 작은 bounded 호출이라
      //  base 로 충분). 새 추상화를 만들지 않는다.
      // ★**스트리밍으로 받는다 — 유휴 타이머를 두드려야 하기 때문이다** (2026-09-15 2차 정정,
      //  실호출에서 잡혔다). 첫 판은 한 번에 `await run(...)` 하면서 `createIdleTimer` 를
      //  붙였는데, 그 타이머는 **진행 신호로 두드려야** 사는 것이라 두드릴 게 없으면
      //  «첫 응답 없음» 으로 **무조건 abort** 한다. 실제로 38K자 요약이 `Request was
      //  aborted.` 로 죽었다 — 내가 붙인 시간 예산이 요약을 죽이고 있었다.
      //  본 턴도 codex 요약기도 **스트림을 받아 두드린다**. 같은 모양으로 맞춘다.
      const sumAc = new AbortController();
      const sumIdle = createIdleTimer(sumAc);
      const linked = linkAbort(sumAc.signal, input.abortSignal, batch); // + 같은 묶음 조각의 실패(summarizeInChunks)
      const finishUsage = beginSummaryUsage(input.threadKey, input.provider ?? "openai", model);
      try {
        const streamed = await run(
          summarizer,
          `다음 대화 조각을 위 지침대로 요약하세요:\n\n${text}`,
          { maxTurns: 1, stream: true, signal: linked.signal },
        );
        // ★**텍스트를 스트림에서 직접 모은다** (2026-09-15 3차 정정, 실호출에서 잡혔다).
        //  `finalOutput` 만 읽었더니 SDK 가 `Accessed finalOutput before agent run is
        //  completed.` 를 찍고 **빈 문자열**을 줬다 — 3패스 중 하나가 «요약 0자» 로 죽어
        //  그 구간이 요약 없이 잘렸다. 본 턴 루프가 쓰는 것과 **같은 소스**
        //  (`raw_model_stream_event → output_text_delta`)를 쓴다.
        //  `finalOutput` 은 보조로만 — 델타가 비었을 때만 본다.
        let acc = "";
        let deltas = 0;
        const evKinds = new Map<string, number>();
        const sumStartedAt = Date.now();
        for await (const ev of streamed) {
          sumIdle.beat(); // 진행 = 살아 있다.
          if (ev.type !== "raw_model_stream_event") continue;
          const data = (ev as { data?: unknown }).data as
            | { type?: unknown; delta?: unknown }
            | undefined;
          const kind = String(data?.type ?? "?");
          evKinds.set(kind, (evKinds.get(kind) ?? 0) + 1);
          if (data?.type === "output_text_delta" && typeof data.delta === "string") {
            acc += data.delta;
            deltas += 1;
          }
        }
        await streamed.completed;
        // ★중단된 요약은 성공이 아니다 — 성공 계측·텍스트 반환보다 먼저 본다(본 턴과 같은 이유). 종전엔 모은 조각을 성공 요약으로
        //  돌려줘, 잘린 요약이 저장되고 워터마크가 넘어갈 수 있었다(오래된 턴 유실).
        if (linked.signal.aborted || streamed.cancelled) {
          throw linked.signal.aborted
            ? (linked.signal.reason ?? new Error("openai: the summary was aborted"))
            : new Error("openai: the summary run ended as cancelled without an abort signal");
        }
        finishUsage(true, extractUsage(streamed));
        if (acc.trim() !== "") return acc;
        // ★**빈 결과는 «왜» 를 남긴다** (2026-09-15). 실측: 실제 압축 6패스 중 2회가
        //  «요약 0자» 로 죽었는데, 로그엔 그 문구뿐이라 원인을 좁힐 재료가 **0**이었다.
        //  계측판으로는 8/8 성공해 재현이 안 된다 — 저빈도라 **다음에 났을 때 잡히게** 한다.
        //  ★가설 둘은 이미 탈락시켰다: 추출 모양이 틀린 것(델타가 정상 도착) · 입력이 커서
        //   (같은 39K로 8회 성공). 남은 건 이 수치들이 갈라준다
        //   ([[feedback_logs_must_stand_alone]] — 판정 수치를 실어라).
        console.warn(
          `[openai 6b] 요약이 빈 결과 — 입력 ${text.length}자 목표 ${targetChars}자 ` +
            `델타 ${deltas}개 경과 ${Date.now() - sumStartedAt}ms ` +
            `이벤트=${JSON.stringify(Object.fromEntries(evKinds))} ` +
            `thread=${input.threadKey} model=${model}`,
        );
        return typeof streamed.finalOutput === "string" ? streamed.finalOutput : "";
      } finally {
        finishUsage(false);
        sumIdle.done();
      }
    },
  }).catch(async (e: unknown) => {
    // ★앞선 요약을 기다리다 이 턴이 취소되면(2026-09-29) 여기서 던진다 — 위에서 이미 연 MCP 브리지는 `runOnce` 의 finally 에
    //  닿지 않으니 **여기서 닫는다**(종전엔 이 호출이 예외를 삼켜 필요 없었다 · 재검토 P1).
    for (const server of mcpServers) {
      try {
        await server.close();
      } catch {
        /* noop */
      }
    }
    throw e;
  });
  // ★요약 중에 턴이 취소됐으면 본 요청에 들어가지 않는다 (적대 검토 P3-2) — 드라이버는 취소를 «실패 아님» 으로 조용히 빠지고
  //  여기로 돌아온다. 그대로 가면 MCP·SDK 준비를 다 하고 끊긴 신호로 첫 요청까지 시도한다.
  if (input.abortSignal?.aborted === true) {
    for (const server of mcpServers) {
      try {
        await server.close();
      } catch {
        /* noop */
      }
    }
    throw input.abortSignal.reason ?? new Error("openai: the turn was aborted");
  }
  // ★요약본은 **맨 앞 한 덩어리**로 — codex 의 `buildCodexInputArray` 와 같은 자리·같은 역할.
  //  없으면(첫 턴·압축 전) 아무것도 안 얹는다.
  const summaryItems = (summary: string): AgentInputItem[] =>
    summary.trim() === ""
      ? []
      : [
          {
            role: "user",
            content: [
              {
                type: "input_text",
                text: `## 이전 대화 요약\n\n${summary.trim()}`,
              },
            ],
          },
        ];
  const firstRoom = policy.historyRoom(JSON.stringify([instructions, promptWithMemory]).length, toolChars);
  const priorItems = (historyRoom: number | undefined): AgentInputItem[] => {
    const { turns, summary } = historyForRequest(compacted, {
      threadKey: input.threadKey,
      fixedChars: instructions.length + promptWithMemory.length,
      capChars,
      bounded: policy.budget.bounded,
      historyRoom,
      waiter: input.userWaiting,
    });
    return [...summaryItems(summary), ...openAiHistoryItems(turns)];
  };
  let firstPrior: AgentInputItem[];
  try {
    firstPrior = priorItems(firstRoom);
  } catch (error) {
    await Promise.allSettled(mcpServers.map(server => server.close()));
    throw error;
  }
  // 턴 도중 넘치면 이력을 줄인다(codex 와 같은 함수). SDK 는 호출마다 처음 입력을 다시 주므로 줄인 이력을 들고 있다가 갈아 끼운다.
  const shrinkHistory = historyShrinker(input.threadKey, firstRoom, priorItems);
  let prior = firstPrior;
  const fitHistory = (data: ModelInputData): void => {
    if (policy.ceiling === undefined) return;
    const { ceiling } = policy;
    if (prior !== firstPrior) data.input.splice(0, firstPrior.length, ...prior);
    const over = JSON.stringify(data).length + toolChars + REQUEST_WIRE_FRAME_CHARS - ceiling;
    const shrunk = over > 0 ? shrinkHistory(prior, over) : undefined;
    if (shrunk === undefined) return;
    data.input.splice(0, prior.length, ...shrunk);
    prior = shrunk;
  };
  // 멀티모달 — 모델이 vision 가능하면 현재 turn 이미지 첨부를 input_image 로 함께 주입(SDK 가
  // Responses/ChatCompletions 로 자동 번역). 비전 없는 모델은 [] → 텍스트 경로 블록만(회귀 0).
  const imageItems =
    input.attachments !== undefined && modelSupportsVision(model)
      ? await buildImageContentItems(input.attachments)
      : [];
  const currentTurn: AgentInputItem = {
    role: "user",
    content: [{ type: "input_text", text: promptWithMemory }, ...imageItems],
  };
  // 첫 turn(히스토리 0) 이면 단일 user item — string 입력과 동치(회귀 0).
  const runInput: AgentInputItem[] = [...firstPrior, currentTurn];

  // llm.activity — per-tool (kind="tool"), claude/codex 와 동형. SDK 스트림의
  // `run_item_stream_event`(name="tool_called")가 도구 경계를 노출하므로(이전 spike
  // 헤더의 "run() 이 도구 경계 노출 안 함" 은 비스트림 가정의 잔재 — stream 오버로드는
  // 노출한다) 도구 호출당 1 activity 를 아래 run 루프에서 발행한다. 도구 0개 turn 은
  // 0 발행(claude/codex 와 동일 — 옛 coarse "turn" floor 폐기). seq = 어댑터 로컬
  // 단조(0,1,2…, run() 호출 내 누적, nonce 아님). detail 은 codex 와 *동일 빌더*
  // (buildActivityDetailFromJson — 양쪽 다 arguments=JSON 문자열 → parity DRY 강제).
  const bus = getEventBus();
  let activitySeq = 0;

  // 도구 실행시간(#3) — callId → {그 도구의 activity seq, 시작 벽시계, 라벨}. tool_called
  // 에서 기록, tool_output(function_call_result) 도착 시 phase:"end"+durationMs 로 발행.
  const toolTiming = new Map<
    string,
    { seq: number; t0: number; label: string; stopSlow?: () => void }
  >();

  // 이 턴의 도구 호출·결과 — Codex 와 **같은 저장 모양**(`collectTurnItems`: 짝 맞추기·비밀값 가림)으로 남겨
  //  `turn_items` 에 묶는다(2026-09-30). 종전엔 OpenAI 만 안 남겨, 이력이 요약되면 도구 결과를 되찾을 길이 없었다
  //  (`read_past_tool_result` 가 언제나 빈 결과). 결과는 Codex 와 같은 진입 상한을 적용한 모양으로 둔다.
  const turnToolItems: ResponseInputItem[] = [];
  /** 이 턴의 응답 메시지·도구 호출 순서 — 마지막 응답에 보일 글이 없을 때 최종 답을 다시 고르는 재료(B1, `pickVisibleAnswer`). */
  const answerSteps: AnswerStep[] = [];

  // externalTools 스트리밍(llm.tool_call_delta, §2.4) — SDK 는 `tool_called` 를 도구콜이
  // *완전히 조립된 뒤* 1회만 노출한다(codex 의 문자 단위 진짜 델타와 달리 이 어댑터는 "단일
  // 청크 = 전체 call", 스파이크 §2.4 명시 비대칭 — 추가 열화 아님, additive 이벤트). index 는
  // 이 run() 호출 안에서 externalTools 매치 도구가 등장한 순서(0,1,2…), seq 는 여타 이벤트와
  // 동일 패턴의 독립 단조 카운터.
  let externalToolDeltaIndex = 0;
  let toolCallDeltaSeq = 0;

  // 유휴 타임아웃 (G1 — 비스트림→스트림 전환). 현재 비스트림 run() 은 heartbeat 원천이
  // 0 이라 유휴 감지 불가 = 층1 parity 깨짐. SDK 동일 `run` 의 stream 오버로드로 전환
  // (재구현 0). 각 스트림 이벤트 = heartbeat → idle 타이머 reset. abort 시 signal 전파.
  // finalOutput·context.usage 출력 계약은 StreamedRunResult 에도 동일 형상으로 존재 →
  // 회귀 0 (아래 text/usage 추출 무변경).
  // 전 턴(메인·서브에이전트·매니저) 1층 idle/first 면제 — 진행 중 작업(긴 도구 실행 등
  // 무이벤트 구간)을 임의 시간으로 컷하지 않는다(사용자 A안, 2026-06-24). hung 회복은
  // 매니저 2층 WORKER_TIMEOUT_MS + /restart·cancel·외부 turn signal 이 담당. idleConfigExempt.
  const idleAc = new AbortController();
  const idleTimer = createIdleTimer(
    idleAc,
    idleConfigExempt(input.workerDepth, IDLE_TIMEOUT_CONFIG),
  );
  // 2층 합성 (TT-I2) — 1층 idle AC 와 핸들러 turn signal 을 OR 결합. effectiveAc.signal
  // 을 run() 에 주입하면 @openai/agents 가 전체 run 루프(LLM 호출 + listTools/callTool)에
  // 적용한다 (SharedRunOptions.signal). input.abortSignal 미지정이면 idleAc 만 → 현행(TT-I7).
  const effectiveAc = linkAbort(idleAc.signal, input.abortSignal);

  // llm.delta — 토큰 스트리밍 fan-out(보조 점증 렌더). depth-0 가드: 메인 답변만 발행
  // (서브에이전트/매니저 depth>0 turn 은 out 도 안 내므로 화면 버블 대상 아님 = no-op).
  // SDK 가 OpenAI Responses·Chat Completions(openai/google/ollama)를 동일 RunStreamEvent
  // 로 정규화 → 단일 fan-out 지점 1개로 풀의 3 provider 전부 커버(어댑터 내 provider 분기 0).
  const deltaStream = createDeltaStream({
    enabled: depth === 0 && (input.workerDepth ?? 0) === 0,
    channel: input.channel,
    threadKey: input.threadKey,
    adapter: "openai",
    ...(input.reportOmittable === true ? { audience: "internal" as const } : {}),
    model,
  });

  // 대시보드 인터리브(2026-07-13) — 도구 경계(및 턴 종료) 직전까지 deltaStream 이
  // 누적한 텍스트를 kind:"text" activity 로 발행. seq 는 도구와 *같은* activitySeq
  // 카운터에서 뽑는다(closeSegment 자체의 delta seq 는 안 씀) — seq 정렬 순서 = 실제
  // 발행(텍스트↔도구 인터리브) 순서. best-effort — 실패해도 turn 진행(원칙 3).
  const closeTextSegment = (): void => {
    const text = deltaStream.closeSegment();
    if (text === undefined) return; // 빈 세그먼트 — no-op.
    const segSeq = activitySeq++;
    try {
      bus.publish({
        type: "llm.activity",
        ts: Date.now(),
        payload: {
          channel: input.channel,
          threadKey: input.threadKey,
          adapter: "openai",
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
  };

  // P1b mid-turn steering (ADR `2026-07-16-midturn-steering.md` §openai, Phase P1b).
  // codex(수동 루프 inputArray.push)·claude(streaming-input)와 *동일 계약* = "대기 steering
  // 은 다음 model-call 경계에서 대화에 append". openai 는 run() 을 유지한 채 RunConfig
  // `callModelInputFilter`(각 agentic turn 모델호출 직전 실행, stream/non-stream 동일 —
  // node_modules `@openai/agents-core/dist/runner/conversation.d.ts:17` CallModelInputFilter
  // 시그니처 / `run.js:1024` applyCallModelInputFilter 를 #prepareModelCall = per-turn 에서
  // 호출)에서 대기 steering 을 `modelData.input` 에 append 한다 → run() 의 도구·usage·스트림·
  // 에러·폴백 비트 전부 SDK 보존(동작 보존 하드게이트 자동 충족, manual-loop 재작성 0).
  //
  // ★SP-2 교정(accumulator): `modelData.input` 은 매 turn `getTurnInput` 가 새로 만드는
  // clone(run.js items.js:232 `[...toAgentInputList, ...outputItems]`) → 필터가 push 한
  // 아이템은 그 turn 에만 있고 다음 turn 엔 사라지는 **ephemeral**(codex 의 inputArray.push
  // 영속과 대비). 따라서 drain-once(§openai 스니펫)면 turn N 에 도착한 steer 가 turn N+1
  // 에서 소실(SP-2 3턴 프로브 재현). codex parity(inputArray 영속)를 위해 **adapter-local
  // accumulator 를 유지 — 매 filter 호출마다 새 drain 분을 축적하고 전량을 재-append** 한다.
  //  - accumulate 단위 = *조립된* AgentInputItem (초기 유저 턴과 바이트 동형: buildSteering
  //    Item = input_text + modelSupportsVision 시 input_image, 스캐폴딩 prefix 0 = 순수
  //    사용자 발화. codex buildSteeringInputItem 과 동형). 한 번 조립 후 재사용(파일 재-read 0).
  //  - runOpenAi 스코프(runOnce 밖) → 도구 미지원 no-tools 재시도(2번째 runOnce)에서도
  //    이미 drain 된 steer 가 accumulator 에 남아 유지(재시도 중 손실 0).
  const accumulatedSteering: AgentInputItem[] = [];
  /** 이 턴이 받은 추가 지시의 저장용 항목 — 도구 없이 다시 물어도 사용자의 말이라 남는다(`turnToolItems` 만 비운다). */
  const turnSteering: { item: ResponseInputItem; outputs: number }[] = [];
  const steeringChannel = input.steering;
  const buildSteeringItem = async (s: SteeringInput): Promise<AgentInputItem> => {
    // 초기 유저 턴(currentTurn)과 동형 — 순수 사용자 발화(text + vision 모델이면 image).
    // 비전 미지원 모델은 이미지 생략(현재 turn 게이트와 동일 = 그 turn 에러 회피, 텍스트만).
    const imgs = modelSupportsVision(model)
      ? await buildImageContentItems(s.attachments)
      : [];
    return {
      role: "user",
      content: [{ type: "input_text", text: s.text }, ...imgs],
    };
  };

  // ★필터는 **이름 있는 값**이다 — `run()` 설정 리터럴 안에 익명으로 두면 실행 검사가
  //  SDK 런을 띄워야 닿는다(적대 검토 F1). 조립은 `createTurnInputFilter` 가 하고,
  //  회귀는 그걸 가짜 `modelData` 로 직접 부른다.
  // ★꺼낸 끼워넣기를 기록한다 — 턴이 실패로 끝나면 채널에 되돌린다(아래 `run` 실패 처리). `drain()` 은 꺼내는
  //  순간 채널에서 지우므로, 안 되돌리면 실패한 요청 안에만 있다가 사라진다(2026-10-09 전체 적대 검토 P3, codex 와 같은 규칙).
  const steeringLedger = createSteeringLedger(steeringChannel, input.replay);
  const turnInputFilter = createTurnInputFilter({
    steering: steeringChannel === undefined ? undefined : { drain: () => steeringLedger.drain() },
    buildSteeringItem,
    accumulatedSteering,
    // 저장은 세 어댑터가 같은 항목으로 — 첨부는 글만 남으므로 파일을 다시 읽지 않는다.
    onSteering: async (s, outputs) => { turnSteering.push({ item: await buildSteeringInputItem({ ...s, attachments: undefined }), outputs }); },
    mediaWindow: toolMediaWindow,
    threadKey: input.threadKey,
    fitHistory,
  });

  // bridge close (in-memory transport 정리) — codex finally 패턴 답습. run() 동안
  // mcpServers 가 listTools/callTool 을 lazy connect 하므로, 응답 후 일괄 close.
  // 실패해도 응답 흐름 영향 0(개별 try/catch).
  // 마지막 시도의 분해 — 반환이 `timing` 으로 싣는다(도구 미지원 재시도면 그 앞 시도는 «턴 준비» 에 들어간다).
  let lastTimeline: ReturnType<typeof createRequestTimeline> | undefined;
  // 마지막 시도의 실행 — 실패·취소로 끝나도 그때까지 완료된 요청의 사용량은 SDK 상태에 남는다(아래 바깥 catch 가 읽는다).
  let lastRun: unknown;
  const runOnce = async (agentToRun: Agent = agent, closeServers = true) => {
    // 요청별 벽시계 분해(`_request-timing.ts`, 세 어댑터 공용) — 응답 시작·첫 진전·끝·도구 결과 시각만 넘긴다.
    const requestTimeline = createRequestTimeline(turnStartAt);
    requestTimeline.setupDone(Date.now());
    lastTimeline = requestTimeline;
    /** 보낸 순서대로의 점유율 표 — 스트림을 늦게 읽어 다음 요청이 먼저 떠나도 제 요청의 표로 끝낸다. */
    const sentGauges: number[] = [];
    try {
      const streamed = await run(agentToRun, runInput, {
        // 스트림·취소·모델 호출 상한 — 조립은 `openAiTurnRunOptions` 한 곳(회귀가 실제 SDK 에 그대로 넣어 돌린다).
        ...openAiTurnRunOptions(effectiveAc.signal),
        // ★이 필터는 **항상** 건다 (2026-09-15). 종전엔 steering 이 없으면 훅 자체를 안
        // 걸었는데(`steeringChannel === undefined` → 빈 spread), 이제 도구가 돌려준 이미지도
        // 이 자리로 들어온다 — 그리고 **어떤 턴이든 도구가 이미지를 줄 수 있다.**
        // 둘 다 없으면 아래 본문은 push 를 한 번도 안 해 `modelData` 가 그대로 나간다
        // (동작 동일 — 훅 호출 비용만 든다).
        // ★filter 가 받는 `modelData` 는 매 호출 clone(run.js items.js:232)이라 push 한 것이
        // 다음 호출엔 없다. 그래서 steering 도 미디어도 **어댑터 로컬 누적기**를 두고 매번
        // 전량을 재-append 한다(codex 의 inputArray 영속과 같은 결과).
        callModelInputFilter: async (args) => {
          const filtered = await turnInputFilter(args);
          sentGauges.push(gauge.begin()); // 발송 직전 — 필터 안의 기다림보다 뒤
          return filtered;
        },
      });
      lastRun = streamed;
      // 스트림 이벤트 소비 — heartbeat + llm.delta fan-out. raw text delta 면 증분 push,
      // 그 외 이벤트는 도착 사실만 heartbeat(활동 세분화는 별건). SDK 가 provider 무관
      // 정규화한 `raw_model_stream_event → output_text_delta` 가 증분 텍스트 소스.
      for await (const ev of streamed) {
        idleTimer.beat();
        // 이 턴의 도구 기록 — 이벤트 → 저장 항목 변환은 순수 함수 하나(`openAiTurnToolItem`)가 한다.
        const toolRec = openAiTurnToolItem(ev);
        if (toolRec !== undefined) turnToolItems.push(toolRec);
        const step = openAiAnswerStep(ev);
        if (step !== undefined) answerSteps.push(step);
        // 안전 narrowing — SDK union 형상이 바뀌어도 turn 안 깨지게 방어적 접근.
        if (ev.type === "raw_model_stream_event") {
          const data = (ev as { data?: unknown }).data as
            | { type?: unknown; delta?: unknown; response?: { usage?: { inputTokens?: unknown }; providerData?: { model?: unknown } } }
            | undefined;
          requestTimeline.mark(openAiStreamMark(data), Date.now());
          if (data?.type === "response_done") {
            // 모델은 Responses API 만 준다(응답 원본의 나머지 필드) — Chat Completions 는 SDK 가 싣지 않아 «요청한 모델» 로 남는다.
            const n = data.response?.usage?.inputTokens;
            const m = data.response?.providerData?.model;
            gauge.finish({ inputTokens: typeof n === "number" ? n : undefined, model: typeof m === "string" ? m : undefined }, sentGauges.shift());
          }
          if (
            data?.type === "output_text_delta" &&
            typeof data.delta === "string"
          ) {
            deltaStream.push(data.delta); // coalesce → publish (순수 텍스트 증분).
            streamedText += data.delta;
          }
        } else if (
          ev.type === "run_item_stream_event" &&
          (ev as { name?: unknown }).name === "tool_called"
        ) {
          // per-tool activity — 모델이 도구를 호출하려는 순간(codex "의도 시점"과
          // 동일 의미: 실행 성공/실패 무관). rawItem.arguments(JSON 문자열) → codex
          // 와 *동일* 빌더로 중립 detail(축3 사이드바). MCP 브리지 도구도 SDK 가
          // function_call 로 노출 → 동일 경로. 방어적 narrowing(union 변동에도 불괴).
          const raw = (ev as { item?: { rawItem?: unknown } }).item?.rawItem as
            | { type?: unknown; name?: unknown; arguments?: unknown; callId?: unknown; call_id?: unknown }
            | undefined;
          if (raw?.type === "function_call" && typeof raw.name === "string") {
            calledTools.add(raw.name);
            // 이 도구 앞까지 누적된 연속 텍스트가 있으면 kind:"text" 로 먼저 닫는다
            // (인터리브 순서 보존 — 텍스트 세그먼트가 이 도구보다 낮은 seq 를 받게).
            closeTextSegment();
            const seq = activitySeq++;
            // 실행시간(#3) — callId 로 시작 기록 → tool_output 에서 durationMs.
            const callId =
              typeof raw.callId === "string"
                ? raw.callId
                : typeof raw.call_id === "string"
                  ? raw.call_id
                  : undefined;
            if (callId !== undefined) {
              toolTiming.set(callId, {
                seq,
                t0: Date.now(),
                label: raw.name || "tool",
                // 도구 지연 감시(2026-07-28, D) — codex 에만 있던 신호를 openai 에도.
                // 판정은 공통 엔진(tool-watchdog), 여기선 시작/종료만 건다.
                stopSlow: watchToolStart({
                  channel: input.channel,
                  threadKey: input.threadKey,
                  tool: raw.name || "tool",
                }),
              });
            }
            bus.publish({
              type: "llm.activity",
              ts: Date.now(),
              payload: {
                channel: input.channel,
                threadKey: input.threadKey,
                adapter: "openai",
                model,
                seq,
                kind: "tool",
                label: raw.name || "tool",
                detail:
                  typeof raw.arguments === "string"
                    ? buildActivityDetailFromJson(raw.arguments)
                    : undefined,
                ...(() => {
                  const diff =
                    typeof raw.arguments === "string"
                      ? buildActivityDiffFromJson(raw.name || "tool", raw.arguments, input.cwd)
                      : undefined;
                  return diff !== undefined ? { diff } : {};
                })(),
                // 읽은 파일(Read) — ★기준은 file-ops 가 실제로 경로를 푼 `discoveryCwd`(= input.cwd ?? home)다.
                ...(() => {
                  const file =
                    typeof raw.arguments === "string"
                      ? buildActivityFileFromJson(raw.name || "tool", raw.arguments, discoveryCwd)
                      : undefined;
                  return file !== undefined ? { file } : {};
                })(),
                ...(() => {
                  const shown =
                    typeof raw.arguments === "string"
                      ? buildActivityInputFromJson(raw.name || "tool", raw.arguments)
                      : undefined;
                  return shown !== undefined ? { input: shown } : {};
                })(),
              } satisfies RegionAActivityPayload,
            });
            // externalTools 스트리밍(§2.4) — 매치되는 이름만, 단일 청크(전체 call)로 발행.
            if (externalToolNames.has(raw.name)) {
              try {
                bus.publish({
                  type: "llm.tool_call_delta",
                  ts: Date.now(),
                  payload: {
                    channel: input.channel,
                    threadKey: input.threadKey,
                    adapter: "openai",
                    seq: toolCallDeltaSeq++,
                    index: externalToolDeltaIndex++,
                    id: callId,
                    name: raw.name,
                    ...(typeof raw.arguments === "string"
                      ? { argumentsDelta: raw.arguments }
                      : {}),
                  } satisfies RegionAToolCallDeltaPayload,
                });
              } catch {
                /* best-effort — 스트리밍 관측 실패가 turn 을 무르지 않는다(원칙 3). */
              }
            }
          }
        } else if (
          ev.type === "run_item_stream_event" &&
          (ev as { name?: unknown }).name === "tool_output"
        ) {
          requestTimeline.toolResult(Date.now());
          // 실행시간(#3) — 도구 완료(function_call_result). 같은 callId 의 시작 기록을 찾아
          // phase:"end"+durationMs 발행(같은 seq → 대시보드가 시작 스텝에 주석). best-effort.
          const raw = (ev as { item?: { rawItem?: unknown } }).item?.rawItem as
            | { callId?: unknown; call_id?: unknown; output?: unknown }
            | undefined;
          const callId =
            typeof raw?.callId === "string"
              ? raw.callId
              : typeof raw?.call_id === "string"
                ? raw.call_id
                : undefined;
          const timing = callId !== undefined ? toolTiming.get(callId) : undefined;
          if (callId !== undefined && timing !== undefined) {
            toolTiming.delete(callId);
            timing.stopSlow?.(); // 결과 도착 = 감시 종료(타이머 누수 0).
            // 결과 텍스트 추출(방어적) — string / {text} 노드 / **text 노드 배열**.
            // ★배열 처리 누락 (2026-07-29): MCP CallToolResult 는 content 가 배열이라
            //  `{text}` 만 보던 종전 코드는 String(undefined ?? "") = "" 를 만들어 openai
            //  에서만 출력이 안 붙었다(codex 는 배열 join, claude 는 블록 배열 join — 이쪽만
            //  빠진 parity 구멍). MCP 도구까지 출력을 붙이기로 한 이상 여기서 닫아야 한다.
            // customData is only installed on the own bridge. item.output retains the original
            // MCP result; rawItem.output is SDK-normalized model input and is left untouched.
            const item = (ev as { item?: { customData?: { tiguclawRead?: unknown }; output?: unknown } }).item;
            const read = timing.label === "Read" ? validateReadObservation(item?.customData?.tiguclawRead) : undefined;
            const outText = openAiToolOutputText(read ? item?.output : raw?.output);
            // isError 전달 (parity) — claude/codex 는 넘기는데 여기만 빠져 오류 틴트가 없었다.
            const outIsError =
              raw && typeof raw === "object"
                ? (raw as { isError?: unknown }).isError === true
                : false;
            const outPreview = buildActivityOutput(timing.label, outText, outIsError, read, read !== undefined);
            bus.publish({
              type: "llm.activity",
              ts: Date.now(),
              payload: {
                channel: input.channel,
                threadKey: input.threadKey,
                adapter: "openai",
                model,
                seq: timing.seq,
                kind: "tool",
                label: timing.label,
                phase: "end",
                durationMs: Date.now() - timing.t0,
                ...(outPreview !== undefined ? { output: outPreview } : {}),
              } satisfies RegionAActivityPayload,
            });
          }
        }
      }
      // 정리 보장 — 스트림 완료까지 대기 후 finalOutput/usage 가 확정됨.
      await streamed.completed;
      // ★**중단됐으면 성공으로 돌려주지 않는다** (2026-10-18 동등성 감사 P1). SDK 는 abort 에 던지지 않고 run 루프를 끝낸다
      //  (`cancelled=true`, 가짜 Model 로 텍스트 중·도구 중 실측) — 종전엔 여기서 그대로 반환해 시한·`/stop`·매니저 시한이
      //  빈 답의 «성공» 이 됐다. 사유를 보존해 던지고(아래 catch 가 유휴·턴 시한을 그 에러로 승격), SDK 가 취소로 끝냈는데
      //  신호가 멀쩡한 불일치도 실패로 본다. ★외부 도구 캡처는 abort 가 아니라 `stopAtToolNames` 정상 종료라 여기 안 걸린다 —
      //  Claude 처럼 «수집했으면 예외» 를 두지 않는다(수집 직후 사용자 취소를 성공으로 덮는다, 아스트라 회신 §1).
      if (effectiveAc.signal.aborted || streamed.cancelled) {
        throw effectiveAc.signal.aborted
          ? (effectiveAc.signal.reason ?? new Error("openai: the turn was aborted"))
          : new Error("openai: the run ended as cancelled without an abort signal");
      }
      // ★턴 끝 한 줄 (2026-10-02) — 이 어댑터엔 턴 끝 로그가 없어 «도구 밖 시간» 을 볼 자리가 없었다.
      //  정의는 codex `[codex-turn-end]`·claude `LOOP-EXIT` 의 시간 칸과 같다(`_request-timing.ts`).
      console.log(`[openai-turn-end] ${input.threadKey} model=${input.model ?? "?"} ${requestTimeline.format()}`);
      return streamed;
    } catch (e) {
      // ★실패·취소로 끝난 시도도 분해를 남긴다 (2026-10-03) — 끝나지 않은 요청이 있으면 어디서 멈췄는지까지.
      try {
        console.log(`[openai-turn-fail] ${input.threadKey} model=${input.model ?? "?"} ${requestTimeline.format()}`);
      } catch {
        /* 관측 실패가 실패 처리를 막지 않는다 */
      }
      // abort 가 1층(유휴)·2층(턴) 타임아웃이면 해당 에러로 승격 (facade 일관 신호,
      // 둘 다 비매칭 — I-3/TT-I3). reason 은 linkAbort 가 effectiveAc 로 보존.
      const reason = effectiveAc.signal.reason;
      if (
        effectiveAc.signal.aborted &&
        (reason instanceof IdleTimeoutError ||
          reason instanceof TurnTimeoutError)
      ) {
        throw reason;
      }
      throw e;
    } finally {
      idleTimer.done(); // 누수 0 (I-6).
      // 도구 지연 감시 잔여 해제 — 결과 없이 턴이 끝나면(중단·에러) 타이머가 남아 끝난
      // 도구에 대해 뒤늦게 경고를 찍는다(오탐). claude 어댑터와 동형.
      for (const t of toolTiming.values()) t.stopSlow?.();
      toolTiming.clear();
      // 델타 잔여 flush(꼬리 유실 0) + coalesce 타이머 정리. best-effort — 실패해도
      // out 전체본이 권위 교체(자가치유). 성공·throw·abort 모든 경로에서 1회.
      deltaStream.flush();
      // 트레일링 텍스트 세그먼트 닫기(2026-07-13 인터리브) — 마지막 도구 이후(또는 도구가
      // 전혀 없었던) 턴 종료 시점까지 누적된 텍스트를 kind:"text" 로 발행.
      closeTextSegment();
      if (closeServers) {
        for (const server of mcpServers) {
          try {
            await server.close();
          } catch {
            /* noop */
          }
        }
      }
    }
  };
  // 도구 미지원 모델 폴백 — run() 이 "does not support tools" 로 실패하면(ollama llava 등) 도구
  // 없는 Agent 로 1회 재시도(텍스트/vision 만). mcpServers 는 첫 runOnce finally 에서 이미 close
  // 됐으니 재시도는 closeServers=false. abort/도구 없던 turn(toolsNone)엔 재시도 안 함.
  let result: Awaited<ReturnType<typeof runOnce>>;
  try {
  try {
    result = await runOnce();
  } catch (e) {
    // ★★**부작용이 시작됐으면 no-tools 로 다시 돌리지 않는다** (2026-09-14, 외부 검토 P1).
    //  이 재시작도 «원 요청을 처음부터 다시» 다. 도구 미지원이 **실행 전에** 드러난 경우는
    //  종전대로 복구하고(그때는 guard 가 비어 있다), 이미 도구가 실행에 들어갔으면 멈춘다 —
    //  두 번째 시도가 성공하면 앞의 부분 실행 실패가 새 성공 응답에 가려진다.
    // ★★**읽기 전용 도구라도 «진행 뒤» 거부면 다시 묻지 않는다** (2026-12-11). guard 는 되돌릴 수 없는 도구만 세서,
    //  `Read` 가 성공한 뒤 후속 요청이 같은 400 을 받으면 원 질문을 도구 없이 다시 물어 **읽은 결과를 버린 답을 정상 성공**으로
    //  냈다(합성 서버 재현: 두 번째 요청 거부 → 세 번째 요청 도구 0개 → «WIRE » 성공). 도구 결과를 지시로 올려 다시 보내지도
    //  않는다 — 같은 맥락을 안전하게 이어 갈 길이 없으니 부분 실패로 끝내고, 바깥 폴백도 원 질문을 다시 돌리지 않게 막는다.
    const progressed = calledTools.size > 0 || streamedText !== "";
    if (
      isToolsUnsupported(e) &&
      !toolsNone &&
      mcpServers.length > 0 &&
      !effectiveAc.signal.aborted &&
      !progressed &&
      canReplay(input.replay)
    ) {
      console.warn(
        `openai: '${model}' 도구(function calling) 미지원 — 도구 없이 재시도(텍스트/vision). ` +
          `channel=${input.channel} thread=${input.threadKey}`,
      );
      // ★폴백도 **같은 조립**을 쓴다 (2026-09-12). 종전엔 여기만 `new Agent` 를 직접 불러
      //  `modelSettings` 를 **아예 안 줬다** — 즉 도구 미지원 모델로 폴백한 턴은 사용자가
      //  프로파일에 적은 **추론 강도도 «빠름» 도 잃었고**, 그 사실이 어디에도 안 보였다.
      //  두 자리가 글자 그대로 같아 그물도 개수로만 셀 수 있었다(`prompt-channel-split`).
      //  한 함수로 모으면 그 비대칭이 **구조적으로** 사라진다 — 빠뜨릴 자리가 없다.
      const noToolsAgent = createOpenAiAgent({
        name: "tiguclaw-spike",
        instructions,
        model,
        modelArg,
        mcpServers: [],
        input,
        conn,
        reasoningEffort,
        externalTools: [],
        externalToolNames: [],
      });
      // ★지난 시도의 도구 이미지를 끌고 가지 않는다 (적대 검토 F7). 이 재시도는 도구도
      //  히스토리도 없이 다시 묻는 것이라, 남아 있으면 **맥락 없는 사진**이 입력 끝에 붙는다.
      //  steering 누적기는 반대다 — 그건 사용자 발화라 재시도에도 살아야 한다(1197행 주석).
      toolMediaWindow.reset();
      turnToolItems.length = 0; // 도구 없이 다시 묻는다 — 지난 시도의 도구 기록은 이 턴의 것이 아니다.
      answerSteps.length = 0; // 같은 이유 — 지난 시도의 메시지·도구는 이번 답의 후보가 아니다.
      // 이 시도엔 `report_to_user`·`prompt_options` 가 없다 — 모델이 보고·질문을 낼 수 없으니 생략을 증명하지 않는다(notify-owner-report-contract §3-3).
      toolsDropped = true;
      result = await runOnce(noToolsAgent, false);
    } else {
      if (isToolsUnsupported(e) && !toolsNone && !effectiveAc.signal.aborted && progressed) {
        // 되돌릴 수 없는 도구가 이미 시작돼 막힌 턴이면 그 사유(«어느 도구가 시작됐나», `replayBlockedReason`)를 그대로 둔다 —
        //  퍼사드가 그것으로 표식한다. 여기서 막는 건 그 guard 가 아직 열려 있던 «진행» 뿐이다(GPT R1 F2).
        if (canReplay(input.replay)) {
          const reason = translate("srv.openai.toolsRejectedAfterProgress");
          if (input.replay !== undefined) input.replay.blockedReason = reason;
          markReplayBlocked(e, reason);
        }
        if (streamedText !== "") withPartialReport(e, streamedText);
        console.warn(
          `openai: '${model}' 진행 뒤 도구 거부 — 도구 없이 다시 묻지 않고 부분 실패로 끝냄 ` +
            `(부른 도구=${[...calledTools].slice(0, 8).join(",") || "-"} 보인 글=${streamedText.length}자 ` +
            `channel=${input.channel} thread=${input.threadKey})`,
        );
      }
      throw e;
    }
  }
  } catch (e) {
    // 실패로 끝났다 — 이 턴이 꺼낸 끼워넣기를 채널에 되돌린다(코어가 새 턴으로, 폴백 후보가 있으면 그 후보가 먼저 받는다).
    //  `/stop` 이면 턴 출구가 버린다(`reinjectUnlessStopped`) — 멈추라고 한 것은 되살리지 않는다.
    const n = steeringLedger.giveBack();
    if (n > 0) console.warn(`[steer] ${input.threadKey} 실패한 턴이 꺼낸 끼워넣기 ${n}건을 채널에 되돌림 — 다음 후보나 새 턴이 받는다`);
    // 이 시도에서 이미 완료된 요청의 보고 사용량(SDK 요청 원장) — 시도 자체는 퍼사드·장부에서 계속 «미확인» 이다.
    withReceivedUsage(e, input, extractUsage(lastRun)?.requestUsageEntries ?? []);
    throw e;
  }

  const usage = extractUsage(result);

  // ★**조용히 잘렸나** (2026-08-31). 여기가 *보낸 것*(instructions + user 프롬프트)과
  //  *처리된 것*(상대가 보고한 입력 토큰)을 **둘 다 아는 유일한 자리**다. 판정은 순수
  //  함수에 있고(`truncation.ts`) 여기선 재료만 넘긴다 — 그래야 그 판정을 데몬 없이 잰다.
  //  provider 이름을 묻지 않는다(LLM 무관). usage 미보고면 아무 말도 안 한다.
  const truncated = detectTruncation(
    Buffer.byteLength(instructions, "utf8") + Buffer.byteLength(promptWithMemory, "utf8"),
    usage?.inputTokens,
  );
  if (truncated !== null) {
    // 로그가 1차 진단면 — 판정 수치를 싣는다(원격 인스턴스는 이 줄이 유일한 창이다).
    console.warn(`[openai] ${truncationNote(truncated, input.model ?? "?")}`);
  }

  // externalTools 패스스루 얼리 리턴 (ADR 2026-07-25 §Decision-5, 스파이크 §2.1) — 이
  // 경우 `result.finalOutput` 은 우리 execute() 마커의 반환값(`stopAtToolNames` 가 승격한
  // 것)이라 사용자에게 보일 진짜 텍스트가 아니다 — 절대 text 로 흘리지 않는다. 게이트웨이도
  // externalToolCalls 값이 있으면 content:null 로 매핑하므로(types.ts §Output 주석) text=""
  // 는 무해(호출자가 애초에 안 읽음). sessionId/usage 는 일반 경로와 동일 값.
  if (externalToolCallsCollected.length > 0) {
    return {
      text: "",
      sessionId: `openai-${randomUUID()}`,
      model,
      reasoning: reasoningEffort ?? REASONING_NOT_SENT,
      replyToTrigger,
      usage,
      contextPolicy: policy.contextPolicy(),
      externalToolCalls: externalToolCallsCollected,
      ...(lastTimeline !== undefined ? { timing: lastTimeline.summary() } : {}),
    };
  }

  // ★undefined 누출 차단 (2026-07-28) — finalOutput 이 undefined 면 JSON.stringify 는
  //  문자열이 아니라 **undefined 값**을 돌려준다. 타입은 string 이라 컴파일러도 못 잡고,
  //  그 값이 facade·router·채널까지 그대로 흘러간다. 빈 문자열로 닫는다(다른 어댑터와 동형).
  const lastOutput =
    typeof result.finalOutput === "string"
      ? result.finalOutput
      : result.finalOutput === undefined || result.finalOutput === null
        ? ""
        : JSON.stringify(result.finalOutput);
  // 마지막 응답에 보일 글이 없으면(제안 태그뿐 등) 보일 글 있는 마지막 응답으로 다시 고른다 — Claude 마감과 같은 함수(B1).
  const picked = pickVisibleAnswer(lastOutput, answerSteps, hasVisibleReply);
  const text = picked.text;

  // V5 — 자체 sessionId 생성. session resume(previous_response_id)·메모리 통합은 후속.
  // replyToTrigger — reply-intent 도구 호출 시 set (codex/claude 와 동일 출력 필드).
  return {
    text,
    sessionId: `openai-${randomUUID()}`,
    model,
    reasoning: reasoningEffort ?? REASONING_NOT_SENT,
    replyToTrigger,
    // 생략 증명(notify-owner-report-contract §3-3) — 보고 기본 생략 턴 · 표시 없음 · 도구를 단 시도로 끝남 · 입력 잘림 없음.
    ...(input.reportOmittable === true && !reportMarked && fallbackQuestions.size === 0 && !toolsNone && !toolsDropped && truncated === null ? { reportOmitted: true as const } : {}),
    usage,
    contextPolicy: policy.contextPolicy(),
    ...openAiTurnItemsField(withSteering(turnToolItems, turnSteering), text),
    ...(lastTimeline !== undefined ? { timing: lastTimeline.summary() } : {}),
    ...(picked.choiceEnd === true ? { choiceEnd: true as const } : {}),
    ...(picked.emptyAnswer === true ? { emptyAnswer: true as const } : {}),
    ...(toolsDropped ? { toolsDropped: true as const } : {}),
  };
};
