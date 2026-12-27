      // ── 파일 열기·파일 메뉴(2026-12-22 — 설계 docs/decisions/2026-12-22-dashboard-file-actions-design.md) ──
      // 답변 속 로컬 경로 링크(`a[data-file-path]`)와 첨부 카드(`.att-chip[data-file-rel]`)를 **같은 파일 메뉴**로 잇는다.
      //  무엇이 파일 대상인지는 이 파일만 정한다 — 메뉴 그리기는 context-menu.js, 창은 file-view.js 가 한다.
      // 대상 = { path | rel, name, mime, bytes, origin, opener }. `rel` = 대화에 주고받은 첨부 사본 · `path` = 티구클로가 도는 컴퓨터의 절대 경로.
      // 누르면 = 열기: 글·PDF·이미지·영상·음악은 새 탭, 문서는 기본 앱(다른 기기면 다운로드), 그 밖은 다운로드(2026-12-24 §14).
      // ★`origin` = 그 파일이 보인 대화. 여러 대화가 섞이거나 대화가 없는 화면(전체 활동·프로젝트)에서 연 것은 비어 있고, 그러면 비서에게 보내는
      //  항목을 내지 않는다 — 지금 열려 있는 엉뚱한 대화로 보내지 않게.
      // `view` = 그 파일을 이미 연 화면(미리 보기 창·새 탭) 자신의 메뉴일 때만 — `shown`(읽는 중 포함) · `failed`(글로 못 보여 줬다). 창 본문 속 링크엔 없다.

      /** 서버가 읽어 주는 크기(`routes-files.ts FILE_VIEW_MAX_BYTES`) — 넘는 것으로 알려진 첨부는 메뉴에 «미리 보기» 가 없다. */
      const FILE_PREVIEW_MAX = 2 * 1024 * 1024;
      /** 대시보드 창으로 미리 볼 만한가 — 글이고 서버가 읽어 주는 크기인 것(경로 링크는 크기를 몰라 0). */
      const filePreviewable = (f) => fileKindOf(f) === "text" && !(f.bytes > FILE_PREVIEW_MAX);

      /** 화면 요소 → 파일 대상(없으면 null). 카드의 값은 **부를 때** 읽는다 — 방금 보낸 카드는 서버 주소로 바뀐다. */
      const fileTargetFrom = (node) => {
        const el = node && node.closest ? node.closest("a[data-file-path], .att-chip[data-file-rel]") : null;
        if (!el) return null;
        const inView = el.closest(".fv-back") ? openFileViewTarget() : null;
        const place = {
          origin: inView ? inView.origin : el.closest("#stream") ? activeThreadKey : "",
          opener: inView ? inView.opener : el.querySelector(".att-more") || el, // 카드 자체는 포커스를 못 받는다 — 카드의 ⋯ 로
        };
        const d = el.dataset;
        if (d.filePath !== undefined) return { path: d.filePath, name: fileBaseName(d.filePath), mime: "", bytes: 0, ...place };
        return { rel: d.fileRel, name: d.fileName, mime: d.fileMime, bytes: Number(d.fileBytes) || 0, ...place };
      };

      /** JSON 한 줄 — 방향 문자·C1·줄 구분자까지 `\\uXXXX` 로 적어 파일 이름이 글 모양을 바꾸지 못하게 한다. */
      const jsonAsData = (v) =>
        JSON.stringify(v).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

      /**
       * 비서에게 보낸다 — 직접 입력한 메시지와 같은 길(`sendChatMessage`)로 한 번. 보내기 전에 서버가 파일을 다시 판정하고, 그 사이 다른 대화로
       *  옮겼으면 보내지 않는다. 못 보낸 것이 확실할 때만 알린다(자동 재전송 없음).
       */
      const sendFileRequest = async (f, action) => {
        let real = null;
        try {
          const r = await fetch("/api/file-target?" + fileTargetQuery(f));
          const d = await r.json();
          if (!r.ok || typeof d.path !== "string") { showToast(d.error || i18n("fv.failed"), "warn"); return; }
          real = d;
        } catch { showToast(i18n("fv.failed"), "bad"); return; }
        if (/[\u0000-\u001f\u007f-\u009f]/.test(real.path)) { showToast(i18n("file.send.badPath"), "warn"); return; }
        const isCopy = f.rel !== undefined;
        const ask = i18n("file.ask.skill", { skill: String(action.skill || "") });
        const data = jsonAsData({ name: isCopy ? f.name : real.name, path: real.path, source: i18n(isCopy ? "file.source.copy" : "file.source.host") });
        // ★여기서 `sendChatMessage` 까지 기다림이 없다 — 견준 대화가 곧 보내는 대화다.
        if (activeThreadKey !== f.origin) { showToast(i18n("file.send.moved"), "warn"); return; }
        const sent = await sendChatMessage(ask + "\n" + i18n("file.ask.data") + " " + data);
        if (sent && sent.ok === false && sent.restore === true) showToast(i18n("file.send.failed"), "bad");
      };

      const fileMenuCtx = (f) => ({
        type: "file",
        targetId: f.path || f.rel,
        label: f.name,
        ext: fileExtOf(f.name),
        external: f.origin !== "",
        ...(f.origin !== "" ? { send: (action) => sendFileRequest(f, action) } : {}),
        file: f,
      });

      /**
       * 보고 있는 기기로 다운로드한다. 옮겨졌거나 지워졌거나 거절될 수 있어 **먼저 물어보고** 이유를 화면에 알린다 — 바로 받으면
       *  오류 응답이 파일로 저장될 수 있다. 시작하면 말한다(`why` = 여는 대신 다운로드하는 이유) — 브라우저에 따라 받는 표시가 눈에 안 띈다.
       */
      const downloadFile = async (f, why) => {
        const ask = "/api/file-download?" + fileTargetQuery(f);
        try {
          const r = await fetch(ask + "&check=1");
          if (!r.ok) { showToast((await r.json()).error || i18n("fv.failed"), "warn"); return; }
        } catch { showToast(i18n("fv.failed"), "bad"); return; }
        // 첨부 사본은 저장 이름이 해시라 보이는 이름을 실어 받는 기존 주소를 쓴다.
        const href = f.rel !== undefined ? "/api/attachments/" + f.rel + "?download=1&name=" + encodeURIComponent(f.name) : ask;
        const a = document.createElement("a");
        a.href = href;
        a.setAttribute("download", f.name);
        document.body.appendChild(a);
        a.click();
        a.remove();
        showToast((why ? why + " " : "") + i18n("file.download.started", { name: f.name }), "good");
      };

      // ── 열기(2026-12-24 설계 §14) — 누르기(클릭·짧은 탭·Enter)와 메뉴의 «열기». 어느 갈래도 말없이 끝나지 않는다. ──
      /** 보고 있는 기기 — 서버가 접속 주소로 정해 화면에 적어 준다(`packages/dashboard/same-computer.ts`). 못 받았으면 다른 기기로 본다. */
      const viewerPlace = window.__TIGU_VIEWER__ || { sameComputer: false, platform: "" };
      /** 기본 앱·폴더에서 보기가 되나 — 티구클로가 도는 컴퓨터에서 보고 있고, 원본 파일일 때(첨부는 사본이라 고쳐도 원본이 안 바뀐다). */
      const canLaunch = (f) => viewerPlace.sameComputer === true && f.path !== undefined;
      const opensInTab = (f) => ["text", "media"].includes(fileKindOf(f));

      /**
       * 새 탭 — 글은 `/file.html`(서식·글자, HTML 은 스크립트 없는 웹페이지), PDF·이미지·영상·음악은 브라우저가 바로.
       * ★누른 순간 **기다림 없이** 연다 — 물어본 뒤에 열면 브라우저가 팝업으로 막는다. 없는 파일 같은 거절은 열린 탭이 말한다.
       * ★`noopener` 를 넘기지 않는다 — 넘기면 언제나 null 이라 막힌 것을 알 수 없다. 대신 열린 뒤에 끊는다.
       */
      const openInTab = (f) => {
        const name = f.rel !== undefined ? "&name=" + encodeURIComponent(f.name) : "";
        const w = window.open((fileKindOf(f) === "text" ? "/file.html?" : "/api/file-open?") + fileTargetQuery(f) + name, "_blank");
        if (w) { w.opener = null; return; }
        showToast(i18n("file.open.blocked"), "warn");
        if (filePreviewable(f)) void openFileView(null, f);
      };
      /** 티구클로가 도는 컴퓨터에 창을 띄운다 — 됐으면 null, 아니면 이유. */
      const launchFile = async (f, reveal) => {
        try {
          const r = await fetch("/api/file-launch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: f.path, reveal }) });
          return r.ok ? null : (await r.json()).error || i18n("stream.open.failed");
        } catch { return i18n("stream.open.reqFailed"); }
      };
      /** 파일을 눌렀다. */
      const openFileTarget = async (f) => {
        if (opensInTab(f)) { openInTab(f); return; }
        if (fileKindOf(f) !== "doc" || !canLaunch(f)) { await downloadFile(f, i18n("file.open.asDownload")); return; }
        const why = await launchFile(f, false);
        if (why === null) showToast(i18n("file.open.launched", { name: f.name }), "good");
        else await downloadFile(f, why + ".");
      };

      registerBuiltinHandler("file.preview", (ctx) => { void openFileView(null, ctx.file); });
      registerBuiltinHandler("file.download", (ctx) => downloadFile(ctx.file));
      registerBuiltinHandler("file.openTab", (ctx) => { openInTab(ctx.file); });
      registerBuiltinHandler("file.openApp", async (ctx) => {
        const why = await launchFile(ctx.file, false);
        const refused = why && ctx.file.view === "shown" ? i18n("file.open.tryDownload", { reason: why }) : why; // 이미 보고 있는 화면의 단추 — 다음 길도 말한다
        showToast(refused || i18n("file.open.launched", { name: ctx.file.name }), why ? "warn" : "good");
      });
      registerBuiltinHandler("file.reveal", async (ctx) => {
        const why = await launchFile(ctx.file, true);
        if (why) showToast(why, "warn");
      });
      registerBuiltinHandler("file.copyPath", async (ctx) => {
        try {
          await navigator.clipboard.writeText(ctx.file.path); // 비보안 접속이면 `clipboard` 자체가 없다 — 같은 실패로 알린다
          showToast(i18n("stream.path.copied"), "good");
        } catch { showToast(i18n("common.copyFailed"), "bad"); }
      });

      /**
       * 원문 전체를 복사한다(2026-12-25 §14.3) — 미리 보기와 같은 읽기(`/file-view`)라 거절 규칙도 같다. 못 읽으면 이유만 말하고 클립보드는 그대로다.
       * ★복사를 **누른 순간** 시작하고 글은 약속으로 넘긴다 — 읽고 나서 쓰면 Safari 가 사용자가 누른 것이 아니라며 막는다.
       *  그렇게 못 하는 곳(비보안 접속·옛 브라우저)은 다 읽은 뒤 `copyTextBySelection` 으로 한 번 더 한다.
       */
      registerBuiltinHandler("file.copyContents", async (ctx) => {
        let refused = "";
        const text = fetch("/api/file-view?" + fileTargetQuery(ctx.file)).then(async (r) => {
          const d = await r.json();
          if (r.ok && typeof d.content === "string") return d.content;
          refused = d.error || "";
          throw new Error("file-view " + r.status);
        });
        try {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((s) => new Blob([s], { type: "text/plain" })) })]);
        } catch {
          let body;
          try { body = await text; } catch { showToast(refused || i18n("fv.failed"), refused ? "warn" : "bad"); return; }
          if (!copyTextBySelection(body)) { showToast(i18n("common.copyFailed"), "bad"); return; }
        }
        showToast(i18n("file.contents.copied", { name: ctx.file.name }), "good");
      });

      registerMenuItems("file", (ctx) => {
        const f = ctx.file;
        const isCopy = f.rel !== undefined;
        const builtin = (id, label, icon) => ({ id, label, icon, action: { kind: "builtin", handler: "file." + id } });
        const items = [{ id: "title", header: true, label: isCopy ? i18n("file.menu.copyTitle", { name: f.name }) : f.path }];
        if (filePreviewable(f) && !f.view) items.push(builtin("preview", i18n("file.menu.preview"), "👁"));
        if (canLaunch(f)) {
          const where = { darwin: "file.menu.revealFinder", win32: "file.menu.revealExplorer" }[viewerPlace.platform] || "file.menu.revealFolder";
          if (f.view !== "shown") items.push(builtin("openApp", i18n("file.menu.open"), "↗")); // 글로 못 보여 줬으면 기본 앱이 다음 길이다
          items.push(builtin("reveal", i18n(where), "📂"));
        } else if (opensInTab(f) && !f.view) items.push(builtin("openTab", i18n("file.menu.open"), "↗"));
        items.push(builtin("download", i18n("file.menu.download"), "⬇"));
        if (filePreviewable(f) && f.view !== "failed") items.push(builtin("copyContents", i18n("file.menu.copyContents"), "📄"));
        if (!isCopy) items.push(builtin("copyPath", i18n("file.menu.copyPath"), "📋"));
        // 스킬 항목(외부 기여)은 비서에게 보낸다 — 그 위에 답이 함께 갈 곳을 알린다.
        // ★켜진 채널 이름은 적지 않는다 — 서버가 정하는 값이라 화면이 틀린 목적지를 알릴 수 있다. 상태와 무관하게 참인 말만 한다.
        if (externalMenuItems("file", ctx).length > 0 && ((egressBtnEl && !egressBtnEl.hidden) || loadEgressSaved().size > 0)) {
          items.push({ id: "egress", group: "external", header: true, label: i18n("file.menu.egress") });
        }
        return items;
      });

      // ── 위임 처리기 — 문서에 한 번. 가상화가 메시지를 지우고 다시 만들어도 늘지 않는다. **대신 처리하는 것만** 전파를 멈춘다. ──
      attachLongPress(document, "file", (ev) => {
        const f = fileTargetFrom(ev.target);
        return f ? fileMenuCtx(f) : null;
      }, { guard: true });
      const takeEvent = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
      document.addEventListener("contextmenu", (ev) => {
        const f = fileTargetFrom(ev.target);
        if (f) {
          takeEvent(ev);
          openMenu("file", fileMenuCtx(f), { pos: { x: ev.clientX, y: ev.clientY }, returnFocus: f.opener });
        } else if (ev.target && ev.target.closest && ev.target.closest(".md a[href]")) {
          ev.stopPropagation(); // 웹 링크 — 메시지·활동 메뉴 대신 브라우저 메뉴
        }
      }, true);
      document.addEventListener("click", (ev) => {
        const f = fileTargetFrom(ev.target);
        if (!f) return;
        const more = ev.target.closest(".att-more");
        if (more) {
          takeEvent(ev);
          openMenu("file", fileMenuCtx({ ...f, opener: more }), { anchor: more, align: "end", returnFocus: more });
        } else if (!ev.target.closest(".att-dl")) { // ⬇ 는 자기 링크로 받는다
          takeEvent(ev);
          void openFileTarget(f);
        }
      }, true);
      document.addEventListener("keydown", (ev) => {
        if ((ev.key !== "Enter" && ev.key !== " ") || !ev.target || !ev.target.matches || !ev.target.matches("a[data-file-path]")) return;
        takeEvent(ev);
        if (!ev.repeat) void openFileTarget(fileTargetFrom(ev.target));
      }, true);
