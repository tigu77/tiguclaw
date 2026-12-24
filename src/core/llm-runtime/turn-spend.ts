/**
 * **턴 실비용** — 한 턴이 실제로 태운 입력·캐시·출력·호출 수 (2026-09-23).
 *
 * ★계약(`RegionATurnDonePayload`)이 두 층이다: `inputTokens`·`outputTokens`·`cachedTokens`
 *  는 Claude/Codex에서 **마지막 호출 1회**(OpenAI SDK는 실행 누적), `*Total` 은 반복이 2회 이상일 때만 오는 **턴 합계**. 화면은
 *  «이 턴이 얼마를 썼나» 가 필요하므로 둘 중 무엇을 쓸지 매번 골라야 했고, 그 선택이
 *  대시보드·잡 합계에 **따로** 있었다(출력은 대시보드만 마지막 호출값을 써서 과소계상).
 *  이제 발행하는 자리에서 **한 번** 골라 `llm.turn_done.spend` 로 싣는다 — 소비자는
 *  읽기만 한다.
 */

/** 턴 실비용. `cached` 는 어댑터가 캐시를 보고하지 않았으면 없다(0 과 구분한다). */
export interface TurnSpend {
  input: number;
  output: number;
  cached?: number;
  /** API 호출 수 — 도구 루프 반복. 단일 호출 턴은 1. */
  requests: number;
  /** 호출 수를 모른다(외부 실행기의 턴 합계) — `requests` 는 0 이고 «0회» 가 아니라 «미확인» 이다. */
  requestsUnknown?: true;
}

interface UsageFields {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  iterations?: number;
  requests?: number;
  inputTokensTotal?: number;
  outputTokensTotal?: number;
  cachedTokensTotal?: number;
  turnTotal?: true;
  /** 어댑터가 실제로 사용량을 받은 요청의 원장(미보고 요청은 없다) — 아래 «입력 0» 판정의 근거. */
  requestUsageEntries?: readonly { inputTokens?: unknown; outputTokens?: unknown; cachedTokens?: unknown }[];
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

/**
 * 고른 입력 칸이 0 이하일 때 — 그 0 은 자리값(미보고)일 수도, 실제로 보고된 0 일 수도 있다. 칸만으로는 못 가르므로
 *  **요청 원장**(어댑터가 사용량을 받은 요청만 넣는다)이 있을 때만 그 보고값의 합으로 낸다. 원장이 없거나 모양이 틀리면 미보고.
 *  (예: 완료 요청이 입력 0 을 보고한 뒤 끊기고 재전송이 사용량 없이 성공 — 2026-12-22 usage5.)
 */
const fromLedger = (u: UsageFields, reportedRequests: number | undefined): TurnSpend | undefined => {
  const rows = u.requestUsageEntries;
  if (!Array.isArray(rows) || rows.length === 0) return undefined;
  let input = 0, output = 0, cached: number | undefined = 0;
  for (const r of rows) {
    const i = num(r?.inputTokens), o = num(r?.outputTokens), c = num(r?.cachedTokens);
    if (i === undefined || o === undefined) return undefined;
    input += i;
    output += o;
    cached = cached === undefined || c === undefined ? undefined : cached + c;
  }
  return { input, output, ...(cached !== undefined ? { cached } : {}), requests: reportedRequests ?? rows.length };
};

/** 어댑터 usage → 턴 실비용. 입력을 보고하지 않았으면 undefined(거짓값 금지 — 0 을 만들지 않는다). */
export const turnSpend = (u: UsageFields | undefined): TurnSpend | undefined => {
  if (u === undefined) return undefined;
  if (u.turnTotal === true) {
    // 상대가 준 턴 합계 — 보고된 0 은 0 이다(미보고면 usage 자체가 없다).
    const input = num(u.inputTokens), output = num(u.outputTokens), cached = num(u.cachedTokens);
    if (input === undefined || output === undefined) return undefined;
    return { input, output, ...(cached !== undefined ? { cached } : {}), requests: 0, requestsUnknown: true };
  }
  const iters = num(u.iterations);
  const inTotal = num(u.inputTokensTotal);
  const loop = iters !== undefined && iters > 1 && inTotal !== undefined && inTotal > 0;
  const input = loop ? inTotal : num(u.inputTokens);
  const r = num(u.requests);
  const reportedRequests = r !== undefined && Number.isSafeInteger(r) && r > 0 ? r : undefined;
  if (input === undefined || input <= 0) return fromLedger(u, reportedRequests);
  const cached = loop ? num(u.cachedTokensTotal) : num(u.cachedTokens);
  const output =
    (loop ? (num(u.outputTokensTotal) ?? num(u.outputTokens)) : num(u.outputTokens)) ?? 0;
  const requests = reportedRequests ?? (loop ? iters : 1);
  return { input, output, ...(cached !== undefined ? { cached } : {}), requests };
};
