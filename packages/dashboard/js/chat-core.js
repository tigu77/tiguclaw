      const typeClass = (type) => {
        if (type === "plugin.error" || type.endsWith(".error")) return "t-error";
        if (type.startsWith("channel.message")) return "t-channel";
        if (type.startsWith("region.")) return "t-region";
        if (type.startsWith("memory.")) return "t-memory";
        if (type.startsWith("scheduler.")) return "t-sched";
        return "t-other";
      };

      const stream = document.getElementById("stream");
      const evCountEl = document.getElementById("ev-count");
      const filterEl = document.getElementById("ev-filter");
      const setChatPanel = (panel) => {
        document.body.dataset.chatPanel = panel;
        for (const btn of document.querySelectorAll(".chat-tab")) {
          btn.classList.toggle("active", btn.dataset.chatPanelTarget === panel);
        }
      };
      for (const btn of document.querySelectorAll(".chat-tab")) {
        btn.addEventListener("click", () => setChatPanel(btn.dataset.chatPanelTarget || "chat"));
      }
      let firstEvent = true;
      let evCount = 0;
      // 첫 이벤트 전에도 화면 언어로 — 원본 HTML 에 한국어 «0개 이벤트» 가 박혀 영어 화면에 새던 것(2026-10-01).
      if (evCountEl) evCountEl.textContent = i18n("sys.eventCount", { n: evCount });
      let localChatCount = 0;
      let filterText = "";

      // ── 대화 이력 dedup (기능 B) ─────────────────────────────────────────
      // /api/chat-history 로 그린 과거 메시지와 SSE history replay(최근 50) 가 겹친다.
      // 쓰기 훅이 event.ts 를 그대로 chat_log 에 기록하므로, "ts|role" 키로 이미 렌더된
      // 메시지를 추적해 SSE 의 channel.message.in/out 이 같은 키면 스킵한다(안정 dedup).
      const renderedMsgKeys = new Set();
      // 독립 출력(실행형 커맨드의 늦은 결과, 2026-12-08)은 셋째 인자 = 그 식별자(`standaloneIdOf`) — 같은 ms 의 다른 비서 글과 키가 갈린다.
      const msgKey = (ts, role, standaloneId) => String(ts) + "|" + role + (standaloneId ? "|s:" + standaloneId : "");
      // 도구 스텝 dedup(기능 B) — chat-history 로 그린 영속 스텝과 SSE replay(같은 활동) 가
      // 겹치지 않게. 키 = ts|threadKey|seq (라이브 activity·영속 activity 동일).
      const renderedActivityKeys = new Set();
      // ── 대화 가시 이벤트 렌더러 레지스트리 (2026-08-01) ───────────────────
      // ★왜 레지스트리인가: 이력 복원(history-render.js #18)이 선택지 렌더러
      //  (prompt-options.js #22)를 **직접 부르면 전방 참조**가 된다 — 부팅 async 가
      //  #22 실행 전에 이력을 그리면 TDZ ReferenceError 로 채팅이 통째로 백지가 된다
      //  (2026-07-31 fmtBytes 사고와 같은 형상). Map 은 여기(#11)에 있고 각 렌더러가
      //  자기 파일에서 등록하므로, 이력은 **호출 시점에** 찾는다 = 순서 결합 0.
      //  새 종류가 생겨도 자기 파일에서 한 줄 등록하면 라이브·복원 양쪽에 자동으로 붙는다.
      const chatKindBuilders = new Map();
      const registerChatKindBuilder = (kind, build) => { chatKindBuilders.set(kind, build); };

      const scheduleNoticeKey = (type, ts, p) => `${type}|${ts}|${p.scheduleId}|${p.phase || ""}|${p.threadKey || ""}`;
      registerChatKindBuilder("scheduler.error", (p, _, ts) => buildScheduleNotice("scheduler.error", p, ts));
      registerChatKindBuilder("scheduler.recovered", (p, _, ts) => buildScheduleNotice("scheduler.recovered", p, ts));

      /** prompt.options dedup — 키 = 이벤트ts|세션. replay 가 같은 선택지를 다시 그리지 않게. */
      const renderedPromptOptionKeys = new Set();
      /** 로컬 통지 dedup — 키 = 종류|이벤트ts. 탭 전환 시 함께 비운다(tabs.js resetStreamState). */
      const renderedNoticeKeys = new Set();
      const actKey = (ts, threadKey, seq) => String(ts) + "|" + (threadKey || "") + "|" + (seq == null ? "" : seq);

      // ── 이력 로드 창 보호 (2026-07-28) ───────────────────────────────────
      // 탭 전환·초기 로드는 스트림을 비우고(resetStreamState) 이력 fetch 를 await 한다.
      // 그 창에 도착한 메시지는 **리스트가 비어 있어** vtIsStaleForAppend 의 가드가 꺼지고
      // (`newest > 0` 이 거짓) 무조건 바닥에 붙는다. 이어서 이력이 그 위로 prepend 되면
      // 옛 메시지가 최신 대화 사이에 끼어 "모델이 갑자기 딴소리" 처럼 보인다.
      //   실측(회사 인스턴스): 오늘 11:24:20 · 11:24:50 사이에 어제 18:59:15 · 18:55:30 이
      //   **도착 순서 그대로(=시간 역순)** 끼고 그 아래 11:26:42 가 붙었다.
      // → 창 동안 보류했다가 이력 렌더 후 **시간순으로** 흘린다. 그때는 리스트가 차 있으니
      //   기존 가드가 제 판정을 한다(가드를 약화시키지 않고 그 전제를 지켜 주는 방식).
      let historyLoadDepth = 0;
      const heldSseEvents = [];
      const HELD_SSE_CAP = 200; // 폭주 방어 — 넘으면 오래된 것부터 버린다(원본은 chat_log 보존).
      const beginHistoryLoad = () => { historyLoadDepth += 1; };
      /** 보류분을 시간순으로 흘린다. 로드가 실패해도 반드시 불러야 한다(finally). */
      const endHistoryLoad = () => {
        historyLoadDepth = Math.max(0, historyLoadDepth - 1);
        if (historyLoadDepth > 0) return; // 중첩 로드 — 가장 바깥에서만 흘린다.
        if (heldSseEvents.length === 0) return;
        const q = heldSseEvents.splice(0, heldSseEvents.length);
        q.sort((a, b) => a.ts - b.ts); // 도착순 아님, 시간순.
        for (const e of q) {
          try { e.render(); } catch { /* 한 건 실패가 나머지를 막지 않음 */ }
        }
      };
      /**
       * 이력 로드 중이면 **그리기만** 붙잡는다(true = 호출자는 지금 그리지 않는다).
       *
       * ★이벤트가 아니라 **그리는 함수**를 받는다 (2026-10-09 적대 검토). 종전엔 이벤트를
       *  통째로 붙잡았다가 `renderEvent` 전체로 다시 돌려서, 상태 갱신이 **두 번** 났다 —
       *  탭 전환 직후 `channel.message.in` → `llm.turn_error`(답 없음) 순서면, 흘릴 때 다시 돈
       *  인바운드가 오류의 15초 유예 해제 타이머를 지우고(`cancelErrClear`) 진행 표시를 다시
       *  켜서(`markTurnActive`) «생각 중» 유령이 15분 남았다. 상태(진행 표시·배지·단계)는
       *  **도착할 때 한 번**이고, 이력 창이 미루는 것은 «리스트에 붙이기» 뿐이다.
       *  인자 모양으로 못박아 이벤트째 붙잡는 길 자체를 없앴다.
       * @param {number} ts 정렬 기준(이벤트 시각).
       * @param {() => void} render 붙이기만 하는 함수(dedup·순서 가드 포함).
       */
      const holdSseEventDuringHistory = (ts, render) => {
        if (historyLoadDepth <= 0) return false;
        heldSseEvents.push({ ts: typeof ts === "number" ? ts : 0, render });
        if (heldSseEvents.length > HELD_SSE_CAP) heldSseEvents.shift();
        return true;
      };

      /**
       * 빈 채팅 자리에 **무엇을 말할지** — 순수 판정 (2026-08-21).
       *
       * ★사고: `#chat-empty` 는 HTML 에 처음부터 보이는 상태로 박혀 있고 이력 로드는
       *  비동기라, fetch 가 도는 동안 화면이 **"아직 대화가 없습니다"** 를 띄웠다.
       *  아직 안 받아봤을 뿐인데 "없다"고 단언한 것이고, 대화가 많은 세션일수록 그
       *  거짓말이 오래 보였다. 실패(`!r.ok`)도 같은 문구로 삼켜졌다 — 실패와 빈 대화는
       *  다른 상태다.
       *
       * ★순수 함수로 뽑은 이유: 이 판정이 렌더 안에 있으면 검사가 브라우저를 띄워야만
       *  확인된다. 뽑으면 실행해서 지킬 수 있다(이 레포의 상수 — 검사가 껄끄러우면
       *  코드가 잘못 놓인 것).
       *
       * ★빈 대화엔 **예시 질문**도 준다 (2026-10-16 대시보드 중심 온보딩 — 정태님 «대시보드에 튜토리얼»). 처음 온 사람이
       *  무엇을 할지 모르는 자리가 여기다. 누르면 입력창에 **채우기만** 한다(보내기는 사용자가 — 비서가 맘대로 시작하지 않고 문장을
       *  보고 고칠 수 있게). 첫 답이 곧 AI 연결 확인이다. 단계별 투어는 만들지 않는다(화면이 바뀔 때마다 낡는다).
       *
       * @returns {{show:boolean, title:string, body:string, examples:string[]}}
       */
      const chatEmptyView = (state, count, olderPaused = false) => {
        if (count > 0) return { show: false, title: "", body: "", examples: [] };
        if (state === "loading")
          return { show: true, title: i18n("chat.loading"), body: "", examples: [] };
        if (state === "error")
          return {
            show: true,
            title: i18n("chat.loadFailed"),
            body: i18n("chat.loadFailed.hint"),
            examples: [],
          };
        if (olderPaused)
          return { show: true, title: i18n("chat.historyPending"), body: "", examples: [] };
        return {
          show: true,
          title: i18n("chat.empty"),
          body: i18n("chat.empty.hint"),
          examples: [i18n("chat.start.ex1"), i18n("chat.start.ex2"), i18n("chat.start.ex3")],
        };
      };

      // 이력 로드 상태 — 로드 경로가 **둘**이라(첫 진입·세션 탭 전환) 플래그는 여기 한 곳에
      // 두고 두 경로는 올리기만 한다. 세 번째 경로가 생겨도 판정이 안 갈린다.
      let historyLoadState = "loading"; // "loading" | "ready" | "error"
      const setHistoryLoadState = (s) => {
        historyLoadState = s;
        refreshChatEmpty();
      };

      const refreshChatEmpty = () => {
        const chatEmpty = document.getElementById("chat-empty");
        if (!chatEmpty) return;
        const v = chatEmptyView(historyLoadState, localChatCount, historyOlderPaused);
        chatEmpty.style.display = v.show ? "" : "none";
        if (!v.show) return;
        // 정적 문구지만 DOM 으로 구성한다(문자열 연결 innerHTML 을 이 레포에서 금지).
        chatEmpty.textContent = "";
        const strong = document.createElement("strong");
        strong.textContent = v.title;
        chatEmpty.appendChild(strong);
        if (v.body !== "") chatEmpty.appendChild(document.createTextNode(v.body));
        if (v.examples.length > 0) {
          const list = document.createElement("div");
          list.className = "chat-start-examples";
          for (const ex of v.examples) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "chat-start-ex";
            b.textContent = ex;
            b.addEventListener("click", () => fillChatInput(ex));
            list.appendChild(b);
          }
          chatEmpty.appendChild(list);
        }
      };

      /** 입력창에 채운다(보내지 않는다) — 다음 메시지 제안 수락과 같은 방식: autoGrow·슬래시 등 입력 파이프라인이 알게 input 이벤트. */
      const fillChatInput = (text) => {
        const input = document.getElementById("chat-input");
        if (!input) return;
        input.value = text;
        try {
          if (input.parentElement && input.parentElement.dataset) input.parentElement.dataset.replicatedValue = input.value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        } catch { /* noop */ }
      };

      filterEl.addEventListener("input", () => {
        filterText = filterEl.value.trim().toLowerCase();
        // 일반 이벤트(알 수 없는 유형)는 로그 싱크(데드 로그 패널용·채팅선 숨김)에 쌓인다.
        for (const child of logSink.children) {
          const t = child.dataset.type || "";
          child.style.display =
            filterText === "" || t.includes(filterText) ? "" : "none";
        }
      });

      const ADAPTERS = ["claude", "codex", "openai"];
      const cardByThread = new Map();

