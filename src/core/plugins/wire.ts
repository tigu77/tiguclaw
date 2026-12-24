/**
 * 플러그인 배선 — 로더가 인스턴스화한 것을 capability 별로 코어에 꽂는다.
 *
 * ★왜 `index.ts` 밖으로 나왔나 (2026-08-26). 종전엔 이 로직이 `index.ts` 의 top-level
 *  `try` **하나** 안에 통째로 있었고, 그래서 결함이 둘이었다:
 *
 *   ① **한 플러그인의 예외가 뒤의 전부를 죽였다.** `kind:"channel"` 이라 선언했는데
 *      `startChannel` 도 `start` 도 없으면 `undefined.bind(...)` 가 TypeError 를 던지는데,
 *      그 계산이 각 capability 의 inner try **밖**에 있었다 → 바깥 catch 로 튀어 루프가
 *      끝난다 → 그 뒤 플러그인은 채널도 트리거도 MCP 도구도 등록되지 않는다. 남는 흔적은
 *      `loadPlugins failed:` 한 줄뿐이라 어느 플러그인인지도 안 나온다. 디렉터리 순서라
 *      첫 번째(`cli-channel`)가 어긋나면 나머지 여섯이 통째로 사라진다.
 *      ★인스턴스화 단계는 `loader.ts` 가 이미 플러그인별로 격리한다 — **배선만 격리가
 *      없었다.** 여기서 그 대칭을 복구한다.
 *   ② **검사가 문자열 grep 밖에 못 했다.** top-level 코드는 부르는 방법이 없다
 *      ([[feedback_simple_composable_no_duplication]] — "검사가 껄끄러우면 코드가 잘못
 *      놓인 것"). 함수로 나오면 회귀가 진짜로 부를 수 있고, 그래서 결과를 `WireResult`
 *      로 **돌려준다**(콘솔을 엿보지 않아도 판정된다).
 */
import path from "node:path";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { Channel, MessageHandler } from "../../channels/types.js";
import {
  registerChannelOutbound,
  type ChannelOutbound,
} from "../channel-outbound.js";
import { buildToolServer, readCommandHandlers, readToolSpecs } from "./tools.js";
import { registerMcpServer, unregisterMcpServer } from "../mcp-registry.js";
import {
  registerPluginDataRoutes,
  unregisterPluginDataRoutes,
  type PluginDataRoutes,
} from "./data-routes.js";
import { createPluginHost, type PluginHost, type PluginTurn } from "./host.js";
import type { EventBus } from "../eventbus.js";
import { executorIdFor, executorProblem, registerExecutor, type Executor } from "../llm-runtime/executor-registry.js";
import { appRoot } from "../paths.js";
import { isBundledRoot, type LoadedPlugin } from "./loader.js";

/**
 * **코어가 수명을 맡기는 번들 플러그인 도구** (2026-11-30, 정태님 «개발본에 적용 · 별도 대기 상한 없음», 설계
 * `docs/decisions/2026-11-30-computer-use-yield-to-human.md` §16·§17).
 *
 * ★목록은 **신뢰 결정**이라 판정식으로 바꿀 수 없다 — 그래서 여기 한 곳에만 둔다. 이 도구들은 Codex·OpenAI 브리지에서 잡 소유 천장
 *  (`JOB_OWNING_TOOL_CALL_TIMEOUT_MS` — 설치자의 작업 수명 + 5분, 기본 무한)을 받는다(Claude 는 모든 도구가 이미 그 천장이다).
 * ★**번들 뿌리에서 로드된 그 이름의 플러그인**에만 준다(`isBundledPlugin`) — 홈의 동명 플러그인은 로더가 이미 거절하지만(`refusalToRun`),
 *  여기서도 뿌리를 다시 본다. 다른 플러그인·같은 이름의 도구·외부 MCP·도구 자기신고로는 풀리지 않는다(`mcp-registry.ts` `lifetimeToolsOf`).
 * - `computer-use` `do`: 사람이 쓰는 동안 같은 호출 안에서 기다린다 — 끝은 유휴·중지·취소·턴 종료·플러그인 종료·새 사람 메시지(그 도구 자신의 종료 조건).
 */
const LIFETIME_OWNING_BUNDLED_TOOLS: Readonly<Record<string, readonly string[]>> = {
  "computer-use": ["do"],
};

/** 이 플러그인이 앱 설치 루트의 번들 뿌리(`<appRoot>/plugins/<이름>`)에서 왔나. */
const isBundledPlugin = (lp: LoadedPlugin): boolean => isBundledRoot(path.dirname(lp.pluginDir));

/** 배선 결과 — 회귀가 콘솔 대신 이 값을 본다. */
export interface WireResult {
  /** 실제로 꽂힌 capability (선언했고 훅도 있었던 것). */
  wired: string[];
  /** 프로젝트 메뉴 처리기(`getCommandHandlers`, 2026-11-03 §2.8) — `trackPlugin` 이 `LIVE` 항목에 싣는다. 없으면 비었다. */
  commandHandlers?: Map<string, PluginCommandHandlerCall>;
  /** 건너뛴 것 — 선언은 했는데 못 꽂았다. */
  skipped: Array<{ capability: string; reason: string }>;
  /**
   * **이 플러그인이 등록한 것을 전부 되돌린다** (2026-08-28, 런타임 설치/제거).
   *
   * ★없어서 막혔다. 배선은 등록을 **여기저기 흩뿌린다**(채널 목록·outbound 레지스트리·
   *  MCP 레지스트리·서비스 stop) — 제거하려면 *"이 플러그인이 무엇을 등록했나"* 를 알아야
   *  하는데 그 기록이 없었다. 그래서 제거가 원리적으로 불가능했다.
   * ★고침은 목록을 새로 만드는 게 아니라 **등록하는 자리에서 되돌림을 같이 모으는 것**이다
   *  — 위젯 호스트(`onDispose`)에서 이미 검증한 형상이고, 손 목록이 안 생긴다.
   * ★**"더 이상 안 불린다" 까지**다. 코드는 프로세스에 남는다(ESM 언로드 없음) — 진짜
   *  언로드는 프로세스 경계가 있어야 한다(설계 §H).
   */
  dispose: () => Promise<void>;
}

export interface WirePluginDeps {
  bus: EventBus;
  /** 코어 채널 목록 — 플러그인 채널이 wrapper 로 push 된다. */
  channels: Channel[];
  /** shutdown 이 일괄 호출할 service stop 핸들. */
  serviceStops: Array<{ name: string; stop: () => Promise<void> }>;
}

/** 코어가 처리기를 부르는 꼴 — 메시지 좌표와 중지 신호를 주면 호스트를 만들어 처리기를 부른다. */
export type PluginCommandHandlerCall = (
  input: { readonly project: { readonly name: string; readonly path: string }; readonly args: string },
  turn: PluginTurn,
  signal: AbortSignal,
) => Promise<string | { text: string; isError?: boolean }>;

/**
 * 멈춘 뒤엔 호스트로 **말하지 못하게** — `/stop` 뒤 처리기가 늦게 `postCard`·`say` 를 불러도 대화에 나가지 않는다(§2.8 R4 N2).
 * 처리기 코드 자체는 못 죽인다(격리 0) — 막는 것은 코어가 준 출력 문이다. 반환값은 부른 쪽이 버린다.
 */
const stopsWith = (host: PluginHost, signal: AbortSignal): PluginHost =>
  new Proxy(host, {
    get(target, key, receiver) {
      if (key === "postCard") return async (input: Parameters<PluginHost["postCard"]>[0]) => (signal.aborted ? false : target.postCard(input));
      if (key === "say") {
        return async (input: Parameters<PluginHost["say"]>[0]) =>
          signal.aborted ? { ok: false, error: "stopped" } : target.say(input);
      }
      return Reflect.get(target, key, receiver) as unknown;
    },
  });

/** 로더가 인스턴스화한 플러그인에서 덕 타이핑으로 읽는 면. */
interface PluginInstance {
  name?: string;
  start?: (arg: never) => Promise<void>;
  startChannel?: (handler: MessageHandler) => Promise<void>;
  startObserver?: (eventBus: EventBus, host?: PluginHost) => Promise<void>;
  startTrigger?: (eventBus: EventBus, host?: PluginHost) => Promise<void>;
  /**
   * ★두 번째 인자 `host` 는 **옵션**이다 (2026-09-01). 종전엔 host 가 `getMcpServer`·
   *  `getTools` 에만 갔는데, 그 둘은 «낼 것을 낸다» 는 자리라 **부팅 시점 등록**을 못 한다.
   *  구독 인증 플러그인이 필요한 게 정확히 그 자리다 — 도구를 내는 게 아니라 «이 설치에서
   *  이 인증을 허용한다» 를 켜는 것이라, 첫 도구 호출을 기다릴 수 없다.
   *  안 받는 플러그인은 그대로 돈다(인자가 하나면 두 번째는 무시된다).
   */
  startService?: (eventBus: EventBus, host?: PluginHost) => Promise<void>;
  stop?: () => Promise<void>;
  /**
   * ★`host` 는 **옵션**이다 — 안 받는 플러그인은 그대로 돈다(회귀 0).
   * ★플러그인이 코어를 만지는 **유일한 표면**이다(`core/plugins/host.ts`). 나중에 격리를
   *  넣을 때 이 표면만 IPC 로 바꾸면 되고, 플러그인은 안 고친다.
   */
  /**
   * 도구를 **SDK 없이** 선언한다 (2026-08-29). `getMcpServer` 의 형제 —
   * 저건 SDK 를 쓸 수 있는 사람용, 이건 아무것도 import 하지 않는 사람용.
   */
  getTools?: () => unknown;
  getMcpServer?: (
    host?: PluginHost,
  ) => McpSdkServerConfigWithInstance | undefined;
  /**
   * **데이터 라우트** — 위젯이 모델을 안 거치고 값을 받아오는 길 (2026-08-28, §E.2).
   *
   * ★`getMcpServer` 와 같은 형이다: capability 선언과 **무관**하게, 내면 배선된다.
   *  홈 위젯을 내는 플러그인은 도구도 같이 내는 게 보통이라 별도 `kind` 를 만들지 않는다.
   */
  getDataRoutes?: () => PluginDataRoutes | undefined;
  /** 프로젝트 메뉴 처리기 `{ 이름: (input, host) => 답 }` — 커맨드 파일 `handler:` 가 부른다(2026-11-03 §2.8). 내면 배선된다. */
  getCommandHandlers?: () => unknown;
  /** 대화 실행기(2026-12-23) — 매니페스트 `needs.executor: true` 가 있을 때만 `plugin:<이름>` 으로 등록한다. */
  getExecutor?: (host?: PluginHost) => unknown;
  outbound?: ChannelOutbound;
  status?: "up" | "disabled";
}

/**
 * 채널 이름 → 그 채널을 제공하는 플러그인 이름 (2026-09-08).
 *
 * ★코어는 채널명을 모른다(§0). 여기 담기는 건 «누가 제공했나» 라는 **배선 사실**이지
 *  채널에 대한 지식이 아니다. 화면이 그 플러그인의 아이콘을 부를 수 있게 하려고 둔다.
 */
const channelPlugins = new Map<string, string>();

/** presence 조립부(index.ts)가 읽는다. */
export const channelPluginName = (channel: string): string | undefined =>
  channelPlugins.get(channel);

const publishPluginError = (
  bus: EventBus,
  pluginName: string,
  phase: "load" | "start" | "runtime",
  error: string,
): void => {
  try {
    bus.publish({
      type: "plugin.error",
      ts: Date.now(),
      payload: { pluginName, phase, error },
    });
  } catch {
    // bus 자체 throw — 무시.
  }
};

/**
 * 선언한 capability ↔ 실제 훅 대조.
 *
 * 전용 훅(`startChannel` 등)이 우선, 없으면 단일 capability 플러그인용 `start` 폴백.
 * ★**둘 다 없으면 `undefined`** — 종전처럼 `undefined.bind()` 로 던지지 않는다. 던지는
 *  쪽이 나빴던 이유는 실패 자체가 아니라 **범위**였다(위 ① 참조).
 */
const resolveStartHook = <A>(
  inst: PluginInstance,
  specific: ((arg: A, host?: PluginHost) => Promise<void>) | undefined,
): ((arg: A, host?: PluginHost) => Promise<void>) | undefined => {
  if (typeof specific === "function") return specific.bind(inst);
  if (typeof inst.start === "function") {
    return (inst.start as (arg: A, host?: PluginHost) => Promise<void>).bind(inst);
  }
  return undefined;
};

/**
 * 플러그인 하나를 배선한다. **이 함수는 던지지 않는다** — 자기 예외를 자기가 삼키고
 * `skipped` 에 이유를 남긴다(호출자 루프가 다음 플러그인으로 간다).
 */
export const wirePlugin = async (
  lp: LoadedPlugin,
  deps: WirePluginDeps,
): Promise<WireResult> => {
  const { bus, channels, serviceStops } = deps;
  // ★등록하는 자리에서 되돌림을 같이 모은다 — 나중에 목록을 다시 뒤지지 않는다.
  const undo: Array<() => Promise<void> | void> = [];
  const result: WireResult = {
    wired: [],
    skipped: [],
    dispose: async () => {
      // 역순 — 나중에 등록한 것부터 되돌린다(의존 순서를 뒤집는다).
      for (const fn of [...undo].reverse()) {
        try {
          await fn();
        } catch (e) {
          console.error(
            `[plugin-loader] ${lp.manifest.name} 되돌리기 실패: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      undo.length = 0;
    },
  };
  const inst = lp.instance as PluginInstance;
  const relDir = path.relative(appRoot(), lp.pluginDir);

  /** 선언은 했는데 못 꽂았다 — 이름·기대 훅을 대고 그 capability 만 건넌다. */
  const skip = (capability: string, reason: string): void => {
    result.skipped.push({ capability, reason });
    console.error(`[plugin-loader] ${lp.manifest.name}: ${reason}`);
    publishPluginError(bus, lp.manifest.name, "start", reason);
  };

  /** 훅 부재 메시지 — 로그만 보고 고칠 수 있게 기대값을 싣는다. */
  const missingHook = (capability: string, hook: string): string =>
    `kind "${capability}" 를 선언했는데 ${hook}() 도 start() 도 없습니다 ` +
    `(from ${relDir}) — 이 capability 만 건너뜁니다.`;

  try {
    // ─── MCP server registration (scheduler v1 §8.1 대안 C) ──────────────────
    // capability 무관 — plugin 인스턴스가 in-process MCP server 를 export 하면
    // registry 에 박는다. router 가 영역 A 호출 시 extraMcpServers 로 전달.
    if (typeof inst.getMcpServer === "function") {
      try {
        // ★부팅 땐 "있는지"만 확인하고, 실제 인스턴스는 **턴마다** 팩토리로 만든다
        //  (2026-08-10). 여기서 만든 하나를 registry 에 담아두면 프로세스 싱글턴이
        //  되고, 동시 턴에서 MCP transport 가 충돌한다 — mcp-registry.ts 주석 참조.
        const server = inst.getMcpServer();
        if (server !== undefined) {
          const getMcpServer = inst.getMcpServer.bind(inst);
          const needs = lp.manifest.needs ?? {};
          undo.push(() => {
            unregisterMcpServer(lp.manifest.name);
          });
          registerMcpServer(
            lp.manifest.name,
            (ctx) => {
              // ★턴 좌표를 **호스트로 감싸서** 준다 — 플러그인은 좌표가 아니라 능력을 받는다.
              const fresh = getMcpServer(
                createPluginHost(lp.manifest.name, needs, ctx, lp.manifest.settings ?? [], ctx?.abortSignal),
              );
              if (fresh === undefined) {
                throw new Error(
                  `plugin '${lp.manifest.name}' getMcpServer() 가 이번엔 undefined 를 돌려줬습니다`,
                );
              }
              return fresh;
            },
            // 신뢰는 **이 등록(번들 뿌리의 그 플러그인 `getMcpServer`)** 에만 — 같은 플러그인의 `getTools` 서버(`<이름>-tools`)는 받지 않는다.
            isBundledPlugin(lp) && Object.hasOwn(LIFETIME_OWNING_BUNDLED_TOOLS, lp.manifest.name)
              ? LIFETIME_OWNING_BUNDLED_TOOLS[lp.manifest.name]
              : undefined,
          );
          result.wired.push("mcp");
          console.log(
            `registered mcp server from plugin: ${lp.manifest.name} (from ${relDir})`,
          );
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        result.skipped.push({ capability: "mcp", reason });
        console.error(
          `[plugin-loader] mcp server registration ${lp.manifest.name} failed: ${reason}`,
        );
      }
    }

    // ─── 도구 선언 등록 — **SDK 없이** (2026-08-29, tools.ts) ────────────────
    // ★`getMcpServer()` 와 형제다. 저건 SDK 를 쓸 수 있는 사람용이고, 이건 **아무것도
    //  import 하지 않는 사람용**이다 — 홈에 깔린 플러그인엔 `node_modules` 가 없어서
    //  SDK import 가 로드에서 죽는다(실측). 둘 다 내면 둘 다 실린다.
    if (typeof inst.getTools === "function") {
      try {
        const tv = readToolSpecs(inst.getTools());
        for (const problem of tv.problems) {
          // ★나쁜 칸 하나는 **그 도구만** 떨어뜨린다 — 오타 하나에 나머지가 같이 죽지 않는다.
          console.warn(`[plugin-loader] ${lp.manifest.name}: ${problem}`);
        }
        if (tv.specs.length > 0) {
          const needs = lp.manifest.needs ?? {};
          const name = `${lp.manifest.name}-tools`;
          undo.push(() => {
            unregisterMcpServer(name);
          });
          registerMcpServer(name, (ctx) =>
            buildToolServer(
              lp.manifest.name,
              tv.specs,
              createPluginHost(lp.manifest.name, needs, ctx, lp.manifest.settings ?? [], ctx?.abortSignal),
            ),
          );
          result.wired.push("tools");
          console.log(
            `registered ${String(tv.specs.length)} tool(s) from plugin: ${lp.manifest.name} ` +
              `(${tv.specs.map((t) => t.name).join(", ")}) (from ${relDir})`,
          );
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        result.skipped.push({ capability: "tools", reason });
        console.error(`[plugin-loader] tool registration ${lp.manifest.name} failed: ${reason}`);
      }
    }

    // ─── 프로젝트 메뉴 처리기 (2026-11-03 공통 커맨드 §2.8) ──────────────────
    // 도구와 같은 형: capability 무관, 내면 배선된다. 호스트는 **부를 때마다** 그 메시지의 좌표로 만든다(비서 턴의 도구 호스트와 같은 좌표).
    if (typeof inst.getCommandHandlers === "function") {
      try {
        const ch = readCommandHandlers(inst.getCommandHandlers());
        for (const problem of ch.problems) console.warn(`[plugin-loader] ${lp.manifest.name}: ${problem}`);
        if (ch.handlers.size > 0) {
          const needs = lp.manifest.needs ?? {};
          const calls = new Map<string, PluginCommandHandlerCall>();
          for (const [name, fn] of ch.handlers) {
            calls.set(name, (input, turn, signal) =>
              fn(input, stopsWith(createPluginHost(lp.manifest.name, needs, turn, lp.manifest.settings ?? [], signal), signal)),
            );
          }
          result.commandHandlers = calls;
          result.wired.push("command-handlers");
          console.log(`registered ${String(calls.size)} command handler(s) from plugin: ${lp.manifest.name} (${[...calls.keys()].join(", ")}) (from ${relDir})`);
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        result.skipped.push({ capability: "command-handlers", reason });
        console.error(`[plugin-loader] command handler registration ${lp.manifest.name} failed: ${reason}`);
      }
    }

    // ─── 데이터 라우트 등록 (2026-08-28, 위젯 플랫폼 §E.2) ──────────────────
    // MCP 와 같은 형: capability 무관, 내면 배선된다. 실패는 이 플러그인만 건너뛴다.
    if (typeof inst.getDataRoutes === "function") {
      try {
        const routes = inst.getDataRoutes();
        if (routes !== undefined && Object.keys(routes).length > 0) {
          registerPluginDataRoutes(
            lp.manifest.name,
            lp.manifest.needs ?? {},
            routes,
            lp.manifest.settings ?? [],
          );
          undo.push(() => {
            unregisterPluginDataRoutes(lp.manifest.name);
          });
          result.wired.push("data-routes");
          console.log(
            `registered data routes from plugin: ${lp.manifest.name} ` +
              `(${Object.keys(routes).sort().join(", ")}) (from ${relDir})`,
          );
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        result.skipped.push({ capability: "data-routes", reason });
        console.error(
          `[plugin-loader] data route registration ${lp.manifest.name} failed: ${reason}`,
        );
      }
    }

    // ─── 대화 실행기 등록 (2026-12-23) ─────────────────────────────────────
    // 도구·데이터 라우트와 같은 형. 끄기(`dispose`)와 데몬 종료(`serviceStops`)가 **같은 해제 함수**를 부른다 — 먼저 표에서 빼고 진행 중인 턴을 끊는다.
    if (typeof inst.getExecutor === "function") {
      try {
        if (lp.manifest.needs?.executor !== true) throw new Error("getExecutor() needs `needs.executor: true` in the manifest");
        const executor = inst.getExecutor(createPluginHost(lp.manifest.name, lp.manifest.needs, undefined, lp.manifest.settings ?? []));
        const problem = executorProblem(executor);
        if (problem !== undefined) throw new Error(problem);
        const id = executorIdFor(lp.manifest.name);
        const entry = { name: `${lp.manifest.name} (executor)`, stop: registerExecutor(id, executor as Executor) };
        serviceStops.push(entry);
        undo.push(async () => {
          const i = serviceStops.indexOf(entry);
          if (i >= 0) serviceStops.splice(i, 1);
          await entry.stop();
        });
        result.wired.push("executor");
        console.log(`registered executor ${id} (from ${relDir})`);
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        result.skipped.push({ capability: "executor", reason });
        console.error(`[plugin-loader] executor registration ${lp.manifest.name} failed: ${reason}`);
        publishPluginError(bus, lp.manifest.name, "load", reason);
      }
    }

    // ─── channel capability 등록 (start* 호출은 index.ts 의 channels.start loop) ──
    if (lp.capabilities.includes("channel")) {
      const channelName =
        typeof inst.name === "string" ? inst.name : lp.manifest.name;
      const conflict = channels.some((c) => c.name === channelName);
      const startFn = resolveStartHook<MessageHandler>(
        inst,
        inst.startChannel,
      );
      if (conflict) {
        const reason = `channel "${channelName}" 이름 충돌 — hardcoded 우선(플러그인 skip).`;
        result.skipped.push({ capability: "channel", reason });
        console.warn(`[plugin-loader] ${lp.manifest.name}: ${reason}`);
      } else if (startFn === undefined) {
        skip("channel", missingHook("channel", "startChannel"));
      } else {
        const stopFn =
          typeof inst.stop === "function"
            ? inst.stop.bind(inst)
            : async (): Promise<void> => {
                /* no-op */
              };
        const wrapper: (typeof channels)[number] = { name: channelName, start: startFn, stop: stopFn };
        // ★**이 래퍼**를 찾는다 — 이름이 아니다 (2026-11-20, C1 R1). 종료(`drainStops`)가 래퍼를 먼저 꺼내면 그
        //  채널 이름이 비어 다른 플러그인이 같은 이름으로 붙을 수 있다 — 이름으로 찾으면 옛 인스턴스의 끄기가
        //  **새 채널을** 빼고 멈췄다. 서비스 쪽 되돌림(`indexOf(entry)`)과 같은 규칙.
        undo.push(async () => {
          const i = channels.indexOf(wrapper);
          if (i >= 0) {
            channels.splice(i, 1);
            try {
              await wrapper.stop();
            } catch {
              /* 이미 죽었을 수 있다 — 제거는 계속한다 */
            }
          }
        });
        // presence 상태 forward(D1(b), §12.3) — 플러그인 채널은 wrapper 로 push 되므로 인스턴스가 선언한 status 를 실어야
        // presence 루프가 본다. 미선언 = 미포함 → presence `?? "up"`(회귀 0).
        // ★값이 아니라 **지금 값을 읽는다** (2026-10-09 적대 검토) — 종전엔 로드 시점 값을 복사해, 폴링이 죽어 채널이 status 를
        //  내려도 화면은 계속 «up» 이었다.
        if (inst.status !== undefined) {
          Object.defineProperty(wrapper, "status", { get: () => inst.status, enumerable: true });
        }
        channels.push(wrapper);
        // ★어느 플러그인이 이 채널을 제공하나 — 화면이 `/plugin-icon?name=` 을 부르려면
        //  필요하다. 지금은 채널 이름과 같은 경우가 많지만 **유추하지 않는다**: 한 플러그인이
        //  다른 이름의 채널을 제공할 수 있고, 그때 «같겠지» 는 조용히 틀린다.
        channelPlugins.set(channelName, lp.manifest.name);
        // 이름 기반 부속 등록은 **아직 내 것일 때만** 지운다 — 위 래퍼와 같은 이유(뒤에 붙은 같은 채널명의 것을 지우지 않게).
        undo.push(() => {
          if (channelPlugins.get(channelName) === lp.manifest.name) channelPlugins.delete(channelName);
        });
        // 아웃바운드 능력 등록(ADR 2026-07-16 §D1/§D3) — plugin 이 `outbound` 를 표명하면
        // 덕 타이핑으로 읽어 코어 레지스트리에 등록(startChannel 과 동형, §0 준수:
        // core→plugin import 0). http-bridge = 관측-전용(deliver 없음) 이지만 *등록*은 한다
        // ("미등록/unsupported" 과 구분). 코어 채널은 index.ts 의 start 루프가 등록.
        if (inst.outbound !== undefined) {
          // 해제는 **이 등록만** — 같은 채널 이름으로 뒤에 붙은 등록은 건드리지 않는다(반환된 해제 함수가 가린다).
          const release = registerChannelOutbound(channelName, inst.outbound);
          undo.push(() => {
            release();
          });
        }
        result.wired.push("channel");
        console.log(
          `loaded channel plugin: ${lp.manifest.name} (from ${relDir})`,
        );
      }
    }

    // ─── trigger / observer / service — 즉시 start(bus). 셋이 동형이라 한 루프다. ──
    // 외부 프로세스(대시보드 등) 기동·정리는 service 몫. stop() 은 shutdown 이 일괄 호출.
    const immediate: Array<{
      capability: "trigger" | "observer" | "service";
      hook: string;
      specific: ((bus: EventBus) => Promise<void>) | undefined;
    }> = [
      { capability: "trigger", hook: "startTrigger", specific: inst.startTrigger },
      {
        capability: "observer",
        hook: "startObserver",
        specific: inst.startObserver,
      },
      {
        capability: "service",
        hook: "startService",
        specific: inst.startService,
      },
    ];

    /** 즉시 시작 훅을 하나라도 불렀나 — 정리(`stop`) 등록의 기준(아래 `finally`). */
    let startAttempted = false;
    try {
      for (const { capability, hook, specific } of immediate) {
        if (!lp.capabilities.includes(capability)) continue;
        const startFn = resolveStartHook<EventBus>(inst, specific);
        if (startFn === undefined) {
          // ★**이미 무언가를 냈으면 그게 곧 그 capability 다** (2026-08-29). 종전엔 도구·
          //  데이터 라우트를 다 등록해놓은 플러그인에게 *"아무것도 없습니다"* 라고 경고했다.
          //  실측: 레포 밖에서 가이드대로 만든 플러그인이 첫 부팅에서 이 경고를 받았고,
          //  작성자 입장에선 **뭘 잘못했는지 알 수 없는 거짓 신호**다(아무것도 안 틀렸다).
          //  `service` 는 원래 "낼 것을 내는" 종류라 수명주기 훅이 필요 없다.
          const alreadyProvides =
            capability === "service" &&
            (result.wired.includes("mcp") ||
              result.wired.includes("tools") ||
              result.wired.includes("data-routes") ||
              result.wired.includes("executor") ||
              result.wired.includes("command-handlers"));
          if (!alreadyProvides) skip(capability, missingHook(capability, hook));
          continue;
        }
        startAttempted = true;
        try {
          // ★턴은 **없다** — 부팅 시점이라 `postCard` 처럼 대화 좌표가 필요한 것은 못 쓴다.
          //  `createPluginHost` 가 `turn` 을 옵션으로 받으므로 그대로 두면 그 자리만 비고
          //  나머지(설정·fetch·log·registerAuthProvider)는 그대로 온다.
          await startFn(
            bus,
            createPluginHost(
              lp.manifest.name,
              lp.manifest.needs ?? {},
              undefined,
              lp.manifest.settings ?? [],
            ),
          );
          result.wired.push(capability);
          console.log(
            `loaded ${capability} plugin: ${lp.manifest.name} (from ${relDir})`,
          );
        } catch (e) {
          const reason = e instanceof Error ? e.message : String(e);
          result.skipped.push({ capability, reason });
          console.error(
            `[plugin-loader] ${capability} ${lp.manifest.name} start failed: ${reason}`,
          );
          publishPluginError(bus, lp.manifest.name, "start", reason);
        }
      }
    } finally {
      // ★**즉시 시작 훅을 하나라도 불렀으면 성공·실패와 무관하게**, 그리고 **마지막 훅이 끝난 뒤** 정리를
      //  한 번 건다 (2026-11-20, C1 · R1). 종전엔 `await startFn` 이 성공한 뒤에만 걸어서, 타이머·구독을 만든
      //  뒤 던진 인스턴스는 끄기·제거·재설치·종료 어디서도 `stop()` 을 못 받았다(11-04 E2: dispose 뒤에도
      //  tick 증가). channel 은 이미 «시작 전 등록» 이라 같은 판단이 두 규칙이었다.
      // ★루프 안(훅마다)에서 걸지 않는다 — 첫 훅 뒤에 걸면 다음 훅이 `await` 하는 사이 종료가 그 항목을 꺼내
      //  `stop()` 하고, 그 뒤 재개한 훅이 만든 구독은 아무도 안 푼다(R1 지적). 여기서 걸면 이 인스턴스의
      //  `start*()` 와 `stop()` 이 겹치지 않는다. `finally` 라 루프가 예기치 않게 던져도 건다.
      // ★**`service` 뿐 아니라 `trigger`·`observer` 도 멈춘다** (2026-08-29, 적대 검토 A).
      //  종전엔 `service`·`channel` 에만 `stop` 을 걸어서, 대시보드에서 스케줄러를 끄면
      //  *"끔"* 이 뜨고 목록에서 사라지는데 **cron 은 계속 돌아 계속 발화했다**(실측:
      //  dispose 전 tick 4 → 후 9). 번들 `scheduler`·`file-watch` 가 둘 다 `trigger` 이고
      //  `stop()` 을 구현해 뒀는데 그게 한 번도 안 불렸다.
      // ★**플러그인당 한 번만** `stop()` 을 받는다 (2026-08-29, 2R P-2 · 3R G-5). 다중 선언
      //  플러그인이 `stop()` 을 N번 받았고, `http-bridge`(`kind:["channel","observer"]`)의 2회는
      //  `channels` 와 `serviceStops` **두 배열**에서 왔다 — 그래서 채널로 이미 걸렸으면 여기선 안 건다.
      // ★★묻는 것은 **«이 인스턴스»** 의 stop 이다 — «이 이름» 이 아니다 (2026-10-09, 전체 적대 검토 P3).
      //  이름으로 찾으면 같은 이름의 다른 인스턴스(동시 설치·재설치 중 아직 안 걷힌 옛것) 때문에 새
      //  인스턴스의 stop 을 안 걸었고(실측 제거 뒤 running=2), 되돌림이 **남의 stop** 을 뺄 수 있었다.
      if (startAttempted && typeof inst.stop === "function" && !result.wired.includes("channel")) {
        const entry = { name: lp.manifest.name, stop: inst.stop.bind(inst) };
        // ★정리 권한은 **배열에서 꺼낸 쪽만** 쓴다 — 종료(`drainStops`)와 같은 규칙이라 둘이 겹쳐도 1회.
        undo.push(async () => {
          const i = serviceStops.indexOf(entry);
          if (i >= 0) {
            serviceStops.splice(i, 1);
            try {
              await entry.stop();
            } catch {
              /* 이미 죽었을 수 있다 */
            }
          }
        });
        serviceStops.push(entry);
      }
    }
  } catch (e) {
    // ★배선 격리 — 위에서 못 예상한 무엇이 던져도 **이 플러그인만** 잃는다.
    //  종전엔 이 예외가 루프 전체를 끝냈다(뒤의 플러그인 전부 미등록).
    const reason = e instanceof Error ? e.message : String(e);
    result.skipped.push({ capability: "*", reason });
    console.error(`[plugin-loader] wiring ${lp.manifest.name} failed: ${reason}`);
    publishPluginError(bus, lp.manifest.name, "start", reason);
  }

  return result;
};

/**
 * 종료가 정리 항목(`channels`·`serviceStops`)을 소비한다 (2026-11-20, C1).
 *
 * ★**한 항목씩 배열에서 먼저 꺼내고** 그 뒤 `stop()` 을 부른다 — 끄기·제거의 되돌림(`dispose`)과 같은
 *  규칙이다. 종전 종료는 배열을 빼지 않고 `for…of` 로 돌며 불러서, ①종료가 어떤 `stop()` 을 기다리는 사이
 *  같은 인스턴스의 끄기·제거가 그 항목을 찾아 **한 번 더** 불렀고 ②순회 중 앞 항목이 끄기로 빠지면 배열이
 *  당겨져 **뒤 항목을 건너뛰었다.** 지금은 먼저 꺼낸 쪽만 부른다.
 * ★한꺼번에 비워 가져오지 않는다 — 소비 도중(앞 `stop()` 을 기다리는 사이) 켜기·재설치가 새로 건 항목도
 *  **배열이 빌 때까지** 이어서 꺼낸다. 이 호출이 끝난 뒤 그 배열에 붙는 것은 이 호출이 보지 못한다.
 * ★던져도 다음 항목으로 간다(종전 종료와 같음).
 */
export const drainStops = async <T extends { name: string; stop: () => Promise<void> }>(
  list: T[],
  onStep: (name: string) => void,
  onError: (name: string, error: string) => void,
): Promise<void> => {
  for (let item = list.shift(); item !== undefined; item = list.shift()) {
    onStep(item.name);
    try {
      await item.stop();
    } catch (e) {
      onError(item.name, e instanceof Error ? e.message : String(e));
    }
  }
};
