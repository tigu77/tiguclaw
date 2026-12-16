import expect from 'node:assert/strict';
import { once } from 'node:events';
import { assert, assertIsolated, loadPluginModule, spawnWithin, type Assertion, type RegressionCheck } from './_framework.js';
import { createNextRequests } from '../../core/next-requests.js';
import { buildReinjectMessage } from '../../core/steering.js';
import type { IncomingMessage } from '../../channels/types.js';

export const check: RegressionCheck = {
  name: 'next-requests', guards: '미시작 글의 순서·취소·보류·재주입 보호를 기존 실행 줄과 분리',
  async run() {
    const out: Assertion[] = [], runs: IncomingMessage[] = [];
    const eq = (name: string, got: unknown, want: unknown) => out.push(assert(name, JSON.stringify(got) === JSON.stringify(want), got));
    let busy = true, archived = false, closing = false, now = 10, changes = 0;
    const key = 'dashboard:test';
    const q = createNextRequests({ busy: () => busy, archived: () => archived, closing: () => closing,
      submit: async m => { busy = true; runs.push(m); }, changed: () => { changes++; } }, () => now);
    const snap = () => q.snapshot(key);
    const add = (id: string, seen = snap().attention) => q.add(key, { id, text: id, receivedAt: now,
      make: () => ({ threadKey: key, text: id, receivedAt: now } as IncomingMessage) }, seen);
    const idle = () => { busy = false; q.idle(key); };
    for (const id of 'ABCC') eq('등록 '+id, add(id).result, 'listed');
    q.move(key, 'C', 'A'); q.remove(key, 'B', false);
    eq('삭제 뒤 중복', add('B').result, 'removed');
    eq('바쁜 동안 시작 금지', runs.length, 0);
    idle(); const first = runs[0]!;
    eq('시작 우선', [add('C').result,q.remove(key,'C',true).result], ['started','started']);
    eq('새 시작·옛 표식·뒤따르는 지시·필드 없는 채널', [q.divert(key,1),q.divert(key,0),q.divert(key,1),q.divert(key)], [false,true,true,false]);
    q.begin({threadKey:key} as IncomingMessage); eq('중간 턴', q.divert(key,0),false);
    let msg = first;
    for (const raw of ['one','two']) {
      msg = buildReinjectMessage(msg, [{ text: raw, raw, ts: now }])!;
      q.begin(msg); eq('재주입 돌림 유지 '+raw, q.divert(key,1),true);
      q.begin({threadKey:key,synthetic:true} as IncomingMessage);
      eq('합성 턴 독립 '+raw,q.divert(key,0),false);
    }
    idle(); eq('새 시작은 새 객체',q.divert(key,2),false);
    idle(); eq('시작 각 한 번', runs.map(m=>m.text), ['C','A']);
    eq('시작 계수·비움', [snap().starts,q.divert(key,0)], [2,false]);
    q.remove(key,'X',true); eq('선취소',add('X').result,'removed');
    eq('조회·보통 삭제는 기록 없음',[q.lookup(key,'Y').result,q.remove(key,'Y',false).result,add('Y').result],['unknown','unknown','started']);
    const before = changes;
    q.settle(key,{kind:'command',asked:false,threw:false}); q.settle(key,{kind:'ok',asked:false,threw:false});
    eq('성공·명령 불변',changes,before);
    q.settle(key,{kind:'ok',asked:true,threw:true});
    eq('빈 목록도 주의·알림', [snap().attention, changes-before, snap().holds],[1,1,[]]);
    add('late',0); idle(); eq('뒤처진 등록', [snap().holds,snap().attention,runs.length],[['failed'],2,3]);
    q.settle(key,{kind:'command',asked:true,threw:false});
    for (const kind of ['model','stopped','cleared'] as const) q.settle(key,{kind,asked:false,threw:false});
    archived=true; q.noteStop(key,'archived'); eq('보관 중 재개',q.resume(key,7),false); archived=false;
    eq('복원 후 겹친 보류',snap().holds,['failed','question','stopped','cleared','archived']);
    eq('재개 번호 일치만',[q.resume(key,6),q.resume(key,8),q.resume(key,7),runs.length],[false,false,true,4]);
    add('old',6); eq('뒤처진 등록이 재개 무효화',q.resume(key,7),false); q.remove(key,'old',false);
    eq('전부 삭제하면 해제',snap().holds,[]);
    eq('슬래시',add('/clear').reason,'slash');
    for(let i=0;i<20;i++) add(String(i));
    eq('20건 상한',[snap().items.length,add('extra').reason],[20,'full']);
    q.remove(key,'0',false); q.move(key,'1','0'); eq('기준점 소실',snap().items.at(-1)?.id,'1');
    eq('거절 유지',add('extra').reason,'full');
    closing=true; idle(); eq('시작 닫힘',[runs.length,add('end').reason],[4,'closing']);
    for(let i=0;i<4000;i++) q.remove(key,'cancel'+i,true);
    now+=21600000-1; eq('개수 무관',q.lookup(key,'C').result,'started');
    now++; eq('6시간 만료',q.remove(key,'C',false).result,'unknown');
    closing = false; busy = true;
    for (const item of snap().items) q.remove(key,item.id,false);
    for (const id of ['a','b','c']) add(id);
    const rev = snap().rev;
    eq('한 탭 선착', [q.edit(key,'b',rev,0),q.edit(key,'b',rev,0)], [true,false]);
    const gen = snap().rev;
    eq('편집 중 삭제·추월 거부',[q.remove(key,'b',false).reason,q.move(key,'c','a').reason],['conflict','conflict']);
    idle(); idle();
    eq('선행만 실행', [runs.at(-1)?.text,snap().items.map(x=>x.id)], ['a',['b','c']]);
    eq('시작 선착',q.edit(key,'a',snap().rev,0),false);
    eq('명령과 공백 거부', [' /clear','  '].map(t=>q.finish(key,'b',gen,t)), ['plain','plain']);
    eq('인계',q.edit(key,'b',snap().rev,gen),true);
    const owner = snap().rev;
    eq('옛 응답·취소 차단',[q.finish(key,'b',gen,'old'),q.remove(key,'b',true).reason],['conflict','conflict']);
    eq('저장과 재시도',[q.finish(key,'b',owner,' new '),q.finish(key,'b',owner,null),runs.at(-1)?.text],[null,'conflict','new']);
    q.edit(key,'c',snap().rev,0); const last=snap().rev;
    q.noteStop(key,'question'); idle(); q.finish(key,'c',last,'changed');
    eq('보류 독립·수정본 보호',[snap().holds,q.remove(key,'c',true).reason,snap().items[0]?.text],[['question'],'conflict','changed']);
    q.edit(key,'c',snap().rev,0); const again=snap().rev;
    q.resume(key,snap().attention); eq('재개도 편집 대기',runs.at(-1)?.text,'new');
    q.finish(key,'c',again,null);
    eq('취소 직후 실행',runs.at(-1)?.text,'changed'); idle();
    eq('취소 즉시 원문 한 번',runs.slice(-3).map(m=>m.text),['a','new','changed']);
    // 등록과 idle 리스너는 프로세스 전역이므로 다른 검사와 분리한다.
    assertIsolated();
    const child = await spawnWithin(20_000, 'next-wire', ['--import', 'tsx', '--input-type=module', '-e',
      `const m = await import(${JSON.stringify(import.meta.url)}); await m.wire(); console.log('WIRE_OK')`]);
    out.push(assert('실제 GET·POST → 직렬 실행·취소·중복·질문 보류',
      child.code === 0 && child.out.includes('WIRE_OK'), child));
    return out;
  },
};

export async function wire() {
  assertIsolated();
  const { createServer } = await import('node:http');
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const jobs = await import('../../core/worker-jobs.js');
  const queue = await import('../../core/next-requests.js');
  const { withTurnSettle, admitTurn } = await import('../../core/entry/turn-lifecycle.js');
  const { getUpdateBoot } = await import('../../core/self-update.js');
  const { handleNextRequests } = await loadPluginModule<{ handleNextRequests(ctx: unknown): Promise<void> }>(
    '../../../plugins/http-bridge/routes-next.ts');
  const key = 'dashboard:wire';
  const runs: string[] = [];
  const source = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  // 실제 등록문과 턴 경계 콜백을 사용하고 직렬 입구와 모델 응답은 합성한다.
  const hooks = /^}, (\{ begin: m => nextRequests\.begin\(m\), settle: .* \})\);$/m.exec(source)?.[1];
  const registration = /^installNextRequests\(\{[\s\S]*?^onThreadIdle\(.*\);$/m.exec(source)?.[0];
  if (!hooks || !registration) throw new Error('missing queue wiring');
  const { createSteeringChannel } = await import('../../core/steering.js');
  const { transpile } = await import('typescript');
  const chat = readFileSync(new URL('../../../plugins/http-bridge/routes-chat.ts', import.meta.url), 'utf8');
  const send = readFileSync(new URL('../../../packages/dashboard/js/chat-send.js', import.meta.url), 'utf8');
  const decode = /^function seenNext\([\s\S]*?^}/m.exec(chat)?.[0];
  const field = /^\s*\.\.\.seenNext\(body\.seenNextStarts\),/m.exec(chat)?.[0];
  const predicate = /^\s*steerable: (m => .*),$/m.exec(source)?.[1];
  if (!decode || !field || !predicate) throw new Error('missing steering wiring');
  expect.match(send, /const seenNextStarts = window\.nextQueue\?\.mark\(sentFrom\);[\s\S]*?\.\.\.\(seenNextStarts \? \{ seenNextStarts, mainInput: true \}/);
  const incoming = runInNewContext(`${transpile(decode)}; body => ({${field}})`, { getUpdateBoot });
  const handler = withTurnSettle(async (msg, mark) => {
    const steerable = runInNewContext(`(${predicate})`, { steerable: () => true, nextRequests: queue.nextRequests });
    const paths: string[] = [];
    for (const starts of [msg.nextRequest!.k, msg.nextRequest!.k - 1]) {
      const fields = incoming({ seenNextStarts: { bootId: getUpdateBoot().bootId, starts } });
      expect.equal(fields.seenNextStarts, starts);
      await admitTurn({ ...msg, text: 'follow', ...fields }, {
        steeringEnabled: true, steerable, channels: new Map([[key, createSteeringChannel()]]),
        onSteered: () => { paths.push('steer'); }, onQueued() {}, onSkipped() {},
        queuedBehind: jobs.threadHasQueuedTurn, enqueue: async (_key, task) => task(),
        run: async () => { paths.push('turn'); },
      });
    }
    expect.deepEqual(paths, ['steer', 'turn']);
    runs.push(msg.text);
    mark.kind = 'ok';
    mark.asked = msg.text === 'C';
  }, runInNewContext(`(${hooks})`, { get nextRequests() { return queue.nextRequests; } }));
  runInNewContext(registration, {
    installNextRequests: queue.installNextRequests, get nextRequests() { return queue.nextRequests; },
    threadHasQueuedTurn: jobs.threadHasQueuedTurn, onThreadIdle: jobs.onThreadIdle,
    sessionArchived: () => false, shuttingDown: false, restartAccepted: false, bus: { publish() {} }, getUpdateBoot,
    serializedHandler: (m: IncomingMessage) => jobs.enqueueThreadTurn(m.threadKey, () => handler(m)),
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    void handleNextRequests({ req, res, url, channelName: 'http-bridge' }).catch(e => res.destroy(e));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let release!: () => void;
  const first = jobs.enqueueThreadTurn(key, () => new Promise<void>(resolve => { release = resolve; }));
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no loopback');
    const call = async (body?: object, status = 200) => {
      const r = await fetch(`http://127.0.0.1:${addr.port}/next-requests${body ? '' : '?threadKey=' + encodeURIComponent(key)}`, {
        ...(body ? { method: 'POST', body: JSON.stringify({ threadKey: key, ...body }) } : {}),
        signal: AbortSignal.timeout(3000),
      });
      expect.equal(r.status, status);
      return await r.json() as { bootId: string; issuedAt: number; attention: number; rev: number; items: { id: string }[]; holds: string[]; result: string };
    };
    const { bootId, issuedAt, attention } = await call();
    const add = { op: 'add', bootId, issuedAt, seenAttention: attention, id: 'A', text: 'A' };
    await call({ ...add, bootId: 'stale' }, 409);
    await call({ ...add, issuedAt: 0 }, 408);
    for (const id of 'ABCC') await call({ ...add, id, text: id });
    await call({ op: 'remove', bootId, id: 'B', cancel: true });
    expect.equal((await call({ ...add, id: 'B', text: 'B' })).result, 'removed');
    const listed = await call();
    expect.deepEqual(listed.items.map(i => i.id), ['A', 'C']);
    await call({ op: 'move', bootId, id: 'C', beforeId: 'A', rev: listed.rev });
    expect.deepEqual((await call()).items.map(i => i.id), ['C', 'A']);
    expect.deepEqual(runs, []);
    release(); await first;
    const held = await call();
    expect.deepEqual(runs, ['C']);
    expect.deepEqual(held.holds, ['question']);
    await call({ op: 'resume', bootId, seenAttention: held.attention });
    expect.equal((await call({ ...add, issuedAt: 0 })).result, 'started');
    expect.deepEqual((await call()).items, []);
    expect.deepEqual(runs, ['C', 'A']);
  } finally { release?.(); server.close(); }
}
