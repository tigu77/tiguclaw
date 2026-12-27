      // ── 파일 첨부(#2) — 붙여넣기/드롭/파일선택 → base64 큐 → 전송 시 함께 POST. ──
      /**
       * **상한은 서버가 준다 — 여기에 숫자를 적지 않는다** (2026-09-15 정태님 신고).
       *
       * ★종전엔 개수 10개·파일당 10MiB 가 이 줄에 상수로 박혀 있었다. 서버 상한을
       *  20MB 로 올렸을 때 이 줄이 안 따라와, 화면이 10MB 초과를 **보내기도 전에** 거절했다.
       *  같은 계약이 네 곳(서버·텔레그램·여기·문구)에 살면 두 곳만 올라가는 일이 생긴다.
       * ★못 받으면 `null` 로 남긴다 = 고를 때는 **미리 막지 않는다**(모를 때 막는 것이 이번 사고의 형상이었다).
       *  ★단 보낼 때는 다르다(2026-12-13) — 첨부가 있으면 업로드가 시작되므로 한도를 다시 묻고, 그래도 모르면 보내지 않는다
       *   (글·첨부는 입력창에 그대로 — 아래 submit 의 재검사).
       */
      let attachLimits = null;
      let attachLimitsInFlight = null;
      /**
       * 상한을 **모르면 다시 묻는다** (2026-09-15 아스트라 지적).
       *
       * ★종전엔 부팅 때 한 번만 물었다. 그때 브리지가 잠깐 안 떠 있었으면 `attachLimits` 가
       *  **페이지가 살아 있는 내내 `null`** 로 남아, 화면이 영영 미리 안내를 못 했다.
       * ★동시 중복 요청은 안 만든다 — 진행 중이면 그 약속을 같이 기다린다.
       * ★그래도 **못 받으면 미리 막지 않는다**(서버가 판정한다). 재조회는 안내를 되살리는
       *  것이지 차단을 되살리는 게 아니다.
       */
      const ensureAttachLimits = () => {
        if (attachLimits) return Promise.resolve(attachLimits);
        if (!attachLimitsInFlight) {
          attachLimitsInFlight = fetch("/api/health")
            .then((r) => r.json())
            .then((h) => { attachLimits = attachLimitsFrom(h); return attachLimits; })
            .catch(() => null)
            .finally(() => { attachLimitsInFlight = null; });
        }
        return attachLimitsInFlight;
      };
      void ensureAttachLimits();
      // ★대용량 첨부(2026-12-12) — 큐 항목은 **파일 참조**다: [{file, filename, mimeType, bytes, previewUrl}].
      //  내용을 JS 로 읽지 않는다(고르는 순간 base64 로 읽던 것이 파일 크기의 1.33배 메모리였다). 바이트는 전송 때 조각으로 올린다(reply.js).
      //  `previewUrl` = 그 파일의 object URL(칩 썸네일·크게 보기·낙관 버블·열기 공용). 소유: 큐에 있는 동안 이 항목 → 보낸 뒤 상관 id 표(util.js).
      let pendingAttachments = [];
      // 썸네일 기준 — 서버가 준 inline 상한(`/health` 의 `attachment_bytes`). 이력 렌더(history-render.js, 먼저 로드)도 이걸 읽는다.
      window.attachInlinePreviewMax = () => (attachLimits ? attachLimits.fileBytes : null);
      const objectUrlOf = (f) => { try { return URL.createObjectURL(f); } catch { return null; } };
      const dropPreviewUrl = (a) => { if (a && a.previewUrl) { try { URL.revokeObjectURL(a.previewUrl); } catch { /* 이미 폐기 */ } } };
      const attachEl = document.getElementById("chat-attach");
      const fileInput = document.getElementById("chat-file");
      const attachBtn = document.getElementById("chat-attach-btn");
      // fmtBytes 는 util.js 로 옮겼다 — history-render.js 가 더 먼저 로드돼 쓴다(2026-07-31).
      // 컴포저 버튼이 «전송/정지» 중 무엇인지 정하려면 **지금 칠 말이 있나**를 알아야 하는데,
      // 그 사실은 여기(입력창·첨부 큐)만 안다. 사본을 만들지 않고 getter 를 내준다 —
      // 판정 자체는 axis1-options.js 의 `composerAction` 한 곳에 있다.
      window.composerHasDraft = () => input.value.trim() !== "" || pendingAttachments.length > 0;
      const repaintComposer = () => { if (typeof window.refreshComposerButton === "function") window.refreshComposerButton(); };
      input.addEventListener("input", repaintComposer);

      /**
       * **전송 전 사진 크게 보기** (2026-12-11 정태님 «전송 전에도 크게 볼 수 있게 해줘»).
       *
       * ★페이지 안 겹침 창이다 — 보낸 사진의 «새 탭 열기»(history-render.js) 를 쓰지 않는다. 대기 첨부는
       *  **메모리에만** 있어(아래 draft 주석: base64 는 영속 안 함) 새 탭으로 나간 사이 모바일이 이 페이지를
       *  버리면 첨부가 사라진다. 겉모양은 파일 보기(file-view.js)의 `fv-back`, 닫기는 ✕ · 아무 데나 누름 · Esc.
       *  사진은 화면에 맞춰 늘리거나 줄인다(작은 사진도 썸네일보다 크게) — 그래서 사진이 창을 거의 다 덮어
       *  «바깥만» 누르게 하면 닫을 자리가 없다. 보기 전용이라 잘못 닫혀도 잃는 것이 없다.
       * ★열려 있는 동안 키는 이 창의 것이다 — 뒤 화면 단축키(검색·메뉴·슬래시 등)로 번지지 않고, Tab 은 ✕ 에 머문다.
       *  브라우저 기본 동작은 막지 않는다(✕ 의 Enter/Space 가 그대로 누름이 된다).
       *  **창(window) 캡처**에서 받는다 — 문서 캡처는 먼저 열린 파일 보기(file-view.js)도 듣고 있어, 같은 자리면
       *  Esc 한 번에 둘 다 닫힌다(전파 중단은 같은 노드의 다른 처리기를 못 막는다 — GPT R2).
       * ★큐 항목의 object URL 을 그대로 그린다(2026-12-12 — base64 를 더 이상 들고 있지 않다) — 요청·업로드·모델 호출 0.
       *  입력창·첨부 큐는 건드리지 않는다.
       */
      let attViewRoot = null;
      let attViewItem = null;
      const attViewOnKey = (e) => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); closeAttachPreview(); }
        else if (e.key === "Tab") { e.preventDefault(); if (attViewRoot) attViewRoot.querySelector(".att-view-close").focus(); }
      };
      const closeAttachPreview = () => {
        if (attViewRoot === null) return;
        attViewRoot.remove();
        attViewRoot = null;
        window.removeEventListener("keydown", attViewOnKey, true);
        // 포커스는 **지금 그 사진의 단추**로 — 열어 둔 사이 칩이 다시 그려졌을 수 있다(전송 실패 복원·탭 전환).
        //  단추는 큐 순서대로 그려지므로 큐에서 위치를 찾는다. 사진이 큐에 없으면 첨부 단추(📎)로.
        const k = pendingAttachments.indexOf(attViewItem);
        attViewItem = null;
        const chip = k >= 0 ? attachEl.children[k] : null;
        const back = (chip && chip.querySelector(".att-open")) || attachBtn;
        if (back) back.focus();
      };
      const openAttachPreview = (a) => {
        closeAttachPreview();
        const root = document.createElement("div");
        root.className = "fv-back att-view";
        root.setAttribute("role", "dialog");
        root.setAttribute("aria-modal", "true");
        root.setAttribute("aria-label", a.filename);
        root.addEventListener("click", closeAttachPreview); // ✕ 누름도 여기로 올라온다.
        const img = document.createElement("img");
        img.className = "att-view-img";
        img.src = a.previewUrl;
        img.alt = a.filename;
        const close = document.createElement("button");
        close.type = "button";
        close.className = "fv-close att-view-close";
        close.textContent = "✕";
        close.setAttribute("aria-label", i18n("common.close"));
        root.append(img, close);
        document.body.appendChild(root);
        attViewRoot = root;
        attViewItem = a;
        window.addEventListener("keydown", attViewOnKey, true);
        close.focus();
      };

      const renderAttachChips = () => {
        attachEl.innerHTML = "";
        pendingAttachments.forEach((a, i) => {
          // 썸네일·크게 보기는 미리보기 주소가 있고 inline 상한 안인 사진만 — 큰 사진은 파일 카드(브라우저 디코드 메모리 보호).
          const isImg = (a.mimeType || "").startsWith("image/") && !!a.previewUrl && inlinePreviewAllowed(a.bytes, window.attachInlinePreviewMax());
          const chip = document.createElement("div");
          chip.className = "att-chip" + (isImg ? " att-img" : " att-file");
          chip.title = a.filename + " · " + fmtBytes(a.bytes);
          if (isImg) {
            // 이미지 = 실제 썸네일 미리보기(파일의 object URL). 누르면(클릭·탭·Enter/Space) 크게 본다 — 썸네일을 단추로 감싼다.
            //  ✕ 는 이 단추의 **형제**라 제거 누름이 크게 보기로 번지지 않는다. type="button" — 폼 제출이 아니다.
            const open = document.createElement("button");
            open.type = "button";
            open.className = "att-open";
            open.setAttribute("aria-label", i18n("chat.attach.view", { name: a.filename }));
            const img = document.createElement("img");
            img.className = "att-thumb";
            img.src = a.previewUrl;
            img.alt = a.filename;
            open.appendChild(img);
            open.addEventListener("click", () => openAttachPreview(a));
            chip.appendChild(open);
          } else {
            // 그 외 = 확장자 라벨 + 파일명 카드.
            const ic = document.createElement("div"); ic.className = "att-fileicon";
            ic.textContent = ((a.filename.split(".").pop() || "FILE").slice(0, 4)).toUpperCase();
            const nm = document.createElement("div"); nm.className = "att-fname"; nm.textContent = a.filename;
            chip.appendChild(ic); chip.appendChild(nm);
          }
          const x = document.createElement("button");
          x.type = "button"; x.className = "att-x"; x.textContent = "✕"; x.title = i18n("common.remove");
          // 칩 ✕ = 컴포저 단계 폐기 — 그 항목의 미리보기 주소도 버린다(요청 0).
          x.addEventListener("click", () => { const [gone] = pendingAttachments.splice(i, 1); dropPreviewUrl(gone); renderAttachChips(); });
          chip.appendChild(x);
          attachEl.appendChild(chip);
        });
        repaintComposer(); // 첨부만 있어도 «칠 말이 있다» — 그럼 이 버튼은 전송이다.
      };
      /**
       * 선택·드롭·붙여넣기 세 입구가 지나는 한 자리 — **요청 0** (2026-12-12 대용량 첨부 설계 §2-4).
       * ★한도는 캐시만 읽는다(모르면 미리 막지 않는다 — 서버가 판정한다). 다시 묻는 것은 부팅 때와 **전송 시작 때**다(아래 submit).
       * ★미리 거절은 조각 업로드 상한(staged)으로 — 판정 함수는 그대로(`attachRejection`), 넘기는 값만 `queueAttachLimits`.
       */
      const addFiles = (files) => {
        const lim = queueAttachLimits(attachLimits);
        let added = 0;
        for (const f of files) {
          // ★빈 파일은 이 파일만 알리고 뺀다(2026-12-13 ③) — 서버 업로드 생성은 0바이트를 400 으로 거절해 메시지 전체가 실패·복원을 되풀이했다.
          //  종전 inline 경로도 빈 파일은 건너뛰었다(`attachments.ts`). 다른 첨부와 글은 그대로 간다.
          if (f.size === 0) { showToast(i18n("chat.attach.empty", { name: f.name || "file" }), "warn"); continue; }
          const queuedBytes = pendingAttachments.reduce((n, a) => n + (a.bytes || 0), 0);
          const why = attachRejection(pendingAttachments.length, queuedBytes, f.size, lim);
          if (why === "count") { showToast(i18n("chat.attach.max", { n: lim.count }), "warn"); break; }
          if (why === "size") { showToast(i18n("chat.attach.tooBig", { name: f.name, limit: fmtBytes(lim.fileBytes) }), "warn"); continue; }
          if (why === "total") { showToast(i18n("chat.attach.totalTooBig", { name: f.name, limit: fmtBytes(lim.totalBytes) }), "warn"); continue; }
          const previewUrl = objectUrlOf(f);
          pendingAttachments.push({ file: f, filename: f.name || "file", mimeType: f.type || "application/octet-stream", bytes: f.size, ...(previewUrl ? { previewUrl } : {}) });
          added += 1;
        }
        renderAttachChips();
        // 새로 붙은 것이 있을 때만 알린다(전부 거절·읽기 실패면 안내 토스트뿐) — 펼칠지는 접기 쪽(mobile-nav.js)이 정한다.
        //  복원(탭 전환·전송 실패)·제거는 `renderAttachChips` 만 부르므로 여기를 지나지 않는다.
        if (added > 0 && typeof window.composerInfoAdded === "function") window.composerInfoAdded();
      };
      attachBtn.addEventListener("click", () => fileInput.click());
      fileInput.addEventListener("change", () => { if (fileInput.files && fileInput.files.length) addFiles([...fileInput.files]); fileInput.value = ""; });
      // 붙여넣기 — 클립보드에 파일(이미지 등)이 있으면 첨부. 텍스트 붙여넣기는 기본 동작 유지.
      input.addEventListener("paste", (e) => {
        const files = e.clipboardData && e.clipboardData.files ? [...e.clipboardData.files] : [];
        if (files.length) { e.preventDefault(); addFiles(files); }
      });
      // 드래그&드롭 — 채팅 패널(#right) 어디든. Files 타입일 때만 가로챈다.
      const dropZone = document.getElementById("right") || document.getElementById("chat");
      const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
      const clearDragOver = () => dropZone.classList.remove("drag-over");
      dropZone.addEventListener("dragover", (e) => { if (hasFiles(e)) { e.preventDefault(); dropZone.classList.add("drag-over"); } });
      // ★relatedTarget = 드래그가 *들어가는* 요소. dropZone 밖(또는 null=창 밖)으로 나갈 때만
      // 해제. 기존 `e.target === dropZone` 는 자식 요소 위로 나가면 안 떠서 점선이 stuck 됐다.
      dropZone.addEventListener("dragleave", (e) => {
        if (!e.relatedTarget || !dropZone.contains(e.relatedTarget)) clearDragOver();
      });
      dropZone.addEventListener("drop", (e) => {
        clearDragOver();
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) { e.preventDefault(); addFiles([...e.dataTransfer.files]); }
      });
      // 안전망 — 드래그 취소(Esc)·dropZone 밖 드롭·창 밖 종료 등 dragleave 가 안 오는 경우에도
      // stuck 점선을 확실히 해제(전역 drop/dragend).
      window.addEventListener("drop", clearDragOver);
      window.addEventListener("dragend", clearDragOver);

      // ⏹ 정지 — 버튼이 정지 모드면 누르는 것은 «진행 중 턴 중단» 이다. 사용자가 `/stop` 을
      // 친 것과 **똑같은 경로**로 보낸다(새 API·새 판단 0). `/stop` 은 아웃오브밴드라
      // 직렬 큐를 안 타고 그 스레드의 턴을 곧장 abort 한다. 실제 종료 반영은 SSE(turn_done)
      // 가 하고, 그때 `paintComposerButton` 이 버튼을 전송으로 되돌린다.
      // ★제출(submit)이 아니라 **버튼 누름(click)** 에서만 한다 (2026-10-05) — 정지 모드의 버튼은 type="button" 이라
      //  폼 제출이 이 버튼을 거치지 않는다. 그래서 폼 안 어디서 엔터를 쳐도(입력칸·모델 선택·채널 체크박스) 중지가 안 나간다.
      //  키보드로 버튼에 포커스를 두고 Enter/Space 를 누르는 것은 click 이라 그대로 된다.
      if (sendBtn) {
        sendBtn.addEventListener("click", async (e) => {
          if (sendBtn.dataset.mode !== "stop") return; // 전송 모드 = 제출 버튼의 기본 동작(아래 submit)
          e.preventDefault();
          sendBtn.dataset.stopping = "1";
          repaintComposer();
          await sendChatMessage("/stop", [], undefined);
        });
      }

      // 보내기 전에 첨부 묶음 전체를 다시 본다(①) — 막혔으면 이유를 알리고 `true`(입력창·첨부는 그대로 둔다 — 요청 0).
      const blockedBySendCheck = (why) => {
        if (!why) return false;
        if (why.why === "unknown") showToast(i18n("chat.attach.limitsUnknown"), "warn");
        else if (why.why === "count") showToast(i18n("chat.attach.sendTooMany", { n: why.limit }), "warn");
        else showToast(i18n("chat.attach.sendOverLimit", { name: why.name, limit: fmtBytes(why.limit) }), "warn");
        return true;
      };
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        let text = input.value.trim();
        if (text.length === 0 && pendingAttachments.length === 0) return;
        // ★**보낸 방을 지금 떠 둔다** (2026-09-15, 레드팀 O4). 복원 분기가 `activeThreadKey`
        //  를 «그때» 다시 읽으면, 보내는 사이 탭을 옮겼을 때 **A 의 글이 B 의 입력창에
        //  꽂히고 B 의 draft 로 저장된다** — 그대로 B 에 보낼 수도 있다. 컴포저는 탭이
        //  공유하고 draft 는 스레드별이라 생기는 어긋남이다.
        const sentFrom = activeThreadKey;
        const seenNextStarts = window.nextQueue?.mark(sentFrom);
        // ★입력창을 비우기 **전에** 첨부 묶음을 서버 한도로 다시 본다(2026-12-13 ①). 실패 복원이 넘친 채로 되돌린 묶음(예: 10개 + 새 1개)이
        //  그대로 올라가 생성 11회 뒤 거절·미회수가 됐다. 한도를 모르면(`null`) 통과로 읽지 않는다 — 기존 조회를 한 번 더 기다리고,
        //  그래도 모르거나 넘치면 보내지 않는다(요청 0 · 글·첨부는 입력창에 그대로).
        // ★한도를 다시 묻는 동안에도 누른 순서를 지킨다(③) — 같은 방의 줄 자리를 지금 잡고(그 사이 누른 선택지 답·글은 이 뒤에 선다),
        //  보내지 않고 끝나면 자리를 푼다. 보내면 그 자리를 `sendChatMessage` 에 넘긴다.
        let reservedLane = null;
        if (pendingAttachments.length > 0) {
          let why = queueRejection(pendingAttachments, queueAttachLimits(attachLimits));
          if (why && why.why === "unknown") {
            reservedLane = enterOrderLane(sentFrom);
            await ensureAttachLimits();
            // 기다리는 사이 탭을 옮겼으면 보내지 않는다 — 입력창은 이미 다른 방의 것이다(이 방의 글·첨부는 탭 전환이 그 방 draft 로 저장했다).
            if (activeThreadKey !== sentFrom) { reservedLane.done(); return; }
            text = input.value.trim(); // 기다리는 사이 고쳤거나 다른 전송이 먼저 비웠을 수 있다 — 지금 입력창이 보낼 것이다.
            if (text.length === 0 && pendingAttachments.length === 0) { reservedLane.done(); return; }
            why = pendingAttachments.length > 0 ? queueRejection(pendingAttachments, queueAttachLimits(attachLimits)) : null;
          }
          if (blockedBySendCheck(why)) { if (reservedLane) reservedLane.done(); return; }
        }
        // 큐 스냅샷 후 즉시 비움(전송 중 사용자가 새 첨부 추가 가능 — 다음 메시지로).
        const atts = pendingAttachments;
        pendingAttachments = [];
        renderAttachChips();
        input.value = "";
        growWrap.dataset.replicatedValue = ""; // 전송 후 복제 비워 한 줄 높이로 리셋.
        try { if (window.clearChatDraft) window.clearChatDraft(activeThreadKey); } catch {} // 전송했으니 이 탭 draft 비움.
        try { if (window.histReset) window.histReset(); } catch {} // 전송했으니 히스토리 커서도 밖으로.
        slashClose(); // 전송 시 슬래시 팝업 닫음(value 비움은 input 이벤트를 안 쏘므로 명시적으로).
        focusChatInput();
        // 전송했으면 이번 제안은 수명이 끝났다 — 다음 턴에 새로 온다.
        if (typeof window.clearChatSuggestion === "function") window.clearChatSuggestion();
        // 전송 = 최신을 보겠다는 의도 → 현재 스크롤 위치와 무관하게 하단으로 고정하고 이후
        // 응답도 따라가게 한다(stickBottom 재활성). 요구: "메시지 보내면 자동으로 끝까지 스크롤".
        stickBottom = true;
        scrollChatToNewest();
        // 답글 인용 — 특정 메시지에 답글 중이면 그 원문·좌표를 실어 전송 후 칩 비움.
        const reply = replyingTo ? { ...replyingTo } : undefined;
        clearReply();
        // 공용 전송 — "작업 중…" 표시 + 긴 턴 가짜 timeout 방지(답은 SSE). 비차단: 매니저
        // 발사 등을 기다리며 입력을 막지 않는다(전송 버튼 상시 활성 — 이어서 말 걸 수 있게).
        repaintComposer(); // 입력창을 비웠다 — 턴이 돌기 시작하면 이 버튼이 정지가 된다.
        // (한도는 위 재검사에서 이미 확인했다 — 모르면 다시 묻고 기다리되, 그 사이 탭을 옮겼으면 보내지 않는다(R1 결함 1의 그 위험).)
        // ★보낸 첨부의 미리보기 주소는 이제 **상관 id 표**가 소유한다(util.js) — 큐 항목·DOM 이 아니라.
        let sentCid = "";
        const sendOpts = {
          ...(seenNextStarts ? { seenNextStarts, mainInput: true } : {}),
          ...(atts.length > 0 ? { onCorrelation: (c) => { sentCid = c; registerSentObjectUrls(c, atts); } } : {}),
          ...(reservedLane ? { lane: reservedLane } : {}),
        };
        // 이 대화로 나갔고 거절되지 않은 전송 수 — 0 이면 아직 첫 전송 전이다(`persistDraftText`). 거절돼 글이 돌아오면 도로 뺀다.
        const sentTab = openTabs.find((t) => t.threadKey === sentFrom);
        if (sentTab) sentTab.sends = (sentTab.sends || 0) + 1;
        const sent = await sendChatMessage(text, atts, reply, undefined, Object.keys(sendOpts).length > 0 ? sendOpts : undefined);
        if (sentTab && sent && sent.restore === true) sentTab.sends -= 1;
        // 이 전송의 결과가 정해졌다 — 되돌리면 소유를 큐 항목으로 옮기고(폐기 안 함), 아니면 폐기한다(낙관 버블 DOM 유무와 무관, 멱등).
        if (sentCid) releaseSentObjectUrls(sentCid, { restore: !!(sent && sent.restore === true) });
        // ★**못 보냈으면 첨부를 되돌린다** (2026-09-15 아스트라 지적). 큐를 전송 전에 비우는
        //  건 «전송 중에도 새 첨부를 받으려고» 다(다음 메시지로). 그런데 서버가 거절하면
        //  붙인 파일이 **그냥 사라졌다** — 사용자는 다시 끌어다 놔야 하는 줄도 모른다.
        // ★그 사이 사용자가 새로 붙였을 수 있으므로 **앞에 되돌리고**, 개수 상한은 지킨다
        //  (되돌리다 상한을 넘기면 그게 또 조용한 손실이다).
        // ★판정은 `sendRejectionAction` 한 곳이다 — 여기서 `ok` 를 다시 해석하지 않는다.
        //  «전송 성공이 아니다»(ok:false)와 «서버가 안 받았다»(restore)는 다른 사실이고,
        //  종전엔 그 둘이 한 조건에 묶여 **504(=아직 진행 중)에도 보낸 글이 입력창으로
        //  되돌아왔다**(정태님 신고 2회). 되돌릴지는 `restore` 만 본다.
        if (sent && sent.restore === true) {
          // ★**텍스트도 같이 되돌린다** (2026-09-15 2차 정정, 아스트라 지적). 첫 판은
          //  첨부만 되돌렸다 — 413 을 맞으면 **쓴 글이 그대로 사라졌다.** 되돌릴 것은
          //  «이 전송에 실린 것» 전부다.
          // ★**기다리는 동안 새로 친 글을 덮지 않는다** — 입력창이 비어 있을 때만 되돌리고,
          //  아니면 앞에 이어 붙인다(사용자가 친 것이 더 최신이므로 뒤에 둔다).
          if (atts.length > 0 && sentFrom === activeThreadKey) {
            // ★**자르지 않는다** (2026-09-16 아스트라 P2). 종전엔 `.slice(0, cap)` 이었는데,
            //  되돌릴 것이 상한을 채우면 **기다리는 동안 새로 붙인 파일이 조용히 사라졌다** —
            //  바로 위 주석이 "되돌리다 상한을 넘기면 그게 또 조용한 손실이다" 라고 적어두고
            //  그 손실을 저지르고 있었다. 실패 복원은 **사용자가 넣은 것을 지우지 않는다.**
            // ★넘친 채로 두는 것이 안전한 이유: 칩마다 ×가 있어 지울 수 있고, 다음 전송에서
            //  `attachRejection` 이 막는다. 즉 **보이고 되돌릴 수 있는 상태**다 —
            //  조용히 사라지는 것과는 다르다. 넘쳤으면 그 자리에서 말한다.
            const restored = restoreAttachments(atts, pendingAttachments, attachLimits);
            pendingAttachments = restored.next;
            renderAttachChips();
            if (restored.overCap) {
              showToast(i18n("chat.attach.max", { n: restored.cap }), "warn");
            }
          } else if (atts.length > 0) {
            try { if (window.stashChatDraft) window.stashChatDraft(sentFrom, "", atts); } catch {}
          }
          restoreSentText(sentFrom, text);
          repaintComposer();
        }
      });

      // ── 세션 탭별 draft(입력 대기 텍스트 + 첨부) 보존 ──────────────────────────
      // 탭 전환 시 떠나는 탭 threadKey 로 현재 입력+첨부를 저장, 들어오는 탭 것을 복원(tabs.js 가
      //   switchToThread/newTab/closeTab 에서 window.* 호출). 텍스트는 localStorage 영속(몇 KB, 새로고침·
      //   재접속 생존), 첨부(파일 참조 — 2026-12-12)는 메모리 Map 만 — 직렬화할 수 없으므로 영속 안 함
      //   (세션 동안만·새로고침 소실). 서버가 준 개수·용량 캡이 이미 바운드.
      const DRAFTS_LS = "tc:drafts";
      const chatDrafts = new Map(); // threadKey -> { text, attachments:[{file,filename,mimeType,bytes,previewUrl}] }
      try { // 부팅 시 텍스트 draft 복원(첨부는 영속 대상 아님).
        const raw = JSON.parse(localStorage.getItem(DRAFTS_LS) || "{}");
        for (const tk in raw) {
          if (typeof raw[tk] === "string" && raw[tk]) chatDrafts.set(tk, { text: raw[tk], attachments: [] });
        }
      } catch { /* 손상 무시 */ }
      // 이 창의 새 대화 글이 이긴다 — 공유분은 다른 창이 통째로 되썼을 수 있다.
      for (const [tk, text] of unsentDrafts()) chatDrafts.set(tk, { text, attachments: [] });
      const persistDraftText = () => {
        // 텍스트만 직렬화(첨부 제외 = 쿼터 안전). 빈 draft 는 키 누락.
        try {
          const obj = {};
          for (const [tk, d] of chatDrafts) { if (d.text) obj[tk] = d.text; }
          localStorage.setItem(DRAFTS_LS, JSON.stringify(obj));
        } catch { /* 쿼터/비활성 무시 */ }
        // 첫 글을 보내기 전인 새 대화의 글 — 새로고침이 탭(`loadTabs`)과 글을 함께 되살린다. 떠날 때도 여기를 지나므로 늘 지금 사실이다.
        //  ★`sessionStorage` 다: 새로고침은 넘지만 창끼리 나누지 않는다. 나누면 한 창에서 보내거나 닫은 글이 다른 창에 남는다.
        try {
          const unsent = {};
          for (const t of openTabs) if (t.pending && !t.sends) unsent[t.threadKey] = chatDrafts.get(t.threadKey)?.text; // 글이 없으면 읽을 때 빠진다(`unsentDrafts`).
          sessionStorage.setItem(UNSENT_SS, JSON.stringify(unsent));
        } catch { try { sessionStorage.removeItem(UNSENT_SS); } catch {} } // 못 썼으면 옛 값을 버린다 — 남으면 닫거나 보낸 글이 되살아난다.
      };
      /**
       * **지금 보고 있지 않은 방의 draft 에 되돌려 놓는다** (2026-09-15, 레드팀 O4).
       *
       * ★`saveChatDraft` 는 «현재 입력창» 을 그 방에 저장하는 것이라 여기 못 쓴다 —
       *  그걸 쓰면 지금 보고 있는 방의 글이 남의 방 draft 로 간다.
       * ★기존 draft 가 있으면 **앞에** 이어 붙인다(보낸 것이 먼저 쓰인 글이다).
       */
      window.stashChatDraft = (tk, text, attachments) => {
        if (!tk) return;
        const prev = chatDrafts.get(tk) || { text: "", attachments: [] };
        const merged = {
          text: text ? (prev.text ? `${text}\n${prev.text}` : text) : prev.text,
          attachments: [...(attachments || []), ...prev.attachments],
        };
        if (merged.text.trim() !== "" || merged.attachments.length > 0) {
          chatDrafts.set(tk, merged);
        }
        persistDraftText();
      };

      window.saveChatDraft = (tk) => {
        if (!tk) return;
        const text = input.value;
        if (text.trim() !== "" || pendingAttachments.length > 0) {
          chatDrafts.set(tk, { text, attachments: pendingAttachments.slice() });
        } else {
          chatDrafts.delete(tk);
        }
        persistDraftText();
      };
      // 입력 상태를 복원하는 이 지점이 고스트 제안도 같이 되살린다(탭 전환·새 창).
      window.restoreChatDraft = (tk) => {
        const d = (tk && chatDrafts.get(tk)) || { text: "", attachments: [] };
        input.value = d.text;
        if (growWrap) growWrap.dataset.replicatedValue = d.text; // autogrow 높이 복원.
        pendingAttachments = d.attachments.slice();
        renderAttachChips();
        if (typeof window.refreshChatSuggestion === "function") window.refreshChatSuggestion();
      };
      window.clearChatDraft = (tk) => {
        if (!tk) return;
        chatDrafts.delete(tk);
        persistDraftText();
      };
      /**
       * **탭이 닫힌다 — 그 탭의 대기 첨부를 버린다** (2026-12-12). `clearChatDraft` 와 다른 점은 미리보기 주소(object URL)도 폐기한다는 것.
       * ★`clearChatDraft` 는 전송 때도 불린다 — 그때 항목들은 막 보낸 첨부라 주소를 버리면 안 된다. 그래서 닫힘만 이 함수를 쓴다.
       *  닫는 탭이 지금 탭이면 입력창에 있던 첨부도 함께 버려진다(곧 다음 탭의 draft 가 덮는다 — 종전 동작).
       */
      window.discardChatDraft = (tk) => {
        if (!tk) return;
        const d = chatDrafts.get(tk);
        if (d) d.attachments.forEach(dropPreviewUrl);
        if (typeof activeThreadKey !== "undefined" && tk === activeThreadKey) pendingAttachments.forEach(dropPreviewUrl);
        window.clearChatDraft(tk);
      };
      /**
       * **떠날 때 «지금 입력창» 을 저장한다** (2026-09-17 정태님 신고: *"지우고 새로고침하면
       * 또 채워져있어"*).
       *
       * ★결함: draft 를 쓰는 자리가 **다섯인데 전부 «특수 경로»** 였다 — 탭 전환 둘 ·
       *  전송 실패 복원 하나 · 다른 방 보관 둘. 정작 텍스트를 쥔 **입력창이 바뀔 때는 아무도
       *  안 저장**했고, `beforeunload`·`pagehide` 도 없었다. 그래서 **비운 것이 기록되지
       *  않고**, 새로고침이 localStorage 의 옛 글을 되살렸다.
       *
       * ★언제부터 — **`88e4d42b`(2026-09-15 16:01)** 다. 1분 앞선 `14196785` 는 전송 실패 시
       *  입력창만 채웠고 **새로고침이 알아서 치웠다.** 그 커밋이 적대 검토 O4(«보내는 사이
       *  탭을 옮기면 A 의 글이 B 입력창에 꽂힌다»)를 고치려고 복원을 **영속**시키면서 이
       *  결함이 열렸다. 검토 결함을 고친 수정이 새 결함을 만든 경우다.
       *
       * ★실측(헤드리스, `_workspace/_draft_full_cdp.mjs` 수정 전):
       *
       *      ①타이핑→새로고침  글이 날아간다
       *      ②실제 502 실패    입력창+LS 에 심긴다 → 지워도 LS 에 남아 되살아난다
       *      ③전송 성공        draft 비워짐(정상)
       *      ④프로그램 주입    새로고침에 날아간다
       *      ⑤탭 전환         보존·복원 정상
       *
       * ★**새 판정을 만들지 않는다.** `saveChatDraft` 는 이미 «비어 있으면 delete» 를 한다 —
       *  빠진 것은 그 함수를 **떠나는 시점에 부르는 것** 하나였다. 그래서 ①②④가 한꺼번에
       *  닫힌다(①④는 신고 밖이지만 기제가 같아 기계적으로 분리할 수 없다).
       *
       * ★`input` 이벤트에 debounce 저장을 거는 안은 **버렸다**: 프로그램이 `input.value` 를
       *  직접 쓰는 자리가 넷(고스트 제안·음성·슬래시·입력 히스토리)이고 전부 `input` 을 안
       *  쏘므로 ④를 못 덮는다. 그리고 `persistDraftText` 가 Map 전량을 덮어쓰므로 쓰기
       *  빈도를 올리면 **다른 브라우저 탭의 draft 를 지우는 위험**(실측 확인)이 커진다.
       *  떠날 때 한 번은 그 빈도를 올리지 않는다(탭 전환 저장이 이미 그보다 잦다).
       *
       * ★`visibilitychange` 도 같이 본다 — 모바일·bfcache 에서 `pagehide` 가 늦거나 안 오는
       *  경로가 있다. 둘 다 같은 함수를 부르고 멱등이다.
       */
      const saveDraftOnLeave = () => {
        try {
          if (typeof activeThreadKey !== "undefined") window.saveChatDraft(activeThreadKey);
        } catch { /* 저장 실패가 이탈을 막지 않는다 */ }
      };
      window.addEventListener("pagehide", saveDraftOnLeave);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") saveDraftOnLeave();
      });

      // 부팅 복원 — chat-send.js 는 tabs.js 뒤에 로드되므로 loadTabs()가 activeThreadKey 를 이미
      //   세팅한 뒤다. 초기 활성 탭의 저장 draft 를 입력창에 복원(첨부는 영속 안 해 텍스트만).
      try { if (typeof activeThreadKey !== "undefined") window.restoreChatDraft(activeThreadKey); } catch {}
      repaintComposer(); // 부팅 1회 — 새로고침으로 들어와도 첫 그림이 맞다(복원된 진행 중 턴 포함).

      function restoreSentText(sentFrom, text) {
          if (text !== "" && sentFrom === activeThreadKey) {
            const typedSince = input.value;
            input.value = typedSince === "" ? text : `${text}\n${typedSince}`;
            growWrap.dataset.replicatedValue = input.value;
            try { if (window.saveChatDraft) window.saveChatDraft(sentFrom); } catch {}
          } else if (text !== "") {
            // ★방을 옮겼으면 **그 방의 draft 로만** 돌려놓는다 — 지금 보고 있는 방의
            //  입력창은 건드리지 않는다(남의 방에 내 글이 꽂히는 것이 O4 다).
            try { if (window.stashChatDraft) window.stashChatDraft(sentFrom, text); } catch {}
          }
      }
