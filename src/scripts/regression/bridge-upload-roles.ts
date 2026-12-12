/**
 * 회귀: **조각 업로드 라우트가 전부 `write` 등급**이다 — read 토큰은 403(설계 2026-12-11 §6 · §11-7).
 *  ★role 표에서 빠지면 `required = null` 로 **게이트 없이** 통과한다(`set-session-profile` 전례). 등급표 소스 대조 + 실제 요청.
 * 등급: 소스 대조 + 동작(자식 프로세스 + 실제 HTTP, 핸들러에 닿지 않는다).
 */
import { assert, assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { readSourceSync } from "./_wiring.js";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

export const check: RegressionCheck = {
  name: "bridge-upload-roles",
  guards: "새 `/uploads`·`/uploads/release`·`PUT /uploads/<id>` 가 role 표에서 빠져 read 토큰으로 디스크에 쓰거나 남의 업로드를 지우던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const src = readSourceSync("plugins/http-bridge/index.ts");
    const start = src.indexOf("const required: BridgeTokenRole | null =");
    const table = src.slice(start, src.indexOf("\n    if (", start));
    const rows = {
      create: /pathname === "\/uploads" && method === "POST"\s*(?:\/\/[^\n]*\s*)*\?\s*"write"/.test(table),
      release: /pathname === "\/uploads\/release" && method === "POST"\s*(?:\/\/[^\n]*\s*)*\?\s*"write"/.test(table),
      chunk: /pathname\.startsWith\("\/uploads\/"\) && method === "PUT"\s*\?\s*"write"/.test(table),
    };
    const out = [assert("소스 role 표: 세 라우트 모두 write", Object.values(rows).every(Boolean), rows)];
    const r = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./_bridge-upload-edge-child.ts", import.meta.url)), "roles"], { env: process.env, encoding: "utf8", timeout: 60_000 });
    const line = (r.stdout ?? "").split("\n").reverse().find((l) => l.startsWith("@@CHILD-ASSERTIONS@@"));
    if (line === undefined) return [...out, assert("자식 검사가 끝까지 돌았다", false, { exit: r.status, err: (r.stderr ?? "").slice(-1200) })];
    return [...out, ...(JSON.parse(line.slice("@@CHILD-ASSERTIONS@@".length)) as { assertions: Assertion[] }).assertions];
  },
};
