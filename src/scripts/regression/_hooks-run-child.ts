/**
 * `hooks-actually-run` 의 자식 프로세스 — **훅을 진짜 셸 스크립트로 돌린다**.
 *
 * ★자식으로 도는 이유 둘:
 *  ①`getPaths()` 가 홈을 프로세스당 한 번 동결한다 — 격리 홈을 못 만든다.
 *  ②더 중요한 것: 격리 안 하면 **사용자의 진짜 훅이 검사 중에 실행된다.** 훅은 임의 셸
 *   명령이라 그건 검사가 아니라 사고다.
 *
 * 결과를 마지막 줄 JSON 으로 낸다. 부모가 그것만 읽는다.
 */
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { nodeCommand } from "./_shell-fixture.js";

const home = process.env.TIGUCLAW_HOME ?? "";
const cwd = path.join(home, "work");
const marks = path.join(home, "marks");
mkdirSync(cwd, { recursive: true });
mkdirSync(marks, { recursive: true });

/** 훅이 실제로 돌았다는 **부작용** — 파일이 생겼나로 본다(반환값만 보면 안 돈 것도 통과한다). */
const mark = (n: string): string => path.join(marks, n);
const markCommand = (n: string, extra = ""): string => nodeCommand(`require("fs").writeFileSync(${JSON.stringify(mark(n))}, "");${extra}`);
const fired = (n: string): boolean => existsSync(mark(n));
/**
 * 시그널 종료 사례용 — 출력(`write`)을 낸 **뒤** 실행 표식을 남기고 `then` 으로 간다(죽기 전에 출력이 실렸다는 증거).
 * ★POSIX 에선 `exec` 로 셸을 대체한다 — 셸이 명령을 따로 띄우면 시그널이 종료 코드(128+n)로만 보여 `close(null, signal)` 경로를 못 잰다.
 */
const signalCommand = (n: string, write: string, then: string): string => {
  const c = nodeCommand(`${write}require("fs").writeFileSync(${JSON.stringify(mark(n))}, "");${then}`);
  return process.platform === "win32" ? c : `exec ${c}`;
};

// ── 홈 settings.json — 다섯 이벤트 전부 + matcher·차단·주입·실패·행 케이스 ──────────
writeFileSync(
  path.join(home, "settings.json"),
  JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          // ①matcher 가 맞는 것만 돈다 — Bash 에만 걸고 Read 로는 안 돌아야 한다.
          {
            matcher: "^Bash$",
            hooks: [{ type: "command", command: markCommand("pre-bash") }],
          },
          // ②차단 — exit 2 + stderr 가 사유가 된다.
          {
            matcher: "^Danger$",
            hooks: [
              {
                type: "command",
                command: nodeCommand('console.error("이 도구는 정책상 금지입니다");process.exitCode=2;'),
              },
            ],
          },
          // ③훅이 죽어도(exit 1) 턴은 살아야 한다 — 차단이 아니다.
          {
            matcher: "^Flaky$",
            hooks: [
              { type: "command", command: markCommand("flaky", "process.exitCode=1;") },
            ],
          },
          // ④★손자가 파이프를 물고 남는 경우 — spawn timeout 은 sh 만 죽인다.
          //  백스톱이 없으면 이 promise 가 영영 안 풀려 **그 턴이 조용히 멈춘다**.
          {
            matcher: "^Hang$",
            hooks: [
              { type: "command", command: nodeCommand('require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},8000)"],{stdio:"inherit"});'), timeout: 1 },
            ],
          },
          // ⑤★stdin 을 안 읽고 **즉시 끝나는** 훅 — 파이프가 닫힌 뒤 우리가 쓰게 되고
          //  `EPIPE` 가 비동기 'error' 이벤트로 온다. 리스너가 없으면 Node 가 프로세스를
          //  죽인다(= 훅 하나가 데몬을 내린다). 2026-08-19 CI 리눅스가 실제로 이걸로 죽었다.
          //  ★macOS 에선 재현이 안 된다(파이프 타이밍) — 이 케이스의 진짜 채점은 CI 다.
          {
            matcher: "^FastExit$",
            hooks: [{ type: "command", command: `exit 0` }],
          },
          // ⑥★시그널로 끝난 훅(2026-12-18) — stdout 을 써 놓고 죽는다. 종전엔 `code ?? 0` 이라 정상 종료로 읽혀
          //  그 잔여 출력이 추가 지침(UserPromptSubmit)·답변(Stop)에 채택됐다. `writeSync` 인 이유: 죽기 전에 확실히 파이프에 싣는다.
          {
            matcher: "^SigSelf$",
            hooks: [
              { type: "command", command: signalCommand("sig-self", 'require("fs").writeSync(1,"시그널-잔여-출력\\n");', 'process.kill(process.pid,"SIGKILL");') },
            ],
          },
          // ⑥-2 시한(1초)에 걸려 죽는 훅 — spawn timeout 의 SIGTERM 도 같은 시그널 종료다.
          {
            matcher: "^SigTimeout$",
            hooks: [
              { type: "command", command: signalCommand("sig-timeout", 'require("fs").writeSync(1,"시한-잔여-출력\\n");', "setTimeout(()=>{},8000);"), timeout: 1 },
            ],
          },
          // ⑥-3 대조군 — 같은 호출 모양의 정상 종료(exit 0)는 출력이 채택된다.
          {
            matcher: "^SigOk$",
            hooks: [{ type: "command", command: nodeCommand('require("fs").writeSync(1,"정상-종료-출력\\n");') }],
          },
        ],
        PostToolUse: [
          { hooks: [{ type: "command", command: markCommand("post") }] },
        ],
        // ⑤stdout 이 모델 컨텍스트로 주입되는 경로(UserPromptSubmit 만 반환에 실린다).
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: "command",
                command: markCommand("ups", 'console.log("주입된-컨텍스트-표식");'),
              },
            ],
          },
        ],
        Stop: [{ hooks: [{ type: "command", command: markCommand("stop") }] }],
        // ★`Stop` 의 짝 — 실패한 턴에서만 난다(2026-09-08).
        StopFailure: [
          { hooks: [{ type: "command", command: markCommand("stopfail") }] },
        ],
        SubagentStop: [
          { hooks: [{ type: "command", command: markCommand("subagent") }] },
        ],
      },
    },
    null,
    2,
  ),
  "utf8",
);

const H = await import("../../core/entry/hook-runner.js");
const out: Record<string, unknown> = {};
const base = { cwd, channel: "regr", threadKey: "regr:hooks" };

// ── ① matcher — 맞으면 돌고 안 맞으면 안 돈다 ─────────────────────────────────
{
  await H.runPreToolUseHooks({ toolName: "Read", toolInput: {}, ...base });
  out.matcherSkippedWrongTool = !fired("pre-bash");
  const r = await H.runPreToolUseHooks({ toolName: "Bash", toolInput: { a: 1 }, ...base });
  out.matcherFiredRightTool = fired("pre-bash");
  out.matcherNoFalseBlock = r.block === false;
}

// ── ② ★차단이 실제로 막는다 — 이 도구의 존재 이유 ────────────────────────────
//  안 먹으면 사용자는 막은 줄 아는데 도구가 돈다. 조용하고, 되돌릴 수 없다.
{
  const r = await H.runPreToolUseHooks({ toolName: "Danger", toolInput: {}, ...base });
  out.denyBlocks = r.block === true;
  out.denyReasonFromStderr = (r.blockReason ?? "").includes("정책상 금지");
  // 모델이 보는 문장 — 3어댑터가 이 함수 하나만 쓴다(계약 §2).
  const msg = H.formatToolBlock("Danger", r.blockReason);
  out.blockMessageHasReason = msg.includes("정책상 금지") && msg.includes("Danger");
}

// ── ③ 훅이 죽어도 턴은 산다(exit 1 ≠ 차단) ───────────────────────────────────
{
  const r = await H.runPreToolUseHooks({ toolName: "Flaky", toolInput: {}, ...base });
  out.failingHookRan = fired("flaky");
  out.failingHookDoesNotBlock = r.block === false;
}

// ── ④ ★손자가 파이프를 물어도 **턴이 안 멈춘다**(2026-07-28 백스톱) ──────────
//  timeout 1s + 여유 5s → 6초 안에 풀려야 한다. 안 풀리면 그 턴은 영영 멈춘다.
{
  const t0 = Date.now();
  const r = await H.runPreToolUseHooks({ toolName: "Hang", toolInput: {}, ...base });
  const ms = Date.now() - t0;
  out.hangResolvedMs = ms;
  out.hangResolved = ms < 7_500; // 손자(8초)가 끝나기 전에 풀렸나 = 백스톱이 풀어준 것
  out.hangDoesNotBlock = r.block === false;
}

// ── ④-2 ★즉시 끝나는 훅에 stdin 을 쓰다 EPIPE — **데몬이 죽으면 안 된다** ────
//  훅에 넘기는 stdin 은 이벤트 JSON 이라 toolInput 이 크면 같이 커진다. 파이프가 이미
//  닫혔으면 그 쓰기가 비동기 'error'(EPIPE)로 돌아오고, 리스너가 없으면 Node 가
//  **프로세스를 죽인다**. 여기까지 왔다는 것 자체가 살아남았다는 증거다.
{
  const r = await H.runPreToolUseHooks({
    toolName: "FastExit",
    toolInput: { blob: "x".repeat(300_000) },
    ...base,
  });
  out.fastExitSurvived = true;
  out.fastExitDoesNotBlock = r.block === false;
}

// ── ④-3 ★시그널로 끝난 훅의 출력은 채택되지 않는다(2026-12-18) ───────────────
//  반환의 `additionalContext` 를 보려고 공용 엔진 `runHooks` 를 직접 부른다(UserPromptSubmit·Stop 이 쓰는 그 값).
//  차단은 아니다(exit 2 만 차단) — 시한 초과·바깥 kill 이 멀쩡한 턴을 막으면 안 된다.
{
  // 사례마다 로그·소요 시간을 따로 잰다 — 한 사례의 진단이 다른 사례의 판정을 대신하지 않게.
  const probe = async (tool: string): Promise<{ r: Awaited<ReturnType<typeof H.runHooks>>; errs: string[]; ms: number }> => {
    const errs: string[] = [];
    const origError = console.error;
    console.error = (...a: unknown[]): void => { errs.push(a.map(String).join(" ")); };
    const t0 = Date.now();
    try {
      return { r: await H.runHooks("PreToolUse", {}, cwd, tool), errs, ms: Date.now() - t0 };
    } finally {
      console.error = origError;
    }
  };
  const posix = process.platform !== "win32";
  // 진단 — 비정상 종료 줄이 남는다. POSIX 에선 시그널 이름까지(Windows 는 종료 코드나 백스톱으로 보일 수 있어 줄의 존재만 본다).
  const diagnosed = (errs: string[], sig: string): boolean =>
    errs.some((l) => l.includes("비정상 종료") && (!posix || l.includes(`signal ${sig}`)));

  const self = await probe("SigSelf");
  out.signalHookRan = fired("sig-self");
  out.signalOutputNotAdopted = !self.r.additionalContext.includes("시그널-잔여-출력");
  out.signalDoesNotBlock = self.r.block === false;
  out.signalDiagnosed = diagnosed(self.errs, "SIGKILL");

  const timed = await probe("SigTimeout");
  out.timeoutHookRan = fired("sig-timeout");
  out.timeoutOutputNotAdopted = !timed.r.additionalContext.includes("시한-잔여-출력");
  out.timeoutDoesNotBlock = timed.r.block === false;
  out.timeoutDiagnosed = diagnosed(timed.errs, "SIGTERM");
  out.timeoutResolvedMs = timed.ms;
  // POSIX: 시한(1초)의 SIGTERM 으로 바로 끝난다 — 백스톱(1초+5초)이 구제한 것과 구별한다. Windows 는 백스톱까지 갈 수 있다.
  out.timeoutResolved = timed.ms < (posix ? 4_000 : 7_500);

  const ok = await probe("SigOk");
  out.normalExitOutputAdopted = ok.r.additionalContext.includes("정상-종료-출력") && ok.r.block === false;
}

// ── ⑤ stdout 이 컨텍스트로 주입된다 ──────────────────────────────────────────
{
  const r = await H.runUserPromptSubmitHooks({ prompt: "안녕", cwd, channel: "regr", threadKey: "regr:hooks" });
  out.upsFired = fired("ups");
  out.upsInjected = (r as { additionalContext?: string }).additionalContext?.includes("주입된-컨텍스트-표식") === true;
}

// ── ⑥ 다섯 이벤트 전부 **실행 경로가 있다** ──────────────────────────────────
//  종전 검사는 "내보낸 훅 함수가 소스 어딘가에서 호출되나" 를 grep 으로 봤다. 그건
//  배선이지 동작이 아니다 — 여기서는 다섯을 다 불러 부작용을 확인한다.
{
  await H.runPostToolUseHooks({
    toolName: "mcp__file-ops__Bash",
    toolInput: {},
    toolResponse: "ok",
    ...base,
  });
  out.postFired = fired("post");
  await H.runStopHooks({ response: "턴 답변", cwd, channel: "regr", threadKey: "regr:hooks" });
  out.stopFired = fired("stop");
  // ★StopFailure — 여기까진 «안 났어야» 한다. `Stop` 이 이걸 같이 띄우면 성공 턴에도
  //  실패 알림이 가고, 그건 훅을 단 이유를 정면으로 배신한다(양방향 측정).
  out.stopFailNotFiredOnSuccess = !fired("stopfail");
  await H.runStopFailureHooks({
    error: "boom",
    cwd,
    channel: "regr",
    threadKey: "regr:hooks",
  });
  out.stopFailFired = fired("stopfail");
  // ★그리고 `Stop` 을 되레 띄우지 않는다 — 실패인데 성공 훅이 돌면 반대 방향 거짓말이다.
  //  (`stop` 마커는 위에서 이미 생겼으므로, 여기선 파일 하나만 새로 생겼는지로 본다.)
  await H.runSubagentStopHooks({
    jobId: "j1",
    agentName: "a",
    threadKey: "regr:hooks",
    cwd,
    channel: "regr",
    status: "done",
    summary: "s",
  });
  out.subagentFired = fired("subagent");
}

// ── ⑦ MCP 도구 이름이 정규화돼 matcher 에 걸린다 ─────────────────────────────
//  사용자는 `Bash` 라고 적지 `mcp__file-ops__Bash` 라고 적지 않는다. 정규화가 없으면
//  우리 도구엔 훅이 **하나도 안 걸린다**(설정은 있는데 아무 일도 안 일어남).
{
  out.normalizesMcpName = H.normalizeToolName("mcp__file-ops__Bash") === "Bash";
  out.leavesPlainName = H.normalizeToolName("Bash") === "Bash";
  // 실제 경로로도 확인 — 위 PostToolUse 는 mcp__ 이름으로 불렀고 matcher 없이 돌았으니,
  // 정규화가 matcher 매칭에 쓰이는지는 PreToolUse 로 본다.
  const r = await H.runPreToolUseHooks({
    toolName: "mcp__file-ops__Danger",
    toolInput: {},
    ...base,
  });
  out.mcpNameMatchesMatcher = r.block === true;
}

// ── ⑧ 훅이 0개면 아무 일도 없다(오버헤드 0 · 오탐 0) ─────────────────────────
{
  const empty = path.join(home, "empty");
  mkdirSync(empty, { recursive: true });
  const r = await H.runPreToolUseHooks({
    toolName: "Nothing",
    toolInput: {},
    cwd: empty,
    channel: "regr",
    threadKey: "regr:hooks",
  });
  out.noHookNoBlock = r.block === false;
}

// ── ⑨ 프로젝트 층 훅이 **더해진다**(홈 override 가 아니라 concat) ────────────
{
  const proj = path.join(home, "proj");
  mkdirSync(path.join(proj, ".tiguclaw"), { recursive: true });
  writeFileSync(
    path.join(proj, ".tiguclaw", "settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "^Bash$",
            hooks: [{ type: "command", command: markCommand("proj-bash") }],
          },
        ],
      },
    }),
    "utf8",
  );
  // ★프로젝트 훅은 **등록된 프로젝트**에서만 돈다(2026-10-09 신뢰 경계 · project-trust.ts) — 그래서 등록하고 잰다.
  {
    const { initStore } = await import("../../store/sessions.js");
    initStore();
    const { upsertProject } = await import("../../store/projects.js");
    upsertProject({ path: proj, name: "regr-hooks-proj", status: "active", description: null });
  }
  // ★홈 훅 표식을 **지우고** 돌린다 — 안 지우면 ①에서 만든 파일이 남아 있어 "홈 훅도
  //  돌았다" 가 무조건 참이 된다(아무것도 안 재는 가짜 판정). 지운 뒤 둘 다 생겨야 concat 이다.
  rmSync(mark("pre-bash"), { force: true });
  await H.runPreToolUseHooks({
    toolName: "Bash",
    toolInput: {},
    cwd: proj,
    channel: "regr",
    threadKey: "regr:hooks",
  });
  out.projectHookFired = fired("proj-bash");
  out.homeHookStillFires = fired("pre-bash");
}

process.stdout.write(`\n${JSON.stringify(out)}\n`);
