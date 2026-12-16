import { nextRequests as queue } from '../../src/core/next-requests.js';
import { getUpdateBoot } from '../../src/core/self-update.js';
import { writeJson } from '../../src/core/net/write-json.js';
import { BODY_LIMIT_ATTACHMENTS, readJsonBody, bodyErrorStatus } from './http-body.js';
import { messageSeat } from './routes-chat.js';
import type { RouteCtx } from './route-ctx.js';

export async function handleNextRequests(ctx: RouteCtx) {
  const receivedAt = Date.now();
  const { req, res, url } = ctx;
  const { bootId, startedAt: bootStartedAt } = getUpdateBoot();
  const boot = { bootId, bootStartedAt };
  let b: Record<string, unknown> = {};
  if (req.method === 'POST') {
    const timer = setTimeout(() => req.destroy(), 30_000);
    try { b = await readJsonBody(req, BODY_LIMIT_ATTACHMENTS); }
    catch (e) { if (!res.destroyed) writeJson(res, bodyErrorStatus(e), { error: 'invalid body' }); return; }
    finally { clearTimeout(timer); }
    if (b.bootId !== bootId) return writeJson(res, 409, { ...boot, error: 'boot-changed' });
  }
  const raw = req.method === 'GET' ? url.searchParams.get('threadKey') : b.threadKey;
  const invalid = () => writeJson(res, 400, { error: 'invalid request' });
  if (typeof raw !== 'string' || !raw.trim()) return invalid();
  const seat = messageSeat(ctx, { threadKey: raw, outboundChannels: b.outboundChannels });
  const key = seat.threadKey;
  const reply = (status: number, data = {}) => writeJson(res, status, {
    ...boot, issuedAt: Date.now(), ...queue.snapshot(key), ...data,
  });
  if (req.method === 'GET') return reply(200);
  const { id, op, text, beforeId, seenAttention, issuedAt } = b;
  if (op === 'resume') {
    if (typeof seenAttention !== 'number') return invalid();
    return reply(queue.resume(key, seenAttention) ? 200 : 409);
  }
  if (typeof id !== 'string' || !id || id.length > 128) return invalid();
  if (op === 'lookup') return reply(200, { id, ...queue.lookup(key, id) });
  const { rev, edit } = b;
  if (op === 'edit' || op === 'takeover' || op === 'save' || op === 'discard') {
    if (typeof edit !== 'number' || (op === 'save' && typeof text !== 'string')) return invalid();
    let reason: string | null;
    if (op === 'edit' || op === 'takeover') {
      if (typeof rev !== 'number' || (op === 'edit' ? edit !== 0 : edit <= 0)) return invalid();
      reason = queue.edit(key, id, rev, edit) ? null : 'conflict';
    } else reason = queue.finish(key, id, edit, op === 'save' ? text as string : null);
    return reply(reason ? 409 : 200, { id, reason, ...queue.lookup(key, id) });
  }
  if ((op === 'move' || (op === 'remove' && b.cancel !== true)) && typeof rev !== 'number') return invalid();
  if (op === 'remove') return reply(200, { id, ...queue.remove(key, id, b.cancel === true, rev as number) });
  if (op === 'move' && (typeof beforeId === 'string' || beforeId === null)) return reply(200, { id, ...queue.move(key, id, beforeId, rev as number) });
  if (op !== 'add' || typeof text !== 'string' || !text.trim() || typeof seenAttention !== 'number' ||
      ['attachments', 'uploads', 'promptId', 'replyToRef', 'replyToText'].some(k => k in b)) return invalid();
  // 재접수 제한은 새 항목에만 적용한다. 기존 결과는 접수 시한보다 오래 살아 있다.
  const prior = queue.lookup(key, id);
  if (prior.result !== 'unknown') return reply(prior.result === 'rejected' ? 409 : 200, { id, ...prior });
  // P1: 프록시·브라우저의 시한을 신뢰하지 않는다. 누르기 전에 받은 서버 시각만 돌려받는다.
  if (typeof issuedAt !== 'number' || issuedAt > receivedAt || receivedAt - issuedAt > 600_000 || Date.now() - receivedAt >= 30_000)
    return reply(408, { error: 'expired' });
  const msg = { ...seat, text: text.trim(), correlationId: id, receivedAt, reply: async () => {} };
  const result = queue.add(key, { id, text: msg.text, receivedAt, make: () => msg }, seenAttention);
  return reply(result.result === 'rejected' ? 409 : 200, { id, ...result });
}
