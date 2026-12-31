// src/core/entry/turn-lifecycle.ts
/**
 * 턴의 **입구와 출구** — 진입점(index.ts)의 클로저에서 뽑았다 (2026-10-09 전체 적대 검토).
 *
 * ★왜 따로 있나: 둘 다 index.ts 안의 익명 클로저였고 **그물이 0** 이었다 — 끝난 턴의 in-flight 해제와 남은
 *  끼워넣기 재주입은 «부팅해서 모델 턴을 돌려야만» 잴 수 있는 자리라, 회귀가 소스를 grep 하는 것 말고 할 게
 *  없었다. 검사가 껄끄러우면 코드가 잘못 놓인 것이다 — 판정을 여기 두고 index.ts 는 부르기만 한다.
 */
import type { IncomingMessage, MessageHandler } from "../../channels/types.js";
import { translate } from "../i18n.js";
import { closeWhenStopped, createSteeringChannel, reinjectUnlessStopped, stoppedByUser, toSteeringInput, type SteeringChannel } from "../steering.js";
import { turnSessionOf } from "../limit-resume.js";
import { replyCommand } from "./reply-command.js";

/**
 * **이 턴이 끼워넣기(진행 중 사람 입력)를 받나** — 판정 한 곳(2026-11-01, 진입점 조건에서 뽑음).
 *  ①`fork-carry`(가지 결론 정리) — 사이에 친 말이 정리에 섞여 «결론» 으로 원래 대화에 갔다(릴리스 레드팀 F2).
 *  ②보고 기본 생략 턴(작업자 알림 턴) — 섞이면 사람의 일반 질문 답까지 생략에 걸린다(notify-owner-report-contract §3-1, GPT R1 #1).
 *  받지 않는 턴엔 채널을 안 만든다 — 그 사이 사람 메시지는 새 턴으로 줄 선다(인입 분기의 fall-through).
 */
export const turnTakesSteering = (msg: Pick<IncomingMessage, "turnOrigin" | "reportDefault">): boolean =>
  msg.turnOrigin !== "fork-carry" && msg.reportDefault !== "omit";

/**
 * **이 메시지를 진행 턴에 끼울 수 있나** — 끼워넣기 대상 = 일반 사용자 대화 메시지만(ADR 2026-07-16 §5). 진입점에서 옮겼다(2026-12-13 — 자리 확정과
 *  검사가 같은 판정을 쓰게).
 *  - 슬래시(`/…`)는 제어 명령(큐 밖 `/stop`·`/restart`·`/update` 등 · 큐 안 `/clear`·`/model` 등) → 끼워넣기 대상 아님.
 *  - 합성(synthetic) 턴(매니저 완료 재주입 등)은 사용자 메시지가 아니고 자체 프롬프트를 턴으로 처리해야 하므로 제외(끼워넣기로 새면 완료 통지 유실).
 */
export const isSteerableMessage = (msg: Pick<IncomingMessage, "synthetic" | "text">): boolean =>
  msg.synthetic !== true && !msg.text.trim().startsWith("/");

/**
 * **끼워넣기 대상이 아닌 메시지는 들어오는 즉시 자리를 확정한다**(`IncomingMessage.onPlaced`, 2026-12-13) — 제어 명령은 큐 안에서든 밖에서든
 *  (`/compact`·`/mcp_login`·`/logs` …) 끼워넣기 채널 없이 끝까지 갈 수 있다. 붙들면 그 뒤 메시지가 코어 줄에 못 서 큐 취소가 안 되고,
 *  명령이 끝나야 핸들러에 닿았다(GPT R1 #3·R2 #3). 확정은 비동기로 풀리므로 이 메시지가 줄에 서는 것(같은 동기 구간)이 먼저다.
 */
export const placeUnsteerable = (inner: MessageHandler): MessageHandler => (msg) => {
  if (!isSteerableMessage(msg)) msg.onPlaced?.();
  return inner(msg);
};

/**
 * 이 턴의 끼워넣기 채널을 연다 — 받지 않는 턴(`turnTakesSteering`)이거나 기능이 꺼져 있으면 **열지 않는다**(`undefined`).
 *  연 채널은 대화 키로 지도에 걸리고, `/stop` 뒤엔 닫힌다(`closeWhenStopped`). 진입점 클로저에서 뽑았다(2026-11-01 — 실행으로 잰다).
 */
export const openTurnSteering = (
  msg: Pick<IncomingMessage, "turnOrigin" | "reportDefault" | "threadKey" | "onPlaced"> & Partial<Pick<IncomingMessage, "channel" | "channelAddress" | "session">>,
  channels: Map<string, SteeringChannel>,
  signal: AbortSignal,
  enabled: boolean,
): SteeringChannel | undefined => {
  const ch = enabled && turnTakesSteering(msg) ? createSteeringChannel() : undefined;
  if (ch !== undefined) {
    ch.session = turnSessionOf({ channel: "", ...msg });
    channels.set(msg.threadKey, ch);
    closeWhenStopped(ch, signal);
  }
  // 이 메시지가 연 턴의 자리가 정해졌다 — 채널을 연 뒤라야 뒤 메시지가 이 턴에 끼워진다(`IncomingMessage.onPlaced`).
  msg.onPlaced?.();
  return ch;
};

/**
 * 들어온 사람 메시지를 **지금 그 대화에서 도는 턴**에 끼워 넣는다 — 받았으면 `true`(새 턴을 만들지 않는다), 아니면 `false`(새 턴으로 줄 선다).
 *  채널이 없거나(받지 않는 턴·진행 턴 없음) 닫혔으면(결과 뒤 꼬리 창) `false` 다. 진입점 인입 분기에서 뽑았다.
 * ★질문 카드의 답은 **물어본 대화에서 도는 턴**에만 끼운다(2026-12-30) — 그 턴이 다른 대화로 옮겨 갔으면 새 턴으로 줄 선다(카드가 남의 대화에 실리지 않게).
 */
export const steerIntoTurn = (channels: Map<string, SteeringChannel>, msg: IncomingMessage): boolean => {
  const ch = channels.get(msg.threadKey);
  if (ch === undefined || (msg.promptAnswer !== undefined && ch.session !== undefined && ch.session !== msg.threadKey)) return false;
  return ch.push(toSteeringInput(msg));
};

/**
 * **줄에 선 메시지의 도착 알림** — 이벤트 `channel.message.queued` (2026-11-30, 설계 `docs/decisions/2026-11-30-computer-use-yield-to-human.md` §17 R1-1).
 *
 * ★왜: 끼워넣기를 받지 않는 턴(기능 끔·`turnTakesSteering` 거짓)에서 새 말은 그 대화의 직렬 줄에 서고, 화면 인입(`channel.message.in`)은
 *  **그 말의 턴이 시작될 때**야 나간다. 그래서 진행 중인 도구(사람이 쓰는 동안 상한 없이 기다리는 computer-use `do`)가 «사람이 말을 걸었다» 를
 *  알 길이 없어, 줄 선 말이 그 대기 뒤에 갇혔다. 도착 순간에 알린다 — 본문은 싣지 않는다(화면 버블은 종전대로 `channel.message.in` 하나).
 * ★`receivedAt` 은 채널이 찍은 수신 시각 그대로(채널별 정밀도 — 텔레그램은 초), 발행 시각은 `ts`.
 */
export const queuedMessageNotice = (
  m: Pick<IncomingMessage, "channel" | "threadKey" | "receivedAt" | "synthetic" | "text">,
  nowMs: number = Date.now(),
): { type: "channel.message.queued"; ts: number; payload: Record<string, unknown> } => ({
  type: "channel.message.queued",
  ts: nowMs,
  payload: {
    channel: m.channel,
    threadKey: m.threadKey,
    ...(typeof m.receivedAt === "number" && Number.isFinite(m.receivedAt) ? { receivedAt: m.receivedAt } : {}),
    ...(m.synthetic === true ? { synthetic: true } : {}),
    ...(m.text.trimStart().startsWith("/") ? { command: true } : {}),
  },
});

/**
 * **들어온 메시지를 턴으로 들인다** — 지금 그 대화에서 도는 턴에 끼워 넣거나(`steerIntoTurn`), 아니면 그 대화의 직렬 줄에 세우고, 차례가 오면
 *  트리거가 단 `beforeTurn` 을 마지막으로 물은 뒤(문자열이면 모델 없이 건너뜀) 턴을 돌린다(2026-11-01 진입점 인입 분기에서 뽑음 — 실행으로 잰다).
 * ★줄에 세우는 것은 **들어온 그 메시지**다 — 앞 턴(예: 보고 기본 생략 작업자 알림 턴)의 `reportDefault`·`beforeTurn` 이 옮겨 붙을 자리가 없다.
 * 끼워넣기를 받은 메시지는 `onSteered` 의 반환값으로 끝난다(진입점은 대시보드 «작업 중» 유지용 표식을 돌려준다).
 * ★자리 확정(`msg.onPlaced`): 앞 턴 뒤 줄에 섰거나 끼워넣기가 꺼져 있으면 여기서 부른다(끼워넣기 대상이 아닌 메시지는 입구
 *  `placeUnsteerable`). 곧바로 자기 턴이 되면(앞에 아무것도 없음) 그 턴이 끼워넣기 채널을 열 때(`openTurnSteering`) 부른다 — 그 사이에 놓인 뒤 메시지는 다음 턴으로 줄 섰다(2026-12-13 격리 실측). 끼움은 곧바로
 *  끝나므로(반환) 부르지 않는다 — 채널이 핸들러 종료로 놓는다.
 */
export const admitTurn = <S>(
  msg: IncomingMessage,
  d: {
    steeringEnabled: boolean;
    steerable: (m: IncomingMessage) => boolean;
    channels: Map<string, SteeringChannel>;
    onSteered: (m: IncomingMessage) => S;
    /** `behind` = 그 대화에 앞서 돌거나 줄 선 턴이 있다(이 메시지는 그 뒤에 선다) · 거짓이면 곧바로 이 메시지의 턴이 된다. */
    onQueued: (m: IncomingMessage, behind: boolean) => void;
    onSkipped: (m: IncomingMessage, reason: string) => void;
    enqueue: (threadKey: string, task: () => Promise<void>, opts?: { id?: string; onCancel?: () => void }) => Promise<void>;
    /** 그 대화에 돌거나 줄 선 턴이 있나(진입점 = `threadHasQueuedTurn`). */
    queuedBehind: (threadKey: string) => boolean;
    run: (m: IncomingMessage) => Promise<void>;
    queueOpts?: { id?: string; onCancel?: () => void };
  },
): Promise<void | S> => {
  if (d.steeringEnabled && d.steerable(msg) && steerIntoTurn(d.channels, msg)) return Promise.resolve(d.onSteered(msg));
  // 미적재(채널 없음 = 진행 턴 없음·받지 않는 턴 / 닫힘 = 결과 뒤 꼬리 창) → 새 턴.
  const behind = d.queuedBehind(msg.threadKey);
  d.onQueued(msg, behind);
  const queued = d.enqueue(
    msg.threadKey,
    () => {
      const skip = msg.beforeTurn?.() ?? null;
      if (skip !== null) {
        d.onSkipped(msg, skip);
        return Promise.resolve();
      }
      return d.run(msg);
    },
    d.queueOpts,
  );
  // 앞 턴 뒤에 섰다 — 뒤 메시지도 이 뒤에 선다(받지 않는 턴의 줄 · 큐 취소 대상 그대로). 끼워넣기가 꺼져 있으면 기다릴 채널이 없다 —
  //  지금 놓는다(GPT R2 #2). 끼워넣기 대상이 아닌 메시지는 입구(`placeUnsteerable`)가 이미 놓았다. 그 밖에 곧바로 자기 턴이면 `openTurnSteering` 이 부른다.
  if (behind || !d.steeringEnabled) msg.onPlaced?.();
  return queued;
};

/**
 * **종료 중엔 새 턴을 열지 않는다** (2026-10-09 적대 검토 P2~3).
 *
 * ★사고: 종료가 시작된 뒤(진행 턴 통지·자식 정리·채널 stop 사이)에 도착한 메시지가 그대로 직렬 큐로 들어가
 *  **새 턴을 열었다** — 셸을 띄우고 잡을 만들다 곧바로 force-exit 에 잘렸고, 종료 통지는 이미 지나가 그 턴은
 *  아무에게도 «중단» 을 말하지 못했다. 사용자는 답 없는 메시지만 남는다.
 * ★입구 맨 앞에서 거절하고 **분명히 말한다**(완료 알림 뒤 다시 보내 달라). 합성 메시지(매니저 완료 재주입)는
 *  사람이 아니라 답할 상대가 없다 — 로그만 남긴다(그 잡의 기록은 DB 에 있다).
 */
export const refuseWhileClosing = (isClosing: () => boolean, inner: MessageHandler): MessageHandler => (msg) => {
  if (!isClosing()) return inner(msg);
  console.log(
    `daemon: 종료 중 — 새 메시지를 받지 않음 channel=${msg.channel} thread=${msg.threadKey}${msg.synthetic === true ? " (합성)" : ""}`,
  );
  if (msg.synthetic === true) return Promise.resolve();
  return replyCommand(msg, translate("srv.restart.refusedWhileClosing")).then(() => undefined);
};

/**
 * 턴 출구 — in-flight 등록 해제 + 끼워넣기 채널 닫기 + **남은 끼워넣기 재주입**. 핸들러 `finally` 가 부른다.
 *
 * - in-flight 해제: 그 사이 새 턴이 덮어썼으면(직렬 큐라 이론상 없지만 방어) 건드리지 않는다. 안 지우면 `/stop`·
 *   `/health`·종료 통지가 **끝난 턴**을 진행 중으로 본다.
 * - 끼워넣기: close 를 **먼저** — 이후 도착 push 는 false 를 받아 개입점이 새 턴으로 흘린다(손실 0).
 * - ★미소비 재주입(2026-07-25 라이브 실측 스킵 버그): 턴의 마지막 model-call *이후*·close *이전* 창에 push 된 입력은
 *   소비할 경계가 없어 buffer 에 남는다. push 가 true 였으므로 개입점은 새 턴도 안 만들었다 → 그대로 두면 사용자
 *   메시지가 조용히 스킵된다. close *후* drain 해 새 턴으로 재주입한다(원문 그대로 — `buildReinjectMessage`).
 *   claude 는 stream 이 꺼내간 입력을 턴 종료 후 push 로 되돌려 놓아 같은 전제를 지킨다(`steering-leftover-recovered`).
 * - `/stop` 으로 끝났으면 다시 태우지 않는다(건수는 /stop 답이 알렸다).
 */
export const endTurn = <E>(t: {
  msg: IncomingMessage;
  entry: E;
  inflight: Map<string, E>;
  steering: SteeringChannel | undefined;
  steeringChannels: Map<string, SteeringChannel>;
  signal: AbortSignal;
  /** 재주입 통로 — 직렬 큐 합류(이 턴 finally 뒤 실행)를 위해 진입점의 serializedHandler 를 준다. */
  reinject: (m: IncomingMessage) => unknown;
}): void => {
  const key = t.msg.threadKey;
  if (t.inflight.get(key) === t.entry) t.inflight.delete(key);
  const ch = t.steering;
  if (ch === undefined) return;
  ch.close();
  if (t.steeringChannels.get(key) === ch) t.steeringChannels.delete(key);
  const leftover = ch.drain();
  if (leftover.length === 0) return;
  const again = reinjectUnlessStopped(t.signal, t.msg, leftover);
  if (again === null) {
    if (stoppedByUser(t.signal)) {
      console.log(`[steer] /stop — 이 턴에 남은 끼워넣기 ${leftover.length}건은 다시 태우지 않고 버린다 thread=${key}`);
    }
    return;
  }
  // 재주입 시점엔 이 채널이 이미 close+삭제라 재-steer 안 됨(새 턴으로 처리).
  //  ★동기로 부른다 — 이 턴이 큐를 놓기 **전에** 같은 스레드 큐 뒤에 줄 서야 다른 메시지가 끼어들지 않는다.
  const fail = (e: unknown): void => {
    console.error("steering re-inject failed:", e instanceof Error ? e.message : String(e));
  };
  try {
    void Promise.resolve(t.reinject(again)).catch(fail);
  } catch (e) {
    fail(e);
  }
};

export type TurnMark = { kind: 'command' | 'model' | 'ok' | 'stopped' | 'cleared'; asked: boolean; threw: boolean };
export function markAsked(fn: IncomingMessage['presentOptions'], mark: TurnMark): IncomingMessage['presentOptions'] {
  return fn && ((...args) => { mark.asked = true; return fn(...args); });
}
export function withTurnSettle(inner: (m: IncomingMessage, t: TurnMark) => Promise<void>, hooks: {
  begin(m: IncomingMessage): void; settle(key: string, mark: TurnMark): void;
}): MessageHandler {
  return async msg => {
    const t: TurnMark = { kind: 'command', asked: false, threw: false };
    try {
      hooks.begin(msg);
      return await inner(msg.presentOptions ? { ...msg, presentOptions: markAsked(msg.presentOptions, t)! } : msg, t);
    } catch (err) {
      t.threw = true;
      throw err;
    } finally { hooks.settle(msg.threadKey, t); }
  };
}
