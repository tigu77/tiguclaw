      // ── 축1 선택지(버튼 묶음) — 대시보드 채널 렌더 ─────────────────────────
      // http-bridge 가 publish 한 prompt.options 이벤트를 채팅 흐름에 버튼 묶음으로 렌더.
      // 버튼 클릭 = 사용자가 그 value 를 입력한 것과 동치 → 기존 chat-form 과 동일하게
      // POST /api/messages {text:value, threadKey}. 클릭 후 묶음 비활성(중복 클릭 방지).
      // 비차단: 전송은 백그라운드(에러는 status/로컬 오류 버블로 표면화). route() 단일 인격
      // 재진입이라 새 세션/스레드 0 — threadKey 는 페이로드 우선, 없으면 대시보드 기본.
      // 채팅 진행 상태 표시 — 켜면 "<이름> 작업 중…"(펄스), 끄면 지움. 답(SSE)·에러 시 해제.
      // 진행 표시(모든 채널) — 회전 스피너 + 경과시간. 대시보드 자기 발신뿐 아니라 텔레그램·CLI
      // 등 어느 채널의 턴이 진행 중이어도 표시(SSE channel.message.in=시작, .out/turn_done/
      // turn_error=종료). activeTurns: threadKey→{start,channel}. 하나라도 있으면 working. 대표는
      // 내 대화(activeThreadKey) 우선, 없으면 가장 이른 것. 여럿이면 "(+N)". 스피너 요소는 유지하고
      // 경과 텍스트만 1초 틱 갱신(애니메이션 끊김 방지).
      let chatWorkingTimer = null;
      const activeTurns = new Map(); // threadKey -> startTime(ms). 채널 무관 — 단일 인격 취급.
      // activeTurns 변경 시 세션 탭 진행 뱃지 갱신 훅(멀티세션 탭, 나중에 renderTabBar 로 연결).
      // let 홀더로 두어 TDZ(const 상수 뒤늦은 정의) 회피 — 정의 전엔 null 이라 no-op.
      let onTurnsChanged = null;
      // stale 임계 — 어떤 실제 턴도 이보다 오래 못 감(codex 턴 캡 ~10분 + 여유). 초과 진행표시는
      // turn_done 을 놓친 유령(SSE 재연결·replay·데몬 재시작 중)으로 보고 해제(영구 '작업 중' 방지).
      const STALE_TURN_MS = 15 * 60 * 1000;
      /**
       * 이 턴이 **지금 무엇을 하고 있나** — threadKey → {kind,label} (2026-08-21 사용자 요청).
       * `llm.activity` 가 올 때마다 갱신되고 턴이 끝나면 지워진다. 없으면 "생각 중".
       */
      const turnPhase = new Map();
      const setTurnPhase = (tk, kind, label) => {
        const k = tk || activeThreadKey;
        if (!activeTurns.has(k)) return; // 안 도는 턴의 단계를 기억하지 않는다.
        turnPhase.set(k, { kind: kind || "", label: label || "" });
        if (k === activeThreadKey) refreshWorking();
      };

      /**
       * 입력창 위 진행 표시가 **무엇을 말할지** — 순수 판정 (2026-08-21 사용자 요청).
       *
       * ★사고: 이 줄은 **내 입력창 바로 위**라 누구나 "내 요청 상태" 로 읽는다. 그런데 판정이
       *  `activeTurns.size > 0` 이었다 — 내 대화가 놀고 있어도 **다른 세션의 턴**이나
       *  **백그라운드 잡**이 하나 있으면 "돌쇠 작업 중" 이 떴다(둘 다 헤드리스로 재현).
       *  2026-08-06 에 같은 이유로 *경과시간*은 고쳤는데, **깃발 자체**는 그대로였다 —
       *  고쳐진 축과 안 고쳐진 축이 나란히 있던 자리다.
       *
       * ★세 상태를 가른다: 내가 일을 시킨 중(작업 중) / 메인은 비었고 백그라운드만 도는 중
       *  (대기 중) / 아무것도 없음(숨김). "대기 중" 을 따로 두는 이유는 그때 **말을 걸어도
       *  된다**는 뜻이기 때문이다 — 사용자가 알아야 하는 건 그거다.
       *
       * @returns {{show:boolean, label:string, elapsed:string, idle:boolean}}
       */
      const workingBannerView = (v) => {
        const name = v.assistantName || i18n("axis.assistant");
        if (v.mineActive) {
          const doing = doingText(v.phase); // 잡 카드와 **같은 판정**(util.js 정의점).
          const why = v.reason ? " · " + v.reason : "";
          // ★다른 세션 이야기는 **여기 안 쓴다** (2026-08-24 사용자 지정: "어차피 세션별로
          //  나오는 부분이라 다른 세션 내용이 들어갈 필요는 없지 않아?"). 종전엔 `(+N)` 을
          //  붙였는데, 이 줄은 **내 입력창 바로 위**라 누구나 자기 요청 상태로 읽는다 —
          //  거기 남의 세션 수를 얹으면 한 자리가 두 가지를 말한다. 이름도 링크도 없는
          //  숫자여서 보고 할 수 있는 것도 없었다. 그 사실은 세션 탭의 진행 점이 말한다.
          return {
            show: true,
            idle: false,
            label: name + " · " + doing + why + (v.mineStart ? " ·" : ""),
            elapsed: v.mineStart ? fmtElapsed(v.now - v.mineStart) : "",
          };
        }
        if (v.bgRunning > 0) {
          return {
            show: true,
            idle: true,
            label: i18n("axis.idleWithBg", { name, n: v.bgRunning }),
            elapsed: "",
          };
        }
        return { show: false, idle: false, label: "", elapsed: "" };
      };

      /** 내 세션이 띄운, 지금 도는 백그라운드 잡 수. 없으면 0(모르면 0 — 지어내지 않는다). */
      const myRunningBgJobs = () => {
        if (typeof jobCards === "undefined" || typeof isBgInScope !== "function") return 0;
        let n = 0;
        for (const e of jobCards.values()) {
          if (e.status === "running" && isBgInScope(e.threadKey, e.ownerTk)) n += 1;
        }
        return n;
      };

      /** 지금 화면에 그릴 값 — 판정은 위 순수 함수가 하고 여기선 재료만 모은다. */
      const currentBannerView = () =>
        workingBannerView({
          assistantName,
          mineActive: activeTurns.has(activeThreadKey),
          // ★`get` 은 복원분에서 null 이다(시작시각을 모른다) — 그대로 넘긴다.
          mineStart: activeTurns.get(activeThreadKey) ?? null,
          phase: turnPhase.get(activeThreadKey) ?? null,
          reason: turnReason.get(activeThreadKey) ?? "",
          bgRunning: myRunningBgJobs(),
          now: Date.now(),
        });

      const paintWorking = (s) => {
        const v = currentBannerView();
        const lab = s.querySelector(".chat-work-label");
        if (lab) lab.textContent = v.label;
        const el = s.querySelector(".chat-elapsed");
        if (el) el.textContent = v.elapsed;
        const sp = s.querySelector(".chat-spinner");
        // 대기 중엔 스피너를 돌리지 않는다 — 도는 그림은 "내 일이 진행 중" 이라는 뜻이다.
        if (sp) sp.textContent = v.idle ? "💤" : "✳️";
        s.classList.toggle("idle", v.idle);
      };
      /**
       * 컴포저 버튼이 **전송이냐 정지냐** — 순수 판정 (2026-09-05 사용자 요청).
       *
       * ★능력은 이미 있었다: `/stop` 이 그 스레드의 진행 중 턴을 프로세스 안 죽이고 abort
       *  한다(세 어댑터에 `abortSignal` 이 관통하고 포그라운드 셸까지 끊는다). 없던 건
       *  **손잡이**다 — 턴이 도는 중에 슬래시를 타이핑하는 건 가장 치기 어려운 순간이고,
       *  모바일에선 더하다. 잡 카드엔 진작 중지 버튼이 있었는데 정작 «내가 보고 있는 턴»
       *  에만 없었다.
       *
       * ★«작업 중이면 정지» 가 **아니다** — «작업 중이고 할 말이 없을 때» 정지다. 이 대시보드는
       *  턴이 도는 중에도 전송이 열려 있고(돌고 있는 턴에 말을 얹는 mid-turn steering,
       *  `chat-send.js` 가 "이어서 말 걸 수 있게" 라고 적어 둔 그 성질), 작업 중이라고 전송을
       *  정지로 덮어 버리면 **그 기능이 버튼에서 사라진다.** 칠 말이 있으면 그건 전송이다.
       */
      const composerAction = (v) => (v.mineActive === true && v.hasDraft !== true ? "stop" : "send");

      /**
       * 판정을 버튼에 바른다 — 라벨·모드는 **여기 한 곳**에서만 정한다(누르는 쪽은
       * `dataset.mode` 를 읽을 뿐이라 «보이는 것과 하는 것»이 갈릴 수 없다).
       * ★입력창 사정(`hasDraft`)은 컴포저만 안다 — 사본을 만들지 않고 그쪽 getter 를 부른다.
       */
      const paintComposerButton = () => {
        const btn = document.getElementById("chat-send");
        if (!btn) return;
        const hasDraft = typeof window.composerHasDraft === "function" ? window.composerHasDraft() === true : false;
        const mode = composerAction({ mineActive: activeTurns.has(activeThreadKey), hasDraft });
        window.nextQueue?.paintAdd();
        if (mode === "send") delete btn.dataset.stopping; // 턴이 끝났거나 칠 말이 생겼다 — 요청 상태 해제.
        btn.dataset.mode = mode;
        // ★정지 모드에선 **제출 버튼이 아니다** (2026-10-05 적대 검토). 제출 버튼이면 폼의 기본 버튼이라,
        //  같은 폼의 모델 선택·채널 체크박스에서 엔터를 쳐도 브라우저 암묵 제출이 이 버튼을 «눌러» `/stop` 이 나갔다
        //  (submitter 로도 못 가른다 — 암묵 제출도 기본 버튼이 submitter 다). 정지는 버튼을 실제로 누를 때만이다.
        btn.type = mode === "stop" ? "button" : "submit";
        btn.classList.toggle("stop", mode === "stop");
        // ★**정지는 언제나 아이콘 하나다** (2026-09-05 정태님: *"정지 버튼 사이즈도 기본으로
        //  작게 가자"*). 처음엔 «좁은 화면에서만 낱말을 접자» 였는데, 그러면 폭마다 다른
        //  모양을 유지해야 하고 분기가 하나 더 산다. 기본을 작게 두면 **분기가 사라진다.**
        //  ★뜻은 안 잃는다: `title`·`aria-label` 이 남고(스크린리더는 «진행 중인 턴 중단»
        //   을 읽는다), 위 배너가 «작업 중» 을 말하고, 색·모양이 전송과 확연히 다르다.
        //  ★«중지 요청…» 상태는 글자가 아니라 **흐림**으로 말한다 — 라벨이 바뀌면 폭이
        //   바뀌고, 그 순간 옆 칸이 다시 밀린다(오늘 고친 그 병이다).
        btn.textContent = "";
        if (mode === "stop") {
          const stopping = btn.dataset.stopping === "1";
          const icon = document.createElement("span");
          icon.className = "cb-icon";
          icon.textContent = "⏹️";
          btn.appendChild(icon);
          const label = stopping ? i18n("common.stopping") : i18n("chat.stop.title");
          btn.title = label;
          btn.setAttribute("aria-label", label);
        } else {
          btn.textContent = i18n("chat.send");
          btn.title = "";
          btn.removeAttribute("aria-label");
        }
      };
      window.refreshComposerButton = paintComposerButton;

      const refreshWorking = () => {
        if (onTurnsChanged) onTurnsChanged(); // 세션 탭 진행 뱃지 갱신(모든 세션 추적, active 대표).
        // 진행 상태가 바뀌면 컴포저 버튼도 같이 바뀐다 — 배너와 버튼이 **같은 사실**을 읽는다.
        paintComposerButton();
        const s = document.getElementById("chat-status"); if (!s) return;
        if (!currentBannerView().show) {
          if (chatWorkingTimer) { clearInterval(chatWorkingTimer); chatWorkingTimer = null; }
          s.classList.remove("working"); s.classList.remove("idle"); s.textContent = ""; return;
        }
        if (!s.classList.contains("working")) {
          s.classList.add("working");
          s.innerHTML = '<span class="chat-spinner">✳️</span> <span class="chat-work-label"></span> <span class="chat-elapsed"></span>';
        }
        paintWorking(s);
        if (!chatWorkingTimer) chatWorkingTimer = setInterval(() => {
          // stale 스윕 — 유령 진행표시(놓친 turn_done)가 영영 안 꺼지는 것 방지. 비면 해제.
          const now = Date.now(); let swept = false;
          // ★`start` 가 null(복원분)이면 `now - null === now` 라 **즉시 스윕**된다 — 복원 시각을
          //  대신 쓴다. 표시(경과시간)와 수명(스윕)은 다른 질문이고, 모르는 건 표시만 안 한다.
          for (const [k, start] of activeTurns) {
            const since = start === null ? (restoredAt.get(k) || now) : start;
            if (now - since > STALE_TURN_MS) { activeTurns.delete(k); restoredAt.delete(k); swept = true; }
          }
          if (swept) { refreshWorking(); return; }
          const el = document.getElementById("chat-status"); if (el) paintWorking(el);
        }, 1000);
      };
      // ★새로고침 복원분은 **시작시각을 모른다** (2026-08-09 적대 검토 E). 서버(`/health`)는
      //  진행 중 스레드 키만 주고 시작시각은 안 준다. 그런데 복원하며 `Date.now()` 를 넣으면
      //  10분째 도는 턴이 "0초" 부터 다시 세어 **모르는 값을 지어낸다** — 바로 위 주석이
      //  2026-08-06 에 그 이유로 고친 그 자리다. 그래서 복원분은 시각을 `null` 로 표시하고
      //  경과시간을 **안 쓴다**("작업 중" 만). stale 스윕은 별도 필드로 계속 돈다.
      const restoredAt = new Map(); // threadKey -> 복원 시각(스윕 전용, 표시 금지)
      // ★"무엇 때문에 도는가" (2026-08-13) — 사용자: "뭘 하고 있는지 알기가 어렵다".
      //  사용자가 직접 친 턴은 자기가 뭘 시켰는지 안다. 모르는 건 **자기가 안 시킨 턴**
      //  (매니저·에이전트 완료 후 메인이 정리하는 구간)이라, 그때만 이유를 같이 적는다.
      const turnReason = new Map(); // threadKey -> 사유(있을 때만)
      const markTurnActive = (tk, opts) => {
        const k = tk || activeThreadKey;
        const wasActive = activeTurns.has(k);
        if (!wasActive) {
          const unknownStart = opts && opts.startUnknown === true;
          activeTurns.set(k, unknownStart ? null : Date.now());
          if (unknownStart) restoredAt.set(k, Date.now());
          turnPhase.delete(k); // 옛 턴의 단계가 새 턴에 눌러붙지 않게(사유와 같은 규칙).
        }
        // ★사유는 **턴이 시작될 때**만 정한다 (2026-08-25 사용자 신고: "메인비서가 나랑
        //  대화중이었는데 매니저에이전트 결과 정리중이 뜨는건 좀 그러네").
        //  종전엔 이미 도는 턴에도 나중 사유를 덮어썼다 — 사용자가 말을 걸어 시작된 턴이
        //  진행 중에 매니저 완료 재주입을 받으면, 그 순간 **자기가 친 턴의 이름이 바뀌었다.**
        //  이 줄은 입력창 바로 위라 누구나 "내 요청" 상태로 읽는다. 그래서 원인이 둘 이상
        //  섞이면 **자세히 말하지 않고 뭉뚱그린다**(사용자: "애매하면 그냥 정리중이 어때?").
        //  지우지는 않는다 — 뭔가 정리하는 중인 건 사실이고, 그건 알려주는 게 낫다.
        //  (사유는 "왜 도는지" 를 말하려고 2026-08-13 에 붙인 것이고, 그 전제는 턴의 원인이
        //   하나라는 것이었다. 원인이 둘이면 그 전제가 깨진다.)
        if (opts && typeof opts.reason === "string" && opts.reason) {
          turnReason.set(k, wasActive ? i18n("axis.cleaning") : opts.reason);
        } else if (!(opts && opts.keepReason)) turnReason.delete(k);
        refreshWorking();
      };
      const markTurnDone = (tk) => { const k = tk || activeThreadKey; restoredAt.delete(k); turnReason.delete(k); turnPhase.delete(k); if (activeTurns.delete(k)) refreshWorking(); };
      // ★codex-우선 + claude-폴백 처리 — 한 사용자 턴이 여러 어댑터 시도로 나뉘면(codex 429 →
      // claude 폴백) codex 의 turn_error 가 *턴 중간*에 온다. 그때 작업표시를 즉시 끄면 폴백 claude
      // 가 도는 동안 표시가 사라진다(실측 버그). → turn_error 는 즉시 끄지 않고 *유예* 클리어:
      // 후속 진행 이벤트(channel.message.in/out·delta·activity·성공 turn_done)가 취소하고, 유예
      // 만료(후속 없음 = 최종 실패)에만 끈다. 진짜 종결(성공·out)은 즉시 끈다.
      const ERR_CLEAR_GRACE_MS = 15000;
      const turnErrClearTimers = new Map(); // threadKey -> timeout id.
      const cancelErrClear = (tk) => { const k = tk || activeThreadKey; const t = turnErrClearTimers.get(k); if (t) { clearTimeout(t); turnErrClearTimers.delete(k); } };
      const scheduleErrClear = (tk) => {
        const k = tk || activeThreadKey;
        cancelErrClear(k);
        turnErrClearTimers.set(k, setTimeout(() => { turnErrClearTimers.delete(k); markTurnDone(k); }, ERR_CLEAR_GRACE_MS));
      };
      // 하위호환 — sendChatMessage 의 로컬 즉시 피드백/에러 해제(내 대화 턴).
      // ★★**방을 받는다** (2026-09-20, 적대 검토 F4). 종전엔 안에서 `activeThreadKey` 를
      //  읽어서, `await` 뒤에 부르면 **보내는 사이 옮겨간 탭**의 턴 배지를 껐다 —
      //  B 의 돌고 있는 턴이 꺼지고 정지 버튼이 전송으로 되돌아간다. `markTurnDone` 은
      //  **이미 인자를 받고 있었다**(자리마다 한 단어였다).
      const setChatWorking = (on, tk) => {
        const k = tk || activeThreadKey;
        if (on) markTurnActive(k);
        else markTurnDone(k);
      };
      // 큐 대기 표시 — 이미 이 스레드 턴이 진행 중일 때(busy) 보낸 메시지는 직렬 큐(enqueueThreadTurn)
      // 뒤에 붙어 현재 턴이 끝나야 처리된다. 처리 시작(channel.message.in echo) 전까진 화면에 안
      // 떠서 "등록됐나?" 헷갈린다 → 낙관적 "대기 중" 버블로 즉시 피드백, echo 도착 시 승격(배지 제거).
      const pendingQueued = []; // [{ text, el, cid }] — echo 도착 시 승격할 낙관적 사용자 버블(대기 중 또는 첨부).
      // opts.attachments 있으면 버블 안에 미리보기, opts.queued 면 '대기 중' 배지 + ✕ 취소 버튼
      // (ADR 2026-07-15). 어느 경우든 pendingQueued 에 등록 → channel.message.in echo 가
      // correlationId(있으면) 또는 텍스트 매칭으로 이 버블을 승격(중복 렌더 방지, 배지·버튼 제거).
      // 큐-취소(대기 중 버블) — ✕ 클릭 시 POST /api/cancel-queued. "cancelled" 면 버블을 취소선+
      // "취소됨"(G2)·pendingQueued 에서 제거(echo 승격 대상 아님). "already-started"/"not-found"
      // (echo 이후 등)면 안내만(G3, 자동 /stop 전환 X). 실패해도 버블은 유지(비파괴).
      // 대기 중 버블을 «취소됨» 으로 접고 승격 대상에서 뺀다 — 큐 취소와 «닫힌 선택지 답 거절»(2026-10-26)이 같은 모양을 쓴다.
      const foldQueuedEntry = (entry) => {
        const el = entry.el;
        el.classList.remove("queued");
        el.classList.add("cancelled-turn");
        const b = el.querySelector(".queued-badge");
        if (b) { b.textContent = i18n("axis.cancelled"); b.classList.add("cancelled-badge"); }
        const x = el.querySelector(".queued-cancel");
        if (x) x.remove();
        for (const s of [".upload-badge", ".upload-cancel"]) { const u = el.querySelector(s); if (u) u.remove(); } // 업로드 단계에서 접힌 버블(2026-12-12).
        const idx = pendingQueued.indexOf(entry);
        if (idx !== -1) pendingQueued.splice(idx, 1); // echo 승격 대상에서 제외.
      };
      // 서버가 큐에 넣기 전에 거절한 글(닫힌 선택지의 답)의 낙관 버블 — 상관 id 로 찾아 접는다. 없으면(유휴 전송) 아무것도 안 한다.
      const foldRejectedQueuedBubble = (cid) => {
        if (!cid) return;
        const entry = pendingQueued.find((p) => p.cid === cid);
        if (entry) foldQueuedEntry(entry);
      };
      const cancelQueuedBubble = async (entry, btn) => {
        if (!entry || !entry.cid) return;
        const target = entry.queueKey || activeThreadKey;
        btn.disabled = true;
        try {
          const r = await fetch("/api/cancel-queued", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            // 답 큐가 표시 탭과 다른 선택지 답(2026-10-28 B4)은 그 큐를 지목한다 — 표시 탭 키로는 서버가 그 항목을 못 찾는다.
            body: JSON.stringify({ threadKey: target, correlationId: entry.cid }),
          });
          const data = await r.json().catch(() => ({}));
          const result = r.ok ? data.result : null;
          if (result === "cancelled") {
            window.nextQueue?.confirm(target, entry.cid, "cancelled");
            foldQueuedEntry(entry);
            // ★취소 확정 = 이 전송의 결과가 정해진 자리 — 그 상관 id 의 미리보기 주소를 정리한다(원 POST 응답이 유실돼 전송 결과 처리가
            //  이미 «넘김» 으로 끝났으면 다른 자리가 다시 오지 않는다 — 대용량 첨부 설계 §2-4 ①′). 멱등.
            if (typeof releaseSentObjectUrls === "function") releaseSentObjectUrls(entry.cid);
            // 서버가 «시작 전 취소» 를 확정했다 — 그 답의 질문은 서버에서 다시 열렸다. 카드도 다시 고를 수 있게(2026-10-28 A2).
            if (typeof reopenPromptCard === "function") reopenPromptCard(entry.cid);
          } else {
            // 이미 시작했으면 그 카드는 닫힌 채다 — 되살림을 거둔다(not-found·실패는 판단을 미룬다).
            if (result === "already-started" && typeof forgetPromptCardReopener === "function") forgetPromptCardReopener(entry.cid);
            // 이미 시작됨(echo 도착 후) 또는 미상 — 안내만(G3).
            btn.disabled = false;
            btn.title = i18n("axis.alreadyStarted.short");
            renderLocalChat("info", i18n("axis.alreadyStarted"));
          }
        } catch {
          btn.disabled = false; // 네트워크 실패 = 버블 유지, 재시도 가능.
        }
      };
      const queueOptimisticBubble = (text, opts) => {
        const o = opts || {};
        const cid = o.cid || "";
        // 답글 표시도 이력과 같은 칸(`data.replyTo`)으로 — echo 가 이 버블을 **제자리에서** 승격하므로 표시가 깜빡이지 않는다.
        const div = buildHistoryDiv({ ts: Date.now(), role: "user", text, ...(o.replyTo ? { data: { replyTo: o.replyTo } } : {}) });
        // 브라우저 시계 ts — 순서 판정(vtNewestTs)에서 빠진다. echo 승격이 서버 ts 로 바꾸며 뗀다(sse.js).
        div.dataset.clock = "local";
        if (o.attachments && o.attachments.length) {
          const msg = div.querySelector(".chat-message");
          (msg || div).appendChild(buildAttachmentsPreview(o.attachments));
        }
        // queueKey — 답이 줄 서는 스레드가 표시 탭과 다를 때만(선택지 카드의 `answerThreadKey`, 2026-10-28 B4). ✕·승격이 그 큐를 본다.
        // hasAtt — 첨부가 있는 버블은 echo 가 **상관 id 로만** 승격한다(글 폴백 금지 — 첨부만 있는 두 전송은 글이 둘 다 비어 남의 카드를 승격한다, 2026-12-12).
        // local — 아직 `/messages` 를 보내지 않은 버블(업로드 중·앞 메시지 대기 중). 다른 메시지의 echo 가 글 폴백으로 승격하지 못한다(sse.js) — `endBubbleUpload` 가 뗀다.
        const entry = { text, el: div, cid, ...(o.queueKey ? { queueKey: o.queueKey } : {}), ...(o.attachments && o.attachments.length ? { hasAtt: true } : {}), ...(typeof o.onUploadCancel === "function" ? { local: true } : {}) };
        // 업로드 중·앞 메시지를 기다리는 중에는 아직 서버 큐에 없다 — 큐 취소 대신 아래 로컬 ✕ 가 같은 자리에 선다(두 단계 취소).
        if (o.queued) addQueuedMarks(entry, typeof o.onUploadCancel === "function");
        // ★서버에 보내기 전 단계(2026-12-12 대용량 첨부 §2-4 · 2026-12-13 순서) — **로컬 ✕**(서버 큐는 아직 모른다 — 유휴 방에서도 동작).
        //  첨부가 있으면 «올리는 중 k/N · p%» 도 단다. `/messages` 를 보내기 직전 `endBubbleUpload` 가 둘을 떼고 큐 취소 ✕ 를 드러낸다.
        if (typeof o.onUploadCancel === "function") {
          const hasFiles = !!(o.attachments && o.attachments.length);
          if (hasFiles) {
            const ub = document.createElement("span");
            ub.className = "upload-badge"; ub.textContent = i18n("chat.upload.progress", { k: 0, n: o.attachments.length, p: 0 });
            (div.firstChild || div).appendChild(ub);
          }
          const ux = document.createElement("button");
          ux.type = "button"; ux.className = "upload-cancel"; ux.textContent = "✕";
          ux.title = i18n(hasFiles ? "chat.upload.cancel" : "axis.cancelWait");
          ux.addEventListener("click", (ev) => { ev.stopPropagation(); ux.disabled = true; o.onUploadCancel(); });
          (div.firstChild || div).appendChild(ux);
        }
        // 낙관 버블은 표시일 뿐 턴 경계가 아니다(취소·전송 실패·늦은 out).
        // 서버 echo에서 해당 큐의 진행 경계만 닫는다.
        vtAppend(div);
        pendingQueued.push(entry);
        localChatCount += 1;
        refreshChatEmpty();
        scrollChatToNewest();
        return entry;
      };
      // «대기 중» 배지 + 큐 취소 ✕(상관 id 가 있을 때) — 처음 그릴 때와, 기다리는 사이 방이 바빠져 보내는 순간 대기가 된 버블(④)이 같이 쓴다.
      //  `hideCancel` = 아직 서버 큐에 없다(로컬 ✕ 가 대신 선다). 이미 붙어 있으면 아무것도 안 한다.
      const addQueuedMarks = (entry, hideCancel) => {
        const div = entry.el;
        if (div.querySelector(".queued-badge")) return;
        div.classList.add("queued");
        const badge = document.createElement("span");
        badge.className = "queued-badge"; badge.textContent = i18n("axis.waiting");
        (div.firstChild || div).appendChild(badge); // head(ts+라벨) 에 배지 부착.
        if (entry.cid) {
          // ✕ 취소 버튼 — 대기 중(미시작) 버블에만. echo 승격 시 제거(D3).
          const x = document.createElement("button");
          x.type = "button"; x.className = "queued-cancel"; x.textContent = "✕";
          x.title = i18n("axis.cancelWait");
          x.addEventListener("click", (ev) => { ev.stopPropagation(); void cancelQueuedBubble(entry, x); });
          if (hideCancel) x.hidden = true;
          (div.firstChild || div).appendChild(x);
        }
      };
      // 업로드 진행 표시 갱신 — 탭을 옮겨 DOM 이 떨어져 있어도 무해하다(그 노드만 바뀐다).
      const setBubbleUpload = (entry, k, n, p) => {
        const b = entry && entry.el ? entry.el.querySelector(".upload-badge") : null;
        if (b) b.textContent = i18n("chat.upload.progress", { k, n, p });
      };
      // 업로드를 마치고 앞 메시지를 기다린다 — 진행 표시를 «대기 중» 으로(로컬 ✕ 는 그대로).
      const setBubbleWaiting = (entry) => {
        const b = entry && entry.el ? entry.el.querySelector(".upload-badge") : null;
        if (b) b.textContent = i18n("axis.waiting");
      };
      // 보내기 전 단계가 끝났다(곧 `/messages`) — 진행 표시·로컬 ✕ 를 뗀다. 답 큐가 지금 바쁘면(`queueBusy`) 대기 표시와 큐 취소 ✕ 를 드러내고,
      //  비어 있으면 뗀다 — 누른 순간이 아니라 **보내는 순간**의 큐 상태다(④ — 기다리는 사이 다른 턴이 시작됐거나 끝났을 수 있다).
      //  이미 승격·접힌 버블(대기 목록에 없음)은 건드리지 않는다.
      const endBubbleUpload = (entry, queueBusy) => {
        if (!entry || !entry.el) return;
        delete entry.local;
        const b = entry.el.querySelector(".upload-badge"); if (b) b.remove();
        const ux = entry.el.querySelector(".upload-cancel"); if (ux) ux.remove();
        if (!pendingQueued.includes(entry)) return;
        if (queueBusy) {
          addQueuedMarks(entry, false);
          const x = entry.el.querySelector(".queued-cancel"); if (x) x.hidden = false;
        } else {
          entry.el.classList.remove("queued");
          for (const s of [".queued-badge", ".queued-cancel"]) { const n = entry.el.querySelector(s); if (n) n.remove(); }
        }
      };

