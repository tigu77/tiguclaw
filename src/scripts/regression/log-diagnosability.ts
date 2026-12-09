/**
 * 회귀: **로그만으로 진단이 서야 한다** (2026-08-01, A4b·A4c).
 *
 * 이 프로젝트의 1차 진단면은 로그다 — 회사 PC·윈도우는 원격 접속이 안 되고, 결국 로그다.
 * 그런데 두 방향으로 무너져 있었다.
 *
 *  ①**있어야 할 줄이 없다.** `[env] loaded …` 는 `load-env.ts` 의 **import 부작용**이라
 *   진입점의 `initFileLogging()` 보다 먼저 돌았다 → 데몬 로그 파일에 **부팅 206회 중 0건**
 *   (launchd.out 에만 373건). 하필 "어느 `.env` 를 쓰는가" 는 봇 토큰 409 충돌 사고의
 *   전제였고, 윈도우엔 launchd.out 자체가 없어 **어디에도 안 남았다**.
 *
 *  ②**없어야 할 줄이 에러를 채운다.** `migrateLegacyAgent skip` 은 **정상 상태**인데
 *   `error` 였다 — 12일치 실측 546줄. node 의 `punycode` DeprecationWarning 도 stderr
 *   직행이라 `[error]` 로 527줄. 둘이 에러 로그의 큰 덩어리를 차지하면 진짜 사고가
 *   배경 소음에 묻힌다.
 *
 * ★소스 정규식으로는 이걸 못 본다 — 종전에도 `console.log` 호출은 멀쩡히 **있었다**.
 *  문제는 그게 **언제** 불리느냐였다. 그래서 자식 프로세스를 띄워 **실제로 찍힌 것**을 본다.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assert, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";
import { readSource, sourceOrder } from "./_wiring.js";

export const check: RegressionCheck = {
  name: "log-diagnosability",
  guards:
    "어느 .env 를 썼는지가 데몬 로그에 영원히 안 남고, 정상 상태·node 경고가 [error] 를 채워 진짜 사고를 덮던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const child = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "_log-diag-child.ts",
    );
    // 자식 env 는 LOCALAPPDATA 를 뺀다 — 실제 Windows 에서 load-env 가 사용자 PortableGit 을 찾지 않게(합성 환경만).
    //  세 자식의 env 는 이 한 곳에서 만든다. 부모에 키가 없어도 거르기가 보이게 입력에 대소문자 섞인 합성 키를 더하고,
    //  여기서 만든 env 라는 표식을 싣는다(부모 env 는 바꾸지 않는다). 자식마다 «키 0 · 표식 있음» 을 확인한다.
    const isLocalAppData = (k: string): boolean => k.toUpperCase() === "LOCALAPPDATA";
    const spawnChild = (what: string, argv: string[], extra: Record<string, string>): ReturnType<typeof spawnWithin> =>
      spawnWithin(60_000, what, argv, {
        env: {
          ...Object.fromEntries(
            Object.entries({ ...process.env, LocalAppData: path.join(tmpdir(), "log-diag-no-such-localappdata") })
              .filter(([k]) => !isLocalAppData(k)),
          ),
          ...extra,
          LOG_DIAG_CHILD_ENV: "filtered",
        },
      });
    // 파일 전용 쓰기 소독을 볼 토큰 모양 합성 값(실제 자격 아님) — 자식에 인자로 넘겨 같은 값을 찾는다.
    const shaped = `${"1234567890"}:${"AA"}${"z".repeat(33)}`;
    const childEnvReport = (stdout: string): string => (stdout.match(/LOCALAPPDATA_KEYS=(\S+)/) ?? [])[1] ?? "미출력";
    // ★시한을 넘기면 **자식을 죽인다** — `spawnWithin` 이 그걸 맡는다(2026-09-20).
    // 명시 flush 모드 고정(부모 env 가 바꾸지 못하게).
    const r = await spawnChild("로거 자식 실행", ["--import", "tsx", child, shaped], { LOG_DIAG_SKIP_FLUSH: "0" });
    const cap = { out: r.out, err: r.err, logPath: (r.out.match(/LOGFILE=(.+)/) ?? [])[1] ?? "" };
    const fileText =
      cap.logPath === "" ? "" : await readFile(cap.logPath.trim(), "utf8").catch(() => "");

    out.push(
      assert(
        "자식이 로그 파일을 만들었다(검사 전제)",
        fileText !== "",
        cap.logPath === "" ? "LOGFILE 미출력 — 하네스 고장" : `${fileText.length}자`,
      ),
    );

    // ★① env 요약이 **로그 파일에** 남는다. 표준출력에만 있으면 윈도우에선 사라진다.
    const envLine = fileText.split("\n").find((l) => l.includes("[env] "));
    out.push(
      assert(
        "★`[env] …` 가 데몬 로그 **파일**에 남는다(부팅 206회 중 0건이던 것)",
        envLine !== undefined,
        envLine?.slice(0, 100) ?? "파일에 [env] 줄 없음",
      ),
    );
    out.push(
      assert(
        "env 줄이 한 번만 남는다(명시 flush + microtask 폴백 중복 0)",
        fileText.split("\n").filter((l) => l.includes("[env] ")).length === 1,
        `${fileText.split("\n").filter((l) => l.includes("[env] ")).length}건`,
      ),
    );
    // 파일 전용 쓰기(`logToFileOnly`)도 소독된 한 줄로 파일에만 간다 — 콘솔엔 안 나오고, 원문은 어디에도 없다.
    const fileOnly = fileText.split("\n").filter((l) => l.includes("LOG_DIAG_FILE_ONLY")).length;
    const fileOnlyOut = r.out.split("\n").filter((l) => l.includes("LOG_DIAG_FILE_ONLY")).length;
    const rawSeen = [fileText.includes(shaped) && "파일", r.out.includes(shaped) && "stdout", r.err.includes(shaped) && "stderr"].filter(Boolean);
    out.push(
      assert(
        "파일 전용 쓰기는 소독된 한 줄로 로그 파일에만 남는다(콘솔 0·토큰 원문 0)",
        fileOnly === 1 && fileOnlyOut === 0 && rawSeen.length === 0,
        `파일 ${fileOnly}줄 · 콘솔 ${fileOnlyOut}줄 · 원문 ${rawSeen.length === 0 ? "없음" : rawSeen.join("·")}`,
      ),
    );
    // 실제 진입점의 배선 — 로깅을 켠 **직후**(사이 await 없이) 파일 전용 쓰기를 넘겨 flush 한다. 자식은 이 순서를 흉내 낼 뿐이라
    //  진입점이 인자를 빠뜨리면 자식 검사로는 안 보인다.
    const flushAt = /^flushEnvLoadLog\(logToFileOnly\);/m;
    const wiring = await sourceOrder("../../index.ts", [/initFileLogging\(\)/, flushAt]);
    const entry = await readSource("../../index.ts");
    const between = entry.slice(entry.search(/initFileLogging\(\)/), Math.max(0, entry.search(flushAt)));
    out.push(
      assert(
        "진입점이 로깅을 켠 직후(사이 await 없이) 파일 전용 쓰기를 넘겨 env 요약을 flush 한다",
        wiring.ok && !/\bawait\b/.test(between),
        wiring.ok ? (/\bawait\b/.test(between) ? "사이에 await 있음" : "확인") : wiring.detail,
      ),
    );
    // ★폴백이 로거 설치 **전에** 먼저 도는 경우도 잰다 (2026-12-09 집 Windows 실측: 데몬 stdout 1줄·로그 파일 0줄).
    //  진입점의 모듈 그래프가 비동기 import 를 기다리는 동안 이벤트 루프가 돌면 폴백이 먼저 콘솔로 낸다. 맥 자식은
    //  그 대기가 없어 위 단언이 못 본다 — 플랫폼만 win32 로 보이게 하면 load-env 가 `windows-tools.mjs` 를 기다려
    //  같은 순서가 된다. 홈을 따로 줘 위 자식의 로그 파일과 섞지 않는다(env 는 위와 같은 `spawnChild`).
    const winRoot = mkdtempSync(path.join(tmpdir(), "log-diag-win32-"));
    try {
      const preload = path.join(winRoot, "as-win32.mjs");
      writeFileSync(preload, `Object.defineProperty(process, "platform", { value: "win32" });\n`);
      const runWin32 = async (home: string, skipFlush: "0" | "1") => {
        const w = await spawnChild(`로거 자식 실행(win32 분기·${home})`, ["--import", pathToFileURL(preload).href, "--import", "tsx", child], {
          TIGUCLAW_HOME: path.join(winRoot, home), LOG_DIAG_SKIP_FLUSH: skipFlush,
        });
        const log = (w.out.match(/LOGFILE=(.+)/) ?? [])[1]?.trim() ?? "";
        const lines = (log === "" ? "" : await readFile(log, "utf8").catch(() => "")).split("\n");
        return { w, log, lines, env: lines.filter((l) => l.includes("[env] ")).length };
      };
      const explicit = await runWin32("home", "0");
      const envAt = explicit.lines.findIndex((l) => l.includes("[env] "));
      const markAt = explicit.lines.findIndex((l) => l.includes("LOG_DIAG_AFTER_EXPLICIT_FLUSH"));
      const outLines = explicit.w.out.split("\n");
      const explicitOut = outLines.filter((l) => l.includes("[env] ")).length;
      // 검사 전제 — 이 자식에서 폴백이 정말 로거 설치 전에 돌았다(콘솔에서 `[env]` 가 설치 직전 표식보다 앞).
      const outEnvAt = outLines.findIndex((l) => l.includes("[env] "));
      const beforeLoggingAt = outLines.findIndex((l) => l.includes("LOG_DIAG_BEFORE_LOGGING"));
      out.push(
        assert(
          "검사 전제: win32 흉내 자식에서 폴백이 로거 설치 전에 먼저 돈다",
          outEnvAt !== -1 && beforeLoggingAt !== -1 && outEnvAt < beforeLoggingAt,
          `콘솔 [env] 줄 ${outEnvAt} / 설치 직전 표식 ${beforeLoggingAt}`,
        ),
      );
      out.push(
        assert(
          "★폴백이 먼저 돌아도 명시 flush 가 `[env]` 줄을 로그 **파일**에 바로 1번 남기고, 콘솔에도 1번뿐이다",
          explicit.env === 1 && envAt !== -1 && markAt !== -1 && envAt < markAt && explicitOut === 1,
          explicit.log === ""
            ? `LOGFILE 미출력 — rc=${explicit.w.code} ${explicit.w.err.slice(-200)}`
            : `파일 ${explicit.env}건 · [env] 줄 ${envAt} / 표식 ${markAt} · 콘솔 ${explicitOut}건`,
        ),
      );
      // 명시 flush 가 없는 진입점은 폴백 하나로 찍힌다 — 사라지거나 겹치면 안 된다.
      const fallback = await runWin32("home-fallback", "1");
      const fbOut = fallback.w.out.split("\n").filter((l) => l.includes("[env] ")).length;
      out.push(
        assert(
          "명시 flush 없는 진입점도 폴백으로 `[env]` 줄을 정확히 1번 낸다",
          fallback.w.code === 0 && fbOut === 1,
          `rc=${fallback.w.code} · stdout ${fbOut}건`,
        ),
      );
      const leaked = [["기본", r.out], ["win32 명시", explicit.w.out], ["win32 폴백", fallback.w.out]]
        .map(([name, o]) => `${name}=${childEnvReport(o)}`);
      out.push(
        assert(
          "자식 셋 모두 걸러진 env 로 떠 LOCALAPPDATA 를 받지 않는다(사용자 PortableGit 탐색 0 — 합성 환경만)",
          leaked.every((x) => x.endsWith("=0,filtered")),
          leaked.join(" · "),
        ),
      );
    } finally {
      rmSync(winRoot, { recursive: true, force: true });
    }

    // ★② 정상 상태는 error 가 아니다.
    const errLines = fileText.split("\n").filter((l) => l.includes("] [error]"));
    const normalAsError = errLines.filter(
      (l) => l.includes("migrateLegacyAgent skip") || l.includes("DeprecationWarning"),
    );
    out.push(
      assert(
        "★정상 상태·node 경고가 [error] 로 안 찍힌다(에러 로그의 73%를 차지하던 것)",
        normalAsError.length === 0,
        normalAsError.length === 0
          ? `[error] ${errLines.length}줄 — 정상상태 0`
          : `★여전히 error: ${normalAsError[0].slice(0, 90)}`,
      ),
    );
    // 버리지는 않는다 — 레벨만 내린다. 신호 자체가 사라지면 그건 다른 종류의 실명이다.
    out.push(
      assert(
        "★그래도 경고는 남는다(레벨만 내렸지 버리지 않았다)",
        fileText.includes("[node-warning]") && fileText.includes("[warn]"),
        (fileText.split("\n").find((l) => l.includes("[node-warning]")) ?? "없음").slice(0, 90),
      ),
    );
    // 반복은 센다 — 같은 경고가 매번 찍히면 그게 배경 소음이 된다.
    out.push(
      assert(
        "★같은 경고 반복은 부팅당 1줄로 접힌다(배경 소음 0)",
        fileText.split("\n").filter((l) => l.includes("[node-warning]")).length === 1,
        `${fileText.split("\n").filter((l) => l.includes("[node-warning]")).length}줄`,
      ),
    );
    return out;
  },
};
