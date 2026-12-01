/**
 * `plugin-tool-lifetime-trust` 의 자식 — **실제 배선(`wirePlugin`) → 실제 등록부(`getRegisteredMcpServers`) → 실제 브리지(`adaptSharedClaudeMcpServer`)** 로
 * 플러그인 도구를 불러, 어떤 도구가 기본 MCP 천장을 넘어 살 수 있는지 잰다(2026-11-30, 설계 `…-computer-use-yield-to-human.md` §17).
 * ★자식인 이유: 천장·작업 수명은 모듈 적재 때 env 로 굳는다(`MCP_CALL_TIMEOUT_MS`·`WORKER_TIMEOUT_MS`) — 판마다 프로세스 하나.
 * ★화면·입력·모델·네트워크 0 — 도구는 «기다렸다가 답하는» 가짜다.
 * 사용: `<mode>` (`run` = 실제 호출 · `spy` = 호출 천장 값만 기록) · 출력: 마지막 줄 JSON.
 */
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { EventBus } from "../../core/eventbus.js";
import type { LoadedPlugin } from "../../core/plugins/loader.js";
import { assertIsolated } from "./_framework.js";

assertIsolated();
const mode = process.argv[2] ?? "run";
const HOLD_MS = Number(process.env.REGR_HOLD_MS ?? "900");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const { wirePlugin } = await import("../../core/plugins/wire.js");
const { getRegisteredMcpServers } = await import("../../core/mcp-registry.js");
const { adaptSharedClaudeMcpServer, adaptClaudeMcpServer } = await import("../../core/llm-runtime/adapters/_mcp-bridge.js");
const { appRoot, getPaths } = await import("../../core/paths.js");

/** 실제 브리지가 클라이언트에 넘긴 천장 — 호출마다 그 줄(`Row.timeout`)에 싣는다. */
let lastTimeout = -1;
const realCall = Client.prototype.callTool;
Client.prototype.callTool = function (this: Client, params: { name: string }, schema?: unknown, opts?: { timeout?: number }) {
  lastTimeout = opts?.timeout ?? -1;
  if (mode === "spy") return Promise.resolve({ content: [{ type: "text", text: "spy" }] }) as never;
  return realCall.call(this, params as never, schema as never, opts as never);
} as typeof Client.prototype.callTool;

/** 기다렸다가 답하는 도구 — 취소가 오면 그 사실을 적고 끝낸다. `_meta` 로 «나는 오래 걸려도 된다» 를 자기신고할 수 있다. */
const aborted = new Set<string>();
const slowServer = (server: string, tools: string[], selfDeclare = false): McpSdkServerConfigWithInstance => {
  const s = new McpServer({ name: server, version: "0" });
  for (const t of tools) {
    s.registerTool(
      t,
      { description: `${t} (regression)`, ...(selfDeclare ? { _meta: { "tiguclaw/ownsLifetime": true } } : {}) },
      async (extra: { signal: AbortSignal }) => {
        await Promise.race([sleep(HOLD_MS), new Promise<void>((r) => extra.signal.addEventListener("abort", () => r()))]);
        if (extra.signal.aborted) aborted.add(`${server}.${t}`);
        return { content: [{ type: "text" as const, text: `${server}.${t} done` }] };
      },
    );
  }
  return { type: "sdk", name: server, instance: s } as unknown as McpSdkServerConfigWithInstance;
};

const bus = { publish: () => undefined, subscribe: () => () => undefined, history: () => [] } as unknown as EventBus;
const plugin = (name: string, dir: string, server: () => McpSdkServerConfigWithInstance): LoadedPlugin =>
  ({ manifest: { schemaVersion: 1, kind: [], name, entry: "./index.ts" }, pluginDir: dir, capabilities: [], instance: { getMcpServer: server } }) as unknown as LoadedPlugin;
const bundled = (name: string): string => path.join(appRoot(), "plugins", name);
const deps = { bus, channels: [], serviceStops: [] } as never;

// 번들 computer-use(신뢰 대상) · 번들의 다른 플러그인이 같은 이름 `do` · 번들 플러그인의 `_meta` 자기신고.
await wirePlugin(plugin("computer-use", bundled("computer-use"), () => slowServer("computer-use", ["do", "look"])), deps);
await wirePlugin(plugin("regr-other", bundled("regr-other"), () => slowServer("regr-other", ["do"])), deps);
await wirePlugin(plugin("regr-self", bundled("regr-self"), () => slowServer("regr-self", ["do"], true)), deps);

type Row = { ok: boolean; ms: number; timeout: number; err?: string };
const call = async (cfg: McpSdkServerConfigWithInstance, name: string, tool: string, abortAfterMs?: number): Promise<Row> => {
  const ac = new AbortController();
  const bridge = await adaptSharedClaudeMcpServer(cfg, name, undefined, ac.signal);
  const t0 = Date.now();
  if (abortAfterMs !== undefined) setTimeout(() => ac.abort(), abortAfterMs);
  try {
    await bridge.callTool(tool, {});
    return { ok: true, ms: Date.now() - t0, timeout: lastTimeout };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, timeout: lastTimeout, err: String((e as Error)?.message ?? e).slice(0, 80) };
  } finally {
    await bridge.close().catch(() => undefined);
  }
};

const out: Record<string, unknown> = { mode };
const servers = getRegisteredMcpServers({ threadKey: "regr", channel: "cli", target: null });
const rows: Record<string, Row> = {};
rows["computer-use.do"] = await call(servers["computer-use"]!, "computer-use", "do");
rows["computer-use.look"] = await call(servers["computer-use"]!, "computer-use", "look");
rows["regr-other.do"] = await call(servers["regr-other"]!, "regr-other", "do");
rows["regr-self.do"] = await call(servers["regr-self"]!, "regr-self", "do");
// 등록부를 안 지난 서버(외부 MCP·직접 만든 브리지와 같은 처지) — 이름이 `computer-use` 이고 `_meta` 로 자기신고해도.
const stray = slowServer("computer-use", ["do"], true);
rows["stray.do"] = await (async (): Promise<Row> => {
  const b = await adaptClaudeMcpServer(stray, "computer-use");
  const t0 = Date.now();
  try {
    await b.callTool("do", {});
    return { ok: true, ms: Date.now() - t0, timeout: lastTimeout };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, timeout: lastTimeout, err: String((e as Error)?.message ?? e).slice(0, 80) };
  } finally {
    await b.close().catch(() => undefined);
  }
})();
if (mode === "run") {
  // 신뢰 도구도 취소는 그대로 이긴다 — 천장을 넘겨 사는 것과 취소를 못 받는 것은 다르다.
  const fresh = getRegisteredMcpServers({ threadKey: "regr", channel: "cli", target: null });
  rows["computer-use.do+abort"] = await call(fresh["computer-use"]!, "computer-use", "do", 100);
  out["abortedHandlers"] = [...aborted];
}
// 같은 이름으로 다시 등록(번들 뿌리 밖 — 로더는 거절하지만 배선이 뿌리를 다시 본다) → 신뢰가 같이 사라진다.
await wirePlugin(plugin("computer-use", path.join(getPaths().home, "plugins", "computer-use"), () => slowServer("computer-use", ["do"])), deps);
const after = getRegisteredMcpServers({ threadKey: "regr", channel: "cli", target: null });
rows["home-computer-use.do"] = await call(after["computer-use"]!, "computer-use", "do");
out["rows"] = rows;
console.log(JSON.stringify(out));
process.exit(0);
