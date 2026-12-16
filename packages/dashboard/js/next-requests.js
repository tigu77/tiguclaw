// 서버만 실행한다. 목록 원문은 저장하지 않는다. 접수 불명인 동안만 탭에 전송 내용을 둔다.
window.nextQueue = (() => {
  const panel = document.getElementById('next-list');
  const label = key => i18n('next.' + key);
  const tell = (key, tk = activeThreadKey) => { if (tk === activeThreadKey) renderLocalChat('info', label(key)); };
  const views = new Map(), checking = new Map(), sending = new Set(), receipts = new Map();
  function load(key) {
    try { return new Map(JSON.parse(sessionStorage.getItem(key) || '[]')); } catch { return new Map(); }
  }
  const copies = load('next.copies'), unknown = load('chat.unconfirmed');
  function save(key, map, tk) {
    try { sessionStorage.setItem(key, JSON.stringify([...map])); return true; }
    catch { tell('storage', tk); return false; }
  }
  // 한 번에 기록해 고지와 미확정 접수가 따로 갱신되지 않게 한다.
  let dirty = false;
  function persist(tk) {
    const c = copies.get(tk);
    if (c && !c.listed && !c.pending && !c.reset) copies.delete(tk);
    dirty = !save('next.copies', copies, tk);
    return !dirty;
  }
  try { sessionStorage.removeItem('next.notices'); } catch { /* 이전 형식은 표시하지 않는다 */ }
  const pending = tk => copies.get(tk)?.pending;
  const stale = p => Date.now() - p.sentAt > 5 * 3600000;
  let boot;
  function adopt(d) {
    if (!d?.bootId || !Number.isFinite(d.bootStartedAt)) return false;
    if (boot?.bootId === d.bootId) return true;
    if (boot && d.bootStartedAt <= boot.bootStartedAt) return false;
    boot = { bootId: d.bootId, bootStartedAt: d.bootStartedAt };
    views.clear();
    for (const [tk, c] of copies) {
      if (c.bootId !== d.bootId) copies.set(tk, { bootId: d.bootId, reset: true });
      else if (c.items) copies.set(tk, { bootId: d.bootId, listed: !!c.items.length, pending: c.pending });
    }
    if (copies.size) persist(null);
    paint();
    return true;
  }
  function apply(tk, d) {
    if (!Array.isArray(d.items) || !adopt(d)) return false;
    const old = views.get(tk);
    if (old && d.rev <= old.rev) {
      old.starts = Math.max(old.starts, d.starts);
      old.issuedAt = Math.max(old.issuedAt || 0, d.issuedAt || 0);
      if (dirty) persist(null);
      paintAdd();
      return true;
    }
    const view = { ...boot, items: d.items, rev: d.rev, holds: d.holds, attention: d.attention,
      starts: Math.max(old?.starts || 0, d.starts), issuedAt: Math.max(old?.issuedAt || 0, d.issuedAt || 0) };
    views.set(tk, view);
    const listed = !!view.items.length;
    if (!!copies.get(tk)?.listed !== listed) {
      copies.set(tk, { ...copies.get(tk), bootId: view.bootId, listed });
      persist(tk);
    } else if (dirty) persist(null);
    paint();
    return true;
  }
  async function request(tk, body) {
    const url = '/api/next-requests' + (body ? '' : '?threadKey=' + encodeURIComponent(tk));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const r = await fetch(url, { signal: controller.signal, cache: 'no-store', ...(body && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ threadKey: tk, ...body }),
      }) });
      const d = await r.json();
      return { ...d, status: r.status };
    } catch { return {}; } finally { clearTimeout(timer); }
  }
  const backoff = n => Math.min(30000, 1000 * 2 ** n);
  const retries = new Map();
  async function sync(tk, attempt = 0) {
    if (!tk) return;
    clearTimeout(retries.get(tk));
    paint();
    const d = await request(tk);
    if (!apply(tk, d)) {
      clearTimeout(retries.get(tk));
      retries.set(tk, setTimeout(() => sync(tk, attempt + 1), backoff(attempt)));
      return;
    }
    if (pending(tk)) check(tk);
    if (tk !== activeThreadKey && !views.has(activeThreadKey)) sync(activeThreadKey);
  }
  function changed(d) {
    const tk = d.threadKey, v = views.get(tk);
    if (boot?.bootId !== d.bootId) return sync(tk);
    // 같은 부팅의 시작 알림은 첫 목록과 별개다. 조회 전에는 등록할 수 없다.
    if (!v) {
      views.set(tk, { ...boot, rev: -1, starts: d.starts, items: [], holds: [] });
      return sync(tk);
    }
    v.starts = Math.max(v.starts, d.starts);
    if (d.rev <= v.rev) return;
    if (d.count) sync(tk);
    else apply(tk, { ...boot, ...d, items: [] });
  }
  function close(tk, p, restore) {
    if (pending(tk) !== p) return;
    delete copies.get(tk).pending;
    if (restore) { restoreSentText(tk, p.text); repaintComposer(); }
    persist(tk); paint();
  }
  function reboot(body, d) {
    if (!boot || body.bootId === boot.bootId) adopt(d);
    sync(activeThreadKey);
  }
  // 취소로 바뀌면 pending 객체를 교체한다. 이전 조회나 추가 응답은 더 이상 이 행을 닫을 수 없다.
  async function check(tk, addBody, attempt = 0) {
    const p = pending(tk);
    if (!p || checking.has(p) || stale(p)) return paint();
    checking.set(p, true);
    const body = addBody || { bootId: p.bootId, id: p.id, op: p.cancel ? 'remove' : 'lookup', cancel: !!p.cancel };
    const d = await request(tk, body);
    checking.delete(p); sending.delete(p);
    if (pending(tk) !== p) {
      // 새 부팅 GET이 먼저 도착한 경우: 현 부팅을 바꾸지 않고 이 id의 확정 거절만 정산한다.
      if (addBody && boot?.bootId !== p.bootId && d.status >= 400 && d.status < 500 &&
          (d.error === 'boot-changed' || (d.id === p.id && d.result === 'rejected') ||
           ['expired', 'invalid request', 'invalid body'].includes(d.error))) {
        restoreSentText(tk, p.text); repaintComposer(); paint();
      }
      return;
    }
    if (d.error === 'boot-changed') {
      if (addBody) restoreSentText(tk, p.text);
      repaintComposer();
      return reboot(body, d);
    }
    if (stale(p)) return paint();
    if (d.bootId === body.bootId) apply(tk, d);
    if (addBody && d.status >= 400 && d.status < 500 && ['expired', 'invalid request', 'invalid body'].includes(d.error)) {
      close(tk, p, true); tell('expired', tk); return sync(tk);
    }
    if (d.bootId === p.bootId && d.id === p.id && ['listed', 'started', 'removed', 'rejected'].includes(d.result)) {
      close(tk, p, d.result === 'rejected' || (p.cancel && d.result === 'removed'));
      if (d.reason) tell(d.reason, tk);
      if (p.cancel && d.result === 'started') tell('started', tk);
      return;
    }
    p.tries = attempt; paint();
    setTimeout(() => { if (pending(tk) === p) check(tk, null, attempt + 1); }, addBody ? 0 : backoff(attempt));
  }
  function cancel(tk, p) {
    if (pending(tk) !== p || stale(p)) return paint();
    const copy = copies.get(tk);
    copy.pending = { ...p, cancel: true };
    if (!persist(tk)) { copy.pending = p; return; }
    paint(); check(tk);
  }
  const addButton = document.getElementById('next-add');
  function blocked(tk, v, text) {
    if (pendingAttachments.length || replyingTo) return 'plain';
    if (text.startsWith('/')) return 'slash';
    if (orderLanes.has(tk)) return 'lane';
    if (pending(tk)) return 'pending';
    if (!v?.issuedAt) return 'loading';
    if (v.items.length >= 20) return 'full';
  }
  function paintAdd() {
    const tk = activeThreadKey, text = input.value.trim();
    addButton.hidden = !activeTurns.has(tk) || !text || !!blocked(tk, views.get(tk), text);
  }
  function add() {
    const tk = activeThreadKey, v = views.get(tk), text = input.value.trim();
    if (!text) return;
    const reason = blocked(tk, v, text);
    if (reason) {
      tell(reason);
      if (reason === 'loading' || reason === 'full') sync(tk);
      return;
    }
    const id = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    const p = { id, text, bootId: v.bootId, sentAt: Date.now() };
    const body = { op: 'add', id, text, bootId: v.bootId, issuedAt: v.issuedAt, seenAttention: v.attention,
      outboundChannels: typeof getEgressChannels === 'function' ? getEgressChannels() : [] };
    const previous = copies.get(tk);
    copies.set(tk, { ...previous, bootId: v.bootId, pending: p });
    if (!persist(tk)) {
      if (previous) copies.set(tk, previous); else copies.delete(tk);
      return;
    }
    input.value = growWrap.dataset.replicatedValue = '';
    window.clearChatDraft?.(tk); window.histReset?.(); slashClose(); window.clearChatSuggestion?.();
    repaintComposer(); focusChatInput(); sending.add(p); paint(); check(tk, body);
  }
  async function change(tk, v, op, id, beforeId) {
    const body = { op, id, beforeId, rev: v.rev, bootId: v.bootId, seenAttention: v.attention };
    const d = await request(tk, body);
    if (d.error === 'boot-changed') return reboot(body, d);
    if (!apply(tk, d)) { tell('refresh', tk); return sync(tk); }
    if (d.reason) tell(d.reason, tk);
    if (d.result === 'started' || (op === 'move' && d.result === 'removed')) tell(d.result, tk);
  }
  // 일반 전송: 응답 유실과 거절은 다르다. 같은 글도 전송별로 따로 확인한다.
  function confirm(tk, id, status) {
    const key = JSON.stringify([tk, id]);
    if (receipts.has(key)) receipts.get(key).status = status;
    if (unknown.delete(key)) { save('chat.unconfirmed', unknown, tk); paint(); }
  }
  function track(tk, id, text) {
    const key = JSON.stringify([tk, id]);
    const receipt = {
      warn() { unknown.set(key, { tk, id, text }); save('chat.unconfirmed', unknown, tk); paint(); },
      finish() { receipts.delete(key); },
    };
    receipts.set(key, receipt);
    return receipt;
  }
  // 편집권은 페이지 메모리에만 둔다. 복제 탭·새로고침은 인계 후에만 저장 가능하다.
  const owners = new Map(), folded = new Set(), drafts = new Map();
  const prefix = 'next.edit.';
  const keyOf = (tk, v, x) => prefix + JSON.stringify([tk, v.bootId, x.id, x.edit, v.bootStartedAt]);
  function stash(tk, key, value) {
    drafts.set(key, value);
    try { localStorage.setItem(key, value); return true; }
    catch { tell('storage', tk); return false; }
  }
  function forget(tk, key) {
    try { localStorage.removeItem(key); drafts.delete(key); }
    catch { tell('storage', tk); }
  }
  function readDraft(key) {
    try { return drafts.get(key) ?? localStorage.getItem(key); }
    catch { return drafts.get(key); }
  }
  async function begin(tk, v, x) {
    const body = { op: x.edit ? 'takeover' : 'edit', id: x.id, edit: x.edit || 0, bootId: v.bootId, rev: v.rev };
    const d = await request(tk, body);
    if (d.error === 'boot-changed') return reboot(body, d);
    if (!apply(tk, d)) { tell('refresh', tk); return sync(tk); }
    const current = views.get(tk)?.items.find(y => y.id === x.id);
    if (d.status !== 200 || !current?.edit || current.edit !== d.rev || d.bootId !== v.bootId)
      return tell(d.result === 'started' ? 'started' : 'conflict', tk);
    const key = keyOf(tk, v, current);
    const area = document.createElement('textarea');
    area.rows = 2; area.setAttribute('aria-label', label('edit'));
    area.value = (x.edit && readDraft(keyOf(tk, v, x))) ?? x.text;
    const owner = { tk, area, id: x.id, edit: current.edit, bootId: v.bootId };
    owners.set(key, owner);
    area.addEventListener('input', () => stash(tk, key, area.value));
    area.addEventListener('compositionstart', () => { owner.composing = true; });
    area.addEventListener('compositionend', () => { owner.composing = false; stash(tk, key, area.value); });
    if (area.value !== current.text) stash(tk, key, area.value);
    folded.delete(tk); paint();
    if (tk === activeThreadKey) { area.focus(); area.setSelectionRange?.(area.value.length, area.value.length); }
  }
  async function finish(key, op) {
    const owner = owners.get(key);
    if (!owner || owner.busy || owner.composing) return;
    const { tk, id, edit, bootId, area } = owner;
    if (op === 'save' && !area.value.trim()) return area.focus();
    owner.busy = area.readOnly = true;
    const body = { op, id, edit, bootId, text: op === 'save' ? area.value : undefined };
    const d = await request(tk, body);
    owner.busy = area.readOnly = false;
    if (d.error === 'boot-changed') return reboot(body, d);
    if (boot?.bootId !== bootId) return;
    if (d.status === 200 && d.bootId === bootId && d.id === id) forget(tk, key);
    else tell(d.reason === 'plain' ? 'slash' : d.reason || 'refresh', tk);
    if (!apply(tk, d)) sync(tk);
    paint();
  }
  function node(tag, cls, text = '') {
    const el = document.createElement(tag); el.className = cls; el.textContent = text; return el;
  }
  function button(el, text, click, disabled = false, name = text) {
    const b = node('button', '', text);
    b.type = 'button'; b.disabled = disabled; b.setAttribute('aria-label', name);
    b.addEventListener('click', click); el.appendChild(b); return b;
  }
  let drag;
  function controls(el, tk, v, x, i) {
    const { items } = v;
    const menu = node('div', 'next-menu'); menu.hidden = true;
    const grip = button(el, '⠿', () => toggle(!menu.hidden), false, label('move') + ' ' + (i + 1));
    function toggle(hide) {
      menu.hidden = hide; grip.setAttribute('aria-expanded', String(!hide));
      if (hide) grip.focus(); else [...menu.children].find(b=>!b.disabled)?.focus();
    }
    grip.className = 'next-grip'; grip.draggable = true; grip.setAttribute('aria-expanded','false');
    grip.ondragstart = e => { drag = { v, i }; e.dataTransfer.setData('application/x-next-request', x.id); };
    grip.ondragend = () => { drag = null; };
    function target(e) {
      if (drag?.v !== v) return;
      const r = el.getBoundingClientRect(), at = i + Number(e.clientY > r.top + r.height / 2);
      if (at === drag.i || at === drag.i + 1 || items.slice(Math.min(at,drag.i), Math.max(at,drag.i)).some(y=>y.edit)) return;
      e.preventDefault(); return at;
    }
    el.ondragover = e => {
      const at = target(e); el.dataset.drop = at == null ? '' : at === i ? 'before' : 'after';
    };
    el.ondragleave = () => { el.dataset.drop = ''; };
    el.ondrop = e => {
      const at = target(e); el.dataset.drop = '';
      if (at != null) change(tk, v, 'move', items[drag.i].id, items[at]?.id ?? null);
      drag = null;
    };
    const move = before => { toggle(true); change(tk, v, 'move', x.id, before); };
    button(menu, label('up'), () => move(items[i-1].id), !i || !!items[i-1]?.edit);
    button(menu, label('down'), () => move(items[i+2]?.id ?? null), !items[i+1] || !!items[i+1].edit);
    button(menu, label('cancel'), () => toggle(true));
    el.addEventListener('keydown', e => { if (e.key === 'Escape' && !e.isComposing) toggle(true); });
    const text = button(el, x.text, () => begin(tk,v,x), false, label('edit') + ': ' + x.text);
    text.className = 'next-text'; text.title = x.text;
    button(el, '×', () => change(tk,v,'remove',x.id), false, label('remove') + ' ' + (i+1));
    el.appendChild(menu);
  }
  const list = node('div','next-cards'), head = node('div','next-head'), alerts = node('div','next-alerts');
  panel.addEventListener('keydown', e => e.stopPropagation());
  let shown;
  function cards(tk, v) {
    const items = v?.items || [], closed = folded.has(tk);
    if (shown !== tk) { list.replaceChildren(); shown = tk; drag = null; }
    if (!items.length) { head.replaceChildren(); list.replaceChildren(); return; }
    const toggle = button(head, label('title'), () => {
      if (closed) folded.delete(tk); else folded.add(tk);
      paint(); head.querySelector('button')?.focus();
    }, false, label('title') + ' ' + items.length);
    toggle.setAttribute('aria-expanded', String(!closed));
    toggle.appendChild(node('span','next-count',String(items.length)));
    if (closed) toggle.appendChild(node('span','next-preview',items[0].text));
    toggle.appendChild(node('span','',closed ? '⌃' : '⌄'));
    list.hidden = closed;
    if (closed) return;
    // 앞 카드가 사라져도 편집 노드 자체를 분리하지 않는다(IME·선택 영역).
    const keep = new Set(items.map(x => x.edit && owners.get(keyOf(tk,v,x))?.card).filter(Boolean));
    for (const child of [...list.children]) if (!keep.has(child)) child.remove();
    items.forEach((x,i) => {
      const key = keyOf(tk,v,x), owner = owners.get(key);
      if (owner?.card?.parentNode === list) return;
      const el = node('div','next-item');
      if (owner) {
        owner.card = el; el.classList.add('next-editor'); el.appendChild(owner.area);
        button(el,label('cancel'),()=>finish(key,'discard'));
        button(el,label('save'),()=>finish(key,'save')).className = 'next-save';
      } else if (x.edit) {
        el.appendChild(node('span','next-text',x.text));
        button(el,label('takeover'),()=>begin(tk,v,x));
      } else controls(el,tk,v,x,i);
      list.insertBefore(el,list.children[i] || null);
    });
  }
  function paint() {
    paintAdd();
    const tk = activeThreadKey, v = views.get(tk), p = boot && pending(tk);
    head.replaceChildren(); alerts.replaceChildren();
    function row(text) { const el = node('div','',text); alerts.appendChild(el); return el; }
    if (v?.rev >= 0) {
      const live = new Set(v.items.filter(x=>x.edit).map(x=>keyOf(tk,v,x)));
      for (const [key,o] of owners) if (o.tk === tk && !live.has(key)) owners.delete(key);
      const keys = new Set(drafts.keys());
      try {
        for (let i=0; i<localStorage.length; i++) {
          const k = localStorage.key(i); if (k?.startsWith(prefix)) keys.add(k);
        }
      } catch { /* 저장 실패 시 페이지 사본 유지 */ }
      for (const key of keys) {
        if (!key.startsWith(prefix + JSON.stringify([tk]).slice(0,-1) + ',') || live.has(key)) continue;
        // storage 이벤트가 서버 목록보다 먼저 올 수 있다. 이전임이 확인된 사본만 닫을 수 있다.
        let parts;
        try { parts = JSON.parse(key.slice(prefix.length)); } catch { continue; }
        const [, bootId, , edit, started] = parts;
        if (bootId === v.bootId ? edit > v.rev : started >= v.bootStartedAt) continue;
        const text = readDraft(key);
        if (text != null) button(row(label('copy') + '\n' + text),'×',()=>{ forget(tk, key); paint(); },false,label('dismiss'));
      }
    }
    if (copies.get(tk)?.reset) {
      button(row(label('restart')), '✕', () => {
        delete copies.get(tk).reset; persist(tk); paint();
      });
    }
    for (const u of unknown.values()) if (u.tk === tk) {
      button(row(label('unknown') + '\n' + u.text), '✕', () => confirm(tk, u.id, 'dismissed'));
    }
    if (v?.holds.length) {
      const notice = row(label('hold') + ': ' + v.holds.map(label).join(', '));
      button(notice, label('resume'), () => change(tk, v, 'resume'));
    }
    if (p) {
      if (sending.has(p)) row(label('adding'));
      if (!sending.has(p)) {
        const old = stale(p);
        const el = row(label(old ? 'old' : p.cancel ? 'cancelling' : p.tries > 2 ? 'unresolved' : 'pending') + '\n' + p.text);
        if (old) {
          button(el, label('restore'), () => close(tk, p, true));
          button(el, '✕', () => close(tk, p, false));
        } else if (!p.cancel) button(el, label('cancel'), () => cancel(tk, p));
      }
    }
    cards(tk, v);
    panel.hidden = !head.childElementCount && !alerts.childElementCount;
  }
  panel.replaceChildren(alerts, head, list);
  window.addEventListener('storage', e => {
    if (e.key?.startsWith(prefix) && !owners.has(e.key)) { drafts.delete(e.key); paint(); }
  });
  addButton.addEventListener('click', () => { paintAdd(); if (!addButton.hidden) add(); });
  // 10분 접수 시한은 누르기 전 받은 시각에서 잰다. 클릭 후 갱신·자동 재전송 금지.
  const refresh = () => { if (!document.hidden) sync(activeThreadKey); };
  setInterval(refresh, 5 * 60_000);
  document.addEventListener('visibilitychange', refresh);
  sync(activeThreadKey);
  for (const [tk, c] of copies) if (tk !== activeThreadKey && c.pending) sync(tk);
  return { sync, changed, add, paintAdd, track, confirm,
    closing(tk) { if (views.get(tk)?.items.length) tell('archiveNotice'); },
    mark(tk) { const v = views.get(tk); return { bootId: v?.bootId ?? null, starts: v?.starts ?? 0 }; },
  };
})();
