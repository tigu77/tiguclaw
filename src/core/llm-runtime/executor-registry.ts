/**
 * **외부 실행기 등록 표와 계약** (2026-12-23, `docs/decisions/2026-12-23-executor-plugin-structure.md` §1·§2).
 *
 * ★id 는 언제나 `plugin:<플러그인 이름>` 이다 — 플러그인 하나가 실행기 하나를 낸다. 이름에서 나오므로 내장 이름을 뺏거나 서로 겹칠 수
 *  없고, 플러그인이 꺼져 표가 비어도 «외부 실행기인데 지금 없음» 을 오타와 구분할 수 있다.
 * ★잎 모듈이다 — 코어를 import 하지 않는다(provider-registry·index·plugins/wire 가 모두 읽어도 순환이 없다).
 */

export type ExecutorId = `plugin:${string}`;

const PREFIX = "plugin:";
export const executorIdFor = (pluginName: string): ExecutorId => `${PREFIX}${pluginName}`;
/** id 에서 플러그인 이름만 — 화면용. */
export const executorPluginName = (id: ExecutorId): string => id.slice(PREFIX.length);
/** `adapter` 값이 외부 실행기를 가리키나 — **등록 여부와 무관**하다(접두사가 없는 오타는 지금처럼 거부된다). */
export const isExecutorId = (adapter: string): adapter is ExecutorId =>
  adapter.startsWith(PREFIX) && adapter.length > PREFIX.length;

// ── 계약 ──────────────────────────────────────────────────────────────────────
export interface Executor {
  /** 상대가 스스로 하는 일. 나머지는 코어가 다리로 준다. */
  native: readonly ("files" | "shell" | "search")[];
  /** 안전하게 받을 수 있는 크기(UTF-8 바이트). 넘으면 코어가 보내지 않는다. */
  limits: {
    promptBytes: number;
    systemBytes: number;
    /** 상대가 우리 도구 호출 하나를 기다리는 시간보다 조금 짧게. 넘는 호출은 다리가 끊기기 전에 «이어서 받기» 로 돌려준다. 없으면 끝까지 기다린다. */
    toolCallMs?: number;
  };
  /**
   * 자식 기동, 버전·과금·권한 설정 확인, 상대 세션 생성, 모델·추론 강도 반영 확인까지. **사용자 요청은 보내지 않는다.**
   * 세션을 돌려주지 못하면(실패·취소·예외) 자기가 띄운 자식을 끝낸 뒤 끝낸다.
   */
  open(o: ExecutorOpenOptions): Promise<{ ok: true; session: ExecutorSession } | ExecutorFailure>;
}
/** 다리의 도구 하나 — 상대가 MCP 목록을 모델에게 스스로 알리지 않으면 플러그인이 지침에 싣는다. */
export interface ExecutorToolInfo { name: string; description?: string; inputSchema: Record<string, unknown> }
export interface ExecutorOpenOptions {
  model: string;
  reasoning?: string;
  cwd: string;
  trustedCwd: boolean;
  system: string;
  /** 없으면 «도구 없이 답만». */
  tools?: { url: string; headers: Record<string, string>; list: readonly ExecutorToolInfo[] };
  signal: AbortSignal;
  io: ExecutorIO;
  /**
   * 앞 턴이 낸 표(`ExecutorResult.resume`) — 그 상대 대화를 이어 연다. 지침·도구·모델은 언제나 이번 턴의 값이다. 되풀이되는 지난 글과 도구는
   * 보고하지 않는다. 상대 대화가 그 턴이 끝난 때와 **같은지 확인하지 못하면** `stale` 로 실패한다 — 코어가 새 대화로 다시 연다.
   */
  resume?: string;
}
export type ExecutorPrompt = { text: string; images?: { path: string; mimeType: string }[] };
export interface ExecutorSession {
  /**
   * 이 세션에 걸려 있다고 **상대가 알려 준** 모델·추론 강도(설정 확인값) — 화면의 모델 표시가 된다. 요청값을 되돌려 적지 말고, 모르는 것은 비운다.
   * 진행 중에 바뀌면 바뀐 값을 준다(코어는 `close()` 전까지 쓸 때마다 읽는다).
   */
  readonly applied?: { model?: string; reasoning?: string };
  /** 진행 중에 받은 추가 지시까지 모두 끝나야 돌아온다. */
  send(prompt: ExecutorPrompt): Promise<ExecutorResult>;
  /** `send` 를 부른 뒤에만 불린다 — 원래 요청보다 먼저 나가면 안 된다. "ended" = 이미 끝난 세션이라 쓰지 않았다. 던지면 전달 미상. */
  steer?(prompt: ExecutorPrompt): Promise<"sent" | "ended">;
  /** 자식까지 끝낸다. 여러 번 불러도 된다. */
  close(): Promise<void>;
}
export type ExecutorToolKind = "read" | "write" | "edit" | "shell" | "session-tool" | "other";
export interface ExecutorIO {
  approve(t: { kind: ExecutorToolKind; name: string; input: Record<string, unknown> }): Promise<{ allow: true } | { allow: false; reason: string }>;
  /** 상대가 직접 돌린 도구와 글. 우리 MCP 도구는 다리가 스스로 알므로 보고하지 않는다. */
  report(
    e:
      | { type: "text"; delta: string }
      | { type: "tool"; id: string; name: string; phase: "start"; input: Record<string, unknown> }
      | { type: "tool"; id: string; name: string; phase: "end"; ok: boolean; output: string },
  ): void;
}
/** 이 턴 합계. 입력·출력을 둘 다 받았을 때만 싣는다. */
export type ExecutorUsage = { inputTokens: number; outputTokens: number; cachedTokens?: number };
/** `model` = 상대가 «이 모델이 답했다» 고 알려 준 값 — 있으면 `applied` 보다 우선한다. */
export type ExecutorResult =
  | {
      ok: true;
      text: string;
      model?: string;
      usage?: ExecutorUsage;
      /** 이 상대 대화를 다음 턴에 이어 열 표 — 뜻은 실행기만 안다. 없으면 다음 턴도 새 대화다. */
      resume?: string;
      /**
       * 이 턴의 모델 호출들에서 상대 컨텍스트의 토큰 수(첫 호출·가장 컸던 때·마지막 호출) — 계속 이을지 정하는 재료다. 호출이 아닌 값(여는 순간의
       * 0 이나 앞 턴의 크기)을 섞지 말고, 모르면 비운다(잇지 않는다).
       */
      context?: { first: number; peak: number; last: number };
    }
  | ExecutorFailure;
export type ExecutorFailure = {
  ok: false;
  /** `stale` = 이어 열 수 없다(`open` 에 `resume` 을 받았을 때만). */
  reason: "unavailable" | "auth" | "limit" | "failed" | "stale";
  /** 상대 원문 — 판정에도 화면에도 쓰지 않는다(가려서 로그에만). */
  detail: string;
  /** 사용자에게 보여도 되는 해결 방법 — 플러그인 코드에 적힌 고정 문장만. */
  hint?: string;
  resetAtMs?: number;
  usage?: ExecutorUsage;
};

// ── 등록 ──────────────────────────────────────────────────────────────────────
/** 진행 중인 `open`·`send` 하나 — 플러그인 끄기와 데몬 종료가 끊는다. `stopped` 는 정리까지 끝나면(또는 상한에) 풀린다. */
export interface ExecutorRun {
  abort(reason: Error): void;
  readonly stopped: Promise<void>;
}
interface Entry {
  readonly executor: Executor;
  readonly runs: Set<ExecutorRun>;
}
const executors = new Map<ExecutorId, Entry>();

/** 모양이 계약과 맞나 — 플러그인이 낸 값은 `unknown` 이다. 문제가 있으면 그 문장. */
export const executorProblem = (v: unknown): string | undefined => {
  if (v === null || typeof v !== "object") return "getExecutor() must return an object";
  const o = v as Partial<Executor>;
  if (typeof o.open !== "function") return "executor.open is not a function";
  if (!Array.isArray(o.native) || o.native.some((n) => n !== "files" && n !== "shell" && n !== "search")) {
    return 'executor.native must be a list of "files" | "shell" | "search"';
  }
  const ok = (n: unknown): boolean => typeof n === "number" && Number.isFinite(n) && n > 0;
  if (!ok(o.limits?.promptBytes) || !ok(o.limits?.systemBytes)) return "executor.limits.promptBytes/systemBytes must be positive numbers";
  if (o.limits?.toolCallMs !== undefined && !ok(o.limits.toolCallMs)) return "executor.limits.toolCallMs must be a positive number";
  return undefined;
};

/**
 * 등록 — 돌려주는 함수가 해제다: **먼저 표에서 빼고**(새 턴이 붙지 않는다) 진행 중인 것을 끊고 정리를 기다린다. 여러 번 불러도 된다.
 * 같은 id 로 뒤에 붙은 다른 등록은 건드리지 않는다.
 */
export const registerExecutor = (id: ExecutorId, executor: Executor): (() => Promise<void>) => {
  if (executors.has(id)) throw new Error(`executor '${id}' is already registered`);
  const entry: Entry = { executor, runs: new Set() };
  executors.set(id, entry);
  return async () => {
    if (executors.get(id) === entry) executors.delete(id);
    const live = [...entry.runs];
    const reason = new Error("The executor plugin was turned off or the daemon is stopping.");
    reason.name = "ExecutorStoppedError";
    for (const r of live) r.abort(reason);
    await Promise.all(live.map((r) => r.stopped));
  };
};

export const getExecutor = (id: string): Executor | undefined => executors.get(id as ExecutorId)?.executor;
export const isExecutorRegistered = (id: string): boolean => executors.has(id as ExecutorId);

/** `open` 을 부르기 **전에** 진행 목록에 올린다. 그 사이 꺼졌으면(또는 다른 등록으로 바뀌었으면) false. 정리가 끝나면 스스로 빠진다. */
export const trackExecutorRun = (id: ExecutorId, executor: Executor, run: ExecutorRun): boolean => {
  const entry = executors.get(id);
  if (entry === undefined || entry.executor !== executor) return false;
  entry.runs.add(run);
  void run.stopped.finally(() => entry.runs.delete(run));
  return true;
};
