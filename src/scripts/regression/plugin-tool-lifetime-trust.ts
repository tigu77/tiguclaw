/**
 * 회귀: **기본 MCP 천장(11분)을 넘어 살 수 있는 플러그인 도구는 코어가 신뢰한 번들 `computer-use` 의 `do` 하나뿐이다** (2026-11-30,
 * 정태님 «개발본에 적용 · 별도 대기 상한 없음», 설계 `docs/decisions/2026-11-30-computer-use-yield-to-human.md` §16·§17).
 *
 * ★왜: `do` 는 사람이 쓰는 동안 같은 호출 안에서 상한 없이 기다린다. Codex·OpenAI 는 플러그인 도구를 공용 브리지로 부르고 그 천장이
 *  11분이라, 그 도구에만 잡 소유 천장(설치자의 작업 수명 + 5분)을 준다. 그 «풀림» 이 다른 플러그인·같은 이름의 도구·도구 자기신고·
 *  등록부를 안 지난 서버(외부 MCP 와 같은 처지)·홈의 동명 플러그인·같은 플러그인의 다른 도구로 새면 천장이 천장이 아니다.
 * 판정(실제 `wirePlugin` → 등록부 → 공용 브리지, 천장 300ms 로 축소 · 화면·입력·모델 0):
 *  - 무한 설치: 신뢰 `do` 만 천장을 넘겨(900ms) 정상 종료, 나머지 다섯은 300ms 에 잘린다 · 신뢰 `do` 도 취소는 즉시 받는다.
 *  - 유한 설치(`WORKER_TIMEOUT_MS`): 신뢰 `do` 의 천장 = max(기본 천장, 작업 수명 + 5분) — 유한하고, 기본보다 조이지 않는다.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
type Row = { ok: boolean; ms: number; timeout: number; err?: string };
type Out = { mode: string; rows: Record<string, Row>; abortedHandlers?: string[] };
const UNTRUSTED = ["computer-use.look", "regr-other.do", "regr-self.do", "stray.do", "home-computer-use.do"] as const;

const runChild = async (mode: "run" | "spy", env: Record<string, string>): Promise<Out | string> => {
  const r = await spawnWithin(60_000, `plugin-tool-lifetime-${mode}`, ["--import", "tsx", path.join(HERE, "_plugin-tool-lifetime-child.ts"), mode], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  return line === undefined ? (r.timedOut ? "timeout" : r.err.slice(-600)) : (JSON.parse(line) as Out);
};

export const check: RegressionCheck = {
  name: "plugin-tool-lifetime-trust",
  guards:
    "computer-use `do` 의 상한 없는 양보 대기를 Codex·OpenAI 브리지 11분 천장이 «오류» 로 자르던 것 — 그리고 그 천장 해제가 다른 플러그인·같은 이름의 도구·" +
    "도구 자기신고(`_meta`)·등록부 밖 서버·홈 동명 플러그인·같은 플러그인의 다른 도구로 새거나, 설치자가 정한 작업 수명을 무시하거나, 취소를 막는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const [inf, finite, tight, traced] = await Promise.all([
      runChild("run", { MCP_CALL_TIMEOUT_MS: "300", WORKER_TIMEOUT_MS: "off", REGR_HOLD_MS: "900", MCP_BRIDGE_TRACE: "0" }),
      runChild("spy", { MCP_CALL_TIMEOUT_MS: "300", WORKER_TIMEOUT_MS: "1000", MCP_BRIDGE_TRACE: "0" }),
      runChild("spy", { MCP_CALL_TIMEOUT_MS: "400000", WORKER_TIMEOUT_MS: "1000", MCP_BRIDGE_TRACE: "0" }),
      // 추적 모드(`MCP_BRIDGE_TRACE=1`)는 브리지의 다른 호출 갈래를 지난다 — 같은 천장이어야 한다(§17 R1-6).
      runChild("spy", { MCP_CALL_TIMEOUT_MS: "300", WORKER_TIMEOUT_MS: "off", MCP_BRIDGE_TRACE: "1" }),
    ]);
    const bad = Object.entries({ inf, finite, tight, traced }).filter(([, v]) => typeof v === "string");
    if (bad.length > 0) return [assert("자식이 결과를 낸다", false, JSON.stringify(Object.fromEntries(bad)).slice(0, 800))];
    const I = (inf as Out).rows;
    const F = (finite as Out).rows;
    const T = (tight as Out).rows;
    const R = (traced as Out).rows;
    const trusted = I["computer-use.do"];
    const abortRow = I["computer-use.do+abort"];
    return [
      assert(
        "★무한 설치: 번들 `computer-use` 의 `do` 만 기본 천장(300ms)을 넘겨 산다(900ms 정상 종료 · 천장 = 실질 무한)",
        trusted?.ok === true && trusted.ms >= 850 && trusted.timeout === 2_147_483_647,
        JSON.stringify(trusted),
      ),
      assert(
        "★나머지는 기본 천장에서 잘린다 — 같은 플러그인의 `look` · 다른 번들 플러그인의 같은 이름 `do` · `_meta` 자기신고 · 등록부 밖 동명 서버 · 홈 뿌리의 동명 플러그인 재등록",
        UNTRUSTED.every((k) => I[k]?.ok === false && I[k]!.timeout === 300 && /-32001/.test(I[k]!.err ?? "")),
        JSON.stringify(Object.fromEntries(UNTRUSTED.map((k) => [k, I[k]]))),
      ),
      assert(
        "★신뢰 도구도 취소는 즉시 받는다 — 호출이 끝나고(≤ 1초) 도구 처리기의 `signal` 이 abort 된다",
        abortRow?.ok === false && abortRow.ms < 1_000 && /abort/i.test(abortRow.err ?? "") && ((inf as Out).abortedHandlers ?? []).includes("computer-use.do"),
        JSON.stringify({ abortRow, aborted: (inf as Out).abortedHandlers }),
      ),
      assert(
        "★유한 설치(작업 수명 1초): 신뢰 `do` 의 천장 = 작업 수명 + 5분(301000ms — 유한) · 나머지는 기본 300ms 그대로",
        F["computer-use.do"]?.timeout === 301_000 && UNTRUSTED.every((k) => F[k]?.timeout === 300),
        JSON.stringify(Object.fromEntries(Object.entries(F).map(([k, v]) => [k, v.timeout]))),
      ),
      assert(
        "★추적 모드 갈래도 같다 — 신뢰 `do` 만 실질 무한 · 나머지 300ms",
        R["computer-use.do"]?.timeout === 2_147_483_647 && UNTRUSTED.every((k) => R[k]?.timeout === 300),
        JSON.stringify(Object.fromEntries(Object.entries(R).map(([k, v]) => [k, v.timeout]))),
      ),
      assert(
        "유한 설치에서 기본 천장이 더 크면(400000ms > 301000ms) 신뢰 `do` 도 기본 천장 — 다른 도구보다 일찍 잘리는 역전이 없다",
        T["computer-use.do"]?.timeout === 400_000 && UNTRUSTED.every((k) => T[k]?.timeout === 400_000),
        JSON.stringify(Object.fromEntries(Object.entries(T).map(([k, v]) => [k, v.timeout]))),
      ),
    ];
  },
};

export default check;
