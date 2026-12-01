/**
 * 회귀: **조작 표시 색 설정** (2026-11-30, 정태님 «플러그인에 색설정도 넣자» — 설계 `docs/decisions/2026-11-30-computer-use-yield-to-human.md` §18).
 *
 * 판정(실제 화면·창·입력 0):
 *  - 설정: 매니페스트 `enum` 칸이 코어 판독을 통과하고 값 목록 = 플러그인 색 목록 · 기본 주황 · 라벨(ko·en) · 코어 저장이 목록 밖 값을 거절하고
 *    지우면(기본 복귀) 주황 · 손으로 고친 잘못된 파일 값은 주황으로 읽힌다.
 *  - 설정 → 표시: 실제 플러그인 `do`(가짜 배선)가 기동하는 도우미에 그 색이 간다 · 잘못된 값·설정 없음은 주황 · 색과 무관하게 대기·중지 단추·잠금 그대로.
 *  - 도우미: 주황이면 색 env 가 빈 값(내장값 — 지금과 바이트 같은 그림) · 맥 판독 조각(`RGB_JS`)의 엄격 판독 · 맥 단추/고리·빛 조각을 **화면 밖 비트맵**에
 *    설정 색으로 그리면 그 색 · 글자는 흰색 그대로 · Windows 원문(같은 판독식 · 단추·고리·빛이 그 색 · 실행 0 — 인계).
 *  - 대비: 주황 밖 색은 흰 글씨 대비 4.5:1 이상(WCAG AA).
 */
import { execFile } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, loadPluginModule, skip, type Assertion, type RegressionCheck } from "./_framework.js";

type Rec = Record<string, unknown>;
type Rgb = readonly [number, number, number];
type Color = { name: string; tint: Rgb; glow: Rgb };
interface IndicatorModule {
  GLOW: { rgb: Rgb };
  INDICATOR_COLORS: Record<string, { tint: Rgb; glow: Rgb }>;
  DEFAULT_INDICATOR_COLOR: string;
  indicatorColorOf: (v: unknown) => Color;
  indicatorColorEnv: (c?: Color) => { TIGUCLAW_INDICATOR_TINT: string; TIGUCLAW_INDICATOR_GLOW: string };
  newIndicator: (backend: Rec, opts: { stopDir: string; idleMs?: number }) => Rec;
}
interface MacModule { RGB_JS: string; PILL_JS: string; GLOW_JS: string; INDICATOR_SCRIPT: string }
interface WinModule { INDICATOR_CS: string }
type Content = { content: Array<Rec> };
type Handler = { handler: (args: Rec, extra: Rec) => Promise<Content> };

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PLUGIN_DIR = path.join(REPO, "plugins/computer-use");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const textOf = (r: Content): string => r.content.filter((c) => c["type"] === "text").map((c) => String(c["text"])).join("\n");
const lum = (c: Rgb): number => {
  const ch = (v: number): number => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
};
const contrastWithWhite = (c: Rgb): number => 1.05 / (lum(c) + 0.05);
/** 맥 단추는 알파 0.9 — 가장 밝은 배경(흰색) 위에 합성한 픽셀(가장 불리한 경우). */
const overWhite = (c: Rgb, a = 0.9): Rgb => [a * c[0] + (1 - a) * 255, a * c[1] + (1 - a) * 255, a * c[2] + (1 - a) * 255];
const jxa = (src: string): Promise<{ err: string | null; so: string }> =>
  new Promise((resolve) =>
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", src], { timeout: 8000, env: { ...process.env, TIGUCLAW_DRY: "1" } }, (e, so) =>
      resolve({ err: e === null ? null : String(e).slice(0, 160), so: String(so) })),
  );

export const check: RegressionCheck = {
  name: "computer-use-indicator-color",
  guards:
    "조작 표시 색을 바꿀 길이 없던 것 — 그리고 색 설정이 잘못된 값으로 표시를 깨거나(빈 색·범위 밖), 기본(주황)의 기존 그림을 바꾸거나, " +
    "단추 글자를 읽기 어렵게 하거나, 색과 함께 대기·중지 동작이 달라지는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const ind = await loadPluginModule<IndicatorModule>("../../../plugins/computer-use/src/indicator.ts");
    const mac = await loadPluginModule<MacModule>("../../../plugins/computer-use/src/mac.ts");
    const win = await loadPluginModule<WinModule>("../../../plugins/computer-use/src/win.ts");
    const names = Object.keys(ind.INDICATOR_COLORS);

    // ── C1 매니페스트·라벨 — 기존 설정 관례(`tiguclaw.settings` enum) ───────────────────────────
    const settingsM = (await import("../../core/plugins/settings.js")) as unknown as {
      readSettingsSpec: (raw: unknown) => { specs: Array<Rec & { key: string }>; problems: string[] };
      writePluginSetting: (plugin: string, specs: readonly unknown[], key: string, value: unknown) => { ok: boolean; error?: string };
      effectiveSettings: (plugin: string, specs: readonly unknown[]) => Rec;
    };
    const pkg = JSON.parse(readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8")) as { tiguclaw: { settings?: unknown } };
    const sv = settingsM.readSettingsSpec(pkg.tiguclaw.settings);
    const spec = sv.specs.find((s) => s.key === "indicatorColor");
    const ko = JSON.parse(readFileSync(path.join(PLUGIN_DIR, "web/locales/ko.json"), "utf8")) as Record<string, string>;
    const en = JSON.parse(readFileSync(path.join(PLUGIN_DIR, "web/locales/en.json"), "utf8")) as Record<string, string>;
    const vals = (spec?.["values"] as string[] | undefined) ?? [];
    out.push(assert(
      "C1 매니페스트: `indicatorColor` enum 칸이 코어 판독을 문제 없이 통과 · 값 목록 = 플러그인 색 목록 · 기본 = 주황 · 라벨 ko·en(칸 + 값마다)",
      sv.problems.length === 0 && spec !== undefined && spec["type"] === "enum" && spec["default"] === ind.DEFAULT_INDICATOR_COLOR && ind.DEFAULT_INDICATOR_COLOR === "orange" &&
        vals.length === names.length && names.every((n) => vals.includes(n)) &&
        [ko, en].every((c) => typeof c["settings.indicatorColor"] === "string" && names.every((n) => typeof c[`settings.indicatorColor.${n}`] === "string")) &&
        (ko["settings.indicatorColor.orange"] ?? "").includes("기본") && /default/i.test(en["settings.indicatorColor.orange"] ?? ""),
      { problems: sv.problems, spec, names },
    ));

    // ── C2 저장·검증·기본 복귀 — 코어 쓰기 문(대시보드 «set-setting» 이 부르는 것) ─────────────────────
    {
      const specs = sv.specs;
      const P = "computer-use";
      const read = (): unknown => settingsM.effectiveSettings(P, specs)["indicatorColor"];
      const before = read();
      const wBlue = settingsM.writePluginSetting(P, specs, "indicatorColor", "blue");
      const afterBlue = read();
      const bad = ["#0066cc", "Blue", "magenta", "", "orange ", "__proto__", 3].map((v) => settingsM.writePluginSetting(P, specs, "indicatorColor", v).ok);
      const afterBad = read();
      const wReset = settingsM.writePluginSetting(P, specs, "indicatorColor", undefined);
      const afterReset = read();
      // 손으로 고친 파일(목록 밖 값) — 코어가 기본으로 읽는다.
      const { getPaths } = (await import("../../core/paths.js")) as { getPaths: () => { home: string } };
      const file = path.join(getPaths().home, "plugins", P, "settings.json");
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify({ indicatorColor: "rgb(1,2,3)" }));
      const afterHand = read();
      await fs.rm(file, { force: true });
      out.push(assert(
        "★C2 설정 저장: 설정 전 = 주황 · «파랑» 저장 → 파랑 · 목록 밖 값(#hex·대소문자·없는 이름·빈 값·공백·`__proto__`·숫자)은 전부 거절(값 그대로) · 지우면 주황으로 복귀 · 손으로 고친 잘못된 파일 값도 주황",
        before === "orange" && wBlue.ok && afterBlue === "blue" && bad.every((ok) => !ok) && afterBad === "blue" && wReset.ok && afterReset === "orange" && afterHand === "orange",
        { before, wBlue, afterBlue, bad, afterBad, wReset, afterReset, afterHand },
      ));
    }

    // ── C3 판정 한 곳 · 도우미에 가는 값 ─────────────────────────────────────────────────────
    {
      const odd = [undefined, null, "", "ORANGE", "chartreuse", "__proto__", "constructor", "toString", 7, { name: "blue" }].map((v) => ind.indicatorColorOf(v).name);
      const blue = ind.indicatorColorOf("blue");
      const envO = ind.indicatorColorEnv(ind.indicatorColorOf("orange"));
      const envU = ind.indicatorColorEnv(undefined);
      const envB = ind.indicatorColorEnv(blue);
      out.push(assert(
        "★C3 `indicatorColorOf`: 모르는 값(없음·빈·대소문자·없는 이름·프로토타입 이름·숫자·객체)은 전부 주황 · 주황/없음이면 도우미 색 env 가 빈 값(내장값 — 지금과 같은 그림) · 다른 색은 `r,g,b` 두 줄",
        odd.every((n) => n === "orange") && envO.TIGUCLAW_INDICATOR_TINT === "" && envO.TIGUCLAW_INDICATOR_GLOW === "" && envU.TIGUCLAW_INDICATOR_TINT === "" &&
          envB.TIGUCLAW_INDICATOR_TINT === "0,102,204" && envB.TIGUCLAW_INDICATOR_GLOW === "64,156,255",
        { odd, envO, envB },
      ));
      const orange = ind.INDICATOR_COLORS["orange"]!;
      const low = names.filter((n) => n !== "orange" && Math.min(contrastWithWhite(ind.INDICATOR_COLORS[n]!.tint), contrastWithWhite(overWhite(ind.INDICATOR_COLORS[n]!.tint))) < 4.5);
      out.push(assert(
        "★C3 대비·기본 보존: 주황 = 기존 값 그대로(단추·고리 255,140,0 · 빛 = GLOW.rgb) · 다른 색은 흰 글씨 대비 4.5:1 이상(WCAG AA) — 불투명 단추(Windows)와 " +
          "맥 알파 0.9 단추를 흰 배경에 합성한 픽셀(가장 불리한 경우) 둘 다",
        orange.tint.join(",") === "255,140,0" && orange.glow.join(",") === ind.GLOW.rgb.join(",") && low.length === 0,
        { low, ratios: Object.fromEntries(names.map((n) => [n, [Number(contrastWithWhite(ind.INDICATOR_COLORS[n]!.tint).toFixed(2)), Number(contrastWithWhite(overWhite(ind.INDICATOR_COLORS[n]!.tint)).toFixed(2))]])) },
      ));
    }

    // ── C4 설정 → 표시: 실제 `do` 가 띄우는 도우미에 그 색 · 대기·중지 보존 ──────────────────────────
    {
      const idx = await loadPluginModule<{ default: new (w?: Rec) => { startService(b?: unknown, h?: Rec): Promise<void>; stop(): Promise<void>; getMcpServer(h?: Rec): { instance: { _registeredTools: Record<string, Handler> } } | undefined } }>("../../../plugins/computer-use/src/index.ts");
      const ctl = await loadPluginModule<{ newDesktop: () => Rec }>("../../../plugins/computer-use/src/control.ts");
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cu-color-"));
      const stopDir = await fs.mkdtemp(path.join(os.tmpdir(), "cu-color-stop-"));
      const run = async (settings: Rec | undefined, opts: { stop?: boolean } = {}) => {
        const starts: Array<Rec & { onStop: (v: string) => void; onPill?: (p: Rec | null, r: string) => void; onReady?: (p: Rec | null) => void }> = [];
        const requests: string[] = [];
        const backend = {
          request: async (_f: string, req: string) => { requests.push(req); const cur = starts[starts.length - 1]; setImmediate(() => cur?.onPill?.({ x: 5000, y: 5000, w: 140, h: 20 }, req)); },
          start(s: (typeof starts)[number]) {
            starts.push(s);
            setImmediate(() => s.onReady?.({ x: 5000, y: 5000, w: 100, h: 20 }));
            let close: () => void = () => {};
            const closed = new Promise<void>((r) => { close = r; });
            return { stop: () => close(), closed };
          },
        };
        const indicator = ind.newIndicator(backend, { stopDir, idleMs: 60_000 });
        let using = true;
        const posts: Rec[][] = [];
        const w: Rec = {
          platform: "darwin", desktop: ctl.newDesktop(), indicator, yieldTiming: { recheckMs: 40 },
          observe: {
            preflight: async () => ({ ok: true, screens: [{ x: 0, y: 0, w: 1920, h: 1080, scale: 1 }] }),
            capture: async (_t: Rec, o: string) => { await fs.writeFile(o, "stub"); return { ok: true, bytes: 10, longEdge: 1600, path: o, deliveredPx: { w: 1600, h: 900 } }; },
          },
          control: {
            controlPreflight: () => Promise.resolve({ ok: true }),
            idleSeconds: () => Promise.resolve(using ? 0 : 99),
            frontWindow: () => Promise.resolve("stub-front"),
            post: (events: Rec[]) => { posts.push(events); return Promise.resolve({ ok: true, fired: events.length, stdout: "" }); },
          },
        };
        const plugin = new idx.default(w);
        await plugin.startService(undefined, { dataDir, locale: "ko", log: () => {}, on: () => () => {} });
        const host: Rec = { dataDir, locale: "ko", log: () => {}, turn: { threadKey: "t1", channel: "dashboard", target: null }, on: () => () => {}, turnSession: () => null, ...(settings !== undefined ? { settings } : {}) };
        const t = plugin.getMcpServer(host)!.instance._registeredTools;
        const look = await t["look"]!.handler({}, { signal: new AbortController().signal });
        const fid = /화면 id[^0-9a-f]*([0-9a-f]{8})/.exec(textOf(look))?.[1] ?? "";
        const p = t["do"]!.handler({ frameId: fid, steps: [{ t: "keydown", key: "a" }, { t: "keyup", key: "a" }] }, { signal: new AbortController().signal });
        const end = Date.now() + 3000;
        while (Date.now() < end && !requests.some((r) => r.includes(":wait:"))) await sleep(5);
        const waited = requests.some((r) => r.includes(":wait:"));
        if (opts.stop === true) starts[starts.length - 1]?.onStop("button");
        else using = false;
        const r = (await Promise.race([p, sleep(3000).then(() => null)])) ?? { content: [{ type: "text", text: "안 끝남" }] };
        const again = opts.stop === true ? await t["do"]!.handler({ frameId: fid, steps: [{ t: "keydown", key: "a" }, { t: "keyup", key: "a" }] }, { signal: new AbortController().signal }) : undefined;
        await plugin.stop();
        const color = starts[0]?.["color"] as Color | undefined;
        return { color: color?.name, tint: color?.tint.join(","), waited, text: textOf(r), again: again === undefined ? "" : textOf(again), mains: posts.filter((e) => !e.every((x) => x["t"] === "keyup" || x["t"] === "mouseup")).length };
      };
      const blue = await run({ indicatorColor: "blue" });
      const purpleStop = await run({ indicatorColor: "purple" }, { stop: true });
      const badVal = await run({ indicatorColor: "#ff00ff" });
      const none = await run(undefined);
      out.push(assert(
        "★C4 설정 → 표시: 설정 «파랑» 이면 `do` 가 띄우는 도우미에 파랑(0,102,204)이 가고 · 사람이 쓰면 그대로 대기 모드 요청 → 손 떼면 입력 0 재관찰 · " +
          "잘못된 값(#ff00ff)·설정 없음은 주황",
        blue.color === "blue" && blue.tint === "0,102,204" && blue.waited && blue.text.includes("입력을 하나도 보내지 않았습니다") && blue.mains === 0 &&
          badVal.color === "orange" && none.color === "orange",
        { blue, badVal: badVal.color, none: none.color },
      ));
      // 대기 중 설정을 바꾼 뒤 도우미가 죽어 되살리면 — 되살린 표시는 **바뀐 색**(설정은 쓸 때마다 읽는다 · 색 설정 R1-4).
      const relive = await (async () => {
        let cur = "blue";
        let using = true;
        const starts: Array<Rec & { onReady?: (p: Rec | null) => void; onPill?: (p: Rec | null, r: string) => void; onGone: (w: string) => void }> = [];
        const requests: string[] = [];
        const backend = {
          request: async (_f: string, req: string) => { requests.push(req); const c = starts[starts.length - 1]; setImmediate(() => c?.onPill?.({ x: 5000, y: 5000, w: 140, h: 20 }, req)); },
          start(o: (typeof starts)[number]) {
            starts.push(o);
            setImmediate(() => o.onReady?.({ x: 5000, y: 5000, w: 100, h: 20 }));
            let close: () => void = () => {};
            const closed = new Promise<void>((r) => { close = r; });
            return { stop: () => close(), closed };
          },
        };
        const indicator = ind.newIndicator(backend, { stopDir, idleMs: 60_000 });
        const w: Rec = {
          platform: "darwin", desktop: ctl.newDesktop(), indicator, yieldTiming: { recheckMs: 40 },
          observe: {
            preflight: async () => ({ ok: true, screens: [{ x: 0, y: 0, w: 1920, h: 1080, scale: 1 }] }),
            capture: async (_t: Rec, o: string) => { await fs.writeFile(o, "stub"); return { ok: true, bytes: 10, longEdge: 1600, path: o, deliveredPx: { w: 1600, h: 900 } }; },
          },
          control: {
            controlPreflight: () => Promise.resolve({ ok: true }),
            idleSeconds: () => Promise.resolve(using ? 0 : 99),
            frontWindow: () => Promise.resolve("stub-front"),
            post: (events: Rec[]) => Promise.resolve({ ok: true, fired: events.length, stdout: "" }),
          },
        };
        const plugin = new idx.default(w);
        await plugin.startService(undefined, { dataDir, locale: "ko", log: () => {}, on: () => () => {} });
        const host: Rec = { dataDir, locale: "ko", log: () => {}, turn: { threadKey: "t1", channel: "dashboard", target: null }, on: () => () => {}, turnSession: () => null, get settings() { return { indicatorColor: cur }; } };
        const t = plugin.getMcpServer(host)!.instance._registeredTools;
        const fid = /화면 id[^0-9a-f]*([0-9a-f]{8})/.exec(textOf(await t["look"]!.handler({}, { signal: new AbortController().signal })))?.[1] ?? "";
        const p = t["do"]!.handler({ frameId: fid, steps: [{ t: "keydown", key: "a" }, { t: "keyup", key: "a" }] }, { signal: new AbortController().signal });
        const end = Date.now() + 3000;
        while (Date.now() < end && !requests.some((r) => r.includes(":wait:"))) await sleep(5);
        cur = "purple";
        starts[0]?.onGone("합성 종료");
        const end2 = Date.now() + 3000;
        while (Date.now() < end2 && requests.filter((r) => r.includes(":wait:")).length < 2) await sleep(5);
        using = false;
        const r = (await Promise.race([p, sleep(3000).then(() => null)])) ?? { content: [{ type: "text", text: "안 끝남" }] };
        await plugin.stop();
        return { colors: starts.map((x) => (x["color"] as Color | undefined)?.name), text: textOf(r) };
      })();
      out.push(assert(
        "★C4 대기 중 설정을 «보라» 로 바꾼 뒤 도우미가 죽어 되살리면 → 되살린 표시는 보라(첫 표시는 파랑) · 대기 이어 감 · 손 떼면 입력 0 재관찰",
        JSON.stringify(relive.colors) === JSON.stringify(["blue", "purple"]) && relive.text.includes("입력을 하나도 보내지 않았습니다"),
        relive,
      ));
      out.push(assert(
        "★C4 색과 무관하게 중지 보존: «보라» 에서 대기 중 중지 단추 → 중지 머리 · 다음 호출 «다시 시도하지 말고» 거절 · 입력 0",
        purpleStop.color === "purple" && purpleStop.waited && purpleStop.text.includes("중지 요청이 감지되어") && purpleStop.again.includes("다시 시도하지 말고") && purpleStop.mains === 0,
        purpleStop,
      ));
    }

    // ── C7 전 구간: 코어 저장(대시보드가 부르는 문) → 실제 호스트(`createPluginHost` · 설정 파일) → 실제 배선(`wirePlugin` 번들 뿌리) → 등록부 → `do` → 도우미 기동 인자 ──
    {
      const { wirePlugin } = (await import("../../core/plugins/wire.js")) as unknown as { wirePlugin: (lp: Rec, deps: Rec) => Promise<{ dispose: () => Promise<void> }> };
      const { getRegisteredMcpServers } = (await import("../../core/mcp-registry.js")) as unknown as { getRegisteredMcpServers: (c: Rec) => Record<string, { instance: { _registeredTools: Record<string, Handler> } }> };
      const { appRoot } = (await import("../../core/paths.js")) as { appRoot: () => string };
      const idx = await loadPluginModule<{ default: new (w?: Rec) => { startService(b?: unknown, h?: Rec): Promise<void>; stop(): Promise<void>; getMcpServer(h?: Rec): unknown } }>("../../../plugins/computer-use/src/index.ts");
      const ctl = await loadPluginModule<{ newDesktop: () => Rec }>("../../../plugins/computer-use/src/control.ts");
      const stopDir = await fs.mkdtemp(path.join(os.tmpdir(), "cu-color-e2e-"));
      const colors: string[] = [];
      const backend = {
        request: async () => undefined,
        start(o: Rec & { onReady?: (p: Rec | null) => void }) {
          colors.push(((o["color"] as Color | undefined)?.name) ?? "(없음)");
          setImmediate(() => o.onReady?.({ x: 5000, y: 5000, w: 100, h: 20 }));
          let close: () => void = () => {};
          const closed = new Promise<void>((r) => { close = r; });
          return { stop: () => close(), closed };
        },
      };
      const indicator = ind.newIndicator(backend, { stopDir, idleMs: 60_000 });
      const w: Rec = {
        platform: "darwin", desktop: ctl.newDesktop(), indicator,
        observe: {
          preflight: async () => ({ ok: true, screens: [{ x: 0, y: 0, w: 1920, h: 1080, scale: 1 }] }),
          capture: async (_t: Rec, o: string) => { await fs.writeFile(o, "stub"); return { ok: true, bytes: 10, longEdge: 1600, path: o, deliveredPx: { w: 1600, h: 900 } }; },
        },
        control: {
          controlPreflight: () => Promise.resolve({ ok: true }),
          idleSeconds: () => Promise.resolve(99),
          frontWindow: () => Promise.resolve("stub-front"),
          post: (events: Rec[]) => Promise.resolve({ ok: true, fired: events.length, stdout: "" }),
        },
      };
      const plugin = new idx.default(w);
      const manifest = JSON.parse(readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8")) as { tiguclaw: Rec };
      const bus = { publish: () => undefined, subscribe: () => () => undefined, history: () => [] };
      // ★검사가 끝나면 등록을 되돌린다(`dispose`) — 같은 프로세스의 다른 검사가 이 등록을 보지 않게.
      const wired = await wirePlugin({ manifest: { ...manifest.tiguclaw, kind: [] }, pluginDir: path.join(appRoot(), "plugins", "computer-use"), capabilities: [], instance: { getMcpServer: (h: Rec) => plugin.getMcpServer(h) } }, { bus, channels: [], serviceStops: [] });
      const specs = settingsM.readSettingsSpec(manifest.tiguclaw["settings"]).specs;
      const doOnce = async (): Promise<void> => {
        const t = getRegisteredMcpServers({ threadKey: "t-e2e", channel: "dashboard", target: null })["computer-use"]!.instance._registeredTools;
        const look = await t["look"]!.handler({}, { signal: new AbortController().signal });
        const fid = /화면 id[^0-9a-f]*([0-9a-f]{8})/.exec(textOf(look))?.[1] ?? "";
        await t["do"]!.handler({ frameId: fid, steps: [{ t: "wait", ms: 1 }] }, { signal: new AbortController().signal });
        // 다음 기동을 보려면 지금 표시를 내린다(이미 떠 있는 표시는 그대로 — 색은 다음 기동부터).
        const cur = (indicator as Rec)["current"] as { stop: () => void } | null;
        if (cur !== null) { (indicator as Rec)["current"] = null; cur.stop(); }
      };
      await doOnce();
      const w1 = settingsM.writePluginSetting("computer-use", specs, "indicatorColor", "teal");
      await doOnce();
      const w2 = settingsM.writePluginSetting("computer-use", specs, "indicatorColor", "teal!");
      await doOnce();
      const w3 = settingsM.writePluginSetting("computer-use", specs, "indicatorColor", undefined);
      await doOnce();
      await plugin.stop();
      await wired.dispose();
      out.push(assert(
        "★C7 전 구간(격리 홈 · 가짜 화면): 설정 전 주황 → 코어 저장 «청록» 뒤 다음 `do` 의 도우미 = 청록 · 잘못된 저장(«teal!») 거절 → 청록 유지 · 지움(기본 복귀) → 주황",
        JSON.stringify(colors) === JSON.stringify(["orange", "teal", "teal", "orange"]) && w1.ok && !w2.ok && w3.ok,
        { colors, w1: w1.ok, w2: w2.ok, w3: w3.ok },
      ));
    }

    // ── C5 맥 도우미 — 판독 조각 · 화면 밖 렌더링 · 스크립트 배선 ──────────────────────────────
    if (process.platform !== "darwin") {
      out.push(skip("C5 맥 도우미 색(판독 조각 실행·화면 밖 렌더링·빈 연습)", `platform=${process.platform} — osascript 는 macOS 것이다`));
    } else {
      const cases = ["0,102,204", "255,255,255", "0,0,0", "", " 0,1,2", "0,1,2 ", "256,0,0", "-1,0,0", "1.5,0,0", "1,2", "1,2,3,4", "0x10,0,0", "1000,0,0", "a,b,c"];
      const rj = await jxa(`${mac.RGB_JS}\nJSON.stringify(${JSON.stringify(cases)}.map(function(s){ return rgbOf(s); }));`);
      const got = ((): unknown[] | null => { try { return JSON.parse(rj.so) as unknown[]; } catch { return null; } })();
      out.push(assert(
        "★C5 맥 색 판독(`RGB_JS` 실행): 정확한 `r,g,b`(0~255)만 받고 빈 값·앞뒤 공백·256·음수·소수·개수 틀림·16진·네 자리·글자는 전부 null(→ 내장 주황)",
        rj.err === null && got !== null && JSON.stringify(got.slice(0, 3)) === JSON.stringify([[0, 102, 204], [255, 255, 255], [0, 0, 0]]) && got.slice(3).every((v) => v === null),
        rj.err ?? got,
      ));
      // 화면 밖 비트맵(창 0) — 단추 캡슐 가운데 색 · 빛 가장자리 색을 설정 색으로/없이.
      const render = async (tint: Rgb | null, glow: Rgb | null) => {
        const probe = [
          "ObjC.import('Foundation'); ObjC.import('AppKit'); ObjC.import('QuartzCore');",
          tint === null ? "" : `var CU_TINT = ${JSON.stringify(tint)};`,
          glow === null ? "" : `var CU_GLOW = ${JSON.stringify(glow)};`,
          mac.PILL_JS,
          mac.GLOW_JS,
          "function bmp(L, W, H){ var rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, W, H, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0); var g = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep); L.renderInContext(g.CGContext); g.flushGraphics; return rep; }",
          "function rgb(rep, x, y){ var c = rep.colorAtXY(x, y); return [Number(c.redComponent), Number(c.greenComponent), Number(c.blueComponent), Number(c.alphaComponent)]; }",
          "var P = $.CALayer.layer; P.setFrame($.NSMakeRect(0, 0, 136, 26)); pillInto(P, 26); var pr = bmp(P, 136, 26);",
          "var G = $.CALayer.layer; G.setFrame($.NSMakeRect(0, 0, 200, 140)); glowInto(G, 200, 140); var gr = bmp(G, 200, 140);",
          // 포인터 고리 — 제품 함수(`haloInto`) 그대로.
          "var H = $.CALayer.layer; H.setFrame($.NSMakeRect(0, 0, 36, 36)); haloInto(H, 18); var hr = bmp(H, 36, 36);",
          "JSON.stringify({pill: rgb(pr, 68, 13), glow: rgb(gr, 0, 70), halo: rgb(hr, 1, 18)});",
        ].join("\n");
        const r = await jxa(probe);
        try { return { err: r.err, v: JSON.parse(r.so) as { pill: number[]; glow: number[]; halo: number[] } }; } catch { return { err: r.err ?? r.so.slice(0, 120), v: null }; }
      };
      const near = (a: number[] | undefined, c: Rgb, tol = 0.03): boolean => a !== undefined && [0, 1, 2].every((i) => Math.abs((a[i] ?? -1) - c[i]! / 255) <= tol);
      const blue = ind.INDICATOR_COLORS["blue"]!;
      const rb = await render(blue.tint, blue.glow);
      const ro = await render(null, null);
      // 사전곱 알파가 아닌 값으로 나온다(NSBitmapImageRep 비사전곱) — 빛 가장자리는 알파 0.71 이라도 색 성분은 그 색.
      out.push(assert(
        "★C5 맥 조각을 화면 밖에 그리면: 설정 색(파랑)이면 중지 단추 가운데·포인터 고리 = 단추 색 · 빛 가장자리 = 빛 색 · 색 없으면 기존 주황(1.0·0.55·0 / GLOW.rgb) 그대로",
        rb.err === null && ro.err === null && rb.v !== null && ro.v !== null && near(rb.v.pill, blue.tint) && near(rb.v.halo, blue.tint) && near(rb.v.glow, blue.glow) &&
          Math.abs((ro.v.pill[0] ?? 0) - 1) < 0.02 && Math.abs((ro.v.pill[1] ?? 0) - 0.55) < 0.02 && (ro.v.pill[2] ?? 1) < 0.02 && near(ro.v.glow, ind.GLOW.rgb),
        { blue: rb, orange: ro },
      ));
      const s = mac.INDICATOR_SCRIPT;
      const iCu = s.indexOf("var CU_TINT = rgbOf(envStr('TIGUCLAW_INDICATOR_TINT')); var CU_GLOW = rgbOf(envStr('TIGUCLAW_INDICATOR_GLOW'));");
      const dry = await new Promise<{ err: string | null; so: string }>((resolve) =>
        execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", s], { env: { ...process.env, TIGUCLAW_DRY: "1", TIGUCLAW_INDICATOR_TINT: "0,102,204", TIGUCLAW_INDICATOR_GLOW: "nonsense" }, timeout: 8000 }, (e, so) =>
          resolve({ err: e === null ? null : String(e).slice(0, 160), so: String(so) })));
      const macSrc = readFileSync(path.join(PLUGIN_DIR, "src/mac.ts"), "utf8");
      out.push(assert(
        "C5 맥 도우미: 색 판독이 단추·빛 조각보다 먼저 · 글자 흰색 굵게 그대로 · 색 env 를 받은 빈 연습이 기동(창 0) · 기동부가 색 env 를 언제나 명시(`indicatorColorEnv`)",
        iCu > 0 && iCu < s.indexOf(mac.PILL_JS) && iCu < s.indexOf(mac.GLOW_JS) && s.includes("  haloInto(halo.contentView.layer, R);") && s.includes("label.setTextColor($.NSColor.whiteColor); label.setFont($.NSFont.boldSystemFontOfSize(13));") &&
          dry.err === null && /"ready":1/.test(dry.so) && /TIGUCLAW_INDICATOR_MOVE: o\.moveFile, \.\.\.indicatorColorEnv\(o\.color\) \}/.test(macSrc),
        { iCu, dry },
      ));
    }

    // ── C6 Windows 도우미 원문(실행 0 — 인계) ───────────────────────────────────────────────
    {
      const cs = win.INDICATOR_CS;
      const winSrc = readFileSync(path.join(PLUGIN_DIR, "src/win.ts"), "utf8");
      // C# 는 축자 문자열 `@"…\z"`(.NET 의 `$` 는 끝 줄바꿈 앞에서도 맞는다) — JS 의 `…$` 와 같은 뜻이다.
      const rx = /Regex\.Match\(s \?\? "", @"([^"]+)"\)/.exec(cs)?.[1];
      const jsRx = /\/(\^[^/]+)\$\//.exec(mac.RGB_JS)?.[1];
      const iGlowSet = cs.indexOf('int[] glowRgb = Rgb(Env("TIGUCLAW_INDICATOR_GLOW"));');
      out.push(assert(
        "C6 Windows 도우미(원문): 맥과 같은 판독식(정규식 동일 · 0~255) · 빛 색은 빈 연습 탐침보다 먼저 정해지고 세 채널에 대입 · 자가 점검은 색 env 를 명시(바깥 상속 없음) · 단추·고리(`tint`)가 설정 색, 없으면 255,140,0 · 글자 흰색 그대로 · 기동부가 색 env 명시",
        rx !== undefined && jsRx !== undefined && rx === `${jsRx}\\z` && /return \(r <= 255 && g <= 255 && b <= 255\) \? new int\[\] \{ r, g, b \} : null;/.test(cs) &&
          iGlowSet > 0 && iGlowSet < cs.indexOf('if (Env("TIGUCLAW_DRY") == "1")') &&
          cs.includes("if (glowRgb != null) { GLOW_R = glowRgb[0]; GLOW_G = glowRgb[1]; GLOW_B = glowRgb[2]; }") &&
          /runChild\(built\.exe, \[\], \{ TIGUCLAW_DRY: "1", \.\.\.indicatorColorEnv\(undefined\) \}\)/.test(winSrc) &&
          cs.includes('Color tint = tintRgb != null ? Color.FromArgb(tintRgb[0], tintRgb[1], tintRgb[2]) : Color.FromArgb(255, 140, 0);') &&
          cs.includes("Overlay.Kind.Label, tint, label") && cs.includes("Overlay.Kind.Halo, tint,") && cs.includes("Color.White") &&
          /TIGUCLAW_INDICATOR_MOVE: o\.moveFile, \.\.\.indicatorColorEnv\(o\.color\) \}/.test(winSrc),
        { rx, jsRx, iGlowSet },
      ));
    }
    return out;
  },
};

export default check;
