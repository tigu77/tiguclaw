/**
 * 회귀: **한도 해제 시각이 서로 다른 일이 한 대화에 섞일 때** (2026-12-21 #67 — docs/decisions/2026-10-22-limit-auto-resume-design.md «섞인 해제 시각»).
 *
 * 사고: 12/19 frontier-gpt 검토가 멈춰 재개가 12/23 19:53 으로 잡힌 대화에서, 12/20 01:24 다른 작업이 Claude 한도로 멈췄다(해제 01:30 → 단독이면 01:32 재개).
 *  세션당 타이머 하나에 합칠 때 늦은 쪽(max)을 택해 01:32 일이 3.8일 뒤로 밀렸다. 고침 = 타이머는 하나 그대로, **항목마다 자기 시각**을 갖고
 *  가장 이른 묶음만 깨운다 — 남은 것은 같은 행을 다음 시각으로 다시 건다. 지키는 것:
 *  U 묶음 폭(2분) 안이면 한 묶음(늦은 쪽) · 밖이면 따로 · 몇 개든 꼬리 묶음 없음(R20) · 어느 항목도 자기 시각보다 일찍 안 깨움 · 안내 줄
 *  F1/F2 긴 대기·짧은 대기 등록 순서 무관 — 짧은 것만 제때(그 글에 긴 것 없음) · 긴 것은 자기 시각에 남음(행 유지·정산 0) · 각 한 번
 *  F3 같은 시각은 한 턴 · F4 재개 턴 도중 재시작(맡은 것은 되돌리지 않음 — R20) · F5 `/stop`·패널 삭제 · F6 옛 형식(시각 없는 항목) · F7 사람 메시지 없이 독립 A·B·C 전달 뒤 처음 한도의 D·같은 시각 D짝도 제 시각에 전달(대기 빔·늦은 예약 남음) ·
 *  F8 재개 턴 자신이 다섯 번 연속 다시 한도여도 매번 다시 걸고 여섯 번째에 전달(횟수 제한 없음 — R24) ·
 *  F8b 한도 아닌 실패 · F10 재전달 상태·작업 통지의 시각 · F11 둘 다 지난 시각
 *  R1 부팅 — 오래 지난 묶음이 아직 안 온 묶음까지 끄지 않음(당긴 항목에 «미룸» 오안내 없음) · R2 묶음 사슬 없음 ·
 *  R4 `move_here`(진짜 도구) — 상태가 행과 함께 옮겨 감 · 옛 대화의 새 실패는 새 고리 · R4c 옮겨 온 타이머의 `/stop` · R4d 옮겨 온 재개 턴의 재한도 ·
 *  R4f 옮겨 나간 뒤 옛 대화의 새 실패 · R5 행·상태 한 트랜잭션 ·
 *  R6 넘겨받기를 못 적으면 그 차례는 돌지 않는다(fail-closed — 연속 실패·재시작·다음 실패·미뤄진 행 시각·사용자 글 변경·`/stop`·패널 삭제·한 묶음·일반 타이머·미루기 실패) ·
 *  R8 `move_here` 소유 — 목적 대화의 다른 실패·연쇄 이동·목적 대화의 기존 재개(거절)·도는 재개 턴 중 이동·지움/끔·글 변경·부팅의 옛 행 ·
 *  R9 꺼 둔 재개 행의 상태가 덮여도 늦은 묶음 보존(새 실패·`move_here`) · R9b 미룬 시각 = 정산 기준(같은 ms)이어도 안 돈 차례를 성공 정산하지 않음 ·
 *  K1 떼어 낼 때 사용자가 고친 글 보존(K1v `!say` 엔 덧붙이지 않음) · K2 도는 재개 턴 중 끈 행의 늦은 묶음(꺼진 채 보존) · K3 «지금 실행» 뒤 같은 해제 시각 재한도(K3b 다른 작업) ·
 *  K4 부팅 0단계의 연쇄·맞바꿈 · 부팅 당김의 고친 글 보존 · K3c 묶음 하나의 «지금 실행» 재한도(제자리 다시 걸기)
 *  AS 시각 우선(아스트라 — 대표 순서로 끝까지 돌리기·연기·지난 해제) ·
 *  R14 사용자 연기 = 항목 하한(연기 시각 이하 전부 · 재배치마다 · 2분 이하) · 정산 기준 = 넘겨받은 순간의 행 시각 · R15~R17 정산 기준 회피
 *  (R24 2026-12-22 정태님 «3회 제한은 없애고 중복·무한 반복 방지는 유지해»: 세션·작업 어느 쪽에도 횟수 상한 없음. 꼬리 묶음·나중 깨움에 넣기도 없다)
 *
 * 등급: **동작**(자식 `_limit-resume-mixed-times-child.ts` — 진짜 재개 모듈·작업 레지스트리·스케줄러 플러그인·실행기·저장소).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "_limit-resume-mixed-times-child.ts");
type J = Record<string, Record<string, unknown>>;
const DAY_MIN = 24 * 60;

export const check: RegressionCheck = {
  name: "limit-resume-mixed-times",
  guards: "한 대화에 해제 시각이 다른 한도 실패가 섞이면 몇 분 뒤 풀릴 일이 며칠 뒤 풀릴 일에 묶여 밀리던 것(#67) — 항목별 시각·가장 이른 묶음만·남은 것 보존",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const r = await spawnWithin(120_000, "limit-resume-mixed-times", ["--import", "tsx", CHILD], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
    if (r.timedOut || line === undefined) return [assert("자식이 결과를 낸다", false, r.timedOut ? "timeout" : r.err.slice(-600))];
    const d = JSON.parse(line) as J;
    if (process.env.LR67_DUMP === "1") console.log(JSON.stringify(d, null, 1));
    const show = (k: string): string => JSON.stringify(d[k]).slice(0, 600);
    const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
    const u = d.unit as Record<string, unknown>;
    const out: Assertion[] = [];
    out.push(assert("U★순수 — 첫 항목은 자기 시각 · 폭 끝(같음 포함) 늦은 쪽이면 묶음 전체를 늦은 쪽으로 · 폭 안 이른 쪽이면 묶음 시각 = 가장 늦은 자기 시각 · 폭 밖은 따로",
      eq(u.first, { wakeAt: 0, items: [0] }) && eq(u.joinLater, { wakeAt: 120_000, items: [120_000, 120_000] }) && eq(u.joinEarlier, { wakeAt: 0, items: [0, 0] }) &&
        eq(u.apart, { wakeAt: 120_001, items: [0, 120_001] }), show("unit")));
    out.push(assert("U★R20 — 서로 먼 넷은 몇 개든 각자 자기 시각(옛 상한 꼬리 묶음 없음 · 0·1·2·3일) · 사용자 연기 하한 지킴(5일) · 정산 기준과 같으면 +1ms · 넣는 항목의 옛 연기는 버림 · 지난 대기는 «지금»",
      eq(u.four, { wakeAt: 3 * 86_400_000, items: [0, 1, 2, 3] }) && eq(u.held, [5, 1]) && u.avoided === 1 && u.stripHold === null && eq(u.past, [0, 1]), show("unit")));
    out.push(assert("U★불변 — 어느 경우도 새 항목을 자기 시각보다 일찍 깨우지 않고 · 항목을 버리지 않고 · 결과는 항목·깨움뿐(횟수·미룸 칸 없음)",
      u.neverEarly === true && u.neverDrop === true && u.noKeys === true, show("unit")));
    out.push(assert("U 안내 줄 — 걸었으면 실제 깨우는 시각 한 줄",
      eq(d.noteLine, { armed: true }), show("noteLine")));
    for (const k of ["longFirst", "shortFirst"] as const) {
      const v = d[k] as Record<string, unknown>;
      const b = v.before as Record<string, unknown>;
      const a1 = v.after1 as Record<string, unknown>;
      const a2 = v.after2 as Record<string, unknown>;
      const label = k === "longFirst" ? "긴 대기 먼저(#67 순서)" : "짧은 대기 먼저";
      out.push(assert(`F★${label} — 타이머 1 · 행 시각 = 짧은 쪽(6분 + 2분) · 짧은 항목 안내도 8분(시각 한 줄) · 글엔 짧은 것만 · 긴 것은 자기 시각(4일 + 2분)에 대기`,
        b.timers === 1 && b.runAtMin === 8 && b.shortNoteMin === 8 && b.shortLineIsAt === true && b.promptShort === true && b.promptLong === false &&
          (b.waits as Array<{ n: string; wake: number }>).some((w) => w.n === "긴대기" && w.wake === 4 * DAY_MIN + 2) && (b.waits as Array<{ n: string; wake: number }>).some((w) => w.n === "짧은대기" && w.wake === 8),
        show(k)));
      out.push(assert(`F★${label} — 울림 → 턴 1(짧은 것만, 긴 것 없음) · 행은 지우지 않고 긴 시각으로 다시 · 글엔 긴 것만 · 정산 0(last_status 없음) · 대기엔 긴 것만 · 넘겨받음 해제`,
        a1.turns === 1 && a1.hasShort === true && a1.hasLong === false && a1.rowKept === true && a1.enabled === true && a1.runAtMin === 4 * DAY_MIN + 2 && a1.lastStatus === null &&
          a1.promptLong === true && a1.promptShort === false && eq(a1.items, ["긴대기"]) && a1.claimed === false && a1.claimedItems === 0 && a1.timers === 1,
        show(k)));
      out.push(assert(`F★${label} — 긴 시각 → 턴 1(긴 것만, 짧은 것 다시 안 돎) · 행 지움 · «타이머 실패» 이벤트 0`,
        a2.turns === 1 && a2.hasLong === true && a2.hasShort === false && a2.rowGone === true && eq(a2.items, []) && v.schedulerErrors === 0, show(k)));
    }
    out.push(assert("F3★같은 시각 둘 → 한 묶음 · 한 턴에 둘 다 · 행 지움", eq(d.same, { waits: [8, 8], timers: 1, turns: 1, both: true, rowGone: true }), show("same")));
    const rs = d.restart as Record<string, Record<string, unknown>>;
    out.push(assert("F4★R20 재개 턴 도중 재시작 — 맡은 것은 짧은 묶음만(행은 긴 시각으로) · 부팅은 맡은 것을 실행 여부를 몰라 되돌리지 않는다(자동 반복 없음) · 행·글은 긴 쪽 그대로 · 울리면 긴 것만 · 행 지움",
      eq(rs.mid, { claimed: ["짧은대기"], items: ["긴대기"], runAtMin: 4 * DAY_MIN + 2 }) && eq(rs.boot, { items: ["긴대기"], claimed: false, runAtMin: 4 * DAY_MIN + 2, promptShort: false, promptLong: true }) &&
        eq(rs.fire, { hasShort: false, hasLong: true, left: [], rowGone: true }),
      show("restart")));
    out.push(assert("F5★`/stop` — 두 묶음 모두 취소(가장 이른 시각을 알린다) · 행 삭제", eq(d.stop, { whenMin: 8, rowGone: true, items: [], timers: 0 }), show("stop")));
    out.push(assert("F5 패널 삭제(사용자 취소) 뒤 새 실패 → 새 행에 그 항목만(지운 묶음은 되살아나지 않는다)", eq(d.panelDelete, { timers: 1, newRow: true, items: ["삭제뒤"] }), show("panelDelete")));
    const lg = d.legacy as Record<string, Record<string, unknown>>;
    out.push(assert("F6★옛 형식(시각 없는 항목) 혼자 — 종전처럼 그 행 시각에 한 턴으로 둘 다 · 재전달 상태도 행 시각",
      eq(lg.alone, { turns: 1, both: true, rowGone: true, statusMin: 30 }), show("legacy")));
    out.push(assert("F6★옛 형식 + 새 짧은 실패 — 옛 항목은 행 시각(30분)으로 읽고 새 것은 따로 먼저(3분) · 먼저 새 것만 · 다음에 옛 둘 · 행 지움",
      eq((lg.mixed as Record<string, unknown>).before, { runAtMin: 3, waits: [{ n: "옛A", wake: 30 }, { n: "옛B", wake: 30 }, { n: "새짧은", wake: 3 }] }) &&
        eq((lg.mixed as Record<string, unknown>).first, { new: true, old: false }) && eq((lg.mixed as Record<string, unknown>).second, { both: true, new: false }) && (lg.mixed as Record<string, unknown>).rowGone === true,
      show("legacy")));
    const lp = d.loop as Record<string, Record<string, unknown>>;
    const loopOk = (c: Record<string, unknown>): boolean => {
      const tr = c.trace as Array<{ kind: string; wakeMin: number; oneLine: boolean; runAtMin: number; turns: number; ran: boolean }>;
      return tr.length === 4 && tr.every((t) => t.kind === "armed" && t.wakeMin === 7 && t.oneLine && t.runAtMin === 7 && t.turns === 1 && t.ran);
    };
    out.push(assert("F7★R24 ① 대기가 빈 대화 — 사람 메시지 없이 독립 A·B·C 를 차례로 전달한 뒤 처음 한도에 걸린 독립 D(와 같은 시각의 별개 D짝)도 제 시각(약 7분)에 걸리고 한 차례에 둘 다 전달 · 울림마다 차례 하나 · 끝나면 타이머 0",
      loopOk(lp.empty!) && eq(lp.empty!.items, []) && lp.empty!.timers === 0 && eq(lp.empty!.waits, []), show("loop")));
    out.push(assert("F7★R24 ① 더 늦은 예약(긴대기 4일)이 남은 대화 — 같은 A·B·C 뒤 D·D짝도 제 시각에 걸려 전달(나중 깨움에 넣지 않음) · 긴 것은 그 시각 그대로 한 행에",
      loopOk(lp.long!) && eq(lp.long!.items, ["긴대기"]) && lp.long!.timers === 1 && eq(lp.long!.waits, [4 * DAY_MIN + 2]), show("loop")));
    const ow = d.own as Record<string, unknown>;
    const rounds = ow.rounds as Array<Record<string, unknown>>;
    out.push(assert("F8★R24 ② 재개 턴 자신이 다섯 번 연속 다시 한도(긴 깨움 남음 · 사람 메시지 없음) — 매번 맡은 것이 새 시각(5분 + 2분)으로 대기에 · 행은 그 시각 · 켜짐 · 정산 0 · 같은 메시지에 «이어서 · 취소 길»",
      rounds.length === 5 && rounds.every((r) => eq(r, { items: ["긴대기", "A작업"], claimed: false, runAtMin: 7, rowKept: true, enabled: true, lastStatus: null, armedInText: true })), show("own")));
    out.push(assert("F8★R24 여섯 번째 차례가 성공 — 그 일(A작업)만 한 차례 전달 · 긴 것은 그 행·시각(4일 + 2분) 그대로 · «타이머 실패» 이벤트 0",
      eq(ow.last, { turns: 1, hasA: true, hasLong: false, items: ["긴대기"], rowKept: true, runAtMin: 4 * DAY_MIN + 2 }) && ow.schedulerErrors === 0, show("own")));
    out.push(assert("F8b 재개 턴이 한도 아닌 이유로 실패 — 남은 긴 깨움은 그대로(행·시각·대기) · 실패한 짧은 항목은 다시 걸지 않는다",
      eq(d.boom, { rowKept: true, enabled: true, runAtMin: 4 * DAY_MIN + 2, items: ["긴대기"], claimed: false }), show("boom")));
    const st = d.status as Record<string, unknown>;
    out.push(assert("F10★재전달 상태 — 각 작업 항목의 시각(긴 것 4일 + 2분 · 짧은 것 8분, 행 시각에 끌려가지 않음) · readyAt 도 함께",
      eq(st.L, { runAtMin: 4 * DAY_MIN + 2, readyMin: 4 * DAY_MIN + 2 }) && eq(st.S, { runAtMin: 8, readyMin: 8 }), show("status")));
    out.push(assert("F10★작업 통지(첫 발송·재전달) — 깨움이 묶음으로 늦어도 «풀립니다» 는 이 실패의 시각(약 6분 후)",
      st.waitReleaseSoon === true && st.armedReleaseSoon === true, show("status")));
    out.push(assert("F11★둘 다 이미 지난 시각 — 가장 이른 묶음 한 턴(지난1만) → 남은 묶음 한 턴(지난2만) · 각 정확히 한 번 · 행 지움 · «타이머 실패» 0",
      eq(d.bothDue, { turns: 2, first1: true, first2: false, second2: true, second1: false, rowGone: true, schedulerErrors: 0 }), show("bothDue")));
    const bt = d.boot as Record<string, Record<string, unknown>>;
    out.push(assert("R1★부팅(대기) — 24시간 넘게 지난 묶음 + 아직 안 온 묶음 → 지난 것을 지금으로 당긴다 · 울리면 지난 것만 · 행은 꺼지지 않고 남은 묶음 시각(4일)에 · «타이머 실패» 0",
      eq(bt.pending, { pulled: { runAtNow: true, promptPast: true, promptAhead: false }, statusOk: true, turns: 1, ranPast: true, ranAhead: false, rowKept: true, enabled: true, runAtDay: true, left: ["미래묶음"], schedulerErrors: 0 }), show("boot")));
    out.push(assert("R1★R20 부팅(재개 턴이 지난 묶음을 맡은 채 끊김) — 맡은 것은 실행 여부를 몰라 대기로 되돌리지 않는다(자동 반복 없음 · 재전달 상태에도 없음) · 남은 묶음은 당기지 않고 자기 행·글 그대로 · 울리면 남은 것만 · 행 지움",
      eq(bt.claimed, { pulled: { runAtNow: false, promptPast: false, promptAhead: true }, statusOk: false, turns: 1, ranPast: false, ranAhead: true, rowKept: false, enabled: null, runAtDay: false, left: [], schedulerErrors: 0 }), show("boot")));
    out.push(assert("R1 부팅 — 지난 묶음만 있는 행은 손대지 않는다(오래 놓친 단일 타이머는 실행기가 종전대로 끈다 · 돌지 않음)",
      eq(bt.alone, { untouched: true, enabled: false, turns: 0 }), show("boot")));
    out.push(assert("R2★2분 간격 실패 넷 — 묶음이 사슬처럼 늘지 않는다(두 묶음 14·18분) · 어느 항목도 자기 시각보다 폭 넘게 늦지 않음 · 안내는 시각 한 줄뿐",
      eq(d.chain, { groups: [14, 18], maxLateMs: true, oneLine: true, noteMatchesItem: true }), show("chain")));
    const mv = d.move as Record<string, Record<string, unknown>>;
    out.push(assert("R4★`move_here`(진짜 도구)로 옮긴 두 묶음 타이머 — 옮기는 순간 재개 상태도 그 대화로(옛 대화는 비움) · 옮긴 대화에서 짧은 것 한 턴 → 행은 긴 시각으로 남음 → 긴 것 한 턴 → 행 지움",
      eq(mv.a, { moved: { ok: true, dstState: true, dstItems: ["짧은대기", "긴대기"], srcState: null, srcItems: [] }, first: { short: true, long: false, session: true }, mid: { rowKept: true, runAtDay: true, promptLong: true }, second: { long: true, short: false }, rowGone: true }), show("move")));
    out.push(assert("R4★옮긴 뒤 옛 대화의 새 실패 — 새 행에 그것만 · 옮긴 행은 두 묶음 그대로(되찾기 없음) · 세 항목 각각 정확히 한 번 · 두 행 모두 끝에 지움",
      eq(mv.b, { after: { newRow: true, items: ["새실패"], movedItems: ["짧은대기", "긴대기"], otherTimers: 1 }, fires: 3, short: 1, long: 1, fresh: 1, gone: true }), show("move")));
    const sm = d.stopMoved as Record<string, Record<string, unknown>>;
    out.push(assert("R4c★옮겨 온 타이머의 재개 턴 도중 그 대화의 `/stop` — 남은 긴 묶음까지 취소(가장 이른 남은 시각 알림) · 행 지움 · 멈춘 뒤 다시 돌지 않는다",
      eq(sm.during, { short: true, long: false, cancelledMin: 4 * DAY_MIN + 2, rowGone: true, items: [], claimed: false }), show("stopMoved")));
    out.push(assert("R4c 옮겨 온 타이머가 대기 중 — 옛 대화의 `/stop` 은 못 지우고(행 유지) · 옮겨 온 대화의 `/stop` 이 지운다(가장 이른 묶음 시각)",
      eq(sm.waiting, { fromOld: true, keptAfterOld: true, fromDstMin: 8, rowGone: true, items: [] }), show("stopMoved")));
    const rm = d.relimitMoved as Record<string, unknown>;
    out.push(assert("R4d★옮겨 온 재개 턴이 다시 한도 — 맡은 짧은 것이 새 시각으로 그 대화의 상태(같은 행)에 · 합성 글 항목 없음 · 행은 그 시각·글엔 짧은 것만 · 타이머·상태가 더 생기지 않음",
      eq(rm, { items: ["긴대기", "짧은대기"], turnItem: false, claimed: false, sameRow: true, rowAtMin: rm.rowAtMin, enabled: true, dstTimers: 1, srcState: null, promptShort: true, promptLong: false }) &&
        Number(rm.rowAtMin) >= 7 && Number(rm.rowAtMin) <= 8, show("relimitMoved")));
    out.push(assert("R4f★옮겨 나간 뒤 옛 대화의 새 실패 — 새 행에 걸고 · 옮긴 행은 자기 글(멀리)만 한 번 · 새 행은 새 일만 한 번",
      eq(d.armsSplit, { before: { note: "armed", newRow: true, items: ["새일"], movedKept: true }, moved: { turns: 1, far: true, fresh: false, gone: true }, own: { turns: 1, fresh: true, far: false, gone: true } }), show("armsSplit")));
    const ad = d.adopt as Record<string, Record<string, unknown>>;
    out.push(assert("R8★`move_here` 뒤 목적 대화의 다른 실패 — 옮겨 온 행에(타이머 하나 · 옛 대화 상태 비움 · 재전달 상태는 그 항목 시각) · 세 항목 각각 한 번 · 전부 목적 대화에서 · 행 지움",
      eq(ad.a, { before: { dstTimers: 1, sameRow: true, srcState: null, items: ["짧은대기", "긴대기", "목적실패"], statusMin: 32 }, fires: 3, short: 1, long: 1, dstFail: 1, allDst: true, rowGone: true }), show("adopt")));
    out.push(assert("R8b★연쇄 이동(GPT ⑤) — B 의 재개를 C 로, A 의 재개를 B 로 옮긴 뒤 B 의 다른 실패 → A 에서 온 행에 · B·C 각 타이머 하나 · 다섯 항목 각각 정확히 한 번",
      eq(ad.b, { mid: { moves: [true, true], bTimers: 1, cTimers: 1, aTimers: 0, bRow: true, cRow: true, bItems: ["A짧은", "A긴", "B새실패"], aState: null }, each: [1, 1, 1, 1, 1], gone: true }), show("adopt")));
    out.push(assert("R8c★목적 대화에 살아 있는 자기 재개(GPT ⑥) — 옮기지 않는다(거절·그 타이머 id 안내 · 행·두 상태 그대로) · 옛 대화의 새 실패는 자기 행에 · 목적 대화의 실패·`/stop` 은 자기 행만 · 옛 행 항목은 각각 한 번",
      eq(ad.c, { after: { error: "limit_resume_conflict", conflictNamed: true, rowStays: true, srcRow: true, dstRow: true, dTimers: 1 }, mid: { srcTimers: 1, srcItems: ["옛짧은", "옛긴", "옛새일"], dTimers: 1, dItems: ["목적자기", "목적새"] }, stop: { cancelledMin: 13, ownGone: true, srcKept: true }, each: [1, 1, 1, 0, 0], gone: true }), show("adopt")));
    out.push(assert("R8d★재개 턴이 도는 사이 그 행을 다른 대화로 옮기고 그 턴이 다시 한도 — 맡은 짧은 것이 옮겨 간 대화의 상태(같은 행)로 · 합성 글 항목 없음 · 옛 대화는 비고 새 실패는 자기 새 행 · 짧은 것은 한도 실패 1 + 재개 1, 나머지 각 한 번",
      eq(ad.d, { mid: { dTimers: 1, sameRow: true, dItems: ["긴대기", "짧은대기"], turnItem: false, claimed: false, srcState: null }, mid2: { srcTimers: 1, srcNewRow: true, srcItems: ["옛새일"] }, short: 2, long: 1, old: 1, gone: true }), show("adopt")));
    out.push(assert("R8e 옮긴 행을 패널에서 지웠거나 꺼 뒀으면(사용자 취소) 목적 대화의 실패는 그 행을 되살리지 않는다 — 새 행에 그것만 · 꺼진 행은 그대로",
      eq((ad.e as Record<string, unknown>).del, { dTimers: 1, dItems: ["목적실패"], newRow: true }) && eq((ad.e as Record<string, unknown>).off, { offKept: true, dItems: ["목적실패"], newRow: true }), show("adopt")));
    out.push(assert("R8f 사용자가 옮긴 행의 글을 고친 뒤 더 늦은 실패 — 행은 가장 이른 묶음으로 다시 쓰여도(종전 합침 규칙) 세 항목 각각 정확히 한 번 · 행 지움",
      eq(ad.f, { edited: true, fires: 3, each: [1, 1, 1], gone: true }), show("adopt")));
    out.push(assert("R8h 이 판 이전에 옮긴 행(상태가 옛 대화에) — 부팅이 상태를 그 행의 대화로 옮겨 목적 대화의 실패가 그 행에(타이머 하나) · 목적 대화에 살아 있는 재개가 있으면 그대로 두고, 그 옛 행의 재개 턴이 다시 한도면 돈 대화의 자기 재개에 넣는다(옛 대화에 새 행 없음)",
      eq(ad.h, { migrated: true, srcCleared: null, dItems: ["옛형식", "목적실패"], dTimers: 1, busyKept: true, relimit: { ranInDst: true, srcTimers: 0, dstRow: true, dstCount: 2 } }), show("adopt")));
    out.push(assert("R8i 목적 대화의 자기 재개가 꺼져 있으면(사용자 취소) 살아 있는 재개가 아니다 — 옮긴다(옛 대화 비움) · 꺼진 행은 그대로",
      eq(ad.i, { ok: true, dRow: true, srcCleared: null, offKept: true }), show("adopt")));
    const cc = d.claimClosed as Record<string, Record<string, unknown>>;
    out.push(assert("R6★넘겨받기를 못 적으면 그 차례는 돌지 않는다(fail-closed) — 두 번 연속 실패해도 턴 0·실패 이벤트 0 · 행은 켜진 채 남고 곧 다시 울리게 미뤄짐(기록 없음·글 그대로) · 대기 그대로 · 막힌 채 재시작해도 그대로",
      eq(cc.blocked, { b1: { n: 0, errs: 0 }, b2: { n: 0, errs: 0 }, row1: { kept: true, enabled: true, lastStatus: null, promptShort: true, promptLong: false, soon: true }, items: ["짧은대기", "긴대기"], claimed: false }), show("claimClosed")));
    out.push(assert("R6★저장소가 돌아오면 다른 손 없이 미룬 시각에 다시 울려 짧은 것 한 번(행은 긴 시각으로) · 돈 뒤 재시작해도 짧은 것은 돌아오지 않음 · 긴 것 한 번 · 각 정확히 한 번 · 행 지움",
      eq(cc.mid, { auto: true, turns: 1, short: true, long: false, runAtDay: true, items: ["긴대기"] }) && eq((d.claimClosed as Record<string, unknown>).afterBoot, ["긴대기"]) &&
        (d.claimClosed as Record<string, unknown>).rest === 1 && (d.claimClosed as Record<string, unknown>).short === 1 && (d.claimClosed as Record<string, unknown>).long === 1 && (d.claimClosed as Record<string, unknown>).gone === true, show("claimClosed")));
    const ck = d.claimCases as Record<string, Record<string, unknown>>;
    out.push(assert("R6b★막힌 사이 다른 실패(GPT ②) — 돌지 않은 짧은 것은 대기 그대로라 새 실패와 한 묶음 · 합성 글 항목 없음 · 한 턴에 둘 · 각 정확히 한 번",
      eq(ck.other, { mid: { n: 0, items: ["짧은대기", "긴대기", "사이실패"], turnItem: false }, fires: 2, each: [1, 1, 1], together: true }), show("claimCases")));
    out.push(assert("R6c★행 시각이 가장 이른 묶음과 다를 때(미뤄진 행 — Claude F1 의 기제) 더 늦은 실패 → 행은 가장 이른 묶음(8분·짧은 것)으로 다시 · 첫 턴은 짧은 것만 · 세 항목 각각 한 번",
      eq(ck.late, { mid: { runAtMin: 8, promptShort: true, promptOther: false }, fires: 3, each: [1, 1, 1], firstOnlyShort: true }), show("claimCases")));
    out.push(assert("R6d★막힌 사이 사용자 변경(GPT ③) — 글 고침: 지우거나 끄지 않고 다음 차례가 고친 글로 한 번 돌고 그 묶음을 맡는다(긴 것 한 번) · `/stop`: 취소·다시 안 돎 · 패널 삭제: 다시 안 돎·새 실패는 새 행에 그것만",
      eq(ck.edit, { edited: true, held: { kept: true, enabled: true, lastStatus: null }, fires: 2, userText: 1, short: 0, long: 1, gone: true }) &&
        eq(ck.stop, { cancelled: true, rowGone: true, items: [], noTurn: true }) && eq(ck.panel, { noTurn: true, timers: 1, items: ["삭제뒤"], newRow: true }), show("claimCases")));
    out.push(assert("R6e 묶음 하나 — 막힘 동안 돌지 않고 남았다가 회복 뒤 한 번 → 지움 · 막힌 사이 일반 타이머는 종전대로 돌고 지워진다",
      eq(ck.single, { blockedTurns: 0, kept: true, fires: 1, ran: 1, gone: true, plain: { turns: 1, gone: true } }), show("claimCases")));
    out.push(assert("R6f 미루기까지 실패 — 돌지 않고 말없이 지우지도 않는다(실행기가 실패로 끄고 남김 · 자가 진단 이벤트) · 대기 그대로",
      eq(ck.noBump, { noTurn: true, kept: true, enabled: false, lastStatus: "error", errorEvent: true, items: ["짧은대기", "긴대기"], claimed: false }), show("claimCases")));
    const pz = d.paused as Record<string, Record<string, unknown>>;
    for (const [k, how] of [["N", "같은 대화의 새 실패"], ["M", "다른 대화 재개의 `move_here`"]] as const) {
      out.push(assert(`R9★사용자가 꺼 둔 재개 행(짧은·늦은 묶음) 뒤 ${how} — 꺼진 행은 꺼진 채 대기 전부를 싣고 늦은 묶음 시각(4일) · 대화 상태는 새 행 · 다시 켜면 짧은·늦은·새 일 각각 정확히 한 번 · 두 행 지움`,
        eq(pz[k], { mid: { offOk: true, off: true, runAtLate: true, promptBoth: true, stateOther: true }, onOk: true, each: [1, 1, 1], gone: true }), show("paused")));
    }
    out.push(assert("R9b★넘겨받기를 못 적어 미룬 시각이 그 행의 지금 시각과 같은 ms(«지금 실행»)여도 — 돌지 않고 성공 정산하지 않는다(행 켜진 채·기록 없음·시각 바뀜·대기 그대로) · 회복 뒤 짧은·긴 각 한 번 · 행 지움",
      eq(d.claimEqual, { held: { started: true, noTurn: true, kept: true, enabled: true, lastStatus: null, moved: true, items: ["짧은대기", "긴대기"], errs: 0 }, each: [1, 1], gone: true }), show("claimEqual")));
    const k1 = d.k1 as Record<string, unknown>;
    for (const [m, how] of [["N", "같은 대화의 새 실패"], ["M", "다른 대화 재개의 `move_here`"]] as const) {
      out.push(assert(`K1★한 묶음 — 사용자가 글을 고친 뒤 꺼 둔 재개 행 + ${how} — 글·시각 그대로(꺼짐) · 다시 켜면 고친 글 한 번·새 일 한 번`,
        eq(k1[`1${m}`], { mid: { off: true, same: true, runAtSame: true }, each: [1, 0, 0, 1], gone: true }), show("k1")));
      out.push(assert(`K1★두 묶음 — 사용자가 글을 고친 뒤 꺼 둔 재개 행 + ${how} — 고친 글 그대로 + 늦은 묶음만 덧붙임 · 시각 = 늦은 묶음 · 다시 켜면 고친 글·늦은·새 일 각 한 번`,
        eq(k1[`2${m}`], { mid: { off: true, keepsEdit: true, late: true, noShort: true, runAtLate: true }, each: [1, 0, 1, 1], gone: true }), show("k1")));
    }
    out.push(assert("K1v★꺼진 행의 글이 `!say` 직송 문구 — 늦은 묶음을 덧붙이지 않는다(작업 원문 발송 없음) · 글·시각 그대로·꺼짐 · 상태는 새 행",
      eq(d.k1v, { off: true, same: true, runAtSame: true, stateOther: true }), show("k1v")));
    const k2 = d.k2 as Record<string, unknown>;
    const k2n = (mode: string) => ({ A: `K2앞${mode}`, B: `K2늦은${mode}`, C: `K2사이${mode}`, M3: `K2중간${mode}` });
    const k2mid = (row: string[], state: string[], B: string) =>
      ({ kept: true, on: true, stateRow: "same", claimed: false, row, state: [...state].sort(), turnItems: 0, paused: { off: true, has: [B] }, timers: 2 });
    { const n = k2n("other");
      out.push(assert("K2★재개 턴 도중 사용자가 행을 끄고 같은 대화의 다른 실패 — 멈춘 늦은 묶음은 꺼진 새 타이머(돌지 않음·버리지 않음) · 그 행은 상태와 연결된 채 사이로 제자리 다시 걸기 · 사용자가 켜면 늦은 한 번 · 앞·사이 각 한 번",
        eq(k2.other, { mid: k2mid([n.C], [n.C], n.B), onOk: true, each: [1, 1, 1, 0], gone: true }), show("k2"))); }
    { const n = k2n("own");
      out.push(assert("K2★재개 턴 도중 사용자가 행을 끄고 그 턴이 다시 한도 — 멈춘 늦은 묶음은 꺼진 새 타이머 · 앞은 그 행에 원래 항목으로 다시(재한도 1 + 재개 1) · 켜면 늦은 한 번",
        eq(k2.own, { mid: k2mid([n.A], [n.A], n.B), onOk: true, each: [2, 1, 0, 0], gone: true }), show("k2"))); }
    { const n = k2n("chain");
      out.push(assert("K2★연쇄 — 끈 뒤 다른 실패, 이어서 그 턴 자신도 한도 — 맡은 목록(앞)이 잘린 합성 글이 아니라 원래 항목으로 그 행·상태에 돌아옴 · R20: 앞(약 7분)·사이(약 32분)는 각자 제 시각(행 글 = 가장 이른 앞) · 늦은 묶음은 꺼진 새 타이머 · 앞 2·사이·늦은 각 한 번",
        eq(k2.chain, { mid: k2mid([n.A], [n.A, n.C], n.B), onOk: true, each: [2, 1, 1, 0], gone: true }), show("k2"))); }
    { const n = k2n("mid");
      out.push(assert("K2★남은 묶음이 둘(중간·늦은)인 재개 턴이 사용자가 끈 뒤 다시 한도 — 멈춘 중간·늦은 묶음은 꺼진 새 타이머 하나로(글에 둘 다 · 버리지 않음) · 앞은 그 행에 다시(재한도 1 + 재개 1 — R24: 몇 번째 차례든 같다) · 켜면 중간·늦은 각 한 번",
        eq(k2.mid, { mid: { kept: true, on: true, stateRow: "same", claimed: false, row: [n.A], state: [n.A], turnItems: 0, paused: { off: true, has: [n.B, n.M3] }, timers: 2 }, onOk: true, each: [2, 1, 0, 1], gone: true }), show("k2"))); }
    out.push(assert("K3★«지금 실행» → 넘겨받기 → 같은 해제 시각으로 재한도 — 그 묶음 시각은 정산 기준 +1ms · 행 유지·켜짐·기록 없음 · 앞 2(재한도 1 + 재개 1)·늦은 1",
      eq(d.k3, { held: { started: true, ready: true, kept: true, enabled: true, lastStatus: null, runAtMoved: true, items: ["K3늦은", "K3앞"], errs: 0 }, each: [2, 1], gone: true }), show("k3")));
    out.push(assert("K3c★묶음 하나(남은 대기 없음)의 «지금 실행» → 같은 해제 시각으로 재한도 — 제자리 다시 걸기도 정산 기준 +1ms · 행 유지·켜짐·기록 없음 · 재한도 1 + 재개 1 · 행 지움",
      eq(d.k3c, { held: { started: true, ready: true, kept: true, enabled: true, lastStatus: null, runAtMoved: true, errs: 0 }, each: 2, gone: true }), show("k3c")));
    out.push(assert("K3b★«지금 실행» 재개 턴 도중 같은 대화의 다른 작업이 같은 해제 시각으로 한도 — 새 깨움 = 정산 기준 +1ms · 행 유지·켜짐·기록 없음 · 앞·사이·늦은 각 한 번",
      eq(d.k3b, { held: { started: true, ready: true, kept: true, enabled: true, lastStatus: null, runAtMoved: true, errs: 0 }, each: [1, 1, 1], gone: true }), show("k3b")));
    out.push(assert("부팅 당김★사용자가 고친 글 그대로 — 지난 묶음 하나: 시각만 «지금» / 지난 묶음 둘: 합치지 않고 순서대로 지금까지의 다른 시각 · 울리면 고친 글·둘째·안 온 묶음 각 한 번",
      eq(d.bootEdit, { one: { prompt: true, runAtNow: true }, two: { prompt: true, runAtNow: true, apart: true, each: [1, 0, 1, 1], gone: true } }), show("bootEdit")));
    const k4 = d.k4 as Record<string, unknown>;
    for (const [t, how] of [["chainAB", "연쇄(A 상태 먼저)"], ["chainBA", "연쇄(B 상태 먼저)"], ["swap", "맞바꿈"]] as const) {
      out.push(assert(`K4★부팅 0단계 — 옛 판 ${how} 이동은 옮기지 않는다 · 고아 0 · 받는 대화의 \`/stop\` 이 모두 지움`,
        eq(k4[t], { orphans: 0, stops: [true, true], gone: true }), show("k4")));
    }
    out.push(assert("K4 부팅 0단계 — 단순 1단 이동은 종전대로 옮긴다 · 받는 대화의 `/stop` 이 지움",
      eq(k4.simple, { orphans: 0, stops: [true], gone: true, moved: true }), show("k4")));
    out.push(assert("K4 부팅 0단계 — 옛 판에서 두 행을 한 대화로 옮겼으면(그 대화엔 상태 없음) 어느 쪽도 덮어 고아로 만들지 않는다 · 그 대화의 `/stop` 이 둘 다 지움",
      eq(k4.shared, { orphans: 0, stops: [true], gone: true }), show("k4")));
    out.push(assert("R5★한 트랜잭션 — 상태 쓰기가 실패하면 행의 시각·글도 그대로(글과 대기 목록이 갈리지 않는다)",
      eq(d.atomic, { threw: true, rowSame: true, stateSame: true }), show("atomic")));
    const as = d.astra as Record<string, Record<string, unknown>>;
    const asShow = (k: string): string => JSON.stringify(as[k]).slice(0, 1200);
    const fourEach = { bootSame: true, turns: 4, first8only: true, each: [1, 1, 1, 1], gone: true };
    out.push(assert("AS2★시각 우선 — 대표 순서([4200,5000,5421,8]·[5421,90,60,8])를 끝까지: 재시작이 배치를 안 바꾸고 · R20: 꼬리 묶음 없이 네 번 각자 제 시각에 깨어 · 첫 깨움엔 8분 일만 · 각 일 정확히 한 번 · 행 지움",
      eq(as.fired, { a: fourEach, b: fourEach }), asShow("fired")));
    out.push(assert("AS5★사용자가 미룬 묶음(62분 → 300분) — 더 이른 새 실패는 앞에(행 = 10분) · 미룬 묶음은 그 뒤 재배치에서도 300분을 지킨다 · 나머지는 각자 제 시각(4202·5002분)",
      eq(as.postpone, { p1: { groups: [[8], [60]], waits: [300, 10], rowMin: 10, timers: 1 }, p2: { waits: [300, 10, 4202, 5002] } }), asShow("postpone")));
    out.push(assert("AS6★해제가 이틀 전에 지난 대기(3일 뒤 깨움에 있던 것)가 새 실패로 다시 배치될 때 — 지난 시각이 아니라 «지금»(행 시각 0분 · 켜짐) · 곧 그 일만 한 번 · 새 일은 자기 시각(12분)에 같은 행으로 남는다",
      eq(as.overdue, { waits: [0, 12], row: { min: 0, on: true }, ranOld: 1, newOnly: true, after: { kept: true, on: true, min: 12, items: ["AS-new"] } }), asShow("overdue")));
    const h = d.r14hold as Record<string, Record<string, unknown>>;
    out.push(assert("R14★사용자 연기 = 연기 시각 이하 대기 전부의 하한(Claude B3) — 대기 [10]·[60] 에서 행을 300으로 미룬 뒤 무관한 실패 → 둘 다 300 · 새 것 4200 · 행 300",
      eq(h.all, { waits: [300, 300, 4200], rowMin: 300, timers: 1 }), JSON.stringify(h.all)));
    out.push(assert("R14★미룬 항목(60 → 300)은 앞뒤에 다른 일이 끼어 몇 번 다시 배치돼도(묶음 넷) 사용자가 정한 300 을 지킨다 — 앞 일(8분)만 먼저 돌고 60 으로 돌아가 일찍 돌지 않는다(GPT B2)",
      eq(h.deferredBack, { mid: { aWake: 300, groups: 4 }, ranB: true, aWake: 300, kept: true }), JSON.stringify(h.deferredBack)));
    out.push(assert("R14 2분 이하 연기(60 → 61.5)도 더 이른 묶음이 앞에 낀 뒤 재배치에서 지킨다(GPT 선택①) · 행 = 가장 이른 묶음(8분)",
      eq(h.small, { aExact: true, rowMin: 8 }), JSON.stringify(h.small)));
    out.push(assert("R14★정산 기준 = 넘겨받은 순간의 행 시각(GPT B1) — 미룬 행(90)의 «지금 실행» 도중 상한 밀림이 90 으로 돌아와도 +1ms · 행 유지·켜짐·기록 없음 · 앞·미룸·꼬리·새 일 각 한 번 · 행 지움",
      eq(d.r14base, { held: { started: true, kept: true, enabled: true, lastStatus: null, bumped: true, runAtMin: 90, errs: 0 }, each: [1, 1, 1, 1], gone: true }), show("r14base")));
    const r15 = d.r15 as Record<string, Record<string, unknown>>;
    out.push(assert("R15★정산 회피는 정산 전 다음 재배치에도 남는다(GPT B1 · R16부터 상태 칸) — 묶음 하나(60)의 «지금 실행» 이 같은 해제 시각으로 재한도(+1ms) → 정산 전 다른 작업의 120분 한도도 60 으로 안 내린다 · 행 유지·켜짐·기록 없음 · 원래 일 2번·새 일 1번 · 행 지움",
      eq(r15.avoidHold, { held: { started: true, ready: true, kept: true, enabled: true, lastStatus: null, runAtMoved: true, errs: 0 }, each: [2, 1], gone: true }), JSON.stringify(r15.avoidHold)));
    out.push(assert("R15★정산 기준(12)과 같은 깨움을 피한 묶음 — 대기 [10]·[12+1ms] + 이번 실패 12 → 한 묶음 · 깨움 12분+1ms(기준과 같지 않다)",
      eq(r15.avoidGroup, { groups: 1, wakesMs: [12 * 60_000 + 1] }), JSON.stringify(r15.avoidGroup)));
    out.push(assert("R15 넣는 항목은 옛 연기(`holdUntil`)를 대기로 가져가지 않는다 · 깨움 = 이번 시각",
      eq(r15.stripped, { holdUntil: null, wakeMin: 1 }), JSON.stringify(r15.stripped)));
    out.push(assert("R15★미룬 행(300)은 부팅이 당기지 않는다(Claude B1) — 대기 [10]·[60]·[4200] · 새 실패 없이 100분에 재시작 → 행 300 · 글 그대로 · 대기 그대로",
      eq(r15.bootPostponed, { rowMin: 300, prompt: true, waits: [10, 60, 4200] }), JSON.stringify(r15.bootPostponed)));
    out.push(assert("R15 미룬 시각(300)이 이미 지난 뒤(350분) 재시작은 종전 당김 그대로 — 10·60 은 서로 다른 «지금» 시각(묶음 3 · 합쳐 글과 갈리지 않음) · 행 = 가장 이른 것",
      eq(r15.bootPast, { rowIsFirst: true, groups: 3, waits: [350, 350, 4200] }), JSON.stringify(r15.bootPast)));
    const r16 = d.r16 as Record<string, Record<string, unknown>>;
    const runNowHeld = { started: true, base: true, ready: true, rowAt: true, kept: true, enabled: true, lastStatus: null, errs: 0 };
    out.push(assert("R16★정산 기준은 상태 칸(GPT B1 대칭) — 묶음 하나(60)의 «지금 실행» → 자기 재한도 120(맡은 목록 풀림) → 정산 전 다른 작업 readyAt 60 → 60+1ms · 행 유지·켜짐·기록 없음 · 원래 2·새 1 · 행 지움",
      eq(r16.self120, { held: runNowHeld, each: [2, 1], gone: true }), JSON.stringify(r16.self120)));
    out.push(assert("R16★묶음 경계(Claude B1) — 같은 경우에 [58 + 60] 이 한 묶음(깨움 60) → 60+1ms · 행 유지 · 원래 2·두 일 각 1 · 행 지움",
      eq(r16.group, { held: runNowHeld, each: [2, 1, 1], gone: true }), JSON.stringify(r16.group)));
    const postponedHeld = { bootKept: true, kept: true, enabled: true, lastStatus: null, rowIsLate: true, errs: 0 };
    out.push(assert("R16★넘겨받기의 남은 묶음 다시 쓰기도 정산 기준을 피한다(GPT B2) — 사용자가 행을 다음 묶음 깨움과 같은 시각으로 미룸 → 울림 → 첫 묶음 성공 · 행 유지 · 셋 각 한 번 · 행 지움",
      eq(r16.postponed, { held: postponedHeld, each: [1, 1, 1], gone: true }), JSON.stringify(r16.postponed)));
    out.push(assert("R16★같은 경우를 재시작(부팅이 연기를 보존) 뒤에 — 행 유지 · 셋 각 한 번 · 행 지움",
      eq(r16.postponedBoot, { held: postponedHeld, each: [1, 1, 1], gone: true }), JSON.stringify(r16.postponedBoot)));
    out.push(assert("R16★내려놓기는 정산 기준을 지우지 않는다 — 넘겨받기(T) → 내려놓기 → 정산 전 다른 작업 readyAt T → 깨움·행 T+1ms · `move_here` 는 기준을 행과 함께 옮긴다",
      eq(r16.release, { claimedOk: true, keep: true, wake: true, row: true, moved: true }), JSON.stringify(r16.release)));
    const r17 = d.r17 as Record<string, Record<string, unknown>>;
    out.push(assert("R17★넘겨받기의 +1ms 회피로 남은 두 묶음이 합쳐진다(GPT B1) — A(T−10분)·B[T−2분·T]·C(T+1ms) · 행을 T 로 미룸 → A 넘겨받기 → B·C 한 묶음(T+1ms · 글에 셋) · R24: 그 턴의 재한도는 세 번 연속이어도 매번 다시 걸리고(횟수 제한 없음) 매번 그 묶음을 다시 넘겨받는다 · 행 켜짐 · 대기 = 그 묶음",
      eq(r17.merge, { firstOk: true, merged: { wakes: [1], rowAt: 1, prompt: true }, secondOk: true, third: "armed", thirdOk: true, fourth: "armed", fifthOk: true, fifth: "armed", gone: false, state: ["R17M가운데1", "R17M가운데2", "R17M뒤"], rowOn: true }),
      JSON.stringify(r17.merge)));
    out.push(assert("R17★꺼진 행 떼어 내기도 정산 기준을 피한다(Claude 선택①) — 대기 10·20·30 · 행을 30 으로 미룸 → A 넘겨받기(기준 30 · 행 20) → 행 끔 → 내려놓기 → 정산 전 다른 작업 한도 → 떼어 낸 행 30+1ms · 꺼짐 · 늦은 묶음 글에 · 새 타이머 따로",
      eq(r17.detach, { claimOk: true, base: true, rowAt: 1, enabled: false, late: true, timers: 2 }), JSON.stringify(r17.detach)));
    return out;
  },
};
