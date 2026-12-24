/**
 * 우리 MCP 도구 안내 — 전용 에이전트는 `agy` 의 기본 지침을 빼는데 **도구 목록도 거기 들어 있다**. 적어 주지 않으면 모델은 `call_mcp_tool` 이 있어도
 * 무엇을 부를 수 있는지 모른다(1.6.3 실측). `agy` 의 «항상 싣기»(`antigravity/alwaysLoad`)는 자기 예산(2만 토큰)을 넘는 도구를 말없이 빼므로 쓰지 않는다.
 */
import type { ExecutorToolInfo } from "../../../src/core/llm-runtime/executor-registry.js";
import { BRIDGE_NAME } from "./session.js";

const head = `

## tiguclaw 도구

아래 도구는 모두 \`call_mcp_tool\` 로 부릅니다 — \`ServerName\` 은 "${BRIDGE_NAME}", \`ToolName\` 은 아래 이름, \`Arguments\` 는 적힌 모양의 객체입니다. 목록은 여기 있는 것이 전부이니 \`list_resources\`·\`read_resource\` 로 찾지 마세요.
다른 지침에 나오는 Read·Edit·Write·WebSearch 는 당신의 \`read_file\`·\`edit_file\`·\`write_file\`·\`search_web\` 입니다. 셸은 아래 Bash 입니다.
`;
const schemaOf = (t: ExecutorToolInfo): string => JSON.stringify(t.inputSchema, (k, v: unknown) => (k === "$schema" || (k === "additionalProperties" && v === false) ? undefined : v));
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 자세한 것부터 — `maxBytes` 에 드는 첫 모양을 쓴다. 이름은 어느 모양에서도 빠지지 않는다. */
const SHAPES: ((t: ExecutorToolInfo) => string)[] = [
  (t) => `\n### ${t.name}\n${t.description ?? ""}\nArguments: ${schemaOf(t)}\n`,
  (t) => `\n### ${t.name}\n${cut(t.description ?? "", 200)}\nArguments: ${schemaOf(t)}\n`,
  (t) => `\n- ${t.name}(${Object.keys((t.inputSchema.properties ?? {}) as object).join(", ")})`,
];

export const toolGuide = (tools: readonly ExecutorToolInfo[], maxBytes: number): string => {
  let text = "";
  for (const [i, shape] of SHAPES.entries()) {
    text = head + tools.map(shape).join("");
    if (Buffer.byteLength(text) <= maxBytes) {
      if (i > 0) console.warn(`[antigravity] 도구 ${tools.length}개의 설명이 커서 줄여 실었습니다(단계 ${i}).`);
      return text;
    }
  }
  console.warn(`[antigravity] 도구 ${tools.length}개의 이름만 실어도 지침 한계를 넘습니다.`);
  return text;
};
