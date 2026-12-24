/**
 * 회귀: **한 줄 설치가 중간에 끊겨도 같은 명령으로 이어지고, 확실하지 않은 폴더는 건드리지 않는다** (2026-12-22).
 *
 * 사고(합성 재현): `install.sh` 가 `.git` 만 보고 «이미 설치됨» 으로 읽어, `npm ci` 실패·강제 종료·설정 전 종료 뒤에도
 *  update 를 안내하고 끝났다 — 의존성도 설정도 없는 폴더에서 막다른 길이었다. 무관한 git 저장소에도 같은 말을 했다.
 *
 * 등급: **실행** — 실제 `install.sh` 전체를 격리된 HOME·가짜 npm/curl·로컬 origin 으로 돌린다(외부망·실제 npm 0).
 *  제어 터미널을 떼고 돌리므로 onboard 대화 갈래는 안 탄다 — 표식을 지우는 자리는 함수 실행 + 배선(소스)으로 본다.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, skip, type Assertion, type RegressionCheck } from "./_framework.js";
import { readSourceSync, stripComments } from "./_wiring.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const INSTALL_SH = path.join(REPO, "install.sh");
const MARK = ".git/tiguclaw-install-incomplete";
const OFFICIAL = "https://github.com/tigu77/tiguclaw.git";
const RUN_LIMIT_MS = 60_000;

/** 폴더 전체의 경로·종류·권한·내용·링크 대상 — «무변경» 은 이 목록이 같은 것이다. */
const snapshot = (root: string): string => {
  const rows: string[] = [];
  const walk = (p: string): void => {
    const st = lstatSync(p);
    const rel = path.relative(root, p);
    if (st.isSymbolicLink()) rows.push(`L ${rel} -> ${readlinkSync(p)}`);
    else if (st.isDirectory()) {
      rows.push(`D ${rel} ${st.mode}`);
      for (const n of readdirSync(p).sort()) walk(path.join(p, n));
    } else rows.push(`F ${rel} ${st.mode} ${createHash("sha256").update(readFileSync(p)).digest("hex")}`);
  };
  walk(root);
  return rows.join("\n");
};

interface Run {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  out: string;
  /** 가짜 npm·curl 호출 — `system ci …`·`private run onboard`·`curl …`. */
  calls: string[];
  ci: number;
}
/** 설치기만 죽고 작업 프로세스(`worker`)가 머무는 순간 — `pids` 는 그때의 표식. */
interface Held { installerGone: boolean; worker: string; pids: string[] }
interface RunOptions { fake?: string; env?: Record<string, string>; cwd?: string; oldNode?: boolean; shell?: string; /** 실제 `curl | sh` 처럼 설치기가 프로세스 그룹의 우두머리가 아니게. */ nested?: boolean }

const run = async (): Promise<Assertion[]> => {
  if (process.platform === "win32") return [skip("install.sh 중단 후 재개", "macOS·Linux 설치기 — Windows 는 install.ps1 이 맡는다")];
  const out: Assertion[] = [];
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "install-resume-")));
  try {
    // ── 대역 ──────────────────────────────────────────────────────────────
    // 확장자 없는 가짜 npm 이 상위 `type: module` 을 물려받지 않게.
    writeFileSync(path.join(root, "package.json"), '{"type":"commonjs"}\n');
    for (const d of ["tools", "node", "old-node", "home", "tmp", "cases", "calls", "dist"]) mkdirSync(path.join(root, d));
    // 맥의 /usr/bin/git 은 xcrun 껍데기라 격리된 HOME 에서 흔들린다 — 있으면 실물을 쓴다.
    const realGit = ["/Library/Developer/CommandLineTools/usr/bin/git", ...(process.env.PATH ?? "").split(":").filter(Boolean).map((d) => path.join(d, "git"))]
      .find((p) => existsSync(p));
    if (realGit === undefined) return [assert("install.sh 재개 검사 준비 — git 을 찾는다", false, `찾은 git=${String(realGit)} · PATH=${process.env.PATH ?? "(없음)"}`)];
    const origin = path.join(root, "origin");
    const gitconfig = path.join(root, "gitconfig");
    writeFileSync(gitconfig, `[user]\n\tname = x\n\temail = x@example.invalid\n[url "file://${origin}"]\n\tinsteadOf = ${OFFICIAL}\n[protocol "file"]\n\tallow = always\n`);
    const baseEnv: Record<string, string> = {
      HOME: path.join(root, "home"), TMPDIR: path.join(root, "tmp"), LANG: "C",
      GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    };
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync(realGit, args, { cwd, env: { ...baseEnv, PATH: "/usr/bin:/bin" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });
    mkdirSync(path.join(origin, "bin"), { recursive: true });
    writeFileSync(path.join(origin, "package.json"), '{\n  "name": "tiguclaw",\n  "version": "0.0.0"\n}\n');
    writeFileSync(path.join(origin, ".gitignore"), "node_modules/\n.node/\n");
    writeFileSync(path.join(origin, "tracked.txt"), "original\n");
    writeFileSync(path.join(origin, "bin/tiguclaw.mjs"), "// fixture\n");
    writeFileSync(path.join(origin, "bin/check-native.cjs"), 'process.exit(require("fs").existsSync(require("path").join(__dirname, "../node_modules/native-ok")) ? 0 : 1);\n');
    git(origin, "init", "-q"); git(origin, "add", "."); git(origin, "commit", "-qm", "fixture");

    const exe = (p: string, body: string): void => writeFileSync(p, body, { mode: 0o755 });
    // 부모($PPID)는 설치기다 — 내려받는 도중의 강제 종료와, 그 사이 설치 자리에 남의 폴더가 생기는 것을 흉내 낸다.
    exe(path.join(root, "tools/git"), `#!/bin/sh
if [ "\${1:-}" = clone ]; then
  for last; do :; done
  case "\${FAKE:-}" in
    clone-kill) mkdir -p "$last/.git"; echo partial > "$last/.git/HEAD"; kill -9 "$PPID"; exit 137 ;;
    clone-race) mkdir -p "$TIGUCLAW_DIR"; echo mine > "$TIGUCLAW_DIR/mine.txt" ;;
  esac
fi
exec "${realGit}" "$@"
`);
    // 표식을 옮기기 직전에 다른 설치가 먼저 가져간 순간 — 옮겨 온 내용이 읽은 것과 달라진다.
    exe(path.join(root, "tools/mv"), `#!/bin/sh
case "\${FAKE:-}:$2" in claim-race:*/tiguclaw-resume.*/old)printf '%s\\n' "$RIVAL" > "$1" ;; esac
exec /bin/mv "$@"
`);
    // 우리 표식(`new`)을 놓기 직전에 그 자리에 다른 표식이 생긴 순간 — 옛 표식(`old`)을 되돌리는 `ln` 은 건드리지 않는다.
    // 자리는 마지막 인자다(`ln -f` 로 바뀌어도 같은 자리를 만든다).
    exe(path.join(root, "tools/ln"), `#!/bin/sh
case "\${FAKE:-}:$*" in
  ln-race:*/tiguclaw-resume.*"/new "*)
    for last; do :; done
    printf '%s\\n' "$RIVAL" > "$last" ;;
esac
exec /bin/ln "$@"
`);
    // 재개권 폴더 자리에 남의 폴더와, 사용자 파일을 가리키는 `new` 링크가 먼저 생긴 순간.
    exe(path.join(root, "tools/mkdir"), `#!/bin/sh
case "\${FAKE:-}:$*" in
  claim-exists:*tiguclaw-resume.*)
    for last; do :; done
    /bin/mkdir "$last"; ln -s "$VICTIM" "$last/new" ;;
esac
exec /bin/mkdir "$@"
`);
    /** 설치기만 죽이고 작업 셸의 PID 를 남긴 뒤, 해제 파일이나 자기 시한(약 20초)까지 머문다. */
    const holdSh = (installer: string, worker: string): string => `kill -9 "${installer}"; echo "${worker}" > "$RELEASE.held"
    i=0
    while [ ! -e "$RELEASE" ] && [ "$i" -lt 200 ]; do sleep 0.1; i=$((i + 1)); done`;
    // 작업 셸이 PID 를 적기 직전 — 부모가 설치기이고, 아래 exec 으로 자신이 그 작업 셸이 된다.
    exe(path.join(root, "tools/sh"), `#!/bin/sh
case "\${FAKE:-}:$*" in
  sh-hold:-c*" npm ci "*)
    ${holdSh("$PPID", "$$")} ;;
esac
exec /bin/sh "$@"
`);
    // 작업 셸이 «설치기 PID 가 표식에 있나» 를 확인한 직후 — 부모가 작업 셸이고, 찾는 값($2)이 설치기 PID 다.
    exe(path.join(root, "tools/grep"), `#!/bin/sh
PATH=/usr/bin:/bin
case "\${FAKE:-}:\${1:-}" in
  grep-hold:-qx)
    grep "$@"; rc=$?
    ${holdSh("$2", "$PPID")}
    exit "$rc" ;;
esac
exec grep "$@"
`);
    // 맥의 `mktemp -d` 는 TMPDIR 을 무시하고 실제 사용자 임시 폴더에 만든다 — 격리 안에 만들게 자리를 준다.
    exe(path.join(root, "tools/mktemp"), `#!/bin/sh
PATH=/usr/bin:/bin
exec mktemp -d "$TMPDIR/node.XXXXXX"
`);
    // 맥의 /bin/ps 는 setuid 라 격리(sandbox-exec) 안에서 안 뜬다 — 그때만 같은 값을 getpgrp(2) 로 답한다.
    exe(path.join(root, "tools/ps"), `#!/bin/sh
[ "\${FAKE:-}" != no-ps ] || exit 127
PATH=/usr/bin:/bin
ps "$@" 2>/dev/null && exit 0
[ "$1 $2 $3" = "-o pgid= -p" ] && exec perl -e 'print getpgrp($ARGV[0]), "\\n"' "$4"
exit 1
`);
    exe(path.join(root, "tools/curl"), `#!/bin/sh
echo "curl $*" >> "$CALLS"
[ -n "\${FAKE_DIST:-}" ] || exit 7
url=""; to=""
while [ $# -gt 0 ]; do
  case "$1" in -o) to="$2"; shift ;; http*) url="$1" ;; esac
  shift
done
cp "$FAKE_DIST/\${url##*/}" "$to"
`);
    const npmStub = `#!/usr/bin/env node
const fs = require("fs"), mode = process.env.FAKE || "", args = process.argv.slice(2).join(" ");
fs.appendFileSync(process.env.CALLS, (__dirname.includes("/.node/") ? "private " : "system ") + args + "\\n");
if (args === "-v") console.log("10.0.0");
if (args.startsWith("ci")) {
  fs.rmSync("node_modules", { recursive: true, force: true });
  fs.mkdirSync("node_modules");
  fs.writeFileSync("node_modules/partial", "x");
  if (mode === "ci-kill") { process.kill(process.ppid, "SIGKILL"); process.exit(137); }
  if (mode === "ci-fail") process.exit(1);
  if (mode === "ci-build-left") {
    // npm 은 끝났는데 그 아래 «네이티브 빌드» 만 남은 상태 — 빌드 대역은 해제 파일이나 자기 시한(약 20초)에 스스로 끝난다.
    require("child_process").spawn("/bin/sh", ["-c", 'echo $$ > "$RELEASE.held"; i=0; while [ ! -e "$RELEASE" ] && [ "$i" -lt 200 ]; do sleep 0.1; i=$((i + 1)); done'], { stdio: "ignore" }).unref();
    process.exit(1);
  }
  if (mode === "ci-no-native") { fs.writeFileSync("node_modules/.package-lock.json", "{}"); process.exit(0); }
  if (mode === "ci-orphan") { process.kill(process.ppid, "SIGKILL"); fs.writeFileSync(process.env.RELEASE + ".held", String(process.pid)); }
  if (mode === "ci-hold" || mode === "ci-orphan") {
    const until = Date.now() + 20000;
    while (!fs.existsSync(process.env.RELEASE) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  fs.writeFileSync("node_modules/native-ok", "");
  fs.writeFileSync("node_modules/.package-lock.json", "{}");
}
`;
    exe(path.join(root, "node/npm"), npmStub);
    symlinkSync(process.execPath, path.join(root, "node/node"));
    // «Node 가 낡은 기계» — 시스템 자리(/usr/bin)에 새 node 가 있는 CI 에서도 전용 Node 갈래를 타게 앞을 막는다.
    exe(path.join(root, "old-node/node"), "#!/bin/sh\necho 1\n");
    const putPrivateNode = (dir: string): void => {
      mkdirSync(path.join(dir, "bin"), { recursive: true });
      symlinkSync(process.execPath, path.join(dir, "bin/node"));
      exe(path.join(dir, "bin/npm"), npmStub);
    };
    // 가짜 공식 배포본 — 체크섬 목록까지 실제 갈래 그대로 지난다.
    {
      const top = path.join(root, "dist/node-v22.0.0");
      putPrivateNode(top);
      const tgz = path.join(root, "dist/base.tgz");
      execFileSync("tar", ["-czf", tgz, "-C", path.join(root, "dist"), "node-v22.0.0"], { env: { PATH: "/usr/bin:/bin" }, timeout: 20_000 });
      const sum = createHash("sha256").update(readFileSync(tgz)).digest("hex");
      const names = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"].map((t) => `node-v22.0.0-${t}.tar.gz`);
      for (const n of names) copyFileSync(tgz, path.join(root, "dist", n));
      writeFileSync(path.join(root, "dist/SHASUMS256.txt"), names.map((n) => `${sum}  ${n}\n`).join(""));
    }

    // ── 실행 ──────────────────────────────────────────────────────────────
    let seq = 0;
    const caseDir = (name: string): string => { const d = path.join(root, "cases", name); mkdirSync(d); return d; };
    const install = (dir: string, o: RunOptions = {}): Promise<Run> => {
      seq += 1;
      const callsFile = path.join(root, "calls", String(seq));
      writeFileSync(callsFile, "");
      const p = spawn(o.shell ?? "/bin/sh", o.nested === true ? ["-c", '/bin/sh "$0"; exit $?', INSTALL_SH] : [INSTALL_SH], {
        cwd: o.cwd ?? root,
        env: { ...baseEnv, PATH: `${root}/tools:${root}/${o.oldNode === true ? "old-node" : "node"}:/usr/bin:/bin`, TIGUCLAW_DIR: dir, CALLS: callsFile, FAKE: o.fake ?? "", ...o.env },
        stdio: ["ignore", "pipe", "pipe"],
        // 새 세션 — 개발자 터미널에서 돌려도 /dev/tty 가 안 열려 CI 와 같은 갈래를 탄다.
        detached: true,
      });
      let text = "";
      p.stdout.setEncoding("utf8").on("data", (d: string) => (text += d));
      p.stderr.setEncoding("utf8").on("data", (d: string) => (text += d));
      return new Promise((resolve) => {
        let timedOut = false;
        const done = (code: number | null, signal: NodeJS.Signals | null): void => {
          clearTimeout(timer);
          const calls = readFileSync(callsFile, "utf8").split("\n").filter(Boolean);
          resolve({ code, signal, timedOut, out: text, calls, ci: calls.filter((c) => /^(system|private) ci\b/.test(c)).length });
        };
        const timer = setTimeout(() => {
          timedOut = true;
          try { process.kill(-p.pid!, "SIGKILL"); } catch { /* 이미 끝났다 */ }
        }, RUN_LIMIT_MS);
        p.on("error", (e) => { text += e.message; done(null, null); });
        p.on("close", done);
      });
    };
    const brief = (r: Run): unknown => ({ code: r.code, signal: r.signal, timedOut: r.timedOut, calls: r.calls, tail: r.out.split("\n").filter(Boolean).slice(-9).join(" | ").slice(-900) });
    const partials = (dir: string): string[] => readdirSync(path.dirname(dir)).filter((n) => n.startsWith(`${path.basename(dir)}.partial.`));
    const markLines = (dir: string): string[] => (existsSync(path.join(dir, MARK)) ? readFileSync(path.join(dir, MARK), "utf8").split("\n").filter(Boolean) : []);
    /** 표식의 PID 들 — 설치기, 그다음 그 작업 프로세스(npm). 설치기의 프로세스 그룹 줄(`g번호`)만 뺀다. */
    const markPids = (dir: string): string[] => markLines(dir).filter((l) => !/^g\d+$/.test(l));
    /** 설치기만 죽고(종료가 거둬질 때까지 본다) 그 작업 프로세스는 해제를 기다리는 순간까지 — 못 이르면 15초 뒤 빈 값으로 돌아온다. */
    const waitHeld = async (dir: string, release: string): Promise<Held> => {
      const until = Date.now() + 15_000;
      let installerGone = false, worker = "";
      while (Date.now() < until && !(installerGone && worker !== "")) {
        await new Promise((r) => setTimeout(r, 25));
        const installer = markPids(dir)[0];
        if (installer !== undefined) try { process.kill(Number(installer), 0); } catch { installerGone = true; }
        if (existsSync(`${release}.held`)) worker = readFileSync(`${release}.held`, "utf8").trim();
      }
      return { installerGone, worker, pids: markPids(dir) };
    };
    /** `.git` 안에 표식만 남았나 — 재개권용 임시 폴더를 흘리지 않는다. */
    const onlyMark = (dir: string): boolean => readdirSync(path.join(dir, ".git")).filter((n) => n.startsWith("tiguclaw-")).join() === path.basename(MARK);
    /** 멈추며 안내한 onboard 명령을 새 셸에서 그대로 돌린다 — 가짜 npm 이 받은 호출을 돌려준다. */
    const runPrinted = (r: Run, PATH: string): { cmd: string; ran: string } => {
      const cmd = r.out.split("\n").map((l) => l.trim()).find((l) => l.startsWith("cd ") && l.endsWith("npm run onboard")) ?? "false";
      const log = path.join(root, "calls", `printed-${(seq += 1)}`);
      try {
        execFileSync("/bin/sh", ["-c", cmd], { cwd: root, env: { ...baseEnv, PATH, CALLS: log }, stdio: "pipe", timeout: 20_000 });
        return { cmd, ran: readFileSync(log, "utf8").trim() };
      } catch (e) { return { cmd, ran: String(e) }; }
    };
    const bothCommands = (r: Run): boolean => /npx tiguclaw update/.test(r.out) && /npm run onboard/.test(r.out);
    /** 앞 설치가 다 끝났는지 못 가려 멈췄다 — 기다렸다 같은 명령, 그래도 멈추면 직접 이어 갈 명령. */
    const cannotTell = (r: Run): boolean => /Can't tell whether the unfinished install/.test(r.out) && /same install command again in a new terminal/.test(r.out) && /npm run onboard/.test(r.out);
    /** 멈췄고, npm·내려받기를 안 불렀고, 폴더 전체가 그대로다. */
    const untouched = async (name: string, watch: string, dir: string, also: (r: Run) => boolean, o: RunOptions = {}): Promise<Run> => {
      const before = snapshot(watch);
      const r = await install(dir, o);
      const same = snapshot(watch) === before;
      out.push(assert(name, r.code === 1 && r.calls.length === 0 && same && also(r), { same, ...(brief(r) as object) }));
      return r;
    };
    /** `npm ci` 가 실패해 멈춘 설치 — 표식의 두 PID(설치기·npm)는 이미 끝났다. */
    const interrupted = async (name: string): Promise<string> => {
      const dir = path.join(caseDir(name), "tiguclaw");
      const r = await install(dir, { fake: "ci-fail" });
      if (r.code !== 1 || !/^\d+,\d+$/.test(markPids(dir).join())) throw new Error(`준비 실패(${name}): ${JSON.stringify(brief(r))}`);
      return dir;
    };
    const { clearInstallIncomplete } = await import("../../core/onboard-ready.js");

    // ① 의존성 설치 실패 → 재개 · 사용자 변경 보존 → 끝난 뒤 재개는 npm ci 0
    const main = path.join(caseDir("ci-fail"), "tiguclaw");
    {
      const first = await install(main, { fake: "ci-fail" });
      const clean = git(main, "status", "--porcelain") === "";
      writeFileSync(path.join(main, "my-notes.txt"), "mine\n");
      writeFileSync(path.join(main, "tracked.txt"), "edited by user\n");
      const second = await install(main);
      const kept = readFileSync(path.join(main, "my-notes.txt"), "utf8") === "mine\n" && readFileSync(path.join(main, "tracked.txt"), "utf8") === "edited by user\n";
      out.push(assert("★npm ci 실패 → 같은 명령이 이어서 끝낸다 · 미추적 파일과 고친 추적 파일 보존 · 표식은 작업 트리를 안 더럽힌다",
        first.code === 1 && /same install command/.test(first.out) && clean && second.code === 0 && second.ci === 1 && kept && partials(main).length === 0 && onlyMark(main),
        { clean, kept, first: brief(first), second: brief(second) }));
      const third = await install(main);
      out.push(assert("★의존성까지 끝난 뒤 재개하면 npm ci 를 다시 부르지 않는다(도는 데몬 밑에서 node_modules 를 비우지 않게)",
        third.code === 0 && third.ci === 0 && /only setup is left/.test(third.out), brief(third)));
    }

    // 설치기가 다시 처리할 수 있는 실패 — 직접 npm 명령은 표식에 안 남아 다른 터미널의 설치와 겹친다. 같은 설치 명령 하나만 준다.
    for (const fake of ["ci-fail", "ci-no-native"]) {
      const dir = path.join(caseDir(`hint-${fake}`), "tiguclaw");
      const r = await install(dir, { fake });
      out.push(assert(`★설치기가 다시 처리할 수 있는 실패는 같은 설치 명령만 안내한다 — ${fake}`,
        r.code === 1 && r.out.includes(`install.sh | TIGUCLAW_DIR='${dir}' sh`) && !/npm (ci|rebuild|run onboard)( |$)/m.test(r.out.replace(/failed at npm ci \(/, "")), brief(r)));
    }

    // ② npm ci 도중 강제 종료
    {
      const dir = path.join(caseDir("ci-kill"), "tiguclaw");
      const first = await install(dir, { fake: "ci-kill" });
      const second = await install(dir);
      out.push(assert("★npm ci 도중 강제 종료 → 같은 명령이 다시 깔고 끝낸다",
        first.signal === "SIGKILL" && second.code === 0 && second.ci === 1, { first: brief(first), second: brief(second) }));
    }

    // ③ 내려받는 도중 강제 종료 — 설치 자리엔 아무것도 없고, 남은 폴더는 지우지 않고 알린다
    {
      const dir = path.join(caseDir("clone-kill"), "tiguclaw");
      const first = await install(dir, { fake: "clone-kill" });
      const left = partials(dir);
      const leftPath = path.join(path.dirname(dir), left[0] ?? "none");
      const clear = !existsSync(dir) && left.length === 1;
      const before = clear ? snapshot(leftPath) : "";
      const second = await install(dir);
      out.push(assert("★내려받는 도중 강제 종료 → 같은 명령이 성공하고 · 남은 부분 폴더는 그대로 두고 알린다",
        first.signal === "SIGKILL" && clear && second.code === 0 && second.ci === 1 && existsSync(leftPath) && snapshot(leftPath) === before && second.out.includes(leftPath),
        { clear, left, first: brief(first), second: brief(second) }));
    }

    // ④ 전용 Node — 첫 설치 · 거절 · 재개 때 받기 · 있는 것 쓰기 · 못 쓰는 것 보존
    const dist = { FAKE_DIST: path.join(root, "dist"), TIGUCLAW_AUTO_NODE: "1" };
    {
      const dir = path.join(caseDir("private-fresh"), "tiguclaw");
      const refused = await install(dir, { oldNode: true });
      const nothing = !existsSync(dir) && partials(dir).length === 0;
      const r = await install(dir, { oldNode: true, env: dist });
      out.push(assert("전용 Node 첫 설치 — 동의가 없으면 아무것도 안 만들고 · 동의하면 받아 설치 폴더 안에 두고 그 npm 으로 깐다",
        refused.code === 1 && nothing && refused.calls.length === 0 && r.code === 0 && r.calls.some((c) => c.startsWith("private ci")) &&
          existsSync(path.join(dir, ".node/bin/node")) && partials(dir).length === 0 && r.out.includes(`PATH='${dir}/.node/bin':"$PATH" npm run onboard`),
        { nothing, refused: brief(refused), run: brief(r) }));
    }
    {
      const dir = await interrupted("private-late");
      const r = await install(dir, { oldNode: true, env: dist });
      out.push(assert("재개할 때 쓸 Node 가 없으면 받아서 `.node` 에 두고 잇는다(중간 이름을 남기지 않는다)",
        r.code === 0 && r.calls.some((c) => c.startsWith("private ci")) && existsSync(path.join(dir, ".node/bin/node")) &&
          !readdirSync(path.join(dir, ".git")).some((n) => n.startsWith("tiguclaw-node.")), brief(r)));
    }
    {
      const dir = await interrupted("private-resume");
      putPrivateNode(path.join(dir, ".node"));
      const r = await install(dir, { oldNode: true });
      const pathShown = `PATH='${dir}/.node/bin':"$PATH" npm`;
      out.push(assert("★전용 Node 가 있는 재개는 그것을 쓰고, 안내 명령에 PATH 를 싣는다",
        r.code === 0 && r.ci === 1 && r.calls.every((c) => c.startsWith("private ")) && r.out.includes(`${pathShown} run onboard`), brief(r)));

      // 설정까지 끝난 설치 — 안내한 onboard 명령을 node 없는 셸에서 그대로 돌려 본다.
      clearInstallIncomplete(dir);
      const stopped = await untouched("전용 Node 로 끝난 설치는 안 건드리고 PATH 실은 두 명령을 준다", path.dirname(dir), dir, (x) => bothCommands(x) && x.out.includes(pathShown), { oldNode: true });
      const printed = runPrinted(stopped, "/usr/bin:/bin");
      out.push(assert("★멈추며 안내한 onboard 명령이 node 없는 새 셸에서 그대로 돈다", printed.ran === "private run onboard", printed));
    }
    {
      // PATH 는 `:` 로 나뉘어 그런 경로의 전용 Node 는 못 쓴다 — `.node` 를 옮기라고만 하면 다시 받고 같은 자리에서 멈추기를 되풀이한다.
      const dir = path.join(caseDir("colon"), "ti:guclaw");
      const elsewhere = (r: Run): boolean => /path without ':'/.test(r.out) && r.out.includes("install.sh | TIGUCLAW_DIR=/your/path sh");
      const first = await install(dir, { oldNode: true, env: dist });
      await untouched("★`:` 가 든 경로에서 전용 Node 가 안 돌면 처음에도, 다시 돌려도 `:` 없는 경로로 설치하라고 안내한다", path.dirname(dir), dir,
        (r) => first.code === 1 && first.ci === 0 && elsewhere(first) && elsewhere(r), { oldNode: true });
    }
    // 표식 없이 반쯤 깔린 폴더(옛 설치기가 남긴 것) — onboard 만으로는 의존성이 안 고쳐진다.
    for (const kind of ["system", "private"] as const) {
      const dir = await interrupted(`half-${kind}`);
      clearInstallIncomplete(dir);
      if (kind === "private") putPrivateNode(path.join(dir, ".node"));
      const stopped = await untouched(`표식 없이 의존성이 반쯤 깔린 폴더는 안 건드리고 안내한다 — ${kind} node`, path.dirname(dir), dir, bothCommands);
      const printed = runPrinted(stopped, kind === "private" ? "/usr/bin:/bin" : `${root}/node:/usr/bin:/bin`);
      out.push(assert(`★그 안내 명령은 의존성을 다시 깐 뒤 onboard 를 부른다 — ${kind} node`,
        printed.ran === `${kind} ci --ignore-scripts=false\n${kind} run onboard`, printed));
    }
    {
      const dir = await interrupted("private-broken");
      mkdirSync(path.join(dir, ".node/bin"), { recursive: true });
      exe(path.join(dir, ".node/bin/node"), "#!/bin/sh\nexit 1\n");
      exe(path.join(dir, ".node/bin/npm"), "#!/bin/sh\nexit 1\n");
      await untouched("★못 쓰는 `.node` 는 덮지 않고 멈춘다", path.dirname(dir), dir, (r) => r.out.includes(`${dir}/.node`));
    }

    // ⑤ 표식 없는 폴더 · 불완전한 폴더 · 무관한 폴더 · 출처가 다른 폴더
    clearInstallIncomplete(main);
    await untouched("★표식 없는 정상 설치는 안 건드리고 update·onboard 두 명령을 준다(«이미 설치됨» 으로 단정하지 않는다)", path.dirname(main), main, (r) => bothCommands(r) && !/already installed/.test(r.out));
    for (const [name, make] of [
      ["git-only", (_d: string): void => undefined],
      // bin/tiguclaw.mjs 까지 둬야 package.json 이름 검사만이 가른다(없으면 그 검사를 지워도 초록).
      ["unrelated", (d: string): void => { mkdirSync(path.join(d, "bin")); writeFileSync(path.join(d, "bin/tiguclaw.mjs"), "// fixture\n"); writeFileSync(path.join(d, "mine.txt"), "user data"); writeFileSync(path.join(d, "package.json"), '{\n  "name": "other"\n}\n'); }],
    ] as const) {
      const dir = path.join(caseDir(name), "tiguclaw");
      mkdirSync(dir);
      git(dir, "init", "-q");
      make(dir);
      await untouched(`★완전한 tiguclaw 폴더가 아니면 무변경으로 멈추고, 다른 경로 명령의 변수는 sh 쪽에 건다 — ${name}`, path.dirname(dir), dir,
        (r) => r.out.includes(`install.sh | TIGUCLAW_DIR='${dir}2' sh`) && !/npx tiguclaw update/.test(r.out));
    }
    {
      const dir = await interrupted("foreign-origin");
      git(dir, "remote", "set-url", "origin", "https://example.invalid/fork/tiguclaw.git");
      await untouched("★표식이 있어도 공식 저장소에서 받은 것이 아니면 잇지 않는다", path.dirname(dir), dir, bothCommands);
      git(dir, "remote", "set-url", "origin", OFFICIAL);
      writeFileSync(path.join(dir, MARK), "not a pid\n");
      await untouched("표식 내용이 숫자가 아니면 잇지 않는다", path.dirname(dir), dir, bothCommands);
    }

    // ⑥ 심링크 — 따라가서 바꾸지 않는다
    {
      const real = await interrupted("dir-link");
      const link = path.join(path.dirname(real), "link");
      symlinkSync(real, link);
      await untouched("★설치 자리가 심링크면 잇지 않는다", path.dirname(real), link, bothCommands);
      const dangling = path.join(path.dirname(real), "dangling");
      symlinkSync(path.join(root, "nowhere"), dangling);
      await untouched("★끊어진 심링크도 «없음» 으로 읽지 않는다", path.dirname(real), dangling, (r) => /not a complete tiguclaw folder/.test(r.out));
    }
    {
      const dir = await interrupted("modules-link");
      const outside = path.join(path.dirname(dir), "shared-modules");
      renameSync(path.join(dir, "node_modules"), outside);
      symlinkSync(outside, path.join(dir, "node_modules"));
      const safeStop = (r: Run): boolean => r.out.includes(`${dir}/node_modules is a symbolic link`) && /already works for you, leave it as it is/.test(r.out) &&
        r.out.includes(`install.sh | TIGUCLAW_DIR='${dir}2' sh`) && !/npm ci|npm run onboard|tiguclaw update/.test(r.out);
      await untouched("★node_modules 가 심링크면 잇지 않고, 그 너머를 비울 수 있는 명령도 안내하지 않는다 — 덜 깔림", path.dirname(dir), dir, safeStop);
      // 완료 기록만 있고 tsx 가 없으면 onboard 가 스스로 npm ci 를 부른다 — 그 명령도 안내하면 안 된다.
      writeFileSync(path.join(outside, ".package-lock.json"), "{}");
      await untouched("★node_modules 가 심링크면 완료 기록만 있어도 마찬가지다 — 완료 기록 있음·tsx 없음", path.dirname(dir), dir, safeStop);
      mkdirSync(path.join(outside, "tsx/dist"), { recursive: true });
      writeFileSync(path.join(outside, "tsx/dist/cli.mjs"), "// fixture\n");
      await untouched("★node_modules 가 심링크면 의존성이 다 깔려 있어도 마찬가지다 — 완료 기록·tsx 있음", path.dirname(dir), dir, safeStop);
    }

    // ⑦ 동시 실행
    {
      const dir = await interrupted("alive");
      writeFileSync(path.join(dir, MARK), `${process.pid}\n`);
      await untouched("★표식의 설치기가 살아 있으면 멈추고 표식도 그대로", path.dirname(dir), dir, (r) => r.out.includes(String(process.pid)) && /npm run onboard/.test(r.out));
    }
    {
      // 설치기만 강제 종료되고 npm 은 살아 있다 — 대역은 해제 신호나 자기 시한(20초)에 스스로 끝난다.
      const dir = path.join(caseDir("orphan-npm"), "tiguclaw");
      const release = path.join(root, "release-orphan");
      const first = install(dir, { fake: "ci-orphan", env: { RELEASE: release } });
      try {
        const held = await waitHeld(dir, release);
        await untouched("★설치기만 죽고 npm 이 아직 돌면 겹쳐 깔지 않고 멈춘다 — 안내한 번호가 그 npm 이다", path.dirname(dir), dir,
          (r) => held.installerGone && held.worker !== "" && r.out.includes(`(process ${held.worker})`));
      } finally { writeFileSync(release, ""); }
      const ended = await first;
      const third = await install(dir);
      out.push(assert("★그 npm 이 끝난 뒤 같은 명령은 이어서 끝난다",
        ended.signal === "SIGKILL" && !ended.timedOut && third.code === 0 && /only setup is left/.test(third.out), { first: brief(ended), third: brief(third) }));
    }
    {
      // 표식에 설치기 PID 만 있어 다음 설치가 정당하게 재개한다 — 늦게 깨어난 첫 작업 셸이 그 밑에서 npm 을 돌리면 안 된다.
      const dir = path.join(caseDir("late-shell"), "tiguclaw");
      const release = path.join(root, "release-late-shell");
      const pending = install(dir, { fake: "sh-hold", env: { RELEASE: release } });
      let held: Held, second: Run;
      try {
        held = await waitHeld(dir, release);
        second = await install(dir);
      } finally { writeFileSync(release, ""); }
      // 작업 셸이 출력 파이프를 쥐고 있어 `close` 는 그것까지 끝난 뒤에 온다 — first.calls 는 해제 뒤에 읽은 값이다.
      const first = await pending;
      out.push(assert("★설치기가 죽고 다른 설치가 이어받은 뒤에 깨어난 작업 셸은 npm 을 부르지 않는다",
        held.installerGone && held.worker !== "" && held.pids.length === 1 && second.code === 0 && second.ci === 1 &&
          first.signal === "SIGKILL" && !first.timedOut && first.ci === 0 && /Another install took over/.test(first.out),
        { held, first: brief(first), second: brief(second) }));
    }
    {
      // 작업 셸이 확인을 통과한 직후 설치기만 죽었다 — 곧 npm 을 부를 셸이므로 표식에 이미 적혀 있어야 다음 설치가 물러난다.
      const dir = path.join(caseDir("checked-shell"), "tiguclaw");
      const release = path.join(root, "release-checked-shell");
      const pending = install(dir, { fake: "grep-hold", env: { RELEASE: release } });
      try {
        const held = await waitHeld(dir, release);
        const alive = (): boolean => { try { process.kill(Number(held.worker), 0); return true; } catch { return false; } };
        await untouched("★작업 셸이 확인을 통과한 뒤 설치기가 죽어도 겹쳐 깔지 않고 멈춘다 — 안내한 번호가 살아 있는 그 셸이다", path.dirname(dir), dir,
          (r) => held.installerGone && held.worker !== "" && alive() && r.out.includes(`(process ${held.worker})`));
      } finally { writeFileSync(release, ""); }
      const first = await pending;
      out.push(assert("그 작업 셸은 풀려나면 자기 npm 을 한 번 돌리고 끝난다",
        first.signal === "SIGKILL" && !first.timedOut && first.ci === 1, brief(first)));
    }
    // 표식을 쓰는 자리는 둘이다 — 첫 설치와 재개권을 얻은 설치.
    for (const kind of ["첫 설치", "재개한 설치"] as const) {
      const dir = kind === "첫 설치" ? path.join(caseDir("build-left"), "tiguclaw") : await interrupted("build-left-resumed");
      const release = path.join(root, `release-${path.basename(path.dirname(dir))}`);
      const first = await install(dir, { fake: "ci-build-left", env: { RELEASE: release }, nested: true });
      const heldBy = Date.now() + 5_000;
      while (!existsSync(`${release}.held`) && Date.now() < heldBy) await new Promise((r) => setTimeout(r, 25));
      const gone = (pid: string): boolean => { try { process.kill(Number(pid), 0); return false; } catch { return true; } };
      const build = existsSync(`${release}.held`) ? readFileSync(`${release}.held`, "utf8").trim() : "";
      try {
        await untouched(`★npm 까지 끝나고 그 아래 빌드만 남아도 겹쳐 깔지 않고 멈춘다 — ${kind} · 표식의 PID 는 다 끝났고 그룹만 살아 있다`, path.dirname(dir), dir,
          (r) => first.code === 1 && markPids(dir).length === 2 && markPids(dir).every(gone) && build !== "" && !gone(build) && cannotTell(r));
      } finally { writeFileSync(release, ""); }
      const until = Date.now() + 5_000;
      while (build !== "" && !gone(build) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
      const third = await install(dir);
      out.push(assert(`★그 빌드가 끝난 뒤 같은 명령은 이어서 끝난다 — ${kind}`,third.code === 0 && third.ci === 1, brief(third)));
    }
    {
      // 다른 설치가 표식을 옮긴 사이 늦은 작업 셸이 새로 만든 표식 — PID 가 다 끝났어도 그 설치의 npm 은 돌고 있을 수 있다.
      const dir = await interrupted("stray-mark");
      const [installer, worker] = markPids(dir);
      for (const [what, body] of [["그룹 줄만 있음", "g999999\n"], ["첫 줄이 빔", "\ng999999\n"],["그룹 번호가 깨짐", `${installer}\ngg\n${worker}\n`]] as const) {
        writeFileSync(path.join(dir, MARK), body);
        await untouched(`설치기가 쓸 수 없는 모양의 표식은 잇지 않는다 — ${what}`, path.dirname(dir), dir, bothCommands);
      }
      writeFileSync(path.join(dir, MARK), `${worker}\n`);
      await untouched("★설치기의 그룹 줄이 없는 표식은 믿지 않고 멈춘다", path.dirname(dir), dir, cannotTell);
    }
    {
      const dir = path.join(caseDir("no-ps"), "tiguclaw");
      const first = await install(dir, { fake: "no-ps" });
      const blank = markLines(dir).includes("g");
      await untouched("★프로세스 그룹을 알 수 없는 기계(ps 없음)에서는 잇지 않고 직접 이어 갈 명령을 안내한다", path.dirname(dir), dir, (r) => first.code === 0 && blank && cannotTell(r));
    }
    {
      const dir = await interrupted("claim-exists");
      const mine = path.join(path.dirname(dir), "mine.txt");
      writeFileSync(mine, "mine\n");
      const mark = readFileSync(path.join(dir, MARK), "utf8");
      const r = await install(dir, { fake: "claim-exists", env: { VICTIM: mine } });
      const claims = readdirSync(path.join(dir, ".git")).filter((n) => n.startsWith("tiguclaw-resume."));
      const link = path.join(dir, ".git", claims[0] ?? "none", "new");
      const linkKept = claims.length === 1 && existsSync(link) && lstatSync(link).isSymbolicLink() && readlinkSync(link) === mine;
      const kept = { mine: readFileSync(mine, "utf8") === "mine\n", link: linkKept, mark: existsSync(path.join(dir, MARK)) && readFileSync(path.join(dir, MARK), "utf8") === mark };
      out.push(assert("★재개권 폴더 자리에 이미 무언가 있으면 쓰지 않고 멈춘다 — 링크 너머 사용자 파일·링크·표식 보존",
        r.code === 1 && r.calls.length === 0 && Object.values(kept).every(Boolean), { kept, ...(brief(r) as object) }));
    }
    {
      const dir = await interrupted("two-at-once");
      const release = path.join(root, "release");
      const o: RunOptions = { fake: "ci-hold", env: { RELEASE: release } };
      // 이긴 쪽은 진 쪽이 끝날 때까지 npm ci 에 머문다 — 순서가 아니라 판정이 갈리게.
      const both = [install(dir, o), install(dir, o)].map((p) => p.then((r) => { writeFileSync(release, ""); return r; }));
      const rs = await Promise.all(both);
      out.push(assert("★끊긴 설치에 두 개를 동시에 띄우면 정확히 하나만 잇는다",
        rs.map((r) => r.code).sort().join() === "0,1" && rs.reduce((n, r) => n + r.ci, 0) === 1, rs.map(brief)));
    }
    {
      const dir = await interrupted("claim-race");
      const ino = lstatSync(path.join(dir, MARK)).ino;
      const r = await install(dir, { fake: "claim-race", env: { RIVAL: String(process.pid) } });
      // 사본이 아니라 같은 파일이어야 한다 — 이미 열어 둔 작업 셸이 늦게 적는 PID 가 남는다(대역은 제자리에 덮어써 inode 를 안 바꾼다).
      const sameFile = existsSync(path.join(dir, MARK)) && lstatSync(path.join(dir, MARK)).ino === ino;
      out.push(assert("★재개권을 뺏긴 순간이면 상대 표식을 같은 파일로 되돌려 놓고 멈춘다",
        r.code === 1 && r.calls.length === 0 && markPids(dir).join() === String(process.pid) && sameFile && onlyMark(dir), { mark: markPids(dir), sameFile, ...(brief(r) as object) }));
    }
    {
      const dir = await interrupted("ln-race");
      const r = await install(dir, { fake: "ln-race", env: { RIVAL: String(process.pid) } });
      out.push(assert("★표식을 옮긴 뒤 그 자리에 다른 표식이 생기면 덮지도, 옛 PID 를 덧붙이지도 않고 멈춘다",
        r.code === 1 && r.calls.length === 0 && markPids(dir).join() === String(process.pid) && onlyMark(dir) && /Could not take over/.test(r.out),
        { mark: markPids(dir), ...(brief(r) as object) }));
    }
    {
      const dir = path.join(caseDir("clone-race"), "tiguclaw");
      const r = await install(dir, { fake: "clone-race" });
      const left = partials(dir);
      out.push(assert("★내려받는 사이 설치 자리가 생기면 덮지도, 그 안으로 넣지도 않는다",
        r.code === 1 && r.ci === 0 && readdirSync(dir).join() === "mine.txt" && left.length === 1 && r.out.includes(left[0]!), { inside: readdirSync(dir), left, ...(brief(r) as object) }));
    }

    // ⑧ 경로 — 공백·$·작은따옴표 · 상대 경로와 끝 슬래시
    {
      const dir = path.join(caseDir("odd path"), "my $HOME 'tc' dir");
      const first = await install(dir, { fake: "ci-fail" });
      const second = await install(dir);
      out.push(assert("★공백·$·작은따옴표 경로에서도 끊긴 뒤 이어진다",
        first.code === 1 && second.code === 0 && second.ci === 1 && existsSync(path.join(dir, "node_modules/native-ok")), { first: brief(first), second: brief(second) }));
      const cwd = caseDir("relative");
      const rel = await install("sub//", { cwd });
      out.push(assert("상대 경로·끝 슬래시는 절대 경로로 — 안내 명령이 어디서 붙여넣어도 맞다",
        rel.code === 0 && existsSync(path.join(cwd, "sub/node_modules/native-ok")) && rel.out.includes(`cd '${cwd}/sub' && npm run onboard`), brief(rel)));
    }
    {
      // `link/..` — 물리로는 real/, 글자로는 base/. 옆에 남의 프로젝트를 둬서 `cd` 가 그리로 새면 드러나게 한다.
      const base = caseDir("dotdot");
      mkdirSync(path.join(base, "real/inner"), { recursive: true });
      symlinkSync(path.join(base, "real/inner"), path.join(base, "link"));
      const other = path.join(base, "proj");
      mkdirSync(path.join(other, "node_modules"), { recursive: true });
      writeFileSync(path.join(other, "node_modules/keep.txt"), "mine\n");
      writeFileSync(path.join(other, "package.json"), '{\n  "name": "other"\n}\n');
      const before = snapshot(other);
      const r = await install(`${base}/link/../proj`);
      out.push(assert("★링크 뒤의 `..` 는 실제 폴더로 확정해 설치한다 — 글자로만 같은 옆 프로젝트는 그대로",
        r.code === 0 && r.ci === 1 && snapshot(other) === before && existsSync(path.join(base, "real/proj/node_modules/native-ok")) &&
          r.out.includes(`cd '${base}/real/proj' && npm run onboard`), brief(r)));
      for (const bad of [`${base}/link/..`, `${base}/none/../x`]) {
        await untouched(`확정할 수 없는 \`..\` 경로는 무변경으로 멈춘다 — ${bad.slice(base.length)}`, base, bad, (x) => /path without '\.\.'/.test(x.out));
      }
    }

    // ⑨ dash(Debian·Ubuntu 의 /bin/sh) — 터미널 열기에 실패해도 셸이 죽지 않고 안내까지 간다. 두 자리(Node 질문 · onboard)를 다 지난다
    {
      const name = "★dash 에서 제어 터미널 없이 돌려도 조용히 죽지 않는다 — Node 가 없으면 안내하고 멈추고 · 있으면 끝내고 onboard 를 안내한다";
      const shell = "/bin/dash";
      if (!existsSync(shell)) out.push(skip(name, "이 기계에 /bin/dash 가 없다"));
      else {
        const dir = path.join(caseDir("dash"), "tiguclaw");
        const noNode = await install(dir, { shell, oldNode: true });
        const nothing = !existsSync(dir);
        const r = await install(dir, { shell });
        out.push(assert(name,
          noNode.code === 1 && nothing && /rerun with TIGUCLAW_AUTO_NODE=1/.test(noNode.out) &&
            r.code === 0 && r.ci === 1 && /only setup is left/.test(r.out) && r.out.includes(`cd '${dir}' && npm run onboard`),
          { nothing, noNode: brief(noNode), run: brief(r) }));
      }
    }

    // ⑩ 표식을 지우는 자리
    {
      const base = caseDir("mark");
      const withMark = path.join(base, "a");
      mkdirSync(path.join(withMark, ".git"), { recursive: true });
      writeFileSync(path.join(withMark, MARK), "1\n");
      writeFileSync(path.join(withMark, ".git/HEAD"), "keep");
      const fileGit = path.join(base, "b");
      mkdirSync(fileGit);
      writeFileSync(path.join(fileGit, ".git"), "gitdir: elsewhere\n");
      const locked = path.join(base, "c");
      mkdirSync(path.join(locked, ".git"), { recursive: true });
      writeFileSync(path.join(locked, MARK), "1\n");
      chmodSync(path.join(locked, ".git"), 0o555);
      let threw = "";
      try {
        for (const d of [withMark, withMark, fileGit, path.join(base, "none"), locked]) clearInstallIncomplete(d);
      } catch (e) { threw = String(e); } finally { chmodSync(path.join(locked, ".git"), 0o755); }
      out.push(assert("표식 삭제 — 표식만 지우고 · 없거나 `.git` 이 파일이거나 못 지워도 던지지 않는다",
        threw === "" && readdirSync(path.join(withMark, ".git")).join() === "HEAD" && readFileSync(path.join(fileGit, ".git"), "utf8") === "gitdir: elsewhere\n", { threw }));
      const cli = stripComments(readSourceSync("src/cli.ts"));
      const body = cli.slice(cli.indexOf("const onboard = async"), cli.indexOf("const USAGE"));
      const at = body.indexOf("clearInstallIncomplete(process.cwd());");
      const wired = {
        once: (body.match(/clearInstallIncomplete\(/g) ?? []).length === 1,
        afterVerdict: at > body.indexOf("if (!ready.daemon || !ready.dashboard || doctorRc !== 0) {") && /return 1;\s*\}\s*$/.test(body.slice(0, at)),
        beforeSuccessBranches: at >= 0 && at < body.indexOf("if (!dashboardOn) {"),
      };
      out.push(assert("★표식은 onboard 가 성공 판정한 뒤, 대시보드를 꺼 둔 설치까지 덮는 자리에서 한 번만 지운다", Object.values(wired).every(Boolean), wired));
    }
    return out;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

export const check: RegressionCheck = {
  name: "install-resume",
  guards: "중단된 한 줄 설치를 «이미 설치됨» 으로 읽어 update 로 보내던 것 — 같은 명령으로 잇고, 확실하지 않은 폴더는 안 건드린다",
  run,
};
