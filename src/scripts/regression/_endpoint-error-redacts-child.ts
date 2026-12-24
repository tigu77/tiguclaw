/**
 * 자식 프로브 — 브리지를 **이 프로세스 안에** 띄우고 커스텀 엔드포인트를 실제 HTTP 로 부른다. 결과는 `__J__` JSON 한 줄.
 * (부모 `endpoint-error-redacts-secrets.ts`. 포트를 열고 홈을 바꾸므로 자식에서만 한다.)
 *
 * 모델 호출은 `__setAdapterForTest` 로 바꾼다 — 실패 모드면 **합성 비밀 값**이 든 예외를 던진다. 네트워크·실모델 0.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated, pinModelForTest } from "./_framework.js";
import { freePort } from "./_probe-helpers.js";

assertIsolated();
pinModelForTest("anthropic:claude-sonnet-5"); // 이 프로세스만의 하위 홈 + 프로파일 고정(모델은 아래 주입이 받는다).
const port = await freePort();
process.env.HTTP_BRIDGE_PORT = String(port);
const TOKEN = "regr-endpoint-error-admin";
process.env.HTTP_BRIDGE_TOKEN = TOKEN;
/** 합성 비밀 — 이름이 비밀 키 패턴(`KEY`)에 맞고 값이 충분히 길다(= `redactSecrets` 가 가려야 하는 값). */
const SECRET_ENV = "REGR_ENDPOINT_PROBE_API_KEY";
const SECRET = "synthetic-endpoint-secret-7f3a9c41";
process.env[SECRET_ENV] = SECRET;
/** 사유 중 비밀이 아닌 부분 — 가린 뒤에도 남아야 한다(호출 앱이 실패 이유를 안다). */
const REASON_MARK = "SYNTH-UPSTREAM-FAILURE";

const { initStore } = await import("../../store/sessions.js");
const { getPaths } = await import("../../core/paths.js");
initStore();
mkdirSync(getPaths().commonEndpoints, { recursive: true });
writeFileSync(
  path.join(getPaths().commonEndpoints, "regr-endpoint-error.md"),
  "---\npath: /regr-endpoint-error\nmethod: POST\nmode: restricted\n---\n본문\n",
);

let mode: "ok" | "fail" = "ok";
let attempts = 0;
const { __setAdapterForTest } = await import("../../core/llm-runtime/index.js");
const restore = __setAdapterForTest(async () => {
  attempts += 1;
  if (mode === "fail") throw new Error(`${REASON_MARK}: upstream rejected credential ${SECRET}`);
  return { text: "PROBE_OK" };
});

const { default: HttpBridge } = (await import(new URL("../../../plugins/http-bridge/index.ts", import.meta.url).href)) as {
  default: new () => {
    startChannel: (h: () => Promise<void>) => Promise<void>;
    startObserver: (b: unknown) => Promise<void>;
    stop: () => Promise<void>;
  };
};
const bridge = new HttpBridge();
await bridge.startChannel(async () => {});
// 관측 경로도 제품과 같이 붙인다 — `endpoint.call` 완료 이벤트(대시보드 엔드포인트 뷰)에 실패 사유가 실린다.
// 버스에 실린 payload 를 그대로 모은다(SSE fan-out 의 가림을 지나기 전 — 다른 구독자가 받는 그 값).
const { getEventBus } = await import("../../core/eventbus.js");
const bus = getEventBus();
await bridge.startObserver(bus);
const epEvents: Record<string, unknown>[] = [];
bus.subscribe((ev) => {
  if (ev.type === "endpoint.call") epEvents.push(ev.payload);
});

const call = async (
  m: "ok" | "fail",
  stream: boolean,
): Promise<{ status: number; body: string; attempts: number; events: Record<string, unknown>[] }> => {
  mode = m;
  attempts = 0;
  const from = epEvents.length;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/regr-endpoint-error${stream ? "?stream=1" : ""}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.text();
    // 완료 이벤트는 응답 종료 전(동기)에 발행된다 — 한 틱 양보해 같은 호출의 늦은 발행도 이 호출 몫으로 모은다.
    await new Promise((r) => setImmediate(r));
    return { status: res.status, body, attempts, events: epEvents.slice(from) };
  } catch (e) {
    return { status: 0, body: e instanceof Error ? e.message : String(e), attempts, events: epEvents.slice(from) };
  }
};

const r = {
  ok: await call("ok", false),
  fail: await call("fail", false),
  failStream: await call("fail", true),
};
restore();
await bridge.stop();
process.stdout.write(`\n__J__${JSON.stringify({ secret: SECRET, secretEnv: SECRET_ENV, reasonMark: REASON_MARK, r })}\n`);
process.exit(0);
