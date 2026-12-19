/**
 * 회귀: **세 글자 미만 낱말이 기억 검색에서 사라지지 않는다** (2026-12-19, v0.93.0 TC-04).
 *
 * 기제: 검색은 질의를 3-그램으로 바꿔 FTS 에 묻는다. 세 글자 미만 낱말은 그램이 안 나와 **통째로 버려졌다.**
 *  - 단독이면 0건 — «사신»·«사신 무기»·«C#»·«C++»·«R»·«剣»·«用户»·«AI UI Go»
 *  - 긴 낱말과 섞이면 같은 질의가 됐다 — «Editor UI» = «Editor AI», «별빛순찰대 무기» = «별빛순찰대 방패»
 *  - 보충 평면 글자는 UTF-16 단위로 잘려 그 낱말의 그램이 아무것과도 안 맞았다 — «𠮷野家» 0건
 * 한국어에서 처음 드러났지만 문자 체계를 가리지 않는 손실이다.
 *
 * 고침: 그램이 안 나오는 낱말만 이름·설명에서 직접 찾는다(`src/store/memory.ts` `splitQuery`·`pickWithShortTerms`).
 *  짧은 낱말로 고른 행(많아야 둘)을 앞에 세우되, 종전 FTS 줄 밖에서 드는 것은 한 행이고 나가는 것은 끝 행 하나다(점수는 섞지 않는다).
 *  색인·저장 원문·긴 낱말뿐인 질의의 경로는 그대로다.
 *
 * ★순위가 «그 낱말이 몇 행에 나오나» 에 달려 있어 **자기 DB 를 가진 자식**에서 잰다(`_memory-search-short-terms-child.ts`).
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "_memory-search-short-terms-child.ts");

export const check: RegressionCheck = {
  name: "memory-search-short-terms",
  guards:
    "세 글자 미만 낱말이 검색 질의에서 통째로 버려져 «사신 무기»·«C#» 은 0건이고 «Editor UI» 와 «Editor AI» 는 같은 결과였다 — 여러 문자 체계에 공통인 손실",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    // 러너 홈 아래의 전용 홈 — 러너가 자기 홈을 지울 때 함께 사라진다(여기서 따로 지우지 않는다).
    const home = path.join(process.env.TIGUCLAW_HOME!, `tiguclaw-regression-short-terms-${process.pid}-${Date.now()}`);
    mkdirSync(home, { recursive: true });
    const r = await spawnWithin(60_000, "memory-search-short-terms", ["--import", "tsx", CHILD], {
      env: { ...process.env, TIGUCLAW_HOME: home },
    });
    const line = r.out.trim().split("\n").filter((l) => l.startsWith("[")).pop();
    if (r.timedOut || r.code !== 0 || line === undefined) {
      return [assert("자식 검사가 끝까지 돌았다", false, `timedOut=${r.timedOut} code=${r.code} err=${r.err.slice(-600)}`)];
    }
    const got = JSON.parse(line) as Assertion[];
    return [assert("자식 검사가 단언을 냈다(0건 초록 방지)", got.length >= 30, `${got.length}건`), ...got];
  },
};
export default check;
