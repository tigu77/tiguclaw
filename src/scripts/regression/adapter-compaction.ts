import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { assert, assertIsolated, loadPluginModule, spawnWithin, type RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "adapter-compaction",
  guards: "모델별 압축 상속·실제 직렬화 경계·요청과 턴 뒤 미요약량·도구 복원 독립",
  run: async () => {
    assertIsolated();
    const { getPaths } = await import("../../core/paths.js");
    const { compactionSettings: settings, readCompaction } = await import("../../core/settings.js");
    const { turnCompaction, compactHistoryAfterTurn, compactThreadHistory, turnItemsReplayChars, turnSize } = await import("../../core/llm-runtime/adapters/openai-codex-oauth-history.js");
    const { boundedClient, openAiModelForTurn } = await import("../../core/llm-runtime/adapters/openai-agents-sdk.js");
    const { upsertThreadSummary } = await import("../../store/thread-summaries.js");
    const { initStore } = await import("../../store/sessions.js");
    const { appendTranscript, indexCodexTurn } = await import("../../store/memory.js");
    initStore();
    const file = getPaths().settings;
    const prev = existsSync(file) ? readFileSync(file) : null;
    const model = "unlisted:q4";
    const replay = turnItemsReplayChars();
    const a = { adapter: "openai", key: `local-a:${model}` };
    const b = { adapter: "openai", key: `local-b:${model}` };
    const policy = (id: string) => turnCompaction("openai", id, model, "agent:regr-compact");
    const routes = await loadPluginModule<{ handleCompaction: (ctx: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-settings.js");
    const bodies: string[][] = [[], []];
    const servers = bodies.map(log => createServer(async (req, res) => {
      if (req.url === "/compaction-settings") return routes.handleCompaction({ req, res });
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) raw += part;
      log.push(raw);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "done" } }], usage: { prompt_tokens: Math.ceil(raw.length / 1.4), completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } } }));
    }));
    try {
      writeFileSync(file, JSON.stringify({ models: { providers: { local: { adapter: "openai", baseURL: "http://127.0.0.1:1", apiKeyEnv: null } }, limits: { [a.key]: { maxInputChars: 12000, adjacent: true } } } }));
      const original = readFileSync(file,"utf8");
      let rejected = 0;
      for (const [adapter,key] of [["codex","google:test"], ["openai","anthropic:test"], ["codex","local:test"]]) {
        try { settings({ adapter, key, compactWindowTokens: 2000, keepPercent: null }); }
        catch { rejected++; }
      }
      if (rejected !== 3 || readFileSync(file,"utf8") !== original) throw Error("provider mismatch modified settings");
      const auto = policy("other");
      settings({ ...a, key: "", compactWindowTokens: 8192, keepPercent: 60 });
      const override = settings({ ...a, compactWindowTokens: null, keepPercent: 30 });
      settings({ ...b, compactWindowTokens: 32768, keepPercent: null });
      const small = policy("local-a"), large = policy("local-b");
      const cx = turnCompaction("codex", "codex", model, "agent:regr-compact");
      const urls = await Promise.all(servers.map(async server => {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const addr = server.address();
        if (!addr || typeof addr === "string") throw Error("fixture address");
        return `http://127.0.0.1:${addr.port}/v1`;
      }));
      const send = (i: number, p: typeof small, content: string) => boundedClient("fixture", urls[i]!, p.check).chat.completions.create({ model, messages: [{ role: "system", content: "do not repeat" }, { role: "user", content }], tools: [{ type: "function", function: { name: "lookup", description: "schema".repeat(40) } }] });
      await Promise.all([send(0, small, "A"), send(1, large, "B".repeat(18000))]);
      const error = await send(0, small, "x".repeat(small.ceiling! - 20)).then(() => "", e => String(e));
      const results = [
        assert("공급자·콜론 ID·상속·Claude와 별도·기본 호환", override.window.source === "adapter" && override.keep.source === "model" && small.budget.ratio === 0.3 && large.budget.ratio === 0.6 && auto.capFor() === 200000 && cx.ceiling === undefined && cx.budget.ratio === 0.6, override),
        assert("8K/32K 동시 송신 · 도구를 더한 초과 요청은 서버까지 가지 않음", small.ceiling === 10895 && large.ceiling === 43581 && small.capFor() === 6537 && large.capFor() === 26148 && bodies.every(log => log.length === 1) && bodies[1]![0]!.length > 18000 && error.includes("not sent"), [small.ceiling, large.ceiling, error]),
      ];
      for (const postTurn of [false, true]) {
        const left: number[] = [];
        for (const keepPercent of [30, 60]) {
          settings({ ...a, compactWindowTokens: null, keepPercent });
          const p = policy("local-a");
          // 요청 때 접는 것은 파생 스레드뿐이다 — 사용자의 대화는 답한 뒤에 접는다(2026-12-25).
          const threadKey = `${postTurn ? "" : "agent:"}regr-compact-${postTurn}-${keepPercent}`;
          const channel = "http-bridge" as const;
          const sid = threadKey + "-sid";
          indexCodexTurn({ channel, threadKey, claudeSessionId: sid });
          const seed = () => { for (let i = 0; i < 80; i++) appendTranscript({ claudeSessionId: sid, role: i % 2 ? "assistant" : "user", content: (i === 0 ? "decision-A" : i === 78 ? "correction-B" : i === 79 ? "lookup done #42" : `msg-${i}`).padEnd(100,"."), ts: 1700000000000 + i * 1000 }); };
          let calls = 0, input = 0;
          const capFor = p.withFixed(200, 0);
          const args = { threadKey, channel, provider: "local-a", adapter: "openai",
            budget: { ...p.budget, capChars: capFor(), instructionsChars: 100, promptChars: 100 }, capFor,
            summarize: async (text: string) => { calls++; input += text.length; return (text.includes("decision-A") ? "decision-A" : "other").padEnd(90, "."); } };
          const start = Date.now();
          if (postTurn) await compactThreadHistory(args);
          seed();
          if (postTurn) {
            const job = compactHistoryAfterTurn(threadKey);
            if (!job) throw Error("missing post turn");
            await job;
          }
          const r = await compactThreadHistory(args);
          const remain = r.allTurns.filter(t => t.id > r.watermark);
          const chars = remain.reduce((n,t) => n + turnSize(t), 0);
          left.push(chars);
          const high = 6737 - 100 - 100 - 1347 - 673;
          const goal = Math.floor((high + (postTurn ? 100 : 0)) * keepPercent / 100);
          const before = calls;
          appendTranscript({ claudeSessionId: sid, role: "user", content: "next", ts: 1700000090000 });
          const next = await compactThreadHistory(args);
          const text = next.summary + next.allTurns.filter(t => t.id > next.watermark).map(t => t.content).join("");
          const response = await send(0, p, text);
          const cached = response.usage?.prompt_tokens_details?.cached_tokens ?? 0;
          const total = Math.ceil((input + 90 * calls) / 1.4) + response.usage!.prompt_tokens + response.usage!.completion_tokens;
          results.push(assert("요약 포함 모의 총량과 후속 턴", text.endsWith("next") && bodies[0]!.at(-1)!.includes("next") && total === (keepPercent === 60 ? 6359 : 6553) && calls === (keepPercent === 30 ? 2 : 1) && cached === 0 && next.allTurns.at(-1)?.content === "next", [total, cached]));
          console.log("[compact-fixture]", JSON.stringify({ total, cached, postTurn, keepPercent, high, goal, chars, calls, input, elapsed: Date.now() - start, usage: response.usage }));
          results.push(assert(`post=${postTurn} ${keepPercent}% 잔량·다음 턴·수정/근거 보존`, before > 0 && calls === before && next.watermark === r.watermark && Math.abs(chars - goal) <= 250 && text.includes("decision-A") && text.includes("correction-B") && text.split("lookup done #42").length === 2 && response.choices[0]?.message.content === "done", [chars, goal, calls, text.slice(0, 20)]));
        }
        results.push(assert("30%가 60%보다 더 접고 복원량은 유지", left[0]! < left[1]! && turnItemsReplayChars() === replay, left));
      }
      settings({ ...a, compactWindowTokens: 32768, keepPercent: null });
      const limited = policy("local-a");
      settings({ ...a, compactWindowTokens: 1, keepPercent: null });
      const tiny = await send(0, policy("local-a"), "minimum").then(() => "", e => String(e));
      const back = settings({ ...a, compactWindowTokens: null, keepPercent: null });
      results.push(assert("상한·과소창·모델 전환·해제·인접 보존", limited.ceiling === 12000 && tiny.includes("not sent") && bodies[0]!.length === 5 && back.keep.source === "adapter" && policy("local-a").ceiling === small.ceiling && small.budget.ratio === 0.3 && JSON.parse(readFileSync(file,"utf8")).models.limits[a.key].adjacent, [limited.ceiling, tiny, back]));
      const reserved = policy("local-a");
      reserved.check(10895);
      const cfg = file + ".defaults";
      writeFileSync(cfg, JSON.stringify({ models: { compaction: { codex: { keepPercent: 37 } } } }));
      const deployed = readCompaction("codex", "codex:fixture", undefined, cfg);
      unlinkSync(cfg);
      results.push(assert("배포 기본·필수 7K 수용·복원량 보존", deployed.keep.value === 37 && reserved.withFixed(7000, 0)() >= 7000 && replay === 90000, [deployed, replay]));
      const sdkSrc = readFileSync("src/core/llm-runtime/adapters/openai-agents-sdk.ts", "utf8");
      const assignment = sdkSrc.match(/const modelArg = (injectedModel .*?);/)?.[1];
      if (!assignment) throw Error("missing SDK call site");
      const wire: Awaited<ReturnType<typeof openAiModelForTurn>> = await vm.runInNewContext(`(async () => ${assignment})()`, {
        injectedModel: undefined, conn: { apiKey: "fixture", baseURL: urls[0] }, model, policy: small, openAiModelForTurn,
      });
      if (typeof wire === "string") throw Error("missing client");
      const { withTrace, setTracingDisabled } = await import("@openai/agents");
      setTracingDisabled(true);
      const oversized = await withTrace("fixture", () => wire.getResponse({ input: "x".repeat(12000), modelSettings: {}, tools: [], handoffs: [], outputType: "text", tracing: false })).then(() => "", e => String(e));
      results.push(assert("SDK 실제 모델이 초과 전송 거절", oversized.includes("not sent") && bodies[0]!.length === 5, oversized));
      results.push(assert("도구가 남은 여유를 넘으면 이력 예산도 줄어든다", reserved.withFixed(100, 6000)() === 4639, reserved.withFixed(100, 6000)()));
      settings({ adapter: "codex", key: `codex:${model}`, compactWindowTokens: 8192, keepPercent: 30 });
      const codex = turnCompaction("codex", "codex", model, "agent:regr-compact");
      results.push(assert("Codex 모델 지정 · OpenAI 기본과 독립", codex.capFor() === small.capFor() && codex.budget.ratio === .3 && policy("other").budget.ratio === .6, codex.budget));
      const responses = await openAiModelForTurn(model, "fixture", undefined, small);
      if (typeof responses === "string") throw Error("missing Responses client");
      const blocked = await withTrace("fixture", () => responses.getResponse({ input: "x".repeat(12000), modelSettings: {}, tools: [], handoffs: [], outputType: "text", tracing: false })).then(() => "", e => String(e));
      results.push(assert("Responses 과소창도 직렬화 후 무전송", blocked.includes("not sent"), blocked));
      const longKey = "regr-large-summary";
      upsertThreadSummary({ threadKey: longKey, summary: "A".repeat(29999) + "Z", compactedThrough: 1 });
      const sizes: number[] = [];
      const shrink = (postTurn = false) => compactThreadHistory({ postTurn, channel: "http-bridge", threadKey: longKey, adapter: "openai", provider: "local-a",
        budget: { ...small.budget, instructionsChars: 100, promptChars: 100, capChars: small.capFor() },
        summarize: async (text: string) => { sizes.push(text.length); small.check(text.length); return text.slice(-1).repeat(100); } });
      const partial = await shrink();
      const smaller = await shrink(true);
      results.push(assert("기존 큰 요약을 조각으로 줄이고 끝까지 유지", partial.summary.endsWith("Z") && sizes.length >= 5 && smaller.summary.length < 1307 && smaller.summary.includes("Z"), sizes));
      const js = readFileSync("packages/dashboard/js/view-models.js", "utf8");
      const row = js.slice(js.indexOf("const buildCompactionRow ="), js.indexOf("const buildMemoryCapRow ="));
      for (const lang of ["ko", "en"]) {
        const dict = JSON.parse(readFileSync(`locales/${lang}.json`, "utf8"));
        const els: Array<{ value: string; textContent: string; onclick(): Promise<void> }> = [];
        const context = {
          document: { createElement: () => { const el = { value: "", textContent: "", onclick: async () => {}, appendChild() {} }; els.push(el); return el; } },
          i18n: (key: string) => dict[key],
          fetch: (path: string, init: RequestInit) => {
            if (path !== "/api/compaction-settings") throw Error(path);
            return fetch(new URL("/compaction-settings", urls[0]), init);
          },
        };
        vm.runInNewContext(`${row}\nbuildCompactionRow();`, context);
        els[3]!.value = "openai";
        els[6]!.value = a.key;
        await els[7]!.onclick();
        const status = els.at(-1)!;
        const inherited = status.textContent.includes(lang === "ko" ? "어댑터" : "Adapter");
        els[10]!.value = "35";
        await els[11]!.onclick();
        const saved = policy("local-a").budget.ratio === .35 && status.textContent.includes("35%") && status.textContent.includes(lang === "ko" ? "모델" : "Model");
        els[10]!.value = "";
        await els[11]!.onclick();
        const restored = status.textContent.includes("60%");
        els[6]!.value = b.key;
        (els[6] as unknown as { oninput(): void }).oninput();
        results.push(assert("서버 전환 직후 저장 비활성·표시 제거", !status.textContent && (els[11] as unknown as { disabled: boolean }).disabled, status.textContent));
        results.push(assert(`${lang} VM→HTTP 설정 및 상속 해제`, inherited && saved && restored && policy("local-a").budget.ratio === .6, status.textContent));
      }
      const child = await spawnWithin(90000, "compact-wire", ["--import", "tsx", fileURLToPath(new URL("./_adapter-compaction-child.ts", import.meta.url))], {
        stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TIGUCLAW_REGRESSION_NO_LIVE_MODEL: "1" },
      });
      results.push(assert("실제 Codex 응답·OpenAI 폴백·저장·두 번째 턴 도구 1회", child.code === 0 && !child.timedOut && child.out.includes("fixture-wire-ok"), child.err.slice(-1800)));
      return results;
    } finally {
      for (const server of servers) { server.close(); server.closeAllConnections(); }
      if (prev) writeFileSync(file, prev); else if (existsSync(file)) unlinkSync(file);
    }
  },
};
