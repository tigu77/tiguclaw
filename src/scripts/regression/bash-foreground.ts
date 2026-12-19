/**
 * 회귀: 포그라운드 Bash 의 타임아웃·중단이 **프로세스 그룹 전체**를 정리한다 (2026-07-28).
 *
 * 사고: execFile 내장 timeout 은 직계 자식(sh)만 죽여 `sh -c "node srv.js"` 의 손자가
 * 살아남았다 — 라이브 고아 1건 실측(10일 생존, 포트 3911 점유). 게다가 execFile 은
 * detached 옵션을 **전달하지 않아**(pgid 가 부모 그룹) 그룹 kill 이 ESRCH 로 실패했다.
 * 그래서 spawn 기반으로 바꿨고, 이 검사가 그 계약을 지킨다.
 *
 * 실제 어댑터가 쓰는 브리지 경로로 호출한다(내부 shape 흉내 금지).
 */
import { createFileOpsMcpServer } from "../../core/llm-runtime/capabilities/file-ops-mcp.js";
import { adaptClaudeMcpServer } from "../../core/llm-runtime/adapters/_mcp-bridge.js";
import { assert, within, type Assertion, type RegressionCheck } from "./_framework.js";
import { readFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { nodeCommand } from "./_shell-fixture.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const bashOf = async (
  abortSignal?: AbortSignal,
): Promise<(args: Record<string, unknown>) => Promise<string>> => {
  const srv = await adaptClaudeMcpServer(
    createFileOpsMcpServer(tmpdir(), "", abortSignal ? { abortSignal } : undefined),
    "file-ops",
  );
  return async (args) => {
    const content = (await srv.callTool("Bash", args)) as unknown;
    const arr = Array.isArray(content) ? content : [content];
    return (arr[0] as { text?: string } | undefined)?.text ?? JSON.stringify(content);
  };
};

export const check: RegressionCheck = {
  name: "bash-foreground",
  guards: "타임아웃/중단 시 손자 프로세스가 고아로 남던 것 + /stop 이 셸을 못 끊던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const bash = await bashOf();

    out.push(assert("정상 명령(회귀 0)", (await bash({ command: "echo hello-regression" })).includes("hello-regression"), "echo"));

    const nz = await bash({ command: nodeCommand('console.log("to-out");console.error("to-err");process.exitCode=7;') });
    out.push(assert("종료코드·stdout·stderr 보존", nz.includes("exit code: 7") && nz.includes("to-out") && nz.includes("to-err"), nz.replace(/\n/g, " ").slice(0, 60)));

    // 시그널로 죽은 셸은 «exit code: 0» 이 아니다 (2026-12-18) — 종전 `code ?? 0` 이 성공으로 보고했다.
    //  시험 셸 **자신만** 끝낸다(`$$`). Windows 의 cmd 에는 이 경로가 없다(종료는 항상 숫자 코드).
    if (process.platform !== "win32") {
      const sig = await bash({ command: "echo before-signal; echo err-signal 1>&2; kill -TERM $$; echo after-signal" });
      out.push(assert("시그널 종료는 성공(exit code: 0)으로 보고되지 않는다", !sig.includes("exit code:") && sig.includes("SIGTERM"), sig.replace(/\n/g, " ").slice(-70)));
      out.push(assert("시그널 종료 전 stdout·stderr 보존", sig.includes("before-signal") && sig.includes("err-signal") && !sig.includes("after-signal"), sig.replace(/\n/g, " ").slice(0, 70)));
      // 셸이 **숫자 코드**로 끝난 것(자식이 시그널로 죽어 128+n 을 돌려준 경우 포함)은 그 숫자 그대로다.
      const num = await bash({ command: "sh -c 'kill -TERM $$'; exit $?" });
      out.push(assert("셸이 돌려준 숫자 코드(143)는 그대로", num.includes("exit code: 143") && !num.includes("SIGTERM)"), num.replace(/\n/g, " ").slice(-40)));
    }
    out.push(assert("성공은 exit code: 0", (await bash({ command: "echo zero-ok" })).endsWith("exit code: 0"), "exit 0"));

    // ★핵심 — 손자가 함께 죽는가.
    const pidFile = path.join(tmpdir(), `regression-grandchild-${process.pid}.pid`);
    if (existsSync(pidFile)) unlinkSync(pidFile);
    // ★**진짜 손자**를 만든다 (2026-09-23). `node 파일` 한 줄이면 POSIX `sh -c` 는 셸을 거치지 않고
    //  그 명령으로 exec 해서 node 가 **자식**이 된다 — 그러면 그룹 kill 을 «자식만 kill» 로 바꿔도
    //  초록이었다(변이 실측). 그래서 node 가 node 를 하나 더 띄우고, 그 **손자**가 pid 를 적는다.
    //  셸 → node(자식) → node(손자): sh 도 cmd 도 같은 모양이다.
    const grandchild = `require("fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`;
    const cmd = nodeCommand(
      `require("child_process").spawn(process.execPath,["-e",${JSON.stringify(grandchild)}],{stdio:"ignore"});setInterval(()=>{},1000);`,
    );
    // 시한 = 도구 timeout(2s) + 여유. 회귀가 돌아오면 여기서 영원히 안 끝나므로(실측)
    // 매달리는 대신 실패로 보고한다.
    const tR = await within(15_000, "timeout 후 반환", bash({ command: cmd, timeout: 2 }));
    const t = "value" in tR ? tR.value : "";
    if ("timedOut" in tR) out.push(assert("타임아웃이 제때 반환된다", false, tR.timedOut));
    await sleep(500);
    const gpid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    const stillAlive = gpid > 0 && alive(gpid);
    out.push(assert("타임아웃 보고", t.includes("timeout"), t.slice(-50).replace(/\n/g, " ")));
    out.push(assert("손자가 함께 죽는다(고아 0)", gpid > 0 && !stillAlive, `grandchild=${gpid} alive=${stillAlive}`));
    if (stillAlive) {
      try {
        process.kill(gpid, "SIGKILL");
      } catch {
        /* 검사가 고아를 남기지 않게 */
      }
    }
    if (existsSync(pidFile)) unlinkSync(pidFile);

    // /stop 경로 — abortSignal 로 즉시 끊기는가.
    const ac = new AbortController();
    const abortable = await bashOf(ac.signal);
    const started = Date.now();
    // `sleep` 은 cmd 에 없다(Windows 에선 39ms 에 «명령 없음» 으로 끝나 중단할 것이 없었다) — Node 로.
    const p = abortable({ command: nodeCommand("setTimeout(()=>{},30000);"), timeout: 60 });
    setTimeout(() => ac.abort(), 500);
    const aR = await within(15_000, "중단 후 반환", p);
    const aborted = "value" in aR ? aR.value : "";
    const elapsed = Date.now() - started;
    out.push(
      assert(
        "중단 신호로 즉시 끊긴다",
        "value" in aR && elapsed < 5000 && aborted.includes("중단"),
        "timedOut" in aR ? aR.timedOut : `${elapsed}ms`,
      ),
    );
    return out;
  },
};
