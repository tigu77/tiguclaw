/**
 * deliverOutbound — 능동·직접 발신의 *단일 통로*.
 *
 * 채널 라우팅 + 실제 발송 + 관측(`channel.message.out`) 발행을 한 곳에서 한다. 스케줄러·
 * file-watch·worker 완료·부팅 통지 등 *일반 턴 답글 핸들러를 우회하는* 모든 발신이 이걸
 * 통과한다. 이전엔 이 셋(라우팅·발송·관측)을 각 발신처가 제각각 재구현해, 어떤 경로는
 * 대시보드에 보이고(관측 발행함) 어떤 건 안 보이는(빠뜨림) 불일치가 있었다. 이 통로로
 * 모아 그 부류를 없앤다(단순·견고, 같은 걸 두 번 구현 X).
 *
 * 단방향 불변식(§6, ADR 2026-07-16 §D6 강화): core 함수다. 채널 이름을 하드코딩하지 않고
 * 채널 outbound 레지스트리(`channel-outbound.ts`)를 *조회*만 한다 — 채널(코어·플러그인)이
 * 자기 `deliver`/`defaultOutboundTarget` 를 데이터로 등록하고(plugin→core, startChannel
 * duck-typing 과 동형) 코어는 telegram/http-bridge 문자열·telegram import 를 알지 않는다.
 * 플러그인이 이 함수를 부르는 건 허용(plugin→core).
 */
import type { EventBus } from "./eventbus.js";
import type { IncomingMessage } from "../channels/types.js";
import { getEventBus } from "./eventbus.js";
import { recordOutboundMessage } from "../store/outbound-messages.js";
import { channelRefsField } from "./event-persist.js";
import { getThreadName, notifySessionThreadKey } from "../store/sessions.js";
import { sessionLabelPrefix } from "./egress-targets.js";
import { checkWidgetAttachments } from "./widget-attachment.js";
import {
  getChannelOutbound,
  listOutboundChannels,
  threadKeyForObservation,
} from "./channel-outbound.js";

export interface OutboundInput {
  /** 목적지 채널명 — "telegram" | "cli" | "http-bridge" | (그 외=미지원). */
  channel: string;
  /** 채널 내 목적지 — telegram=chatId, http-bridge=threadKey. cli 는 무시. */
  target: string | null;
  text: string;
  /** 관측 발행용 bus. 생략 시 getEventBus(). */
  bus?: EventBus;
  /** cli/미지원 로그 접두 라벨(예: "scheduler:3"). */
  label?: string;
  /**
   * 관측(`channel.message.out`) 발행 여부(additive, 기본 true) — 물리 발송(telegram send 등)은
   * 이 값과 무관하게 항상 수행한다. false 는 *핸들러(index.ts)가 관측을 발행하는 재주입 경로*
   * 전용 — 매니저 done 재주입 reply 가 물리 발송만 하고 관측은 핸들러 성공분기 단일 지점에
   * 위임해, 일반 turn 과 대칭(대시보드 이중 버블 0)을 이루게 한다. 우회 통지(handler 미경유:
   * failed/cancelled·done 안전망·부팅 복구)는 이 값을 지정하지 않아 기본 true = 관측 유지.
   */
  observe?: boolean;
  /**
   * 이 배달이 **이미 기록된 말의 사본**인가 (2026-08-25). egress fan-out 전용.
   *
   * 사고: 대시보드에서 답한 말이 텔레그램으로도 나가면서 `chat_log` 에 **두 줄**이 됐다
   * (원본 `dashboard:default` + 사본 `tg:<id>`). 대화는 한 번 일어난 일인데 기록이 둘이면
   * 검색·이력·컨텍스트에 같은 말이 두 번 잡힌다 — **배달이 는다고 대화가 늘지 않는다.**
   * 물리 발송·답장 라우팅(`recordOutboundMessage`)은 그대로, **적재만** 건너뛴다.
   */
  copyOfRecorded?: boolean;
  /**
   * 사본의 **원본 송신 이벤트 좌표**(대화·정확 시각, 2026-10-25) — `copyOfRecorded` 와 함께. 있으면 관측에 이 좌표와 실제로 보낸
   * 채널 메시지 id 를 싣고, 적재(`event-persist`)가 그 좌표로 원본 행을 **한 건** 찾았을 때만 id 를 그 행에 묶는다 — 사본에 단 답글도
   * 원문을 짚는다. 없으면 종전처럼 묶지 않는다(인용만). 원본 발행이 돌려준 값을 그대로 받는다(`publishReplyOut`).
   */
  copyOf?: { threadKey: string; ts: number; standalone?: string };
  /**
   * 관측(세션 귀속)용 threadKey — 배달 좌표(channel/target)와 **독립**. 세션을 아는 caller 가
   * 채운다(예: 스케줄·매니저·통지가 `dashboard:default` 등 세션 id 를 실어보냄). 미전달 시 현행
   * 물리 채널 키(`threadKeyForObservation`) 폴백 = 회귀 0. §D3 정체성/표시 2분리: 관측
   * threadKey 는 *세션*이며 채널은 payload.channel 이 운반한다. opaque 문자열(세션 id)로만
   * 받는다 — 세션→값 결정은 caller(plugin) 몫(§0 단방향: 코어는 채널명 분기·telegram import 없음).
   */
  observeThreadKey?: string;
  /**
   * **관측에만** 실리는 첨부 (2026-08-28, 위젯 플랫폼 증분 2).
   *
   * ★물리 발송은 **건드리지 않는다.** 위젯은 대시보드가 그리는 표현이고, 텔레그램·CLI 엔
   *  `text` 가 간다 — 그래서 *"도구의 텍스트 답만으로 완결이어야 한다"* 는 규칙이 지켜진다
   *  (위젯이 없으면 정보가 사라지는 설계면 그건 다채널 단일 인격 위반이다).
   * ★`event-persist` 가 이미 `payload.attachments` 를 `chat_log` 에 적재한다 — 새 경로 0.
   */
  attachments?: readonly unknown[];
  /**
   * **이 말을 낸 세션** — 답장 라우팅(그 메시지에 답하면 그 세션으로)의 재료.
   *
   * ★`observeThreadKey` 와 갈라놓은 이유 (2026-08-11 실사고): 그 필드는 *"어디에 표시할까"*
   *  를 정하는데, 답장 매핑은 *"누가 한 말인가"* 를 묻는다. **질문이 다르다.** 한 필드가
   *  둘을 겸하니 egress fan-out(대화방에 복사로 보내는 경로)이 표시 중복을 피하려고 그 필드를
   *  비웠고, 그 순간 **답장 매핑까지 같이 사라졌다** — 사용자가 텔레그램에서 그 답에
   *  답장했더니 원래 세션이 아니라 공통 세션으로 들어갔다.
   *
   *  미전달 시 `observeThreadKey` 폴백 = 기존 호출부 전부 회귀 0.
   */
  originThreadKey?: string;
  /**
   * **시스템 통지**인가(기본 false = 비서 발화).
   *
   * ★사용자 신고(2026-07-27): 작업 중 메시지를 보냈더니 "⏳ 도구에서 멈춰 있어요" 가 도착해
   *  "이런 메시지가 나한테 *응답으로* 오는데?" — 스케줄 실패·자가 점검 같은 인프라 통지가
   *  비서가 한 말과 **완전히 같은 모양**으로 대화에 들어가고 있었다(chat_log 도 role=assistant).
   *  통지를 없애는 건 관측을 버리는 것이라 답이 아니고, 진짜 문제는 *구분이 없다* 는 것이다.
   *  그래서 여기서 **의도만** 표시하고, 어떻게 보일지는 각 채널 렌더가 정한다(§0 단방향 —
   *  코어는 채널명으로 분기하지 않는다).
   */
  notice?: boolean;
  /**
   * **이 말에 붙일 세션 라벨의 세션** (2026-10-26 텔레그램 세션 라벨 기준). 물리 발송 글 앞에만 `[세션 이름] ` 을 붙인다 —
   *  관측(대시보드)은 세션 탭이 이미 구분하므로 본문을 바꾸지 않는다. 미지정 = 라벨 없음(종전).
   * ★«언제 붙이나» 는 호출부가 정한다 — 출처 세션이 있는 사본·자동 알림만 넘긴다. 출처가 없는 시스템 알림(업데이트·재시작·
   *  자가 점검 등)은 넘기지 않는다: `observeThreadKey` 의 기본 세션은 **표시** 자리이지 출처가 아니다(지어내지 않는다).
   */
  labelSession?: string;
  /**
   * **어느 턴의 답도 아닌 글**인가 (2026-12-15) — 관측에 기존 독립 출력 표식(`standalone`)을 싣는다.
   *  핸들러를 우회하는 턴 밖 통지(매니저 실패 raw 통지·재시작 중단 통지·한도 안내)가 그 대화에서 도는 턴의 카드에
   *  답으로 흡수되던 것(실시간 미표시·진행 말풍선 덮어쓰기)의 근본 처방. 라이브·적재·이력·중복 키는 이미 이 표식을 따른다
   *  (`util.js` `standaloneIdOf` · `event-persist` `data.standalone`). 사본(`copyOfRecorded`)엔 싣지 않는다.
   *  근거: `docs/decisions/2026-12-15-background-failure-notice-delivery.md`.
   */
  standalone?: true;
}

/**
 * 세션 라벨 한 줄 — 이름 조회까지(판정은 `sessionLabelPrefix` 하나). 조회 실패는 라벨 없이 간다 — 라벨 때문에 배달이 죽으면 그게 더 나쁘다.
 * 텔레그램 채널(인입 답·선택지·파일 캡션)도 이 함수를 부른다 — 이름 규칙이 두 벌이면 갈린다.
 */
export const outboundSessionLabel = (session: string | null | undefined): string => {
  if (session === undefined || session === null || session === "") return "";
  try {
    return sessionLabelPrefix(session, getThreadName(session));
  } catch {
    return "";
  }
};

// 관측(channel.message.out) 발행 — 대시보드 chat_log·라이브 SSE 가 이걸 받아 능동 발신도
// 일반 답글처럼 보여준다(원칙 #4). best-effort: 관측 발행 실패가 실제 전송을 무르지 않는다.
// threadKey 는 채널 관습(telegram=tg:<chatId>, src/channels/telegram.ts 와 동일).
const publishOut = (
  bus: EventBus,
  channel: string,
  threadKey: string,
  text: string,
  notice: boolean,
  copy = false,
  attachments?: readonly unknown[],
  /** 실제로 보낸 채널 메시지 id — 적재가 이 행에 묶는다. 사본은 원본 좌표(`copyOf`)가 있을 때만 싣는다(그 원본 행에 묶인다). */
  sentRef?: { address: string; messageIds: readonly (string | number)[] },
  copyOf?: { threadKey: string; ts: number; standalone?: string },
  standalone?: string,
): number => {
  const ts = Date.now();
  try {
    bus.publish({
      type: "channel.message.out",
      ts,
      // notice = 시스템 통지(비서 발화 아님). false 면 키 자체를 생략해 기존 소비자 회귀 0.
      payload: {
        channel,
        threadKey,
        text,
        ...(notice ? { notice: true } : {}),
        // ★사본 표식 — 이미 다른 좌표에 기록된 말의 **복사 배달**이다(egress fan-out).
        //  발행은 하고(라이브 신호는 살린다) `event-persist` 가 **적재만** 건너뛴다.
        //  `ephemeral` 과 같은 결이다 — 발행을 끄면 그 이벤트에 얹힌 다른 일까지 꺼진다.
        ...(copy ? { copyOfRecorded: true } : {}),
        // 관측 전용 — 물리 발송 경로엔 안 간다(위 주석).
        ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
        ...(copy && copyOf !== undefined ? { copyOf } : {}),
        ...(copy && copyOf === undefined ? {} : channelRefsField(channel, sentRef)),
        ...(standalone !== undefined ? { standalone } : {}),
      },
    });
  } catch {
    /* noop — 관측 발행 실패가 전송을 무르지 않는다. */
  }
  return ts;
};

/** 독립 출력 식별자의 프로세스 내 증가 번호 — 같은 ms 의 두 글도 키(`msgKey`)가 갈린다. */
let standaloneSeq = 0;

/**
 * (channel, target) 로 text 를 발송하고 `channel.message.out` 를 발행한다.
 * 채널 outbound 레지스트리 조회로 라우팅(ADR 2026-07-16 §D1, switch→데이터 등록):
 *   등록됨 + deliver 有  → 물리 발송(telegram=sendOutgoing) + (observe 면) publishOut
 *   등록됨 + deliver 無  → 관측-전용(http-bridge). publishOut 이 대시보드 SSE 배달
 *   미등록               → console.warn(사일런트 실패 회피). 실제 전달 수단 없음
 * target 미지정 시 채널의 `defaultOutboundTarget()` 로 해석(telegram=owner chatId 등).
 * 전송 실패(예: telegram target 없음)는 채널 `deliver` 가 throw — 호출자가 판단(부팅 통지
 * 등은 best-effort catch, 스케줄러는 last_status 에 반영). 관측 발행만 실패하는 건 삼켜진다.
 */
/**
 * 배달 결과 — 호출자가 성공/실패를 **알 수 있어야** 한다 (2026-07-31 전체검토 P1).
 * throw 대신 반환값인 이유: 호출부 5곳이 `void deliverOutbound(...)` 로 띄우고 있어
 * throw 로 바꾸면 unhandled rejection → crash-fast 가 된다(고치려던 것보다 큰 사고).
 */
export interface OutboundResult {
  readonly delivered: boolean;
  /** 미배달 사유(사람이 읽는 한 줄). delivered=true 면 undefined. */
  readonly reason?: string;
  /**
   * 규칙을 어겨 **빠진 위젯 첨부**의 사유들 (2026-08-28). 비어 있으면 전부 실렸다.
   *
   * ★메시지는 죽이지 않는다 — 빠지는 건 그 첨부뿐이다. 위젯은 덤이고 텍스트가 정본이다.
   *  다만 **조용히 빠지지는 않는다**: 여기로 돌려주고 로그에도 남긴다(플러그인 작성자가
   *  즉시 알아야 고친다).
   */
  readonly rejectedAttachments?: readonly string[];
  /**
   * 관측을 발행했으면 그 이벤트 좌표(대화·정확 시각, 독립 출력이면 그 식별자) — 이 글의 egress 사본이 원본 행을 짚는 `copyOf` 재료.
   *  식별자는 같은 ms 의 다른 행과 원본을 가른다(적재 `originalRowOfCopy`).
   */
  readonly observed?: { threadKey: string; ts: number; standalone?: string };
}

/**
 * ★답장 매핑을 못 남긴 횟수 — **사유·라벨별로 따로 센다** (2026-09-21, ★분모 고침 09-22).
 *
 * 프로세스 수명 동안만 센다(영속 안 함).
 *
 * ★한 카운터였을 때 **분모가 정상 동작으로 찼다** (적대 검토 P1). 이 함수를 부르는 곳
 *  대부분은 *설계상* 발원 세션이 없는 **인프라 통지**(자가 점검·쿨다운)다.
 *  실측(`tiguclaw-dev/logs` 103일): 자가점검 **20건** · 쿨다운 **1건** — 전부 정상이고
 *  진짜 결함은 0건이었다. 그러니 «0 이면 멀쩡 · 늘면 좌표를 안 넘기는 것» 은 **양쪽 다
 *  거짓**이었다. 더 나쁜 것은 「첫 1회 + 50회마다」라 **첫 슬롯을 그 양성이 먹는다**는
 *  점이다 — 진짜 결함은 #50 까지 안 나오고, 0.2회/일이면 여덟 달이다.
 *
 * ★고침은 임계 조정이 아니라 **세는 단위**다. (사유, 라벨) 키별로 세고 **키마다 첫 1회**를
 *  남긴다 — 새 라벨이 나타나면 그 자리에서 한 줄이 나온다. 그게 이 로그가 답해야 할
 *  질문(«누가 좌표를 안 넘기나»)이고, 알려진 양성은 자기 키에 고여 배경소음이 되지 않는다.
 */
const outboundMapSkips = new Map<string, number>();
/**
 * 키 상한 — 라벨은 플러그인 이름도 될 수 있으므로 무한 증가를 막는다(핫경로 바운드).
 * 넘으면 새 키는 `기타` 로 접는다(수는 살리고 이름만 잃는다).
 */
const OUTBOUND_MAP_SKIP_KEY_CAP = 64;

/** 누적 분포를 한 줄로 — 많은 순 6종까지, 나머지는 «외 N종». */
const outboundMapSkipBreakdown = (): string => {
  const rows = [...outboundMapSkips.entries()].sort((a, b) => b[1] - a[1]);
  const head = rows.slice(0, 6).map(([k, n]) => `${k}=${n.toLocaleString()}`);
  return rows.length > 6 ? `${head.join(" · ")} · 외 ${rows.length - 6}종` : head.join(" · ");
};

/**
 * **이 배달 좌표가 가리키는 세션** — 세션을 따로 모르는 발신(스케줄·파일 감시)의 표시 세션 (2026-10-17 외부 설치본 보고).
 *
 * ★종전엔 두 플러그인이 «모르니까 기본 세션» 을 `observeThreadKey` 로 **강제**했고, 그 값이 목적지보다 우선해서 목적지를
 *  대시보드 대화(`dashboard:<id>`)로 잡은 감시·스케줄의 결과가 공통 대화(`dashboard:default`)에 떨어졌다.
 * ★판정은 매니저 통지가 쓰는 것과 같은 하나(`notifySessionThreadKey`) — 대시보드 세션 좌표면 그 세션, 텔레그램·CLI·내부 키면
 *  기본 세션(텔레그램 대화의 세션이 곧 기본 세션이다 — 종전 동작 그대로).
 * ★`deliverOutbound` 의 기본값(표시 세션 미지정 = 물리 키)은 **바꾸지 않는다** — 사본(egress fan-out)이 그 기본값에 기대
 *  원본 세션 탭에 두 번 보이지 않는다. 세션을 모르는 발신이 이 함수를 **명시적으로** 부른다.
 */
export const sessionOfDestination = (channel: string, target: string | null): string =>
  notifySessionThreadKey(threadKeyForObservation(channel, target));

export const deliverOutbound = async (
  input: OutboundInput,
): Promise<OutboundResult> => {
  const { channel, target, text, label } = input;
  const bus = input.bus ?? getEventBus();
  const observe = input.observe !== false; // 기본 true; false 만 관측 억제(물리 발송 불변).
  const tag = label !== undefined ? `[${label}] ` : "";

  const o = getChannelOutbound(channel);
  if (o === undefined) {
    // ★미등록 채널 = **배달 실패**다. 종전엔 warn 만 찍고 조용히 return 했고, 호출한
    //  스케줄러는 그걸 성공으로 보고 `recordFiring(ok:true)` + `scheduler.fired{ok:true}`
    //  를 남겼다 — 매일 아침 LLM 을 태워 리포트를 만들고, 아무 데도 안 보내고, DB 엔 ok,
    //  대시보드엔 아무것도, 자가 점검은 `last_status='error'` 만 보므로 **영영 안 잡힘**.
    //  실경로: TELEGRAM_BOT_TOKEN 부재 → 채널이 outbound 미등록 → 여기로 온다.
    const known = listOutboundChannels();
    const reason =
      `Delivery channel "${channel}" isn't registered` +
      `${known.length > 0 ? ` (available: ${known.join(", ")})` : " (no channels are registered)"}`;
    console.warn(
      `deliverOutbound: ${reason} (target=${target ?? "—"}) — 미배달 ${text.length}자${
        label !== undefined ? ` [${label}]` : ""
      }`,
    );
    return { delivered: false, reason };
  }

  // target 해석: 명시 target 우선, 없으면 채널의 기본 좌표(defaultOutboundTarget).
  const resolved =
    target ??
    (o.defaultOutboundTarget !== undefined
      ? await o.defaultOutboundTarget()
      : null);

  // 물리 발송(deliver 있는 채널만) — telegram=sendOutgoing. 관측-전용(http-bridge)은 스킵.
  // 라벨 메타만 넘긴다 — 텔레그램 표시 정책을 다른 채널 글에 강제하지 않는다.
  const sent =
    o.deliver !== undefined
      ? await o.deliver(resolved, text, input.labelSession !== undefined ? { labelSession: input.labelSession } : undefined)
      : undefined;

  // ★"이 메시지는 어느 세션 것" 기록 (2026-08-10) — 그 메시지에 **답장하면 그 세션으로**
  //  라우팅하기 위한 재료. egress 로 한 대화방에 여러 세션의 답이 섞여 오면서 필요해졌다.
  //  채널이 id 를 안 주거나(계약상 선택) 세션을 모르면 그냥 건너뛴다 = 기존 동작.
  const sentIds =
    sent !== undefined && sent !== null && Array.isArray(sent.messageIds)
      ? sent.messageIds
      : [];
  // 귀속은 originThreadKey 가 정본이고, 없으면 observeThreadKey 로 폴백한다(회귀 0).
  const originKey = input.originThreadKey ?? input.observeThreadKey;
  if (sentIds.length > 0 && resolved !== null && originKey !== undefined) {
    const now = Date.now();
    for (const mid of sentIds) {
      recordOutboundMessage(channel, resolved, mid, originKey, now);
    }
  } else if (sentIds.length > 0 && (resolved === null || originKey === undefined)) {
    // ★★**실제로 보냈는데 매핑을 못 남긴 경우**를 남긴다 (2026-09-21).
    //  이게 쌓이면 사용자가 그 답에 답글을 달아도 **발원 세션을 영영 못 찾는다** —
    //  그리고 종전엔 그 사실이 **어디에도 안 남았다.** 외부 설치본처럼 DB 를 못 보는
    //  기계에서는 이 줄이 유일한 단서다([[feedback_logs_must_stand_alone]]).
    //  ★**세서 찍는다** — 26곳이 이 함수를 부르므로 매번 찍으면 배경소음이 된다.
    //   **(사유, 라벨) 키마다** 첫 한 번과 그 뒤 50회마다 남긴다(위 `outboundMapSkips` 주석:
    //   한 카운터로 세면 분모가 정상 통지로 차서 진짜 결함이 #50 뒤로 밀린다).
    const skipReason =
      resolved === null
        ? "배달 좌표 없음"
        : "발원 세션 미지정(originThreadKey·observeThreadKey 둘 다 없음)";
    const skipLabel = input.label ?? "(없음)";
    const rawKey = `${skipReason} / ${skipLabel}`;
    // 새 키인데 상한을 넘었으면 이름을 접는다 — 수는 계속 센다.
    const key =
      outboundMapSkips.has(rawKey) || outboundMapSkips.size < OUTBOUND_MAP_SKIP_KEY_CAP
        ? rawKey
        : "기타";
    const n = (outboundMapSkips.get(key) ?? 0) + 1;
    outboundMapSkips.set(key, n);
    // ★**이 키의** 첫 1회와 그 뒤 50회마다. 키가 갈려 있으므로 새 라벨은 즉시 한 줄을 낸다.
    if (n === 1 || n % 50 === 0) {
      console.warn(
        `${tag}deliverOutbound: 보냈지만 **답장 매핑을 못 남겼습니다** ` +
          `(이 사유·라벨 ${n.toLocaleString()}회) — ` +
          `사유: ${skipReason} · channel=${channel} label=${skipLabel}. ` +
          `이 답에 사용자가 답글을 달면 현재 세션으로 갑니다. ` +
          `★인프라 통지(자가 점검·쿨다운 등)는 발원 세션이 **원래 없어서** 여기 옵니다 — ` +
          `판정은 «어느 라벨이 나오나» 로 합니다. 누적: ${outboundMapSkipBreakdown()}`,
      );
    }
  }

  // 관측은 항상(채널무관) — 대시보드 chat_log·라이브 SSE(원칙 #4). observe:false 만 억제.
  // 관측 threadKey = caller 가 준 세션 id(observeThreadKey) 우선, 없으면 물리 채널 키 폴백
  //  (회귀 0). 배달 좌표(channel/target)와 세션 귀속의 분리 — §D3.
  // ★위젯 첨부 규칙을 **여기서 집행한다** — 플러그인이 부르는 자리다(설계 §C.1.1).
  //  읽을 때 자르지 않고 **쓸 때 거부**한다: 그래야 개발자가 즉시 보고 사용자는 안 겪는다.
  const verdict = checkWidgetAttachments(input.attachments);
  if (verdict.rejected.length > 0) {
    console.warn(
      `${tag}deliverOutbound: 위젯 첨부 ${verdict.rejected.length}건이 규칙 위반으로 빠졌습니다 — ` +
        verdict.rejected.join(" / "),
    );
  }
  let observed: { threadKey: string; ts: number; standalone?: string } | undefined;
  if (observe) {
    const observedKey = input.observeThreadKey ?? threadKeyForObservation(channel, resolved);
    // 사본(이미 기록된 말의 복사 배달)엔 싣지 않는다 — 판정은 여기 한 곳.
    const standaloneId = input.standalone === true && input.copyOfRecorded !== true ? `outbound:${Date.now()}:${++standaloneSeq}` : undefined;
    const ts = publishOut(
      bus,
      channel,
      observedKey,
      text,
      input.notice === true,
      input.copyOfRecorded === true,
      verdict.kept,
      resolved !== null && sentIds.length > 0 ? { address: resolved, messageIds: sentIds } : undefined,
      input.copyOf,
      standaloneId,
    );
    observed = { threadKey: observedKey, ts, ...(standaloneId !== undefined ? { standalone: standaloneId } : {}) };
  }
  return {
    delivered: true,
    ...(verdict.rejected.length > 0 ? { rejectedAttachments: verdict.rejected } : {}),
    ...(observed !== undefined ? { observed } : {}),
  };
};

/**
 * **좌표만으로 파일을 보내는 콜백** — 인입 메시지가 없는 턴(매니저 완료 보고)의 `send_file` 자리 (2026-09-30).
 *
 * ★종전엔 이 턴에 파일 전송 콜백이 없어 `send_file` 이 «자동 보고 턴이라 보낼 통로가 없습니다» 로 막혔다
 *  (외부 설치본 09-29 5회 — 매니저가 만든 이미지를 보고와 함께 붙이려다). 채널이 `deliverAttachment` 를
 *  등록했으면 그걸 좌표에 묶어 돌려준다. 없으면(CLI 처럼 파일 발송 능력이 없는 채널) `undefined` —
 *  호출부는 종전 동작(«이 턴에선 불가» 자리표시)으로 간다. 채널 이름은 모른다(레지스트리 조회만).
 * ★좌표 해석은 `deliverOutbound` 와 같다 — 명시 target 우선, 없으면 채널의 기본 좌표.
 */
export const attachmentSenderFor = (
  channel: string,
  target: string | null,
  /** 이 파일을 낸 세션 — 글 발송의 `originThreadKey` 와 같다(답글이 그 세션으로 돌아오게). */
  originThreadKey?: string,
  /** 캡션 라벨의 세션 — 글 발송의 `labelSession` 과 같다(없으면 라벨 없음). */
  labelSession?: string,
): IncomingMessage["sendAttachment"] | undefined => {
  const o = getChannelOutbound(channel);
  const deliver = o?.deliverAttachment;
  if (o === undefined || deliver === undefined) return undefined;
  return async (filePath, opts) => {
    const resolved =
      target ?? (o.defaultOutboundTarget !== undefined ? await o.defaultOutboundTarget() : null);
    return deliver(resolved, filePath, {
      ...(opts?.caption !== undefined ? { caption: opts.caption } : {}),
      ...(originThreadKey !== undefined ? { originThreadKey } : {}),
      ...(labelSession !== undefined ? { labelSession } : {}),
    });
  };
};

/**
 * **좌표만으로 선택지를 띄우는 콜백** — 인입 메시지가 없는 턴(매니저 완료 보고·점검)의 `prompt_options` 자리 (2026-10-01).
 * ★`attachmentSenderFor` 와 같은 처방이다: 종전엔 이 턴에 선택지 통로가 없어, 비서가 선택지를 띄우면 «함께 보낼 채널»
 *  (텔레그램)에만 가고 그 턴이 나가는 대화(대시보드)엔 안 떴다(외부 설치본 10-01 «간혹 텔레그램에만»). 채널이 `presentOptionsTo` 를
 *  등록했으면 좌표에 묶어 돌려주고, 없으면 `undefined` — 종전 동작(egress·텍스트 폴백). 채널 이름은 모른다.
 */
export const optionsPresenterFor = (
  channel: string,
  target: string | null,
  /** 물어본 세션 — 고른 값이 돌아갈 자리(`replyToSession`). */
  originThreadKey?: string,
  /** 질문 라벨의 세션 — 글 발송의 `labelSession` 과 같다(없으면 라벨 없음). */
  labelSession?: string,
): IncomingMessage["presentOptions"] | undefined => {
  const o = getChannelOutbound(channel);
  const present = o?.presentOptionsTo;
  if (o === undefined || present === undefined) return undefined;
  return async (question, options, opts) => {
    const resolved =
      target ?? (o.defaultOutboundTarget !== undefined ? await o.defaultOutboundTarget() : null);
    return present(resolved, question, options, {
      ...(opts?.note !== undefined ? { note: opts.note } : {}),
      ...(originThreadKey !== undefined ? { replyToSession: originThreadKey } : {}),
      ...(labelSession !== undefined ? { labelSession } : {}),
      // 관측 래퍼가 준 표식은 그대로 렌더러까지 — 재조립하다 떨어뜨리면 이중 발행·소비 누락이 된다.
      ...(opts?.promptId !== undefined ? { promptId: opts.promptId } : {}),
      ...(opts?.observedByCore === true ? { observedByCore: true } : {}),
    });
  };
};
