      // ── Step2/3 (2026-06-30) — 백그라운드 작업 드로어 + 잡 카드 + 스텝 타임라인 ──
      // worker.* lifecycle(Step1)로 잡 카드 생성·상태(payload.status: running/done/failed/
      // cancelled). 매니저 llm.activity(threadKey=worker:<jobId>)는 그 잡 카드 안 접이식
      // 스텝으로(Step3) — 채팅으로 새지 않게 dispatch 에서 가로채 여기로 보낸다.
      // 토글 드로어(PC 우측 고정·모바일 슬라이드인+백드롭). 배지 = 실행 중 잡 수.
      const bgPanel = document.getElementById("bg-panel");
      const bgList = document.getElementById("bg-list");
      const bgScroll = document.getElementById("bg-scroll");
      const bgEmpty = document.getElementById("bg-empty");
      const bgBadge = document.getElementById("bg-badge");
      // 컴포저(입력창 위) 인디케이터 — 현재 세션에 백그라운드 작업이 돌면 노출(runningScoped>0).
      // 클릭하면 드로어를 연다. refreshBgBadge 가 잡 상태·탭 전환마다 갱신.
      const chatBgActiveEl = document.getElementById("chat-bg-active");
      if (chatBgActiveEl) chatBgActiveEl.addEventListener("click", () => { if (typeof openBg === "function") openBg(); });

      // ── 표면 B — 셸 컴포저 스트립(ADR 2026-07-17 §5-B, Phase 3b) ─────────────────────────
      // chat-bg-active(매니저)와 물리적으로 분리된 별도 레인(사용자 확정 — 셸=다른 종). 세션
      // 스코프(runningScoped 패턴 동형) — shell.started.threadKey 가 활성 세션과 같은 running
      // 셸만 카운트. 누르면 셸 사이드바 뷰로 점프(택1 중 간단한 쪽 — 별도 팝오버 신설 안 함).
      const chatShellActiveEl = document.getElementById("chat-shell-active");
      // 셸 세션 스코프 판정. ★worker/서브가 띄운 셸의 threadKey 는 세션 좌표가 아니라 **잡 좌표**
      //  ("worker:<jobId>"/"agent:<jobId>")라 activeThreadKey 와 **절대** 안 맞는다(아래
      //  realSessionThreadKey 주석과 동일 근거). 종전 `tk === activeThreadKey` 단순 비교는 그런 셸을
      //  영구히 숨겨, 매니저가 띄운 dev 서버가 30분째 돌아도 "🖥️ 셸 N개 실행 중"이 안 뜨는 버그를 냈다
      //  (2026-07-26 실측). 잡 좌표면 원 세션으로 환원해 판정한다.
      // 셸 threadKey → **원 세션** threadKey 환원. 잡 좌표(worker:/agent:<jobId>)면 그 잡 카드가
      // 아는 원 세션으로, 이미 세션 좌표면 그대로. 모르면 ""(=소속 미상).
      const shellOwnerSession = (tk) => {
        if (!tk) return "";
        const m = /^(?:worker|agent):(.+)$/.exec(tk);
        if (!m) return tk;
        if (typeof jobCards === "undefined") return "";
        const card = jobCards.get(m[1]);
        if (!card) return "";
        // ★card.threadKey 를 세션 키로 단정하지 않는다 (2026-07-28). 잡 카드의 threadKey 는
        //  자기를 띄운 부모 *잡 좌표*일 수 있어(서브가 띄운 서브) 한 단계로는 안 끝난다.
        //  서버 환원값(ownerTk) 우선, 없으면 부모 체인을 끝까지 따라간다.
        return card.ownerTk || jobOwnerSession(card.threadKey);
      };
      // ★잡 카드(isBgInScope)와 **같은 기준** (2026-07-28, 사용자 확정 "다 맞춰야지").
      //  근거 우선순위: ①서버가 환원해 실어 준 ownerThreadKey(shell.* payload / GET /api/shells)
      //  ②없으면 프런트 환원. **미상은 숨긴다(fail-closed)** — 종전엔 노출이었는데, 사용자가
      //  명시한 세션 필터를 어기는 쪽이 안 보이는 쪽보다 나쁜 실패다(남의 세션 배지 오탐).
      const isShellInScope = (tk, ownerHint) => {
        if (!tk) return false; // 소속 근거 자체가 없음 — 활성 세션 것이라 단정하지 않는다.
        if (tk === activeThreadKey) return true;
        const owner =
          typeof ownerHint === "string" && ownerHint !== ""
            ? ownerHint
            : shellOwnerSession(tk);
        return owner !== "" && owner === activeThreadKey;
      };
      // 세션별 진행 중 백그라운드(잡·셸) 보유 집합 — 세션 탭 진행 배지가 읽는다(tabs.js).
      // ★"자기 세션 것만" 원칙: 소속이 확정된 것만 넣는다(미상은 넣지 않음 — 남의 탭에 점이
      // 찍히는 오탐이 누락보다 나쁘다. 미상 카드는 아래 threadKey 지연 채움으로 대부분 확정된다).
      const bgWorkSessions = new Set();
      let lastBgWorkSig = "";
      const syncSessionBgBadges = () => {
        const next = new Set();
        for (const e of jobCards.values()) {
          // 좌표(worker:/agent:)는 원 세션으로 환원해 담는다 — 서브에이전트가 도는 세션 탭에도
          // 점이 찍혀야 하고, 남의 탭엔 안 찍혀야 한다. 환원 불가(미상)는 담지 않는다(오탐 0 정책).
          if (e.status !== "running") continue;
          const owner = e.ownerTk || jobOwnerSession(e.threadKey); // 서버 환원값 우선.
          if (owner) next.add(owner);
        }
        if (typeof shellRegistry !== "undefined") {
          for (const s of shellRegistry.values()) {
            if (s.status !== "running") continue;
            const owner = s.ownerTk || shellOwnerSession(s.threadKey); // 서버 환원값 우선.
            if (owner) next.add(owner);
          }
        }
        const sig = [...next].sort().join("|");
        if (sig === lastBgWorkSig) return; // 변화 없으면 리렌더 0(1초 폴에 매번 갱신 방지).
        lastBgWorkSig = sig;
        bgWorkSessions.clear();
        for (const k of next) bgWorkSessions.add(k);
        if (typeof renderTabBar === "function") renderTabBar();
      };
      if (chatShellActiveEl) chatShellActiveEl.addEventListener("click", () => {
        if (typeof showShells === "function") showShells();
      });
      const refreshShellStrip = () => {
        if (!chatShellActiveEl) return;
        let running = 0;
        if (typeof shellRegistry !== "undefined") {
          for (const e of shellRegistry.values()) {
            if (e.status === "running" && isShellInScope(e.threadKey, e.ownerTk)) running += 1;
          }
        }
        if (running > 0) {
          chatShellActiveEl.textContent = i18n("bg.shells.activeCount", { n: running });
          chatShellActiveEl.hidden = false;
        } else {
          chatShellActiveEl.hidden = true;
        }
      };
      // view-shells.js 의 handleShellStarted/handleShellExited 가 상태변화마다 이 함수를 직접
      // 부르지만(cross-file 훅), 세션 탭 전환(activeThreadKey 변경)은 tabs.js 를 건드리지 않고도
      // 최대 1s 이내 반영되도록 가벼운 폴 — background-drawer.js 자기완결(무접촉 파일 원칙 준수).
      setInterval(() => { refreshShellStrip(); syncSessionBgBadges(); }, 1000);
      // "↓ 최신" 점프 — 위로 올려 과거 잡 열람 중일 때만 노출, 클릭하면 맨 아래(최신)로.
      // ★**오래된 것부터 아래로 쌓는다** (2026-09-10 사용자). 채팅과 **같은 방향**이라
      //  두 화면을 오갈 때 읽는 방향이 안 뒤집힌다 — 종전엔 채팅은 아래가 최신인데
      //  이 목록만 위가 최신이라, 같은 드로어 안에서 시간축이 반대로 흘렀다.
      const bgJump = document.getElementById("bg-jump");
      const BG_JUMP_THRESHOLD = 40;
      // 최신은 공통 칸의 바닥이 아니라 현재 보이는 마지막 잡의 끝이다(아래 셸을 따라가지 않는다).
      const bgFollowTarget = () => {
        const cards = bgList.querySelectorAll(".bg-job");
        for (let i = cards.length - 1; i >= 0; i--) {
          const r = cards[i].getBoundingClientRect();
          if (r.height <= 0) continue;
          const end = r.bottom - bgScroll.getBoundingClientRect().top + bgScroll.scrollTop;
          return Math.max(0, Math.min(end - bgScroll.clientHeight, bgScroll.scrollHeight - bgScroll.clientHeight));
        }
        return null;
      };
      const bgNearBottom = () => {
        const target = bgFollowTarget();
        return target !== null && Math.abs(bgScroll.scrollTop - target) < BG_JUMP_THRESHOLD;
      };
      // 초기 on 래치. 레이아웃이나 늦은 출력에서 상태를 다시 유도하지 않는다.
      let bgStick = true;
      let bgRevealHold = false;
      let bgScrollInput = null;
      let bgInputIdle = null;
      let bgScrollbarDrag = false;
      const bgGeometryChanged = () => {
        bgScrollInput = null;
        if (bgInputIdle !== null) clearTimeout(bgInputIdle);
        bgInputIdle = null;
      };
      const bgSetScrollTop = (top) => { bgGeometryChanged(); bgScroll.scrollTop = top; };
      const bgPin = () => {
        if (!bgStick) return;
        const target = bgFollowTarget();
        if (target !== null) bgSetScrollTop(target);
      };
      const updateBgJump = () => { if (bgJump) bgJump.hidden = bgStick; };
      if (bgJump) bgJump.addEventListener("click", () => {
        bgRevealHold = false; bgStick = true; bgPin(); updateBgJump();
      });
      const bgArmScrollInput = () => {
        if (!bgScrollInput) bgScrollInput = { top: bgScroll.scrollTop };
        if (bgInputIdle !== null) clearTimeout(bgInputIdle);
        bgInputIdle = setTimeout(bgGeometryChanged, 180);
      };
      bgScroll.addEventListener("scroll", () => {
        if (!bgScrollInput || bgScrollInput.top === bgScroll.scrollTop) return;
        bgScrollInput.top = bgScroll.scrollTop;
        bgRevealHold = false;
        bgStick = bgNearBottom();
        updateBgJump();
        // 같은 제스처의 관성 스크롤만 받는다. idle 뒤에는 후보를 남기지 않는다.
        bgArmScrollInput();
      }, { passive: true });
      for (const t of ["wheel", "touchmove"]) bgScroll.addEventListener(t, bgArmScrollInput, { passive: true });
      bgScroll.addEventListener("scrollend", bgGeometryChanged, { passive: true });
      bgScroll.addEventListener("touchend", bgGeometryChanged, { passive: true });
      bgScroll.addEventListener("touchcancel", bgGeometryChanged, { passive: true });
      bgScroll.addEventListener("keydown", (e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (e.target.closest("input,textarea,select,[contenteditable]")) return;
        if (e.key === " " && e.target.closest("button,a,[role=button]")) return;
        if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) bgArmScrollInput();
      });
      bgScroll.addEventListener("pointerdown", (e) => {
        const r = bgScroll.getBoundingClientRect();
        // 카드 클릭·선택은 후보가 아니다. 공통 칸의 스크롤바만 후보로 삼는다.
        bgScrollbarDrag = e.target === bgScroll && e.clientX >= r.right - Math.max(14, r.width - bgScroll.clientWidth);
        if (bgScrollbarDrag) bgArmScrollInput();
      }, { passive: true });
      window.addEventListener("pointermove", () => { if (bgScrollbarDrag) bgArmScrollInput(); }, { passive: true });
      window.addEventListener("pointerup", () => { if (bgScrollbarDrag) { bgScrollbarDrag = false; bgGeometryChanged(); } }, { passive: true });
      // 카드별 + viewport 크기 변경. observer 이벤트 자체를 사용자 입력으로 보지 않는다.
      //  카드 폭이 바뀌면(서랍 열림·창 크기) 접힌 할 일 머리 줄의 제목도 다시 맞춘다(fitTodoNow — 글자만 바꿔 카드 크기는 안 변한다).
      const bgCardRO = typeof ResizeObserver === "undefined" ? null : new ResizeObserver((records) => {
        for (const r of records) { const jid = r.target.dataset ? r.target.dataset.jobId : null; const e = jid ? jobCards.get(jid) : null; if (e) fitTodoNow(e); }
        bgGeometryChanged(); bgPin();
      });
      const bgViewportRO = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { bgGeometryChanged(); bgPin(); });
      if (bgViewportRO) bgViewportRO.observe(bgScroll);
      const bgObserveCard = (el) => { if (bgCardRO) bgCardRO.observe(el); };
      const bgUnobserveCard = (el) => { if (bgCardRO) bgCardRO.unobserve(el); };
      const BG_STATUS = {
        // done = 작업자 실행이 정상 종료했다는 뜻뿐이다 — 맡긴 임무의 충족은 서버가 모른다(필수 검증 보류·실패로 끝난 결과도 done). «완료» 로 단정하지 않는다.
        running: i18n("bg.status.running"), done: i18n("bg.status.done"), failed: i18n("bg.status.failed"), cancelled: i18n("bg.status.cancelled"),
        // 종료된 건 확실한데 결과를 못 받은 경우(연결이 끊긴 사이 종료·데몬 재시작).
        // "완료"로 단정하지 않는다 — 성공 여부를 모르는데 성공처럼 보이면 거짓값이다.
        interrupted: i18n("bg.status.interrupted"),
      };
      /** 되돌릴 수 없는 종료 상태 — 이 상태의 카드는 다시 running 이 되지 않는다. */
      const TERMINAL_JOB_STATUS = new Set(["done", "failed", "cancelled", "interrupted"]);
      const BG_MAX = 50; // 카드 상한(메모리 바운드). 오래된 끝난 잡부터 제거.
      const jobCards = new Map(); // jobId -> { el, labelEl, statusEl, chevEl, stepsEl, errEl, status, stepCount }

      // ── 취소(중지) — POST /api/cancel-worker { jobId } → { ok, cancelled }. 대상: 진행 중인
      // 잡(worker·agent) 모두 — U-I4 개정(2026-07-17): awaited 서브에이전트(kind==="agent")도
      // 이제 취소 가능(백엔드가 cancel-only abort 핸들 등록). kind 무관, status==="running" 만
      // 게이트(⋯ 메뉴 «중지» 노출 조건). 낙관적 UI: 상태 배지를
      // "취소 중…"(기존 잡 상태 렌더 재사용, BG_STATUS 확장). cancelled:false(대상없음/
      // 이미종료) 나 네트워크 실패는 무해하게 되돌린다 — 실제 종료 반영은 worker.cancelled lifecycle
      // SSE(handleWorkerEvent, BG_STATUS.cancelled="⏹ 취소")가 한다.
      const canCancelJob = (entry) => !!entry && entry.status === "running";
      const requestCancelJob = async (jobId) => {
        const entry = jobCards.get(jobId);
        if (!canCancelJob(entry) || entry._cancelRequested) return;
        entry._cancelRequested = true;
        if (entry.statusEl) entry.statusEl.textContent = i18n("bg.status.cancelling");
        const revert = () => {
          entry._cancelRequested = false;
          if (entry.statusEl && entry.status === "running") entry.statusEl.textContent = BG_STATUS.running;
        };
        try {
          const res = await fetch("/api/cancel-worker", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jobId }),
          });
          const data = res.ok ? await res.json().catch(() => null) : null;
          // cancelled:true → worker.cancelled lifecycle 이 곧 status 갱신(handleWorkerEvent). 그 외
          // (대상없음/이미종료/네트워크 실패)는 무해 폴백 — 낙관 표시를 되돌려 사용자가 재시도 가능.
          if (!data || data.cancelled !== true) revert();
        } catch (err) {
          revert();
          console.warn("cancel-worker 요청 실패:", err && err.message ? err.message : err);
        }
      };
      registerBuiltinHandler("job.cancel", (ctx) => requestCancelJob(ctx.targetId));

      // ── 컨텍스트메뉴(잡, context-menu 계약 §2.2) — 상세 보기/접기 · 복사 · (해당 시) 중지.
      /**
       * 펼칠 때 **원문**을 받아 온다 — SSE 로 온 `task` 는 서버에서 잘려 있다.
       *
       * ★접힘 카드는 싼 값(이벤트)을 쓰고, 펼치는 순간에만 전문을 받는다. 이벤트 버스·
       *  SSE 리플레이 버퍼의 바운드를 안 깨면서 «펼치면 다 보인다» 를 성립시킨다.
       * ★`GET /api/worker-jobs` 는 **메모리에 사는 잡**만 전문을 준다(DB 엔 `task` 컬럼이
       *  없다). 끝나서 내려간 잡은 원문이 어디에도 없으므로 **그 사실을 말한다** — 잘린
       *  채로 조용히 두면 사용자는 그게 원문인 줄 안다.
       * ★지시문 복원은 한 번만 시도한다(성공이든 부재든).
       * ★끝난 카드는 **펼칠 때마다** 단건을 한 번 부른다(2026-10-31) — 같은 응답의 원결과·보고 전달 상태를 적용한다. 회수로 전달 상태가
       *  바뀌어도 새 이벤트 없이 다음 펼침에 최신이 보인다(단건은 PK 조회라 싸다 · 새 알림 이벤트를 만들지 않는다).
       */
      const hydrateFullTask = (jobId, entry) => {
        if (!entry) return;
        // 끝난 카드만(상태가 정해진 카드 — 진행 중 카드는 종전대로 잘린 지시문일 때만 묻는다).
        const terminal = typeof entry.status === "string" && entry.status !== "running";
        const wantTask = !!entry.taskTruncated && !entry.taskHydrateTried;
        if (!terminal && !wantTask) return;
        if (wantTask) entry.taskHydrateTried = true;
        // ★**단건**으로 묻는다 — 목록(`/api/worker-jobs`)은 `runningOnly` 라 끝난 잡을 안 준다.
        //  카드는 끝난 뒤에도 남고 사람이 읽는 시점은 대개 «끝난 뒤» 라, 목록으로 물으면
        //  거의 항상 «사라졌습니다» 가 뜬다(v0.48.0 검토 P-4).
        fetch("/api/worker-jobs?jobId=" + encodeURIComponent(jobId))
          .then((r) => {
            // ★`r.ok` 를 본다 — 프록시는 브리지 미도달 시 **502 + 정상 JSON** 을 준다.
            //  안 보면 «데몬 재시작 중» 이 «원문이 사라졌다» 로 둔갑하고, 그 카드는 세션
            //  내내 거짓 문구를 달고 산다(재시도 플래그가 이미 서 있어서).
            if (!r.ok) throw new Error("http " + r.status);
            return r.json();
          })
          .then((d) => {
            if (terminal) applyJobReport(entry, d);
            if (!wantTask) return;
            const full = d && typeof d.task === "string" ? d.task : "";
            if (full.length > (entry.task || "").length) {
              entry.task = full;
              entry.taskEl.textContent = i18n("bg.task.full", { v: full });
              entry.taskTruncated = false;
              return;
            }
            // ★이미 전문을 들고 있으면(스냅샷이 먼저 승격) **아무 말도 덧붙이지 않는다** —
            //  완전한 글에 «사라졌습니다» 를 붙이던 것이 검토 P-2 였다.
            if (!entry.taskTruncated) return;
            // 서버가 더는 안 들고 있다 — 잘린 것이 남은 전부다. 그 사실을 붙인다.
            entry.taskEl.textContent =
              i18n("bg.task.full", { v: entry.task || "" }) + i18n("bg.task.truncated");
          })
          .catch(() => { if (wantTask) entry.taskHydrateTried = false; /* 다음 펼침에 재시도 */ });
      };

      /**
       * 끝난 카드의 **보고** — 서버 단건의 원결과(실패면 «마무리 전에 완성된 본 보고»)와 «보고 전달» 상태(2026-10-31 완료 보고 복구 §4-3).
       * ★전달 문구는 서버 판정(`notice.recover` — 회수 선점과 같은 함수)으로만 고른다 — 소유 세션을 화면에서 다시 추론하지 않는다.
       */
      const reportDeliveryLine = (n) => {
        if (!n || typeof n !== "object") return "";
        const tries = typeof n.attempts === "number" ? n.attempts : 0;
        const max = typeof n.max === "number" ? n.max : 3;
        if (n.state === null || n.state === undefined) return i18n("bg.report.none");
        if (n.state === "delivered") return tries === 0 ? i18n("bg.report.delivered") : i18n("bg.report.redelivered", { n: tries });
        if (n.state === "sending" || n.state === "recovering") return i18n("bg.report.sending");
        if (n.recover === "exhausted") return i18n("bg.report.gaveUp", { n: tries, max });
        if (n.recover === "owner_archived") return i18n("bg.report.archived");
        if (n.recover === "not_human_owner") return i18n("bg.report.notHuman");
        if (n.recover === "auto") return i18n("bg.report.auto", { n: tries, max });
        return i18n("bg.report.undelivered");
      };
      const applyJobReport = (entry, d) => {
        if (!d || typeof d !== "object") return;
        // ★이벤트로 받은 값은 잘린 요약이다(결과 1,200자 · 오류 300자 — `publishWorkerLifecycle`). 펼침의 단건은 원문(재시작 뒤면 저장본)이라 **덮는다**.
        if (typeof d.result === "string" && d.result !== "" && (d.status === "failed" || d.status === "done")) {
          entry.result = d.result;
          entry.resultCapped = d.resultCapped || null; // 같은 카드를 읽는 에이전트 상세·복사도 표기한다(`storedCapNote`).
          entry.resultEl.textContent =
            i18n(d.status === "failed" ? "bg.result.wrapupFailed" : "bg.result.full", { v: d.result }) + storedCapNote(entry.resultCapped);
          entry.resultEl.style.display = ""; entry.hasResult = true; updateChev(entry);
        }
        if (typeof d.error === "string" && d.error !== "" && d.status === "failed" && entry.errEl) {
          entry.errorText = d.error;
          entry.errorCapped = d.errorCapped || null;
          entry.errEl.textContent = d.error + storedCapNote(entry.errorCapped);
          entry.errEl.style.display = "";
        }
        if (!entry.reportEl) {
          const detail = entry.el && entry.el.querySelector(".bg-job-detail");
          if (!detail) return;
          entry.reportEl = document.createElement("div");
          entry.reportEl.className = "bg-job-report";
          detail.appendChild(entry.reportEl);
        }
        const line = d.notice !== undefined ? reportDeliveryLine(d.notice) : "";
        entry.reportEl.textContent = line;
        entry.reportEl.style.display = line === "" ? "none" : "";
      };

      /**
       * 카드를 펼치거나 접는다 — **펼치는 길은 여기 하나다.**
       *
       * ★종전엔 `classList.toggle("open")` 이 **세 곳**에 흩어져 있었고(헤더 클릭 · 컨텍스트메뉴
       *  «상세 보기» · `focusBgJob` 자동 펼침), 원문 채우기는 그중 **하나에만** 걸려 있었다.
       *  그래서 사용자가 평소 하는 동작(카드 클릭)으로는 잘린 값이 그대로 보였다 — 고쳤다고
       *  적어놓고 주 경로에선 안 도는 상태였다(v0.48.0 적대 검토가 잡았다).
       * ★고침은 «세 곳에 호출을 더한다» 가 아니라 **이음매를 없애는 것**이다 — 더하는 쪽이면
       *  네 번째 경로가 생길 때 또 빠진다([[feedback_simple_composable_no_duplication]]).
       */
      const setJobOpen = (jobId, entry, want) => {
        bgGeometryChanged();
        if (!entry || !entry.el || !entry.el.classList.contains("has-detail")) return false;
        const nowOpen =
          want === undefined ? entry.el.classList.toggle("open") : (entry.el.classList.toggle("open", want), want);
        updateChev(entry);
        if (nowOpen) {
          hydrateFullTask(jobId, entry);
          hydrateJobSteps(jobId, entry);
          if (entry.stepsEl) {
            requestAnimationFrame(() => { entry.stepsEl.scrollTop = entry.stepsEl.scrollHeight; });
          }
        }
        return nowOpen;
      };

      registerBuiltinHandler("job.toggleDetail", (ctx) => {
        // 판정(has-detail)·스크롤 팔로우·원문 채우기는 전부 `setJobOpen` 이 한다 — 여기서
        // 다시 하면 그게 두 번째 자리가 되고, 두 자리는 갈린다.
        setJobOpen(ctx.targetId, jobCards.get(ctx.targetId));
      });
      registerBuiltinHandler("job.copy", async (ctx) => {
        const entry = jobCards.get(ctx.targetId);
        if (!entry || !navigator.clipboard) return;
        const parts = [entry.label || ""];
        if (entry.task) parts.push(i18n("bg.copy.task", { v: entry.task }));
        if (entry.result) parts.push(i18n("bg.copy.result", { v: entry.result + storedCapNote(entry.resultCapped) }));
        if (entry.errorText) parts.push(i18n("bg.copy.error", { v: entry.errorText + storedCapNote(entry.errorCapped) }));
        try { await navigator.clipboard.writeText(parts.join("\n")); } catch {}
      });
      // 세션으로 이동 — 그 작업을 띄운 세션(threadKey)으로 점프(전체활동 activity.jump 동형).
      registerBuiltinHandler("job.jumpSession", (ctx) => {
        const tk = ctx.threadKey;
        if (!tk || typeof switchToThread !== "function") return;
        if (typeof openTabs !== "undefined" && !openTabs.some((t) => t.threadKey === tk)) {
          openTabs.push({ threadKey: tk, name: typeof deriveTabFallbackName === "function" ? deriveTabFallbackName(tk) : tk });
        }
        if (typeof setActiveNav === "function") setActiveNav("chat");
        if (typeof setChatPanel === "function") setChatPanel("chat");
        if (typeof setActiveTab === "function") setActiveTab("chat");
        switchToThread(tk);
      });
      registerBuiltinHandler("job.copyResult", async (ctx) => {
        const entry = jobCards.get(ctx.targetId);
        if (!entry || !navigator.clipboard || !entry.result) return;
        try { await navigator.clipboard.writeText(entry.result + storedCapNote(entry.resultCapped)); } catch {}
      });
      registerBuiltinHandler("job.copyId", async (ctx) => {
        if (!navigator.clipboard) return;
        try { await navigator.clipboard.writeText(ctx.targetId || ""); } catch {}
      });
      registerMenuItems("job", (ctx) => {
        const entry = jobCards.get(ctx.targetId);
        const items = [];
        // 세션으로 이동 — 원 세션 threadKey 가 있을 때만(worker:/agent: 의사키·미지정 제외).
        if (ctx.threadKey) {
          items.push({ id: "jump", label: i18n("common.jumpSession"), icon: "↪️", action: { kind: "builtin", handler: "job.jumpSession" } });
        }
        if (entry && entry.el.classList.contains("has-detail")) {
          items.push({
            id: "detail",
            label: entry.el.classList.contains("open") ? i18n("bg.detail.hide") : i18n("bg.detail.show"),
            icon: "🔎",
            action: { kind: "builtin", handler: "job.toggleDetail" },
          });
        }
        items.push({ id: "copy", label: i18n("common.copy"), icon: "📋", action: { kind: "builtin", handler: "job.copy" } });
        if (entry && entry.result) {
          items.push({ id: "copy-result", label: i18n("bg.copyResult"), icon: "📄", action: { kind: "builtin", handler: "job.copyResult" } });
        }
        items.push({ id: "copy-id", label: i18n("bg.copyId"), icon: "🔖", action: { kind: "builtin", handler: "job.copyId" } });
        if (canCancelJob(entry) && !entry._cancelRequested) {
          items.push({
            id: "cancel",
            label: i18n("bg.stopShort"),
            icon: "⏹️",
            danger: true,
            action: { kind: "builtin", handler: "job.cancel" },
          });
        }
        return items;
      });

      // 백그라운드 드로어 폭 드래그 조절(왼쪽 가장자리) + localStorage 영속. PC 전용(모바일=핸들 숨김).
      // ★손잡이·계산은 위젯 패널과 **함수 하나**(`side-panels.js attachPanelResize`) — 폭 = 시작 폭 + 이동량(위젯 패널이 오른쪽에 붙어도 안 섞인다).
      //  `--bg-panel-w` 를 header/main 의 margin-right 와 공유한다(app.css). 키는 종전 그대로(저장된 폭 유지).
      {
        const handle = document.getElementById("bg-resize");
        if (bgPanel && handle) attachPanelResize({ panel: bgPanel, handle, key: "tc:bgPanelWidth", cssVar: "--bg-panel-w", name: "bg" });
      }

      // 도구 실행시간(#3) — phase:"end" 활동이 같은 seq 의 시작 스텝에 durationMs 뱃지를 붙인다.
      // 잡 카드 스텝(.bg-step, worker:/agent: 좌표)과 메인 스트림 라인(.act-line) 양쪽 커버.
      // 활동 한 줄 렌더 — 채팅 `/workers` 와 **같은 사실**을 같은 모양으로 말한다
      // (진행 중 도구가 있으면 그 도구와 경과, 없으면 마지막 활동 이후). 값이 없으면
      // **안 그린다**(거짓값 금지 — 이 파일의 modelBadge 규칙과 동형).
      const renderDoing = (entry, now) => {
        const el = entry && entry.doingEl;
        if (!el) return;
        const act = entry.activity;
        if (!act) { el.style.display = "none"; return; }
        const t = typeof now === "number" ? now : Date.now();
        const txt =
          Array.isArray(act.inFlight) && act.inFlight.length > 0
            ? " · " + act.inFlight.map((f) => i18n("bg.inFlight", { tool: f.tool, elapsed: fmtElapsed(t - f.since) })).join(", ")
            : typeof act.lastActivityAt === "number"
              ? i18n("bg.lastActivity", { ago: fmtElapsed(t - act.lastActivityAt) })
              : "";
        if (txt === "") { el.style.display = "none"; return; }
        el.style.display = "";
        if (el.textContent !== txt) el.textContent = txt;
      };
      // ★할 일 목록 (2026-10-12 사용자: «LLM 없이 지금 뭘 하는지» → «여러 줄로 다 나오게» → «화살표로 접고 펴게») —
      //  모델이 `update_todos` 로 직접 적은 필드만 읽는다(문장 해석 0). 머리 줄 «▾ 📋 완료/전체» 를 누르면 항목 전부가
      //  한 줄씩 펼쳐진다: ✓ 끝남 · ▶ 진행(activeForm, 없으면 content) · ○ 대기. 기본은 접힘이고, 접혀 있을 땐 머리 줄에
      //  지금 하는 일을 붙인다(접어도 «지금» 은 보인다). 할 일을 안 쓴 작업은 안 그린다. 본문은 모델 글이라 textContent 로만.
      //  ★진행 중이 둘 이상이면 «▶ N개 진행 · A · B · 외 K개» (2026-11-20 사용자 관측: 접으면 둘 중 하나만 보여 병행이 숨었다) —
      //   머리 글은 네 조각: 완료/전체 · 진행 개수 · 제목들 · 생략 개수. 제목은 **실제 폭에 들어가는 만큼만** 앞에서부터 두고
      //   못 둔 수를 «외 K개» 로 남긴다(fitTodoNow). 좁으면 제목 → 완료/전체 순으로 말줄임되고 진행 개수·생략 수는 줄지 않는다.
      //   전체 제목은 툴팁(title)에. 진행 0·1개는 종전 글자 그대로(제목 조각에 원문 하나).
      const todoNowText = (t) => (t.status === "in_progress" ? t.activeForm || t.content : t.content) || "";
      // 여럿일 때 셀 제목 — 공백뿐인 activeForm 은 없는 것으로 보고 content 로, 둘 다 비면 보일 제목이 없으니 null(생략 수로 센다).
      //  앞뒤 공백은 벗긴다 — nowrap 이 못 접는 공백(NBSP 등)이 앞에 길게 있으면 제목 글자가 칸 밖으로 밀려 안 보이는데 «보였다» 고
      //  셌다(GPT R2). 공백 제목을 세면 «보인 제목 + 생략 수 = 진행 수» 가 깨진다(GPT R1 #2). 0·1개·펼친 줄은 todoNowText 원문 그대로.
      const todoCountedTitle = (t) => {
        const a = typeof t.activeForm === "string" && t.activeForm.trim() !== "" ? t.activeForm : t.content;
        return typeof a === "string" && a.trim() !== "" ? a.trim() : null;
      };
      /**
       * 진행이 둘 이상인 접힌 머리 줄의 제목을 실제 폭에 맞춘다 — 전부 넣어 보고 넘치면 뒤에서부터 하나씩 «외 K개» 로 돌린다.
       * 하나만 남아도 넘치면 그 제목을 말줄임으로 두되, 제목 칸이 «· 첫 글자 …» 도 못 담을 만큼(3em 미만, 0 포함) 좁으면 0개·전부 생략 수로 —
       * 안 보이는 제목을 «보였다» 고 세지 않는다. 폭을 모르면(숨김 · 레이아웃 없음) 전부 두고 끝낸다 — 보이게 되면 카드 크기 감시
       * (bgCardRO)가 다시 부른다. 글자만 바꾸고 상자 폭은 머리 줄이 정하므로(flex:1) 다시 맞춰도 카드 크기는 안 변한다(되먹임 없음).
       */
      const fitTodoNow = (entry) => {
        const p = entry && entry.todoParts;
        if (!p || !(entry.todoNowTotal > 1)) return; // 0·1개는 renderTodos 가 종전 글자를 그대로 넣는다.
        const titles = entry.todoNowTitles || [];
        const total = entry.todoNowTotal;
        const put = (k) => {
          p.now.textContent = k > 0 ? " · " + titles.slice(0, k).join(" · ") : "";
          p.more.textContent = k < total ? " · " + i18n("bg.todo.more", { n: total - k }) : "";
        };
        let k = titles.length;
        put(k);
        if (k === 0 || !(entry.todoSumEl.clientWidth > 0)) return;
        while (k > 1 && p.now.scrollWidth > p.now.clientWidth) put(--k);
        if (p.now.scrollWidth > p.now.clientWidth && p.now.clientWidth < 3 * parseFloat(getComputedStyle(p.now).fontSize)) put(0);
      };
      // ★머리 줄은 **한 번 만들고 계속 쓴다** (2026-10-12 아스트라 P3, 헤드리스 재현) — 렌더마다 새로 만들어 갈아 끼우면
      //  포커스된 버튼이 DOM 에서 빠져 포커스가 body 로 날아갔다: Enter 로 펼친 뒤 두 번째 Enter·Space 가 안 먹고, 갱신
      //  (SSE·복원)만 와도 포커스를 잃었다. 그래서 노드는 두고 글자·aria·목록만 바꾼다. 처리기는 «그때의» entry.todoOpen 을 읽는다.
      const todoHead = (entry) => {
        if (entry.todoHeadEl) return entry.todoHeadEl;
        const head = document.createElement("div");
        head.className = "bg-job-todo-head";
        head.setAttribute("role", "button");
        head.tabIndex = 0;
        const chev = makeCardCaret(); // 도구·채팅 카드와 같은 캐럿(util.js) — 펼침/접힘은 CSS 회전이 말한다.
        const sum = document.createElement("span");
        sum.className = "bg-job-todo-sum";
        const part = (cls) => { const s = document.createElement("span"); s.className = cls; sum.appendChild(s); return s; };
        entry.todoParts = { progress: part("bg-job-todo-progress"), count: part("bg-job-todo-count"), now: part("bg-job-todo-now"), more: part("bg-job-todo-more") };
        head.append(chev, sum);
        const toggle = () => { entry.todoOpen = entry.todoOpen !== true; renderTodos(entry); };
        onToggleClick(head, toggle);
        head.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
        });
        entry.todoHeadEl = head;
        entry.todoSumEl = sum;
        return head;
      };
      const renderTodos = (entry) => {
        const el = entry && entry.todoEl;
        if (!el) return;
        const todos = Array.isArray(entry.todos) ? entry.todos : [];
        if (todos.length === 0) { el.style.display = "none"; el.replaceChildren(); entry.todoNowTotal = 0; return; }
        const open = entry.todoOpen === true;
        const done = todos.filter((t) => t.status === "completed").length;
        const head = todoHead(entry);
        head.classList.toggle("expanded", open); // 카드 펼침(.open, setJobOpen 소관)과 다른 이름 — 할 일 머리 줄만의 상태.
        head.setAttribute("aria-expanded", open ? "true" : "false");
        const nowTodos = open ? [] : todos.filter((t) => t.status === "in_progress");
        const many = nowTodos.length > 1;
        const p = entry.todoParts;
        p.progress.textContent = i18n("bg.todo.progress", { done, total: todos.length });
        p.count.textContent = many ? " · " + i18n("bg.todo.nowCount", { n: nowTodos.length }) : "";
        entry.todoNowTotal = nowTodos.length;
        entry.todoNowTitles = many ? nowTodos.map(todoCountedTitle).filter((x) => x !== null) : [];
        if (!many) { p.now.textContent = nowTodos.length === 1 ? " · " + todoNowText(nowTodos[0]) : ""; p.more.textContent = ""; }
        entry.todoSumEl.title = many ? entry.todoNowTitles.join("\n") : ""; // 머리 줄과 같은 제목 — 생략된 제목을 여기서 본다
        // 머리 줄은 그 자리에 두고(포커스 유지) 그 뒤의 항목 줄만 바꾼다.
        if (head.parentNode !== el) el.insertBefore(head, el.firstChild);
        while (el.lastChild && el.lastChild !== head) el.removeChild(el.lastChild);
        if (open) for (const t of todos) {
          const row = document.createElement("div");
          const st = t.status === "completed" ? "done" : t.status === "in_progress" ? "now" : "wait";
          row.className = "bg-job-todo-item " + st;
          row.textContent = (st === "done" ? "✓ " : st === "now" ? "▶ " : "○ ") + todoNowText(t);
          el.appendChild(row);
        }
        el.style.display = "";
        fitTodoNow(entry); // 머리 줄이 붙고 보인 뒤에 잰다.
      };
      // ★작업자 알림 «막힘» 줄(2026-10-25, `notify_owner` 설계 §7.1) — 재료는 서버 잡 레코드·`worker.notice` payload·목록 응답의
      //  `activity.notice` 와 **같은 이름 같은 모양** `{noticeId, text, at, answeredAt?}`. «답 받음» 은 `answeredAt` 만 본다
      //  (`worker.steered` 의 답 시도로 판정하지 않는다 — 전달 실패한 답도 시도로 남기 때문). 본문은 모델 글이라 textContent 로만.
      const renderNotice = (entry) => {
        const el = entry && entry.noticeEl;
        if (!el) return;
        const n = entry.notice;
        if (!n || typeof n.text !== "string") { el.style.display = "none"; el.textContent = ""; return; }
        const answered = typeof n.answeredAt === "number";
        const text = i18n(answered ? "bg.notice.answered" : "bg.notice.blocked", { text: n.text, ago: fmtAgo(Number(n.at) || Date.now()) });
        if (el.textContent !== text) el.textContent = text;
        el.classList.toggle("answered", answered);
        el.style.display = "";
      };
      /**
       * 최신 알림만 든다 — 같은 알림이면 답 확정(`answeredAt`)을 잃지 않게 합친다(replay·하이드레이션 순서 무관).
       * ★«최신» 은 시각이 아니라 **서버가 매긴 순번**(`n1`·`n2`·`n3`)으로 본다 — 같은 밀리초에 난 두 알림이면 시각으로는 못 가려,
       *  옛 알림의 답 이벤트가 최신 미해결 막힘을 덮었다(GPT R1 #2 재현).
       */
      const noticeSeq = (id) => { const m = /^n(\d+)$/.exec(String(id || "")); return m ? Number(m[1]) : 0; };
      const mergeNotice = (entry, n) => {
        if (!entry || !n || typeof n.noticeId !== "string" || typeof n.text !== "string") return;
        const cur = entry.notice;
        if (cur && noticeSeq(n.noticeId) < noticeSeq(cur.noticeId)) return; // 더 오래된 알림은 덮지 않는다.
        const answeredAt = typeof n.answeredAt === "number" ? n.answeredAt : cur && cur.noticeId === n.noticeId ? cur.answeredAt : undefined;
        entry.notice = { noticeId: n.noticeId, text: n.text, at: n.at, ...(typeof answeredAt === "number" ? { answeredAt } : {}) };
        renderNotice(entry);
        updateChev(entry); // 알림만 있어도 기존 상세 보기로 열 수 있다.
      };
      // SSE `worker.notice` 가 부른다(sse.js — 범용 `worker.*` 상태 분기 **앞**에서 가로챈다: status 없는 payload 가 잡 상태를 덮지 않게).
      //  거절·중복·상한은 줄을 바꾸지 않는다(`noticeId` 없거나 이미 그린 알림).
      window.setJobNotice = (p) => {
        if (!p || !p.jobId) return;
        if (p.outcome === "rejected" || p.outcome === "cap") return;
        if (!jobCards.has(p.jobId) && !p.label) return; // 지어낼 근거가 없으면 카드를 만들지 않는다(유령 금지 — steered 와 같은 규칙).
        const entry = ensureJobCard(p.jobId, { ...p }); // steered 와 같이 통째 전달(status 칸이 없어 상태는 안 바뀐다).
        mergeNotice(entry, p);
      };
      // SSE `todo.update` 가 부른다(sse.js) — 잡 좌표(worker:/agent:<jobId>)가 아니면 무시(메인 대화는 도구 카드로 이미 보인다).
      window.setJobTodos = (p) => {
        const m = p && typeof p.threadKey === "string" ? /^(?:worker|agent):(.+)$/.exec(p.threadKey) : null;
        const entry = m ? jobCards.get(m[1]) : undefined;
        if (!entry || !Array.isArray(p.todos)) return;
        entry.todos = p.todos;
        renderTodos(entry);
      };
      const fmtDur = (ms) => {
        if (ms == null) return "";
        if (ms < 1000) return Math.round(ms) + "ms";
        const s = ms / 1000;
        if (s < 10) return s.toFixed(1) + "s";
        if (s < 60) return Math.round(s) + "s";
        const m = Math.floor(s / 60), rs = Math.round(s % 60);
        return m + "m " + rs + "s";
      };
      // ★잡 카드의 실제 응답 모델 (2026-07-27) — 채팅의 setTurnModel 과 같은 규칙:
      //  값 없으면 안 그린다(거짓값 금지) · 같은 값 반복은 no-op · 도중에 바뀌면 "이전→현재" 로
      //  남긴다(폴백을 지우지 않는다). 매니저·서브에이전트는 사용자가 안 보는 동안 도는 것이라
      //  "어느 모델로 돌았나" 가 사후에 더 중요하다.
      /**
       * @param reasoning 그 턴에 실제로 보낸 강도(턴 시작 · 서버 스냅샷 `effort` — `applyJobEffort`) · @param reasoningModel 그 강도를 보낸 모델.
       * ★강도는 **그 강도를 보낸 모델과 짝일 때만** 붙인다 (2026-09-29 적대 검토 P3) — 잡 안에서 폴백(codex→claude)이
       *  나면 «claude-opus-5 · 강도 high» 처럼 다른 모델의 강도가 붙었다. 합계가 모델보다 먼저 와도(하이드레이션)
       *  강도를 버리지 않고 쥐고 있다가, 모델이 오면 짝을 맞춰 본다.
       */
      const setJobModel = (entry, model, reasoning, reasoningModel) => {
        if (!entry) return;
        if (reasoning !== undefined) {
          entry.reasoningSeen = typeof reasoning === "string" && reasoning.trim() !== "" ? reasoning.trim() : undefined;
          entry.reasoningModel = typeof reasoningModel === "string" ? reasoningModel.trim() : undefined;
        }
        const m = typeof model === "string" && model.trim() !== "" ? model.trim() : entry.modelSeen;
        if (!m) return;
        const paired = entry.reasoningSeen !== undefined && (entry.reasoningModel === undefined || entry.reasoningModel === m);
        // 강도는 턴 시작(`llm.turn_meta`)과 잡 합계(턴 끝)가 싣는다 — 채팅 카드와 같은 판단·모양(`renderModelLabel`).
        const label = modelWithEffort(m, paired ? entry.reasoningSeen : undefined);
        if (entry.modelSeen === m && entry.labelSeen === label) return;
        entry.modelSeen = m;
        entry.labelSeen = label;
        const el = entry.modelBadgeEl;
        if (!el) return;
        el.style.display = "";
        renderModelLabel(el, m, paired ? entry.reasoningSeen : undefined); // 현재 모델만(전환 표기 없음 — 채팅 setTurnModel 과 같은 규칙).
        el.title = i18n("bg.model.title");
      };

      /**
       * 잡 카드의 «현재 모델·강도» — 턴 경계(실시간 `llm.turn_meta` · 서버 스냅샷 `effort` = 가장 최근 턴 시작·끝)에서만 정한다(2026-12-13).
       * ★더 새 시각만 받는다 — 새로고침·재연결이 다시 보낸 옛 턴 시작이 새 값을 덮지 않게. 강도가 없으면 «모름»(안 붙인다, 앞 강도를 물려받지 않는다).
       */
      const applyJobEffort = (entry, model, reasoning, at) => {
        if (!entry || typeof model !== "string" || model.trim() === "") return;
        const t = Number(at) || 0;
        if (t < (entry.effortAt || 0)) return;
        entry.effortAt = t;
        setJobModel(entry, model, typeof reasoning === "string" ? reasoning : "", model);
      };

      const applyDurationBadge = (el, ms) => {
        if (!el) return;
        // ★진행 표식을 **먼저** 걷는다 (2026-08-24). 순서가 반대면 아래 `.dur-badge` 조회가
        //  진행 중 뱃지(`dur-badge running`)를 잡아 거기에 실행시간을 쓰고, 그 다음 해제가
        //  **그 뱃지를 지운다** — 실행시간이 통째로 사라진다(실측으로 걸렸다).
        clearStepRunning(el);
        let b = el.querySelector(":scope > .dur-badge");
        if (!b) { b = document.createElement("span"); b.className = "dur-badge"; el.appendChild(b); }
        b.textContent = fmtDur(ms);
        if (ms >= 90000) b.classList.add("slow"); // tool-slow 임계 이상 = warn 틴트.
        b.title = i18n("bg.toolElapsed", { v: fmtDur(ms) });
      };

      /**
       * 스텝 줄의 **진행 중** 표식 (2026-08-24 사용자 요청: "진행중인 도구도 나올 수 있어?").
       *
       * ★"뱃지 없는 마지막 스텝 = 실행 중" 으로 **추정하지 않는다.** 끝 이벤트를 못 받는
       *  경우가 실제로 있고(잡 취소·데몬 재시작·SSE 끊김), 그러면 그 줄이 영원히 카운트업하며
       *  죽은 잡의 도구가 도는 것처럼 보인다 — 이 레포가 반복해서 고쳐 온 **유령**이다.
       *  대신 **append 시점에 단다**(그 순간 시작한 건 사실이다) → 뱃지가 오면 끈다
       *  → **잡이 끝나면 남은 것을 전부 끈다**(아래 handleWorkerEvent). 셋이 다 있어야 한다.
       */
      const markStepRunning = (el, startTs) => {
        if (!el || !startTs) return;
        el.classList.add("bg-step-running");
        el.dataset.runsince = String(startTs);
        const b = document.createElement("span");
        b.className = "dur-badge running";
        b.textContent = "⏳ " + fmtElapsed(Date.now() - startTs);
        el.appendChild(b);
      };
      const clearStepRunning = (el) => {
        if (!el || !el.classList.contains("bg-step-running")) return;
        el.classList.remove("bg-step-running");
        delete el.dataset.runsince;
        const b = el.querySelector(":scope > .dur-badge.running");
        if (b) b.remove(); // 실제 실행시간 뱃지가 그 자리를 대신한다.
      };
      /** 잡이 끝났다 = 그 카드의 어떤 도구도 더는 안 돈다. 남은 표식을 전부 끈다(유령 방지). */
      const clearAllStepsRunning = (entry) => {
        if (!entry || !entry.stepsEl) return;
        for (const el of entry.stepsEl.querySelectorAll(".bg-step-running")) clearStepRunning(el);
      };
      /**
       * 이 시작이 그 끝의 짝일 수 있나 — `seq` 는 턴마다 0부터 다시 세므로 시각으로 가른다. 끝보다 늦거나 `끝 − 실행시간` 보다 앞서면 다른 턴이다
       *  (제 시작을 못 받은 끝이 더 옛 턴에 붙는 것을 막는다). 어댑터는 모두 시작을 알리기 직전부터 잰다 — 0.1초는 끝을 만드는 사이의 여유다.
       */
      const isStartOf = (startTs, end) => !(startTs > end.ts) && !(end.durationMs != null && startTs < end.ts - end.durationMs - 100);
      /** 끝 이벤트의 줄(메인·잡 카드 공통) — 짝일 수 있는 마지막 줄. 없으면 아무 데도 안 붙인다. */
      const stepLineAt = (lines, end) => [...lines].filter((el) => isStartOf(Number(el.dataset.stepTs ?? el.dataset.ts), end)).pop() || null;
      /** 메인 대화의 그 줄. 화면 밖 스텝은 문서에서 떼어 보관되므로(`vtItems`) 최신부터 거기서 찾는다 — 문서만 보면 화면에 남은 옛 줄이 걸린다. */
      const mainStepLine = (ap, tk) => {
        const sel = '.act-line[data-seq="' + ap.seq + '"][data-threadkey="' + tk + '"]';
        for (let i = vtItems.length - 1; i >= 0; i--) {
          const hit = stepLineAt(vtItems[i].node.querySelectorAll(sel), ap);
          if (hit) return hit;
        }
        return stepLineAt(stream.querySelectorAll(sel), ap);
      };
      const annotateToolDuration = (ap) => {
        if (ap.seq == null) return;
        const tk = ap.threadKey || "";
        // 사이드바 상세도 실행시간·출력 보이게 — 저장된 시작 payload 에 병합(있으면).
        const latest = activityByStep.get(stepKey(tk, ap.seq));
        const stored = latest && isStartOf(latest.ts, ap) ? latest : undefined; // 저장된 시작이 다른 턴의 것이면 짝이 아니다.
        const toolLabel = ap.label || (stored && stored.label);
        if (stored) {
          if (ap.durationMs != null) stored.durationMs = ap.durationMs;
          if (ap.output) stored.output = ap.output;
          if (toolLabel === "Read") stored._readComplete = true;
        }
        // 리치 출력(Bash/Read/Grep/Glob, phase:end) — 시작 스텝 라인에 접이식 블록 append.
        // (메인 스트림 스텝만; 잡 카드 스텝은 durationMs 뱃지만 — 아래 (a) 에서 return.)
        if ((ap.output || toolLabel === "Read") && (tk.indexOf("worker:") !== 0 && tk.indexOf("agent:") !== 0)) {
          const target = mainStepLine(ap, tk);
          if (target && (toolLabel === "Read" || !target.querySelector(":scope > .act-output"))) {
            if (toolLabel === "Read") wireReadToggle(target);
            addOutputBlock(target, buildToolOutputBlock(ap.output, stored && stored.file, toolLabel));
            // 표면 A(Phase 3b) — 백그라운드 셸 인라인 칩. 백엔드 무변경, 출력 텍스트에 이미 실린
            // bash_id 를 파싱만(virtualization.js SHELL_CHIP_ID_RE/attachShellChip, 정의 순서
            // 무관 — SSE 는 부팅 완료 후에만 발화, typeof 가드 불요할 만큼 확정적이나 방어적으로 유지).
            const shellM = (ap.output && typeof ap.output.text === "string" && typeof SHELL_CHIP_ID_RE !== "undefined")
              ? SHELL_CHIP_ID_RE.exec(ap.output.text) : null;
            if (shellM && typeof attachShellChip === "function") attachShellChip(target, shellM[1]);
          }
        }
        if (ap.durationMs == null && toolLabel !== "Read") return;
        // (a) 잡 카드 스텝 — worker:/agent: 좌표면 그 카드 stepsEl 에서 seq 로 찾아 주석.
        if (tk.indexOf("worker:") === 0 || tk.indexOf("agent:") === 0) {
          const jobId = tk.slice(tk.indexOf(":") + 1);
          const card = jobCards.get(jobId);
          if (card && card.stepsEl) {
            // 단계를 복원하는 중이면 미룬다 — 제 시작이 아직 안 그려졌을 수 있고, 지금 고르면 같은 번호의 옛 줄에 붙는다(`hydrateJobSteps`).
            if (card.endsWhileHydrating) { card.endsWhileHydrating.push(ap); return; }
            const stepEl = stepLineAt(card.stepsEl.querySelectorAll('.bg-step[data-seq="' + ap.seq + '"]'), ap);
            if (stepEl === null) return;
            if (toolLabel === "Read") clearStepRunning(stepEl);
            if (ap.durationMs != null) applyDurationBadge(stepEl, ap.durationMs);
            // 매니저 output(Bash/Read/Grep/Glob 등)은 자동 append 하지 않고(채팅 누수/컴팩트 유지)
            // 스텝에 보관 + 펼침 affordance 만 배선 — on-demand 로만 buildOutputBlock 렌더.
            if (ap.output || toolLabel === "Read") {
              stepEl._readComplete = toolLabel === "Read";
              if (ap.output) stepEl._output = ap.output;
              stepEl._toolLabel = ap.label || stepEl._toolLabel || (stored && stored.label);
              stepEl._readFile = stepEl._readFile || (stored && stored.file);
              if (stepEl._toolLabel === "Read") wireReadToggle(stepEl);
              if (ap.output && stepBlocks(stepEl).length > 0) addOutputBlock(stepEl, buildToolOutputBlock(stepEl._output, stepEl._readFile, stepEl._toolLabel));
              ensureStepExpandable(stepEl);
            }
          }
          return;
        }
        if (ap.durationMs == null) return;
        // (b) 메인 스트림 활동 라인 — threadKey+seq 매칭. seq 는 턴마다 리셋(0,1,2…)이라
        // 같은 seq 라인이 누적될 수 있으므로 출력과 같은 규칙으로 고른다. threadKey 엔 따옴표 없어 안전.
        const line = mainStepLine(ap, tk);
        if (line) applyDurationBadge(line, ap.durationMs);
      };

      // ★드로어를 여는 순간 서버와 맞춘다 (2026-08-02) — **보는 순간이 정확해야 할 순간**이다.
      //  종전엔 대조가 부팅·SSE재연결에만 걸려 있어, 닫아둔 사이 끝난 잡이 "진행 중" 으로
      //  굳은 채 열렸다(그 worker.done 은 이미 지나갔고 다시 오지 않는다).
      // ★열림 여부도 기억한다 (2026-08-10). 폭(tc:bgPanelWidth)은 이미 저장되고 있었는데
      //  **열려 있었는지**만 없어서, 새로고침하면 늘 닫힌 채로 시작했다. 진행 중인 작업을
      //  보려고 열어둔 사람에겐 그게 매번 다시 여는 일이 된다.
      const BG_OPEN_LS = "dash.bgOpen.v1";
      const rememberBgOpen = (on) => {
        try { localStorage.setItem(BG_OPEN_LS, on ? "1" : "0"); } catch { /* quota·프라이빗 */ }
      };
      const openBg = () => {
        bgGeometryChanged();
        document.body.classList.add("bg-open");
        bgPanel.setAttribute("aria-hidden", "false");
        updateBgJump();
        rememberBgOpen(true);
        if (typeof window.resyncBackground === "function") window.resyncBackground();
        sidePanels.used("bg"); // 위젯 패널과 자리를 다투면 방금 연 이쪽을 남긴다(side-panels.js)
      };
      // 부팅 복원 — 모바일은 제외한다. 좁은 화면에서 드로어는 전면을 덮어서, 켜둔 채
      // 새로고침하면 채팅이 가려진 채로 시작한다(PC 는 옆으로 밀어 공존한다).
      try {
        const wasOpen = localStorage.getItem(BG_OPEN_LS) === "1";
        const narrow = window.matchMedia("(max-width: 900px)").matches;
        if (wasOpen && !narrow) openBg();
      } catch { /* 조회 실패 = 닫힌 채 시작(기존 동작) */ }
      /** @param {boolean} [keepRemembered] 자리가 모자라 닫는 것(side-panels) — «열려 있었다» 기억은 그대로(레드팀 10-20: 부팅 때 저장값이 0 으로 지워졌다). */
      const closeBg = (keepRemembered) => { if (typeof window.closeBgTimerDetail === "function") window.closeBgTimerDetail(); closeGaugeDetailIn(bgPanel); document.body.classList.remove("bg-open"); bgPanel.setAttribute("aria-hidden", "true"); if (keepRemembered !== true) rememberBgOpen(false); };
      sidePanels.register("bg", { el: bgPanel, cls: "bg-open", close: () => closeBg(true) });
      /**
       * **그 카드로 간다** — 패널 열기 → 카드를 가린 축만 풀기 → 펼치기 → 가운데로 → 잠깐 강조 (2026-10-21,
       *  docs/decisions/2026-10-21-running-work-widget-design.md §④). 잡·셸·타이머가 **이 판정 하나**를 탄다(묶음마다 만들면 같은 판단이 셋).
       *  ★가린 축은 **사용자가 그 항목을 눌렀으니** 푼다 — 다른 대화 것이면 범위를 «전체 대화» 로, 끝난 것이면 그 묶음 필터를 «완료» 로,
       *   묶음이 접혀 있으면 편다. 바뀐 것은 토글·필터 버튼에 그대로 보인다(몰래 바꾸지 않는다). 채팅 탭은 안 바꾼다.
       *  ★못 찾으면 패널만 열고 한 줄 알린다 — 조용히 실패하지 않는다(목록 상한 밖·이미 사라짐).
       * @param {{ find: () => (HTMLElement|null|undefined), inScope?: boolean, showFilter?: () => void, groupHead?: string, open?: (el: HTMLElement) => void, rerender?: () => void }} t
       */
      /**
       * 카드 **윗변**을 그 카드의 공통 스크롤 칸(`#bg-scroll`) 윗변 + 8px 에 둔다 (2026-10-23 — 종전엔 `scrollIntoView({block:"center"})`
       *  라 긴 카드의 머리가 칸 위로 잘리고, 바깥(패널·문서)까지 움직여 패널 머리가 화면 밖·앱 헤더 밑으로 밀렸다).
       *  ★그 칸만 움직인다. 끝 쪽 카드는 칸 끝까지만 올라간다(브라우저가 `scrollTop` 을 자른다) — 보장은 «윗변이 칸 안에 보인다».
       *  `#bg-scroll` 밖(타이머 줄)은 가장 가까운 만큼만.
       */
      const alignCardTop = (card) => {
        const pane = card && typeof card.closest === "function" ? card.closest("#bg-scroll") : null;
        if (pane) {
          // 묶음의 상태 필터가 칸 윗변에 붙어 있다(app.css sticky) — 카드 윗변은 그 줄 아래에 둔다.
          const body = card.closest(".bg-group-body");
          const filter = body ? body.querySelector(":scope > .bg-filter") : null;
          const sticky = filter ? filter.getBoundingClientRect().height : 0;
          bgSetScrollTop(pane.scrollTop + card.getBoundingClientRect().top - pane.getBoundingClientRect().top - sticky - 8);
          return;
        }
        if (card && card.scrollIntoView) card.scrollIntoView({ block: "nearest" });
      };
      const revealBgCard = (t) => {
        openBg();
        if (t.inScope === false && bgSessionScope === "session") setBgSessionScope("all");
        if (typeof t.showFilter === "function") t.showFilter();
        if (t.groupHead) expandBgGroup(t.groupHead);
        if (typeof t.rerender === "function") t.rerender(); // 렌더에서 거르는 묶음(셸·타이머)은 바뀐 범위·필터로 지금 다시 그린다
        requestAnimationFrame(() => {
          const el = t.find();
          if (!el) {
            try { showToast(i18n("bg.reveal.notFound"), "warn"); } catch { /* noop */ }
            return;
          }
          // ★이 카드로 가겠다는 **명시 이동**이다 — 따라가기를 먼저 끈다 (2026-10-12 릴리스 재검토, 0.69.1 부터 있던 것).
          //  안 끄면 펼침이 일으킨 카드 크기 변화에 핀이 맨 아래(최신)로 되돌려 목표 카드가 화면 밖에 남았다(헤드리스: 3/3).
          //  «↓ 최신» 이 보이고, 누르면 다시 따라간다.
          bgStick = false; bgRevealHold = true; updateBgJump();
          if (typeof t.open === "function") t.open(el);
          const target = t.find() || el; // 펼치기가 다시 그렸으면(셸) 새 노드
          alignCardTop(target);
          target.classList.add("bg-flash");
          setTimeout(() => target.classList.remove("bg-flash"), 900);
        });
      };
      // 잡 — 프로젝트 상세의 compact 카드·위젯이 부른다(종전 이름 `focusBgJob` 그대로, jobId 하나).
      // ★가는 곳(찾기·범위·필터·묶음)은 한 벌 — 펼칠지는 **호출자**가 정한다(2026-10-23: 위젯은 안 펼친다, 프로젝트 상세는 펼친다).
      const jobRevealTarget = (jobId) => {
        const entry = jobCards.get(jobId);
        return {
          find: () => (entry && entry.el && entry.el.isConnected ? entry.el : null),
          inScope: entry ? isBgInScope(entry.threadKey, entry.ownerTk) : true,
          showFilter: () => {
            if (!entry) return;
            const ended = entry.status !== "running"; // 필터가 가르는 기준 그대로(app.css `.filter-running .bg-job:not(.running)`)
            if ((bgFilter === "done") !== ended) setBgFilter(ended ? "done" : "running");
          },
          groupHead: "bg-jobs-head",
        };
      };
      // 프로젝트 상세의 compact 카드 — 그 카드엔 상세가 없어 패널에서 **펼쳐** 보인다(지금 그대로).
      window.focusBgJob = (jobId) => {
        const entry = jobCards.get(jobId);
        revealBgCard({
          ...jobRevealTarget(jobId),
          open: () => { if (!entry.el.classList.contains("open")) setJobOpen(jobId, entry, true); },
        });
      };
      // 위젯 `ctx.reveal({ kind, id })` 가 낸 «보여 줘» — 각 묶음이 자기 kind 만 듣는다(표를 두지 않는다, 모르는 kind 는 아무도 안 받는다).
      //  ★위젯 경로는 **펼치지 않는다**(사용자 10-23 — 카드 맨 위를 보이고, 펼침은 사용자가 그 자리에서).
      window.addEventListener("tigu:reveal", (e) => {
        const d = e.detail || {};
        if (d.kind === "job" && typeof d.id === "string") revealBgCard(jobRevealTarget(d.id));
        else if (d.kind === "panel") openBg(); // 패널만 연다(위젯 메뉴 «백그라운드 패널 열기»)
      });
      const bgToggleBtn = document.getElementById("bg-toggle");
      if (bgToggleBtn) bgToggleBtn.addEventListener("click", () => {
        document.body.classList.contains("bg-open") ? closeBg() : openBg();
      });
      const bgCloseBtn = document.getElementById("bg-close");
      if (bgCloseBtn) bgCloseBtn.addEventListener("click", closeBg);
      const bgBackdrop = document.getElementById("bg-backdrop");
      if (bgBackdrop) bgBackdrop.addEventListener("click", closeBg);

      // 진행 중 필터(기본 "running") — status 클래스 기반 CSS 로 카드 숨김/표시. 라이브 이벤트가
      // status 를 바꾸면 CSS 가 즉시 재평가 → 잡 등장/사라짐이 별도 재렌더 없이 자동 반영.
      const bgFilterEl = document.getElementById("bg-filter");
      const bgCountRunning = document.getElementById("bg-count-running");
      const bgCountAll = document.getElementById("bg-count-all");
      let bgFilter = "running"; // "running" | "done"(완료=종료된 잡만, 상호배타)
      const setBgFilter = (mode) => {
        bgGeometryChanged();
        bgFilter = mode === "done" ? "done" : "running";
        bgList.classList.toggle("filter-running", bgFilter === "running");
        bgList.classList.toggle("filter-done", bgFilter === "done");
        if (bgFilterEl) for (const b of bgFilterEl.querySelectorAll(".bg-fbtn")) {
          const on = b.dataset.filter === bgFilter;
          b.classList.toggle("active", on);
          b.setAttribute("aria-pressed", on ? "true" : "false");
        }
        refreshBgBadge();
      };
      if (bgFilterEl) for (const b of bgFilterEl.querySelectorAll(".bg-fbtn")) {
        b.addEventListener("click", () => setBgFilter(b.dataset.filter));
      }

      // 세션 스코프 필터(기본 "session" — 사용자 확정) — 활성 세션(activeThreadKey)이 띄운 잡만
      // 보여주고, "전체 세션" 토글로 전 세션 잡을 드러낸다. 위 상태필터(running/all)와 독립 축이라
      // AND 결합(카드 레벨 .bg-in-scope 클래스 + 리스트 레벨 .scope-session 클래스, app.css 참조).
      // 영속 불필요(사용자 확정) — 매 로드 기본 "session".
      const bgScopeFilterEl = document.getElementById("bg-scope-filter");
      let bgSessionScope = "session"; // "session" | "all"
      // 카드가 활성 세션 소속인가 — threadKey 없음(레거시/구버전 카드)은 항상 소속 취급(누락 0,
      // isActiveThread 의 "미지정=활성" 관례와 동형).
      // 세션 스코프 판정 — 잡 좌표는 원 세션으로 환원한 뒤 비교(서브에이전트가 남의 세션에
      //  뜨던 원인). 근거 우선순위: ①서버가 환원해 실어 준 ownerThreadKey(authoritative —
      //  잡 레지스트리 전체를 봄) ②없으면 프런트 부모-체인 추측(구버전 이벤트 replay 대비).
      // ★미상은 숨긴다 (2026-07-28, fail-closed). 종전엔 노출이었는데("숨기는 쪽이 더 나쁜
      //  실패"), 프런트 지도가 부분집합이라 미상이 흔했고 결과적으로 **사용자가 "현재 세션만"
      //  으로 해뒀는데도 남의 세션 잡이 떴다**(신고 2회). 명시한 필터를 어기는 쪽이 더 나쁜
      //  실패다. 숨겨도 "전체 세션" 토글이 escape hatch 이고, 진행 중 잡은 부팅
      //  하이드레이션(GET /api/worker-jobs)이 전부 ownerThreadKey 를 실어 오므로 미상 ≈ 0.
      const isBgInScope = (tk, ownerHint) => {
        const owner =
          typeof ownerHint === "string" && ownerHint !== ""
            ? ownerHint
            : jobOwnerSession(tk);
        return owner !== "" && owner === activeThreadKey;
      };
      const setBgSessionScope = (mode) => {
        bgGeometryChanged();
        bgSessionScope = mode === "all" ? "all" : "session";
        bgList.classList.toggle("scope-session", bgSessionScope === "session");
        if (bgScopeFilterEl) for (const b of bgScopeFilterEl.querySelectorAll(".bg-fbtn")) {
          const on = b.dataset.scope === bgSessionScope;
          b.classList.toggle("active", on);
          b.setAttribute("aria-pressed", on ? "true" : "false");
        }
        refreshBgBadge();
        if (typeof window.renderBgTimers === "function") window.renderBgTimers(); // 타이머도 같은 토글(bg-timers.js)
        if (typeof stopHiddenShellTailPolls === "function") stopHiddenShellTailPolls();
        // 셸 그룹도 같은 토글을 따른다(2026-07-28) — 셸은 CSS 숨김이 아니라 렌더에서 거르므로
        // (카운트 정합) 여기서 재렌더를 걸어 준다. 로드 순서 무관하게 typeof 가드.
        if (typeof scheduleShellsRender === "function") scheduleShellsRender();
      };
      if (bgScopeFilterEl) for (const b of bgScopeFilterEl.querySelectorAll(".bg-fbtn")) {
        b.addEventListener("click", () => setBgSessionScope(b.dataset.scope));
      }

      // ── 카테고리 그룹 접기/펴기(작업 레인 / 셸 레인) — 헤더(.bg-group-head) 클릭 시 본문
      // (.bg-group-body, 헤더 바로 뒤 형제) 을 CSS(.collapsed + .bg-group-body{display:none})로
      // 접고, chevron 회전·localStorage 영속. 세션 스코프(위)는 두 그룹 공유, 상태필터는 각 본문 안.
      // 모듈 뷰 collapse 패턴의 드로어판(별도 클래스). 헤더는 role=button — Enter/Space 도 토글.
      const BG_CAT_KEY = "bg-cat-collapse:";
      /** 묶음 id → 펴기(«그 카드로» 가 접힌 묶음을 편다 — 기억도 «펼침» 으로, 사용자가 그 안의 것을 눌렀다). */
      const bgGroupExpanders = new Map();
      const expandBgGroup = (headId) => { const fn = bgGroupExpanders.get(headId); if (fn) fn(); };
      const wireBgGroup = (headId) => {
        const head = document.getElementById(headId);
        if (!head) return;
        const key = BG_CAT_KEY + headId;
        const apply = (collapsed) => {
          bgGeometryChanged();
          head.classList.toggle("collapsed", collapsed);
          if (collapsed && typeof window.closeBgTimerDetail === "function") window.closeBgTimerDetail();
          if (collapsed) closeGaugeDetailIn(bgPanel);
          head.setAttribute("aria-expanded", collapsed ? "false" : "true");
          bgPin();
          if (headId === "bg-shells-head" && typeof stopHiddenShellTailPolls === "function") stopHiddenShellTailPolls();
          if (headId === "bg-shells-head" && typeof scheduleShellsRender === "function") scheduleShellsRender();
        };
        let saved = false;
        try { saved = localStorage.getItem(key) === "1"; } catch {}
        apply(saved); // 초기 복원(기본 펼침).
        const toggle = () => {
          const collapsed = !head.classList.contains("collapsed");
          apply(collapsed);
          try { localStorage.setItem(key, collapsed ? "1" : "0"); } catch {}
        };
        head.addEventListener("click", toggle);
        head.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
        });
        bgGroupExpanders.set(headId, () => {
          if (!head.classList.contains("collapsed")) return;
          apply(false);
          try { localStorage.setItem(key, "0"); } catch {}
        });
      };
      wireBgGroup("bg-timers-head");
      wireBgGroup("bg-schedules-head");
      wireBgGroup("bg-jobs-head");
      wireBgGroup("bg-shells-head");

      // 탭 전환(activeThreadKey 변경) 후 재적용 훅 — js/tabs.js 가 switchToThread/newTab/closeTab
      // 뒤에 호출(전역 스코프, background-drawer.js 가 tabs.js 보다 먼저 로드돼 참조 가능).
      const refreshBgScope = () => {
        bgGeometryChanged();
        for (const e of jobCards.values()) e.el.classList.toggle("bg-in-scope", isBgInScope(e.threadKey, e.ownerTk));
        refreshBgBadge();
        if (typeof window.renderBgTimers === "function") window.renderBgTimers(); // 세션을 옮기면 그 대화의 타이머로
        if (typeof stopHiddenShellTailPolls === "function") stopHiddenShellTailPolls();
        // 셸 그룹은 렌더에서 거르므로(카운트 정합) 세션이 바뀌면 재렌더가 필요하다.
        if (typeof scheduleShellsRender === "function") scheduleShellsRender();
        if (typeof refreshShellStrip === "function") refreshShellStrip(); // 상단 "🖥️ N개" 도 갱신.
      };

      const refreshBgBadge = () => {
        // 잡 상태가 바뀌면 입력창 위 표시도 다시 판정한다 — 메인이 비었는데 백그라운드가
        // 도는 구간을 "대기 중" 으로 보여주는 게 그 표시의 일이다(2026-08-21).
        if (typeof refreshWorking === "function") setTimeout(refreshWorking, 0);
        let running = 0, runningScoped = 0, totalScoped = 0;
        for (const e of jobCards.values()) {
          if (e.status === "running") running += 1;
          if (isBgInScope(e.threadKey, e.ownerTk)) {
            totalScoped += 1;
            if (e.status === "running") runningScoped += 1;
          }
        }
        const total = jobCards.size;
        if (bgBadge) {
          bgBadge.textContent = String(running);
          bgBadge.classList.toggle("show", running > 0);
        }
        // 드로어 내부 필터 카운트(진행 중/완료 버튼) — 현재 세션 스코프 반영(화면에 실제 보이는
        // 수와 일치시킴). "완료"=종료된 잡(status!=="running")만(상호배타, "전체" 아님). 헤더 배지·
        // nav·에이전트뷰는 아래에서 전역 유지(스코프 무관, 회귀 방지). bg-count-all id 는 유지하되 의미=완료수.
        const dispRunning = bgSessionScope === "session" ? runningScoped : running;
        const dispDone = bgSessionScope === "session" ? (totalScoped - runningScoped) : (total - running);
        if (bgCountRunning) bgCountRunning.textContent = String(dispRunning);
        if (bgCountAll) bgCountAll.textContent = String(dispDone);
        // 왼쪽 nav "에이전트" 항목 카운트 뱃지 = 진행 중 개수(라이브, 전역).
        const navAgentCount = document.getElementById("nav-agent-count");
        if (navAgentCount) navAgentCount.textContent = String(running);
        // 에이전트 메인 뷰 자체 카운트/빈상태도 함께 갱신(전역, 열려 있을 때만 렌더).
        if (typeof syncAgentsCounts === "function") syncAgentsCounts(running, total);
        // 빈 메시지 — 활성 상태필터 × 세션스코프 AND 기준(드로어에 실제 보이는 카드 수와 일치).
        const visible = bgFilter === "running" ? dispRunning : dispDone;
        if (bgEmpty) {
          bgEmpty.style.display = visible === 0 ? "" : "none";
          // ★"없습니다" 로 **단정하지 않는다** (2026-08-20 재검토 F3). 헤더 배지는 전역이고
          //  이 목록은 세션 스코프라 **둘이 다른 건 설계**인데, 종전 문구는 그 차이를 안 말해서
          //  사용자가 "숫자는 2인데 카드가 없다" 를 신고했다(그리고 나는 그걸 결함으로 쫓았다).
          //  숫자가 갈릴 땐 **어디에 있는지**를 말한다 — 스코프 토글이 바로 옆에 있다.
          const kindWord = bgFilter === "running" ? i18n("bg.filter.runningAdj") : i18n("bg.filter.doneAdj");
          const elsewhere = bgSessionScope === "session"
            ? (bgFilter === "running" ? running - runningScoped : (total - running) - (totalScoped - runningScoped))
            : 0;
          bgEmpty.textContent = elsewhere > 0
            ? i18n("bg.empty.elsewhere", { kind: kindWord, n: elsewhere })
            : i18n("bg.empty.scoped", { kind: kindWord });
        }
        // 컴포저 인디케이터 — 현재 세션(runningScoped)에 도는 작업이 있으면 입력창 위에 표시.
        if (chatBgActiveEl) {
          if (runningScoped > 0) {
            chatBgActiveEl.textContent = i18n("bg.activeCount", { n: runningScoped });
            chatBgActiveEl.hidden = false;
          } else {
            chatBgActiveEl.hidden = true;
          }
        }
      };
      const capBgList = () => {
        bgGeometryChanged();
        while (jobCards.size > BG_MAX) {
          // 카드는 그룹 컨테이너 안에 중첩될 수 있어 직계 순회 대신 .bg-job 후손을 훑는다.
          // ★**앞에서부터** — 정렬이 오래된 순이라 앞이 가장 오래된 것이다(2026-09-10).
          //  종전엔 뒤에서부터였고, 그때는 뒤가 오래된 것이었다. 정렬만 뒤집고 여기를 안
          //  고치면 **가장 최근에 끝난 잡부터 지운다** — 조용하고, 화면만 보면 모른다.
          const cards = bgList.querySelectorAll(".bg-job");
          let removed = false;
          for (let i = 0; i < cards.length; i++) {
            const node = cards[i];
            const jid = node.dataset ? node.dataset.jobId : null;
            if (!jid) continue;
            const entry = jobCards.get(jid);
            if (entry && entry.status !== "running") { closeGaugeDetailIn(node); bgUnobserveCard(node); node.remove(); jobCards.delete(jid); syncParentLinks(jid); removed = true; break; }
          }
          if (!removed) break; // 전부 running 이면 중단.
        }
      };
      // 펼침 어포던스 — 작업(task)/스텝/결과(result) 중 하나라도 있으면 카드를 펼칠 수 있다.
      // (도구 안 쓴 잡은 스텝 0 이어도 task/result 로 내용을 보여줘 "눌러도 빈" 문제 해소.)
      const updateChev = (entry) => {
        const hasDetail = entry.stepCount > 0 || entry.hasTask || entry.hasResult || !!entry.notice;
        if (!hasDetail) { entry.chevEl.style.display = "none"; entry.el.classList.remove("has-detail"); return; }
        entry.chevEl.style.display = "";
        entry.el.classList.add("has-detail");
        const open = entry.el.classList.contains("open");
        entry.chevEl.textContent = (open ? "▾ " : "▸ ") + (entry.stepCount > 0 ? i18n("bg.stepCount", { n: entry.stepCount }) : i18n("bg.more"));
      };
      // opts.threadKey 에서 "진짜" 원 세션 threadKey 만 뽑는다 — handleWorkerActivity 는 라우팅용
      // 내부 의사-threadKey("worker:<jobId>"/"agent:<jobId>")를 opts.threadKey 로 넘기기도 하는데,
      // 그건 세션 스코프 판정에 쓰면 안 됨(원 세션이 아니라 잡 좌표라 activeThreadKey 와 절대 안 맞음).
      // ★잡 좌표를 버리지 않는다 (2026-07-27). 종전엔 `worker:`/`agent:` 접두면 ""(미상)로
      //  버렸는데, **서브에이전트의 threadKey 는 원래 부모 잡 좌표**다(DB 실측: kind=agent
      //  138건 중 33건이 `worker:<부모id>`). 그래서 서브에이전트 카드는 영구히 미상이 되고,
      //  isBgInScope 가 미상을 "모든 세션 소속" 으로 취급해 **다른 세션에서도 진행 중으로 떴다**
      //  (사용자 신고). 좌표는 버릴 정보가 아니라 *부모를 가리키는 링크* 이므로 그대로 두고,
      //  세션 귀속은 판정 시점에 jobOwnerSession 이 부모를 따라 올라가 환원한다(파생 상태).
      const realSessionThreadKey = (tk) => (typeof tk === "string" ? tk : "");
      /**
       * 잡 좌표(`worker:`/`agent:<jobId>`)를 **원 세션 threadKey** 로 환원. 이미 세션 키면 그대로.
       * 부모 체인을 따라 올라가며(서브에이전트가 서브에이전트를 띄운 경우) 자기참조·순환은 끊는다
       * (활동-선도 카드는 자기 좌표를 들고 있어 자기참조가 실제로 발생한다).
       * 못 찾으면 ""(미상) — 호출자가 정책을 정한다. shellOwnerSession 의 잡 버전.
       */
      const jobOwnerSession = (tk, seen) => {
        if (typeof tk !== "string" || tk === "") return "";
        const m = /^(?:worker|agent):(.+)$/.exec(tk);
        if (!m) return tk; // 세션 키 — 환원 끝.
        const id = m[1];
        const s = seen || new Set();
        if (s.has(id)) return ""; // 자기참조/순환 — 미상으로 닫는다.
        s.add(id);
        const parent = jobCards.get(id);
        return parent ? jobOwnerSession(parent.threadKey, s) : "";
      };
      /** 그 잡 **자기** 좌표인가 — 활동(`handleWorkerActivity`)이 싣는 값이라 부모 링크가 아니다. */
      const isOwnJobCoord = (jobId, tk) => tk === "worker:" + jobId || tk === "agent:" + jobId;
      /**
       * 이 카드를 띄운 **매니저**의 jobId — threadKey 가 `worker:<부모>` 일 때만. 없으면 "".
       * ★`agent:<부모>` 는 서브에이전트가 띄운 것이라(서버 `agent-registry.ts` 의 실행 좌표) 매니저가 아니다.
       * ★자기 좌표(`worker:<자기>`)는 부모가 아니다 — 활동-선도 카드가 생성 때 들고 있다.
       */
      const parentManagerId = (jobId, tk) => {
        const m = typeof tk === "string" ? /^worker:(.+)$/.exec(tk) : null;
        return m && m[1] !== jobId ? m[1] : "";
      };
      // 매니저 라벨 접두 — 서브에이전트("🤖 <name>")와 대칭 표기용(아래 ensureJobCard 참조).
      // 아이콘은 공용 `kindIcon`(util.js) — 여기 다시 만들면 두 벌이 된다.
      const WORKER_LABEL_PREFIX = kindIcon("worker") + " ";
      /**
       * kind 에 맞는 라벨을 돌려준다 — **순수 함수**(2026-08-26).
       *
       * 규칙: 매니저면 접두를 붙이고, 에이전트면 뗀다. **멱등**이라 몇 번 불러도 같다.
       * ★함수로 뺀 이유는 미관이 아니라 **검사 가능성**이다 — 종전엔 이 판단이 갱신 루프
       *  한복판에 인라인으로 있어서 회귀가 부를 수가 없었고, 그래서 접두 규칙엔 그물이
       *  **하나도 없었다**(적대 검토 G축 ②). 접두가 두 번 붙거나 승격 때 안 떨어져도
       *  스위트는 초록이다 — 화면에서 눈으로만 보인다.
       */
      const withKindPrefix = (kind, label) => {
        const has = String(label).indexOf(WORKER_LABEL_PREFIX) === 0;
        if (kind === "agent") return has ? String(label).slice(WORKER_LABEL_PREFIX.length) : String(label);
        return has ? String(label) : WORKER_LABEL_PREFIX + String(label);
      };
      /**
       * 잡 카드 라벨을 정하는 **유일한 자리** — 상태(`label`·`hasLabel`)와 화면을 같이 쓴다.
       *
       * ★종전엔 "이름이 아직 없다" 를 화면 글자로 판정했다(`textContent === "(작업)"`, 3곳).
       *  표시 문자열을 상태로 쓰면 그 문구를 번역하는 순간 판정이 언어별로 갈린다
       *  ([[JOB_LABEL_FALLBACK]] 주석 참조). 상태를 따로 들면 번역은 표시만 바꾼다.
       * ★`label` 을 문자열로도 보관하는 이유는 옆 뷰 때문이다 — `view-agents.js` 가 이 카드의
       *  DOM(`labelEl.textContent`)을 건너 읽고 있었다. `lastStep`·`task` 가 이미 쓰는 방식
       *  (DOM 과 별개 보관)으로 맞춰 뷰 간 DOM 결합을 없앤다.
       * 빈 문자열 = 아직 이름 없음(화면엔 폴백 문구).
       */
      const setJobLabel = (entry, text) => {
        entry.label = typeof text === "string" ? text : "";
        entry.hasLabel = entry.label !== "";
        entry.labelEl.textContent = entry.hasLabel ? entry.label : JOB_LABEL_FALLBACK;
      };
      // 잡 카드 확보(없으면 생성). label/task 는 worker.started, result 는 worker.done 이 채운다.
      // 소속 세션 배지 갱신 — 이름을 **알 때만** 단다(멱등). ownerTk 는 lifecycle/하이드레이션이
      // 뒤늦게 채울 수 있고, 세션 이름도 `/api/sessions` 폴 뒤에야 알려질 수 있으므로 여러 번
      // 불린다. ★모르면 숨긴다 — 원시 좌표(`dashboard:1784…`)를 대신 보여주지 않는다(사용자에게
      // 의미 없는 문자열이고, 그걸 이름처럼 두면 "없는 것을 지어낸" 배지가 된다).
      // 잡/타이머 이름 배지는 같은 이동 동작을 쓴다. 모르는 이름의 원시좌표는 비클릭 표시다.
      const jumpToBgSession = (tk) => {
        if (!tk || typeof switchToThread !== "function") return;
        if (typeof openTabs !== "undefined" && !openTabs.some((t) => t.threadKey === tk)) {
          openTabs.push({ threadKey: tk, name: sessionNameFor(tk) || deriveTabFallbackName(tk) });
        }
        if (typeof setActiveNav === "function") setActiveNav("chat");
        switchToThread(tk);
      };
      const updateSessionBadge = (entry) => {
        const el = entry && entry.sessBadgeEl;
        if (!el) return;
        const tk = entry.ownerTk || "";
        const name = tk ? sessionNameFor(tk) : "";
        const raw = entry.rawTkEl;
        if (name === "") {
          el.style.display = "none";
          // 이름을 모르면 좌표라도 보여야 한다 — 둘 다 없으면 어느 대화 것인지 알 길이 없다.
          if (raw) raw.style.display = "";
          return;
        }
        el.textContent = "↪ " + name;
        el.title = i18n("bg.ownerSession.title", { tk });
        el.style.display = "";
        if (raw) raw.style.display = "none"; // 이름이 있으면 좌표는 툴팁에만.
      };
      /**
       * «↖ 부모 매니저» 버튼 (2026-10-26) — 매니저가 띄운 자식 카드에서 그 매니저 카드로 간다.
       * 이름은 부모 카드의 `entry.label`(setJobLabel 이 정한 값) 그대로 — 표시 규칙을 두 벌 두지 않는다.
       * ★부모 카드가 없거나(목록 상한 밖·새로고침 뒤 미수신) 이름이 아직 없으면 **숨긴다** — 세션 배지와 같은 규칙
       *  (지어내지 않는다). 어느 경로로 와도(라이브·새로고침) 같은 결과가 되고, 갈 곳 없는 버튼을 두지 않는다.
       */
      const updateParentBtn = (jobId, entry) => {
        const el = entry && entry.parentBtnEl;
        if (!el) return;
        const pid = parentManagerId(jobId, entry.threadKey);
        const parent = pid ? jobCards.get(pid) : undefined;
        const name = parent && parent.hasLabel ? parent.label : "";
        if (name === "") { el.style.display = "none"; return; }
        el.textContent = "↖ " + name;
        el.title = i18n("bg.parentManager.title", { name });
        el.style.display = "";
      };
      /** 이 잡 자신과 **이 잡을 부모로 둔 카드**의 버튼을 다시 맞춘다 — 부모가 늦게 오거나 이름이 바뀌거나 빠질 때(멱등). */
      const syncParentLinks = (jobId) => {
        for (const [id, e] of jobCards) {
          if (id === jobId || parentManagerId(id, e.threadKey) === jobId) updateParentBtn(id, e);
        }
      };

      const ensureJobCard = (jobId, opts) => {
        let entry = jobCards.get(jobId);
        if (!entry) {
          const el = document.createElement("div");
          el.className = "bg-job running";
          el.dataset.jobId = jobId;
          el.dataset.threadkey = realSessionThreadKey(opts && opts.threadKey); // 세션 스코프 필터 대상.
          const top = document.createElement("div"); top.className = "bg-job-top";
          const label = document.createElement("span"); label.className = "bg-job-label";
          label.textContent = JOB_LABEL_FALLBACK; // 실제 값은 entry 생성 직후 setJobLabel 이 정한다.
          // kind 배지(매니저/서브에이전트) — status 뱃지와 별개 축. 기본은 매니저 배지("🎖️ 매니저")를
          // 항상 표시하고, lifecycle 로 서브에이전트로 승격되면 아래에서 텍스트를 교체(.agent 가 색 전환).
          const kindBadge = document.createElement("span"); kindBadge.className = "bg-job-kind";
          kindBadge.textContent = AGENT_KIND_BADGE.worker;
          // 모델 티어 칩 — kind==="agent" 이고 modelTier 있을 때만(default 제외). kindBadge 옆에.
          const tierBadge = document.createElement("span"); tierBadge.className = "bg-job-tier"; tierBadge.style.display = "none";
          // 상대시간 — 머리줄 우측. "언제 일어났나"(경과시간과 다른 질문이라 같이 둔다).
          //  값은 tickElapsed 가 startTs 를 알게 된 뒤 채운다(카드 생성 시점엔 아직 모를 수 있다).
          const ago = document.createElement("span"); ago.className = "bg-job-ago";
          const st = document.createElement("span"); st.className = "bg-job-status";
          // 기본 상태 텍스트 — 활동(activity)으로만 생성된 카드(대시보드가 worker.started 를
          // 놓친 경우: 매니저 실행 중 새로고침 등)도 상태 뱃지가 비지 않게. 라이프사이클 이벤트
          // 오면 handleWorkerEvent 가 실제 상태로 갱신. entry.status 기본값("running")과 일치.
          st.textContent = BG_STATUS.running;
          // ★중지는 ⋯ 메뉴에만 있다 (2026-10-14 사용자: «잡카드 관련 메뉴는 ⋯ 안에 다»). 종전엔 머리줄에 ⏹ 버튼이 따로 있어
          //  같은 일을 하는 문이 둘이었고, 확인이 한쪽에만 있던 사고(10-09)도 그 두 문에서 났다. 메뉴는 danger 라 묻는다.
          const chev = document.createElement("span"); chev.className = "bg-job-chev"; chev.style.display = "none";
          // 실제 응답 모델 (2026-07-27) — tierBadge 는 *요청한* 티어(high/mid/low)이고 이건 그
          //  요청이 실제로 어느 모델로 실행됐나다. 둘이 갈리는 경우(폴백·쿨다운)를 보이게 하는 게
          //  목적이라 티어 바로 옆에 둔다 — "high 로 보냈는데 뭐가 답했나"가 한 줄에 보인다.
          const modelBadge = document.createElement("span");
          modelBadge.className = "bg-job-model"; modelBadge.style.display = "none";
          top.appendChild(label); top.appendChild(kindBadge); top.appendChild(tierBadge); top.appendChild(modelBadge); top.appendChild(ago); top.appendChild(st); top.appendChild(chev);
          const meta = document.createElement("div"); meta.className = "bg-job-meta";
          meta.textContent = (opts && opts.ts) || "";
          // ★원시 좌표는 **이름 배지가 없을 때만** 보인다 (2026-08-07 사용자 지적).
          //  이름이 붙었는데 `dashboard:05f08ea8-…` 를 나란히 두면 같은 정보를 두 번 말하면서
          //  긴 쪽이 카드를 밀어낸다. 좌표는 버리는 게 아니라 **툴팁으로** 내린다 — 진단할 땐
          //  여전히 필요하고(잡↔세션 대조), 평소엔 읽을 일이 없다.
          const rawTk = document.createElement("span");
          rawTk.className = "bg-job-rawtk";
          if (opts && opts.threadKey) {
            rawTk.textContent = " · " + opts.threadKey;
            rawTk.title = opts.threadKey;
          }
          meta.appendChild(rawTk);
          // 토큰 합계(2026-09-23) — 서버가 든 잡 전체 합계. 값이 올 때까지 숨긴다.
          // ★채팅 턴 비용과 **같은 요소**(`.turn-cost`)다 — 모양이 두 벌이면 갈린다.
          const usageEl = document.createElement("span");
          usageEl.className = "turn-cost bg-job-usage"; usageEl.style.display = "none";
          meta.appendChild(usageEl);
          // 컨텍스트 게이지 + 압축 횟수 — 누적 토큰과 다른 값이다(마지막 요청 하나의 점유율).
          const gauge = createGauge(document.createElement("button"), true);
          meta.appendChild(gauge.label);
          // ★"지금 무엇을 하는 중인가" (2026-08-24 사용자 신고: "새로고침하면 백그라운드
          //  매니저·에이전트의 뭘 진행중인지가 사라져"). 종전엔 이 정보가 SSE 스텝으로만
          //  왔는데, replay 창(50) 밖으로 밀린 긴 잡은 새로고침 뒤 영영 안 왔다 — 카드는
          //  하이드레이션으로 서는데 **속이 비었다.** 서버가 `/api/worker-jobs` 로 같이
          //  주므로(점검이 쓰는 것과 **같은 증거**) 여기 한 줄로 그린다.
          const doingEl = document.createElement("span");
          doingEl.className = "bg-job-doing";
          doingEl.style.display = "none";
          meta.appendChild(doingEl);
          // 할 일 목록(여러 줄) — 모델이 할 일을 적었을 때만(renderTodos).
          const todoEl = document.createElement("div");
          todoEl.className = "bg-job-todo";
          todoEl.style.display = "none";
          // 내부 알림은 상시 줄 대신 기존 접이식 상세에서만 확인한다(renderNotice).
          const noticeEl = document.createElement("div");
          noticeEl.className = "bg-job-notice";
          noticeEl.style.display = "none";
          // ★소속 세션 배지 (2026-08-06) — "이 잡을 어느 대화가 띄웠나". 종전엔 원시 좌표
          //  (`dashboard:1784…`)만 있어 사람이 읽을 수 없었고, 스코프 필터로 거를 수는 있어도
          //  전체를 볼 땐 구분이 안 됐다. 이름은 공유 해석기(서버 정본)에서 가져오고,
          //  ★모르면 **달지 않는다** — 없는 이름을 지어내지 않는다(채널 배지 사고와 같은 규칙).
          //  누르면 그 세션으로 이동(기존 job.jumpSession 재사용 — 우클릭 메뉴에만 있던 동작).
          const sessBadge = document.createElement("span");
          sessBadge.className = "bg-job-session"; sessBadge.style.display = "none";
          sessBadge.addEventListener("click", (e) => {
            e.stopPropagation();
            jumpToBgSession(entry && entry.ownerTk);
          });
          meta.appendChild(sessBadge);
          // «↖ 부모 매니저» — 매니저가 띄운 자식에만(updateParentBtn). 누르면 부모 카드로 간다:
          //  공통 «그 카드로»(revealBgCard)를 **펼치지 않고** 탄다(위젯 경로와 같다 — 부모 카드의 펼침 상태 보존).
          const parentBtn = document.createElement("button");
          parentBtn.type = "button";
          parentBtn.className = "bg-job-parent"; parentBtn.style.display = "none";
          parentBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            const pid = entry ? parentManagerId(jobId, entry.threadKey) : "";
            if (pid) revealBgCard(jobRevealTarget(pid));
          });
          meta.appendChild(parentBtn);
          // 항상 보이는 한 줄 작업 요약(이름 아래·1줄 truncate) — 같은 이름 서브 여러 개도 구분되게.
          // 전문은 펼침 영역(bg-job-task)에. task 없으면 숨김.
          const summary = document.createElement("div"); summary.className = "bg-job-summary"; summary.style.display = "none";
          // 진행 중 라이브 줄 — 경과시간 + 마지막 스텝(현재 작업). 펼치지 않아도 "지금 뭘 하나" 즉시.
          const live = document.createElement("div"); live.className = "bg-job-live";
          const elapsed = document.createElement("span"); elapsed.className = "bg-job-elapsed"; elapsed.textContent = "0s";
          const laststep = document.createElement("span"); laststep.className = "bg-job-laststep";
          live.appendChild(elapsed); live.appendChild(laststep);
          const err = document.createElement("div"); err.className = "bg-job-err"; err.style.display = "none";
          // 펼침 영역(open 시 표시): 작업 + 스텝 + 결과.
          const detail = document.createElement("div"); detail.className = "bg-job-detail";
          const task = document.createElement("div"); task.className = "bg-job-task"; task.style.display = "none";
          const steps = document.createElement("div"); steps.className = "bg-job-steps";
          const result = document.createElement("div"); result.className = "bg-job-result"; result.style.display = "none";
          detail.appendChild(task); detail.appendChild(noticeEl); detail.appendChild(steps); detail.appendChild(result);
          el.appendChild(top); el.appendChild(meta); el.appendChild(todoEl); el.appendChild(summary); el.appendChild(live); el.appendChild(err); el.appendChild(detail);
          // 텍스트 드래그는 접기로 안 친다(2026-09-10 적대 검토 P-4) — 이 머리줄엔
          // `user-select:none` 이 없어 라벨을 끌어 고를 수 있다.
          onToggleClick(top, () => { setJobOpen(jobId, entry); });
          // 최신=아래 삽입 + **래치** 팔로우. 위로 올려 과거 잡을 보는 중이면 존중한다
          // (yank 금지). ★여기서 «바닥 근처인가» 를 다시 재지 않는다 — 그게 P-1 이었다.
          //  래치는 사용자 스크롤만 끄고, 늦게 자라는 카드는 `bgCardRO` 가 다시 붙인다.
          bgGeometryChanged();
          bgList.appendChild(el); // 최신=아래(bgEmpty 는 size>0 면 숨김).
          bgObserveCard(el);
          bgPin();
          updateBgJump();
          entry = {
            el, labelEl: label, statusEl: st, chevEl: chev, taskEl: task, stepsEl: steps,
            sessBadgeEl: sessBadge, rawTkEl: rawTk, parentBtnEl: parentBtn,
            resultEl: result, errEl: err, kindBadgeEl: kindBadge,
            liveEl: live, elapsedEl: elapsed, agoEl: ago, lastStepEl: laststep, tierBadgeEl: tierBadge, summaryEl: summary,
            modelBadgeEl: modelBadge, modelSeen: "", // 실제 응답 모델(활동 이벤트에서 채움).
            gauge, // 컨텍스트 게이지 — 서버 `gauge` 와 `context.gauge` 이벤트가 채운다(context-gauge.js).
            usageEl, usage: null, // 토큰 합계(서버 `usage`) — setJobUsage 가 채운다.
            doingEl, // "지금 무엇을 하는 중" 한 줄(서버 activity).
            todoEl, // 할 일 «▾ 📋 2/5» — 누르면 항목 전부(모델이 적었을 때만). 펼침 상태는 entry.todoOpen.
            todos: null,
            noticeEl, notice: null, // 작업자 알림 «막힘» 줄 — mergeNotice 가 채운다.
            activity: null, // { lastActivityAt, inFlight:[{tool,since}] } — /api/worker-jobs.
            // ★경과시간 기준은 **서버가 준 잡 시작 시각**이다 (2026-08-20 적대 검토 C).
            //  종전엔 무조건 `Date.now()`(카드가 생긴 시각)라, 2시간째 자식을 기다리는
            //  매니저도 **새로고침하면 "0s"** 로 보였다. 서버는 `/worker-jobs` 로 `startedAt`
            //  을 이미 주고 있었는데 그 값을 **시각 표기에만** 쓰고 경과시간엔 안 썼다 —
            //  어제 같은 줄에서 시각 표기(epoch 원값)는 고치고 바로 옆 필드는 놓쳤다.
            //  ★옆 레인(`view-shells.js`)은 처음부터 `s.startedAt || Date.now()` 로 맞다.
            startTs:
              opts && typeof opts.startedAt === "number" ? opts.startedAt : Date.now(),
            // ★경합 가드용 **카드 생성 시각** — `startTs` 와 축이 다르다.
            //  하이드레이션 대조는 "이 fetch 이후에 생긴 카드는 대상이 아니다" 를 판정하는데,
            //  `startTs` 가 이제 (더 오래된) 잡 시작 시각이라 그걸 쓰면 fetch 뒤에 생긴 카드도
            //  대조 대상이 되어 **엉뚱하게 interrupted** 로 찍힌다. 두 질문이 다르므로 값도 둘이다.
            createdTs: Date.now(),
            lastStep: "", // 마지막 활동 라벨(문자열) — DOM 과 별개로 보관, 에이전트 뷰가 DOM 결합 없이 읽음.
            modelTier: "", // 서브에이전트 모델 티어(low/mid/high 등) — lifecycle payload.modelTier. 에이전트 뷰도 읽음.
            cwd: "", // 실행 폴더(cwd) — worker.started payload.cwd. 프로젝트 상세가 이걸로 필터/귀속.
            task: "", result: "", errorText: "", // 작업 지시/결과/에러 원문(문자열) — DOM 과 별개 보관. 에이전트 뷰가 한 줄 요약·펼침 상세에 읽음.
            expanded: false, // 에이전트 뷰 카드 펼침 상태(jobId 별) — 리렌더돼도 유지. 드로어는 .open 클래스로 별도 관리.
            label: "", hasLabel: false, // setJobLabel 이 정한다(아래). 빈 값 = 아직 이름 없음.
            status: "running", kind: "worker", stepCount: 0, hasTask: false, hasResult: false,
            threadKey: realSessionThreadKey(opts && opts.threadKey), // 잡 좌표 원본(부모 링크일 수 있음).
            // 서버가 환원한 원 세션(worker.* payload / GET /api/worker-jobs 의 ownerThreadKey).
            // 세션 스코프 판정의 1순위 근거 — 없으면 "" 로 두고 프런트 추측으로 폴백.
            ownerTk: opts && typeof opts.ownerThreadKey === "string" ? opts.ownerThreadKey : "",
            seenSteps: new Set(), // ★스텝 dedup — SSE replay(새로고침 재연결)가 같은 활동을 재전송해도 중복 append 방지.
            _cancelRequested: false, // 낙관 취소 요청 중(재클릭 방지) — cancelled:false/실패 시 되돌림.
          };
          setJobLabel(entry, opts && opts.label ? String(opts.label) : "");
          entry.el.classList.toggle("bg-in-scope", isBgInScope(entry.threadKey, entry.ownerTk));
          updateSessionBadge(entry);
          jobCards.set(jobId, entry);
          // ★원 세션을 **모르는 채로 태어난 카드는 서버에 묻는다** (2026-08-20 사용자 신고:
          //  "매니저가 사라졌는데 백그라운드 숫자는 2개").
          //  활동(llm.activity)이 lifecycle 보다 먼저 오면 카드는 잡 좌표(worker:<id>)만 들고
          //  태어난다. 그러면 스코프 판정이 프런트 추측으로 떨어지는데, 매니저는 자기 좌표가
          //  곧 자기 jobId 라 그 추측이 세션까지 못 간다 → **스코프 밖으로 숨는다.** 반면 헤더
          //  배지는 전역 집계라 계속 세므로 "숫자는 있는데 카드가 없다" 가 된다.
          //  하이드레이션은 로드·재연결 때만 돌아 그 사이 생긴 카드는 계속 미상으로 남았다.
          //  ★추측을 정교하게 만들지 않는다 — 서버가 아는 사실(ownerThreadKey)을 가져온다.
          if (entry.ownerTk === "") scheduleOwnerBackfill();
          // 컨텍스트메뉴 트리거 — kebab(top 우측) + 우클릭 + 롱프레스(카드류, 3경로 동일 메뉴).
          // ctxFn 은 매 호출 시 최신 entry 를 다시 읽어(jobCards.get) label/threadKey 드리프트 없음.
          const jobCtx = () => {
            const e = jobCards.get(jobId);
            return { type: "job", targetId: jobId, threadKey: e ? e.threadKey : "", label: (e && e.label) || jobId };
          };
          attachKebab(top, "job", jobCtx);
          attachContextMenu(el, "job", jobCtx);
          attachLongPress(el, "job", jobCtx);
          // 활동으로만 생성된 카드도 헤더 '백그라운드 N' 개수 뱃지·bgEmpty 를 즉시 반영
          // (기존엔 handleWorkerEvent 만 refreshBgBadge 호출 → 활동-only 카드는 개수 누락).
          refreshBgBadge();
        }
        // ★시작 시각은 서버 값이 언제 와도 이긴다 (2026-10-23 GPT 설계 검토). 활동(`handleWorkerActivity`)이 먼저 만든 카드는
        //  `startTs` 가 **화면 시각**이라, 뒤에 lifecycle·스냅샷이 서버 시작 시각을 실어 와도 그대로 남아 경과가 짧게 보였다
        //  (끝 시각을 서버 값으로 고정하면 `끝 − 시작` 이 음수 → «0s» 로 굳는다). `createdTs`(경합 가드)는 다른 축이라 그대로.
        if (opts && typeof opts.startedAt === "number" && entry.startTs !== opts.startedAt) entry.startTs = opts.startedAt;
        // 세션 스코프 threadKey 갱신(멱등) — 활동-선도 카드(worker:/agent: 의사값만 있던 카드)에
        // 나중에 lifecycle 이 진짜 원 세션 threadKey 를 실어 오면 반영. 이미 같으면 no-op.
        // ★자기 좌표는 덮지 않는다 (2026-10-26) — 활동이 실어 오는 `worker:`/`agent:<자기>` 가 라이프사이클이 세운
        //  부모 링크(`worker:<부모>`)·세션 키를 매 활동마다 지웠다(미니 DOM 재현). 자기 좌표는 환원하면 어차피 «미상» 이다.
        {
          const realTk = realSessionThreadKey(opts && opts.threadKey);
          if (realTk && entry.threadKey !== realTk && !isOwnJobCoord(jobId, realTk)) {
            entry.threadKey = realTk;
            entry.el.dataset.threadkey = realTk;
            entry.el.classList.toggle("bg-in-scope", isBgInScope(entry.threadKey, entry.ownerTk));
          }
        }
        // 서브에이전트 마킹(멱등) — lifecycle(kind:"agent")이 활동보다 먼저/나중 어느 쪽으로 와도
        // 카드를 서브로 승격. 배지 텍스트를 매니저→서브에이전트로 교체(.agent 클래스가 색 전환).
        // 매니저(kind 미지정/"worker")는 기본 매니저 배지 그대로 유지.
        if (opts && opts.kind === "agent" && entry.kind !== "agent") {
          entry.kind = "agent";
          entry.el.classList.add("agent");
          entry.kindBadgeEl.textContent = AGENT_KIND_BADGE.agent;
        }
        // 에이전트명 채우기 — 활동-선도 카드는 activity 시엔 agentName 이 없어 라벨이 "(작업)".
        // lifecycle 이 agentName 을 실어 오면(먼저든 나중이든) 라벨을 "🤖 <name>" 로. 이미 채웠으면 무영향.
        // ★제목이 있으면 **둘 다** 보인다 (2026-09-01 사용자 요청). 종전엔 라벨을 통째로
        //  "🤖 <name>" 로 덮어써서, `spawn_agent({label})` 로 제목을 줘도 카드엔 안 보였다
        //  — 그러면 deep 셋을 동시에 띄웠을 때 구분이 안 된다(그게 label 을 만든 이유다).
        //  제목이 곧 에이전트 이름이면(미지정 기본값) 한 번만 쓴다.
        if (entry.kind === "agent" && opts && opts.agentName) {
          const nm = String(opts.agentName);
          const title = typeof opts.label === "string" ? opts.label.trim() : "";
          const ai = kindIcon("agent") + " ";
          // ★이름 없이 띄운 즉석 서브에이전트(`subagent(<등급>)` — 서버 `agent-registry.ts` 의 `shownName`)는 제목만 보인다
          //  (2026-10-10 사용자: 등급은 옆 배지에 이미 있어 이름 칸이 같은 말을 한 번 더 했다). 제목이 없으면 그 이름이라도 보인다.
          //  ★서버 데이터(훅의 agent_name·통지 이름)는 그대로 둔다 — 화면 표시만의 판단이다.
          const adhoc = /^subagent\(.*\)$/.test(nm);
          const want = title !== "" && title !== nm ? (adhoc ? ai + title : ai + nm + " · " + title) : ai + nm;
          if (entry.label !== want) setJobLabel(entry, want);
        }
        // 모델 티어(멱등) — 매니저·서브 공통, modelTier 있을 때만. "default"/빈값은 표시 생략.
        // lifecycle 이 실어 오면(먼저/나중 무관) entry.modelTier 저장 + 드로어 칩 갱신. 에이전트 뷰는 renderAgentsView 가 읽음.
        if (opts && opts.modelTier != null && String(opts.modelTier).trim() !== "" && String(opts.modelTier).trim().toLowerCase() !== "default") {
          const tier = String(opts.modelTier).trim();
          entry.modelTier = tier;
          const show = tier !== "" && tier.toLowerCase() !== "default";
          if (entry.tierBadgeEl) {
            entry.tierBadgeEl.textContent = tier;
            entry.tierBadgeEl.dataset.tier = tier.toLowerCase();
            entry.tierBadgeEl.style.display = show ? "" : "none";
            // ★프로파일이 정한 색을 입힌다 (2026-08-24). CSS 엔 `low|mid|high` **세 이름만**
            //  적혀 있어서 사용자가 만든 프로파일(`gpt-high` 등)은 전부 회색이었다 —
            //  손으로 관리하는 목록의 전형적 결말([[feedback_hand_maintained_lists]]).
            //  색이 없으면 아무것도 안 한다 = 그 세 이름은 CSS 기본 그대로(회귀 0).
            if (typeof profileColorByName === "function") {
              paintProfileBadge(entry.tierBadgeEl, profileColorByName(tier));
            }
          }
        }
        // 원 세션 threadKey **지연 채움**(2026-07-26) — 활동-선도 카드는 생성 시 잡 좌표
        // (worker:<jobId>)뿐이라 threadKey 가 ""(소속 미상)로 남는데, isBgInScope 가 빈 값을
        // "모든 세션 소속"으로 취급해 **남의 세션 칩·배지에도 떴다**. lifecycle 이 원 세션을
        // 실어 오면 그때 확정한다(멱등 — 이미 있으면 무변).
        // ★승격 조건 (2026-07-27): 종전엔 `!entry.threadKey` 라 **좌표를 이미 들고 있으면
        //  진짜 세션 키가 와도 갱신되지 않았다**. 세션 키가 아닌 동안엔 계속 업그레이드한다.
        const incomingTk = realSessionThreadKey(opts && opts.threadKey);
        const isSessionKey = (t) => typeof t === "string" && t !== "" && !/^(?:worker|agent):/.test(t);
        if (incomingTk !== "" && !isOwnJobCoord(jobId, incomingTk) && !isSessionKey(entry.threadKey)) {
          entry.threadKey = incomingTk;
          entry.el.dataset.threadkey = incomingTk;
          entry.el.classList.toggle("bg-in-scope", isBgInScope(incomingTk, entry.ownerTk));
        }
        // 서버 환원 원 세션(멱등) — lifecycle SSE·부팅 하이드레이션 어느 쪽이 먼저 오든 확정.
        // 이게 오면 프런트 부모-체인 추측은 더 쓰지 않는다(authoritative 가 이김).
        {
          const ownTk = opts && typeof opts.ownerThreadKey === "string" ? opts.ownerThreadKey : "";
          if (ownTk !== "" && entry.ownerTk !== ownTk) {
            entry.ownerTk = ownTk;
            entry.el.classList.toggle("bg-in-scope", isBgInScope(entry.threadKey, ownTk));
          }
        }
        // 소속 세션 배지 — ownerTk 가 방금 왔거나, 세션 이름을 그동안 알게 됐을 수 있다
        // (`/api/sessions` 폴은 카드 생성과 무관하게 돈다). 멱등이라 매번 불러도 무해.
        updateSessionBadge(entry);
        // 실행 cwd(멱등) — worker.started 가 실어 옴. 프로젝트 상세가 이걸로 필터/귀속.
        if (opts && opts.cwd && !entry.cwd) entry.cwd = String(opts.cwd);
        if (opts && opts.label && !entry.hasLabel) setJobLabel(entry, String(opts.label));
        // 라벨 kind 접두 (2026-07-26) — 서브에이전트는 위에서 "🤖 <name>" 으로 쓰는데 매니저는
        // 접두가 없어 비대칭이었다. 매니저도 "🎖️ <작업>" 으로 맞춰, 드로어에 매니저·서브가 섞여
        // 있을 때 **이름만 보고** 구분되게 한다. 특히 모바일에선 kind 배지가 다음 줄로 wrap
        // 되므로(.bg-job-top flex-wrap) 라벨 접두가 사실상 유일한 구분 단서다.
        // 멱등 — 이미 붙었으면 재적용 0. agent 로 승격되면 위(agentName 분기)가 라벨을 통째
        // 교체하지만, agentName 없이 승격된 드문 경우엔 여기서 접두를 떼어 정합을 지킨다.
        if (entry.hasLabel) {
          const cur = entry.label;
          const next = withKindPrefix(entry.kind, cur);
          if (next !== cur) setJobLabel(entry, next);
        }
        if (opts && opts.task && !entry.hasTask) {
          entry.task = String(opts.task); // 원문 보관(에이전트 뷰가 읽음).
          // ★**잘린 값인지 기억한다** (2026-09-04). SSE 는 서버에서 500자로 자르고
          //  `GET /api/worker-jobs` 는 전문을 준다 — 같은 카드가 새로고침 전후로 길이가
          //  달라지던 원인이다. 잘렸으면 **펼칠 때** 원문을 받아 간다(아래 hydrateFullTask).
          entry.taskTruncated = !!(opts.taskTruncated);
          entry.taskEl.textContent = i18n("bg.task.full", { v: opts.task });
          entry.taskEl.style.display = ""; entry.hasTask = true;
          // 항상 보이는 한 줄 요약(이름 아래) — 접혀 있어도 무슨 작업인지 구분.
          entry.summaryEl.textContent = opts.task;
          entry.summaryEl.style.display = "";
          updateChev(entry);
        } else if (opts && opts.task && entry.hasTask && entry.taskTruncated
                   && !opts.taskTruncated) {
          // 스냅샷(REST)이 **전문**을 들고 왔다 — 잘린 값을 들고 있었으면 그것으로 승격한다.
          entry.task = String(opts.task);
          entry.taskEl.textContent = i18n("bg.task.full", { v: opts.task });
          entry.taskTruncated = false;
        }
        syncParentLinks(jobId); // 부모 링크·라벨이 방금 정해졌을 수 있다 — 자신과 자식 버튼을 맞춘다.
        return entry;
      };
      /**
       * 잡 토큰 합계를 카드에 — 채팅 턴과 **같은 포매터**(`usageSummary`)로 (2026-09-23).
       * ★합계는 서버(`worker-jobs.ts recordJobTurnUsage`)가 든다. 여기서 턴을 더하지 않는다 —
       *  새로고침하면 replay 창만큼만 남아 거짓 합계가 된다.
       * ★**단조**로 받는다: replay 가 흘린 옛 이벤트의 작은 합계가 새 합계를 덮지 않게.
       */
      const setJobUsage = (entry, u) => {
        if (!entry || !entry.usageEl || !u || typeof u !== "object") return;
        const turns = Number(u.turns) || 0;
        const reqs = Number(u.requests) || 0;
        const input = Number(u.inputTokens) || 0;
        const failed = Number(u.unreportedFailedAttempts) || 0;
        const cancelled = Number(u.unreportedCancelledAttempts) || 0; // 중지된 시도 — 사용량 미보고(실패와 따로 센다).
        const missingRequests = Number(u.unreportedRequests) || 0;
        const summary = u.summary;
        const executions = Number(summary?.executions) || 0;
        if (entry.usage && (Number(entry.usage.turns) || 0) > turns) return;
        if (entry.usage && (Number(entry.usage.unreportedFailedAttempts) || 0) > failed) return;
        if ((Number(entry.usage?.unreportedCancelledAttempts) || 0) > cancelled) return;
        if ((Number(entry.usage?.unreportedRequests) || 0) > missingRequests) return;
        if ((Number(entry.usage?.summary?.executions) || 0) > executions) return;
        entry.usage = u;
        // ★강도는 합계로 정하지 않는다(2026-12-13) — 합계는 요약 실행만으로도 생겨(`turns` 0) 강도가 없을 수 있어, 실시간 턴 시작이 붙인 강도를
        //  지웠다. 강도의 원천은 턴 경계(`applyJobEffort` — 실시간 `llm.turn_meta` · 서버 스냅샷 `effort`) 하나다.
        const summaryText = executions > 0 ? (summary.unreported === executions && !summary.inputTokens && !summary.outputTokens
          ? i18n("bg.usage.summaryUnknown", { n: summary.unreported }) : i18n("bg.usage.summary", {
          n: executions,
          input: fmtTokens(Number(summary.inputTokens) || 0),
          output: fmtTokens(Number(summary.outputTokens) || 0),
        }) + (summary.unreported > 0 ? i18n("bg.usage.summaryUnknown", { n: summary.unreported }) : "")) : "";
        if (input <= 0 && executions > 0) {
          entry.usageEl.textContent = summaryText +
            (failed > 0 ? " · " + i18n("bg.usage.failed", { n: failed }) : "") +
            (cancelled > 0 ? " · " + i18n("bg.usage.cancelled", { n: cancelled }) : "");
          entry.usageEl.title = entry.usageEl.textContent;
          entry.usageEl.style.display = "";
          return;
        }
        // ★실패 시도만 있고 사용량이 아직 0 이면 **아무것도 안 보인다** (2026-10-22 사용자: «굳이 "실패 시도 1회의 사용량 미확인" 뜨는거보다
        //  차라리 저때는 안나오는게 낫지»). 보일 숫자가 없을 때의 단독 안내는 소음이다. «0 으로 보이지 않기»(cb8a8c6b)는 그대로 — 안 보이는 것은 0 이라는 말이 아니다.
        //  사용량이 들어오면 아래 설명(head)에 «실패 시도 N회 미확인» 이 붙어 하한임을 말한다.
        if (input <= 0 || typeof usageSummary !== "function") return; // 미보고뿐 = 표시 안 함(거짓값 금지).
        const unrep = Number(u.unreportedTurns) || 0;
        const callsUnknown = Number(u.requestsUnknownTurns) || 0; // 토큰은 받았지만 모델 호출 수를 모르는 턴(외부 실행기).
        const cacheComplete = u.unreportedCacheTurns === 0 && unrep === 0 && failed === 0 && cancelled === 0 && missingRequests === 0;
        const s = usageSummary({
          input,
          cached: cacheComplete ? Number(u.cachedTokens) : undefined,
          output: Number(u.outputTokens) || 0,
          iters: callsUnknown > 0 ? 1 : reqs, // 모르는 턴이 섞이면 «N회» 를 말하지 않는다 — 설명에 «이상» 으로 적는다.
          head:
            (callsUnknown === 0
              ? i18n("bg.usage.title", { turns, requests: reqs, total: input.toLocaleString() })
              : reqs === 0
              ? i18n("bg.usage.titleCallsUnknown", { turns, total: input.toLocaleString() })
              : i18n("bg.usage.titleCallsAtLeast", { turns, requests: reqs, unknown: callsUnknown, total: input.toLocaleString() })) +
            (unrep > 0 ? i18n("bg.usage.unreported", { n: unrep }) : "") +
            (missingRequests > 0 ? i18n("bg.usage.requestsUnknown", { n: missingRequests }) : "") +
            (failed > 0 ? " · " + i18n("bg.usage.failed", { n: failed }) : "") +
            (cancelled > 0 ? " · " + i18n("bg.usage.cancelled", { n: cancelled }) : "") +
            (!cacheComplete ? i18n("bg.usage.cacheUnknown") : ""),
        });
        entry.usageEl.textContent = (executions > 0 ? i18n("bg.usage.main") : "") + s.text + (unrep > 0 || failed > 0 || cancelled > 0 || missingRequests > 0 ? "+" : "") + (summaryText ? " · " + summaryText : "");
        entry.usageEl.title = s.title + (summaryText ? " · " + summaryText : "");
        entry.usageEl.style.display = "";
      };
      // 진행 중 잡의 합계는 턴이 끝날 때마다 는다 — 그 신호(`llm.turn_done` on 잡 좌표)에
      // 서버 스냅샷을 다시 받는다(디바운스·멱등, 소유자 백필과 같은 경로).
      window.refreshJobUsageSoon = () => scheduleOwnerBackfill();
      // 잡 좌표의 시도가 **취소로** 끝났다 — 그 잡은 이미 종료 이벤트를 냈을 수 있어(`cancelJob` 은 종료를 먼저 알린다)
      //  진행 중 목록엔 없다. 그 잡 하나를 단건으로 다시 받아 합계만 반영한다(상태는 건드리지 않는다 · 옛 값은 `setJobUsage` 가 거른다).
      window.refreshJobUsageOf = (tk) => {
        const m = typeof tk === "string" ? /^(?:worker|agent):(.+)$/.exec(tk) : null;
        if (!m || !jobCards.has(m[1])) return;
        const jobId = m[1];
        fetch("/api/worker-jobs?jobId=" + encodeURIComponent(jobId))
          .then((r) => { if (!r.ok) throw new Error("http " + r.status); return r.json(); })
          .then((d) => { if (d && d.jobId === jobId && d.usage) setJobUsage(jobCards.get(jobId), d.usage); })
          .catch(() => { /* 미도달 — 재시도 없음. 이미 끝난 카드는 옛 합계로 남을 수 있다(스냅샷은 진행 중 잡만 주고 누락 대조도 running·interrupted 카드만 · 펼침은 사용량을 반영하지 않는다) */ });
      };

      const handleWorkerEvent = (p, ts) => {
        // (아래에서 entry 를 얻은 뒤 activity 를 반영한다 — ensureJobCard 가 먼저 필요.)
        if (!p.jobId) return;
        const status = p.status || "running";
        // ownerThreadKey = 서버가 환원한 원 세션(worker.* payload / GET /api/worker-jobs).
        // 세션 스코프 판정의 1순위 근거라 반드시 함께 넘긴다(빠뜨리면 프런트 추측으로 폴백).
        // ★페이로드를 **통째로** 넘긴다 (2026-08-20 재검토 F1). 종전엔 필드를 손으로
        //  골라 적었고, 그래서 서버가 보낸 `startedAt` 이 **여기서 조용히 버려졌다** —
        //  카드 생성 쪽을 "서버값을 쓰도록" 고쳐놓고도 값이 도착을 안 해 픽스가 통째로
        //  무동작이었다(소비자만 고치고 생산자를 안 봄). `ensureJobCard` 는 아는 키만
        //  읽으므로 여분 필드는 무해하고, 새 필드가 생기면 **저절로** 흘러간다.
        const entry = ensureJobCard(p.jobId, { ...p, ts });
        entry.stateVersion = (entry.stateVersion || 0) + 1;
        // 토큰 합계는 상태 단조 가드보다 **앞**에서 — 끝난 카드에 온 스냅샷도 반영해야 한다
        //  (합계 자체가 단조라 옛 값은 setJobUsage 가 거른다).
        if (p.usage) setJobUsage(entry, p.usage);
        if (p.gauge) entry.gauge.offer(p.gauge); // 순서는 (epoch, seq) 가 거른다 — 끝난 카드에도 확정값이 온다.
        entry.gauge.offer(lateGauges.get(p.jobId)); // 종료 뒤 바로잡힌 값을 목록이 먼저 줬다
        if (p.effort && typeof p.effort === "object") applyJobEffort(entry, p.effort.model, p.effort.reasoning, p.effort.at);
        // 서버가 실어 준 할 일(하이드레이션 경로). 값이 없으면 **덮지 않는다** — SSE 로 이미 채워진 것을 빈 값으로 지우면
        //  새로고침만 못해진다. («지금 무엇을 하는 중» 한 줄은 상태가 정해진 **뒤**에 반영한다 — 아래.)
        if (p.activity && typeof p.activity === "object" && Array.isArray(p.activity.todos)) {
          entry.todos = p.activity.todos;
          renderTodos(entry);
        }
        // 작업자 알림 — 목록 응답(`activity.notice`)으로 새로고침 뒤에도 같은 줄(답 확정 전·후 둘 다).
        if (p.activity && typeof p.activity === "object" && p.activity.notice) mergeNotice(entry, p.activity.notice);
        // ★잡 상태는 **단조**다 — running → 종료, 되돌아가지 않는다 (2026-07-28).
        //  종전엔 마지막 이벤트가 무조건 이겨서, 재연결 replay 가 흘린 옛 worker.started 가
        //  이미 끝난 카드를 **다시 "진행 중"으로 되돌렸고** 그 뒤로 갱신할 이벤트가 없어
        //  영원히 진행 중으로 남았다(사용자 신고). 오늘 채팅 순서에서 고친 것과 같은 뿌리 —
        //  replay 를 최신 사실로 착각하는 것. 종료는 되돌릴 수 없는 사실이므로 sticky 로 둔다.
        //  ★단, `interrupted` 는 예외다 (2026-08-20 사용자 신고: "매니저가 에이전트보다 먼저
        //   사라졌다"). 그건 **서버가 관측한 사실이 아니라 클라이언트의 추측**이다 —
        //   하이드레이션 응답에 그 잡이 안 보이더라는 것뿐이고, 그 부재는 경합·지연으로도
        //   생긴다. 추측을 sticky 로 두면 **그 뒤 서버가 "running" 이라 해도 거부**하게 되어
        //   카드가 영영 안 돌아온다(진행중 필터에 숨고, 상한 축출 대상이 되어 아예 사라진다).
        //   서버가 준 사실(`fromServer`)은 추측을 덮을 수 있어야 한다 — 권위가 이긴다.
        const clientGuess = entry.status === "interrupted";
        if (
          TERMINAL_JOB_STATUS.has(entry.status) &&
          status === "running" &&
          !(clientGuess && p && p.fromServer === true)
        ) {
          return entry;
        }
        entry.status = status;
        // ★상태 클래스는 **정의점에서 파생**한다 — 손으로 적으면 빠진다(실제로 `interrupted`
        //  가 빠져 있어, 되살아난 카드에 `interrupted running` 이 함께 남았다).
        entry.el.classList.remove("running", ...TERMINAL_JOB_STATUS);
        entry.el.classList.add(status); // open/has-detail 보존.
        if (status !== "running") entry._cancelRequested = false; // 종료됐으면 낙관 플래그 리셋(멱등).
        entry.statusEl.textContent = BG_STATUS[status] || status;
        // ★끝 시각은 **여기 한 곳**에서 정한다 (2026-10-23 «완료 시간 고정»). 서버가 준 `finishedAt` 이 언제 와도 이기고,
        //  모르면(부팅 복구의 중단·옛 페이로드) 처음 끝난 걸 본 때로 멈춘다(종전 동작 그대로). 다시 돌면 지운다.
        //  ★종전엔 «처음 본 때» 뿐이라 새로고침·replay 로 받은 끝난 카드가 **받은 시각까지** 늘어난 값으로 굳었고,
        //   에이전트 뷰·프로젝트 상세(`buildAgentCard`)는 끝난 카드도 다시 그릴 때마다 자랐다.
        if (status === "running") entry.endTs = undefined;
        else if (typeof p.finishedAt === "number") entry.endTs = p.finishedAt;
        else if (typeof entry.endTs !== "number") entry.endTs = Date.now();
        // 잡 종료 시 경과시간 최종 확정(틱은 running 만 갱신 → 여기서 마지막 값 고정).
        if (status !== "running" && entry.elapsedEl) {
          entry.elapsedEl.textContent = fmtElapsed(jobElapsedMs(entry, Date.now()));
        }
        // ★잡이 끝나면 스텝의 진행 표식도 끈다 — 끝 이벤트를 못 받은 도구(취소·재시작·SSE
        //  끊김)가 죽은 잡 안에서 영원히 카운트업하는 것을 막는다. 이게 없으면 위 유령이
        //  그대로 재현된다(잡 상태는 끝났는데 그 안의 줄만 계속 돈다).
        if (status !== "running") clearAllStepsRunning(entry);
        if (status !== "running") closeGaugeDetailIn(entry.el); // 끝난 카드는 필터에 숨을 수 있다 — 상세만 떠 남지 않게
        // ★«지금 무엇을 하는 중» 한 줄은 **도는 카드에만** 산다 (2026-10-23 실측: 끝난 카드에 «· Bash 37s째» 가 멈춘 채 남고,
        //  새로고침하면 사라졌다 — 서버는 끝난 잡의 활동 증거를 버려 목록에 안 싣는다). 위 진행 표식과 같은 자리에서 끈다.
        //  ★단조 가드 **뒤**라야 한다 — 앞에 두면 늦게 온 옛 running 스냅샷이 끝난 카드에 그 줄을 되살린다(가드가 상태만 막았다).
        //  값이 없는 running 이벤트는 SSE 경로라 **덮지 않는다**(새로고침만 못해지지 않게 — 종전 규칙 그대로).
        if (status !== "running") entry.activity = null;
        else if (p.activity && typeof p.activity === "object") entry.activity = p.activity;
        renderDoing(entry);
        if ((status === "failed" || status === "cancelled") && p.error) {
          entry.errorText = String(p.error); // 원문 보관(에이전트 뷰 펼침 상세가 읽음).
          // ★잘림 메타는 **받은 값을 따른다** — SSE 이벤트엔 없어 null(요약으로 바뀐 본문과 짝이 맞는다), 재연결 복구(`recoverJobState`)가
          //  넘기는 서버 단건엔 있어 보존된다(2026-10-31 GPT R3 — 무조건 비우면 단건의 저장 상한 표기를 버렸다).
          entry.errorCapped = p.errorCapped || null;
          entry.errEl.textContent = p.error + storedCapNote(entry.errorCapped);
          entry.errEl.style.display = "";
        }
        if (status === "done" && p.result) {
          entry.result = String(p.result); // 원문 보관(에이전트 뷰 펼침 상세가 읽음).
          entry.resultCapped = p.resultCapped || null; // 위 오류 메타와 같은 규칙.
          entry.resultEl.textContent = i18n("bg.result.full", { v: p.result }) + storedCapNote(entry.resultCapped);
          entry.resultEl.style.display = ""; entry.hasResult = true; updateChev(entry);
        }
        capBgList();
        refreshBgBadge();
        syncSessionBgBadges(); // 세션 탭 진행 배지(백그라운드) 갱신.
        scheduleAgentsRender(); // 에이전트 메인 뷰가 열려 있으면 상태 전환 반영(throttle, 닫혀 있으면 no-op).
        scheduleProjectAgentsRender(); // 프로젝트 상세 열려 있으면 그 프로젝트 카드도 라이브 반영.
      };
      // Step3 — 백그라운드 잡 활동(threadKey=worker:<jobId> | agent:<jobId>)을 그 잡 카드 안
      // 스텝으로. true=처리됨 → 메인 채팅 로그로 안 샘(매니저·서브 동일 격리). 서브 규약(ADR
      // 2026-07-03): prefix 만 worker:→agent: 로 다르고 payload 구조 동형. agent: 로 온 활동은
      // 카드를 서브로 마킹(lifecycle 보다 활동이 먼저 도착해도 배지 표시).
      // 잡 카드 스텝 on-demand 펼침 — 기본은 컴팩트 한 줄(채팅 누수 차단 유지), diff/output 이
      // 있는 스텝만 ▸ affordance + 클릭 토글. 클릭 시 메인 채팅과 동일한 리치 블록(buildDiffBlock·
      // buildOutputBlock, 재사용)을 스텝 아래 append, 다시 클릭하면 제거. diff 는 스텝 시작 이벤트,
      // output 은 phase:end(annotateToolDuration)로 뒤늦게 도착하므로 데이터는 엘리먼트에 보관·지연 빌드.
      const toggleWorkerStepRich = (stepEl) => {
        const existing = stepEl.querySelectorAll(":scope > .act-diff, :scope > .act-io-break, :scope > .act-input, :scope > .act-output");
        if (existing.length && !stepEl.classList.contains("expanded")) { setStepOpen(stepEl, true); return; } // 머리로 하나씩 접어 둔 상태.
        if (existing.length) { // 이미 펼침 → 접기(리치 블록 제거).
          existing.forEach((n) => n.remove());
          stepEl.classList.remove("expanded", "has-io");
          delete stepEl.dataset.openAll;
          return;
        }
        // 접힘 → 펼침. 현재 보관된 최신 데이터로 리치 블록 빌드(output 이 나중에 온 경우도 반영).
        if (stepEl._diff && Array.isArray(stepEl._diff.lines)) stepEl.appendChild(buildDiffBlock(stepEl._diff));
        if (stepEl._input) appendInputBlock(stepEl, stepEl._input);
        if (stepEl._output || (stepEl._toolLabel === "Read" && stepEl._readComplete)) stepEl.appendChild(buildToolOutputBlock(stepEl._output, stepEl._readFile, stepEl._toolLabel));
        setStepOpen(stepEl, true);
      };
      const ensureStepExpandable = (stepEl) => {
        if (!stepEl) return;
        const hasRich = (stepEl._diff && Array.isArray(stepEl._diff.lines)) || stepEl._input || stepEl._output || (stepEl._toolLabel === "Read" && stepEl._readComplete);
        if (!hasRich || stepEl._expandable) return; // 리치 데이터 없거나 이미 배선됨 → no-op(멱등).
        stepEl._expandable = true;
        stepEl.classList.add("bg-step-rich");
        const caret = document.createElement("span");
        caret.className = "act-diff-caret bg-step-caret"; caret.textContent = "▸";
        stepEl.insertBefore(caret, stepEl.firstChild); // 아이콘 앞 작은 ▸ affordance.
        // ★여기가 제일 아팠다 — 스텝 줄은 diff·출력이 붙는 자리라 **정확히 복사하고 싶은
        //  텍스트**인데, 한 줄 안에서 끌어 고르면 손 놓는 순간 접혔다(적대 검토 P-4).
        onToggleClick(stepEl, (e) => { e.stopPropagation(); toggleWorkerStepRich(stepEl); });
      };

      // ── 부팅 하이드레이션 — 실행 중 잡을 서버(GET /api/worker-jobs = in-memory listJobs)에서
      // 받아 카드 복원. 긴 매니저의 worker.started SSE 가 replay 창(50) 밖으로 밀리면 새로고침 시
      // activity-only 카드라 라벨이 "(작업)"으로 뜨던 문제를 label·kind·task 복원으로 해소.
      // handleWorkerEvent 재사용(멱등 ensureJobCard — SSE 와 중복돼도 같은 jobId=같은 카드).
      // 원 세션 미상 카드를 위한 **디바운스 백필** — 카드가 연달아 생겨도 fetch 는 1회.
      //  하이드레이션과 같은 경로를 쓴다(서버 진실 단일 소스, 중복 구현 0).
      let ownerBackfillTimer = null;
      const scheduleOwnerBackfill = () => {
        if (ownerBackfillTimer !== null) return;
        ownerBackfillTimer = setTimeout(() => {
          ownerBackfillTimer = null;
          hydrateActiveJobs();
        }, 1200);
      };
      const hydrateActiveJobs = () => {
        // ★서버가 주는 건 "지금 도는 잡" 전량이므로, 하이드레이션은 **복원 + 대조** 두 일을 한다.
        //  대조가 없으면: 잡이 끝났는데 그 worker.done 이 replay 창 밖으로 밀린 경우(긴 잡·
        //  오래 끊긴 연결) 카드가 영원히 "진행 중"으로 남는다 — 갱신해 줄 이벤트가 더는 없다.
        //  목록에서 빠진 카드는 단건으로 정확한 상태를 확인한다. 부재만으로 종료를 단정하지 않는다.
        const startedAt = Date.now();
        return fetch("/api/worker-jobs" + cardGaugesQuery()).then((r) => r.json()).then((d) => {
          applyJobsSnapshot(d, startedAt);
          return d;
        }).catch(() => { /* 미도달 — SSE 로 채워짐 */ });
      };

      /**
       * 받은 스냅샷을 화면에 반영한다 — **받아오는 일과 가른다**(2026-08-28, 증분 5b).
       *
       * ★가르는 이유: `resource-store` 가 스냅샷 요청을 소유해야 **합치기**(도는 중이면 합류)가
       *  성립한다. 반영만 함수로 빼면 두 곳이 각자 fetch 하지 않고 한 곳이 받아 여기로 넘긴다.
       */
      // 같은 카드의 중복 조회는 합친다. 실패는 상태를 지어내지 않고 다음 재접속 때 재시도.
      const recoveringJobs = new Set();
      const recoverJobState = (jobId, entry) => {
        if (recoveringJobs.has(jobId)) return;
        recoveringJobs.add(jobId);
        const version = entry.stateVersion || 0;
        return fetch("/api/worker-jobs?jobId=" + encodeURIComponent(jobId))
          .then((r) => { if (!r.ok) throw new Error("Job state lookup failed"); return r.json(); })
          .then((p) => {
            // 조회 사이 SSE/스냅샷이 갱신한 카드나 교체된 카드에는 옛 응답을 적용하지 않는다.
            if (jobCards.get(jobId) !== entry || (entry.stateVersion || 0) !== version) return;
            if (!p || p.jobId !== jobId) return;
            if (p.status === undefined) {
              handleWorkerEvent({ jobId, status: "interrupted" }, fmtTime(Date.now()));
            } else if (p.status === "running" || TERMINAL_JOB_STATUS.has(p.status)) {
              handleWorkerEvent({ ...p, fromServer: true }, fmtTime(p.finishedAt || Date.now()));
            }
            // 서버가 답했다 — 이 카드가 **그 뒤로 안 바뀌었으면** 다시 묻지 않는다(2026-09-26 적대
            //  검토: 스냅샷은 어느 잡이든 턴이 끝날 때마다 돌아, 서버도 모르는 «중단됨» 카드마다 매번
            //  단건 GET 이 나갔다). 새 이벤트가 오면 stateVersion 이 바뀌어 다시 대상이 된다.
            entry.recoverSettledAt = entry.stateVersion || 0;
          }).catch(() => {}).finally(() => recoveringJobs.delete(jobId));
      };

      const applyJobsSnapshot = (d, startedAt) => {
          if (!d || !Array.isArray(d.jobs)) return;
          noteGaugeEpoch(d.gaugeEpoch);
          noteLateGauges(d.lateGauges);
          const live = new Set();
          // ★★**서버는 최신 먼저 준다** (`worker-jobs.ts listJobs`: `b.startedAt - a.startedAt`).
          //  카드는 `appendChild` 로 쌓으므로 그대로 돌면 **먼저 온 최신이 맨 위**가 된다 —
          //  즉 새로고침하면 순서가 **정반대**다(2026-09-10 적대 검토 P-1).
          //  ★이게 정렬 반전의 **네 번째** 자리였다. 커밋은 «셋 더» 라고 적었고 회귀도 셋만
          //   셌는데, 하이드레이션이 목록에 없었다 — 손으로 센 목록이 또 하나 모자랐다
          //   ([[feedback_hand_maintained_lists]]).
          //  ★2차 피해가 더 나쁘다: `capBgList` 는 «앞 = 가장 오래된 것» 을 전제로 앞에서부터
          //   지우는데, 새로고침 뒤엔 앞이 **최신**이라 «방금 끝난 잡» 부터 지운다. 조용하다.
          //  라이브 삽입과 **같은 방향**으로 맞춘다(오래된 것 먼저 = 위).
          const jobsOldestFirst = [...d.jobs].sort(
            (a, b) => (a && a.startedAt ? a.startedAt : 0) - (b && b.startedAt ? b.startedAt : 0),
          );
          for (const j of jobsOldestFirst) {
            if (!j || !j.jobId) continue;
            live.add(j.jobId);
            // ★시각은 **포맷해서** 넘긴다 (2026-08-19). SSE 경로는 `fmtTime(ev.ts)` 를 주는데
            //  여기만 `Date.now()`(원값)를 줘서, 새로고침하면 그 카드만 `1787121377393` 같은
            //  숫자가 시각 자리에 떴다 — 같은 인자에 두 경로가 다른 타입을 넣고 있었다.
            //  그리고 "지금" 이 아니라 **그 잡이 시작한 시각**을 쓴다(서버가 준다).
            handleWorkerEvent(
              // ★`fromServer` — 이건 replay 가 아니라 **지금 서버가 아는 사실**이다.
              //  클라이언트가 추측으로 찍어둔 `interrupted` 를 덮을 자격이 있다.
              { ...j, status: j.status || "running", fromServer: true },
              fmtTime(typeof j.startedAt === "number" ? j.startedAt : Date.now()),
            );
          }
          for (const [jobId, e] of jobCards) {
            if (!["running", "interrupted"].includes(e.status) || live.has(jobId)) continue;
            // 이미 서버에 물어 «중단됨» 으로 정리된 카드는 그 뒤 변화가 없으면 건너뛴다(위 recoverJobState).
            if (e.status === "interrupted" && e.recoverSettledAt === (e.stateVersion || 0)) continue;
            // 이 fetch 이후에 생긴 카드는 대조 대상이 아니다(응답이 그 잡을 알 리 없다) — race 방지.
            if ((e.createdTs || e.startTs || 0) > startedAt) continue;
            recoverJobState(jobId, e);
          }
      };

      /**
       * ★**순서 판정을 `resource-store` 에 맡긴다** (2026-08-28, 증분 5b).
       *
       *  종전엔 SSE 이벤트를 무조건 반영하고, 그 부작용을 **뒤에서** 막았다: 끝난 카드를
       *  되살리는 replay 는 sticky 단조로, 놓친 `worker.done` 은 재연결 대조로, replay 창
       *  밖으로 밀린 긴 잡은 하이드레이션으로. 셋 다 **같은 병(순서를 모른다)의 다른 증상**
       *  이었다. 이제 규칙 하나가 앞에서 가른다:
       *
       *      apply      → 지금처럼 그린다
       *      ignore     → 버린다            (replay·중복 — sticky 가 하던 일)
       *      resnapshot → 스냅샷을 다시 받는다 (놓친 구간 — 대조가 하던 일)
       *
       * ★**렌더링은 한 줄도 안 바꾼다.** 문지기만 세운다 — 문제가 생기면 이 자리만 되돌린다.
       * ★스토어가 들고 있는 건 **좌표뿐**이고 카드 상태는 드로어 것이다. 데이터를 옮기면
       *  1,348줄을 다시 쓰는 일이 되고, 그건 이 증분이 하려는 게 아니다.
       */
      /**
       * 이벤트를 목록에 반영한다 — **순수하게**(입력을 안 바꾸고 새 배열을 낸다).
       *
       * ★스토어가 **데이터도** 들고 있어야 드로어 말고 다른 소비자(위젯)가 생긴다. 드로어의
       *  카드는 여전히 드로어 것이다 — 여기 있는 건 서버가 말한 사실의 사본이고, 규칙이
       *  걸러 준 것만 들어온다.
       * ★상한 50 — 잡은 계속 생기고 목록은 "지금 뭐 도는가" 를 보는 것이라 오래된 것을
       *  무한히 들 이유가 없다([[project_hotpath_bound_preserve_record]] — 핫 워킹셋만 바운드).
       *  ★기록이 아니다: 원본은 서버 잡 레지스트리와 `chat_log` 가 갖는다.
       *  ★**진행 중은 상한 밖이다** (2026-10-21 아스트라). 종전엔 상태와 무관하게 최근 50개만 남겨, 끝난 이벤트가 쌓이면 **오래 도는
       *   잡이 목록에서 밀렸다** — 위젯이 «돌고 있는 것을 다 보인다» 를 못 지켰다. 끝난 것만 50개로 자른다(셸 `capShellRegistry` 와 같은 규칙).
       */
      const JOB_ENDED_KEEP = 50;
      const applyJobEvent = (prev, p) => {
        const list = Array.isArray(prev) ? prev : [];
        if (!p || !p.jobId) return list;
        const next = list.filter((j) => j.jobId !== p.jobId);
        next.unshift({
          jobId: p.jobId,
          label: p.label,
          status: p.status || "running",
          kind: p.kind || "worker",
          agentName: p.agentName,
          startedAt: p.startedAt,
          ownerThreadKey: p.ownerThreadKey,
        });
        let ended = 0;
        return next.filter((j) => !TERMINAL_JOB_STATUS.has(j.status) || (ended += 1) <= JOB_ENDED_KEEP);
      };

      const workRes =
        typeof window.resourceStore === "object" && window.resourceStore !== null
          ? window.resourceStore.resource("running-work", () =>
              hydrateActiveJobs().then((d) => ({
                epoch: d && d.epoch,
                revision: d && d.revision,
                // ★스토어가 **목록도** 소유한다 — 그래야 드로어 말고 다른 소비자가 붙는다.
                //  드로어의 카드(렌더 상태)는 그대로 드로어 것이다.
                data: (d && d.jobs) || [],
              })),
            )
          : null;

      /**
       * SSE 가 부른다 — 이 이벤트를 그려도 되나.
       * ★스토어가 없거나(구버전 화면) 이벤트에 좌표가 없으면 **그대로 그린다** — 계약을
       *  모르는 발행자를 우리가 막아 세우면, 고장이 아니라 침묵이 된다(회귀 0).
       */
      window.gateWorkerEvent = (p) => {
        if (workRes === null || !p || typeof p.epoch !== "string") return "apply";
        const decision = workRes.handle(p, (prev) => applyJobEvent(prev, p));
        // ★**종료는 순서와 무관하게 반영한다** (2026-09-24, 싱크 레드팀 P2). 부팅 하이드레이션은
        //  스토어를 거치지 않아 스토어가 비어 있고(null), 그때 온 첫 `worker.done` 은
        //  `resnapshot` 으로 **버려졌다** — 이어 받은 진행 중 목록에 그 잡이 없으니 카드가
        //  «중단됨» 이 되고 완료·결과·토큰 합계가 사라졌다(매니저가 도는 중에 대시보드를 열면
        //  흔한 경로). 종료는 되돌릴 수 없는 사실이고 카드 상태는 단조라 먼저 반영해도 안전하다.
        //  스냅샷 재요청은 `handle` 이 이미 걸었다. `ignore`(이미 본 것)는 그대로 버린다.
        if (decision === "resnapshot" && TERMINAL_JOB_STATUS.has(p.status)) return "apply";
        return decision;
      };
      window.workerResourceState = () =>
        workRes === null ? null : { ...workRes.stats(), coord: workRes.state() };

      hydrateActiveJobs();
      // 재연결마다 다시 대조 — 끊겨 있는 동안 끝난 잡이 유령으로 남지 않게(활동.js 가 부름).
      window.reconcileBgJobs = hydrateActiveJobs;
      // 세션 이름은 `/api/sessions` 폴이 뒤늦게 알려준다(카드 생성과 무관한 주기). 그때
      // 한 번 훑어 배지를 채운다 — 끝난 잡은 더 이상 이벤트가 안 와서 스스로는 갱신되지 않는다.
      window.refreshBgSessionBadges = () => {
        for (const e of jobCards.values()) updateSessionBadge(e);
        if (typeof window.renderBgTimers === "function") window.renderBgTimers();
      };

      // 🛠 스킬 스텝 인식 (2026-07-14) — invoke_skill 도구 호출을 스킬 배지로 승격한다.
      // 스킬명은 공유 detail 빌더(_activity-detail.ts)가 `key=value, …` 로 실어 보낸
      // p.detail 에서 뽑는다 — 세 어댑터(claude/codex/openai) 가 같은 빌더를 써 포맷이
      // 동일하므로 LLM-agnostic(원칙 #2). 코어/어댑터는 스킬 개념을 모르는 채(generic
      // invoke_skill 도구)로 두고, "스킬"이라는 표현은 뷰에서만.
      //
      // ★**순서를 가정하지 않는다** (2026-08-24 사용자 신고: "프로젝트 전용 스킬이라
      //  그런가 배지에 물음표로 나올 때가 있네"). 종전엔 `name=([^,]*)$` — **끝 앵커**였고
      //  주석엔 *"path 지정 시 `path=…, name=<skill>`"* 이라 적혀 있었다. 그런데 빌더가
      //  2026-08-20 에 **식별자를 앞으로** 옮겼다(`spawn_agent` 요약에서 name 이 접히던 것을
      //  고치며 IDENTITY_KEYS 를 최우선으로). 그래서 실물은 `name=tech-radar, path=/Users/…`
      //  가 됐고, 끝 앵커는 **path 가 붙는 순간 전부 실패**했다 — 즉 `path` 를 넘기는
      //  프로젝트 전용 스킬은 항상 `?`. (실측 DB: `name=tech-radar, path=/Users/…` ·
      //  `name=news-digest, path=` — 빈 path 도 콤마를 만들어 똑같이 깨졌다.)
      //  ★부류: A(빌더 순서)를 바꾸고 A에 의존하던 B(이 파서)를 안 본 것. 여기 주석이
      //   그 낡은 순서를 **사실처럼** 적어두고 있어서 더 안 보였다.
      // 반환: {name} 이면 스킬 스텝, null 이면 일반 도구/활동(기존 렌더 그대로).
      function skillStepInfo(p) {
        if (!p || (p.kind && p.kind !== "tool") || p.label !== "invoke_skill") return null;
        const d = typeof p.detail === "string" ? p.detail : "";
        // 세그먼트 경계(문자열 앞 또는 ", ")에 붙은 첫 `name=` — 앞뒤 어디에 있든 잡는다.
        const m = d.match(/(?:^|,\s*)name=([^,]*)/);
        const name = m && m[1] ? m[1].trim() : "";
        return { name: name || "?" }; // 파싱 실패해도 스킬 스텝임은 배지로 확실히.
      }

      // 스텝 한 줄 append 공통 — 최신 스텝 팔로우 + 개수 + 셰브런. bounded(.bg-job-steps
      // max-height) 영역이라 append 전 바닥 근처였으면 append 후 바닥으로(최신 스텝 노출).
      // 위로 올려 과거 스텝을 읽는 중이면 존중(yank 금지) = 채팅 stickBottom 과 동형. 임계 24px.
      const appendJobStep = (entry, line) => {
        const stepsEl = entry.stepsEl;
        const nearBot = stepsEl.scrollHeight - stepsEl.scrollTop - stepsEl.clientHeight < 24;
        stepsEl.appendChild(line);
        entry.stepCount += 1;
        if (nearBot) stepsEl.scrollTop = stepsEl.scrollHeight;
        updateChev(entry);
      };

      // ── 매니저 스티어 스텝 (2026-08-05, ADR 2026-08-03-steer-observability) ──────────
      // 돌고 있는 매니저에 얹은 추가 지시를 그 잡 카드 타임라인에 쌓는다. ★이름(label)은
      // 건드리지 않는다 — 덮어쓰면 원래 의도가 사라진다. "무엇이 바뀌었나"는 타임라인이
      // 답할 일이고, 그래야 원래 의도와 변경이 **둘 다** 남는다.
      // 전달 못 된 시도(closed/absent)도 같은 자리에 남긴다 — 유실이야말로 사후에 봐야 할 값.
      const STEER_OUTCOME_NOTE = {
        closed: i18n("bg.steer.justFinished"),
        absent: i18n("bg.steer.failed"),
        "other-session": i18n("bg.steer.otherThread"),
        "no-target": i18n("bg.steer.notFound"),
      };
      const handleWorkerSteered = (p, ts) => {
        // 대상을 못 고른 시도(no-target)는 붙일 카드가 없다 — events 기록으로만 남는다
        // (사후 집계용). 카드를 지어내지 않는다(없는 잡을 만들면 그게 유령이다).
        if (!p.jobId) return;
        // 카드도 없고 라벨도 없으면 = 서버도 그 잡을 더는 모른다(프루닝된 옛 jobId 로의 스티어).
        // 여기서 카드를 만들면 "(작업)" 유령이 하나 생긴다 — 지어낼 근거가 없으면 그리지 않는다.
        if (!jobCards.has(p.jobId) && !p.label) return;
        const entry = ensureJobCard(p.jobId, { ...p, ts }); // 위와 같은 이유로 통째 전달.
        // dedup — SSE replay 가 같은 스티어를 재전송해도 한 줄만(활동 스텝 dedup 과 동형).
        // 스티어엔 어댑터 seq 가 없으므로 시각+원문으로 판정.
        const key = "steer␟" + (p.ts || ts || "") + "␟" + (p.message || "");
        if (entry.seenSteps.has(key)) return;
        entry.seenSteps.add(key);
        const line = document.createElement("div");
        line.className = "bg-step";
        const icon = document.createElement("span");
        icon.className = "bg-step-icon"; icon.textContent = "💬";
        const lab = document.createElement("span");
        // 소환자 작업(매니저)이 보낸 지시면 보낸 쪽을 밝힌다 — «지시 추가» 만 있으면 사용자가 보낸 것으로 읽힌다(2026-10-25).
        lab.className = "bg-step-label bg-steer";
        // 작업 쪽 글(`source:"job"` — 자식 결과·반송)은 지시가 아니다(2026-10-25 독립 검토): 반송은 «'X' 가 반영 못 하고 돌려줌»(보낸 쪽 `from` 과
        //  뜻을 겹치지 않는 칸), 그 밖의 작업 쪽 글(자식 결과)은 «결과 도착». 지시만 «지시 추가»/«'X' 의 지시».
        //  작업자 알림의 **배달**(자식 → 이 매니저, `noticeOf`)은 «'C' 의 알림» — 답 지시(`answersNoticeId`)는 지시 라벨 그대로다(설계 §18-8).
        lab.textContent = p.returnedByJobId
          ? i18n("bg.steer.returnedBy", { v: p.returnedByLabel || p.returnedByJobId })
          : p.noticeOf && typeof p.noticeOf === "object" ? i18n("bg.steer.notice", { v: p.noticeOf.label || p.noticeOf.jobId || "?" })
          : p.source === "job" ? i18n("bg.steer.result")
          : p.fromJobId ? i18n("bg.steer.addFrom", { v: p.fromLabel || p.fromJobId }) : i18n("bg.steer.add");
        line.appendChild(icon); line.appendChild(lab);
        if (p.message) {
          const d = document.createElement("span");
          d.className = "bg-step-detail"; d.textContent = p.message;
          line.appendChild(d);
        }
        const note = STEER_OUTCOME_NOTE[p.outcome];
        if (note) {
          const n = document.createElement("span");
          n.className = "bg-step-detail bg-steer-miss"; n.textContent = "(" + note + ")";
          line.appendChild(n);
        }
        appendJobStep(entry, line);
        scheduleAgentsRender(); // 에이전트 뷰가 열려 있으면 거기 단계 목록에도 반영(throttle).
        scheduleProjectAgentsRender();
      };

      /** 잡 좌표의 턴 시작 «모델 · 강도»(`llm.turn_meta`) — 긴 턴 하나로 도는 잡도 시작부터 강도가 보인다. 카드가 있을 때만. */
      const handleJobTurnMeta = (p, ts) => {
        const tk = p && typeof p.threadKey === "string" ? p.threadKey : "";
        const m = /^(?:worker|agent):(.+)$/.exec(tk);
        const entry = m ? jobCards.get(m[1]) : undefined;
        if (!entry) return;
        applyJobEffort(entry, p.model, p.reasoning, ts);
      };

      // ★dedup — SSE replay(새로고침 시 재연결) 가 버퍼 이벤트를 재전송하면 같은 매니저 스텝이
      // 매번 다시 append 돼 "무한 반복"처럼 보였다(2026-07-03 실측). 이미 그린 스텝이면 건너뛴다.
      // ★시각까지 본다(2026-12-30) — `seq` 는 턴마다 0부터라, 번호만 보면 여러 턴을 도는 작업의 둘째 턴이 통째로 버려졌다.
      //  재생과 서버 기록은 같은 시각을 싣는다. seq 가 없으면 label␟detail 로 폴백.
      const markStepSeen = (entry, p) => {
        const key = p.seq != null ? "s" + p.seq + "@" + (p.ts ?? "") : (p.label || "") + "␟" + (p.detail || "");
        if (entry.seenSteps.has(key)) return false;
        entry.seenSteps.add(key);
        return true;
      };

      /** 잡 카드의 스텝 한 줄 — 실시간과 복원(`hydrateJobSteps`)이 함께 쓴다. */
      const buildJobStepLine = (p) => {
        const line = document.createElement("div");
        line.className = "bg-step";
        line._toolLabel = p.label;
        line._readFile = p.file;
        if (p.label === "Read") wireReadToggle(line);
        if (p.seq != null) line.dataset.seq = String(p.seq); // #3 — phase:"end" 가 실행시간 붙일 앵커.
        const skill = skillStepInfo(p);
        const icon = document.createElement("span"); icon.className = "bg-step-icon";
        icon.textContent = skill ? "🛠" : (p.kind === "tool" ? "🔧" : "▶");
        const lab = document.createElement("span"); lab.className = skill ? "bg-step-label bg-skill" : "bg-step-label";
        lab.textContent = skill ? i18n("bg.step.skill", { name: skill.name }) : (p.label || p.kind || i18n("bg.activity"));
        line.appendChild(icon); line.appendChild(lab);
        // Read 는 경로 동작(복사·↗·⤢)이 detail 자리에 — 채팅 스텝과 같은 함수(virtualization.js `buildFileRefActions`, 2026-11-05).
        const fileRef = !skill && typeof buildFileRefActions === "function" ? buildFileRefActions(p.file) : null;
        if (p.detail && !skill && !fileRef) { // 스킬 스텝은 detail(=name=…)이 라벨과 중복 → 생략.
          const d = document.createElement("span"); d.className = "bg-step-detail";
          d.textContent = p.detail; line.appendChild(d);
        }
        if (fileRef) line.appendChild(fileRef);
        // ★상대시간 — "언제" (2026-08-24 사용자 요청: "몇분전·몇시간전이 걸린시간 옆에").
        //  실행시간(얼마나)만으론 긴 잡의 타임라인에서 그 스텝이 **언제 일** 이었는지 모른다.
        //  포매터는 잡 카드 머리와 **같은 것**(`fmtAgo`) — 두 벌이면 같은 시각을 다르게 부른다.
        //  ts 가 없으면 span 을 안 만든다(빈 자리를 지어내지 않는다).
        const stepTs = typeof p.ts === "number" ? p.ts : 0;
        if (stepTs > 0) {
          line.dataset.ts = String(stepTs);
          const a = document.createElement("span");
          a.className = "bg-step-ago"; a.textContent = fmtAgo(stepTs);
          line.appendChild(a);
        }
        // 리치 diff(Edit/Write)가 스텝 시작 payload 에 실려 오면 보관 + 펼침 affordance 배선.
        // 자동 펼치지 않음(기본 접힘) — 클릭 시에만 buildDiffBlock 으로 렌더.
        if (p.diff && Array.isArray(p.diff.lines)) line._diff = p.diff;
        if (hasInput(p)) line._input = p.input;
        ensureStepExpandable(line);
        return { line, skill };
      };

      /**
       * 새로고침한 카드의 단계 복원(2026-12-30) — 실시간 재생은 최근 50건뿐이라, 처음 펼칠 때 서버에 남은 단계를 한 번 받는다.
       *  이미 그린 줄은 다시 만들지 않고 시각 순서로 끼운다. 끝난 단계는 새 줄이든 있던 줄이든 실시간 끝과 **같은 함수**로 출력·실행시간을
       *  붙인다 — 끝 이벤트를 놓친 줄도 채워지고, 이미 붙은 줄은 그대로다.
       */
      const hydrateJobSteps = (jobId, entry) => {
        if (entry.stepsHydrated || !entry.stepsEl) return;
        entry.stepsHydrated = true;
        entry.endsWhileHydrating = [];
        const flushEnds = () => { // 미뤄 둔 끝 — 복원이 실패해도 그려 둔 줄엔 붙여야 한다.
          const late = entry.endsWhileHydrating || [];
          entry.endsWhileHydrating = null;
          for (const ap of late) annotateToolDuration(ap);
          if (entry.stepsStale) { entry.stepsStale = false; refreshJobSteps(jobId); }
        };
        fetch("/api/worker-jobs?steps=1&jobId=" + encodeURIComponent(jobId))
          .then((r) => { if (!r.ok) throw new Error("http " + r.status); return r.json(); })
          .then((d) => {
            if (!d || !Array.isArray(d.steps)) throw new Error("no steps"); // 서버가 못 읽었다 — «단계 없음» 이 아니다.
            const steps = d.steps;
            const late = entry.endsWhileHydrating;
            entry.endsWhileHydrating = null; // 아래 복원분은 미루지 않고 바로 붙인다.
            const box = entry.stepsEl;
            const nearBot = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
            const before = box.scrollHeight;
            let next = box.firstChild;
            let added = 0;
            for (const p of steps) {
              if (markStepSeen(entry, p)) {
                while (next && !(Number(next.dataset.ts) > p.ts)) next = next.nextSibling;
                box.insertBefore(buildJobStepLine(p).line, next);
                added += 1;
              }
              if (p.durationMs != null) annotateToolDuration(p); // `ts` 가 시작 시각이라 정확히 이 줄을 고른다.
            }
            if (d.stepsTruncated && !entry.stepsCutNoted) {
              entry.stepsCutNoted = true;
              const note = document.createElement("div");
              note.className = "bg-step bg-step-detail"; note.textContent = i18n("stream.truncated");
              box.insertBefore(note, box.firstChild);
            }
            entry.endsWhileHydrating = late;
            flushEnds();
            if (added === 0) return;
            entry.stepCount += added;
            // 읽던 자리를 지킨다 — 바닥이면 바닥, 아니면 위에 끼운 만큼 내린다.
            box.scrollTop = nearBot ? box.scrollHeight : box.scrollTop + (box.scrollHeight - before);
            updateChev(entry);
          })
          .catch(() => { entry.stepsHydrated = false; /* 다음 펼침에 재시도 */ flushEnds(); });
      };

      /** 이벤트 연결이 다시 섰다 — 끊긴 동안의 단계를 놓쳤을 수 있으니 다시 받는다(열려 있으면 지금, 아니면 다음 펼침에). 받는 중이면 그것이 끝난 뒤 한 번 더. */
      const refreshJobSteps = (only) => {
        for (const [jobId, entry] of jobCards) {
          if (only !== undefined && jobId !== only) continue;
          if (entry.endsWhileHydrating) { entry.stepsStale = true; continue; }
          entry.stepsHydrated = false;
          if (entry.el.classList.contains("open")) hydrateJobSteps(jobId, entry);
        }
      };
      window.refreshJobSteps = refreshJobSteps;

      const handleWorkerActivity = (p, ts) => {
        const tk = typeof p.threadKey === "string" ? p.threadKey : "";
        let jobId = null;
        let cardOpts = { ts, threadKey: tk };
        if (tk.indexOf("worker:") === 0) {
          jobId = tk.slice("worker:".length);
        } else if (tk.indexOf("agent:") === 0) {
          jobId = tk.slice("agent:".length);
          cardOpts.kind = "agent"; // 활동-선도 카드도 서브로 승격(agentName 은 lifecycle 이 채움).
        } else {
          return false;
        }
        const entry = ensureJobCard(jobId, cardOpts);
        // ★이 매니저·에이전트가 **지금** 무엇을 하는 중인지 카드 머리에 (2026-08-21 사용자 제안).
        //  스텝 목록은 접혀 있을 수 있어서, 펼치지 않고도 보이는 자리가 필요하다. 문구는
        //  메인 진행 표시와 **같은 판정**(util.js `doingText`)을 쓴다 — 두 벌이면 같은 상태를
        //  두 이름으로 부르게 된다. 끝난 잡은 안 건드린다(lifecycle 이 최종 상태를 쓴다).
        if (entry.statusEl && entry.status === "running" && !entry._cancelRequested) {
          entry.statusEl.textContent = BG_STATUS.running + " · " + doingText({ kind: p.kind, label: p.label });
        }
        // 실제 모델 — dedup(아래) *앞*에서 반영한다. 재전송된 스텝이라도 모델 정보는 유효하고,
        //  폴백이 늦은 스텝에서 일어나면 그 스텝이 dedup 에 걸려도 전환은 남아야 한다.
        //  ★턴 시작 정보(`applyJobEffort` — 요청 모델·전송 강도)가 있으면 활동의 모델로는 배지를 안 바꾼다 — 활동엔 SDK 가 보고한 식별자가
        //   실려 요청 별칭과 달라 강도가 떨어졌고, 재생된 옛 활동은 옛 턴의 모델로 되돌렸다(GPT D-R1 #3 · 통합 검토 D-1). 실제 모델 전환(폴백)은
        //   새 턴 시작이 알린다. 턴 시작 정보가 아직 없는 카드에서만 활동 모델을 대체 표시로 쓴다. 스텝 복원은 그대로.
        if (!(entry.effortAt > 0)) setJobModel(entry, p.model);
        if (!markStepSeen(entry, p)) return true;
        const { line, skill } = buildJobStepLine(p);
        // 이 스텝은 **방금 시작했다** — 추정이 아니라 관측이다. 끝(뱃지)이나 잡 종료가 끈다.
        if (p.kind === "tool" && typeof p.ts === "number" && p.ts > 0) markStepRunning(line, p.ts);
        appendJobStep(entry, line);
        // 진행 중 라이브 줄의 "마지막 스텝"(현재 무엇을 하는 중) 갱신 — 펼치지 않아도 보이게.
        {
          const lbl = skill ? i18n("bg.step.skillBadge", { name: skill.name }) : (p.label || p.kind || i18n("bg.activity"));
          // 내부 알림 원문은 상세 타임라인에만 둔다. 다른 도구의 현재 활동 상세는 그대로 표시한다.
          const showDetail = !skill && p.detail && !/^(?:mcp__.+__)?(?:notify_owner|request_owner_intervention)$/.test(p.label || "");
          entry.lastStep = showDetail ? lbl + " · " + p.detail : lbl;
          if (entry.lastStepEl) entry.lastStepEl.textContent = entry.lastStep;
        }
        updateChev(entry);
        scheduleAgentsRender(); // 에이전트 메인 뷰가 열려 있으면 라이브 반영(throttle, 닫혀 있으면 no-op).
        scheduleProjectAgentsRender(); // 프로젝트 상세 열려 있으면 현재 스텝까지 라이브 반영.
        return true;
      };

      // 경과시간 라이브 틱 — running 카드만 갱신(끝난 잡은 고정). 1s 주기, 저렴(카드 ≤ BG_MAX).
      // ★`fmtElapsed` 는 util.js 정본을 쓴다 (2026-08-21). 여기 사본이 있던 동안 다른 카드는
      //  이 포맷을 못 썼고, 그래서 상대시간을 붙일 때 두 번째 사본이 생길 뻔했다.
      const tickElapsed = () => {
        const now = Date.now();
        for (const e of jobCards.values()) {
          // 상대시간은 **끝난 카드도 늙는다** — running 만 갱신하는 경과시간과 다른 축이라
          //  같은 틱에서 따로 돌린다(분 단위라 1s 틱 안에서 대부분 no-op).
          if (e.agoEl && e.startTs) {
            const ago = fmtAgo(e.startTs);
            if (e.agoEl.textContent !== ago) e.agoEl.textContent = ago;
          }
          if (e.notice) renderNotice(e); // «막힘 · N분 전» 도 같은 시계로 늙는다(문자열이 같으면 no-op).
          // ★스텝 시각도 같은 시계에 얹는다(새 타이머 0). 두 축이 다르다:
          //  - `.bg-step-ago`(언제) — **끝난 카드도 늙는다**. 분 단위라 대부분 no-op(문자열 비교).
          //  - `.dur-badge.running`(지금 몇 초째) — 도는 도구만. 잡이 끝나면 표식이 걷힌다.
          if (e.stepsEl) {
            for (const el of e.stepsEl.querySelectorAll(".bg-step[data-ts]")) {
              const a = el.querySelector(":scope > .bg-step-ago");
              if (!a) continue;
              const t = fmtAgo(Number(el.dataset.ts));
              if (a.textContent !== t) a.textContent = t;
            }
            for (const el of e.stepsEl.querySelectorAll(".bg-step-running[data-runsince]")) {
              const b = el.querySelector(":scope > .dur-badge.running");
              if (b) b.textContent = "⏳ " + fmtElapsed(now - Number(el.dataset.runsince));
            }
          }
          if (e.status !== "running" || !e.elapsedEl) continue;
          e.elapsedEl.textContent = fmtElapsed(now - (e.startTs || now));
          // "3분째" 가 굳지 않게 같은 시계에 얹는다(새 타이머 0).
          if (e.activity) renderDoing(e, now);
        }
        // 에이전트 뷰가 열려 있으면 그쪽 running 카드 경과시간도 라이브로(별도 DOM ref).
        if (currentView === "agents") {
          for (const [jobId, e] of jobCards) {
            if (e.status !== "running") continue;
            const el = agentElapsedEls.get(jobId);
            if (el) el.textContent = fmtElapsed(now - (e.startTs || now));
          }
        }
        // 프로젝트 상세가 열려 있으면 그 카드들 경과도 라이브로(별도 DOM ref).
        if (projectAgentsBox) {
          for (const [jobId, e] of jobCards) {
            if (e.status !== "running") continue;
            const el = projectAgentElapsedEls.get(jobId);
            if (el) el.textContent = fmtElapsed(now - (e.startTs || now));
          }
        }
      };
      setInterval(tickElapsed, 1000);

      const applyFilter = (el) => {
        if (filterText !== "" && !(el.dataset.type || "").includes(filterText)) {
          el.style.display = "none";
        }
      };
