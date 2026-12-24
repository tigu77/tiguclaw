/**
 * **플러그인 화면의 연결 버튼** — 설치 → 로그인 → 모델 등록을 이어서 한다(2026-12-23, `docs/decisions/2026-12-23-gemini-connect-from-dashboard.md`).
 *
 * 토큰은 `agy` 가 저장하고 우리는 읽지 않는다. 로그인 주소와 코드는 화면에만 가고 로그에 남기지 않는다 — 상대의 출력은 `reasonFrom` 이 가린 것만 적는다.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { translate } from "../../../src/core/i18n.js";
import type { AuthProvider, AuthSetup, AuthSetupState } from "../../../src/core/llm-runtime/auth-registry.js";
import { getDefaultProfileName } from "../../../src/core/settings.js";
import type { PluginHost } from "../../../src/core/plugins/host.js";
import type { ProviderUsage } from "../../../src/core/plugins/provider-usage.js";
import { onGone, runOnce, stopTree } from "./acp.js";
import { installAgy, installDir, Problem, releaseName, thisMachine, type Machine } from "./install.js";
import { beforeSpawn, checkLogin, checkPlan, childEnv, findAgy, readUsage, versionOk, type Agy } from "./preflight.js";

const LOGIN_MS = 10 * 60_000;
const URL_WAIT_MS = 30_000;
/** 코드를 넣은 뒤 `agy` 가 끝나기를 기다리는 시간 — 틀린 코드에 끝나지 않고 다시 물어도 «확인하는 중» 에 멈춰 있지 않게. */
const CODE_WAIT_MS = 30_000;
const STOP_MS = 500;
const USAGE_CACHE_MS = 5 * 60_000;
const WINDOW_SECONDS: [RegExp, number][] = [[/five hour/i, 5 * 3600], [/weekly/i, 7 * 86_400]];
/** `agy models` 의 이름 끝에 붙는 추론 강도 — 떼면 강도를 정하지 않은 모델이다. */
const LEVEL_TAIL = /-(minimal|low|medium|high|xhigh|max)$/;

interface Say { key: string; vars?: Record<string, string>; tone?: "good" | "bad"; percent?: number; command?: string; said?: string }
interface Login { url?: string; asksCode: boolean; sent: boolean; send(text: string): void }
const ACTIONS = { install: "srv.agy.do.install", update: "srv.agy.do.update", connect: "srv.agy.do.connect", signIn: "srv.agy.do.signIn" };
/** 구글이 이 컴퓨터로 곧장 돌려보내는 주소인가 — 그러면 코드를 보여 주지 않고 저절로 끝난다. 읽지 못하면 코드를 묻는 쪽으로 본다. */
const comesBack = (url: string): boolean => {
  const to = new URL(url).searchParams.get("redirect_uri") ?? "";
  return URL.canParse(to) && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(to).hostname);
};
/** `agy` 가 낸 줄에서 이유로 보여도 되는 것 — 주소·계정은 가리고, 코드나 토큰일 수 있는 줄은 버린다(undefined). */
export const reasonFrom = (line: string, code?: string): string | undefined => {
  // eslint-disable-next-line no-control-regex
  const plain = line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim();
  if (!/\p{L}/u.test(plain) || plain.length > 1_000 || (code !== undefined && plain.includes(code))) return undefined;
  const text = plain.replace(/[a-z][\w+.-]*:\/\/[^\s"'<>]+/gi, "[url]").replace(/[^\s"'<>()]+(?:@|%40)[^\s"'<>()]+/gi, "[account]");
  if (/\b(?:code|state|token|secret|verifier|challenge)\s*[=:]\s*\S/i.test(text) || /signed in as|authenticated as/i.test(text)) return undefined;
  if ((text.match(/[\w+/=%.~-]{16,}/g) ?? []).some((w) => /\d/.test(w) || w.length >= 40)) return undefined;
  return text.slice(0, 200);
};
const quoted = (file: string): string => (/^[\w./:\\-]+$/.test(file) ? file : `"${file}"`);

export class Connection implements AuthProvider {
  readonly provider = "gemini";
  readonly #host: PluginHost;
  readonly #machine: Machine;
  #say: Say | undefined;
  /** 도는 작업 — 하나뿐이다. */
  #job: { ac: AbortController; done: Promise<void> } | undefined;
  /** 로그인 단계에서만. */
  #login: Login | undefined;
  readonly #waits: { login: number; url: number; code: number };
  /** 시작한 작업 수 — 조회하는 사이 작업이 시작됐으면 그 조회 결과는 옛것이다. */
  #started = 0;
  #old = false;
  #auth: boolean | undefined;
  #usage: { at: number; value: ProviderUsage | undefined } | undefined;
  /** 도는 한도 조회 — 하나뿐이다. */
  #asking: Promise<ProviderUsage | undefined> | undefined;
  readonly #closed = new AbortController();

  constructor(host: PluginHost, machine: Machine = thisMachine(), waits = { login: LOGIN_MS, url: URL_WAIT_MS, code: CODE_WAIT_MS }) {
    this.#host = host;
    this.#machine = machine;
    this.#waits = waits;
  }

  getAccessToken(): Promise<string> {
    return Promise.reject(new Error("agy keeps its own sign-in"));
  }
  isAuthenticated(): boolean | undefined {
    return this.#auth;
  }

  /**
   * 대화 턴이 `agy` 를 열며 알게 된 것 — 안내 문장이 «이 화면에서 다시 로그인·업데이트» 라고 하므로, 와 보면 그 버튼이 있어야 한다.
   * 연결 작업이 도는 중이면 그쪽이 더 새 사실이다.
   */
  noticed(what: "ready" | "signedOut" | "tooOld"): void {
    if (this.#job !== undefined) return;
    if (what === "ready") {
      this.#auth = true;
      this.#old = false;
      if (this.#say?.tone === "bad") this.#say = undefined; // 터미널에서 풀었다 — 옛 실패 문장을 남기지 않는다.
    }
    else if (what === "tooOld") { this.#old = true; this.#say = undefined; }
    else this.#signedOut();
  }
  #signedOut(): void {
    this.#auth = false;
    this.#usage = undefined;
    this.#say = undefined; // 전에 적은 «연결했습니다» 가 남지 않게.
  }

  /** 카드를 열 때 한 번(그 뒤 5분은 같은 값). 연결하지 않았으면 아무것도 띄우지 않는다. */
  async getUsage(force?: boolean): Promise<ProviderUsage | undefined> {
    this.#asking ??= this.#askUsage(force === true).finally(() => { this.#asking = undefined; });
    return this.#asking;
  }
  async #askUsage(force: boolean): Promise<ProviderUsage | undefined> {
    if (this.#job !== undefined || this.#closed.signal.aborted || this.#host.connectedModel() === undefined) return undefined;
    if (!force && this.#usage !== undefined && Date.now() - this.#usage.at < USAGE_CACHE_MS) return this.#usage.value;
    const file = findAgy(this.#host.settings.agyPath);
    if (file === undefined || beforeSpawn({ cwd: this.#host.dataDir, trustedCwd: true }) !== undefined) return undefined;
    const agy = this.#agy(file);
    const started = this.#started;
    const login = await checkLogin(agy, this.#closed.signal);
    const rows = login === undefined && this.#started === started ? await readUsage(agy, this.#closed.signal) : undefined;
    if (this.#started !== started) return undefined;
    if (rows === undefined) {
      if (login?.reason === "auth") this.#signedOut();
      else this.#auth = undefined;
      return undefined;
    }
    this.#auth = true;
    const windows = rows.filter((r) => /^gemini models$/i.test(r.group)).flatMap((r) => {
      const seconds = WINDOW_SECONDS.find(([re]) => re.test(r.name))?.[1];
      return seconds === undefined ? [] : [{ windowSeconds: seconds, remainingPercent: r.percent, ...(r.resetAtMs !== undefined ? { resetAt: r.resetAtMs } : {}) }];
    }).sort((a, b) => a.windowSeconds - b.windowSeconds);
    const value = windows.length === 0 ? undefined : { windows, measuredAt: Date.now(), limitReached: windows.some((w) => w.remainingPercent === 0) };
    this.#usage = { at: Date.now(), value };
    return value;
  }

  readonly setup: AuthSetup = {
    state: () => this.#state(),
    start: (o) => this.#start(o.sameComputer),
    paste: (text) => this.#login?.send(text),
    cancel: () => this.#job?.ac.abort(),
    disconnect: () => this.#disconnect(),
  };

  /** 플러그인이 꺼진다 — 새 시작을 받지 않고 자식을 모두 끝낸 뒤 돌아간다. */
  async close(): Promise<void> {
    this.#closed.abort();
    this.#job?.ac.abort();
    await Promise.allSettled([this.#job?.done, this.#asking]);
  }

  #agy(file: string): Agy {
    mkdirSync(this.#host.dataDir, { recursive: true });
    return { file, cwd: this.#host.dataDir, env: childEnv() };
  }

  #state(): AuthSetupState {
    const busy = this.#job !== undefined;
    const connected = this.#host.connectedModel()?.profile !== undefined;
    const found = findAgy(this.#host.settings.agyPath) !== undefined;
    const action = busy ? undefined : !found ? "install" : this.#old ? "update" : !connected ? "connect" : this.#auth === false ? "signIn" : undefined;
    const say = this.#say;
    const login = this.#job?.ac.signal.aborted === true ? undefined : this.#login; // 취소했으면 자식이 정리되는 동안에도 옛 주소를 보이지 않는다.
    return {
      connected,
      busy,
      ...(action !== undefined ? { action: translate(ACTIONS[action]) } : {}),
      ...(connected && !busy ? { disconnectAction: translate("srv.agy.do.disconnect") } : {}),
      ...(say !== undefined ? { message: [translate(say.key, say.vars), ...(say.said !== undefined ? [translate("srv.agy.said", { text: say.said })] : [])].join(" ") } : {}),
      ...(say?.tone !== undefined ? { tone: say.tone } : {}),
      ...(say?.percent !== undefined ? { percent: say.percent } : {}),
      ...(say?.command !== undefined ? { command: say.command } : {}),
      notes: login?.url !== undefined && !login.asksCode ? [{ text: translate("srv.agy.note.localhost", { command: `${quoted(findAgy(this.#host.settings.agyPath) ?? "agy")} login` }) }] : action === undefined || action === "signIn" ? [] : [
        ...(action === "install" && releaseName(this.#machine) !== undefined ? [{ text: translate("srv.agy.note.install", { dir: installDir(this.#machine) }), url: "https://antigravity.google/docs/cli/getting-started" }] : []),
        { text: translate("srv.agy.note.data") },
        { text: translate("srv.agy.note.terms"), url: "https://antigravity.google/terms" },
      ],
      ...(login?.url !== undefined && !login.sent ? { openUrl: login.url, ...(login.asksCode ? { pasteHint: translate("srv.agy.pasteHint") } : {}) } : {}),
    };
  }

  #start(sameComputer: boolean): void {
    if (this.#closed.signal.aborted || this.#job !== undefined) return; // 도는 중이면 합류.
    this.#started += 1;
    const ac = new AbortController();
    this.#say = { key: "srv.agy.step.check" };
    const done = this.#run(ac.signal, sameComputer).then(
      (say) => { this.#say = say; },
      (e: unknown) => {
        if (ac.signal.aborted) this.#say = { key: "srv.agy.cancelled" };
        else if (e instanceof Problem) this.#say = { key: e.key, vars: e.vars, tone: "bad", ...(e.command !== undefined ? { command: e.command } : {}), ...(e.said !== undefined ? { said: e.said } : {}) };
        else {
          this.#say = { key: "srv.agy.connectFailed", tone: "bad" };
          this.#host.log(`connect failed: ${e instanceof Error ? e.name : "unknown"}`);
        }
      },
    ).finally(() => { this.#job = undefined; });
    this.#job = { ac, done };
  }

  async #run(signal: AbortSignal, sameComputer: boolean): Promise<Say> {
    const updating = this.#old;
    const early = beforeSpawn({ cwd: this.#host.dataDir, trustedCwd: true });
    if (early !== undefined) throw new Problem("srv.agy.noKeychain");
    let file = findAgy(this.#host.settings.agyPath);
    if (file === undefined) {
      if (String(this.#host.settings.agyPath ?? "").trim() !== "") throw new Problem("srv.agy.badPath");
      file = await installAgy({
        fetch: this.#host.fetch as typeof fetch, machine: this.#machine, signal,
        onStep: (key, percent) => { this.#say = { key, ...(percent !== undefined ? { percent } : {}) }; },
      });
      this.#say = { key: "srv.agy.step.check" };
    }
    const agy = this.#agy(file);
    const run = (args: string[], timeoutMs: number): ReturnType<typeof runOnce> => runOnce({ ...agy, args, signal, timeoutMs });

    const tooOld = async (): Promise<boolean> => {
      const r = await run(["--version"], 30_000);
      signal.throwIfAborted();
      if (r.code !== 0) throw new Error("agy --version failed"); // 못 읽은 것은 «낮음» 이 아니다.
      return !versionOk(r.out.trim());
    };
    this.#old = await tooOld();
    if (this.#old) {
      if (!updating) throw new Problem("srv.agy.needsUpdate");
      this.#say = { key: "srv.agy.step.update" };
      await run(["update"], LOGIN_MS);
      signal.throwIfAborted();
      this.#old = await tooOld();
      if (this.#old) throw new Problem("srv.agy.updateFailed", {}, `${quoted(file)} update`);
    }

    let problem = await checkLogin(agy, signal);
    signal.throwIfAborted();
    if (problem?.reason === "auth") {
      this.#auth = false;
      const { sent, said } = await this.#signIn(agy, signal, sameComputer);
      this.#say = { key: "srv.agy.step.check" };
      problem = await checkLogin(agy, signal);
      signal.throwIfAborted();
      if (problem?.reason === "auth") throw new Problem(sent ? "srv.agy.codeFailed" : "srv.agy.signInFailed", {}, `${quoted(file)} login`, said);
    }
    problem ??= await checkPlan(agy, signal);
    signal.throwIfAborted();
    if (problem !== undefined) throw new Problem(problem.key);
    this.#auth = true;
    this.#usage = undefined;

    const have = this.#host.connectedModel()?.profile;
    if (have !== undefined) return { key: "srv.agy.signedIn", vars: { profile: have }, tone: "good" };
    const models = await run(["models"], 60_000);
    signal.throwIfAborted();
    const id = models.out.split("\n").map((l) => l.split("\t")[0]!.trim()).find((m) => /^gemini-[\w.-]+$/i.test(m));
    if (id === undefined) throw new Problem("srv.agy.noModels");
    try {
      const { profile } = this.#host.connectModel({ name: "gemini", model: id.replace(LEVEL_TAIL, ""), description: "Google Gemini (Antigravity)" });
      const name = profile ?? "gemini";
      return { key: getDefaultProfileName() === name ? "srv.agy.connectedDefault" : "srv.agy.connected", vars: { profile: name }, tone: "good" };
    } catch {
      throw new Problem("srv.agy.settingsBroken");
    }
  }

  /**
   * `agy login` — 대시보드를 agy 와 같은 컴퓨터에서 보면 그대로 띄운다: agy 가 브라우저를 열고 저절로 끝난다. 다른 기기면 `--no-browser` 로 띄워 코드를 받는다.
   * 어느 쪽이든 코드가 필요한지는 **agy 가 낸 주소**가 정한다 — agy 는 브라우저를 못 쓴다고 보면 스스로 코드 방식으로 바꾼다고 한다(공식 변경 기록 — 본 적은 없다).
   * 끝났는지는 부른 쪽이 `login --status` 로 본다. `sent` = 코드를 넘겼는가, `said` = agy 가 마지막에 말한 이유(가린 것).
   */
  async #signIn(agy: Agy, signal: AbortSignal, sameComputer: boolean): Promise<{ sent: boolean; said?: string }> {
    this.#say = { key: "srv.agy.step.link" };
    const c = spawn(agy.file, ["login", ...(sameComputer ? [] : ["--no-browser"])], { cwd: agy.cwd, env: agy.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stopping: Promise<void> | undefined;
    const stop = (): void => { stopping ??= stopTree(c, STOP_MS); };
    let codeWait: NodeJS.Timeout | undefined;
    let code: string | undefined;
    const rest = { out: "", err: "" };
    const login: Login = {
      asksCode: false,
      sent: false,
      send: (text) => {
        const line = text.replace(/[\r\n]+/g, "").trim();
        if (login.sent || !login.asksCode || line === "" || line.length > 4_096) return;
        login.sent = true;
        code = line;
        rest.out = ""; // 줄바꿈 없이 끝난 «코드를 넣으세요» 는 이유가 아니다.
        c.stdin.write(`${line}\n`);
        this.#say = { key: "srv.agy.step.code" };
        codeWait = setTimeout(stop, this.#waits.code);
      },
    };
    this.#login = login;
    // 데몬이 정리 없이 끝날 때(크래시·강제 종료 시한)도 로그인 창구를 남기지 않는다. 정상 종료는 `close()` 가 한다.
    const onExit = (): void => { c.kill("SIGKILL"); };
    process.once("exit", onExit);
    let timedOut = false;
    const late = (): void => { timedOut = true; stop(); };
    const limit = setTimeout(late, this.#waits.login);
    const noUrl = sameComputer ? undefined : setTimeout(late, this.#waits.url);
    signal.addEventListener("abort", stop, { once: true });
    let said: string | undefined;
    let hidden = 0;
    const line = (text: string, from: "out" | "err"): void => {
      const url = /https:\/\/\S+/.exec(text)?.[0];
      if (url !== undefined && URL.canParse(url) && new URL(url).hostname === "accounts.google.com") {
        if (login.sent) return;
        // 나중에 낸 주소가 이긴다 — 방식을 바꾸면 앞 주소로는 끝나지 않는다.
        login.url = url;
        login.asksCode = !comesBack(url);
        clearTimeout(noUrl);
        this.#say = { key: login.asksCode ? "srv.agy.step.paste" : "srv.agy.step.browser" };
      } else if (text.trim() !== "" && (from === "err" || login.sent)) { // 표준 출력은 코드를 넘기기 전엔 안내문이다.
        const reason = reasonFrom(text, code);
        if (reason === undefined) hidden += 1; else said = reason;
      }
    };
    /** 줄 단위로 — 표준 출력과 오류는 따로 모은다(한 줄이 둘로 섞이지 않게). */
    const read = (stream: NodeJS.ReadableStream, from: "out" | "err"): void => {
      stream.setEncoding("utf8").on("data", (d: string) => {
        const parts = (rest[from] + d).slice(-20_000).split("\n");
        rest[from] = parts.pop()!;
        for (const p of parts) line(p, from);
      });
    };
    c.stdin.on("error", () => {});
    read(c.stdout, "out");
    read(c.stderr, "err");
    const gone = await new Promise<string>((resolve) => { onGone(c, (exit, e) => resolve(e !== undefined ? "not started" : String(exit ?? c.signalCode))); });
    await stopping;
    line(rest.out, "out");
    line(rest.err, "err");
    c.stdin.destroy();
    for (const t of [limit, noUrl, codeWait]) clearTimeout(t);
    signal.removeEventListener("abort", stop);
    process.off("exit", onExit);
    this.#login = undefined;
    signal.throwIfAborted();
    // 실패했을 때 어디서 갈렸는지 볼 유일한 자리다 — 주소·코드·계정은 넣지 않는다.
    const flow = login.url === undefined ? "none" : login.asksCode ? "code" : "browser";
    this.#host.log(`agy login ended: asked=${sameComputer ? "browser" : "code"} flow=${flow} codeSent=${login.sent} stopped=${stopping !== undefined} exit=${gone} hiddenLines=${hidden}${gone === "0" || said === undefined ? "" : ` said=${JSON.stringify(said)}`}`);
    if (timedOut && !login.sent) throw new Problem(login.url === undefined ? "srv.agy.noSignInPage" : "srv.agy.signInTimeout", {}, `${quoted(agy.file)} login`);
    return { sent: login.sent, ...(said !== undefined && gone !== "0" && stopping === undefined ? { said } : {}) };
  }

  #disconnect(): { ok: boolean; message: string } {
    if (this.#job !== undefined) return { ok: false, message: translate("srv.agy.busy") };
    try {
      const { kept } = this.#host.disconnectModel();
      this.#say = undefined;
      this.#usage = undefined;
      this.#auth = undefined;
      return { ok: true, message: translate(kept ? "srv.agy.disconnectedKept" : "srv.agy.disconnected") };
    } catch {
      return { ok: false, message: translate("srv.agy.settingsBroken") };
    }
  }
}
