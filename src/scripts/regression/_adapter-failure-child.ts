/**
 * `adapter-failure-honesty` 의 **동작** 검사용 자식 — codex 어댑터·토큰 수명주기·facade 를 가짜 네트워크로 실제로 돌린다.
 *
 * ★왜 자식인가: `globalThis.fetch` 를 스텁하고 auth provider·인증 env 를 전역으로 바꾼다. 스위트 프로세스에서 하면
 *  뒤따르는 검사가 그 오염을 물려받는다(`_codex-cancel-child` 와 같은 이유). 시나리오 하나 = 프로세스 하나.
 *
 * 출력: 마지막 줄에 JSON 한 줄(시나리오마다 모양이 다르다 — 호출부가 읽는다).
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated, fakeNetwork, pinModelForTest } from "./_framework.js";
import { nodeCommand } from "./_shell-fixture.js";

const scenario = process.argv[2] ?? "";
/** 배치가 다른 모델로도 같은 경로를 돌린다(`codex-instructions-placement`). */
const CODEX_MODEL = process.env.REGR_CODEX_MODEL ?? "gpt-fake";
const enc = new TextEncoder();
const sse = (events: unknown[]): string => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const streamResponse = (events: unknown[]): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(sse(events)));
        c.close();
      },
    }),
    { status: 200 },
  );
/** 서버가 도중에 끊는 응답 — 이벤트를 다 준 **다음 읽기**에서 undici 와 같은 모양으로 실패한다(error() 는 큐를 비우므로 pull 로 나눈다). */
let lastCutError: TypeError | undefined;
const cutResponse = (events: unknown[]): Response => {
  let pulls = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        pulls += 1;
        if (pulls === 1 && events.length > 0) {
          c.enqueue(enc.encode(sse(events)));
          return;
        }
        const cause = Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" });
        lastCutError = new TypeError("terminated", { cause });
        c.error(lastCutError);
      },
    }),
    { status: 200 },
  );
};
const completed = (id: string): unknown => ({
  type: "response.completed",
  response: { id, usage: { input_tokens: 10, output_tokens: 2 } },
});
const textDelta = (t: string): unknown => ({ type: "response.output_text.delta", delta: t });
const OVERLOAD = { code: "server_is_overloaded", message: "Our servers are currently overloaded." };
const overloadEvents = [{ type: "error", ...OVERLOAD }, { type: "response.failed", response: { error: OVERLOAD } }];
const fnCall = (name: string, args: unknown, cid: string): unknown[] => {
  const a = JSON.stringify(args);
  return [
    { type: "response.output_item.added", item: { type: "function_call", id: `fc_${cid}`, call_id: cid, name } },
    { type: "response.function_call_arguments.delta", delta: a },
    { type: "response.output_item.done", item: { type: "function_call", id: `fc_${cid}`, call_id: cid, name, arguments: a } },
  ];
};
/** 부작용 도구 — 실제로 격리 홈의 메모리에 쓴다(`isReadOnlyTool` 밖이라 부작용으로 분류된다). */
const sideEffectCall = (cid: string): unknown[] =>
  fnCall("add_memory", { name: `regr-${cid}`, kind: "note", summary: "회귀 검사용", body: "x" }, cid);

const print = (o: unknown): void => console.log(JSON.stringify(o));
const { partialReportOf, replayBlockOf, failureNoticeOf } = await import("../../core/llm-runtime/partial-failure.js");
const { presentFailure } = await import("../../core/llm-runtime/swallowed-failure.js");
const { classifyCooldown } = await import("../../core/llm-runtime/rate-limit.js");
const failed = (e: unknown) => ({
  text: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
  rawName: e instanceof Error ? e.name : undefined,
  cutIdentity: lastCutError !== undefined && e === lastCutError,
  cutCauseIdentity: lastCutError !== undefined && e instanceof Error && e.cause === lastCutError.cause,
  rawCauseName: e instanceof Error && e.cause instanceof Error ? e.cause.name : undefined,
  rawCauseCode: e instanceof Error && e.cause instanceof Error ? (e.cause as Error & { code?: string }).code : undefined,
  rawMessage: e instanceof Error ? e.message : String(e),
  classification: classifyCooldown(e, e instanceof Error ? e.message : String(e)),
  partial: partialReportOf(e), replay: replayBlockOf(e), notice: failureNoticeOf(e),
  display: presentFailure(e, e instanceof Error ? e.message : String(e)),
});

/** 이 프로세스만의 하위 홈 — 설정(입력 상한)·인증 .env 를 쓴다. */
const subHome = (settings?: unknown): string => {
  assertIsolated();
  const home = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "afc-"));
  process.env.TIGUCLAW_HOME = home;
  if (settings !== undefined) writeFileSync(path.join(home, "settings.json"), JSON.stringify(settings));
  return home;
};

const runCodex = async (
  respond: (n: number, init: RequestInit) => Response | Promise<Response>,
  extra: Record<string, unknown> = {},
): Promise<{ outcome: string; text: string; calls: number; bodies: string[]; items: unknown[]; display?: string; rawName?: string; rawMessage?: string; partial?: string }> => {
  let calls = 0;
  const bodies: string[] = [];
  (globalThis as unknown as { fetch: unknown }).fetch = fakeNetwork(async (_u: string, init: RequestInit) => {
    calls += 1;
    bodies.push(String(init.body));
    return respond(calls, init);
  });
  const { initStore } = await import("../../store/sessions.js");
  const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
  initStore();
  registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression-fake-token" });
  const { runOpenAiCodex } = await import("../../core/llm-runtime/adapters/openai-codex-oauth.js");
  try {
    const out = await runOpenAiCodex({
      text: "회귀 검사 요청",
      threadKey: `regr:afc-${scenario}`,
      channel: "cli",
      model: CODEX_MODEL,
      ...extra,
    } as never);
    return { outcome: "returned", text: out.text, calls, bodies, items: (out as { turnItems?: unknown[] }).turnItems ?? [] };
  } catch (e) {
    return { outcome: "threw", ...failed(e), calls, bodies, items: [] };
  }
};

const main = async (): Promise<void> => {
  switch (scenario) {
    // ── 토큰 수명주기 ───────────────────────────────────────────────────────────
    case "refresh-race":
    case "refresh-soon":
    case "refresh-fresh": {
      subHome();
      process.env.OPENAI_CODEX_OAUTH_TOKEN = "old-access";
      process.env.OPENAI_CODEX_OAUTH_REFRESH = "rt-1";
      process.env.OPENAI_CODEX_OAUTH_EXPIRES = String(
        scenario === "refresh-race" ? Date.now() - 1000 : scenario === "refresh-soon" ? Date.now() + 60_000 : Date.now() + 3_600_000,
      );
      const used = new Set<string>();
      let posts = 0;
      (globalThis as unknown as { fetch: unknown }).fetch = fakeNetwork(async (_u: string, init: RequestInit) => {
        posts += 1;
        const rt = new URLSearchParams(String(init.body)).get("refresh_token") ?? "";
        await new Promise((r) => setTimeout(r, 30));
        // 회전형 갱신 토큰 — 한 번 쓰면 무효(재사용 감지). 실제 서버와 같은 성질.
        if (used.has(rt)) return new Response(JSON.stringify({ error: "refresh_token_reused" }), { status: 401 });
        used.add(rt);
        return new Response(JSON.stringify({ access_token: `new-access-${posts}`, refresh_token: `rt-${posts + 1}`, expires_in: 3600 }), { status: 200 });
      });
      const { ensureFreshAccessToken } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-auth.js");
      const n = scenario === "refresh-race" ? 3 : 1;
      const rs = await Promise.allSettled(Array.from({ length: n }, () => ensureFreshAccessToken()));
      print({
        posts,
        results: rs.map((r) => (r.status === "fulfilled" ? r.value : `ERR ${String((r.reason as Error)?.message).slice(0, 80)}`)),
        envRefresh: process.env.OPENAI_CODEX_OAUTH_REFRESH,
      });
      return;
    }
    case "refresh-reused-elsewhere": {
      // 다른 프로세스(터미널 codex-auth)가 먼저 갱신해 홈 .env 를 바꿔 놓았다 — 우리 메모리의 rt-1 은 이미 무효.
      const home = subHome();
      const envPath = path.join(home, ".env");
      process.env.OPENAI_CODEX_OAUTH_TOKEN = "old-access";
      process.env.OPENAI_CODEX_OAUTH_REFRESH = "rt-1";
      process.env.OPENAI_CODEX_OAUTH_EXPIRES = String(Date.now() - 1000);
      writeFileSync(envPath, `OPENAI_CODEX_OAUTH_TOKEN=old-access\nOPENAI_CODEX_OAUTH_REFRESH=rt-1\nOPENAI_CODEX_OAUTH_EXPIRES=${process.env.OPENAI_CODEX_OAUTH_EXPIRES}\n`);
      const { startHomeCredentialWatch } = await import("../../core/credential-env.js");
      startHomeCredentialWatch(envPath);
      writeFileSync(envPath, `OPENAI_CODEX_OAUTH_TOKEN=other-access\nOPENAI_CODEX_OAUTH_REFRESH=rt-other\nOPENAI_CODEX_OAUTH_EXPIRES=${Date.now() + 3_600_000}\n`);
      let posts = 0;
      (globalThis as unknown as { fetch: unknown }).fetch = fakeNetwork(async () => {
        posts += 1;
        return new Response(JSON.stringify({ error: { code: "refresh_token_reused", message: "Your refresh token has already been used" } }), { status: 401 });
      });
      const { ensureFreshAccessToken } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-auth.js");
      const r = await ensureFreshAccessToken().then((v) => v, (e: unknown) => `ERR ${String((e as Error)?.message).slice(0, 80)}`);
      print({ posts, result: r });
      return;
    }

    // ── codex 본 턴 ─────────────────────────────────────────────────────────────
    case "partial-fail-then-ok": {
      // 답을 쓰던 도중 과부하 → 같은 body 재전송에서 온전한 답.
      const r = await runCodex((n) =>
        n === 1
          ? streamResponse([textDelta("결론부터 말씀드리면, 첫째"), ...overloadEvents])
          : streamResponse([textDelta("온전한 답입니다."), completed(`r${n}`)]),
      );
      print({ outcome: r.outcome, text: r.text.slice(0, 200), calls: r.calls });
      return;
    }
    case "partial-fail-manager": {
      // 글을 화면에 흘리지 않는 턴(매니저) — 받은 글이 이 응답 안에만 있으니 다시 보내도 두 번 쓰이지 않는다 → 재전송.
      const r = await runCodex(
        (n) =>
          n === 1
            ? streamResponse([textDelta("결론부터 말씀드리면, 첫째"), ...overloadEvents])
            : streamResponse([textDelta("온전한 답입니다."), completed(`r${n}`)]),
        { workerDepth: 1 },
      );
      print({ outcome: r.outcome, text: r.text.slice(0, 200), calls: r.calls });
      return;
    }
    case "side-effect-then-partial-fail": {
      // 부작용 뒤 글을 쓰던 도중 과부하 — 재전송은 못 하지만(이미 흘렀다) 안내는 «잠시 후 다시» 다(«요청을 바꿔서» 가 아니다).
      const r = await runCodex((n) =>
        n === 1
          ? streamResponse([...sideEffectCall("c1"), completed("r1")])
          : streamResponse([textDelta("결론부터 말씀드리면, 첫째"), ...overloadEvents]),
      );
      print({ ...r, bodies: undefined, items: undefined });
      return;
    }
    case "cut-before-output": {
      // 서버가 첫 출력 전에 끊는다 → 같은 요청을 그대로 다시 보낸다.
      const r = await runCodex((n) => (n === 1 ? cutResponse([]) : streamResponse([textDelta("온전한 답입니다."), completed(`r${n}`)])));
      print({ outcome: r.outcome, text: r.text.slice(0, 200), calls: r.calls, sameBody: r.bodies[0] === r.bodies[1] });
      return;
    }
    case "cut-mid-text": {
      // 글을 쓰던 중 끊긴다 → 흘린 글을 붙이고 이어 쓰게 한다. 최종 답 = 앞 + 이어 쓴 것.
      const r = await runCodex((n) =>
        n === 1 ? cutResponse([textDelta("결론부터 말씀드리면, ")]) : streamResponse([textDelta("첫째는 A 입니다."), completed(`r${n}`)]),
      );
      const second = r.bodies[1] ?? "";
      print({
        outcome: r.outcome,
        text: r.text.slice(0, 200),
        calls: r.calls,
        carriesPartial: second.includes("결론부터 말씀드리면, ") && second.includes("잘린 바로 그 지점부터"),
      });
      return;
    }
    case "cut-mid-tool": {
      // 부작용 도구 호출이 담긴 응답이 끝나기 전에 끊긴다 — 그 호출은 실행하지 않고 다시 묻는다(두 번 실행 0).
      const r = await runCodex((n) =>
        n === 1
          ? cutResponse(sideEffectCall("c1"))
          : n === 2
            ? streamResponse([...sideEffectCall("c1"), completed("r2")])
            : streamResponse([textDelta("완료"), completed(`r${n}`)]),
      );
      print({
        outcome: r.outcome,
        text: r.text.slice(0, 200),
        calls: r.calls,
        secondHasNoOutput: !(r.bodies[1] ?? "").includes("function_call_output"),
        thirdOutputs: ((r.bodies[2] ?? "").match(/function_call_output/g) ?? []).length,
      });
      return;
    }
    case "cut-after-external-tool-delta": {
      // 게이트웨이 외부 도구 호출 조각이 이미 밖으로 흘렀다 — 다시 보내면 반쪽 호출 뒤에 새 호출이 이어진다 → 복구하지 않는다.
      const r = await runCodex(
        (n) => (n === 1 ? cutResponse(fnCall("app_fn", { a: 1 }, "e1")) : streamResponse([textDelta("안 와야 함"), completed(`r${n}`)])),
        { externalTools: [{ name: "app_fn", description: "회귀용 앱 함수", parameters: { type: "object", properties: {} } }] },
      );
      print({ outcome: r.outcome, calls: r.calls });
      return;
    }
    case "cut-twice": {
      // 두 번 연달아 글 쓰던 중 끊긴다 — 앞글이 둘 다 남고 한 번씩만 실린다.
      const r = await runCodex((n) =>
        n === 1 ? cutResponse([textDelta("ALPHA1 ")]) : n === 2 ? cutResponse([textDelta("BRAVO2 ")]) : streamResponse([textDelta("CHARLIE3"), completed(`r${n}`)]),
      );
      const third = r.bodies[2] ?? "";
      print({ outcome: r.outcome, text: r.text, calls: r.calls, gaInThird: third.split("ALPHA1").length - 1, naInThird: third.split("BRAVO2").length - 1 });
      return;
    }
    case "cut-then-tool": {
      // 끊김 뒤 이어 쓴 응답에 도구 호출이 있다 — 다음 요청 입력에 앞글이 한 번만(이어 쓴 글만 이력에 더한다).
      const r = await runCodex((n) =>
        n === 1
          ? cutResponse([textDelta("확인부터 ")])
          : n === 2
            ? streamResponse([textDelta("하겠습니다"), ...fnCall("Glob", { pattern: "*.nothing" }, "g1"), completed("r2")])
            : streamResponse([textDelta("끝"), completed(`r${n}`)]),
      );
      const third = r.bodies[2] ?? "";
      print({ outcome: r.outcome, calls: r.calls, partialInThird: third.split("확인부터 ").length - 1 });
      return;
    }
    case "cut-then-fetch-fail": {
      // 글 쓰던 중 끊긴 뒤 다음 요청이 **연결 단계**에서 계속 실패한다 — 앞 시도의 글을 «방금 잘린 글» 로 다시 붙이지 않는다.
      const r = await runCodex((n) =>
        n === 1
          ? cutResponse([textDelta("앞글 ")])
          : n <= 4
            ? Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }))
            : streamResponse([textDelta("뒷글"), completed(`r${n}`)]),
      );
      const last = r.bodies[r.bodies.length - 1] ?? "";
      print({ outcome: r.outcome, text: r.text.slice(0, 120), calls: r.calls, partialInLast: last.split("앞글 ").length - 1 });
      return;
    }
    case "cut-exhausted-after-side-effect": {
      // 부작용 뒤 끊김이 소진된다(매니저) — 안내는 흘린 글 전부를 싣고, 붙였던 부분 글은 이력 항목에 안 남는다(다음 턴 중복 X).
      const r = await runCodex(
        (n) => (n === 1 ? streamResponse([...sideEffectCall("c1"), completed("r1")]) : n === 2 ? cutResponse([textDelta("부분보고 ")]) : n === 3 ? cutResponse([textDelta("이어서 ")]) : cutResponse([textDelta("또")])),
        { workerDepth: 1 },
      );
      const itemsText = JSON.stringify(r.items);
      print({ ...r, bodies: undefined, items: undefined, partialItems: itemsText.split("부분보고").length - 1 });
      return;
    }
    case "overload-after-external-tool-delta": {
      // 게이트웨이 외부 도구 조각이 나간 뒤 과부하 — 재전송하지 않는다(반쪽 호출 뒤 새 호출 X).
      const r = await runCodex(
        (n) => (n === 1 ? streamResponse([...fnCall("app_fn", { a: 1 }, "e1").slice(0, 2), ...overloadEvents]) : streamResponse([textDelta("안 와야 함"), completed(`r${n}`)])),
        { externalTools: [{ name: "app_fn", description: "회귀용 앱 함수", parameters: { type: "object", properties: {} } }] },
      );
      print({ outcome: r.outcome, calls: r.calls });
      return;
    }
    case "cut-density": {
      // 이어 쓰기·재전송 뒤 토큰 밀도에 쓰이는 글자 수 = **실제로 보낸 마지막 본문** 길이(2026-10-10 아스트라 검토: 옛 본문 크기가 남았다).
      //  입력 토큰은 그 본문 길이의 절반으로 준다(밀도 허용 범위 안 — 범위 밖이면 기록이 안 돼 검사가 공짜 통과한다).
      const { getDb } = await import("../../store/sessions.js");
      const done = (n: number, body: string): Response =>
        streamResponse([textDelta("끝"), { type: "response.completed", response: { id: `r${n}`, usage: { input_tokens: Math.ceil(body.length / 2), output_tokens: 1 } } }]);
      const runs: Record<string, unknown> = {};
      const shapes: Array<[string, (n: number, init: RequestInit) => Response]> = [
        ["once", (n, init) => (n === 1 ? cutResponse([textDelta("DENSITY-PARTIAL ")]) : done(n, String(init.body)))],
        ["twice", (n, init) => (n === 1 ? cutResponse([textDelta("D1 ")]) : n === 2 ? cutResponse([textDelta("D2 ")]) : done(n, String(init.body)))],
        ["nopartial", (n, init) => (n === 1 ? cutResponse([]) : done(n, String(init.body)))],
      ];
      for (const [name, respond] of shapes) {
        const threadKey = `regr:afc-cut-density-${name}`;
        const r = await runCodex(respond, { threadKey });
        const row = getDb().prepare(`SELECT chars FROM thread_token_density WHERE thread_key = ?`).get(threadKey) as { chars: number } | undefined;
        const last = r.bodies[r.bodies.length - 1] ?? "";
        runs[name] = { outcome: r.outcome, calls: r.calls, recorded: row?.chars ?? null, lastBody: last.length, firstBody: (r.bodies[0] ?? "").length };
      }
      print(runs);
      return;
    }
    case "cut-exhausted": {
      // 계속 끊긴다 — 정해진 횟수만 복구를 시도하고 정직하게 실패한다(무한 재시도 0).
      const r = await runCodex(() => cutResponse([textDelta("가")]));
      print({ outcome: r.outcome, text: r.text.slice(0, 200), calls: r.calls });
      return;
    }
    case "partial-incomplete": {
      // 대조군 — 출력 상한(`response.incomplete`)은 받은 부분을 쓴다(요약 경로와 같은 규칙).
      const r = await runCodex(() =>
        streamResponse([textDelta("상한까지 쓴 부분 답"), { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }]),
      );
      print({ outcome: r.outcome, text: r.text.slice(0, 200), calls: r.calls });
      return;
    }
    case "spaced-overload": {
      // 요청마다 한 번씩만 과부하(다음 재전송은 성공) — 도구를 다섯 번 쓰고 여섯 번째에 답한다.
      const r = await runCodex((n) => {
        if (n % 2 === 1) return streamResponse(overloadEvents);
        const k = n / 2;
        if (k >= 6) return streamResponse([textDelta("완료"), completed(`r${n}`)]);
        return streamResponse([...fnCall("Glob", { pattern: `*.none${n}` }, `c${n}`), completed(`r${n}`)]);
      });
      print({ outcome: r.outcome, text: r.text.slice(0, 200), calls: r.calls });
      return;
    }
    case "steer-then-fail": {
      // 끼워넣기를 꺼낸 뒤 재시도 불가 실패(400) — 메시지가 채널에 돌아와야 한다.
      const { createSteeringChannel } = await import("../../core/steering.js");
      const steering = createSteeringChannel();
      steering.push({ text: "[끼워넣기] 파일명도 알려줘", raw: "파일명도 알려줘", ts: Date.now() });
      const r = await runCodex(() => new Response('{"error":{"message":"bad request"}}', { status: 400 }), { steering });
      print({
        outcome: r.outcome,
        sentInBody: r.bodies.some((b) => b.includes("파일명도")),
        leftover: steering.drain().map((s) => s.raw),
      });
      return;
    }
    case "input-cap": {
      // 이스케이프 전에는 작지만 JSON 조립 후에는 커지는 입력. 같은 요청의 실제 길이로 경계를 정한다.
      const limit = Number(process.argv[3]);
      subHome({ models: { limits: { "codex:gpt-fake": { maxInputChars: limit } } } });
      const { turnCompaction } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
      const policy = turnCompaction("codex", "codex", "gpt-fake", "regr:afc-input-cap");
      const fixed = (chars: number) => {
        try { return policy.withFixed(chars, 44)(); } catch (e) { return String(e); }
      };
      const r = await runCodex(() => streamResponse([textDelta("보내졌다"), completed("r1")]),
        { text: "\\".repeat(8000), toolPolicy: { mode: "none" } });
      print({ outcome: r.outcome, text: r.text, calls: r.calls, chars: r.bodies[0]?.length,
        ...(limit === 100_000 ? { boundary: fixed(99700), beyond: fixed(99701) } : {}) });
      return;
    }
    case "input-cap-history": {
      // 요청 전체 상한을 직접 정한 모델에 상한 근처 글을 붙여넣는다 — 이력이 자리를 넘겨 답이 거절되면 안 된다.
      const home = subHome({ models: { limits: { "codex:gpt-fake": { maxInputChars: 300_000 } } } });
      const { initStore } = await import("../../store/sessions.js");
      const M = await import("../../store/memory.js");
      const S = await import("../../store/thread-summaries.js");
      initStore();
      const send = (paste: number, threadKey: string) => runCodex(() => streamResponse([textDelta("보내졌다"), completed("r1")]), { text: "로".repeat(paste), threadKey });
      // 붙일 길이는 «이력 없이도 드는 글자» 를 재서 정한다 — 길이를 박아 두면 도구 정의·지침이 조금만 늘어도 이력과 무관하게 넘친다.
      //  `room` = 붙인 글까지 싣고 이력에 남는 글자. 대화 이름도 글자에 들어가 길이를 맞춘다. 끝의 둘은 잰 값이 맞는지(딱 맞으면 보내고 한 글자 넘으면 안 보낸다) 본다.
      const most = 300_000 - ((await send(195_000, "dashboard:afc-cap-n0")).bodies[0]!.length - 195_000);
      const edge: unknown[] = [];
      for (const over of [0, 1]) {
        const r = await send(most + over, `dashboard:afc-cap-n${over + 1}`);
        edge.push({ over, outcome: r.outcome, calls: r.calls, chars: r.bodies[0]?.length, text: r.text.slice(0, 200) });
      }
      const got: unknown[] = [];
      for (const [k, [summary, len, pairs]] of ([[0, 2_000, 15], [3_000, 2_000, 15], [20_000, 2_000, 15], [0, 10, 500]] as const).entries()) for (const [j, room] of [31_900, 17_900, 5_900, 900].entries()) {
        const threadKey = `dashboard:afc-cap-${k}${j}`;
        for (let i = 0; i < pairs; i++) M.appendApiTurn({ channel: "cli", threadKey, claudeSessionId: threadKey, userContent: `질문${i}\n` + "가".repeat(len), assistantContent: `답${i}\n` + "나".repeat(len) });
        if (summary > 0) S.upsertThreadSummary({ threadKey, summary: "요".repeat(summary), compactedThrough: 1 });
        const r = await send(most - room, threadKey);
        got.push({ summary, len, room, outcome: r.outcome, calls: r.calls, chars: r.bodies[0]?.length, last: r.bodies[0]?.includes(`답${pairs - 1}\\n`) ?? false, told: r.bodies[0]?.includes("길이 때문에 이번 입력에서") ?? false });
      }
      // 짧은 말이 많은 대화 — 글자만 재면 이력 상한에 다 들어가지만 메시지 틀까지 더하면 요청 전체 상한을 넘는다.
      writeFileSync(path.join(home, "settings.json"), JSON.stringify({ models: { limits: { "codex:gpt-fake": { maxInputChars: 210_000 } } } }));
      const short: unknown[] = [];
      for (const paste of [1_000, 60_000, 100_000, 120_000]) {
        const threadKey = `dashboard:afc-cap-short-${paste}`;
        for (let i = 0; i < (paste === 1_000 ? 200 : 300); i++) M.appendApiTurn({ channel: "cli", threadKey, claudeSessionId: threadKey, userContent: `질문${i}\n` + "가".repeat(95), assistantContent: `답${i}\n` + "나".repeat(95) });
        const r = await send(paste, threadKey);
        short.push({ paste, outcome: r.outcome, calls: r.calls, chars: r.bodies[0]?.length, first: r.bodies[0]?.includes("질문0\\n") ?? false, last: r.bodies[0]?.includes(paste === 1_000 ? "답199\\n" : "답299\\n") ?? false, told: r.bodies[0]?.includes("길이 때문에 이번 입력에서") ?? false });
      }
      print({ got, short, edge });
      return;
    }
    case "input-cap-tools": {
      // 첫 요청은 들어갔는데 도구 결과가 쌓여 요청 전체 상한을 넘는다 — 이력을 줄여 끝까지 답하고, 다 빼도 넘을 때만 이유를 말한다.
      const home = subHome({ models: { limits: { [`codex:${CODEX_MODEL}`]: { maxInputChars: 300_000 } } } });
      const { initStore } = await import("../../store/sessions.js");
      const M = await import("../../store/memory.js");
      const { getEventBus } = await import("../../core/eventbus.js");
      initStore();
      let trims = 0;
      getEventBus().subscribe((e) => { if (e.type === "llm.history_trimmed") trims += 1; });
      const plain = path.join(home, "plain.txt"), small = path.join(home, "small.txt"), quotes = path.join(home, "quotes.txt");
      writeFileSync(plain, ("도".repeat(99) + "\n").repeat(120));
      writeFileSync(small, ("도".repeat(99) + "\n").repeat(30));
      writeFileSync(quotes, "\"".repeat(11_000));
      const got: unknown[] = [];
      // [이름, 붙인 글, 쌍 수, 이력 글자, 도구가 읽는 파일, 도구 횟수]
      for (const [name, paste, pairs, ch, file, steps] of [
        ["한 번", 205_000, 15, "가", plain, 1], ["쌓임", 180_000, 15, "가", plain, 3], ["따옴표 이력", 190_000, 5, "\"", plain, 1],
        ["따옴표 결과", 100_000, 0, "가", quotes, 8], ["다 빼도 넘침", 215_000, 15, "가", plain, 3], ["작은 결과 여럿", 205_000, 15, "가", small, 3],
      ] as const) {
        const threadKey = `dashboard:afc-tools-${got.length}`;
        for (let i = 0; i < pairs; i++) M.appendApiTurn({ channel: "cli", threadKey, claudeSessionId: threadKey, userContent: `질문${i}\n` + ch.repeat(2_000), assistantContent: `답${i}\n` + ch.repeat(2_000) });
        trims = 0;
        // `cat` 은 Windows 도구 셸(cmd)에 없다 — 두 OS 에서 같은 명령으로 읽는다.
        const readFile = nodeCommand(`process.stdout.write(require("fs").readFileSync(${JSON.stringify(file)}))`);
        const r = await runCodex((n) => n <= steps
          ? streamResponse([...fnCall("Bash", { command: readFile }, `c${n}`), completed(`r${n}`)])
          : streamResponse([textDelta("끝까지 답함"), completed(`r${n}`)]), { text: "로".repeat(paste), threadKey, cwd: home });
        const last = r.bodies.at(-1) ?? "", input = (JSON.parse(last) as { input: Array<{ type: string; role?: string }> }).input;
        // 부를 때마다 바로 다음 요청에 그 호출의 결과가 실제 내용으로 실렸나 — 읽기 실패 글도 개수로는 맞아 보인다(옛 결과는 뒤에서 줄 수 있어 마지막 본문으로 보지 않는다).
        const wanted = file === quotes ? '\\"'.repeat(1_000) : "도".repeat(99);
        got.push({ name, outcome: r.outcome, text: r.text.slice(0, 300), calls: r.calls, max: Math.max(...r.bodies.map((b) => b.length)), trims,
          kept: (r.bodies[0]?.match(/질문\d+\\n/g) ?? []).length - (last.match(/질문\d+\\n/g) ?? []).length, prev: last.includes(`답${pairs - 1}\\n`), told: last.includes("길이 때문에 이번 입력에서"),
          read: r.bodies.slice(1).every((b, k) => (JSON.parse(b) as { input: Array<{ call_id?: string; output?: unknown }> }).input.some((it) => it.call_id === `c${k + 1}` && JSON.stringify(it.output ?? "").includes(wanted))), asked: input.filter((it) => JSON.stringify(it).includes("로".repeat(1_000))).length, outs: input.filter((it) => it.type === "function_call_output").length, items: r.items.length });
      }
      print({ got });
      return;
    }
    case "swallow-redacts": {
      // 부작용 뒤 일반 실패는 삼켜 부분 보고를 지키되(partial-report-survives-cut), 백엔드 원문의 비밀은 가린다.
      const r = await runCodex((n) =>
        n === 1
          ? streamResponse([...sideEffectCall("c1"), completed("r1")])
          // 가짜 비밀은 실행 중에 잇는다 — 소스에 시크릿 모양이 있으면 공개 싱크의 시크릿 스캔이 멈춘다(그 스캔은 진짜를 막는 게이트다).
          : new Response(JSON.stringify({ error: { message: "bad", echo: ["sk", "regrSecret1234567890abcdef"].join("-") } }), { status: 400 }),
      );
      print({ ...r, bodies: undefined, items: undefined, leaked: (r.display ?? r.text).includes("sk-regrSecret"), redacted: (r.display ?? r.text).includes("[REDACTED]"), rawHasSecret: r.rawMessage?.includes("sk-regrSecret") });
      return;
    }

    // ── facade 경유 — 도구 실행 뒤 계정 축 실패 ─────────────────────────────────
    case "facade-429":
    case "facade-401": {
      pinModelForTest("codex:gpt-fake");
      const events: string[] = [];
      const { getEventBus } = await import("../../core/eventbus.js");
      let toolStarts = 0;
      getEventBus().subscribe((ev) => {
        if (ev.type === "llm.turn_done" || ev.type === "llm.turn_error") events.push(ev.type);
        if (ev.type === "llm.activity" && ev.payload.kind === "tool" && ev.payload.phase !== "end") toolStarts++;
      });
      let calls = 0;
      (globalThis as unknown as { fetch: unknown }).fetch = fakeNetwork(async () => {
        calls += 1;
        if (calls === 1) return streamResponse([...sideEffectCall("c1"), completed("r1")]);
        return scenario === "facade-429"
          ? new Response(JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", resets_in_seconds: 3600 } }), { status: 429 })
          : new Response(JSON.stringify({ error: { code: "invalid_api_key", message: "bad token" } }), { status: 401 });
      });
      const { initStore } = await import("../../store/sessions.js");
      const { registerAuthProvider } = await import("../../core/llm-runtime/auth-registry.js");
      initStore();
      registerAuthProvider({ provider: "codex", getAccessToken: async () => "regression-fake-token" });
      const rt = await import("../../core/llm-runtime/index.js");
      let outcome: string;
      let text: string;
      let failure: ReturnType<typeof failed> | undefined;
      try {
        const out = await rt.runRegionA({ text: "메모 남기고 확인해줘", channel: "cli", threadKey: `regr:afc-${scenario}` } as never);
        outcome = "returned";
        text = out.text;
      } catch (e) {
        outcome = "threw";
        text = e instanceof Error ? e.message : String(e);
        failure = failed(e);
      }
      print({ outcome, text: text.slice(0, 300), ...failure, calls, toolStarts, events, cooldowns: rt.listActiveCooldowns().map((c) => c.key) });
      return;
    }
    default:
      print({ outcome: "unknown-scenario", scenario });
  }
};

void main().then(
  () => process.exit(0),
  (e: unknown) => {
    print({ outcome: "harness-error", text: String(e instanceof Error ? e.stack : e).slice(0, 500) });
    process.exit(1);
  },
);
