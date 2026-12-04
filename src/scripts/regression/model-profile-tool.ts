/**
 * 회귀: **비서 도구 `model_profile`** (2026-12-03, 설계 `docs/decisions/2026-12-03-model-profile-tool.md`).
 * 합성 홈·임시 데몬 cwd·합성 DB 에서 — 조회·거절은 설정 파일·DB 전체 무변경 · 쓰기 세 갈래는 대시보드/`/model` 과 같은 함수로 한 항목만 ·
 * 대화 좌표는 라우터가 선택을 읽은 사람의 대화에서만(인자 아님) · 실제 `route()` 다음 턴의 첫 요청 model 이 그 선택을 따른다 · 프로필·provider 이름의
 * 상속 속성(`constructor`) 오인 없음. 모델 호출·실네트워크 0(Codex 는 가짜 전송).
 */
import { mkdtemp, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "model-profile-tool",
  guards:
    "비서가 모델 선택을 settings.json 손편집으로만 바꿀 수 있던 것 — 그리고 새 도구가 남의 대화·효과 없는 층에 쓰거나, 조회가 무언가를 쓰거나, " +
    "모호·미지원 입력에 엉뚱한 항목을 바꾸거나, 대시보드·라우터와 다른 판정을 하거나, 상속 속성 이름(constructor)을 프로필·provider 로 오인하는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const home = await mkdtemp(path.join(os.tmpdir(), "model-profile-tool-"));
    const tmp = path.join(home, "tmp");
    await mkdir(tmp);
    const result = await spawnWithin(120_000, "model_profile child", ["--import", "tsx", fileURLToPath(new URL("./_model-profile-tool-child.ts", import.meta.url))], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TIGUCLAW_HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, TIGUCLAW_DISABLE_ENV_FILE: "1", TIGUCLAW_REGRESSION_NO_LIVE_MODEL: "1" },
    });
    const line = result.out.split("\n").find((s) => s.startsWith("MODEL_PROFILE_RESULT="));
    if (line === undefined || result.timedOut) return [assert("model_profile 자식 정상 완료", false, `${result.out.slice(-3000)}\n${result.err.slice(-3000)}`)];
    return JSON.parse(line.slice("MODEL_PROFILE_RESULT=".length)) as Assertion[];
  },
};
