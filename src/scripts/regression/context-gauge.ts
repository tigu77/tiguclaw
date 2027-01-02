/**
 * 회귀: **컨텍스트 게이지와 압축 횟수** (2026-12-30, `docs/decisions/2026-12-30-context-gauge-and-compaction-count.md` §7).
 *
 * 서버: 네 실행 경로의 «마지막으로 끝난 요청 하나» · 낡은 요청 거르기(접기·초기화) · 성공한 압축만 한 건에 한 번 · 모름과 0회의 구분 ·
 *  대화와 작업의 분리 · 종료 때 확정 · 재생 버퍼 보존 (자식 두 개 — 실제 어댑터·저장소·잡 장부).
 * 화면: 진짜 대시보드 파일에서 `(epoch, seq)` 순서 · 재시작 · 대화 전환 · 카드 문구 · 상세 · 태그 버튼.
 *
 * 등급: **동작**. 모델 호출 0.
 */
import { readFileSync } from "node:fs";
import { assert, assertIsolated, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";
import { runChildChecks } from "./_child-checks.js";
import { bootDashboard, jsonResponse, makeClock } from "./_mini-dom.js";

const screen = async (): Promise<Assertion[]> => {
  const out: Assertion[] = [];
  const clock = makeClock();
  const pending: Array<{ key: string; resolve: (v: unknown) => void }> = [];
  let jobs: Record<string, unknown> = { jobs: [] };
  /** 서버가 물은 카드에 답할 지금 값(`gauges=`) — 물은 것만 답한다. */
  const now = new Map<string, unknown>();
  let asked: string[] = [];
  let hold: Promise<void> | undefined;
  const singles = new Map<string, Array<(v: unknown) => void>>();
  const dash = bootDashboard({
    clock, i18n: i18nForContext, upTo: "chat-search.js", allIds: true,
    extra: { EventSource: class { addEventListener() {} close() {} } },
    fetch: (url: string) => {
      if (url.startsWith("/api/session-context")) {
        const key = new URL(url, "http://dash.test").searchParams.get("threadKey") ?? "";
        return new Promise((r) => pending.push({ key, resolve: (v) => r(jsonResponse(v)) }));
      }
      if (url.startsWith("/api/worker-jobs?jobId=")) {
        const id = new URL(url, "http://dash.test").searchParams.get("jobId") ?? "";
        return new Promise((r) => singles.set(id, [...(singles.get(id) ?? []), (v) => r(jsonResponse(v))]));
      }
      if (url.startsWith("/api/worker-jobs")) {
        asked = (new URL(url, "http://dash.test").searchParams.get("gauges") ?? "").split(",").filter(Boolean);
        return (hold ?? Promise.resolve()).then(() => jsonResponse({ ...jobs, lateGauges: [...((jobs.lateGauges as unknown[] | undefined) ?? []), ...asked.flatMap((k) => now.get(k) ?? [])] }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    },
  });
  const R = (code: string): any => dash.run(code);
  const view = (threadKey: string, epoch: number, seq: number, input: number | null, count = 0, exact = true, o: Record<string, unknown> = {}) => ({
    threadKey, epoch, seq, compactions: { count, exact },
    measure: input === null ? null : { model: "real-m", modelConfirmed: true, inputTokens: input, basis: "effective", basisTokens: 400_000, at: 1, ...o },
  });
  const send = (type: string, payload: unknown): void => { R(`renderEvent({ type: ${JSON.stringify(type)}, ts: Date.now(), payload: ${JSON.stringify(payload)} })`); };
  const main = (): string => R(`document.getElementById("chat-gauge").textContent`);
  const card = (id: string): string => R(`jobCards.get(${JSON.stringify(id)}).gauge.label.textContent`);
  const eq = (name: string, got: unknown, want: unknown): void => { out.push(assert(name, JSON.stringify(got) === JSON.stringify(want), { got, want })); };

  R(`openTabs.push({ threadKey: "dashboard:A", name: "A" }, { threadKey: "dashboard:B", name: "B" }); renderTabBar(); switchToThread("dashboard:A")`);
  eq("미측정 메인은 «—»", main(), "—");
  send("context.gauge", view("dashboard:A", 10, 5, 288_000, 2));
  eq("메인: 퍼센트만(횟수는 상세에서)", main(), "72%");
  send("context.gauge", view("dashboard:A", 10, 4, 4_000));
  send("context.gauge", view("dashboard:B", 10, 9, 4_000));
  eq("역순 이벤트·다른 대화의 값은 무시", main(), "72%");
  send("context.gauge", view("dashboard:A", 10, 10, 500_000));
  eq("100% 를 넘으면 실제 값 · 고리는 100 에서 멈춘다", [main(), R(`document.getElementById("chat-gauge").children[0].style.getPropertyValue("--gauge-p")`)], ["125%", "100"]);
  send("context.gauge", view("dashboard:A", 10, 11, 1_000, 0, true, { basis: null, basisTokens: null }));
  eq("기준을 모르면 «—»", main(), "—");
  send("context.gauge", view("dashboard:A", 10, 12, 288_000, 2));

  // 상세
  R(`gaugeTip.pin(mainGauge)`);
  const tip = (): string[] => R(`[...document.getElementById("context-gauge-detail").children].map((e) => [...e.children].length ? [...e.children].map((c) => c.textContent).join(" ").trim() : e.textContent)`);
  eq("상세: % 와 같은 줄에 사용/기준 · 모델 · 횟수뿐(유효 창은 기준을 따로 설명하지 않는다)", tip(), ["72% 288K / 400K", "모델: real-m", "압축 2회"]);
  send("context.gauge", view("dashboard:A", 10, 13, 100_000, 0, true, { modelConfirmed: false, basis: "modelMax", basisTokens: 200_000 }));
  eq("열린 상세도 갱신된다 · 미확인 모델 · 0회 · 모델 최대치도 기준 설명이 없다", tip(), ["50% 100K / 200K", "요청한 모델: real-m (응답에서 확인 안 됨)", "압축 0회"]);
  send("context.gauge", view("dashboard:A", 10, 14, 1_000, 0, true, { basis: null, basisTokens: null }));
  eq("기준을 모르면 상세가 그 사실을 안내한다", tip(), ["— 1K / —", "모델: real-m", "압축 0회", "기준을 알 수 없어 입력량만 표시합니다"]);
  send("context.gauge", view("dashboard:A", 10, 15, null, 0, false));
  eq("측정이 없고 횟수도 모를 때", tip(), ["—", "아직 측정값이 없습니다", "압축 —"]);
  R(`gaugeTip.close()`);

  const basisKeys = ["ko", "en"].map((l) => Object.keys(JSON.parse(readFileSync(new URL(`../../../locales/${l}.json`, import.meta.url), "utf8"))).filter((k) => k.startsWith("gauge.basis.")));
  eq("두 언어 모두 기준 문구는 «모름» 안내 하나뿐", basisKeys, [["gauge.basis.unknown"], ["gauge.basis.unknown"]]);

  // 대화 전환 — 이전 값이 안 보이고, 늦은 응답은 버린다
  send("context.gauge", view("dashboard:A", 10, 16, 200_000));
  const lateA = pending.at(-1)!;
  R(`switchToThread("dashboard:B")`);
  const moved = main();
  lateA.resolve({ threadKey: "dashboard:A", epoch: "e", revision: 1, context: null, gauge: view("dashboard:A", 10, 99, 4_000) });
  await clock.advance(20);
  const late = main();
  pending.at(-1)!.resolve({ threadKey: "dashboard:B", epoch: "e", revision: 1, context: null, gauge: view("dashboard:B", 10, 16, 40_000) });
  await clock.advance(20);
  eq("대화를 옮기면 «—» → 늦은 이전 응답 무시 → 새 대화 스냅샷", [moved, late, main()], ["—", "—", "10%"]);

  // 작업 카드
  const job = (id: string, o: Record<string, unknown>) => ({ jobId: id, label: id, kind: "worker", threadKey: "dashboard:B", ownerThreadKey: "dashboard:B", startedAt: 1, status: "running", ...o });
  send("worker.started", job("j1", { gauge: view("worker:j1", 10, 0, null, 0, false) }));
  eq("새 카드: 점유율 «—» · 횟수 모름(0회로 단정하지 않는다)", card("j1"), "—압축 —");
  send("context.gauge", view("worker:j1", 10, 20, 40_000));
  eq("확인된 0회는 문구를 뺀다", card("j1"), "10%");
  send("context.gauge", view("worker:j1", 10, 21, null, 3));
  eq("압축 직후 «—» 와 «압축 3회»", card("j1"), "—압축 3회");
  send("context.gauge", view("worker:j1", 10, 22, 80_000, 3, false));
  eq("하한만 알면 «이상»", card("j1"), "20%압축 3회 이상");
  eq("작업 값이 메인에 더해지지 않는다", main(), "10%");
  send("worker.started", job("j2", { kind: "agent", threadKey: "worker:j1", gauge: view("agent:j2", 10, 0, null, 0, false) }));
  send("context.gauge", view("agent:j2", 10, 23, 200_000, 1));
  eq("서브 값은 부모 카드에 더해지지 않는다", [card("j1"), card("j2")], ["20%압축 3회 이상", "50%압축 1회"]);
  send("worker.done", job("j2", { kind: "agent", threadKey: "worker:j1", status: "done", finishedAt: 2, gauge: view("agent:j2", 10, 23, 200_000, 1) }));
  // 연결이 끊긴 사이 끝난 서브 카드 — 목록에 없어 단건 조회가 확정값을 준다.
  for (const [id, seq] of [["j3", 24], ["j4", 25], ["j5", 26]] as const) {
    send("worker.started", job(id, { kind: "agent", threadKey: "worker:j1", gauge: view(`agent:${id}`, 10, 0, null, 0, false) }));
    send("context.gauge", view(`agent:${id}`, 10, seq, 160_000, 1));
  }
  const listed = (ids: string[]) => ids.map((id) => ({ ...job(id, { kind: "agent", threadKey: "worker:j1" }) }));
  jobs = { epoch: "e1", revision: 1, gaugeEpoch: 10, items: [], jobs: [job("j1", {}), ...listed(["j4", "j5"])] };
  await R(`hydrateActiveJobs()`);
  await clock.advance(20);
  const waited = card("j3");
  singles.get("j3")?.at(-1)?.({ ...job("j3", { kind: "agent", threadKey: "worker:j1", status: "done", finishedAt: 3 }), gauge: view("agent:j3", 10, 40, 60_000, 2) });
  await clock.advance(20);
  eq("끊긴 사이 끝난 카드: 단건 조회의 확정 점유율·횟수로 바뀐다", [waited, card("j3"), R(`jobCards.get("j3").status`)], ["40%압축 1회", "15%압축 2회", "done"]);
  // 종료 뒤 바로잡힌 값 — 이벤트를 놓쳐도 재접속 목록이 준다. j6·j7: 열려 있던 카드 · j8·j9: 새로고침(목록이 먼저, 재생된 종료 이벤트가 나중).
  const ended = (id: string, status: string) => job(id, { status, finishedAt: 4, gauge: view(`worker:${id}`, 10, 30, 160_000, 0) });
  for (const [id, status] of [["j6", "cancelled"], ["j7", "done"]] as const) send(`worker.${status}`, ended(id, status));
  const stale = [card("j6"), card("j7")];
  jobs = { ...jobs, lateGauges: [["j6", null, 1, true], ["j7", 160_000, 0, false], ["j8", null, 1, true], ["j9", 160_000, 1, true]].map(([id, n, c, exact]) => view(`worker:${id}`, 10, 31, n as number | null, c as number, exact as boolean)) };
  await R(`hydrateActiveJobs()`);
  await clock.advance(20);
  for (const [id, status] of [["j8", "cancelled"], ["j9", "done"]] as const) send(`worker.${status}`, ended(id, status));
  eq("종료 뒤 바로잡힌 값을 놓친 카드는 재접속 목록에서 받는다 — 열린 카드·새로고침, 성공·불명·뒤 접기", [stale, ["j6", "j7", "j8", "j9"].map(card)], [["40%", "40%"], ["—압축 1회", "40%압축 —", "—압축 1회", "40%압축 1회"]]);
  // 최근 바로잡힌 목록에서도 밀렸다 — 화면이 들고 있는 카드를 직접 물어 받는다. 대화는 묻지 않는다.
  jobs = { ...jobs, lateGauges: [] };
  now.set("worker:j7", view("worker:j7", 10, 60, 160_000, 2));
  await R(`hydrateActiveJobs()`);
  await clock.advance(20);
  eq("목록에서 밀린 끝난 카드도 물어서 바로잡는다", [card("j7"), asked.includes("worker:j7") && asked.includes("agent:j2"), asked.some((k) => k.startsWith("dashboard:"))], ["40%압축 2회", true, false]);
  // 열린 카드에서 재시작 — j4: 중단 이벤트를 받고, 재시작 전에 떠난 조회가 늦게 온다 · j5: 이벤트를 놓치고 단건 조회로 안다.
  const askOne = (id: string): void => { R(`recoverJobState(${JSON.stringify(id)}, jobCards.get(${JSON.stringify(id)}))`); };
  askOne("j4");
  send("worker.interrupted", job("j4", { kind: "agent", threadKey: "worker:j1", status: "interrupted", gauge: view("agent:j4", 11, 0, null, 1) }));
  singles.get("j4")!.at(-1)!({ ...job("j4", { kind: "agent", threadKey: "worker:j1" }), gauge: view("agent:j4", 10, 900, 4_000, 7) });
  send("context.gauge", view("agent:j4", 10, 901, 4_000, 7));
  askOne("j5");
  singles.get("j5")!.at(-1)!({ ...job("j5", { kind: "agent", threadKey: "worker:j1", status: "interrupted" }), gauge: view("agent:j5", 11, 0, null, 1) });
  await clock.advance(20);
  eq("열린 카드에서 데몬이 다시 뜨면 점유율만 «—» · 횟수 유지 · 재시작 전의 늦은 조회·이벤트는 무시", [card("j4"), card("j5")], ["—압축 1회", "—압축 1회"]);
  // 재시작 — 목록의 gaugeEpoch 가 점유율을 내리고, 저장된 횟수는 물은 카드마다 새 데몬이 답한다(j9 = 끊긴 사이 한 번 더 셌다).
  now.clear();
  now.set("worker:j9", view("worker:j9", 11, 0, null, 2));
  jobs = { epoch: "e2", revision: 1, gaugeEpoch: 11, items: [], jobs: [] };
  await R(`hydrateActiveJobs()`);
  await clock.advance(20);
  eq("데몬이 다시 뜨면 이미 끝난 카드·메인의 점유율은 «—», 횟수는 유지", [card("j2"), main()], ["—압축 1회", "—"]);
  eq("바로잡음을 놓친 채 데몬이 다시 떠도 끝난 카드의 횟수는 저장된 값이 된다", card("j9"), "—압축 2회");
  send("context.gauge", view("agent:j2", 10, 999, 4_000, 7));
  eq("재시작 전의 늦은 값은 seq 가 커도 무시", card("j2"), "—압축 1회");
  send("context.gauge", view("dashboard:B", 11, 1, 20_000));
  eq("새 데몬의 값은 seq 가 작아도 이긴다", main(), "5%");
  // 묻고 답을 받는 사이 재시작 전의 단건 응답이 도는 카드를 끝낸다 — j11 은 좌표도 모르던 카드.
  send("worker.started", job("j10", { gauge: view("worker:j10", 11, 5, 40_000, 0) }));
  send("worker.started", job("j11", {}));
  for (const id of ["j10", "j11"]) { askOne(id); now.set(id === "j10" ? "worker:j10" : id, view(`worker:${id}`, 12, 0, null, 1)); }
  let release = (): void => {};
  hold = new Promise((r) => { release = r; });
  jobs = { epoch: "e3", revision: 1, gaugeEpoch: 12, items: [], jobs: [] };
  const waiting = R(`hydrateActiveJobs()`);
  for (const id of ["j10", "j11"]) singles.get(id)!.at(-1)!({ ...job(id, { status: "done", finishedAt: 5 }), gauge: view(`worker:${id}`, 11, 6, 40_000, 0) });
  await clock.advance(20);
  const between = [card("j10"), card("j11"), R(`jobCards.get("j10").status`)];
  release();
  await waiting;
  await clock.advance(20);
  eq("목록을 기다리는 사이 옛 단건 응답으로 끝난 카드도 새 데몬의 저장된 횟수가 된다", [between, card("j10"), card("j11")], [["10%", "10%", "done"], "—압축 1회", "—압축 1회"]);

  // 태그 버튼
  const bar = () => R(`(() => { const t = document.querySelector("#chat-context .ctx-toggle"); return [t.textContent.replace(/\\d+$/, "").trim(), t.title === t.getAttribute("aria-label") && /컨텍스트 태그/.test(t.title), t.getAttribute("aria-expanded")]; })()`);
  R(`setCtxBarExpanded(false)`);
  const folded = bar();
  R(`document.querySelector("#chat-context .ctx-toggle").focus(); document.querySelector("#chat-context .ctx-toggle").click()`);
  eq("태그 버튼: ▸ # / ▾ # · 이름은 태그 펼치기·접기 · 상태", [folded, bar()], [["▸ #", true, "false"], ["▾ #", true, "true"]]);
  eq("눌러서 다시 그려져도 포커스가 버튼에 남는다", R(`document.activeElement === document.querySelector("#chat-context .ctx-toggle")`), true);
  out.push(assert("화면 오류 없음", clock.errors.length === 0, clock.errors));
  return out;
};

export const check: RegressionCheck = {
  name: "context-gauge",
  guards: "게이지가 앞 요청·이전 대화·재시작 전 값이나 부모 합계를 보이고, 압축을 여러 번 세거나 실패를 세거나 모르는 횟수를 0회라고 하던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    return [
      ...runChildChecks(new URL("./_context-gauge-child.ts", import.meta.url)),
      ...runChildChecks(new URL("./_context-gauge-executor-child.ts", import.meta.url)),
      ...(await screen()),
    ];
  },
};
