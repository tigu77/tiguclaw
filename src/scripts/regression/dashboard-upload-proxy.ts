/**
 * 회귀: **대용량 첨부 — 대시보드 프록시** (2026-12-12 설계 §2-3 · §11-6).
 *
 *  ① `POST /api/uploads`·`/api/uploads/release` — 64KiB 까지는 브리지로(토큰은 프록시가 붙인다) · 64KiB+1 은 413(선언 길이·chunked 둘 다) · 브리지 호출 0
 *  ② `PUT /api/uploads/<id>` — CSRF 교차 출처는 403(브리지 호출 0) · **순수 파이프**: 브라우저가 본문을 다 보내기 전에 브리지가 앞부분을 받는다 ·
 *     Authorization/Content-Type/Content-Length·쿼리 전달 · 응답 그대로
 *  ③ 브라우저 단절 → 상류 요청이 끊긴다(브리지 쪽 요청이 완료 전에 닫힘)
 *  ④ 브리지가 본문 수신 전에 답하면(413) 그 답을 전달하고 `Connection: close`
 *  ⑤ `proxyRaw` 스트림화 — 첨부·플러그인 데이터·아이콘의 상태·Content-Type·Cache-Control(기본값 포함)·안전 헤더·바이트 그대로 + 본문이 끝나기 전에 앞부분이 도착
 *  ⑧ 파일 열기(2026-12-24) — 구간 요청 전달 · 보고 있는 기기 판정(화면에 적는 값과 `/api/file-launch` 의 거절이 같다)
 *  ⑥ «다운로드» · ⑦ 전체 크기(2026-12-23) — 상류가 준 길이만 옮긴다 · 압축을 풀어 보내면 안 옮긴다 · 덜 온 본문은 «다 받음» 이 아니다
 * 등급: **동작**. 진짜 대시보드 프로세스 + 가짜 브리지(임시 홈·빈 포트·합성 토큰). 라이브 데몬·실제 브리지에 닿지 않는다.
 */
import { spawn } from "node:child_process";
import { gzipSync } from "node:zlib";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, loadPluginModule, type Assertion, type RegressionCheck } from "./_framework.js";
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

type Seen = { method: string; url: string; auth?: string; ct?: string; cl?: string; got: number; complete: boolean; closedEarly: boolean; body: string; range?: string };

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
      if (u.startsWith("/file-open?")) {
        s.range = req.headers.range;
        res.writeHead(206, { "Content-Type": "video/mp4", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes", "Content-Range": "bytes 2-3/10", "Content-Length": "2" });
        res.end("23");
        return;
      }
      if (u === "/file-launch") {
        req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify({ ok: true })); });
        return;
      }
      if (u.startsWith("/file-download?")) {
        if (u.includes("check=1")) { res.writeHead(403, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify({ error: "이유" })); return; }
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox", "Content-Disposition": "attachment; filename=\"a.pptx\"", "Content-Length": "10" });
        res.write("HEAD-");
        res.on("close", () => { if (!res.writableFinished) s.closedEarly = true; });
        if (!u.includes("hold")) setTimeout(() => (u.includes("cut") ? res.destroy() : res.end("TAIL!")), 500);
        return;
      }
      if (u.startsWith("/plugin-data/demo/gz")) {
        const gz = gzipSync("압축을 푼 본문".repeat(50));
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Content-Encoding": "gzip", "Content-Length": String(gz.length) });
        res.end(gz);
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

      // ⑥ `/api/file-download`(2026-12-23) — 첨부와 같은 파이프 · 거절과 이유 그대로 · 상류가 잘리면 «다 받음» 이 아니다 · 브라우저가 떠나면 상류도 끊긴다.
      const dq = "path=" + encodeURIComponent("/a/제안 &#1.pptx");
      const dl = await fetch(`${base}/api/file-download?${dq}`);
      const dr = dl.body!.getReader();
      const head = Buffer.from((await dr.read()).value ?? []).toString("utf8");
      let rest = "";
      for (;;) { const { done, value } = await dr.read(); if (done) break; rest += Buffer.from(value).toString("utf8"); }
      const no = await fetch(`${base}/api/file-download?${dq}&check=1`);
      const noBody = await no.text();
      const cut = await fetch(`${base}/api/file-download?path=cut`).then((r) => r.text()).then(() => "done", () => "error");
      const leave = new AbortController();
      const held = await fetch(`${base}/api/file-download?path=hold`, { signal: leave.signal });
      await held.body!.getReader().read();
      leave.abort();
      const left = await until(() => seen.find((s) => s.url === "/file-download?path=hold")?.closedEarly === true, 3000);
      const dSeen = seen.find((s) => s.url === `/file-download?${dq}`);
      out.push(assert(
        "★★⑥ 다운로드 — 쿼리·토큰을 넘기고 저장용 헤더·`no-store` 그대로, 앞부분이 먼저 도착(파이프) · 거절은 상태·이유 그대로(캐시 안 함) · 상류가 잘리면 오류 · 브라우저가 떠나면 상류도 닫힌다",
        dl.status === 200 && dl.headers.get("content-disposition") === 'attachment; filename="a.pptx"' && dl.headers.get("x-content-type-options") === "nosniff" && dl.headers.get("content-security-policy") === "sandbox" &&
          dl.headers.get("cache-control") === "no-store" && head === "HEAD-" && rest === "TAIL!" && dSeen?.auth === `Bearer ${TOKEN}` &&
          no.status === 403 && noBody === JSON.stringify({ error: "이유" }) && no.headers.get("cache-control") === "no-store" && cut === "error" && left,
        { status: dl.status, head, rest, seen: dSeen !== undefined, no: [no.status, no.headers.get("cache-control"), noBody], cut, left },
      ));

      // ⑦ 전체 크기 — 브라우저의 진행률. `node:http` 로 받아 전선 위의 헤더와 «완료» 판정(`complete`)을 그대로 본다.
      const raw = (p: string): Promise<{ length?: string; got: number; complete: boolean }> => new Promise((resolve, reject) => {
        http.get(`${base}${p}`, (r) => {
          let got = 0;
          r.on("data", (c: Buffer) => { got += c.length; });
          r.on("error", () => { /* 잘린 본문 — close 에서 complete 로 가른다 */ });
          r.on("close", () => resolve({ ...(r.headers["content-length"] !== undefined ? { length: r.headers["content-length"] } : {}), got, complete: r.complete }));
        }).on("error", reject);
      });
      const size = { full: await raw(`/api/file-download?${dq}`), cut: await raw("/api/file-download?path=cut"), none: await raw("/api/attachments/http-bridge/x/a.png"), gz: await raw("/api/plugin-data/demo/gz") };
      const plain = Buffer.byteLength("압축을 푼 본문".repeat(50));
      out.push(assert(
        "★★⑦ 전체 크기 — 상류의 `Content-Length` 가 브라우저까지 간다 · 덜 오고 끊기면 «완료» 가 아니다 · 상류가 안 준 길이는 지어내지 않는다 · 압축을 푼 응답엔 (압축된) 길이를 옮기지 않고 본문이 온전하다",
        size.full.length === "10" && size.full.got === 10 && size.full.complete && size.cut.length === "10" && size.cut.got === 5 && !size.cut.complete &&
          size.none.length === undefined && size.none.got === 9 && size.none.complete && size.gz.length === undefined && size.gz.got === plain && size.gz.complete,
        size,
      ));

      // ⑧ 파일 열기 — 구간 요청 · 보고 있는 기기.
      const part = await fetch(`${base}/api/file-open/${encodeURIComponent("다른 이름 #1%.png")}?path=%2Fa.mp4`, { headers: { Range: "bytes=2-3" } });
      const partText = await part.text();
      const near = await fetch(`${base}/api/file-openx?path=%2Fa.mp4`); await near.text();
      const toBridge = seen.filter((s) => s.url.includes("file-open"));
      out.push(assert("★⑧ 새 탭의 영상·음악 — `Range` 를 넘기고 206·`Content-Range`·`Accept-Ranges` 를 그대로 옮긴다 · 주소 끝의 탭 제목용 이름은 브리지에 넘기지 않는다(대상은 쿼리뿐)",
        part.status === 206 && partText === "23" && part.headers.get("content-range") === "bytes 2-3/10" && part.headers.get("accept-ranges") === "bytes" && toBridge.length === 1 && toBridge[0]!.url === "/file-open?path=%2Fa.mp4" && toBridge[0]!.range === "bytes=2-3" && near.status === 404,
        [part.status, partText, part.headers.get("content-range"), toBridge.map((s) => s.url), near.status]));
      const ask = async (headers: Record<string, string>): Promise<unknown[]> => {
        const got: unknown[] = [];
        for (const p of ["/", "/file.html?path=%2Fa.md"]) {
          const r = rawRequest(port, { method: "GET", path: p, headers });
          r.req.end();
          await until(() => r.resp.done || r.resp.error !== undefined);
          const m = /<script id="tigu-viewer">window\.__TIGU_VIEWER__ = (\{[^<]*\});<\/script>/.exec(r.resp.body);
          got.push(m === null ? "없음" : (JSON.parse(m[1]!) as { sameComputer: boolean; platform: string }).platform === process.platform && (JSON.parse(m[1]!) as { sameComputer: boolean }).sameComputer);
        }
        const n = seen.length;
        const l = rawRequest(port, { method: "POST", path: "/api/file-launch", headers: { ...headers, "Content-Type": "application/json" } });
        l.req.end(JSON.stringify({ path: "/a.pptx" }));
        await until(() => l.resp.done || l.resp.error !== undefined);
        got.push(l.resp.status, seen.length - n, l.resp.status === 200 || (JSON.parse(l.resp.body) as { error?: string }).error !== undefined);
        return got;
      };
      const here = await ask({ Host: `127.0.0.1:${port}` });
      const relayed = await ask({ Host: `127.0.0.1:${port}`, "X-Forwarded-For": "100.64.0.9" });
      out.push(assert("★★⑧ 같은 컴퓨터면 두 화면(대시보드·파일 새 탭)에 그렇게 적고 `/api/file-launch` 를 넘긴다 · 중계 머리말이 있으면 다른 기기로 적고 **403, 브리지 호출 0**",
        JSON.stringify(here) === JSON.stringify([true, true, 200, 1, true]) && JSON.stringify(relayed) === JSON.stringify([false, false, 403, 0, true]), { here, relayed }));
      const setup = async (headers: Record<string, string>, body: unknown): Promise<unknown> => {
        const n = seen.length;
        const r = rawRequest(port, { method: "POST", path: "/api/auth-setup", headers: { ...headers, "Content-Type": "application/json" } });
        r.req.end(JSON.stringify(body));
        await until(() => r.resp.done || r.resp.error !== undefined);
        const got = seen.slice(n).find((s) => s.url === "/auth-setup");
        return got === undefined ? "없음" : JSON.parse(String(got.body));
      };
      const asked = [
        await setup({ Host: `127.0.0.1:${port}` }, { provider: "p", action: "start", sameComputer: false }),
        await setup({ Host: `127.0.0.1:${port}`, "X-Forwarded-For": "100.64.0.9" }, { provider: "p", action: "start", sameComputer: true }),
      ];
      out.push(assert("★⑧ 플러그인 로그인도 같은 판정을 쓴다 — 화면이 보낸 값이 아니라 서버가 본 기기를 브리지에 싣는다",
        JSON.stringify(asked) === JSON.stringify([{ provider: "p", action: "start", sameComputer: true }, { provider: "p", action: "start", sameComputer: false }]), asked));
      const { isSameComputer } = await loadPluginModule<{ isSameComputer: (c: { remoteAddress: string | undefined; localAddress: string | undefined; host: string | undefined; headerNames: string[] }) => boolean }>("../../../packages/dashboard/same-computer.ts");
      const at = (remoteAddress: string | undefined, localAddress: string | undefined, host: string | undefined, ...headerNames: string[]): boolean => isSameComputer({ remoteAddress, localAddress, host, headerNames: ["host", "accept", ...headerNames] });
      const yes = [at("127.0.0.1", "127.0.0.1", "localhost:17010"), at("::1", "::1", "[::1]:17010"), at("::ffff:127.0.0.1", "::ffff:127.0.0.1", "127.0.0.1:17010"), at("192.168.0.5", "192.168.0.5", "192.168.0.5:17010")];
      const noes = [
        at("127.0.0.1", "127.0.0.1", "box.tail.ts.net"), at("127.0.0.1", "127.0.0.1", "192.168.0.5:17010"), at("192.168.0.9", "192.168.0.5", "192.168.0.5:17010"), at("192.168.0.9", "192.168.0.5", "localhost:17010"),
        at("192.168.0.5", "192.168.0.5", "localhost:17010"), at(undefined, undefined, undefined), at("127.0.0.1", "127.0.0.1", undefined),
        ...["x-forwarded-for", "X-Forwarded-Host", "forwarded", "via", "x-real-ip", "tailscale-user-login", "cf-connecting-ip"].map((h) => at("127.0.0.1", "127.0.0.1", "localhost:17010", h)),
      ];
      out.push(assert("★⑧ 판정 표 — 루프백 주소·자기 LAN 주소는 같은 컴퓨터 · 이름으로 온 루프백·남의 주소·모르는 접속·중계 머리말은 다른 기기", yes.every(Boolean) && noes.every((v) => !v), { yes, noes }));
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
