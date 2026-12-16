/**
 * 회귀: **테마 토큰 층이 새지 않는다** (2026-08-24, Appearance Phase 1).
 *
 * 대시보드 색·폰트를 사용자가 고를 수 있게 하려면 값이 **한 곳(`:root`)에서** 나와야 한다.
 * 그런데 실측해보니 토큰 21개·`var()` 686회가 이미 있는데도 **하드코딩이 340곳**(hex 83 +
 * rgba 257) 있었다. 그 상태에서 테마를 붙이면 "바꿨는데 여기저기 옛 색이 남는" 반쪽이 된다.
 *
 * ★그리고 **`px` 폰트 크기 위에서는 Font Scale 이 원리적으로 안 움직인다.** 286곳이 전부
 *  `px` 였고 `rem` 은 0이었다. `html { font-size: calc(16px * var(--font-scale)) }` 를 세우고
 *  `rem` 으로 옮겼다 — 19종이 전부 16으로 나누어떨어져 배율 1에서 오차가 **0**이다.
 *
 * ★이 검사가 지키는 것은 미관이 아니라 **기능의 도달 범위**다. 리터럴이 하나 늘면 그 자리는
 *  테마·폰트 설정이 **영영 안 닿는 자리**가 되고, 그건 화면을 봐야만 드러난다(그래서 조용하다).
 *
 * ★등급: **값 검사**(소스 파싱). 문자열 존재가 아니라 CSS 값을 뽑아 세므로 동의어로 못
 *  피한다 — `#f87171` 를 `rgb(248,113,113)` 로 써도 똑같이 걸린다. 다만 **캐스케이드는 못
 *  본다**(어느 규칙이 이기는지). 그 축은 헤드리스 프로브가 본다
 *  (`_workspace/_theme_token_equiv_cdp.mjs` — before/after 계산값 전수 대조).
 */
import { readdir, readFile } from "node:fs/promises";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

/**
 * JS 가 `setProperty` 로 넣는 레이아웃 변수 — `:root` 에 없는 게 정상이다.
 * ★손으로 적지 않고 **대시보드 JS 에서 뽑는다** (2026-09-25). 종전엔 이름 두 개를 여기 적어 두어,
 *  세 번째(`--tabs-inset`)를 JS 에 넣자 이 검사가 «죽은 참조» 로 빨개졌다 — 정의는 있는데 목록이 낡은 것.
 */
const jsSetVars = async (): Promise<Set<string>> => {
  const dir = new URL("../../../packages/dashboard/js/", import.meta.url);
  const out = new Set<string>();
  for (const f of await readdir(dir)) {
    if (!f.endsWith(".js")) continue;
    const src = await readFile(new URL(f, dir), "utf8");
    for (const m of src.matchAll(/setProperty\(\s*["']--([a-z0-9-]+)["']/g)) out.add(m[1]!);
    // 패널 폭 손잡이(`side-panels.js attachPanelResize`)는 변수 이름을 인자로 받아 거기서 setProperty 한다 — 넘기는 자리의 리터럴을 센다.
    for (const m of src.matchAll(/cssVar:\s*["']--([a-z0-9-]+)["']/g)) out.add(m[1]!);
  }
  return out;
};

const run = async (): Promise<Assertion[]> => {
  let css: string;
  try {
    css = await readFile(new URL("../../../packages/dashboard/app.css", import.meta.url), "utf8");
    // ★**주석을 여기서 걷는다** (2026-09-09). 이 검사가 지키는 성질은 «테마를 바꿔도 안
    //  바뀌는 자리가 생기지 않는가» 인데 **주석 속 색은 아무것도 칠하지 않는다.** 실측
    //  기록(브라우저 기본 버튼 색)을 주석에 남기자 빨개졌다 — 옳은 기록을 위반으로 세는
    //  게이트는 그 기록을 지우게 만든다.
    // ★**로드 직후**여야 한다: 아래 `:root` 블록 위치를 `index` 로 잘라내므로, 나중에
    //  걷으면 인덱스가 어긋나 팔레트 블록을 못 빼고 정의 리터럴 21개가 «누수» 로 잡힌다
    //  (첫 판이 그랬다 — 고치려다 검사를 거짓 빨강으로 만들 뻔했다).
    css = css.replace(/\/\*[\s\S]*?\*\//g, "");
  } catch {
    return [assert("app.css 없음(배포 레포 아님)", true, "건너뜀")];
  }
  const out: Assertion[] = [];
  const rootBlock = /:root\s*\{([^}]*)\}/.exec(css);
  if (rootBlock === null) {
    return [assert("★`:root` 토큰 블록이 있다", false, "사라졌다 — 테마 축 자체가 없다")];
  }
  // ★토큰 **정의 블록**은 이제 둘이다 — 다크 `:root` 와 라이트 `:root[data-theme="light"]`
  //  (2026-08-26 라이트 스킴). 정의는 리터럴이어야 하므로 둘 다 누수 계산에서 뺀다.
  //  ★"밖" 의 뜻은 *어느 팔레트 블록에도 안 속한 자리* 다 — 라이트를 빼먹으면 라이트 블록의
  //  45개 리터럴이 전부 "누수" 로 잡혀 검사가 거짓 빨간불이 된다(실제로 그렇게 걸렸다).
  const lightBlock = /:root\[data-theme="light"\]\s*\{([^}]*)\}/.exec(css);
  const cut = [rootBlock, lightBlock]
    .filter((b): b is RegExpExecArray => b !== null)
    .sort((a, b) => b.index - a.index);
  let body = css;
  for (const b of cut) body = body.slice(0, b.index) + body.slice(b.index + b[0].length);

  // ── ① 색 리터럴 0 ─────────────────────────────────────────────────────────
  const hexes = body.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
  const rgbs = (body.match(/rgba?\([^)]*\)/g) ?? []).filter((v) => !v.includes("var("));
  out.push(
    assert(
      "★`:root` 밖에 색 리터럴이 없다(테마를 바꿔도 안 바뀌는 자리가 생기지 않게)",
      hexes.length === 0 && rgbs.length === 0,
      hexes.length === 0 && rgbs.length === 0
        ? "hex 0 · rgb 0"
        : `★hex ${hexes.length}(${[...new Set(hexes)].slice(0, 5).join(",")}) · rgb ${rgbs.length}(${[...new Set(rgbs)].slice(0, 3).join(",")})`,
    ),
  );

  // ── ② 폰트 축 ─────────────────────────────────────────────────────────────
  const pxFont = body.match(/font-size\s*:\s*[0-9.]+px/g) ?? [];
  const litFam = (body.match(/font-family\s*:\s*([^;}]+)/g) ?? []).filter(
    (v) => !v.includes("var(") && !/:\s*inherit\s*$/.test(v),
  );
  out.push(
    assert(
      "★폰트 크기가 `px` 가 아니다(배율이 안 먹는 자리를 만들지 않게)",
      pxFont.length === 0,
      pxFont.length === 0 ? "px 0" : `★${pxFont.length}곳: ${pxFont.slice(0, 4).join(", ")}`,
    ),
    assert(
      "★`font-family` 리터럴이 없다(UI/Mono 폰트 교체가 안 닿는 자리를 만들지 않게)",
      litFam.length === 0,
      litFam.length === 0 ? "리터럴 0" : `★${litFam.length}곳: ${litFam.slice(0, 2).join(" | ")}`,
    ),
    assert(
      "★배율 축이 실제로 서 있다(`html` 이 `--font-scale` 을 쓴다)",
      /html\s*\{[^}]*font-size\s*:\s*calc\([^)]*--font-scale/.test(css),
      /--font-scale/.test(rootBlock[1] ?? "") ? "html + :root 확인" : "★축이 없다",
    ),
  );

  // 표준 16px·확대 시 루트에 비례, 터치 입력은 축소해도 16px 이상.
  out.push(assert("대기열 본문·이동 손잡이·터치 편집의 배율과 최소 크기",
    /#next-list\s*\{[^{}]*font-size:\s*0?\.875rem;/.test(css) &&
    /#next-list \.next-grip\s*\{[^{}]*font-size:\s*1\.125rem;/.test(css) &&
    /@media \(pointer:coarse\)\s*\{[^@]*?\.next-editor textarea\s*\{\s*font-size:\s*max\(16px,\s*1rem\);/.test(css),
    "14/18/16 @ 1× · 21/27/24 @ 1.5×"));

  // ── ③ 모든 `var()` 가 실제로 정의돼 있다 ──────────────────────────────────
  //  ★죽은 참조는 **선언을 통째로 무효**로 만드는데 화면엔 조용히 상속으로 나온다.
  //   실제로 `var(--font)`·`var(--muted)` 둘이 그렇게 살아 있었다(2026-08-24 발견).
  const defined = new Set([...(rootBlock[1] ?? "").matchAll(/--([a-z0-9-]+)\s*:/g)].map((m) => m[1]!));
  const used = new Set([...css.matchAll(/var\(\s*--([a-z0-9-]+)/g)].map((m) => m[1]!));
  const JS_SET = await jsSetVars();
  // 입력 지표는 기본 #chat-form에서 선언하고 그 안에서만 상속한다. 미디어 전용 선언은 제외.
  const local = new Set<string>();
  let depth = 0, formRule = false;
  for (const m of css.matchAll(/([^{}]*)([{}])/g)) {
    if (depth === 1 && m[2] === "}" && formRule) {
      for (const decl of m[1]!.matchAll(/--([a-z0-9-]+)\s*:/g)) local.add(decl[1]!);
    }
    if (depth === 0) formRule = m[1]!.trim() === "#chat-form";
    depth += m[2] === "{" ? 1 : -1;
  }
  const html = await readFile(new URL("../../../packages/dashboard/index.html", import.meta.url), "utf8");
  const formHtml = /<form id="chat-form"[\s\S]*?<\/form>/.exec(html)?.[0] ?? "";
  const wraps = html.match(/class="grow-wrap"/g)?.length === 1 && formHtml.includes('class="grow-wrap"');
  const dead = new Set<string>();
  for (const [, selectors, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const inside = selectors!.split(",").every(s => /^#chat-form(?: > (?:select|button))?$/.test(s.trim()) ||
      (wraps && /^\.grow-wrap(?: > #chat-(?:input|ghost)|::after)$/.test(s.trim())));
    for (const [, v] of declarations!.matchAll(/var\(\s*--([a-z0-9-]+)/g)) {
      if (!defined.has(v!) && !JS_SET.has(v!) && !(inside && local.has(v!))) dead.add(v!);
    }
  }
  out.push(
    assert(
      "★죽은 `var()` 참조가 없다(폴백 없는 미정의 = 그 선언이 통째로 무시된다)",
      dead.size === 0,
      dead.size === 0 ? `정의 ${defined.size} · 사용 ${used.size}` : `★미정의: ${[...dead].join(", ")}`,
    ),
  );

  // ── ④ 토큰이 실제로 쓰인다(가짜 통과 방지) ────────────────────────────────
  const varUses = (css.match(/var\(--/g) ?? []).length;
  out.push(
    assert(
      "토큰 층이 실제로 쓰인다(리터럴 0 이 '규칙이 없어서' 인 상태를 배제)",
      defined.size >= 40 && varUses >= 500,
      `토큰 ${defined.size}개 · var() ${varUses}회`,
    ),
  );
  return out;
};

export const check: RegressionCheck = {
  name: "dashboard-theme-tokens",
  guards:
    "테마·폰트 설정이 안 닿는 자리가 생기던 것 — 색 리터럴 340곳·px 폰트 286곳이 토큰 층을 우회했고, 그 상태에선 Font Scale 이 원리적으로 안 움직인다",
  run,
};
export default check;
