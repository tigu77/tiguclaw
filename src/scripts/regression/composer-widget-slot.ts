/**
 * 회귀: **입력창 위 위젯 자리** (2027-01-02, [설계](../../../docs/decisions/2027-01-02-v097-input-widgets.md)).
 *
 * 플러그인이 `slot: "composer"` 로 선언한 위젯은 오른쪽 패널이 아니라 대화 입력창 바로 위에 뜬다. 호스트·배치 저장·켜고 끄기는 패널과 같은 것을 쓴다.
 * 지키는 것:
 *  ① 선언: `slot` 은 panel|composer 만 · 안 적거나 `panel` 이면 값에 안 실린다(기존 위젯의 모양 그대로)
 *  ② 서버: 입력창 위 위젯에만 `slot` 이 붙는다 · 패널의 순서 저장은 패널 것끼리의 순열만 받고 입력창 위 항목은 제자리
 *  ③ 화면: 자리마다 자기 것만 · 놓은 것이 없으면 줄이 숨는다 · 패널을 여닫아도 입력창 위는 그대로(그 반대도)
 *  ④ 제거가 확인되면 **다시 읽기가 실패해도** 표시·구독·조회 타이머가 남지 않는다 · 먼저 떠난 배치 응답이 되살리지 못한다
 *  ⑤ 숨은 탭에선 쉰다 · 메뉴로 끄기는 누른 그 자리에서만
 *  ⑥ 위젯 줄은 **남는 높이만** 쓴다 — 낮은 화면에서 전송을 화면 밖으로 밀거나, 위젯이 남았는데 세션 탭·진행 표시가 먼저 눌리던 것
 *
 * 등급: **동작** — ② 는 진짜 라우트를 격리 홈에서 부르고, ③~⑤ 는 실제 대시보드 파일(위젯 호스트 포함)을 미니 DOM 에서 돌린다.
 *  ⑥ 은 실제 계산을 **배치 모형**(`column` — 세로로 쌓은 높이 몇 개) 위에서 돌린다. 진짜 CSS 배치·겹침·터치 스크롤은 결정 문서의 브라우저 확인.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { readWidgetSpecs } from "../../core/plugins/widgets.js";
import { removePlugin, trackPlugin } from "../../core/plugins/manager.js";
import { getPaths } from "../../core/paths.js";
import { assert, i18nForContext, loadPluginModule, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, dashSource, dispatch, jsonResponse, makeClock, makeEvent } from "./_mini-dom.js";

type W = { id: string; type: string; size: string; config: Record<string, unknown>; slot?: string };
const C1: W = { id: "c1", type: "probe/live", size: "small", config: {}, slot: "composer" };
const C2: W = { id: "c2", type: "probe/value", size: "wide", config: {}, slot: "composer" };
const P1: W = { id: "p1", type: "side/live", size: "small", config: {} };

/**
 * 입력창 둘레의 배치 모형 — 높이가 모자라면 브라우저처럼 대화 칸(여백 20까지) → 세션 탭(9까지) 순으로 줄고, 그래도 모자라면 입력창이 아래로 넘친다.
 *  위젯 줄의 높이는 제품 코드가 적은 상한(`style.maxHeight`)과 위젯 내용 중 작은 쪽이다.
 */
const column = (v: Awaited<ReturnType<typeof boot>>, o: { phone: boolean; room: number; others: number; widgets: number }) => {
  const el = (id: string): any => v.dash.document.getElementById(id);
  const cap = (): number => (v.row.style.maxHeight ? parseFloat(v.row.style.maxHeight) : 128);
  const at = () => {
    const w = Math.min(o.widgets, cap()), chat = o.others + w;
    if (o.phone) return { w, tabs: 50, stream: 400, chat, top: o.room - chat, bottom: o.room }; // 탭은 위에, 입력창은 아래에 고정
    const tabs = Math.max(9, Math.min(45, o.room - chat - 20)), stream = Math.max(20, o.room - chat - tabs);
    return { w, tabs, stream, chat, top: tabs + stream, bottom: tabs + stream + chat };
  };
  const put = (id: string, f: () => { top: number; height: number }): void => { el(id).getBoundingClientRect = () => { const r = f(); return { ...r, bottom: r.top + r.height, left: 0, right: 0, width: 0 }; }; };
  put("right", () => ({ top: 0, height: o.room }));
  put("session-tabs", () => ({ top: 0, height: at().tabs }));
  put("stream", () => ({ top: at().tabs, height: at().stream }));
  put("chat", () => ({ top: at().top, height: at().chat }));
  put("chat-widgets", () => ({ top: 0, height: at().w }));
  el("session-tabs").children[0].getBoundingClientRect = () => ({ height: 36 });
  Object.defineProperty(el("chat"), "offsetHeight", { configurable: true, get: () => at().chat });
  v.dash.window.innerWidth = o.phone ? 390 : 1280;
  return at;
};

/** 화면 한 벌 — 진짜 위젯 호스트에 구독 수를 세는 위젯을 등록한다. */
const boot = async (first: W[]) => {
  const clock = makeClock();
  const s = { widgets: first, fail: false, hold: null as null | Promise<void>, layoutCalls: 0, dataCalls: 0, holdData: null as null | Promise<void>, posts: [] as unknown[], postOk: true };
  const watched: Array<{ ids: string[]; fire: () => void }> = [];
  const dash = bootDashboard({
    clock,
    extra: {
      ResizeObserver: class { o: { ids: string[]; fire: () => void }; constructor(cb: () => void) { this.o = { ids: [], fire: cb }; watched.push(this.o); } observe(e: { id: string }) { this.o.ids.push(e.id); } disconnect() {} },
      getComputedStyle: (e: { id: string }) => ({ getPropertyValue: () => "", paddingTop: e.id === "stream" ? "10px" : "9px", paddingBottom: e.id === "stream" ? "10px" : "0px" }),
    },
    i18n: i18nForContext,
    ids: ["widget-panel", "wg-list", "wg-toggle", "wg-close", "wg-backdrop", "sidebar", "toast"],
    html: '<div id="right"><div id="session-tabs"><span></span></div><div id="stream"></div><div id="chat"><div id="chat-widgets" class="chat-widgets" hidden></div></div></div>',
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (url === "/api/home-widgets" && init?.method === "POST") {
        const b = JSON.parse(String(init.body)) as { id?: string };
        s.posts.push(b);
        if (s.postOk) s.widgets = s.widgets.filter((w) => w.id !== b.id);
        return jsonResponse({ ok: s.postOk }, s.postOk ? 200 : 500);
      }
      if (url === "/api/home-widgets") {
        s.layoutCalls += 1;
        const body = { widgets: s.widgets, dataRoutes: ["probe/value"] };
        const failed = s.fail;
        if (s.hold !== null) await s.hold;
        return failed ? jsonResponse({ error: "x" }, 500) : jsonResponse(body);
      }
      if (url.startsWith("/api/plugin-data/")) {
        s.dataCalls += 1;
        const n = s.dataCalls;
        if (s.holdData !== null) await s.holdData;
        return jsonResponse({ data: { n } });
      }
      if (url.startsWith("/api/update-availability")) return jsonResponse({ state: "up-to-date" });
      return jsonResponse({}, 404);
    },
    stubs: "let evCount = 0; let localChatCount = 0; const setChatPanel = () => {};",
  });
  dash.run(dashSource("widget-host.js"), "widget-host.js");
  dash.run(
    "window.__subs = {}; for (const id of ['probe/live', 'probe/value', 'side/live']) { window.__subs[id] = 0;" +
    " widgetHost.register(id, { mount: (el, data, ctx) => { window.__subs[id] += 1; ctx.onDispose(() => { window.__subs[id] -= 1; }); el.textContent = data ? id + ':' + data.n : id; } }); }",
  );
  const base = clock.intervals();
  dispatch(dash.document, makeEvent("DOMContentLoaded"));
  await clock.advance(500);
  const row = dash.document.getElementById("chat-widgets")!;
  const panel = dash.document.getElementById("wg-list")!;
  const ids = (el: typeof row): string => el.querySelectorAll(".wg-item").map((e) => e.dataset.id).join();
  return {
    dash, clock, s, row, panel,
    /** 크기가 바뀌었다고 알린다 — 그 요소를 지켜보는 관찰자만 부른다. */
    resized: (id: string): void => { for (const x of watched) if (x.ids.includes(id)) x.fire(); },
    see: () => ({
      입력창위: ids(row), 숨김: (row as unknown as { hidden: boolean }).hidden, 패널: ids(panel),
      구독: JSON.parse(dash.run("JSON.stringify(window.__subs)") as string) as Record<string, number>, 타이머: clock.intervals() - base,
    }),
  };
};

export const check: RegressionCheck = {
  name: "composer-widget-slot",
  guards:
    "입력창 위 위젯: 제거했는데 다시 읽기가 실패하거나 옛 응답이 늦게 와서 표시·구독이 남는 것 · 패널과 섞여 두 번 뜨는 것 · 안 쓰는데 빈 줄이 남는 것 · 패널 순서 저장이 입력창 위 항목 때문에 늘 거절되는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

    // ── ① 선언 ────────────────────────────────────────────────────────────
    const d = readWidgetSpecs([{ id: "a" }, { id: "b", slot: "panel" }, { id: "c", slot: "composer" }, { id: "d", slot: "header" }, { id: "e", slot: ["composer"] }]);
    out.push(
      assert(
        "★① `slot` 은 panel|composer 만 — 안 적거나 panel 이면 값에 안 실리고(기존 위젯 그대로), 그 밖은 그 칸만 이유와 함께 떨어진다",
        same(d.specs.map((x) => [x.id, x.slot ?? null, "slot" in x]), [["a", null, false], ["b", null, false], ["c", "composer", true]]) &&
          d.problems.length === 2 && d.problems.every((p) => p.includes("slot")),
        d,
      ),
    );

    // ── ② 서버(진짜 라우트) ─────────────────────────────────────────────────
    const routes = await loadPluginModule<Record<"handleHomeWidgets" | "handleHomeWidgetOrder", (c: unknown) => Promise<void>>>("../../../plugins/http-bridge/routes-inventory.ts");
    const call = async (fn: "handleHomeWidgets" | "handleHomeWidgetOrder", body: unknown): Promise<{ status: number; body: any }> => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} });
      const res = { status: 0, text: "", writeHead(st: number) { res.status = st; return res; }, setHeader() {}, end(b?: string) { res.text = b ?? ""; } };
      await routes[fn]({ req, res } as never);
      return { status: res.status, body: JSON.parse(res.text || "{}") };
    };
    const settings = getPaths().settings;
    const saved = existsSync(settings) ? readFileSync(settings, "utf8") : null;
    const NAME = "regr-composer";
    trackPlugin(
      { manifest: { name: NAME, widgets: readWidgetSpecs([{ id: "side" }, { id: "top", slot: "composer" }]).specs }, pluginDir: "/nonexistent", capabilities: [] } as never,
      "home",
      { wired: [], dispose: async () => {} } as never,
    );
    try {
      const raw = [{ id: "a", type: NAME + "/side" }, { id: "t", type: NAME + "/top" }, { id: "b", type: NAME + "/side" }];
      writeFileSync(settings, JSON.stringify({ dashboard: { home: { widgets: raw } } }), "utf8");
      const got = await call("handleHomeWidgets", {});
      out.push(
        assert(
          "★② 배치 응답: 입력창 위 위젯에만 `slot:\"composer\"` 가 붙고 패널 위젯의 모양은 그대로다",
          same(got.body.widgets.map((w: W) => [w.id, w.slot ?? null, "slot" in w]), [["a", null, false], ["t", "composer", true], ["b", null, false]]),
          got.body.widgets,
        ),
      );
      const moved = await call("handleHomeWidgetOrder", { order: ["b", "a"] });
      const file = (): string => JSON.parse(readFileSync(settings, "utf8")).dashboard.home.widgets.map((w: W) => w.id).join();
      const afterMove = file();
      const mixed = await call("handleHomeWidgetOrder", { order: ["t", "a", "b"] });
      out.push(
        assert(
          "★★② 섞인 배치에서 패널이 자기 것만 보내도 저장된다 — 입력창 위 항목은 제자리 · 자리를 섞은 순서는 409 로 거절",
          moved.status === 200 && afterMove === "b,t,a" && mixed.status === 409 && file() === "b,t,a",
          { moved, afterMove, mixed, 파일: file() },
        ),
      );
    } finally {
      await removePlugin(NAME); // 등록을 되돌린다 — 비활성 기록은 아래 설정 복원이 지운다
      if (saved === null) writeFileSync(settings, "{}\n", "utf8");
      else writeFileSync(settings, saved, "utf8");
    }

    // ── ③ 자리 가르기 · 빈 줄 · 서로 독립 ─────────────────────────────────────
    const none = await boot([P1]);
    const n0 = none.see();
    none.dash.run("widgetPanel.open()");
    await none.clock.advance(500);
    const n1 = none.see();
    out.push(
      assert(
        "★★③ 입력창 위에 놓은 것이 없으면 줄이 숨은 채 비어 있다 — 값 조회 0 · 기존 패널 위젯은 패널에만 뜬다",
        n0.숨김 && n0.입력창위 === "" && none.row.children.length === 0 && none.s.dataCalls === 0 && n1.패널 === "p1" && n1.숨김 && n1.구독["side/live"] === 1,
        { n0, n1 },
      ),
    );
    none.s.widgets = [P1, C1];
    await none.clock.advance(31_000);
    const n2 = none.see();
    out.push(
      assert(
        "③ 비서가 대화로 놓은 첫 위젯도 새로 고침 없이 30초 안에 뜬다 — 줄이 드러나고, 패널엔 섞이지 않는다",
        n2.입력창위 === "c1" && !n2.숨김 && n2.패널 === "p1" && n2.구독["probe/live"] === 1,
        n2,
      ),
    );

    const a = await boot([C1, P1, C2]);
    const a0 = a.see();
    const nodes = a.row.querySelectorAll(".wg-item");
    const plain = nodes.map((e) => e.dataset.size).join() === "small,wide" && a.row.querySelectorAll(".wg-handle").length === 0;
    a.dash.run("widgetPanel.open()"); await a.clock.advance(500);
    const a1 = a.see();
    a.dash.run("widgetPanel.close()"); await a.clock.advance(500);
    const a2 = a.see();
    out.push(
      assert(
        "★★③ 입력창 위는 페이지가 열리면 바로 뜨고, 패널을 여닫아도 그대로다 — 다시 마운트 0 · 구독 각 1 · 패널 것만 따로 붙고 떨어진다",
        a0.입력창위 === "c1,c2" && !a0.숨김 && a0.패널 === "" && a0.타이머 === 2 && plain &&
          a1.입력창위 === "c1,c2" && a1.패널 === "p1" && a1.타이머 === 3 && a1.구독["side/live"] === 1 &&
          a2.패널 === "" && a2.구독["side/live"] === 0 && a2.구독["probe/live"] === 1 && a2.구독["probe/value"] === 1 && a2.타이머 === 2 &&
          a.row.querySelectorAll(".wg-item").every((e, i) => e === nodes[i]),
        { a0, a1, a2, plain },
      ),
    );

    // ── ⑤ 숨은 탭 ─────────────────────────────────────────────────────────
    const hide = (v: boolean): void => {
      (a.dash.document as unknown as { hidden: boolean }).hidden = v;
      dispatch(a.dash.document, makeEvent("visibilitychange"));
    };
    hide(true);
    const before = a.s.layoutCalls + a.s.dataCalls;
    await a.clock.advance(11 * 60_000);
    const resting = a.s.layoutCalls + a.s.dataCalls - before;
    const restTimers = a.see().타이머;
    hide(false);
    await a.clock.advance(500);
    out.push(
      assert(
        "⑤ 숨은 탭에선 조회를 쉰다(11분 동안 0 · 타이머 0) — 다시 보이면 한 벌로 돌아온다",
        resting === 0 && restTimers === 0 && a.see().타이머 === 2 && a.s.layoutCalls + a.s.dataCalls - before === 2,
        { resting, restTimers, 복귀: a.see(), 요청: a.s.layoutCalls + a.s.dataCalls - before },
      ),
    );

    // ── ④ 제거 ────────────────────────────────────────────────────────────
    // 메뉴 «이 위젯 끄기» — 서버는 받았는데 그 뒤의 다시 읽기가 계속 실패한다.
    const off = async (x: Awaited<ReturnType<typeof boot>>, id: string): Promise<void> => {
      const t = x.row.querySelector('.wg-item[data-id="' + id + '"] .wg-body');
      if (t === null) return; // 이미 떨어졌다 — 아래 단언이 말한다
      t.dispatchEvent(makeEvent("contextmenu", { bubbles: true, target: t, clientX: 5, clientY: 5, preventDefault() {} }));
      await x.clock.advance(50);
      const item = x.dash.document.querySelectorAll('[role="menuitem"]').find((b) => b.textContent.includes(i18nForContext("wg.menu.off")));
      if (item === undefined) throw new Error("끄기 메뉴가 없다");
      item.dispatchEvent(makeEvent("click", { bubbles: true, target: item, preventDefault() {}, stopPropagation() {} }));
      await x.clock.advance(300);
    };
    a.s.postOk = false;
    a.s.fail = true; // 다시 읽기가 되살려 가리지 않게 — 거절됐으면 애초에 떼지 않아야 한다
    await off(a, "c2");
    const refused = a.see();
    a.s.postOk = true;
    await off(a, "c2");
    const r1 = a.see();
    const dataAt = a.s.dataCalls;
    await a.clock.advance(6 * 60_000);
    out.push(
      assert(
        "★★④ 서버가 거절하면 그대로 두고, 끄기가 받아들여지면 **다시 읽기가 실패해도** 그 위젯의 표시·구독·값 조회가 바로 사라진다 — 남은 위젯은 그대로",
        refused.입력창위 === "c1,c2" && same(a.s.posts, [{ id: "c2" }, { id: "c2" }]) &&
          r1.입력창위 === "c1" && !r1.숨김 && r1.구독["probe/value"] === 0 && r1.구독["probe/live"] === 1 && r1.타이머 === 1 && a.s.dataCalls === dataAt,
        { refused, r1, 보냄: a.s.posts, 값조회: a.s.dataCalls - dataAt },
      ),
    );
    // 마지막 하나 — 먼저 떠난 배치 응답(아직 그 위젯이 있다)이 제거 뒤에 도착한다.
    a.s.fail = false;
    let release: () => void = () => {};
    a.s.hold = new Promise<void>((r) => { release = r; });
    await a.clock.advance(31_000); // 옛 배치를 실은 응답이 붙잡혔다
    a.s.hold = null;
    a.s.fail = true; // 제거 뒤의 다시 읽기는 실패 — 옛 응답만 온다
    a.s.widgets = [P1];
    a.dash.run('window.composerWidgetsChanged((w) => w.type.startsWith("probe/"))'); // 플러그인 끄기·제거가 알리는 길
    await a.clock.advance(100);
    const g0 = a.see();
    release();
    await a.clock.advance(300);
    const g1 = a.see();
    out.push(
      assert(
        "★★④ 플러그인을 끄면 그 위젯이 바로 떨어져 줄이 숨고 구독 0 — 제거 전에 떠난 **옛 배치 응답**이 늦게 와도 되살아나지 않는다",
        [g0, g1].every((g) => g.입력창위 === "" && g.숨김 && g.구독["probe/live"] === 0 && g.구독["probe/value"] === 0),
        { g0, g1 },
      ),
    );
    a.s.fail = false;
    a.s.widgets = [C1, P1];
    a.dash.run("window.composerWidgetsChanged()"); // 다시 켰다
    await a.clock.advance(300);
    const back = a.see();
    out.push(
      assert(
        "④ 다시 켜면 바로 한 번 뜬다(구독 1) · 그동안 던진 것이 없다",
        back.입력창위 === "c1" && !back.숨김 && back.구독["probe/live"] === 1 && a.clock.errors.length === 0 && none.clock.errors.length === 0,
        { back, 예외: [...a.clock.errors, ...none.clock.errors] },
      ),
    );

    // ── ④ 늦은 **값** 응답 — 뺐다가 같은 위젯(같은 id·종류·설정)을 다시 놓은 뒤 옛 값이 온다 ─────────────────
    const v = await boot([C2]);
    let releaseData: () => void = () => {};
    v.s.holdData = new Promise<void>((r) => { releaseData = r; });
    await v.clock.advance(5 * 60_000); // 값 조회가 붙잡혔다
    const heldN = v.s.dataCalls;
    v.s.holdData = null;
    v.s.widgets = [];
    v.dash.run('window.composerWidgetsChanged((w) => w.type.startsWith("probe/"))');
    await v.clock.advance(100);
    v.s.widgets = [C2];
    v.dash.run("window.composerWidgetsChanged()");
    await v.clock.advance(300);
    const shown = (): string => v.row.querySelector(".wg-body")?.textContent ?? "";
    const fresh = shown();
    releaseData();
    await v.clock.advance(300);
    out.push(
      assert(
        "★④ 뺐다가 다시 놓은 위젯을 **빼기 전에 떠난 값 응답**이 덮지 않는다 — 새로 받은 값이 남고 구독은 1",
        fresh === "probe/value:" + v.s.dataCalls && v.s.dataCalls > heldN && shown() === fresh && v.see().구독["probe/value"] === 1,
        { 붙잡힌: heldN, 새값: fresh, 뒤: shown(), 구독: v.see().구독 },
      ),
    );

    // ── ⑥ 남는 높이만 쓴다 ──────────────────────────────────────────────────
    const low = await boot([C1]);
    const seen: unknown[] = [];
    /** 상한이 어디서 시작하든 한 번 알림으로 «나머지가 제 높이를 다 갖고 남는 만큼» 이 된다. */
    const settles = (phone: boolean, id: string, cases: Array<[room: number, others: number, widgets: number, want: number]>): boolean =>
      cases.every(([room, others, widgets, want]) =>
        ["", "0px", "128px"].every((from) => {
          low.row.style.maxHeight = from;
          const at = column(low, { phone, room, others, widgets });
          low.resized(id);
          const g = at(), bare = column(low, { phone, room, others, widgets: 0 })();
          seen.push({ room, others, widgets, from, ...g });
          return g.w === want && g.tabs === bare.tabs && g.bottom === bare.bottom && (!phone || want === 0 || g.top >= 96 - 46);
        }));
    const pc = settles(false, "chat", [[600, 200, 300, 128], [600, 200, 36, 36], [400, 260, 300, 75], [400, 320, 300, 15], [400, 335, 300, 0], [400, 370, 300, 0], [400, 420, 36, 0]]);
    out.push(
      assert("★★⑥ PC: 위젯 줄만 줄어 입력창 끝과 세션 탭 높이가 위젯이 없을 때와 같다 — 넉넉하면 내용만큼(최대 128px), 모자라면 0 까지, 탭이 이미 눌린 화면에서도", pc, seen.splice(0)),
      assert(
        "★★⑥ 모바일: 고정된 탭 아래까지만 쓴다 — 접기 버튼이 탭 밑으로 들어가지 않고, 입력창만으로 이미 넘치면 0",
        settles(true, "chat", [[800, 200, 300, 128], [480, 350, 300, 80], [360, 300, 36, 10], [360, 400, 300, 0]]),
        seen.splice(0),
      ),
      assert(
        "★⑥ 대화 칸·탭 크기가 바뀌거나 창 크기가 바뀌어도 다시 잰다 · 위젯이 없으면 재지 않고 상한을 비운다(여유 0 에서 끄고 창을 키운 뒤 다시 켜도 보인다)",
        settles(false, "stream", [[400, 260, 300, 75]]) && settles(false, "session-tabs", [[400, 260, 300, 75]]) &&
          ((): boolean => {
            low.row.style.maxHeight = "128px"; column(low, { phone: true, room: 480, others: 350, widgets: 300 }); low.dash.window._fire(makeEvent("resize"), "target");
            const onResize = low.row.style.maxHeight;
            (low.row as unknown as { hidden: boolean }).hidden = true; low.row.style.maxHeight = "7px"; low.resized("chat");
            seen.push({ onResize, 숨김: low.row.style.maxHeight });
            return onResize === "80px" && low.row.style.maxHeight === "";
          })(),
        seen.splice(0),
      ),
    );
    // 0 이 되면 자리가 정말 0 인가 — 바깥 여백이 줄에 있으면 높이 0 이어도 입력창을 그만큼 민다.
    const rule = (sel: string): string => dashSource("../app.css").split("\n").find((l) => l.trim().startsWith(sel + " {")) ?? "";
    out.push(
      assert(
        "★⑥ 줄 자체엔 여백·최소 높이가 없고(0 이면 정말 0) 안에서 민다 — 아래 여백은 위젯이 갖는다",
        !/margin|padding|min-height|(^|[^-])height:|row-gap/.test(rule(".chat-widgets")) && /gap:0 6px/.test(rule(".chat-widgets")) && /max-height:128px/.test(rule(".chat-widgets")) &&
          /overflow-y:auto/.test(rule(".chat-widgets")) && /margin-bottom:8px/.test(rule(".chat-widgets > .wg-item")),
        { 줄: rule(".chat-widgets"), 위젯: rule(".chat-widgets > .wg-item") },
      ),
    );
    return out;
  },
};
