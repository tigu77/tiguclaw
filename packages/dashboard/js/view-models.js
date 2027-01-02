      /**
       * 프로파일 배지 색 — `settings.json` 의 `models.profiles.<name>.color`(`#rrggbb`), 빌트인이면 `models.builtinColors.<등급>`(서버가 `color` 로 합쳐 준다).
       *
       * ★손목록을 **없애려고** 만들었다 (2026-08-24 사용자 요청). 종전엔 색이 CSS 에
       *  `[data-tier="low"|"mid"|"high"]` **세 이름만** 적혀 있어서, 사용자가 만든 프로파일
       *  (`gpt-high` 등)은 전부 회색으로 떨어졌다([[feedback_hand_maintained_lists]]).
       *  이제 색은 프로파일이 자기가 들고 오고, CSS 세 줄은 **미지정일 때의 기본값**으로만 남는다.
       * ★형식 검증은 서버 경계(`isBadgeColor`)가 한다 — 여기선 한 번 더 확인만(값이 CSS 로
       *  나가므로, 경계를 못 믿는 게 아니라 **주입 지점에서 한 번 더** 막는 게 싸다).
       */
      const HEX6 = /^#[0-9a-fA-F]{6}$/;
      const profileColor = (prof) =>
        prof && typeof prof.color === "string" && HEX6.test(prof.color.trim())
          ? prof.color.trim().toLowerCase()
          : "";
      /** `#rrggbb` → `rgba(r,g,b,a)` — 배지 배경·테두리에 옅게 깔려고. */
      const hexRgba = (hex, a) => {
        const n = parseInt(hex.slice(1), 16);
        return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
      };
      /** 프로파일 색을 배지 엘리먼트에 입힌다(색이 없으면 아무것도 안 한다 = CSS 기본). */
      const paintProfileBadge = (el, color) => {
        if (!el || color === "") return;
        el.style.color = color;
        el.style.background = hexRgba(color, 0.16);
        el.style.borderColor = hexRgba(color, 0.4);
      };
      /**
       * 프로파일 **이름** → 색 — 잡·에이전트 티어 배지가 쓴다.
       * 정의점은 서버가 준 목록(`modelProfilesCache`)이고, 여기선 조회만 한다 —
       * 색 표를 화면 쪽에 또 만들면 그게 두 번째 손목록이 된다.
       */
      const profileColorByName = (name) => {
        const list = (modelProfilesCache && modelProfilesCache.profiles) || [];
        const hit = list.find((p) => p && p.name === name);
        return profileColor(hit);
      };
      /**
       * 어댑터 배지의 이름·색 (2027-01-02, docs/decisions/2027-01-02-adapter-badge-personalization.md) — **표시만** 바꾼다: 식별자는 `data-adapter` 와
       *  툴팁에 남고 기록·모델 표시는 그대로다.
       *
       * 이름과 색을 **따로** 고른다: 사용자 → 플러그인(매니페스트 `tiguclaw.badge`) → 본체(`plugin:` 을 뗀 식별자 · `.act-…` 색). 사용자 값은 홈 `theme.css` 의 선택 토큰
       *  `--badge-<어댑터>-name`·`-color` 이고(`plugin:x` 는 `plugin-x`), 줄을 지우면 기본값이다. 형식이 틀린 칸은 없는 것으로 본다.
       * ★정한 색은 바탕에 칠하고 글자는 검정·흰색 중 대비가 큰 쪽이다 — 어떤 색이든 4.5:1 을 넘고 테마 밝기와 무관하다.
       */
      let pluginBadges = new Map(); // 식별자 → 플러그인이 정한 { name?, color? }
      const badgeLooks = new Map(); // 식별자 → 고른 이름·색. 테마가 새로 읽히면 비운다.
      // 24자(글자 단위). 제어 문자·글 방향 바꾸기·역슬래시(CSS 이스케이프)는 받지 않는다 — 보이는 글자가 하나는 있어야 하고, 값은 글자로만 넣는다.
      const isBadgeName = (v) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(v) && Array.from(v).length <= 24 && !/[\p{Cc}\\‪-‮⁦-⁩]/u.test(v);
      const isBadgeHex = (v) => HEX6.test(v);
      // 토큰의 이름은 따옴표로 감싼 글 하나다 — 따옴표가 없거나 여럿이면 없는 것으로 본다.
      const unquoted = (v) => { const m = /^(["'])((?:(?!\1).)*)\1$/u.exec(v); return m ? m[2].trim() : ""; };
      const badgeLookOf = (id) => {
        if (badgeLooks.has(id)) return badgeLooks.get(id);
        const css = getComputedStyle(document.documentElement);
        const token = (key) => css.getPropertyValue("--badge-" + id.replace(":", "-") + "-" + key).trim();
        const plugin = pluginBadges.get(id) || {};
        const pick = (user, fallback, ok) => [user, (fallback || "").trim()].find(ok) || "";
        const look = { name: pick(unquoted(token("name")), plugin.name, isBadgeName), color: pick(token("color"), plugin.color, isBadgeHex) };
        badgeLooks.set(id, look);
        return look;
      };
      /** 그 바탕에서 더 잘 읽히는 글자색(WCAG 상대 휘도 — 0.179 에서 검정·흰색의 대비가 같다). */
      const inkOn = (hex) => {
        const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? "black" : "white";
      };
      /** 배지 하나를 그린다 — 실시간 카드와 이력 카드가 같이 쓴다. 기본 색 클래스는 부르는 쪽이 붙인다. */
      const paintAdapterBadge = (el, id) => {
        const look = badgeLookOf(id);
        el.dataset.adapter = id;
        el.textContent = look.name || id.replace(/^plugin:(?=.)/, "");
        el.title = el.textContent === id ? "" : id;
        el.style.textTransform = look.name ? "none" : ""; // 정한 이름은 적은 그대로 보인다
        el.style.background = look.color;
        el.style.color = look.color && inkOn(look.color);
      };
      /** 이미 그린 배지를 다시 칠한다 — 화면 밖으로 떼어 둔 카드도 `vtItems` 가 들고 있다. */
      const repaintAdapterBadges = () => {
        badgeLooks.clear();
        for (const { node } of vtItems) for (const el of node.querySelectorAll(".act-badge[data-adapter]")) paintAdapterBadge(el, el.dataset.adapter);
      };
      /** 부팅 때와 30초마다 받는 플러그인 목록이 부른다(`fetchPluginCount`) — 꺼 둔 플러그인도 지난 이력에 쓰인다. 달라졌을 때만 다시 칠한다. */
      const setPluginBadges = (items) => {
        const next = new Map(items.filter((p) => p.meta && p.meta.badge).map((p) => ["plugin:" + p.name, p.meta.badge]));
        if (JSON.stringify([...next]) === JSON.stringify([...pluginBadges])) return;
        pluginBadges = next;
        repaintAdapterBadges();
      };

      const renderModelProfiles = (data) => {
        modelProfilesCache = data;
        const root = document.getElementById("models");
        const navCount = document.getElementById("nav-model-count");
        const profiles = (data && data.profiles) || [];
        if (navCount) navCount.textContent = String(profiles.length);
        if (!root) return;
        // ★그릴 것이 같으면 다시 만들지 않는다 (2026-10-09 적대 검토) — 30초 폴링(activity.js)이 카드를 통째로 다시 만들어
        //  **열려 있던 색 피커가 닫혔다**(고르는 중이던 미리보기도 사라진다). 인벤토리 목록과 같은 규칙(`dataset.sig`).
        const sig = JSON.stringify(profiles);
        if (root.dataset.sig === sig && root.childElementCount > 0) return;
        root.dataset.sig = sig;
        root.innerHTML = "";
        if (profiles.length === 0) {
          const e = document.createElement("div");
          e.className = "empty";
          e.textContent = i18n("models.profiles.empty");
          root.appendChild(e);
          return;
        }
        for (const prof of profiles) {
          const card = document.createElement("div");
          card.className = "model-card" + (prof.isDefault ? " is-default" : "");
          const head = document.createElement("div");
          head.className = "model-card-head";
          const name = document.createElement("span");
          name.className = "model-card-name";
          name.textContent = prof.name;
          // ★프로파일이 색을 들고 왔으면 이름 자체를 그 색으로 — 잡 카드 티어 배지와 같은 색이
          //  되어 "어느 프로파일로 돈 작업인가" 가 두 화면에서 같은 신호로 보인다.
          { const c = profileColor(prof); if (c !== "") { name.style.color = c; card.style.borderLeft = "3px solid " + hexRgba(c, 0.55); } }
          head.appendChild(name);
          // ★배지를 **여기서 보여준다** (2026-08-25 사용자: "모델프로필에서 배지를 표시해주면
          //  되지 않을까"). 색은 화면을 보면서 고르는 것이라, 잡 카드에 실제로 뜰 모양을 그대로
          //  옆에 놓고 그 자리에서 고르게 한다 — 저장하고 다른 화면 가서 확인하는 왕복을 없앤다.
          //  배지 클래스는 잡 카드와 **같은 것**을 쓴다(`bg-job-tier`) — 미리보기가 실물과
          //  다르면 그건 미리보기가 아니다.
          const swatch = document.createElement("span");
          swatch.className = "bg-job-tier model-color-preview";
          swatch.textContent = prof.name;
          paintProfileBadge(swatch, profileColor(prof));
          head.appendChild(swatch);

          const picker = document.createElement("input");
          picker.type = "color";
          picker.className = "model-color-input";
          picker.value = profileColor(prof) || "#9aa7b7";
          picker.title = i18n("models.color.hint");
          const saveColor = async (color) => {
            picker.disabled = true;
            try {
              const r = await fetch("/api/set-profile-color", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: prof.name, color }),
              });
              const data = await r.json().catch(() => ({}));
              if (!r.ok) throw new Error(data.error || "HTTP " + r.status);
              showToast(i18n(color === null ? "models.color.resetDone" : "models.color.changed", { name: prof.name }), "good");
              await fetchModelProfiles(); // 이름색·좌측선·배지까지 한 번에 재렌더.
            } catch (e) {
              showToast(i18n("models.color.failed", { err: e.message }), "bad");
              picker.disabled = false;
              // 저장 못 했으면 미리보기를 원래 색으로 — 카드는 같은 목록이면 다시 안 그려져(sig) 틀린 색이 남는다(재검토).
              paintProfileBadge(swatch, profileColor(prof));
              picker.value = profileColor(prof) || "#9aa7b7";
            }
          };
          // `input` 은 드래그 중 초당 수십 번 온다 — 저장은 `change`(고르기 끝) 한 번만.
          // 미리보기는 `input` 으로 즉시(저장 없이) — 고르는 동안 결과가 보여야 한다.
          picker.addEventListener("input", () => paintProfileBadge(swatch, picker.value));
          picker.addEventListener("change", () => void saveColor(picker.value));
          head.appendChild(picker);

          if (profileColor(prof) !== "") {
            const reset = document.createElement("button");
            reset.type = "button";
            reset.className = "model-color-reset";
            reset.textContent = i18n("models.color.reset");
            reset.title = i18n("models.color.resetTitle");
            reset.addEventListener("click", () => void saveColor(null));
            head.appendChild(reset);
          }
          if (prof.isDefault) {
            const badge = document.createElement("span");
            badge.className = "model-default-badge";
            badge.textContent = "default";
            head.appendChild(badge);
          } else {
            // 기본이 아닌 프로파일 → "기본으로 설정" 버튼(models.default 포인터 이동).
            const setBtn = document.createElement("button");
            setBtn.type = "button";
            setBtn.className = "model-set-default";
            setBtn.textContent = i18n("models.setDefault");
            setBtn.addEventListener("click", async () => {
              setBtn.disabled = true;
              try {
                const r = await fetch("/api/set-default-profile", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ name: prof.name }),
                });
                const data = await r.json().catch(() => ({}));
                if (!r.ok) throw new Error(data.error || "HTTP " + r.status);
                showToast(i18n("models.default.set", { name: prof.name }), "good");
                await fetchModelProfiles(); // 배지 이동 반영(재렌더).
              } catch (e) {
                showToast(i18n("models.default.failed", { err: e.message }), "bad");
                setBtn.disabled = false;
              }
            });
            head.appendChild(setBtn);
          }
          card.appendChild(head);
          if (prof.description) {
            const desc = document.createElement("div");
            desc.className = "model-card-desc";
            desc.textContent = prof.description;
            card.appendChild(desc);
          }
          const pool = document.createElement("div");
          pool.className = "model-pool";
          const plabel = document.createElement("span");
          plabel.className = "model-pool-label";
          plabel.textContent = i18n("models.pool.label");
          pool.appendChild(plabel);
          // ★풀 원소는 문자열 또는 `{spec, reasoning}` 이다 (2026-08-24). 서버가 정규화해
          //  보내지만, 옛 배포본과 섞여도 안 깨지게 여기서도 둘 다 받는다(경계 관용).
          const entries = (prof.pool || [])
            .map((s) => (typeof s === "string" ? { spec: s.trim() } : {
              spec: String((s && s.spec) || "").trim(),
              reasoning: s && typeof s.reasoning === "string" ? s.reasoning : undefined,
              shown: s && typeof s.shownReasoning === "string" ? s.shownReasoning : undefined,
              from: s && s.shownReasoningFrom,
            }))
            .filter((e) => e.spec !== "");
          if (entries.length === 0) {
            const empty = document.createElement("span");
            empty.className = "model-pool-empty";
            empty.textContent = i18n("models.pool.empty");
            pool.appendChild(empty);
          } else {
            entries.forEach((e, i) => {
              if (i > 0) {
                const arrow = document.createElement("span");
                arrow.className = "model-pool-arrow";
                arrow.textContent = "→";
                pool.appendChild(arrow);
              }
              const chip = document.createElement("span");
              chip.className = "model-spec";
              chip.textContent = e.spec;
              pool.appendChild(chip);
              // ★강도는 **항상** 붙인다 (2026-12-27). 이 프로파일이 정한 값 → 서버가 정해 준 값(설정 → 최근 실행 → 모델 목록) →
              //  둘 다 없으면 «강도 기본». 순서는 서버 한 곳(`shownReasoning`)이 정하고, 어디서 온 값인지는 툴팁이 말한다
              //  (안 보이면 전역을 바꿔도 안 먹는 이유를 알 수 없다).
              const own = e.reasoning !== undefined && e.reasoning !== "";
              const effort = own ? e.reasoning : e.shown;
              const r = document.createElement("span");
              r.className = "model-spec-reasoning";
              r.textContent = effort ? i18n("models.effort.badge", { v: effort }) : i18n("models.effort.default");
              r.title = own ? i18n("models.effort.hint")
                : !effort ? i18n("tok.effort.default")
                  : e.from === "settings" ? i18n("models.effort.fromSettings")
                    : e.from === "run" ? i18n("models.effort.fromRun") : i18n("models.effort.fromCatalog");
              pool.appendChild(r);
            });
          }
          card.appendChild(pool);
          if (prof.fallback) {
            const fb = document.createElement("div");
            fb.className = "model-fallback";
            fb.innerHTML = escHtml(i18n("models.fallback.label")) + " <code></code>";
            fb.querySelector("code").textContent = prof.fallback;
            card.appendChild(fb);
          }
          root.appendChild(card);
        }
      };

      const fetchModelProfiles = async () => {
        try {
          const r = await fetch("/api/model-profiles");
          if (!r.ok) throw new Error("HTTP " + r.status);
          renderModelProfiles(await r.json());
        } catch (e) {
          const root = document.getElementById("models");
          // 오류 문구로 바꿨으니 «같은 그림» 표식도 지운다 — 안 지우면 다음 성공 응답이 같다고 보고 오류 문구를 남긴다.
          if (root) delete root.dataset.sig;
          if (root) root.innerHTML =
            '<div class="empty" style="font-size:11px;padding:10px">' +
            escHtml(i18n("models.profiles.loadFailed", { err: e.message })) + "</div>";
        }
      };

      const showModels = () => {
        setActiveNav("models");
        setChatPanel("chat");
        setWorkbenchLayout();
        const root = document.getElementById("detail-panel");
        root.innerHTML = "";
        const wrap = document.createElement("div");
        wrap.className = "page-view";
        // ★카탈로그 값을 **innerHTML 로 넣지 않는다**. 언어 파일은 사용자가 받아서 홈에 놓는
        //  데이터라, 그대로 넣으면 번역 파일 하나가 대시보드 XSS 벡터가 된다(같은 오리진의
        //  /api/messages = 비서에게 임의 지시). 문구는 텍스트로만 넣고, 안에 들어갈 태그는
        //  자리표시자를 기준으로 잘라 **DOM 으로 조립**한다.
        wrap.innerHTML =
          '<div class="detail-head"><div class="detail-accent active"></div>' +
          '<div class="detail-name"></div><span class="detail-kind"></span></div>' +
          '<p class="developer-copy"></p>' +
          '<div id="models" class="models-shell"><div class="empty"></div></div>';
        wrap.querySelector(".detail-name").textContent = i18n("models.page.title");
        wrap.querySelector(".detail-kind").textContent = i18n("models.page.kind");
        wrap.querySelector(".models-shell .empty").textContent = i18n("common.loading");
        {
          const para = wrap.querySelector(".developer-copy");
          const [head, tail] = i18n("models.page.desc").split("{code}");
          para.appendChild(document.createTextNode(head));
          if (tail !== undefined) {
            const codeEl = document.createElement("code");
            codeEl.textContent = "models.profiles";
            para.appendChild(codeEl);
            para.appendChild(document.createTextNode(tail));
          }
        }
        root.appendChild(wrap);
        if (modelProfilesCache) renderModelProfiles(modelProfilesCache);
      };

      // ── 설정 뷰 (2026-08-10) ────────────────────────────────────────────────
      // 항목 **하나**로 시작한다. 미래 설정을 위한 틀을 미리 세우지 않는다 — 항목이 늘 때
      // 늘리는 게 이 레포 방식이고, 지금 프레임워크부터 만들면 그게 곧 "미래 가능성 위해
      // 만든 구조" 다. 값은 서버(settings.json)에 있고 저장 즉시 다음 턴부터 반영된다.
      const renderSettingsRow = (root, enabled) => {
        root.innerHTML = "";
        const page = document.createElement("div");
        page.className = "page-view";
        page.innerHTML =
          '<div class="detail-head"><div class="detail-accent"></div>' +
          '<div class="detail-name"></div></div>';
        page.querySelector(".detail-name").textContent = i18n("nav.settings");
        const row = document.createElement("div");
        row.className = "settings-row";
        const meta = document.createElement("div");
        meta.className = "settings-meta";
        const name = document.createElement("div");
        name.className = "settings-name";
        name.textContent = i18n("models.suggest.head");
        const desc = document.createElement("div");
        desc.className = "settings-desc";
        desc.textContent =
          i18n("models.suggest.hint");
        meta.appendChild(name);
        meta.appendChild(desc);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "settings-toggle" + (enabled ? " on" : "");
        btn.textContent = enabled ? i18n("common.on") : i18n("common.off");
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          const next = !enabled;
          try {
            const r = await fetch("/api/set-suggestion", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ enabled: next }),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.error || "HTTP " + r.status);
            showToast(i18n("models.suggest.toggled", { state: next ? i18n("common.on") : i18n("common.off") }), "good");
            // 서버가 확인해 준 값으로 다시 그린다 — 단 **아직 설정 화면일 때만**(기다리는 사이 다른 화면으로 갔으면 그 화면을 덮는다).
            if (currentView === "settings") renderSettingsRow(root, next);
          } catch (e) {
            showToast(i18n("models.settings.saveFailed", { err: e.message }), "bad");
            btn.disabled = false;
          }
        });
        row.appendChild(meta);
        row.appendChild(btn);
        page.appendChild(row);
        page.appendChild(buildHomeDirectoryRow());
        page.appendChild(buildLimitResumeRow());
        page.appendChild(buildNotifyOwnerRow());
        page.appendChild(buildMemoryCapRow());
        page.appendChild(buildCompactionRow());
        page.appendChild(buildLocaleRow());
        page.appendChild(buildThemeRow());
        page.appendChild(buildTitleRow());
        page.appendChild(buildEnterKeyRow());
        page.appendChild(buildLogRow());
        page.appendChild(buildChangelogRow());
        page.appendChild(buildUpdateNotesRow());
        root.appendChild(page);
      };

      // The lock outlives a settings re-render; opening a host folder is not a browser-local action.
      let homeOpening = false;
      let homePaintNow = null;
      const buildHomeDirectoryRow = () => {
        const row = document.createElement("div");
        row.className = "settings-row settings-home-row";
        row.setAttribute("data-settings-row", "home-directory");
        const meta = document.createElement("div");
        meta.className = "settings-meta";
        const name = document.createElement("div");
        name.className = "settings-name";
        name.textContent = i18n("settings.home.head");
        const hint = document.createElement("div");
        hint.className = "settings-desc";
        hint.textContent = i18n("settings.home.hint");
        const pathEl = document.createElement("code");
        pathEl.className = "settings-home-path";
        pathEl.textContent = i18n("common.loading");
        const status = document.createElement("div");
        status.className = "settings-desc";
        status.setAttribute("role", "status");
        meta.appendChild(name);
        meta.appendChild(hint);
        meta.appendChild(pathEl);
        meta.appendChild(status);
        const actions = document.createElement("div");
        actions.className = "settings-home-actions";
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "settings-toggle";
        copy.textContent = i18n("settings.home.copy");
        copy.disabled = true;
        const open = document.createElement("button");
        open.type = "button";
        open.className = "settings-toggle";
        open.textContent = i18n("settings.home.open");
        open.disabled = true;
        let home = null;
        const paint = (message) => {
          open.disabled = home === null || homeOpening;
          if (message !== undefined) status.textContent = message;
        };
        homePaintNow = paint;
        copy.addEventListener("click", async () => {
          if (home === null || copy.disabled) return;
          copy.disabled = true;
          try {
            await navigator.clipboard.writeText(home);
            status.textContent = i18n("settings.home.copied");
          } catch {
            status.textContent = i18n("settings.home.copyFailed");
          } finally {
            copy.disabled = false;
          }
        });
        open.addEventListener("click", async () => {
          if (home === null || homeOpening) return;
          homeOpening = true;
          paint(i18n("settings.home.opening"));
          let message;
          try {
            const r = await fetch("/api/open-home", { method: "POST" });
            const d = await r.json();
            if (!r.ok || d.ok !== true) throw new Error("Open failed");
            message = i18n("settings.home.requested");
          } catch {
            message = i18n("settings.home.openFailed");
          } finally {
            homeOpening = false;
            homePaintNow(message);
          }
        });
        actions.appendChild(copy);
        actions.appendChild(open);
        row.appendChild(meta);
        row.appendChild(actions);
        void (async () => {
          try {
            const r = await fetch("/api/home-directory");
            const d = await r.json();
            if (!r.ok || typeof d.path !== "string" || !d.path) throw new Error("Home missing");
            home = d.path;
            pathEl.textContent = home;
            copy.disabled = false;
            paint();
          } catch {
            pathEl.textContent = "—";
            status.textContent = i18n("settings.home.loadFailed");
          }
        })();
        return row;
      };

      /**
       * 서버 값을 켜고 끄는 설정 한 줄 — 한도 자동 이어가기(2026-10-23, docs/decisions/2026-10-23-limit-resume-dashboard-toggle.md)와
       *  작업자 알림(2026-11-02, docs/decisions/2026-11-02-notify-owner-setting.md)이 같이 쓴다. 토글마다 `make…` 를 한 번 불러 **자기 상태**
       *  (지금 줄·저장 세대·저장 잠금)를 갖는다 — 두 줄의 잠금이 섞이지 않는다.
       * ★스스로 조회해 그린다(아래 메모리 캡 줄과 같은 모양). 조회 전·실패면 버튼을 잠근다 — «꺼짐» 으로 추정해 그리면 화면과 실제가
       *  갈리고, 한 번 누르면 의도와 반대 값을 쓴다(제안 토글의 교훈). 기본값은 서버(코어 읽기 함수)가 정한다.
       * ★다시 그릴 땐 **서버가 돌려준 유효값**을 쓴다 — 프로젝트 설정이 덮고 있으면 누른 값과 다를 수 있다.
       * ★저장 결과는 **그때 화면에 붙어 있는 줄**에 그린다(GPT R1) — 저장을 기다리는 사이 설정 화면이 통째로 다시 그려지면(제안 토글·설정 재진입)
       *  누른 버튼은 이미 떨어져 있고, 새 줄의 조회는 저장 전 값을 받을 수 있다. 그래서 그리기 함수를 «지금 줄» 하나로 두고, 저장이 끝난 뒤
       *  도착한 그보다 먼저 나간 조회는 버린다(저장 세대).
       * ★저장 중 잠금도 **줄 수명 밖**에 둔다(GPT R2) — 줄마다 잠그면 다시 그려진 줄에서 두 번째 저장을 보낼 수 있고, 그러면 늦게 온 앞 저장의
       *  응답이 뒤 저장의 결과를 덮는다(서버는 꺼짐인데 화면은 켜짐). 저장은 한 번에 하나 — 조회가 끝나도 이 잠금은 풀리지 않고, 저장이
       *  성공하든 실패하든 끝날 때 지금 줄에서 푼다.
       */
      const makeServerToggleRow = ({ rowId, i18nKey, getUrl, setUrl }) => {
        let paintNow = null;
        let saves = 0;
        let saving = false;
        return () => {
          const row = document.createElement("div");
          row.className = "settings-row";
          row.setAttribute("data-settings-row", rowId);
          const meta = document.createElement("div");
          meta.className = "settings-meta";
          const name = document.createElement("div");
          name.className = "settings-name";
          name.textContent = i18n(i18nKey + ".head");
          const desc = document.createElement("div");
          desc.className = "settings-desc";
          desc.textContent = i18n(i18nKey + ".hint");
          meta.appendChild(name);
          meta.appendChild(desc);
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "settings-toggle";
          btn.disabled = true;
          btn.textContent = i18n("common.loading");
          let enabled = null; // null = 아직 모름(조회 전·실패)
          // v 가 불리언이면 그 값으로 그리고, 없으면(저장 실패) 값은 두고 잠금만 다시 맞춘다.
          const apply = (v) => {
            if (typeof v === "boolean") {
              enabled = v;
              btn.className = "settings-toggle" + (enabled ? " on" : "");
              btn.textContent = enabled ? i18n("common.on") : i18n("common.off");
              btn.removeAttribute("title");
            }
            btn.disabled = enabled === null || saving;
          };
          paintNow = apply;
          const savesAtLoad = saves;
          const readEnabled = async (r) => {
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(d.error || "HTTP " + r.status);
            if (typeof d.enabled !== "boolean") throw new Error("enabled missing");
            return d.enabled;
          };
          btn.addEventListener("click", async () => {
            if (enabled === null || saving) return;
            saving = true;
            btn.disabled = true;
            let v; // undefined = 저장 실패
            try {
              const r = await fetch(setUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ enabled: !enabled }),
              });
              v = await readEnabled(r);
              saves += 1;
              showToast(i18n(i18nKey + ".toggled", { state: v ? i18n("common.on") : i18n("common.off") }), "good");
            } catch (e) {
              showToast(i18n("models.settings.saveFailed", { err: e.message }), "bad");
            }
            saving = false;
            apply(v);
            if (paintNow !== apply) paintNow(v); // 그 사이 다시 그려졌으면 지금 줄에도(값·잠금 해제)
          });
          row.appendChild(meta);
          row.appendChild(btn);
          void (async () => {
            try {
              const v = await readEnabled(await fetch(getUrl));
              if (saves !== savesAtLoad) return; // 이 조회가 나간 뒤 저장이 끝났다 — 저장이 이미 그렸고, 이 값은 저장 전 것일 수 있다
              apply(v);
            } catch {
              if (enabled !== null) return; // 그 사이 저장이 그렸다
              btn.textContent = "—"; // 못 읽으면 조작 불가로 둔다(거짓 값을 보여주지 않는다).
              btn.title = i18n(i18nKey + ".unknown");
            }
          })();
          return row;
        };
      };
      const buildLimitResumeRow = makeServerToggleRow({
        rowId: "limit-resume", i18nKey: "settings.limitResume", getUrl: "/api/limit-resume", setUrl: "/api/set-limit-resume",
      });
      // 작업자 알림 `notify_owner` — 기본 꺼짐(2026-11-02 정태님 «설정으로 컨트롤 · 기본은 일단 꺼놓고»). 한도 줄 바로 아래(둘 다 작업자 동작).
      const buildNotifyOwnerRow = makeServerToggleRow({
        rowId: "notify-owner", i18nKey: "settings.notifyOwner", getUrl: "/api/notify-owner", setUrl: "/api/set-notify-owner",
      });

      const buildCompactionRow = () => {
        const row = document.createElement("div");
        row.className = "settings-row";
        const box = document.createElement("div");
        box.className = "settings-meta";
        row.appendChild(box);
        const add = (tag, text = "") => {
          const el = document.createElement(tag);
          el.textContent = text;
          box.appendChild(el);
          return el;
        };
        add("div", i18n("settings.compact.head")).className = "settings-name";
        const adapter = add("select");
        for (const id of ["codex", "openai"]) {
          const option = document.createElement("option");
          option.textContent = option.value = id;
          adapter.appendChild(option);
        }
        adapter.value = "codex";
        const key = add("input");
        key.placeholder = i18n("settings.compact.key");
        const load = add("button", i18n("settings.compact.load"));
        add("br");
        const tokens = add("input"), keep = add("input");
        tokens.placeholder = i18n("settings.compact.tokens");
        keep.placeholder = "%";
        const save = add("button", i18n("settings.compact.save"));
        const status = add("div");
        status.className = "settings-desc";
        const reset = () => {
          save.disabled = tokens.disabled = keep.disabled = true;
          tokens.value = keep.value = status.textContent = "";
        };
        const source = s => ({ model: i18n("settings.compact.model"), adapter: i18n("settings.compact.adapter"), product: i18n("settings.compact.product") })[s];
        const send = async write => {
          const body = { adapter: adapter.value, key: key.value.trim() };
          if (write) {
            const number = el => !el.value.trim() ? null : /^\d+$/.test(el.value.trim()) ? Number.isSafeInteger(Number(el.value)) ? Number(el.value) : -1 : -1;
            body.compactWindowTokens = number(tokens);
            body.keepPercent = number(keep);
          }
          adapter.disabled = key.disabled = load.disabled = save.disabled = tokens.disabled = keep.disabled = true;
          try {
            const res = await fetch("/api/compaction-settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || res.status);
            const own = body.key ? "model" : "adapter";
            tokens.value = data.window.source === own ? data.window.value : "";
            keep.value = data.keep.source === own ? data.keep.value : "";
            status.textContent = `${data.window.value ?? i18n("settings.compact.auto")} ${tokens.placeholder} (${source(data.window.source)}) · ${data.keep.value}% (${source(data.keep.source)})`;
            save.disabled = tokens.disabled = keep.disabled = false;
          } catch (e) {
            status.textContent = i18n("models.settings.saveFailed", { err: e.message });
            save.disabled = tokens.disabled = keep.disabled = !write;
          } finally { adapter.disabled = key.disabled = load.disabled = false; }
        };
        key.oninput = adapter.onchange = reset;
        load.onclick = () => send(false);
        save.onclick = () => send(true);
        reset();
        return row;
      };

      /**
       * 메모리 인덱스 크기 — 슬라이더 한 줄 (2026-09-03 정태님 요청).
       *
       * ★종전엔 `settings.json` 을 손으로 고쳐야만 바뀌었다 — 옵션은 있는데 **사람이 쓸
       *  자리가 없었다.** 값·범위는 서버가 준다(`/api/memory-cap`) — 여기서 숫자를 다시
       *  적으면 코어 판정과 두 곳이 갈린다.
       * ★**왼쪽 끝은 0 = 끄기**다. 「4KB 미만은 오타」라는 코어 규칙 때문에 슬라이더는
       *  0 다음이 곧 최소값으로 뛴다 — 그 사이는 고를 수 있는 값이 아니다.
       */
      const buildMemoryCapRow = () => {
        const row = document.createElement("div");
        row.className = "settings-row";
        const meta = document.createElement("div");
        meta.className = "settings-meta";
        const name = document.createElement("div");
        name.className = "settings-name";
        name.textContent = i18n("settings.memoryCap.head");
        const desc = document.createElement("div");
        desc.className = "settings-desc";
        desc.textContent = i18n("settings.memoryCap.hint");
        meta.appendChild(name);
        meta.appendChild(desc);
        row.appendChild(meta);

        const box = document.createElement("div");
        box.className = "settings-slider";
        const out = document.createElement("span");
        out.className = "settings-slider-value";
        const range = document.createElement("input");
        range.type = "range";
        range.disabled = true;
        // ★기본값 되돌리기 — 슬라이더로 헤매다 «원래 얼마였지» 로 막히지 않게(정태님 요청).
        //  기본값은 **서버가 준다**(`/api/memory-cap` 의 `default`) — 여기 숫자를 박으면
        //  코어 기본값과 두 곳이 갈린다.
        const resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.className = "settings-slider-reset";
        resetBtn.textContent = i18n("settings.memoryCap.reset");
        resetBtn.disabled = true;
        box.appendChild(range);
        box.appendChild(out);
        box.appendChild(resetBtn);
        row.appendChild(box);

        // 4KB 단위 눈금 — 0 은 별도 지점(왼쪽 끝)으로 둔다.
        const STEP = 4096;
        const label = (bytes) =>
          bytes === 0
            ? i18n("settings.memoryCap.off")
            : bytes >= 1024 * 1024
              ? (bytes / 1024 / 1024).toFixed(1) + " MB"
              : Math.round(bytes / 1024) + " KB";

        void (async () => {
          try {
            const r = await fetch("/api/memory-cap");
            const d = await r.json();
            if (!r.ok) throw new Error(d.error || "HTTP " + r.status);
            range.min = "0";
            range.max = String(Math.round(d.max / STEP));
            range.step = "1";
            const toBytes = (tick) => (Number(tick) === 0 ? 0 : Math.max(d.min, Number(tick) * STEP));
            range.value = String(d.bytes === 0 ? 0 : Math.round(d.bytes / STEP));
            out.textContent = label(d.bytes);
            range.disabled = false;
            const applyBytes = async (bytes) => {
              range.disabled = true;
              resetBtn.disabled = true;
              try {
                const rr = await fetch("/api/set-memory-cap", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ bytes }),
                });
                const dd = await rr.json().catch(() => ({}));
                if (!rr.ok) throw new Error(dd.error || "HTTP " + rr.status);
                range.value = String(bytes === 0 ? 0 : Math.round(bytes / STEP));
                out.textContent = label(bytes);
                showToast(i18n("settings.memoryCap.saved", { value: label(bytes) }), "good");
              } catch (e) {
                showToast(i18n("models.settings.saveFailed", { err: e.message }), "bad");
              } finally {
                range.disabled = false;
                resetBtn.disabled = false;
              }
            };
            resetBtn.disabled = false;
            resetBtn.addEventListener("click", () => {
              void applyBytes(d.default);
            });
            range.addEventListener("input", () => {
              out.textContent = label(toBytes(range.value));
            });
            range.addEventListener("change", () => {
              void applyBytes(toBytes(range.value));
            });
          } catch {
            out.textContent = "—"; // 못 읽으면 조작 불가로 둔다(거짓 값을 보여주지 않는다).
          }
        })();
        return row;
      };

      /**
       * 밝기·테마 공통 — 고른 값을 서버에 쓴다(`settings.json` 이 정본).
       * ★언어와 달리 **새로고침하지 않는다**: 밝기는 속성 한 줄, 테마는 스타일시트만
       *  다시 읽으면 되므로 화면을 버릴 이유가 없다.
       */
      const postTheme = async (body) => {
        const r = await fetch("/api/set-theme", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || "HTTP " + r.status);
        return data;
      };

      /** 셀렉트 한 줄 — 이름·설명·드롭다운. 언어 항목과 같은 모양이다. */
      const buildSelectRow = (headKey, descText, options, current, onPick) => {
        const row = document.createElement("div");
        row.className = "settings-row";
        const meta = document.createElement("div");
        meta.className = "settings-meta";
        const name = document.createElement("div");
        name.className = "settings-name";
        name.textContent = i18n(headKey);
        const desc = document.createElement("div");
        desc.className = "settings-desc";
        desc.textContent = descText;
        meta.appendChild(name);
        meta.appendChild(desc);
        const sel = document.createElement("select");
        sel.className = "chat-model-select";
        sel.title = i18n(headKey);
        for (const [value, label] of options) {
          const o = document.createElement("option");
          o.value = value;
          o.textContent = label;
          if (value === current) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener("change", async () => {
          const prev = current;
          sel.disabled = true;
          try {
            await onPick(sel.value);
          } catch (e) {
            showToast(i18n("theme.changeFailed", { err: e.message }), "bad");
            sel.value = prev;
          } finally {
            sel.disabled = false;
          }
        });
        row.appendChild(meta);
        row.appendChild(sel);
        return row;
      };

      /**
       * 「테마」 항목 — 설치된 프리셋 중 하나(`themes/*.css`).
       *
       * ★목록은 **서버가 주입한 값**에서 읽는다(`__TIGU_THEME__.themes`). 조회 엔드포인트를
       *  새로 만들면 "무슨 테마가 있나" 의 정본이 둘이 된다 — 언어가 이미 그 규약이다.
       *  그리고 그 목록의 정본은 **파일**이다: `<home>/themes/<이름>.css` 를 놓으면 여기
       *  저절로 나타난다(코드 변경 0).
       * ★고르면 스타일시트만 다시 읽는다 — 새로고침 불요.
       */
      const buildThemeRow = () => {
        const st = window.__TIGU_THEME__ || {};
        const list = Array.isArray(st.themes) ? st.themes : [];
        // ★특수 케이스가 없다 — **파일이 곧 목록**이고 `dark` 도 그중 하나다(언어와 동형).
        //  종전엔 "프리셋 없음" 을 목록 앞에 끼워 넣어서 화면엔 둘인데 파일은 하나라
        //  개수가 어긋났다(2026-08-26 사용자 지적). `themes/dark.css` 를 두어 없앴다.
        const opts = list.map((n) => [n, n]);
        return buildSelectRow(
          "theme.preset.head",
          i18n("theme.preset.hint").replace("{n}", String(opts.length)),
          opts,
          // 아직 안 골랐으면 = 기본 팔레트 = `dark` 를 고른 것과 같다.
          st.theme || "dark",
          async (next) => {
            await postTheme({ theme: next });
            const pre = document.getElementById("theme-preset");
            if (pre) pre.href = "/theme-preset.css?v=" + Date.now();
            if (window.__TIGU_THEME__) window.__TIGU_THEME__.theme = next;
            showToast(i18n("theme.changed"), "good");
          },
        );
      };

      /**
       * 「탭 제목」 항목 (2026-10-01 정태님) — 브라우저 탭에 뜨는 이름. 비우면 기본 제목.
       * ★현재값은 서버가 주입한 값(`__TIGU_THEME__.title`) — 테마와 같은 규약(조회 엔드포인트를 따로 두지 않는다).
       * ★바꾸면 탭이 바로 바뀐다(새로고침 불요). 기본 제목은 서버가 주입한 원본(`__TIGU_THEME__.defaultTitle`) — 서버가 이미
       *  사용자 제목으로 바꿔 내보내므로 화면이 `document.title` 로 기억하면 «비우면 기본» 이 안 됐다(적대 검토 F2).
       */
      const buildTitleRow = () => {
        const st = window.__TIGU_THEME__ || {};
        const row = document.createElement("div");
        row.className = "settings-row";
        const meta = document.createElement("div");
        meta.className = "settings-meta";
        const name = document.createElement("div");
        name.className = "settings-name";
        name.textContent = i18n("theme.title.head");
        const desc = document.createElement("div");
        desc.className = "settings-desc";
        desc.textContent = i18n("theme.title.hint");
        meta.appendChild(name);
        meta.appendChild(desc);
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "plugin-setting-input";
        inp.maxLength = 60;
        inp.value = st.title || "";
        const defaultTitle = typeof st.defaultTitle === "string" && st.defaultTitle !== "" ? st.defaultTitle : document.title;
        inp.placeholder = defaultTitle;
        let saved = inp.value;
        const save = async () => {
          const next = inp.value.trim();
          if (next === saved) return;
          inp.disabled = true;
          try {
            const r = await postTheme({ dashboardTitle: next });
            saved = typeof r.dashboardTitle === "string" ? r.dashboardTitle : next;
            inp.value = saved;
            if (window.__TIGU_THEME__) window.__TIGU_THEME__.title = saved;
            document.title = saved || defaultTitle;
            showToast(i18n("theme.changed"), "good");
          } catch (e) {
            showToast(i18n("theme.changeFailed", { err: e.message }), "bad");
            inp.value = saved;
          } finally {
            inp.disabled = false;
          }
        };
        inp.addEventListener("change", () => { void save(); });
        inp.addEventListener("keydown", (e) => { if (e.key === "Enter") inp.blur(); });
        row.appendChild(meta);
        row.appendChild(inp);
        return row;
      };

      /**
       * 「Enter 키」 항목 (2026-12-15 정태님) — 이 브라우저에만 저장(서버 설정 아님: 기기마다 키보드가 다르다).
       * ★값·판정은 util.js(`getEnterMode`·`setEnterMode`·`enterSends`) 한 곳 — 여기는 고르는 손잡이뿐이다.
       * ★저장이 막힌 브라우저면 이 페이지엔 적용하되 **그렇다고 말한다** — 말 안 하면 새로고침 뒤 고른 값이 사라져(이전 저장값이나 자동)
       *  «설정이 안 먹는다» 가 된다. 어느 값으로 돌아갈지는 단언하지 않는다(쓰기만 막혔으면 이전 저장값이 남는다).
       * ★선택지는 util.js `ENTER_MODES` 에서 — 정규화 허용값과 목록이 한 정의다.
       */
      const buildEnterKeyRow = () => {
        const labels = {
          auto: i18n("settings.enter.auto"),
          send: i18n("settings.enter.send"),
          newline: i18n("settings.enter.newline"),
        };
        const row = buildSelectRow(
          "settings.enter.head",
          i18n("settings.enter.hint"),
          ENTER_MODES.map((v) => [v, labels[v]]),
          getEnterMode(),
          async (next) => {
            if (!setEnterMode(next)) showToast(i18n("settings.enter.notSaved"), "warn");
          },
        );
        row.setAttribute("data-settings-row", "enter-key");
        return row;
      };

      /**
       * 「화면 언어」 항목 (2026-08-25 사용자: "언어선택은 무조건 있어야지").
       *
       * ★목록은 **서버가 주입한 카탈로그에서 읽는다**(`__TIGU_I18N__.available`). 조회
       *  엔드포인트를 새로 만들면 "무슨 언어가 있나" 의 정본이 둘이 되는데, 화면은 이미 그
       *  값을 받고 있다. 그리고 그 목록의 정본은 **파일**이다 — `<home>/locales/*.json` 을
       *  놓으면 여기 저절로 나타난다(코드 변경 0).
       * ★이름은 `Intl.DisplayNames` 가 만든다 — 언어 이름표를 손으로 관리하면 언어를 늘릴
       *  때마다 코드를 고쳐야 하고, 그러면 "파일 하나로 추가" 가 거짓이 된다.
       * ★고르면 **새로고침**한다. 카탈로그는 서빙 시점에 index.html 로 주입되므로(첫 렌더가
       *  깜빡이지 않게 한 선택), 이미 그려진 화면을 부분 갱신하는 길은 없다. 숨기지 않고
       *  그렇게 말한다.
       */
      const buildLocaleRow = () => {
        const row = document.createElement("div");
        row.className = "settings-row";
        const meta = document.createElement("div");
        meta.className = "settings-meta";
        const name = document.createElement("div");
        name.className = "settings-name";
        name.textContent = i18n("models.locale.head");
        const desc = document.createElement("div");
        desc.className = "settings-desc";
        meta.appendChild(name);
        meta.appendChild(desc);

        const cur = (window.__TIGU_I18N__ && window.__TIGU_I18N__.locale) || "ko";
        const list = (window.__TIGU_I18N__ && window.__TIGU_I18N__.available) || [cur];
        desc.textContent = i18n("models.locale.hint")
          .replace("{n}", String(list.length));

        const sel = document.createElement("select");
        sel.className = "chat-model-select";
        sel.title = i18n("models.locale.head");
        for (const code of list) {
          const o = document.createElement("option");
          o.value = code;
          o.textContent = localeDisplayName(code, cur);
          if (code === cur) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener("change", async () => {
          const next = sel.value;
          if (next === cur) return;
          sel.disabled = true;
          try {
            const r = await fetch("/api/set-locale", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ locale: next }),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.error || "HTTP " + r.status);
            showToast(i18n("models.locale.changing"), "good");
            setTimeout(() => window.location.reload(), 600);
          } catch (e) {
            showToast(i18n("models.locale.changeFailed", { err: e.message }), "bad");
            sel.value = cur;
            sel.disabled = false;
          }
        });

        row.appendChild(meta);
        row.appendChild(sel);
        return row;
      };

      /**
       * 언어 코드 → 사람이 읽는 이름. **그 언어 자신의 이름**을 우선한다("English",
       * "한국어") — 지금 화면 언어를 못 읽는 사람이 자기 언어를 찾는 자리이기 때문이다.
       * 현재 언어로 부르는 이름이 다르면 괄호로 덧붙인다("English (영어)").
       */
      const localeDisplayName = (code, current) => {
        const of = (inLocale) => {
          try {
            const n = new Intl.DisplayNames([inLocale], { type: "language" }).of(code);
            return typeof n === "string" && n !== code ? n : "";
          } catch { return ""; }
        };
        const own = of(code);
        const here = of(current);
        if (own === "") return here === "" ? code : here;
        return here === "" || here === own ? own : own + " (" + here + ")";
      };

      /**
       * 「오늘 로그」 항목 — **크기·마지막 기록을 보여준 뒤** 비우기를 제공한다.
       *
       * ★볼 수 없는 것을 지우는 버튼은 만들지 않는다. 대시보드엔 로그 뷰가 없으므로,
       *  최소한 "얼마나 쌓였고 언제 마지막으로 찍혔나"는 같은 자리에서 답해야 한다
       *  (그게 대개 비우려는 이유이기도 하다 — 용량).
       * ★버튼은 **비우기(truncate)** 다. 지우기·옮기기는 제공하지 않는다 — 손으로 옮기면
       *  데몬이 옛 파일에 계속 써서 로그가 조용히 사라지는데, 그 사고 때문에 만든 기능이
       *  같은 일을 하면 안 된다.
       */
      const buildLogRow = () => {
        const row = document.createElement("div");
        row.className = "settings-row";
        const meta = document.createElement("div");
        meta.className = "settings-meta";
        const name = document.createElement("div");
        name.className = "settings-name";
        name.textContent = i18n("models.log.head");
        const desc = document.createElement("div");
        desc.className = "settings-desc";
        desc.textContent = i18n("common.loading");
        meta.appendChild(name);
        meta.appendChild(desc);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "settings-toggle";
        btn.textContent = i18n("common.clear");
        btn.disabled = true;

        const fmtBytes = (n) =>
          n < 1024 ? n + "B"
          : n < 1024 * 1024 ? (n / 1024).toFixed(1) + "KB"
          : (n / 1024 / 1024).toFixed(1) + "MB";

        const paint = (s) => {
          if (!s || s.exists !== true) {
            desc.textContent = i18n("models.log.empty");
            btn.disabled = true;
            return;
          }
          const ago = s.lastWriteTs ? fmtAgo(s.lastWriteTs) : "";
          const others = s.otherDays > 0 ? i18n("models.log.otherDays", { n: s.otherDays }) : "";
          const last = ago ? i18n("models.log.lastWrite", { ago }) : "";
          desc.textContent = i18n("models.log.desc", { size: fmtBytes(s.bytes), last, others });
          btn.disabled = s.bytes === 0;
        };

        const load = async () => {
          try {
            const r = await fetch("/api/log-status");
            paint(r.ok ? await r.json() : null);
          } catch {
            desc.textContent = i18n("models.log.loadFailed");
            btn.disabled = true;
          }
        };

        btn.addEventListener("click", async () => {
          if (!window.confirm(i18n("models.log.clearConfirm"))) return;
          btn.disabled = true;
          try {
            const r = await fetch("/api/log-clear", { method: "POST" });
            const d = await r.json().catch(() => ({}));
            if (r.ok && d.ok === true) {
              showToast(i18n("models.log.cleared", { size: fmtBytes(d.clearedBytes || 0) }), "good");
              paint(d.status); // 서버가 준 사후 상태로 그린다(스스로 증명한 값).
            } else {
              showToast(i18n("models.log.clearFailed", { err: d.error || "HTTP " + r.status }), "bad");
              await load();
            }
          } catch (e) {
            showToast(i18n("models.log.clearFailed", { err: e.message }), "bad");
            await load();
          }
        });

        row.appendChild(meta);
        row.appendChild(btn);
        load();
        return row;
      };

      /**
       * @param {{open?:string}} [opts] `open` 이면 그 `data-settings-row` 를 펴고 스크롤한다
       *   (헤더 업데이트 칩 옆 `?` 가 「업데이트 내역」으로 데려올 때 쓴다).
       */
      /** 설정 화면 요청 번호 — 늦게 온 이전 요청의 응답이 새 그림을 덮지 않게(renderPluginsView 와 같은 규칙). */
      let settingsSeq = 0;
      const showSettings = async (opts) => {
        const seq = ++settingsSeq;
        setActiveNav("settings");
        setChatPanel("chat");
        setWorkbenchLayout();
        const root = document.getElementById("detail-panel");
        root.innerHTML =
          '<div class="page-view"><div class="detail-head"><div class="detail-accent"></div>' +
          '<div class="detail-name"></div></div><div class="empty"></div></div>';
        root.querySelector(".detail-name").textContent = i18n("nav.settings");
        root.querySelector(".empty").textContent = i18n("common.loading");
        // ★서버 기본과 같은 쪽으로 그린다 — 기본 켜짐(2026-10-01)이라 끄는 건 명시적 false 뿐이다. 조회가 실패했을 때 «꺼짐» 으로 그리면
        //  화면과 실제가 갈리고, 한 번 누르면 true 를 써서 «끄기» 에 두 번 눌러야 했다(적대 검토).
        let enabled = true;
        try {
          const r = await fetch("/api/suggestion");
          if (r.ok) {
            const d = await r.json();
            enabled = !(d && d.enabled === false);
          }
        } catch { /* 조회 실패 = 서버 기본(켜짐)으로 그린다(값은 서버가 정본) */ }
        // ★기다리는 사이 다른 화면으로 갔으면 그리지 않는다 (2026-10-09 적대 검토) — 실측: 설정을 누르고 0.3초 뒤 모델로 가면
        //  nav 는 모델인데 화면은 설정이었다(`#detail-panel` 은 모든 뷰가 같이 쓴다). 다시 누른 설정이면 새 요청이 그린다.
        if (seq !== settingsSeq || currentView !== "settings") return;
        renderSettingsRow(root, enabled);
        // ★행을 **클릭해서** 연다 — 여는 절차(로딩·1회 fetch·문구 전환)가 그 핸들러에만
        //  있으므로, 여기서 `hidden = false` 를 흉내 내면 그게 두 번째 사본이 된다.
        const want = opts && opts.open;
        if (typeof want === "string" && want !== "") {
          const target = root.querySelector('[data-settings-row="' + want + '"]');
          if (target !== null) {
            const b = target.querySelector("button");
            if (b !== null && !b.classList.contains("on")) b.click();
            target.scrollIntoView({ block: "center" });
          }
        }
      };

      // ── 변경 이력 · 업데이트 내역 (2026-08-24 / 2026-08-27) ────────────────────
      //  ★자리를 여기로 정한 이유(principle-check Q0): `#detail-panel` 은 자유 패널이 아니라
      //   **nav 목적지 본체**다(뷰별 `currentView` 전환). 홈에서 그걸 가로채면 다른 여덟 뷰와
      //   규칙이 갈리고, 새 목적지를 만들면 "새 네비 0" 이 거짓이 된다. `설정` 은 이미 nav 에
      //   있고 주제("이 설치본에 대한 것")도 맞다 — 진짜로 새 화면이 0이다.
      //  ★**버튼 뒤에 둔다**(사용자 지정). 설정을 열 때마다 140KB·153섹션을 그리던 것을
      //   누를 때만 그린다 — 설정의 본업은 토글이고, 릴리스 노트는 찾아서 보는 것이다.
      //   덤으로 안 누르면 fetch 도 0이다(설정 진입 비용이 원래대로 돌아온다).
      //
      //  ★**행이 둘인데 코드는 하나다** (2026-08-27). 「업데이트 내역」을 붙이면서 이 70줄을
      //   복사할 뻔했다 — 두 행은 *묻는 대상*만 다르고(지금 깔린 것 / 받을 것) 접힘·1회
      //   로딩·빈손 안내·마크다운 렌더가 전부 같다. 서버도 같은 모양(`{ markdown }`)으로
      //   답하게 맞춰서, 여기선 **URL 과 문구만** 다르게 준다.
      //   (정태님 지적으로 이 설계가 나왔다: *"설정에 변경 이력 밑에 업데이트 내역 하나 더"*.)
      /**
       * 마크다운 본문을 **접었다 펴는** 설정 행.
       * @param {{id:string, head:string, desc:string, missing:string, url:string}} spec
       */
      const buildMarkdownRow = (spec) => {
        const row = document.createElement("div");
        row.className = "settings-row";
        row.dataset.settingsRow = spec.id; // `?` 가 이 행을 찾아 연다.
        const meta = document.createElement("div");
        meta.className = "settings-meta";
        const name = document.createElement("div");
        name.className = "settings-name";
        name.textContent = spec.head;
        const desc = document.createElement("div");
        desc.className = "settings-desc";
        desc.textContent = spec.desc;
        meta.appendChild(name);
        meta.appendChild(desc);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "settings-toggle";
        btn.textContent = i18n("common.view");
        row.appendChild(meta);
        row.appendChild(btn);

        // 본문은 행 **아래**에 붙는다 — 행 자체가 열림 상태를 들고 있으므로 새 화면이 없다.
        const wrap = document.createElement("div");
        wrap.className = "changelog-body";
        wrap.hidden = true;
        const body = document.createElement("div");
        body.className = "md";
        wrap.appendChild(body);

        let loaded = false;
        btn.addEventListener("click", async () => {
          if (!wrap.hidden) { // 접기
            wrap.hidden = true;
            btn.textContent = i18n("common.view");
            btn.classList.remove("on");
            return;
          }
          wrap.hidden = false;
          btn.textContent = i18n("common.collapse");
          btn.classList.add("on");
          if (loaded) return; // 한 번만 받는다.
          body.className = "empty";
          body.textContent = i18n("common.loading");
          let md = "";
          try {
            const r = await fetch(spec.url);
            if (r.ok) md = String((await r.json()).markdown || "");
          } catch { /* 미도달 — 아래 안내로 떨어진다 */ }
          // ★없으면 **없다고 말한다** — 빈 화면으로 두면 "로딩 중" 과 구분이 안 된다.
          if (md.trim() === "") {
            body.textContent = spec.missing;
            return; // loaded 를 안 세운다 — 다시 눌러 재시도할 수 있게.
          }
          loaded = true;
          body.className = "md";
          if (typeof renderMarkdown === "function") body.innerHTML = renderMarkdown(md);
          else body.textContent = md; // 렌더러 부재 시 평문 폴백(내용은 잃지 않는다).
        });

        const frag = document.createDocumentFragment();
        frag.appendChild(row);
        frag.appendChild(wrap);
        return frag;
      };

      const buildChangelogRow = () =>
        buildMarkdownRow({
          id: "changelog",
          head: i18n("models.changelog.head"),
          desc: i18n("models.changelog.desc"),
          missing: i18n("models.changelog.missing"),
          // ★화면 언어를 실어 보낸다 (2026-09-02) — v0.46.0 에서 변경 내역을 언어별로 갈랐다.
          //  안 실으면 한국어 화면에서도 영어가 온다(`sse.js` 의 고정 "ko-KR" 날짜와 같은 부류).
          //  서버는 그 언어 파일이 없으면 기본(영어)으로 떨어진다 — 화면은 그걸 몰라도 된다.
          url: `/api/changelog?lang=${encodeURIComponent(currentLocale())}`,
        });

      // ★「받을 것」은 「가진 것」 **바로 밑**에 둔다 — 둘은 같은 질문의 과거·미래형이라
      //  떨어뜨려 놓으면 사용자가 어느 쪽을 보고 있는지 헷갈린다.
      //
      // ★**받을 게 없으면 아예 안 그린다** (2026-08-27 정태님: *"업데이트 내역이 없으면
      //  안 보여주는 게 어때?"*). 열어봐야 "없습니다" 인 행은 상시 배지와 같은 부류다 —
      //  자리만 차지하고 아무것도 안 말한다.
      //  ★★판정을 **새로 만들지 않는다**: 칩·`?`·이 행이 전부 `updateNotesVisible` 하나를
      //   본다(그건 다시 `updateChipView` 를 쓴다). 여기서 `state === "available"` 이라고
      //   적으면 판단의 네 번째 사본이고, 이 레포엔 그렇게 **두 화면이 같은 값에 반대로
      //   행동한** 전례가 있다(update-chip.js 머리말의 적대 검토 F4·F6).
      //  ★상태가 아직 안 왔으면(부팅 직후 설정으로 복원) 안 그린다. 갇히지 않는다 —
      //   판정이 도착하면 칩과 `?` 가 뜨고, 그 `?` 가 이 화면을 다시 그린다.
      const buildUpdateNotesRow = () => {
        if (!updateNotesVisible(updateChip.state())) return document.createDocumentFragment();
        return buildMarkdownRow({
          id: "update-notes",
          head: i18n("models.updateNotes.head"),
          desc: i18n("models.updateNotes.desc"),
          missing: i18n("models.updateNotes.missing"),
          url: `/api/update-changelog?lang=${encodeURIComponent(currentLocale())}`,
        });
      };

      // ── 에이전트 뷰(왼쪽 nav 1급 destination) ──────────────────────────────
      // 오른쪽 백그라운드 드로어와 "동일한" jobCards 데이터를 읽어 크게 렌더한다(별도 데이터
      // 모델·엔드포인트 없음). 진행 중/전체 토글·경과시간·마지막 스텝 로직 재사용. worker.*
      // lifecycle / llm.activity(worker:|agent:) 가 들어올 때마다 renderAgentsView 가 (뷰가
