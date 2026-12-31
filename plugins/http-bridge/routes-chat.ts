/**
 * **대화 라우트** — 보내기·이력·검색.
 *
 * ★`/messages` 가 브리지에서 제일 무거운 라우트다(231줄) — 첨부를 받고, 좌표를 정규화하고,
 *  낙관 버블을 발행하고, 비서에게 넘긴다. **인입의 유일한 문**이라 여기서 새면 대화가 샌다.
 */
import { AttachmentError } from "./attachments.js";
import { publishPromptOptions } from "../../src/core/prompt-options-publish.js";
import { HANDLER_TIMEOUT_MS } from "./route-ctx.js";
import type { Attachment, IncomingMessage } from "../../src/channels/types.js";
import { getAssistantName } from "../../src/core/identity.js";
import { writeJson } from "../../src/core/net/write-json.js";
import { resolveSessionId } from "../../src/core/threadkey.js";
import { isCancelledTurnResult, isSteeredTurnResult } from "../../src/core/worker-jobs.js";
import { chatIdAtExactTs, getRecentChatLog, replyTargetInThread } from "../../src/store/chat-log.js";
import type { ReplyRef } from "../../src/channels/types.js";

/**
 * 대시보드 답글 대상 → 대화 기록 행 id (2026-10-19). `{id}` 는 그대로(이력 말풍선의 `data-id`), `{ts, role}` 은 **정확히 같은 시각·발화자
 *  한 건**일 때만 id 로 바꾼다(실시간 말풍선 — 대화 기록 시각과 같은 이벤트 시각). 그 밖은 undefined — 인용만 간다(가까운 다른 말을 고르지 않는다).
 *  id 가 그 대화 범위인지는 읽을 때(`chatMessageById`) 다시 본다.
 */
export const resolveReplyToRef = (replyToText: string, raw: unknown, threadKey: string): ReplyRef | undefined => {
  if (replyToText === "" || raw === null || typeof raw !== "object") return undefined;
  const r = raw as { id?: unknown; ts?: unknown; role?: unknown };
  const role = r.role === "user" ? ("user" as const) : r.role === "assistant" ? ("assistant" as const) : undefined;
  const withRole = (id: number): ReplyRef => ({ id, ...(role !== undefined ? { role } : {}) });
  // ★그 대화에서 실제로 읽히는 행일 때만 — 남의 대화 번호를 인용 머리에 찍지 않는다 · 조회 실패가 전송을 막지 않는다(인용만, 적대 검토 10-19).
  if (typeof r.id === "number" && Number.isInteger(r.id) && r.id > 0) {
    const id = replyTargetInThread(threadKey, r.id);
    return id === undefined ? undefined : withRole(id);
  }
  if (typeof r.ts === "number" && Number.isFinite(r.ts)) {
    let id: number | undefined;
    try { id = chatIdAtExactTs(threadKey, r.ts, role); } catch (e) {
      console.warn(`[http-bridge] 답글 대상 시각 조회 실패 — 인용만 갑니다: ${e instanceof Error ? e.message : String(e)}`);
    }
    return id === undefined ? undefined : withRole(id);
  }
  return undefined;
};
import { ingestAttachments, publishOutboundAttachment } from "./attachments.js";
import { historyActivities } from "./history-activities.js";
import { BODY_LIMIT_ATTACHMENTS, readJsonBody, bodyInputErrorStatus, INTERNAL_ERROR_TEXT, writeInternalError } from "./http-body.js";
import { createMessageOrder } from "./message-order.js";
import { STAGING_TTL_MS, SWEEP_INTERVAL_MS, uploadsShapeVerdict } from "./upload-verdicts.js";
import { writeUploadRejection } from "./uploads.js";
import type { RouteCtx } from "./route-ctx.js";
import { translate } from "../../src/core/i18n.js";
import { claimPromptAnswer, promptReplySession, reopenPromptAnswer } from "../../src/core/prompt-answer-claims.js";

/**
 * 건너뛴 기록의 수명 — 그 앞 메시지의 업로드가 아직 살아 있어 실제로 접수될 수 있는 동안. 업로드는 마지막 쓰기부터 TTL 이 지나면
 *  확정(`claim`)이 거절한다(`stagingExpired` — 정리가 늦어도 같다). 앞 메시지의 마지막 쓰기 ≤ 건너뛴 시각이므로 TTL 이면 충분하고,
 *  정리 주기 두 번은 시계 여유다.
 */
export const MESSAGE_ORDER_SKIP_KEEP_MS = STAGING_TTL_MS + 2 * SWEEP_INTERVAL_MS;
/** `orderAfter` 목록 상한 — 넘으면 400(조용히 잘라 앞 메시지를 버리지 않는다). */
export const MESSAGE_ORDER_AFTER_MAX = 100;
/** 브리지 프로세스의 접수 순서 기록 — 도착을 기다리는 상한 10초(회선 순서 뒤바뀜) · 끝난 기록 6시간·2,000건 · 건너뛴 기록은 위 수명. */
const messageOrder = createMessageOrder({ arrivalWaitMs: 10_000, keepMs: 6 * 60 * 60 * 1000, max: 2000, skipKeepMs: MESSAGE_ORDER_SKIP_KEEP_MS });

import { getUpdateBoot } from '../../src/core/self-update.js';
function seenNext(value: unknown) {
  if (value === undefined) return {};
  const seen = value as { bootId?: string; starts?: number } | null;
  return { seenNextStarts: seen?.bootId === getUpdateBoot().bootId && Number.isSafeInteger(seen?.starts) ? seen?.starts! : 0 };
}

export function messageSeat(ctx: RouteCtx, body: Record<string, unknown>) {
  // 채널/세션 분리(ADR 2026-07-15 §D1/§D2) — 대시보드는 활성 탭 세션 id 를 body.threadKey
  // 로 명시 전달(explicitSessionId → resolveSessionId passthrough). 비-대시보드 http
  // default(threadKey 미부여)는 기본 세션(DEFAULT_SESSION_ID)으로 수렴. channelAddress =
  // http 배달 좌표(= sessionId, 대시보드가 SSE 를 그 탭으로 라우팅). msg.threadKey=sessionId
  // 로 세팅(직렬 큐/`/cancel-queued`/`/stop` 정합) + session 으로 route 가 canonical
  // (http-bridge, sessionId) 로 정규화. 세션 id 는 채널 무관 — telegram/cli 기본 세션과 공유.
  const explicitSessionId =
    (typeof body.promptId === "string" ? promptReplySession(body.promptId) : undefined) ??
    (typeof body.threadKey === "string" && body.threadKey.trim() !== ""
      ? body.threadKey.trim()
      : undefined);
  const threadKey = resolveSessionId(ctx.channelName, explicitSessionId, explicitSessionId);
  const channelUserId =
    typeof body.userId === "string" && body.userId.trim() !== ""
      ? body.userId
      : "http-bridge";


  // 축1(2026-06-25) — 선택지 제시. http-bridge 는 SSE 채널이므로 inline keyboard
  // (telegram) 대신 EventBus 에 `prompt.options` 이벤트를 publish 한다. 대시보드가
  // SSE 로 받아 버튼 묶음을 채팅 흐름에 렌더하고, 클릭 시 그 value 를 POST /messages
  // {text:value} 로 흘려보낸다(= 사용자가 그 값을 입력한 것과 동치, route() 단일 인격
  // 재진입). 비차단: 이벤트 1회 publish 후 즉시 {ok:true}. bus 미연결(observer 미부착)
  // 환경에선 렌더 경로가 없으므로 {ok:false} → MCP 도구가 텍스트 제시로 graceful 폴백.
  const bus = ctx.bus;
  // ★LLM 턴이면 관측은 코어 래퍼가 낸다(`observedByCore`, 2026-10-26) — 여기서도 내면 같은 질문이 두 번 그려진다.
  //  표식이 없는 호출(슬래시 선택지)만 직접 그린다 — 그 선택지는 이 채널에만 묻는 것이다.
  const presentOptions: IncomingMessage["presentOptions"] = async (
    question,
    options,
    presentOpts,
  ) =>
    presentOpts?.observedByCore === true
      ? { ok: true as const }
      : publishPromptOptions(bus, {
          channel: ctx.channelName,
          threadKey,
          question,
          options,
          ...(presentOpts?.note !== undefined ? { note: presentOpts.note } : {}),
        });
  // egress fan-out(ADR 2026-07-16 §D4 Phase B2) — 컴포저 체크박스가 "이 답도 함께 보낼"
  // 추가 채널들(예 telegram)을 body.outboundChannels(string[]) 로 실어 온다. swap 아님 —
  // 인입 채널 응답은 항상 유지. 여기선 문자열 배열 검증만(라우팅·outbound-capable 여부는 코어
  // handler 가 레지스트리 조회로) → egressChannels 중립 필드로 전달. 미지정/빈 배열/비배열 =
  // undefined(현행 동작·회귀 0). 중복·빈문자 제거.
  const egressChannels = Array.isArray(body.outboundChannels)
    ? [
        ...new Set(
          body.outboundChannels
            .filter((c): c is string => typeof c === "string")
            .map((c) => c.trim())
            .filter((c) => c !== ""),
        ),
      ]
    : [];
  // 아웃바운드 첨부(send_file, #2 parity) — 텔레그램 sendDocument 와 동형의 추상 의도
  // 렌더. send_file 된 절대경로를 통제 디렉터리로 복사(servable rel 확보)한 뒤,
  // `channel.message.out` 이벤트에 additive `attachments:[{rel,name,mime,kind,caption?}]`
  // 를 실어 발행한다 → 대시보드가 SSE 로 받아 첨부 카드(미리보기+받기 버튼)로 렌더하고,
  // event-persist 가 chat_log(role:assistant)에 영속(인바운드 첨부 영속과 대칭 = 새로고침·
  // 재시작 후에도 유지). 멱등은 호출자(send_file 도구, per-turn sentPaths)가 보장 — 채널은
  // 복사+발행 1회만. bus 미연결(observer 미부착)이면 렌더 경로 없음 → {ok:false}.
  const channelName = ctx.channelName;
  const sendAttachment: IncomingMessage["sendAttachment"] = (filePath, opts) =>
    publishOutboundAttachment({
      bus,
      channel: channelName,
      threadKey,
      filePath,
      ...(opts?.caption !== undefined ? { caption: opts.caption } : {}),
    });
  return {
    channel: ctx.channelName,
    channelUserId,
    threadKey,
    // 배달 좌표(http) = sessionId. 세션 정규화 지시(session) — 대시보드는 explicitSessionId
    // 로 활성 탭 세션 passthrough, 비-대시보드는 미부여 → route 가 DEFAULT 로 수렴.
    channelAddress: threadKey,
    session: {
      ...(explicitSessionId !== undefined ? { explicitSessionId } : {}),
      channelAddress: threadKey,
    },
    ...(egressChannels.length > 0 ? { egressChannels } : {}),
    sendAttachment, presentOptions,
  };
}

export const handleMessages = async (ctx: RouteCtx): Promise<void> => {
  // ★받은 시각은 **처리기 첫 줄에서** 잡는다(2026-11-24) — 본문 읽기·첨부 저장을 기다린 뒤에 찍으면 도착보다 늦다.
  //  `receivedAt` 는 «도착보다 늦지 않다» 를 지켜야 한다(소비처: computer-use 의 «Esc 뒤에 받은 메시지» 판정).
  const receivedAt = Date.now();
  const { req, res } = ctx;
  if (ctx.channelHandler === null) {
    writeJson(res, 503, { error: "channel not started" });
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req, BODY_LIMIT_ATTACHMENTS); // 첨부(base64)가 오는 경로.
  } catch (e) {
    const status = bodyInputErrorStatus(e);
    const msg = status !== undefined && e instanceof Error ? e.message : INTERNAL_ERROR_TEXT;
    writeJson(res, status ?? 400, { error: `invalid body: ${msg}` });
    return;
  }
  const text =
    typeof body.text === "string" ? body.text.trim() : "";
  // 조각 업로드 id(대시보드 대용량 첨부, 설계 2026-12-11 §2-2) — 여기서는 **모양만**(부작용 0). 확정은 핸들러 직전.
  const uploadShape = uploadsShapeVerdict(body.uploads, body.attachments);
  if (!uploadShape.ok) {
    writeJson(res, 400, { error: `invalid uploads: ${uploadShape.code}`, code: uploadShape.code });
    return;
  }
  const uploadIds = uploadShape.ids;
  // 첨부(#2) — 붙여넣은 파일을 홈에 저장해 Attachment[] 구성. 캡 위반·저장 실패 = 400.
  let attachments: Attachment[] = [];
  try {
    attachments = await ingestAttachments(body.attachments, ctx.channelName);
  } catch (e) {
    writeJson(res, 400, {
      error:
        e instanceof AttachmentError
          ? e.message
          : translate("srv.attach.failed", { msg: INTERNAL_ERROR_TEXT }),
    });
    return;
  }
  // 파일만 보내는 경우(캡션 없는 첨부)도 허용 — text 또는 attachments 중 하나면 진행.
  if (text === "" && attachments.length === 0 && uploadIds.length === 0) {
    writeJson(res, 400, { error: translate("srv.chat.empty") });
    return;
  }
  // ★선택지 답이면 **핸들러·큐·끼워넣기 전에** 소비 판정 (2026-10-26) — 같은 질문이 텔레그램에도 살아 있다. 이미 답했거나 대장에서
  //  빠진 질문이면 처리하지 않는다. `code` 로 화면이 일반 거절과 가른다(진행 중인 첫 답의 작업 표시를 끄지 않게 — `sendRejectionAction`).
  //  질문 id 가 없는 글(직접 친 말·슬래시 선택지·이 변경 전 기록)은 종전 그대로.
  if (typeof body.promptId === "string" && body.promptId !== "") {
    const claim = claimPromptAnswer(body.promptId);
    if (claim !== "ok") {
      writeJson(res, 409, {
        error: translate(claim === "answered" ? "srv.options.alreadyAnswered" : "srv.options.expired"),
        code: "prompt-closed",
        reason: claim,
      });
      return;
    }
  }
  const seat = messageSeat(ctx, body);
  const { threadKey } = seat;
  const bus = ctx.bus;
  let replyText = "";
  // 답글 인용(대시보드 등) — body.replyToText 를 중립 필드로 실어 보낸다. 길이(앞·끝 남기기)는 코어
  //  `withReplyQuote` 한 곳이 정한다(2026-10-06 — 종전엔 채널마다 앞 1,500자만 남겨 긴 답의 끝이 잘렸다).
  //  여기 상한은 요청 본문 크기 방어일 뿐이다.
  const replyToText =
    typeof body.replyToText === "string" ? body.replyToText.trim().slice(0, 50_000) : "";
  // 답글 대상(2026-10-19) — 대화 기록 행 id. 이력 말풍선은 id 를 준다. 아직 id 를 못 받은 실시간 말풍선은 시각(대화 기록과 **같은**
  //  이벤트 시각)을 주고, 여기서 **정확히 같은 시각·발화자가 한 건일 때만** id 로 바꾼다(추측하지 않는다). 모양이 다르면 버린다(인용만).
  const replyToRef = resolveReplyToRef(replyToText, body.replyToRef, threadKey);
  // 답글 대상 말풍선의 화면 시각(2026-10-23) — 카드 위 «↩ 원문» 이동 좌표일 뿐(모델 무관). 판단은 `core/reply-preview.ts` 가 한다.
  const replyToAt = replyToText !== "" && typeof body.replyToAt === "number" && Number.isFinite(body.replyToAt) ? body.replyToAt : undefined;
  // 큐-취소 correlationId(ADR 2026-07-15) — 클라(대시보드)가 전송 순간 만든 상관 id.
  // 실제 사용자 인바운드(POST /messages)만 실린다 — 이 값을 큐 항목 식별 키로 전달해
  // 대기 중(미시작) 항목을 나중에 POST /cancel-queued 로 지목 취소 가능. 미부여 = 익명
  // 큐 항목(현행 동작). 어댑터는 이 값을 안 읽는다(순수 큐 상관, #2 LLM-agnostic).
  const correlationId =
    typeof body.correlationId === "string" ? body.correlationId.trim() : "";
  // ★같은 대화의 접수 순서(2026-12-13 — `message-order.ts`). 이 메시지의 도착을 알리고, 화면이 «이 메시지 다음» 이라고 실은
  //  앞 메시지(`orderAfter`)의 자리가 정해지거나 거절될 때까지 기다린다 — 앞 첨부 메시지가 첨부를 옮기는 사이 추월하지 않게.
  //  답변 완료는 기다리지 않는다(앞 턴이 진행 중이면 이 메시지는 그 턴에 끼워질 수 있다). `admitted` 는 코어가 이 메시지의 자리를
  //  정한 순간(`onPlaced` — 앞 턴 뒤 줄·명령이 연 턴·이 메시지가 연 턴의 끼워넣기 채널이 열림)과, 핸들러가 실제로 끝나거나 넘기지 못하고 빠지는 모든 길에서
  //  부른다(여러 번 불러도 한 번). ★핸들러에 넘긴 직후에 놓으면 이르다 — 새 턴이 준비하는 사이 닿은 뒤 메시지가 다음 턴으로 줄 섰다
  //  (2026-12-13 격리 실측: 첨부 이동 13초 → 화면 10초 시한으로 먼저 나온 B 가 A 핸들러 진입 5ms 뒤 닿아 «앞 턴 뒤에 대기»).
  const promptAnswerId = typeof body.promptId === "string" && body.promptId !== "" ? body.promptId : undefined;
  const settleOrder = correlationId !== "" ? messageOrder.arrive(threadKey, correlationId) : () => {};
  if (settleOrder === null) {
    // 이 메시지가 늦게 왔다 — 그 사이 «이 메시지 다음» 인 메시지가 기다리다 먼저 진행했다. 받으면 순서가 뒤집히므로 받지 않는다(4xx = 안 받음 → 화면이 되돌린다).
    if (promptAnswerId !== undefined) reopenPromptAnswer(promptAnswerId);
    writeJson(res, 409, { error: translate("srv.chat.orderExpired"), code: "order-expired" });
    return;
  }
  // 정리 + **그 상관 id 로 알림**(`channel.message.placed`) — 화면은 이 이벤트로만 그 id 를 뒤 메시지의 `orderAfter` 에서 뺀다. 같은 대화의 턴 시작
  //  신호로 추론하면 재연결이 다시 보낸 옛 턴 신호에 일찍 지우거나, 그 신호를 놓치면 끝나도 못 지웠다(GPT R8). 여러 번 불러도 한 번.
  let placedOnce = false;
  const admitted = (): void => {
    if (placedOnce) return;
    placedOnce = true;
    settleOrder();
    // 화면이 추적하는 앞 메시지는 첨부 메시지뿐이다 — 그것만 알린다(모든 메시지마다 내지 않는다).
    if (correlationId !== "" && uploadIds.length > 0) bus?.publish({ type: "channel.message.placed", ts: Date.now(), payload: { channel: ctx.channelName, threadKey, correlationId } });
  };
  // `orderAfter` = 앞 메시지 상관 id 하나 또는 목록(아직 접수를 모르는 앞 첨부 전부 — 뒤 첨부가 브리지에 못 닿아도 그 앞을 기다리게).
  const orderAfter = (Array.isArray(body.orderAfter) ? body.orderAfter : [body.orderAfter])
    .filter((c): c is string => typeof c === "string" && c.trim() !== "" && c.trim() !== correlationId)
    .map((c) => c.trim());
  if (orderAfter.length > MESSAGE_ORDER_AFTER_MAX) {
    admitted(); // 이 메시지는 핸들러에 가지 않는다 — 이것을 기다리는 뒤 메시지를 놓는다.
    if (promptAnswerId !== undefined) reopenPromptAnswer(promptAnswerId);
    writeJson(res, 400, { error: "invalid orderAfter: too many", code: "invalid-order-after" });
    return;
  }
  // 화면이 이 브리지 수명이 아닌 업로드라고 표시한 앞 메시지는 **도착을 기다리지 않는다**(도착 대기 0) — 재시작 뒤 화면이 남겨 둔 앞 id 로
  //  첫 메시지가 도착 시한을 통째로 기다리던 것(GPT R3 #2). ★표시만 믿지 않는다(GPT R4 #1): 이미 도착한 앞 메시지는 종전대로 접수·거절까지
  //  기다리고, 도착하지 않은 것을 건너뛸 때도 «건너뜀» 이 기록돼 늦게 오면 받지 않는다(`order-expired`) — 표시가 틀려도 추월은 없다.
  const boots = typeof body.orderAfterBoots === "object" && body.orderAfterBoots !== null ? (body.orderAfterBoots as Record<string, unknown>) : {};
  const liveBoot = ctx.uploads?.bootId;
  const otherBoot = (c: string): boolean => typeof boots[c] === "string" && liveBoot !== undefined && boots[c] !== liveBoot;
  // 화면이 «도착은 확인됐다»(504 running · 응답 유실 뒤 `consumed`)고 표시한 앞 메시지도 도착을 새로 기다리지 않는다 — 기록이 있으면 자리 확정까지
  //  기다리고(위와 같다), 없으면 이미 끝나 정리된 것이다(GPT R5 #2 — 확정 기록은 6시간·2,000건으로 정리된다).
  const arrived = new Set(Array.isArray(body.orderAfterArrived) ? body.orderAfterArrived.filter((c): c is string => typeof c === "string") : []);
  if (orderAfter.length > 0) await Promise.all(orderAfter.map((c) => messageOrder.after(threadKey, c, otherBoot(c) || arrived.has(c) ? 0 : undefined)));
  // ★업로드 확정 — **기존 판정을 전부 지난 뒤, 핸들러 직전**(설계 §2-2). 핸들러를 부르지 못하고 빠지는 길은
  //  업로드를 되돌리고(이동 실패 → 원위치) 소비한 선택지 답도 다시 연다 — 확정 실패가 «답할 권리» 를 먹지 않게.
  let committed: { consume: () => void } | undefined;
  if (uploadIds.length > 0) {
    const uploads = ctx.uploads ?? null;
    const claim = uploads === null ? ({ ok: false, status: 409, code: "upload-missing" } as const) : uploads.claim(uploadIds, threadKey);
    if (!claim.ok) {
      if (promptAnswerId !== undefined) reopenPromptAnswer(promptAnswerId);
      admitted();
      writeUploadRejection(res, claim);
      return;
    }
    const moved = await uploads!.move(claim.entries).catch((e: unknown) => {
      console.error(`http-bridge: upload commit failed (${e instanceof Error ? e.name : "unknown"})`);
      return { ok: false as const };
    });
    if (!moved.ok) {
      if (promptAnswerId !== undefined) reopenPromptAnswer(promptAnswerId);
      admitted();
      writeInternalError(res, "/messages upload commit", new Error("upload move failed"));
      return;
    }
    attachments = moved.attachments; // `uploads` 배열 순서 그대로.
    committed = { consume: () => uploads!.consume(claim.entries) };
  }
  const msg: IncomingMessage = {
    ...seat,
    ...seenNext(body.seenNextStarts),
    text,
    receivedAt,
    ...(replyToText !== "" ? { replyToText } : {}),
    ...(replyToRef !== undefined ? { replyToRef } : {}),
    ...(replyToAt !== undefined ? { replyToAt } : {}),
    ...(correlationId !== "" ? { correlationId } : {}),
    // 위에서 소비 판정(ok)을 받은 질문 — 이 메시지가 시작 전에 큐에서 취소되면 코어가 그 질문을 다시 연다(2026-10-28).
    ...(typeof body.promptId === "string" && body.promptId !== "" ? { promptAnswerId: body.promptId } : {}),
    // 버튼을 눌렀나 · 카드에 직접 썼나(화면이 안다). 안 실은 요청은 비워 둔다.
    ...(promptAnswerId !== undefined && (body.promptAnswerBy === "option" || body.promptAnswerBy === "typed") ? { promptAnswerBy: body.promptAnswerBy } : {}),
    // ★`noEgress: true` 면 이 답을 다른 채널로 복사하지 않는다 — 프로그램이 띄우는 턴
    //  (프로브·스크립트·통합)이 사용자 폰을 울리지 않게. 덜 보내는 쪽이라 안전하다.
    ...(body.noEgress === true ? { noEgress: true } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    reply: async (out: string): Promise<void> => {
      replyText = out;
    },
    ...(correlationId !== "" ? { onPlaced: admitted } : {}),
  };

  // ★**시한이 무한이면 시계를 아예 안 만든다** (2026-09-16). `setTimeout(fn, Infinity)` 는
  //  Node 가 «Timeout duration was set to 1» 로 경고하고 **즉시 발화**한다(실측 3ms) —
  //  «상한 없음» 을 큰 수로 표현하려다 정반대가 되는 자리다. 그리고 유한값이어도 race 를
  //  안 만드는 편이 낫다: 매 요청마다 타이머 하나와 영원히 pending 인 Promise 를 덜 만든다.
  let timeoutHandle: NodeJS.Timeout | undefined;
  const bounded = Number.isFinite(HANDLER_TIMEOUT_MS);
  // 넘김 — 묘비(`consumed`)와 핸들러 호출이 **같은 동기 구간**이다(기다리는 것은 그 뒤).
  committed?.consume();
  let handled: Promise<unknown>;
  try {
    handled = ctx.channelHandler(msg);
  } catch (e) {
    admitted(); // 핸들러가 Promise 를 내기 전에 던졌다 — 기다리던 뒤 메시지를 놓는다(이 요청은 종전처럼 바깥 오류 처리로).
    throw e;
  }
  // 자리 확정 신호 없이 핸들러가 끝나면(끼움·명령·훅 차단·시작 중 멈춤·큐 취소·오류) 그때 놓는다. ★HTTP 응답 시한(504)이 아니라
  //  **핸들러의 실제 종료**다 — 시한에 응답만 끝나고 A 가 아직 준비 중일 때 놓으면 B 가 다시 다음 턴으로 빠졌다(GPT R1 #1).
  void handled.then(admitted, admitted);
  const deadline = Symbol("handler deadline");
  const racers: Promise<unknown>[] = [handled];
  if (bounded) {
    racers.push(
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(deadline);
        }, HANDLER_TIMEOUT_MS);
      }),
    );
  }

  try {
    const outcome = await Promise.race(racers);
    // 큐-취소(ADR 2026-07-15, G1) — 이 항목이 대기 중 취소돼 handler 미실행 no-op
    // resolve 면 정상 흐름으로 {replyText:"", cancelled:true} 응답(에러 아님). 클라는
    // 이미 취소 UI 를 로컬 처리했으므로 무시 가능. isCancelledTurnResult 가 sentinel 판정.
    if (isCancelledTurnResult(outcome)) {
      writeJson(res, 200, { replyText: "", cancelled: true });
    } else if (isSteeredTurnResult(outcome)) {
      // mid-turn steering 주입(ADR 2026-07-16) — 이 메시지는 새 턴이 아니라 진행 턴에
      // append 됐고 핸들러가 즉시 resolve 한다(원래 턴은 아직 진행). 클라가 이 200-반환을
      // "턴 완료"로 오인해 작업중을 조기에 끄지 않도록 steered 플래그를 실어 응답한다.
      // 실제 종료는 원래 턴의 SSE channel.message.out/turn_done 이 담당(steering 조기-off 픽스).
      writeJson(res, 200, { replyText: "", steered: true });
    } else {
      writeJson(res, 200, { replyText });
    }
  } catch (e) {
    // ★**«받았나» 는 받은 쪽이 말한다** (2026-09-17, 적대 검토 P-1). 여기까지 온 것은
    //  핸들러가 **실제로 돌았다**는 뜻이다 — 그러니 화면이 글을 되돌리면 안 된다(그 메시지는
    //  이미 큐·이력에 있다). 반대로 이 자리에 **도달하지 못한** 5xx 가 둘 있다:
    //    · 대시보드 프록시의 `502 bridge unreachable`(데몬 정지·재시작 창)
    //    · 위 `503 channel not started`(부팅·종료 창)
    //  그 둘은 «확실히 안 받았다» 인데, 화면이 상태 코드 **등급**으로 추측하면 셋이 한
    //  칸에 들어가 **쓴 글이 영구 소실**된다(전송 직전에 컴포저를 비우므로).
    // ★그래서 등급으로 추측하지 않고 **사실을 싣는다.** 새 5xx 출처가 생겨도 이 필드를
    //  안 달면 화면은 «안 받았다» 로 읽어 글을 지킨다 — 틀리는 방향이 안전한 쪽이다.
    if (e === deadline) {
      // `running` 은 시한이 유한할 때만 온다. `Promise.race` 는 기다리기를 그만둘 뿐이고
      // 핸들러는 계속 돌아 턴을 끝낸다 — 화면의 «아직 처리 중» 안내가 여기서 나온다.
      writeJson(res, 504, { error: "timeout", accepted: true, running: true });
    } else {
      writeJson(res, 500, { error: INTERNAL_ERROR_TEXT, accepted: true });
    }
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }
  return;
};


export const handleChatHistory = async (ctx: RouteCtx): Promise<void> => {
  const { res, url } = ctx;
  try {
    const limitRaw = url.searchParams.get("limit");
    const parsed = limitRaw !== null ? parseInt(limitRaw, 10) : NaN;
    const limit = Number.isFinite(parsed) && parsed > 0 ? parsed : 200;
    // beforeTs — 페이지네이션(스크롤 더보기). 그 시각 *이전* N 건을 ASC 반환.
    // 안전 파싱: 유효 양수만 전달, 그 외엔 undefined(= 최신 묶음).
    const beforeRaw = url.searchParams.get("beforeTs");
    const beforeParsed =
      beforeRaw !== null ? parseInt(beforeRaw, 10) : NaN;
    const beforeTs =
      Number.isFinite(beforeParsed) && beforeParsed > 0
        ? beforeParsed
        : undefined;
    // threadKey — 멀티세션 탭(ADR 2026-07-15 D5.3). 지정 시 그 스레드만, 미지정 시
    // 현행(전 스레드 병합, 회귀 0). limit/beforeTs 와 결합.
    const threadKeyRaw = url.searchParams.get("threadKey");
    const threadKey =
      threadKeyRaw !== null && threadKeyRaw.trim() !== ""
        ? threadKeyRaw
        : undefined;
    // 복합 커서의 두 번째 축 — 같은 ts 가 여럿일 때 경계 행이 유실되는 것을 막는다.
    // ★2026-08-23 3라운드: 이 파싱을 한 번 **잘못 지웠다.** "죽은 코드" 라고 판단한 건
    //  `/all-activity` 쪽이었는데 일괄 치환이 두 핸들러를 다 잡아서 **살아 있는 이쪽**이
    //  지워졌고, 주석·커밋 메시지·백로그가 셋 다 반대로 적혔다. 실측 귀결: 동률 3행 ×
    //  40그룹(120행)을 끝까지 페이징해 **96행만 수집 — 24행(20%) 영구 유실**.
    //  보내는 쪽은 `history-render.js:468,517`(위로 더보기·점프) 두 곳이다 — 지우기 전에
    //  **보내는 쪽을 grep** 했으면 30초에 보였다. [[feedback_verify_before_asserting]]
    const beforeIdRaw2 = parseInt(url.searchParams.get("beforeId") ?? "", 10);
    const beforeId2 =
      Number.isFinite(beforeIdRaw2) && beforeIdRaw2 > 0 ? beforeIdRaw2 : undefined;
    const entries = getRecentChatLog({
      limit,
      ...(beforeTs !== undefined ? { beforeTs } : {}),
      ...(beforeId2 !== undefined ? { beforeId: beforeId2 } : {}),
      ...(threadKey !== undefined ? { threadKey } : {}),
    });
    // 비서 표시 이름(AGENT.md 이름 필드, 없으면 tiguclaw) — 대시보드 채팅 라벨용.
    // activities(기능 B) — 이력에 도구 스텝 복원(새로고침 후에도 도구 사용 표시).
    writeJson(res, 200, {
      entries,
      // 상한은 역방향 페이지네이션(beforeTs)일 때만 — 최신 페이지는 진행 중 턴의
      // 활동이 chat_log 마지막 행보다 뒤에 있어 상한을 걸면 통째로 사라진다.
      activities: historyActivities(entries, threadKey, beforeTs !== undefined, true),
      assistantName: getAssistantName(),
    });
  } catch (e) {
    writeInternalError(res, "/chat-history", e);
  }
  return;
};

export const handleChatSearch = async (ctx: RouteCtx): Promise<void> => {
  const { res, url } = ctx;
  try {
    // ★조합(정규화→조회→스니펫→총건수)은 `core/chat-search.searchConversations` 한 곳이다.
    //  비서의 `search_conversations` 도구도 **같은 함수**를 쓴다 — 여기서 다시 조합하면
    //  도구와 화면이 다른 답을 준다.
    const { searchConversations } = await import("../../src/core/chat-search.js");
    const n = (v: string | null): number | undefined => {
      const x = parseInt(v ?? "", 10);
      return Number.isFinite(x) && x > 0 ? x : undefined;
    };
    const tkRaw = url.searchParams.get("threadKey");
    const threadKey = tkRaw !== null && tkRaw.trim() !== "" ? tkRaw : undefined;
    const r = await searchConversations(url.searchParams.get("q") ?? "", {
      ...(n(url.searchParams.get("limit")) !== undefined
        ? { limit: n(url.searchParams.get("limit"))! }
        : {}),
      ...(threadKey !== undefined ? { threadKey } : {}),
      ...(n(url.searchParams.get("beforeTs")) !== undefined
        ? { beforeTs: n(url.searchParams.get("beforeTs"))! }
        : {}),
      ...(n(url.searchParams.get("beforeId")) !== undefined
        ? { beforeId: n(url.searchParams.get("beforeId"))! }
        : {}),
    });
    // 너무 짧다 = 오류가 아니라 **아직 검색할 게 아니다**. 빈 결과로 조용히 답한다.
    if (r.tooShort) {
      writeJson(res, 200, { hits: [], query: "", tooShort: true });
      return;
    }
    writeJson(res, 200, {
      hits: r.hits,
      total: r.total,
      limit: r.limit,
      query: r.query,
      scope: r.scope,
    });
  } catch (err) {
    writeInternalError(res, "/chat-search", err);
  }
  return;
};
