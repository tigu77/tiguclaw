/**
 * 회귀: **대용량 첨부 — 대시보드 프록시** (2026-12-12 설계 §2-3 · §11-6).
 *
 *  ① `POST /api/uploads`·`/api/uploads/release` — 64KiB 까지는 브리지로(토큰은 프록시가 붙인다) · 64KiB+1 은 413(선언 길이·chunked 둘 다) · 브리지 호출 0
 *  ② `PUT /api/uploads/<id>` — CSRF 교차 출처는 403(브리지 호출 0) · **순수 파이프**: 브라우저가 본문을 다 보내기 전에 브리지가 앞부분을 받는다 ·
 *     Authorization/Content-Type/Content-Length·쿼리 전달 · 응답 그대로
 *  ③ 브라우저 단절 → 상류 요청이 끊긴다(브리지 쪽 요청이 완료 전에 닫힘)
 *  ④ 브리지가 본문 수신 전에 답하면(413) 그 답을 전달하고 `Connection: close`
 *  ⑤ `proxyRaw` 스트림화 — 첨부·플러그인 데이터·아이콘의 상태·Content-Type·Cache-Control(기본값 포함)·안전 헤더·바이트 그대로 + 본문이 끝나기 전에 앞부분이 도착
 * 등급: **동작**. 진짜 대시보드 프로세스 + 가짜 브리지(임시 홈·빈 포트·합성 토큰). 라이브 데몬·실제 브리지에 닿지 않는다.
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { stopFixtureProcess, removeFixtureHome } from "./_guard-fixture-process.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const tsxCli = (): string =>
  path.join(path.dirname(createRequire(import.meta.url).resolve("tsx/package.json")), "dist/cli.mjs");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, ms = 3000): Promise<boolean> => {
  for (let i = 0; i < ms / 20 && !pred(); i += 1) await sleep(20);
  return pred();
};
const TOKEN = "regression-upload-proxy";
const KiB = 1024;

type Seen = { method: string; url: string; auth?: string; ct?: string; cl?: string; got: number; complete: boolean; closedEarly: boolean; body: string };

/** 원시 HTTP 요청 — 본문을 나눠 보내고, 도중에 끊을 수 있게. */
const rawRequest = (port: number, opts: { method: string; path: string; headers?: Record<string, string> }) => {
  const resp: { status?: number; headers?: http.IncomingHttpHeaders; body: string; done: boolean; error?: string } = { body: "", done: false };
  const req = http.request({ host: "127.0.0.1", port, method: opts.method, path: opts.path, headers: opts.headers, agent: false }, (r) => {
    resp.status = r.statusCode;
    resp.headers = r.headers;
    r.setEncoding("utf8");
    r.on("data", (c: string) => { resp.body += c; });
    r.on("end", () => { resp.done = true; });
  });
  req.on("error", (e) => { resp.error = e.message; });
  return { req, resp };
};

export const check: RegressionCheck = {
  name: "dashboard-upload-proxy",
  guards:
    "업로드 프록시가 본문을 모으거나(파일 크기만큼 메모리) 무상한으로 읽음 · 브라우저 단절이 브리지 쓰기를 남김 · 조기 응답을 못 전함 · CSRF 우회 · 첨부/플러그인 바이트 프록시의 상태·헤더가 바뀜",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const seen: Seen[] = [];
    const bridge = http.createServer((req, res) => {
      const u = req.url ?? "";
      const s: Seen = { method: req.method ?? "", url: u, auth: req.headers.authorization, ct: req.headers["content-type"], cl: req.headers["content-length"], got: 0, complete: false, closedEarly: false, body: "" };
      seen.push(s);
      req.on("data", (c: Buffer) => { s.got += c.length; if (s.body.length < 200) s.body += c.toString("utf8").slice(0, 200); });
      req.on("end", () => { s.complete = true; });
      req.on("close", () => { if (!s.complete) s.closedEarly = true; });
      if (u.startsWith("/uploads/early")) {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "chunk too large", code: "chunk-too-large" }));
        return;
      }
      if (req.method === "PUT" && u.startsWith("/uploads/")) {
        req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ size: s.got })); });
        return;
      }
      if (req.method === "POST" && (u === "/uploads" || u === "/uploads/release")) {
        req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ ok: true, path: u })); });
        return;
      }
      if (u.startsWith("/attachments/")) {
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox", "Content-Disposition": "inline" });
        res.write("HEAD-");
        setTimeout(() => res.end("TAIL"), 500);
        return;
      }
      if (u.startsWith("/plugin-data/")) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); // Cache-Control 없음 → 프록시 기본값
        res.end("no such tile");
        return;
      }
      if (u.startsWith("/plugin-icon")) {
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=60" });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => bridge.listen(0, "127.0.0.1", r));
    const bridgePort = (bridge.address() as { port: number }).port;
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const home = mkdtempSync(path.join(tmpdir(), "tiguclaw-regression-uploadproxy-"));
    const child = spawn(process.execPath, [tsxCli(), path.join(REPO, "packages/dashboard/index.ts")], {
      cwd: home,
      detached: process.platform !== "win32",
      env: { ...process.env, TIGUCLAW_HOME: home, DASHBOARD_PORT: String(port), DASHBOARD_HOST: "127.0.0.1", HTTP_BRIDGE_HOST: "127.0.0.1", HTTP_BRIDGE_PORT: String(bridgePort), HTTP_BRIDGE_TOKEN: TOKEN },
      stdio: "ignore",
    });
    try {
      let up = false;
      for (let i = 0; i < 100 && !up; i += 1) {
        await sleep(100);
        try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(300) }); up = true; } catch { /* 아직 */ }
      }
      out.push(assert("대시보드 프로세스가 실제로 뜬다(검사 전제)", up, up ? `127.0.0.1:${port}` : "★기동 실패"));
      if (!up) return out;
      const base = `http://127.0.0.1:${port}`;

      // ① 64KiB 상한.
      const exact = JSON.stringify({ pad: "x".repeat(64 * KiB - 10) }); // 정확히 64KiB
      const okR = await fetch(`${base}/api/uploads`, { method: "POST", headers: { "Content-Type": "application/json" }, body: exact });
      const okBody = await okR.json() as Record<string, unknown>;
      const okSeen = seen.find((s) => s.url === "/uploads");
      const before = seen.length;
      const over = Buffer.alloc(64 * KiB + 1, 0x61);
      const r413 = await fetch(`${base}/api/uploads`, { method: "POST", headers: { "Content-Type": "application/json" }, body: over });
      await r413.text();
      const r413rel = await fetch(`${base}/api/uploads/release`, { method: "POST", headers: { "Content-Type": "application/json" }, body: over });
      await r413rel.text();
      // chunked(길이 선언 없음)로 넘기면 세다가 끊는다.
      const chunked = rawRequest(port, { method: "POST", path: "/api/uploads", headers: { "Content-Type": "application/json", "Transfer-Encoding": "chunked" } });
      chunked.req.write(Buffer.alloc(40 * KiB, 0x61));
      chunked.req.write(Buffer.alloc(30 * KiB, 0x61));
      chunked.req.end();
      await until(() => chunked.resp.status !== undefined || chunked.resp.error !== undefined);
      const relOk = await fetch(`${base}/api/uploads/release`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ bootId: "b", ids: ["x"] }) });
      const relBody = await relOk.json() as Record<string, unknown>;
      const relSeen = seen.find((s) => s.url === "/uploads/release");
      out.push(assert(
        "★① 생성·회수 POST — 정확히 64KiB 는 브리지로(토큰은 프록시가 붙임) · 64KiB+1(선언 길이)·chunked 70KiB 는 413 이고 브리지 호출 0",
        okR.status === 200 && okBody.path === "/uploads" && okSeen !== undefined && okSeen.got === 64 * KiB && okSeen.auth === `Bearer ${TOKEN}` &&
          r413.status === 413 && r413rel.status === 413 && chunked.resp.status === 413 &&
          relOk.status === 200 && relBody.path === "/uploads/release" && relSeen !== undefined && relSeen.body.includes('"ids":["x"]') &&
          seen.slice(before).filter((s) => s.url !== "/uploads/release").length === 0,
        { ok: okR.status, got: okSeen?.got, auth: okSeen?.auth, over: r413.status, overRel: r413rel.status, chunked: chunked.resp.status ?? chunked.resp.error, rel: relOk.status, extra: seen.slice(before).map((s) => s.url) },
      ));

      // ② CSRF — 교차 출처 PUT 은 403, 브리지 호출 0.
      const n0 = seen.length;
      const csrf = await fetch(`${base}/api/uploads/u1?offset=0`, { method: "PUT", headers: { Origin: "https://evil.example", "Content-Type": "application/octet-stream" }, body: Buffer.from("abc") });
      await csrf.text();
      const csrf2 = await fetch(`${base}/api/uploads/u1?offset=0`, { method: "PUT", headers: { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/octet-stream" }, body: Buffer.from("abc") });
      await csrf2.text();
      out.push(assert("★② 교차 출처 PUT(Origin·Sec-Fetch-Site 둘 다) → 403 · 브리지 호출 0", csrf.status === 403 && csrf2.status === 403 && seen.length === n0,
        { origin: csrf.status, site: csrf2.status, bridgeCalls: seen.length - n0 }));

      // ② 순수 파이프 — 앞 절반을 보낸 채 기다리면 브리지가 이미 받는다.
      const half = 32 * KiB;
      const p = rawRequest(port, { method: "PUT", path: "/api/uploads/stream1?offset=0", headers: { "Content-Type": "application/octet-stream", "Content-Length": String(half * 2) } });
      p.req.write(Buffer.alloc(half, 0x62));
      const streamed = await until(() => (seen.find((s) => s.url === "/uploads/stream1?offset=0")?.got ?? 0) >= half, 3000);
      const gotBeforeEnd = seen.find((s) => s.url === "/uploads/stream1?offset=0")?.got ?? 0;
      p.req.end(Buffer.alloc(half, 0x62));
      await until(() => p.resp.done || p.resp.error !== undefined);
      const ps = seen.find((s) => s.url === "/uploads/stream1?offset=0");
      out.push(assert(
        "★② PUT 은 순수 파이프 — 브라우저가 본문을 다 보내기 전에 브리지가 앞 절반을 이미 받음 · 토큰·Content-Type·Content-Length·쿼리 전달 · 브리지 응답 그대로",
        streamed && gotBeforeEnd >= half && gotBeforeEnd < half * 2 && ps !== undefined && ps.auth === `Bearer ${TOKEN}` && ps.ct === "application/octet-stream" &&
          ps.cl === String(half * 2) && ps.got === half * 2 && p.resp.status === 200 && p.resp.body === JSON.stringify({ size: half * 2 }),
        { streamed, gotBeforeEnd, seen: ps && { auth: ps.auth, ct: ps.ct, cl: ps.cl, got: ps.got }, status: p.resp.status, body: p.resp.body, err: p.resp.error },
      ));

      // ③ 브라우저 단절 → 상류 요청 끊김.
      const c = rawRequest(port, { method: "PUT", path: "/api/uploads/cut1?offset=0", headers: { "Content-Type": "application/octet-stream", "Content-Length": String(half * 2) } });
      c.req.write(Buffer.alloc(half, 0x63));
      await until(() => (seen.find((s) => s.url === "/uploads/cut1?offset=0")?.got ?? 0) > 0, 3000);
      c.req.destroy();
      const cutClosed = await until(() => seen.find((s) => s.url === "/uploads/cut1?offset=0")?.closedEarly === true, 3000);
      const cs = seen.find((s) => s.url === "/uploads/cut1?offset=0");
      out.push(assert("★③ 브라우저가 업로드 도중 끊으면 브리지 쪽 PUT 도 완료 전에 닫힌다(쓰기·소유 해제는 브리지가)", cutClosed && cs !== undefined && !cs.complete,
        { closedEarly: cs?.closedEarly, complete: cs?.complete, got: cs?.got }));

      // ④ 조기 응답 — 브리지가 본문을 받기 전에 413.
      const e = rawRequest(port, { method: "PUT", path: "/api/uploads/early1?offset=0", headers: { "Content-Type": "application/octet-stream", "Content-Length": String(half * 4) } });
      e.req.write(Buffer.alloc(KiB, 0x64));
      await until(() => e.resp.done || e.resp.error !== undefined, 3000);
      out.push(assert("★④ 브리지가 본문 수신 전에 413 → 그 응답을 전달하고 Connection: close(남은 원요청을 읽지 않음)",
        e.resp.status === 413 && String(e.resp.headers?.["connection"]).toLowerCase() === "close" && /chunk-too-large/.test(e.resp.body),
        { status: e.resp.status, conn: e.resp.headers?.["connection"], body: e.resp.body, err: e.resp.error }));
      e.req.destroy();

      // ⑤ proxyRaw — 공유 소비자 세 곳의 상태·헤더·바이트 불변 + 스트림.
      const t0 = Date.now();
      let firstAt = 0;
      const att = await fetch(`${base}/api/attachments/http-bridge/x/a.png`);
      const reader = att.body!.getReader();
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (firstAt === 0) firstAt = Date.now();
        text += Buffer.from(value).toString("utf8");
      }
      const endAt = Date.now();
      const pd = await fetch(`${base}/api/plugin-data/demo/tile?z=1`);
      const pdText = await pd.text();
      const icon = await fetch(`${base}/api/plugin-icon?plugin=demo`);
      const iconBytes = Buffer.from(await icon.arrayBuffer());
      const pdSeen = seen.find((s) => s.url === "/plugin-data/demo/tile?z=1");
      out.push(assert(
        "★⑤ proxyRaw — 첨부: 200·image/png·Cache-Control·nosniff·CSP·Disposition 그대로, 본문 끝(0.5초 뒤)보다 앞부분이 먼저 도착(파이프) · 플러그인 데이터 404·text/plain·기본 Cache-Control·쿼리 · 아이콘 바이트·헤더 그대로",
        att.status === 200 && att.headers.get("content-type") === "image/png" && att.headers.get("cache-control") === "private, max-age=3600" &&
          att.headers.get("x-content-type-options") === "nosniff" && att.headers.get("content-security-policy") === "sandbox" && att.headers.get("content-disposition") === "inline" &&
          text === "HEAD-TAIL" && firstAt > 0 && endAt - firstAt >= 300 &&
          pd.status === 404 && pd.headers.get("content-type") === "text/plain; charset=utf-8" && pd.headers.get("cache-control") === "private, max-age=86400" && pdText === "no such tile" && pdSeen !== undefined &&
          icon.status === 200 && icon.headers.get("content-type") === "image/png" && icon.headers.get("cache-control") === "public, max-age=60" &&
          iconBytes.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])),
        { att: [att.status, att.headers.get("cache-control"), text, firstAt - t0, endAt - firstAt], pd: [pd.status, pd.headers.get("content-type"), pd.headers.get("cache-control"), pdText], icon: [icon.status, icon.headers.get("cache-control"), iconBytes.toString("hex")] },
      ));
    } finally {
      const stopped = await stopFixtureProcess(child);
      const bridgeClosed = new Promise<void>((r) => bridge.close(() => r()));
      bridge.closeAllConnections?.();
      await bridgeClosed;
      const cleanup = await removeFixtureHome(home);
      out.push(assert("픽스처 트리를 종료한 뒤 홈을 정리한다", stopped && cleanup === null, { stopped, cleanup }));
    }
    return out;
  },
};
