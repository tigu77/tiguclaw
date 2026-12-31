      /**
       * **«현재 세션 컨텍스트» 리소스의 주인** (2026-12-19, 로드맵 «현재 세션 컨텍스트 위젯»).
       *
       * 지금 보고 있는 대화(`activeThreadKey`)의 **마지막 완료 메인 요청 측정 한 묶음**을 `session-context` 리소스로 낸다.
       *  위젯은 `ctx.resource("session-context")` 로 값만 받는다 — `{ threadKey, context }`(`context` null = 미측정), 아직 모르면 `null`.
       * 값이 오는 길 둘: 스냅샷(`GET /api/session-context` — 대화를 옮길 때·재연결·탭이 다시 보일 때) · 이벤트(`session.context` — 서버가
       *  세션 저장 **뒤**·요약/초기화 무효화 때 낸다). 폴링하지 않는다.
       * ★받은 것을 반영하는 판정은 한 곳(`acceptSessionContext`): **지금 보는 대화의 것**이고, 같은 대화에서 이미 받은 것보다
       *  **서버 리비전이 새것**일 때만. 늦게 온 이전 대화의 응답·재연결 replay 의 옛 이벤트·이벤트보다 늦게 도착한 옛 스냅샷이 여기서 걸러진다.
       *  대화를 옮기면 먼저 «모름»(null)으로 비운다 — 이전 대화의 값이 새 대화 값처럼 보이는 순간이 없다.
       * ★스냅샷은 **가장 최근에 시작한 조회의 응답만** 반영한다(요청 세대 `gen` — 대화 이동·재연결·다시 받기마다 오른다).
       *  A→B→A 에서 첫 A 의 늦은 응답, 재연결 뒤 옛 데몬 세대의 늦은 응답은 리비전 비교 전에 여기서 버린다(세대가 다르면 리비전으로
       *  옛것을 가릴 수 없다). 이벤트는 세대와 무관하게 위 판정(같은 세대 안에서는 리비전)을 그대로 탄다.
       */
      (() => {
        /**
         * @param {{threadKey:string,epoch:string,revision:number}|null} cur 지금 반영된 것(옮긴 직후면 null)
         * @param {unknown} incoming 받은 한 줄 `{ threadKey, epoch, revision, context }`
         * @param {string} activeKey 지금 보는 대화
         */
        const acceptSessionContext = (cur, incoming, activeKey) => {
          if (!incoming || typeof incoming !== "object") return false;
          if (incoming.threadKey !== activeKey || activeKey === "") return false;
          if (typeof incoming.epoch !== "string" || typeof incoming.revision !== "number") return false;
          if (cur === null || cur.threadKey !== activeKey || cur.epoch !== incoming.epoch) return true;
          return incoming.revision > cur.revision;
        };
        const store = window.resourceStore;
        const res = store.owned("session-context");
        let shownKey = "";
        let cur = null;
        /** 스냅샷 조회 세대 — 응답은 시작할 때 잡은 값이 아직 최신일 때만 반영한다. */
        let gen = 0;
        const activeKey = () => (typeof activeThreadKey === "string" ? activeThreadKey : "");
        /** 보는 대화가 바뀌었으면 비운다(«모름»). */
        const follow = () => {
          const k = activeKey();
          if (k === shownKey) return;
          shownKey = k;
          cur = null;
          res.set(null);
          if (mainGauge) mainGauge.reset();
        };
        const offer = (incoming) => {
          follow();
          if (!acceptSessionContext(cur, incoming, shownKey)) return false;
          cur = { threadKey: incoming.threadKey, epoch: incoming.epoch, revision: incoming.revision };
          res.set({ threadKey: incoming.threadKey, context: incoming.context && typeof incoming.context === "object" ? incoming.context : null });
          return true;
        };
        const sync = () => {
          follow();
          const g = ++gen; // 앞서 시작한 조회는 이제 낡았다(대화를 옮겼거나 다시 연결했다)
          const k = shownKey;
          if (k === "") return;
          fetch("/api/session-context?threadKey=" + encodeURIComponent(k))
            .then((r) => (r.ok ? r.json() : null))
            .then((v) => { if (g !== gen) return; offer(v); if (v) offerGauge(v.gauge); })
            .catch(() => { /* 다음 대화 이동·재연결·이벤트가 다시 채운다 */ });
        };
        window.acceptSessionContext = acceptSessionContext;
        window.offerSessionContext = offer;
        window.syncSessionContext = sync;
      })();
