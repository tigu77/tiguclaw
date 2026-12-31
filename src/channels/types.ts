import type { ChannelOutbound } from "../core/channel-outbound.js";

export type ChannelName = string;

export interface ReplyOptions {
  /**
   * 트리거 메시지에 대한 직접 답글로 렌더(채널 재량). 미지원 채널은 무시.
   * 추상적 의도 — 채널 raw(telegram reply_parameters 등)는 채널 어댑터 안에서만.
   */
  replyToTrigger?: boolean;
  /**
   * 이 답이 **실패한 턴의 오류 안내**다 — 채널은 무시한다(보내는 건 같다). 매니저 완료 턴의 전달 추적이
   * 이걸 «결과를 전했다» 로 세지 않게 하는 표식이다(그래야 raw 안전망이 결과를 대신 보낸다).
   */
  turnFailed?: boolean;
}

/** 중립 첨부 분류 — 채널이 자기 raw(telegram photo/document/voice 등)를 이 5종으로 매핑. */
export type AttachmentKind = "image" | "document" | "audio" | "video" | "voice";

/**
 * 채널-무관 중립 첨부. 특정 SDK content-block 포맷 비종속 (LLM-agnostic 절대 게이트).
 * V1 진실 소스 = `path` (양 어댑터가 native file 도구로 읽음). 어댑터가 자기 SDK 포맷으로
 * 변환하는 경계는 *어댑터 내부* 에만 — 채널은 path+메타 중립 타입만 만든다.
 *
 * contract: `_workspace/multimodal_input_architect_contract.md` §Q1.
 */
export interface Attachment {
  kind: AttachmentKind;
  /** IANA MIME (예 "image/jpeg", "application/pdf"). 불명 시 "application/octet-stream". */
  mimeType: string;
  /** <home>/data/attachments/... 절대경로. 채널 다운로드 후 저장 위치. 항상 채워진다. */
  path: string;
  /** 원본 파일명 (telegram document file_name 등). 없으면 path basename. */
  filename: string;
  /** 바이트 크기 (가드·로그·표시용). */
  bytes: number;
  /** 첨부와 함께 온 caption. V1 텔레그램 미사용 (text 가 caption 진실 소스). */
  caption?: string;
  /**
   * 오디오/음성 전사 결과 텍스트(additive, 2026-07-18 config-driven 전사).
   * ★코어(`runRegionA` 진입 seam `enrichTranscripts`)가 채운다 — 채널은 안 건드린다.
   * SDK 비종속 순수 텍스트(다른 중립 첨부 메타와 동류). 미설정 = 전사 미설정/실패/비대상
   * (image·document 등) → `formatAttachments` 가 현행 path-reference 그대로 렌더(회귀 0).
   * `kind==="audio"|"voice"` 첨부에만 채워지며, 값이 있으면 프롬프트에 전사 텍스트로 실린다.
   * contract: `_workspace/transcription_architect_contract.md` §1/§8.
   */
  transcript?: string;
}

/**
 * **턴이 어디서 시작됐나** — 진단 전용 메타데이터 (2026-09-21, Codex 설계).
 *
 * ★왜 필요한가: 수치(도구 목록·캐시 사용량)는 어댑터 로그에서 만나는데, **출처는 거기
 *  닿지 않는다.** `synthetic` 은 `src/index.ts` 에서 소비되고 끝나고, 완료 재주입과 점검
 *  재주입은 둘 다 `synthetic:true` 에 같은 `reason` 이라 서로 구분되지 않는다.
 * ★**분류이지 권한이 아니다.** `inbound` 는 «정규 인입 경로» 라는 뜻이고 «사람이 쳤다» 를
 *  증명하지 않는다. 모르는 경로는 `unknown` 으로 둔다 — 본문이나 `worker:` 접두로
 *  추론하지 않는다.
 * ★이 값은 모델 요청 body·headers·instructions·input·tools·prompt_cache_key 에
 *  **절대 들어가지 않는다.** 로그에만 찍힌다.
 * ★예외 하나 — `fork-carry` 는 진입점이 **끼워넣기 채널을 안 만드는** 데 쓴다(`src/index.ts`, 2026-10-15).
 */
export type TurnOrigin =
  | "inbound"
  | "worker"
  | "subagent"
  | "worker-completion"
  | "worker-checkin"
  /** 작업자가 `notify_owner` 로 보낸 알림을 세션 비서에게 넣은 턴(2026-10-25) — 진단용. */
  | "worker-notice"
  | "synthetic-other"
  /** 가지 결론 정리 턴 — 끼워넣기(steering)를 받지 않는다(그 사이 친 말이 결론에 섞인다). */
  | "fork-carry"
  /** 파일 감시가 **만든 대화 안**에 넣은 실행 턴(2026-10-20) — 진단용. */
  | "file-watch"
  /** 스케줄·타이머가 **만든 대화 안**에 넣은 실행 턴(2026-10-20) — 진단용. */
  | "schedule"
  /** 다른 대화에서 온 메시지를 받은 대화가 처리하는 턴(2026-12-26, `session-message.ts`) — 진단용. */
  | "session-message"
  | "unknown";

/**
 * 답글 대상 메시지 — `IncomingMessage.replyToRef`. `id` = **대화 기록 행 id**(`chat_log.id`) — 채널 메시지 id 가 아니다
 *  (텔레그램 message_id 는 채널 플러그인이 `chatIdForChannelMessage` 로 바꿔서 싣는다). 못 바꾸면 싣지 않는다(인용만).
 */
export interface ReplyRef {
  id: number;
  role?: "user" | "assistant";
}

/** 채널이 실제로 보낸·받은 메시지 id(여러 청크면 전부) — 대화 기록 행에 묶어 답글 원문을 정확히 짚는 재료. */
export interface ChannelMessageRef {
  address: string;
  messageIds: readonly (string | number)[];
}

export interface IncomingMessage {
  nextRequest?: { readonly k: number; diverted: boolean };
  seenNextStarts?: number;
  /** 턴 출처 — 진단용(위 `TurnOrigin`, `fork-carry` 만 끼워넣기 차단에 쓰인다). 미지정은 라우터가 기본값을 정한다. */
  turnOrigin?: TurnOrigin;
  /**
   * 이 턴을 **기다리는 사용자의 실채널·주소** — 끼워넣기 잔여 재주입(`buildReinjectMessage`)만 싣는다(2026-11-19). 재주입 메시지는 그 턴을 연
   *  메시지(예약·감시 같은 합성 턴일 수 있다)를 바탕으로 만들어 출처·좌표를 물려받으므로, 남은 사람 입력의 좌표를 여기 따로 든다. 라우터가
   *  «앞선 대화가 다 실리지 못했다» 안내의 받는 곳(`RegionASdkInput.userWaiting`)으로 쓴다. 채널·답 경로는 바꾸지 않는다.
   *  채널 출구(`deliverTurnReply`)도 이걸로 «합성 턴 도중 사람이 끼워넣은 말의 턴» 을 사람 턴으로 본다(2026-12-18 — 빈 답 실패 안내).
   */
  waiterReach?: { channel: ChannelName; address?: string };
  /**
   * 이 턴을 연 트리거 실행(2026-10-20) — 트리거가 **사람의 대화 안**에 턴을 넣을 때(만든 대화에서 처리되는 파일 감시) 라우터가 모델 입력까지 운반한다.
   *  모델 컨텍스트의 «이 턴은 감시(#id)의 실행» 줄이 이 값에서 나온다. 사람이 친 메시지엔 없다.
   */
  triggerRun?: import("../core/llm-runtime/types.js").TriggerRun;
  /** 이 메시지가 회수한 작업 보고의 «다시 보내는 중» 안내 — 새 턴으로 줄 설 때 싣고(`attachRecoveryNotice`), 라우터가 그 요청에만 넘긴다. */
  recoveryNotice?: import("../core/job-report-delivery.js").RecoveryNotice;
  /**
   * **줄에서 차례가 왔을 때 마지막으로 묻는다**(2026-10-20) — `null` 이면 그대로 돌고, 문자열이면 그 사유로 **돌지 않는다**(모델 호출 0).
   *  트리거가 사람의 대화 줄에 넣은 턴이 쓴다: 기다리는 사이 감시가 지워지거나 꺼지거나 대화가 사라졌으면 실행하지 않는다.
   *  ★판정은 넣은 쪽이 갖는다(코어는 묻기만) — 감시의 사정을 코어가 알 이유가 없다.
   */
  beforeTurn?: () => string | null;
  /**
   * **명시적인 사용자 보고 기본 생략 허용** — 작업자 알림 및 사용자가 선택한 확인용 트리거에서만 붙인다.
   * 모델의 깨끗한 종료 증명과 Stop 훅 이후 공통 게이트가 최종 생략을 판정한다. 출처·본문만으로 허용하지 않는다.
   */
  reportDefault?: "omit";
  /** 호스트가 증명에 따라 보고를 생략하고 기록 마감을 끝냈을 때만 호출. 모델 입력·허용·발송 통로 아님. */
  onReportOmitted?: () => void;
  /**
   * 이 턴의 **사람 도달 좌표**(2026-10-20 레드팀 P-2) — 실행되는 대화(채널·주소)와 결과가 나가는 곳이 다를 때(만든 대화에서 처리되는 감시: 대화는
   *  대시보드, 결과는 텔레그램). 라우터가 모델 입력의 `notifyDest` 로 나른다 → 그 턴이 띄운 매니저·서브의 완료 보고·쿨다운 알림이 여기로 간다.
   *  ★채널 주소(`channelAddress`)를 이 용도로 쓰지 않는다 — 그건 세션 채널 메타에 적혀, 그 대화의 다른 통지까지 엉뚱한 곳으로 보냈다.
   */
  notifyDest?: { channel: ChannelName; target: string | null };
  channel: ChannelName;
  channelUserId: string;
  threadKey: string;
  /**
   * 채널 주소 — outbound 배달 좌표(telegram chatId, http threadKey 등). 세션 정체성
   * (`threadKey`/세션 id)과 **별개** 필드로 운반한다(채널/세션 분리 ADR 2026-07-15 §D1/§D3).
   * 비동기 outbound(매니저 완료·능동발신)의 기본 목적지를 세션 id 에서 *파싱*하지 않고 여기서
   * *캡처* 하도록 하는 슬롯 — region/daemon 이 인입 시점에 채워 setSessionChannelMeta 로 세션
   * 메타(last_channel_target)에 적재한다. **어떤 어댑터도 이 값을 읽지 않는다**(순수 배달
   * 좌표, LLM-agnostic). additive — 미지정(cli 등 주소 없음/미채움 채널) = 현행 동작(회귀 0).
   * ★declaration only — 실제로 채우는 건 웨이브2(region/daemon).
   */
  channelAddress?: string;
  /**
   * 세션 정규화 지시(채널/세션 분리 ADR 2026-07-15 §D1/§D2) — 사용자 대면 채널
   * (telegram/cli/dashboard/http)이 인입 시 채워, daemon handler 가 `route(msg, {session})`
   * 로 세션 정체성을 정규화하게 한다(채널이 자기 정체성을 threadKey 에 인코딩하던 것을
   * 코어 resolver 단일 정의점으로 대체). 채널은 `resolveSessionId` 로 sessionId 를 구해
   * **route 호출 전에** `msg.threadKey = sessionId` 로 세팅(직렬 큐/`/stop` 정합)하고, 이
   * 필드로 route 에 정규화를 지시한다 — route 가 세션-정체성을 canonical `(http-bridge,
   * sessionId)` 로 read/write 하고 `setSessionChannelMeta` 로 실채널·주소를 캡처한다.
   *
   * 미지정(스케줄러·매니저 재주입·서브에이전트·file-watch·엔드포인트 등 내부 파생 turn)
   * = 현행 passthrough(회귀 0). **어떤 어댑터도 이 값을 읽지 않는다**(순수 세션 라우팅
   * 메타, `channelAddress`·`synthetic`·`correlationId` 계열의 LLM-agnostic 중립 필드).
   * shape 는 `route()` opts.session 과 동일(daemon handler 가 그대로 forward). additive.
   */
  session?: {
    explicitSessionId?: string;
    channelAddress?: string;
    /**
     * 이 명시 세션은 **선택지 발급자가 정한 답 좌표**다(2026-10-28 B3) — 채널이 세션을 스스로 고른다는 뜻이 아니다.
     *  채널 코드가 자기 보기 맵·발급 대장에서 명시 세션을 꺼낸 원답 경로(텔레그램 콜백·CLI 번호 답)에서만 붙인다. 요청 본문에서 읽지 않는다.
     */
    fromPromptAnswer?: true;
    /** 이 명시 세션은 카드 답이 든 **끼워넣기 재주입 한 번**을 위해 코어가 고정한 것이다(`buildReinjectMessage`) — 다음 재주입은 이것을 풀고 다시 정한다. */
    pinnedForCard?: true;
  };
  /**
   * 이 턴의 응답을 **인입 채널에 더해** 함께 배달할 *추가* 채널들(additive fan-out, ADR
   * 2026-07-16 §D4 Phase B2) — swap 아님. 대시보드 컴포저 체크박스 → http-bridge
   * `body.outboundChannels`. daemon handler 는 route() 후 인입 채널로 **항상** 답(현행 그대로)한
   * 다음, 이 목록의 각 채널(인입과 다르고 outbound-capable = 레지스트리 등록 + defaultOutboundTarget
   * 표명)에 대해 `deliverOutbound` 로 추가 배달한다("이 답도 텔레그램/슬랙에 보내"). 채널별 분기
   * 0(레지스트리 조회). push-to-telegram = 체크박스에 telegram 을 켠 인스턴스.
   *
   * 미지정/빈 배열(현행 모든 인입·슬래시·매니저·스케줄) = 인입 채널만(회귀 0, 코드경로 바이트 동일).
   * **어떤 어댑터도 이 값을 읽지 않는다**(순수 배달 라우팅 메타, `channelAddress`·`session`
   * 계열 LLM-agnostic 중립 필드). additive.
   */
  egressChannels?: string[];
  /**
   * **이 발화는 다른 채널로 복사하지 않는다** (2026-09-02).
   *
   * ★egress 는 «서버 설정 ∪ 메시지가 실어온 것» 이라, 설정에 telegram 이 있으면 프로그램이
   *  띄운 턴까지 전부 사용자 폰으로 간다 — 끌 방법이 없었다.
   * ★**한 방향만** 연다: 이 값은 «덜 보낸다» 만 할 수 있고, 없는 채널을 켜지는 못한다.
   *  자동 판정(세션 이름으로 «기계» 를 가려내기)은 안 한다 — 손목록이고, 스케줄 실패
   *  알림처럼 **정말 가야 하는 것**을 조용히 막을 수 있다. 보내는 쪽이 자기 의도를 안다.
   */
  noEgress?: boolean;
  /**
   * 이 메시지의 `reply` 가 **실제로 배달되는 좌표** — egress fan-out 중복 차단용 (2026-08-25).
   *
   * ★왜 필요한가: fan-out 은 종전에 `채널 이름`으로 중복을 걸렀다(`ch === input.channel`).
   *  보통은 그게 맞다 — 대시보드로 들어온 메시지는 대시보드로 답하니 이름이 곧 배달지다.
   *  그런데 **매니저 완료 재주입**은 다르다: `channel` 은 잡을 띄운 채널(`scheduler`)인데
   *  `reply` 는 잡의 목적지(telegram)로 나간다. 이름이 안 겹치니 가드가 안 걸리고 같은
   *  본문이 텔레그램으로 **두 번** 갔다(2026-08-25 실측: 08:11:29 · 08:11:31, 4,562자 동일).
   *
   * ★그래서 이름 대신 **좌표**를 준다. 미지정이면 종전 동작 그대로(회귀 0) — 일반 인입은
   *  이름 비교로 충분하므로 채널들이 이 필드를 채울 필요가 없다.
   */
  replyTarget?: { channel: string; target: string | null };
  text: string;
  /**
   * 답글(reply) 원문 — 채널이 reply_to 메시지의 텍스트를 실으면 핸들러가 프롬프트에
   * 인용 주입(LLM-agnostic 단일 지점, 양 어댑터 동일). 미설정 = 답글 아님/미지원 채널
   * (cli·http-bridge). additive — 회귀 0.
   */
  replyToText?: string;
  /**
   * 답글 대상 메시지가 **어느 행인지**(2026-10-19) — 인용이 길어 가운데를 줄였을 때 비서가 그 전문을 `search_conversations(id)` 로
   * 정확히 다시 읽는 재료. 채널이 대화 기록 행 id 로 바꿀 수 있을 때만 싣는다(시각으로 «가까운 메시지» 를 고르지 않는다).
   */
  replyToRef?: ReplyRef;
  /**
   * 답글 대상 **말풍선의 화면 시각**(대시보드, 2026-10-23) — 카드 위 «↩ 원문» 을 눌렀을 때 옮겨 갈 좌표일 뿐이다(모델에 싣지 않는다).
   *  행 id 를 못 받은 말풍선(도구를 쓴 턴의 답 등)도 옮겨 갈 수 있게. 쓰는 곳은 `core/reply-preview.ts` 하나.
   */
  replyToAt?: number;
  /** 이 인입 메시지의 채널 메시지 id(텔레그램 message_id 등) — 대화 기록 행에 묶여, 나중에 이 메시지에 단 답글이 원문을 짚는다. */
  channelMessageRef?: ChannelMessageRef;
  /** 신규 additive — 미지정/빈 배열 = 현행 text-only 경로 (회귀 0). */
  attachments?: Attachment[];
  /**
   * 내부 기원 합성 turn 표식(additive) — 매니저 done 재주입(buildCompletionPrompt) 등
   * *사용자가 보낸 게 아닌* turn. 미지정/false = 실제 인바운드(현행 동작, 회귀 0).
   * 핸들러는 이 플래그일 때 `channel.message.in` 관측 발행을 스킵한다 — 내부 스캐폴딩
   * 텍스트가 대시보드에 "나(user)" 메시지로 새는 걸 막는다. 라우팅·발송·직렬화 등
   * 나머지 처리는 실 인바운드와 동일(관측 발행만 억제). 직렬화/resume 무영향.
   */
  synthetic?: boolean;
  /**
   * 클라 부여 상관 id(additive 중립 필드) — 대기 중(큐) 메시지 취소용 식별 키
   * (ADR 2026-07-15). 클라가 전송 순간 `crypto.randomUUID()` 로 만들어 (a) 낙관적 버블,
   * (b) POST body, (c) 취소 요청을 하나로 묶는다. **어떤 어댑터도 이 값을 읽지 않는다**
   * (순수 큐/전송 상관용, LLM-agnostic — `synthetic`·`replyToText` 계열). 실제 사용자
   * 인바운드만 채운다 — 합성 turn(synthetic)·슬래시·스케줄·매니저 재주입은 미부여
   * (취소 대상 아님). 미지정 = 현행 동작(익명 큐 항목, 회귀 0).
   */
  correlationId?: string;
  /**
   * 이 메시지가 소비한 선택지 질문 id(`prompt-answer-claims.ts`, 2026-10-28). **시작 전 큐 취소**가 확정되면 코어가 그 질문을 다시 연다
   *  — 그 메시지는 이후 절대 시작되지 않으므로 이중 처리가 없다. 대장에서 `ok` 판정을 받은 채널만 싣는다.
   */
  promptAnswerId?: string;
  /** 그 답을 어떻게 냈나 — 보기를 골랐나(버튼·번호) · 직접 썼나. 채널이 모르면 비운다(값이 보기와 같아도 골랐다고 적지 않는다). */
  promptAnswerBy?: "option" | "typed";
  /** 그 질문 카드(모델이 읽는 배경 글) — 진입점이 입구에서 싣는다(`attachPromptAnswer`). 빈 글은 «본문에 이미 있음»(끼워넣기 재주입) 또는 «카드를 못 찾음» — 어느 쪽이든 다른 직전 질문을 붙이지 않는다. 사용자 글(`text`)은 그대로다. */
  promptAnswer?: string;
  /** 메시지마다 자기 카드를 붙인 모델용 본문 — 카드 답이 든 끼워넣기 재주입만 싣는다. `text` 엔 카드가 없어 `UserPromptSubmit` 훅과 한도 재개 기록이 비서의 질문을 사용자 말로 보지 않는다. */
  textWithCards?: string;
  /**
   * **이 메시지의 자리가 정해졌다** — 코어가 부른다(2026-12-13 v0.91.0 후보 ② 후속). 앞 턴 뒤 줄에 섰거나 · 끼워넣기 대상이 아닌
   *  메시지(슬래시 제어 명령·합성)가 턴을 열었거나 · 이 메시지가 연 턴이 끼워넣기 채널을 열었을(받지 않는 턴이면 열지 않기로 정했을) 때다 — 지금 뒤 메시지가 오면 이 메시지 뒤에 서고, 이 턴이 끼워넣기를
   *  받으면 그 턴에 끼워진다. 브리지 `orderAfter` 가 뒤 메시지를 놓는 시점이다(`routes-chat.ts`).
   *  ★핸들러 진입만으로는 이르다 — 새 턴의 준비(훅·좌표 해석) 동안 닿은 뒤 메시지는 아직 채널이 없어 다음 턴으로 줄 섰다(격리 실측).
   *  핸들러가 곧바로 끝나는 길(진행 턴에 끼움·훅 차단·시작 중 멈춤·큐 취소)에선 부르지 않는다 — 채널이 핸들러의 실제 종료로 놓는다.
   *  여러 번 불려도 무해해야 한다(끼워넣기 잔여 재주입 사본이 물려받는다). 어댑터는 읽지 않는다.
   */
  onPlaced?: () => void;
  receivedAt: number;
  /** 반환(선택) = 실제로 보낸 채널 메시지 id — 핸들러가 송신 이벤트에 실어 대화 기록 행에 묶는다(없는 채널은 void). */
  reply: (text: string, opts?: ReplyOptions) => Promise<void | ChannelMessageRef>;
  /** 아웃바운드 첨부 전송 — 채널이 지원하면 구현(telegram), 미지원이면 undefined.
   *  멱등은 호출자(send_file 도구)가 per-turn dedup 으로 보장. 채널은 1회 전송만 담당.
   *  ★`unavailable: true` = **이 턴에선 원래 불가**(재시도 무의미) — 예: 매니저 완료·점검 재주입 턴. 도구는
   *   «다시 부르지 말고 텍스트로» 라고 답한다. 없으면 일시 실패로 보고 재시도를 권한다. */
  sendAttachment?: (filePath: string, opts?: { caption?: string }) => Promise<{ ok: boolean; error?: string; unavailable?: true }>;
  /**
   * 객관식 선택지 제시(축1, 클로드코드 AskUserQuestion 동형) — 채널이 지원하면 구현
   * (telegram inline keyboard / 대시보드 버튼 / cli 번호목록), 미지원이면 undefined.
   * sendAttachment 동형 — 추상 의도만(채널 raw 절대 여기 안 옴). prompt_options MCP
   * 도구가 호출. additive — 미지정 = 현행 text-only(회귀 0).
   *
   * ★비차단: 선택지를 *렌더/전송*하고 즉시 반환한다. 답을 기다리지 않는다 —
   * 사용자의 선택은 *다음 인바운드 메시지*(버튼 클릭/번호 타이핑 = 새 IncomingMessage)
   * 로 따로 도착한다. 채널은 "보기를 띄우고 곧장 ok 반환"만 구현하면 된다.
   * 답을 받아야 하면 LLM 이 이 호출 뒤 턴을 마치고, 다음 사용자 메시지에서 이어간다.
   *
   * 채널 구현 1줄 계약: presentOptions 는 question + options(label/value)를 *채널 UX*
   * (버튼·번호 등)로 1회 렌더하고 즉시 `{ok:true}` 반환. 사용자 선택값은 채널이
   * value 를 *다음 인바운드 메시지의 text* 로 흘려보낸다(텔레그램 callback → POST /
   * 대시보드 버튼 클릭 → POST /messages 와 동형). 렌더 실패 시 `{ok:false, error}`.
   *  ★`unavailable: true` = **이 턴에선 원래 불가**(재시도 무의미) — 예: 매니저 완료·점검 재주입 턴. 도구는
   *   «다시 부르지 말고 텍스트로» 라고 답한다. 없으면 일시 실패로 보고 재시도를 권한다.
   */
  presentOptions?: (
    question: string,
    options: { label: string; value: string }[],
    /**
     * `promptId`·`observedByCore` 는 코어 관측 래퍼(`prompt-options-observe.ts`)가 채운다 — 채널은 `promptId` 를 보기와 함께
     *  들고 있다가 답이 오면 소비 판정(`prompt-answer-claims.ts`)에 쓰고, 관측 채널은 `observedByCore` 면 직접 발행하지 않는다.
     */
    opts?: { note?: string; promptId?: string; observedByCore?: boolean },
  ) => Promise<{ ok: true; channelRefs?: (ChannelMessageRef & { channel: string })[]; promptId?: string } | { ok: false; error: string; unavailable?: true }>;
}

export type MessageHandler = (msg: IncomingMessage) => Promise<void>;

export interface Channel {
  readonly name: ChannelName;
  /**
   * 채널 가용성 자기선언(additive, D1(b) 2026-07-18) — 채널이 자기 presence 상태를
   * 선언한다. 미지정 = "up"(하위호환·회귀 0, cli·http-bridge 등 기존 채널 무수정).
   * presence 루프가 `c.status ?? "up"` 으로 범용 조회 → 특정 채널명 하드코딩 불필요(§0).
   * telegram: 토큰 있으면 "up"·폴링, 없으면 "disabled"·self-disable(목록엔 균일 표시).
   */
  status?: "up" | "disabled";
  start(handler: MessageHandler): Promise<void>;
  stop(): Promise<void>;
  /**
   * 아웃바운드 능력(additive, ADR 2026-07-16 §D3) — 채널이 능동/직접 발신을 지원하면 구현.
   * 부팅 채널 로딩 때 코어 outbound 레지스트리에 등록(deliverOutbound 가 조회). 미구현 =
   * 관측-전용(http-bridge) or unsupported(현행). 3어댑터 parity: telegram=send/owner,
   * cli=console/null, http-bridge=관측전용/null.
   */
  outbound?: ChannelOutbound;
}
