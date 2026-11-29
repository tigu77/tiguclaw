/**
 * 자식 프로브 — `gateway-error-no-internal-detail` 이 빈 전용 홈(`TIGUCLAW_HOME`·`HOME`·`TMPDIR`)으로 띄운다.
 *
 * `/v1/chat/completions` 핸들러(`serveGatewayChat`)를 **실제로 부른다**. 모델 호출은 `__setAdapterForTest` 로
 *  갈아끼워 합성 예외(가짜 경로·스택)·정상 답·빈 답을 낸다 — 네트워크는 막아 두고 몇 번 불렸는지만 센다.
 *  본문 읽기 I/O 는 합성 예외를 내는 스트림으로, 첨부 저장 I/O 는 첨부 폴더 자리를 파일로 막아 만든다.
 *  판정은 부모가 한다(여기는 관측만).
 *
 * ★설정을 덮어쓰고 첨부 폴더를 지우므로, **부모가 넘긴 임시 루트(`GATEWAY_PROBE_ROOT`) 안이 아니면 아무것도 건드리지
 *  않고 끝난다** — 단독 실행하면 기본 홈이 사용자 홈이다(검토 R1). 저장소·경로 모듈은 그 확인 뒤에 불러온다.
 */
import { Readable } from "node:stream";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type http from "node:http";

const ROOT = process.env.GATEWAY_PROBE_ROOT ?? "";
/** 실경로 기준으로 루트 **안쪽**인가(없는 경로는 있는 조상까지 올라가 판정 — macOS `/var` ↔ `/private/var`). */
const insideRoot = (p: string): boolean => {
  if (ROOT === "" || p === "" || !existsSync(ROOT)) return false;
  let probe = path.resolve(p);
  const rest: string[] = [];
  while (!existsSync(probe)) {
    rest.unshift(path.basename(probe));
    const up = path.dirname(probe);
    if (up === probe) return false;
    probe = up;
  }
  const real = path.join(realpathSync(probe), ...rest);
  return real.startsWith(realpathSync(ROOT) + path.sep);
};
const refuse = (why: string): never => {
  console.error(`probe refused: ${why} — 부모 회귀(gateway-error-no-internal-detail)로만 돈다`);
  process.exit(2);
};
for (const k of ["TIGUCLAW_HOME", "HOME", "TMPDIR"]) {
  if (!insideRoot(process.env[k] ?? "")) refuse(`${k} 가 임시 루트 밖`);
}
const { initStore } = await import("../../store/sessions.js");
const { getPaths } = await import("../../core/paths.js");
const { createEventBus } = await import("../../core/eventbus.js");

/** 합성 예외에만 들어 있는 표식 — 응답·프레임·이벤트·로그에 이 글자가 보이면 원문이 샌 것이다. */
const MARK = "/Users/synthetic-probe-user/.tiguclaw/data/SYNTH-GATEWAY-SECRET.db";
const synthetic = (): Error => {
  const e = new Error(`ENOENT: no such file or directory, open '${MARK}'`);
  e.stack = `Error: ENOENT: no such file or directory, open '${MARK}'\n    at Object.openSync (node:fs:573:3)\n    at probe (${MARK}:1:1)`;
  return e;
};

let fetchCalls = 0;
(globalThis as unknown as { fetch: unknown }).fetch = async () => {
  fetchCalls += 1;
  throw new Error("network disabled in probe");
};

const TOKEN = "probe-gateway-token";
process.env.LLM_GATEWAY_TOKEN = TOKEN;
process.env.LLM_GATEWAY_MAX_CONCURRENCY = "1"; // 반납이 빠지면 다음 요청이 429 로 보인다.

interface Captured { status: number | null; body: string; ended: boolean; escaped?: string; attempts: number; attachments: number }

const fakeRes = (): { res: http.ServerResponse; out: Captured } => {
  const out: Captured = { status: null, body: "", ended: false, attempts: 0, attachments: 0 };
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(status: number) {
      out.status = status;
      res.headersSent = true;
      return res;
    },
    write(chunk: unknown) {
      out.body += String(chunk);
      return true;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) out.body += String(chunk);
      out.ended = true;
      res.writableEnded = true;
      return res;
    },
  };
  return { res: res as unknown as http.ServerResponse, out };
};

const reqOf = (stream: Readable, headers: Record<string, string>): http.IncomingMessage => {
  (stream as unknown as { headers: Record<string, string> }).headers = headers;
  return stream as unknown as http.IncomingMessage;
};
const jsonReq = (raw: string, auth = `Bearer ${TOKEN}`, extra: Record<string, string> = {}): http.IncomingMessage => {
  const buf = Buffer.from(raw, "utf8");
  return reqOf(Readable.from(buf.length > 0 ? [buf] : []), { "content-length": String(buf.length), authorization: auth, ...extra });
};
/** 본문 수신 중 깨지는 요청 — 읽기 I/O 실패(원문에 표식). */
const brokenReq = (): http.IncomingMessage =>
  reqOf(new Readable({ read() { this.destroy(synthetic()); } }), { authorization: `Bearer ${TOKEN}` });

type Mode = "ok" | "fail" | "empty" | "fail-first";
let mode: Mode = "ok";
let attempts = 0;
let lastAttachments = 0;

void (async () => {
  const p = getPaths();
  for (const [k, v] of Object.entries({ home: p.home, data: p.data, settings: p.settings, attachmentsDir: p.attachmentsDir })) {
    if (!insideRoot(v)) refuse(`${k} 가 임시 루트 밖`);
  }
  initStore();
  writeFileSync(p.settings, JSON.stringify({ models: { default: "probe", profiles: { probe: { pool: ["anthropic:claude-sonnet-5"] } } } }), "utf8");
  const { __setAdapterForTest } = await import("../../core/llm-runtime/index.js");
  const restore = __setAdapterForTest(async (_adapter, input) => {
    attempts += 1;
    lastAttachments = input.attachments?.length ?? 0;
    if (mode === "fail" || (mode === "fail-first" && attempts === 1)) throw synthetic();
    if (mode === "empty") return { text: "" };
    return { text: "PROBE_OK", model: "probe-served" };
  });
  const gw = (await import(new URL("../../../plugins/http-bridge/routes-gateway.ts", import.meta.url).href)) as {
    serveGatewayChat: (ctx: never) => Promise<void>;
    GATEWAY_MODEL_FAILURE_TEXT: string;
  };
  const bus = createEventBus();
  const events: Array<Record<string, unknown>> = [];
  bus.subscribe((ev) => { if (ev.type === "gateway.call") events.push(ev.payload); });

  const call = async (m: Mode, req: http.IncomingMessage): Promise<Captured> => {
    mode = m;
    attempts = 0;
    lastAttachments = 0;
    const { res, out } = fakeRes();
    const url = new URL("http://127.0.0.1/v1/chat/completions");
    try {
      await gw.serveGatewayChat({ req, res, url, pathname: url.pathname, channelName: "http-bridge", bus } as never);
    } catch (e) {
      out.escaped = e instanceof Error ? e.name : "unknown";
    }
    out.attempts = attempts;
    out.attachments = lastAttachments;
    return out;
  };
  const chat = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ messages: [{ role: "user", content: "probe hello" }], ...extra });
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const image = (n: number): string =>
    JSON.stringify({
      messages: [{ role: "user", content: [{ type: "text", text: "see" }, ...Array.from({ length: n }, () => ({ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }))] }],
    });

  const r: Record<string, Captured> = {};
  r.unauthorized = await call("ok", jsonReq(chat(), "Bearer wrong"));
  r.okJson = await call("ok", jsonReq(chat()));
  r.okStream = await call("ok", jsonReq(chat({ stream: true })));
  const evOkStart = events.length;
  r.failJson = await call("fail", jsonReq(chat()));
  r.failStream = await call("fail", jsonReq(chat({ stream: true })));
  const failEvents = events.slice(evOkStart).filter((e) => e.phase === "done");
  r.afterFail = await call("ok", jsonReq(chat())); // 상한 1 — 반납이 빠졌으면 429.
  r.empty = await call("empty", jsonReq(chat()));
  r.requiredText = await call("ok", jsonReq(chat({ tools: [{ type: "function", function: { name: "probe_fn", parameters: { type: "object" } } }], tool_choice: "required" })));
  r.badJson = await call("ok", jsonReq("{"));
  r.notObject = await call("ok", jsonReq("[]"));
  r.tooLarge = await call("ok", jsonReq(chat(), `Bearer ${TOKEN}`, { "content-length": String(200 * 1024 * 1024) }));
  r.bodyIo = await call("ok", brokenReq());
  r.imageOk = await call("ok", jsonReq(image(1)));
  r.imageTooMany = await call("ok", jsonReq(image(11)));
  // 첨부 저장 I/O 실패 — 첨부 폴더 자리를 파일로 막는다(오류 원문엔 이 홈의 경로가 들어 있다).
  rmSync(p.attachmentsDir, { recursive: true, force: true });
  mkdirSync(p.data, { recursive: true });
  writeFileSync(p.attachmentsDir, "blocked");
  r.imageIo = await call("ok", jsonReq(image(1)));
  rmSync(p.attachmentsDir, { force: true });
  r.afterIo = await call("ok", jsonReq(chat()));
  // 풀 안 폴백 — 첫 후보가 던지면 둘째로 가서 성공한다(게이트웨이 catch 는 끝까지 실패한 것만 본다).
  process.env.LLM_GATEWAY_MODELS = "anthropic:claude-sonnet-5,anthropic:claude-opus-5-5";
  r.fallback = await call("fail-first", jsonReq(chat()));
  delete process.env.LLM_GATEWAY_MODELS;
  restore();

  // 입력 오류의 **종전 안내 전문** — 같은 런타임의 파서 문구 · 번역 문구에 실제 한도를 넣은 것(검토 R1: 접두사만 보면 설명이 빠져도 통과).
  const { translate } = await import("../../core/i18n.js");
  const hb = (await import(new URL("../../../plugins/http-bridge/http-body.ts", import.meta.url).href)) as { BODY_LIMIT_ATTACHMENTS: number };
  const att = (await import(new URL("../../../plugins/http-bridge/attachments.ts", import.meta.url).href)) as { ATTACH_MAX_COUNT: number };
  let parserText = "";
  try { JSON.parse("{"); } catch (e) { parserText = e instanceof Error ? e.message : ""; }
  const expected = {
    badJson: `invalid body: ${parserText}`,
    tooLarge: `invalid body: ${translate("srv.body.tooLarge", { mib: Math.floor(hb.BODY_LIMIT_ATTACHMENTS / (1024 * 1024)) })}`,
    imageTooMany: `image parse failed: ${translate("srv.attach.tooMany", { n: att.ATTACH_MAX_COUNT })}`,
  };

  console.log("__J__" + JSON.stringify({ mark: MARK, home: p.home, fixed: gw.GATEWAY_MODEL_FAILURE_TEXT, fetchCalls, r, failEvents, allGatewayEvents: events, expected }));
})().catch((e: unknown) => {
  console.error(`probe crashed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exitCode = 1;
});
