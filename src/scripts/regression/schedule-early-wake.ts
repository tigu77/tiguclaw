/**
 * 회귀: **타이머가 조금 일찍 깨도 반복 예약의 회차를 잃지 않는다** (2026-12-25).
 *
 * `croner` 10 의 자체 타이머는 한 번 깨서 시계를 여러 번 읽는다 — «아직» 이라 한 뒤 다음 시각을 다시 구하는 사이 정각이 지나면 첫 실행을 말없이 건너뛰었다.
 * 시계: 전역 `Date`·`setTimeout` 을 **동기 구간에서만** 바꿔 «앞 k 번 읽기까지는 1ms 이르고 그 뒤는 정각» 을 만든다. 실제 시간은 기다리지 않는다.
 * 센 값: 실행 입구에 온 횟수(입구가 매번 읽는 주입 시계 `now`) — 겹침 합침에 가려지는 중복 발화까지 센다.
 * 등급: **동작** — 진짜 플러그인·실행기·저장소·`croner`. 모델·배달만 모의.
 */
import { mainMessageHandler, __setMainHandlerForTest } from "../../core/worker-jobs.js";
import { initStore } from "../../store/sessions.js";
import { addSchedule, deleteSchedule, recordFiring } from "../../store/schedules.js";
import { assert, assertIsolated, loadPluginModule, type Assertion, type RegressionCheck } from "./_framework.js";

type Timer = { fn: () => void; at: number; ms: number };
type Bus = { publish: (e: unknown) => void; subscribe: (fn: (e: unknown) => void) => () => void };
type Plugin = { startTrigger: (b: Bus, d?: unknown) => Promise<void>; stop: () => Promise<void> };

const RealDate = Date;
const at = (s: string): number => RealDate.parse(s);

/** 가짜 시계 — `sync` 안에서만 전역을 바꾼다. `early` = 앞에서부터 이 횟수의 읽기는 1ms 이르다. */
class FakeClock {
  /** `runUntil` 이 상한에 걸린 횟수 — 타이머가 헛돈다. */
  static spins = 0;
  timers: Timer[] = [];
  /** 걸린 대기 중 가장 긴 것(ms). */
  longest = 0;
  private early = 0;
  constructor(public now: number) {}
  private read(): number { return this.early > 0 ? (this.early--, this.now - 1) : this.now; }
  sync<T>(fn: () => T, early = 0): T {
    const saved = { Date: globalThis.Date, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
    const read = (): number => this.read();
    this.early = early;
    globalThis.Date = class extends RealDate {
      constructor(...a: unknown[]) { super(...((a.length > 0 ? a : [read()]) as [number])); }
      static override now(): number { return read(); }
    } as DateConstructor;
    globalThis.setTimeout = ((f: () => void, ms = 0) => {
      const t: Timer = { fn: f, at: this.now + Math.max(1, ms), ms };
      this.timers.push(t);
      this.longest = Math.max(this.longest, ms);
      return t;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((t: Timer | undefined) => { this.timers = this.timers.filter((x) => x !== t); }) as unknown as typeof clearTimeout;
    try { return fn(); } finally { Object.assign(globalThis, saved); this.early = 0; }
  }
  /** 가장 이른 타이머를 지금(`now`) 깨운다. */
  wake(now: number, early = 0): void {
    this.timers.sort((a, b) => a.at - b.at);
    const t = this.timers.shift();
    if (t === undefined) throw new Error("걸린 타이머가 없다");
    this.now = now;
    this.sync(t.fn, early);
  }
  /** `end` 까지 제때 깨운다. */
  async runUntil(end: number): Promise<void> {
    for (let i = 0; i < 5_000; i++) {
      this.timers.sort((a, b) => a.at - b.at);
      if (this.timers[0] === undefined || this.timers[0].at > end) { this.now = Math.max(this.now, end); return; }
      this.wake(Math.max(this.now, this.timers[0].at));
      if (i % 50 === 0) await flush();
    }
    FakeClock.spins += 1;
  }
}
const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r)); };

export const check: RegressionCheck = {
  name: "schedule-early-wake",
  guards: "타이머가 1ms 일찍 깨고 판정과 재계산 사이에 정각이 지나면 반복 예약의 첫 실행(매일 예약이면 그날 실행)이 말없이 빠지던 것 · DST 로 없는 시각의 첫 실행이 빠지고 겹친 시간 안에 걸면 지난 회차를 연달아 돌리던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    initStore();
    FakeClock.spins = 0;
    const out: Assertion[] = [];
    const prevHandler = mainMessageHandler();
    __setMainHandlerForTest(undefined); // 보충·박동은 이 검사의 대상이 아니다
    const PluginClass = (await loadPluginModule<{ default: new () => Plugin }>("../../../plugins/scheduler/src/index.ts")).default;

    /** 예약 하나를 `start` 시각에 걸고 `drive` 로 깨운다. 돌려주는 값 = 실행 입구에 온 시각들. */
    const scene = async (cronExpr: string, start: number, drive: (c: FakeClock, fire: { hits: number[]; ran: () => number; toggle: (action: string) => void }) => Promise<void> | void, opts: { tz?: string; early?: number } = {}): Promise<number[]> => {
      const c = new FakeClock(start);
      const hits: number[] = [];
      let ran = 0;
      let onEvent: (e: unknown) => void = () => {};
      const bus: Bus = { publish: () => {}, subscribe: (fn) => { onEvent = fn; return () => {}; } };
      const p = new PluginClass();
      // 같은 DB 에 다른 검사가 남긴 켜진 예약이 있을 수 있다 — 시작은 아무도 깨우지 않는 시계에서 하고, 이 장면의 예약만 `c` 에 건다.
      await new FakeClock(start).sync(() => p.startTrigger(bus, {
        cwd: process.cwd(), recordFiring, dispatch: async () => {}, runClaude: async () => { ran += 1; return { text: "합성 답" }; },
        now: () => { hits.push(c.now); return c.now; },
      }));
      const row = addSchedule({ label: "regr-early", cronExpr, timezone: opts.tz ?? "UTC", prompt: "p", destChannel: "regr-early", destTarget: "c" });
      const toggle = (action: string, early = 0): void => c.sync(() => onEvent({ type: "scheduler.toggle", payload: { id: row.id, action } }), early);
      try {
        toggle("enable", opts.early ?? 0);
        await drive(c, { hits, ran: () => ran, toggle });
        await flush();
        return hits;
      } finally {
        await c.sync(() => p.stop());
        deleteSchedule(row.id);
      }
    };

    try {
      const T = at("2026-12-26T00:00:00Z");
      const DAY = 86_400_000;
      const KS = [0, 1, 2, 3, 4, 5, 6, 7, 8];

      const first: Record<string, number[]> = {};
      let ranFirst = -1;
      for (const k of KS) {
        first[`k${k}`] = (await scene("0 0 * * *", T - 10_000, async (c, f) => {
          c.wake(T, k);
          await c.runUntil(T + 60_000);
          await flush();
          ranFirst = f.ran();
        })).map((h) => h - T);
      }
      out.push(assert("★★첫 실행: 1ms 일찍 깨고 시계를 몇 번 읽는 사이 정각이 지나도 그 회차가 곧바로(50ms 안) 정확히 한 번 돈다", Object.values(first).every((h) => h.length === 1 && h[0]! >= 0 && h[0]! < 50) && ranFirst === 1, { first, ranFirst }));

      const reg: Array<{ k: number; wait: number; hits: number }> = [];
      for (const k of KS) {
        let wait = -1;
        const hits = await scene("0 0 * * *", T, async (c) => { wait = c.timers[0]?.ms ?? -1; await c.runUntil(T + 60_000); }, { early: k });
        reg.push({ k, wait, hits: hits.length });
      }
      out.push(assert("★거는 순간에 정각이 지나도 — 1ms 뒤로 건 회차는 반드시 돌고, 이미 지난 것으로 본 회차는 돌지 않는다", reg.some((r) => r.wait <= 1) && reg.some((r) => r.wait > 1) && reg.every((r) => r.hits === (r.wait <= 1 ? 1 : 0)), reg));

      const next: Record<string, number[]> = {};
      for (const k of KS) {
        next[`k${k}`] = (await scene("*/10 * * * * *", T - 5_000, async (c) => {
          c.wake(T); await flush();
          for (const s of [10_000, 20_000, 30_000]) { c.wake(T + s, k); await c.runUntil(T + s + 1_000); await flush(); }
        })).map((h) => h - T);
      }
      out.push(assert("★이미 돈 예약의 다음 회차들도 늦거나 빠지지 않고 회차마다 한 번(10초마다)", Object.values(next).every((h) => h.length === 4 && h.every((v, i) => v - i * 10_000 >= 0 && v - i * 10_000 < 50)), next));

      const past = await scene("0 0 * * *", T + 1, (c) => c.runUntil(T + 3_600_000));
      let longest = -1;
      const nextDay = await scene("0 0 * * *", T + 1, async (c) => { await c.runUntil(T + DAY + 1_000); longest = c.longest; });
      out.push(assert("걸기 전에 지난 회차는 새로 돌지 않고, 한 번에 30초까지만 기다리며(잠자기·시계 변경 뒤 다시 본다) 다음 날 정각에 한 번 돈다", longest === 30_000 && past.length === 0 && nextDay.length === 1 && nextDay[0]! - T - DAY < 50, { longest, past, nextDay: nextDay.map((h) => h - T - DAY) }));

      const H = 3_600_000;
      const slept = await scene("0 * * * *", T - 10_000, async (c) => { c.wake(T + 3 * H + 5_000); await flush(); await c.runUntil(T + 4 * H + 1_000); });
      out.push(assert("잠든 사이 여러 회차가 지났으면 깨서 한 번만, 그다음은 다음 정각(종전 동작)", JSON.stringify(slept.map((h) => h - T)) === JSON.stringify([3 * H + 5_000, 4 * H]), slept.map((h) => h - T)));

      const back = await scene("0 * * * *", T - 10_000, async (c) => { c.wake(T); await flush(); c.wake(T - 5_000); await c.runUntil(T + H + 1_000); });
      const backFirst = await scene("0 * * * *", T - 10_000, async (c) => { c.wake(T - 2 * H - 10_000); await c.runUntil(T - 2 * H + 1_000); });
      out.push(assert("★시계가 뒤로 가도 같은 회차를 다시 돌지 않는다 · 첫 실행 전에 뒤로 갔으면 고쳐진 시계의 다음 회차부터 돈다", JSON.stringify(back.map((h) => h - T)) === JSON.stringify([0, H]) && JSON.stringify(backFirst.map((h) => h - T)) === JSON.stringify([-2 * H]), { back: back.map((h) => h - T), backFirst: backFirst.map((h) => h - T) }));

      const armed: number[] = [];
      const toggled = await scene("0 0 * * *", T - 10_000, async (c, f) => {
        f.toggle("disable"); armed.push(c.timers.length);
        await c.runUntil(T + 1_000); armed.push(f.hits.length);
        c.now = T + DAY - 10_000;
        f.toggle("enable"); f.toggle("enable"); armed.push(c.timers.length);
        await c.runUntil(T + DAY + 1_000);
        f.toggle("delete"); armed.push(c.timers.length);
      });
      out.push(assert("끄면 타이머가 걷히고 돌지 않는다 · 다시 켜면(두 번 걸어도) 타이머 하나로 한 번 · 지우면 걷힌다", JSON.stringify(armed) === "[0,0,1,0]" && toggled.length === 1 && toggled[0]! - T - DAY < 50, { armed, toggled: toggled.map((h) => h - T - DAY) }));

      const NY = "America/New_York";
      const iso = (h: number[]): string[] => h.map((x) => new RealDate(x).toISOString().slice(0, 16));
      const fall = iso(await scene("30 1 * * *", at("2026-11-01T04:00:00Z"), (c) => c.runUntil(at("2026-11-01T09:00:00Z")), { tz: NY }));
      const spring = iso(await scene("30 2 * * *", at("2026-03-08T05:00:00Z"), (c) => c.runUntil(at("2026-03-08T10:00:00Z")), { tz: NY }));
      out.push(assert("★DST: 두 번 오는 01:30 은 첫 번째에 한 번(종전) · 없는 02:30 은 03:30 에 한 번 — 건 뒤 첫 실행이어도 다음 날로 밀리지 않는다", JSON.stringify(fall) === '["2026-11-01T05:30"]' && JSON.stringify(spring) === '["2026-03-08T07:30"]', { fall, spring }));
      const inside = iso(await scene("*/15 * * * *", at("2026-11-01T06:20:00Z"), (c) => c.runUntil(at("2026-11-01T07:16:00Z")), { tz: NY }));
      const across = iso(await scene("*/15 * * * *", at("2026-11-01T05:20:00Z"), (c) => c.runUntil(at("2026-11-01T07:16:00Z")), { tz: NY }));
      out.push(assert("★DST 로 겹친 시간 안에서 걸어도(재시작·수정) 지난 회차를 연달아 돌리지 않는다 — 계속 떠 있던 예약과 같은 다음 회차", JSON.stringify(inside) === '["2026-11-01T07:00","2026-11-01T07:15"]' && JSON.stringify(across) === '["2026-11-01T05:30","2026-11-01T05:45","2026-11-01T07:00","2026-11-01T07:15"]', { inside: inside.slice(0, 6), across: across.slice(0, 8) }));
      out.push(assert("위 장면들에서 타이머가 헛돌지 않는다(겹친 시간의 음수 대기)", FakeClock.spins === 0, { spins: FakeClock.spins }));
    } finally {
      __setMainHandlerForTest(prevHandler);
    }
    return out;
  },
};
