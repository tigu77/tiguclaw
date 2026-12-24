      // model-select.js — 채팅 컴포저 모델 프로파일 빠른선택 드롭다운(대화별 sticky).
      // ADR _workspace/model-dropdown_architect_contract.md §3. 지금 보는 대화에만
      // 적용되는 모델 프로파일을 고른다 — 전역 models.default·다른 대화 무영향.
      //
      // ★**서버 값이 정본이다** (2026-12-23). 화면이 기억하는 값으로 채우지 않는다 — 종전엔 첫 조회 전·실패 중·목록 밖 대화·
      //  새로 생긴 프로필·`/model` 직접 지정을 전부 «기본 (high)» 로 보여 줘서, 서버는 frontier 로 도는데 화면은 기본이었다.
      //  지금은 `GET /api/session-model?threadKey=` **한 응답**(이 대화의 선택 + 고를 수 있는 목록)으로만 그리고, 모르면 «확인 중» 이다.
      //  해석(직접 지정 > 대화 프로필 > 기본)은 서버가 한다 — 여기는 받은 이름을 보여 줄 뿐이다.
      //
      // 고르면 POST /api/set-session-profile{threadKey, profile:이름|""}. "" = 기본(상속)으로 되돌림.
      (() => {
        const sel = document.getElementById("chat-model-select");
        if (!sel) return;

        // 고를 수 없는 상태 줄(확인 중·직접 지정·없는 프로필)의 값. 서버가 이름을 trim 하므로 빈칸으로 시작하는 프로필은 고를 수 없다 = 안 겹친다.
        const STATUS = " status";
        const LOOKUP_TIMEOUT_MS = 8_000;
        const RETRY_MS = 3_000; // 잠깐 끊긴 것 — 곧 다시 묻는다.
        const RETRY_SLOW_MS = 30_000; // 계속 실패 — 천천히.
        const FAILS_TO_GIVE_UP = 3; // 이만큼 이어서 실패하면 «확인하지 못함» 으로 알린다.

        let profiles = null; // 마지막으로 받은 고를 수 있는 목록(대화와 무관). null = 아직 못 받음.
        let shownFor = null; // 드롭다운이 보여 주는 대화.
        let known = null; // 그 대화의 서버 값 { direct, profile, profileUnavailable }. null = 모름.
        let fails = 0;
        let asking = false; // `shownFor` 의 조회가 가는 중.
        let lookupSeq = 0; // 조회 번호 — 대화를 옮기거나 새로 고르면 올려, 그 전에 떠난 조회의 응답을 버린다.
        let retryTimer = null;
        let drawn = "";

        const timeoutSignal = (ms) =>
          typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? { signal: AbortSignal.timeout(ms) } : {};
        const activeThread = () => (typeof activeThreadKey === "string" && activeThreadKey !== "" ? activeThreadKey : null);

        /**
         * 가는 중인 선택 — 대화 → { picked, inFlight, chain, ok }.
         * ★요청을 **줄 세운다** (2026-10-10 아스트라 검토). 동시에 보내면 응답 순서가 곧 서버 적용 순서라는 보장이 없다. 줄을 세우면 서버 적용
         *  순서 = 고른 순서이고, 마지막 성공이 곧 서버 값이다.
         * ★화면은 **줄이 다 비었을 때** 서버 값으로 맞춘다 — 중간 실패로 되돌리면 아직 가는 중인 더 최신 선택을 지운다. 마지막 요청이 실패했으면
         *  (응답만 잃고 서버엔 적용됐을 수도 있다) 짐작하지 않고 다시 묻는다.
         */
        const writes = new Map();

        const render = () => {
          const write = writes.get(shownFor);
          const now = write ? { direct: null, profile: write.picked === "" ? null : write.picked, profileUnavailable: false } : known;
          const list = profiles || [];
          const defaultName = (list.find((p) => p.isDefault) || {}).name;
          const rows = [];
          let value = STATUS;
          if (now === null) {
            const gaveUp = fails >= FAILS_TO_GIVE_UP;
            rows.push({ value: STATUS, text: i18n(gaveUp ? "models.select.unknown" : "models.select.checking"), title: i18n(gaveUp ? "models.select.unknownHint" : "models.select.checkingHint") });
          } else if (now.direct !== null) {
            rows.push({ value: STATUS, text: i18n("models.select.direct", { name: now.direct.join(", ") }), title: i18n("models.select.directHint") });
          } else if (now.profileUnavailable) {
            rows.push({ value: STATUS, text: i18n("models.select.missing", { name: now.profile }), title: i18n("models.select.missingHint", { name: defaultName || "" }) });
          } else {
            value = now.profile === null ? "" : now.profile;
          }
          // "" = 상속(기본). 목록을 아직 못 받았으면 이름 없이 — 그래도 고를 수 있다.
          rows.push({ value: "", text: defaultName ? i18n("models.select.defaultWith", { name: defaultName }) : i18n("models.select.defaultPlain"), title: i18n("models.select.inherit") });
          for (const p of list) if (!p.isDefault) rows.push({ value: p.name, text: p.name, title: p.description || p.name });
          // 이 대화가 이름으로 고정해 둔 프로필이 지금은 기본이기도 하면 위 목록에 없다 — 이름 그대로 한 줄 더 둔다(상속과 다른 선택이다).
          if (!rows.some((r) => r.value === value)) rows.push({ value, text: value, title: value });
          // 같은 그림이면 다시 만들지 않는다 — 주기 조회가 펼쳐 둔 목록을 닫지 않게.
          const sig = JSON.stringify(rows);
          if (sig !== drawn) {
            drawn = sig;
            sel.innerHTML = "";
            for (const r of rows) {
              const o = document.createElement("option");
              o.value = r.value;
              o.textContent = r.text;
              o.title = r.title;
              if (r.value === STATUS) o.disabled = true;
              sel.appendChild(o);
            }
          }
          if (sel.value !== value) sel.value = value;
        };

        const lookup = async (tk) => {
          const mine = ++lookupSeq;
          asking = true;
          clearTimeout(retryTimer);
          let got = null;
          try {
            const r = await fetch("/api/session-model?threadKey=" + encodeURIComponent(tk), timeoutSignal(LOOKUP_TIMEOUT_MS));
            if (r.ok) got = await r.json();
          } catch {
            /* 아래에서 실패로 센다 */
          }
          if (mine !== lookupSeq) return; // 그 사이 대화를 옮겼거나 새로 골랐다 — 옛 값이다.
          asking = false;
          if (got && Array.isArray(got.profiles)) {
            profiles = got.profiles;
            known = { direct: Array.isArray(got.direct) ? got.direct : null, profile: typeof got.profile === "string" ? got.profile : null, profileUnavailable: got.profileUnavailable === true };
            fails = 0;
          } else {
            known = null; // 옛 값을 지금 값처럼 두지 않는다.
            fails += 1;
            retryTimer = setTimeout(sync, fails < FAILS_TO_GIVE_UP ? RETRY_MS : RETRY_SLOW_MS);
          }
          render();
        };

        /** 떠나 있는 조회를 버린다 — 그 응답은 지금 상태보다 옛것이다. */
        const dropLookup = () => {
          lookupSeq += 1;
          asking = false;
          clearTimeout(retryTimer);
        };

        // 지금 보는 대화로 맞추고 서버에 묻는다. tabs.js 가 대화를 열거나 옮길 때·주기 갱신 때 부른다(로드 순서-안전한 window 게시).
        const sync = () => {
          const tk = activeThread();
          if (tk === null) return;
          if (tk !== shownFor) {
            dropLookup();
            shownFor = tk;
            known = null;
            fails = 0;
          }
          render();
          // 고른 값을 보내는 중이면 묻지 않는다(적용 전 값이 온다) — 줄이 비면 맞춘다.
          if (!asking && !writes.has(tk)) void lookup(tk);
        };
        window.hydrateModelSelect = sync;

        const postProfile = async (tk, profile) => {
          try {
            // ★시한 — 요청이 줄을 서므로 하나가 매달리면 그 대화의 다음 선택이 전부 기다렸다(릴리스 검토 F2). 넘기면 실패로 보고 다음이 간다.
            const r = await fetch("/api/set-session-profile", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ threadKey: tk, profile }),
              ...timeoutSignal(15_000),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) {
              if (typeof showToast === "function")
                showToast(i18n("models.select.failed", { err: data.error || "HTTP " + r.status }), "bad");
              return false;
            }
            if (typeof showToast === "function")
              showToast(profile === "" ? i18n("models.select.default") : i18n("models.select.picked", { name: profile }), "good");
            return true;
          } catch {
            if (typeof showToast === "function") showToast(i18n("models.select.failedConn"), "bad");
            return false;
          }
        };
        sel.addEventListener("change", async () => {
          const profile = sel.value; // "" = 상속(기본).
          const tk = shownFor;
          if (tk === null || profile === STATUS) return;
          dropLookup(); // 고르기 전에 떠난 조회가 새 선택을 덮지 않게.
          const w = writes.get(tk) || { picked: profile, inFlight: 0, chain: Promise.resolve() };
          writes.set(tk, w);
          w.picked = profile;
          w.inFlight += 1;
          render();
          const mine = w.chain.then(() => postProfile(tk, profile));
          w.chain = mine;
          const ok = await mine;
          w.inFlight -= 1;
          if (w.inFlight > 0) return;
          writes.delete(tk);
          if (tk !== shownFor) return; // 다른 대화를 보고 있다 — 돌아오면 그때 묻는다.
          known = ok ? { direct: null, profile: profile === "" ? null : profile, profileUnavailable: false } : null;
          sync(); // 서버 값으로 다시 확인한다.
        });

        sync();
      })();
