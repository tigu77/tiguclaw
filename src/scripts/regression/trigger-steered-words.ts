/**
 * 회귀: **자동 실행 턴에 끼워 넣은 사용자 말은 그 자동 실행이 어떻게 되든 한 번 처리된다** (2026-12-26 — docs/decisions/2026-12-26-session-message-design.md §11).
 *
 * 턴이 끝나기 직전에 끼워 넣은 말은 새 턴으로 다시 태운다. 그 턴이 예약·감시의 «아직 유효한가» 를 물려받아, 그사이 예약이 꺼지거나 지워지거나 미뤄지면 사용자 말이 말없이 버려졌다.
 * 지키는 것: 사용자 말은 원래 대화에서 정확히 1회, 사용자의 턴으로 · 이미 읽은 말은 0회 · 자동 실행은 더 돌지 않고 제 결과로 정산된다 · 한도 재개의 다음 묶음은 그대로 자기 차례에 돈다 · 답은 그 실행의 목적지로.
 * 등급: **동작**(자식 — 모델·배달만 대역).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "_trigger-steered-words-child.ts");
const WORDS = "잠깐, 이것도 봐 줘";
type Scene = { steered: number; turns: Array<[string | null, string]>; away: string[]; sent: string[]; row: unknown };

export const check: RegressionCheck = {
  name: "trigger-steered-words",
  guards: "예약·파일 감시·한도 재개 턴이 끝날 무렵 사용자가 한 말이, 그 예약이 꺼지거나 지워지거나 미뤄졌다는 이유로 말없이 버려지던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const r = await spawnWithin(60_000, "trigger-steered-words", ["--import", "tsx", CHILD], { env: process.env });
    const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
    const d = (line === undefined ? {} : JSON.parse(line)) as Record<string, Scene>;
    /** 자동 실행 `runs` 가 각각 한 번, 사용자 말이 첫 실행 바로 뒤에 `said` 번 · 모두 원래 대화에서(`away` 0) · 행은 `row`. */
    const t = (name: string, key: string, kind: string, runs: string[], row: unknown, said = 1): Assertion => {
      const words: Array<[null, string]> = said === 1 ? [[null, WORDS]] : [];
      const want = { steered: 1, turns: [[kind, runs[0]], ...words, ...runs.slice(1).map((x) => [kind, x])], away: [], sent: ["c:자동 답", ...words.map(([, w]) => `c:답: ${w}`), ...runs.slice(1).map((x) => `c:답: ${x}`)], row };
      return assert(name, JSON.stringify(d[key]) === JSON.stringify(want), d[key] ?? (r.timedOut ? "timeout" : r.err.slice(-400)));
    };
    const again = d["limit:again"];
    return [
      t("정기 예약이 그대로면 사용자 말 1회", "cron:same", "schedule", ["예약 지시"], [true, "ok"]),
      t("★★도는 사이 예약을 꺼도 사용자 말 1회 · 예약은 꺼진 채, 끝난 실행은 성공으로 남는다", "cron:disable", "schedule", ["예약 지시"], [false, "ok"]),
      t("★★도는 사이 예약을 지워도 사용자 말 1회 · 되살아나지 않는다", "cron:delete", "schedule", ["예약 지시"], null),
      t("★★도는 사이 예약을 다른 대화로 옮겨도 사용자 말은 원래 대화에서 1회 · 끝난 실행을 옮긴 대화에서 또 돌리지 않는다", "cron:move", "schedule", ["예약 지시"], [true, "ok"]),
      t("★★한 번 타이머가 먼저 정산돼 지워져도(앞에 줄 선 턴이 있다) 사용자 말 1회", "timer:behind", "schedule", ["타이머 지시"], null),
      t("★★도는 사이 타이머를 뒤로 미뤄도 사용자 말 1회 · 타이머는 새 시각에 그대로", "timer:postpone", "schedule", ["타이머 지시"], [true, true]),
      t("★그 턴이 이미 읽은 말은 다시 처리하지 않는다", "timer:consumed", "schedule", ["타이머 지시"], null, 0),
      t("파일 감시가 그대로면 사용자 말 1회", "watch:same", "watch", ["감시 지시"], [true, "ok"]),
      t("★★도는 사이 감시를 꺼도 사용자 말 1회 · 꺼진 채 남는다", "watch:disable", "watch", ["감시 지시"], [false, "ok"]),
      t("★★도는 사이 감시를 지워도 사용자 말 1회", "watch:delete", "watch", ["감시 지시"], null),
      t("★★도는 사이 감시를 다른 대화로 옮겨도 사용자 말은 원래 대화에서 1회", "watch:move", "watch", ["감시 지시"], [true, "ok"]),
      t("★★한도 재개 — 맡을 묶음이 더 없어도 사용자 말 1회", "limit:one", "schedule", ["일감 하나"], { row: null, items: [] }),
      t("★★한도 재개 — 다음 묶음이 뒤에 남아 있어도 사용자 말 1회 · 그 묶음은 제 시각에 그대로", "limit:later", "schedule", ["일감 하나"], { row: [true, true], items: ["일감 둘"] }),
      t("★★한도 재개 — 다음 묶음의 시각이 이미 왔으면 사용자 말 1회 뒤 그 묶음도 자기 글로 1회", "limit:due", "schedule", ["일감 하나", "일감 둘"], { row: null, items: [] }),
      assert("★★재개 턴도 이어진 사용자 턴도 다시 한도에 걸리면 둘 다 다음 재개에 남는다",
        JSON.stringify(again) === JSON.stringify({ steered: 1, turns: [["schedule", "일감 하나"], [null, WORDS]], away: [], sent: ["c:한도", "c:한도"], row: { row: [true, true], items: ["일감 하나", WORDS] } }), again ?? "없음"),
    ];
  },
};
