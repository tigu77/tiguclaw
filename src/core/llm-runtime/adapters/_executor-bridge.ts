/**
 * **외부 실행기용 MCP 다리** (2026-12-23, `docs/decisions/2026-12-23-executor-plugin-structure.md` §3-3).
 *
 * 외부 실행기는 별도 프로세스라 우리 in-process MCP 도구를 못 부른다. 턴마다 루프백 주소와 새 토큰으로 서버 **하나**(`tiguclaw`)를 열고, 턴이
 * 끝나면 닫는다. 훅·재실행 표시·취소 판정은 여기 한 곳이다 — 플러그인은 판정하지 않는다.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { MCPServer } from "@openai/agents-core";
import { formatToolBlock, runPostToolUseHooks, runPreToolUseHooks } from "../../entry/hook-runner.js";
import { getConnectedExternalMcpBridges, isProjectMcpCwd } from "../../external-mcp.js";
import { createMemoryMcpServer } from "../../memory-mcp.js";
import { notifyDestFromCoords } from "../../self-update.js";
import { JOB_OWNING_TOOL_CALL_TIMEOUT_MS, JOIN_WAIT_TIMEOUT_MS } from "../../worker-jobs.js";
import { createSpawnAgentMcpServer } from "../capabilities/agent-registry.js";
import { createCommandToolsMcpServer } from "../capabilities/command-tools-mcp.js";
import { createDirectivesMcpServer } from "../capabilities/directives-mcp.js";
import { createEndpointToolsMcpServer } from "../capabilities/endpoint-tools-mcp.js";
import { createFileOpsMcpServer, SHELL_TOOL_NAMES } from "../capabilities/file-ops-mcp.js";
import { createFindCapabilitiesMcpServer } from "../capabilities/find-capabilities-mcp.js";
import { createHomeWidgetsMcpServer } from "../capabilities/home-widgets-mcp.js";
import { createMaintenanceMcpServer } from "../capabilities/maintenance-mcp.js";
import { createMcpAdminMcpServer } from "../capabilities/mcp-admin-mcp.js";
import { createModelSettingsMcpServer } from "../capabilities/model-settings-mcp.js";
import { createNotifyOwnerMcpServer } from "../capabilities/notify-owner-mcp.js";
import { createProjectRegistryMcpServer } from "../capabilities/project-registry.js";
import { createPromptOptionsMcpServer } from "../capabilities/prompt-options-mcp.js";
import { createReplyIntentMcpServer } from "../capabilities/reply-intent-mcp.js";
import { createSendFileMcpServer } from "../capabilities/send-file-mcp.js";
import { createSessionToolsMcpServer } from "../capabilities/session-tools-mcp.js";
import { createSkillInvokeMcpServer } from "../capabilities/skill-registry.js";
import { createTodoMcpServer } from "../capabilities/todo-mcp.js";
import { createToolRecallMcpServer } from "../capabilities/tool-recall-mcp.js";
import { createUpdateSelfMcpServer } from "../capabilities/update-self-mcp.js";
import { createWorkerMcpServer } from "../capabilities/worker-registry.js";
import { reaches, turnKindOf } from "../capability-reach.js";
import type { Executor, ExecutorId } from "../executor-registry.js";
import { isReplaySafeTool, markToolDispatch } from "../replay-safety.js";
import { probeBridgeTools } from "../tool-name-claim.js";
import type { RegionASdkInput } from "../types.js";
import { adaptClaudeMcpServer, adaptSharedClaudeMcpServer } from "./_mcp-bridge.js";
import { emptyToolText, splitMcpToolContent } from "./_mcp-content.js";
import { isReadOnlyTool } from "./openai-codex-oauth.js";

/** 상대가 스스로 하는 일 → 우리 `file-ops` 에서 빼는 이름. */
const NATIVE_FILE_OPS: Record<Executor["native"][number], readonly string[]> = {
  files: ["Read", "Write", "Edit"],
  shell: SHELL_TOOL_NAMES,
  search: ["WebSearch"],
};

export interface ExecutorToolServer {
  server: MCPServer;
  /** 이름을 우리가 안 지었나(외부 MCP·플러그인) — 재실행 안전 판정의 재료. */
  external: boolean;
}

/**
 * 이 턴의 도구 서버 — 등록 조건은 OpenAI 실행기(`openai-agents-sdk.ts` 도구 서버 조립)와 **같다**. 다른 것은 `file-ops` 에서 상대가 스스로 하는 것을
 * 빼는 것뿐이다(회귀 `executor-tools` 가 둘을 대조한다). `signal` 은 턴 전용 신호 — 턴이 어떻게 끝나든 도는 호출을 끊는다.
 */
export const executorToolServers = async (o: {
  input: RegionASdkInput;
  adapter: ExecutorId;
  native: Executor["native"];
  cwd: string;
  signal: AbortSignal;
  onReplyIntent: () => void;
  onReport: () => void;
  /** 선택지를 전달하지 못해 글로 물어야 하는 질문 — `prompt-options` 팩토리가 채운다. */
  fallbackQuestions: Set<string>;
}): Promise<ExecutorToolServer[]> => {
  const { cwd, signal } = o;
  const input: RegionASdkInput = { ...o.input, abortSignal: signal };
  const kind = turnKindOf(input);
  const out: ExecutorToolServer[] = [];
  const add = async (config: Parameters<typeof adaptClaudeMcpServer>[0], name: string, timeoutMs?: number): Promise<void> => {
    out.push({ server: await adaptClaudeMcpServer(config, name, timeoutMs, signal), external: false });
  };
  await add(createMemoryMcpServer(), "memory");
  await add(
    createFileOpsMcpServer(cwd, input.threadKey, {
      includeWebSearch: true,
      abortSignal: signal,
      omit: o.native.flatMap((n) => NATIVE_FILE_OPS[n]),
    }),
    "file-ops",
  );
  await add(createTodoMcpServer(input.threadKey), "todo");
  if (reaches("session-tools", kind)) await add(createSessionToolsMcpServer(input.threadKey, input.userWaiting !== undefined), "session-tools");
  if (reaches("directives", kind)) await add(createDirectivesMcpServer(), "directives");
  await add(createProjectRegistryMcpServer(input.threadKey, cwd), "projects");
  await add(createMaintenanceMcpServer(), "maintenance");
  await add(createSkillInvokeMcpServer(cwd, { channel: input.channel, threadKey: input.threadKey, adapter: o.adapter, turn: kind }), "skills");
  await add(createReplyIntentMcpServer(o.onReplyIntent, input.reportOmittable === true ? { onReport: o.onReport } : undefined), "reply-intent");
  if (input.sendAttachment !== undefined) await add(createSendFileMcpServer(input.sendAttachment, new Set<string>()), "send-file");
  const notifyOwner = createNotifyOwnerMcpServer(input);
  if (notifyOwner !== undefined) await add(notifyOwner, "notify-owner");
  await add(createToolRecallMcpServer(input), "tool-recall");
  if (input.presentOptions !== undefined) {
    await add(createPromptOptionsMcpServer(input.presentOptions, new Set<string>(), input.threadKey, o.fallbackQuestions), "prompt-options");
  }
  if (reaches("agents", kind)) await add(createSpawnAgentMcpServer(input), "agents", JOB_OWNING_TOOL_CALL_TIMEOUT_MS());
  if (reaches("workers", kind)) await add(createWorkerMcpServer(input), "workers");
  if (reaches("endpoints", kind)) await add(createEndpointToolsMcpServer(), "endpoints");
  if (reaches("commands", kind)) await add(createCommandToolsMcpServer(), "commands");
  if (reaches("mcp-admin", kind)) await add(createMcpAdminMcpServer(cwd), "mcp-admin");
  if (reaches("model-settings", kind)) await add(createModelSettingsMcpServer(input.cwd ?? process.cwd(), input.modelSelection), "model-settings");
  if (reaches("home-widgets", kind)) await add(createHomeWidgetsMcpServer(), "home-widgets");
  if (reaches("external-mcp", kind) || isProjectMcpCwd(input.cwd)) {
    for (const server of await getConnectedExternalMcpBridges(input.cwd)) {
      // 죽은 외부 서버 하나가 턴을 무너뜨리지 않게 — 이 턴에서 빼고 놓는다(내장과 같은 규칙).
      if ((await probeBridgeTools(server)) === null) await server.close();
      else out.push({ server, external: true });
    }
  }
  if (reaches("update-self", kind)) {
    await add(createUpdateSelfMcpServer(notifyDestFromCoords(input.channel, input.threadKey, input.channelAddress)), "update-self");
  }
  if (reaches("plugins", kind)) {
    for (const [name, config] of Object.entries(input.extraMcpServers ?? {})) {
      out.push({ server: await adaptSharedClaudeMcpServer(config, name, undefined, signal), external: true });
    }
  }
  await add(createFindCapabilitiesMcpServer(out.map((s) => s.server.name), undefined, input.extraMcpServers, { cwd, turn: kind }), "find-capabilities");
  return out;
};

export interface ExecutorBridge {
  url: string;
  headers: Record<string, string>;
  /** 상대에게 보이는 도구들. */
  list: readonly Tool[];
  /** 실행을 받기 시작한다 — 요청을 넘기기 전에는 목록만 준다(넘기기 전에 효과가 생기면 재실행 금지 경계가 무너진다). */
  start(): void;
  /** 토큰을 폐기하고 연결을 닫는다. 도는 호출은 턴 신호가 끊는다. */
  close(): Promise<void>;
}

/** 상대의 시한보다 오래 걸리는 호출을 이어 받는 도구 — `toolCallMs` 를 준 실행기에만 보인다. */
const LATE_TOOL = "await_tool_result";
const LATE_TOOL_DEF: Tool = {
  name: LATE_TOOL,
  description: "오래 걸려 «아직 실행 중» 으로 돌아온 도구 호출의 결과를 이어서 기다려 받습니다. 원래 도구를 다시 부르지 말고 이것을 쓰세요. 아직이면 다시 부르면 됩니다.",
  inputSchema: { type: "object", properties: { call_id: { type: "string" } }, required: ["call_id"] },
};
/** 스스로 «아직 진행 중» 을 말할 줄 아는 기다림 도구의 대기 초(이름·생략 때 값). 결과를 넘기는 순간 정산되므로, 이어 받기에 맡기지 않고 **다리보다 먼저** 답하게 줄인다. */
const WAITS: Record<string, { arg: string; omitted: number }> = {
  wait_for_worker: { arg: "timeout_seconds", omitted: JOIN_WAIT_TIMEOUT_MS / 1000 },
  BashOutput: { arg: "wait_seconds", omitted: 0 },
};
/** 그 도구들이 시한을 알아채고(200ms 간격) 답을 만들어 돌려줄 여유. */
const WAIT_MARGIN_MS = 3_000;

const failed = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

export const startExecutorBridge = async (o: {
  input: RegionASdkInput;
  cwd: string;
  servers: readonly ExecutorToolServer[];
  signal: AbortSignal;
  /** 상대가 호출 하나를 기다리는 시간(`limits.toolCallMs`). */
  toolCallMs?: number;
  /** 관측·기록 — 상대가 돌린 도구와 같은 곳으로 간다. */
  onStart: (id: string, name: string, args: Record<string, unknown>) => void;
  onEnd: (id: string, ok: boolean, output: string) => void;
}): Promise<ExecutorBridge> => {
  const { input, signal, toolCallMs } = o;
  /** 보이는 이름 → 실행할 곳. 겹치는 이름은 `<서버>__<도구>` 로 가른다(먼저 온 코어 도구가 제 이름을 갖는다). */
  const table = new Map<string, { entry: ExecutorToolServer; name: string }>();
  const tools: Tool[] = toolCallMs === undefined ? [] : [LATE_TOOL_DEF];
  const taken = (name: string): boolean => table.has(name) || (toolCallMs !== undefined && name === LATE_TOOL);
  for (const entry of o.servers) {
    let listed: Awaited<ReturnType<MCPServer["listTools"]>>;
    try {
      listed = await entry.server.listTools();
    } catch (e) {
      console.warn(`[executor-bridge] '${entry.server.name}' 도구 목록을 못 읽어 이 턴에서 뺍니다: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    for (const t of listed) {
      const shown = taken(t.name) ? `${entry.server.name}__${t.name}` : t.name;
      if (table.has(shown)) continue;
      table.set(shown, { entry, name: t.name });
      tools.push({ ...(t as unknown as Tool), name: shown });
    }
  }

  let open = false;
  let seq = 0;
  /** 상대의 시한을 넘겨 아직 도는 호출. */
  const late = new Map<string, Promise<CallToolResult>>();
  const inTime = async (id: string, running: Promise<CallToolResult>): Promise<CallToolResult> => {
    if (toolCallMs === undefined) return running;
    let timer: NodeJS.Timeout | undefined;
    const got = await Promise.race([running, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), toolCallMs); })]);
    clearTimeout(timer);
    if (got !== undefined) { late.delete(id); return got; }
    late.set(id, running);
    return { content: [{ type: "text", text: `아직 실행 중입니다(call_id: ${id}). 다시 실행하지 말고 ${LATE_TOOL} 을 {"call_id":"${id}"} 로 불러 이어서 기다리세요. 끝나면 원래 결과가 그대로 옵니다.` }] };
  };
  const call = async (shown: string, args: Record<string, unknown>): Promise<CallToolResult> => {
    if (toolCallMs !== undefined && shown === LATE_TOOL) {
      const id = String(args.call_id);
      const running = late.get(id);
      return running === undefined ? failed(`Unknown or already delivered call_id: ${id}`) : inTime(id, running);
    }
    const hit = table.get(shown);
    if (hit === undefined) return failed(`Unknown tool: ${shown}`);
    if (!open || signal.aborted) return failed("This turn is not running, so the tool was not executed.");
    const id = `bridge-${++seq}`;
    return inTime(id, runTool(id, hit, args));
  };
  /** 남은 시간에 맞춘 인자 — 훅이 쓴 시간까지 뺀다. */
  const waitWithin = ({ entry, name }: { entry: ExecutorToolServer; name: string }, args: Record<string, unknown>, startedAt: number): Record<string, unknown> => {
    const w = entry.external ? undefined : WAITS[name];
    if (w === undefined || toolCallMs === undefined) return args;
    const room = Math.max(0, Math.floor((startedAt + toolCallMs - WAIT_MARGIN_MS - Date.now()) / 1000));
    return Number(args[w.arg] ?? w.omitted) > room ? { ...args, [w.arg]: room } : args;
  };
  const runTool = async (id: string, { entry, name }: { entry: ExecutorToolServer; name: string }, args: Record<string, unknown>): Promise<CallToolResult> => {
    const startedAt = Date.now();
    const hook = { toolName: name, toolInput: args, cwd: o.cwd, channel: input.channel, threadKey: input.threadKey };
    o.onStart(id, name, args);
    const end = (r: CallToolResult, text: string): CallToolResult => {
      o.onEnd(id, r.isError !== true, text);
      return r;
    };
    const refuse = (text: string): CallToolResult => end(failed(text), text);
    try {
      const pre = await runPreToolUseHooks(hook);
      if (pre.block) return refuse(`${formatToolBlock(name, pre.blockReason)}\n정책이 거부했습니다. 우회하지 말고 나머지를 마친 뒤 못 한 일을 보고하세요.`);
      // ★훅을 기다리는 사이 턴이 끝났으면 실행하지 않는다 — 이 검사와 `callTool` 사이에 await 가 없다.
      if (signal.aborted) return refuse("The turn ended before this tool started, so it was not executed.");
      markToolDispatch(input.replay, name, isReplaySafeTool({ external: entry.external, readOnlyByName: isReadOnlyTool(name) }));
      const result = await entry.server.callTool(name, waitWithin({ entry, name }, args, startedAt));
      const { text, media } = splitMcpToolContent(result);
      const shownText = text !== "" ? text : emptyToolText(result, media.length);
      void runPostToolUseHooks({ ...hook, toolResponse: shownText });
      return end({ content: result as unknown as CallToolResult["content"] }, shownText);
    } catch (e) {
      const text = `Error: ${e instanceof Error ? e.message : String(e)}`;
      void runPostToolUseHooks({ ...hook, toolResponse: text });
      return refuse(text);
    }
  };

  const token = randomBytes(32).toString("base64url");
  const want = Buffer.from(`Bearer ${token}`);
  const authorized = (h: string | undefined): boolean => {
    const got = Buffer.from(h ?? "");
    return got.length === want.length && timingSafeEqual(got, want);
  };
  let closed = false;
  // 요청마다 서버·전송을 새로 만든다(상태 없음) — 상대가 연결을 끊었다 이어도 같은 턴이면 그대로 받는다.
  const web = http.createServer((req, res) => {
    void (async () => {
      if (closed || !authorized(req.headers.authorization)) return void res.writeHead(401).end();
      if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
      const mcp = new Server({ name: "tiguclaw", version: "1.0.0" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
      // ★상대가 호출을 먼저 끊어도 실행은 끝까지 둔다 — 요청 신호(`extra.signal`)를 일부러 안 쓴다. 턴이 끝나면 턴 신호가 끊는다.
      mcp.setRequestHandler(CallToolRequestSchema, (r) => call(r.params.name, r.params.arguments ?? {}));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => void mcp.close());
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    })().catch((e: unknown) => {
      console.warn(`[executor-bridge] 요청 처리 실패: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  web.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    web.once("error", reject);
    web.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(web.address() as AddressInfo).port}/mcp`,
    headers: { Authorization: `Bearer ${token}` },
    list: tools,
    start: () => { open = true; },
    close: async () => {
      closed = true;
      const done = new Promise<void>((resolve) => web.close(() => resolve()));
      web.closeAllConnections();
      await done;
    },
  };
};
