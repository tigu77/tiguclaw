/**
 * 회귀: **폴백은 이유를 말한다** (2026-08-31).
 *
 * ★사고: 지정 모델이 안 되면 화면엔 *"쓸 수 없어 기본 모델로 답했습니다"* 만 떴고 진짜
 *  사유는 **데몬 로그에만** 남았다. 그래서 사용자는 *모델명을 잘못 썼는지*, *키가 없는지*,
 *  *그 provider 가 그 기능을 못 하는지* 를 구분할 수 없었다. 원격 인스턴스(외부 설치본·윈도우)
 *  에선 로그도 못 본다 — [[feedback_logs_must_stand_alone]] 의 반대편이다.
 *  실측(2026-08-31): `google:gemini-2.5-flash` 가 404 *"no longer available to new users"*
 *  를 받았는데 화면엔 그 문장이 한 글자도 없었다.
 *
 * 지키는 것 셋:
 *  ① 폴백 고지에 **사유가 실린다**.
 *  ② 사유는 **재액터를 지난다** — 상류 오류 본문에 자격증명이 섞여도 화면·기록으로 안 샌다.
 *  ③ ★**provider 별 분기가 없다** — 사유는 그 어댑터가 낸 것을 그대로 옮긴다(LLM 무관).
 *
 * 등급: 대조(조립부 소스) + **동작**(재액터를 실제로 실행해 토큰이 지워지는지 본다).
 */
import { srvEn } from "./_srv-text.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorDetail, fallbackReason, upstreamLimitNote } from "../../core/llm-runtime/index.js";
import { redactSecrets } from "../../core/outbound-sanitize.js";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export const check: RegressionCheck = {
  name: "fallback-says-why",
  guards:
    "지정 모델이 안 될 때 화면이 '쓸 수 없어' 만 말하고 사유는 로그에만 남아, 사용자가 오타·키부재·기능미지원을 구분 못 하던 것(원격 인스턴스는 로그도 못 본다)",
  run: async (): Promise<Assertion[]> => {
    const src = readFileSync(path.join(REPO, "src/core/llm-runtime/index.ts"), "utf8");
    // 고지를 만드는 블록만 본다 — 파일 전체에서 낱말을 세면 주석에 걸린다.
    // ★**주석을 먼저 지운다** — 안 그러면 이 수정을 *설명하는 글*이 검사 대상이 된다.
    //  첫 판이 정확히 그렇게 빨간불이었다: 근거로 적어둔 `google:gemini-3.6-flash` 를
    //  "벤더 분기" 로 셌다. 이 레포가 이미 겪은 부류다(주석 속 `<style>` 를 태그로 센 게이트)
    //  — **검사 대상은 코드지 그걸 설명하는 글이 아니다.**
    const code = src
      .split("\n")
      .map((l) => l.replace(/\/\/.*$/, ""))
      .join("\n")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    // 문구는 카탈로그에 있다(2026-10-06) — 고지 블록은 그 키를 부르는 자리로 찾고, 사유 줄은 키 + 영어 값으로 본다.
    const at = code.indexOf('translate("srv.model.fallback", { model: requestedLabel })');
    const block = at < 0 ? "" : code.slice(Math.max(0, at - 1200), at + 600);

    const carries = /translate\("srv\.model\.fallbackReason", \{ reason \}\)/.test(block) && /Reason: \{reason\}/.test(srvEn("srv.model.fallbackReason"));
    // ★**조립을 실행해서 잰다** (2026-09-01). 종전엔 이 판정이 전부 소스 문자열이라
    //  `const note = upstreamLimitNote(...)` 를 `= ""` 한 줄로 바꾸면 P1 이 통째로 죽는데
    //  (해설이 다시 본문 뒤로 가 200자에 잘린다) 스위트가 초록이었다 — 부품만 실행하고
    //  조립은 안 봤다. 이제 조립이 `fallbackReason` 이라 **넣어보고 본다.**
    //  픽스처는 동기가 된 실측 오류다: Gemini 400 JSON, 그 길이가 **485자**였다.
    const upstream485 =
      'openai: 400 {"error":{"message":"Function call is missing a thought_signature. ' +
      "Please ensure the thought_signature returned by the model is passed back in the " +
      "subsequent request. This is required for the model to maintain its reasoning " +
      "context across turns. See https://ai.google.dev/gemini-api/docs/thinking for " +
      'details.","status":"INVALID_ARGUMENT","code":400}}' +
      " ".repeat(0);
    const detail = errorDetail(new Error(upstream485));
    const assembled = fallbackReason(detail);
    // ★비교 기준은 **제품이 지금 내는 해설**이다 — 고정 문구로 세면 해설이 바뀌어도(2026-12-01 정정)
    //  옛 문구를 성공으로 센다. 해설이 비면 이 검사가 볼 것이 없으니 그 자체를 실패로 둔다.
    const note = upstreamLimitNote(upstream485);
    const countNote = (s: string): number => (note === "" ? 0 : s.split(`★ ${note}`).length - 1);
    // ⓪제품 오류 안내(errorDetail)에 해설이 실린다 ①해설이 **보인다** ②맨 앞이다 ③원문 앞 200자가 그대로 남는다 ④폭주하지 않는다
    const detailCarries = note !== "" && detail.includes(`★ ${note}`);
    // ★원문 보존은 **정확히** 본다 — 해설 다음 줄이 상류 원문의 앞 200자(공백 정리)여야 한다. `/400/` 만 보면 상태 코드만 남겨도 통과한다.
    const expectedBody = redactSecrets(upstream485).replace(/\s+/g, " ").trim().slice(0, 200);
    const noteVisible = note !== "" && detailCarries && assembled === `★ ${note}\n${expectedBody}`;
    const bodyKept = assembled.endsWith(`\n${expectedBody}`);
    const bounded = assembled.length < 600;
    // ★해설이 **두 번 들어가지 않는다** — `errorDetail` 을 두 번 지난 오류(감싸기)에서
    //  `replace` 는 첫 하나만 지웠다. 그 둘째가 본문 200자를 잡아먹는다.
    //  ★본문이 **짧아야** 잰다. 485자로 재면 둘째 해설이 200자 절단 뒤로 밀려 안 보이고,
    //   그러면 `replace`(첫 하나만 제거)로 되돌려도 통과한다 — 실측으로 그 변이가 초록이었다.
    //   경계를 안 넘는 픽스처는 검사가 아니다.
    const short = "400 thought_signature missing";
    const doubled = fallbackReason(errorDetail(new Error(errorDetail(new Error(short)))));
    // 짧은 본문이 두 번 감싸여도 결과는 «해설 한 번 + 원문» 그대로다.
    const noDoubleNote = note !== "" && doubled === `★ ${note}\n${short}`;
    // ★**해설이 자르기보다 앞에 놓인다** (적대 검토 P1). 종전엔 해설이 본문 뒤에 붙고
    //  전체를 200자로 잘랐다 — 동기가 된 실측 오류가 **485자**라 해설이 통째로 잘려나갔다.
    //  즉 이 릴리스의 요점이 **정작 그 사례에서 안 보였다.** 자르는 건 상류 원문뿐이어야 한다.
    // 자르는 대상이 `body`(상류 원문)이고, `reason` 은 해설을 **앞에** 이어 붙인다.
    const noteFirst = noteVisible && bodyKept && bounded;
    const redacted = /fallbackReason\(/.test(block);
    // ★사유는 lastError 에서 온다 — 문구를 새로 짓지 않는다(어댑터가 낸 것을 그대로).
    const fromAdapter = /errorDetail\(lastError\)/.test(block);

    // ③ provider 이름으로 분기하는 자리가 고지 조립에 없다.
    const vendorBranch = /(google|gemini|anthropic|codex|openrouter)/i.test(block);

    // ② 동작 — 재액터가 실제로 토큰을 지우는가(문자열 존재가 아니라 실행으로).
    const probe = `400 upstream said Authorization: Bearer sk-or-v1-${"a".repeat(40)} failed`;
    const cleaned = redactSecrets(probe);
    const wiped =
      !cleaned.includes(`sk-or-v1-${"a".repeat(40)}`) &&
      // ★조립을 **통과시켜서도** 확인한다 — 재액터가 조립 안에 실제로 있는지.
      !fallbackReason(probe).includes(`sk-or-v1-${"a".repeat(40)}`);

    return [
      assert(
        "★★폴백 고지가 **사유를 싣는다** — 없으면 사용자는 오타와 기능미지원을 구분할 수 없고, 원격 인스턴스는 로그도 못 본다",
        block !== "" && carries && fromAdapter && noteFirst && noDoubleNote,
        block === ""
          ? "★고지 블록을 못 찾음"
          : `485자 오류 → ${assembled.length}자 · 첫머리="${assembled.slice(0, 24)}…" · 원문잔존=${String(bodyKept)} · 제품안내 해설=${String(detailCarries)} · 이중해설(짧은본문 ${short.length}자)=${countNote(doubled)}회`,
      ),
      assert(
        "★★그 사유가 **재액터를 지난다** — 상류 오류 본문엔 요청 헤더가 섞여 나올 수 있고, 이 문장은 화면과 기록으로 간다",
        redacted && wiped,
        `조립부 redactSecrets=${String(redacted)} · 실행 검증(토큰 지워짐)=${String(wiped)}`,
      ),
      assert(
        "★고지 조립에 **provider 이름 분기가 없다** — 사유는 어댑터가 낸 것을 그대로 옮긴다(한 provider 만 고치면 다음 provider 에서 같은 침묵이 난다)",
        !vendorBranch,
        vendorBranch ? "★벤더 이름이 조립부에 있다" : "벤더 분기 0",
      ),
    ];
  },
};
