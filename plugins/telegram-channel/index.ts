import { Bot, GrammyError, HttpError, type Context } from "grammy";
import { telegramFormat, splitHtmlForTelegram } from "telegram-markdown-formatter";
import { spellOutLocalFileLinks } from "./local-file-links.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  Attachment,
  AttachmentKind,
  Channel,
  ChannelMessageRef,
  IncomingMessage,
  MessageHandler,
  ReplyOptions,
} from "../../src/channels/types.js";
import type { ChannelOutbound } from "../../src/core/channel-outbound.js";
import { getPaths } from "../../src/core/paths.js";
import { translate } from "../../src/core/i18n.js";
import { getAllCommands } from "../../src/core/entry/command-registry.js";
import { getEventBus } from "../../src/core/eventbus.js";
import { resolveSessionId, routedReplySession } from "../../src/core/threadkey.js";
import { resolveReplyRouting } from "./reply-routing.js";
import { getMostRecentTelegramChatId } from "../../src/store/sessions.js";
import { recordOutboundMessage } from "../../src/store/outbound-messages.js";
import { chatIdForChannelMessage, replyTargetInThread } from "../../src/store/chat-log.js";
import { withSessionLabel } from "../../src/core/egress-targets.js";
import { outboundSessionLabel } from "../../src/core/outbound.js";
import { claimPromptAnswer, promptReplySession } from "../../src/core/prompt-answer-claims.js";
import { cutText, deliverDocument, sendDocumentTo } from "./send-document.js";
import { ownerCandidateRoutes, recordBlockedSender } from "./owner-candidates.js";
import { createInboundBatcher } from "./inbound-batch.js";
import { createPollHealth, type PollHealth } from "./poll-health.js";

// 텔레그램 bot getFile 다운로드 한도 (20MB). 초과 시 다운로드 생략 + 명시 안내.
const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

// ─── 텔레그램 발송 공통 흐름 ──────────────────────────────────────────────
// contract §3: Markdown → Telegram HTML subset 변환 → 청크별 송신 → 실패 시 plain 1회 폴백.
// message:text reply·attachment reply·edited reply·sendOutgoing 4곳이 이 흐름을 공유한다.
// 발송 함수(ctx.reply vs bot.api.sendMessage)와 옵션만 다르므로 여기 하나로 모은다.
//
// ★HTML 채택 근거(2026-07-23): 텔레그램 HTML 은 `< > &` 3글자만 이스케이프하면 되고 표·긴
// 메시지에도 크래시가 없다. MarkdownV2(telegramify)는 18개 예약문자를 문맥마다 이스케이프해야
// 해 표 셀 하이픈(`\\-`) 등에서 parse 400 → plain 폴백으로 포맷을 통째로 잃었다(라이브 실사고).
interface TgSendExtra {
  parse_mode?: "HTML";
  reply_parameters?: { message_id: number };
  /** 선택지 버튼 — 평문 폴백에서도 유지한다(버튼 없는 질문이 «보냈음» 이 되면 안 된다). */
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
}
type TgSend = (chunk: string, extra: TgSendExtra) => Promise<unknown>;

// telegramFormat output 은 Telegram HTML subset(<b>·<code>·<a> 등)이다. HTML parse 실패
// fallback 에서는 parse_mode 없이 보낼 plain text 가 필요하므로 태그를 제거·언이스케이프한다.
// ★원래 태그 노출 버그(2026-07): 실패 시 raw HTML 을 그대로 보내 <b> 등이 노출됐다 — 폴백에서
// 태그를 스트립해 재발을 막는다(라이브러리 교체가 아니라 폴백을 고치는 게 옳은 수정이었다).
const htmlToPlainText = (html: string): string =>
  html
    // 링크는 "텍스트 (url)" 로 살린다. 아래 태그 스트립에 `a` 도 포함해, 이 규칙이 못 잡은
    // 비표준 <a>(href 없음 등)의 잔여 태그까지 반드시 제거(태그 노출 재발 안전망).
    .replace(/<a\s+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(
      /<\/?(?:a|b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote|tg-spoiler|span)[^>]*>/gi,
      "",
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

// Markdown → Telegram HTML subset 변환 + 4096 분할(라이브러리가 태그 경계 보존) + 분할기가 못 지키는 조각 맞추기(`fitTelegramChunks`).
const formatForTelegram = (text: string): { chunks: string[]; parseMode?: "HTML" } => ({
  chunks: fitTelegramChunks(splitHtmlForTelegram(telegramFormat(spellOutLocalFileLinks(text)))),
  parseMode: "HTML",
});

// ─── transport(HttpError) 재시도 ─────────────────────────────────────────
// 실 버그(2026-07): 새벽 스케줄 outbound 가 grammy HttpError("Network request … failed")
// 로 실패 → 재시도 없어 알림 유실(schedules.last_error). 맥 sleep 아님·폴링 생존 =
// 순간 transport 실패(유휴 커넥션 노화 추정). 재연결이면 곧 복구되므로 바운드 재시도한다.
//
// ★재시도 대상 = **일시적 실패**만. 영구/논리 실패는 즉시 전파해 호출부 폴백에 맡긴다:
//   - HttpError = 네트워크/전송 계층 실패 → 재연결로 복구 가능 → 재시도.
//   - GrammyError **5xx**(502 Bad Gateway 등) = 텔레그램 **서버측 일시 장애** → 재시도.
//     ★2026-07-26 실측 버그: 종전엔 GrammyError 를 전부 "논리 에러"로 보고 재시도에서
//     제외했는데, grammy 는 502 도 GrammyError 로 던진다(error.js:47 `Call to '<m>' failed!`
//     + error_code=502). 그래서 아침 스케줄 알림 2건(뉴스 브리핑 5661자·GA 리포트 2056자)이
//     **재시도 한 번 없이** 버려졌다 — 내용은 transcripts 에 남았는데 사용자에겐 미도달.
//   - GrammyError **4xx**(400 parse HTML 실패·403 forbidden 등) = 같은 요청 재전송해도
//     동일 실패 → 재시도 무의미. 즉시 전파해서 호출부의 HTML→plain 폴백이 처리하게 둔다.
// sendMessage 는 멱등이 아니라 재시도 시 드문 중복 가능하나, 알림은 "드문 중복 > 유실"
// 이므로 재시도 채택. 추가 dedup 장치는 두지 않는다(과설계 회피 — 중복은 감수).
/**
 * ★**429 는 4xx 지만 재시도한다** (2026-08-06 — "간혹 텔레그램 메시지가 안 온다").
 *
 * 위 주석의 근거("4xx = 같은 요청 재전송해도 동일 실패")가 **429 에는 성립하지 않는다.**
 * 429 는 논리 오류가 아니라 **흐름 제어**다 — 텔레그램이 `retry_after` 초 뒤에 다시 보내라고
 * 알려주는 것이고, 그때 보내면 성공한다. 그런데 코드가 4xx 를 한 덩어리로 묶어 **버렸다**.
 *
 * 언제 터지나: 같은 챗에 발송이 몰릴 때 — 긴 답변이 4096자로 쪼개져 여러 청크로 나갈 때,
 * 아침 스케줄 알림이 겹칠 때, 매니저 완료 통지가 몰릴 때. 평소엔 안 나고 **몰릴 때만** 난다
 * ("간혹" 이라는 증상과 정확히 맞는다). 502 유실 때와 같은 부류 — 다른 에러 코드일 뿐.
 */
const retryAfterMs = (e: unknown): number | null => {
  if (!(e instanceof GrammyError) || e.error_code !== 429) return null;
  const ra = (e.parameters as { retry_after?: unknown } | undefined)?.retry_after;
  // 서버가 준 값이 진실 — 우리 백오프보다 우선한다(짧게 재시도하면 또 429 를 받는다).
  // 상한을 둔다: 비정상적으로 큰 값이 오면 재시도 예산을 통째로 잡아먹는다.
  if (typeof ra === "number" && ra > 0) return Math.min(ra * 1000, 120_000);
  return 3_000; // retry_after 미제공(드묾) — 보수적 기본값.
};

const isRetriableSendError = (e: unknown): boolean => {
  if (e instanceof HttpError) return true;
  if (e instanceof GrammyError) {
    if (e.error_code === 429) return true; // 흐름 제어 — 위 주석.
    return e.error_code >= 500; // 5xx = 서버측 일시 장애. 그 외 4xx 는 논리 오류.
  }
  return false;
};

// 재시도 예산 2종 — **호출 성격에 따라 다르다**:
//  - 대화형(답글·첨부·수정): 사용자가 기다리므로 짧게(총 ~5s). 늦은 답보다 빠른 실패가 낫다.
//  - 아웃바운드 알림(scheduler 등 fire-and-forget): 아무도 안 기다리므로 길게(총 ~80s).
//    실측 502 장애가 분 단위였다 — 5s 창으론 못 넘긴다. 유실이 지연보다 훨씬 나쁘다.
const TRANSPORT_RETRY_DELAYS_MS = [500, 1500, 3000];
const OUTBOUND_RETRY_DELAYS_MS = [500, 1500, 3000, 15_000, 60_000];

export /**
 * 텔레그램 에러를 **진단 수치만** 남는 한 줄로. 에러 객체를 `console.*` 에 그대로 넘기면
 * util.inspect 가 `payload` 를 통째로 펼친다 (2026-07-31 전체검토 P0-2).
 *
 * 실측: 502 한 건이 `payload.chat_id`(실 텔레그램 id) + `payload.text`(발신 본문 전문)를
 * **77줄 / 8,335자**로 로그에 적재했고, 아웃바운드 재시도가 5회라 같은 본문이 최대 6번
 * 쌓였다. `/logs` 출구는 커밋 4d4a18c 로 막았지만 **입구가 열려 있었다.**
 *
 * 남기는 것: 에러 종류 · API 오류코드 · 서버 설명 · 메서드 · 본문 길이(크기 축 진단용).
 * 안 남기는 것: chat_id · 본문 · 토큰 · 스택(스택은 grammy 내부라 진단가치 낮음).
 */
/**
 * **재시작 창의 메시지를 버리지 않는다** (2026-07-31 전체검토 P1).
 *
 * ★사고: `drop_pending_updates: true` 였다. 그런데 이 데몬은 하루 **23~49회** 재시작하고
 *  (실측 07-28 49회 / 07-29 32 / 07-30 23), 종료→부팅 창이 **1~5초**다. 그 창에 온
 *  메시지는 텔레그램 서버에 쌓였다가 부팅 시 offset 으로 **통째로 버려졌다** — 사용자에겐
 *  "보냈는데 씹혔다" 로만 보이고 로그·DB 어디에도 흔적이 없다. `shutdown()` 도 in-flight
 *  턴이나 큐 대기분을 기다리지 않으므로 창은 더 넓어진다.
 *
 * 그렇다고 무조건 받으면(텔레그램은 24시간 보관) 오래 꺼져 있던 인스턴스가 부팅하면서
 * 하루치 메시지에 전부 답한다 — `true` 였던 이유가 그거다. 그래서 **시간으로 가른다**:
 *  - 창 안(기본 10분): 정상 처리 — 재시작 케이스가 여기 전부 들어온다.
 *  - 창 밖: 턴을 돌리지 않되 **말한다**(조용히 버리는 게 원래 사고였다). 부팅당 1회 집계.
 */
/** 재시작 창(실측 1~5초)을 넉넉히 덮되, 하루치 밀린 메시지엔 안 답하는 값. */
const INBOUND_STALE_MS = 10 * 60_000;
const BOOT_TS = Date.now();
/** 창 밖이라 처리하지 않은 메시지 — 부팅당 1회만 집계 통지한다(스팸 방지). */
let staleInboundCount = 0;
let staleInboundNotified = false;

const describeTelegramError = (e: unknown): string => {
  if (e instanceof GrammyError) {
    const method = typeof e.method === "string" ? e.method : "?";
    const len =
      typeof (e.payload as { text?: unknown } | undefined)?.text === "string"
        ? `, text ${((e.payload as { text: string }).text).length}자`
        : "";
    return `GrammyError ${e.error_code} ${e.description} (method=${method}${len})`;
  }
  if (e instanceof HttpError) {
    // 내부 FetchError 의 message 에 `.../bot<TOKEN>/...` 가 들어 있다 — message 를 쓰지 않고
    // 종류만 남긴다(로거의 redactSecrets 가 2차 그물이지만 여기서 애초에 안 만든다).
    const inner = (e as { error?: unknown }).error;
    const code = (inner as { code?: unknown } | undefined)?.code;
    return `HttpError(transport)${typeof code === "string" ? ` ${code}` : ""}`;
  }
  if (e instanceof Error) return `${e.name}: ${e.message.slice(0, 200)}`;
  return String(e).slice(0, 200);
};

const sendWithTransportRetry = async (
  send: TgSend,
  chunk: string,
  extra: TgSendExtra,
  delays: readonly number[] = TRANSPORT_RETRY_DELAYS_MS,
): Promise<unknown> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send(chunk, extra);
    } catch (e) {
      // 일시적 실패만, 그리고 바운드 내에서만 재시도. 그 외는 즉시 전파.
      if (!isRetriableSendError(e) || attempt >= delays.length) throw e;
      // ★429 는 **서버가 알려준 대기 시간**을 쓴다 — 우리 백오프(0.5s…)로 먼저 때리면
      //  또 429 를 받아 재시도 예산만 태운다. 그 외 실패는 기존 백오프 그대로.
      const delay = retryAfterMs(e) ?? delays[attempt]!;
      console.warn(
        `telegram send failed (일시적 — ${e instanceof GrammyError ? `API ${e.error_code}` : "transport"}), ` +
          `retry ${attempt + 1}/${delays.length} in ${delay}ms — ${describeTelegramError(e)}`,
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
};

// text 를 변환·분할해 청크별로 send 한다. replyToMessageId 있으면 *첫 청크만* 답글로
// (멀티청크 시각잡음 회피). throwOnFail 이면 plain 폴백까지 실패 시 rethrow(발신 실패를
// 호출자가 알아야 하는 sendOutgoing 용); 아니면 남은 청크를 긴 예산으로 뒤에서 재전송(resendInBackground).
// send 는 sendWithTransportRetry 로 감싸므로 여기 하나로 4곳(reply·attachment·edited·
// sendOutgoing) 발송 경로 전부가 transport 재시도를 얻는다.
/**
 * 보낸 메시지의 `message_id` 회수 — 답장 라우팅의 재료 (2026-08-10).
 * 응답 shape 를 못 읽어도 발송은 성공이므로 조용히 건너뛴다(편의 기능의 재료일 뿐).
 */
const extractMessageId = (r: unknown): number | null => {
  const id = (r as { message_id?: unknown } | null | undefined)?.message_id;
  return typeof id === "number" ? id : null;
};

/**
 * 평문 폴백 토막 일부가 간 뒤 실패 (2026-11-23 C2). 같은 조각은 언제나 같은 토막으로 나뉘므로(`splitPlainForTelegram`)
 * **위치만** 싣는다 — 이어 보낼 땐 `sendChunk(…, fromPiece = delivered)`. 간 통의 id 는 이미 `onSent` 로 넘어갔다.
 */
class PartialChunkSend extends Error {
  readonly original: unknown;
  /** 앞서 간 토막 수 = 처음 못 간 토막의 0-기준 위치. */
  readonly delivered: number;
  readonly total: number;
  constructor(original: unknown, delivered: number, total: number) {
    super(`telegram plain fallback stopped at part ${delivered + 1}/${total}`);
    this.original = original;
    this.delivered = delivered;
    this.total = total;
  }
}

/**
 * 청크 하나 — HTML 로 보내고, 실패하면 태그를 벗긴 plain 으로. 통이 하나 **갈 때마다 즉시** `onSent(id | null)`
 * (`null` = 갔지만 응답에서 id 를 못 읽음) — 카드·뒤 재전송은 간 그때 답글 매핑을 남긴다.
 * HTML 실패(주로 Telegram parse error) → plain 폴백. ★태그를 스트립해 보낸다(raw HTML 그대로 보내면 <b> 등이
 * 노출됨 = 원래 버그). transport 실패였다면 여기 도달 시점엔 이미 재시도가 소진된 상태이나, plain 폴백도 재시도해 본다.
 * ★plain 이 한 통 상한을 넘으면(링크 URL 을 펼친 긴 한 줄 — HTML 표시는 상한 안이라 분할 직후엔 그대로 둔 조각) 토막으로
 *  나눠 순서대로 보내고 버튼은 마지막 토막에만 (2026-11-23 C2 — 종전엔 4096 초과 평문을 그대로 보내 서버가 거절, 그 조각부터 유실).
 * 실패: 이 조각의 첫 통이면 원래 에러를 그대로, 토막 j(≥1)에서면 `PartialChunkSend`. `fromPiece ≥ 1` = 부분 실패를 이어 보냄 —
 *  HTML 을 다시 시도하지 않고(앞 토막과 같은 평문 표시) 그 토막부터.
 */
const sendChunk = async (
  send: TgSend,
  chunk: string,
  extra: TgSendExtra,
  htmlDelays: readonly number[],
  plainDelays: readonly number[],
  onSent: (id: number | null) => void,
  fromPiece = 0,
): Promise<void> => {
  if (fromPiece === 0) {
    // 보낸 결과(id)와 onSent 를 가른다 — onSent 가 던져도 «HTML 실패» 로 읽어 평문으로 한 번 더 보내지 않게.
    let sent: { id: number | null } | null = null;
    try {
      sent = { id: extractMessageId(await sendWithTransportRetry(send, chunk, extra, htmlDelays)) };
    } catch (e) {
      console.error(`telegram formatted send failed, falling back to plain — ${describeTelegramError(e)}`);
    }
    if (sent !== null) {
      onSent(sent.id);
      return;
    }
  }
  const plain = htmlToPlainText(chunk);
  const pieces = plain.length <= TELEGRAM_TEXT_MAX ? [plain] : splitPlainForTelegram(plain);
  const plainExtra: TgSendExtra = extra.reply_markup !== undefined ? { reply_markup: extra.reply_markup } : {};
  for (let j = fromPiece; j < pieces.length; j++) {
    let r: unknown;
    try {
      r = await sendWithTransportRetry(send, pieces[j]!, j === pieces.length - 1 ? plainExtra : {}, plainDelays);
    } catch (e) {
      if (j === 0) throw e;
      throw new PartialChunkSend(e, j, pieces.length);
    }
    onSent(extractMessageId(r));
  }
};

/** 실패 원인 — 부분 실패면 감싼 원래 에러. */
const sendFailureCause = (e: unknown): unknown => (e instanceof PartialChunkSend ? e.original : e);

/**
 * ★유실을 **판정 수치와 함께** 남긴다 (2026-08-06) — 종전엔 종류만 적혀 있어, 원격 인스턴스(회사 PC 는
 *  접속 불가)에서 "안 왔다" 를 로그로 확인할 수 없었다. 몇 번째 청크가·전체 몇 개 중·얼마짜리가 못 갔는지가 진단의 재료다.
 *  평문 토막 일부가 갔으면 어느 토막부터 못 갔는지·앞서 몇 통 갔는지까지(2026-11-23 C2).
 */
const reportChunkLost = (i: number, chunks: readonly string[], e: unknown): void => {
  const p = e instanceof PartialChunkSend ? e : null;
  console.error(
    `★telegram 발송 유실 — 청크 ${i + 1}/${chunks.length}(${chunks[i]!.length}자)` +
      (p !== null
        ? ` · 평문 토막 ${p.delivered + 1}/${p.total} 부터 미도달 · 앞 ${p.delivered}통 도달 — 나머지가 **사용자에게 도달하지 않았습니다**. `
        : `가 HTML·plain 양쪽 다 실패해 **사용자에게 도달하지 않았습니다**. `) +
      describeTelegramError(sendFailureCause(e)),
  );
};

/**
 * 대화별 «뒤로 미룬 답» 의 꼬리 — 그 대화에 뒤에서 다시 보내는 답이 남아 있으면 **새 답도 그 뒤에 선다** (2026-10-09 재검토).
 * ★종전엔 실패한 답을 뒤로 넘기고 바로 돌아와, 코어가 보낸 다음 답이 먼저 도착했다(실측: 답B 16초 · 답A 30초) — 사용자가 답이 없어
 *  다시 물으면 새 답 뒤에 옛 답이 또 왔다. 끝나면 비운다(쌓이지 않는다).
 */
const chatBacklog = new Map<string, Promise<void>>();
/**
 * 줄의 한 자리가 다음 답을 붙잡는 최대 시간. 긴 예산(재시도 대기 합 ≈80초)을 넉넉히 덮되, 멈춘 발송(응답 없는 연결)이
 * 그 대화의 **모든** 다음 답을 무기한 막지 않게 한다(2026-10-10 재검토). 넘기면 줄만 풀어준다 — 그 발송은 뒤에서 계속 간다.
 */
let BACKLOG_HOLD_MAX_MS = 180_000;
/** 회귀 검사용 — 3분을 기다리지 않고 «멈춘 발송이 줄을 풀어주는가» 를 동작으로 본다. */
export const setBacklogHoldMsForTest = (ms: number): void => {
  BACKLOG_HOLD_MAX_MS = ms;
};
const enqueueBacklog = (chatKey: string, job: () => Promise<void>): void => {
  const tail = (chatBacklog.get(chatKey) ?? Promise.resolve())
    .then(() => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const hold = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`telegram 뒤로 미룬 답이 ${String(BACKLOG_HOLD_MAX_MS / 1000)}초를 넘겨 다음 답의 줄을 풀어줍니다(그 발송은 계속 시도합니다)`);
          resolve();
        }, BACKLOG_HOLD_MAX_MS);
        timer.unref?.();
      });
      return Promise.race([job().catch(() => {}), hold]).finally(() => clearTimeout(timer));
    })
    .catch(() => {})
    .finally(() => {
      if (chatBacklog.get(chatKey) === tail) chatBacklog.delete(chatKey);
    });
  chatBacklog.set(chatKey, tail);
};

export const sendFormatted = async (
  send: TgSend,
  text: string,
  opts?: {
    replyToMessageId?: number;
    throwOnFail?: boolean;
    retryDelays?: readonly number[];
    /** 어느 대화인지 — 뒤로 미룬 답이 있으면 그 뒤에 줄을 세우는 데 쓴다(없으면 줄 없이 바로 보낸다). */
    chatKey?: string;
    /**
     * 뒤에서(줄을 서거나 재전송으로) 나중에 간 청크의 id. 반환값엔 **지금** 간 것만 있다 — 이걸 안 받으면 늦게 간 답은
     * 답장 매핑에 안 묶여, 사용자가 그 답에 답장해도 원래 세션으로 못 간다(2026-10-10 재검토).
     */
    onLateIds?: (ids: number[]) => void;
  },
): Promise<number[]> => {
  const { chunks, parseMode } = formatForTelegram(text);
  const extraFor = (i: number): TgSendExtra => ({
    ...(parseMode !== undefined ? { parse_mode: parseMode } : {}),
    ...(opts?.replyToMessageId !== undefined && i === 0
      ? { reply_parameters: { message_id: opts.replyToMessageId } }
      : {}),
  });
  const chatKey = opts?.chatKey;
  if (chatKey !== undefined && opts?.throwOnFail !== true && chatBacklog.has(chatKey)) {
    // 이 대화에 아직 못 간 앞 답이 있다 — 앞지르지 않게 그 뒤에 선다(같은 긴 예산).
    enqueueBacklog(chatKey, () => resendInBackground(send, chunks, 0, extraFor, opts?.onLateIds));
    return [];
  }
  // ★청크 **전부**의 id 를 모은다 — 사용자는 어느 청크에든 답장할 수 있다.
  const messageIds: number[] = [];
  const collect = (mid: number | null): void => {
    if (mid !== null) messageIds.push(mid);
  };
  for (let i = 0; i < chunks.length; i++) {
    try {
      await sendChunk(send, chunks[i]!, extraFor(i), opts?.retryDelays ?? TRANSPORT_RETRY_DELAYS_MS, TRANSPORT_RETRY_DELAYS_MS, collect);
    } catch (e2) {
      if (opts?.throwOnFail === true) {
        reportChunkLost(i, chunks, e2);
        throw sendFailureCause(e2);
      }
      // 평문 토막 일부가 이미 갔으면 그 다음 토막부터 잇는다(이미 간 토막은 다시 안 보낸다 — 2026-11-23 C2).
      const fromPiece = e2 instanceof PartialChunkSend ? e2.delivered : 0;
      // ★대화형 답은 여기서 묻지 않는다 (2026-10-09 적대 검토 P3). 종전엔 로그만 찍고 정상 반환해
      //  코어는 «배달됨» 으로 알았고, 텔레그램이 10초 남짓 흔들리면 본답이 **조용히** 사라졌다 —
      //  같은 장애에 스케줄 알림은 80초 + 5분 재전송으로 살아남는데 사용자가 기다리던 답만 죽었다.
      //  그래서 이 청크부터 끝까지를 **스케줄 알림과 같은 긴 예산**으로 뒤에서 순서대로 보낸다
      //  (대화형 짧은 예산 = 사용자를 오래 붙잡지 않으려는 것이지 포기하려는 게 아니다).
      //  남은 청크를 넘기고 멈춘다 — 이어서 보내면 장애 중에 뒤 청크만 먼저 도착해 순서가 뒤집힌다.
      console.error(
        `telegram 답 발송 실패 — 청크 ${i + 1}/${chunks.length}(${chunks[i]!.length}자)` +
          `${fromPiece > 0 ? `의 평문 토막 ${fromPiece + 1}` : ""}부터 ` +
          `${chunks.length - i}개를 긴 예산으로 뒤에서 다시 보냅니다. ${describeTelegramError(sendFailureCause(e2))}`,
      );
      if (chatKey !== undefined) enqueueBacklog(chatKey, () => resendInBackground(send, chunks, i, extraFor, opts?.onLateIds, fromPiece));
      else void resendInBackground(send, chunks, i, extraFor, opts?.onLateIds, fromPiece).catch(() => {});
      break;
    }
  }
  return messageIds;
};

/**
 * 대화형 답의 남은 청크를 **스케줄 알림과 같은 예산**(`OUTBOUND_RETRY_DELAYS_MS`)으로 보낸다.
 * 그래도 못 가면 로그 + `plugin.error` 로 «미배달» 을 남긴다 — 사용자가 못 받은 답이 흔적 없이 끝나지 않게.
 * 간 통의 id 는 간 그때 `onIds` 로 넘긴다 — 호출자가 답장 매핑에 묶는다.
 * `fromPiece` = 첫 청크(`from`)의 평문 토막 일부가 이미 갔을 때 이어 보낼 토막 위치(2026-11-23 C2). 뒤 청크는 처음부터.
 */
const resendInBackground = async (
  send: TgSend,
  chunks: readonly string[],
  from: number,
  extraFor: (i: number) => TgSendExtra,
  onIds?: (ids: number[]) => void,
  fromPiece = 0,
): Promise<void> => {
  const bindNow = (mid: number | null): void => {
    if (mid === null) return;
    try {
      onIds?.([mid]);
    } catch {
      /* 매핑은 편의 기능 — 배달을 무르지 않는다 */
    }
  };
  for (let i = from; i < chunks.length; i++) {
    try {
      await sendChunk(send, chunks[i]!, extraFor(i), OUTBOUND_RETRY_DELAYS_MS, OUTBOUND_RETRY_DELAYS_MS, bindNow, i === from ? fromPiece : 0);
      console.log(`telegram 답 재전송 성공 — 청크 ${i + 1}/${chunks.length}(${chunks[i]!.length}자)`);
    } catch (e) {
      reportChunkLost(i, chunks, e);
      const p = e instanceof PartialChunkSend ? e : null;
      try {
        getEventBus().publish({
          type: "plugin.error",
          ts: Date.now(),
          payload: {
            pluginName: "telegram-channel",
            phase: "runtime",
            error: `reply undelivered — chunk ${i + 1}/${chunks.length} (${chunks[i]!.length} chars)${p !== null ? ` from plain part ${p.delivered + 1}/${p.total} (${p.delivered} sent)` : ""} failed after the long retry budget${i + 1 < chunks.length ? `; the remaining ${String(chunks.length - i - 1)} chunk(s) were not sent` : ""}: ${describeTelegramError(sendFailureCause(e))}`,
          },
        });
      } catch {
        /* 버스 실패 — 위 로그가 남았다 */
      }
      // ★한 청크를 끝내 잃으면 나머지는 보내지 않는다 — 중간이 빠진 채 뒤 청크만 도착하면 읽을 수 없는 답이 된다(재검토).
      return;
    }
  }
};

/**
 * 인입 응답 송신 — **보낸 id 를 세션에 묶는다** (2026-09-04).
 *
 * ★종전엔 세 개의 `reply` 클로저가 `sendFormatted` 의 반환값을 **버렸다.** 그래서 답장
 *  매핑(`recordOutboundMessage`)은 `deliverOutbound`(egress 사본)에서만 쌓였고, 사용자가
 *  *텔레그램에서 직접 받은 답*에 답글을 달면 매핑이 없어 조용히 현재 세션으로 떨어졌다.
 *  실측: `답장 → 발원 세션으로 라우팅` 로그가 2026-06-11~09-04 전 기간 **0건** —
 *  08-10 에 만든 답장 라우팅이 한 번도 걸린 적이 없었다.
 *
 * ★세 곳이 같은 일을 하고 있었으므로 **이음매를 하나로 만든다** — 한 곳만 고치면 "어떤
 *  답엔 답장이 걸리고 어떤 답엔 안 걸린다" 는 지금 결함의 모양이 그대로 남는다.
 */
export const replyAndRecord = async (
  send: TgSend,
  sessionId: string,
  chatId: string,
  out: string,
  opts?: {
    /**
     * 답장이 세션을 **바꿨을 때** 그 세션(아니면 null). 라벨의 신호는 이것뿐이다 —
     * `sessionId` 를 주면 채널↔세션 바인딩이 생기는 순간 **모든 답**에 라벨이 붙는다.
     */
    repliedSession?: string | null;
    replyToMessageId?: number;
  },
): Promise<ChannelMessageRef> => {
  // ★라벨 합성을 **이 안**에 둔다 (2026-09-04). 호출부에서 `prefix + out` 로 만들면
  //  «계산해놓고 안 붙이는» 변이가 조용히 통과한다(실측: 그 변이로 2,810건이 전부 초록).
  //  여기 있으면 스텁 send 로 **붙는 것 자체를 잰다**.
  // 갈렸을 때만(그 세션이 기본 세션이어도 — 2026-10-26 확정 기준: 다른 세션으로 연결된 후속 응답엔 표시).
  const replied = opts?.repliedSession;
  const prefix = replied === undefined || replied === null ? "" : outboundSessionLabel(replied);
  // 청크 전부를 묶는다 — 사용자는 어느 청크에든 답장할 수 있다(sendFormatted 와 같은 이유). 뒤에서 늦게 간 청크도 같다.
  const bind = (ids: number[]): void => {
    const now = Date.now();
    for (const id of ids) recordOutboundMessage("telegram", chatId, id, sessionId, now);
  };
  // 보낸 id 를 돌려준다 — 핸들러가 송신 이벤트에 실어 대화 기록 행에 묶는다(답글 원문을 정확히 짚는 재료, 2026-10-19).
  //  늦게 간 청크(onLateIds)는 이벤트 뒤라 행에 못 묶는다 — 그 청크에 단 답글은 인용만 간다.
  const sentIds = await sendFormatted(send, withSessionLabel(prefix, out), {
      chatKey: chatId,
      onLateIds: bind,
      ...(opts?.replyToMessageId !== undefined ? { replyToMessageId: opts.replyToMessageId } : {}),
    });
  bind(sentIds);
  return { address: chatId, messageIds: sentIds };
};

// ─── 축1 선택지(inline keyboard) callback_data 맵 ─────────────────────────
// 텔레그램 callback_data 는 64바이트 제한 — 긴 value(보기 값)를 직접 실으면 잘리거나
// 전송이 실패한다. 그래서 presentOptions 가 보기를 띄울 때 value 를 *맵에 저장*하고
// 짧은 id(`o<n>`)만 callback_data 에 싣는다. 사용자가 버튼을 누르면 callback_query
// 핸들러가 id→value 를 복원해 *일반 인바운드 메시지처럼* router 로 흘려보낸다.
//
// 누수 방지: 전역 LRU(삽입순 Map) 로 총 항목 수를 cap. cap 초과 시 가장 오래된 항목부터
// 제거(per-chat 격리 대신 단순 전역 cap — 작고 견고). id 는 단조 증가 카운터로 충돌 0.
//
// ★값과 **함께 물어본 세션**을 들고 있는다 (2026-08-12) — 대시보드에서 시작한 턴이
//  텔레그램에 물었을 때, 사용자가 누른 답이 *일하던 세션*으로 돌아가게. 텔레그램에서 받은 턴도
//  자기 세션을 싣는다(2026-10-12 — 답글로 다른 세션에서 돈 턴이 있어 «묶인 세션과 같다» 가 거짓이었다).
const PROMPT_OPTION_CAP = 500;
interface PromptOptionEntry {
  value: string;
  /** 물어본 세션(egress 로 물었을 때만). undefined = 이 대화의 기본 세션(현행). */
  session?: string;
  /** 질문 발급 id(`prompt-answer-claims.ts`) — 같은 질문의 답은 어느 채널에서든 한 번만 처리한다. 없으면(슬래시) 종전 그대로. */
  promptId?: string;
}
const promptOptionMap = new Map<string, PromptOptionEntry>();
let promptOptionSeq = 0;
/**
 * ★부팅마다 바뀌는 표식 — id 에 섞는다 (2026-10-09 적대 검토 P4). 번호만 쓰면 재시작 뒤 `o0` 부터 다시 매겨져,
 *  재시작 전 메시지의 버튼(«보관»=o0)을 누르면 **새 질문의 o0(«전부 삭제»)** 이 사용자 발화로 들어갔다.
 *  표식이 다르면 옛 버튼은 표에 없어 «만료» 안내로 빠진다. callback_data 64바이트 안이다(6+수 자).
 */
const promptOptionBoot = Math.floor(Math.random() * 36 ** 5).toString(36).padStart(5, "0");
const storePromptOption = (value: string, session?: string, promptId?: string): string => {
  const id = `o${promptOptionBoot}${(promptOptionSeq++).toString(36)}`;
  promptOptionMap.set(id, {
    value,
    ...(session !== undefined ? { session } : {}),
    ...(promptId !== undefined ? { promptId } : {}),
  });
  while (promptOptionMap.size > PROMPT_OPTION_CAP) {
    const oldest = promptOptionMap.keys().next().value;
    if (oldest === undefined) break;
    promptOptionMap.delete(oldest);
  }
  return id;
};

// IANA mime → 확장자 최소 매핑 (mime 우선, 없으면 file_path 확장자, 둘 다 없으면 "bin").
const MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "video/mp4": "mp4",
  "text/plain": "txt",
};

const pickExt = (mime: string | undefined, filePath: string | undefined): string => {
  if (mime !== undefined && MIME_EXT[mime] !== undefined) return MIME_EXT[mime];
  if (filePath !== undefined) {
    const e = path.extname(filePath).replace(/^\./, "").toLowerCase();
    if (e !== "") return e;
  }
  return "bin";
};

// 축1 presentOptions 본체(ctx 클로저) — question + options 를 inline keyboard 로 1회
// 렌더하고 즉시 반환(비차단). 각 보기의 value 는 promptOptionMap 에 저장하고 짧은 id 만
// callback_data 로 싣는다(64바이트 제한 회피). note 가 있으면 질문 아래 덧붙인다. 렌더
// 실패(텔레그램 API 등)는 {ok:false,error} — MCP 도구가 재시도/텍스트 폴백 판단.
// ★`session` = 이 턴이 **바인딩과 갈려** 도는 세션(답글로 다른 세션에 이어 말한 턴 · 그런 선택지를 누른 턴) — 그때만 버튼에
//  실어 클릭이 **물어본 세션**으로 돌아가게 한다 (2026-10-12). 종전엔 안 실어서 답글 턴의 답이 기본 세션으로 갔다(재현: 물은 턴
//  dashboard:X → 답 dashboard:default). ★갈리지 않은 턴엔 **싣지 않는다**(null) — 실으면 클릭이 명시 세션을 달고 들어가
//  `/sessions` 의 «세션 선택기가 있는 채널» 가드에 걸려 **세션 목록 버튼이 전부 거절됐다**(같은 날 릴리스 적대 검토 F1, 실측).
//  안 실으면 클릭은 그때의 바인딩을 따른다 — 갈리지 않은 턴에선 그게 물어본 세션이다.
// ★`labelSession` = 이 턴이 **바인딩과 갈린** 세션(답글·다른 세션 선택지로 연결) — 그때만 질문 앞에 `[세션 이름]`(2026-10-26 확정 기준:
//  다른 세션으로 연결된 후속 선택지엔 표시, 현재 세션 직접 선택지엔 생략). 갈리지 않으면 null.
const buildPresentOptions =
  (ctx: Context, session: string | null, labelSession: string | null, originThreadKey: string): NonNullable<IncomingMessage["presentOptions"]> =>
  async (question, options, opts) =>
    renderOptions(
      (text, extra) => ctx.reply(text, extra),
      question,
      options,
      {
        ...opts,
        chatId: String(ctx.chat?.id ?? ""),
        originThreadKey,
        ...(session !== null ? { replyToSession: session } : {}),
        ...(labelSession !== null ? { labelSession } : {}),
      },
    );

/**
 * 선택지 렌더 본체 — **보내는 방법만** 주입받는다(ctx.reply / api.sendMessage).
 * 인입(ctx 있는 턴)과 egress(좌표만 아는 턴)가 같은 판단을 두 벌 갖지 않게 하는 자리다.
 */
export const renderOptions = async (
  send: TgSend,
  question: string,
  options: { label: string; value: string }[],
  opts?: { note?: string; replyToSession?: string; labelSession?: string; promptId?: string; chatId?: string; originThreadKey?: string },
): Promise<{ ok: true; channelRefs?: (ChannelMessageRef & { channel: string })[] } | { ok: false; error: string }> => {
  try {
    const inline_keyboard = options.map((o) => [
      // 값과 함께 **물어본 세션**·질문 id 를 들고 있는다(있을 때만) — 클릭이 그 세션으로 돌아가고, 답은 한 번만 처리되게.
      { text: o.label, callback_data: storePromptOption(o.value, opts?.replyToSession, opts?.promptId) },
    ]);
    // ★설명(note)은 채팅 답과 같은 변환기(telegramFormat)로 서식, 질문은 평문 — HTML 모드라 `< > &` 만 이스케이프 (2026-11-18).
    // 세션 라벨 — 판정은 호출부(인입=갈림, 좌표=출처 세션), 이름 규칙은 코어 한 곳(`outboundSessionLabel`).
    const head = escapeTelegramHtml(withSessionLabel(outboundSessionLabel(opts?.labelSession), question));
    const noteHtml = opts?.note !== undefined && opts.note.trim() !== "" ? telegramFormat(spellOutLocalFileLinks(opts.note)) : "";
    const whole = splitHtmlForTelegram(noteHtml !== "" ? `${head}\n\n${noteHtml}` : head);
    // 한 통에 들어가면 종전처럼 한 통(질문 → 설명 → 버튼). 넘치면 설명 조각을 먼저 보내고 **마지막에 질문 + 버튼** —
    //  버튼 바로 위에 그 질문이 있고 설명은 그 앞에 온전히 있다. 설명 조각 하나라도 못 가면 버튼을 보내지 않는다(설명 없는 승인 금지).
    const raw = whole.length <= 1
      ? whole
      : [...(noteHtml !== "" ? splitHtmlForTelegram(noteHtml) : []), ...splitHtmlForTelegram(head)];
    // 분할기는 줄 단위라 줄바꿈 없는 긴 줄(한 줄 초안·코드)은 한 조각에 남는다 — 텔레그램이 거절할 조각이면 **아무것도 보내기 전에**
    //  실패로 돌린다(설명 일부만 가고 버튼이 빠지는 것·재시도 때 앞 조각이 겹쳐 나가는 것 방지). 길이는 엔티티 해석 뒤 **보이는** 글자 기준 —
    //  링크 URL 은 세지 않는다(평문 폴백 `htmlToPlainText` 는 URL 을 펼치므로 그 길이로 재면 링크 달린 정상 설명을 막는다, R2).
    //  ★카드만의 정책이다 — 일반 답은 같은 조각을 평문으로 나눠 보낸다(`fitTelegramChunks`). 그래서 맞추기 **전에** 거른다.
    const over = raw.findIndex((c) => shownText(c).length > TELEGRAM_TEXT_MAX);
    if (over >= 0) {
      const len = shownText(raw[over]!).length;
      console.error(`telegram 선택지 미전송 — 조각 ${over + 1}/${raw.length} 이 ${len}자(상한 ${TELEGRAM_TEXT_MAX}) · 줄바꿈 없는 긴 줄`);
      return {
        ok: false as const,
        error: `option card not sent — part ${over + 1}/${raw.length} is ${len} chars, over Telegram's ${TELEGRAM_TEXT_MAX}-char message limit (a single line or code line is too long to split). Shorten the note: break long lines, keep the key points and link to the full material.`,
      };
    }
    // 빈 조각(코드 블록 경계)은 빼고 빈 라벨 링크는 평문으로 — 일반 답과 같은 맞추기 (2026-11-23 C2).
    const chunks = fitTelegramChunks(raw);
    // 분할기는 빈 글에 조각 0개를 준다 — 아무것도 안 보냈는데 성공이 되지 않게(종전엔 빈 글 전송이 실패로 돌아왔다).
    if (chunks.length === 0) return { ok: false as const, error: "option card has no text to send" };
    let chatOfSent: unknown;
    const sendAndSee: TgSend = async (text, extra) => {
      const r = await send(text, extra);
      chatOfSent = (r as { chat?: { id?: unknown } } | null)?.chat?.id ?? chatOfSent;
      return r;
    };
    // 일반 답글도 원 질문 세션으로 돌아온다 — 콜백의 1회 선택 수명과는 별개인 기존 영속 발원 기록. ★조각이 **간 그때** 남긴다:
    //  카드가 끝내 실패해도 이미 도착한 설명 조각에 단 답글은 물어본 세션으로 가야 한다(카드 성공 판정과 메시지 수명은 별개).
    const origin = opts?.originThreadKey ?? opts?.replyToSession;
    const chatKey = (): string | null => {
      const c = opts?.chatId ?? chatOfSent;
      return (typeof c === "string" || typeof c === "number") && String(c) !== "" ? String(c) : null;
    };
    const ids: number[] = [];
    // 실제로 간 통 수 — id 를 못 읽은 통도 센다(평문 폴백이 한 조각을 여러 통으로 보낼 수 있어 조각 수와 다르다, 2026-11-23 C2).
    let sentCount = 0;
    const recordNow = (id: number | null): void => {
      sentCount += 1;
      if (id === null) return;
      ids.push(id);
      const c = chatKey();
      if (origin !== undefined && c !== null) recordOutboundMessage("telegram", c, id, origin, Date.now());
    };
    for (let i = 0; i < chunks.length; i++) {
      const last = i === chunks.length - 1;
      try {
        // 전송 재시도 + HTML 실패 시 평문 폴백(버튼 유지 — 여러 통이면 마지막 통에만)은 일반 답과 같은 함수.
        await sendChunk(
          sendAndSee,
          chunks[i]!,
          last ? { parse_mode: "HTML", reply_markup: { inline_keyboard } } : { parse_mode: "HTML" },
          TRANSPORT_RETRY_DELAYS_MS,
          TRANSPORT_RETRY_DELAYS_MS,
          recordNow,
        );
      } catch (e) {
        const cause = sendFailureCause(e);
        if (chunks.length === 1 && sentCount === 0) throw cause;
        const why = cause instanceof Error ? cause.message : String(cause);
        console.error(
          `telegram 선택지 미전달 — 메시지 ${i + 1}/${chunks.length}(${chunks[i]!.length}자) 실패, 앞 ${sentCount}개는 보냄 · 버튼 미전송. ${describeTelegramError(cause)}`,
        );
        return {
          ok: false as const,
          error: `option card not delivered — message ${i + 1}/${chunks.length} failed after ${sentCount} sent; the buttons were not delivered: ${why}`,
        };
      }
    }
    const c = chatKey();
    return {
      ok: true as const,
      ...(ids.length > 0 && c !== null
        ? { channelRefs: [{ channel: "telegram", address: c, messageIds: ids }] }
        : {}),
    };
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
};

/** 텔레그램 메시지 한 통의 글자 상한(Bot API sendMessage text: 엔티티 해석 뒤 1-4096자). */
const TELEGRAM_TEXT_MAX = 4096;

/** HTML 모드 메시지의 보이는 글 — 태그를 빼고 이스케이프를 되돌린다(링크 URL 은 글자에 안 든다). 카드 거름과 조각 맞추기가 함께 쓴다. */
const shownText = (html: string): string =>
  html.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");

/** 텔레그램 HTML 모드의 평문 — 이 세 글자만 이스케이프하면 된다(위 «HTML 채택 근거»). */
const escapeTelegramHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * 평문을 한 통 상한 이하 토막으로 — 줄·공백 경계 우선 · 서로게이트 쌍 보존(`cutText`) · 공백뿐인 토막 없음.
 * ★같은 글엔 언제나 같은 토막이다 — 평문 폴백 부분 실패를 «토막 위치» 만으로 이어 보내는 근거(`PartialChunkSend`).
 */
const splitPlainForTelegram = (text: string): string[] => {
  const out: string[] = [];
  for (let left = text.trim(); left !== ""; ) {
    const [piece, rest] = cutText(left, TELEGRAM_TEXT_MAX);
    if (piece !== "") out.push(piece);
    left = rest;
  }
  return out;
};

/**
 * 분할기 조각을 텔레그램이 받는 모양으로 맞춘다 (2026-11-23 C2, 결정 `docs/decisions/2026-11-18-stability-c1-c3-review.md` §8).
 * 분할기(`splitHtmlForTelegram`)는 줄 단위로만 자르고 결과를 확인하지 않는다 — 실측: 줄바꿈 없는 4096 초과 줄은 한 조각 그대로,
 *  코드 블록의 긴 줄 앞뒤엔 **빈** `<pre><code></code></pre>` 조각. 서버가 둘 다 거절해 그 조각부터 답이 유실됐다.
 *  ① 표시도 평문도 공백뿐 → 뺀다 ② 표시가 공백인데 평문엔 내용(빈 라벨 링크 → URL) 또는 표시 4096 초과 → 평문 토막을 이스케이프해
 *  HTML 조각으로(그 조각만 서식을 잃는다 · 표시 = 평문 폴백 = 토막) ③ 그 밖은 **바이트 그대로** — 평문 폴백이 4096 을 넘는
 *  링크 든 긴 줄도 HTML 로는 정상이라 두고(카드 «핵심 + 자료 링크» 결정), 넘친 평문은 보낼 때 나눈다(`sendChunk`).
 */
const fitTelegramChunks = (chunks: readonly string[]): string[] => {
  const out: string[] = [];
  chunks.forEach((chunk, i) => {
    const shown = shownText(chunk);
    if (shown.trim() !== "" && shown.length <= TELEGRAM_TEXT_MAX) {
      out.push(chunk);
      return;
    }
    const plain = htmlToPlainText(chunk);
    if (plain.trim() === "") return;
    const pieces = splitPlainForTelegram(plain);
    console.warn(
      `telegram 조각 ${i + 1}/${chunks.length} — 표시 ${shown.length}자·평문 ${plain.length}자라 서식 없이 평문 ${pieces.length}통으로 나눠 보냅니다`,
    );
    for (const p of pieces) out.push(escapeTelegramHtml(p));
  });
  return out;
};

const yyyymmdd = (epochSeconds: number): string => {
  const d = new Date(epochSeconds * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
};

interface RawFileRef {
  fileId: string;
  fileUniqueId: string;
  mimeType?: string;
  fileName?: string;
  fileSize?: number;
}

/** ctx.message 에서 첫 첨부의 raw 참조 + 중립 kind 추출 (photo 는 최대 해상도 1장). */
const extractFileRef = (
  ctx: Context,
): { ref: RawFileRef; kind: AttachmentKind } | null => {
  const m = ctx.message;
  if (m === undefined) return null;
  if (m.photo !== undefined && m.photo.length > 0) {
    const largest = m.photo[m.photo.length - 1]!;
    return {
      kind: "image",
      ref: {
        fileId: largest.file_id,
        fileUniqueId: largest.file_unique_id,
        mimeType: "image/jpeg", // telegram photo 는 항상 jpeg
        fileSize: largest.file_size,
      },
    };
  }
  if (m.document !== undefined) {
    const d = m.document;
    const kind: AttachmentKind = d.mime_type?.startsWith("image/") === true
      ? "image"
      : "document";
    return {
      kind,
      ref: {
        fileId: d.file_id,
        fileUniqueId: d.file_unique_id,
        mimeType: d.mime_type,
        fileName: d.file_name,
        fileSize: d.file_size,
      },
    };
  }
  if (m.voice !== undefined) {
    const v = m.voice;
    return {
      kind: "voice",
      ref: {
        fileId: v.file_id,
        fileUniqueId: v.file_unique_id,
        mimeType: v.mime_type,
        fileSize: v.file_size,
      },
    };
  }
  if (m.audio !== undefined) {
    const a = m.audio;
    return {
      kind: "audio",
      ref: {
        fileId: a.file_id,
        fileUniqueId: a.file_unique_id,
        mimeType: a.mime_type,
        fileName: a.file_name,
        fileSize: a.file_size,
      },
    };
  }
  if (m.video !== undefined) {
    const vid = m.video;
    return {
      kind: "video",
      ref: {
        fileId: vid.file_id,
        fileUniqueId: vid.file_unique_id,
        mimeType: vid.mime_type,
        fileName: vid.file_name,
        fileSize: vid.file_size,
      },
    };
  }
  return null;
};

/**
 * 첨부 다운로드 결과 — 성공 시 Attachment, 실패/초과 시 사용자 안내 노트.
 * 조용한 실패 금지 (원칙 3 + contract §Q2): note 가 있으면 IncomingMessage.text 에 주입.
 */
interface AcquireResult {
  attachment?: Attachment;
  note?: string;
}

const humanSize = (bytes: number | undefined): string => {
  if (bytes === undefined) return "크기 불명";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${bytes}B`;
};

const acquireAttachment = async (
  ctx: Context,
  token: string,
  channel: string,
  receivedAtSeconds: number,
): Promise<AcquireResult> => {
  const picked = extractFileRef(ctx);
  if (picked === null) return {};
  const { ref, kind } = picked;
  const displayName = ref.fileName ?? `${kind}.${pickExt(ref.mimeType, undefined)}`;

  // 크기 상한 — getFile 전에 알 수 있으면 (file_size) 즉시 차단.
  if (ref.fileSize !== undefined && ref.fileSize > ATTACHMENT_MAX_BYTES) {
    return {
      note: translate("srv.telegram.attachTooBig", { name: displayName, size: humanSize(ref.fileSize) }),
    };
  }

  try {
    const file = await ctx.api.getFile(ref.fileId);
    const filePath = file.file_path;
    if (filePath === undefined) {
      return { note: translate("srv.telegram.attachNoPath", { name: displayName }) };
    }
    // getFile 가 보고한 크기로 2차 가드.
    if (file.file_size !== undefined && file.file_size > ATTACHMENT_MAX_BYTES) {
      return {
        note: translate("srv.telegram.attachTooBig", { name: displayName, size: humanSize(file.file_size) }),
      };
    }

    const url = `https://api.telegram.org/file/bot${token}/${filePath}`;
    const res = await fetch(url);
    if (!res.ok) {
      return { note: translate("srv.telegram.attachHttp", { name: displayName, status: res.status }) };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > ATTACHMENT_MAX_BYTES) {
      return {
        note: translate("srv.telegram.attachTooBig", { name: displayName, size: humanSize(buf.byteLength) }),
      };
    }

    const mime = ref.mimeType ?? "application/octet-stream";
    const ext = pickExt(ref.mimeType, filePath);
    const dir = path.join(
      getPaths().attachmentsDir,
      channel,
      yyyymmdd(receivedAtSeconds),
    );
    await fs.mkdir(dir, { recursive: true });
    const abs = path.join(dir, `${ref.fileUniqueId}.${ext}`);
    await fs.writeFile(abs, buf);

    const attachment: Attachment = {
      kind,
      mimeType: mime,
      path: abs,
      filename: ref.fileName ?? path.basename(abs),
      bytes: buf.byteLength,
    };
    return { attachment };
  } catch (e) {
    console.error(`telegram attachment download failed — ${describeTelegramError(e)}`);
    return { note: translate("srv.telegram.attachFailed", { name: displayName }) };
  }
};

// Markdown → Telegram HTML subset 변환 + 4096 분할.
// `telegram-markdown-formatter` 위임(원칙 6 "직접 만들 일 아님"). 파싱 실패 시 per-chunk
// plain 폴백이 태그를 스트립해 보낸다(htmlToPlainText).

// module-scope bot 인스턴스 — sendOutgoing 이 scheduler 등 outgoing 사용자 (region
// dispatcher) 에게서 직접 호출될 때 재사용. TelegramChannel.start 가 가장 먼저
// init/start 하므로 그 시점에 cached 가 채워진다.
let cachedBot: Bot | null = null;

// 소유자 식별 집합 파싱 — TELEGRAM_ALLOWED_USER_IDS(콤마 구분 user id). 빈 = 잠금.
// 다중 ID = 미래 ① 공유 팀 비서 seam (배포 계획서 §6 / docs/security.ko.md).
const parseAllowedTelegramIds = (): Set<string> =>
  new Set(
    (process.env.TELEGRAM_ALLOWED_USER_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
  );

/**
 * 소유자 판정 — 순수 함수 하나. 빈 집합 = 잠금(아무도 통과 못 함).
 * ★인터넷에 노출된 **유일한** 인증 게이트인데 지키는 검사가 0이었다 (2026-10-09 적대 검토 G4 —
 *  «항상 true» 변이가 전체 스위트에서 생존). 판정을 여기 하나로 두고 회귀가 직접 부르고, 배선은
 *  `start()` 의 미들웨어 한 곳이 이것만 쓴다(회귀가 진짜 update 를 흘려 잰다).
 */
export const isAllowedSender = (
  fromId: number | string | undefined,
  allowed: ReadonlySet<string>,
): boolean => fromId !== undefined && allowed.has(String(fromId));

export default class TelegramChannel implements Channel {
  readonly name = "telegram" as const;
  /**
   * presence 상태 자기선언(D1(b) §12.2) — 토큰 있으면 "up"(폴링), 없으면 "disabled"
   * (self-disable). 생성자에서 스냅샷(env 는 런타임 불변). 로더가 wrapper 로 forward.
   * ★폴링이 죽으면(409·401 등) "disabled" 로 내린다 (2026-10-09) — 생성자의 "up" 으로 고정돼 있으면
   *  메시지를 못 받는 채널이 계속 «살아 있다» 고 말한다.
   */
  status: "up" | "disabled";
  /**
   * 아웃바운드 능력(ADR 2026-07-16 §D1/§D3) — 코어 레지스트리에 등록.
   *  - deliver = sendOutgoing(현행 switch telegram 케이스와 동일 함수). null/빈 target 은
   *    현행 그대로 throw("telegram target required") — 비트 동일 가드 이관.
   *  - defaultOutboundTarget = owner allowlist 첫 id → 폴백 getMostRecentTelegramChatId().
   *    (파싱 특수분기를 코어에서 채널 안으로 이관 = §D2/§D3 Phase 3 정합. 명시 target 이
   *    있는 현행 호출자는 이 함수를 타지 않음 → 현행 발송 경로 비트 동일.)
   *
   * ★정직성(§12.2): 무토큰(disabled)이면 undefined 로 두어 로더가 registerChannelOutbound
   * 를 건너뛰게 한다(canDeliver/hasDefaultTarget=false 로 정확 — 현행 무토큰=미등록과 동일).
   */
  readonly outbound?: ChannelOutbound;
  private bot: Bot | null = null;
  // EventBus 구독 해제 핸들 — start() 에서 commands.changed 구독, stop() 에서 해제(누수 0).
  private unsubscribeCommandsChanged: (() => void) | null = null;

  constructor() {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    // 무조건 로드 + self-disable(§12.2) — 생성자 throw 금지. 토큰 없으면 disabled 로
    // 인스턴스화만 하고(로더가 channels[] 등록 → presence 균일 표시) bot·outbound 미구성.
    if (token === undefined || token.trim() === "") {
      this.status = "disabled";
      return;
    }
    this.status = "up";
    this.bot = new Bot(token);
    cachedBot = this.bot;
    this.outbound = {
      // ★보낸 message_id 를 돌려준다 (2026-08-10) — `deliverOutbound` 가 "이 메시지는
      //  어느 세션 것" 을 기록해, 나중에 그 메시지에 **답장하면 그 세션으로** 가게 한다.
      //  종전엔 이 값을 그냥 버렸다(반환 void).
      deliver: async (
        target: string | null,
        text: string,
        opts?: { labelSession?: string },
      ): Promise<{ messageIds: number[] }> => {
        if (target === null || target.trim() === "") {
          throw new Error("telegram target required (chatId)");
        }
        return { messageIds: await sendOutgoing(target, withSessionLabel(outboundSessionLabel(opts?.labelSession), text)) };
      },
      defaultOutboundTarget: (): string | null => {
        const owner = [...parseAllowedTelegramIds()][0];
        return owner ?? getMostRecentTelegramChatId();
      },
      // 선택지 1회 렌더 — 인바운드 ctx 없이 **좌표만으로**(대시보드에서 시작한 턴이
      // 이 대화에 물을 수 있게). 렌더 판단은 renderOptions 한 곳, 여기선 보내는 방법만 준다.
      // 사용자가 버튼을 누르면 기존 callback_query 핸들러가 그대로 받는다(경로 신설 0).
      presentOptionsTo: async (
        target: string | null,
        question: string,
        options: { label: string; value: string }[],
        opts?: { note?: string; replyToSession?: string; labelSession?: string; promptId?: string },
      ): ReturnType<NonNullable<ChannelOutbound["presentOptionsTo"]>> => {
        if (target === null || target.trim() === "") {
          return { ok: false as const, error: "telegram target required (chatId)" };
        }
        const api = this.bot?.api;
        if (api === undefined) {
          return { ok: false as const, error: "telegram bot not started" };
        }
        return renderOptions(
          (text, extra) => api.sendMessage(target, text, extra),
          question,
          options,
          { ...opts, chatId: target },
        );
      },
      // 파일 1개 — 인입 ctx 없이 **좌표만으로**(매니저 완료 보고 턴이 결과물을 붙일 수 있게, 2026-09-30).
      deliverAttachment: (target, filePath, opts) => deliverDocument(this.bot?.api, target, filePath, opts),
      // 활동 표시 1회 — 주기·상한·좌표별 refcount 는 코어(channel-activity.ts) 몫.
      // 인바운드 경로가 쓰는 `ctx.replyWithChatAction` 과 같은 API 지만, ctx 없이
      // chat 좌표만으로 부른다(대시보드에서 시작한 턴도 이 대화에 신호를 줄 수 있게).
      signalActivity: async (target: string | null): Promise<void> => {
        if (target === null || target.trim() === "") return;
        await this.bot?.api.sendChatAction(target, "typing");
      },
    };
  }

  async start(handler: MessageHandler): Promise<void> {
    const bot = this.bot;
    // self-disable(§12.2 / D2) — 무토큰이면 폴링 no-op return(grammy 미기동 → 409 hazard 0).
    if (bot === null) {
      console.warn(
        "telegram: TELEGRAM_BOT_TOKEN not set, channel disabled (폴링 미시작).",
      );
      return;
    }

    // 소유자 allowlist (자가호스트 보안 게이트 — 배포 계획서 Phase 0). 인터넷 노출은
    // 텔레그램 봇이 유일하므로 여기서 막는다. 빈 집합 = 잠금(아무도 통과 못 함).
    // ★소유자 목록은 **메시지마다 다시 읽는다** (2026-10-16). 설정 화면의 «내 ID 찾기» 로 고르면 데몬이 `.env` 와 process.env 를
    //  함께 바꾸므로, 재시작 없이 그 다음 메시지부터 통한다(토큰은 폴링 연결이라 재시작이 필요하지만 이 목록은 데이터다).
    const allowedIds = parseAllowedTelegramIds();
    if (allowedIds.size === 0) {
      console.warn(
        "telegram: ⚠️ TELEGRAM_ALLOWED_USER_IDS 미설정 — 봇 잠김(모든 메시지 무시). " +
          ".env 에 소유자 텔레그램 user id 추가(콤마로 여러 명).",
      );
    } else {
      console.log(`telegram: allowlist 활성 (${allowedIds.size} ID)`);
    }

    /**
     * 부팅 전에 보내진 오래된 메시지인가. `ctx.message.date` 는 텔레그램이 준 **초** 단위
     * 발신 시각이다. 창 밖이면 턴을 안 돌리되 개수를 세어 1회 통지한다.
     */
    const isStaleInbound = (dateSec: number | undefined): boolean => {
      if (typeof dateSec !== "number") return false;
      const sentMs = dateSec * 1000;
      if (sentMs >= BOOT_TS) return false; // 부팅 후 도착 = 정상.
      return BOOT_TS - sentMs > INBOUND_STALE_MS;
    };
    const noteStaleInbound = (ctx: Context): void => {
      staleInboundCount += 1;
      console.warn(
        `telegram: 오래된 메시지 ${staleInboundCount}건 미처리 ` +
          `(부팅 ${Math.round((BOOT_TS - (ctx.message?.date ?? 0) * 1000) / 60000)}분 전 발신, ` +
          `임계 ${Math.round(INBOUND_STALE_MS / 60000)}분)`,
      );
      if (staleInboundNotified) return;
      staleInboundNotified = true;
      void ctx
        .reply(
          translate("srv.telegram.staleInbound", { mins: Math.round(INBOUND_STALE_MS / 60000) }),
        )
        .catch(() => {});
    };

    // ★소유자 게이트는 **미들웨어 한 곳**이다 (2026-10-09). 종전엔 핸들러 셋(텍스트·첨부·버튼)이
    //  각자 `isAllowed` 를 불렀다 — 아래 시간 게이트가 텍스트에만 걸려 사진이 새던 것과 같은 모양이라,
    //  핸들러가 하나 늘면 그것만 열린다. 가장 먼저 둔다: 남의 메시지는 오래됐든 아니든 세지도 답하지도 않는다.
    bot.use(async (ctx, next) => {
      if (!isAllowedSender(ctx.from?.id, parseAllowedTelegramIds())) {
        console.warn(`telegram: 차단된 접근 무시 — user=${ctx.from?.id ?? "unknown"} (allowlist 외)`);
        recordBlockedSender(ctx.from); // 설정 화면 «내 ID 찾기» 의 후보 — 고르는 건 사용자다(자동 등록 없음)
        // 버튼이면 로딩은 풀어준다 — 안 그러면 차단된 쪽 화면에서 버튼이 영원히 돈다.
        if (ctx.callbackQuery !== undefined) await ctx.answerCallbackQuery().catch(() => {});
        return;
      }
      await next();
    });
    // ★시간 게이트도 **미들웨어 한 곳**에 둔다. 핸들러마다 달면 손으로 관리하는 목록이 되고,
    //  실제로 그렇게 됐다: 텍스트에만 걸어서 **사진·음성·문서·영상은 그대로 통과**했다
    //  (검토 실측 — 24시간 전 photo/voice 가 부팅 시 턴을 발사). `drop_pending_updates`
    //  를 false 로 바꾸면서 새로 열린 구멍이라, 그 수정이 스스로 만든 부작용이었다.
    //  여기 두면 지금·앞으로의 모든 메시지 핸들러가 자동으로 덮인다.
    //  콜백(버튼)은 대상이 아니다 — 오래된 메시지의 버튼을 **지금** 누른 것이라 정상 행위다.
    bot.use(async (ctx, next) => {
      if (ctx.message !== undefined && isStaleInbound(ctx.message.date)) {
        noteStaleInbound(ctx);
        return; // 턴을 발사하지 않는다.
      }
      await next();
    });

    // ── 연달아 온 메시지를 한 턴으로 (2026-11-03, `inbound-batch.ts`) ─────────────────
    // 핸들러 셋(텍스트·첨부·버튼)이 전부 이 묶음기를 거쳐 발사한다 — 순서는 대화별 줄 하나가 지킨다.
    // 발사는 비차단이다(폴러는 턴을 기다리지 않는다 — a05c368 11h outage 의 구조적 원인). thread별 순서는
    // serializedHandler(enqueueThreadTurn)가 보장한다. handler 에러는 흡수 — 폴러 루프(unhandled rejection)를 죽이지 않게.
    const batcher = createInboundBatcher((m) =>
      handler(m).catch((e) => {
        console.error(`telegram handler error — ${describeTelegramError(e)}`);
      }),
    );
    this.batcher = batcher;

    // ★폴링 상태 관측 (2026-11-17, `poll-health.ts`) — getUpdates 의 성공·실패·소요만 본다(내용·토큰·id 0).
    //  grammY 의 API 변환기(`api.config.use`) 자리다 — 일시적 폴링 오류는 라이브러리가 debug 로만 남기고 재시도해 데몬 로그에 안 보였다.
    //  ★우리가 멈추는 중의 실패(중단 신호)는 세지 않는다. 동작은 바꾸지 않는다(시한·재시도·재시작 그대로).
    const pollHealth = createPollHealth((line) => console.log(line));
    this.pollHealth = pollHealth;
    bot.api.config.use(async (prev, method, payload, signal) => {
      if (method !== "getUpdates") return prev(method, payload, signal);
      const timeoutSec = (payload as { timeout?: unknown } | undefined)?.timeout;
      const waitSec = typeof timeoutSec === "number" ? timeoutSec : undefined;
      const startedAt = pollHealth.begin(waitSec);
      try {
        const res = await prev(method, payload, signal);
        if (!this.stopping) {
          if (res.ok) pollHealth.ok(startedAt, waitSec);
          else pollHealth.fail(startedAt, `API ${res.error_code} ${String(res.description).slice(0, 120)}`);
        }
        return res;
      } catch (e) {
        if (!this.stopping) pollHealth.fail(startedAt, describeTelegramError(e));
        throw e;
      }
    });
    /**
     * 업데이트가 도착한 시각 — 같은 응답의 앞 업데이트(첨부 다운로드)를 기다린 시간은 도착 뒤로 센다.
     * ★기록이 없으면(이 인스턴스의 첫 성공 응답이 채널 종료 중에 왔을 때) **폴링 시작 시각** — 이 인스턴스의 어떤 응답보다
     *  이르다. 종전 `Date.now()`(처리 시각)는 도착보다 **늦을** 수 있었다(2026-11-24 — 선택지 `receivedAt` 가 «도착보다 늦지 않다» 를 지켜야 한다).
     */
    const pollStartedAt = Date.now();
    const arrivedAt = (): number => pollHealth.lastReceivedAt() ?? pollStartedAt;

    // 텔레그램 "입력 중…" 표시. 한 번 보내면 5 초 유지 → 4 초 간격 갱신. 턴이 끝나면 묶음기가 끈다(누수 0).
    const startTyping = (ctx: Context): (() => void) => {
      void ctx.replyWithChatAction("typing").catch(() => {});
      const heartbeat = setInterval(() => {
        void ctx.replyWithChatAction("typing").catch(() => {});
      }, 4000);
      return () => clearInterval(heartbeat);
    };

    bot.on("message:text", async (ctx) => {
      const text = ctx.message.text.trim();
      if (text.length === 0) return;
      // 답글(reply) 원문 회수 — telegram 이 주는 reply_to_message 의 텍스트/캡션을
      // 중립 필드 replyToText 로 실어 핸들러가 인용 주입(LLM-agnostic). 텍스트 없는
      // 답글(사진 등)은 미설정(skip). 길이(앞·끝 남기기)는 코어 `withReplyQuote` 한 곳이 정한다(2026-10-06 —
      // 종전엔 여기서 앞 1,500자만 남겨 긴 답의 끝이 잘렸다). 텔레그램 메시지는 원래 4,096자 상한이다.
      const repliedRaw = (
        ctx.message.reply_to_message?.text ??
        ctx.message.reply_to_message?.caption ??
        ""
      ).trim();
      const replyToText = repliedRaw.length === 0 ? undefined : repliedRaw;
      // 답글 대상(2026-10-19) — 원글 message_id 를 **대화 기록 행 id** 로 바꿔 싣는다(대화 기록을 쓸 때 묶어 둔 매핑).
      //  매핑이 없으면(옛 메시지·늦게 간 청크·원본을 못 정한 egress 사본) 싣지 않는다 — 인용만 간다. 시각으로 «가까운 메시지» 를 고르지 않는다.
      //  ★좌표는 아래 라우팅이 세션을 정한 **뒤**, 그 세션에서 실제로 읽히는 행일 때만 싣는다(replyTargetInThread).
      const repliedMsg = ctx.message.reply_to_message;
      const repliedChatId =
        replyToText !== undefined && repliedMsg !== undefined ? chatIdForChannelMessage("telegram", String(ctx.chat.id), repliedMsg.message_id) : undefined;
      // 채널/세션 분리(ADR 2026-07-15) — 텔레그램은 세션 셀렉터 없음 → 기본 세션(DEFAULT).
      // chatId 는 세션 정체성이 아니라 **배달 좌표**(channelAddress)로만 운반한다. resolveSessionId
      // 로 sessionId 를 구해 threadKey 에 세팅(직렬 큐/`/stop` 정합)하고, session 을 실어 route 가
      // canonical (http-bridge, DEFAULT) 로 세션-정체성을 정규화 + last_channel/target 캡처하게
      // 한다 → 텔레그램 대화가 대시보드 기본 세션과 한 대화로 합류. 즉시 답글(reply)은 여전히
      // ctx 클로저로 텔레그램 직접(세션 무관).
      const chatId = String(ctx.chat.id);
      // ★답장 → 발원 세션 라우팅 (2026-08-10). egress 로 **한 대화방에 여러 세션의 답이
      //  섞여** 오게 되면서, "어느 답에 대한 얘기인지" 를 가를 수단이 필요해졌다. 답장이
      //  그 자연스러운 UI 다 — 답장 대상 message_id 로 발원 세션을 찾아 그리로 보낸다.
      //  ★매핑이 없으면(오래된 메시지·기록 이전 발신·다른 경로) 조용히 현재 세션으로
      //   간다 = 기존 동작 그대로. 답장은 인용 목적으로도 쓰므로 못 찾았다고 알리지 않는다
      //   (위 replyToText 인용 주입은 그대로 — 이건 라우팅만 얹는다).
      // ★★판정·로그는 **`reply-routing.ts` 한 곳**이다 (2026-09-22). 첨부 핸들러도 같은
      //  함수를 부른다 — 종전엔 이 판단이 여기 인라인이라 첨부 경로가 통째로 빠져 있었고
      //  (라우팅 없음·로그 0줄), 회귀는 이 파일을 grep 하는 수밖에 없어 분기를 죽여도
      //  초록이었다. 이음매를 없애니 둘 다 풀린다.
      const repliedMsgId = ctx.message.reply_to_message?.message_id;
      const boundSession = resolveSessionId("telegram", chatId);
      const { repliedSession, sessionId, routedSession } = resolveReplyRouting(
        chatId,
        repliedMsgId,
        boundSession,
        "text",
      );
      const targetId = replyTargetInThread(sessionId, repliedChatId);
      const replyToRef =
        targetId !== undefined
          ? { id: targetId, role: repliedMsg?.from?.is_bot === true ? ("assistant" as const) : ("user" as const) }
          : undefined;
      // ★답장으로 세션이 갈렸으면 **답에 그 세션을 적는다** (2026-09-04 정태님 신고:
      //  "답글로 보냈을 때 응답에 세션 이름이 안 붙더라"). 합성은 `replyAndRecord` 안에
      //  있고 이름 규칙은 core 의 `outboundSessionLabel` 하나다 — 갈리지 않은 평소 대화는 글자 하나
      //  안 바뀐다(갈린 세션이 기본 세션이어도 붙는다, 2026-10-26). 여기선 **신호만** 넘긴다.
      const msg: IncomingMessage = {
        channel: "telegram",
        channelUserId: ctx.from === undefined ? "unknown" : String(ctx.from.id),
        threadKey: sessionId,
        channelAddress: chatId,
        session: {
          channelAddress: chatId,
          // 발원 세션을 찾았으면 **명시 지정** — route 가 그 세션으로 정규화한다.
          ...(repliedSession !== null
            ? { explicitSessionId: repliedSession }
            : {}),
        },
        text,
        ...(replyToText !== undefined ? { replyToText } : {}),
        ...(replyToRef !== undefined ? { replyToRef } : {}),
        // 이 메시지의 텔레그램 id — 대화 기록 행에 묶여, 나중에 이 메시지에 단 답글이 원문을 짚는다.
        channelMessageRef: { address: chatId, messageIds: [ctx.message.message_id] },
        receivedAt: ctx.message.date * 1000,
        reply: async (out: string, opts?: ReplyOptions): Promise<ChannelMessageRef> => {
          return replyAndRecord(
            (chunk, extra) => ctx.reply(chunk, extra),
            sessionId,
            chatId,
            out,
            {
              // ★갈렸을 때만 넘긴다 — 매핑이 있다는 사실이 아니라 «세션이 갈렸다» 가
              //  라벨의 이유다.
              repliedSession: routedSession,
              ...(opts?.replyToTrigger === true
                ? { replyToMessageId: ctx.message.message_id }
                : {}),
            },
          );
        },
        // 아웃바운드 첨부 — send_file 도구가 호출. 토큰은 grammY 내부라 노출 0.
        // 멱등은 호출자(도구)가 보장; 채널은 1회 전송만. 실패(파일 없음/접근불가 등)는
        // catch 로 {ok:false,error} 반환.
        sendAttachment: (filePath, opts) =>
          sendDocumentTo(ctx.api, ctx.chat.id, filePath, { ...opts, recordSession: sessionId, labelSession: routedSession }),
        // 축1 선택지 제시 — inline keyboard 로 1회 렌더 후 즉시 반환(비차단). 사용자 선택은
        // callback_query 핸들러가 *다음 인바운드*로 흘려보낸다(같은 chat=같은 thread·인격).
        presentOptions: buildPresentOptions(ctx, routedSession, routedSession, sessionId),
      };
      const part = { msg: Promise.resolve(msg), replyTo: repliedMsgId, stopTyping: startTyping(ctx), arrivedAt: arrivedAt() };
      // 명령(슬래시)은 기다리지 않는다(`/stop` 이 2.5초 늦으면 안 된다) — 쌓인 묶음을 먼저 보내 순서는 지킨다.
      if (text.startsWith("/")) batcher.now(chatId, part);
      else batcher.add(chatId, `${chatId}\u0000${sessionId}`, part);
    });

    // 첨부 핸들러 (사진/문서/음성/오디오/영상). message:text 와 병렬·독립.
    // text update 는 위 핸들러가, 첨부 update 는 이 핸들러가 처리 (filter query 가 분리).
    // 첨부는 다운로드 → <home>/data/attachments/ 저장 → Attachment[] → handler 전달.
    // caption 은 IncomingMessage.text 의 진실 소스 (Attachment.caption 은 V1 미사용).
    bot.on(
      ["message:photo", "message:document", "message:voice", "message:audio", "message:video"],
      async (ctx) => {
        // 폴링 중인 봇의 토큰으로 받는다 — 설정 화면에서 토큰을 바꾸면 process.env 는 즉시 새 값인데 폴링은 재시작 전까지 옛 봇이라,
        //  env 를 읽으면 옛 봇이 받은 파일을 새 토큰으로 내려받다 실패했다(적대 검토 P3).
        const token = bot.token;
        const receivedAtSeconds = ctx.message.date;
        const triggerId = ctx.message.message_id;

        // ★첨부 경로도 답장 **라우팅**을 한다 (2026-09-22). 종전 주석은 *"그건 별건이다"*
        //  라고 적어놨는데, 사진+캡션으로 답글을 달면 **증상은 나는데 로그는 0줄**이라
        //  신고를 확인할 방법이 없었다 — «미스 없음» 으로 읽힌다. 텍스트 핸들러와 **같은
        //  함수**(`resolveReplyRouting`)를 부른다.
        const buildReply =
          (sessionId: string, chatId: string, routedSession: string | null) =>
          async (out: string, opts?: ReplyOptions): Promise<ChannelMessageRef> => {
            return replyAndRecord(
              (chunk, extra) => ctx.reply(chunk, extra),
              sessionId,
              chatId,
              out,
              {
                // 갈렸을 때만 라벨 — 텍스트 핸들러와 동형(parity).
                repliedSession: routedSession,
                ...(opts?.replyToTrigger === true ? { replyToMessageId: triggerId } : {}),
              },
            );
          };

        // 채널/세션 분리(ADR 2026-07-15) — message:text 핸들러와 동형(parity). chatId=배달
        // 좌표, sessionId=기본 세션. threadKey=sessionId + session 으로 route 정규화.
        // ★다운로드 **전에** 정한다 — 묶음 자리(대화+세션)를 도착 순간 잡아야, 다운로드가 창보다 길어도 앞 글과 한 턴이 된다.
        const chatId = String(ctx.chat.id);
        const boundSession = resolveSessionId("telegram", chatId);
        const { repliedSession, sessionId, routedSession } = resolveReplyRouting(
          chatId,
          ctx.message.reply_to_message?.message_id,
          boundSession,
          "attachment",
        );
        const message = ctx.message;

        // 다운로드(acquireAttachment)는 첨부 데이터가 handler 입력에 필요해 발사 전 완료돼야 한다. 다운로드 I/O 실패는
        // acquireAttachment 가 note 로 흡수하고, 그 밖의 throw 는 여기서 null(보낼 것 없음)로 — 폴러를 죽이지 않는다.
        const built = (async (): Promise<IncomingMessage | null> => {
          try {
            const caption = message.caption?.trim() ?? "";
            const acquired = await acquireAttachment(ctx, token, "telegram", receivedAtSeconds);

            // text 조립: caption(있으면) + 다운로드 실패/초과 안내 노트(있으면).
            const parts: string[] = [];
            if (caption.length > 0) parts.push(caption);
            if (acquired.note !== undefined) parts.push(acquired.note);
            const text = parts.join("\n\n");

            const attachments =
              acquired.attachment !== undefined ? [acquired.attachment] : undefined;

            // text·attachments 둘 다 비면 drop (message:text 의 빈 텍스트 가드 정합 확장). «입력 중» 은 묶음기가 끈다.
            if (text.length === 0 && attachments === undefined) return null;

            return {
              channel: "telegram",
              channelUserId: ctx.from === undefined ? "unknown" : String(ctx.from.id),
              threadKey: sessionId,
              channelAddress: chatId,
              session: {
                channelAddress: chatId,
                // 발원 세션을 찾았으면 **명시 지정** — route 가 그 세션으로 정규화한다.
                ...(repliedSession !== null ? { explicitSessionId: repliedSession } : {}),
              },
              text,
              attachments,
              channelMessageRef: { address: chatId, messageIds: [message.message_id] },
              receivedAt: receivedAtSeconds * 1000,
              reply: buildReply(sessionId, chatId, routedSession),
              // 아웃바운드 첨부 — message:text 핸들러와 동일 (parity). 토큰 노출 0.
              sendAttachment: (filePath, opts) =>
                sendDocumentTo(ctx.api, ctx.chat.id, filePath, { ...opts, recordSession: sessionId, labelSession: routedSession }),
              // 축1 선택지 제시 — message:text 핸들러와 동일(parity). inline keyboard 1회 렌더.
              presentOptions: buildPresentOptions(ctx, routedSession, routedSession, sessionId),
            };
          } catch (e) {
            console.error(`telegram attachment acquire error — ${describeTelegramError(e)}`);
            return null;
          }
        })();
        // typing — 다운로드+영역 A 처리 동안 살아있음 신호. 도착 순간 묶음에 선다(내용은 다운로드 뒤 채워진다).
        batcher.add(chatId, `${chatId}\u0000${sessionId}`, {
          msg: built,
          replyTo: message.reply_to_message?.message_id,
          stopTyping: startTyping(ctx),
          arrivedAt: arrivedAt(),
        });
        // 다운로드가 끝날 때까지 폴러를 붙잡는다 — 종전과 같은 배압(턴은 기다리지 않는다).
        await built;
      },
    );

    // 축1 선택지 클릭 핸들러 — 사용자가 inline keyboard 보기를 누르면 도착. answerCallbackQuery
    // 로 버튼 로딩을 해제하고, callback_data(id)→value 를 복원해 *일반 인바운드 메시지처럼*
    // router 로 흘려보낸다(같은 chat=같은 thread·인격 — 새 세션/분기 0). 이는 message:text
    // 핸들러가 텍스트를 router 로 보내는 경로와 동형(비차단 발사 + heartbeat 재배선).
    bot.on("callback_query:data", async (ctx) => {
      // ★받은 시각 = 이 업데이트를 실은 **폴링 응답의 수신 시각**(첫 `await` 앞에서 잡는다, 2026-11-24). 선택지엔 서버 발신 시각이 없고,
      //  처리기 시작은 같은 응답의 앞 업데이트(첨부 다운로드) 뒤일 수 있으며, 아래 응답 대기 뒤의 `Date.now()` 는 더 늦다.
      //  `receivedAt` 와 묶음 부품 `arrivedAt` 둘 다에 쓴다 — 늦은 전달 진단에서 발신=도착, 대기는 도착→전달로 분류된다.
      const at = arrivedAt();
      // 소유자 게이트는 위 미들웨어 한 곳이다(차단된 버튼의 로딩 해제도 거기서).
      const id = ctx.callbackQuery.data;
      const entry = promptOptionMap.get(id);
      const value = entry?.value;
      // 로딩 해제(선택값 미복원이어도 먼저). 만료/재시작으로 맵에 없으면 안내 후 종료.
      await ctx.answerCallbackQuery().catch(() => {});
      if (value === undefined) {
        await ctx
          .reply(translate("srv.telegram.optionsExpired"))
          .catch(() => {});
        return;
      }
      // ★한 질문의 답은 한 번만 (2026-10-26) — 같은 질문이 대시보드에도 살아 있다. 이미 다른 곳(또는 이 질문의 다른 보기)에서
      //  답했거나 대장에서 빠졌으면 처리하지 않고 한 줄로 알린다. 질문 id 가 없는 보기(슬래시 선택지)는 종전 그대로.
      //  ★거절된 클릭은 보기 id 를 **남긴다**(2026-10-28) — 대시보드 답이 시작 전에 취소되면 질문이 다시 열리고, 같은 버튼이 그때 동작해야 한다.
      if (entry?.promptId !== undefined) {
        const claim = claimPromptAnswer(entry.promptId);
        if (claim !== "ok") {
          await ctx
            .reply(translate(claim === "answered" ? "srv.options.alreadyAnswered" : "srv.options.expired"))
            .catch(() => {});
          return;
        }
      }
      // 1회용 — 처리하기로 한 클릭만 제거(중복 클릭 = 중복 메시지 방지 + 맵 위생).
      promptOptionMap.delete(id);
      const chat = ctx.chat;
      if (chat === undefined) return; // 채팅 컨텍스트 없는 콜백(이론상) — 안전 종료.
      // 선택값을 사용자 발화로 에코(텍스트 흐름과 시각 정합). 부수 UX라 실패해도 무시.
      await ctx.reply(value).catch(() => {});
      // 채널/세션 분리(ADR 2026-07-15) — message:text 동형(parity). chatId=배달 좌표.
      //
      // ★답은 **물어본 세션**으로 돌아간다 (2026-08-12). 대시보드 세션이 egress 로 물었으면
      //  그 세션 id 를 보기와 함께 들고 있다가 여기서 실어준다 — 안 그러면 질문은 도착하는데
      //  답이 이 대화의 기본 세션으로 새서, 일하던 쪽은 영영 답을 못 받는다(실측).
      //  ★그 클릭 한 번만이다 — 채널↔세션 **바인딩은 안 건드린다**(explicitSessionId 는
      //  resolveSessionId 를 우회할 뿐 아무것도 저장하지 않는다). 다음 일반 메시지는 원래대로.
      //  없으면(인바운드 텔레그램 턴이 물은 경우) 종전 그대로 — 그땐 두 값이 같다.
      const chatId = String(chat.id);
      const callbackSession = entry?.session ?? (entry?.promptId !== undefined ? promptReplySession(entry.promptId) : undefined);
      const sessionId = resolveSessionId("telegram", chatId, callbackSession);
      // 다른 세션의 선택지를 눌러 그 세션으로 이어졌나 — 답글 라우팅과 같은 판정(바인딩과 갈렸을 때만 라벨, 2026-10-26 확정 기준).
      const routedSession = routedReplySession(callbackSession, resolveSessionId("telegram", chatId));
      const msg: IncomingMessage = {
        channel: "telegram",
        channelUserId: ctx.from === undefined ? "unknown" : String(ctx.from.id),
        threadKey: sessionId,
        channelAddress: chatId,
        session: {
          channelAddress: chatId,
          // 보기 맵·발급 대장에서 꺼낸 답 좌표 — 선택기 채널이라는 뜻이 아니다(`/sessions` 선택지가 이 방 바인딩을 다룬다, 2026-10-28 B3).
          ...(callbackSession !== undefined ? { explicitSessionId: callbackSession, fromPromptAnswer: true as const } : {}),
        },
        text: value,
        ...(entry?.promptId !== undefined ? { promptAnswerId: entry.promptId, promptAnswerBy: "option" as const } : {}),
        receivedAt: at,
        // 답글 송신 — 공통 흐름(이 경로는 답글 대상 미부착).
        reply: async (out: string, _opts?: ReplyOptions): Promise<ChannelMessageRef> =>
          replyAndRecord((chunk, extra) => ctx.reply(chunk, extra), sessionId, chatId, out, { repliedSession: routedSession }),
        // 아웃바운드 첨부·후속 선택지 — 같은 chat 컨텍스트라 message:text 와 동일하게 지원(라벨도 같은 판정).
        sendAttachment: (filePath, opts) =>
          sendDocumentTo(ctx.api, chat.id, filePath, { ...opts, recordSession: sessionId, labelSession: routedSession }),
        presentOptions: buildPresentOptions(ctx, callbackSession ?? null, routedSession, sessionId),
      };
      // 버튼 답은 기다리지 않는다 — 쌓인 묶음을 먼저 보내 순서는 지킨다. typing 은 후속 턴 동안 살아있음 신호.
      batcher.now(chatId, { msg: Promise.resolve(msg), replyTo: undefined, stopTyping: startTyping(ctx), arrivedAt: at });
    });

    bot.catch((err) => {
      console.error(`telegram polling error — ${describeTelegramError(err.error)}`);
    });

    // bot.start() 는 polling 동안 resolve 되지 않으므로 await 하지 않는다.
    // grammy 는 init 후 첫 getUpdates 가 시작되면 polling on. 안정 시점은
    // 별도 콜백 없이 init 완료로 본다.
    // ★부팅 hang 수정(2026-07-19) — bot.init()(getMe)·refreshMenu()(setMyCommands)는 텔레그램 API
    // 네트워크 호출이다. API 가 실패/지연하면 이 await 가 무한 대기해 *데몬 부팅 전체*(채널 presence
    // 등록·recoverInterruptedJobs·"daemon: ready" 등 이후 코드)가 멈췄다(실측: 로그가 여기서 정지,
    // /channels 빈 배열, ready 미도달). polling 루프(bot.start, 아래)만 가드돼 있고 init 은 무가드였다.
    // → 타임아웃 가드 + 비치명으로 부팅을 막지 않는다. polling 이 네트워크 회복 시 재시도하고, 채널은
    // 로드 상태(presence 균일)를 유지한다.
    const initTimeout = (p: Promise<unknown>, ms: number, label: string): Promise<unknown> =>
      Promise.race([
        p,
        new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} ${ms}ms 타임아웃`)), ms)),
      ]);
    try {
      await initTimeout(bot.init(), 8000, "telegram bot.init");
    } catch (e) {
      console.error(
        "telegram: bot.init 실패/타임아웃 — 부팅 계속(polling 이 회복 시 재시도)",
        e instanceof Error ? e.message : e,
      );
    }
    // 봇 명령 메뉴(setMyCommands) — 부수 UX. 부팅 블로킹 금지 → fire-and-forget(실패 무해).
    void this.refreshMenu().catch(() => {});

    // 런타임 명령 변경 즉시 반영 — region 도구(register_command/delete_command)가 성공 시
    // EventBus 에 commands.changed 를 publish. telegram 채널은 이를 구독해 setMyCommands 재설정
    // (재시작 불필요). 핸들러는 동기여야 하므로 async refreshMenu 는 void 로 fire-and-forget.
    this.unsubscribeCommandsChanged = getEventBus().subscribe((ev) => {
      if (ev.type === "commands.changed") void this.refreshMenu();
    });

    // polling 루프 에러는 데몬 전체를 죽이면 안 된다 (unhandled rejection 방지).
    // 특히 409 Conflict = 같은 봇을 다른 인스턴스가 폴링 중 — 명확히 경고하되
    // 데몬은 계속 가동(http-bridge·기타 채널 유지). grammy 는 일시적 네트워크
    // 에러는 내부 재시도하고, 여기 도달하는 건 폴링이 멈춘 치명적 에러다.
    // ★false — 재시작 창(1~5초)의 메시지를 살린다. 오래된 것은 아래 handler 의
    //  시간 게이트가 거르되 **조용히 버리지 않고 알린다**.
    bot.start({ drop_pending_updates: false }).catch((err: unknown) => {
      // 우리가 멈춘 것이면 사망이 아니다 — 부팅 재시도 중 정상 stop() 이 `Aborted delay` 로 여기 온다(재검토).
      if (this.stopping) return;
      const e = err as { error_code?: number; description?: string } & Error;
      if (e?.error_code === 409) {
        console.error(
          "telegram: 409 Conflict — 같은 봇 토큰을 다른 tiguclaw 인스턴스가 " +
            "폴링 중입니다. 이 인스턴스의 텔레그램 폴링을 중단합니다(데몬은 계속 " +
            "가동). 중복 인스턴스를 끄거나, 인스턴스마다 다른 봇 토큰을 쓰세요.",
        );
      } else {
        console.error(
          "telegram: polling 종료 —",
          e?.description ?? e?.message ?? String(err),
        );
      }
      // ★로그만으론 아무도 모른다 (2026-10-09 적대 검토 P3) — status 가 "up" 으로 남고 이벤트도 없어,
      //  메시지를 하나도 못 받는 채널이 화면·점검 어디에도 안 드러났다. 상태를 내리고 plugin.error 를 낸다.
      //  ★다시 띄우지는 않는다 — 409 는 다른 인스턴스가 이 토큰을 쓰고 있다는 뜻이고, 401 은 토큰이 틀렸다는
      //   뜻이다. 둘 다 재시도로 풀리지 않고, 409 에서 재시도하면 상대 인스턴스와 서로를 끊는다.
      this.status = "disabled";
      try {
        getEventBus().publish({
          type: "plugin.error",
          ts: Date.now(),
          payload: {
            pluginName: "telegram-channel",
            phase: "runtime",
            error: `telegram polling stopped — no messages will be received until restart: ${describeTelegramError(err)}`,
            userFacing: true, // 폴링이 죽었다 — 재시작 전까지 메시지를 못 받는다(자기 점검이 알린다)
          },
        });
      } catch {
        /* 버스 실패 — 위 로그가 남았다 */
      }
    });
  }

  /**
   * 봇 명령 메뉴 재설정 — 빌트인 네이티브 명령 + 발견된 커스텀 명령(`<home>/commands/*.md`)
   * 병합 후 setMyCommands(*전체 교체*).
   *
   * 텔레그램 명령명 규칙(`^[a-z0-9_]{1,32}$`)을 어기면 호출 전체가 실패하므로 유효 이름만
   * 합친다 — 한글·하이픈 이름 커스텀 명령은 *동작은 하나* 메뉴엔 못 뜬다(텔레그램 제약).
   *
   * 부팅 시 1회 + commands.changed 이벤트마다 호출. bot 미시작/stop 후엔 no-op(가드). 메뉴는
   * 부수 UX 라 실패해도 catch 만(polling/핵심 흐름 무영향).
   */
  private async refreshMenu(): Promise<void> {
    const bot = this.bot;
    if (bot === null) return; // stop 후 잔여 이벤트 등 — 안전 no-op.
    // 명령 목록의 단일 canonical 소스 — 빌트인 + 발견 커스텀 병합(채널중립).
    // 여기서는 텔레그램 특수 변환만 잔류: (a) 이름 규칙 필터, (b) 이름 dedup(빌트인 우선),
    // (c) `{command, description}` 리네임, (d) 100개 slice.
    const all = await getAllCommands();
    const validTgName = /^[a-z0-9_]{1,32}$/;
    const seen = new Set<string>();
    const menuCommands: { command: string; description: string }[] = [];
    for (const c of all) {
      if (!validTgName.test(c.name) || seen.has(c.name)) continue;
      seen.add(c.name);
      menuCommands.push({
        command: c.name,
        description: (c.description || c.name).slice(0, 256),
      });
      if (menuCommands.length >= 100) break; // 텔레그램 최대 100개.
    }
    await bot.api.setMyCommands(menuCommands).catch((e) => {
      console.error(`telegram setMyCommands failed — ${describeTelegramError(e)}`);
    });
  }

  /** stop() 이 시작됐나 — 폴링 종료를 «사망» 으로 보고하지 않게 한다. */
  private stopping = false;
  /** 폴링 상태 관측 — start() 에서 만든다(`poll-health.ts`). */
  private pollHealth: PollHealth | null = null;
  /** 연달아 온 메시지 묶음기 — start() 에서 만든다(handler 가 필요). */
  private batcher: ReturnType<typeof createInboundBatcher> | null = null;

  /** 설정 화면 «내 ID 찾기»(`settings[].suggest`) — 폴링 중 소유자 게이트가 막은 보낸 사람(폴링 전이면 «먼저 재시작», getUpdates 는 안 부른다). */
  getDataRoutes() {
    return ownerCandidateRoutes(() => this.bot !== null && this.status === "up");
  }

  async stop(): Promise<void> {
    // 정상 대기를 넘겨 매달린 요청이 있으면 한 줄 — 종료가 폴링 쪽에서 막혔는지 가를 수 있게(평소 종료엔 안 쓴다).
    const stalled = this.pollHealth?.stalled() ?? null;
    if (stalled !== null) console.log(`telegram: 종료 시 ${stalled}`);
    this.stopping = true;
    // 구독 해제 먼저 — bot 정지 후 잔여 이벤트로 refreshMenu 호출 방지(누수 0).
    if (this.unsubscribeCommandsChanged !== null) {
      this.unsubscribeCommandsChanged();
      this.unsubscribeCommandsChanged = null;
    }
    // ★쌓인 묶음을 버리지 않는다 — 핸들러에 넘긴다(종료 중이면 코어가 «다시 보내 달라» 고 답한다). 발송 경로가 있을 때(bot.stop 전) 한다.
    if (this.batcher !== null) {
      await this.batcher.flushAll(1000);
      this.batcher = null;
    }
    if (this.bot !== null) {
      await this.bot.stop();
      if (cachedBot === this.bot) cachedBot = null;
      this.bot = null;
    }
  }
}

/**
 * scheduler 등 region dispatcher 가 직접 호출하는 outgoing API.
 * Channel 인터페이스 무수정 — 1 named export 만 추가.
 *
 * TelegramChannel 미부팅 (TELEGRAM_BOT_TOKEN 미설정) 시 throw — 호출자는 dispatch
 * 실패로 schedule.last_error 적재 (scheduler runner 책임).
 */
export const sendOutgoing = async (
  chatId: string | number,
  text: string,
): Promise<number[]> => {
  const bot = cachedBot;
  if (bot === null) {
    throw new Error("telegram channel not initialized");
  }
  return await sendFormatted(
    (chunk, extra) => bot.api.sendMessage(chatId, chunk, extra),
    text,
    // fire-and-forget 알림 = 긴 재시도 예산(위 OUTBOUND_RETRY_DELAYS_MS 주석) — 유실 > 지연.
    { throwOnFail: true, retryDelays: OUTBOUND_RETRY_DELAYS_MS },
  );
};
