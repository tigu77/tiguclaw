/**
 * 회귀: **진행 중이던 시도가 취소되면 잡 합계는 하한이다** (2026-12-22, 로드맵 «실패·취소 사용량»).
 *
 * 잡는 것: 취소(잡 취소 `WorkerCancelledError`·사용자 중지 `UserCancelledError`)는 실패가 아니라 `turn_error` 를 안 내는데,
 *  그 시도의 사용량도 어디에도 남지 않아 앞선 완료 턴의 합계가 캐시까지 **완전한 값처럼** `run_info`·잡 카드에 나갔다
 *  (격리 합성 `_workspace/_scratch/usage3-k4m/before.log` S3b·S3c). 턴 사이(진행 중 시도 없음)의 취소는 완전한 합계가 맞다.
 *  보존: 취소는 `turn_error`·실패 시도·폴백 기록에 안 들어간다(건강 점검·실패 집계 제외 그대로).
 * 등급: 동작 — 실제 파사드(`runRegionA`, 어댑터만 대역) → 버스 → 잡 장부 → `formatRunInfo` · 실제 카드 함수(`setJobUsage`). 모델 호출 0.
 */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { getEventBus } from "../../core/eventbus.js";
import { __setAdapterForTest, runRegionA } from "../../core/llm-runtime/index.js";
import { UserCancelledError } from "../../core/steering.js";
import {
  __resetJobsForTest, cancelJob, formatRunInfo, getJob, getJobForRead, markCancelled, parentJobIdOf, registerJob, WorkerCancelledError,
} from "../../core/worker-jobs.js";
import { assert, assertIsolated, loadPluginModule, type Assertion, type RegressionCheck } from "./_framework.js";

const read = (file: string): string => readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
const fn = (source: string, name: string): string => {
  const start = source.indexOf(`      const ${name} =`);
  const end = source.indexOf("\n      };", start);
  if (start < 0 || end < 0) throw Error(`missing function ${name}`);
  return source.slice(start, end + "\n      };".length);
};
/** `window.<name> = ...` 로 내건 화면 함수 원문. */
const window_ = (source: string, name: string): string => {
  const start = source.indexOf(`      window.${name} =`);
  const end = source.indexOf("\n      };", start);
  if (start < 0 || end < 0) throw Error(`missing window.${name}`);
  return source.slice(start, end + "\n      };".length);
};

export const check: RegressionCheck = {
  name: "job-usage-cancelled-attempt",
  guards: "진행 중 시도가 취소된 잡의 사용량이 미확인 표시 없이 완전한 합계(캐시 포함)로 run_info·잡 카드에 나가던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const bus = getEventBus();
    const turnEvents: string[] = [];
    const lifecycle: Array<{ type: string; payload: Record<string, unknown> & { usage?: unknown } }> = [];
    const off = bus.subscribe((e) => {
      if (e.type.startsWith("llm.turn_") && e.type !== "llm.turn_meta") turnEvents.push(e.type);
      // ⑦ 이 쓰는 실제 발행 순서·페이로드(종료 이벤트의 합계는 발행 시점 사본).
      if (e.type === "worker.cancelled" || e.type === "llm.turn_cancelled") lifecycle.push(structuredClone({ type: e.type, payload: e.payload as Record<string, unknown> }));
    });
    type Beh = "ok" | "cancelJob" | "userStop";
    let script: Beh[] = [];
    const restore = __setAdapterForTest(async (_a, input) => {
      const b = script.shift() ?? "ok";
      if (b === "ok") return { text: "done", model: "m-ok", usage: { inputTokens: 1000, cachedTokens: 400, outputTokens: 50 } };
      if (b === "cancelJob") { cancelJob(parentJobIdOf(input.threadKey)!); throw new WorkerCancelledError(); }
      throw new UserCancelledError();
    });
    const turn = async (threadKey: string, signal?: AbortSignal, internal = false): Promise<void> => {
      try {
        await runRegionA({ text: "x", threadKey, channel: "cli", cwd: process.env.TIGUCLAW_HOME!, toolPolicy: { mode: "none" },
          systemPromptOverride: "fixture", ...(signal ? { abortSignal: signal } : {}), ...(internal ? { internal: true } : {}) },
        { chain: [[{ adapter: "openai", provider: "pa", model: "a" }, { adapter: "openai", provider: "pb", model: "b" }]] });
      } catch { /* 취소는 던진다 */ }
    };
    const mk = (label: string): string =>
      registerJob({ label, task: "synthetic", threadKey: "dashboard:cancel-usage", channel: "dashboard", channelUserId: "u" });
    const locale = JSON.parse(read("locales/ko.json")) as Record<string, string>;
    const tokenSource = read("packages/dashboard/js/token-delta.js");
    const ui = runInNewContext(
      fn(tokenSource, "usageSummary") + "\n" + fn(read("packages/dashboard/js/background-drawer.js"), "setJobUsage") + "\n({setJobUsage})",
      { fmtTokens: (n: number) => String(n),
        i18n: (key: string, args: Record<string, unknown> = {}) => (locale[key] ?? `«missing ${key}»`).replace(/\{(\w+)\}/g, (_, k: string) => String(args[k])) },
    ) as { setJobUsage: (entry: unknown, u: unknown) => void };
    const render = (u: unknown) => { const entry = { usageEl: { textContent: "", title: "", style: {} as { display?: string } } }; ui.setJobUsage(entry, u); return entry.usageEl; };
    __resetJobsForTest();
    try {
      // ① 완료 턴 뒤 진행 중 시도가 잡 취소로 끝남
      const a = mk("cancel-inflight");
      script = ["ok", "cancelJob"];
      turnEvents.length = 0;
      await turn(`worker:${a}`);
      await turn(`worker:${a}`);
      const ua = structuredClone(getJob(a)!.usage!);
      const ia = formatRunInfo(getJobForRead(a)!);
      const va = render(ua);
      out.push(
        assert("① 잡 취소된 진행 중 시도는 장부에 «중지 시도 미확인» 1 — 완료 턴 합계는 그대로", ua.unreportedCancelledAttempts === 1 && ua.turns === 1 && ua.inputTokens === 1000, ua),
        assert("① run_info 는 하한으로 밝히고 캐시 합계를 내지 않는다", ia.includes("하한") && ia.includes("중지된 시도 1회") && !ia.includes("캐시 400") && ia.includes("종료: 중지"), ia),
        assert("① 잡 카드도 하한(+)·적중률 숨김·안내", va.textContent.endsWith("+") && !va.textContent.includes("%") && va.title.includes("중지된 시도 1회"), va),
        assert("① 취소는 실패가 아니다 — turn_error·실패 시도·폴백 기록 0, 다음 후보도 시도하지 않는다",
          !turnEvents.includes("llm.turn_error") && turnEvents.filter((t) => t === "llm.turn_cancelled").length === 1 &&
            (ua.unreportedFailedAttempts ?? 0) === 0 && (getJob(a)!.runTrace?.fallbacks ?? 0) === 0 && script.length === 0, { turnEvents, ua }),
      );
      // ② 사용자 중지(/stop 신호)로 진행 중 시도가 끝남
      const b = mk("user-stop");
      script = ["ok", "userStop"];
      await turn(`worker:${b}`);
      const ac = new AbortController();
      ac.abort(new UserCancelledError());
      await turn(`worker:${b}`, ac.signal);
      markCancelled(b, "상위 대화가 중단됨");
      const ib = formatRunInfo(getJobForRead(b)!);
      out.push(assert("② 사용자 중지도 같은 표시(하한·캐시 미표시)", getJob(b)!.usage!.unreportedCancelledAttempts === 1 && ib.includes("하한") && !ib.includes("캐시 400"), ib));
      // ③ 턴 사이 취소 — 진행 중 시도 없음: 완전한 합계가 맞다(과잉 표시 금지)
      const c = mk("between-turns");
      script = ["ok"];
      await turn(`worker:${c}`);
      cancelJob(c);
      const ic = formatRunInfo(getJobForRead(c)!);
      out.push(assert("③ 턴 사이 취소는 완전한 합계 그대로(하한 아님·캐시 표시)", (getJob(c)!.usage!.unreportedCancelledAttempts ?? 0) === 0 && !ic.includes("하한") && ic.includes("캐시 400"), ic));
      // ④ 완료 턴 없이 취소 — «관측 없음» 에 미확인을 붙이고, 카드는 보일 숫자가 없으니 그리지 않는다(실패뿐과 같은 규칙)
      const d = mk("cancel-only");
      script = ["cancelJob"];
      await turn(`worker:${d}`);
      const id = formatRunInfo(getJobForRead(d)!);
      const vd = render(structuredClone(getJob(d)!.usage!));
      out.push(assert("④ 완료 턴 0 취소는 0 이 아니라 미확인 — 카드는 비움", id.includes("완료 턴 0 — 관측 없음 · 중지된 시도 1회의 사용량 미확인") && vd.textContent === "", { id, vd }));
      // ⑤ 내부 호출 취소는 사용자 턴이 아니다 — 이벤트 없음
      const e = mk("internal");
      script = ["cancelJob"];
      turnEvents.length = 0;
      await turn(`worker:${e}`, undefined, true);
      out.push(assert("⑤ 내부 호출 취소는 turn_cancelled 미발행", !turnEvents.includes("llm.turn_cancelled") && getJob(e)!.usage === undefined, turnEvents));
      // ⑥ 화면 단조 — 취소 전 스냅샷(종료 이벤트가 먼저 실어 보낸 값)이 나중 값을 되돌리지 않는다
      const entry = { usageEl: { textContent: "", title: "", style: {} } };
      ui.setJobUsage(entry, ua);
      const after = entry.usageEl.textContent;
      ui.setJobUsage(entry, { ...ua, unreportedCancelledAttempts: 0 });
      out.push(assert("⑥ 옛 스냅샷이 «중지 시도 미확인» 을 지우지 않음", entry.usageEl.textContent === after && after.endsWith("+"), entry));
      // ⑦ 실제 종료 카드 — `cancelJob` 은 `worker.cancelled`(옛 합계)를 먼저 내고 취소 신호는 그 뒤에 온다. 끝난 잡은 진행 중 목록에 없으므로
      //  화면은 그 잡의 단건에서 합계를 받아야 한다. 실제 SSE 분기 → 실제 카드 함수 → 실제 라우트(가짜 fetch 가 라우트를 직접 부른다).
      const cancelledEv = lifecycle.find((e) => e.type === "worker.cancelled" && e.payload.jobId === a);
      const turnCancelledEv = lifecycle.find((e) => e.type === "llm.turn_cancelled" && e.payload.threadKey === `worker:${a}`);
      const { handleWorkerJobs } = await loadPluginModule<{ handleWorkerJobs: (ctx: never) => Promise<void> }>("../../../plugins/http-bridge/routes-work.js");
      const route = async (url: string): Promise<Record<string, unknown>> => {
        let body = "";
        const res = { writeHead: () => res, setHeader: () => {}, end: (b: string) => { body = b; } };
        await handleWorkerJobs({ url: new URL(`http://x${url.replace(/^\/api/, "")}`), res } as never);
        return JSON.parse(body) as Record<string, unknown>;
      };
      const fetched: string[] = [];
      const card = { usageEl: { textContent: "", title: "", style: {} } };
      const drawer = read("packages/dashboard/js/background-drawer.js");
      const sseSrc = read("packages/dashboard/js/sse.js");
      const sseAt = sseSrc.indexOf('        if (ev.type === "llm.turn_cancelled") {');
      const sseBlock = sseAt < 0 ? "" : sseSrc.slice(sseAt, sseSrc.indexOf("\n        }", sseAt) + "\n        }".length);
      const win: Record<string, unknown> = {};
      const cardUi = runInNewContext(
        fn(tokenSource, "usageSummary") + "\n" + fn(drawer, "setJobUsage") + "\n" +
          // 목록 재조회(진행 중 잡만 — `runningOnly`)를 실제 화면처럼 반영한다: 목록에 든 잡의 합계만 카드로 간다.
          "window.refreshJobUsageSoon = () => fetch('/api/worker-jobs').then((r) => r.json()).then((d) => { for (const j of d.jobs) if (jobCards.has(j.jobId) && j.usage) setJobUsage(jobCards.get(j.jobId), j.usage); });\n" +
          window_(drawer, "refreshJobUsageOf") + "\n({ setJobUsage, onEvent: (ev) => { " + sseBlock + " } })",
        { window: win, jobCards: new Map([[a, card]]),
          fetch: (url: string) => { fetched.push(url); return route(url).then((d) => ({ ok: true, status: 200, json: async () => d })); },
          fmtTokens: (n: number) => String(n),
          i18n: (key: string, args: Record<string, unknown> = {}) => (locale[key] ?? `«missing ${key}»`).replace(/\{(\w+)\}/g, (_, k: string) => String(args[k])) },
      ) as { setJobUsage: (entry: unknown, u: unknown) => void; onEvent: (ev: unknown) => void };
      cardUi.setJobUsage(card, cancelledEv?.payload.usage);
      const beforeCard = card.usageEl.textContent;
      if (turnCancelledEv !== undefined) cardUi.onEvent(turnCancelledEv); // 없으면 아래 전제 단정이 빨강으로 말한다.
      for (let i = 0; i < 20; i += 1) await new Promise<void>((r) => setImmediate(r));
      const list = await route("/api/worker-jobs");
      out.push(
        assert("⑦ 전제: 종료 이벤트가 먼저(옛 완전값)·취소 신호가 뒤 — 끝난 잡은 진행 중 목록에 없다(목록 계약 그대로)",
          cancelledEv !== undefined && turnCancelledEv !== undefined && lifecycle.indexOf(cancelledEv) < lifecycle.indexOf(turnCancelledEv) &&
            !beforeCard.endsWith("+") && !(list.jobs as Array<{ jobId: string }>).some((j) => j.jobId === a),
          { order: lifecycle.map((e) => e.type), beforeCard }),
        assert("⑦ 실제 종료 카드가 취소 신호 뒤 하한(+)·«중지된 시도 1회» 로 바뀐다 — run_info 와 같은 값",
          card.usageEl.textContent.endsWith("+") && card.usageEl.title.includes("중지된 시도 1회") &&
            fetched.includes(`/api/worker-jobs?jobId=${encodeURIComponent(a)}`),
          { card: card.usageEl, fetched }),
      );
    } finally {
      restore();
      off();
      __resetJobsForTest();
    }
    return out;
  },
};
