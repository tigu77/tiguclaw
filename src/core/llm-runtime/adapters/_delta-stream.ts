/**
 * 영역 A 어댑터 공유 — `llm.delta` 토큰 스트리밍 coalescer + fan-out.
 *
 * 진실 소스: `docs/decisions/2026-06-25-dashboard-chat-cc-parity.md` §5.2 + §6.2(D6)
 * + `_workspace/dashboard-cc-parity_region.md` §5.
 *
 * ★LLM-agnostic 하드게이트(원칙 #2): claude·codex·openai-agents 세 어댑터가
 * *동일 의미*의 `llm.delta` 를 발행한다. 델타 소스 위치는 어댑터마다 다르지만
 * (SDK assistant 청크 / SSE 파서 / 스트림 이벤트), 이 coalescer 를 셋이 공유하면
 * payload 모양·coalesce 정책(~80ms ∥ ~120자)·견고성(best-effort)이 코드 차원에서
 * 강제된다(parity DRY). 어댑터는 `push(delta)` 호출 + 종료 시 `flush()` 만.
 *
 * ★견고성: 모든 publish 는 try/catch — 스트리밍 발행 실패가 LLM turn 을 깨면 안 된다
 *   (delta 는 보조 점증 렌더, 권위 전체본은 channel.message.out). 발행 실패해도
 *   turn·최종본은 그대로 진행.
 *
 * ★depth-0 가드: 서브에이전트/매니저(depth>0) turn 의 토큰은 화면 버블 대상이 아니다
 *   (out 도 안 냄). 어댑터가 가드를 평가해 `enabled=false` 면 이 coalescer 는 no-op
 *   (push/flush 모두 무시) — 발행 비용 0, out↔버블 1:1 유지.
 *
 * ★raw SDK 구조 금지: delta 에는 순수 텍스트 증분만(누적본·sdk_message 아님).
 *
 * ★텍스트 세그먼트(`closeSegment()`, 2026-07-13, additive) — 대시보드 인터리브
 *   (`docs/decisions/2026-07-13-dashboard-turn-interleave.md`) 를 위해 `push()` 가
 *   흘리는 텍스트를 `llm.delta` 코얼레스 버퍼와 *별도*의 `segBuf` 에도 누적한다.
 *   `closeSegment()` 호출 시 `segBuf` 를 통째로 반환하고 비운다(비어 있으면
 *   `undefined` — no-op, 빈 세그먼트 발행 금지). 이 계층은 "언제 세그먼트를 닫을지
 *   정책 + 텍스트 누적"만 소유한다 — *발행*(`llm.activity kind:"text"`, seq 채번)은
 *   어댑터 몫이다(어댑터가 이미 가진 도구용 `activitySeq++` 를 그대로 재사용해야
 *   seq 정렬 순서 = 실제 발행 순서가 됨 — 이 파일의 내부 delta seq 와는 무관).
 *   `llm.delta` 스트리밍은 완전히 그대로(무변경·additive) — closeSegment 는 별개
 *   버퍼를 읽을 뿐 delta 파이프라인을 건드리지 않는다.
 */
import type { ExecutorId } from "../executor-registry.js";
import type { ChannelName } from "../../../channels/types.js";
import { getEventBus } from "../../eventbus.js";
import type { RegionADeltaPayload } from "../types.js";
import { releaseCitationHold, stepCitationStream } from "../../citation-markers.js";

/** coalesce 시간 윈도 — 마지막 flush 후 이 ms 경과 시 버퍼 flush. 사람 눈 "타이핑" 하한. */
const COALESCE_MS = Number(process.env.TIGUCLAW_DELTA_COALESCE_MS ?? 80);
/** coalesce 글자 상한 — 윈도 내 토큰 폭주(긴 코드블록) 시 즉시 flush(레이턴시 가드). */
const COALESCE_CHARS = Number(process.env.TIGUCLAW_DELTA_COALESCE_CHARS ?? 120);

export interface DeltaStreamConfig {
  /** depth-0 가드 결과 — false 면 coalescer 는 완전 no-op(발행 0). */
  enabled: boolean;
  channel: ChannelName;
  threadKey: string;
  adapter: "claude" | "codex" | "openai" | ExecutorId;
  /** 어댑터가 아는 시점의 사용 모델(있으면). 없으면 publish 시 생략. */
  model?: string;
  /** 보고 기본 생략 턴(`input.reportOmittable`)이면 `"internal"` — 델타마다 그대로 싣는다(`RegionADeltaPayload.audience`). */
  audience?: "internal";
}

export interface DeltaStream {
  /** 증분 텍스트 조각 적재 — coalesce 정책(시간∥글자)에 따라 묶여 발행된다. */
  push(delta: string): void;
  /** turn 종료 직전 잔여 버퍼 강제 발행(꼬리 유실 0) + 타이머 정리. 멱등. */
  flush(): void;
  /** 현재 모델 갱신(어댑터가 늦게 알게 되는 경우). best-effort 라벨. */
  setModel(model: string | undefined): void;
  /**
   * 도구 경계 직전(또는 턴 종료)까지 `push()` 로 누적된 텍스트를 통째로 반환하고
   * 세그먼트 버퍼를 비운다(`llm.delta` 코얼레스 버퍼와는 별개 — 그쪽은 안 건드림).
   * 누적분이 없으면 `undefined`(no-op — 호출측이 빈 세그먼트를 발행하지 않게).
   * seq 채번·`llm.activity` 발행은 호출측(어댑터) 책임 — 이 함수는 텍스트만 준다.
   */
  closeSegment(): string | undefined;
}

/** no-op 인스턴스 — enabled=false(depth>0) 시 어댑터 코드 분기 없이 동일 API. */
const NOOP: DeltaStream = {
  push: () => {},
  flush: () => {},
  setModel: () => {},
  closeSegment: () => undefined,
};

/**
 * coalescing delta 발행기 생성.
 *
 *  - `push(d)`: 버퍼에 누적. 버퍼가 COALESCE_CHARS 도달 → 즉시 flush. 아니면
 *    COALESCE_MS 타이머 예약(이미 예약돼 있으면 유지).
 *  - 타이머 만료 / 글자 상한 / 명시 flush → 버퍼를 1개 `llm.delta` 로 publish.
 *  - `flush()`: turn 종료 시 잔여 발행 + 타이머 클리어(누수 0).
 *
 * setInterval 아님 — push 가 있을 때만 setTimeout 1개. push 없는 구간엔 타이머도 없음.
 */

/**
 * 인라인 제안 표식 — 화면 스트림에서 **가린다** (2026-08-25).
 *
 * 최종 응답에서 태그를 뜯는 건 코어(`callAdapter` 반환 직후)가 한다. 그런데 대시보드는
 * `llm.delta` 를 **실시간으로 그린다**(`js/sse.js`). 그래서 최종본만 벗기면 사용자는
 * 답이 끝나는 순간 `<next-message>…` 가 화면에 잠깐 떴다가 사라지는 걸 본다.
 *
 * ★여기가 세 어댑터의 **공유 길목**이라 한 곳에서 닫힌다(claude·codex·openai 동일).
 * ★이 억제는 **화면에만** 적용된다 — 최종 `text` 는 어댑터의 별도 누적(claude=SDK result,
 *  codex=SSE finalText)에서 오므로 제안 추출은 그대로 동작한다.
 * ★청크 경계를 넘어 쪼개질 수 있다(`<next-` + `message>`). 그래서 **태그의 접두가 될 수
 *  있는 꼬리는 보류**했다가 다음 청크와 이어 판정한다 — 안 그러면 반쪽 태그가 새어 나간다.
 */
const OPEN_RE = /<\s*next[-_ ]message\s*[^>]*>/i;
const CLOSE_RE = /<\s*\/\s*next[-_ ]message\s*>/i;
/** 아직 태그가 될 **가능성이 있는** 꼬리인가 — `<`, `</n`, `<next-mess` … */
const PARTIAL_RE = /^<\s*\/?\s*(n(e(x(t([-_ ](m(e(s(s(a(g(e\s*)?)?)?)?)?)?)?)?)?)?)?)?$/i;

/**
 * 스트림 한 조각을 **상태와 함께** 가른다. 순수 함수 — 검사가 실행으로 본다.
 *
 * ★2026-08-25 적대 검토 P2: 종전엔 여는 태그를 보면 그 턴의 나머지를 **영구히** 버렸다
 *  (되돌릴 수 없는 래치). 그래서 ①태그 뒤에 모델이 이어 쓰면 채팅 버블과 턴 뷰가 **서로
 *  다른 답**을 보여줬고 ②codex 의 삼킨-실패 안내(`deltaStream.push` 로 화면에 미는 것)가
 *  통째로 사라졌다 — 2026-08-08 사고("도구 카드만 남고 텍스트가 사라졌다")의 재발 경로다.
 *  이제 **닫는 태그에서 해제**한다: 억제 구간은 태그 안쪽뿐이다.
 */
export const stepSuggestionStream = (
  pending: string,
  suppressing: boolean,
): { emit: string; hold: string; suppressing: boolean } => {
  let out = "";
  let buf = pending;
  let sup = suppressing;
  for (;;) {
    const re = sup ? CLOSE_RE : OPEN_RE;
    const m = re.exec(buf);
    if (m !== null) {
      if (!sup) out += buf.slice(0, m.index); // 태그 앞은 정상 본문이다.
      buf = buf.slice(m.index + m[0].length);
      sup = !sup;
      continue;
    }
    // 태그가 없다 — 꼬리가 **태그의 시작일 수 있으면** 다음 청크와 이어 보려고 보류한다.
    const at = buf.lastIndexOf("<");
    const tail = at >= 0 && !buf.slice(at).includes(">") ? buf.slice(at) : "";
    const hold = tail !== "" && tail.length <= 24 && PARTIAL_RE.test(tail) ? tail : "";
    if (!sup) out += buf.slice(0, buf.length - hold.length);
    return { emit: out, hold, suppressing: sup };
  }
};

export function createDeltaStream(config: DeltaStreamConfig): DeltaStream {
  if (!config.enabled) return NOOP;

  const bus = getEventBus();
  let buf = "";
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let model = config.model;
  // closeSegment() 전용 누적 버퍼 — coalesce 버퍼(buf)와 완전 별개(타이머 없음,
  // push() 시 동기 적재만). 이래야 setTimeout 지연이 세그먼트 경계 순서를 안 깬다.
  let segBuf = "";
  // 제안 표식 억제 상태 — **태그 안쪽만** 가린다(닫는 태그에서 해제, 적대 검토 P2).
  let suppressing = false;
  let heldTail = "";
  // 인용 표식(Codex 웹 검색) — 안 닫힌 표식을 다음 조각과 이어 판정하려 붙든다(`citation-markers.ts`).
  let citeHeld = "";
  let citeEat = false;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const emit = (): void => {
    clearTimer();
    if (buf.length === 0) return;
    const delta = buf;
    buf = "";
    // best-effort — publish 실패가 LLM 루프를 끊지 않게(보조 렌더, 전체본은 out 권위).
    try {
      bus.publish({
        type: "llm.delta",
        ts: Date.now(),
        payload: {
          channel: config.channel,
          threadKey: config.threadKey,
          adapter: config.adapter,
          ...(model !== undefined ? { model } : {}),
          seq: seq++,
          delta,
          ...(config.audience !== undefined ? { audience: config.audience } : {}),
        } satisfies RegionADeltaPayload,
      });
    } catch {
      // 무시 — 다음 델타·최종본(out)으로 자가치유. context 위생: 발행측에서 닫음.
    }
  };

  return {
    push(delta: string): void {
      if (delta.length === 0) return;
      // ★인용 표식을 먼저 걷는다 — 제안 태그 판정과 독립이라 앞에 둔다(표식이 태그 안에 있든 밖이든 화면엔 안 나간다).
      const cite = stepCitationStream(citeHeld + delta, citeEat);
      citeHeld = cite.hold;
      citeEat = cite.eatSpace;
      if (cite.emit.length === 0) return;
      feed(cite.emit);
    },
    flush(): void {
      releaseCite();
      // 보류분은 태그가 아니었던 것으로 확정 — 내보낸다(안 그러면 마지막 몇 글자가 사라진다).
      // 억제 중이면 그 꼬리는 태그 **안쪽**이므로 버린다.
      if (!suppressing && heldTail.length > 0) {
        segBuf += heldTail;
        buf += heldTail;
      }
      heldTail = "";
      emit(); // 잔여 발행 + 타이머 클리어(멱등 — buf 비면 no-op).
    },
    setModel(m: string | undefined): void {
      if (m !== undefined) model = m;
    },
    closeSegment(): string | undefined {
      releaseCite();
      // ★보류분을 여기서 확정한다 — 세그먼트 경계(도구 호출·턴 종료)를 태그가 가로지를 수는
      //  없다(태그는 답변 끝에 한 덩어리로 나온다). 안 흘려보내면 `<` 로 끝나는 정상 텍스트의
      //  마지막 몇 글자가 조용히 사라진다("본문은 한 글자도 안 깎는다"는 이 기능의 계약이다).
      if (!suppressing && heldTail.length > 0) {
        segBuf += heldTail;
        buf += heldTail;
        heldTail = "";
      }
      if (segBuf.length === 0) return undefined; // 빈 세그먼트 — no-op.
      const text = segBuf;
      segBuf = "";
      return text;
    },
  };

  /** 걷어 낸 조각을 제안 태그 판정에 넘기고 화면 버퍼에 싣는다. */
  function feed(text: string): void {
    const split = stepSuggestionStream(heldTail + text, suppressing);
    heldTail = split.hold;
    suppressing = split.suppressing;
    if (split.emit.length === 0) return; // 전부 태그 안쪽이거나 보류 — 화면엔 아직 없다.
    const shown = split.emit;
    segBuf += shown; // closeSegment() 용 — coalesce 타이머와 무관하게 즉시 동기 적재.
    buf += shown;
    if (buf.length >= COALESCE_CHARS) {
      emit(); // 글자 상한 — 즉시 flush(레이턴시 가드).
      return;
    }
    if (timer === undefined) {
      timer = setTimeout(emit, COALESCE_MS); // 시간 윈도 — 마지막 적재 후 ~80ms.
    }
  }

  /** 끝났는데 안 닫힌 표식 — 출처면 버리고 아니면 제어 문자만 빼서 흘린다. */
  function releaseCite(): void {
    if (citeHeld.length === 0) return;
    const rest = releaseCitationHold(citeHeld);
    citeHeld = "";
    if (rest.length > 0) feed(rest);
  }
}
