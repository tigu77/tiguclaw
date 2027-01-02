/**
 * 대화 전문을 읽는 모델의 대역 — `chat-recall-reads-to-the-end` 와 그 자식이 같이 쓴다. **결과 진입을 지난 글만** 본다.
 *  도구 반환값을 직접 보면 가운데 생략을 놓친다. 줄어든 결과는 안내에 적힌 참조·위치로 끝(eof)까지 읽어 앞부분에 잇고, 그다음에야 다음 쪽으로 간다.
 */
import { appendToolResultsToInput } from "../../core/llm-runtime/adapters/openai-codex-oauth-history.js";
import { createToolRecallMcpServer } from "../../core/llm-runtime/capabilities/tool-recall-mcp.js";
import { createToolOutputLedger } from "../../core/llm-runtime/tool-output-ledger.js";
import { createMemoryMcpServer } from "../../core/memory-mcp.js";

export interface Msg {
  id: number; threadKey: string; role: string; text: string; length: number; offset: number;
  nextOffset?: number;
}
export interface Ref { id: number; at: string; role: string; beforeClear?: boolean }
export interface ListArgs { threadKey: string; since: string; until?: string; limit?: number; afterId?: number }
export interface Listing { threadKey: string; note: string; messages: Ref[]; previous?: Ref & { threadKey: string }; next?: ListArgs }
type Reg = Record<string, { handler: (a: unknown, x?: unknown) => Promise<{ content: Array<{ text: string }> }> }>;
type Json = Record<string, unknown>;
const toolsOf = (s: { instance: unknown }): Reg => (s.instance as { _registeredTools: Reg })._registeredTools;
const parse = (s: string): Json | undefined => { try { return JSON.parse(s) as Json; } catch { return undefined; } };

export interface Got { json?: Json; seen: string[] }

export const createReader = (conv: Parameters<typeof createToolRecallMcpServer>[0]) => {
  const ledger = createToolOutputLedger(); // 이 실행의 결과 보관함 — 진입에서 줄면 여기서 되찾는다
  const tools: Reg = { ...toolsOf(createMemoryMcpServer()), ...toolsOf(createToolRecallMcpServer(conv, ledger)) };
  let calls = 0;
  const raw = async (name: string, args: unknown): Promise<string> => (await tools[name]!.handler(args, {})).content.map((c) => c.text).join("");
  /** 도구 결과 글 → **모델 입력에 실린 글**(실제 Codex 진입). */
  const entry = (name: string, output: string): string => {
    const input: Parameters<typeof appendToolResultsToInput>[0] = [];
    appendToolResultsToInput(input, [{ callId: `c${++calls}`, name, output, media: [] }], { requestChars: 0 }, ledger);
    return (input[0] as { output: string }).output;
  };
  /** 실린 글 하나를 끝까지 — 줄었으면 안내된 참조로 나머지를 읽어 앞부분에 잇는다. 못 이으면 json 없음. */
  const complete = async (first: string): Promise<Got> => {
    const seen = [first], whole = parse(first);
    if (whole !== undefined) return { json: whole, seen };
    const g = /read_past_tool_result\(\{"ref":"([^"]+)","offset":(\d+)\}\)/.exec(first);
    if (g === null) return { seen };
    let text = first.slice(0, Number(g[2]));
    for (let off: number | undefined = Number(g[2]); off !== undefined;) {
      const s = entry("read_past_tool_result", await raw("read_past_tool_result", { ref: g[1], offset: off }));
      seen.push(s);
      const p = parse(s) as { offset?: number; text?: string; nextOffset?: number; eof?: boolean } | undefined;
      if (p?.text === undefined || p.offset !== off || (p.eof !== true && !(p.nextOffset! > off))) return { seen };
      text += p.text;
      off = p.eof === true ? undefined : p.nextOffset;
    }
    const json = parse(text);
    return { ...(json !== undefined ? { json } : {}), seen };
  };
  const call = async (args: unknown, name = "search_conversations"): Promise<Got> => complete(entry(name, await raw(name, args)));
  /** 번호 목록 — 키가 빠져 기간 훑기가 돌아왔거나 오류면 undefined(검사가 예외 대신 단언으로 떨어지게). */
  const list = async (args: ListArgs | undefined): Promise<Listing | undefined> => {
    const j = args === undefined ? undefined : (await call(args, "list_conversations")).json;
    return Array.isArray(j?.messages) ? j as unknown as Listing : undefined;
  };
  /** 전문 끝까지 — 번호 목록의 안내대로 **목록이 준 threadKey** 를 계속 쓰고 offset 만 직전 응답에서 온다. `stuck` = 중간에 끊겼다. */
  const readAll = async (at: { threadKey: string; id?: number; offset?: number }): Promise<{ text: string; pages: Msg[]; seen: string[]; firsts: string[]; stuck: boolean }> => {
    const pages: Msg[] = [], seen: string[] = [], firsts: string[] = [];
    let stuck = false;
    for (let next: Json | undefined = { ...at }; next !== undefined;) {
      const got = await call(next), m = got.json?.message as Msg | undefined;
      seen.push(...got.seen); firsts.push(got.seen[0]!);
      if (m === undefined || (pages.length > 0 && m.offset !== pages.at(-1)!.nextOffset)) { stuck = true; break; }
      pages.push(m);
      if (m.nextOffset !== undefined && m.nextOffset <= m.offset) { stuck = true; break; }
      next = m.nextOffset === undefined ? undefined : { threadKey: at.threadKey, id: m.id, offset: m.nextOffset };
    }
    return { text: pages.map((p) => p.text).join(""), pages, seen, firsts, stuck };
  };
  return { raw, entry, call, list, readAll };
};
