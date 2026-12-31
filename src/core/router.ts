/**
 * 라우터 — 입력 메시지를 LLM 런타임으로 dispatch.
 *
 * 진실 소스: `_workspace/region_unification_architect_contract.md` (결정 1·2).
 * V8 영역 통합: 영역 A/B 구분·prefix·분류 전부 폐기. 단일 파이프라인 pass-through.
 * 깊은 사고는 prefix 가 아니라 비서가 부리는 능력(서브에이전트 모델 지정 경로).
 */
import type { RegionASdkOutput } from "./llm-runtime/types.js";
import { turnActionsFor } from "./turn-action-shape.js";
import type { IncomingMessage } from "../channels/types.js";
import type { SteeringChannel } from "./steering.js";
import {
  clearSessionModelOverride,
  isHumanSessionKey,
  setSessionChannelMeta,
  SESSION_STORAGE_CHANNEL,
} from "../store/sessions.js";
import { resolveSessionId } from "./threadkey.js";
import { isUserTurnMessage } from "./steering.js";
import { runClaude } from "./claude.js";
import { resolveModelChain } from "./llm-runtime/index.js";
import { resolveSessionModelSelection, watchSessionModel } from "./session-model-selection.js";

/**
 * 이 턴이 세션의 «마지막 인입 채널·주소»(`setSessionChannelMeta`)를 정하나 — **사람 인입**만(출처 표식이 없거나 `inbound`).
 * ★`synthetic` 으로 가르지 않는다 — 끼워넣기 잔여 재주입(`steering.ts`)은 `synthetic` 이지만 사용자가 실제로 보낸 말의 복사본이라
 *  출처 표식이 없고, 그 채널·주소 쌍이 사용자 것이다. 내부 합성 턴은 만드는 자리에서 출처를 적는다(`TurnOrigin`).
 */
export const capturesSessionChannelMeta = (msg: Pick<IncomingMessage, "turnOrigin">): boolean => isUserTurnMessage(msg);

export interface RouteOutput {
  text: string;
  /**
   * 이 턴에 **실제로 응답한 모델**(어댑터가 보고하면). 요청한 프로파일이 아니라 결과다 —
   * 폴백·쿨다운으로 갈리므로 관측·표시는 이 값을 써야 한다(2026-07-27).
   * 미보고 어댑터는 생략(거짓값 금지).
   */
  model?: string;
  /** 이 턴에 실제로 보낸 추론 강도 — 런타임 output 그대로(없으면 생략). */
  reasoning?: string;
  /** 런타임 output 의 사용량 그대로 — 턴 비용은 받는 쪽이 `turnSpend` 한 곳에서 고른다. */
  usage?: RegionASdkOutput["usage"];
  /** 완료 턴 표식 — 런타임 output 그대로(저장이 확인된 턴에만). 답과 함께 화면 기록에 남는다. */
  turn?: RegionASdkOutput["turn"];
  /**
   * LLM 런타임 output 에서 그대로 전달 — 이 turn 응답을 트리거 메시지 직접 답글로 마킹.
   */
  replyToTrigger?: boolean;
  /** 생략 증명 — 런타임 output 그대로(어댑터가 깨끗한 종료에서만 싣고, 호스트 안내가 붙으면 지워진 뒤). 소비는 핸들러(허용 메시지일 때만). */
  reportOmitted?: true;
  /** 건넬 것이 없는 종료 — 런타임 output 그대로(보일 글도 돈 도구도 없다). 소비는 채널 출구(`deliverTurnReply` — 실제로 나갈 글도 없을 때만 실패로 올린다). */
  emptyAnswer?: true;
  /**
   * 인라인 다음-메시지 제안 — 런타임이 답변 꼬리에서 뜯어낸 한 줄(2026-08-25).
   * `text` 에선 이미 제거돼 있다. 없으면 미지정("확신 없음"이지 실패가 아니다).
   */
  nextSuggestion?: string;
  /**
   * 세션 모델 override 가 런타임에 거부되어 자동 폴백했음을 호출자에게 통과.
   * (고지 문구는 이미 text 에 facade 가 덧붙였음 — 이 필드는 관측/메타 용.)
   */
  modelOverrideRejected?: { requested: string; fellBackTo: string };
  /** 런타임 output 그대로 — `text` 끝에 붙은 런타임 안내(대화 기록 화면이 통지 행으로 가른다, `deliverTurnReply`). */
  runtimeNotice?: string;
}

export const route = async (
  msg: IncomingMessage,
  // 2층 턴 타임아웃 신호 (additive, 2026-06-17). 핸들러가 턴당 AbortController 의
  // signal 을 운반 → runRegionA(input.abortSignal) → 어댑터가 1층 idle AC 와 OR 결합.
  // 미전달(스케줄러 등 비채널 turn) = undefined = 현행 1층-only 동작 그대로(회귀 0, TT-I7).
  // router 는 신호를 *소비하지 않고 그대로 운반만* 한다(router 순수성 유지).
  //
  // toolPolicy (additive, 2026-06-18, custom-endpoints contract §7-3): 이 턴에 적용할
  // 도구 정책. 커스텀 HTTP 엔드포인트(restricted=mode:none)가 무인 full-turn 의 blast
  // radius 를 가두기 위해 주입한다. abortSignal 운반과 완전 동형 — router 는 값을
  // *소비/해석하지 않고* runClaude input.toolPolicy 로 그대로 운반만 한다(router 순수성).
  // 미전달(채널·스케줄러 등 기존 호출자) = undefined = 전체 도구 = 현행 동작(회귀 0).
  opts?: {
    abortSignal?: AbortSignal;
    toolPolicy?: { mode: "none" } | { mode: "allow"; names: string[] };
    // mid-turn steering (additive, 2026-07-16, ADR 2026-07-16-midturn-steering §5). 핸들러가
    // turn 별 SteeringChannel 을 만들어 운반 → runClaude input.steering 으로 그대로 전달(router
    // 순수성 — 소비/해석 0, abortSignal·toolPolicy 운반과 동형). 미전달(STEERING_ENABLED off·
    // 스케줄러·매니저 등) = undefined = 어댑터 미주입 = 현행 동작(회귀 0).
    steering?: SteeringChannel;
    /**
     * 이 턴을 돌릴 **모델 프로파일 이름**(additive, 2026-08-01). 커스텀 엔드포인트가
     * 자기 정의(`model:`)로 주입한다 — 엔드포인트도 에이전트·스킬과 같은 데이터이고,
     * 에이전트는 이미 자기 정의로 모델을 고른다(같은 부류의 비대칭 제거).
     * `toolPolicy` 운반과 완전 동형 — router 는 **소비/해석하지 않고 그대로 운반만** 한다.
     * 미전달(채널·스케줄러 등 기존 호출자) = undefined = 기본 풀 = 현행 동작(회귀 0).
     */
    modelProfile?: string;
    // ── 채널/세션 분리 (ADR 2026-07-15 §D1/§D2/§D3) — 웨이브2b(daemon 채널)가 채운다 ──
    // 채널이 자기 정체성을 threadKey 에 인코딩하던 것을 코어 resolver 단일 정의점으로 대체.
    //
    // ★계약(웨이브2b): 실제 채널(telegram/cli/대시보드/http)은 이 `session` 을 넣어
    //   route() 에 인입을 세션으로 정규화하라고 지시한다. 넣으면 route() 는:
    //     1) sessionId = resolveSessionId(msg.channel, channelAddress, explicitSessionId)
    //        - 셀렉터 없는 채널(telegram·cli·http default): explicitSessionId 생략
    //          → DEFAULT_SESSION_ID(기본 세션). 대시보드: 활성 탭 세션 id 를 explicitSessionId
    //          로 전달 → 그대로 통과.
    //     2) 세션-정체성(resume/context/summaries/model override)을 (SESSION_STORAGE_CHANNEL,
    //        sessionId) 로 read/write — 인입 채널이 아니라 **세션의 함수(canonical 상수)** 로
    //        키잉해야 기존 dashboard 기본 세션의 resume/transcripts 를 계승(파편화 0).
    //     3) 표시·감사(activity·delta·chat_log·outbound)는 msg.channel(실채널) 유지 +
    //        setSessionChannelMeta 로 last_channel/target 캡처(비동기 outbound 기본 목적지).
    //   ★큐 정합: 웨이브2b 는 enqueueThreadTurn(직렬 큐)·inflightTurns(/stop)가 sessionId
    //     단독 키로 돌도록, route() 호출 **전에** msg.threadKey = sessionId 로 세팅해야 한다
    //     (resolveSessionId 는 순수·멱등이라 채널·route 가 같은 sessionId 를 본다).
    //
    // ★미전달(스케줄러·매니저·서브에이전트·file-watch·엔드포인트·웨이브2b 이전 채널) →
    //   현행 동작: msg.threadKey 를 세션 id 로, msg.channel 로 세션-정체성 저장(회귀 0).
    //   §0 단방향: route() 는 채널명으로 분기하지 않는다 — 셀렉터 유무는 호출부가
    //   explicitSessionId 전달 여부로 표현하고, canonical 상수는 store 소유.
    session?: {
      /** 세션 셀렉터가 있는 채널(대시보드 활성 탭)이 명시한 세션 id. 없으면 DEFAULT. */
      explicitSessionId?: string;
      /** 배달 좌표(telegram chatId, http threadKey). resolver (b)확장점 + 메타 캡처·outbound. */
      channelAddress?: string;
    };
  },
): Promise<RouteOutput> => {
  // 세션 정체성 정규화 (opt-in) — 위 계약 참조. 미전달이면 현행 passthrough(회귀 0).
  const normalize = opts?.session !== undefined;
  const channelAddress = opts?.session?.channelAddress ?? msg.channelAddress;
  const sessionId = normalize
    ? resolveSessionId(
        msg.channel,
        channelAddress,
        opts?.session?.explicitSessionId,
      )
    : msg.threadKey;
  // 세션-정체성 저장 채널 — 정규화 시 canonical 상수(세션의 함수), 아니면 인입 채널(현행).
  const sessionChannel = normalize ? SESSION_STORAGE_CHANNEL : msg.channel;
  // 세션 모델 override (`/model <provider:model[,provider:model...]>` 로 설정) 조회.
  // 콤마 멀티스펙 풀 지원(2026-06-02) — 단일에서 풀로 확장.
  // 있으면 풀(여러 spec)로 runClaude 에 주입 → resolveModelSpecs 가 opts.specs 우선
  // → env 폴백 무시. runPool 이 풀 순서대로 시도(첫 성공 반환) → 풀 내 폴백은 이미 됨.
  // 빈 풀(유효 0) → specs 미주입 → 기본 동작(세션 기본 프로파일 → 빌트인).
  // override 풀 *전체*가 모델거부로 소진되면 facade 가 env 풀로 1회 폴백 +
  // modelOverrideRejected 신호 → 아래에서 깨진 override DB clear (의미 불변).
  // canonical 저장(`/model` 핸들러) 덕에 parseModelSpecList 는 항상 성공이나, DB 에
  // 구버전 무효 문자열이 남아있을 가능성 대비 빈 풀 가드 유지(env 폴백).
  // 세션-정체성 키 = (sessionChannel, sessionId) — override 조회도 canonical 키로.
  const selection = resolveSessionModelSelection(sessionChannel, sessionId);
  const overrideRaw = selection.raw;
  const overridePool = selection.pool;
  const appliedProfile = selection.appliedProfile;
  const endpointChain =
    opts?.modelProfile !== undefined && opts.modelProfile !== ""
      ? resolveModelChain(opts.modelProfile, process.cwd())
      : [];

  // 이 턴의 채널·주소가 사용자 것인가 — 세션 메타 캡처(아래)와 빠진 이력 안내의 받는 곳이 **같은 판정**을 쓴다(2026-11-19).
  const userTurn = normalize && capturesSessionChannelMeta(msg);
  // 이 턴을 기다리는 사용자의 좌표 — 잔여 재주입이면 남은 사람 입력의 좌표(`waiterReach`, 그 턴을 연 메시지가 합성 턴이어도), 사람 턴이면 이 턴의 것.
  const waiting = msg.waiterReach ?? (userTurn ? { channel: msg.channel, ...(channelAddress !== undefined ? { address: channelAddress } : {}) } : undefined);
  const out = await runClaude(
    {
      text: msg.text,
      // 세션 id — 정규화 시 resolveSessionId 결과(채널 무관), 아니면 현행 threadKey.
      // 어댑터·런타임의 세션-정체성/활동 좌표가 이 값을 세션 단위 키로 본다.
      threadKey: sessionId,
      // 실채널(표시·감사·outbound·prompt 좌표) — 정체성/표시 2분리(§D3).
      channel: msg.channel,
      // 세션-정체성 저장 채널(canonical) — 정규화 시에만 실어보냄. 미지정 → 어댑터가
      // channel 폴백(회귀 0). 어댑터의 getSession/loadThreadHistory/saveSession 등이 이 값을 봄.
      ...(normalize ? { sessionChannel } : {}),
      // 이 턴의 모델 선택을 읽은 좌표(위 `resolveSessionModelSelection` 과 같은 키) — 정규화된 사람의 대화일 때만(2026-12-03, `model_profile`).
      //  엔드포인트(일회 nonce 좌표)·정규화 안 된 턴은 싣지 않는다 — 거기 쓴 선택은 다음 턴·대시보드가 읽지 않는다.
      ...(normalize && isHumanSessionKey(sessionId) ? { modelSelection: { channel: sessionChannel, sessionId }, modelUnchanged: watchSessionModel(sessionChannel, sessionId) } : {}),
      // 배달 좌표 캡처 — notifyDestFromCoords 가 세션 id 파싱 대신 우선 사용(§D3).
      ...(channelAddress !== undefined ? { channelAddress } : {}),
      attachments: msg.attachments,
      // ★출처를 **한 번** 정한다 (2026-09-21, Codex 설계). 여기가 유일한 전달점이다 —
      //  어댑터는 수치를 찍지만 출처를 모르고, `synthetic` 은 `index.ts` 에서 끝난다.
      //  ★`inbound` 는 «정규 인입 경로» 라는 뜻이지 «사람이 쳤다» 가 아니다.
      //   라우터를 우회하는 직접 호출은 미지정으로 남아 로그가 `unknown` 을 찍는다.
      turnOrigin: msg.turnOrigin ?? (msg.synthetic === true ? "synthetic-other" : "inbound"),
      // 보고 기본 생략 허용 — 메시지의 필드 하나로만(notify-owner-report-contract §3-1). 출처 표식(`turnOrigin`)으로 만들지 않는다.
      ...(msg.reportDefault === "omit" ? { reportOmittable: true as const } : {}),
      // 기다리는 사용자의 좌표 — «앞선 대화가 다 실리지 못했다» 안내의 받는 곳(`RegionASdkInput.userWaiting`). 합성 턴은 없음.
      ...(waiting !== undefined ? { userWaiting: waiting } : {}),
      // 트리거가 사람의 대화에 넣은 턴(만든 대화에서 처리되는 파일 감시)의 표식 — 모델 컨텍스트의 «감시(#id)의 실행» 줄(2026-10-20).
      ...(msg.triggerRun !== undefined ? { triggerRun: msg.triggerRun } : {}),
      ...(msg.promptAnswer !== undefined ? { answersPrompt: true as const } : {}),
      ...(msg.recoveryNotice !== undefined ? { recoveryNotice: msg.recoveryNotice } : {}),
      ...(msg.notifyDest !== undefined ? { notifyDest: msg.notifyDest } : {}),
      // egress 끔도 같은 길로 — 이 턴에서 띄운 잡의 보고가 같은 제한을 따른다(2026-12-15, `worker-jobs` `turnReachOf`).
      ...(msg.noEgress === true ? { noEgress: true as const } : {}),
      // 축1(2026-06-25) — 선택지 제시 클로저를 sendAttachment 와 동일 경로로 운반.
      // ★합성 턴은 빠진 자리를 이 세션의 사용자 턴 모양대로 채운다 — 도구 목록이 같아야 이력 캐시가 안 깨진다
      //  (turn-action-shape.ts). 사용자 턴은 모양을 기록하고 그대로 간다.
      ...turnActionsFor(sessionId, {
        synthetic: msg.synthetic === true,
        ...(msg.sendAttachment !== undefined ? { sendAttachment: msg.sendAttachment } : {}),
        ...(msg.presentOptions !== undefined ? { presentOptions: msg.presentOptions } : {}),
      }),
      // ★플러그인 도구는 **`runRegionA` 가 채운다** (2026-08-29). 종전엔 여기 한 곳뿐이라
      //  router 를 안 지나는 호출(스케줄·파일감시·서브에이전트·매니저)이 전부 플러그인
      //  도구 0개였다. 좌표는 저쪽 입력에도 다 있으므로 여기서 다시 만들지 않는다 —
      //  두 곳이 각자 만들면 그게 곧 두 벌의 판단이다.
      // 2층 턴 타임아웃 — 핸들러가 만든 turn signal 을 어댑터까지 운반. 미전달 시
      // undefined → 어댑터가 idle AC 만 link → 1층-only(회귀 0, TT-I7).
      abortSignal: opts?.abortSignal,
      // 도구 정책 운반(custom-endpoints §7-3) — 미전달 시 undefined = 전체 도구(회귀 0).
      toolPolicy: opts?.toolPolicy,
      // mid-turn steering 소스 운반(ADR 2026-07-16 §4/§5) — 미전달 시 undefined = 어댑터
      // 미주입 = 현행(회귀 0). P0 = 운반만; 어댑터 소비는 P1.
      steering: opts?.steering,
    },
    // 모델 선택 우선순위 (2026-08-01):
    //  ①세션 override(`/model`) — 사람이 런타임에 명시한 지시라 가장 세다.
    //  ②엔드포인트 정의의 `model:` 프로파일 — 그 엔드포인트의 기본값(에이전트 `model:` 과 동형).
    //  ③미지정 = 기본 풀(현행).
    //  ★엔드포인트 턴은 세션 override 를 미리 심을 수 없으므로(키가 nonce 를 포함) 실질적으로
    //   ②가 적용된다. 그래도 순서를 명시해 둔다 — 나중에 override 가 도달 가능해져도
    //   "사람의 명시 지시가 데이터 기본값을 이긴다" 가 유지되게.
    overridePool.length > 0
      ? { specs: overridePool }
      : endpointChain.length > 0
        ? { chain: endpointChain }
        : undefined,
  );

  // 세션의 마지막 인입 채널+주소 캡처(§D3) — 비동기 outbound(매니저 완료·능동발신) 기본 목적지.
  // saveSession(runClaude 내부 persistOutput)이 세션 행을 만든 *직후* 이므로 UPDATE-only 성립.
  // 정규화 인입만 캡처(실채널=msg.channel, 주소=channelAddress). 세션 id 파싱 의존 대체(§1.3).
  // 행 없음(응답 실패로 saveSession 미실행)이면 UPDATE no-op(false) — 폴백 보존, 회귀 0.
  // ★사람 인입만 정한다(2026-11-19, docs/decisions/2026-11-19-tool-output-recovery-design.md §3-3) — 내부 합성 턴(작업자 완료·점검·알림,
  //  대화 안 예약·감시 실행, 가지 결론)이 덮으면 실행 채널과 보고 좌표 주소가 섞여(telegram + 대시보드 세션 id) 다음 턴의
  //  «함께 보낼» 텔레그램 사본이 `chat not found` 로 실패했다(뉴돌쇠 11-18·11-19).
  if (userTurn) {
    try {
      setSessionChannelMeta({
        channel: sessionChannel,
        threadKey: sessionId,
        lastChannel: msg.channel,
        lastChannelTarget: channelAddress ?? null,
      });
    } catch (e) {
      // 메타 캡처 실패는 턴을 절대 못 죽인다(관측/편의 메타일 뿐).
      console.error("route: setSessionChannelMeta failed:", e);
    }
  }
  // override 가 런타임에 거부되어 폴백한 경우 — 깨진 override 를 DB 에서 제거해
  // 다음 turn 정상화 (매 turn 경고 반복 방지). DB 쓰기는 router 경유(facade 는 순수).
  // 사용자가 다시 `/model` 로 지정하기 전까지는 env 풀(기본)로 동작.
  // ★턴 시작 때 읽은 그 값일 때만 지운다(2026-12-04) — 이 턴 안에서 비서가 `model_profile use_model` 로(또는 사용자가 `/model` 로) 새로 지정한 값은 남긴다.
  if (out.modelOverrideRejected !== undefined && overrideRaw !== null) {
    const cleared = clearSessionModelOverride(sessionChannel, sessionId, "rejected", overrideRaw);
    console.warn(
      `route: model override '${out.modelOverrideRejected.requested}' rejected → ` +
        `${cleared ? "cleared" : "kept (changed during the turn)"} (fell back to '${out.modelOverrideRejected.fellBackTo}') ` +
        `channel=${msg.channel} session=${sessionId}`,
    );
  }
  // route 로그 정렬(§1) — 실채널 + 세션 id. 정규화로 인입 채널≠세션-정체성 채널일 때
  // "via" 로 캡처 좌표를 남겨 감사(대시보드가 "텔레그램 경유" 를 알게)에 정합.
  console.log(
    `route channel=${msg.channel} session=${sessionId}` +
      (normalize && sessionChannel !== msg.channel
        ? ` store=${sessionChannel}`
        : "") +
      (channelAddress !== undefined ? ` addr=${channelAddress}` : "") +
      (overrideRaw !== null ? ` model_override=${overrideRaw}` : "") +
      (appliedProfile !== null ? ` model_profile=${appliedProfile}` : ""),
  );
  return {
    text: out.text,
    replyToTrigger: out.replyToTrigger,
    ...(out.reportOmitted === true ? { reportOmitted: true as const } : {}),
    ...(out.emptyAnswer === true ? { emptyAnswer: true as const } : {}),
    nextSuggestion: out.nextSuggestion,
    modelOverrideRejected: out.modelOverrideRejected,
    ...(typeof out.model === "string" && out.model !== "" ? { model: out.model } : {}),
    ...(typeof out.reasoning === "string" && out.reasoning !== "" ? { reasoning: out.reasoning } : {}),
    ...(out.usage !== undefined ? { usage: out.usage } : {}),
    ...(out.turn !== undefined ? { turn: out.turn } : {}),
    ...(out.runtimeNotice !== undefined ? { runtimeNotice: out.runtimeNotice } : {}),
  };
};
