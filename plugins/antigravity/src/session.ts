/**
 * 상대 세션 하나 — 요청·추가 지시·승인 변환·도구 감시·거부 뒤 이어 가기·종료. 어떤 도구를 허용할지는 코어(`io.approve`)가 정하고, 여기는 상대의
 * 모양을 우리 모양으로 바꾼다.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { translate } from "../../../src/core/i18n.js";
import type {
  ExecutorIO, ExecutorPrompt, ExecutorResult, ExecutorSession, ExecutorToolKind, ExecutorUsage,
} from "../../../src/core/llm-runtime/executor-registry.js";
import { asObject, type AcpProcess, type Json, type RpcReply } from "./acp.js";

/** 다리의 이름 — 코어가 여는 MCP 서버 하나. 사용자가 `agy` 에 등록해 둔 다른 서버의 도구는 거부된다. */
export const BRIDGE_NAME = "tiguclaw";
const CANCEL_WAIT_MS = 2_000;
const TERM_WAIT_MS = 2_000;
const MAX_CONTINUES = 3;

/** 묻고 나서만 끝날 수 있는 도구. */
const ASKING = new Set(["read_file", "edit_file", "write_file", "call_mcp_tool", "list_resources", "read_resource"]);
/** 묻지 않고 끝나도 되고, 물어 오면 그대로 허용하는 도구 — 웹 검색과 상대 자신의 배경 작업 조회(셸을 주지 않아 대상이 없다). */
const FREE = new Set(["search_web", "manage_task"]);
/** MCP 자료 도구 둘은 훅이 없으면 `strict` 에서도 묻지 않고 그 서버에 읽기를 보냈다(1.6.3 실측) — 자료가 없는 우리 다리를 볼 때는 물어도 묻지 않아도 허용한다. */
const harmless = (name: string, raw: Json): boolean => (name === "list_resources" || name === "read_resource") && raw.ServerName === BRIDGE_NAME;

interface OurTool { kind: ExecutorToolKind; name: string; input: Record<string, unknown> }
const str = (v: unknown): v is string => typeof v === "string";
/**
 * `edit_file` 은 한 곳이면 `Target`·`Replacement`, 여러 곳이면 그 대신 `Edits: [{ Target, Replacement }]` 로 온다(1.6.4 실측). 여러 곳은
 * **한 곳짜리 여럿**으로 푼다 — 승인·훅·카드·기록이 아는 모양 그대로 모든 내용을 본다. 하나라도 어긋나거나 두 모양이 섞이면 undefined.
 */
const ourEdits = (raw: Json): OurTool[] | undefined => {
  const many = raw.Edits !== undefined;
  if (many && (!Array.isArray(raw.Edits) || raw.Edits.length === 0 || raw.Target !== undefined || raw.Replacement !== undefined)) return undefined;
  const edits = many ? (raw.Edits as unknown[]).map(asObject) : [raw];
  if (!str(raw.Path) || !edits.every((e) => str(e.Target) && str(e.Replacement) && !(many && e.Target === ""))) return undefined;
  return edits.map((e) => ({ kind: "edit", name: "Edit", input: { file_path: raw.Path, old_string: e.Target, new_string: e.Replacement } }));
};
/** 상대의 도구 → 우리 이름과 모양(여러 곳 수정만 여럿이다). 필요한 필드가 없거나 모르는 도구면 `other`(코어가 거부한다). */
const ourTools = (name: string, raw: Json): OurTool[] => (name === "edit_file" ? ourEdits(raw) : undefined) ?? [ourTool(name, raw)];
const ourTool = (name: string, raw: Json): OurTool => {
  const other: OurTool = { kind: "other", name, input: raw };
  switch (name) {
    case "read_file":
      return str(raw.Path) ? { kind: "read", name: "Read", input: { file_path: raw.Path } } : other;
    case "write_file":
      return str(raw.Path) && str(raw.Content) ? { kind: "write", name: "Write", input: { file_path: raw.Path, content: raw.Content } } : other;
    case "call_mcp_tool":
      return raw.ServerName === BRIDGE_NAME && str(raw.ToolName) ? { kind: "session-tool", name: raw.ToolName, input: asObject(raw.Arguments) } : { ...other, name: `${String(raw.ServerName)}:${String(raw.ToolName)}` };
    case "search_web":
      return { ...other, name: "WebSearch" };
    default:
      return other;
  }
};
const outputOf = (u: Json): string => {
  if (str(u.rawOutput)) return u.rawOutput;
  const texts = (Array.isArray(u.content) ? u.content : []).map((c) => asObject(asObject(c).content).text).filter(str);
  if (texts.length > 0) return texts.join("\n");
  const out = asObject(u.rawOutput);
  return str(out.output) ? out.output : Object.keys(out).length > 0 ? JSON.stringify(out) : String(u.status);
};

/** 응답 하나의 사용량 — 상대의 `inputTokens` 는 캐시를 뺀 값이다. 생각 토큰은 출력에 이미 들어 있다. */
const usageOf = (r: RpcReply): ExecutorUsage | undefined => {
  const u = asObject(r.result?.usage);
  const n = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!n(u.inputTokens) || !n(u.outputTokens)) return undefined;
  const cached = n(u.cachedReadTokens) ? u.cachedReadTokens : undefined;
  return { inputTokens: u.inputTokens + (cached ?? 0), outputTokens: u.outputTokens, ...(cached !== undefined ? { cachedTokens: cached } : {}) };
};
const addUsage = (a: ExecutorUsage, b: ExecutorUsage): ExecutorUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  ...(a.cachedTokens !== undefined && b.cachedTokens !== undefined ? { cachedTokens: a.cachedTokens + b.cachedTokens } : {}),
});

/** 주고받은 글의 지문 — 답은 공백을 빼고 센다(되풀이에서는 도구 앞뒤의 빈 줄이 사라진다, 1.6.3 실측). */
export interface Talk { asked: string; said: string }
const sha = (s: string): string => createHash("sha256").update(s).digest("base64url");

export class AgySession implements ExecutorSession {
  #acp: AcpProcess | undefined;
  #sessionId = "";
  readonly #io: ExecutorIO;
  readonly #withTools: boolean;
  /** 상대가 이미지를 받는가(초기화 응답). */
  #images = false;
  readonly #onFailure: () => Promise<{ resetAtMs?: number } | undefined>;

  readonly #tools = new Map<string, { name: string; ours: OurTool[]; reported: boolean; asked: boolean; allowed: boolean }>();
  readonly #openAsks = new Set<() => void>();
  #commands: string[] | undefined;
  #onCommands: (() => void) | undefined;

  #pending = 0;
  #received: ExecutorUsage | undefined;
  #usageMissing = false;
  #text = "";
  /** 거부당한 뒤 아직 글이 없다 — 상대는 이때 말없이 턴을 끝낸다. */
  #silentDenial: { name: string; reason: string } | undefined;
  #continues = 0;
  #failure: { detail: string; auth: boolean; ours: boolean } | undefined;
  #settle: () => void = () => {};
  readonly #done = new Promise<void>((resolve) => { this.#settle = resolve; });
  /** 원래 요청을 썼다 — 추가 지시는 그 뒤에만 쓴다. */
  #markStarted: () => void = () => {};
  readonly #started = new Promise<void>((resolve) => { this.#markStarted = resolve; });
  #over = false;
  /** 지난 대화를 되풀이받는 중 — 모으기만 한다. */
  #replaying = false;
  /** 이 상대 대화가 처음부터 주고받은 글. */
  #asked = "";
  #said = "";
  /** 모델 호출이 끝날 때마다 상대가 말한 컨텍스트 크기. */
  #context: { first: number; peak: number; last: number } | undefined;
  #closing: Promise<void> | undefined;

  constructor(o: { io: ExecutorIO; withTools: boolean; onFailure: () => Promise<{ resetAtMs?: number } | undefined> }) {
    this.#io = o.io;
    this.#withTools = o.withTools;
    this.#onFailure = o.onFailure;
  }
  bind(acp: AcpProcess): void { this.#acp = acp; }
  ready(sessionId: string, images: boolean): void { this.#sessionId = sessionId; this.#images = images; }

  /** `session/load` 를 부르기 직전과 그 답을 받은 직후 — 지난 글은 모두 그 사이에 온다(1.6.3 실측). */
  replaying(on: boolean): void { this.#replaying = on; }
  /** 지금까지 주고받은 글의 지문. */
  get talk(): Talk { return { asked: sha(this.#asked), said: sha(this.#said.replace(/\s+/g, "")) }; }
  /** 이 턴의 컨텍스트 크기. */
  get context(): { first: number; peak: number; last: number } | undefined { return this.#context; }
  /** 다음 턴이 이어도 되는가 — 거부 뒤 이어 가기를 보냈으면 «다시 시도하지 말라» 는 우리 말이 다음 턴까지 남는다. */
  get continuable(): boolean { return this.#continues === 0; }

  /** 세션 직후 오는 명령 목록 — `ms` 안에 안 오면 undefined. */
  async commands(ms: number): Promise<string[] | undefined> {
    if (this.#commands === undefined) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        this.#onCommands = () => { clearTimeout(t); resolve(); };
      });
    }
    return this.#commands;
  }

  onUpdate(u: Json): void {
    switch (u.sessionUpdate) {
      case "available_commands_update":
        this.#commands = (Array.isArray(u.availableCommands) ? u.availableCommands : []).map((c) => String(asObject(c).name));
        this.#onCommands?.();
        return;
      case "user_message_chunk": {
        const t = asObject(u.content).text;
        if (str(t) && this.#replaying) this.#asked += t; // 보낸 글은 보낼 때 센다.
        return;
      }
      case "usage_update": {
        // ★여는 순간의 크기(새 대화면 0, 이어 열었으면 앞 턴의 값)가 요청을 보낸 **뒤에** 오기도 한다(1.6.3 실측) — 호출 하나가 끝난 값만 쓴다.
        if (this.#replaying || asObject(asObject(u._meta).antigravity).turnUsage === undefined || typeof u.used !== "number") return;
        this.#context = { first: this.#context?.first ?? u.used, peak: Math.max(this.#context?.peak ?? 0, u.used), last: u.used };
        return;
      }
      case "agent_message_chunk": {
        const t = asObject(u.content).text;
        if (str(t)) this.#said += t;
        if (this.#replaying) return;
        if (str(t) && t !== "" && !this.#over) this.#say(t);
        return;
      }
      case "tool_call":
      case "tool_call_update":
        if (this.#replaying) return; // 지난 턴에 끝난 도구다.
        return this.#onTool(u);
      default:
        return;
    }
  }
  #say(t: string): void {
    this.#text += t;
    if (t.trim() !== "") this.#silentDenial = undefined;
    this.#io.report({ type: "text", delta: t });
  }

  #tool(u: Json) {
    const id = String(u.toolCallId ?? "");
    const have = this.#tools.get(id);
    // 같은 id 로 다른 도구가 오면 새 호출로 본다 — 앞 호출의 허용을 물려받지 않는다.
    if (have !== undefined && (!str(u.name) || u.name === have.name)) return { id, t: have };
    const name = String(u.name ?? "");
    const t = { name, ours: ourTools(name, asObject(u.rawInput)), reported: false, asked: false, allowed: false };
    this.#tools.set(id, t);
    return { id, t };
  }
  /** 한 호출의 몇 번째 도구인가 → 보고 id. 기록에 남아 다른 모델의 요청에도 실리므로 영문·숫자·밑줄만 쓴다. */
  #partId(id: string, i: number): string { return i === 0 ? id : `${id}_${i + 1}`; }
  #reportStart(id: string, t: { ours: OurTool[]; reported: boolean }): void {
    if (t.reported || t.ours[0]!.kind === "session-tool") return; // 우리 MCP 도구는 다리가 스스로 기록한다.
    t.reported = true;
    for (const [i, o] of t.ours.entries()) this.#io.report({ type: "tool", id: this.#partId(id, i), name: o.name, phase: "start", input: o.input });
  }
  #onTool(u: Json): void {
    const { id, t } = this.#tool(u);
    // ★상대가 묻지 않으면 코어는 막지 못한다 — 목록 밖의 도구가 보이는 순간 끊는다. 이미 난 효과는 되돌리지 못한다.
    if (!this.#withTools || !(ASKING.has(t.name) || FREE.has(t.name))) return this.#breach(t.name);
    if (FREE.has(t.name)) this.#reportStart(id, t);
    if (u.status !== "completed" && u.status !== "failed") return;
    if (u.status === "completed" && ASKING.has(t.name) && !t.allowed && !harmless(t.name, asObject(u.rawInput))) return this.#breach(t.name);
    this.#reportStart(id, t);
    if (t.reported) for (const [i, o] of t.ours.entries()) this.#io.report({ type: "tool", id: this.#partId(id, i), name: o.name, phase: "end", ok: u.status === "completed", output: outputOf(u) });
  }
  #breach(name: string): void {
    this.#fail({ detail: `unapproved tool ran: ${name}`, auth: false, ours: true });
    void this.close();
  }

  async onPermission(params: Json): Promise<Json> {
    const cancelled = { outcome: { outcome: "cancelled" } };
    if (this.#replaying) return cancelled;
    const call = asObject(params.toolCall);
    const { id, t } = this.#tool(call);
    const raw = asObject(call.rawInput);
    const parts = ourTools(t.name, raw); // 승인은 **물어 온 그 인자**로 판정한다.
    // 여러 곳 수정은 전부 허용되기 전까지 한 건으로 둔다 — 거부되거나 끊기면 아무것도 실행되지 않았으므로, 먼저 허용된 곳의 «끝난 도구» 훅이 돌면 안 된다.
    t.ours = parts.length === 1 ? parts : [{ ...parts[0]!, input: { file_path: raw.Path, edits: raw.Edits } }];
    if (this.#closing !== undefined || this.#over) return cancelled;
    let cancel: () => void = () => {};
    const gone = new Promise<"gone">((resolve) => { cancel = () => resolve("gone"); });
    this.#openAsks.add(cancel);
    try {
      const answer = this.#withTools && (FREE.has(t.name) || harmless(t.name, raw)) ? ({ allow: true } as const) : await Promise.race([this.#approveAll(parts), gone]);
      if (answer === "gone" || this.#closing !== undefined) return cancelled;
      const want = answer.allow ? "allow_once" : "reject_once";
      const option = (Array.isArray(params.options) ? params.options : []).map(asObject).find((x) => x.kind === want);
      if (option === undefined) return cancelled;
      t.allowed = answer.allow;
      if (answer.allow) t.ours = parts;
      else this.#silentDenial = { name: parts[0]!.name, reason: answer.reason };
      this.#reportStart(id, t);
      return { outcome: { outcome: "selected", optionId: option.optionId } };
    } finally {
      this.#openAsks.delete(cancel);
    }
  }

  /** 전부 허용돼야 허용이다 — 상대는 한 호출을 통째로 적용한다. */
  async #approveAll(parts: OurTool[]): ReturnType<ExecutorIO["approve"]> {
    for (const o of parts) {
      if (this.#over) return { allow: false, reason: "The turn was stopped." };
      const answer = await this.#io.approve(o);
      if (!answer.allow) return answer;
    }
    return { allow: true };
  }

  #fail(f: { detail: string; auth: boolean; ours: boolean }): void {
    this.#failure ??= f;
    this.#finish();
  }
  #finish(): void {
    this.#over = true;
    this.#settle();
  }
  #prompt(blocks: Json[]): Promise<void> {
    this.#pending += 1;
    for (const b of blocks) if (str(b.text)) this.#asked += b.text;
    const { written, reply } = this.#acp!.request("session/prompt", { sessionId: this.#sessionId, prompt: blocks });
    void reply.then((r) => this.#onReply(r));
    return written;
  }
  /** 요청 하나가 끝났다. ★추가 지시를 보내면 **첫 요청이 글 없이 곧바로 끝나고** 답은 뒤 요청으로 온다 — 전부 끝나야 끝이다. */
  #onReply(r: RpcReply): void {
    this.#pending -= 1;
    const u = usageOf(r);
    if (u === undefined) this.#usageMissing = true;
    else this.#received = this.#received === undefined ? u : addUsage(this.#received, u);
    if (this.#over) return;
    if (r.error !== undefined) return this.#fail({ detail: `${r.error.code ?? ""} ${r.error.message} ${this.#acp!.stderr}`, auth: r.error.code === -32000, ours: false });
    if (this.#pending > 0) return;
    if (r.result?.stopReason !== "end_turn") return this.#fail({ detail: `stopReason ${String(r.result?.stopReason)}`, auth: false, ours: false });
    const denied = this.#silentDenial;
    if (denied === undefined) return this.#finish();
    if (this.#continues >= MAX_CONTINUES) {
      this.#say(translate("srv.agy.stoppedByDenial", { tool: denied.name }));
      return this.#finish();
    }
    this.#continues += 1;
    void this.#prompt([{ type: "text", text: `[tiguclaw] 앞의 도구 호출을 정책이 거부했습니다(${denied.name}: ${denied.reason}). 다시 시도하거나 우회하지 말고, 원래 요청의 나머지를 마친 뒤 못 한 일을 보고하세요.` }]).catch(() => undefined);
  }

  async #blocks(p: ExecutorPrompt): Promise<Json[]> {
    const images = await Promise.all((this.#images ? p.images ?? [] : []).map(async (i): Promise<Json[]> => {
      try {
        return [{ type: "image", mimeType: i.mimeType, data: (await readFile(i.path)).toString("base64") }];
      } catch {
        return []; // 못 읽은 이미지는 글에 적힌 경로가 남는다.
      }
    }));
    return [...images.flat(), { type: "text", text: p.text }];
  }

  async send(p: ExecutorPrompt): Promise<ExecutorResult> {
    const blocks = await this.#blocks(p);
    // 이미지를 읽는 사이 끝났거나 닫혔으면 보내지 않는다 — 그때는 실패가 이미 정해져 있다.
    if (!this.#over) void this.#prompt(blocks).catch(() => undefined);
    this.#markStarted();
    await this.#done;
    const f = this.#failure;
    if (f === undefined) return { ok: true, text: this.#text, ...this.#usage(true) };
    if (f.ours || this.#closing !== undefined) {
      await this.#closing; // 끊긴 뒤에 온 사용량까지 싣는다.
      return { ok: false, reason: "failed", detail: f.detail, ...this.#usage(false) };
    }
    if (f.auth) return { ok: false, reason: "auth", detail: f.detail, hint: translate("srv.agy.signIn"), ...this.#usage(false) };
    const limit = await this.#onFailure();
    return { ok: false, reason: limit !== undefined ? "limit" : "failed", detail: f.detail, ...limit, ...this.#usage(false) };
  }
  /** 성공인데 한 응답이라도 사용량이 빠졌으면 합계가 아니다 — 미보고. 실패면 받은 만큼. */
  #usage(whole: boolean): { usage?: ExecutorUsage } {
    return this.#received === undefined || (whole && this.#usageMissing) ? {} : { usage: this.#received };
  }

  async steer(p: ExecutorPrompt): Promise<"sent" | "ended"> {
    const blocks = await this.#blocks(p);
    await Promise.race([this.#started, this.#done]); // 이미지를 읽느라 늦은 원래 요청을 앞지르지 않게.
    if (this.#over || this.#closing !== undefined) return "ended"; // 이 판정과 쓰기 사이에 await 가 없다.
    await this.#prompt(blocks);
    return "sent";
  }

  close(): Promise<void> {
    this.#closing ??= this.#stop();
    return this.#closing;
  }
  async #stop(): Promise<void> {
    // 우리가 끊은 턴이다 — 상대가 이 뒤에 `end_turn` 이라 해도 완료가 아니고, 아직 안 보낸 요청은 보내지 않는다.
    if (!this.#over) this.#fail({ detail: "closed before the answer was finished", auth: false, ours: true });
    for (const cancel of this.#openAsks) cancel();
    const acp = this.#acp;
    if (acp === undefined) return;
    if (this.#pending > 0 && !acp.dead) {
      acp.notify("session/cancel", { sessionId: this.#sessionId });
      for (const t0 = Date.now(); this.#pending > 0 && !acp.dead && Date.now() - t0 < CANCEL_WAIT_MS; ) await new Promise((r) => setTimeout(r, 20));
    }
    await acp.stop(TERM_WAIT_MS);
  }
}
