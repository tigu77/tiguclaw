/**
 * 회귀: `update_todos` 가 **네 실행 경로가 실제로 모델에 보내는 도구 정의**에 공통 정의 그대로 실린다 (2026-12-13 v0.91.0 후보 — 인계 §1).
 *
 * ★공통 정의(`todo-mcp.ts`)의 설명이 세 역할이 모든 경로에서 똑같이 받는 할 일 안내다. 어느 경로·역할이 그 도구를 조립에서 빼거나 다른 설명으로 바꾸면 그 모델엔
 *  안내가 없다. 그래서 소스 표현이 아니라 **조립 경계**를 본다: Claude 가짜 query 의 등록 도구(안 접힘 표식·SDK 할 일 도구 차단과 한 쌍), Codex 가짜
 *  `/responses` 본문, OpenAI SDK 회귀 모델 입력, 외부 실행기(Gemini)의 MCP 다리 — 메인·매니저·서브에이전트 턴 각각(2027-01-02 v0.97.0 후보).
 *  설명의 문구 계약은 `sdk-tool-unified` 가 본다. ★문구가 실린다는 것은 모델이 그대로 쓴다는 증명이 아니다(작성·갱신 행동은 미확인).
 * 등급: 동작(경로별 자식 프로세스 — 실모델·네트워크 0).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PATHS = ["claude", "codex", "openai", "executor"] as const;
type Turn = { role: string; text?: string; n: number; same: boolean; told: boolean; sentLen: number; cards: string[]; alwaysLoad?: boolean; sdkTodoBlocked?: boolean; err?: string };
type Run = { desc?: string; out?: Turn[]; jobTodos?: Record<string, string>; bare?: Turn[]; err?: string };

export const check: RegressionCheck = {
  name: "todo-tool-same-in-adapters",
  guards: "계획 도구 설명을 고쳐도 한 경로·역할이 그 도구를 조립에서 빼거나 다른 설명을 실으면 그 모델엔 «언제 무엇을 계획에 적나» 안내가 없던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const runs: Record<string, Run> = {};
    for (const ad of PATHS) {
      const r = await spawnWithin(90_000, `todo-tool-${ad}`, ["--import", "tsx", path.join(HERE, "_todo-tool-adapters-child.ts"), ad], {
        stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TIGUCLAW_REGRESSION_NO_LIVE_MODEL: "1" },
      });
      const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      runs[ad] = line === undefined ? { err: r.timedOut ? "timeout" : r.err.slice(-400) } : (JSON.parse(line) as Run);
    }
    const all = (f: (r: Run, ad: string) => boolean): boolean => PATHS.every((ad) => runs[ad]?.err === undefined && f(runs[ad]!, ad));
    const seen = (pick: (r: Run) => unknown): string => JSON.stringify(Object.fromEntries(PATHS.map((ad) => [ad, runs[ad]?.err ?? pick(runs[ad]!)]))).slice(0, 1_800);
    const desc = runs.claude?.desc ?? "";
    return [
      assert(
        "★`update_todos` 가 네 경로의 실제 요청(메인·매니저·서브에이전트 턴)에 정확히 하나·공통 설명 그대로 · Claude 는 안 접힘 표식 + SDK 할 일 도구 차단",
        desc.length > 0 && all((r, ad) => r.desc === desc && r.out?.length === 3 && r.out.every((x) =>
          x.err === undefined && x.n === 1 && x.same && (ad !== "claude" || (x.alwaysLoad === true && x.sdkTodoBlocked === true)))),
        seen((r) => r.out?.map(({ role, n, same, alwaysLoad, sdkTodoBlocked, err }) => ({ role, n, same, alwaysLoad, sdkTodoBlocked, err }))),
      ),
      assert(
        "★적은 목록은 부른 쪽 자리에만 뜬다 — 도구 카드는 그 대화(메인 포함)에, 작업 카드는 매니저·서브에이전트 각자의 목록으로(부모·자식이 안 섞인다)",
        all((r) => r.out!.every((x) => JSON.stringify(x.cards) === JSON.stringify([`제자리|할일 0/2 · 지금: ${x.role}-결과`])) &&
          r.jobTodos?.worker === "worker-결과,worker-후속" && r.jobTodos.subagent === "subagent-결과,subagent-후속"),
        seen((r) => ({ cards: r.out?.map((x) => x.cards), jobTodos: r.jobTodos })),
      ),
      assert(
        "★도구 없는 턴(도구를 끈 호출 · 도구를 거부한 OpenAI 호환 모델)은 세 역할 모두 그대로 답하고, 없는 도구를 부르라는 말도 없다",
        all((r, ad) => r.bare?.length === (ad === "openai" ? 6 : 3) && r.bare.every((x) =>
          x.err === undefined && x.text === "끝" && x.n === 0 && x.sentLen > 0 && !x.told && x.cards.length === 0)),
        seen((r) => r.bare?.map(({ role, text, n, told, sentLen, err }) => ({ role, text, n, told, sentLen, err }))),
      ),
    ];
  },
};
