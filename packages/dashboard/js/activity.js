      // ── 전체 활동(크로스세션 모니터) — _workspace/all-activity_architect_contract.md §2.
      // 별도 경량 read-only append-only 렌더러. 채팅뷰(#stream·가상화·activeThreadKey 필터·
      // data-threadkey 누수가드·windowing·seq 인터리브·멀티세션 탭)는 절대 참조하지 않는다
      // (하드 제약 §2.1/§3 — 재사용의 "일반화"가 회귀표면을 키운다는 계약 판단). 자체 컨테이너
      // #activity-stream 에만 그리고, 자체 dedup Set·자체 스크롤 상태를 갖는다(상태 격리 §4).
      let activityOldestTs = null;           // 다음 beforeTs 페이지네이션 커서(가장 오래된 로드분 ts).
      let activityReachedOldest = false;     // 더 로드할 과거 배치가 없음.
      let activityLoadingOlder = false;      // 동시 로드 가드.
      const activitySeenMsgKeys = new Set(); // 채팅뷰 renderedMsgKeys 와 별개(§2.1 상태 분리).
      const activitySeenActKeys = new Set();
      const ACTIVITY_MAX_LINES = 200;        // DOM 상한(라이브 프리즈 실측 후 800→200). 초과 시 위(오래된 것)부터 프루닝.
      const ACTIVITY_INIT_LIMIT = 50;        // 초기 entries 요청 상한 — activities 가 entries 에 비례 폭증하므로 작게(라이브 실측: 200→1315줄 프리즈, 50→급감).
      const activityStreamEl = document.getElementById("activity-stream");

      // 세션 배지 표시명 — §3 계약: openTabs(서버 /api/sessions 로 갱신되는 기존 캐시) 재사용,
      // 신규 fetch 없음. openTabs 항목의 name 은 이미 서버 커스텀>파생 우선순위가 반영돼 있다
      // (refreshSessionPreviews). 못 찾으면(전체활동엔 안 연 세션도 나옴) deriveTabFallbackName
      // 이 채널 파생 폴백까지 처리(이미 존재하는 경로, 추가 로직 불필요).
      // ★해석은 공유 `sessionNameFor`(util.js)에 위임한다 (2026-08-06) — 잡 카드가 같은
      //  질문("이 좌표가 어느 세션인가")을 하게 되면서, 각자 파생하면 화면마다 이름이
      //  갈린다. 폴백(파생 "세션N")을 쓸지는 **여기서** 정한다 — 전체활동은 빈칸보다
      //  파생 이름이 낫고, 잡 카드는 지어내지 않고 배지를 생략한다(정책이 다르다).
      const activitySessionName = (tk) => sessionNameFor(tk) || deriveTabFallbackName(tk);

      const buildActivitySessionBadge = (tk) => {
        const b = document.createElement("span");
        b.className = "aav-session-badge";
        b.textContent = activitySessionName(tk);
        b.title = String(tk || "");
        return b;
      };

      // 아코디언 본문에 넣는 *전체* 텍스트(자르지 않음). 접힘=CSS 1줄 클램프(nowrap+ellipsis, 개행은
      // 시각적으로 접힘), 펼침(.expanded)=pre-wrap 로 개행·공백 보존해 전문 표시. 트렁케이트를 렌더
      // 시 baked 하지 않으므로 펼침이 실제로 전문을 드러낸다(재렌더 0). \r\n 정규화 + 양끝 트림만.
      const activityFullText = (text) => String(text || "").replace(/\r\n/g, "\n").trim();

      /**
       * 아코디언을 펼칠 때 **그때 한 번** 마크다운으로 그린다 (2026-08-23 사용자 요청).
       *
       * ★일괄 렌더에서 마크다운을 뺀 판단(위 주석)은 그대로다 — 200라인을 한 번에 만들며
       *  파서를 200번 부르면 프리즈한다(실측해서 뺐던 것). **펼친 카드 하나**만 파싱하면
       *  그 비용이 안 든다. 접힘은 지금처럼 플레인 한 줄이다(한 줄 프리뷰에서 마크다운
       *  기호는 소음이고, 렌더해도 볼 게 없다 — 검색 카드와 같은 이유).
       * ★렌더는 `setChatBody`(markdown.js) 를 **그대로 쓴다**. 채팅 본문과 같은 규칙·같은
       *  sanitize·같은 코드 하이라이팅 — 여기서 두 번째 렌더러를 만들면 같은 글이 화면마다
       *  다르게 보인다.
       * 한 번 그리면 `dataset.mdDone` 으로 표시해 토글할 때마다 다시 파싱하지 않는다.
       */
      const ensureActivityMarkdown = (line) => {
        if (!line || line.dataset.mdDone === "1") return;
        const host = line.querySelector(".aav-md");
        if (!host) return;
        const src = host.dataset.src || "";
        if (src === "") return;
        line.dataset.mdDone = "1";
        try {
          setChatBody(host, src, true);
        } catch {
          host.textContent = src; // 파서 실패는 카드를 안 죽인다(평문 폴백).
        }
      };

      // chat_log 행(entries) → 한 줄. 채팅뷰 buildHistoryDiv 와 달리 turn/스킵 dedup·마크다운 없이
      // 단순 flat 플레인 라인(§2.2 단순 우선 + 프리즈 방지).
      // ── 컨텍스트메뉴(전체활동 라인, context-menu 계약 §2.2) — 세션 점프(백로그 흡수)·복사.
      // 롱프레스 없음(계약 "카드/탭류"에만 롱프레스 — 라인은 kebab+우클릭만).
      registerBuiltinHandler("activity.jump", (ctx) => {
        const tk = ctx.threadKey;
        if (!tk || typeof switchToThread !== "function") return;
        if (!openTabs.some((t) => t.threadKey === tk)) {
          openTabs.push({ threadKey: tk, name: typeof deriveTabFallbackName === "function" ? deriveTabFallbackName(tk) : tk });
        }
        // 전체활동뷰 → 채팅뷰로 전환 + 그 세션 활성화(전체활동 라인에서 세션으로 점프).
        if (typeof setActiveNav === "function") setActiveNav("chat");
        if (typeof setChatPanel === "function") setChatPanel("chat");
        if (typeof setActiveTab === "function") setActiveTab("chat");
        switchToThread(tk);
      });
      registerBuiltinHandler("activity.copy", async (ctx) => {
        if (!navigator.clipboard) return;
        try { await navigator.clipboard.writeText(ctx.label || ""); } catch {}
      });
      registerMenuItems("activity", (ctx) => {
        const items = [];
        if (ctx.threadKey) items.push({ id: "jump", label: i18n("common.jumpSession"), icon: "↪️", action: { kind: "builtin", handler: "activity.jump" } });
        items.push({ id: "copy", label: i18n("common.copy"), icon: "📋", action: { kind: "builtin", handler: "activity.copy" } });
        return items;
      });

      const buildActivityLineFromEntry = (e) => {
        const line = document.createElement("div");
        const role = e.role === "assistant" ? "assistant" : "user";
        line.className = "aav-line aav-" + role;
        if (e.ts != null) line.dataset.ts = String(e.ts);
        const time = document.createElement("span"); time.className = "aav-time"; time.textContent = fmtTime(e.ts);
        const badges = document.createElement("span"); badges.className = "aav-badges";
        badges.appendChild(buildActivitySessionBadge(e.threadKey));
        const chb = buildChannelBadge(e.channel); if (chb) badges.appendChild(chb);
        const icon = document.createElement("span"); icon.className = "aav-role-icon";
        icon.textContent = role === "assistant" ? "🤖" : "🙂";
        // 아코디언: 접힘(기본)=메타+본문 프리뷰 한 줄 인라인, 펼침(클릭 .expanded)=메타 한 줄 위 /
        // 전체 본문 아래 전체폭 wrap. 접힘↔펼침 토글은 CSS flex-wrap(본문 flex-basis)로 처리.
        const meta = document.createElement("div"); meta.className = "aav-meta";
        const chev = document.createElement("span"); chev.className = "aav-chevron"; chev.textContent = "▸";
        meta.appendChild(chev); meta.appendChild(time); meta.appendChild(badges); meta.appendChild(icon);
        const body = document.createElement("div"); body.className = "aav-body";
        const full = activityFullText(e.text);
        const hasAtt = e.attachments && e.attachments.length;
        // 접힘용 플레인 한 줄 + 펼침용 마크다운 그릇(펼칠 때 채운다 — 위 주석).
        const prev = document.createElement("span"); prev.className = "aav-preview";
        // ★한 줄 프리뷰는 기호를 걷어낸다 — 접힌 줄에 `**` 가 그대로 보였다(실측).
        //  펼치면 아래 `.aav-md` 가 진짜 마크다운으로 그린다.
        prev.textContent = stripMarkdownText(full) || (hasAtt ? "" : i18n("activity.emptyMessage"));
        const md = document.createElement("div"); md.className = "aav-md";
        md.dataset.src = full;
        body.appendChild(prev); body.appendChild(md);
        if (hasAtt) {
          const att = document.createElement("span"); att.className = "aav-att-hint";
          att.textContent = "📎×" + e.attachments.length;
          prev.appendChild(att);
        }
        line.appendChild(meta); line.appendChild(body);
        onToggleClick(line, () => {
          line.classList.toggle("expanded");
          if (line.classList.contains("expanded")) ensureActivityMarkdown(line);
        });
        // 컨텍스트메뉴 트리거 — kebab(메타 끝) + 우클릭(라인 전체, 클릭 토글과 별개 이벤트).
        const actCtx = () => ({ type: "activity", targetId: "m|" + e.ts, threadKey: e.threadKey, label: full || e.text || "" });
        attachKebab(meta, "activity", actCtx);
        attachContextMenu(line, "activity", actCtx);
        return line;
      };

      // llm.activity(도구 스텝/텍스트 세그먼트) → 한 줄. diff/output 리치 카드·펼침은 불채택
      // (§2.2, 단순 우선) — label+detail 요약만. kind==="text" 는 텍스트 세그먼트 미리보기.
      const buildActivityLineFromAct = (a) => {
        const line = document.createElement("div");
        line.className = "aav-line aav-tool";
        if (a.ts != null) line.dataset.ts = String(a.ts);
        const time = document.createElement("span"); time.className = "aav-time"; time.textContent = fmtTime(a.ts);
        const badges = document.createElement("span"); badges.className = "aav-badges";
        badges.appendChild(buildActivitySessionBadge(a.threadKey));
        const chb = buildChannelBadge(channelFromThreadKey(a.threadKey)); if (chb) badges.appendChild(chb);
        const skill = skillStepInfo(a);
        const icon = document.createElement("span"); icon.className = "aav-role-icon";
        icon.textContent = a.kind === "text" ? "💬" : (skill ? "🛠" : "🔧");
        const meta = document.createElement("div"); meta.className = "aav-meta";
        const chev = document.createElement("span"); chev.className = "aav-chevron"; chev.textContent = "▸";
        meta.appendChild(chev); meta.appendChild(time); meta.appendChild(badges); meta.appendChild(icon);
        // 실제 응답 모델 (2026-07-27) — 전체활동은 여러 세션·채널이 섞여 흐르는 자리라 어느 줄이
        //  어떤 모델로 돌았는지가 여기서 제일 잘 드러난다(폴백 구간이 뭉텅이로 보인다).
        //  값이 없으면 요소를 아예 안 만든다(거짓값 금지 + 빈 배지가 줄 폭 먹지 않게).
        if (typeof a.model === "string" && a.model.trim() !== "") {
          const mb = document.createElement("span");
          mb.className = "aav-model"; mb.textContent = a.model.trim();
          mb.title = i18n("activity.model.title");
          meta.appendChild(mb);
        }
        const body = document.createElement("div"); body.className = "aav-body";
        if (a.kind === "text") {
          const full = activityFullText(a.text);
          body.textContent = full ? i18n("activity.textResponse", { v: full }) : i18n("activity.textSegment");
        } else {
          const label = skill ? i18n("common.skillStep", { name: skill.name }) : String(a.label || "tool");
          const detail = (!skill && a.detail) ? " — " + activityFullText(a.detail) : "";
          body.textContent = label + detail;
        }
        line.appendChild(meta); line.appendChild(body);
        onToggleClick(line, () => line.classList.toggle("expanded"));
        // 컨텍스트메뉴 트리거 — buildActivityLineFromEntry 와 동형.
        const actCtx2 = () => ({ type: "activity", targetId: "a|" + a.ts + "|" + (a.seq == null ? "" : a.seq), threadKey: a.threadKey, label: body.textContent });
        attachKebab(meta, "activity", actCtx2);
        attachContextMenu(line, "activity", actCtx2);
        return line;
      };

      // 훅 발화 라인 — 도구 라인(buildActivityLineFromAct)과 동형. 차단(blocked)은 눈에 띄게(aav-hook-blocked).
      //   event(PreToolUse/PostToolUse/UserPromptSubmit/Stop) + toolName + 차단사유를 한 줄로.
      const buildActivityLineFromHook = (h) => {
        const line = document.createElement("div");
        line.className = "aav-line aav-hook" + (h.blocked ? " aav-hook-blocked" : "");
        if (h.ts != null) line.dataset.ts = String(h.ts);
        const time = document.createElement("span"); time.className = "aav-time"; time.textContent = fmtTime(h.ts);
        const badges = document.createElement("span"); badges.className = "aav-badges";
        badges.appendChild(buildActivitySessionBadge(h.threadKey));
        const chb = buildChannelBadge(channelFromThreadKey(h.threadKey)); if (chb) badges.appendChild(chb);
        const icon = document.createElement("span"); icon.className = "aav-role-icon";
        icon.textContent = h.blocked ? "⛔" : "🪝";
        const meta = document.createElement("div"); meta.className = "aav-meta";
        const chev = document.createElement("span"); chev.className = "aav-chevron"; chev.textContent = "▸";
        meta.appendChild(chev); meta.appendChild(time); meta.appendChild(badges); meta.appendChild(icon);
        const body = document.createElement("div"); body.className = "aav-body";
        const evName = String(h.event || "hook");
        const tool = h.toolName ? " · " + h.toolName : "";
        const blocked = h.blocked
          ? (h.blockReason
              ? i18n("activity.hook.blockedWhy", { why: activityFullText(h.blockReason) })
              : i18n("activity.hook.blocked"))
          : "";
        body.textContent = i18n("activity.hook", { event: evName, tool, blocked });
        line.appendChild(meta); line.appendChild(body);
        onToggleClick(line, () => line.classList.toggle("expanded"));
        const hookCtx = () => ({ type: "activity", targetId: "h|" + h.ts + "|" + evName + "|" + (h.toolName || ""), threadKey: h.threadKey, label: body.textContent });
        attachKebab(meta, "activity", hookCtx);
        attachContextMenu(line, "activity", hookCtx);
        return line;
      };

      const pruneActivityStream = () => {
        if (!activityStreamEl) return;
        while (activityStreamEl.children.length > ACTIVITY_MAX_LINES) {
          activityStreamEl.removeChild(activityStreamEl.firstChild);
        }
        capKeyStore(activitySeenMsgKeys); // 순수 유틸(1032) 재사용 — dedup Set 도 무한증가 방지.
        capKeyStore(activitySeenActKeys);
      };

      // append-only. 바닥 근처였으면 자동 스크롤 유지(모니터=최근 위주 관측).
      /** 이 활동을 지금 바닥에 붙이면 순서가 깨지는가(=replay 과거분). */
      const ACT_STALE_TOLERANCE_MS = 5000;
      const activityStaleForAppend = (a) => {
        const ts = a && typeof a.ts === "number" ? a.ts : null;
        if (ts === null) return false;
        const list = document.getElementById("activity-stream");
        const last = list && list.lastElementChild;
        const lastTs = last && last.dataset ? Number(last.dataset.ts) : NaN;
        if (!Number.isFinite(lastTs) || lastTs <= 0) return false;
        return ts < lastTs - ACT_STALE_TOLERANCE_MS;
      };

      const appendActivityNode = (node, ts) => {
        // ★순서 가드 (2026-07-29 검토) — dedup 은 있으나 pruneActivityStream 이 키를 축출하고
        //  (KEY_CACHE_MAX) append 는 무조건이라, 키가 빠진 옛 이벤트가 replay 로 오면 바닥에
        //  재삽입된다. 채팅(vtIsStaleForAppend)·매니저(단조)에 넣은 가드가 이 뷰만 빠져 있었다.
        //  이 뷰는 자체 리스트라 마지막 노드의 ts 와 비교한다(임계는 채팅과 동일 5초).
        // ★인자를 넘긴다. 종전엔 자유변수 `a` 를 참조해 **ReferenceError** 였고,
        //  loadAllActivity 의 try{}catch{} 와 SSE 의 catch 가 삼켜 콘솔 에러조차 0 —
        //  「전체 활동」 뷰가 07-29(fc51022) 부터 **한 줄도 안 그렸다**(완전 백지, 무증상).
        //  가드를 넣으면서 뷰 전체를 죽인 것. 판정 함수는 ts 만 쓰므로 ts 를 넘긴다.
        if (activityStaleForAppend({ ts })) return;
        if (!activityStreamEl || !node) return;
        const empty = document.getElementById("activity-empty"); if (empty) empty.remove();
        const nearBottom = activityStreamEl.scrollTop + activityStreamEl.clientHeight >= activityStreamEl.scrollHeight - 60;
        activityStreamEl.appendChild(node);
        pruneActivityStream();
        if (nearBottom) activityStreamEl.scrollTop = activityStreamEl.scrollHeight;
        if (ts != null && (activityOldestTs === null || ts < activityOldestTs)) activityOldestTs = ts;
      };

      const prependActivityNodes = (nodes) => {
        if (!activityStreamEl || !nodes.length) return;
        const prevHeight = activityStreamEl.scrollHeight;
        const frag = document.createDocumentFragment();
        for (const n of nodes) frag.appendChild(n);
        activityStreamEl.insertBefore(frag, activityStreamEl.firstChild);
        activityStreamEl.scrollTop += (activityStreamEl.scrollHeight - prevHeight); // 점프 방지.
      };

      // entries+activities(한 배치) → ts(동률 시 seq) 오름차순 병합 유닛. 채팅뷰 groupMergedItems
      // 와 달리 turn 묶음·텍스트 세그먼트 dedup 로직 없음(§2.2 — 단순함↔일반성 충돌서 단순 우선).
      const mergeActivityBatch = (entries, activities) => {
        const merged = [
          ...entries.map((e) => ({ ts: e.ts, seq: -1, kind: "msg", e })),
          ...activities.map((a) => ({ ts: a.ts, seq: typeof a.seq === "number" ? a.seq : 0, kind: "act", a })),
        ];
        merged.sort((x, y) => (x.ts - y.ts) || (x.seq - y.seq));
        return merged;
      };

      // 유닛 → element(+dedup). 이미 그렸으면 null(초기 스냅샷↔라이브 SSE 중복 방지, 채팅뷰
      // msgKey/actKey 와 동형 아이디어이나 별개 Set — 상태 격리 §2.1).
      const renderActivityUnit = (u) => {
        if (u.kind === "msg") {
          const key = "m|" + u.e.ts + "|" + (u.e.role || "");
          if (activitySeenMsgKeys.has(key)) return null;
          activitySeenMsgKeys.add(key);
          return buildActivityLineFromEntry(u.e);
        }
        if (u.kind === "hook") {
          const h = u.h;
          const key = "h|" + h.ts + "|" + (h.threadKey || "") + "|" + (h.event || "") + "|" + (h.toolName || "");
          if (activitySeenActKeys.has(key)) return null;
          activitySeenActKeys.add(key);
          return buildActivityLineFromHook(h);
        }
        const key = "a|" + u.a.ts + "|" + (u.a.threadKey || "") + "|" + (u.a.seq == null ? "" : u.a.seq);
        if (activitySeenActKeys.has(key)) return null;
        activitySeenActKeys.add(key);
        return buildActivityLineFromAct(u.a);
      };

      // 진입 시 1회 스냅샷(§4 최단순 경로) + beforeTs 페이지네이션(§1.1, /chat-history 와 동일 시맨틱).
      const loadAllActivity = async (initial) => {
        try {
          const qs = initial
            ? ("?limit=" + ACTIVITY_INIT_LIMIT)
            : ("?limit=" + ACTIVITY_INIT_LIMIT + "&beforeTs=" + activityOldestTs);
          const r = await fetch("/api/all-activity" + qs);
          if (!r.ok) return;
          const data = await r.json().catch(() => ({}));
          const entries = Array.isArray(data.entries) ? data.entries : [];
          const activities = Array.isArray(data.activities) ? data.activities : [];
          if (initial) {
            if (activityStreamEl) activityStreamEl.innerHTML = "";
            activitySeenMsgKeys.clear(); activitySeenActKeys.clear();
            activityOldestTs = null; activityReachedOldest = false;
          }
          let units = mergeActivityBatch(entries, activities);
          if (units.length === 0) { if (!initial) activityReachedOldest = true; return; }
          if (initial) {
            // ★볼륨 바운드(라이브 프리즈 실측) — activities 폭증으로 병합이 상한을 크게 넘으면
            // 전부 만들고 프루닝(while-remove) 하면 여전히 그 많은 DOM 을 한 번 생성해 프리즈한다.
            // 렌더 *전에* 최근 ACTIVITY_MAX_LINES 개(꼬리)만 남겨 애초에 노드 생성량을 상한한다.
            // 잘려나간 과거분은 위로 스크롤 시 beforeTs 페이지네이션으로 다시 로드된다.
            if (units.length > ACTIVITY_MAX_LINES) units = units.slice(units.length - ACTIVITY_MAX_LINES);
            for (const u of units) {
              const ts = u.kind === "msg" ? u.e.ts : u.a.ts;
              const node = renderActivityUnit(u);
              if (node) appendActivityNode(node, ts);
            }
            if (activityStreamEl) activityStreamEl.scrollTop = activityStreamEl.scrollHeight;
          } else {
            const nodes = [];
            let minTs = activityOldestTs;
            for (const u of units) {
              const ts = u.kind === "msg" ? u.e.ts : u.a.ts;
              if (minTs === null || ts < minTs) minTs = ts;
              const node = renderActivityUnit(u);
              if (node) nodes.push(node);
            }
            prependActivityNodes(nodes);
            activityOldestTs = minTs;
          }
        } catch {}
      };

      const loadOlderActivity = () => {
        if (activityLoadingOlder || activityReachedOldest || activityOldestTs === null) return;
        activityLoadingOlder = true;
        loadAllActivity(false).finally(() => { activityLoadingOlder = false; });
      };

      // 상단 근처 스크롤 = 더 로드(§2.2 "있으면 좋음" 페이지네이션). 뷰 비활성 시 no-op.
      if (activityStreamEl) {
        activityStreamEl.addEventListener("scroll", () => {
          if (currentView === "activity" && activityStreamEl.scrollTop < 80) loadOlderActivity();
        });
      }

      const showActivityView = () => {
        setActiveNav("activity");
        loadAllActivity(true); // 진입할 때마다 새 스냅샷(단순, 이탈 동안의 갭 없음).
      };

      // 라이브 SSE 분기(§4) — 전체활동뷰가 currentView 일 때만, 전 스레드 그대로 append
      // (activeThreadKey 필터 없음). renderEvent 의 기존 채팅뷰 if/return 사슬과는 별개 호출로,
      // 그 흐름의 return·activityByStep 마스터 저장·매니저 드로어 라우팅을 전혀 건드리지 않는다.
      const handleActivityLiveEvent = (ev) => {
        if (currentView !== "activity") return;
        if (ev.type === "channel.message.in" || ev.type === "channel.message.out") {
          const p = ev.payload || {};
          const tk = p.threadKey;
          if (typeof tk === "string" && tk.indexOf("endpoint:") === 0) return; // 엔드포인트 뷰 소관.
          const role = ev.type === "channel.message.out" ? "assistant" : "user";
          const node = renderActivityUnit({
            kind: "msg",
            e: { ts: ev.ts, threadKey: tk, channel: p.channel, role, text: p.text, attachments: p.attachments },
          });
          if (node) appendActivityNode(node, ev.ts);
          return;
        }
        if (ev.type === "llm.activity") {
          const ap = ev.payload || {};
          if (ap.ts == null) ap.ts = ev.ts;
          if (ap.phase === "end") return; // 실행시간 주석 이벤트 — 단순화(§2.2), 모니터 라인 없음.
          const tk = typeof ap.threadKey === "string" ? ap.threadKey : "";
          // 매니저/서브/게이트웨이 스텝 제외 — bridge historyActivities(§1.2)와 동일 규칙(드로어 소관).
          if (tk.indexOf("worker:") === 0 || tk.indexOf("agent:") === 0 || tk.indexOf("gateway:") === 0) return;
          const node = renderActivityUnit({ kind: "act", a: ap });
          if (node) appendActivityNode(node, ap.ts);
          return;
        }
        if (ev.type === "hook.activity") {
          const h = ev.payload || {};
          if (h.ts == null) h.ts = ev.ts;
          const tk = typeof h.threadKey === "string" ? h.threadKey : "";
          // 도구 라인과 동일 규칙 — 매니저/서브/게이트웨이는 드로어 소관이라 모니터 제외.
          if (tk.indexOf("worker:") === 0 || tk.indexOf("agent:") === 0 || tk.indexOf("gateway:") === 0) return;
          const node = renderActivityUnit({ kind: "hook", h });
          if (node) appendActivityNode(node, h.ts);
          return;
        }
        // prompt.options·llm.turn_*·worker.* 등 — 읽기전용 원칙(§5, 선택지 버튼 렌더 안 함) 또는
        // 이 뷰 범위 밖(§9 후속) → 조용히 무시.
      };

      // ── 마지막 본 페이지 복원 (2026-08-10) ────────────────────────────────
      // 종전엔 새로고침하면 무조건 채팅으로 갔다(아래 부팅 경로). 탭·초안은 이미
      // 복원되는데 **어느 화면을 보고 있었는지**만 저장하는 키가 없었다.
      // ★잘못된 값은 채팅으로 폴백한다 — 사라진 뷰로 복원하면 새로고침할 때마다 빈
      //  화면에 갇힌다(탭 복원이 openTabs 에 없으면 기본 탭으로 가는 것과 같은 이유).
      // ★저장은 여기가 아니라 `setActiveNav`(view-overview.js)에서 한다 — 뷰로 들어가는
      //  문이 여럿이라(홈 카드·컨텍스트 메뉴·뷰 내부 링크) 이 한 문에만 붙이면 나머지로
      //  간 페이지는 새로고침에 사라진다. 여기선 **적용만** 한다.
      const applyView = (view, opts) => {
        if (view === "overview") showOverview();
        else if (view === "providers") showProviders();
        else if (view === "models") showModels();
        else if (view === "plugins") void showPlugins();
        else if (view === "inventory") showInventory();
        else if (view === "projects") showProjects();
        else if (view === "endpoints") showEndpoints();
        else if (view === "activity") showActivityView();
        else if (view === "chat") { setActiveNav("chat"); setChatPanel("chat"); setActiveTab("chat"); scrollChatToNewest(); focusChatInput(); }
        else if (view === "settings") showSettings();
        else return false; // 모르는 뷰 — 호출부가 폴백한다.
        // 모바일은 뷰를 열면 본문 탭으로(종전 동작 유지).
        if (window.matchMedia("(max-width: 900px)").matches && ["overview","providers","models","inventory","plugins","settings","projects","endpoints","activity"].includes(view)) setActiveTab("main");
        return true;
      };
      // 부팅 복원 — 저장값이 없거나 못 그리면 채팅(기존 동작). 다른 모듈이 다 로드된
      // 뒤에 돌도록 마이크로태스크 뒤로 미룬다(showX 들이 이 파일보다 뒤에 정의된다).
      window.restoreLastView = () => {
        // ★**부팅 시점에 얼린 값**을 본다(view-overview.js). 지금 localStorage 를 다시
        //  읽으면 부팅의 showOverview() 가 이미 "overview" 로 덮어쓴 뒤라 항상 무효다.
        const saved = window.__dashBootView;
        // ★"chat" 도 복원한다 (2026-08-11). 종전엔 `saved === "chat"` 이면 건너뛰었는데,
        //  그건 **부팅 기본값이 채팅이라는 낡은 가정**이었다 — 실제 부팅은
        //  `showOverview()` 다. 그래서 채팅을 보다가 새로고침하면 overview 로 튀었다
        //  (헤드리스 실측). 저장값이 곧 사용자가 보던 화면이므로 그대로 되돌린다.
        if (!saved) return false;
        try {
          return applyView(saved) === true;
        } catch {
          return false; // 렌더 실패 = 폴백(채팅). 갇히지 않는 게 우선.
        }
      };

      for (const btn of document.querySelectorAll(".nav-button")) {
        btn.addEventListener("click", () => {
          const view = btn.dataset.view;
          applyView(view);

          // 채널·에이전트 top-nav 제거(ADR 2026-07-17 §5 오픈이슈#1, Phase 3b-1) — 채널은 모듈 뷰
          // (data-view="providers")에 흡수, 실행 중 에이전트는 백그라운드 드로어 잡카드 소관.
          // 🖥️ 셸 top-nav 제거(ADR §5, Phase 3b-2) — 백그라운드 드로어 안 별도 섹션으로 이식
          // (showShells 는 이제 openBg 로 드로어를 여는 함수, background-drawer.js 표면 B 소관).
          if (window.matchMedia("(max-width: 900px)").matches && ["overview","providers","models","inventory","plugins","settings","projects","endpoints","activity"].includes(view)) setActiveTab("main");
        });
      }

      refreshChatEmpty();
      showOverview();
      fetchProviders();
      setInterval(fetchProviders, 30000);
      fetchInventory();
      setInterval(fetchInventory, 30000);
      fetchProjects();
      setInterval(fetchProjects, 30000);
      fetchModelProfiles();
      setInterval(fetchModelProfiles, 30000);
      fetchPluginCount();
      setInterval(fetchPluginCount, 30000);

      // 앱 버전 — /api/health(bridge)의 version 을 헤더 부제에 1회 반영(하드코딩 stale 방지).
      // ★같은 응답의 `active_turn_threads` 로 **진행 중 턴을 복원**한다 (2026-08-09 사용자 신고).
      //  종전엔 작업중 표시가 SSE `llm.turn_start` 로**만** 켜졌다. `activeTurns` 는 브라우저
      //  메모리라 새로고침하면 비고, 이미 시작된 턴의 turn_start 는 **다시 오지 않는다**(SSE 는
      //  그 시점 이후만 흘린다). 그래서 새로고침 순간 "작업 중"도 세션 탭 진행 배지도 통째로
      //  사라졌고, 사용자는 비서가 놀고 있는 줄 알았다.
      //  ★서버는 원래부터 알고 있었다(`getInflightTurns().keys`) — 부품이 다 있고 **배선만**
      //   없었다. 바로 위 히스토리 상한 사고와 정반대 짝이다(그땐 소비처는 있고 재료가 없었다).
      // ★판정만 뽑아 검사 가능하게 (2026-08-09). `null`(모름)과 `[]`(없음)은 **다르다** —
      //  서버가 미등록이면 null 을 준다(0 과 구분하려고 그렇게 설계돼 있다). 모를 때 켜면
      //  가짜 "작업 중"이 영원히 남고, 없을 때 켜도 같다. 둘 다 빈 목록으로 떨어뜨린다.
      const activeThreadsFromHealth = (h) => {
        const keys = h && Array.isArray(h.active_turn_threads) ? h.active_turn_threads : [];
        return keys.filter((k) => typeof k === "string" && k !== "");
      };
      restoreActiveTurns();
      function restoreActiveTurns() {
        fetch("/api/health").then((r) => r.json()).then((h) => {
          const sub = document.getElementById("app-sub");
          if (h && typeof h.version === "string") {
            appVersion = h.version;
            appAssets = typeof h.assets === "string" ? h.assets : appAssets;
            if (sub) sub.textContent = i18n("app.subWithVersion", { version: h.version }); // 브랜드 옆 부제 = 버전만.
            if (currentView === "overview") setTimeout(showOverview, 0);
          }
          // 시작시각은 서버가 안 준다 → 모른다고 표시한다(경과시간 미표시).
          for (const k of activeThreadsFromHealth(h)) markTurnActive(k, { startUnknown: true });
        }).catch(() => { /* health 미도달 — 부제 기본 유지, 복원은 SSE 가 이어받는다 */ });
      }

      const connDot = document.getElementById("conn-dot");
      const connText = document.getElementById("conn-text");
      const setConn = (up) => {
        connDot.className = "dot " + (up ? "up" : "down");
        connText.textContent = up ? i18n("activity.live") : i18n("activity.reconnecting");
      };

      // SSE 연결 — 재연결 가능 클로저. EventSource 는 보통 끊기면 자동 재연결하지만,
      // 비-200 등 치명 에러면 CLOSED 로 영구 종료(자동 재연결 X) → 탭 stale. 그 경우만
      // 수동 재연결한다(데몬 재시작·블립 내성). 서버측 하트비트(: ping)와 함께 동작.
      let es = null;
      // ★liveness 워치독(2026-07-26) — onerror 만으로는 **조용한 죽음**을 못 잡는다. 연결이
      //  half-open 이 되면(맥 절전·네트워크 전환·프록시 idle timeout) 브라우저는 에러를 안 받고
      //  readyState 도 OPEN 이라 자동 재연결이 영영 안 걸린다. 그 사이 발행된 이벤트를 통째로
      //  놓쳐 카드가 "실행 중"으로 굳었다(실측: 끝난 매니저가 30분째 도는 것처럼 보임).
      //  서버가 20s 마다 `stream.heartbeat` **실제 이벤트**를 보내므로(코멘트 ping 은 onmessage
      //  미발화라 관측 불가였음), 마지막 수신 시각을 추적해 임계 초과면 강제 재연결한다.
      let lastRecvAt = Date.now();
      const STREAM_STALE_MS = 70_000; // 하트비트 3회(60s) + 여유.
      const forceReconnect = () => {
        setConn(false);
        connectStream(); // 직전 연결 닫기·예약 취소는 connectStream 이 한다(한 곳).
      };
      /**
       * 데몬이 **다른 버전으로** 바뀌어 있으면 이 탭을 새로고침한다.
       *
       * ★열어둔 탭은 옛 js 를 들고 있는데 서버만 새 버전이 되는 창이 있다 — 그러면 새 와이어
       *  (`DisplayText` 스펙 객체 등)를 옛 렌더러가 문자열처럼 써서 `[object Object]` 가 뜬다.
       *  자동 새로고침은 종전에 `update-chip` 의 `reloadWhenBack` 하나뿐이었고 그건
       *  **그 탭의 칩으로 업데이트를 시작했을 때만** 돈다 — 텔레그램 `/update`·CLI·배포
       *  스크립트·재시작으로 올라간 경우엔 아무도 안 알려준다. SSE 는 알아서 재연결하므로
       *  탭은 멀쩡히 살아 있고, 그래서 **사용자가 새로고침할 이유를 못 느낀다.**
       * 재연결 때만 본다(부팅 첫 연결은 `appVersion` 이 아직 비어 있어 그냥 지나간다).
       */
      const reloadIfServerChanged = () => {
        if (appVersion === "") return; // 아직 버전을 모른다 = 비교할 것이 없다.
        fetch("/api/health")
          .then((r) => r.json())
          .then((h) => {
            // ★**자산 지문도 본다** (2026-08-28). 버전만 보면 sync 배포(버전 동일)에서
            //  영영 안 바뀌어, 서버는 새 프런트를 서빙하는데 브라우저는 옛 JS 를 계속 쓴다
            //  — 실제로 오늘 28번 재시작하는 동안 그랬고, 새로 만든 위젯 호스트가 그
            //  화면엔 아예 없었다(사용자에겐 "위젯이 안 나온다" 로 보인다).
            const verChanged = typeof h.version === "string" && h.version !== appVersion;
            const assetsChanged =
              typeof h.assets === "string" && h.assets !== "" && appAssets !== "" &&
              h.assets !== appAssets;
            if (h && (verChanged || assetsChanged)) {
              window.location.reload();
            }
          })
          .catch(() => { /* health 미도달 — 다음 재연결에 다시 본다 */ });
      };

      // ★연결은 **언제나 하나** (2026-10-09 적대 검토). 종전엔 onerror(CLOSED)가 3초 뒤
      //  재연결을 예약하고, 그 사이 forceReconnect(워치독·탭 복귀)가 새로 열면 예약분이 **또**
      //  열었다 — 앞의 것은 아무도 안 닫아 EventSource 가 둘이 되고, 모든 이벤트가 두 번
      //  렌더 경로를 탔다(진행 표시·배지·잡 카드). 여는 자리에서 직전 연결을 닫고 예약을
      //  지우면, 누가 몇 번 부르든 남는 건 마지막 하나다.
      let reconnectTimer = null;
      const connectStream = () => {
        if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        try { if (es) es.close(); } catch { /* 이미 닫힘 */ }
        const mine = new EventSource("/api/events");
        es = mine;
        lastRecvAt = Date.now();
        es.onopen = () => {
          window.nextQueue?.sync(activeThreadKey);
          lastRecvAt = Date.now();
          setConn(true);
          // 끊겨 있는 동안 끝난 잡이 "진행 중" 유령으로 남지 않게 서버와 대조(2026-07-28).
          // replay 는 창(최근 N건) 밖의 종료 이벤트를 못 주므로 replay 만으로는 못 고친다.
          try { if (typeof window.reconcileBgJobs === "function") window.reconcileBgJobs(); } catch {}
          try { if (typeof window.refreshJobSteps === "function") window.refreshJobSteps(); } catch {}
          // 끊긴 동안 지나간 «현재 세션 컨텍스트» 변화도 스냅샷으로 맞춘다(부팅 첫 연결도 여기를 지난다).
          try { if (typeof window.syncSessionContext === "function") window.syncSessionContext(); } catch {}
          reloadIfServerChanged();
        };
        es.onmessage = (m) => {
          lastRecvAt = Date.now(); // 하트비트 포함 — 모든 수신이 liveness 증거.
          setConn(true);
          try { renderEvent(JSON.parse(m.data)); } catch (e) { /* skip malformed */ }
        };
        es.onerror = () => {
          // 이미 갈아끼운 옛 연결의 늦은 오류는 지금 연결의 상태를 건드리지 않는다.
          if (es !== mine) return;
          setConn(false);
          // CONNECTING(=자동 재연결 중)이면 브라우저에 맡기고, CLOSED(치명)면 수동 재연결.
          if (mine.readyState === EventSource.CLOSED && reconnectTimer === null) {
            reconnectTimer = setTimeout(connectStream, 3000);
          }
        };
      };
      // 주기 점검 — 무수신이 임계를 넘으면(=조용한 죽음) 강제 재연결. 재연결 시 서버가 최근
      // 이벤트를 replay 하므로 놓친 상태가 복구된다(유령 카드 해소).
      setInterval(() => {
        if (Date.now() - lastRecvAt > STREAM_STALE_MS) forceReconnect();
      }, 15_000);
      // 탭 복귀 즉시 점검 — 절전/백그라운드 복귀가 가장 흔한 조용한 죽음 케이스라, 다음 주기를
      // 기다리지 않고 바로 회복시킨다(모바일 사파리 포함).
      /**
       * ★백그라운드 상태 재동기 — **한 곳** (2026-08-02 사용자 제보).
       *
       * 증상: 다른 세션 탭이나 다른 화면을 보다가 돌아오면 끝난 잡이 계속 "진행 중".
       * 새로고침하면 정상 → 서버는 멀쩡하고 **클라가 안 맞춘 것**.
       *
       * 근본: 대조(reconcileBgJobs)가 **부팅 1회 + SSE 재연결(onopen)** 에만 걸려 있었다.
       * 화면 전환은 둘 다 아니다 — SSE 는 계속 붙어 있으니 onopen 이 안 뜬다. 그 사이
       * 끝난 잡의 `worker.done` 은 화면이 없을 때 지나가고 **다시 오지 않는다**
       * (hydrateActiveJobs 주석이 그 경우를 이미 설명하고 있었다 — 트리거만 없었다).
       *
       * 그래서 "보는 순간"마다 맞춘다. 비용은 GET 두 번이고 둘 다 멱등이다
       * (같은 jobId=같은 카드). 트리거를 늘리는 대신 **판정을 여기 하나로** 둔다.
       */
      const resyncBackground = () => {
        try { if (typeof window.reconcileBgJobs === "function") window.reconcileBgJobs(); } catch { /* noop */ }
        try { if (typeof window.resyncShells === "function") window.resyncShells(); } catch { /* noop */ }
        try { if (typeof window.resyncTimers === "function") window.resyncTimers(); } catch { /* noop */ }
        try { if (typeof window.syncSessionContext === "function") window.syncSessionContext(); } catch { /* noop */ }
      };
      window.resyncBackground = resyncBackground;

      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") return;
        // 연결이 죽었으면 재연결(그 onopen 이 대조를 부른다). 살아 있어도 **맞추긴 해야
        // 한다** — 탭이 숨은 동안 끝난 잡은 이벤트가 이미 지나갔다.
        if (Date.now() - lastRecvAt > STREAM_STALE_MS) forceReconnect();
        else resyncBackground();
      });
      // ══ 멀티세션 탭(ADR 2026-07-15 Phase 2) ══════════════════════════════════
      // 각 탭 = 독립 대화 세션(dashboard:<uuid> threadKey). 기본 = dashboard:default(연속성).
      // 열린 탭 목록 = 클라 localStorage(UI 선호, D2). 세션 존재/프리뷰 = 서버 /api/sessions.
      // 탭 전환 = 스트림 DOM/게이트(B계층) 리셋 + active 세션 이력 fetch 재빌드(§3.2). 마스터
      // 데이터(A, activityByStep·activeTurns·jobCards)는 전 스레드 무필터 보존(§3.4).
      const TABS_LS = "dash.tabs.v1";       // [{threadKey,name,channel?}]
      const UNSENT_SS = "dash.unsent.v1";    // sessionStorage — 첫 글을 보내기 전인 새 대화 → 쓰다 만 글(쓰기는 chat-send.js `persistDraftText`).
      const ACTIVE_LS = "dash.activeTab.v1"; // activeThreadKey
      const SEQ_LS = "dash.tabSeq.v1";       // "세션 N" 단조 카운터
      const SESSION_NUM_LS = "dash.sessionNums.v1"; // threadKey → 안정 세션 번호(첫 등장 순서로 배정·영속). dashboard:default=1 시드.
      const CLOSED_LS = "dash.closedTabs.v1"; // 사용자가 명시 닫은 세션 id — 서버 세션 병합 시 재노출 차단(닫기 보존).
      // 서버 세션 병합 시 자동 노출 상한 — 대시보드 자기 세션 외 원격/레거시 세션(텔레그램·CLI 등)이
      // 무한 증가해도 탭바를 바운드(recency 순, 서버가 이미 last_used_at DESC). 과설계 방지.
      const MAX_SURFACED_TABS = 10;
      // dev DB 노이즈(test:·bridge:·내부 파생)를 목록에서 배제 — prod 엔 없지만 라이브 dev DB 방어.
      // 서버 excludeInternal 과 belt-and-suspenders(worker:/agent:/endpoint:/gateway:/scheduler:/::sub::).
      const NON_CONVO_PREFIXES = ["worker:", "agent:", "endpoint:", "gateway:", "scheduler:", "plugin:", "test:", "bridge:"];
      const isSurfaceableSession = (tk) => {
        if (typeof tk !== "string" || tk === "") return false;
        if (tk.indexOf("::sub::") !== -1) return false;
        for (const p of NON_CONVO_PREFIXES) if (tk.indexOf(p) === 0) return false;
        return true;
      };
      /**
       * **탭을 자동으로 열지** 판정한다 — 목록에 보이는 것과 **다른 질문**이다 (2026-08-09).
       *
       * 목록은 "존재하나", 탭바는 "지금 내 화면 한 자리를 줄 만한가" 다. 세션 목록의 프로브
       * 필터를 폐지하자(a431a4e) 그 둘이 붙어 있어서 **검증 흔적이 탭으로 자동 개설**됐다 —
       * 실측(돌쇠): 자동 개설 후보 12개 중 6개가 `verify:*`·`cr-e2e-high`·`regr-flush`.
       * 2026-08-03 사용자 신고("Verify 세션탭 떠있는건 뭐지?")가 그대로 재발하는 형상이다.
       *
       * ★접두 목록(`NON_CONVO_PREFIXES`)에 `verify:` 를 더 적는 건 같은 병이다 — 새 접두가
       *  생기면 또 샌다([[feedback_hand_maintained_lists]]). 대신 **사용자 행동**을 본다:
       *  이름을 붙였으면 쓰는 세션이다. 안 붙였으면 목록엔 보이되 탭은 **사용자가 눌러서**
       *  연다. 판단을 코드가 가로채지 않는다([[feedback_capability_not_routing]]).
       */
      const shouldAutoOpenTab = (s) =>
        isSurfaceableSession(s && s.threadKey) &&
        typeof s.name === "string" && s.name.trim() !== "";
      const loadClosedSet = () => {
        try { const a = JSON.parse(localStorage.getItem(CLOSED_LS) || "[]"); return new Set(Array.isArray(a) ? a : []); }
        catch { return new Set(); }
      };
      // ★닫기는 **서버가 정본**이다 (2026-08-03). 종전엔 localStorage 에만 기록해서, 탭바가
      //  서버 목록에서 안 열린 세션을 되살릴 때 **다른 브라우저·기기·캐시 정리 뒤엔 닫은
      //  세션이 그대로 다시 올라왔다**(사용자 증상: "세션이 계속 생긴다"). 서버엔 이미
      //  `archived_at` 과 `/sessions archive` 가 있었는데 같은 판단을 여기서 또 하고 있었다.
      //  로컬 기록은 **낙관적 반영**으로만 남긴다 — 요청이 실패해도 이 탭에선 닫힌 채로
      //  보이고(체감 즉시), 다음 폴에서 서버 상태로 수렴한다.
      const markClosed = (tk) => {
        try { const s = loadClosedSet(); s.add(tk); localStorage.setItem(CLOSED_LS, JSON.stringify([...s])); } catch {}
        fetch("/api/session-archive", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ threadKey: tk, archived: true }),
        }).catch((e) => console.warn("session-archive 실패(로컬만 반영):", e && e.message ? e.message : e));
      };
      let openTabs = [];       // [{ threadKey, name, preview?, channel? }]
      let sessionSeq = 0;
      let switchToken = 0;     // 전환 중 stale 이력 배치가 다른 탭에 렌더되는 것 방지.
      const sessionTabsEl = document.getElementById("session-tabs");

      const persistTabs = () => {
        try {
          localStorage.setItem(TABS_LS, JSON.stringify(openTabs.map((t) => ({ threadKey: t.threadKey, name: t.name, ...(t.channel ? { channel: t.channel } : {}) }))));
          localStorage.setItem(ACTIVE_LS, activeThreadKey);
          localStorage.setItem(SEQ_LS, String(sessionSeq));
        } catch {}
      };

      /** 이 창이 새로고침 직전에 쓰던 새 대화 [threadKey, 글][] — 탭(`loadTabs`)과 글(chat-send.js)을 같은 값에서 되살린다. 닫은 대화와 모양이 틀린 저장분은 뺀다. */
      const unsentDrafts = () => {
        try {
          const closed = loadClosedSet(); // 부팅 중(chat-send.js 가 실리기 전)에 닫으면 저장분이 아직 옛 값이다.
          return Object.entries(JSON.parse(sessionStorage.getItem(UNSENT_SS) || "{}"))
            .filter(([tk, text]) => tk.startsWith("dashboard:") && !closed.has(tk) && typeof text === "string" && text.trim() !== "");
        } catch { return []; }
      };
      const loadTabs = () => {
        try {
          const raw = localStorage.getItem(TABS_LS);
          const arr = raw ? JSON.parse(raw) : null;
          if (Array.isArray(arr) && arr.length) {
            // 채널/세션 분리(ADR 2026-07-15) — 세션은 채널 무관이라 dashboard: 접두 필터 폐지.
            // 서버 병합으로 노출된 레거시 세션(tg:·cli:)도 재로드에 보존되게 임의 threadKey 허용.
            openTabs = arr
              .filter((t) => t && typeof t.threadKey === "string" && t.threadKey !== "")
              .map((t) => ({ threadKey: t.threadKey, name: typeof t.name === "string" && t.name ? t.name : deriveTabFallbackName(t.threadKey), ...(typeof t.channel === "string" && t.channel ? { channel: t.channel } : {}) }));
          }
        } catch {}
        if (!openTabs.length) openTabs = [{ threadKey: DEFAULT_DASH_THREAD, name: deriveTabFallbackName(DEFAULT_DASH_THREAD) }];
        // 기본 세션은 항상 존재(닫기 불가) — 복원 목록에 없으면 맨 앞에 삽입.
        if (!openTabs.some((t) => t.threadKey === DEFAULT_DASH_THREAD)) {
          openTabs.unshift({ threadKey: DEFAULT_DASH_THREAD, name: deriveTabFallbackName(DEFAULT_DASH_THREAD) });
        }
        // 이 창이 새로고침 직전에 쓰던 새 대화를 `pending` 으로 되살린다 (2026-12-27) — 안 그러면 서버 행이 없어 고아로 정리되고, 글은 남아도 열 탭이 없다.
        //  다른 창이 공유 탭 목록에서 이미 뺐을 수 있어, 없으면 다시 넣는다.
        for (const [tk] of unsentDrafts()) {
          const tab = openTabs.find((t) => t.threadKey === tk);
          if (tab) tab.pending = true;
          else openTabs.push({ threadKey: tk, name: deriveTabFallbackName(tk), pending: true });
        }
        try { const s = parseInt(localStorage.getItem(SEQ_LS) || "0", 10); if (Number.isFinite(s) && s > 0) sessionSeq = s; } catch {}
        let act = DEFAULT_DASH_THREAD;
        try { const a = localStorage.getItem(ACTIVE_LS); if (a && openTabs.some((t) => t.threadKey === a)) act = a; } catch {}
        activeThreadKey = act;
      };

