// src/core/load-env.ts
/**
 * 설정(.env) 로더 — `<home>/.env` 우선, 없으면 `<cwd>/.env`(레포) 폴백.
 *
 * ★목적(2026-07-09): 설정을 **런타임 홈**에서 읽어 **공개 레포 checkout 을 안 건드림**.
 * 공개 레포를 clone 해 쓰되 `~/.tiguclaw/.env`(홈)에 설정 → `git pull` 깔끔, 레포 날려도
 * 설정 생존. 기존 설치(레포 루트 `.env`)는 폴백으로 그대로 동작(무중단 마이그레이션).
 *
 * 동작:
 *  - 홈 = `TIGUCLAW_HOME` env(있으면) / 없으면 `~/.tiguclaw` — daemon.ts·paths.ts 와 동일 규칙.
 *    (홈은 .env *전에* 알아야 하므로 환경변수/기본값에서만 온다. launchd 유닛이 TIGUCLAW_HOME 을
 *     EnvironmentVariables 로 주입하므로 데몬은 홈을 이미 안다.)
 *  - `<home>/.env` → `<cwd>/.env` 순서로 `process.loadEnvFile`. loadEnvFile 은 **이미 있는
 *    env 를 안 덮으므로**(측정 확인) 홈이 이김·레포는 홈이 안 채운 키만 보완·환경변수는 최우선.
 *  - 파일 부재/손상은 무시(never-throw) — 전부 환경변수로만 설정한 경우도 정상.
 *
 * 진입점은 이 모듈을 **가장 먼저** import 해야 한다(다른 모듈이 env 를 읽기 전에 로드).
 * `--env-file` 플래그 대신 이 프로그램적 로더를 쓴다(정적 플래그론 홈 경로 보간 불가·부재 시
 * Node --env-file 이 throw 하는 문제 회피).
 */
import os from "node:os";
import path from "node:path";
import { startHomeCredentialWatch } from "./credential-env.js";
import { settleLegacyPorts } from "./legacy-ports.js";

let loaded = false;

/**
 * `<home>/.env` 절대경로 — 홈 = `TIGUCLAW_HOME` env / 기본 `~/.tiguclaw`.
 * ★.env(시크릿)의 **유일한 정본 위치**. 읽기(load-env)·쓰기(init·codex OAuth refresh)가
 * 전부 이걸 공유해 **공개 레포 checkout 을 절대 안 건드린다**(레포엔 시크릿 안 씀).
 */
export const homeEnvPath = (): string =>
  path.join(
    process.env.TIGUCLAW_HOME?.trim() || path.join(os.homedir(), ".tiguclaw"),
    ".env",
  );

/**
 * **환경파일 로드를 끄는 프로세스 전용 스위치** (2026-09-23).
 *
 * ★자동 회귀 러너가 운영 홈 `.env`·레포 `.env` 를 읽고 있었다 — 러너가 이 모듈을 정적
 *  import 해서, 임시 홈을 잡기 **전에** 이 부작용이 돌았다(ESM 은 import 를 본문보다 먼저
 *  평가한다). 러너는 이 키를 `"1"` 로 세운 **뒤에** 제품 모듈을 동적 import 하고, 자식은
 *  env 상속으로 같은 스위치를 받는다.
 * ★`.env` 가 이 키를 켜거나 끌 수 없다 — 파일을 읽기 **전에** 프로세스 env 만 본다.
 *  정상 부팅(키 없음)의 동작은 그대로다.
 */
const DISABLE_ENV_FILE_KEY = "TIGUCLAW_DISABLE_ENV_FILE";

/** 홈 우선(레포 폴백)으로 .env 로드. 멱등 — 첫 호출만 실제 로드. */
export const loadHomeEnv = (): void => {
  if (loaded) return;
  loaded = true;

  // ★파일 접근 **전에** 끊는다 — 경로 계산도, `loadEnvFile` 시도도 하지 않는다.
  //  요약 줄은 남긴다: «왜 `.env` 가 안 먹었나» 가 로그만으로 보여야 한다.
  if (process.env[DISABLE_ENV_FILE_KEY] === "1") {
    envLoadSummary = `[env] env-file loading disabled (${DISABLE_ENV_FILE_KEY}=1) — using process environment only`;
    setImmediate(() => flushEnvLoadLog());
    return;
  }

  const homeEnv = homeEnvPath();
  const repoEnv = path.resolve(process.cwd(), ".env");

  const tryLoad = (file: string): boolean => {
    try {
      // Node 20.12+/22 — 이미 있는 env 는 안 덮음(환경변수·앞서 로드한 홈이 우선).
      (process as unknown as { loadEnvFile: (p: string) => void }).loadEnvFile(
        file,
      );
      return true;
    } catch {
      return false; // ENOENT·손상 — 무시.
    }
  };

  // ★**테스트 이음매 키는 .env 로 안 받는다** (2026-08-20 적대 검토 A2).
  //  `TIGUCLAW_SYSTEM_MD` 는 작동 헌법 정본을 갈아끼우는 이음매다(벤치의 헌법 변종 측정용).
  //  `paths.ts` 주석은 "프로세스 env 는 턴이 못 바꾸므로 자가 개헌이 봉인된다" 고 적었는데
  //  **그게 거짓이었다** — 홈은 비서가 자유롭게 쓰는 곳이고, 여기가 `<home>/.env` 를 부팅마다
  //  process.env 로 올리며, 재시작은 비서가 스스로 한다(`/update`·supervisor). 즉 비서가
  //  파일 한 줄을 써두면 다음 부팅부터 **자기 헌법을 영구히** 바꿀 수 있었다. 종전 홈 미러
  //  시절엔 매 부팅 덮어쓰기가 되돌렸는데, 미러를 없애면서 되돌리는 것도 같이 사라졌다.
  //  ★봉인은 소프트 강제가 아니라 여기서 닫는다 — .env 가 준 값만 걷어내고, 진짜 프로세스
  //   env(벤치가 in-process 로 심는 것·셸이 준 것)는 그대로 둔다.
  const seamBefore = process.env.TIGUCLAW_SYSTEM_MD;

  // 기본 포트를 옮긴 뒤(17010·17011) 기존 설치는 쓰던 포트를 지킨다 — 로드 **전에**(적은 줄이 아래 로드로 들어간다).
  settleLegacyPorts(path.dirname(homeEnv), repoEnv);
  const home_ok = tryLoad(homeEnv); // 홈 우선.
  // 인증 키는 재시작 없이 따라가게 **지금 본 값**을 기록한다(레포 폴백은 대상 아님 — 쓰는 곳이 홈이다).
  startHomeCredentialWatch(homeEnv);
  const repo_ok = homeEnv !== repoEnv ? tryLoad(repoEnv) : false; // 레포 폴백/보완.

  if (process.env.TIGUCLAW_SYSTEM_MD !== seamBefore) {
    console.warn(
      `[env] TIGUCLAW_SYSTEM_MD cannot be set from .env — ignoring it (the constitution comes only from the app's canonical copy). ` +
        `Value received: ${process.env.TIGUCLAW_SYSTEM_MD ?? ""}`,
    );
    if (seamBefore === undefined) delete process.env.TIGUCLAW_SYSTEM_MD;
    else process.env.TIGUCLAW_SYSTEM_MD = seamBefore;
  }

  const parts: string[] = [];
  if (home_ok) parts.push(`home(${homeEnv})`);
  if (repo_ok) parts.push(`repo-fallback(${repoEnv})`);
  envLoadSummary =
    parts.length > 0
      ? `[env] loaded ${parts.join(" + ")}`
      : `[env] no .env (${homeEnv} / ${repoEnv}) — using process environment only`;
  // ★즉시 찍지 않는다 (2026-08-01 A4b). 이 모듈은 **import 부작용**이라 진입점의
  //  `initFileLogging()` 보다 **먼저** 돈다 — 그래서 이 줄은 데몬 로그 파일에 영원히
  //  안 남았다(부팅 206회 중 0건, launchd.out 에만 373건). 하필 "어느 .env 를 쓰는가" 는
  //  409 봇 충돌 사고의 전제였고, 윈도우·회사 PC 는 launchd.out 자체가 없어 어디에도 안 남는다.
  //  로그가 1차 진단면이므로 **로깅이 준비된 뒤** 찍는다.
  //  setImmediate = 진입점이 명시 flush 를 안 하는 CLI·스크립트용 폴백. 데몬은
  //  initFileLogging 직후 명시 호출로 **결정적으로** 찍는다(top-level await 유무 무관).
  setImmediate(() => flushEnvLoadLog());
};

// 로드 요약 — flush 가 소비한다. (읽기 전용 export 는 두지 않는다: 소비처 0인 표면은
//  틀린 채로 늙는다. 필요해지면 그때 연다.)
let envLoadSummary: string | null = null;

let envLogFlushed = false;
let envLogInFile = false;
/**
 * env 로드 요약을 **한 번만** 찍는다. 진입점이 로깅을 켠 직후 파일 전용 쓰기(`logToFileOnly`)를 넘겨 부르면
 * 데몬 로그 파일에 남는다. 멱등 — 명시 호출과 setImmediate 폴백이 겹쳐도 콘솔·파일 각각 한 줄이다.
 * ★폴백이 먼저 콘솔로만 냈으면(로거 설치 전) 파일에만 보충한다 (2026-12-09 집 Windows 실측: 데몬의 모듈
 *  그래프가 비동기 import 를 기다리는 동안 폴백이 먼저 돌아 stdout 1줄·로그 파일 0줄). 순서에 기대지 않는다.
 *  로깅을 켠 **직후**(사이에 await 없이) 불러야 한다 — 그 사이 폴백이 미러로 파일에 쓰면 두 줄이 된다.
 */
export const flushEnvLoadLog = (toLogFile?: (line: string) => void): void => {
  if (envLoadSummary === null) return;
  if (!envLogFlushed) {
    envLogFlushed = true;
    envLogInFile = toLogFile !== undefined; // 로깅을 켠 뒤의 명시 호출 — 콘솔 미러가 파일에도 쓴다
    console.log(envLoadSummary);
  } else if (toLogFile !== undefined && !envLogInFile) {
    envLogInFile = true;
    toLogFile(envLoadSummary);
  }
};

// 부작용 실행 — 진입점이 `import "./core/load-env.js"` 를 **가장 먼저** 두면 이 시점에 로드된다
// (dotenv/config 패턴). 멱등이라 여러 번 import 돼도 1회만.
// Load synchronously before any await: sibling static imports can capture env constants
// while an async dependency is suspended. The fallback log uses setImmediate so it waits
// for the entrypoint to initialise file logging despite this module's async evaluation.
loadHomeEnv();
// Runtime asset, outside rootDir=src. The build copies bin/; non-Windows needs no asset.
const windowsTools = process.platform === "win32"
  ? await import(new URL("../../bin/windows-tools.mjs", import.meta.url).href) as { applyWindowsTools: () => void }
  : undefined;
// Direct npm scripts also need PortableGit/Bash; apply after explicit home settings.
windowsTools?.applyWindowsTools();
