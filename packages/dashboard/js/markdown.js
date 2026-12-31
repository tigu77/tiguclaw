      // ── 마크다운 렌더(봇 답변 전용) ──────────────────────────────────────
      // 봇 출력은 신뢰경계 밖(모델이 <script>·onerror·javascript: 토해낼 수 있음).
      // marked 는 sanitize 안 함 → DOMParser 화이트리스트 재구성으로 안전 태그/속성만 통과.
      // 구멍 우려 시 DOMPurify(min) 1파일 동봉으로 승격: marked.parse→DOMPurify.sanitize 로 교체.
      const MD_ALLOWED_TAGS = new Set([
        "p","br","strong","em","b","i","code","pre","ul","ol","li",
        "blockquote","h1","h2","h3","h4","h5","h6","a","hr","del","s",
        "table","thead","tbody","tr","th","td","span",
        // 2026-08-27 추가 — 전부 **marked 가 이미 만들거나 통과시키던 것**이고, 여기서만
        // 죽고 있었다(실측). 값은 있는데 도달 경로가 0이던 부류.
        "input",              // GFM 체크박스 `- [ ]` (아래 정책이 disabled 를 강제한다)
        "details","summary",  // 접기 — 긴 답변에서 실제로 유용
        "kbd",                // 단축키 표기
      ]);
      const MD_SAFE_HREF = /^(https?:|mailto:)/i;
      // 화면에 그리지 않는 요소 — 안의 글자는 본문이 아니다(CSS·스크립트·문서 제목). 풀어 놓으면(unwrap) 그 글자가 드러난다
      //  (2026-10-28: 오류 안내에 실린 HTML 오류 페이지의 제목·CSS 가 채팅에 그대로 보였다). 내용째 버린다.
      const MD_HIDDEN_TAGS = new Set([
        "script","style","title","template","noscript","iframe","object","embed","noembed","noframes",
      ]);

      /**
       * **태그별 속성 정책** — 값까지 본다 (2026-08-27).
       *
       * ★종전엔 "모든 속성 제거 후 `a.href`·`code.class` 만 if 두 개로 복원" 이었다. 태그가
       *  늘 때마다 분기가 붙는 모양이라, 그 자체가 다음 실수의 자리다. 데이터로 바꾼다.
       * ★기본은 여전히 **전부 제거**다 — 여기 적힌 것만 살아남는다(allowlist, denylist 아님).
       *  값 검사까지 하는 이유: 속성 이름만 보면 `type="image"` 같은 게 통과한다.
       */
      const MD_ATTR_POLICY = {
        a: {
          href: (v) => (MD_SAFE_HREF.test(v.trim()) ? v.trim() : null),
        },
        code: {
          // 하이라이터가 언어 판별에 쓴다.
          class: (v) => (/^language-[\w#+.\-]+$/.test(v.trim()) ? v.trim() : null),
        },
        // ★체크박스는 **읽기 전용**이어야 한다. 모델이 만든 문서일 뿐이고, 누를 수 있으면
        //  사용자가 "체크하면 뭔가 된다" 고 오해한다(아무 일도 안 난다). `disabled` 는
        //  아래에서 **무조건** 붙인다 — marked 가 빼먹어도 우리가 강제한다.
        input: {
          type: (v) => (v.trim().toLowerCase() === "checkbox" ? "checkbox" : null),
          checked: () => "",
        },
        // 표 정렬 — marked 가 `align="left|center|right"` 로 준다.
        th: { align: (v) => (/^(left|center|right)$/i.test(v.trim()) ? v.trim().toLowerCase() : null) },
        td: { align: (v) => (/^(left|center|right)$/i.test(v.trim()) ? v.trim().toLowerCase() : null) },
        details: { open: () => "" },
      };
      /**
       * 링크 주소 → **이 컴퓨터의 절대 경로** 또는 null(2026-12-22 설계 §5.2). 순수 함수.
       *  받는 것: `/…` · `C:\…`·`C:/…` · 호스트가 빈 `file:///…`. 상대 경로·`~` 는 기준 폴더를 몰라 안 받는다.
       *  ★`//host`·`\\host` 는 거절 — Windows 에선 누르는 것만으로 다른 서버에 접속한다. 퍼센트 인코딩으로 감춘 것도 걸리게 **푼 뒤에** 본다.
       *  끝의 위치 표시(`:12`·`:12:3`·`#L12`·`#L12C3` 와 그 범위 `:12-20`·`#L12-L20`·`#L12-20`)는 푼 이름에 섞이기 전에 뗀다. 퍼센트는 한 번만 푼다.
       */
      const localPathFromHref = (raw) => {
        if (typeof raw !== "string") return null;
        let p;
        try { p = decodeURIComponent(raw.trim().replace(/(?::\d+){1,2}(?:-\d+(?::\d+)?)?$|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/, "")); } catch { return null; }
        // 제어 문자·글 방향을 뒤집는 문자 — 보이는 이름과 여는 파일이 달라진다.
        if (/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(p)) return null;
        if (/^file:\/\/\//i.test(p)) p = p.slice(7).replace(/^\/(?=[A-Za-z]:[\\/])/, "");
        if (/^[\\/]{2}/.test(p)) return null;
        return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) ? p : null;
      };
      /**
       * 마크다운 **파일** 속 링크 → 절대 경로 또는 null(2026-12-27 설계 §15). 상대 주소는 그 문서(`docPath`)가 있는 폴더에서 찾는다.
       *  문서의 자리를 모르면(채팅·첨부 사본) 짐작하지 않고 절대 경로만 받는다. 상대 주소의 `#…` 은 문서 안의 자리라 뗀다(이름의 `#` 은 `%23`).
       *  ★`이름:` 으로 시작하면 다른 앱의 주소이거나 `C:a` 라서 안 받는다. 점이 들면 파일 이름이다(`a.ts:12`).
       */
      const linkedFilePath = (raw, docPath) => {
        const abs = localPathFromHref(raw);
        if (abs !== null || !docPath || typeof raw !== "string") return abs;
        const ref = raw.trim().replace(/#.*$/, "");
        if (ref === "" || /^(?:[\\/]|%5C|%2F|~(?:[\\/]|$)|[a-z][a-z0-9+-]*:)/i.test(ref)) return null;
        const windows = /^[a-z]:/i.test(docPath);
        const dir = docPath.replace(windows ? /[^\\/]*$/ : /[^/]*$/, "");
        const joined = localPathFromHref(encodeURIComponent(dir) + ref); // 풀기·거절 규칙은 절대 경로와 같은 한 곳
        if (joined === null) return null;
        const sep = windows ? "\\" : "/";
        const parts = []; // 맨 앞 조각(빈 글자 또는 `C:`)은 `..` 로도 안 지워진다
        for (const part of joined.split(windows ? /[\\/]/ : "/")) {
          if (part === "..") { if (parts.length > 1) parts.pop(); }
          else if (parts.length === 0 || (part !== "" && part !== ".")) parts.push(part);
        }
        // 줄인 뒤의 경로도 같은 판정을 받는다 — `..` 를 줄이고 나서야 다른 서버 모양(`/\host`)이 되는 것이 있다.
        return localPathFromHref(encodeURIComponent(parts.length === 1 ? parts[0] + sep : parts.join(sep)));
      };
      // 미닫힌 코드펜스(``` 홀수) 봉합 — 답변에 ``` 하나만 있어도 깨진 HTML 방지(렌더용 복사본만).
      const sealFences = (src) => {
        const fences = (src.match(/^```/gm) || []).length;
        return fences % 2 === 1 ? src + "\n```" : src;
      };
      const sanitizeMarkdownHtml = (html, docPath) => sanitizeMarkdownDoc(new DOMParser().parseFromString(html, "text/html"), docPath);
      const sanitizeMarkdownDoc = (doc, docPath) => {
        const walk = (node) => {
          // 자식 스냅샷(순회 중 교체로 인한 라이브 컬렉션 변동 방지).
          for (const child of Array.from(node.childNodes)) {
            if (child.nodeType === 1) {
              const tag = child.tagName.toLowerCase();
              if (MD_HIDDEN_TAGS.has(tag)) {
                // 내용째 버린다 — 안의 글자는 되살리지 않는다(닫히지 않은 요소가 뒤 본문을 삼키는 건 아래
                //  `closeRawTextAtBlockEnd` 가 마크다운 블록 경계에서 막는다).
                node.removeChild(child);
                continue;
              }
              if (!MD_ALLOWED_TAGS.has(tag)) {
                // 미허용 태그 = unwrap(자식 텍스트/노드는 보존, 통째 drop 아님).
                walk(child);
                while (child.firstChild) node.insertBefore(child.firstChild, child);
                node.removeChild(child);
                continue;
              }
              // 정책에 통과한 값만 **먼저 뜨고**, 나머지는 전부 지운 뒤 되돌린다.
              const policy = MD_ATTR_POLICY[tag] || {};
              const keep = {};
              for (const name of Object.keys(policy)) {
                const raw = child.getAttribute(name);
                if (raw === null) continue;
                const ok = policy[name](raw);
                if (ok !== null && ok !== undefined) keep[name] = ok;
              }
              // 웹 링크로 통과하지 못한 주소만 로컬 경로로 본다 — 주소(`href`)는 그대로 버린다(브라우저가 이동하지 않는다).
              const filePath = tag === "a" && keep.href === undefined ? linkedFilePath(child.getAttribute("href"), docPath) : null;
              for (const attr of Array.from(child.attributes)) {
                child.removeAttribute(attr.name);
              }
              for (const [name, value] of Object.entries(keep)) {
                child.setAttribute(name, value);
              }
              if (tag === "a" && child.hasAttribute("href")) {
                child.setAttribute("target", "_blank");
                child.setAttribute("rel", "noopener noreferrer");
              }
              if (filePath !== null) {
                // 누르기·메뉴는 문서의 위임 처리기가 받는다(file-actions.js). 모델이 쓴 같은 속성은 위에서 지워졌다.
                child.setAttribute("data-file-path", filePath);
                child.setAttribute("role", "button");
                child.setAttribute("tabindex", "0");
              }
              if (tag === "input") {
                // ★타입이 안 남았으면(=checkbox 가 아니었으면) 요소 자체를 버린다. 그리고
                //  살아남았어도 **항상** 비활성 — 우리가 강제하지 marked 를 믿지 않는다.
                if (child.getAttribute("type") !== "checkbox") {
                  node.removeChild(child);
                  continue;
                }
                child.setAttribute("disabled", "");
              }
              walk(child);
            } else if (child.nodeType !== 3) {
              // 텍스트(3) 외 코멘트/기타 노드 제거.
              node.removeChild(child);
            }
          }
        };
        walk(doc.body);
        return doc.body.innerHTML;
      };
      /**
       * **mermaid 다이어그램 렌더** — 나타났을 때만 3.4MB 를 받는다 (2026-08-27).
       *
       * ★사용자 요청. 종전엔 `` ```mermaid `` 가 그냥 코드 블록으로 떴다(원문이 회색 상자에).
       *
       * ★**sanitize 를 건드리지 않는다.** 입력은 이미 정화된 코드 블록의 **텍스트**이고,
       *  mermaid 가 만든 SVG 는 우리가 만든 컨테이너에 넣는다. 화이트리스트에 `svg` 를
       *  여는 쪽이 훨씬 위험하다 — 거기엔 `foreignObject`·이벤트 핸들러가 들어올 수 있고,
       *  그 자리가 지금 XSS 방어의 전부다.
       * ★`securityLevel:"strict"` — 라벨을 이스케이프하고 클릭 핸들러를 끈다. 모델 출력은
       *  신뢰 입력이 아니다. (실측: 생성된 SVG 에 `<script>` 0개.)
       * ★실패해도 **원문이 남는다** — 코드 블록을 지우고 그리는 게 아니라, 성공했을 때만
       *  바꿔치운다. 문법 오류 하나로 내용이 사라지면 안 된다.
       */
      /**
       * 배경이 밝으면 mermaid 도 밝게 — 화면에서 **읽는다**.
       *
       * ★`body` 의 `backgroundColor` 를 보면 안 된다: 실측 `rgba(0, 0, 0, 0)` 로 **투명**이다
       *  (색은 `--bg` 토큰이 칠한다). 그걸 읽고 "어둡다" 로 판정하면 밝은 테마에서 다이어그램만
       *  까맣게 뜬다 — 첫 판이 정확히 그랬다.
       * ★테마 **이름**을 열거하지 않는다(dark/light/…). 사용자가 만든 테마에서 바로 갈린다.
       *  판정은 `--bg` 의 밝기 하나다.
       */
      const mermaidTheme = () => {
        try {
          const raw = getComputedStyle(document.documentElement)
            .getPropertyValue("--bg")
            .trim();
          let r, g, b;
          const hex = /^#([0-9a-f]{6})$/i.exec(raw);
          const rgb = /rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(raw);
          if (hex) {
            const n = parseInt(hex[1], 16);
            r = (n >> 16) & 255; g = (n >> 8) & 255; b = n & 255;
          } else if (rgb) {
            r = +rgb[1]; g = +rgb[2]; b = +rgb[3];
          } else {
            return "dark"; // 못 읽으면 제품 기본(어두움) 쪽.
          }
          return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.5 ? "default" : "dark";
        } catch {
          return "dark";
        }
      };

      /**
       * mermaid 초기화 — **매번 다시 부른다**(테마가 바뀔 수 있다).
       *
       * ★`htmlLabels:false` 가 핵심이다 (2026-08-27 적대 검토 F1). 기본값(`true`)이면 라벨을
       *  `<foreignObject>` 안 **HTML 로** 그리는데, 거기 `<img src>` 를 쓰면 렌더되는 순간
       *  **임의 호스트로 요청이 나간다** — 사용자 클릭 없이, 조용히(열람 사실·IP·UA 유출).
       *  실측: 요청 2건 → `htmlLabels:false` 로 **0건**(foreignObject 도 0).
       *  ★이 커밋이 `img[src]` 를 "정책 설계가 먼저" 라며 일부러 미뤘는데, mermaid 가 그
       *   결정을 옆문으로 우회하고 있었다. 정문만 잠근 셈이었다.
       */
      const initMermaid = (m) =>
        m.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          htmlLabels: false,
          flowchart: { htmlLabels: false },
          theme: mermaidTheme(),
        });

      /**
       * mermaid 산출 SVG 를 **우리 정책에 한 번 더 통과**시킨다 (적대 검토 F1·F2).
       *
       * ★`htmlLabels:false` 로 정문은 닫혔지만, 그건 **설정 하나에 기댄 것**이다. 다이어그램
       *  타입이 늘거나 상류 기본값이 바뀌면 조용히 되살아난다. 그래서 **결과물을 본다.**
       * ★링크: mermaid 앵커엔 `target`·`rel` 이 **없다**(실측 속성 `xlink:href,data-look,
       *  transform`). 그대로 두면 같은 화면 안에서 링크 정책이 둘이 되고, 클릭하면 대시보드
       *  탭 자체가 남의 URL 로 이동한다. 우리 `a` 정책(스킴 검사 + 새 탭 + noopener)을 먹인다.
       */
      const hardenMermaidSvg = (root) => {
        for (const el of root.querySelectorAll("img, image, iframe, foreignObject, script")) {
          el.remove();
        }
        for (const a of root.querySelectorAll("a")) {
          const raw = a.getAttribute("xlink:href") ?? a.getAttribute("href") ?? "";
          const ok = MD_ATTR_POLICY.a.href(raw);
          a.removeAttribute("xlink:href");
          a.removeAttribute("href");
          if (ok === null) continue; // 스킴 탈락 — 링크가 아니라 그냥 글자로 남는다.
          a.setAttribute("href", ok);
          a.setAttribute("target", "_blank");
          a.setAttribute("rel", "noopener noreferrer");
        }
      };

      let mermaidLoading = null;
      const loadMermaid = () => {
        if (window.mermaid) return Promise.resolve(window.mermaid);
        if (mermaidLoading) return mermaidLoading;
        mermaidLoading = new Promise((resolve, reject) => {
          const el = document.createElement("script");
          el.src = "/mermaid.min.js";
          el.onload = () => resolve(window.mermaid || null);
          el.onerror = () => reject(new Error("mermaid load failed")); // 내부 신호(catch 가 삼킨다) — 화면 문구 아님
          document.head.appendChild(el);
        }).then((m) => {
          // ★테마를 **화면에서 읽는다** — 못박으면 반대 테마에서 다이어그램만 따로 논다
          //  (헤드리스 실증에서 밝은 화면에 어두운 다이어그램이 떴다).
          //  판정은 배경색 밝기 하나 — 테마 이름을 열거하면 사용자가 만든 테마에서 갈린다
          //  ([[feedback_hand_maintained_lists]]).
          if (m) initMermaid(m);
          return m;
        });
        return mermaidLoading;
      };

      let mermaidSeq = 0;
      const renderMermaidBlocks = (root) => {
        const blocks = Array.from(root.querySelectorAll("pre > code.language-mermaid"));
        if (blocks.length === 0) return; // ★안 쓰면 로드도 안 한다.
        loadMermaid()
          .then(async (m) => {
            if (!m) return;
            for (const code of blocks) {
              const pre = code.parentElement;
              if (!pre || pre.dataset.mermaidDone === "1") continue;
              pre.dataset.mermaidDone = "1"; // 재렌더(스크롤 가상화)에서 두 번 그리지 않게.
              const rid = `md-mermaid-${++mermaidSeq}`;
              try {
                initMermaid(m); // ★테마는 매 렌더 다시 읽는다(F4 — 전환 후에도 옛 테마로 그려졌다).
                const { svg } = await m.render(rid, code.textContent || "");
                const box = document.createElement("div");
                box.className = "md-mermaid";
                box.innerHTML = svg;
                hardenMermaidSvg(box); // ★산출물을 우리 정책에 통과시킨다(F1·F2).
                pre.replaceWith(box);
              } catch {
                // 문법 오류 등 — 원문 코드 블록을 그대로 둔다(사용자가 무엇이 왔는지는 봐야 한다).
                pre.dataset.mermaidDone = "";
              } finally {
                // ★mermaid 가 렌더용 임시 노드를 body 에 남긴다 — 실패 시 특히(실측: 20회에
                //  21개, DOM +264 노드). 상시 떠 있는 화면이라 단조 증가한다. 우리가 치운다.
                for (const id of [rid, `d${rid}`]) {
                  const leaked = document.getElementById(id);
                  if (leaked && leaked.parentElement === document.body) leaked.remove();
                }
              }
            }
          })
          .catch(() => {
            /* 로드 실패(오프라인 아님 — 로컬 파일) — 코드 블록 그대로. */
          });
      };

      // 코드블록 하이라이팅 — vendored highlight.js(window.hljs). sanitize 후 DOM 의 pre code 를
      // 언어(language-* 클래스, 없으면 자동감지)로 하이라이트. hljs 미로드 시 무해 스킵.
      const highlightCodeBlocks = (root, max = Infinity) => { // `max` 글자가 넘는 블록은 색 없이 — 언어 없는 블록의 자동 감지가 길이만큼 걸린다.
        if (typeof window.hljs === "undefined") return;
        try {
          root.querySelectorAll("pre code").forEach((el) => {
            if (el.textContent.length > max) return;
            try { window.hljs.highlightElement(el); } catch {}
          });
        } catch {}
      };

      // ★코드블록 복사 버튼 (2026-08-06 사용자 요청) — 명령어를 손으로 긁어 옮기던 것.
      //  클릭 핸들러는 **위임 하나**로 끝낸다(아래 installCodeCopy). 블록마다 리스너를 달면
      //  채팅 가상화가 DOM 을 끊임없이 만들고 지우므로 그만큼 누수한다.
      //  대상은 `pre > code` 뿐 — 인라인 `code` 에는 안 붙인다(문장 중간에 버튼이 뜬다).
      const decorateCodeBlocks = (root) => {
        try {
          root.querySelectorAll("pre").forEach((pre) => {
            if (!pre.querySelector("code")) return;
            if (pre.querySelector(":scope > .code-copy")) return; // 멱등(재렌더 안전).
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "code-copy";
            btn.title = i18n("common.copy");
            btn.textContent = i18n("common.copy");
            pre.appendChild(btn);
            pre.classList.add("has-copy");
          });
        } catch {}
      };
      // 위임 클릭 — 문서에 1회만 설치. 클립보드 API 는 보안 컨텍스트에서만 있으므로
      // (127.0.0.1·https 는 OK, 평문 LAN IP 접속은 아님) 실패 시 textarea 폴백으로 내려간다.
      // ★조용히 실패하지 않는다 — 못 하면 버튼이 "실패" 를 말한다.
      let codeCopyInstalled = false;
      const installCodeCopy = () => {
        if (codeCopyInstalled) return;
        codeCopyInstalled = true;
        // ★캡처 단계다(2026-12-30) — 도구 스텝은 클릭에서 접히고 전파를 막는다. 버블을 기다리면 복사 대신 접히거나 여기까지 안 온다.
        document.addEventListener("click", (e) => {
          const btn = e.target && e.target.closest && e.target.closest(".code-copy");
          if (!btn) return;
          e.preventDefault();
          e.stopPropagation();
          const pre = btn.closest("pre");
          const code = pre && pre.querySelector("code");
          if (!code) return;
          const text = code.textContent || "";
          const done = (ok) => {
            btn.textContent = ok ? i18n("md.copied") : i18n("md.failed");
            btn.classList.toggle("ok", ok);
            setTimeout(() => { btn.textContent = i18n("common.copy"); btn.classList.remove("ok"); }, 1400);
          };
          const fallback = () => done(copyTextBySelection(text));
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => done(true), fallback);
          } else {
            fallback();
          }
        }, true);
      };

      /**
       * 마크다운 **기호를 걷어낸 평문** — 한 줄 프리뷰용(렌더가 아니다).
       *
       * ★쓰는 자리: 검색 결과 카드, 전체 활동의 접힌 한 줄. 둘 다 **한 줄로 눌린 조각**이라
       *  렌더할 블록이 없고, 조각에서 `**` 짝을 맞히려 들면 여는 기호가 잘려 **엉뚱한 구간이
       *  굵어진다**(2026-08-23 실측 2회). 틀린 강조는 안 한 것보다 나쁘다.
       * ★한 곳에 둔다 — 종전엔 검색 쪽에만 있었고, 전체 활동은 `**` 를 그대로 노출했다.
       *  같은 질문("한 줄에 어떻게 보일까")에 화면마다 다른 답을 주던 자리다.
       * 파서를 안 쓴다(정규식만) — 200라인 일괄 렌더에서도 비용이 없다.
       */
      const stripMarkdownText = (raw) => {
        // ★센티널로 NUL 을 쓰므로 **입력의 NUL 을 먼저 없앤다** (2026-08-24 6라운드).
        //  안 없애면 사용자 입력이 센티널을 위조해 다른 코드스팬 내용이 복제되거나
        //  (`\u00000\u0000` → 앞의 코드스팬 내용) 그 자리가 조용히 삭제된다.
        //  실측 도달 0줄(289,645줄)이지만 도구 출력 경유는 원리적으로 가능하다.
        let t = String(raw ?? "").replace(/\u0000/g, "");
        t = t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");   // [글자](url) → 글자
        t = t.replace(/(^|\n)\s*#{1,6}\s+/g, "$1");         // 제목 — **줄머리만**
        t = t.replace(/(^|\n)\s*>\s+/g, "$1");              // 인용부호 — 줄머리만
        t = t.replace(/```[a-zA-Z0-9_+-]*\n?/g, "");         // 펜스(+언어 토큰까지)
        // ★코드스팬 안은 **강조 규칙이 닿지 않는다** (2026-08-24 라이브 실측).
        //  종전엔 백틱을 먼저 벗기고 그 안의 글로브가 강조로 먹혔다:
        //  `` `*핫딜*웹*` `` → `핫딜웹*`. 백틱은 "여긴 글자 그대로" 라는 표시인데
        //  그걸 벗긴 뒤 해석하면 표시를 무시한 셈이다. 잠깐 들어냈다가 되돌린다.
        const held = [];
        t = t.replace(/`([^`\n]+)`/g, (_m, inner) => {
          held.push(inner);
          return `\u0000${held.length - 1}\u0000`;
        });
        // ★굵게·취소선·코드는 **짝이 맞을 때만** 벗긴다. 종전엔 `split().join()` 으로
        //  무조건 지워서 마크다운이 아닌 글자를 먹었다 (2026-08-23 적대 검토 D2 실측):
        //    `2**10 은 1024` → `210 은 1024`     (수치가 바뀐다)
        //    `5 > 3 이다`     → `5 3 이다`        (부등호 소실)
        //    `echo a > b.txt` → `echo a b.txt`   (셸 리다이렉션 소실)
        //  쓰이는 자리가 **전체 활동 한 줄 프리뷰**라 오는 것은 로그·셸 출력·사용자 문장이
        //  대부분이다 — 거기서 문자가 조용히 사라지면 진단면이 거짓이 된다.
        //  ★그리고 강조 구간은 **공백으로 시작하거나 끝날 수 없다** (2026-08-23 2라운드 D2).
        //   이 줄이 없었을 때 `ls *.md *.ts` 가 `ls .md .ts` 가 됐다 — 여는 `*` 가 공백을
        //   건너 다음 `*` 까지 삼켰다. 셸 글로브 16개 중 12개 파손(`rm -f *.log *.tmp`,
        //   `git add *.ts *.js`, `*.env 와 *.key`…). 마크다운 자신의 규칙이기도 하다.
        //   여는 `**` 도 낱말 안에선 안 연다 — `%h**%s`·`{a**2}` 를 지킨다.
        // ★여는 문맥을 **화이트리스트로 열거하지 않는다** (2026-08-23 3라운드). 종전엔
        //  `(^|[\s(])` 였는데 그 목록에 이 제품이 상시 쓰는 `★`·`·` 도, CJK 구두점도,
        //  `「`·`[`·`▸` 도 없었다 — 실측: docs 4,399줄 중 `**` 가 화면에 그대로 남는 줄이
        //  **커밋 전 251 → 후 316(+26%)**, 전체 활동 뷰에선 147/147 이 raw 였다. 막으려던 건
        //  **낱말 안에서 여는 것**(`%h**%s`·`{a**2}`)뿐이니 그것만 말한다 — 열거 대신 판정.
        // ★여는 문맥 판정 — **4판이 너무 넓었다** (2026-08-23 4라운드, 111,833줄 코퍼스 실측).
        //  `(?<![\p{L}\p{N}_])` 로 넓히니 `/ = ' [ .` 뒤에서도 `_` 가 강조를 열어
        //  **`_` 소실 361줄**(3판 4줄) — `_workspace/phase4_canUseTool_spike.md` →
        //  `workspace/phase4_canUseToolspike.md`, `cp *.log /tmp/_bk_/` → `cp .log /tmp/_bk/`.
        //  이득(남던 `**` 가 사라진 줄) 311줄보다 **손실이 컸다.** 넓힌 판정이 좁은 열거보다
        //  안전해 보였지만, 이 함수는 로그·경로·셸이 오는 자리라 반대였다.
        //  고친 축 셋:
        //   ①구분자(`*`·`~`) 뒤에선 안 연다 — `③**굵게**` 의 안쪽 `*` 가 반쪽만 벗겨
        //     `③*굵게*` 가 되던 것(확정 51줄, 46줄이 `①②③` 표기)을 막는다
        //   ②숫자는 **십진수만** 막는다(`\p{Nd}`) — `2**10` 은 지키고 `③**굵게**` 는 연다
        //     (`③` 은 `\p{No}` 라 종전엔 통째로 막혀 raw 로 남았다)
        //   ③`_` 는 **닫는 쪽 문맥을 요구**한다(CommonMark 도 낱말 안 `_` 강조를 금한다).
        //     `*` 만 조사 밀착(`*중요*한`)을 허용한다 — 한국어 때문에 필요한 건 `*` 뿐이다.
        //  ★7판: 따옴표·`=`·`/`·`.` 뒤에서도 안 연다 (2026-08-24, 라이브 실측).
        //   6판까지는 이 넷이 열려 있어 **한 줄의 두 번째 글로브까지 삼켰다** —
        //     `--include="*.ts" --include="*.mjs"` → `--include=".ts" --include="*.mjs"`
        //     `["node_modules/**", "dist/**"]`      → `["node_modules/", "dist/"]`
        //     `s/(TOKEN=.{4}).*/\1…/;s/(KEY=.{4}).*/\1…/` → 정규식 의미가 바뀐다
        //   라이브 코퍼스 17,408항목에서 `*` 파손 3판 3건 → 6판 **28건**. 즉 내가
        //   "현재 판이 이전 판을 엄격히 지배한다" 고 적은 것은 **거짓이었다** — 손으로
        //   고른 케이스 표에서만 참이었다. 줄 문맥 결함은 단일 토큰 표에 안 나타난다.
        const NOT_WORD_BEFORE = "(?<![\\p{L}\\p{Nd}_*~\"'=/.])";
        //  ★한때 "강조 구간은 따옴표를 건너뛰지 않는다"(NO_QUOTE)를 넣었다가 **뺐다**
        //   (2026-08-24 6라운드). 근거로 "진짜 강조 안에 따옴표가 오는 일은 드물다" 고
        //   적었는데 라이브 실측이 정반대였다 — **1,120줄**이 그 형태였고
        //   (`**1. 앱 내 "구매(Buy)" 기능**`), 화면에 `**` 가 그대로 남는 줄이
        //   3판 322 → 1,564 로 **4.9배** 늘었다. 프리뷰의 본업을 후퇴시킨 것이다.
        //   그리고 그건 **필요도 없었다**: 인용된 글로브 사례는 전부 여는 판정
        //   (`"'=/.`)이 이미 막는다 — 따옴표 **뒤에서 안 열리므로** 건너뛸 일이 없다.
        //   ★교훈: "드물다" 를 재지 않고 적었다. 이 파일에서 그 실수만 두 번째다.
        const CLOSE_CTX = "(?=[\\s).,!?]|$)"; // `_` 전용 — 낱말 안에서 닫지 않는다.
        const EDGE_B = "[^*\\s\\n]";   // 굵게 양끝 — `_` 허용(`**_중첩_**`)
        const EDGE_I = "[^*_\\s\\n]";  // 기울임 양끝
        // ★안쪽 문자 클래스는 **그 구분자를 배제**해야 한다 (2026-08-23 5차 검토).
        //  하나로 공유하니 `_` 규칙의 안쪽이 `_` 를 허용해 한 줄에 기울임이 둘이면
        //  **병합**됐다: `run _foo_ then _bar_` → `run foo_ then _bar`(3판은 정상).
        //  리팩터가 계약을 조용히 넓힌 것이고, 커밋 메시지에도 주석에도 없었다.
        const span = (e, inner) => `(${e}|${e}[^${inner}\\n]*${e})`;
        // `***굵은기울임***` 은 안쪽이 `*` 로 시작해 아래 둘로는 못 잡는다 — 먼저 접는다.
        t = t.replace(
          new RegExp(`${NOT_WORD_BEFORE}\\*\\*\\*${span(EDGE_I, "*")}\\*\\*\\*`, "gu"),
          "$1",
        );
        t = t.replace(
          new RegExp(`${NOT_WORD_BEFORE}\\*\\*${span(EDGE_B, "*")}\\*\\*`, "gu"),
          "$1",
        );
        t = t.replace(
          new RegExp(`${NOT_WORD_BEFORE}~~([^~\\s\\n]|[^~\\s\\n][^~\\n]*[^~\\s\\n])~~`, "gu"),
          "$1",
        );
        // (코드스팬은 위에서 이미 들어냈다 — 여기선 할 일이 없다.)
        t = t.replace(
          new RegExp(`${NOT_WORD_BEFORE}\\*${span(EDGE_I, "*")}\\*`, "gu"),
          "$1",
        ); // *기울임* — 조사 밀착 허용(한국어)
        t = t.replace(
          new RegExp(`${NOT_WORD_BEFORE}_${span(EDGE_I, "*_")}_${CLOSE_CTX}`, "gu"),
          "$1",
        ); // _기울임_ — 낱말 안에서 닫지 않는다(경로·식별자 보호)
        t = t.replace(/\u0000(\d+)\u0000/g, (_m, i) => held[Number(i)] ?? "");
        return t.replace(/\s+/g, " ").trim();
      };

      // raw-text 요소 — HTML 파서는 맞는 닫는 태그가 나올 때까지 뒤의 글 전부를 그 안의 글자로 넣는다. 닫히지 않은 채 오면
      //  (예: 200자로 잘린 오류 페이지의 `<style>`) **뒤따르는 문단까지** 삼킨다. 마크다운 블록 끝에서 닫아 그 블록 안에 가둔다.
      //  코드 블록·인라인 코드 안의 `<` 는 marked 가 이미 `&lt;` 로 바꿔 여기 걸리지 않는다.
      const MD_RAW_TEXT_OPEN = /<(script|style|title|textarea|xmp|iframe|noembed|noframes)\b[^>]*>/gi;
      const closeRawTextAtBlockEnd = (html) => {
        MD_RAW_TEXT_OPEN.lastIndex = 0;
        for (let m; (m = MD_RAW_TEXT_OPEN.exec(html)); ) {
          const close = new RegExp("</" + m[1] + "[\\s/>]", "i");
          const at = html.slice(MD_RAW_TEXT_OPEN.lastIndex).search(close);
          if (at < 0) return html + "</" + m[1] + ">";
          MD_RAW_TEXT_OPEN.lastIndex += at;
        }
        return html;
      };
      /**
       * 링크 주소가 `C:\…` 로 적힌 Windows 경로면 `\` 를 **폴더 구분자**로 읽는 marked 토크나이저(2026-12-25).
       *  마크다운은 `\.`·`\_`·`\(` 를 이스케이프로 풀어 `C:\Users\me\.tiguclaw` 가 `C:\Users\me.tiguclaw` 라는 다른 경로가 됐다.
       *  ★글을 미리 고치지 않고 **링크를 읽는 자리**에서 한다 — 코드·일반 글·웹 주소는 marked 가 이미 갈라 두었다.
       *  `C:\\…`(바르게 이스케이프한 것)와 `C:/…` 는 마크다운 규칙 그대로 둔다. `[이름]: 주소` 정의도 같은 길이다.
       */
      const MD_WINDOWS_DEST = /^<?(?:file:\/\/\/)?[a-z]:\\(?!\\)/i;
      const windowsPathTokenizer = (opts) => {
        const tk = new window.marked.Tokenizer(opts);
        for (const [kind, ruleOf] of [["link", (r) => r.inline.link], ["def", (r) => r.block.def]]) {
          const base = tk[kind];
          tk[kind] = (src) => {
            const cap = ruleOf(tk.rules).exec(src);
            const dest = cap ? cap[2] : "";
            if (!MD_WINDOWS_DEST.test(dest)) return base.call(tk, src);
            // 같은 길이의 `/` 로 바꿔 읽힌 뒤 되돌린다 — 괄호 짝을 셀 때도 `\` 에 속지 않는다.
            const at = src.indexOf(dest, src.indexOf(cap[1]) + cap[1].length + 2);
            const token = base.call(tk, src.slice(0, at) + dest.replace(/\\/g, "/") + src.slice(at + dest.length));
            if (!token) return token;
            token.raw = src.slice(0, token.raw.length);
            token.href = token.href.replace(/^(file:\/\/\/)?(.*)$/i, (_m, scheme, p) => (scheme || "") + p.replace(/\/+/g, "\\"));
            return token;
          };
        }
        return tk;
      };
      const markdownOptions = (src) => {
        const opts = Object.assign({}, window.marked.defaults, { gfm: true, breaks: true });
        if (/[a-z]:\\/i.test(src)) opts.tokenizer = windowsPathTokenizer(opts);
        return opts;
      };
      /** 블록마다 따로 HTML 로 만든 뒤 잇고(`marked.parse` 와 같은 결과 — 그 둘을 이은 것이 parse 다) 합친 문서를 한 번에 정화한다. */
      const markdownTokensToHtml = (tokens, links, opts, docPath) => sanitizeMarkdownHtml(tokens.map((t) => markdownBlockHtml(t, links, opts)).join(""), docPath);
      const markdownBlockHtml = (token, links, opts) => {
        const one = [token];
        one.links = links;
        return closeRawTextAtBlockEnd(window.marked.parser(one, opts));
      };
      const renderMarkdown = (src, docPath) => {
        // marked·sanitize 실패 시 평문 폴백(happy-path 금지).
        const opts = markdownOptions(src);
        const tokens = window.marked.lexer(sealFences(src), opts);
        return markdownTokensToHtml(tokens, tokens.links, opts, docPath);
      };
      /**
       * **마크다운 파일을 덩어리씩 그린다** (2026-12-30, 설계 docs/decisions/2026-12-30-large-markdown-preview.md).
       *  막을 것은 문서의 길이가 아니라 한 번에 그리는 양이다 — 덩어리를 먼저 나누고, 맨 위 덩어리마다 인라인·정화를 해서 붙이며 화면에 양보한다.
       *  결과는 `renderMarkdown` 과 같다. 다른 것은 아래 상한을 넘은 자리뿐이고, 그 자리는 원문이 남는다(글을 잃지 않는다).
       */
      const MD_LONG = 200000; // 한 번에 그려도 되는 양(글자). 이보다 긴 문서에만 덩어리·문단·묶음의 상한을 건다.
      const MD_INLINE_MAX = 20000; // 문단 하나 — 인라인 해석은 길이의 제곱으로 는다.
      const MD_CELLS_MAX = 200000; // 문서의 표 칸 합계 — marked 는 짧은 행도 머리 칸 수만큼 채운다(11만 자가 5천만 칸이 된다).
      const MD_REFS_MAX = 5000000; // 참조 링크가 펼치는 주소·제목의 합계(글자) — 긴 정의 하나를 되풀이해 쓰면 결과가 원문의 수천 배가 된다.
      const MD_SPLIT_MS = 5000; // 덩어리 나누기의 시한 — 빈 줄 없는 글·어긋난 표에서 폭주하는 정규식이 있고, 도는 정규식은 작업 스레드를 끝내야만 멈춘다.
      const MD_SLICE_MS = 30; // 이만큼 그리면 화면에 양보한다.
      const MD_BATCH = 4000; // 한 번에 정화할 HTML(글자)
      const MD_TAG_LIKE = /<[a-z!?/]/i;
      const mdNow = () => (typeof performance === "undefined" ? Date.now() : performance.now());

      /** 줄마다 시작 자리 — marked 와 같은 줄바꿈 기준(`\r\n`·`\r`·`\n`). */
      const markdownLineStarts = (text) => {
        const at = [0];
        for (const m of text.matchAll(/\r\n?|\n/g)) at.push(m.index + m[0].length);
        return at;
      };

      /**
       * 맨 위 덩어리로 나눈다 — `tokens[i]` 는 `lines[i]`(0부터) 줄에서 시작하고, 그 인라인은 `lexer.inlineQueue` 의 `queued[i]` 부터다.
       *  `last` = 끝의 빈 줄을 뺀 마지막 덩어리가 시작하는 줄. 링크 정의도 센다 — 뒤가 잘린 글이면 여기부터는 아직 모른다.
       *  ★자리는 토큰의 `raw` 로 못 잰다(정의는 결과에서 빠지고 탭·줄바꿈이 바뀐다). marked 가 덩어리마다 확장에 주는 «남은 글» 로 잰다.
       */
      const splitMarkdown = (src) => {
        const opts = markdownOptions(src);
        const tokenizer = opts.tokenizer || new window.marked.Tokenizer(opts);
        const table = tokenizer.table;
        let cells = 0;
        let clipped = false;
        tokenizer.table = (s) => {
          const cap = tokenizer.rules.block.table.exec(s);
          if (!cap) return undefined;
          const n = cap[1].split("|").length * ((cap[3] || "").split("\n").length + 1);
          if (cells + n > MD_CELLS_MAX) { clipped = true; return { type: "code", raw: cap[0], text: cap[0], lang: "plaintext" }; }
          const token = table.call(tokenizer, s);
          if (token) cells += n;
          return token;
        };
        const lines = [];
        const queued = [];
        let last = 0;
        let seen = null; // 바로 앞 덩어리 — 새 토큰이 됐는지, 앞 문단에 붙었는지는 다음 차례에 안다
        let whole = null; // 탭을 바꾼 뒤의 전체 글 — 줄은 여기까지(`at`) 셌다
        let at = 0;
        let line = 0;
        const settle = (tokens) => {
          const t = tokens[tokens.length - 1];
          if (seen !== null && !(tokens.length === seen.count && t && t.raw.length !== seen.raw)) last = seen.line;
          seen = null;
        };
        opts.tokenizer = tokenizer;
        opts.extensions = { block: [function (rest, tokens) {
          if (tokens !== this.lexer.tokens) return undefined;
          if (whole === null) whole = rest;
          for (; at < whole.length - rest.length; at += 1) if (whole.charCodeAt(at) === 10) line += 1;
          settle(tokens);
          lines[tokens.length] = at > 0 && whole.charCodeAt(at - 1) !== 10 && rest.charCodeAt(0) === 10 ? line + 1 : line; // 앞 덩어리가 줄바꿈 없이 끝나면 이 «빈 줄» 은 그 줄의 꼬리다
          queued[tokens.length] = this.lexer.inlineQueue.length;
          const prev = tokens[tokens.length - 1];
          if (!/^ *(?:\n|$)/.test(rest)) seen = { line, count: tokens.length, raw: prev ? prev.raw.length : 0 };
          return undefined;
        }] };
        const lexer = new window.marked.Lexer(opts);
        const defs = []; // [이름, 정의, 그것이 든 맨 위 덩어리의 줄] — 이름마다 처음 것만(marked 의 규칙)
        lexer.tokens.links = new Proxy(Object.create(null), { set: (own, name, def) => { defs.push([name, def, line]); own[name] = def; return true; } });
        lexer.blockTokens(src.replace(/\r\n?/g, "\n"), lexer.tokens);
        settle(lexer.tokens);
        queued[lexer.tokens.length] = lexer.inlineQueue.length;
        lexer.tokens.links = {}; // 돌려주는 정의는 이 글의 것만 — 아래에서 앞부분의 것과 잇는다
        return { tokens: lexer.tokens, queue: lexer.inlineQueue, defs, lines, queued, last, clipped };
      };

      /**
       * 긴 글은 **작업 스레드에서** 나눈다 — 정규식 한 번이 폭주해도 화면은 멈추지 않고, 시한이 지나면 스레드를 끝낸다(부른 쪽이 원문을 보인다).
       *  스레드의 코드는 이 파일 그대로다(맨 아래). 여기서 하는 것은 글자를 덩어리로 나누는 것뿐이고, 링크·정화·그리기는 화면이 한다.
       */
      const splitMarkdownAside = (src, cancelled) => new Promise((resolve, reject) => {
        const worker = new Worker("/js/markdown.js");
        const finish = (settle, value) => { clearTimeout(limit); clearInterval(watch); worker.terminate(); settle(value); };
        const fail = () => finish(reject, new Error("markdown split failed")); // 내부 신호
        const limit = setTimeout(fail, MD_SPLIT_MS);
        const watch = setInterval(() => { if (cancelled()) finish(resolve, null); }, 200); // 그만둔 글이면 스레드도 바로 끝낸다
        worker.onmessage = ({ data }) => (data ? finish(resolve, data) : fail());
        worker.onerror = worker.onmessageerror = fail;
        worker.postMessage(src);
      });

      /**
       * 묶음을 여기서 끊어도 되나 — 끝에 붙인 표식이 `body` 바로 아래에 남았으면 모두 닫힌 것이다.
       *  표식이 둘인 이유: `<template>` 은 열린 표 안에서도 제자리에 남고, `<i>` 는 안 닫힌 굵게·링크를 이어받는다.
       *  "hidden" = 감추는 태그나 표 안 — 끊으면 감춘 글이 드러나거나 표가 풀린다.
       */
      const MD_END_MARK = '<template data-md-end="1"></template><i data-md-end="1"></i>';
      const markdownOpenState = (doc) => {
        const marks = Array.from(doc.body.querySelectorAll("[data-md-end]"));
        if (marks.length !== 2) return "hidden";
        let state = "closed";
        for (const mark of marks) {
          for (let el = mark.parentElement; el && el !== doc.body; el = el.parentElement) {
            const tag = el.tagName.toLowerCase();
            if (MD_HIDDEN_TAGS.has(tag) || /^(?:table|tbody|thead|tfoot|tr|td|th|select|svg|math)$/.test(tag)) return "hidden";
            if (MD_ALLOWED_TAGS.has(tag)) state = "open"; // 그 밖은 정화기가 벗기는 태그라 끊어도 같다
          }
        }
        for (const mark of marks) mark.remove();
        return state;
      };

      const PLAIN_LINE_CUT = 4000;
      const PLAIN_PIECE = new RegExp(`[^]{${PLAIN_LINE_CUT},}?[ -/:-@[-\`{-~](?!\\p{M})|[^]+`, "gu");
      /**
       * 원문을 글자 그대로 넣는다. 아주 긴 줄은 따로 배치되는 조각(`.plain-cut`)으로 나눈다 — 한글과 공백이 섞인 한 줄은 배치 시간이 길이의 제곱으로 늘어 창이 멈춘다(2026-12-30).
       *  글자는 그대로다. 묶여 보여야 할 글자를 가르지 않게 띄어쓰기·문장 부호 뒤에서만 끊는다(그런 자리가 없는 줄은 길어도 빠르다).
       */
      const setPlainText = (el, text) => {
        el.textContent = "";
        let from = 0; // 아직 넣지 않은 첫 글자
        let at = 0;
        for (const line of text.split("\n")) {
          if (line.length > PLAIN_LINE_CUT) {
            if (at > from) el.appendChild(document.createTextNode(text.slice(from, at)));
            for (const [piece] of line.matchAll(PLAIN_PIECE)) {
              const cut = document.createElement("span");
              cut.className = "plain-cut";
              cut.textContent = piece;
              el.appendChild(cut);
            }
            from = at + line.length;
          }
          at += line.length + 1;
        }
        if (from < text.length) el.appendChild(document.createTextNode(text.slice(from)));
      };

      /** 정화해 넣은 서식의 뒤처리 — 채팅과 파일 미리보기가 함께 쓴다. `max` = 이보다 긴 코드는 색 없이. */
      const dressMarkdown = (el, max) => {
        highlightCodeBlocks(el, max); // 코드블록 언어별 하이라이팅.
        // ★하이라이팅 **뒤에** 붙인다 — hljs.highlightElement 는 code 안만 건드리지만,
        //  버튼을 code 밖(pre 직속)에 두므로 순서가 뒤바뀌어도 안전하게 하려는 것도 겸한다.
        decorateCodeBlocks(el);
        installCodeCopy();
        renderMermaidBlocks(el); // ★비동기 — 실패해도 위 렌더는 이미 끝나 있다.
      };

      const escapeMarkdownText = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

      /**
       * `box` 에 그린다. 첫 몫은 부르는 즉시 그린다(짧은 글은 그걸로 끝난다). 해석이 실패하면 던진다.
       *  `split` = 나뉜 글의 한 부분(크기와 상관없이 긴 글로 다룬다) · `more` = 뒤가 더 있다 — 이어질 수 있는 마지막 덩어리는 그리지 않는다 · `refs` = 앞부분에서 모은 링크 정의.
       *  `onBlocks(el)` = 붙이기 직전의 조각(목차가 제목을 모은다). `alive()` 가 거짓이면 멈추고 null.
       *  → `{ end, stuck, clipped, refs }` — `end` = 그리지 않은 첫 글자의 자리(다 그렸으면 null) · `stuck` = 거기부터는 서식을 입힐 수 없다 · `clipped` = 사이에 원문으로 둔 것이 있다.
       */
      const renderMarkdownInto = async (box, text, { docPath, refs, split, more, onBlocks, alive = () => true } = {}) => {
        const long = split || text.length > MD_LONG;
        const src = more ? text : sealFences(text);
        const { tokens, queue, defs, lines, queued, last, clipped } = (long ? await splitMarkdownAside(src, () => !alive()) : splitMarkdown(src)) || {};
        if (!tokens || !alive()) return null;
        const links = Object.create(refs || null); // 같은 이름은 먼저 나온 정의가 이긴다(marked 의 규칙)
        for (const [name, def, line] of defs) {
          if (more && line >= last) continue; // 그 덩어리는 뒤가 붙으면 정의가 아니거나 주소가 다를 수 있다 — 다음 부분이 다시 읽는다
          if (!(name in links)) links[name] = def;
        }
        const opts = markdownOptions(src);
        const lexer = new window.marked.Lexer(opts);
        lexer.tokens = tokens;
        const starts = markdownLineStarts(text);
        let count = tokens.length;
        if (more) while (count > 0 && lines[count - 1] >= last) count -= 1;
        const lineAt = (n) => (n < starts.length ? starts[n] : text.length);
        const charAt = (i) => (i < count ? lineAt(lines[i]) : more ? lineAt(last) : text.length);
        let cut = clipped;
        const result = (end, stuck) => {
          const passed = Object.create(refs || null); // `end` 부터는 다음 부분이 다시 읽는다 — 그 앞의 정의만 넘긴다
          for (const [name, def, line] of defs) if (!(name in passed) && (end === null || lineAt(line) < end)) passed[name] = def;
          return { end, stuck, clipped: cut, refs: passed };
        };
        const append = (el) => {
          dressMarkdown(el, long ? MD_INLINE_MAX : undefined);
          if (onBlocks) onBlocks(el);
          const added = Array.from(el.childNodes);
          box.append(...added);
        };
        let expanded = 0;
        const sizes = new Map();
        /** 링크 하나가 결과에 더하는 글자 — 주소는 퍼센트로 풀려 길어진다. */
        const sizeOf = (def) => {
          if (!sizes.has(def)) sizes.set(def, String(def.href || "").replace(/[^\x21-\x7e]/g, "%00%00%00").length + String(def.title || "").length);
          return sizes.get(def);
        };
        let html = "";
        let from = 0; // 이 묶음의 첫 덩어리
        let next = MD_BATCH; // 다시 읽어 볼 크기 — 안 닫혔으면 두 배로(제곱으로 늘지 않게)
        /** 모은 것을 정화해 붙인다. 안 닫혔으면 상태를 돌려주고 그대로 둔다(`force` 면 "open" 도 끊는다). */
        const flush = (upto, force) => {
          if (html !== "") {
            const doc = new DOMParser().parseFromString("<body>" + html + MD_END_MARK, "text/html");
            const state = markdownOpenState(doc);
            if (state !== "closed" && !(force && state === "open")) return state;
            const el = document.createElement("div");
            el.innerHTML = sanitizeMarkdownDoc(doc, docPath);
            append(el);
          }
          html = "";
          from = upto;
          next = MD_BATCH;
          return "closed";
        };
        let sliceEnd = mdNow() + MD_SLICE_MS;
        for (let i = 0; i < count; i += 1) {
          if (mdNow() > sliceEnd) {
            await new Promise((done) => setTimeout(done, 0));
            if (!alive()) return null;
            sliceEnd = mdNow() + MD_SLICE_MS;
          }
          const t = tokens[i];
          if (long && t.raw.length > MD_LONG) {
            // 원문으로 두면 그 안에서 열린 태그를 잃는다 — 뒤의 글이 감춰져야 할 것인지 알 수 없게 되면 거기서부터 모두 원문이다.
            if ((t.type !== "code" && MD_TAG_LIKE.test(t.raw)) || flush(i, true) !== "closed") return result(charAt(from), true);
            const pre = document.createElement("pre");
            pre.className = "md-raw";
            setPlainText(pre, text.slice(charAt(i), charAt(i + 1)));
            box.appendChild(pre);
            cut = true;
            from = i + 1;
            continue;
          }
          for (let q = queued[i]; q < queued[i + 1]; q += 1) {
            const item = queue[q];
            if (long && item.src.length > MD_INLINE_MAX) {
              if (MD_TAG_LIKE.test(item.src)) return result(charAt(from), true);
              item.tokens.push({ type: "text", raw: item.src, text: escapeMarkdownText(item.src) });
              cut = true;
              continue;
            }
            // marked 는 문단마다 정의 이름 전부를 훑는다 — 그 문단에 나온 이름만 보이게 한다(찾기는 원형으로 전부 된다).
            const own = Object.create(links);
            for (const [, name] of item.src.matchAll(/\[((?:\\.|[^[\]\\])*)\]/g)) {
              if (name in links) own[name] = links[name];
              const def = links[name.replace(/\s+/g, " ").toLowerCase()]; // marked 가 찾는 방법
              if (def) expanded += sizeOf(def);
            }
            if (expanded > MD_REFS_MAX) return result(charAt(from), true);
            lexer.tokens.links = own;
            lexer.inlineTokens(item.src, item.tokens);
          }
          html += markdownBlockHtml(t, links, opts); // 덩어리마다 한 번만 — marked 가 할 일 목록의 토큰을 바꾼다
          if (html.length < next) continue;
          const state = flush(i + 1);
          if (state === "closed") continue;
          next = html.length * 2;
          if (!long || charAt(i + 1) - charAt(from) <= MD_LONG) continue;
          if (state === "hidden") return result(charAt(from), true);
          flush(i + 1, true);
        }
        if (more) {
          const end = charAt(flush(count) === "closed" ? count : from);
          return result(end, end === 0);
        }
        if (html !== "" && flush(count) !== "closed") {
          // 글의 끝 — 안 닫힌 채 끝나는 것은 브라우저가 닫는다(`renderMarkdown` 과 같다).
          const el = document.createElement("div");
          el.innerHTML = sanitizeMarkdownHtml("<body>" + html, docPath);
          append(el);
        }
        return result(null, false);
      };
      // 봇 답변=마크다운(innerHTML, sanitize 후), 사용자/오류=평문(textContent). `docPath` = 파일을 보여 줄 때만, 그 문서의 절대 경로.
      const setChatBody = (msgEl, text, asMarkdown, docPath) => {
        const src = String(text || "");
        if (asMarkdown && typeof window.marked !== "undefined") {
          try {
            msgEl.innerHTML = renderMarkdown(src, docPath);
            msgEl.classList.add("md");
            // ★복사는 **마크다운 원문**으로 (2026-08-23 사용자 제안). 렌더된 글을 복사하면
            //  `**`·제목·코드펜스가 사라져 다른 데 붙였을 때 서식이 통째로 날아간다.
            //  원문을 여기 걸어 두면 복사 핸들러가 그걸 집는다(재조립·역변환 없음 —
            //  렌더된 HTML 을 마크다운으로 되돌리는 건 원리적으로 손실이다).
            msgEl.dataset.mdSrc = src;
            dressMarkdown(msgEl);
            return;
          } catch (e) {
            // 폴백: 평문.
          }
        }
        msgEl.classList.remove("md");
        // 평문으로 되돌 때 옛 원문이 남으면 복사가 엉뚱한 걸 집는다.
        delete msgEl.dataset.mdSrc;
        msgEl.textContent = src;
      };

      // 작업 스레드로 불렸을 때(`splitMarkdownAside`) — 글을 받아 나눈 것을 돌려준다. 못 나누면 null.
      if (typeof document === "undefined" && typeof importScripts === "function") {
        self.window = self;
        importScripts("/marked.min.js");
        self.onmessage = ({ data }) => {
          let got = null;
          try { got = splitMarkdown(data); } catch { /* 해석기가 못 읽는 글 — 화면이 원문을 보인다 */ }
          self.postMessage(got);
        };
      }
