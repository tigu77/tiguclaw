/**
 * 자식 프로브 — 조각 업로드 라우트의 **토큰 등급**과 **첨부 서빙 스트림**(부모 `bridge-upload-roles.ts`·`bridge-upload-serve.ts`).
 * 인자 `roles` | `serve`. 브리지를 이 프로세스 안에 임시 홈·임시 포트로 띄운다.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertIsolated } from "./_framework.js";
import { childCollector } from "./_child-checks.js";
import { freePort } from "./_probe-helpers.js";

assertIsolated();
const mode = process.argv[2];
const home = fs.mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "upl-edge-"));
process.env.TIGUCLAW_HOME = home;
const port = await freePort();
process.env.HTTP_BRIDGE_PORT = String(port);
process.env.HTTP_BRIDGE_TOKEN = "regr-upload-edge-admin";
const { initStore } = await import("../../store/sessions.js");
const { issueToken } = await import("../../store/bridge-tokens.js");
initStore();
const { default: HttpBridge } = (await import(new URL("../../../plugins/http-bridge/index.ts", import.meta.url).href)) as {
  default: new () => { startChannel: (h: () => Promise<void>) => Promise<void>; stop: () => Promise<void> };
};
const bridge = new HttpBridge();
let handled = 0;
await bridge.startChannel(async () => { handled++; });
const { check, done } = childCollector();
const url = (p: string): string => `http://127.0.0.1:${port}${p}`;

try {
  if (mode === "roles") {
    const read = issueToken("regr-upl-read", "read").token;
    const write = issueToken("regr-upl-write", "write").token;
    const hit = async (method: string, p: string, token: string, body?: BodyInit): Promise<{ status: number; required?: unknown }> => {
      const r = await fetch(url(p), { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body !== undefined ? { body } : {}) });
      const b = (await r.json().catch(() => ({}))) as { required?: unknown };
      return { status: r.status, required: b.required };
    };
    const id = "a".repeat(32);
    const rows = {
      create: await hit("POST", "/uploads", read, JSON.stringify({ threadKey: "dashboard:x", filename: "f", bytes: 10 })),
      release: await hit("POST", "/uploads/release", read, JSON.stringify({ bootId: "x", ids: [id] })),
      chunk: await hit("PUT", `/uploads/${id}?offset=0`, read, new Uint8Array(4)),
    };
    check("read 토큰: /uploads·/uploads/release·PUT /uploads/<id> 전부 403 required=write", Object.values(rows).every((r) => r.status === 403 && r.required === "write"), rows);
    const staging = path.join(home, "data", "upload-staging");
    check("read 토큰 거절은 부작용 0 — 스테이징 폴더조차 안 생김", !fs.existsSync(staging) || fs.readdirSync(staging).every((n) => fs.readdirSync(path.join(staging, n)).length === 0), fs.existsSync(staging) ? fs.readdirSync(staging) : "없음");
    const ctl = {
      release: await hit("POST", "/uploads/release", write, JSON.stringify({ bootId: "x", ids: [id] })),
      chunk: await hit("PUT", `/uploads/${id}?offset=0`, write, new Uint8Array(4)),
    };
    check("대조군 — write 토큰은 게이트를 지난다(release 200 · 없는 id 조각 404)", ctl.release.status === 200 && ctl.chunk.status === 404, ctl);
  } else {
    const dir = path.join(home, "data", "attachments", "http-bridge", "20261212");
    fs.mkdirSync(dir, { recursive: true });
    const big = crypto.randomBytes(3 * 1024 * 1024 + 17);
    fs.writeFileSync(path.join(dir, "big.png"), big);
    fs.writeFileSync(path.join(dir, "page.html"), "<script>alert(1)</script>");
    fs.mkdirSync(path.join(dir, "sub.png"));
    const outside = path.join(home, "secret.txt");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(dir, "link.txt"));
    const get = async (rel: string): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> => {
      const r = await fetch(url(`/attachments/${rel}`), { headers: { Authorization: "Bearer regr-upload-edge-admin" } });
      return { status: r.status, headers: Object.fromEntries(r.headers.entries()), body: Buffer.from(await r.arrayBuffer()) };
    };
    const sha = (b: Buffer): string => crypto.createHash("sha256").update(b).digest("hex");
    const png = await get("http-bridge/20261212/big.png?name=%EA%B7%B8%EB%A6%BC.png");
    check("서빙: 200 · 본문 바이트 동일 · Content-Length = 파일 크기", png.status === 200 && sha(png.body) === sha(big) && png.headers["content-length"] === String(big.length), { status: png.status, len: png.headers["content-length"], got: png.body.length });
    const want = {
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'; img-src 'self' data:",
      "cache-control": "private, max-age=86400",
      "content-disposition": "inline; filename=\"big.png\"; filename*=UTF-8''%EA%B7%B8%EB%A6%BC.png",
    };
    check("서빙: 헤더 불변(타입·nosniff·CSP sandbox·캐시·원래 이름)", Object.entries(want).every(([k, v]) => png.headers[k] === v), png.headers);
    const html = await get("http-bridge/20261212/page.html");
    check("서빙: 모르는 확장자는 octet-stream + attachment", html.status === 200 && html.headers["content-type"] === "application/octet-stream" && (html.headers["content-disposition"] ?? "").startsWith("attachment;") && html.body.toString() === "<script>alert(1)</script>", html.headers);
    const [missing, sub, link, trav] = await Promise.all([get("http-bridge/20261212/none.png"), get("http-bridge/20261212/sub.png"), get("http-bridge/20261212/link.txt"), get("..%2F..%2Fsecret.txt")]);
    check("서빙: 없음 404 · 폴더 404 · 밖을 가리키는 링크 403 · 경로 탈출 403", missing.status === 404 && sub.status === 404 && link.status === 403 && trav.status === 403, [missing.status, sub.status, link.status, trav.status]);
  }
} catch (e) {
  check("자식 프로브가 예외 없이 끝났다", false, e instanceof Error ? `${e.message}\n${e.stack}` : String(e));
}
check("핸들러는 불리지 않았다", handled === 0, handled);
await bridge.stop().catch(() => {});
done();
