/**
 * 회귀: **HTTP 엔드포인트가 받은 글을 글자 그대로 넣는다** (2026-12-31, docs/decisions/2026-12-31-v0960-dev-sync-prep.md).
 *
 * 종전엔 `$BODY`·`$ARGUMENTS`·`$QUERY` 를 차례로 문자열로 바꿨다. 그래서 본문 속 `$&`·`$$` 가 JS 치환 표식으로 읽혀
 * 다른 글이 됐고, 본문에 적힌 `$QUERY` 는 다음 치환이 쿼리로 또 바꿨다.
 *
 * 등급: **동작** — 제품의 `expandEndpoint` 가 임시 정의 파일을 펼친 결과로 본다.
 */
import { expandTemplate } from "./_endpoint-template.js";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const SPECIAL = "a$&b$$c$`d$'e$1f$<g>h";
const MARKS = "$BODY|$ARGUMENTS|$QUERY";

export const check: RegressionCheck = {
  name: "endpoint-template-literal",
  guards: "엔드포인트에 보낸 글 속 $&·$$ 가 다른 글로 바뀌거나, 글 속 $QUERY·$ARGUMENTS 가 다시 치환되던 것",
  run: async (): Promise<Assertion[]> => {
    const cases: [name: string, template: string, body: string, query: string, want: string][] = [
      ["★본문 속 치환 표식이 그대로 들어간다", "[$BODY][$ARGUMENTS]", SPECIAL, "", `[${SPECIAL}][${SPECIAL}]`],
      ["★쿼리 속 치환 표식이 그대로 들어간다", "[$QUERY]", "", `q=${SPECIAL}`, `[?q=${SPECIAL}]`],
      ["★본문 속 $BODY·$ARGUMENTS·$QUERY 는 다시 바뀌지 않는다", "[$BODY][$ARGUMENTS][$QUERY]", MARKS, "x=1", `[${MARKS}][${MARKS}][?x=1]`],
      ["★쿼리 속 $BODY·$ARGUMENTS·$QUERY 는 다시 바뀌지 않는다", "[$QUERY][$BODY]", "본문", `q=${MARKS}`, `[?q=${MARKS}][본문]`],
      ["★인증값은 본문이 $QUERY 를 담아도 들어가지 않는다", "[$BODY][$QUERY]", "$QUERY", "token=probeSECRET&b=1", "[$QUERY][?b=1&__auth_removed=1]"],
      ["같은 표식을 여러 번 쓰면 모두 바뀌고, 받은 글의 앞뒤 공백과 줄바꿈은 그대로다", "$BODY|$BODY|$QUERYx", " a\n ", "", " a\n | a\n |x"],
    ];
    return Promise.all(
      cases.map(async ([name, template, body, query, want]) => {
        const got = await expandTemplate(template, { body, query });
        return assert(name, got === want, JSON.stringify(got));
      }),
    );
  },
};
