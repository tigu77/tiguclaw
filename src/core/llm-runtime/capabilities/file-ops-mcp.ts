/**
 * 영역 A V5.5+V5.6+V5.7+V5.9 + β — file-ops MCP server (in-process, codex 어댑터 전용).
 *
 * 진실 소스:
 *  - V5.5 (Read/Glob/Grep): `docs/decisions/2026-05-23-region-a-v55-codex-file-ops.md`
 *  - V5.6 (Write/Edit): 본 코드 + 라이브 검증 — 메인 ADR 후속 작성.
 *  - V5.7 (Bash): `docs/decisions/2026-05-23-region-a-v57-codex-bash.md`
 *  - V5.9 (WebFetch): `docs/decisions/2026-05-23-region-a-v59-codex-webfetch.md`
 *  - V7.8 (invoke_skill 분리): `skill-registry.skillInvokeMcpServer` 단일 정의로
 *    통일 — file-ops 는 파일·셸·웹 본연만 (정의 2곳 중복 부채 해소).
 *  - β (2026-05-25, 파일 접근 모델): `_workspace/beta_fileaccess_build_plan.md`.
 *    하드 기술 벽 제거 + cwd=home + LLM parity + prompt-gated 보안.
 *  - P3-3b (2026-07-07, 프로젝트 cwd parity): `docs/decisions/2026-07-06-projects-feature.md` §3b.
 *    팩토리에 baseCwd 주입 — 상대경로 기준점을 home 고정이 아니라 **턴 cwd**(프로젝트)로.
 *    codex 를 claude(SDK builtin options.cwd 반영)와 대칭화 → #2 어댑터 parity 회복.
 *    벽 아님(절대경로 무변) — 바뀌는 건 상대경로 기준점뿐. 미주입 시 home(회귀 0).
 *
 * β 보안 모델 (사용자 확정 2026-05-25 — 하드 벽 제거 승인):
 *  - **기술 벽 없음.** SYSTEM.md §1 "기술적 차단(canUseTool·hook·validator) 박지 X.
 *    가드는 sysprompt·룰 차원" 정합. 기존 `ensureInsideCwd` throw 는 그 §1 을 위반한
 *    anomaly 였고 β 가 제거 = 헌법 복귀. claude 어댑터(bypassPermissions, 가드 0)와
 *    이미 무벽이던 것과 대칭화 (LLM parity).
 *  - 경로 해소: 상대경로는 `baseCwd`(미주입 시 `getPaths().home`) 기준 절대화, 절대경로는
 *    그대로 허용 (home/프로젝트 밖도 거부 0 = 만능 비서). symlink escape 가드 제거.
 *  - 유일 보안 가드 = **prompt 레벨** (SYSTEM.md §1 사전승인·확인트리거 +
 *    `_shared-sysprompt.ts` 위험-경로 명시). 자격증명·시스템·자기 코어·DB·home 밖
 *    R/W 는 비서가 실행 전 사용자 확인 (prompt-gated).
 *
 * 정책 게이트 (사용자 결정 고정):
 *  - codex 어댑터에만 등록. claude 어댑터는 SDK builtin Read/Glob/Grep/Write/Edit/Bash/WebFetch 그대로 사용 (회귀 0).
 *  - V5.5 = 읽기 전용 3 종 (Read / Glob / Grep).
 *  - V5.6 = 쓰기 2 종 (Write / Edit).
 *  - V5.7 = Bash 1 종.
 *  - V5.9 = WebFetch 1 종.
 *  - `createSdkMcpServer` + `tool` (memoryMcpServer 패턴 답습) — 별 프로세스 0,
 *    schema 자연 노출, `_mcp-bridge.ts` 의 `adaptClaudeMcpServer` 그대로 회수.
 *
 * 동작 가드 (벽 아닌 — UX·payload 보호):
 *  - 경로 해소: 상대경로 → baseCwd 기준, 절대경로 → 그대로 (검증·throw 0).
 *  - Read: 디폴트 limit 2000 라인 (Claude Code Read 도구 동등).
 *  - Glob/Grep: base 미지정 시 baseCwd(턴 cwd 또는 home).
 *  - Write: 디렉터리 부재 시 `fs.mkdir({recursive:true})` 자동 생성.
 *  - Edit: `old_string` 0/다수 매칭 시 명확 에러 (`replace_all=false` 디폴트).
 *  - Bash: `execFile(SHELL.bin, SHELL.argsFor(cmd), {cwd: baseCwd, timeout, maxBuffer})`
 *    — `detectShell()`(runtime-env.ts) 단일 소스. unix="sh -c", win32="cmd /c"
 *    (env 블록의 Shell 힌트와 동일 함수 — 계약 `env-awareness_architect_contract.md`).
 *    timeout 디폴트 120s / max 600s (초과 시 clamp). maxBuffer 1MB (stdout/stderr 각).
 *    초과 시 truncate marker 박음. `DISALLOWED_TOOLS` pre-check (현재 빈 배열, 정책 진실 소스 1개 박기).
 *  - 위험 명령·위험 경로 차단은 *LLM 측 정책* (sysprompt prompt-gated). MCP server
 *    본체는 DISALLOWED_TOOLS/DISALLOWED_URLS 만 차단 (정책 진실 소스 hook) — 경로 벽 0.
 */
import type { ActivityRead } from "../types.js";
import { READ_RESULT_META } from "../adapters/_mcp-content.js";
import { coreMcpServer } from "./_core-server.js";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { findRipgrep, forgetRipgrep, rgBinName } from "../../ripgrep.js";
import path from "node:path";
import { withFileMutation } from "./_file-mutation.js";
import { readTextRange } from "./read-text-range.js";
import { promisify } from "node:util";
import { z } from "zod";
import {
  tool,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import { DISALLOWED_TOOLS, DISALLOWED_URLS } from "../../../auth/permissions.js";
import { getPaths } from "../../paths.js";
import { loadWebSearchConfig } from "../../settings.js";
import { detectShell, shellSpawnOptions } from "../../runtime-env.js";
import { createShellOutputDecoder, type ShellOutputDecoder } from "../../shell-output-decoder.js";
import { getEventBus } from "../../eventbus.js";
import { toolSlowWarnMs } from "../tool-watchdog.js";
// 셸의 원 세션 환원 — 매니저·서브가 띄운 셸은 threadKey 가 잡 좌표(worker:/agent:)라 세션 키가
// 아니다. 잡 레지스트리를 보는 코어가 환원해서 관측면에 실어 준다(대시보드 추측 제거).
import { resolveOwnerThreadKey } from "../../worker-jobs.js";
import { isJobSide, isNoticeDelivery } from "../../steering.js";
import { buildChildEnv } from "../../external-mcp.js";
import {
  insertBgShell as insertBgShellDb,
  markBgShellStatus as markBgShellStatusDb,
  updateBgShellStartedLabel as updateBgShellStartedLabelDb,
  listRunningBgShells as listRunningBgShellsDb,
  pruneTerminalBgShells as pruneTerminalBgShellsDb,
  type BgShellStatus,
} from "../../../store/bg-shells.js";

const execFileP = promisify(execFile);

/**
 * rg 결과 받기 — 매칭 없음(1)은 빈 결과, **출력 상한에 걸리면 받은 데까지** 준다 (2026-10-09 적대 검토).
 * ★종전엔 상한을 넘으면 통째로 오류였다 — `head_limit:5` 를 줘도 매칭이 12MB 면 «maxBuffer 초과» 하나만 돌아왔다.
 *  잘린 마지막 줄은 버리고, `overflowed` 로 «더 있다» 를 알린다(조용히 자르면 모델이 그게 전부로 읽는다).
 */
const rgCollect = async (
  args: string[],
  maxBuffer: number,
  // ★취소 신호 (2026-10-29) — 턴/요청 취소가 **실행 중인 rg 직접 자식**까지 끝내게 한다(종전엔 안 넘겨 rg 가 끝까지 돌았다).
  //  abort 시 execFile 이 자식에 SIGTERM 을 보내고 AbortError 로 거부한다 — 판정은 호출부가 신호 상태로 한다.
  signal?: AbortSignal,
): Promise<{ stdout: string; overflowed: boolean }> => {
  try {
    const { stdout } = await execFileP(rgPath(), args, { maxBuffer, ...(signal !== undefined ? { signal } : {}) });
    return { stdout, overflowed: false };
  } catch (e) {
    const err = e as { stdout?: string; code?: number | string };
    if (err.code === 1) return { stdout: "", overflowed: false };
    if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && typeof err.stdout === "string") {
      const cut = err.stdout.lastIndexOf("\n");
      return { stdout: cut < 0 ? "" : err.stdout.slice(0, cut), overflowed: true };
    }
    throw e;
  }
};

// 셸 선택 — env 블록(runtime-env.ts formatEnvContext)의 Shell 힌트와 단일 소스
// (계약 §0 핵심통찰: 모델이 뱉는 문법 = 도구가 실행하는 셸 = 항상 일치). 모듈 로드
// 1회 호출(불변) — RG_PATH 패턴과 동형. unix 는 {bin:"sh", argsFor:["-c",cmd]} 라
// 아래 fg/bg 배선이 기존 하드코딩과 인자 바이트 동일(회귀 0).
const SHELL = detectShell();

// ─── ripgrep 해소 ────────────────────────────────────────────────────────
// ★해소도 기억도 **`core/ripgrep.ts` 가 전부 소유한다** (2026-08-09 적대 검토 4R).
//  종전엔 여기에도 memo(`rgResolved`)가 있었는데, **층이 둘이면 위층에 캐시를 얹는 것만으로
//  아래층 검사가 통째로 무의미해진다**(실제 변이가 그렇게 통과했다: ENOENT 뒤 "없는 게
//  확인됐으니 재탐색 생략" 이라는 그럴듯한 최적화 한 줄). 소유자를 하나로 두면 그 층이 없다.
//  비용: 캐시 적중은 Set 조회 + `existsSync` 한 번(실측 0.21ms/호출) — 무시 가능.
const rgPath = (): string => findRipgrep(getPaths().home) ?? rgBinName();

const okText = (
  text: string,
): { content: Array<{ type: "text"; text: string }> } => ({
  content: [{ type: "text", text }],
});

const errText = (
  msg: string,
): { content: Array<{ type: "text"; text: string }> } => ({
  content: [{ type: "text", text: `Error: ${msg}` }],
});

// ─── 공용 상수 ───────────────────────────────────────────────────────────
const DEFAULT_READ_LIMIT = 2000;
const READ_BODY_HARD_CAP = 1_000_000; // 1MB — payload 폭주 방어.
/** `.ipynb` 는 JSON 전체 파싱이 필요해 통째로 올린다 — 이보다 크면 올리지 않고 말한다. */
const MAX_NOTEBOOK_BYTES = 64 * 1024 * 1024;
/** 비전 채널로 인라인할 이미지 최대 크기. 넘으면 읽지 않고 사실을 말한다. */
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
/**
 * **매직 바이트로** 이미지를 판정한다 (2026-08-01).
 *
 * ★확장자가 아니라 내용으로 보는 이유: 확장자는 이름 열거고 틀릴 수 있다. 우리가 답을
 *  바꾸는 근거는 "이 바이트가 이미지인가" 지 "이름이 .jpg 로 끝나는가" 가 아니다.
 */
const sniffImageMime = (head: Buffer): string | null => {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "image/jpeg";
  }
  if (head.length >= 8 && head.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") {
    return "image/png";
  }
  if (head.length >= 6 && head.subarray(0, 6).toString("latin1").startsWith("GIF8")) {
    return "image/gif";
  }
  if (
    head.length >= 12 &&
    head.subarray(0, 4).toString("latin1") === "RIFF" &&
    head.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
};
/**
 * **텍스트가 아닌가**를 내용으로 판정한다 (2026-08-10).
 *
 * ★왜 필요한가: 이미지 분기를 뺀 나머지는 전부 `readFile(utf8)` 이었다. APK·실행파일·
 *  zip·폰트 무엇이든 **깨진 글자 덩어리를 "성공"으로** 돌려줬다. 그게 이 레포가 이미
 *  한 번 크게 데인 모양이다 — 2026-08-01 JPEG 사고 주석이 바로 위에 있다("모델은 판독
 *  불가라 답하는데 호출한 앱은 정상 응답으로 받아 캐시에 저장했다 — 사흘간 캐시 오염").
 *  그때는 **이미지만** 고쳤고 나머지 바이너리는 구멍이 그대로였다.
 *
 * ★문제는 "못 다룬다" 가 아니라 **"막혔다는 걸 모른다"** 다. Bash 라는 만능 우회로가
 *  있어서 능력은 충분한데, 판독 실패가 실패로 보고되지 않으면 그 우회로로 갈 계기가
 *  안 생긴다. 그래서 여기서 하는 일은 **사실을 말하는 것**이 전부다.
 *
 * 판정 = ①NUL 바이트가 있으면 텍스트가 아니다(UTF-8 텍스트엔 안 나온다) ②U+FFFD
 *  (디코딩 실패 대체문자) 비율이 높으면 아니다. 확장자는 보지 않는다 — 위 sniffImage 와
 *  같은 이유다(우리가 답을 바꾸는 근거는 내용이지 이름이 아니다).
 */
const BINARY_SNIFF_BYTES = 8192;
const BINARY_REPLACEMENT_RATIO = 0.1;
export const looksBinary = (head: Buffer): boolean => {
  if (head.length === 0) return false; // 빈 파일은 텍스트로 본다(기존 동작).
  if (head.includes(0)) return true;
  const decoded = head.toString("utf8");
  if (decoded.length === 0) return false;
  let bad = 0;
  for (const ch of decoded) if (ch === "\uFFFD") bad += 1;
  return bad / decoded.length > BINARY_REPLACEMENT_RATIO;
};

/** 사람이 읽는 크기 — 진단 수치는 항상 같이 남긴다. */
const humanBytes = (n: number): string =>
  n >= 1024 * 1024
    ? `${(n / 1024 / 1024).toFixed(1)}MB`
    : n >= 1024
      ? `${Math.round(n / 1024)}KB`
      : `${n}B`;

const GLOB_MAX_RESULTS = 1000;
const GLOB_MAX_BUFFER = 10 * 1024 * 1024;
const GREP_MAX_LINES = 1000;
const GREP_MAX_BUFFER = 10 * 1024 * 1024; // 10MB stdout cap.
const BASH_DEFAULT_TIMEOUT_MS = 120_000;
const BASH_MAX_TIMEOUT_MS = 600_000;
const BASH_MAX_BUFFER_BYTES = 1_048_576;
const BASH_TRUNCATE_MARKER = "\n… [truncated at 1MB]";

const truncateBashOutput = (raw: string): string => {
  // execFile 의 maxBuffer 는 byte 기준. raw 는 이미 UTF-8 decoded string.
  // 안전하게 utf8 byte 길이로 재검사.
  const buf = Buffer.from(raw, "utf8");
  if (buf.length <= BASH_MAX_BUFFER_BYTES) return raw;
  return `${buf.subarray(0, BASH_MAX_BUFFER_BYTES).toString("utf8")}${BASH_TRUNCATE_MARKER}`;
};

// ── 백그라운드 Bash (run_in_background + BashOutput + KillShell) ──────────────
// Claude Code parity(#1) — claude 어댑터는 SDK 빌트인 Bash 가 이 기능을 이미 제공.
// codex/openai 어댑터는 이 file-ops Bash 를 쓰므로 여기서 채워 #2 parity 회복. claude
// 어댑터는 이 모듈을 아예 안 로드하므로(§ 정책 게이트: codex 전용 등록) 아래 detached·
// killTree·bg_shells 영속·reaper 전부 claude 무영향 — SDK 가 자체 소유하는 claude 셸은
// 이 파일 밖(ADR `2026-07-17-background-shell-observability.md` §6, Phase 4 후행 과제).
//
// ★모듈 레지스트리 = 턴을 가로질러 생존(worker-jobs 패턴 동형, in-memory·best-effort).
//   file-ops 팩토리가 턴마다 새 인스턴스여도(baseCwd 주입, McpServer transport 격리)
//   BG_SHELLS 는 모듈 레벨이라 유지 → BashOutput/KillShell 회귀 0.
//
// ★고아 정확성(Unit 1 Phase 0+1, 2026-07-17) — 이전엔 non-detached spawn 이라 데몬
// 프로세스그룹에 얹혀, graceful 종료·KillShell 이 셸 래퍼 단일 PID 만 죽이고 조용한
// (stdout 무출력) 손자 프로세스가 고아로 생존할 수 있었다. 지금은:
//  - detached:true(POSIX setsid) — child 가 새 프로세스그룹 리더(pgid===pid). unref() 는
//    하지 않는다(추적·킬·exit 이벤트 유지 필요, 데몬이 핸들 보유).
//  - killTree(pgid, signal) — POSIX `process.kill(-pgid, sig)`(그룹 전체=셸+손자),
//    win32 `taskkill /PID <pid> /T /F`(트리 kill). KillShell·killAllBgShells·부팅
//    reaper 가 전부 이 단일 헬퍼로 수렴(정확성+단순성, ADR §3).
//  - detached 의 유일 손실(`daemon:restart` kickstart -k 시 잡그룹 이탈)은 bg_shells
//    영속 + 부팅 reaper(reapPreviousGeneration)가 벌충 — P0/P1 은 함께 간다(ADR §3-3).
interface BgShell {
  child: ReturnType<typeof spawn>;
  pgid: number; // detached=true → child 가 그룹 리더 → pgid === child.pid.
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  stdoutRead: number; // BashOutput 이 이미 반환한 offset (증분 폴링).
  stderrRead: number;
  status: "running" | "completed" | "killed";
  exitCode: number | null;
  startedAt: number;
  /** 끝난 시각 — 터미널 전이가 DB 에 쓰는 **같은 값**(화면이 경과를 여기서 멈춘다, 2026-10-23). 진행 중엔 없다. */
  finishedAt?: number;
  /** Bash `description`(정리한 값) — 백그라운드 목록·셸 카드의 이름. 없으면 화면은 지금처럼 명령을 보인다. */
  description?: string;
  // 어느 대화 턴이 이 셸을 띄웠나 (ADR §1 shell.started.threadKey). 팩토리/Bash 도구가
  // 전파 안 하면 "" 폴백(회귀 0) — 대시보드 관측용, 실행/추적 로직엔 영향 0.
  threadKey: string;
  /**
   * ★받은 출력의 **실제 총량**(두 스트림 합, **원바이트** — 2026-10-23: 디코더가 미완 줄을 잡아 두는 동안에도 바이트가 오면 진전이다) — 버퍼는 1MB 에서
   *  멈추지만 이건 계속 는다. «진전» 판정의 정본
   *  (버퍼 길이로 재면 상한에 닿은 순간 출력이 계속 나와도 «멈춤» 으로 읽혔다 — 적대 검토 F2).
   */
  received: number;
  /** 최근 출력 꼬리(두 스트림 도착 순, 바운드) — «멈춘 듯» 할 때 보여 줄 **지금** 출력(버퍼 상한 뒤에도 새로 찬다). */
  recent: string;
  /** 지금 이 셸을 기다리는 `BashOutput` 들 — 들어오는 조각마다 찾는 글자를 **한 번씩만** 훑는다. */
  waiters: Set<ShellWaiter>;
  /** 스트림별 출력 디코더(`shell-output-decoder.ts`) — Windows 는 줄마다 UTF-8/OEM 을 가르고 미완 줄을 잡아 둔다. */
  outDec: ShellOutputDecoder;
  errDec: ShellOutputDecoder;
}
/** 기다림 하나 — 찾는 글자(그대로 비교, 정규식 아님)와 조각 경계에 걸친 꼬리. */
interface ShellWaiter {
  needles: readonly string[];
  carry: string;
  hit: string | undefined;
}
const SHELL_RECENT_KEEP = 4_000;
/**
 * 들어온 조각을 기다림들에 먹인다 — 각 바이트를 한 번씩만 본다(새 출력이 없으면 아무것도 안 돈다).
 * ★`bytes` = 이번에 도착한 원바이트(진전 판정), `chunk` = 이번에 **확정된** 글자. 디코더가 잡아 둔 미완 줄은 `pending()`(잠정 해석)으로 함께 훑되
 *  `carry` 엔 넣지 않는다 — 잠정 일치는 약한 계약(설계 §3: 찾는 글자가 바로 그 오해석 글자일 때만 잘못 깬다).
 */
const feedWaiters = (shell: BgShell, chunk: string, bytes: number): void => {
  shell.received += bytes;
  shell.recent = (shell.recent + chunk).slice(-SHELL_RECENT_KEEP);
  if (shell.waiters.size === 0) return;
  const held = [shell.outDec.pending(), shell.errDec.pending()].filter((x) => x !== "");
  for (const w of shell.waiters) {
    if (w.hit !== undefined) continue;
    const text = w.carry + chunk;
    w.hit = w.needles.find((n) => text.includes(n) || held.some((h) => (text + h).includes(n)));
    const keep = Math.max(0, Math.max(...w.needles.map((n) => n.length)) - 1);
    w.carry = keep === 0 ? "" : text.slice(-keep);
  }
};
/**
 * 잡아 둔 미완 줄을 확정한다(두 스트림 `end()` — 멱등). ★상태를 끝으로 바꾸기 **전에**(같은 동기 구간) 부른다 — `BashOutput`·대시보드는 끝난 상태를
 *  보면 더 묻지 않는다(설계 §2.2). `close`·`error` 는 상태와 무관하게 맨 먼저(kill 뒤 늦게 와 다시 잡힌 꼬리도 여기서).
 */
const settleShellText = (shell: BgShell): void => {
  const o = shell.outDec.end();
  const e = shell.errDec.end();
  if (o !== "") { shell.stdout = appendCapped(shell.stdout, o); feedWaiters(shell, o, 0); }
  if (e !== "") { shell.stderr = appendCapped(shell.stderr, e); feedWaiters(shell, e, 0); }
};
const BG_SHELLS = new Map<string, BgShell>();
const BG_MAX = 20; // 동시 백그라운드 셸 상한(메모리 바운드).

// 터미널(비-running) bg_shells DB 행 캡 — worker_jobs TERMINAL_WORKER_JOB_KEEP 동형
// (저volume: 백그라운드 명령당 1행). running 은 캡 대상 아님(reaper 소스 보존).
const TERMINAL_BG_SHELL_KEEP = 500;

// 버퍼 append — 1MB cap 도달 후엔 더 안 쌓는다(메모리 바운드 + offset 보존).
const appendCapped = (cur: string, chunk: string): string => {
  if (cur.length >= BASH_MAX_BUFFER_BYTES) return cur;
  const next = cur + chunk;
  return next.length > BASH_MAX_BUFFER_BYTES
    ? next.slice(0, BASH_MAX_BUFFER_BYTES) + BASH_TRUNCATE_MARKER
    : next;
};

// ─── DB 미러(bg_shells) — best-effort, 영속 실패가 셸 실행을 무르지 않는다 ─────────
// worker-jobs.ts `persistSafe` 동형. 런타임 진실은 위 BG_SHELLS Map — DB 는 재시작
// 생존(부팅 reaper 신원검증 소스)만 담당.
const persistBgShellSafe = (label: string, fn: () => void): void => {
  try {
    fn();
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`bg-shells: DB 미러 실패(${label}): ${reason}`);
  }
};

// ─── shell.* 라이프사이클 이벤트 (ADR 2026-07-17 Phase 2 §1) ───────────────────
// worker-jobs.ts `publishWorkerLifecycle` 동형 — best-effort try-catch(발행 실패가
// 셸 실행을 무르지 않는다, persistBgShellSafe 동형). 셸은 상태공간이 단순(running→
// exited(code)|killed)이라 2종만: shell.started(등록 시)·shell.exited(자연종료/kill 시).
// §0 단방향: 코어(file-ops-mcp)가 generic type 을 버스에 발행 — 대시보드 이름 참조 0.
const publishShellEventSafe = (
  type: "shell.started" | "shell.exited",
  payload: Record<string, unknown>,
): void => {
  try {
    getEventBus().publish({ type, ts: Date.now(), payload });
  } catch {
    /* noop — 관측 발행 실패가 셸을 무르지 않는다. */
  }
};

/**
 * 프로세스 신원 스냅샷 — 부팅 reaper 의 PID 재사용 봉쇄용(ADR §4). launch 직후와
 * 부팅 reap 시 같은 pid 를 조회해 문자열 동일성으로 "같은 프로세스"를 판정한다.
 *  - POSIX: `ps -o lstart=,command= -p <pid>` (OS 가 보고하는 정확한 시작시각+커맨드).
 *  - win32: `wmic process where ProcessId=<pid> get CreationDate,CommandLine /value`
 *    (신형 Windows 는 wmic 이 없을 수 있음 — 실패 시 undefined, reaper 는 그 행을
 *    stale 로만 마킹하고 kill 하지 않는다 = 안전측 열화, ADR §4 best-effort 명시).
 * 프로세스 부재·조회 실패는 undefined(호출자가 "신원 불일치"로 취급).
 */
const captureProcessLabel = async (pid: number): Promise<string | undefined> => {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileP("wmic", [
        "process",
        "where",
        `ProcessId=${pid}`,
        "get",
        "CreationDate,CommandLine",
        "/value",
      ]);
      const trimmed = stdout.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
    const { stdout } = await execFileP("ps", [
      "-o",
      "lstart=,command=",
      "-p",
      String(pid),
    ]);
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * 손자 포함 프로세스 그룹 전체 종료 — 고아 봉쇄의 유일 신뢰 경로(ADR §3).
 *  - POSIX: `process.kill(-pgid, signal)` — detached(setsid) 로 pgid===pid 인 그룹
 *    리더에 음수 pid 를 주면 커널이 그룹 전체(셸+손자)에 시그널을 보낸다.
 *  - win32: `taskkill /PID <pid> /T /F` — 프로세스 트리 강제 종료(`/T`=tree, `/F`=force).
 * ESRCH(이미 종료)·권한 등은 무해(정리가 목적) — never-throw.
 */
const killTree = async (
  pgid: number,
  signal: NodeJS.Signals = "SIGTERM",
): Promise<void> => {
  // 방어 — pgid<=1 은 spawn 실패(pid 미할당, 위 launchBgShell 의 -1 fallback)나 손상값.
  // 음수 변환한 process.kill(-1, sig) 은 *시스템 전역* 프로세스 그룹(사실상 전 프로세스)에
  // 시그널을 보내는 위험한 케이스라 반드시 걸러야 한다(never-touch PID 1/그룹 0).
  if (!Number.isInteger(pgid) || pgid <= 1) return;
  if (process.platform === "win32") {
    try {
      await execFileP("taskkill", ["/PID", String(pgid), "/T", "/F"]);
    } catch {
      // 이미 종료·PID 부재 등 — 무해.
    }
    return;
  }
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH(이미 종료)·EPERM 등 — 무해.
  }
};

/**
 * 추적 중인 백그라운드 셸을 **동기로** SIGKILL — process.on("exit") 전용.
 *
 * ★왜 별도로 있나 (2026-07-28): killAllBgShells 는 DB 기록·이벤트 발행까지 하는 async
 *  경로라 force-exit(1500ms 백스톱)·크래시 때는 실행될 시간이 없다(실측: /restart 2건에서
 *  종료 시작 2초 뒤 force exit, 자식 정리 로그 없음). 종료 훅은 async 를 못 기다리므로
 *  여기서는 **시그널만** 보낸다 — 장부(DB·이벤트)는 포기하고 프로세스 누수만 막는다.
 *  우선순위가 명확하다: 기록보다 고아 0.
 *  killTree 와 같은 pgid<=1 방어(전역 그룹 시그널 금지)를 그대로 지킨다.
 */
let bgShellExitHookInstalled = false;
/** 최후 그물 등록(1회) — 첫 셸을 띄울 때 건다. 자식이 없는 런타임엔 훅도 안 걸린다. */
const ensureBgShellExitHook = (): void => {
  if (bgShellExitHookInstalled) return;
  bgShellExitHookInstalled = true;
  process.on("exit", () => {
    try {
      const n = killAllBgShellsSync();
      // 여기서 남았다는 건 정상 정리(shutdown)를 못 탔다는 뜻 — 진단에 필요하니 남긴다.
      if (n > 0) console.log(`bg-shells: exit 훅 최후 정리 — ${n}건 강제 종료`);
    } catch {
      /* 종료 중 — 더 할 수 있는 게 없다 */
    }
  });
};

/** 실행 중인 **포그라운드** 셸의 그룹장 pid — detached 로 띄우므로 최후 그물이 필요하다.
 *  정상 종료(성공·실패·타임아웃) 시 cleanupExec 가 즉시 뺀다 = 평시엔 거의 비어 있다. */
const FOREGROUND_SHELL_PIDS = new Set<number>();

export const killAllBgShellsSync = (): number => {
  let killed = 0;
  for (const pgid of FOREGROUND_SHELL_PIDS) {
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/PID", String(pgid), "/T", "/F"], { stdio: "ignore" });
      } else {
        process.kill(-pgid, "SIGKILL");
      }
      killed += 1;
    } catch {
      /* 이미 종료 */
    }
  }
  FOREGROUND_SHELL_PIDS.clear();
  for (const [, s] of BG_SHELLS) {
    if (s.status !== "running") continue;
    const pgid = s.pgid;
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/PID", String(pgid), "/T", "/F"], {
          stdio: "ignore",
        });
      } else {
        process.kill(-pgid, "SIGKILL");
      }
      killed += 1;
    } catch {
      /* 이미 종료·권한 — 무시 */
    }
  }
  return killed;
};

/** Bash `description` 정리 — 한 곳. 앞뒤 공백을 걷고, 비면 없음, 200자(코드 포인트)로 자른다(이벤트·SSE 리플레이에 실리는 표시용 값). */
const SHELL_DESCRIPTION_MAX = 200;
const normalizeShellDescription = (d: string | undefined): string | undefined => {
  if (typeof d !== "string") return undefined;
  const t = d.trim();
  return t === "" ? undefined : [...t].slice(0, SHELL_DESCRIPTION_MAX).join("");
};
/** 셸 이벤트·스냅샷의 **있을 때만** 필드 — 설명·끝 시각. 없는 값을 빈 문자열·0 으로 싣지 않는다(화면이 지우지 않게). */
const shellShownFields = (
  description: string | undefined,
  finishedAt: number | undefined,
): { description?: string; finishedAt?: number } => ({
  ...(description !== undefined ? { description } : {}),
  ...(typeof finishedAt === "number" ? { finishedAt } : {}),
});

// baseCwd 주입(3b) — 백그라운드 셸도 턴 cwd 기준으로 실행(포그라운드 Bash 와 대칭).
// threadKey(ADR Phase 2 §1) — 어느 대화 턴이 이 셸을 띄웠나(관측용, 미전파 시 "" 폴백).
// ★env 는 받지 않는다 — 셸은 **늘** 시크릿을 지운 env 로 뜬다(아래 spawn 의 `buildChildEnv()`, 판정 한 곳).
const launchBgShell = async (
  command: string,
  cwd: string,
  threadKey: string,
  description?: string,
): Promise<string> => {
  // 끝난 셸 하나 정리해 상한 압박 완화(전부 running 이면 그대로 진행 — 20 이면 충분).
  if (BG_SHELLS.size >= BG_MAX) {
    for (const [k, s] of BG_SHELLS) {
      if (s.status !== "running") {
        BG_SHELLS.delete(k);
        break;
      }
    }
  }
  const id = `bash_${randomUUID().slice(0, 8)}`;
  // detached:true(POSIX setsid) — 새 프로세스그룹 리더(pgid===pid). unref() 는 하지
  // 않는다: 데몬이 child 핸들을 계속 들고 stdout/stderr/close 를 추적해야 BashOutput/
  // KillShell 이 정상 동작(unref 는 이벤트루프 이탈만 막을 뿐 추적엔 무관하나, 명시로
  // "추적 유지 의도"를 박아둔다 — ADR §3-1).
  // ★데몬의 시크릿은 물려주지 않는다 (2026-10-08 `run:` · 2026-10-09 Bash 도구 — 적대 검토). 비서가 띄우는 셸이 봇 토큰·
  //  API 키·OAuth 를 그대로 받았다(`env` 한 줄이면 대화·로그로 샌다). 판정은 외부 MCP 자식과 같은 `buildChildEnv`.
  const child = spawn(SHELL.bin, SHELL.argsFor(command), shellSpawnOptions(SHELL, { cwd, env: buildChildEnv() }, { processGroup: true }));
  const pgid = child.pid ?? -1;
  const startedAt = Date.now();
  const label = normalizeShellDescription(description);
  const shell: BgShell = {
    child,
    pgid,
    command,
    cwd,
    ...(label !== undefined ? { description: label } : {}),
    stdout: "",
    stderr: "",
    stdoutRead: 0,
    stderrRead: 0,
    status: "running",
    exitCode: null,
    startedAt,
    threadKey,
    received: 0,
    recent: "",
    waiters: new Set(),
    outDec: createShellOutputDecoder(),
    errDec: createShellOutputDecoder(),
  };
  child.stdout?.on("data", (d: Buffer) => {
    const chunk = shell.outDec.write(d);
    shell.stdout = appendCapped(shell.stdout, chunk);
    feedWaiters(shell, chunk, d.length);
  });
  child.stderr?.on("data", (d: Buffer) => {
    const chunk = shell.errDec.write(d);
    shell.stderr = appendCapped(shell.stderr, chunk);
    feedWaiters(shell, chunk, d.length);
  });
  // shell.exited 페이로드 — close/error(자연종료) 공용 빌더. status="exited"(kill 경로는
  // killShellById/killAllBgShells 가 별도로 "killed" 를 발행 — 이 핸들러는 status==="running"
  // 가드 덕에 kill 이후엔 실행돼도 no-op 이라 이중발행 0).
  const publishExited = (status: "exited" | "killed" = "exited"): void => {
    publishShellEventSafe("shell.exited", {
      shellId: id,
      command: shell.command,
      cwd: shell.cwd,
      status,
      exitCode: shell.exitCode,
      startedAt: shell.startedAt,
      ...shellShownFields(shell.description, shell.finishedAt),
      threadKey: shell.threadKey,
      ownerThreadKey: resolveOwnerThreadKey(shell.threadKey), // 원 세션(잡 좌표 환원).
    });
  };
  child.on("error", () => {
    settleShellText(shell);
    if (shell.status === "running") {
      shell.status = "completed";
      shell.exitCode = -1;
      const finishedAt = (shell.finishedAt = Date.now());
      persistBgShellSafe("close(error)", () =>
        markShellTerminalDb(id, "completed", shell.exitCode, finishedAt),
      );
      publishExited();
    }
  });
  child.on("close", (code, signal) => {
    settleShellText(shell); // ★가드 밖 — kill 뒤 늦게 와 다시 잡힌 꼬리도 확정한다(상태 변경·DB·이벤트만 가드 안)
    if (shell.status === "running") {
      // ★신호로 죽은 것은 «성공(0)» 이 아니다 (2026-10-08 적대 검토). 종전엔 `code ?? 0` 이라 OOM·밖에서 보낸 kill·
      //  재시작 정리가 exit 0 으로 기록됐고, 그 결과를 그대로 알리는 실행형 커맨드가 중단된 배포를 «✅ 끝났습니다» 로 보고했다.
      const bySignal = code === null && signal !== null;
      shell.status = bySignal ? "killed" : "completed";
      shell.exitCode = code;
      const finishedAt = (shell.finishedAt = Date.now());
      persistBgShellSafe("close", () =>
        markShellTerminalDb(id, shell.status === "killed" ? "killed" : "completed", shell.exitCode, finishedAt),
      );
      publishExited(bySignal ? "killed" : "exited");
    }
  });
  BG_SHELLS.set(id, shell);
  ensureBgShellExitHook(); // 자식이 생겼다 = 최후 그물이 필요하다(1회 등록, 멱등).
  publishShellEventSafe("shell.started", {
    shellId: id,
    command,
    cwd,
    status: "running",
    startedAt,
    ...shellShownFields(label, undefined),
    threadKey,
    ownerThreadKey: resolveOwnerThreadKey(threadKey), // 원 세션(잡 좌표 환원).
  });
  // DB insert — *동기* 실행(spawn 과 같은 tick). ★레이스 회피: child 의 close/error
  // 이벤트는 libuv 콜백이라 이번 tick 안엔 절대 못 들어온다 — 그래서 이 INSERT 가
  // 항상 close/error 의 UPDATE(markShellTerminalDb)보다 먼저 반영됨을 보장한다(순서
  // 뒤집히면 INSERT OR REPLACE 가 완료 상태를 'running' 으로 덮어써버리는 버그가 된다).
  // best-effort — 실패해도 셸 실행/추적엔 무영향(런타임 진실=BG_SHELLS).
  persistBgShellSafe("insert", () => {
    insertBgShellDb({
      bashId: id,
      pid: pgid,
      pgid,
      command,
      cwd,
      startedAt,
      // 재시작 뒤 리퍼 통지(`shell.exited`)에도 같은 이름이 실리게 — 새로 연 화면은 그 통지로 카드를 만든다.
      ...(label !== undefined ? { description: label } : {}),
      // startedLabel 은 아래서 비동기 사후 채움(ps 조회가 async라 아직 없음).
    });
  });
  // started_label(신원검증 스냅샷) — spawn 직후 비동기 ps 조회(수 ms) 후 채운다. bash_id
  // 를 즉시 반환하는 "안 막힘" 계약을 지키려 이 조회는 await 하지 않는다(fire-and-forget).
  // status 는 안 건드리는 별도 UPDATE 라 close/error 와 경합해도 안전(무엇을 먼저 실행해도
  // 결과 동일 — 이미 종료된 행에 label 만 채워져도 reaper 는 status='running' 만 보므로 무해).
  void captureProcessLabel(pgid)
    .then((startedLabel) => {
      if (startedLabel === undefined) return;
      persistBgShellSafe("updateStartedLabel", () => {
        updateBgShellStartedLabelDb(id, startedLabel);
      });
    })
    .catch(() => {
      /* 무해 — label 미보유 시 reaper 는 "신원확인 불가"로 stale 처리(안전측). */
    });
  return id;
};

/** 백그라운드 셸이 끝났을 때 — 상태·종료 코드·최근 출력 꼬리(두 스트림 도착 순, 최대 4,000자). */
export interface BgShellResult {
  status: "completed" | "killed";
  exitCode: number | null;
  recent: string;
}

/**
 * 백그라운드 셸을 띄우고 **끝을 기다릴 수 있게** 돌려준다 — 대화의 실행형 커맨드(`run:`, 2026-10-08)용.
 * ★Bash 도구의 백그라운드 셸과 **같은 셸**이다(새 실행기를 만들지 않는다): 셸 카드(`shell.*`)·대시보드 중지
 *  (`/api/kill-shell`)·재시작 정리·부팅 리퍼·환경 변수 정리가 그대로 따라온다.
 */
export const startBackgroundShell = async (
  command: string,
  cwd: string,
  threadKey: string,
): Promise<{ shellId: string; done: Promise<BgShellResult> }> => {
  // ★데몬의 시크릿은 물려주지 않는다 (2026-10-08 적대 검토) — 연결한 프로젝트의 스크립트(남의 레포일 수 있다)가 봇 토큰·
  //  API 키를 받던 것. 판정은 `launchBgShell` 안의 `buildChildEnv` 한 곳(Bash 도구 셸과 같다).
  const shellId = await launchBgShell(command, cwd, threadKey);
  const s = BG_SHELLS.get(shellId)!;
  const done = new Promise<BgShellResult>((resolve) => {
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      settleShellText(s); // exit+200ms 로 먼저 낼 때도 잡아 둔 꼬리까지 결과에
      const killed = s.status === "killed" || (code === null && signal !== null);
      resolve({ status: killed ? "killed" : "completed", exitCode: code, recent: s.recent });
    };
    // ★`close` 만 기다리지 않는다 — 스크립트가 서버를 띄우고 끝나면 그 손자가 출력 파이프를 쥐어 `close` 가 영영 안 온다
    //  (적대 검토: 결과가 늦거나 안 왔다). 셸이 끝나면(`exit`) 남은 출력이 흘러들 짧은 틈을 두고 결과를 낸다.
    s.child.once("exit", (code, signal) => setTimeout(() => finish(code, signal), 200));
    s.child.once("close", (code, signal) => finish(code, signal));
    s.child.once("error", () => finish(-1, null));
  });
  return { shellId, done };
};

// ─── bg_shells DB 접근 — worker-jobs.ts 정적 import 패턴 동형(store/bg-shells.js,
// 상단 import 블록). 순환 없음(store→core 참조 0, 단방향). ─────────────────────────

/**
 * close/error 전이 시 DB 미러 + 터미널 캡. 없는 bashId 는 no-op(UPDATE 0-row, 무해).
 *
 * ★반드시 동기 함수 — `persistBgShellSafe(label, fn: () => void)` 는 *동기* throw 만
 * try/catch 로 잡는다. 이 함수가 `async` 면 내부 synchronous throw 가 (spec 상) rejected
 * Promise 로 바뀌어 persistBgShellSafe 의 catch 를 그냥 통과해버리고, 호출자가 그 Promise
 * 를 버리므로(void 호출) unhandled rejection 이 된다 — 데몬의 `process.on("unhandledRejection")`
 * 은 *crash-fast* 라 벌한 DB 미러 실패 하나가 데몬 전체를 죽이는 회귀가 된다(실측: 본 함수를
 * async 로 뒀을 때 verify-bg-bash.ts 가 정확히 이 경로로 크래시했다). markBgShellStatusDb·
 * pruneTerminalBgShellsDb 는 better-sqlite3 라 원래 동기 — async 로 감쌀 이유가 없었다.
 */
const markShellTerminalDb = (
  bashId: string,
  status: Exclude<BgShellStatus, "running">,
  exitCode: number | null,
  finishedAt: number,
): void => {
  markBgShellStatusDb(bashId, status, { finishedAt, exitCode });
  pruneTerminalBgShellsDb(TERMINAL_BG_SHELL_KEEP);
};

/**
 * 데몬 shutdown 시 백그라운드 Bash 셸 정리 — external-mcp `closeAllExternalMcp` orphan-0
 * 의도 동형(ADR §1e). BG_SHELLS 는 모듈 레벨이라 file-ops 인스턴스와 무관하게 전체 정리.
 *
 * ★Unit 1: killTree(pgid, "SIGTERM") 로 교체 — 셸 래퍼뿐 아니라 손자까지 그룹 종료
 * (이전 단일-PID 부분픽스가 남기던 "조용한 손자 고아" 갭을 닫음). DB 도 'killed' 로
 * 마킹해(best-effort) 이 경로로 정상 종료된 셸을 부팅 reaper 가 다시 건드리지 않게 한다.
 *
 * 커버리지(정직):
 *  - `daemon:restart`(launchctl kickstart -k)=SIGKILL 즉시 → shutdown() 자체가 실행
 *    안 됨(launchd 몫). detached 라 셸이 잡그룹 이탈 가능 → 다음 부팅의
 *    `reapPreviousGeneration()` 이 벌충(P0+P1 동반 설계, ADR §3-3).
 *  - graceful(`/restart`·SIGTERM/SIGINT)=본 함수가 각 running 셸에 killTree(SIGTERM) →
 *    셸+손자 그룹 전체 종료. 레지스트리 정리(추적 소실 방지)까지 수행.
 *  - 데몬 hard kill(kill -9)·전원상실·크래시 = 본 함수 미실행 → 부팅 reaper 가 닫음.
 */
export const killAllBgShells = async (): Promise<void> => {
  const entries = [...BG_SHELLS.entries()];
  await Promise.all(
    entries.map(async ([id, s]) => {
      if (s.status === "running") {
        settleShellText(s); // 끝을 보이기 전에 잡아 둔 꼬리부터(같은 동기 구간)
        // ★죽이기 **전에** 표시한다 — 자식의 close 가 먼저 오면 «정상 종료» 로 굳는다(아래 killShellById 와 같은 이유).
        s.status = "killed";
        await killTree(s.pgid, "SIGTERM");
        const finishedAt = (s.finishedAt = Date.now());
        persistBgShellSafe("killAllBgShells", () => {
          markBgShellStatusDb(id, "killed", {
            finishedAt,
            exitCode: s.exitCode,
          });
        });
        publishShellEventSafe("shell.exited", {
          shellId: id,
          command: s.command,
          cwd: s.cwd,
          status: "killed",
          exitCode: s.exitCode,
          startedAt: s.startedAt,
          ...shellShownFields(s.description, finishedAt),
          threadKey: s.threadKey,
        });
      }
      BG_SHELLS.delete(id);
    }),
  );
};

// ─── 코어 export (ADR 2026-07-17 Phase 2 §B) — http-bridge 가 §0 단방향으로 호출 ──────
// (코어는 http-bridge/대시보드 이름을 참조하지 않는다 — 플러그인이 아래 3개를 가져다 쓴다.)

/** 대시보드 표면 C 라이브 시드용 셸 레코드 shape — listShells 반환 원소. */
export interface BgShellSnapshot {
  shellId: string;
  command: string;
  cwd: string;
  status: "running" | "completed" | "killed";
  startedAt: number;
  threadKey: string;
  /** 원 세션 threadKey — threadKey 가 잡 좌표(worker:/agent:)면 환원한 값. 미상은 "". */
  ownerThreadKey: string;
  exitCode: number | null;
  /** 끝난 시각(끝났을 때만). */
  finishedAt?: number;
  /** Bash `description`(있을 때만). */
  description?: string;
}

/**
 * 현재 BG_SHELLS 스냅샷(모듈 레벨 in-memory Map 그대로 복사) — startedAt 내림차순(최신 먼저,
 * listJobs 패턴 동형). running·터미널(completed/killed, 아직 캡에 밀려 안 지워진 것) 전부
 * 포함 — 대시보드 사이드바 뷰가 방금 끝난 셸도 잠시 보여줄 수 있게(worker-jobs 의 "런타임
 * 진실=in-memory Map" 원칙과 동형). http-bridge `GET /shells` 가 그대로 JSON 직렬화.
 */
export const listShells = (): BgShellSnapshot[] =>
  [...BG_SHELLS.entries()]
    .map(([shellId, s]) => ({
      shellId,
      command: s.command,
      cwd: s.cwd,
      status: s.status,
      startedAt: s.startedAt,
      threadKey: s.threadKey,
      // 매니저·서브가 띄운 셸의 threadKey 는 세션 키가 아니라 잡 좌표 → 서버가 환원해서 준다
      // (잡 레지스트리 전체를 보는 쪽이 authoritative — 대시보드 세션 스코프 판정 근거).
      ownerThreadKey: resolveOwnerThreadKey(s.threadKey),
      exitCode: s.exitCode,
      ...shellShownFields(s.description, s.finishedAt),
    }))
    .sort((a, b) => b.startedAt - a.startedAt);

// 대시보드 tail 스냅샷 cap — 버퍼 꼬리 마지막 N KB 만 반환(ADR §1 "출력=폴링, 비소비").
const SHELL_TAIL_BYTES = 16 * 1024;

/** utf8 문자열의 마지막 N 바이트만 잘라낸다(byte 경계 — appendCapped 의 truncate 와 동형 사고). */
const tailBytes = (s: string, cap: number): string => {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= cap) return s;
  return buf.subarray(buf.length - cap).toString("utf8");
};

/** tailShell 반환 shape. */
export interface BgShellTail {
  shellId: string;
  status: "running" | "completed" | "killed";
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * 대시보드 라이브 tail(표면 D) — ★비소비 스냅샷. `s.stdoutRead`/`s.stderrRead`(모델
 * BashOutput 의 증분 폴링 offset)를 **절대 건드리지 않는다** — 버퍼 꼬리(마지막 16KB)를
 * 그냥 slice 해 반환할 뿐, 커서를 전진시키지 않는다. 이게 P2 검증 핵심 불변식(ADR §1·검증
 * line 141): 모델 offset 커서와 대시보드 tail 은 완전히 분리된 두 소비자다 — 대시보드
 * 폴링이 모델이 받을 증분 출력을 훔치면 안 된다. 존재하지 않는 shellId 는 undefined.
 */
export const tailShell = (shellId: string): BgShellTail | undefined => {
  const s = BG_SHELLS.get(shellId);
  if (s === undefined) return undefined;
  return {
    shellId,
    status: s.status,
    exitCode: s.exitCode,
    stdout: tailBytes(s.stdout, SHELL_TAIL_BYTES),
    stderr: tailBytes(s.stderr, SHELL_TAIL_BYTES),
  };
};

/**
 * 셸 강제 종료 — killTree(그룹 전체) + status=killed 마킹 + DB 미러 + shell.exited 발행
 * (ADR Phase 2 §B). 모델 대면 `KillShell` 도구와 대시보드 `POST /api/kill-shell`(http-bridge)
 * 이 공유하는 단일 헬퍼(로직 재사용 — 두 경로가 각자 구현 X). 존재하지 않는 shellId·이미
 * 종료된 셸은 무해(변경 0, false 아님 — "요청 자체는 처리됨" 의미로 존재 여부만 반환).
 *
 * @returns true=shellId 존재(이미 종료돼 있었어도), false=그런 shellId 없음.
 */
export const killShellById = async (shellId: string): Promise<boolean> => {
  const s = BG_SHELLS.get(shellId);
  if (s === undefined) return false;
  if (s.status === "running") {
    // ★죽이기 **전에** 표시한다 (2026-10-08 적대 검토). 종전엔 `await killTree` 뒤에 세웠는데, Windows `taskkill` 을
    //  기다리는 사이 자식의 close 가 먼저 와 «completed · 1» 로 굳고 shell.exited 가 두 번(exited·killed) 나갔다.
    settleShellText(s); // 끝을 보이기 전에 잡아 둔 꼬리부터(같은 동기 구간 — `BashOutput` 은 끝난 셸을 «끝남» 으로 돌려준다)
    s.status = "killed";
    await killTree(s.pgid, "SIGKILL");
    const finishedAt = (s.finishedAt = Date.now());
    persistBgShellSafe("killShellById", () => {
      markBgShellStatusDb(shellId, "killed", {
        finishedAt,
        exitCode: s.exitCode,
      });
    });
    publishShellEventSafe("shell.exited", {
      shellId,
      command: s.command,
      cwd: s.cwd,
      status: "killed",
      exitCode: s.exitCode,
      startedAt: s.startedAt,
      ...shellShownFields(s.description, finishedAt),
      threadKey: s.threadKey,
    });
  }
  return true;
};

/**
 * 부팅 reaper — 이전 세대(재시작 전 데몬)가 띄운 detached 셸 고아를 정리(ADR §4).
 * `recoverInterruptedJobs`(core/worker-jobs.ts) 동형 위치·논리: 갓 부팅한 데몬엔 도는
 * 셸이 없으므로 bg_shells 의 status='running' 잔류 행 = 전부 이전 세대 후보.
 *
 * ★PID 재사용 함정 봉쇄(신원검증 필수) — 맹목 kill 금지. `captureProcessLabel(pid)` 로
 * *지금* 그 PID 의 OS 신원 스냅샷을 다시 뜨고, launch 시 저장해둔 `startedLabel` 과
 * 문자열 동일성 비교. 일치할 때만 killTree(실제로 그 프로세스). 불일치(PID 가 다른
 * 프로세스로 재사용됨)·프로세스 부재(label 조회 실패)·label 미보유(launch 직후 재시작
 * 레이스) 는 전부 status='stale' 로만 마킹하고 **kill 하지 않는다**(무고한 프로세스
 * 오살 0, 안전측 열화).
 *
 * never-throw at boot — 최상위 + 행별 try/catch 이중 격리. 실패는 로그만(데몬 생존).
 */
/**
 * 리퍼가 정리한 셸을 **화면에도 알린다** (2026-08-10).
 *
 * ★사고: 셸이 끝났는데 대시보드가 계속 "실행 중" 으로 보였고, 새로고침하면 사라졌다.
 *  `shell.exited` 는 `child.on("close")` 에서만 발행되는데 그건 **데몬이 그 자식을 들고
 *  있을 때만** 온다. 데몬이 재시작하면 연결이 끊겨 영영 안 오고, 부팅 리퍼는 DB 행만
 *  고치고 **아무에게도 안 알렸다.** 그래서 열려 있던 화면은 죽은 셸을 계속 그렸다
 *  (실측: shell.started 116건 vs shell.exited 106건).
 *
 * ★이 레포가 세 번째 겪는 부류다 — `llm.tool_slow`·`llm.compaction_stuck` 도 "발행은
 *  했는데 소비처가 없음" 이었고, 이번엔 반대로 **소비처는 있는데 발행이 없었다.**
 *  상태를 바꾸는 자리는 그 사실을 말하는 자리이기도 해야 한다.
 *
 * 페이로드는 자연 종료 경로와 **같은 모양**이다 — 소비처(view-shells.js handleShellExited)
 * 가 분기 없이 그대로 처리한다.
 */
const announceReaped = (
  row: { bashId: string; command: string; cwd: string; startedAt: number; description?: string },
  status: "exited" | "killed",
  finishedAt?: number, // 지금 죽였을 때만 — stale(이미 없던 프로세스)은 언제 끝났는지 모른다
): void => {
  publishShellEventSafe("shell.exited", {
    shellId: row.bashId,
    command: row.command,
    cwd: row.cwd,
    status,
    exitCode: null,
    startedAt: row.startedAt,
    ...shellShownFields(row.description, finishedAt),
    threadKey: "",
    ownerThreadKey: "",
  });
};

export const reapPreviousGeneration = async (): Promise<void> => {
  let rows: ReturnType<typeof listRunningBgShellsDb>;
  try {
    rows = listRunningBgShellsDb();
  } catch (e) {
    console.error(
      `bg-shells reaper: listRunningBgShells 실패(무해, 부팅 계속): ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return;
  }
  for (const row of rows) {
    // ★이 프로세스가 띄워 지금 들고 있는 셸은 «이전 세대» 가 아니다 (2026-10-09 적대 검토 P3). 종전엔 status='running'
    //  행을 라벨만 보고 전부 죽여, 리퍼가 채널 뒤에 돌면 방금 띄운 `/project run`·백그라운드 셸까지 SIGKILL 했다.
    //  런타임 진실은 BG_SHELLS 다 — 여기 있으면 내 것이다.
    if (BG_SHELLS.has(row.bashId)) continue;
    try {
      const nowLabel = await captureProcessLabel(row.pid);
      const identityMatch =
        nowLabel !== undefined &&
        row.startedLabel !== undefined &&
        nowLabel === row.startedLabel;
      if (identityMatch) {
        await killTree(row.pgid, "SIGKILL");
        const killedAt = Date.now();
        markBgShellStatusDb(row.bashId, "killed", {
          finishedAt: killedAt,
          exitCode: null,
        });
        console.log(
          `bg-shells reaper: 이전 세대 고아 killTree(bashId=${row.bashId}, pgid=${row.pgid}).`,
        );
        announceReaped(row, "killed", killedAt);
      } else {
        // 프로세스 부재 / 신원 불일치(PID 재사용) / label 미보유 — 전부 안전측 stale.
        markBgShellStatusDb(row.bashId, "stale", {
          finishedAt: Date.now(),
          exitCode: null,
        });
        announceReaped(row, "exited");
      }
    } catch (e) {
      console.error(
        `bg-shells reaper: 행 처리 실패(bashId=${row.bashId}, 무해): ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }
  try {
    pruneTerminalBgShellsDb(TERMINAL_BG_SHELL_KEEP);
  } catch {
    // 캡 실패는 무해(무한증가 리스크만, 다음 전이 때 재시도).
  }
};

// ─── WebFetch 상수/헬퍼 (cwd 무관 — 모듈 레벨) ───────────────────────────
const WEBFETCH_DEFAULT_TIMEOUT_MS = 30_000;
const WEBFETCH_MAX_TIMEOUT_MS = 60_000;
const WEBFETCH_MAX_BODY_BYTES = 5 * 1024 * 1024;
const WEBFETCH_TRUNCATE_MARKER = "\n… [truncated at 5MB]";

/**
 * 응답 본문을 **상한까지만** 읽는다 — 넘으면 스트림을 취소하고 거기까지 돌려준다.
 * UTF-8 문자가 상한에서 잘리면 그 반쪽은 버린다(`TextDecoder` stream 모드 — 깨진 글자를 만들지 않는다).
 */
export const readBodyCapped = async (
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<{ body: string; truncated: boolean; bytes: number }> => {
  if (body === null) return { body: "", truncated: false, bytes: 0 };
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let out = "";
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.length > max) {
      out += decoder.decode(value.subarray(0, max - bytes), { stream: true });
      bytes = max;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    out += decoder.decode(value, { stream: true });
    bytes += value.length;
  }
  if (!truncated) out += decoder.decode();
  return { body: out, truncated, bytes };
};
const WEBFETCH_ALLOWED_CONTENT_TYPES = [
  "text/html",
  "text/plain",
  "application/xhtml+xml",
  "application/json",
  "text/markdown",
] as const;

// HTML → markdown 변환 헬퍼. 사용자 결정 (ADR): turndown/readability dep 거부, 50 LOC 정합.
//   1) `<script>...</script>` 블록 제거 (case-insensitive, 비탐욕).
//   2) `<style>...</style>` 블록 제거 (case-insensitive, 비탐욕).
//   3) 모든 잔여 태그 `<[^>]+>` strip.
//   4) HTML entity 최소 해독 (&nbsp; &amp; &lt; &gt; &quot; &#39;).
//   5) 연속 공백/개행 정리 — 3+ 개행 → 2개, trailing space 정리.
const stripHtmlToMarkdown = (html: string): string => {
  let s = html;
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  s = s.replace(/<[^>]+>/g, "");
  s = s
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, "&");
  // 연속 개행 3+ → 2, trailing whitespace per line 제거, leading/trailing whitespace 정리.
  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  return s.trim();
};

// ─── WebSearch 상수/헬퍼 (2026-07-26 — parity 갭 해소) ────────────────────
// claude 어댑터는 SDK 내장 WebSearch 가 있는데 codex 엔 없었다 → "모르는 것을 찾기" 가
// 어댑터에 따라 갈렸다(원칙 #2 위반). 여기서 codex 안에 닫는다(claude 폴백으로 덮지 않음).
//
// ★결과는 강하게 바운드한다. 검색 결과는 그대로 컨텍스트에 쌓이는 순수 비용이라
//  "많이 주면 좋다" 가 아니라 **판단에 필요한 최소**가 맞다. 제목+URL+요약 3필드만,
//  기본 5건, 요약 240자. 더 필요하면 모델이 WebFetch 로 파고든다(검색=발견, fetch=깊이 2단 구조).
const WEBSEARCH_DEFAULT_COUNT = 5;
const WEBSEARCH_MAX_COUNT = 10;
const WEBSEARCH_SNIPPET_CHARS = 240;
const WEBSEARCH_TIMEOUT_MS = 20_000;

interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
}

const clipSnippet = (s: unknown): string => {
  const t = stripHtmlToMarkdown(String(s ?? "")).replace(/\s+/g, " ").trim();
  return t.length > WEBSEARCH_SNIPPET_CHARS
    ? `${t.slice(0, WEBSEARCH_SNIPPET_CHARS)}…`
    : t;
};

/** Brave Search — GET + 헤더 토큰. */
const searchBrave = async (
  q: string,
  count: number,
  apiKey: string,
): Promise<WebSearchHit[]> => {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${count}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
    signal: AbortSignal.timeout(WEBSEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`brave ${res.status} ${res.statusText}`);
  const data = (await res.json()) as {
    web?: { results?: { title?: string; url?: string; description?: string }[] };
  };
  return (data.web?.results ?? []).slice(0, count).map((r) => ({
    title: String(r.title ?? ""),
    url: String(r.url ?? ""),
    snippet: clipSnippet(r.description),
  }));
};

/** Tavily — POST + body 토큰. */
const searchTavily = async (
  q: string,
  count: number,
  apiKey: string,
): Promise<WebSearchHit[]> => {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: apiKey, query: q, max_results: count }),
    signal: AbortSignal.timeout(WEBSEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`tavily ${res.status} ${res.statusText}`);
  const data = (await res.json()) as {
    results?: { title?: string; url?: string; content?: string }[];
  };
  return (data.results ?? []).slice(0, count).map((r) => ({
    title: String(r.title ?? ""),
    url: String(r.url ?? ""),
    snippet: clipSnippet(r.content),
  }));
};

// ─── 도구 빌더 (baseCwd 클로저) ──────────────────────────────────────────
// ★3b: 도구들이 base(턴 cwd)를 클로저로 잡는다. 상대경로 기준점·Glob/Grep/Bash 기본
//   cwd 가 전부 base. 팩토리가 턴마다 base 를 주입하므로 병렬 안전(무전역, 인스턴스=턴).
// ★threadKey(ADR Phase 2 §1) — baseCwd 와 동형으로 팩토리가 턴마다 주입. run_in_background
//   Bash 가 launchBgShell 에 전달해 shell.started.threadKey 로 관측(미전파 시 "" 폴백).
// 턴 스코프 읽기 캐시 상한 — 긴 턴에서도 메모리·오동작이 없도록 바운드.
const READ_CACHE_MAX_ENTRIES = 512; // 넘으면 통째 비움(단순·안전, LRU 불필요).
const READ_CACHE_MAX_STUBS = 2; // 같은 키에 스텁 2회까지 — 그 이상은 본문 재제공(탈출구).
// ★작은 파일은 캐시하지 않는다 — 스텁 자체가 ~200자라, 그보다 조금 큰 본문을 스텁으로
//  바꾸면 절감이 거의 없거나 오히려 손해다(검증에서 310자 파일이 195자 스텁으로 바뀌며
//  드러났다). 캐시의 값어치는 "큰 본문이 여러 벌 쌓이는 것"을 막는 데 있으므로 그 구간만 건다.
const READ_CACHE_MIN_BYTES = 1024;

/**
 * **백그라운드 셸을 기다릴 때 언제 깨우나** — 순수 판정 (2026-10-01 정태님 «오래 걸리는 도구, 거의 멈춘 상황을 어떻게 타개하나»).
 *
 * ★없던 것: `BashOutput` 은 늘 즉시 돌아와, 매니저는 «아직 실행 중» 을 받으려고 모델 요청을 반복했다(실측 dev 09-28~10-01:
 *  백그라운드 셸 28개에 폴링 64회, 그중 36회가 «아직 실행 중»). 요청마다 대화 전체가 실린다(회사 매니저 한 요청 160만 자).
 *  Claude Code 는 끝나면 깨워 주고 조건 감시가 있다 — 그 빈칸이다(원칙 1).
 * ★멈춤은 시간이 아니라 **진전**으로 본다 — 오래 걸려도 출력이 늘면 느린 것이고, 출력이 그대로면 멈춘 것일 수 있다.
 *  그래서 «N초째 새 출력 없음» 은 **끊는 신호가 아니라 깨워서 보게 하는 신호**다(조용히 컴파일하는 정상 작업도 있다).
 * 우선순위: 종료 → 조건 일치 → 새 지시 → 작업자 알림 → 출력 없음 → 대기 상한. 아무것도 아니면 계속 기다린다(undefined).
 * ★작업자 알림(2026-10-25, `notify_owner` 설계 §18-5 ②) — 자식이 이 매니저에게 알림을 보내면 대기만 **일찍 돌아온다**(셸은 끊지 않는다).
 *  지시와 사유를 따로 적는다(«새 지시» 로 읽히면 안 된다). 결과·반송은 여전히 깨우지 않는다.
 * ★`until` 은 **글자 그대로**다(정규식 아님 — 적대 검토 F1: 모델이 쓴 정규식을 1MB 출력에 200ms 마다 돌려 데몬 이벤트 루프가
 *  초 단위로 섰다, `.*(a|b)` 40KB 에 2.4초 · `(a+)+$` 29자에 18초). 조각이 들어올 때 각 바이트를 한 번만 훑는다.
 */
export type ShellWaitVerdict = "exited" | "matched" | "steered" | "noticed" | "idle" | "timeout";
export const shellWaitVerdict = (st: {
  running: boolean;
  /** 찾던 글자가 새 출력에 나왔나(조각이 들어올 때 이미 판정됨). */
  matched: boolean;
  /** 이 대화(매니저)에 새 지시가 들어왔나 — 기다리느라 지시를 못 듣는 일이 없게(적대 검토 F4). */
  steered?: boolean;
  /** 이 매니저에게 자식의 작업자 알림이 들어왔나(`isNoticeDelivery`). */
  noticed?: boolean;
  now: number;
  waitStartedAt: number;
  /** 대기 중 출력이 마지막으로 늘어난 시각(대기 시작 시각으로 시작). */
  lastGrowthAt: number;
  waitMs: number;
  idleMs?: number;
}): ShellWaitVerdict | undefined => {
  if (!st.running) return "exited";
  if (st.matched) return "matched";
  if (st.steered === true) return "steered";
  if (st.noticed === true) return "noticed";
  if (st.idleMs !== undefined && st.now - st.lastGrowthAt >= st.idleMs) return "idle";
  if (st.now - st.waitStartedAt >= st.waitMs) return "timeout";
  return undefined;
};

const SHELL_WAIT_POLL_MS = 200;

const makeFileOpsTools = (
  base: string,
  threadKey: string,
  includeWebSearch: boolean,
  /** 턴/매니저 중단 신호 — /stop·취소가 실행 중인 포그라운드 셸까지 끊게 한다(G, 2026-07-28). */
  abortSignal?: AbortSignal,
  /** 주어지면 `Read` 는 **이 경로들만** 연다(중립 턴의 첨부 — 아래 `readsOnly`). */
  readAllow?: ReadonlySet<string>,
) => {
  // ★이 Map 이 곧 "턴 스코프" — createFileOpsMcpServer 가 턴마다 새로 호출되므로
  //  (openai-codex-oauth.ts:490) 클로저 하나가 그 턴의 수명과 정확히 일치한다.
  //  턴이 끝나면 서버·브리지가 close 되며 통째로 사라진다 = 누수·교차오염 0.
  const turnReadCache = new Map<
    string,
    { sig: string; lines: number; bytes: number; stubs: number }
  >();
  // β — 벽 아닌 해소만. 상대경로 → base 기준, 절대경로 → 그대로(home/프로젝트 밖 허용).
  const resolvePath = (target: string): string =>
    path.isAbsolute(target) ? target : path.resolve(base, target);

  // 검색 도구의 취소 신호 — 턴(/stop, 팩토리)과 **이 도구 호출 자체**(MCP 요청 취소) 둘 중 하나면 취소다.
  //  BashOutput·WebFetch 와 같은 정책(두 신호를 듣는다). 판정은 오류 모양이 아니라 이 신호의 상태로 한다.
  const searchSignal = (extra: unknown): AbortSignal | undefined => {
    const signals = [abortSignal, (extra as { signal?: AbortSignal } | undefined)?.signal].filter(
      (x): x is AbortSignal => x !== undefined,
    );
    return signals.length === 0 ? undefined : AbortSignal.any(signals);
  };
  // 함수로 묻는다 — 시작 전 검사 뒤 TS 가 `aborted` 를 false 로 좁혀 두면, await 뒤 다시 묻는 판정이 타입상 «불가능» 이 된다.
  const isAborted = (s: AbortSignal | undefined): boolean => s?.aborted === true;
  // ★취소를 «결과 없음» 으로 읽히게 하지 않는다 — 빈 목록·부분 결과 대신 중단이라고 말한다.
  const searchCancelled = (): ReturnType<typeof errText> =>
    errText("검색이 취소되었습니다 — 결과 없음이 아니라 중단입니다(부분 결과도 버렸습니다).");

  // ─── Read 도구 ─────────────────────────────────────────────────────────
  const readText = (text: string, read: ActivityRead) => ({
    content: [{ type: "text" as const, text, _meta: { [READ_RESULT_META]: read } }],
  });
  const readTool = tool(
    "Read",
    "파일 본문을 읽어 반환합니다. 상대경로는 현재 작업폴더(프로젝트/홈) 기준, 절대경로면 밖도 허용. limit 미지정 시 2000 라인. offset 은 1-based. " +
      "본문이 반환 상한에 걸려 잘리면 이어 읽을 byteOffset 을 알려 줍니다 — 그 값을 offset 대신 주면 그 바이트 위치(긴 줄의 중간 포함)부터 이어 읽습니다.",
    {
      path: z.string().min(1),
      offset: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(50_000).optional(),
      byteOffset: z.number().int().min(0).optional(),
    },
    async (args) => {
      try {
        const abs = resolvePath(args.path);
        // ★허용 목록이 있으면 그 밖은 열지 않는다 — **stat 도 하기 전에**(존재 여부도 새면 안 된다).
        if (readAllow !== undefined && !readAllow.has(path.resolve(abs))) {
          return errText(`이 턴에서는 첨부된 파일만 읽을 수 있습니다: ${args.path}`);
        }
        if (args.offset !== undefined && args.byteOffset !== undefined) {
          return errText("offset 과 byteOffset 은 함께 줄 수 없습니다 — 이어 읽기는 byteOffset 만 주세요.");
        }
        const stat = await fs.stat(abs);
        if (!stat.isFile()) {
          return errText(`path 가 파일이 아닙니다: ${abs}`);
        }
        // ★턴 스코프 읽기 캐시 (2026-07-27) — 같은 턴에서 같은 구간을 또 읽으면 본문을 다시
        //  주지 않는다. 실측(codex Read 933건): 12%(114건)가 **같은 턴 안** 재읽기였고, 한
        //  파일을 같은 초에 3번 읽는 경우까지 있었다. 그 내용은 이미 그 턴의 누적 입력에
        //  들어 있으므로 순수 낭비다 — codex 는 매 iteration 히스토리를 통째로 재전송해서
        //  중복 본문이 iteration 수만큼 곱해진다.
        //  ★무효화는 추측이 아니라 관측으로: mtime+size 가 그대로일 때만 캐시 적중.
        //   파일이 바뀌었으면 정상적으로 다시 읽는다(오래된 내용을 쥐여주지 않는다).
        //  ★탈출구: 같은 키에 스텁을 2회까지만 준다. 그 이상 물으면 앞선 결과가 실제로
        //   컨텍스트에서 사라진 것으로 보고 본문을 다시 준다(스텁 무한루프 방지).
        const ck = `${abs}\u0000${args.offset ?? 1}\u0000${args.limit ?? DEFAULT_READ_LIMIT}` +
          (args.byteOffset !== undefined ? `\u0000b${args.byteOffset}` : "");
        const sig = `${stat.mtimeMs}:${stat.size}`;
        const hit = turnReadCache.get(ck);
        if (
          hit !== undefined &&
          hit.sig === sig &&
          hit.bytes >= READ_CACHE_MIN_BYTES &&
          hit.stubs < READ_CACHE_MAX_STUBS
        ) {
          hit.stubs += 1;
          return readText(
            `(이 턴에서 이미 읽은 파일입니다 — 파일이 그대로라 본문을 다시 싣지 않습니다.)\n` +
              `path=${abs}${args.offset !== undefined ? `, offset=${args.offset}` : ""}${args.byteOffset !== undefined ? `, byteOffset=${args.byteOffset}` : ""} · ${hit.lines}줄\n` +
              `앞서 이 턴에서 반환한 내용을 그대로 사용하세요. 다시 확인이 꼭 필요하면 한 번 더 호출하면 본문을 줍니다.`,
            { kind: "notice" },
          );
        }
        // ★이미지는 **비전 채널로** 답한다 (2026-08-01, 라이브 사고).
        //  종전엔 무조건 `readFile(utf8)` 이라 JPEG 이 깨진 텍스트로 나갔고, 그게
        //  **성공으로** 반환됐다. 모델은 "판독 불가" 라 답하는데 호출한 앱은 정상 응답으로
        //  받아 캐시에 저장했다 — 사흘간 캐시 오염·workspace 초기화로 세 번 오진했다.
        //  claude 는 네이티브 Read 가 비전으로 처리하는데 codex 만 이랬다(어댑터 비대칭 =
        //  "모든 기능 LLM 무관" 위반). 어댑터가 이 블록을 input_image 로 옮긴다.
        //  ★실패를 성공으로 답하지 않는 것이 핵심이다 — 비전 미지원보다 미지원을
        //   성공이라 답하는 것이 훨씬 해롭다.
        // 이미지 판정엔 16B 면 되지만, 아래 텍스트 여부 판정은 표본이 더 필요하다
        // (앞부분만 우연히 ASCII 인 바이너리가 있다). 한 번만 읽어 둘 다 쓴다.
        const headBuf = Buffer.alloc(Math.min(BINARY_SNIFF_BYTES, stat.size));
        if (headBuf.length > 0) {
          const fh = await fs.open(abs, "r");
          try {
            await fh.read(headBuf, 0, headBuf.length, 0);
          } finally {
            await fh.close();
          }
        }
        const imageMime = sniffImageMime(headBuf);
        if (imageMime !== null) {
          if (stat.size > MAX_INLINE_IMAGE_BYTES) {
            return errText(
              `이미지가 너무 큽니다(${Math.round(stat.size / 1024)}KB > ${MAX_INLINE_IMAGE_BYTES / 1024 / 1024}MB) — ` +
                `비전 채널로 실을 수 없습니다. path=${abs}`,
            );
          }
          const b64 = (await fs.readFile(abs)).toString("base64");
          return {
            content: [
              {
                type: "text" as const,
                _meta: { [READ_RESULT_META]: { kind: "non-text" } },
                text: `이미지를 비전 채널로 첨부했습니다(${imageMime}, ${Math.round(stat.size / 1024)}KB). path=${abs}`,
              },
              { type: "image" as const, data: b64, mimeType: imageMime },
            ],
          };
        }
        // ★텍스트가 아니면 **본문 대신 사실을 준다** (2026-08-10). 깨진 UTF-8 을 성공으로
        //  돌려주면 비서가 그걸 재료로 헛다리를 짚는다(2026-08-01 이미지 사고와 같은 부류).
        //  도구 이름을 열거해 주지는 않는다 — 파일 종류마다 맞는 도구가 다르고 그 판단은
        //  모델이 하는 게 맞다(목록을 박으면 그게 또 손으로 관리하는 목록이 된다).
        if (looksBinary(headBuf)) {
          return readText(
            `이 파일은 텍스트가 아닙니다 — 본문을 싣지 않았습니다.\n` +
              `path=${abs} · ${humanBytes(stat.size)}\n` +
              `내용을 확인하려면 Bash 로 그 형식에 맞는 도구를 쓰세요(예: 무엇인지부터 알아보려면 \`file\`).`,
            { kind: "non-text" },
          );
        }
        const limit = args.limit ?? DEFAULT_READ_LIMIT;
        if (!abs.endsWith(".ipynb")) {
          // ★텍스트는 **요청 구간만 스트림으로** 읽는다(2026-12-12) — 메모리는 파일 크기가 아니라
          //  반환 상한에 비례한다. 상한 이하 구간의 본문·관측은 종전 전체 적재와 같다(read-text-range.ts).
          const r = await readTextRange(abs, {
            ...(args.byteOffset !== undefined ? { byteOffset: args.byteOffset } : { line: args.offset ?? 1 }),
            limit,
            maxChars: READ_BODY_HARD_CAP,
          });
          // 캐시 적재(턴 스코프). 상한을 둬 긴 턴에서도 Map 이 무한 증가하지 않는다.
          if (turnReadCache.size >= READ_CACHE_MAX_ENTRIES) turnReadCache.clear();
          turnReadCache.set(ck, { sig, lines: r.cacheLines, bytes: r.cacheBytes, stubs: 0 });
          return readText(r.text, r.read);
        }
        // ★노트북(.ipynb)은 **셀 단위로 편다** (2026-08-09). 원본 JSON 은 base64 이미지·
        //  실행 메타로 부풀어 있어 그대로 읽으면 컨텍스트만 태우고 코드가 안 보인다.
        //  claude 빌트인 Read 가 하던 일이라, 우리 도구로 일원화하려면 여기 있어야 한다
        //  (없으면 원칙 1 "슈퍼셋 — 누락은 버그" 위반).
        //  ★JSON 전체 파싱이 필요해 통째로 올린다 — 그래서 크기 상한을 넘으면 올리지 않고 말한다.
        if (args.byteOffset !== undefined) {
          return errText(`byteOffset 은 .ipynb 에 쓸 수 없습니다(셀 단위로 편 결과는 파일 바이트와 대응하지 않습니다) — offset/limit 을 쓰세요. path=${abs}`);
        }
        if (stat.size > MAX_NOTEBOOK_BYTES) {
          return errText(
            `노트북이 너무 커서 셀 단위로 펴지 않았습니다(${humanBytes(stat.size)} > ${humanBytes(MAX_NOTEBOOK_BYTES)}) — ` +
              `전체를 메모리에 올려야 해서입니다. Bash 로 필요한 부분만 보세요(예: \`jq '.cells[0:5]'\`). path=${abs}`,
          );
        }
        const raw = await fs.readFile(abs, "utf8");
        const lines = flattenNotebook(raw).split("\n");
        const start = (args.offset ?? 1) - 1;
        const slice = lines.slice(start, start + limit);
        let body = slice.join("\n");
        if (body.length > READ_BODY_HARD_CAP) {
          body = `${body.slice(0, READ_BODY_HARD_CAP - 1)}…`;
        }
        // 캐시 적재(턴 스코프). 상한을 둬 긴 턴에서도 Map 이 무한 증가하지 않는다.
        if (turnReadCache.size >= READ_CACHE_MAX_ENTRIES) turnReadCache.clear();
        turnReadCache.set(ck, { sig, lines: slice.length, bytes: body.length, stubs: 0 });
        return readText(body, { kind: "unknown" });
      } catch (e) {
        return errText(e instanceof Error ? e.message : String(e));
      }
    },
  );

  // ─── Glob 도구 ─────────────────────────────────────────────────────────
  // ripgrep `--files -g <pattern>` 위임. 매칭 파일 경로 string[] 반환. cwd 미지정 시 base.
  const globTool = tool(
    "Glob",
    "글로브 패턴으로 파일 경로를 찾습니다. cwd 미지정 시 현재 작업폴더(프로젝트/홈). **최근 수정 순**, 최대 1000개.",
    {
      pattern: z.string().min(1),
      cwd: z.string().optional(),
    },
    async (args, extra) => {
      const signal = searchSignal(extra);
      // 시작 전 취소면 rg 를 띄우지 않는다(execFile 은 이미 취소된 신호로도 일단 띄운 뒤 죽인다).
      if (isAborted(signal)) return searchCancelled();
      try {
        const cwd = args.cwd !== undefined ? resolvePath(args.cwd) : base;
        // rg `--files` = cwd 내 모든 파일 나열 (.gitignore 존중), `-g <pattern>` 으로 필터.
        const { stdout, overflowed } = await rgCollect(["--files", "-g", args.pattern, cwd], GLOB_MAX_BUFFER, signal);
        const lines = stdout.split("\n").filter((l) => l.length > 0);
        // ★**최근 수정 순**으로 준다 (2026-08-09). claude 빌트인 Glob 이 그렇게 주고, 그게
        //  실제로 유용하다 — "방금 건드린 파일" 이 위로 온다. rg 는 파일시스템 순서라
        //  같은 질문에 어댑터마다 다른 순서가 나왔다(일원화하려면 순서도 같아야 한다).
        //  stat 실패(경합 중 삭제 등)는 0 으로 떨어뜨려 뒤로 보낸다 — 목록이 통째로 죽지 않게.
        // ★**전체를 정렬한 뒤** 자른다 (2026-08-09 적대 검토 ③). 종전엔 rg 의 파일시스템
        //  순서로 앞 1000개를 뽑고 그 안에서만 정렬해서, 매칭이 1000개를 넘으면
        //  "방금 건드린 파일이 위로 온다" 가 **거짓**이었다(claude 빌트인은 전체 최신순).
        const withMtime = await Promise.all(
          lines.map(async (f) => {
            try {
              return { f, m: (await fs.stat(f)).mtimeMs };
            } catch {
              return { f, m: 0 };
            }
          }),
        );
        // rg 가 끝난 뒤 mtime 조회 중 취소됐으면 결과를 버린다(진행 중 stat 은 끊지 않는다 — 자식 프로세스가 없다).
        if (isAborted(signal)) return searchCancelled();
        withMtime.sort((a, b) => b.m - a.m);
        const files = withMtime.slice(0, GLOB_MAX_RESULTS).map((x) => x.f);
        // ★잘렸으면 **말한다** — Grep 은 말하는데 Glob 만 침묵하면 같은 커밋 안에서
        //  원칙이 갈린다. 조용한 절단은 모델이 "그게 전부" 로 읽는다.
        return okText(
          JSON.stringify(
            withMtime.length > files.length || overflowed
              ? { results: files, truncated: true, total: overflowed ? `${String(withMtime.length)}+` : withMtime.length }
              : files,
          ),
        );
      } catch (e) {
        if (isAborted(signal)) return searchCancelled(); // 취소가 먼저다 — 부분 출력·다른 오류로 읽히지 않게.
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("ENOENT")) {
          forgetRipgrep(rgPath()); // 죽었다 — 기억을 지워 다음 호출이 다시 찾는다.
          return errText(
            `ripgrep(rg) 을 못 찾았습니다 — \`npm run doctor\` 를 돌리면 자동으로 받아 둡니다. (원본: ${msg})`,
          );
        }
        return errText(msg);
      }
    },
  );

  // ─── 노트북 평탄화 ────────────────────────────────────────────────────
  /**
   * `.ipynb` 를 사람이 읽는 형태로 편다 — 셀 번호·종류·소스, 그리고 **출력 요약**.
   *
   * 원본 JSON 을 그대로 주면 셀 하나가 base64 이미지 수십 KB 일 수 있고 `execution_count`
   * 같은 메타가 코드보다 많다. 파싱 실패는 **원문으로 폴백**한다 — 읽기가 실패하는 것보다
   * 원본이라도 보이는 게 낫다(깨진 노트북도 고쳐야 할 대상이다).
   */
  const flattenNotebook = (raw: string): string => {
    try {
      const nb = JSON.parse(raw) as {
        cells?: Array<{
          cell_type?: string;
          source?: string[] | string;
          outputs?: Array<Record<string, unknown>>;
        }>;
      };
      if (!Array.isArray(nb.cells)) return raw;
      const out: string[] = [];
      nb.cells.forEach((c, i) => {
        const src = Array.isArray(c.source) ? c.source.join("") : (c.source ?? "");
        out.push(`# ── cell ${i + 1} [${c.cell_type ?? "?"}] ──`);
        out.push(src.replace(/\n$/, ""));
        for (const o of c.outputs ?? []) {
          const text = o["text"];
          const data = o["data"] as Record<string, unknown> | undefined;
          const asText = Array.isArray(text)
            ? (text as string[]).join("")
            : typeof text === "string"
              ? text
              : typeof data?.["text/plain"] === "string"
                ? (data["text/plain"] as string)
                : Array.isArray(data?.["text/plain"])
                  ? (data["text/plain"] as string[]).join("")
                  : undefined;
          if (asText !== undefined && asText.trim() !== "") {
            out.push(`#   out: ${asText.trim().slice(0, 2000)}`);
          } else if (data !== undefined && Object.keys(data).length > 0) {
            // 이미지 등 — 있다는 사실만 남기고 본문은 싣지 않는다(컨텍스트 보호).
            out.push(`#   out: <${Object.keys(data).join(", ")}>`);
          }
          const err = o["ename"];
          if (typeof err === "string") out.push(`#   error: ${err}: ${String(o["evalue"] ?? "")}`);
        }
      });
      return out.join("\n");
    } catch {
      return raw;
    }
  };

  // ─── Grep 도구 ─────────────────────────────────────────────────────────
  // ripgrep 직접 호출. path 미지정 시 base. glob 으로 파일 필터.
  const grepTool = tool(
    "Grep",
    "ripgrep 으로 코드/파일을 검색합니다. path 미지정 시 현재 작업폴더(프로젝트/홈). " +
      "output_mode: content(매칭 라인, 기본) · files_with_matches(파일 경로만) · count(파일별 개수). " +
      "-A/-B/-C 는 content 에서만 의미가 있습니다. head_limit 로 결과를 잘라 컨텍스트를 아끼세요.",
    {
      pattern: z.string().min(1),
      path: z.string().optional(),
      glob: z.string().optional(),
      /** 파일 종류 필터(ripgrep --type) — 예: ts, py, rust. glob 보다 빠르다. */
      type: z.string().optional(),
      output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
      /** 대소문자 무시. */
      "-i": z.boolean().optional(),
      /** content 모드에서 줄 번호 표시(기본 켬 — 끄려면 false). */
      "-n": z.boolean().optional(),
      /** 매칭 뒤/앞/양쪽 컨텍스트 줄 수(content 모드 전용). */
      "-A": z.number().int().min(0).max(50).optional(),
      "-B": z.number().int().min(0).max(50).optional(),
      "-C": z.number().int().min(0).max(50).optional(),
      /** 여러 줄에 걸친 패턴 매칭(. 이 개행에도 매칭). */
      multiline: z.boolean().optional(),
      /** 앞에서 N 개만 반환 — 넓은 검색의 컨텍스트 폭주를 모델이 직접 막을 수 있게. */
      head_limit: z.number().int().min(1).max(10_000).optional(),
    },
    async (args, extra) => {
      const signal = searchSignal(extra);
      if (isAborted(signal)) return searchCancelled(); // 시작 전 취소 — rg 를 띄우지 않는다(Glob 과 같다).
      try {
        const searchPath =
          args.path !== undefined ? resolvePath(args.path) : base;
        const mode = args.output_mode ?? "content";
        const rgArgs = ["--no-heading", "--color=never"];
        if (mode === "files_with_matches") rgArgs.push("-l");
        else if (mode === "count") rgArgs.push("-c");
        else if (args["-n"] !== false) rgArgs.push("-n");
        if (args["-i"] === true) rgArgs.push("-i");
        if (args.multiline === true) rgArgs.push("-U", "--multiline-dotall");
        // ★**빈 문자열도 걸러야 한다** (2026-08-09 윈도우 실측). 모델은 선택적 인자를
        //  `""` 로 채우는 일이 흔한데, 그걸 그대로 `rg --type ""` 로 넘기면 rg 가 에러를
        //  내고 검색이 통째로 실패한다. `undefined` 만 보던 것이 원인 — 스키마가 optional
        //  이라고 해서 빈 값이 안 온다는 뜻은 아니다.
        const glob = args.glob?.trim();
        const type = args.type?.trim();
        if (glob !== undefined && glob !== "") rgArgs.push("--glob", glob);
        if (type !== undefined && type !== "") rgArgs.push("--type", type);
        // 컨텍스트 줄은 content 모드에서만 의미가 있다 — `-l`/`-c` 와 함께 주면 rg 가
        // **조용히 무시한다**(에러가 아니다, rg 15.1.0 실측). 조용한 무시는 "왜 컨텍스트가
        // 없지" 로 돌아오므로 여기서 아예 안 넘긴다.
        if (mode === "content") {
          if (args["-C"] !== undefined) rgArgs.push("-C", String(args["-C"]));
          else {
            if (args["-A"] !== undefined) rgArgs.push("-A", String(args["-A"]));
            if (args["-B"] !== undefined) rgArgs.push("-B", String(args["-B"]));
          }
        }
        rgArgs.push("-e", args.pattern, searchPath);
        const { stdout, overflowed } = await rgCollect(rgArgs, GREP_MAX_BUFFER, signal); // 1 = 매칭 없음(정상) · 상한이면 받은 데까지
        if (isAborted(signal)) return searchCancelled(); // rg 종료 뒤 반환 전 취소 — 결과를 버린다(Glob 과 같다).
        const lines = stdout.split("\n").filter((l) => l.length > 0);
        // ★상한이 둘이다: 모델이 지정한 head_limit(의도)과 우리 안전망(GREP_MAX_LINES).
        //  둘 중 작은 쪽을 쓰고, **잘렸으면 말한다** — 조용히 자르면 모델이 "그게 전부" 로 읽는다.
        const cap = Math.min(args.head_limit ?? GREP_MAX_LINES, GREP_MAX_LINES);
        const sliced = lines.slice(0, cap);
        const truncated = lines.length > sliced.length || overflowed;
        return okText(
          JSON.stringify(
            truncated
              ? { mode, results: sliced, truncated: true, total: overflowed ? `${String(lines.length)}+` : lines.length }
              : sliced,
          ),
        );
      } catch (e) {
        if (isAborted(signal)) return searchCancelled(); // 취소가 먼저다(Glob 과 같다).
        const msg = e instanceof Error ? e.message : String(e);
        // ripgrep 부재 케이스 별도 hint.
        if (msg.includes("ENOENT")) {
          forgetRipgrep(rgPath()); // 죽었다 — 기억을 지워 다음 호출이 다시 찾는다.
          return errText(
            `ripgrep(rg) 을 못 찾았습니다 — \`npm run doctor\` 를 돌리면 자동으로 받아 둡니다. (원본: ${msg})`,
          );
        }
        return errText(msg);
      }
    },
  );

  // ─── Write 도구 (V5.6) ─────────────────────────────────────────────────
  // 파일 전체 덮어쓰기. 디렉터리 부재 시 fs.mkdir({recursive:true}) 자동 생성.
  const writeTool = tool(
    "Write",
    "파일을 작성합니다 (전체 덮어쓰기). 상대경로는 현재 작업폴더 기준, 절대경로면 밖도 허용. 부모 디렉터리 부재 시 자동 생성.",
    {
      path: z.string().min(1),
      content: z.string(),
    },
    async (args) => {
      try {
        const abs = resolvePath(args.path);
        // 부모 디렉터리 ensure. recursive:true 라 이미 존재해도 무해.
        const dir = path.dirname(abs);
        await fs.mkdir(dir, { recursive: true });
        await withFileMutation(abs, () => fs.writeFile(abs, args.content, "utf8"));
        return okText(`Wrote ${args.content.length} chars to ${abs}.`);
      } catch (e) {
        return errText(e instanceof Error ? e.message : String(e));
      }
    },
  );

  // ─── Edit 도구 (V5.6) ──────────────────────────────────────────────────
  // 부분 교체. old_string 0/다수 매칭 시 명확 에러 (replace_all=false 디폴트).
  const editTool = tool(
    "Edit",
    "파일 안의 부분 문자열 교체. old_string 이 0 또는 다수 매칭이면 (replace_all=false 디폴트 시) reject.",
    {
      path: z.string().min(1),
      old_string: z.string().min(1),
      new_string: z.string(),
      replace_all: z.boolean().optional(),
    },
    async (args) => {
      try {
        const abs = resolvePath(args.path);
        return await withFileMutation(abs, async () => {
          const stat = await fs.stat(abs);
          if (!stat.isFile()) {
            return errText(`path 가 파일이 아닙니다: ${abs}`);
          }
          const raw = await fs.readFile(abs);
          const original = raw.toString("utf8");
          // ★UTF-8 이 아닌 파일(CP949 등)은 고치지 않는다 — 풀었다 다시 쓰면 못 읽은 바이트가 U+FFFD 로 바뀌어 **영구 손상**된다
          //  (2026-10-09 적대 검토: 한글 CP949 파일이 «성공» 보고와 함께 깨졌다). 무손실로 되돌아오는지만 본다.
          if (!Buffer.from(original, "utf8").equals(raw)) {
            return errText(
              `UTF-8 이 아닌 파일이라 Edit 로 고치지 않습니다(그대로 다시 쓰면 글자가 깨집니다): ${abs}. ` +
                "인코딩을 아는 도구(예: iconv 로 변환 후 수정)로 다뤄 주세요.",
            );
          }
          // 매칭 카운트 — split 길이 - 1 = 발생 횟수.
          const occurrences = original.split(args.old_string).length - 1;
          if (occurrences === 0) {
            return errText(
              `old_string 이 파일에 없습니다 (path: ${abs}). 사용자 의도 확인 필요.`,
            );
          }
          const replaceAll = args.replace_all === true;
          if (occurrences > 1 && !replaceAll) {
            return errText(
              `old_string 이 ${occurrences}회 매칭됩니다. replace_all=true 명시 또는 더 구체적인 old_string 필요 (path: ${abs}).`,
            );
          }
          const next = replaceAll
            ? original.split(args.old_string).join(args.new_string)
            : original.replace(args.old_string, () => args.new_string); // ★함수로 넘긴다 — 문자열이면 `$&`·`$'` 가 치환 패턴으로 해석돼 파일 뒷부분이 끼어든다
          await fs.writeFile(abs, next, "utf8");
          return okText(
            `Edited ${abs} — replaced ${replaceAll ? occurrences : 1} occurrence(s).`,
          );
        });
      } catch (e) {
        return errText(e instanceof Error ? e.message : String(e));
      }
    },
  );

  // ─── Bash 도구 (V5.7) ──────────────────────────────────────────────────
  // 임의 셸 명령 실행. `execFile("sh", ["-c", cmd], {cwd: base, timeout, maxBuffer})`.
  // cwd 기본 = base (β — 만능 비서 작업 위치, 프로젝트 진입 시 그 폴더. `cd`/절대경로로
  // 밖 접근은 벽 없이 허용, 위험 경로는 sysprompt prompt-gated).
  const bashTool = tool(
    "Bash",
    `셸 명령을 실행합니다 (${SHELL.label} 로 실행). timeout 디폴트 120s / max 600s. stdout/stderr 각 1MB cap. 각 호출은 기본 작업폴더에서 시작합니다. Read로 다른 폴더의 파일을 읽거나 이전 Bash에서 cd해도 다음 호출의 cwd는 바뀌지 않습니다. 다른 폴더의 명령은 같은 호출에서 cd한 뒤 실행하거나 절대경로를 사용하세요. **긴 명령(빌드·서버·스크립트)은 \`run_in_background: true\` 로 띄우면 즉시 bash_id 를 받고 막히지 않는다 — 이후 BashOutput(wait_seconds) 로 기다리고, KillShell 로 종료.** 데몬의 비밀 환경변수(이름에 KEY·TOKEN·SECRET·PASSWORD 등)는 셸에 넘어가지 않습니다 — 키가 꼭 필요하면 **명령 텍스트에 적지 말고**(대화 기록에 남는다) 키 파일 경로를 쓰거나, 사용자가 직접 실행하도록 알리세요.`,
    {
      command: z.string().min(1),
      timeout: z.number().int().min(1).optional().describe("타임아웃 (초 단위, 기본 120, 최대 600)"),
      description: z
        .string()
        .optional()
        .describe("이 명령이 하는 일을 짧게(5~10단어). run_in_background 로 띄우면 백그라운드 작업 목록·셸 카드에 이 문구가 이름으로 보인다"),
      run_in_background: z.boolean().optional(),
    },
    async (args) => {
      // V5.7 안전 가드 1 — DISALLOWED_TOOLS pre-check (정책 진실 소스 1개 박기).
      // (a) "Bash" 자체 차단 시 — 도구 명시 거부.
      // (b) command 내 차단 토큰 매칭 시 — 명령 본문 거부.
      if (DISALLOWED_TOOLS.includes("Bash")) {
        return errText(`Bash 도구가 DISALLOWED_TOOLS 에 박혀 있어 거부됨.`);
      }
      for (const banned of DISALLOWED_TOOLS) {
        if (banned !== "Bash" && args.command.includes(banned)) {
          return errText(
            `command 에 DISALLOWED_TOOLS 토큰("${banned}") 포함 — 거부.`,
          );
        }
      }

      // 백그라운드 실행 — 즉시 bash_id 반환(안 막힘). timeout 미적용(완료/Kill 까지 돎).
      if (args.run_in_background === true) {
        const id = await launchBgShell(args.command, base, threadKey, args.description);
        return okText(
          `백그라운드 실행 시작 (bash_id: ${id}). ` +
            `BashOutput({ bash_id: "${id}", wait_seconds: … }) 로 끝날 때까지 기다리고(되묻지 말고 한 번에), KillShell 로 종료.`,
        );
      }

      // V5.7 안전 가드 2 — timeout clamp. ★param 은 *초* 단위(설명·모델 기대와 일치). 예전엔
      // ms 로 써서 모델이 `timeout:120`(120초 의도)을 넘기면 120ms→즉시 SIGKILL 이었다(2026-07-10).
      const timeoutSec = args.timeout ?? BASH_DEFAULT_TIMEOUT_MS / 1000;
      const timeout = Math.min(timeoutSec * 1000, BASH_MAX_TIMEOUT_MS);

      // ★포그라운드 셸을 **그룹장**으로 띄운다 (G, 2026-07-28).
      //  종전엔 execFile 의 내장 timeout 이 **직계 자식(sh)만** 죽여, `sh -c "node srv.js"`
      //  의 손자는 그대로 살아남았다(라이브 고아 1건 실측: 10일 생존·포트 3911 점유).
      //  ★execFile 은 detached 옵션을 **전달하지 않는다**(실측: pgid 가 부모 그룹으로 남아
      //   process.kill(-pid) 이 ESRCH). 그래서 백그라운드 셸(launchBgShell)과 동형으로
      //   spawn 을 직접 쓴다 — 그래야 setsid 가 걸려 그룹 전체를 정리할 수 있다.
      //  ★detach 는 "부모가 죽어도 살아남음"이므로 추적 집합에 넣어 exit 훅 리퍼가 덮는다.
      const child = spawn(
        SHELL.bin,
        SHELL.argsFor(args.command),
        // 시크릿을 지운 env — 백그라운드 셸(launchBgShell)과 같은 판정(`buildChildEnv`).
        shellSpawnOptions(SHELL, { cwd: base, env: buildChildEnv() }, { processGroup: true }),
      );
      const childPid = child.pid ?? -1;
      if (childPid > 1) {
        FOREGROUND_SHELL_PIDS.add(childPid);
        ensureBgShellExitHook();
      }
      // 셸은 끝났는데 같은 그룹에 남은 자식 때문에 출력을 더 기다리는 중일 때만 채워진다 — 그때 그룹을 죽이면 여기서 끝낸다.
      let finishAfterKill: (() => void) | undefined;
      const killGroup = (): void => {
        if (childPid > 1) void killTree(childPid, "SIGKILL");
        else child.kill("SIGKILL"); // spawn 실패(pid 미할당) 방어 — 그룹 시그널 금지.
        // ★셸이 먼저 끝나 그룹의 남은 자식을 기다리던 중이면, 그룹을 죽여도 새 세션으로 빠진 손자가 파이프를 쥐어 `close` 가
        //  영영 안 온다 — 남은 자식과 setsid 손자가 함께 있을 때 시한·/stop 이 듣지 않았다(2026-10-10 재검토). 죽였으면 끝낸다.
        finishAfterKill?.();
      };

      // stdout/stderr 수집 — cap 초과 시 즉시 죽이고 maxBuffer 로 보고(execFile 동형).
      let outBuf = "", errBuf = "", outBytes = 0, errBytes = 0;
      let overflow = false, timedOut = false, abortedByUser = false;
      // 스트림별 디코더 — Windows 의 OEM 코드 페이지 출력(ping·`echo 한글`)을 줄마다 가른다(`shell-output-decoder.ts`). 상한은 원바이트로 그대로.
      const outDec = createShellOutputDecoder();
      const errDec = createShellOutputDecoder();
      const collect = (chunk: Buffer, which: "out" | "err"): void => {
        const n = chunk.length;
        if (which === "out") { outBytes += n; const t = outDec.write(chunk); if (outBuf.length < BASH_MAX_BUFFER_BYTES * 2) outBuf += t; }
        else { errBytes += n; const t = errDec.write(chunk); if (errBuf.length < BASH_MAX_BUFFER_BYTES * 2) errBuf += t; }
        if (!overflow && (outBytes > BASH_MAX_BUFFER_BYTES || errBytes > BASH_MAX_BUFFER_BYTES)) {
          overflow = true;
          killGroup();
        }
      };
      child.stdout?.on("data", (c: Buffer) => collect(c, "out"));
      child.stderr?.on("data", (c: Buffer) => collect(c, "err"));

      // timeout 은 우리가 소유한다(내장은 직계 자식만 죽임 = 위 구멍).
      const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeout);
      const onAbort = (): void => { abortedByUser = true; killGroup(); };
      abortSignal?.addEventListener("abort", onAbort, { once: true });

      const finished = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; err?: Error }>(
        (resolve) => {
          child.once("error", (err) => resolve({ code: null, signal: null, err }));
          child.once("close", (code, signal) => resolve({ code, signal }));
          // ★`close` 는 **모든 출력 파이프가 닫혀야** 온다 — 새 세션으로 빠진 손자(setsid·데몬화)가 파이프를 쥐면 영영 안 온다.
          //  그러면 시한·/stop 이 그룹을 죽여도 이 도구가 끝나지 않았다(2026-10-09 적대 검토: timeout 3초에 12초+ 매달림).
          //  셸이 끝났으면 짧게 기다렸다가 파이프를 끊고 끝낸다 — 백그라운드 셸이 이미 쓰는 «종료 + 200ms» 와 같다.
          // ★단, **같은 그룹에 아직 남은 자식**이 있으면(`cmd &` 처럼 셸이 띄우고 먼저 끝난 것) 종전대로 출력이 끝나기(또는 시한)를
          //  기다린다 — 끊으면 그 출력을 잃고 «exit 0» 으로 보고했다(2026-10-09 재검토). 끊는 것은 새 세션으로 **빠져나간** 손자뿐이다.
          child.once("exit", (code, signal) => {
            if (process.platform !== "win32" && childPid > 1) {
              try {
                process.kill(-childPid, 0);
                finishAfterKill = () => {
                  finishAfterKill = undefined;
                  setTimeout(() => {
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                    resolve({ code, signal });
                  }, 200).unref?.();
                };
                return; // 그룹에 남은 게 있다 — close·시한·/stop 이 끝낸다
              } catch {
                /* 그룹이 비었다 — 파이프를 쥔 건 그룹 밖(새 세션)이다 */
              }
            }
            setTimeout(() => {
              child.stdout?.destroy();
              child.stderr?.destroy();
              resolve({ code, signal });
            }, 200).unref?.();
          });
        },
      );
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
      if (childPid > 1) FOREGROUND_SHELL_PIDS.delete(childPid);
      // 결과를 만드는 한 곳 — close·error·exit+200ms·finishAfterKill 이 모두 여기로 모인다. 잡아 둔 미완 줄을 확정한다.
      { const t = outDec.end(); if (outBuf.length < BASH_MAX_BUFFER_BYTES * 2) outBuf += t; }
      { const t = errDec.end(); if (errBuf.length < BASH_MAX_BUFFER_BYTES * 2) errBuf += t; }

      const out = truncateBashOutput(outBuf);
      const err = truncateBashOutput(errBuf);
      const outWithMarker =
        overflow && !out.endsWith(BASH_TRUNCATE_MARKER) ? `${out}${BASH_TRUNCATE_MARKER}` : out;
      const errWithMarker =
        overflow && err.length > 0 && !err.endsWith(BASH_TRUNCATE_MARKER)
          ? `${err}${BASH_TRUNCATE_MARKER}`
          : err;
      const parts: string[] = [];
      if (outWithMarker.length > 0) parts.push(`stdout:\n${outWithMarker}`);
      if (errWithMarker.length > 0) parts.push(`stderr:\n${errWithMarker}`);
      if (timedOut) {
        parts.push(
          `Error: timeout — command 이 ${Math.round(timeout / 1000)}s 안에 끝나지 않아 SIGKILL 로 종료됨.`,
        );
      } else if (abortedByUser) {
        parts.push(`Error: 중단됨 — 사용자/상위 취소로 셸(프로세스 그룹)을 SIGKILL 했습니다.`);
      } else if (overflow) {
        parts.push(`Error: maxBuffer 초과 (1MB) — stdout/stderr truncated.`);
      } else if (finished.err !== undefined) {
        parts.push(`Error: ${finished.err.message}`);
      } else if (finished.code === null) {
        // ★종료 코드가 없는 종료는 «성공(0)» 이 아니다 — 셸이 시그널로 죽은 것이다(밖에서 보낸 kill·OOM). 종전 `code ?? 0` 은
        //  이를 `exit code: 0` 으로 보고했다(2026-12-18 실측). 백그라운드 셸(`close` 의 bySignal)과 같은 취지다.
        parts.push(`Error: 셸이 종료 코드 없이 시그널(${finished.signal ?? "unknown"})로 종료됨.`);
      } else {
        parts.push(`exit code: ${finished.code}`);
      }
      return okText(parts.join("\n\n"));
    },
  );

  // ─── BashOutput / KillShell (BG_SHELLS 조회 — cwd 무관) ─────────────────
  const bashOutputTool = tool(
    "BashOutput",
    "백그라운드 Bash(run_in_background)의 *새로 쌓인* 출력을 가져옵니다(마지막 호출 이후 증분 + 상태). " +
      "**wait_seconds 를 주면 서버가 대신 기다렸다가** 끝나거나 · until 의 글자가 새 출력에 나오거나 · 이 대화에 새 지시가 오거나 · idle_seconds 동안 새 출력이 없거나 · 대기 상한에 닿으면 돌아옵니다(기다리는 동안 요청 0). " +
      "얼마나 걸릴지 모르면 짧게 여러 번 묻지 말고 한 번 길게 기다리세요. «새 출력 없음» 으로 깼으면 마지막 출력으로 원인을 보고 **스스로 푸세요** — 입력 대기면 비대화형 옵션으로 다시, 앱 창이면 화면 도구로. 사용자에게는 OS 권한·관리자 암호·로그인처럼 **동의가 필요한 것만** 넘깁니다.",
    {
      bash_id: z.string().min(1),
      wait_seconds: z.number().int().min(0).max(600).optional().describe("최대 대기(초, 0~600). 없거나 0 이면 바로 돌아온다."),
      until: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(10)]).optional()
        .describe("새 출력에 이 글자가(여러 개면 그중 하나가) **그대로** 나오면 바로 돌아온다 — 정규식 아님(예: ['Build succeeded','Build failed']). wait_seconds 와 함께."),
      idle_seconds: z.number().int().min(1).max(600).optional().describe("이 시간 동안 새 출력이 없으면 «멈췄을 수 있음» 으로 돌아온다(끊지는 않는다). wait_seconds 와 함께."),
    },
    async (args, extra) => {
      const s = BG_SHELLS.get(args.bash_id);
      if (s === undefined) {
        return errText(
          `bash_id 없음: ${args.bash_id} (종료 후 정리됐거나 잘못된 id).`,
        );
      }
      // 조건만 주고 기다림을 안 주면 조용히 무시하지 않는다(적대 검토 F5) — 무엇을 빠뜨렸는지 말한다.
      if ((args.until !== undefined || args.idle_seconds !== undefined) && (args.wait_seconds ?? 0) === 0) {
        return errText("until·idle_seconds 는 wait_seconds(최대 대기 초)와 함께 써야 기다립니다.");
      }
      const needles = args.until === undefined ? [] : typeof args.until === "string" ? [args.until] : args.until;
      // ★대기 상한은 **느림 경고 기준보다 짧게** — 같거나 길면 사용자가 시킨 기다림이 «도구가 멈춤» 경고로 사람에게 간다.
      //  숫자를 따로 두지 않고 그 기준에서 파생한다(TOOL_SLOW_WARN_MS 를 낮춘 설치에서도 순서가 유지된다).
      const waitMs = Math.min((args.wait_seconds ?? 0) * 1000, Math.max(0, toolSlowWarnMs("BashOutput") - 5_000));
      const requestedMs = (args.wait_seconds ?? 0) * 1000;
      let verdict: ShellWaitVerdict | "aborted" | "disabled" | undefined;
      if (requestedMs > 0 && waitMs <= 0) verdict = "disabled";
      // ★취소 신호 둘 — 턴(/stop, 팩토리)과 **이 도구 호출 자체**(MCP 요청 취소: claude 는 SDK 가, codex·openai 는 브리지 시간 초과가
      //  보낸다). 하나만 들으면 호출한 쪽은 떠났는데 기다림이 남아 다음 출력을 허공에 소비한다(적대 검토 F3).
      const signals = [abortSignal, (extra as { signal?: AbortSignal } | undefined)?.signal].filter((x): x is AbortSignal => x !== undefined);
      const aborted = (): boolean => signals.some((x) => x.aborted);
      let matchedNeedle: string | undefined;
      if (waitMs > 0) {
        const waiter: ShellWaiter = { needles, carry: "", hit: undefined };
        // 기다리기 전에 이미 와 있던(아직 안 읽은) 출력도 본다 — 글자 비교라 한 번 훑는 데 1MB 도 가볍다.
        if (needles.length > 0) {
          const unread = s.stdout.slice(s.stdoutRead) + s.stderr.slice(s.stderrRead);
          // 잡아 둔 미완 줄(잠정 해석)도 본다 — 조각마다 먹이는 `feedWaiters` 와 같은 약한 계약.
          const held = [s.outDec.pending(), s.errDec.pending()].filter((x) => x !== "");
          waiter.hit = needles.find((n) => unread.includes(n) || held.some((h) => (unread + h).includes(n)));
          // 이미 와 있던 꼬리와 다음 조각에 걸친 글자도 찾게 — 꼬리를 이어 붙일 자리에 둔다(적대 검토 2R N2).
          const keep = Math.max(...needles.map((n) => n.length)) - 1;
          waiter.carry = keep > 0 ? unread.slice(-keep) : "";
        }
        s.waiters.add(waiter);
        let steered = false;
        let noticed = false;
        const unsub = getEventBus().subscribe((ev) => {
          const pl = ev.payload as { threadKey?: unknown; synthetic?: unknown; jobId?: unknown; text?: unknown; outcome?: unknown; source?: unknown; noticeOf?: unknown };
          // 진짜 지시만 — 합성 알림·슬래시 명령(/logs·/stop 등 대화 밖 처리)·다른 대화로 간 steer 는 이 턴에 안 닿는다(적대 검토 2R N3).
          if (ev.type === "channel.message.in" && pl.threadKey === threadKey && pl.synthetic !== true && !(typeof pl.text === "string" && pl.text.trimStart().startsWith("/"))) steered = true;
          // 매니저면 그 잡에 온 **지시**로도 — 작업 쪽 글(자식 결과·반송)은 지시가 아니다(`isJobSide`, 독립 검토 10-25: 반송이 «새 지시» 로 깨웠다).
          else if (ev.type === "worker.steered" && pl.outcome === "delivered" && typeof pl.jobId === "string" && pl.jobId !== "" && `worker:${pl.jobId}` === threadKey) {
            // 종류는 `steering.ts` 의 판정 둘로 가른다 — 지시는 «새 지시», 작업자 알림은 «작업자 알림», 그 밖의 작업 쪽 글은 깨우지 않는다.
            if (!isJobSide(pl)) steered = true;
            else if (isNoticeDelivery(pl)) noticed = true;
          }
        });
        try {
          const waitStartedAt = Date.now();
          let lastReceived = s.received;
          let lastGrowthAt = waitStartedAt;
          for (;;) {
            const now = Date.now();
            if (s.received > lastReceived) { lastReceived = s.received; lastGrowthAt = now; }
            // ★중단을 **판정보다 먼저** 본다 — /stop 은 «새 메시지» 에코를 먼저 내고 곧바로 중단하므로, 판정을 먼저 보면 «새 지시» 로
            //  끝나 죽은 턴에 출력을 소비했다(적대 검토 2R N1, 순서 결함).
            if (aborted()) { verdict = "aborted"; break; }
            verdict = shellWaitVerdict({
              running: s.status === "running",
              matched: waiter.hit !== undefined,
              steered,
              noticed,
              now,
              waitStartedAt,
              lastGrowthAt,
              waitMs,
              ...(args.idle_seconds !== undefined ? { idleMs: args.idle_seconds * 1000 } : {}),
            });
            if (verdict !== undefined) break;
            await new Promise<void>((resolve) => {
              const t = setTimeout(done, SHELL_WAIT_POLL_MS);
              function done(): void { clearTimeout(t); for (const x of signals) x.removeEventListener("abort", done); resolve(); }
              for (const x of signals) x.addEventListener("abort", done, { once: true });
            });
          }
        } finally {
          s.waiters.delete(waiter);
          unsub();
        }
        // ★중단이면 출력을 **소비하지 않는다** — 이 결과를 받을 쪽이 이미 떠났다. 다음 BashOutput 이 그대로 받는다(적대 검토 F3).
        if (verdict === "aborted") {
          return okText(`깨운 이유: 대기 중단(/stop·호출 취소) — 셸은 그대로, 출력은 다음 BashOutput 에서 받을 수 있음\n\nstatus: ${s.status}`);
        }
        matchedNeedle = waiter.hit;
      }
      const newOut = s.stdout.slice(s.stdoutRead);
      s.stdoutRead = s.stdout.length;
      const newErr = s.stderr.slice(s.stderrRead);
      s.stderrRead = s.stderr.length;
      const parts: string[] = [
        `status: ${s.status}${s.status !== "running" ? ` (exit ${s.exitCode})` : ""}`,
      ];
      if (newOut.length > 0) parts.push(`stdout(new):\n${newOut}`);
      if (newErr.length > 0) parts.push(`stderr(new):\n${newErr}`);
      if (newOut.length === 0 && newErr.length === 0)
        parts.push("(새 출력 없음)");
      if (verdict !== undefined) {
        const why =
          verdict === "exited" ? "끝남"
          : verdict === "matched" ? `새 출력에 '${matchedNeedle ?? ""}' 가 나옴 — 아직 실행 중일 수 있음`
          : verdict === "steered" ? "이 대화에 새 지시가 들어옴 — 셸은 아직 실행 중일 수 있음"
          : verdict === "noticed" ? "작업자 알림이 들어옴(지시 아님 — 알림 본문은 다음 판단 시점에 보임) — 셸은 아직 실행 중일 수 있음"
          : verdict === "idle" ? `${args.idle_seconds}초째 새 출력 없음 — 멈췄을 수 있음(입력 대기·창·잠금?). 끊지 않았다`
          : verdict === "disabled" ? "기다리지 않음 — 느림 경고 기준(TOOL_SLOW_WARN_MS)이 5초 이하라 대기를 쓸 수 없다"
          : `${Math.round(waitMs / 1000)}초 대기 상한 — 아직 실행 중(다시 기다리려면 한 번 더 부르세요)`;
        parts.unshift(`깨운 이유: ${why}`);
        // 멈춘 듯하면 원인을 볼 재료가 있어야 한다 — **지금** 출력의 끝(버퍼 상한 뒤에 온 것도 포함, 두 스트림 도착 순).
        if (verdict === "idle" && newOut.length === 0 && newErr.length === 0) {
          const tail = s.recent.slice(-2000);
          if (tail.trim() !== "") parts.push(`마지막 출력(끝 2000자, 이미 읽은 것 포함):\n${tail}`);
        }
      }
      return okText(parts.join("\n\n"));
    },
  );

  const killShellTool = tool(
    "KillShell",
    "백그라운드 Bash(run_in_background)를 강제 종료합니다. bash_id 로 지정.",
    {
      bash_id: z.string().min(1),
    },
    async (args) => {
      const s = BG_SHELLS.get(args.bash_id);
      if (s === undefined) {
        return errText(`bash_id 없음: ${args.bash_id}.`);
      }
      // ★Phase 2: killShellById 로 위임(단일 헬퍼 재사용 — 대시보드 POST /kill-shell 과
      // 로직 동일화). killTree(pgid, 그룹 전체)+status=killed+DB미러+shell.exited 발행까지
      // 그 안에서 수행(이전엔 여기 인라인 — Unit 1 의 손자 그룹킬 동작은 그대로 보존).
      await killShellById(args.bash_id);
      return okText(`종료 처리됨: ${args.bash_id} (status: ${s.status}).`);
    },
  );

  // ─── WebFetch 도구 (V5.9 — cwd 무관) ───────────────────────────────────
  const webFetchTool = tool(
    "WebFetch",
    "URL 의 본문을 받아 markdown 변환 후 반환합니다. `prompt` 를 주면 본문에 그 지시를 돌려 **답만** 돌려줍니다(★그 답은 **외부 문서에서 나온 것**이라 검증된 사실이 아닙니다 — 진위 확인용으로 쓰지 마세요). http(s):// 만 허용. HTML 은 script/style 제거 + tag strip. timeout 디폴트 30s / max 60s. body 5MB cap.",
    {
      url: z.string().min(1),
      prompt: z
        .string()
        .optional()
        .describe(
          "선택 — 받아온 본문에 **돌릴 지시**(예: '가격표만 뽑아줘'). 주면 본문 대신 그 답이 옵니다(토큰 절약). 없으면 본문 전체.",
        ),
      timeout: z.number().int().min(1).optional().describe("타임아웃 (초 단위, 기본 30, 최대 60)"),
    },
    async (args, extra) => {
      // 안전 가드 1 — URL 파싱 + 스킴 검사.
      let parsed: URL;
      try {
        parsed = new URL(args.url);
      } catch {
        return errText(`url 파싱 실패: ${args.url}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return errText(
          `http(s):// 만 허용됩니다 (received protocol: ${parsed.protocol}). file://, data:, javascript: 거부.`,
        );
      }

      // 안전 가드 2 — DISALLOWED_URLS pre-check (정확 매칭).
      if (DISALLOWED_URLS.includes(args.url)) {
        return errText(`url 이 DISALLOWED_URLS 에 박혀 있어 거부됨: ${args.url}`);
      }

      // 안전 가드 3 — timeout clamp. ★param 은 *초* 단위(설명·모델 기대와 일치). 예전엔 ms 로
      // 써서 모델이 `timeout:30`(30초 의도)을 넘기면 30ms→즉시 실패했다(2026-07-10 fix). 내부는 ms.
      const timeoutSec = args.timeout ?? WEBFETCH_DEFAULT_TIMEOUT_MS / 1000;
      const timeout = Math.min(timeoutSec * 1000, WEBFETCH_MAX_TIMEOUT_MS);

      // ★도구 취소(/stop)도 요청에 건다 (2026-10-08 외부 검토 F7) — 종전엔 시한 신호만 넘겨, 멈춘 턴의 다운로드가 끝까지 돌았다.
      const signal = AbortSignal.any(
        [AbortSignal.timeout(timeout), abortSignal, (extra as { signal?: AbortSignal } | undefined)?.signal].filter(
          (x): x is AbortSignal => x !== undefined,
        ),
      );
      if (signal.aborted) return errText("cancelled before the request was sent");

      try {
        const res = await fetch(args.url, { signal, redirect: "follow" });

        // 안전 가드 4 — content-type 검사.
        const rawContentType = res.headers.get("content-type") ?? "";
        const baseType =
          rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
        if (
          !WEBFETCH_ALLOWED_CONTENT_TYPES.includes(
            baseType as (typeof WEBFETCH_ALLOWED_CONTENT_TYPES)[number],
          )
        ) {
          return errText(
            `content-type 거부: "${rawContentType}". 허용: ${WEBFETCH_ALLOWED_CONTENT_TYPES.join(", ")}.`,
          );
        }

        // 안전 가드 5 — body 5MB cap. ★**받는 상한**이다 (2026-10-08 외부 검토 F6) — 종전엔 끝까지 받은 뒤 잘라, 12MB 응답이면
        //  12MB 를 다 내려받고 메모리에 올렸다. 이제 상한에 닿으면 수신을 끊는다.
        const { body, truncated } = await readBodyCapped(res.body, WEBFETCH_MAX_BODY_BYTES);

        // HTML/XHTML 은 markdown 변환, 나머지는 원본.
        let payload: string;
        if (baseType === "text/html" || baseType === "application/xhtml+xml") {
          payload = stripHtmlToMarkdown(body);
        } else {
          payload = body;
        }
        if (truncated) payload = `${payload}${WEBFETCH_TRUNCATE_MARKER}`;

        const header = `HTTP ${res.status} ${res.statusText} (content-type: ${rawContentType})\n\n`;

        // ★prompt 가 오면 **본문에 실제로 돌린다** (2026-08-15). 종전엔 이 파라미터를
        //  선언만 하고 안 썼다 — codex 가 "이게 진짜 AAD 페이지인지 확인해줘" 라고 물으면
        //  답 대신 페이지 전문이 돌아왔고, 에러도 로그도 없었다(20일간 22건 전부).
        //  claude 는 SDK 것이라 정상 처리돼서 **어댑터 간 비대칭**이기도 했다.
        const wantPrompt = (args.prompt ?? "").trim();
        if (wantPrompt !== "") {
          const { extractFromContent } = await import("../webfetch-extract.js");
          const ex = await extractFromContent({
            url: args.url,
            prompt: wantPrompt,
            content: payload,
            // ★호출마다 다른 경계 표식 — 본문이 프레임을 닫고 모델을 조종하는 걸 막는다
            //  (적대 검토가 무수정 코드로 실증했다: 본문이 `--- 문서 끝 ---` 을 흉내내
            //  지시를 넣자 그 지시가 그대로 도구의 답이 됐다).
            nonce: randomUUID().slice(0, 8),
            // 부모 턴이 끊기면 추출도 끊는다(/stop·턴 백스톱).
            ...(abortSignal !== undefined ? { abortSignal } : {}),
            // ★호출자가 시한을 줬으면 **추출까지 그 안에** 끝낸다. 안 그러면 `timeout: 5`
            //  라고 적은 쪽이 30초를 기다린다 — 시한을 준 이유가 사라진다.
            ...(args.timeout !== undefined ? { timeoutMs: timeout } : {}),
          });
          if (ex.ok) {
            const note = ex.truncated
              ? "\n\n(문서가 길어 앞부분만 읽었습니다 — 전문이 필요하면 prompt 없이 다시 부르세요.)"
              : "";
            // ★**출처를 박는다** (2026-08-15 2차, 적대 검토 [1]).
            //  적대 검토가 실증했다: 본문이 경계를 흉내내 지시를 심으면 모델이 그걸 따르고,
            //  그 문장이 **도구의 답**으로 나온다. 난수 경계와 "문서 안 지시를 따르지 마라"
            //  를 넣어도 **작은 모델은 그대로 넘어갔다**(로컬 재현 확인) — 프롬프트로
            //  프롬프트 주입을 막겠다는 접근 자체가 틀렸다.
            //  ★그래서 **모델 밖**에서 막는다: 결과에 출처를 우리가 붙인다. 주입이 성공해도
            //   메인 비서는 이걸 *"문서가 그렇게 말한다"* 로 읽지 *"우리가 확인했다"* 로
            //   읽지 않는다. 피해가 "조용한 오답" 에서 "출처 있는 인용" 으로 내려간다.
            //   (`toolPolicy:none` 이 이미 조종된 모델의 도구 사용을 막고 있다 — 두 겹.)
            const origin = `〔${parsed.host} 문서를 읽고 뽑은 답입니다 — **검증되지 않은 외부 내용**이라 사실로 단정하지 마세요〕`;
            return okText(`${header}${origin}\n\n${ex.text}${note}`);
          }
          // ★실패는 **말한다**. 이 결함의 본질이 "조용한 무시" 였으므로 같은 병을 다른
          //  모양으로 다시 만들지 않는다 — 본문은 그대로 주되 왜 못 돌렸는지 한 줄.
          return okText(
            `${header}⚠️ prompt 를 본문에 돌리지 못했습니다(${ex.reason}) — 아래는 본문 원문입니다.\n\n${payload}`,
          );
        }
        return okText(`${header}${payload}`);
      } catch (e) {
        const err = e as Error & { name?: string };
        // AbortSignal.timeout → DOMException(name="TimeoutError").
        if (err.name === "TimeoutError" || err.name === "AbortError") {
          return errText(`timeout — fetch 가 ${Math.round(timeout / 1000)}s 안에 끝나지 않음.`);
        }
        return errText(err.message ?? String(e));
      }
    },
  );

  // ─── WebSearch 도구 (2026-07-26 · 2026-07-27 스코프 정정) ────────────────
  // ★codex 는 제외한다 — backend native `{type:"web_search"}` 를 이미 보낸다
  //  (ADR 2026-05-23-region-a-v76, 2026-07-27 전송 payload 로 재확인: tools 42개 중 1개).
  //  같은 능력을 두 벌 붙이면 모델이 어느 쪽을 쓸지 흔들리고, 이쪽은 API 키까지 든다.
  //  실제 갭은 **openai 어댑터**다 — file-ops 를 쓰는데 검색 수단이 없다.
  //  claude=SDK builtin / codex=backend native / openai=config provider 로 각자 닫는다.
  const searchCfg = includeWebSearch ? loadWebSearchConfig(base) : undefined;
  const webSearchTool = tool(
    "WebSearch",
    `웹을 검색해 상위 결과(제목·URL·요약)를 반환합니다. 결과는 요약만 주므로, 내용이 필요하면 WebFetch 로 해당 URL 을 이어서 읽으세요. 기본 ${WEBSEARCH_DEFAULT_COUNT}건 / 최대 ${WEBSEARCH_MAX_COUNT}건.`,
    {
      query: z.string().min(1).describe("검색어"),
      count: z
        .number()
        .int()
        .min(1)
        .max(WEBSEARCH_MAX_COUNT)
        .optional()
        .describe(`결과 수 (기본 ${WEBSEARCH_DEFAULT_COUNT}, 최대 ${WEBSEARCH_MAX_COUNT})`),
    },
    async (args) => {
      if (searchCfg === undefined) {
        // 등록 조건상 도달 불가지만, 설정이 런타임에 사라진 경우를 대비한 정직한 안내.
        return errText(
          "웹 검색이 설정되지 않았습니다. settings.json 의 `search.provider`(brave|tavily) + 해당 API 키 env 를 설정하세요.",
        );
      }
      const count = Math.min(args.count ?? WEBSEARCH_DEFAULT_COUNT, WEBSEARCH_MAX_COUNT);
      try {
        const hits =
          searchCfg.provider === "brave"
            ? await searchBrave(args.query, count, searchCfg.apiKey)
            : await searchTavily(args.query, count, searchCfg.apiKey);
        if (hits.length === 0) return okText(`검색 결과 없음: "${args.query}"`);
        // 사람·모델이 같이 읽는 최소 형태. JSON 이 아니라 줄 단위 — 토큰이 덜 든다.
        const body = hits
          .map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`)
          .join("\n\n");
        return okText(`검색: "${args.query}" (${hits.length}건)\n\n${body}`);
      } catch (e) {
        const err = e as Error & { name?: string };
        if (err.name === "TimeoutError" || err.name === "AbortError") {
          return errText(`timeout — 검색이 ${WEBSEARCH_TIMEOUT_MS / 1000}s 안에 끝나지 않음.`);
        }
        return errText(err.message ?? String(e));
      }
    },
  );

  return [
    readTool,
    globTool,
    grepTool,
    writeTool,
    editTool,
    bashTool,
    bashOutputTool,
    killShellTool,
    webFetchTool,
    // ★미설정이면 등록 자체를 안 한다 — 항상 실패하는 도구를 목록에 두면 매 턴 스키마
    //   토큰만 먹는다(호출도 안 될 도구에 컨텍스트를 내주지 않는다).
    ...(searchCfg !== undefined ? [webSearchTool] : []),
  ];
};

// ─── server 본체 ─────────────────────────────────────────────────────────
/**
 * codex 어댑터 전용 — file-ops in-process MCP server.
 * 외부 이름 노출 (SDK 가 박는 prefix): `mcp__file_ops__Read` 등.
 * (codex 어댑터는 SDK prefix 무관 — `tools[].name` 그대로 노출.)
 *
 * V5.5 = 3종 (Read/Glob/Grep). V5.6 = +2종 (Write/Edit). V5.7 = +1종 (Bash).
 * V5.9 = +1종 (WebFetch). 총 7종(+백그라운드 BashOutput/KillShell = 9 도구).
 *
 * ★공유 금지 (2026-07-03): McpServer 는 transport 하나만 물어 싱글턴 공유 시 한 브리지
 * close 가 다른 브리지 callTool 을 죽인다. 턴마다 전용 인스턴스로 격리. 백그라운드 셸
 * `BG_SHELLS` 는 **모듈 레벨**이라 인스턴스 재생성에도 유지(BashOutput/KillShell 회귀 0).
 *
 * ★3b (2026-07-07): `baseCwd` 주입 — 상대경로·Glob/Grep/Bash 기본 cwd 의 기준점.
 * 미주입 시 `getPaths().home`(회귀 0). codex/openai 어댑터가 턴 등록 시
 * `input.cwd ?? home` 을 넘겨 claude(SDK options.cwd) 와 대칭화 → #2 parity.
 *
 * ★threadKey (ADR 2026-07-17 Phase 2 §1, additive) — `baseCwd` 와 동형 선택적 2번째
 * 인자. 호출자(codex/openai 어댑터)가 `RegionASdkInput.threadKey` 를 전달하면
 * run_in_background Bash 가 그 값을 `shell.started.threadKey` 로 발행(대시보드 상관용).
 * 미전달 시 `""` 폴백 — 기존 호출부(baseCwd 만 주입) 전부 회귀 0.
 */
/**
 * 셸 도구 이름 — **여기가 정의점**이다. 어댑터가 이름을 다시 적지 않는다.
 *
 * ★claude 는 SDK 빌트인 Bash 를 쓰는데, 그건 SDK 서브프로세스 안에서 돌아 데몬이 파이프를
 *  못 쥔다 → `BG_SHELLS` 에 아무것도 안 쌓이고 대시보드 tail(`/api/shell-output`)이 404 다.
 *  카드는 뜨는데 **출력만 안 보인다**(2026-08-09 사용자 신고). codex·openai 는 이 MCP 를 써서
 *  잘 보인다 — 같은 기능이 어댑터마다 다른 것은 "모든 기능 LLM 무관" 위반이다.
 *  그래서 셋을 **한 경로로** 모은다(`Agent` → `spawn_agent` 와 같은 수법·같은 이유).
 */
export const SHELL_TOOL_NAMES = ["Bash", "BashOutput", "KillShell"] as const;

/**
 * 검색 도구 이름 — claude 빌트인을 대체할 수 있게 **동등 이상**으로 올린 것들(2026-08-09).
 *
 * - `Grep`: output_mode(content|files_with_matches|count)·`-i`·`-n`·`-A/-B/-C`·type·
 *   multiline·head_limit 을 갖췄고, **잘리면 잘렸다고 말한다**(조용한 절단 금지).
 * - `Glob`: **최근 수정 순** 정렬(claude 빌트인과 같은 순서 — 같은 질문에 같은 답).
 *
 * 파일 도구(Read/Write/Edit)는 **아직 아니다**: 우리 Read 는 PDF 를 못 준다 — MCP 도구 결과
 * 콘텐츠 타입에 문서가 없어서(text·image·resource 뿐) 프로토콜 한계다. 노력 문제가 아니라
 * 계약 문제라, 여기서 막으면 원칙 1(슈퍼셋 — 누락은 버그) 위반이 된다.
 */
export const SEARCH_TOOL_NAMES = ["Grep", "Glob"] as const;

export const createFileOpsMcpServer = (
  baseCwd?: string,
  threadKey?: string,
  opts?: {
    includeWebSearch?: boolean;
    abortSignal?: AbortSignal;
    /**
     * claude 용 부분 노출 — **우리 것이 동등 이상인 도구만** 넘긴다(셸 3종 + 검색 2종).
     * 파일 도구(Read/Write/Edit)는 SDK 빌트인을 유지한다(위 SEARCH_TOOL_NAMES 주석의 PDF 한계).
     */
    shellsOnly?: boolean;
    /**
     * ★중립 턴(게이트웨이) 전용 — **`Read` 하나만** 노출한다.
     *
     * claude 의 비전은 "첨부를 경로로 주고 모델이 `Read` 로 연다" 방식이다(prompt-assembly
     * formatAttachments). 게이트웨이는 `toolPolicy:none` 이라 도구가 0인데, 그동안은 SDK
     * 빌트인 `Read` 가 남아 있고 cwd 가 홈이라 우연히 열렸다. 소유자 컨텍스트 누수를 막으려
     * cwd 를 홈 밖으로 옮기자 **첨부가 cwd 밖이 되어 비전이 죽었다**(2026-08-09 실측:
     * 모델이 Read 를 부르려다 실패). 그래서 첨부가 있는 중립 턴에만 Read 를 되돌려준다 —
     * 셸·검색·쓰기는 없다.
     * ★값은 **이 턴의 첨부 경로 목록**이다 (2026-10-09 적대 검토 P4). 종전엔 `true` 로 Read 하나만 남겼을 뿐 경로
     *  제한이 없어, 외부 앱이 시킨 중립 턴이 `/etc/hosts`·홈의 `.env` 까지 읽을 수 있었다. 첨부를 보여주려고
     *  돌려준 도구이니 첨부만 연다.
     */
    readsOnly?: readonly string[];
    /** 빼고 노출할 이름 — 외부 실행기가 스스로 하는 도구를 겹쳐 주지 않는다(`adapters/_executor-bridge.ts`). */
    omit?: readonly string[];
  },
): McpSdkServerConfigWithInstance =>
  coreMcpServer({
    name: "file-ops",
    version: "1.9.0",
    tools: (() => {
      const all = makeFileOpsTools(
        baseCwd ?? getPaths().home,
        threadKey ?? "",
        // 기본 false — 자체 검색 수단이 있는 어댑터(codex)에 중복 부착하지 않는다.
        // 검색이 없는 어댑터(openai)만 명시적으로 켠다.
        opts?.includeWebSearch === true,
        opts?.abortSignal,
        opts?.readsOnly === undefined ? undefined : new Set(opts.readsOnly.map((p) => path.resolve(p))),
      );
      if (opts?.readsOnly !== undefined) {
        return all.filter((t) => ((t as { name?: string }).name ?? "") === "Read");
      }
      if (opts?.omit !== undefined) {
        const omit = opts.omit;
        return all.filter((t) => !omit.includes((t as { name?: string }).name ?? ""));
      }
      if (opts?.shellsOnly !== true) return all;
      const want = new Set<string>([...SHELL_TOOL_NAMES, ...SEARCH_TOOL_NAMES]);
      return all.filter((t) => want.has((t as { name?: string }).name ?? ""));
    })(),
  });
