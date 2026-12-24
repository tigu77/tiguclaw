/**
 * `--add-dir` 로 싣는 폴더 — 전용 에이전트 정의 두 개와 «먼저 묻게 하는» 훅. **우리가 띄운 `agy` 에만** 걸리고, 사용자 프로젝트와 `~/.gemini` 에는
 * 아무것도 쓰지 않는다.
 *
 * - 에이전트: `agy` 가 여는 도구를 우리가 정한다. 기본 에이전트의 일부 도구(`schedule`·`invoke_subagent` 등)는 어떤 권한 설정에서도 묻지 않고 실행된다
 *   (시험, `docs/decisions/2026-12-22-gemini-subscription-review.md`).
 * - 훅: 모든 도구 호출을 사용자의 승인 방식과 무관하게 묻게 한다(`force_ask`). ★`agy` 는 훅 명령의 **실행이 실패하면 통과**시킨다(공식 문서) — 그래서
 *   고정 문자열 하나를 내는 것 말고는 아무 일도 하지 않는다. 그래도 묻지 않고 끝난 도구는 세션이 보고 끊는다(`session.ts`).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const MAIN_AGENT = "tiguclaw-main";
export const TEXT_AGENT = "tiguclaw-text";

const definition = (name: string, tools: string[], body: string): string => `---
name: ${name}
description: tiguclaw connection
mainAgent: true
subagent: false
tools: ${JSON.stringify(tools)}
excludeDefaultComponents: true
inheritMcp: ${tools.length > 0}
---

# Role

${body}
`;

const HOOK = "tiguclaw-ask";
const ANSWER = '{"decision":"force_ask"}';
/** 훅은 이 파일이 있는 폴더에서 돈다. Windows 의 `echo` 는 따옴표를 그대로 두지만 `cmd` 해석을 믿지 않고 파일을 낸다. */
const HOOK_COMMAND = process.platform === "win32" ? "type tiguclaw-ask.json" : `echo '${ANSWER}'`;

const FILES: Record<string, string> = {
  "hooks.json": `${JSON.stringify({ [HOOK]: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: HOOK_COMMAND }] }] } }, null, 2)}\n`,
  "tiguclaw-ask.json": `${ANSWER}\n`,
  [`agents/${MAIN_AGENT}.md`]: definition(MAIN_AGENT, ["read_file", "edit_file", "write_file", "search_web"], "Follow the assistant instructions that come after this section."),
  [`agents/${TEXT_AGENT}.md`]: definition(TEXT_AGENT, [], "Follow the instructions that come after this section. Answer with text only."),
};

/** `agy --add-dir <폴더> -p /hooks` 의 출력(`이름<TAB>enabled<TAB>이벤트<TAB>matcher<TAB>종류<TAB>명령`)에 우리 훅이 켜진 채 그대로 있는가. */
export const hookLoaded = (out: string): boolean =>
  out.split("\n").some((l) => l.replace(/\r$/, "") === [HOOK, "enabled", "PreToolUse", "*", "command", HOOK_COMMAND].join("\t"));

/** 파일을 써 두고(내용이 다를 때만) `--add-dir` 로 줄 폴더를 돌려준다. */
export const writeAgents = (dataDir: string): string => {
  const root = path.join(dataDir, "agent-root");
  const dir = path.join(root, ".agents");
  mkdirSync(path.join(dir, "agents"), { recursive: true });
  for (const [name, text] of Object.entries(FILES)) {
    const file = path.join(dir, name);
    let have: string | undefined;
    try {
      have = readFileSync(file, "utf8");
    } catch {
      /* 아직 없다 */
    }
    if (have === text) continue;
    const tmp = `${file}.${process.pid}.tmp`; // 동시에 여는 다른 턴이 반쯤 쓴 파일을 읽지 않게.
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  }
  return root;
};
