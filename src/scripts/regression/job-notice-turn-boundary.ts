/**
 * 회귀: **턴 밖 잡 통지는 «독립 출력» 으로 보이고, 실패 통지도 완료 보고와 같은 egress 를 탄다** (2026-12-15 정태님).
 *
 * 사고: 대시보드에서 띄운 매니저가 429 로 실패했는데 «새로고침하니까 에러 난거 보인다» · «백그라운드 작업중에 한도에 걸리면 [텔레그램으로] 안오는거같은데».
 *  ①실패 raw 통지·한도 안내가 표식 없이 일반 비서 글로 발행돼, 대시보드가 그 대화의 (닫힌·열린) 턴 카드 답으로 흡수했다
 *   (실시간 미표시 · 직전 답 좌표 오염 · 진행 말풍선 덮어쓰기).
 *  ②실패 직송·완료 안전망은 핸들러를 안 거쳐 egress 사본이 없었다(완료 보고는 합성 턴 → 핸들러 → fan-out).
 * 근거: `docs/decisions/2026-12-15-background-failure-notice-delivery.md`. 진짜 `onWorkerComplete`·`deliverOutbound`·`runRegionA` 를 태운다.
 */
import { getEventBus, initEventBus } from "../../core/eventbus.js";
import { registerChannelOutbound, unregisterChannelOutbound } from "../../core/channel-outbound.js";
import { deliverOutbound } from "../../core/outbound.js";
import {
  __resetJobsForTest,
  notifyJobOwner,
  onWorkerComplete,
  recoverInterruptedJobs,
  registerJob,
  registerWorkerEgress,
  registerWorkerHandler,
  turnReachOf,
  type WorkerEgressSender,
} from "../../core/worker-jobs.js";
import { getDb, initStore } from "../../store/sessions.js";
import { getWorkerJobRow } from "../../store/worker-jobs.js";
import { recoverUndeliveredNotices } from "../../core/job-report-delivery.js";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";

/** capabilities 의 잡 등록 호출마다 인자 객체에 띄운 턴의 egress 끔(`parentInput.noEgress`)을 싣는가 — 발사부 목록을 손으로 적지 않는다. */
const noEgressSites = (): { file: string; ok: boolean }[] => {
  const dir = fileURLToPath(new URL("../../core/llm-runtime/capabilities/", import.meta.url));
  const found: { file: string; ok: boolean }[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
    const src = readFileSync(dir + f, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const m of src.matchAll(/\b(?:registerJob|startWorkerJob)\(\{/g)) {
      let depth = 0;
      let end = m.index! + m[0].length - 1;
      for (; end < src.length; end++) {
        if (src[end] === "{") depth++;
        else if (src[end] === "}" && --depth === 0) break;
      }
      found.push({ file: f, ok: /parentInput\.noEgress\s*===\s*true\s*\?\s*\{\s*noEgress:\s*true/.test(src.slice(m.index!, end)) });
    }
  }
  return found;
};

type Out = { ts: number; payload: Record<string, unknown> };
const STANDALONE = /^outbound:\d+:\d+$/;

export const check: RegressionCheck = {
  name: "job-notice-turn-boundary",
  guards:
    "매니저 실패 raw 통지·재시작 중단 통지·한도 안내가 표식 없이 발행돼 대시보드가 그 대화의 턴 카드 답으로 흡수하던 것(실시간 미표시·진행 말풍선 덮어쓰기) · " +
    "실패 직송·완료 안전망이 egress 사본을 안 타던 것(2026-12-15 «백그라운드 작업중에 한도에 걸리면 안오는거같은데»)",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    initStore();
    initEventBus();
    const rnd = Math.random().toString(36).slice(2, 8);
    const CH = `regr-jnb-${rnd}`;
    const BAD = `regr-jnb-bad-${rnd}`;
    const THREAD = `dashboard:regr-jnb-${rnd}`;
    const sent: string[] = [];
    registerChannelOutbound(CH, { deliver: async (_t: string | null, text: string) => { sent.push(text); return undefined; } } as never);
    registerChannelOutbound(BAD, { deliver: async () => { throw new Error("regr: 목적지 발송 실패"); } } as never);
    const outs: Out[] = [];
    const unsub = getEventBus().subscribe((e: { type: string; ts: number; payload?: unknown }) => {
      if (e.type === "channel.message.out") outs.push({ ts: e.ts, payload: (e.payload ?? {}) as Record<string, unknown> });
    });
    type Call = { input: Parameters<WorkerEgressSender>[0]; text: string; copyOf: Parameters<WorkerEgressSender>[2]; stateAtCall: string | undefined; jobId: string };
    const calls: Call[] = [];
    let egressThrows = false;
    let currentJob = "";
    registerWorkerEgress(async (input, text, copyOf) => {
      calls.push({ input, text, copyOf, stateAtCall: getWorkerJobRow(currentJob)?.noticeState, jobId: currentJob });
      if (egressThrows) throw new Error("regr: 사본 실패");
    });
    const logs: string[] = [];
    const orig = { warn: console.warn, error: console.error, log: console.log };
    console.warn = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
    console.error = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };

    /** 한 잡을 끝내고 그 사이의 발송·관측·사본을 돌려준다. */
    const finish = async (
      opts: { dest?: string; error?: boolean; reply?: boolean; failReply?: boolean; noEgress?: boolean; throwEgress?: boolean },
    ): Promise<{ jobId: string; sent: string[]; outs: Out[]; calls: Call[]; state: string | undefined; logs: string[] }> => {
      __resetJobsForTest();
      sent.length = 0; outs.length = 0; calls.length = 0; logs.length = 0;
      egressThrows = opts.throwEgress === true;
      registerWorkerHandler(async (msg) => {
        if (opts.reply === true) await msg.reply("완료 턴의 보고");
        if (opts.failReply === true) await msg.reply("⚠️ 완료 턴 실패 안내(regr)", { turnFailed: true }); // 핸들러 실패 경로가 하는 것
      });
      const jobId = registerJob({
        label: "회귀-턴밖", task: "검사", threadKey: THREAD, channel: "http-bridge" as never, channelUserId: THREAD,
        notifyDest: { channel: (opts.dest ?? CH) as never, target: "t" },
        ...(opts.noEgress === true ? { noEgress: true as const } : {}),
      });
      currentJob = jobId;
      await onWorkerComplete(jobId, opts.error === true ? { error: "429 Rate limit reached (regr)" } : { result: "끝" });
      return { jobId, sent: [...sent], outs: [...outs], calls: [...calls], state: getWorkerJobRow(jobId)?.noticeState, logs: [...logs] };
    };

    const out: Assertion[] = [];
    try {
      // ①deliverOutbound 표식·좌표 계약
      outs.length = 0;
      const [r1, r2] = await Promise.all([
        deliverOutbound({ channel: CH, target: "t", text: "a", observeThreadKey: THREAD, standalone: true }),
        deliverOutbound({ channel: CH, target: "t", text: "b", observeThreadKey: THREAD, standalone: true }),
      ]);
      const rPlain = await deliverOutbound({ channel: CH, target: "t", text: "c", observeThreadKey: THREAD });
      const rCopy = await deliverOutbound({ channel: CH, target: "t", text: "d", observeThreadKey: THREAD, standalone: true, copyOfRecorded: true });
      const rQuiet = await deliverOutbound({ channel: CH, target: "t", text: "e", observeThreadKey: THREAD, standalone: true, observe: false });
      const byText = (t: string): Out | undefined => outs.find((o) => o.payload.text === t);
      const ids = [byText("a")?.payload.standalone, byText("b")?.payload.standalone];
      out.push(assert(
        "★표식을 넘긴 관측엔 `standalone: outbound:<ts>:<n>` — 같은 순간 두 글도 키가 다르다 · 표식 없는 글·사본엔 없다 · observe:false 는 관측 0",
        ids.every((v) => typeof v === "string" && STANDALONE.test(v)) && ids[0] !== ids[1] &&
          byText("c") !== undefined && !("standalone" in (byText("c")?.payload ?? {})) &&
          byText("d") !== undefined && !("standalone" in (byText("d")?.payload ?? {})) && byText("e") === undefined,
        { ids, plain: byText("c")?.payload.standalone, copy: byText("d")?.payload.standalone, quiet: byText("e") !== undefined },
      ));
      out.push(assert(
        "관측했으면 결과에 그 이벤트 좌표(`observed` = 대화·정확 시각)를 돌려준다 — 사본의 `copyOf` 재료. 관측 안 했으면 없다",
        r1.observed?.threadKey === THREAD && r1.observed?.ts === byText("a")?.ts && rPlain.observed?.ts === byText("c")?.ts &&
          r2.observed !== undefined && rCopy.observed !== undefined && rQuiet.observed === undefined,
        { r1: r1.observed, evA: byText("a")?.ts, quiet: rQuiet.observed },
      ));

      // ①-b 같은 ms 두 독립 출력 — 사본이 **식별자로** 원본 행을 하나로 짚는다(GPT 설계 R2: 시각만으로는 둘을 못 가른다)
      {
        const { createEventBus } = await import("../../core/eventbus.js");
        const { startEventPersistence } = await import("../../core/event-persist.js");
        const { chatIdAtExactTs, chatIdForChannelMessage } = await import("../../store/chat-log.js");
        const pbus = createEventBus(); // 전용 버스 — 다른 적재와 섞이지 않게
        startEventPersistence(pbus);
        const S = `dashboard:regr-jnb-same-${rnd}`;
        const T = Date.now() - 10_000;
        for (const n of [1, 2]) pbus.publish({ type: "channel.message.out", ts: T, payload: { channel: "http-bridge", threadKey: S, text: `통지 ${n}`, standalone: `outbound:${T}:${n}` } });
        const MCH = `regr-jnb-m-${rnd}`;
        let mid = 500;
        registerChannelOutbound(MCH, { deliver: async () => ({ messageIds: [++mid] }), defaultOutboundTarget: async () => "addr" } as never);
        try {
          await deliverOutbound({ channel: MCH, target: "addr", text: "사본 2", bus: pbus, originThreadKey: S, copyOfRecorded: true, copyOf: { threadKey: S, ts: T, standalone: `outbound:${T}:2` } });
          await deliverOutbound({ channel: MCH, target: "addr", text: "사본 1", bus: pbus, originThreadKey: S, copyOfRecorded: true, copyOf: { threadKey: S, ts: T, standalone: `outbound:${T}:1` } });
        } finally {
          unregisterChannelOutbound(MCH);
        }
        const row1 = chatIdAtExactTs(S, T, "assistant", `outbound:${T}:1`);
        const row2 = chatIdAtExactTs(S, T, "assistant", `outbound:${T}:2`);
        out.push(assert(
          "★같은 ms 의 두 독립 출력 — 시각만으로는 원본을 못 정하지만(대조) 사본은 식별자로 각자의 원본 행에 묶인다",
          chatIdAtExactTs(S, T, "assistant") === undefined && row1 !== undefined && row2 !== undefined && row1 !== row2 &&
            chatIdForChannelMessage(MCH, "addr", 501) === row2 && chatIdForChannelMessage(MCH, "addr", 502) === row1,
          { row1, row2, bound501: chatIdForChannelMessage(MCH, "addr", 501), bound502: chatIdForChannelMessage(MCH, "addr", 502) },
        ));
      }

      // ②실패 직송
      const failed = await finish({ error: true });
      const fOut = failed.outs.filter((o) => typeof o.payload.text === "string" && (o.payload.text as string).includes("회귀-턴밖"));
      out.push(assert(
        "★실패 raw 통지는 원래 목적지에 1번 · 관측에 독립 출력 표식",
        failed.sent.length === 1 && fOut.length === 1 && STANDALONE.test(String(fOut[0]?.payload.standalone)),
        { sent: failed.sent.map((s) => s.slice(0, 40)), standalone: fOut.map((o) => o.payload.standalone) },
      ));
      out.push(assert(
        "★실패 통지의 egress 사본은 **전달 상태 확정 뒤** 1번 — 입력은 완료 보고 합성 메시지와 같은 값(잡 채널·스레드·답 좌표), `copyOf` = 원본 관측 좌표",
        failed.calls.length === 1 && failed.calls[0]?.stateAtCall === "delivered" &&
          failed.calls[0]?.input.channel === "http-bridge" && failed.calls[0]?.input.threadKey === THREAD &&
          failed.calls[0]?.input.replyTarget?.channel === CH && failed.calls[0]?.input.replyTarget?.target === "t" &&
          failed.calls[0]?.input.noEgress === undefined && failed.calls[0]?.text === failed.sent[0] &&
          failed.calls[0]?.copyOf?.threadKey === THREAD && failed.calls[0]?.copyOf?.ts === fOut[0]?.ts &&
          failed.calls[0]?.copyOf?.standalone === fOut[0]?.payload.standalone,
        failed.calls.map((c) => ({ ...c.input, state: c.stateAtCall, copyOf: c.copyOf, evTs: fOut[0]?.ts })),
      ));
      const badDest = await finish({ error: true, dest: BAD });
      const throwing = await finish({ error: true, throwEgress: true });
      out.push(assert(
        "원래 목적지 발송이 실패하면 사본 0 · 미전달로 남는다 / 사본이 실패해도 원래 통지는 전달로 남는다(로그만)",
        badDest.calls.length === 0 && badDest.state === "undelivered" &&
          throwing.calls.length === 1 && throwing.state === "delivered" && throwing.logs.some((l) => l.includes("egress 사본 실패")),
        { badCalls: badDest.calls.length, badState: badDest.state, thrState: throwing.state },
      ));
      // 회수 재발송 — 미전달로 남은 그 통지를, 같은 대화의 다음 사람 메시지가 회수한다(그 사람의 새 턴과 겹친다 → 턴 밖)
      outs.length = 0; calls.length = 0; sent.length = 0;
      // 살아 있는 대화 = 대화 기록이 있다(`isConversationLive`) — 사람 메시지가 받는 순간 남기는 그 행.
      getDb().prepare(`INSERT INTO chat_log (ts, thread_key, channel, role, text) VALUES (?, ?, 'http-bridge', 'user', '결과 어떻게 됐어?')`).run(Date.now(), THREAD);
      await recoverUndeliveredNotices({ channel: CH, threadKey: THREAD, channelAddress: "t" });
      const redOut = outs.find((o) => typeof o.payload.text === "string" && (o.payload.text as string).includes("회귀-턴밖"));
      out.push(assert(
        "회수 재발송도 턴 밖 — 표식 O · egress 사본 X",
        redOut !== undefined && STANDALONE.test(String(redOut.payload.standalone)) && calls.length === 0 && getWorkerJobRow(badDest.jobId)?.noticeState === "delivered",
        { red: redOut?.payload.standalone ?? `(관측 없음: ${outs.map((o) => String(o.payload.text).slice(0, 30)).join("|")})`, calls: calls.length, state: getWorkerJobRow(badDest.jobId)?.noticeState },
      ));
      const noEg = await finish({ error: true, noEgress: true });
      out.push(assert(
        "★egress 를 끈 턴(`noEgress`)에서 띄운 잡의 실패 사본 입력엔 그 제한이 실린다 · `turnReachOf` 가 매니저 턴·합성 턴에 같은 제한을 싣는다",
        noEg.calls.length === 1 && noEg.calls[0]?.input.noEgress === true &&
          turnReachOf({ noEgress: true }).noEgress === true && !("noEgress" in turnReachOf({})),
        { input: noEg.calls[0]?.input, reach: turnReachOf({ noEgress: true }) },
      ));

      // ③완료 안전망 / 완료 턴이 보고함
      const safety = await finish({ reply: false });
      const sOut = safety.outs.filter((o) => typeof o.payload.text === "string" && safety.sent.includes(o.payload.text as string));
      const reported = await finish({ reply: true });
      const failedTurn = await finish({ failReply: true });
      const ftOut = failedTurn.outs.filter((o) => typeof o.payload.text === "string" && (o.payload.text as string).includes("회귀-턴밖"));
      out.push(assert(
        "완료 안전망은 표식 없음(방금 돈 완료 턴의 답을 대신한다) · 사본 1번(전달 확정 뒤) / 완료 턴이 보고했으면 안전망·사본 0(사본은 핸들러가 맡는다)",
        safety.sent.length === 1 && sOut.length === 1 && !("standalone" in (sOut[0]?.payload ?? {})) &&
          safety.calls.length === 1 && safety.calls[0]?.stateAtCall === "delivered" && safety.calls[0]?.copyOf?.ts === sOut[0]?.ts &&
          reported.sent.length === 1 && reported.calls.length === 0,
        { safetySent: safety.sent.length, safetyStandalone: sOut[0]?.payload.standalone, safetyCalls: safety.calls.length, reportedCalls: reported.calls.length },
      ));

      out.push(assert(
        "★완료 턴이 실패 안내를 보낸 뒤의 안전망은 표식 O — 그 안내가 카드를 이미 닫았으므로 결과 통지가 닫힌 카드에 흡수되지 않게 · 사본 1번",
        failedTurn.sent.length === 2 && ftOut.length === 1 && STANDALONE.test(String(ftOut[0]?.payload.standalone)) && failedTurn.calls.length === 1,
        { sent: failedTurn.sent.map((x) => x.slice(0, 30)), standalone: ftOut.map((o) => o.payload.standalone), calls: failedTurn.calls.length },
      ));

      // ④잔여 지시 고지·재시작 중단 통지 — 표식 O · 사본 X
      outs.length = 0; calls.length = 0;
      await notifyJobOwner({ jobId: "x", label: "x", threadKey: THREAD, channel: "http-bridge", notifyDest: { channel: CH as never, target: "t" } }, "잔여 지시 고지(regr)");
      const ownerOut = outs.find((o) => o.payload.text === "잔여 지시 고지(regr)");
      const recId = `regr-jnb-rec-${rnd}`;
      getDb()
        .prepare(
          `INSERT INTO worker_jobs (job_id, label, thread_key, channel, channel_user_id, status, started_at, kind, detached, notify_channel, notify_target)
           VALUES (?, ?, ?, 'http-bridge', ?, 'running', ?, 'worker', 1, ?, 't')`,
        )
        .run(recId, "회귀-중단", THREAD, THREAD, Date.now() - 60_000, CH);
      outs.length = 0; sent.length = 0;
      await recoverInterruptedJobs();
      const recOut = outs.find((o) => typeof o.payload.text === "string" && (o.payload.text as string).includes("회귀-중단"));
      out.push(assert(
        "잔여 지시 고지(`notifyJobOwner`)·재시작 중단 통지도 턴 밖 — 표식 O · egress 사본 X(띄운 턴의 제한을 영속하지 않는다)",
        ownerOut !== undefined && STANDALONE.test(String(ownerOut.payload.standalone)) &&
          recOut !== undefined && STANDALONE.test(String(recOut.payload.standalone)) && calls.length === 0,
        { owner: ownerOut?.payload.standalone, rec: recOut?.payload.standalone ?? `(관측 없음: ${outs.map((o) => String(o.payload.text).slice(0, 30)).join("|")})`, calls: calls.length },
      ));
    } finally {
      console.warn = orig.warn; console.error = orig.error; console.log = orig.log;
      registerWorkerEgress(undefined);
      if (typeof unsub === "function") unsub();
      unregisterChannelOutbound(CH);
      unregisterChannelOutbound(BAD);
      __resetJobsForTest();
    }

    // ⑥한도 안내 — 진짜 runRegionA(가짜 어댑터)가 턴 밖 통지에 표식을 단다
    {
      const { __setAdapterForTest, runRegionA, clearCooldownKeys } = await import("../../core/llm-runtime/index.js");
      const CD = `regr-jnb-cd-${rnd}`;
      const P = `regr-jnb-p-${rnd}`;
      registerChannelOutbound(CD, { deliver: async () => undefined } as never);
      const cdOuts: Out[] = [];
      const unsub2 = getEventBus().subscribe((e: { type: string; ts: number; payload?: unknown }) => {
        if (e.type === "channel.message.out" && (e.payload as { channel?: string } | undefined)?.channel === CD) cdOuts.push({ ts: e.ts, payload: (e.payload ?? {}) as Record<string, unknown> });
      });
      const restore = __setAdapterForTest(async () => { throw new Error("You've hit your limit · resets 2:20am (Asia/Seoul)"); });
      try {
        clearCooldownKeys([P]);
        try {
          await runRegionA(
            { text: "probe", threadKey: `regr:jnb-cd:${rnd}`, channel: "cli" as never, notifyDest: { channel: CD, target: "t" } as never },
            { specs: [{ adapter: "claude" as const, model: "m", provider: P }] } as never,
          );
        } catch { /* 한도 실패가 목적 */ }
        await new Promise((r) => setTimeout(r, 30)); // 통지는 void 발송
      } finally {
        restore();
        clearCooldownKeys([P]);
        if (typeof unsub2 === "function") unsub2();
        unregisterChannelOutbound(CD);
      }
      out.push(assert(
        "★한도 안내(턴 밖 통지)는 독립 출력 표식을 단다 — 메인 턴의 진행 말풍선·작업 중 표시를 덮지 않는다",
        cdOuts.length === 1 && STANDALONE.test(String(cdOuts[0]?.payload.standalone)),
        cdOuts.map((o) => ({ text: String(o.payload.text).slice(0, 40), standalone: o.payload.standalone })),
      ));
    }
    // ⑤ egress 끔이 다음 발사까지 — 실제 route()·run_in_background(자식 프로세스)
    {
      const { mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const home = mkdtempSync(`${tmpdir()}/tiguclaw-regression-noegress-chain-`);
      const child = await spawnWithin(120_000, "egress 끔 운반 실경로", ["--import", "tsx", fileURLToPath(new URL("./_job-noegress-chain-child.ts", import.meta.url))], { env: { ...process.env, TIGUCLAW_HOME: home } })
        .finally(() => rmSync(home, { recursive: true, force: true }));
      const line = child.out.split(/\r?\n/).find((l) => l.startsWith("NOEGRESS_RESULT "));
      const R = (line === undefined ? {} : JSON.parse(line.slice("NOEGRESS_RESULT ".length))) as { off?: Record<string, unknown>; on?: Record<string, unknown>; error?: string };
      out.push(assert(
        "★egress 를 끈 턴의 잡 A → 완료 합성 턴 메시지에 그 제한(`turnReachOf`) → 라우터가 그 턴 입력에 싣고 → 그 턴이 띄운 매니저 B 기록에도 남는다 / 끄지 않은 턴은 어디에도 없다",
        R.error === "" && R.off?.bSpawned === true && R.off?.doneTurn === true && R.off?.bNoEgress === true &&
          R.on?.bSpawned === true && R.on?.doneTurn === null && R.on?.bNoEgress === null && !child.timedOut,
        { off: R.off, on: R.on, error: R.error, err: child.err.slice(-300) },
      ));
      const sites = noEgressSites();
      out.push(assert(
        "잡을 띄우는 발사부(capabilities 의 registerJob·startWorkerJob) **전부**가 띄운 턴의 egress 끔을 잡에 싣는다",
        sites.length >= 2 && sites.every((x) => x.ok),
        sites,
      ));
    }
    return out;
  },
};
