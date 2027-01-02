/**
 * 회귀: **작업 카드(매니저·서브에이전트)의 ⋯ 는 카드 오른쪽 위에 고정이다** (2027-01-02, 로드맵 «작업 카드 옵션 버튼 위치»).
 *
 * 종전엔 줄바꿈되는 머리줄의 맨 끝 조각이라 모델·상태 길이와 패널 폭에 따라 둘째·셋째 줄 어딘가로 옮겨 다녔다.
 *
 * 등급: **배선** — 실제 카드의 부모·자식 관계와, 그 자리를 정하는 CSS 선언. 미니 DOM 엔 레이아웃이 없어 실제 좌표(여백 일정·
 *  제목과 안 겹침·눌림)는 헤드리스로 쟀다: `docs/decisions/2027-01-02-v097-card-menu.md`.
 */
import { readFileSync } from "node:fs";
import { bootDashboard, jsonResponse, makeClock, type MElement } from "./_mini-dom.js";
import { assert, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";

const CSS = readFileSync(new URL("../../../packages/dashboard/app.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** 이 선택자를 (쉼표 목록 포함) 그대로 쓰는 모든 규칙의 선언을 적힌 순서로 겹친 값. */
const declared = (selector: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!m[1]!.split(",").some((s) => s.trim() === selector)) continue;
    for (const d of m[2]!.split(";")) {
      const at = d.indexOf(":");
      if (at > 0) out[d.slice(0, at).trim()] = d.slice(at + 1).trim();
    }
  }
  return out;
};

export const check: RegressionCheck = {
  name: "bg-job-menu-stays-top-right",
  guards: "작업 카드의 ⋯ 가 모델·상태 줄바꿈과 패널 폭에 따라 옮겨 다니던 것 · 고정한 ⋯ 가 긴 제목을 덮는 것",
  run: async (): Promise<Assertion[]> => {
    const clock = makeClock();
    const dash = bootDashboard({ clock, i18n: i18nForContext, upTo: "virtualization.js", allIds: true, fetch: async () => jsonResponse({}, 404) });
    dash.run('ensureJobCard("m1", { threadKey: "dashboard:default", label: "매니저" }); ensureJobCard("a1", { threadKey: "worker:m1", kind: "agent", agentName: "code-review" })');
    const placed = ["m1", "a1"].map((id) => {
      const card = dash.run(`jobCards.get(${JSON.stringify(id)}).el`) as MElement;
      const kebabs = card.querySelectorAll(".cm-kebab");
      const head = kebabs[0]?.parentElement;
      return { id, count: kebabs.length, inHead: head?.classList.contains("bg-job-top") === true, headFirst: card.children[0] === head, labelInHead: head?.querySelector(".bg-job-label") != null };
    });
    const head = declared(".bg-job-top"), kebab = declared(".bg-job-top > .cm-kebab"), label = declared(".bg-job-label");
    return [
      assert(
        "매니저·서브에이전트 카드 모두 ⋯ 하나가 카드 첫 줄(머리줄)에 이름과 함께 있다",
        placed.every((p) => p.count === 1 && p.inHead && p.headFirst && p.labelInHead),
        placed,
      ),
      assert(
        "★⋯ 는 줄바꿈 흐름에서 빠져 머리줄 오른쪽 위에 붙는다",
        head.position === "relative" && kebab.position === "absolute" && kebab.top === "0" && kebab.right === "0",
        { head: head.position, kebab },
      ),
      assert(
        "★이름은 제 줄을 다 쓰고 ⋯ 자리를 오른쪽에 비워 둔다(글자 크기 설정을 따라가는 rem)",
        label["flex-basis"] === "100%" && /^[\d.]+rem$/.test(label["padding-right"] ?? "") && parseFloat(label["padding-right"]!) >= 2,
        { basis: label["flex-basis"], room: label["padding-right"] },
      ),
      assert("그 과정에 던진 것이 없다", clock.errors.length === 0, clock.errors.join(" | ") || "예외 0"),
    ];
  },
};
