      // ── 확장 가능 컨텍스트메뉴 프리미티브 ────────────────────────────────────
      // 계약: _workspace/context-menu_architect_contract.md. 프리미티브 하나(이 파일) + 뷰별
      // provider 등록(§2.1) — 코어는 ctx.type 으로 switch 하지 않는다(provider 맵 lookup 만,
      // §0 단방향 준수). 채팅 #stream·가상화·누수가드 미접촉(이 파일은 오버레이 하나만 소유).
      // 로드순서: util.js 직후(뷰 모듈들이 registerMenuItems 호출하려면 이 파일이 먼저 실행돼야
      // 함) — js/_manifest.json + index.html 순서 참조.

      // type -> Set<providerFn>. providerFn(ctx) => MenuItem[](동기, 열 때마다 호출).
      const menuProviders = new Map();
      // handler name -> fn(ctx, args). kind:"builtin" 액션이 이 이름으로 조회(코어는 handler
      // 구현을 모름 — 각 뷰 모듈이 자기 이름으로 등록, §0 준수).
      const builtinHandlers = new Map();

      const registerMenuItems = (type, providerFn) => {
        if (typeof type !== "string" || type === "" || typeof providerFn !== "function") return;
        if (!menuProviders.has(type)) menuProviders.set(type, new Set());
        menuProviders.get(type).add(providerFn);
      };

      const registerBuiltinHandler = (name, fn) => {
        if (typeof name !== "string" || name === "" || typeof fn !== "function") return;
        builtinHandlers.set(name, fn);
      };

      // ── 외부 기여(§2.3) — 기동 시 1회 fetch·캐시. 404/빈응답/네트워크실패 = graceful(빈 맵).
      // 백엔드가 아직 없어도(엔드포인트 미구현) 무해 — catch 로 조용히 빈 상태 유지.
      // 외부 기여 인덱스 — type -> MenuItem[]. 실제 엔드포인트(plugins/http-bridge) 응답 shape 은
      // 평탄 배열 `{ items: [{ id, type, label, icon?, action, group?, danger? }, …] }`(각 항목이
      // 자기 type 을 실음) — fetch 직후 type 별로 인덱싱해 둔다. 구버전/그룹 shape(`{ [type]:
      // MenuItem[] }`)도 방어적으로 함께 받아준다(그대로 merge, 어느 쪽이 와도 무해).
      let externalMenuIndex = new Map(); // type -> MenuItem[]
      let externalMenuFetched = false;
      const indexExternalMenuItems = (data) => {
        const idx = new Map();
        const addTo = (type, item) => {
          if (typeof type !== "string" || type === "" || !item) return;
          if (!idx.has(type)) idx.set(type, []);
          idx.get(type).push(item);
        };
        if (data && Array.isArray(data.items)) {
          for (const it of data.items) if (it && typeof it.type === "string") addTo(it.type, it);
        } else if (data && typeof data === "object" && !Array.isArray(data)) {
          // 방어적 폴백 — { [type]: MenuItem[] } 그룹 shape.
          for (const [type, arr] of Object.entries(data)) {
            if (Array.isArray(arr)) for (const it of arr) addTo(type, it);
          }
        }
        return idx;
      };
      const fetchExternalMenuItems = () => {
        if (externalMenuFetched) return;
        externalMenuFetched = true;
        fetch("/api/context-menu-items")
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => { externalMenuIndex = indexExternalMenuItems(data); })
          .catch(() => { externalMenuIndex = new Map(); });
      };
      fetchExternalMenuItems();

      // 항목 수집(§1.2) — 등록 provider(들) concat + 외부 기여(type 매칭) append. 외부 항목은
      // contributed:true 로 태깅(실행 시 보안 경계 재확인용, executeMenuAction 참조).
      /**
       * 이 대상에 보일 외부 기여 항목. 화면 종류를 모르는 일반 고리 둘 — `ctx.external === false` 면 하나도 합치지 않고,
       *  항목에 `ext` 가 있으면 `ctx.ext` 와 맞을 때만 낸다.
       * ★`children` 은 떼어 낸다 — 하위 항목엔 «외부» 표시가 이어지지 않아 실행 제한(`executeMenuAction`)을 비켜 간다. 서버 응답은 원래 한 단이다.
       * `ctx.send` 가 있는 대상에선 `group: default` 를 기본 묶음에 섞지 않는다 — 보내는 항목 위에 둔 안내보다 앞에 오지 않게.
       */
      const externalMenuItems = (type, ctx) => {
        if (ctx && ctx.external === false) return [];
        const groupOf = (it) => (!it.group || (it.group === "default" && ctx && ctx.send) ? "external" : it.group);
        return (externalMenuIndex.get(type) || [])
          .filter((it) => it && (it.ext === undefined || (Array.isArray(it.ext) && it.ext.includes(ctx ? ctx.ext : undefined))))
          .map((it) => Object.assign({}, it, { contributed: true, group: groupOf(it), children: undefined }));
      };
      const collectMenuItems = (type, ctx) => {
        const items = [];
        const set = menuProviders.get(type);
        if (set) for (const fn of set) {
          try {
            const got = fn(ctx) || [];
            for (const it of got) if (it) items.push(it);
          } catch (err) {
            console.warn("context-menu: provider 실패(" + type + "):", err && err.message ? err.message : err);
          }
        }
        items.push(...externalMenuItems(type, ctx));
        return items;
      };

      // ── 렌더 + 위치 + teardown ────────────────────────────────────────────
      let menuEl = null;
      let menuTeardown = null;
      let menuFocusIndex = -1;
      // 연 버튼(opt-in `opts.returnFocus`) — Esc·항목 실행으로 닫을 때 포커스를 돌려줄 곳. 바깥 클릭·스크롤로 닫힐 땐 돌려주지 않는다.
      let menuReturnFocus = null;
      let menuAnchorEl = null; // 연 버튼(opts.anchor) — 그 버튼의 카드가 사라질 때 주인이 메뉴를 닫을 수 있게(`isMenuOpenAt`).

      /** 지금 열린 메뉴가 이 버튼에서 열렸나. */
      const isMenuOpenAt = (el) => menuEl !== null && !!el && menuAnchorEl === el;
      /** 메뉴가 떠 있나 — 아래에 깔린 창이 Esc 를 메뉴에 양보할 때 본다. */
      const isMenuOpen = () => menuEl !== null;

      const closeMenu = (restoreFocus) => {
        if (menuTeardown) { try { menuTeardown(); } catch {} menuTeardown = null; }
        if (menuEl && menuEl.parentElement) menuEl.parentElement.removeChild(menuEl);
        menuEl = null;
        menuAnchorEl = null;
        menuFocusIndex = -1;
        const back = menuReturnFocus;
        menuReturnFocus = null;
        if (restoreFocus === true && back && back.isConnected) back.focus({ preventScroll: true });
      };

      // 외부 기여 데이터가 endpoint/builtin 을 갖고 들어와도(백엔드가 이미 drop 하지만 belt-and-
      // suspenders, §0 코어는 데이터를 무조건 신뢰하지 않는다) 프론트에서도 재차 차단.
      const executeMenuAction = async (item, ctx) => {
        const action = item && item.action;
        if (!action || typeof action.kind !== "string") return;
        if (item.contributed && (action.kind === "endpoint" || action.kind === "builtin")) {
          console.warn("context-menu: 외부 기여 항목이 금지된 action(" + action.kind + ") 시도 — 무시");
          return;
        }
        // `ctx.send` = 이 대상은 비서에게 보내는 방법을 스스로 정한다(대상 재확인·보낼 대화). 그런 대상에서 외부 기여는 스킬 실행만 넘긴다.
        const send = ctx && typeof ctx.send === "function" ? ctx.send : null;
        if (send !== null && item.contributed && action.kind !== "invoke_skill") {
          console.warn("context-menu: 이 대상의 외부 기여는 invoke_skill 만 됩니다(" + action.kind + ") — 무시");
          return;
        }
        try {
          if (action.kind === "builtin") {
            const fn = builtinHandlers.get(action.handler);
            if (fn) await fn(ctx, action.args || {});
            else console.warn("context-menu: 미등록 builtin handler:", action.handler);
          } else if (action.kind === "navigate") {
            const view = action.view, tab = action.tab, drawer = action.drawer;
            if (view && typeof setActiveNav === "function") {
              setActiveNav(view);
              if (typeof setChatPanel === "function" && view === "chat") setChatPanel("chat");
            }
            if (tab && typeof setActiveTab === "function") setActiveTab(tab);
            if (drawer === "background" && typeof openBg === "function") openBg();
          } else if (send !== null && (action.kind === "send_message" || action.kind === "invoke_skill")) {
            await send(action);
          } else if (action.kind === "send_message" || action.kind === "invoke_skill") {
            // §2.4 — 템플릿은 ${label}/${targetId} 단순 치환만(엔진 금지, Q6 가드). invoke_skill 은
            // 고정 문구로 정규화. 전부 POST /api/messages(threadKey=ctx) — 모델 매개, 기존 승인/
            // 권한 게이트가 그대로 적용된다(§3). 기존 sendChatMessage(activeThreadKey 고정)와 달리
            // ctx.threadKey 를 명시 지정(잡/활동처럼 활성 탭과 다른 세션을 겨눌 수 있어 직접 POST).
            const label = ctx && ctx.label ? ctx.label : (ctx && ctx.targetId ? ctx.targetId : "");
            const targetId = ctx && ctx.targetId ? ctx.targetId : "";
            const text = action.kind === "invoke_skill"
              ? i18n("ctx.invokeSkill", { skill: String(action.skill || ""), kind: ctx && ctx.type ? ctx.type : i18n("ctx.target"), label })
              : String(action.template || "").replace(/\$\{label\}/g, label).replace(/\$\{targetId\}/g, targetId);
            if (text.trim() === "") return;
            const threadKey = (ctx && ctx.threadKey) || (typeof activeThreadKey !== "undefined" ? activeThreadKey : undefined);
            const correlationId = (self.crypto && self.crypto.randomUUID)
              ? self.crypto.randomUUID()
              : (String(Date.now()) + "-" + Math.random().toString(16).slice(2));
            await fetch("/api/messages", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text, threadKey, correlationId, seenNextStarts: window.nextQueue?.mark(threadKey) }),
            });
          } else if (action.kind === "endpoint") {
            if (action.method !== "POST" || typeof action.path !== "string") return;
            await fetch(action.path, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(action.body || {}),
            });
          }
        } catch (err) {
          console.warn("context-menu: action 실행 실패:", err && err.message ? err.message : err);
        }
      };

      const runMenuItem = async (item, ctx) => {
        if (item.enabled === false) return;
        // `confirm` = 항목이 자기 확인 문구를 준다(일반 문구로는 무엇을 하는지 안 보일 때).
        if (item.danger && !window.confirm(item.confirm || i18n("ctx.confirm", { what: item.label || i18n("ctx.thisAction") }))) return;
        closeMenu(true); // §1.3 — 실행 시 항상 닫음(성공/실패 무관, 에러는 메뉴 밖 토스트/로컬챗에 표기).
        await executeMenuAction(item, ctx);
      };

      // group 정렬 — 등장 순서 유지, danger 는 강제로 맨 끝 그룹(§1.2). 그룹 사이 구분선.
      const buildMenuDom = (items, ctx) => {
        const el = document.createElement("div");
        el.className = "ctx-menu";
        el.setAttribute("role", "menu");
        const groups = new Map();
        const order = [];
        for (const it of items) {
          const g = it.danger ? "__danger__" : (it.group || "default");
          if (!groups.has(g)) { groups.set(g, []); order.push(g); }
          groups.get(g).push(it);
        }
        if (groups.has("__danger__")) {
          order.splice(order.indexOf("__danger__"), 1);
          order.push("__danger__");
        }
        order.forEach((g, gi) => {
          if (gi > 0) {
            const sep = document.createElement("div");
            sep.className = "cm-sep";
            el.appendChild(sep);
          }
          for (const it of groups.get(g)) {
            if (it.header) { // 제목·안내 줄 — 누를 수 없고 포커스도 안 받는다.
              const h = document.createElement("div"); h.className = "cm-header"; h.textContent = it.label || "";
              el.appendChild(h);
              continue;
            }
            const enabled = it.enabled !== false;
            const row = document.createElement("div");
            row.className = "cm-item" + (it.danger ? " cm-danger" : "") + (enabled ? "" : " cm-disabled");
            row.setAttribute("role", "menuitem");
            row.tabIndex = -1;
            if (it.icon) {
              const ic = document.createElement("span"); ic.className = "cm-icon"; ic.textContent = it.icon;
              row.appendChild(ic);
            }
            const lb = document.createElement("span"); lb.className = "cm-label"; lb.textContent = it.label || it.id || "";
            if (it.detail) {
              // 설명 줄 — 이름 아래에 **줄바꿈해서 끝까지** 보인다. 한 줄 말줄임이면 커맨드 설명이 잘려 볼 길이 없었다(정태님 10-18 · 모바일은 hover 도 없다).
              const box = document.createElement("span"); box.className = "cm-text";
              const dt = document.createElement("span"); dt.className = "cm-detail"; dt.textContent = it.detail;
              box.append(lb, dt);
              row.classList.add("cm-two-line");
              row.appendChild(box);
            } else row.appendChild(lb);
            const hasSub = Array.isArray(it.children) && it.children.length > 0;
            if (hasSub) {
              // ★하위 메뉴 — 마우스는 올리면 펼친다(관례). 터치·클릭·Enter 는 눌러서 펼친다(올려 둘 마우스가 없다).
              row.classList.add("cm-has-sub");
              row.setAttribute("aria-haspopup", "menu");
              row.setAttribute("aria-expanded", "false");
              const ar = document.createElement("span"); ar.className = "cm-sub-arrow"; ar.textContent = "›";
              row.appendChild(ar);
              row.addEventListener("pointerenter", (ev) => { if (ev.pointerType === "mouse") openSubmenu(el, row, it.children, ctx); });
              row.addEventListener("click", (ev) => {
                ev.stopPropagation();
                const sub = openSubmenu(el, row, it.children, ctx);
                if (ev.detail === 0) { const f = sub.querySelector(".cm-item:not(.cm-disabled)"); if (f) f.focus(); } // 키보드로 열었으면 안으로
              });
            } else {
              // 다른 줄에 올라가면 이 단의 열린 하위 메뉴를 닫는다.
              row.addEventListener("pointerenter", (ev) => { if (ev.pointerType === "mouse") closeSubmenu(el); });
              if (enabled) row.addEventListener("click", (ev) => { ev.stopPropagation(); void runMenuItem(it, ctx); });
            }
            el.appendChild(row);
          }
        });
        return el;
      };

      // ── 하위 메뉴 ── 부모 메뉴 **안에** 붙인다(position:fixed 라 화면 기준) — 그래야 바깥 클릭 판정(el.contains)과
      //  닫기(menuEl.remove)가 하위 메뉴까지 그대로 덮는다. 한 단에 하나만 열린다.
      const closeSubmenu = (parentEl) => {
        const open = parentEl._cmSub;
        if (!open) return;
        closeSubmenu(open.el);
        open.el.remove();
        open.row.classList.remove("cm-open");
        open.row.setAttribute("aria-expanded", "false");
        parentEl._cmSub = null;
      };
      const openSubmenu = (parentEl, row, children, ctx) => {
        if (parentEl._cmSub && parentEl._cmSub.row === row) return parentEl._cmSub.el;
        closeSubmenu(parentEl);
        const sub = buildMenuDom(children, ctx);
        sub.classList.add("cm-sub");
        sub._cmParentRow = row;
        parentEl.appendChild(sub);
        const vw = window.innerWidth, vh = window.innerHeight;
        const pr = parentEl.getBoundingClientRect(), rr = row.getBoundingClientRect(), sr = sub.getBoundingClientRect();
        let x = pr.right - 4;
        if (x + sr.width > vw - 8) x = Math.max(8, pr.left - sr.width + 4); // 오른쪽에 자리가 없으면 왼쪽으로
        let y = rr.top - 7;
        if (y + sr.height > vh - 8) y = Math.max(8, vh - sr.height - 8);
        sub.style.left = x + "px";
        sub.style.top = y + "px";
        parentEl._cmSub = { row, el: sub };
        row.classList.add("cm-open");
        row.setAttribute("aria-expanded", "true");
        return sub;
      };

      // 위치 — anchor rect 또는 pos 좌표 기준, 뷰포트 클램프(넘치면 flip). anchor 우선(opts.anchor).
      const positionMenu = (el, opts) => {
        document.body.appendChild(el); // 크기 측정 위해 먼저 붙임.
        const vw = window.innerWidth, vh = window.innerHeight;
        let x, y;
        if (opts.anchor && typeof opts.anchor.getBoundingClientRect === "function") {
          const r = opts.anchor.getBoundingClientRect();
          x = opts.align === "end" ? r.right : r.left;
          y = r.bottom + 4;
        } else if (opts.pos) {
          x = opts.pos.x; y = opts.pos.y;
        } else {
          x = vw / 2; y = vh / 2;
        }
        const rect = el.getBoundingClientRect();
        if (x + rect.width > vw - 8) x = Math.max(8, vw - rect.width - 8);
        if (y + rect.height > vh - 8) {
          if (opts.anchor && typeof opts.anchor.getBoundingClientRect === "function") {
            const r = opts.anchor.getBoundingClientRect();
            y = Math.max(8, r.top - rect.height - 4);
          } else {
            y = Math.max(8, y - rect.height);
          }
        }
        if (x < 8) x = 8;
        if (y < 8) y = 8;
        el.style.left = x + "px";
        el.style.top = y + "px";
      };

      // teardown — 바깥 클릭(capture pointerdown)·Esc·스크롤/리사이즈, 단일 해제 함수로 묶는다
      // (누수 0, §1.3). 키보드: ↑/↓ 이동, Enter 실행, Esc 닫기.
      const attachMenuBehavior = (el) => {
        const onDocPointerDown = (ev) => { if (!el.contains(ev.target)) closeMenu(); };
        const onKeydown = (ev) => {
          // 지금 포커스가 있는 단(하위 메뉴면 그 단)의 줄만 오간다.
          const active = document.activeElement;
          const level = active && el.contains(active) ? active.closest(".ctx-menu") : el;
          const focusable = Array.from(level.querySelectorAll(".cm-item:not(.cm-disabled)")).filter((r) => r.closest(".ctx-menu") === level);
          if (ev.key === "Escape") { ev.preventDefault(); closeMenu(true); return; }
          if (!focusable.length) return;
          menuFocusIndex = focusable.indexOf(active);
          if (ev.key === "ArrowRight" && active && active.classList.contains("cm-has-sub")) {
            ev.preventDefault();
            active.click(); // 펼치고 안으로(키보드 클릭은 detail 0)
            return;
          }
          if (ev.key === "ArrowLeft" && level !== el && level._cmParentRow) {
            ev.preventDefault();
            const row = level._cmParentRow;
            closeSubmenu(row.closest(".ctx-menu"));
            row.focus();
            return;
          }
          if (ev.key === "ArrowDown") {
            ev.preventDefault();
            menuFocusIndex = (menuFocusIndex + 1) % focusable.length;
            focusable[menuFocusIndex].focus();
          } else if (ev.key === "ArrowUp") {
            ev.preventDefault();
            menuFocusIndex = (menuFocusIndex - 1 + focusable.length) % focusable.length;
            focusable[menuFocusIndex].focus();
          } else if (ev.key === "Enter") {
            ev.preventDefault();
            if (menuFocusIndex >= 0 && focusable[menuFocusIndex]) focusable[menuFocusIndex].click();
          }
        };
        // ★메뉴 **안** 스크롤은 닫는 사유가 아니다 (2026-10-09) — 메뉴는 창 높이로 묶여(app.css) 길면 스스로 스크롤하고,
        //  그걸 바깥 스크롤처럼 닫으면 아래 항목에 영영 못 닿는다. 그 단의 열린 하위 메뉴만 접는다(고정 위치라 줄을 못 따라간다).
        const onScroll = (ev) => {
          const t = ev && ev.target;
          if (t && t.nodeType === 1 && el.contains(t)) {
            if (t.classList.contains("ctx-menu")) closeSubmenu(t);
            return;
          }
          closeMenu();
        };
        const onResize = () => closeMenu();
        document.addEventListener("pointerdown", onDocPointerDown, true);
        document.addEventListener("keydown", onKeydown, true);
        window.addEventListener("scroll", onScroll, true); // capture — 내부 스크롤 컨테이너도.
        window.addEventListener("resize", onResize);
        return () => {
          document.removeEventListener("pointerdown", onDocPointerDown, true);
          document.removeEventListener("keydown", onKeydown, true);
          window.removeEventListener("scroll", onScroll, true);
          window.removeEventListener("resize", onResize);
        };
      };

      // ── 공개 진입점 ───────────────────────────────────────────────────────
      // openMenu(type, ctx, opts) — type=ctx.type(provider 매칭 키), opts={anchor|pos, align?}.
      const openMenu = (type, ctx, opts) => {
        closeMenu(); // 한 번에 한 메뉴만(§1.3).
        const safeCtx = (ctx && typeof ctx === "object") ? ctx : {};
        if (!safeCtx.type) safeCtx.type = type;
        const items = collectMenuItems(type, safeCtx);
        if (!items.length) return;
        const el = buildMenuDom(items, safeCtx);
        positionMenu(el, opts || {});
        menuTeardown = attachMenuBehavior(el);
        menuEl = el;
        menuReturnFocus = opts && opts.returnFocus ? opts.returnFocus : null;
        menuAnchorEl = opts && opts.anchor ? opts.anchor : null;
        const first = el.querySelector(".cm-item:not(.cm-disabled)");
        if (first) { menuFocusIndex = 0; first.focus(); }
      };

      // ── 트리거 헬퍼(§1.1) — 한 곳에서 재사용, 각자 openMenu 호출 ──────────────
      // ctxFn(ev) => MenuContext(위임 안전 — 이벤트 시점에 대상 컨텍스트 생성).
      // ★<span role="button">(<button> 아님) — 세션 탭처럼 hostEl 자체가 <button> 인 경우가 있어
      // (nested <button> 은 무효 HTML·클릭 버블 꼬임) 기존 .st-x(탭 닫기) 컨벤션과 동일하게 span
      // 으로 클릭·키보드(Enter/Space) 를 직접 배선한다.
      /**
       * ⋯ 메뉴 버튼을 카드에 붙인다.
       *
       * ★`opts.first` = 흐름 **맨 앞**에 넣는다. sticky+float 로 우상단에 띄우려면 흐름의
       *  처음에 있어야 한다(뒤에 있으면 그 위치부터 떠서 본문 아래로 내려간다).
       *  절대배치 시절엔 순서가 무관했다 — 그래서 append 였다.
       * `opts.returnFocus` = Esc·항목 실행으로 닫히면 이 버튼으로 포커스를 돌려준다(예약 카드 ⋮, 2026-11-12).
       */
      const attachKebab = (hostEl, type, ctxFn, opts) => {
        if (!hostEl) return null;
        const btn = document.createElement("span");
        btn.className = "cm-kebab"; btn.textContent = "⋯"; btn.title = i18n("common.menu");
        btn.setAttribute("role", "button"); btn.tabIndex = 0;
        const trigger = (ev) => {
          ev.stopPropagation();
          if (ev.preventDefault) ev.preventDefault();
          const ctx = ctxFn(ev);
          if (ctx) openMenu(type, ctx, { anchor: btn, align: "end", returnFocus: opts && opts.returnFocus === true ? btn : null });
        };
        btn.addEventListener("click", trigger);
        btn.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") trigger(ev); });
        if (opts && opts.first === true && hostEl.firstChild) hostEl.insertBefore(btn, hostEl.firstChild);
        else hostEl.appendChild(btn);
        return btn;
      };

      // pointerdown(터치/펜만 — 마우스는 우클릭 경로와 중복이라 제외) ~500ms. pointermove 가
      // 임계(≈10px) 넘으면 스크롤로 간주해 취소(§1.3 충돌 회피). 메뉴 뜬 뒤에만 선택 억제되므로
      // 스크롤·텍스트 선택 방해 0.
      const LONG_PRESS_MOVE = 10, LONG_PRESS_MS = 500;
      /**
       * `opts.guard`(2026-12-22) — 누르면 다른 일(열기·이동)이 일어나는 대상을 문서에서 한 번에 받을 때. **한 번 누르면 메뉴 하나**, 손을 뗄 때의
       *  클릭은 삼킨다. 주지 않으면 종전 그대로다(작업·프로젝트·위젯).
       */
      const attachLongPress = (el, type, ctxFn, opts) => {
        if (!el) return;
        if (opts && opts.guard === true) { attachGuardedLongPress(el, type, ctxFn); return; }
        let timer = null, startX = 0, startY = 0, moved = false;
        const THRESH = LONG_PRESS_MOVE, DURATION = LONG_PRESS_MS;
        const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
        el.addEventListener("pointerdown", (ev) => {
          if (ev.pointerType === "mouse") return;
          moved = false; startX = ev.clientX; startY = ev.clientY;
          clear();
          timer = setTimeout(() => {
            timer = null;
            if (moved) return;
            const ctx = ctxFn(ev);
            if (ctx) openMenu(type, ctx, { pos: { x: ev.clientX, y: ev.clientY } });
          }, DURATION);
        });
        el.addEventListener("pointermove", (ev) => {
          if (!timer) return;
          if (Math.abs(ev.clientX - startX) > THRESH || Math.abs(ev.clientY - startY) > THRESH) { moved = true; clear(); }
        });
        el.addEventListener("pointerup", clear);
        el.addEventListener("pointercancel", clear);
        el.addEventListener("pointerleave", clear);
      };

      /** 누르기가 끝난 뒤 늦게 오는 `click`·`contextmenu` 를 기다리는 시한 — 다음 조작(누름·키)이 먼저 오면 그때 푼다. */
      const LONG_PRESS_RELEASE_MS = 800;
      /**
       * `attachLongPress` 의 보호 모드. 상태는 누르기 하나(`press`)뿐이다.
       *  - `pending` 성립 전 — 0.5초 타이머와 브라우저의 `contextmenu` 중 **먼저 온 것**이 성립이다(다른 쪽은 버린다).
       *    10px 이동·`pointercancel`·두 번째 손가락·손 떼기·누른 요소 제거면 메뉴를 열지 않는다.
       *  - `opened` 성립 — 뒤따르는 `click`·`contextmenu` 는 대상이 무엇이든 막는다(열린 메뉴 항목이 손을 떼며 눌리지 않게). 메뉴가 닫혀도 남는다.
       *  - `ended` 손을 뗌 — 다음 `pointerdown`·`keydown` 이나 짧은 시한에 푼다.
       *  대상이 아닌 곳(`ctxFn` 이 null)에서 시작한 누르기엔 관여하지 않는다. 캡처에서 받는다 — 아래 요소가 전파를 멈춰도 판정이 갈리지 않게.
       */
      const attachGuardedLongPress = (el, type, ctxFn) => {
        let press = null;
        const settle = (p) => { p.pending = false; clearTimeout(p.timer); };
        const establish = (p) => {
          settle(p);
          const ctx = p.ev.target.isConnected ? ctxFn(p.ev) : null; // 성립할 때의 값으로 다시 만든다
          if (!ctx) return;
          p.opened = true;
          openMenu(type, ctx, { pos: { x: p.ev.clientX, y: p.ev.clientY } });
        };
        const swallow = (ev) => { ev.preventDefault(); ev.stopImmediatePropagation(); };
        el.addEventListener("pointerdown", (ev) => {
          if (ev.isPrimary === false) { if (press) settle(press); return; } // 두 번째 손가락
          if (press) settle(press);
          press = null;
          if (ev.pointerType === "mouse" || !ctxFn(ev)) return;
          const p = { ev, pending: true, opened: false, ended: false, timer: 0 };
          p.timer = setTimeout(() => establish(p), LONG_PRESS_MS);
          press = p;
        }, true);
        el.addEventListener("pointermove", (ev) => {
          if (!press || !press.pending || ev.isPrimary === false) return;
          if (Math.abs(ev.clientX - press.ev.clientX) > LONG_PRESS_MOVE || Math.abs(ev.clientY - press.ev.clientY) > LONG_PRESS_MOVE) settle(press);
        }, true);
        const end = (ev) => {
          if (!press || press.ended || ev.isPrimary === false) return;
          const p = press;
          settle(p);
          p.ended = true;
          setTimeout(() => { if (press === p) press = null; }, LONG_PRESS_RELEASE_MS);
        };
        el.addEventListener("pointerup", end, true);
        el.addEventListener("pointercancel", end, true);
        el.addEventListener("keydown", () => { if (press && press.ended) press = null; }, true);
        el.addEventListener("contextmenu", (ev) => {
          if (!press) return;
          swallow(ev);
          if (press.pending) establish(press);
        }, true);
        el.addEventListener("click", (ev) => { if (press && press.opened) swallow(ev); }, true);
      };

      const attachContextMenu = (el, type, ctxFn) => {
        if (!el) return;
        el.addEventListener("contextmenu", (ev) => {
          ev.preventDefault();
          const ctx = ctxFn(ev);
          if (ctx) openMenu(type, ctx, { pos: { x: ev.clientX, y: ev.clientY } });
        });
      };
