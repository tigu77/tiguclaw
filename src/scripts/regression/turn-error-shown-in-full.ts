/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 회귀: **턴 실패 안내는 받은 오류를 다시 자르지 않고, 서버가 자른 것만 생략이라 말한다** (2026-12-28).
 *
 * 사고: 지원하지 않는 추론 강도로 400 이 났는데 화면이 140자에서 끊어 «지원하는 값» 목록이 안 보였다. 서버는 500자까지 보냈다.
 * 비밀값은 종전대로 출구(DB·SSE)가 가리고, 상한을 넘는 글은 서버가 자르기 전에도 가린다.
 * 재는 것: 가짜 어댑터로 실제 `runRegionA` → `publishTurnError` 를 태워 받은 이벤트를, 출구와 같은 직렬화·가림을 거쳐
 *  진짜 대시보드 js(미니 DOM)의 `renderEvent` 에 먹이고 화면 글을 본다(모델 호출 0).
 */
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootUploadDash } from "./_dashboard-upload-dom.js";

const SUPPORTED = `Codex backend request failed: 400 {"error":{"message":"Invalid value: 'ultra'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'."}}`;

export const check: RegressionCheck = {
  name: "turn-error-shown-in-full",
  guards: "모델 턴 실패의 오류가 화면에서 140자로 끊겨 원인·지원 값 목록이 안 보이던 것",
  run: async (): Promise<Assertion[]> => {
    const { __setAdapterForTest, runRegionA } = await import("../../core/llm-runtime/index.js");
    const { getEventBus } = await import("../../core/eventbus.js");
    const { redactSecrets } = await import("../../core/outbound-sanitize.js");
    const { initStore } = await import("../../store/sessions.js");
    const { deleteCooldown } = await import("../../store/cooldowns.js");
    initStore();
    const out: Assertion[] = [];

    const ui = await bootUploadDash();
    ui.dash.run("console.debug = () => {};"); // 미니 DOM 의 콘솔엔 없다(지난 이벤트를 안 그릴 때 제품이 부른다).
    const TK = String(ui.dash.run("activeThreadKey"));
    const seen: any[] = [];
    const unsub = getEventBus().subscribe((e: any) => {
      if (e.type === "llm.turn_error" && e.payload.threadKey === TK) seen.push(e);
    });
    let throwWith: Error = new Error("");
    const restore = __setAdapterForTest(async () => { throw throwWith; });
    /** 실제 발행 → 출구 모양(SSE 프레임)으로 직렬화한 이벤트. */
    const publish = async (msg: string, cause?: string): Promise<any> => {
      deleteCooldown("anthropic");
      throwWith = cause === undefined ? new Error(msg) : new Error(msg, { cause: new Error(cause) });
      try {
        await runRegionA({ text: "probe", threadKey: TK, channel: "cli" as never }, { specs: [{ adapter: "claude", model: "regr", provider: "anthropic" }] });
      } catch { /* 실패가 목적이다 */ }
      return JSON.parse(redactSecrets(JSON.stringify(seen.at(-1))));
    };
    /** 대화 목록에 실린 안내 줄 — 목록(`vtItems`)에서 읽는다(화면 밖 줄은 DOM 에서 떼어진다). */
    const bodies = (): any[] => (ui.dash.run("vtItems.map((it) => it.node)") as any[]).filter((n) => n.classList.contains("local")).map((n) => n.querySelector(".chat-message"));
    let ts = Date.now();
    /** 진짜 `renderEvent` 에 먹이고 **새로 생긴** 안내 글을 돌려준다. */
    const show = (ev: any, at = (ts += 10)): string[] => {
      const before = bodies().length;
      ui.dash.ctx.__ev = { ...ev, ts: at };
      ui.dash.run("renderEvent(__ev)");
      return bodies().slice(before).map((n) => String(n.textContent));
    };
    const CUT = ui.i18n("sys.turnFailed.truncated");
    const EXHAUSTED = ui.i18n("sys.fallback.exhausted");
    const envBefore = process.env.REGR_TURN_ERROR_TOKEN;
    try {
      const head = show(await publish(SUPPORTED))[0] ?? "";
      out.push(assert(
        "★신고 사례: 상태 코드·핵심 문장·마지막 지원 값까지 바로 보이고, 기존 폴백 안내가 이어진다",
        head === `⚠️ claude 턴 실패 — ${SUPPORTED}${EXHAUSTED}`, head,
      ));

      const shapes: Array<[string, string, string?]> = [
        ["일반 글", `connect failed ${"가나다 ".repeat(60)}끝`],
        ["메시지 없는 JSON", `API Error: 500 {"type":"error","code":"${"x".repeat(200)}","request_id":"req_last"}`],
        ["중첩·이스케이프", `API Error: 400 {"error":{"message":"{\\"error\\":{\\"message\\":\\"줄1\\\\n\\\\\\"따옴표\\\\\\" ${"y".repeat(150)}\\"}}"},"who":"$& {next}"}`],
        ["HTML 오류", `502 <html><body><img src=x onerror=alert(1)>${"z".repeat(150)}</body></html>`],
        ["원인·★ 해설", `400 ${"q".repeat(150)}`, "missing thought_signature"],
      ];
      const lost: string[] = [];
      for (const [name, msg, cause] of shapes) {
        const ev = await publish(msg, cause);
        const text = show(ev)[0] ?? "";
        const whole = text.includes(msg) && text.includes(ev.payload.message) && !text.includes(CUT);
        if (!whole || (cause !== undefined && !(text.includes(cause) && text.includes("★ ")))) lost.push(`${name}: ${text}`);
      }
      out.push(assert("★글·JSON·이스케이프·HTML·★해설 어느 모양이든 받은 내용이 그대로 다 보인다", lost.length === 0, lost.length === 0 ? `${shapes.length}종` : lost));
      out.push(assert("오류는 글자로만 들어간다 — HTML 이 요소가 되지 않는다", bodies().length > 0 && bodies().every((n) => n.querySelector("img") === null), `줄 ${bodies().length}`));

      // 상한 — 자른 것은 서버뿐이고, 자른 사실을 말한다. 원문이 스스로 «…» 로 끝난 500자는 잘린 것이 아니다.
      const long = await publish(`API Error: 400 {"error":{"message":"${"가나다 ".repeat(300)}`);
      const longText = show(long)[0] ?? "";
      const own = await publish(`${"n".repeat(499)}…`);
      const ownText = show(own)[0] ?? "";
      out.push(assert(
        "★서버 상한(500자)은 그대로 · 서버가 자른 것만 «뒷부분은 생략» 이라 말한다(원문의 «…» 와 구분)",
        long.payload.message.length === 500 && long.payload.messageTruncated === true && longText.includes(`${long.payload.message}${CUT}`) &&
          own.payload.message.length === 500 && own.payload.messageTruncated === undefined && ownText.includes(own.payload.message) && !ownText.includes(CUT),
        { len: long.payload.message.length, 표식: long.payload.messageTruncated, 화면: longText.slice(-90), 원문줄임: ownText.slice(-60) },
      ));

      // 화면이 더 길게 보여도 가린 채다 — 140자 뒤에 있던 비밀값이 드러나지 않는다.
      process.env.REGR_TURN_ERROR_TOKEN = "synthetic+value/not.a.real.credential";
      const masked = show(await publish(`400 ${"p".repeat(200)} synthetic+value/not.a.real.credential Bearer QZXWVUQZXWVU, supported: low, max`))[0] ?? "";
      out.push(assert(
        "★140자 뒤의 비밀값은 가린 채 보이고, 그 뒤의 지원 값은 남는다",
        masked.includes("[REDACTED") && !/synthetic|QZXW/.test(masked) && masked.includes("supported: low, max"), masked.slice(-140),
      ));

      // 서버 상한에 걸친 비밀 — 자른 뒤에 가리면 반쪽이 화면까지 간다. 공백이 든 값도 본다.
      const half: string[] = [];
      let crossed = 0;
      for (const secret of ["synthetic+value/not.a.real.credential", "synthetic phrase not a real credential"]) {
        process.env.REGR_TURN_ERROR_TOKEN = secret;
        for (let pad = 440; pad <= 498; pad += 2) {
          const head = "원인 ".repeat(200).slice(0, pad);
          if (pad + secret.length > 499) crossed++;
          const ev = await publish(`${head}${secret} ${"t".repeat(120)}`);
          const text = show(ev)[0] ?? "";
          if (/synt/.test(text + JSON.stringify(ev)) || !text.includes(head) || !text.includes(CUT)) half.push(`${pad}: ${text.slice(-60)}`);
        }
      }
      const nested = show(await publish(`${"원인 ".repeat(200).slice(0, 450)} Bearer\nBearer QZXWVUQZXWVUQZXWVU ${"t".repeat(120)}`))[0] ?? "";
      if (nested.includes("QZXW")) half.push(`이어진 라벨: ${nested.slice(-80)}`);
      const fits = await publish(`${"synthetic phrase not a real credential ".repeat(14)}끝`); // 가리니 상한 안 — 잘린 것이 없다.
      if (fits.payload.messageTruncated !== undefined || !fits.payload.message.endsWith("끝")) half.push(`가리면 상한 안: ${fits.payload.message.slice(-60)}`);
      out.push(assert("★상한에 걸친 비밀값은 조각도 안 나가고, 그 앞의 글은 다 보인다", half.length === 0 && crossed > 30, { crossed, half }));

      const base = JSON.parse(JSON.stringify(long));
      const at = (ts += 10);
      const first = show(base, at).length;
      const again = show(base, at).length;
      const stale = show(base, at - 60_000).length;
      const other = show({ ...base, payload: { ...base.payload, threadKey: "dashboard:regr-other" } }).length;
      const endpoint = show({ ...base, payload: { ...base.payload, threadKey: "endpoint:regr:1" } }).length;
      out.push(assert(
        "재생 중복·지난 이벤트·다른 대화·엔드포인트는 종전대로 안 그린다",
        first === 1 && again === 0 && stale === 0 && other === 0 && endpoint === 0, { first, again, stale, other, endpoint },
      ));
    } finally {
      restore();
      unsub();
      deleteCooldown("anthropic");
      if (envBefore === undefined) delete process.env.REGR_TURN_ERROR_TOKEN; else process.env.REGR_TURN_ERROR_TOKEN = envBefore;
    }
    return out;
  },
};
