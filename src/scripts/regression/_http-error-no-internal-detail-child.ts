/**
 * 자식 프로브 — `http-error-no-internal-detail` 이 빈 전용 홈(`TIGUCLAW_HOME`·`HOME`·`TMPDIR`)으로 띄운다.
 *
 * 설정·활동·첨부 라우트 핸들러를 **실제로 부른다**. 응답 객체의 첫 `writeHead` 가 합성 예외(가짜 경로·스택)를
 *  던지게 해 라우트의 `catch` 로 보낸 뒤, 두 번째로 쓰인 응답을 기록한다. 같은 입력의 정상 응답·입력 오류·
 *  권한 거부·깨진 설정 파일 안내도 같이 기록한다. 판정은 부모가 한다(여기는 관측만).
 *
 * ★설정을 덮어쓰고(마지막엔 깨진 파일로) 저장소·첨부 폴더를 만들므로, **부모가 넘긴 임시 루트(`HTTP_PROBE_ROOT`) 안이
 *  아니면 아무것도 건드리지 않고 끝난다** — 단독 실행하면 기본 홈이 사용자 홈이다. 저장소·경로 모듈은 그 확인 뒤에
 *  불러온다(형제 `_gateway-error-no-internal-detail-child.ts` 와 같은 관용구).
 */
import { Readable, Writable } from "node:stream";
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import type http from "node:http";

const ROOT = process.env.HTTP_PROBE_ROOT ?? "";
/** 링크 자체를 포함해 그 자리에 무엇이든 있는가(`existsSync` 는 대상이 없는 링크를 «없음» 으로 본다). */
const present = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
/** 실경로 기준으로 루트 **안쪽**인가(없는 경로는 있는 조상까지 올라가 판정 — macOS `/var` ↔ `/private/var`).
 *  대상이 없는 심볼릭 링크는 실경로를 확인할 수 없으니 밖으로 본다(쓰면 링크를 따라간다). */
const insideRoot = (p: string): boolean => {
  if (ROOT === "" || p === "" || !existsSync(ROOT)) return false;
  let probe = path.resolve(p);
  const rest: string[] = [];
  while (!existsSync(probe)) {
    if (present(probe)) return false;
    rest.unshift(path.basename(probe));
    const up = path.dirname(probe);
    if (up === probe) return false;
    probe = up;
  }
  const real = path.join(realpathSync(probe), ...rest);
  return real.startsWith(realpathSync(ROOT) + path.sep);
};
const refuse = (why: string): never => {
  console.error(`probe refused: ${why} — 부모 회귀(http-error-no-internal-detail)로만 돈다`);
  process.exit(2);
};
for (const k of ["TIGUCLAW_HOME", "HOME", "TMPDIR"]) {
  if (!insideRoot(process.env[k] ?? "")) refuse(`${k} 가 임시 루트 밖`);
}
// 저장소는 `DATA_DIR`(있으면 홈보다 우선)와 cwd 의 옛 `./data`(있으면 옮겨 온다)도 쓴다 — 둘 다 루트 안이어야 한다.
if (!insideRoot(process.cwd())) refuse("cwd 가 임시 루트 밖");
// cwd 의 옛 `./data` 는 저장소가 새 자리로 옮기고 원본을 지운다 — 빈 전용 cwd 가 이 프로브의 계약이라 있으면 거절한다.
if (present(path.join(process.cwd(), "data"))) refuse("cwd 에 옛 data 가 있음");
const dataDirEnv = process.env.DATA_DIR?.trim() ?? "";
if (dataDirEnv !== "" && !insideRoot(dataDirEnv)) refuse("DATA_DIR 가 임시 루트 밖");
process.env.HTTP_BRIDGE_HANDLER_TIMEOUT_MS = "50";
const { initStore } = await import("../../store/sessions.js");
const { getPaths } = await import("../../core/paths.js");
const { resolveModelProfiles } = await import("../../core/llm-runtime/builtin-profiles.js");
const { collectInventory } = await import("../../core/plugins/inventory.js");

// ★플러그인은 **동적으로** 불러온다 — 정적 import(타입 포함)는 `tsc` 빌드가 `rootDir`(=src) 밖 파일을 끌어들여
//  TS6059 로 죽는다(2026-11-28 검토가 잡았다). 형제 프로브(`_file-view-race-child.ts`)와 같은 관용구.
type Handler = (ctx: never) => Promise<void>;
const plugin = async (rel: string): Promise<Record<string, Handler>> =>
  (await import(new URL(`../../../plugins/http-bridge/${rel}`, import.meta.url).href)) as Record<string, Handler>;

/** 합성 예외에만 들어 있는 표식 — 응답·로그에 이 글자가 보이면 원문이 샌 것이다. */
const MARK = "/Users/synthetic-probe-user/.tiguclaw/data/SYNTH-SECRET.db";
const synthetic = (): Error => {
  const e = new Error(`ENOENT: no such file or directory, open '${MARK}'`);
  e.stack = `Error: ENOENT: no such file or directory, open '${MARK}'\n    at Object.openSync (node:fs:573:3)\n    at probe (${MARK}:1:1)`;
  return e;
};

/** `escaped` = 핸들러가 예외를 잡지 않고 던졌다(이 경로는 최상위 catch 몫이다). 이름만 남긴다. */
interface Captured { status: number | null; body: string; writes: number; escaped?: string }

/** 첫 `writeHead` 가 `fail` 을 던지는 가짜 응답 — 라우트의 성공 쓰기가 try 안이라 그 catch 로 간다. */
const fakeRes = (fail?: () => Error): { res: http.ServerResponse; out: Captured } => {
  // 첨부는 pipeline으로 쓰므로 end만 흉내 내면 헤더 이후 전송이 실패한다.
  const chunks: Buffer[] = [];
  const out: Captured = {
    status: null,
    writes: 0,
    get body() { return Buffer.concat(chunks).toString("utf8"); },
  };
  let armed = fail !== undefined;
  const res = Object.assign(new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  }), {
    headersSent: false,
    writeHead(status: number) {
      if (armed) {
        armed = false;
        throw fail!();
      }
      out.status = status;
      out.writes += 1;
      return this;
    },
  });
  return { res: res as unknown as http.ServerResponse, out };
};

const fakeReq = (raw: string | undefined): http.IncomingMessage => {
  const buf = Buffer.from(raw ?? "", "utf8");
  const r = Readable.from(buf.length > 0 ? [buf] : []) as unknown as http.IncomingMessage;
  (r as unknown as { headers: Record<string, string> }).headers = { "content-length": String(buf.length) };
  return r;
};

const call = async (h: Handler, pathname: string, body: unknown, fail?: () => Error, overrides: object = {}): Promise<Captured> => {
  const { res, out } = fakeRes(fail);
  const ctx = {
    req: fakeReq(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)),
    res,
    url: new URL(`http://127.0.0.1${pathname}`),
    pathname,
    channelName: "http-bridge",
    bus: null,
    sseClients: new Set(),
    channelHandler: null,
    ...overrides,
  } as never;
  try {
    await h(ctx);
  } catch (e) {
    out.escaped = e instanceof Error ? e.name : "unknown";
  }
  return out;
};

void (async () => {
  // 실제 쓰기 자리도 루트 안인지 본다(심볼릭 링크로 밖을 가리키는 설정 파일 등) — 게이트웨이 자식과 같은 확인.
  const p = getPaths();
  for (const [k, v] of Object.entries({ home: p.home, data: p.data, settings: p.settings, attachmentsDir: p.attachmentsDir })) {
    if (!insideRoot(v)) refuse(`${k} 가 임시 루트 밖`);
  }
  initStore();
  const chat = await plugin("routes-chat.ts");
  const auth = await plugin("routes-auth.ts");
  const settings = await plugin("routes-settings.ts");
  const activity = await plugin("routes-activity.ts");
  const files = await plugin("routes-files.ts");
  // 빈 홈엔 고를 프로파일이 없을 수 있다(빌트인 조립은 자격에 달렸다) — 프로브 전용 하나를 심는다.
  writeFileSync(p.settings, JSON.stringify({ models: { profiles: { probe: { pool: ["anthropic:claude-sonnet-5"] } } } }), "utf8");
  const profile = Object.keys(resolveModelProfiles().profiles)[0] ?? "";
  const inv = await collectInventory();
  const moduleName = [...inv.channel, ...inv.external_plugin][0]?.name ?? "";
  mkdirSync(p.attachmentsDir, { recursive: true });
  writeFileSync(path.join(p.attachmentsDir, "probe.txt"), "probe");

  // 성공 쓰기가 try 안에 있는 라우트 전부 — 같은 입력으로 정상(200)과 합성 예외(500)를 둘 다 본다.
  const cases: Array<[string, Handler, string, unknown]> = [
    ["history", chat.handleChatHistory, "/chat-history", undefined],
    ["search", chat.handleChatSearch, "/chat-search?q=probe", undefined],
    ["set-default-profile", settings.handleSetDefaultProfile, "/set-default-profile", { name: profile }],
    ["set-profile-color", settings.handleSetProfileColor, "/set-profile-color", { name: profile, color: "#336699" }],
    ["set-suggestion", settings.handleSetSuggestion, "/set-suggestion", { enabled: true }],
    ["set-memory-cap", settings.handleSetMemoryCap, "/set-memory-cap", { bytes: 0 }],
    ["memory-cap", settings.handleGetMemoryCap, "/memory-cap", undefined],
    ["set-limit-resume", settings.handleSetLimitResume, "/set-limit-resume", { enabled: true }],
    ["set-notify-owner", settings.handleSetNotifyOwner, "/set-notify-owner", { enabled: false }],
    ["set-locale", settings.handleSetLocale, "/set-locale", { locale: "en" }],
    ["set-theme", settings.handleSetTheme, "/set-theme", {}],
    ["set-egress", settings.handleSetEgress, "/set-egress", { channels: [] }],
    ["set-session-profile", settings.handleSetSessionProfile, "/set-session-profile", { threadKey: "probe-thread", profile: "" }],
    ["set-module-enabled", settings.handleSetModuleEnabled, "/set-module-enabled", { name: moduleName, enabled: true }],
    ["model-profiles", settings.handleGetModelProfiles, "/model-profiles", undefined],
    ["providers", settings.handleGetProviders, "/providers", undefined],
    ["endpoint-calls", activity.handleEndpointCalls, "/endpoint-calls", undefined],
    ["all-activity", activity.handleAllActivity, "/all-activity", undefined],
    ["attachments", files.handleAttachmentServe, "/attachments/probe.txt", undefined],
  ];
  const normal: Record<string, Captured> = {};
  const injected: Record<string, Captured> = {};
  for (const [name, h, pathname, body] of cases) {
    normal[name] = await call(h, pathname, body);
    injected[name] = await call(h, pathname, body, synthetic);
  }

  // 디코딩이 아닌 자리(응답 쓰기)의 `URIError` — «URI malformed» 보존이 예외 **종류**가 아니라 **디코딩 자리**에만 걸리는가.
  injected["attachments-urierror-on-write"] = await call(files.handleAttachmentServe, "/attachments/probe.txt", undefined, () => new URIError(MARK));

  // 입력 오류·권한 거부 — 기존 안내가 그대로인지 부모가 문자열로 대조한다.
  const input: Record<string, Captured> = {
    badBody: await call(settings.handleSetSuggestion, "/set-suggestion", "{"),
    suggestionType: await call(settings.handleSetSuggestion, "/set-suggestion", { enabled: "yes" }),
    memoryCapRange: await call(settings.handleSetMemoryCap, "/set-memory-cap", { bytes: -1 }),
    unknownProfile: await call(settings.handleSetDefaultProfile, "/set-default-profile", { name: "no-such-profile-probe" }),
    unknownTheme: await call(settings.handleSetTheme, "/set-theme", { theme: "no-such-theme-probe" }),
    unknownSessionProfile: await call(settings.handleSetSessionProfile, "/set-session-profile", { threadKey: "probe-thread", profile: "no-such-profile-probe" }),
    unknownModule: await call(settings.handleSetModuleEnabled, "/set-module-enabled", { name: "no-such-module-probe", enabled: true }),
    malformedUri: await call(files.handleAttachmentServe, "/attachments/%E0%A4%A", undefined),
    missingFile: await call(files.handleAttachmentServe, "/attachments/none.txt", undefined),
    traversal: await call(files.handleAttachmentServe, "/attachments/..%2F..%2Fsettings.json", undefined),
  };

  // 외부 인증·소켓 없이 실제 레지스트리와 메시지 핸들러를 통과시킨다.
  const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
  const { translate } = await import("../../core/i18n.js");
  const provider = "probe-login";
  let failLogin = false;
  registerAuthProvider({
    provider, getAccessToken: async () => "",
    login: {
      label: "probe",
      async begin() {
        if (failLogin) throw synthetic();
        return { summary: "probe plan" };
      },
      async finish(pasted) {
        if (failLogin) throw pasted;
        return { ok: false, message: "probe guidance" };
      },
    },
  });
  const begin = () => call(auth.handleAuthLoginBegin, "/auth-login-begin", { provider });
  const finish = (pasted: string) => call(auth.handleAuthLoginFinish, "/auth-login-finish", { provider, pasted });
  const plan = await begin();
  const guidance = await finish(MARK);
  failLogin = true;
  const send = (body: unknown, overrides: object = {}) => call(chat.handleMessages, "/messages", body, undefined, {
    channelHandler: async () => { throw synthetic(); }, ...overrides,
  });
  const broken = fakeReq("{}");
  Object.assign(broken, { async *[Symbol.asyncIterator]() { throw synthetic(); } });
  const { BODY_LIMIT_ATTACHMENTS } = await import(new URL("../../../plugins/http-bridge/http-body.ts", import.meta.url).href);
  const atLimit = fakeReq("{");
  atLimit.headers["content-length"] = String(BODY_LIMIT_ATTACHMENTS);
  const large = fakeReq("{");
  large.headers["content-length"] = String(BODY_LIMIT_ATTACHMENTS + 1);
  // 첨부 폴더 자리를 일반 파일로 막아 실제 저장 오류를 낸다.
  writeFileSync(path.join(p.attachmentsDir, "probe-blocked"), "blocked");
  const edge = {
    plan, guidance, empty: await finish(" "), begin: await begin(), finish: await finish(MARK),
    body: await send({}, { req: broken }), large: await send({}, { req: large }), malformed: await send({}, { req: atLimit }),
    cap: await send({ attachments: Array(11).fill({}) }),
    save: await send({ attachments: [{ dataBase64: "YQ==" }] }, { channelName: "probe-blocked" }),
    accepted: await send({ text: MARK }),
    rejectedTimeout: await send({ text: MARK }, { channelHandler: async () => { throw new Error("timeout"); } }),
    timeout: await send({ text: MARK }, { channelHandler: () => new Promise(() => {}) }),
    stopped: await send({ text: MARK }, { channelHandler: null }),
  };
  let parserText = "";
  try { JSON.parse("{"); } catch (e) { if (e instanceof Error) parserText = e.message; }
  const expected = {
    malformed: `invalid body: ${parserText}`,
    large: `invalid body: ${translate("srv.body.tooLarge", { mib: Math.floor(BODY_LIMIT_ATTACHMENTS / (1024 * 1024)) })}`,
    empty: translate("srv.auth.pasteEmpty"), cap: translate("srv.attach.tooMany", { n: 10 }),
    save: translate("srv.attach.failed", { msg: "internal error" }) };

  // 깨진 설정 파일 위 쓰기 거부 — 사용자에게 전할 안내로 설계된 문장이 그대로 나가는가.
  writeFileSync(p.settings, "{ broken", "utf8");
  const corrupt = await call(settings.handleSetSuggestion, "/set-suggestion", { enabled: false });

  console.log("__J__" + JSON.stringify({ mark: MARK, profile, moduleName, settingsFile: p.settings, normal, injected, input, corrupt, edge, expected }));
})().catch((e: unknown) => {
  console.error(`probe crashed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exitCode = 1;
});
