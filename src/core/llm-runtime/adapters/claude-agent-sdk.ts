import { createClaudeRequestUsage } from "./_claude-request-usage.js";
import { withReceivedUsage } from "../partial-failure.js";
/**
 * 영역 A 첫 어댑터 — Claude Agent SDK 위임.
 *
 * 진실 소스: `_workspace/region_a_abstract_architect_contract.md` §3.4.
 * 본 파일은 V1 의 `src/core/claude.ts` 본문을 *이동* (기능 변경 0). import path 만 정정.
 *
 * 권한 모델 (진실 소스: `.claude/memory/feedback_security_proactive.md`):
 *  1) 도구 호출 단위 = bypass. Claude Code 의 `bypassPermissions` 와 동일.
 *  2) 능력 도입 단위 + 명백히 위험한 도구 = 비서(LLM)가 능동 평가 → 사용자 승인.
 *
 * 티구클로 능력 발견 — SDK 의 `.claude` 자동 발견에 기대지 않는다. tiguclaw 컨벤션(`<home>`/`<cwd>`/plugins)에서
 * `discoverSkills`/`discoverAgents` 로 직접 인덱스를 구성해 시스템 채널에 주입
 * + 서브에이전트는 `options.agents` 로 주입(SDK native Task tool 이 실행) +
 * 스킬 실행은 invoke_skill MCP — codex 어댑터와 parity (원칙 1·2).
 * ★`settingSources` 를 안 적으면 SDK 는 사용자·프로젝트의 Claude 설정 파일을 **모두 읽는다**(0.3.341 실측 — 종전 주석의
 *  «미설정 = 격리» 는 틀렸다). `CLAUDE.md`·`.claude` 훅·등록하지 않은 MCP 가 지금도 Claude 턴에 적용된다. 끄려면 같은 파일의 차단 훅과
 *  거부 규칙이 함께 사라지는 문제를 먼저 풀어야 한다: `docs/decisions/2026-12-30-claude-settings-isolation.md`.
 *
 * Memory Round 2 변경 (contract `_workspace/memory_round2_architect_contract.md`):
 *  - AGENT.md (1층 self markdown, 런타임 홈 hub) 시스템 채널 주입.
 *  - V3 도구 4종 (read/add/update/delete memory) SDK in-process MCP server 로 노출.
 *  - 전체 memories 1줄 인덱스 user prompt prepend (휘발 조각 — 채널 유지).
 *  - V2 fire-and-forget haiku 자동 추출 deprecate (LLM 자기 도구로 대체).
 *
 *  fingerprint 가드 양립: SYSTEM_PROMPT_HASH 는 **정적 sysprompt 본문만** 해싱한다
 *  (2026-07-30 이후 systemPrompt 엔 안정 스캐폴딩이 함께 실리지만 해시엔 안 들어간다)
 *  — AGENT.md 편집·스킬 추가로 resume 이 끊기지 않게. 상세는 조립부 주석.
 */
import {
  describeFingerprint,
  describeSlotChange,
  describeToolChange,
  prefixFingerprint,
  rememberFingerprint,
  rememberSlotHashes,
  rememberToolNames,
  slotHashes,
} from "../prefix-fingerprint.js";
import { createHash, randomUUID } from "node:crypto";
import { noteTurnRateLimit, parseRateLimit, turnCredentialKey } from "../rate-limit-view.js";
import { withRateLimitUntil } from "../rate-limit.js";
import { ProviderUnavailableError } from "../rate-limit.js";
import { createFastModeReporter } from "../fast-mode-view.js";
import { claudeAuthAvailable } from "../provider-availability.js";
import {
  query,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
  type BaseHookInput,
  type HookCallbackMatcher,
  type PreToolUseHookInput,
  type PostToolUseHookInput,
  type PostCompactHookInput,
  type SDKCompactBoundaryMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { SteeringChannel, SteeringInput } from "../../steering.js";
import { getContextBoundary, getSession, invalidateResume } from "../../../store/sessions.js";
import { isDerivedThread } from "../../threadkey.js";
import { getPaths } from "../../paths.js";
import { translate } from "../../i18n.js";
import { bundledClaudeMissingHint } from "../../claude-cli.js";
import { REGION_A_SYSTEM_PROMPT as SYSTEM_PROMPT } from "./_shared-sysprompt.js";
import { buildActivityDetail } from "./_activity-detail.js";
import { claudeStreamMark, createRequestTimeline } from "./_request-timing.js";
import { buildActivityDiff, buildActivityFile } from "./_activity-diff.js";
import { buildActivityInput, cutToJsonSize } from "./_activity-input.js";
import { buildActivityOutput } from "./_activity-output.js";
import { createDeltaStream } from "./_delta-stream.js";
import { DISALLOWED_TOOLS } from "../../../auth/permissions.js";
import {
  createFileOpsMcpServer,
  SEARCH_TOOL_NAMES,
  SHELL_TOOL_NAMES,
} from "../capabilities/file-ops-mcp.js";
import { getEventBus } from "../../eventbus.js";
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
import { formatEnvContext } from "../../runtime-env.js";
import { redactSecrets, stripInternalRuntimeScaffolding } from "../../outbound-sanitize.js";
import { createMemoryMcpServer } from "../../memory-mcp.js";
import { resolveJsonlPath, retrieveContext } from "../../memory.js";
import { sdkSummaryThrough, type CodexTurn } from "../../../store/memory.js";
import { isUsableSummary, saveSdkSummary } from "../../../store/thread-summaries.js";
import { loadClaudeReplayHistory } from "./_claude-replay-history.js";
import { pickVisibleAnswer, type AnswerStep } from "./_turn-completion.js";
import { hasVisibleReply } from "../../next-message-suggestion.js";
import {
  createSkillInvokeMcpServer,
  discoverSkills,
  formatSkillIndex,
} from "../capabilities/skill-registry.js";
import {
  discoverAgents,
  formatAgentIndex,
  createSpawnAgentMcpServer,
  type Agent,
} from "../capabilities/agent-registry.js";
import { createWorkerMcpServer } from "../capabilities/worker-registry.js";
import { createEndpointToolsMcpServer } from "../capabilities/endpoint-tools-mcp.js";
import { createCommandToolsMcpServer } from "../capabilities/command-tools-mcp.js";
import { createUpdateSelfMcpServer } from "../capabilities/update-self-mcp.js";
import { createMaintenanceMcpServer } from "../capabilities/maintenance-mcp.js";
import { createMcpAdminMcpServer } from "../capabilities/mcp-admin-mcp.js";
import { createModelSettingsMcpServer } from "../capabilities/model-settings-mcp.js";
import { assembleMcpServers, warnShadowedOnce } from "../plugin-mcp-merge.js";
import { reaches, turnKindOf } from "../capability-reach.js";
import { createHomeWidgetsMcpServer } from "../capabilities/home-widgets-mcp.js";
import { authNoteFailed, cliOwnAuthToolNames, moveRemoteHeadersToEnv, readExternalMcpServers, isProjectMcpCwd, noteRemoteAuthorized, noteRemoteAuthRequired, noteRemoteConnectFailed, type ExternalMcpConfig } from "../../external-mcp.js";
import { createReplyIntentMcpServer } from "../capabilities/reply-intent-mcp.js";
import { notifyDestFromCoords } from "../../self-update.js";
import { createSendFileMcpServer } from "../capabilities/send-file-mcp.js";
import { createNotifyOwnerMcpServer } from "../capabilities/notify-owner-mcp.js";
import { createToolRecallMcpServer } from "../capabilities/tool-recall-mcp.js";
import { createPromptOptionsMcpServer } from "../capabilities/prompt-options-mcp.js";
import { createSessionToolsMcpServer } from "../capabilities/session-tools-mcp.js";
import { createDirectivesMcpServer } from "../capabilities/directives-mcp.js";
import {
  canReplay,
  isReplaySafeTool,
  markToolDispatch,
  mcpServerOf,
} from "../replay-safety.js";
import { isReadOnlyTool } from "./openai-codex-oauth.js";
import {
  runPreToolUseHooks,
  runPostToolUseHooks,
  formatToolBlock,
  normalizeToolName,
} from "../../entry/hook-runner.js";
import { createProjectRegistryMcpServer } from "../capabilities/project-registry.js";
import { createFindCapabilitiesMcpServer } from "../capabilities/find-capabilities-mcp.js";
import {
  createIdleTimer,
  IdleTimeoutError,
  IDLE_TIMEOUT_CONFIG,
  idleConfigExempt,
} from "../idle-timeout.js";
import { linkAbort, TurnTimeoutError } from "../turn-timeout.js";
import { ToolHangError, watchToolStart } from "../tool-watchdog.js";
import { createSteeringLedger } from "./_steering-ledger.js";
import {
  withSdkSubagentsBlocked,
} from "../subagent-tools.js";
import { JOB_OWNING_TOOL_CALL_TIMEOUT_MS, asFiniteTimeoutMs } from "../../worker-jobs.js";
import { rememberObservedReasoning, resolveReasoningEffort, resolveReasoningOrigin } from "../model-catalog.js";
import { applyToolLoadPolicy } from "../tool-load-policy.js";
import { createTodoMcpServer, SDK_TODO_TOOL_NAMES } from "../capabilities/todo-mcp.js";
import { SDK_SKILL_TOOL_NAMES } from "../capabilities/skill-registry.js";
import { createSteerQueue } from "./_claude-steer-queue.js";
import { SDK_UNUSABLE_TOOL_NAMES } from "./_claude-unusable-builtins.js";
import {
  collectExternalToolCalls,
  createExternalToolsMcpServer,
  EXTERNAL_TOOLS_SERVER,
  neutralCwd,
  type ExternalToolCall,
} from "../capabilities/external-tools.js";

// ★claude 도구 천장 (2026-07-29 검토) — SDK 는 `MCP_TOOL_TIMEOUT` 미설정 시 1e8ms
//  (27.8시간, SDK 주석도 "effectively infinite")를 쓴다. codex/openai 는 브리지에서
//  11분(잡 소유 125분) 천장을 받는데 claude 만 사실상 무한 = 어댑터 비대칭.
//  ★11분으로 맞추면 안 된다 — claude 의 Task(서브에이전트)는 **잡 소유 도구**라
//   그렇게 조이면 codex 에서 고친 "정상 진행 중인 작업을 바깥이 자른다" 를 claude 에
//   그대로 심는다. SDK env 는 도구별이 아니라 프로세스 전역이므로, 안전한 쪽인
//   **잡 소유 천장**에 맞춘다(바깥은 느슨하게 — 경계 순서 원칙).
//  사용자가 명시 설정했으면 존중한다(미설정일 때만).
if (
  process.env.MCP_TOOL_TIMEOUT === undefined ||
  process.env.MCP_TOOL_TIMEOUT.trim() === ""
) {
  // ★`String(Infinity)` = `"Infinity"` 는 SDK 파싱에서 NaN 이 된다(상한 무한화 2026-08-22).
  //  유한 수가 강제되는 자리이므로 실질-무한 값으로 환산해 넘긴다.
  process.env.MCP_TOOL_TIMEOUT = String(asFiniteTimeoutMs(JOB_OWNING_TOOL_CALL_TIMEOUT_MS()));
}
import type {
  RegionAActivityPayload,
  RegionASdkInput,
  RegionASdkOutput,
  TurnContextPolicy,
} from "../types.js";
import { claudeFlagSettings } from "../types.js";
import { createGaugeReporter } from "../../context-gauge.js";
import { invalidateSessionContext } from "../../session-context.js";
import { loadAutoCompactWindowCommon, loadModelAutoCompactWindows } from "../../settings.js";
import { lookupContextWindow } from "../context-windows.js";

/**
 * 공통 압축 창을 **받는 대상**의 기준 — 알려진 창이 이 이상인 Anthropic 모델(1M 세대: Opus·Sonnet 5 등).
 * ★공통 창 **값**(설정 데이터 `models.autoCompactWindow`)과 별개인 고정 판정이다 — 값을 바꿔도 대상은 바뀌지 않는다
 *  (값과 대상을 한 숫자로 묶으면 공통값을 올릴 때 대상이 조용히 줄어든다).
 */
const COMMON_COMPACT_TARGET_MIN_WINDOW = 1_000_000;

/**
 * 이 턴에 SDK `settings.autoCompactWindow` 로 실을 창과 그 출처 — **한 곳에서** 정한다.
 *
 * ①모델 미지정 → 없음(어느 모델인지 몰라 창도 모른다). ②`models.limits.<provider:model>` 에 적은 선택이 있으면
 *  그대로 — 숫자면 그 창, `null` 이면 «SDK 기본» 을 고른 것이라 없음. ③안 적었으면 provider 가 `anthropic` 이고
 *  알려진 창이 1M 이상인 모델에만 공통값(`models.autoCompactWindow` — 정본은 배포 기본 데이터 `defaults/settings.json`,
 *  사용자 settings.json 이 덮는다. 공통값이 `null`·없음이면 없음). 작은 창 모델·창을 모르는 표기(별칭 등)·다른 provider 는 없음.
 * ★실측(2026-12-11, SDK 0.3.341 격리 `getContextUsage`): 무설정이면 Opus·Sonnet 5 가 창 1,000,000(기준 967,000)이다 —
 *  SDK 의 «auto» 창은 계정별 서버 값이라 조건마다 다를 수 있어 우리가 명시한다. 설계 docs/decisions/2026-11-28-claude-compaction-window-design.md §7.
 */
export const resolveClaudeAutoCompactWindow = (
  provider: string,
  model: string | undefined,
  cwd: string,
): { window: number; source: "settings" | "default"; key: string } | undefined => {
  if (model === undefined) return undefined;
  const chosen = loadModelAutoCompactWindows(cwd);
  const key = `${provider}:${model}`;
  if (chosen.has(key)) {
    const n = chosen.get(key);
    return typeof n === "number" ? { window: n, source: "settings", key } : undefined;
  }
  if (provider !== "anthropic") return undefined;
  const ctx = lookupContextWindow(model);
  if (ctx === undefined || ctx < COMMON_COMPACT_TARGET_MIN_WINDOW) return undefined;
  const common = loadAutoCompactWindowCommon(cwd);
  return typeof common === "number" ? { window: common, source: "default", key } : undefined;
};

// payload 사이즈 가드 — tool_use input · result text 등이 큰 경우 truncate.
// in-memory ring buffer 라 토큰/비용 영향 0 이지만 buffer 점유 보호.
const PAYLOAD_FIELD_CAP = 2048;
// ExitPlanMode 계획 전용 캡 — 계획은 detail(1줄) 대신 전체를 보여줘야 하므로 넉넉히(16KB).
// 현실적 계획은 대개 몇 KB. 과대 payload(bus/DB) 방지를 위한 상한.
const PLAN_FIELD_CAP = 16384;
// 직렬화 상한도 함께 — 제어문자뿐인 계획이 `input` 과 함께 이벤트 저장 상한(64,000자)을 넘기면 둘 다 버려진다.
const capPlan = (s: string): string => {
  const kept = cutToJsonSize(s.slice(0, PLAN_FIELD_CAP), 40000);
  return kept.length < s.length ? kept + "\n\n…" : s;
};
const truncateForBus = (v: unknown): unknown => {
  if (v === null || v === undefined) return v;
  let s: string;
  try {
    s = typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    return "[unserializable]";
  }
  if (s.length <= PAYLOAD_FIELD_CAP) return v;
  return `${s.slice(0, PAYLOAD_FIELD_CAP - 1)}…`;
};

// ★정적 헌법 본문만 해싱한다 — systemPrompt 로 함께 나가는 안정 스캐폴딩(SYSTEM.md·
//  AGENT.md·스킬/에이전트 인덱스)은 **의도적으로 제외**. 그것들은 매 턴 최신값이 새로
//  실려 stale 이 없고, 해시에 넣으면 비서가 AGENT.md 를 한 줄 고칠 때마다 세션이
//  끊겨 thread 전체가 재prepend 된다.
export const SYSTEM_PROMPT_HASH = createHash("sha256")
  .update(SYSTEM_PROMPT)
  .digest("hex");

// ─── 서브에이전트(Task) 관측 — ADR 2026-07-03 subagent-worker-unify Phase A ────
//
// claude 는 SDK native Task tool 로 서브를 *SDK 내부 실행* 한다(codex spawn_agent 처럼
// runRegionA 재진입이 아님). 그래서 codex 는 자식 turn 의 threadKey=`agent:<jobId>` 로
// 활동이 자연히 흘렀지만, claude 서브 내부 스텝은 *부모의 SDK 스트림*에 그대로 흘러오며
// 그 서브를 띄운 Task tool_use id 로 `parent_tool_use_id` 태깅된다(SDK coreTypes.d.ts
// SDKAssistantMessage:431 / SDKUserMessage:399). → 콜백/후킹 불필요, 메시지 루프에서
// parent_tool_use_id 만 읽어 라우팅. codex 와 동등한 잡 관측(카드 등장·완료 + per-step).
//
// U-I1 자동: registerJob/markDone/markFailed 는 재주입을 안 타므로 kind:'agent' 안전.
// best-effort: 관측 로직 throw 가 부모 turn 을 무르면 안 됨(원칙 3) → 아래 전 경로 try/catch.

/** Task tool_use input 에서 서브에이전트 이름·작업지시를 방어적으로 추출. */

/**
 * user 메시지 content 에서 tool_result 블록들을 (tool_use_id, resultText) 로 추출.
 * Task 완료 감지용 — Task tool_use id 에 대응하는 tool_result 가 부모 스트림에 도착.
 * content 는 string | block[] (Anthropic MessageParam). block.content 도 string | block[].
 */
export const extractToolResults = (
  msg: unknown,
): Array<{ toolUseId: string; text: string; isError: boolean; nonText?: true }> => {
  const out: Array<{ toolUseId: string; text: string; isError: boolean; nonText?: true }> = [];
  const message = (msg as { message?: unknown }).message;
  const content = (message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return out;
  for (const block of content) {
    if (
      !block ||
      typeof block !== "object" ||
      (block as { type?: unknown }).type !== "tool_result"
    ) {
      continue;
    }
    const toolUseId = (block as { tool_use_id?: unknown }).tool_use_id;
    if (typeof toolUseId !== "string") continue;
    // Anthropic tool_result 표준 is_error — 서브에이전트(Task) 실패면 true. 이걸 읽어야
    // 실패 서브가 done 이 아니라 failed 로 관측된다(#2 parity: codex spawn_agent 는 throw→
    // markFailed, claude 도 동일해야). is_error 미존재/비불리언이면 성공 취급(회귀 0).
    const isError = (block as { is_error?: unknown }).is_error === true;
    const c = (block as { content?: unknown }).content;
    let text = "";
    if (typeof c === "string") {
      text = c;
    } else if (Array.isArray(c)) {
      text = c
        .map((b) =>
          b &&
          typeof b === "object" &&
          (b as { type?: unknown }).type === "text" &&
          typeof (b as { text?: unknown }).text === "string"
            ? (b as { text: string }).text
            : "",
        )
        .join("");
      // ★`ToolSearch` 의 결과는 텍스트가 아니라 **불러온 도구 참조**(`tool_reference`) 블록이다 — 텍스트만 읽어 카드
      //  출력이 늘 비었다(dev 13/13 · 개발돌쇠 19/19, 2026-09-28 도구 카드 점검). 불러온 도구 이름을 한 줄씩 싣는다.
      const refs = c
        .map((b) =>
          b !== null && typeof b === "object" && (b as { type?: unknown }).type === "tool_reference"
            ? (b as { tool_name?: unknown }).tool_name
            : undefined,
        )
        .filter((n): n is string => typeof n === "string" && n !== "");
      if (refs.length > 0) text = [text, refs.join("\n")].filter((t) => t !== "").join("\n");
    }
    out.push({ toolUseId, text, isError, ...(Array.isArray(c) && c.some(b => b && typeof b === "object" && b.type === "image") ? { nonText: true as const } : {}) });
  }
  return out;
};

// ─── cross-adapter (C) 하이브리드 — foreign(codex) delta prepend (contract B-3) ──
//
// claude 는 SDK resume 으로 자기 jsonl(고fidelity)을 재생하지만 codex turn 은 모른다.
// (C): 연속 claude turn(resume 가능 + foreign turn 없음) 은 현행 resume 그대로(회귀 0),
//      전환 시점(직전이 foreign 이거나 resume 불가) 만 foreign turn 을 텍스트로 보강.
//
// 세션 소속으로 캡 적용 전에 경계를 찾는다. 본문 비교와 캡 밖 경계 손실을 피한다.
// 전체 최근 기록은 resume 실패 시 재조립에 따로 보존한다.

/** foreign delta turn 들을 user prompt 에 prepend 할 텍스트 블록으로 포맷. */
const formatForeignDelta = (delta: CodexTurn[]): string => {
  if (delta.length === 0) return "";
  const lines = delta.map((t) => {
    const who = t.role === "assistant" ? "다른 응답(예: codex)" : "사용자";
    // ★저장된 user 턴은 *조립된* 프롬프트다 — 걷어내지 않으면 옛 SYSTEM.md·인덱스
    //  사본이 통째로 되돌아온다(실측 평균 41,132자·최대 1,324,574자). 더 나쁜 건
    //  본문 속 `</system-reminder>` 가 새 래퍼를 조기 종료시켜 뒤따르는 메모리·실제
    //  사용자 텍스트가 태그 밖(=사용자 발화)으로 보이는 것 — 태그를 도입한 원 사고
    //  (딴소리·imperative 메아리)의 재현 조건 그대로다. codex/openai 는 이미 같은
    //  strip 을 건다(2026-07-28). 여기만 빠져 있었다(#2 parity). 빈 결과면 원문 보존.
    const content = stripInternalRuntimeScaffolding(t.content).trim() || t.content;
    return `${who}: ${content}`;
  });
  return [
    "## 지난 대화 (다른 응답 포함)",
    "아래는 이 thread 에서 직전까지 오간 대화로, 다른 LLM 의 응답이 섞여 있을 수 있습니다. 맥락 연속을 위해 참고하세요.",
    "",
    lines.join("\n\n"),
  ].join("\n");
};


/**
 * **첫 `result` 가 이 턴의 끝인가** — 답변 경계 판정 (2026-08-09).
 *
 * SDK 0.3 은 백그라운드 알림(`task_notification`)이 오면 **합성 턴**을 연다. 그 턴의
 * `result` 가 우리 답변보다 **먼저** 올 수 있다(실측: 턴 시작 1초 만에).
 *
 * 두 사고를 **구분**해야 한다:
 *  - 2026-08-06: 답변이 **이미 있는데** 알림 턴 텍스트가 뒤에 붙어 섞였다 → 경계를 잡아야 한다.
 *  - 2026-08-09: 답변이 **아직 없는데** 알림 턴의 result 가 먼저 왔다 → 잡으면 진짜 답변
 *    49조각을 버린다(실제로 버렸고 화면엔 빈 말풍선, `ok:true`).
 *
 * 판별은 하나다 — **우리 답변에 내용이 생겼는가.** 생겼으면 그 뒤는 남의 턴이고,
 * 안 생겼으면 그 result 는 우리 것이 아니다.
 */
export const isOwnTurnEnd = (seen: { chunks: number; deltas: number; emptyQueuedResult?: boolean }): boolean =>
  !seen.emptyQueuedResult && (seen.chunks > 0 || seen.deltas > 0);

/**
 * ★첫 result 뒤의 새 턴이 **우리가 넣은 사용자 메시지**의 턴인가 (2026-09-28 실사고).
 *
 * 사고: 첫 답이 나오는 중에 보낸 두 번째 메시지에 **답이 영영 없었다**(외부 설치본 22:48, dev 재현).
 *  로그: `result/success` → `system/init` → assistant… → `result/success` — SDK 는 두 번째 메시지에
 *  **답을 만들었는데** 턴 경계 가드가 그 턴을 알림이 연 합성 턴으로 보고 통째로 버렸다.
 *  08-11 수정(아래 `steeringContents`)은 «첫 result 를 **본 뒤**» 도착분만 되돌린다. 이건 반대편
 *  창이다 — 모델이 최종 답을 쓰는 중에 넣은 입력은 CLI 가 이 턴에 못 끼우고 **다음 턴으로 줄
 *  세운다**. 이미 stdin 에 들어가 되돌릴 수도 없다. codex 는 같은 입력을 새 턴으로 재주입해 따로 답한다.
 *
 * ★판정은 **SDK 가 준다** — 우리가 추정하지 않는다. steer 마다 우리 `uuid` 를 달아 보내면 CLI 는
 *  그 입력을 소비한 턴의 프레임(assistant·result)에 `user_message_uuids` 로 되돌려준다. 첫 판은
 *  «steer 를 넣은 적이 있고 결과 뒤 알림이 없었다» 로 추정했는데 적대 검토가 둘 다 뚫었다 —
 *  도구 경계에서 이미 흡수된 steer 도 세고, 알림 이벤트는 result **앞**에 올 수 있다. 식별자는
 *  그 둘 다 없다: 알림 턴의 프레임엔 우리 uuid 가 없다.
 */
export const framesClaimSteer = (msg: unknown, ours: ReadonlySet<string>): boolean => {
  if (ours.size === 0) return false;
  const m = msg as { user_message_uuid?: unknown; user_message_uuids?: unknown };
  const ids = Array.isArray(m.user_message_uuids)
    ? (m.user_message_uuids as unknown[])
    : typeof m.user_message_uuid === "string"
      ? [m.user_message_uuid]
      : [];
  return ids.some((id) => typeof id === "string" && ours.has(id));
};

/** 여러 턴의 답을 한 답으로 — 빈 것은 빼고 문단 하나로 잇는다. */
export const joinAnswers = (parts: ReadonlyArray<string | undefined>): string =>
  parts
    .map((t) => (t ?? "").trim())
    .filter((t) => t !== "")
    .join("\n\n");

/** 이어 받던 두 번째 턴이 실패했을 때 첫 답 뒤에 붙이는 안내 — 조용히 삼키지 않는다. 사용자 언어로(부를 때마다 읽는다). */
export const steerTurnFailedNote = (): string => translate("srv.steer.turnFailed");

/** 이어 받은 턴이 말 없이 끝났을 때 — 조용히 첫 답만 나가면 «두 번째 메시지 무시» 와 같다. */
export const steerTurnEmptyNote = (): string => translate("srv.steer.turnEmpty");

/**
 * 영어 고정판 — 옛 이름을 import 하는 회귀용(회귀 러너는 영어로 돈다). 문장의 정본은 카탈로그 한 곳이다.
 * 제품 코드는 위 함수를 쓴다(모듈 로드 때 한 번 정한 값이라 사용자 언어를 못 따른다).
 */
export const STEER_TURN_FAILED_NOTE = translate("srv.steer.turnFailed", undefined, "en");
export const STEER_TURN_EMPTY_NOTE = translate("srv.steer.turnEmpty", undefined, "en");

/** Claude 압축 요약의 본문 — 초안(`<analysis>`)과 감싸는 태그를 벗긴다. 저장·하한 판정이 같은 글을 본다. */
export const sdkSummaryBody = (text: string): string => {
  const rest = text.replace(/<analysis>[\s\S]*?<\/analysis>/g, "");
  return (/<summary>([\s\S]*)<\/summary>/.exec(rest)?.[1] ?? rest).trim();
};

/** 앞 답 + 지금 턴의 답(실패면 실패 안내, 말이 없었으면 빈 답 안내) — 이어 받기·마감이 같은 규칙을 쓴다. */
export const settleAnswer = (settled: string | undefined, current: string, failed: boolean): string =>
  settled === undefined
    ? joinAnswers([current])
    : joinAnswers([settled, failed ? steerTurnFailedNote() : current.trim() === "" ? steerTurnEmptyNote() : current]);

/** 최상위 assistant 프레임 하나 — 최종 답 선택(B1)의 재료. 글 조각(`assistantTextChunks`)과 같은 범위에서 같이 적재·초기화한다. */
export interface ClaudeAnswerFrame {
  readonly uuid?: string;
  readonly msgId?: string;
  readonly text: string;
  readonly tools: readonly string[];
}

/**
 * 프레임 하나를 적재한다 (2026-11-17, REPORT §5 «B1 의 단위·수명»). SDK 는 응답 하나를 같은 `message.id` 의 프레임 여러 개(블록 하나씩)로
 *  보내고, `supersedes` 가 있으면 그 uuid 의 앞 프레임을 **대체**한다(거절 폴백) — 대체된 프레임은 후보에서 뺀다.
 */
export const noteClaudeAnswerFrame = (frames: ClaudeAnswerFrame[], msg: unknown): void => {
  const m = msg as { uuid?: unknown; supersedes?: unknown; message?: { id?: unknown; content?: unknown } } | null;
  if (Array.isArray(m?.supersedes) && m.supersedes.length > 0) {
    const gone = new Set(m.supersedes.filter((u): u is string => typeof u === "string"));
    for (let i = frames.length - 1; i >= 0; i -= 1) if (frames[i]!.uuid !== undefined && gone.has(frames[i]!.uuid!)) frames.splice(i, 1);
  }
  const blocks = Array.isArray(m?.message?.content) ? (m.message.content as Array<{ type?: unknown; text?: unknown; name?: unknown }>) : [];
  const text = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("");
  const tools = blocks.filter((b) => b?.type === "tool_use").map((b) => normalizeToolName(String(b.name ?? "tool")));
  if (text === "" && tools.length === 0) return;
  frames.push({
    ...(typeof m?.uuid === "string" ? { uuid: m.uuid } : {}),
    ...(typeof m?.message?.id === "string" ? { msgId: m.message.id } : {}),
    text,
    tools,
  });
};

/** 프레임 → 논리 메시지 순서 기록 — 같은 `message.id` 가 이어지면 한 메시지(글은 이어 붙이고 도구는 그 뒤). id 가 없으면 프레임 하나가 한 메시지. */
export const claudeAnswerSteps = (frames: readonly ClaudeAnswerFrame[]): AnswerStep[] => {
  const steps: AnswerStep[] = [];
  let i = 0;
  while (i < frames.length) {
    const id = frames[i]!.msgId;
    let j = i + 1;
    while (id !== undefined && j < frames.length && frames[j]!.msgId === id) j += 1;
    const group = frames.slice(i, j);
    const text = group.map((f) => f.text).join("");
    if (text !== "") steps.push({ text });
    for (const f of group) for (const t of f.tools) steps.push({ tool: t });
    i = j;
  }
  return steps;
};

/** 이번 SDK 턴의 답 — 고른 답(`current`)에 보일 글이 없으면 B1 으로 다시 고른다(`pickVisibleAnswer`). */
export const claudeVisibleAnswer = (current: string, frames: readonly ClaudeAnswerFrame[]): { text: string; choiceEnd?: true; emptyAnswer?: true } =>
  pickVisibleAnswer(current, claudeAnswerSteps(frames), hasVisibleReply);

/**
 * ★**이미 답이 있으면 뒤따르는 실패로 버리지 않는다** (2026-09-29 적대 재검토 F1, P3).
 *  이어 받던 두 번째 턴이 에러로 끝나면 CLI 가 종료 코드 1 로 끝나고 SDK 가 **던진다** — 스트림 안의 분기는 안 탄다.
 *  종전 catch 는 확정된 첫 답을 안 보고 그대로 던져 **첫 답까지 사라졌고**(텔레그램은 최종본만 보낸다), resume 재시도로
 *  가면 원 요청을 다시 돌려 중복 답을 냈다. 사용자가 **멈추라고 한 것**(취소)만 그대로 전파한다.
 */
export const keepAnswerOnThrow = (s: { settled: boolean; firstTurnDone: boolean; cancelled: boolean }): boolean =>
  !s.cancelled && (s.settled || s.firstTurnDone);

/**
 * ★턴이 끝난 뒤 도착한 steering 입력은 **소비하지 않고 되돌려 놓는다** (2026-08-11 실사고).
 *
 * 사고: 비서가 마지막 답을 쓰는 중에 보낸 메시지에 반응이 **영영 없었다**(대기 표시도 없음).
 *
 * 근본은 소비 방식이 어댑터마다 다른데 코어가 한쪽만 가정한 것이다 — codex·openai 는
 * `drain()` 으로 당겨 써서 안 쓴 것이 buffer 에 **남지만**, claude 는 `stream()` 이 도착
 * 즉시 **꺼내간다**. 코어(index.ts)의 재주입은 "턴 끝에 buffer 에 남아 있으면 회수"이고
 * 그 주석은 손실 0 을 단언했는데 **claude 에선 거짓**이었다: ①stream 이 꺼내 SDK stdin 에
 * 넣고 ②SDK 가 새 턴을 열고(`system/init`) ③턴 경계 가드가 그 턴의 답을 버리고
 * ④`drain()` 이 빈 배열이라 재주입도 안 됐다.
 *
 * 고침은 보정을 얹지 않는다 — **코어의 전제를 참으로 만든다.** 되돌려 놓고 제너레이터를
 * 끝내면 buffer 에 남아 기존 `drain()`→재주입 경로가 그대로 회수한다(새 복구 경로 0개).
 * `push` 가 false 면 close 와 경합한 것이고, 그땐 코어의 "close 후 push=false → 새 턴"
 * 경로가 받는다 — **양쪽 어디로도 손실 0.**
 *
 * ★모듈 스코프에 있는 이유: 이 판정은 **실행해서** 지켜야 한다. 어댑터 함수 안 클로저로
 *  두면 검사가 소스 대조밖에 못 해 `if (false)` 하나로 뚫린다(이 레포가 반복해 데인 형상).
 */
export const steeringContents = async function* (args: {
  steering: SteeringChannel;
  signal: AbortSignal;
  /** 첫 result 를 봤는가 — 클로저로 읽어 최신값을 본다. */
  turnEnded: () => boolean;
  render: (s: SteeringInput) => string;
  onReturned?: (s: SteeringInput, requeued: boolean) => void;
  /**
   * 입력을 **열어 둬야 하는가** — 실행기에 줄 선 우리 입력이 아직 돌고 있다(2026-09-30, `_claude-steer-queue`).
   *  참이면 되돌려 놓은 뒤 끝내지 않고 채널이 닫힐 때까지 기다린다(끝내면 stdin 이 닫혀 그 턴의 도구가 취소된다).
   */
  holdOpen?: () => boolean;
}): AsyncGenerator<string> {
  for await (const s of args.steering.stream(args.signal)) {
    if (args.turnEnded()) {
      const requeued = args.steering.push(s);
      args.onReturned?.(s, requeued);
      // 되돌렸다 — 코어의 drain() 이 새 턴으로 회수한다. 채널이 열린 채 result 를 넘기는 경로(줄 선 입력이 남아
      //  입력을 열어 둔 구간, 2026-09-30)에서 도달한다.
      if (requeued) {
        // ★줄 선 턴이 아직 돌면 stdin 을 닫지 않는다 — 되돌려 놓은 건 버퍼에 두고(코어 drain 이 새 턴으로 회수)
        //  닫힘만 기다린다(적대 검토 P2: 사진이 연달아 오면 둘째가 여기서 stdin 을 닫아 첫째 턴의 Read 가 취소됐다).
        if (args.holdOpen?.() === true) await args.steering.untilClosed(args.signal);
        return;
      }
      // ★채널이 이미 닫혀 되돌릴 곳이 없다(result 에서 close 가 먼저 돈다 — 제품 순서에선 늘 이쪽). 종전엔 여기서
      //  **메시지가 사라졌다**(2026-09-29 적대 검토 재현: drain 0). 이제는 우리 uuid 를 단 턴을 이어 받으므로
      //  SDK 에 넘긴다 — CLI 가 다음 턴으로 줄 세워 답하고, 그 턴이 이 답변에 이어 붙는다.
    }
    yield args.render(s);
  }
};

/**
 * 한도 로그 dedupe — **턴 밖**에 산다 (2026-09-06 적대 검토 P3).
 *
 * ★처음엔 `runClaude` 안 지역 변수였다. 그러면 «바뀔 때만 남긴다» 가 **한 턴 안에서만**
 *  성립해서, 값이 하나도 안 바뀌는데도 매 턴 한 줄이 나간다. 게다가 우리 SDK 경로는
 *  사용률이 없어 서명이 사실상 고정이라 **영원히 같은 줄**이 된다 —
 *  [[feedback_logs_must_stand_alone]] 의 «매 턴 같은 warn = 배경소음(12일 묻힘)» 그대로다.
 */
let lastRateLimitSig = "";

/**
 * «빠름» 상태 리포터 — 상태(모델별 마지막 서명·턴별 서명)를 **클로저에 가둔다**.
 *
 * ★어댑터가 만질 수 있는 것은 이 함수 하나다 (2026-09-11, 외부 사냥 #6·#7). 종전엔 맵이
 *  여기 노출돼 있어 `fastModeSigByModel.clear()` 한 줄로 억제가 풀렸고, 게이트 객체가 있어서
 *  그걸 루프 안으로 옮기면 턴 접기가 풀렸다 — 둘 다 **스위트는 초록**이었다. 이제 맵도
 *  게이트도 밖에 없다. 규칙 전문은 `fast-mode-view.ts` 헤더.
 */
const reportFastMode = createFastModeReporter();

import { assertLiveModelAllowed } from "../regression-model-guard.js";
import { publishTurnMeta, REASONING_NOT_SENT } from "../turn-meta.js";

/**
 * ★회귀 전용 SDK 주입구 (2026-09-29) — 턴 경계 로직을 **실제로 돌려** 검사하기 위해서다.
 *  종전 검사는 소스 정규식이라 `&& 조건` 하나로 뚫렸다(적대 검토 두 판에서 변이 14 중 11 생존).
 *  가짜 `query` 를 넣으면 SDK 프레임 순서를 대본대로 흘려 runClaude 의 루프 전체를 탄다.
 *  운영 경로는 이 값을 건드리지 않는다(기본값이 곧 SDK `query`).
 */
let sdkQuery: typeof query = query;
export const withFakeClaudeQuery = async <T>(fake: typeof query, fn: () => Promise<T>): Promise<T> => {
  // ★겹쳐 쓰지 않는다 — 동시에 둘을 걸면 먼저 끝난 쪽이 진짜 SDK 로 되돌려 놓아, 아직 도는 쪽이 가드 없이
  //  **진짜 CLI** 를 띄웠다(2026-09-29 적대 검토 재현). 순차로만 쓴다.
  if (sdkQuery !== query) throw new Error("withFakeClaudeQuery: 이미 가짜 SDK 가 걸려 있다(중첩·동시 사용 금지)");
  const prev = sdkQuery;
  sdkQuery = fake;
  try {
    return await fn();
  } finally {
    sdkQuery = prev;
  }
};

/**
 * 줄 선 입력의 안전장치 시한 — 실행기가 줄 선 입력을 끝내 안 집을 때만 닫는다(`closeSteeringUnlessQueued`).
 * 회귀는 60초를 기다릴 수 없어 `withSteerBackstopMs` 로 줄인다(운영 경로는 건드리지 않는다).
 */
let steerBackstopMs = 60_000;
export const withSteerBackstopMs = async <T>(ms: number, fn: () => Promise<T>): Promise<T> => {
  const prev = steerBackstopMs;
  steerBackstopMs = ms;
  try {
    return await fn();
  } finally {
    steerBackstopMs = prev;
  }
};

export const runClaude = async (
  input: RegionASdkInput,
): Promise<RegionASdkOutput> => {
  // 턴 시작 — 첫 요청 전(프롬프트 조립·메모리 검색·도구 준비)을 «턴 준비» 로 재는 기준(`_request-timing.ts`).
  const turnStartAt = Date.now();
  // 가짜 SDK 가 꽂혀 있으면 실제 모델 호출이 없다 — 회귀의 «실모델 금지» 가드는 진짜 SDK 일 때만.
  //  ★**한 번만 읽는다** — 가드 판정과 실제 호출(buildQuery, 여러 await 뒤)이 같은 값을 써야 한다.
  const sdk = sdkQuery;
  if (sdk === query) assertLiveModelAllowed();
  // externalTools/externalToolChoice(LLM 게이트웨이 함수콜 패스스루) — **지원한다**
  // (2026-08-09). ADR `2026-07-25-llm-gateway-openrouter-scope.md` §Decision-3 은 이걸
  // 스코프아웃했었다. 그 두 근거가 실사용 사고로 무너져 뒤집었다 — 상세는
  // `capabilities/external-tools.ts` 헤더. 요약: ①앱 스키마를 우리 in-process MCP 로 등록하면
  // 개입점이 allow/deny 뿐이라는 전제가 깨지고 ②resume 오염 우려는 게이트웨이 스레드
  // (`gateway:<uuid>`, internal, 영속 0)에 해당 없다.
  // ★ADR 이 "능력 공백 0" 의 근거로 든 prod 모드(openai 어댑터 + Anthropic OpenAI-호환)는
  //  **API 키를 전제**한다. 구독 OAuth 만 있는 설치본(README 가 정식으로 파는 구성)에선 그
  //  전제가 성립하지 않아 공백이 실재했다 — 윈도우 인스턴스에서 앱이 tools 를 보냈는데
  //  경고 한 줄 없이 버려지고 평범한 텍스트가 돌아갔다(조용한 실패).
  const externalToolSpecs = input.externalTools ?? [];
  const externalToolNames: ReadonlySet<string> = new Set(externalToolSpecs.map((t) => t.name));
  // 이 턴에서 모델이 호출을 선택한 앱 도구들(tiguclaw 는 실행하지 않는다). 스트림에서 채운다.
  const pendingExternalToolCalls: ExternalToolCall[] = [];
  // ★판정은 `claudeAuthAvailable` 한 곳 (2026-08-13) — 빌트인 프로파일이 "claude 를 풀에
  //  넣을까" 를 물을 때 여기와 **같은 답**이어야 한다. 두 벌이면 구독 사용자(키 없이
  //  CLAUDE_CODE_OAUTH_TOKEN)가 한쪽에서만 조용히 빠진다.
  if (!claudeAuthAvailable()) {
    throw new ProviderUnavailableError(
      "Claude credentials missing — set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN.",
    );
  }

  // 채널/세션 분리(ADR 2026-07-15 §D1) — 세션-정체성(resume/transcripts/context)은
  // canonical 저장 채널로 키잉. route() 가 채널 인입을 세션으로 정규화할 때 sessionChannel
  // (=SESSION_STORAGE_CHANNEL)을 실어보낸다. 미지정 → channel 폴백(회귀 0). 표시/감사
  // (activity·delta·notifyDest·log)는 input.channel(실채널) 유지 — 정체성/표시 2분리.
  const idChannel = input.sessionChannel ?? input.channel;

  const prior = getSession(idChannel, input.threadKey);
  const resumable =
    prior !== undefined && prior.systemPromptHash === SYSTEM_PROMPT_HASH;

  // SDK resume에는 다른 모델의 기록이 없으므로 세션 경계 이후를 보강한다.
  let foreignDeltaBlock = "";
  let threadTurnsForRebuild: CodexTurn[] = [];
  if (prior !== undefined) {
    const history = loadClaudeReplayHistory(
      idChannel, input.threadKey, resumable ? prior.claudeSessionId : undefined,
    );
    threadTurnsForRebuild = history.full;
    foreignDeltaBlock = formatForeignDelta(history.delta);
  }

  // β (2026-05-25): 기본 cwd = 런타임 홈 (만능 비서 기본 작업 위치, codex 어댑터와 parity).
  //  input.cwd 우선순위 유지 (미래 프로젝트 cwd 수요 시 라우터가 넘기면 존중) — 현재
  //  라우터 미전달이라 home 폴백. claude 는 bypassPermissions 라 cwd 와 무관하게
  //  절대경로 접근이 이미 가능 (무벽) → additionalDirectories 미설정 (무벽이라 무의미).
  // ★중립 턴(게이트웨이·restricted 엔드포인트)은 **격리 폴더**에서 돈다. SDK 가 cwd 의
  //  AGENT.md·SYSTEM.md 를 스스로 주워가서, 프롬프트를 비워도 홈에서 돌면 소유자 컨텍스트가
  //  샌다(실측 2026-08-09: "내 이름이 뭐야?" 에 **소유자 이름을 그대로** 답했다).
  //  상세는 neutralCwd 주석.
  //  호출자가 cwd 를 명시했으면 그 뜻을 존중한다(프로젝트 위임 등).
  const neutralTurn = input.systemPromptOverride !== undefined;
  const cwd = input.cwd ?? (neutralTurn ? neutralCwd() : getPaths().home);
  // 이 턴에 보낼 추론 강도 — 옵션(아래 `effort`)과 출력(`reasoning` — 화면·기록 표시)이 **같은 값**을 쓴다.
  //  순서: 풀 원소(input.reasoning) > models.reasoning(전역) > 카탈로그 기본(세 어댑터 같은 순서).
  const claudeEffort = input.reasoning ?? resolveReasoningEffort(input.provider ?? "anthropic", input.model ?? "", cwd);
  // 화면·기록에 싣는 값 — 요청에는 싣지 않는다. 보낸 값(안 보냈으면 «기본» 표식)으로 시작해, 이번 실행이 실제 강도를 알려 주면 그 값.
  let shownEffort = claudeEffort ?? REASONING_NOT_SENT;
  // 사용자가 정한 턴의 값은 모델의 기본이 아니다 — 기억하지 않는다.
  const effortChosen = input.reasoning !== undefined || resolveReasoningOrigin(input.provider ?? "anthropic", input.model ?? "", cwd) === "설정";
  /** 훅이 싣는 이번 턴의 실제 강도(`BaseHookInput.effort` — 모델에 맞춰 낮춘 뒤 값, 받지 않는 모델이면 없음)로 바로잡는다. 서브에이전트 것은 이 턴의 값이 아니다. */
  const noteActualEffort = (hook: Pick<BaseHookInput, "effort" | "agent_id">): void => {
    const level = hook.effort?.level;
    if (hook.agent_id !== undefined || typeof level !== "string" || level.trim() === "") return;
    if (!effortChosen) rememberObservedReasoning(input.provider ?? "anthropic", input.model ?? "", level);
    if (level.trim() === shownEffort) return;
    shownEffort = level.trim();
    publishTurnMeta({ threadKey: input.threadKey, internal: input.internal, adapter: "claude", model: lastModel ?? input.model, reasoning: shownEffort });
  };
  // 자동 압축 창(토큰) — `models.limits.<provider:model>.autoCompactWindow` 에 적은 값, 안 적은 Anthropic 1M 모델은
  //  공통값 `models.autoCompactWindow`(배포 기본 데이터 400,000 — `resolveClaudeAutoCompactWindow`). 없으면 넘기지 않는다 = SDK 기본 압축(끄는 것이 아니다).
  //  키는 풀 표기 그대로(정규화 없음). 매 턴 읽는다 — 새 세션·resume·resume 실패 뒤 새 세션 모두 이 턴의 `options` 를 쓴다. 설계 §4·§7.
  const compact = resolveClaudeAutoCompactWindow(input.provider ?? "anthropic", input.model, cwd);
  const autoCompactWindow = compact?.window;
  // «현재 세션 컨텍스트» 에 넘길 이 시도의 기준 — 옵션에 실은 창 그대로(응답 뒤 재조회 없음). 발동 지점은 SDK 내부 판정이라 모른다.
  const contextPolicy: TurnContextPolicy = { effectiveWindowTokens: autoCompactWindow ?? null, compaction: { kind: "sdk" } };
  publishTurnMeta({ threadKey: input.threadKey, internal: input.internal, adapter: "claude", model: input.model, reasoning: shownEffort });
  const depth = input.subagentDepth ?? 0;
  // ★**도구 노출 사다리** (2026-08-28) — 어느 칸의 턴인가를 **한 번** 도출한다.
  //  종전엔 `depth === 0 && (input.workerDepth ?? 0) === 0` 이 이 파일에만 8곳,
  //  세 어댑터 합쳐 24곳에 복사돼 있었다. 판정은 `capability-reach.ts` 한 곳에 산다.
  const turnKind = turnKindOf(input);
  // 스킬 서버(`invoke_skill`·`find_skills`)와 `find_capabilities` 의 플러그인 스킬 항목이 **같은** cwd·칸을 쓴다 — 한 번 만들어 둘에 넘긴다(⑥).
  const skillScope = { cwd, turn: turnKind };

  // 커스텀 서브에이전트 → SDK `options.agents` 주입 (codex spawn_agent 브리지의
  // claude 대응 — SDK native Task tool 이 발견·실행). depth 0 turn 만 주입
  // (codex depth 가드와 parity — child turn 은 재spawn 유도 0). discovered 는
  // 아래 prompt 인덱스(formatAgentIndex) 에도 재사용.
  //
  // 전략 A (architect 권고·사용자 확정): SDK `AgentDefinition.prompt` =
  // 그 에이전트의 system prompt = agent 정의 .md 본문(frontmatter 포함 raw).
  // sub-agent 는 Claude Code 에서도 독립 system prompt 를 갖는 게 표준
  // (단일 인격 원칙은 사용자와 대화하는 main turn 의 원칙). codex spawn 은
  // 본문을 child *user prompt* 로 박지만, SDK 는 prompt 가 system prompt 라
  // 메커니즘이 다르며 — 그 native 의도를 존중. (contract §3.1)
  // reply-intent — per-call factory. 무인자 도구 호출 시 클로저로 플래그 set.
  // 함수 지역 변수 → 동시 turn 별 별 클로저 (교차 오염 0). contract §5.1.
  let replyToTrigger = false;
  // 보고 표시 — 보고 기본 생략 턴(`input.reportOmittable`)에만 `report_to_user` 가 실린다(notify-owner-report-contract §3-2). 시도마다 새 클로저.
  let reportMarked = false;
  const replyIntentServer = createReplyIntentMcpServer(() => {
    replyToTrigger = true;
  }, input.reportOmittable === true ? { onReport: () => { reportMarked = true; } } : undefined);

  // send-file — per-turn dedup Set(클로저 지역). 같은 경로 재호출 시 실제 전송 차단.
  // 함수 지역 변수 → 동시 turn 별 격리 (reply-intent per-turn flag 와 동형, 멱등 핵심).
  const sentFiles = new Set<string>();
  // prompt-options(축1) — per-turn dedup Set(같은 질문 재호출 시 중복 렌더 차단). send-file 동형.
  const askedQuestions = new Set<string>();
  // 선택지를 전달하지 못해 텍스트로 대신 물어야 하는 질문 — 비어 있지 않으면 보고 생략을 증명하지 않는다(판정은 prompt-options 팩토리).
  const fallbackQuestions = new Set<string>();
  // 중첩 메시지 경고 1회용(배경 소음 방지).
  let warnedNested = false;

  const discoveredAgents: Agent[] = depth === 0 ? await discoverAgents(cwd) : [];

  // 스킬·에이전트는 아래 수동 색인과 도구가 유일한 소스다. SDK 의 `.claude/{skills,agents}` 자동 발견은 그 도구(Skill·Agent)를
  //   막아 두어 쓰이지 않는다. ⚠ `settingSources` 를 안 적은 지금은 격리가 아니다 — 파일 헤더 참조.
  // lean 도구 정책 (2026-06-15, architect §2a I-2). claude *가 child 로 실행되는* 경로
  // (부모 codex/openai 가 anthropic 티어 agent spawn → runRegionA → runClaude(childInput))
  // 에서 toolPolicy 를 자기 도구 집합에서 해석. claude 가 부모로 SDK Task 를 돌리는
  // 경로의 lean 은 위 AgentDefinition.tools 로 별도 적용(동일 신호, 다른 SDK 메커니즘).
  //  - {mode:"none"}: tools: [] = SDK 빌트인 도구 0 + mcpServers 빈 맵 → 도구 0 lean.
  //  - {mode:"allow"}: 정밀 allowlist 후속(YAGNI §2a) — 안전 degrade = 전체 유지.
  //  - undefined: 현행 전체 도구 (회귀 0). codex/openai 와 동형 규칙(I-2).
  const toolsNone = input.toolPolicy?.mode === "none";
  // ★앱 도구는 `toolsNone` 게이팅 **밖**에서 붙인다 — codex 와 같은 규칙
  // (openai-codex-oauth.ts "externalTools 는 toolsNone/webSearchEnabled 게이팅 밖에서
  // concat"). 게이트웨이는 `toolPolicy:none` 으로 tiguclaw 도구를 0으로 만드는데, 앱 함수까지
  // 같이 꺼지면 이 기능이 성립하지 않는다. 두 축은 직교다: tiguclaw 도구 = 우리가 실행,
  // 앱 도구 = 우리가 **실행하지 않고 의도만 반환**.
  const externalToolsMcp: Options["mcpServers"] =
    externalToolSpecs.length > 0
      ? { [EXTERNAL_TOOLS_SERVER]: createExternalToolsMcpServer(externalToolSpecs) }
      : {};
  // ★중립 턴에 첨부가 있으면 `Read` 하나를 되돌려준다 — claude 비전이 "경로를 Read 로 연다"
  //  방식이라, 도구 0 이면 이미지가 안 보인다. cwd 를 홈 밖으로 옮긴 뒤 실제로 죽었다
  //  (2026-08-09). 셸·검색·쓰기는 없고 읽기 하나뿐이라 누수 표면은 안 넓어진다.
  const neutralReadMcp: Options["mcpServers"] =
    neutralTurn && (input.attachments?.length ?? 0) > 0
      ? { "file-read": createFileOpsMcpServer(cwd, input.threadKey, { readsOnly: (input.attachments ?? []).map((a) => a.path) }) }
      : {};
  // ★최종 리터럴에서 **플러그인 뒤에** 붙는 코어 서버들 (2026-08-29, 2라운드 P-3).
  //  여기 이름과 아래 키가 갈리면 그 이름의 플러그인이 **조용히 사라진다** — 충돌로 안
  //  잡혀 경고가 안 나가고, 뒤에 오는 코어에 덮이고, 그런데 `find_capabilities` 는 계속
  //  광고한다. 회귀가 이 목록과 실제 리터럴을 **대조**한다.
  const LATE_CORE_MCP_KEYS = ["file-ops", "todo", "find-capabilities"] as const;
  const notifyOwnerServer = createNotifyOwnerMcpServer(input);
  const leanMcpServers: Options["mcpServers"] = toolsNone
    ? { ...externalToolsMcp, ...neutralReadMcp }
    : {
        ...externalToolsMcp,
        memory: createMemoryMcpServer(),
        // 프로젝트 레지스트리 (register/list/update/forget) — codex 와 parity(#2). 진실은
        // 폴더 PROJECT.md, 도구는 파싱→얇은 store 인덱스 upsert(단방향, 코어 무참조).
        projects: createProjectRegistryMcpServer(input.threadKey, cwd),
        // 런타임 유지보수 detect (2026-07-12, P1 runtime-maintenance) — maintenance_status.
        // 읽기전용·저위험 = find_capabilities/skills 류 게이트(depth·workerDepth 무관,
        // lean(toolsNone) 만 게이트) — update-self(depth0&&workerDepth0)와 다르다(계약서 §3.1).
        maintenance: createMaintenanceMcpServer(),
        // invoke_skill 실행 경로 (모든 소스 — home/project/plugin). 격리 모드라
        // .claude/skills 자동발견 0 → 이 in-process MCP 가 유일 실행 경로. cwd 는
        // 위 options.cwd·아래 스킬 인덱스(discoverSkills)와 동일 소스 → 인덱스↔invoke 정합.
        skills: createSkillInvokeMcpServer(skillScope.cwd, {
          channel: input.channel,
          threadKey: input.threadKey,
          adapter: "claude",
          // 이 턴의 칸 — find_skills 가 자기 칸 스킬만 돌려주게(인덱스와 같은 규칙).
          turn: skillScope.turn,
        }),
        // reply-intent — 이 turn 응답을 트리거 메시지 직접 답글로 마킹 (codex 와 parity).
        "reply-intent": replyIntentServer,
        // 세션 이름 도구(2026-08-07) — rename_session·list_sessions·archive_session.
        // ★**표를 거친다** (2026-09-10). 종전엔 «3어댑터 동일 등록» 이라며 무조건 켰는데,
        //  위임받아 1턴 도는 쪽이 **사용자의 대화를 이름 바꾸거나 보관 처리**할 수 있었다.
        //  크기가 아니라 권한 문제다. 판정은 `REACH` 한 곳에서만 한다(어댑터에 조건식을
        //  다시 쓰면 그게 24곳이 된 경위다).
        ...(reaches("session-tools", turnKindOf(input))
          ? { "session-tools": createSessionToolsMcpServer(input.threadKey, input.userWaiting !== undefined) }
          : {}),
        // 확정 지침 쓰기(2026-10-13) — confirm_feedback. 사용자 앞에서만 올라가므로 메인만(표가 정한다).
        ...(reaches("directives", turnKindOf(input)) ? { directives: createDirectivesMcpServer() } : {}),
        // 앞선 도구 결과 다시 읽기(2026-09-30) — 섞인 대화(Codex 실패 → Claude 폴백 등)에서 Codex·OpenAI 턴의 기록을 되찾는다.
        //  접힌 채 실린다(이름만) — 순수 Claude 대화의 매 요청 비용을 안 늘린다.
        "tool-recall": createToolRecallMcpServer(input),
        // send-file — 네이티브 멱등 아웃바운드 전송. 채널 전송 클로저가 있을 때만 등록
        // (스케줄러 등 비채널 turn 은 미등록 = 도구 노출 0). codex 와 parity.
        ...(input.sendAttachment !== undefined
          ? { "send-file": createSendFileMcpServer(input.sendAttachment, sentFiles) }
          : {}),
        // notify_owner(2026-10-25) — 작업자가 소환자에게 한 줄 알리고 계속 일한다. 자기 잡이 있는 턴(매니저·서브)만 —
        //  판정은 팩토리 한 곳(없으면 undefined). codex/openai 와 같은 조건(설계 §6).
        ...(notifyOwnerServer !== undefined ? { "notify-owner": notifyOwnerServer } : {}),
        // prompt-options(축1, 2026-06-25) — 객관식 선택지 제시. 채널 렌더 클로저가 있을
        // 때만 등록(미지원 채널·비채널 turn 은 미등록 = 도구 노출 0). codex/openai 와 parity.
        ...(input.presentOptions !== undefined
          ? {
              "prompt-options": createPromptOptionsMcpServer(
                input.presentOptions,
                askedQuestions,
                input.threadKey,
                fallbackQuestions,
              ),
            }
          : {}),
        // 백그라운드 매니저 발사 도구 (2026-06-17) — run_in_background/list_workers.
        // depth 0(서브에이전트 아님) + workerDepth 0(매니저 안 아님) turn 만 등록 →
        // 매니저가 또 매니저 발사 불가(W-I5). claude native Task 는 *블로킹* 위임이라
        // 비차단 백그라운드 매니저와 의미가 달라 양 어댑터 모두 명시 등록(W-I3, contract §2).
        // SDK in-process MCP server (McpSdkServerConfigWithInstance) 를 그대로 맵에 주입
        // — spawn_agent 와 달리 native 대응이 없으므로 codex/openai 와 동일 server 사용.
        ...(reaches("workers", turnKind) ? { workers: createWorkerMcpServer(input) } : {}),
        // 커스텀 HTTP 엔드포인트 등록/조회/삭제 도구 (2026-06-18) —
        // register_endpoint/list_endpoints/delete_endpoint. worker 와 *동일* 가드
        // (depth 0 + workerDepth 0). lean(toolsNone) 이면 leanMcpServers={} 라 미등록
        // → restricted 엔드포인트 턴 안에선 register_endpoint 미노출 = 엔드포인트가 또
        // 엔드포인트를 만드는 재귀 자연 차단. LLM-agnostic(어댑터 분기 0).
        ...(reaches("endpoints", turnKind) ? { endpoints: createEndpointToolsMcpServer() } : {}),
        // ★spawn_agent MCP (projects 3a, 2026-07-07) — cross-project/병렬 위임 경로.
        // SDK 네이티브 Task(options.agents)는 *현재 cwd* 서브 전용이라 다른 프로젝트를
        // 못 띄운다(SDK 가 per-Task cwd 미지원). 이 MCP 도구는 runRegionA(childInput.cwd=
        // project) 로 실행해 codex/openai 와 **동일 경로·동일 project 인자** = #2 parity.
        // 분업: Task=현재 컨텍스트 서브 / spawn_agent(project=X)=임의 프로젝트 위임(병렬).
        // depth 0 만(codex/openai 와 동일 게이트) — 자식은 subagentDepth 1 라 재spawn 차단.
        // 회귀 0: Task 경로 무변경(additive), 자식이 same-cwd 면 기존과 동일 동작.
        ...(reaches("agents", turnKind) ? { agents: createSpawnAgentMcpServer(input) } : {}),
        // 커스텀 슬래시 명령 등록/조회/삭제 도구 (2026-06-18) —
        // register_command/list_commands/delete_command. endpoint/worker 와 *동일* 가드
        // (depth 0 + workerDepth 0). lean(toolsNone) 이면 leanMcpServers={} 라 미등록.
        // LLM-agnostic(어댑터 분기 0). 슬래시 명령은 항상 prompt 라 mode 무관.
        ...(reaches("commands", turnKind) ? { commands: createCommandToolsMcpServer() } : {}),
        // 자가 업데이트 도구 (2026-06-26) — update_self. command-tools 와 *동일* 가드
        // (depth 0 + workerDepth 0) — 매니저/서브에이전트가 자가 업데이트 트리거 불가(재귀
        // 차단). 위험 로직 0(전부 runSelfUpdate). notify 좌표는 현재 turn 의 channel/threadKey
        // 에서 도출 — 재시작 후 부팅이 요청자에게 "완료" 회신. codex/openai 와 parity(#2).
        ...(reaches("update-self", turnKind)
          ? {
              "update-self": createUpdateSelfMcpServer(
                notifyDestFromCoords(
                  input.channel,
                  input.threadKey,
                  input.channelAddress,
                ),
              ),
            }
          : {}),
        // 외부 MCP 등록 도구(add/list/remove_mcp_server) — endpoint/command 동형 가드.
        // 파일(<home>/mcp.json)만 다룸. codex/openai 와 parity(#2 — 어댑터 분기 0).
        ...(reaches("mcp-admin", turnKind) ? { "mcp-admin": createMcpAdminMcpServer(cwd) } : {}),
        // 모델 추론 강도 손잡이(set_model_reasoning) — 홈 settings.json 의
        // models.reasoning 한 키만. 3어댑터 동일(#2 — 키가 provider:model 이라 어댑터 무관).
        ...(reaches("model-settings", turnKind)
          ? { "model-settings": createModelSettingsMcpServer(cwd, input.modelSelection) }
          : {}),
        // 홈 위젯 배치(configure_home) — 위젯 플랫폼 §J.5. 3어댑터 동일(홈 settings.json
        // 한 키를 쓸 뿐이라 어댑터 무관). ★이 도구가 "비서가 배치한다"(A3)를 성립시킨다.
        ...(reaches("home-widgets", turnKind) ? { "home-widgets": createHomeWidgetsMcpServer() } : {}),
      };

  // ★플러그인 MCP 는 **판정을 거쳐** 얹는다 (2026-08-29, 적대 검토 B). 종전엔 위 리터럴
  //  마지막에 스프레드해서 ⓐ `toolsNone` 갈래엔 안 실리는 게 **우연**이었고(검사 0)
  //  ⓑ 같은 이름의 플러그인이 `memory`·`skills`·`update-self` 를 **통째로 덮었다**.
  //  판정은 `plugin-mcp-merge.ts` 한 곳에 있고 세 어댑터가 같은 것을 쓴다.


  // ★외부 MCP 서버 연결(ADR 2026-07-07) — <home>/mcp.json 의 stdio/sse config 를 SDK
  // options.mcpServers 유니온에 *그대로* 주입 → SDK 가 네이티브로 spawn+연결·도구 노출.
  // depth0 메인 턴만(서브/매니저는 외부 MCP 재연결 안 함). lean(toolsNone)은 생략. 읽기
  // 실패=빈 맵(external-mcp never-throw) → 데몬 생존(#3). codex/openai 는 Phase 2 브리지.
  // 메인 턴(전역) 또는 프로젝트 위임 서브/매니저(그 프로젝트 <cwd>/.mcp.json — readExternalMcpServers
  // 가 전역+프로젝트 병합). 비프로젝트 서브/매니저는 기존대로 생략(재spawn 회피). lean 생략.
  // ★헤더 값은 환경변수로 — 설정은 CLI 명령줄로 넘어간다(`moveRemoteHeadersToEnv` 주석).
  const externalRead =
    !toolsNone && (reaches("external-mcp", turnKind) || isProjectMcpCwd(input.cwd)) ? await readExternalMcpServers(input.cwd) : {};
  const externalHandoff = moveRemoteHeadersToEnv(externalRead);
  const externalMcpServers = externalHandoff.servers as Options["mcpServers"];

  // find_capabilities (P1, capability-awareness contract §3c) — 위 두 맵(leanMcpServers·
  // externalMcpServers) 이 *이번 턴 실제 빌드된* 활성 서버명 집합. 병렬 static
  // active-list 를 두지 않고 이 결과 맵의 keys 를 그대로 읽어 게이트 드리프트를
  // 원천 차단(§3b). skills 와 동일하게 depth 무관 + !toolsNone 만 게이트 —
  // find_capabilities 자기 자신은 아직 mcpServers 에 없으므로 활성 목록엔 안 잡힌다
  // (§3d, 순환 없음). "agents" 항목은 claude 만 Task 도구 병기 문구로 override.
  // ★**조립과 활성 이름을 한 곳에서 낸다** (2026-08-30). 종전엔 서버 맵과
  //  `find_capabilities` 가 볼 목록이 어댑터 지역 변수 사이 **스프레드 몇 줄**로 두 번
  //  조립됐고, 3라운드 적대 검토가 심은 변이 셋(M5 코어키에서 lean 제거 · M7 병합에서
  //  플러그인 삭제 · M26 활성목록에서 외부 MCP 제거)이 전부 **살아남았다** — 검사가
  //  소스를 grep 하는 것 말고 할 게 없었기 때문이다. 순수 함수로 나가니 실행해서 잡는다.
  const assembled = assembleMcpServers({
    lean: leanMcpServers ?? {},
    lateCoreKeys: LATE_CORE_MCP_KEYS,
    extra: input.extraMcpServers,
    external: externalMcpServers ?? {},
    toolsNone,
    inReach: reaches("plugins", turnKind),
  });
  /**
   * **이름을 우리가 안 지은 MCP 서버** — 재실행 안전 판정이 출처를 봐야 한다.
   * ★외부 MCP(`.mcp.json`)뿐 아니라 **플러그인**도 담는다 (2026-09-15, 레드팀 P4):
   *  `isReadOnlyTool` 이 패턴 판정이라 플러그인이 `get_report` 같은 이름을 내면 부작용이
   *  있어도 안전으로 분류돼 폴백 때 두 번 돈다. «남이 지은 이름» 이라는 논거는 둘 다에 걸린다.
   */
  const externalMcpServerNames = new Set([
    ...Object.keys(externalMcpServers ?? {}),
    ...Object.keys(input.extraMcpServers ?? {}),
  ]);
  if (assembled.shadowed.length > 0) warnShadowedOnce(assembled.shadowed);
  const mcpServersWithPlugins: Options["mcpServers"] = assembled.servers;
  const capabilityActiveNames = assembled.activeNames;

  // 유휴 타임아웃 — SDK `Options.abortController` 경로 (runtimeTypes.d.ts:234,
  // "stop and clean up resources"). idle/first 만료 시 헬퍼가 ac.abort(IdleTimeoutError).
  // heartbeat = for-await msg 도착마다. timer.done() = finally (누수 0, I-6).
  // 전 턴(메인·서브에이전트·매니저) 1층 idle/first 면제 — 진행 중 작업(긴 Bash 등 SDK
  // 무이벤트 구간)을 임의 시간으로 컷하지 않는다(사용자 A안, 2026-06-24). hung 회복은
  // 매니저 2층 WORKER_TIMEOUT_MS + /restart·cancel·외부 turn signal 이 담당. idleConfigExempt.
  const idleAc = new AbortController();
  const idleTimer = createIdleTimer(
    idleAc,
    idleConfigExempt(input.workerDepth, IDLE_TIMEOUT_CONFIG),
  );
  // 2층 합성 (TT-I2) — 1층 idle AC 와 핸들러 turn signal 을 OR 결합. idleTimer 는
  // 여전히 *원래 idleAc* 를 abort 하고, linkAbort 가 그걸 effectiveAc 로 전파한다
  // (결선 순서: idleAc abort → effectiveAc abort). SDK 는 signal 이 아닌
  // AbortController 객체를 받으므로 effectiveAc 를 그대로 abortController 로 넘긴다.
  // SDK 가 LLM+도구 실행을 같은 abortController 로 정리(runtimeTypes.d.ts:234).
  // input.abortSignal 미지정이면 link 는 idleAc 만 → 현행 1층 동작 그대로(TT-I7).
  const effectiveAc = linkAbort(idleAc.signal, input.abortSignal);

  // PreToolUse/PostToolUse 훅 배선 — Phase 1 (2026-07-24, 계약 §3.2·O1 실측).
  // settings.json 의 `hooks` 는 hook-runner(`runHooks`)만 읽는 유일 소스다. 여기서
  // 쓰는 `options.hooks` 는 SDK 의 순수 JS 콜백 슬롯이라 티구클로 훅을 두 번 돌리지 않는다
  // (O1, `_workspace/hooks_phase1_O1_claude_doubleload.md`). Claude 자신의 `.claude` 훅은 이와 별개로 SDK 가 돌린다(파일 헤더).
  // 두 콜백 모두 이 파일이 아니라 `runPreToolUseHooks`/`runPostToolUseHooks` 로
  // 즉시 위임 — codex/openai 와 동일 엔진을 통과해 #2(멀티 LLM 대칭) 를 물리적으로
  // 보장한다(계약 §4-1). 차단 문자열은 `formatToolBlock` 단일 포맷(계약 §2).
  /** 압축 시작 시각 — 끝이 경과를 실으려고 본다(codex 의 `compactStartedAt` 동형). null = 열린 구간 없음. */
  let compactStartedAt: number | null = null;
  /**
   * ★**압축의 끝은 실제 결과대로 · 구간당 한 번** (2026-12-19 #47). 종전엔 성공을 `PostCompact` 만 알아, SDK 가 성공을
   *  `status`(`compact_result:"success"`)·`compact_boundary` 로만 알린 턴은 마무리가 «압축 중 턴이 끝났다» 는
   *  **가짜 실패**를 냈다(운영: PreCompact 9.6초 뒤 result/success → 3ms 뒤 compact_failed).
   *  - 성공 = `PostCompact`·`status success`·`compact_boundary` 무엇이든 → `compactSuccess` 에 모아 두고 **모델이 다시
   *    일하기 시작한 메시지**(assistant·stream_event·user·result — 압축은 다음 모델 요청 전에 끝난다)·새 시작·재시도·턴 끝에
   *    한 번 닫는다. 그 사이 온 명시 실패가 이기고, 역순으로 온 `PostCompact` 의 길이(`summaryChars`)도 잃지 않는다.
   *    길이는 `PostCompact` 값만 — 모르면 필드 없음(0 도 아니다).
   *  - 실패 = SDK 가 **명시한** `compact_result:"failed"` 뿐(사유 원문, 비면 대체 문구). 숨기지 않는다 — 열린 구간이
   *    없어도 낸다. 거르는 것은 **방금 낸 실패와 사유가 같고 그 사이 모델 재개·새 시작·재시도가 없을 때**뿐이다
   *    (CLI 는 취소된 압축의 실패를 안쪽·바깥쪽에서 같은 사유로 두 번 낸다 — R6). 사유가 다르거나 그 사이 모델이 다시
   *    일했으면 별개 실패다.
   *  - 결과 모름(턴 끝·취소·오류·재시도·끝 없이 새 시작) = `llm.compacting_ended` — 표시만 걷는다(codex 의 «성공도
   *    실패도 아닌 끝» 과 같은 이벤트).
   *  - 닫힌 구간에 늦게 온 성공 신호·끝난 턴의 훅·버린 시도의 세션 훅은 무시한다.
   *  - ★**첫 result 뒤 · 우리 uuid 확인 전**(`turnResultSeen` — 자동 턴일 수 있는 창)엔 새 시작(`PreCompact`·
   *    `status:"compacting"`)이 구간을 열지도 닫지도 않는다(`compactForeignSeen` 표시만). 그 창에서 짝 없는
   *    `PostCompact` 는 버린다. 첫 result 전에 연 구간의 늦은
   *    신호(Post·status·boundary)는 그 창에서도 받는다 — 단 그 사이 다른 시작을 봤으면 누구 것인지 가를 수 없으므로
   *    성공은 붙이지 않고, 명시 실패는 우리 구간을 결과 모름으로 닫은 뒤 **시작 없는 실패로** 낸다(귀속 0·은폐 0).
   *    훅 입력의 `prompt_id` 는 우리 uuid 와 같은 값인지 확인되지 않아 쓰지 않는다. 가를 수 없는 관측열은 회귀
   *    `claude-compaction-ends-once` ⑥과 결정 기록에 둔다.
   */
  let compactSuccess: { at: number; summaryChars?: number } | undefined;
  /** 이 시도에서 마지막 구간이 어떻게 닫혔나 — 시작 없는 `PostCompact` 의 중복만 거른다(실패 중복은 아래 `compactLastFailure`). undefined = 이 시도에서 닫힌 적 없음. */
  let compactLastEnd: "compacted" | "failed" | "ended" | undefined;
  /**
   * 방금 낸 실패의 사유 — 같은 사유가 새 시작·모델 재개·재시도 없이 다시 오면 그 중복으로 거른다. 다른 끝이 나거나
   *  모델이 다시 일하거나(메시지 루프) 새 시작(`PreCompact`·`status:"compacting"` — 미리 만든 요약을 재사용하는 압축은
   *  훅 없이 이 상태만 낸다)·재시도를 보면 비운다. undefined = 거를 실패 없음.
   */
  let compactLastFailure: string | undefined;
  /** 첫 result 뒤 우리 uuid 확인 전에 다른 압축 시작을 봤다 — 다음 시작을 받기 전까지 성공 신호는 누구 것인지 모른다. */
  let compactForeignSeen = false;
  /**
   * **이 압축의 요약을 공용 요약으로 저장한다** (2026-12-25, `docs/decisions/2026-12-25-answer-first-and-claude-summary.md` §4) — 다른 모델로
   *  바꿔도 그 요약으로 바로 이어진다. 전문은 `PostCompact`, 어디까지인지는 `compact_boundary` 만 안다 — 둘이 모이면 한 번 저장한다.
   *  둘 다 이 턴 것으로 인정된 신호만 받는다(`isForeignCompactHook`·`compactSignalUnowned`). 뒤에 턴이 실패·취소·폴백해도 남는다.
   */
  let compactText: { text: string; sessionId: string; jsonlPath: string } | undefined;
  /** 요청마다의 점유율과 압축 횟수(`context-gauge.ts`). 발송은 SDK 가 하므로 `begin` 은 질의를 띄울 때와 직전 요청이 끝난 때다. */
  const gauge = createGaugeReporter({
    threadKey: input.threadKey, channel: idChannel, internal: input.internal, turnBoundary: input.turnBoundary,
    requestedModel: input.model ?? "", effectiveWindowTokens: () => contextPolicy.effectiveWindowTokens,
  });
  /** 이 압축을 이미 셌나 — 모델이 다시 일하거나 새 압축이 시작되면 풀린다(성공 신호는 셋이고 순서가 정해져 있지 않다). */
  let compactCounted = false;
  const countCompaction = (): void => {
    if (compactCounted) return;
    compactCounted = true;
    gauge.selfCompacted();
  };
  let compactKept: { from?: string } | undefined;
  const clearedAtStart = getContextBoundary(idChannel, input.threadKey);
  const shareCompactSummary = (): void => {
    if (compactText === undefined || compactKept === undefined) return;
    const { text, sessionId, jsonlPath } = compactText;
    const keptFrom = compactKept.from;
    compactText = undefined;
    compactKept = undefined;
    // 파생 스레드는 이어받을 다른 모델이 없고, 도는 사이 `/clear`·`/reset` 된 대화는 되살리지 않는다.
    if (input.internal === true || isDerivedThread(input.threadKey) || getContextBoundary(idChannel, input.threadKey) !== clearedAtStart) return;
    const summary = sdkSummaryBody(text);
    if (!isUsableSummary(summary)) return;
    try {
      const through = sdkSummaryThrough({ channel: idChannel, threadKey: input.threadKey, sessionId, jsonlPath, ...(keptFrom !== undefined ? { keptFrom } : {}) });
      if (through !== undefined) saveSdkSummary({ threadKey: input.threadKey, sessionId, summary, through });
      console.log(
        `[claude-compact] ${input.threadKey} 압축 요약 ${summary.length}자 — ` +
          (through === undefined ? "남긴 구간을 세션 파일에서 찾지 못해 공용 요약으로 저장하지 않음" : `공용 요약으로 저장(기록 ${through}까지)`),
      );
    } catch (e) {
      console.warn(`[claude-compact] ${input.threadKey} 압축 요약 저장 실패(턴은 계속) — ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  /**
   * 새 압축 시작을 봤다(`PreCompact`·`status:"compacting"` 공용, R6b) — 실패 중복 기준을 비우고, 첫 result 뒤 · 우리 uuid 확인
   *  전이면 자동 턴일 수 있어 누구 것인지 모른다고 표시한다(#47). 반환 = 이 시작으로 구간을 열어도 되나(여는 것은 Pre 만).
   */
  const noteCompactStart = (): boolean => {
    compactText = undefined;
    compactKept = undefined;
    compactCounted = false;
    compactLastFailure = undefined; // 새 시작을 봤다 — 그 뒤 실패는 앞 실패의 중복이 아니다(숨기지 않는다).
    if (!turnResultSeen) return true;
    compactForeignSeen = true;
    return false;
  };
  /** 지금 온 성공·실패 신호를 열린 우리 구간에 붙일 수 없나(위 ★첫 result 뒤 규칙). */
  const compactSignalUnowned = (): boolean => compactForeignSeen || (turnResultSeen && compactStartedAt === null);
  /** 이 턴이 끝났다(finally) — 그 뒤 도착한 압축 훅은 이 턴 것이 아니다. */
  let compactTurnClosed = false;
  /** resume 폴백으로 버린 시도의 세션 — 그 세션에서 늦게 온 압축 훅은 새 시도에 섞지 않는다. */
  const retiredCompactSessions = new Set<string>();
  const isForeignCompactHook = (hookInput: unknown): boolean => {
    const sid = (hookInput as { session_id?: unknown } | undefined)?.session_id;
    return compactTurnClosed || (typeof sid === "string" && retiredCompactSessions.has(sid));
  };
  /** 끝 발행 — 유일한 자리. 시작을 못 봤으면(`startedAt` null) 경과를 싣지 않는다. */
  const publishCompactEnd = (
    end:
      | { kind: "compacted"; summaryChars?: number }
      | { kind: "failed"; reason: string }
      | { kind: "ended" },
    startedAt: number | null,
    at: number = Date.now(),
  ): void => {
    compactLastEnd = end.kind;
    compactLastFailure = end.kind === "failed" ? end.reason : undefined;
    // SDK 가 이 대화를 실제로 접었다 — 압축 전 측정은 지금 맥락이 아니다(«현재 세션 컨텍스트» 무효화, 이력 요약 저장과 같은 함수).
    //  이 요청이 정상으로 끝나면 저장 뒤 새 측정이 들어오고, 실패·취소면 «미측정» 이 남는다. 실패·끝남(결과 모름)은 무효화하지 않는다.
    if (end.kind === "compacted") {
      invalidateSessionContext(input.threadKey);
      countCompaction();
    } else if (end.kind === "ended") gauge.unsure(); // 됐는지 모른다 — 횟수를 정확하다고 말하지 않는다
    try {
      const base = { threadKey: input.threadKey, adapter: "claude" as const };
      const elapsed = startedAt !== null ? { elapsedMs: at - startedAt } : {};
      getEventBus().publish(
        end.kind === "compacted"
          ? {
              type: "llm.compacted",
              ts: Date.now(),
              payload: {
                ...base,
                ...(end.summaryChars !== undefined ? { summaryChars: end.summaryChars } : {}),
                ...elapsed,
              },
            }
          : end.kind === "failed"
            ? { type: "llm.compact_failed", ts: Date.now(), payload: { ...base, reason: end.reason } }
            : { type: "llm.compacting_ended", ts: Date.now(), payload: { ...base, ...elapsed } },
      );
    } catch {
      /* 관측 발행 실패가 턴을 무르지 않는다(원칙 3). */
    }
  };
  /** 열린 구간을 닫는다 — 성공을 알았으면 성공, 아니면 결과 모름. */
  const closeCompaction = (): void => {
    if (compactStartedAt === null) return;
    // ★상태를 먼저 지운다 — 발행이 던져도 다음 끝 판정에 남지 않는다(레드팀 O3).
    const startedAt = compactStartedAt;
    const ok = compactSuccess;
    compactStartedAt = null;
    compactSuccess = undefined;
    publishCompactEnd(ok !== undefined ? { kind: "compacted", summaryChars: ok.summaryChars } : { kind: "ended" }, startedAt, ok?.at);
  };
  /** 성공 신호(셋 중 무엇이든). 열린 구간이면 모아 두고, 시작을 못 본 `PostCompact` 는 종전처럼 바로 성공을 알린다. */
  const noteCompactSuccess = (summaryChars?: number, fromPost = false): void => {
    if (compactSignalUnowned()) return; // 누구 것인지 모르는 성공은 붙이지 않는다
    if (compactStartedAt !== null) {
      compactSuccess = { at: compactSuccess?.at ?? Date.now(), summaryChars: summaryChars ?? compactSuccess?.summaryChars };
    } else if (fromPost && compactLastEnd === undefined) {
      publishCompactEnd({ kind: "compacted", summaryChars }, null);
    }
  };
  /** SDK 가 명시한 실패 — 모아 둔 성공보다 이기고, 열린 구간이 없어도 숨기지 않는다. */
  const failCompaction = (reason: string): void => {
    // 누구 것인지 모르는 실패 — 우리 구간은 결과 모름으로 닫고, 실패는 시작 없는 실패로 숨기지 않고 낸다.
    if (compactSignalUnowned()) closeCompaction();
    const startedAt = compactStartedAt;
    // 같은 실패의 중복(사유까지 같고 그 사이 재개·새 시작·재시도 없음). 구간을 연 시작이 기준을 비우므로 열린 구간의 실패는 걸리지 않는다.
    if (compactLastFailure === reason) return;
    compactStartedAt = null;
    compactSuccess = undefined;
    publishCompactEnd({ kind: "failed", reason }, startedAt);
  };
  /** status·compact_boundary 메시지의 압축 신호 — 턴 안(메시지 분기)과 첫 result 뒤(턴 경계) 두 자리가 같이 쓴다. */
  const onCompactMessage = (msg: { subtype?: unknown; status?: unknown; compact_result?: unknown; compact_error?: unknown; compact_metadata?: SDKCompactBoundaryMessage["compact_metadata"] }): void => {
    // 새 압축 시도가 시작됐다 — Pre 와 같은 판단(구간은 열지 않는다). 미리 만든 요약을 재사용하는 압축은 훅 없이 이 상태만 낸다(R6b).
    if (msg.status === "compacting") noteCompactStart();
    // 압축이 대화에 경계를 남겼다 = 성공했다(#47) — `status` 성공과 같은 처리.
    if (msg.subtype === "compact_boundary") {
      if (!compactSignalUnowned()) {
        const m = msg.compact_metadata;
        compactKept = { from: m?.preserved_messages?.uuids[0] ?? m?.preserved_segment?.head_uuid };
        shareCompactSummary();
        // 훅 없는 압축(미리 만든 요약 재사용)은 구간이 안 열려 끝 발행이 없다 — SDK 가 남긴 경계가 확정 신호라 여기서 센다.
        if (compactStartedAt === null) countCompaction();
      }
      return noteCompactSuccess();
    }
    const st = msg;
    if (st.compact_result === "failed") {
      failCompaction(
        typeof st.compact_error === "string" && st.compact_error !== ""
          ? st.compact_error
          : translate("srv.compact.failedNoReason"),
      );
    } else if (st.compact_result === "success") {
      noteCompactSuccess();
    }
  };
  const hooksOption: Options["hooks"] = {
    PreToolUse: [
      {
        hooks: [
          async (rawInput) => {
            const hookInput = rawInput as PreToolUseHookInput;
            noteActualEffort(hookInput);
            // 결함 B 수정(2026-07-24) — formatToolBlock 에도 정규화값 재사용(아래
            // runPreToolUseHooks 와 동일 값). RAW `mcp__file_ops__Read` 를 그대로
            // 넘기면 codex/openai(`⛔ Tool \`Read\` blocked...`)와 바이트 불일치 →
            // #2(멀티 LLM 대칭) 위반(계약 §2/§4-3).
            const normalizedToolName = normalizeToolName(hookInput.tool_name);
            // ★**dispatch 직전 표시** (2026-09-14, `replay-safety.ts`). SDK 의 PreToolUse 는
            //  빌트인(Read/Bash…)과 MCP 도구가 **함께** 지나는 자리라 여기가 choke point 다.
            //  ★차단(`pre.block`)되면 실행이 없으므로 **표시하지 않는다** — 아래에서 차단이
            //   확정된 뒤에 찍는 게 아니라, 여기선 «실행으로 간다» 가 정해진 뒤에 찍는다.
            const pre = await runPreToolUseHooks({
              toolName: normalizedToolName,
              toolInput: (hookInput.tool_input ?? {}) as Record<
                string,
                unknown
              >,
              cwd,
              channel: input.channel,
              threadKey: input.threadKey,
            });
            if (!pre.block) {
              // 통과 = 실행으로 간다 → 여기서 표시한다(성공 후가 아니라 **직전**).
              // ★**외부 MCP 는 이름으로 안전을 추정하지 않는다** (2026-09-15 아스트라 지적).
              //  `normalizeToolName` 이 `mcp__<서버>__` 접두사를 떼므로 **원시 이름**으로
              //  출처를 본다 — 서드파티가 `get_*` 로 이름 지으면 부작용이 있어도 안전으로
              //  분류돼 폴백 때 두 번 실행됐다. 판정 자체는 `replay-safety` 한 곳이다.
              markToolDispatch(
                input.replay,
                normalizedToolName,
                isReplaySafeTool({
                  external: externalMcpServerNames.has(
                    mcpServerOf(hookInput.tool_name) ?? "",
                  ),
                  readOnlyByName: isReadOnlyTool(normalizedToolName),
                }),
              );
              return {};
            }
            // SDK deny 반환 — hookSpecificOutput.permissionDecision:"deny" (coreTypes.d.ts
            // SyncHookJSONOutput). 도구는 실행되지 않고 모델은 reason 을 tool_result 로 받는다.
            return {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: formatToolBlock(
                  normalizedToolName,
                  pre.blockReason,
                ),
              },
            };
          },
        ],
      },
    ] satisfies HookCallbackMatcher[],
    PostToolUse: [
      {
        hooks: [
          async (rawInput) => {
            const hookInput = rawInput as PostToolUseHookInput;
            // 관찰 전용(계약 §1.2) — 반환 무시, 도구 결과 확정을 지연시키지 않는다.
            void runPostToolUseHooks({
              toolName: normalizeToolName(hookInput.tool_name),
              toolInput: (hookInput.tool_input ?? {}) as Record<
                string,
                unknown
              >,
              toolResponse:
                typeof hookInput.tool_response === "string"
                  ? hookInput.tool_response
                  : JSON.stringify(hookInput.tool_response ?? ""),
              cwd,
              channel: input.channel,
              threadKey: input.threadKey,
            });
            return {};
          },
        ],
      },
    ] satisfies HookCallbackMatcher[],
    // 도구를 안 쓴 답도 실제 강도를 알게 — 관찰만(빈 객체 = 종료를 막지 않는다).
    Stop: [
      {
        hooks: [
          async (hookInput) => {
            noteActualEffort(hookInput);
            return {};
          },
        ],
      },
    ] satisfies HookCallbackMatcher[],
    // ★압축 직전 알림 (2026-08-10) — "압축이 오래 걸리는데 뭘 하는지 모르겠다" 가 출발점.
    //  claude 는 SDK 가 자체 압축해서 우리 코드에 압축 로직이 없고, 그동안 사용자는
    //  스피너만 보며 기다렸다. SDK 훅 `PreCompact` 가 정확히 그 시점을 준다.
    //  codex(`openai-codex-oauth-history.ts` 폴드 직전)와 **같은 이벤트**를 내므로
    //  소비처(대시보드)는 하나뿐이다 — 어댑터별 분기 0(#2 멀티 LLM 대칭).
    //  관찰 전용: 빈 객체를 돌려줘 압축을 막지도 바꾸지도 않는다.
    PreCompact: [
      {
        hooks: [
          async (hookInput: unknown) => {
            if (isForeignCompactHook(hookInput)) return {};
            if (!noteCompactStart()) return {};
            // 앞 구간이 열려 있으면 먼저 닫는다(성공을 알았으면 성공, 아니면 결과 모름) — 새 시작이 덮어 끝이 사라지지 않게.
            closeCompaction();
            compactForeignSeen = false;
            try {
              compactStartedAt = Date.now();
              compactCounted = false; // 앞 구간을 닫으며 셌더라도 이건 새 압축이다
              getEventBus().publish({
                type: "llm.compacting",
                ts: Date.now(),
                payload: { threadKey: input.threadKey, adapter: "claude" },
              });
            } catch {
              /* 관측 발행 실패가 턴을 무르지 않는다(원칙 3). */
            }
            return {};
          },
        ],
      },
    ] satisfies HookCallbackMatcher[],
    /**
     * ★**짝을 맞춘다** (2026-09-15 사용자 신고). 종전엔 `PreCompact` 만 달아 «압축 중 ⏳»
     *  을 띄우고 **끝을 말한 적이 없다** — codex 는 실패할 때만 유령이었는데 claude 는
     *  **성공해도 매번** 유령이었다(발행 실측: compacting 1건 · compacted 0건).
     * ★SDK 가 `compact_summary` 를 준다(타입 주석: *"The conversation summary produced by
     *  compaction"*). codex 가 내는 `summaryChars` 와 같은 값이라 소비처 분기 0이다.
     * ★**접힌 턴 수·글자 수는 SDK 가 안 알려준다 → 안 싣는다.** 0을 넣으면 화면이
     *  "0턴 0자를 접었다" 는 **거짓**을 말한다(헌법 §1 — 본 것과 안 본 것을 같은 말투로
     *  말하지 마라). 모르는 자리는 비우고 화면이 «모른다» 로 그린다.
     */
    PostCompact: [
      {
        hooks: [
          async (hookInput: unknown) => {
            // 성공 신호 셋 중 하나 — 길이를 아는 유일한 신호다. 닫는 것은 `closeCompaction`(#47).
            if (isForeignCompactHook(hookInput)) return {};
            const { compact_summary: summary, session_id: sessionId, transcript_path: jsonlPath } = hookInput as Partial<PostCompactHookInput>;
            if (typeof summary === "string" && typeof sessionId === "string" && typeof jsonlPath === "string" && !compactSignalUnowned()) {
              compactText = { text: summary, sessionId, jsonlPath };
              shareCompactSummary();
            }
            noteCompactSuccess(typeof summary === "string" ? summary.length : undefined, true);
            return {};
          },
        ],
      },
    ] satisfies HookCallbackMatcher[],
  };

  // 컨텍스트 조립 — 안정 조각은 시스템 프롬프트(캐시 대상), 휘발 조각은 user
  //   `<system-reminder>` (2026-07-30, splitSystemContext 주석 참조).
  // ★resume 게이트(SYSTEM_PROMPT_HASH)는 **정적 sysprompt 본문만** 해싱한다 — 아래에서
  //  systemPrompt 에 붙는 안정 스캐폴딩은 해시에 안 들어간다. AGENT.md 는 비서 자신이
  //  수시로 편집하고 스킬은 추가될 수 있는데, 그걸 해시에 넣으면 편집 한 번에 세션이
  //  끊기고 thread 전체가 재prepend 된다(값비싼 폴백). 게이트의 목적은 "작동 헌법이
  //  바뀌면 세션 무효화" 이고, 스캐폴딩은 매 턴 최신값이 새로 실리므로 stale 이 없다.
  const agent = readAgent();
  const agentWarn = agentSizeWarning(agent);
  // leanMemory (2026-06-15, architect §2c I-5) — claude-as-child 경로의 메모리 생략.
  // (claude 가 부모로 SDK Task child 를 돌리는 경로는 부모 retrieveContext 가 child
  // prompt 에 애초 안 들어가 구조적으로 lean — 별도 처리 불요. 보고 참조.)
  // persona(SYSTEM.md/AGENT.md) 는 불가침(I-4) — 아래 systemContextParts 의 system/agent
  // 는 그대로. codex/openai 와 동형(I-2).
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

  // 스킬 인덱스 — codex 어댑터와 동일하게 전체 deduped (home/project/plugin).
  // 격리 모드라 SDK 가 .claude/skills 를 자동 발견하지 않으므로 이 prepend 가
  // LLM 이 스킬 존재를 아는 유일 경로. dedupe 기본값(true): 동일 이름은
  // project > plugin > user 우선 1개만 → invoke_skill 의 fetch 우선순위와 일치
  // (인덱스↔실행 단일 진실).
  const skills = await discoverSkills(cwd);
  const skillIndex = formatSkillIndex(skills, turnKindOf(input));

  // 서브에이전트 인덱스 — 세 어댑터 동일 노출(LLM 이 에이전트 존재를 알게).
  // depth 0 turn 만 (위 discoveredAgents 재사용 — 중복 fs walk 0).
  // ★어댑터 전용 힌트를 제거했다 (2026-08-08). 종전엔 claude 에만 "`Task` 도구로 위임하세요
  //  (subagent_type 에 …)" 를 주입했다 — 그 근거였던 "claude 는 spawn_agent 이 없다(codex
  //  전용)" 가 **더는 참이 아니고**(depth 0 에 등록된다), 무엇보다 그 도구를 이제 차단한다.
  //  즉 **우리 프롬프트가 막아놓은 도구를 가리키고** 있었다 — 라이브 실측에서 첫 위임이
  //  `subagent_type:"Explore"` 로 와 검증 에러가 난 게 모델 습관이 아니라 **이 문장 탓**이다.
  //  기본 힌트(`spawn_agent({name, prompt})`)로 되돌리면 셋이 같은 문장을 쓴다(분기 0).
  const agentIndex = formatAgentIndex(discoveredAgents);

  // 모델 프로파일 인지 — depth 0 turn 만 (agentIndex 와 동일 게이트: 서브에이전트/매니저를
  // 구성하는 최상위 turn 에서만 필요). settings.json 프로파일 부재/오류 시 ""(graceful).
  const modelProfiles = depth === 0 ? formatModelProfiles(cwd) : "";

  // 현재 대화 컨텍스트 — 비서가 dest_channel/dest_target 을 정확히 알게.
  const convoContext = formatConversationContext(input);

  // 멀티모달 V1 — 현재 turn 첨부 placeholder (경로+메타). 미지정/빈 배열 → "" (회귀 0).
  const attachmentBlock = formatAttachments(input.attachments);

  // SYSTEM.md(작동 헌법) — 매 turn 최상단 (on-demand Read 아님, 2026-05-27). codex parity.
  const system = readSystem();
  // 환경 자기인지(env 블록, runtime-env.ts) — depth 게이트 없음(전 depth, 계약 §1.4).
  // 서브에이전트/매니저도 Bash 를 쓰고 플랫폼을 알아야 하므로 child turn 에도 간다.
  const env = formatEnvContext({ cwd });
  // 시스템 컨텍스트(매 turn 주입 스캐폴딩) ↔ 사용자 turn 분리 (2026-05-28 딴소리 fix).
  //  스캐폴딩 = SYSTEM.md·env·AGENT.md·hint·대화컨텍스트·foreign delta·메모리·스킬·에이전트.
  //  사용자 turn = 첨부 블록 + 실제 입력 텍스트 (구분선으로 명시 분리 — assembleUserPrompt).
  // 중립 override(게이트웨이) 지정 시 tiguclaw context prefix(SYSTEM.md·AGENT.md·메모리·스킬…)를
  // 통째로 스킵 — 앱 호출에 비서 페르소나·컨텍스트 누수 0.
  const { stable: stableContext, volatileParts, stableSlots } =
    input.systemPromptOverride !== undefined
      ? { stable: "", volatileParts: [] as string[], stableSlots: [] as Array<{ key: string; text: string }> }
      : splitSystemContext({
          system,
          env,
          agent,
          agentWarn,
          convoContext,
          foreignDelta: foreignDeltaBlock, // (C) cross-adapter — foreign(codex) delta (resume 못 보는 turn).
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
  let promptWithMemory = assembleUserPrompt(volatileParts, userTurnParts);
  /**
   * **resume 이 죽었을 때 쓰는 프롬프트** — 스레드 **전체**를 다시 싣는다.
   *
   * ★★이게 없으면 fresh 재시도가 «이어가는» 게 아니라 **빈 채로 다시 시작**한다
   *  (2026-09-19, 사용자 지적). 종전 코드는 `resume` 만 떼고 **같은 프롬프트**를 다시
   *  썼는데, 그 프롬프트는 «resume 이 옛 턴을 재생한다» 는 전제로 만들어져 **기록 주입이
   *  0** 이다. 모델은 처음 보는 사람처럼 답한다.
   * ★클로드 내부 세션이 사라진 것 자체는 문제가 아니다 — **우리 기록으로 다시 잇는 것**이
   *  요구사항이고, 그 길은 원래 있었다(`resumable === false` 면 스레드 전체가 prepend 된다).
   *  여기서는 그 길을 **이 턴에** 쓰게 한다.
   * ★`foreignDelta` 는 **user 채널**(휘발)이라 시스템 채널은 안 바뀐다 — 재조립 범위가 좁다.
   */
  const rebuildPromptWithFullHistory = (): string => {
    const full = formatForeignDelta(threadTurnsForRebuild);
    if (full === "" || input.systemPromptOverride !== undefined) return promptWithMemory;
    const again = splitSystemContext({
      system,
      env,
      agent,
      agentWarn,
      convoContext,
      foreignDelta: full,
      memoryIndex,
      memorySnippet,
      skillIndex,
      agentIndex,
      modelProfiles,
      roleSource: input,
    });
    return assembleUserPrompt(again.volatileParts, userTurnParts);
  };
  // 중립 override(게이트웨이) 지정 시 그 값이 시스템 프롬프트 — tiguclaw 작동헌법 대체.
  const systemChannel =
    input.systemPromptOverride ??
    composeSystemChannel(SYSTEM_PROMPT, stableContext);
  // ★**프리픽스 지문** (2026-09-24) — Codex 엔 있고 Claude 엔 없던 것. 같은 스레드·같은 모델의
  //  후속 턴이 앞 40,695 토큰만 재사용하는 일이 잦았는데(09-23 실측), 무엇이 바뀌었는지 로그로
  //  가를 수 없었다. 사다리(몇 자에서 갈렸나) + **슬롯 이름**(어느 조각이) + 실제 도구 목록 변화를
  //  `system/init` 에서 한 줄로 남긴다. 원문·키는 안 남긴다. 판정은 공용(`prefix-fingerprint.ts`).
  const prefixKey = `claude|${input.threadKey}`;
  const sysFp = prefixFingerprint(systemChannel);
  const sysFpNote = describeFingerprint(sysFp, rememberFingerprint(prefixKey, sysFp));
  const sysSlots = slotHashes([
    ...(input.systemPromptOverride !== undefined
      ? [{ key: "override", text: input.systemPromptOverride }]
      : [{ key: "sysprompt", text: SYSTEM_PROMPT }]),
    ...stableSlots,
  ]);
  const sysSlotNote = describeSlotChange(sysSlots, rememberSlotHashes(prefixKey, sysSlots));
  let prefixLogged = false;

  const options: Options = {
    // 작동헌법 + 안정 스캐폴딩 (위에서 조립). override 시 그 값이 전부 대체.
    systemPrompt: { type: "custom", prompt: systemChannel, snapshot: false },
    permissionMode: "bypassPermissions",
    // 원격 MCP 헤더 값(위 `externalHandoff`) — 없으면 SDK 기본(이 프로세스 환경)을 그대로 쓴다.
    ...(Object.keys(externalHandoff.env).length > 0
      ? { env: { ...(Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))), ...externalHandoff.env } }
      : {}),
    // ★«빠름» — codex 와 **같은 중립 신호**(`input.speed`)를 이 백엔드의 낱말로 옮긴다
    //  (2026-09-11). v0.52.0 이 계약·파서·화면·codex 번역까지 내보내고 **이 한 줄만**
    //  빠뜨려서, 같은 설정이 어댑터마다 다르게 굴렀다([[feedback_every_feature_llm_agnostic]]).
    //  적용 단위는 codex 와 동일하게 **풀 원소**다 — 프로파일 안에서 모델마다 따로 켠다.
    // ★`settings` 는 «flag settings» 층에 **얹는다**(사용자 settings.json 을 대체하지 않는다).
    //  실측: `fastMode` 만 담은 객체를 넘겨도 모델·권한 등 나머지가 안 깨졌다.
    // ★실측(격리 프로브, 2026-09-11) — **끝까지 확인했다**:
    //     미지정                          → off · 사유 sdk_opt_in_required
    //     settings.fastMode (추가사용량 off) → off · 사유 extra_usage_disabled
    //     settings.fastMode (추가사용량 on)  → **on · 사유 없음**
    //  «사유 없음» 은 SDK 정의상 «아무것도 안 막는다» 다. 즉 이 한 줄이 구독 OAuth 경로에서
    //  실제로 켠다 — 장벽은 계정의 추가 사용량 하나뿐이었고 그 뒤엔 아무것도 없었다.
    //  그래도 아래에서 **사유를 로그에 남긴다**: 계정 설정은 사용자마다 다르고, 꺼져 있으면
    //  «적었는데 왜 안 빨라지지» 를 답할 길이 그것뿐이다.
    // ★자동 압축 창(위 `autoCompactWindow`)도 **같은 `settings` 객체**에 합친다(2026-11-28) — 따로 펼치면
    //  뒤 것이 앞 것을 덮는다. Claude 자동 기억과 계정 커넥터를 끄는 값도 여기 늘 실린다(2026-12-30).
    ...claudeFlagSettings(input.speed, autoCompactWindow),
    abortController: effectiveAc,
    // AskUserQuestion 차단(2026-07-17) — claude 전용 SDK 네이티브 도구. tiguclaw 인터랙티브
    // 선택지는 자체 prompt_options(prompt.options 이벤트)만 렌더(축1, 2026-06-25) — 네이티브로
    // 새면 대시보드/텔레그램이 옵션을 못 그려 질문만 뜨고 응답 불가(대기 고아). 어댑터-지역
    // 차단(codex/openai 는 이 도구 자체가 없어 무영향 = #2 parity, 공유 DISALLOWED_TOOLS 정책은
    // 무편집). SDK 문서 도구명 정확 매칭(coreTypes.d.ts 네이티브 도구 목록).
    // ★SDK 네이티브 서브에이전트 차단(2026-08-08) — 팬아웃을 우리 루프(spawn_agent)로 일원화.
    //  같은 능력에 길이 둘이었고 SDK 쪽은 우리 계약을 **하나도** 못 지켰다:
    //   ①관측 0 — 0.3 의 Agent 는 "Async agent launched successfully" 라는 **발사 확인증**을
    //     tool_result 로 즉시 준다. 우리는 그걸 최종 결과로 받아 잡을 0초에 닫았다(실측
    //     10건 중 9건 0초·1건은 확인증 미도착으로 6분 뒤 실패). 대시보드엔 스쳐 지나는
    //     카드만 남고, 진짜 완료(`system/task_notification`)는 로그로만 흘렀다.
    //   ②스티어·취소 불가 — per-Task abort 가 없어 취소가 **부모 턴 전체**를 끊는다.
    //   ③claude 전용 — codex/openai 엔 이 도구가 없다(원칙 2 위반). 게다가 이 경로는
    //     모델 프로파일을 opus/sonnet/haiku 로 **납작하게 투영**해 풀·폴백을 잃는다.
    //   ④손자가 열린다 — 이 배열은 **깊이 무관**이라 자식도 Agent 를 들고 있었다. "손자
    //     금지는 하드" 가 claude 경로에서만 소프트였다(프로브로 실측: 자식이 Agent 호출 성공).
    //  실측(프로브 6케이스): disallow 는 빌트인에 확실히 먹고, 모델은 **스스로 spawn_agent 을
    //  찾아 썼다**("막으면 인라인으로 도망간다"는 걱정은 일어나지 않았다).
    disallowedTools: withSdkSubagentsBlocked([
      ...DISALLOWED_TOOLS,
      "AskUserQuestion",
      // CLI 자체 MCP 로그인 도구 — 로그인은 `login_mcp_server` 한 길(`cliOwnAuthToolNames` 주석).
      ...cliOwnAuthToolNames(Object.keys(externalMcpServers ?? {})),
      // ★SDK 빌트인 셸·검색 차단 — 위 file-ops 가 대체한다. 이름을 여기 다시 적지 않고
      //  **정의점에서 가져온다**(손으로 관리하는 목록 금지). 파일 도구는 안 막는다 —
      //  우리 Read 가 PDF 를 못 줘서(MCP 콘텐츠 타입 한계) 막으면 능력 손실이다.
      ...SHELL_TOOL_NAMES,
      ...SEARCH_TOOL_NAMES,
      // ★할일도 우리 도구로 일원화 (2026-08-14) — 이름은 정의점(todo-mcp)에서 가져온다.
      //  근거·실측은 그 상수 주석에. 막지 않으면 두 도구가 공존해 계획이 갈린다.
      ...SDK_TODO_TOOL_NAMES,
      ...SDK_SKILL_TOOL_NAMES,
      // ★스킬도 우리 것으로 일원화 — 이름은 정의점(skill-registry)에서. 근거는 그 상수 주석에.
      //  대체 제공은 위 `skills: createSkillInvokeMcpServer(...)`(일반 경로 등록) 이다.
      // ★tiguclaw 에서 동작하지 않거나 거짓 약속이 되는 CC 작업 흐름용 빌트인 — 근거·실측은 그 상수 주석에(~19K 토큰/호출).
      ...SDK_UNUSABLE_TOOL_NAMES,
    ]),
    // 델타 스트리밍 파리티(2026-07-17) — 미설정 시 SDK 는 *완성된* assistant 텍스트 블록만
    // 발행해 토큰이 한꺼번에 뜬다(codex SSE output_text.delta 대비 파리티 갭). true 로 켜면
    // SDKPartialAssistantMessage(type:"stream_event")가 함께 오고, 아래 메시지 루프가
    // content_block_delta/text_delta 를 즉시 deltaStream.push (이중발행 방지는 완성 블록
    // 분기에서 receivedPartialText 가드로 처리).
    includePartialMessages: true,
    persistSession: true,
    cwd,
    hooks: hooksOption,
    // lean(toolsNone) child 는 SDK 빌트인 도구도 0 (`tools: []` = disable all built-ins).
    ...(toolsNone ? { tools: [] as string[] } : {}),
    // facade 가 provider:model 에서 추출해 주입. 미지정 시 SDK 디폴트.
    ...(input.model !== undefined ? { model: input.model } : {}),
    // ★추론 강도 — **사용자가 명시했을 때만** 보낸다 (2026-08-14).
    //
    //  기준은 "정품 클라이언트와 같은가" 다(사용자 정리). codex 는 정품 CLI 가 카탈로그의
    //  `default_reasoning_level` 을 **명시해서** 보내는데 우리는 안 보내 백엔드 기본으로
    //  갈렸다 — 그래서 맞춰야 했다. claude 는 정품(Claude Code)도 이 SDK 를 쓰고 그냥
    //  기본으로 도니, **안 보내는 것이 이미 같은 것**이다. 그래서 기본값을 만들지 않는다.
    //
    //  그럼에도 손잡이는 양쪽에 있어야 한다 — `models.reasoning` 이 codex 에만 먹히면
    //  "설정을 적었는데 어댑터를 바꾸니 무시된다" 가 되고, 그건 원칙 #2("모든 기능 LLM
    //  무관") 위반이다. 무관해야 하는 건 *의도*(얼마나 깊이 생각할까)지 배선이 아니다.
    //
    //  ★codex 와 **같은 함수**를 쓴다(resolveReasoningEffort): 카탈로그에 anthropic
    //   기본값이 없으므로 자연히 "덮어쓰기가 있을 때만" 이 된다 — 같은 판단을 두 곳에
    //   따로 적지 않는다. SDK 유효값은 low|medium|high|xhigh|max.
    ...(((): Record<string, unknown> => {
      // ★프로파일이 정했으면 그것이 이긴다 (2026-08-24) — 좁은 것이 넓은 것을 덮는다.
      //  순서: 풀 원소(input.reasoning) > models.reasoning(전역) > 카탈로그 기본.
      const e = claudeEffort;
      // ★유효값 목록을 우리가 들고 있지 않다(codex 와 같은 규칙) — 지원 등급은 벤더가
      //  모델마다 늘리고(xhigh·max 가 그렇게 왔다), 우리가 흉내 낸 목록은 **새 등급이
      //  나올 때 멀쩡한 값을 막는다**. 문자열 그대로 넘기고 판정은 API 에 맡긴다.
      //  그래서 SDK 의 좁은 union 대신 느슨한 형태로 펼친다.
      return e === undefined ? {} : { effort: e };
    })()),
    // ★도구 노출 정책은 **여기 한 곳**에서 건다 (2026-08-15) — 우리 것·사용자 플러그인은
    //  펼치고(접히면 ToolSearch 왕복이 생긴다), 외부 stdio/http 서버의 `alwaysLoad` 는
    //  떼어낸다(켜면 매 턴 연결까지 최대 5초 막힌다). 생성부 20곳에 손으로 붙이던 것을
    //  소비 경계로 옮겨, 레포 밖 생산자까지 자동으로 덮는다.
    mcpServers: applyToolLoadPolicy({
      ...mcpServersWithPlugins,
      ...externalMcpServers,
      // ★셸을 우리 도구로 일원화 (2026-08-09). SDK 빌트인 Bash 는 서브프로세스 안에서 돌아
      //  데몬이 출력을 못 쥔다 → 대시보드 잡카드에 **출력이 안 뜬다**(카드는 뜬다).
      //  우리 MCP Bash 는 `BG_SHELLS` 에 적재하고 `shell.*` 를 발행하므로 비소비 tail·kill·
      //  관측이 codex 와 **같은 경로**가 된다. 파일 도구는 안 건드린다(위 shellsOnly 주석).
      ...(toolsNone
        ? {}
        : {
            "file-ops": createFileOpsMcpServer(input.cwd, input.threadKey, {
              shellsOnly: true,
              // 턴 중단(/stop·유휴 타임아웃)이 셸 도구의 기다림까지 닿게 — codex·openai 와 같은 신호(적대 검토 F3).
              abortSignal: effectiveAc.signal,
            }),
            // 할일 — codex·openai 와 **같은 도구**(같은 이벤트·같은 카드). 위 disallow 와 한 쌍:
            // 빌트인을 막았으면 대체를 반드시 줘야 능력이 준다(원칙 1 슈퍼셋).
            todo: createTodoMcpServer(input.threadKey),
            // 할일 — codex·openai 와 **같은 도구**(같은 이벤트·같은 카드). 위 disallow 와 한 쌍:
            // 빌트인을 막았으면 대체를 반드시 줘야 능력이 준다(원칙 1 슈퍼셋).
          }),
      ...(toolsNone
        ? {}
        : {
            "find-capabilities": createFindCapabilitiesMcpServer(
              capabilityActiveNames,
              "`spawn_agent({name, prompt})` 도구로 실행하세요 (다른 프로젝트/병렬 위임은 `path` 로)",
              input.extraMcpServers,
              skillScope,
            ),
          }),
    }),
    ...(resumable ? { resume: prior.claudeSessionId } : {}),
  };
  // 압축 창을 **실제로 실은 때만** 한 줄 — 옵션에서 읽는다(계산값을 찍으면 싣지 못한 턴도 «적용» 으로 남는다).
  const sentCompactWindow = (options.settings as { autoCompactWindow?: unknown } | undefined)?.autoCompactWindow;
  if (sentCompactWindow !== undefined) {
    const origin = compact?.source === "default" ? `models.autoCompactWindow; models.limits.${compact.key} unset` : `models.limits.${compact?.key ?? "?"}`;
    console.log(`[claude] autoCompactWindow=${String(sentCompactWindow)} (${origin}) thread=${input.threadKey}`);
  }

  // resume 세션 부재/손상은 SDK 가 "process exited with code 1" 로 종료시킨다 →
  // resume 없이 fresh 세션으로 1회 graceful 폴백 (본질 수정: 마이그레이션·세션 만료·
  // cwd 변경에도 턴이 안 죽게). model 거부는 별도 표면(is_error throw)이라 무간섭.
  /**
 * SDK 가 Claude Code 실행기를 못 찾았나 — **문구로 판정한다**(상류가 타입을 안 준다).
 *
 * ★두 형태를 다 본다: 파일 자체가 없을 때와, 있는데 못 띄울 때(예: musl/glibc 불일치).
 *  사용자에게 필요한 조치가 같으므로(=설치가 온전한가) 한 갈래로 묶는다.
 */
const isClaudeExecutableMissing = (e: unknown): boolean => {
  const m = e instanceof Error ? e.message : String(e);
  return /Claude Code (executable|native binary) (not found|at .* exists but failed to launch)/i.test(m);
};

/**
   * **resume 이 살아 있지 않다** — 그러면 fresh 로 한 번 다시 돈다.
   *
   * ★★**문구 하나에 묶여 있었다** (2026-09-19, 집 Windows 실사고). 종전엔
   *  `process exited with code 1` 만 봤는데, 세션 jsonl 이 없어지면 SDK 는 **다른 문장**을
   *  낸다: `No conversation found with session ID: <uuid>`. 그러면 이 술어가 못 알아보고
   *  **복구가 안 돌아** 원본 오류가 사용자에게 그대로 나간다 — 그리고 그 스레드는 매 턴
   *  같은 resume 을 재생하므로 **영구 실패**가 된다(사용자는 대화를 통째로 잃는다).
   * ★[[feedback_hand_maintained_lists]] 의 그 모양이다 — 목록이 하나짜리였을 뿐이다.
   *  그래서 «이 문장» 이 아니라 **«resume 이 못 쓰는 상태» 라는 부류**로 넓힌다.
   * ★반대 방향도 지킨다: 여기 걸리면 **원 요청을 처음부터 다시** 돌리므로, 부작용이 이미
   *  시작된 뒤에는 호출부가 따로 막는다(아래 `canReplay`). 넓힌다고 그 가드가 약해지지 않는다.
   */
  const isResumeProcessFailure = (e: unknown): boolean =>
    e instanceof Error &&
    (/process exited with code 1/i.test(e.message) ||
      /no conversation found/i.test(e.message) ||
      /session .*(not found|does not exist)/i.test(e.message));
  // 처리불가 이미지 등 재생 불가한 turn 이 resume jsonl 에 박히는 400 — 그대로 두면 이후 모든
  // turn 이 그 resume 을 재생하며 영구 실패(스레드 오염). 감지 시 resume 만 무효화(아래) 하면
  // 다음 turn(풀의 다음 모델·또는 다음 사용자 turn)이 fresh+prepend 로 자가치유.
  // [[project_bad_image_poisons_claude_resume]]
  const isUnprocessableImage = (e: unknown): boolean =>
    e instanceof Error &&
    /API Error: 400/i.test(e.message) &&
    /invalid_request_error/i.test(e.message) &&
    /\bimage\b/i.test(e.message);
  /**
   * ★**턴 경계 가드** — 첫 `result` 이후 도착분은 *이 턴의 답이 아니다* (2026-08-06 실사고).
   *
   * SDK 0.3 은 한 스트림에 **여러 턴**을 실을 수 있다. 블로킹 도구를 백그라운드로 돌리면
   * 턴이 즉시 이어지고(`backgroundTasks()`), 그 작업이 끝나면 `system/task_notification`
   * (status: completed|failed|**stopped**)을 내는데 **그 알림이 새 턴을 시작시킨다**
   * (`system/init` 재발화). 0.1 엔 없던 동작이라 우리 루프는 그걸 같은 턴으로 먹었다.
   *
   * 실측(2026-08-06 14:59, 외부 설치본 대시보드 세션): 사용자 입력은 14:36 이 마지막인데
   *  - 14:59:44 result/success  ← 진짜 답변(작업 요약)
   *  - 14:59:45 task_notification → system/init  ← 알림이 새 턴 개시
   *  - 14:59:56 result/success  ← "알겠습니다. 멈추겠습니다"(알림에 대한 대답)
   * 결과 ①두 턴 텍스트가 한 답변으로 이어붙어 화면에 나갔고(`…알려드리겠습니다.Unity MCP는…`)
   *      ②`resultText` 가 **대입**이라 첫 result 본문이 마지막 것으로 덮였다 —
   *        스트림 1,646자 / 확정 답변 279자. 즉 **사용자가 시키지도 않은 문장만 기록에 남았다**.
   *
   * 그래서 첫 result 에서 답을 **확정**하고, 이후 도착분은 이 답변에 섞지 않는다. 버리되
   * 조용히 버리지 않는다 — 로그·이벤트에 판정 수치와 함께 남긴다.
   *
   * ★선언이 여기 있는 이유(2026-08-11) — **아래 steering 제너레이터가 이 값을 읽어야** 한다.
   *  종전엔 한참 아래에 있었고, 제너레이터 본문이 늦게 실행된다는 *SDK 내부 동작 가정*
   *  덕분에 우연히 TDZ 를 면했다. 그 가정에 기대지 않는다.
   */
  let turnResultSeen = false;
  // 첫 result 뒤 이어 받을 턴(`framesClaimSteer`) — 우리가 steer 에 단 uuid · 앞 턴들의 확정 답 ·
  //  지금 턴이 시작된 조각 위치(이 턴의 «내용 있음» 판정과 마감이 앞 턴 조각을 세지 않게) ·
  //  이어 받던 턴이 실패했나.
  const steerUuids = new Set<string>();
  // 줄 선 입력 — 남아 있으면 result 에서 입력을 닫지 않는다(닫으면 그 턴의 훅·내장 도구가 취소된다). 근거·실측은 모듈 주석.
  const queuedSteer = createSteerQueue();
  /**
   * 이 턴이 SDK 에 **넘긴** 끼워넣기 — 턴이 실패로 끝나면(또는 resume 이 죽어 새로 시작하면) 채널에 되돌린다
   * (2026-10-09 전체 적대 검토 P3). `stream()` 은 꺼내는 순간 채널에서 지우므로, 안 되돌리면 죽은 시도 안에서
   * 사라진다 — codex·openai 의 `drain()` 과 같은 규칙. «result 뒤 되돌린» 것은 SDK 에 안 갔으니 여기 없다.
   */
  const steeringLedger = createSteeringLedger(input.steering, input.replay);
  const giveBackSteering = (): void => {
    const n = steeringLedger.giveBack();
    if (n > 0) console.warn(`[steer] ${input.threadKey} 실패·재시작한 시도가 넘긴 끼워넣기 ${n}건을 채널에 되돌림 — 다음 시도·후보·새 턴이 받는다`);
  };
  let deferredCloseTimer: NodeJS.Timeout | undefined;
  /** result 에서 닫기를 미뤘고 아직 안 닫았다 — steeringContents 가 되돌려 놓은 뒤 끝내지 말고 기다려야 한다. */
  let steeringHeldOpen = false;
  /** 열어 둔 뒤 실행기가 줄 선 입력을 하나라도 **시작**했나 — 안 했는데 줄이 비면 다 시작 전에 끝난 것(닫는다). */
  let heldTurnStarted = false;
  const clearDeferredCloseTimer = (): void => {
    if (deferredCloseTimer !== undefined) clearTimeout(deferredCloseTimer);
    deferredCloseTimer = undefined;
  };
  /** 실행기가 끝내 신호를 안 주는 경우(구버전 CLI 등)에도 턴이 매달리지 않게 — 그땐 종전대로 닫는다. */
  const DEFERRED_CLOSE_BACKSTOP_MS = steerBackstopMs;
  const closeSteering = (): void => {
    clearDeferredCloseTimer();
    steeringHeldOpen = false;
    heldTurnStarted = false;
    input.steering?.close();
  };
  /** result 마다 부른다 — 줄 선 입력이 없으면 닫고(종전 동작), 있으면 그 턴의 result 까지 열어 둔다. */
  const closeSteeringUnlessQueued = (): void => {
    if (queuedSteer.size() === 0) return closeSteering();
    steeringHeldOpen = true;
    heldTurnStarted = false;
    console.warn(
      `[claude-turn-boundary] ${input.threadKey} result 도착 — 실행기에 줄 선 입력 ${queuedSteer.size()}건이 아직 ` +
        `시작 전이라 입력을 열어 둡니다(지금 닫으면 그 턴의 훅·내장 도구가 전부 취소된다). 그 턴의 result 에서 닫습니다.`,
    );
    if (deferredCloseTimer === undefined) {
      deferredCloseTimer = setTimeout(() => {
        // ★안전장치는 «실행기가 줄 선 입력을 끝내 안 집는다» 만 덮는다 — 이미 다 집었으면(그 턴이 도는 중) 닫지 않는다.
        //  그 턴의 result 가 닫는다(적대 검토 P1: 종전엔 60초 넘는 줄 선 턴의 도구가 이 타이머로 취소됐다).
        deferredCloseTimer = undefined;
        //  줄이 빈 뒤의 닫기는 시간이 아니라 **신호**가 정한다(아래 «시작 전 종결» · 이어 받지 못한 턴의 result) —
        //  시간으로 닫으면 줄 선 턴이 첫 프레임 전에 60초 넘게 생각할 때(높은 추론 강도) 도구가 취소된다.
        if (queuedSteer.size() === 0) return;
        console.warn(
          `[claude-turn-boundary] ${input.threadKey} 줄 선 입력 ${queuedSteer.size()}건이 ` +
            `${(DEFERRED_CLOSE_BACKSTOP_MS / 1000).toFixed(1)}초 동안 시작되지 않아 입력을 닫습니다(종전 동작).`,
        );
        queuedSteer.clear();
        closeSteering();
      }, DEFERRED_CLOSE_BACKSTOP_MS);
      deferredCloseTimer.unref?.();
    }
  };
  let settledAnswer: string | undefined;
  let chunkBase = 0;
  /** 최종 답 선택 B1 의 프레임 기준점 — `chunkBase` 와 **같은 자리**에서 같이 옮긴다(이번 SDK 턴의 수명). */
  let frameBase = 0;
  let deltaBase = 0;
  let steerTurnFailed = false;

  // ── P1c mid-turn steering (ADR `2026-07-16-midturn-steering.md` §claude, Phase P1c) ──
  //
  // steering 미주입(STEERING_ENABLED off·스케줄러·매니저·서브에이전트·비대화 turn) =
  // `input.steering === undefined` → **현행 string-prompt 경로 바이트 동일**(회귀 0,
  // 하드게이트). steering 주입 시에만 async-generator prompt(streaming-input 모드)로 전환.
  //
  // ★SP-1 종료조건(SDK 소스 확정): streaming 모드는 첫 result 후 stdin 을 *안 닫는다* →
  // 제너레이터가 result 뒤 추가 user 메시지를 yield 하면 CLI 가 또 한 턴(추가 result) =
  // 응답 2개 발산. 따라서 제너레이터는 **미완 steering 이 없으면 즉시 return** 해야 단일
  // result 가 보장된다. 이 조건은 steering.stream(signal) 이 SteeringChannel.close()(턴
  // finally, P0 배선) 또는 abort 에 종료 → for-await 종료 → 제너레이터 자연 return →
  // SDK 가 stdin(endInput) close → 단일 result. (빈 steering·무한대기 0.)
  //
  // 초기 유저 메시지 = 현행 promptWithMemory(string)를 그대로 SDKUserMessage.content(string)로
  // 실어 컨텍스트 바이트 동일. steering 메시지 = s.text + 첨부 placeholder(현행 claude 첨부
  // 주입 = formatAttachments 텍스트, 초기 turn userTurnParts 와 동형). resume·hook·permission·
  // options(o)·첨부 배선은 두 경로 공통(제너레이터도 동일 options 로 query).
  const toUserMessage = (content: string): SDKUserMessage => ({
    type: "user",
    session_id: "", // streaming 모드 = CLI 가 세션 배정(SP-1 SDK-layer 스파이크 확인).
    parent_tool_use_id: null,
    message: { role: "user", content },
  });
  const buildSteeringPrompt = (
    steering: SteeringChannel,
    signal: AbortSignal,
  ): AsyncGenerator<SDKUserMessage> =>
    (async function* () {
      yield toUserMessage(promptWithMemory); // 초기 유저 메시지 — 현행 string 동일 텍스트.
      for await (const content of steeringContents({
        steering,
        signal,
        turnEnded: () => turnResultSeen,
        holdOpen: () => steeringHeldOpen,
        // 첨부 placeholder(있으면) + steer 텍스트 = 초기 turn(userTurnParts)과 동형 조립.
        // render 는 SDK 에 넘기는 그 순간에만 불린다 — 거기서 «넘긴 것» 을 적는다(되돌린 것과 섞이지 않게).
        render: (s) => {
          steeringLedger.note(s);
          return [formatAttachments(s.attachments), s.text]
            .filter((p) => p.trim() !== "")
            .join("\n\n");
        },
        onReturned: (s, requeued) => {
          console.warn(
            `[claude-turn-boundary] ${input.threadKey} 첫 result 이후 도착한 사용자 입력을 ` +
              `${requeued ? "이 턴에 넣지 않고 **되돌려 놓습니다**(buffer 회수 → 재주입)" : "채널이 닫혀 되돌릴 곳이 없어 **SDK 에 넘깁니다**(다음 턴 답을 이어 붙임)"} — ` +
              `chars=${s.raw?.length ?? s.text.length} attachments=${s.attachments?.length ?? 0}`,
          );
        },
      })) {
        const uuid = randomUUID();
        queuedSteer.sent(uuid); // 실행기가 `started` 를 알릴 때까지 «줄 선» 상태.
        steerUuids.add(uuid);
        yield { ...toUserMessage(content), uuid };
      }
      // stream 종료(close/abort) → 제너레이터 return → stdin close → 단일 result(발산 0).
    })();
  // signal = effectiveAc.signal(현행 turn abort + idle/turn 타임아웃 합성) 재사용 →
  // 턴이 abort/타임아웃돼도 steering 대기가 매달리지 않고 즉시 종료(무한대기 0).
  // ★입력 스트림은 **시도마다** 따로 끊을 수 있어야 한다 (2026-09-30 재검토 P-B). SDK 는 죽은 시도의 프롬프트
  //  이터러블을 return 하지 않는다 — 옛 제너레이터가 같은 steering 채널을 계속 기다리다 새 시도의 사용자 메시지를
  //  **먼저 꺼내** 죽은 프로세스에 쓰고(유실), 그 쓰기 예외로 effectiveAc 까지 abort 됐다. 재시도 직전에 이 신호를
  //  끊으면 `stream()` 은 꺼내기 전에 abort 를 먼저 보고 끝난다(메시지는 채널에 남아 새 시도가 받는다).
  let attemptInputAc = linkAbort(effectiveAc.signal);
  /**
   * 지금 질의를 띄운 자격의 표지 — 늦게 온 한도 이벤트를 그사이 바뀐 자격에 붙이지 않는다(`rate-limit-view.ts`). 질의를 띄울 때마다
   * **그 질의가 받는 환경**(`options.env`, 없으면 프로세스 환경 — SDK 기본)에서 잡는다(복구 재시도가 옛 환경을 복사해 띄우는 경우 포함).
   */
  let turnCredential = "";
  const buildQuery = (o: Options) => {
    turnCredential = turnCredentialKey(o.env ?? process.env);
    gauge.begin();
    return input.steering === undefined
      ? sdk({ prompt: promptWithMemory, options: o }) // 현행 경로 — 바이트 동일(회귀 0).
      : sdk({
          prompt: buildSteeringPrompt(input.steering, attemptInputAc.signal),
          options: o,
        });
  };
  let q = buildQuery(options);
  let resumeRetried = false;

  let resultText: string | undefined;
  /** 이 턴에 SDK 가 «거절» 한도 이벤트를 줬으면 풀리는 시각(epoch ms) — 실패 오류에 실어 보낸다(`withRateLimitUntil`). */
  let rateLimitRejectedUntil: number | undefined;
  let assistantTextChunks: string[] = [];
  /** 최상위 assistant 프레임(글·도구 이름·`message.id`·`uuid`) — 최종 답 선택 B1 재료(2026-11-17). 글 조각과 같은 조건으로 적재한다. */
  let answerFrames: ClaudeAnswerFrame[] = [];
  let lastSessionId: string | undefined;
  /** 이 턴의 마지막 **최상위** assistant 메시지 uuid — 메시지 지점 가지치기의 Claude 체크포인트(하위 에이전트·사이드체인 제외, 2026-10-15 설계 v2). */
  let lastAssistantUuid: string | undefined;
  /**
   * 이 턴의 답에 **실패가 섞였나**(이어 받던 턴의 에러·완료 뒤 에러 result·확정 뒤 throw) — 섞였으면 답은 그대로 전달하되 체크포인트
   *  후보(`lastMessageUuid`)를 내지 않는다(아스트라 구현 검토 1: 실패한 후속 메시지 uuid 가 완료 턴 좌표로 나갔다). 성공 지점으로
   *  되돌리는 기능은 범위 밖 — 그 답에선 갈라낼 수 없을 뿐이다.
   */
  let turnHadFailure = false;
  let lastModel: string | null = null;
  const requestUsage = createClaudeRequestUsage((r) => {
    gauge.finish(r);
    gauge.begin(); // 다음 요청은 이 뒤에 떠난다
  });
  let lastUsage:
    | {
        inputTokens: number;
        outputTokens: number;
        cachedTokens?: number;
        iterations?: number;
        inputTokensTotal?: number;
        outputTokensTotal?: number;
        cachedTokensTotal?: number;
      }
    | undefined;
  /**
   * ★**마지막 API 호출 한 번**의 입력 규모 (2026-07-30). 계약(types.ts)상 `inputTokens`
   *  는 "이 턴에 보낸 누적 컨텍스트 proxy = 얼마나 찼나" 이고 턴 합계는 `*Total` 이다.
   *  claude 는 그간 `result.modelUsage[model]` 을 썼는데 그건 **턴 안 모든 호출의 누적합**
   *  이다 — 실측: 한 턴의 cachedTokens 가 10,182,800 (200K 창의 50.9배). 그래서 /status
   *  컨텍스트 %가 구조적으로 틀린다. assistant 메시지마다 오는 호출 단위 usage 를 잡는다.
   *  ★parent_tool_use_id 가 null 인 것만 — 서브에이전트(Task) 내부 호출은 부모의 "컨텍스트
   *  참 정도"가 아니다.
   */
  let lastCallUsage:
    | { input: number; cacheRead: number; output: number }
    | undefined;
  let succeeded = false;
  let emptyResultNoted = false;
  let postResultMsgs = 0;
  // 이중발행 방지 가드(2026-07-17, delta 파리티) — depth-0 부모 turn 에서 부분 델타
  // (stream_event/content_block_delta)를 한 번이라도 push 했으면, 뒤따르는 완성
  // assistant 텍스트 블록에서는 deltaStream.push 를 다시 하지 않는다(같은 텍스트 2번
  // 스트리밍 방지). 무회귀 하드게이트 — SDK 가 부분 이벤트를 안 주는 경우(비지원/누락)엔
  // 이 플래그가 false 로 남아 기존 완성블록 push 경로가 그대로 동작(폴백 보존).
  let receivedPartialText = false;
  // llm.activity — 어댑터 로컬 단조 시퀀스 (turn 시작 0, publish 마다 +1). nonce 아님.
  let activitySeq = 0;

  // 도구 실행시간(#3) — top-level tool_use id → {그 도구의 activity seq, 시작 벽시계, 라벨}.
  // tool_result 도착 시 이 맵에서 찾아 phase:"end"+durationMs 로 1건 더 발행(대시보드 seq 매칭).
  const toolTiming = new Map<
    string,
    { seq: number; t0: number; label: string; stopSlow?: () => void }
  >();

  const bus = getEventBus();

  // ─── 서브에이전트(Task) 관측 상태 (per-turn, 클로저 지역 = 동시 turn 격리) ────────
  // Task tool_use id → 관측 jobId 매핑. 한 턴에 Task 여러 개 가능 → Map.
  // 서브 내부 스텝(parent_tool_use_id === taskId)은 부모 좌표가 아니라 agent:<jobId>

  // ─── claude 백그라운드 셸 관측 브리지 (ADR `2026-07-17-background-shell-observability.md`
  // §6, Phase 4) ────────────────────────────────────────────────────────────────────
  //
  // file-ops BG_SHELLS(codex/openai 전용)와 달리 claude 는 SDK 빌트인 Bash
  // (run_in_background) 가 셸을 *SDK 내부에서* 소유한다 — pid 를 몰라 밖에서 kill/reap
  // 불가. 여기서는 SDK 메시지 스트림에서 Bash(run_in_background) tool_use/tool_result 를
  // 파싱해 file-ops 와 동일 shell.started/shell.exited 스키마로 **관측만**(read-only)
  // 미러링한다 — status/lifecycle 의 진실은 항상 SDK. 이 브리지는 kill·reap 을 절대
  // 수행하지 않는다(payload 에 owner:"sdk"·killable:false — 대시보드가 이 두 필드로
  // claude 셸엔 ⏹️ 를 비활성/미표시하고 "SDK 소유" 안내를 렌더할 계약, P3 가 읽음).
  //
  // 식별 신호(이 저장소에 고정된 @anthropic-ai/claude-agent-sdk 버전의 cli.js 실측 —
  // node_modules/@anthropic-ai/claude-agent-sdk/cli.js 소스 대조로 확정, 추측 아님):
  //  - Bash tool_use(top-level, input.run_in_background===true) 자체엔 shellId 가 없다
  //    (SDK 가 나중에 배정) — 그 tool_result 텍스트에 "Command running in background
  //    with ID: <id>. Output is being written to: <path>"(모델이 수동 backgrounding 시
  //    "was manually backgrounded by user with ID: ...")가 실려야 비로소 shellId 를 안다.
  //  - 종료는 모델이 후속으로 `TaskOutput`(canonical 이름 — SDK 는 "BashOutput" 도
  //    alias 로 받지만 실제 발행되는 tool_use.name 은 "TaskOutput")·`KillShell` 을 호출해
  //    그 tool_result 를 받을 때만 추론 가능(coarse, ADR §6 명시 — 모델이 한 번도 상태를
  //    확인 안 하면 exited 는 영영 관측 안 됨. 정직한 한계, 억지 폴링 0).
  //  - 매칭 실패(향후 SDK 가 문구를 바꾸면) → 조용히 미관측(throw 0, best-effort,
  //    기존 claude Bash 동작·부모 turn 은 무변경, additive).
  const pendingBgBash = new Map<string, { command: string }>(); // toolUseId -> 대기중 백그라운드 Bash 요청.
  const pendingTaskOutput = new Map<string, string>(); // toolUseId -> 조회 대상 shellId(우리가 관측 중인 것만 등록).
  const pendingKillShellCalls = new Map<string, string>(); // toolUseId -> kill 대상 shellId(관측 중인 것만).
  const observedShells = new Map<string, { command: string; startedAt: number }>(); // shellId -> shell.started 발행 시 기록(관측 중 = 우리가 발행한 것만).
  const finalizedShells = new Set<string>(); // shell.exited 이미 발행된 shellId(이중발행 0).

  const BG_BASH_ID_RE =
    /Command (?:running in background|was manually backgrounded by user) with ID:\s*(\S+?)\.\s*Output is being written to:/;
  const TASK_STATUS_RE = /<status>([^<]*)<\/status>/;
  const TASK_EXIT_CODE_RE = /<exit_code>(-?\d+)<\/exit_code>/;
  const KILL_SUCCESS_RE = /Successfully killed shell:\s*(\S+)/;

  /** file-ops publishShellEventSafe 동형 — best-effort, 발행 실패가 turn 을 무르지 않는다. */
  const publishClaudeShellEvent = (
    type: "shell.started" | "shell.exited",
    payload: Record<string, unknown>,
  ): void => {
    try {
      bus.publish({
        type,
        ts: Date.now(),
        payload: { owner: "sdk", killable: false, ...payload },
      });
    } catch {
      /* 관측 발행 실패가 turn 을 무르지 않는다(원칙 3). */
    }
  };


  // Task tool_use 감지 시 관측 잡 등록 (best-effort). 등록 실패해도 부모 turn 무영향.

  // Task 완료 마킹 — tool_result 도착 시. best-effort. isError=true(서브 실패)면 markFailed
  // 로 닫아 실패 lifecycle 이 codex(spawn_agent throw→markFailed)와 parity(#2 하드게이트).

  // llm.delta — 토큰 스트리밍 fan-out(보조 점증 렌더). depth-0 가드: 메인 답변만 발행
  // (서브에이전트/매니저 depth>0 turn 은 out 도 안 내므로 화면 버블 대상 아님 = no-op).
  // SDK assistant message text 는 이미 덩어리(자연 coalesce) — coalescer 가 통일 정책 적용.
  const deltaStream = createDeltaStream({
    enabled: depth === 0 && (input.workerDepth ?? 0) === 0,
    channel: input.channel,
    threadKey: input.threadKey,
    adapter: "claude",
    ...(input.reportOmittable === true ? { audience: "internal" as const } : {}),
    model: lastModel ?? undefined,
  });

  // 대시보드 인터리브(2026-07-13) — 도구 경계(및 턴 종료) 직전까지 deltaStream 이
  // 누적한 텍스트를 kind:"text" activity 로 발행. seq 는 도구와 *같은* activitySeq
  // 카운터에서 뽑는다(closeSegment 자체의 delta seq 는 안 씀) — 그래야 seq 정렬 순서
  // = 실제 발행(텍스트↔도구 인터리브) 순서. best-effort — 실패해도 turn 진행(원칙 3).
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
          adapter: "claude",
          model: lastModel ?? undefined,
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

  // 요청별 벽시계 분해(`_request-timing.ts`, 세 어댑터 공용) — 시도마다 새로 만들되 **루프 밖에서 보이게** 둔다
  //  (반환·실패 줄이 마지막 시도의 분해를 싣는다). 재시도가 있었으면 그 앞 시도들은 «턴 준비» 에 들어간다.
  let requestTimeline = createRequestTimeline(turnStartAt);
  /**
   * init 이 알린 원격 MCP 인증 상태의 기록(로컬 쓰기) — 턴이 정상으로 끝나면 돌려주기 전에 기다린다. 그래야 돌려준 시점에 그 턴이 본 상태가
   *  디스크에 있다(v8 Windows: 쓰기가 느려져 끝나기 전에 읽혔다). 각 promise 는 넣을 때 catch 가 붙어 있어 던지는 경로에서 안 기다려도 새지 않는다.
   */
  const authNotes: Promise<void>[] = [];
  try {
  for (;;) {
  try {
  // 완료-hang 진단 계측(2026-07-17) — sdk_message 는 firehose 라 DB 미영속이므로, 완료 경로가
  // 어디서 멈추는지 *로그*(영속)로 남긴다. stream_event(토큰)는 flood 라 200개마다만, 그 외
  // 메시지·loop-exit·return 은 매번. hang 재현 시 로그 마지막 [claude-complete] 줄이 멈춘 지점.
  let diagStreamCount = 0;
  // 응답 시작(message_start)·첫 진전(글자·도구 인자)·끝(message_stop)·도구 결과(user) 시각만 넘긴다. 부모 대화의 요청만 센다.
  //  ★첫 요청의 «첫출력까지» 엔 CLI 기동이 들어간다(codex 는 루프 전 준비가 «턴 준비» 에 간다 — 1번 요청은 어댑터마다 다르다).
  requestTimeline = createRequestTimeline(turnStartAt);
  requestTimeline.setupDone(Date.now());
  // SDK 가 결과에 싣는 소요 — 세션 누적인지 턴 값인지 문서로 확정되지 않아 **원값 그대로** 싣는다(해석은 실측 뒤).
  let sdkDurations: { ms: number; apiMs: number } | undefined;
  /**
   * ★**우리 답변의 텍스트 델타** 수 (2026-08-09 적대 검토 C).
   *
   * 종전엔 경계 판정에 `diagStreamCount` 를 썼는데 그건 진단용이라 **모든 stream_event** 를
   * 센다 — 텍스트 없는 `message_start`·`content_block_start|stop` 과 서브에이전트 내부
   * 델타까지. 백그라운드 Task 가 도는 중이면 우리 답변이 한 글자도 없어도 참이 되어
   * **고치려던 조건 그대로** 첫 result 에서 경계를 잡았다.
   * ★"재는 것과 잡으려는 것이 다르다" — 같은 날 세션 필터에서 쓴 그 문장이다.
   */
  let ownTextDeltas = 0;
  for await (const msg of q as AsyncIterable<SDKMessage>) {
    // 유휴 타임아웃 heartbeat — 매 SDK message 도착 = 살아있음 신호. 타이머 reset.
    idleTimer.beat();
    queuedSteer.observe(msg); // 실행기가 우리 입력을 집었으면 줄에서 뺀다.
    // 압축 성공을 알고 있으면 모델이 다시 일하기 시작한 메시지에서 닫는다(#47) — 압축은 다음 모델 요청 전에 끝나므로
    //  그 전의 상태·알림 메시지 사이에 온 명시 실패는 같은 구간의 것으로 이긴다. 모델이 다시 일한 뒤의 실패는 앞 실패의
    //  중복이 아니다(R6 — 같은 사유여도 별개 시도).
    if (msg.type === "assistant" || msg.type === "stream_event" || msg.type === "user" || msg.type === "result") {
      compactLastFailure = undefined;
      if (compactSuccess !== undefined) closeCompaction();
      compactCounted = false;
    }
    if (steeringHeldOpen && (msg as { type: string }).type === "command_lifecycle") {
      if ((msg as { state?: unknown }).state === "started") heldTurnStarted = true;
      // 열어 둔 입력이 **하나도 시작되지 않은 채** 다 끝났다(cancelled·dropped 등) — 닫아 줄 턴이 오지 않는다(재검토 P-A S1).
      else if (queuedSteer.size() === 0 && !heldTurnStarted) closeSteering();
    }
    if (msg.type === "stream_event") {
      diagStreamCount += 1;
      if (diagStreamCount % 200 === 0) {
        console.log(`[claude-complete] ${input.threadKey} stream_event x${diagStreamCount} (still consuming, no result yet)`);
      }
    } else {
      const sub = (msg as { subtype?: unknown }).subtype;
      // ★백그라운드 Task 알림은 **status 까지** 찍는다 (2026-08-06). 종전엔 type/subtype 만
      //  남아, 모델이 왜 갑자기 "멈추겠습니다" 라고 했는지를 로그만으로는 못 갈랐다
      //  (status: completed|failed|stopped 중 무엇인지가 그 답인데 안 보였다).
      const note =
        sub === "task_notification"
          ? ` status=${String((msg as { status?: unknown }).status)}` +
            ` summary=${JSON.stringify(String((msg as { summary?: unknown }).summary ?? "").slice(0, 80))}`
          : (msg as { type: string }).type === "command_lifecycle"
            // 줄 선 입력의 상태 — 입력을 열어 둘지 닫을지가 이 값으로 갈린다(queuedSteer).
            ? ` state=${String((msg as { state?: unknown }).state)} queued=${queuedSteer.size()}`
            : "";
      console.log(`[claude-complete] ${input.threadKey} recv=${msg.type}${sub ? "/" + String(sub) : ""}${note}`);
    }
    // 관측 publish — for-await 흐름 영향 0 (publish 동기 + EventBus 격리).
    // payload 핵심 필드만, 큰 객체는 truncate.
    bus.publish({
      type: "llm.sdk_message",
      ts: Date.now(),
      payload: {
        channel: input.channel,
        threadKey: input.threadKey,
        sdkType: msg.type,
        sdkSubtype: (msg as { subtype?: unknown }).subtype,
        snapshot: truncateForBus(msg),
      },
    });

    const maybeSid = (msg as { session_id?: unknown }).session_id;
    if (typeof maybeSid === "string") lastSessionId = maybeSid;

    // ★턴 경계 — 첫 result 이후는 이 턴이 아니다(위 turnResultSeen 주석의 사고).
    //  관측 발행(llm.sdk_message)은 **위에서 이미** 했으므로 기록은 남고, 답변 조립에서만
    //  뺀다. 스트림 소비는 계속한다 — 여기서 break 하면 steering 채널 close → stdin close
    //  → 스트림 종료로 이어지는 기존 teardown 순서가 바뀐다(완료 데드락 수정의 전제).
    if (turnResultSeen && framesClaimSteer(msg, steerUuids)) {
      // 줄 선 우리 입력의 턴 — 앞 답을 확정해 두고 이 턴을 이어 받는다(이 프레임부터 정상 처리).
      if (steerTurnFailed) turnHadFailure = true; // 실패 안내가 답에 합쳐진다 — 체크포인트 후보 없음
      // 앞 턴도 마감과 **같은 선택**(B1) — 마지막 마감에만 두면 앞 턴의 «설명 → 선택지 → 태그만» 설명이 그대로 유실된다(REPORT §5).
      const settledTurn = claudeVisibleAnswer(
        resultText !== undefined && resultText !== "" ? resultText : assistantTextChunks.slice(chunkBase).join(""),
        answerFrames.slice(frameBase),
      ).text;
      settledAnswer = settleAnswer(
        settledAnswer,
        settledTurn,
        steerTurnFailed, // 가운데 턴이 실패했으면 그 자리에 안내(합성 API 오류 조각은 싣지 않는다).
      );
      steerTurnFailed = false;
      resultText = undefined;
      chunkBase = assistantTextChunks.length;
      frameBase = answerFrames.length;
      deltaBase = ownTextDeltas;
      turnResultSeen = false;
      postResultMsgs = 0;
      closeTextSegment(); // 두 번째 답은 새 텍스트 조각으로(대시보드 인터리브).
      console.warn(
        `[claude-turn-boundary] ${input.threadKey} 첫 result 이후 **턴 중에 보낸 메시지**의 턴(${msg.type}` +
          `${(msg as { subtype?: unknown }).subtype !== undefined ? "/" + String((msg as { subtype?: unknown }).subtype) : ""}` +
          `, uuid 일치) — 버리지 않고 이 답변에 이어 붙입니다. 앞 답=${settledAnswer.length}자`,
      );
    }
    if (turnResultSeen) {
      // uuid 를 달면 CLI 가 결과 뒤 `command_lifecycle` 을 보낸다 — 턴이 아니다(아래 경고가 틀린 원인을 찍지 않게).
      if ((msg as { type: string }).type === "command_lifecycle") continue;
      postResultMsgs += 1;
      // 첫 result 전에 연 압축 구간의 늦은 결과는 받는다 — 붙일지는 `onCompactMessage` 가 소유권으로 가른다(#47).
      if (msg.type === "system" && (msg.subtype === "status" || msg.subtype === "compact_boundary")) onCompactMessage(msg);
      // 이어 받지 못한 턴(프레임에 우리 uuid 가 없다)의 result 도 판정에 보인다 — 안 보이면 줄이 비었는데도
      //  입력이 영영 안 닫힌다(재검토 P-A S2: SDK 는 delivery-failure·zeroed result 에서 uuid 를 뺀다).
      if (steeringHeldOpen && msg.type === "result") closeSteeringUnlessQueued();
      if (postResultMsgs === 1) {
        const sub = (msg as { subtype?: unknown }).subtype;
        console.warn(
          `[claude-turn-boundary] ${input.threadKey} 첫 result 이후 메시지 도착 ` +
            `(${msg.type}${sub !== undefined ? "/" + String(sub) : ""}) — **우리가 보낸 메시지의 턴이 아니면** ` +
            `이 답변에 섞지 않습니다(맞으면 바로 뒤 «이어 붙입니다» 줄이 남는다). 대개 백그라운드 Task 알림이 ` +
            `자동으로 여는 턴이다(task_notification → system/init).`,
        );
      }
      continue;
    }
    requestUsage.observe(msg); // 답변 경계 뒤 자동 턴은 현재 사용량에서 제외한다.

    // ── ★구독 한도 — SDK 가 «부딪히기 전에» 말해준다 (2026-09-06, 1단계: 관측만) ──
    //  종전엔 한도를 **부딪힌 뒤에만** 알았다(쿨다운 `remainingMs`). 그런데 SDK 가
    //  `rate_limit_event` 로 `utilization`(얼마나 썼나)·`resetsAt`·창 종류(5시간/7일)를
    //  구독 사용자에게 준다. 오늘 실측에서 «아끼는 것은 돈이 아니라 한도» 라는 결론이
    //  나왔는데, 정작 그 한도를 볼 방법이 없었다.
    //  ★**1단계는 읽기만 한다** — 타입에 있다 ≠ 실제로 온다. 우리 경로(구독 OAuth +
    //   stream-json)에서 정말 발화하는지, 값이 어떤 모양인지 먼저 본다. 저장·표시는
    //   그게 확인된 뒤다([[feedback_verify_before_asserting]]).
    //  ★같은 값을 매 턴 찍으면 배경소음이 된다 — **바뀔 때만** 남기고, 경고·거절은 항상
    //   남긴다([[feedback_logs_must_stand_alone]] 「반복은 세라」).
    // ── ★«빠름» 이 왜 안 켜졌는지 — SDK 가 말해주는 것을 그대로 옮긴다 (2026-09-11) ──
    //  `fast_mode_state`(off|cooldown|on) 와 `fast_mode_disabled_reason` 이 system·result
    //  메시지에 실려 온다(실측). 프로파일에 «빠름» 을 적었는데 안 빨라지면 사용자는 원인을
    //  알 길이 없다 — 화면은 «적혔다» 만 보여주고 런타임 상태는 여기에만 있다.
    //  ★우리가 **켜달라고 한 턴에만** 본다. 안 켠 턴은 언제나 `sdk_opt_in_required` 라
    //   매 턴 찍으면 배경소음이 된다([[feedback_logs_must_stand_alone]] 「반복은 세라」).
    //  ★**거절은 접지 않는다** — 형제 rate-limit 의 규칙 그대로다(2026-09-11 N2). 첫 판은
    //   그 규칙을 바로 아래 주석으로 인용해 놓고 거절까지 서명 하나로 묶어, 데몬 수명 내
    //   딱 한 번만 찍었다. 판정·접기는 `fast-mode-view.ts` 에 있다 — 어댑터 안 한 줄로
    //   두면 검사가 소스 대조밖에 못 해 `if (false && …)` 한 글자에 뚫린다(실제로 뚫렸다).
    //  ★**한 줄로 내렸다** (2026-09-11 적대 검토 P6). 게이트·판정·접기를 여기서 하면 검사가
    //   그 셋을 AST 술어로 따라다녀야 하고, 술어를 얹을수록 우회로가 늘었다(두 판에 걸쳐
    //   **열 갈래**). 전부 `fastModeLogFor` 안으로 내려 **돌려서** 재고, 여기 남은 것은
    //   «부르나» 한 가지다. 규칙 전문은 `fast-mode-view.ts` 헤더.
    reportFastMode(input, msg, input.speed, input.model);

    if (msg.type === "rate_limit_event") {
      try {
        const view = parseRateLimit((msg as { rate_limit_info?: unknown }).rate_limit_info);
        // 거절이면 «언제까지» 를 기억한다 — 이 턴이 실패로 끝나면 오류에 실어 쿨다운이 문구 대신 이 시각을 쓴다(2026-10-10).
        if (view.rejectedUntilMs !== undefined) rateLimitRejectedUntil = view.rejectedUntilMs;
        noteTurnRateLimit(view, Date.now(), turnCredential); // 토큰 자신의 사용률 — 한도 화면이 CLI 대신 이걸 먼저 쓴다.
        // 같은 값을 매 턴 찍으면 배경소음이 된다 — **바뀔 때만** 남기고, 경고·거절은 항상
        // 남긴다([[feedback_logs_must_stand_alone]] 「반복은 세라」).
        if (view.line !== null && (view.status !== "allowed" || view.signature !== lastRateLimitSig)) {
          lastRateLimitSig = view.signature;
          console.log(`[rate-limit] ${view.line}`);
        }
      } catch {
        /* 관측이 턴을 깨지 않는다 */
      }
      continue;
    }

    if (msg.type === "system" && msg.subtype === "init") {
      // 외부 원격 MCP 가 인증을 요구했으면(SDK `needs-auth`) 코어에 이름만 알린다 — 브리지 경로의 401 판정과 같은 «인증 필요» 로 모인다.
      for (const s of (msg as { mcp_servers?: Array<{ name?: unknown; status?: unknown }> }).mcp_servers ?? []) {
        if (typeof s.name !== "string" || !(s.name in (externalMcpServers ?? {}))) continue;
        // 이 턴에 실제로 보낸 헤더 — 401 이 어느 토큰에 대한 것인지 코어가 가른다(재검토 P2-a).
        const sent = (externalRead[s.name] as { headers?: Record<string, string> } | undefined)?.headers;
        // 로컬 기록뿐인 두 통지는 턴이 돌려주기 전에 끝을 기다린다(`authNotes`) — 실패는 삼키지 않고 이름·코드만 남긴다.
        if (s.status === "needs-auth") authNotes.push(noteRemoteAuthRequired(s.name, input.cwd, sent).catch(authNoteFailed(s.name)));
        else if (s.status === "connected") authNotes.push(noteRemoteAuthorized(s.name, input.cwd, sent).catch(authNoteFailed(s.name)));
        // 우리 토큰이 거절돼도 CLI 는 `failed` 로만 알린다 — 직접 한 번 물어 401 이면 같은 판정으로(`noteRemoteConnectFailed` 주석).
        //  ★이건 기다리지 않는다 — 확인 요청(시한 10초)·갱신이 들어 있어 턴 끝을 늦출 수 있다.
        else if (s.status === "failed") void noteRemoteConnectFailed(s.name, input.cwd, externalRead[s.name] as ExternalMcpConfig | undefined).catch(authNoteFailed(s.name));
      }
      if (typeof msg.model === "string") {
        lastModel = msg.model;
        deltaStream.setModel(msg.model); // 델타 라벨 보정(늦게 알게 된 모델).
      }
      // 턴당 한 줄 — 재시도로 init 이 다시 와도 한 번만(같은 턴의 두 번째 줄은 소음이다).
      if (!prefixLogged) {
        prefixLogged = true;
        try {
          const tools = Array.isArray((msg as { tools?: unknown }).tools)
            ? ((msg as { tools: unknown[] }).tools.filter((x) => typeof x === "string") as string[])
            : [];
          const toolChange = describeToolChange(tools, rememberToolNames(prefixKey, tools));
          console.log(
            `[claude-prefix] ${input.threadKey} ${typeof msg.model === "string" ? msg.model : "?"} ` +
              `sys=${systemChannel.length.toLocaleString()}자 ${sysFpNote} ${sysSlotNote} ` +
              `tools=${tools.length}개${toolChange === "" ? "" : ` ${toolChange}`}`,
          );
        } catch {
          /* 관측이 턴을 깨지 않는다 */
        }
      }
    } else if (msg.type === "system" && msg.subtype === "status") {
      // ★**압축이 실패로 끝난 것을 여기서 안다** (2026-09-15 외부 검토 지적).
      //  `PreCompact` 는 시작을, `PostCompact` 는 **성공**만 말한다 — 실패하면 어느 훅도
      //  안 불려 화면의 «압축 중 ⏳» 이 영영 남았다(codex 가 겪은 것과 같은 모양).
      //  SDK 는 상태 메시지로 `compact_result:"failed"` 와 `compact_error` 를 주는데
      //  우리는 이 메시지를 **아예 안 읽고 있었다.**
      // ★성공도 여기서 안다 (2026-12-19 #47) — `PostCompact` 없이 이것만 온 턴이 가짜 실패로 끝났다. 성공은 모아 두고
      //  닫기는 한 곳(`closeCompaction`)이라 다른 성공 신호와 겹쳐도 끝은 한 번이다.
      onCompactMessage(msg);
    } else if (msg.type === "system" && msg.subtype === "compact_boundary") {
      onCompactMessage(msg);
    } else if (msg.type === "stream_event") {
      // ★델타 스트리밍 파리티(2026-07-17) — `includePartialMessages: true` 로 켠
      // SDKPartialAssistantMessage. content_block_delta/text_delta 만 다룬다(다른
      // stream_event 서브타입 — message_start/content_block_start/stop 등 — 은 텍스트
      // 증분이 없어 무시). 서브(Task) 내부 텍스트는 위 "assistant" 분기와 동형으로
      // parent_tool_use_id 로 depth 게이트(부모 답변/델타 버블에 섞이면 안 됨 — 회귀 0).
      const parentToolUseId = (msg as { parent_tool_use_id?: unknown })
        .parent_tool_use_id;
      // ★"더 엄격하고 동치" 라고 적었는데 **동치가 아니었다**(레드팀 적발, 2026-08-08).
      //  종전 판정(`taskJobs.get(id)`)은 **모르는** parent id 를 부모로 취급해 텍스트를
      //  **보존**했다. 존재만으로 중첩 처리하면 그 텍스트가 답변에서도 delta 에서도 조용히
      //  사라진다. 그리고 `DISALLOWED_TOOLS` 는 빈 배열이라 SDK 의 다른 도구가 중첩 메시지를
      //  올릴 창이 남아 있다 — 그때 답변이 통째로 증발한다(종전엔 오염이지만 **보였다**).
      //  ★조용한 소실보다 보이는 오염이 낫다. 보존하되 **한 번 로그**로 남긴다.
      if (typeof parentToolUseId === "string" && !warnedNested) {
        warnedNested = true;
        console.warn(
          `[claude-nested] ${input.threadKey} parent_tool_use_id 가 붙은 메시지가 도착했다 ` +
            `— SDK 서브에이전트는 차단돼 있으므로 예상 밖이다(텍스트는 보존한다).`,
        );
      }
      {
        const event = msg.event;
        if (typeof parentToolUseId !== "string") requestTimeline.mark(claudeStreamMark(event), Date.now());
        // ★호출 단위 usage 의 **최종값**은 여기 있다 (2026-08-05, SDK 0.3 업그레이드 부작용).
        //  0.1.77 에선 `assistant` 메시지 usage 가 완료 시점 값이었는데, 0.3 은 그 자리에
        //  **`message_start` 스냅샷**을 싣는다 — `output_tokens: 1`(플레이스홀더)이다.
        //  그걸 그대로 쓰던 아래 assistant 분기 때문에 **모든 턴의 outputTokens 가 1 로
        //  붕괴**했다(실측: 라이브 turn_done outputTokens=1, 벤치 중앙값 1 — 업그레이드 전
        //  같은 태스크는 1,221). 비용·/status·프리픽스 캐시 관측이 동시에 죽는 값이다.
        //  최종값은 `message_delta.usage`(output_tokens=215 실측) — 호출마다 한 번 온다.
        //  타입 이름은 그대로인데 **의미가 바뀐** 경우라 타입체크·회귀·한 턴 성공이 전부
        //  통과했다(ADR 2026-08-03-sdk-drift §3 이 경고한 바로 그 부류).
        if (
          event &&
          typeof event === "object" &&
          (event as { type?: unknown }).type === "message_delta"
        ) {
          const u = (event as { usage?: Record<string, unknown> }).usage;
          if (u !== undefined && typeof u.output_tokens === "number") {
            const num = (k: string): number =>
              typeof u[k] === "number" ? (u[k] as number) : 0;
            lastCallUsage = {
              input:
                num("input_tokens") +
                num("cache_read_input_tokens") +
                num("cache_creation_input_tokens"),
              cacheRead: num("cache_read_input_tokens"),
              output: u.output_tokens,
            };
          }
        }
        if (
          event &&
          typeof event === "object" &&
          (event as { type?: unknown }).type === "content_block_delta"
        ) {
          const delta = (event as { delta?: unknown }).delta;
          if (
            delta &&
            typeof delta === "object" &&
            (delta as { type?: unknown }).type === "text_delta"
          ) {
            const t = (delta as { text?: unknown }).text;
            if (typeof t === "string" && t.length > 0) {
              receivedPartialText = true; // 완성 블록 재push 방지 가드(위 "assistant" 분기).
              ownTextDeltas += 1; // ★경계 판정용 — 진단 카운터(모든 stream_event)와 구분한다.
              // 부분델타 = deltaStream.push (llm.delta 실시간 스트리밍 + segBuf 겸용 적재
              // — closeSegment 인터리브(2026-07-13)는 push() 를 그대로 재사용하므로 별도
              // 처리 불요, 도구 경계/턴종료 시 기존 closeTextSegment() 가 자연히 커버).
              deltaStream.push(t);
            }
          }
        }
      }
    } else if (msg.type === "result") {
      sdkDurations = { ms: msg.duration_ms, apiMs: msg.duration_api_ms };
      // 완료 데드락 수정(ADR 2026-07-16-midturn-steering §"완료 데드락 + 수정" 채택안 Part A) —
      // result 는 모델 turn 종료 신호. steering.stream(signal) 을 소비하는 제너레이터
      // (buildQuery) 는 이 채널이 close 되어야 return → SDK 가 stdin(endInput) close →
      // 출력 스트림 done → 이 for-await 가 LOOP-EXIT. 종전엔 close 가 **턴 finally**(index.ts)
      // 에만 걸려 있어 "턴 완료(=이 루프 종료) 대기 ↔ 채널 close(=턴 완료 후) 대기" 순환 데드락이
      // 났다. result 를 **관측하는 이 지점**(어댑터 루프)에서 직접 close 해 순환을 끊는다.
      // 미주입(steering undefined, flag off·비대화 turn)은 `?.` no-op → string 경로 바이트
      // 동일(회귀 0). success·is_error throw·error subtype throw 모든 result 경로를 아래
      // subtype 분기 *이전*에 덮으므로 throw 경로에서도 제너레이터가 return 해 stdin 이 닫힌다.
      // close 는 동기(closed=true+waiter wake) — 인라인 호출 안전, for-await 흐름 영향 0.
      // 턴 finally 의 steeringCh.close()(index.ts, 멱등)는 2차 안전망으로 그대로 유지
      // (abort·에러로 result 미도달 시 여전히 닫음).
      closeSteeringUnlessQueued();
      // ★경계 확정은 **우리 답변에 내용이 생긴 뒤에만** 한다 (2026-08-09 라이브 사고).
      //
      //  종전엔 첫 result 를 무조건 이 턴의 끝으로 봤다. 그런데 백그라운드 알림이 턴 **시작**에
      //  도착하면 SDK 가 합성 턴을 열고 그 턴의 result 가 **1초 만에** 먼저 온다. 그러면 가드가
      //  거기에 걸려, 그 뒤 24초간 스트리밍된 **진짜 답변을 통째로 버렸다**.
      //  실측(devbot 10:34): `task_notification` → `result/success`(1초) → assistant × 다수 →
      //  `LOOP-EXIT streamDeltas=49` → `FINALIZE textLen=0 succeeded=true`.
      //  사용자 화면엔 **빈 말풍선**만 남았고 `ok:true` 라 아무도 이상을 몰랐다.
      //
      //  ★두 관심사를 분리한다: `steering.close()`(데드락 수정)는 **첫 result 에 그대로**,
      //   답변 경계만 내용 유무로 판정한다. 이 가드가 원래 막던 사고(알림 텍스트가 답변에
      //   섞임)는 그때 **이미 답변이 있었으므로** 여전히 잡힌다 — 두 사고가 구분된다.
      const emptyQueuedResult =
        msg.subtype === "success" && !msg.is_error && msg.num_turns === 0 && msg.result === "";
      const hasOwnAnswer = isOwnTurnEnd({
        chunks: assistantTextChunks.length - chunkBase,
        deltas: ownTextDeltas - deltaBase,
        // 0.3.274: 묶인 백그라운드 알림의 중간 result는 답변 종료가 아니다.
        emptyQueuedResult,
      });
      // ★이어 받은 턴의 result 가 **우리 uuid** 를 달고 오면 그게 그 턴의 끝이다 — 말이 없었어도(2026-09-29 재검토 F5).
      //  «내용 있음» 으로만 닫으면 말 없는 턴에서 경계가 열린 채 남아 뒤따르는 알림 턴이 섞인다.
      const closesQueuedTurn =
        settledAnswer !== undefined && !emptyQueuedResult && framesClaimSteer(msg, steerUuids);
      if (hasOwnAnswer || closesQueuedTurn) {
        turnResultSeen = true;
      } else if (!emptyResultNoted) {
        emptyResultNoted = true;
        console.warn(
          `[claude-turn-boundary] ${input.threadKey} 첫 result 가 **내용 없이** 도착 — ` +
            `백그라운드 알림이 연 합성 턴으로 보고 경계를 확정하지 않습니다(계속 수집). ` +
            `chunks=${assistantTextChunks.length} deltas=${diagStreamCount}`,
        );
      }
      if (msg.subtype === "success") {
        // 실측 (probe 2026-06-02): 모델 거부(미존재 model)는 SDK 가 result.subtype
        // "success" + is_error=true + result 본문에 API 에러를 실어 보낸다 (errors[]
        // 아님, throw 아님). 예: `API Error: 404 {"type":"error","error":
        // {"type":"not_found_error","message":"model: claude-sonnet-4-7"},...}`.
        // is_error 무시 시 이 API 에러 문자열이 정상 응답으로 사용자에게 노출되고,
        // 직후 SDK 의 "process exited with code 1" teardown throw 가 모든 걸 뭉갠다.
        // → is_error 면 result 본문(진짜 거부 상세)을 담아 throw → facade
        // isModelRejected 가 분류·폴백. 어댑터별 분기 아님(claude 의 단일 진실 표면).
        if (msg.is_error === true) {
          frameBase = answerFrames.length; // 실패한 턴의 프레임도 답 후보가 아니다(아래 조각 기준점과 같은 뜻 — 던지는 갈래엔 영향 없음).
          // ★이어 받던 턴의 실패가 **앞 답까지** 버리게 두지 않는다(07-28 «성공 뒤 에러 result» 와 같은 규칙).
          if (settledAnswer !== undefined) {
            steerTurnFailed = true;
            turnResultSeen = true;
            chunkBase = assistantTextChunks.length; // 실패한 턴의 조각(합성 API 오류 문구)은 답에 싣지 않는다.
            deltaBase = ownTextDeltas;
            console.warn(
              `[claude-turn-boundary] ${input.threadKey} 이어 받던 턴이 에러 result 로 끝남 — 앞 답은 유지합니다: ` +
                String(msg.result).slice(0, 200),
            );
            continue;
          }
          throw withRateLimitUntil(new Error(`claude-agent-sdk error: ${msg.result}`), rateLimitRejectedUntil);
        }
        resultText = msg.result;
        succeeded = true;
        if (lastModel === null) {
          const usageKeys = Object.keys(msg.modelUsage ?? {});
          if (usageKeys.length > 0) lastModel = usageKeys[0] ?? null;
        }
        // SDK 0.3.277부터 modelUsage는 재개 이전까지 포함한 세션 누적이다.
        // 현재 턴 합계는 requestUsage가 완료된 요청들로 계산한다.
        if (lastCallUsage !== undefined) {
          lastUsage = {
            inputTokens: lastCallUsage.input,
            outputTokens: lastCallUsage.output,
            cachedTokens: lastCallUsage.cacheRead,
          };
        }

      } else {
        const errs = (msg.errors ?? []).join("; ") || msg.subtype;
        // ★이미 받은 성공 결과를 뒤따르는 에러로 버리지 않는다 (2026-07-28 실사고).
        //  SDK 는 한 실행에서 `result` 를 **두 번** 보낼 수 있다 — 실측 로그:
        //    01:15:17 recv=result/success
        //    01:15:17 recv=result/error_during_execution
        //      errors=["only prompt commands are supported in streaming mode",
        //              "MaxFileReadTokenExceededError: File content (33,579 tokens) …"]
        //  종전엔 두 번째를 무조건 throw 해 **55분짜리 매니저의 완성된 결과를 통째로 폐기**하고
        //  "모든 어댑터 실패" 로 끝냈다(폴백까지 태우고 실패). 큰 파일 Read 는 모델이
        //  offset/limit 으로 다시 읽으면 되는 **회복 가능한 도구 에러**지, 완료된 작업을
        //  날릴 사유가 아니다. 로그 전수 3건 발생(07-19 2 · 07-28 1) — 드물지만 손실이 크다.
        //  ★결과가 없을 때만 throw 한다(그때는 진짜 실패라 폴백이 맞다). 결과가 있으면
        //   경고 + 관측 이벤트로 남기고 그 결과로 턴을 닫는다 — 조용히 삼키지 않는다.
        if ((succeeded && resultText !== undefined && resultText !== "") || settledAnswer !== undefined) {
          if (settledAnswer !== undefined && (resultText === undefined || resultText === "")) steerTurnFailed = true;
          turnHadFailure = true; // 결과를 유지해도 뒤따른 에러가 있었다 — 성공 경계를 확정할 수 없다
          console.warn(
            `[claude-complete] ${input.threadKey} 완료 후 에러 result 수신 — 이미 받은 결과를 유지합니다: ${errs}`,
          );
          try {
            bus.publish({
              type: "llm.post_result_error",
              ts: Date.now(),
              payload: {
                channel: input.channel,
                threadKey: input.threadKey,
                adapter: "claude",
                subtype: String(msg.subtype),
                errors: errs.slice(0, 500),
              },
            });
          } catch {
            /* 관측 실패가 턴을 무르지 않는다 */
          }
          continue;
        }
        throw withRateLimitUntil(new Error(`claude-agent-sdk error: ${errs}`), rateLimitRejectedUntil);
      }
    } else if (msg.type === "assistant") {
      {
        const m = msg as { uuid?: unknown; parent_tool_use_id?: unknown; isSidechain?: unknown };
        if (typeof m.uuid === "string" && (m.parent_tool_use_id === null || m.parent_tool_use_id === undefined) && m.isSidechain !== true) lastAssistantUuid = m.uuid;
        // 글 조각(`assistantTextChunks`)과 같은 조건 — 서브 내부(parent_tool_use_id 있음) 메시지는 부모 답 후보가 아니다.
        if (typeof m.parent_tool_use_id !== "string") noteClaudeAnswerFrame(answerFrames, msg);
      }
      // ★앱 도구 호출 캡처 (externalTools, 2026-08-09) — 이 assistant 메시지에 든 tool_use
      //  블록을 **통째로** 읽는다. 모델은 한 메시지에 여러 도구를 병렬로 부르므로, MCP
      //  핸들러에서 하나씩 잡고 abort 하면 형제 호출을 잃는다(그래서 스트림에서 잡는다).
      //  실행은 하지 않는다 — 의도만 모아 caller(게이트웨이 클라이언트)에게 돌려준다.
      if (externalToolNames.size > 0 && pendingExternalToolCalls.length === 0) {
        const captured = collectExternalToolCalls(
          (msg.message as unknown as { content?: unknown })?.content,
          externalToolNames,
        );
        if (captured.length > 0) {
          pendingExternalToolCalls.push(...captured);
          console.log(
            `[claude-complete] ${input.threadKey} externalTools 캡처 ${captured.length}건` +
              ` (${captured.map((c) => c.name).join(", ")}) → 턴 중단(실행 안 함)`,
          );
          // SDK 가 우리 no-op 핸들러를 돌려 루프를 이어가기 전에 끊는다. 게이트웨이 스레드는
          // 재개 대상이 아니라(위 §Decision-3 반박 ②) abort 로 인한 jsonl 오염이 없다.
          if (!effectiveAc.signal.aborted) effectiveAc.abort();
        }
      }
      // 서브에이전트(Task) 관측 라우팅 (ADR 2026-07-03 Phase A). parent_tool_use_id 가
      // 추적 중인 Task id 면 이 assistant 메시지는 *서브 내부* 스텝 → agent:<jobId> 좌표로
      // 분기. null(부모 자신)이면 기존 부모 좌표 발행 그대로(회귀 0).
      const parentToolUseId = (msg as { parent_tool_use_id?: unknown })
        .parent_tool_use_id;
      // 호출 단위 usage 캡처 — 부모 자신의 호출만(서브 내부 호출은 부모 컨텍스트가 아님).
      if (typeof parentToolUseId !== "string") {
        const u = (
          msg.message as unknown as {
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              cache_read_input_tokens?: number;
              cache_creation_input_tokens?: number;
            };
          }
        )?.usage;
        // ★**폴백 전용**이다 (2026-08-05) — SDK 0.3 에선 이 usage 가 `message_start`
        //  스냅샷(`output_tokens: 1`)이라 최종값이 아니다. 최종값은 위 stream_event
        //  `message_delta` 가 채운다. 여기선 output 을 **덮지 않고**, message_delta 를
        //  못 본 경우(부분 스트리밍 미사용 경로)에만 입력 축을 채운다.
        if (u !== undefined && typeof u.input_tokens === "number") {
          const input =
            u.input_tokens +
            (u.cache_read_input_tokens ?? 0) +
            (u.cache_creation_input_tokens ?? 0);
          lastCallUsage = {
            input,
            cacheRead: u.cache_read_input_tokens ?? 0,
            // 이미 message_delta 가 실제 출력량을 넣었으면 그걸 지키고, 없을 때만 스냅샷.
            output: lastCallUsage?.output ?? u.output_tokens ?? 0,
          };
        }
      }
      const blocks = msg.message?.content;
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (
            block &&
            typeof block === "object" &&
            (block as { type?: string }).type === "text"
          ) {
            const t = (block as { text?: unknown }).text;
            if (typeof t === "string") {
              // 서브 내부(nested) 텍스트는 부모 answer 수집·delta 에 넣지 않는다 —
              // 부모 회귀 0 핵심(서브 텍스트가 사용자 답변으로 새거나 부모 델타 버블에
              // 섞이면 안 됨). 관측은 도구 스텝(아래) 단위라 서브 텍스트는 activity 화 안 함
              // (스키마상 이산 도구 step 만, codex 서브도 도구만 per-step — parity).
              if (typeof parentToolUseId !== "string") {
                assistantTextChunks.push(t); // 권위 전체본(resultText 폴백) — 항상 적재.
                // llm.delta — assistant 텍스트 청크 fan-out(sdk_message firehose 와 별개
                // 레이어, 순수 텍스트 증분). coalescer 가 ~80ms∥120자로 묶어 발행.
                // ★이중발행 가드(2026-07-17) — 이 turn 에서 부분 델타(stream_event)를 이미
                // 한 번이라도 스트리밍했으면, 완성 블록에서 같은 텍스트를 또 push 하지 않는다
                // (완성 블록 = 그 텍스트의 부분 델타들이 이미 합쳐진 것). 부분 델타를 못 받은
                // 경우(SDK 미지원·이벤트 누락)에만 기존처럼 완성 블록에서 push(폴백 보존).
                if (!receivedPartialText) {
                  deltaStream.push(t);
                }
              }
            }
          } else if (
            block &&
            typeof block === "object" &&
            (block as { type?: string }).type === "tool_use"
          ) {
            // ★MCP 도구명 정규화 (#2 LLM-agnostic) — claude Agent SDK 는 in-process MCP
            // 도구를 `mcp__<server>__<tool>` 로 노출한다(예 `mcp__skills__invoke_skill`).
            // 그대로 activity label 로 쓰면 codex/openai(접두사 없는 bare 이름) 와 label 이
            // 달라져, 대시보드의 label 기반 렌더(예 invoke_skill → 🛠 스킬 배지, background-drawer
            // skillStepInfo)가 claude 에서만 안 걸린다. 훅 경로가 이미 쓰는 normalizeToolName 으로
            // 접두사를 벗겨 세 어댑터 label 을 일치시킨다. 빌트인 도구(Edit/Task/Bash…)는 접두사가
            // 없어 무변(raw===정규화) → diff/timing/output/스폰 감지 분기 전부 회귀 0.
            const toolName = normalizeToolName(
              String((block as { name?: unknown }).name ?? "tool"),
            );
            const toolInput = (block as { input?: unknown }).input;
            const normInput =
              toolInput && typeof toolInput === "object"
                ? (toolInput as Record<string, unknown>)
                : undefined;
            const detail = buildActivityDetail(normInput);
            const diff = buildActivityDiff(toolName, normInput, cwd);
            const shownInput = buildActivityInput(toolName, normInput);
            // 읽은 파일(Read) — SDK Read 와 file-ops Read 모두 이 `cwd` 로 경로를 푼다(위 options.cwd·createFileOpsMcpServer(cwd)).
            const file = buildActivityFile(toolName, normInput, cwd);
            // ExitPlanMode(plan 모드 계획 승인) — 전체 계획을 잘리지 않게 실어 대시보드가
            // 전체 렌더(detail 1줄로는 계획이 잘려 안 보이던 갭, A안). 과대 payload 방지 캡.
            const plan =
              toolName === "ExitPlanMode" &&
              normInput &&
              typeof normInput.plan === "string"
                ? capPlan(redactSecrets(normInput.plan))
                : undefined;
            {
              // 부모 top-level tool_use. 서브에이전트 spawn 이면 관측 잡 등록.
              // ★도구 이름을 여기 박지 않는다 — SDK 0.3 이 `Task`→`Agent` 로 개명했는데
              //  하드코딩이라 **잡 등록이 통째로 죽어** 백그라운드 패널이 항상 0이었다
              //  (실측 24h: Agent 14회 / Task 0회). 판정은 subagent-tools 한 곳.
              // (nested 는 위에서 이미 분기되므로 여기 도달 = parent_tool_use_id===null 부모.)
              // 이 도구 앞까지 누적된 연속 텍스트가 있으면 kind:"text" 로 먼저 닫는다
              // (인터리브 순서 보존 — 텍스트 세그먼트가 이 도구보다 낮은 seq 를 받게).
              closeTextSegment();
              const toolUseId = (block as { id?: unknown }).id;
              // claude 백그라운드 셸 관측 등록(Phase 4, best-effort) — 이 tool_use 자체는
              // 아직 shellId 를 모른다(Bash 는 tool_result 에서, TaskOutput/KillShell 은
              // *우리가 이미 관측 중인* shellId 를 요청할 때만 상관— 서브에이전트 백그라운드
              // (`Agent` run_in_background)나 리모트 세션 등 남의 task_id 는 무시).
              if (typeof toolUseId === "string") {
                try {
                  if (toolName === "Bash" && normInput?.run_in_background === true) {
                    pendingBgBash.set(toolUseId, {
                      command:
                        typeof normInput.command === "string" ? normInput.command : "",
                    });
                  } else if (toolName === "TaskOutput") {
                    const reqId =
                      typeof normInput?.task_id === "string"
                        ? normInput.task_id
                        : undefined;
                    if (reqId !== undefined && observedShells.has(reqId)) {
                      pendingTaskOutput.set(toolUseId, reqId);
                    }
                  } else if (toolName === "KillShell") {
                    const reqId =
                      typeof normInput?.shell_id === "string"
                        ? normInput.shell_id
                        : undefined;
                    if (reqId !== undefined && observedShells.has(reqId)) {
                      pendingKillShellCalls.set(toolUseId, reqId);
                    }
                  }
                } catch {
                  /* 관측 등록 실패 무해 — 부모 turn 무영향(원칙 3). */
                }
              }
              // 인라인 스폰 스텝 ↔ 드로어 잡 링크(2026-07-13) — Task 로 등록된 관측 잡 jobId 를
              // 이 활동에 실어 대시보드가 클릭→드로어 점프·상태 표시. (등록 실패 시 undefined.)
              // llm.activity — 도구당 1 activity (sdk_message firehose 와 별개 레이어).
              // detail — tool_use 블록의 input 객체에서 중립 인자 요약(축3 사이드바).
              // Task 도구 자체도 부모 좌표 activity 로 남긴다(부모가 '서브를 띄웠다' 스텝).
              const toolSeq = activitySeq++;
              // 실행시간(#3) — tool_use id 로 시작 시각 기록 → tool_result 에서 durationMs.
              if (typeof toolUseId === "string") {
                toolTiming.set(toolUseId, {
                  seq: toolSeq,
                  t0: Date.now(),
                  label: toolName,
                  // ★도구 지연 감시 (2026-07-28, D) — 종전엔 codex 에만 있어, claude 로 도는
                  //  매니저는 도구가 권한 다이얼로그에 막혀도 사용자에게 신호가 없었다.
                  //  판정은 공통 엔진이 하고 여기선 시작/종료만 건다.
                  // ★2026-08-06 — 경고에 더해 **중단 레버**를 넘긴다. 종전엔 "경고만" 이라
                  //  아무도 안 끊었고, 외부 설치본 로그에서 도구가 멈춘 뒤 39분간 그 세션이
                  //  통째로 먹통이었다(직렬 큐라 다음 메시지도 처리 안 됨). codex·openai 는
                  //  `_mcp-bridge` 의 11분 상한이 있었지만 claude 는 MCP 를 SDK 에 직접 넘겨
                  //  그 그물 밖이었다 — 어댑터별로 안전망이 달랐던 것(원칙 #2).
                  stopSlow: watchToolStart({
                    channel: input.channel,
                    threadKey: input.threadKey,
                    tool: toolName,
                    onHard: (tool, ms) => {
                      if (!effectiveAc.signal.aborted) {
                        effectiveAc.abort(new ToolHangError(tool, ms));
                      }
                    },
                  }),
                });
              }
              bus.publish({
                type: "llm.activity",
                ts: Date.now(),
                payload: {
                  channel: input.channel,
                  threadKey: input.threadKey,
                  adapter: "claude",
                  model: lastModel ?? undefined,
                  seq: toolSeq,
                  kind: "tool",
                  label: toolName,
                  detail,
                  ...(diff !== undefined ? { diff } : {}),
                  ...(file !== undefined ? { file } : {}),
                  ...(plan !== undefined ? { plan } : {}),
                  ...(shownInput !== undefined ? { input: shownInput } : {}),
                  // ★알려진 회귀 (2026-08-08, 레드팀 F2): 스텝→잡카드 점프가 죽었다.
                  //  종전엔 SDK Task 등록 시점의 jobId 를 여기 실어 대시보드가 칩 클릭으로
                  //  해당 잡카드로 스크롤·하이라이트했다. `spawn_agent` 은 **MCP 도구가
                  //  실행돼야** jobId 가 생겨서, 부모가 이 스텝을 낼 때는 아직 없다 —
                  //  복원하려면 별도 연결 기제(등록 시 부모 좌표로 링크 이벤트)가 필요하다.
                  //  지금은 `RegionAActivityPayload.jobId` 의 생산자가 0이다(그 필드는 죽은
                  //  스키마). 고치기 전까지 **없는 걸 없다고 적어둔다** — 빈 객체를 조용히
                  //  넣어두면 다음 사람이 "있는데 안 되네" 로 시간을 태운다.
                } satisfies RegionAActivityPayload,
              });
            }
          }
        }
      }
    } else if (msg.type === "user") {
      // 도구 결과가 왔다 — 다음 요청의 준비 시각(부모 대화만).
      if (typeof (msg as { parent_tool_use_id?: unknown }).parent_tool_use_id !== "string") requestTimeline.toolResult(Date.now());
      // Task 완료 감지 — 부모가 자기 Task tool_use 에 대응하는 tool_result 를 받는 user
      // 메시지(parent_tool_use_id===null). content 의 tool_result 블록 중 tool_use_id 가
      // 추적 중인 Task id 면 그 서브 완료 → markDone(agent 잡 종료 = 대시보드 카드 완료).
      // best-effort — extractToolResults·completeTaskJob 은 throw 없음(순수/try 내장).
      if (
        toolTiming.size > 0 ||
        pendingBgBash.size > 0 ||
        pendingTaskOutput.size > 0 ||
        pendingKillShellCalls.size > 0
      ) {
        for (const { toolUseId, text, isError, nonText } of extractToolResults(msg)) {
          // 실행시간(#3) — 이 tool_result 에 대응하는 top-level 도구가 있으면 phase:"end"
          // +durationMs 로 발행(같은 seq → 대시보드가 시작 스텝에 실행시간 주석). best-effort.
          const timing = toolTiming.get(toolUseId);
          if (timing !== undefined) {
            toolTiming.delete(toolUseId);
            timing.stopSlow?.(); // 결과 도착 = 더 감시할 이유 없음(타이머 누수 0).
            const output = buildActivityOutput(timing.label, text, isError, timing.label === "Read" ? { kind: nonText ? "non-text" : "unknown" } : undefined);
            try {
              bus.publish({
                type: "llm.activity",
                ts: Date.now(),
                payload: {
                  channel: input.channel,
                  threadKey: input.threadKey,
                  adapter: "claude",
                  // ★도구 *완료* 이벤트만 model 을 빠뜨리고 있었다(2026-07-27). 실측: claude
                  //  tool activity 2,103건 중 904건(43%)에 model 부재 — 전부 이 phase:"end".
                  //  같은 파일의 다른 3개 발행부는 전부 싣고 codex 는 100% 라, "알 수 없는 값"
                  //  이 아니라 단순 누락이었다. 대시보드가 실제 모델을 표시하려면 여기가 채워져야
                  //  같은 도구의 시작/완료가 같은 모델로 보인다(폴백 추적의 전제).
                  model: lastModel ?? undefined,
                  seq: timing.seq,
                  kind: "tool",
                  label: timing.label,
                  phase: "end",
                  durationMs: Date.now() - timing.t0,
                  ...(output !== undefined ? { output } : {}),
                } satisfies RegionAActivityPayload,
              });
            } catch {
              /* 관측 발행 실패가 turn 을 무르지 않는다(원칙 3). */
            }
          }

          // claude 백그라운드 셸 관측(Phase 4) — best-effort, 매칭 실패 시 조용히 미관측.
          try {
            // (a) Bash(run_in_background) tool_result — 여기서 처음 shellId 를 안다.
            const pendingBash = pendingBgBash.get(toolUseId);
            if (pendingBash !== undefined) {
              pendingBgBash.delete(toolUseId);
              const m = !isError ? BG_BASH_ID_RE.exec(text) : null;
              const shellId = m?.[1];
              if (shellId !== undefined) {
                const startedAt = Date.now();
                observedShells.set(shellId, { command: pendingBash.command, startedAt });
                publishClaudeShellEvent("shell.started", {
                  shellId,
                  command: pendingBash.command,
                  cwd,
                  status: "running",
                  startedAt,
                  threadKey: input.threadKey,
                });
              }
            }

            // (b) KillShell tool_result — 모델이 자기 KillShell 도구로 종료(우리 kill 아님,
            // 대시보드 ⏹️ 는 killable:false 라 비활성 — 이건 모델 스스로의 종료를 미러링).
            const killTarget = pendingKillShellCalls.get(toolUseId);
            if (killTarget !== undefined) {
              pendingKillShellCalls.delete(toolUseId);
              if (
                !isError &&
                !finalizedShells.has(killTarget) &&
                KILL_SUCCESS_RE.test(text)
              ) {
                finalizedShells.add(killTarget);
                const meta = observedShells.get(killTarget);
                publishClaudeShellEvent("shell.exited", {
                  shellId: killTarget,
                  command: meta?.command,
                  cwd,
                  status: "killed",
                  exitCode: null,
                  startedAt: meta?.startedAt,
                  threadKey: input.threadKey,
                });
              }
            }

            // (c) TaskOutput tool_result — coarse exit 추론(모델이 상태를 확인했을 때만).
            const pollTarget = pendingTaskOutput.get(toolUseId);
            if (pollTarget !== undefined) {
              pendingTaskOutput.delete(toolUseId);
              if (!finalizedShells.has(pollTarget)) {
                const statusMatch = TASK_STATUS_RE.exec(text);
                const status = statusMatch?.[1]?.trim();
                if (status !== undefined && status !== "" && status !== "running") {
                  finalizedShells.add(pollTarget);
                  const exitMatch = TASK_EXIT_CODE_RE.exec(text);
                  const meta = observedShells.get(pollTarget);
                  publishClaudeShellEvent("shell.exited", {
                    shellId: pollTarget,
                    command: meta?.command,
                    cwd,
                    status: "exited",
                    exitCode: exitMatch !== null ? Number(exitMatch[1]) : null,
                    startedAt: meta?.startedAt,
                    threadKey: input.threadKey,
                  });
                }
              }
            }
          } catch {
            /* 관측 실패가 turn 을 무르지 않는다(원칙 3). */
          }
        }
      }
    }
  }
    console.log(
      `[claude-complete] ${input.threadKey} LOOP-EXIT (스트림 정상 종료) resultText=${resultText !== undefined} chunks=${assistantTextChunks.length} streamDeltas=${diagStreamCount} ` +
        // ★요청별 벽시계 분해 (2026-10-02) — codex `[codex-turn-end]` 와 같은 정의(`_request-timing.ts`).
        `${requestTimeline.format()}` +
        (sdkDurations !== undefined ? ` sdk=duration_ms ${sdkDurations.ms}·duration_api_ms ${sdkDurations.apiMs}` : ""),
    );
    break; // 스트림 정상 소비 — 재시도 루프 종료.
  } catch (e) {
    // ★앱 도구를 캡처하고 **우리가** 끊은 abort — 에러가 아니라 정상 종료다(2026-08-09).
    //  SDK 는 abort 시 AbortError 를 던질 수도, 스트림을 그냥 끝낼 수도 있다. 두 경로 모두
    //  아래 마감으로 가야 하므로 여기서 흡수한다. 이 가드가 없으면 성공한 함수콜 턴이
    //  타임아웃/실패로 승격돼 폴백 풀을 태운다(다음 모델이 같은 일을 다시 한다).
    if (pendingExternalToolCalls.length > 0 && effectiveAc.signal.aborted) {
      break;
    }
    {
      const why = effectiveAc.signal.reason;
      const cancelled =
        effectiveAc.signal.aborted && !(why instanceof IdleTimeoutError || why instanceof TurnTimeoutError);
      if (
        keepAnswerOnThrow({
          settled: settledAnswer !== undefined,
          firstTurnDone: turnResultSeen && succeeded,
          cancelled,
        })
      ) {
        turnHadFailure = true; // 확정한 답 뒤에 실패 — 답은 유지, 체크포인트 후보는 내지 않는다
        if (settledAnswer !== undefined && !turnResultSeen) {
          steerTurnFailed = true; // 이어 받던 턴 도중에 끊겼다 — 그 턴의 조각은 싣지 않고 안내로.
          chunkBase = assistantTextChunks.length;
          frameBase = answerFrames.length;
        }
        console.warn(
          `[claude-turn-boundary] ${input.threadKey} 답을 확정한 뒤 실패 — 받은 답은 유지합니다: ` +
            `${e instanceof Error ? e.message.slice(0, 200) : String(e).slice(0, 200)}`,
        );
        break;
      }
    }
    // ★실패·취소로 끝난 시도도 분해를 남긴다 (2026-10-03) — 끝나지 않은 요청이 있으면 어디서 멈췄는지까지.
    //  ★정상 종료로 흡수하는 두 갈래(앱 도구 캡처 뒤 우리가 끊은 abort · 답을 확정한 뒤의 실패) **다음**에 둔다 —
    //   앞에 두면 성공한 턴에도 실패 줄이 찍혔다(적대 검토 P3, «가드가 다른 처리보다 앞에» 와 같은 순서 결함).
    try {
      console.log(`[claude-turn-fail] ${input.threadKey} ${requestTimeline.format()}`);
    } catch {
      /* 관측 실패가 실패 처리를 막지 않는다 */
    }
    // resume 세션 부재/손상("process exited with code 1") → resume 제거 후 fresh
    // 세션으로 1회만 재시도. resumable(애초 resume 시도) + 미재시도 + 비-abort 한정.
    // ★★**부작용이 시작됐으면 fresh 로 다시 돌리지 않는다** (2026-09-14, 외부 검토 P1).
    //  fresh 재시작은 «원 요청을 처음부터 다시» 다 — 풀·후보 전환과 **위험이 같다**. 이미
    //  도구가 실행에 들어갔으면 그 도구가 두 번 실행되고, 두 번째가 성공하면 **앞의 부분
    //  실행 실패가 정상 응답에 가려진다**. 판정은 논리 턴이 들고 온 같은 guard 하나다
    //  (여기서 새로 만들거나 초기화하지 않는다).
    //  ★부작용 **이전**의 resume 실패는 종전대로 복구한다 — 안전한 회복을 잃으면 안 된다.
    if (
      !resumeRetried &&
      resumable &&
      isResumeProcessFailure(e) &&
      !effectiveAc.signal.aborted &&
      canReplay(input.replay)
    ) {
      resumeRetried = true;
      // 버린 시도의 압축은 새 시도 전에 닫고(성공을 알았으면 성공, 아니면 결과 모름), 그 세션의 늦은 훅은 막는다(#47).
      if (lastSessionId !== undefined) retiredCompactSessions.add(lastSessionId);
      if (typeof options.resume === "string") retiredCompactSessions.add(options.resume);
      closeCompaction();
      compactCounted = false; // 새 시도의 압축은 별개다
      compactLastEnd = undefined; // 새 시도의 신호는 옛 시도의 끝과 중복이 아니다.
      compactLastFailure = undefined;
      resultText = undefined;
      assistantTextChunks = [];
      answerFrames = [];
      frameBase = 0;
      lastAssistantUuid = undefined; // 버린 시도의 후보가 새 시도로 새지 않게
      turnHadFailure = false;
      lastSessionId = undefined;
      lastModel = null;
      requestUsage.resetPending(); // 완료된 이전 요청 기록은 재시도 뒤에도 보존한다.
      lastUsage = undefined;
      lastCallUsage = undefined; // 실패한 첫 시도의 호출 단위 값이 새 시도로 새지 않게.
      succeeded = false;
      activitySeq = 0;
      receivedPartialText = false; // fresh 세션 재시도 — 이중발행 가드도 새 시도 기준 리셋.
      deltaStream.closeSegment(); // 세그먼트 버퍼 드레인(발행 안 함) — 실패한 첫 시도의 잔여
      // 텍스트가 fresh 세션의 첫 세그먼트로 새지 않게(activitySeq=0 리셋과 동형 취지).
      toolTiming.clear(); // 실행시간(#3) 매핑도 리셋 — fresh 세션엔 이전 tool_use id 안 옴.
      // 줄 선 입력 장부도 새 시도 기준으로 — 죽은 프로세스에 넘긴 uuid 는 새 프로세스가 영영 알리지 않는다(적대 검토 P3).
      queuedSteer.clear();
      clearDeferredCloseTimer();
      steeringHeldOpen = false;
      heldTurnStarted = false;
      attemptInputAc.abort(new Error("resume 폴백 재시도 — 옛 시도의 입력 스트림을 닫는다"));
      attemptInputAc = linkAbort(effectiveAc.signal);
      const freshOptions: Options = { ...options };
      delete (freshOptions as { resume?: unknown }).resume;
      // ★★**기록을 다시 싣는다** — `resume` 만 떼면 모델이 문맥 없이 답한다(위 주석).
      //  ★스티어링 턴도 같다 (2026-10-09 전체 적대 검토 P3) — 종전엔 «프롬프트가 다르다» 며 뺐는데, 스트리밍
      //   입력의 첫 메시지도 `promptWithMemory` 이고 생성기는 그 값을 **첫 yield 때** 읽는다(아래 `buildQuery` 가
      //   새 생성기를 만든다). 스티어링은 기본 켜짐이라 대시보드·텔레그램 대화가 전부 이 길이었다 — 기록 없이 답했다.
      promptWithMemory = rebuildPromptWithFullHistory();
      // 죽은 시도에 넘긴 끼워넣기는 새 시도가 다시 받게 채널에 되돌린다(새 생성기가 첫 메시지 뒤에 꺼낸다).
      giveBackSteering();
      // ★**저장된 죽은 id 도 버린다** — 안 버리면 다음 턴이 같은 resume 을 또 시도한다.
      //  이미지 오염 경로가 하는 것과 같다(그쪽 주석의 «문맥 보존» 이 여기서도 성립한다).
      try {
        invalidateResume(idChannel, input.threadKey);
      } catch {
        /* 무효화 실패해도 이 턴의 복구는 계속한다(원칙 3). */
      }
      q = buildQuery(freshOptions);
      continue; // resume 없이 **기록을 싣고** 재실행.
    }
    // SDK 가 abort 시 throw 하는 경우(AbortError 등) — 1층(유휴) 또는 2층(턴) 타임아웃이
    // 원인이면 해당 에러로 승격해 facade 가 일관된 타임아웃 신호를 받게 한다(둘 다
    // isModelRejected 비매칭 — I-3/TT-I3). reason 은 linkAbort 가 effectiveAc 로 보존.
    // 그 외 에러는 그대로 전파.
    // 처리불가 이미지 400 — resume 세션 jsonl 이 오염됐다(재생 시 매번 400). resumable 이었을
    // 때만(= 저장된 세션에 오염이 append 됨) resume 을 무효화 → 다음 turn 은 비-resumable 로
    // fresh+prepend(문맥 보존, 오염 jsonl 폐기). 풀의 다음 모델이 곧바로 이 turn 을 자가복구할
    // 수 있고(과거 오염일 때), 아니어도 다음 사용자 turn 이 clean. 에러는 그대로 전파(풀 폴백).
    if (resumable && isUnprocessableImage(e)) {
      try {
        invalidateResume(idChannel, input.threadKey);
        console.warn(
          `claude: 처리불가 이미지 400 — resume 무효화(스레드 오염 자가치유). ` +
            `channel=${input.channel} thread=${input.threadKey}`,
        );
      } catch {
        /* 무효화 실패해도 에러 전파는 계속(원칙 3). */
      }
    }
    // abort reason 승격 — 유휴/턴 타임아웃, 그리고 native Task 취소(WorkerCancelledError,
    // U-I4 개정)면 raw AbortError 대신 그 typed reason 을 throw 해 상위(index.ts)가 일관되게
    // 분류하게 한다. WorkerCancelledError 는 "모델 거부 아님" 토큰이라 isModelRejected 비매칭 +
    // index.ts 가 name 으로 취소 분류(폴백 단락·turn_error 미발행) → "stop 이 실제 stop".
    // ★사유가 무엇이든 승격한다(아래 «조용한 종결» 승격과 같은 규칙 — 2026-10-09 전체 적대 검토). 도구 하드 상한
    //  (ToolHangError)도 여기서 이름으로 분류된다 — 승격 안 하면 SDK 원문 «aborted by user» 가 원인으로 나간다.
    //  사용자 `/stop`·매니저 시한도 raw AbortError 가 아니라 그 사유로 올라가야 상위가 이름으로 가른다.
    if (effectiveAc.signal.aborted && effectiveAc.signal.reason !== undefined) {
      throw effectiveAc.signal.reason;
    }
    // ★실행기 부재를 **우리 말로** 바꾼다 (2026-08-27). SDK 원문은
    //  `Claude Code executable not found at <...>. Is options.pathToClaudeCodeExecutable set?`
    //  인데, 그 옵션은 **우리 코드의 인자 이름**이라 사용자에겐 아무 뜻이 없다. 그대로 나가면
    //  "무슨 소린지 모르겠고 어떻게 고치는지도 모르는" 실패가 된다 —
    //  [[feedback_logs_must_stand_alone]] 이 말하는 그 형상이다.
    //  ★그리고 이 실패는 **폴백에 가려진다**: 풀에 codex/openai 가 같이 있으면 다음 모델이
    //   조용히 이어받아 claude 만 영영 죽어 있는 걸 아무도 모른다. 원인을 문장에 박아
    //   최소한 로그·turn_error 에는 남게 한다.
    if (isClaudeExecutableMissing(e)) {
      throw new Error(
        `${bundledClaudeMissingHint()} (original: ${e instanceof Error ? e.message : String(e)})`,
      );
    }
    throw e;
  }
  } // for(;;) — resume 폴백 재시도 루프
  } catch (e) {
    // 실패로 끝났다 — 넘긴 끼워넣기를 채널에 되돌린다(코어가 새 턴으로, 폴백 후보가 있으면 그 후보가 먼저).
    //  `/stop` 이면 턴 출구가 버린다(`reinjectUnlessStopped`) — 멈추라고 한 것은 되살리지 않는다.
    // ★되돌리기 **전에** 이 시도의 입력 스트림을 끊는다 (2026-10-11 릴리스 검토 F2). SDK 는 죽은 시도의 입력을 계속 당긴다 —
    //  안 끊으면 `restore` 가 깨운 옛 생성기가 방금 되돌린 메시지를 다시 꺼내 죽은 프로세스에 넘겼다(resume 재시도 경로와 같은 순서).
    attemptInputAc.abort(new Error("claude 턴 실패 — 이 시도의 입력 스트림을 닫는다"));
    giveBackSteering();
    // 이 시도에서 이미 완료된 요청의 보고 사용량 — 시도 자체는 퍼사드·장부에서 계속 «미확인» 이다.
    withReceivedUsage(e, input, requestUsage.completed());
    throw e;
  } finally {
    // 열어 둔 입력의 안전장치 해제 — 턴이 어떤 길로 끝나든 타이머가 남지 않게(닫기는 턴 finally 가 2차로 한다).
    clearDeferredCloseTimer();
    // ★**압축을 시작해놓고 턴이 끝났으면 여기서 끝을 알린다** (2026-09-15, 외부 검토).
    //  `PreCompact` 는 시작을, `PostCompact` 는 성공을, `system/status` 는 SDK 가 보고한
    //  실패를 말한다. 그런데 **중단·에러·SDK abort 로 턴이 먼저 끝나면** 셋 중 아무것도
    //  안 온다 — 화면의 «압축 중 ⏳» 이 그대로 남는다. 아래 타이머 해제와 같은 이유로
    //  «성공·throw·abort 모든 경로»에서 정리한다.
    // ★여기 남은 구간은 «끝을 못 들었다» 일 뿐 **실패가 확인된 것이 아니다** (2026-12-19 #47) — 종전엔
    //  «압축 중 턴이 끝났다» 실패를 냈는데, 성공을 상태 메시지로만 알린 턴까지 실패로 보였다. 성공을 알았으면
    //  성공으로, 모르면 `llm.compacting_ended`(표시만 걷기)로 닫는다. 턴 반환(→ turn_done) 전에 닫고, 그 뒤 훅은 막는다.
    closeCompaction();
    compactTurnClosed = true;
    // 타이머 누수 0 (I-6) — 성공·throw·abort 모든 경로에서 해제.
    idleTimer.done();
    // 도구 지연 감시 잔여 해제 — tool_result 없이 턴이 끝난 경우(중단·에러·SDK abort)
    // 타이머가 남아 **끝난 도구에 대해 뒤늦게 경고**를 찍는다. 그건 오탐이다.
    for (const t of toolTiming.values()) t.stopSlow?.();
    toolTiming.clear();
    // 델타 잔여 flush(꼬리 유실 0) + coalesce 타이머 정리. best-effort — 실패해도
    // out 전체본이 권위 교체(자가치유). 성공·throw·abort 모든 경로에서 1회.
    deltaStream.flush();
    // 트레일링 텍스트 세그먼트 닫기(2026-07-13 인터리브) — 마지막 도구 이후(또는 도구가
    // 전혀 없었던) 턴 종료 시점까지 누적된 텍스트를 kind:"text" 로 발행. flush() 다음(델타
    // 코얼레스 버퍼와 무관한 별개 버퍼) — 순서·타이밍 상관없이 항상 이 자리 1회.
    closeTextSegment();
  }
  // init 이 알린 인증 상태 기록을 기다리되 **중단을 막지 않는다** — 취소·상위 시한이 왔으면(또는 기다리는 중에 오면) 바로 아래 중단 승격으로
  //  간다(설계 검토 R1: 무조건 기다리면 느린 쓰기가 `/stop` 을 붙잡는다). 앱 도구 캡처의 내부 중단도 같은 길이라 기다리지 않는다.
  if (authNotes.length > 0 && !effectiveAc.signal.aborted) {
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        effectiveAc.signal.removeEventListener("abort", stop);
        resolve();
      };
      effectiveAc.signal.addEventListener("abort", stop, { once: true });
      void Promise.all(authNotes).then(stop); // 각 항목에 catch 가 붙어 있어 거절되지 않는다
    });
  }

  // 유휴/턴 abort 의 "조용한 종결" 승격 (§2.2) — SDK 가 abort 시 throw 없이 for-await 를
  // 조용히 끝낼 수 있다. 그 경우 succeeded=false 로 떨어져 facade 가 실패를 못 본다.
  // reason 이 Idle/TurnTimeoutError, 또는 native Task 취소(WorkerCancelledError, U-I4 개정)면
  // 명시 throw 로 승격 (셋 다 isModelRejected 비매칭 — facade 무폴백, index.ts 취소 분류).
  // ★★**중단됐으면 사유가 무엇이든 승격한다** (2026-10-09 전체 적대 검토 P2). 종전 목록엔 사용자 `/stop`
  //  (UserCancelledError)·매니저 시한(WorkerTimeoutError)이 없어서, SDK 가 abort 에 **조용히** 끝나면 그때까지
  //  흐른 부분 텍스트가 **성공으로** 반환됐다(검토 재현: «작업을 시작합니다. 첫째로» 가 turn_done·이력에 적재).
  //  이름 목록을 늘리지 않고 조건을 뒤집는다 — 손목록은 다음 사유에서 또 빠진다. 예외는 하나, **우리가** 끊은
  //  앱 도구 캡처(externalTools)뿐이다(그건 정상 종료다 — 위 catch 의 같은 가드).
  if (effectiveAc.signal.aborted && pendingExternalToolCalls.length === 0) {
    giveBackSteering();
    const stopped: unknown = effectiveAc.signal.reason ?? new Error("claude: the turn was aborted");
    withReceivedUsage(stopped, input, requestUsage.completed());
    throw stopped;
  }

  // ★`??` 는 **빈 문자열에 폴백하지 않는다** (2026-08-09 적대 검토 A). 합성 턴(백그라운드
  //  알림)의 result 본문이 `""` 로 오면 `resultText = ""` 가 대입되고, 그 뒤 우리가 조각
  //  49개를 모아도 마감이 `""` 를 골라 **빈 말풍선 + ok:true** 가 그대로 재현된다.
  //  경계를 늦게 잡는 것만으론 반쪽이었다 — 마감도 "내용 있는 쪽"을 골라야 닫힌다.
  const chunkText = assistantTextChunks.slice(chunkBase).join("");
  // 이 턴의 답이 성공 result 본문에서 나오는가 — 아니면 답은 result 가 덮지 않은 글 조각이다.
  //  생략 증명(아래 반환)도 이 판정을 쓴다: 앞서 온 빈 성공 result(묶인 알림의 합성 턴)가 세운 `succeeded` 로
  //  그 **뒤에 온 글 조각**의 완료를 증명하지 않는다(2026-11-01 공개 전 적대 검토 P1).
  const resultBody = resultText !== undefined && resultText !== "" ? resultText : undefined;
  const answerFromResult = resultBody !== undefined;
  const currentText = resultBody ?? chunkText;
  // ★고른 답에 보일 글이 없으면(제안 태그뿐 등) 이번 턴의 보일 글 있는 마지막 메시지로 다시 고른다 — B1(REPORT §5).
  //  보일 글이 있으면 종전 그대로다. 실패한 이어 받기 턴은 안내로 대신하므로 고르지 않는다.
  const picked = steerTurnFailed ? { text: currentText } : claudeVisibleAnswer(currentText, answerFrames.slice(frameBase));
  // 이어 받은 턴이 있으면 앞 답 + 이 턴의 답(실패했으면 안내) — 없으면 종전 그대로.
  const text =
    settledAnswer === undefined
      ? picked.text
      : settleAnswer(settledAnswer, picked.text, steerTurnFailed);
  // 정상 선택지 종료 — 이 턴 전체에 보일 글이 없고 선택지만 돌았다(앞 답을 이어 받은 턴이면 답이 이미 있다).
  const choiceEnd = settledAnswer === undefined && picked.choiceEnd === true;
  // 건넬 것이 없는 종료 — 이 턴 전체에 보일 글도 돈 도구도 없다(앞 답을 이어 받은 턴이면 답이 이미 있다). 앱 도구 캡처 반환엔 싣지 않는다.
  const emptyAnswer = settledAnswer === undefined && picked.emptyAnswer === true;
  console.log(
    `[claude-complete] ${input.threadKey} FINALIZE (loop 이후 마감 진입) textLen=${text.length} ` +
      `succeeded=${succeeded} (result=${resultText === undefined ? "없음" : String(resultText.length) + "자"} chunks=${chunkText.length}자)` +
      // 보일 글이 없어 B1 으로 다시 골랐나 · 선택지만 띄운 정상 종료인가 — 로그만으로 «왜 이 답인가» 를 가르게(원격 진단).
      `${picked.text !== currentText ? ` picked=앞메시지(${picked.text.length}자)` : ""}${choiceEnd ? " choiceEnd" : ""}${emptyAnswer ? " emptyAnswer" : ""}`,
  );
  // ★함수콜 턴은 **텍스트가 없어도 성공**이다 (externalTools, 2026-08-09). 모델이 도구만
  //  부르고 말을 안 하는 건 정상이고, 그게 caller 가 원한 결과다. 이 한 줄이 없으면 오늘
  //  아침 고친 "빈 응답" 경로가 정상 함수콜을 실패로 찍는다(같은 부류의 반대 방향 사고).
  const externalCallsCaptured = pendingExternalToolCalls.length > 0;
  if (externalCallsCaptured) {
    console.log(
      `[claude-complete] ${input.threadKey} RETURN externalToolCalls=${pendingExternalToolCalls.length}건` +
        ` textLen=${text.length} (실행 안 함 — 의도만 caller 반환)`,
    );
    // ★usage 는 `lastCallUsage`(assistant 메시지 단위)에서 만든다 — `lastUsage` 는 `result`
    //  메시지에서만 채워지는데 함수콜 턴은 **거기 도달하기 전에 우리가 끊는다**. 그대로 두면
    //  게이트웨이가 caller 에게 `prompt_tokens:0` 을 내보낸다(실측으로 확인). 제3자에게 나가는
    //  숫자라 우리 화면처럼 나중에 눈으로 걸러지지 않는다 — 0 은 정직하지 않다.
    //  함수콜 턴은 모델 호출 1회라 호출값 == 턴 합계다(계약: `*Total`=턴 합계).
    const callUsage = lastCallUsage;
    const toolCallUsage =
      lastUsage ??
      (callUsage !== undefined
        ? {
            inputTokens: callUsage.input,
            outputTokens: callUsage.output,
            cachedTokens: callUsage.cacheRead,
            inputTokensTotal: callUsage.input,
            outputTokensTotal: callUsage.output,
          }
        : undefined);
    return {
      text,
      ...(lastModel !== undefined && lastModel !== null ? { model: lastModel } : {}),
      reasoning: shownEffort,
      replyToTrigger,
      contextPolicy,
      externalToolCalls: pendingExternalToolCalls,
      ...(toolCallUsage !== undefined ? { usage: requestUsage.withUsage(toolCallUsage) } : {}),
      timing: requestTimeline.summary(),
    };
  }
  const effectiveSuccess = succeeded || text.length > 0;
  console.log(`[claude-complete] ${input.threadKey} RETURN (어댑터 반환 — 이후 turn_done/전달은 facade) len=${text.length}`);
  if (effectiveSuccess && lastSessionId !== undefined) {
    const sessionId: string = lastSessionId;
    const jsonl = resolveJsonlPath(input.cwd ?? getPaths().home, sessionId);
    // V5 — 어댑터는 sessionId·model·hash·jsonlPath 만 보고, saveSession·indexJsonl
    // 은 runRegionA(facade)가 어댑터 무관 통합 처리. transcript 진실 소스 = jsonl.
    return {
      text,
      sessionId,
      model: lastModel,
      reasoning: shownEffort,
      systemPromptHash: SYSTEM_PROMPT_HASH,
      jsonlPath: jsonl,
      ...(lastAssistantUuid !== undefined && !turnHadFailure && !steerTurnFailed ? { lastMessageUuid: lastAssistantUuid } : {}),
      replyToTrigger,
      ...(choiceEnd && succeeded && !turnHadFailure ? { choiceEnd: true as const } : {}),
      ...(emptyAnswer ? { emptyAnswer: true as const } : {}),
      // 생략 증명(notify-owner-report-contract §3-3) — 보고 기본 생략 턴 · 표시 없음 · **깨끗한 종료**(성공 결과를 받았고 흡수한 실패 없음).
      //  성공 없이 글만 있는 반환·흡수된 실패(`turnHadFailure`·`keepAnswerOnThrow`)·이어 받던 턴 실패·성공 result 가 덮지 않은 글 조각
      //  (`answerFromResult` — 빈 성공 result 뒤에 온 답)은 여기서 빠져 평소대로 전달된다. 글이 없는 깨끗한 종료는 증명된다.
      //  선택지를 못 전달해 텍스트로 대신 물은 질문이 남았어도 빠진다(`fallbackQuestions`).
      ...(input.reportOmittable === true && !reportMarked && fallbackQuestions.size === 0 && succeeded && (answerFromResult || chunkText === "") && !turnHadFailure && !steerTurnFailed
        ? { reportOmitted: true as const }
        : {}),
      usage: requestUsage.withUsage(lastUsage),
      timing: requestTimeline.summary(),
      contextPolicy,
    };
  }

  return { text, replyToTrigger, ...(emptyAnswer ? { emptyAnswer: true as const } : {}), timing: requestTimeline.summary(), contextPolicy };
};
