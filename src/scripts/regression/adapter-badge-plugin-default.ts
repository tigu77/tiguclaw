/**
 * 회귀: **플러그인이 정한 배지 이름·색은 사용자 값 다음, 본체 기본값 앞이다 — 칸마다** (2027-01-02, v0.97.0).
 *
 * 매니페스트 `tiguclaw.badge` → 플러그인 목록 응답의 `meta.badge` → 대시보드. 목록은 화면이 원래 받던 것이라 요청이 늘지 않는다.
 * 등급: **동작** — 읽기는 실제 함수, 화면은 제품 js 를 미니 DOM 에서 그대로 돌린다.
 */
import { readPluginMeta } from "../../core/plugins/loader.js";
import { bootDashboard, dispatch, jsonResponse, makeClock, makeEvent, type MElement } from "./_mini-dom.js";
import { assert, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "adapter-badge-plugin-default",
  guards: "플러그인 기본값이 사용자 값을 이기거나, 한 칸만 정했는데 다른 칸까지 바뀌거나, 다른 플러그인·내장의 배지를 바꾸는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const meta = (badge: unknown): unknown => readPluginMeta({ tiguclaw: { badge } }).badge;
    const metas = [meta({ name: "Gemini", color: "#1a53a8", x: 1 }), meta({ color: "#1a53a8", name: 3 }), ...[undefined, null, "x", [], {}].map(meta)];
    out.push(assert("매니페스트에서 글자인 칸만 읽고, 없거나 모양이 다르면 배지 기본값이 없다",
      JSON.stringify(metas) === JSON.stringify([{ name: "Gemini", color: "#1a53a8" }, { color: "#1a53a8" }, undefined, undefined, undefined, undefined, undefined]), metas));

    let css: Record<string, string> = {};
    let items: unknown[] = [];
    const clock = makeClock();
    const urls: string[] = [];
    const dash = bootDashboard({
      clock, i18n: i18nForContext, allIds: true, upTo: "sse.js",
      fetch: async (url: string) => { urls.push(url); return url.startsWith("/api/plugins") ? jsonResponse({ items }) : jsonResponse({}, 404); },
      extra: { getComputedStyle: () => ({ getPropertyValue: (k: string) => css[k] ?? "" }) },
    });
    ["plugin:antigravity", "plugin:other", "codex"].forEach((a, i) =>
      dash.run(`renderActivity(${JSON.stringify({ ts: i + 1, threadKey: "dashboard:" + a, adapter: a, model: "m", seq: 0, kind: "tool", label: "Read", detail: "" })}, ${i + 1})`));
    const see = (): string => (dash.run(`["plugin:antigravity", "plugin:other", "codex"].map((a) => { const e = cardByThread.get("dashboard:" + a).group.querySelector(".act-badge"); return e.textContent + "|" + (e.style.background || "") + "|" + (e.style.color || ""); })`) as string[]).join(" / ");
    const poll = async (next: unknown[]): Promise<string> => { items = next; dash.run("fetchPluginCount()"); await clock.advance(5); return see(); };
    const G = { name: "antigravity", meta: { badge: { name: "Gemini", color: "#1a53a8" } } };
    const before = see();
    urls.length = 0; // 부팅이 부른 것은 뺀다
    const both = await poll([G, { name: "other", meta: {} }, { name: "codex", meta: { badge: { name: "가로채기" } } }, { name: "old" }]);
    css = { "--badge-plugin-antigravity-name": '"내 제미나이"' };
    dispatch(dash.document.getElementById("user-theme") as MElement, makeEvent("load"));
    const userName = see();
    css = { "--badge-plugin-antigravity-color": "#FFFFFF", "--badge-plugin-antigravity-name": "따옴표 없음" };
    dispatch(dash.document.getElementById("user-theme") as MElement, makeEvent("load"));
    const userColor = see();
    css = {};
    dispatch(dash.document.getElementById("user-theme") as MElement, makeEvent("load"));
    const back = see();
    const badDefault = await poll([{ name: "antigravity", meta: { badge: { name: "가".repeat(25), color: "blue" } } }]);
    const gone = await poll([]);
    const rest = " / other|| / codex||";
    out.push(assert("★★칸마다 사용자 → 플러그인 → 본체 — 이미 그린 배지도 목록이 오면 바뀌고, 사용자 줄을 지우면 플러그인 값으로 돌아온다",
      before === "antigravity||" + rest && both === "Gemini|#1a53a8|white" + rest && userName === "내 제미나이|#1a53a8|white" + rest &&
        userColor === "Gemini|#FFFFFF|black" + rest && back === both, { before, both, userName, userColor, back }));
    out.push(assert("★플러그인 값도 같은 형식만 받고, 플러그인이 사라지면 본체 기본값이다", badDefault === before && gone === before, { badDefault, gone }));
    out.push(assert("같은 목록이면 다시 칠하지 않는다 · 새 요청 경로가 없다",
      await (async () => {
        await poll([G]);
        dash.run(`cardByThread.get("dashboard:plugin:antigravity").group.querySelector(".act-badge").textContent = "표식"`);
        return (await poll([G])).startsWith("표식|");
      })() && urls.every((u) => u === "/api/plugins" || u === "/api/channels") && clock.errors.length === 0, { urls: [...new Set(urls)], errors: clock.errors }));
    return out;
  },
};
