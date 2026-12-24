/**
 * 회귀: **플러그인 화면의 여러 단계 연결**(`AuthSetup`) (2026-12-23, `docs/decisions/2026-12-23-gemini-connect-from-dashboard.md` 2절).
 *
 * 실제 `view-plugins.js` 를 작은 DOM 에 싣고 서버 상태를 손으로 정한다. 화면은 provider 이름을 모른다 — 여기서도 지어낸 이름을 쓴다. 등급: 동작.
 */
import { Readable } from "node:stream";
import { registerAuthProvider, unregisterAuthProvider, type AuthProvider } from "../../core/llm-runtime/auth-registry.js";
import { bootDashboard, jsonResponse, makeClock, type MElement } from "./_mini-dom.js";
import { assert, i18nForContext, loadPluginModule, type Assertion, type RegressionCheck } from "./_framework.js";

type State = Record<string, unknown> & { connected: boolean; busy: boolean; notes: { text: string; url?: string }[] };
const IDLE: State = { connected: false, busy: false, notes: [{ text: "안내" }, { text: "약관", url: "https://terms.example/" }, { text: "나쁜 링크", url: "javascript:alert(1)" }], action: "연결하기" };

const boot = (host: string, first: State) => {
  const clock = makeClock();
  const server = { state: first, auth: null as boolean | null, posts: [] as Record<string, unknown>[], gets: 0, usage: 0, profiles: 0, usageMs: 0, afterUsage: true, after: (_b: Record<string, unknown>): void => {} };
  const dash = bootDashboard({
    clock,
    i18n: i18nForContext,
    ids: ["plugins-list", "plugins-count", "plugins-search"],
    extra: { location: { hostname: host, search: "", hash: "", pathname: "/" } },
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (url.startsWith("/api/plugins")) return jsonResponse({ items: [{ name: "p", enabled: true, needsFacts: [{ kind: "auth", value: "newsub" }] }] });
      if (url.startsWith("/api/auth-providers")) return jsonResponse({ providers: [{ provider: "newsub", authenticated: server.auth, hasUsage: true, login: null, setup: { connected: server.state.connected } }] });
      if (url.startsWith("/api/auth-usage")) { server.usage += 1; await new Promise<void>((r) => { clock.setTimeout(r, server.usageMs); }); server.auth = server.afterUsage; if (!server.afterUsage) { server.state = { ...server.state, action: "다시 로그인" }; return jsonResponse({ usage: null }); } return jsonResponse({ usage: { windows: [{ windowSeconds: 18_000, remainingPercent: 78 }] } }); }
      if (url.startsWith("/api/auth-setup")) {
        if (init?.method === "POST") { const b = JSON.parse(init.body ?? "{}") as Record<string, unknown>; server.posts.push(b); server.after(b); }
        else server.gets += 1;
        return jsonResponse({ ok: true, state: server.state });
      }
      if (url.startsWith("/api/model-profiles")) { server.profiles += 1; return jsonResponse({ profiles: [] }); }
      return jsonResponse({}, 404);
    },
    stubs: "const setChatPanel = () => {};",
  });
  const root = dash.document.getElementById("detail-panel") as MElement;
  const q = (sel: string): MElement | null => root.querySelector(`.plugin-setup ${sel}`);
  const buttons = (): MElement[] => [...(root.querySelectorAll(".plugin-setup-actions button") as unknown as MElement[])];
  const shown = (): string => buttons().filter((b) => !b.hidden).map((b) => b.textContent).join("|");
  const press = async (label: string): Promise<void> => { const b = buttons().find((x) => !x.hidden && x.textContent === label); b?.focus(); b?.click(); await clock.advance(1); };
  const badge = (): string => root.querySelector(".plugin-auth-state")?.textContent ?? "";
  return { clock, dash, server, root, q, shown, press, badge };
};

export const check: RegressionCheck = {
  name: "dashboard-plugin-setup",
  guards: "연결 도중 1초마다 화면을 새로 지어 붙여넣던 코드와 키보드 초점이 사라짐 · 로그인 방식을 먼저 골라야 코드 칸이 나옴 · 이어 보는 화면마다 로그인 페이지가 저절로 열림 · 끝난 뒤에도 «상태 모름» 이나 옛 모델 목록이 남음 · 연결하지 않은 화면을 여는 것만으로 한도를 물음",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    {
      const t = boot("localhost", { ...IDLE });
      t.dash.run("showPlugins()");
      await t.clock.advance(10);
      const links = [...(t.root.querySelectorAll(".plugin-setup-notes a") as unknown as MElement[])].map((a) => (a as unknown as { href: string }).href);
      out.push(assert("연결 전: 안내·시작 버튼만 보이고, https 가 아닌 링크는 걸지 않으며, 한도를 묻지 않는다", t.shown() === "연결하기" && links.length === 1 && links[0]!.startsWith("https://terms") && t.server.usage === 0 && t.badge() === "연결 안 됨" && t.q(".plugin-setup-bar")?.hidden === true, { shown: t.shown(), links, usage: t.server.usage, badge: t.badge() }));
      const gets = t.server.gets;
      await t.clock.advance(20_000);
      out.push(assert("도는 중이 아니면 다시 읽지 않는다", t.server.gets === gets, { gets, now: t.server.gets }));

      t.server.after = () => { t.server.state = { connected: false, busy: true, notes: [], message: "받는 중", percent: 40 }; };
      await t.press("연결하기");
      const bar = t.q(".plugin-setup-bar") as (MElement & { value: number }) | null;
      out.push(assert("시작: 로그인 방식도 기기 판정도 보내지 않고(서버가 정한다), 진행률·취소가 보이며 초점이 취소로 옮겨 간다", JSON.stringify(t.server.posts[0]) === '{"provider":"newsub","action":"start"}' && bar?.hidden === false && bar.value === 40 && t.shown() === "취소" && (t.dash.document.activeElement as MElement | null)?.textContent === "취소", { posts: t.server.posts, shown: t.shown() }));

      t.server.state = { connected: false, busy: true, notes: [], message: "확인하는 중" };
      await t.clock.advance(1_100);
      const waiting = t.shown();
      t.server.state = { connected: true, busy: false, notes: [], message: "연결했습니다", tone: "good", disconnectAction: "연결 해제" };
      t.server.auth = true;
      await t.clock.advance(1_100);
      await t.clock.advance(10);
      out.push(assert("끝나면 새로고침 없이 «인증됨»·한도가 나오고 모델 목록을 다시 읽는다", waiting === "취소" && t.shown() === "연결 해제" && t.badge() === "인증됨" && t.server.usage === 1 && (t.root.querySelector(".plugin-auth-usage")?.textContent ?? "").includes("78") && t.server.profiles >= 1, { waiting, shown: t.shown(), badge: t.badge(), usage: t.server.usage, profiles: t.server.profiles }));
    }
    for (const host of ["localhost", "my-mac.tail.ts.net"]) {
      const t = boot(host, { ...IDLE });
      t.dash.run("showPlugins()");
      await t.clock.advance(10);
      const opened: string[] = [];
      const anchor = t.q("a.plugin-setup-open") as MElement & { href: string; rel: string; target: string };
      anchor.addEventListener("click", () => { opened.push(`${anchor.href} ${anchor.target} ${anchor.rel}`); });
      t.server.after = () => { t.server.state = { connected: false, busy: true, notes: [], message: "코드를 붙여넣어 주세요", openUrl: "https://accounts.google.com/x", pasteHint: "코드" }; };
      await t.press("연결하기");
      const input = t.q("input") as MElement & { value: string };
      const landed = t.dash.document.activeElement === input;
      input.value = "반쯤 붙여넣은";
      input.focus();
      await t.clock.advance(3_300);
      out.push(assert(`${host}: 누르면 로그인 페이지를 한 번만 새 탭으로 열고 버튼과 코드 칸을 보이며, 상태를 다시 읽어도 입력하던 코드와 초점이 그대로다`, opened.join() === "https://accounts.google.com/x _blank noreferrer noopener" && landed && t.shown() === "취소" && t.server.gets >= 3 && t.q("input") === input && input.value === "반쯤 붙여넣은" && t.dash.document.activeElement === input && t.q("form")?.hidden === false && anchor.hidden === false && t.q("label.plugin-setup-code")?.textContent === "코드", { opened, landed, shown: t.shown(), gets: t.server.gets, v: input.value }));
      input.value = "CODE";
      t.server.after = () => { t.server.state = { connected: false, busy: false, notes: [], message: "실패", tone: "bad", command: "agy login", action: "연결하기" }; };
      (t.q("form button") as MElement).click();
      if (t.server.posts.length === 1) { const { dispatch, makeEvent } = await import("./_mini-dom.js"); dispatch(t.q("form") as MElement, makeEvent("submit")); }
      const cleared = input.value === "";
      await t.clock.advance(10);
      out.push(assert("코드는 보낸 뒤 화면에 남지 않고, 실패하면 이유·터미널 명령·다시 시작이 보인다", t.server.posts[1]?.action === "paste" && t.server.posts[1].pasted === "CODE" && cleared && input.value === "" && t.q(".plugin-setup-message.bad")?.textContent === "실패" && t.q("code")?.textContent === "agy login" && t.shown() === "연결하기" && t.q("form")?.hidden === true, { posts: t.server.posts, shown: t.shown() }));
    }
    {
      // 코드가 필요 없는 로그인 — 데몬 쪽이 이미 브라우저를 열었다. 화면이 또 열면 탭이 둘이 된다. 도중에 코드 방식으로 바뀌면 그때 연다.
      const t = boot("localhost", { ...IDLE });
      t.dash.run("showPlugins()");
      await t.clock.advance(10);
      let opened = 0;
      const anchor = t.q("a.plugin-setup-open") as MElement & { href: string };
      anchor.addEventListener("click", () => { opened += 1; });
      const wait = { connected: false, busy: true, notes: [{ text: "작은 안내" }], message: "로그인해 주세요" };
      t.server.after = () => { t.server.state = { ...wait, openUrl: "https://accounts.google.com/auto" }; };
      await t.press("연결하기");
      await t.clock.advance(2_200);
      const auto = [opened, anchor.hidden, t.q("form")?.hidden, t.q(".plugin-setup-notes")?.hidden, t.shown()];
      t.server.state = { ...wait, openUrl: "https://accounts.google.com/code", pasteHint: "코드" };
      await t.clock.advance(1_100);
      out.push(assert("코드가 필요 없는 로그인: 버튼과 작은 안내만 보이고 화면이 또 열지 않는다 · 코드 방식으로 바뀌면 새 주소를 한 번 연다", JSON.stringify(auto) === '[0,false,true,false,"취소"]' && opened === 1 && anchor.href === "https://accounts.google.com/code" && t.q("form")?.hidden === false, { auto, opened, href: anchor.href }));
    }
    {
      // 새로고침·다른 화면에서 이어 보기 — 누른 화면이 아니면 저절로 열지 않는다. 코드 확인으로 칸이 사라지면 초점은 취소로 간다.
      const t = boot("localhost", { connected: false, busy: true, notes: [], message: "붙여넣어 주세요", openUrl: "https://accounts.google.com/x", pasteHint: "코드" });
      let opened = 0;
      const realBoot = t.dash.document as unknown as { createElement(tag: string): MElement };
      const make = realBoot.createElement.bind(realBoot);
      realBoot.createElement = (tag) => { const e = make(tag); if (tag === "a") e.addEventListener("click", () => { opened += 1; }); return e; };
      t.dash.run("showPlugins()");
      await t.clock.advance(2_200);
      const seen = [t.q("a.plugin-setup-open")?.hidden, t.q("form")?.hidden, t.shown()];
      (t.q("input") as MElement).focus();
      t.server.state = { connected: false, busy: true, notes: [], message: "코드를 확인하는 중" };
      await t.clock.advance(1_100);
      out.push(assert("이어 보는 화면: 버튼과 코드 칸은 보이되 로그인 페이지를 저절로 열지 않는다 · 확인하는 동안 칸이 사라지면 초점이 취소로 간다", opened === 0 && JSON.stringify(seen) === '[false,false,"취소"]' && t.q("form")?.hidden === true && t.q("a.plugin-setup-open")?.hidden === true && (t.dash.document.activeElement as MElement | null)?.textContent === "취소", { opened, seen }));
    }
    {
      const t = boot("localhost", { connected: true, busy: false, notes: [], disconnectAction: "연결 해제" });
      t.dash.run("showPlugins()");
      await t.clock.advance(20);
      out.push(assert("데몬이 다시 뜬 뒤(인증 모름) 연결된 카드를 열면 한도를 묻고 «인증됨» 으로 바뀐다", t.badge() === "인증됨" && t.server.usage >= 1 && t.server.usage <= 2, { badge: t.badge(), usage: t.server.usage }));
    }
    {
      // 로그인이 풀렸다 — 한도 조회가 **상태 응답보다 늦게** 그것을 안다.
      const seen: unknown[] = [];
      for (const before of [null, true]) {
        const t = boot("localhost", { connected: true, busy: false, notes: [], disconnectAction: "연결 해제" });
        t.server.auth = before;
        t.server.usageMs = 2_000;
        t.server.afterUsage = false;
        t.dash.run("showPlugins()");
        await t.clock.advance(100);
        const early = `${t.badge()}/${t.shown()}`;
        await t.clock.advance(3_000);
        await t.clock.advance(20);
        const gets = t.server.gets;
        await t.clock.advance(20_000);
        seen.push([early, `${t.badge()}/${t.shown()}`, t.server.gets - gets, t.server.usage]);
      }
      out.push(assert("로그인이 풀린 것을 한도 조회가 알아내면 «미인증» 과 «다시 로그인» 이 그 자리에서 보이고, 그 뒤 되풀이해 묻지 않는다", JSON.stringify(seen) === JSON.stringify([["상태 모름/연결 해제", "미인증/다시 로그인|연결 해제", 0, 1], ["인증됨/연결 해제", "미인증/다시 로그인|연결 해제", 0, 1]]), seen));
    }
    {
      // 서버 쪽 — 화면이 보낸 말이 그 provider 의 계약으로 그대로 이어진다.
      const calls: unknown[] = [];
      const provider: AuthProvider = {
        provider: "newsub", getAccessToken: async () => "", isAuthenticated: () => undefined,
        setup: { state: () => ({ connected: false, busy: false, notes: [] }), start: (o) => { calls.push(o); }, paste: (s) => { calls.push(s); }, cancel: () => { calls.push("cancel"); }, disconnect: () => ({ ok: true, message: "풀었습니다" }) },
      };
      registerAuthProvider(provider);
      try {
        type Handler = (ctx: unknown) => Promise<void>;
        const { handleAuthProviders, handleAuthSetup } = await loadPluginModule<{ handleAuthProviders: Handler; handleAuthSetup: Handler }>("../../../plugins/http-bridge/routes-auth.js");
        const call = async (handler: Handler, method: string, query: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
          const got = { status: 0, body: {} as Record<string, unknown> };
          const res = { writeHead: (s: number) => { got.status = s; return res; }, setHeader: () => res, end: (t: string) => { got.body = JSON.parse(t) as Record<string, unknown>; } };
          const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} });
          await handler({ req, res, url: new URL(`http://x/auth-setup${query}`) });
          return got;
        };
        const post = (body: unknown) => call(handleAuthSetup, "POST", "", body);
        const state = await call(handleAuthSetup, "GET", "?provider=newsub");
        await post({ provider: "newsub", action: "start" });
        await post({ provider: "newsub", action: "start", sameComputer: true });
        await post({ provider: "newsub", action: "paste", pasted: "C" });
        await post({ provider: "newsub", action: "cancel" });
        const off = await post({ provider: "newsub", action: "disconnect" });
        const bad = [await post({ provider: "newsub", action: "nope" }), await post({ provider: "없음", action: "start" }), await call(handleAuthSetup, "GET", "")];
        const list = ((await call(handleAuthProviders, "GET", "")).body.providers as Record<string, unknown>[]).find((p) => p.provider === "newsub");
        out.push(assert("서버: 상태·시작·코드·취소·해제가 계약으로 가고, 모르는 동작·provider 는 400, 확인하지 않은 인증은 null 이다", state.status === 200 && (state.body.state as State).busy === false && JSON.stringify(calls) === JSON.stringify([{ sameComputer: false }, { sameComputer: true }, "C", "cancel"]) && JSON.stringify(off.body.done) === '{"ok":true,"message":"풀었습니다"}' && bad.every((b) => b.status === 400) && list?.authenticated === null && JSON.stringify(list.setup) === '{"connected":false}', { state, calls, off, bad, list }));
      } finally {
        unregisterAuthProvider(provider);
      }
    }
    return out;
  },
};
