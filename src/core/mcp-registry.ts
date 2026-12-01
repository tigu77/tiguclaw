/**
 * 데몬 부팅 시점에 모인 plugin in-process MCP server 들의 registry.
 *
 * 진실 소스: `_workspace/scheduler_architect_contract.md` §8.1 대안 C.
 *
 * 흐름:
 *  - 부팅 (`src/index.ts`) 시 plugin 의 in-process MCP server export 를 import 해서
 *    `registerMcpServer(name, server)` 로 등록.
 *  - 라우터 (`src/core/router.ts`) 가 영역 A 호출 직전 `getRegisteredMcpServers()` 호출
 *    → 그 결과를 `runClaude({ extraMcpServers })` 에 전달.
 *  - claude.ts 가 memory 내장과 spread merge.
 *
 * 별 모듈로 분리한 이유: router → index 순환 import 회피. 1.5층 (코어와 plugin 사이).
 */
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { getEventBus } from "./eventbus.js";

/**
 * **이 턴이 어느 대화인가** — 플러그인 도구가 화면에 뭔가를 붙이려면 반드시 필요하다
 * (2026-08-28, 위젯 플랫폼 증분 2).
 *
 * ★없어서 막혔다. 코어 MCP 도구는 만들 때 `threadKey` 를 **받는데**(todo·session-tools·
 *  file-ops 가 전부 그렇다), 플러그인의 `getMcpServer()` 는 인자가 없어 자기가 어느 세션에
 *  있는지 알 방법이 0이었다. 그래서 플러그인은 도구를 낼 수는 있어도 **그 결과를 대화에
 *  붙일 수가 없었다.**
 *
 * ★팩토리가 **턴마다** 불린다는 사실이 이걸 공짜로 만들어 준다(그 이유는 아래 주석 —
 *  transport 충돌 때문에 이미 그렇게 돼 있었다). 그 자리에 좌표를 실어 보내면 된다.
 *
 * ★**옵션이다.** 안 받는 기존 플러그인은 그대로 돈다(회귀 0).
 */
export interface PluginTurnContext {
  /** 세션 단위 키. 관측·적재가 이 값으로 대화를 가른다. */
  threadKey: string;
  /** 실채널 — 표시·배달 좌표. */
  channel: string;
  /** 채널 내 목적지(telegram=chatId, http-bridge=threadKey). 모르면 null. */
  target: string | null;
  /**
   * 이 턴의 **외부 취소 신호**(`runRegionA` 입력 `abortSignal` — `/stop`·잡 취소·상한) — 2026-10-31.
   * ★코어 내부 전용이다. 플러그인 호스트는 이걸 `host.turn` 에 싣지 않고 `host.ask` 의 수명에만 잇는다
   *  (`host.turn` 은 직렬화 가능한 좌표 셋이라는 계약 — `plugins/host.ts`). 설계: 2026-10-30 플러그인 지정 프로필 §3.
   */
  abortSignal?: AbortSignal;
}

/** 서버 **팩토리** — 부를 때마다 새 인스턴스를 준다. */
export type McpServerFactory = (
  ctx?: PluginTurnContext,
) => McpSdkServerConfigWithInstance;

// ★인스턴스가 아니라 팩토리를 보관한다 (2026-08-10).
//  MCP `Protocol` 은 인스턴스당 transport 를 하나만 허용하는데(두 번째 connect 는
//  "Already connected to a transport"), 어댑터는 **턴마다** 자기 transport 에 연결한다.
//  여기 인스턴스를 담아두면 그게 프로세스 싱글턴이 돼, 두 세션의 턴이 겹치는 순간
//   - codex/openai: 뒤 턴이 즉시 죽고
//   - claude: SDK 가 그 실패를 삼켜 **그 플러그인 도구만 조용히 사라진다**.
//  턴마다 새 인스턴스를 주면 셋 다 사라진다 — 어댑터 쪽 특수 처리 0.
const REGISTRY = new Map<string, { factory: McpServerFactory; lifetimeTools?: ReadonlySet<string> }>();

/**
 * **자기 수명을 가진 도구** — 그 이름의 호출은 바깥 천장(MCP 11분) 대신 잡 소유 천장을 받는다 (2026-11-30, 설계
 * `docs/decisions/2026-11-30-computer-use-yield-to-human.md` §16·§17).
 *
 * ★**누가 정하나 — 코어(등록하는 자리)만.** 도구·서버의 자기신고(`_meta` 등)는 보지 않는다: 남의 코드가 «나는 오래 걸려도 된다» 고
 *  말해 천장을 풀 수 있으면 천장이 아니다. 등록 때 받은 집합을 그 등록이 **이번 턴에 만든 인스턴스**에 묶는다 — 이름이 아니라 인스턴스가
 *  키라서, 같은 이름의 다른 등록·같은 이름의 도구(다른 서버)·외부 MCP(이 레지스트리를 안 지난다)는 풀리지 않는다.
 * ★같은 이름으로 다시 등록하면(신뢰 없이) 신뢰도 같이 사라진다 — 값이 등록 항목 안에 산다.
 */
const LIFETIME_TOOLS = new WeakMap<object, ReadonlySet<string>>();

export const registerMcpServer = (
  name: string,
  factory: McpServerFactory,
  /** 코어가 신뢰해 잡 소유 천장을 주는 이 서버의 도구 이름들 — 번들 플러그인에만 `plugins/wire.ts` 가 준다. */
  lifetimeTools?: readonly string[],
): void => {
  REGISTRY.set(name, lifetimeTools === undefined || lifetimeTools.length === 0 ? { factory } : { factory, lifetimeTools: new Set(lifetimeTools) });
};

/** 이 서버 인스턴스에서 잡 소유 천장을 받는 도구 이름들 — 이 레지스트리가 신뢰 등록으로 만든 인스턴스만, 그 밖은 빈 집합. */
export const lifetimeToolsOf = (config: McpSdkServerConfigWithInstance): ReadonlySet<string> =>
  LIFETIME_TOOLS.get(config.instance as unknown as object) ?? new Set();

/**
 * 등록 해제 (2026-08-28, 런타임 설치/제거).
 *
 * ★넣는 길만 있고 **빼는 길이 없었다.** 그러면 플러그인을 제거해도 도구는 다음 턴에도
 *  그대로 뜬다 — 사용자에겐 "제거가 안 된 것" 이다.
 * ★**"더 이상 안 불린다" 까지**다. 이미 로드된 모듈 코드는 프로세스에 남는다(ESM 은
 *  언로드가 없다). 진짜 언로드는 프로세스 경계가 있어야 한다 — 설계 §H.
 */
export const unregisterMcpServer = (name: string): boolean => REGISTRY.delete(name);

/** 경고를 이미 낸 (서버, 대화) — 같은 대화에서 매 턴 같은 줄을 찍지 않는다. */
const WARNED = new Set<string>();

/**
 * ★매 호출 새 인스턴스 집합 — 호출자(턴)가 소유한다. 턴 사이에 공유하지 마라.
 *
 * ★**팩토리 하나가 던지면 그 서버만 빠진다** (2026-10-09, 전체 적대 검토 P4).
 *  종전엔 격리 없이 `map` 해서, 플러그인 하나의 예외가 이 함수를 지나는 **모든 턴**을
 *  죽였다 — 메인 턴도, 도구가 필요 없는 내부 분류 호출도(어댑터 호출 0). 흔한 모양이다:
 *  부팅 땐 서버를 내고, 턴마다 «설정 값이 없으면 던지는» 플러그인 하나면 데몬 전체가
 *  답을 못 한다. 남의 코드가 우리 핫경로의 생사를 정하면 안 된다 — 로더·배선이 이미
 *  플러그인별로 격리하는데 **턴마다 부르는 이 자리만** 격리가 없었다.
 * ★경고는 **(서버, 대화) 당 한 번**이다 — 매 턴 같은 줄은 배경 소음이 돼 진짜를 묻는다
 *  ([[feedback_logs_must_stand_alone]]). 로그(진단)와 `plugin.error`(화면) 둘 다 낸다.
 */
export const getRegisteredMcpServers = (
  ctx?: PluginTurnContext,
): Record<string, McpSdkServerConfigWithInstance> => {
  const out: Record<string, McpSdkServerConfigWithInstance> = {};
  for (const [name, { factory, lifetimeTools }] of REGISTRY) {
    try {
      const cfg = factory(ctx);
      if (lifetimeTools !== undefined) LIFETIME_TOOLS.set(cfg.instance as unknown as object, lifetimeTools);
      out[name] = cfg;
    } catch (e) {
      const key = `${name}\u0000${ctx?.threadKey ?? ""}`;
      if (WARNED.has(key)) continue;
      WARNED.add(key);
      const error = e instanceof Error ? e.message : String(e);
      console.warn(
        `[mcp-registry] 플러그인 MCP '${name}' 이(가) 이번 턴에 서버를 못 냈습니다 — ` +
          `이 서버만 빼고 진행합니다 (thread=${ctx?.threadKey ?? "-"}): ${error}`,
      );
      try {
        getEventBus().publish({
          type: "plugin.error",
          ts: Date.now(),
          payload: { pluginName: name, phase: "runtime", error },
        });
      } catch {
        /* 발행 실패 — 위에서 이미 로그에 남겼다 */
      }
    }
  }
  return out;
};
