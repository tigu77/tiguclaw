/**
 * **같은 대화의 접수 순서 — `orderAfter`** (2026-12-13 v0.91.0 후보 ②).
 *
 * ★사고: 첨부 메시지는 브리지가 첨부를 옮긴 뒤에야 핸들러에 넘긴다(`routes-chat.ts` 업로드 확정). 그 사이 도착한 뒤 메시지는 먼저
 *  핸들러에 닿아 앞 메시지를 추월할 수 있다. 화면이 POST 순서를 맞춰도, 또 앞 메시지의 접수 echo(SSE)·응답을 기다려도 — SSE 가 끊기거나
 *  응답 연결만 끊기면 화면은 접수를 모른 채 뒤 메시지를 보내야 한다.
 * ★그래서 순서를 **받는 쪽이 지킨다.** 화면은 뒤 메시지에 «이 상관 id 다음» (`orderAfter`)을 싣고, 브리지는 그 메시지의 자리가
 *  정해지거나(접수 — 코어 `onPlaced`: 끼움·앞 턴 뒤 줄·연 턴의 끼워넣기 채널이 열림) 넘기지 못하고 끝날 때(거절)까지 뒤 메시지를
 *  핸들러에 넘기지 않는다. 답변 완료는 기다리지 않는다.
 * ★앞 메시지가 아직 도착하지 않았으면(회선 순서 뒤바뀜) 도착을 `arrivalWaitMs` 까지만 기다린다 — 끝내 안 오면(화면 쪽에서 실패·재시작)
 *  뒤 메시지를 진행시키고 **그 결정을 기록한다**: 그 뒤에 늦게 도착한 앞 메시지는 받지 않는다(`arrive` 가 `null` — 호출부가 거절한다).
 *  그래야 «뒤 메시지를 버리거나 무기한 붙들지 않는다» 와 «추월하지 않는다» 가 함께 선다. 도착한 뒤에는 시한 없이 기다린다 —
 *  접수·거절은 그 요청이 반드시 낸다.
 * ★진행 중인 기록은 지우지 않는다(그 요청이 끝내 정리한다 — 동시 요청 수만큼뿐). 끝난 기록은 `keepMs`·`max` 로 가지 친다.
 *  ★건너뛴 기록은 **상한과 무관하게** `skipKeepMs` 동안 남긴다 — 그 앞 메시지가 아직 늦게 올 수 있는 동안(첨부 업로드의 수명) «받지 않는다» 는
 *   결정이 다른 대화의 트래픽에 밀려 뒤집히면 역전이 된다. 건너뜀은 드물어(도착 대기 시한을 넘긴 경우뿐) 수가 작다.
 *  이 프로세스 메모리뿐이다(재시작하면 비어 «도착 안 함» 으로 읽힌다).
 */
export type MessageOrder = {
  /** 이 메시지가 도착했다 — 자리가 정해졌거나(코어 `onPlaced`) 그 전에 끝났을 때 부를 함수. `null` = 뒤 메시지가 이미 이것을 건너뛰었다(받지 말 것). */
  arrive: (threadKey: string, correlationId: string) => (() => void) | null;
  /**
   * 앞 메시지가 접수·거절될 때까지 기다린다. `skipped` = 정한 시간 안에 도착하지 않아 건너뛰었다(늦게 오면 거절된다).
   *  `arrivalWaitMs` = 이번 대기만의 도착 시한(생략 = 기본) — 이미 도착한 앞 메시지엔 영향이 없다(그때는 시한 없이 접수·거절을 기다린다).
   */
  after: (threadKey: string, correlationId: string, arrivalWaitMs?: number) => Promise<"settled" | "skipped">;
};

type Entry = { settled: boolean; skipped: boolean; at: number; done: Promise<void>; settle: () => void };

export const createMessageOrder = (opts: { arrivalWaitMs: number; keepMs: number; max: number; skipKeepMs: number; now?: () => number }): MessageOrder => {
  const now = opts.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const arrivals = new Map<string, Set<() => void>>();
  const keyOf = (tk: string, cid: string): string => `${tk}\u0000${cid}`;
  const finished = (): Entry => ({ settled: true, skipped: false, at: now(), done: Promise.resolve(), settle: () => {} });
  const prune = (): void => {
    const t = now();
    for (const [k, e] of entries) {
      if (e.skipped) { if (t - e.at > opts.skipKeepMs) entries.delete(k); }
      else if (e.settled && (entries.size > opts.max || t - e.at > opts.keepMs)) entries.delete(k);
    }
  };
  return {
    arrive: (tk, cid) => {
      const k = keyOf(tk, cid);
      if (entries.get(k)?.skipped === true) return null;
      let settle = (): void => {};
      const done = new Promise<void>((r) => { settle = r; });
      const e: Entry = { settled: false, skipped: false, at: now(), done, settle };
      entries.delete(k); // 같은 id 가 다시 오면 새 도착이 뒤에 선다
      entries.set(k, e);
      prune();
      const waiting = arrivals.get(k);
      if (waiting) { arrivals.delete(k); for (const f of waiting) f(); }
      return () => {
        if (e.settled) return;
        e.settled = true;
        e.at = now();
        e.settle();
      };
    },
    after: async (tk, cid, arrivalWaitMs = opts.arrivalWaitMs) => {
      const k = keyOf(tk, cid);
      if (!entries.has(k)) {
        const arrived = await new Promise<boolean>((resolve) => {
          const set = arrivals.get(k) ?? new Set<() => void>();
          arrivals.set(k, set);
          const onArrive = (): void => { clearTimeout(timer); resolve(true); };
          const timer = setTimeout(() => {
            set.delete(onArrive);
            if (set.size === 0 && arrivals.get(k) === set) arrivals.delete(k);
            resolve(false);
          }, arrivalWaitMs);
          set.add(onArrive);
        });
        if (!arrived) {
          // 건너뛴다 — 늦게 오면 받지 않도록 기록한다(이미 다른 뒤 메시지가 건너뛰었으면 그 기록 그대로).
          if (!entries.has(k)) { entries.set(k, { ...finished(), skipped: true }); prune(); }
          return entries.get(k)?.skipped === true ? "skipped" : "settled";
        }
      }
      const e = entries.get(k);
      if (e === undefined) return "settled"; // 끝난 기록이 가지치기에 밀렸다 — 이미 끝났다.
      if (e.skipped) return "skipped";
      await e.done;
      return "settled";
    },
  };
};
