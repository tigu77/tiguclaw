      // ── Edit·Write 카드의 «지금 파일에서 보기»(2026-10-21 — 설계 docs/decisions/2026-10-21-edit-card-full-file-view-design.md v2) ──
      // 카드(⤢)를 누르면 위에 **기존 조각 카드 그대로**, 아래에 **지금 디스크의 그 파일**(GET /api/file-view — 누를 때만 읽는다, 저장 없음).
      // ★지금 파일은 «수정 직후의 파일» 이 아니다 — 그렇게 부르지 않는다. 강조는 조각의 수정 후 내용이 지금 파일에 **정확히 한 곳**
      //  있을 때만(`locateEdit`). 확신할 수 없으면 칠하지 않고 이유를 말한다 — 추정 범위를 칠하지 않는다(아스트라 10-21).

      /** 관측 빌더의 줄당 컷(`_activity-diff.ts LINE_MAX`) — 이 길이에 «…» 로 끝나면 잘린 줄이다(잘려도 `truncated` 는 안 붙는다). */
      const FV_CLIP_LEN = 400;

      /**
       * 조각의 수정 후 내용이 지금 파일의 어디인가 — `{ fromLine, toLine }`(1부터, 양끝 포함) 또는 `{ reason }`(로캘 키). 순수 함수.
       *  ★Edit·Write 를 가르지 않는다 — 같은 규칙 하나(diff 에 도구 종류가 없다). Write 조각이 파일 전체와 같으면 자연히 전체다.
       *  ★줄이 아니라 **문자열**로 찾는다 — 줄 중간 수정(`foo→bar`)은 조각에 줄 전체가 없다.
       *  ★겹치는 출현도 센다 — 첫 일치 **+1** 부터 다시 찾는다(`aaa` 안의 `aa` 는 두 곳이다).
       */
      const locateEdit = (content, diff) => {
        if (!diff || !Array.isArray(diff.lines)) return { reason: "fv.reason.notFound" };
        if (diff.truncated === true) return { reason: "fv.reason.truncated" };
        if (diff.lines.some((l) => typeof l.text === "string" && l.text.length === FV_CLIP_LEN && l.text.endsWith("…"))) {
          return { reason: "fv.reason.truncated" };
        }
        const text = diff.lines.filter((l) => l.op !== "-").map((l) => (typeof l.text === "string" ? l.text : "")).join("\n");
        if (text === "") return { reason: "fv.reason.onlyRemoved" };
        const at = content.indexOf(text);
        if (at < 0) return { reason: "fv.reason.notFound" };
        if (content.indexOf(text, at + 1) >= 0) return { reason: "fv.reason.many" };
        let fromLine = 1;
        for (let i = 0; i < at; i += 1) if (content.charCodeAt(i) === 10) fromLine += 1;
        let span = 0;
        for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) span += 1;
        return { fromLine, toLine: fromLine + span };
      };

      /** 열 수 있는 절대 경로 — 관측이 푼 `absPath`, 없으면(옛 카드) `path` 가 절대일 때만. 지어내지 않는다. */
      const fileViewPathOf = (diff) => {
        if (diff && typeof diff.absPath === "string" && diff.absPath !== "") return diff.absPath;
        const p = diff && typeof diff.path === "string" ? diff.path : "";
        return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) ? p : null;
      };

      let fvGen = 0;
      let fvRoot = null;
      /** 지금 창의 파일 대상(파일 메뉴·링크로 연 창만, 도구 카드의 창이면 null) — 창 안 링크가 대화(`origin`)와 돌아갈 곳(`opener`)을 이어받는다. */
      let fvFile = null;
      const openFileViewTarget = () => fvFile;

      const detachFileView = () => {
        fvGen += 1; // 닫은 뒤 도착한 응답은 버린다
        if (fvRoot !== null) { fvRoot.remove(); fvRoot = null; }
        fvFile = null;
        document.removeEventListener("keydown", fvOnKey, true);
      };
      const closeFileView = () => {
        const back = fvFile !== null ? fvFile.opener : null;
        detachFileView();
        if (back && back.isConnected) back.focus({ preventScroll: true });
      };
      const fvOnKey = (e) => {
        if (e.key !== "Escape") return;
        if (typeof isMenuOpen === "function" && isMenuOpen()) return; // 창 위에 뜬 메뉴만 닫힌다
        e.stopPropagation();
        closeFileView();
      };

      /** 문법 색을 입히는 파일 크기 상한(글자) — 넘으면 색 없이(2MB 까지 열리는데 그 크기의 하이라이트는 화면을 멈춘다). */
      const FV_HL_MAX = 200000;

      /** 코드 한 덩어리를 칠한다 — 조각 카드와 같은 판별(`hlLangFromPath`)·hljs. 못 칠하면 글자 그대로. */
      const fvPaint = (el, text, lang) => {
        if (lang && typeof window.hljs !== "undefined") {
          try { el.innerHTML = window.hljs.highlight(text, { language: lang, ignoreIllegal: true }).value; return; }
          catch { /* 아래로 */ }
        }
        el.textContent = text;
      };

      /**
       * 지금 파일 본문 — **바뀐 곳을 그 자리에** (2026-10-22 정태님: «두군데로 나눠서 보여줄 거 없이 … 한번에 그냥 보여주면 되지 않을까»).
       *  앞(1..from-1) · 바뀐 곳 · 뒤(to+1..끝) 세 구간. 앞·뒤는 줄마다 노드를 만들지 않는다(한 덩어리, 문법 색 한 번).
       *  바뀐 곳은 조각의 줄 순서 그대로 — 문맥·새 줄은 **지금 파일의 그 줄**(번호 있음), 지운 줄은 **그 수정의 기록**(번호 없음, 빨강).
       *  ★합칠 수 있는 건 `locateEdit` 이 정확히 한 곳을 찾았을 때뿐이다 — 조각의 비-삭제 줄이 그 범위와 글자 그대로 같으므로 위치를 지어내지 않는다.
       *   못 찾으면(`hit` 없음) 본문만 그리고, 조각은 위 카드로 따로 남는다(호출부).
       */
      const renderFileBody = (wrap, content, hit, path, diff) => {
        const lines = content.split("\n");
        if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop(); // 끝 개행이 빈 줄을 만들지 않게
        const lang = typeof hlLangFromPath === "function" && content.length <= FV_HL_MAX ? hlLangFromPath(path) : null;
        // 줄 번호 칸은 세 구간이 같은 폭 — 가장 큰 번호의 자릿수. 구간은 안쪽 감싸개에 담아 **가장 넓은 줄**에 폭을 맞춘다(가로로 밀어도 배경이 안 끊긴다).
        wrap.style.setProperty("--fv-gw", String(String(lines.length).length) + "ch");
        const inner = document.createElement("div");
        inner.className = "fv-inner";
        wrap.appendChild(inner);
        const seg = (from, to) => { // 1부터, 양끝 포함
          if (to < from) return null;
          const row = document.createElement("div");
          row.className = "fv-seg";
          const gutter = document.createElement("pre");
          gutter.className = "fv-gutter";
          gutter.setAttribute("aria-hidden", "true");
          const nums = [];
          for (let n = from; n <= to; n += 1) nums.push(String(n));
          gutter.textContent = nums.join("\n");
          const code = document.createElement("pre");
          code.className = "fv-code";
          fvPaint(code, lines.slice(from - 1, to).join("\n"), lang);
          row.append(gutter, code);
          return row;
        };
        if (!(hit && typeof hit.fromLine === "number" && diff && Array.isArray(diff.lines))) {
          const all = seg(1, lines.length);
          if (all !== null) inner.appendChild(all);
          return null;
        }
        const before = seg(1, hit.fromLine - 1);
        const change = document.createElement("div");
        change.className = "fv-change";
        let no = hit.fromLine;
        for (const l of diff.lines) {
          const del = l.op === "-";
          const row = document.createElement("div");
          row.className = "fv-row " + (del ? "fv-del" : l.op === "+" ? "fv-add" : "fv-ctx");
          const num = document.createElement("span");
          num.className = "fv-no";
          num.setAttribute("aria-hidden", "true");
          num.textContent = del ? "" : String(no);
          const code = document.createElement("span");
          code.className = "fv-line";
          // 지운 줄은 기록의 글자 · 나머지는 지금 파일의 그 줄(locateEdit 이 같다고 확인한 글자다).
          fvPaint(code, del ? (typeof l.text === "string" ? l.text : "") : lines[no - 1], lang);
          if (!del) no += 1;
          row.append(num, code);
          change.appendChild(row);
        }
        const after = seg(hit.toLine + 1, lines.length);
        if (before !== null) inner.appendChild(before);
        inner.appendChild(change);
        if (after !== null) inner.appendChild(after);
        return change;
      };

      /** 마크다운 파일인가 — 서식으로 그릴 대상. */
      const fvIsMarkdown = (file) => /\.(md|markdown)$/i.test(file.name) || file.mime === "text/markdown";

      const fvIsHtml = (file) => ["html", "htm"].includes(fileExtOf(file.name));

      /**
       * HTML 을 웹페이지로 보여 준다(2026-12-26 — 설계 docs/decisions/2026-12-26-html-open-design.md) — 스크립트를 실행하지 않는 틀에 담는다.
       * ★`allow-scripts` 를 주지 않는다 — 스크립트가 돌면 CSP 로도 외부 접속을 못 막는다(WebRTC 로 Chrome·WebKit 둘 다 외부에 닿았다, 실측).
       *  자원 요청은 맨 앞에 붙이는 CSP 가 막는다. 아래에서 떼는 것은 막히더라도 그 전에 상대 서버에 **연결부터** 하거나 다른 곳으로 옮겨 가는 것들이다.
       *  맨 앞 doctype 은 검사할 때와 보여 줄 때의 해석을 같게 한다 — 없으면 검사만 옛 방식(quirks)이라 WebKit 에서 숨은 태그가 살아났다.
       */
      const FV_PAGE_HEAD = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:">`;
      /**
       * 틀에 넘길 글. ★**넘기는 바로 그 글을 해석해 뗄 것이 없을 때만** 돌려준다 — 떼고 다시 적은 글은 브라우저가 새로 해석하면서
       *  글자로 숨어 있던 태그가 살아날 수 있다(두 엔진에서 재현). 몇 번 해도 남으면 던진다(보여 주지 않고 이유를 말한다).
       */
      const safePageHtml = (content) => {
        let rest = content;
        for (let i = 0; i < 5; i += 1) {
          const html = FV_PAGE_HEAD + rest;
          const doc = new DOMParser().parseFromString(html, "text/html");
          const head = doc.head.firstElementChild; // 우리가 붙인 CSP
          let clean = true;
          for (const el of doc.querySelectorAll('template, link, iframe, frame, object, embed, base, meta[http-equiv], [attributeName*="href"]')) {
            if (el !== head) { el.remove(); clean = false; }
          }
          for (const a of doc.querySelectorAll("a, area")) {
            for (const name of ["href", "xlink:href"]) {
              const to = a.getAttribute(name);
              if (to === null || to.startsWith("about:srcdoc#")) continue;
              // 문서 안 이동만 남긴다 — 틀 안의 `#` 은 바깥 화면의 주소에 붙어 페이지가 사라지므로, 틀 자신의 주소로 적는다.
              if (to.startsWith("#")) a.setAttribute(name, "about:srcdoc" + to); else a.removeAttribute(name);
              clean = false;
            }
          }
          if (clean) return html;
          head.remove();
          rest = doc.documentElement.outerHTML;
        }
        throw new Error("html: not stable");
      };
      const renderHtmlPage = (wrap, html, name) => {
        const frame = document.createElement("iframe");
        frame.className = "fv-page";
        frame.title = name;
        frame.setAttribute("sandbox", "");
        frame.setAttribute("referrerpolicy", "no-referrer");
        frame.setAttribute("srcdoc", html);
        wrap.appendChild(frame);
      };

      /**
       * 파일 대상(`file-actions.js`)의 본문을 창에 채운다(2026-12-22) — 마크다운은 서식(정화는 채팅과 같은 `setChatBody`)과 원문을 오가고,
       *  HTML 은 새 탭에서만 웹페이지와 원문을 오간다(창은 원문). 그 밖의 글은 원문이다. 있는 파일인데 글로 못 보여 주면(2MB 초과·바이너리) 이유 아래에 받기 등 할 수 있는 동작을 보여 준다.
       */
      const fillFileTarget = (f, ui) => {
        const gen = fvGen;
        const stale = () => !ui.asPage && gen !== fvGen; // 닫았거나 다른 파일을 열었다(새 탭의 화면은 그 위에 창을 열어도 그대로다)
        const unavailable = (reason) => { f.view = "failed"; ui.note.textContent = reason; ui.file.hidden = true; };
        const showActions = () => {
          const ctx = fileMenuCtx(f);
          const acts = document.createElement("div");
          acts.className = "fv-actions";
          for (const it of collectMenuItems("file", ctx)) {
            if (it.id === "title") continue; // 이름은 창 머리에 있다
            const el = document.createElement(it.header ? "div" : "button");
            el.className = it.header ? "fv-actions-note" : "fv-action";
            el.textContent = (it.icon ? it.icon + " " : "") + (it.label || "");
            if (!it.header) { el.type = "button"; el.addEventListener("click", () => { void runMenuItem(it, ctx); }); }
            acts.appendChild(el);
          }
          ui.file.after(acts);
        };
        ui.note.textContent = i18n("fv.loading");
        return fetch("/api/file-view?" + fileTargetQuery(f))
          .then((r) => r.json().then((d) => ({ ok: r.ok, status: r.status, d })))
          .then(({ ok, status, d }) => {
            if (stale()) return;
            if (!ok || !d || typeof d.content !== "string") {
              unavailable(i18n("fv.unavailableRead", { reason: (d && d.error) || i18n("fv.failed") }));
              if (status === 413 || status === 415) showActions();
              return;
            }
            const tooLong = fvIsMarkdown(f) && d.content.length > FV_HL_MAX;
            const webPage = ui.asPage === true && fvIsHtml(f) ? safePageHtml(d.content) : null;
            const draw = (formatted) => {
              ui.file.textContent = "";
              ui.file.scrollTop = 0;
              if (formatted && webPage !== null) renderHtmlPage(ui.file, webPage, f.name);
              else if (formatted) {
                const body = document.createElement("div");
                body.className = "chat-message fv-md";
                setChatBody(body, d.content, true, f.path); // 첨부 사본은 `path` 가 없다 — 원본 자리를 모르니 상대 링크는 글자로 남는다
                ui.file.appendChild(body);
              } else {
                renderFileBody(ui.file, d.content, null, f.name, null);
                // 길어서 서식을 못 입힌 마크다운 — 원문 속 파일 링크는 누를 수 있다. 못 읽을 글이면 원문만 남는다.
                if (tooLong) try { linkMarkdownSource(ui.file.querySelector(".fv-code"), f.path); } catch { /* 원문 그대로 */ }
              }
              ui.raw.textContent = i18n(formatted ? "fv.showRaw" : "fv.showFormatted");
            };
            const inApp = webPage !== null && canLaunch(f); // 여기서는 스크립트가 안 도므로, 원하면 바로 기본 앱으로 넘어간다(다른 기기·첨부 사본은 없다)
            if (inApp) {
              const ctx = fileMenuCtx(f);
              const app = document.createElement("button");
              app.type = "button";
              app.className = "fv-jump fv-app";
              app.textContent = i18n("stream.path.openApp");
              app.addEventListener("click", async () => {
                app.disabled = true; // 여는 동안 또 눌러 두 번 열지 않게
                await runMenuItem({ action: { kind: "builtin", handler: "file.openApp" } }, ctx);
                app.disabled = false;
              });
              ui.raw.before(app);
            }
            ui.note.textContent = [f.rel !== undefined ? i18n("fv.sentCopy") : "", tooLong ? i18n("fv.mdTooLong") : "", webPage !== null ? i18n("fv.webPage") : "", inApp ? i18n("fv.inApp") : ""].filter(Boolean).join(" · ");
            ui.note.hidden = ui.note.textContent === ""; // 할 말이 없으면 빈 띠를 남기지 않는다
            let formatted = webPage !== null || (fvIsMarkdown(f) && !tooLong);
            if (formatted) {
              ui.raw.hidden = false;
              ui.raw.addEventListener("click", () => { formatted = !formatted; draw(formatted); });
            }
            draw(formatted);
          })
          .catch(() => {
            if (!stale()) unavailable(i18n("fv.unavailableRead", { reason: i18n("fv.failed") }));
          });
      };

      /**
       * `openFileView(diff)` = 도구 카드의 보기 · `openFileView(null, file)` = 파일 대상(경로 링크·첨부 사본, `file-actions.js`).
       *  `asPage` = 새 탭의 화면 전체(`file.html`) — 닫을 것이 없다: ✕·Esc·바깥 클릭이 없고, 그 위에 연 창이 이 화면을 치우지 않는다.
       */
      const openFileView = (diff, fileTarget, asPage) => {
        detachFileView();
        const gen = ++fvGen;
        fvFile = asPage ? null : fileTarget || null;
        const target = fileViewPathOf(diff);
        // ★조각(`lines`)이 없으면 Read 카드의 보기다(2026-11-05) — 강조할 조각이 없고, 지금 파일은 «읽은 당시의 기록이 아니다» 를 말한다.
        //  카드의 출력을 가리키지 않는다(출력이 없는 Read 도 있고, 있어도 프리뷰다 — 아스트라 11-05 R1).
        const isFragment = !!(diff && Array.isArray(diff.lines));
        const root = document.createElement("div");
        root.className = "fv-back";
        if (!asPage) {
          root.setAttribute("role", "dialog");
          root.setAttribute("aria-modal", "true");
          root.addEventListener("click", (e) => { if (e.target === root) closeFileView(); });
        }
        const box = document.createElement("div");
        box.className = "fv-box";
        const head = document.createElement("div");
        head.className = "fv-head";
        const title = document.createElement("span");
        title.className = "fv-title";
        title.textContent = fileTarget ? fileTarget.path || fileTarget.name : (diff && (diff.path || diff.absPath)) || "";
        const jump = document.createElement("button");
        jump.type = "button";
        jump.className = "fv-jump";
        jump.textContent = i18n("fv.jump");
        jump.hidden = true;
        const close = document.createElement("button");
        close.type = "button";
        close.className = "fv-close";
        close.textContent = "✕";
        close.setAttribute("aria-label", i18n("common.close"));
        close.addEventListener("click", closeFileView);
        close.hidden = asPage === true;
        head.append(title, jump, close);
        const raw = document.createElement("button");
        const more = document.createElement("button");
        const own = fileTarget ? { ...fileTarget, view: "shown" } : null; // 이 화면이 연 파일 — 메뉴에서 «미리 보기»·«열기» 가 빠진다(HTML 웹페이지의 기본 앱은 머리의 단추)
        if (fileTarget) {
          title.title = title.textContent;
          raw.type = "button";
          raw.className = "fv-jump fv-raw";
          raw.hidden = true;
          more.type = "button";
          more.className = "fv-jump fv-more";
          more.textContent = "⋯";
          more.title = i18n("file.menu");
          more.setAttribute("aria-label", i18n("file.menu"));
          more.setAttribute("aria-haspopup", "menu");
          more.addEventListener("click", () => openMenu("file", fileMenuCtx(own), { anchor: more, align: "end", returnFocus: more }));
          head.insertBefore(raw, close);
          head.insertBefore(more, close);
        }
        // 위 = 기존 조각 카드 그대로(같은 함수 — 카드와 갈리지 않게). 본문은 펼친 채로.
        const frag = document.createElement("div");
        frag.className = "fv-frag";
        if (isFragment && typeof buildDiffBlock === "function") frag.appendChild(buildDiffBlock(diff, { inFileView: true }));
        const note = document.createElement("div");
        note.className = "fv-note";
        const file = document.createElement("div");
        file.className = "fv-file";
        // 조각이 없으면(Read) 빈 조각 칸(테두리)을 만들지 않는다.
        box.append(head, ...(isFragment ? [frag] : []), note, file);
        root.appendChild(box);
        document.body.appendChild(root);
        if (!asPage) {
          fvRoot = root;
          document.addEventListener("keydown", fvOnKey, true);
        }
        if (fileTarget) {
          if (!asPage) close.focus();
          return fillFileTarget(own, { note, file, raw, asPage });
        }
        // 지금 파일을 못 보여 줄 때 — 이유를 말하고 빈 파일 칸은 접는다(조각은 위에 그대로 있다).
        const unavailable = (reason) => {
          note.textContent = i18n(isFragment ? "fv.unavailable" : "fv.unavailableRead", { reason });
          file.hidden = true;
        };
        if (target === null) {
          unavailable(i18n("fv.noPath"));
          return Promise.resolve();
        }
        note.textContent = i18n("fv.loading");
        return fetch("/api/file-view?path=" + encodeURIComponent(target))
          .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
          .then(({ ok, d }) => {
            if (gen !== fvGen) return; // 닫았거나 다른 카드를 열었다
            if (!ok || !d || typeof d.content !== "string") {
              unavailable((d && d.error) || i18n("fv.failed"));
              return;
            }
            if (!isFragment) {
              note.textContent = i18n("fv.currentRead");
              renderFileBody(file, d.content, null, target, null);
              return;
            }
            const where = locateEdit(d.content, diff);
            const hit = typeof where.fromLine === "number" ? where : null;
            note.textContent = i18n("fv.current") + " · " + (hit
              ? i18n("fv.hit", { from: hit.fromLine, to: hit.toLine })
              : i18n(where.reason));
            const mark = renderFileBody(file, d.content, hit, target, diff);
            if (hit) frag.remove(); // 바뀐 곳을 본문 안에 그렸다 — 위 조각을 또 보여 주지 않는다(한 화면)
            if (mark !== null) {
              // ★세로로만 옮긴다 — `scrollIntoView` 는 가로도 맞춰, 강조 줄이 화면보다 길면 줄번호 칸이 왼쪽 밖으로 밀렸다(헤드리스 390폭 실측).
              const go = () => {
                const fr = file.getBoundingClientRect();
                const mr = mark.getBoundingClientRect();
                file.scrollTop += mr.top - fr.top - fr.height / 2;
              };
              jump.hidden = false;
              jump.addEventListener("click", go);
              go();
            }
          })
          .catch(() => {
            if (gen === fvGen) unavailable(i18n("fv.failed"));
          });
      };
      window.openFileView = openFileView;
