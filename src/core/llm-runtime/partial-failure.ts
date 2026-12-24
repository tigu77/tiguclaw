/** Partial output is evidence, not success and not the failure's cause.
 * Keep the original Error identity/name/cause for authentication, limit, cancel and network classification.
 */
import type { RequestUsageEntry } from "./types.js";

const reports = new WeakMap<Error, string>();
const replayBlocks = new WeakMap<Error, string>();
const notices = new WeakMap<Error, string>();
/** Display guidance is not the error's cause or a completed report. */
export const withFailureNotice = (error: Error, notice: string): void => { notices.set(error, notice); };
export const failureNoticeOf = (error: unknown): string | undefined =>
  error instanceof Error ? notices.get(error) : undefined;
export const markReplayBlocked = (error: unknown, reason: string): void => {
  if (error instanceof Error) replayBlocks.set(error, reason);
};
export const replayBlockOf = (error: unknown): string | undefined =>
  error instanceof Error ? replayBlocks.get(error) : undefined;
export const withPartialReport = (error: unknown, report: string): Error => {
  const e = error instanceof Error ? error : new Error(String(error));
  if (report !== "") reports.set(e, report);
  return e;
};
export const partialReportOf = (error: unknown): string | undefined =>
  error instanceof Error ? reports.get(error) : undefined;

/**
 * 실패·취소로 끝난 시도에서 **이미 완료된 요청**이 보고한 사용량 — 원인도 성공도 아니다. 끝나지 않은 요청은 싣지 않는다.
 * ★주인은 **어댑터 호출 하나**(퍼사드가 넘긴 입력 객체)다. 중단 사유 객체는 부모·자식 턴이 같이 던질 수 있어
 *  오류만으로 묶으면 한쪽 몫이 다른 쪽 합계로 샌다. 읽는 쪽은 꺼내면서 지운다(한 번만 집계).
 */
const received = new WeakMap<Error, WeakMap<object, RequestUsageEntry[]>>();
export const withReceivedUsage = (error: unknown, owner: object, entries: readonly RequestUsageEntry[]): void => {
  if (!(error instanceof Error) || entries.length === 0) return;
  let byOwner = received.get(error);
  if (byOwner === undefined) received.set(error, (byOwner = new WeakMap()));
  byOwner.set(owner, entries.map((e) => ({ ...e })));
};
export const takeReceivedUsage = (error: unknown, owner: object): RequestUsageEntry[] | undefined => {
  const byOwner = error instanceof Error ? received.get(error) : undefined;
  const entries = byOwner?.get(owner);
  byOwner?.delete(owner);
  return entries;
};
