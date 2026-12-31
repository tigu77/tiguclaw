/**
 * 회귀: **Claude 자동 압축 창은 적은 모델에만, 같은 `settings` 객체로 넘어간다** (2026-11-28 정태님 «설정으로 빼서
 *  기본값은 꺼두고 테스트 가능하게»).
 *
 * 계약(설계 docs/decisions/2026-11-28-claude-compaction-window-design.md §4·§7):
 *  - `models.limits.<provider:model>.autoCompactWindow`(정수 100,000~1,000,000) 를 적었으면 그 값을 SDK
 *    `options.settings.autoCompactWindow` 로 싣는다.
 *  - 안 적었으면(2026-12-11 정태님 «기본 40만으로» · «공통 압축값도 데이터로 빼두자») provider `anthropic` 이고 알려진 창이
 *    1M 인 모델에만 공통값 `models.autoCompactWindow` — 정본은 배포 기본 데이터 `defaults/settings.json`(400,000), 홈·프로젝트
 *    settings.json 이 같은 키로 덮는다(`null` = 공통값 없음). 작은 창(haiku 200K)·창 모르는 표기·다른 provider·모델 미지정은
 *    `autoCompactWindow` 키 없음(압축을 끄는 게 아니다) — **공통값을 바꿔도 대상은 그대로**다.
 *  - 층: 홈 → 프로젝트 `.tiguclaw` → 레거시, 필드 단위로 뒤가 이긴다 · `null` = SDK 기본을 명시로 고름(공통값도 안 건다) ·
 *    잘못된 값 = 그 층 무시 + 경고 한 번.
 *  - 적은 키는 풀 표기 그대로 — 다른 모델·`[1m]` 표기엔 그 값이 번지지 않는다(그 표기가 1M 이면 기본만 걸린다).
 *  - «빠름»(`fastMode`)·늘 끄는 것(자동 기억·계정 커넥터, 2026-12-30)과 한 객체로 합친다 · `settingSources` 는 넘기지 않는다 · `maxInputChars` 로더는 이 필드를 안 본다.
 *  - 새 세션·resume·resume 실패 뒤 새 세션 모두 같은 값.
 * 등급: **실행** — 실제 설정 파일(임시 홈·임시 프로젝트) → 실제 로더 → 실제 `runClaude` → 가짜 SDK 가 받은 옵션. 모델 호출 0.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

type Opts = Record<string, unknown>;
/** 늘 끄는 것(2026-12-30) — Claude 자동 기억 · claude.ai 계정 커넥터. 압축 창·빠름과 상관없이 모든 턴의 같은 객체에 실린다. */
const ALWAYS_OFF = { autoMemoryEnabled: false, disableClaudeAiConnectors: true };
/** 압축 창도 빠름도 없는 턴 — 늘 끄는 것만 실린다. */
const noWindow = (o: Opts): boolean => JSON.stringify(o.settings) === JSON.stringify(ALWAYS_OFF);

export const check: RegressionCheck = {
  name: "claude-auto-compact-window",
  guards:
    "Claude 자동 압축 창 설정이 안 적은 모델·표기에 번지거나, 적어도 SDK 에 안 실리거나, «빠름» 과 서로 덮거나, " +
    "해제·오입력이 조용히 다른 값이 되거나, 입력 상한(maxInputChars)·파일 설정 격리를 건드리는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const { getPaths } = await import("../../core/paths.js");
    const { appDefaultSettingsPath, loadAutoCompactWindowCommon, loadModelAutoCompactWindows, loadModelInputLimits } = await import("../../core/settings.js");
    const { runClaude, withFakeClaudeQuery } = await import("../../core/llm-runtime/adapters/claude-agent-sdk.js");
    const { initStore, saveSession } = await import("../../store/sessions.js");
    initStore();

    const homeFile = getPaths().settings;
    const homeBefore = existsSync(homeFile) ? readFileSync(homeFile, "utf8") : undefined;
    const proj = mkdtempSync(path.join(tmpdir(), "tiguclaw-acw-"));
    const projFile = path.join(proj, ".tiguclaw", "settings.json");
    const legacyFile = path.join(proj, "settings.json");
    mkdirSync(path.dirname(projFile), { recursive: true });
    const writeLimits = (file: string, limits: Record<string, unknown> | undefined): void => {
      if (limits === undefined) {
        if (existsSync(file)) unlinkSync(file);
        return;
      }
      writeFileSync(file, JSON.stringify({ models: { limits } }));
    };
    /** settings.json 의 `models` 를 통째로 쓴다(공통값 `autoCompactWindow` 와 `limits` 를 함께). undefined = 파일 삭제. */
    const writeModels = (file: string, models: Record<string, unknown> | undefined): void => {
      if (models === undefined) {
        if (existsSync(file)) unlinkSync(file);
        return;
      }
      writeFileSync(file, JSON.stringify({ models }));
    };

    // 가짜 SDK — 받은 옵션을 모으고, `resume` 이 있고 failResume 이면 «세션 없음» 으로 죽는다(resume 폴백 경로).
    const seen: Opts[] = [];
    let failResume = false;
    /** resume 실패를 내기 **직전**에 한 번 부른다 — «진행 중인 턴에 설정을 바꿨다» 를 흉내 낸다. */
    let beforeResumeFail: (() => void) | undefined;
    const fake = ((args: { prompt: unknown; options?: Opts }) => {
      const o = args.options ?? {};
      seen.push(o);
      const it = typeof args.prompt === "string" ? undefined : (args.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      return (async function* () {
        if (it !== undefined) await it.next();
        if (failResume && o.resume !== undefined) {
          beforeResumeFail?.();
          beforeResumeFail = undefined;
          throw new Error("claude-agent-sdk error: process exited with code 1");
        }
        yield { type: "system", subtype: "init", session_id: "sess-acw", model: "claude-opus-5-5" };
        yield { type: "result", subtype: "success", is_error: false, result: "ok", num_turns: 1, session_id: "sess-acw", modelUsage: {}, usage: { input_tokens: 1, output_tokens: 1 } };
      })();
    }) as never;

    const warns: string[] = [];
    const logs: string[] = [];
    const prevWarn = console.warn;
    const prevLog = console.log;
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "regression-fake-key";
    const stamp = Date.now();
    let n = 0;
    /** 한 턴을 돌리고 그 턴이 SDK 에 넘긴 옵션들(재시도 포함)을 돌려준다. */
    /** 직전 `turn()` 한 번 동안 찍힌 적용 로그 줄. */
    let turnLogs: string[] = [];
    /** **모든 턴**의 로그 불변식 위반 — 그 턴 첫 SDK 호출에 창이 실렸으면 그 값·키 로그 정확히 1줄, 아니면 0줄(재시도는 턴 하나로 센다). */
    const logViolations: string[] = [];
    let turnsChecked = 0;
    const turn = async (input: Record<string, unknown>, threadKey?: string): Promise<Opts[]> => {
      const from = seen.length;
      const logFrom = logs.length;
      const tk = threadKey ?? `regr:acw:${stamp}:${(n += 1)}`;
      const r = (await runClaude({ text: "q", threadKey: tk, channel: "cli", cwd: proj, ...input } as never)) as {
        sessionId?: string; model?: string | null; systemPromptHash?: string;
      };
      // resume 은 facade(`runRegionA`)가 저장한 세션으로 열린다 — 같은 저장을 여기서 한다(llm-runtime/index.ts saveSession 호출과 같은 값).
      if (r.sessionId !== undefined) {
        saveSession({ channel: "cli", threadKey: tk, claudeSessionId: r.sessionId, model: r.model ?? null, systemPromptHash: r.systemPromptHash ?? null });
      }
      turnLogs = logs.slice(logFrom).filter((l) => l.includes("autoCompactWindow="));
      const sent = (seen[from]?.settings as { autoCompactWindow?: number } | undefined)?.autoCompactWindow;
      const key = `${String(input.provider ?? "anthropic")}:${String(input.model)}`;
      // 줄 전체 일치(다른 스레드 키 접미 차단). 출처는 둘 중 하나 — 적은 값이면 키, 공통값이면 «models.autoCompactWindow».
      const ok = sent === undefined
        ? turnLogs.length === 0
        : turnLogs.length === 1 && (
          turnLogs[0] === `[claude] autoCompactWindow=${sent} (models.limits.${key}) thread=${tk}` ||
          turnLogs[0] === `[claude] autoCompactWindow=${sent} (models.autoCompactWindow; models.limits.${key} unset) thread=${tk}`
        );
      turnsChecked += 1;
      if (!ok) logViolations.push(`${tk}: sent=${String(sent)} logs=${turnLogs.length}`);
      return seen.slice(from);
    };
    const settingsOf = (o: Opts | undefined): string => (o === undefined ? "<호출 없음>" : "settings" in o ? JSON.stringify(o.settings) : "<없음>");
    const OPUS = "anthropic:claude-opus-5-5";
    let runErr = "";
    try {
      console.warn = (...a: unknown[]) => { warns.push(a.map(String).join(" ")); };
      console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
      await withFakeClaudeQuery(fake, async () => {
        // ① 미지정 — 어떤 층에도 없으면 Anthropic 1M 모델만 기본 400,000 · 파일 설정 로딩은 계속 꺼져 있다.
        writeLimits(homeFile, undefined);
        writeLimits(projFile, undefined);
        const isDefaultLog = (ls: string[], key: string, v = 400_000): boolean =>
          ls.length === 1 && ls[0]!.includes(`autoCompactWindow=${v} (models.autoCompactWindow; models.limits.${key} unset)`);
        // ⓪ 정본 = 배포 기본 데이터 — 파일의 공통값이 400,000 이고, 사용자 층이 없을 때 로더가 그 값을 낸다.
        let shipped: unknown;
        try { shipped = (JSON.parse(readFileSync(appDefaultSettingsPath(), "utf8")) as { models?: { autoCompactWindow?: unknown } }).models?.autoCompactWindow; } catch (e) { shipped = String(e).slice(0, 120); }
        const commonNoUser = loadAutoCompactWindowCommon(proj);
        out.push(assert(
          "★★공통 압축 창의 정본은 배포 기본 데이터(`defaults/settings.json` `models.autoCompactWindow` = 400000)이고, 사용자 설정이 없으면 로더가 그 값을 낸다",
          shipped === 400_000 && commonNoUser === 400_000,
          `데이터=${JSON.stringify(shipped)} 로더=${String(commonNoUser)}`,
        ));
        const dflt = await turn({ model: "claude-opus-5-5" });
        const dfltLogs = turnLogs;
        const dfltFast = await turn({ model: "claude-opus-5-5", speed: "fast" });
        const dfltSonnet = await turn({ model: "claude-sonnet-5" });
        const dfltSonnetLogs = turnLogs;
        out.push(assert(
          "★★미지정 Anthropic 1M 모델(Opus 5.5·Sonnet 5)은 기본 `settings.autoCompactWindow=400000` · «빠름» 과 한 객체 · `settingSources` 없음 · 로그는 출처 공통값 한 줄",
          JSON.stringify(dflt[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 400_000 }) &&
            JSON.stringify(dfltFast[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, fastMode: true, autoCompactWindow: 400_000 }) &&
            JSON.stringify(dfltSonnet[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 400_000 }) &&
            !("settingSources" in (dflt[0] ?? {})) &&
            isDefaultLog(dfltLogs, OPUS) && isDefaultLog(dfltSonnetLogs, "anthropic:claude-sonnet-5"),
          `opus=${settingsOf(dflt[0])} fast=${settingsOf(dfltFast[0])} sonnet=${settingsOf(dfltSonnet[0])} log=${dfltLogs[0] ?? "<없음>"}`,
        ));
        // 기본이 걸리면 안 되는 곳 — 작은 창(haiku 200K) · 창을 모르는 별칭 · 다른 provider · 모델 미지정.
        let noDefaultLogs = 0;
        const haiku = await turn({ model: "claude-haiku-4-5" });
        noDefaultLogs += turnLogs.length;
        const alias = await turn({ model: "opus" });
        noDefaultLogs += turnLogs.length;
        const foreign = await turn({ model: "claude-opus-5-5", provider: "my-claude" });
        noDefaultLogs += turnLogs.length;
        const unnamed = await turn({});
        noDefaultLogs += turnLogs.length;
        out.push(assert(
          "★★기본은 작은 창을 키우지 않고 다른 공급자에 번지지 않는다 — haiku(200K)·창 모르는 별칭·다른 provider·모델 미지정은 압축 창 없음·로그 없음",
          [haiku, alias, foreign, unnamed].every((c) => c.length === 1 && noWindow(c[0]!)) && noDefaultLogs === 0,
          `haiku=${settingsOf(haiku[0])} opus별칭=${settingsOf(alias[0])} my-claude=${settingsOf(foreign[0])} 미지정=${settingsOf(unnamed[0])} logs=${noDefaultLogs}`,
        ));

        // ② 켜기 — 홈에 적은 모델에만 그 값. 같은 객체에 «빠름» 이 같이 실린다. 입력 상한 로더는 그대로.
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: 400_000, maxInputChars: 123_456 }, "anthropic:claude-sonnet-5": { maxInputChars: 7 } });
        const on = await turn({ model: "claude-opus-5-5" });
        const onLogs = turnLogs;
        const onFast = await turn({ model: "claude-opus-5-5", speed: "fast" });
        const onFastLogs = turnLogs;
        const oneLine = (ls: string[], v: number, key: string): boolean =>
          ls.length === 1 && ls[0]!.includes(`autoCompactWindow=${v} (models.limits.${key})`);
        const limits = loadModelInputLimits();
        out.push(assert(
          "★★켜기: 적은 모델의 턴은 `settings.autoCompactWindow` 를 그 값으로 싣는다 · 적용 로그는 **그 턴에 정확히 한 줄**(실은 값·키)",
          JSON.stringify(on[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 400_000 }) &&
            oneLine(onLogs, 400_000, OPUS) && oneLine(onFastLogs, 400_000, OPUS) &&
            !("settingSources" in (on[0] ?? {})),
          `settings=${settingsOf(on[0])} logs=${onLogs.length}/${onFastLogs.length} ${onLogs[0] ?? "<없음>"}`,
        ));
        out.push(assert(
          "★★«빠름» 과 같은 `settings` 객체에 합쳐진다 — 한쪽이 다른 쪽을 덮지 않는다",
          JSON.stringify(onFast[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, fastMode: true, autoCompactWindow: 400_000 }),
          `settings=${settingsOf(onFast[0])}`,
        ));
        out.push(assert(
          "★입력 상한(`maxInputChars`) 로더는 그대로 — 압축 창 필드를 읽지 않고, 압축 창만 적은 모델은 상한 맵에 생기지 않는다",
          limits.get(OPUS) === 123_456 && limits.get("anthropic:claude-sonnet-5") === 7 && limits.size === 2,
          JSON.stringify([...limits]),
        ));

        // ③ 명시하지 않은 대상 — 적은 값(45만)이 다른 표기로 번지지 않는다. 1M 표기는 기본(40만, 출처 공통값)만 받는다.
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: 450_000, maxInputChars: 123_456 } });
        const other = await turn({ model: "claude-sonnet-5" });
        const otherLogs = turnLogs;
        const oneM = await turn({ model: "claude-opus-5-5[1m]" });
        const oneMLogs = turnLogs;
        let unappliedLogs = 0;
        const noModel = await turn({});
        unappliedLogs += turnLogs.length;
        const otherProv = await turn({ model: "claude-opus-5-5", provider: "my-claude" });
        unappliedLogs += turnLogs.length;
        out.push(assert(
          "★★적은 키와 표기가 다르면 그 값이 안 걸린다 — 다른 모델·`[1m]` 은 기본 400,000(출처 공통값) · 모델 미지정·다른 provider 이름은 없음(별칭 정규화 없음)",
          [other, oneM].every((c) => c.length === 1 && JSON.stringify(c[0]!.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 400_000 })) &&
            isDefaultLog(otherLogs, "anthropic:claude-sonnet-5") && isDefaultLog(oneMLogs, "anthropic:claude-opus-5-5[1m]") &&
            [noModel, otherProv].every((c) => c.length === 1 && noWindow(c[0]!)) && unappliedLogs === 0,
          `sonnet=${settingsOf(other[0])} [1m]=${settingsOf(oneM[0])} 미지정=${settingsOf(noModel[0])} my-claude=${settingsOf(otherProv[0])}`,
        ));
        // ③-b 반대 방향 — 그 표기를 **정확히** 적으면 걸린다: 다른 provider 에만 · `[1m]` 표기 · 별칭 표기. provider 까지 비교한다.
        writeLimits(homeFile, {
          "my-claude:claude-opus-5-5": { autoCompactWindow: 500_000 },
          "anthropic:claude-opus-5-5[1m]": { autoCompactWindow: 600_000 },
          "anthropic:opus": { autoCompactWindow: 700_000 },
        });
        const provOnly = await turn({ model: "claude-opus-5-5", provider: "my-claude" });
        const provOnlyLogs = turnLogs;
        const provBase = await turn({ model: "claude-opus-5-5" });
        const provBaseLogs = turnLogs;
        const oneMExact = await turn({ model: "claude-opus-5-5[1m]" });
        const aliasExact = await turn({ model: "opus" });
        out.push(assert(
          "★★정확히 적은 표기에만 걸린다 — 다른 provider 이름에만 적으면 그 provider 만(anthropic 쪽은 기본 400,000) · `[1m]`·별칭도 그 표기 그대로 적으면 적용",
          JSON.stringify(provOnly[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 500_000 }) &&
            JSON.stringify(provBase[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 400_000 }) &&
            oneLine(provOnlyLogs, 500_000, "my-claude:claude-opus-5-5") && isDefaultLog(provBaseLogs, OPUS) &&
            JSON.stringify(oneMExact[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 600_000 }) &&
            JSON.stringify(aliasExact[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 700_000 }),
          `my-claude=${settingsOf(provOnly[0])} anthropic=${settingsOf(provBase[0])} [1m]=${settingsOf(oneMExact[0])} opus=${settingsOf(aliasExact[0])}`,
        ));
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: 400_000, maxInputChars: 123_456 } });

        // ④ 새 세션 → resume → resume 실패 뒤 새 세션 — 셋 다 같은 값.
        const tk = `regr:acw:${stamp}:resume`;
        const first = await turn({ model: "claude-opus-5-5" }, tk);
        const resumed = await turn({ model: "claude-opus-5-5" }, tk);
        failResume = true;
        // 턴 진행 중(첫 SDK 호출 뒤·재시도 전)에 설정이 바뀐다 → 같은 턴 재시도는 **옛 값**, 같은 스레드 다음 턴은 **새 값**.
        beforeResumeFail = () => writeLimits(homeFile, { [OPUS]: { autoCompactWindow: 250_000, maxInputChars: 123_456 } });
        const fallback = await turn({ model: "claude-opus-5-5", speed: "fast" }, tk);
        const fallbackLogs = turnLogs;
        failResume = false;
        const nextTurn = await turn({ model: "claude-opus-5-5" }, tk);
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: 400_000, maxInputChars: 123_456 } });
        const want = JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 400_000 });
        const wantFast = JSON.stringify({ ...ALWAYS_OFF, fastMode: true, autoCompactWindow: 400_000 });
        out.push(assert(
          "★★새 세션·resume·resume 실패 뒤 **같은 턴의 두 번째 호출**(새 세션) 모두 같은 압축 창 — 재시도는 resume 만 빼고 «빠름»·창을 보존, `settingSources` 없음",
          first.length === 1 && first[0]!.resume === undefined && JSON.stringify(first[0]!.settings) === want &&
            resumed.length === 1 && resumed[0]!.resume === "sess-acw" && JSON.stringify(resumed[0]!.settings) === want &&
            fallback.length === 2 && fallback[0]!.resume === "sess-acw" && fallback[1]!.resume === undefined &&
            JSON.stringify(fallback[0]!.settings) === wantFast && JSON.stringify(fallback[1]!.settings) === wantFast &&
            fallback.every((o) => !("settingSources" in o)) && oneLine(fallbackLogs, 400_000, OPUS),
          `first=${settingsOf(first[0])}/${String(first[0]?.resume)} resumed=${settingsOf(resumed[0])}/${String(resumed[0]?.resume)} ` +
            `fallback=${fallback.map((o) => `${settingsOf(o)}/${String(o.resume)}`).join(",")} logs=${fallbackLogs.length}`,
        ));
        out.push(assert(
          "★★적용 시점: 진행 중인 턴에 설정을 바꾸면 그 턴의 재시도는 옛 값을 유지하고, 같은 스레드의 **다음 턴**이 새 값을 싣는다(턴 시작에 한 번 읽는다)",
          fallback.length === 2 && JSON.stringify(fallback[1]!.settings) === wantFast &&
            nextTurn.length === 1 && nextTurn[0]!.resume === "sess-acw" &&
            JSON.stringify(nextTurn[0]!.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 250_000 }),
          `재시도=${settingsOf(fallback[1])} 다음턴=${settingsOf(nextTurn[0])}/${String(nextTurn[0]?.resume)}`,
        ));

        // ⑤ 프로젝트 층 — 필드 없으면 상속 · 값이면 덮음 · null 이면 해제 · 잘못된 값이면 앞 층 유지 + 경고 한 번.
        //  ★홈 값은 기본(400,000)과 **다른 숫자**(350,000)로 둔다 — 같으면 상속을 잃고 기본으로 떨어져도 숫자가 같아 통과한다.
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: 350_000, maxInputChars: 123_456 } });
        writeLimits(projFile, { [OPUS]: { maxInputChars: 5 } });
        const inherit = await turn({ model: "claude-opus-5-5" });
        writeLimits(projFile, { [OPUS]: { autoCompactWindow: 300_000 } });
        const override = await turn({ model: "claude-opus-5-5" });
        // 세 층에 서로 다른 유효값 — 맨 뒤(레거시 flat)가 이긴다. 그다음 레거시를 지우면 프로젝트 값으로 돌아온다.
        writeLimits(legacyFile, { [OPUS]: { autoCompactWindow: 200_000 } });
        const legacyWins = await turn({ model: "claude-opus-5-5" });
        writeLimits(legacyFile, undefined);
        writeLimits(projFile, { [OPUS]: { autoCompactWindow: null } });
        const cleared = await turn({ model: "claude-opus-5-5" });
        const clearedLogs = turnLogs.length;
        writeLimits(projFile, { [OPUS]: { autoCompactWindow: 50_000 } });
        warns.length = 0;
        const bad1 = await turn({ model: "claude-opus-5-5" });
        const bad2 = await turn({ model: "claude-opus-5-5" });
        const badWarns = warns.filter((w) => w.includes("autoCompactWindow=50000"));
        // 대조 — 홈이 `null`(SDK 기본 선택)이면 프로젝트 오입력 뒤에도 그 선택이 남는다(기본 400,000 으로 떨어지지 않는다).
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: null, maxInputChars: 123_456 } });
        const badOverNull = await turn({ model: "claude-opus-5-5" });
        const badOverNullLogs = turnLogs.length;
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: 350_000, maxInputChars: 123_456 } });
        out.push(assert(
          "★프로젝트 층: 필드가 없으면 홈 값을 물려받고, 값을 적으면 그 값이 이긴다 · 세 층(홈 35만·프로젝트 3십만·레거시 2십만)이면 레거시",
          JSON.stringify(inherit[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 350_000 }) &&
            JSON.stringify(override[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 300_000 }) &&
            JSON.stringify(legacyWins[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 200_000 }),
          `상속=${settingsOf(inherit[0])} 덮음=${settingsOf(override[0])} 세층=${settingsOf(legacyWins[0])}`,
        ));
        out.push(assert(
          "★★`null` = SDK 기본을 명시로 고름 — 홈에 켜 둔 값을 그 프로젝트에서 지우고, 1M 모델이어도 기본 400,000 을 싣지 않는다(압축 창 없음)",
          cleared.length === 1 && noWindow(cleared[0]!) && clearedLogs === 0,
          `해제=${settingsOf(cleared[0])} logs=${clearedLogs}`,
        ));
        out.push(assert(
          "★★잘못된 값은 해제도 기본도 아니다 — 앞 층(홈 350,000) 값이 남고, 홈이 `null` 이면 SDK 기본(압축 창 없음)이 남는다 · 경고는 같은 값에 한 번만(매 턴 소음 금지)",
          JSON.stringify(bad1[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 350_000 }) &&
            JSON.stringify(bad2[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 350_000 }) && badWarns.length === 1 &&
            badOverNull.length === 1 && noWindow(badOverNull[0]!) && badOverNullLogs === 0,
          `bad1=${settingsOf(bad1[0])} bad2=${settingsOf(bad2[0])} warns=${badWarns.length} 홈null+오입력=${settingsOf(badOverNull[0])}`,
        ));

        // ⑥ 되돌리기 — 홈에서 필드를 지우면 다음 턴부터 기본(400,000, 출처 공통값)으로 돌아온다 · 홈에 `null` 이면 SDK 기본.
        writeLimits(projFile, undefined);
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: 300_000, maxInputChars: 123_456 } });
        const set300 = await turn({ model: "claude-opus-5-5" });
        writeLimits(homeFile, { [OPUS]: { maxInputChars: 123_456 } });
        const off = await turn({ model: "claude-opus-5-5" });
        const offLogs = turnLogs;
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: null } });
        const sdkDefault = await turn({ model: "claude-opus-5-5" });
        const sdkDefaultLogs = turnLogs.length;
        out.push(assert(
          "★★되돌리기: 적은 `autoCompactWindow` 를 지우면 다음 턴부터 기본 400,000(출처 공통값), 홈에 `null` 이면 SDK 기본(압축 창 없음) — 재시작 불필요",
          JSON.stringify(set300[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 300_000 }) &&
            JSON.stringify(off[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 400_000 }) && isDefaultLog(offLogs, OPUS) &&
            sdkDefault.length === 1 && noWindow(sdkDefault[0]!) && sdkDefaultLogs === 0,
          `300k=${settingsOf(set300[0])} 지움=${settingsOf(off[0])} null=${settingsOf(sdkDefault[0])} logs=${sdkDefaultLogs}`,
        ));
        // ⑥-b 사용자 명시값은 기본에 안 밀린다 — 1,000,000(=SDK 창 그대로)·작은 창 모델에 적은 값도 그대로 싣는다.
        writeLimits(homeFile, { [OPUS]: { autoCompactWindow: 1_000_000 }, "anthropic:claude-haiku-4-5": { autoCompactWindow: 150_000 } });
        const full = await turn({ model: "claude-opus-5-5" });
        const haikuSet = await turn({ model: "claude-haiku-4-5" });
        out.push(assert(
          "★★사용자 명시값 보존 — 1M 모델에 적은 1,000,000·haiku 에 적은 150,000 은 기본으로 바뀌지 않고 그 값 그대로",
          JSON.stringify(full[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 1_000_000 }) &&
            JSON.stringify(haikuSet[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 150_000 }),
          `opus=${settingsOf(full[0])} haiku=${settingsOf(haikuSet[0])}`,
        ));

        // ⑨ 공통값(`models.autoCompactWindow`) — 사용자 settings.json 의 키 하나로 바뀐다 · 대상은 그대로 · 모델별 값이 이긴다.
        writeLimits(projFile, undefined);
        writeModels(homeFile, { autoCompactWindow: 320_000 });
        const cOpus = await turn({ model: "claude-opus-5-5" });
        const cOpusLogs = turnLogs;
        const cSonnet = await turn({ model: "claude-sonnet-5" });
        const cSonnetLogs = turnLogs;
        const cOpusFast = await turn({ model: "claude-opus-5-5", speed: "fast" });
        let cNoneLogs = 0;
        const cHaiku = await turn({ model: "claude-haiku-4-5" });
        cNoneLogs += turnLogs.length;
        const cAlias = await turn({ model: "opus" });
        cNoneLogs += turnLogs.length;
        const cForeign = await turn({ model: "claude-opus-5-5", provider: "my-claude" });
        cNoneLogs += turnLogs.length;
        const cUnnamed = await turn({});
        cNoneLogs += turnLogs.length;
        out.push(assert(
          "★★공통값만 바꾸면(홈 `models.autoCompactWindow: 320000`) 두 대상 모델(Opus 5.5·Sonnet 5)의 SDK 입력이 그 값으로 바뀐다 · «빠름» 병합 · 로그 출처 공통값",
          JSON.stringify(cOpus[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 320_000 }) &&
            JSON.stringify(cSonnet[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 320_000 }) &&
            JSON.stringify(cOpusFast[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, fastMode: true, autoCompactWindow: 320_000 }) &&
            isDefaultLog(cOpusLogs, OPUS, 320_000) && isDefaultLog(cSonnetLogs, "anthropic:claude-sonnet-5", 320_000),
          `opus=${settingsOf(cOpus[0])} sonnet=${settingsOf(cSonnet[0])} fast=${settingsOf(cOpusFast[0])} log=${cOpusLogs[0] ?? "<없음>"}`,
        ));
        out.push(assert(
          "★★공통값을 바꿔도 비대상은 그대로 — haiku(200K)·창 모르는 별칭·다른 provider·모델 미지정은 압축 창 없음·로그 없음",
          [cHaiku, cAlias, cForeign, cUnnamed].every((c) => c.length === 1 && noWindow(c[0]!)) && cNoneLogs === 0,
          `haiku=${settingsOf(cHaiku[0])} opus별칭=${settingsOf(cAlias[0])} my-claude=${settingsOf(cForeign[0])} 미지정=${settingsOf(cUnnamed[0])} logs=${cNoneLogs}`,
        ));
        // 대상 판정은 값과 별개다 — 공통값을 1,000,000(대상 창과 같음)으로 올려도 1M 모델이 빠지지 않고, 100,000 으로 내려도 200K 모델이 끼지 않는다.
        writeModels(homeFile, { autoCompactWindow: 1_000_000 });
        const hiOpus = await turn({ model: "claude-opus-5-5" });
        const hiSonnet = await turn({ model: "claude-sonnet-5" });
        writeModels(homeFile, { autoCompactWindow: 100_000 });
        const loOpus = await turn({ model: "claude-opus-5-5" });
        const loHaiku = await turn({ model: "claude-haiku-4-5" });
        out.push(assert(
          "★★대상 판정은 공통값과 별개 — 공통값 1,000,000 이어도 Opus·Sonnet 이 받고, 100,000 이어도 haiku(200K) 는 안 받는다",
          JSON.stringify(hiOpus[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 1_000_000 }) &&
            JSON.stringify(hiSonnet[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 1_000_000 }) &&
            JSON.stringify(loOpus[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 100_000 }) &&
            loHaiku.length === 1 && noWindow(loHaiku[0]!),
          `100만: opus=${settingsOf(hiOpus[0])} sonnet=${settingsOf(hiSonnet[0])} · 10만: opus=${settingsOf(loOpus[0])} haiku=${settingsOf(loHaiku[0])}`,
        ));
        // 모델별 예외가 이긴다 — 숫자는 그 값, `null` 은 SDK 기본. 적지 않은 대상은 공통값을 물려받는다.
        writeModels(homeFile, { autoCompactWindow: 320_000, limits: { [OPUS]: { autoCompactWindow: 500_000 }, "anthropic:claude-sonnet-5": { autoCompactWindow: null } } });
        const exOpus = await turn({ model: "claude-opus-5-5" });
        const exSonnet = await turn({ model: "claude-sonnet-5" });
        const exOneM = await turn({ model: "claude-opus-5-5[1m]" });
        out.push(assert(
          "★★모델별 예외 우선 — Opus 에 적은 500,000·Sonnet 에 적은 `null`(SDK 기본)이 공통값을 이기고, 안 적은 `[1m]` 표기는 공통값 320,000 을 물려받는다",
          JSON.stringify(exOpus[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 500_000 }) &&
            exSonnet.length === 1 && noWindow(exSonnet[0]!) &&
            JSON.stringify(exOneM[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 320_000 }),
          `opus=${settingsOf(exOpus[0])} sonnet=${settingsOf(exSonnet[0])} [1m]=${settingsOf(exOneM[0])}`,
        ));
        // 층 — 프로젝트가 공통값을 덮고, `null` 이면 공통값 없음, 잘못된 값이면 앞 층(홈 320,000) 유지 + 경고 한 번.
        //  홈만 잘못 적었으면 배포 기본(400,000)이 남는다(해제도 아니고 다른 숫자도 아니다).
        writeModels(homeFile, { autoCompactWindow: 320_000 });
        writeModels(projFile, { autoCompactWindow: 280_000 });
        const pOver = await turn({ model: "claude-opus-5-5" });
        writeModels(projFile, { autoCompactWindow: null });
        const pNull = await turn({ model: "claude-opus-5-5" });
        writeModels(projFile, { autoCompactWindow: 50_000 });
        warns.length = 0;
        const pBad1 = await turn({ model: "claude-opus-5-5" });
        const pBad2 = await turn({ model: "claude-opus-5-5" });
        const pBadWarns = warns.filter((w) => w.includes("models.autoCompactWindow=50000"));
        writeModels(projFile, undefined);
        writeModels(homeFile, { autoCompactWindow: "400000" });
        const hBad = await turn({ model: "claude-opus-5-5" });
        const hBadLogs = turnLogs;
        writeModels(homeFile, {});
        const back = await turn({ model: "claude-opus-5-5" });
        out.push(assert(
          "★★공통값 층 — 프로젝트 280,000 이 이기고 · 프로젝트 `null` 은 공통값 없음(압축 창 없음) · 프로젝트 오입력은 홈 320,000 유지·경고 한 번 · 홈 오입력은 배포 기본 400,000 유지 · 키를 지우면 400,000",
          JSON.stringify(pOver[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 280_000 }) &&
            pNull.length === 1 && noWindow(pNull[0]!) &&
            JSON.stringify(pBad1[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 320_000 }) &&
            JSON.stringify(pBad2[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 320_000 }) && pBadWarns.length === 1 &&
            JSON.stringify(hBad[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 400_000 }) && isDefaultLog(hBadLogs, OPUS) &&
            JSON.stringify(back[0]?.settings) === JSON.stringify({ ...ALWAYS_OFF, autoCompactWindow: 400_000 }),
          `프로젝트=${settingsOf(pOver[0])} null=${settingsOf(pNull[0])} 오입력=${settingsOf(pBad1[0])}/${settingsOf(pBad2[0])} warns=${pBadWarns.length} 홈오입력=${settingsOf(hBad[0])} 지움=${settingsOf(back[0])}`,
        ));
      });
    } catch (e) {
      runErr = String(e).slice(0, 300);
    } finally {
      console.warn = prevWarn;
      console.log = prevLog;
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
      if (homeBefore === undefined) { if (existsSync(homeFile)) unlinkSync(homeFile); } else writeFileSync(homeFile, homeBefore);
    }
    out.push(assert("가짜 SDK 실행이 예외 없이 끝났다", runErr === "", runErr || "ok"));
    out.push(assert(
      "★★모든 턴(새 세션·resume·재시도 턴·불일치·해제 포함): 실제로 실은 창이 있으면 그 값·키·스레드의 적용 로그 정확히 1줄, 없으면 0줄",
      turnsChecked >= 20 && logViolations.length === 0,
      `턴 ${turnsChecked}개 · 위반 ${logViolations.length}${logViolations.length > 0 ? ` — ${logViolations.slice(0, 4).join(" · ")}` : ""}`,
    ));

    // ⑧ 라우터 경계 — 압축 창은 모델을 건너뛰는 근거가 아니다(입력 상한과 다른 계약). 실제 `runRegionA` 의 용량 선별을 태운다.
    //  입력 15만 자 > 창 숫자 10만: 창만 적은 첫 후보는 그대로 불리고, 같은 숫자를 `maxInputChars` 로 적은 대조군에서만 다음 후보로 간다.
    {
      const { __setAdapterForTest, runRegionA } = await import("../../core/llm-runtime/index.js");
      const called: string[] = [];
      const restore = __setAdapterForTest(async (_a, input) => {
        called.push(String(input.model));
        return { text: "ok", model: input.model ?? null } as never;
      });
      const pool = { specs: [
        { adapter: "claude" as const, model: "claude-opus-5-5", provider: "anthropic" },
        { adapter: "claude" as const, model: "claude-sonnet-5", provider: "anthropic" },
      ] };
      const big = "x".repeat(150_000);
      let routeErr = "";
      const firsts: string[] = [];
      try {
        console.warn = () => {};
        writeFileSync(homeFile, JSON.stringify({ models: { limits: { [OPUS]: { autoCompactWindow: 100_000 } } } }));
        called.length = 0;
        await runRegionA({ text: big, threadKey: `regr:acw:${stamp}:route1`, channel: "cli" } as never, pool as never);
        firsts.push(called[0] ?? "<없음>");
        writeFileSync(homeFile, JSON.stringify({ models: { limits: { [OPUS]: { autoCompactWindow: 100_000, maxInputChars: 100_000 } } } }));
        called.length = 0;
        await runRegionA({ text: big, threadKey: `regr:acw:${stamp}:route2`, channel: "cli" } as never, pool as never);
        firsts.push(called[0] ?? "<없음>");
      } catch (e) {
        routeErr = String(e).slice(0, 200);
      } finally {
        restore();
        console.warn = prevWarn;
        if (homeBefore === undefined) { if (existsSync(homeFile)) unlinkSync(homeFile); } else writeFileSync(homeFile, homeBefore);
      }
      out.push(assert(
        "★★압축 창은 용량 선별에 안 쓰인다 — 입력이 창 숫자보다 커도 첫 후보가 불리고, 같은 숫자를 `maxInputChars` 로 적었을 때만 다음 후보로 간다",
        routeErr === "" && firsts[0] === "claude-opus-5-5" && firsts[1] === "claude-sonnet-5",
        routeErr || `창만=${firsts[0]} 상한=${firsts[1]}`,
      ));
    }

    // ⑩ 공통값 로더 — 기본 데이터 파일이 값을 정한다(코드 숫자 아님) · 파일이 없거나 값이 틀리면 공통값 없음 + 경고 한 번.
    {
      const dd = mkdtempSync(path.join(tmpdir(), "tiguclaw-acw-defaults-"));
      const warned: string[] = [];
      try {
        console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(" ")); };
        if (existsSync(homeFile)) unlinkSync(homeFile);
        const dataFile = path.join(dd, "settings.json");
        writeFileSync(dataFile, JSON.stringify({ models: { autoCompactWindow: 333_333 } }));
        const fromData = loadAutoCompactWindowCommon(proj, dataFile);
        writeFileSync(homeFile, JSON.stringify({ models: { autoCompactWindow: 250_000 } }));
        const homeWins = loadAutoCompactWindowCommon(proj, dataFile);
        unlinkSync(homeFile);
        const missing = path.join(dd, "absent.json");
        const gone1 = loadAutoCompactWindowCommon(proj, missing);
        const gone2 = loadAutoCompactWindowCommon(proj, missing);
        const goneWarns = warned.filter((w) => w.includes(missing));
        writeFileSync(dataFile, JSON.stringify({ models: { autoCompactWindow: 50_000 } }));
        const badData = loadAutoCompactWindowCommon(proj, dataFile);
        out.push(assert(
          "★★공통값 로더: 기본 데이터 333,333 이면 그 값 · 사용자 홈 250,000 이 덮음 · 데이터 파일 없음이면 공통값 없음(숨은 대체 숫자 없음)·경고 한 번 · 데이터 오입력이면 없음",
          fromData === 333_333 && homeWins === 250_000 && gone1 === undefined && gone2 === undefined && goneWarns.length === 1 && badData === undefined,
          `데이터=${String(fromData)} 홈=${String(homeWins)} 없음=${String(gone1)}/${String(gone2)} warns=${goneWarns.length} 오입력=${String(badData)}`,
        ));
      } finally {
        console.warn = prevWarn;
        rmSync(dd, { recursive: true, force: true });
        if (homeBefore === undefined) { if (existsSync(homeFile)) unlinkSync(homeFile); } else writeFileSync(homeFile, homeBefore);
      }
    }

    // ⑦ 로더 경계값 — 정수 100,000~1,000,000 만 · 그 밖은 무시(경계 포함/제외를 한 번에 본다).
    try {
      writeLimits(projFile, {
        "a:min": { autoCompactWindow: 100_000 },
        "a:max": { autoCompactWindow: 1_000_000 },
        "a:below": { autoCompactWindow: 99_999 },
        "a:above": { autoCompactWindow: 1_000_001 },
        "a:float": { autoCompactWindow: 400_000.5 },
        "a:string": { autoCompactWindow: "400000" },
        "a:auto": { autoCompactWindow: "auto" },
        "a:bool": { autoCompactWindow: true },
        "a:null": { autoCompactWindow: null },
      });
      console.warn = () => {};
      const m = loadModelAutoCompactWindows(proj);
      out.push(assert(
        "★유효값은 정수 100,000~1,000,000 만 — 바로 밖·소수·문자열·\"auto\"·불리언은 싣지 않는다(SDK 는 이런 값을 조용히 기본으로 돌린다) · `null` 은 «SDK 기본» 선택으로 남는다",
        m.get("a:min") === 100_000 && m.get("a:max") === 1_000_000 && m.has("a:null") && m.get("a:null") === null && m.size === 3,
        JSON.stringify([...m]),
      ));
    } finally {
      console.warn = prevWarn;
      rmSync(proj, { recursive: true, force: true });
    }
    return out;
  },
};
