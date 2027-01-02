/**
 * 회귀: **어댑터 배지의 이름·색을 어댑터마다, 칸마다 바꾸고 되돌린다** (2027-01-02, v0.97.0).
 *
 * 사용자 값은 홈 `theme.css` 의 선택 토큰(`--badge-<어댑터>-name`·`-color`)이고, 없거나 형식이 틀린 칸만 본체 기본값이다.
 * 지키는 것: 실시간 카드와 이력 카드가 같다 · 테마가 다시 읽히면 떼어 둔 카드까지 바뀐다 · 식별자와 모델 표시는 그대로다 · 어떤 색이든 읽힌다 ·
 *  테마 주석의 예시가 실제로 먹는다(비서가 보고 따라 적는 자리다).
 * 등급: **동작** — 제품 js 를 미니 DOM 에서 그대로 돌린다. 스타일시트 적용과 `load` 시점은 여기서 못 본다(격리 Chrome·WebKit 시험).
 */
import { readFileSync } from "node:fs";
import { bootDashboard, dispatch, jsonResponse, makeClock, makeEvent, type MElement } from "./_mini-dom.js";
import { assert, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";

type Look = { text: string; id: string; title: string; cls: string; bg: string; ink: string; caps: string; model: string };

/** WCAG 대비 — 제품의 계산을 빌리지 않는다. */
const lum = (hex: string): number => {
  const f = (i: number): number => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(1) + 0.7152 * f(3) + 0.0722 * f(5);
};
const contrast = (a: string, b: string): number => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number]; return (x + 0.05) / (y + 0.05); };

export const check: RegressionCheck = {
  name: "adapter-badge-personalization",
  guards: "배지 이름·색이 실시간과 이력에서 갈리거나, 틀린 칸 하나가 다른 칸·다른 어댑터까지 바꾸거나, 되돌려도 남거나, 고른 색에서 글자가 안 읽히는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    let css: Record<string, string> = {};
    const clock = makeClock();
    const dash = bootDashboard({
      clock, i18n: i18nForContext, allIds: true, upTo: "sse.js", fetch: async () => jsonResponse({}, 404),
      extra: { getComputedStyle: () => ({ getPropertyValue: (k: string) => css[k] ?? "" }) },
    });
    let n = 0;
    const read = (box: string): Look =>
      dash.run(`(() => { const b = ${box}, e = b.querySelector(".act-badge"), m = b.querySelector(".turn-model"); return { text: e.textContent, id: e.dataset.adapter, title: e.title || "", cls: e.className, bg: e.style.background || "", ink: e.style.color || "", caps: e.style.textTransform || "", model: m.textContent }; })()`) as Look;
    /** 같은 활동을 실시간과 이력으로 그린다. */
    const draw = (adapter: string): { live: Look; hist: Look; key: string } => {
      n += 1;
      const key = `dashboard:b${n}`;
      const act = JSON.stringify({ ts: n, threadKey: key, adapter, model: "gpt-x", seq: 0, kind: "tool", label: "Read", detail: "" });
      dash.run(`renderActivity(${act}, ${n})`);
      return { live: read(`cardByThread.get("${key}").group`), hist: read(`buildHistoryTurnEl([${act}])`), key };
    };
    const reload = (id = "user-theme"): void => { dispatch(dash.document.getElementById(id) as MElement, makeEvent("load")); };
    const same = (a: Look, b: Look): boolean => JSON.stringify(a) === JSON.stringify(b);

    const codex0 = draw("codex"), ext0 = draw("plugin:antigravity");
    out.push(assert("★설정이 없으면 내장은 지금 그대로, 외부 실행기는 `plugin:` 을 뗀 이름과 테마 기본색 — 식별자는 남는다",
      codex0.live.text === "codex" && codex0.live.cls === "act-badge act-codex" && codex0.live.bg === "" && codex0.live.title === "" && codex0.live.caps === "" &&
        ext0.live.text === "antigravity" && ext0.live.cls === "act-badge act-other" && ext0.live.bg === "" && ext0.live.id === "plugin:antigravity" && ext0.live.title === "plugin:antigravity" &&
        same(codex0.live, codex0.hist) && same(ext0.live, ext0.hist), { codex0, ext0 }));

    css = { "--badge-codex-name": '"GPT <b>작업</b>"', "--badge-plugin-antigravity-color": "#FFEE00" };
    reload();
    const live = (key: string): Look => read(`cardByThread.get("${key}").group`);
    const codex1 = live(codex0.key), ext1 = live(ext0.key), codexNew = draw("codex"), extNew = draw("plugin:antigravity"), claude1 = draw("claude");
    out.push(assert("★★테마가 다시 읽히면 이미 그린 배지도 바뀐다 — 이름과 색은 따로, 안 적은 어댑터는 그대로, 실시간과 이력이 같다",
      codex1.text === "GPT <b>작업</b>" && codex1.bg === "" && codex1.ink === "" && codex1.caps === "none" && codex1.id === "codex" && codex1.title === "codex" &&
        ext1.text === "antigravity" && ext1.bg === "#FFEE00" && ext1.ink === "black" &&
        same(codexNew.live, codex1) && same(codexNew.hist, codex1) && same(extNew.live, ext1) && same(extNew.hist, ext1) &&
        claude1.live.text === "claude" && claude1.live.bg === "" && dash.run(`cardByThread.get("${codex0.key}").group.querySelectorAll(".act-badge b").length`) === 0,
      { codex1, ext1, codexNew, extNew, claude1 }));
    out.push(assert("★실제 모델 표시와 저장된 활동은 바뀌지 않는다",
      codex0.live.model !== "" && codex1.model === codex0.live.model && dash.run(`activityByStep.get(stepKey("${codex0.key}", 0)).adapter`) === "codex", { before: codex0.live.model, after: codex1.model }));

    // 화면 밖으로 떼어 둔 카드 — 가상화는 노드를 DOM 에서 빼고 `vtItems` 로만 든다.
    dash.run(`cardByThread.get("${codex0.key}").group.remove()`);
    css = { "--badge-codex-color": "#102030" };
    reload("theme-preset");
    const off = live(codex0.key), extBack = live(ext0.key);
    out.push(assert("★★줄을 지우면 그 칸만 기본값으로 돌아온다 — 떼어 둔 카드와 테마 전환에서도",
      off.text === "codex" && off.caps === "" && off.bg === "#102030" && off.ink === "white" && extBack.bg === "" && extBack.ink === "" && extBack.text === "antigravity", { off, extBack }));

    const bad: Record<string, string> = {};
    for (const [label, name, color] of [
      ["빈 이름·이름 색", '""', "red"], ["25자·짧은 색", `"${"가".repeat(25)}"`, "#fff"], ["역슬래시·투명 색", '"a\\0000b"', "#11223344"],
      ["방향 바꾸기·함수", '"a‮b"', "url(x)"], ["줄바꿈·뒤에 덧붙임", '"a\nb"', "#112233;x"],
      ["따옴표 없음·따옴표 두른 색", "GPT", '"#112233"'], ["글 두 개·세 자리 둘", '"첫째" "둘째"', "#fff #fff"], ["안 보이는 글자·짝 안 맞음", '"\u200b"', "'#112233"],
    ] as const) {
      css = { "--badge-codex-name": name, "--badge-codex-color": "#123456" }; reload();
      const a = live(codex0.key);
      css = { "--badge-codex-name": '"좋은 이름"', "--badge-codex-color": color }; reload();
      const b = live(codex0.key);
      if (a.text !== "codex" || a.bg !== "#123456") bad[label + "(이름)"] = JSON.stringify(a);
      if (b.text !== "좋은 이름" || b.bg !== "" || b.ink !== "") bad[label + "(색)"] = JSON.stringify(b);
    }
    out.push(assert("★형식이 틀린 칸만 버리고 옆 칸은 산다", Object.keys(bad).length === 0, bad));
    const kept: string[] = [];
    for (const [raw, want] of [['"👩‍💻; } </style>"', "👩‍💻; } </style>"], [`'한 "GPT"'`, '한 "GPT"'], [`"${"가".repeat(24)}"`, "가".repeat(24)]] as const) {
      css = { "--badge-codex-name": raw }; reload();
      if (live(codex0.key).text !== want) kept.push(`${raw} → ${live(codex0.key).text}`);
    }
    out.push(assert("특수문자는 적은 글자 그대로 보인다", kept.length === 0, kept));

    css = {
      "--badge-plugin-x-name": '"엑스"', "--badge-plugin-x-name-name": '"엑스네임"', "--badge-codex-name": '"내장"', "--badge-plugin-codex-name": '"외부"',
    };
    reload();
    const ids = ["plugin:x", "plugin:x-name", "codex", "plugin:codex"].map((a) => draw(a).live.text);
    out.push(assert("이름이 비슷한 플러그인·내장과 같은 이름의 플러그인이 서로의 값을 안 쓴다", JSON.stringify(ids) === JSON.stringify(["엑스", "엑스네임", "내장", "외부"]), ids));

    let worst = { hex: "", ratio: 99 };
    for (let r = 0; r < 256; r += 17) for (let g = 0; g < 256; g += 17) for (let b = 0; b < 256; b += 17) {
      const hex = "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
      const ratio = contrast(hex, dash.run(`inkOn("${hex}")`) === "black" ? "#000000" : "#ffffff");
      if (ratio < worst.ratio) worst = { hex, ratio };
    }
    out.push(assert("★★어떤 색을 골라도 글자 대비가 4.5:1 이상이다(4,096색)", worst.ratio >= 4.5, worst));

    // 비서가 보고 따라 적는 예시 — 글자가 낡으면 적은 값이 조용히 안 먹는다.
    const guide = readFileSync(new URL("../../../themes/dark.css", import.meta.url), "utf8");
    css = Object.fromEntries([...guide.matchAll(/(--badge-[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!]));
    reload();
    const g1 = draw("codex").live, g2 = draw("plugin:antigravity").live;
    out.push(assert("★테마 주석의 예시를 그대로 적으면 먹는다", g1.text === "GPT" && g1.bg === "#7c3aed" && g2.text === "Gemini" && guide.includes("<home>/theme.css"), { css, g1, g2 }));
    out.push(assert("화면 오류 없음", clock.errors.length === 0, clock.errors));
    return out;
  },
};
