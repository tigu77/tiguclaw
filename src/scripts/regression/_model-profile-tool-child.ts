/**
 * `model-profile-tool` 의 자식 — 합성 홈·임시 데몬 cwd·합성 DB 에서 `model_profile` 도구를 실제 서버 핸들러로 부르고, 대시보드 핸들러·라우터·
 * 실제 `route()`(+ Codex 가짜 전송)와 대조한다. 모델 호출·네트워크 0. 설계 `docs/decisions/2026-12-03-model-profile-tool.md` §5.
 * 출력: 마지막 줄 `MODEL_PROFILE_RESULT=<Assertion[] JSON>`.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { assert, fakeNetwork, loadPluginModule, type Assertion } from "./_framework.js";

const out: Assertion[] = [];
const check = (name: string, ok: boolean, detail: unknown = ""): void => { out.push(assert(name, ok, detail)); };
const home = process.env.TIGUCLAW_HOME!;
// 데몬 cwd = 홈과 **다른** 임시 폴더(프로젝트 층 판정 폴더가 홈이 아님을 드러내려고).
const proj = mkdtempSync(path.join(os.tmpdir(), "mp-proj-"));
process.chdir(proj);
const HOME_SETTINGS = path.join(home, "settings.json");
const PROJ_SETTINGS = path.join(proj, ".tiguclaw", "settings.json");

type Rec = Record<string, unknown>;
const BASE: Rec = {
  locale: "ko",
  theme: "dark",
  models: {
    default: "high",
    reasoning: { "codex:gpt-user-only": "low" },
    profiles: {
      high: { description: "무거운 일", color: "#112233", pool: [{ model: "codex:gpt-a", reasoning: "high" }, { model: "anthropic:claude-x", reasoning: "medium", speed: "fast" }], fallback: "mid" },
      mid: { pool: ["codex:gpt-b", "codex:gpt-user-only"] },
      low: { pool: ["codex:gpt-c", "codex:gpt-c-mini"] },
    },
  },
};
const writeHome = (v: unknown): void => writeFileSync(HOME_SETTINGS, JSON.stringify(v, null, 2));
const writeProj = (v: unknown | null): void => {
  if (v === null) { if (existsSync(PROJ_SETTINGS)) writeFileSync(PROJ_SETTINGS, "{}"); return; }
  mkdirSync(path.dirname(PROJ_SETTINGS), { recursive: true });
  writeFileSync(PROJ_SETTINGS, JSON.stringify(v));
};
const homeJson = (): Rec => JSON.parse(readFileSync(HOME_SETTINGS, "utf8")) as Rec;
const sha = (p: string): string => (existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : "absent");

let network = 0;
const bodies: Rec[] = [];
let script: (body: Rec) => unknown[] = () => [];
globalThis.fetch = fakeNetwork((async (_u: unknown, init?: { body?: unknown }) => {
  network += 1;
  const body = JSON.parse(String(init?.body)) as Rec;
  bodies.push(body);
  const evs = [...script(body), { type: "response.completed", response: { id: "r", status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } }];
  // 기존 Codex 검사와 같은 SSE 계약 — 함수 호출은 added(빈 인자) → done.
  const framed = evs.flatMap((e) => {
    const x = e as { type?: string; item?: Rec };
    return x.type === "response.output_item.done" && x.item?.type === "function_call" ? [{ ...x, type: "response.output_item.added", item: { ...x.item, arguments: "" } }, x] : [x];
  });
  return new Response(framed.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
}) as unknown as typeof fetch);

writeHome(BASE);
const { initStore, getDb, getSessionModelOverride, getSessionModelProfile, setSessionModelOverride, setSessionModelProfile, SESSION_STORAGE_CHANNEL: C } = await import("../../store/sessions.js");
initStore();
const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression-fake-token" });
const cat = await import("../../core/llm-runtime/model-catalog.js");
const CATALOG = { fetchedAt: Date.now(), models: { codex: ["gpt-a", "gpt-b", "gpt-c", "gpt-c-mini", "gpt-new", "gpt-new2"], anthropic: ["claude-x", "claude-y"], removed: ["m"], constructor: ["m"] } };
cat.__setCatalogForTest(CATALOG as never);
const mcp = await import("../../core/llm-runtime/capabilities/model-settings-mcp.js");
const settings = await import("../../core/settings.js");
const rt = await import("../../core/llm-runtime/index.js");
const msel = await import("../../core/session-model-selection.js");
const bp = await import("../../core/llm-runtime/builtin-profiles.js");
const pr = await import("../../core/llm-runtime/provider-registry.js");
const routes = await loadPluginModule<{ handleGetModelProfiles: (c: unknown) => Promise<void>; handleSetDefaultProfile: (c: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-settings.ts");
const sessRoutes = await loadPluginModule<{ handleSessions: (c: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-sessions.ts");

// 실제 도구 호출 안의 «계획 뒤 · 쓰기 직전» 에 외부 편집을 끼운다 — 저장 함수(`replaceProfilePoolModel`)가 홈 파일을 다시 읽는 그 순간에만.
const fsMod = (await import("node:fs")).default;
const { syncBuiltinESMExports } = await import("node:module");
const realRead = fsMod.readFileSync;
let injectEdit: ((j: Rec) => void) | null = null;
let injectedBytes: Buffer | null = null;
(fsMod as unknown as { readFileSync: unknown }).readFileSync = function (this: unknown, p: unknown, ...rest: unknown[]) {
  if (injectEdit !== null && String(p) === HOME_SETTINGS && (new Error().stack ?? "").includes("replaceProfilePoolModel")) {
    const edit = injectEdit;
    injectEdit = null;
    const j = JSON.parse(String((realRead as (...a: unknown[]) => unknown).call(fsMod, HOME_SETTINGS, "utf8"))) as Rec;
    edit(j);
    fsMod.writeFileSync(HOME_SETTINGS, JSON.stringify(j, null, 2));
    injectedBytes = Buffer.from(JSON.stringify(j, null, 2));
  }
  return (realRead as (...a: unknown[]) => unknown).apply(fsMod, [p, ...rest]);
};
syncBuiltinESMExports();

/** DB 전체 — 모든 테이블의 모든 행(순서 고정). 조회·거절 전후 비교용. */
const dbDump = (): string => {
  const db = getDb() as unknown as { prepare: (s: string) => { all: () => Rec[] } };
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => String(r.name));
  return createHash("sha256").update(JSON.stringify(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all().map((r) => JSON.stringify(r)).sort()]))).digest("hex");
};
const snap = (): string => JSON.stringify([sha(HOME_SETTINGS), sha(PROJ_SETTINGS), dbDump()]);

type Handler = (a: Rec, x: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
const toolOf = (sel?: { channel: string; sessionId: string }, cwd = home): Handler =>
  (mcp.createModelSettingsMcpServer(cwd, sel) as unknown as { instance: { _registeredTools: Record<string, { handler: Handler }> } }).instance._registeredTools["model_profile"]!.handler;
const call = async (args: Rec, sel?: { channel: string; sessionId: string }, cwd = home): Promise<{ ok: boolean; text: string }> => {
  const r = await toolOf(sel, cwd)(args, {});
  return { ok: r.isError !== true, text: r.content.map((c) => c.text).join("\n") };
};
/** 조회·거절은 홈·프로젝트 설정 파일 바이트와 DB 전체가 그대로여야 한다. */
const noWrite = async (label: string, args: Rec, sel?: { channel: string; sessionId: string }, wantOk = false, cwd = home): Promise<{ ok: boolean; text: string }> => {
  const before = snap();
  const r = await call(args, sel, cwd);
  check(`무변경: ${label}`, r.ok === wantOk && snap() === before, { ok: r.ok, text: r.text.slice(0, 240), changed: snap() !== before });
  return r;
};
let code = 0;
let response: Rec = {};
const ctx = (body: unknown = {}) => ({ req: Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} }), res: { writeHead: (n: number) => { code = n; }, end: (s: string) => { response = JSON.parse(s) as Rec; } }, channelName: "http-bridge", url: new URL("http://x/") });
const dashProfiles = async (): Promise<Array<{ name: string; isDefault: boolean; pool: Array<{ spec: string; reasoning?: string }> }>> => { await routes.handleGetModelProfiles(ctx()); return response.profiles as never; };
const dashSessionProfile = async (id: string): Promise<unknown> => { await sessRoutes.handleSessions(ctx()); return ((response.sessions as Rec[]) ?? []).find((s) => s.threadKey === id)?.modelProfile; };

const A = { channel: C, sessionId: "dashboard:mp-a" };
const B = { channel: C, sessionId: "dashboard:mp-b" };

try {
  // ── 스키마: 대화 좌표는 인자가 아니다 ───────────────────────────────────────────────
  {
    const t = (mcp.createModelSettingsMcpServer(home) as unknown as { instance: { _registeredTools: Record<string, { inputSchema?: { shape?: Rec } }> } }).instance._registeredTools["model_profile"]!;
    const keys = Object.keys((t.inputSchema as { shape?: Rec } | undefined)?.shape ?? (t.inputSchema as Rec | undefined) ?? {}).sort();
    check("★스키마에 세션·스레드 인자가 없다(action·profile·from·to 만)", JSON.stringify(keys) === JSON.stringify(["action", "from", "profile", "to"]), keys);
  }

  // ── 조회(무변경) ───────────────────────────────────────────────────────────────
  setSessionModelProfile(C, "dashboard:mp-touch", "mid", "command"); // DB 에 행이 있는 상태에서 덤프 비교가 의미를 갖게
  const st = await noWrite("status(상속)", {}, A, true);
  check("★status: «설정 기준» 머리 · 상속 · 기본 프로필 high · 후보 = high 풀(강도 표식)", st.text.includes("설정 기준") && st.text.includes("실제로 응답한 모델이 아닙니다") && st.text.includes("상속") && st.text.includes("기본 프로필 high") && st.text.includes("codex:gpt-a [high] → anthropic:claude-x [medium] [fast]"), st.text);
  const stModel = msel.sessionModelState(A.channel, A.sessionId);
  check("status 와 `/model` 이 같은 함수의 같은 값(출처·후보)", stModel.source === "default" && stModel.base.profile === "high" && stModel.candidates.map((s) => rt.specLabel(s)).join(",") === "codex:gpt-a,anthropic:claude-x", stModel);
  const ls = await noWrite("list", { action: "list" }, A, true);
  check("list: 세 프로필·기본 표식", ls.text.includes("high (기본)") && ls.text.includes("- mid:") && ls.text.includes("- low:"), ls.text);
  const sh = await noWrite("show high", { action: "show", profile: "high" }, A, true);
  check("show: 출처 홈 · 강도 · fallback · 설명", sh.text.includes("홈 설정") && sh.text.includes("reasoning=high") && sh.text.includes("fallback): mid") && sh.text.includes("무거운 일"), sh.text);
  await noWrite("show 없는 프로필", { action: "show", profile: "ghost" }, A);
  await noWrite("status 좌표 없음", {}, undefined);
  await noWrite("select 좌표 없음", { action: "select", profile: "mid" }, undefined);
  await noWrite("action 없이 profile 만", { profile: "mid" }, A);
  await noWrite("select 대상 누락", { action: "select" }, A);
  await noWrite("select 없는 프로필", { action: "select", profile: "ghost" }, A);

  // ── select ───────────────────────────────────────────────────────────────────
  {
    const r = await call({ action: "select", profile: "mid" }, A);
    const sel = msel.resolveSessionModelSelection(A.channel, A.sessionId);
    check("★select: 대화 프로필 저장 → 라우터 해석 함수가 mid 풀(대시보드 목록 대조는 아래 route 구간 — 목록은 대화 기록이 있는 세션만 보인다)", r.ok && getSessionModelProfile(C, A.sessionId) === "mid" && sel.appliedProfile === "mid" && rt.specLabel(sel.pool[0]!) === "codex:gpt-b", { r: r.text.slice(0, 200), sel: sel.appliedProfile });
    check("다른 대화 좌표는 영향 없음", getSessionModelProfile(C, B.sessionId) === null);
    await call({ action: "select", profile: "low" }, B);
    check("두 좌표 서버가 각자 자기 대화만", getSessionModelProfile(C, A.sessionId) === "mid" && getSessionModelProfile(C, B.sessionId) === "low");
    // 상속 별칭·raw 해제 — 대시보드와 같은 결과.
    for (const alias of ["", "default", "high"]) {
      setSessionModelProfile(C, A.sessionId, "mid", "command");
      setSessionModelOverride(C, A.sessionId, "codex:gpt-b", "command");
      const a = await call({ action: "select", profile: alias }, A);
      check(`select 별칭 ${alias === "" ? '""' : alias} → 상속 · raw 해제`, a.ok && getSessionModelProfile(C, A.sessionId) === null && getSessionModelOverride(C, A.sessionId) === null, a.text.slice(0, 160));
    }
    setSessionModelOverride(C, A.sessionId, "codex:gpt-b", "command");
    await noWrite("select 없는 프로필(raw 보존)", { action: "select", profile: "nope" }, A);
    check("거절된 select 는 raw 를 남긴다", getSessionModelOverride(C, A.sessionId) === "codex:gpt-b");
  }

  // ── status 매트릭스 — 적용 출처 줄·순서 있는 후보 줄을 정확히(구현 R1-6) ─────────────────────────
  {
    const lineOf = (text: string, head: string): string | undefined => text.split("\n").find((l) => l.startsWith(head));
    const expect = async (label: string, sel: { channel: string; sessionId: string }, from: string, cands: string): Promise<void> => {
      const r = await call({}, sel);
      check(`★status ${label}: 적용 출처·후보 줄`, r.ok && lineOf(r.text, "- 적용 출처:") === `- 적용 출처: ${from}` && lineOf(r.text, "- 설정 후보") === `- 설정 후보(앞에서부터 시도): ${cands}`, r.text);
    };
    const S = { channel: C, sessionId: "dashboard:mp-st" };
    await call({ action: "select", profile: "mid" }, S);
    await expect("대화 프로필", S, "대화 프로필 mid", "codex:gpt-b → codex:gpt-user-only");
    setSessionModelOverride(C, S.sessionId, "codex:gpt-c", "command");
    await expect("직접 지정(raw)", S, "직접 지정(raw)", "codex:gpt-c");
    const keep = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-regression-not-a-key"; // 빌트인 풀이 비지 않게(openai 인증만 있는 것으로)
    const builtin = bp.builtinPool().join(" → ");
    writeHome({ models: { default: "high", profiles: { high: { pool: ["nope:x"] }, mid: { pool: ["codex:gpt-b"] } } } });
    await expect("상속 — 기본 프로필이 안 풀려 빌트인", { channel: C, sessionId: "dashboard:mp-st2" }, "빌트인 자동 조립(기본 프로필 'high' 이 풀리지 않음)", builtin);
    writeHome({ models: {} });
    await expect("상속 — 순수 빌트인", { channel: C, sessionId: "dashboard:mp-st3" }, "빌트인 자동 조립", builtin);
    if (keep === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = keep;
    check("빌트인 후보가 실제로 있었다(빈 비교 아님)", builtin !== "", builtin);
    writeHome(BASE);
  }

  // ── 대시보드 쓰기 핸들러와 같은 입력 → 같은 저장 결과(구현 R1-4·R1-9) ─────────────────────────────
  {
    const sessRoute = await loadPluginModule<{ handleSetSessionProfile: (c: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-settings.ts");
    for (const input of ["", "default", "high", " mid ", "nope"]) {
      const X = "dashboard:mp-dx"; const Y = { channel: C, sessionId: "dashboard:mp-dy" };
      for (const id of [X, Y.sessionId]) { setSessionModelProfile(C, id, "low", "command"); setSessionModelOverride(C, id, "codex:gpt-c", "command"); }
      await sessRoute.handleSetSessionProfile(ctx({ threadKey: X, profile: input }));
      const dashCode = code;
      const tr = await call({ action: "select", profile: input }, Y);
      const dash = [getSessionModelProfile(C, X), getSessionModelOverride(C, X)];
      const tool = [getSessionModelProfile(C, Y.sessionId), getSessionModelOverride(C, Y.sessionId)];
      check(`select ${JSON.stringify(input)}: 대시보드 쓰기 핸들러와 같은 저장 결과(성공·거절도 같음)`, JSON.stringify(dash) === JSON.stringify(tool) && (dashCode === 200) === tr.ok, { dash, tool, dashCode, tool_ok: tr.ok });
    }
    for (const input of [" low ", "mid", "constructor"]) {
      writeHome(BASE);
      await routes.handleSetDefaultProfile(ctx({ name: input }));
      const dashCode = code;
      const dashDefault = (homeJson().models as Rec).default;
      writeHome(BASE);
      const tr = await call({ action: "set_default", profile: input });
      const toolDefault = (homeJson().models as Rec).default;
      check(`set_default ${JSON.stringify(input)}: 대시보드 쓰기 핸들러와 같은 결과`, dashDefault === toolDefault && (dashCode === 200) === tr.ok, { dashDefault, toolDefault, dashCode, ok: tr.ok });
    }
    writeHome(BASE);
  }

  // ── set_default — 대시보드와 같은 한 함수 ──────────────────────────────────────
  {
    const r = await call({ action: "set_default", profile: "low" });
    const dp = await dashProfiles();
    check("★set_default(좌표 없이도): 홈 models.default=low · 대시보드 isDefault · describeBasePool", r.ok && (homeJson().models as Rec).default === "low" && dp.find((p) => p.isDefault)?.name === "low" && rt.describeBasePool().profile === "low", { text: r.text.slice(0, 200) });
    await noWrite("set_default 없는 프로필", { action: "set_default", profile: "ghost" });
    await noWrite("set_default 상속 속성 이름(constructor)", { action: "set_default", profile: "constructor" });
    const before = snap();
    await routes.handleSetDefaultProfile(ctx({ name: "constructor" }));
    check("대시보드도 constructor 를 400·무변경(같은 판정)", code === 400 && snap() === before, { code, response });
    writeProj({ models: { default: "mid" } });
    await noWrite("set_default — 프로젝트 층 models.default 가 덮음", { action: "set_default", profile: "high" });
    const b2 = snap();
    await routes.handleSetDefaultProfile(ctx({ name: "high" }));
    check("대시보드도 프로젝트 층이 덮으면 400·무변경", code === 400 && snap() === b2, { code, response });
    writeProj(null);
    await call({ action: "set_default", profile: "high" });
  }

  // ── replace_model ────────────────────────────────────────────────────────────
  {
    const before = homeJson();
    const r = await call({ action: "replace_model", profile: "high", from: "gpt-a", to: "gpt-new" });
    const after = homeJson();
    const bm = before.models as Rec; const am = after.models as Rec;
    const bh = (bm.profiles as Rec).high as Rec; const ah = (am.profiles as Rec).high as Rec;
    check("★replace_model: 그 자리만 to 문자열 · 옛 부속 설정은 옮기지 않고 알림 · 이웃 원소의 부속 설정(reasoning·speed)은 그대로", r.ok && JSON.stringify(ah.pool) === JSON.stringify(["codex:gpt-new", { model: "anthropic:claude-x", reasoning: "medium", speed: "fast" }]) && r.text.includes('reasoning="high"'), { text: r.text, pool: ah.pool });
    check("★보존: 같은 프로필의 다른 키·다른 프로필·다른 최상위 키(JSON 값)", JSON.stringify({ ...bh, pool: null }) === JSON.stringify({ ...ah, pool: null }) && JSON.stringify((bm.profiles as Rec).mid) === JSON.stringify((am.profiles as Rec).mid) && JSON.stringify((bm.profiles as Rec).low) === JSON.stringify((am.profiles as Rec).low) && JSON.stringify(bm.reasoning) === JSON.stringify(am.reasoning) && bm.default === am.default && before.theme === after.theme && before.locale === after.locale, { ah });
    const dp = await dashProfiles();
    check("대시보드 /model-profiles 풀도 바뀐 값", dp.find((p) => p.name === "high")?.pool.map((e) => e.spec).join(",") === "codex:gpt-new,anthropic:claude-x");
    // 거절 매트릭스 — 전부 무변경.
    await noWrite("replace from 모호(gpt → gpt-c·gpt-c-mini)", { action: "replace_model", profile: "low", from: "gpt", to: "gpt-new" });
    await noWrite("replace to 짧은 이름 모호(new → gpt-new·gpt-new2)", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "new" });
    await noWrite("replace 없는 프로필", { action: "replace_model", profile: "ghost", from: "a", to: "gpt-new" });
    await noWrite("replace from 없음", { action: "replace_model", profile: "low", from: "claude", to: "gpt-new" });
    await noWrite("replace to 카탈로그 밖", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "codex:gpt-zzz" });
    await noWrite("replace to 다른 프로필·models.reasoning 에만 적힌 이름", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "codex:gpt-user-only" });
    await noWrite("replace to 중복(이미 그 풀에)", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "codex:gpt-c" });
    await noWrite("replace 같은 값(바꿀 것 없음 — 성공)", { action: "replace_model", profile: "low", from: "gpt-c", to: "codex:gpt-c" }, undefined, true);
    await noWrite("replace 인자 누락", { action: "replace_model", profile: "low", from: "gpt-c" });
    await noWrite("replace to 설정에서 빠진 provider(카탈로그 캐시엔 있음)", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "removed:m" });
    await noWrite("replace to 상속 이름 provider(미등록 constructor:m)", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "constructor:m" });
    // 프로젝트 층 같은 이름 — 서버 생성 cwd 가 홈이든 데몬 cwd 든 같은 결과(설정 기준 폴더 = 데몬 cwd).
    writeProj({ models: { profiles: { low: { pool: ["codex:gpt-b"] } } } });
    await noWrite("replace — 프로젝트 층 같은 이름(서버 cwd=홈)", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "gpt-new" }, undefined, false, home);
    await noWrite("replace — 프로젝트 층 같은 이름(서버 cwd=데몬 cwd)", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "gpt-new" }, undefined, false, proj);
    writeProj(null);
    cat.__setCatalogForTest({ fetchedAt: Date.now(), models: {} } as never);
    await noWrite("replace 빈 카탈로그", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "codex:gpt-new" });
    cat.__setCatalogForTest(CATALOG as never);
    const good = readFileSync(HOME_SETTINGS);
    writeFileSync(HOME_SETTINGS, "{ \"models\": ");
    const corrupt = readFileSync(HOME_SETTINGS);
    const cr = await call({ action: "replace_model", profile: "low", from: "gpt-c-mini", to: "gpt-new" });
    check("깨진 홈 settings.json 위엔 쓰지 않는다", !cr.ok && readFileSync(HOME_SETTINGS).equals(corrupt), cr.text.slice(0, 200));
    writeFileSync(HOME_SETTINGS, good);
  }

  // ── 쓰기 직전 재판정(제품 판정 `samePlanPick` + 실제 저장 함수) — 계획과 쓰기 사이 외부 편집 주입 ──────────────
  {
    const plan0 = (from: string, to: string): Rec => mcp.planPoolReplace(((homeJson().models as Rec).profiles as Rec as Record<string, { pool: unknown[] }>).low!.pool, from, to) as Rec;
    const inject = (label: string, from: string, to: string, edit: (pool: unknown[]) => void, want: string): void => {
      writeHome({ ...BASE });
      const plan = plan0(from, to);
      const j = homeJson();
      edit((((j.models as Rec).profiles as Rec).low as { pool: unknown[] }).pool);
      writeHome(j);
      const edited = readFileSync(HOME_SETTINGS);
      const w = settings.replaceProfilePoolModel("low", mcp.samePlanPick(plan as never, from, to), to);
      check(`★쓰기 직전 재판정: ${label} → 거절(${want}) · 외부 편집본 위에 아무것도 더 쓰지 않음`, !w.ok && (w as { reason: string }).reason === want && readFileSync(HOME_SETTINGS).equals(edited), { w });
    };
    inject("짧은 from 이 새로 모호(다른 provider 의 같은 이름 추가)", "gpt-c-mini", "codex:gpt-new", (p) => p.push("openai:gpt-c-mini"), "ambiguous");
    inject("같은 원소의 speed 만 변경", "gpt-c-mini", "codex:gpt-new", (p) => { p[1] = { model: "codex:gpt-c-mini", speed: "fast" }; }, "conflict");
    inject("다른 자리에 to 추가", "gpt-c-mini", "codex:gpt-new", (p) => p.push("codex:gpt-new"), "duplicate");
    inject("대상 앞에 무시되는 원소 삽입", "gpt-c-mini", "codex:gpt-new", (p) => p.unshift(""), "conflict");
    writeHome(BASE);
  }

  // ── 실제 도구 호출 안에서 «계획 뒤 · 쓰기 직전» 외부 편집(구현 R1-8) — 도구가 거절하고 편집본에 아무것도 더 쓰지 않는다 ────────
  {
    const viaTool = async (label: string, edit: (pool: unknown[]) => void): Promise<void> => {
      writeHome(BASE);
      injectedBytes = null;
      injectEdit = (j) => edit((((j.models as Rec).profiles as Rec).low as { pool: unknown[] }).pool);
      const r = await call({ action: "replace_model", profile: "low", from: "gpt-c-mini", to: "gpt-new" });
      const injected = injectedBytes as Buffer | null;
      check(`★도구 호출 중 주입: ${label} → 거절 · 외부 편집본 그대로`, injected !== null && !r.ok && readFileSync(HOME_SETTINGS).equals(injected), { text: r.text.slice(0, 160), injected: injected !== null });
      injectEdit = null;
    };
    await viaTool("같은 원소의 speed 만 변경", (p) => { p[1] = { model: "codex:gpt-c-mini", speed: "fast" }; });
    await viaTool("짧은 from 이 새로 모호", (p) => { p.push("openai:gpt-c-mini"); });
    writeHome(BASE);
  }

  // ── 런타임과 같은 원소 규칙(구현 R1-2) · 홈=데몬 cwd(R1-1) · 무효 프로젝트 항목(R1-3) · 깨진 홈의 select(R1-5) ──────────
  {
    writeHome({ models: { default: "low", profiles: { low: { pool: [{ model: ["codex:gpt-arr"] }, "codex:gpt-c"] } } } });
    await noWrite("런타임이 무시하는 원소(배열 model)는 교체 대상이 아니다", { action: "replace_model", profile: "low", from: "codex:gpt-arr", to: "gpt-new" });
    writeHome({ models: { default: "low", profiles: { low: { pool: ["codex: gpt-c", "codex:gpt-c-mini"] } } } });
    await noWrite("공백 낀 같은 모델(codex: gpt-c)은 중복으로 본다", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "codex:gpt-c" });
    writeHome(BASE);
    process.chdir(home);
    const sd = await call({ action: "set_default", profile: "low" });
    const shh = await call({ action: "show", profile: "high" });
    const rpl = await call({ action: "replace_model", profile: "mid", from: "gpt-b", to: "gpt-new" });
    let dashOk = false;
    writeHome(BASE);
    await routes.handleSetDefaultProfile(ctx({ name: "low" }));
    dashOk = code === 200 && (homeJson().models as Rec).default === "low";
    // 같은 cwd=홈에서 `.tiguclaw/settings.json`(홈 폴더 안)에도 기본값이 있으면 — 로더 순서상 마지막이 다시 홈 파일이라 홈 쓰기가 이긴다(구현 R2-1).
    const homeDot = path.join(home, ".tiguclaw", "settings.json");
    mkdirSync(path.dirname(homeDot), { recursive: true });
    writeFileSync(homeDot, JSON.stringify({ models: { default: "mid" } }));
    writeHome(BASE);
    const sd2 = await call({ action: "set_default", profile: "low" });
    const eff2 = settings.getDefaultProfileName();
    writeHome(BASE);
    await routes.handleSetDefaultProfile(ctx({ name: "low" }));
    const dash2 = code === 200 && settings.getDefaultProfileName() === "low";
    // 홈 settings.json 이 **아직 없는** 첫 지정(구현 R3-1) — 쓰고 나면 레거시 경로로 맨 뒤에 읽혀 이긴다.
    writeFileSync(homeDot, JSON.stringify({ models: { default: "mid", profiles: { low: { pool: ["codex:gpt-c"] }, mid: { pool: ["codex:gpt-b"] } } } }));
    rmSync(HOME_SETTINGS, { force: true });
    const sd3 = await call({ action: "set_default", profile: "low" });
    const eff3 = settings.getDefaultProfileName();
    rmSync(HOME_SETTINGS, { force: true });
    await routes.handleSetDefaultProfile(ctx({ name: "low" }));
    const dash3 = code === 200 && settings.getDefaultProfileName() === "low";
    check("★cwd=홈 · 홈 파일 없음 · 홈 안 .tiguclaw 에 기본 mid: 첫 기본 지정(도구·대시보드) 성공 · 유효 기본 = low", sd3.ok && eff3 === "low" && dash3, { sd3: sd3.text.slice(0, 120), eff3, dash3 });
    writeFileSync(homeDot, "{}");
    check("★cwd=홈 + 중간 .tiguclaw 기본값: 홈이 마지막에 다시 읽혀 이기므로 도구·대시보드 기본 지정 성공 · 유효 기본 = low", sd2.ok && eff2 === "low" && dash2, { sd2: sd2.text.slice(0, 120), eff2, dash2 });
    process.chdir(proj);
    check("★데몬 cwd = 홈(같은 파일이 두 층으로 읽힘): set_default·show 출처 홈·replace 모두 정상 · 대시보드 기본 지정도 200", sd.ok && shh.ok && shh.text.includes("홈 설정") && rpl.ok && dashOk, { sd: sd.text.slice(0, 100), shh: shh.text.slice(0, 80), rpl: rpl.text.slice(0, 100), dashOk });
    writeHome(BASE);
    // 홈 settings.json 이 프로젝트 파일을 가리키는 **심볼릭 링크**면 — 원자 저장이 링크를 일반 파일로 바꿔 프로젝트 파일은 그대로다(구현 R4).
    //  그러니 «효과 없음» 으로 거절하고 링크·대상·유효 기본이 모두 그대로여야 한다(도구·대시보드).
    writeProj({ models: { default: "mid", profiles: { low: { pool: ["codex:gpt-c"] }, mid: { pool: ["codex:gpt-b"] } } } });
    rmSync(HOME_SETTINGS, { force: true });
    symlinkSync(PROJ_SETTINGS, HOME_SETTINGS);
    const projBytes = readFileSync(PROJ_SETTINGS);
    const sl = await call({ action: "set_default", profile: "low" });
    await routes.handleSetDefaultProfile(ctx({ name: "low" }));
    const slDash = code;
    check("★홈 settings.json 이 프로젝트 파일 링크: 기본 지정 거절(도구·대시보드) · 링크·대상·유효 기본(mid) 그대로", !sl.ok && slDash === 400 && lstatSync(HOME_SETTINGS).isSymbolicLink() && readFileSync(PROJ_SETTINGS).equals(projBytes) && settings.getDefaultProfileName() === "mid", { sl: sl.text.slice(0, 120), slDash });
    rmSync(HOME_SETTINGS, { force: true });
    writeHome(BASE);
    writeProj(null);
    // 반대 방향 — 프로젝트 `.tiguclaw/settings.json` 이 홈 파일을 가리키는 링크면 홈을 바꾸면 그 링크도 새 홈을 읽는다: 쓰기 정상(구현 R5).
    writeHome(BASE);
    rmSync(PROJ_SETTINGS, { force: true });
    mkdirSync(path.dirname(PROJ_SETTINGS), { recursive: true });
    symlinkSync(HOME_SETTINGS, PROJ_SETTINGS);
    const rl1 = await call({ action: "set_default", profile: "low" });
    const eff = settings.getDefaultProfileName();
    const shr = await call({ action: "show", profile: "high" });
    const rpr = await call({ action: "replace_model", profile: "mid", from: "gpt-b", to: "gpt-new" });
    writeHome(BASE);
    await routes.handleSetDefaultProfile(ctx({ name: "low" }));
    const rlDash = code;
    check("★프로젝트 파일이 홈 링크: 기본 지정(도구·대시보드)·교체 성공 · show 출처 홈 · 링크 보존 · 유효 기본 low", rl1.ok && eff === "low" && shr.ok && shr.text.includes("홈 설정") && rpr.ok && rlDash === 200 && lstatSync(PROJ_SETTINGS).isSymbolicLink() && settings.getDefaultProfileName() === "low", { rl1: rl1.text.slice(0, 100), eff, shr: shr.text.slice(0, 60), rpr: rpr.text.slice(0, 80), rlDash });
    rmSync(PROJ_SETTINGS, { force: true });
    writeHome(BASE);
    // 링크 여러 단계 — 프로젝트 → 홈 → 다른 파일(기본 mid). 원자 저장은 홈 링크를 교체하므로 프로젝트는 새 홈을 읽는다(구현 R6).
    const other = path.join(proj, "elsewhere.json");
    writeFileSync(other, JSON.stringify({ models: { default: "mid", profiles: { low: { pool: ["codex:gpt-c"] }, mid: { pool: ["codex:gpt-b"] } } } }));
    rmSync(HOME_SETTINGS, { force: true });
    symlinkSync(other, HOME_SETTINGS);
    rmSync(PROJ_SETTINGS, { force: true });
    symlinkSync(HOME_SETTINGS, PROJ_SETTINGS);
    const shc2 = await call({ action: "show", profile: "low" });
    const ch = await call({ action: "set_default", profile: "low" });
    check("★링크 사슬 프로젝트→홈→다른 파일: show 출처 홈 · 기본 지정 성공 · 유효 기본 low", shc2.ok && shc2.text.includes("홈 설정") && ch.ok && settings.getDefaultProfileName() === "low", { shc2: shc2.text.slice(0, 80), ch: ch.text.slice(0, 120) });
    rmSync(PROJ_SETTINGS, { force: true });
    rmSync(HOME_SETTINGS, { force: true });
    rmSync(other, { force: true });
    // 홈 파일 없음 + 중간 `.tiguclaw` 기본 mid + 마지막 레거시 경로(`<cwd>/settings.json`)가 아직 없는 홈 파일을 가리키는 링크 — 첫 저장 뒤 마지막 층이 새 홈을 읽는다.
    writeProj({ models: { default: "mid", profiles: { low: { pool: ["codex:gpt-c"] }, mid: { pool: ["codex:gpt-b"] } } } });
    const legacy = path.join(proj, "settings.json");
    symlinkSync(HOME_SETTINGS, legacy);
    const dl = await call({ action: "set_default", profile: "low" });
    check("★홈 없음 + 레거시 경로가 아직 없는 홈을 가리키는 링크: 첫 기본 지정 성공 · 유효 기본 low", dl.ok && settings.getDefaultProfileName() === "low", dl.text.slice(0, 120));
    rmSync(legacy, { force: true });
    writeProj(null);
    writeHome(BASE);
    // 링크 대상의 `..` — 글자 정규화가 아니라 파일시스템 순서(R7-1): 프로젝트 → `<home>/jump/../settings.json`, `jump` → 다른 폴더/sub.
    //  실제로는 `다른 폴더/settings.json`(기본 mid)을 읽는다 — 홈이 아니다: show 출처 프로젝트 · 기본 지정 무변경 거절.
    const otherDir = mkdtempSync(path.join(os.tmpdir(), "mp-other-"));
    mkdirSync(path.join(otherDir, "sub"));
    writeFileSync(path.join(otherDir, "settings.json"), JSON.stringify({ models: { default: "mid", profiles: { low: { pool: ["codex:gpt-c"] }, mid: { pool: ["codex:gpt-b"] } } } }));
    const jump = path.join(home, "jump");
    symlinkSync(path.join(otherDir, "sub"), jump);
    rmSync(PROJ_SETTINGS, { force: true });
    mkdirSync(path.dirname(PROJ_SETTINGS), { recursive: true });
    /**
     * 링크 대상 글자를 **그대로** 저장한다 — `anchor`(이미 있는 절대경로) 뒤에 `tail`(`..`·끝 구분자가 든 글자)을 붙인 대상. 반환 = 저장을 요청한 글자.
     * POSIX 는 종전대로 절대 대상. Windows 의 Node 는 **절대** 대상을 저장 전에 글자로 정규화한다(`..`·끝 구분자가 사라져 아래 네 링크가 모두
     * `홈/settings.json` 으로 저장됐다 — 2026-12-17 Windows Sandbox 실측) → 픽스처가 성립하지 않으므로 **상대** 대상으로 만든다(상대 대상은 글자를 지우지 않는다).
     */
    const linkRaw = (anchor: string, tail: string, at: string): string => {
      const target = `${process.platform === "win32" ? path.relative(realpathSync(path.dirname(at)), path.join(realpathSync(path.dirname(anchor)), path.basename(anchor))) : anchor}${tail}`;
      symlinkSync(target, at);
      return target;
    };
    /** 그 링크로 **운영체제가 실제로 읽어 주는 것** — 픽스처 성립과 기대 판정의 기준은 제품 함수가 아니라 이 관측이다. */
    const readsThrough = (link: string, otherFile?: string): "home" | "other" | "unreadable" | "unknown" => {
      let raw: Buffer;
      try { raw = readFileSync(link); } catch { return "unreadable"; }
      if (raw.equals(readFileSync(HOME_SETTINGS))) return "home";
      return otherFile !== undefined && raw.equals(readFileSync(otherFile)) ? "other" : "unknown";
    };
    const dotdotTarget = linkRaw(jump, `${path.sep}..${path.sep}settings.json`, PROJ_SETTINGS);
    const dotdotReads = readsThrough(PROJ_SETTINGS, path.join(otherDir, "settings.json"));
    // 픽스처 성립 — 저장된 대상 글자에 `..` 가 그대로 있고, 그 링크로 읽히는 파일이 확정된다. POSIX 는 **다른 폴더 파일**이어야 한다(파일시스템 순서).
    //  Windows 는 운영체제가 읽어 주는 쪽을 미리 가정하지 않고 관측해, 아래에서 그 관측에 맞는 판정을 요구한다.
    check("픽스처 성립: 링크 대상의 `..` — 저장된 대상 글자 그대로 · 그 링크로 실제 읽히는 파일 확정(POSIX = 다른 폴더 파일)",
      readlinkSync(PROJ_SETTINGS) === dotdotTarget && (process.platform === "win32" ? dotdotReads === "home" || dotdotReads === "other" : dotdotReads === "other"), { stored: readlinkSync(PROJ_SETTINGS), dotdotTarget, dotdotReads });
    const shd = await call({ action: "show", profile: "mid" });
    if (dotdotReads === "home") {
      // 운영체제가 대상의 `..` 를 글자로 접어 **홈 파일**을 읽어 주는 호스트 — 프로젝트 층이 홈을 다시 읽으므로 기본 지정이 실제로 유효하다.
      const acc = await call({ action: "set_default", profile: "low" });
      check("★링크 대상의 `..` 가 이 호스트에서 홈 파일을 읽는다: 기본 지정 성공 · 유효 기본 low · 링크 보존", acc.ok && settings.getDefaultProfileName() === "low" && lstatSync(PROJ_SETTINGS).isSymbolicLink(), { acc: acc.text.slice(0, 120), eff: settings.getDefaultProfileName() });
      check("★링크 대상의 `..`: show 출처 홈(운영체제가 실제로 읽는 쪽으로 해석)", shd.ok && shd.text.includes("홈 설정") && settings.readsHomeFile(PROJ_SETTINGS, HOME_SETTINGS) === true, shd.text.slice(0, 80));
      writeHome(BASE);
    } else {
      await noWrite("링크 대상의 `..` 가 다른 폴더로 — 프로젝트가 덮으므로 기본 지정 거절", { action: "set_default", profile: "low" });
      check("★링크 대상의 `..`: show 출처 프로젝트(파일시스템 순서로 해석)", shd.ok && shd.text.includes("프로젝트") && settings.readsHomeFile(PROJ_SETTINGS, HOME_SETTINGS) === false, shd.text.slice(0, 80));
    }
    rmSync(PROJ_SETTINGS, { force: true });
    rmSync(jump, { force: true });
    // 링크 부모와 cwd가 다른 상대 대상도 그 부모 기준으로 읽는다.
    symlinkSync(path.relative(realpathSync(path.dirname(PROJ_SETTINGS)), path.join(realpathSync(home), "settings.json")), PROJ_SETTINGS);
    check("상대 링크: cwd가 아니라 링크 부모 기준으로 홈을 읽는다", readsThrough(PROJ_SETTINGS) === "home" && settings.readsHomeFile(PROJ_SETTINGS, HOME_SETTINGS));
    rmSync(PROJ_SETTINGS);
    // 읽을 수 없는 레거시 링크(R8) — `홈/없는폴더/../settings.json` · `홈/settings.json/`: 로더는 그 층을 건너뛰므로 앞의 `.tiguclaw` 기본(mid)이 이긴다
    //  → «홈을 다시 읽는 층» 으로 세지 않고 기본 지정을 무변경 거절.
    writeProj({ models: { default: "mid", profiles: { low: { pool: ["codex:gpt-c"] }, mid: { pool: ["codex:gpt-b"] } } } });
    const legacy2 = path.join(proj, "settings.json");
    // ★홈의 **실경로**로 대상을 만든다 — `/var` 그대로면 글자 정규화 결과(`/var/…`)가 홈의 자리(`/private/var/…`)와 우연히 달라 판별력이 없다.
    const homeReal = realpathSync(home);
    //  마지막 대상(`홈/nodir/settings.json` — 없는 폴더, `..` 없음)은 어느 운영체제에서도 읽을 수 없다: 앞 셋의 글자를 운영체제가 접어 홈으로 읽어 주는
    //  호스트에서도 «실제로 읽을 수 없는 링크 → 무변경 거절» 갈래가 반드시 한 번은 실측되게 한다.
    let unreadableSeen = 0;
    for (const tail of [`${path.sep}nodir${path.sep}..${path.sep}settings.json`, `${path.sep}settings.json${path.sep}`, `${path.sep}settings.json${path.sep}.`, `${path.sep}nodir${path.sep}settings.json`]) {
      const label = path.basename(path.dirname(`${homeReal}${tail}`)) || "끝 구분자";
      const stored = linkRaw(homeReal, tail, legacy2);
      const reads = readsThrough(legacy2);
      check(`레거시 링크(${tail}): 실제 읽기와 홈 판정 일치`, settings.readsHomeFile(legacy2, HOME_SETTINGS) === (reads === "home"));
      // 픽스처 성립 — 저장된 대상 글자 그대로 · POSIX 는 그 링크를 **실제로 읽을 수 없어야** 한다. Windows 는 읽을 수 없음/홈 중 관측된 쪽에 맞는 판정을 요구한다.
      check(`픽스처 성립: 레거시 링크(${label}) — 저장된 대상 글자 그대로 · 실제 읽기 결과 확정(POSIX = 읽을 수 없음)`,
        readlinkSync(legacy2) === stored && (process.platform === "win32" ? reads === "unreadable" || reads === "home" : reads === "unreadable"), { stored: readlinkSync(legacy2), want: stored, reads });
      if (reads === "home") {
        // 운영체제가 그 글자를 접어 **홈 파일**을 읽어 주는 호스트 — 마지막 층이 홈을 다시 읽으므로 기본 지정이 실제로 유효하다.
        const acc = await call({ action: "set_default", profile: "low" });
        check(`★레거시 링크(${label})가 이 호스트에서 홈 파일을 읽는다: 기본 지정 성공 · 유효 기본 low`, acc.ok && settings.getDefaultProfileName() === "low" && readlinkSync(legacy2) === stored && readsThrough(legacy2) === "home", { acc: acc.text.slice(0, 120), eff: settings.getDefaultProfileName() });
        writeHome(BASE);
      } else {
        if (reads === "unreadable") unreadableSeen += 1;
        await noWrite(`읽을 수 없는 레거시 링크(${label}) — 앞의 프로젝트 기본이 이기므로 거절`, { action: "set_default", profile: "low" });
      }
      rmSync(legacy2, { force: true });
    }
    check("★읽을 수 없는 레거시 링크의 거절 갈래가 이 호스트에서 실제로 닿았다(실제 읽기 실패 1개 이상)", unreadableSeen >= 1, { unreadableSeen });
    writeProj(null);
    // 상한 경계(R7-2) — 정확히 40번 따라가 홈에 닿으면 «홈을 읽는다», 41번이면 상한에서 멈춘다(판정 함수 직접).
    const chainDir = mkdtempSync(path.join(os.tmpdir(), "mp-chain-"));
    const chain = (n: number): string => {
      let target = HOME_SETTINGS;
      for (let i = n; i >= 1; i -= 1) { const l = path.join(chainDir, `n${String(n)}-${String(i)}`); symlinkSync(target, l); target = l; }
      return target;
    };
    check("★링크 상한 경계: 40번째 링크로 홈 도착 = 홈 · 41번 = 상한에서 멈춤", settings.readsHomeFile(chain(40), HOME_SETTINGS) === true && settings.readsHomeFile(chain(41), HOME_SETTINGS) === false);
    writeHome(BASE);
    // 프로젝트 `profiles` 가 배열이면 병합기는 "0" 항목을 채택한다 — 출처·쓰기 가드도 같은 규칙(구현 R2-2).
    writeHome({ models: { default: "0", profiles: { "0": { pool: ["codex:gpt-a", "codex:gpt-b"] } } } });
    writeProj({ models: { profiles: [{ pool: ["codex:gpt-c"] }] } });
    const sh0 = await call({ action: "show", profile: "0" });
    check("★프로젝트 배열 profiles 의 \"0\" 채택 — show 출처 프로젝트 · 풀도 프로젝트 것", sh0.ok && sh0.text.includes("프로젝트") && sh0.text.includes("codex:gpt-c"), sh0.text.slice(0, 160));
    await noWrite("프로젝트 배열 profiles 의 \"0\" 이 이기는 프로필 → replace 거절(홈 무변경)", { action: "replace_model", profile: "0", from: "gpt-b", to: "gpt-new" });
    // 프로젝트의 빈 배열 profiles — 병합기 순회엔 항목이 없다(비열거 `length` 를 프로필로 세지 않는다, 구현 R3-2).
    writeHome({ models: { default: "length", profiles: { length: { pool: ["codex:gpt-a", "codex:gpt-b"] } } } });
    writeProj({ models: { profiles: [] } });
    const rl = await call({ action: "replace_model", profile: "length", from: "gpt-b", to: "gpt-new" });
    check("★프로젝트 profiles=[] 아래 홈 `length` 프로필 교체 성공", rl.ok && JSON.stringify((((homeJson().models as Rec).profiles as Rec)["length"] as unknown as Rec).pool) === JSON.stringify(["codex:gpt-a", "codex:gpt-new"]), rl.text.slice(0, 160));
    writeProj(null);
    // 홈의 배열 profiles — 조회·계획과 같은 규칙으로 저장도 그 자리에서(구현 R3-3). 배열 구조와 다른 원소 보존.
    writeHome({ models: { default: "0", profiles: [{ pool: ["codex:gpt-b", "codex:gpt-c"] }, { pool: ["codex:gpt-a"] }] } });
    const ra = await call({ action: "replace_model", profile: "0", from: "gpt-b", to: "gpt-new" });
    const arr = (homeJson().models as Rec).profiles;
    check("★홈 배열 profiles 의 \"0\" 교체 성공 · 배열 구조·다른 원소 보존", ra.ok && Array.isArray(arr) && JSON.stringify(arr) === JSON.stringify([{ pool: ["codex:gpt-new", "codex:gpt-c"] }, { pool: ["codex:gpt-a"] }]), { text: ra.text.slice(0, 160), arr });
    writeHome(BASE);
    writeProj({ models: { profiles: { high: { pool: null } } } });
    const shv = await call({ action: "show", profile: "high" });
    check("★프로젝트의 무효 항목은 채택되지 않는다 — show 출처 홈", shv.ok && shv.text.includes("홈 설정") && !shv.text.includes("프로젝트"), shv.text.slice(0, 120));
    writeProj(null);
    const R = { channel: C, sessionId: "dashboard:mp-corrupt" };
    setSessionModelProfile(C, R.sessionId, "mid", "command");
    setSessionModelOverride(C, R.sessionId, "codex:gpt-b", "command");
    writeFileSync(HOME_SETTINGS, "{ \"models\": ");
    await noWrite("★깨진 홈 settings.json 에서 select(default) — 대화 선택·raw 도 그대로", { action: "select", profile: "default" }, R);
    check("깨진 홈: 대화 프로필·raw 보존", getSessionModelProfile(C, R.sessionId) === "mid" && getSessionModelOverride(C, R.sessionId) === "codex:gpt-b");
    writeHome(BASE);
  }

  // ── 상속 속성 이름 — 수정 전후를 가르는 단언 ─────────────────────────────────────
  {
    writeHome({ models: { default: "constructor", profiles: { high: { pool: ["codex:gpt-a"] } } } });
    const s = msel.sessionModelState(A.channel, "dashboard:mp-ctor");
    check("★저장된 models.default=constructor → 기본 이름은 high(댕글링으로 읽힘)", s.base.profile === "high" && settings.getDefaultProfileName() === "high", { base: s.base, name: settings.getDefaultProfileName() });
    setSessionModelOverride(C, "dashboard:mp-ctor", "codex:gpt-a", "command");
    const r = await call({ action: "select", profile: "constructor" }, { channel: C, sessionId: "dashboard:mp-ctor" });
    check("★select(constructor) 거절 · raw 보존", !r.ok && getSessionModelOverride(C, "dashboard:mp-ctor") === "codex:gpt-a", r.text.slice(0, 160));
    writeHome({ models: {} });
    const keep = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-regression-not-a-key";
    const withPool = bp.resolveModelProfiles();
    check("빌트인(풀 있음): constructor 선택 불가", withPool.builtin && Object.keys(withPool.profiles).length === 1 && !bp.isSelectableProfile("constructor"), Object.keys(withPool.profiles));
    delete process.env.OPENAI_API_KEY;
    const empty = bp.resolveModelProfiles();
    check("빌트인(빈 맵): constructor 선택 불가", Object.keys(empty.profiles).length === 0 && !bp.isSelectableProfile("constructor"));
    if (keep !== undefined) process.env.OPENAI_API_KEY = keep;
    check("★parseModelSpec(constructor:m) 미등록이면 null · resolveProviderConn 도 null", rt.parseModelSpec("constructor:m") === null && pr.resolveProviderConn("constructor") === null);
    writeHome({ models: { providers: { constructor: { adapter: "openai", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: null } }, profiles: { low: { pool: ["codex:gpt-c", "codex:gpt-c-mini"] } } } });
    const conn = pr.resolveProviderConn("constructor");
    check("★등록된 constructor provider: 파서는 openai 어댑터 · 연결은 설정한 baseURL", rt.parseModelSpec("constructor:m")?.adapter === "openai" && conn?.baseURL === "http://127.0.0.1:9/v1", conn);
    // `__proto__` 이름 provider — JSON 이 만든 자기 키. 프로토타입 없는 병합 맵이라야 목록·파서에 남는다(구현 R2-3 — M18 이 동치가 아님).
    writeFileSync(HOME_SETTINGS, '{"models":{"providers":{"__proto__":{"adapter":"openai","baseURL":"http://127.0.0.1:9/v1","apiKeyEnv":null}},"profiles":{"low":{"pool":["codex:gpt-c","codex:gpt-c-mini"]}}}}');
    check("★`__proto__` 이름 사용자 provider: 목록에 있고 파서·연결이 그 설정으로", pr.listProviderNames().includes("__proto__") && rt.parseModelSpec("__proto__:m")?.adapter === "openai" && pr.resolveProviderConn("__proto__")?.baseURL === "http://127.0.0.1:9/v1", { names: pr.listProviderNames(), parsed: rt.parseModelSpec("__proto__:m") });
    writeHome({ models: { providers: { constructor: { adapter: "openai", baseURL: "http://127.0.0.1:9/v1", apiKeyEnv: null } }, profiles: { low: { pool: ["codex:gpt-c", "codex:gpt-c-mini"] } } } });
    await noWrite("등록된 constructor provider 라도 카탈로그에 없는 모델(constructor:zz)이면 교체 거절", { action: "replace_model", profile: "low", from: "gpt-c-mini", to: "constructor:zz" });
    // 층 소속은 원본 층의 자기 키로 — 홈에 실제 constructor 프로필, 프로젝트엔 high 만.
    writeHome({ models: { profiles: { constructor: { pool: ["codex:gpt-a", "codex:gpt-b"] }, low: { pool: ["codex:gpt-c"] } } } });
    writeProj({ models: { profiles: { high: { pool: ["codex:gpt-c"] } } } });
    const shc = await call({ action: "show", profile: "constructor" });
    const rc = await call({ action: "replace_model", profile: "constructor", from: "gpt-b", to: "gpt-new" });
    check("★홈의 실제 constructor 프로필: show 출처 홈 · 교체 성공", shc.ok && shc.text.includes("홈 설정") && rc.ok && JSON.stringify((((homeJson().models as Rec).profiles as Rec)["constructor"] as unknown as Rec).pool) === JSON.stringify(["codex:gpt-a", "codex:gpt-new"]), { shc: shc.text.slice(0, 120), rc: rc.text.slice(0, 160) });
    writeProj({ models: { profiles: { constructor: { pool: ["codex:gpt-c"] } } } });
    await noWrite("프로젝트에도 실제 constructor 키 → 교체 거절", { action: "replace_model", profile: "constructor", from: "gpt-a", to: "gpt-new2" });
    writeProj(null);
    writeHome({ models: { profiles: { solo: { pool: ["codex:gpt-a"] } } } });
    // 빌트인 상태(사용자 프로필 0)의 교체는 거절.
    writeHome({ models: {} });
    await noWrite("replace — 빌트인 자동 조립", { action: "replace_model", profile: "default", from: "a", to: "gpt-new" });
  }

  // ── 어댑터 셋이 서버에 대화 좌표를 넘긴다 — Claude(가짜 SDK query)·OpenAI(회귀 모델 주입). Codex 는 아래 route 구간 ─────────
  {
    writeHome(BASE);
    type Srv = { instance: { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }> }> } };
    const { runClaude, withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
    let claudeOut = "";
    const fake = ((args: { options: { mcpServers?: Record<string, unknown> } }) => (async function* () {
      yield { type: "system", subtype: "init", session_id: "s", model: "claude-fake" };
      const srv = args.options.mcpServers?.["model-settings"] as Srv | undefined;
      claudeOut = srv === undefined ? "(서버 없음)" : (await srv.instance._registeredTools["model_profile"]!.handler({ action: "select", profile: "mid" }, {})).content.map((c) => c.text).join("");
      yield { type: "assistant", session_id: "s", parent_tool_use_id: null, message: { role: "assistant", model: "claude-fake", content: [{ type: "text", text: "끝" }] } };
      yield { type: "result", subtype: "success", is_error: false, result: "끝", num_turns: 1, session_id: "s", modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } };
    })()) as never;
    process.env.ANTHROPIC_API_KEY = "sk-ant-regression-not-a-key"; // 인증 가드만 통과 — 가짜 SDK 라 쓰이지 않는다
    await withFakeClaudeQuery(fake, () => runClaude({ text: "모델", channel: "dashboard", threadKey: "dashboard:mp-claude", cwd: home, modelSelection: { channel: C, sessionId: "dashboard:mp-claude" } } as never));
    check("★Claude 어댑터: 서버가 입력의 대화 좌표로 select", getSessionModelProfile(C, "dashboard:mp-claude") === "mid", claudeOut.slice(0, 160));
    await withFakeClaudeQuery(fake, () => runClaude({ text: "모델", channel: "dashboard", threadKey: "dashboard:mp-claude2", cwd: home } as never));
    delete process.env.ANTHROPIC_API_KEY;
    check("Claude 어댑터: 좌표가 없으면 select 거절", getSessionModelProfile(C, "dashboard:mp-claude2") === null && claudeOut.includes("대화별 모델 선택을 쓰지 않습니다"), claudeOut.slice(0, 160));

    const { injectRegressionModel } = await import("../../core/llm-runtime/regression-model-guard.js");
    let oaCalls = 0;
    let oaSaw = "";
    injectRegressionModel({
      getResponse: async () => { throw new Error("스트림만 쓴다"); },
      async *getStreamedResponse(req: { input?: unknown }) {
        oaCalls += 1;
        yield { type: "response_started" };
        if (oaCalls % 2 === 1) {
          yield { type: "response_done", response: { id: "o1", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 }, output: [{ type: "function_call", id: "fc", callId: `oa${String(oaCalls)}`, name: "model_profile", arguments: JSON.stringify({ action: "select", profile: "low" }), status: "completed" }] } };
          return;
        }
        oaSaw = JSON.stringify(req.input ?? "");
        yield { type: "output_text_delta", delta: "끝" };
        yield { type: "response_done", response: { id: "o2", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, requests: 1 }, output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "끝" }] }] } };
      },
    });
    process.env.OPENAI_API_KEY = "sk-regression-not-a-key";
    const { runOpenAi } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");
    await runOpenAi({ text: "모델", channel: "dashboard", threadKey: "dashboard:mp-openai", cwd: home, model: "gpt-regression", provider: "openai", modelSelection: { channel: C, sessionId: "dashboard:mp-openai" } } as never);
    check("★OpenAI 어댑터: 서버가 입력의 대화 좌표로 select", getSessionModelProfile(C, "dashboard:mp-openai") === "low", oaSaw.slice(0, 200));
    await runOpenAi({ text: "모델", channel: "dashboard", threadKey: "dashboard:mp-openai2", cwd: home, model: "gpt-regression", provider: "openai" } as never);
    check("OpenAI 어댑터: 좌표가 없으면 select 거절", getSessionModelProfile(C, "dashboard:mp-openai2") === null && oaSaw.includes("대화별 모델 선택을 쓰지 않습니다"), oaSaw.slice(0, 200));
    delete process.env.OPENAI_API_KEY;
  }

  // ── 사용과 설정을 가른다(설계 §8 · 2026-12-04 정태님 정정) — 양방향 불변 · 대상 조회 · use_model ────────────────
  {
    writeHome(BASE);
    writeProj(null);
    cat.__setCatalogForTest(CATALOG as never);
    const db = getDb() as unknown as { prepare: (s: string) => { all: (...a: unknown[]) => Rec[] } };
    /** 모든 대화의 선택 표 두 개(프로필 이름·직접 지정) — 행 전부. */
    const selDump = (): string => JSON.stringify(["session_model_profile", "session_model_override"].map((t) => db.prepare(`SELECT * FROM "${t}"`).all().map((r) => { const { updated_at: _u, ...k } = r; return JSON.stringify(k); }).sort()));
    const setBytes = (): string => JSON.stringify([sha(HOME_SETTINGS), sha(PROJ_SETTINGS)]);
    const rowsOf = (id: string): string => JSON.stringify([getSessionModelProfile(C, id), getSessionModelOverride(C, id)]);
    const S = { channel: C, sessionId: "dashboard:mp-use" };
    const O = "dashboard:mp-other";
    setSessionModelProfile(C, O, "low", "command");
    setSessionModelOverride(C, O, "codex:gpt-c", "command");
    const otherBefore = rowsOf(O);

    // 사용 ① select — 설정 파일 불변 · 이 대화의 프로필 이름만
    let sb = setBytes();
    const r1 = await call({ action: "select", profile: "mid" }, S); // high 는 기본이라 select 하면 상속으로 저장된다
    check("★사용(select): 설정 파일 바이트 불변 · 이 대화 = 프로필 이름 mid(첫 모델 고정·복사 아님) · 다른 대화 불변 · 머리 [이 대화 사용]", r1.ok && setBytes() === sb && rowsOf(S.sessionId) === JSON.stringify(["mid", null]) && rowsOf(O) === otherBefore && r1.text.startsWith("[이 대화 사용]"), r1.text.slice(0, 160));
    // 사용 ② use_model — 설정 파일 불변 · 직접 지정만(프로필 선택값 high 는 남는다)
    sb = setBytes();
    const r2 = await call({ action: "use_model", to: "gpt-new" }, S);
    const st2 = msel.sessionModelState(S.channel, S.sessionId);
    check("★사용(use_model): 설정 파일 바이트 불변 · 직접 지정 codex:gpt-new · 프로필 선택 mid 유지 · 적용 출처 raw · 다른 대화 불변", r2.ok && setBytes() === sb && rowsOf(S.sessionId) === JSON.stringify(["mid", "codex:gpt-new"]) && st2.source === "raw" && rt.specLabel(st2.pool[0]!) === "codex:gpt-new" && rowsOf(O) === otherBefore && r2.text.startsWith("[이 대화 사용]"), { text: r2.text.slice(0, 200), rows: rowsOf(S.sessionId) });
    // `/model codex:gpt-new` 이 하는 그대로(`parseModelSpecList` → 공유 저장 함수)를 다른 대화에 — 같은 저장값이어야 한다.
    msel.applySessionModelOverride(C, "dashboard:mp-slash", rt.parseModelSpecList("codex:gpt-new"), "command");
    check("use_model 저장값 = `/model` 경로(같은 공유 함수)의 저장값", getSessionModelOverride(C, S.sessionId) === getSessionModelOverride(C, "dashboard:mp-slash") && getSessionModelOverride(C, S.sessionId) === "codex:gpt-new", [getSessionModelOverride(C, S.sessionId), getSessionModelOverride(C, "dashboard:mp-slash")]);
    await noWrite("use_model 같은 값(바꿀 것 없음 — 성공)", { action: "use_model", to: "codex:gpt-new" }, S, true);
    // 대상 조회 — 직접 지정으로 도는 대화
    const o1 = await noWrite("status+to(직접 지정 중)", { to: "codex:gpt-b" }, S, true);
    check("대상 조회(직접 지정 중): mid 사용(직접 지정 해제 표시) · use_model 후보 · 프로필 교체는 이 대화에 영향 없음", o1.text.includes("`select profile=mid` · 직접 지정 해제") && o1.text.includes("`use_model to=codex:gpt-b`") && o1.text.includes("직접 지정으로 돌아"), o1.text);
    // `/model reset`(직접 지정만 해제 — 같은 저장 함수) 뒤 저장된 프로필 참조가 그대로 돌아온다
    const { clearSessionModelOverride } = await import("../../store/sessions.js");
    clearSessionModelOverride(C, S.sessionId, "command");
    const st3 = msel.sessionModelState(S.channel, S.sessionId);
    check("★직접 지정 해제 뒤 프로필 참조 mid 가 다시 적용(use_model 이 프로필 선택값을 지우지 않았다)", st3.source === "profile" && st3.appliedProfile === "mid", st3.source);
    // use_model 거절 — 전부 무변경
    await noWrite("use_model 카탈로그 밖", { action: "use_model", to: "codex:gpt-zzz" }, S);
    await noWrite("use_model to 누락", { action: "use_model" }, S);
    await noWrite("use_model 좌표 없음", { action: "use_model", to: "gpt-new" }, undefined);
    await noWrite("use_model 설정에서 빠진 provider", { action: "use_model", to: "removed:m" }, S);
    cat.__setCatalogForTest({ fetchedAt: Date.now(), models: {} } as never);
    const ue = await noWrite("use_model 빈 카탈로그", { action: "use_model", to: "codex:gpt-new" }, S);
    check("빈 카탈로그의 use_model 거절은 사용자 명령 /model 을 안내", ue.text.includes("/model provider:model"), ue.text);
    cat.__setCatalogForTest(CATALOG as never);

    // 설정 편집 — 모든 대화의 선택 표 불변
    setSessionModelOverride(C, S.sessionId, "codex:gpt-b", "command");
    let sd = selDump();
    const e1 = await call({ action: "set_default", profile: "low" }, S);
    check("★설정(set_default): 모든 대화의 선택 표 불변 · 머리 [설정 편집] · 소급 미보장 안내", e1.ok && selDump() === sd && e1.text.startsWith("[설정 편집]") && e1.text.includes("어느 대화의 선택값도") && e1.text.includes("소급 적용을 보장하지 않습니다"), e1.text.slice(0, 200));
    sd = selDump();
    const e2 = await call({ action: "replace_model", profile: "high", from: "gpt-a", to: "gpt-new2" }, S);
    check("★설정(replace_model): 모든 대화의 선택 표 불변 · 머리 [설정 편집]", e2.ok && selDump() === sd && e2.text.startsWith("[설정 편집]") && e2.text.includes("어느 대화의 선택값도"), e2.text.slice(0, 200));
    clearSessionModelOverride(C, S.sessionId, "command");

    // 대상 조회 매트릭스 — 전부 무변경, 그리고 낸 인자를 그대로 실행하면 같은 판정
    writeHome(BASE); // default=high, high 첫 = gpt-a
    const I = { channel: C, sessionId: "dashboard:mp-inherit" };
    const q1 = await noWrite("status+to(상속 · 다른 프로필 첫 후보)", { to: "codex:gpt-b" }, I, true);
    check("★대상 조회(상속): [이 대화 사용] mid 선택·직접 지정 / [설정 편집] 기본 high 의 1번째 한 항목 교체(상속 대화도 따름) — 구분 표시", q1.text.includes("[이 대화 사용]") && q1.text.includes("`select profile=mid`") && q1.text.includes("`use_model to=codex:gpt-b`") && q1.text.includes("[설정 편집]") && q1.text.includes("`replace_model profile=high from=codex:gpt-a to=codex:gpt-b`") && q1.text.includes("상속하는 대화도 따름") && q1.text.includes("소급 적용을 보장하지 않습니다"), q1.text);
    const grab = (text: string, re: RegExp): Rec => { const m = re.exec(text); const o: Rec = {}; for (const kv of (m?.[1] ?? "").split(" ")) { const [k, v] = kv.split("="); if (k !== undefined && v !== undefined) o[k] = v; } return o; };
    const rep = grab(q1.text, /`(replace_model [^`]+)`/);
    const rr = await call({ action: "replace_model", ...rep }, I);
    check("★대상 조회가 낸 replace_model 인자 그대로 실행 → 성공 · high 첫 항목만 gpt-b · 이 대화 선택 불변", rr.ok && JSON.stringify((((homeJson().models as Rec).profiles as Rec).high as Rec).pool) === JSON.stringify(["codex:gpt-b", { model: "anthropic:claude-x", reasoning: "medium", speed: "fast" }]) && rowsOf(I.sessionId) === JSON.stringify([null, null]), { rep, text: rr.text.slice(0, 160) });
    writeHome(BASE);
    const sel1 = await call({ action: "select", ...grab(q1.text, /`(select [^`]+)`/) }, I);
    check("대상 조회가 낸 select 인자 그대로 실행 → mid 사용 · 설정 불변", sel1.ok && getSessionModelProfile(C, I.sessionId) === "mid", sel1.text.slice(0, 120));
    const use1 = await call({ action: "use_model", ...grab(q1.text, /`(use_model [^`]+)`/) }, I);
    check("대상 조회가 낸 use_model 인자 그대로 실행 → 직접 지정 codex:gpt-b", use1.ok && getSessionModelOverride(C, I.sessionId) === "codex:gpt-b", use1.text.slice(0, 120));
    msel.applySessionModelProfile(C, I.sessionId, "", "command"); // 상속 · 직접 지정 해제
    const q2 = await noWrite("status+to(이미 첫 후보)", { to: "codex:gpt-a" }, I, true);
    check("대상 조회(이미 첫 후보): 교체 해당 없음 · high 선택 후보 없음(이미 사용 중)", q2.text.includes("이미 high 의 첫 후보") && !q2.text.includes("`select profile=high`"), q2.text);
    const q3 = await noWrite("status+to(카탈로그 밖)", { to: "codex:gpt-zzz" }, I, true);
    check("대상 조회(카탈로그 밖): 직접 지정·교체 불가 사유", q3.text.includes("모델 직접 지정: 불가") && q3.text.includes("프로필 항목 교체(high): 불가"), q3.text);
    cat.__setCatalogForTest({ fetchedAt: Date.now(), models: {} } as never);
    const q4 = await noWrite("status+to(빈 카탈로그)", { to: "gpt-b" }, I, true);
    check("★대상 조회(빈 카탈로그): 기존 프로필 사용(mid)은 카탈로그 근거 없이도 후보 · 직접 지정·교체는 불가", q4.text.includes("`select profile=mid`") && q4.text.includes("모델 직접 지정: 불가") && q4.text.includes("프로필 항목 교체(high): 불가"), q4.text);
    cat.__setCatalogForTest(CATALOG as never);
    writeProj({ models: { profiles: { high: { pool: ["codex:gpt-a"] } } } });
    const q5 = await noWrite("status+to(프로젝트 층 같은 이름)", { to: "codex:gpt-b" }, I, true);
    check("대상 조회(프로젝트 층이 기본 high 를 덮음): 교체 불가 — replace_model 과 같은 사유", q5.text.includes("프로필 항목 교체(high): 불가 — 프로젝트 설정에 같은 이름"), q5.text);
    writeProj(null);
    writeHome({ ...BASE, models: { ...(BASE.models as Rec), profiles: { ...((BASE.models as Rec).profiles as Rec), default: { pool: ["codex:gpt-new"] } } } });
    const q6 = await noWrite("status+to(기본이 아닌 'default' 이름 프로필)", { to: "codex:gpt-new" }, I, true);
    check("★대상 조회: 이름이 상속 별칭인 프로필은 select 후보가 아니라 불가(실제 select 는 상속으로 저장돼 high 가 된다)", q6.text.includes("이 이름으로는 이 프로필이 선택되지 않습니다") && !q6.text.includes("`select profile=default`"), q6.text);
    writeHome({});
    const q7 = await noWrite("status+to(빌트인 자동 조립)", { to: "codex:gpt-b" }, I, true);
    check("대상 조회(빌트인): 교체 불가", q7.text.includes("프로필 항목 교체") && q7.text.includes("불가"), q7.text);
    writeHome(BASE);
    const good = readFileSync(HOME_SETTINGS);
    writeFileSync(HOME_SETTINGS, "{ \"models\": ");
    const q8 = await noWrite("status+to(깨진 홈)", { to: "codex:gpt-b" }, I, true);
    check("대상 조회(깨진 홈): 대상 없음 — 쓰기 갈래 전부 거절", q8.text.includes("대상: 없음"), q8.text);
    writeFileSync(HOME_SETTINGS, good);
    await noWrite("action 없이 to 와 profile — 쓰기 추정 없이 거절", { to: "gpt-b", profile: "mid" }, I);

    // 인자 충돌 — 대상이 다른 인자가 섞이면 하나를 버리고 쓰지 않는다(구현 R1-1)
    await noWrite("use_model 에 profile 까지(프로필 사용 vs 모델 직접 지정 충돌)", { action: "use_model", profile: "high", to: "gpt-new" }, I);
    await noWrite("select 에 to 까지", { action: "select", profile: "mid", to: "gpt-new" }, I);
    await noWrite("set_default 에 to 까지", { action: "set_default", profile: "mid", to: "gpt-new" }, I);
    await noWrite("replace_model 은 profile·from·to 전부 허용 — 대신 같은 값이면 무변경 성공", { action: "replace_model", profile: "low", from: "gpt-c", to: "codex:gpt-c" }, I, true);
    // 이름 앞뒤 공백 — 실제 select 는 trim 해서 다른 프로필을 고른다 → 후보가 아니라 불가(구현 R1-2)
    writeHome({ ...BASE, models: { ...(BASE.models as Rec), profiles: { ...((BASE.models as Rec).profiles as Rec), " mid ": { pool: ["codex:gpt-new"] } } } });
    const qs = await noWrite("status+to(앞뒤 공백 이름 프로필)", { to: "codex:gpt-new" }, I, true);
    // 런타임도 이름을 trim 해 풀을 푼다(`resolveTier`) — 그 이름의 실제 첫 후보는 mid 의 것이라 gpt-new 후보로 나오지 않는다. 어느 쪽이든 그 인자로 다른 프로필을 고르게 하는 제안은 없어야 한다.
    check("대상 조회: 앞뒤 공백 이름 프로필을 select 후보로 내지 않는다(그 인자는 다른 프로필 mid 를 고른다)", !qs.text.includes("`select profile= mid `") && !qs.text.includes("`select profile=mid`"), qs.text);
    // 그 이름의 런타임 첫 후보(= mid 의 gpt-b)로 조회하면 두 프로필이 다 맞는다 — mid 는 후보, ' mid ' 는 그 인자가 mid 를 고르므로 불가(구현 R2-1).
    const qb = await noWrite("status+to(공백 이름과 원래 이름이 같은 첫 후보)", { to: "codex:gpt-b" }, I, true);
    check("★대상 조회: mid 는 select 후보 · ' mid ' 는 «이 이름으로는 선택되지 않음» 불가", qb.text.includes("`select profile=mid`") && !qb.text.includes("`select profile= mid `") && qb.text.includes("( mid ): 불가 — 이 이름으로는 이 프로필이 선택되지 않습니다"), qb.text);
    writeHome(BASE);
    // 쉼표가 든 카탈로그 모델 — 직접 지정 형식(콤마 목록)으로 저장하면 다른 모델로 읽힌다(구현 R1-3)
    cat.__setCatalogForTest({ ...CATALOG, models: { ...CATALOG.models, codex: [...CATALOG.models.codex, "gpt-x,y"] } } as never);
    const uc = await noWrite("use_model 쉼표 든 모델명", { action: "use_model", to: "codex:gpt-x,y" }, I);
    check("use_model 쉼표 든 모델명 거절 사유", uc.text.includes("다시 읽히지 않습니다"), uc.text);
    const qc = await noWrite("status+to(쉼표 든 모델명)", { to: "codex:gpt-x,y" }, I, true);
    check("대상 조회: 쉼표 든 모델명은 직접 지정 불가", qc.text.includes("모델 직접 지정: 불가") && qc.text.includes("다시 읽히지 않습니다"), qc.text);
    cat.__setCatalogForTest(CATALOG as never);
    // `/model provider:model[,…]` 실제 입구(채널 입구에서 옮긴 handleModelRawCommand) — 공유 저장 함수 · 무효·경고 문구 · 프로필 선택 유지
    {
      const { handleModelRawCommand } = await import("../../core/entry/model-command.js");
      const replies: string[] = [];
      const M = "dashboard:mp-slash-entry";
      const m = { channel: "http-bridge", channelUserId: "u", channelAddress: M, threadKey: M, text: "/model", reply: async (x: string) => { replies.push(x); } } as never;
      setSessionModelProfile(C, M, "mid", "command");
      await handleModelRawCommand(m, "codex:gpt-b, bogus, codex:zz-model", C);
      const { translate } = await import("../../core/i18n.js");
      const r0 = replies.at(-1) ?? "";
      const warn = translate("srv.model.sanityWarning", { spec: "codex:zz-model", provider: "codex", expected: "`gpt` / `o` / `codex`" });
      check("★/model 입구: 유효 항목만 정규화 콤마 목록으로 저장 · 풀 안내·무효 항목 줄·접두 경고 줄(문구 그대로) · 대화 프로필 선택 유지", getSessionModelOverride(C, M) === "codex:gpt-b,codex:zz-model" && getSessionModelProfile(C, M) === "mid" && r0.includes(translate("srv.model.setPool", { spec: "codex:gpt-b,codex:zz-model", count: 2 })) && r0.includes(translate("srv.model.ignored", { items: "`bogus`" })) && r0.includes(warn), { stored: getSessionModelOverride(C, M), reply: r0, warn });
      const before = getSessionModelOverride(C, M);
      await handleModelRawCommand(m, "bogus", C);
      check("/model 입구: 유효 항목 0이면 저장 안 함 · 형식 오류 안내", getSessionModelOverride(C, M) === before && replies.length === 2 && replies.at(-1) === translate("srv.model.invalid", { spec: "bogus" }), replies.at(-1));
    }
    // 마지막 기록 모델 — 설정과 다른 줄, 없으면 줄 없음
    const st0 = await call({}, I);
    check("기록 없는 대화: 마지막 기록 모델 줄 없음", !st0.text.includes("마지막 기록 모델"), st0.text);
    const { saveSession } = await import("../../store/sessions.js");
    saveSession({ channel: C, threadKey: I.sessionId, claudeSessionId: "x", model: "codex:gpt-served", systemPromptHash: null, preserveSessionId: true });
    const stO = await noWrite("status(기록 있음)", {}, I, true);
    check("★status: 마지막 기록 모델(threads.model)을 설정 후보와 다른 줄로", stO.text.includes("- 마지막 기록 모델(지난 턴까지의 응답 기록") && stO.text.includes("codex:gpt-served") && stO.text.includes("- 설정 후보(앞에서부터 시도): codex:gpt-a"), stO.text);

    // 결과 크기 — 인자 없는 status 와 대상 조회를 따로(비대 방지 관측)
    const plain = await call({}, I);
    const withTo = await call({ to: "codex:gpt-b" }, I);
    check("결과 크기 관측: status / status+to (바이트)", true, { status: Buffer.byteLength(plain.text), statusWithTo: Buffer.byteLength(withTo.text) });
    writeProj(null);
  }

  // ── 실제 route() + Codex 가짜 전송 — 다음 턴의 실제 요청 model ───────────────────────
  {
    writeHome(BASE);
    const { route } = await import("../../core/router.js");
    const fc = (name: string, args: Rec, id: string) => ({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(args) } });
    /** 첫 요청이 도구를 부르고(입력에 표식이 있으면) 다음 요청에서 끝낸다. 결과 글을 모은다. */
    const toolOutputs: string[] = [];
    let callSeq = 0;
    const turn = async (msg: Rec, opts: Rec | undefined, toolArgs: Rec | null): Promise<string> => {
      bodies.length = 0;
      // ★호출 id 로 가른다 — Codex 는 이전 턴의 도구 결과를 다음 턴 입력에 다시 싣는다(턴 간 도구 기억).
      const id = `c${String(++callSeq)}`;
      script = (body) => {
        const input = (body.input as Rec[]) ?? [];
        const mine = input.filter((i) => i.type === "function_call_output" && i.call_id === id);
        if (toolArgs !== null && mine.length === 0) return [fc("model_profile", toolArgs, id)];
        for (const o of mine) toolOutputs.push(String(o.output));
        return [{ type: "response.output_text.delta", delta: "끝" }];
      };
      await route({ channelUserId: "u", receivedAt: Date.now(), reply: async () => {}, ...msg } as never, opts as never);
      return String(bodies[0]?.model ?? "");
    };
    const dash = (id: string) => ({ msg: { channel: "http-bridge", threadKey: id, text: "모델", channelAddress: id }, opts: { session: { explicitSessionId: id, channelAddress: id } } });
    const d1 = dash("dashboard:mp-e2e");
    await turn(d1.msg, d1.opts, { action: "select", profile: "mid" });
    const m2 = await turn(d1.msg, d1.opts, null);
    check("★route(대시보드 명시 세션): 모델이 부른 select 가 라우터가 읽는 키에 저장 · 다음 턴 첫 요청 model = mid 의 첫 모델 · 대시보드도 mid", getSessionModelProfile(C, "dashboard:mp-e2e") === "mid" && m2 === "gpt-b" && (await dashSessionProfile("dashboard:mp-e2e")) === "mid", { stored: getSessionModelProfile(C, "dashboard:mp-e2e"), m2, out: toolOutputs.at(-1)?.slice(0, 160) });
    const tg = { msg: { channel: "telegram", threadKey: "tg:777", text: "모델", channelAddress: "777" }, opts: { session: { channelAddress: "777" } } };
    await turn(tg.msg, tg.opts, { action: "select", profile: "low" });
    const mt = await turn(tg.msg, tg.opts, null);
    check("★route(텔레그램 모양 — 기본 세션으로 정규화): 기본 세션에 저장 · 다음 턴 low 의 첫 모델", getSessionModelProfile(C, "dashboard:default") === "low" && mt === "gpt-c", { stored: getSessionModelProfile(C, "dashboard:default"), mt });
    const d2 = dash("dashboard:mp-e2e2");
    await turn(d2.msg, d2.opts, { action: "set_default", profile: "low" });
    const md = await turn(d2.msg, d2.opts, null);
    check("★route: set_default 뒤 상속 대화의 다음 턴 = 새 기본(low) 첫 모델", md === "gpt-c" && (homeJson().models as Rec).default === "low", { md });
    await turn(d2.msg, d2.opts, { action: "replace_model", profile: "low", from: "gpt-c", to: "gpt-new" });
    const mr = await turn(d2.msg, d2.opts, null);
    check("★route: 활성 풀 첫 항목 replace_model 뒤 다음 턴 = 교체한 모델", mr === "gpt-new", { mr, out: toolOutputs.at(-1)?.slice(0, 160) });
    // use_model(이 대화 사용 — 직접 지정): 다음 턴 첫 요청 model = 직접 지정 모델 · 설정 파일 불변
    {
      const d3 = dash("dashboard:mp-e2e-use");
      const sb = JSON.stringify([sha(HOME_SETTINGS), sha(PROJ_SETTINGS)]);
      await turn(d3.msg, d3.opts, { action: "use_model", to: "gpt-new2" });
      const mu = await turn(d3.msg, d3.opts, null);
      check("★route: use_model 뒤 다음 턴 첫 요청 model = 직접 지정 모델 · 설정 파일 불변", mu === "gpt-new2" && getSessionModelOverride(C, "dashboard:mp-e2e-use") === "codex:gpt-new2" && JSON.stringify([sha(HOME_SETTINGS), sha(PROJ_SETTINGS)]) === sb, { mu, out: toolOutputs.at(-1)?.slice(0, 160) });
      // 거부된 직접 지정의 정리는 «턴 시작 때 읽은 그 값» 만 — 폴백 모델이 이 턴에 새로 지정한 값은 남는다(설계 R1-2).
      const d4 = dash("dashboard:mp-e2e-fb");
      setSessionModelOverride(C, "dashboard:mp-e2e-fb", "openai:gpt-unavailable", "command");
      await turn(d4.msg, d4.opts, { action: "use_model", to: "gpt-new2" });
      const fbModel = String(bodies[0]?.model ?? "");
      check("★폴백 턴(직접 지정 openai 자격 없음 → 기본 풀)에서 use_model 로 새로 지정한 값은 라우터 정리가 지우지 않는다", getSessionModelOverride(C, "dashboard:mp-e2e-fb") === "codex:gpt-new2", { stored: getSessionModelOverride(C, "dashboard:mp-e2e-fb"), fbModel, out: toolOutputs.at(-1)?.slice(0, 160) });
      setSessionModelOverride(C, "dashboard:mp-e2e-fb", "openai:gpt-unavailable", "command");
      await turn(d4.msg, d4.opts, null);
      check("기존 동작 보존: 폴백 턴에서 아무도 안 바꿨으면 거부된 직접 지정을 정리", getSessionModelOverride(C, "dashboard:mp-e2e-fb") === null, getSessionModelOverride(C, "dashboard:mp-e2e-fb"));
    }
    // 라우터 밖(전용 실행 모양)·엔드포인트 모양 좌표 — select 무변경 거절.
    const outsBefore = toolOutputs.length;
    bodies.length = 0;
    script = (body) => {
      const outs = ((body.input as Rec[]) ?? []).filter((i) => i.type === "function_call_output" && i.call_id === "cx");
      if (outs.length === 0) return [fc("model_profile", { action: "select", profile: "mid" }, "cx")];
      for (const o of outs) toolOutputs.push(String(o.output));
      return [{ type: "response.output_text.delta", delta: "끝" }];
    };
    await rt.runRegionA({ text: "전용", threadKey: "dashboard:mp-direct", channel: "dashboard" } as never, { specs: [{ adapter: "codex-oauth", model: "gpt-b", provider: "codex" }] } as never);
    check("★라우터 밖 실행(전용 스케줄 모양): select 거절 · 저장 0", getSessionModelProfile(C, "dashboard:mp-direct") === null && (toolOutputs[outsBefore] ?? "").includes("대화별 모델 선택을 쓰지 않습니다"), toolOutputs.slice(outsBefore));
    // 라우터 조건 둘을 따로(구현 R1-7): 정규화 없는 사람 모양 키 · 정규화했지만 사람 아닌 키.
    await turn({ channel: "http-bridge", threadKey: "dashboard:mp-nonorm", text: "n", channelAddress: "dashboard:mp-nonorm" }, undefined, { action: "select", profile: "mid" });
    check("★정규화 없는 사람 모양 키: select 거절 · 저장 0", getSessionModelProfile(C, "dashboard:mp-nonorm") === null && getSessionModelProfile("http-bridge", "dashboard:mp-nonorm") === null && (toolOutputs.at(-1) ?? "").includes("대화별 모델 선택을 쓰지 않습니다"), toolOutputs.at(-1)?.slice(0, 120));
    await turn({ channel: "http-bridge", threadKey: "scheduler:mp-x", text: "s", channelAddress: "scheduler:mp-x" }, { session: { explicitSessionId: "scheduler:mp-x", channelAddress: "scheduler:mp-x" } }, { action: "select", profile: "mid" });
    check("★정규화했지만 사람 대화가 아닌 키: select 거절 · 저장 0", getSessionModelProfile(C, "scheduler:mp-x") === null && (toolOutputs.at(-1) ?? "").includes("대화별 모델 선택을 쓰지 않습니다"), toolOutputs.at(-1)?.slice(0, 120));
    const ep = await turn({ channel: "http-bridge", threadKey: "endpoint:x:nonce1", text: "e" }, undefined, { action: "select", profile: "mid" });
    check("★엔드포인트 모양 좌표(정규화 없음): select 거절 · 저장 0", getSessionModelProfile("http-bridge", "endpoint:x:nonce1") === null && (toolOutputs.at(-1) ?? "").includes("대화별 모델 선택을 쓰지 않습니다"), { ep, out: toolOutputs.at(-1)?.slice(0, 120) });
  }
  check("전 구간 네트워크는 가짜 전송뿐(실모델 0)", true, { fakeRequests: network });
} catch (e) {
  check("실행 중 예외 없음", false, e instanceof Error ? e.stack : String(e));
}
// 다 쓴 뒤에 끝낸다 — 결과가 파이프 버퍼를 넘으면 `console.log` 직후 `process.exit` 가 남은 출력을 잘랐다(2026-12-04, 결과 줄 ~70KB).
process.stdout.write(`MODEL_PROFILE_RESULT=${JSON.stringify(out)}\n`, () => process.exit(0));
