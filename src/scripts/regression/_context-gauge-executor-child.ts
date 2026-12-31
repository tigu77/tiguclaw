/** `context-gauge` 의 자식 — 외부 실행기 턴: 점유율은 «—»(턴 합계뿐), 횟수는 «더 있을 수 있음», 실패한 턴은 아무것도 안 바꾼다. */
import { check, done, mock, rt, run, use, wire, writeMockPlugin } from "./_executor-harness.js";
import { readGauge } from "../../core/context-gauge.js";
import { resetThreadContext } from "../../store/thread-reset.js";
import { readCompactions } from "../../store/thread-compactions.js";

writeMockPlugin("regr-exec");
let ok = false;
use("regr-exec", mock({ send: async () => (ok ? { ok: true, text: "답", usage: { inputTokens: 9_000, outputTokens: 1 } } : { ok: false, reason: "other", detail: "synthetic" }) as never }));
await wire("regr-exec");
const chain = [rt.parseModelSpecList("ex:m1")];
const k = "dashboard:g-exec";
const bad = await run({ text: "hi", threadKey: k }, { chain });
check("실행기 실패 턴은 횟수를 «모름» 으로 바꾸지 않는다", bad.error !== undefined && readCompactions(k).exact && readGauge(k).measure === null, readGauge(k));
ok = true;
const r = await run({ text: "hi", threadKey: k }, { chain });
const v = readGauge(k);
check("실행기 턴: 점유율 «—»(턴 합계로 채우지 않는다) · 횟수는 하한", r.out?.text === "답" && v.measure === null && v.seq > 0 && !v.compactions.exact, { v, e: r.error?.message });
// 첫 후보를 여는 동안 초기화되고 실패 → 다음 후보가 성공해도, 지운 턴이라 새 경계의 «확인된 0회» 를 흐리지 않는다.
let nth = 0;
use("regr-exec", mock({
  open: async () => {
    if ((nth += 1) > 1) return undefined as never;
    await new Promise((r) => setTimeout(r, 3));
    resetThreadContext("dashboard", k);
    return { ok: false, reason: "unavailable", detail: "synthetic" } as never;
  },
  send: async () => ({ ok: true, text: "답2", usage: { inputTokens: 1, outputTokens: 1 } }) as never,
}));
const fell = await run({ text: "hi", threadKey: k, channel: "dashboard" }, { chain: [rt.parseModelSpecList("ex:m1"), rt.parseModelSpecList("ex:m2")] });
check("실행기 폴백: 도중에 초기화된 턴은 새 대화의 횟수를 «모름» 으로 바꾸지 않는다", nth === 2 && fell.out?.text?.includes("답2") === true && readCompactions(k).exact && readCompactions(k).count === 0, { nth, e: fell.error?.message, t: fell.out?.text, c: readCompactions(k) });
done();
