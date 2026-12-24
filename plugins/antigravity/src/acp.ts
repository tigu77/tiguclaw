/**
 * `agy` 자식 하나와의 대화 — 줄 단위 JSON-RPC(ACP)와 프로세스 정리. 새 의존성 없이 필요한 만큼만 한다.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export type Json = Record<string, unknown>;
export const asObject = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

export interface RpcReply {
  result?: Json;
  error?: { code?: number; message: string };
}
export interface AcpHandlers {
  /** `session/update` 의 `update`. */
  onUpdate(update: Json): void;
  /** `session/request_permission` — 돌려준 값이 답이다. */
  onPermission(params: Json): Promise<Json>;
}

/** 이 프로세스의 자손(가까운 것부터). 부모가 죽으면 관계가 끊기므로 **죽이기 전에** 모은다. */
const descendantsOf = async (pid: number): Promise<number[]> => {
  if (process.platform === "win32") return []; // `taskkill /T` 가 트리를 끝낸다.
  try {
    const { stdout } = await execFileP("/bin/ps", ["-axo", "pid=,ppid="], { timeout: 2_000, maxBuffer: 8 * 1024 * 1024 });
    const kids = new Map<number, number[]>();
    for (const line of stdout.split("\n")) {
      const [p, pp] = line.trim().split(/\s+/).map(Number);
      if (p === undefined || pp === undefined || !Number.isInteger(p) || !Number.isInteger(pp)) continue;
      kids.set(pp, [...(kids.get(pp) ?? []), p]);
    }
    const out: number[] = [];
    for (let queue = [pid]; queue.length > 0; ) {
      const next = kids.get(queue.shift()!) ?? [];
      out.push(...next);
      queue = [...queue, ...next];
    }
    return out;
  } catch {
    return [];
  }
};
const signalPid = (pid: number, signal: NodeJS.Signals | 0): boolean => {
  try {
    return process.kill(pid, signal);
  } catch {
    return false;
  }
};
const exited = (c: ChildProcess): boolean => c.exitCode !== null || c.signalCode !== null || c.pid === undefined;
const waitExit = (c: ChildProcess, ms: number): Promise<void> =>
  new Promise((resolve) => {
    if (exited(c)) return resolve();
    const t = setTimeout(resolve, ms);
    c.once("exit", () => { clearTimeout(t); resolve(); });
  });

/** SIGTERM → `graceMs` → 남은 자손까지 SIGKILL. 여러 번 불러도 된다. */
export const stopTree = async (c: ChildProcess, graceMs: number): Promise<void> => {
  if (c.pid === undefined) return;
  if (process.platform === "win32") {
    if (!exited(c)) await execFileP("taskkill", ["/PID", String(c.pid), "/T", "/F"]).catch(() => undefined);
    return waitExit(c, graceMs);
  }
  if (exited(c)) return;
  const before = await descendantsOf(c.pid);
  c.kill("SIGTERM");
  await waitExit(c, graceMs);
  // 기다리는 사이 새로 생긴 것까지 — 아직 살아 있으면 한 번 더 모은다.
  const all = new Set([...before, ...(exited(c) ? [] : await descendantsOf(c.pid))]);
  if (!exited(c)) c.kill("SIGKILL");
  for (const pid of all) if (signalPid(pid, 0)) signalPid(pid, "SIGKILL");
  await waitExit(c, graceMs);
};

const STDERR_KEEP = 4_000;

/**
 * 자식이 끝났다 — `close` 만 기다리지 않는다: 자식이 남긴 손자가 출력 파이프를 쥐면 `close` 는 영영 안 온다(`file-ops-mcp.ts` 와 같은 처리).
 * `exit` 뒤 남은 출력이 흘러들 짧은 틈을 두고 파이프를 놓는다. 한 번만 부른다.
 */
export const onGone = (c: ChildProcess, done: (code: number | null, error?: Error) => void): void => {
  let called = false;
  const once = (code: number | null, error?: Error): void => {
    if (called) return;
    called = true;
    c.stdout?.destroy();
    c.stderr?.destroy();
    done(code, error);
  };
  c.once("error", (e) => once(null, e));
  c.once("close", (code) => once(code));
  c.once("exit", (code) => setTimeout(() => once(code), 200));
};

/**
 * 끝나는 명령 하나(`agy -p /config` 등)를 돌려 표준 출력을 받는다. 신호나 시한이 끊으면 트리째 끝낸다.
 * ★표준 입력은 `"ignore"`(/dev/null)가 아니라 **바로 닫는 파이프**다 — 로그아웃 상태의 `agy -p` 는 /dev/null 이면 구글 로그인 창을 스스로 열고
 *  60초까지 기다리고, 파이프면 1초쯤에 실패로 끝난다(1.6.3, 2026-12-24 실측). 열어 두지 않는 것은 자식이 입력을 더 기다리지 않게.
 */
export const runOnce = (o: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs: number }): Promise<{ code: number | null; out: string; err: string }> =>
  new Promise((resolve) => {
    if (o.signal.aborted) return resolve({ code: null, out: "", err: "aborted" });
    const c = spawn(o.file, o.args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    c.stdin.on("error", () => {});
    c.stdin.end();
    let out = "";
    let err = "";
    let stopping: Promise<void> | undefined;
    const stop = (): void => { stopping ??= stopTree(c, 2_000); };
    const timer = setTimeout(stop, o.timeoutMs);
    o.signal.addEventListener("abort", stop, { once: true });
    c.stdout.setEncoding("utf8").on("data", (d: string) => { if (out.length < 200_000) out += d; });
    c.stderr.setEncoding("utf8").on("data", (d: string) => { err = (err + d).slice(-STDERR_KEEP); });
    onGone(c, (code, e) => {
      if (e !== undefined) err += e.message;
      clearTimeout(timer);
      o.signal.removeEventListener("abort", stop);
      void (stopping ?? Promise.resolve()).then(() => resolve({ code: stopping === undefined ? code : null, out, err }));
    });
  });

export class AcpProcess {
  readonly #child: ChildProcess;
  readonly #waiting = new Map<number, (r: RpcReply) => void>();
  readonly #handlers: AcpHandlers;
  #nextId = 0;
  #buffer = "";
  #stderr = "";
  #dead = false;

  constructor(o: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; handlers: AcpHandlers }) {
    this.#handlers = o.handlers;
    this.#child = spawn(o.file, o.args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child.stdin!.on("error", () => {});
    this.#child.stdout!.setEncoding("utf8").on("data", (d: string) => this.#read(d));
    this.#child.stderr!.setEncoding("utf8").on("data", (d: string) => { this.#stderr = (this.#stderr + d).slice(-STDERR_KEEP); });
    onGone(this.#child, (_code, e) => { if (e !== undefined) this.#stderr += e.message; this.#end(); });
  }

  /** 상대가 표준 오류로 남긴 끝부분 — 로그 전용. */
  get stderr(): string { return this.#stderr; }
  get dead(): boolean { return this.#dead || exited(this.#child); }

  #end(): void {
    this.#dead = true;
    const all = [...this.#waiting.values()];
    this.#waiting.clear();
    for (const done of all) done({ error: { message: "agy exited" } });
  }

  #read(chunk: string): void {
    this.#buffer += chunk;
    for (let i = this.#buffer.indexOf("\n"); i >= 0; i = this.#buffer.indexOf("\n")) {
      const line = this.#buffer.slice(0, i).trim();
      this.#buffer = this.#buffer.slice(i + 1);
      if (line === "") continue;
      let m: Json;
      try {
        m = asObject(JSON.parse(line));
      } catch {
        continue; // JSON 이 아닌 줄은 상대의 잡음이다.
      }
      this.#dispatch(m);
    }
  }

  #dispatch(m: Json): void {
    if (typeof m.method === "string") {
      const params = asObject(m.params);
      if (m.method === "session/update") return this.#handlers.onUpdate(asObject(params.update));
      if (m.id === undefined || m.id === null) return;
      if (m.method !== "session/request_permission") {
        void this.#write({ id: m.id, error: { code: -32601, message: "not supported" } }).catch(() => undefined);
        return;
      }
      void this.#handlers.onPermission(params)
        .catch((): Json => ({ outcome: { outcome: "cancelled" } }))
        .then((result) => this.#write({ id: m.id, result }))
        .catch(() => undefined);
      return;
    }
    const done = this.#waiting.get(m.id as number);
    if (done === undefined) return;
    this.#waiting.delete(m.id as number);
    const e = asObject(m.error);
    done(m.error !== undefined ? { error: { ...(typeof e.code === "number" ? { code: e.code } : {}), message: String(e.message ?? "error") } } : { result: asObject(m.result) });
  }

  #write(m: Json): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(new Error("agy is not running"));
      this.#child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`, (e) => (e == null ? resolve() : reject(e)));
    });
  }

  /** `written` = 상대에 썼다(던지면 전달 미상), `reply` = 상대의 답(자식이 죽으면 오류 답). */
  request(method: string, params: Json): { written: Promise<void>; reply: Promise<RpcReply> } {
    const id = ++this.#nextId;
    const reply = new Promise<RpcReply>((resolve) => this.#waiting.set(id, resolve));
    const written = this.#write({ id, method, params });
    written.catch((e: Error) => {
      this.#waiting.get(id)?.({ error: { message: e.message } });
      this.#waiting.delete(id);
    });
    return { written, reply };
  }
  call(method: string, params: Json): Promise<RpcReply> { return this.request(method, params).reply; }
  notify(method: string, params: Json): void { void this.#write({ method, params }).catch(() => undefined); }
  stop(graceMs: number): Promise<void> { return stopTree(this.#child, graceMs); }
}
