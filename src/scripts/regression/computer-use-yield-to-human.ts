/**
 * 회귀: **사람이 쓰면 같은 `do` 호출 안에서 양보하고 기다린다** (2026-11-30, 설계 `docs/decisions/2026-11-30-computer-use-yield-to-human.md` §8~§12).
 *
 * ★진짜 화면·키보드·마우스·실제 유휴를 안 쓴다. 플러그인 인스턴스 하나를 가짜 배선(기록하는 실행부 · 가짜 유휴 순열 · 가짜 표시부 · 가짜 시간)으로 만들고
 *  제품 `startService`·`getMcpServer(host)` 의 도구 처리기를 부른다(`computer-use-user-stop` 과 같은 관용구). 맥 실행부는 **빈 연습**(입력·클립보드 0)과
 *  빈 연습 시험 입력(`dryLastInput` — 가짜 마지막 입력)으로만 돌린다. Windows 실행부·도우미는 원문 단언만(실행은 담당자 인계).
 * ★사람의 실제 입력·실사용 상태 감시·화면 촬영은 이 검사에 없다(사용자 지시).
 */
import { promises as fs } from "node:fs";
import { PassThrough } from "node:stream";
import os from "node:os";
import path from "node:path";
import { assert, assertIsolated, loadPluginModule, skip, type Assertion, type RegressionCheck } from "./_framework.js";

type Rec = Record<string, unknown>;
type Content = { content: Array<Rec>; isError?: boolean };
interface Handler {
  handler: (args: Rec, extra: Rec) => Promise<Content>;
}
interface PluginLike {
  startService(bus?: unknown, host?: Rec): Promise<void>;
  stop(): Promise<void>;
  getMcpServer(host?: Rec): { instance: { _registeredTools: Record<string, Handler> } } | undefined;
}
interface IndexModule {
  default: new (w?: Rec) => PluginLike;
  nextAfterYield: (frameId: string | undefined, hasImage: boolean) => string;
  nextAfterCapture: (frameId: string | undefined, hasImage: boolean) => string;
}
interface ControlModule {
  newDesktop: () => Rec;
  stepsOutcome: (stdout: string, n: number, ok: boolean) => { status: string[]; stoppedAt?: { i: number; why: string }; busyAfter?: true };
  beginAction: (d: Rec, owner: string, now: number, idle: number | null, opts?: Rec) => Rec;
  yieldEnv: (y?: { epsMs: number; sinceMs: number }) => string;
  SELF_INPUT_EPSILON_MS: number;
  YIELD_RECHECK_MS: number;
}
interface IndicatorModule {
  newIndicator: (backend: Rec, opts: { stopDir: string; idleMs?: number }) => Rec;
  watchIndicatorChild: (child: Rec, o: Rec) => Rec;
  setIndicatorWaiting: (ind: Rec, startMs: number, cycleMs: number, log: (m: string) => void, signal?: AbortSignal) => Promise<boolean>;
  showIndicator: (ind: Rec, owner: string, label: string, onStop: (v: string) => void, log: (m: string) => void, waitLabel?: string) => void;
}
interface ObserveModule {
  observationMeta: (o: Rec) => string;
}
interface MacModule {
  POST_SCRIPT: string;
  INDICATOR_SCRIPT: string;
  WAIT_JS: string;
  post: (events: Rec[], signal?: AbortSignal, opts?: Rec) => Promise<Rec>;
  dryPost: (events: Rec[], opts?: Rec) => Promise<Rec>;
}
interface WinModule {
  INDICATOR_CS: string;
  controlEnv: (events: unknown[], dry: boolean, stopFile?: string, y?: { epsMs: number; sinceMs: number }) => Record<string, string>;
  controlInvocation: (events: unknown[], dry: boolean, stopFile?: string) => { file: string; args: string[]; env: Record<string, string> };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 3000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(3);
  }
  return cond();
};
const deferred = <T>(): { promise: Promise<T>; resolve: (v: T) => void } => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((a) => { resolve = a; });
  return { promise, resolve };
};
const textOf = (r: Content): string => r.content.filter((c) => c["type"] === "text").map((c) => String(c["text"])).join("\n");
const hasImage = (r: Content): boolean => r.content.some((c) => c["type"] === "image");
/**
 * 원문 조각 대조 — 조각마다 이름을 달아 **어긋난 조각만** 증거로 남긴다(통과면 일치 수).
 * 고정 «원문» 증거는 빨간불에서 어느 조각이 빠졌는지 못 보여줬다(suite-selfcheck ②).
 */
const fragments = (parts: Array<[string, boolean]>): { ok: boolean; got: string } => {
  const bad = parts.filter(([, ok]) => !ok).map(([n]) => n);
  return { ok: bad.length === 0, got: bad.length === 0 ? `원문 조각 ${String(parts.length)}/${String(parts.length)} 일치` : `어긋난 조각: ${bad.join(" · ")}` };
};
const isRelease = (events: Rec[]): boolean => events.every((e) => e["t"] === "keyup" || e["t"] === "mouseup");
const CLICK = [{ t: "click", x: 10, y: 10 }];
const KEYS = [{ t: "keydown", key: "a" }, { t: "keyup", key: "a" }];
/** 무조건 `look` 지시 · 없는 그림 참조 — 양보 응답 어디에도 있으면 안 된다(§9-9·§10-3). */
const UNCONDITIONAL_LOOK = /`look` 으로 (다시|지금)|`look` 하세요|아래 그림 기준으로 다시/;

interface PostRec {
  events: Rec[];
  opts?: Rec;
  release: boolean;
  at: number;
}

export const check: RegressionCheck = {
  name: "computer-use-yield-to-human",
  guards:
    "사람이 잠깐 컴퓨터를 쓰면 조작이 «막혔다» 로 끝나고(첫 입력 전 거절 → 3회째 «멈추고 말하라») 열 도중엔 사람 손 위에 입력이 계속 나가던 것 — " +
    "대기 중 입력·촬영·모델 호출 · 옛 좌표·보낸 입력의 재발사 · 중지·취소·턴 종료가 대기를 못 끊는 것 · 대기 표시·타이머가 남는 것 · " +
    "양보 판정 env 가 해제·빈 연습으로 새는 것 · 재관찰 응답이 화면 조작을 무조건 권하는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const idx = await loadPluginModule<IndexModule>("../../../plugins/computer-use/src/index.ts");
    const ctl = await loadPluginModule<ControlModule>("../../../plugins/computer-use/src/control.ts");
    const indM = await loadPluginModule<IndicatorModule>("../../../plugins/computer-use/src/indicator.ts");
    const obsM = await loadPluginModule<ObserveModule>("../../../plugins/computer-use/src/observe.ts");
    const macM = await loadPluginModule<MacModule>("../../../plugins/computer-use/src/mac.ts");
    const winM = await loadPluginModule<WinModule>("../../../plugins/computer-use/src/win.ts");
    const Plugin = idx.default;
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cu-yield-"));
    const stopDir = await fs.mkdtemp(path.join(os.tmpdir(), "cu-yield-stop-"));

    /** 한 판 — 플러그인 하나 · 가짜 표시부 · 기록하는 실행부 · 가짜 유휴 순열. */
    const arena = async (o: {
      /** 유휴 조회 답의 순열(마지막 값이 계속). 함수면 그 약속을 돌려준다(보류 시험). */
      idle?: Array<number | null | (() => Promise<number | null>)>;
      post?: (r: PostRec, n: number) => Promise<Rec>;
      preflight?: () => Promise<Rec>;
      timing?: Rec;
      /** 가짜 도우미가 대기 요청에 답하지 않는다. */
      noAnswer?: boolean;
      /** 표시 없는 배선. */
      noIndicator?: boolean;
      captureBytes?: number;
      twoScreens?: boolean;
      /** 촬영 모양 — 기하 없음(그림만·id 없음) · 실패(그림·id 없음). */
      captureMode?: "noGeometry" | "fail";
      /** 가짜 도우미가 `stop()` 뒤에도 끝나지 않는다(잔존 — 검사가 `closeAll()` 로 끝낸다). */
      stuck?: boolean;
      /** 두 번째 뒤의 관측 탐침(재관찰)을 이 약속까지 붙잡는다. */
      preflightHold?: () => Promise<void>;
      /** n 번째(1부터) 도우미 기동이 실패한다(되살리기 실패 시험). */
      startFails?: (n: number) => boolean;
      /** n 번째 도우미의 준비 줄을 이 약속까지 미룬다(`null` 이면 끝내 준비하지 않는다). */
      readyHold?: (n: number) => Promise<void> | null | undefined;
      /** n 번째 도우미가 «단추 자리를 못 읽어 숨김» 으로 준비를 보고한다(`pill: null` — Windows `PillJson`). */
      pillNull?: (n: number) => boolean;
      /** n 번째 도우미의 요청 응답(대기 모드·비킴)을 이 약속까지 미룬다. */
      answerHold?: (n: number) => Promise<void> | undefined;
    } = {}) => {
      const desktop = ctl.newDesktop();
      const posts: PostRec[] = [];
      const lines: string[] = [];
      const captures: Rec[] = [];
      const idleCalls: number[] = [];
      type StartRec = { label: string; waitLabel?: string; onStop: (v: string) => void; onPill?: (p: Rec | null, req: string) => void; onReady?: (p: Rec | null) => void; onGone: (w: string) => void; stopped: boolean; startedAt: number; stoppedAt?: number };
      const starts: StartRec[] = [];
      const requests: string[] = [];
      const closers: Array<() => void> = [];
      const backend = {
        request: async (_f: string, req: string): Promise<void> => {
          requests.push(req);
          const cur = starts[starts.length - 1];
          // 응답 단추 자리도 그 도우미의 상태를 따른다(`pillNull` 이면 계속 «단추 자리 모름»).
          const n = starts.length;
          const answer = (): void => cur?.onPill?.(o.pillNull?.(n) === true ? null : { x: 5000, y: 5000, w: 140, h: 20 }, req);
          const ah = o.answerHold?.(n);
          if (o.noAnswer !== true) { if (ah === undefined) setImmediate(answer); else void ah.then(answer); }
        },
        start(s: Omit<StartRec, "stopped" | "startedAt" | "stoppedAt">) {
          if (o.startFails?.(starts.length + 1) === true) throw new Error("합성 기동 실패");
          const rec: StartRec = { ...s, stopped: false, startedAt: Date.now() };
          starts.push(rec);
          const hold = o.readyHold?.(starts.length);
          const pill = o.pillNull?.(starts.length) === true ? null : { x: 5000, y: 5000, w: 100, h: 20 };
          if (hold === undefined) setImmediate(() => rec.onReady?.(pill));
          else if (hold !== null) void hold.then(() => rec.onReady?.(pill));
          let closeIt: () => void = () => {};
          const closed = new Promise<void>((r) => { closeIt = r; });
          closers.push(() => closeIt());
          return { stop: () => { if (!rec.stopped) rec.stoppedAt = Date.now(); rec.stopped = true; if (o.stuck !== true) closeIt(); }, closed };
        },
      };
      const indicator = o.noIndicator === true ? undefined : indM.newIndicator(backend, { stopDir, idleMs: 60_000 });
      const screens = o.twoScreens === true
        ? [{ x: 0, y: 0, w: 1920, h: 1080, scale: 1 }, { x: 1920, y: 0, w: 1280, h: 720, scale: 1 }]
        : [{ x: 0, y: 0, w: 1920, h: 1080, scale: 1 }];
      const preflights: number[] = [];
      const observe = {
        preflight: async () => {
          preflights.push(Date.now());
          if (o.preflightHold !== undefined && preflights.length > 1) await o.preflightHold();
          return { ok: true, screens };
        },
        capture: async (t: Rec, outPath: string) => {
          captures.push(t);
          // 첫 촬영(`look`)은 언제나 정상 — 모양 시험은 그 뒤 촬영(재관찰)에만 건다.
          if (o.captureMode === "fail" && captures.length > 1) return { ok: false, reason: "failed", detail: "합성 촬영 실패" };
          await fs.writeFile(outPath, "stub-frame");
          return { ok: true, bytes: o.captureBytes ?? 10, longEdge: 1600, path: outPath, deliveredPx: o.captureMode === "noGeometry" && captures.length > 1 ? null : { w: 1600, h: 900 } };
        },
      };
      let n = 0;
      const control = {
        controlPreflight: o.preflight ?? (() => Promise.resolve({ ok: true })),
        idleSeconds: () => {
          idleCalls.push(Date.now());
          const seq = o.idle ?? [99];
          const v = seq[Math.min(idleCalls.length - 1, seq.length - 1)];
          return typeof v === "function" ? v() : Promise.resolve(v ?? null);
        },
        frontWindow: () => Promise.resolve("stub-front"),
        post: (events: Rec[], _signal?: AbortSignal, opts?: Rec) => {
          const r: PostRec = { events, release: isRelease(events), at: Date.now(), ...(opts ? { opts } : {}) };
          posts.push(r);
          n += 1;
          return o.post !== undefined ? o.post(r, n) : Promise.resolve({ ok: true, fired: events.length, stdout: "" });
        },
      };
      const w: Rec = { platform: "darwin", observe, control, desktop, ...(indicator ? { indicator } : {}), ...(o.timing ? { yieldTiming: o.timing } : {}) };
      const plugin = new Plugin(w);
      const handlers: Array<(e: Rec) => void> = [];
      await plugin.startService(undefined, {
        dataDir,
        locale: "ko",
        log: (m: string) => lines.push(String(m)),
        on: (type: string, h: (e: Rec) => void) => {
          const f = (e: Rec): void => { if (e["type"] === type) h(e); };
          handlers.push(f);
          return () => { const i = handlers.indexOf(f); if (i >= 0) handlers.splice(i, 1); };
        },
      });
      const tools = (threadKey: string): { look: Handler; doTool: Handler } => {
        const srv = plugin.getMcpServer({ dataDir, locale: "ko", log: (m: string) => lines.push(String(m)), turn: { threadKey, channel: "dashboard", target: null }, on: () => () => {}, turnSession: () => null });
        const t = srv?.instance._registeredTools;
        if (t?.["look"] === undefined || t["do"] === undefined) throw new Error("도구를 못 찾았다");
        return { look: t["look"], doTool: t["do"] };
      };
      const frame = async (look: Handler, args: Rec = {}): Promise<string> => {
        const r = await look.handler(args, { signal: new AbortController().signal });
        const id = /화면 id[^0-9a-f]*([0-9a-f]{8})/.exec(textOf(r))?.[1];
        if (id === undefined) throw new Error(`화면 id 를 못 받았다: ${textOf(r).slice(0, 200)}`);
        return id;
      };
      const endTurn = (threadKey: string, ts = Date.now()): void => {
        for (const h of [...handlers]) h({ type: "llm.turn_done", ts, payload: { threadKey, channel: "dashboard" } });
      };
      /** 그 대화에 들어온 메시지(채널 인입 이벤트) — `receivedAt` 은 싣지 않는다(실리지 않는 채널도 있다). */
      const say = (threadKey: string, text: string, ts = Date.now(), extra: Rec = {}, type = "channel.message.in"): void => {
        for (const h of [...handlers]) h({ type, ts, payload: { threadKey, channel: "dashboard", ...(text === "" ? {} : { text }), ...extra } });
      };
      const mains = (): PostRec[] => posts.filter((p) => !p.release);
      const inflight = (): Set<Rec> => desktop["inflight"] as Set<Rec>;
      const closeAll = (): void => { for (const c of closers) c(); };
      return { w, desktop, indicator, plugin, posts, mains, lines, captures, preflights, idleCalls, starts, requests, tools, frame, endTurn, say, inflight, closeAll };
    };
    type Arena = Awaited<ReturnType<typeof arena>>;
    const FAST = { recheckMs: 40 };
    const ex = (sig?: AbortSignal): Rec => ({ signal: sig ?? new AbortController().signal });
    const indCurrent = (a: Arena): unknown => (a.indicator as Rec | undefined)?.["current"] ?? null;

    // ── Y1 첫 입력 전 — 거절 대신 같은 호출 안에서 대기 → 유휴 → 재관찰(이 열은 보내지 않는다) ─────────────
    {
      const a = await arena({ idle: [0, 99], timing: FAST });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const capBefore = a.captures.length;
      const r = await T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      const txt = textOf(r);
      out.push(assert(
        "★Y1 첫 입력 전 사람 사용: 거절이 아니라 **같은 호출 안에서 대기** → 유휴 조회 = 시작 1 + 재확인 1 · 본 입력 0 · 대기 중 촬영 0 · 끝에 재관찰 촬영 1 · «입력을 하나도 보내지 않았습니다»",
        a.mains().length === 0 && a.idleCalls.length === 2 && a.captures.length === capBefore + 1 && txt.includes("입력을 하나도 보내지 않았습니다") &&
          !txt.includes("사용자에게 말한 뒤") && hasImage(r),
        { mains: a.mains().length, idle: a.idleCalls.length, caps: a.captures.length - capBefore, txt: txt.slice(0, 160) },
      ));
      out.push(assert(
        "★Y1 대기 표시: 띄운 도우미 하나에 대기 요청(`<uuid>:wait:<시작>:<주기>;` — `;` 는 끝에 하나) · 대기 문구 템플릿이 도우미로 · 끝나면 표시를 내린다(복귀 요청 없음) · 진행 중 기록 0",
        a.starts.length === 1 && a.requests.length === 1 && /^[0-9a-f-]+:wait:\d+:40;$/.test(a.requests[0] ?? "") &&
          (a.starts[0]?.waitLabel ?? "").includes("{n}") && (a.starts[0]?.waitLabel ?? "").endsWith("· Shift+Esc") &&
          a.starts[0]?.stopped === true && indCurrent(a) === null && a.inflight().size === 0,
        { starts: a.starts.length, req: a.requests, wl: a.starts[0]?.waitLabel, stopped: a.starts[0]?.stopped },
      ));
      out.push(assert(
        "Y1 응답의 다음 수는 조건부(«화면 조작이 계속 필요할 때만») · 무조건 `look` 지시·없는 그림 참조 없음 · 로그는 활동만(유휴 초·횟수)",
        txt.includes("계속 필요할 때만") && !UNCONDITIONAL_LOOK.test(txt) && a.lines.some((l) => l.startsWith("양보 대기 시작")) &&
          a.lines.some((l) => /^양보 대기 끝 — idle/.test(l)),
        { tail: txt.slice(-260), lines: a.lines.filter((l) => l.includes("양보")) },
      ));
      await a.plugin.stop();
    }

    // ── Y2 상한 없음(§17) — 옛 상한(5분)·호출 예산(8분)을 넘겨도 같은 호출 안에서 기다린다 · 표시·중지 단추는 내내 그대로 ─────────────
    {
      let clock = 5_000_000;
      const BUSY = 20; // 재확인 20회 × 30초 = 10분 — 옛 상한 5분·호출 예산 8분을 넘긴다
      const ups: boolean[] = [];
      const live: number[] = [];
      let self: Arena | undefined;
      const a = await arena({
        idle: [0, ...Array<number>(BUSY).fill(0), 99],
        timing: { recheckMs: 30_000, now: () => clock, liveWakes: (n: number) => live.push(n), sleep: async (ms: number) => { ups.push(self !== undefined && indCurrent(self) !== null); clock += ms; await sleep(1); } },
      });
      self = a;
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const t0 = clock;
      const r = await T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      const txt = textOf(r);
      out.push(assert(
        "★Y2 사람이 10분(가짜 시계 — 옛 상한 5분·예산 8분 초과) 계속 써도 **같은 호출이 기다린다** — 재확인 21회(유휴 조회 = 시작 1 + 21) · 본 입력 0 · 대기 중 촬영 0 · " +
          "그동안 표시(중지 단추)가 매 잠마다 떠 있고 대기 요청 1번·도우미 기동 1번(카운트다운·단추가 끊기지 않는다) · 손을 떼면 재관찰 1 · «시간 제한»·재호출 지시 없음 · " +
          "깨움 구독은 한 번에 하나뿐(주기가 늘어도 쌓이지 않는다 — §17 R1-3)",
        a.mains().length === 0 && a.idleCalls.length === BUSY + 2 && a.captures.length === caps0 + 1 && hasImage(r) &&
          txt.includes("입력을 하나도 보내지 않았습니다") && txt.includes(`재확인 ${String(BUSY + 1)}회`) && clock - t0 >= (BUSY + 1) * 30_000 &&
          ups.length >= BUSY + 1 && ups.every(Boolean) && a.requests.length === 1 && a.starts.length === 1 &&
          !txt.includes("시간 제한") && !txt.includes("다시 부르세요") && a.inflight().size === 0 && indCurrent(a) === null &&
          live.length >= 2 * (BUSY + 1) && Math.max(...live) === 1,
        { liveMax: Math.max(...live), liveN: live.length, mains: a.mains().length, idle: a.idleCalls.length, caps: a.captures.length - caps0, mins: (clock - t0) / 60_000, ups: ups.length, upsAll: ups.every(Boolean), req: a.requests.length, starts: a.starts.length, txt: txt.slice(0, 200) },
      ));
      await a.plugin.stop();
    }
    {
      // 모델에게 하는 말 — 상한·재호출 지시가 없다(§17). 도구 설명에 «시간 상한 없음».
      const a = await arena({ idle: [99], timing: FAST });
      const srv = a.plugin.getMcpServer({ dataDir, locale: "ko", log: () => {}, turn: { threadKey: "t1", channel: "dashboard", target: null }, on: () => () => {}, turnSession: () => null });
      const desc = String((srv?.instance._registeredTools["do"] as unknown as { description?: string } | undefined)?.description ?? "");
      out.push(assert("Y2 `do` 설명: «시간 상한 없음» · «최대 N분» 없음 · 끝나는 길(손 뗌·중지·취소·새 메시지)",
        desc.includes("시간 상한 없음") && !/최대 \d+분/.test(desc) && desc.includes("새 메시지"), desc.slice(desc.indexOf("사람이 키보드"), desc.indexOf("사람이 키보드") + 220)));
      await a.plugin.stop();
    }

    // ── Y2m 그 대화의 새 사람 메시지 → 대기를 끝낸다(입력 0 · 촬영 0 · 글만) — 다른 대화·호출 전 메시지·슬래시·합성은 끝내지 않는다 ─────
    {
      let using = true;
      const a = await arena({ idle: [() => Promise.resolve(using ? 0 : 99)], timing: FAST });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await until(() => a.idleCalls.length >= 3);
      a.say("t1", "호출 전에 온 말", Date.now() - 60_000);
      a.say("t2", "다른 대화의 말");
      a.say("t1", "/status");
      a.say("t1", "", Date.now(), { synthetic: true });
      const atNoise = a.idleCalls.length;
      await until(() => a.idleCalls.length >= atNoise + 3);
      const stillWaiting = a.inflight().size === 1 && indCurrent(a) !== null;
      // ★`receivedAt` 없이도 끝낸다(채널마다 그 값을 안 실을 수 있다).
      a.say("t1", "잠깐, 그거 말고 이거 먼저 해줘");
      // 시한을 둔다 — 대기에 상한이 없어, 메시지가 대기를 못 끊는 결함이면 검사가 매달린다(빨강으로 보이게).
      const r = (await Promise.race([p, sleep(1500).then(() => null)])) ?? { content: [{ type: "text", text: "안 끝남" }] };
      const idleAtEnd = a.idleCalls.length;
      await sleep(FAST.recheckMs * 4);
      const txt = textOf(r);
      out.push(assert(
        "★Y2m 대기 중 그 대화에 사람의 새 메시지 → 즉시 끝 · «그 메시지를 먼저 보세요» · 본 입력 0 · 촬영 0 · 끝난 뒤 재확인 0 · 진행 기록 0 · 표시 내림 " +
          "(그 전의 다른 대화·호출 전 시각·슬래시·합성 메시지로는 계속 기다린다)",
        stillWaiting && txt.includes("새 메시지") && txt.includes("그 메시지를 먼저 보세요") && a.mains().length === 0 && a.captures.length === caps0 && !hasImage(r) &&
          a.idleCalls.length === idleAtEnd && a.inflight().size === 0 && indCurrent(a) === null,
        { stillWaiting, mains: a.mains().length, caps: a.captures.length - caps0, after: a.idleCalls.length - idleAtEnd, txt: txt.slice(0, 200) },
      ));
      // 그 뒤 사람이 손을 뗐고 모델이 옛 화면 id 로 다시 부른다 → 옛 좌표 클릭 0 · «그 화면(frameId)을 모릅니다» + 새 화면.
      using = false;
      const r2 = await T.doTool.handler({ frameId: fid, steps: CLICK }, ex());
      out.push(assert("★Y2m 메시지로 끝난 대기 뒤 옛 화면 id 재호출 → 입력 0(옛 좌표 클릭 없음) · «그 화면(frameId)을 모릅니다» + 새 화면",
        a.mains().length === 0 && textOf(r2).includes("그 화면(frameId)을 모릅니다") && hasImage(r2), { mains: a.mains().length, t: textOf(r2).slice(0, 120) }));
      await a.plugin.stop();
    }

    // ── Y2s 옛 상한을 넘긴 긴 대기 중 명시 중지 → 즉시 · 잠금 · 다음 호출 거절(재개·옛 단계 재생 0) ─────────────────────────
    for (const how of ["button", "keys"] as const) {
      const a = await arena({ idle: [0], timing: FAST });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const p = T.doTool.handler({ frameId: fid, steps: CLICK }, ex());
      // 옛 FAST 상한(400ms ÷ 40ms = 재확인 10회)을 넘겨서 누른다.
      await until(() => a.idleCalls.length >= 15, 5000);
      const beyond = a.idleCalls.length >= 15 && a.inflight().size === 1;
      const tStop = Date.now();
      a.starts[a.starts.length - 1]?.onStop(how);
      const r = await p;
      const lag = Date.now() - tStop;
      const idleAtStop = a.idleCalls.length;
      await sleep(FAST.recheckMs * 4);
      const polledAfterStop = a.idleCalls.length - idleAtStop; // 다음 호출(아래)은 진입 때 유휴를 한 번 읽는다 — 그 전에 센다.
      const r3 = await T.doTool.handler({ frameId: fid, steps: CLICK }, ex());
      out.push(assert(
        `★Y2s(${how}) 옛 상한을 넘긴 대기 중 중지 → 즉시 중지 머리 · 이후 재확인 0 · 다음 호출은 «다시 시도하지 말고» 거절 · 입력 0(보내려던 클릭 재생 없음)`,
        beyond && textOf(r).includes("중지 요청이 감지되어") && lag < 1000 && polledAfterStop === 0 && textOf(r3).includes("다시 시도하지 말고") && a.mains().length === 0,
        { beyond, lag, polledAfterStop, r: textOf(r).slice(0, 80), r3: textOf(r3).slice(0, 80) },
      ));
      await a.plugin.stop();
    }

    // ── Y4 가짜 시계 ───────────────────────────────────────────────────────────────────────────
    {
      // (c) «사용 중» = 지난 한 주기(30초) 안의 사람 입력 — 유휴 10초는 아직 사용 중(종전 2초 창이면 유휴로 읽는다), 다음 재확인의 99초에서 재관찰.
      let clock = 3_000_000;
      const a = await arena({
        idle: [0, 10, 99],
        timing: { recheckMs: 30_000, now: () => clock, sleep: async (ms: number) => { clock += ms; await sleep(1); } },
      });
      const T = a.tools("t1");
      const r = await T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      out.push(assert(
        "★Y4c 재확인의 «사용 중» 기준 = 한 주기 안의 입력: 유휴 10초(주기 30초)는 계속 대기 → 다음 재확인(유휴 99초)에서 재관찰 · 재확인 2회 · 대기 중 실제 시간 소비 없음(가짜 시계)",
        a.idleCalls.length === 3 && textOf(r).includes("재확인 2회") && textOf(r).includes("입력을 하나도 보내지 않았습니다"),
        { idle: a.idleCalls.length, txt: textOf(r).slice(0, 160) },
      ));
      await a.plugin.stop();
    }

    // ── Y5 열 도중 — 실행부 `user-active` 멈춤 → 우리 것만 놓고 → 대기 → 재관찰(남은 단계 자동 발사 0) ─────────
    {
      const a = await arena({
        idle: [99, 99],
        timing: FAST,
        post: (r) => Promise.resolve(r.release
          ? { ok: true, fired: r.events.length, stdout: "" }
          : { ok: true, fired: 3, stdout: '{"step":0}\n{"step":1}\n{"stopped":2,"why":"user-active","saw":""}\n' }),
      });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const steps = [{ t: "keydown", key: "shift" }, { t: "click", x: 10, y: 10 }, { t: "click", x: 20, y: 20 }, { t: "keyup", key: "shift" }];
      const r = await T.doTool.handler({ frameId: fid, steps }, ex());
      const txt = textOf(r);
      const rel = a.posts.filter((p) => p.release);
      out.push(assert(
        "★Y5 열 도중 사람 입력: 본 입력 1회뿐(남은 단계 자동 발사 0) · 해제 post = 멈춘 단계 직전에 실제로 눌린 것(`keyup shift`) · 3번째부터 «미실행» · 양보 머리 · 대기 뒤 재관찰 촬영 1",
        a.mains().length === 1 && rel.length === 1 && JSON.stringify(rel[0]?.events) === JSON.stringify([{ t: "keyup", key: "shift" }]) &&
          txt.includes("3번째부터 입력을 보내지 않았습니다 — 사람이 키보드·마우스를 쓰기 시작해 양보했습니다") &&
          /3\. \[미실행\]/.test(txt) && /2\. \[완료\]/.test(txt) && txt.includes("자동으로 이어 보내지 않았습니다") &&
          a.captures.length === caps0 + 1 && (a.desktop["held"] as { keys: string[] }).keys.length === 0,
        { mains: a.mains().length, rel: rel.map((p) => p.events), caps: a.captures.length - caps0, txt: txt.slice(0, 220) },
      ));
      // 옛 프레임은 쏜 뒤라 무효 — 같은 id 로 다시 부르면 거절.
      const again = await T.doTool.handler({ frameId: fid, steps: CLICK }, ex());
      out.push(assert("Y5 입력을 쐈으므로 옛 화면 id 는 무효(옛 좌표 재발사 0)", a.mains().length === 1 && /모릅니다/.test(textOf(again)), textOf(again).slice(0, 80)));
      const y = a.mains()[0]?.opts?.["yield"] as { epsMs: number; sinceMs: number } | undefined;
      out.push(assert("Y5 본 입력에만 양보 판정(ε = SELF_INPUT_EPSILON_MS) · 해제 post 엔 옵션 없음", y?.epsMs === ctl.SELF_INPUT_EPSILON_MS && rel.every((p) => p.opts === undefined), { y, rel: rel.map((p) => p.opts) }));
      await a.plugin.stop();
    }

    // ── Y6 열 끝 `busy` — 전부 보냈지만 끝 무렵 사람 → 사후 촬영 전에 기다린다 ──────────────────────────
    {
      let capAtIdle = -1;
      const a = await arena({
        idle: [99, () => { capAtIdle = a2.captures.length; return Promise.resolve(99); }],
        timing: FAST,
        post: (r) => Promise.resolve({ ok: true, fired: r.events.length, stdout: '{"step":0}\n{"step":1}\n{"busy":1}\n' }),
      });
      const a2 = a;
      const T = a.tools("t1");
      const caps0 = a.captures.length;
      const r = await T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      const txt = textOf(r);
      out.push(assert(
        "★Y6 열 끝 busy: 단계는 전부 «완료» · 대기(재확인 조회 1, 그때까지 촬영 0) → 유휴 뒤 사후 촬영 1 · «모든 단계를 보냈고»",
        // caps0 은 `look` 전 — 그 1장 뒤로 재확인 시점까지 촬영이 늘지 않고, 유휴 뒤 1장.
        a.mains().length === 1 && /1\. \[완료\]/.test(txt) && /2\. \[완료\]/.test(txt) && !txt.includes("미실행") && capAtIdle === caps0 + 1 &&
          a.captures.length === caps0 + 2 && txt.includes("모든 단계를 보냈고"),
        { capAtIdle, caps0, caps: a.captures.length, txt: txt.slice(0, 200) },
      ));
      await a.plugin.stop();
    }

    // ── Y7 대기 중 중지·취소·턴 종료·플러그인 종료 — 즉시 끝, 글만, 재개 없음 ───────────────────────────────
    const waitingArena = async (extraIdle?: Array<number | null | (() => Promise<number | null>)>) => {
      const a = await arena({ idle: extraIdle ?? [0, 0], timing: { recheckMs: 5_000 } });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      return { a, T, fid };
    };
    {
      const { a, T, fid } = await waitingArena();
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await until(() => a.requests.length === 1);
      const t0 = Date.now();
      a.starts[0]?.onStop("button");
      const r = await p;
      out.push(assert(
        "★Y7 대기 중 중지 단추 → 재확인 주기(5초)를 안 기다리고 즉시 반환 · 중지 머리 · 잠금 · 입력 0 · 촬영 0 · 재확인 조회 0",
        Date.now() - t0 < 1000 && textOf(r).includes("중지 요청이 감지되어 조작을 멈췄습니다") && a.desktop["handback"] !== null &&
          a.mains().length === 0 && a.captures.length === caps0 && a.idleCalls.length === 1 && a.inflight().size === 0,
        { ms: Date.now() - t0, txt: textOf(r).slice(0, 120), idle: a.idleCalls.length },
      ));
      await a.plugin.stop();
    }
    {
      const { a, T, fid } = await waitingArena();
      const ac = new AbortController();
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex(ac.signal));
      await until(() => a.requests.length === 1);
      const t0 = Date.now();
      ac.abort();
      const r = await p;
      out.push(assert("★Y7 대기 중 취소(`/stop`) → 즉시 · «취소되어 기다림을 그만두었습니다» · 입력 0 · 표시 내림",
        Date.now() - t0 < 1000 && textOf(r).includes("취소되어") && a.mains().length === 0 && indCurrent(a) === null, { ms: Date.now() - t0, txt: textOf(r).slice(0, 100) }));
      await a.plugin.stop();
    }
    {
      const { a, T, fid } = await waitingArena();
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await until(() => a.requests.length === 1);
      a.endTurn("other-owner");
      a.endTurn("t1", 1); // 이 호출 시작 전의 늦은 옛 종료
      await sleep(30);
      const stillWaiting = a.inflight().size === 1;
      a.endTurn("t1");
      const r = await p;
      out.push(assert(
        "★Y7 대기 중 턴 종료: 다른 소유자·호출 시작 전의 옛 종료는 무시 · 그 소유자의 새 종료 → 즉시 끝 · «작업이 끝나 기다림을 그만두었습니다» · 리스 반납 · 표시 내림",
        stillWaiting && textOf(r).includes("작업이 끝나") && a.desktop["lease"] === null && indCurrent(a) === null && a.mains().length === 0,
        { stillWaiting, lease: a.desktop["lease"], txt: textOf(r).slice(0, 100) },
      ));
      await a.plugin.stop();
    }
    {
      const { a, T, fid } = await waitingArena();
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await until(() => a.requests.length === 1);
      await a.plugin.stop();
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      out.push(assert("Y7 대기 중 플러그인 종료 → 즉시 «취소» 로 끝(글만 · 입력 0)", r !== null && textOf(r).includes("취소되어") && a.mains().length === 0, r === null ? "안 끝남" : textOf(r).slice(0, 100)));
    }

    // ── Y8 재확인 조회 경주 — 종료 사유만 조회를 버리고, 표시 깨움은 같은 조회를 기다린다 ────────────────
    {
      const q = deferred<number | null>();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 } });
      const T = a.tools("t1");
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 2);
      // 표시 응답·준비 깨움(종료 사유 아님) — 진행 중 조회를 버리면 안 된다.
      a.starts[0]?.onPill?.({ x: 1, y: 1, w: 1, h: 1 }, "old-req;");
      a.starts[0]?.onReady?.({ x: 1, y: 1, w: 1, h: 1 });
      await sleep(40);
      const before = a.idleCalls.length;
      q.resolve(99);
      const r = await p;
      out.push(assert(
        "★Y8 재확인 조회 중 표시 깨움(응답·준비)은 **같은 조회**를 계속 기다린다 → 그 결과(유휴)로 재관찰 1 · 추가 조회 0",
        before === 2 && a.idleCalls.length === 2 && a.captures.length === caps0 + 2 && textOf(r).includes("입력을 하나도 보내지 않았습니다"),
        { before, after: a.idleCalls.length, caps: a.captures.length - caps0 },
      ));
      await a.plugin.stop();
    }
    {
      // 표시 도우미 종료(`onGone` — 현재 표시를 비운다)는 종료 사유가 아니다 — 같은 조회를 기다리되, 중지 단추 없이 기다리지 않게 **다시 띄우고** 대기 모드로 돌린다(§17 R1-4).
      const q = deferred<number | null>();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 } });
      const T = a.tools("t1");
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 2);
      a.starts[0]?.onGone("합성 종료");
      await until(() => a.starts.length === 2 && a.requests.filter((x) => x.includes(":wait:")).length === 2);
      const reqAfterGone = a.starts.length === 2 && a.requests.filter((x) => x.includes(":wait:")).length === 2 && indCurrent(a) !== null;
      await sleep(40);
      q.resolve(99);
      const r = await p;
      out.push(assert("★Y8 재확인 조회 중 도우미 종료(`onGone`) → 중지 단추를 다시 띄우고(기동 2 · 새 도우미에 대기 요청) 같은 조회의 유휴로 재관찰 1 · 추가 조회 0",
        a.idleCalls.length === 2 && a.captures.length === caps0 + 2 && a.starts.length === 2 && reqAfterGone && textOf(r).includes("입력을 하나도 보내지 않았습니다"),
        { idle: a.idleCalls.length, caps: a.captures.length - caps0, starts: a.starts.length, reqAfterGone }));
      await a.plugin.stop();
    }
    {
      const q = deferred<number | null>();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 } });
      const T = a.tools("t1");
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 2);
      a.starts[0]?.onStop("keys");
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      out.push(assert("★Y8 끝나지 않는 재확인 조회 중 중지 조합 → 조회를 풀기 **전에** 글만 반환(중지 머리)", r !== null && textOf(r).includes("중지 요청이 감지되어"), r === null ? "안 끝남" : textOf(r).slice(0, 100)));
      q.resolve(99);
      await a.plugin.stop();
    }
    {
      const q = deferred<number | null>();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 } });
      const T = a.tools("t1");
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 2);
      await a.plugin.stop();
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      out.push(assert("Y8 끝나지 않는 재확인 조회 중 플러그인 종료 → 조회를 풀지 않아도 글만 반환", r !== null && textOf(r).includes("취소되어"), r === null ? "안 끝남" : textOf(r).slice(0, 100)));
      q.resolve(99);
    }

    {
      // 되살리지 못하면(도우미 기동 실패) 중지 단추 없이 기다리지 않는다 — 입력·촬영 없이 글만(§17 R1-4). 조회는 풀지 않는다.
      const q = deferred<number | null>();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 }, startFails: (n) => n >= 2 });
      const T = a.tools("t1");
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 2);
      a.starts[0]?.onGone("합성 종료");
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      out.push(assert("★Y8g 대기 중 사라진 중지 단추를 다시 띄우지 못하면 → 조회를 풀기 전에 끝(«다시 띄우지 못해») · 입력 0 · 촬영 0 · 진행 기록 0",
        r !== null && textOf(r).includes("다시 띄우지 못해") && a.mains().length === 0 && a.captures.length === caps0 + 1 /* `look` 하나뿐 */ && !hasImage(r) && a.inflight().size === 0,
        r === null ? "안 끝남" : { t: textOf(r).slice(0, 160), mains: a.mains().length, caps: a.captures.length - caps0 }));
      q.resolve(99);
      await a.plugin.stop();
    }

    {
      // §17 R2-1 — 단추를 되살리는 동안(새 도우미 준비 대기 중) 온 같은 대화의 말 → 조회를 풀지 않아도, 두 번째 신호 없이도 끝난다.
      const q = deferred<number | null>();
      const ready2 = deferred<void>();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 }, readyHold: (n) => (n === 2 ? ready2.promise : undefined) });
      const T = a.tools("t1");
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 2);
      a.starts[0]?.onGone("합성 종료");
      await until(() => a.starts.length === 2);
      const tMsg = Date.now();
      a.say("t1", "되살리는 중에 온 말");
      // ★새 도우미의 준비를 풀지 않는다 — 준비 시한(2초)을 기다리지 않고 그 말로 끝나야 한다(§17 R3-2).
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      const lag = Date.now() - tMsg;
      out.push(assert("★Y8r 단추를 되살리는 동안(새 도우미 준비 대기 중) 온 같은 대화의 말 → 준비를 기다리지 않고 그 말 하나로 끝(1초 안 · 조회 보류 그대로) · 입력 0 · 촬영 0(`look` 하나)",
        r !== null && textOf(r).includes("새 메시지") && lag < 1000 && a.mains().length === 0 && a.captures.length === caps0 + 1,
        r === null ? "안 끝남" : { lag, t: textOf(r).slice(0, 100), caps: a.captures.length - caps0 }));
      ready2.resolve();
      q.resolve(99);
      await a.plugin.stop();
    }
    {
      // §17 R2-2 — 되살린 도우미가 준비되지 않으면(창을 못 띄움) 준비 시한 뒤 내리고 no-stop · 입력·촬영 0.
      const q = deferred<number | null>();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 }, readyHold: (n) => (n >= 2 ? null : undefined) });
      const T = a.tools("t1");
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 2);
      a.starts[0]?.onGone("합성 종료");
      const r = await Promise.race([p, sleep(5000).then(() => null)]);
      out.push(assert("★Y8n 되살린 도우미가 준비 시한 안에 준비되지 않으면 → 내리고(`stop`) «다시 띄우지 못해» 로 끝 · 입력 0 · 촬영 0",
        r !== null && textOf(r).includes("다시 띄우지 못해") && a.starts.length === 2 && a.starts[1]?.stopped === true && a.mains().length === 0 && a.captures.length === caps0 + 1,
        r === null ? "안 끝남" : { t: textOf(r).slice(0, 100), starts: a.starts.length, stopped2: a.starts[1]?.stopped }));
      q.resolve(99);
      await a.plugin.stop();
    }
    {
      // §17 R2-2 — 처음 띄운 도우미가 끝내 준비되지 않은 채 대기에 들어가면 → 준비 시한 뒤 내리고 새로 띄워(준비됨) 계속 기다린다 · 손 떼면 재관찰.
      let using = true;
      const a = await arena({ idle: [() => Promise.resolve(using ? 0 : 99)], timing: { recheckMs: 30 }, readyHold: (n) => (n === 1 ? null : undefined) });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await until(() => a.starts.length === 2 && indCurrent(a) !== null, 5000);
      const restarted = a.starts.length === 2 && a.starts[0]?.stopped === true && a.inflight().size === 1;
      using = false;
      const r = await Promise.race([p, sleep(3000).then(() => null)]);
      out.push(assert("★Y8i 처음 단추가 준비되지 않은 채 대기 → 시한 뒤 내리고 다시 띄워 계속 대기 · 손 떼면 입력 0 재관찰",
        restarted && r !== null && textOf(r).includes("입력을 하나도 보내지 않았습니다") && a.mains().length === 0,
        r === null ? "안 끝남" : { restarted, starts: a.starts.length, t: textOf(r).slice(0, 100) }));
      await a.plugin.stop();
    }
    {
      // §17 R3-1 — 준비 보고가 왔어도 «단추 자리 모름(숨김)» 이면(`pill: null`) 누를 단추가 없다 → 시한 뒤 내리고 다시 띄워(정상) 계속 대기.
      let using = true;
      const a = await arena({ idle: [() => Promise.resolve(using ? 0 : 99)], timing: { recheckMs: 30 }, pillNull: (n) => n === 1 });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const t0 = Date.now();
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      // 준비 시한(INDICATOR_READY_WAIT_MS = 2초) **전에는** 첫 핸들을 그대로 둔다(«단추 자리 모름» 은 곧 바뀔 수 있다) — 시한 뒤에만 교체.
      await sleep(1_200);
      const keptBeforeDeadline = a.starts.length === 1 && a.starts[0]?.stopped === false;
      await until(() => a.starts.length === 2 && indCurrent(a) !== null, 5000);
      // ★관측 시각이 아니라 가짜 도우미가 기록한 **실제** 중지·기동 시각으로 잰다(R5) — 첫 핸들을 일찍 내리고 늦게 다시 띄우는 결함도 잡는다.
      const stoppedAt = (a.starts[0]?.stoppedAt ?? 0) - t0;
      const restartedAt = (a.starts[1]?.startedAt ?? 0) - t0;
      const restarted = a.starts.length === 2 && a.starts[0]?.stopped === true && a.inflight().size === 1;
      using = false;
      const r = await Promise.race([p, sleep(3000).then(() => null)]);
      out.push(assert("★Y8p 준비 보고가 «단추 없음»(`pill: null`)이면 누를 단추가 없는 것으로 보고 **준비 시한(2초)까지 첫 핸들 유지 → 시한 뒤에만** 내리고 다시 띄워 계속 대기 · 손 떼면 입력 0 재관찰",
        keptBeforeDeadline && stoppedAt >= 2_000 && restartedAt >= 2_000 && restarted && r !== null && textOf(r).includes("입력을 하나도 보내지 않았습니다") && a.mains().length === 0,
        r === null ? "안 끝남" : { keptBeforeDeadline, stoppedAt, restartedAt, restarted, starts: a.starts.length }));
      await a.plugin.stop();
    }
    {
      // §17 R3-2·R3-3 — 되살린 도우미의 준비를 기다리는 중 턴 취소(`/stop`·잡 취소 = 신호) → 준비 시한 전에 끝 · 그 도우미 내림 · 추가 기동 0 · 입력·촬영 0.
      const q = deferred<number | null>();
      const ac = new AbortController();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 }, readyHold: (n) => (n >= 2 ? null : undefined) });
      const T = a.tools("t1");
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex(ac.signal));
      await until(() => a.idleCalls.length === 2);
      a.starts[0]?.onGone("합성 종료");
      await until(() => a.starts.length === 2);
      const t0 = Date.now();
      ac.abort();
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      const lag = Date.now() - t0;
      await sleep(50);
      out.push(assert("★Y8c 되살린 도우미 준비 대기 중 취소 → 준비 시한(2초) 전에 끝(취소) · 그 도우미 내림 · 추가 기동 0 · 입력 0 · 촬영 0(`look` 하나)",
        r !== null && textOf(r).includes("취소") && lag < 1000 && a.starts.length === 2 && a.starts[1]?.stopped === true && a.mains().length === 0 && a.captures.length === caps0 + 1,
        r === null ? "안 끝남" : { lag, starts: a.starts.length, stopped2: a.starts[1]?.stopped, t: textOf(r).slice(0, 80) }));
      q.resolve(99);
      await a.plugin.stop();
    }
    {
      // §17 R3-2 — 준비 안 된 첫 표시를 내린 뒤 그 잔존(끝남 보류)을 정리하는 중 잔존 단추의 중지 → 정리 시한 전에 끝 · 잠금 · 추가 기동 0.
      const a = await arena({ idle: [0], timing: { recheckMs: 30 }, readyHold: (n) => (n === 1 ? null : undefined), stuck: true });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await until(() => a.starts[0]?.stopped === true, 5000);
      const t0 = Date.now();
      a.starts[0]?.onStop("button");
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      const lag = Date.now() - t0;
      out.push(assert("★Y8z 잔존 정리 중 잔존 단추의 중지 → 정리 시한(1.5초) 전에 중지 머리로 끝 · 새 기동 0 · 입력 0",
        r !== null && textOf(r).includes("중지 요청이 감지되어") && lag < 1000 && a.starts.length === 1 && a.mains().length === 0,
        r === null ? "안 끝남" : { lag, starts: a.starts.length, t: textOf(r).slice(0, 80) }));
      a.closeAll();
      await a.plugin.stop();
    }
    {
      // §17 R3 보강 — 되살린 도우미를 대기 모드로 돌리는 중(응답 보류) 온 같은 대화의 말 → 다음 재확인(1분)을 기다리지 않고 바로 끝.
      const hold2 = deferred<void>();
      const a = await arena({ idle: [0], timing: { recheckMs: 60_000 }, answerHold: (n) => (n === 2 ? hold2.promise : undefined) });
      const T = a.tools("t1");
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.requests.filter((x) => x.includes(":wait:")).length === 1);
      a.starts[0]?.onGone("합성 종료");
      await until(() => a.starts.length === 2 && a.requests.filter((x) => x.includes(":wait:")).length === 2);
      a.say("t1", "대기 모드로 돌리는 중에 온 말");
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      out.push(assert("★Y8w 되살린 도우미를 대기 모드로 돌리는 중(응답 보류) 온 같은 대화의 말 → 다음 재확인을 기다리지 않고 1.5초 안에 끝 · 입력 0",
        r !== null && textOf(r).includes("새 메시지") && a.mains().length === 0, r === null ? "안 끝남" : textOf(r).slice(0, 80)));
      hold2.resolve();
      await a.plugin.stop();
    }
    {
      // §17 R3 보강 — 되살린 도우미가 준비 시한 안에서 늦게(1초) 준비되면 → 단추를 살린 것으로 보고 계속 대기(조기 «다시 띄우지 못해» 아님) · 손 떼면 재관찰.
      let using = true;
      const a = await arena({ idle: [() => Promise.resolve(using ? 0 : 99)], timing: { recheckMs: 30 }, readyHold: (n) => (n === 2 ? sleep(1_000) : undefined) });
      const T = a.tools("t1");
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.requests.filter((x) => x.includes(":wait:")).length === 1);
      a.starts[0]?.onGone("합성 종료");
      await sleep(1_500);
      const alive = a.inflight().size === 1 && a.starts.length === 2 && indCurrent(a) !== null;
      using = false;
      const r = await Promise.race([p, sleep(3000).then(() => null)]);
      out.push(assert("★Y8d 되살린 도우미가 준비 시한 안에서 늦게(1초) 준비 → 계속 대기(1.5초 시점 진행 중 · 표시 있음) · 손 떼면 입력 0 재관찰",
        alive && r !== null && textOf(r).includes("입력을 하나도 보내지 않았습니다") && a.mains().length === 0,
        r === null ? "안 끝남" : { alive, t: textOf(r).slice(0, 80) }));
      await a.plugin.stop();
    }
    {
      // §17 R2-3 — 되살린 세대의 중지가 실제로 듣는다 · 옛 세대의 늦은 중지는 무효 · 조회 보류 그대로 · 입력·촬영 0 · 잠금.
      const q = deferred<number | null>();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 } });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 2);
      a.starts[0]?.onGone("합성 종료");
      await until(() => a.starts.length === 2 && a.requests.filter((x) => x.includes(":wait:")).length === 2);
      a.starts[0]?.onStop("keys"); // 옛 세대 — 무효
      await sleep(60);
      const stillAfterOld = a.inflight().size === 1;
      a.starts[1]?.onStop("button");
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      q.resolve(0); // 다음 호출은 진입 때 유휴를 한 번 읽는다(잠금 판정 전) — 보류 조회를 풀어 둔다(대기 결과는 이미 정해졌다).
      const again = await T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      out.push(assert("★Y8s 되살린 단추의 중지 → 즉시 중지 머리 · 옛 세대의 늦은 중지는 무효(그 뒤에도 대기) · 다음 호출 잠금 거절 · 입력 0 · 촬영 0",
        stillAfterOld && r !== null && textOf(r).includes("중지 요청이 감지되어") && textOf(again).includes("다시 시도하지 말고") && a.mains().length === 0 && a.captures.length === caps0,
        r === null ? "안 끝남" : { stillAfterOld, t: textOf(r).slice(0, 80), again: textOf(again).slice(0, 60), caps: a.captures.length - caps0 }));
      q.resolve(99);
      await a.plugin.stop();
    }

    // ── Y2r 새 메시지의 경합(§17 R1-5) — 대기 진입 전 · 끝나지 않는 재확인 조회 중 · 줄 선 말의 도착 알림 · 받은 시각 ─────────────
    {
      // (a) 호출 시작 뒤 · 대기 진입 전(권한 확인 보류 중)에 온 말 → 대기에 들어가자마자 끝(재확인 0).
      const pf = deferred<Rec>();
      const a = await arena({ idle: [0], timing: FAST, preflight: () => pf.promise });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await sleep(5);
      a.say("t1", "잠깐만");
      pf.resolve({ ok: true });
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      out.push(assert("★Y2r(a) 대기 진입 전에 온 같은 대화의 말 → 대기에 들어가자마자 끝 · 재확인 조회 0 · 입력 0 · 촬영 0",
        r !== null && textOf(r).includes("새 메시지") && a.idleCalls.length === 1 && a.mains().length === 0 && a.captures.length === caps0,
        r === null ? "안 끝남" : { idle: a.idleCalls.length, t: textOf(r).slice(0, 120) }));
      await a.plugin.stop();
    }
    {
      // (b) 끝나지 않는 재확인 조회 중에 온 말 → 조회를 풀기 전에 끝.
      const q = deferred<number | null>();
      const a = await arena({ idle: [0, () => q.promise], timing: { recheckMs: 30 } });
      const T = a.tools("t1");
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 2);
      a.say("t1", "그만");
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      out.push(assert("★Y2r(b) 끝나지 않는 재확인 조회 중 같은 대화의 말 → 조회를 풀기 전에 글만 반환", r !== null && textOf(r).includes("새 메시지") && a.mains().length === 0,
        r === null ? "안 끝남" : textOf(r).slice(0, 100)));
      q.resolve(99);
      await a.plugin.stop();
    }
    {
      // (c) 줄 선 말의 도착 알림(`channel.message.queued` — 끼워넣기를 받지 않는 턴) → 끝. 합성·명령 표식은 무시.
      //     ★실제 입구를 지난다: `admitTurn`(끼워넣기 끔) → `onQueued` 가 `queuedMessageNotice` 를 그 대화의 이벤트로 낸다(src/index.ts 와 같은 배선).
      const tl = (await import("../../core/entry/turn-lifecycle.js")) as unknown as {
        admitTurn: (m: Rec, d: Rec) => Promise<unknown>;
        queuedMessageNotice: (m: Rec, now?: number) => { type: string; ts: number; payload: Rec };
      };
      const a = await arena({ idle: [0], timing: FAST });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await until(() => a.idleCalls.length >= 3);
      const admit = (m: Rec): Promise<unknown> => tl.admitTurn(m, {
        steeringEnabled: false, steerable: () => true, channels: new Map(), onSteered: () => undefined,
        onQueued: (q: Rec) => { const n = tl.queuedMessageNotice(q); a.say(String(n.payload["threadKey"]), "", n.ts, n.payload, n.type); },
        onSkipped: () => undefined, enqueue: () => Promise.resolve(), queuedBehind: () => true, run: () => Promise.resolve(),
      });
      await admit({ channel: "telegram", threadKey: "t1", text: "", synthetic: true, receivedAt: Date.now() });
      await admit({ channel: "telegram", threadKey: "t1", text: "/model", receivedAt: Date.now() });
      await admit({ channel: "telegram", threadKey: "t2", text: "다른 대화", receivedAt: Date.now() });
      await sleep(FAST.recheckMs * 3);
      const still = a.inflight().size === 1;
      await admit({ channel: "telegram", threadKey: "t1", text: "이거 먼저", receivedAt: Date.now() });
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      const n = tl.queuedMessageNotice({ channel: "telegram", threadKey: "t9", text: "본문", receivedAt: 1234 }, 5678);
      const srcIdx = await fs.readFile(new URL("../../index.ts", import.meta.url), "utf8");
      out.push(assert(
        "★Y2r(c) 끼워넣기를 받지 않는 턴의 줄 선 말 → 도착 알림으로 대기가 끝난다(합성·명령·다른 대화로는 안 끝남) · 알림엔 본문이 없다 · src/index.ts 의 `onQueued` 가 그 알림을 낸다",
        still && r !== null && textOf(r).includes("새 메시지") && a.mains().length === 0 && n.type === "channel.message.queued" && n.ts === 5678 &&
          n.payload["receivedAt"] === 1234 && n.payload["text"] === undefined && /onQueued: \(m, behind\) => \{[\s\S]{0,400}bus\.publish\(queuedMessageNotice\(m\)\)/.test(srcIdx),
        r === null ? "안 끝남" : { still, n, t: textOf(r).slice(0, 100) }));
      await a.plugin.stop();
    }
    {
      // (d) 받은 시각 — 발행은 호출 뒤지만 받은 것은 호출 전인 말은 새 말이 아니다 · 초 단위(1000 의 배수)는 그 초 끝까지 · 없으면 발행 시각.
      const ind = (await loadPluginModule<{ humanMessageArrival: (ev: Rec) => { thread: string; atMs: number } | null }>("../../../plugins/computer-use/src/indicator.ts"));
      const a = await arena({ idle: [() => Promise.resolve(0)], timing: FAST });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const tCall = Date.now();
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await until(() => a.idleCalls.length >= 3);
      const old = tCall - 5_000 + (((tCall - 5_000) % 1000) === 0 ? 1 : 0);
      a.say("t1", "호출 전에 받은 말(늦게 발행)", Date.now(), { receivedAt: old });
      a.say("t1", "줄 선 옛 말", Date.now(), { receivedAt: old }, "channel.message.queued");
      await sleep(FAST.recheckMs * 3);
      const still = a.inflight().size === 1;
      a.say("t1", "지금 받은 말", Date.now(), { receivedAt: Date.now() + 1 });
      const r = await Promise.race([p, sleep(1500).then(() => null)]);
      const sec = ind.humanMessageArrival({ type: "channel.message.in", ts: 9, payload: { threadKey: "x", receivedAt: 5_000 } });
      const ms = ind.humanMessageArrival({ type: "channel.message.queued", ts: 9, payload: { threadKey: "x", receivedAt: 5_123 } });
      const none = ind.humanMessageArrival({ type: "channel.message.in", ts: 9, payload: { threadKey: "x" } });
      out.push(assert(
        "★Y2r(d) 받은 시각이 호출 전이면(발행은 뒤라도) 대기를 끝내지 않는다 → 호출 뒤 받은 말로 끝 · 초 단위 5000 → 5999 · ms 그대로 · 없으면 발행 시각",
        still && r !== null && textOf(r).includes("새 메시지") && sec?.atMs === 5_999 && ms?.atMs === 5_123 && none?.atMs === 9,
        r === null ? "안 끝남" : { still, sec, ms, none }));
      await a.plugin.stop();
    }

    // ── Y9 진행 중 기록(`inflight`) — 첫 await(권한 확인)부터 · 수명 ─────────────────────────────────
    {
      const pf = deferred<Rec>();
      const a = await arena({ idle: [0, 99], timing: FAST, preflight: () => pf.promise });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      await sleep(10);
      const registered = a.inflight().size === 1;
      a.endTurn("t1");
      pf.resolve({ ok: true });
      const r = await p;
      out.push(assert(
        "★Y9 권한 확인 보류 중 그 소유자 턴 종료 → 권한 허용 → 유휴 조회가 사람 사용 → 기다리지 않고 «작업이 끝나» · 입력 0 · 촬영 0 · 재확인 조회 0 · 기록 0",
        registered && textOf(r).includes("작업이 끝나") && a.mains().length === 0 && a.captures.length === caps0 && a.idleCalls.length === 1 && a.inflight().size === 0,
        { registered, idle: a.idleCalls.length, txt: textOf(r).slice(0, 100) },
      ));
      await a.plugin.stop();
    }
    {
      const q = deferred<number | null>();
      const a = await arena({ idle: [() => q.promise], timing: FAST });
      const T = a.tools("t1");
      const p = T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      await until(() => a.idleCalls.length === 1);
      a.endTurn("t1");
      q.resolve(0);
      const r = await p;
      out.push(assert("Y9 첫 유휴 조회 보류 중 턴 종료 → 조회가 사람 사용 → 즉시 «작업이 끝나» · 입력 0", textOf(r).includes("작업이 끝나") && a.mains().length === 0 && a.inflight().size === 0, textOf(r).slice(0, 100)));
      await a.plugin.stop();
    }
    {
      // A 가 첫 입력 전 대기 중 B 가 들어오면 busy-* 거절 — B 만 빠지고 A 는 남는다.
      const a = await arena({ idle: [0, 0], timing: { recheckMs: 5_000 } });
      const A = a.tools("tA");
      const pA = A.doTool.handler({ frameId: await a.frame(A.look), steps: KEYS }, ex());
      await until(() => a.requests.length === 1);
      const B = a.tools("tB");
      const rB = await B.doTool.handler({ frameId: await a.frame(B.look), steps: KEYS }, ex());
      const afterB = [...a.inflight()].map((e) => e["owner"]);
      a.endTurn("tA");
      await pA;
      out.push(assert(
        "★Y9 A 대기 중 B 는 `busy-other` 로 거절 — B 반환 직후 기록 = {A} · A 끝나면 0(B 를 정리하며 A 까지 지우지 않는다)",
        textOf(rB).includes("사용 중") && JSON.stringify(afterB) === JSON.stringify(["tA"]) && a.inflight().size === 0,
        { afterB, rB: textOf(rB).slice(0, 80) },
      ));
      await a.plugin.stop();
    }
    {
      const a = await arena({ preflight: () => Promise.resolve({ ok: false, reason: "no-permission", detail: "x" }) });
      const T = a.tools("t1");
      await T.doTool.handler({ frameId: await a.frame(T.look), steps: [{ t: "keydown", key: "shift" }, { t: "keydown", key: "esc" }, { t: "keyup", key: "esc" }, { t: "keyup", key: "shift" }] }, ex());
      const afterReserved = a.inflight().size;
      await T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      out.push(assert("Y9 첫 await 전 거절(중지 조합 예약)·권한 거절 뒤에도 기록 0", afterReserved === 0 && a.inflight().size === 0, { afterReserved, after: a.inflight().size }));
      await a.plugin.stop();
    }

    // ── Y10 기준값(`sinceMs`) — 유휴 조회 호출 직전 · 잔여 해제가 더 늦으면 그 시각 ─────────────────────
    {
      let calledAt = 0;
      let returnedAt = 0;
      const a = await arena({ idle: [async () => { calledAt = Date.now(); await sleep(40); returnedAt = Date.now(); return 99; }] });
      const T = a.tools("t1");
      await T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      const since = (a.mains()[0]?.opts?.["yield"] as { sinceMs: number } | undefined)?.sinceMs ?? -1;
      out.push(assert("★Y10 기준 = 유휴 조회 **호출 직전** 시각(반환 시각 아님)", since <= calledAt && since >= calledAt - 20 && since < returnedAt, { since, calledAt, returnedAt }));
      await a.plugin.stop();
    }
    {
      // 조회를 잠깐 끌어 «조회 시작» 과 «잔여 해제» 가 같은 ms 에 겹치지 않게 한다(겹치면 `max` 를 지워도 같은 값 — 변이 M8 생존).
      let calledAt = 0;
      const a = await arena({ idle: [async () => { calledAt = Date.now(); await sleep(20); return 99; }] });
      (a.desktop["held"] as { keys: string[] }).keys.push("shift");
      const T = a.tools("t1");
      await T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      const rel = a.posts.find((p) => p.release);
      const since = (a.mains()[0]?.opts?.["yield"] as { sinceMs: number } | undefined)?.sinceMs ?? -1;
      out.push(assert("★Y10 앞 호출 잔여 해제가 조회 뒤에 끝나면 기준 = 그 해제 뒤 우리 입력 시각(> 조회 시작)", rel !== undefined && since >= rel.at && since > calledAt + 10, { since, rel: rel?.at, calledAt }));
      await a.plugin.stop();
    }

    // ── Y11 재관찰 대상과 최종 응답 ─────────────────────────────────────────────────────────
    {
      const a = await arena({ idle: [0, 99], timing: FAST, twoScreens: true });
      const T = a.tools("t1");
      const fid = await a.frame(T.look, { display: 2 });
      await T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      const last = a.captures[a.captures.length - 1];
      out.push(assert("★Y11 첫 입력 전 대기 뒤 재관찰 = 원 프레임의 대상(보조 화면 2)", last?.["kind"] === "display" && last["index"] === 2, last));
      await a.plugin.stop();
    }
    {
      const a = await arena({ idle: [0, 99], timing: FAST });
      const T = a.tools("t1");
      await a.frame(T.look);
      const r = await T.doTool.handler({ frameId: "deadbeef", steps: KEYS }, ex());
      const txt = textOf(r);
      const last = a.captures[a.captures.length - 1];
      out.push(assert(
        "★Y11 모르는 id + 사람 사용 → 대기 뒤 주 화면 재관찰 · 이유만(«그 화면(frameId)을 모릅니다») · 다음 수는 조건부 하나 · 무조건 `look` 지시 없음",
        last?.["kind"] === "screen" && txt.includes("그 화면(frameId)을 모릅니다") && !UNCONDITIONAL_LOOK.test(txt) && txt.includes("계속 필요할 때만"),
        txt.slice(0, 300),
      ));
      await a.plugin.stop();
    }
    {
      const a = await arena({ idle: [0, 99], timing: FAST, captureBytes: 50_000_000 });
      const T = a.tools("t1");
      const look = await T.look.handler({}, ex());
      const fid = /화면 id[^0-9a-f]*([0-9a-f]{8})/.exec(textOf(look))?.[1] ?? "x";
      const r = await T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      const txt = textOf(r);
      out.push(assert(
        "★Y11 재관찰 그림이 바이트 상한으로 빠짐(id 있음·그림 없음) → 응답 전체에 «이 그림의 픽셀»·«아래 그림» 없음 · «그림이 없습니다» · 조건부 다음 수",
        !hasImage(r) && !txt.includes("이 그림의 픽셀") && !txt.includes("아래 그림") && txt.includes("그림이 없습니다") && txt.includes("계속 필요할 때만") && !UNCONDITIONAL_LOOK.test(txt),
        txt.slice(-400),
      ));
      await a.plugin.stop();
    }
    {
      // 정상 look — 반대 오류(그림이 실렸는데 «그림 없음»)가 없다.
      const a = await arena();
      const T = a.tools("t1");
      const r = await T.look.handler({}, ex());
      const txt = textOf(r);
      out.push(assert("★Y11 정상 `look`: 그림·id 가 있으면 «이 그림의 픽셀» 이 있고 «그림이 없습니다» 는 없다", hasImage(r) && txt.includes("이 그림의 픽셀") && !txt.includes("그림이 없습니다"), txt.slice(0, 200)));
      await a.plugin.stop();
    }
    {
      const combos: Array<[string | undefined, boolean]> = [["abcd1234", true], ["abcd1234", false], [undefined, true], [undefined, false]];
      const bad = combos.filter(([id, img]) => {
        const s = idx.nextAfterYield(id, img);
        return UNCONDITIONAL_LOOK.test(s) || !s.includes("계속 필요할 때만") || (!img && s.includes("아래 그림 기준")) || (id === undefined && s.includes("새 id"));
      });
      out.push(assert("Y11 `nextAfterYield` 네 조합: 사실(id·그림 유무)은 맞게 · 다음 수는 언제나 조건부 · 무조건 `look` 없음", bad.length === 0, bad));
      const meta = (img?: boolean): string => obsM.observationMeta({ target: { kind: "screen" }, at: new Date(0), bytes: 1, savedPath: "/x", longEdge: 1600, platform: "darwin", frameId: "abcd1234", ...(img === undefined ? {} : { imageAttached: img }) });
      out.push(assert("Y11 `observationMeta`: 그림 없음이면 «이 그림의 픽셀» 대신 «그림이 없습니다» · 기본(인자 없음)은 종전 문구 그대로",
        !meta(false).includes("이 그림의 픽셀") && meta(false).includes("그림이 없습니다") && meta().includes("이 그림의 픽셀") && meta(true) === meta(), meta(false).slice(-120)));
    }

    {
      // 재관찰 촬영이 기하 없이(그림만·id 없음) / 실패(그림·id 없음)로 와도 합친 응답 전체에 없는 그림 참조·무조건 `look`·촬영 성공 오보가 없다.
      for (const mode of ["noGeometry", "fail"] as const) {
        const a = await arena({ idle: [0, 99], timing: FAST, captureMode: mode });
        const T = a.tools("t1");
        const r = await T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
        const txt = textOf(r);
        out.push(assert(
          `★Y11 재관찰 촬영 ${mode === "noGeometry" ? "그림만·id 없음" : "실패(그림·id 없음)"}: 응답 전체에 무조건 \`look\`·«새 id»·${mode === "fail" ? "«아래 그림»·" : ""}«찍었습니다» 없음 · 조건부 다음 수`,
          !UNCONDITIONAL_LOOK.test(txt) && !txt.includes("새 id") && !txt.includes("찍었습니다") && (mode === "noGeometry" || !txt.includes("아래 그림")) &&
            txt.includes("계속 필요할 때만") && hasImage(r) === (mode === "noGeometry"),
          txt.slice(-420),
        ));
        await a.plugin.stop();
      }
    }

    // ── Y16 사람을 봤는데 기다리지 못하면(놓기 실패 · 중지가 겹침) 사후 화면을 찍지 않는다 ───────────────
    {
      const a = await arena({
        idle: [99],
        timing: FAST,
        post: (r) => Promise.resolve(r.release
          ? { ok: false, reason: "failed", detail: "합성 해제 실패", stdout: "" }
          : { ok: true, fired: 2, stdout: '{"step":0}\n{"stopped":1,"why":"user-active","saw":""}\n' }),
      });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const r = await T.doTool.handler({ frameId: fid, steps: [{ t: "keydown", key: "shift" }, { t: "wait", ms: 10 }, { t: "keyup", key: "shift" }] }, ex());
      out.push(assert("★Y16 열 도중 사람 + 놓기 실패 → 기다리지 않고 사후 촬영 0 · 해제 실패 경고 · «사후 화면은 찍지 않았습니다»",
        a.captures.length === caps0 && textOf(r).includes("놓지 못해 기다리지 않았습니다") && textOf(r).includes("입력 해제 실패") && a.idleCalls.length === 1,
        { caps: a.captures.length - caps0, idle: a.idleCalls.length, txt: textOf(r).slice(-200) }));
      await a.plugin.stop();
    }
    {
      let aRef: Arena | null = null;
      const a = await arena({
        idle: [99],
        timing: FAST,
        post: (r) => {
          if (r.release) return Promise.resolve({ ok: true, fired: r.events.length, stdout: "" });
          aRef?.starts[0]?.onStop("button"); // 발사 도중 사람의 중지 + 실행부는 사람 입력으로 멈춤
          return Promise.resolve({ ok: true, fired: 1, stdout: '{"step":0}\n{"stopped":1,"why":"user-active","saw":""}\n' });
        },
      });
      aRef = a;
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const r = await T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      out.push(assert("★Y16 사람 입력 멈춤 + 중지가 겹침 → 중지가 이긴다(대기 0 · 재확인 0) · 사후 촬영 0 · 중지 머리",
        a.captures.length === caps0 && a.idleCalls.length === 1 && textOf(r).includes("중지 요청이 감지되어") && !a.lines.some((l) => l.startsWith("양보 대기 시작")),
        { caps: a.captures.length - caps0, idle: a.idleCalls.length }));
      await a.plugin.stop();
    }

    // ── Y17 유휴 확인 뒤 촬영 직전 — 중지·취소·표시 잔존이면 찍지 않는다 ──────────────────────────────
    for (const kind of ["stop", "cancel", "stuck"] as const) {
      const a = await arena({ idle: [0, 99], timing: FAST, stuck: true });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const ac = new AbortController();
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex(ac.signal));
      await until(() => a.lines.some((l) => l.startsWith("양보 대기 끝 — idle")));
      await sleep(20);
      if (kind === "stop") a.starts[0]?.onStop("button"); // 잔존 단추의 클릭도 사람의 중지다
      if (kind === "cancel") ac.abort();
      const r = await p;
      const txt = textOf(r);
      const want = kind === "stop" ? "재관찰 직전에 중지 요청을 받아" : kind === "cancel" ? "재관찰 직전에 조작이 취소되어" : "대기 표시가 아직 꺼진 것을 확인하지 못해";
      out.push(assert(`★Y17 유휴 확인 뒤 촬영 직전 ${kind === "stop" ? "잔존 단추 중지" : kind === "cancel" ? "취소" : "표시 잔존(종료 미확인)"} → 탐침(1×1 읽기)도 본 촬영도 0 · «${want}»`,
        a.captures.length === caps0 && a.preflights.length === 1 && txt.includes(want), { caps: a.captures.length - caps0, preflights: a.preflights.length, txt: txt.slice(-200) }));
      a.closeAll();
      await a.plugin.stop();
    }

    {
      // 탐침을 시작한 뒤(탐침 보류 중) 취소 → 본 촬영 경계에서 막는다(촬영 0 · 취소 사유).
      const hold = deferred<void>();
      const a = await arena({ idle: [0, 99], timing: FAST, preflightHold: () => hold.promise });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const ac = new AbortController();
      const p = T.doTool.handler({ frameId: fid, steps: KEYS }, ex(ac.signal));
      await until(() => a.preflights.length === 2);
      ac.abort();
      hold.resolve();
      const r = await p;
      out.push(assert("★Y17 탐침 시작 뒤 취소 → 본 촬영 경계에서 막는다(촬영 0 · «재관찰 직전에 조작이 취소되어»)",
        a.preflights.length === 2 && a.captures.length === caps0 && textOf(r).includes("재관찰 직전에 조작이 취소되어"), { pf: a.preflights.length, caps: a.captures.length - caps0, txt: textOf(r).slice(-160) }));
      await a.plugin.stop();
    }
    {
      // 사람 입력 증거(실행부 줄)를 낸 뒤 실행부가 실패로 끝나도 사후 촬영 0(대기도 0).
      const a = await arena({
        idle: [99],
        timing: FAST,
        post: (r) => Promise.resolve(r.release
          ? { ok: true, fired: r.events.length, stdout: "" }
          : { ok: false, reason: "failed", detail: "합성 — 줄을 낸 뒤 판독 실패", stdout: '{"step":0}\n{"stopped":1,"why":"user-active","saw":""}\n' }),
      });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const caps0 = a.captures.length;
      const r = await T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      out.push(assert("★Y16 사람 입력 줄 뒤 실행부 실패(`ok:false`) → 사후 촬영 0 · 대기 0 · 실패 보고",
        a.captures.length === caps0 && a.idleCalls.length === 1 && textOf(r).includes("어디까지 나갔는지 알 수 없습니다"), { caps: a.captures.length - caps0, txt: textOf(r).slice(0, 120) }));
      await a.plugin.stop();
    }
    {
      // 열 끝 busy 줄 뒤 실행부 실패 → 입력은 끝까지 나간 것(단계 «완료») · 최종 응답 실패를 따로 말함 · 탐침·촬영·재확인 0(사람이 쓰는 화면).
      const a = await arena({
        idle: [99],
        timing: FAST,
        post: (r) => Promise.resolve(r.release
          ? { ok: true, fired: r.events.length, stdout: "" }
          : { ok: false, reason: "failed", detail: "합성 — busy 뒤 판독 실패", stdout: '{"step":0}\n{"step":1}\n{"busy":1}\n' }),
      });
      const T = a.tools("t1");
      const fid = await a.frame(T.look);
      const r = await T.doTool.handler({ frameId: fid, steps: KEYS }, ex());
      const txt = textOf(r);
      out.push(assert("★Y16 열 끝 busy 줄 뒤 실행부 실패 → «입력은 끝까지 보냈습니다» · 단계 전부 «완료» · 최종 응답 실패 · 탐침·본 촬영·재확인 0",
        a.preflights.length === 1 && a.captures.length === 1 && a.idleCalls.length === 1 && txt.includes("입력은 끝까지 보냈습니다") &&
          /1\. \[완료\]/.test(txt) && /2\. \[완료\]/.test(txt) && !txt.includes("불명") && !txt.includes("어디까지 나갔는지 알 수 없습니다") &&
          txt.includes("최종 응답이 실패로 끝났습니다(합성 — busy 뒤 판독 실패)") && txt.includes("같은 행동을 다시 보내지 마세요"),
        { pf: a.preflights.length, caps: a.captures.length, idle: a.idleCalls.length, txt: txt.slice(0, 220) }));
      await a.plugin.stop();
    }
    {
      // 열 끝 busy + 재관찰 촬영 실패 → 응답 전체에 촬영 성공 주장이 없다.
      const a = await arena({ idle: [99, 99], timing: FAST, captureMode: "fail", post: (r) => Promise.resolve({ ok: true, fired: r.events.length, stdout: '{"step":0}\n{"step":1}\n{"busy":1}\n' }) });
      const T = a.tools("t1");
      const r = await T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      const txt = textOf(r);
      out.push(assert("★Y6 열 끝 busy + 사후 촬영 실패 → 응답 전체에 «찍었습니다» 없음 · 대기 사실(«손을 뗀 것을 확인했습니다»)만 · 조건부 다음 수",
        !txt.includes("찍었습니다") && txt.includes("손을 뗀 것을 확인했습니다") && !hasImage(r) && txt.includes("계속 필요할 때만"), txt.slice(-300)));
      await a.plugin.stop();
    }

    // ── Y12 표시 대기 모드 — 요청 형식·카운트다운(맥 조각 실행) · 응답 대응 · 판독기 경계 · Windows 원문 ───────
    {
      const f = new Function(`${macM.WAIT_JS}\nreturn { waitReq: waitReq, waitN: waitN };`) as () => { waitReq: (s: string) => { s: number; c: number } | null; waitN: (w: { s: number; c: number }, now: number) => number };
      const { waitReq, waitN } = f();
      const full = "0f3c-11:wait:1000:30000;";
      const prefixes = Array.from({ length: full.length - 1 }, (_, i) => full.slice(0, i + 1)).filter((p) => waitReq(p) !== null);
      const w = waitReq(full);
      out.push(assert(
        "★Y12 맥 `WAIT_JS`(도우미가 쓰는 바로 그 조각): 완성 요청만 대기로 읽고 접두사는 하나도 아니다 · 비킴 `uuid;` 는 대기가 아니다 · 카운트다운 = 시작 30 → 29.999초 1 → 다음 주기 30 · 시계가 이르면 30",
        w?.s === 1000 && w.c === 30000 && prefixes.length === 0 && waitReq("0f3c-11;") === null && waitReq("x:wait:1:0;") === null &&
          waitN(w, 1000) === 30 && waitN(w, 1000 + 29_999) === 1 && waitN(w, 1000 + 30_000) === 30 && waitN(w, 1000 + 1) === 30 && waitN(w, 0) === 30,
        { w, prefixes, n: [waitN(w ?? { s: 0, c: 1 }, 1000), waitN(w ?? { s: 0, c: 1 }, 30_999)] },
      ));
      const ms = macM.INDICATOR_SCRIPT;
      const msF = fragments([
        ["WAIT_JS 포함", ms.includes(macM.WAIT_JS)],
        ["대기 요청 → 위쪽·고리 숨김·문구 교체", /if \(wq\) \{ WAIT = wq; atTop = true; halo\.orderOut\(\$\(\)\); lastN = waitN\(WAIT, Date\.now\(\)\); relabel\(\); \}/.test(ms)],
        ["문구 교체가 응답 앞", ms.indexOf("relabel(); }") < ms.indexOf("emit({pill: pillRect(), req: mv});")],
        ["대기 중 카운트다운만 갱신 후 return", /if \(WAIT\) \{ var nn = waitN\(WAIT, Date\.now\(\)\); if \(nn !== lastN\) \{ lastN = nn; relabel\(\); \} return; \}/.test(ms)],
        ["대기 분기가 고리 따라가기 앞", ms.indexOf("if (WAIT) {") < ms.indexOf("halo.setFrameOrigin")],
        ["템플릿 env", ms.includes("envStr('TIGUCLAW_INDICATOR_WAIT_LABEL')")],
        ["위쪽 가운데 setFrameDisplay", ms.includes("tag.setFrameDisplay($.NSMakeRect(main.origin.x + (main.size.width - nw) / 2, TOPY, nw, lh), true);")],
        ["옛 tag.setFrame( 없음", !ms.includes("tag.setFrame(")],
      ]);
      out.push(assert(
        "Y12 맥 도우미 원문: 대기 요청이면 위쪽 가운데(`atTop = true`)·고리 숨김(`halo.orderOut`)·응답 **전에** 문구 교체 · 대기 중엔 고리 따라가기·번쩍임을 건너뜀 · 템플릿은 env",
        msF.ok,
        msF.got,
      ));
      const cs = winM.INDICATOR_CS;
      const csF = fragments([
        ["끝에만 ;", cs.includes("mv.IndexOf(';') != mv.Length - 1")],
        [":wait:", cs.includes('p[1] != "wait"')],
        ["주기>0", cs.includes("c <= 0")],
        ["카운트다운 식", cs.includes("long d = Math.Max(0, now - s) % c; return Math.Max(1, (c - d + 999) / 1000);")],
        ["위쪽·고리 숨김", cs.includes("atTop = true; halo.Hide();")],
        ["위쪽 가운데 Bounds", cs.includes("tag.Bounds = new Rectangle(pb.X + (pb.Width - nw) / 2, topY, nw, lh);")],
        ["템플릿 env", cs.includes('Env("TIGUCLAW_INDICATOR_WAIT_LABEL")')],
        ["대기 분기가 고리 따라가기 앞", cs.indexOf("if (waitC > 0) {") < cs.indexOf("Point p = Cursor.Position;")],
      ]);
      out.push(assert(
        "Y12 Windows 도우미 원문(C# — 실행은 인계): 같은 요청 규칙(끝에만 `;` · `:wait:` · 주기>0) · 같은 카운트다운 식 · 위쪽 가운데 · 고리 숨김 · 대기 중 고리 건너뜀 · env 템플릿",
        csF.ok,
        csF.got,
      ));
    }
    if (process.platform === "darwin") {
      // 대기 모드가 부르는 AppKit 메서드가 **그 클래스에 실제로 있는지** — 창을 만들지 않고 셀렉터만 묻는다(구현 R1: `NSPanel.setFrame:` 은 없어 도우미가 죽었다).
      const { execFileSync } = await import("node:child_process");
      const probe = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e",
        "ObjC.import('AppKit'); JSON.stringify({panelSetFrameDisplay: $.NSPanel.instancesRespondToSelector('setFrame:display:'), panelSetFrame: $.NSPanel.instancesRespondToSelector('setFrame:'), " +
        "viewSetFrame: $.NSView.instancesRespondToSelector('setFrame:'), orderOut: $.NSPanel.instancesRespondToSelector('orderOut:'), setString: $.NSTextField.instancesRespondToSelector('setStringValue:'), sizeToFit: $.NSTextField.instancesRespondToSelector('sizeToFit')})"],
        { encoding: "utf8", timeout: 10_000 }).trim();
      const sel = JSON.parse(probe) as Record<string, boolean>;
      out.push(assert("★Y12 맥 대기 모드가 부르는 메서드가 실제로 있다(창 0 — 셀렉터 질의): 패널 `setFrame:display:` · 뷰 `setFrame:` · `orderOut:` · `setStringValue:` · `sizeToFit` (패널 `setFrame:` 은 없다 — 그래서 쓰지 않는다)",
        sel["panelSetFrameDisplay"] === true && sel["viewSetFrame"] === true && sel["orderOut"] === true && sel["setString"] === true && sel["sizeToFit"] === true && sel["panelSetFrame"] === false, sel));
    } else {
      out.push(skip("Y12 맥 대기 모드 메서드 존재", "맥에서만 — osascript"));
    }
    {
      // 실제 판독기(`watchIndicatorChild`) 위에서 대기 요청 응답 — 분할 줄 · 옛 요청 응답은 대응이 아니다.
      const stdout = new PassThrough();
      const child = { pid: 1, stdout, on: () => undefined, kill: () => true };
      let req = "";
      const ind = indM.newIndicator({
        start: (o: Rec) => indM.watchIndicatorChild(child, o),
        request: async (_f: string, r: string) => { req = r; },
      }, { stopDir });
      indM.showIndicator(ind, "o", "L", () => {}, () => {}, "W {n}");
      stdout.write('{"ready":1,"pill":{"x":1,"y":2,"w":3,"h":4}}\n');
      await sleep(5);
      const p = indM.setIndicatorWaiting(ind, Date.now(), 30_000, () => {});
      await until(() => req !== "");
      stdout.write('{"pill":{"x":1,"y":2,"w":9,"h":4},"req":"old-req;"}\n');
      await sleep(20);
      const pendingAfterOld = ind["pendingMove"] === req;
      const line = JSON.stringify({ pill: { x: 1, y: 2, w: 9, h: 4 }, req });
      stdout.write(line.slice(0, 10));
      await sleep(10);
      stdout.write(`${line.slice(10)}\n`);
      const ok = await p;
      out.push(assert("Y12 판독기 위: 옛 요청 응답은 대응이 아니다(대기 유지) · 분할된 대응 줄이 오면 응답 확정 · 그 사각형 반영", pendingAfterOld && ok && (ind["ready"] as { pill: { w: number } }).pill.w === 9, { pendingAfterOld, ok, req }));
    }
    {
      // 응답 대기(`PILL_MOVE_WAIT_MS`)가 대기 시간 안에서 흐르므로 상한을 넉넉히.
      const a = await arena({ idle: [0, 99], timing: { recheckMs: 40 }, noAnswer: true });
      const T = a.tools("t1");
      const r = await T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      out.push(assert("Y12 도우미가 대기 요청에 답하지 않아도 대기·재관찰은 그대로(표시는 내리지 않고 기다림 — 중지 단추 유지) · 로그 한 줄", textOf(r).includes("입력을 하나도 보내지 않았습니다") && a.lines.some((l) => l.includes("대기 모드 응답 없음")), a.lines.filter((l) => l.includes("대기"))));
      await a.plugin.stop();
    }
    {
      const a = await arena({ idle: [0, 99], timing: FAST, noIndicator: true });
      const T = a.tools("t1");
      const r = await T.doTool.handler({ frameId: await a.frame(T.look), steps: KEYS }, ex());
      out.push(assert("Y12 표시 없는 배선도 같은 대기(표시 실패는 조작을 막지 않는다)", textOf(r).includes("입력을 하나도 보내지 않았습니다") && a.idleCalls.length === 2, textOf(r).slice(0, 80)));
      await a.plugin.stop();
    }

    // ── Y13 순수부 — `beginAction` 옵션 · 판독기 · env 값 ─────────────────────────────────────────
    {
      const d = ctl.newDesktop();
      const b1 = ctl.beginAction(d, "o", Date.now(), 0);
      const b2 = ctl.beginAction(d, "o", Date.now(), 0, { yieldToUser: true });
      const d2 = ctl.newDesktop();
      d2["handback"] = { atMs: 1 };
      const b3 = ctl.beginAction(d2, "o", Date.now(), 0, { yieldToUser: true });
      const d3 = ctl.newDesktop();
      const b4 = ctl.beginAction(d3, "o", Date.now(), null, { yieldToUser: true });
      const d4 = ctl.newDesktop();
      d4["active"] = { owner: "other", startedMs: 1 };
      const b5 = ctl.beginAction(d4, "o", Date.now(), 0, { yieldToUser: true });
      out.push(assert(
        "Y13 `beginAction`: 옵션 없으면 종전 `user-active` 거절 · `yieldToUser` 면 점유·리스를 잡고 `waitFirst` · 잠금·유휴 모름·다른 소유자 점유는 종전 거절",
        b1["reason"] === "user-active" && b2["ok"] === true && b2["waitFirst"] === true && d["active"] !== null &&
          b3["reason"] === "user-stopped" && b4["reason"] === "idle-unknown" && b5["reason"] === "busy-other",
        { b1, b2, b3, b4, b5 },
      ));
      const oc1 = ctl.stepsOutcome('{"step":0}\n{"stopped":1,"why":"user-active","saw":""}\n', 3, true);
      const oc2 = ctl.stepsOutcome('{"step":0}\n{"step":1}\n{"busy":1}\n', 2, true);
      const oc3 = ctl.stepsOutcome('{"step":0}\n{"refused":"key-already-down","i":0,"key":"x","held":"X"}\n{"busy":1}\n', 2, true);
      const oc4 = ctl.stepsOutcome('{"step":0}\n{"step":1}\n{"busy":1}\n', 2, false);
      out.push(assert(
        "Y13 판독기: `user-active` 멈춤 = 그 단계부터 «미실행» · 완주 + `busy` = 전부 «완료» + `busyAfter` · 실패로 끝나도 `busy` 증거는 남는다 · 거절 줄이 있으면 `busy` 무시",
        oc1.stoppedAt?.why === "user-active" && oc1.status.join() === "완료,미실행,미실행" && oc2.busyAfter === true && oc2.status.join() === "완료,완료" && oc3.busyAfter === undefined &&
          oc4.busyAfter === true && oc4.status.join() === "완료,완료",
        { oc1, oc2, oc3, oc4 },
      ));
      const env0 = winM.controlEnv([], false);
      const env1 = winM.controlEnv([], false, "/s", { epsMs: 100, sinceMs: 1234.4 });
      out.push(assert("Y13 env: 양보 판정은 값이 있을 때만 `ε,기준`(정수), 없으면 빈 값을 **명시** — Windows `controlEnv` 와 공통 `yieldEnv` 가 같은 모양",
        env0["TIGUCLAW_YIELD"] === "" && env1["TIGUCLAW_YIELD"] === "100,1234" && ctl.yieldEnv(undefined) === "" && ctl.yieldEnv({ epsMs: 100, sinceMs: 1234.4 }) === "100,1234", { env0: env0["TIGUCLAW_YIELD"], env1: env1["TIGUCLAW_YIELD"] }));
    }

    // ── Y14 Windows 실행부 원문(실행은 인계) — 판정식 · 순환 한 줄 · 발사구 끈적 판정 · 멈춤 자리 셋 · 열 끝 · 예산 ────────
    {
      const inv = winM.controlInvocation([], false);
      const ps = Buffer.from(inv.args[inv.args.length - 1] ?? "", "base64").toString("utf16le");
      const at = (s: string): number => ps.indexOf(s);
      const cmdLen = [inv.file, ...inv.args].join(" ").length + 4;
      out.push(assert(
        "★Y14 Windows 실행부 원문: `GetLastInputInfo` 선언 · 유휴 차 32비트 순환 한 줄 · 사람 = L > 기준 그리고 L > LO+ε · 안전 지점 사유는 멈춤 파일 먼저 · 발사구에서 쏘기 전 끈적 판정·LO 갱신 · `mark`·`wait`·`glide` 가 같은 사유 · 열 끝 busy(멈춤·거절 없을 때만) · 최종 줄 `busy` · 들여쓰기 없음",
        ps.includes("public static extern bool GetLastInputInfo(ref LI p);") &&
          ps.includes("$d=([int64][Environment]::TickCount -band 4294967295)-$l.t;if($d -lt 0){$d+=4294967296};$L=(NE)-$d;$L -gt $YS -and $L -gt $LO+$YE") &&
          ps.includes("function Halt{if(StopAsked){'user-esc'}elseif($HU -or (Hum)){$script:HU=1;'user-active'}else{''}}") &&
          at("function Send($i){ if($YV -and !$HU -and (Hum)){$script:HU=1}; $script:LO=NE;") >= 0 &&
          at("elseif($e.t -eq 'mark'){ $h=Halt; if($h){") >= 0 && at("$h=WaitOrStop ([int]$e.ms); if($h){") >= 0 && at("$gstop=Halt; if($gstop){ break }") >= 0 && at("if(-not $gstop){ $gstop=Halt }") >= 0 &&
          at("$BZ=0;if(($null -eq $STOP) -and !$REF -and $YV -and ($HU -or (Hum))){$BZ=1;Emit '{\"busy\":1}'}") >= 0 && ps.includes(',"busy":\' + $BZ + \'}') &&
          // 조작 스크립트 줄은 들여쓰기 없이 간다(감싸는 오류 처리부는 `psArgs` 몫이라 대상 아님).
          ps.includes("\nelseif($e.t -eq 'mousedown')") && !ps.includes("\n  elseif(") && ps.includes("$YV=[string]$env:TIGUCLAW_YIELD;"),
        { cmdLen },
      ));
      out.push(assert("★Y14 Windows 조작 명령줄(실행 파일 포함) 예산 31,500자 유지", cmdLen <= 31_500, `${String(cmdLen)}자`));
      const winSrc = await fs.readFile(new URL("../../../plugins/computer-use/src/win.ts", import.meta.url), "utf8");
      const idleF = fragments([
        ["실패면 {\"s\":null}", winSrc.includes(`"if(-not [TC.Idle]::GetLastInputInfo([ref]$l)){ [Console]::Out.WriteLine('{\\"s\\":null}'); return }",`)],
        ["32비트 순환 보정", winSrc.includes(`"$d = [int64][TC.Idle]::GetTickCount() - [int64]$l.dwTime; if($d -lt 0){ $d += 4294967296 }",`)],
        ["옛 무보정 차 없음", !winSrc.includes("([TC.Idle]::GetTickCount() - $l.dwTime)")],
      ]);
      out.push(assert("★Y14 Windows 부모 유휴 조회: `GetLastInputInfo` 실패면 `{\"s\":null}`(= 모름 → 쓰는 중 · 대기 유지) · 틱 차는 실행부와 같은 32비트 순환 보정",
        idleF.ok, idleF.got));
    }

    // ── Y15 맥 실행부 빈 연습 — 제품 `post`(제품 스크립트 · 입력·클립보드 0)로 판정식 ─────────────────────
    if (process.platform !== "darwin") {
      out.push(skip("Y15 맥 실행부 빈 연습 판정식", "맥에서만 — osascript"));
    } else {
      const since = Date.now();
      // 기준 = 실행 직전(부모의 «유휴 조회 호출 직전» 자리) — 실행부 시작보다 이르다.
      const run = async (events: Rec[], dryLastInput: string, extra: Rec = {}): Promise<{ r: Rec; last: Rec; oc: ReturnType<ControlModule["stepsOutcome"]>; steps: number }> => {
        const y = { epsMs: ctl.SELF_INPUT_EPSILON_MS, sinceMs: Date.now() };
        const r = await macM.post(events, undefined, { dry: true, yield: y, dryLastInput, ...extra });
        const stdout = String(r["stdout"] ?? "");
        const last = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as Rec;
        const steps = events.filter((e) => e["t"] === "mark").length;
        return { r, last, oc: ctl.stepsOutcome(stdout, steps, r["ok"] === true), steps };
      };
      const W = (ms: number, i: number): Rec[] => [{ t: "mark", i }, { t: "wait", ms }];
      const KD = (key: string, i: number, t = "keydown"): Rec[] => [{ t: "mark", i }, { t, key }];
      // 기준 이전 입력 → 안 멈춤.
      const before = await run([...W(150, 0)], "at:-1000");
      // 기준 이후, `wait` 도중 → 그 단계 미실행·user-active.
      const during = await run([...W(600, 0), ...W(10, 1)], "at:200");
      // OS 가 우리 발사를 ε 안에서 늦게 기록 → 안 멈춤 · ε 밖이면 사람과 구별할 수 없다(멈춤 — 계약의 한계를 그대로 잰다).
      const eps = await run([...KD("a", 0), ...W(300, 1), ...KD("a", 2, "keyup"), ...W(200, 3)], `self:${String(ctl.SELF_INPUT_EPSILON_MS - 70)}`);
      const epsOut = await run([...KD("a", 0), ...W(300, 1)], `self:${String(ctl.SELF_INPUT_EPSILON_MS + 80)}`);
      // 끈적: 2번째 발사 시도 직전 판정 순간의 입력 → 우리 발사가 덮어 다음 mark 의 즉시 판정은 음성인데도 멈춘다.
      const sticky = await run([...KD("a", 0), ...W(300, 1), ...KD("a", 2, "keyup"), ...W(50, 3)], "tried:2");
      // 열 끝: 마지막 발사 시도 직전 입력 · 다음 mark 없음 → busy.
      const end = await run([...KD("a", 0), ...W(300, 1), ...KD("a", 2, "keyup")], "tried:2");
      // 멈춤 파일이 먼저.
      const sf = path.join(stopDir, "yield-stopfile");
      await fs.writeFile(sf, "");
      const stopFirst = await run([...W(200, 0)], "at:-1", { stopFile: sf });
      await fs.rm(sf, { force: true });
      // 양보 끔(본 입력이 아님) → 시험 입력이 있어도 안 멈춤.
      const offR = await macM.post([...W(300, 0)], undefined, { dry: true, dryLastInput: "at:50" });
      const offLast = JSON.parse(String(offR["stdout"] ?? "").trim().split("\n").pop() ?? "{}") as Rec;
      out.push(assert(
        "★Y15 맥 빈 연습(제품 스크립트): 기준 이전 = 안 멈춤 · 기준 이후 `wait` 도중 = 그 단계 `user-active`(미실행) · 우리 발사가 ε 안에서 기록 = 안 멈춤(ε 밖이면 멈춤 — 구별 불가의 경계) · 멈춤 파일이 먼저(`user-esc`) · 양보 끔 = 안 멈춤 · 발사 0",
        before.oc.stoppedAt === undefined && before.oc.busyAfter === undefined &&
          during.oc.stoppedAt?.i === 0 && during.oc.stoppedAt.why === "user-active" && during.oc.status.join() === "미실행,미실행" &&
          eps.oc.stoppedAt === undefined && eps.oc.busyAfter === undefined && epsOut.oc.stoppedAt?.i === 1 && epsOut.oc.stoppedAt.why === "user-active" &&
          stopFirst.oc.stoppedAt?.why === "user-esc" &&
          offLast["stopped"] === null && offLast["busy"] === 0 &&
          [before, during, eps, epsOut, sticky, end].every((x) => x.last["fired"] === 0),
        { before: before.oc, during: during.oc, eps: eps.oc, epsOut: epsOut.oc, stopFirst: stopFirst.oc.stoppedAt, offLast },
      ));
      out.push(assert(
        "★Y15 끈적 판정: 2번째 발사 시도 직전에 본 사람 입력은 우리 발사가 «마지막 입력» 을 덮어도 남아 다음 `mark`(4번째)에서 `user-active` — 1~3 «완료»",
        sticky.oc.stoppedAt?.i === 3 && sticky.oc.stoppedAt.why === "user-active" && sticky.oc.status.join() === "완료,완료,완료,미실행",
        sticky.oc,
      ));
      out.push(assert(
        "★Y15 열 끝 busy(생산→판독): 마지막 발사 직전 사람 입력 · 다음 mark 없음 → 실제 stdout 의 `{\"busy\":1}` → `busyAfter` · 전 단계 «완료» · 최종 줄 busy 1",
        end.oc.busyAfter === true && end.oc.stoppedAt === undefined && end.oc.status.join() === "완료,완료,완료" && end.last["busy"] === 1,
        { oc: end.oc, last: end.last },
      ));
      // 바깥 env 에 두 변수가 켜져 있어도 일반 빈 연습(dryPost)·해제 꼴은 끈다(명시 덮어쓰기).
      const saved = [process.env.TIGUCLAW_YIELD, process.env.TIGUCLAW_DRY_LAST_INPUT];
      process.env.TIGUCLAW_YIELD = `100,${String(since)}`;
      process.env.TIGUCLAW_DRY_LAST_INPUT = "at:50";
      try {
        const plain = await macM.dryPost([...W(300, 0)]);
        const relR = await macM.post([{ t: "wait", ms: 300 }], undefined, { dry: true });
        const relLast = JSON.parse(String(relR["stdout"] ?? "").trim().split("\n").pop() ?? "{}") as Rec;
        out.push(assert("★Y15 바깥 env 에 양보 두 변수가 켜져 있어도 일반 빈 연습·해제 꼴 post 는 끈다(명시 빈 값) — 멈춤·busy 없음",
          plain["stopped"] === false && relLast["stopped"] === null && relLast["busy"] === 0, { plain, relLast }));
      } finally {
        if (saved[0] === undefined) delete process.env.TIGUCLAW_YIELD; else process.env.TIGUCLAW_YIELD = saved[0];
        if (saved[1] === undefined) delete process.env.TIGUCLAW_DRY_LAST_INPUT; else process.env.TIGUCLAW_DRY_LAST_INPUT = saved[1];
      }
      const ps = macM.POST_SCRIPT;
      const postF = fragments([
        ["HID 유휴", ps.includes("return nowEp() - Number($.CGEventSourceSecondsSinceLastEventType(1, 0xFFFFFFFF)) * 1000;")],
        ["시험 입력은 빈 연습만", ps.includes("var PROBE = DRY ? envOf('TIGUCLAW_DRY_LAST_INPUT') : '';")],
        ["끈적 판정이 발사 앞", ps.indexOf("if (YON && !HU && human()) { HU = true; }") < ps.indexOf("$.CGEventPost(SESSION_TAP, ev);")],
      ]);
      out.push(assert("Y15 맥 실행부 원문: 실 입력은 HID 유휴(`CGEventSourceSecondsSinceLastEventType(1, any)`)로 · 시험 입력은 빈 연습일 때만 읽는다 · 발사구에서 쏘기 전 끈적 판정",
        postF.ok, postF.got));
    }

    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(stopDir, { recursive: true, force: true }).catch(() => {});
    return out;
  },
};
