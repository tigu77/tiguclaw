/**
 * 회귀: **설정·활동·첨부·인증·채팅 라우트의 예상 밖 오류 이 예외 원문을 싣지 않는다** (2026-11-28, CodeQL #28
 *  `js/stack-trace-exposure`, 출시 `3b8f3256`).
 *
 * ★사고 부류: 라우트가 잡은 예외의 `e.message`/`String(e)` 를 그대로 `{ error }` 에 담아, 파일 경로·스택이
 *  섞인 원문이 응답으로 나갔다. 격리 재현: 첫 응답 쓰기에 합성 예외(가짜 경로)를 던지면 17곳 모두 그 경로를 돌려줬다.
 * ★지키는 것(보존 계약): 같은 입력의 정상 200 · 입력 오류 400 의 기존 문구 · 권한 거부 403/404 ·
 *  깨진 설정 파일 위 쓰기 거부 안내(사용자에게 전할 문장으로 설계됨) · 잘못된 퍼센트 인코딩의 «URI malformed».
 *
 * 등급: **동작** — 자식 프로세스가 빈 전용 홈(`TIGUCLAW_HOME`·`HOME`·`TMPDIR`·cwd)에서 핸들러를 실제로 부른다.
 *  홈을 이 프로세스에서 바꾸면 `getPaths()` 메모이즈 때문에 스위트 순서에 따라 갈린다.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { spawnProbe } from "./_probe-helpers.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

interface Captured { status: number | null; body: string; writes: number; escaped?: string }
interface Probe {
  mark: string;
  profile: string;
  moduleName: string;
  settingsFile: string;
  normal: Record<string, Captured>;
  injected: Record<string, Captured>;
  input: Record<string, Captured>;
  corrupt: Captured;
  edge: Record<string, Captured>;
  expected: { malformed: string; large: string; empty: string; cap: string; save: string };
}

/** 자식이 부르는 라우트 수 — 줄면 그물이 조용히 작아진 것이다. */
const ROUTE_CASES = 19;
const FIXED = JSON.stringify({ error: "internal error" });

const errorOf = (c: Captured | undefined): unknown => {
  try {
    return (JSON.parse(c?.body ?? "") as { error?: unknown }).error;
  } catch {
    return undefined;
  }
};

export const check: RegressionCheck = {
  name: "http-error-no-internal-detail",
  guards:
    "설정·활동·첨부·인증·채팅 라우트가 잡은 예상 밖 예외의 원문(파일 경로·스택)을 응답 본문에 그대로 싣던 것(CodeQL #28, 3b8f3256) — 정상 응답·입력 오류 안내·권한 거부·깨진 설정 파일 안내는 그대로",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const tmp = mkdtempSync(path.join(os.tmpdir(), "tgc-a28-"));
    let p: Probe | undefined;
    let stderr = "";
    const refused: Array<{ name: string; code: number | null; trace: boolean }> = [];
    /** Windows 에서 못 만든 심볼릭 링크(경우 이름 + 오류 코드) — 그 경우만 빼고 상세에 밝힌다. */
    const linkSkipped: string[] = [];
    try {
      // 검사 루트 `root/` 와 **이름 앞부분이 같은 형제** `root-sibling/` — 접두사 비교가 아니라 경로 경계로 가르는지까지 본다.
      const root = path.join(tmp, "root");
      const sibling = path.join(tmp, "root-sibling");
      for (const d of ["home", "uhome", "tmp", "cwd"]) mkdirSync(path.join(root, d), { recursive: true });
      for (const d of ["home", "cwd"]) mkdirSync(path.join(sibling, d), { recursive: true });
      // 홈은 루트 안인데 설정 파일이 루트 밖을 가리키는 심볼릭 링크(대상 있음 · 대상 없음) — 환경변수만 보면 통과한다.
      const linkHome = path.join(root, "home-link");
      const dangleHome = path.join(root, "home-dangle");
      const outside = path.join(sibling, "outside-settings.json");
      const dangleTarget = path.join(sibling, "not-yet-settings.json");
      mkdirSync(linkHome);
      mkdirSync(dangleHome);
      writeFileSync(outside, "OUTSIDE", "utf8");
      const link = (name: string, target: string, at: string): boolean => {
        try {
          symlinkSync(target, at);
          return true;
        } catch (e) {
          if (process.platform !== "win32") throw e;
          linkSkipped.push(`${name} ${(e as NodeJS.ErrnoException).code ?? "unknown"}`); // 권한 없이는 링크를 못 만들 수 있다.
          return false;
        }
      };
      const linkCases: Array<[string, string, string]> = [
        ["밖을 가리키는 설정 링크", linkHome, outside],
        ["대상 없는 설정 링크", dangleHome, dangleTarget],
      ];
      const madeLinks = linkCases.filter(([name, home, target]) => link(name, target, path.join(home, "settings.json")));
      // cwd 의 옛 `./data` — 저장소가 옮기고 원본을 지우는 자리다.
      const legacyCwd = path.join(root, "cwd-legacy");
      const legacyDb = path.join(legacyCwd, "data", "tiguclaw.db");
      mkdirSync(path.dirname(legacyDb), { recursive: true });
      writeFileSync(legacyDb, "LEGACY", "utf8");
      const child = path.join(REPO, "src/scripts/regression/_http-error-no-internal-detail-child.ts");
      // 셸이 물려준 `DATA_DIR` 은 걷는다 — 정상 실행과 각 거절 경우가 서로 독립인 이유를 갖게.
      const { DATA_DIR: _inheritedDataDir, ...baseEnv } = process.env;
      void _inheritedDataDir;
      const env: NodeJS.ProcessEnv = {
        ...baseEnv,
        TIGUCLAW_HOME: path.join(root, "home"),
        HOME: path.join(root, "uhome"),
        TMPDIR: path.join(root, "tmp"),
        TIGUCLAW_DISABLE_ENV_FILE: "1",
      };
      const wrote = (home: string): boolean => existsSync(path.join(home, "settings.json")) || existsSync(path.join(home, "data"));
      /** 지금까지 어느 자리에든 쓴 흔적이 있는가(누적 — 상세의 «흔적» 은 «이 경우 직후 흔적이 있다» 는 뜻). */
      const traced = (): boolean =>
        wrote(path.join(root, "home")) || wrote(path.join(sibling, "home")) || existsSync(path.join(sibling, "data")) ||
        existsSync(path.join(linkHome, "data")) || readFileSync(outside, "utf8") !== "OUTSIDE" ||
        existsSync(path.join(dangleHome, "data")) || existsSync(dangleTarget) ||
        !existsSync(legacyDb) || readFileSync(legacyDb, "utf8") !== "LEGACY";
      // 설정 덮어쓰기·저장소/첨부 폴더 생성을 하는 자식이다 — 루트를 안 주거나(= 단독 실행) 홈·HOME·TMPDIR·`DATA_DIR`·cwd·
      //  설정 파일 실경로가 루트 밖이거나 cwd 에 옛 data 가 있으면 아무것도 안 쓰고 끝나야 한다. 정상 실행 **전에** 각각 잰다.
      const { HTTP_PROBE_ROOT: _drop, ...noRoot } = env;
      void _drop;
      const inRoot = { ...env, HTTP_PROBE_ROOT: root };
      const cwd = path.join(root, "cwd");
      const cases: Array<[string, NodeJS.ProcessEnv, string]> = [
        ["루트 없음", noRoot, cwd],
        ["형제 홈", { ...inRoot, TIGUCLAW_HOME: path.join(sibling, "home") }, cwd],
        ["HOME 만 밖", { ...inRoot, HOME: path.join(sibling, "uhome") }, cwd],
        ["TMPDIR 만 밖", { ...inRoot, TMPDIR: path.join(sibling, "tmp") }, cwd],
        ["형제 DATA_DIR", { ...inRoot, DATA_DIR: path.join(sibling, "data") }, cwd],
        ["형제 cwd", inRoot, path.join(sibling, "cwd")],
        ["cwd 의 옛 data", inRoot, legacyCwd],
        ...madeLinks.map(([name, home]): [string, NodeJS.ProcessEnv, string] => [name, { ...inRoot, TIGUCLAW_HOME: home }, cwd]),
      ];
      for (const [name, e, at] of cases) {
        const r0 = spawnProbe(REPO, [child], { cwd: at, env: e, timeout: 120_000 });
        refused.push({ name, code: r0.status, trace: traced() });
      }
      const r = spawnProbe(REPO, [child], { cwd: path.join(root, "cwd"), env: { ...env, HTTP_PROBE_ROOT: root }, timeout: 120_000 });
      stderr = `${r.stderr ?? ""}` + (r.stdout ?? "").split("\n").filter((l) => !l.startsWith("__J__")).join("\n");
      const line = `${r.stdout ?? ""}`.split("\n").find((l) => l.startsWith("__J__"));
      p = line === undefined ? undefined : (JSON.parse(line.slice(5)) as Probe);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    out.push(
      assert(
        "★프로브가 실제로 돌았다(0이면 아래는 미검사다)",
        p !== undefined && Object.keys(p.normal).length === ROUTE_CASES && Object.keys(p.injected).length === ROUTE_CASES + 1,
        p === undefined ? `★실패 — ${stderr.slice(-220)}` : `라우트 ${Object.keys(p.normal).length}/${ROUTE_CASES} · 주입 ${Object.keys(p.injected).length}/${ROUTE_CASES + 1}`,
      ),
    );
    out.push(
      assert(
        "★자식은 임시 루트가 없거나(단독 실행) 홈·HOME·TMPDIR·DATA_DIR·cwd·설정 파일 실경로가 루트 밖(이름이 비슷한 형제 폴더)이거나 cwd 에 옛 data 가 있으면 종료 2 — 검사한 홈·형제 자리에 settings.json·data 가 남지 않고 링크 대상·옛 data 도 그대로다(사용자 홈 보호)",
        refused.length === 9 - linkSkipped.length && refused.every((x) => x.code === 2 && !x.trace),
        refused.map((x) => `${x.name} 종료 ${String(x.code)}·흔적=${String(x.trace)}`).join(" · ") +
          (linkSkipped.length > 0 ? ` · 미검사(심볼릭 링크 생성 불가): ${linkSkipped.join(", ")}` : ""),
      ),
    );
    if (p === undefined) return out;
    const { edge, expected } = p;
    const exact = (key: string, status: number, body: object): boolean =>
      edge[key]?.status === status && edge[key].writes === 1 && edge[key].body === JSON.stringify(body);
    const accepted = { error: "internal error", accepted: true };
    out.push(
      assert("인증 시작·마무리 예외는 200 + ok:false, 각자의 고정 필드",
        exact("begin", 200, { ok: false, error: "internal error" }) && exact("finish", 200, { ok: false, message: "internal error" }), edge),
      assert("공급자 안내와 빈 값 안내는 그대로",
        exact("plan", 200, { ok: true, provider: "probe-login", plan: { summary: "probe plan" }, canFinish: true }) &&
        exact("guidance", 200, { ok: false, message: "probe guidance", authenticated: null, credential: null }) &&
        exact("empty", 200, { ok: false, message: expected.empty }), edge),
      assert("수락 전 본문·첨부 I/O 실패는 400 고정 안내, 채널 미기동은 503",
        exact("body", 400, { error: "invalid body: internal error" }) && exact("save", 400, { error: expected.save }) &&
        exact("stopped", 503, { error: "channel not started" }), edge),
      assert("첨부 개수·잘못된 JSON·크기 초과 안내",
        exact("cap", 400, { error: expected.cap }) && exact("malformed", 400, { error: expected.malformed }) &&
        exact("large", 413, { error: expected.large }), edge),
      assert("수락 뒤 예외는 500 accepted, 실제 시한만 504 running",
        exact("accepted", 500, accepted) && exact("rejectedTimeout", 500, accepted) &&
        exact("timeout", 504, { error: "timeout", accepted: true, running: true }), edge),
    );
    const names = Object.keys(p.normal);

    const notOk = names.filter((n) => p!.normal[n]?.status !== 200 || p!.normal[n]?.escaped !== undefined);
    out.push(
      assert(
        "★같은 입력의 정상 응답은 그대로 200 이다(합성 예외가 닿는 자리가 성공 쓰기라는 전제)",
        notOk.length === 0,
        notOk.length === 0 ? `${names.length}곳 200` : notOk.map((n) => `${n}=${String(p!.normal[n]?.status)}${p!.normal[n]?.escaped ?? ""}`).join(" · "),
      ),
    );

    const attachment = p.normal.attachments;
    out.push(
      assert(
        "첨부 다운로드는 200 헤더뿐 아니라 파일 본문도 그대로 전달한다",
        attachment?.status === 200 && attachment.body === "probe",
        `status=${String(attachment?.status)} · body bytes=${Buffer.byteLength(attachment?.body ?? "")}`,
      ),
    );

    // 주입 = 라우트마다 일반 Error 하나 + 첨부 응답 쓰기 단계의 `URIError` 하나(«URI malformed» 보존이 디코딩 자리에만 걸리는지).
    const leaked = Object.keys(p.injected).filter((n) => p!.injected[n]?.status !== 500 || p!.injected[n]?.body !== FIXED);
    out.push(
      assert(
        "★★예상 밖 예외는 500 + 고정 문구 `internal error` 만 — 원문(경로·스택)을 싣지 않는다",
        leaked.length === 0,
        leaked.length === 0
          ? `${Object.keys(p.injected).length}건 ${FIXED}`
          : leaked.map((n) => `${n}=${String(p!.injected[n]?.status)} ${(p!.injected[n]?.body ?? "").includes(p!.mark) ? "원문 노출" : (p!.injected[n]?.body ?? "").slice(0, 40)}`).join(" · "),
      ),
    );
    out.push(
      assert(
        "★로그에도 원문을 남기지 않는다(최상위 catch 와 같이 이름만)",
        !stderr.includes("SYNTH-SECRET") && stderr.includes("http-bridge: /set-suggestion failed (Error)"),
        stderr.includes("SYNTH-SECRET") ? "로그에 합성 경로 노출" : `이름만 기록=${String(stderr.includes("failed (Error)"))}`,
      ),
    );

    const i = p.input;
    const inputOk: Array<[string, boolean]> = [
      ["badBody", i.badBody?.status === 400 && String(errorOf(i.badBody)).startsWith("invalid body: ")],
      ["suggestionType", i.suggestionType?.status === 400 && errorOf(i.suggestionType) === "enabled(boolean) required"],
      ["memoryCapRange", i.memoryCapRange?.status === 400 && errorOf(i.memoryCapRange) === "bytes must be 0 (off) or 4096~524288"],
      ["unknownProfile", i.unknownProfile?.status === 400 && String(errorOf(i.unknownProfile)).includes("no-such-profile-probe") && (i.unknownProfile?.body ?? "").includes(`"available":["${p.profile}"]`)],
      ["unknownTheme", i.unknownTheme?.status === 400 && String(errorOf(i.unknownTheme)).includes("no-such-theme-probe")],
      ["unknownSessionProfile", i.unknownSessionProfile?.status === 400 && String(errorOf(i.unknownSessionProfile)).includes("no-such-profile-probe")],
      ["unknownModule", i.unknownModule?.status === 400 && String(errorOf(i.unknownModule)).includes("no-such-module-probe") && (i.unknownModule?.body ?? "").includes(`"${p.moduleName}"`)],
      ["malformedUri", i.malformedUri?.status === 500 && errorOf(i.malformedUri) === "URI malformed"],
    ];
    const inputBad = inputOk.filter(([, ok]) => !ok).map(([n]) => `${n}=${String(i[n]?.status)} ${(i[n]?.body ?? "").slice(0, 60)}`);
    out.push(
      assert(
        "★잘못된 입력의 기존 안내는 그대로다(400 문구·사용 가능 목록 · 잘못된 퍼센트 인코딩 «URI malformed»)",
        inputBad.length === 0,
        inputBad.length === 0 ? `${inputOk.length}종 유지` : inputBad.join(" · "),
      ),
    );
    out.push(
      assert(
        "★권한·존재 응답은 그대로다(첨부 밖 경로 403 forbidden · 없는 파일 404 not found)",
        i.traversal?.status === 403 && errorOf(i.traversal) === "forbidden" && i.missingFile?.status === 404 && errorOf(i.missingFile) === "not found",
        `traversal=${String(i.traversal?.status)} ${String(errorOf(i.traversal))} · missing=${String(i.missingFile?.status)} ${String(errorOf(i.missingFile))}`,
      ),
    );
    const corruptMsg = String(errorOf(p.corrupt));
    out.push(
      assert(
        "★깨진 설정 파일 위 쓰기 거부는 설계된 안내 문장을 그대로 전한다(고칠 파일을 알아야 한다)",
        p.corrupt.status === 500 && corruptMsg.startsWith("설정 파일을 읽을 수 없어 쓰기를 멈췄습니다") && corruptMsg.includes(p.settingsFile),
        `${String(p.corrupt.status)} ${corruptMsg.slice(0, 40)}`,
      ),
    );
    return out;
  },
};
