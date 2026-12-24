/** `executor-display` 의 자식 — 외부 실행기의 사용량·등록 상태·안내가 화면에 어떻게 보이나(설계 검증 7 의 화면 몫). */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { check, done, events, home, mock, rt, run, serviceStops, settings, sleep, use, wire, writeMockPlugin } from "./_executor-harness.js";
import { translate } from "../../core/i18n.js";

const APP = fileURLToPath(new URL("../../../", import.meta.url));
const EX = "regr-exec";
writeMockPlugin(EX);
await wire(EX);
const solo = [rt.parseModelSpecList("ex:m1")];
const usage = { inputTokens: 100, outputTokens: 20, cachedTokens: 60 };

// ── 사용량 — 실제 카드 함수 ───────────────────────────────────────────────────
{
  const read = (f: string): string => readFileSync(path.join(APP, f), "utf8");
  const fn = (source: string, name: string): string => {
    const start = source.indexOf(`      const ${name} =`);
    const end = source.indexOf("\n      };", start);
    if (start < 0 || end < 0) throw new Error(`missing function ${name}`);
    return source.slice(start, end + "\n      };".length);
  };
  const locale = JSON.parse(read("locales/ko.json")) as Record<string, string>;
  const tokens = read("packages/dashboard/js/token-delta.js");
  const ui = runInNewContext(`${fn(tokens, "usageSummary")}\n${fn(tokens, "costLine")}\n${fn(read("packages/dashboard/js/background-drawer.js"), "setJobUsage")}\n({setJobUsage,costLine})`, {
    fmtTokens: (n: number) => String(n),
    i18n: (key: string, args: Record<string, unknown> = {}) => locale[key]!.replace(/\{(\w+)\}/g, (_, k: string) => String(args[k])),
  }) as { setJobUsage: (e: unknown, u: unknown) => void; costLine: (sp: unknown, o?: unknown) => { text: string; title: string } | null };
  const render = (u: unknown) => { const e = { usageEl: { textContent: "", title: "", style: {} } }; ui.setJobUsage(e, u); return e.usageEl; };
  const W = await import("../../core/worker-jobs.js");
  const id = W.registerJob({ label: "j", task: "x", threadKey: "dashboard:d", channel: "dashboard", channelUserId: "u" });
  use(EX, mock({ send: async () => ({ ok: true, text: "t", usage }) }));
  await run({ text: "q", threadKey: `worker:${id}`, workerDepth: 1 }, { chain: solo });
  await sleep(20);
  const only = render(structuredClone(W.getJob(id)!.usage));
  check("7 잡 카드: 토큰을 보이고 호출 수는 «미확인»", only.textContent === "↓100 · 캐시 60% · ↑20" && only.title.includes("호출 수 미확인") && !/호출 \d+회/.test(only.title), only);
  const mixed = render({ ...W.getJob(id)!.usage, turns: 2, requests: 3, inputTokens: 400 });
  check("7 잡 카드: 아는 턴이 섞이면 «3회 이상» — 줄에는 회수를 적지 않는다", mixed.title.includes("3회 이상") && !mixed.textContent.includes("3회"), mixed);
  const builtin = render({ ...W.getJob(id)!.usage, requests: 3, requestsUnknownTurns: undefined });
  check("7 잡 카드: 내장 실행기의 표시는 그대로", builtin.textContent.includes("3회") && builtin.title.includes("API 호출 3회"), builtin);
  const spend = events.filter((e) => e.type === "llm.turn_done").at(-1)!.payload.spend;
  const line = ui.costLine(spend)!;
  check("7 턴 카드: 호출 수 미확인, 내장은 그대로", line.text === "↓100 · 캐시 60% · ↑20" && line.title.includes("호출 수 미확인") && ui.costLine({ input: 10, output: 1, requests: 2 })!.title.includes("API 호출 2회") && ui.costLine({ input: 10, output: 1, requests: 1 })!.title.startsWith("입력 10 토큰"), { line, spend });
}

// ── 등록 상태 — «인증됨» 이 아니다 ────────────────────────────────────────────
{
  const { collectModules } = await import("../../core/plugins/providers.js");
  const { renderProviders } = await import("../../core/entry/providers-command.js");
  const { signInGuideFor } = await import("../../core/llm-runtime/sign-in-guide.js");
  const card = async (): Promise<{ status?: string; key?: string; data: string }> => {
    const m = ((await collectModules()) as unknown as { providers: { id: string; status: string; summary?: { key?: string }; views: { data: unknown }[] }[] }).providers.find((p) => p.id === "llm-adapter.ex");
    return { ...(m !== undefined ? { status: m.status } : {}), ...(m?.summary?.key !== undefined ? { key: m.summary.key } : {}), data: JSON.stringify(m?.views[0]?.data) };
  };
  const on = await card();
  check("7 모듈 카드: 등록됨일 뿐 인증됨이라 하지 않는다", on.key === "modules.summary.executorRegistered" && !on.data.includes("authenticated") && on.data.includes('"registered":true'), on);
  const text = (authed: boolean): string => renderProviders([{ name: "ex", models: [], authed, external: true }], "", undefined);
  check("7 /providers: 등록됨 · 로그인 확인 안 함 / 꺼짐", text(true).includes(translate("srv.providers.executorRegistered")) && text(false).includes(translate("srv.providers.executorOff")) && !text(false).includes(translate("srv.providers.notSignedIn")), [text(true), text(false)]);
  use(EX, mock({ open: async () => ({ ok: false, reason: "auth", detail: "401 unauthorized", hint: "HINT-로그인" }) }));
  const auth = await run({ text: "q" }, { chain: solo });
  for (const s of serviceStops) await s.stop();
  const off = await card();
  const gone = await run({ text: "q" }, { chain: solo });
  check("7 꺼지면 카드가 «키 미설정» 이 아니라 플러그인 꺼짐", off.key === "modules.summary.executorOff" && off.status === "inactive", off);
  const guides = [auth, gone].map((r) => ({ msg: r.error!.message, guide: signInGuideFor(r.error!.message, r.error!.name) }));
  check("로그인·꺼짐 실패는 연결부의 문장 그대로 — `.env` 키 안내로 덮지 않는다", guides.every((g) => g.guide === undefined) && guides[0]!.msg.includes("HINT-로그인") && guides[1]!.msg === translate("srv.executor.notRunning", { name: "ex" }), guides);
}
{
  settings();
  const r = spawnSync(process.execPath, ["--import", "tsx", path.join(APP, "src/scripts/doctor.ts")], { cwd: APP, env: { ...process.env, TIGUCLAW_HOME: home }, encoding: "utf8", timeout: 120_000 });
  const out = `${r.stdout}${r.stderr}`;
  check("doctor: 외부 실행기는 «데몬에서 확인» — 인증 없음으로 세지 않는다", out.includes("checked by the daemon") && !out.includes("not available in the default pool") && !out.includes("No authenticated provider"), out.slice(-2500));

  // 처음 설치에서 «나중에 연결» 을 골랐다 — doctor 가 실패로 끝나면 연결하러 갈 대시보드가 열리지 않는다(onboard 가 여기서 멈춘다).
  const doctor = (provider: string): { fatal: boolean; out: string } => {
    const fresh = path.join(home, `fresh-${provider}`);
    mkdirSync(fresh, { recursive: true });
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC|CLAUDE|OPENAI|REGION_A|CODEX)/.test(k)));
    const d = spawnSync(process.execPath, ["--import", "tsx", path.join(APP, "src/scripts/doctor.ts")], { cwd: APP, env: { ...env, HOME: fresh, TIGUCLAW_HOME: fresh, TIGUCLAW_PROVIDER: provider }, encoding: "utf8", timeout: 120_000 });
    const text = `${d.stdout}${d.stderr}`;
    return { fatal: /not available in the default pool/.test(text), out: text };
  };
  const later = doctor("later");
  const none = doctor("anthropic");
  check("doctor: «나중에 연결» 을 고른 설치만 인증 없음이 실패가 아니라 할 일이다", !later.fatal && later.out.includes("connect an account under Plugins") && none.fatal && !none.out.includes("under Plugins in the dashboard"), [later.out.slice(-1200), none.out.slice(-1200)]);
}
done();
