/**
 * 회귀: **첨부 서빙을 통째로 읽지 않고 스트림으로** 보내도 응답이 그대로다 — 상태·본문·`Content-Length`·실행 차단 헤더·
 *  원래 이름·검사 순서(없음 404·폴더 404·밖을 가리키는 링크 403·경로 탈출 403)(설계 2026-12-11 §2-3·§11-6 서버 몫).
 * 등급: 동작(자식 프로세스 + 실제 HTTP, 3MiB 합성 파일).
 */
import { assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { assert } from "./_framework.js";

export const check: RegressionCheck = {
  name: "bridge-upload-serve",
  guards: "첨부 서빙을 `readFile` 통째 → 스트림으로 바꾸며 헤더·상태·검사 순서(심링크·경로 탈출)가 달라지거나 본문이 잘리는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const r = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./_bridge-upload-edge-child.ts", import.meta.url)), "serve"], { env: process.env, encoding: "utf8", timeout: 60_000 });
    const line = (r.stdout ?? "").split("\n").reverse().find((l) => l.startsWith("@@CHILD-ASSERTIONS@@"));
    if (line === undefined) return [assert("자식 검사가 끝까지 돌았다", false, { exit: r.status, err: (r.stderr ?? "").slice(-1200) })];
    return (JSON.parse(line.slice("@@CHILD-ASSERTIONS@@".length)) as { assertions: Assertion[] }).assertions;
  },
};
