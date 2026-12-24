/**
 * **현재 세션 컨텍스트 — 마지막으로 완료된 메인 요청의 측정 한 묶음** (2026-12-19, 로드맵 «현재 세션 컨텍스트 위젯»).
 *
 * ★묶음은 **한 요청에서 온 값만** 담는다 — 공급자·어댑터·모델·측정 시각·입력 토큰·그 요청의 창과 압축 기준.
 *  세션 행(`threads.last_input_tokens`)을 읽지 않는다: 그 열은 사용량 미보고 때 **이전 값을 보존**하므로 폴백 뒤 새 모델 이름 아래
 *  이전 모델의 입력이 남는다(사전 검증 `_workspace/_scratch/r93-5631ec/log`). 새 요청이 끝나면 묶음을 **통째로 바꾼다**(필드 병합 없음) —
 *  그래서 폴백·동명 모델(다른 어댑터)·프로필 전환 뒤에도 과거 입력이 새 기준으로 나뉘지 않는다.
 * ★요약 저장·대화 경계(초기화)는 스레드 리비전을 올린다(`store/thread-revision.ts`) — 그때 그 대화의 묶음을 지우고 «미측정» 을 알린다.
 *  Claude SDK 자체 압축 성공도 같은 함수(`invalidateSessionContext`)로 지운다. 다른 대화의 묶음은 그대로다.
 * ★창·압축 기준은 어댑터가 **그 시도에서 확정한 값**(`RegionASdkOutput.contextPolicy`)을 받는다 — 응답 뒤 설정을 다시 읽지 않는다.
 * ★프로세스 메모리다(재시작하면 비어 «미측정»). 세션 저장 스키마를 바꾸지 않는다. 상한이 있어 오래된 대화부터 밀린다.
 * ★알림은 저장 **뒤**에만 낸다(`recordSessionContext` 를 부르는 자리가 세션 저장 뒤다) — `llm.turn_done` 은 저장 전이라 쓰지 않는다.
 *  순서 좌표는 리소스 리비전(`resource-revision.ts`)을 그대로 쓴다 — 화면이 이벤트와 스냅샷 중 새것을 고른다.
 */
import type { ExecutorId } from "./llm-runtime/executor-registry.js";
import { getEventBus } from "./eventbus.js";
import { bumpRevision, currentRevision, revisionEpoch } from "./resource-revision.js";
import { onThreadRevision } from "../store/thread-revision.js";
import { isUserConversationThread } from "../store/sessions.js";

/** 리소스·이벤트 이름 — 서버·화면·회귀가 같은 글자를 쓴다. */
export const SESSION_CONTEXT = "session-context";
export const SESSION_CONTEXT_EVENT = "session.context";

export interface SessionContextMeasure {
  provider: string;
  adapter: "claude" | "codex" | "openai" | ExecutorId;
  /** 실제로 답한 모델(어댑터 보고 → 없으면 풀 원소). 모르면 "". */
  model: string;
  /** 세션 저장을 마친 시각. */
  measuredAt: number;
  /** 마지막 호출의 입력 토큰 — 미보고·마지막 호출 모름이면 null(«미측정»). 글자 수로 추정하지 않는다. */
  inputTokens: number | null;
  /** 모델 최대치(`context-windows.ts` — `/status` 와 같은 표). 모르면 null. */
  modelMaxTokens: number | null;
  /** 이 요청에 실제로 적용한 창(토큰) — Claude `autoCompactWindow`, Codex·OpenAI 설정 `compactWindowTokens`. 없으면 null. */
  effectiveWindowTokens: number | null;
  /** 압축 방식 — `sdk`: Claude SDK 가 유효 창 기준으로 스스로 접는다(정확한 발동 지점은 SDK 내부) · `history`: 이력 요약(글자 기준, 토큰 환산 안 함). 모르면 null. */
  compaction: "sdk" | "history" | null;
  /** 이력 요약 발동 — 미요약 이력이 이 **글자**를 넘으면 접는다(이 요청의 예산으로 잰 값, Codex·OpenAI 만). 모르면 null. 토큰이 아니다. */
  compactionTriggerChars: number | null;
  /** 이력 요약 뒤 남기는 비율(%) — Codex·OpenAI 만. */
  keepPercent: number | null;
  /** 사용률 분모 — 유효 창 → 모델 최대치 → 없음. 입력이 미보고면 없음. ★판정은 여기 한 곳(`basisOf`). */
  basis: "effective" | "modelMax" | null;
  basisTokens: number | null;
}

/** 분모 판정 — 위젯마다 다시 정하지 않게 서버가 한 번 정해 싣는다. */
export const basisOf = (
  m: Pick<SessionContextMeasure, "inputTokens" | "effectiveWindowTokens" | "modelMaxTokens">,
): Pick<SessionContextMeasure, "basis" | "basisTokens"> => {
  if (m.inputTokens === null) return { basis: null, basisTokens: null };
  if (m.effectiveWindowTokens !== null) return { basis: "effective", basisTokens: m.effectiveWindowTokens };
  if (m.modelMaxTokens !== null) return { basis: "modelMax", basisTokens: m.modelMaxTokens };
  return { basis: null, basisTokens: null };
};

/** 대화 → 마지막 측정. 넣을 때 맨 뒤로 옮겨 오래된 것부터 밀린다. */
const measures = new Map<string, SessionContextMeasure>();
const MEASURES_MAX = 1_000;

/** 화면에 보낼 한 줄 — 스냅샷과 이벤트가 같은 모양이다. */
export interface SessionContextView {
  threadKey: string;
  epoch: string;
  revision: number;
  context: SessionContextMeasure | null;
}

/** 조회 — 사람과의 대화가 아니면(매니저·에이전트·내부) 언제나 없음. 리비전을 값보다 **먼저** 읽는다(동기라 같은 순간이다). */
export const readSessionContext = (threadKey: string): SessionContextView => {
  const revision = currentRevision(SESSION_CONTEXT);
  const context = isUserConversationThread(threadKey) ? measures.get(threadKey) ?? null : null;
  return { threadKey, epoch: revisionEpoch(), revision, context: context === null ? null : { ...context } };
};

const announce = (threadKey: string): void => {
  try {
    const revision = bumpRevision(SESSION_CONTEXT);
    const m = measures.get(threadKey);
    getEventBus().publish({
      type: SESSION_CONTEXT_EVENT,
      ts: Date.now(),
      payload: { threadKey, epoch: revisionEpoch(), revision, context: m === undefined ? null : { ...m } },
    });
  } catch (e) {
    console.error("session-context: publish failed:", e);
  }
};

/** 세션 저장을 마친 메인 요청의 측정을 넣고 알린다. 사람과의 대화가 아니면 아무것도 안 한다. */
export const recordSessionContext = (
  threadKey: string,
  m: Omit<SessionContextMeasure, "basis" | "basisTokens">,
): void => {
  if (!isUserConversationThread(threadKey)) return;
  measures.delete(threadKey);
  measures.set(threadKey, { ...m, ...basisOf(m) });
  if (measures.size > MEASURES_MAX) invalidateSessionContext(measures.keys().next().value as string);
  announce(threadKey);
};

/**
 * 그 대화의 지난 측정을 지운다 — 요약 저장·삭제·경계 변경(스레드 리비전)과 Claude SDK 자체 압축 성공이 부른다.
 *  측정이 있던 대화만 알린다(없으면 바뀐 게 없다 — 같은 압축을 두 길이 알려도 알림은 한 번).
 */
export const invalidateSessionContext = (threadKey: string): void => {
  if (!measures.delete(threadKey)) return;
  announce(threadKey);
};
onThreadRevision(invalidateSessionContext);
