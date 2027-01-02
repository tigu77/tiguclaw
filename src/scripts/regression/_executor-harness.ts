/**
 * 외부 실행기 회귀의 공용 자리 (2026-12-23) — 격리 홈에 **모의 실행기 플러그인**을 쓰고 실제 로더·배선·`runRegionA` 로 돌린다.
 * 모의 실행기의 행동은 `globalThis.__regrExec[플러그인]` 이 정한다(검사가 바꿔 끼운다). 모델·네트워크 0.
 *
 * 내장 어댑터 자리는 `fake` 가 대신한다 — 외부 실행기 id 는 실제 연결부(`runPluginExecutor`)로 그대로 보낸다.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Executor, ExecutorOpenOptions, ExecutorPrompt, ExecutorResult, ExecutorSession } from "../../core/llm-runtime/executor-registry.js";
import { childCollector } from "./_child-checks.js";
import { assertIsolated } from "./_framework.js";

assertIsolated();
export const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "executor-"));
process.env.TIGUCLAW_HOME = home;
process.chdir(home);
for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) delete process.env[k];
globalThis.fetch = (async () => { throw new Error("regression: network is off"); }) as typeof fetch;

export interface MockBehavior {
  native?: Executor["native"];
  limits?: Executor["limits"];
  open: Executor["open"];
}
const behaviors: Record<string, MockBehavior> = {};
(globalThis as Record<string, unknown>).__regrExec = behaviors;

/** 모의 실행기 플러그인 하나를 홈에 쓴다 — 본체 파일은 건드리지 않는다. */
export const writeMockPlugin = (name: string, needs: unknown = { executor: true }): void => {
  const dir = path.join(home, "plugins", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name, version: "0.0.0", type: "module",
    tiguclaw: { schemaVersion: 1, kind: "service", name, entry: "index.js", needs },
  }));
  writeFileSync(path.join(dir, "index.js"), `export default class X {
  getExecutor() {
    const b = () => globalThis.__regrExec[${JSON.stringify(name)}];
    return {
      get native() { return b()?.native ?? ["files", "search"]; },
      get limits() { return b()?.limits ?? { promptBytes: 180000, systemBytes: 160000 }; },
      open: (o) => b().open(o),
    };
  }
}
`);
};

export const settings = (extra: Record<string, unknown> = {}): void =>
  writeFileSync(path.join(home, "settings.json"), JSON.stringify({
    models: {
      default: "main",
      providers: { ex: { adapter: "plugin:regr-exec" }, ex2: { adapter: "plugin:regr-exec-2" } },
      profiles: { main: { pool: ["ex:m1"] }, both: { pool: ["ex:m1", "anthropic:fallback"] }, base: { pool: ["anthropic:base"] } },
      ...extra,
    },
  }));
settings();

const { initStore } = await import("../../store/sessions.js");
initStore();
export const { getEventBus } = await import("../../core/eventbus.js");
const { loadPlugins } = await import("../../core/plugins/loader.js");
const { wirePlugin } = await import("../../core/plugins/wire.js");
export const rt = await import("../../core/llm-runtime/index.js");
export const registry = await import("../../core/llm-runtime/executor-registry.js");
const { injectRegressionExecutor } = await import("../../core/llm-runtime/regression-model-guard.js");
export const exec = await import("../../core/llm-runtime/adapters/plugin-executor.js");

export const serviceStops: { name: string; stop: () => Promise<void> }[] = [];
export type Wired = Awaited<ReturnType<typeof wirePlugin>>;
export const wire = (name: string, inject = true): Promise<Wired> => wireFrom(path.join(home, "plugins"), name, inject);
/** 폴더를 정해서 — 번들 플러그인 자체를 볼 때. */
export const wireFrom = async (root: string, name: string, inject = true): Promise<Wired> => {
  const lp = (await loadPlugins(root, getEventBus())).find((p) => p.manifest.name === name);
  if (lp === undefined) throw new Error(`fixture ${name} did not load`);
  const w = await wirePlugin(lp, { bus: getEventBus(), channels: [], serviceStops: serviceStops as never });
  const e = registry.getExecutor(`plugin:${name}`);
  if (inject && e !== undefined) injectRegressionExecutor(e);
  return w;
};

export type Fake = Parameters<typeof rt.__setAdapterForTest>[0];
export const builtinCalls: string[] = [];
let fake: Fake = async (_a, i) => ({ text: "builtin", model: i.model ?? "", sessionId: "builtin-1" });
export const setFake = (f: Fake): void => { fake = f; };
rt.__setAdapterForTest(async (a, i) => {
  if (registry.isExecutorId(a)) return exec.runPluginExecutor(a, i);
  builtinCalls.push(`${i.provider ?? a}:${i.model ?? ""}`);
  return fake(a, i);
});

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const until = async (f: () => boolean, ms = 5_000): Promise<boolean> => {
  const t0 = Date.now();
  while (!f()) { if (Date.now() - t0 > ms) return false; await sleep(5); }
  return true;
};

/** 부른 것을 전부 적는 모의 실행기. `send` 의 행동만 넘기면 나머지는 정상이다. */
export interface Seen {
  opens: ExecutorOpenOptions[];
  sends: ExecutorPrompt[];
  steers: ExecutorPrompt[];
  closes: number;
}
export const mock = (o: {
  open?: (opts: ExecutorOpenOptions, seen: Seen) => Promise<ExecutorResult | void>;
  send?: (p: ExecutorPrompt, opts: ExecutorOpenOptions, seen: Seen) => Promise<ExecutorResult>;
  steer?: (p: ExecutorPrompt, seen: Seen) => Promise<"sent" | "ended">;
  close?: () => Promise<void>;
  /** 상대가 알려 준 지금의 설정 — 코어가 읽을 때마다 부른다. */
  applied?: () => ExecutorSession["applied"];
  native?: Executor["native"];
  limits?: Executor["limits"];
} = {}): Seen & MockBehavior => {
  const seen: Seen = { opens: [], sends: [], steers: [], closes: 0 };
  return Object.assign(seen, {
    ...(o.native !== undefined ? { native: o.native } : {}),
    ...(o.limits !== undefined ? { limits: o.limits } : {}),
    open: async (opts: ExecutorOpenOptions) => {
      seen.opens.push(opts);
      const early = await o.open?.(opts, seen);
      if (early !== undefined && !early.ok) return early;
      return {
        ok: true as const,
        session: {
          get applied() { return o.applied?.(); },
          send: async (p: ExecutorPrompt) => {
            seen.sends.push(p);
            return o.send !== undefined ? o.send(p, opts, seen) : { ok: true as const, text: "ok" };
          },
          ...(o.steer !== undefined ? { steer: async (p: ExecutorPrompt) => { seen.steers.push(p); return o.steer!(p, seen); } } : {}),
          close: async () => { seen.closes += 1; await o.close?.(); },
        },
      };
    },
  });
};
export const use = <T extends MockBehavior>(name: string, b: T): T => { behaviors[name] = b; return b; };

/** 다리에 붙는 상대 역할 — 실제 HTTP 로 목록·호출한다. */
export const connect = async (tools: { url: string; headers: Record<string, string> }) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "regr", version: "0" });
  const http = await import("node:http");
  // 전역 fetch 는 막혀 있다 — 루프백 다리만 node http 로 부른다.
  const viaHttp = (url: string | URL, init?: RequestInit): Promise<Response> => new Promise((resolve, reject) => {
    const req = http.request(url, { method: init?.method ?? "GET", headers: Object.fromEntries(new Headers(init?.headers)) }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("end", () => {
        const status = res.statusCode ?? 500;
        resolve(new Response(status === 202 || status === 204 ? null : Buffer.concat(parts), { status, headers: res.headers as Record<string, string> }));
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    init?.signal?.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
    req.end(init?.body as string | undefined);
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(tools.url), { requestInit: { headers: tools.headers }, fetch: viaHttp }));
  const text = (r: unknown): string => ((r as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("");
  return {
    names: async () => (await client.listTools()).tools.map((t) => t.name).sort(),
    tools: async () => (await client.listTools()).tools,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
      return { error: r.isError === true, text: text(r) };
    },
    close: () => client.close(),
  };
};

type RunIn = Parameters<typeof rt.runRegionA>[0];
type RunOpts = Parameters<typeof rt.runRegionA>[1];
export interface Ran { out?: Awaited<ReturnType<typeof rt.runRegionA>>; error?: Error }
/** 작업 폴더는 홈과 다른 곳 — 같으면 홈 설정이 프로젝트 층으로 한 번 더 읽혀 훅이 두 번 돈다(내장도 같다). */
export const work = path.join(home, "work");
mkdirSync(work, { recursive: true });
/** 턴 하나 — 던진 것은 값으로. */
export const run = async (input: Partial<RunIn> & { text: string }, opts?: RunOpts): Promise<Ran> => {
  try {
    return { out: await rt.runRegionA({ threadKey: "dashboard:regr", channel: "dashboard", cwd: work, ...input } as RunIn, opts) };
  } catch (e) {
    return { error: e instanceof Error ? e : new Error(String(e)) };
  }
};
export const events: { type: string; payload: Record<string, unknown> }[] = [];
getEventBus().subscribe((e: { type: string; payload: unknown }) => { events.push({ type: e.type, payload: (e.payload ?? {}) as Record<string, unknown> }); });
export const logs: string[] = [];
for (const k of ["warn", "error"] as const) {
  const real = console[k].bind(console);
  console[k] = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); if (process.env.REGR_VERBOSE === "1") real(...a); };
}
export const db = async (): Promise<import("better-sqlite3").Database> => new (await import("better-sqlite3")).default(path.join(home, "data", "tiguclaw.db"), { readonly: true });
export const { check, done } = childCollector();
export const settle = async (): Promise<void> => { await sleep(30); };
