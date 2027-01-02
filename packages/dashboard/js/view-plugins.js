
/**
 * 한도 표시 — **여기서 만든다** (2026-09-07 정태님).
 *
 * ★한 줄에 몰아넣지 않는다(정태님: *"줄 나눠서 이쁘게 좀 보이게 하자"*). 창이 둘이면
 *  «5시간 56% 남음 (34분 뒤 리셋) · 주간 19% 남음 (5일 뒤 리셋)» 이 되는데, 좁은 화면에서
 *  아무 데서나 접혀 어느 숫자가 어느 창 것인지 알 수 없었다. **창 하나 = 한 줄**이다.
 * ★그리고 **막대를 준다** — 이 화면에서 사람이 하는 일은 정확한 수를 읽는 게 아니라
 *  *"더 돌려도 되나"* 를 한눈에 보는 것이다. 숫자는 옆에 그대로 둔다(막대만 두면 못 읽는다).
 *
 * ★코어도 플러그인도 «한도» 라는 도메인을 알 필요가 없다. 코어는 모양(`windows[]`)만 나르고,
 *  문장은 **카탈로그가 있는 여기**가 만든다. 플러그인이 만들면 영어 화면에 한국어가 샌다
 *  (`i18n-catalogs-and-coverage` 가 정확히 그 부류를 막는다).
 * ★**모르는 값은 안 그린다** — 0% 로 뭉개면 그 숫자로 판단하게 된다.
 * ★창 이름은 **초에서 파생**한다 — 5시간·주간을 손으로 나열하지 않는다. 새 창 종류가
 *  생겨도 저절로 따라간다.
 */
function usageWindowLabel(seconds) {
  if (typeof seconds !== "number" || !(seconds > 0)) return i18n("plugins.auth.usage.window.generic");
  const h = seconds / 3600;
  if (h >= 24) {
    const d = Math.round(h / 24);
    return d === 7 ? i18n("plugins.auth.usage.window.week") : i18n("plugins.auth.usage.window.days", { n: d });
  }
  if (h >= 1) return i18n("plugins.auth.usage.window.hours", { n: Math.round(h) });
  return i18n("plugins.auth.usage.window.minutes", { n: Math.round(seconds / 60) });
}

function usageUntilLabel(resetAt, now) {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) return "";
  const s = Math.round((resetAt - now) / 1000);
  if (s <= 0) return i18n("plugins.auth.usage.until.soon");
  if (s < 3600) return i18n("plugins.auth.usage.until.minutes", { n: Math.max(1, Math.round(s / 60)) });
  const h = s / 3600;
  if (h < 24) {
    const hh = Math.floor(h);
    const mm = Math.round((h - hh) * 60);
    return mm === 0
      ? i18n("plugins.auth.usage.until.hours", { n: hh })
      : i18n("plugins.auth.usage.until.hoursMinutes", { h: hh, m: mm });
  }
  return i18n("plugins.auth.usage.until.days", { n: Math.round(h / 24) });
}

/**
 * 잰 뒤에 그 창이 초기화됐나 — 그러면 그 숫자는 **이미 없는 창**의 것이라 보이지 않는다(claude 캐시가 쓰는 규칙과 같다).
 * 오래 열어 두는 위젯에서 «12% 남음 · 곧 리셋» 이 몇 시간씩 남는다. 리셋 시각이 지난 뒤에 잰 값(제공자가 시각을 늦게 넘김)은 그대로 둔다.
 */
function usageWindowOver(usage, w, now) {
  return typeof w.resetAt === "number" && typeof usage.measuredAt === "number" && usage.measuredAt < w.resetAt && w.resetAt <= now;
}
/** 지금 한도에 걸려 있다고 말해도 되나 — 잰 뒤 초기화된 창이 있으면 모른다. */
function usageLimitHit(usage, now) {
  return !!usage && usage.limitReached === true && !(usage.windows || []).some((w) => usageWindowOver(usage, w, typeof now === "number" ? now : Date.now()));
}

/**
 * 창 하나 = 한 줄. 그리는 쪽과 **한 문장으로 요약하는 쪽**(title·aria)이 같은 데서 나온다 —
 * 두 벌로 지으면 화면과 툴팁이 갈린다.
 */
function usageRows(usage, now) {
  if (!usage || !Array.isArray(usage.windows) || usage.windows.length === 0) return [];
  const at = typeof now === "number" ? now : Date.now();
  const rows = [];
  for (const w of usage.windows) {
    const over = usageWindowOver(usage, w, at);
    const pct = !over && typeof w.remainingPercent === "number" ? Math.round(w.remainingPercent) : null;
    const left = pct === null ? "" : i18n("plugins.auth.usage.remaining", { n: pct });
    const split = pct === null ? "" : i18n("plugins.auth.usage.split", { used: 100 - pct, left: pct });
    const until = usageUntilLabel(w.resetAt, at);
    const reset = over ? i18n("plugins.auth.usage.resetPassed") : until === "" ? "" : i18n("plugins.auth.usage.reset", { when: until });
    if (left === "" && reset === "") continue;
    rows.push({ name: usageWindowLabel(w.windowSeconds), percent: pct, left, split, reset });
  }
  return rows;
}

/**
 * ★**「모른다」와 「아무 말도 안 한다」는 다르다** (2026-09-07 정태님: *"아무것도 안떠"*).
 *  빈 자리는 «이 제공자는 원래 한도를 안 알려준다» 로도, «지금 못 가져왔다» 로도 읽힌다.
 *  둘은 사용자가 할 일이 다르다(포기 vs 잠시 뒤 다시). 그 답이 로그에만 있으면 안 된다 —
 *  로그는 우리 것이지 사용자 것이 아니다.
 * ★그렇다고 숫자를 지어내지는 않는다. 말하는 것은 **이유와 시각**뿐이다.
 */
function usagePendingLine(usage, now) {
  if (!usage || (Array.isArray(usage.windows) && usage.windows.length > 0)) return "";
  // ★«기다려도 안 된다» 가 «잠시 뒤 다시» 보다 **먼저**다 — 둘이 겹치면 「N분 뒤 다시 시도」가
  //  영원히 떠 있게 되고, 그건 모름이 아니라 거짓 약속이다(2026-09-07 claude 실측).
  // 제공자가 이유와 할 일을 말해 주면 그걸 — 없으면 일반 문장.
  if (usage.unavailable === true) return typeof usage.reason === "string" && usage.reason !== "" ? usage.reason : i18n("plugins.auth.usage.unavailable");
  const at = typeof usage.retryAt === "number" ? usage.retryAt : null;
  if (at === null) return "";
  const when = usageUntilLabel(at, typeof now === "number" ? now : Date.now());
  return when === "" ? "" : i18n("plugins.auth.usage.pending", { when });
}

/**
 * **언제 잰 값인가** — 오래된 값이면 그렇다고 말한다 (2026-10-10 정태님: «한도가 항상 똑같이 나오네»). 새로 못 재면 마지막 값을
 * 보이는데, 시각이 없으면 몇 시간·며칠 전 숫자가 «지금» 으로 읽혔다. 30분 안이면 말하지 않는다(소음).
 */
function usageAgeLine(usage, now) {
  if (!usage || !Array.isArray(usage.windows) || usage.windows.length === 0 || typeof usage.measuredAt !== "number") return "";
  const ago = (typeof now === "number" ? now : Date.now()) - usage.measuredAt;
  if (!(ago >= 30 * 60_000)) return "";
  const min = Math.floor(ago / 60_000);
  if (min < 60) return i18n("plugins.auth.usage.ago.minutes", { n: min });
  const h = Math.floor(min / 60);
  if (h < 48) return i18n("plugins.auth.usage.ago.hours", { n: h });
  return i18n("plugins.auth.usage.ago.days", { n: Math.floor(h / 24) });
}

function formatUsageLine(usage, now) {
  const rows = usageRows(usage, now);
  if (rows.length === 0) return usagePendingLine(usage, now);
  const parts = rows.map(
    (r) => r.name + (r.left === "" ? "" : " " + r.left) + (r.reset === "" ? "" : " (" + r.reset + ")"),
  );
  const age = usageAgeLine(usage, now);
  return parts.join(" · ") + (usageLimitHit(usage, now) ? i18n("plugins.auth.usage.limitReached") : "") + (age === "" ? "" : " — " + age);
}

      /**
       * **플러그인 뷰** — 목록 + 네 동작 + 요구 권한 (2026-08-28).
       *
       * ★자리를 nav 1급 목적지로 잡은 이유(정태님: *"플러그인 메인메뉴를 하나 따로 두는 게
       *  낫겠는데"*): 인벤토리는 *"무엇이 있나"* 를 보는 **읽기 전용** 자리인데, 플러그인엔
       *  **동작이 넷**(설치·제거·켜기·끄기)이고 보여줄 것도 많다(출처·버전·요구 권한·꽂힌
       *  capability). 성격이 다르다.
       *  ★앞서 「변경 이력」을 설정에 넣으며 *"새 네비 0"* 을 지킨 것과 모순이 아니다 —
       *   그건 **읽기 전용 한 덩어리**라서 맞았고, 여기는 반대다.
       *
       * ★**판단은 서버에 있다.** 이 파일은 `/api/plugins` 가 주는 것을 그리고, 누르면
       *  `/api/plugins/action` 을 부를 뿐이다 — 무엇이 켜져 있나·뺄 수 있나를 여기서 다시
       *  계산하지 않는다(가장자리는 판단하지 않는다).
       */
      const pluginsState = { items: [], meta: {}, busy: "", restartPending: false };
      /**
       * 플러그인 문구 — **그 플러그인 카탈로그만** 본다(코어 테이블로 안 넘어간다).
       *
       * ★넘어가면 경계가 무너진다: 플러그인이 `common.cancel` 같은 키를 쓰면 우리 문구가
       *  조용히 잡히고, 나중에 우리가 그걸 고치면 남의 설정 이름이 같이 바뀐다. 없으면
       *  키가 그대로 보이는데, 그건 실패지만 **보이는 실패**다(위젯 호스트와 같은 규칙).
       */
      const pluginCatalogs = new Map();
      /** 색 칸에서 고르고 아직 저장하지 않은 색 — `<플러그인>:<키>` → `#rrggbb`. 화면을 다시 그려도 미리보기가 남게(저장·취소·기본값이 지운다). */
      const pendingColors = new Map();
      /** 저장 요청이 나가 있는 색 칸(`<플러그인>:<키>`) — 전체 `busy` 는 다른 플러그인을 누르면 바뀌므로, 같은 색을 두 번 보내지 않게 칸별로 막는다(독립 검토 R4). */
      const savingColors = new Set();
      const pluginText = (plugin, key) => {
        if (!key) return "";
        const c = pluginCatalogs.get(plugin);
        return c && typeof c[key] === "string" ? c[key] : "";
      };
      const loadPluginCatalog = async (plugin) => {
        if (pluginCatalogs.has(plugin)) return;
        pluginCatalogs.set(plugin, {}); // 한 번만 시도한다.
        const loc = (window.__TIGU_I18N__ && window.__TIGU_I18N__.locale) || "ko";
        try {
          const r = await fetch(
            "/plugin-asset/" + encodeURIComponent(plugin) + "/locales/" + encodeURIComponent(loc) + ".json",
          );
          if (r.ok) pluginCatalogs.set(plugin, await r.json());
        } catch {
          /* 카탈로그는 덤이다 — 없으면 키가 보인다 */
        }
      };

      /**
       * **구독 인증 상태** — 이 설치에 등록된 auth provider 와 «지금 인증됐나» (2026-09-05).
       *
       * ★provider 이름을 여기 적지 않는다. 어떤 구독이 있는지는 서버(auth 레지스트리)가 알고,
       *  어느 플러그인 것인지는 그 플러그인의 **선언**(`needs.auth`)이 말한다 — 화면은 둘을
       *  맞춰 보기만 한다. 셋째 구독이 생겨도 이 파일은 안 고친다.
       */
      const authState = { providers: [], busy: "" };
      /**
       * **한도는 상세를 열 때 가져온다** (2026-09-09 정태님: *"플러그인 상세정보는 플러그인
       * 자체를 눌렀을 때 처리해도 되지 않아?"*).
       *
       * ★종전엔 목록 응답(`/api/auth-providers`)이 **모든 provider 의 사용량을 다 기다렸다**
       *  — claude 는 CLI 를 spawn 하고(시한 25초) codex 는 외부를 때린다(5초). 그런데 그
       *  숫자를 그리는 자리는 이 상세 카드 하나뿐이고 목록 행엔 안 나온다. 아무도 안 볼 수도
       *  있는 숫자 때문에 **플러그인 메뉴 전체가 멈췄다.**
       * ★provider 하나씩, 상태는 셋: 없음(안 물어봄) · `"…"`(묻는 중) · 값/`null`(모름).
       *  «묻는 중» 과 «모름» 을 구분해야 화면이 «모름» 을 성급히 단정하지 않는다.
       */
      const usageState = new Map();
      /** 🔄 를 다시 켤 타이머 — provider 마다 하나(재렌더마다 쌓이지 않게). */
      const refreshUnlockTimers = new Map();
      /** provider 마다 «잊은 횟수» — 잊기 전에 시작한 조회의 답(옛 자격의 것)은 늦게 와도 쓰지 않는다(`forgetUsage`). */
      const usageGen = new Map();
      /**
       * 인증이 바뀌어 다시 묻는 provider — 다음 한 번의 조회에 «인증 직후» 를 실어 보낸다. provider 는 그때 자격 저장(토큰 갱신)을
       * 일으키지 않는다(`UsageQueryOptions`). 화면을 처음 열 때의 조회·🔄 는 종전 그대로다.
       */
      const usageAfterAuth = new Set();
      const loadUsage = async (provider, force) => {
        if (!force && usageState.has(provider)) return; // 한 번만 — 재렌더로 다시 안 묻는다
        const gen = usageGen.get(provider) ?? 0;
        const afterAuth = usageAfterAuth.delete(provider) && !force; // 🔄(force)는 종전 그대로 — 표시는 한 번 쓰면 지운다
        usageState.set(provider, "loading");
        // ★여기서 **다시 그리지 않는다** (2026-09-09, 적대 검토 P2). 이 함수는
        //  `buildPluginCard` 안에서 불리므로(첫 `await` 전까지 동기 실행), 여기서
        //  `renderPluginsView()` 를 부르면 **렌더 안에서 렌더**가 돈다: 안쪽이
        //  `root.innerHTML` 을 갈아끼운 뒤 바깥이 이어서 살아있는 노드에 설치 행을 한 벌
        //  더 붙였다 — 실측으로 조회가 끝날 때까지(claude CLI 2.3초, 시한 25초) 입력칸과
        //  설치 버튼이 **두 벌**이었다.
        //  ★잃는 것도 없다: 호출부가 `usageState.set` **직후에** 상태를 읽으므로 지금
        //   돌고 있는 렌더가 이미 «확인하는 중» 을 그린다.
        let answer;
        try {
          const r = await fetch(
            "/api/auth-usage?provider=" + encodeURIComponent(provider) + (afterAuth ? "&after=auth" : ""),
            { method: force ? "POST" : "GET", cache: "no-store" },
          );
          const d = await r.json();
          answer = d && d.usage !== undefined ? d.usage : null;
        } catch {
          answer = null; // 못 물었으면 «모름» — 0% 로 뭉개지 않는다
        }
        if ((usageGen.get(provider) ?? 0) !== gen) return; // 도는 사이 자격이 바뀌었다 — 옛 답이다(새 조회가 그린다)
        usageState.set(provider, answer);
        // 물어봐야 로그인을 아는 provider(여러 단계 연결)는 방금 알게 됐을 수 있다(인증됨 → 미인증도) — 목록을 다시 읽어 상태와 버튼을 맞춘다.
        if (authState.providers.find((x) => x && x.provider === provider)?.setup) {
          for (const p of new Set([...((await fetchAuthProviders()) ?? []), provider])) repaintAuthBox(p);
        }
        // ★한도 블록만 다시 그린다 — 화면 전체를 다시 그리면 입력 중이던 설치 칸·로그인 칸이 지워진다(repaintAuthUsage).
        repaintAuthUsage(provider);
      };
      /**
       * 그 provider 의 한도를 **잊는다** — 다음 렌더가 새로 묻는다 (2026-11-20 정태님 «인증이 완료되면 한도 게이지도 갱신»).
       * ★한도 값은 **물었을 때의 인증**에 대한 답이다. 인증이 바뀌면(로그인·재인증·로그아웃) 그 값은 다른 자격·다른 계정의 것일 수 있다.
       *  종전엔 이 화면이 provider 마다 **페이지가 사는 동안 한 번만** 물어, 재인증 뒤에도 인증 전 «대기/모름»·옛 계정 숫자가 남았다.
       * ★🔄 잠금 타이머도 같이 버린다 — 그 시각은 옛 답이 정한 것이다(남기면 새 답의 시각으로 다시 걸리지 않는다).
       */
      const forgetUsage = (provider) => {
        usageGen.set(provider, (usageGen.get(provider) ?? 0) + 1);
        usageState.delete(provider);
        const t = refreshUnlockTimers.get(provider);
        if (t !== undefined) clearTimeout(t);
        refreshUnlockTimers.delete(provider);
      };
      /**
       * 마지막으로 읽은 «인증됐나 + 자격 표지»(`credential` — 서버가 감춰 준다, `routes-auth.ts`). 표지가 있어야 **이미 인증된 provider 의
       * 재인증**(계정 교체)을 안다. 읽기 실패로 지우지 않는다(모름은 변화가 아니다).
       */
      const authSeen = new Map();
      const authKeyOf = (p) => String(p.authenticated) + "|" + (typeof p.credential === "string" ? p.credential : "-");
      /**
       * provider 하나의 «인증됐나 + 표지» 를 기준으로 삼는다 — 기준과 다르면 한도를 잊는다. 처음 보는 것도 «다름» 으로 친다(비교 하나로
       * 끝난다 — 그때는 아직 아무것도 안 물어 잊을 것도 없다).
       * `afterLogin` — 이 변화를 이 화면의 로그인(칸 감시·붙여넣기 마무리)에서 봤나. 그때만 다음 조회에 «인증 직후» 를 싣는다 — 화면을
       *  다시 열 때 읽은 목록이 본 변화는 캐시만 버리고 보통 조회로 묻는다(일반 GET 계약 그대로).
       * @returns 바뀌었나
       */
      const noteAuthSeen = (p, afterLogin) => {
        const key = authKeyOf(p);
        if (authSeen.get(p.provider) === key) return false;
        // 처음 보는 것은 화면을 여는 보통 조회다.
        if (afterLogin && authSeen.has(p.provider)) usageAfterAuth.add(p.provider);
        else usageAfterAuth.delete(p.provider);
        forgetUsage(p.provider);
        authSeen.set(p.provider, key);
        return true;
      };
      /** 한도를 물을 수 있나 — 인증됐거나, 물어봐야 로그인을 아는 구독이면 연결돼 있을 때. */
      const canAskUsage = (info) => !!info && info.hasUsage === true && (info.authenticated === true || (info.authenticated === null && info.setup?.connected === true));
      /** 목록 요청 번호 — 로그인 감시(`watchAuthChange`)와 다른 갱신이 겹칠 때 늦게 온 **옛** 응답이 새 상태를 덮지 않게. */
      let authReqSeq = 0;
      let authReqApplied = 0;
      /** 마지막 목록 읽기가 실패했나 — «그런 구독이 없다» 와 가른다. */
      let authReadFailed = false;
      /**
       * **응답을 적용하는 지금** 로그인 칸이 화면에 있는 provider 의 변화만 «인증 직후» 로 친다(`noteAuthSeen`) — 요청을 보낸 쪽(감시·붙여넣기)이
       *  아니라 바뀐 provider 자신의 칸으로 판정한다: 칸이 둘 열려 있으면 어느 감시가 먼저 읽든 같고, 응답을 기다리는 사이 칸이 사라졌으면
       *  «인증 직후» 가 남지 않는다(집중 검토 G6·G7).
       * @returns {string[] | null} «인증됐나»·자격 표지가 바뀐 provider(한도를 잊은 것들) — 목록을 못 읽었으면 `null`.
       *  ★오류 응답(브리지가 죽으면 프록시가 `502 + {error}` 를 준다)·모양이 틀린 응답도 «못 읽음» 이다 — 빈 목록으로 적용하지 않는다.
       */
      const fetchAuthProviders = async () => {
        const seq = ++authReqSeq;
        const changed = [];
        try {
          const r = await fetch("/api/auth-providers", { cache: "no-store" });
          if (!r.ok) throw new Error("HTTP " + r.status);
          const d = await r.json();
          if (!d || !Array.isArray(d.providers)) throw new Error("no providers");
          if (seq < authReqApplied) return changed;
          authReqApplied = seq;
          authReadFailed = false;
          authState.providers = d.providers;
          // ★화면 밖에서 끝난 인증(웹 OAuth 자동 콜백·발급기 창·터미널 발급)은 이 화면이 모른다 — 다시 읽었을 때 «인증됐나» 나
          //  자격 표지가 바뀌었으면 그 provider 의 한도를 잊는다(로그아웃 뒤 옛 숫자가 «미인증» 옆에 남던 것도 같은 자리다).
          for (const p of authState.providers) {
            if (!p || typeof p.provider !== "string") continue;
            if (noteAuthSeen(p, watchingLogin(p.provider))) changed.push(p.provider);
          }
          // 이제 물을 수 없는 구독(연결을 끊음·목록에서 사라짐)의 값도 버린다 — 표지가 그대로여도 그 계정의 숫자가 아니다.
          for (const id of [...usageState.keys()]) {
            if (canAskUsage(authState.providers.find((x) => x && x.provider === id))) continue;
            forgetUsage(id);
            if (!changed.includes(id)) changed.push(id);
          }
          repaintUsageWidgets(); // 상세가 닫혀 있어도 위젯은 떠 있다
        } catch {
          // 못 읽었다 — 마지막으로 읽은 목록을 그대로 둔다(처음부터 못 읽었으면 빈 목록 = «모른다»). 읽기 실패는 인증 상태의 변화가
          //  아니다: 지우면 감시 한 번의 실패로 다른 provider 까지 «모름» 이 되고 막 받은 인증의 게이지도 못 그린다.
          if (seq > authReqApplied) {
            authReadFailed = true;
            repaintUsageWidgets();
          }
          return null;
        }
        return changed;
      };
      /**
       * **로그인 칸이 열려 있는 동안만** «인증됐나» 를 다시 읽는다 (2026-11-21, 인증 후 한도 게이지 갱신).
       * ★화면 밖에서 끝나는 인증 — codex 자동 콜백(콜백 페이지가 «곧 인증됨으로 바뀐다» 고 말한다)·claude 발급기 창·터미널 발급 —
       *  은 이 화면에 알려 주는 길이 없다. 그래서 이 화면이 로그인을 시작한 provider 를, 칸이 화면에 있는 동안 목록으로 확인한다 —
       *  처음 10분(codex 로그인 세션 수명)은 3초마다, 그 뒤엔 30초마다(터미널 발급은 언제 끝날지 모른다 — 칸이 열려 있으면 계속 본다).
       *  목록은 네트워크 없는 동기 판정이고(`isAuthenticated`), 한도는 바뀐 뒤 한 번만 묻는다.
       * ★이미 인증된 provider 의 재인증은 «인증됐나» 가 그대로라 자격 표지로 잡는다 — 표지를 안 주는 provider 면 화면 붙여넣기로 끝낸
       *  재인증만 잡는다(`submit`). 다른 프로세스가 쓴 자격(터미널 발급)은 목록 라우트가 먼저 따라간다(`followHomeCredentials`).
       * ★표지가 바뀌었다고 **로그인이 끝난 것은 아니다** — 토큰 자동 갱신도 바꾼다. 그래서 칸을 닫지 않고(전체 렌더 X) 바뀐
       *  provider 의 상태·한도만 제자리에서 다시 그리고, 칸이 있는 동안 계속 본다. 칸을 닫는 것은 붙여넣기 성공뿐이다.
       */
      const AUTH_WATCH_EVERY_MS = 3_000;
      const AUTH_WATCH_FAST_FOR_MS = 10 * 60_000;
      const AUTH_WATCH_SLOW_EVERY_MS = 30_000;
      /** provider 마다 지금 도는 감시 하나 — 로그인을 다시 누르면 앞 감시는 멈춘다. */
      const authWatch = new Map();
      /** 그 provider 의 로그인 칸 감시가 **지금** 살아 있나(칸이 화면에 있다) — «인증 직후» 판정은 응답을 적용하는 이 순간에 한다. */
      const watchingLogin = (id) => authWatch.get(id)?.panel.isConnected === true;
      const watchAuthChange = (id, panel) => {
        const mine = { panel };
        authWatch.set(id, mine);
        const slowAfter = Date.now() + AUTH_WATCH_FAST_FOR_MS;
        const alive = () => authWatch.get(id) === mine && panel.isConnected;
        const every = () => (Date.now() < slowAfter ? AUTH_WATCH_EVERY_MS : AUTH_WATCH_SLOW_EVERY_MS);
        const tick = async () => {
          if (!alive()) return;
          const changed = await fetchAuthProviders();
          if (changed !== null) for (const p of changed) repaintAuthBox(p);
          if (alive()) setTimeout(() => void tick(), every());
        };
        setTimeout(() => void tick(), AUTH_WATCH_EVERY_MS);
      };
      /** 이 플러그인이 서빙한다고 **선언한** provider 들(매니페스트 needs.auth). */
      const authProvidersOf = (p) => {
        const fact = (Array.isArray(p.needsFacts) ? p.needsFacts : []).find((f) => f && f.kind === "auth");
        if (!fact || typeof fact.value !== "string") return [];
        return fact.value.split(",").map((v) => v.trim()).filter((v) => v !== "");
      };

      /** 메뉴의 플러그인 수 — 쓰는 자리는 여기 하나(목록 화면·부팅 갱신이 같이 부른다). */
      const setPluginNavCount = (n) => {
        const nav = document.getElementById("nav-plugin-count");
        if (nav) nav.textContent = String(n);
      };

      /**
       * 부팅·주기 갱신용 — 목록만 받아 메뉴 수를 맞춘다(다른 메뉴처럼 화면을 안 열어도).
       * ★2026-10-22 사용자 «메뉴에서 플러그인 개수가 0» — 08-28 메뉴를 만들 때 HTML 에 0 을 박고 채우는 코드를 안 달아 늘 0 이었다.
       */
      const fetchPluginCount = async () => {
        try {
          const r = await fetch("/api/plugins", { cache: "no-store" });
          if (!r.ok) return;
          const d = await r.json();
          if (Array.isArray(d.items)) { setPluginNavCount(d.items.length); setPluginBadges(d.items); }
        } catch {
          /* 다음 주기에 다시 */
        }
      };

      const fetchPlugins = async () => {
        try {
          const r = await fetch("/api/plugins", { cache: "no-store" });
          if (!r.ok) throw new Error("HTTP " + r.status);
          const d = await r.json();
          pluginsState.items = Array.isArray(d.items) ? d.items : [];
          setPluginNavCount(pluginsState.items.length);
          pluginsState.meta = d;
          // 인증 상태는 별 라우트다(레지스트리가 정본) — 같은 새로고침에 함께 읽는다.
          await fetchAuthProviders();
          // 설정·위젯 행이 있는 것만 문구를 데려온다(없으면 요청 0).
          // ★위젯 이름(`labelKey`)도 **그 플러그인** 카탈로그의 키다 — 설정과 같은 규칙이라
          //  조건을 나란히 둔다(빠뜨리면 토글에 키가 그대로 보인다).
          await Promise.all(
            pluginsState.items
              .filter(
                (p) =>
                  (Array.isArray(p.settings) && p.settings.length > 0) ||
                  (Array.isArray(p.widgets) && p.widgets.length > 0),
              )
              .map((p) => loadPluginCatalog(p.name)),
          );
          return true;
        } catch {
          pluginsState.items = [];
          pluginsState.meta = {};
          return false;
        }
      };

      /**
   * 선언을 **내 언어의 한 줄**로. 서버가 준 데이터(`needsFacts`)를 카탈로그로 옮긴다.
   *
   * ★자리표시자 이름은 카탈로그와 짝이다(`{hosts}`·`{slots}`) — 회귀
   *  `i18n-placeholders-match-callsites` 가 호출부까지 대조하므로 여기서 틀리면 운다.
   */
  const needsText = (p) => {
    const facts = p && p.needsFacts;
    if (!Array.isArray(facts) || facts.length === 0) return (p && p.needs) || "";
    // ★키를 **리터럴로** 적는다 — `"plugins.need." + f.kind` 로 조립하면 회귀
    //  `i18n-keys-complete` 가 키를 못 보고, 오타 하나가 사용자 화면에 키 문자열로
    //  뜬다(실제로 이 검사가 잡았다). 서버가 모르는 kind 를 보내면 빈 칸이 아니라
    //  **kind 이름**을 보여준다 — 모르는 것을 없는 것처럼 감추지 않는다.
    const line = (f) =>
      f.kind === "network"
        ? i18n("plugins.need.network", { hosts: f.value || "" })
        : f.kind === "ui"
          ? i18n("plugins.need.ui", { slots: f.value || "" })
          : f.kind === "networkUnknown"
            ? i18n("plugins.need.networkUnknown")
            : f.kind === "outbound"
              ? i18n("plugins.need.outbound")
              : f.kind === "llm"
                ? i18n("plugins.need.llm")
                : f.kind === "auth"
                  ? i18n("plugins.need.auth", { ids: f.value ?? "" })
                  : f.kind === "executor"
                    ? i18n("plugins.need.executor")
                    : String(f.kind);
    return facts.map(line).join(" · ");
  };

  /**
   * **끄기 전에 물어야 하는가** — 켜는 건 안 묻고, 끄는 것만, 그것도 자기참조일 때만.
   *
   * ★인라인 조건이던 것을 이름으로 꺼냈다 (2026-08-30, 적대 검토 B-G1). 검사가 소스만
   *  볼 수 있어서 **극성 반전**(끌 때가 아니라 켤 때 묻기)이 안 잡혔다 — 사고 그 자체가
   *  복원되는데 그물은 초록이었다. 이름이 있으면 회귀가 **불러서** 네 조합을 다 밟는다.
   */
  const needsDisableConfirm = (p) => p.enabled !== false && p.selfReferential === true;

  /** 플러그인 동작 하나 — 서버가 `{ ok: true }` 로 받아들였을 때만 `true`(거절·전송 실패·알 수 없는 응답은 `false`). */
  const pluginAction = async (action, name, extra) => {
        pluginsState.busy = name + ":" + action;
        renderPluginsView();
        let ok = false;
        try {
          const r = await fetch("/api/plugins/action", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, name, ...(extra || {}) }),
          });
          const d = await r.json().catch(() => ({}));
          ok = r.ok && d.ok === true;
          // ★서버가 준 **키**로 화면 언어에 맞춰 그린다 (2026-08-30, 적대 검토 C조 C3).
          //  종전엔 `d.reason` 을 그대로 띄워서 영어 사용자가 토스트에서 한국어를 만났다 —
          //  0.43.2 가 "화면 언어대로 나옵니다" 라고 고친 바로 그 기능의 형제 경로였다.
          // ★해석됐을 때만 쓴다. `i18n` 은 없는 키면 **키 자체**를 돌려주므로, 카탈로그가
          //  아직 그 키를 모르면 `plugins.reason.…` 라는 글자가 뜬다 — 그건 한국어 문장보다
          //  나쁘다. 그래서 서버 문장이 마지막 폴백으로 남는다(여기서 문장을 지어내진 않는다).
          // ★토스트도 반환값과 같은 판정(`ok`)으로 고른다 — 비 JSON·`ok` 없는 오류 응답을 «완료» 로 띄우지 않게.
          if (!ok) {
            const t = d.reasonKey ? i18n(d.reasonKey, d.reasonArgs) : "";
            showToast(t && t !== d.reasonKey ? t : d.reason || i18n("plugins.failed"), "bad");
          }
          else if (action === "enable" || action === "install") {
            // ★코드 갱신은 재부팅이 필요하다 — 되는 척하지 않는다(ESM 캐시, 실측).
            showToast(
              needsText(d)
                ? i18n("plugins.installed", { needs: needsText(d) })
                : i18n("plugins.done"),
              "good",
            );
          } else if (d.restartNeeded === true) {
            // 홈 `.env` 에 저장했다 — 플러그인은 부팅 때 읽으므로 재시작해야 먹는다. 되는 척하지 않고 화면 위에 버튼으로 남긴다.
            pluginsState.restartPending = true;
            showToast(i18n("plugins.savedRestart"), "good");
          } else showToast(i18n("plugins.done"), "good");
        } catch (e) {
          showToast(i18n("plugins.failed") + ": " + e.message, "bad");
        } finally {
          pluginsState.busy = "";
          // 끄거나 지운 플러그인의 입력창 위 위젯은 바로 뗀다 · 켜거나 설치했으면 바로 읽는다.
          if (ok && action !== "set-setting") {
            window.composerWidgetsChanged?.(action === "disable" || action === "remove" ? (x) => x.type.startsWith(name + "/") : undefined);
          }
          await fetchPlugins();
          renderPluginsView();
        }
        return ok;
      };

      /**
       * 기본 플러그인 아이콘 — **하나를 공통으로** 쓴다 (2026-09-02 정태님이 그림 지정).
       *
       * ★대시보드가 **자기 자산으로** 들고 있다(`packages/dashboard/plugin-default.png`).
       *  플러그인이 들고 오는 아이콘과 달리 이건 우리 파일이라, 서드파티 파일 서빙 문
       *  (`/api/plugin-icon`, 래스터만·심링크 검사)을 지나지 않는다 — 브랜드 아이콘
       *  (`/icon.png`)과 같은 자리, 같은 대접이다.
       */
      const pluginIconImg = () => {
        const img = document.createElement("img");
        img.className = "plugin-item-icon";
        img.src = "/plugin-default.png";
        img.alt = "";
        return img;
      };

      /**
       * 목록 한 줄 — **아이콘 · 이름 · 설명만** (2026-09-02 사용자 지정). 나머지(버전·권한·
       * 설정·켜기끄기·제거)는 눌렀을 때 오른쪽 상세에서 본다.
       * ★목록에 다 담으면 훑을 수가 없다 — 고르는 화면과 다루는 화면은 하는 일이 다르다.
       */
      const buildPluginListRow = (p) => {
        const row = document.createElement("button");
        row.type = "button";
        row.className =
          "plugin-item" +
          (p.name === selectedPluginName ? " on" : "") +
          (p.enabled === false ? " off" : "");
        // ★선언이 있으면 그 파일을, 없으면 기본 아이콘을 (2026-09-02 사용자 지정).
        //  파일이 깨졌거나 사라졌으면 `onerror` 로 기본으로 떨어진다 — 목록에 빈 칸이
        //  생기면 «망가졌다» 로 읽히고, 아이콘 하나 때문에 그럴 이유가 없다.
        if (p.meta && typeof p.meta.icon === "string" && p.meta.icon !== "") {
          const img = document.createElement("img");
          img.className = "plugin-item-icon";
          img.alt = "";
          img.src = "/api/plugin-icon?name=" + encodeURIComponent(p.name);
          img.addEventListener("error", () => {
            img.replaceWith(pluginIconImg());
          });
          row.appendChild(img);
        } else {
          row.appendChild(pluginIconImg());
        }
        const body = document.createElement("div");
        body.className = "plugin-item-body";
        const nm = document.createElement("div");
        nm.className = "plugin-item-name";
        nm.textContent = p.name;
        body.appendChild(nm);
        const about = pickPluginText(p.meta && p.meta.description);
        if (about !== "") {
          const d = document.createElement("div");
          d.className = "plugin-item-desc";
          d.textContent = about;
          body.appendChild(d);
        }
        row.appendChild(body);
        row.dataset.searchText = [p.name, about, kindLabel(primaryKindOf(p))]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        row.addEventListener("click", () => {
          selectedPluginName = p.name;
          renderPluginsView();
        });
        return row;
      };

      /**
       * 설명 고르기 — 서버가 문자열이나 **언어별 객체**를 준다. 고르는 건 화면 몫이다.
       * 현재 언어 → en → 첫 번째 순(빈손보다 낫다). ★목록과 상세가 **같은 함수**를 쓴다 —
       * 두 벌로 지으면 한쪽만 언어를 따라간다.
       */
      const pickPluginText = (v) => {
        if (typeof v === "string") return v;
        if (!v || typeof v !== "object") return "";
        const loc = (window.__TIGU_I18N__ && window.__TIGU_I18N__.locale) || "ko";
        return v[loc] || v.en || Object.values(v)[0] || "";
      };

      /**
       * 이 플러그인의 **대표 종류** — 그룹과 검색이 같은 값을 쓴다.
       * ★필드 이름은 `capabilities` 다(`kind` 가 아니다 — 로더가 정규화해 내보낸다).
       *  옛 이름도 받아둔다: 업데이트 도중 옛 데몬에 새 화면이 붙는 순간이 있다.
       * ★여럿이면 첫 번째 — 그건 플러그인이 스스로 적은 강조이고, 양쪽 그룹에 중복으로
       *  넣으면 헤더의 개수 합이 전체와 안 맞는다.
       */
      const primaryKindOf = (p) => {
        const k = p.capabilities ?? p.kind;
        return (Array.isArray(k) ? k[0] : k) || "unknown";
      };

      /** 지금 고른 플러그인 이름 — 목록과 상세를 잇는 유일한 상태다. */
      let selectedPluginName = "";

      /**
       * 로그인 흐름 — **서버가 준 계획(plan)대로 그린다.**
       *
       * plan 은 세 조각을 선택적으로 갖는다: 열 `openUrl`(웹 OAuth) · 그 기계 터미널에서 돌릴
       * `command`(TTY 가 필요한 흐름) · 붙여넣기 `pasteHint`. 무엇이 오느냐는 provider 마다
       * 다르고(실측: codex=웹 OAuth 끝까지 / claude=CLI 라 TTY 필요), 화면은 온 것만 그린다.
       *
       * ★붙여넣기 칸은 `pasteHint` 가 있으면 **언제나** 연다. 자동 콜백은 못 믿고(2026-08-11
       *  윈도우 실사고), 폰에서 열었다면 콜백의 localhost 는 폰이라 **원리적으로** 안 온다.
       */
      const startAuthLogin = async (id, panel, btn) => {
        authState.busy = id;
        btn.disabled = true;
        panel.hidden = false;
        panel.textContent = i18n("common.loading");
        let plan = null;
        try {
          const r = await fetch("/api/auth-login-begin", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: id }),
          });
          const d = await r.json();
          if (d.ok !== true) throw new Error(d.error || i18n("plugins.auth.failed"));
          plan = d.plan || {};
        } catch (e) {
          panel.textContent = i18n("plugins.auth.failed") + ": " + e.message;
          authState.busy = "";
          btn.disabled = false;
          return;
        }
        panel.textContent = "";
        const line = (text, cls) => {
          const el = document.createElement("div");
          el.className = cls || "plugin-auth-line";
          el.textContent = text;
          panel.appendChild(el);
          return el;
        };
        if (plan.summary) line(plan.summary);
        if (plan.openUrl) {
          // 새 탭으로 보낸다. 팝업 차단으로 안 열릴 수 있으므로 **주소도 같이** 준다.
          window.open(plan.openUrl, "_blank", "noopener");
          const a = document.createElement("a");
          a.className = "plugin-auth-url";
          a.href = plan.openUrl;
          a.target = "_blank";
          a.rel = "noreferrer noopener";
          a.textContent = i18n("plugins.auth.openAgain");
          panel.appendChild(a);
        }
        if (plan.command) panel.appendChild(buildCommandRow(plan.command));
        if (plan.pasteHint) {
          const form = document.createElement("div");
          form.className = "plugin-auth-paste";
          const input = document.createElement("input");
          input.type = "text";
          input.className = "list-search-input";
          input.placeholder = plan.pasteHint;
          // ★비밀번호 관리자·자동완성이 토큰을 물지 않게.
          input.autocomplete = "off";
          input.spellcheck = false;
          const done = document.createElement("button");
          done.type = "button";
          done.className = "settings-toggle on";
          done.textContent = i18n("plugins.auth.finish");
          const submit = async () => {
            const pasted = input.value;
            if (pasted.trim() === "") return;
            const seenAtSend = authSeen.get(id); // 보낸 뒤 더 새 관측(감시·목록)이 생겼는지 가르려고
            // 보낸 뒤 그 provider 를 이미 잊었나 — 기준(`authSeen`)은 A→B→A 로 제자리에 돌아올 수 있어 증거가 아니다, 잊은 횟수로 가른다(같은 밀리초도)
            const genAtSend = usageGen.get(id) ?? 0;
            done.disabled = true;
            input.disabled = true;
            try {
              const r = await fetch("/api/auth-login-finish", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ provider: id, pasted }),
              });
              const d = await r.json();
              // ★붙여넣은 값은 화면에서도 즉시 지운다 — 그건 토큰이다.
              input.value = "";
              showToast(d.message || (d.ok ? i18n("plugins.auth.done") : i18n("plugins.auth.failed")),
                d.ok ? "good" : "bad");
              if (d.ok) {
                // ★마무리 응답이 그 provider 의 **지금 상태**를 말한다 — 목록과 같은 «인증됐나 + 자격 표지»(`routes-auth.ts`). 그것을
                //  기준으로 반영하고(바뀌었으면 그 provider 한도만 잊는다 — 감시가 같은 자격을 먼저 봤으면 이미 같은 기준이라 또 잊지 않는다),
                //  그보다 **먼저 시작한** 목록 응답은 버린다(늦게 와도 옛 상태로 되돌리지 않게). 목록을 못 읽어도 이 반영은 남는다.
                //  ★단 보낸 뒤 그 provider 를 **더 새로** 관측했으면(감시·목록이 그사이 다른 자격을 봤다) 이 응답이 더 오래된 것일 수 있다 —
                //  덮지 않고 목록(지금 상태)에 맡긴다.
                const applied = authSeen.get(id) === seenAtSend;
                if (applied) {
                  authReqApplied = ++authReqSeq;
                  const info = authState.providers.find((x) => x && x.provider === id);
                  const now = {
                    provider: id,
                    authenticated: typeof d.authenticated === "boolean" ? d.authenticated : info ? info.authenticated : null,
                    credential: d.credential,
                  };
                  if (info) Object.assign(info, { authenticated: now.authenticated, credential: now.credential });
                  // «인증 직후» 는 감시와 같은 규칙 — 응답을 적용하는 지금 이 provider 의 로그인 칸이 화면에 있을 때만(칸이 사라졌으면 보통 조회).
                  const live = watchingLogin(id);
                  noteAuthSeen(now, live);
                  // 표지가 그대로인 재인증(표지를 안 주는 provider · 같은 토큰을 다시 붙여넣음)도 인증이 끝난 것이다 — 보낸 뒤 아직 안 잊었으면
                  //  잊는다(감시·위 반영이 그사이 잊었으면 또 잊지 않는다 — 한 번의 로그인에 한 번).
                  if ((usageGen.get(id) ?? 0) === genAtSend) {
                    if (live) usageAfterAuth.add(id);
                    forgetUsage(id);
                  }
                  // 확정된 그 provider 는 목록을 기다리지 않고 바로 다시 그린다(새 조회가 여기서 시작된다) — 목록이 늦어도 옛 숫자가 남지 않게.
                  repaintAuthBox(id);
                }
                const listed = await fetchAuthProviders(); // 다른 provider 도 지금 상태로(못 읽으면 마지막 목록 유지) · 칸이 살아 있으면 그 변화는 «인증 직후»
                // ★응답을 확정으로 못 썼는데(보낸 뒤 감시가 다른 자격을 먼저 봤다 — 저장 순서는 관측 순서로 모른다) 목록도 못 읽었으면 칸과
                //  감시를 남긴다 — 다음 확인이 지금 자격을 그린다. 그 밖엔 닫는다.
                if (applied || listed !== null) {
                  // 새로 묻는 것은 GET 이다(이전 자격의 캐시는 플러그인이 안 쓴다). 다시 그리면 로그인 칸이 사라져 감시도 멈춘다.
                  renderPluginsView();
                  return;
                }
              }
            } catch (e) {
              showToast(i18n("plugins.auth.failed") + ": " + e.message, "bad");
            }
            done.disabled = false;
            input.disabled = false;
          };
          done.addEventListener("click", () => void submit());
          input.addEventListener("keydown", (e) => { if (e.key === "Enter") void submit(); });
          form.appendChild(input);
          form.appendChild(done);
          panel.appendChild(form);
        }
        if (plan.needsRestart) line(i18n("plugins.auth.restart"), "plugin-auth-note");
        // 화면 밖에서 끝나는 인증(자동 콜백·발급기 창·터미널)도 새로고침 없이 상태·한도가 바뀌게 — 칸이 열려 있는 동안만.
        watchAuthChange(id, panel);
        authState.busy = "";
        btn.disabled = false;
      };

      /**
       * 인증 카드의 **한도 블록**(🔄 버튼 + `.plugin-auth-usage`) — 화면 전체가 아니라 이 블록만 다시 그릴 수 있게 꺼냈다
       * (2026-10-09 적대 검토). 종전엔 한도 조회가 끝날 때·🔄 를 누를 때 `renderPluginsView()` 로 **화면 전체**를 다시 그려
       * 설치 입력칸·열어 둔 로그인 붙여넣기 칸이 지워졌다 — 같은 날 🔄 다시 켜기 타이머에서 고친 것과 같은 부류다.
       * @param {boolean} [split] 쓴 비율도 함께 적는다(위젯). 상세는 남은 비율만 — 종전 그대로.
       * @returns {{refresh: HTMLElement|null, usage: HTMLElement|null, canAsk: boolean}}
       */
      const buildAuthUsage = (id, info, split) => {
        let refresh = null;
        let usageEl = null;
        // ── ★한도가 **얼마나 남았나** (2026-09-07 정태님) ────────────────────
        //  사용자가 묻는 축은 둘뿐이다: «주간이 얼마나 남았나 · 시간이 얼마나 남았나».
        //  («어디서 토큰을 많이 쓰나» 는 다른 문제라 여기 안 넣는다 — 섞으면 흥미로운
        //   숫자로 붐비고 정작 필요한 답이 안 보인다.)
        //  ★문장은 **여기서** 만든다 — 카탈로그(i18n)가 사는 자리가 여기다. 서버나
        //   플러그인이 만들면 영어 화면에 한국어가 샌다. 서버는 숫자만 준다.
        //  ★**모르면 아무것도 안 그린다.** 실제로 자주 그렇다 — claude 의 조회
        //   엔드포인트는 폴링 방지로 조여 있어 `429 retry-after ~1시간` 을 낸다(실측).
        //   그때 빈 자리는 «모름» 이라는 뜻이고, **왜 비었는지는 로그가 말한다**
        //   (`[usage] claude-subscription: 429 조회 제한 — …`). 0% 로 뭉개면 그
        //   숫자로 판단하게 되고, «한도 도달» 로 적으면 거짓말이 된다.
        // ★목록 응답엔 이제 사용량이 없다 — 이 카드가 열릴 때 provider 하나만 묻는다.
        // ★**인증된 provider 에게만 묻는다** (2026-09-09, 적대 검토 P4). 종전엔
        //  `hasUsage` 만 보고 물어서 둘 다 나빴다: codex 는 로그인 전이라 **영원히 안 올**
        //  값을 «1분 뒤 다시 시도» 로 약속했고, claude 는 이 설치가 쓰지도 않는 OS 로그인
        //  계정의 키체인을 CLI 가 읽어 **토큰이 없는데 «63% 남음»** 을 띄웠다. 둘 다
        //  «모름» 이 정답인 자리에 그럴듯한 숫자·약속을 놓은 것이다.
        //  물어봐야 로그인을 아는 provider 는 연결돼 있으면 묻는다(그 답으로 «인증됨» 도 정해진다).
        const canAsk = canAskUsage(info);
        if (canAsk && !usageState.has(id)) void loadUsage(id, false);
        const cur = usageState.get(id);
        const loading = cur === "loading";
        const usage = loading ? null : cur || null;
        const rows = usageRows(usage);
        const pendingLine = loading ? i18n("plugins.auth.usage.loading") : usagePendingLine(usage);
        // ★**새로고침** (2026-09-09 정태님) — 캐시의 일은 «화면 한 번 여는 동안의 중복
        //  호출을 접는 것» 이므로, 다시 누른 것은 정의상 그 중복이 아니다. 누른 사람이
        //  그 숫자를 보려고 기다리는 것이니 여기선 기다려도 된다(목록과 성질이 다르다).
        if (canAsk) {
          const rf = document.createElement("button");
          rf.className = "usage-refresh";
          rf.type = "button";
          // ★**아이콘으로 둔다** (2026-09-09 정태님). 이 줄에 이미 provider 이름·상태가
          //  붙어 있어 낱말을 하나 더 얹으면 머리가 붐빈다. 다만 «모양만 줄이고 의미는
          //  안 줄인다» — 뜻은 `aria-label`·`title` 이 그대로 진다(헤더 낱말 접기와 같은 규칙).
          rf.textContent = "🔄";
          rf.dataset.provider = id;
          rf.setAttribute("aria-label", i18n("plugins.auth.usage.refresh"));
          rf.title = i18n("plugins.auth.usage.refresh");
          rf.disabled = loading;
          // ★눌러도 새로 안 묻는 동안은 막는다 (2026-10-09 정태님) — 그 시각은 제공자가 안다(`refreshAfter`). 시각이 되면 저절로 풀린다.
          const ra = !loading && usage && typeof usage.refreshAfter === "number" ? usage.refreshAfter : 0;
          const waitMs = ra - Date.now();
          if (waitMs > 0) {
            rf.disabled = true;
            // 1분 안이면 «곧» — 분 단위 표시는 올림이라 5초 대기가 «1분 뒤» 로 읽힌다.
            const when = waitMs < 60_000 ? i18n("plugins.auth.usage.until.soon") : usageUntilLabel(ra, Date.now()) || i18n("plugins.auth.usage.until.soon");
            rf.title = i18n("plugins.auth.usage.refreshAfter", { when });
            rf.setAttribute("aria-label", rf.title);
            if (!refreshUnlockTimers.has(id)) {
              refreshUnlockTimers.set(
                id,
                setTimeout(() => {
                  refreshUnlockTimers.delete(id);
                  // ★그 버튼만 다시 켠다 — 화면 전체를 다시 그리면 열린 로그인 칸·입력 중이던 값이 지워진다(2026-10-09 적대 검토).
                  //  그 사이 화면이 다시 그려졌을 수 있어 잡아 둔 요소가 아니라 지금 화면의 버튼을 찾는다.
                  // 상세와 위젯이 함께 떠 있으면 버튼이 둘이다 — 모두 푼다.
                  if (usageState.get(id) === "loading") return;
                  for (const btn of document.querySelectorAll(`.usage-refresh[data-provider="${CSS.escape(id)}"]`)) {
                    btn.disabled = false;
                    btn.title = i18n("plugins.auth.usage.refresh");
                    btn.setAttribute("aria-label", btn.title);
                  }
                }, Math.min(waitMs + 100, 24 * 3600_000)),
              );
            }
          }
          // ★**누른 즉시 그린다** (2026-09-09, 코드 리뷰). `loadUsage` 는 렌더 재진입(P2)
          //  때문에 앞쪽 `renderPluginsView()` 를 없앴는데, 그 제약은 «렌더 안에서 불릴
          //  때» 의 것이다. 클릭 핸들러는 **렌더 밖**이라 그리는 사람이 아무도 없어,
          //  조회가 끝날 때까지(claude CLI 2.3초·시한 25초) 화면이 그대로였다 —
          //  버튼도 계속 눌리는 것처럼 보인다. 여기서만 먼저 그린다.
          rf.addEventListener("click", () => {
            if (usageState.get(id) === "loading") return;
            usageState.set(id, "loading");
            repaintAuthUsage(id);
            void loadUsage(id, true);
          });
          refresh = rf;
        }
        if (rows.length > 0 || pendingLine !== "") {
          const u = document.createElement("div");
          u.className = "plugin-auth-usage";
          // 한 문장 요약은 **툴팁**으로 남긴다 — 줄로 쪼개도 «복사해서 붙일 한 줄» 은
          // 여전히 쓸모가 있고, 그게 `formatUsageLine` 과 이 화면이 갈리지 않는 이유다.
          u.title = formatUsageLine(usage);
          for (const r of rows) {
            const row = document.createElement("div");
            row.className = "usage-win";
            const nm2 = document.createElement("span");
            nm2.className = "usage-win-name";
            nm2.textContent = r.name;
            row.appendChild(nm2);
            // 막대는 **아는 값이 있을 때만** — 모르는데 빈 막대를 그리면 0% 로 읽힌다.
            const bar = document.createElement("span");
            bar.className = "usage-win-bar" + (r.percent === null ? " unknown" : "");
            if (r.percent !== null) {
              const fill = document.createElement("i");
              // 남은 양이 적을수록 눈에 띄게 — 판단이 «더 돌려도 되나» 라서 그 축으로 칠한다.
              fill.className = r.percent <= 10 ? "bad" : r.percent <= 25 ? "warn" : "";
              fill.style.width = Math.max(0, Math.min(100, r.percent)) + "%";
              bar.appendChild(fill);
            }
            row.appendChild(bar);
            const val = document.createElement("span");
            val.className = "usage-win-val";
            val.textContent = split ? r.split : r.left;
            row.appendChild(val);
            if (r.reset !== "") {
              const rs = document.createElement("span");
              rs.className = "usage-win-reset";
              rs.textContent = r.reset;
              row.appendChild(rs);
            }
            u.appendChild(row);
          }
          const ageLine = usageAgeLine(usage);
          if (ageLine !== "") {
            const ag = document.createElement("div");
            ag.className = "usage-win-pending usage-win-age";
            ag.textContent = ageLine;
            u.appendChild(ag);
          }
          if (pendingLine !== "") {
            const pw = document.createElement("div");
            pw.className = "usage-win-pending";
            pw.textContent = pendingLine;
            u.appendChild(pw);
          }
          if (usageLimitHit(usage)) {
            const hit = document.createElement("div");
            hit.className = "usage-win-hit";
            hit.textContent = i18n("plugins.auth.usage.limitReached").replace(/^\s*—\s*/, "");
            u.appendChild(hit);
          }
          usageEl = u;
        }
        return { refresh, usage: usageEl, canAsk };
      };

      /**
       * **한도 위젯** — 위젯 호스트의 `ctx.providerUsage` 가 부른다 (2027-01-02, docs/decisions/2027-01-02-v097-quota-widgets.md).
       * ★상세 카드와 **같은 상태·같은 조회·같은 그림**(`usageState`·`loadUsage`·`buildAuthUsage`)이다. 둘을 함께 열어도 조회는 하나고
       *  어느 쪽 🔄 를 눌러도 둘 다 바뀐다. 한도를 주기로 묻지 않는다.
       * ★계정이 바뀌었나는 패널을 열 때·이 창으로 돌아올 때 목록(네트워크 없는 판정)으로 확인한다 — 바뀌었으면 `noteAuthSeen` 이 잊는다.
       */
      const usageWidgets = new Map(); // 위젯 상자 → provider
      const paintUsageWidget = (body, id) => {
        const info = authState.providers.find((x) => x && x.provider === id) || null;
        const next = buildAuthUsage(id, info, true);
        const parts = [];
        if (next.usage) parts.push(next.usage);
        else {
          const line = document.createElement("div");
          line.className = "plugin-auth-usage";
          // «못 읽었다» 와 «그런 구독이 없다» 를 가른다.
          if (info && !next.canAsk) {
            paintAuthState(line, info); // 미인증·연결 안 됨 — 상세의 상태 칸과 같은 문장
            line.className = "plugin-auth-usage";
          } else if (info || authReadFailed) line.textContent = i18n("plugins.auth.usage.unknown");
          else line.textContent = i18n(authReqApplied > 0 ? "plugins.auth.usage.absent" : "plugins.auth.usage.loading");
          parts.push(line);
        }
        const head = body.querySelector(".usage-card-head");
        const old = head.querySelector(".usage-refresh");
        const focused = old !== null && document.activeElement === old;
        if (old) old.remove();
        for (const u of body.querySelectorAll(".plugin-auth-usage")) u.remove();
        for (const n of parts) body.appendChild(n);
        if (next.refresh) {
          head.appendChild(next.refresh);
          if (focused) next.refresh.focus();
        }
      };
      /** `id` 를 안 주면 모두. */
      const repaintUsageWidgets = (id) => {
        for (const [body, p] of usageWidgets) if (id === undefined || p === id) paintUsageWidget(body, p);
      };
      let usageAuthCheck = null;
      /** 자격을 다시 확인한다 — 위젯 여럿이 함께 붙어도 요청은 하나다. */
      const checkUsageAuth = () => {
        usageAuthCheck ??= fetchAuthProviders().then((changed) => {
          usageAuthCheck = null;
          for (const p of changed ?? []) repaintAuthBox(p); // 함께 열린 상세도 이전 계정 숫자를 거둔다
        });
      };
      const onUsageReturn = () => { if (!document.hidden) checkUsageAuth(); };
      const mountProviderUsage = (root, provider, title) => {
        const body = document.createElement("div");
        body.className = "usage-card";
        const head = document.createElement("div");
        head.className = "usage-card-head";
        const name = document.createElement("span");
        name.className = "usage-card-title";
        name.textContent = title;
        head.appendChild(name);
        body.appendChild(head);
        root.appendChild(body);
        if (usageWidgets.size === 0) {
          window.addEventListener("focus", onUsageReturn);
          document.addEventListener("visibilitychange", onUsageReturn);
        }
        usageWidgets.set(body, provider);
        // 묻지 않고 글자만 — «34분 뒤 리셋»·«N분 전 측정» 이 열어 둔 동안 낡지 않게.
        const tick = setInterval(() => paintUsageWidget(body, provider), 60_000);
        checkUsageAuth();
        paintUsageWidget(body, provider);
        return () => {
          clearInterval(tick);
          usageWidgets.delete(body);
          if (usageWidgets.size > 0) return;
          window.removeEventListener("focus", onUsageReturn);
          document.removeEventListener("visibilitychange", onUsageReturn);
        };
      };
      /** 터미널에서 실행할 한 줄 + 복사 버튼. */
      const buildCommandRow = (command) => {
        const row = document.createElement("div");
        row.className = "plugin-auth-cmd";
        const code = document.createElement("code");
        code.textContent = command;
        const copy = document.createElement("button");
        copy.type = "button";
        copy.className = "settings-toggle";
        copy.textContent = i18n("common.copy");
        copy.addEventListener("click", () => {
          void navigator.clipboard.writeText(command).then(
            () => showToast(i18n("common.copied"), "good"),
            () => showToast(i18n("common.copyFailed"), "bad"),
          );
        });
        row.appendChild(code);
        row.appendChild(copy);
        return row;
      };

      /**
       * **여러 단계 연결**(`AuthSetup`, 2026-12-23) — 일은 서버가 이어서 하고 여기는 상태를 그리기만 한다. 화면을 떠났다 돌아와도 도는 중이면 이어 보인다.
       * ★칸은 한 번만 짓고 글·보임만 바꾼다 — 1초마다 새로 지으면 붙여넣던 코드와 키보드 초점이 사라진다.
       */
      const SETUP_POLL_MS = 1_000;
      const buildAuthSetup = (id) => {
        const box = document.createElement("div");
        box.className = "plugin-setup";
        const el = (tag, cls, parent = box) => {
          const e = document.createElement(tag);
          if (cls) e.className = cls;
          parent.appendChild(e);
          return e;
        };
        const notes = el("div", "plugin-setup-notes");
        const message = el("div", "plugin-setup-message");
        message.setAttribute("role", "status");
        const bar = el("progress", "plugin-setup-bar");
        bar.max = 100;
        const link = el("a", "settings-toggle on plugin-setup-open");
        link.target = "_blank";
        link.rel = "noreferrer noopener";
        link.textContent = i18n("plugins.setup.openSignIn");
        const form = el("form", "plugin-auth-paste");
        const field = el("label", "plugin-setup-code", form);
        const hint = el("span", "", field);
        const input = el("input", "list-search-input", field);
        input.type = "text";
        input.autocomplete = "off";
        input.spellcheck = false;
        const send = el("button", "settings-toggle on", form);
        send.type = "submit";
        send.textContent = i18n("plugins.auth.finish");
        const command = el("div", "plugin-setup-command");
        const row = el("div", "plugin-setup-actions");
        const button = (cls, body) => {
          const b = el("button", "settings-toggle" + cls, row);
          b.type = "button";
          b.addEventListener("click", () => void post(body()));
          return b;
        };
        // 이 화면에서 시작을 눌렀나 — 로그인 페이지는 **누른 화면에서 한 번만** 저절로 연다(새로고침·다른 화면에서 이어 볼 때는 버튼만).
        let openOnce = false;
        const start = button(" on", () => { openOnce = true; return { action: "start" }; });
        const cancel = button("", () => ({ action: "cancel" }));
        cancel.textContent = i18n("plugins.setup.cancel");
        const off = button("", () => ({ action: "disconnect" }));

        let last = null;
        let timer = 0;
        const label = (b, text) => { b.hidden = !text; if (text && b.textContent !== text) b.textContent = text; };
        const paint = (s) => {
          const noteSig = JSON.stringify(s.notes);
          if (notes.dataset.sig !== noteSig) {
            notes.dataset.sig = noteSig;
            notes.textContent = "";
            for (const n of s.notes) {
              const line = el("div", "plugin-auth-line", notes);
              line.textContent = n.text;
              // 주소는 플러그인이 준다 — https 만 연다(`javascript:` 는 이 오리진에서의 실행이다).
              if (typeof n.url === "string" && n.url.startsWith("https://")) {
                line.textContent += " ";
                const a = el("a", "plugin-auth-url", line);
                a.href = n.url;
                a.target = "_blank";
                a.rel = "noreferrer noopener";
                a.textContent = i18n("plugins.setup.more");
                a.setAttribute("aria-label", i18n("plugins.setup.moreOf", { text: n.text }));
              }
            }
          }
          notes.hidden = s.notes.length === 0;
          message.className = "plugin-setup-message" + (s.tone ? " " + s.tone : "");
          if (message.textContent !== (s.message || "")) message.textContent = s.message || "";
          bar.hidden = typeof s.percent !== "number";
          if (!bar.hidden) { bar.value = s.percent; bar.setAttribute("aria-label", s.message || ""); }
          link.hidden = !(typeof s.openUrl === "string" && s.openUrl.startsWith("https://"));
          if (!link.hidden) link.href = s.openUrl; else link.removeAttribute("href");
          form.hidden = !s.pasteHint;
          if (s.pasteHint) { if (hint.textContent !== s.pasteHint) hint.textContent = s.pasteHint; }
          else input.value = "";
          command.hidden = !s.command;
          if (command.dataset.sig !== (s.command || "")) {
            command.dataset.sig = s.command || "";
            command.textContent = "";
            if (s.command) command.appendChild(buildCommandRow(s.command));
          }
          const focused = document.activeElement;
          label(start, s.action);
          cancel.hidden = !s.busy;
          label(off, s.disconnectAction);
          // 누른 버튼이 사라졌으면 초점을 다음 할 일로 — 문서 맨 앞으로 떨어지지 않게.
          if (focused && box.contains(focused) && (focused.hidden || (form.hidden && form.contains(focused)))) [start, cancel, off].find((b) => !b.hidden)?.focus();
          if (openOnce && !link.hidden && !form.hidden) {
            openOnce = false;
            // 링크를 대신 누른다 — `window.open` 은 이 화면의 주소를 저쪽에 알린다. 브라우저가 막으면 아무 일도 없고 버튼이 남는다.
            link.click();
            if (box.contains(document.activeElement)) input.focus(); // 돌아오면 바로 붙여넣게.
          } else if (!s.busy) openOnce = false;
        };
        const apply = async (d) => {
          if (!d || d.ok !== true || !d.state) throw new Error((d && d.error) || i18n("plugins.setup.failed"));
          const before = last;
          last = d.state;
          paint(last);
          clearTimeout(timer);
          if (last.busy && box.isConnected) timer = setTimeout(() => void load(), SETUP_POLL_MS);
          if (d.done) showToast(d.done.message, d.done.ok ? "good" : "bad");
          if (before && (before.connected !== last.connected || (before.busy && !last.busy))) {
            void fetchModelProfiles(); // 모델 목록에 생기거나 사라졌다.
            const changed = (await fetchAuthProviders()) ?? [];
            for (const p of new Set([...changed, id])) repaintAuthBox(p);
          }
        };
        const load = async () => {
          try {
            const r = await fetch("/api/auth-setup?provider=" + encodeURIComponent(id), { cache: "no-store" });
            await apply(await r.json());
          } catch {
            // 못 읽었다 — 도는 중이었으면 화면에 있는 동안 다시 읽는다. 처음부터 못 읽었으면 빈 칸 대신 그렇게 말한다.
            if (last === null) message.textContent = i18n("plugins.setup.failed");
            else if (last.busy && box.isConnected) timer = setTimeout(() => void load(), SETUP_POLL_MS * 3);
          }
        };
        const post = async (body) => {
          const buttons = [start, cancel, off, send];
          for (const b of buttons) b.setAttribute("aria-disabled", "true");
          try {
            const r = await fetch("/api/auth-setup", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ provider: id, ...body }),
            });
            await apply(await r.json());
          } catch (e) {
            showToast(e.message, "bad");
          }
          for (const b of buttons) b.removeAttribute("aria-disabled");
        };
        form.addEventListener("submit", (e) => {
          e.preventDefault();
          const pasted = input.value;
          input.value = ""; // 코드는 화면에도 남기지 않는다.
          if (pasted.trim() !== "") void post({ action: "paste", pasted });
        });
        for (const e of [notes, bar, link, form, command, start, cancel, off]) e.hidden = true;
        box.refresh = load;
        void load();
        return box;
      };

      /** 인증 상태 칸의 글·모양 — 카드를 지을 때와 제자리에서 다시 그릴 때(`repaintAuthBox`)가 같이 쓴다. */
      const paintAuthState = (st, info) => {
        const authed = info && info.authenticated === true && !(info.setup && !info.setup.connected);
        st.className = "plugin-auth-state" + (authed ? " on" : "");
        // ★«모른다» 를 «미인증» 으로 적지 않는다 — 서버가 판정을 안 주면(구현 없음·읽기
        //  실패) 그렇게 말한다. 지어낸 상태 하나가 이 화면의 신뢰를 통째로 깎는다.
        st.textContent = !info
          ? i18n("plugins.auth.unknown")
          : info.setup && !info.setup.connected
            ? i18n("plugins.setup.notConnected")
          : info.authenticated === null
            ? i18n("plugins.auth.unknown")
            : i18n(authed ? "plugins.auth.on" : "plugins.auth.off");
      };
      /** 지금 화면에 있는 그 provider 의 인증 상태·연결 단계·한도만 다시 그린다 — 열어 둔 로그인 칸·입력칸은 그대로(감시 `watchAuthChange`). */
      const repaintAuthBox = (id) => {
        const info = authState.providers.find((x) => x && x.provider === id) || null;
        for (const st of document.querySelectorAll(`.plugin-auth[data-provider="${CSS.escape(id)}"] .plugin-auth-state`)) paintAuthState(st, info);
        for (const s of document.querySelectorAll(`.plugin-auth[data-provider="${CSS.escape(id)}"] .plugin-setup`)) void s.refresh();
        repaintAuthUsage(id);
      };
      /** 지금 화면에 있는 그 provider 의 한도 블록만 갈아 끼운다(없으면 할 일 없음 — 다음 렌더가 상태를 읽는다). */
      const repaintAuthUsage = (id) => {
        for (const box of document.querySelectorAll(`.plugin-auth[data-provider="${CSS.escape(id)}"]`)) {
          const head = box.querySelector(".plugin-auth-head");
          if (!head) continue;
          const info = authState.providers.find((x) => x && x.provider === id) || null;
          const next = buildAuthUsage(id, info);
          const oldRf = head.querySelector(".usage-refresh");
          if (oldRf) oldRf.remove();
          if (next.refresh) head.appendChild(next.refresh);
          const oldU = box.querySelector(".plugin-auth-usage");
          if (oldU) oldU.remove();
          if (next.usage) head.after(next.usage);
        }
        repaintUsageWidgets(id);
      };

      const buildPluginCard = (p) => {
        const card = document.createElement("div");
        card.className = "settings-row plugin-row";
        card.dataset.plugin = p.name;

        const meta = document.createElement("div");
        meta.className = "settings-meta";
        const name = document.createElement("div");
        name.className = "settings-name";
        // ★버전은 **사실 목록**에만 둔다 (2026-09-02). 제목에도 적으면 같은 값이 한 화면에
        //  두 번 나오고, 목록 행과도 모양이 갈린다(거긴 이름만이다).
        name.textContent = p.name;
        const src = document.createElement("span");
        src.className = "plugin-src " + (p.source === "home" ? "home" : "bundled");
        src.textContent = i18n(p.source === "home" ? "plugins.src.home" : "plugins.src.bundled");
        name.appendChild(src);
        // ★상세엔 **아는 것을 다 적는다** (2026-09-02 정태님: *"이름 버전 설명 만든 사람
        //  웹사이트 … 이런것들도 잘 보여지게"*). 목록은 고르는 자리라 셋만 두고, 파고드는
        //  자리에서 나머지를 준다.
        // ★**아는 것만** 적는다 — 없는 줄은 아예 안 만든다. 「만든 사람: —」 은 정보가
        //  아니라 소음이고, 이 화면엔 이미 그런 부류를 세 번 지웠다(빈 제목·빈 표·빈 칸).
        const facts = document.createElement("div");
        facts.className = "plugin-facts";
        const addFact = (labelKey, value, href) => {
          if (value === undefined || value === null || String(value).trim() === "") return;
          const row = document.createElement("div");
          row.className = "plugin-fact";
          const k = document.createElement("span");
          k.className = "plugin-fact-key";
          k.textContent = i18n(labelKey);
          const v = document.createElement(href ? "a" : "span");
          v.className = "plugin-fact-val";
          v.textContent = String(value);
          if (href) {
            v.href = href;
            v.target = "_blank";
            v.rel = "noreferrer noopener";
          }
          row.appendChild(k);
          row.appendChild(v);
          facts.appendChild(row);
        };
        const m = p.meta ?? {};
        addFact("plugins.fact.kind", kindLabel(primaryKindOf(p)));
        addFact("plugins.fact.version", p.version);
        addFact("plugins.fact.author", m.author);
        // 링크는 **http(s) 만** — 매니페스트는 서드파티가 쓰고, `javascript:` 는 클릭 한 번이
        // 곧 이 오리진에서의 실행이다(같은 오리진에 `/api/messages` 가 있다).
        if (typeof m.homepage === "string" && /^https?:\/\//.test(m.homepage)) {
          addFact("plugins.fact.homepage", m.homepage, m.homepage);
        }
        addFact("plugins.fact.license", m.license);
        // ★설명 — 서버가 문자열이나 **언어별 객체**를 준다. 고르는 건 화면 몫이다.
        //  현재 언어 → en → 첫 번째 순으로 떨어진다(빈손보다 낫다).
        const about = pickPluginText(p.meta && p.meta.description);
        if (about !== "") {
          const a = document.createElement("div");
          a.className = "settings-desc plugin-about";
          a.textContent = about;
          meta.appendChild(name);
          meta.appendChild(a);
        } else {
          meta.appendChild(name);
        }
        const desc = document.createElement("div");
        desc.className = "settings-desc";
        // ★요구 권한을 **내 언어로** 보여준다 (2026-08-30 구조 검토). 종전엔 서버가 만든
        //  한국어 문장(`p.needs`)을 그대로 박아서 **영어 사용자가 한국어를 봤다** — 하필
        //  `docs/security.ko.md §2` 가 "설치 전에 여기서 읽으세요" 라고 가리키는 자리다.
        //  서버는 이제 데이터(`needsFacts`)도 보내고, 문장은 여기서 만든다.
        // ★`p.needs` 폴백을 남긴다 — 옛 데몬에 새 화면이 붙는 순간(업데이트 도중)이 있고,
        //  그때 빈 칸을 보여주느니 한국어라도 보여주는 게 낫다.
        desc.textContent =
          (needsText(p) || "") + (p.wired && p.wired.length ? " · " + p.wired.join(", ") : "");
        if (facts.childElementCount > 0) meta.appendChild(facts);
        card.appendChild(meta);

        if (p.enabled === false) card.classList.add("off");
        const actions = document.createElement("div");
        actions.className = "plugin-actions";
        const busy = pluginsState.busy.startsWith(p.name + ":");
        // 끄기/켜기 — **번들에도 된다**(제거는 안 되지만 끄는 건 된다). 꺼진 것도 목록에
        // 남아야 다시 켤 수 있다(안 그러면 일방통행 문이다).
        //
        // ★단 **끌 수 없는 것은 토글을 아예 안 만든다** (2026-08-30, 적대 검토 C조 P1).
        //  종전엔 누구든 누를 수 있었고 이 문엔 서버 거절도 없어서 **브리지가 실제로
        //  꺼졌다**(재시작 전까지 대시보드 API 사망). 서버는 이제 거절하지만, 못 하는 걸
        //  할 수 있는 것처럼 보여주지 않는 게 먼저다 — 눌러보고서야 아는 건 답이 아니다.
        if (p.core !== true) {
          const toggle = document.createElement("button");
          toggle.type = "button";
          toggle.className = "settings-toggle" + (p.enabled === false ? "" : " on");
          toggle.textContent = i18n(p.enabled === false ? "plugins.enable" : "plugins.disable");
          toggle.disabled = busy;
          toggle.addEventListener("click", () => {
            // ★**끄면 이 화면이 사라지는 것은 확인을 받는다** (2026-08-30, 적대 검토 B-2).
            //  종전엔 여기만 확인이 없어서, 모듈 화면에선 경고가 뜨는 그 플러그인을 이
            //  화면에선 한 번 눌러 껐다 — 실측: 63,216바이트 → `000`, 그리고 설정에 굳어
            //  재시작해도 안 돌아온다(되돌릴 문이 이 화면 하나였다).
            //  ★목록을 여기 두지 않는다 — 서버가 매니페스트 선언을 읽어 보내준다.
            if (needsDisableConfirm(p)) {
              if (!window.confirm(i18n("modules.disable.confirm"))) return; // 취소 → no-op
            }
            void pluginAction(p.enabled === false ? "enable" : "disable", p.name);
          });
          actions.appendChild(toggle);
        }
        // 제거 — 홈에 깐 것만. 번들은 서버가 거절하지만, 애초에 안 보여주는 게 정직하다.
        if (p.source === "home") {
          const rm = document.createElement("button");
          rm.type = "button";
          rm.className = "settings-toggle danger";
          rm.textContent = i18n("plugins.remove");
          rm.disabled = busy;
          rm.addEventListener("click", () => {
            if (!window.confirm(i18n("plugins.removeConfirm", { name: p.name }))) return;
            void pluginAction("remove", p.name);
          });
          actions.appendChild(rm);
        }
        card.appendChild(actions);

        // ── 구독 인증 — **여기서 인증한다** (2026-09-05 정태님 요청) ──────────────
        // ★손잡이가 없던 것을 단다: 발급 수단(`npm run codex-auth`·`claude-auth`)은 있었지만
        //  전부 터미널 안이라 폰·원격에서는 인증할 길이 아예 없었다.
        // ★«어떻게 인증하나» 는 **provider 가 선언**한다(서버 plan). 화면은 그 모양대로 그릴
        //  뿐이라, 웹 OAuth 든 터미널 한 줄이든 같은 코드가 처리한다 — 여기에 provider 이름을
        //  적으면 셋째 구독이 생길 때 조용히 빠진다.
        for (const id of authProvidersOf(p)) {
          const info = authState.providers.find((x) => x && x.provider === id) || null;
          const box = document.createElement("div");
          box.className = "plugin-auth";
          box.dataset.provider = id; // 한도 블록만 다시 그릴 때 이 상자를 찾는다(repaintAuthUsage).
          const head = document.createElement("div");
          head.className = "plugin-auth-head";
          const nm = document.createElement("span");
          nm.className = "plugin-auth-name";
          nm.textContent = id;
          const st = document.createElement("span");
          paintAuthState(st, info);
          head.appendChild(nm);
          head.appendChild(st);
          box.appendChild(head);

          const au = buildAuthUsage(id, info);
          if (au.refresh) head.appendChild(au.refresh);
          if (au.usage) box.appendChild(au.usage);

          if (info && info.setup) box.appendChild(buildAuthSetup(id));
          else if (info && info.login) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "settings-toggle plugin-auth-btn";
            btn.textContent = info.login.label;
            btn.disabled = authState.busy === id;
            const panel = document.createElement("div");
            panel.className = "plugin-auth-panel";
            panel.hidden = true;
            btn.addEventListener("click", () => {
              // ★**확인을 먼저 받는다.** 이건 자격증명을 만드는 행위이고, 그 결과로 데몬이
              //  돈이 나가는 호출을 하게 된다([[feedback_destructive_actions_soft_enforcement]]
              //  의 형제 — 파괴적이진 않지만 귀속되는 행위다).
              if (!window.confirm(i18n("plugins.auth.confirm", { provider: id }))) return;
              void startAuthLogin(id, panel, btn);
            });
            box.appendChild(btn);
            box.appendChild(panel);
          }
          card.appendChild(box);
        }

        // ── 설정 — **선언에서 행을 만든다** (2026-08-28, §D.2) ──────────────────
        // ★여기엔 플러그인 이름이 하나도 안 나온다. `buildLocaleRow`·`buildThemeRow` 처럼
        //  손으로 쓰면 플러그인이 늘 때마다 이 파일을 고쳐야 하고, 그게 곧 드리프트다
        //  ([[feedback_hand_maintained_lists]]).
        // ★번역도 플러그인 것을 쓴다 — `labelKey` 는 그 플러그인 카탈로그의 키다.
        // ── 홈 위젯 켜기/끄기 (2026-09-08) ────────────────────────────────────
        // ★**«있다/없다» 한 축뿐**이다. 순서·크기는 `configure_home` 도구가 소유한다 —
        //  여기에 배치 편집기를 짓기 시작하면 같은 판단이 두 곳이 된다.
        // ★꺼진 플러그인엔 안 그린다(설정 행과 같은 규칙) — 서버가 돌고 있는 것만
        //  토글을 받으므로, 그리면 눌러도 안 되는 스위치가 된다.
        const widgetSpecs = Array.isArray(p.widgets) ? p.widgets : [];
        if (widgetSpecs.length > 0 && p.enabled !== false) {
          const wbox = document.createElement("div");
          wbox.className = "plugin-settings";
          for (const w of widgetSpecs) {
            const row = document.createElement("div");
            row.className = "plugin-setting";
            const label = document.createElement("span");
            label.className = "plugin-setting-label";
            label.textContent =
              pluginText(p.name, w.labelKey) || w.type.slice(w.type.indexOf("/") + 1);
            row.appendChild(label);
            const tg = document.createElement("button");
            tg.type = "button";
            tg.className = "settings-toggle" + (w.onHome ? " on" : "");
            tg.setAttribute("role", "switch");
            tg.setAttribute("aria-checked", w.onHome ? "true" : "false");
            const where = i18n(w.slot === "composer" ? "plugins.widget.toggleComposer" : "plugins.widget.toggle");
            tg.setAttribute("aria-label", where);
            tg.title = where;
            tg.addEventListener("click", async () => {
              tg.disabled = true;
              try {
                const r = await fetch("/api/home-widgets", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ type: w.type, enabled: !w.onHome }),
                });
                const d = await r.json().catch(() => ({}));
                // ★`pluginAction` 과 같은 판정 — HTTP 성공 + 본문 `ok:true` 일 때만 «완료»(프록시 502 `{error}`·비 JSON 은 실패).
                if (!(r.ok && d.ok === true)) {
                  showToast(d.reason || d.error || i18n("plugins.failed"), "bad");
                  return;
                }
                // 입력창 위 자리는 늘 떠 있다 — 껐으면 바로 떼고, 켰으면 바로 읽는다.
                window.composerWidgetsChanged?.(w.onHome ? (x) => x.type === w.type : undefined);
                // ★서버가 진실이다 — 목록을 다시 읽어 그린다(낙관적 갱신 금지: 배치는
                //  도구로도 바뀌므로 화면이 혼자 앞서가면 두 상태가 갈린다).
                await fetchPlugins();
                renderPluginsView();
                showToast(i18n("plugins.done"), "good");
              } catch (e) {
                showToast(i18n("plugins.failed") + ": " + e.message, "bad");
              } finally {
                tg.disabled = false;
              }
            });
            row.appendChild(tg);
            wbox.appendChild(row);
          }
          card.appendChild(wbox);
        }

        const specs = Array.isArray(p.settings) ? p.settings : [];
        if (specs.length > 0 && p.enabled !== false) {
          const box = document.createElement("div");
          box.className = "plugin-settings";
          for (const spec of specs) {
            const row = document.createElement("div");
            row.className = "plugin-setting";
            const label = document.createElement("span");
            label.className = "plugin-setting-label";
            label.textContent = pluginText(p.name, spec.labelKey) || spec.key;
            row.appendChild(label);

            if (spec.type === "secret") {
              // ★★`env` 보다 **먼저** 본다 — 순서가 뒤집히면 아래 env 분기가 secret 값을
              //  그대로 화면에 찍는다(내가 실제로 그렇게 짰다가 잡았다).
              const st = document.createElement("span");
              st.className = "plugin-setting-secret" + (spec.hasSecret ? " on" : "");
              st.textContent = i18n(spec.hasSecret ? "plugins.secret.set" : "plugins.secret.unset");
              row.appendChild(st);
              // 넣기·바꾸기 — 값은 홈 `.env` 로 가고 다시 화면에 오지 않는다(채팅·모델을 거치지 않는다). 저장 뒤 칸은 비운다.
              const sec = document.createElement("input");
              sec.className = "plugin-setting-input";
              sec.type = "password";
              sec.autocomplete = "off";
              sec.placeholder = i18n(spec.hasSecret ? "plugins.secret.replace" : "plugins.secret.enter");
              sec.disabled = busy;
              sec.addEventListener("change", () => {
                const raw = sec.value.trim();
                sec.value = "";
                if (raw === "") return;
                void pluginAction("set-setting", p.name, { key: spec.key, value: raw });
              });
              row.appendChild(sec);
            } else if (spec.env || spec.readOnly) {
              // ★정본이 홈 `.env` 다 — **값만 보여주고 안 고친다**(2026-09-02). 이 플러그인은
              //  그 환경변수를 직접 읽으므로, 여기서 고치면 파일에 값이 남고 아무 일도
              //  안 일어난다. 서버도 같은 이유로 쓰기를 막는다(화면 가드만이면 API 직호출로
              //  뚫린다 — 오늘 이 레포에서 «누를 수 있다고 말하고 안 되는» 것을 세 번 봤다).
              const box2 = document.createElement("span");
              box2.className = "plugin-setting-env";
              const val = document.createElement("span");
              val.className = "plugin-setting-envvalue";
              val.textContent =
                spec.value === undefined || spec.value === ""
                  ? i18n("plugins.env.unset")
                  : String(spec.value);
              box2.appendChild(val);
              if (spec.env) {
                // 출처가 env 일 때만 이름을 적는다 — `readOnly` 뿐이면 가리킬 곳이 없다.
                const src = document.createElement("code");
                src.className = "plugin-setting-envname";
                src.textContent = spec.env;
                box2.appendChild(src);
              }
              row.appendChild(box2);
              if (spec.env && spec.editable === true && !spec.readOnly) {
                // 플러그인이 «화면에서 고쳐도 된다» 고 **명시**한 칸만(기본 읽기 전용 — 포트처럼 잘못 넣으면 대시보드가 죽는 값이 있다).
                //  고치면 홈 `.env` 의 그 변수에 쓴다(서버가 이름·한 줄·문자를 판정).
                const inp = document.createElement("input");
                inp.className = "plugin-setting-input";
                inp.type = "text";
                inp.value = spec.value === undefined ? "" : String(spec.value);
                inp.disabled = busy;
                inp.addEventListener("change", () =>
                  void pluginAction("set-setting", p.name, { key: spec.key, value: inp.value.trim() === "" ? null : inp.value.trim() }),
                );
                row.appendChild(inp);
                if (spec.suggest) row.appendChild(suggestButton(p.name, spec, inp));
              }
            } else if (spec.type === "color") {
              // ★지금 색을 견본으로 보여주고, 누르면 고른다(2026-12-01 정태님). 고르는 동안은 옆 미리보기만 바뀌고(화면 안의 그림 —
              //  서버·플러그인에 아무것도 보내지 않는다), 저장은 **«저장» 단추**로만, 되돌리기는 «취소» 로 한다.
              //  ★색 이벤트로 저장하지 않는다 — 브라우저마다 뜻이 다르다: 맥 WebKit 은 색 패널에서 색을 바꿀 때마다 `change` 를
              //  낸다(`ColorInputType::didChooseColor` → `dispatchFormControlChangeEvent`), Chromium 은 선택기를 닫을 때 낸다(독립 검토 R2).
              // 색 칸은 언제나 기본색이 있다(코어가 `default` 없는 선언을 받지 않는다) — 저장값이 없으면 기본색이 지금 색이다.
              const saved = String(spec.value !== undefined ? spec.value : spec.default).toLowerCase();
              const pkey = p.name + ":" + spec.key;
              const wrap = document.createElement("span");
              wrap.className = "plugin-setting-colorbox";
              const pv = pluginText(p.name, "settings." + spec.key + ".preview");
              let chip = null;
              if (pv) {
                // 플러그인이 미리보기 문구를 줬을 때만 — 흰 굵은 글자 단추(그 색 배경 · 바깥 옅은 그림자).
                chip = document.createElement("span");
                chip.className = "plugin-setting-colorpreview";
                chip.textContent = pv;
                chip.title = i18n("plugins.color.preview");
                wrap.appendChild(chip);
              }
              const inp = document.createElement("input");
              inp.className = "plugin-setting-color";
              inp.type = "color";
              // 저장 전에 고른 색은 화면을 다시 그려도 남는다(목록 갱신이 고르던 색을 지우지 않게).
              inp.value = pendingColors.get(pkey) || saved;
              inp.title = i18n("plugins.color.pick");
              inp.setAttribute("aria-label", label.textContent + " — " + i18n("plugins.color.pick"));
              inp.disabled = busy;
              wrap.appendChild(inp);
              const mk = (key) => {
                const b = document.createElement("button");
                b.type = "button";
                b.className = "settings-toggle";
                b.textContent = i18n(key);
                b.disabled = busy;
                wrap.appendChild(b);
                return b;
              };
              const save = mk("plugins.color.save");
              const cancel = mk("plugins.color.cancel");
              if (savingColors.has(pkey)) save.disabled = cancel.disabled = inp.disabled = true;
              // 기본값으로 — 칸을 지운다(서버가 기본을 준다). 저장된 색이 이미 기본이면 두지 않는다.
              const rs = saved !== String(spec.default).toLowerCase() ? mk("plugins.color.reset") : null;
              const sync = () => {
                const v = inp.value.toLowerCase();
                if (v === saved) pendingColors.delete(pkey);
                else pendingColors.set(pkey, v);
                if (chip) chip.style.backgroundColor = v;
                const dirty = pendingColors.has(pkey);
                save.style.display = dirty ? "" : "none";
                cancel.style.display = dirty ? "" : "none";
                if (rs) rs.style.display = dirty ? "none" : "";
              };
              inp.addEventListener("input", sync);
              inp.addEventListener("change", sync);
              save.addEventListener("click", async () => {
                const v = pendingColors.get(pkey);
                if (v === undefined || savingColors.has(pkey)) return;
                // ★고른 색은 저장이 **받아들여진 뒤에만** 지운다 — 거절·전송 실패면 그대로 남아 다시 «저장» 할 수 있다(독립 검토 R3).
                //  요청 중엔 이 칸의 저장·취소·견본을 막는다(`savingColors` — 다른 플러그인을 눌러도 풀리지 않는다).
                savingColors.add(pkey);
                let ok = false;
                try {
                  ok = await pluginAction("set-setting", p.name, { key: spec.key, value: v });
                } finally {
                  savingColors.delete(pkey);
                }
                if (ok && pendingColors.get(pkey) === v) pendingColors.delete(pkey);
                renderPluginsView();
              });
              cancel.addEventListener("click", () => {
                inp.value = saved;
                sync();
                inp.focus();
              });
              if (rs) rs.addEventListener("click", () => {
                pendingColors.delete(pkey);
                void pluginAction("set-setting", p.name, { key: spec.key, value: null });
              });
              sync();
              row.appendChild(wrap);
            } else if (spec.type === "enum") {
              const sel = document.createElement("select");
              sel.className = "plugin-setting-input";
              for (const v of spec.values || []) {
                const o = document.createElement("option");
                o.value = v;
                o.textContent = pluginText(p.name, "settings." + spec.key + "." + v) || v;
                sel.appendChild(o);
              }
              sel.value = String(spec.value !== undefined ? spec.value : (spec.default ?? ""));
              sel.disabled = busy;
              sel.addEventListener("change", () =>
                void pluginAction("set-setting", p.name, { key: spec.key, value: sel.value }),
              );
              row.appendChild(sel);
            } else if (spec.type === "boolean") {
              const btn = document.createElement("button");
              btn.type = "button";
              const on = spec.value === true || (spec.value === undefined && spec.default === true);
              btn.className = "settings-toggle" + (on ? " on" : "");
              btn.textContent = i18n(on ? "common.on" : "common.off");
              btn.disabled = busy;
              btn.addEventListener("click", () =>
                void pluginAction("set-setting", p.name, { key: spec.key, value: !on }),
              );
              row.appendChild(btn);
            } else {
              const inp = document.createElement("input");
              inp.className = "plugin-setting-input";
              inp.type = spec.type === "number" ? "number" : "text";
              inp.value = String(spec.value !== undefined ? spec.value : (spec.default ?? ""));
              inp.disabled = busy;
              // ★`change` 다(입력 중이 아니라 **끝났을 때**) — 키 하나마다 쓰면 파일을
              //  글자 수만큼 다시 쓴다.
              inp.addEventListener("change", () => {
                const raw = inp.value.trim();
                const value =
                  spec.type === "number" ? (raw === "" ? null : Number(raw)) : raw === "" ? null : raw;
                if (spec.type === "number" && value !== null && !Number.isFinite(value)) {
                  showToast(i18n("plugins.badNumber"), "bad");
                  return;
                }
                void pluginAction("set-setting", p.name, { key: spec.key, value });
              });
              row.appendChild(inp);
            }
            box.appendChild(row);
          }
          card.appendChild(box);
        }
        return card;
      };

      /**
       * «찾기» — 이 칸의 후보를 플러그인 데이터 라우트(`settings[].suggest`)에서 받아 보여준다. 고르면 그 값을 저장한다
       *  (이미 값이 있으면 쉼표로 덧붙인다). ★자동으로 넣지 않는다 — 사용자가 고른다(예: 텔레그램 «내 ID 찾기» 는 봇에게 말을 건
       *  사람 목록이고, 남이 먼저 말을 걸 수도 있다).
       */
      const suggestButton = (pluginName, spec, inp) => {
        const wrap = document.createElement("span");
        wrap.className = "plugin-suggest";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "plugin-suggest-btn";
        btn.textContent = pluginText(pluginName, "suggest." + spec.key) || i18n("plugins.suggest.find");
        const list = document.createElement("div");
        list.className = "plugin-suggest-list";
        btn.addEventListener("click", async () => {
          list.textContent = i18n("plugins.suggest.loading");
          try {
            const r = await fetch("/api/plugin-data/" + encodeURIComponent(pluginName) + "/" + encodeURIComponent(spec.suggest));
            // 데이터 라우트 응답은 `{ data, cached }` 로 감싸여 온다(위젯과 같은 문) — 안의 것을 본다. ★처음엔 겉을 읽어 늘 «없음» 이었다(띄워서 확인).
            const outer = await r.json().catch(() => ({}));
            if (!r.ok) {
              list.textContent = i18n("plugins.suggest.failed"); // 라우트 오류를 «없음» 으로 말하지 않는다
              return;
            }
            const d = outer && typeof outer === "object" && outer.data !== undefined ? outer.data : outer;
            list.textContent = "";
            const items = Array.isArray(d.items) ? d.items : [];
            if (items.length === 0) {
              list.textContent = (d.note && pluginText(pluginName, "suggest.note." + d.note)) || i18n("plugins.suggest.none");
              return;
            }
            for (const it of items) {
              const b = document.createElement("button");
              b.type = "button";
              b.className = "plugin-suggest-item";
              b.textContent = String(it.label || it.value);
              b.addEventListener("click", () => {
                const cur = inp.value.split(",").map((x) => x.trim()).filter(Boolean);
                const v = String(it.value);
                const next = cur.includes(v) ? cur : cur.concat([v]);
                void pluginAction("set-setting", pluginName, { key: spec.key, value: next.join(",") });
              });
              list.appendChild(b);
            }
          } catch (e) {
            list.textContent = i18n("plugins.suggest.failed");
          }
        });
        wrap.appendChild(btn);
        wrap.appendChild(list);
        return wrap;
      };

      const renderPluginsView = () => {
        const root = document.getElementById("detail-panel");
        if (!root || currentView !== "plugins") return; // 다른 뷰로 옮겼으면 그리지 않는다.
        root.innerHTML =
          '<div class="page-view"><div class="detail-head"><div class="detail-accent"></div>' +
          '<div class="detail-name"></div><div class="detail-sub"></div></div>' +
          '<div class="plugin-note"></div><div class="plugin-list"></div>' +
          '<div class="plugin-install"></div></div>';
        root.querySelector(".detail-name").textContent = i18n("nav.plugins");
        root.querySelector(".detail-sub").textContent = i18n("plugins.desc");
        // ★**되는 척하지 않는다** — 서버가 준 사실을 그대로 적는다(ESM 캐시 때문에 코드
        //  갱신은 재시작이 필요하고, 위젯·CSS 는 새로고침이면 된다).
        if (pluginsState.meta.codeReloadRequiresRestart === true) {
          root.querySelector(".plugin-note").textContent = i18n("plugins.reloadNote");
        }
        // 홈 `.env` 에 저장한 값은 재시작해야 먹는다 — 그 사실과 할 일을 버튼으로(재시작은 확인을 한 번 더 묻는다).
        if (pluginsState.restartPending === true) {
          const bar = document.createElement("div");
          bar.className = "plugin-restart-bar";
          const t = document.createElement("span");
          t.textContent = i18n("plugins.restartToApply");
          const b = document.createElement("button");
          b.type = "button";
          b.textContent = i18n("plugins.restartNow");
          b.addEventListener("click", async () => {
            // 막대는 재시작을 **실제로 보낸 뒤에만** 내린다 — 확인을 취소하거나 실패하면 그대로(종전엔 먼저 내려 할 일이 사라졌다).
            if ((await restartDaemon()) === true) {
              pluginsState.restartPending = false;
              renderPluginsView();
            }
          });
          bar.appendChild(t);
          bar.appendChild(b);
          root.querySelector(".page-view").insertBefore(bar, root.querySelector(".plugin-list"));
        }
        // ── 왼쪽 목록: 아이콘·이름·설명만 ──────────────────────────────────────
        const panel = document.getElementById("plugins-list");
        if (panel) {
          panel.innerHTML = "";
          if (pluginsState.items.length === 0) {
            const e = document.createElement("div");
            e.className = "empty";
            e.style.margin = "8px";
            e.textContent = i18n("plugins.empty");
            panel.appendChild(e);
          } else {
            // ★카테고리는 **매니페스트의 `kind`** 다 (2026-09-02 정태님: *"플러그인도 카테고리가
            //  좀 구분이 필요해보이는데"*). 새 축을 만들지 않는다 — 그 값은 이미 있고, 모듈
            //  뷰가 같은 값으로 이미 묶고 있다. 묶는 판단·아이콘·순서는 **공용 함수**를 쓴다
            //  (여기서 다시 지으면 두 화면이 같은 kind 를 다르게 그린다).
            // ★kind 가 여럿이면 **첫 번째**로 넣는다 — 그 순서는 플러그인이 스스로 적은
            //  강조이고, 양쪽 그룹에 중복으로 넣으면 «12개» 라는 개수가 거짓말이 된다.
            // ★필드 이름은 `capabilities` 다(`kind` 가 아니다 — 로더가 정규화해서 내보낸다).
            //  이름으로 짐작하지 않고 응답을 보고 맞췄다. 옛 이름도 받아둔다 — 업데이트
            //  도중 옛 데몬에 새 화면이 붙는 순간이 있고, 그때 전부 «미분류» 로 떨어진다.
            // ★접기·검색은 **공용 헬퍼**를 쓴다 (2026-09-02 정태님: *"인벤토리처럼 카테고리
            //  접을 수 있고 검색도 들어가도 괜찮겠네"*). 모듈 뷰·능력 뷰·프로젝트 뷰가 이미
            //  그걸 쓰므로 접힘 상태 저장·검색 동작이 네 화면에서 같다 — 여기서 다시 지으면
            //  네 번째 사본이 된다.
            for (const g of groupProvidersByKind(
              pluginsState.items.map((p) => ({ ...p, kind: primaryKindOf(p) })),
            )) {
              appendCollapsibleGroup(panel, "plugins", g.kind, g.label, g.items.length, (wrap) => {
                for (const p of g.items) wrap.appendChild(buildPluginListRow(p));
              });
            }
            applyListSearchFilter(panel, document.getElementById("plugins-search")?.value ?? "");
          }
          const count = document.getElementById("plugins-count");
          if (count) count.textContent = String(pluginsState.items.length);
        }

        // ── 오른쪽 상세: 고른 하나의 전부 ──────────────────────────────────────
        // ★고른 게 없거나 사라졌으면(제거·이름변경) 첫 번째로 떨어진다 — 빈 화면을 남기지
        //  않는다. 목록이 아예 비면 그때만 안내를 띄운다.
        const list = root.querySelector(".plugin-list");
        const picked =
          pluginsState.items.find((x) => x.name === selectedPluginName) ??
          pluginsState.items[0] ??
          null;
        if (picked) selectedPluginName = picked.name;
        if (picked === null) {
          const e = document.createElement("div");
          e.className = "empty";
          e.textContent = i18n("plugins.empty");
          list.appendChild(e);
        } else {
          list.appendChild(buildPluginCard(picked));
        }

        // 설치 — **이름만** 받는다. 폴더는 사용자가 이미 홈에 둔 것이고, 여기서 원격을
        // 받아오지 않는다(그건 격리 이후다).
        const inst = root.querySelector(".plugin-install");
        const row = document.createElement("div");
        row.className = "settings-row";
        const m2 = document.createElement("div");
        m2.className = "settings-meta";
        const n2 = document.createElement("div");
        n2.className = "settings-name";
        n2.textContent = i18n("plugins.install.head");
        const d2 = document.createElement("div");
        d2.className = "settings-desc";
        d2.textContent = i18n("plugins.install.desc");
        m2.appendChild(n2);
        m2.appendChild(d2);
        const input = document.createElement("input");
        input.type = "text";
        input.className = "plugin-install-input";
        input.placeholder = i18n("plugins.install.placeholder");
        const go = document.createElement("button");
        go.type = "button";
        go.className = "settings-toggle";
        go.textContent = i18n("plugins.install.btn");
        const submit = () => {
          const v = input.value.trim();
          if (v === "") return;
          void pluginAction("install", v);
        };
        go.addEventListener("click", submit);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") submit();
        });
        row.appendChild(m2);
        row.appendChild(input);
        row.appendChild(go);
        inst.appendChild(row);
      };

      const showPlugins = async () => {
        setActiveNav("plugins");
        setChatPanel("chat");
        setWorkbenchLayout("plugins");
        // 검색창은 정적(index.html)이라 재렌더에도 값이 남는다 — 배선은 한 번만
        // (프로젝트 뷰와 같은 모양: `dataset.wired` 로 중복 등록을 막는다).
        const searchInput = document.getElementById("plugins-search");
        if (searchInput && !searchInput.dataset.wired) {
          searchInput.dataset.wired = "1";
          searchInput.addEventListener("input", () => {
            applyListSearchFilter(document.getElementById("plugins-list"), searchInput.value);
          });
        }
        const root = document.getElementById("detail-panel");
        root.innerHTML = '<div class="page-view"><div class="empty"></div></div>';
        root.querySelector(".empty").textContent = i18n("common.loading");
        await fetchPlugins();
        renderPluginsView();
      };
