/**
 * 회귀: **빠른 티어는 프로파일이 켤 때만 켜지고, 화면에 보인다** (2026-09-10).
 *
 * 배경: codex `/models` 가 모델마다 추가 속도 티어를 광고하는데(`additional_speed_tiers:
 * ["fast"]`, 설명 «1.5~2x speed, **increased usage**») 우리는 `service_tier` 를 아예 안
 * 보내고 있었다. 실측: `priority`·`default` → 200 / `flex`·`auto` → 400.
 *
 * ★이건 **대가가 있는** 손잡이다 — 구독 한도를 더 빨리 쓴다. 그래서 셋을 지킨다:
 *  ①기본은 꺼짐(안 적으면 필드 자체가 안 나간다 = 회귀 0)
 *  ②모르는 값은 조용히 켜지지 않는다(오타가 «켜짐» 이 되면 한도를 태운다)
 *  ③화면에 보인다(한도가 왜 빨리 닳는지 알 수 없으면 안 된다)
 *
 * ★공용 계약의 낱말은 **중립**이다(`speed:"fast"`). `service_tier` 는 OpenAI 말이라
 *  거기 박으면 다른 provider 를 붙일 때 남의 벤더 어휘를 쓰게 된다 — 어댑터가 옮긴다.
 */
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { readSourceSync, stripComments } from "./_wiring.js";

export const check: RegressionCheck = {
  name: "speed-tier-is-opt-in",
  guards:
    "한도를 더 쓰는 속도 티어가 기본으로 켜지거나, 오타로 조용히 켜지거나, 켜졌는데 " +
    "화면에 안 보여 사용자가 한도가 닳는 이유를 모르게 되던 것",
  async run(): Promise<Assertion[]> {
    const out: Assertion[] = [];

    // ① 기본 꺼짐 — **돌려서** 잰다.
    // ★종전엔 어댑터 소스에서 **그 한 줄을 글자 그대로** 찾았다(리터럴 정규식). 그건 양쪽으로
    //  틀렸다 — 무해한 리팩터(줄바꿈·함수로 추출)에 빨개지고, 진짜 고장(조립 뒤 키 삭제)엔
    //  초록이었다. 2026-09-12 외부 사냥 H3 이 그걸 실증했고, 번역을 `_openai-speed.ts` 로
    //  꺼내면서 이 단언을 **실행으로 바꿨다**. 「손으로 베낀 소스 한 줄」은 손 목록이다.
    const { codexSpeedBody } = await import(
      "../../core/llm-runtime/adapters/_openai-speed.js"
    );
    out.push(
      assert(
        "★★빠른 티어는 **켠 턴에만** 실린다 — 무조건 싣거나 기본값을 주면 모든 사용자의 한도가 더 빨리 닳는다",
        JSON.stringify(codexSpeedBody("fast")) === JSON.stringify({ service_tier: "priority" }) &&
          Object.keys(codexSpeedBody(undefined)).length === 0,
        `켬=${JSON.stringify(codexSpeedBody("fast"))} 끔=${JSON.stringify(codexSpeedBody(undefined))}`,
      ),
      assert(
        "★공용 계약엔 `service_tier` 를 박지 않는다 — 그건 OpenAI 낱말이고, 어휘가 새면 다른 provider 를 붙일 때 남의 말을 쓰게 된다",
        !/service_tier/.test(stripComments(readSourceSync("src/core/llm-runtime/types.ts"))) &&
          !/service_tier/.test(stripComments(readSourceSync("src/core/settings.ts"))),
        (() => {
          const t = (stripComments(readSourceSync("src/core/llm-runtime/types.ts")).match(/service_tier/g) ?? []).length;
          const g = (stripComments(readSourceSync("src/core/settings.ts")).match(/service_tier/g) ?? []).length;
          return `types.ts=${t}건 · settings.ts=${g}건 (둘 다 0이어야)`;
        })(),
      ),
    );

    // ② 모르는 값은 안 켜진다 — **실행으로** 잰다.
    const { __parsePoolForTest } = await import("../../core/settings.js");
    const cases: Array<[unknown, "fast" | undefined, string]> = [
      ["fast", "fast", "정상"],
      ["Fast", undefined, "대소문자 다름"],
      ["priority", undefined, "벤더 낱말을 그대로 적음"],
      ["true", undefined, "불리언처럼 적음"],
      [undefined, undefined, "미지정"],
    ];
    const wrong = cases.filter(([raw, want]) => {
      const pool = __parsePoolForTest([
        { model: "codex:m", ...(raw === undefined ? {} : { speed: raw }) },
      ]);
      return pool[0]?.speed !== want;
    });
    out.push(
      assert(
        "★★아는 값(`fast`)만 켜고 나머지는 **안 켠다** — 오타가 조용히 «켜짐» 이 되면 한도를 태우고, 사용자는 왜인지 모른다",
        wrong.length === 0,
        cases
          .map(([raw, , label]) => {
            const pool = __parsePoolForTest([
              { model: "codex:m", ...(raw === undefined ? {} : { speed: raw }) },
            ]);
            return `${label}=${String(pool[0]?.speed)}`;
          })
          .join(" · "),
      ),
    );

    // ③ 화면에 보인다.
    const { renderModelProfiles } = await import("../../core/entry/models-command.js");
    const body = renderModelProfiles(
      { p: { pool: [{ spec: "codex:x", speed: "fast" }, { spec: "codex:y" }] } } as never,
      null,
      "p",
      {} as NodeJS.ProcessEnv,
      false,
      undefined,
      // ★«빠름» 의 대가는 **어댑터**로 갈린다(2026-09-11 P1) — 해석기를 안 주면 codex 행도
      //  «안 읽음» 이 되어 이 검사가 자기 전제를 잃는다.
      (sp) => (sp.startsWith("codex:") ? "codex-oauth" : undefined),
    );
    const line = body.split("\n").find((l) => l.includes("pool:"))?.trim() ?? "(풀 줄 없음)";
    out.push(
      assert(
        "★★켜진 항목이 화면에 **배수와 함께** 표시된다 — 「한도 더 씀」처럼 뭉뚱그리면 경고가 아니라 장식이다(실제로는 크레딧 2.5배)",
        /codex:x`\(effort default\)\(fast·2\.5× credits\)/.test(body) && !/codex:y`[^`]*\(fast/.test(body),
        line,
      ),
    );

    return out;
  },
};
