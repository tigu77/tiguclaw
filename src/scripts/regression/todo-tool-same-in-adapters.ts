/**
 * 회귀: `update_todos` 가 **세 어댑터가 실제로 모델에 보내는 도구 정의**에 공통 정의 그대로 실린다 (2026-12-13 v0.91.0 후보 — 인계 §1).
 *
 * ★공통 정의(`todo-mcp.ts`)의 설명 첫머리를 고쳐도, 어느 어댑터가 그 도구를 조립에서 빼거나 다른 설명으로 바꾸면 그 모델엔 안내가 없다.
 *  그래서 소스 표현이 아니라 **조립 경계**를 본다: Claude 가짜 query 의 등록 도구(안 접힘 표식·SDK 할 일 도구 차단과 한 쌍), Codex 가짜
 *  `/responses` 본문, OpenAI SDK 회귀 모델 입력 — 메인·매니저 턴 각각. 문구가 실린다는 것은 모델이 그대로 쓴다는 증명이 아니다(작성률 미확인).
 * 등급: 동작(세 어댑터 자식 프로세스 — 실모델·네트워크 0).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const check: RegressionCheck = {
  name: "todo-tool-same-in-adapters",
  guards: "계획 도구 설명을 고쳐도 한 어댑터가 그 도구를 조립에서 빼거나 다른 설명을 실으면 그 모델엔 «언제 계획을 올리나» 안내가 없던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const runs: Record<string, { descLen?: number; out?: Array<Record<string, unknown>>; err?: string }> = {};
    for (const ad of ["claude", "codex", "openai"]) {
      const r = await spawnWithin(90_000, `todo-tool-${ad}`, ["--import", "tsx", path.join(HERE, "_todo-tool-adapters-child.ts"), ad], {
        stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TIGUCLAW_REGRESSION_NO_LIVE_MODEL: "1" },
      });
      const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      runs[ad] = line === undefined ? { err: r.timedOut ? "timeout" : r.err.slice(-400) } : JSON.parse(line);
    }
    const ok = (ad: string): boolean => {
      const o = runs[ad]?.out ?? [];
      return (runs[ad]?.descLen ?? 0) > 0 && o.length === 2 && o.every((x) => x.err === undefined && x.n === 1 && x.same === true) &&
        (ad !== "claude" || o.every((x) => x.alwaysLoad === true && x.sdkTodoBlocked === true));
    };
    return [assert(
      "★`update_todos` 가 세 어댑터의 실제 요청(메인·매니저 턴)에 정확히 하나·공통 설명 그대로 · Claude 는 안 접힘 표식 + SDK 할 일 도구 차단",
      ok("claude") && ok("codex") && ok("openai"),
      JSON.stringify(runs).slice(0, 900),
    )];
  },
};
