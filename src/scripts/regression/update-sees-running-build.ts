/**
 * 회귀: **«받을 커밋 없음» 을 «최신» 으로 읽지 않는다** — built 의 `/update` 는 돌고 있는 빌드·디스크 dist 의 커밋을 본다 (2026-10-30).
 *
 * 사고(프로젝트돌쇠, 실측): 소스를 `git checkout` 만 하고 빌드·재시작을 안 한 인스턴스에서 `/update` 가 `up-to-date` 로 끝났다.
 *  소스 0.79.0 · dist 10-29 · `/health` 0.78.0 · 로그는 `self-update: ripgrep 확인` 한 줄. 다시 눌러도 같아서 **빠져나올 길이 없었다**
 *  (`/restart` 는 옛 dist 를 다시 싣는다). 판정이 «이 호출 동안 HEAD 가 움직였나» 뿐이었고, «무엇이 돌고 있나» 는 기록하는 곳도
 *  비교하는 곳도 없었다. 설계: docs/decisions/2026-10-30-update-uptodate-running-build.md
 *
 * 무엇을 재나(둘 다 **실행**한다 — 소스 문자열을 세지 않는다):
 *  ① `bin/copy-dist-assets.mjs` 가 빌드를 끝까지 마쳤을 때만 HEAD 를 적고, 지우기 모드·위치 인자·git 실패에서 계약대로 군다.
 *     그 기록을 `self-update.ts` 의 `readBuildCommit` 으로 읽는다 — 두 파일의 이름이 갈리면 여기서 빨개진다.
 *  ② 실제 git 저장소에서 `runSelfUpdate` 를 분기마다(최신 · source · 소스로 돎 · dirty · 설치 실패 · native 실패 · 재빌드 실패 · 성공)
 *     돌린다 — 자식 프로세스에서(성공 경로가 잠금을 쥔 채 끝나고, PATH·env 를 바꾸므로).
 *     (2026-12-13) 실패 뒤 되돌리기의 실제 결과(정상 복원 · 의존성 복원 실패 · 코드 복원 실패 · 복원 생략)와, 그 결과를
 *     슬래시(`formatSelfUpdateResult`)·비서 도구(`renderResult`)가 같은 문장으로 말하고 최초 원인을 남기는지도 잰다.
 *  ③ (R2) 재시작 감독자가 **측정되지 않으면** 새 갈래는 아무것도 바꾸지 않는다 — 종전 이 입력에선 프로세스가 살아 있었다.
 *     측정 함수(`keepAliveServiceOwnsProcess`)는 launchctl 대역으로 표를 돌리고, 주입 없는 built 배치에서도 거짓(이 자식은 작업이 아니다).
 * 등급: **동작**.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { spawnProbe } from "./_probe-helpers.js";

const REPO = path.resolve(import.meta.dirname, "../../..");

type Row = {
  name: string; status: string; from?: string; to?: string; changedFiles?: number; rollback?: string; error: string; errorFull: string;
  slash: string; tool: string; causeKept: boolean | null; otherBuild: string | null;
  restarted: number; npm: string[]; tsc: string[]; head: string; diskStamp: string | null; oldKept: boolean; newEntry: boolean;
  leftovers: string[]; userEdit: string; marker: Record<string, unknown> | null; noSupervisor: boolean; ripgrep: number;
};

export const check: RegressionCheck = {
  name: "update-sees-running-build",
  guards:
    "HEAD 가 원격과 같으면 돌고 있는 빌드·디스크 dist 가 옛 커밋이어도 /update 가 «이미 최신» 으로 끝나 채팅으로는 빠져나올 길이 없던 것 (등급: 동작)",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const { readBuildCommit, BUILD_COMMIT_FILE } = await import("../../core/self-update.js");

    // ── ① 기록 스크립트 ────────────────────────────────────────────────────────────
    const tmp = mkdtempSync(path.join(os.tmpdir(), "upd-build-commit-"));
    try {
      const git = (args: string[]): string => execFileSync("git", args, { cwd: tmp, encoding: "utf8" }).trim();
      git(["init", "-q"]);
      git(["config", "user.email", "r@r.invalid"]);
      git(["config", "user.name", "r"]);
      writeFileSync(path.join(tmp, "x.txt"), "1\n");
      git(["add", "-A"]);
      git(["commit", "-q", "-m", "c"]);
      const head = git(["rev-parse", "HEAD"]).toLowerCase();
      // ★임시 레포 안으로 복사해 돌린다 — repoRoot 를 자기 위치에서 뽑으므로, 진짜 경로로 부르면 실제 dist 를 건드린다.
      mkdirSync(path.join(tmp, "bin"));
      copyFileSync(path.join(REPO, "bin", "copy-dist-assets.mjs"), path.join(tmp, "bin", "copy-dist-assets.mjs"));
      for (const helper of ["runtime-identity.mjs", "update-marker.mjs"]) copyFileSync(path.join(REPO,"bin",helper),path.join(tmp,"bin",helper));
      const copy = (args: string[], env?: NodeJS.ProcessEnv): number => {
        try {
          execFileSync(process.execPath, [path.join(tmp, "bin", "copy-dist-assets.mjs"), ...args], { cwd: tmp, stdio: "pipe", env: env ?? process.env });
          return 0;
        } catch (e) {
          return (e as { status?: number }).status ?? 1;
        }
      };
      const dist = path.join(tmp, "dist");
      const stamp = (dir: string): string | null => readBuildCommit(dir);

      const rcNoDist = copy(["--forget-build-commit"]);
      out.push(assert("지우기 모드: dist 가 없어도(첫 빌드) 성공하고 아무것도 만들지 않는다", rcNoDist === 0 && !existsSync(dist), `rc=${rcNoDist} dist=${existsSync(dist)}`));

      mkdirSync(dist);
      writeFileSync(path.join(dist, "asset.txt"), "keep\n");
      writeFileSync(path.join(dist, BUILD_COMMIT_FILE), `${"a".repeat(40)}\n`);
      const rcForget = copy(["--forget-build-commit"]);
      out.push(
        assert(
          "★지우기 모드: 기록만 지우고 다른 파일은 그대로(tsc 가 쓰기 전에 «그 커밋으로 빌드됨» 을 거둔다)",
          rcForget === 0 && !existsSync(path.join(dist, BUILD_COMMIT_FILE)) && readFileSync(path.join(dist, "asset.txt"), "utf8") === "keep\n",
          `rc=${rcForget} 기록=${existsSync(path.join(dist, BUILD_COMMIT_FILE))}`,
        ),
      );

      const rcCopy = copy([]);
      out.push(assert("★복사(무인자)가 끝까지 되면 dist 에 HEAD 를 적고, self-update 가 그 이름·형식으로 읽는다", rcCopy === 0 && stamp(dist) === head, `rc=${rcCopy} 읽음=${stamp(dist)} HEAD=${head}`));

      const srcContract = await import(new URL("../../../bin/update-marker.mjs", import.meta.url).href);
      const builtContract = await import(new URL(`file://${path.join(dist,"bin/update-marker.mjs")}`).href);
      const boot = {instanceId:"a".repeat(64),bootId:"11111111-1111-4111-8111-111111111111",startedAt:Date.now(),revision:head};
      const marker = {mode:"cli",state:"confirmed",expected:{instanceId:boot.instanceId,notBefore:boot.startedAt,oldBootIds:[],revision:head},confirmed:boot};
      out.push(assert("source/built copied success contract both execute; wrong revision rejected",srcContract.updateMarkerMatches(marker,boot)&&builtContract.updateMarkerMatches(marker,boot)&&!builtContract.updateMarkerMatches(marker,{...boot,revision:"0".repeat(40)}), {sourceExports:Object.keys(srcContract),builtExports:Object.keys(builtContract),revision:head}));
      const staging = path.join(tmp, ".dist-staging-x");
      mkdirSync(staging);
      writeFileSync(path.join(dist, BUILD_COMMIT_FILE), `${"b".repeat(40)}\n`);
      const rcStage = copy([".dist-staging-x"]);
      out.push(
        assert(
          "위치 인자(스테이징): 기록은 그 대상에만 — 활성 dist 의 기록은 건드리지 않는다",
          rcStage === 0 && stamp(staging) === head && stamp(dist) === "b".repeat(40),
          `rc=${rcStage} 스테이징=${stamp(staging)} dist=${stamp(dist)}`,
        ),
      );

      // git 을 못 찾는 환경 — 옛 기록이 남으면 다른 커밋을 거짓으로 말한다.
      const rcNoGit = copy([], { PATH: path.join(tmp, "no-such-bin") });
      out.push(assert("★git 을 못 읽으면 기록이 없다(이전 기록도 남기지 않는다)", rcNoGit === 0 && !existsSync(path.join(dist, BUILD_COMMIT_FILE)), `rc=${rcNoGit} 기록=${existsSync(path.join(dist, BUILD_COMMIT_FILE))}`));

      // ★복사가 **도중에** 실패하면 기록이 없다 (2026-10-30 v0.79.1 적대 검토 G3). 기록 쓰기를 자산 복사 앞으로 옮긴 변이가 위 검사를 전부
      //  통과했다 — 위 사례는 복사가 다 성공하거나(기록 = HEAD) git 만 실패해서(기록 없음) «기록이 복사보다 뒤인가» 를 묻지 않았다.
      //  마지막 복사 단계(packages)를 실패시킨다: 소스는 폴더인데 dist 쪽 같은 이름이 파일이면 `fs.cp` 가 던진다(OS 무관 — chmod 에 기대지 않는다).
      //  기록이 그 앞 어디로 옮겨져도 여기서 남는다. 이전 빌드 기록도 남지 않아야 한다(시작에서 지운다).
      mkdirSync(path.join(tmp, "packages", "p"), { recursive: true });
      writeFileSync(path.join(tmp, "packages", "p", "asset.txt"), "x\n");
      writeFileSync(path.join(dist, "packages"), "not a directory\n");
      writeFileSync(path.join(dist, BUILD_COMMIT_FILE), `${"c".repeat(40)}\n`);
      const rcMid = copy([]);
      out.push(
        assert(
          "★복사 도중 실패(마지막 단계 packages) = 실패 종료 + 기록 없음(새 HEAD 도, 이전 기록도) — 기록은 복사가 **다 끝난 뒤**에만",
          rcMid !== 0 && !existsSync(path.join(dist, BUILD_COMMIT_FILE)),
          `rc=${rcMid} 기록=${existsSync(path.join(dist, BUILD_COMMIT_FILE)) ? readFileSync(path.join(dist, BUILD_COMMIT_FILE), "utf8").trim() : "없음"}`,
        ),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // in-place 빌드는 tsc 가 dist 에 쓰기 **전에** 기록을 거둔다 — tsc 가 JS 를 내고 실패하면 `&&` 가 멈춰 끝의 기록 단계가 안 돈다.
    const bp = (JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts["build:prod"] ?? "";
    const seg = bp.split("&&").map((s) => s.trim());
    out.push(
      assert(
        "★build:prod = 기록 지우기 → tsc → 기록 쓰기(복사) 순서",
        seg.length === 3 &&
          /copy-dist-assets\.mjs --forget-build-commit$/.test(seg[0] ?? "") &&
          /^tsc -p tsconfig\.build\.json$/.test(seg[1] ?? "") &&
          /copy-dist-assets\.mjs$/.test(seg[2] ?? ""),
        bp,
      ),
    );

    // ── ③ 감독자 측정(launchctl 대역 표) ──────────────────────────────────────────────
    const { keepAliveServiceOwnsProcess } = await import("../../core/restart.js");
    const LIST = "PID\tStatus\tLabel\n-\t0\tcom.apple.x\n4242\t0\tcom.tiguclaw.devbot\n42\t0\tcom.other\n";
    const job = (pid: string, onDemand: string): string =>
      `{\n\t"Label" = "com.tiguclaw.devbot";\n\t"OnDemand" = ${onDemand};\n\t"PID" = ${pid};\n};\n`;
    type Lc = (args: string[]) => { status: number | null; stdout: string };
    const fake = (list: { status: number | null; stdout: string }, detail: { status: number | null; stdout: string }, seen?: string[][]): Lc =>
      (args) => {
        seen?.push(args);
        return args.length === 1 ? list : detail;
      };
    const seen: string[][] = [];
    const probe = (pid: number, lc: Lc, platform = "darwin"): boolean => keepAliveServiceOwnsProcess({ platform, pid, launchctl: lc });
    const rows: [string, boolean, boolean][] = [
      ["KeepAlive 작업의 그 PID", probe(4242, fake({ status: 0, stdout: LIST }, { status: 0, stdout: job("4242", "false") }, seen)), true],
      ["목록에 없는 PID(감독자 없이 띄운 고아 — ppid 1 이어도)", probe(5555, fake({ status: 0, stdout: LIST }, { status: 0, stdout: job("5555", "false") })), false],
      ["PID 앞자리만 같은 작업(424 ≠ 4242)", probe(424, fake({ status: 0, stdout: LIST }, { status: 0, stdout: job("424", "false") })), false],
      ["KeepAlive 아님(OnDemand = true)", probe(4242, fake({ status: 0, stdout: LIST }, { status: 0, stdout: job("4242", "true") })), false],
      ["작업 상세의 PID 가 다르다(그 사이 재기동)", probe(4242, fake({ status: 0, stdout: LIST }, { status: 0, stdout: job("4243", "false") })), false],
      ["목록 실패", probe(4242, fake({ status: 1, stdout: LIST }, { status: 0, stdout: job("4242", "false") })), false],
      ["상세 실패·시간 초과(status null)", probe(4242, fake({ status: 0, stdout: LIST }, { status: null, stdout: "" })), false],
      ["launchctl 이 던진다", probe(4242, () => { throw new Error("ENOENT"); }), false],
      ["linux — 측정 수단 없음", probe(4242, fake({ status: 0, stdout: LIST }, { status: 0, stdout: job("4242", "false") }), "linux"), false],
    ];
    const wrong = rows.filter(([, got, want]) => got !== want).map(([n, got]) => `${n}=${got}`);
    out.push(assert("★감독자 측정: KeepAlive 작업의 그 PID 일 때만 참 — 고아·비 KeepAlive·실패·리눅스는 거짓(모르면 죽지 않는다)", wrong.length === 0, wrong.join(" · ") || "9/9"));
    out.push(assert("감독자 측정: 라벨은 목록에서 찾은 그 작업으로 묻는다", JSON.stringify(seen) === JSON.stringify([["list"], ["list", "com.tiguclaw.devbot"]]), JSON.stringify(seen)));

    // ── ② 판정 — 자식에서 ──────────────────────────────────────────────────────────
    if (process.platform === "win32") {
      // Windows built 는 설치 블록 앞에서 CLI 로 위임한다(실제 업데이트를 띄운다) — 이 자식은 POSIX in-process 경로만 잰다.
      out.push(assert("(Windows: 판정 자식은 POSIX in-process 경로 전용 — 건너뜀)", true, "win32"));
      return out;
    }
    const child = spawnProbe(REPO, [path.join(REPO, "src", "scripts", "regression", "_update-sees-running-build-child.ts")], { cwd: REPO, timeout: 120_000 });
    const last = (child.stdout ?? "").trim().split("\n").filter((l) => l.startsWith("{")).pop() ?? "";
    type Boot = { status: string; from?: string; to?: string; restarted: number; npm: string[]; head: string; noSupervisor: boolean };
    type Child = { c0: string; h: string; results: Row[]; b0: string; bh: string; bootStale: Boot; bootUnmeasured: Boot; bootFresh: Boot; bootBlank: Boot };
    let parsed: Child | null = null;
    try {
      parsed = JSON.parse(last) as Child;
    } catch {
      parsed = null;
    }
    out.push(assert("자식이 실제로 돌았다", child.status === 0 && parsed !== null, `status=${child.status} stderr=${(child.stderr ?? "").slice(-300)}`));
    if (parsed === null) return out;
    const { c0, h } = parsed;
    const by = (n: string): Row => parsed!.results.find((r) => r.name === n) as Row;
    const show = (r: Row): string => JSON.stringify({ ...r, marker: r.marker === null ? null : "…" }).slice(0, 400);

    const latest = by("latest");
    out.push(assert("진짜 최신(실행 = 디스크 = HEAD)은 종전대로 no-op — 설치·빌드·재시작 0", latest.status === "up-to-date" && latest.restarted === 0 && latest.npm.length === 0 && latest.tsc.length === 0, show(latest)));
    const src = by("source-runtime");
    out.push(assert("source 런타임은 판정 대상이 아니다(종전 그대로 up-to-date)", src.status === "up-to-date" && src.restarted === 0 && src.npm.length === 0, show(src)));
    const boot = by("boot-from-source");
    out.push(assert("★소스로 도는 프로세스(부팅 기록 없음 = 판정 대상 아님)는 env 가 built 여도 오탐하지 않는다", boot.status === "up-to-date" && boot.restarted === 0 && boot.npm.length === 0, show(boot)));
    const dirty = by("dirty");
    out.push(assert("미커밋 추적 변경은 판정보다 먼저 거절 — 설치·빌드 0, 사용자 편집 보존", dirty.status === "failed" && dirty.error.includes("a.txt") && dirty.npm.length === 0 && dirty.userEdit === "user edit\n", show(dirty)));

    const inst = by("install-fails");
    out.push(
      assert(
        "★실행 빌드가 뒤처지면 «최신» 이 아니다 — 설치로 간다. 설치 실패면 롤백 재설치·재시작 0·HEAD·dist 그대로",
        inst.status === "failed" && inst.npm.length === 2 && inst.restarted === 0 && inst.head === h && inst.diskStamp === h && inst.oldKept,
        show(inst),
      ),
    );
    // ── 되돌리기 결과 — 실제 결과(코드·의존성)대로 말하고, 슬래시·비서 도구가 같은 문장 · 최초 원인 보존 (2026-12-13) ──
    //  종전: 의존성 재설치가 실패해도 «롤백됐고 정상 동작», 코드를 못 되돌려도 «그대로 정상 동작» 이었다(변경 전 재현 — 이 사례들).
    const { translate: tr } = await import("../../core/i18n.js");
    const normal = [tr("srv.update.state.rolledBack"), tr("srv.update.state.running")];
    // 상태 문장(키) + 슬래시 = 도구 + 최초 원인 보존 + 다른 갈래(정상 복원 · 되돌리기 없음)의 상태 문장 없음 + 복구 명령(카탈로그와 독립인 글자) +
    //  사례별 표식(has = 최초 실패의 표식 · not = 되돌리기 실패의 표식 — 원인이 되돌리기 오류로 바뀌지 않았는가).
    const says = (r: Row, key: string, mark: { has?: string[]; not?: string[] } = {}): boolean =>
      r.slash === r.tool && r.slash.includes(tr(key)) && r.causeKept === true &&
      (key === "srv.update.state.rolledBack" || (normal.every((t) => !r.slash.includes(t)) && r.slash.includes("`tiguclaw update`"))) &&
      (mark.has ?? []).every((m) => r.slash.includes(m)) && (mark.not ?? []).every((m) => !r.slash.includes(m));
    out.push(
      assert(
        "★의존성 복원 실패(코드는 되돌림)는 «되돌림·정상» 이 아니다 — deps-failed · 그 단계와 복구 방법 · 최초 원인 · 슬래시 = 도구",
        inst.rollback === "deps-failed" && says(inst, "srv.update.state.depsNotRestored", { has: ["npm-fail-call-1"], not: ["npm-fail-call-2"] }),
        show(inst),
      ),
    );
    const instOk = by("install-fails-restored");
    out.push(
      assert(
        "설치 실패 뒤 되돌리기 재설치가 성공하면 종전 정상 복원 안내 그대로 — restored · 재설치 2회 · 재시작 0 · 최초 원인",
        instOk.status === "failed" && instOk.rollback === "restored" && instOk.npm.length === 2 && instOk.restarted === 0 && instOk.head === h && says(instOk, "srv.update.state.rolledBack", { has: ["npm-fail-call-1"] }),
        show(instOk),
      ),
    );
    const ndf = by("native-fails-deps-restore-fails");
    out.push(
      assert(
        "★native 검사 실패 뒤 의존성 복원 실패 → deps-failed · 원인 문구가 «되돌렸다» 고 단정하지 않는다(상태 줄과 모순 0)",
        ndf.status === "failed" && ndf.npm.length === 3 && ndf.restarted === 0 && ndf.rollback === "deps-failed" &&
          says(ndf, "srv.update.state.depsNotRestored", { has: ["check-native.cjs"], not: ["npm-fail-call-3"] }) && !/되돌렸습니다|rolled back/.test(ndf.error),
        show(ndf),
      ),
    );
    const nsb = by("native-still-broken");
    out.push(
      assert(
        "★되돌리기 재설치는 성공했지만 네이티브 모듈이 여전히 안 열리면 복원이 아니다 → deps-failed(재설치 3회 · 재시작 0)",
        nsb.status === "failed" && nsb.npm.length === 3 && nsb.restarted === 0 && nsb.rollback === "deps-failed" && says(nsb, "srv.update.state.depsNotRestored", { has: ["check-native.cjs"] }),
        show(nsb),
      ),
    );
    const sfr = by("swap-fails-restored");
    out.push(
      assert(
        "dist 교체가 실패해도 이전 dist 를 되돌렸으면 restored · 이전 빌드 그대로 · 재시작 0 · 코드 시작점",
        sfr.status === "failed" && sfr.rollback === "restored" && sfr.oldKept && sfr.head === h && sfr.restarted === 0 && says(sfr, "srv.update.state.rolledBack", { has: ["simulated rename .dist-staging-"] }),
        show(sfr),
      ),
    );
    for (const [nm, why] of [["swap-fails-build-lost", "복원까지 실패"], ["swap-fails-dist-occupied", "자리에 다른 빌드가 생겨 복원을 건너뜀"]] as const) {
      const x = by(nm);
      out.push(
        assert(
          `★교체 중 이전 dist 가 돌아오지 않으면(${why}) build-failed · 원인이 «옛 빌드 유지» 라 하지 않음 · 재시작 0`,
          x.status === "failed" && x.rollback === "build-failed" && !x.oldKept && x.head === h && x.restarted === 0 &&
            (nm !== "swap-fails-dist-occupied" || x.otherBuild === "// 다른 빌드\n") &&
            says(x, "srv.update.state.buildNotRestored", { has: ["simulated rename .dist-staging-"] }) && !/옛 빌드를 유지|old build is kept/.test(x.slash),
          show(x),
        ),
      );
    }
    for (const [nm, mark] of [["pull-head-unreadable", "simulated rev-parse failure"], ["restart-schedule-fails", "simulated setTimeout failure"]] as const) {
      const x = by(nm);
      out.push(
        assert(
          `★바꾸기 시작한 뒤 되돌리기 없이 멈춘 실패(${nm}) → not-attempted · «그대로 정상» 도 «새 코드를 받았다» 도 아니다 · 재시작 0`,
          // 새 커밋 수신 단정(R2 에서 고친 문장)이 어느 언어로도 다시 들어오지 않는다 — 카탈로그와 독립인 글자로 잰다.
          x.status === "failed" && x.rollback === "not-attempted" && x.restarted === 0 &&
            says(x, "srv.update.state.notRolledBack", { has: [mark], not: ["새 코드를 받은 뒤", "after fetching the new code"] }),
          show(x),
        ),
      );
    }
    const pdf = by("pull-deps-restore-fails");
    out.push(
      assert(
        "★HEAD 가 움직인 업데이트: 코드는 시작점으로 되돌아왔지만 의존성 재설치 실패 → deps-failed · 재시작 0",
        pdf.status === "failed" && pdf.head === h && pdf.npm.length === 2 && pdf.restarted === 0 && pdf.rollback === "deps-failed" && says(pdf, "srv.update.state.depsNotRestored", { has: ["npm-fail-call-1"], not: ["npm-fail-call-2"] }),
        show(pdf),
      ),
    );
    const prf = by("pull-reset-fails");
    out.push(
      assert(
        "★코드 되돌리기(reset) 실패 → code-failed · HEAD 는 새 커밋에 남음 · «정상 동작» 이라 하지 않음 · 재시작 0",
        prf.status === "failed" && prf.head !== h && prf.restarted === 0 && prf.rollback === "code-failed" && says(prf, "srv.update.state.codeNotRestored", { has: ["--outDir"], not: ["simulated reset failure"] }),
        show(prf),
      ),
    );
    const prs = by("pull-rollback-skipped");
    out.push(
      assert(
        "★되돌리기 직전 추적 파일 미커밋 변경 → 지우지 않고 skipped · 그 변경 보존 · 재설치 0(설치 1회뿐) · 재시작 0",
        prs.status === "failed" && prs.head !== h && prs.userEdit.includes("dirty") && prs.npm.length === 1 && prs.restarted === 0 && prs.rollback === "skipped" &&
          says(prs, "srv.update.state.rollbackSkipped", { has: ["npm-fail-call-1"] }),
        show(prs),
      ),
    );
    out.push(
      assert(
        "의존성 설치 전에 멈춘 실패(미커밋 거절)는 되돌리기 없음 — 되돌리기 없는 상태 문장 · 슬래시 = 도구 · 최초 원인",
        dirty.rollback === undefined && dirty.slash === dirty.tool && dirty.slash.includes(tr("srv.update.state.running")) && dirty.causeKept === true,
        show(dirty),
      ),
    );
    const nat = by("native-fails");
    out.push(
      assert(
        "기록이 없는 실행 빌드도 «최신» 이 아니다 — native 검사·복구 실패면 롤백 재설치·재시작 0",
        nat.status === "failed" && nat.npm.length === 3 && nat.restarted === 0 && nat.diskStamp === h && nat.rollback === "restored",
        show(nat),
      ),
    );
    // 네이티브 원인 문구는 **실패한 새 버전의 과거 사실**만 말한다 — 지금 상태·재시작 위험은 상태 문장 몫(2026-12-13 후속).
    //  종전 «이 상태로 재시작하면 데몬이 시작할 때마다 죽습니다» 가 restored 의 «그대로 정상» 바로 뒤에 붙어 복원된 지금을 가리켰다.
    //  실행 언어 하나만 도는 자식 대신 두 카탈로그를 직접 읽어 한영 모두 본다(빌드 도구 안내·원 오류 자리는 남는다). 렌더에선 상태 줄만 본다 —
    //  원인 줄의 원 오류(경로 포함)는 보존 대상이라 금지어 검사에 섞지 않는다(원인 보존은 `says` 의 causeKept·표식).
    const restartWord = /재시작|다시 시작|restart/i;
    const nativeCause = (["ko", "en"] as const).map((l) => {
      const s = (JSON.parse(readFileSync(path.join(REPO, "locales", `${l}.json`), "utf8")) as Record<string, string>)["srv.update.err.nativeModule"] ?? "";
      return { l, s, ok: !restartWord.test(s) && s.includes("better-sqlite3") && s.includes("build-essential") && s.includes("{error}") };
    });
    out.push(
      assert(
        "★네이티브 실패 뒤 정상 복원(restored) — 원인 문구는 새 버전의 과거 실패·빌드 도구·원 오류만(한영 카탈로그) · 슬래시 = 도구",
        says(nat, "srv.update.state.rolledBack", { has: ["check-native.cjs"] }) && nativeCause.every((c) => c.ok),
        `${show(nat)} | ${nativeCause.map((c) => `${c.l}:${c.ok}`).join(" ")}`,
      ),
    );
    // ★최종 출력을 **한영 각각** 실제로 렌더해 본다(2026-12-13 후속) — 실행 환경 언어 하나로만 보던 종전 단언은 한국어 상태 문장 변이를 못 잡았다.
    //  restored 상태 줄은 확인한 복원 사실만 — «정상» 도, 재시작 이야기도 없다(살아 있는 프로세스·재시작 결과를 보증하지 않는다).
    //  deps-failed 는 재시작 위험 경고·`tiguclaw update` 가 남는다. 둘 다 최초 원인(새 버전 네이티브 실패 문구·빌드 도구·원 오류)이 남는다.
    //  금지어와 복원 사실(코드 = 업데이트 전 커밋 · 재설치·로드 확인은 의존성이 바뀐 경우만 — 안 바뀐 경로도 같은 문장)은
    //  카탈로그와 독립인 글자로 잰다(카탈로그 문구 자체가 바뀌어도 잡히게 — 기대 문장을 같은 카탈로그에서 읽으면 변이와 함께 바뀐다).
    const normalWord = /정상|normally/i;
    const restoredFacts = { ko: ["업데이트 전 커밋", "의존성이 바뀌었던 경우"], en: ["before the update", "if the dependencies had changed"] } as const;
    for (const l of ["ko", "en"] as const) {
      const cat = JSON.parse(readFileSync(path.join(REPO, "locales", `${l}.json`), "utf8")) as Record<string, string>;
      const causeHead = (cat["srv.update.err.nativeModule"] ?? "").split("{error}")[0] ?? "";
      const causeOk = (r: Row): boolean =>
        r.causeKept === true && causeHead !== "" && r.slash.includes(causeHead) && r.slash.includes("build-essential") && r.slash.includes("check-native.cjs");
      const ok = by(`native-fails-${l}`);
      const okState = ok.slash.split("\n")[0] ?? "";
      out.push(
        assert(
          `★[${l}] 네이티브 실패 뒤 정상 복원의 최종 출력 — 상태 줄은 확인한 복원 사실뿐(코드 시작점 · 재설치·로드 확인은 조건부 · «정상»·재시작 단어 없음) · 최초 원인 보존 · 슬래시 = 도구 · 재시작 0`,
          ok.status === "failed" && ok.rollback === "restored" && ok.restarted === 0 && ok.slash === ok.tool &&
            okState.includes(cat["srv.update.state.rolledBack"] ?? "\u0000") && restoredFacts[l].every((f) => okState.includes(f)) &&
            !normalWord.test(okState) && !restartWord.test(okState) && causeOk(ok),
          show(ok),
        ),
      );
      const bad = by(`native-fails-deps-restore-fails-${l}`);
      const badState = bad.slash.split("\n")[0] ?? "";
      out.push(
        assert(
          `★[${l}] 네이티브 실패 뒤 의존성 복원 실패의 최종 출력 — 재시작 위험 경고·\`tiguclaw update\` 유지 · «정상» 없음 · 최초 원인 보존 · 슬래시 = 도구`,
          bad.status === "failed" && bad.rollback === "deps-failed" && bad.restarted === 0 && bad.slash === bad.tool &&
            badState.includes(cat["srv.update.state.depsNotRestored"] ?? "\u0000") && restartWord.test(badState) && !normalWord.test(badState) &&
            bad.slash.includes("`tiguclaw update`") && causeOk(bad) && !bad.slash.includes("npm-fail-call-3"),
          show(bad),
        ),
      );
    }
    // ★되돌리기 없는 실패(의존성 설치·빌드·재시작 전에 멈춤)의 최종 출력 — 한영 각각, 갈래 다섯(2026-12-13 후속).
    //  종전 상태 줄 «데몬은 그대로 정상 동작합니다» 는 데몬 상태를 보지 않은 보증이었고, 감독자 미확인 갈래는 실행·디스크 빌드가 HEAD 와 다르다는 것까지 안 채였다.
    //  이 갈래들이 확인한 것은 «설치·빌드·재시작 전» 뿐이다 — 생성물 lock 되돌리기·pull 시도·ripgrep 확보는 이미 했을 수 있어 «아무것도 안 바꿨다» 도 아니다.
    //  복구 명령은 상태 줄에 없다(필요한 안내는 원인 줄 — 미커밋 파일·감독자 미확인 안내가 그대로). **최종 출력 전체**를 대조한다 — 상태 줄은 카탈로그와
    //  독립인 글자 그대로, 그 뒤는 원인 라벨 + 최초 원인 원문뿐(일부 단어·금지어나 줄 단위로만 보면 같은 줄·다음 줄에 덧붙인 «데몬이 재시작됐습니다» 가 지나간다 — R1·R2).
    //  미커밋 거절은 원인까지 글자 그대로 — 생성물 lock 되돌리기(스테이징 뒤 다시 고친 lock 은 목록에 남은 채 작업 파일이 인덱스로 돌아간다) 때문에
    //  파일 보존을 단정하지 않는다(목록·중단 사유는 남는다).
    const stoppedLine = {
      ko: "⚠️ 업데이트에 실패했습니다. 의존성 설치·빌드·재시작 전에 멈췄습니다.",
      en: "⚠️ The update failed. It stopped before installing dependencies, building, or restarting.",
    } as const;
    const causeLabel = { ko: "원인: ", en: "Cause: " } as const;
    const dirtyCause = {
      ko: "원인: 미커밋 변경이 있습니다(a.txt) — 업데이트를 중단했습니다.",
      en: "Cause: There are uncommitted changes (a.txt) — the update was stopped.",
    } as const;
    for (const l of ["ko", "en"] as const) {
      const stoppedMark: Record<string, (r: Row) => boolean> = {
        "head-unreadable": (r) => r.slash.includes("simulated rev-parse --short failure"),
        "dirty-check-fails": (r) => r.slash.includes("simulated status failure"),
        dirty: (r) => r.slash === `${stoppedLine[l]}\n${dirtyCause[l]}` && r.userEdit === "user edit\n",
        "pull-fails": (r) => r.slash.includes("simulated pull failure"),
        "full-head-unreadable": (r) => r.slash.includes("simulated rev-parse HEAD failure"),
        "stale-unsupervised": (r) => r.noSupervisor && r.ripgrep > 0,
      };
      for (const [nm, mark] of Object.entries(stoppedMark)) {
        const x = by(`${nm}-${l}`);
        const state = x.slash.split("\n")[0] ?? "";
        out.push(
          assert(
            `★[${l}] 되돌리기 없는 실패(${nm}) — 상태 줄은 «설치·빌드·재시작 전에 멈춤» 뿐(정상·계속 실행·무변경·복구 명령 없음) · 설치·빌드·재시작·마커 0 · HEAD·dist 그대로 · 최초 원인 · 슬래시 = 도구`,
            x !== undefined && x.status === "failed" && x.rollback === undefined && x.restarted === 0 && x.npm.length === 0 && x.tsc.length === 0 &&
              x.marker === null && x.head === h && x.oldKept && !x.newEntry && x.leftovers.length === 0 &&
              x.slash === x.tool && x.causeKept === true && mark(x) &&
              state === stoppedLine[l] && x.errorFull !== "" && x.slash === `${stoppedLine[l]}\n${causeLabel[l]}${x.errorFull}`,
            x === undefined ? `${nm}-${l} 없음` : show(x),
          ),
        );
      }
    }
    const disk = by("disk-stale-rebuild-fails");
    out.push(
      assert(
        "★디스크 dist 기록이 HEAD 와 다르면(없으면) 실행이 HEAD 여도 다시 빌드한다 — 빌드 실패면 활성 dist·기록 무손상·재시작 0·스테이징 정리",
        disk.status === "failed" && disk.tsc.some((a) => a.includes("--outDir")) && disk.restarted === 0 && disk.oldKept && !disk.newEntry && disk.diskStamp === null && disk.leftovers.length === 0,
        show(disk),
      ),
    );
    // ── (R2) 감독자 측정 실패 — 새 갈래는 손대지 않는다 ──
    const untouched = (r: Row, stamp: string | null): boolean =>
      r.status === "failed" && r.noSupervisor && r.restarted === 0 && r.npm.length === 0 && r.tsc.length === 0 &&
      r.head === h && r.diskStamp === stamp && r.oldKept && !r.newEntry && r.leftovers.length === 0 && r.marker === null && r.ripgrep > 0;
    const unRun = by("running-stale-unsupervised");
    out.push(
      assert(
        "★감독자가 측정되지 않으면 실행 빌드가 뒤처져도 설치·재빌드·재시작 0 — 종전처럼 살아 있고 이유·할 일을 알린다(ripgrep 확보는 돈다)",
        untouched(unRun, c0) && unRun.from === c0.slice(0, (unRun.to ?? "").length),
        show(unRun),
      ),
    );
    const unDisk = by("disk-stale-unsupervised");
    out.push(assert("★디스크만 뒤처진 경우도 같다 — 감독자 없이는 손대지 않는다", untouched(unDisk, null), show(unDisk)));
    const unLatest = by("latest-unsupervised");
    out.push(
      assert(
        "진짜 최신은 감독자 측정과 무관하게 종전 no-op(안내 아님)",
        unLatest.status === "up-to-date" && !unLatest.noSupervisor && unLatest.restarted === 0 && unLatest.npm.length === 0 && unLatest.ripgrep > 0,
        show(unLatest),
      ),
    );
    const unPull = by("pull-unsupervised");
    out.push(
      assert(
        "범위: HEAD 가 움직이는 정상 업데이트는 측정으로 막지 않는다(종전 계약 — 재빌드로 간다, 여기선 빌드 실패로 롤백)",
        unPull.status === "failed" && !unPull.noSupervisor && unPull.tsc.some((a) => a.includes("--outDir")) && unPull.rollback === "restored" && unPull.head === h && unPull.restarted === 0,
        show(unPull),
      ),
    );

    const ok = by("running-stale-success");
    out.push(
      assert(
        "★성공: 설치 → 재빌드 → dist 기록 = HEAD → 재시작 1회 · «무엇에서» 는 돌고 있던 빌드 · 롤백 앵커(HEAD)는 그대로",
        ok.status === "updating" && ok.restarted === 1 && ok.npm.length === 1 && ok.diskStamp === h && ok.newEntry && !ok.oldKept &&
          ok.from === c0.slice(0, (ok.to ?? "").length) && ok.to !== undefined && h.startsWith(ok.to) && ok.changedFiles === 1 && ok.head === h &&
          ok.leftovers.length === 0 && ok.marker !== null && ok.marker.from === ok.from,
        show(ok),
      ),
    );

    // 주입 없이 — 빌드 산출물 배치로 실린 모듈이 **부팅 때** 읽은 기록.
    const { b0, bh, bootStale, bootFresh, bootBlank } = parsed;
    out.push(
      assert(
        "★실제 built 배치(주입 없음): 부팅 때 읽은 실행 빌드(옛 커밋)를 부팅 뒤 디스크가 새것이 돼도 유지 — «최신» 이 아니라 설치로 간다",
        bootStale.status === "failed" && bootStale.npm.length === 2 && bootStale.restarted === 0 &&
          bootStale.from === b0.slice(0, (bootStale.to ?? "").length) && bootStale.head === bh,
        JSON.stringify(bootStale),
      ),
    );
    const { bootUnmeasured } = parsed;
    out.push(
      assert(
        "★실제 built 배치·감독자도 측정(주입 0): 이 자식은 KeepAlive 작업이 아니다 → 뒤처져도 설치·재시작 0 · 안내",
        bootUnmeasured.status === "failed" && bootUnmeasured.noSupervisor && bootUnmeasured.npm.length === 0 && bootUnmeasured.restarted === 0 && bootUnmeasured.head === bh,
        JSON.stringify(bootUnmeasured),
      ),
    );
    out.push(
      assert(
        "실제 built 배치(주입 없음): 새 부팅에서 실행 = 디스크 = HEAD 면 no-op",
        bootFresh.status === "up-to-date" && bootFresh.npm.length === 0 && bootFresh.restarted === 0,
        JSON.stringify(bootFresh),
      ),
    );
    out.push(
      assert(
        "★실제 built 배치(주입 없음): 부팅 때 기록이 없으면(모름) «최신» 이 아니다 — 설치로 간다",
        bootBlank.status === "failed" && bootBlank.npm.length === 2 && bootBlank.restarted === 0 && bootBlank.head === bh,
        JSON.stringify(bootBlank),
      ),
    );
    return out;
  },
};
