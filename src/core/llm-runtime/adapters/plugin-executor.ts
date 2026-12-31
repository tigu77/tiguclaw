/**
 * **외부 실행기 연결부** (2026-12-23, `docs/decisions/2026-12-23-executor-plugin-structure.md`).
 *
 * 플러그인이 낸 실행기(`executor-registry.ts` 의 작은 계약)를 내장 실행기와 같은 자리에서 돌린다. 지침·기억·이력·도구 다리·저장 재료는 여기(코어)가
 * 맡고, 실행기는 상대 프로그램과의 대화만 맡는다. 실행기 이름으로 가르는 분기는 두지 않는다.
 *
 * ★경계 하나: `open` 까지는 «아직 안 넘김» 이라 실패하면 기존 폴백을 따르고, `send`·`steer` 를 부르기 **직전**에 «넘김»(`markHandedOff`)을 적으면
 *  그 뒤로는 어떤 실패든 다시 돌리지 않는다. 플러그인이 아니라 코어가 긋는다.
 */
import { randomUUID } from "node:crypto";
import type { Attachment } from "../../../channels/types.js";
import { createGaugeReporter } from "../../context-gauge.js";
import { getEventBus } from "../../eventbus.js";
import { runPostToolUseHooks, runPreToolUseHooks } from "../../entry/hook-runner.js";
import { agentSizeWarning, readAgent, readSystem } from "../../identity.js";
import { translate } from "../../i18n.js";
import { retrieveContext } from "../../memory.js";
import { hasVisibleReply } from "../../next-message-suggestion.js";
import { redactSecrets } from "../../outbound-sanitize.js";
import { getPaths } from "../../paths.js";
import { isTrustedProjectDir } from "../../project-trust.js";
import {
  assembleUserPrompt,
  composeSystemChannel,
  formatAttachments,
  formatConversationContext,
  formatMemoryIndex,
  formatMemorySnippet,
  formatModelProfiles,
  memoryScopeFor,
  splitSystemContext,
} from "../../prompt-assembly.js";
import { formatEnvContext } from "../../runtime-env.js";
import { defaultKeepRatio } from "../../settings.js";
import { stoppedByUser, type SteeringInput } from "../../steering.js";
import { isDerivedThread } from "../../threadkey.js";
import { memoriesStamp } from "../../../store/memory.js";
import { beginSummaryUsage } from "../auxiliary-usage.js";
import { discoverAgents, formatAgentIndex } from "../capabilities/agent-registry.js";
import { discoverSkills, formatSkillIndex } from "../capabilities/skill-registry.js";
import { turnKindOf } from "../capability-reach.js";
import {
  getExecutor,
  trackExecutorRun,
  type Executor,
  type ExecutorFailure,
  type ExecutorId,
  type ExecutorIO,
  type ExecutorOpenOptions,
  type ExecutorPrompt,
  type ExecutorResult,
  type ExecutorSession,
  type ExecutorToolKind,
  type ExecutorUsage,
} from "../executor-registry.js";
import { createIdleTimer, IDLE_TIMEOUT_CONFIG, idleConfigExempt } from "../idle-timeout.js";
import { rememberObservedReasoning, resolveReasoningEffort, resolveReasoningOrigin } from "../model-catalog.js";
import { failureNoticeOf, withFailureNotice, withReceivedUsage } from "../partial-failure.js";
import { resolveProviderConn } from "../provider-registry.js";
import {
  ExecutorUnavailableError,
  isAuthRejected,
  isModelOverloaded,
  isRateLimited,
  markKeepFoldBudget,
  withRateLimitUntil,
} from "../rate-limit.js";
import { assertLiveModelAllowed, isRegressionExecutor } from "../regression-model-guard.js";
import { markHandedOff, markToolDispatch } from "../replay-safety.js";
import { watchToolStart } from "../tool-watchdog.js";
import { publishTurnMeta, REASONING_NOT_SENT } from "../turn-meta.js";
import { linkAbort } from "../turn-timeout.js";
import type { RegionAActivityPayload, RegionASdkInput, RegionASdkOutput, RequestUsageEntry } from "../types.js";
import { buildActivityDetailFromJson } from "./_activity-detail.js";
import { buildActivityDiffFromJson, buildActivityFileFromJson } from "./_activity-diff.js";
import { buildActivityInputFromJson } from "./_activity-input.js";
import { buildActivityOutput } from "./_activity-output.js";
import { createDeltaStream } from "./_delta-stream.js";
import { executorToolServers, startExecutorBridge, type ExecutorBridge, type ExecutorToolServer } from "./_executor-bridge.js";
import {
  assembleExecutorPrompt,
  currentRequestBytes,
  historyCapCharsFor,
  promptCharsFor,
  resumedPrompt,
  steeringText,
  utf8Bytes,
} from "./_executor-prompt.js";
import { conversationRows, keepConversation, resumeSetup, takeConversation, type HeldConversation } from "./_executor-resume.js";
import { REGION_A_SYSTEM_PROMPT as SYSTEM_PROMPT } from "./_shared-sysprompt.js";
import { pickVisibleAnswer, type AnswerStep } from "./_turn-completion.js";
import {
  buildSteeringInputItem,
  collectTurnItems,
  compactAfterThisTurn,
  compactThreadHistory,
  historyHighWaterChars,
  isUsableSummary,
  publishHistoryTrimmed,
  storedThreadHistory,
  type CompactedThreadHistory,
  preservedToolOutputItem,
  summarizeInstructions,
  type ResponseInputItem,
} from "./openai-codex-oauth-history.js";

/** 자식 기동·확인·상대 세션 생성의 시한. */
const OPEN_TIMEOUT_MS = 60_000;
/** 요약 한 번(기동~종료)의 시한 — 답한 뒤 접기는 취소 신호 없이 돌아, 없으면 멈춘 실행기가 그 대화의 요약 잠금을 재시작까지 쥔다. */
const SUMMARY_TIMEOUT_MS = 5 * 60_000;
/** 취소·종료 뒤 정리를 기다리는 상한. 넘으면 «종료 미확인» 으로 남기고 돌아간다. */
const GRACE_MS = 10_000;
/** 답이 끝난 뒤 아직 전달 중인 추가 지시 하나를 기다리는 상한. */
const STEER_SETTLE_MS = 2_000;
const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const IMAGES_TOTAL_BYTES = 30 * 1024 * 1024;

const timers = { openMs: OPEN_TIMEOUT_MS, summaryMs: SUMMARY_TIMEOUT_MS, graceMs: GRACE_MS, steerMs: STEER_SETTLE_MS };
/** 회귀 전용 — 시한을 줄여 실제 경로를 짧게 돈다. 돌려주는 함수가 원래 값으로 되돌린다. */
export const setExecutorTimersForTest = (t: Partial<typeof timers>): (() => void) => {
  const before = { ...timers };
  Object.assign(timers, t);
  return () => { Object.assign(timers, before); };
};

/** 우리 시한이 끊었다 — 외부 중단(취소·끄기)과 달리 **실패**다. */
class ExecutorDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExecutorDeadlineError";
  }
}

/** 상대 대화를 이어 열지 못했다 — 아직 아무것도 보내지 않았으므로 새 대화로 다시 연다. */
class StaleConversationError extends Error {}

const within = async (p: Promise<unknown>, ms: number): Promise<boolean> => {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p.then(() => true, () => true),
      new Promise<boolean>((resolve) => { t = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(t);
  }
};
const whenAborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

/**
 * 실행기의 실패 → 우리 오류. ★상대 원문(`detail`)은 **판정에도 화면에도 쓰지 않는다** — 코어의 한도·인증·모델 거부 판정이 문구를 읽기 때문이다.
 *  이유마다 정해 둔 우리 문장으로 만들고, 원문은 가려서 로그에만 남긴다.
 */
const failureError = (f: ExecutorFailure, provider: string, phase: "open" | "send" | "summary"): Error => {
  console.warn(`[executor] ${provider} ${phase} 실패(${f.reason}): ${redactSecrets(String(f.detail ?? "")).slice(0, 1_000)}`);
  const name = { name: provider };
  const text =
    f.reason === "unavailable" ? translate("srv.executor.unavailable", name)
    : f.reason === "auth" ? translate("srv.executor.signIn", name)
    : f.reason === "limit" ? translate("srv.executor.limit", name)
    : translate("srv.executor.failed", name);
  const blocked = (f.reason === "unavailable" || f.reason === "auth") && phase !== "send";
  // 해결 방법은 폴백 고지에도 보이게 문장에 붙인다 — 다만 그 글이 한도·인증 판정에 걸리면 화면 안내로만 싣는다.
  const joined = f.hint === undefined || f.hint === "" ? text : `${text} ${f.hint}`;
  const safe = joined === text || !(isRateLimited(joined) || isAuthRejected(joined) || isModelOverloaded(joined));
  const inline = blocked && safe;
  const e = blocked ? new ExecutorUnavailableError(inline ? joined : text) : new Error(text);
  if (!inline && joined !== text) withFailureNotice(e, f.hint!);
  return f.reason === "limit" ? withRateLimitUntil(e, f.resetAtMs) : e;
};

const thrownError = (e: unknown, provider: string, phase: "open" | "send" | "summary"): Error =>
  failureError({ ok: false, reason: "failed", detail: e instanceof Error ? (e.stack ?? e.message) : String(e) }, provider, phase);

/** 상대가 확인해 준 모델·강도(`ExecutorSession.applied`) — 빈 값·모르는 모양은 «모름» 이다. */
const appliedOf = (session: ExecutorSession | undefined): { model?: string; reasoning?: string } => {
  const named = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
  const a = session?.applied;
  return { model: named(a?.model), reasoning: named(a?.reasoning) };
};

/** 받은 사용량 — 입력·출력을 **둘 다** 받았을 때만. 한쪽만이면 미보고다(0 으로 채우지 않는다). */
const usageOf = (u: ExecutorUsage | undefined): RequestUsageEntry | undefined => {
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (u === undefined || !ok(u.inputTokens) || !ok(u.outputTokens)) return undefined;
  return { inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...(ok(u.cachedTokens) ? { cachedTokens: u.cachedTokens } : {}), turnTotal: true };
};

/**
 * 세션 하나의 수명 — 진행 목록에 올리고(플러그인 끄기·데몬 종료가 끊는다) `open` → `use` → `close`. 끊기면 그 사유를 던진다.
 * `open` 도중 끊겨 뒤늦게 온 세션은 쓰지 않고 닫기만 한다(기다리기를 그만둔 뒤에 와도).
 */
const withExecutorSession = async <T>(o: {
  id: ExecutorId;
  executor: Executor;
  provider: string;
  phase: "open" | "summary";
  ac: AbortController;
  open: Omit<ExecutorOpenOptions, "signal">;
  use: (session: ExecutorSession) => Promise<T>;
}): Promise<T> => {
  const { ac, provider } = o;
  const signal = ac.signal;
  let settle: () => void = () => {};
  const stopped = new Promise<void>((resolve) => { settle = resolve; });
  if (!trackExecutorRun(o.id, o.executor, { abort: (reason) => ac.abort(reason), stopped })) {
    throw new ExecutorUnavailableError(translate("srv.executor.notRunning", { name: provider }));
  }
  const openTimer = setTimeout(() => ac.abort(new ExecutorDeadlineError(translate("srv.executor.openTimeout", { name: provider }))), timers.openMs);
  let session: ExecutorSession | undefined;
  let closing: Promise<void> | undefined;
  const close = (s: ExecutorSession): Promise<void> =>
    (closing ??= (async () => s.close())().catch((e: unknown) => {
      console.warn(`[executor] ${provider} close 실패: ${redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
    }));
  const waitFor = async (p: Promise<unknown>): Promise<void> => {
    if (!(await within(p, timers.graceMs))) console.warn(`[executor] ${provider} 종료 미확인 — ${timers.graceMs}ms 안에 정리되지 않아 기다리기를 멈춥니다`);
  };
  try {
    if (signal.aborted) throw signal.reason;
    const opening = (async () => o.executor.open({ ...o.open, signal }))();
    const opened = await Promise.race([opening.catch((e: unknown): unknown => e), whenAborted(signal)]);
    if (signal.aborted) {
      await waitFor(opening.then((r) => (r.ok ? close(r.session) : undefined)));
      throw signal.reason;
    }
    clearTimeout(openTimer);
    const r = opened as Awaited<typeof opening> | Error | undefined;
    if (r === undefined || r === null || typeof r !== "object" || !("ok" in r)) throw thrownError(r, provider, o.phase);
    if (!r.ok && r.reason === "stale" && o.open.resume !== undefined) throw new StaleConversationError(r.detail);
    if (!r.ok) throw failureError(r, provider, o.phase);
    session = r.session;
    const using = o.use(session);
    await Promise.race([using.catch(() => undefined), whenAborted(signal)]);
    if (signal.aborted) {
      await waitFor(Promise.allSettled([using, close(session)]));
      throw signal.reason;
    }
    return await using;
  } finally {
    clearTimeout(openTimer);
    if (session !== undefined && !signal.aborted) await waitFor(close(session));
    settle();
  }
};

const HOOK_NAME: Partial<Record<ExecutorToolKind, string>> = { read: "Read", write: "Write", edit: "Edit", shell: "Bash" };

/** 이 턴의 관측·기록 — 상대가 돌린 도구와 다리의 도구가 온 순서대로 한 곳에 모인다. */
const createTurnRecorder = (input: RegionASdkInput, adapter: ExecutorId, cwd: string, beat: () => void, modelNow: () => string | undefined) => {
  const items: ResponseInputItem[] = [];
  const steps: AnswerStep[] = [];
  const running = new Map<string, { seq: number; t0: number; name: string; input: Record<string, unknown>; stopSlow: () => void }>();
  let seq = 0;
  let segment = "";
  let sawText = false;
  const internal = input.reportOmittable === true ? { audience: "internal" as const } : {};
  const base = { channel: input.channel, threadKey: input.threadKey, adapter, ...internal };
  const delta = createDeltaStream({
    enabled: (input.subagentDepth ?? 0) === 0 && (input.workerDepth ?? 0) === 0 && input.internal !== true,
    channel: input.channel,
    threadKey: input.threadKey,
    adapter,
    ...internal,
  });
  const publish = (payload: RegionAActivityPayload): void => {
    if (input.internal === true) return;
    try {
      const model = modelNow();
      getEventBus().publish({ type: "llm.activity", ts: Date.now(), payload: { ...payload, ...(model !== undefined ? { model } : {}) } });
    } catch {
      /* 관측 발행 실패가 턴을 무르지 않는다. */
    }
  };
  /** 도구 앞에서 글 한 덩어리를 마감한다 — 최종 답 선택(`pickVisibleAnswer`)의 순서 재료다. */
  const endSegment = (): void => {
    const shown = delta.closeSegment();
    if (shown !== undefined) publish({ ...base, seq: seq++, kind: "text", label: "text", text: shown });
    if (segment !== "") steps.push({ text: segment });
    segment = "";
  };
  return {
    items,
    text(d: string): void {
      if (typeof d !== "string" || d === "") return;
      beat();
      sawText = true;
      segment += d;
      delta.setModel(modelNow());
      delta.push(d);
    },
    toolStart(id: string, name: string, args: Record<string, unknown>): void {
      beat();
      if (running.has(id)) return;
      endSegment();
      const json = JSON.stringify(args ?? {});
      steps.push({ tool: name });
      items.push({ type: "function_call", call_id: id, name, arguments: json });
      const mine = seq++;
      running.set(id, {
        seq: mine, t0: Date.now(), name, input: args,
        stopSlow: watchToolStart({ channel: input.channel, threadKey: input.threadKey, tool: name }),
      });
      const diff = buildActivityDiffFromJson(name, json, input.cwd);
      const file = buildActivityFileFromJson(name, json, cwd);
      const shown = buildActivityInputFromJson(name, json);
      publish({
        ...base, seq: mine, kind: "tool", label: name, detail: buildActivityDetailFromJson(json),
        ...(diff !== undefined ? { diff } : {}), ...(file !== undefined ? { file } : {}),
        ...(shown !== undefined ? { input: shown } : {}),
      });
    },
    /** 끝난 도구의 이름·인자를 돌려준다(훅 재료). 모르는 id 면 undefined. */
    toolEnd(id: string, ok: boolean, output: string): { name: string; input: Record<string, unknown> } | undefined {
      beat();
      const t = running.get(id);
      if (t === undefined) return undefined;
      running.delete(id);
      t.stopSlow();
      items.push(preservedToolOutputItem(id, output));
      const preview = buildActivityOutput(t.name, output, !ok);
      publish({ ...base, seq: t.seq, kind: "tool", label: t.name, phase: "end", durationMs: Date.now() - t.t0, ...(preview !== undefined ? { output: preview } : {}) });
      return t;
    },
    finish(): void {
      for (const t of running.values()) t.stopSlow();
      running.clear();
      delta.flush();
    },
    /** 마지막 도구 뒤의 글(없으면 "") — 글을 하나도 보고하지 않는 실행기는 결과의 글을 쓴다. */
    answer(resultText: string): ReturnType<typeof pickVisibleAnswer> {
      const last = sawText ? segment : resultText;
      endSegment();
      return pickVisibleAnswer(last, sawText ? steps : [...steps, { text: resultText }], hasVisibleReply);
    },
  };
};
type TurnRecorder = ReturnType<typeof createTurnRecorder>;

/** 상대가 묻는 권한과 상대의 보고를 받는 면. `tools` 없는 호출은 무엇이든 거부한다. */
const executorIO = (o: { input: RegionASdkInput; cwd: string; signal: AbortSignal; tools: boolean; rec: TurnRecorder; beat: () => void }): ExecutorIO => {
  const { input, rec, signal } = o;
  /** 허용한 호출(이름+인자) — 끝났다는 보고에 `PostToolUse` 를 붙일 것. 거부한 것·묻지 않은 것은 여기 없다. */
  const allowed = new Map<string, number>();
  const keyOf = (name: string, args: Record<string, unknown>): string => `${name}\u0000${JSON.stringify(args)}`;
  return {
    async approve(t) {
      o.beat();
      if (!o.tools) return { allow: false, reason: "No tools are available in this call." };
      if (signal.aborted) return { allow: false, reason: "The turn was stopped." };
      if (t.kind === "session-tool") return { allow: true }; // 판정은 다리에서 한 번만 한다.
      const toolName = HOOK_NAME[t.kind];
      if (toolName === undefined) return { allow: false, reason: `'${t.name}' is not one of the tools this assistant allows.` };
      const pre = await runPreToolUseHooks({ toolName, toolInput: t.input, cwd: o.cwd, channel: input.channel, threadKey: input.threadKey });
      if (pre.block) return { allow: false, reason: pre.blockReason?.trim() || "Blocked by a PreToolUse hook." };
      if (signal.aborted) return { allow: false, reason: "The turn was stopped." };
      markToolDispatch(input.replay, toolName, t.kind === "read");
      const key = keyOf(toolName, t.input);
      allowed.set(key, (allowed.get(key) ?? 0) + 1);
      return { allow: true };
    },
    report(e) {
      if (e.type === "text") return rec.text(e.delta);
      if (e.phase === "start") return rec.toolStart(e.id, e.name, e.input);
      const t = rec.toolEnd(e.id, e.ok, e.output);
      if (t === undefined) return;
      const key = keyOf(t.name, t.input);
      const n = allowed.get(key) ?? 0;
      if (n === 0) return;
      allowed.set(key, n - 1);
      void runPostToolUseHooks({ toolName: t.name, toolInput: t.input, toolResponse: e.output, cwd: o.cwd, channel: input.channel, threadKey: input.threadKey });
    },
  };
};

/** 이미지 원본으로 넘길 첨부 — 한도를 넘는 것은 경로 글만 남는다(`formatAttachments` 가 이미 싣는다). */
const imagesOf = (atts: Attachment[] | undefined): ExecutorPrompt["images"] => {
  let total = 0;
  const out: NonNullable<ExecutorPrompt["images"]> = [];
  for (const a of atts ?? []) {
    if (a.kind !== "image" || a.bytes > IMAGE_MAX_BYTES || total + a.bytes > IMAGES_TOTAL_BYTES) continue;
    total += a.bytes;
    out.push({ path: a.path, mimeType: a.mimeType });
  }
  return out.length > 0 ? out : undefined;
};
const promptOf = (text: string, atts: Attachment[] | undefined): ExecutorPrompt => {
  const images = imagesOf(atts);
  return { text, ...(images !== undefined ? { images } : {}) };
};

/**
 * 진행 중 추가 지시 — 채널에서 **한 건씩** 꺼내 넘기고, 끝나야 다음을 꺼낸다. 아직 안 넘긴 것만 채널로 되돌린다(새 턴이 받는다).
 * `stop()` 은 꺼내기를 끊고 «전달 여부를 모르는» 건수를 돌려준다(`delivered` 는 이미 넘긴 것 — 턴이 실패하면 이것도 모른다).
 */
const startSteering = (o: { input: RegionASdkInput; session: ExecutorSession; promptBytes: number; signal: AbortSignal; rec: TurnRecorder }) => {
  const channel = o.input.steering;
  const steer = o.session.steer?.bind(o.session);
  let delivered = 0;
  let unknown = 0;
  let inFlight = false;
  let gaveUp = false;
  const ac = linkAbort(o.signal);
  const back = (s: SteeringInput): void => { channel?.restore([s]); };
  const loop = channel === undefined || steer === undefined ? Promise.resolve() : (async () => {
    for await (const s of channel.stream(ac.signal)) {
      const text = steeringText([formatAttachments(s.attachments), s.text].filter((p) => p !== "").join("\n\n"));
      if (utf8Bytes(text) > o.promptBytes) return back(s); // 이 턴에서는 더 꺼내지 않는다 — 새 턴이 크기 규칙으로 거부한다.
      const item = await buildSteeringInputItem({ ...s, attachments: undefined });
      if (ac.signal.aborted) return back(s);
      markHandedOff(o.input.replay);
      inFlight = true;
      try {
        const r = await steer(promptOf(text, s.attachments));
        if (r === "ended") {
          // 상대가 쓰지 않은 것이 확실할 때만 되살린다. 이미 «모름» 으로 안내했으면 되살리지 않는다(두 번 하지 않게).
          if (!gaveUp) back(s);
          return;
        }
        delivered += 1;
        o.rec.items.push(item);
      } catch (e) {
        unknown += 1;
        console.warn(`[executor] 추가 지시 전달 실패 — 전달 여부 미상, 더 꺼내지 않습니다: ${redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
        return;
      } finally {
        inFlight = false;
      }
    }
  })();
  return {
    async stop(): Promise<{ delivered: number; unknown: number }> {
      ac.abort();
      if (!(await within(loop, timers.steerMs)) && inFlight) gaveUp = true;
      return { delivered, unknown: unknown + (gaveUp ? 1 : 0) };
    },
  };
};

export const runPluginExecutor = async (adapter: ExecutorId, input: RegionASdkInput): Promise<RegionASdkOutput> => {
  const provider = input.provider ?? adapter;
  // ★구독 모델을 다른 앱의 추론 백엔드로 빌려주지 않는다 — 지금 이 조건에 걸리는 것은 게이트웨이와 제한 엔드포인트다. 전체 권한 엔드포인트는 비서
  //  자신이 도는 것이라 받는다. (설계 기본값이며 사용자의 명시 결정이 아니다 — 설계 §8.)
  if ((input.externalTools?.length ?? 0) > 0 || (input.internal !== true && input.systemPromptOverride !== undefined)) {
    throw new ExecutorUnavailableError(translate("srv.executor.notForOtherApps", { name: provider }));
  }
  const executor = getExecutor(adapter);
  if (executor === undefined) throw new ExecutorUnavailableError(translate("srv.executor.notRunning", { name: provider }));
  // 믿지 않는 폴더의 프로젝트 설정이 정의한 provider 로는 돌지 않는다 — 연결 해석이 폴더 신뢰를 다시 본다.
  const conn = resolveProviderConn(input.provider, input.cwd) ?? resolveProviderConn(input.provider);
  const model = input.model ?? "";
  if (conn?.adapter !== adapter || model === "") {
    throw new ExecutorUnavailableError(translate("srv.executor.notConfigured", { name: provider }));
  }
  if (!isRegressionExecutor(executor)) assertLiveModelAllowed();

  const cwd = input.cwd ?? getPaths().home;
  const trustedCwd = isTrustedProjectDir(cwd) || cwd === getPaths().home;
  const idChannel = input.sessionChannel ?? input.channel;
  const depth = input.subagentDepth ?? 0;
  const kind = turnKindOf(input);
  const withTools = input.toolPolicy?.mode !== "none" && input.internal !== true;
  const reasoning = input.reasoning ?? resolveReasoningEffort(provider, model, input.cwd);
  if (input.speed !== undefined) console.log(`[executor] ${provider}: 이 실행기는 «빠름» 설정을 읽지 않습니다`);

  // ── 지침·현재 요청(내장과 같은 공용 조립) ─────────────────────────────────────
  const agent = readAgent();
  const scope = memoryScopeFor(input);
  const memories = memoriesStamp(); // ★메모리 조각보다 먼저 — 읽는 사이 고쳐지면 다음 턴이 «같음» 으로 잘못 잇는다.
  const { stable, volatileParts } = input.systemPromptOverride !== undefined
    ? { stable: "", volatileParts: [] as string[] }
    : splitSystemContext({
        system: readSystem(),
        env: formatEnvContext({ cwd }),
        agent,
        agentWarn: agentSizeWarning(agent),
        convoContext: depth === 0 ? formatConversationContext(input) : "",
        memoryIndex: scope.index ? formatMemoryIndex() : "",
        memorySnippet: scope.snippet ? formatMemorySnippet(retrieveContext(idChannel, input.threadKey, input.text, { limit: 5 })) : "",
        skillIndex: formatSkillIndex(await discoverSkills(cwd), kind),
        agentIndex: depth === 0 ? formatAgentIndex(await discoverAgents(cwd)) : "",
        modelProfiles: depth === 0 ? formatModelProfiles(cwd) : "",
        roleSource: input,
      });
  // 상대는 작업 폴더의 절대 경로를 모른다 — 적어 주지 않으면 파일 도구를 못 쓴다(시험).
  const system = input.systemPromptOverride ?? `${composeSystemChannel(SYSTEM_PROMPT, stable)}\n\n작업 폴더(절대 경로): ${cwd}`;
  const current = assembleUserPrompt(volatileParts, [formatAttachments(input.attachments), input.text]);
  const { promptBytes, systemBytes } = executor.limits;
  const currentBytes = currentRequestBytes(current);
  if (currentBytes > promptBytes || utf8Bytes(system) > systemBytes) throw new Error(translate("srv.executor.tooLong", { name: provider }));
  publishTurnMeta({ threadKey: input.threadKey, internal: input.internal, adapter, model, reasoning: reasoning ?? REASONING_NOT_SENT });
  // 사용자가 정한 턴의 값은 모델의 기본이 아니다 — 기억하지 않는다.
  const effortChosen = input.reasoning !== undefined || resolveReasoningOrigin(provider, model, input.cwd) === "설정";

  // ── 긴 대화 기억 — 기존 드라이버에 요약 호출 하나만 준다 ──────────────────────────
  const openBase = { model, ...(reasoning !== undefined ? { reasoning } : {}), cwd, trustedCwd };
  const summarize = async (text: string, targetChars: number, batch?: AbortSignal): Promise<string> => {
    const finishUsage = beginSummaryUsage(input.threadKey, provider);
    const ac = linkAbort(input.abortSignal, batch);
    const deadline = setTimeout(() => ac.abort(new ExecutorDeadlineError(translate("srv.executor.summaryTimeout", { name: provider }))), timers.summaryMs);
    let got: ExecutorResult | undefined;
    let ranOn: string | undefined;
    const usage = () => {
      const u = usageOf(got?.usage);
      return u === undefined ? undefined : { inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...(u.cachedTokens !== undefined ? { cachedTokens: u.cachedTokens } : {}) };
    };
    try {
      const prompt = `다음 대화 조각을 지침대로 요약하세요:\n\n${text}`;
      if (utf8Bytes(prompt) > promptBytes) throw new Error(translate("srv.executor.tooLong", { name: provider }));
      const r = await withExecutorSession({
        id: adapter, executor, provider, phase: "summary", ac,
        open: {
          ...openBase, system: summarizeInstructions(targetChars),
          io: { approve: async () => ({ allow: false, reason: "No tools are available in this call." }), report: () => {} },
        },
        // 요약은 사용자의 요청이 아니다 — «넘김» 을 적지 않는다.
        use: async (session) => {
          got = await (async () => session.send({ text: prompt }))().catch((e: unknown) => { throw thrownError(e, provider, "summary"); });
          ranOn = appliedOf(session).model;
          return got;
        },
      });
      if (!r.ok) throw failureError(r, provider, "summary");
      if (!isUsableSummary(r.text)) throw new Error(translate("srv.executor.summaryEmpty", { name: provider }));
      finishUsage(true, { ...usage(), model: r.model || ranOn });
      return r.text;
    } catch (e) {
      // 끊긴 요약은 실패가 아니다 — 드라이버(`isCancelled`)가 아는 모양으로 던진다. 우리 시한이 끊은 것은 실패다.
      if (ac.signal.aborted && !(ac.signal.reason instanceof ExecutorDeadlineError)) {
        if (stoppedByUser(input.abortSignal)) throw input.abortSignal!.reason;
        const stopped = new Error("The summary was stopped.", { cause: e });
        stopped.name = "AbortError";
        throw stopped;
      }
      throw markKeepFoldBudget(e instanceof Error ? e : new Error(String(e))); // 크기 탓이 아니다 — 다음 요약 예산을 줄이지 않는다.
    } finally {
      clearTimeout(deadline);
      finishUsage(false, usage());
    }
  };
  const budget = { bounded: true, capChars: historyCapCharsFor(promptBytes), ratio: defaultKeepRatio, instructionsChars: 0, promptChars: promptCharsFor(currentBytes) };
  const compactArgs: Parameters<typeof compactThreadHistory>[0] = {
    channel: idChannel,
    threadKey: input.threadKey,
    provider,
    adapter,
    budget,
    capFor: () => budget.capChars,
    signal: input.abortSignal,
    summarize,
  };
  const assemble = ({ allTurns, summary, watermark }: CompactedThreadHistory) => {
    const turns = allTurns.filter((t) => t.id > watermark);
    const assembled = assembleExecutorPrompt({ current, summary, turns, promptBytes });
    const omitted = assembled === undefined ? 2 : assembled.droppedTurns > 0 || assembled.summaryClipped || assembled.olderClipped ? 2 : assembled.clippedTurns > 0 ? 1 : 0;
    return { turns, watermark, assembled, omitted };
  };
  /** 새 상대 대화에 보낼 글 — 요약과 이력까지 전부(파생 스레드는 필요하면 여기서 접는다). */
  const freshPrompt = async (): Promise<{ text: string; after: number; rows: string; omitted: number }> => {
    const stored = await compactThreadHistory(compactArgs);
    if (input.abortSignal?.aborted === true) throw input.abortSignal.reason;
    const { turns, watermark, assembled, omitted } = assemble(stored);
    if (assembled === undefined) throw new Error(translate("srv.executor.tooLong", { name: provider }));
    if (omitted > 0) {
      console.warn(
        `[history] ★요청 한계로 이력을 줄였다 — ${assembled.droppedTurns}턴 버림 · ${assembled.clippedTurns}턴 가운데 생략 · 요약 생략=${assembled.summaryClipped} ` +
          `(상한 ${promptBytes}바이트) threadKey=${input.threadKey}`,
      );
      publishHistoryTrimmed(input.threadKey, {
        droppedTurns: assembled.droppedTurns, toolsOmittedTurns: 0,
        clippedTurns: assembled.clippedTurns + (assembled.summaryClipped ? 1 : 0), unsummarizedTurns: turns.length,
      }, input.userWaiting);
    }
    return { text: assembled.text, after: watermark, rows: conversationRows(turns), omitted };
  };
  /** 상대 대화를 이어 쓰는 것은 사용자의 대화뿐이다 — 매니저·서브에이전트·내부 호출은 뒤이어 말할 사람이 없다. */
  const continues = depth === 0 && (input.workerDepth ?? 0) === 0 && withTools && input.systemPromptOverride === undefined && !isDerivedThread(input.threadKey);

  // ── 실행 ────────────────────────────────────────────────────────────────────
  const idleAc = new AbortController();
  const idle = createIdleTimer(idleAc, idleConfigExempt(input.workerDepth, IDLE_TIMEOUT_CONFIG));
  const ac = linkAbort(input.abortSignal, idleAc.signal);
  /** 턴 전용 신호 — 턴이 어떻게 끝나든 `close()` 전에 끊어 다리에서 도는 명령을 멈춘다. */
  const toolAc = linkAbort(ac.signal);
  let opened: ExecutorSession | undefined;
  /**
   * 이 턴의 모델·강도. 모델은 상대가 «답했다» 고 알린 값 → 세션에 걸린 값(설정 확인값) → 모름이고, 요청한 모델로는 채우지 않는다.
   * 강도는 세션에 걸린 값 → 우리가 보낸 값 → 모름(«기본» 표식). 확인해 주던 값이 사라졌거나(강도 없는 모델로 바뀜) 세션에 걸린 모델과
   * 답한 모델이 다르면 모름이다 — 남의 강도를 붙이지 않는다.
   */
  let effortKnown = false;
  const ranOnNow = (answered?: string): { model?: string; reasoning?: string } => {
    const a = appliedOf(opened);
    effortKnown ||= a.reasoning !== undefined;
    const mine = !answered || a.model === undefined || answered === a.model;
    return { model: answered || a.model, reasoning: (mine ? a.reasoning ?? (effortKnown ? undefined : reasoning) : undefined) ?? REASONING_NOT_SENT };
  };
  let ranOn: ReturnType<typeof ranOnNow> | undefined;
  /** 여는 동안은 요청값을 알렸다 — 상대가 확인해 준 값으로 바로잡고, 끝날 때 달라져 있으면 한 번 더 알린다(잡 카드는 이 알림만 본다). */
  const settleRanOn = (answered?: string): void => {
    const next = ranOnNow(answered);
    if (ranOn === undefined || next.model !== ranOn.model || next.reasoning !== ranOn.reasoning) {
      publishTurnMeta({ threadKey: input.threadKey, internal: input.internal, adapter, model: next.model ?? model, reasoning: next.reasoning });
    }
    // 요청한 모델의 실제 강도로 기억 — 연 직후 처음 확인한 값만. 도중에 상대가 바꾼 뒤의 값은 이 모델의 기본이 아니다.
    const applied = appliedOf(opened).reasoning;
    if (ranOn === undefined && !effortChosen && applied !== undefined) rememberObservedReasoning(provider, model, applied);
    ranOn = next;
  };
  const rec = createTurnRecorder(input, adapter, cwd, () => idle.beat(), () => appliedOf(opened).model);
  let servers: ExecutorToolServer[] = [];
  let bridge: ExecutorBridge | undefined;
  let replyToTrigger = false;
  let reportMarked = false;
  const fallbackQuestions = new Set<string>();
  let result: ExecutorResult | undefined;
  let steered = { delivered: 0, unknown: 0 };
  let handedOff = false;
  try {
    if (withTools) {
      servers = await executorToolServers({
        input, adapter, native: executor.native, cwd, signal: toolAc.signal, fallbackQuestions,
        onReplyIntent: () => { replyToTrigger = true; },
        onReport: () => { reportMarked = true; },
      });
      bridge = await startExecutorBridge({
        input, cwd, servers, signal: toolAc.signal,
        ...(executor.limits.toolCallMs !== undefined ? { toolCallMs: executor.limits.toolCallMs } : {}),
        onStart: (id, name, args) => rec.toolStart(id, name, args),
        onEnd: (id, ok, output) => { rec.toolEnd(id, ok, output); },
      });
    }
    const live = bridge;
    const setup = continues ? resumeSetup({ model: `${provider}:${model}`, reasoning, cwd, trustedCwd, system, tools: live?.list, memories }) : undefined;
    const gauge = createGaugeReporter({ threadKey: input.threadKey, channel: idChannel, internal: input.internal, turnBoundary: input.turnBoundary, requestedModel: model, effectiveWindowTokens: () => null });
    const found = setup !== undefined ? takeConversation(idChannel, input.threadKey, executor, setup, () => assemble(storedThreadHistory(compactArgs)).omitted) : undefined;
    let prior: { held: HeldConversation; rows: string } | undefined = found !== undefined && "held" in found ? found : undefined;
    let sent: Awaited<ReturnType<typeof freshPrompt>> | undefined;
    const freshLog = (why: string): void => console.log(`[executor] ${provider} 새 상대 대화로 시작합니다(${why}) threadKey=${input.threadKey}`);
    if (found !== undefined && "why" in found) freshLog(found.why);
    const attempt = async (text: string, resume?: string): Promise<ExecutorResult> => withExecutorSession({
      id: adapter, executor, provider, phase: "open", ac,
      open: {
        ...openBase, system,
        ...(resume !== undefined ? { resume } : {}),
        ...(live !== undefined ? { tools: { url: live.url, headers: live.headers, list: live.list } } : {}),
        io: executorIO({ input, cwd, signal: ac.signal, tools: withTools, rec, beat: () => idle.beat() }),
      },
      use: async (session) => {
        opened = session;
        settleRanOn();
        handedOff = true;
        markHandedOff(input.replay);
        live?.start();
        // 원래 요청을 먼저 부른다 — 이미 쌓여 있던 추가 지시가 앞지르지 않게.
        const sending = (async () => session.send(promptOf(text, input.attachments)))();
        const steering = startSteering({ input, session, promptBytes, signal: ac.signal, rec });
        try {
          result = await sending.catch((e: unknown) => { throw thrownError(e, provider, "send"); });
        } finally {
          steered = await steering.stop();
          toolAc.abort(new Error("The turn ended."));
        }
        // 닫기 전에 읽는다. 끊긴 턴은 이미 닫는 중일 수 있어 읽지 않는다.
        if (!ac.signal.aborted) settleRanOn(result.ok ? result.model : undefined);
        return result;
      },
    });
    const fresh = async (): Promise<ExecutorResult> => attempt((sent = await freshPrompt()).text);
    let r: ExecutorResult;
    if (prior === undefined) r = await fresh();
    else {
      // 이력을 보내지 않는다 — 이번 턴이 끝난 뒤의 접기만 걸어 둔다.
      compactAfterThisTurn(compactArgs);
      try {
        r = await attempt(resumedPrompt(current), prior.held.ticket);
        console.log(`[executor] ${provider} 상대 대화를 이어 썼습니다(앞선 ${prior.held.turns}턴) threadKey=${input.threadKey}`);
      } catch (e) {
        if (!(e instanceof StaleConversationError)) throw e;
        prior = undefined;
        freshLog(`상대 대화를 확인하지 못함: ${redactSecrets(e.message).slice(0, 300)}`);
        r = await fresh();
      }
    }
    if (!r.ok) throw failureError(r, provider, "send");
    // 상대는 턴 합계만 주고 스스로 접는지도 알리지 않는다 — 점유율은 «—», 횟수는 «더 있을 수 있음».
    gauge.unsure();
    gauge.finish();
    const picked = rec.answer(r.text);
    const turnItems = collectTurnItems(rec.items, picked.text);
    const usage = usageOf(r.usage);
    const notice = steered.unknown > 0 ? translate("srv.executor.steerUnknown", { n: steered.unknown }) : undefined;
    const sessionId = `executor-${randomUUID()}`;
    const base = prior !== undefined
      ? { after: prior.held.after, rows: prior.rows, turns: prior.held.turns + 1, omitted: prior.held.omitted, prior: prior.held }
      : sent !== undefined ? { after: sent.after, rows: sent.rows, turns: 1, omitted: sent.omitted } : undefined;
    if (setup !== undefined && found !== undefined && base !== undefined) {
      keepConversation(idChannel, input.threadKey, r, {
        executor, setup, savedAs: sessionId, mark: found.mark, ...base,
        ...(steered.unknown > 0 ? { blocked: "추가 지시가 전달됐는지 모름" } : {}),
      });
    }
    return {
      text: picked.text,
      sessionId,
      ...(ranOn?.model !== undefined ? { model: ranOn.model } : { modelUnknown: true as const }),
      ...(ranOn?.reasoning !== undefined ? { reasoning: ranOn.reasoning } : {}),
      replyToTrigger,
      ...(input.reportOmittable === true && !reportMarked && fallbackQuestions.size === 0 && withTools && notice === undefined ? { reportOmitted: true as const } : {}),
      ...(usage !== undefined ? { usage: { ...usage, turnTotal: true as const, lastCallUnknown: true as const } } : {}),
      contextPolicy: {
        effectiveWindowTokens: null,
        compaction: { kind: "history", triggerChars: historyHighWaterChars(budget), keepPercent: Math.round(defaultKeepRatio * 100) },
      },
      ...(turnItems.length > 0 ? { turnItems } : {}),
      ...(picked.choiceEnd === true ? { choiceEnd: true as const } : {}),
      ...(picked.emptyAnswer === true ? { emptyAnswer: true as const } : {}),
      ...(notice !== undefined ? { runtimeNotice: notice } : {}),
    };
  } catch (raw) {
    // 플러그인이 꺼져 끊겼으면 우리 문장으로 — 넘기기 전이면 «쓸 수 없음»(폴백), 넘긴 뒤면 실패다. 그 밖의 중단 사유는 그대로 올린다.
    const stopped = raw instanceof Error && raw.name === "ExecutorStoppedError";
    const e = !stopped ? raw
      : handedOff ? new Error(translate("srv.executor.stopped", { name: provider }))
      : new ExecutorUnavailableError(translate("srv.executor.notRunning", { name: provider }));
    const usage = usageOf(result?.usage);
    if (usage !== undefined) withReceivedUsage(e, input, [usage]);
    const lost = steered.delivered + steered.unknown;
    if (lost > 0 && e instanceof Error && !stoppedByUser(input.abortSignal)) {
      const note = translate("srv.executor.steerUnknown", { n: lost });
      const had = failureNoticeOf(e);
      withFailureNotice(e, had === undefined ? note : `${had}\n${note}`);
    }
    throw e;
  } finally {
    idle.done();
    toolAc.abort(new Error("The turn ended."));
    rec.finish();
    await bridge?.close();
    await Promise.allSettled(servers.map((s) => s.server.close()));
  }
};
