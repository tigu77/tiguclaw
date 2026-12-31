/**
 * 회귀: **«현재 세션 컨텍스트» 위젯 — 마지막 완료 메인 요청의 측정 한 묶음** (2026-12-19, 로드맵 «현재 세션 컨텍스트 위젯»).
 *
 * 사전 검증(`_workspace/_scratch/r93-5631ec/log`)이 재현한 네 가지 오염을 막는다:
 *  ① 폴백 뒤 입력 미보고 — 세션 행은 이전 모델의 입력(111)을 새 모델 아래 남긴다 → 묶음은 통째로 바뀌고 «미측정»
 *  ② `llm.turn_done` 시점엔 세션 저장 전 값 → 알림은 저장 **뒤**에만(이벤트 시점에 저장된 행이 이미 이번 값)
 *  ③ 요약(압축) 저장 뒤에도 과거 측정이 남음 → 스레드 리비전이 오르면 그 대화만 무효(다른 대화 보존) · 초기화도 같다
 *  ④ 늦게 온 A 응답이 다시 연 B 구독자에게 감 → 화면 주인이 «지금 보는 대화 + 서버 리비전» 으로 거른다
 * 그 밖: 동명 모델(다른 어댑터)·프로필 전환이 과거 입력을 새 기준으로 나누지 않음 · 하위 작업(매니저·서브에이전트) 제외 ·
 *  분모 판정(유효 창 → 모델 최대 → 없음)이 서버 한 곳 · 위젯 표시 규칙 · 문서의 사용자 플러그인 예시가 실제로 돈다 ·
 *  창·압축 기준은 어댑터가 그 시도에서 확정한 값(요청 도중 설정 변경·보고 모델명 차이에 흔들리지 않음 — 실제 세 어댑터, 자식 프로브) ·
 *  이력 요약 발동 글자 = 드라이버의 실제 기준 · Claude SDK 압축 성공 = 무효화 · 저장 실패·취소·폴백 전체 실패는 이전 측정 보존 ·
 *  화면 요청 세대(늦은 옛 조회·옛 데몬 응답 차단) · HTTP 경로(권한·검증·최소 응답·프록시).
 *
 * 등급: **동작** — 서버는 진짜 `runRegionA`(어댑터만 대역)·격리 홈 DB, 화면은 진짜 대시보드 파일(`_manifest.json` 순서)과 진짜 위젯을 미니 DOM 에서.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { assert, assertIsolated, i18nForContext, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, jsonResponse, makeClock, makeDomContext } from "./_mini-dom.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CHILD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "_session-context-child.ts");
const WIDGET = readFileSync(path.join(REPO, "plugins/session-context/web/widget.js"), "utf8");
const KO = JSON.parse(readFileSync(path.join(REPO, "plugins/session-context/web/locales/ko.json"), "utf8")) as Record<string, string>;
const fill = (k: string, p?: Record<string, unknown>): string =>
  (KO[k] ?? k).replace(/\{(\w+)\}/g, (m, x) => (p && p[x] !== undefined ? String(p[x]) : m));

/** 문서(§8-1)의 예시 위젯 코드 — 두 언어 문서에서 같은 코드가 돌아야 한다. */
const docExample = (file: string): string => {
  const md = readFileSync(path.join(REPO, "docs", file), "utf8");
  const m = /```js\n(\/\/ ctx-bar\/web\/widget\.js\n[\s\S]*?)```/.exec(md);
  return m === null ? "" : (m[1] as string);
};

/** 플러그인 위젯 하나를 가짜 `ctx` 로 마운트(구독을 손으로 잡는다). */
const mountPluginWidget = (code: string, t: (k: string, p?: Record<string, unknown>) => string) => {
  const { document, window, ctx } = makeDomContext();
  let builder: any = null;
  window.tiguWidgets = { register: (_id: string, b: any) => { builder = b; return true; } };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: "widget.js" });
  const subs = new Map<string, (v: unknown) => void>();
  const root = document.createElement("div");
  document.body.appendChild(root);
  builder.mount(root, null, {
    onDispose: () => {},
    locale: "ko",
    resource: (name: string) => ({ subscribe: (fn: (v: unknown) => void) => { subs.set(name, fn); return () => {}; } }),
    reveal: () => {},
    menu: () => {},
    sessionName: () => "",
    t,
  });
  return { root, push: (v: unknown) => subs.get("session-context")?.(v), subscribed: [...subs.keys()] };
};

const measure = (o: Record<string, unknown>) => ({
  provider: "p", adapter: "openai", model: "m", measuredAt: 1_700_000_000_000, inputTokens: 100_000,
  modelMaxTokens: 1_000_000, effectiveWindowTokens: 400_000, compaction: "sdk", compactionTriggerChars: null, keepPercent: null,
  basis: "effective", basisTokens: 400_000, ...o,
});

export const check: RegressionCheck = {
  name: "session-context-widget",
  guards:
    "현재 세션 컨텍스트 위젯 — 폴백 뒤 이전 모델 입력 잔존 · 저장 전 값 노출 · 압축/초기화 뒤 과거 측정 잔존 · 늦은 응답이 다른 대화 값으로 보임(사전 검증 r93-5631ec)",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const s = await import("../../store/sessions.js");
    const { upsertThreadSummary } = await import("../../store/thread-summaries.js");
    const { resetThreadContext } = await import("../../store/thread-reset.js");
    const { getEventBus } = await import("../../core/eventbus.js");
    const { readSessionContext, invalidateSessionContext, SESSION_CONTEXT_EVENT } = await import("../../core/session-context.js");
    const { runRegionA, __setAdapterForTest } = await import("../../core/llm-runtime/index.js");
    type Spec = import("../../core/llm-runtime/index.js").ModelSpec;

    // ── 서버 ───────────────────────────────────────────────────────────────
    const c = s.SESSION_STORAGE_CHANNEL;
    const A = "dashboard:r46-A";
    const B = "dashboard:r46-B";
    const X: Spec = { provider: "fixture-x", adapter: "openai", model: "gpt-5.5" };
    const Y: Spec = { provider: "fixture-y", adapter: "codex-oauth", model: "gpt-5.5" };
    const C: Spec = { provider: "fixture-c", adapter: "claude", model: "claude-opus-5" };
    const U: Spec = { provider: "fixture-x", adapter: "openai", model: "mystery-model" };
    // 어댑터가 그 시도에서 확정해 싣는 기준(`contextPolicy`) — 실제 세 어댑터가 싣는지는 아래 자식 프로브가 본다.
    const HIST = { effectiveWindowTokens: null, compaction: { kind: "history", triggerChars: 95_700, keepPercent: 60 } } as const;
    const HIST_W = { effectiveWindowTokens: 200_000, compaction: { kind: "history", triggerChars: 61_000, keepPercent: 50 } } as const;
    const SDK_W = { effectiveWindowTokens: 400_000, compaction: { kind: "sdk" } } as const;

    type Seen = { key: string; context: any; savedModel: unknown; savedInput: unknown };
    const seen: Seen[] = [];
    const unsub = getEventBus().subscribe((e) => {
      if (e.type !== SESSION_CONTEXT_EVENT) return;
      const p = e.payload as { threadKey: string; context: unknown };
      if (!p.threadKey.includes("r46")) return;
      const row = s.getSession(c, p.threadKey);
      seen.push({ key: p.threadKey, context: p.context, savedModel: row?.model, savedInput: row?.lastInputTokens });
    });
    /**
     * n: 숫자 = 보고 · undefined = usage 없음 · null = 마지막 호출 모름.
     * o.fail: 앞 몇 번 시도를 던지나(true=1, "all"=전부) · o.abort: 취소된 요청 · o.policy: 어댑터가 싣는 기준(없으면 안 싣는다)
     * o.jsonl: Claude 저장 갈래(jsonlPath) · o.badSave: 세션 저장만 던지게(세션 id 를 바인딩 불가 값으로 — 모델·입력은 정상이라 기록 자체는 가능하다).
     */
    const turn = async (
      key: string, model: string, n: number | null | undefined, chain: Spec[][],
      o: { fail?: true | "all"; abort?: boolean; policy?: unknown; jsonl?: boolean; badSave?: boolean } = {},
    ): Promise<string> => {
      let i = 0;
      const ac = new AbortController();
      const restore = __setAdapterForTest(async () => {
        if (o.abort === true) { ac.abort(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); }
        if (o.fail === "all" || (o.fail === true && i++ === 0)) throw new Error("fixture");
        return { text: "ok", model, sessionId: o.badSave === true ? ({ bad: true } as unknown as string) : "fixture-" + key,
          ...(o.jsonl === true ? { jsonlPath: path.join(process.env.TIGUCLAW_HOME as string, "r46-none.jsonl") } : {}),
          ...(o.policy !== undefined ? { contextPolicy: o.policy } : {}),
          usage: n === undefined ? undefined : { inputTokens: n ?? 333, outputTokens: 5, lastCallUnknown: n === null } } as any;
      });
      try {
        await runRegionA({ channel: c, threadKey: key, text: "q", extraMcpServers: {}, abortSignal: ac.signal } as any, { chain });
        return "ok";
      } catch (e) {
        return "threw";
      } finally {
        restore();
      }
    };
    const ctxOf = (key: string): any => readSessionContext(key).context;
    const evOf = (from: number, key: string) => seen.slice(from).filter((x) => x.key === key);
    try {
      // ② 저장 뒤에만 — 이벤트를 받은 순간 세션 행이 이미 이번 값이다. 이벤트는 한 턴에 하나.
      await turn(A, "gpt-5.5", 1_000, [[X]], { policy: HIST });
      const e1 = seen.filter((x) => x.key === A);
      const c1 = ctxOf(A);
      out.push(assert(
        "★★② 알림은 세션 저장 **뒤** — 받는 순간 저장된 행이 이미 이번 모델·입력이고, 한 턴에 한 번",
        e1.length === 1 && e1[0]!.savedModel === "gpt-5.5" && e1[0]!.savedInput === 1_000 && e1[0]!.context?.inputTokens === 1_000,
        e1,
      ));
      out.push(assert(
        "묶음 = 실제 실행 값 한 벌(공급자·어댑터·모델·입력·모델 최대치) + 어댑터가 실은 기준 그대로(발동 글자·유지율) · 적용 창 없으면 분모는 모델 최대치",
        c1?.provider === "fixture-x" && c1?.adapter === "openai" && c1?.model === "gpt-5.5" && c1?.inputTokens === 1_000 &&
          c1?.modelMaxTokens === 272_000 && c1?.effectiveWindowTokens === null && c1?.basis === "modelMax" && c1?.basisTokens === 272_000 &&
          c1?.compaction === "history" && c1?.compactionTriggerChars === 95_700 && c1?.keepPercent === 60 && typeof c1?.measuredAt === "number",
        c1,
      ));
      // 입력 0 — «미측정» 이 아니라 0 으로 잰 것이다.
      await turn(A, "gpt-5.5", 0, [[X]], { policy: HIST });
      out.push(assert("★입력 0 보고 → 0 으로 측정(«미측정» 아님) · 분모 있음", ctxOf(A)?.inputTokens === 0 && ctxOf(A)?.basis === "modelMax", ctxOf(A)));
      // 어댑터가 기준을 싣지 않으면 «기준 모름» — 응답 뒤 설정을 다시 읽어 채우지 않는다.
      await turn(A, "gpt-5.5", 1_000, [[X]]);
      const noPolicy = ctxOf(A);
      out.push(assert(
        "★어댑터가 기준을 안 실으면 창·압축 모름(재조회로 채우지 않음) — 분모는 모델 최대치만",
        noPolicy?.effectiveWindowTokens === null && noPolicy?.compaction === null && noPolicy?.compactionTriggerChars === null && noPolicy?.keepPercent === null && noPolicy?.basis === "modelMax",
        noPolicy,
      ));

      // ① 폴백 뒤 입력 미보고 — 세션 행엔 이전 값이 남지만(사전 검증과 같은 관측) 묶음은 새 실행 값만.
      await turn(A, "gpt-5.5", undefined, [[X, Y]], { fail: true, policy: HIST });
      const c2 = ctxOf(A);
      const row2 = s.getSession(c, A);
      out.push(assert(
        "★★① 폴백 뒤 입력 미보고 → 묶음은 새 어댑터·공급자·«미측정»(이전 1,000 을 새 모델 아래 남기지 않는다) — 세션 행은 이전 값 보존(관측)",
        c2?.adapter === "codex" && c2?.provider === "fixture-y" && c2?.inputTokens === null && c2?.basis === null && c2?.basisTokens === null &&
          row2?.lastInputTokens === 1_000,
        { c2, rowInput: row2?.lastInputTokens },
      ));
      await turn(A, "gpt-5.5", null, [[X]], { policy: HIST });
      out.push(assert("마지막 호출을 모름(lastCallUnknown) → «미측정»", ctxOf(A)?.inputTokens === null && ctxOf(A)?.basis === null, ctxOf(A)));

      // 동명 모델 — 다른 어댑터로 바뀌면 이전 입력을 들고 오지 않는다.
      await turn(A, "gpt-5.5", 123, [[X]], { policy: HIST });
      await turn(A, "gpt-5.5", undefined, [[Y]], { policy: HIST });
      const c3 = ctxOf(A);
      out.push(assert("★동명 모델이 다른 어댑터로 → 묶음 통째 교체(입력 123 을 새 어댑터 기준으로 남기지 않는다)",
        c3?.adapter === "codex" && c3?.inputTokens === null, c3));

      // 적용 창 — 어댑터가 실은 창이 분모. Claude 저장 갈래(jsonlPath)도 저장 뒤 기록.
      await turn(A, "gpt-5.5", 50_000, [[X]], { policy: HIST_W });
      const c4 = ctxOf(A);
      const nC = seen.length;
      await turn(B, "claude-opus-5", 100_000, [[C]], { policy: SDK_W, jsonl: true });
      const c5 = ctxOf(B);
      const eC = evOf(nC, B);
      out.push(assert(
        "★분모는 적용 창이 있으면 적용 창(OpenAI 20만·유지 50%·발동 61,000자 / Claude 40만·SDK 압축·발동 글자 없음), 모델 최대치는 따로 싣는다",
        c4?.effectiveWindowTokens === 200_000 && c4?.basis === "effective" && c4?.basisTokens === 200_000 && c4?.keepPercent === 50 && c4?.compactionTriggerChars === 61_000 && c4?.modelMaxTokens === 272_000 &&
          c5?.adapter === "claude" && c5?.effectiveWindowTokens === 400_000 && c5?.basis === "effective" && c5?.modelMaxTokens === 1_000_000 &&
          c5?.compaction === "sdk" && c5?.keepPercent === null && c5?.compactionTriggerChars === null,
        { c4, c5 },
      ));
      out.push(assert(
        "★Claude 저장 갈래(jsonlPath) — 알림 1회, 받는 순간 저장된 행이 이번 모델·입력",
        eC.length === 1 && eC[0]!.savedModel === "claude-opus-5" && eC[0]!.savedInput === 100_000 && eC[0]!.context?.inputTokens === 100_000,
        eC,
      ));
      await turn(B, "mystery-model", 777, [[U]], { policy: HIST });
      const c6 = ctxOf(B);
      out.push(assert("창을 모르는 모델 → 입력만(분모 없음)", c6?.inputTokens === 777 && c6?.modelMaxTokens === null && c6?.basis === null, c6));

      // 저장 실패·취소·폴백 전체 실패 — 측정을 바꾸지 않고 알리지도 않는다(이전 측정 보존). 두 저장 갈래 모두.
      await turn(A, "gpt-5.5", 2_000, [[X]], { policy: HIST });
      const keepA = JSON.stringify(ctxOf(A));
      const keepB = JSON.stringify(ctxOf(B));
      let nF = seen.length;
      const r1 = await turn(A, "gpt-5.5", 9_001, [[X]], { policy: HIST, badSave: true });
      const r2 = await turn(B, "claude-opus-5", 9_002, [[C]], { policy: SDK_W, jsonl: true, badSave: true });
      const saveFail = { r1, r2, a: JSON.stringify(ctxOf(A)) === keepA, b: JSON.stringify(ctxOf(B)) === keepB, ev: seen.length - nF, rowA: s.getSession(c, A)?.lastInputTokens };
      out.push(assert(
        "★세션 저장 실패(비-Claude·Claude 갈래) → 알림 없음 · 이전 측정 그대로",
        saveFail.a && saveFail.b && saveFail.ev === 0 && saveFail.rowA === 2_000,
        saveFail,
      ));
      nF = seen.length;
      const r3 = await turn(A, "gpt-5.5", 9_003, [[X, Y]], { fail: "all", policy: HIST });
      const r4 = await turn(A, "gpt-5.5", 9_004, [[X]], { abort: true, policy: HIST });
      out.push(assert(
        "★폴백 전체 실패·취소 → 교체 없음 · 알림 없음",
        r3 === "threw" && r4 === "threw" && JSON.stringify(ctxOf(A)) === keepA && seen.length === nF,
        { r3, r4, a: ctxOf(A), ev: seen.slice(nF) },
      ));

      // 프로필 전환 — 다음 요청 전엔 묶음이 그대로(자기 모델·자기 분모). 새 프로필 기준으로 다시 나누지 않는다.
      const before = JSON.stringify(ctxOf(A));
      s.setSessionModelProfile(c, A, "r46-other", "command");
      out.push(assert("프로필을 바꿔도 지난 묶음의 모델·분모는 그대로(새 기준으로 나누지 않는다)", JSON.stringify(ctxOf(A)) === before, before));

      // ③ 요약 저장·초기화 → 그 대화만 무효, 다른 대화 보존, 알림은 «없음».
      const nBefore = seen.length;
      upsertThreadSummary({ threadKey: A, summary: "synthetic", compactedThrough: 1 });
      const inval = seen.slice(nBefore);
      out.push(assert(
        "★★③ 요약 저장 → 그 대화 측정 무효(«없음» 알림) · 다른 대화(B) 보존",
        ctxOf(A) === null && inval.length === 1 && inval[0]!.key === A && inval[0]!.context === null && ctxOf(B)?.inputTokens === 777,
        { inval, b: ctxOf(B) },
      ));
      // 같은 압축을 두 길(리비전·SDK 압축)이 알려도 알림은 한 번.
      const nDup = seen.length;
      invalidateSessionContext(A);
      out.push(assert("이미 무효인 대화를 다시 무효로 해도 알림 없음(이중 알림 없음)", seen.length === nDup, seen.slice(nDup)));
      await turn(A, "gpt-5.5", 3_000, [[X]], { policy: HIST });
      resetThreadContext(c, A);
      out.push(assert("★초기화(/clear 경계) → 무효 · 다른 대화 보존", ctxOf(A) === null && ctxOf(B)?.inputTokens === 777, { a: ctxOf(A), b: ctxOf(B) }));

      // 하위 작업 — 매니저·서브에이전트 대화는 측정·알림 없음.
      const nSub = seen.length;
      await turn("worker:r46-job", "gpt-5.5", 9_999, [[X]], { policy: HIST });
      await turn(A + "::sub::r46", "gpt-5.5", 9_999, [[X]], { policy: HIST });
      out.push(assert("하위 작업(매니저·서브에이전트)은 묶음·알림 없음", seen.length === nSub && ctxOf("worker:r46-job") === null && ctxOf(A + "::sub::r46") === null, seen.slice(nSub)));
    } finally {
      unsub();
    }

    // ── D4: 실은 발동 글자 = 드라이버가 실제로 접는 기준 ───────────────────────────
    {
      const H = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
      const { appendApiTurn } = await import("../../store/memory.js");
      const pol = H.turnCompaction("openai", "r46-trig", "r46-model", "worker:r46-trig");
      const budget = pol.noteBudget({ ...pol.budget, instructionsChars: 0, promptChars: 10, capChars: 200_000 });
      const cp = pol.contextPolicy();
      const trig = cp.compaction.kind === "history" ? cp.compaction.triggerChars : null;
      /** 미요약 이력이 `total` 자쯤인 파생 대화(요청 때도 바로 접는다)를 만들고 드라이버를 한 번 돌려 요약 호출 수를 센다. */
      const folds = async (key: string, total: number): Promise<number> => {
        const per = 2_000;
        for (let i = 0; i * per * 2 < total; i++) {
          appendApiTurn({ channel: c, threadKey: key, claudeSessionId: "s-" + key, userContent: "u".repeat(per), assistantContent: "a".repeat(per) });
        }
        let calls = 0;
        await H.compactThreadHistory({ channel: c, threadKey: key, provider: "r46-trig", adapter: "openai", budget,
          summarize: async () => { calls += 1; return "s"; } });
        return calls;
      };
      const below = trig === null ? -1 : await folds("worker:r46-trig-lo", Math.floor(trig * 0.8));
      const above = trig === null ? -1 : await folds("worker:r46-trig-hi", Math.ceil(trig * 1.2));
      out.push(assert(
        "★D4 어댑터가 싣는 발동 글자 = 드라이버의 실제 기준 — 그 아래(80%)는 안 접고 위(120%)는 접는다 · 글자 단위·유지율 그대로",
        typeof trig === "number" && trig > 0 && below === 0 && above > 0 && cp.compaction.kind === "history" && cp.compaction.keepPercent === 60 &&
          trig === H.historyHighWaterChars(budget),
        { trig, below, above, cp },
      ));
    }

    // ── 실제 어댑터(Codex·OpenAI·Claude)·HTTP 경로 — 자식 프로브 ─────────────────────
    const child = async (mode: string): Promise<any> => {
      const r = await spawnWithin(90_000, "session-context " + mode, ["--import", "tsx", CHILD, mode], {
        stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TIGUCLAW_REGRESSION_NO_LIVE_MODEL: "1" },
      });
      // 끝에 로그 줄(종료 시 캐시 요약 등)이 붙을 수 있다 — 결과는 마지막 JSON 줄이다.
      const line = r.out.split("\n").filter((l) => l.startsWith("{")).at(-1) ?? "";
      // 브리지의 ok는 HTTP 응답이다. 종료 판정은 결과와 분리하고 실패 때도 측정값은 남긴다.
      try { return { ...JSON.parse(line), processOk: r.code === 0 && !r.timedOut }; }
      catch { return { processOk: false, err: r.err.slice(-1500), out: line.slice(0, 500) }; }
    };
    const ad = await child("adapters");
    const win = (x: any, eff: number, kind: string) => x?.effectiveWindowTokens === eff && x?.basis === "effective" && x?.basisTokens === eff && x?.compaction === kind;
    out.push(assert(
      "★★D1 실제 Codex·OpenAI 어댑터: 요청 **도중** 설정을 바꿔도 기록은 그 요청의 창·유지율(응답 뒤 재조회 없음) · D4 발동 글자를 싣는다",
      ad.processOk && ad.codex === "ok" && ad.openai === "ok" &&
        win(ad.codexCtx, 150_000, "history") && ad.codexCtx?.keepPercent === 40 && ad.codexCtx?.inputTokens === 4_321 && ad.codexCtx?.compactionTriggerChars > 0 &&
        win(ad.openaiCtx, 120_000, "history") && ad.openaiCtx?.keepPercent === 30 && ad.openaiCtx?.inputTokens === 5_432 && ad.openaiCtx?.compactionTriggerChars > 0,
      { codex: ad.codex, codexCtx: ad.codexCtx, openai: ad.openai, openaiCtx: ad.openaiCtx, err: ad.err },
    ));
    out.push(assert(
      "★★D1 실제 Claude 어댑터: 보고 모델명이 풀 표기와 달라도·요청 도중 설정이 바뀌어도 창은 요청 때 값(30만) · SDK 압축 · 발동 글자 없음",
      ad.processOk && ad.claude === "ok" && win(ad.claudeCtx, 300_000, "sdk") && ad.claudeCtx?.model === "claude-fixture-20261201" &&
        ad.claudeCtx?.compactionTriggerChars === null && ad.claudeCtx?.keepPercent === null,
      { claude: ad.claude, claudeCtx: ad.claudeCtx, err: ad.err },
    ));
    out.push(assert(
      "★★D3 Claude SDK 압축 성공 뒤 요청 실패 → 측정 무효(«없음» 1회) · 압축 실패 뒤 실패 → 보존·알림 없음 · 압축 성공 뒤 정상 → 무효 뒤 새 측정",
      ad.processOk && String(ad.compactThenFail).startsWith("threw") && ad.compactThenFailCtx === null &&
        Array.isArray(ad.compactThenFailEvents) && ad.compactThenFailEvents.length === 1 && ad.compactThenFailEvents[0].context === null &&
        String(ad.compactFailThenFail).startsWith("threw") && ad.compactFailThenFailCtx?.inputTokens === 6_000 && ad.compactFailThenFailEvents?.length === 0 &&
        ad.compactThenOk === "ok" && ad.compactThenOkCtx?.inputTokens === 6_000 && JSON.stringify(ad.compactThenOkEvents) === JSON.stringify([null, "measure"]),
      { compactThenFail: [ad.compactThenFail, ad.compactThenFailCtx, ad.compactThenFailEvents], compactFailThenFail: [ad.compactFailThenFail, ad.compactFailThenFailEvents], compactThenOk: [ad.compactThenOk, ad.compactThenOkEvents], err: ad.err },
    ));
    const br = await child("bridge");
    const FIELDS = ["adapter", "basis", "basisTokens", "compaction", "compactionTriggerChars", "effectiveWindowTokens", "inputTokens", "keepPercent", "measuredAt", "model", "modelMaxTokens", "provider"];
    const okBody = br.ok?.body;
    out.push(assert(
      "★★T2 브리지 `/session-context`: 토큰 없음·무효 401 · read 토큰 200 · 쿼리 그대로 · 빈 키 400 · 매니저·에이전트 키는 없음 · 응답은 정해진 필드뿐(원문·비용·하위 작업 없음)",
      br.processOk && br.noToken === 401 && br.badToken === 401 && br.ok?.status === 200 && okBody?.threadKey === "dashboard:sc-http" &&
        JSON.stringify(Object.keys(okBody ?? {}).sort()) === JSON.stringify(["context", "epoch", "gauge", "revision", "threadKey"]) &&
        JSON.stringify(Object.keys(okBody?.gauge ?? {}).sort()) === JSON.stringify(["compactions", "epoch", "measure", "seq", "threadKey"]) &&
        JSON.stringify(Object.keys(okBody?.context ?? {}).sort()) === JSON.stringify(FIELDS) && okBody?.context?.inputTokens === 1_234 &&
        br.empty?.status === 400 && br.emptyValue === 400 &&
        br.worker?.status === 200 && br.worker?.body?.context === null && br.agent?.body?.context === null && br.unknown?.body?.context === null,
      { ...br, ok: br.ok },
    ));
    const jobOf = br.jobs?.body?.jobs?.[0];
    out.push(assert(
      "★작업 목록·단건도 게이지를 싣고(작업 좌표), 목록은 `gaugeEpoch` 를 준다 — 기존 최상위 `epoch` 는 그대로 문자열",
      br.jobs?.status === 200 && jobOf?.gauge?.threadKey === `worker:${br.jobId}` && jobOf.gauge.measure === null &&
        br.jobs.body.gaugeEpoch === jobOf.gauge.epoch && typeof br.jobs.body.epoch === "string" &&
        JSON.stringify(br.job?.body?.gauge) === JSON.stringify(jobOf.gauge),
      { jobs: br.jobs, job: br.job },
    ));
    out.push(assert(
      "★T2 대시보드 프록시 `/api/session-context` — 쿼리째 브리지로 넘겨 같은 응답 · 빈 키 400",
      br.processOk && br.proxy?.status === 200 && JSON.stringify(br.proxy?.body) === JSON.stringify(okBody) && br.proxyEmpty === 400,
      { proxy: br.proxy, proxyEmpty: br.proxyEmpty },
    ));

    // ── 위젯 표시 ───────────────────────────────────────────────────────────
    const w = mountPluginWidget(WIDGET, fill);
    const txt = (sel: string): string => w.root.querySelectorAll(sel).map((e: any) => String(e.textContent)).join("|");
    w.push(null);
    const loading = txt(".sc-loading");
    w.push({ threadKey: "k", context: null });
    const none = txt(".sc-unmeasured");
    w.push({ threadKey: "k", context: measure({}) });
    const eff = [txt(".sc-pct"), txt(".sc-basis"), txt(".sc-usage")];
    const det = [txt(".sc-d-modelMax"), txt(".sc-d-effective"), txt(".sc-d-compaction"), txt(".sc-d-keep"), txt(".sc-d-model"), txt(".sc-d-trigger")];
    w.push({ threadKey: "k", context: measure({ effectiveWindowTokens: null, basis: "modelMax", basisTokens: 1_000_000, compaction: "history", compactionTriggerChars: 95_700, keepPercent: 60 }) });
    const max = [txt(".sc-pct"), txt(".sc-basis"), txt(".sc-d-keep"), txt(".sc-d-compaction"), txt(".sc-d-trigger")];
    w.push({ threadKey: "k", context: measure({ compaction: "history", compactionTriggerChars: null }) });
    const trigUnknown = txt(".sc-d-trigger");
    w.push({ threadKey: "k", context: measure({ inputTokens: 0 }) });
    const zero = [txt(".sc-pct"), txt(".sc-unmeasured")];
    w.push({ threadKey: "k", context: measure({ modelMaxTokens: null, effectiveWindowTokens: null, basis: null, basisTokens: null }) });
    const inputOnly = [txt(".sc-pct"), txt(".sc-input"), txt(".sc-hint")];
    w.push({ threadKey: "k", context: measure({ inputTokens: null, basis: null, basisTokens: null }) });
    const unrep = [txt(".sc-unmeasured"), txt(".sc-pct"), txt(".sc-d-model")];
    out.push(assert(
      "★위젯 표시: 모름=«불러오는 중» · 묶음 없음=«미측정» · 적용 창=사용률+«유효 창 대비»+입력/기준 · 최대치만=«모델 최대 대비» · 기준 없음=입력만 · 입력 미보고=«미측정»(사용률 없음)",
      loading === KO.loading && none === KO.unmeasured &&
        eff[0] === "25%" && eff[1] === KO["basis.effective"] && eff[2] === fill("usage", { input: "100,000", basis: "400,000" }) &&
        max[0] === "10%" && max[1] === KO["basis.modelMax"] &&
        inputOnly[0] === "" && inputOnly[1] === fill("input", { input: "100,000" }) && inputOnly[2] === KO["basis.unknown"] &&
        unrep[0] === KO.unmeasured && unrep[1] === "" && zero[0] === "0%" && zero[1] === "",
      { loading, none, eff, max, inputOnly, unrep, zero },
    ));
    out.push(assert(
      "상세: 모델 최대치·적용 창·압축 방식·발동 조건(이력=글자 / SDK=내부 판정·지점 모름 / 모름=«—»)·유지율·실행 모델을 따로 보인다",
      det[0] === fill("tokens", { n: "1,000,000" }) && det[1] === fill("tokens", { n: "400,000" }) && det[2] === KO["c.sdk"] && det[3] === KO.none &&
        det[4] === "m (p · openai)" && det[5] === KO["t.sdk"] && max[2] === "60%" && max[3] === KO["c.history"] && max[4] === fill("t.chars", { n: "95,700" }) &&
        trigUnknown === KO.none && unrep[2] === "m (p · openai)",
      { det, max, trigUnknown, unrep },
    ));

    // ── 문서 예시(사용자 플러그인) — 같은 리소스를 잔량·막대로. 두 언어 문서 코드가 같고 실제로 돈다.
    const exKo = docExample("plugins.ko.md");
    const exEn = docExample("plugins.en.md");
    const exT = (k: string, p?: Record<string, unknown>) => (k === "left" ? `${String(p?.n)} left` : k);
    const ex = mountPluginWidget(exKo, exT);
    ex.push(null);
    const exLoading = [ex.root.querySelector("div")?.textContent, ex.root.querySelector("progress")?.hidden];
    ex.push({ threadKey: "k", context: measure({}) });
    const exOn = [ex.root.querySelector("div")?.textContent, ex.root.querySelector("progress")?.value, ex.root.querySelector("progress")?.hidden];
    ex.push({ threadKey: "k", context: measure({ inputTokens: null, basis: null, basisTokens: null }) });
    const exOff = [ex.root.querySelector("div")?.textContent, ex.root.querySelector("progress")?.hidden];
    const strip = (src: string): string => src.replace(/^\s*\/\/[^\n]*\n/gm, "");
    out.push(assert(
      "★문서 예시 위젯(잔량·막대)이 실제로 돈다 — 같은 리소스를 구독 · 분모 없으면 잔량을 말하지 않음 · 한/영 문서 코드 동일(주석 제외)",
      exKo !== "" && strip(exKo) === strip(exEn) && JSON.stringify(ex.subscribed) === JSON.stringify(["session-context"]) &&
        exLoading[0] === "loading" && exLoading[1] === true && exOn[0] === "300,000 left" && Number(exOn[1]) === 25 && exOn[2] === false &&
        exOff[0] === "unmeasured" && exOff[1] === true,
      { exLoading, exOn, exOff, sameCode: strip(exKo) === strip(exEn) },
    ));

    // ── 화면 주인(진짜 대시보드 파일) — 활성 대화·서버 리비전 대조 ──────────────────────────────
    const clock = makeClock();
    const pending: Array<{ key: string; resolve: (v: unknown, status?: number) => void }> = [];
    const streams: any[] = [];
    const dash = bootDashboard({
      clock,
      i18n: i18nForContext,
      upTo: "chat-search.js",
      allIds: true,
      extra: { EventSource: class { onmessage = null; onerror = null; onopen: any = null; readyState = 1; constructor() { streams.push(this); } addEventListener() {} close() {} } },
      fetch: (url: string) => {
        if (url.startsWith("/api/session-context")) {
          const key = new URL(url, "http://dash.test").searchParams.get("threadKey") ?? "";
          return new Promise((resolve) => pending.push({ key, resolve: (v, status = 200) => resolve(jsonResponse(v, status)) }));
        }
        if (url.startsWith("/api/home-widgets")) return Promise.resolve(jsonResponse({ widgets: [{ id: "w1", type: "session-context/current", size: "small", config: {} }], dataRoutes: [] }));
        if (url.startsWith("/api/sessions")) return Promise.resolve(jsonResponse({ sessions: [] }));
        return Promise.resolve(jsonResponse({}, 404));
      },
    });
    const R = (code: string): any => dash.run(code);
    R(WIDGET);
    // 위젯 호스트는 플러그인 카탈로그를 /plugin-asset 에서 받는다(여기선 404) — 키가 그대로 보인다. 키로 판정한다.
    const shown = (): string => R(`(() => { const b = document.querySelector("#wg-list .sc"); if (!b) return "(no widget)";
      const q = (s) => [...b.querySelectorAll(s)].map((e) => e.textContent).join("|");
      return q(".sc-loading") ? "loading" : q(".sc-unmeasured") ? "unmeasured" : q(".sc-pct") + " " + q(".sc-usage"); })()`);
    const data = (): string => R(`JSON.stringify((window.resourceStore.resource("session-context").state() || {}).data ?? null)`);
    const answer = async (i: number, v: unknown): Promise<void> => { pending[i]!.resolve(v); await clock.advance(20); };
    const row = (key: string, revision: number, inputTokens: number | null, epoch = "e1") =>
      ({ threadKey: key, epoch, revision, context: inputTokens === null ? null : measure({ inputTokens, basisTokens: 400_000 }) });
    R(`openTabs.push({ threadKey: "dashboard:A", name: "A" }, { threadKey: "dashboard:B", name: "B" }); renderTabBar();`);
    R(`widgetPanel.open()`);
    await clock.advance(50);
    // 첫 연결(onopen) = 부팅 스냅샷.
    streams[0]?.onopen?.();
    await clock.advance(20);
    const bootReq = pending.map((p) => p.key);
    R(`switchToThread("dashboard:A")`);
    const iA1 = pending.length - 1;
    R(`switchToThread("dashboard:B")`);
    const iB1 = pending.length - 1;
    const afterSwitch = [data(), shown()];
    await answer(iA1, row("dashboard:A", 5, 111));
    const lateA = [data(), shown()];
    await answer(iB1, row("dashboard:B", 6, 100_000));
    const gotB = shown();
    out.push(assert(
      "★★④ 늦게 온 A 응답은 B 를 보는 화면에 안 붙는다 — 옮기는 순간 «모름»(이전 대화 값 없음) → B 응답만 반영",
      pending[iA1]?.key === "dashboard:A" && pending[iB1]?.key === "dashboard:B" &&
        afterSwitch[0] === "null" && afterSwitch[1] === "loading" && lateA[0] === "null" && lateA[1] === "loading" && gotB === "25% usage",
      { bootReq, afterSwitch, lateA, gotB },
    ));
    R(`renderEvent({ type: "session.context", ts: Date.now(), payload: ${JSON.stringify(row("dashboard:A", 7, 222))} })`);
    const otherEv = shown();
    R(`renderEvent({ type: "session.context", ts: Date.now(), payload: ${JSON.stringify(row("dashboard:B", 8, null))} })`);
    const invalEv = shown();
    R(`renderEvent({ type: "session.context", ts: Date.now(), payload: ${JSON.stringify(row("dashboard:B", 6, 100_000))} })`);
    const replay = shown();
    R(`widgetPanel.close()`);
    await clock.advance(20);
    R(`renderEvent({ type: "session.context", ts: Date.now(), payload: ${JSON.stringify(row("dashboard:B", 9, 200_000))} })`);
    R(`widgetPanel.open()`);
    await clock.advance(50);
    const reopened = shown();
    out.push(assert(
      "★이벤트: 다른 대화 것 무시 · 지금 대화의 무효화(«없음») 반영 · 재연결 replay 의 옛 리비전 무시 · 패널이 닫힌 동안 온 값도 다시 열면 지금 대화 값",
      otherEv === "25% usage" && invalEv === "unmeasured" && replay === "unmeasured" && reopened === "50% usage",
      { otherEv, invalEv, replay, reopened },
    ));
    // A→B→A — 첫 A 의 늦은 응답(옛 리비전)·떠난 B 의 응답은 무시.
    R(`switchToThread("dashboard:A")`);
    const iA2 = pending.length - 1;
    R(`switchToThread("dashboard:B")`);
    const iB2 = pending.length - 1;
    R(`switchToThread("dashboard:A")`);
    const iA3 = pending.length - 1;
    await answer(iA3, row("dashboard:A", 11, 300_000));
    const a3 = shown();
    await answer(iA2, row("dashboard:A", 10, 40_000));
    await answer(iB2, row("dashboard:B", 10, 4_000));
    const aStale = shown();
    // 이벤트보다 늦게 도착한 옛 스냅샷 · 데몬 재시작(세대 바뀜)
    R(`renderEvent({ type: "session.context", ts: Date.now(), payload: ${JSON.stringify(row("dashboard:A", 12, 380_000))} })`);
    const nBeforeRe = pending.length;
    streams[streams.length - 1]?.onopen?.();
    await clock.advance(20);
    const iRe = pending.length - 1;
    await answer(iRe, row("dashboard:A", 11, 300_000));
    const evThenOldSnap = shown();
    R(`renderEvent({ type: "session.context", ts: Date.now(), payload: ${JSON.stringify(row("dashboard:A", 1, 40_000, "e2"))} })`);
    const newEpoch = shown();
    out.push(assert(
      "★A→B→A: 마지막 A 응답만 · 옛 A·떠난 B 응답 무시 · 재연결이 스냅샷을 다시 받되 이벤트보다 옛 스냅샷은 무시 · 세대(epoch)가 바뀌면 새 값",
      a3 === "75% usage" && aStale === "75% usage" && iRe === nBeforeRe && pending[iRe]?.key === "dashboard:A" &&
        evThenOldSnap === "95% usage" && newEpoch === "10% usage" && JSON.stringify(bootReq) === JSON.stringify(["dashboard:default"]),
      { a3, aStale, evThenOldSnap, newEpoch, reKey: pending[iRe]?.key, reconnectAsked: iRe === nBeforeRe, bootReq },
    ));
    // 새 탭 · 닫아서 옮겨 간 탭
    R(`newTab()`);
    const iN = pending.length - 1;
    const newTabShown = [data(), shown(), String(pending[iN]?.key).startsWith("dashboard:") && pending[iN]?.key !== "dashboard:A"];
    await answer(iN, { threadKey: pending[iN]!.key, epoch: "e2", revision: 2, context: null });
    const newTabDone = shown();
    R(`closeTab(activeThreadKey)`);
    const iC = pending.length - 1;
    const closedTo = [R(`activeThreadKey`), pending[iC]?.key, shown()];
    out.push(assert(
      "새 탭 → 즉시 «모름»(이전 탭 값 안 보임) 후 그 탭 스냅샷 · 탭을 닫아 옮기면 옮겨 간 탭의 스냅샷을 받는다",
      newTabShown[0] === "null" && newTabShown[1] === "loading" && newTabShown[2] === true && newTabDone === "unmeasured" &&
        closedTo[0] === closedTo[1] && closedTo[2] === "loading",
      { newTabShown, newTabDone, closedTo },
    ));
    // ★요청 세대 (a) A 조회 지연 → B → A: 첫 A 의 늦은 응답은 버리고(세대 낡음), 새 A 조회가 실패하면 «모름» 그대로(낡은 값이 남지 않는다).
    R(`switchToThread("dashboard:A")`);
    const gA1 = pending.length - 1;
    R(`switchToThread("dashboard:B")`);
    R(`switchToThread("dashboard:A")`);
    const gA2 = pending.length - 1;
    await answer(gA1, row("dashboard:A", 20, 120_000, "e2"));
    const lateOldGen = [data(), shown()];
    pending[gA2]!.resolve({ error: "synthetic" }, 500);
    await clock.advance(20);
    const afterFail = [data(), shown()];
    // ★요청 세대 (b) 재연결: 새 데몬(e3) 스냅샷이 먼저 반영된 뒤 옛 데몬(e2) 조회의 응답이 늦게 와도 되돌아가지 않는다.
    R(`renderEvent({ type: "session.context", ts: Date.now(), payload: ${JSON.stringify(row("dashboard:A", 21, 200_000, "e2"))} })`);
    const filled = shown();
    R(`window.syncSessionContext()`);
    const gOld = pending.length - 1;
    streams[streams.length - 1]?.onopen?.();
    await clock.advance(20);
    const gNew = pending.length - 1;
    await answer(gNew, row("dashboard:A", 1, 40_000, "e3"));
    const newDaemon = shown();
    await answer(gOld, row("dashboard:A", 22, 380_000, "e2"));
    const oldDaemonLate = shown();
    // 같은 세대 안의 순서는 그대로 — 새 데몬의 다음 이벤트는 반영.
    R(`renderEvent({ type: "session.context", ts: Date.now(), payload: ${JSON.stringify(row("dashboard:A", 2, 80_000, "e3"))} })`);
    const nextEv = shown();
    out.push(assert(
      "★★요청 세대: A→B→A 첫 A 의 늦은 응답 버림·새 조회 실패 시 «모름» 유지 · 재연결 뒤 옛 데몬 응답이 늦게 와도 새 데몬 값 유지 · 같은 세대 이벤트 순서는 그대로",
      pending[gA1]?.key === "dashboard:A" && lateOldGen[0] === "null" && lateOldGen[1] === "loading" && afterFail[0] === "null" && afterFail[1] === "loading" &&
        filled === "50% usage" && gNew === gOld + 1 && newDaemon === "10% usage" && oldDaemonLate === "10% usage" && nextEv === "20% usage",
      { lateOldGen, afterFail, filled, newDaemon, oldDaemonLate, nextEv, gOld, gNew },
    ));
    // 상한에서 첫 키를 갱신하면 다음 키(B)가 가장 오래됐다. B를 보는 중에 실제 버스 이벤트만 전달한다.
    const { recordSessionContext } = await import("../../core/session-context.js");
    const keyAt = (i: number) => i === 1 ? "dashboard:B" : `dashboard:cap-${i}`;
    const put = (i: number, inputTokens = 100_000 + i) => recordSessionContext(keyAt(i), {
      ...measure({}), adapter: "openai", compaction: "sdk", inputTokens,
    });
    for (let i = 0; i < 1000; i++) put(i);
    const events: import("../../core/eventbus.js").EventBusEvent[] = [];
    const stop = getEventBus().subscribe((e) => { if (e.type === SESSION_CONTEXT_EVENT) events.push(e); });
    try {
      put(0, 200_000);
      const intact = (i: number) => readSessionContext(keyAt(i)).context?.inputTokens === (i === 0 ? 200_000 : 100_000 + i);
      const firstMismatch = (count: number, skip: number) => Array.from({ length: count }, (_, i) => i).find(i => i !== skip && !intact(i));
      const badUpdate = firstMismatch(1000, -1);
      const update = events.splice(0);
      out.push(assert("상한 1000에서 기존 키 갱신은 한 번만 알리고 전부 유지",
        badUpdate === undefined && update.length === 1 && update[0]?.payload?.threadKey === keyAt(0), { badUpdate, update }));
      R(`switchToThread("dashboard:B")`);
      await answer(pending.length - 1, readSessionContext(keyAt(1)));
      const before = shown();
      put(1000);
      for (const event of events) R(`renderEvent(${JSON.stringify(event)})`);
      const evicted = readSessionContext(keyAt(1)).context;
      const badInsert = firstMismatch(1001, 1);
      const [gone, added] = events.map(e => e.payload as unknown as import("../../core/session-context.js").SessionContextView);
      out.push(assert("1001번째 기록: 가장 오래된 대화만 미측정, 제거·신규 통지 각 한 번, 나머지 유지",
        evicted === null && badInsert === undefined && events.length === 2 && gone?.threadKey === keyAt(1) && gone.context === null &&
        added?.threadKey === keyAt(1000) && added.context?.inputTokens === 101_000 && added.revision > gone.revision,
        { evicted, badInsert, events }));
      out.push(assert("밀린 활성 대화는 재조회 없이 미측정으로 전환", before === "25% usage" && shown() === "unmeasured", { before, after: shown() }));
    } finally { stop(); }
    out.push(assert("화면 오류 없음(거부된 프라미스·예외)", clock.errors.length === 0, clock.errors));
    return out;
  },
};
