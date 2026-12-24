/** `session-model-select` 의 자식 — 진짜 대시보드 파일 ↔ 진짜 브리지 라우트 ↔ 임시 홈 DB. 부모가 격리 홈을 준다. */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { IncomingMessage } from "../../channels/types.js";
import { handleModelRawCommand } from "../../core/entry/model-command.js";
import { applySessionModelProfile } from "../../core/session-model-selection.js";
import { clearSessionModelOverride, closeStore, deleteSession, getDb, initStore, setSessionModelOverride, SESSION_STORAGE_CHANNEL as C } from "../../store/sessions.js";
import { writeForkRecords } from "../../store/thread-fork.js";
import { bootDashboard, dashSource, dispatch, jsonResponse, makeClock, makeEvent } from "./_mini-dom.js";
import { assert, i18nForContext, loadPluginModule, type Assertion } from "./_framework.js";

type Rec = Record<string, unknown>;
type Handler = (c: unknown) => Promise<void>;
const out: Assertion[] = [];
const check = (name: string, ok: boolean, detail: unknown = ""): void => { out.push(assert(name, ok, detail)); };
const home = process.env.TIGUCLAW_HOME!;
const T = "dashboard:target";
const D = "dashboard:default";
const settings = (extra: Rec = { frontier: { pool: ["codex:gpt-f"] } }, dflt = "high"): void =>
  writeFileSync(path.join(home, "settings.json"), JSON.stringify({ locale: "ko", models: { default: dflt, profiles: { high: { pool: ["anthropic:claude-h"] }, mid: { pool: ["anthropic:claude-m"] }, ...extra } } }));

// 변경 로그 수집 — 자식 자신의 출력은 원래 console.log 로 낸다.
const lines: string[] = [];
const print = console.log.bind(console);
console.log = (...a: unknown[]): void => { lines.push(a.map(String).join(" ")); };
const changes = (): string[] => lines.splice(0).filter((l) => l.startsWith("[session-model]"));

try {
  settings();
  initStore();
  const sess = await loadPluginModule<{ handleSessions: Handler }>("../../../plugins/http-bridge/routes-sessions.ts");
  const sett = await loadPluginModule<{ handleGetSessionModel: Handler; handleSetSessionProfile: Handler; handleGetModelProfiles: Handler }>("../../../plugins/http-bridge/routes-settings.ts");
  const call = async (h: Handler, url: string, body?: unknown): Promise<{ code: number; body: Rec }> => {
    let code = 0;
    let got: Rec = {};
    const res = { writeHead: (n: number) => { code = n; return res; }, setHeader() {}, end: (s: string) => { got = JSON.parse(s) as Rec; } };
    await h({ req: Object.assign(Readable.from([Buffer.from(JSON.stringify(body ?? {}))]), { headers: {} }), res, url: new URL(`http://x${url}`), channelName: "http-bridge" });
    return { code, body: got };
  };
  const touch = (k: string, at: number): void => {
    getDb().prepare("INSERT INTO threads(channel,channel_thread_id,claude_session_id,last_used_at,created_at) VALUES(?,?,'',?,?) ON CONFLICT DO UPDATE SET last_used_at=excluded.last_used_at").run(C, k, at, at);
  };
  const now = Date.now();
  const reset = (profile = ""): void => {
    settings();
    getDb().exec("DELETE FROM threads; DELETE FROM session_model_profile; DELETE FROM session_model_override");
    touch(D, now);
    touch(T, now - 1000);
    applySessionModelProfile(C, T, profile, "command");
    lines.length = 0;
  };

  interface Mode { sessions?: "fail"; ask?: "fail" | "hang"; hold?: Array<() => void>; post?: "fail" | "applied-then-lost" }
  const boot = async (mode: Mode, tabs: string[], active: string) => {
    const clock = makeClock();
    const posts: string[] = [];
    const src = dashSource("tabs.js") + dashSource("activity.js") + dashSource("util.js") + dashSource("constants.js") + dashSource("chat-core.js");
    const keyOf = (n: string): string => new RegExp(`${n}\\s*=\\s*"([^"]+)"`).exec(src)?.[1] ?? n;
    const store = new Map<string, string>([[keyOf("TABS_LS"), JSON.stringify(tabs.map((k) => ({ threadKey: k, name: k })))], [keyOf("ACTIVE_LS"), active]]);
    const dash = bootDashboard({
      clock, i18n: i18nForContext, allIds: true, upTo: "tabs.js",
      extra: {
        localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, String(v)), removeItem: (k: string) => void store.delete(k) },
        EventSource: class { close(): void {} addEventListener(): void {} },
      },
      fetch: async (url: string, init?: { body?: string }) => {
        if (url.startsWith("/api/sessions")) { if (mode.sessions === "fail") return jsonResponse({}, 503); const r = await call(sess.handleSessions, "/sessions"); return jsonResponse(r.body, r.code); }
        if (url.startsWith("/api/session-model")) {
          if (mode.ask === "fail") return jsonResponse({ error: "x" }, 502);
          if (mode.ask === "hang") return new Promise(() => {});
          const r = await call(sett.handleGetSessionModel, url.slice(4));
          if (mode.hold) await new Promise<void>((ok) => mode.hold!.push(ok)); // 값은 이미 읽었다 — 늦게 도착할 뿐
          return jsonResponse(r.body, r.code);
        }
        if (url.startsWith("/api/set-session-profile")) {
          posts.push((JSON.parse(init!.body!) as { profile: string }).profile);
          if (mode.post === "fail") return jsonResponse({ error: "x" }, 502);
          const r = await call(sett.handleSetSessionProfile, "/set-session-profile", JSON.parse(init!.body!));
          if (mode.post === "applied-then-lost") throw new Error("TimeoutError");
          return jsonResponse(r.body, r.code);
        }
        return jsonResponse({}, 404);
      },
    });
    // 이력·SSE·전송 폼은 이 질문과 무관해 잘라 낸다 — 세션 갱신·탭 동작은 진짜 파일이다.
    const tabsJs = dashSource("tabs.js");
    dash.run(tabsJs.slice(0, tabsJs.indexOf("loadChatHistory().finally(")) + "\n;refreshSessionPreviews(); setInterval(refreshSessionPreviews, 30000);", "tabs.js");
    dash.run(dashSource("model-select.js"), "model-select.js");
    const el = dash.document.getElementById("chat-model-select") as unknown as { value: string; children: Array<{ value: string; textContent: string; disabled?: boolean }> };
    const settle = async (ms = 20): Promise<void> => { for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 5)); await clock.advance(i === 0 ? ms : 1); } };
    await settle();
    const shown = (): string => el.children.find((o) => o.value === el.value)?.textContent ?? "(빈칸)";
    /** 사람이 고른다 — 이미 그 값이면 브라우저는 change 를 내지 않는다. */
    const pick = (v: string): boolean => { if (el.value === v) return false; el.value = v; dispatch(el as never, makeEvent("change", { bubbles: true })); return true; };
    return { dash, el, posts, settle, shown, pick, errors: clock.errors };
  };
  const saved = async (k = T): Promise<Rec> => (await call(sett.handleGetSessionModel, `/session-model?threadKey=${encodeURIComponent(k)}`)).body;

  // ── ① 모르면 모른다고 ────────────────────────────────────────────────
  {
    reset("frontier");
    const b = await boot({}, [D, T], T);
    check("확인되면 실제 프로필을 보여 준다(대조군)", b.shown() === "frontier" && b.errors.length === 0, { 화면: b.shown(), 오류: b.errors });
  }
  {
    reset("frontier");
    const mode: Mode = { ask: "hang" };
    const b = await boot(mode, [D, T], T);
    const before = b.shown();
    mode.ask = undefined;
    const sent = b.pick("");
    await b.settle();
    check("★확인 전에는 «확인 중» 이고, 그때 기본을 골라도 요청이 가서 적용된다",
      before === "확인 중…" && sent && b.posts.join() === "" && b.posts.length === 1 && (await saved()).profile === null && b.shown() === "기본 (high)",
      { 전: before, 요청: b.posts, 뒤: b.shown() });
  }
  {
    reset("frontier");
    const mode: Mode = { ask: "fail" };
    const b = await boot(mode, [D, T], T);
    const first = b.shown();
    await b.settle(3100);
    await b.settle(3100);
    const later = b.shown();
    mode.ask = undefined;
    await b.settle(31_000);
    check("★조회가 실패하면 «확인 중» → 계속 실패하면 «확인하지 못함» → 살아나면 스스로 실제 값", first === "확인 중…" && later === "확인하지 못함" && b.shown() === "frontier", { first, later, 회복: b.shown() });
    mode.ask = "fail";
    mode.sessions = "fail"; // 데몬이 내려가면 목록도 같이 실패한다.
    await b.settle(31_000);
    check("확인했던 값도 다음 조회가(대화 목록과 함께) 실패하면 옛 값을 현재 값처럼 두지 않는다", b.shown() === "확인 중…" || b.shown() === "확인하지 못함", b.shown());
  }

  // ── ② 확인 뒤엔 실제 값 ───────────────────────────────────────────────
  {
    reset();
    settings({});
    const b = await boot({}, [D, T], T);
    settings();
    applySessionModelProfile(C, T, "frontier", "command");
    await b.settle(31_000);
    check("★페이지를 연 뒤 생긴 프로필도 이름으로 보인다", b.shown() === "frontier", b.shown());
    settings({ frontier: { pool: ["codex:gpt-f"] } }, "mid");
    applySessionModelProfile(C, T, "", "command");
    await b.settle(31_000);
    check("기본 프로필이 바뀌면 표시도 따라간다", b.shown() === "기본 (mid)", b.shown());
  }
  {
    reset("frontier");
    settings({});
    const b = await boot({}, [D, T], T);
    const gone = b.shown();
    const sent = b.pick("");
    await b.settle();
    check("설정에서 사라진 프로필은 이름과 함께 «쓸 수 없음» 이고, 기본으로 되돌릴 수 있다", gone === "frontier (쓸 수 없음)" && sent && b.shown() === "기본 (high)" && (await saved()).profile === null, { gone, 뒤: b.shown() });
  }
  {
    reset("frontier");
    settings({ frontier: { pool: ["codex:gpt-f"] } }, "frontier");
    const b = await boot({}, [D, T], T);
    check("이름으로 고정한 프로필이 지금 기본이어도 빈칸이 아니라 그 이름이다", b.shown() === "frontier", b.shown());
  }
  {
    reset("mid");
    setSessionModelOverride(C, T, "codex:gpt-direct", "command");
    const b = await boot({}, [D, T], T);
    const direct = b.shown();
    const sent = b.pick("mid"); // 저장된 프로필과 같은 이름 — 직접 지정을 풀려면 이 선택도 가야 한다
    await b.settle();
    check("★`/model` 직접 지정은 그 모델 이름으로 보이고, 프로필을 고르면 풀린다", direct === "codex:gpt-direct (직접 지정)" && sent && b.shown() === "mid" && (await saved()).direct === null, { direct, 뒤: b.shown() });
  }

  // ── ③ 대화를 열고 옮기면 바로 · 최근 목록 밖도 ─────────────────────────
  {
    reset("frontier");
    for (let i = 0; i < 100; i++) touch(`dashboard:n${i}`, now + i);
    touch(T, now - 1e6);
    const b = await boot({}, [D], D);
    const home0 = b.shown();
    b.dash.run(`window.openSessionByKey(${JSON.stringify(T)}, {label:"t"})`);
    const moving = b.shown();
    await b.settle();
    check("★최근 100개 밖의 대화를 열어도 바로 실제 값이다(그 사이엔 «확인 중» — 앞 대화의 값을 물려 보이지 않는다)", home0 === "기본 (high)" && moving === "확인 중…" && b.shown() === "frontier", { home0, moving, 뒤: b.shown() });
  }
  {
    reset("frontier");
    touch("dashboard:z", now - 500);
    const b = await boot({}, [D, T, "dashboard:z"], "dashboard:z");
    b.dash.run(`closeTab("dashboard:z")`);
    await b.settle();
    check("★보던 탭을 닫아 옮겨 가도 바로 그 대화의 값이다", b.dash.run("activeThreadKey") === T && b.shown() === "frontier", { 활성: b.dash.run("activeThreadKey"), 화면: b.shown() });
  }

  // ── ④ 늦은 조회·실패한 저장 ───────────────────────────────────────────
  {
    reset();
    const mode: Mode = {};
    const b = await boot(mode, [D, T], T);
    mode.hold = [];
    await b.settle(31_000); // 주기 조회가 «기본» 을 읽고 응답이 매달린다
    const held = mode.hold.splice(0);
    mode.hold = undefined;
    b.pick("frontier");
    await b.settle();
    const picked = b.shown();
    for (const ok of held) ok();
    await b.settle();
    check("★고르기 전에 떠난 조회가 늦게 와도 새 선택을 덮지 않는다", held.length === 1 && picked === "frontier" && b.shown() === "frontier", { 매달린조회: held.length, picked, 뒤: b.shown() });
  }
  {
    reset("frontier");
    const mode: Mode = {};
    const b = await boot(mode, [D, T], D); // 기본 대화를 보는 중
    mode.hold = [];
    b.dash.run(`switchToThread(${JSON.stringify(T)})`);
    await b.settle();
    const held = mode.hold.splice(0);
    mode.hold = undefined;
    b.dash.run(`switchToThread(${JSON.stringify(D)})`);
    await b.settle();
    for (const ok of held) ok();
    await b.settle();
    check("앞 대화의 늦은 응답이 지금 대화의 값이 되지 않는다", held.length === 1 && b.shown() === "기본 (high)", { 매달린조회: held.length, 화면: b.shown() });
  }
  {
    reset();
    const mode: Mode = { post: "applied-then-lost" };
    const b = await boot(mode, [D, T], T);
    b.pick("frontier");
    await b.settle();
    const lost = b.shown();
    mode.post = "fail";
    b.pick("mid");
    await b.settle();
    check("★저장 응답을 잃어도, 저장이 실패해도 서버의 실제 값을 다시 확인해 보여 준다", lost === "frontier" && b.shown() === "frontier" && b.errors.length === 0, { 응답유실: lost, 실패: b.shown(), 오류: b.errors });
  }

  // ── ⑤ 변경 로그 ───────────────────────────────────────────────────────
  {
    reset();
    await call(sett.handleSetSessionProfile, "/set-session-profile", { threadKey: T, profile: "frontier" });
    const dashboard = changes();
    await call(sett.handleSetSessionProfile, "/set-session-profile", { threadKey: T, profile: "frontier" });
    await call(sett.handleSetSessionProfile, "/set-session-profile", { threadKey: T, profile: "없음" });
    const same = changes();
    await handleModelRawCommand({ channel: "telegram", channelUserId: "u", threadKey: T, text: "", reply: async () => {} } as unknown as IncomingMessage, "codex:gpt-direct", C);
    const command = changes();
    clearSessionModelOverride(C, T, "rejected", "codex:other"); // 그 사이 바뀐 값은 안 지운다 → 로그도 없다
    const kept = changes();
    writeForkRecords({ channel: C, parentKey: T, childKey: "dashboard:child", throughTranscriptId: 0, throughChatId: 0, name: "가지" });
    const fork = changes();
    let rolledBack = false;
    try { writeForkRecords({ channel: C, parentKey: T, childKey: "dashboard:child", throughTranscriptId: 0, throughChatId: 0, name: "가지" }); } catch { rolledBack = true; }
    const failed = changes();
    deleteSession(C, T);
    const wiped = changes();
    check("★바뀔 때마다 한 줄 — 대화 id · 이전 → 이후 · 바꾼 길(대시보드·명령·가지·초기화)",
      dashboard.join("|") === `[session-model] default → profile:"frontier" via=dashboard session="${T}"` &&
        command.join("|") === `[session-model] profile:"frontier" → direct:"codex:gpt-direct"(profile:"frontier") via=command session="${T}"` &&
        fork.join("|") === `[session-model] default → direct:"codex:gpt-direct"(profile:"frontier") via=fork session="dashboard:child"` &&
        wiped.join("|") === `[session-model] direct:"codex:gpt-direct"(profile:"frontier") → profile:"frontier" via=reset session="${T}"`,
      { dashboard, command, fork, wiped });
    check("같은 값·거절·지우지 않은 정리·롤백된 가지는 남기지 않는다", same.length === 0 && kept.length === 0 && rolledBack && failed.length === 0, { same, kept, rolledBack, failed });
    setSessionModelOverride(C, "dashboard:x\n[session-model] 가짜", `codex:${"가".repeat(500)}`, "command");
    const odd = changes();
    check("이상한 id·긴 값도 한 줄이고 길이가 묶인다", odd.length === 1 && !odd[0]!.includes("\n") && odd[0]!.length < 400, odd);
  }
  {
    // 저장 자리가 한 곳인가 — 두 테이블에 쓰는 SQL 이 `store/sessions.ts` 밖에 생기면 로그를 건너뛰는 길이 생긴다.
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const files = ["src", "plugins", "bin", "packages"].flatMap((d) => (readdirSync(path.join(root, d), { recursive: true }) as string[])
      .filter((f) => /\.(ts|mjs|js)$/.test(f) && !f.includes("node_modules") && !f.replaceAll("\\", "/").includes("scripts/regression/")).map((f) => path.join(root, d, f)));
    const writers = files.filter((f) => { const s = readFileSync(f, "utf8"); return /session_model_(?:override|profile)\b/.test(s) && /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/.test(s); }).map((f) => path.relative(root, f).replaceAll("\\", "/"));
    check("두 테이블에 쓰는 파일은 store/sessions.ts 하나다", writers.join() === "src/store/sessions.ts" && files.length > 200, { writers, 본파일: files.length });
  }
} catch (e) {
  check("실행 중 예외 없음", false, e instanceof Error ? e.stack : String(e));
} finally {
  closeStore();
}
print("MODEL_SELECT_RESULT=" + JSON.stringify(out));
process.exit(0);
