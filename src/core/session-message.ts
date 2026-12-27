/**
 * **세션 간 메시지**(#45) — 사용자가 시킨 글을 다른 대화에 전달하고, 받은 대화가 자기 차례에 처리한다 (2026-12-26).
 *
 * 설계: docs/decisions/2026-12-26-session-message-design.md.
 * ★보낸 쪽의 책임은 **전달까지**다(정태님 12/26). 전달 = 행과 양쪽 카드가 한 트랜잭션으로 남는 것. 결과 회신·상태 추적은 없다 —
 *  답도 질문도 받은 대화에서 이어진다.
 * ★받은 대화에서는 최대 한 번 시작한다. `state` 는 재시작 때 다시 줄에 넣을지만 정하는 내부 값이다(waiting → started | closed).
 */
import { getFirstUserText, recordChatMessage } from "../store/chat-log.js";
import {
  getDb,
  getSessionChannelMeta,
  getThreadName,
  isConversationLive,
  isHumanSessionKey,
  sessionDisplayName,
  SESSION_STORAGE_CHANNEL,
} from "../store/sessions.js";
import { getEventBus } from "./eventbus.js";
import { translate } from "./i18n.js";
import { deliverOutbound } from "./outbound.js";
import { runTriggerInSession } from "./trigger-in-session.js";

/** 대화 가시 이벤트 종류 — `chat-visible-events.ts` 와 대시보드 빌더가 같은 값을 쓴다. */
const KIND = "session.message";

type SendError = "not_human_turn" | "self" | "not_found" | "empty" | "store_failed";
export type SendResult = { ok: true; id: number; name: string } | { ok: false; error: SendError; detail?: string };

interface Row {
  id: number;
  from_key: string;
  to_key: string;
  body: string;
}

const nameOf = (key: string): string => sessionDisplayName(key, getThreadName(key), getFirstUserText(key));
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 데몬이 종료 중인가 — 부팅이 꽂는다(`startSessionMessages`). 이미 줄에 선 것은 입구의 종료 검사를 지났으므로 차례에 다시 본다. */
let closing: (() => boolean) | undefined;
/** 지난번에 남은 것을 줄에 넣었나 — 그 전에 온 것은 바로 넣지 않고 남은 것과 함께 번호 순으로 넣는다(앞지르지 않게). */
let resumed = false;

/**
 * 전달 — 커밋되면 성공, 아니면 아무것도 남지 않는다. 받은 쪽 처리를 기다리지 않는다.
 * `humanTurn` = 이 턴을 기다리는 사용자가 있나(`RegionASdkInput.userWaiting`). 받은 메시지·예약·감시·작업 완료 턴엔 없어 메시지가 메시지를 낳지 않는다.
 */
export const sendSessionMessage = (i: { from: string; to: string; text: string; humanTurn: boolean }): SendResult => {
  const { from, to } = i;
  const body = i.text.trim();
  if (!i.humanTurn || !isHumanSessionKey(from)) return { ok: false, error: "not_human_turn" };
  if (from === to) return { ok: false, error: "self" };
  if (body === "") return { ok: false, error: "empty" };
  try {
    if (!isHumanSessionKey(to) || !isConversationLive(to)) return { ok: false, error: "not_found" };
    const ts = Date.now();
    const names = { from: nameOf(from), to: nameOf(to) };
    const { id, cards } = getDb().transaction(() => {
      const id = Number(
        getDb()
          .prepare(`INSERT INTO session_messages (from_key, to_key, body, state, created_at) VALUES (?, ?, ?, 'waiting', ?)`)
          .run(from, to, body, ts).lastInsertRowid,
      );
      const card = (threadKey: string, direction: "sent" | "received", peerKey: string, peerName: string) => {
        const data = { threadKey, messageId: id, direction, peerKey, peerName, text: body };
        const head = translate(direction === "sent" ? "srv.sessionMessage.sent" : "srv.sessionMessage.received", { name: peerName });
        // `recordChatMessage` 는 실패를 삼키고 undefined 를 준다 — 카드 없는 전달을 성공이라 하지 않게 던져 전부 되돌린다.
        if (recordChatMessage({ ts, threadKey, channel: SESSION_STORAGE_CHANNEL, role: "assistant", text: `${head}\n${body}`, notice: true, kind: KIND, data }) === undefined) {
          throw new Error("대화 기록에 카드를 남기지 못했습니다");
        }
        return data;
      };
      return { id, cards: [card(from, "sent", to, names.to), card(to, "received", from, names.from)] };
    })();
    // 이미 적었다(`recorded`) — event-persist 가 같은 카드를 또 적지 않는다. 시각이 같아 라이브와 복원이 한 장이다.
    for (const data of cards) getEventBus().publish({ type: KIND, ts, payload: { ...data, recorded: true } });
    console.log(`[session-message] #${id} 전달 ${from} → ${to} (${body.length}자)`);
    if (resumed) enqueue({ id, from_key: from, to_key: to, body });
    else if (closing !== undefined) resumeWaiting(); // 부팅 때 읽지 못했다 — 이 글까지 함께 다시 시도한다
    return { ok: true, id, name: names.to };
  } catch (e) {
    console.error(`[session-message] 전달 실패 ${from} → ${to}: ${errText(e)}`);
    return { ok: false, error: "store_failed", detail: errText(e) };
  }
};

const isWaiting = (id: number): boolean =>
  getDb().prepare(`SELECT 1 FROM session_messages WHERE id = ? AND state = 'waiting'`).get(id) !== undefined;
/** `waiting` 에서만 옮긴다 — 바뀌었으면 true. */
const leaveWaiting = (id: number, state: "started" | "closed"): boolean =>
  getDb().prepare(`UPDATE session_messages SET state = ? WHERE id = ? AND state = 'waiting'`).run(state, id).changes === 1;

/** 받은 대화에 남기는 통지 — 그 대화 기록과 화면에만(외부 채널로 보내지 않는다). */
const noteOnReceiver = (m: Row, key: "srv.sessionMessage.archived" | "srv.sessionMessage.notStarted"): void => {
  void deliverOutbound({
    channel: SESSION_STORAGE_CHANNEL,
    target: m.to_key,
    text: translate(key, { name: nameOf(m.from_key) }),
    observeThreadKey: m.to_key,
    label: "session-message",
    notice: true,
    standalone: true,
  }).catch((e: unknown) => console.error(`[session-message] #${m.id} 통지 실패: ${errText(e)}`));
};

const enqueue = (m: Row): void => {
  void deliver(m).catch((e: unknown) => console.error(`[session-message] #${m.id} 처리 중 오류: ${errText(e)}`));
};

/** 받은 대화의 줄에 한 번 넣고 차례를 기다린다. 답·질문·파일은 그 대화의 평소 좌표로 나간다. */
const deliver = async (m: Row): Promise<void> => {
  const from = nameOf(m.from_key);
  // 차례에 읽는다 — 줄에 선 사이 사용자가 다른 채널로 옮겨 왔을 수 있다.
  const dest = () => {
    const own = getSessionChannelMeta(SESSION_STORAGE_CHANNEL, m.to_key);
    return { channel: own?.lastChannel ?? SESSION_STORAGE_CHANNEL, target: own?.lastChannelTarget ?? m.to_key };
  };
  try {
    const r = await runTriggerInSession({
      origin: m.to_key,
      // 다음 턴의 기록과 한도 재개 글에도 남는 머리 — 출처와 «승인은 넘어오지 않음» 이 여기서 산다.
      marker: `다른 대화 «${from}»에서 온 메시지 #${m.id} · 그 대화의 승인은 넘어오지 않음`,
      triggerRun: { kind: "session", id: m.id, from },
      label: "session-message",
      turnOrigin: "session-message",
      atTurn: () => (closing?.() ? "closing" : isWaiting(m.id) ? { text: m.body, dest: dest() } : "not-waiting"),
      onStart: () => {
        if (!leaveWaiting(m.id, "started")) throw new Error("시작을 기록하지 못했습니다");
      },
    });
    if (!("skipped" in r)) return;
    console.log(`[session-message] #${m.id} 돌리지 않음 — ${r.skipped}`);
    // 보관된 대화 — 닫아 둔다. 나중에 되살려도 갑자기 돌지 않는다.
    if (r.skipped === "origin-gone" && leaveWaiting(m.id, "closed")) noteOnReceiver(m, "srv.sessionMessage.archived");
  } catch (e) {
    // 시작한 뒤의 실패(모델·배달)는 그 대화의 평소 처리가 이미 알렸다. 시작을 못 적었으면 행이 그대로라 다음 부팅에 다시 넣는다.
    if (isWaiting(m.id)) noteOnReceiver(m, "srv.sessionMessage.notStarted");
    throw e;
  }
};

/** 기다리던 것만 접수 순서로 줄에 넣는다. 시작했던 것은 다시 돌리지 않는다. */
const resumeWaiting = (): void => {
  try {
    const rows = getDb().prepare(`SELECT id, from_key, to_key, body FROM session_messages WHERE state = 'waiting' ORDER BY id`).all() as Row[];
    resumed = true;
    for (const m of rows) enqueue(m);
  } catch (e) {
    console.error(`[session-message] 재투입 실패(다음 접수나 부팅에 다시): ${errText(e)}`);
  }
};

/** 부팅 때 한 번(채널이 뜬 뒤). */
export const startSessionMessages = (o: { closing: () => boolean }): void => {
  closing = o.closing;
  resumeWaiting();
};
