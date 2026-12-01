/**
 * claude-agent-sdk 의 in-process McpServer (McpSdkServerConfigWithInstance)를
 * @openai/agents 의 MCPServer 인터페이스로 어댑팅하는 in-memory bridge.
 *
 * 진실 소스: `_workspace/codex_strengthening_architect_contract.md` §4.2 (옵션 C).
 *
 * 동작:
 *  - `McpSdkServerConfigWithInstance.instance` (표준 MCP `McpServer`) 와
 *    `@modelcontextprotocol/sdk/client` 의 `Client` 를 `InMemoryTransport` 양 끝으로
 *    연결 → client 측의 listTools/callTool 을 @openai/agents 의 MCPServer 시그니처로
 *    노출. 별도 프로세스 0, transport 외부 노출 0.
 *
 * 사용: codex 어댑터에서 claude 와 동일한 memoryMcpServer 를 사용하기 위해
 *       `await adaptClaudeMcpServer(memoryMcpServer, "memory")` 로 변환.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { MCPServer } from "@openai/agents-core";

// MCPTool / CallToolResultContent 는 @openai/agents-core 의 index re-export 에
// 부재 (`mcp.d.ts` 내부 타입). listTools/callTool 반환 shape 만 호환되면 충분 —
// `unknown[]` / `unknown` 으로 좁히고 호출처에서 SDK 가 검증.
type MCPTool = Awaited<ReturnType<MCPServer["listTools"]>>[number];
type CallToolResultContent = Awaited<ReturnType<MCPServer["callTool"]>>;

// 무한 상한을 유한 수로 환산하는 **단일 판단** — 여기서 다시 만들면 한쪽만 늙는다.
// (`worker-jobs` 는 어댑터를 정적 import 하지 않으므로 순환 없음.)
import { asFiniteTimeoutMs, JOB_OWNING_TOOL_CALL_TIMEOUT_MS } from "../../worker-jobs.js";
import { lifetimeToolsOf } from "../../mcp-registry.js";

// MCP callTool 타임아웃 (2026-06-20, 본질 수정) — in-process bridge 라 네트워크 0,
// 도구 *자체* 타임아웃(Bash execFile 120s/max 600s 등)이 진짜 경계다. MCP SDK 기본
// 60s 를 그대로 두면 60s 넘는 정상 도구(예: `npx quartz build`)가 매번 false "MCP
// timeout" 으로 잘려 재시도 폭주·혼란을 부른다 (2026-06-19 위키 빌드 11h outage 의
// 본질). Bash max(600s)보다 넉넉히 잡아 도구 자체 타임아웃이 먼저 발화하게 한다.
// env `MCP_CALL_TIMEOUT_MS` override (양의 정수만).
const MCP_CALL_TIMEOUT_MS = ((): number => {
  const raw = process.env.MCP_CALL_TIMEOUT_MS;
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 660_000; // 11분 (Bash max 600s + 여유)
})();

// callTool 진단 트레이스 (2026-07-03) — 병렬 callTool 이 InMemoryTransport 응답을
// 못 받고 hang 하는지 추적. loop-diag 로 "callTool never-resolve + 루프 idle" 까지
// 좁힌 뒤, 여기서 요청별 SEND/RECV·동시성(inflight)을 찍어 *어느 요청이 응답을 못
// 받나* 를 직접 관측한다. env `MCP_BRIDGE_TRACE=1` 일 때만 (평시 오버헤드 0).
const MCP_BRIDGE_TRACE = process.env.MCP_BRIDGE_TRACE === "1";
let bridgeReqSeq = 0;

type CancellableBridge = MCPServer & {
  callToolWithSignal: (toolName: string, args: Record<string, unknown> | null, signal?: AbortSignal) => Promise<CallToolResultContent>;
};

export const adaptClaudeMcpServer = async (
  config: McpSdkServerConfigWithInstance,
  name: string,
  /**
   * 이 브리지의 callTool 상한(ms). 미지정 = MCP_CALL_TIMEOUT_MS(11분).
   *
   * ★불변식: **바깥 경계는 안쪽 경계보다 넉넉해야 한다.** 위 상수 주석의 근거 그대로다
   *  (2026-06-19 위키 11h outage = MCP 60s 가 정상 도구를 잘라 재시도 폭주). 그런데 그
   *  불변식이 도구마다 다르다 — 백그라운드 잡을 소유하는 도구(spawn_agent)의 **진짜
   *  경계는 잡의 상한(WORKER_TIMEOUT_MS)** 이라, 11분 천장은 다시 "바깥이 더 조임"
   *  이 된다. 그런 브리지는 자기 안쪽 경계에 맞춰 여기로 넉넉한 값을 넘긴다.
   */
  callTimeoutMs?: number,
  signal?: AbortSignal,
): Promise<CancellableBridge> => {
  // ★`Infinity` 를 **폴백으로 떨어뜨리면 안 된다** (2026-08-22 상한 무한화). 종전 가드는
  //  `Number.isFinite` 라 무한 천장이 들어오면 조용히 `MCP_CALL_TIMEOUT_MS`(11분)로 내려갔다.
  //  그러면 잡 상한이 무한인데 **바깥 MCP 천장이 11분** = 가장 바깥이 가장 조이는 배치가 되어
  //  2026-07-28 사고(정상 진행 중인 작업을 바깥이 자르고 모델이 재실행)가 그대로 재현된다.
  //  무한은 "값이 없다" 가 아니라 "가장 느슨하다" 이므로 실질-무한 유한값으로 환산한다.
  const callTimeout =
    typeof callTimeoutMs === "number" && callTimeoutMs > 0
      ? asFiniteTimeoutMs(callTimeoutMs)
      : MCP_CALL_TIMEOUT_MS;
  // ★**자기 수명을 가진 도구**는 잡 소유 천장을 받는다 (2026-11-30, 설계 `…-computer-use-yield-to-human.md` §16·§17). 위 불변식(바깥 ≥ 안쪽)의
  //  도구별 적용이다 — 그 도구의 진짜 경계는 자기 종료 조건(사람의 중지·취소·턴 종료…)이라 11분 천장은 «바깥이 더 조임» 이 된다.
  //  ★누가 정하나: 코어 등록부(`mcp-registry.ts` `lifetimeToolsOf` — 번들 플러그인만, 이 **인스턴스**에 묶임). 도구의 자기신고는 보지 않는다.
  //  ★이 브리지의 기본 천장보다 조이지 않는다(`max`) — 설치자가 작업 수명을 짧게 둔 설치에서 그 도구만 더 일찍 잘리는 역전을 막는다.
  const lifetimeTools = lifetimeToolsOf(config);
  // 호출 옵션은 **한 곳에서** — 추적·일반 두 갈래가 같은 천장·신호를 쓴다(§17 R1-6).
  const callOptions = (toolName: string, callSignal?: AbortSignal): { timeout: number; signal?: AbortSignal } => ({
    timeout: lifetimeTools.has(toolName) ? Math.max(callTimeout, asFiniteTimeoutMs(JOB_OWNING_TOOL_CALL_TIMEOUT_MS())) : callTimeout,
    ...(callSignal === undefined ? {} : { signal: callSignal }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const client = new Client(
    { name: `tiguclaw-codex-bridge-${name}`, version: "1.0.0" },
    { capabilities: {} },
  );

  let connected = false;
  let inFlight = 0; // 이 브리지의 동시 in-flight callTool 수 (트레이스용).

  // ★in-flight 연결을 memo 한다 (2026-08-10). 이전엔 `if (connected) return` 뒤에
  //  await 하고 나서야 `connected = true` 라, **연결이 끝나기 전에** 들어온 두 번째
  //  호출이 그 가드를 그대로 통과해 `connect()` 를 또 불렀다(check-then-act). MCP
  //  Protocol 은 두 번째 connect 를 "Already connected to a transport" 로 던진다.
  //  한 턴 안에서도 listTools/callTool 이 겹치면 성립하는 잠복 경합이었다.
  //  실패 시 promise 를 버려 다음 호출이 다시 시도하게 한다(영구 고장 방지).
  let connecting: Promise<void> | null = null;
  const ensureConnected = async (): Promise<void> => {
    if (connected) return;
    if (connecting === null) {
      connecting = Promise.all([
        config.instance.connect(serverTransport),
        client.connect(clientTransport),
      ])
        .then(() => {
          connected = true;
        })
        .catch((e: unknown) => {
          connecting = null;
          throw e;
        });
    }
    await connecting;
  };

  const callToolWithSignal = async (
    toolName: string,
    args: Record<string, unknown> | null,
    callSignal?: AbortSignal,
  ): Promise<CallToolResultContent> => {
    callSignal?.throwIfAborted();
    await ensureConnected();
    callSignal?.throwIfAborted();
    if (!MCP_BRIDGE_TRACE) {
      const res = await client.callTool(
        { name: toolName, arguments: args ?? {} },
        undefined,
        callOptions(toolName, callSignal),
      );
      return res.content as CallToolResultContent;
    }
    // 트레이스 경로: SEND/RECV 를 요청ID·동시성과 함께 찍는다. p 에 settle 로거를
    // 별도로 붙여, 호출측(codex 8분 race)이 abandon 해도 *실제* settle 시각을
    // 잡는다 — never-resolve 면 RECV 가 영영 안 찍혀 그게 곧 hung 요청의 증거.
    const reqId = ++bridgeReqSeq;
    inFlight += 1;
    const t0 = Date.now();
    console.log(`[mcp-bridge] SEND #${reqId} ${name}.${toolName} inflight=${inFlight}`);
    const p = client.callTool(
      { name: toolName, arguments: args ?? {} },
      undefined,
      callOptions(toolName, callSignal),
    );
    p.then(
      () => {
        inFlight -= 1;
        console.log(
          `[mcp-bridge] RECV #${reqId} ${name}.${toolName} ok ${Date.now() - t0}ms inflight=${inFlight}`,
        );
      },
      (e: unknown) => {
        inFlight -= 1;
        console.log(
          `[mcp-bridge] RECV #${reqId} ${name}.${toolName} ERR ${Date.now() - t0}ms ${e instanceof Error ? e.message : String(e)} inflight=${inFlight}`,
        );
      },
    );
    const res = await p;
    return res.content as CallToolResultContent;
  };

  return {
    // ★목록 캐시 끔(2026-10-26) — @openai/agents 는 `cacheToolsList` 인 서버의 목록을 **프로세스 전역**에 서버 이름 키로 둔다
    //  (agents-core `mcp.js` `getMcpToolsFromServer` · `mcpToolCache.js`). 이 브리지는 턴마다 새로 만들고 같은 이름이라도 턴 종류에
    //  따라 도구가 다르다(`agents` 의 `steer_worker` 는 매니저 턴에만) — 첫 턴의 목록이 이후 모든 턴에 재사용돼, 매니저 턴 뒤 메인 턴이
    //  «Duplicate tool names: steer_worker» 로 모델 호출 없이 죽고 거꾸로면 매니저가 `steer_worker` 를 잃었다. 목록의 수명 = 이
    //  브리지(턴)의 수명이라 전역에 둘 것이 없다 — 외부 MCP 래퍼(`external-mcp.ts` `leaseOf`)와 같은 판단.
    cacheToolsList: false,
    get name() {
      return name;
    },
    async connect() {
      await ensureConnected();
    },
    async close() {
      if (!connected) return;
      await client.close();
      await config.instance.close();
      connected = false;
      connecting = null; // 다음 ensureConnected 가 다시 연결하도록.
    },
    async listTools(): Promise<MCPTool[]> {
      await ensureConnected();
      const res = await client.listTools();
      return res.tools as unknown as MCPTool[];
    },
    callTool: (toolName, args) => callToolWithSignal(toolName, args, signal),
    callToolWithSignal,
    async invalidateToolsCache() {
      // 본 bridge 는 cache 미사용 — listTools 매 호출 client 위임.
    },
  };
};

// ─── 인스턴스당 브리지 하나 (2026-08-10) ──────────────────────────────────────
//
// 불변식: **MCP 인스턴스 하나에 transport 하나.** `Protocol.connect` 는 두 번째
//  transport 를 `Already connected to a transport` 로 거절한다 — 우회가 아니라
//  지켜야 하는 계약이다. 그러니 "같은 인스턴스를 두 번 어댑팅"이 성립하면 안 된다.
//
// 그게 실제로 두 자리에서 성립했다:
//  ① 턴을 가로질러 — 플러그인 MCP 가 프로세스 싱글턴이라 두 세션의 턴이 겹치면 충돌.
//     (뿌리는 `mcp-registry.ts` 에서 고쳤다 — 이제 턴마다 새 인스턴스다.)
//  ② 한 턴 안에서 — 어댑터가 `extraMcpServers` 로 브리지를 만든 뒤,
//     `find_capabilities` 가 **같은 인스턴스로 또** 만들었다. 두 번째 connect 가
//     던지고 catch 가 삼켜, 플러그인 능력이 늘 "상세 조회 실패"로 degrade 했다
//     (도구 이름이 빈 배열 — 2026-07-11 이후 조용히).
//
// 그래서 브리지를 **인스턴스에 묶어** 기억한다(WeakMap). 이름이 아니라 인스턴스가 키다 —
//  이름은 호출부마다 다를 수 있어도 계약을 어기는 건 인스턴스이기 때문이다.
//  `close()` 는 진짜로 닫고 기억도 지운다: 인스턴스 수명 = 턴 수명이므로, 턴이 끝날 때
//  닫히는 게 맞다(닫고 나면 다음에 다시 만든다).
const BRIDGE_BY_INSTANCE = new WeakMap<object, Promise<CancellableBridge>>();

/**
 * `adaptClaudeMcpServer` 와 같지만, **같은 인스턴스면 같은 transport**를 쓴다.
 * 신호 없는 호출은 같은 브리지, 신호 있는 호출은 호출자별 façade를 돌려준다.
 *
 * 한 인스턴스를 여러 곳에서 어댑팅할 수 있는 경로(플러그인 `extraMcpServers` +
 * `find_capabilities`)에 쓴다. 호출부가 하나뿐인 서버(`createMemoryMcpServer()` 등)는
 * 기존 함수를 그대로 쓴다 — 거기엔 이 기억이 필요 없다.
 */
export const adaptSharedClaudeMcpServer = async (
  config: McpSdkServerConfigWithInstance,
  name: string,
  callTimeoutMs?: number,
  signal?: AbortSignal,
): Promise<MCPServer> => {
  // transport 수명만 캐시한다. 취소는 호출자별 façade의 closure에 두어 동시 소유자를 섞지 않는다.
  const scoped = (bridge: CancellableBridge): MCPServer => signal === undefined ? bridge : {
    ...bridge,
    callTool: (toolName, args) => bridge.callToolWithSignal(toolName, args, signal),
  };
  const key = config.instance as unknown as object;
  const cached = BRIDGE_BY_INSTANCE.get(key);
  if (cached !== undefined) return scoped(await cached);

  const created = adaptClaudeMcpServer(config, name, callTimeoutMs)
    .then(
      (inner): CancellableBridge => ({
        cacheToolsList: inner.cacheToolsList,
        get name() {
          return inner.name;
        },
        connect: () => inner.connect(),
        close: async () => {
          // 기억을 먼저 지운다 — 닫힌 브리지를 나눠주는 창이 없게.
          BRIDGE_BY_INSTANCE.delete(key);
          await inner.close();
        },
        listTools: () => inner.listTools(),
        callTool: (toolName, args) => inner.callTool(toolName, args),
        callToolWithSignal: (toolName, args, callSignal) => inner.callToolWithSignal(toolName, args, callSignal),
        invalidateToolsCache: () => inner.invalidateToolsCache(),
      }),
    )
    .catch((e: unknown) => {
      // 실패한 브리지를 기억에 남기면 그 인스턴스가 영영 죽는다 — 버린다.
      BRIDGE_BY_INSTANCE.delete(key);
      throw e;
    });
  BRIDGE_BY_INSTANCE.set(key, created);
  return scoped(await created);
};
