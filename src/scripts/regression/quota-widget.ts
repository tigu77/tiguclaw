/**
 * 회귀: **구독 한도 위젯** — 플러그인 상세와 같은 값·같은 조회를 오른쪽 패널에 (2027-01-02, docs/decisions/2027-01-02-v097-quota-widgets.md).
 *
 * 지키는 것:
 *  ① 위젯과 상세를 함께 열어도 provider 마다 조회는 하나 · 어느 쪽 🔄 를 눌러도 한 번 묻고 둘 다 바뀐다
 *  ② 쓴 양과 남은 양을 함께, 이름을 붙여 적는다 · 모르면 숫자를 쓰지 않는다(0% 도) · 미인증이면 묻지 않는다
 *  ③ 계정이 바뀌면 이전 계정의 숫자가 남지 않는다 — 새 답을 기다리는 동안에도, 옛 답이 늦게 와도
 *  ④ 열어 둔 채 시간이 흘러도 스스로 다시 묻지 않는다 · 초기화된 창의 숫자는 거둔다
 *  ⑤ 떼면 타이머·구독이 남지 않고, 하나만 떼면 나머지는 산다
 *  ⑥ 본체가 모르는 외부 provider 도 같은 길로 뜬다
 *
 * 등급: **동작** — 진짜 view-plugins·widget-panel·widget-host 와 번들 세 플러그인의 진짜 widget.js 를 미니 DOM 에서(네트워크 0).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { bootDashboard, dashSource, dispatch, jsonResponse, makeClock, makeEvent, type MElement } from "./_mini-dom.js";
import { assert, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";

const REPO = path.resolve(import.meta.dirname, "../../..");
const BUNDLED = ["claude-subscription-auth", "codex-subscription-auth", "antigravity"];
const H = 3_600_000;

type Win = { windowSeconds: number; remainingPercent?: number; resetAt?: number };
type Server = {
  providers: Record<string, { authenticated: boolean | null; credential?: string; setup?: { connected: boolean } }>;
  usage: Record<string, unknown>;
  calls: string[];
  lists: number;
  listFails: boolean;
  hold: boolean;
  held: (() => void)[];
  layout: string[];
};

const boot = async (o: Partial<Server> & Pick<Server, "providers">, widgets: string[]) => {
  const clock = makeClock();
  const base = Date.UTC(2027, 0, 2);
  class FakeDate extends Date {
    static override now(): number { return base + clock.now(); }
  }
  const s: Server = { usage: {}, calls: [], lists: 0, listFails: false, hold: false, held: [], layout: widgets, ...o };
  const dash = bootDashboard({
    clock,
    i18n: i18nForContext,
    ids: ["widget-panel", "wg-list", "wg-toggle", "wg-close", "wg-backdrop", "sidebar", "toast", "plugins-list", "plugins-count", "plugins-search"],
    extra: { Date: FakeDate },
    fetch: async (url: string, init?: { method?: string }) => {
      if (url === "/api/home-widgets") return jsonResponse({ widgets: s.layout.map((type) => ({ id: type, type, size: "small", config: {} })), dataRoutes: [] });
      if (url.startsWith("/api/plugins")) return jsonResponse({ items: [{ name: "sub", enabled: true, needsFacts: [{ kind: "auth", value: "codex" }] }] });
      if (url.startsWith("/api/auth-providers")) {
        s.lists += 1;
        if (s.listFails) return jsonResponse({ error: "bridge" }, 502);
        return jsonResponse({ providers: Object.entries(s.providers).map(([provider, p]) => ({ provider, hasUsage: true, login: null, setup: null, ...p })) });
      }
      if (url.startsWith("/api/auth-usage")) {
        const id = new URL(url, "http://x").searchParams.get("provider") ?? "";
        s.calls.push(`${init?.method ?? "GET"} ${id}`);
        const body = jsonResponse({ usage: s.usage[id] ?? null }); // 요청 시점의 답
        return s.hold ? new Promise((r) => s.held.push(() => r(body))) : body;
      }
      return jsonResponse({}, 404);
    },
    stubs: "const setChatPanel = () => {}; let evCount = 0; let localChatCount = 0;\n" + dashSource("widget-host.js"),
  });
  for (const p of BUNDLED) dash.run(readFileSync(path.join(REPO, "plugins", p, "web/widget.js"), "utf8"), p);
  dash.run('window.tiguWidgets.register("acme/quota", { mount(root, _d, ctx) { ctx.providerUsage(root, "acme-cloud", "ACME"); } })');
  const list = dash.document.getElementById("wg-list") as MElement;
  const detail = dash.document.getElementById("detail-panel") as MElement;
  const card = (type: string): MElement | null => list.querySelector(`.wg-item[data-id="${type}"]`)?.querySelector(".usage-card") ?? null;
  const open = async (): Promise<void> => { dash.run("widgetPanel.open()"); await clock.advance(20); };
  const back = async (): Promise<void> => { dispatch(dash.window, makeEvent("focus")); dispatch(dash.document, makeEvent("visibilitychange")); await clock.advance(20); };
  const at = (ms: number): number => base + clock.now() + ms;
  const five = (left: number | undefined, resetIn = 2 * H): { windows: Win[]; measuredAt: number } => ({
    windows: [{ windowSeconds: 18_000, ...(left === undefined ? {} : { remainingPercent: left }), resetAt: at(resetIn) }], measuredAt: at(0),
  });
  return { clock, dash, s, card, open, back, at, five, detail, text: (t: string): string => card(t)?.textContent ?? "(없음)" };
};
const CODEX = "codex-subscription-auth/usage";
const CLAUDE = "claude-subscription-auth/usage";
const GEMINI = "antigravity/usage";
const auth = (credential: string) => ({ authenticated: true, credential });

export const check: RegressionCheck = {
  name: "quota-widget",
  guards:
    "구독 한도 위젯: 상세와 함께 열면 두 번 묻는 것 · 스스로 주기 조회하는 것 · 계정을 바꿔도 이전 계정 숫자가 남는 것 · 모르는 값을 0% 로 보이는 것 · 초기화된 창의 숫자를 지금 값처럼 보이는 것 · 떼어도 타이머·구독이 남는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];

    // ── ①② 세 구독을 한눈에, 상세와 조회를 나눠 쓴다 ─────────────────────────────
    {
      const t = await boot({ providers: { codex: auth("c1"), "claude-subscription": auth("k1"), gemini: { authenticated: null, setup: { connected: true } } } }, [CLAUDE, CODEX, GEMINI]);
      t.s.usage = {
        codex: { ...t.five(56), refreshAfter: t.at(5_000) },
        "claude-subscription": { windows: [{ windowSeconds: 604_800, remainingPercent: 19, resetAt: t.at(120 * H) }], measuredAt: t.at(0), limitReached: false },
        gemini: t.five(80),
      };
      await t.open();
      out.push(assert(
        "★★위젯 셋을 열면 목록 한 번 · provider 마다 조회 한 번(GET)",
        t.s.lists <= 2 && [...t.s.calls].sort().join() === "GET claude-subscription,GET codex,GET gemini",
        { lists: t.s.lists, calls: t.s.calls },
      ));
      out.push(assert(
        "★★쓴 양과 남은 양을 이름 붙여 함께 적고 초기화 시각을 보인다 — 막대는 남은 양",
        t.text(CODEX).includes("사용 44% · 남음 56%") && t.text(CODEX).includes("2시간 뒤 리셋") && t.text(CLAUDE).includes("사용 81% · 남음 19%") &&
          t.text(GEMINI).includes("남음 80%") && t.card(CODEX)?.querySelector(".usage-win-bar i")?.style.width === "56%",
        [t.text(CODEX), t.text(CLAUDE), t.text(GEMINI)],
      ));
      const before = t.s.calls.length;
      t.dash.run("showPlugins()");
      await t.clock.advance(20);
      const inDetail = (): string => t.detail.querySelector(".plugin-auth-usage")?.textContent ?? "";
      out.push(assert(
        "★★상세를 함께 열어도 새로 묻지 않고 같은 값을 보인다 · 상세 문장은 종전 그대로(«56% 남음»)",
        t.s.calls.length === before && inDetail().includes("56% 남음") && !inDetail().includes("사용"),
        { calls: t.s.calls, detail: inDetail() },
      ));
      // 🔄 잠금은 두 화면의 버튼이 함께 풀린다
      const buttons = (): MElement[] => t.dash.document.querySelectorAll('.usage-refresh[data-provider="codex"]') as MElement[];
      const locked = buttons().map((b) => b.disabled);
      await t.clock.advance(6_000);
      const unlocked = buttons().map((b) => b.disabled);
      out.push(assert("★🔄 대기 시각이 지나면 상세·위젯 버튼이 **둘 다** 풀린다", locked.join() === "true,true" && unlocked.join() === "false,false", { locked, unlocked }));
      // 위젯에서 새로고침
      t.s.hold = true;
      t.s.usage.codex = t.five(40);
      const n = t.s.calls.length;
      const wb = t.card(CODEX)?.querySelector(".usage-refresh") as MElement;
      const db = t.detail.querySelector(".usage-refresh") as MElement;
      wb.click(); wb.click(); db.click();
      await t.clock.advance(5);
      const during = [t.text(CODEX), inDetail()];
      for (const r of t.s.held.splice(0)) r();
      t.s.hold = false;
      await t.clock.advance(20);
      out.push(assert(
        "★★위젯 🔄 는 한 번만 다시 묻고(POST — 연타·상세 버튼이 겹쳐도) 두 화면이 함께 «확인하는 중» → 새 값",
        t.s.calls.slice(n).join() === "POST codex" && during.every((x) => x.includes("확인하는 중") && !x.includes("56")) && t.text(CODEX).includes("남음 40%") && inDetail().includes("40% 남음"),
        { calls: t.s.calls.slice(n), during, after: [t.text(CODEX), inDetail()] },
      ));
      t.s.usage.codex = t.five(33);
      (t.detail.querySelector(".usage-refresh") as MElement | null)?.click();
      await t.clock.advance(20);
      out.push(assert("★상세의 🔄 도 위젯을 바꾼다", t.text(CODEX).includes("남음 33%"), t.text(CODEX)));
      out.push(assert("던진 것이 없다", t.clock.errors.length === 0, t.clock.errors));
    }

    // ── ② 모르는 값 ───────────────────────────────────────────────────────
    {
      const t = await boot({ providers: { codex: auth("c1"), "claude-subscription": { authenticated: false, credential: "" } } }, [CLAUDE, CODEX, GEMINI]);
      await t.open();
      out.push(assert(
        "★★못 잰 값·미인증·등록 안 된 구독은 숫자 없이 이유만 — 미인증·미등록은 묻지도 않는다",
        t.text(CODEX).includes("한도를 확인하지 못했습니다") && t.text(CLAUDE).includes("미인증") && t.text(GEMINI).includes("등록된 구독이 없습니다") &&
          ![CODEX, CLAUDE, GEMINI].some((x) => t.text(x).includes("%")) && t.s.calls.join() === "GET codex",
        { text: [t.text(CODEX), t.text(CLAUDE), t.text(GEMINI)], calls: t.s.calls },
      ));
      t.s.usage.codex = t.five(undefined);
      (t.card(CODEX)?.querySelector(".usage-refresh") as MElement | null)?.click();
      await t.clock.advance(20);
      out.push(assert("★남은 양을 모르고 초기화만 알면 초기화만 적는다(0% 로 뭉개지 않는다)", t.text(CODEX).includes("2시간 뒤 리셋") && !t.text(CODEX).includes("%"), t.text(CODEX)));
    }
    {
      const t = await boot({ providers: { codex: auth("c1") }, listFails: true }, [CODEX]);
      t.s.usage.codex = t.five(56);
      await t.open();
      const failed = t.text(CODEX);
      t.s.listFails = false;
      await t.back();
      out.push(assert("★인증 상태를 못 읽으면 «구독 없음» 이 아니라 못 읽었다고 적고, 돌아오면 다시 확인한다", failed.includes("한도를 확인하지 못했습니다") && t.text(CODEX).includes("남음 56%"), [failed, t.text(CODEX)]));
      const seen: string[] = [];
      const step = async (fails: boolean, providers: Server["providers"]): Promise<void> => {
        t.s.listFails = fails;
        t.s.providers = providers;
        await t.back();
        seen.push(t.text(CODEX));
      };
      await step(true, { codex: auth("c1") }); // 값이 있을 때 못 읽음
      await step(false, {}); // 없음
      await step(true, {}); // 없음을 본 뒤 못 읽음
      t.s.listFails = false;
      t.dash.run("showPlugins()"); // 다른 경로의 읽기 성공도 반영한다
      await t.clock.advance(20);
      seen.push(t.text(CODEX));
      await step(false, { codex: auth("c1") });
      out.push(assert(
        "★★«못 읽음» 과 «구독 없음» 은 마지막 읽기로 가른다 — 못 읽었다고 아는 값을 지우지 않고, 없음을 본 뒤 실패해도 없다고 적지 않는다",
        seen[0]?.includes("남음 56%") === true && seen[1]?.includes("등록된 구독이 없습니다") === true && seen[2]?.includes("한도를 확인하지 못했습니다") === true &&
          seen[3]?.includes("등록된 구독이 없습니다") === true && seen[4]?.includes("남음 56%") === true,
        seen,
      ));
    }

    // ── ③ 계정 전환 ───────────────────────────────────────────────────────
    {
      const t = await boot({ providers: { codex: auth("A") } }, [CODEX]);
      t.s.usage.codex = t.five(56);
      await t.open();
      await t.back();
      out.push(assert("자격이 그대로면 돌아와도 다시 묻지 않는다", t.s.calls.length === 1 && t.text(CODEX).includes("남음 56%"), t.s.calls));
      // 옛 계정으로 묻는 중에 바뀐다
      t.s.hold = true;
      (t.card(CODEX)?.querySelector(".usage-refresh") as MElement | null)?.click();
      await t.clock.advance(5);
      t.s.providers.codex = auth("B");
      t.s.usage.codex = t.five(91);
      await t.back();
      const waiting = t.text(CODEX);
      const [oldAnswer, newAnswer] = t.s.held.splice(0);
      oldAnswer?.();
      await t.clock.advance(20);
      const afterOld = t.text(CODEX);
      newAnswer?.();
      await t.clock.advance(20);
      out.push(assert(
        "★★계정이 바뀌면(화면 밖 로그인 → 이 창으로 돌아옴) 이전 계정 숫자를 바로 거두고, 늦은 옛 답도 쓰지 않고, 새 계정만 보인다",
        !waiting.includes("%") && !afterOld.includes("%") && t.text(CODEX).includes("남음 91%"),
        { waiting, afterOld, last: t.text(CODEX), calls: t.s.calls },
      ));
      t.s.hold = false;
      t.s.providers.codex = { authenticated: false, credential: "" };
      await t.back();
      out.push(assert("★로그아웃하면 숫자가 사라진다", t.text(CODEX).includes("미인증") && !t.text(CODEX).includes("%"), t.text(CODEX)));
    }
    const moves: [string, Server["providers"][string], Server["providers"][string] | undefined][] = [
      ["계정 교체", auth("A"), auth("B")],
      ["로그아웃", auth("A"), { authenticated: false, credential: "" }],
      ["연결 해제", { authenticated: null, setup: { connected: true } }, { authenticated: null, setup: { connected: false } }],
      ["목록에서 제거", auth("A"), undefined],
    ];
    for (const [what, from, to] of moves) for (const asking of [false, true]) {
      const t = await boot({ providers: { codex: from } }, [CODEX]);
      t.s.usage.codex = t.five(56);
      await t.open();
      t.dash.run("showPlugins()");
      await t.clock.advance(20);
      const both = (): string[] => [t.text(CODEX), t.detail.querySelector(".plugin-auth")?.textContent ?? "(없음)"];
      const first = both();
      t.s.hold = true;
      if (asking) (t.card(CODEX)?.querySelector(".usage-refresh") as MElement | null)?.click(); // 이전 계정으로 묻는 중에 바뀐다
      await t.clock.advance(5);
      if (to === undefined) delete t.s.providers.codex;
      else t.s.providers.codex = to;
      t.s.usage.codex = t.five(91);
      const n = t.s.calls.length;
      await t.back();
      const gone = both();
      if (asking) t.s.held.shift()?.();
      await t.clock.advance(20);
      const late = both();
      for (const r of t.s.held.splice(0)) r();
      await t.clock.advance(20);
      const last = both();
      const swap = what === "계정 교체";
      out.push(assert(
        `★★${what} 직후 위젯·상세 **둘 다** 이전 숫자를 거둔다${asking ? " — 늦은 이전 답에도 되살아나지 않는다" : ""}`,
        first.every((x) => x.includes("56%")) && ![...gone, ...late].some((x) => x.includes("%")) &&
          last.every((x) => (swap ? x.includes("91%") : !x.includes("%"))) && t.s.calls.slice(n).join() === (swap ? "GET codex" : ""),
        { first, gone, late, last, calls: t.s.calls },
      ));
    }
    {
      const link = (connected: boolean) => ({ authenticated: null, setup: { connected } });
      const t = await boot({ providers: { gemini: link(true), codex: auth("A") } }, [GEMINI, CODEX]);
      t.s.usage = { gemini: t.five(60), codex: t.five(56) };
      await t.open();
      const first = t.text(GEMINI);
      t.s.providers.gemini = link(false);
      delete t.s.providers.codex;
      await t.back();
      const off = [t.text(GEMINI), t.text(CODEX)];
      t.s.usage = { gemini: t.five(91), codex: t.five(92) };
      t.s.providers = { gemini: link(true), codex: auth("A") };
      await t.back();
      out.push(assert(
        "★★연결을 끊거나 목록에서 사라진 구독은 숫자를 거두고, 돌아오면 새로 묻는다 — 자격 표지가 그대로여도",
        first.includes("남음 60%") && !off.some((x) => x.includes("%")) && t.text(GEMINI).includes("남음 91%") && t.text(CODEX).includes("남음 92%"),
        { first, off, last: [t.text(GEMINI), t.text(CODEX)] },
      ));
    }

    // ── ④ 열어 둔 채 시간이 흐른다 ─────────────────────────────────────────────
    {
      const t = await boot({ providers: { codex: auth("c1") } }, [CODEX]);
      t.s.usage.codex = { ...t.five(12), limitReached: true };
      await t.open();
      const lists = t.s.lists;
      const fresh = t.text(CODEX);
      await t.clock.advance(H);
      const later = t.text(CODEX);
      await t.clock.advance(2 * H);
      out.push(assert(
        "★★세 시간 열어 둬도 한도·인증을 스스로 다시 묻지 않는다(주기 조회 0)",
        t.s.calls.length === 1 && t.s.lists === lists,
        { calls: t.s.calls, lists: [lists, t.s.lists] },
      ));
      out.push(assert("★남은 시간·잰 시각은 열어 둔 동안에도 맞다", fresh.includes("2시간 뒤") && later.includes("1시간 뒤") && later.includes("1시간 전 측정"), [fresh, later]));
      out.push(assert(
        "★★잰 뒤 초기화된 창의 숫자·«한도 도달» 은 거두고 그렇게 말한다",
        fresh.includes("남음 12%") && fresh.includes("한도 도달") && !t.text(CODEX).includes("%") && !t.text(CODEX).includes("한도 도달") && t.text(CODEX).includes("초기화됨"),
        t.text(CODEX),
      ));
    }

    // ── ⑤ 수명 · ⑥ 외부 provider ───────────────────────────────────────────
    {
      const t = await boot({ providers: { codex: auth("c1"), "acme-cloud": { authenticated: true } } }, [CODEX, "acme/quota"]);
      t.s.usage = { codex: t.five(56), "acme-cloud": t.five(70) };
      const idle = t.clock.intervals();
      await t.open();
      out.push(assert("★★본체가 모르는 외부 플러그인의 구독도 같은 카드로 뜬다", t.text("acme/quota").includes("ACME") && t.text("acme/quota").includes("사용 30% · 남음 70%"), t.text("acme/quota")));
      t.s.layout = ["acme/quota"];
      await t.clock.advance(31_000); // 배치 조회 주기
      t.s.providers["acme-cloud"] = auth("new");
      t.s.usage["acme-cloud"] = t.five(5);
      await t.back();
      out.push(assert("★하나를 빼면 그 카드만 사라지고 남은 카드는 계속 계정을 따라간다", t.card(CODEX) === null && t.text("acme/quota").includes("남음 5%"), t.text("acme/quota")));
      t.dash.run("widgetPanel.close()");
      await t.clock.advance(20);
      const [lists, calls] = [t.s.lists, t.s.calls.length];
      await t.back();
      await t.clock.advance(120_000);
      out.push(assert(
        "★★패널을 닫으면 타이머·구독이 남지 않는다 — 돌아와도 묻지 않는다",
        t.clock.intervals() === idle && t.s.lists === lists && t.s.calls.length === calls,
        { intervals: [idle, t.clock.intervals()], lists: [lists, t.s.lists] },
      ));
      await t.open();
      out.push(assert("다시 열면 다시 뜬다", t.text("acme/quota").includes("남음 5%"), t.text("acme/quota")));
      out.push(assert("던진 것이 없다(수명)", t.clock.errors.length === 0, t.clock.errors));
    }
    return out;
  },
};
