/**
 * 회귀: **백그라운드 매니저·서브 카드의 추론 강도가 사라지지 않는다** (2026-12-13 v0.91.0 후보 — 정태님 «그 표시 누락도 고쳐서 검증해줘»).
 *
 * 관측: 진행 중 매니저 카드 조회에 `usage.turns=0`·`summary.executions=2`·강도 필드 없음 — 잡 합계는 요약 실행(`llm.auxiliary_usage`)만으로도
 *  생기는데, 화면 `setJobUsage` 가 그 합계를 «강도 없음» 으로 받아 실시간 턴 시작(`llm.turn_meta`)이 붙인 강도를 지웠다. 새로고침이면 서버가
 *  진행 턴의 모델·강도를 들고 있지 않아 재생 창(50) 밖으로 밀린 턴 시작은 영영 안 왔다.
 * 지키는 것: 표시 원천은 **그 잡의 가장 최근 턴 경계(시작·끝)의 요청 모델·실제 전송 강도** 하나 — 서버가 든다(`WorkerJobRecord.effort`).
 *  사용량·요약만 바뀐 갱신은 강도를 안 바꾼다 · 새로고침(스냅샷)에도 서 있다 · 늦게 재생된 옛 턴 시작이 새 값을 덮지 않는다 · 모델이 바뀌면
 *  새 모델의 강도(모르면 없음) · «안 보냄» 표식은 그대로 «기본» · 매니저·서브 같은 규칙. 프로필 이름에서 추측하지 않는다.
 * 등급: 서버(실제 이벤트 버스 → 잡 기록 → 잡 목록 응답 모양) + 화면(미니 DOM 에 실제 대시보드 스크립트, SSE 처리기 `renderEvent`·하이드레이션 `handleWorkerEvent`).
 */
import { assert, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, jsonResponse, makeClock } from "./_mini-dom.js";

export const check: RegressionCheck = {
  name: "bg-job-effort-kept",
  guards:
    "백그라운드 매니저·서브 카드의 추론 강도가 요약·사용량만 바뀐 갱신에 지워지고, 새로고침하면 진행 턴의 강도가 빠지고, 늦게 재생된 옛 턴 시작이 새 값을 덮던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    // ── ① 서버 — 턴 시작·끝이 잡의 «현재 모델·강도» 를 든다(시각 포함) · 요약 실행은 안 바꾼다 · 잡 목록·수명 이벤트가 싣는다 ──
    const { getEventBus, initEventBus } = await import("../../core/eventbus.js");
    try { getEventBus(); } catch { initEventBus(); }
    const wj = await import("../../core/worker-jobs.js");
    wj.__resetJobsForTest();
    const jid = wj.registerJob({ channel: "cli", channelUserId: "u", task: "t", kind: "worker", label: "강도잡", threadKey: "cli:effort" });
    const tk = `worker:${jid}`;
    const bus = getEventBus();
    bus.publish({ type: "llm.turn_meta", ts: 1_000, payload: { threadKey: tk, adapter: "codex", model: "gpt-6.2-sol", reasoning: "high" } });
    const afterMeta = { ...wj.getJob(jid)?.effort };
    bus.publish({ type: "llm.auxiliary_usage", ts: 2_000, payload: { threadKey: tk, purpose: "summary", executionId: "s1", ok: true, inputTokens: 5, outputTokens: 1 } });
    const afterSummary = { ...wj.getJob(jid)?.effort };
    const u0 = wj.getJob(jid)?.usage;
    const usageAfterSummary = u0 === undefined ? undefined : { ...u0, summary: u0.summary === undefined ? undefined : { ...u0.summary } };
    bus.publish({ type: "llm.turn_done", ts: 3_000, payload: { threadKey: tk, model: "claude-opus-5-5-20261101", reasoning: "default" } }); // 응답 식별자(요청 별칭과 다름)
    const afterDone = { ...wj.getJob(jid)?.effort };
    bus.publish({ type: "llm.turn_meta", ts: 4_000, payload: { threadKey: tk, adapter: "claude", model: "claude-opus-5-5" } }); // 강도 모름
    const afterUnknown = { ...wj.getJob(jid)?.effort };
    // 서브(`agent:` 좌표) — 실제 잡 목록 응답·단건 응답·수명 이벤트가 강도까지 싣는다(화면 ②가 이 값을 그대로 받는다)
    const aid = wj.registerJob({ channel: "cli", channelUserId: "u", task: "t", kind: "agent", label: "강도서브", threadKey: tk } as never);
    bus.publish({ type: "llm.turn_meta", ts: 5_000, payload: { threadKey: `agent:${aid}`, adapter: "codex", model: "gpt-6.2-sol", reasoning: "medium" } });
    // 잡 목록·단건 응답(`GET /worker-jobs` · `?jobId=` — 카드 하이드레이션·재연결 복구)의 실제 처리기
    const routesWork = await import(new URL("../../../plugins/http-bridge/routes-work.ts", import.meta.url).href) as { handleWorkerJobs: (ctx: unknown) => Promise<void> };
    const getJson = async (q: string): Promise<Record<string, unknown>> => {
      let body = "";
      await routesWork.handleWorkerJobs({ url: new URL(`http://x/worker-jobs${q}`), res: { headersSent: false, writableEnded: false, setHeader() {}, writeHead() {}, end(b?: string) { body = String(b ?? ""); } } });
      return JSON.parse(body || "{}") as Record<string, unknown>;
    };
    const list = ((await getJson("")).jobs ?? []) as Array<Record<string, unknown>>;
    const view = list.find((j) => j.jobId === jid);
    const agentView = list.find((j) => j.jobId === aid);
    const agentOne = await getJson(`?jobId=${aid}`);
    let lifecycle: Record<string, unknown> | undefined;
    let agentDone: Record<string, unknown> | undefined;
    const unsub = bus.subscribe((e) => {
      if (e.type !== "worker.done") return;
      const p = e.payload as Record<string, unknown>;
      if (p.jobId === jid) lifecycle = p;
      if (p.jobId === aid) agentDone = p;
    });
    wj.markDone(jid, "끝");
    wj.markDone(aid, "끝");
    unsub();
    wj.__resetJobsForTest();
    const eff = (o: unknown): { model?: string; reasoning?: string; at?: number } | undefined => (o as { effort?: { model?: string; reasoning?: string; at?: number } } | undefined)?.effort;
    out.push(assert(
      "★서버: 턴 시작이 잡의 요청 모델·전송 강도·시각을 든다 · 요약 실행(turns 0 합계)은 안 바꾼다 · 턴 끝의 응답 식별자는 안 쓴다 · 강도 모르는 턴 시작이면 강도 없음 · 서브 좌표도 같고 · 잡 목록·단건 응답·수명 이벤트가 강도까지 싣는다",
      afterMeta.model === "gpt-6.2-sol" && afterMeta.reasoning === "high" && afterMeta.at === 1_000 &&
        afterSummary.reasoning === "high" && afterSummary.at === 1_000 && usageAfterSummary?.turns === 0 && usageAfterSummary?.summary?.executions === 1 &&
        afterDone.model === "gpt-6.2-sol" && afterDone.reasoning === "high" && afterDone.at === 1_000 &&
        afterUnknown.model === "claude-opus-5-5" && afterUnknown.reasoning === undefined && afterUnknown.at === 4_000 &&
        eff(view)?.model === "claude-opus-5-5" && eff(lifecycle)?.at === 4_000 &&
        eff(agentView)?.reasoning === "medium" && eff(agentOne)?.reasoning === "medium" && eff(agentDone)?.reasoning === "medium" && eff(agentDone)?.model === "gpt-6.2-sol",
      { afterMeta, afterSummary, usageAfterSummary, afterDone, afterUnknown, view: eff(view), lifecycle: eff(lifecycle), agentView: eff(agentView), agentOne: eff(agentOne), agentDone: eff(agentDone) },
    ));

    // ── ② 화면 — 실제 대시보드 스크립트(미니 DOM) ──
    const dash = bootDashboard({ clock: makeClock(), i18n: i18nForContext, upTo: "tabs.js", allIds: true, fetch: async () => jsonResponse({}, 404), extra: { getComputedStyle: () => ({ fontSize: "11px" }) } });
    // 기대값 = 채팅 카드와 같은 렌더 함수로 그린 글자(배지와 같은 모양)
    const lbl = (m: string, r?: string): string => dash.run(`(() => { const el = document.createElement("span"); renderModelLabel(el, ${JSON.stringify(m)}, ${r === undefined ? "undefined" : JSON.stringify(r)}); return el.textContent; })()`) as string;
    const badge = (id: string): string => dash.run(`(() => { const e = jobCards.get(${JSON.stringify(id)}); return e && e.modelBadgeEl ? e.modelBadgeEl.textContent : ""; })()`) as string;
    const ev = (o: unknown): void => { dash.run(`renderEvent(${JSON.stringify(o)})`); };
    const hydrate = (p: Record<string, unknown>): void => { dash.run(`handleWorkerEvent(${JSON.stringify(p)}, "10:00")`); };
    const SUMMARY_ONLY = { turns: 0, requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, unreportedTurns: 0, unreportedCacheTurns: 0, summary: { executions: 2, inputTokens: 10, outputTokens: 2, unreported: 0 } };
    const run = (id: string, kind: "worker" | "agent") => {
      const prefix = kind === "agent" ? "agent" : "worker";
      hydrate({ jobId: id, threadKey: "dashboard:default", kind, label: "작업", status: "running", ...(kind === "agent" ? { agentName: "code-review" } : {}) });
      // 실시간 턴 시작 → 강도
      ev({ type: "llm.turn_meta", ts: 10_000, payload: { threadKey: `${prefix}:${id}`, adapter: "codex", model: "gpt-6.2-sol", reasoning: "high" } });
      const live = badge(id);
      // 요약·사용량만 바뀐 스냅샷(소유자 백필 — 서버 스냅샷엔 같은 턴의 effort 도 실린다)
      hydrate({ jobId: id, threadKey: "dashboard:default", kind, label: "작업", status: "running", usage: SUMMARY_ONLY, effort: { model: "gpt-6.2-sol", reasoning: "high", at: 10_000 } });
      const afterSummary = badge(id);
      // 서버 스냅샷에 effort 가 없는 옛 응답 모양이어도(사용량만) 강도를 지우지 않는다
      hydrate({ jobId: id, threadKey: "dashboard:default", kind, label: "작업", status: "running", usage: SUMMARY_ONLY });
      const afterBareUsage = badge(id);
      // 모델 전환 — 새 턴 시작(강도 low) · 그 뒤 늦게 재생된 옛 턴 시작(high)은 무시
      ev({ type: "llm.turn_meta", ts: 20_000, payload: { threadKey: `${prefix}:${id}`, adapter: "claude", model: "claude-opus-5-5", reasoning: "low" } });
      ev({ type: "llm.turn_meta", ts: 10_000, payload: { threadKey: `${prefix}:${id}`, adapter: "codex", model: "gpt-6.2-sol", reasoning: "high" } });
      const afterReplay = badge(id);
      // 명시적 미전송 — «기본»
      ev({ type: "llm.turn_meta", ts: 30_000, payload: { threadKey: `${prefix}:${id}`, adapter: "claude", model: "claude-opus-5-5", reasoning: "default" } });
      const notSent = badge(id);
      // 강도 모르는 턴 시작 — 강도 없음(앞 강도를 물려받지 않는다)
      ev({ type: "llm.turn_meta", ts: 40_000, payload: { threadKey: `${prefix}:${id}`, adapter: "claude", model: "claude-opus-5-5" } });
      const unknown = badge(id);
      return { live, afterSummary, afterBareUsage, afterReplay, notSent, unknown };
    };
    const mgr = run("j-mgr", "worker");
    const sub = run("j-sub", "agent");
    // 새로고침 — 빈 화면에 서버 스냅샷만(재생 창 밖이라 턴 시작 이벤트 없음): 사용량 turns 0 + effort
    hydrate({ jobId: "j-hyd", threadKey: "dashboard:default", kind: "worker", label: "작업", status: "running", usage: SUMMARY_ONLY, effort: { model: "gpt-6.2-sol", reasoning: "high", at: 50_000 } });
    const hyd = badge("j-hyd");
    // 새로고침 뒤 재생된 더 옛 턴 시작(다른 모델)은 스냅샷을 덮지 않는다 · 더 새 턴 시작은 받는다
    ev({ type: "llm.turn_meta", ts: 49_000, payload: { threadKey: "worker:j-hyd", adapter: "claude", model: "claude-opus-5-5", reasoning: "low" } });
    const hydOld = badge("j-hyd");
    ev({ type: "llm.turn_meta", ts: 51_000, payload: { threadKey: "worker:j-hyd", adapter: "claude", model: "claude-opus-5-5", reasoning: "medium" } });
    const hydNew = badge("j-hyd");
    // 서버의 실제 응답 그대로(서브 — 목록·단건·종료 이벤트)를 카드에: 강도까지 선다
    hydrate({ ...(agentView as Record<string, unknown>), threadKey: "dashboard:default" });
    const fromList = badge(String(aid));
    hydrate({ ...(agentDone as Record<string, unknown>), threadKey: "dashboard:default" });
    const fromDone = badge(String(aid));
    // 재생된 옛 활동(마지막 턴 시작보다 이전)은 모델 배지를 되돌리지 않는다 · 더 새 활동의 폴백 모델은 반영(짝이 아니면 강도 없음)
    ev({ type: "llm.activity", ts: 50_500, payload: { threadKey: "worker:j-hyd", kind: "tool", label: "Read", seq: 1, model: "gpt-6.2-sol" } });
    const oldActivity = badge("j-hyd");
    ev({ type: "llm.activity", ts: 52_000, payload: { threadKey: "worker:j-hyd", kind: "tool", label: "Read", seq: 2, model: "claude-opus-5-5-20261101" } }); // SDK 식별자(요청 별칭과 다름)
    const newActivity = badge("j-hyd");
    // 턴 시작 정보가 없는 카드에서만 활동 모델이 대체 표시로 선다
    hydrate({ jobId: "j-noturn", threadKey: "dashboard:default", kind: "worker", label: "작업", status: "running" });
    ev({ type: "llm.activity", ts: 60_000, payload: { threadKey: "worker:j-noturn", kind: "tool", label: "Read", seq: 1, model: "gpt-6.2-sol" } });
    const noTurnActivity = badge("j-noturn");
    const expect = { live: lbl("gpt-6.2-sol", "high"), afterSummary: lbl("gpt-6.2-sol", "high"), afterBareUsage: lbl("gpt-6.2-sol", "high"), afterReplay: lbl("claude-opus-5-5", "low"), notSent: lbl("claude-opus-5-5", "default"), unknown: lbl("claude-opus-5-5") };
    out.push(assert(
      "★화면(매니저·서브 같은 규칙): 실시간 턴 시작 강도 → 요약·사용량만 바뀐 스냅샷(effort 있든 없든)에도 유지 · 모델 전환 뒤 늦게 재생된 옛 턴 시작은 무시 · «안 보냄» 은 «기본» · 강도 모르는 턴은 강도 없음",
      JSON.stringify(mgr) === JSON.stringify(expect) && JSON.stringify(sub) === JSON.stringify(expect) && lbl("gpt-6.2-sol", "high") !== lbl("gpt-6.2-sol"),
      { mgr, sub, expect },
    ));
    out.push(assert(
      "★새로고침: 턴 시작 이벤트 없이 서버 스냅샷(turns 0 + effort)만으로 강도가 선다 · 재생된 더 옛 턴 시작은 덮지 않고 · 더 새 것은 받는다 · 서버 실제 응답(서브 목록·종료 이벤트) 그대로 강도가 선다 · 턴 시작 정보가 있으면 활동(재생이든 새 것이든 — SDK 식별자)은 요청 모델·강도 배지를 안 바꿈 · 턴 정보가 없는 카드에서만 활동 모델 대체 표시",
      hyd === lbl("gpt-6.2-sol", "high") && hydOld === lbl("gpt-6.2-sol", "high") && hydNew === lbl("claude-opus-5-5", "medium") &&
        fromList === lbl("gpt-6.2-sol", "medium") && fromDone === lbl("gpt-6.2-sol", "medium") &&
        oldActivity === lbl("claude-opus-5-5", "medium") && newActivity === lbl("claude-opus-5-5", "medium") && noTurnActivity === lbl("gpt-6.2-sol"),
      { hyd, hydOld, hydNew, fromList, fromDone, oldActivity, newActivity, noTurnActivity },
    ));
    return out;
  },
};
