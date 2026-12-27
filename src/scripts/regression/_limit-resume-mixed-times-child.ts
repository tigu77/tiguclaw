/**
 * `limit-resume-mixed-times` 의 자식 — 한 대화에 **해제 시각이 서로 다른** 한도 실패가 섞일 때(2026-12-21 #67: 6분 뒤 풀릴 일이 3.8일 뒤 풀릴 일에 묶여 밀림).
 * 진짜 부품으로 돈다: 재개 모듈·작업 레지스트리 실패 출구·스케줄러 플러그인과 실행기·`runTriggerInSession`·저장소. 메인 핸들러만 `_limit-resume-flow-child.ts` 와
 * 같은 얇은 대역(줄의 `claimLimitResume`·`releaseLimitResume` 과 실패 출구의 `noteTurnLimitStop` — 배선은 `limit-resume-flow` 가 소스로 대조).
 * 시각: 실제로 기다리지 않는다 — 계산한 시각은 그대로 재고, 울리는 것만 `runAt` 을 당겨 확인한다(시간이 흐른 것과 같은 효과).
 * 출력: 마지막 줄 JSON.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated, loadPluginModule } from "./_framework.js";

assertIsolated();
const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "limit-mixed-"));
process.env.TIGUCLAW_HOME = home;
writeFileSync(path.join(home, "settings.json"), JSON.stringify({ locale: "ko", limitResume: { enabled: true } }));

const { initStore, saveSession, getDb } = await import("../../store/sessions.js");
initStore();
const { getEventBus } = await import("../../core/eventbus.js");
const { registerChannelOutbound } = await import("../../core/channel-outbound.js");
const lr = await import("../../core/limit-resume.js");
const { markLimitResume } = await import("../../core/llm-runtime/resume-signal.js");
const wj = await import("../../core/worker-jobs.js");
const { addSchedule, deleteSchedule, getSchedule, updateSchedule, listSchedules, recordFiring } = await import("../../store/schedules.js");
const { getLimitResume, putLimitResume } = await import("../../store/limit-resumes.js");
const { translate } = await import("../../core/i18n.js");
const { formatResetAt } = await import("../../core/llm-runtime/rate-limit.js");

const bus = getEventBus();
registerChannelOutbound("regr-lm", { deliver: async () => ({ messageIds: [1] }), defaultOutboundTarget: async () => "c" } as never);
const sessions: string[] = [];
const newSession = (tag: string): string => {
  const k = `dashboard:regr-lm-${tag}`;
  saveSession({ channel: "http-bridge", threadKey: k, claudeSessionId: `regr-${k}`, model: null, systemPromptHash: null } as never);
  sessions.push(k);
  return k;
};
lr.setLimitResumeRuntime({ schedulerLive: () => true });
const errors: number[] = [];
bus.subscribe((e: { type: string; payload?: { scheduleId?: number } }) => { if (e.type === "scheduler.error" && typeof e.payload?.scheduleId === "number") errors.push(e.payload.scheduleId); });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 4000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(20); }
  return cond();
};
const limitErr = (resumeAt: number): Error => {
  const e = new Error('429 usage_limit_reached {"resets_in_seconds": 600}');
  markLimitResume(e, resumeAt);
  return e;
};
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const timersOf = (s: string): number[] => listSchedules().filter((r) => r.triggerType === "once" && r.originThreadKey === s).map((r) => r.id);
const names = (items: ReadonlyArray<{ label?: string; text?: string }> | undefined): string[] => (items ?? []).map((i) => i.label ?? i.text ?? "");
const fireNow = (id: number): void => { updateSchedule(id, { runAt: Date.now() + 30 }); bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id, action: "enable" } }); };
const rel = (at: number | null | undefined, base: number): number | null => (at == null ? null : Math.round((at - base) / MIN));

// 핸들러 대역 — `_limit-resume-flow-child.ts` 와 같은 두 줄.
type Plan = { kind: "ok" } | { kind: "limit"; resumeAt: () => number } | { kind: "boom" } | { kind: "stop" }
  | { kind: "fn"; run: (m: { reply: (t: string, o?: { turnFailed?: boolean }) => Promise<void> }) => Promise<void> };
const stopResults: Array<{ wakeAt: number } | undefined> = [];
const plans: Plan[] = [];
const turns: Array<{ text: string; id?: number; session: string }> = [];
const failTexts: string[] = [];
wj.__setMainHandlerForTest(async (m) => {
  if (m.triggerRun === undefined) return;
  const skip = m.beforeTurn?.() ?? null;
  if (skip !== null) return;
  const runId = m.triggerRun?.kind === "schedule" ? m.triggerRun.id : undefined;
  if (runId !== undefined && !lr.claimLimitResume(runId, lr.turnSessionOf(m))) return; // index.ts 와 같다 — 넘겨받기를 못 적으면 돌지 않는다
  try {
    turns.push({ text: m.text, id: runId, session: lr.turnSessionOf(m) });
    const plan = plans.shift() ?? { kind: "ok" };
    if (plan.kind === "ok") { await m.reply("이어서 처리했습니다"); return; }
    if (plan.kind === "fn") { await plan.run(m as never); return; }
    if (plan.kind === "boom") { await m.reply("⚠️ 네트워크 오류", { turnFailed: true }); return; } // 한도 아닌 실패 — 재개 대상 아님
    if (plan.kind === "stop") { stopResults.push(lr.cancelLimitResume(lr.turnSessionOf(m))); await m.reply("중단했습니다"); return; } // 턴 도중 그 대화의 `/stop`(index.ts 의 cancelLimitResume 호출과 같은 인자)
    const t = lr.withResumeNote("⚠️ 한도", lr.noteTurnLimitStop(limitErr(plan.resumeAt()), m));
    failTexts.push(t);
    await m.reply(t, { turnFailed: true });
  } finally {
    if (runId !== undefined) lr.releaseLimitResume(runId, lr.turnSessionOf(m));
  }
});
const Plugin = (await loadPluginModule<{ default: new () => { startTrigger: (b: unknown, d?: unknown) => Promise<void>; stop: () => Promise<void> } }>("../../../plugins/scheduler/src/index.ts")).default;
const plugin = new Plugin();
await plugin.startTrigger(bus, { cwd: process.cwd(), recordFiring: (id: number, r: { ok: boolean; error?: string }) => recordFiring(id, r), dispatch: async () => {} });

const job = (label: string, threadKey: string): string =>
  wj.registerJob({ label, task: `${label} 지시`, threadKey, channel: "regr-lm" as never, channelUserId: "u", notifyDest: { channel: "regr-lm" as never, target: "c" }, kind: "worker", modelTier: "mid" } as never);
const failJob = async (label: string, s: string, resumeAt: number): Promise<{ id: string; note: unknown }> => {
  const id = job(label, s);
  await wj.onWorkerComplete(id, wj.failureOutcome(limitErr(resumeAt)));
  return { id, note: wj.getJob(id)?.limitResume ?? null };
};
/** 울리고 그 턴이 끝나 실행기가 정산(또는 다시 걸기)할 때까지. */
const fireAndSettle = async (id: number): Promise<{ text: string; n: number }> => {
  const before = turns.length;
  fireNow(id);
  await until(() => turns.length > before, 3000);
  await sleep(200);
  return { text: turns.slice(before).map((t) => t.text).join("\n---\n"), n: turns.length - before };
};
const out: Record<string, unknown> = {};
/** 재개 상태 표 쓰기만 막는다(검증 전용 임시 트리거 — 인메모리 DB). 타이머 행 쓰기는 그대로라 «넘겨받기만 실패» 를 만든다. */
const blockStore = (): void => {
  getDb().exec("CREATE TEMP TRIGGER regr_lr_block_i BEFORE INSERT ON limit_resumes BEGIN SELECT RAISE(ABORT, 'regr-block'); END;");
  getDb().exec("CREATE TEMP TRIGGER regr_lr_block_u BEFORE UPDATE ON limit_resumes BEGIN SELECT RAISE(ABORT, 'regr-block'); END;");
};
const unblockStore = (): void => {
  getDb().exec("DROP TRIGGER IF EXISTS regr_lr_block_i; DROP TRIGGER IF EXISTS regr_lr_block_u;");
};

// ── U 순수 함수 — 묶음(2분 폭)·자기 시각·연기 하한·정산 기준 회피 (R20: 횟수·꼬리 묶음 없음) ─────────────────────
{
  const W = lr.RESUME_GROUP_WINDOW_MS;
  const T = 10 * DAY;
  const it = (label: string, wakeAt?: number, extra: Record<string, unknown> = {}): { kind: "job"; at: number; label: string; wakeAt?: number } =>
    ({ kind: "job", at: 0, label, ...(wakeAt !== undefined ? { wakeAt, readyAt: wakeAt } : {}), ...extra });
  const first = lr.placeLimitItems([], [it("x")], T);
  const joinLater = lr.placeLimitItems([it("p", T)], [it("x")], T + W); // 폭 끝(같음 포함) — 묶음을 늦은 쪽으로
  const joinEarlier = lr.placeLimitItems([it("p", T)], [it("x")], T - MIN); // 폭 안 이른 쪽 — 묶음 시각 = 가장 늦은 자기 시각(T)
  const apart = lr.placeLimitItems([it("p", T)], [it("x")], T + W + 1); // 폭 밖 — 따로 깨움
  // ★R20 — 서로 먼 넷은 몇 개든 각자 자기 시각(옛 상한 꼬리 묶음 없음)
  const four = lr.placeLimitItems([it("a", T), it("b", T + DAY), it("c", T + 2 * DAY)], [it("x")], T + 3 * DAY);
  const held = lr.placeLimitItems([it("h", T, { holdUntil: T + 5 * DAY })], [it("x")], T + DAY); // 사용자 연기 하한은 지킨다
  const avoided = lr.placeLimitItems([], [it("x")], T, undefined, T); // 정산 기준과 같은 깨움은 +1ms
  const strip = lr.placeLimitItems([], [{ ...it("y"), holdUntil: T + DAY } as never], T); // 넣는 항목의 옛 연기는 버린다
  const past = lr.placeLimitItems([it("old", T - DAY)], [it("x")], T + DAY, T); // 지난 대기는 «지금» 으로(앞당기지만 지금보다 앞은 아님)
  const all = [first, joinLater, joinEarlier, apart, four];
  const readyOf = [T, T + W, T - MIN, T + W + 1, T + 3 * DAY];
  const rel0 = (r: { items: Array<{ wakeAt?: number }> }): number[] => r.items.map((i) => (i.wakeAt as number) - T);
  out.unit = {
    first: { wakeAt: first.wakeAt - T, items: rel0(first) },
    joinLater: { wakeAt: joinLater.wakeAt - T, items: rel0(joinLater) },
    joinEarlier: { wakeAt: joinEarlier.wakeAt - T, items: rel0(joinEarlier) },
    apart: { wakeAt: apart.wakeAt - T, items: rel0(apart) },
    four: { wakeAt: four.wakeAt - T, items: rel0(four).map((m) => m / DAY) },
    held: rel0(held).map((m) => m / DAY), avoided: avoided.wakeAt - T, stripHold: strip.items[0]?.holdUntil ?? null, past: rel0(past).map((m) => m / DAY),
    // 어느 경우도 새 항목을 자기 시각(readyAt)보다 일찍 깨우지 않고, 항목을 버리지 않는다.
    neverEarly: all.every((r, i) => r.wakeAt >= readyOf[i]! && r.items[r.items.length - 1]!.readyAt === readyOf[i]),
    neverDrop: all.every((r, i) => r.items.length === [1, 2, 2, 2, 4][i]),
    noKeys: all.every((r) => Object.keys(r).sort().join() === "items,wakeAt"),
  };
  // 안내 줄 — 걸었으면 시각 한 줄(묶음으로 늦어도 실제 깨움)
  const now = Date.now();
  const at = (n: number): string => translate("srv.limitResume.at", { when: formatResetAt(n * MIN, now), id: 1 });
  out.noteLine = {
    armed: lr.resumeNoteLine({ kind: "armed", scheduleId: 1, wakeAt: now + 10 * MIN, readyAt: now + 8 * MIN }, now) === at(10),
  };
}

// ── F1 #67 순서 — 긴 대기 먼저, 짧은 대기 나중 → 짧은 것만 제때 · 긴 것은 자기 시각에 남는다 ────────────────
const mixed = async (tag: string, longFirst: boolean): Promise<Record<string, unknown>> => {
  const s = newSession(tag);
  const t0 = Date.now();
  const errBefore = errors.length;
  const a = longFirst ? await failJob("긴대기", s, t0 + 4 * DAY) : await failJob("짧은대기", s, t0 + 6 * MIN);
  const b = longFirst ? await failJob("짧은대기", s, t0 + 6 * MIN) : await failJob("긴대기", s, t0 + 4 * DAY);
  const shortNote = (longFirst ? b.note : a.note) as { kind: string; scheduleId: number; wakeAt: number; readyAt?: number };
  const id = timersOf(s)[0] ?? -1;
  const row0 = getSchedule(id);
  const before = {
    timers: timersOf(s).length, runAtMin: rel(row0?.runAt, t0),
    shortNoteMin: rel(shortNote.wakeAt, t0), shortLineIsAt: !lr.resumeNoteLine(shortNote as never, t0).includes("\n"),
    promptShort: (row0?.prompt ?? "").includes("짧은대기"), promptLong: (row0?.prompt ?? "").includes("긴대기"),
    waits: (getLimitResume(s)?.items ?? []).map((i) => ({ n: i.label, wake: rel(i.wakeAt, t0) })),
  };
  const w1 = await fireAndSettle(id);
  const row1 = getSchedule(id);
  const st1 = getLimitResume(s);
  const after1 = {
    turns: w1.n, hasShort: w1.text.includes("짧은대기"), hasLong: w1.text.includes("긴대기"),
    rowKept: row1 !== undefined, enabled: row1?.enabled ?? null, runAtMin: rel(row1?.runAt, t0), lastStatus: row1?.lastStatus ?? null,
    promptLong: (row1?.prompt ?? "").includes("긴대기"), promptShort: (row1?.prompt ?? "").includes("짧은대기"),
    items: names(st1?.items), claimed: st1?.claimed ?? null, claimedItems: st1?.claimedItems.length ?? -1, timers: timersOf(s).length,
  };
  const w2 = await fireAndSettle(id);
  const after2 = { turns: w2.n, hasLong: w2.text.includes("긴대기"), hasShort: w2.text.includes("짧은대기"), rowGone: getSchedule(id) === undefined, items: names(getLimitResume(s)?.items) };
  return { before, after1, after2, schedulerErrors: errors.length - errBefore };
};
out.longFirst = await mixed("long-first", true);
out.shortFirst = await mixed("short-first", false);

// ── F3 같은 시각 둘 → 한 묶음·한 턴 ─────────────────────────────────────────────
{
  const s = newSession("same");
  const t0 = Date.now();
  await failJob("같은1", s, t0 + 6 * MIN);
  await failJob("같은2", s, t0 + 6 * MIN);
  const id = timersOf(s)[0] ?? -1;
  const waits = (getLimitResume(s)?.items ?? []).map((i) => rel(i.wakeAt, t0));
  const w = await fireAndSettle(id);
  out.same = { waits, timers: 1, turns: w.n, both: w.text.includes("같은1") && w.text.includes("같은2"), rowGone: getSchedule(id) === undefined };
}

// ── F4 재개 턴 도중 재시작 — R20: 맡은 짧은 묶음은 실행 여부를 몰라 되돌리지 않는다(자동 반복 없음) · 긴 것은 자기 시각 그대로 ─────────────────
{
  const s = newSession("restart");
  const t0 = Date.now();
  await failJob("긴대기", s, t0 + 4 * DAY);
  await failJob("짧은대기", s, t0 + 6 * MIN);
  const id = timersOf(s)[0] ?? -1;
  lr.claimLimitResume(id, s); // 재개 턴이 시작했다
  const mid = { claimed: names(getLimitResume(s)?.claimedItems), items: names(getLimitResume(s)?.items), runAtMin: rel(getSchedule(id)?.runAt, t0) };
  lr.resetLimitResumeClaims(); // 그리고 데몬이 죽었다 → 부팅
  const st = getLimitResume(s);
  const row = getSchedule(id);
  const boot = { items: names(st?.items), claimed: st?.claimed ?? null, runAtMin: rel(row?.runAt, t0), promptShort: (row?.prompt ?? "").includes("짧은대기"), promptLong: (row?.prompt ?? "").includes("긴대기") };
  const w = await fireAndSettle(id);
  out.restart = { mid, boot, fire: { hasShort: w.text.includes("짧은대기"), hasLong: w.text.includes("긴대기"), left: names(getLimitResume(s)?.items), rowGone: getSchedule(id) === undefined } };
  lr.cancelLimitResume(s);
}

// ── F5 `/stop` — 두 묶음 모두 취소(가장 이른 시각을 알린다) · F5b 패널 삭제 뒤 새 실패는 새 행에 그 항목만 ─────────────
{
  const s = newSession("stop");
  const t0 = Date.now();
  await failJob("긴대기", s, t0 + 4 * DAY);
  await failJob("짧은대기", s, t0 + 6 * MIN);
  const id = timersOf(s)[0] ?? -1;
  const c = lr.cancelLimitResume(s);
  out.stop = { whenMin: rel(c?.wakeAt, t0), rowGone: getSchedule(id) === undefined, items: names(getLimitResume(s)?.items), timers: timersOf(s).length };
  const s2 = newSession("panel-delete");
  await failJob("긴대기", s2, t0 + 4 * DAY);
  await failJob("짧은대기", s2, t0 + 6 * MIN);
  const id2 = timersOf(s2)[0] ?? -1;
  deleteSchedule(id2); // 사용자가 패널 ⏱ 멈추기
  bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id: id2, action: "delete" } });
  await failJob("삭제뒤", s2, t0 + 6 * MIN);
  const fresh = timersOf(s2);
  out.panelDelete = { timers: fresh.length, newRow: fresh[0] !== id2, items: names(getLimitResume(s2)?.items) };
  lr.cancelLimitResume(s2);
}

// ── F6 옛 형식(시각 없는 항목) — 그 행의 시각으로 읽는다: 혼자면 종전처럼 한 번에, 새 짧은 실패는 따로 먼저 ─────────────
{
  const legacy = (s: string, runAt: number): number => {
    const items = [{ kind: "job" as const, at: Date.now(), label: "옛A", jobId: "old-a" }, { kind: "turn" as const, at: Date.now(), text: "옛B" }];
    const id = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: lr.buildResumePrompt(items), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt, originThreadKey: s }).id;
    putLimitResume({ threadKey: s, scheduleId: id, items, claimedItems: [], claimed: false });
    bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id, action: "enable" } });
    return id;
  };
  const sA = newSession("legacy-alone");
  const t0 = Date.now();
  const idA = legacy(sA, t0 + 30 * MIN);
  const statusOld = lr.limitResumeStatusOf(sA, "old-a");
  const wA = await fireAndSettle(idA);
  const alone = { turns: wA.n, both: wA.text.includes("옛A") && wA.text.includes("옛B"), rowGone: getSchedule(idA) === undefined, statusMin: statusOld.kind === "waiting" ? rel(statusOld.runAt, t0) : statusOld.kind };
  const sB = newSession("legacy-mixed");
  const idB = legacy(sB, t0 + 30 * MIN);
  await failJob("새짧은", sB, t0 + MIN);
  const rowB = getSchedule(idB);
  const mixedBefore = { runAtMin: rel(rowB?.runAt, t0), waits: (getLimitResume(sB)?.items ?? []).map((i) => ({ n: i.label ?? i.text, wake: rel(i.wakeAt, t0) })) };
  const w1 = await fireAndSettle(idB);
  const w2 = await fireAndSettle(idB);
  out.legacy = {
    alone,
    mixed: { before: mixedBefore, first: { new: w1.text.includes("새짧은"), old: w1.text.includes("옛A") || w1.text.includes("옛B") }, second: { both: w2.text.includes("옛A") && w2.text.includes("옛B"), new: w2.text.includes("새짧은") }, rowGone: getSchedule(idB) === undefined },
  };
}

// ── F7 R24 횟수 제한 없음 — 사람 메시지 없이 독립 작업 A·B·C 를 차례로 전달한 뒤 처음 한도에 걸린 독립 D(와 같은 시각의 별개 작업 D2)도
//  제 시각(약 7분)에 걸리고 한 차례에 둘 다 전달된다(④ 같은 시각의 별개 작업 보존). 대기가 빈 경우(empty)와 더 늦은 예약(긴대기)이 남은 경우(long) 둘 다.
//  긴 것은 그 시각 그대로 남는다 ─────────
const loopCase = async (tag: string, withLong: boolean): Promise<Record<string, unknown>> => {
  const s = newSession(tag);
  const t0 = Date.now();
  if (withLong) await failJob("긴대기", s, t0 + 4 * DAY);
  const trace: Array<{ kind: string; wakeMin: number | null; oneLine: boolean; runAtMin: number | null; turns: number; ran: boolean }> = [];
  for (let k = 1; k <= 4; k += 1) {
    const r = await failJob(`반복${k}`, s, Date.now() + 5 * MIN);
    const ids = [r.id];
    if (k === 4) ids.push((await failJob(`반복${k}짝`, s, Date.now() + 5 * MIN)).id); // 같은 시각의 별개 작업
    // 전달 판정은 라벨 포함이 아니라 고유 jobId 로 각각 — «반복4» 는 «반복4짝» 에 들어 있어 D 가 빠져도 통과했다(R25)
    const once = (text: string, jobId: string): boolean => text.split(`(jobId ${jobId},`).length === 2;
    const note = r.note as { kind: string; wakeAt: number; readyAt?: number } | null;
    const id = timersOf(s)[0] ?? -1;
    const runAtMin = rel(getSchedule(id)?.runAt, t0);
    const w = id > 0 ? await fireAndSettle(id) : { text: "", n: 0 }; // 짧은 깨움이 돌았다(재개 턴은 성공 — 다음 반복은 새 일)
    trace.push({
      kind: note?.kind ?? "none", wakeMin: rel(note?.wakeAt, t0), oneLine: note !== null && !lr.resumeNoteLine(note as never).includes("\n"), runAtMin,
      turns: w.n, ran: ids.every((jobId) => once(w.text, jobId)),
    });
  }
  return { trace, items: names(getLimitResume(s)?.items), timers: timersOf(s).length, waits: (getLimitResume(s)?.items ?? []).map((i) => rel(i.wakeAt, t0)) };
};
out.loop = { empty: await loopCase("loop-empty", false), long: await loopCase("loop-long", true) };
for (const s of sessions.filter((k) => k.endsWith("loop-long"))) lr.cancelLimitResume(s);

// ── F8 재개 턴 자신이 다시 한도(남은 긴 깨움 있음) → 맡은 것이 새 시각으로 대기 · R24: 사람 메시지 없이 다섯 번 연속 다시 한도여도 매번 다시 건다(② 같은 작업) ·
//  여섯 번째 차례가 성공하면 그 일만 끝나고 긴 것은 그대로 · 정산 0 ─────────────
{
  const s = newSession("own");
  const t0 = Date.now();
  const errBefore = errors.length;
  await failJob("긴대기", s, t0 + 4 * DAY);
  await failJob("A작업", s, t0 + 6 * MIN);
  const id = timersOf(s)[0] ?? -1;
  const round = async (): Promise<Record<string, unknown>> => {
    plans.push({ kind: "limit", resumeAt: () => Date.now() + 5 * MIN });
    await fireAndSettle(id);
    const st = getLimitResume(s);
    const row = getSchedule(id);
    const text = failTexts[failTexts.length - 1] ?? "";
    return {
      items: names(st?.items), claimed: st?.claimed ?? null, runAtMin: rel(row?.runAt, t0), rowKept: row !== undefined,
      enabled: row?.enabled ?? null, lastStatus: row?.lastStatus ?? null, armedInText: text.includes(`/schedule delete ${id}`),
    };
  };
  const rounds: Array<Record<string, unknown>> = [];
  for (let k = 0; k < 5; k += 1) rounds.push(await round());
  const last = await fireAndSettle(id); // 여섯 번째 차례 — 성공
  const row = getSchedule(id);
  out.own = {
    rounds, last: { turns: last.n, hasA: last.text.includes("A작업"), hasLong: last.text.includes("긴대기"), items: names(getLimitResume(s)?.items), rowKept: row !== undefined, runAtMin: rel(row?.runAt, t0) },
    schedulerErrors: errors.length - errBefore,
  };
  lr.cancelLimitResume(s);
}

// ── F8b 재개 턴이 한도 아닌 이유로 실패(남은 긴 깨움 있음) → 남은 깨움은 그대로 · 실패한 항목을 다시 걸지 않는다 ─────────────
{
  const s = newSession("boom");
  const t0 = Date.now();
  await failJob("긴대기", s, t0 + 4 * DAY);
  await failJob("짧은대기", s, t0 + 6 * MIN);
  const id = timersOf(s)[0] ?? -1;
  plans.push({ kind: "boom" });
  await fireAndSettle(id);
  const row = getSchedule(id);
  out.boom = { rowKept: row !== undefined, enabled: row?.enabled ?? null, runAtMin: rel(row?.runAt, t0), items: names(getLimitResume(s)?.items), claimed: getLimitResume(s)?.claimed ?? null };
  lr.cancelLimitResume(s);
}

// ── F10 재전달 상태 — 이 작업 항목의 시각(행의 시각이 아니라) · 작업 통지의 «풀립니다» 는 이 실패의 시각 ─────────────
{
  const s = newSession("status");
  const t0 = Date.now();
  const L = await failJob("긴대기", s, t0 + 4 * DAY);
  const Sh = await failJob("짧은대기", s, t0 + 6 * MIN);
  const stL = lr.limitResumeStatusOf(s, L.id);
  const stS = lr.limitResumeStatusOf(s, Sh.id);
  const waitNotice = wj.renderJobNotice({ label: "x", status: "failed", error: "429", limit: { kind: "waiting", scheduleId: 9, runAt: t0 + 4 * DAY, readyAt: t0 + 8 * MIN } }, t0);
  const armedNotice = wj.renderJobNotice({ label: "x", status: "failed", error: "429", limit: { kind: "armed", scheduleId: 9, wakeAt: t0 + 4 * DAY, readyAt: t0 + 8 * MIN } }, t0);
  out.status = {
    L: stL.kind === "waiting" ? { runAtMin: rel(stL.runAt, t0), readyMin: rel(stL.readyAt, t0) } : stL.kind,
    S: stS.kind === "waiting" ? { runAtMin: rel(stS.runAt, t0), readyMin: rel(stS.readyAt, t0) } : stS.kind,
    waitReleaseSoon: waitNotice.includes(translate("srv.job.error.limitPaused", { when: "약 6분 후" })),
    armedReleaseSoon: armedNotice.includes(translate("srv.job.error.limitPaused", { when: "약 6분 후" })),
    waitNoticeHead: waitNotice.slice(0, 260),
  };
  lr.cancelLimitResume(s);
}

// ── F11 둘 다 이미 지난 시각(데몬이 꺼져 있었다) → 가장 이른 묶음 한 턴 → 남은 묶음 한 턴 · 각 항목 정확히 한 번 ─────────────
{
  const s = newSession("both-due");
  const now = Date.now();
  const items = [
    { kind: "job" as const, at: now, label: "지난1", jobId: "due-1", readyAt: now - 60 * MIN, wakeAt: now - 60 * MIN },
    { kind: "job" as const, at: now, label: "지난2", jobId: "due-2", readyAt: now - 30 * MIN, wakeAt: now - 30 * MIN },
  ];
  const id = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: lr.buildResumePrompt(lr.limitItemsDueAt(items, now - 60 * MIN)), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: now - 60 * MIN, originThreadKey: s }).id;
  putLimitResume({ threadKey: s, scheduleId: id, items, claimedItems: [], claimed: false });
  const before = turns.length;
  const errBefore = errors.length;
  bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id, action: "enable" } });
  await until(() => turns.length - before >= 2 && getSchedule(id) === undefined, 4000);
  await sleep(200);
  const mine = turns.slice(before).filter((t) => t.session === s);
  out.bothDue = {
    turns: mine.length, first1: (mine[0]?.text ?? "").includes("지난1"), first2: (mine[0]?.text ?? "").includes("지난2"),
    second2: (mine[1]?.text ?? "").includes("지난2"), second1: (mine[1]?.text ?? "").includes("지난1"),
    rowGone: getSchedule(id) === undefined, schedulerErrors: errors.length - errBefore,
  };
}

// ── R1 부팅 — 꺼져 있는 동안 가장 이른 묶음이 24시간 넘게 지났고 아직 안 온 묶음이 같은 행에 있다 → 지난 것을 지금으로 당겨 «오래 놓침» 규칙이 남은 묶음까지 끄지 않게 ─────────────
{
  const boot = async (tag: string, claimedBack: boolean): Promise<Record<string, unknown>> => {
    const s = newSession(tag);
    const now = Date.now();
    const past = { kind: "job" as const, at: now, label: "과거묶음", jobId: `${tag}-p`, readyAt: now - 25 * 60 * MIN, wakeAt: now - 25 * 60 * MIN };
    const ahead = { kind: "job" as const, at: now, label: "미래묶음", jobId: `${tag}-a`, readyAt: now + 4 * DAY, wakeAt: now + 4 * DAY };
    // claimedBack: 재개 턴이 지난 묶음을 맡은 채 끊겼다(넘겨받기가 행을 남은 묶음 시각으로 옮겨 둔 상태).
    const rowAt = claimedBack ? ahead.wakeAt : past.wakeAt;
    const id = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: lr.buildResumePrompt(lr.limitItemsDueAt(claimedBack ? [ahead] : [past, ahead], rowAt)), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: rowAt, originThreadKey: s }).id;
    putLimitResume({ threadKey: s, scheduleId: id, items: claimedBack ? [ahead] : [past, ahead], claimedItems: claimedBack ? [past] : [], claimed: claimedBack });
    lr.resetLimitResumeClaims();
    const row0 = getSchedule(id);
    const pulled = { runAtNow: Math.abs((row0?.runAt ?? 0) - Date.now()) < MIN, promptPast: (row0?.prompt ?? "").includes("과거묶음"), promptAhead: (row0?.prompt ?? "").includes("미래묶음") };
    // 당긴 항목의 재전달 안내 — 대기 상태로 읽혀 안내가 나온다(R24: 횟수 안내 문구는 없어졌다).
    const stPast = lr.limitResumeStatusOf(s, past.jobId);
    const pastNotice = stPast.kind === "waiting" ? wj.renderJobNotice({ label: "x", status: "failed", error: "429", limit: stPast }, Date.now()) : "";
    const statusOk = stPast.kind === "waiting" && pastNotice !== "";
    const errBefore = errors.length;
    const w = await fireAndSettle(id);
    const row1 = getSchedule(id);
    const r = {
      pulled, statusOk, turns: w.n, ranPast: w.text.includes("과거묶음"), ranAhead: w.text.includes("미래묶음"),
      rowKept: row1 !== undefined, enabled: row1?.enabled ?? null, runAtDay: rel(row1?.runAt, now) === 4 * 24 * 60, left: names(getLimitResume(s)?.items), schedulerErrors: errors.length - errBefore,
    };
    lr.cancelLimitResume(s);
    return r;
  };
  const pending = await boot("boot-pending", false);
  const claimed = await boot("boot-claimed", true);
  // 지난 것만 있는 행(종전 단일 묶음) — 부팅은 손대지 않고 «오래 놓침» 판정은 실행기 몫 그대로(K2 D3).
  const s = newSession("boot-alone");
  const now = Date.now();
  const only = [{ kind: "job" as const, at: now, label: "혼자지난", jobId: "alone-p", readyAt: now - 25 * 60 * MIN, wakeAt: now - 25 * 60 * MIN }];
  const id = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: lr.buildResumePrompt(only), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: now - 25 * 60 * MIN, originThreadKey: s }).id;
  putLimitResume({ threadKey: s, scheduleId: id, items: only, claimedItems: [], claimed: false });
  lr.resetLimitResumeClaims();
  const untouched = getSchedule(id)?.runAt === now - 25 * 60 * MIN;
  const before = turns.length;
  bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id, action: "enable" } });
  await sleep(300);
  out.boot = { pending, claimed, alone: { untouched, enabled: getSchedule(id)?.enabled ?? null, turns: turns.length - before } };
}

// ── R2 묶음이 사슬처럼 늘지 않는다 — 2분 간격 실패 넷 → 어느 항목도 자기 시각에서 묶음 폭 넘게 늦지 않고, «횟수를 다 써서 미뤘다» 를 잘못 말하지 않는다 ─────────────
{
  const s = newSession("chain");
  const t0 = Date.now();
  const notes: Array<{ wakeAt: number; readyAt?: number }> = [];
  for (let k = 0; k < 4; k += 1) notes.push((await failJob(`사슬${k}`, s, t0 + (10 + 2 * k) * MIN)).note as { wakeAt: number; readyAt?: number });
  const items = getLimitResume(s)?.items ?? [];
  const W = lr.RESUME_GROUP_WINDOW_MS;
  out.chain = {
    groups: [...new Set(items.map((i) => rel(i.wakeAt, t0)))],
    maxLateMs: Math.max(...items.map((i) => (i.wakeAt as number) - (i.readyAt as number))) <= W,
    oneLine: notes.every((n) => !lr.resumeNoteLine(n as never, t0).includes("\n")),
    noteMatchesItem: notes.every((n, k) => n.wakeAt <= (items[k]?.wakeAt as number)),
  };
  lr.cancelLimitResume(s);
}

// ── `move_here` 는 진짜 도구로(그 대화의 턴에서 부른 것과 같다) — 행과 재개 상태가 한 트랜잭션으로 옮겨 간다(2026-12-21 R7) ─────────────
type Tools = Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: { text: string }[] }> }>;
const mcpMod = await loadPluginModule<{ createSchedulerMcpServer: (h?: unknown) => { instance: unknown } }>("../../../plugins/scheduler/src/mcp.ts");
const callTool = async (session: string, name: string, args: unknown): Promise<Record<string, unknown>> => {
  const tools = (mcpMod.createSchedulerMcpServer({ turnSession: () => session }).instance as { _registeredTools: Tools })._registeredTools;
  return JSON.parse((await tools[name]!.handler(args, {})).content[0]!.text) as Record<string, unknown>;
};
const moveHere = (id: number, to: string): Promise<Record<string, unknown>> => callTool(to, "update_schedule", { id, move_here: true });
const countIn = (texts: string[], w: string): number => texts.filter((t) => t.includes(w)).length;
/** 그 행이 없어질 때까지(최대 n번) 울린다 — 돈 턴의 글. */
const fireUntilGone = async (id: number, n = 4): Promise<string[]> => {
  const start = turns.length;
  for (let k = 0; k < n && getSchedule(id) !== undefined; k += 1) await fireAndSettle(id);
  return turns.slice(start).map((t) => t.text);
};

// ── R4 `move_here` — 묶음이 둘인 타이머를 다른 대화로 옮겼다 → 상태도 그 대화로 · 그 자리에서 두 묶음 각각 한 번 · 옛 대화의 새 실패는 새 고리 ─────────────
{
  const other = newSession("moved-to");
  // R4a 옮긴 행이 두 묶음을 다 돈다 · 상태는 옮긴 순간 목적 대화로(옛 대화는 비움)
  const s = newSession("move-a");
  const t0 = Date.now();
  await failJob("짧은대기", s, t0 + 6 * MIN);
  await failJob("긴대기", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  const mv = await moveHere(id, other);
  const moved = { ok: mv.ok === true, dstState: getLimitResume(other)?.scheduleId === id, dstItems: names(getLimitResume(other)?.items), srcState: getLimitResume(s)?.scheduleId ?? null, srcItems: names(getLimitResume(s)?.items) };
  const w1 = await fireAndSettle(id);
  const mid = { rowKept: getSchedule(id) !== undefined, runAtDay: rel(getSchedule(id)?.runAt, t0) === 4 * 24 * 60 + 2, promptLong: (getSchedule(id)?.prompt ?? "").includes("긴대기") };
  const w2 = await fireAndSettle(id);
  const a = {
    moved, first: { short: w1.text.includes("짧은대기"), long: w1.text.includes("긴대기"), session: turns[turns.length - 2]?.session === other },
    mid, second: { long: w2.text.includes("긴대기"), short: w2.text.includes("짧은대기") }, rowGone: getSchedule(id) === undefined,
  };
  // R4b 옮긴 뒤 옛 대화에 새 실패 → 옛 대화는 새 행에 그것만(새 고리) · 옮긴 행은 두 묶음 그대로 · 어느 것도 두 번 돌거나 사라지지 않는다
  const s2 = newSession("move-b");
  await failJob("짧은대기", s2, t0 + 6 * MIN);
  await failJob("긴대기", s2, t0 + 4 * DAY);
  const id2 = timersOf(s2)[0] ?? -1;
  await moveHere(id2, other);
  await failJob("새실패", s2, t0 + 6 * MIN);
  const fresh = timersOf(s2);
  const id3 = fresh[0] ?? -1;
  const after = { newRow: fresh.length === 1 && id3 !== id2, items: names(getLimitResume(s2)?.items), movedItems: names(getLimitResume(other)?.items), otherTimers: timersOf(other).length };
  const all = [...(await fireUntilGone(id2)), ...(await fireUntilGone(id3))];
  out.move = { a, b: { after, fires: all.length, short: countIn(all, "짧은대기"), long: countIn(all, "긴대기"), fresh: countIn(all, "새실패"), gone: getSchedule(id2) === undefined && getSchedule(id3) === undefined } };
}

// ── R4c 옮겨 온 타이머의 `/stop` — 재개 턴 도중(남은 묶음을 같은 행에 다시 건 상태)·대기 중 둘 다 이 대화가 지운다 · 옛 대화는 못 지운다 ─────────────
{
  const t0 = Date.now();
  const dst = newSession("stop-moved-dst");
  const s = newSession("stop-moved-src");
  await failJob("짧은대기", s, t0 + 6 * MIN);
  await failJob("긴대기", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  await moveHere(id, dst);
  plans.push({ kind: "stop" });
  const w = await fireAndSettle(id);
  const during = { short: w.text.includes("짧은대기"), long: w.text.includes("긴대기"), cancelledMin: rel(stopResults[stopResults.length - 1]?.wakeAt, t0), rowGone: getSchedule(id) === undefined, items: names(getLimitResume(dst)?.items), claimed: getLimitResume(dst)?.claimed ?? null };
  const dst2 = newSession("stop-moved-dst2");
  const s2 = newSession("stop-moved-src2");
  await failJob("짧은대기", s2, t0 + 6 * MIN);
  await failJob("긴대기", s2, t0 + 4 * DAY);
  const id2 = timersOf(s2)[0] ?? -1;
  await moveHere(id2, dst2);
  const fromOld = lr.cancelLimitResume(s2);
  const keptAfterOld = getSchedule(id2) !== undefined;
  const fromDst = lr.cancelLimitResume(dst2);
  out.stopMoved = { during, waiting: { fromOld: fromOld === undefined, keptAfterOld, fromDstMin: rel(fromDst?.wakeAt, t0), rowGone: getSchedule(id2) === undefined, items: names(getLimitResume(dst2)?.items) } };
}

// ── R4d 옮겨 온 타이머의 재개 턴이 다시 한도 → 맡은 목록·횟수가 그 대화의 상태(같은 행)로 · 그 대화에 타이머가 하나 더 생기지 않는다 ─────────────
{
  const t0 = Date.now();
  const dst = newSession("relimit-moved-dst");
  const s = newSession("relimit-moved-src");
  await failJob("짧은대기", s, t0 + 6 * MIN);
  await failJob("긴대기", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  await moveHere(id, dst);
  plans.push({ kind: "limit", resumeAt: () => Date.now() + 5 * MIN });
  await fireAndSettle(id);
  const st = getLimitResume(dst);
  const row = getSchedule(id);
  out.relimitMoved = {
    items: names(st?.items), turnItem: (st?.items ?? []).some((i) => i.kind === "turn"), claimed: st?.claimed ?? null, sameRow: st?.scheduleId === id,
    rowAtMin: rel(row?.runAt, t0), enabled: row?.enabled ?? null, dstTimers: timersOf(dst).length, srcState: getLimitResume(s)?.scheduleId ?? null,
    promptShort: (row?.prompt ?? "").includes("짧은대기"), promptLong: (row?.prompt ?? "").includes("긴대기"),
  };
  lr.cancelLimitResume(dst);
}

// ── R4f 옮겨 나간 뒤 옛 대화의 새 실패는 새 행(옮겨 간 재개와 무관) · 옮긴 행은 자기 글대로 한 번 ─────────────
{
  const t0 = Date.now();
  const dst = newSession("arms-split-dst");
  const s = newSession("arms-split-src");
  await failJob("멀리", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  await moveHere(id, dst);
  const r = await failJob("새일", s, t0 + 6 * MIN);
  const fresh = timersOf(s);
  const id2 = fresh[0] ?? -1;
  const before = { note: (r.note as { kind?: string } | null)?.kind ?? null, newRow: fresh.length === 1 && id2 !== id, items: names(getLimitResume(s)?.items), movedKept: getSchedule(id)?.originThreadKey === dst };
  const wMoved = await fireAndSettle(id);
  const wNew = getSchedule(id2) !== undefined ? await fireAndSettle(id2) : { text: "", n: 0 };
  out.armsSplit = {
    before, moved: { turns: wMoved.n, far: wMoved.text.includes("멀리"), fresh: wMoved.text.includes("새일"), gone: getSchedule(id) === undefined },
    own: { turns: wNew.n, fresh: wNew.text.includes("새일"), far: wNew.text.includes("멀리"), gone: getSchedule(id2) === undefined },
  };
}

// ── R8 `move_here` 의 소유 — 목적 대화의 다른 실패는 옮겨 온 행에(세션당 하나) · 연쇄 이동 · 목적 대화에 기존 재개 · 도는 재개 턴 · 사용자 변경 · 부팅의 옛 행 ─────────────
{
  const t0 = Date.now();
  // a 옮긴 뒤 목적 대화의 다른 실패 → 같은 행에 · 세 항목 각각 한 번 · 전부 목적 대화에서
  const dst = newSession("own-dst");
  const s = newSession("own-src");
  await failJob("짧은대기", s, t0 + 6 * MIN);
  await failJob("긴대기", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  await moveHere(id, dst);
  const fj = await failJob("목적실패", dst, t0 + 30 * MIN);
  const st = getLimitResume(dst);
  const stat = lr.limitResumeStatusOf(dst, fj.id);
  const before = { dstTimers: timersOf(dst).length, sameRow: st?.scheduleId === id, srcState: getLimitResume(s)?.scheduleId ?? null, items: names(st?.items), statusMin: stat.kind === "waiting" ? rel(stat.runAt, t0) : stat.kind };
  const startA = turns.length;
  await fireUntilGone(id);
  const tA = turns.slice(startA);
  const a = { before, fires: tA.length, short: countIn(tA.map((t) => t.text), "짧은대기"), long: countIn(tA.map((t) => t.text), "긴대기"), dstFail: countIn(tA.map((t) => t.text), "목적실패"), allDst: tA.every((t) => t.session === dst), rowGone: getSchedule(id) === undefined };

  // b 연쇄 이동(GPT ⑤) — B 의 자기 재개를 C 로 옮긴 뒤 A 의 재개를 B 로 → B 의 다른 실패는 A 에서 온 행에 · B·C 각각 타이머 하나 · 모두 한 번
  const sA = newSession("chain-a");
  const sB = newSession("chain-b");
  const sC = newSession("chain-c");
  await failJob("B짧은", sB, t0 + 6 * MIN);
  await failJob("B긴", sB, t0 + 4 * DAY);
  const idB = timersOf(sB)[0] ?? -1;
  await failJob("A짧은", sA, t0 + 10 * MIN);
  await failJob("A긴", sA, t0 + 3 * DAY);
  const idA = timersOf(sA)[0] ?? -1;
  const m1 = await moveHere(idB, sC);
  const m2 = await moveHere(idA, sB);
  await failJob("B새실패", sB, t0 + 2 * DAY);
  const bMid = {
    moves: [m1.ok, m2.ok], bTimers: timersOf(sB).length, cTimers: timersOf(sC).length, aTimers: timersOf(sA).length,
    bRow: getLimitResume(sB)?.scheduleId === idA, cRow: getLimitResume(sC)?.scheduleId === idB, bItems: names(getLimitResume(sB)?.items), aState: getLimitResume(sA)?.scheduleId ?? null,
  };
  const tBc = [...(await fireUntilGone(idA)), ...(await fireUntilGone(idB))];
  const b = { mid: bMid, each: ["A짧은", "A긴", "B새실패", "B짧은", "B긴"].map((w) => countIn(tBc, w)), gone: getSchedule(idA) === undefined && getSchedule(idB) === undefined };

  // c 목적 대화에 살아 있는 자기 재개(GPT ⑥) — 옮기지 않는다(거절 · 두 행·두 상태 그대로) → 옛 대화의 새 실패는 자기 행에 · 목적 대화의 `/stop` 은 자기 행만 · 각 한 번
  const dC = newSession("busy-dst");
  const sC2 = newSession("busy-src");
  await failJob("목적자기", dC, t0 + 10 * MIN);
  const ownC = timersOf(dC)[0] ?? -1;
  await failJob("옛짧은", sC2, t0 + 6 * MIN);
  await failJob("옛긴", sC2, t0 + 3 * DAY);
  const idC = timersOf(sC2)[0] ?? -1;
  const refused = await moveHere(idC, dC);
  const cAfter = {
    error: refused.error ?? null, conflictNamed: String(refused.detail ?? "").includes(`#${ownC}`), rowStays: getSchedule(idC)?.originThreadKey === sC2,
    srcRow: getLimitResume(sC2)?.scheduleId === idC, dstRow: getLimitResume(dC)?.scheduleId === ownC, dTimers: timersOf(dC).length,
  };
  await failJob("옛새일", sC2, t0 + 7 * MIN);
  await failJob("목적새", dC, t0 + 11 * MIN);
  const cMid = { srcTimers: timersOf(sC2).length, srcItems: names(getLimitResume(sC2)?.items), dTimers: timersOf(dC).length, dItems: names(getLimitResume(dC)?.items) };
  const dStop = lr.cancelLimitResume(dC);
  const cStop = { cancelledMin: rel(dStop?.wakeAt, t0), ownGone: getSchedule(ownC) === undefined, srcKept: getSchedule(idC) !== undefined };
  const tC = await fireUntilGone(idC);
  const c = { after: cAfter, mid: cMid, stop: cStop, each: ["옛짧은", "옛새일", "옛긴", "목적자기", "목적새"].map((w) => countIn(tC, w)), gone: getSchedule(idC) === undefined };

  // d 재개 턴이 도는 사이 사용자가 그 행을 다른 대화로 옮기고 → 그 턴이 다시 한도: 맡은 짧은 것이 옮겨 간 대화의 상태(같은 행)로 · 합성 글 항목 없음 · 옛 대화는 비고 새 실패는 새 행
  const dD = newSession("run-move-dst");
  const sD = newSession("run-move-src");
  await failJob("짧은대기", sD, t0 + 6 * MIN);
  await failJob("긴대기", sD, t0 + 4 * DAY);
  const idD = timersOf(sD)[0] ?? -1;
  const startD = turns.length;
  plans.push({ kind: "fn", run: async (m) => { await moveHere(idD, dD); const t = lr.withResumeNote("⚠️ 한도", lr.noteTurnLimitStop(limitErr(Date.now() + 5 * MIN), m as never)); await m.reply(t, { turnFailed: true }); } });
  await fireAndSettle(idD);
  const stD = getLimitResume(dD);
  const dMid = { dTimers: timersOf(dD).length, sameRow: stD?.scheduleId === idD, dItems: names(stD?.items), turnItem: (stD?.items ?? []).some((i) => i.kind === "turn"), claimed: stD?.claimed ?? null, srcState: getLimitResume(sD)?.scheduleId ?? null };
  await failJob("옛새일", sD, t0 + 8 * MIN);
  const srcD = timersOf(sD);
  const dMid2 = { srcTimers: srcD.length, srcNewRow: (srcD[0] ?? idD) !== idD, srcItems: names(getLimitResume(sD)?.items) };
  await fireUntilGone(idD);
  await fireUntilGone(srcD[0] ?? -1);
  const tD = turns.slice(startD).map((t) => t.text);
  const d = { mid: dMid, mid2: dMid2, short: countIn(tD, "짧은대기"), long: countIn(tD, "긴대기"), old: countIn(tD, "옛새일"), gone: getSchedule(idD) === undefined && getSchedule(srcD[0] ?? -1) === undefined };

  // e 옮긴 행을 패널에서 지우거나 꺼 둔 뒤 목적 대화의 실패 → 되살리지 않는다(새 행에 그것만 · 꺼진 행은 그대로)
  const dE = newSession("gone-dst");
  const sE = newSession("gone-src");
  await failJob("짧은대기", sE, t0 + 6 * MIN);
  const idE = timersOf(sE)[0] ?? -1;
  await moveHere(idE, dE);
  deleteSchedule(idE);
  await failJob("목적실패", dE, t0 + 30 * MIN);
  const eDel = { dTimers: timersOf(dE).length, dItems: names(getLimitResume(dE)?.items), newRow: (getLimitResume(dE)?.scheduleId ?? idE) !== idE };
  lr.cancelLimitResume(dE);
  const dF = newSession("off-dst");
  const sF = newSession("off-src");
  await failJob("짧은대기", sF, t0 + 6 * MIN);
  const idF = timersOf(sF)[0] ?? -1;
  await moveHere(idF, dF);
  await callTool(dF, "update_schedule", { id: idF, enabled: false });
  await failJob("목적실패", dF, t0 + 30 * MIN);
  const eOff = { offKept: getSchedule(idF)?.enabled === false, dItems: names(getLimitResume(dF)?.items), newRow: (getLimitResume(dF)?.scheduleId ?? idF) !== idF };
  lr.cancelLimitResume(dF);

  // f 사용자가 옮긴 행의 글을 고친 뒤 목적 대화의 더 늦은 실패 → 행은 가장 이른 묶음으로 다시 쓰인다(종전 합침 규칙) · 그래도 각 항목 정확히 한 번
  const dG = newSession("edit-dst");
  const sG = newSession("edit-src");
  await failJob("짧은대기", sG, t0 + 6 * MIN);
  await failJob("긴대기", sG, t0 + 4 * DAY);
  const idG = timersOf(sG)[0] ?? -1;
  await moveHere(idG, dG);
  const edited = await callTool(dG, "update_schedule", { id: idG, prompt: "사용자가 고친 글 — 이어서" });
  await failJob("목적늦은", dG, t0 + 2 * DAY);
  const tG = await fireUntilGone(idG);
  const f = { edited: edited.ok === true, fires: tG.length, each: ["짧은대기", "목적늦은", "긴대기"].map((w) => countIn(tG, w)), gone: getSchedule(idG) === undefined };

  // h 이 판 이전에 옮긴 행(상태가 옛 대화에 남음 — 직접 행만 바꿔 흉내) → 부팅이 상태를 그 행의 대화로 · 목적 대화에 살아 있는 재개가 있으면 그대로 둔다
  const dH = newSession("legacy-dst");
  const sH = newSession("legacy-src");
  await failJob("옛형식", sH, t0 + 6 * MIN);
  const idH = timersOf(sH)[0] ?? -1;
  updateSchedule(idH, { originThreadKey: dH }); // 옛 판의 move_here(상태는 안 옮겼다)
  const dH2 = newSession("legacy-busy-dst");
  const sH2 = newSession("legacy-busy-src");
  await failJob("목적자기", dH2, t0 + 9 * MIN);
  const ownH2 = timersOf(dH2)[0] ?? -1;
  await failJob("옛형식2", sH2, t0 + 7 * MIN);
  const idH2 = timersOf(sH2)[0] ?? -1;
  updateSchedule(idH2, { originThreadKey: dH2 });
  lr.resetLimitResumeClaims(); // 부팅
  await failJob("목적실패", dH, t0 + 30 * MIN);
  const h = {
    migrated: getLimitResume(dH)?.scheduleId === idH, srcCleared: getLimitResume(sH)?.scheduleId ?? null, dItems: names(getLimitResume(dH)?.items), dTimers: timersOf(dH).length,
    busyKept: getLimitResume(sH2)?.scheduleId === idH2 && getLimitResume(dH2)?.scheduleId === ownH2,
  };
  // h′ 못 옮긴 옛 행의 재개 턴(목적 대화에서 돈다)이 다시 한도 → 그 실패는 **돈 대화**(목적 대화)의 자기 재개에 · 옛 대화에 새 행을 만들지 않는다
  const startH = turns.length;
  plans.push({ kind: "fn", run: async (m) => { const t = lr.withResumeNote("⚠️ 한도", lr.noteTurnLimitStop(limitErr(Date.now() + 20 * MIN), m as never)); await m.reply(t, { turnFailed: true }); } });
  await fireAndSettle(idH2);
  const hRelimit = {
    ranInDst: turns.slice(startH).every((t) => t.session === dH2) && turns.length - startH === 1,
    srcTimers: timersOf(sH2).length, dstRow: getLimitResume(dH2)?.scheduleId === ownH2, dstCount: getLimitResume(dH2)?.items.length ?? -1,
  };
  lr.cancelLimitResume(dH);
  lr.cancelLimitResume(dH2);
  lr.cancelLimitResume(sH2);
  if (getSchedule(idH2) !== undefined) deleteSchedule(idH2);

  // i 목적 대화의 자기 재개가 꺼져 있으면(사용자 취소) 살아 있는 재개가 아니다 → 옮긴다 · 꺼진 행은 그대로
  const dI = newSession("off-own-dst");
  const sI = newSession("off-own-src");
  await failJob("목적꺼짐", dI, t0 + 9 * MIN);
  const ownI = timersOf(dI)[0] ?? -1;
  await callTool(dI, "update_schedule", { id: ownI, enabled: false });
  await failJob("옮길것", sI, t0 + 6 * MIN);
  const idI = timersOf(sI)[0] ?? -1;
  const mI = await moveHere(idI, dI);
  const i = { ok: mI.ok === true, dRow: getLimitResume(dI)?.scheduleId === idI, srcCleared: getLimitResume(sI)?.scheduleId ?? null, offKept: getSchedule(ownI)?.enabled === false };
  lr.cancelLimitResume(dI);
  if (getSchedule(ownI) !== undefined) deleteSchedule(ownI);
  out.adopt = { a, b, c, d, e: { del: eDel, off: eOff }, f, h: { ...h, relimit: hRelimit }, i };
}

// ── R6 넘겨받기를 못 적으면 그 차례는 돌지 않는다(fail-closed, R7) — 행은 그대로·미뤄져 실행기가 정산 없이 다시 건다 · 재시작·다음 실패·사용자 변경·취소·일반 타이머 ─────────────
lr.__setLimitClaimRetryMsForTest(400);
/** 울렸는데 넘겨받기를 못 적은 차례 — 턴이 돌지 않고 행이 다시 미뤄질 때까지. */
const fireBlocked = async (id: number): Promise<{ n: number; errs: number }> => {
  const before = turns.length;
  const errB = errors.length;
  fireNow(id);
  await until(() => (getSchedule(id)?.runAt ?? 0) > Date.now() + 100, 2000);
  await sleep(60);
  return { n: turns.length - before, errs: errors.length - errB };
};
const rowView = (id: number, t0: number): Record<string, unknown> => {
  const r = getSchedule(id);
  return { kept: r !== undefined, enabled: r?.enabled ?? null, lastStatus: r?.lastStatus ?? null, promptShort: (r?.prompt ?? "").includes("짧은대기"), promptLong: (r?.prompt ?? "").includes("긴대기"), soon: r?.runAt != null && r.runAt - Date.now() <= 1_000 && r.runAt > t0 };
};
{
  const t0 = Date.now();
  // a 두 묶음 · 넘겨받기가 두 번 연속 실패(돌지 않음 · 행 유지) → 막힌 채 재시작(부팅 정리) → 회복 뒤 **스스로 다시 울려** 짧은 것 한 번 → 긴 것 한 번 → 지움
  const s = newSession("claim-closed");
  await failJob("짧은대기", s, t0 + 6 * MIN);
  await failJob("긴대기", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  const start = turns.length;
  blockStore();
  const b1 = await fireBlocked(id);
  const row1 = rowView(id, t0);
  const b2 = await fireBlocked(id);
  lr.resetLimitResumeClaims(); // 막힌 채 재시작
  const st1 = getLimitResume(s);
  const blocked = { b1, b2, row1, items: names(st1?.items), claimed: st1?.claimed ?? null };
  unblockStore();
  const auto = await until(() => turns.length > start, 3000); // fireNow 없이 — 실행기가 미룬 시각에 다시 건 타이머
  await sleep(200);
  const firstText = turns.slice(start).map((t) => t.text).join("\n");
  const mid = { auto, turns: turns.length - start, short: firstText.includes("짧은대기"), long: firstText.includes("긴대기"), runAtDay: rel(getSchedule(id)?.runAt, t0) === 4 * 24 * 60 + 2, items: names(getLimitResume(s)?.items) };
  lr.resetLimitResumeClaims(); // 돈 뒤 재시작 — 이미 돈 짧은 것이 돌아오지 않는다
  const afterBoot = names(getLimitResume(s)?.items);
  const rest = await fireUntilGone(id);
  const all = turns.slice(start).map((t) => t.text);
  out.claimClosed = { blocked, mid, afterBoot, rest: rest.length, short: countIn(all, "짧은대기"), long: countIn(all, "긴대기"), gone: getSchedule(id) === undefined };
  lr.__setLimitClaimRetryMsForTest(60_000); // 아래 b~d(글)·e 는 손으로 울린다(스스로 다시 울림과 경합하지 않게)

  // b 막힌 사이 다른 실패(GPT ②) — 회복 뒤 다른 실패가 오면 짧은 것은 아직 대기(맡은 적 없음) → 같은 묶음에 합류 · 합성 글 항목 없음 · 각 한 번
  const sb = newSession("claim-closed-other");
  await failJob("짧은대기", sb, t0 + 6 * MIN);
  await failJob("긴대기", sb, t0 + 4 * DAY);
  const idb = timersOf(sb)[0] ?? -1;
  blockStore();
  const bb = await fireBlocked(idb);
  unblockStore();
  await failJob("사이실패", sb, t0 + 6 * MIN + 30_000);
  const bMid = { n: bb.n, items: names(getLimitResume(sb)?.items), turnItem: (getLimitResume(sb)?.items ?? []).some((i) => i.kind === "turn") };
  const tb = await fireUntilGone(idb);
  const bRes = { mid: bMid, fires: tb.length, each: ["짧은대기", "사이실패", "긴대기"].map((w) => countIn(tb, w)), together: tb[0]?.includes("짧은대기") === true && tb[0]?.includes("사이실패") === true };

  // c 막혀 미뤄진 행(행 시각 ≠ 가장 이른 묶음 — Claude F1 의 기제)에 더 늦은 실패(4.5일) → 행은 가장 이른 묶음으로 다시 · 넘겨받는 묶음 = 그 글 · 각 한 번
  const sc = newSession("claim-closed-late");
  await failJob("짧은대기", sc, t0 + 6 * MIN);
  await failJob("긴대기", sc, t0 + 4 * DAY);
  const idc = timersOf(sc)[0] ?? -1;
  blockStore();
  await fireBlocked(idc);
  unblockStore();
  await failJob("더늦은", sc, t0 + 4 * DAY + 12 * 60 * MIN);
  const rc = getSchedule(idc);
  const cMid = { runAtMin: rel(rc?.runAt, t0), promptShort: (rc?.prompt ?? "").includes("짧은대기"), promptOther: (rc?.prompt ?? "").includes("긴대기") || (rc?.prompt ?? "").includes("더늦은") };
  const tc = await fireUntilGone(idc);
  const cRes = { mid: cMid, fires: tc.length, each: ["짧은대기", "긴대기", "더늦은"].map((w) => countIn(tc, w)), firstOnlyShort: tc[0]?.includes("짧은대기") === true && tc[0]?.includes("긴대기") === false };

  // d 막힌 사이 사용자 변경(GPT ③) — 글 고침: 다음 차례가 고친 글로 한 번 돌고 그 묶음을 맡는다(행 지우거나 끄지 않음) · `/stop`: 취소 · 패널 삭제: 다시 안 돎
  const sd = newSession("claim-closed-edit");
  await failJob("짧은대기", sd, t0 + 6 * MIN);
  await failJob("긴대기", sd, t0 + 4 * DAY);
  const idd = timersOf(sd)[0] ?? -1;
  blockStore();
  await fireBlocked(idd);
  const edited = await callTool(sd, "update_schedule", { id: idd, prompt: "사용자가 고친 글 — 이어서" });
  const dHeld = rowView(idd, t0);
  unblockStore();
  const td = await fireUntilGone(idd);
  const dEdit = { edited: edited.ok === true, held: { kept: dHeld.kept, enabled: dHeld.enabled, lastStatus: dHeld.lastStatus }, fires: td.length, userText: countIn(td, "사용자가 고친 글"), short: countIn(td, "짧은대기"), long: countIn(td, "긴대기"), gone: getSchedule(idd) === undefined };
  lr.__setLimitClaimRetryMsForTest(400); // 취소·삭제 뒤엔 미룬 시각이 지나도 다시 안 돈다
  const ss = newSession("claim-closed-stop");
  await failJob("짧은대기", ss, t0 + 6 * MIN);
  await failJob("긴대기", ss, t0 + 4 * DAY);
  const ids = timersOf(ss)[0] ?? -1;
  blockStore();
  await fireBlocked(ids);
  unblockStore();
  const stopped = lr.cancelLimitResume(ss);
  let n0 = turns.length;
  await sleep(700); // 미룬 시각(400ms)이 지나도
  const dStop = { cancelled: stopped !== undefined, rowGone: getSchedule(ids) === undefined, items: names(getLimitResume(ss)?.items), noTurn: turns.length === n0 };
  const sp = newSession("claim-closed-panel");
  await failJob("짧은대기", sp, t0 + 6 * MIN);
  const idp = timersOf(sp)[0] ?? -1;
  blockStore();
  await fireBlocked(idp);
  deleteSchedule(idp);
  bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id: idp, action: "delete" } });
  unblockStore();
  n0 = turns.length;
  await sleep(700);
  await failJob("삭제뒤", sp, t0 + 6 * MIN);
  const dPanel = { noTurn: turns.length === n0, timers: timersOf(sp).length, items: names(getLimitResume(sp)?.items), newRow: (timersOf(sp)[0] ?? idp) !== idp };
  lr.cancelLimitResume(sp);

  lr.__setLimitClaimRetryMsForTest(60_000);
  // e 묶음 하나 — 막힘 동안 돌지 않고 남음 → 회복 뒤 한 번 → 지움 · 막힌 사이 일반 타이머는 종전대로 돌고 지워진다(재개 상태가 없다)
  const se = newSession("claim-closed-single");
  await failJob("하나뿐", se, t0 + 6 * MIN);
  const ide = timersOf(se)[0] ?? -1;
  blockStore();
  const eb = await fireBlocked(ide);
  const plain = addSchedule({ label: "일반", cronExpr: "", prompt: "일반 타이머 글", destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: Date.now() + 60 * MIN, originThreadKey: se }).id;
  const wp = await fireAndSettle(plain);
  unblockStore();
  const te = await fireUntilGone(ide);
  const eRes = { blockedTurns: eb.n, kept: true, fires: te.length, ran: countIn(te, "하나뿐"), gone: getSchedule(ide) === undefined, plain: { turns: wp.n, gone: getSchedule(plain) === undefined } };

  // f 미루기까지 실패(상태 쓰기 + 행 시각 쓰기가 모두 막힘) → 돌지 않고 · 말없이 지우지 않는다(실행기가 실패로 끄고 남김 · 자가 진단 이벤트) · 대기 그대로
  const sf = newSession("claim-closed-nobump");
  await failJob("짧은대기", sf, t0 + 6 * MIN);
  await failJob("긴대기", sf, t0 + 4 * DAY);
  const idf = timersOf(sf)[0] ?? -1;
  blockStore();
  updateSchedule(idf, { runAt: Date.now() + 150 }); // 울릴 시각을 먼저 당기고, 그 뒤 행 시각 쓰기를 막는다
  getDb().exec("CREATE TEMP TRIGGER regr_lr_block_runat BEFORE UPDATE OF run_at ON schedules BEGIN SELECT RAISE(ABORT, 'regr-block-runat'); END;");
  const errF = errors.length;
  const nF = turns.length;
  bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id: idf, action: "enable" } });
  await until(() => getSchedule(idf)?.enabled === false, 2000);
  await sleep(100);
  getDb().exec("DROP TRIGGER IF EXISTS regr_lr_block_runat;");
  unblockStore();
  const rf = getSchedule(idf);
  const fRes = { noTurn: turns.length === nF, kept: rf !== undefined, enabled: rf?.enabled ?? null, lastStatus: rf?.lastStatus ?? null, errorEvent: errors.length > errF, items: names(getLimitResume(sf)?.items), claimed: getLimitResume(sf)?.claimed ?? null };
  deleteSchedule(idf);
  out.claimCases = { other: bRes, late: cRes, edit: dEdit, stop: dStop, panel: dPanel, single: eRes, noBump: fRes };
}
lr.__setLimitClaimRetryMsForTest(60_000);

// ── R9 사용자가 꺼 둔 재개 행의 늦은 묶음(#67 후속 F2) — 그 대화의 상태를 (N) 같은 대화의 새 실패 · (M) 다른 대화 재개의 `move_here` 가 덮어도,
//  꺼진 행은 대기 전부를 실은 독립 타이머로 남는다(HEAD 성질: 글 = 대기 전부 · 시각 = 가장 늦은 묶음 · 꺼짐 그대로) → 다시 켜면 각 항목 정확히 한 번 ─────────────
{
  const t0 = Date.now();
  const paused: Record<string, unknown> = {};
  for (const mode of ["N", "M"] as const) {
    const D = newSession(`paused-${mode}`);
    const P1 = `${mode}꺼짐짧은`;
    const P2 = `${mode}꺼짐늦은`;
    const X = `${mode}새일`;
    await failJob(P1, D, t0 + 6 * MIN);
    await failJob(P2, D, t0 + 4 * DAY);
    const rD = timersOf(D)[0] ?? -1;
    const lateWake = (getLimitResume(D)?.items ?? []).find((i) => i.label === P2)?.wakeAt ?? -1;
    const off = await callTool(D, "update_schedule", { id: rD, enabled: false });
    let other = -1;
    if (mode === "N") {
      await failJob(X, D, t0 + 20 * MIN);
      other = timersOf(D).find((id) => id !== rD) ?? -1;
    } else {
      const E = newSession(`paused-${mode}-src`);
      await failJob(X, E, t0 + 10 * MIN);
      other = timersOf(E)[0] ?? -1;
      await moveHere(other, D);
    }
    const r = getSchedule(rD);
    const mid = {
      offOk: off.ok === true, off: r?.enabled === false, runAtLate: r !== undefined && r.runAt === lateWake,
      promptBoth: (r?.prompt ?? "").includes(P1) && (r?.prompt ?? "").includes(P2), stateOther: getLimitResume(D)?.scheduleId === other && other !== rD,
    };
    const on = await callTool(D, "update_schedule", { id: rD, enabled: true });
    const texts = [...(await fireUntilGone(rD)), ...(await fireUntilGone(other))];
    paused[mode] = { mid, onOk: on.ok === true, each: [P1, P2, X].map((w) => countIn(texts, w)), gone: getSchedule(rD) === undefined && getSchedule(other) === undefined };
  }
  out.paused = paused;
}

// ── R9b 넘겨받기를 못 적어 미룬 시각이 그 행의 지금 시각과 같은 ms 여도(«지금 실행» · 시계 = 예정 − 다시 울림 간격) 안 돈 차례를 성공 정산하지 않는다(#67 후속 F1) ─────────────
{
  const realNow = Date.now;
  const s = newSession("claim-equal");
  const t0 = realNow();
  await failJob("짧은대기", s, t0 + 6 * MIN);
  await failJob("긴대기", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  const R0 = getSchedule(id)?.runAt ?? -1;
  const nT = turns.length;
  const errB = errors.length;
  let started = false;
  blockStore();
  Date.now = () => R0 - 60_000; // 다시 울림 간격 기본값(60초) — 미룬 시각 = 그 행의 지금 시각(실행기 정산 기준)과 같은 ms
  try {
    started = (await callTool(s, "run_schedule", { id })).ok === true;
    await sleep(400);
  } finally {
    Date.now = realNow;
    unblockStore();
  }
  const r = getSchedule(id);
  const held = { started, noTurn: turns.length === nT, kept: r !== undefined, enabled: r?.enabled ?? null, lastStatus: r?.lastStatus ?? null, moved: r !== undefined && r.runAt !== R0, items: names(getLimitResume(s)?.items), errs: errors.length - errB };
  const texts = r !== undefined ? await fireUntilGone(id) : [];
  out.claimEqual = { held, each: ["짧은대기", "긴대기"].map((w) => countIn(texts, w)), gone: getSchedule(id) === undefined };
  lr.cancelLimitResume(s);
}

// ── K1 꺼진 행을 떼어 낼 때 사용자가 고친 글은 그대로 — 늦은 묶음이 있을 때만 그 생성 블록을 뒤에 덧붙이고 시각 = 가장 늦은 깨움 · 한 묶음이면 아무것도 안 바꾼다 ─────────────
{
  const EDIT = "사용자가고친글K1";
  const t0 = Date.now();
  const k1: Record<string, unknown> = {};
  for (const groups of [1, 2] as const) for (const mode of ["N", "M"] as const) {
    const tag = `${groups}${mode}`;
    const D = newSession(`k1-${tag}`);
    const P1 = `K1짧은${tag}`;
    const P2 = `K1늦은${tag}`;
    const X = `K1새일${tag}`;
    await failJob(P1, D, t0 + 6 * MIN);
    if (groups === 2) await failJob(P2, D, t0 + 4 * DAY);
    const rD = timersOf(D)[0] ?? -1;
    const lateWake = (getLimitResume(D)?.items ?? []).reduce((m, i) => Math.max(m, i.wakeAt ?? 0), 0);
    await callTool(D, "update_schedule", { id: rD, prompt: EDIT });
    const R0 = getSchedule(rD)?.runAt;
    await callTool(D, "update_schedule", { id: rD, enabled: false });
    let other = -1;
    if (mode === "N") {
      await failJob(X, D, t0 + 20 * MIN);
      other = timersOf(D).find((id) => id !== rD) ?? -1;
    } else {
      const E = newSession(`k1-${tag}-src`);
      await failJob(X, E, t0 + 10 * MIN);
      other = timersOf(E)[0] ?? -1;
      await moveHere(other, D);
    }
    const r = getSchedule(rD);
    const p = r?.prompt ?? "";
    const mid = groups === 1
      ? { off: r?.enabled === false, same: p === EDIT, runAtSame: r?.runAt === R0 }
      : { off: r?.enabled === false, keepsEdit: p.startsWith(EDIT), late: p.includes(P2), noShort: !p.includes(P1), runAtLate: r?.runAt === lateWake };
    await callTool(D, "update_schedule", { id: rD, enabled: true });
    const texts = [...(await fireUntilGone(rD)), ...(await fireUntilGone(other))];
    k1[tag] = { mid, each: [EDIT, P1, P2, X].map((w) => countIn(texts, w)), gone: getSchedule(rD) === undefined && getSchedule(other) === undefined };
  }
  out.k1 = k1;
}

// ── K1v 꺼진 행의 글이 `!say` 직송 문구면 늦은 묶음을 덧붙이지 않는다(작업 원문이 그대로 발송되지 않게 — R10 검토 B2) · 글·시각 그대로 · 상태는 새 행 ─────────────
{
  const t0 = Date.now();
  const D = newSession("k1v");
  await failJob("K1V짧은", D, t0 + 6 * MIN);
  await failJob("K1V늦은", D, t0 + 4 * DAY);
  const rD = timersOf(D)[0] ?? -1;
  const SAY = "!say K1V고정문구";
  await callTool(D, "update_schedule", { id: rD, prompt: SAY });
  const R0 = getSchedule(rD)?.runAt;
  await callTool(D, "update_schedule", { id: rD, enabled: false });
  await failJob("K1V새일", D, t0 + 20 * MIN);
  const r = getSchedule(rD);
  const st = getLimitResume(D);
  out.k1v = { off: r?.enabled === false, same: r?.prompt === SAY, runAtSame: r?.runAt === R0, stateOther: st?.scheduleId != null && st.scheduleId !== rD };
  lr.cancelLimitResume(D);
}

// ── K2 재개 턴이 도는 중 사용자가 그 행을 끄고 → 같은 대화의 다른 실패 / 그 턴 자신의 재한도 / 다른 실패 뒤 그 턴 재한도(연쇄) / 남은 묶음 둘(중간·늦은)인 자기 재한도 —
//  사용자가 멈춘 남은 묶음은 꺼진 새 타이머로 떼어 낸다(돌지 않음 · 버리지 않음 — R10 검토 B1) · 그 행은 상태·도는 턴과 연결된 채 이번 것으로 제자리 다시 걸기
//  (연쇄에서도 그 턴이 맡은 목록이 원래 항목으로 돌아온다 — R11 검토) · 사용자가 켜면 멈춘 묶음 각 한 번.
//  (R23 의 «cap» 모드 = 상한 차례의 자기 재한도는 R24 에서 상한과 함께 사라져 «mid» — 중간 묶음까지 떼어 내는 자기 재한도 — 로 바뀌었다) ─────────────
{
  const t0 = Date.now();
  const k2: Record<string, unknown> = {};
  for (const mode of ["other", "own", "chain", "mid"] as const) {
    const s = newSession(`k2-${mode}`);
    const A = `K2앞${mode}`;
    const B = `K2늦은${mode}`;
    const C = `K2사이${mode}`;
    const M3 = `K2중간${mode}`;
    await failJob(A, s, t0 + 6 * MIN);
    if (mode === "mid") await failJob(M3, s, t0 + 2 * DAY);
    await failJob(B, s, t0 + 4 * DAY);
    const id = timersOf(s)[0] ?? -1;
    const start = turns.length;
    plans.push({
      kind: "fn",
      run: async (m) => {
        await callTool(s, "update_schedule", { id, enabled: false }); // 사용자가 재개 턴 도중 그 행을 끈다
        if (mode === "other" || mode === "chain") await failJob(C, s, Date.now() + 30 * MIN);
        if (mode === "other") {
          await m.reply("이어서 처리했습니다");
          return;
        }
        const t = lr.withResumeNote("⚠️ 한도", lr.noteTurnLimitStop(limitErr(Date.now() + 5 * MIN), m as never));
        await m.reply(t, { turnFailed: true });
      },
    });
    await fireAndSettle(id);
    const st = getLimitResume(s);
    const r = getSchedule(id);
    const others = timersOf(s).filter((x) => x !== id);
    const p = others.length === 1 ? getSchedule(others[0]!) : undefined;
    const mid = {
      kept: r !== undefined, on: r?.enabled ?? null, stateRow: st?.scheduleId === id ? "same" : st?.scheduleId != null ? "new" : "none", claimed: st?.claimed ?? null,
      row: [A, B, C, M3].filter((w) => (r?.prompt ?? "").includes(w)), state: names((st?.items ?? []).filter((i) => i.kind === "job")).sort(),
      turnItems: (st?.items ?? []).filter((i) => i.kind !== "job").length,
      paused: p === undefined ? null : { off: p.enabled === false, has: [A, B, C, M3].filter((w) => p.prompt.includes(w)) }, timers: timersOf(s).length,
    };
    const texts = turns.slice(start).map((t) => t.text);
    if (r !== undefined && r.enabled) texts.push(...(await fireUntilGone(id)));
    const targets = r !== undefined && !r.enabled ? [id] : p !== undefined ? [p.id] : [];
    let onOk = targets.length > 0;
    for (const x of targets) { onOk = (await callTool(s, "update_schedule", { id: x, enabled: true })).ok === true && onOk; texts.push(...(await fireUntilGone(x))); } // 사용자가 다시 켠다
    k2[mode] = { mid, onOk, each: [A, B, C, M3].map((w) => countIn(texts, w)), gone: timersOf(s).length === 0 };
    lr.cancelLimitResume(s);
  }
  out.k2 = k2;
}

// ── K3 «지금 실행»(정산 기준 = 그 행 시각 = 앞 묶음의 깨움) → 정상 넘겨받기 → 그 턴이 같은 해제 시각으로 다시 한도 — 행 시각이 정산 기준과 같아져 실패 정산·행 끔으로 늦은 묶음까지 멈추지 않는다 ─────────────
{
  const s = newSession("k3-run-now");
  const t0 = Date.now();
  const relA = t0 + 6 * MIN;
  await failJob("K3앞", s, relA);
  await failJob("K3늦은", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  const T1 = getSchedule(id)?.runAt ?? -1;
  const start = turns.length;
  const errB = errors.length;
  plans.push({ kind: "fn", run: async (m) => { const t = lr.withResumeNote("⚠️ 한도", lr.noteTurnLimitStop(limitErr(relA), m as never)); await m.reply(t, { turnFailed: true }); } });
  const started = (await callTool(s, "run_schedule", { id })).ok === true;
  await until(() => turns.length > start, 3000);
  await sleep(300);
  const r = getSchedule(id);
  const st = getLimitResume(s);
  const held = {
    started, ready: (st?.items ?? []).find((i) => i.label === "K3앞")?.wakeAt === T1 + 1, kept: r !== undefined, enabled: r?.enabled ?? null, lastStatus: r?.lastStatus ?? null,
    runAtMoved: r !== undefined && r.runAt !== T1, items: names(st?.items), errs: errors.length - errB,
  };
  const texts = [...turns.slice(start).map((t) => t.text), ...(r !== undefined && r.enabled ? await fireUntilGone(id) : [])];
  out.k3 = { held, each: ["K3앞", "K3늦은"].map((w) => countIn(texts, w)), gone: getSchedule(id) === undefined };
  lr.cancelLimitResume(s);
}

// ── K3c 묶음 하나(남은 대기 없음)의 «지금 실행» → 같은 해제 시각으로 재한도 — 새로 걸기 갈래(제자리 다시 걸기)도 정산 기준 +1ms · 행 유지·켜짐·기록 없음 · 재한도 1 + 재개 1 (R14) ─────────────
{
  const s = newSession("k3c-run-now-single");
  const t0 = Date.now();
  const relA = t0 + 6 * MIN;
  await failJob("K3C홀로", s, relA);
  const id = timersOf(s)[0] ?? -1;
  const T1 = getSchedule(id)?.runAt ?? -1;
  const start = turns.length;
  const errB = errors.length;
  plans.push({ kind: "fn", run: async (m) => { const t = lr.withResumeNote("⚠️ 한도", lr.noteTurnLimitStop(limitErr(relA), m as never)); await m.reply(t, { turnFailed: true }); } });
  const started = (await callTool(s, "run_schedule", { id })).ok === true;
  await until(() => turns.length > start, 3000);
  await sleep(300);
  const r = getSchedule(id);
  const held = {
    started, ready: (getLimitResume(s)?.items ?? []).find((i) => i.label === "K3C홀로")?.wakeAt === T1 + 1, kept: r !== undefined, enabled: r?.enabled ?? null, lastStatus: r?.lastStatus ?? null,
    runAtMoved: r !== undefined && r.runAt !== T1, errs: errors.length - errB,
  };
  const texts = [...turns.slice(start).map((t) => t.text), ...(r !== undefined && r.enabled ? await fireUntilGone(id) : [])];
  out.k3c = { held, each: countIn(texts, "K3C홀로"), gone: getSchedule(id) === undefined };
  lr.cancelLimitResume(s);
}

// ── K3b 같은 경우에 재개 턴 자신이 아니라 **같은 대화의 다른 작업**이 같은 해제 시각으로 한도 — 그 새 깨움도 정산 기준 +1ms · 행 유지(성공 정산으로 지워지지 않음) ·
//  앞 한 번·새 일 한 번·늦은 한 번 (R10 검토 B4/B2) ─────────────
{
  const s = newSession("k3b-run-now");
  const t0 = Date.now();
  const relA = t0 + 6 * MIN;
  await failJob("K3B앞", s, relA);
  await failJob("K3B늦은", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  const T1 = getSchedule(id)?.runAt ?? -1;
  const start = turns.length;
  const errB = errors.length;
  plans.push({ kind: "fn", run: async (m) => { await failJob("K3B사이", s, relA); await m.reply("이어서 처리했습니다"); } });
  const started = (await callTool(s, "run_schedule", { id })).ok === true;
  // 턴 시작과 정산 완료는 다르다. 정답(wakeAt 등)을 기다리지 않고 해당 실행이 끝난 뒤 판정한다.
  const { inFlightIds } = await loadPluginModule<{ inFlightIds: () => number[] }>("../../../plugins/scheduler/src/runner.ts");
  if (!await until(() => turns.slice(start).some((t) => t.id === id) && !inFlightIds().includes(id))) {
    throw new Error(`K3b 정산 대기 초과: id=${id}, started=${started}, turns=${turns.length - start}, inFlight=${inFlightIds().includes(id)}`);
  }
  const r = getSchedule(id);
  const st = getLimitResume(s);
  const held = {
    started, ready: (st?.items ?? []).find((i) => i.label === "K3B사이")?.wakeAt === T1 + 1, kept: r !== undefined, enabled: r?.enabled ?? null, lastStatus: r?.lastStatus ?? null,
    runAtMoved: r !== undefined && r.runAt !== T1, errs: errors.length - errB,
  };
  const texts = [...turns.slice(start).map((t) => t.text), ...(r !== undefined && r.enabled ? await fireUntilGone(id) : [])];
  out.k3b = { held, each: ["K3B앞", "K3B사이", "K3B늦은"].map((w) => countIn(texts, w)), gone: getSchedule(id) === undefined };
  lr.cancelLimitResume(s);
}

// ── 부팅 당김이 사용자가 고친 글을 덮지 않는다 — 지난 묶음 하나 + 안 온 묶음: 시각만 «지금» · 글 그대로 / 지난 묶음 둘(첫 묶음 글을 사용자가 고침) + 안 온 묶음:
//  합치지 않고 순서대로 지금까지의 다른 시각 · 글 그대로 · 울리면 고친 글·둘째·안 온 묶음 각 한 번(첫 묶음 원문은 사용자가 바꿨으니 안 돈다) (R10·R11 검토 B3) ─────────────
{
  const now = Date.now();
  const mk = (tag: string, label: string, at: number) => ({ kind: "job" as const, at: now, label, jobId: `${tag}-${label}`, readyAt: at, wakeAt: at });
  const EDIT = "사용자가고친글BOOT";
  const s1 = newSession("boot-edit-one");
  const one = [mk("b1", "BE지난", now - 25 * 60 * MIN), mk("b1", "BE미래", now + 4 * DAY)];
  const id1 = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: EDIT, destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: now - 25 * 60 * MIN, originThreadKey: s1 }).id;
  putLimitResume({ threadKey: s1, scheduleId: id1, items: one, claimedItems: [], claimed: false });
  const s2 = newSession("boot-edit-two");
  const two = [mk("b2", "BE지난1", now - 26 * 60 * MIN), mk("b2", "BE지난2", now - 25 * 60 * MIN), mk("b2", "BE미래2", now + 4 * DAY)];
  const id2 = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: EDIT, destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: now - 26 * 60 * MIN, originThreadKey: s2 }).id;
  putLimitResume({ threadKey: s2, scheduleId: id2, items: two, claimedItems: [], claimed: false });
  lr.resetLimitResumeClaims();
  const after = Date.now();
  const r1 = getSchedule(id1);
  const r2 = getSchedule(id2);
  const w = (l: string): number => (getLimitResume(s2)?.items ?? []).find((i) => i.label === l)?.wakeAt ?? -1;
  const two0 = { prompt: r2?.prompt === EDIT, runAtNow: Math.abs((r2?.runAt ?? 0) - after) < MIN, apart: w("BE지난1") < w("BE지난2") && w("BE지난2") <= after && w("BE지난1") > after - MIN };
  const texts2 = await fireUntilGone(id2);
  out.bootEdit = {
    one: { prompt: r1?.prompt === EDIT, runAtNow: Math.abs((r1?.runAt ?? 0) - after) < MIN },
    two: { ...two0, each: [EDIT, "BE지난1", "BE지난2", "BE미래2"].map((x) => countIn(texts2, x)), gone: getSchedule(id2) === undefined },
  };
  lr.cancelLimitResume(s1);
  lr.cancelLimitResume(s2);
}

// ── K4 부팅 0단계 — 옛 판에서 연쇄(A 행→B · B 행→C, 두 순서)·맞바꿈(A↔B)으로 옮긴 행은 옮기지 않는다(고아 없음 · 받는 대화의 `/stop` 이 지운다) · 단순 1단 이동은 종전대로 옮긴다 ─────────────
{
  const t0 = Date.now();
  const legacyItem = (label: string) => ({ kind: "job" as const, at: t0, label, jobId: `j-${label}`, modelTier: "mid" });
  const legacyRow = (s: string, label: string, at: number): number =>
    addSchedule({ label: "한도 재개", cronExpr: "", prompt: lr.buildResumePrompt([legacyItem(label)]), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: at, originThreadKey: s }).id;
  const legacyState = (s: string, id: number, label: string): void => putLimitResume({ threadKey: s, scheduleId: id, items: [legacyItem(label)], claimedItems: [], claimed: false });
  const k4: Record<string, unknown> = {};
  for (const tag of ["chainAB", "chainBA", "swap", "simple", "shared"] as const) {
    const A = newSession(`k4-${tag}-A`);
    const B = newSession(`k4-${tag}-B`);
    const Cc = newSession(`k4-${tag}-C`);
    const rA = legacyRow(A, `${tag}A`, t0 + 3 * DAY);
    const rB = tag === "simple" ? -1 : legacyRow(B, `${tag}B`, t0 + 4 * DAY);
    if (tag === "chainBA") { legacyState(B, rB, `${tag}B`); legacyState(A, rA, `${tag}A`); }
    else { legacyState(A, rA, `${tag}A`); if (rB !== -1) legacyState(B, rB, `${tag}B`); }
    updateSchedule(rA, { originThreadKey: B, keepRuns: null }); // 옛 판의 move_here(상태는 안 옮겼다)
    if (tag === "chainAB" || tag === "chainBA") updateSchedule(rB, { originThreadKey: Cc, keepRuns: null });
    if (tag === "swap") updateSchedule(rB, { originThreadKey: A, keepRuns: null });
    if (tag === "shared") { updateSchedule(rA, { originThreadKey: Cc, keepRuns: null }); updateSchedule(rB, { originThreadKey: Cc, keepRuns: null }); } // 두 행을 한 대화로(그 대화엔 상태 없음)
    lr.resetLimitResumeClaims(); // 부팅
    const rows = [rA, rB].filter((id) => id !== -1);
    const pointed = (id: number): boolean => [A, B, Cc].some((k) => getLimitResume(k)?.scheduleId === id);
    const orphans = rows.filter((id) => !pointed(id)).length;
    const moved = tag === "simple" ? getLimitResume(B)?.scheduleId === rA && (getLimitResume(A)?.scheduleId ?? null) === null : undefined;
    const stopFrom = tag === "swap" ? [A, B] : tag === "simple" ? [B] : tag === "shared" ? [Cc] : [B, Cc]; // 받는 대화들
    const stops = stopFrom.map((k) => lr.cancelLimitResume(k) !== undefined);
    k4[tag] = { orphans, stops, gone: rows.every((id) => getSchedule(id) === undefined), ...(moved !== undefined ? { moved } : {}) };
    for (const id of rows) if (getSchedule(id) !== undefined) deleteSchedule(id);
  }
  out.k4 = k4;
}

// ── AS 시각 우선(#67 아스트라 교차 검토 2026-12-21) — 등록 순서와 무관하게 먼저 풀리는 일이 먼저 · R20: 꼬리 묶음 없이 모두 제 시각
//  (여기는 대표 순서로 끝까지 돌리기·사용자 연기·지난 해제를 본다)
{
  const groupsOf = (s: string): number[][] => {
    const items = getLimitResume(s)?.items ?? [];
    return [...new Set(items.map((i) => i.wakeAt!))].sort((a, b) => a - b).map((w) => items.filter((i) => i.wakeAt === w).map((i) => Number(String(i.label).replace(/^AS\d*-/, ""))).sort((a, b) => a - b));
  };
  const runOrder = async (tag: string, order: number[]): Promise<{ s: string; t0: number }> => {
    const s = newSession(tag);
    const t0 = Date.now();
    for (const m of order) await failJob(`AS-${m}`, s, t0 + m * MIN);
    return { s, t0 };
  };
  // 대표 순서를 실제로 끝까지 — 재시작(부팅 정리)이 배치를 안 바꾸고, 네 번 깨어 각 일 한 번 · 첫 깨움엔 8분 일만
  const fired: Record<string, unknown> = {};
  for (const [k, order] of Object.entries({ a: [4200, 5000, 5421, 8], b: [5421, 90, 60, 8] })) {
    const { s } = await runOrder(`as-fire-${k}`, order);
    const before = JSON.stringify(groupsOf(s));
    lr.resetLimitResumeClaims();
    const bootSame = JSON.stringify(groupsOf(s)) === before;
    const id = timersOf(s)[0] ?? -1;
    const start = turns.length;
    const texts = await fireUntilGone(id, 6);
    fired[k] = { bootSame, turns: texts.length, first8only: (turns[start]?.text ?? "").includes("AS-8") && order.filter((m) => m !== 8).every((m) => !(turns[start]?.text ?? "").includes(`AS-${m}`)), each: order.map((m) => countIn(texts, `AS-${m}`)), gone: getSchedule(id) === undefined };
  }
  // 사용자가 미룬 행(패널에서 시각만 늦춤) — 그 묶음은 미룬 시각을 지키고, 더 이른 새 실패만 앞에 · 나머지는 제 시각
  const pp = await runOrder("as-postpone", [60]);
  const pId = timersOf(pp.s)[0] ?? -1;
  updateSchedule(pId, { runAt: pp.t0 + 300 * MIN });
  await failJob("AS-8", pp.s, pp.t0 + 8 * MIN);
  const p1 = { groups: groupsOf(pp.s), waits: (getLimitResume(pp.s)?.items ?? []).map((i) => rel(i.wakeAt, pp.t0)), rowMin: rel(getSchedule(pId)?.runAt, pp.t0), timers: timersOf(pp.s).length };
  await failJob("AS-4200", pp.s, pp.t0 + 4200 * MIN);
  await failJob("AS-5000", pp.s, pp.t0 + 5000 * MIN);
  const p2 = { waits: (getLimitResume(pp.s)?.items ?? []).map((i) => rel(i.wakeAt, pp.t0)) };
  lr.cancelLimitResume(pp.s);
  // 해제가 이미 하루 넘게 지난 대기(예: 옛 판 꼬리 묶음에서 기다리던 것)가 새 실패로 다시 배치될 때 — 지난 시각이 아니라 «지금» 으로
  //  (행 시각이 24시간 넘게 지나면 실행기가 울리지 않고 행을 꺼서 남은 묶음까지 잃는다 · 부팅 당김과 같은 규칙)
  const ov = newSession("as-overdue");
  const ovT0 = Date.now();
  await failJob("AS-old", ov, ovT0 + 3 * DAY);
  const ovId = timersOf(ov)[0] ?? -1;
  const ovSt = getLimitResume(ov)!;
  putLimitResume({ ...ovSt, items: ovSt.items.map((i) => ({ ...i, readyAt: ovT0 - 2 * DAY })) }); // 이틀 전 풀렸지만 3일 뒤 깨움에 있던 것
  const ovTurns = turns.length;
  await failJob("AS-new", ov, ovT0 + 10 * MIN);
  const ovWaits = (getLimitResume(ov)?.items ?? []).map((i) => rel(i.wakeAt, ovT0));
  const ovRow = { min: rel(getSchedule(ovId)?.runAt, ovT0), on: getSchedule(ovId)?.enabled ?? null };
  await until(() => turns.slice(ovTurns).some((t) => t.text.includes("AS-old")), 3000);
  await sleep(200);
  const overdue = { waits: ovWaits, row: ovRow, ranOld: turns.slice(ovTurns).filter((t) => t.text.includes("AS-old")).length, newOnly: turns.slice(ovTurns).every((t) => !t.text.includes("AS-new")),
    after: { kept: getSchedule(ovId) !== undefined, on: getSchedule(ovId)?.enabled ?? null, min: rel(getSchedule(ovId)?.runAt, ovT0), items: names(getLimitResume(ov)?.items) } };
  lr.cancelLimitResume(ov);
  out.astra = { fired, postpone: { p1, p2 }, overdue };
}

// ── R14(R13 검토 차단) ① 사용자 연기는 항목의 하한(`holdUntil`)으로 남는다 — 시각 차로 짐작하지 않는다 ─────────────
{
  const itemsOf = (s: string) => getLimitResume(s)?.items ?? [];
  const wakeOf = (s: string, l: string): number | undefined => itemsOf(s).find((i) => i.label === l)?.wakeAt;
  // (a) Claude B3 — 대기 [10]·[60] 에서 행을 300으로 미룬 뒤 무관한 실패(4200) → 연기 시각 이하 대기 **모두** 300 · 행 300
  const sa = newSession("r14-hold-all");
  const ta = Date.now();
  await failJob("HA10", sa, ta + 8 * MIN);
  await failJob("HA60", sa, ta + 58 * MIN);
  const ida = timersOf(sa)[0] ?? -1;
  updateSchedule(ida, { runAt: ta + 300 * MIN });
  await failJob("HA4200", sa, ta + 4198 * MIN);
  const all = { waits: ["HA10", "HA60", "HA4200"].map((l) => rel(wakeOf(sa, l), ta)), rowMin: rel(getSchedule(ida)?.runAt, ta), timers: timersOf(sa).length };
  lr.cancelLimitResume(sa);
  // (b) GPT B2 — A@60 을 300으로 미룸 → B@8·C@20·D@500 추가 → B 실행 → E@500 → A 는 300(60 으로 돌아가지 않는다 · 재배치마다 하한 유지)
  const sb = newSession("r14-hold-deferred");
  const tb = Date.now();
  await failJob("HB-A", sb, tb + 58 * MIN);
  const idb = timersOf(sb)[0] ?? -1;
  updateSchedule(idb, { runAt: tb + 300 * MIN });
  await failJob("HB-B", sb, tb + 6 * MIN);
  await failJob("HB-C", sb, tb + 18 * MIN);
  await failJob("HB-D", sb, tb + 498 * MIN);
  const midB = { aWake: rel(wakeOf(sb, "HB-A"), tb), groups: new Set(itemsOf(sb).map((i) => i.wakeAt)).size };
  const ranB = await fireAndSettle(idb);
  await failJob("HB-E", sb, tb + 498 * MIN);
  const deferredBack = { mid: midB, ranB: ranB.text.includes("HB-B") && !ranB.text.includes("HB-A"), aWake: rel(wakeOf(sb, "HB-A"), tb), kept: getSchedule(idb) !== undefined };
  lr.cancelLimitResume(sb);
  // (c) GPT 선택① — 2분 이하 연기(60 → 61.5)도 더 이른 묶음이 앞에 끼어 다시 배치될 때 지킨다
  const sc = newSession("r14-hold-small");
  const tc = Date.now();
  await failJob("HC-A", sc, tc + 58 * MIN);
  const idc = timersOf(sc)[0] ?? -1;
  updateSchedule(idc, { runAt: tc + 61.5 * MIN });
  await failJob("HC-B", sc, tc + 6 * MIN);
  await failJob("HC-C", sc, tc + 18 * MIN);
  const small = { aExact: wakeOf(sc, "HC-A") === tc + 61.5 * MIN, rowMin: rel(getSchedule(idc)?.runAt, tc) };
  lr.cancelLimitResume(sc);
  out.r14hold = { all, deferredBack, small };
}

// ── R14 ② 정산 기준 = 넘겨받은 순간의 행 시각 — 사용자가 미룬 행(90)의 «지금 실행» 도중 재배치가 상한 밀림(90)을 제 시각으로 되돌려도 행이 그 기준과 같아지지 않는다(GPT B1) ─────────────
{
  const s = newSession("r14-settle-base");
  const t0 = Date.now();
  const mk = (label: string, ready: number, wake: number, extra: Record<string, unknown> = {}) =>
    ({ kind: "job" as const, at: t0, label, jobId: `r14-${label}`, readyAt: t0 + ready * MIN, wakeAt: t0 + wake * MIN, ...extra });
  const items = [mk("SB앞", 60, 60), mk("SB미룸", 90, 500), mk("SB꼬리", 500, 500)];
  const id = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: lr.buildResumePrompt([items[0]!]), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: t0 + 90 * MIN, originThreadKey: s }).id;
  putLimitResume({ threadKey: s, scheduleId: id, items, claimedItems: [], claimed: false }); // 사용자가 행을 60 → 90 으로 미뤄 둔 상태
  const start = turns.length;
  const errB = errors.length;
  plans.push({ kind: "fn", run: async (m) => { await failJob("SB새", s, t0 + 10_000 * MIN); await m.reply("이어서 처리했습니다"); } });
  const started = (await callTool(s, "run_schedule", { id })).ok === true;
  await until(() => turns.length > start, 3000);
  await sleep(300);
  const r = getSchedule(id);
  const held = {
    started, kept: r !== undefined, enabled: r?.enabled ?? null, lastStatus: r?.lastStatus ?? null,
    bumped: (getLimitResume(s)?.items ?? []).find((i) => i.label === "SB미룸")?.wakeAt === t0 + 90 * MIN + 1, runAtMin: rel(r?.runAt, t0), errs: errors.length - errB,
  };
  const texts = [...turns.slice(start).map((t) => t.text), ...(r !== undefined && r.enabled ? await fireUntilGone(id, 5) : [])];
  out.r14base = { held, each: ["SB앞", "SB미룸", "SB꼬리", "SB새"].map((w) => countIn(texts, w)), gone: getSchedule(id) === undefined };
  lr.cancelLimitResume(s);
}

// ── R15(R14 검토 차단) ─────────────
{
  // (a) GPT B1 — 묶음 하나(60분)의 «지금 실행» → 재개 턴 자신이 같은 해제 시각(60)으로 재한도(+1ms 회피 · 넘겨받은 목록 없음) → 실행기 정산 전에 같은 대화의 다른 작업이
  //  120분 한도 → 그 재배치(맡은 목록은 이미 비었다)도 60 으로 내려가지 않는다 — 기준이 상태 칸에 남는다(R16 · R15 는 항목 하한). 행 유지·켜짐·기록 없음 · 원래 일 두 번(지금 실행 + 재개)·새 일 한 번
  const s = newSession("r15-avoid-hold");
  const t0 = Date.now();
  const relA = t0 + 58 * MIN;
  await failJob("R15홀로", s, relA);
  const id = timersOf(s)[0] ?? -1;
  const T1 = getSchedule(id)?.runAt ?? -1;
  const start = turns.length;
  const errB = errors.length;
  plans.push({ kind: "fn", run: async (m) => {
    const t = lr.withResumeNote("⚠️ 한도", lr.noteTurnLimitStop(limitErr(relA), m as never));
    await failJob("R15다른", s, t0 + 118 * MIN); // 같은 대화의 다른 작업 — 재개 턴이 끝나 실행기가 정산하기 전
    await m.reply(t, { turnFailed: true });
  } });
  const started = (await callTool(s, "run_schedule", { id })).ok === true;
  await until(() => turns.length > start, 3000);
  await sleep(300);
  const r = getSchedule(id);
  const wake = (getLimitResume(s)?.items ?? []).find((i) => i.label === "R15홀로")?.wakeAt;
  const held = {
    started, ready: wake === T1 + 1, kept: r !== undefined, enabled: r?.enabled ?? null, lastStatus: r?.lastStatus ?? null,
    runAtMoved: r !== undefined && r.runAt !== T1, errs: errors.length - errB,
  };
  const texts = [...turns.slice(start).map((t) => t.text), ...(r !== undefined && r.enabled ? await fireUntilGone(id) : [])];
  const avoidHold = { held, each: ["R15홀로", "R15다른"].map((w) => countIn(texts, w)), gone: getSchedule(id) === undefined };
  lr.cancelLimitResume(s);

  // (b) GPT B2·Claude 선택2 — 정산 기준 12 · 대기 [10]·[12+1ms] · 이번 실패 12 → 한 묶음(깨움 12+1ms — 기준과 같지 않다)
  const T = 10 * DAY;
  const pj = (label: string, ready: number, extra: Record<string, unknown> = {}) => ({ kind: "job" as const, at: 0, label, readyAt: T + ready, wakeAt: T + ready, ...extra });
  const p = lr.placeLimitItems([pj("u10", 10 * MIN), pj("u12", 12 * MIN, { wakeAt: T + 12 * MIN + 1, holdUntil: T + 12 * MIN + 1 })], [{ kind: "job", at: 0, label: "u-new" }], T + 12 * MIN, undefined, T + 12 * MIN);
  const wakes = [...new Set(p.items.map((i) => i.wakeAt))];
  const avoidGroup = { groups: wakes.length, wakesMs: wakes.map((w) => w! - T) };

  // (d) 선택 — 넣는 항목에서 옛 연기(`holdUntil`)를 지운다(재개 턴 자신의 재한도로 넘겨받은 목록이 대기에 돌아갈 때) · R16: 정산 기준은 항목 필드가 아니다
  const strip = lr.placeLimitItems([], [{ kind: "job", at: 0, label: "s", holdUntil: T + DAY }], T + MIN, 0).items[0]!;
  const stripped = { holdUntil: strip.holdUntil ?? null, wakeMin: (strip.wakeAt! - T) / MIN };

  // (c) Claude B1 — 대기 [10]·[60]·[4200] · 사용자가 행을 300으로 미룸 · 새 실패 없이 100분에 재시작 → 부팅이 10·60 을 «지금» 으로 당기지 않는다(행 300 유지 · 대기 그대로)
  const sc = newSession("r15-boot-postponed");
  const tn = Date.now(); // = 기준 + 100분
  const at = (m: number): number => tn + (m - 100) * MIN;
  const bi = (label: string, m: number) => ({ kind: "job" as const, at: at(0), label, jobId: `r15-${label}`, readyAt: at(m), wakeAt: at(m) });
  const bItems = [bi("BP10", 10), bi("BP60", 60), bi("BP4200", 4200)];
  const prompt0 = lr.buildResumePrompt([bItems[0]!]);
  const bid = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: prompt0, destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: at(300), originThreadKey: sc }).id;
  putLimitResume({ threadKey: sc, scheduleId: bid, items: bItems, claimedItems: [], claimed: false });
  lr.resetLimitResumeClaims(); // 부팅
  const bootPostponed = {
    rowMin: rel(getSchedule(bid)?.runAt, at(0)), prompt: getSchedule(bid)?.prompt === prompt0,
    waits: (getLimitResume(sc)?.items ?? []).map((i) => rel(i.wakeAt, at(0))),
  };
  lr.cancelLimitResume(sc);
  // (c2) 미룬 시각(300)이 이미 지난 뒤(350분) 재시작 — 연기는 채워졌다: 종전 당김 그대로(10·60 은 서로 다른 «지금» 시각 · 묶음이 합쳐져 글과 갈리지 않는다 · 행 = 가장 이른 것)
  const sd = newSession("r15-boot-postponed-past");
  const tp = Date.now(); // = 기준 + 350분
  const atp = (m: number): number => tp + (m - 350) * MIN;
  const pItems = [10, 60, 4200].map((m) => ({ kind: "job" as const, at: atp(0), label: `BQ${m}`, jobId: `r15-BQ${m}`, readyAt: atp(m), wakeAt: atp(m) }));
  const pid = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: lr.buildResumePrompt([pItems[0]!]), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: atp(300), originThreadKey: sd }).id;
  putLimitResume({ threadKey: sd, scheduleId: pid, items: pItems, claimedItems: [], claimed: false });
  lr.resetLimitResumeClaims(); // 부팅
  const pw = (getLimitResume(sd)?.items ?? []).map((i) => i.wakeAt!);
  const bootPast = { rowIsFirst: getSchedule(pid)?.runAt === Math.min(...pw), groups: new Set(pw).size, waits: pw.map((w) => rel(w, atp(0))) };
  lr.cancelLimitResume(sd);
  out.r15 = { avoidHold, avoidGroup, stripped, bootPostponed, bootPast };
}

// ── R16(R15 재검토 차단) — 정산 기준은 항목이 아니라 상태 한 칸(`turnRunAt`): 넘겨받을 때 적고 다음 넘겨받기까지 산다 ─────────────
{
  // (a)·(b) 묶음 하나(60)의 «지금 실행» → 재개 턴 자신이 120 으로 재한도(맡은 목록이 풀린다 — 기준이 항목에 있으면 여기서 사라졌다) → 실행기 정산 전 같은 대화의
  //  다른 작업이 기준과 같은 시각에 깬다: (a) GPT B1 대칭 — 한 작업 readyAt = 60 / (b) Claude B1 묶음 경계 — [58 + 60] 한 묶음(깨움 60).
  //  그 깨움은 60+1ms · 행 유지·켜짐·기록 없음 · 원래 일 2번(지금 실행 + 재개)·새 일 각 1번 · 행 지움
  const runNowSelf120 = async (tag: string, others: Array<[string, number]>): Promise<Record<string, unknown>> => {
    const s = newSession(tag);
    const t0 = Date.now();
    const relA = t0 + 58 * MIN;
    const own = `${tag}-원래`;
    await failJob(own, s, relA);
    const id = timersOf(s)[0] ?? -1;
    const T1 = getSchedule(id)?.runAt ?? -1;
    const start = turns.length;
    const errB = errors.length;
    plans.push({ kind: "fn", run: async (m) => {
      const t = lr.withResumeNote("⚠️ 한도", lr.noteTurnLimitStop(limitErr(t0 + 118 * MIN), m as never)); // 자기 재한도 120
      for (const [label, minus] of others) await failJob(label, s, relA - minus); // readyAt = 기준 − minus
      await m.reply(t, { turnFailed: true });
    } });
    const started = (await callTool(s, "run_schedule", { id })).ok === true;
    await until(() => turns.length > start, 3000);
    await sleep(300);
    const r = getSchedule(id);
    const st = getLimitResume(s);
    const held = {
      started, base: st?.turnRunAt === T1, ready: others.every(([label]) => st?.items.find((i) => i.label === label)?.wakeAt === T1 + 1),
      rowAt: r?.runAt === T1 + 1, kept: r !== undefined, enabled: r?.enabled ?? null, lastStatus: r?.lastStatus ?? null, errs: errors.length - errB,
    };
    const texts = [...turns.slice(start).map((t) => t.text), ...(r !== undefined && r.enabled ? await fireUntilGone(id) : [])];
    lr.cancelLimitResume(s);
    return { held, each: [own, ...others.map(([l]) => l)].map((w) => countIn(texts, w)), gone: getSchedule(id) === undefined };
  };
  const self120 = await runNowSelf120("r16-self120", [["R16B다른", 0]]);
  const group = await runNowSelf120("r16-group", [["R16X앞", 2 * MIN], ["R16Y경계", 0]]);

  // (c) GPT B2 — 대기 [10분 전]·[B]·[4200분] · 사용자가 행을 B 의 깨움과 **정확히 같은 시각**으로 미뤘다(새 실패 없음) → 울림 → 첫 묶음 넘겨받기 — 남은 B 로 행을 다시 쓸 때
  //  정산 기준(= 그 행 시각)을 피한다(+1ms) · 행 유지 · B·C 각 한 번. 부팅 없이 / 재시작(부팅이 연기를 보존) 뒤 각각.
  const postponedNext = async (tag: string, boot: boolean): Promise<Record<string, unknown>> => {
    const s = newSession(tag);
    const tn = Date.now();
    const Bw = tn + 2000;
    const mk = (label: string, w: number) => ({ kind: "job" as const, at: tn, label, jobId: `${tag}-${label}`, readyAt: w, wakeAt: w });
    const [A, B, C] = [mk(`${tag}-앞`, tn - 10 * MIN), mk(`${tag}-가운데`, Bw), mk(`${tag}-늦은`, tn + 4200 * MIN)];
    const id = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: lr.buildResumePrompt([A]), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: Bw, originThreadKey: s }).id;
    putLimitResume({ threadKey: s, scheduleId: id, items: [A, B, C], claimedItems: [], claimed: false });
    if (boot) lr.resetLimitResumeClaims();
    const bootKept = getSchedule(id)?.runAt === Bw;
    const start = turns.length;
    const errB = errors.length;
    bus.publish({ type: "scheduler.toggle", ts: Date.now(), payload: { id, action: "enable" } });
    await until(() => turns.length >= start + 2, 8000);
    await sleep(300);
    const r = getSchedule(id);
    const held = { bootKept, kept: r !== undefined, enabled: r?.enabled ?? null, lastStatus: r?.lastStatus ?? null, rowIsLate: r?.runAt === C.wakeAt, errs: errors.length - errB };
    const texts = [...turns.slice(start).map((t) => t.text), ...(r !== undefined && r.enabled ? await fireUntilGone(id) : [])];
    lr.cancelLimitResume(s);
    return { held, each: [A, B, C].map((x) => countIn(texts, x.label)), gone: getSchedule(id) === undefined };
  };
  const postponed = await postponedNext("r16-postponed", false);
  const postponedBoot = await postponedNext("r16-postponed-boot", true);

  // (d) 내려놓기는 기준을 지우지 않는다(실행기 정산은 그 뒤) — 넘겨받기(기준 T) → 내려놓기 → 정산 전 다른 작업 readyAt = T → 깨움·행 T+1ms ·
  //  `move_here` 는 기준을 행과 함께 옮긴다(옛 대화는 비운다)
  const s = newSession("r16-release-keeps");
  const t0 = Date.now();
  await failJob("R16R앞", s, t0 + 3 * DAY);
  await failJob("R16R늦은", s, t0 + 5 * DAY);
  const id = timersOf(s)[0] ?? -1;
  const T = getSchedule(id)?.runAt ?? -1;
  const claimedOk = lr.claimLimitResume(id, s); // 실행기 없이 넘겨받기만 — 기준 T
  lr.releaseLimitResume(id, s);
  const keep = getLimitResume(s)?.turnRunAt === T;
  await failJob("R16R새", s, T - lr.RESUME_MARGIN_MS); // readyAt = T
  const wake = (getLimitResume(s)?.items ?? []).find((i) => i.label === "R16R새")?.wakeAt;
  const other = newSession("r16-release-moved");
  const mv = await moveHere(id, other);
  const release = {
    claimedOk, keep, wake: wake === T + 1, row: getSchedule(id)?.runAt === T + 1,
    moved: mv.ok === true && getLimitResume(other)?.turnRunAt === T && getLimitResume(s)?.turnRunAt === undefined,
  };
  lr.cancelLimitResume(other);
  out.r16 = { self120, group, postponed, postponedBoot, release };
}

// ── R17(R16 재검토) — 넘겨받기의 +1ms 회피가 묶음을 합친다(합친 묶음은 한 차례) · 꺼진 행 떼어 내기도 정산 기준을 피한다 ─────────────
{
  // (a) GPT B1 — A(T−10분)·B[T−2분, T](깨움 T)·C(T+1ms) · 사용자가 행을 T 로 미뤘다(정산 기준 T) → A 넘겨받기 → B 가 T+1ms 로 C 와 합쳐진다.
  //  #67: 합친 묶음은 한 차례에 맡는다 · R24: 그 턴 자신의 재한도는 몇 번째든 다시 건다(횟수 제한 없음 — 같은 BC 가 같은 행에 대기로 돌아온다).
  //  실행기 없이 넘겨받기·내려놓기·실패 출구만 차례로 부른다(행은 사흘 뒤라 울리지 않는다).
  const s = newSession("r17-merge");
  const T = Date.now() + 3 * DAY;
  const mk = (label: string, w: number, ready = w) => ({ kind: "job" as const, at: T - DAY, label, jobId: `r17m-${label}`, readyAt: ready, wakeAt: w });
  const [A, B1, B2, C] = [mk("R17M앞", T - 10 * MIN), mk("R17M가운데1", T, T - 2 * MIN), mk("R17M가운데2", T), mk("R17M뒤", T + 1)];
  const id = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: lr.buildResumePrompt([A]), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: T, originThreadKey: s }).id;
  putLimitResume({ threadKey: s, scheduleId: id, items: [A, B1, B2, C], claimedItems: [], claimed: false });
  const firstOk = lr.claimLimitResume(id, s);
  const st1 = getLimitResume(s);
  const r1 = getSchedule(id);
  const merged = {
    wakes: [...new Set((st1?.items ?? []).map((i) => (i.wakeAt ?? 0) - T))], rowAt: (r1?.runAt ?? 0) - T,
    prompt: [B1, B2, C].every((x) => r1?.prompt.includes(x.label) === true),
  };
  lr.releaseLimitResume(id, s);
  const secondOk = lr.claimLimitResume(id, s);
  const selfLimit = (): string | null =>
    lr.noteLimitStop({ session: s, resumeAtMs: T + DAY, item: { kind: "turn", at: T, text: "재개 턴" }, triggerRun: { kind: "schedule", id } as never, dest: { channel: "regr-lm", target: "c" } })?.kind ?? null;
  const third = selfLimit();
  lr.releaseLimitResume(id, s);
  const thirdOk = lr.claimLimitResume(id, s);
  const fourth = selfLimit();
  lr.releaseLimitResume(id, s);
  const fifthOk = lr.claimLimitResume(id, s);
  const fifth = selfLimit();
  lr.releaseLimitResume(id, s);
  const merge = {
    firstOk, merged, secondOk, third, thirdOk, fourth, fifthOk, fifth, gone: getSchedule(id) === undefined,
    state: names(getLimitResume(s)?.items), rowOn: getSchedule(id)?.enabled ?? null,
  };
  lr.cancelLimitResume(s);

  // (b) Claude 선택① — 대기 A(10)·B(20)·C(30) · 사용자가 행을 C 의 깨움(30)으로 미뤘다 → 30 에 A 넘겨받기(기준 30 · 행 20) → 도는 중 사용자가 행을 끔 → 내려놓기
  //  → 정산 전 같은 대화의 다른 작업이 한도 → 꺼진 행을 떼어 낸다: 시각 = 가장 늦은 깨움(30)인데 기준과 같으면 +1ms
  //  (같으면 실행기가 «안 바뀜» 으로 성공 정산해 꺼진 행까지 지운다 — 사용자가 멈춘 B·C 유실).
  const s2 = newSession("r17-detach");
  const P = Date.now() + 3 * DAY;
  const mk2 = (label: string, m: number) => ({ kind: "job" as const, at: P - DAY, label, jobId: `r17d-${label}`, readyAt: P + m * MIN, wakeAt: P + m * MIN });
  const [DA, DB, DC] = [mk2("R17D앞", 10), mk2("R17D가운데", 20), mk2("R17D뒤", 30)];
  const id2 = addSchedule({ label: translate("srv.limitResume.label"), cronExpr: "", prompt: lr.buildResumePrompt([DA]), destChannel: "regr-lm", destTarget: "c", triggerType: "once", runAt: DC.wakeAt, originThreadKey: s2 }).id;
  putLimitResume({ threadKey: s2, scheduleId: id2, items: [DA, DB, DC], claimedItems: [], claimed: false });
  const claimOk = lr.claimLimitResume(id2, s2);
  const base = getLimitResume(s2)?.turnRunAt === DC.wakeAt && getSchedule(id2)?.runAt === DB.wakeAt;
  updateSchedule(id2, { enabled: false });
  lr.releaseLimitResume(id2, s2);
  await failJob("R17D새", s2, P + 5 * DAY);
  const r2 = getSchedule(id2);
  const detach = {
    claimOk, base, rowAt: r2 !== undefined && r2.runAt !== null ? r2.runAt - DC.wakeAt : null, enabled: r2?.enabled ?? null,
    late: r2?.prompt.includes(DC.label) === true, timers: timersOf(s2).length,
  };
  lr.cancelLimitResume(s2);
  out.r17 = { merge, detach };
}

// ── R5 한 트랜잭션 — 상태 쓰기가 실패하면 행의 시각·글도 그대로(둘이 갈리지 않는다) ─────────────
{
  const s = newSession("atomic");
  const t0 = Date.now();
  await failJob("앞", s, t0 + 4 * DAY);
  const id = timersOf(s)[0] ?? -1;
  const rowBefore = { runAt: getSchedule(id)?.runAt, prompt: getSchedule(id)?.prompt };
  const stBefore = JSON.stringify(getLimitResume(s));
  blockStore();
  let threw = false;
  try {
    lr.noteLimitStop({ session: s, resumeAtMs: t0 + 6 * MIN, item: { kind: "turn", at: t0, text: "막힘" }, dest: { channel: "regr-lm", target: "c" } });
  } catch {
    threw = true;
  }
  unblockStore();
  out.atomic = { threw, rowSame: getSchedule(id)?.runAt === rowBefore.runAt && getSchedule(id)?.prompt === rowBefore.prompt, stateSame: JSON.stringify(getLimitResume(s)) === stBefore };
  lr.cancelLimitResume(s);
}

await plugin.stop();
console.log(JSON.stringify(out));
process.exit(0);
