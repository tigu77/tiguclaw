/**
 * 1st-party 번들 플러그인 — **Google Antigravity 구독의 Gemini 로 비서를 실행**한다(2026-12-23,
 *  `docs/decisions/2026-12-23-executor-plugin-structure.md`).
 *
 * 무수정 `agy` 를 ACP 로 감싼다. 토큰을 꺼내지 않고 사용자의 `agy` 설정도 고치지 않는다. ★설정(`models.providers` 의 `plugin:antigravity`)에 적지 않으면
 * 자식 기동도 확인도 하지 않는다 — 등록만 돼 있다.
 */
import { createHash } from "node:crypto";
import { translate } from "../../../src/core/i18n.js";
import type { Executor, ExecutorFailure, ExecutorOpenOptions, ExecutorSession } from "../../../src/core/llm-runtime/executor-registry.js";
import type { EventBus } from "../../../src/core/eventbus.js";
import type { PluginHost } from "../../../src/core/plugins/host.js";
import { AcpProcess, asObject } from "./acp.js";
import { MAIN_AGENT, TEXT_AGENT, writeAgents } from "./agents.js";
import { Connection } from "./connect.js";
import { beforeSpawn, checkHook, checkLogin, checkPlan, childEnv, exhausted, findAgy, refuse, versionOk, type Agy } from "./preflight.js";
import { AgySession, BRIDGE_NAME } from "./session.js";
import { toolGuide } from "./tool-guide.js";

/** ★`agy` 는 MCP 호출 하나를 3분에 끊는다 — 설정으로도 진행 알림으로도 안 늘어난다(1.6.3 실측). 요청은 실측 18만 바이트까지 온전히 갔고, 넘으면 오류 없이 뒤(현재 요청)가 잘렸다. */
const LIMITS = { promptBytes: 180_000, systemBytes: 160_000, toolCallMs: 165_000 };
/** 지침은 30만 바이트까지 온전히 갔다(1.6.3, 요청 17.5만과 함께) — 코어 지침을 뺀 나머지가 도구 안내의 자리다. */
const SYSTEM_TOTAL_BYTES = 300_000;
const COMMANDS_WAIT_MS = 5_000;
/** 상대 대화를 이어 여는 데 쓰는 시간의 상한 — 넘으면 새 대화로 연다(실측 약 2초). */
const RESUME_WAIT_MS = 20_000;

/** 이어 열 표 — 그 대화가 우리가 떠날 때와 같은지 확인할 것들. 계정은 해시로만 둔다. */
interface Ticket { id: string; file: string; version: string; account: string; asked: string; said: string }
const readTicket = (s: string | undefined): Ticket | undefined => {
  if (s === undefined) return undefined;
  try {
    const t = asObject(JSON.parse(s));
    return ["id", "file", "version", "account", "asked", "said"].every((k) => typeof t[k] === "string") ? (t as unknown as Ticket) : undefined;
  } catch {
    return undefined;
  }
};

const optionOf = (configOptions: unknown, id: string): { current?: string; values: string[] } => {
  const o = (Array.isArray(configOptions) ? configOptions : []).map(asObject).find((x) => x.id === id) ?? {};
  const values = (Array.isArray(o.options) ? o.options : []).map((v) => asObject(v).value).filter((v): v is string => typeof v === "string" && /^[\w.-]{1,60}$/.test(v));
  return { ...(typeof o.currentValue === "string" ? { current: o.currentValue } : {}), values };
};

const openAgy = async (host: PluginHost, o: ExecutorOpenOptions, noticed: Connection["noticed"]): Promise<{ ok: true; session: ExecutorSession } | ExecutorFailure> => {
  const file = findAgy(host.settings.agyPath);
  if (file === undefined) return refuse(translate("srv.agy.notFound"));
  const early = beforeSpawn(o);
  if (early !== undefined) return early;
  if (o.signal.aborted) return { ok: false, reason: "failed", detail: "aborted" };
  const stale = (detail: string): ExecutorFailure => ({ ok: false, reason: "stale", detail });
  const prior = readTicket(o.resume);
  if (o.resume !== undefined && prior === undefined) return stale("unreadable ticket");
  if (prior !== undefined && prior.file !== file) return stale("agy path changed");
  const agy: Agy = { file, cwd: o.cwd, env: childEnv() };
  const root = writeAgents(host.dataDir);

  // 확인이 어긋나면 나란히 돌던 나머지도 바로 끊는다.
  const stop = new AbortController();
  const onAbort = (): void => stop.abort();
  o.signal.addEventListener("abort", onAbort, { once: true });
  let account = "";
  // 로그인을 먼저 끝까지 본다 — 로그아웃 상태에서 나머지를 띄우면 `agy` 가 구글 로그인 창을 연다.
  const login = await checkLogin(agy, stop.signal, (line) => { account = createHash("sha256").update(line).digest("base64url"); });
  if (login !== undefined || o.signal.aborted || (prior !== undefined && account !== prior.account)) {
    o.signal.removeEventListener("abort", onAbort);
    if (o.signal.aborted) return { ok: false, reason: "failed", detail: "aborted" };
    if (login === undefined) return stale("account changed");
    if (login.reason === "auth") noticed("signedOut");
    return login;
  }
  const withTools = o.tools !== undefined;
  const later = new AbortController(); // 실패 뒤 한도 조회는 세션을 닫을 때까지만.
  let usage: Promise<unknown> | undefined;
  /** 상대가 말한 지금의 모델·강도 — 여는 확인이 끝난 뒤에만 적고, 상대가 바뀌었다고 알리면 따라간다. */
  let applied: { model?: string; reasoning?: string } | undefined;
  const session = new AgySession({ io: o.io, withTools, onFailure: () => { const u = exhausted(agy, o.model, later.signal); usage = u; return u; } });
  const acp = new AcpProcess({
    ...agy,
    args: ["acp", "--add-dir", root, "--agent", withTools ? MAIN_AGENT : TEXT_AGENT],
    handlers: {
      onUpdate: (u) => {
        // 알림에는 설정 전체가 온다(ACP 규격) — 통째로 바꿔, 강도가 없는 모델로 바뀌었을 때 앞 모델의 강도가 남지 않게 한다.
        if (u.sessionUpdate === "config_option_update" && applied !== undefined && Array.isArray(u.configOptions)) {
          applied = { model: optionOf(u.configOptions, "model").current, reasoning: optionOf(u.configOptions, "thought_level").current };
        }
        session.onUpdate(u);
      },
      onPermission: (p) => session.onPermission(p),
    },
  });
  session.bind(acp);
  let sessionId = "";
  let version = "";
  const failed = (detail: string): ExecutorFailure => ({ ok: false, reason: "failed", detail: `${detail} ${acp.stderr}` });

  const connect = async (): Promise<ExecutorFailure | undefined> => {
    const init = await acp.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "tiguclaw", version: "1" },
    });
    if (init.error !== undefined) return failed(`initialize: ${init.error.message}`);
    // 버전은 **실행할 그 자식**이 말한 값으로 본다.
    version = String(asObject(init.result?.agentInfo).version);
    if (!versionOk(version)) { noticed("tooOld"); return refuse(translate("srv.agy.tooOld")); }
    const system = o.tools === undefined ? o.system : o.system + toolGuide(o.tools.list, SYSTEM_TOTAL_BYTES - Buffer.byteLength(o.system));
    if (prior !== undefined && version !== prior.version) return stale(`agy ${prior.version} -> ${version}`);
    session.replaying(prior !== undefined);
    const created = await acp.call(prior !== undefined ? "session/load" : "session/new", {
      ...(prior !== undefined ? { sessionId: prior.id } : {}),
      cwd: o.cwd,
      mcpServers: o.tools === undefined ? [] : [{ type: "http", name: BRIDGE_NAME, url: o.tools.url, headers: Object.entries(o.tools.headers).map(([name, value]) => ({ name, value })) }],
      _meta: { antigravity: { systemPrompt: { append: system } } },
    });
    if (created.error?.code === -32000) return { ok: false, reason: "auth", detail: created.error.message, hint: translate("srv.agy.signIn") };
    session.replaying(false);
    const id = prior?.id ?? created.result?.sessionId;
    if (created.error !== undefined || typeof id !== "string") return failed(`session: ${created.error?.message ?? "no sessionId"}`);
    sessionId = id;
    // 사용자가 터미널의 `agy` 에서 이 대화를 이어 갔거나 되감았으면 여기서 다르다.
    const { asked, said } = session.talk;
    if (prior !== undefined && (asked !== prior.asked || said !== prior.said)) return stale(`the conversation differs (${asked !== prior.asked ? "user" : "agent"} text)`);
    const mode = asObject(created.result?.modes).currentModeId;
    if (mode !== "default") return refuse(translate("srv.agy.notDefaultMode"), `mode ${String(mode)}`);
    const caps = asObject(asObject(init.result?.agentCapabilities).promptCapabilities);
    session.ready(id, caps.image === true);

    // ★없는 이름을 줘도 `agy` 는 오류 없이 **기본 에이전트**로 연다 — 기본 에이전트만 내는 명령이 보이거나 목록이 안 오면 쓰지 않는다.
    const commands = await session.commands(COMMANDS_WAIT_MS);
    if (commands === undefined || commands.includes("goal") || commands.includes("schedule")) return refuse(translate("srv.agy.agentNotLoaded"), `commands: ${commands?.join(",") ?? "(none)"}`);

    let options: unknown = created.result?.configOptions;
    const set = async (configId: string, value: string): Promise<boolean> => {
      const r = await acp.call("session/set_config_option", { sessionId: id, configId, value });
      if (r.error === undefined) options = r.result?.configOptions;
      return r.error === undefined;
    };
    const choices = (configId: string): string => optionOf(options, configId).values.join(", ");
    if (!(await set("model", o.model))) return refuse(translate("srv.agy.badModel", { model: o.model, choices: choices("model") }));
    if (o.reasoning !== undefined && !(await set("thought_level", o.reasoning))) return refuse(translate("srv.agy.badReasoning", { value: o.reasoning, choices: choices("thought_level") }));
    const model = optionOf(options, "model").current;
    const level = optionOf(options, "thought_level").current;
    // 모델 이름의 `-low` 같은 꼬리는 상대가 스스로 나눠 읽는다.
    const modelOk = model !== undefined && (model === o.model || (o.model.startsWith(`${model}-`) && (o.reasoning !== undefined || o.model === `${model}-${level}`)));
    if (!modelOk) return refuse(translate("srv.agy.badModel", { model: o.model, choices: choices("model") }), `model ${String(model)}`);
    if (o.reasoning !== undefined && level !== o.reasoning) return refuse(translate("srv.agy.badReasoning", { value: o.reasoning, choices: choices("thought_level") }), `thought_level ${String(level)}`);
    applied = { model, reasoning: level };
    return undefined;
  };

  /** 이어 열다 어긋나면 이유가 무엇이든 새 대화로 — 진짜 문제면 새로 열 때 같은 것이 제 안내와 함께 나온다. 로그인은 그대로 알린다. */
  const reconnect = async (): Promise<ExecutorFailure | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<ExecutorFailure>((resolve) => { timer = setTimeout(() => resolve(stale("timed out")), RESUME_WAIT_MS); });
    const f = await Promise.race([connect(), late]).finally(() => clearTimeout(timer));
    return f === undefined || f.reason === "auth" || f.reason === "stale" ? f : stale(f.detail);
  };

  let good = false;
  const checks = Promise.all([checkPlan(agy, stop.signal), withTools ? checkHook(agy, root, stop.signal) : undefined]).then(([plan, hook]) => plan ?? hook);
  try {
    const aborted = new Promise<ExecutorFailure>((resolve) => {
      const done = (): void => resolve(failed("aborted"));
      if (stop.signal.aborted) done();
      else stop.signal.addEventListener("abort", done, { once: true });
    });
    // 확인(설정·훅)과 연결을 나란히 — 먼저 어긋난 쪽이 이긴다. 둘 다 통과해야 연다.
    const problem = await new Promise<ExecutorFailure | undefined>((resolve) => {
      const parts = [checks, prior === undefined ? connect() : reconnect()];
      for (const p of [...parts, aborted]) p.then((f) => { if (f !== undefined) resolve(f); }, (e: unknown) => resolve(failed(String(e))));
      void Promise.all(parts).then(() => resolve(undefined), () => undefined);
    });
    if (problem !== undefined) {
      if (problem.reason === "auth") noticed("signedOut");
      return problem;
    }
    good = true;
    noticed("ready");
    return {
      ok: true,
      session: {
        get applied() { return applied; },
        send: async (p) => {
          const r = await session.send(p);
          if (!r.ok && r.reason === "auth") noticed("signedOut");
          if (!r.ok || !session.continuable) return r;
          const { context } = session; // 모르면 없는 채로 — 이을지는 코어가 정한다.
          const ticket: Ticket = { id: sessionId, file, version, account, ...session.talk };
          return { ...r, ...(context !== undefined ? { context } : {}), resume: JSON.stringify(ticket) };
        },
        steer: (p) => session.steer(p),
        close: async () => { later.abort(); await Promise.all([session.close(), usage]); },
      },
    };
  } finally {
    o.signal.removeEventListener("abort", onAbort);
    if (!good) { stop.abort(); await Promise.allSettled([session.close(), checks]); } // 띄운 자식을 모두 끝낸 뒤 돌아간다.
  }
};

export default class AntigravityPlugin {
  #connection: Connection | undefined;
  #release: (() => void) | undefined;

  async startService(_bus: EventBus, host?: PluginHost): Promise<void> {
    if (host === undefined) return;
    const connection = new Connection(host);
    const r = host.registerAuthProvider(connection);
    if (!r.ok) throw new Error(r.error);
    this.#connection = connection;
    this.#release = r.release;
  }
  async stop(): Promise<void> {
    this.#release?.();
    await this.#connection?.close();
  }

  getExecutor(host: PluginHost): Executor {
    return { native: ["files", "search"], limits: LIMITS, open: (o) => openAgy(host, o, (what) => this.#connection?.noticed(what)) };
  }
}
