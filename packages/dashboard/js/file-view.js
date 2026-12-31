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
        if (text.includes("[REDACTED")) return { reason: "fv.reason.notFound" }; // 가린 글은 원문이 아니다 — 같은 표시가 든 다른 줄을 가리킬 수 있다.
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
      /** 지금 창의 목차(마크다운만) — 좁은 화면에서 본문을 덮고 있으면 Esc 는 창이 아니라 목차를 닫는다. */
      let fvToc = null;

      const detachFileView = () => {
        fvGen += 1; // 닫은 뒤 도착한 응답은 버린다
        if (fvRoot !== null) { fvRoot.remove(); fvRoot = null; }
        fvFile = null;
        fvToc = null;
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
        if (fvToc !== null && fvToc.covering()) fvToc.close();
        else closeFileView();
      };

      /** 문법 색을 입히는 파일 크기 상한(글자) — 넘으면 색 없이(한 번에 2MB 까지 그리는데 그 크기의 하이라이트는 화면을 멈춘다). */
      const FV_HL_MAX = 200000;

      /** 코드 한 덩어리를 칠한다 — 조각 카드와 같은 판별(`hlLangFromPath`)·hljs. 못 칠하면 글자 그대로. */
      const fvPaint = (el, text, lang) => {
        if (lang && typeof window.hljs !== "undefined") {
          try { el.innerHTML = window.hljs.highlight(text, { language: lang, ignoreIllegal: true }).value; return; }
          catch { /* 아래로 */ }
        }
        setPlainText(el, text);
      };

      /**
       * 지금 파일 본문 — **바뀐 곳을 그 자리에** (2026-10-22 정태님: «두군데로 나눠서 보여줄 거 없이 … 한번에 그냥 보여주면 되지 않을까»).
       *  앞(1..from-1) · 바뀐 곳 · 뒤(to+1..끝) 세 구간. 앞·뒤는 줄마다 노드를 만들지 않는다(한 덩어리, 문법 색 한 번).
       *  바뀐 곳은 조각의 줄 순서 그대로 — 문맥·새 줄은 **지금 파일의 그 줄**(번호 있음), 지운 줄은 **그 수정의 기록**(번호 없음, 빨강).
       *  ★합칠 수 있는 건 `locateEdit` 이 정확히 한 곳을 찾았을 때뿐이다 — 조각의 비-삭제 줄이 그 범위와 글자 그대로 같으므로 위치를 지어내지 않는다.
       *   못 찾으면(`hit` 없음) 본문만 그리고, 조각은 위 카드로 따로 남는다(호출부).
       *  `first` = 첫 줄의 번호 — 나눠 읽은 글의 뒤 부분만 준다(강조와 함께 쓰지 않는다).
       */
      const renderFileBody = (wrap, content, hit, path, diff, first = 1) => {
        const lines = content.split("\n");
        if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop(); // 끝 개행이 빈 줄을 만들지 않게
        const lang = typeof hlLangFromPath === "function" && content.length <= FV_HL_MAX ? hlLangFromPath(path) : null;
        // 줄 번호 칸은 세 구간이 같은 폭 — 가장 큰 번호의 자릿수. 구간은 안쪽 감싸개에 담아 **가장 넓은 줄**에 폭을 맞춘다(가로로 밀어도 배경이 안 끊긴다).
        wrap.style.setProperty("--fv-gw", String(String(first + lines.length - 1).length) + "ch");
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
          for (let n = from; n <= to; n += 1) nums.push(String(first + n - 1));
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

      /** 원문을 화면 폭에 맞춰 접어서 시작하나 — 글(마크다운·txt·log 등)만. 소스·JSON·표 데이터는 줄 그대로가 읽기 쉽다. */
      const fvWrapsText = (file) => fvIsMarkdown(file) || (hlLangFromPath(file.name) === null && !["csv", "tsv", "jsonl"].includes(fileExtOf(file.name)));
      const FV_TOC_MAX = 5000;

      /** 제목 목차(2026-12-30) — **그려진 제목 요소**를 가리킨다. 이름이나 순번으로 찾지 않아 같은 제목이 여럿이어도, 코드 속 `# 가짜` 가 있어도 갈리지 않는다. */
      const createFileToc = (ui) => {
        const nav = document.createElement("nav");
        nav.className = "fv-toc";
        nav.hidden = true;
        nav.setAttribute("aria-label", i18n("fv.toc"));
        const main = document.createElement("div");
        main.className = "fv-main";
        ui.file.replaceWith(main);
        main.append(nav, ui.file);
        let count = 0;
        const show = (on) => { nav.hidden = !on; ui.toc.setAttribute("aria-expanded", String(on)); };
        const covers = () => getComputedStyle(nav).position === "absolute"; // 좁은 화면에서는 본문을 덮는다
        const uncover = () => { if (!nav.hidden && covers()) show(false); }; // 덮은 채로 본문이 바뀌면 바뀐 본문을 볼 수 없다
        const go = (heading) => {
          for (let d = heading.closest("details"); d; d = d.parentElement.closest("details")) d.open = true;
          uncover();
          ui.file.scrollTop += heading.getBoundingClientRect().top - ui.file.getBoundingClientRect().top - 8; // 세로로만(가로로 밀리지 않게)
          heading.tabIndex = -1;
          heading.focus({ preventScroll: true });
        };
        ui.toc.addEventListener("click", () => { show(nav.hidden); if (!nav.hidden) nav.querySelector("button")?.focus({ preventScroll: true }); });
        nav.addEventListener("keydown", (e) => {
          if (e.key !== "Escape" || !covers()) return; // 새 탭의 화면 — 창에서는 `fvOnKey` 가 먼저 받는다
          show(false);
          ui.toc.focus();
        });
        return {
          covering: () => !nav.hidden && !nav.classList.contains("off") && covers(),
          close: () => { show(false); ui.toc.focus(); },
          clear: (note) => {
            uncover();
            nav.textContent = "";
            count = 0;
            ui.toc.hidden = true;
            if (note) { const el = document.createElement("div"); el.className = "fv-toc-note"; el.textContent = note; nav.appendChild(el); }
          },
          hide: () => { ui.toc.hidden = true; nav.classList.add("off"); },
          reveal: () => { ui.toc.hidden = count < 2; nav.classList.toggle("off", count < 2); },
          add: (root) => {
            for (const heading of root.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
              const text = heading.textContent.trim();
              if (text === "" || count > FV_TOC_MAX) continue;
              count += 1;
              const el = document.createElement(count > FV_TOC_MAX ? "div" : "button");
              if (count > FV_TOC_MAX) { el.className = "fv-toc-note"; el.textContent = i18n("fv.tocMore"); } else {
                el.type = "button";
                el.className = "fv-toc-item";
                el.dataset.level = heading.tagName[1];
                el.textContent = el.title = text;
                el.addEventListener("click", () => go(heading));
              }
              nav.appendChild(el);
            }
          },
        };
      };

      /**
       * 파일 대상(`file-actions.js`)의 본문을 창에 채운다(2026-12-22) — 마크다운은 서식(정화는 채팅과 같다, `renderMarkdownInto`)과 원문을 오가고,
       *  그 밖의 글은 원문이다(HTML 도 — 웹페이지는 브라우저가 원본을 바로 연다, `openInTab`). 있는 파일인데 글로 못 보여 주면(바이너리) 이유 아래에 받기 등 할 수 있는 동작을 보여 준다.
       * 언제나 첫 부분(`offset=0`)부터 읽는다(2026-12-29) — 뒤가 더 있으면(`next`) 나눠 보여 준다(`showParts`).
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
        const say = (...notes) => {
          ui.note.textContent = notes.filter(Boolean).join(" · ");
          ui.note.hidden = ui.note.textContent === ""; // 할 말이 없으면 빈 띠를 남기지 않는다
        };
        const sentCopy = f.rel !== undefined ? i18n("fv.sentCopy") : "";
        const read = (offset) => fetch("/api/file-view?" + fileTargetQuery(f) + "&offset=" + offset)
          .then((r) => r.json().then((d) => ({ status: r.status, d: d || {}, ok: r.ok && !!d && typeof d.content === "string" })));

        const setWrap = (on) => { ui.file.classList.toggle("fv-wrap", on); ui.wrap.setAttribute("aria-pressed", String(on)); };
        ui.wrap.addEventListener("click", () => setWrap(!ui.file.classList.contains("fv-wrap")));
        const showRaw = (content, line) => {
          ui.file.textContent = "";
          ui.file.scrollTop = 0;
          ui.wrap.hidden = false;
          if (toc !== null) toc.hide();
          renderFileBody(ui.file, content, null, line === undefined ? f.name : "", null, line); // 부분만으로는 주석·글자열을 바르게 해석할 수 없어 색이 없다
        };
        let toc = null;
        let drawing = 0; // 그리는 중에 화면을 바꾸면 옛 그리기가 멈춘다
        /** 서식으로 그린다 → `renderMarkdownInto` 의 결과 · 멈췄으면 null · 해석하지 못했으면 `{ failed: true }`. `visible` 이 거짓이면 어디서 끊는지만 알아낸다(나뉜 글의 원문 보기). */
        const showFormatted = async (content, { visible = true, note, ...how } = {}) => {
          const mine = ++drawing;
          const alive = () => mine === drawing && !stale() && ui.file.isConnected;
          const body = document.createElement("div");
          body.className = "chat-message md fv-md";
          if (visible) {
            ui.file.textContent = "";
            ui.file.scrollTop = 0;
            ui.wrap.hidden = true;
            toc.clear(note);
            ui.file.appendChild(body);
            say(sentCopy, i18n("fv.loading"));
          }
          try {
            const got = await renderMarkdownInto(body, content, {
              ...how,
              docPath: f.path, // 첨부 사본은 `path` 가 없다 — 원본 자리를 모르니 상대 링크는 글자로 남는다
              alive,
              onBlocks: visible ? (el) => { toc.add(el); toc.reveal(); } : undefined,
            });
            if (got !== null && visible) toc.reveal(); // 그린 것이 원문뿐이면 `onBlocks` 가 불리지 않는다
            if (got !== null) body.dataset.mdSrc = got.end === null ? content : content.slice(0, got.end); // 메시지 복사와 같은 계약 — 서식이 아니라 원문을 담는다
            return got;
          } catch { return alive() ? { failed: true } : null; }
        };
        /** 서식을 입히지 못한 뒷부분을 원문으로 잇는다. */
        const appendRest = (content, end) => {
          const body = ui.file.querySelector(".fv-md");
          const pre = document.createElement("pre");
          pre.className = "md-raw";
          setPlainText(pre, content.slice(end));
          body.appendChild(pre);
          body.dataset.mdSrc = content;
        };
        const canFormat = () => fvIsMarkdown(f) && typeof window.marked !== "undefined";

        /**
         * 큰 글을 한 부분씩 — 옮기면 화면을 **바꾼다**(이어 붙이면 요소가 쌓여 멈춘다). 마크다운이 아니면 색·링크 없는 원문이다(부분만으로는 주석을 바르게 해석할 수 없다).
         *  마크다운은 **덩어리의 경계**에서 나눈다(2026-12-30) — 서버가 자른 끝의 덩어리는 뒤가 이어질 수 있어 떼고, 다음 부분을 그 앞 바이트부터 읽는다. 원문으로 봐도 같은 자리다.
         *  지나온 부분은 시작 자리·줄 번호·그때까지의 링크 정의만 기억하고 다시 읽는다. 연 뒤에 파일이 바뀌면 알리기만 한다 — 저절로 처음으로 보내면 자라는 로그는 뒤를 영영 못 본다.
         */
        const showParts = (head, formatted) => {
          const bar = document.createElement("div");
          bar.className = "fv-parts";
          const button = (key, onClick) => {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "fv-jump";
            b.textContent = i18n(key);
            b.addEventListener("click", onClick);
            return b;
          };
          const at = [{ offset: 0, line: 1 }];
          let part = head;
          let after; // 다음 부분의 시작 — 마지막이면 undefined
          let rawOnly = formatted ? "" : null; // 마크다운이 아니면 null · 서식을 더 입힐 수 없으면 그 이유
          let changedSaid = "";
          let clipped = "";
          const tell = () => say(sentCopy, i18n(rawOnly === "" ? "fv.splitMd" : "fv.split"), rawOnly, clipped, changedSaid);
          const where = document.createElement("span");
          const again = button("fv.again", ui.reopen);
          again.hidden = true;
          const lock = (busy) => { prev.disabled = busy || at.length === 1; next.disabled = busy || after === undefined; ui.raw.disabled = busy; };
          const bytes = (text) => new TextEncoder().encode(text).length;
          const draw = async () => {
            lock(true);
            const here = at[at.length - 1];
            let { content } = part;
            clipped = "";
            after = part.next === undefined ? undefined : { offset: part.next, line: here.line + content.split("\n").length - 1 };
            // 바이트 자리를 다시 재지 못하면(UTF-8 이 아닌 글) 덩어리 경계에서 이어 읽을 수 없다.
            if (rawOnly === "" && after !== undefined && bytes(content) !== after.offset - here.offset) rawOnly = i18n("fv.mdFailed");
            if (rawOnly === "") {
              const got = await showFormatted(content, { visible: formatted, note: i18n("fv.tocPart"), split: true, more: after !== undefined, refs: here.refs });
              if (got === null) return;
              if (got.failed || (got.stuck && after !== undefined)) rawOnly = i18n("fv.mdFailed");
              else {
                if (after !== undefined) {
                  content = content.slice(0, got.end);
                  after = { offset: here.offset + bytes(content), line: here.line + content.split("\n").length - 1, refs: got.refs };
                } else if (got.end !== null && formatted) appendRest(content, got.end);
                if (got.clipped || (got.end !== null && after === undefined)) clipped = i18n("fv.mdRest");
              }
            }
            if (rawOnly) ui.raw.hidden = true;
            if (rawOnly !== "" || !formatted) showRaw(content, here.line);
            where.textContent = i18n("fv.part", { total: fmtBytes(part.size), from: fmtBytes(here.offset), to: fmtBytes(after === undefined ? part.size : after.offset) });
            tell();
            lock(false);
          };
          const go = async (to, move) => {
            lock(true);
            const got = await read(to.offset).catch(() => ({ ok: false, d: {} }));
            if (!bar.isConnected) return; // 창을 닫았다
            const was = rawOnly;
            if (got.status === 409 || (got.ok && got.d.version !== head.version)) {
              again.hidden = false;
              changedSaid = i18n("fv.changed");
              if (rawOnly === "") rawOnly = i18n("fv.mdFailed"); // 기억한 자리와 링크 정의는 옛 파일의 것이다
            }
            if (got.ok) { move(); part = got.d; } else {
              showToast(got.d.error || i18n("fv.failed"), "warn");
              if (rawOnly === was) { tell(); lock(false); return; } // 보던 화면과 자리를 그대로 둔다
            }
            await draw();
          };
          const prev = button("fv.prev", () => go(at[at.length - 2], () => at.pop()));
          const next = button("fv.next", () => { const to = after; return go(to, () => at.push(to)); });
          bar.append(prev, where, next, again);
          (toc !== null ? ui.file.parentElement : ui.file).before(bar);
          if (formatted) toggleRaw((on) => { formatted = on; return draw(); });
          return draw();
        };
        /** 머리의 «원문/서식» 단추. */
        const toggleRaw = (draw) => {
          let formatted = true;
          const label = () => { ui.raw.textContent = i18n(formatted ? "fv.showRaw" : "fv.showFormatted"); };
          ui.raw.hidden = false;
          ui.raw.addEventListener("click", () => { formatted = !formatted; label(); void draw(formatted); });
          label();
        };
        ui.note.textContent = i18n("fv.loading");
        return read(0)
          .then(async ({ ok, status, d }) => {
            if (stale()) return;
            if (!ok) {
              unavailable(i18n("fv.unavailableRead", { reason: d.error || i18n("fv.failed") }));
              if (status === 415) showActions();
              return;
            }
            if (typeof d.size === "number") f.bytes = d.size; // 경로 링크는 크기를 몰랐다 — ⋯ 의 «내용 복사» 가 이것을 본다
            setWrap(fvWrapsText(f));
            const format = canFormat();
            if (format) toc = createFileToc(ui);
            if (!ui.asPage) fvToc = toc;
            if (d.next !== undefined) { await showParts(d, format); return; }
            if (!format) { say(sentCopy); showRaw(d.content); return; }
            const draw = async (formatted) => {
              if (!formatted) { drawing += 1; say(sentCopy); showRaw(d.content); return; }
              const got = await showFormatted(d.content);
              if (got === null) return;
              if (got.failed) { ui.raw.hidden = true; showRaw(d.content); say(sentCopy, i18n("fv.mdFailed")); return; }
              if (got.end !== null) appendRest(d.content, got.end);
              say(sentCopy, got.end !== null || got.clipped ? i18n("fv.mdRest") : "");
            };
            toggleRaw(draw);
            await draw(true);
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
        const tocButton = document.createElement("button");
        const wrap = document.createElement("button");
        const more = document.createElement("button");
        const own = fileTarget ? { ...fileTarget, view: "shown" } : null; // 이 화면이 연 파일 — 메뉴에서 «미리 보기»·«열기» 가 빠진다
        if (fileTarget) {
          title.title = title.textContent;
          raw.type = "button";
          raw.className = "fv-jump fv-raw";
          raw.hidden = true;
          for (const [b, key] of [[tocButton, "fv.toc"], [wrap, "fv.wrap"]]) {
            b.type = "button";
            b.className = "fv-jump";
            b.textContent = i18n(key);
            b.hidden = true;
            head.insertBefore(b, close);
          }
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
          const reopen = () => { if (asPage) location.reload(); else void openFileView(null, fileTarget); };
          return fillFileTarget(own, { note, file, raw, toc: tocButton, wrap, asPage, reopen });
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
