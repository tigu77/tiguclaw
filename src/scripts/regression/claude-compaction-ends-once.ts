/**
 * 회귀: **Claude 압축의 끝은 실제 결과대로 · 한 번만 · 턴이 끝나기 전에** 난다 (2026-12-19 #47).
 *
 * 사고: 운영에서 PreCompact 9.6초 뒤 result/success 가 왔는데 턴 마무리가 3ms 뒤 «압축 중 턴이 끝났다» 실패를 냈다.
 *  원인 — 성공을 `PostCompact` 하나로만 알았다. SDK 는 성공을 `status`(`compact_result:"success"`)·`compact_boundary`
 *  로도 알리는데(타입 `SDKStatusMessage`·`SDKCompactBoundaryMessage`), 그것만 온 턴은 마무리가 무조건 실패로 닫았다.
 *  (운영 턴에 실제로 어느 신호가 왔는지는 미확정 — 이 검사는 각 신호의 계약을 지킨다.)
 * 계약:
 *  - 성공 = `PostCompact`·`status success`·`compact_boundary` 각각. 길이(`summaryChars`)는 `PostCompact` 값만 — 모르면 필드 없음.
 *  - 실패 = SDK 가 명시한 `compact_result:"failed"` 만(사유 원문 · 비면 대체 문구). 거르는 것은 사유까지 같은 실패가
 *    모델 재개·새 시작·재시도 없이 다시 올 때뿐(사유가 다르거나 그 사이 모델이 일했으면 별개 실패).
 *  - 결과 모름(턴 끝·취소·재시도) = `llm.compacting_ended`(실패라 말하지 않는다). 취소의 오류는 원래 abort 그대로.
 *  - 구간당 끝 1회(역순·중복 신호 · 늦은 짝) · `turn_done` 전 · 재시도 새 시도 전 · 버린 세션·끝난 턴의 늦은 훅 무시.
 *  - 첫 result 뒤 자동 턴의 신호는 섞지 않고, uuid 로 이어 받은 우리 턴의 신호는 받는다.
 * 등급: **실행** — 가짜 SDK 스트림 → 실제 `runRegionA`/`runClaude` → 실제 이벤트 버스. 모델 호출 0.
 */
import { createSteeringChannel } from "../../core/steering.js";
import { assert, fakeNetwork, within, type Assertion, type RegressionCheck } from "./_framework.js";

type Ev = { type: string; payload: Record<string, unknown> };
type Hook = (input: Record<string, unknown>) => Promise<unknown>;
type Hooks = { PreCompact: [{ hooks: [Hook] }]; PostCompact: [{ hooks: [Hook] }] };

const REASON_EMPTY = "Compaction failed (no reason given)"; // en 카탈로그(러너가 OS 언어를 en 으로 고정)

const run = async (): Promise<Assertion[]> => {
  const prevKey = process.env.ANTHROPIC_API_KEY;
  // runRegionA 퍼사드의 회귀 가드는 표식 붙은 fetch 가 있어야 가짜 SDK 까지 보낸다. 이 검사 동안만 건다 —
  //  모델은 가짜 SDK 가 대신하므로 네트워크를 쓸 일이 없고, 불리면 던진다(실제 통신 불가).
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fakeNetwork(async () => {
    throw new Error("claude-compaction-ends-once: network is not used");
  }) as typeof fetch;
  process.env.ANTHROPIC_API_KEY = "regression-fake-key";
  try {
    return await scenarios();
  } finally {
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  }
};

const scenarios = async (): Promise<Assertion[]> => {
  const out: Assertion[] = [];
  const { getEventBus } = await import("../../core/eventbus.js");
  const { runRegionA } = await import("../../core/llm-runtime/index.js");
  const { runClaude, withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
  const spec = { adapter: "claude", provider: "anthropic", model: "claude-fake" } as const;

  let trace: (Ev | string)[] = [];
  const unsub = getEventBus().subscribe((e: { type: string; payload?: unknown }) => {
    if (/^llm\.(compact|turn_done|turn_error)/.test(e.type)) trace.push({ type: e.type, payload: (e.payload ?? {}) as Record<string, unknown> });
  });
  /** 마지막 턴이 받은 훅 — 턴이 끝난 뒤 늦은 훅을 흉내 낸다. */
  let lastHooks: Hooks | undefined;

  /**
   * 대본 글자: P=PreCompact · O=PostCompact(요약 "abc") · S=status 성공 · F=status 실패(사유) · E=status 실패(사유 빈 값)
   *  B=compact_boundary · R=assistant+result · A=취소 · X=resume 실패(프로세스 종료) · L=버린 세션의 늦은 Pre+Post
   *  M=압축과 무관한 SDK 메시지 · Z=재시도 대상 아닌 스트림 오류 · W=150ms 대기(다음 메시지가 늦게 오는 경우)
   *  T=assistant 만(모델이 다시 일하기 시작, result 없음) · G=status 실패(다른 사유 "second fail")
   *  C=status compacting(훅 없는 새 시도 — 미리 만든 요약 재사용) · V=stream_event 만 · U=user(도구 결과) 만 · Y=result 만.
   */
  const turn = async (
    threadKey: string,
    steps: string,
    ac = new AbortController(),
  ): Promise<{ text?: string; error?: string; thrown?: unknown; reason?: unknown }> => {
    trace = [];
    let n = 0;
    let firstSid: string | undefined;
    const fake = ({ options: o }: { options: { resume?: string; hooks: Hooks } }) =>
      (async function* () {
        n += 1;
        const sid = o.resume ?? `${threadKey}#${n}`;
        firstSid ??= sid;
        lastHooks = o.hooks;
        trace.push(`query:${o.resume === undefined ? "fresh" : "resume"}`);
        const sys = { type: "system", session_id: sid };
        yield { ...sys, subtype: "init", model: spec.model };
        // resume 실패 뒤 새 시도는 X 를 건너뛴다(재시도는 한 번뿐).
        const script = n > 1 ? steps.slice(steps.indexOf("X") + 1) : steps;
        for (const c of script) {
          trace.push(c);
          const pre = o.hooks.PreCompact[0].hooks[0];
          const post = o.hooks.PostCompact[0].hooks[0];
          if (c === "P") await pre({ session_id: sid, trigger: "auto" });
          if (c === "O") await post({ session_id: sid, trigger: "auto", compact_summary: "abc" });
          if (c === "L") {
            await pre({ session_id: firstSid, trigger: "auto" });
            await post({ session_id: firstSid, trigger: "auto", compact_summary: "late-old" });
          }
          if (c === "S" || c === "F" || c === "E" || c === "G")
            yield { ...sys, subtype: "status", status: null, compact_result: c === "S" ? "success" : "failed", ...(c === "F" ? { compact_error: "synthetic fail" } : c === "G" ? { compact_error: "second fail" } : c === "E" ? { compact_error: "" } : {}) };
          if (c === "C") yield { ...sys, subtype: "status", status: "compacting" };
          if (c === "V") yield { type: "stream_event", session_id: sid, parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } };
          if (c === "U") yield { type: "user", session_id: sid, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "r" }] } };
          if (c === "Y") yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid, num_turns: 1, modelUsage: {}, usage: { input_tokens: 10, output_tokens: 1 } };
          if (c === "T") yield { type: "assistant", session_id: sid, parent_tool_use_id: null, message: { id: `t${n}`, role: "assistant", model: spec.model, content: [{ type: "text", text: "" }] } };
          if (c === "B") yield { ...sys, subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 500, post_tokens: 100 } };
          if (c === "M") yield { ...sys, subtype: "notification", key: "k", text: "t", priority: "low" };
          if (c === "Z") throw new Error("synthetic stream error");
          if (c === "W") await new Promise((r) => setTimeout(r, 150));
          if (c === "A") {
            ac.abort();
            throw ac.signal.reason;
          }
          if (c === "X" && n === 1) throw new Error("claude-agent-sdk error: process exited with code 1");
          if (c === "R") {
            yield { type: "assistant", session_id: sid, parent_tool_use_id: null, message: { id: `m${n}`, role: "assistant", model: spec.model, content: [{ type: "text", text: "ok" }] } };
            yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid, num_turns: 1, modelUsage: {}, usage: { input_tokens: 10, output_tokens: 1 } };
          }
        }
      })();
    try {
      const r = await within(10_000, "가짜 SDK 압축 턴", withFakeClaudeQuery(fake as never, () =>
        runRegionA({ threadKey, channel: "cli", text: "hi", cwd: process.env.TIGUCLAW_HOME, abortSignal: ac.signal } as never, { specs: [spec] } as never),
      ));
      if ("timedOut" in r) return { error: r.timedOut };
      return { text: (r.value as { text?: string }).text };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e), thrown: e, reason: ac.signal.reason };
    }
  };

  const evs = (): Ev[] => trace.filter((x): x is Ev => typeof x !== "string");
  /** 압축·턴 이벤트를 짧은 모양으로 — 판정과 «실제» 표시에 같이 쓴다. */
  const label = (e: Ev): string =>
    e.type.replace(/^llm\./, "") +
    (e.type === "llm.compacted" ? `(${e.payload.summaryChars ?? "-"})` : "") +
    (e.type === "llm.compact_failed" ? `(${String(e.payload.reason)})` : "");
  const shape = (): string => evs().map(label).join(" ");
  /** 끝 이벤트마다 이 스레드·claude 를 가리키고, 실패가 아닌 끝은 **열린 구간을 닫을 때만** 경과가 있다. 길이는 측정값만. */
  const payloadsOk = (tk: string): boolean => {
    let open = false; // 시작(compacting)을 보고 아직 끝을 못 본 구간
    return evs().every((e) => {
      if (!/^llm\.(compacting|compacted|compact_failed|compacting_ended)$/.test(e.type)) return true;
      const wasOpen = open;
      open = e.type === "llm.compacting";
      return (
        e.payload.threadKey === tk &&
        e.payload.adapter === "claude" &&
        // 경과는 시작을 본 끝에만(시작 없는 Post·이미 닫힌 뒤의 끝엔 지어내지 않는다).
        (e.type === "llm.compacting" ||
          // 실패는 경과를 싣지 않는다(실패 페이로드 = 사유만).
          (e.type === "llm.compact_failed" ? !("elapsedMs" in e.payload) : (typeof e.payload.elapsedMs === "number") === wasOpen)) &&
        (e.payload.summaryChars === undefined || e.payload.summaryChars === 3) &&
        !("foldedTurns" in e.payload) &&
        !("foldedChars" in e.payload)
      );
    });
  };
  /** 모든 끝이 turn_done/turn_error 보다 앞 — 끝을 못 듣고 턴이 닫히면 화면 ⏳ 이 남는다. */
  const endsBeforeTurnEnd = (): boolean => {
    const t = evs().map((e) => e.type);
    const turnEnd = t.findIndex((x) => x === "llm.turn_done" || x === "llm.turn_error");
    return turnEnd >= 0 && t.slice(turnEnd).every((x) => !/^llm\.(compacted|compact_failed|compacting_ended)$/.test(x));
  };

  // ── ① 각 신호 · 역순 · 중복 · 실패 · 모름 ──
  const cases: [string, string, string][] = [
    ["POR", "compacting compacted(3) turn_done", "PostCompact 성공 — 길이 보존"],
    ["PSR", "compacting compacted(-) turn_done", "★status 성공만 와도 성공(종전: 가짜 실패) · 모르는 길이는 싣지 않는다"],
    ["PBR", "compacting compacted(-) turn_done", "★compact_boundary 만 와도 성공(종전: 가짜 실패)"],
    ["POSBR", "compacting compacted(3) turn_done", "Post 뒤 status·boundary 가 또 와도 끝은 1회"],
    ["PSBOR", "compacting compacted(3) turn_done", "★역순(status·boundary 먼저, Post 나중)도 끝 1회 · Post 길이 보존"],
    ["PSRO", "compacting compacted(-) turn_done", "성공을 닫은 뒤 늦게 온 Post 는 중복으로 버린다"],
    ["PFR", "compacting compact_failed(synthetic fail) turn_done", "명시 실패는 사유 원문 그대로"],
    ["PER", `compacting compact_failed(${REASON_EMPTY}) turn_done`, "빈 사유는 대체 문구"],
    ["PFOR", "compacting compact_failed(synthetic fail) turn_done", "명시 실패로 닫힌 뒤 늦게 온 Post 는 중복으로 버린다"],
    ["OR", "compacted(3) turn_done", "시작을 못 본 Post 는 종전처럼 성공만 알린다(경과 없음)"],
    ["POOR", "compacting compacted(3) turn_done", "같은 Post 가 두 번 와도 끝 1회"],
    ["PSROO", "compacting compacted(-) turn_done", "닫힌 뒤 늦은 Post 가 여러 번 와도 끝 1회"],
    ["POFR", "compacting compact_failed(synthetic fail) turn_done", "★모아 둔 성공(Post) 뒤 같은 구간에 온 명시 실패가 이긴다 — 끝 1회"],
    ["FR", "compact_failed(synthetic fail) turn_done", "★시작을 못 본 명시 실패도 숨기지 않는다(종전 동작)"],
    ["ER", `compact_failed(${REASON_EMPTY}) turn_done`, "시작을 못 본 빈 사유 실패도 대체 문구로"],
    ["PFFR", "compacting compact_failed(synthetic fail) turn_done", "같은 실패가 두 번 와도 1회"],
    // R6 — 거르는 것은 «사유까지 같고 그 사이 모델 재개·새 시작·재시도가 없는» 실패뿐이다.
    ["PFGR", "compacting compact_failed(synthetic fail) compact_failed(second fail) turn_done", "★앞 실패 뒤 사유가 다른 실패는 중복이 아니다(숨기지 않는다)"],
    ["FGR", "compact_failed(synthetic fail) compact_failed(second fail) turn_done", "시작 없는 실패 둘도 사유가 다르면 둘 다"],
    ["PFGGR", "compacting compact_failed(synthetic fail) compact_failed(second fail) turn_done", "다른 사유 뒤 그 사유가 반복되면 1회"],
    ["PFTGR", "compacting compact_failed(synthetic fail) compact_failed(second fail) turn_done", "모델이 다시 일한 뒤의 다른 사유 실패"],
    ["PFTFR", "compacting compact_failed(synthetic fail) compact_failed(synthetic fail) turn_done", "★모델이 다시 일한 뒤엔 같은 사유여도 별개 시도의 실패"],
    ["PRFGR", "compacting compact_failed(synthetic fail) compact_failed(second fail) turn_done", "첫 result 뒤 늦은 실패 둘, 사유가 다르면 둘 다"],
    ["FVFR", "compact_failed(synthetic fail) compact_failed(synthetic fail) turn_done", "스트림 이벤트(모델 재개) 뒤 같은 사유는 별개"],
    ["FUFR", "compact_failed(synthetic fail) compact_failed(synthetic fail) turn_done", "도구 결과(모델 재개) 뒤 같은 사유는 별개"],
    ["FYF", "compact_failed(synthetic fail) compact_failed(synthetic fail) turn_done", "result(모델 재개) 뒤 같은 사유는 별개"],
    ["FCFR", "compact_failed(synthetic fail) compact_failed(synthetic fail) turn_done", "★훅 없는 새 시도(status compacting) 뒤 같은 사유는 별개"],
    ["RFCFR", "compact_failed(synthetic fail) compact_failed(synthetic fail) turn_done", "창 안에서도 status compacting 뒤 같은 사유는 별개"],
    ["PFPFR", "compacting compact_failed(synthetic fail) compacting compact_failed(synthetic fail) turn_done", "새 시작이 연 구간의 같은 사유 실패는 그 구간의 끝"],
    ["POMFR", "compacting compact_failed(synthetic fail) turn_done", "★모델이 다시 일하기 전(무관한 알림 사이)에 온 실패는 같은 구간 — 끝 1회"],
    ["POTFR", "compacting compacted(3) compact_failed(synthetic fail) turn_done", "모델이 다시 일한 뒤 온 명시 실패는 별개 구간 — 숨기지 않는다"],
    ["PR", "compacting compacting_ended turn_done", "★결과를 모른 채 턴이 끝나면 실패라 말하지 않고 표시만 걷는다"],
    ["PFPOR", "compacting compact_failed(synthetic fail) compacting compacted(3) turn_done", "실패 뒤 연속 압축 — 구간마다 끝 1회"],
    ["PSPOR", "compacting compacted(-) compacting compacted(3) turn_done", "성공 대기 중 새 압축 — 앞 구간을 먼저 닫는다"],
    ["PPOR", "compacting compacting_ended compacting compacted(3) turn_done", "끝 없이 새 시작 — 앞 구간을 결과 모름으로 닫는다"],
    ["PRO", "compacting compacted(3) turn_done", "result 뒤에 온 Post 도 같은 턴 안이면 성공"],
    ["PRS", "compacting compacted(-) turn_done", "첫 result 전에 연 구간의 늦은 status 성공은 받는다"],
    ["PRF", "compacting compact_failed(synthetic fail) turn_done", "★첫 result 전에 연 구간의 늦은 명시 실패는 보존한다"],
    ["PRB", "compacting compacted(-) turn_done", "첫 result 전에 연 구간의 늦은 경계도 성공"],
    // ⑥ 첫 result 뒤 · 우리 uuid 확인 전(자동 턴일 수 있는 창) — 새 시작·짝 없는 Post 는 구간을 만들지도 닫지도 않는다.
    ["RPOR", "turn_done", "★창 안의 새 Pre·Post 는 구간을 만들지 않는다(자동 턴의 압축이 이 턴 표시로 새지 않게)"],
    ["RPSR", "turn_done", "창 안의 새 Pre 뒤 status 성공도 붙이지 않는다"],
    ["ROR", "turn_done", "창 안의 짝 없는 Post 는 버린다"],
    ["RPFR", "compact_failed(synthetic fail) turn_done", "★창 안의 명시 실패는 누구 것이든 숨기지 않는다(시작 없는 실패)"],
    ["RFR", "compact_failed(synthetic fail) turn_done", "창 안의 시작 없는 명시 실패도 숨기지 않는다"],
    ["PRPOR", "compacting compacting_ended turn_done", "★열린 구간 뒤 창 안의 새 Pre 가 있으면 늦은 Post 는 누구 것인지 몰라 붙이지 않는다(결과 모름)"],
    ["PRPSR", "compacting compacting_ended turn_done", "같은 상황의 status 성공도 붙이지 않는다"],
    ["PRCSR", "compacting compacting_ended turn_done", "★창 안의 훅 없는 새 시작(status compacting) 뒤 성공도 붙이지 않는다(PRPSR 과 같다)"],
    ["PRCOR", "compacting compacting_ended turn_done", "같은 상황의 Post 도 붙이지 않는다"],
    ["PRCFR", "compacting compacting_ended compact_failed(synthetic fail) turn_done", "같은 상황의 명시 실패: 결과 모름 + 시작 없는 실패(PRPFR 과 같다)"],
    ["CPOR", "compacting compacted(3) turn_done", "훅 경로 순서(상태 먼저, Pre 나중) — 창 밖의 compacting 상태는 소유권을 바꾸지 않는다"],
    ["PCSR", "compacting compacted(-) turn_done", "열린 구간 중 진행 상태(compacting)가 와도 그 구간의 성공"],
    ["PRPFR", "compacting compacting_ended compact_failed(synthetic fail) turn_done", "★같은 상황의 명시 실패: 우리 구간은 결과 모름으로 닫고 실패는 시작 없이 낸다(귀속 0·은폐 0)"],
    ["PFRPGR", "compacting compact_failed(synthetic fail) compact_failed(second fail) turn_done", "★앞 실패 뒤 창 안의 새 시작을 거친 별개 실패는 중복이 아니다(숨기지 않는다)"],
    ["RFPGR", "compact_failed(synthetic fail) compact_failed(second fail) turn_done", "창 안 두 실패 사이에 새 시작이 있으면 둘 다 낸다"],
    ["RFFR", "compact_failed(synthetic fail) turn_done", "창 안에서도 새 시작 없는 같은 실패는 1회"],
    ["RFPFR", "compact_failed(synthetic fail) compact_failed(synthetic fail) turn_done", "창 안 새 시작을 거치면 같은 사유여도 별개 실패"],
    ["R", "turn_done", "압축이 없으면 압축 이벤트 0"],
  ];
  for (const [steps, want, why] of cases) {
    const tk = `regr:cc-once:${steps}:${Math.random()}`;
    const r = await turn(tk, steps);
    out.push(
      assert(
        `${steps}: ${why}`,
        shape() === want && r.text === "ok" && r.error === undefined && payloadsOk(tk) && endsBeforeTurnEnd(),
        `${shape()} · 답=${JSON.stringify(r)} · 페이로드 ${payloadsOk(tk)} · turn_done 전 ${endsBeforeTurnEnd()}`,
      ),
    );
  }

  // ── ①-b 경과는 성공 신호까지 — 다음 메시지가 늦게 와도(첫 토큰 지연 등) 압축 시간에 섞지 않는다 ──
  for (const steps of ["POWR", "PSWR"]) {
    const tk = `regr:cc-once:elapsed:${steps}:${Math.random()}`;
    await turn(tk, steps);
    const done = evs().find((e) => e.type === "llm.compacted");
    const ms = Number(done?.payload.elapsedMs);
    out.push(
      assert(
        `${steps}: 성공 경과는 성공 신호 시점까지(그 뒤 150ms 대기 미포함)`,
        done !== undefined && Number.isFinite(ms) && ms < 100,
        `${shape()} · elapsedMs=${String(done?.payload.elapsedMs)}`,
      ),
    );
  }

  // ── ② 끝난 턴의 늦은 훅 — result 로 끝난 턴과 result 없이(오류) 끝난 턴 둘 다 ──
  for (const steps of ["PR", "PZ"]) {
    const tk = `regr:cc-once:late:${steps}:${Math.random()}`;
    await turn(tk, steps);
    trace = [];
    await lastHooks?.PreCompact[0].hooks[0]({ session_id: "late", trigger: "auto" });
    await lastHooks?.PostCompact[0].hooks[0]({ session_id: "late", trigger: "auto", compact_summary: "abc" });
    out.push(assert(`★${steps}: 턴이 끝난 뒤 도착한 압축 훅은 아무것도 내지 않는다(끝난 턴에 ⏳·완료 줄이 다시 생기지 않게)`, shape() === "", shape() || "(없음)"));
  }

  // ── ③ 취소·오류 — 압축 끝은 아는 만큼(모름/성공) 1회, 오류는 원래 것 그대로 ──
  for (const [steps, want, why] of [
    ["PA", "compacting compacting_ended turn_error", "★압축 중 취소: 결과 모름으로 닫는다(압축 실패로 바꾸지 않는다)"],
    ["PSA", "compacting compacted(-) turn_error", "성공을 안 뒤 취소: 성공으로 닫는다"],
    ["PBA", "compacting compacted(-) turn_error", "경계를 본 뒤 취소: 성공으로 닫는다"],
    ["POZ", "compacting compacted(3) turn_error", "성공(Post)을 안 뒤 스트림 오류: 성공으로 닫는다"],
    ["PZ", "compacting compacting_ended turn_error", "압축 중 스트림 오류: 결과 모름으로 닫는다"],
  ] as const) {
    const tk = `regr:cc-once:err:${steps}:${Math.random()}`;
    const r = await turn(tk, steps);
    const errOk = steps.endsWith("A")
      ? r.thrown !== undefined && r.thrown === r.reason // 원래 abort 사유 객체 그대로
      : r.error === "synthetic stream error";
    out.push(
      assert(
        `${steps}: ${why} → turn_error, 던진 오류는 원래 것`,
        shape() === want && errOk && r.text === undefined && payloadsOk(tk) && endsBeforeTurnEnd(),
        `${shape()} · 오류=${JSON.stringify(r.error)} · 원래 사유 객체 동일 ${r.thrown !== undefined && r.thrown === r.reason}`,
      ),
    );
  }

  // ── ④ resume 실패 → 새 시도: 새 시도 전에 닫고, 버린 세션의 늦은 훅은 막는다 ──
  for (const [steps, want, why] of [
    ["PXR", "compacting compacting_ended | turn_done", "결과 모름으로 닫는다"],
    ["PSXR", "compacting compacted(-) | turn_done", "성공을 알았으면 성공으로 닫는다"],
    ["PXLR", "compacting compacting_ended | turn_done", "★버린 세션의 늦은 Pre·Post 는 새 시도에 섞지 않는다"],
    ["PXPOR", "compacting compacting_ended | compacting compacted(3) turn_done", "새 시도의 압축은 그대로 받는다"],
    ["FXGR", "compact_failed(synthetic fail) | compact_failed(second fail) turn_done", "★새 시도의 명시 실패는 옛 시도 실패의 중복이 아니다"],
    ["FXFR", "compact_failed(synthetic fail) | compact_failed(synthetic fail) turn_done", "새 시도의 같은 사유 실패도 옛 시도 실패의 중복이 아니다"],
    ["PXOR", "compacting compacting_ended | compacted(3) turn_done", "★새 시도의 시작 못 본 Post 도 옛 시도 끝에 묻히지 않는다"],
  ] as const) {
    const tk = `regr:cc-once:retry:${steps}:${Math.random()}`;
    await turn(tk, "R"); // resume 할 세션을 만든다
    const r = await turn(tk, steps);
    const fresh = trace.indexOf("query:fresh");
    const before = trace.slice(0, fresh).filter((x): x is Ev => typeof x !== "string").map(label);
    const after = trace.slice(fresh).filter((x): x is Ev => typeof x !== "string").map(label);
    const got = `${before.join(" ")} | ${after.join(" ")}`;
    out.push(
      assert(
        `${steps}: resume 실패 뒤 새 시도 — ${why}(새 시도 시작 전)`,
        trace[0] === "query:resume" && fresh > 0 && got === want && r.text === "ok" && payloadsOk(tk),
        `${got} · 시도=${trace.filter((x) => typeof x === "string" && x.startsWith("query:")).join(",")} · 답=${JSON.stringify(r)}`,
      ),
    );
  }

  // ── ⑥-b uuid 로 이어 받기 전·후 대조 — 대본: 첫 턴 중 / 첫 result 뒤(uuid 전) / uuid 로 이어 받은 뒤 ──
  for (const [s1, s2, s3, want, why] of [
    ["", "P", "PO", "compacting compacted(3)", "★창 안의 Pre 는 버리고, uuid 확인 뒤 우리 턴의 압축은 정상 재개"],
    ["", "P", "OF", "compact_failed(synthetic fail)", "가를 수 없는 순서(우리 턴 Pre 가 uuid 프레임보다 먼저 처리): 성공은 붙이지 않고 명시 실패는 숨기지 않는다"],
    ["", "P", "OS", "", "가를 수 없는 순서의 성공은 표시하지 않는다(알려진 한계 — 결정 기록)"],
    ["P", "", "O", "compacting compacted(3)", "첫 턴에 연 구간에 uuid 뒤 늦게 온 Post 도 받는다"],
  ] as const) {
    const tk = `regr:cc-once:steer2:${s1}-${s2}-${s3}:${Math.random()}`;
    const steering = createSteeringChannel();
    steering.push({ text: "두 번째", raw: "두 번째", ts: Date.now() });
    trace = [];
    const fake = (args: { prompt: unknown; options: { hooks: Hooks } }) => {
      const it = (args.prompt as AsyncIterable<{ uuid?: string }>)[Symbol.asyncIterator]();
      const sid = "sess-steer2";
      const sys = { type: "system", session_id: sid };
      const pre = args.options.hooks.PreCompact[0].hooks[0];
      const post = args.options.hooks.PostCompact[0].hooks[0];
      const say = (text: string, uuids?: string[]) => ({ type: "assistant", session_id: sid, parent_tool_use_id: null, message: { role: "assistant", model: spec.model, content: [{ type: "text", text }] }, ...(uuids ? { user_message_uuid: uuids[0], user_message_uuids: uuids } : {}) });
      const done = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text, num_turns: 1, session_id: sid, modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } });
      return (async function* () {
        const play = async function* (steps: string) {
          for (const c of steps) {
            if (c === "P") await pre({ session_id: sid, trigger: "auto" });
            if (c === "O") await post({ session_id: sid, trigger: "auto", compact_summary: "abc" });
            if (c === "S" || c === "F") yield { ...sys, subtype: "status", status: null, compact_result: c === "S" ? "success" : "failed", ...(c === "F" ? { compact_error: "synthetic fail" } : {}) };
          }
        };
        await it.next();
        yield { ...sys, subtype: "init", model: spec.model };
        yield* play(s1);
        yield say("A1");
        const r = await it.next();
        const u = r.done === true ? undefined : r.value.uuid;
        yield done("A1");
        yield* play(s2);
        yield { ...sys, subtype: "init", model: spec.model };
        yield say("B2", u !== undefined ? [u] : []);
        yield* play(s3);
        yield done("B2");
      })();
    };
    const r = await within(10_000, "가짜 SDK 스티어 턴", withFakeClaudeQuery(fake as never, () => runClaude({ text: "첫 질문", threadKey: tk, channel: "cli", steering } as never)));
    const text = "timedOut" in r ? r.timedOut : (r.value as { text?: string }).text;
    out.push(
      assert(
        `[${s1}|${s2}|${s3}] ${why}`,
        shape() === want && text === "A1\n\nB2" && payloadsOk(tk),
        `${shape() || "(없음)"} · 답=${JSON.stringify(text)}`,
      ),
    );
  }

  // ── ⑤ uuid 로 이어 받은 우리 턴의 신호는 받는다 (자동 턴과 대조) ──
  {
    const tk = `regr:cc-once:steer:${Math.random()}`;
    const steering = createSteeringChannel();
    steering.push({ text: "두 번째", raw: "두 번째", ts: Date.now() });
    trace = [];
    const fake = (args: { prompt: unknown; options: { hooks: Hooks } }) => {
      const it = (args.prompt as AsyncIterable<{ uuid?: string }>)[Symbol.asyncIterator]();
      const sys = { type: "system", session_id: "sess-steer" };
      const say = (text: string, uuids?: string[]) => ({ type: "assistant", session_id: "sess-steer", parent_tool_use_id: null, message: { role: "assistant", model: spec.model, content: [{ type: "text", text }] }, ...(uuids ? { user_message_uuid: uuids[0], user_message_uuids: uuids } : {}) });
      const done = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text, num_turns: 1, session_id: "sess-steer", modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } });
      return (async function* () {
        await it.next();
        yield { ...sys, subtype: "init", model: spec.model };
        await args.options.hooks.PreCompact[0].hooks[0]({ session_id: "sess-steer", trigger: "auto" });
        yield say("A1");
        const r = await it.next();
        const u = r.done === true ? undefined : r.value.uuid;
        yield done("A1");
        yield { ...sys, subtype: "init", model: spec.model };
        yield say("B2", u !== undefined ? [u] : []);
        yield { ...sys, subtype: "status", status: null, compact_result: "success" };
        yield done("B2");
      })();
    };
    const r = await within(10_000, "가짜 SDK 스티어 턴", withFakeClaudeQuery(fake as never, () => runClaude({ text: "첫 질문", threadKey: tk, channel: "cli", steering } as never)));
    const text = "timedOut" in r ? r.timedOut : (r.value as { text?: string }).text;
    out.push(
      assert(
        "★첫 result 뒤 uuid 로 이어 받은 우리 턴의 status 성공은 받는다(자동 턴만 섞지 않는다)",
        shape() === "compacting compacted(-)" && text === "A1\n\nB2" && payloadsOk(tk),
        `${shape()} · 답=${JSON.stringify(text)}`,
      ),
    );
  }

  unsub();
  return out;
};

export const check: RegressionCheck = {
  name: "claude-compaction-ends-once",
  guards:
    "Claude 압축이 성공했는데 실패로 보이거나(status·boundary 성공 무시), 끝이 두 번 나거나 안 나거나, 결과를 모르는데 실패라 말하거나, " +
    "turn_done 뒤·재시도 뒤·끝난 턴 뒤에 끝/시작이 새거나, 첫 result 뒤 uuid 확인 전의 시작·짝 없는 Post 가 구간을 만들거나 닫거나, 누구 것인지 모르는 실패를 숨기거나, 사유가 다르거나 모델 재개 뒤에 온 실패를 앞 실패의 중복으로 숨기거나, 취소 오류가 바뀌는 것",
  run,
};
