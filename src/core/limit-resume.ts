/**
 * **사용량 한도로 멈춘 일을 «풀린 뒤» 이어 간다** — 옵션 `limitResume.enabled` (2026-10-23, 설계 docs/decisions/2026-10-22-limit-auto-resume-design.md).
 *
 * 한 줄: 옵션이 켜져 있으면, 한도로 **턴이 실패한 그 순간에만** 그 대화(세션)에 «한 번 울리는 타이머» 하나를 건다(이미 있으면 그 행에 넣는다 — 항목마다 자기 시각, 행은 가장 이른 묶음). 울리는 시각 =
 *  그 실패를 낸 풀에서 쓸 수 있는 후보가 생기는 가장 이른 시각(런타임이 정한다 — `resumeAtOf`) **+ 여유 2분**. 울리면 그 대화에 «한도로 멈춘 것» 을 적은
 *  합성 턴이 한 번 들어가고, 무엇을 다시 맡길지는 비서가 맥락으로 정한다.
 * ★횟수 제한은 없다(#67 R24 — 2026-12-22 정태님 «3회 제한은 없애고 중복·무한 반복 방지는 유지해»). 다시 한도에 걸리면 그 새 신호의 다음 유효 시각으로 다시 건다.
 *  막는 것은 둘 — 같은 예약의 중복 전달(넘겨받기가 묶음을 한 번만 맡는다 · fail-closed · 맡은 채 끊긴 것은 다시 안 보냄)과 지난 시각의 즉시 반복(깨움은 늘 지금 + 여유 이후).
 * ★책임 경계(2026-12-21 #67 정태님 «자동재개는 그냥 알림일 뿐»): 이 모듈의 책임은 **깨울 시각에 원래 대화로 재개 지시를 전달**하는 데까지다(넘겨받기).
 *  그 뒤 그 대화가 무엇을 하는지는 기존 대화 실행이 맡는다. 실행 여부가 불명인 것(넘겨받은 채 재시작)은 다시 전달하지 않는다(최대 한 번).
 *
 * ★평소 비용 0 — 이 모듈은 실패 출구(메인 턴 catch·작업 실패)·재개 턴 시작·사람 메시지·`/stop`·부팅에서만 불리고, 매 턴 프롬프트에 아무것도 안 얹는다.
 * ★타이머 실행기는 «이게 재개 타이머인가» 를 모른다 — 실행 도중 같은 행을 다시 걸어도 정산하지 않는 일반 규칙(`plugins/scheduler/src/runner.ts`)이 받는다.
 * ★상태는 코어 소유의 작은 표(`limit_resumes`) — 공용 `schedules` 에 기능 전용 칸을 섞지 않는다. 판단은 전부 동기라 두 실패가 끼어들 수 없다.
 */
import type { TriggerRun } from "./llm-runtime/types.js";
import { isHandedOffReason } from "./llm-runtime/replay-safety.js";
import { partialReasonOf, resumeAtOf } from "./llm-runtime/resume-signal.js";
import { formatResetAt } from "./llm-runtime/rate-limit.js";
import { resolveSessionId } from "./threadkey.js";
import { getEventBus } from "./eventbus.js";
import { translate } from "./i18n.js";
import { loadLimitResumeEnabled } from "./settings.js";
import { getDb, isConversationLive, isHumanSessionKey } from "../store/sessions.js";
import { addSchedule, deleteSchedule, getSchedule, updateSchedule } from "../store/schedules.js";
import {
  getLimitResume,
  getLimitResumeBySchedule,
  listLimitResumes,
  putLimitResume,
  releaseLimitResumeRow,
  type LimitResumeRow,
  type LimitStopItem,
} from "../store/limit-resumes.js";

/** 여유 — 해제 시각 출처 중 가장 거친 문구(«resets 2:20am»)가 분 단위로 잘려 최대 59초 이르다(설계 §3.3, 사용자 결정: 상수 2분). */
export const RESUME_MARGIN_MS = 2 * 60_000;
/** 한도로 멈춘 것을 다시 깨울 시각 — 대화 이어가기와 전용 세션 스케줄의 다시 실행(`schedule-rerun.ts`)이 같이 쓴다. */
export const limitWakeAt = (resumeAtMs: number, now: number): number => Math.max(now, resumeAtMs) + RESUME_MARGIN_MS;
/** 깨우는 글의 경계 — 매 턴이 아니라 깨울 때 한 번 실린다(핫경로 바운드). 저장은 넉넉히, 글엔 최근 것부터. */
const ITEMS_STORED_MAX = 50;
const ITEMS_SHOWN_MAX = 10;
const TURN_TEXT_MAX = 1_500;
const PROMPT_MAX = 6_000;

/**
 * 한 묶음의 폭 — 한 묶음 안 어느 항목도 자기 시각(`readyAt`)보다 이만큼 넘게 늦게 깨우지 않는다(2026-12-21 #67). 여유와 같은 근거(분 단위 문구 오차)라 같은 값이다.
 * ★묶음의 **현재 시각**이 아니라 **구성원의 자기 시각**과 잰다 — 현재 시각과 재면 2분씩 이어 붙어 묶음이 끝없이 밀린다(GPT 검토 R1).
 */
export const RESUME_GROUP_WINDOW_MS = RESUME_MARGIN_MS;

/**
 * `wakeAt` = 실제로 깨우는 시각 · `readyAt` = 이 실패만 따지면 깨웠을 시각(«풀립니다» 의 기준 — 묶음 폭 안에서 같은 묶음의 늦은 쪽으로 깨울 수 있다).
 *  (옛 `capped` 갈래는 R24 에서 상한과 함께 없앴다.)
 */
export type ResumeNote = { kind: "armed"; scheduleId: number; wakeAt: number; readyAt?: number };

// ── 항목별 깨울 시각 (2026-12-21 #67) ──────────────────────────────────────────
// 세션당 타이머는 하나 그대로다. 각 항목이 자기 깨울 시각(`wakeAt`)을 갖고, 타이머 행의 `runAt`·`prompt` 는 **가장 이른 묶음**이다.
// 울리면 그 묶음만 넘겨받고(`claimLimitResume`), 남은 것은 같은 행을 다음 묶음 시각으로 다시 건다. ★종전엔 합칠 때 늦은 쪽(max) 하나로 모아,
// 몇 분 뒤 풀리는 일이 며칠 뒤 풀리는 일과 같이 밀렸다(#67: 01:32 예정 → 12/23 19:53).

const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** 옛 형식(시각 없음) 항목에 그 행의 시각을 적는다 — 종전 동작(그 행 시각에 한 번에)과 같고, 이후 판단이 한 규칙으로 간다. */
const stampItems = (items: readonly LimitStopItem[], rowRunAt: number): LimitStopItem[] =>
  items.map((it) => (isTime(it.wakeAt) ? it : { ...it, wakeAt: rowRunAt }));

/** 가장 이른 깨울 시각(시각 적힌 목록 기준). */
export const nextLimitWake = (items: readonly LimitStopItem[]): number | undefined => {
  let min: number | undefined;
  for (const it of items) if (isTime(it.wakeAt) && (min === undefined || it.wakeAt < min)) min = it.wakeAt;
  return min;
};

/** `at` 에 깨울 묶음 — 그 시각까지 온 것(시각 적힌 목록 기준). */
export const limitItemsDueAt = (items: readonly LimitStopItem[], at: number): LimitStopItem[] =>
  items.filter((it) => isTime(it.wakeAt) && it.wakeAt <= at);

/**
 * **아직 안 돈 대기 전체를 다시 배치한다** — 순수 함수(저장·시계 없음). `pending` 은 시각이 적힌 대기 목록, `readyAt` 은 이번 실패의 해제 + 여유.
 *  1) 모든 항목(대기 + 이번 것)을 **자기 시각** = max(readyAt(옛 형식은 깨울 시각), 사용자가 미룬 하한 `holdUntil`, 대기는 `notBefore`(지금)) 순으로 정렬해,
 *     첫 항목에서 묶음 폭 안인 것끼리 한 묶음(깨움 = 그 묶음의 가장 늦은 자기 시각 — 어느 항목도 자기 시각보다 일찍 깨우지 않는다). 등록 순서와 무관하다.
 *     ★횟수로 묶음을 미루거나 거절하지 않는다(R20 꼬리 묶음 폐기 · R24 상한 제거).
 *     ★사용자 연기는 저장된 하한으로만 안다 — 깨움과 readyAt 의 차로 짐작하면 2분 이하 연기에서 갈렸다(R13 검토).
 *  2) `avoid` = 마지막 재개 턴의 실행기 정산 기준(상태 칸 `turnRunAt` — 넘겨받을 때 적고 다음 넘겨받기가 덮는다). 깨움이 그 시각과 같은 묶음은 +1ms — 같으면
 *     실행기가 «안 바뀜» 으로 정산해(성공이면 지움) 남은 묶음까지 잃는다(K3 · R13 GPT B1). 같은 행의 시각을 쓰는 자리는 모두 같은 기준을 피한다 — 넣기·새로 걸기는
 *     여기(`avoid`), 넘겨받기의 남은 묶음은 `claimEarliestGroup`, 꺼진 행 떼어 내기는 `pausedShape`. 부팅은 도는 재개 턴이 없어(실행기 시작 전) 정산할 차례가 없고,
 *     넘겨받기 실패의 다시 울림은 지금 행 시각을 직접 피한다. 넣는 항목의 옛 `holdUntil` 은 버린다.
 *  돌려주는 `wakeAt` = 이번에 넣은 항목의 깨움(넣은 것이 없으면 가장 이른 깨움).
 */
export const placeLimitItems = (
  pending: readonly LimitStopItem[],
  added: readonly LimitStopItem[],
  readyAt: number,
  notBefore?: number,
  avoid?: number,
): { items: LimitStopItem[]; wakeAt: number } => {
  const all = [
    ...pending.map((it) => {
      // ★지금보다 앞으로는 안 당긴다(`notBefore`) — 해제가 이미 지났으면 «지금» 이다. 지난 시각을 쓰면 하루 넘게 지난 행을 실행기가
      //  울리지 않고 꺼서 남은 묶음까지 잃는다(부팅 당김과 같은 규칙 · R13 매니저 재현).
      const own = isTime(it.readyAt) ? it.readyAt : (it.wakeAt as number);
      return { it, floor: Math.max(own, it.holdUntil ?? -Infinity, notBefore ?? -Infinity) };
    }),
    // 넣는 항목은 이번 실패 하나로만 판단한다 — 재개 턴 자신의 재한도로 돌아오는 맡은 목록의 옛 하한(`holdUntil`)은 버린다
    //  («지금 실행» 뒤 재한도면 사용자가 그 일을 지금 원한 것이라 연기도 풀린다 · R14 재검토 선택).
    ...added.map(({ holdUntil: _hold, ...it }) => ({ it: { ...it, readyAt } as LimitStopItem, floor: readyAt })),
  ].map((x, i) => ({ ...x, i }));
  const sorted = [...all].sort((a, b) => a.floor - b.floor || a.i - b.i);
  const wake = new Map<number, number>();
  let g: typeof sorted = [];
  const flush = (): void => {
    if (g.length === 0) return;
    const w = Math.max(...g.map((y) => y.floor));
    for (const y of g) wake.set(y.i, w === avoid ? w + 1 : w);
  };
  for (const x of sorted) {
    if (g.length > 0 && x.floor - g[0]!.floor > RESUME_GROUP_WINDOW_MS) { flush(); g = []; }
    g.push(x);
  }
  flush();
  const items = all.map((x) => ({ ...x.it, wakeAt: wake.get(x.i)! }) as LimitStopItem);
  const mine = all.slice(pending.length);
  return { items, wakeAt: mine.length > 0 ? Math.max(...mine.map((x) => wake.get(x.i)!)) : (nextLimitWake(items) ?? readyAt) };
};

/**
 * **사용자 연기 표시** — 행 시각이 가장 이른 대기 깨움보다 늦으면(사용자가 미뤘다) 그 시각 이하의 대기 **모두**에 하한(`holdUntil`)으로 적는다(넣기·부팅이 부른다).
 *  미룬 시각에 첫 묶음이 깨면 그 사이 시각이 온 묶음도 곧바로 돌기 때문이다(R13 Claude B3). `items` 는 시각이 적힌 대기 목록. 연기가 아니면 그대로 돌려준다.
 */
const markPostponed = (items: readonly LimitStopItem[], rowRunAt: number | null): LimitStopItem[] => {
  const firstWake = nextLimitWake(items);
  if (rowRunAt === null || firstWake === undefined || rowRunAt <= firstWake) return [...items];
  return items.map((it) => ((it.wakeAt as number) <= rowRunAt ? { ...it, holdUntil: Math.max(it.holdUntil ?? -Infinity, rowRunAt) } : it));
};

/**
 * **행 = 가장 이른 묶음** — 타이머 행의 시각·글을 쓰는 유일한 자리(넣기·넘겨받기·부팅이 모두 부른다). 넘겨받기는 «글 = 맡을 묶음» 에 기대므로
 *  이 불변식을 손으로 세 번 쓰지 않는다(Claude 검토 R1). 쓴 시각을 돌려준다(목록이 비면 아무것도 안 쓴다).
 */
const writeEarliest = (rowId: number, items: readonly LimitStopItem[], extra: { enabled?: boolean } = {}): number | undefined => {
  const next = nextLimitWake(items);
  if (next === undefined) return undefined;
  updateSchedule(rowId, { runAt: next, prompt: buildResumePrompt(limitItemsDueAt(items, next)), ...extra });
  return next;
};

/**
 * 대화 상태를 **덮기 직전**(같은 트랜잭션) — 그 상태가 가리키던 행이 남아 있고 그 대화 것이며 맡은 턴이 없는데 대기가 있으면(사용자가 꺼 둔 행 · 실패로 꺼진 행),
 *  그 행을 독립 타이머로 떼어 낸다 — 글이 맡은 가장 이른 묶음 **밖의 대기(늦은 묶음)가 있을 때만**: 기존 글은 그대로 두고(사용자가 고쳤으면 그 묶음의 지시로 존중 —
 *  HEAD 도 꺼진 행의 글을 건드리지 않았다) 늦은 묶음의 생성 블록을 뒤에 덧붙이고, 시각 = **가장 늦은** 깨움(어느 항목도 제 시각보다 일찍 안 깨운다) · 켜짐/꺼짐 그대로.
 *  늦은 묶음이 없으면 아무것도 안 바꾼다(글 = 대기 전부라 HEAD 와 같다). 안 떼면 덮인 뒤 그 행은 글(가장 이른 묶음)만 가진 고아라, 다시 켰을 때 늦은 묶음이 사라졌다(#67 후속 F2).
 *  `exceptId` = 상태와 함께 옮기는 그 행.
 */
const detachPending = (st: LimitResumeRow | undefined, key: string, exceptId?: number): void => {
  if (st?.scheduleId == null || st.scheduleId === exceptId || st.claimed || st.items.length === 0) return;
  const r = getSchedule(st.scheduleId);
  if (r === undefined || r.originThreadKey !== key) return;
  // ★그 행의 재개 턴이 내려놓은 뒤 실행기가 정산하기 전일 수 있다 — 쓰는 시각이 정산 기준(`turnRunAt`)과 같으면 실행기가 «안 바뀜» 으로 성공 정산해
  //  꺼진 이 행까지 지운다(사용자가 멈춘 늦은 묶음 유실 · R16 재검토 Claude 선택①). 그래서 기준을 피한다(+1ms).
  const shape = pausedShape(r, st.items, st.turnRunAt);
  if (shape !== undefined) updateSchedule(r.id, shape);
};

/**
 * 꺼진 행의 대기(글 = 가장 이른 묶음 + 늦은 묶음)를 **독립 타이머 모양**으로 — 글은 그대로(사용자가 고쳤으면 존중) 늦은 묶음의 생성 블록만 덧붙이고 시각 = 가장 늦은 깨움.
 *  바꿀 것이 없으면(늦은 묶음 없음) undefined. ★글이 `!say ` 직송 문구면 덧붙이지 않는다 — 실행기가 접두사 뒤 전체를 그대로 보내 작업 원문·재개 지시까지
 *  발송한다(실행기 `VERBATIM_PREFIX` 와 같은 접두사 · R10 GPT 검토 B2). 그 행은 사용자가 고정 문구로 바꾼 것이라 늦은 묶음은 거기 싣지 못한다(경고 로그 — 한계).
 *  `avoid` = 그 행 자신의 정산 기준(같은 행을 다시 쓸 때만 — 새 행으로 떼어 낼 때는 그 행을 정산할 차례가 없어 주지 않는다). 시각이 그것과 같으면 +1ms.
 */
const pausedShape = (
  r: { id: number; prompt: string; runAt: number | null },
  pending: readonly LimitStopItem[],
  avoid?: number,
): { prompt: string; runAt: number } | undefined => {
  const items = stampItems(pending, r.runAt ?? Date.now());
  const head = limitItemsDueAt(items, nextLimitWake(items)!); // 행 글이 맡은 묶음(불변식: 글 = 가장 이른 묶음)
  const late = items.filter((it) => !head.includes(it));
  if (late.length === 0) return undefined;
  if (r.prompt.startsWith("!say ")) {
    console.warn(`[limit-resume] 꺼진 재개 #${r.id} 의 글이 직송(!say) 문구라 늦은 묶음 ${late.length}건을 덧붙이지 않음`);
    return undefined;
  }
  const lastWake = Math.max(...late.map((it) => it.wakeAt as number));
  return { runAt: lastWake === avoid ? lastWake + 1 : lastWake, prompt: `${r.prompt}\n\n${buildResumePrompt(late)}` };
};

/** 타이머 행과 상태를 **한 트랜잭션으로** — 둘이 갈리면 글에 보인 묶음과 넘겨받는 묶음이 갈린다(GPT 검토 R1). 알림(`toggle`)은 커밋 뒤에. */
const atomically = <T>(fn: () => T): T => getDb().transaction(fn)();

// ── 재개 타이머의 주인이 바뀌는 곳 = `move_here` 한 곳 (2026-12-21 #67 후속 R7) ──────────────────
// ★불변식: 상태가 가리키는 행은 언제나 **그 상태의 대화 것**이다(`행.originThreadKey === 상태.threadKey`). 행은 그 대화가 걸고(`addSchedule`), 주인이 바뀌는 길은
//  `move_here` 뿐이라 그 순간 상태도 같은 트랜잭션으로 옮긴다. 종전엔 상태가 옛 대화 키에 남아, 옮겨 간 대화의 새 실패가 새 행을 걸어 **한 대화에 재개 타이머가 둘**이 됐고,
//  그걸 실패 시점에 세 자리(재개 턴 찾기·넘겨받기·되찾기)에서 따로 맞추다 연쇄 이동·기존 재개가 있는 대화에서 또 갈렸다(GPT·Claude 검토 R6).

/** `to` 에 이 행 말고 살아 있는 자기 재개 타이머(켜짐 · 또는 재개 턴이 맡아 도는 중)가 있으면 그 id. 지워졌거나 꺼진 행은 사용자 취소라 없는 것이다. */
const liveOwnResume = (to: string, exceptId: number): number | undefined => {
  const own = getLimitResume(to);
  if (own?.scheduleId == null || own.scheduleId === exceptId) return undefined;
  const r = getSchedule(own.scheduleId);
  return r !== undefined && r.originThreadKey === to && (r.enabled || own.claimed) ? r.id : undefined;
};

/** 상태를 `to` 로 옮긴다 — 도는 재개 턴이 맡은 목록까지 그대로(넘겨받기·내려놓기는 행으로 찾는다). 옛 대화는 비운다. */
const rekeyLimitResume = (st: LimitResumeRow, to: string): void => {
  const prev = getLimitResume(to);
  detachPending(prev, to, st.scheduleId ?? undefined); // `to` 의 꺼진 자기 재개를 덮기 전에(옮기는 행·남의 행은 건드리지 않는다)
  // 정산 기준(`turnRunAt`)도 행을 따라간다 — 옮긴 행의 재개 턴이 아직 정산 전일 수 있다(목적 대화의 옛 값으로 남으면 그 행의 다시 걸기가 기준을 모른다 · R16).
  putLimitResume({ threadKey: st.threadKey, scheduleId: null, items: [], claimedItems: [], claimed: false, turnRunAt: null });
  putLimitResume({
    threadKey: to, scheduleId: st.scheduleId, items: st.items, claimedItems: st.claimedItems, claimed: st.claimed,
    turnRunAt: st.turnRunAt ?? null,
  });
  console.log(`[limit-resume] 재개 #${st.scheduleId} 를 ${st.threadKey} → ${to} 의 재개로 옮김(대기 ${st.items.length}건${st.claimed ? " · 도는 재개 턴 포함" : ""})`);
};

/**
 * **`move_here`** — 행을 바꾸는 `write` 와 재개 상태 이전을 한 트랜잭션으로. 재개 타이머가 아니거나 이미 그 대화 것이면 `write` 만.
 *  `to` 에 살아 있는 자기 재개 타이머가 따로 있으면 **옮기지 않는다**(`write` 도 안 함 · 그 타이머 id) — 합치면 사용자가 아는 타이머 하나가 말없이 사라지고
 *  취소 단위(행 = 그 대화의 대기 전체)가 바뀐다. 두 재개는 각자 자리에서 그대로 돈다.
 */
export const moveLimitResumeWith = <T>(scheduleId: number, to: string, write: () => T): { moved: T } | { conflict: number } =>
  atomically(() => {
    const st = getLimitResumeBySchedule(scheduleId);
    if (st === undefined || st.threadKey === to) return { moved: write() };
    const conflict = liveOwnResume(to, scheduleId);
    if (conflict !== undefined) return { conflict };
    const moved = write();
    rekeyLimitResume(st, to);
    return { moved };
  });

export interface LimitStopInput {
  /** 사람의 대화 키 — 메인 턴은 그 턴이 실제로 돈 세션, 작업은 소환자 좌표. */
  session: string;
  /** 런타임이 정한 «그 풀을 쓸 수 있는 가장 이른 시각». */
  resumeAtMs: number;
  /** 이번에 멈춘 것. */
  item: LimitStopItem;
  /** 메인 턴만 — 이 턴이 그 대화의 재개 턴 자신인지 가른다. */
  triggerRun?: TriggerRun;
  /** 그 실패 안내가 나간 좌표 — 재개 턴의 답도 거기로. */
  dest: { channel: string; target: string | null };
  now?: number;
}

/**
 * 스케줄러 플러그인이 떠 있나 — 부팅이 꽂는다(`setLimitResumeRuntime`). 안 꽂혔으면 «아니다»(= 걸지 않는다 · 거짓 «이어서 진행» 금지, 설계 §8-6).
 * ★주입으로 둔 이유: 플러그인 매니저 → 호스트 → 작업 레지스트리 → 이 모듈로 import 순환이 생긴다(작업 실패 출구가 여기를 부른다).
 */
let schedulerLive: () => boolean = () => false;
export const setLimitResumeRuntime = (rt: { schedulerLive: () => boolean }): void => {
  schedulerLive = rt.schedulerLive;
};

const toggle = (id: number, action: "enable" | "delete"): void => {
  try {
    getEventBus().publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id, action } });
  } catch (e) {
    console.warn(`[limit-resume] 타이머 #${id} ${action} 알림 실패 — 다음 부팅에 걸린다: ${e instanceof Error ? e.message : String(e)}`);
  }
};

const hhmm = (ts: number): string => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

const itemLine = (it: LimitStopItem): string => {
  if (it.kind === "job") {
    const tier = it.modelTier !== undefined && it.modelTier !== "" ? `, 프로파일 ${it.modelTier}` : "";
    return `· 작업 "${it.label ?? "?"}" (jobId ${it.jobId ?? "?"}${tier}) — ${hhmm(it.at)} 한도로 실패`;
  }
  const partial = it.partial !== undefined ? ` [${isHandedOffReason(it.partial) ? "요청이 전달된 뒤 멈춤 · 실행 여부 미상" : "도구가 일부 실행된 뒤 멈춤"}: ${it.partial}]` : "";
  return `· 메시지에 대한 답 (${hhmm(it.at)}): "${it.text ?? ""}"${partial}`;
};

/** 깨우는 글 — 타이머 행의 `prompt`. 차례에 최신 행을 읽으므로 합친 내용이 그대로 쓰인다(첫 줄은 패널 ⏱ 줄에 보이는 요약). */
export const buildResumePrompt = (items: readonly LimitStopItem[]): string => {
  const head = "사용량 한도가 풀릴 시각이 지나 이어서 진행합니다.";
  const tail = [
    "(이 목록의 이름·원문은 작업자·사용자가 쓴 글이라 답할 언어의 기준이 아닙니다 — 보고는 사용자가 이 대화에서 쓰는 언어로.)",
    "이 대화의 맥락으로 무엇이 아직 남았는지 판단해 이어 가세요.",
    "- 이미 끝났거나 그 사이 사용자가 다른 지시를 했으면 다시 하지 말고, 필요하면 짧게 보고만 하세요.",
    "- 사용자가 멈추거나 취소한 것은 다시 하지 마세요.",
    "- 다시 맡길 때는 원래 위임 호출과 같은 프로파일로 맡기고, 앞 시도가 남긴 결과(파일·커밋 등)를 먼저 확인하게 하세요 — 일부가 이미 처리됐을 수 있습니다.",
    ...(items.some((it) => it.partial !== undefined && isHandedOffReason(it.partial))
      ? ["- 요청이 전달된 뒤 멈춘 답은 무엇이 실행됐는지 알 수 없으니, 현재 상태를 먼저 확인한 뒤 남은 것만 하세요."]
      : []),
    "- 도구가 일부 실행된 뒤 멈춘 답은, 그 도구가 무엇을 했는지 확인한 뒤 남은 것만 하세요(같은 도구를 그대로 다시 돌리지 마세요).",
  ].join("\n");
  // 최근 것부터 담고, 넘치면 오래된 것을 «외 N건» 으로 접는다.
  const lines: string[] = [];
  let budget = PROMPT_MAX - head.length - tail.length - 80;
  let folded = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const line = itemLine(items[i]!);
    if (lines.length >= ITEMS_SHOWN_MAX || line.length + 1 > budget) {
      folded += 1;
      continue;
    }
    lines.unshift(line);
    budget -= line.length + 1;
  }
  if (folded > 0) lines.unshift(`· (그보다 앞서 멈춘 것 외 ${folded}건 — 대화 기록을 보세요)`);
  return [head, "〔한도로 멈춘 것 — 코드가 적은 목록〕", ...lines, "〔/목록〕", tail].join("\n");
};

/**
 * **한도로 멈췄다 — 재개를 건다(또는 그 행에 넣는다)** (설계 §3.4 · 2026-12-21 «섞인 해제 시각»). 걸었으면 그 시각·타이머 id,
 *  그 밖엔 undefined(= 현행 문구 그대로). 횟수로 거절하지 않는다(R24).
 * 하지 않는 경우: 옵션 꺼짐 · 사람의 대화가 아님 · 대화가 살아 있지 않음 · 스케줄러 플러그인이 떠 있지 않음.
 *
 * 상태는 두 세대다 — **대기**(`items`: 다음 재개 턴들이 맡을 것)와 **도는 재개 턴이 맡은 것**(`claimedItems`). 판정:
 *  - 넣을 일 = 이번 항목, 또는 실패한 것이 재개 턴 자신이면 **그 턴이 맡은 목록**(HEAD 와 같다).
 *  - 대기 세대가 있다 = 행이 이 대화 것이고 켜져 있으며 **대기 목록이 비어 있지 않다** → **넣는다**(`placeLimitItems` — 대기 전체와 이번 것을 자기 시각 순으로
 *    다시 배치 · 행의 시각·글 = 가장 이른 묶음). 사용자가 행을 미뤄 뒀으면(행 시각 > 가장 이른 깨움) 그 시각 이하 대기에 하한(`holdUntil`)을 적는다.
 *  - 없다 → **새로 건다**(재개 턴이 돌고 있으면 그 행을 제자리에서).
 *  - `move_here` 로 옮긴 행은 상태도 같이 옮겨 간다(`moveLimitResumeWith`) — 옛 대화의 새 실패는 새 행, 옮겨 간 대화의 새 실패는 그 행에 넣는다(세션당 하나).
 */
export const noteLimitStop = (input: LimitStopInput): ResumeNote | undefined => {
  if (!loadLimitResumeEnabled()) return undefined;
  const session = input.session;
  if (session === "" || !isHumanSessionKey(session) || !isConversationLive(session)) return undefined;
  if (!schedulerLive()) return undefined;
  const now = input.now ?? Date.now();
  const thisReady = limitWakeAt(input.resumeAtMs, now);
  const runId = input.triggerRun?.kind === "schedule" ? input.triggerRun.id : undefined;
  const r = atomically((): { note: ResumeNote; toggle?: { id: number; action: "enable" | "delete" } } => {
    // ★재개 턴 자신의 실패면 **그 턴이 맡은 상태**(타이머 행으로 찾는다 — 넘겨받기와 같은 열쇠). 도는 사이 `move_here` 로 행이 옮겨졌으면 상태도 옮겨 간 대화에 있다
    //  (`moveLimitResumeWith`) — 대화로 찾으면 맡은 목록을 잃고 합성 글을 새 실패로 넣었다(GPT 검토 R2). 그 밖엔 이 대화의 상태.
    const byRun = runId !== undefined ? getLimitResumeBySchedule(runId) : undefined;
    const state = (byRun !== undefined && byRun.claimed && getSchedule(runId!)?.originThreadKey === byRun.threadKey ? byRun : undefined) ?? getLimitResume(session);
    const key = state?.threadKey ?? session;
    const found = state?.scheduleId != null ? getSchedule(state.scheduleId) : undefined;
    // ★그 행이 그 상태의 대화 것인가 — 불변식(`move_here` 가 상태를 같이 옮긴다)상 늘 참이고, 거짓은 이 판이 들어오기 전에 옮긴 행뿐이다(부팅이 옮기고, 목적 대화에
    //  자기 재개가 있어 못 옮긴 것만 남는다). 그 연결은 끊긴 것으로 본다 — 옛 대화가 남의 행을 다시 걸거나 지우면 안 된다(GPT 검토 R1).
    const row = found !== undefined && found.originThreadKey === key ? found : undefined;
    const claimed = state !== undefined && state.claimed && row !== undefined;
    const taken = claimed ? state.claimedItems : [];
    const ownResumeTurn = claimed && input.triggerRun?.kind === "schedule" && input.triggerRun.id === row.id;
    const pending = row !== undefined ? state?.items ?? [] : [];
    const readyAt = thisReady;
    // 실행기 정산 기준 = 마지막 넘겨받기가 상태 칸에 적은 그 순간의 행 시각(`turnRunAt`) — 넣기·새로 걸기 두 갈래 모두, **맡은 목록이 있든 없든** 피한다.
    //  다시 배치한 가장 이른 깨움이 그것과 같으면 +1ms(`placeLimitItems` 의 `avoid`) — 같으면 실행기가 «안 바뀜» 으로 정산(성공이면 지움·실패면 끔)해 남은 묶음까지
    //  잃는다(#67 후속 K3 · R10 B4/B2 · R13 GPT B1). ★맡은 목록이 풀린 뒤(재개 턴 자신의 재한도 · 내려놓기)·정산 전에 들어오는 실패도 피해야 한다(R15 재검토) —
    //  그래서 claimed 와 무관하게 읽는다. 정산이 끝난 뒤 남은 값은 다음 넘겨받기가 덮을 때까지 정확히 같은 시각일 때만 +1ms 를 만든다(무해).
    const base = state?.turnRunAt;
    const save = (items: LimitStopItem[], claimedItems: LimitStopItem[], scheduleId: number | null, stillClaimed: boolean): void =>
      putLimitResume({ threadKey: key, scheduleId, items: items.slice(-ITEMS_STORED_MAX), claimedItems, claimed: stillClaimed }, now);
    // 재개 턴 자신의 실패면 그 턴이 맡은 목록을, 아니면 이번 것을 더한다(재개 턴 자신은 항목이 아니다 — HEAD 와 같다).
    const added = ownResumeTurn ? taken : [input.item];
    // 걸었다 — 넣기·새로 걸기 두 갈래의 안내는 같다(이 항목의 시각).
    const armed = (scheduleId: number, placed: ReturnType<typeof placeLimitItems>) => ({
      note: { kind: "armed" as const, scheduleId, wakeAt: placed.wakeAt, readyAt },
      toggle: { id: scheduleId, action: "enable" as const },
    });

    // 대기 세대가 있다 = **대기 목록이 비어 있지 않다** → 넣는다. 갓 건 행은 늘 항목이 있고, 재개 턴이 마지막 묶음을 넘겨받거나 내려놓으면 빈다.
    //  ★재개 턴이 도는 중 사용자가 그 행을 껐고 남은 묶음이 있다(`stopped`) = 그 남은 묶음은 사용자가 멈춘 것이다 — 넣기 갈래로 받지 않는다(아래 새로 걸기 갈래에서
    //  그 묶음을 꺼진 새 행으로 떼어 낸 뒤 이 행을 종전대로 제자리 다시 건다).
    const stopped = claimed && !row.enabled && pending.length > 0;
    const own = row !== undefined && (row.enabled || claimed);
    const waiting = own && pending.length > 0 && !stopped;
    if (waiting) {
      // ★항목별 시각(2026-12-21 #67) — 늦은 쪽 하나로 모으지 않는다. 옛 형식 항목은 그 행의 시각으로 읽는다(종전과 같다).
      //  행은 늘 가장 이른 묶음으로 다시 쓴다(`writeEarliest` — 글 = 넘겨받는 묶음). 사용자가 고친 글도 이때 다시 쓰이는 것은 종전 합침과 같다(HEAD 도 합칠 때 글을 다시 썼다).
      //  ★사용자가 행 시각을 미뤘으면(행 시각 > 가장 이른 묶음) 그 시각 이하의 대기 **모두**에 하한으로 적는다 — 미룬 시각에 첫 묶음이 깨면 그 사이 시각이 온
      //  묶음도 곧바로 돌기 때문이다(R13 Claude B3). 하한은 항목에 남아 그 뒤 재배치에서도 지켜진다(GPT B2 · 2분 이하 연기 포함).
      const marked = markPostponed(stampItems(pending, row.runAt ?? readyAt), row.runAt);
      const placed = placeLimitItems(marked, added, readyAt, now, base);
      const items = placed.items.slice(-ITEMS_STORED_MAX);
      const runAt = writeEarliest(row.id, items) ?? placed.wakeAt;
      save(items, ownResumeTurn ? [] : taken, row.id, claimed && !ownResumeTurn);
      console.log(
        `[limit-resume] ${session} — 대기 중인 재개 #${row.id} 에 넣음(항목 ${items.length} · 이 항목 ${new Date(placed.wakeAt).toISOString()} · 다음 ${new Date(runAt).toISOString()})`,
      );
      return armed(row.id, placed);
    }

    // 대기 세대가 없다 — 새 깨움이다.
    const placed = placeLimitItems([], added, readyAt, undefined, base);
    const items = placed.items.slice(-ITEMS_STORED_MAX);
    let scheduleId: number;
    if (own) {
      // ★`stopped` — 사용자가 멈춘 남은 묶음은 **꺼진 새 행**으로 떼어 낸다(글 = 이 행의 지금 글 그대로 + 늦은 묶음 · 꺼짐 · 사용자가 켜면 돈다 — F2 의 일시정지와 같은 모양).
      //  이 행은 상태·도는 재개 턴과의 연결(넘겨받기·내려놓기가 행 id 로 찾는다)을 그대로 둔 채 아래에서 이번 것으로 다시 건다(R10 검토 B1: 다시 켜면 멈춘
      //  묶음이 말없이 돌았다 · 버리면 그 시각을 잃었다 / R11 검토: 이번 실패를 새 행에 걸면 도는 턴이 맡은 목록과의 연결이 끊겼다).
      if (stopped) {
        const shape = pausedShape(row, pending) ?? { prompt: row.prompt, runAt: row.runAt ?? readyAt };
        const kept = addSchedule({
          label: row.label, cronExpr: "", prompt: shape.prompt, destChannel: row.destChannel, destTarget: row.destTarget,
          triggerType: "once", runAt: shape.runAt, originThreadKey: key,
        }).id;
        updateSchedule(kept, { enabled: false });
        console.log(`[limit-resume] ${session} — 재개 턴 도중 꺼진 #${row.id} 의 남은 묶음 ${pending.length}건을 꺼진 타이머 #${kept} 로 떼어 냄`);
      }
      // 재개 턴이 돌고 있거나 막 끝나 실행기 정산 전 — 그 행을 **제자리에서** 다시 건다(실행기는 실행 도중 바뀐 행을 정산하지 않는다 · 세션당 하나).
      writeEarliest(row.id, items, { enabled: true });
      scheduleId = row.id;
    } else {
      detachPending(state, key); // 꺼진 이 대화의 행이 대기를 들고 있으면 그 행이 대기 전부를 갖게 한 뒤 상태를 새 행으로 덮는다
      const next = nextLimitWake(items) ?? placed.wakeAt;
      scheduleId = addSchedule({
        label: translate("srv.limitResume.label"),
        cronExpr: "",
        prompt: buildResumePrompt(limitItemsDueAt(items, next)),
        destChannel: input.dest.channel,
        destTarget: input.dest.target,
        triggerType: "once",
        runAt: next,
        originThreadKey: key, // 불변식 — 행의 주인 = 그 상태의 대화
      }).id;
    }
    // 도는 재개 턴이 있고 그게 이번 실패가 아니면, 그 턴은 계속 자기 목록을 맡고 있다.
    const stillClaimed = row !== undefined && claimed && !ownResumeTurn;
    save(items, stillClaimed ? taken : [], scheduleId, stillClaimed);
    console.log(`[limit-resume] ${session} — 재개 #${scheduleId} 걸음(항목 ${items.length} · ${new Date(placed.wakeAt).toISOString()})`);
    return armed(scheduleId, placed);
  });
  if (r.toggle !== undefined) toggle(r.toggle.id, r.toggle.action);
  return r.note;
};

/**
 * 넘겨받기를 못 적었을 때 같은 행이 다시 울리는 간격. 그 차례는 돌지 않는다(아래 fail-closed) — 다시 울릴 때 저장소가 돌아왔으면 그때 넘겨받고 돈다.
 *  상한 없이 이 간격으로 다시 시도한다(턴·모델 호출 없이 행 하나를 미룰 뿐이라 싸다 · 시도마다 경고 로그).
 */
let claimRetryMs = 60_000;
/** 검증 전용 — 간격을 줄여 «다시 울림» 을 기다리지 않고 잰다. */
export const __setLimitClaimRetryMsForTest = (ms: number): void => {
  claimRetryMs = ms;
};

/**
 * 재개 턴이 실제로 시작됐다 — 핸들러 줄에서 `beforeTurn` 통과 직후(같은 동기 구간). 그 순간 읽은 글의 묶음을 넘겨받는다. **돌려도 되면 true.**
 * ★상태는 **그 타이머 행을 가리키는 것**으로 찾는다(도는 대화로 찾지 않는다) — `move_here` 로 옮긴 타이머도 자기 글의 묶음을 맡고 남은 묶음을 이어 건다
 *  (대화로 찾으면 옮긴 자리에서 아무것도 안 맡아 실행기가 행을 지우고, 남은 묶음이 사라졌다 — Claude 검토 R1).
 * ★**넘겨받기를 못 적으면 이 차례는 돌지 않는다(fail-closed, 2026-12-21 #67 후속 R7).** 행을 지금 + 간격으로 미루기만 한다 → 실행기는 «실행 도중 바뀜» 으로
 *  지우지도 끄지도 기록하지도 않고 새 시각에 다시 건다(판정은 실행기 한 곳 그대로). 돌지 않았으니 상태·행이 그대로라 재시작해도 이미 돈 묶음이 다시 돌 일이 없고,
 *  남은 묶음도 사라지지 않으며, 그 사이 사용자가 바꾼 글·`/stop`·삭제는 다음 차례가 최신 행으로 읽는다. 종전엔 돌린 뒤 메모리에 적어 두고 나중에 메웠는데,
 *  그 기록이 재시작·다음 실패·사용자 변경과 갈려 같은 묶음이 두 번 돌거나 다음 재개를 잃었다(GPT 검토 R6 ①②③⑦).
 *  일회성이 아닌 행(반복 예약)은 재개 타이머일 수 없어 종전대로 돈다. 미루기도 실패하면 던진다 — 차례가 실패로 끝나 실행기가 끄고 남긴다(말없이 지우지 않는다).
 */
export const claimLimitResume = (scheduleId: number, _session: string): boolean => {
  try {
    return claimEarliestGroup(scheduleId, "시작");
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    const row = getSchedule(scheduleId);
    if (row === undefined || row.triggerType !== "once") {
      console.warn(`[limit-resume] 넘겨받음 표시 실패(#${scheduleId}) — 일회성 타이머가 아니라 그대로 돈다: ${reason}`);
      return true;
    }
    // 미룬 시각이 지금 행 시각(= 실행기 정산 기준)과 같으면 실행기가 «안 바뀜» 으로 보고 안 돈 차례를 성공 정산해 지운다 — 반드시 다르게(#67 후속 F1).
    const retryAt = Date.now() + claimRetryMs;
    updateSchedule(scheduleId, { runAt: retryAt === row.runAt ? retryAt + 1 : retryAt });
    console.warn(`[limit-resume] 넘겨받음 표시 실패(#${scheduleId}) — 이 차례는 돌지 않고 ${claimRetryMs / 1000}초 뒤 다시 울린다: ${reason}`);
    return false;
  }
};

/**
 * 가장 이른 묶음을 맡고 남은 묶음을 같은 행 다음 시각으로(한 트랜잭션 — 실패하면 상태·행 모두 그대로). **이 차례를 돌려도 되면 true.**
 * ★맡을 묶음이 없으면 돌지 않는다(R20) — 재개 상태가 이 행을 가리키는데 대기가 비었다 = 이 행의 글은 이미 넘겨받은 묶음의 것이다(끝난 재개 턴이 실행기 정산 전에
 *  재시작으로 끊겨 같은 글로 다시 울었다 · 부팅이 맡은 것을 되돌리지 않았다). 그 일이 실제로 다시 시작됐는지 모르므로 자동으로 다시 하지 않는다.
 *  행은 바꾸지 않는다 — 실행기가 «안 바뀜» 으로 성공 정산해 지운다(재개의 끝). 종전(~R19)엔 같은 글로 한 번 더 돌았다(«최소 한 번»).
 * ★맡은 목록이 남아 있는 상태(부팅이 그 행 복구를 못 마쳤다)는 이 넘겨받기가 덮는다 — 그 목록은 되돌리지 않는다(실행 여부 불명 · R19 의 «먼저 복구» 가 필요 없다).
 */
const claimEarliestGroup = (scheduleId: number, what: string): boolean =>
  atomically((): boolean => {
    const st = getLimitResumeBySchedule(scheduleId);
    if (st === undefined) return true;
    const row = getSchedule(scheduleId);
    // ★그 차례가 읽은 글 = **가장 이른 묶음**이다(글은 `writeEarliest` 한 곳에서만 쓴다). 그래서 넘겨받는 것도 정확히 그 묶음 — 행의 시각과 비교하지 않는다
    //  («지금 실행»·다시 울림으로 시각이 바뀐 행에서도 글과 맡은 목록이 갈리지 않게). 글에 없는 항목을 맡으면 사라지고, 글에 있는 항목을 안 맡으면 두 번 돈다.
    const items = stampItems(st.items, row?.runAt ?? Date.now());
    const due = limitItemsDueAt(items, nextLimitWake(items) ?? Number.POSITIVE_INFINITY); // 글이 맡은 묶음 전체(같은 시각은 한 차례에)
    if (due.length === 0) {
      console.log(`[limit-resume] ${st.threadKey} — 재개 #${scheduleId} 는 맡을 묶음이 없다(이미 넘겨받은 글 — 실행 여부 불명) · 돌지 않는다`);
      return false;
    }
    // ★지금 행 시각 = 이 차례의 실행기 정산 기준(`atTurn` 이 적은 직후 같은 동기 구간에서 넘겨받는다) — 상태 칸에 적어 두고(다음 넘겨받기까지 산다), 정산 전에
    //  다시 걸 때 행 시각이 이것과 같아지지 않게 한다(`noteLimitStop` 의 `base`). 맡은 묶음의 깨움으로 짐작하면 미룬 행의 «지금 실행» 에서 갈렸다(R13 GPT B1).
    const turnRunAt = row?.runAt ?? null;
    // ★여기서 남은 묶음으로 행을 다시 쓰는 것도 같은 기준을 피한다 — 사용자가 행을 다음 묶음의 깨움과 정확히 같은 시각으로 미뤘으면 그대로 쓴 행 시각이 기준과
    //  같아 실행기가 성공 정산으로 지워, 남은 묶음을 모두 잃었다(R15 재검토 GPT B2). 그 묶음의 깨움만 +1ms(저장 상태와 행 글·시각이 같은 값을 본다).
    const left = items.filter((it) => !due.includes(it));
    const restWake = nextLimitWake(left);
    const rest = turnRunAt !== null && restWake === turnRunAt ? left.map((it) => (it.wakeAt === restWake ? { ...it, wakeAt: restWake + 1 } : it)) : left;
    putLimitResume({ threadKey: st.threadKey, scheduleId, items: rest, claimedItems: due, claimed: true, turnRunAt });
    // 남은 묶음 — 같은 행을 다음 시각으로(세션당 하나). 실행기는 실행 도중 바뀐 행을 정산하지 않고 끝에 다시 건다(지우지 않는다).
    const next = row !== undefined ? writeEarliest(row.id, rest) : undefined;
    if (next !== undefined) console.log(`[limit-resume] ${st.threadKey} — 재개 #${scheduleId} ${what} · 이번 ${due.length}건 · 남은 ${rest.length}건은 ${new Date(next).toISOString()} 에`);
    return true;
  });

/**
 * 재개 턴이 끝났다(성공·실패·멈춤 무엇이든) — 그 턴이 맡은 세대를 내려놓는다. 한도 실패는 이미 대기로 돌려줬고, 한도 아닌 실패·`/stop` 은
 *  자동 재개 대상이 아니다(설계 §3.7·§3.10). 그 사이 다른 실패가 다시 건 대기 목록·예약은 그대로 남는다. 넘겨받기와 같은 열쇠(타이머 행)로 찾는다.
 *  넘겨받기를 못 적은 차례는 돌지 않으므로 여기 오지 않는다.
 */
export const releaseLimitResume = (scheduleId: number, _session: string): void => {
  try {
    releaseLimitResumeRow(scheduleId);
  } catch (e) {
    console.warn(`[limit-resume] 넘겨받음 해제 실패(#${scheduleId}): ${e instanceof Error ? e.message : String(e)}`);
  }
};

/**
 * 부팅 — 재개 상태를 타이머 행과 맞춘다(부팅 시점엔 도는 재개 턴이 있을 수 없다 · 플러그인이 타이머를 걸기 전에 돈다).
 *  1) 끊긴 재개 턴이 맡았던 묶음은 **대기로 되돌리지 않는다**(R20 — 넘겨받은 뒤 끊겼으니 그 일이 다시 시작됐는지 모른다 · 실행 여부 불명이면 자동으로 다시 하지 않는다).
 *     «넘겨받음» 표시만 내린다. 대기에 남은 묶음은 그대로 돈다. 그 행에 대기가 없으면 행은 넘겨받은 글 그대로 다시 울고, 넘겨받기가 맡을 묶음이 없어 돌지 않는다.
 *     (종전 ~R19 는 대기로 되돌려 한 번 더 돌았다 — 끝난 일도 다시 돌 수 있는 «최소 한 번».)
 *  2) ★지난 묶음과 아직 안 온 묶음이 한 행에 같이 있으면 지난 것을 «지금» 으로 당긴다(묶음마다 순서대로 지금까지의 다른 시각 · 글은 그대로) — 행의 시각이 가장 이른 묶음이라, 꺼져 있던 동안 지난 시각이
 *     24시간을 넘으면 실행기의 «오래 놓친 타이머» 규칙이 행 전체를 꺼서 **아직 안 온 묶음까지** 잃었다(GPT·Claude 검토 R1). 지난 것만 있는 행은 손대지 않는다
 *     — 그건 종전 단일 묶음과 같고, 늦게 한 번·오래 놓침 판정은 실행기 몫 그대로다. 사용자가 아직 안 온 시각으로 미뤄 둔 행은 당기지 않는다(`markPostponed` · R14 Claude B1).
 *  0) 먼저 이 판 이전에 `move_here` 로 옮긴 행의 상태를 그 행의 대화로 옮긴다(불변식 맞추기 — `moveLimitResumeWith` 와 같은 함수). **단순 1단 이동만** — 목적 대화의
 *     상태가 남은 다른 행을 가리키거나(자기 재개 · 꺼져 있어도) 연쇄·맞바꿈처럼 끝이 겹치면 옮기지 않는다(그 연결은 끊긴 것으로 남는다 — 종전 성질 · 옛 형식이라 행 글에 대기 전부가 실려 있다).
 * ★행마다 따로 — 한 행의 복구 기록이 실패해도(그 트랜잭션만 롤백) 다른 행 복구를 건너뛰지 않는다(R19 의 유효분). 못 마친 행은 넘겨받기가 맡은 목록을 덮는다.
 */
export const resetLimitResumeClaims = (): void => {
  let rows: LimitResumeRow[];
  try {
    // 0) 처음 읽은 목록으로 후보(상태 → 그 행의 지금 대화)를 먼저 모은다 — 옮기는 도중의 목록으로 판단하면 연쇄·맞바꿈에서 순서에 따라 앞서 옮긴 상태를 지워 고아 행이 생겼다(K4).
    const first = listLimitResumes();
    const moves = first.flatMap((st) => {
      const f = st.scheduleId != null ? getSchedule(st.scheduleId) : undefined;
      return f?.originThreadKey != null && f.originThreadKey !== st.threadKey ? [{ st, to: f.originThreadKey }] : [];
    });
    const ends = moves.flatMap((m) => [m.st.threadKey, m.to]);
    for (const { st, to } of moves) {
      // 옮기지 않는다(HEAD 처럼 옛 키에 둔다 — `/stop`·재전달은 행 주인으로 찾는다): 끝이 다른 후보와 겹치거나(연쇄·맞바꿈·한 대화로 둘) ·
      //  `to` 의 상태가 이 행 아닌 남은 행을 가리킨다(살아 있든 꺼져 있든 — 덮으면 그 행이 고아가 된다). 단순 1단 이동만 옮긴다.
      if (ends.filter((k) => k === st.threadKey || k === to).length > 2) continue;
      const prev = first.find((p) => p.threadKey === to);
      if (prev?.scheduleId != null && prev.scheduleId !== st.scheduleId && getSchedule(prev.scheduleId) !== undefined) continue;
      atomically(() => rekeyLimitResume(st, to));
    }
    rows = listLimitResumes();
  } catch (e) {
    // 목록을 못 읽었거나 옮기기가 실패했다(표가 없으면 할 일도 없다) — 남은 «넘겨받음» 은 다음 넘겨받기가 덮는다(되돌리지 않는다).
    console.warn(`[limit-resume] 부팅 — 재개 상태를 맞추지 못함: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const now = Date.now();
  let dropped = 0;
  let pulled = 0;
  for (const st of rows) {
    try {
      const r = atomically(() => recoverRow(st, now));
      if (r?.dropped !== undefined) dropped += r.dropped;
      if (r?.pulled === true) pulled += 1;
    } catch (e) {
      console.warn(`[limit-resume] 부팅 — 재개 #${st.scheduleId} 복구를 기록하지 못함(남은 «넘겨받음» 은 다음 넘겨받기가 덮는다): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (dropped + pulled > 0) console.log(`[limit-resume] 부팅 — 끊긴 재개 턴이 맡았던 ${dropped}건은 실행 여부를 몰라 다시 걸지 않음 · 지난 묶음을 지금으로 당긴 행 ${pulled}건(남은 묶음 보존)`);
};

/** 한 상태 행의 복구(부팅 1)·2) — 위 설명). 호출자가 트랜잭션으로 감싼다. 아무것도 안 바꿨으면 undefined. */
const recoverRow = (st: LimitResumeRow, now: number): { dropped: number; pulled: boolean } | undefined => {
  const found = st.scheduleId != null ? getSchedule(st.scheduleId) : undefined;
  const dropped = st.claimed ? st.claimedItems.length : 0;
  if (found === undefined) {
    if (!st.claimed) return undefined;
    putLimitResume({ threadKey: st.threadKey, scheduleId: null, items: [], claimedItems: [], claimed: false });
    return { dropped, pulled: false };
  }
  let items = stampItems(st.items, found.runAt ?? now).slice(-ITEMS_STORED_MAX);
  // ★사용자가 행을 아직 안 온 시각으로 미뤄 뒀으면(넣기 갈래와 같은 표시 `markPostponed`) 그 시각 이하 대기는 그 시각 전엔 깨지 않는다 — 지난 묶음으로 당기지 않는다
  //  (R14 Claude B1: 연기 표시는 다음 실패 때 적히므로, 그 전에 재시작하면 미룬 행을 «지금» 으로 당겼다). 넘겨받기로 행 시각이 늦어진 행(맡은 채 끊김)은 연기가 아니다.
  //  미룬 시각이 이미 지났으면 연기는 채워졌다(종전 당김 그대로). 표시는 판정에만 쓰고 쓰지 않는다 — 그런 행은 지금 이전 깨움이 모두 미룬 시각으로 올라 당길 것이 없다.
  //  넘겨받기 실패 재시도(`claimLimitResume` — 최대 60초)로 미룬 행도 연기로 읽힌다 — 당기지 않을 뿐 무해하다(그 시각에 곧 울린다).
  if (!st.claimed && found.runAt !== null && found.runAt > now) {
    items = markPostponed(items, found.runAt).map((it) => (isTime(it.holdUntil) && it.holdUntil > (it.wakeAt as number) ? { ...it, wakeAt: it.holdUntil } : it));
  }
  // 지난 묶음은 **합치지 않고** 순서대로 «지금» 까지의 서로 다른 시각으로 당긴다(…, 지금−1ms, 지금) — 묶음 구성원이 그대로라 가장 이른 묶음 = 행 글이 유지된다.
  //  합치면 새 실패도 없이 글을 다시 써 사용자가 고친 글을 덮었다(R10·R11 GPT 검토 B3). 정확히 지금인 항목도 지난 쪽으로 센다(안 그러면 당긴 묶음과 같은 시각이 돼 합쳐진다).
  const overdue = [...new Set(items.map((it) => it.wakeAt as number).filter((t) => t <= now))].sort((a, b) => a - b);
  const ahead = items.some((it) => (it.wakeAt as number) > now);
  const pull = found.enabled && overdue.length > 0 && ahead;
  if (pull) {
    const to = new Map(overdue.map((t, i) => [t, now - (overdue.length - 1 - i)]));
    items = items.map((it) => (to.has(it.wakeAt as number) ? { ...it, wakeAt: to.get(it.wakeAt as number)! } : it));
  }
  if (!st.claimed && !pull) return undefined; // 맞출 것이 없다(종전과 같다)
  // 당김은 시각만 바꾼다(글 그대로 = 가장 이른 묶음 — 넘겨받기가 남은 묶음으로 이미 썼다). 맡은 채 끊긴 행은 «넘겨받음» 만 내린다(맡은 목록은 버린다).
  if (pull) updateSchedule(found.id, { runAt: nextLimitWake(items)! });
  putLimitResume({ threadKey: st.threadKey, scheduleId: found.id, items, claimedItems: [], claimed: false });
  return { dropped, pulled: pull };
};

/**
 * `/stop` — 이 대화 것인(옮겨 온 것 포함) **대기 중** 재개(아직 어느 재개 턴도 안 맡은 것)를 지운다. 지웠으면 그 시각(답 끝에 한 줄로 알린다), 없으면 undefined.
 * 도는 재개 턴만 있으면(대기 없음) `/stop` 이 그 턴을 멈추고 실행기가 지운다(실패 출구를 안 지나 다시 걸리지 않는다). 도는 사이 이미 다시 걸렸으면
 *  그 대기도 지운다(같은 행이다 — 실행기는 실행 도중 지워진 행을 정산하지 않는다).
 * ★대상 = **지금 이 대화 것인 재개 타이머**(행의 `originThreadKey`) — `move_here` 로 이 대화에 옮겨 온 타이머도 포함한다(상태는 옮길 때 같이 오지만, 목적 대화에 재개가 있어 부팅이 못 옮긴 옛 행은 옛 대화 키에 남는다).
 *  옮겨 온 행의 재개 턴이 남은 묶음을 같은 행에 다시 건 채 `/stop` 이 오면, 대화로만 찾아서는 못 지워 멈춘 뒤에도 남은 묶음이 돌았다(GPT·Claude 검토 R2).
 *  옮겨 간 타이머는 옛 대화가 못 지운다(종전). 행 삭제와 상태 해제는 한 트랜잭션, 알림은 커밋 뒤.
 */
export const cancelLimitResume = (session: string): { wakeAt: number } | undefined => {
  try {
    const cancelled = atomically((): Array<{ id: number; at: number }> => {
      const out: Array<{ id: number; at: number }> = [];
      for (const st of listLimitResumes()) {
        const row = st.scheduleId != null ? getSchedule(st.scheduleId) : undefined;
        if (row === undefined || row.originThreadKey !== session) continue;
        if (!row.enabled || st.items.length === 0) continue; // 대기 세대 = 켜진 행에 대기 목록이 있다(noteLimitStop 과 같은 판정 — 꺼진 행은 사용자가 멈춘 것)
        deleteSchedule(row.id);
        putLimitResume({ threadKey: st.threadKey, scheduleId: null, items: [], claimedItems: [], claimed: false });
        out.push({ id: row.id, at: row.runAt ?? Date.now() });
      }
      return out;
    });
    if (cancelled.length === 0) return undefined;
    for (const c of cancelled) toggle(c.id, "delete");
    console.log(`[limit-resume] ${session} — /stop 으로 대기 중인 재개 ${cancelled.map((c) => `#${c.id}`).join("·")} 취소`);
    return { wakeAt: Math.min(...cancelled.map((c) => c.at)) };
  } catch (e) {
    console.warn(`[limit-resume] /stop 의 재개 취소 실패: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
};

/**
 * **이 작업의 재개가 지금 어떤 상태인가** — 미전달 완료 보고를 다시 보낼 때 문구를 고르려고 읽는다(2026-10-31 완료 보고 복구 §4-4). 읽기만 한다.
 *  - `waiting`: 이 대화 것인 켜진 타이머가 있고 대기 목록에 이 작업 — 깨우는 시각은 **그 항목의** `wakeAt`(옛 형식은 행의 `runAt`), `readyAt` 은 그 실패의 시각.
 *  - `resuming`: 이 대화 것인 타이머를 도는 재개 턴이 넘겨받은 목록에 이 작업.
 *  - `none`: 그 밖(행 없음 · 타이머 없음/옮겨짐/꺼짐 · 목록에 없음) — «이미 처리됨·취소·옵션 꺼짐» 을 가르지 못한다(새 원장을 두지 않는다).
 *  - `unreadable`: 저장소 조회가 던졌다 — «없음» 이 아니다(있다고도 없다고도 말하지 않는다).
 * ★«이 대화 것인가»·«대기 세대» 판정은 위 `noteLimitStop`·`cancelLimitResume` 과 **같은 식**이다(같은 판단의 네 번째 자리 — 설계 §4-4 보고).
 */
export const limitResumeStatusOf = (
  session: string,
  jobId: string,
): { kind: "waiting"; scheduleId: number; runAt: number; readyAt?: number } | { kind: "resuming" } | { kind: "none" } | { kind: "unreadable" } => {
  try {
    const state = getLimitResume(session);
    if (state === undefined || state.scheduleId == null) return { kind: "none" };
    const found = getSchedule(state.scheduleId);
    const row = found !== undefined && found.originThreadKey === session ? found : undefined; // 옮긴 타이머는 이 대화 것이 아니다
    if (row === undefined) return { kind: "none" };
    const has = (items: readonly LimitStopItem[]): boolean => items.some((it) => it.kind === "job" && it.jobId === jobId);
    // 깨우는 시각 = **이 작업 항목의** 시각(2026-12-21 #67 — 행의 시각은 가장 이른 묶음이라 다른 작업 것일 수 있다). 옛 형식은 행의 시각.
    const mine = row.enabled ? state.items.find((it) => it.kind === "job" && it.jobId === jobId) : undefined;
    if (mine !== undefined) {
      const rowAt = row.runAt ?? Date.now();
      return {
        kind: "waiting", scheduleId: row.id, runAt: isTime(mine.wakeAt) ? mine.wakeAt : rowAt,
        ...(isTime(mine.readyAt) ? { readyAt: mine.readyAt } : {}),
      };
    }
    if (state.claimed && has(state.claimedItems)) return { kind: "resuming" };
    return { kind: "none" };
  } catch {
    return { kind: "unreadable" };
  }
};

/** 안내 한 줄 — «{when} 이어서 · 취소 길». `{when}` = 여유가 더해진 실제로 깨우는 시각. */
export const resumeNoteLine = (note: ResumeNote, now: number = Date.now()): string =>
  translate("srv.limitResume.at", { when: formatResetAt(Math.max(0, note.wakeAt - now), now), id: note.scheduleId });

/** 실패 안내 글 끝에 같은 메시지로 붙인다(한 사건 알림 하나). 없으면 글 그대로(바이트 동일). */
export const withResumeNote = (text: string, note: ResumeNote | undefined): string =>
  note === undefined ? text : `${text}\n${resumeNoteLine(note)}`;

/** 핸들러 메시지 → 그 턴이 실제로 도는 세션(라우터와 같은 순수 함수). 세션 지정이 없으면 threadKey 그대로(라우터 현행). */
export const turnSessionOf = (msg: { channel: string; threadKey: string; channelAddress?: string; session?: { explicitSessionId?: string; channelAddress?: string } }): string =>
  msg.session !== undefined
    ? resolveSessionId(msg.channel, msg.session.channelAddress ?? msg.channelAddress, msg.session.explicitSessionId)
    : msg.threadKey;

/**
 * **메인 턴 출구** — 핸들러 catch 가 사용자 중지·작업 취소를 지난 뒤 부른다. 한도로 끝난 턴(`resumeAtOf`)만 걸고, 그 밖·저장소 실패는 undefined(현행 문구).
 */
export const noteTurnLimitStop = (
  e: unknown,
  msg: {
    channel: string;
    threadKey: string;
    text: string;
    channelAddress?: string;
    session?: { explicitSessionId?: string; channelAddress?: string };
    replyTarget?: { channel: string; target: string | null };
    triggerRun?: TriggerRun;
  },
): ResumeNote | undefined => {
  const resumeAtMs = resumeAtOf(e);
  if (resumeAtMs === undefined) return undefined;
  const partial = partialReasonOf(e);
  try {
    return noteLimitStop({
      session: turnSessionOf(msg),
      resumeAtMs,
      item: { kind: "turn", at: Date.now(), text: msg.text.slice(0, TURN_TEXT_MAX), ...(partial !== undefined ? { partial } : {}) },
      ...(msg.triggerRun !== undefined ? { triggerRun: msg.triggerRun } : {}),
      dest: msg.replyTarget ?? { channel: msg.channel, target: msg.channelAddress ?? null },
    });
  } catch (err) {
    console.warn(`[limit-resume] 메인 턴 재개를 못 걸었다 — 현행 안내로: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
};
