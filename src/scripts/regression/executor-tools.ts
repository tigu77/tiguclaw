/**
 * 회귀: **외부 실행기의 승인 판정과 MCP 다리** (2026-12-23, `docs/decisions/2026-12-23-executor-plugin-structure.md` 검증 5·6·8·12).
 *
 * 모의 실행기가 상대 역할을 하고, 다리에는 실제 Streamable HTTP MCP 클라이언트가 붙는다. 등급: 동작(모델·외부 네트워크 0).
 */
import { runChildChecks } from "./_child-checks.js";
import type { RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "executor-tools",
  guards:
    "외부 실행기의 도구가 정책 훅을 안 거치거나 두 번 거침 · 턴이 끝났는데 다리의 명령이 계속 돎 · 칸마다 다른 도구 목록의 네 번째 사본이 OpenAI 실행기와 어긋남 · 도구 원문이 기록에 안 남아 다음 턴이 모름",
  run: async () => runChildChecks(new URL("./_executor-tools-child.ts", import.meta.url)),
};
