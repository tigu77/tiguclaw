/**
 * `chat-recall-reads-to-the-end` 의 자식 — 결과 진입 상한을 바꾼 설정(`CODEX_TOOL_OUTPUT_ENTRY_CAP`, 부모가 준다)에서 **실제 Codex 진입 함수가
 *  돌려준 글만** 보고 검색 → 번호 목록 → 전문 끝까지 → 검색어 없는 철회로 간다.
 *
 * ★왜 자식인가: 상한은 모듈을 읽을 때 정해진다 — 스위트 프로세스에서 바꾸면 뒤 검사가 그 값을 본다.
 * 출력: 마지막 줄 JSON.
 */
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { assertIsolated } from "./_framework.js";

assertIsolated();
process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "chat-recall-"));
const { initStore, getDb, SESSION_STORAGE_CHANNEL: CH } = await import("../../store/sessions.js");
initStore();
const { recordChatMessage } = await import("../../store/chat-log.js");
const { TOOL_OUTPUT_ENTRY_CAP: cap } = await import("../../core/llm-runtime/tool-output-limits.js");
const { createReader } = await import("./_chat-recall-reader.js");

const K = "dashboard:11111111-2222-4333-8444-555555555555";
const { call, list, readAll } = createReader({ channel: CH, threadKey: K });
getDb().prepare(`INSERT INTO threads (channel, channel_thread_id, claude_session_id, model, last_used_at, created_at, name) VALUES (?, ?, 's', 'm', 1, 1, '상한')`).run(CH, K);
let clock = Date.now() - 60_000;
const say = (role: "user" | "assistant", text: string): number => recordChatMessage({ ts: ++clock, threadKey: K, channel: CH, role, text })!;
say("user", "앞 질문");
// 낮은 상한의 재조회는 한 번에 몇십 자씩이라(기존 동작) 글을 줄인다. 그 밖엔 두 쪽을 넘긴다.
const long = `😀두루미-보고서\n${Array.from({ length: cap < 1_000 ? 40 : 700 }, (_, i) => `${i}행 "인용"\t값=\\${i} 😀😀 항목-${i} 끝. `).join("")}[정정] 최종 7319😀`;
const longId = say("assistant", long), undoId = say("user", "그거 취소해");

const hit = ((await call({ query: "두루미-보고서" })).json?.hits as { at: string; threadKey: string }[])[0]!;
const l = await list({ threadKey: hit.threadKey, since: hit.at });
const r = await readAll({ threadKey: l!.threadKey, id: l!.messages[0]!.id });
const undo = await readAll({ threadKey: l!.threadKey, id: l!.messages[1]!.id });
// 번호 목록 자체가 상한을 넘어 줄어도 가운데 번호와 마지막 이어 보기 번호를 되찾는다.
const start = clock + 1, many = Array.from({ length: 130 }, (_, i) => say("user", `말 ${i}`)), since = new Date(start).toISOString();
const a = await list({ threadKey: K, since, limit: 100 }), b = await list(a!.next!); // 되찾은 꼬리의 next 만으로 잇는다
console.log(JSON.stringify({
  walked: JSON.stringify([...a!.messages, ...b!.messages].map((m) => m.id)) === JSON.stringify(many) && a!.messages.length === 100 && b!.next === undefined,
  cap, ids: JSON.stringify(l!.messages.map((m) => m.id)) === JSON.stringify([longId, undoId]), 쪽: r.pages.length, 결과수: r.seen.length,
  same: !r.stuck && r.text === long, undo: undo.text === "그거 취소해",
}));
process.exit(0);
