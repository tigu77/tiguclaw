/**
 * 시작 전 확인 — 실행 파일·키체인·믿지 않는 폴더(띄우기 전), 과금 방식·로그인·우리 훅(띄워서 읽기). 하나라도 어긋나거나 **읽지 못하면** 시작하지 않는다.
 * 사용자의 `agy` 설정은 읽기만 한다(고치지 않는다).
 */
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { translate } from "../../../src/core/i18n.js";
import type { ExecutorFailure } from "../../../src/core/llm-runtime/executor-registry.js";
import { runOnce } from "./acp.js";
import { hookLoaded } from "./agents.js";

const win = process.platform === "win32";
export const refuse = (hint: string, detail = hint): ExecutorFailure => ({ ok: false, reason: "unavailable", detail, hint });

/** 데몬 사용자의 실제 홈 — `TIGUCLAW_HOME` 이나 임시 폴더를 넘기지 않는다. */
const userHome = (): string => os.homedir();

const runnable = (file: string): boolean => {
  try {
    accessSync(file, win ? constants.F_OK : constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};
/** 설정의 절대 경로 → `PATH` → 흔한 설치 자리. 작업 폴더에서는 찾지 않는다(상대 경로 항목은 건너뛴다). */
export const findAgy = (configured: unknown): string | undefined => {
  const set = typeof configured === "string" ? configured.trim() : "";
  if (set !== "") return path.isAbsolute(set) && runnable(set) ? set : undefined;
  const dirs = [
    ...(process.env.PATH ?? "").split(path.delimiter),
    ...(win
      ? [path.join(process.env.LOCALAPPDATA ?? path.join(userHome(), "AppData", "Local"), "agy", "bin")]
      : [path.join(userHome(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]),
  ];
  return dirs.filter((d) => path.isAbsolute(d)).map((d) => path.join(d, win ? "agy.exe" : "agy")).find(runnable);
};

const ENV_KEYS = [
  "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  // Linux 데스크톱 — 로그인할 브라우저와 토큰을 두는 키링(D-Bus)을 찾는 데 쓴다.
  ...(process.platform === "linux" ? ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP", "DBUS_SESSION_BUS_ADDRESS"] : []),
  ...(win ? ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)"] : []),
];
/** 자식에게 줄 환경 — 허용한 것만. API 키·Google Cloud 변수는 이 목록에 없어 넘어가지 않는다(구독이 아니라 키로 과금되는 것을 막는다). */
export const childEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.HOME = userHome();
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter((d) => d !== "");
  // `agy` 가 Mac 의 `security` 명령을 쓴다 — 데몬의 PATH 가 비어 있어도 찾게.
  env.PATH = [...dirs, ...(win ? [] : ["/usr/bin", "/bin"].filter((d) => !dirs.includes(d)))].join(path.delimiter);
  return env;
};

/**
 * 띄우기 **전에** 거르는 것들. ★Mac 에서 로그인 키체인이 없으면 `agy` 는 토큰을 쓰려다 «키체인을 찾을 수 없음» 창을 띄운다(실제로 떴다) — 파일이
 *  있는지만 보고 내용은 읽지 않는다.
 */
export const beforeSpawn = (o: { cwd: string; trustedCwd: boolean }): ExecutorFailure | undefined => {
  if (process.platform === "darwin" && !existsSync(path.join(userHome(), "Library", "Keychains", "login.keychain-db"))) {
    return refuse(translate("srv.agy.noKeychain"));
  }
  if (o.trustedCwd) return undefined;
  // `agy` 의 훅은 승인 없이 도는 명령이다 — 믿지 않는 폴더(와 그 git 루트까지)에 그 자리가 있으면 시작하지 않는다.
  let dir = o.cwd;
  try {
    dir = realpathSync(o.cwd);
  } catch {
    /* 없는 폴더면 아래 판정도 빈다 — 자식 기동이 실패로 알린다 */
  }
  const chain = [dir];
  for (let d = dir; !existsSync(path.join(d, ".git")); ) {
    const up = path.dirname(d);
    if (up === d) { chain.length = 1; break; } // git 저장소가 아니다 — 그 폴더만 본다.
    chain.push(up);
    d = up;
  }
  const bad = chain.some((d) => [".agents", ".agent", "_agents", "_agent"].some((n) => existsSync(path.join(d, n))));
  return bad ? refuse(translate("srv.agy.untrustedFolder")) : undefined;
};

export interface Agy {
  file: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}
const CHECK_TIMEOUT_MS = 30_000;
/** `key` = 안내 문구의 카탈로그 키(연결 화면은 그때의 언어로 다시 만든다). */
export type AccountProblem = ExecutorFailure & { key: string };
const problem = (key: string, detail: string = key, reason: "auth" | "unavailable" = "unavailable"): AccountProblem => ({ ok: false, reason, detail, hint: translate(key), key });

/**
 * 로그인했는가. ★**다른 `agy` 명령보다 먼저, 끝까지** 본다(`--version`·`update`·`login` 만 예외) — 로그아웃 상태의 `agy -p` 는 스스로
 * 구글 로그인 창을 열 수 있다(`runOnce` 의 표준 입력 설명). 그 창은 우리가 낸 로그인과 다른 시도라 거기서 받은 코드는 쓸 수 없다.
 * `onAccount` 는 통과했을 때 어느 계정인지(상대가 말한 줄 그대로) 받는다 — 저장·표시하지 말고 해시로만 쓴다.
 */
export const checkLogin = async (a: Agy, signal: AbortSignal, onAccount?: (line: string) => void): Promise<AccountProblem | undefined> => {
  const login = await runOnce({ ...a, args: ["login", "--status"], signal, timeoutMs: CHECK_TIMEOUT_MS });
  if (login.code !== null && login.code !== 0) return problem("srv.agy.signIn", "login --status: not signed in", "auth");
  if (login.code !== 0 || !/\(Google OAuth\)/i.test(login.out)) return problem("srv.agy.notGoogleLogin", login.err || "login --status: not Google OAuth");
  onAccount?.(login.out.trim());
  return undefined;
};

/**
 * 과금 방식 — `agy` 가 스스로 말하는 값(`이름<TAB>값`)만 믿는다. 빠진 줄이 있으면 «읽지 못함» 이다. `checkLogin` 이 통과한 뒤에만 부른다.
 * 크레딧(`useG1Credits`)과 승인 방식(`toolPermission`)은 보지 않는다 — 사용자가 정하는 값이다.
 */
export const checkPlan = async (a: Agy, signal: AbortSignal): Promise<AccountProblem | undefined> => {
  const config = await runOnce({ ...a, args: ["-p", "/config"], signal, timeoutMs: CHECK_TIMEOUT_MS });
  const values = new Map(config.out.split("\n").map((l) => l.replace(/\r$/, "").split("\t")).filter((c) => c.length >= 2).map((c) => [c[0]!.trim(), c.slice(1).join("\t").trim()]));
  const [provider, gcp] = ["modelProvider", "gcp"].map((k) => values.get(k));
  if (config.code !== 0 || provider === undefined || gcp === undefined) {
    return problem("srv.agy.configUnreadable", config.err || "agy -p /config: missing values");
  }
  // 설정하지 않은 `gcp`(객체)는 1.6.6 부터 글자 `null` 이다(그 전은 빈 값). `modelProvider` 는 문자열이라 여전히 빈 값이다.
  if (provider !== "" || (gcp !== "" && gcp !== "null")) return problem("srv.agy.notSubscription");
  return undefined;
};

/** 우리 훅이 실렸는가(`checkLogin` 이 통과한 뒤에만 부른다) — 확인하지 못하면 시작하지 않는다. 사용자의 승인 방식이 느슨해도 묻게 하는 것이 이 훅 하나다. */
export const checkHook = async (a: Agy, root: string, signal: AbortSignal): Promise<ExecutorFailure | undefined> => {
  const r = await runOnce({ ...a, args: ["--add-dir", root, "-p", "/hooks"], signal, timeoutMs: CHECK_TIMEOUT_MS });
  return r.code === 0 && hookLoaded(r.out) ? undefined : refuse(translate("srv.agy.hookNotLoaded"), `agy -p /hooks (${String(r.code)}): ${r.err || r.out.slice(0, 500)}`);
};

const MIN_VERSION = [1, 6, 2] as const;
/** 크레딧 설정을 ACP 가 지키는 첫 판이 1.6.2 다. */
export const versionOk = (v: unknown): boolean => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof v === "string" ? v : "");
  if (m === null) return false;
  for (let i = 0; i < 3; i += 1) {
    const d = Number(m[i + 1]) - MIN_VERSION[i]!;
    if (d !== 0) return d > 0;
  }
  return true;
};

/** `agy usage` 의 줄(`묶음<TAB>한도<TAB>남은 %<TAB>갱신 시각`). 못 읽었으면 undefined. 모델 호출이 아니다. `checkLogin` 이 통과한 뒤에만 부른다. */
export const readUsage = async (a: Agy, signal: AbortSignal): Promise<{ group: string; name: string; percent: number; resetAtMs?: number }[] | undefined> => {
  const r = await runOnce({ ...a, args: ["usage"], signal, timeoutMs: 15_000 });
  if (r.code !== 0) return undefined;
  return r.out.split("\n").map((l) => l.split("\t").map((c) => c.trim())).flatMap(([group, name, left, at]) => {
    const percent = /^(\d+(?:\.\d+)?)%$/.exec(left ?? "")?.[1];
    if (group === undefined || name === undefined || percent === undefined) return [];
    const resetAtMs = Date.parse(at ?? "");
    return [{ group, name, percent: Number(percent), ...(Number.isFinite(resetAtMs) ? { resetAtMs } : {}) }];
  });
};

/**
 * 요청이 실패했을 때 한 번 — 그 모델 묶음의 잔량이 0% 인 한도가 있으면 가장 늦은 갱신 시각(시각을 안 주면 `resetAtMs` 없음). 아니면 undefined.
 * 모델 호출이 아니다.
 */
export const exhausted = async (a: Agy, model: string, signal: AbortSignal): Promise<{ resetAtMs?: number } | undefined> => {
  const group = /^gemini/i.test(model) ? /^gemini models$/i : /^claude and gpt models$/i;
  if (await checkLogin(a, signal) !== undefined) return undefined; // 실패한 까닭이 로그아웃일 수 있다.
  const empty = (await readUsage(a, signal))?.filter((r) => group.test(r.group) && r.percent === 0) ?? [];
  if (empty.length === 0) return undefined;
  const times = empty.flatMap((r) => (r.resetAtMs === undefined ? [] : [r.resetAtMs]));
  return times.length > 0 ? { resetAtMs: Math.max(...times) } : {};
};
