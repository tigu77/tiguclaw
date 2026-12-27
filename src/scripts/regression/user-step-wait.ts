/**
 * 회귀: **사용자가 할 일이 끝나면 알아서 이어가기** (2026-12-26 — 설계 docs/decisions/2026-12-26-user-step-wait-design.md).
 *
 * 정태님: *«끝난 걸 알아서 확인하고 이어서 하면 좋겠어»*. 한 번 타이머의 `wait_path` — 새 경로가 생기면 그 대화를 한 번 이어 간다.
 * 지키는 것: 기다리는 동안 모델 0회 · 대기 한 건당 최대 1회 · 시작을 못 적으면 0회 · 도중에 죽으면 다시 돌지 않고 알린다 · 확인 못 한 것을 «끝났다» 고 하지 않는다.
 * ★모델 호출은 줄에 선 횟수가 아니라 `beforeTurn` 과 한도 재개 분기를 지난 뒤에서 센다(자식 머리말). 비서가 도구를 알맞게 고르는지는 여기서 재지 않는다.
 * 등급: **동작**(자식 — 모델·배달만 대역) + 배선 한 줄(`src/index.ts` 핸들러 클로저).
 */
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { triggerRunLine } from "../../core/prompt-assembly.js";
import { readSourceSync } from "./_wiring.js";
import { assert, assertIsolated, skip, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "_user-step-wait-child.ts");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const child = async (args: string[]): Promise<Any> => {
  const r = await spawnWithin(60_000, `user-step-wait ${args.slice(0, 2).join(" ")}`, ["--import", "tsx", CHILD, ...args], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  if (line === undefined) throw new Error(r.timedOut ? "timeout" : r.err.slice(-400));
  return JSON.parse(line);
};
/** 한 프로세스를 그 지점에서 죽이고 같은 홈으로 두 번 다시 띄운다 → [죽기 전, 첫 부팅, 둘째 부팅]. */
const dieAndBoot = async (point: string): Promise<Any[]> => {
  const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "user-step-restart-"));
  return [await child([point, "run", home]), await child([point, "boot", home]), await child([point, "boot", home])];
};
const POINTS = ["queued", "created-off", "started", "done", "failed", "late", "too-late", "too-late-db"] as const;

export const check: RegressionCheck = {
  name: "user-step-wait",
  guards: "사용자가 직접 할 일을 마쳐도 다시 말해 줘야 이어 가던 것 · 그 자동 이어가기가 두 번 돌거나, 확인 안 된 것을 끝났다고 하는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const d: Record<string, Any> = await child(["main"]).catch((e: unknown) => ({ error: String(e) }));
    await Promise.all(POINTS.map(async (p) => { d[p] = await dieAndBoot(p).catch((e: unknown) => String(e)); }));
    const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
    const t = (name: string, key: string, ok: (v: Any) => boolean): Assertion => {
      let pass = false;
      try { pass = ok(d[key]); } catch { /* 결과 모양이 다르면 실패 */ }
      return assert(name, pass, d[key] ?? d.error);
    };
    const failed = (r: Any): boolean => r.on === false && r.status === "error";
    const PRESENT = "기다리던 경로가 있음";
    const UNSEEN = "시한까지 경로가 확인되지 않음";
    const line = triggerRunLine({ kind: "schedule", id: 7, once: true, inOrigin: true, wait: true });
    const idx = readSourceSync("src/index.ts");
    return [
      t("★★기다리는 여러 박동 동안 줄에도 안 서고 모델 0회 → 생기면 그 대화에서 정확히 1회, 그 뒤 박동에도 1회 · 답은 한 번 전달", "basic", (v) =>
        v.ok && eq(v.waiting, [0, 0]) && eq(v.after, [1, 1]) && v.last.wait && v.last.thread === "dashboard:regr-wait-a" && v.last.text.includes(`${PRESENT}: ${v.path}`) && v.last.text.includes("메모: 설치 확인하고 이어서") && v.sent === 1),
      t("등록 응답이 직접 완료 때 끝내는 길(`wait_done`)을 알리고, 목록에 정규화한 경로가 있다", "basic", (v) => v.note.includes("wait_done: true") && v.listed),
      t("★이미 있는 경로·상대 경로·반복 예약·omit·!say·매니저 턴·전용 세션·같은 대기 → 이유를 말하고 행을 만들지 않는다", "refuse", (v) =>
        eq(v, { cron: "wait_path_not_allowed", relative: "invalid_wait_path", exists: "already_exists", omit: "wait_path_not_allowed", say: "wait_path_not_allowed", manager: "no_conversation", own: "no_conversation", dup: ["already_waiting", true], rows: 0 })),
      d["error"] === undefined && d["locked"] === undefined
        ? skip("★볼 수 없는 경로 → 이유를 말하고 행을 만들지 않는다", "이 환경은 폴더 권한으로 경로를 가릴 수 없다(윈도우·root)")
        : t("★볼 수 없는 경로 → 이유를 말하고 행을 만들지 않는다", "locked", (v) => eq(v, { error: "cannot_check", rows: 0 })),
      t("사용자가 먼저 끝났다고 하면 `wait_done` 이 그 대기를 끝낸다", "doneOk", (v) => v.ok === true && d.doneGone === true),
      ...(["delete", "disable", "wait_done"] as const).map((k) => t(`★줄에서 기다리는 사이 ${k} → 모델 0회 · 다시 안 돎`, `queue:${k}`, (v) => eq(v.queued, [1, 0]) && v.total === 0)),
      t("★줄에서 기다리는 사이 경로가 사라짐 → 모델 0회 · 기록 없이 계속 기다리다 다시 생기면 1회", "queue:vanish", (v) => eq(v.queued, [1, 0]) && v.row.on === true && v.row.status === null && v.row.at === null && v.total === 1),
      t("★시한 전엔 0회, 시한에 «확인되지 않음» 으로 한 번만 · 그 뒤 생겨도 다시 안 돎", "deadline", (v) => v.early === 0 && v.total === 1 && v.text.includes(UNSEEN) && !v.text.includes(PRESENT)),
      t("감지와 시한이 겹쳐도 1회", "overlap", (v) => eq(v.n, [1, 1]) && v.gone),
      t("★★시작을 못 적으면 모델 0회 · 성공으로 정산하지 않고 이유와 함께 꺼 둔다", "startFails", (v) => eq(v.n, [1, 0]) && failed(v.row)),
      t("시한에 시작도 실패도 못 적으면 모델 0회 · 켜진 채 남아 풀리면 한 번 안내한다", "writeBlocked", (v) => eq(v.blocked, { turns: 0, on: true }) && v.total === 1 && v.gone),
      t("★결과만 못 적어도 다시 돌지 않는다(시작 기록이 이미 껐다)", "resultFails", (v) => v.total === 1 && v.row.on === false),
      ...([["delivery", 1, "답 전달 실패"], ["turn-failed", 1, "이어가던 턴의 실패(한도 등)"], ["archived", 0, "대화 보관"]] as const).map(([k, n, name]) =>
        t(`★${name} → 실패로 남기고 다시 돌리지 않는다`, `fail:${k}`, (v) => v.total === n && failed(v.row) && v.enable === "wait_started" && v.external === false && v.again === (k === "archived" ? "not_this_conversation" : "already_started"))),
      t("★한도 재개 저장소가 오류여도 대기의 시한은 그대로고 바로 돈다 · 보통 타이머는 종전대로 미뤄진다", "limitStore", (v) => eq(v, { waitTurns: 1, same: true, plainTurns: 0 })),
      t("★다른 대화·매니저의 `wait_done`, 보통 타이머의 `wait_done`, 대기의 수정·이동·지금 실행은 거절하고 행을 바꾸지 않는다", "bounds", (v) =>
        eq(v.guards, { other: "not_this_conversation", manager: "not_this_conversation", plain: "not_a_wait", plainKept: true, prompt: "wait_fixed", move: "wait_fixed", enabled: "wait_fixed", omit: "wait_fixed", run: "wait_fixed", untouched: true })),
      t("★이미 이어 가는 중이면 `already_started` · 다시 켤 수 없음 · 패널엔 기다릴 때만 보인다 · 시작 전에 끈 것은 켤 수 있다", "bounds", (v) =>
        v.shownWaiting && eq(v.started, { done: "already_started", block: "wait_started", shown: false }) && v.total === 1 && v.reenable === null),
      t("시작 기록은 대기 한 건에 한 번 — 두 번째와 보통 타이머는 던지고 행을 바꾸지 않는다", "startOnce", (v) => eq(v, [false, true, true, true])),
      t("이어 가는 중에 플러그인만 다시 시작 → 끊김으로 적지 않고 그 한 번으로 끝난다", "pluginRestart", (v) => eq(v, { during: null, total: 1 })),
      t("★★이어 가는 턴 끝에 끼워 넣은 사용자 말은 사용자의 턴으로 한 번 처리된다 · 대기는 다시 안 돌고 성공으로 끝난다", "steered:wait", (v) =>
        eq(v, { turns: [["메모: 이어서 할 일", "schedule"], ["잠깐, 이것도 봐 줘", null]], sent: 2, row: null })),
      t("보통 타이머 턴의 끼워 넣은 말도 사용자의 턴으로 한 번 처리된다", "steered:plain", (v) =>
        eq(v, { turns: [["p", "schedule"], ["잠깐, 이것도 봐 줘", null]], sent: 2, row: null })),
      t("켜진 대기가 남지 않는다", "leftovers", (v) => v === 0),
      // 재시작
      ...([["queued", "줄에서 기다리다 죽음"], ["created-off", "꺼진 동안 경로가 생김"]] as const).map(([k, name]) =>
        t(`★${name} → 부팅 뒤 1회, 다음 부팅엔 0회`, k, ([a, b, c]) => a.turns === 0 && b.turns === 1 && b.text.includes(PRESENT) && b.row === null && c.turns === 0)),
      t("★★이어가던 중 죽음 → 다시 돌지 않고 «끊김» 실패로 한 번 적는다 · 둘째 부팅에도 그대로", "started", ([a, b, c]) =>
        a.turns === 1 && a.row.on === false && a.row.status === null && b.turns === 0 && failed(b.row) && /이어가던 중|partway/.test(b.row.err) && c.turns === 0 && eq(b.row, c.row)),
      t("성공했는데 지우기만 못 함 → 부팅이 지우기만 한다", "done", ([a, b]) => a.turns === 1 && a.row.status === "ok" && a.row.on === false && b.turns === 0 && b.row === null),
      t("실패로 남은 대기 → 두 번 부팅해도 이유·시각 그대로", "failed", ([a, b, c]) => a.turns === 1 && failed(a.row) && eq(a.row, b.row) && eq(b.row, c.row) && b.turns + c.turns === 0),
      t("꺼진 동안 시한이 지남 → 24시간 안은 늦게 한 번 «확인되지 않음»", "late", ([, b, c]) => b.turns === 1 && b.text.includes(UNSEEN) && b.row === null && c.turns === 0),
      ...([["too-late", ""], ["too-late-db", " · 부팅이 그 실패를 못 적었다가 풀려도"]] as const).map(([k, name]) =>
        t(`★24시간을 넘겼으면 경로가 있어도 울리지 않고 그 이유로 실패를 남긴다${name}`, k, ([, b, c]) => b.turns === 0 && failed(b.row) && /24시간|24 hours/.test(b.row.err) && c.turns === 0 && eq(b.row, c.row))),
      // 문구
      assert("★대기 문구 — 새 승인이 아님 · 이미 했으면 안 함 · 실제 준비 확인 · 불확실하면 버튼 한 번 · 다시 걸지 않음 · 타이머 문구는 없다",
        ["새 승인도 아니다", "이미 이어 했거나", "실제로 쓸 수 있는지 확인", "이미 승인받은 일까지만", "prompt_options", "다시 걸지 마라"].every((s) => line.includes(s)) && !line.includes("그 타이머의 지시다") && !line.includes("다시 걸어라"), line),
      assert("보통 타이머·정기 스케줄 문구는 바이트까지 그대로",
        triggerRunLine({ kind: "schedule", id: 7, once: true }) ===
          "- 이 턴은 등록된 **타이머(#7)의 실행**이다 — 지시문은 그 타이머의 지시다. 이 타이머는 한 번 울리고 지워진다.\n  확인할 일이 아직 안 끝났으면(진행 중·대기) 필요한 만큼 뒤에 `add_schedule`(trigger_type `once`)로 다음 타이머를 다시 걸어라. 끝났으면 걸지 마라." &&
        triggerRunLine({ kind: "schedule", id: 7 }) === "- 이 턴은 등록된 **정기 스케줄(#7)의 실행**이다 — 지시문은 그 스케줄의 지시다.", [triggerRunLine({ kind: "schedule", id: 7, once: true }), triggerRunLine({ kind: "schedule", id: 7 })]),
      assert("배선 — 진입점의 한도 재개 분기도 대기를 뺀다(자식의 대역과 같은 줄)", idx.includes(`if (m.triggerRun?.kind === "schedule" && m.triggerRun.wait !== true) {`), idx.split("\n").filter((l) => l.includes("m.triggerRun?.kind"))),
    ];
  },
};
