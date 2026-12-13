/**
 * 회귀: **self-update 롤백이 미커밋 작업물을 지우지 않는다** (2026-07-31 검토, 재현됨).
 *
 * 사고: `npm install`·typecheck 등 게이트가 실패하면 `rollback()` 이 무조건
 * `git reset --hard <prevSha>` 를 걸었다. 그런데 상류의 `git pull --ff-only` 는
 * **업데이트가 건드리지 않은 파일의 dirty 상태와 공존한다**(그 코드 주석도 그렇게 적었다).
 * 그래서 "pull 성공 → 게이트 실패 → reset" 경로에서 사용자의 미커밋 편집이 **비가역으로**
 * 사라졌다. `/update` 한 번에 작업이 증발하고, 되돌릴 방법이 없다.
 *
 * ★판단 기준은 "어느 쪽이 확실한가" 가 아니라 **어느 쪽이 비가역인가** 다.
 *  롤백을 생략하면 코드가 새 커밋 상태로 남지만 그건 사용자가 직접 되돌릴 수 있다.
 *  지워진 작업은 못 되돌린다. 그래서 되돌리지 않고 **정직 보고**한다.
 *
 * ★2차 결함(2026-07-31 3차 검토): 그 가드가 `git status --porcelain` 으로 **untracked 까지**
 *  셌다. `reset --hard` 는 untracked 를 지우지 않는데도. 결과 — untracked 가 하나라도 있는
 *  작업트리(이 레포는 352개)에서는 가드가 **항상** 발동해 롤백이 통째로 꺼졌다.
 *  안전장치가 기능을 죽인 것이다. 그리고 **이 검사가 소스 정규식이라 그걸 못 봤다**
 *  (코드 문구는 멀쩡했으니까). 그래서 아래는 임시 레포에 **진짜 git 을 돌린다.**
 */
import { withSrvText } from "./_srv-text.js";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { sourceHas } from "./_wiring.js";

const git = (args: string[], cwd: string): Promise<string> =>
  new Promise((resolve) => {
    execFile("git", args, { cwd }, (_e, stdout) => resolve(stdout));
  });

export const check: RegressionCheck = {
  name: "selfupdate-rollback-safety",
  guards:
    "게이트 실패 시 git reset --hard 가 사용자의 미커밋 작업을 비가역으로 지우던 것 + 그 가드가 untracked 를 세어 롤백을 통째로 꺼뜨리던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const { listDestructiveUncommitted } = await import("../../core/self-update.js");

    const repo = await mkdtemp(path.join(tmpdir(), "tiguclaw-rollback-"));
    try {
      await git(["init", "-q"], repo);
      await git(["config", "user.email", "regr@example.invalid"], repo);
      await git(["config", "user.name", "regression"], repo);
      await writeFile(path.join(repo, "tracked.txt"), "v1\n", "utf8");
      await git(["add", "."], repo);
      await git(["commit", "-q", "-m", "init"], repo);

      // ① 완전히 깨끗 → 파괴 대상 0(롤백을 막을 이유가 없다).
      const clean = await listDestructiveUncommitted(repo);
      out.push(
        assert(
          "깨끗한 작업트리는 파괴 대상 0(롤백이 여전히 동작한다)",
          clean.length === 0,
          `대상 ${clean.length}개 ${clean.join(",")}`,
        ),
      );

      // ★② untracked 만 있는 경우 → `reset --hard` 는 이걸 **안 지운다**.
      //  여기서 0이 아니면 가드가 헛발동해 롤백이 영구히 꺼진다(실제 사고 형상).
      await writeFile(path.join(repo, "scratch.log"), "임시 산출물\n", "utf8");
      await writeFile(path.join(repo, "note.md"), "메모\n", "utf8");
      const untrackedOnly = await listDestructiveUncommitted(repo);
      out.push(
        assert(
          "★untracked 파일은 파괴 대상이 아니다(reset --hard 가 안 지운다)",
          untrackedOnly.length === 0,
          untrackedOnly.length === 0
            ? "untracked 2개 무시 — 롤백 가능 상태 유지"
            : `★헛발동: ${untrackedOnly.join(",")} 때문에 롤백이 영구히 꺼진다`,
        ),
      );

      // ③ tracked 수정 → 파괴 대상이다(원래 사고). 롤백을 막아야 한다.
      await writeFile(path.join(repo, "tracked.txt"), "MY UNCOMMITTED WORK\n", "utf8");
      const trackedDirty = await listDestructiveUncommitted(repo);
      out.push(
        assert(
          "★tracked 미커밋 수정은 파괴 대상으로 잡힌다(작업 증발을 막는다)",
          trackedDirty.includes("tracked.txt"),
          `대상 ${trackedDirty.join(",") || "(없음)"}`,
        ),
      );

      // ④ 그 판정이 옳다는 근거 — 실제로 reset --hard 를 걸어 무엇이 죽는지 본다.
      //  (판정과 현실이 갈리면 판정이 틀린 것이다. 여기서 대조군을 만든다.)
      await git(["reset", "--hard", "HEAD"], repo);
      const survived = await readFile(path.join(repo, "scratch.log"), "utf8").catch(
        () => "",
      );
      const destroyed = await readFile(path.join(repo, "tracked.txt"), "utf8");
      out.push(
        assert(
          "대조군 — reset --hard 는 untracked 를 살리고 tracked 수정만 파괴한다",
          survived.trim() !== "" && destroyed.trim() === "v1",
          `untracked 생존=${survived.trim() !== ""} tracked=${destroyed.trim()}`,
        ),
      );
    } finally {
      await rm(repo, { recursive: true, force: true }).catch(() => undefined);
    }

    // 조용히 넘어가지 않는다 — 무엇이 남았고 왜 안 되돌렸는지 말한다.
    // (문구는 사람이 읽는 것이라 동작으로 볼 수 없다 — 여기만 소스 확인으로 남긴다.)
    const honest = await sourceHas("../../core/self-update.ts", [
      /★롤백 생략 — 추적 중인 파일에 미커밋 변경이 있습니다/,
      /업데이트된 상태로 남아 있으니/,
    ]);
    out.push(
      assert(
        "생략 사실·남은 파일·현재 코드 상태를 말한다(조용한 생략 0)",
        honest.ok,
        honest.ok ? "2개 확인" : `누락 ${honest.missing.join(" ")}`,
      ),
    );
    // ★"빌드 실패가 조용히 지나가지 않는다" — 2026-08-02 에 `/status` 의 낡은-빌드 경고를
    //  뺐다(독자가 행동할 수 없는 말이라서). 그때 **대신 기대기로 한 그물이 이것**이므로
    //  여기서 못 박는다. 이게 없으면 경고를 뺀 근거가 사라진다.
    const { readFileSync } = await import("node:fs");
    const pathMod = await import("node:path");
    const { fileURLToPath: f2u } = await import("node:url");
    const repoRoot2 = pathMod.resolve(pathMod.dirname(f2u(import.meta.url)), "../../..");
    const rd = (rel: string): string => readFileSync(pathMod.join(repoRoot2, rel), "utf8");
    const tool = rd("src/core/llm-runtime/capabilities/update-self-mcp.ts");
    // 2026-12-13: 도구가 슬래시와 같은 렌더(`formatSelfUpdateResult`)를 쓰므로 소스 글자 대신 **렌더 결과**를 잰다.
    {
      const { renderResult } = await import("../../core/llm-runtime/capabilities/update-self-mcp.js");
      const { translate } = await import("../../core/i18n.js");
      const got = renderResult({ status: "failed", error: "boom" });
      const want = translate("srv.update.failedWithCause", { state: translate("srv.update.state.running"), error: "boom" });
      out.push(
        assert(
          "★업데이트 실패는 호출자에게 실패로 반환된다(성공으로 위장 0)",
          got === want,
          got === want ? "실패 반환 확인" : `★실패가 실패 문구로 나가지 않는다: ${got}`,
        ),
      );
    }
    // ★성공 안내가 **하지 않은 검사를 했다고** 말하지 않는다 (2026-09-29 정태님: «유저한테 굳이 안 알려도»).
    //  typecheck 는 2026-07-02 부터 조언(막지 않음)이라 «typecheck 게이트 통과» 는 실패·미실행 때도 찍히는 거짓이었다.
    {
      const claims = [tool, rd("src/index.ts"), rd("src/core/llm-runtime/capabilities/find-capabilities-mcp.ts")]
        .map((src) => (src.match(/typecheck 게이트[^\n]{0,20}/g) ?? []).length);
      out.push(
        assert(
          "★업데이트 안내·도구 설명이 typecheck 를 «게이트» 로 말하지 않는다(조언일 뿐이라 거짓)",
          claims.every((n) => n === 0),
          `update-self-mcp=${claims[0]} index=${claims[1]} find-capabilities=${claims[2]}`,
        ),
      );
    }
    // 위임 CLI 실행(telegram /update)은 stdio 가 버려져 실패가 사라진다 — 마커파일로
    // 재가동 뒤 통지하는 경로가 그 구멍을 막는다.
    const idx = rd("src/index.ts");
    out.push(
      assert(
        "★위임 실행 실패도 재가동 후 사용자에게 통지된다(조용한 소실 0)",
        // 문장은 `updateFailedText`(self-update.ts) 한 곳에서 만든다 — 결과(outcome)대로 말하게 2026-10-05 에 옮겼다.
        /UPDATE_FAILED_MARKER/.test(idx) && /updateFailedText\(data[ )]/.test(idx) && /Update failed \(stage: \{stage\}\)/.test(withSrvText(rd("src/core/self-update.ts"))),
        /updateFailedText\(data[ )]/.test(idx) ? "마커 기반 통지 확인" : "★위임 실패가 조용히 사라진다",
      ),
    );

    // ── ★위임 경로의 **롤백 앵커** (2026-08-22) ────────────────────────────────
    //  윈도우+built 의 `/update` 는 self-update 가 **먼저 pull 한 뒤** CLI 로 위임한다
    //  (실행 중 데몬이 dist 를 잠가 in-process 교체가 EBUSY 라서). 그래서 CLI 가 스스로
    //  읽는 HEAD 는 *이미 갱신된* SHA 이고, 그걸 앵커로 쓰면
    //  `git reset --hard <새 SHA>` = **아무것도 안 되돌린다.**
    //  ★롤백은 업데이트가 실패할 때만 쓰이므로 이 결함은 평소에 **완전히 조용하다** —
    //   "안전망이 있다" 와 "안전망이 돈다" 가 갈리는 전형적인 자리라 검사로 박는다.
    //  두 쪽을 **같이** 본다: 넘기는 쪽(self-update)과 쓰는 쪽(daemon.mjs). 한쪽만 있으면
    //  죽은 배선이다.
    const su2 = rd("src/core/self-update.ts");
    const dm = rd("bin/daemon.mjs");
    const handoff =
      // 넘기는 쪽 = 위임 env 함수(`updateDelegationEnv`, 2026-11-25) — spawn 이 그 함수에 pull 전 SHA 를 넘긴다.
      /TIGUCLAW_UPDATE_PREV_SHA: a\.prevSha/.test(su2) && /delegatedUpdateSpawnArgs\(deps, prevSha, reportFrom, process\.env, handoffToken\)/.test(su2) && /updateDelegationEnv\(base, \{ prevSha,/.test(su2) &&
      /env\.TIGUCLAW_UPDATE_PREV_SHA/.test(dm) &&
      /handoffSha[\s\S]{0,200}?prev\.stdout\.trim\(\)/.test(dm);
    out.push(
      assert(
        "★위임 업데이트의 롤백 앵커는 **pull 이전** SHA 다(넘기는 쪽·쓰는 쪽 둘 다)",
        handoff,
        handoff
          ? "앵커 인계 확인"
          : "★앵커가 pull 이후 SHA — 빌드 실패 시 롤백이 아무것도 안 되돌린다(조용함)",
      ),
    );

    // ── ★위임 실행의 로그 tee 는 **warn 도** 가로챈다 (2026-08-22) ───────────────
    //  위임 CLI 는 stdio 가 버려지므로 tee 가 유일한 진단면이다. 종전엔 `log`·`error` 만
    //  대고 `warn` 이 빠져 있어, "예약작업 재등록 실패 — 기존 등록으로 진행합니다" 같은
    //  경고가 **통째로 증발**했다. 그래서 등록이 왜 안 바뀌는지 로그만으로는 알 수 없었고,
    //  사용자 화면(터미널이 떠 있음)으로만 드러났다.
    //  ★진단면에 구멍이 있으면 그 경로는 없는 것과 같다.
    const teed = ["log", "error", "warn"].filter((lv) =>
      new RegExp(`console\\.${lv} = tee\\(console\\.${lv}\\.bind\\(console\\)`).test(dm),
    );
    out.push(
      assert(
        "★위임 업데이트 로그가 log·error·warn 을 모두 남긴다(경고 증발 0)",
        teed.length === 3,
        teed.length === 3
          ? "3레벨 tee 확인"
          : `★빠진 레벨: ${["log", "error", "warn"].filter((l) => !teed.includes(l)).join(", ")}`,
      ),
    );

    return out;
  },
};
