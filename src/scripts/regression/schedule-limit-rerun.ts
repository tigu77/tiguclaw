/**
 * 회귀: **한도로 실패한 전용 세션 스케줄 회차를 다시 실행한다 · 실행기의 DB 오류가 데몬을 죽이지 않는다**
 * (2026-12-26, 설계 docs/decisions/2026-12-26-schedule-limit-rerun-design.md).
 *
 * 신고: 매일 02:00 전용 세션 스케줄이 모든 모델 한도로 실패하고 그날 회차가 그대로 빠졌다(대화 안 스케줄은 이어졌다).
 * 등급: **동작**(자식 `_schedule-limit-rerun-child.ts` — 진짜 플러그인·실행기·저장소·도구·자가 점검. 모델·배달만 모의, 시계는 주입).
 */
import { mkdtempSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../../core/outbound-sanitize.js";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck, type SpawnResult } from "./_framework.js";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "_schedule-limit-rerun-child.ts");
const RESTART_CHILD = path.join(path.dirname(CHILD), "_timer-restart-child.ts");
const ORDERS = ["before", "window", "running-ok", "running-fail", "done", "run-now", "second-fails", "paused", "skipped", "accept-fails", "accept-fails-both", "off-running", "off-running-fail", "off-queued", "moved-twice", "moved-twice-fail", "moved-twice-db"] as const;
type Life = Record<string, unknown> & { runs: number; sent: string[]; row: unknown };
/** 재시작 순서를 한 번에 몇 개씩 돌리나 — 근거는 docs/decisions/2026-12-29-regression-infra-first.md. 순서 **안**의 경합은 그대로다. */
const RESTARTS_AT_ONCE = 4;
/** 재시작 자식이 언제나 내는 칸(`finish`) — 하나라도 없으면 불완전한 결과다. */
const LIFE = ["runs", "sent", "row", "err"];
/**
 * 자식의 마지막 JSON 줄. 시한 초과·비정상 종료·불완전한 결과는 결과 줄이 있어도 실패이고, 어디서 어떻게 멈췄는지 함께 던진다.
 * 정상이면 같은 정보를 `child` 칸에 붙인다 — 결과는 왔는데 단언이 실패했을 때도 두 단계의 상태가 실제 값에 남는다.
 */
const readChild = (where: string, need: readonly string[], r: SpawnResult, ms: number): Record<string, unknown> => {
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  let value: Record<string, unknown> | undefined;
  try { value = line === undefined ? undefined : JSON.parse(line) as Record<string, unknown>; } catch { /* 잘린 줄 — 아래에서 실패 */ }
  // 표식(이름과 숫자)만 도려내고, 남은 글은 이어진 채로 통째로 가린 뒤 자른다 — 줄이나 경계에 걸친 비밀값도 안 나간다.
  const mark = /^@stage ([가-힣 ]+ \+\d+ms)/gm;
  const stage = [...r.err.matchAll(mark)].pop()?.[1] ?? "표식 없음";
  const state = `경과 ${Math.round(ms)}ms · 마지막 단계 ${stage} · 종료 ${r.timedOut ? "시한 뒤 강제 종료 요청" : `코드 ${r.code} 신호 ${r.signal}`}`;
  const whole = value !== undefined && need.every((k) => k in value);
  if (!r.timedOut && r.error === undefined && r.code === 0 && whole) return { ...value, child: state };
  const why = r.timedOut ? "timeout" : r.error !== undefined ? `기동 오류 ${r.error}` : r.code !== 0 ? "비정상 종료" : "결과 없음·불완전";
  const tail = redactSecrets(r.err.replace(mark, "")).replace(/\s+/g, " ").trim().slice(-300);
  throw new Error(`${where}: ${why} · ${state} · 오류 끝: ${tail || "(없음)"}`);
};
/** 실패해야 할 결과 다섯을 `readChild` 에 넣는다 — 앞 셋은 온전한 결과 줄까지 냈다. */
const refused = (): string[] => {
  const token = "abcdefghijklmnopqrstuvwxyz012345";
  // 끝 300자의 경계에 걸친 토큰(앞 표식 줄에서 이어짐) · 다음 줄이 표식인 `Bearer` · 표식 줄에 섞인 토큰.
  const err = `@stage 본문 시작 +1ms authorization: Bearer\n${token} ${"x".repeat(208)} authorization: Bearer\n@stage 저장소 준비 +9ms authorization: Bearer ${token}\n`;
  const base: SpawnResult = { out: '{"runs":1,"sent":[],"row":null,"err":null}\n', err, timedOut: false, code: 0, signal: null };
  return [{ timedOut: true, code: null }, { code: 1 }, { code: null, signal: "SIGKILL" as const }, { out: '{"runs":1' }, { out: "{}\n" }].map((x) => {
    try { return `통과함 ${JSON.stringify(readChild("합성/run", LIFE, { ...base, ...x }, 1234))}`; } catch (e) { return (e as Error).message; }
  });
};
const runChild = async (where: string, need: readonly string[], ms: number, argv: string[]): Promise<Record<string, unknown>> => {
  const t0 = performance.now();
  const r = await spawnWithin(ms, where, ["--import", "tsx", ...argv], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  return readChild(where, need, r, performance.now() - t0);
};
/** 한 프로세스를 그 순서에서 죽이고 같은 홈으로 다시 띄운다 → [죽기 전, 재시작 뒤]. */
const dieAndBoot = async (order: string): Promise<[Life, Life]> => {
  const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "timer-restart-"));
  const one = async (phase: string): Promise<Life> => await runChild(`${order}/${phase}`, LIFE, 30_000, [RESTART_CHILD, order, phase, home]) as Life;
  return [await one("run"), await one("boot")];
};
/** 자가 점검이 실패 사유를 자르는 길이(`health-sweep.ts`). */
const SWEEP_CUT = 90;

export const check: RegressionCheck = {
  name: "schedule-limit-rerun",
  guards: "전용 세션 스케줄이 한도로 실패하면 그 회차가 말없이 빠지던 것 · 예약을 받을 때 DB 읽기가 실패하면 데몬이 재시작되던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    let d: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    try { d = await runChild("본 자식", ["leaked"], 90_000, [CHILD]); } catch (e) { return [assert("자식이 결과를 낸다", false, String(e))]; }
    const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
    const t = (name: string, key: string, ok: (v: any) => boolean): Assertion => { // eslint-disable-line @typescript-eslint/no-explicit-any
      let pass = false;
      try { pass = ok(d[key]); } catch { /* 결과 모양이 다르면 실패 */ }
      return assert(name, pass, d[key]);
    };
    const left = [...ORDERS];
    await Promise.all(Array.from({ length: RESTARTS_AT_ONCE }, async () => {
      for (let o = left.shift(); o !== undefined; o = left.shift()) d[`restart:${o}`] = await dieAndBoot(o).catch((e: unknown) => String(e));
    }));
    const NO = "다시 실행하지 않음";
    const bad = refused();
    return [
      assert("★자식이 시한을 넘기거나 비정상 종료하거나 결과가 불완전하면 결과 줄이 있어도 실패다 — 순서·단계·경과·종료 상태가 남고 비밀값은 가린다",
        ["timeout", "코드 1 ", "신호 SIGKILL", "불완전", "불완전"].every((s, i) => bad[i]!.startsWith("합성/run: ") && bad[i]!.includes(s) && bad[i]!.includes("경과 1234ms") && bad[i]!.includes("저장소 준비 +9ms")) && !/abcdefgh|012345/.test(bad.join()), bad),
      t("★★A 한도 실패 → 해제 시각 + 2분에 **정확히 한 번** 다시 실행 · 그 전엔 안 돎 · 그사이 바꾼 지시·목적지로 돎 · 성공하면 칸이 빈다", "once", (v) =>
        v.gapMin === 302 && v.status === "error" && v.raw && v.early === 1 && v.total === 2 && v.text === "바꾼 지시" && v.to.length === 1 && v.to[0].to === "d" && eq(v.after, [null, "ok"])),
      t("★A 안내 — 자가 점검·실패 이벤트가 «언제 다시 실행» 을 말하고 잘리지 않는다 · `willRetry` 는 거짓(참이면 자가 점검이 침묵) · 목록에 `rerun_at`", "once", (v) =>
        v.sweep.length === 1 && v.sweep[0].includes("사용량 한도") && v.sweep[0].endsWith("다시 실행합니다") && v.ev.error.endsWith("다시 실행합니다") && v.ev.willRetry === false && v.listed),
      ...([["partial", "일부를 실행", "도구 실행 뒤 멈춤"], ["next", "다음 정기 실행이 먼저", "다음 정기 실행이 먼저"], ["ended", "종료 시각이 먼저", "종료 시각이 먼저"], ["off", "꺼져 있습니다", "설정 꺼짐"]] as const).map(([k, why, name]) =>
        t(`★A 다시 실행하지 않음 — ${name}: 걸지 않고 이유가 기록·이벤트·자가 점검에 그대로 나온다`, "why", (v) =>
          v[k].rerunAt === null && v[k].err.includes(NO) && v[k].err.includes(why) && v[k].ev === v[k].err && v[k].sweep.includes(v[k].err))),
      t("A 한도가 아닌 실패는 종전 그대로(걸지 않음 · 원문)", "why", (v) => eq(v.plain, [null, "runClaude: 합성 실패"])),
      t("★A 다시 한도 → 새 해제 시각으로(9시간 + 2분) · 지난 해제 시각이면 지금 + 2분 — 즉시 되풀이하지 않는다 · 네 번째 성공으로 끝", "again", (v) =>
        v.second === 542 && v.held === 2 && v.third >= 110 && v.third <= 121 && v.held3 === 3 && v.total === 4 && v.left === null),
      t("★A 대기 중 끔·껐다 켬·시각·시간대·종류·`move_here`·삭제 → 취소(다시 안 돎 · 알림 0) · 지시문·이름·이력 정책과 **같은 값**의 시각 → 유지(한 번 돎)", "cancel", (v) =>
        eq(v.slots, { disable: false, offOn: false, cron: false, tz: false, reboot: false, move: false, delete: "gone", keep: true }) && v.moved === "dashboard:regr-rerun" &&
        eq(v.runs, { disable: 1, offOn: 1, cron: 1, tz: 1, reboot: 1, move: 1, delete: 1, keep: 2 }) && v.noise === 0),
      t("★A 재시작 — 대기가 남고, 시각이 되면 한 번 · 꺼진 사이 다시 실행과 정기 시각이 모두 지났으면 «놓친 실행» 보충 **한 번뿐**", "restart", (v) =>
        eq(v.held, [1, true]) && v.one === 2 && v.both.length === 1 && v.both[0].late === true && v.slotLeft === null),
      t("★A 기다리는 사이 24시간 넘게 지남·종료 시각 지남(자동 만료 뒤에도)·설정 꺼짐 → 돌지 않고 이유를 알린다", "wait", (v) =>
        v.stale[0] === 0 && v.stale[1] === null && v.stale[2].includes("24시간") && v.stale[3] === v.stale[2] &&
        v.ended[0] === 0 && v.ended[1] === null && v.ended[2] === false && v.ended[3].includes("종료 시각") &&
        v.off[0] === 0 && v.off[1] === null && v.off[2].includes("꺼져 있습니다") && v.off[3] === 0),
      t("A 꺼진 행에 남은 칸은 조용히 비운다 · 잠자기 뒤 정기 시각도 지났으면 정기 실행에 맡긴다(박동은 안 돌리고 칸은 남는다)", "wait", (v) => eq(v.extended, [0, null, null]) && eq(v.sleep, [0, true])),
      t("★★A 대기 중 `!say` 로 바꾸면 **한 번만** 보낸다(칸이 안 비면 박동마다 발송) · 빈 문구도 칸이 빈다", "say", (v) => v.sent === 1 && eq(v.left, [null, null])),
      t("★A 지금 실행이 먼저 성공하면 다시 안 돎 · `/stop` 한 회차는 다시 안 돎 · 도는 사이 끈 스케줄엔 안 건다 · 전달 재전송 성공이 다시 실행을 지우지 않는다", "others", (v) =>
        v.started === true && eq(v.manual, [2, null]) && eq(v.stop, [2, null]) && eq(v.offDuring, [1, null]) && eq(v.retry, ["ok", true])),
      t("★A reboot 도 같은 규칙 · 한 번 타이머는 꺼지지 않고 새 시각에 다시 울려 끝나면 지워진다 · 같은 해제 시각으로 두 번 실패해도 켜진 채 · 다시 안 돌 타이머는 종전대로 꺼 둔다", "kinds", (v) =>
        eq(v.boot, [true, 2, null, true]) && eq(v.midState, [true, true, true]) && eq(v.timer, [2, true]) && eq(v.same, [2, true, true, true]) && eq(v.no, [false, null, "error"])),
      t("★A 다시 실행을 기다리는 타이머도 설정을 끄면 돌지 않고 이유를 남기며 꺼진다", "kinds", (v) => v.timerOff[0] === 1 && v.timerOff[1] === false && v.timerOff[2] === null && v.timerOff[3].includes("꺼져 있습니다")),
      t("★A 서머타임이 끝나 겹치는 한 시간 — 지난 시각을 «다음 정기 실행» 으로 보고 버리지 않는다(실제 다음은 이튿날)", "dst", (v) => v.set === null && v.due === null && v.next === "2026-11-02T06:30:00.000Z"),
      t(`A «${NO} — 이유» 는 두 언어 모두 자가 점검이 자르는 ${SWEEP_CUT}자 안이다`, "text", (v) => Object.keys(v).length === 10 && Object.values(v).every((n) => (n as number) <= SWEEP_CUT)),
      t("★★B 수락 단계의 DB 읽기 실패 → 그 회차만 실패로 남고(스케줄은 켜진 채) 알림이 나가며 다음 회차는 정상", "dbAccept", (v) =>
        v.broke === 1 && v.first[0] === "error" && v.first[1].includes("합성 DB 읽기 실패") && v.first[2] === true && v.ev === "합성 DB 읽기 실패" && eq(v.next, [1, "ok"])),
      t("★B 크론에서 같은 일 — 시계가 살아 다음 틱에 돈다", "dbCron", (v) => v.broke === 1 && v.err === "error" && v.ran === true),
      t("★B 본문의 읽기 실패(`run_schedule` 처럼 본문을 기다리지 않는 호출)도 실패로 남는다 · 기록까지 실패해도 겹침 표시가 안 남아 다음 회차가 돈다", "dbBody", (v) =>
        v.outcome === "started" && v.broke === 1 && eq(v.body, ["error", 0]) && v.broke2 && eq(v.next, [1, "ok"])),
      t("★B 타이머 울림 콜백의 읽기 실패 → 타이머를 잃지 않고 다시 건다 · 수락 실패는 다른 실패처럼 꺼 둔다", "dbTimer", (v) => v.broke === 1 && v.armed === true && v.enabled === true && eq(v.accept, [false, "error"])),
      t("★B 성공을 적은 뒤의 읽기 실패는 결과를 실패로 덮지 않는다(거짓 알림 0)", "dbSettle", (v) => v.okBroke === 1 && eq(v.okState, ["ok", 0])),
      t("★A·B 다시 실행을 건 타이머를 다시 걸다 읽기가 실패해도(실행기·스케줄러 두 자리) 박동이 회수해 울린다 — 재시작을 기다리지 않는다", "dbSettle", (v) => eq(v.rearm, [[1, false, 2, true], [1, false, 2, true]])),
      t("★A 다시 실행을 기다리는 타이머를 옮기면 전용 세션에선 안 돌고 새 자리에서 한 번 · 설정을 끄면 옮긴 뒤에도 안 돈다", "timerMove", (v) => eq(v, [[true, ["전용", "새 자리"], "gone"], [true, ["전용"], false]])),
      t("★A·B 다시 실행을 포기한 타이머는 그 직후 DB 읽기가 실패해도 꺼진 채다(되살아나지 않음)", "dbDrop", (v) => eq(v, [1, false, null, false])),
      t("★B 결과를 적고 정산만 못 한 타이머는 재시작 때 다시 울리지 않고 정산된다(성공 = 지움 · 실패 = 꺼 둠) · 못 울린 타이머와 대화의 타이머(한도 이어가기의 다음 묶음)는 종전대로 울린다", "dbSettled", (v) =>
        v.broke === 1 && v.left === false && eq(v.ok, [1, true]) && eq(v.bad, [0, false]) && v.never === 1 && v.chat === 1),
      t("★A 다시 실행이 줄에서 기다리는 사이 시각 변경·옮기기 → 모델을 부르지 않는다 · 그대로면 한 번(대조)", "queued", (v) => eq(v, { cron: 0, move: 0, keep: 1 })),
      t("★A 앞 전달의 재전송 성공이 다시 실행을 기다리는 타이머를 지우지 않는다 · 꺼진 타이머는 종전대로 지운다(대조)", "retryTimer", (v) => v.offAfterFail === false && eq(v.kept, [true, true]) && v.control === true),
      t("★A·B 다시 실행할 `!say` 의 칸을 못 비우는 동안(쓰기 실패)엔 한 번도 보내지 않고, 풀리면 한 번 보낸다", "dbSay", (v) => v.broke && v.during === 0 && v.after === 1),
      t("B 전달 재전송의 기록 실패도 지나간다", "dbRetry", (v) => v.broke === 1),
      t("★★재시작 누락 0 — 앞 회차의 재전송이 울릴 시각 **전**에 끝난 뒤 죽으면 다시 켠 회차가 재시작 뒤 한 번 울린다", "restart:before", ([a, b]) =>
        a.on && a.early && eq(a.sent, ["답1"]) && eq(a.row, [true, "ok"]) && b.runs === 1 && b.row === null),
      t("★★재시작 누락 0 — 재전송 기록이 울릴 시각 **뒤**, 새 회차 시작 전에 적히고 죽어도 한 번 울린다", "restart:window", ([a, b]) => a.late && a.runs === 1 && eq(a.row, [true, "ok"]) && b.runs === 1 && b.row === null),
      ...([["running-ok", "성공"], ["running-fail", "실패"]] as const).map(([k, name]) =>
        t(`★★재시작 누락 0 — 새 회차가 **도는 사이** 앞 회차의 재전송이 ${name}하고 죽으면 그 회차가 재시작 뒤 한 번 돈다`, `restart:${k}`, ([a, b]) =>
          a.on && a.runs === 2 && a.row[0] === true && b.runs === 1 && eq(b.sent, ["재시작 뒤"]) && b.row === null)),
      t("★★재시작 중복 0 — 새 회차가 끝났는데 지우기만 못 했고 그 뒤 재전송이 끝나도, 재시작이 다시 돌리지 않고 지우기를 마친다", "restart:done", ([a, b]) =>
        eq(a.sent, ["답2", "답1"]) && eq(a.row, [false, "ok"]) && b.runs === 0 && b.row === null),
      t("★★재시작 중복 0 — 울릴 시각 전에 «지금 실행» 으로 끝낸 타이머는 지우기를 못 했어도 제 시각에 또 돌지 않고 재시작이 지운다", "restart:run-now", ([a, b]) => eq(a.sent, ["답1"]) && eq(a.row, [false, "ok"]) && b.runs === 0 && b.row === null),
      t("★★새 회차도 전달에 실패했으면 앞 회차 재전송 성공이 그 행과 재전송을 지우지 않는다 — 두 답이 모두 나간다", "restart:second-fails", ([a]) => eq(a.sent, ["답1", "답2"]) && eq(a.kept, [false, "error"])),
      ...([["accept-fails", "성공", ["답1"]], ["accept-fails-both", "실패", []]] as const).map(([k, name, out]) => t(`★새 회차가 수락 단계의 DB 오류로 실패했으면 앞 회차 재전송의 ${name} 기록이 그 실패를 덮거나 지우지 않는다`, `restart:${k}`, ([a, b]) => eq(a.sent, out) && eq(a.row, [false, "error"]) && a.err.includes("합성 DB 읽기 실패") && b.runs === 0)),
      t("★새 회차가 줄에서 꺼져 돌지 않았으면 앞 회차 재전송이 종전대로 정산한다(성공 = 지움 · 거짓 실패 0)", "restart:skipped", ([a]) => a.runs === 1 && eq(a.sent, ["답1"]) && a.row === null),
      t("★★새 회차가 **도는 사이** 끄고 앞 회차 재전송이 성공해도 행이 남아, 새 회차의 답이 전달 실패 뒤 재전송으로 나간다", "restart:off-running", ([a]) =>
        a.on && a.runs === 2 && eq(a.kept, [false, "ok"]) && eq(a.sent, ["답1", "답2"]) && a.row === null),
      t("★★같은 순서에서 새 회차의 실행이 실패하면 그 실패가 기록에 남는다 · 재시작이 지우지도 울리지도 않는다", "restart:off-running-fail", ([a, b]) =>
        a.runs === 2 && eq(a.sent, ["답1"]) && eq(a.row, [false, "error"]) && a.err.includes("합성 둘째 실행 실패") && b.runs === 0 && eq(b.row, [false, "error"])),
      t("새 회차가 줄에서 기다리는 사이 끄고 재전송이 성공했으면 새 회차는 돌지 않고(끄기 = 취소) 거짓 실패가 없다", "restart:off-queued", ([a, b]) => a.runs === 1 && eq(a.sent, ["답1"]) && eq(a.row, [false, "ok"]) && b.runs === 0),
      ...([["moved-twice", "성공", ["답1"]], ["moved-twice-fail", "실패", []], ["moved-twice-db", "성공 · 기록 직후 DB 오류", ["답1"]]] as const).map(([k, name, out]) => t(`★★새 회차가 두 번 옮겨져 건너뛰었으면 앞 회차 재전송(${name})이 그 실패 기록을 덮거나 지우지 않고, 재시작 뒤에도 다시 돌지 않는다`, `restart:${k}`, ([a, b]) =>
        eq(a.moves, [true, true, true]) && a.started && a.runs === 1 && eq(a.sent, out) && eq(a.row, [false, "error"]) && typeof a.skipped === "string" && a.err === a.skipped && b.runs === 0)),
      t("재전송 성공 뒤 사람이 끈 타이머는 재시작이 지우지도 울리지도 않는다", "restart:paused", ([a, b]) => eq(a.row, [false, "ok"]) && b.runs === 0 && eq(b.row, [false, "ok"])),
      t("★★B 위 모든 경우에 새어 나온 예외·거절 0 — 하나라도 있으면 데몬이 종료된다", "leaked", (v) => eq(v, [])),
    ];
  },
};
