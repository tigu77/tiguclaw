/**
 * **컨텍스트 게이지 — 대화·작업마다 마지막으로 끝난 모델 요청 하나** (2026-12-30,
 * `docs/decisions/2026-12-30-context-gauge-and-compaction-count.md` §3·§5).
 *
 * ★정하는 곳은 **요청 완료 한 자리**(`GaugeReporter.finish`)다. 턴 끝에 다시 덮지 않는다 — 턴 단위 값은 마지막 요청이 보고를
 *  빠뜨리면 앞 요청 값을 들고 온다. 보고가 없으면 `—`(null)이다.
 * ★좌표가 곧 분리다: 메인 대화 키 · `worker:<jobId>` · `agent:<jobId>` 가 각각 한 줄이라 부모에 더해질 길이 없다.
 * ★위젯의 «완료·저장된 대화» 측정(`session-context.ts`)과 따로 산다 — 정하는 때와 수명이 다르다. 분모 판정(`basisOf`)만 같이 쓴다.
 * ★프로세스 메모리다(재시작하면 `—`). 횟수는 `store/thread-compactions.ts` 가 저장한다. 원문은 없다.
 */
import { getContextBoundary } from "../store/sessions.js";
import { hasThreadHistory } from "../store/thread-summaries.js";
import { markCompactionsUnsure, onCompactionsChanged, readCompactions, recordSdkCompaction, watchCompactions, type CompactionCount } from "../store/thread-compactions.js";
import type { ChannelName } from "../channels/types.js";
import { getEventBus } from "./eventbus.js";
import { lookupContextWindow } from "./llm-runtime/context-windows.js";
import { basisOf } from "./session-context.js";

export const CONTEXT_GAUGE_EVENT = "context.gauge";

export interface GaugeMeasure {
  model: string;
  /** 응답이 모델을 알려 줬나 — 아니면 `model` 은 요청한 모델이다. */
  modelConfirmed: boolean;
  inputTokens: number;
  basis: "effective" | "modelMax" | null;
  basisTokens: number | null;
  at: number;
}

/** 화면에 가는 한 모양 — 이벤트·스냅샷·생애주기가 같다. (epoch, seq) 가 더 큰 것이 새것이다. */
export interface GaugeView {
  threadKey: string;
  epoch: number;
  seq: number;
  measure: GaugeMeasure | null;
  compactions: CompactionCount;
}

/** 이 프로세스의 세대 — 재시작 전의 늦은 응답을 화면이 순서로 거르게 시작 시각을 쓴다(무작위 세대는 앞뒤를 못 가린다). */
export const GAUGE_EPOCH = Date.now();

interface State { measure: GaugeMeasure | null; seq: number; gen: number; closed: boolean; /** 종료 이벤트가 나간 뒤에 바로잡혔다. */ late?: boolean }
const states = new Map<string, State>();
const STATES_MAX = 1_000;
let seqCounter = 0;
/** 밀려난 좌표의 순서 번호 — 밀릴 때마다 올려, 화면이 들고 있던 옛 값보다 «없음» 이 새것이 되고 그 뒤 측정은 이보다 더 새것이 된다. */
let evictedSeq = 0;
/** 세대는 전역으로 오른다 — 밀려났다 다시 생긴 좌표가 옛 세대와 우연히 같아지지 않게. */
let genCounter = 0;

const stateOf = (threadKey: string): State => {
  let s = states.get(threadKey);
  if (s === undefined) {
    s = { measure: null, seq: evictedSeq, gen: (genCounter += 1), closed: false };
  } else states.delete(threadKey);
  states.set(threadKey, s); // 맨 뒤로 — 오래 안 쓴 것부터 밀린다
  if (states.size > STATES_MAX) {
    states.delete(states.keys().next().value as string);
    evictedSeq = seqCounter += 1;
  }
  return s;
};

/** 못 읽으면 모름 — 이 값은 작업 종료 이벤트에도 실려, 조회 실패가 그 이벤트를 막으면 안 된다. */
const countOf = (threadKey: string): CompactionCount => {
  try { return readCompactions(threadKey); } catch (e) {
    console.error("context-gauge: count read failed:", e);
    return { count: 0, exact: false };
  }
};

export const readGauge = (threadKey: string): GaugeView => {
  const s = states.get(threadKey);
  return {
    threadKey, epoch: GAUGE_EPOCH, seq: s?.seq ?? evictedSeq,
    measure: s?.measure == null ? null : { ...s.measure },
    compactions: countOf(threadKey),
  };
};

const publish = (threadKey: string, s: State): void => {
  s.seq = seqCounter += 1;
  if (s.closed) s.late = true;
  try {
    // 요청마다 나온다 — 버퍼(재생·다른 소비자의 창)에 넣지 않는다. 놓친 것은 스냅샷이 채운다.
    getEventBus().publish({ type: CONTEXT_GAUGE_EVENT, ts: Date.now(), transient: true, payload: { ...readGauge(threadKey) } });
  } catch (e) {
    console.error("context-gauge: publish failed:", e);
  }
};

onCompactionsChanged((threadKey, change) => {
  const s = stateOf(threadKey);
  if (change === "folded") {
    s.gen = genCounter += 1;
    if (!s.closed) s.measure = null;
  }
  publish(threadKey, s);
});

/**
 * 작업이 끝났다 — **점유율**은 여기서 확정이다(뒤에 끝난 요청은 받지 않는다). 횟수는 아니다: 취소가 끊은 압축의 성공·불명은 종료 뒤에야
 *  닫히고, 버리면 «정확히 N회» 가 거짓이 된다. 그래서 늦게 온 횟수는 더 큰 순서 번호로 카드를 바로잡는다.
 */
export const closeGauge = (threadKey: string): void => { stateOf(threadKey).closed = true; };

const LATE_MAX = 50;
/**
 * 끝난 작업까지 카드의 지금 값 — 끝난 작업은 진행 중 목록에 없고 `context.gauge` 는 재생되지 않아, 종료 뒤의 바로잡음을 놓친 화면이 종료 이벤트의 옛 값에 머문다.
 *  화면이 재접속 때 이미 받는 목록에 싣는다. 둘을 합친다:
 *  · `asked` — 화면이 들고 있는 카드의 좌표. 저장된 횟수를 읽으므로 데몬이 다시 떠도 맞다. 작업 좌표만.
 *  · 종료 뒤 바로잡힌 최근 50개 — 재생된 종료 이벤트로 **나중에** 설 카드라 화면이 아직 못 묻는다.
 */
export const lateGauges = (asked: readonly string[] = []): GaugeView[] =>
  [...new Set([
    ...asked.filter((k) => /^(?:worker|agent):[\w-]+$/.test(k)),
    ...[...states].filter(([, s]) => s.late === true).slice(-LATE_MAX).map(([k]) => k),
  ])].map(readGauge);

export interface RequestReport {
  /** 응답이 알려 준 모델 — 없으면 요청한 모델을 미확인으로 쓴다. */
  model?: string | undefined;
  inputTokens?: number | undefined;
}
export interface GaugeReporter {
  /** 요청을 보낸다 — 이 뒤에 맥락이 접히면 그 요청의 값은 낡은 것이다. 돌려준 표는 완료를 늦게 읽는 쪽이 `finish` 에 넘긴다. */
  begin(): number;
  /** 요청이 끝났다. 보고가 없으면 «—» 로 내려간다. 끝나지 못한 요청은 부르지 않는다. `sent` = 그 요청의 `begin` 표(없으면 마지막). */
  finish(report?: RequestReport, sent?: number): void;
  /** Claude SDK 가 스스로 접었다 — 세고, 이 압축이 올린 세대는 자기 다음 요청을 버리지 않는다. */
  selfCompacted(): void;
  /** 못 본 압축이 있을 수 있다. */
  unsure(): void;
}

/** 논리 턴이 시작할 때의 초기화 경계 — 못 읽으면 없음(관측이 턴을 막지 않는다. 보고자가 자기 시작 때로 대신한다). */
export const turnBoundaryOf = (channel: ChannelName, threadKey: string): number | undefined => {
  try { return getContextBoundary(channel, threadKey); } catch { return undefined; }
};

/** 턴 하나의 보고자 — 내부 호출이면 아무것도 안 한다. 관측이라 실패가 턴을 무르지 않는다. */
export const createGaugeReporter = (t: {
  threadKey: string;
  channel: ChannelName;
  internal?: boolean | undefined;
  requestedModel: string;
  effectiveWindowTokens: () => number | null;
  /** 논리 턴이 시작할 때의 초기화 경계(`RegionASdkInput.turnBoundary`) — 폴백한 어댑터도 턴의 처음을 기준으로 본다. */
  turnBoundary?: number | undefined;
}): GaugeReporter => {
  const safe = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A): void => {
    if (t.internal === true) return;
    try { fn(...a); } catch (e) { console.error("context-gauge: report failed:", e); }
  };
  let boundary = 0;
  let gen = 0;
  safe(() => {
    boundary = t.turnBoundary ?? getContextBoundary(t.channel, t.threadKey);
    watchCompactions(t.threadKey, () => hasThreadHistory(t.channel, t.threadKey));
    gen = stateOf(t.threadKey).gen;
  })();
  /** 턴 도중 `/clear` 됐다 — 이 턴의 나머지는 지운 대화의 맥락이다. */
  const cleared = (): boolean => getContextBoundary(t.channel, t.threadKey) !== boundary;
  return {
    begin: () => { safe(() => { gen = stateOf(t.threadKey).gen; })(); return gen; },
    finish: safe((r?: RequestReport, sent?: number) => {
      const s = stateOf(t.threadKey);
      if (s.closed || s.gen !== (sent ?? gen) || cleared()) return;
      const n = r?.inputTokens;
      const confirmed = typeof r?.model === "string" && r.model !== "";
      const model = confirmed ? (r!.model as string) : t.requestedModel;
      const inputTokens = typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null; // 0 은 미보고의 자리값
      s.measure = inputTokens === null ? null : {
        model, modelConfirmed: confirmed, inputTokens, at: Date.now(),
        ...basisOf({ inputTokens, effectiveWindowTokens: t.effectiveWindowTokens(), modelMaxTokens: lookupContextWindow(model) ?? null }),
      };
      publish(t.threadKey, s);
    }),
    selfCompacted: safe(() => {
      if (cleared()) return;
      const before = stateOf(t.threadKey).gen;
      recordSdkCompaction(t.threadKey);
      const s = stateOf(t.threadKey);
      if (gen === before) gen = s.gen;
      // 끝난 작업의 뒤 접기는 확정된 점유율을 두지만, 이 턴의 압축이면 그 값은 압축 전 것이다.
      if (s.closed && s.measure !== null) { s.measure = null; publish(t.threadKey, s); }
    }),
    unsure: safe(() => { if (!cleared()) markCompactionsUnsure(t.threadKey); }),
  };
};
