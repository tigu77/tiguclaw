/**
 * 회귀: **사용자가 확인한 지침과 비서가 해석한 지침이 구별된다** (2026-12-22, TC-07).
 *
 * 종전: `confirm_feedback` 은 «이렇게 기억할까요?» 에 동의받은 문장도, 반응을 보고 비서가 정리한 문장도 똑같이
 *  `source: user` 로 적었다 — 파일·list·프롬프트 어디서도 어느 쪽인지 알 수 없었다.
 *
 * 재는 것(격리 홈 · 실제 저장소 파일 · 실제 주입 함수 · 모델 호출 0):
 *  ① 확인 근거가 있을 때만 확인, 생략·false·참이 아닌 값은 해석 — 저장 → 재독 → list → 프롬프트까지 같은 구별
 *  ② 같은 문장을 다시 set 하면 상태 보존 · 문장이 바뀌면 확인을 이어받지 않음 · 해석 → 확인은 근거로만
 *  ③ 예전(표시 없는) 항목은 미상 — 다른 쓰기가 지나가도 블록 바이트 그대로, 같은 문장 set 도 추정해 채우지 않음
 *  ④ 보호·만료는 여전히 `source` 만 본다 — 오래된 해석·미상 user 는 남고 오래된 auto 는 정리, auto 엔 표시가 없다
 *  ⑤ 상한은 실제로 남을 표시 길이로 잰다 — 확인·보존 갈래도 쓸 때 판정 = 실제 실림
 *  ⑥ 모델이 부르는 길 — 등록된 도구의 **입력 스키마를 통과한 값**이 처리기를 거쳐 저장까지 간다(인자 생략도 된다)
 *  ⑦ 파일의 깨진 확인 메타(불리언 아님)·auto 에 섞인 확인 메타는 확인으로 읽히지 않는다
 *
 * 등급: **동작**.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { assert, assertIsolated, type Assertion, type RegressionCheck } from "./_framework.js";

const DAY = 24 * 60 * 60 * 1000;

export const check: RegressionCheck = {
  name: "directive-confirmation-is-distinct",
  guards: "사용자가 동의한 문장과 비서가 반응을 해석한 문장이 둘 다 source=user 로만 남아 파일·목록·프롬프트에서 구별되지 않던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const md = await import("../../store/self-growth-md.js");
    const { confirmFeedback, createDirectivesMcpServer, planFeedback, userPromptBytes } = await import(
      "../../core/llm-runtime/capabilities/directives-mcp.js"
    );
    const { formatSelfGrowthDirectives, DIRECTIVE_INDEX_CAP_BYTES } = await import("../../core/prompt-assembly.js");
    const { getPaths } = await import("../../core/paths.js");
    const file = getPaths().selfGrowthMd;
    const reset = (): void => rmSync(file, { force: true });
    // 상태는 언제나 **파일을 다시 읽어** 본다(쓰기의 반환값이 아니라).
    const state = async (key: string): Promise<string> => {
      const d = await md.getDirective(key);
      return d === null ? "없음" : `${d.source}/${String(d.confirmed)}`;
    };
    const lineFor = (text: string, body: string): string => body.split("\n").find((l) => l.endsWith(text)) ?? "";

    try {
      reset();
      // ① 근거별 착지
      await confirmFeedback({ key: "regr-yes", text: "회귀-확인한 문장", confirmed: true });
      await confirmFeedback({ key: "regr-omit", text: "회귀-생략한 문장" });
      await confirmFeedback({ key: "regr-false", text: "회귀-거짓 문장", confirmed: false });
      await confirmFeedback({ key: "regr-str", text: "회귀-문자열 문장", confirmed: "true" });
      const landed = {
        확인: await state("regr-yes"),
        생략: await state("regr-omit"),
        거짓: await state("regr-false"),
        문자열: await state("regr-str"),
      };
      const list1 = (await confirmFeedback({ action: "list" })).text;
      const prompt1 = formatSelfGrowthDirectives();
      const shown = {
        list확인: lineFor("회귀-확인한 문장", list1),
        list해석: lineFor("회귀-생략한 문장", list1),
        프롬프트확인: lineFor("회귀-확인한 문장", prompt1),
        프롬프트해석: lineFor("회귀-생략한 문장", prompt1),
      };

      // ② 같은 문장 · 바뀐 문장 · 올리기
      await confirmFeedback({ key: "regr-yes", text: "  회귀-확인한 문장 " });
      const sameKept = await state("regr-yes");
      await confirmFeedback({ key: "regr-yes", text: "회귀-확인한 문장", confirmed: false });
      const sameFalseKept = await state("regr-yes");
      await confirmFeedback({ key: "regr-yes", text: "회귀-고친 문장" });
      const changedDropped = await state("regr-yes");
      await confirmFeedback({ key: "regr-yes", text: "회귀-고친 문장", confirmed: true });
      const promoted = await state("regr-yes");
      await confirmFeedback({ key: "regr-yes", text: "회귀-또 고친 문장", confirmed: true });
      const changedWithGrounds = await state("regr-yes");
      await confirmFeedback({ key: "regr-omit", text: "회귀-생략한 문장" });
      const interpretedKept = await state("regr-omit");
      reset();

      // ③ 예전 파일 — 이 칸이 없던 때의 블록을 **글자 그대로** 적는다(지금 렌더러로 만들면 같이 틀린다).
      const now = Date.now();
      const old = now - 400 * DAY;
      const legacyBlock = [
        `<!-- directive: regr-old {"key":"regr-old","source":"user","createdAt":${String(old)},"updatedAt":${String(old)}} -->`,
        "### regr-old (source: user)",
        "",
        "회귀-예전 문장",
        "",
        "<!-- /directive -->",
      ].join("\n");
      const oldAutoBlock = [
        `<!-- directive: regr-old-auto {"key":"regr-old-auto","source":"auto","createdAt":${String(old)},"updatedAt":${String(old)}} -->`,
        "### regr-old-auto",
        "",
        "회귀-만료된 자동 문장",
        "",
        "<!-- /directive -->",
      ].join("\n");
      const freshAutoBlock = oldAutoBlock
        .replaceAll("regr-old-auto", "regr-fresh-auto")
        .replaceAll(String(old), String(now - DAY))
        .replace("회귀-만료된 자동 문장", "회귀-유효한 자동 문장");
      const oldInterpreted = [
        `<!-- directive: regr-old-int {"key":"regr-old-int","source":"user","createdAt":${String(old)},"updatedAt":${String(old)},"confirmed":false} -->`,
        "### regr-old-int (source: user, confirmed: false)",
        "",
        "회귀-오래된 해석",
        "",
        "<!-- /directive -->",
      ].join("\n");
      writeFileSync(file, `# 머리말\n\n${[legacyBlock, oldInterpreted, oldAutoBlock, freshAutoBlock].join("\n\n")}\n`);
      const legacyList = lineFor("회귀-예전 문장", (await confirmFeedback({ action: "list" })).text);
      const legacyPrompt = lineFor("회귀-예전 문장", formatSelfGrowthDirectives());
      await confirmFeedback({ key: "regr-other", text: "회귀-다른 쓰기" }); // 다른 key 를 쓰면 파일 전체가 다시 쓰인다
      const afterOther = readFileSync(file, "utf8");
      const kept = {
        예전블록그대로: afterOther.includes(legacyBlock),
        예전상태: await state("regr-old"),
        오래된해석: await state("regr-old-int"),
        만료auto: await state("regr-old-auto"),
        유효auto: await state("regr-fresh-auto"),
        auto표시: lineFor("회귀-유효한 자동 문장", formatSelfGrowthDirectives()),
      };
      await confirmFeedback({ key: "regr-old", text: "회귀-예전 문장" });
      const legacySame = await state("regr-old");
      await confirmFeedback({ key: "regr-old", text: "회귀-예전 문장 고침" });
      const legacyChanged = await state("regr-old");
      // auto 를 같은 문장으로 올려도 «사용자 쪽에 있던 상태» 는 없다 → 해석
      await confirmFeedback({ key: "regr-fresh-auto", text: "회귀-유효한 자동 문장" });
      const autoPromoted = await state("regr-fresh-auto");
      reset();

      // ⑤ 상한 — 거의 찬 자리에서 확인 표시로 쓰고, 판정이 말한 바이트와 실제로 실린 줄의 바이트를 맞댄다.
      const promptBytes = (): number =>
        formatSelfGrowthDirectives().split("\n").filter((l) => l.startsWith("- [user")).reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
      const measured: Array<{ 갈래: string; 판정: number; 실제: number }> = [];
      const setAndMeasure = async (갈래: string, args: Record<string, unknown>): Promise<void> => {
        const plan = planFeedback(args, await md.listDirectives());
        await confirmFeedback(args);
        measured.push({ 갈래, 판정: plan.ok && plan.action === "set" ? plan.userBytes : -1, 실제: promptBytes() });
      };
      writeFileSync(file, `# 머리말\n\n${legacyBlock}\n`);
      await setAndMeasure("미상 보존", { key: "regr-old", text: "회귀-예전 문장" });
      await setAndMeasure("새 확인", { key: "regr-cap", text: "회귀-상한 문장", confirmed: true });
      await setAndMeasure("확인 보존", { key: "regr-cap", text: "회귀-상한 문장" });
      await setAndMeasure("해석으로 바뀜", { key: "regr-cap", text: "회귀-상한 문장 고침" });
      // 미상 규칙들로 상한에 딱 붙인 목록 — 같은 문장 보존은 표시가 안 늘어 통과, 확인으로 올리면 표시만큼 넘쳐 거절
      const rows = Array.from({ length: 7 }, (_, i) => ({ key: `u${String(i)}`, source: "user", text: "가".repeat(180) }));
      const room = DIRECTIVE_INDEX_CAP_BYTES - userPromptBytes([...rows, { key: "u-last", source: "user", text: "" }]);
      const full = [...rows, { key: "u-last", source: "user", text: "a".repeat(room) }];
      const edge = {
        가득: userPromptBytes(full) === DIRECTIVE_INDEX_CAP_BYTES,
        미상보존: planFeedback({ key: "u0", text: rows[0]!.text }, full).ok,
        확인으로올림: planFeedback({ key: "u0", text: rows[0]!.text, confirmed: true }, full).ok,
      };
      reset();

      // ⑥ 등록된 도구로 — 스키마가 거른 값(모르는 칸은 빠진다)만 처리기에 넘긴다. 스키마나 처리기에서 인자가 빠지면 확인이 해석으로 남는다.
      type Registered = {
        inputSchema: { safeParse: (x: unknown) => { success: boolean; data?: unknown } };
        handler: (args: unknown, extra: unknown) => Promise<unknown>;
      };
      const server = createDirectivesMcpServer() as unknown as { instance: { _registeredTools: Record<string, Registered> } };
      const registered = server.instance._registeredTools.confirm_feedback!;
      const viaTool = async (args: Record<string, unknown>): Promise<string> => {
        const parsed = registered.inputSchema.safeParse(args);
        if (!parsed.success) return "스키마 거절";
        await registered.handler(parsed.data, {});
        return state(String(args.key));
      };
      const wired = {
        확인: await viaTool({ key: "regr-wire-yes", text: "회귀-도구로 확인", confirmed: true }),
        생략: await viaTool({ key: "regr-wire-omit", text: "회귀-도구로 생략" }),
        list생략가능: registered.inputSchema.safeParse({ action: "list" }).success,
      };
      reset();

      // ⑦ 깨진 메타 — 문자열 "false"·"true"·숫자 1 은 참으로 읽기 쉬운 값이고, auto 의 true 는 사용자 확인일 수 없다.
      const brokenBlock = (key: string, source: string, confirmedJson: string, text: string): string =>
        [
          `<!-- directive: ${key} {"key":"${key}","source":"${source}","createdAt":${String(now)},"updatedAt":${String(now)},"confirmed":${confirmedJson}} -->`,
          `### ${key}`,
          "",
          text,
          "",
          "<!-- /directive -->",
        ].join("\n");
      writeFileSync(
        file,
        `# 머리말\n\n${[
          brokenBlock("regr-bad-str", "user", '"false"', "회귀-깨진 문자열"),
          brokenBlock("regr-bad-true", "user", '"true"', "회귀-깨진 참글자"),
          brokenBlock("regr-bad-num", "user", "1", "회귀-깨진 숫자"),
          brokenBlock("regr-bad-auto", "auto", "true", "회귀-섞인 자동"),
        ].join("\n\n")}\n`,
      );
      const brokenSeen = async (): Promise<Record<string, string>> => {
        const list = (await confirmFeedback({ action: "list" })).text;
        const prompt = formatSelfGrowthDirectives();
        return {
          문자열: `${await state("regr-bad-str")} ${lineFor("회귀-깨진 문자열", list)} ${lineFor("회귀-깨진 문자열", prompt)}`,
          참글자: `${await state("regr-bad-true")} ${lineFor("회귀-깨진 참글자", list)} ${lineFor("회귀-깨진 참글자", prompt)}`,
          숫자: `${await state("regr-bad-num")} ${lineFor("회귀-깨진 숫자", list)} ${lineFor("회귀-깨진 숫자", prompt)}`,
          auto: `${await state("regr-bad-auto")} ${lineFor("회귀-섞인 자동", list)} ${lineFor("회귀-섞인 자동", prompt)}`,
        };
      };
      const brokenBefore = await brokenSeen();
      await confirmFeedback({ key: "regr-other", text: "회귀-다른 쓰기" });
      const brokenAfter = await brokenSeen();
      const brokenExpected = {
        문자열: "user/undefined - regr-bad-str [user] 회귀-깨진 문자열 - [user] 회귀-깨진 문자열",
        참글자: "user/undefined - regr-bad-true [user] 회귀-깨진 참글자 - [user] 회귀-깨진 참글자",
        숫자: "user/undefined - regr-bad-num [user] 회귀-깨진 숫자 - [user] 회귀-깨진 숫자",
        auto: "auto/undefined - regr-bad-auto [auto] 회귀-섞인 자동 - [auto] 회귀-섞인 자동",
      };

      return [
        assert(
          "★① 확인 근거(true)가 있을 때만 확인으로, 생략·false·불리언 아닌 값은 해석으로 저장되고 다시 읽어도 같다",
          landed.확인 === "user/true" && landed.생략 === "user/false" && landed.거짓 === "user/false" && landed.문자열 === "user/false",
          landed,
        ),
        assert(
          "★① list 와 매 턴 프롬프트가 같은 구별을 보인다",
          shown.list확인 === "- regr-yes [user·확인] 회귀-확인한 문장" && shown.list해석 === "- regr-omit [user·해석] 회귀-생략한 문장" &&
            shown.프롬프트확인 === "- [user·확인] 회귀-확인한 문장" && shown.프롬프트해석 === "- [user·해석] 회귀-생략한 문장",
          shown,
        ),
        assert(
          "★② 같은 문장을 다시 set 하면 확인·해석 상태가 그대로다(앞뒤 공백·명시 false 포함)",
          sameKept === "user/true" && sameFalseKept === "user/true" && interpretedKept === "user/false",
          { sameKept, sameFalseKept, interpretedKept },
        ),
        assert(
          "★② 문장이 바뀌면 이전 확인을 이어받지 않고, 근거를 새로 주면 확인이 된다",
          changedDropped === "user/false" && promoted === "user/true" && changedWithGrounds === "user/true",
          { changedDropped, promoted, changedWithGrounds },
        ),
        assert(
          "★③ 표시 없는 예전 항목은 미상으로 보이고, 다른 쓰기가 지나가도 블록이 글자 그대로이며, 같은 문장 set 으로도 추정해 채우지 않는다",
          legacyList === "- regr-old [user] 회귀-예전 문장" && legacyPrompt === "- [user] 회귀-예전 문장" &&
            kept.예전블록그대로 && kept.예전상태 === "user/undefined" && legacySame === "user/undefined" && legacyChanged === "user/false",
          { legacyList, legacyPrompt, 블록: kept.예전블록그대로, 상태: kept.예전상태, legacySame, legacyChanged },
        ),
        assert(
          "★④ 보호·만료는 source 만 본다 — 오래된 해석·미상 user 는 남고 오래된 auto 만 정리, auto 는 표시 없이 그대로, auto→user 는 같은 문장이어도 해석",
          kept.오래된해석 === "user/false" && kept.만료auto === "없음" && kept.유효auto === "auto/undefined" &&
            kept.auto표시 === "- [auto] 회귀-유효한 자동 문장" && autoPromoted === "user/false",
          { ...kept, autoPromoted },
        ),
        assert(
          "★⑤ 쓸 때 잰 바이트 = 실제로 실린 바이트(미상 보존·새 확인·확인 보존·해석으로 바뀜)",
          measured.length === 4 && measured.every((m) => m.판정 > 0 && m.판정 === m.실제),
          measured,
        ),
        assert(
          "⑤ 상한에 꽉 찼을 때 — 같은 문장 보존은 통과, 확인 표시로 늘어나면 거절",
          edge.가득 && edge.미상보존 && !edge.확인으로올림,
          edge,
        ),
        assert(
          "★⑥ 등록된 confirm_feedback 도구로 불러도 confirmed 가 스키마·처리기를 지나 저장되고, 생략한 호출도 받아 해석으로 남긴다",
          wired.확인 === "user/true" && wired.생략 === "user/false" && wired.list생략가능,
          wired,
        ),
        assert(
          "★⑦ 불리언이 아닌 확인 메타는 미상, auto 에 섞인 확인 메타는 auto 로 읽히고(재독·list·프롬프트), 다른 쓰기가 지나가도 같다",
          JSON.stringify(brokenBefore) === JSON.stringify(brokenExpected) && JSON.stringify(brokenAfter) === JSON.stringify(brokenExpected),
          { brokenBefore, brokenAfter },
        ),
      ];
    } finally {
      reset(); // 격리 홈은 다른 검사와 같이 쓴다 — 남기면 «0건이면 비용 0» 검사를 오염시킨다.
    }
  },
};

export default check;
