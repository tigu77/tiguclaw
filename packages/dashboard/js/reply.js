      // ── 답글 인용(인바운드) — 특정 메시지에 답글로 입력 ──────────────────────────
      // 각 메시지 버블 hover 시 "↩ 답글" 버튼 lazy 주입(렌더 경로 무변경 = 델리게이션). 클릭 →
      // 입력창 위 인용 칩. 전송 시 그 원문을 replyToText 로 POST → 브리지가 IncomingMessage.replyToText
      // 로 실어 route 직전 인용 주입(telegram reply_to 와 동형·LLM-agnostic, 신규 백엔드 0).
      const chatReplyEl = document.getElementById("chat-reply");
      let replyingTo = null; // { text, label, ref?, at? }
      const clearReply = () => {
        replyingTo = null;
        window.nextQueue?.paintAdd();
        if (chatReplyEl) { chatReplyEl.hidden = true; chatReplyEl.textContent = ""; }
      };
      // ref = 답글 대상(2026-10-19) — 이력 말풍선은 대화 기록 행 id(`data-id`), 아직 id 가 없는 실시간 말풍선은 정확한 시각(`data-ts`,
      //  대화 기록과 같은 이벤트 시각 — 브리지가 같은 시각·발화자가 한 건일 때만 id 로 바꾼다). 둘 다 없으면 비운다 — 인용만 간다.
      // at = 그 말풍선의 화면 시각(`data-ts`) — 보낸 메시지 카드 위 «↩ 원문» 을 눌렀을 때 옮겨 갈 좌표(행 id 가 없는 말풍선도, 2026-10-23).
      const startReply = (text, label, ref, at) => {
        const t = String(text || "").trim();
        if (t === "" || !chatReplyEl) return;
        // ★원문을 **자르지 않는다** — 길이는 코어 한 곳(`reply-quote.ts` — 앞·끝을 남긴다)이 정한다. 여기서 앞 1,500자만 남기면 긴 답의
        //  **끝**(결론·질문)이 비서에게 안 갔다(10-06 에 코어로 모았는데 이 줄이 남아 있었다). 칩은 CSS 가 한 줄로 줄여 보여 준다.
        replyingTo = {
          text: t, label: label || i18n("common.message"),
          ...(ref ? { ref } : {}),
          ...(typeof at === "number" && Number.isFinite(at) ? { at } : {}),
        };
        chatReplyEl.textContent = "";
        const lb = document.createElement("span"); lb.className = "cr-label"; lb.textContent = "↩ " + replyingTo.label;
        const tx = document.createElement("span"); tx.className = "cr-text"; tx.textContent = replyingTo.text.replace(/\s+/g, " ");
        const x = document.createElement("button"); x.type = "button"; x.className = "cr-x"; x.textContent = "✕"; x.title = i18n("reply.cancel");
        x.addEventListener("click", clearReply);
        chatReplyEl.appendChild(lb); chatReplyEl.appendChild(tx); chatReplyEl.appendChild(x);
        chatReplyEl.hidden = false;
        window.nextQueue?.paintAdd();
        // 새로 지정한 답글 대상은 입력 정보가 접혀 있어도 보여야 한다 — 펼칠지는 접기 쪽(mobile-nav.js)이 정한다.
        if (typeof window.composerInfoAdded === "function") window.composerInfoAdded();
        // 답글은 "이제 쓰겠다" 는 명시적 행동 — 포커스가 가는 게 맞다(util.js 정책 참조).
        focusChatInput({ userIntendsToType: true });
      };
      // 메시지 카드 hover 시 ⋯ 메뉴 kebab 을 **카드 맨 윗라인 우측**에 1회 주입. 붙어있던
      // ↩답글 버튼은 폐지 — 답글은 ⋯ 메뉴 안(아래 registerMenuItems "message")에 있어 무손실.
      // 단순 버블(.ev.local)=head 우측 절대배치 / 턴그룹=turn-head flex 끝(margin-left:auto,
      // turn-count 겹침 회피). 툴 스텝(.act-line)엔 .chat-message 없어 무영향. 카드당 1회(가상화
      // detach 후에도 dataset 이 노드에 유지 = 재주입 0).
      /**
       * 긴 카드에서 ⋯ 버튼이 **보이는 영역을 따라다니게** 한다 (2026-08-23 사용자 요청).
       *
       * ★CSS `sticky` 로 안 된다 — 가상화가 창을 `translateY` 로 옮기고, 변환된 조상이
       *  sticky 의 기준을 깨뜨린다(실측: 버튼이 카드 끝에 남았고 재배치 때 노드도 갈렸다).
       *  그래서 절대배치 그대로 두고 `top` 만 스크롤에 맞춰 옮긴다 — 변환 안에서도
       *  예측 가능하다.
       * ★비용: 리스너는 **하나**고, 매 스크롤에 갱신하는 카드는 지금 hover 중인 **하나**뿐.
       *  카드마다 옵저버를 달면 목록 길이에 비례해 비싸진다(가상화가 그걸 피하려 있는 것).
       * 카드가 화면 안에 다 들어오면 원래 자리(7px)로 돌아간다 — 짧은 카드는 동작 변화 0.
       */
      let followed = null; // { host, btn }
      const KEBAB_TOP = 7;
      const syncFollowedKebab = () => {
        if (followed === null) return;
        const { host, btn } = followed;
        if (!host.isConnected || !btn.isConnected) { followed = null; return; }
        const sr = stream.getBoundingClientRect();
        const hr = host.getBoundingClientRect();
        // 카드 상단이 화면 위로 밀린 만큼 내려 보낸다. 카드 아래로는 안 넘어가게 clamp.
        const pushed = Math.max(0, sr.top - hr.top);
        const maxTop = Math.max(0, hr.height - btn.offsetHeight - KEBAB_TOP * 2);
        btn.style.top = `${Math.round(Math.min(pushed + KEBAB_TOP, maxTop))}px`;
      };
      const followKebab = (host, btn) => {
        if (!host || !btn) return;
        // 턴 그룹은 머리(flex)에 붙어 있어 `top` 이 없다 — 단순 버블(절대배치)만 따라간다.
        if (!host.classList || !host.classList.contains("local")) return;
        host.addEventListener("mouseenter", () => { followed = { host, btn }; syncFollowedKebab(); });
        host.addEventListener("mouseleave", () => {
          if (followed && followed.host === host) followed = null;
          btn.style.top = `${KEBAB_TOP}px`;
        });
        followed = { host, btn };
        syncFollowedKebab();
      };
      stream.addEventListener("scroll", syncFollowedKebab, { passive: true });

      stream.addEventListener("mouseover", (e) => {
        const msg = e.target && e.target.closest ? e.target.closest(".chat-message") : null;
        if (!msg) return;
        const host = msg.closest(".ev.local, .turn-group") || msg.parentElement;
        if (!host || host.dataset.kebabDone) return;
        host.dataset.kebabDone = "1";
        const turnHead = host.classList && host.classList.contains("turn-group")
          ? host.querySelector(":scope > .turn-head") : null;
        // 턴 머리는 flex 라 기존대로 끝에(margin-left:auto). 단순 버블은 sticky+float 이라
        // 흐름 **맨 앞**에 넣어야 우상단에 뜬다(app.css `.ev.local > .cm-kebab` 참조).
        const btn = attachKebab(turnHead || host, "message", () => messageCtxFromEl(msg));
        followKebab(host, btn);
      });

      // ── 컨텍스트메뉴(메시지, context-menu 계약 §2.2) — 답글(기존 startReply 재사용)·복사 ──
      const messageCtxFromEl = (msg) => {
        const host = msg.closest(".ev.local, .turn-group") || msg.parentElement;
        const typeEl = host ? host.querySelector(".type") : null;
        const label = typeEl && typeEl.textContent ? typeEl.textContent : i18n("common.message");
        const tsAttr = host && host.dataset ? host.dataset.ts : null;
        // ★`raw` = 마크다운 원문(있으면). 복사는 이걸 쓰고, **답글 인용은 `text`**(렌더된
        //  글)를 쓴다 — 인용은 입력창에 짧게 보이는 것이라 기호가 붙으면 읽기 나쁘다.
        //  두 쓰임이 다른 것을 원하므로 필드를 둘로 나눈다(하나로 합치면 한쪽이 손해다).
        return {
          type: "message",
          targetId: tsAttr || ("m" + Date.now()),
          label,
          text: msg.textContent,
          raw: (msg.dataset && msg.dataset.mdSrc) || msg.textContent,
          // ★접기/펴기가 겨눌 **카드 뿌리**. 직렬화되지 않는 자리다(ctx 는 어디서도 통째로
          //  JSON 이 되지 않는다 — endpoint 는 action.body 를, send_message 는 label/targetId
          //  만 쓴다). 외부 기여 항목은 builtin 을 못 부르므로 이 참조에 닿지 않는다.
          el: host,
          // 완료 턴 표식 id — 저장이 확인된 비서 답(라이브·복원 같은 값, 턴 묶음이면 묶음에). 없으면 «여기까지로 갈라내기» 가 안 뜬다.
          turn: (() => { const t = msg.closest ? msg.closest("[data-turn]") : null; return t ? t.dataset.turn : ""; })(),
          // 답글 대상 — 행 id(이력 행 `data-id` · 답 행이 합쳐진 이력 세그먼트 `data-rowid`) 우선, 없으면 **행** 시각·보낸 쪽(`data-type`).
          //  행 시각 = 실시간 완료 답의 `data-rowts`, 그다음 `data-ts` — 단 세그먼트 말풍선(`data-seg`)의 `data-ts` 는 활동 시각이라 행 조회에 쓰지 않는다
          //  (같은 ms 의 다른 비서 행 한 건을 원문으로 저장했다, 2026-10-25 설계 R1). 그때는 화면 좌표(`at`)만 간다.
          replyRef: (() => {
            const ds = host && host.dataset ? host.dataset : {};
            const role = ds.type === "channel.message.in" ? "user" : ds.type === "channel.message.out" ? "assistant" : undefined;
            const rawId = ds.id || ds.rowid;
            const id = rawId ? Number(rawId) : NaN;
            if (Number.isInteger(id) && id > 0) return { id, ...(role ? { role } : {}) };
            const rowTs = ds.rowts || (ds.seg === "1" ? null : tsAttr);
            const ts = rowTs ? Number(rowTs) : NaN;
            return Number.isFinite(ts) ? { ts, ...(role ? { role } : {}) } : null;
          })(),
          // 그 말풍선의 화면 시각 — 답글 카드의 «↩ 원문» 이동 좌표(위 replyRef 와 달리 행으로 바꾸지 않는다).
          at: tsAttr ? Number(tsAttr) : NaN,
        };
      };
      registerBuiltinHandler("message.reply", (ctx) => { startReply(ctx.text, ctx.label, ctx.replyRef, ctx.at); });
      registerBuiltinHandler("message.copy", async (ctx) => {
        if (!navigator.clipboard) return;
        // 마크다운 원문 우선 — 없으면(사용자 메시지 등 평문) 렌더된 글 그대로.
        try { await navigator.clipboard.writeText(ctx.raw || ctx.text || ""); } catch {}
      });
      // ★접기/펴기는 **`toggleCardCollapsed` 한 곳**으로 간다(virtualization.js) — 머리줄
      //  클릭과 같은 자리다. 여기서 classList 를 직접 만지면 접기 판정이 두 벌이 된다.
      registerBuiltinHandler("message.collapse", (ctx) => {
        // 가리고 있는 카드(접힌 조상)를 대상으로 — 클릭과 같은 판정(`collapseTargetFor`).
        if (ctx && ctx.el) toggleCardCollapsed(collapseTargetFor(ctx.el));
      });
      // «여기까지로 갈라내기» — 완료 턴 표식이 있는 비서 답(또는 그 답의 턴 묶음)에서만(`ctx.turn`). 판단·절차는 서버(코어 `forkThread`).
      registerBuiltinHandler("message.fork", (ctx) => {
        if (ctx && ctx.turn && typeof window.forkSessionAt === "function") window.forkSessionAt(activeThreadKey, ctx.turn);
      });
      registerMenuItems("message", (ctx) => {
        const items = [
          { id: "reply", label: i18n("reply.label"), icon: "↩️", action: { kind: "builtin", handler: "message.reply" } },
          { id: "copy", label: i18n("common.copy"), icon: "📋", action: { kind: "builtin", handler: "message.copy" } },
        ];
        if (ctx && ctx.turn) items.push({ id: "fork", label: i18n("ctx.forkHere"), icon: "🌿", action: { kind: "builtin", handler: "message.fork" } });
        // ★**본문 어디서 우클릭해도 접을 수 있다** — 머리줄만 누르게 바꾸면서(2026-09-14)
        //  «긴 답변은 머리줄이 화면 밖» 이 다시 문제가 되는데, 그 필요를 여기가 받는다.
        //  펼칠 손잡이(머리줄)가 없는 카드엔 항목을 내지 않는다 — 되돌릴 길이 없으니까.
        const root = ctx && ctx.el ? collapseTargetFor(ctx.el) : null;
        if (root && cardCollapseHead(root)) {
          const collapsed = isCardCollapsed(root);
          items.push({
            id: "collapse",
            label: collapsed ? i18n("ctx.expand") : i18n("ctx.collapse"),
            icon: collapsed ? "▸" : "▾",
            action: { kind: "builtin", handler: "message.collapse" },
          });
        }
        return items;
      });
      // 우클릭 — 채팅 스트림 위임(가상화로 메시지가 계속 추가/제거되므로 델리게이션, hover 주입과
      // 동형). 텍스트 선택(드래그)과 우클릭은 별개 이벤트라 선택 방해 없음.
      stream.addEventListener("contextmenu", (e) => {
        const msg = e.target && e.target.closest ? e.target.closest(".chat-message") : null;
        if (!msg) return;
        e.preventDefault();
        openMenu("message", messageCtxFromEl(msg), { pos: { x: e.clientX, y: e.clientY } });
      });

      // POST /api/messages 공용 전송 — 긴 턴은 응답이 SSE 로 도착하므로, POST 가 오래 기다린 뒤
      // 끊겨도(프록시/HTTP 타임아웃) 빨간 에러 대신 "작업 중…" 유지(가짜 timeout 방지). 답이
      // 오면 SSE(channel.message.out)가 setChatWorking(false)로 해제. 즉시 실패(<10s)만 진짜 에러.
      /**
       * **그 메시지가 서버에 도착했나** — 추측 대신 확인 (2026-09-20).
       *
       * 연결이 끊겨 응답을 못 받았을 때, «안 받았다» 를 경과 시간으로 단정하지 않고
       * 최근 기록을 되읽어 **같은 글이 사용자 발화로 들어와 있는지** 본다.
       * ★`true` 만 «도착했다» 로 읽는다. 그 밖은 전부 «모른다» 이고, 모르면 **되돌린다**
       *  (글을 지키는 쪽). «없다» 와 «못 봤다» 를 섞지 않는다.
       * ★글이 비어 있으면(첨부만 보낸 경우) 대조할 것이 없으므로 `null`.
       * ★★**한계를 적어 둔다**(회사돌쇠 검토): 이건 «글 + 시각 + 최근 8개» 휴리스틱이라
       *  **확정 증거가 아니다.** 첨부만 보냄 · 큐 대기 · 같은 문장 반복 · 시계 차이에서
       *  틀릴 수 있다. 정확히 하려면 이미 보내고 있는 `correlationId` 를 서버가 저장하고
       *  그걸로 대조해야 하는데, **지금 `chat_log` 는 그 값을 저장하지 않는다**(확인함).
       *  그래서 서버를 고치기 전까지는 여기까지다 — 틀리면 «되돌린다» 쪽으로 틀린다.
       */
      const messageReachedServer = async (threadKey, text, sinceMs) => {
        if (!threadKey || typeof text !== "string" || text.trim() === "") return null;
        try {
          const r = await fetch(
            "/api/chat-history?threadKey=" + encodeURIComponent(threadKey) + "&limit=8",
          );
          if (!r.ok) return null;
          const j = await r.json();
          const rows = (j && Array.isArray(j.entries)) ? j.entries : [];
          const want = text.trim();
          // ★★**애매하면 «모른다» 다 — «도착했다» 는 애매하지 않을 때만** (2026-09-20,
          //  적대 검토 F1·F2·F3). 첫 판은 «5초 앞까지» 를 시계 오차용으로 뒀는데, 그 창이
          //  **같은 글을 5초 안에 두 번 보내면 두 번째를 삼키는** 구멍이었다. 검토자가
          //  네 상황을 재현했다(2연타 · 같은 글 다른 첨부 · 브라우저 시계 30초 느림 ·
          //  되돌아온 글 재전송). 넷 다 «도착» 으로 읽혀 **글과 첨부가 사라진다.**
          //  ★내가 주석에 *"틀리면 «되돌린다» 쪽으로 틀린다"* 고 적어놨는데 **그 진술이
          //   거짓이었다.** 이제 실제로 그쪽으로 틀리게 만든다:
          //   ①`sinceMs` **이후**만 센다(뒤로 여유를 두지 않는다 — 옛 전송을 삼키는 창이다)
          //   ②**딱 하나**일 때만 «도착» 이다. 둘 이상이면 어느 것이 이번 것인지 **모른다**
          //   ③하나도 없으면 «도착 안 함» 이 아니라 **`null`(모른다)** — 큐 대기로 아직
          //     `chat_log` 에 없을 수 있다(F3). 호출부는 `null` 을 되돌림으로 읽는다.
          //  ★시계 축은 **양방향**이다(브라우저 vs 서버). 보정을 빼면 «못 봤다» 가 늘지만
          //   그건 **중복 전송** 쪽이고, 중복은 보이고 되돌릴 수 있다 — 소실은 아니다.
          const hits = rows.filter(
            (e) =>
              e && e.role === "user" && Number(e.ts) >= Number(sinceMs) && String(e.text || "").trim() === want,
          );
          return hits.length === 1 ? true : null;
        } catch {
          return null; // 확인도 못 했다 — «모름» 이다.
        }
      };

      // ── 대용량 첨부 — 전송 때 파일별 조각 업로드 → 준비되면 `/messages` 에 업로드 id 로 한 번 연결 (2026-12-12 설계 §2-4) ──
      // ★판정(조각 응답·실패 이유·release 관측의 결론)은 util.js 순수 함수다. 여기는 수행만 한다.
      const UPLOAD_ARRIVAL_DEADLINE_MS = 120000; // «확인 중» 전체 마감(첫 질의부터) — 매달린 요청을 기다리지 않고 울린다.
      const uploadLanes = new Map(); // threadKey → 앞 업로드의 끝 — 탭당 동시 1(파일·조각을 하나씩).
      // ★차례를 기다리는 동안에도 취소된다(R1 결함 4) — 로컬 ✕ 의 중단 신호가 오면 앞 전송을 기다리지 않고 바로 `run` 이
      //  돈다(`uploadAll` 이 첫 줄에서 «취소» 로 끝내 요청 0·즉시 복원). 줄의 끝은 앞 전송과 이것 **둘 다** 끝난 뒤라,
      //  취소된 것이 먼저 끝나도 다음 전송이 앞 전송과 겹쳐 올리지 않는다(탭당 동시 1 유지).
      const inUploadLane = (tk, run, signal) => {
        const prev = uploadLanes.get(tk) || Promise.resolve();
        const turn = signal
          ? Promise.race([prev, new Promise((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); })])
          : prev;
        const next = turn.then(run);
        const tail = Promise.all([prev, next.then(() => {}, () => {})]).then(() => {});
        uploadLanes.set(tk, tail);
        void tail.then(() => { if (uploadLanes.get(tk) === tail) uploadLanes.delete(tk); });
        return next;
      };
      /**
       * **같은 대화의 전송 순서 — 앞 첨부 메시지를 추월하지 않는다** (2026-12-13 v0.91.0 후보 ②).
       *
       * ★사고: 첨부 메시지는 업로드를 마친 뒤에야 `/messages` 를 보내고, 브리지도 첨부를 옮긴 뒤에야 핸들러를 부른다
       *  (`routes-chat.ts` 업로드 확정). 그 사이 보낸 글·선택지 답은 바로 핸들러에 닿아 **앞 첨부 메시지를 추월**했다.
       * ★순서의 보장은 **받는 쪽**이 한다 — 첨부 메시지를 보낸 뒤 접수를 아직 모르면 그 상관 id 를 `unadmitted` 목록에 두고, 이 대화의 다음
       *  `/messages` 마다 `orderAfter` 로 싣는다. 브리지는 그 메시지가 핸들러에 넘어가거나 거절될 때까지 기다린다(`message-order.ts`).
       *  화면이 접수를 놓쳐도(SSE 끊김·응답 연결만 끊김) 추월하지 않는다.
       * ★화면의 줄(`orderLanes`)은 **언제 보내나**만 정한다 — 앞 메시지가 업로드 중이면 뒤 메시지는 아직 나가지 않고, 앞 메시지의 턴이
       *  끼워넣기를 받을 수 있게 된 뒤 나간다: 접수 echo(`channel.message.in` — `noteMessageAccepted`) 다음에 그 대화의 `llm.turn_meta`
       *  (`noteTurnStarted` — 어댑터가 턴을 시작할 때 낸다. 끼워넣기 채널은 그보다 먼저 열린다, `src/index.ts` `openTurnSteering`)가 오면.
       *  echo 만으로 놓으면 뒤 메시지가 앞 턴의 시작 준비(훅·발신 좌표) 사이에 닿아 그 턴에 끼지 못하고 뒤에 따로 줄 섰다(격리 실측).
       *  앞 메시지가 진행 턴에 끼워졌으면 응답(`steered`)이 바로 온다. 그 밖에도 응답(무엇이든)·보내지 않고 끝남·보낸 뒤 `ORDER_HOLD_MAX_MS`
       *  중 먼저 오는 것에 놓는다 — 응답 완료(턴 끝)까지 붙들지 않는다(진행 중 추가 지시가 막히지 않게).
       * ★줄에 드는 것: 첨부 메시지(언제나) · 앞에 아직 놓이지 않은 메시지가 있을 때의 메시지. 줄이 비었을 때의 글은 바로 간다(`orderAfter` 만 싣는다).
       *  `/stop`(중단)·다른 대화는 줄과 무관하다. 줄 끝은 앞 것과 이것이 **둘 다** 놓인 뒤라, 뒤 것이 먼저 실패해도 그다음이 앞 것을 추월하지 않는다.
       */
      const ORDER_HOLD_MAX_MS = 10000;
      const orderLanes = new Map(); // threadKey → 이 대화의 앞 메시지들이 전부 놓이면 풀리는 약속
      const orderWaiters = new Map(); // correlationId → 접수 echo 를 받으면 부를 함수
      const turnStartWaiters = new Map(); // threadKey → Set(그 대화의 다음 `llm.turn_meta` 에 놓을 함수)
      // threadKey → 보냈지만 접수를 아직 모르는 첨부 메시지의 상관 id 들(보낸 순서). 다음 메시지의 `orderAfter` = 이 목록 전부.
      //  ★전부를 싣는다 — 뒤 첨부 C 가 브리지에 닿지 못해도 그 앞 A 를 다음 메시지가 직접 기다리게(C 를 거쳐 이어지는 순서는 C 가 도착해야만 선다).
      //  지우는 때: 정해진 응답 · 도착 확인이 «넘김/안 넘김» 으로 끝남 · 그것을 `orderAfter` 로 실은 뒤 메시지가 핸들러까지 간 응답을 받음
      //  (브리지가 실은 것 전부의 자리 확정을 기다렸다). 확인이 «모름» 으로 끝나면 남긴다.
      //  ★접수 echo 로는 지우지 않는다(2026-12-13) — echo 는 핸들러 진입이고, 브리지는 그 뒤 자리 확정(끼워넣기 채널이 열림 등)까지 뒤 메시지를
      //   붙든다. echo 로 지우면 시한으로 나간 뒤 메시지가 `orderAfter` 없이 새 턴의 준비 사이에 닿아 다음 턴으로 줄 섰다(GPT R2 #1).
      //   응답 시한(504 running)도 같다 — 핸들러는 아직 돈다(자리 미정일 수 있다).
      const unadmitted = new Map();
      // 상관 id → 그 첨부를 올린 브리지 수명(`bootId`). 뒤 메시지가 `orderAfterBoots` 로 함께 싣는다 — 브리지는 자기 수명이 아닌 앞 메시지를
      //  기다리지 않는다(그 수명이 끝나 그 첨부는 이제 어디서도 확정되지 않는다 — 재시작 뒤 첫 메시지의 10초 대기를 없앤다, GPT R3 #2).
      const unadmittedBoot = new Map();
      // 도착은 확인됐고(504 running · 응답 유실 뒤 `consumed`) 자리만 모르는 상관 id — 뒤 메시지가 `orderAfterArrived` 로 싣는다. 브리지는 그 기록이
      //  있으면 자리 확정까지 기다리고, 없으면(정리됨 — 이미 끝났다) 도착을 새로 기다리지 않는다(GPT R5 #2).
      const unadmittedArrived = new Set();
      // 도착 표시는 **아직 추적 중인** id 에만 — 이미 뺀 id 에 늦은 응답·echo 가 오면 되살리지 않는다(GPT R6 #2 — 집합 누수).
      const markArrived = (tk, cid) => { if ((unadmitted.get(tk) || []).includes(cid)) unadmittedArrived.add(cid); };
      const forgetUnadmitted = (tk, cid) => {
        const list = unadmitted.get(tk);
        const k = list ? list.indexOf(cid) : -1;
        if (k < 0) return;
        list.splice(k, 1);
        unadmittedBoot.delete(cid);
        unadmittedArrived.delete(cid);
        if (list.length === 0) unadmitted.delete(tk);
      };
      const noteMessageAccepted = (cid) => {
        if (!cid) return;
        const f = orderWaiters.get(cid);
        if (f) f();
        // echo = 핸들러 진입 — 도착의 증거(자리는 아직 모른다 — `orderAfter` 엔 남긴다, GPT R6 #1).
        for (const [tk, list] of unadmitted) if (list.includes(cid)) markArrived(tk, cid);
      };
      // 브리지가 그 상관 id 의 자리 확정(또는 끝남)을 알렸다(`channel.message.placed`) — 이제 뒤 메시지의 `orderAfter` 에서 뺀다.
      //  ★자리는 브리지(코어 `onPlaced`)만 안다 — 같은 대화의 턴 시작 신호로 추론하지 않는다(재연결이 다시 보낸 옛 신호·놓친 신호, GPT R8).
      //  브리지와 같은 키(대화 · 상관 id)로 정확히 그 한 건만 — 다른 대화의 같은 id 알림이 이 대화의 순서 보장을 지우지 않게(GPT R9 #2).
      const noteMessagePlaced = (tk, cid) => {
        if (typeof tk === "string" && tk !== "" && cid) forgetUnadmitted(tk, cid);
      };
      const noteTurnStarted = (tk) => {
        const set = tk ? turnStartWaiters.get(tk) : undefined;
        if (!set) return;
        turnStartWaiters.delete(tk);
        for (const f of set) f();
      };
      // `bind(cid)` — 상관 id 가 정해지면 echo 를 기다린다(전송을 누른 순간에 줄을 먼저 잡고 id 는 나중에 정해질 수 있다 — 한도 재조회 중 ③).
      const enterOrderLane = (tk) => {
        const prev = orderLanes.get(tk) || null;
        let open = () => {};
        const mine = new Promise((resolve) => { open = resolve; });
        let cid = "";
        let timer = null;
        const done = () => {
          if (cid && orderWaiters.get(cid) === onEcho) orderWaiters.delete(cid);
          const set = turnStartWaiters.get(tk);
          if (set) { set.delete(done); if (set.size === 0) turnStartWaiters.delete(tk); }
          if (timer !== null) { clearTimeout(timer); timer = null; }
          open();
        };
        // 접수 echo — 이제 그 대화의 턴 시작(`llm.turn_meta`)을 기다린다.
        const onEcho = () => {
          if (cid && orderWaiters.get(cid) === onEcho) orderWaiters.delete(cid);
          const set = turnStartWaiters.get(tk) || new Set();
          set.add(done);
          turnStartWaiters.set(tk, set);
        };
        const bind = (c) => { cid = c || ""; if (cid) orderWaiters.set(cid, onEcho); };
        // 보냈다 — echo·응답이 안 와도 이만큼 뒤엔 놓는다(순서는 `orderAfter` 가 브리지에서 지킨다).
        const posted = () => { if (timer === null) timer = setTimeout(done, ORDER_HOLD_MAX_MS); };
        const tail = Promise.all([prev, mine]).then(() => {});
        orderLanes.set(tk, tail);
        window.nextQueue?.paintAdd();
        void tail.then(() => { if (orderLanes.get(tk) === tail) { orderLanes.delete(tk); window.nextQueue?.paintAdd(); } });
        return { prev, done, bind, posted };
      };
      // 앞 메시지를 기다린다 — 로컬 ✕ 의 중단 신호가 오면 기다리지 않고 `false`(보내지 않는다).
      const waitOrderTurn = (prev, signal) => new Promise((resolve) => {
        if (!prev) { resolve(true); return; }
        if (signal && signal.aborted) { resolve(false); return; }
        const onAbort = () => resolve(false);
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        void prev.then(() => { if (signal) signal.removeEventListener("abort", onAbort); resolve(!(signal && signal.aborted)); });
      });
      const waitUploadRetry = (ms, signal) => new Promise((resolve, reject) => {
        if (signal.aborted) { reject(new Error("aborted")); return; }
        const onAbort = () => { clearTimeout(t); reject(new Error("aborted")); };
        const t = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
        signal.addEventListener("abort", onAbort);
      });
      // 작은 JSON POST — 상태·본문을 돌려준다. 네트워크 오류는 status 0(취소면 그대로 던진다 — 호출부가 «취소» 로 가른다).
      const uploadPostJson = async (url, body, signal) => {
        try {
          const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
          const data = await r.json().catch(() => ({}));
          return { status: r.status, ok: r.ok, data: data && typeof data === "object" ? data : {} };
        } catch (e) {
          if (signal && signal.aborted) throw e;
          return { status: 0, ok: false, data: {} };
        }
      };
      // 실패·취소 때 올린 것을 회수한다 — 최선(결과를 보지 않는다). 남으면 서버 TTL 이 지운다.
      // ★요청 하나에 서버 개수 상한(`/health` 의 `attachment_count` — 회수도 같은 상한, 넘으면 400 으로 하나도 안 지운다)을 넘기지 않는다.
      //  상한을 모르면 하나씩 보낸다(어느 상한도 넘지 않는다).
      const releaseUploads = (ids, bootId) => {
        const lim = typeof attachLimits !== "undefined" && attachLimits ? Number(attachLimits.count) : NaN;
        const per = Number.isInteger(lim) && lim > 0 ? lim : 1;
        for (let k = 0; k < ids.length; k += per) void uploadPostJson("/api/uploads/release", { bootId, ids: ids.slice(k, k + per) });
      };
      /**
       * 큐 순서대로 파일마다 생성 → 조각 PUT(하나씩). 결과 `{ ok:true, ids, bootId }` 또는 `{ ok:false, key, name }`.
       * ★`404 upload-gone` 은 재시도하지 않는다(`uploadChunkAction`) — 서버에 그 업로드가 없다. 곧바로 실패·회수·되돌림.
       * ★`409 {size}` 는 실패가 아니라 «여기부터» 다 — 마지막 조각의 200 이 유실됐으면 `size == bytes` 로 그 파일은 끝난다.
       */
      const uploadAll = async (atts, threadKey, signal, onProgress) => {
        const ids = [];
        let bootId = null;
        let failStatus = 0;
        let failCode = "";
        let failName = "";
        const fail = (status, data) => { failStatus = status; failCode = data && typeof data.code === "string" ? data.code : ""; return new Error("upload failed"); };
        // 차례를 기다리다 취소됐다 — 요청 없이 끝낸다.
        if (signal.aborted) return { ok: false, key: uploadFailureKey(0, true), name: atts.length ? atts[0].filename : "" };
        try {
          for (let k = 0; k < atts.length; k += 1) {
            const a = atts[k];
            const bytes = Number(a.bytes) || 0;
            failName = a.filename;
            const c = await uploadPostJson("/api/uploads", { threadKey, filename: a.filename, mimeType: a.mimeType, bytes }, signal);
            const id = typeof c.data.uploadId === "string" ? c.data.uploadId : "";
            const chunk = Number(c.data.chunkBytes);
            if (!c.ok || id === "" || !(chunk > 0)) throw fail(c.status, c.data);
            ids.push(id);
            if (bootId === null && typeof c.data.bootId === "string") bootId = c.data.bootId;
            let offset = 0;
            let attempt = 0;
            onProgress(k + 1, atts.length, 0);
            while (offset < bytes) {
              let status = 0;
              let body = {};
              try {
                const res = await fetch("/api/uploads/" + encodeURIComponent(id) + "?offset=" + String(offset), {
                  method: "PUT",
                  headers: { "Content-Type": "application/octet-stream" },
                  body: a.file.slice(offset, Math.min(offset + chunk, bytes)),
                  signal,
                });
                status = res.status;
                let readBody = true;
                body = await res.json().catch(() => { readBody = false; return {}; });
                // ★헤더(2xx)만 오고 본문이 끊기면 결과를 모른다(R1 결함 5) — 네트워크 오류와 같게 같은 오프셋을 다시 보낸다.
                //  서버가 이미 받았으면 `409 {size}` 가 «여기부터» 를 알려 준다(중복 바이트 0).
                if (!readBody && (res.ok || res.status === 409)) status = 0;
              } catch (e) {
                if (signal.aborted) throw e;
              }
              const act = uploadChunkAction(status, body, attempt);
              if (act.kind === "retry") { attempt += 1; await waitUploadRetry(act.waitMs, signal); continue; }
              if (act.kind !== "ok" && act.kind !== "resume") throw fail(status, body);
              if (act.size > bytes) throw fail(status, body);
              if (act.size === offset) { // 진전 없음 — 같은 조각을 다시 보내되 끝없이는 아니다.
                if (attempt >= 3) throw fail(status, body);
                attempt += 1;
                await waitUploadRetry(1000, signal);
                continue;
              }
              offset = act.size;
              attempt = 0;
              onProgress(k + 1, atts.length, Math.floor((offset * 100) / bytes));
            }
          }
          return { ok: true, ids, bootId };
        } catch (e) {
          releaseUploads(ids, bootId);
          return { ok: false, key: uploadFailureKey(failStatus, signal.aborted, failCode), name: failName };
        }
      };
      /**
       * **업로드 메시지의 응답이 유실됐다 — 서버에 물어 결론을 낸다** (2026-12-12 설계 §2-4).
       * ★결론은 `uploadArrival`(순수) 하나 — `true` = 넘김 · `false` = 안 넘김(이제 못 넘어간다) · `null` = 확인 못 함.
       * ★«확인 중»(release 실패·`busy`)이면 1·2·4·8·16·32초 간격으로 다시 묻는다. **첫 질의 때 건 독립 마감**(약 2분)이
       *  울리면 진행 중 요청을 끊고 `null` 로 **한 번만** 끝낸다 — 첫 요청이 응답도 오류도 없이 매달려도 울린다. 그 뒤 늦은 응답은 무시한다.
       * ★글 대조(`messageReachedServer`)는 쓰지 않는다 — 다른 메시지의 같은 글을 도착으로 확정할 수 있다. 자동 재전송도 없다.
       */
      const confirmUploadArrival = (upload) => new Promise((resolve) => {
        let done = false;
        let ctl = null;
        let retryTimer = null;
        let delay = 1000;
        const finish = (v) => {
          if (done) return;
          done = true;
          clearTimeout(deadline);
          if (retryTimer !== null) clearTimeout(retryTimer);
          if (ctl) { try { ctl.abort(); } catch { /* 이미 끝남 */ } }
          resolve(v);
        };
        const deadline = setTimeout(() => finish(null), UPLOAD_ARRIVAL_DEADLINE_MS);
        const ask = async () => {
          retryTimer = null;
          ctl = new AbortController();
          let resp = null;
          try {
            const res = await fetch("/api/uploads/release", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ bootId: upload.bootId, ids: upload.ids }),
              signal: ctl.signal,
            });
            const j = await res.json().catch(() => null);
            resp = res.ok ? j : null;
          } catch {
            resp = null;
          }
          if (done) return; // 마감 뒤 도착한 응답 — 결과는 이미 정해졌다.
          const v = uploadArrival(resp, upload.ids);
          if (v === "passed") finish(true);
          else if (v === "notPassed") finish(false);
          else if (v === "unknown") finish(null);
          else {
            retryTimer = setTimeout(() => { void ask(); }, delay);
            delay = Math.min(delay * 2, 32000);
          }
        };
        void ask();
      });

      // reply = { text, ref? } — 답글 원문과 대상(없으면 답글 아님).
      // promptId — 선택지 답일 때 그 질문의 발급 id(서버가 «한 질문의 답은 한 번» 을 판정, 2026-10-26). 없으면 일반 글.
      // sendOpts(선택지 카드만, 2026-10-28) — `onCorrelation(cid)`: 보내기 직전 상관 id(✕ 취소가 카드를 되살릴 키) ·
      //  `queueKey`: 답이 줄 서는 스레드가 표시 탭과 다를 때 그 키(서버가 정한 `answerThreadKey`) — «바쁨» 판정과 ✕ 취소가 그 큐를 본다.
      // 반환 사실(카드가 읽는다): `closed`(+`reason`·`error`) = 서버가 닫힌 질문이라 거절 · `cancelled` = 큐에서 시작 전 취소됨 ·
      //  `stillRunning` = 504(받았고 아직 처리 중 — 큐 항목은 살아 있다) · `restore` = 서버가 «안 받았다» 고 말함.
      const sendChatMessage = async (text, attachments, reply, promptId, sendOpts) => {
        const queueKey = sendOpts && typeof sendOpts.queueKey === "string" && sendOpts.queueKey !== "" ? sendOpts.queueKey : null;
        // ★★**보낼 방을 여기서 고정한다** (2026-09-20, 회사돌쇠 검토 ②). `await` 뒤에
        //  `activeThreadKey` 를 다시 읽으면, 보내는 사이 탭을 옮겼을 때 **다른 방의 기록**을
        //  조회해 «도착 안 했다» 로 읽는다(실측 재현: A 에 보냈는데 `threadKey=room-B` 를 조회).
        //  ★`chat-send.js` 가 **이미 같은 것을 배웠다**(`sentFrom`, 2026-09-15 레드팀 O4).
        //   나는 그 옆에 새 코드를 쓰면서 같은 실수를 되풀이했다 — 배운 것을 안 옮겼다.
        const sentTo = activeThreadKey;
        const seenNextStarts = sendOpts?.seenNextStarts || window.nextQueue?.mark(queueKey || sentTo);
        recordTypedTags(text); // 타이핑/삽입한 #태그 학습 → 다음부터 칩으로.
        // 큐-취소 correlationId(ADR 2026-07-15) — 전송 순간 만들어 (a)낙관적 버블 (b)POST body
        // 를 하나로 묶는다(대기 중이면 ✕ 취소가 이 id 로 그 큐 항목을 지목). 어댑터 무독해(#2).
        const correlationId = (self.crypto && self.crypto.randomUUID)
          ? self.crypto.randomUUID()
          : (String(Date.now()) + "-" + Math.random().toString(16).slice(2));
        // 낙관적 사용자 버블: 진행 중이면 "대기 중" 배지, 첨부가 있으면 이미지/파일 미리보기를 즉시 렌더
        // (전송한 파일을 채팅 카드에서 바로 확인). 둘 중 하나라도 해당하고 내용이 있으면 만든다.
        const busy = activeTurns.has(activeThreadKey);
        // «대기 중» 은 **답이 줄 서는 큐**가 바쁜가다 — 보통 이 탭(`busy` 와 같다), 대화 밖 작업의 질문이면 그 작업 스레드(2026-10-28 B4).
        //  ★아래 거절 판정에는 이 탭의 값(`busyAtPost` — 전송 직전에 이 탭이 바빴나)을 넘긴다 — «작업 중» 표시는 이 탭에 켜므로 답 큐와 섞지 않는다.
        const queueBusy = queueKey ? activeTurns.has(queueKey) : busy;
        const hasAtt = !!(attachments && attachments.length);
        // ★추가 발신 채널도 **누른 순간의 것**을 쓴다(R1 결함 2) — 업로드를 기다리는 사이 체크박스를 바꾸면
        //  다음 메시지를 위해 켠 채널로 이 메시지의 답이 나간다. 글·첨부·방과 같은 시점에 떠 둔다.
        const egressAtSend = (() => {
          const chs = typeof getEgressChannels === "function" ? getEgressChannels() : [];
          return Array.isArray(chs) ? chs.slice() : [];
        })();
        if (sendOpts && typeof sendOpts.onCorrelation === "function") sendOpts.onCorrelation(correlationId);
        // ★같은 대화의 순서(2026-12-13) — 첨부 메시지와 «앞에 아직 놓이지 않은 메시지가 있을 때» 의 메시지가 줄에 든다. 중단(`/stop`)은 줄과 무관.
        //  누른 순간(첫 await 전)에 줄을 잡아야 누른 순서가 줄 순서가 된다 — 호출부가 더 일찍 잡아 넘겼으면(`sendOpts.lane`, 한도 재조회 중) 그것을 쓴다.
        const isStop = text.trim() === "/stop";
        const reserved = sendOpts && sendOpts.lane ? sendOpts.lane : null;
        // 답이 다른 대화의 큐로 가는 선택지 답(`queueKey`)은 이 대화의 순서와 무관하다 — 붙들지도, «앞 메시지» 를 싣지도 지우지도 않는다(R3).
        const sameQueue = !queueKey;
        const held = !hasAtt && !isStop && sameQueue && (reserved !== null || orderLanes.has(sentTo));
        const lane = reserved || (hasAtt || held ? enterOrderLane(sentTo) : null);
        if (lane) lane.bind(correlationId);
        // 첨부가 있거나 붙들린 메시지면 로컬 ✕ 가 이것을 끊는다(서버 큐는 아직 모른다 — 유휴 방에서도 동작).
        const localAbort = lane ? new AbortController() : null;
        const uploadAbort = hasAtt ? localAbort : null;
        let bubble = null;
        // 붙들린 글은 아직 서버에 없다 — 유휴 방이어도 «대기 중» 버블로 보이고 로컬 ✕ 로 거둔다.
        if ((queueBusy || hasAtt || held) && (text || hasAtt)) {
          bubble = queueOptimisticBubble(text, {
            attachments: hasAtt ? attachments : null, queued: queueBusy || held, cid: correlationId,
            ...(queueKey ? { queueKey } : {}),
            // 답글 표시 — 서버가 만들 값과 같은 모양(`{ text, ts? }`). 앞부분 자르기는 화면이 한 줄로 줄여 보여 준다.
            ...(reply && reply.text ? { replyTo: { text: reply.text, ...(typeof reply.at === "number" ? { ts: reply.at } : {}) } } : {}),
            ...(localAbort ? { onUploadCancel: () => localAbort.abort() } : {}),
          });
        }
        // 전송 전 작업 표시 — 기다린 메시지는 보내기 직전에 다시 본다(아래). 기다리지 않은 메시지는 이 값 그대로다.
        let busyAtPost = busy;
        // ★대용량 첨부(2026-12-12) — 파일을 먼저 올리고, 전부 준비되면 아래 `/messages` 가 업로드 id 로 한 번 연결한다.
        //  끝내 실패·로컬 ✕ 면 올린 것을 회수하고 «서버가 안 받았다» 로 돌려준다(글·첨부는 호출부가 보낸 방으로 되돌린다).
        let upload = null;
        if (uploadAbort) {
          const up = await inUploadLane(sentTo, () => uploadAll(attachments, sentTo, uploadAbort.signal, (k, n, p) => setBubbleUpload(bubble, k, n, p)), uploadAbort.signal);
          if (!up.ok) {
            lane.done(); // 보내지 않는다 — 뒤 메시지를 붙들지 않는다.
            foldRejectedQueuedBubble(correlationId);
            renderLocalChat(up.key === "chat.upload.cancelled" ? "info" : "error", i18n(up.key, { name: up.name }));
            return { ok: false, restore: true };
          }
          upload = up;
        }
        // 앞 메시지가 접수될 때까지 — 기다리는 동안에도 로컬 ✕ 는 산다(업로드를 마쳤으면 «대기 중» 으로 보인다).
        if (lane && lane.prev) {
          if (upload) setBubbleWaiting(bubble);
          if (!(await waitOrderTurn(lane.prev, localAbort.signal))) {
            lane.done();
            if (upload) {
              releaseUploads(upload.ids, upload.bootId); // 올렸지만 보내지 않았다 — 서버는 아직 이 id 들을 쓰지 않았다.
              renderLocalChat("info", i18n("chat.upload.cancelled"));
            }
            foldRejectedQueuedBubble(correlationId);
            return { ok: false, restore: true };
          }
        }
        if (lane) {
          // ★보낼 때의 실제 상태로 다시 본다(④) — 기다리는 사이 이 방(또는 답 큐)에서 다른 턴이 시작됐을 수 있다.
          //  실패·취소 때 작업 표시를 끌지·큐 취소 ✕ 를 붙일지는 전송 직전 값이 정한다 — 누른 순간의 값으로 남의 턴 표시를 끄지 않는다.
          //  답 큐가 비어 있으면 대기 표시·큐 ✕ 를 뗀다(서버 큐에 서지 않는다 — 누를 것이 없는 ✕ 를 남기지 않는다).
          busyAtPost = activeTurns.has(sentTo);
          endBubbleUpload(bubble, queueKey ? activeTurns.has(queueKey) : busyAtPost);
        }
        // ★순서는 브리지가 지킨다 — 접수를 아직 모르는 앞 첨부 메시지가 있으면 «그 다음» 을 싣는다(중단은 싣지 않는다 — 기다리면 안 된다).
        //  첨부 메시지는 보낸 순간부터 접수를 알 때까지 이 대화의 «앞 메시지» 가 된다.
        const pendingBefore = unadmitted.get(sentTo) || [];
        const orderAfter = isStop || !sameQueue ? [] : pendingBefore.slice(); // 전부 — 자르면 가장 오래된 앞 첨부를 조용히 버린다(R4).
        if (upload) { unadmitted.set(sentTo, [...pendingBefore, correlationId]); if (upload.bootId) unadmittedBoot.set(correlationId, upload.bootId); }
        const orderAfterBoots = Object.fromEntries(orderAfter.filter((c) => unadmittedBoot.has(c)).map((c) => [c, unadmittedBoot.get(c)]));
        const orderAfterArrived = orderAfter.filter((c) => unadmittedArrived.has(c));
        // 이 메시지의 접수가 정해졌다 — 목록에서 뺀다. `resolvedAhead` = 브리지가 실은 `orderAfter` 전부를 기다린 뒤 핸들러까지 갔다(그것들도 뺀다).
        const settleAdmission = (resolvedAhead, own = true) => {
          if (own) forgetUnadmitted(sentTo, correlationId);
          if (resolvedAhead) for (const c of orderAfter) forgetUnadmitted(sentTo, c);
        };
        // 응답 없이 끝난 전송의 도착 확인 결과 — «안 넘김» 일 때만 뺀다. «넘김»(`consumed` — 핸들러에 넘겼다)은 자리 확정이 아니고(새 턴 준비 중일 수
        //  있다 — 뒤 메시지는 계속 `orderAfter` 로 싣는다, GPT R3 #1) «모름»(`null`)도 남긴다. 응답 본문 있는 실패·연결 예외 두 가지가 이것 하나를 쓴다.
        const settleAfterArrivalCheck = (reached) => {
          if (upload ? reached === false : true) settleAdmission(false);
          else if (upload && reached === true) markArrived(sentTo, correlationId); // 넘김 = 도착 확인 · 자리는 모름
        };
        // ★보낸 방에 켠다(R1 결함 3) — 업로드를 기다리는 사이 탭을 옮겼을 수 있다(응답 정리·SSE 도 `sentTo` 를 본다).
        setChatWorking(true, sentTo);
        const t0 = Date.now();
        const receipt = sendOpts?.mainInput && !hasAtt && !promptId && !text.trim().startsWith("/")
          ? window.nextQueue.track(sentTo, correlationId, text) : null;
        const uncertain = () => {
          if (receipt.status === "accepted") return { ok: true };
          if (!busyAtPost) setChatWorking(false, sentTo);
          if (!receipt.status) receipt.warn();
          return { ok: false, restore: false };
        };
        try {
          if (lane) lane.posted();
          const r = await fetch("/api/messages", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              text,
              threadKey: sentTo, seenNextStarts,
              correlationId,
              ...(typeof promptId === "string" && promptId !== "" ? { promptId, ...(sendOpts?.promptAnswerBy ? { promptAnswerBy: sendOpts.promptAnswerBy } : {}) } : {}),
              ...(orderAfter.length > 0 ? { orderAfter } : {}),
              ...(Object.keys(orderAfterBoots).length > 0 ? { orderAfterBoots } : {}),
              ...(orderAfterArrived.length > 0 ? { orderAfterArrived } : {}),
              // 대시보드 첨부는 업로드 id 로만 간다(파일 바이트는 이미 서버 스테이징에 있다 — 큐 순서 = 메시지 첨부 순서).
              ...(upload ? { uploads: upload.ids } : {}),
              ...(reply && reply.text ? { replyToText: reply.text } : {}),
              ...(reply && reply.text && reply.ref ? { replyToRef: reply.ref } : {}),
              ...(reply && reply.text && typeof reply.at === "number" ? { replyToAt: reply.at } : {}),
              // egress fan-out(ADR 2026-07-16 §D4 Phase B2) — 컴포저 체크박스가 "이 답도 함께
              // 보낼" 추가 채널을 골랐을 때만 배열로 실음(인입 응답은 백엔드가 항상 유지). 빈
              // 배열/미체크 = 미전송(회귀 0). getEgressChannels 는 egress-selector.js 가 정의.
              ...(egressAtSend.length > 0 ? { outboundChannels: egressAtSend } : {}),
            }),
            // 응답이 오면(무엇이든·끊김 포함) 뒤 메시지를 놓는다 — 아래 도착 확인(최대 약 2분)을 기다리게 하지 않는다(순서는 `orderAfter` 가 지킨다).
          }).catch((e) => { if (lane) lane.done(); throw e; });
          const data = await r.json().catch(() => ({}));
          // 접수가 정해진 응답(성공 · 서버가 말한 거절 · 핸들러가 돈 5xx)이면 이 메시지는 더 이상 «앞 메시지» 가 아니다 — 놓기 **전에** 정해 둔다
          //  (뒤 메시지가 지난 값을 싣지 않게). 수락 불명(502 등)은 아래 확인 뒤 — 그동안 뒤 메시지는 `orderAfter` 로 이것을 기다린다.
          // 앞 메시지(`orderAfter`)가 정리됐다고 볼 수 있는 것은 핸들러까지 간 응답뿐이다(성공·`accepted`) — 이른 4xx(본문·모양·순서 거절)는 그 대기 전에 끝난다.
          // 응답 시한(504 running)은 이 메시지 자신은 남긴다 — 핸들러가 아직 돌아 브리지가 자리 확정을 기다릴 수 있다(뒤 메시지는 계속 `orderAfter` 로 싣는다).
          // «아직 처리 중» 은 서버가 말한 것만 — 판정은 `sendRejectionAction`(아래 실패 처리와 같은 값) 하나다.
          const act = r.ok ? null : sendRejectionAction(Date.now() - t0, r.status, data, busyAtPost);
          const stillRunning = act !== null && act.stillRunning;
          if (r.ok || r.status < 500 || data.accepted === true) settleAdmission(r.ok || data.accepted === true, !stillRunning);
          if (stillRunning && upload) markArrived(sentTo, correlationId); // 도착 확인 · 자리는 모름
          if (lane) lane.done();
          if (!r.ok) {
            // ★판정은 `sendRejectionAction`(순수)가 한다 — 여기 인라인으로 두면 «되돌리나»·
            //  «말해주나»·«작업중을 끄나» 셋이 한 조건에 묶인다.
            // ★**신고의 원인은 «말을 안 해준다» 가 아니었다**(2026-09-16 2차 정정). 같은
            //  신고를 그렇게 읽고 `tellUser` 를 켰는데 증상이 그대로였다 — 진짜 원인은
            //  **504 를 거절로 읽어 되돌린 것**이다. 자세한 사슬은 `util.js` 의 그 함수 주석.
            // ★`busyAtPost` = 이 POST **직전에** 이 탭이 바빴나 — 닫힌 선택지의 답 거절(2026-10-26)은 이번 전송이 켠 작업 표시만 끈다(판정은 그 함수).
            // 닫힌 선택지의 답은 큐에 안 들어갔다 — 바쁠 때 만든 «대기 중» 버블은 큐 취소와 같은 모양으로 접는다.
            if (act.closed) foldRejectedQueuedBubble(correlationId);
            // ★★**5xx 는 «안 받았다» 가 아니라 «모른다» 다** (2026-09-20, 회사돌쇠 검토 ①).
            //  대시보드 프록시는 브리지 요청 뒤 응답을 못 받으면 `accepted` 없는 **502** 를
            //  낸다 — 그 안엔 «접속 전 실패» 와 «처리는 시작됐는데 응답만 유실» 이 **섞여
            //  있다.** 앞 커밋은 연결 예외 가지만 고쳤고 **이 가지는 그대로 두었다.**
            //  ★4xx 는 다르다 — 서버가 «안 받았다» 고 **말한** 것이라 그대로 되돌린다
            //   (413·400 에서 쓴 글과 첨부를 지키는 것이 그 가지의 존재 이유다).
            // ★업로드가 실린 메시지는 글 대조 대신 **release 관측**으로 묻는다(`confirmUploadArrival` — 2026-12-12 대용량 첨부).
            //  `null`(확인 못 함)이면 성공으로 단정하지 않고 경고와 함께 되돌린다.
            let unconfirmed = false;
            // ★서버가 4xx 로 «안 받았다» 고 말한 업로드 메시지 — 이번 전송의 id 를 회수한다(①). 남겨 두면 스테이징 한도를 24시간 붙든다.
            //  5xx·끊김(수락 불명)은 종전대로 아래 release 관측(`confirmUploadArrival`)이 정한다.
            if (upload !== null && act.restore && act.status >= 400 && act.status < 500) releaseUploads(upload.ids, upload.bootId);
            if (act.restore && !(act.status >= 400 && act.status < 500)) {
              if (receipt) return uncertain();
              const reached = upload ? await confirmUploadArrival(upload) : await messageReachedServer(sentTo, text, t0);
              settleAfterArrivalCheck(reached);
              // ★판정은 `arrivalOutcome`(순수) 하나다 — 아래 연결-끊김 가지와 **같은 것**을
              //  부른다. 종전엔 이 가지만 `act.clearWorking` 을 따라 「작업 중」을 껐다.
              if (arrivalOutcome(reached).normal) return { ok: true };
              unconfirmed = upload !== null && reached === null;
            }
            // 업로드 메시지는 확인에 시간이 걸릴 수 있다 — 되돌릴 때 이 전송이 켠 작업 표시는 끈다(전송 전에 돌던 턴의 것은 그 턴 몫).
            // ★기다렸다 보낸 메시지(업로드·순서 대기, ④)는 «즉시 실패» 여도 POST 직전에 이미 돌던 턴의 표시를 끄지 않는다 — 기다리는 사이
            //  이 방에서 시작된 다른 턴의 작업 표시·정지 단추가 꺼졌다. 기다리지 않은 메시지는 종전 그대로(`act.clearWorking`).
            if (lane ? !busyAtPost && (act.clearWorking || act.restore) : act.clearWorking) setChatWorking(false, sentTo);
            // 되돌린다 — 이 메시지의 낙관 버블(대기 표시·✕)을 남기지 않고 접는다(글·첨부는 입력창으로 간다, ⑥). 닫힌 선택지는 위에서 접었다.
            if (act.restore) foldRejectedQueuedBubble(correlationId);
            // ★5xx 는 «거절» 이 아니라 «모름» 이다 — 504 는 우리 브리지의 60초 시한이고
            //  그 사이 메시지는 큐에서 그대로 실행된다. 오류로 붉게 띄우면 사용자가 다시
            //  보내게 되고 그게 곧 중복 전송이다. 무슨 일인지는 말하되 격을 가른다.
            if (act.tellUser) {
              if (act.closed) {
                // 오류가 아니다 — 같은 질문을 다른 곳에서 이미 답했거나 만료됐다(서버 문구).
                renderLocalChat("info", data.error || ("HTTP " + r.status));
              } else if (unconfirmed) {
                renderLocalChat("error", i18n("chat.upload.unconfirmed"));
              } else if (act.stillRunning) {
                renderLocalChat("info", i18n("chat.send.stillRunning"));
              } else {
                renderLocalChat("error", data.error || ("HTTP " + r.status));
              }
            }
            // 오래 기다린 뒤엔 **작업 중 표시는 유지**한다(긴 턴일 수 있고 답은 SSE 로).
            // ★그러나 **보낸 게 아니라는 사실은 시간과 무관하다** (2026-09-15 2차 정정,
            //  회사 아스트라 P2). 종전엔 10초를 넘기면 `{ ok: true }` 로 떨어져, 느린
            //  업로드 뒤 도착한 **413 같은 명시적 거절**에서 컴포저가 성공으로 알고
            //  **쓴 글과 첨부를 지웠다.** 서버가 상태 코드로 «안 받았다» 고 말한 것을
            //  경과 시간으로 뒤집으면 안 된다. 「작업 중 표시」와 「수락 여부」는 다른 판단이다.
            // ★`restore` 가 곧 «서버가 안 받았다고 말했나» 다. `ok` 와 갈라 둔다 —
            //  전송이 성공한 것은 아니지만, 되돌리는 것과는 다른 판단이다.
            // 선택지 카드가 읽는 사실을 같이 싣는다(2026-10-28 A2) — 닫힌 질문 거절(서버 문구는 이미 사용자 언어 — `srv.options.*`) ·
            //  504(받았고 아직 처리 중 — 큐 항목은 살아 있다).
            return { ok: false, restore: act.restore, ...(act.closed ? { closed: true, reason: data.reason, error: data.error } : {}), ...(act.stillRunning ? { stillRunning: true } : {}) };
          } else if (data && data.cancelled) {
            // 큐에서 시작 전에 취소됐다(✕) — 이 전송이 켠 작업 표시만 끈다. 큐에 섰다는 것은 앞에 도는 턴이 있다는 뜻이라,
            //  POST 직전에 이미 돌던 턴이면 그 턴의 표시·정지 단추는 그대로 둔다(⑤ — 그 턴의 끝이 끈다). 카드는 이 사실로 다시 열린다.
            if (!busyAtPost) setChatWorking(false, sentTo);
            return { ok: true, cancelled: true };
          } else if (data && data.steered) {
            // mid-turn steering 주입(ADR 2026-07-16) — 이 POST 는 진행 턴을 *이어가게* 메시지를
            // 끼워넣고 즉시 반환한다(턴 완료 아님). 여기서 setChatWorking(false, sentTo) 하면 긴 codex
            // 턴이 계속 도는데도 작업중이 조기에 꺼진다(steering 조기-off 버그). 스킵 — 작업중은
            // 원래 턴의 실제 종료(SSE channel.message.out/turn_done)까지 유지. 사용자 버블은
            // channel.message.in echo 가 낙관적 '대기 중' 버블을 정상 버블로 승격한다.
          } else {
            setChatWorking(false, sentTo); // 동기 POST 반환 = 턴 완료(답은 SSE 로 이미/곧 렌더).
          }
        } catch (err) {
          // ★★**«못 받았다» 를 시계로 추정하지 않는다 — 서버에 물어본다** (2026-09-20,
          //  정태님 신고 3회째). 종전엔 «10초 안에 끊기면 진짜 에러» 로 가르고 글·첨부를
          //  입력창에 되돌렸다. 그런데 **요청은 도착해 처리까지 됐는데 응답만 못 돌아오는**
          //  경우가 있고, 그때 되돌리면 사용자가 다시 눌러 **같은 지시가 두 번** 간다.
          //  ★실측: 보낸 메시지가 `chat_log` 에 멀쩡히 있는데(비서가 그 일을 수행 중)
          //   같은 글과 **첨부 칩까지** 컴포저로 돌아와 있었다. 그 브리지는 연결을 자주
          //   끊는다(같은 날 POST 첫 시도 실패가 열 번 넘었다).
          //  ★바로 아래 «10초 초과» 주석이 이미 옳은 답을 적어놨다 — *"서버가 받았는지
          //   **모른다**"*. 같은 불확실성이 10초 안쪽에도 있는데 거기서만 «안다» 고
          //   단정하고 있었다. 이제 **시간으로 가르지 않고 사실을 확인한다.**
          if (receipt) return uncertain();
          const arrived = upload ? await confirmUploadArrival(upload) : await messageReachedServer(sentTo, text, t0);
          settleAfterArrivalCheck(arrived);
          // ★서버가 받았으면 **평범한 전송과 결과가 같다** — 되돌리지도, 알리지도 않는다
          //  (2026-09-22: 창을 닫으려다 만 것만으로도 이 안내가 떴다. 잘 된 일에 말을
          //   거는 것이라 소음이다). 「작업 중」은 그대로 켜 두므로 화면은 계속 말해 준다.
          if (arrivalOutcome(arrived).normal) return { ok: true };
          // 업로드 메시지는 release 관측이 결론이다 — 시간과 무관하게 되돌린다(`null` = 확인 못 함 → 경고).
          if (upload) {
            if (!busyAtPost) setChatWorking(false, sentTo);
            foldRejectedQueuedBubble(correlationId);
            renderLocalChat("error", arrived === null ? i18n("chat.upload.unconfirmed") : err.message);
            return { ok: false, restore: true };
          }
          // ★확인이 «아니다» 이거나 **확인 자체가 실패**(브리지가 아예 죽음)면 되돌린다 —
          //  그 경우 대개 도달 자체를 못 했고, 틀려도 «보이고 되돌릴 수 있는» 쪽이다.
          //  ★긴 대기 뒤 끊긴 것은 종전대로 **지우지도 되돌리지도 않는다**(현행 유지).
          if (Date.now() - t0 < 10000) {
            // 기다렸다 보낸 메시지는 POST 직전에 이미 돌던 턴의 표시를 끄지 않는다(④·⑤).
            if (!lane || !busyAtPost) setChatWorking(false, sentTo);
            foldRejectedQueuedBubble(correlationId);
            renderLocalChat("error", err.message);
            return { ok: false, restore: true };
          }
          // ★★**되돌리진 않되, 침묵하지도 않는다** (2026-09-22 릴리스 레드팀 P-1).
          //  종전엔 여기가 **완전히 조용했다** — 쓴 글은 전송 시점에 비워진 그대로 사라지고,
          //  오류도 안 뜨고, 「작업 중」은 새로고침 전까지 켜져 있었다. 조용한 소실이다.
          //  ★되돌리지 않는 것은 **일부러**다(바로 위 주석 · `sendRejectionAction` 옆의
          //   그물이 «실패로 안 바꾼다» 를 못 박는다): 서버가 받았는지 모르는데 되돌리면
          //   사용자가 다시 눌러 **같은 지시가 두 번** 간다. 그 판단은 그대로 둔다.
          //  ★바꾸는 것은 **말해주는 것 하나**다. 이건 «잘 처리된 일» 이 아니라 «모른다» 이고,
          //   모르는 것은 알려야 한다(2026-09-22 정태님: *"에러는 확실히 나오면 괜찮은데
          //   잘처리된건 소음이지"* — 이건 그 반대편이다).
          renderLocalChat("info", i18n("chat.send.deliveryUnknown"));
        } finally { receipt?.finish(); }
        return { ok: true };
      };
      const submitOptionValue = (value, promptId, sendOpts) => sendChatMessage(value, undefined, undefined, promptId, sendOpts);

