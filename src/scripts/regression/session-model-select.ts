/**
 * 회귀: **모델 드롭다운은 서버가 확인해 준 값만 보여 주고, 바뀐 자취는 로그 한 줄로 남는다** (2026-12-23).
 *
 * 사고: 서버는 `frontier` 로 도는데 대시보드는 «기본 (high)» 였다. 화면이 «모름» 을 «기본» 으로 그리는 길이 여럿이었고(첫 조회 전·실패 중·
 *  검색으로 연 직후·최근 100개 밖·페이지를 연 뒤 생긴 프로필·`/model` 직접 지정), 이미 «기본» 으로 보이니 다시 골라도 change 가 안 나
 *  되돌릴 수도 없었다. 언제 누가 바꿨는지도 기록이 없어 원인을 못 가렸다.
 *
 * 등급: **동작** — 진짜 대시보드 파일(미니 DOM) ↔ 진짜 브리지 라우트 ↔ 임시 홈 DB. 저장·설정 전역은 자식으로 격리한다. 모델·네트워크 0.
 */
import { mkdtemp, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "session-model-select",
  guards: "서버는 다른 프로필로 도는데 드롭다운이 «기본» 으로 보이고 다시 골라도 요청이 안 가던 것 + 모델 선택이 언제·어느 길로 바뀌었는지 기록이 없던 것",
  run: async () => {
    assertIsolated();
    const home = await mkdtemp(path.join(os.tmpdir(), "session-model-select-"));
    const tmp = path.join(home, "tmp");
    await mkdir(tmp);
    const result = await spawnWithin(180_000, "session model select child", ["--import", "tsx", fileURLToPath(new URL("./_session-model-select-child.ts", import.meta.url))], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TIGUCLAW_HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, TIGUCLAW_DISABLE_ENV_FILE: "1" },
    });
    const line = result.out.split("\n").find((s) => s.startsWith("MODEL_SELECT_RESULT="));
    if (line === undefined || result.timedOut) return [assert("자식 정상 완료", false, `${result.out.slice(-3000)}\n${result.err.slice(-3000)}`)];
    return JSON.parse(line.slice("MODEL_SELECT_RESULT=".length)) as Assertion[];
  },
};
