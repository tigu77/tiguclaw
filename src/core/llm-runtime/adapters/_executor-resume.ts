/**
 * **외부 실행기의 상대 대화를 이어 써도 되는가** (2026-12-24, `docs/decisions/2026-12-24-executor-session-reuse.md`).
 *
 * ★기준은 우리 기록 하나다. 상대 대화는 언제든 버릴 수 있는 캐시라, 상대가 아는 내용이 우리 기록과 **정확히 같다고 확인될 때만** 잇고
 *  다르거나 모르면 새 대화에 전부 보낸다. 자동 요약은 원문 행을 바꾸지 않으므로 끊지 않는다 — 그래서 요약이 아니라 원문 행으로 대조한다.
 * ★메모리에만 둔다. 재시작하면 첫 메시지가 새 대화일 뿐 기억은 우리 기록에서 이어진다.
 */
import { createHash } from "node:crypto";
import type { ChannelName } from "../../../channels/types.js";
import { apiTurnRowIds, loadThreadHistoryWithIds } from "../../../store/memory.js";
import type { Executor, ExecutorResult } from "../executor-registry.js";

/** 캐시가 남아 있는 것을 확인한 쉬는 시간 안이다. 지나면 커진 상대 대화를 통째로 새 입력으로 내게 된다. */
const KEEP_MS = 45 * 60_000;
const MAX_HELD = 200;
/** 처음 연 때보다 이만큼 커지면 줄여서 새로 여는 쪽으로 바꾼다 — 캐시된 입력도 공짜가 아니다(측정과 식은 설계 문서). */
const MAX_GROWTH = 3;
const MAX_CONTEXT_TOKENS = 200_000;

/** 이어 쓸 수 있는 조건이 되는 이 턴의 구성 — 하나라도 다르면 새 대화다. 이름은 로그에 나온다. */
export type ResumeSetup = Record<"모델" | "추론 강도" | "작업 폴더" | "지침" | "도구 목록" | "메모리", string>;

export interface HeldConversation {
  readonly ticket: string;
  readonly executor: Executor;
  readonly setup: ResumeSetup;
  /** 상대 대화를 처음 열 때 요약에 접혀 있던 마지막 행 — 그 뒤 원문은 상대가 전부 받았다. */
  readonly after: number;
  /** 마지막 턴을 **시작할 때** 그 뒤에 있던 행들의 해시. */
  readonly rows: string;
  /** 마지막 턴이 저장된 번호 — 그 턴의 두 행이 바로 뒤에 붙어 있어야 한다. */
  readonly savedAs: string;
  readonly openedTokens: number;
  readonly lastTokens: number;
  readonly turns: number;
  /** 열 때 이력이 얼마나 빠졌나 — 통째로 빠진 턴·요약 생략·앞선 턴의 가운데 생략 2 · 바로 앞 문답의 가운데만 1 · 없음 0. */
  readonly omitted: number;
  readonly at: number;
}
/** 이어 쓰지 않는 까닭(로그). */
interface Dropped { readonly why: string }

const held = new Map<string, HeldConversation | Dropped>();
const keyOf = (channel: ChannelName, threadKey: string): string => `${channel}\u0000${threadKey}`;
const put = (key: string, v: HeldConversation | Dropped): void => {
  held.delete(key);
  held.set(key, v);
  if (held.size > MAX_HELD) held.delete(held.keys().next().value as string);
};
const hash = (s: string): string => createHash("sha256").update(s).digest("base64url");
export const resumeSetup = (o: { model: string; reasoning?: string; cwd: string; trustedCwd: boolean; system: string; tools: unknown; memories: string }): ResumeSetup => ({
  "모델": o.model,
  "추론 강도": o.reasoning ?? "",
  "작업 폴더": `${o.trustedCwd}:${o.cwd}`,
  "지침": hash(o.system),
  "도구 목록": hash(JSON.stringify(o.tools)),
  // 고치거나 지운 메모리의 옛 글이 상대 대화에 남는다 — 새 글이 이번 조각에 꼭 실린다는 보장이 없어 새로 연다.
  "메모리": o.memories,
});

type Row = { id: number; role: string; content: string };
const rowsHash = (rows: readonly Row[]): string => hash(JSON.stringify(rows.map((r) => [r.id, r.role, r.content])));

/**
 * 이 턴이 이을 상대 대화 — **꺼내면서 «도는 중» 으로 바꾼다**: 이 턴이 실패·취소되거나 같은 대화의 다른 턴이 나란히 돌면 표가 다시 적히지 않아
 * 다음은 새 대화다. `mark` 는 이 턴의 자리 — 끝날 때 그대로면 다시 적을 수 있다. `rows` 는 지금 행들의 해시(이어 쓴 턴이 끝나 다시 적을 때 쓴다).
 * `omittedNow` 는 지금 새로 열면 얼마나 빠지나 — 빠진 채 연 대화는 정리가 끝나 덜 빠질 때만 새로 연다(그래서 많아야 두 번이다).
 */
export const takeConversation = (channel: ChannelName, threadKey: string, executor: Executor, setup: ResumeSetup, omittedNow: () => number): { mark: Dropped } & ({ held: HeldConversation; rows: string } | Dropped) => {
  const key = keyOf(channel, threadKey);
  const h = held.get(key);
  const mark: Dropped = { why: "앞 턴이 답을 마치지 못했거나 나란히 돌았음" };
  put(key, mark);
  return { mark, ...judge(h, channel, threadKey, executor, setup, omittedNow) };
};
const judge = (h: HeldConversation | Dropped | undefined, channel: ChannelName, threadKey: string, executor: Executor, setup: ResumeSetup, omittedNow: () => number): { held: HeldConversation; rows: string } | Dropped => {
  if (h === undefined) return { why: "이을 대화 없음" };
  if ("why" in h) return h;
  if (h.executor !== executor) return { why: "실행기가 다시 켜짐" };
  if (Date.now() - h.at > KEEP_MS) return { why: "오래 쉼" };
  const changed = (Object.keys(setup) as (keyof ResumeSetup)[]).filter((k) => setup[k] !== h.setup[k]);
  if (changed.length > 0) return { why: `구성이 바뀜: ${changed.join("·")}` };
  // 다른 모델의 답·/clear·삭제·실패 기록·저장되지 않은 턴이 모두 여기서 어긋난다.
  const now = loadThreadHistoryWithIds(channel, threadKey, { after: h.after });
  const mine = apiTurnRowIds(h.savedAs);
  const tail = now.slice(-2);
  const same = mine.length === 2 && tail.length === 2 && tail.every((r, i) => r.id === mine[i]) && rowsHash(now.slice(0, -2)) === h.rows;
  if (!same) return { why: "우리 기록과 다름" };
  if (h.omitted > 0 && omittedNow() < h.omitted) return { why: "빠졌던 이력이 정리돼 이제 들어감" };
  return { held: h, rows: rowsHash(now) };
};

/** 새로 연 대화가 받은 행들의 해시 — `turns` 는 턴을 시작할 때 읽은, 요약에 접히지 않은 것. */
export const conversationRows = (turns: readonly Row[]): string => rowsHash(turns);

/** 성공한 턴의 끝 — 이을 수 있으면 적고, 아니면 까닭을 적는다. */
export const keepConversation = (
  channel: ChannelName,
  threadKey: string,
  r: Extract<ExecutorResult, { ok: true }>,
  o: Omit<HeldConversation, "ticket" | "openedTokens" | "lastTokens" | "at"> & { mark: Dropped; prior?: HeldConversation; blocked?: string },
): void => {
  const key = keyOf(channel, threadKey);
  const { mark, blocked, prior, ...rest } = o;
  if (held.get(key) !== mark) return; // 도는 사이 `/compact` 가 버렸거나 다른 턴이 시작했다.
  const { resume } = r;
  if (resume === undefined) return put(key, { why: "실행기가 이 대화의 표를 내지 않음" }); // 이어 쓰기가 없는 실행기거나, 이 턴은 잇지 말라는 뜻이다.
  const c = r.context;
  const known = c !== undefined && c.first > 0 && c.last > 0;
  const openedTokens = prior?.openedTokens ?? c?.first ?? 0;
  const why =
    blocked ??
    (!known ? "상대 대화의 크기를 모름"
    // 앞 턴의 끝보다도, 이 턴에서 가장 컸던 때보다도 절반 넘게 줄었다 — 조금 주는 것은 평소에도 있다.
    : c.last < c.peak / 2 || c.first < (prior?.lastTokens ?? 0) / 2 ? `상대가 스스로 압축함(${Math.max(c.peak, prior?.lastTokens ?? 0)}→${Math.min(c.first, c.last)}토큰)`
    : c.last > Math.min(openedTokens * MAX_GROWTH, MAX_CONTEXT_TOKENS) ? `상대 대화가 커짐(${openedTokens}→${c.last}토큰)`
    : undefined);
  put(key, why !== undefined ? { why } : { ...rest, ticket: resume, openedTokens, lastTokens: c!.last, at: Date.now() });
};

/** 사용자가 기록을 줄이라고 했다(`/compact`) — 다음 턴은 새 대화다. 지금 도는 턴이 끝나며 다시 적지도 않는다. */
export const dropConversation = (channel: ChannelName, threadKey: string, why: string): void => put(keyOf(channel, threadKey), { why });

/** 회귀 전용 — 재시작(빈 메모리)과 시간 흐름. */
export const __resumeForTest = {
  clear: (): void => held.clear(),
  age: (ms: number): void => { for (const [k, v] of held) if (!("why" in v)) held.set(k, { ...v, at: v.at - ms }); },
  size: (): number => held.size,
};
