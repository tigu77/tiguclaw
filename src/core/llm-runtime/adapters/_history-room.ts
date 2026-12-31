/**
 * **넘치는 이력에 자리를 나누는 규칙** (2026-12-30, `docs/decisions/2026-12-30-history-keeps-instructions.md`). 순수 함수 — 글자든 바이트든 같다.
 *
 * ★사고: 최신부터 통째로 담다가 안 들어가는 행에서 멈춰, 긴 붙여넣기 하나가 그 앞의 짧은 지시·정정·승인까지 막았다. 그래서 앞선 행마다
 *  최소 몫을 먼저 떼어 두고, 나머지를 최신 행부터 쓴다. Codex·OpenAI 호환·외부 실행기가 이 한 벌을 쓴다.
 */

/** 여러 글이 `room` 을 고르게 나눌 때 한 글의 상한 — 짧은 글은 통째로 들어가고 그 남는 몫은 긴 글이 나눈다. */
export const evenCap = (wants: readonly number[], room: number): number => {
  const sorted = [...wants].sort((a, b) => a - b);
  let left = Math.max(0, room);
  for (const [i, want] of sorted.entries()) {
    const share = Math.floor(left / (sorted.length - i));
    if (want > share) return share;
    left -= want;
  }
  return Number.POSITIVE_INFINITY;
};

/**
 * 한 행의 글들(작업 중 추가 지시들, 그 턴의 글)을 `room` 안에 — 짧은 글은 전문, 긴 글은 앞·뒤. 자리는 `texts` 와 같고, 못 실은 글은 빈 글이다.
 * `each` = 글 하나를 싣는 데 더 드는 몫(메시지 틀). 틀만으로 모자라면 **오래된 추가 지시부터** 포기한다. 하나도 못 실으면 `undefined`.
 */
export const fitTexts = (texts: readonly string[], room: number, each: number, size: (s: string) => number, clip: (s: string, max: number) => string): string[] | undefined => {
  for (let from = 0; texts.slice(from).some((s) => s !== ""); from += 1) {
    const cap = evenCap(texts.slice(from).filter((s) => s !== "").map((s) => each + size(s)), room) - each;
    const fit = texts.map((s, i) => (i < from || s === "" ? "" : clip(s, cap)));
    if (fit.every((s, i) => s !== "" || i < from || texts[i] === "")) return fit;
  }
  return undefined;
};

/** 한 행의 최소 몫 — 그 행의 **글마다** `least`(짧으면 전문)와 틀. `sizes` = 글들의 크기(빈 글은 0). */
export const rowFloor = (sizes: readonly number[], least: number, each: number): number => sizes.reduce((n, s) => n + (s === 0 ? 0 : each + Math.min(s, least)), 0);

/**
 * 최신 행부터 `take(i, max)` 를 불러 채운다 — `max` 는 그 행이 쓸 수 있는 최대, 돌려준 값은 실제로 쓴 크기. `undefined` 면 거기서 멈춘다(그 앞은 빠진다).
 * 먼저 떼는 순서: ① 모든 행에 `floors[i]`(짧으면 그 크기, 모자라면 오래된 행부터 못 받는다) ② 바로 앞 문답(최신 두 행)에 `latest` 까지
 * ③ 그 앞 행들에 합쳐서 자리의 4분의 1까지 고르게. 다 들어가면 모든 행이 제 크기를 받는다.
 */
export const fillNewestFirst = (
  wants: readonly number[],
  room: number,
  o: { floors: readonly number[]; latest: number },
  take: (i: number, max: number) => number | undefined,
): void => {
  const n = wants.length;
  const older = Math.max(0, n - 2);
  const least = wants.map(() => 0);
  let spare = Math.max(0, room);
  const raise = (i: number, upTo: number): void => {
    const add = Math.min(spare, Math.max(0, Math.min(wants[i]!, upTo) - least[i]!));
    least[i]! += add;
    spare -= add;
  };
  // 최소 몫이 다 들어가면 그대로 준다. 모자랄 때만 최신 두 행이 서로를 밀어내지 않게 자리의 절반씩으로 낮춘다.
  const enough = wants.reduce((sum, w, i) => sum + Math.min(w, o.floors[i]!), 0) <= room;
  const floorOf = (i: number): number => (enough || i < older ? o.floors[i]! : Math.min(o.floors[i]!, Math.floor(Math.max(0, room) / 2)));
  for (let i = n - 1; i >= 0 && Math.min(wants[i]!, floorOf(i)) <= spare; i -= 1) raise(i, floorOf(i));
  for (let i = n - 1; i >= older; i -= 1) raise(i, o.latest);
  const share = evenCap(wants.slice(0, older), Math.floor(room / 4));
  for (let i = older - 1; i >= 0; i -= 1) raise(i, share);
  for (let i = n - 1; i >= 0; i -= 1) {
    const max = least[i]! + spare;
    const used = take(i, max);
    if (used === undefined) return;
    spare = max - used;
  }
};
