      // ── 파일 이름·형식 판별 — 화면 요소에 기대지 않는 순수 함수만. 대시보드와 파일 하나를 보는 새 탭(`file.html`)이 같이 싣는다. ──
      // 파일 확장자 → highlight.js 언어. diff 코드 하이라이팅 언어 판별(경로 기반).
      const HL_EXT = { cs:"csharp", ts:"typescript", tsx:"typescript", js:"javascript", jsx:"javascript", mjs:"javascript", cjs:"javascript", py:"python", java:"java", go:"go", rs:"rust", cpp:"cpp", cc:"cpp", cxx:"cpp", hpp:"cpp", h:"cpp", c:"c", rb:"ruby", php:"php", sh:"bash", bash:"bash", zsh:"bash", json:"json", jsonc:"json", yaml:"yaml", yml:"yaml", toml:"ini", ini:"ini", sql:"sql", css:"css", scss:"scss", less:"less", html:"xml", htm:"xml", xml:"xml", vue:"xml", svelte:"xml", md:"markdown", kt:"kotlin", kts:"kotlin", swift:"swift", lua:"lua", dart:"dart", scala:"scala", pl:"perl", r:"r", ps1:"powershell" };
      const hlLangFromPath = (p) => {
        if (!p || typeof p !== "string") return null;
        const ext = (p.split(/[\\/]/).pop() || "").split(".").pop().toLowerCase();
        return HL_EXT[ext] || null;
      };
      const TEXT_PREVIEW_EXTS = ["md","txt","json","csv","js","ts","jsx","tsx","py","sh","bash","html","css","yml","yaml","xml","log","ini","toml","sql"];
      const isTextLike = (mime, name) =>
        /^text\//.test(mime) || mime === "application/json" ||
        TEXT_PREVIEW_EXTS.includes((String(name).split(".").pop() || "").toLowerCase());

      const fileBaseName = (p) => String(p).split(/[\\/]/).pop() || String(p);
      /** 이름의 확장자(소문자, 점 없이). 없거나 `.gitignore` 처럼 점으로 시작할 뿐이면 빈 글자. */
      const fileExtOf = (name) => {
        const base = fileBaseName(name);
        const dot = base.lastIndexOf(".");
        return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
      };
      /** HTML 인가 — 누르면 원본을 브라우저가 그대로 연다(`file-actions.js openFileTarget`). 서버(`routes-files.ts tabTypeOf`)처럼 보이는 이름이 아니라 **파일 자신의 이름**으로 본다(첨부는 저장된 이름). */
      const isHtmlFile = (f) => ["html", "htm"].includes(fileExtOf(f.rel !== undefined ? f.rel : f.path));
      const fileTargetQuery = (f) => (f.rel !== undefined ? "rel=" + encodeURIComponent(f.rel) : "path=" + encodeURIComponent(f.path));

      /** 브라우저 새 탭이 바로 보여 주는 형식 — 서버의 같은 목록(`attachments.ts TAB_TYPE_BY_EXT`)과 같아야 한다(회귀 `file-actions-server`). */
      const FILE_MEDIA_EXTS = ["pdf","png","jpg","jpeg","gif","webp","avif","bmp","ico","mp4","m4v","mov","webm","ogv","mp3","m4a","aac","wav","ogg","oga","opus","flac"];
      /** 누르면 기본 앱으로 보내는 문서. ★여기 적힌 것만이다 — 모르는 형식은 열면 실행될 수 있어 다운로드한다. */
      const FILE_DOC_EXTS = ["ppt","pptx","pps","ppsx","potx","pptm","xls","xlsx","xlsm","xlsb","xltx","doc","docx","docm","dotx","rtf","odt","ods","odp","key","numbers","pages","hwp","hwpx","epub"];
      /** 위 두 목록(미리보기·문법 색)에 없지만 글인 것. svg 는 그림이 아니라 글자로 보인다 — 스크립트가 들어갈 수 있다. */
      const FILE_TEXT_EXTS = ["svg","markdown","tsv","jsonl","conf","cfg","diff","patch","srt","vtt"];
      /**
       * 파일을 누르면 어디로 가나를 정하는 갈래 — `text`(글로 보여 준다)·`media`(브라우저가 바로 보여 준다)·`doc`(기본 앱)·`other`(다운로드).
       *  확장자가 먼저다 — 브라우저가 붙인 형식은 틀릴 수 있다(`.ts` 가 동영상으로 온다). 이름에 없으면 저장된 이름(`rel`)의 것을 본다.
       *  확장자도 형식도 모르면(`LICENSE`·`Makefile`) 글로 보고 서버에 묻는다 — 글이 아니면 이유와 다운로드가 나온다.
       */
      const fileKindOf = (f) => {
        const ext = fileExtOf(f.name) || (f.rel !== undefined ? fileExtOf(f.rel) : "");
        if (FILE_MEDIA_EXTS.includes(ext)) return "media";
        if (FILE_DOC_EXTS.includes(ext)) return "doc";
        if (FILE_TEXT_EXTS.includes(ext) || HL_EXT[ext] !== undefined || TEXT_PREVIEW_EXTS.includes(ext) || /^text\//.test(f.mime)) return "text";
        return ext === "" && (f.mime === "" || f.mime === "application/octet-stream" || isTextLike(f.mime, f.name)) ? "text" : "other";
      };
