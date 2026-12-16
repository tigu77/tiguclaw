import vm from 'node:vm';
import { assert, type Assertion, type RegressionCheck } from './_framework.js';
import { dashSource, makeClock, makeEvent, makeDomContext } from './_mini-dom.js';

export const check: RegressionCheck = {
  name: 'next-requests-view', guards: '누르기 전 시각과 요청별 복원·부팅·첫 목록 경합',
  async run() {
    const out: Assertion[] = [];
    const eq = (name: string, got: unknown, want: unknown) => out.push(assert(name, JSON.stringify(got) === JSON.stringify(want), {got,want}));
    const clock = makeClock(), input = {value:'first'}, restored: string[] = [];
    const warnings:string[]=[];
    const posts: any[] = [];
    let respond!: (data: object) => void;
    const snapshot = (bootId: string, bootStartedAt: number) => ({bootId,bootStartedAt,rev:1,starts:0,attention:3,items:[] as {id:string;text:string}[],holds:[],issuedAt:100+clock.now()});
    let current = snapshot('X',1);
    const activeTurns=new Map(),orderLanes=new Map(),pendingAttachments:object[]=[];
    const noop = () => {};
    const {ctx,document,window} = makeDomContext({...clock, activeThreadKey:'a',activeTurns,input, pendingAttachments,replyingTo:null,
      Date:{now:clock.now},i18n:String,renderLocalChat:(_:string,msg:string)=>warnings.push(msg),restoreSentText:(tk:string,text:string)=>restored.push(tk+':'+text),
      orderLanes,growWrap:{dataset:{}},slashClose:noop,repaintComposer:noop,focusChatInput:noop,
      fetch:async (_:string, opts:{body?:string})=>{
        if (!opts.body) return {status:200,json:async()=>({...current,issuedAt:100+clock.now()})};
        posts.push(JSON.parse(opts.body));
        return new Promise(resolve=>{respond=data=>resolve({status:409,json:async()=>data});});
      },
    });
    for(const id of ['next-list','next-add']) {const el=document.createElement('div');el.id=id;document.body.appendChild(el);}
    vm.runInNewContext(dashSource('next-requests.js'),ctx);
    const q=window.nextQueue;
    q.add(); eq('첫 조회 이전 글 보존',[input.value,posts.length],['first',0]);
    await clock.advance(660000);
    q.changed({threadKey:'b',bootId:'X',starts:8,count:1,rev:5});
    eq('조회 전 시작 알림',q.mark('b'),{bootId:'X',starts:8});
    await clock.flush();eq('늦은 목록은 시작 번호를 내리지 않는다',q.mark('b').starts,8);
    q.add(); input.value='second'; q.add();
    eq('11분 유휴 뒤 첫 등록·글 고정·한 번만',[posts.length,posts[0]?.issuedAt,posts[0]?.text,input.value],[1,600100,'first','second']);
    eq('응답 전 사본',vm.runInNewContext(`JSON.parse(sessionStorage.getItem('next.copies'))[0][1].pending.id`,ctx),posts[0]?.id);
    current=snapshot('Z',3);await q.sync('a');
    const shown = () => document.getElementById('next-list')!.textContent;
    const saved = () => vm.runInNewContext(`sessionStorage.getItem('next.copies')`,ctx) as string;
    eq('부팅 변경은 고지만·원문 미보존',[shown().includes('next.restart'),shown().includes('first'),saved().includes('first'),posts.length],[true,false,false,1]);
    ctx.activeThreadKey='b';respond({...snapshot('Y',2),error:'boot-changed'});await clock.flush();
    eq('늦은 거절은 원래 방만 복원',[q.mark('a').bootId,restored,input.value],['Z',['a:first'],'second']);
    await q.sync('b');eq('다른 방에 고지 없음',shown().includes('next.restart'),false);
    const store=ctx.sessionStorage as Storage, write=store.setItem;
    store.setItem=()=>{throw Error('quota')};q.add();
    const count=warnings.length;
    q.track('a','slow','private').warn();q.confirm('a','slow','accepted');
    eq('비활성 방 저장 실패 경고 누출 없음',warnings.length,count);
    eq('저장 실패 시 요청·입력 보존',[posts.length,input.value],[1,'second']);store.setItem=write;
    ctx.activeThreadKey='a';await q.sync('a');
    eq('원래 방 초기화 안내 유지',shown().includes('next.restart'),true);
    document.getElementById('next-list')!.querySelector('button')!.click();
    eq('안내만 닫기',[shown().includes('next.restart'),saved()],[false,'[]']);
    current={...snapshot('Z',3),rev:2,items:[{id:'peer',text:'private'}]};
    store.setItem=()=>{throw Error('quota')};await q.sync('a');store.setItem=write;
    await q.sync('a');eq('동일 rev 재저장·목록 원문 제외',[saved().includes('listed'),saved().includes('private')],[true,false]);
    current={...snapshot('Z',3),rev:3};await q.sync('a');
    // 새로고침: a에서 부팅 확인 → 저장된 b로 전환 → b의 첫 목록보다 시작 알림이 먼저.
    ctx.activeThreadKey='a';
    const pending={id:'unresolved',text:'recover',sentAt:clock.now(),bootId:'Z'};
    vm.runInNewContext(`sessionStorage.setItem('next.copies',JSON.stringify([['b',${JSON.stringify({...current,pending})}]]))`,ctx);
    let release!: () => void;
    const wait=new Promise<void>(resolve=>{release=resolve;});
    const request=ctx.fetch as (url:string,opts:{body?:string})=>Promise<unknown>;
    ctx.fetch=async (url:string,opts:{body?:string})=>{
      if(url.endsWith('threadKey=b'))await wait;
      return request(url,opts);
    };
    vm.runInNewContext(dashSource('next-requests.js'),ctx);
    await clock.flush();ctx.activeThreadKey='b';
    const sync=window.nextQueue.changed({threadKey:'b',bootId:'Z',starts:9,count:1,rev:5});
    const visible=document.getElementById('next-list')?.textContent.includes('recover');
    release();await sync;await clock.flush();
    eq('부팅 확인 직후 미확정 사본·선착 알림·단일 조회',[visible,window.nextQueue.mark('b').starts,posts.slice(1).map(p=>[p.op,p.id])],[true,9,[['lookup','unresolved']]]);
    const cancelButton=()=>document.getElementById('next-list')!.querySelector('button')!;
    store.setItem=()=>{throw Error('quota')};cancelButton().click();store.setItem=write;
    eq('실패 시 취소권 유지·미전송',[posts.length,saved().includes('cancel'),cancelButton().textContent],[2,false,'next.cancel']);
    cancelButton().click();await clock.flush();
    vm.runInNewContext(dashSource('next-requests.js'),ctx);await clock.flush();
    eq('취소 후 새로고침은 동일 ID 제거만',posts.slice(2).map(p=>[p.op,p.id]),[['remove','unresolved'],['remove','unresolved']]);
    eq('시계 예외 없음',clock.errors,[]);
    const queue = window.nextQueue, panel = document.getElementById('next-list')!;
    ctx.activeThreadKey='card';
    let data:any={...snapshot('Z',3),rev:20,items:[{id:'x',text:'first'},{id:'y',text:'second'}]};
    const edits:any[]=[];
    let drop=false;
    const storage=new Map<string,string>();
    ctx.localStorage={get length(){return storage.size},key:(i:number)=>[...storage.keys()][i],
      getItem:(k:string)=>storage.get(k)??null,setItem:(k:string,v:string)=>storage.set(k,v),removeItem:(k:string)=>storage.delete(k)};
    ctx.fetch=async (_:string, opts:any)=>{
      const b=opts.body && JSON.parse(opts.body);
      if (b) {
        edits.push(b); data.rev++;
        const item=data.items.find((x:any)=>x.id===b.id);
        if (b.op==='edit'||b.op==='takeover') item.edit=data.rev;
        if (b.op==='save'||b.op==='discard') { if (b.op==='save') item.text=b.text; delete item.edit; }
      }
      if(b && drop) throw Error('lost response');
      return {status:200,json:async()=>JSON.parse(JSON.stringify({...data,id:b?.id}))};
    };
    await queue.sync('card');
    const icon=document.getElementById('next-add')!;
    const visibleIcon=()=>{queue.paintAdd();return !icon.hidden};
    eq('평소 숨김',visibleIcon(),false);
    activeTurns.set('other',1);eq('다른 대화 숨김',visibleIcon(),false);
    activeTurns.set('card',1);eq('작업 중 글만 표시',visibleIcon(),true);
    for(const t of ['   ',' /stop']) {input.value=t;eq('빈 글·명령 숨김 '+t,visibleIcon(),false)}
    input.value='second';ctx.replyingTo={};eq('답글 숨김',visibleIcon(),false);ctx.replyingTo=null;
    pendingAttachments.push({});eq('첨부 숨김',visibleIcon(),false);icon.click();queue.add();
    eq('거절 시 일반 입력·전송 없음',[edits.length,input.value],[0,'second']);pendingAttachments.pop();
    orderLanes.set('card',1);eq('순서 접수 중 숨김',visibleIcon(),false);orderLanes.clear();
    eq('접수 완료 복원',visibleIcon(),true);activeTurns.clear();eq('작업 종료 숨김',visibleIcon(),false);
    const find=(selector:string):any=>panel.querySelector(selector);
    find('.next-head').children[0].click();
    eq('접기·첫글',[find('.next-preview').textContent,find('.next-cards').hidden],['first',true]);
    find('.next-head').children[0].click();find('.next-grip').click();
    eq('이동 메뉴',find('.next-menu').hidden,false);
    find('.next-menu').children[1].click(); await clock.flush();
    eq('맨끝 이동',[edits[0].op, edits[0].beforeId],['move',null]);
    find('.next-cards').children[1].querySelector('.next-text').click();await clock.flush();
    const area=find('textarea');
    eq('제자리·포커스·손잡이 없음',[area.value,document.activeElement===area,!!find('.next-editor').querySelector('.next-grip')],['second',true,false]);
    area.value='두 줄\n수정'; area.dispatchEvent(makeEvent('input'));
    area.dispatchEvent(makeEvent('compositionstart'));
    for(const key of ['Enter','Escape']) area.dispatchEvent(makeEvent('keydown',{key,bubbles:true,isComposing:true}));
    find('.next-save').click();await clock.flush();eq('조합 보호',edits.length,2);
    if(edits.length!==2) return out;
    area.dispatchEvent(makeEvent('compositionend'));
    data.items.shift(); data.rev++;await queue.sync('card');
    eq('앞 항목 변경 후 노드·초안 보존',[area===find('textarea'),area.value,input.value],[true,'두 줄\n수정','second']);
    find('.next-save').click(); await clock.flush();
    eq('수정본 저장',[find('.next-text').textContent,edits.at(-1).op],['두 줄\n수정','save']);
    find('.next-text').click();await clock.flush();
    find('textarea').value='discard';find('.next-editor').querySelector('button').click();await clock.flush();
    eq('취소 원문',[find('.next-text').textContent,edits.at(-1).op],['두 줄\n수정','discard']);
    find('.next-text').click();await clock.flush();
    find('textarea').value='draft';find('textarea').dispatchEvent(makeEvent('input'));
    vm.runInNewContext(dashSource('next-requests.js'),ctx);await clock.flush();
    eq('새 페이지 자동 인계 없음',!!find('textarea'),false);
    find('.next-item').querySelector('button').click();await clock.flush();
    eq('명시 인계 사본',[edits.at(-1).op,find('textarea').value],['takeover','draft']);
    const newKey='next.edit.'+JSON.stringify(['card','Z','y',data.rev+1,3]);
    storage.set(newKey,'other tab');
    storage.set('next.edit.'+JSON.stringify(['card','ZZ','y',1,4]),'future boot');
    await window.nextQueue.sync('card');
    eq('새 부팅 초안 닫기 불가',panel.textContent.includes('future boot'),false);
    eq('목록보다 앞선 초안은 닫기 불가',panel.textContent.includes('other tab'),false);
    find('textarea').value='old tab';find('textarea').dispatchEvent(makeEvent('input'));
    data.items[0].edit=++data.rev;await window.nextQueue.sync('card');
    eq('인계 뒤 전 탭 초안 보호',[!!find('textarea'),panel.textContent.includes('old tab')],[false,true]);
    for(const op of ['save','discard']) {
      (op==='save'?find('.next-item').querySelector('button'):find('.next-text')).click();await clock.flush();
      const a=find('textarea');a.value='lost-'+op;a.dispatchEvent(makeEvent('input'));
      const n=edits.length;drop=true;
      (op==='save'?find('.next-save'):find('.next-editor').querySelector('button')).click();
      await clock.flush();drop=false;await window.nextQueue.sync('card');
      eq('응답 유실 사본·재전송 없음 '+op,[edits.length-n,find('.next-alerts').textContent.includes('lost-'+op),find('.next-text').textContent],[1,true,'lost-save']);
    }
    // 인계·저장 응답 직전 다른 방으로 이동. 실제 저장소 예외를 탔는지도 확인한다.
    find('.next-text').click();await clock.flush();
    find('textarea').value='remote draft';find('textarea').dispatchEvent(makeEvent('input'));
    vm.runInNewContext(dashSource('next-requests.js'),ctx);await clock.flush();
    const good=ctx.localStorage as Storage, failures:string[]=[], previousWarnings=warnings.length;
    ctx.localStorage={...good,setItem(){failures.push('set');throw Error('quota')},removeItem(){failures.push('remove');throw Error('quota')}};
    find('.next-item').querySelector('button').click();ctx.activeThreadKey='other';await clock.flush();
    ctx.activeThreadKey='card';await window.nextQueue.sync('card');
    find('.next-save').click();ctx.activeThreadKey='other';await clock.flush();
    eq('비활성 방 편집 인계·저장 실패 경고 격리',[failures,warnings.length],[['set','remove'],previousWarnings]);
    ctx.localStorage=good;ctx.activeThreadKey='card';await window.nextQueue.sync('card');
    find('.next-text').click();await clock.flush();
    find('textarea').value='restart-draft';find('textarea').dispatchEvent(makeEvent('input'));
    data={...snapshot('ZZ',4),rev:0};await window.nextQueue.sync('card');
    eq('대기 원문 미저장·초안 별도 보존',[saved().includes('lost-save'),saved().includes('remote draft'),panel.textContent.includes('next.restart')],[false,false,true]);
    eq('재시작 사본·재전송 없음',[panel.textContent.includes('restart-draft'),edits.at(-1).op],[true,'edit']);
    // 일반 입력 이벤트부터 실제 버튼·단축키 리스너까지 연결한다.
    const composer=document.createElement('textarea'), send=document.createElement('button');
    send.id='chat-send';document.body.appendChild(send);
    let immediate=0;
    Object.assign(ctx,{input:composer,form:{requestSubmit:()=>immediate++},enterSends:()=>true,slashKeydown:noop,historyKeydown:noop});
    const part=(name:string,from:string,to:string)=>{
      const src=dashSource(name), a=src.indexOf(from), b=src.indexOf(to,a);
      if(a<0||b<0)throw Error(name);
      return src.slice(a,b);
    };
    vm.runInNewContext([
      part('axis1-options.js','const composerAction =','const refreshWorking ='),
      part('chat-send.js','window.composerHasDraft =','/**'),
      part('util.js','const plainEnter =','/**'),
      part('perf.js','input.addEventListener("keydown"','// 안내문은'),
    ].join('\n'),ctx);
    const type=(value:string)=>{composer.value=value;composer.dispatchEvent(makeEvent('input'))};
    ctx.activeThreadKey='wire';activeTurns.set('wire',1);
    const wire={...snapshot('ZZ',4),rev:2};
    const requests:string[]=[];
    ctx.fetch=async(url:string,opts:any)=>{
      const b=opts.body && JSON.parse(opts.body);
      if(b)requests.push(url+':'+b.op);
      return {status:200,json:async()=>({...wire,id:b?.id,result:'listed'})};
    };
    const wireQueue=window.nextQueue;
    wireQueue.changed({threadKey:'wire',bootId:'ZZ',starts:0,count:1,rev:1});
    wireQueue.changed({threadKey:'wire',bootId:'ZZ',starts:0,count:0,rev:2,holds:[],attention:3});
    type('A');eq('목록 전 숨김',icon.hidden,true);await clock.flush();
    eq('같은 rev 조회 후 자동 노출',icon.hidden,false);
    type('');eq('빈 작업 정지만',[icon.hidden,send.dataset.mode],[true,'stop']);
    type('A');eq('입력 이벤트로 두 버튼',[icon.hidden,send.dataset.mode],[false,'send']);
    icon.click();icon.click();await clock.flush();
    const queued='/api/next-requests:add';
    eq('한번 등록·중복 및 즉시 전송 없음',[requests,immediate,composer.value,icon.hidden],[[queued],0,'',true]);
    type('B');composer.dispatchEvent(makeEvent('keydown',{key:'Enter',ctrlKey:true}));await clock.flush();
    eq('Ctrl+Enter 등록만',[requests,immediate,composer.value],[[queued,queued],0,'']);
    type('C');activeTurns.clear();window.refreshComposerButton();
    eq('작업 종료 전송만',[icon.hidden,send.dataset.mode],[true,'send']);
    composer.dispatchEvent(makeEvent('keydown',{key:'Enter'}));eq('일반 Enter 전송',immediate,1);
    return out;
  },
};
