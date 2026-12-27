/**
 * 회귀: **모델의 추론 강도를 모든 화면이 같은 순서로 보인다** (2026-12-27, v0.95.0 ⑤).
 *
 * 요청(정태님): «모르면 기본 추론 강도로 나오면 되고 알게 되거나 미리 알거나 알면 그걸 보여주면 좋지 않을까».
 * 종전: Claude 는 실제 강도를 받을 수 있는데 늘 «강도 기본» 이었고, 대시보드 프로필은 직접 정한 강도만 그려 목록이 아는 값도 숨겼다.
 * 지키는 것: 정한 강도 → 실행이 알려 준 실제 강도(모델별 기억) → 목록의 기본 → «강도 기본». ★표시만이다 — 기억·표식은 요청에 싣지 않는다.
 * 등급: **실행** — 어댑터 셋·목록 갱신·재시작·프로필 응답은 자식 프로세스, 글자 화면(`/models`)과 대시보드 카드는 실제 함수.
 */
import { renderModelProfiles } from "../../core/entry/models-command.js";
import { bootDashboard, jsonResponse, makeClock, type MElement } from "./_mini-dom.js";
import { runChildChecks } from "./_child-checks.js";
import { assert, assertIsolated, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "model-effort-display",
  guards: "Claude 의 실제 강도를 받을 수 있는데 늘 «강도 기본» 이고 대시보드 프로필은 직접 정한 강도만 보이던 것 — 그리고 고치면서 기억한 값이 요청에 실리거나 사용자가 정한 값을 모델의 기본으로 적는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = runChildChecks(new URL("./_model-effort-display-child.ts", import.meta.url));

    const caps: Record<string, { reasoning: string; reasoningFrom: "설정" | "실행" | "모델기본" }> = {
      "a:set": { reasoning: "xhigh", reasoningFrom: "설정" },
      "a:run": { reasoning: "high", reasoningFrom: "실행" },
      "a:list": { reasoning: "low", reasoningFrom: "모델기본" },
    };
    const text = renderModelProfiles({ p: { pool: [{ spec: "a:own", reasoning: "max" }, { spec: "a:set" }, { spec: "a:run" }, { spec: "a:list" }, { spec: "a:none" }] } } as never, null, "p", {}, false, (s) => caps[s], undefined);
    out.push(assert("★`/models`: 정한 값·설정·최근 실행·모델 목록을 출처와 함께, 모르면 «강도 기본» 으로 적는다",
      ["`a:own`(effort max·this profile)", "`a:set`(effort xhigh·settings)", "`a:run`(effort high·latest run)", "`a:list`(effort low·model default)", "`a:none`(effort default)"].every((x) => text.includes(x)),
      text.split("\n").find((l) => l.includes("pool:"))));

    const clock = makeClock();
    let pool: unknown[] = [{ spec: "a:own", reasoning: "max" }, { spec: "a:set", shownReasoning: "xhigh", shownReasoningFrom: "settings" }, { spec: "a:run" }, { spec: "a:list", shownReasoning: "low", shownReasoningFrom: "catalog" }, "a:old"];
    const dash = bootDashboard({
      clock, i18n: i18nForContext, stubs: "const setChatPanel = () => {};",
      fetch: async (url: string) => (url.startsWith("/api/model-profiles") ? jsonResponse({ profiles: [{ name: "p", isDefault: true, pool }] }) : jsonResponse({}, 404)),
    });
    const root = dash.document.getElementById("detail-panel") as MElement;
    const badges = async (): Promise<Array<[string, string]>> => {
      dash.run("fetchModelProfiles()");
      await clock.advance(5);
      return root.querySelectorAll(".model-spec-reasoning").map((e) => [e.textContent ?? "", e.title ?? ""] as [string, string]);
    };
    dash.run("showModels()");
    const before = await badges();
    pool = pool.map((e) => ((e as { spec?: string }).spec === "a:run" ? { spec: "a:run", shownReasoning: "high", shownReasoningFrom: "run" } : e));
    const after = await badges();
    const def = i18nForContext("models.effort.default");
    const badge = (v: string): string => i18nForContext("models.effort.badge", { v });
    out.push(assert("★★대시보드 프로필: 모델마다 강도 배지가 항상 있다 — 정한 값·서버가 준 값, 모르면 «강도 기본»",
      JSON.stringify(before.map((b) => b[0])) === JSON.stringify([badge("max"), badge("xhigh"), def, badge("low"), def]) && clock.errors.length === 0, { before, errors: clock.errors }));
    out.push(assert("★실행이 값을 알려 준 뒤 다음 폴링이 그 값으로 다시 그린다 · 툴팁이 출처를 말한다",
      after[2]?.[0] === badge("high") &&
        JSON.stringify(after.map((b) => b[1])) === JSON.stringify(["models.effort.hint", "models.effort.fromSettings", "models.effort.fromRun", "models.effort.fromCatalog", "tok.effort.default"].map((k) => i18nForContext(k))), after));
    return out;
  },
};
