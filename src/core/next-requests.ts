// 실행 큐는 worker-jobs 한 곳. 여기에는 아직 넘기지 않은 글만 둔다.
import type { IncomingMessage, MessageHandler } from '../channels/types.js';
import { isSteerableMessage, type TurnMark } from './entry/turn-lifecycle.js';

type Cause = 'failed' | 'question' | 'cleared' | 'stopped' | 'archived';
type Result = { result: 'listed' | 'unknown' | 'started' | 'removed' | 'rejected'; reason?: string };
type Item = { edit?: number; edited?: boolean; id: string; text: string; receivedAt: number; make: () => IncomingMessage };
type Session = {
  items: Item[]; holds: Set<Cause>; attention: number; lastCause?: Cause; rev: number;
  starts: number; current: IncomingMessage['nextRequest'];
  results: Map<string, { at: number; value: Result }>;
};
type Dependencies = {
  busy(key: string): boolean; archived(key: string): boolean; closing(): boolean;
  submit: MessageHandler;
  changed(data: { threadKey: string; count: number; holds: Cause[]; rev: number; attention: number; starts: number }): void;
};
export function createNextRequests(d: Dependencies, now = Date.now) {
  const sessions = new Map<string, Session>();
  function session(key: string): Session {
    let s = sessions.get(key);
    if (!s) {
      s = { items: [], holds: new Set(), attention: 0, rev: 0, starts: 0, current: undefined, results: new Map() };
      sessions.set(key, s);
    }
    return s;
  }
  function summary(s: Session) {
    return { rev: s.rev, attention: s.attention, starts: s.starts, holds: [...s.holds] };
  }
  function changed(key: string, s: Session) {
    s.rev++;
    d.changed({ threadKey: key, count: s.items.length, ...summary(s) });
  }
  function noteStop(key: string, cause: Cause) {
    const s = session(key);
    s.attention++;
    s.lastCause = cause;
    if (s.items.length) s.holds.add(cause);
    changed(key, s);
  }
  function remember(s: Session, id: string, value: Result) {
    s.results.set(id, { at: now(), value });
    return value;
  }
  function lookup(key: string, id: string): Result {
    const s = session(key);
    const cutoff = now() - 6 * 3600_000;
    for (const [old, entry] of s.results) {
      if (entry.at > cutoff) break;
      s.results.delete(old);
    }
    return s.results.get(id)?.value ?? { result: s.items.some(x => x.id === id) ? 'listed' : 'unknown' };
  }
  function kick(key: string, s: Session) {
    if (!s.items.length || s.holds.size || d.busy(key) || d.closing()) return;
    const item = s.items[0]!;
    if (item.edit) return;
    const msg = { ...item.make(), text: item.text };
    s.items.shift();
    remember(s, item.id, { result: 'started' });
    s.current = { k: ++s.starts, diverted: false };
    // 앞뒤로 await 금지. enqueue가 tail을 세운 뒤에만 다음 판정이 가능하다.
    void d.submit({ ...msg, nextRequest: s.current }).catch(err => console.error('[next-request]', err));
    changed(key, s);
  }
  return {
    noteStop, lookup,
    snapshot(key: string) {
      const s = session(key);
      return { ...summary(s), items: s.items.map(({ id, text, edit }) => ({ id, text, edit })) };
    },
    add(key: string, item: Item, seenAttention: number): Result {
      const prior = lookup(key, item.id);
      if (prior.result !== 'unknown') return prior;
      const s = session(key);
      const reason = !isSteerableMessage(item) ? 'slash' : d.closing() ? 'closing' : d.archived(key) ? 'archived' : s.items.length >= 20 ? 'full' : undefined;
      if (reason) return remember(s, item.id, { result: 'rejected', reason });
      s.items.push(item);
      if (seenAttention !== s.attention && s.lastCause) noteStop(key, s.lastCause);
      else changed(key, s);
      kick(key, s);
      return lookup(key, item.id);
    },
    edit(key: string, id: string, rev: number, previous: number) {
      const s = session(key), item = s.items.find(x => x.id === id);
      if (!item || rev !== s.rev || (item.edit ?? 0) !== previous || d.closing() || d.archived(key)) return false;
      item.edited = true;
      item.edit = s.rev + 1;
      changed(key, s);
      return true;
    },
    finish(key: string, id: string, edit: number, text: string | null) {
      const s = session(key), item = s.items.find(x => x.id === id);
      if (!item || !edit || item.edit !== edit || d.closing()) return 'conflict';
      if (text !== null) {
        text = text.trim();
        if (!text || !isSteerableMessage({ text })) return 'plain';
        item.text = text;
      }
      delete item.edit;
      changed(key, s);
      kick(key, s);
      return null;
    },
    remove(key: string, id: string, cancel: boolean, rev?: number): Result {
      const s = session(key);
      const prior = lookup(key, id);
      if (prior.result === 'unknown' && cancel) return remember(s, id, { result: 'removed' });
      if (prior.result !== 'listed') return prior;
      const index = s.items.findIndex(x => x.id === id);
      const item = s.items[index]!;
      if (cancel ? item.edited : item.edit || (rev !== undefined && rev !== s.rev))
        return { result: 'listed', reason: 'conflict' };
      s.items.splice(index, 1);
      if (!s.items.length) s.holds.clear();
      const result = remember(s, id, { result: 'removed' });
      changed(key, s);
      return result;
    },
    move(key: string, id: string, before: string | null, rev?: number): Result {
      const s = session(key);
      const prior = lookup(key, id);
      if (prior.result !== 'listed' || before === id) return prior;
      const from = s.items.findIndex(x => x.id === id);
      const anchor = s.items.findIndex(x => x.id === before);
      const to = anchor < 0 ? s.items.length : anchor;
      if ((rev !== undefined && rev !== s.rev) || s.items[from]!.edit ||
          s.items.slice(Math.min(from, to), Math.max(from, to)).some(x => x.edit))
        return { result: 'listed', reason: 'conflict' };
      const item = s.items.splice(from, 1)[0]!;
      const i = s.items.findIndex(x => x.id === before);
      s.items.splice(i < 0 ? s.items.length : i, 0, item);
      changed(key, s);
      return prior;
    },
    resume(key: string, seen: number) {
      const s = session(key);
      if (seen !== s.attention || d.archived(key) || d.closing()) return false;
      s.holds.clear();
      changed(key, s);
      kick(key, s);
      return true;
    },
    settle(key: string, t: TurnMark) {
      if (t.threw || t.kind === 'model') noteStop(key, 'failed');
      else if (t.kind === 'stopped' || t.kind === 'cleared') noteStop(key, t.kind);
      else if (t.asked) noteStop(key, 'question');
    },
    idle(key: string) {
      const s = sessions.get(key);
      if (!s) return;
      s.current = undefined;
      kick(key, s);
    },
    begin(msg: IncomingMessage) {
      if (sessions.has(msg.threadKey) || msg.nextRequest) session(msg.threadKey).current = msg.nextRequest;
    },
    divert(key: string, seen?: number) {
      const c = sessions.get(key)?.current;
      if (!c || seen === undefined) return false;
      return c.diverted ||= seen < c.k;
    },
  };
}
export let nextRequests: ReturnType<typeof createNextRequests>;
export function installNextRequests(d: Dependencies) { nextRequests = createNextRequests(d); }
