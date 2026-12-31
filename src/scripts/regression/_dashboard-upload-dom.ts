/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * 대시보드 대용량 첨부(2026-12-12 설계 §2-4) 화면 검사 공용 — **진짜 대시보드 파일**(util·history-render·axis1-options·reply·sse·
 * chat-send …)을 미니 DOM 에 싣고, `/api/*` 자리에 손으로 조종하는 가짜 서버를 세운다. 시계도 손으로 돌린다(실제 대기 0).
 *
 * ★가짜 서버의 계약은 설계 §2-1 표 그대로다: 생성 `{uploadId, chunkBytes, bootId}` · 조각 `200 {size}`/`409 {size}`/`409 {size,busy}`/
 *  `404 {code:"upload-gone"}` · 회수 `{boot, results}`. 검사가 갈래마다 `on*` 훅으로 응답을 바꾼다.
 * ★파일은 내용 없는 대역이다(`slice` 가 크기만 돌려준다) — 큰 파일·저장장치를 쓰지 않는다.
 */
import { i18nForContext } from "./_framework.js";
import { bootDashboard, dashSource, jsonResponse, makeClock, makeEvent, type MElement } from "./_mini-dom.js";

/** `brokenBody` — 상태·헤더는 왔는데 본문 읽기가 끊긴 응답(`json()` 이 거절한다). */
export type Reply = { status: number; body?: unknown; brokenBody?: true } | "throw" | Promise<{ status: number; body?: unknown; brokenBody?: true } | "throw">;
export type Req = { url: string; method: string; body: any; signal?: AbortSignal };

/** `/health.limits` — inline 상한(썸네일 기준) 20B · staged(큐 미리 거절) 파일 100B·메시지 150B. */
export const LIMITS = { attachment_count: 10, attachment_bytes: 20, attachment_total_bytes: 50, staged_file_bytes: 100, staged_message_bytes: 150 };

/** 응답도 오류도 없이 매달리는 요청 — 신호가 끊으면 그때 거절한다(브라우저 fetch 와 같다). `ignoreAbort` 면 끊겨도 매달린다. */
export const hang = (signal?: AbortSignal, ignoreAbort = false): Promise<never> =>
  new Promise((_r, reject) => {
    if (!ignoreAbort && signal) signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });

export const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

export const bootUploadDash = async (opts: { health?: "fail"; chunkBytes?: number; route?: (r: Req) => Reply | undefined; viewer?: { sameComputer: boolean; platform: string } } = {}) => {
  const clock = makeClock();
  const requests: Req[] = [];
  const revoked: string[] = [];
  const created: string[] = [];
  let urlSeq = 0;
  class FakeURL extends URL {
    static override createObjectURL(f: Blob | MediaSource): string { urlSeq += 1; const u = `blob:http://dash.test/${String((f as unknown as { name?: string }).name)}#${urlSeq}`; created.push(u); return u; }
    static override revokeObjectURL(u: string): void { revoked.push(String(u)); }
  }
  const srv = {
    nextId: 0,
    uploads: new Map<string, { bytes: number; size: number; filename: string; threadKey: string }>(),
    onCreate: null as null | ((b: any) => Reply | undefined),
    onPut: null as null | ((id: string, offset: number, len: number, signal?: AbortSignal) => Reply | undefined),
    onMessages: null as null | ((b: any, signal?: AbortSignal) => Reply | undefined),
    onRelease: null as null | ((b: any, signal?: AbortSignal) => Reply | undefined),
    onCancelQueued: null as null | ((b: any) => Reply | undefined),
    onHealth: null as null | (() => Reply | undefined),
  };
  const route = (r: Req): Reply => {
    const path = r.url.split("?")[0] ?? "";
    const own = opts.route?.(r); // 검사가 세우는 자리 — 정하지 않은 주소는 아래 기본값
    if (own !== undefined) return own;
    if (path === "/api/health") { const o = srv.onHealth?.(); if (o !== undefined) return o; }
    if (path === "/api/health") return opts.health === "fail" ? { status: 502, body: { error: "bridge unreachable" } } : { status: 200, body: { ok: true, limits: LIMITS } };
    if (path === "/api/uploads" && r.method === "POST") {
      const o = srv.onCreate?.(r.body);
      if (o !== undefined) return o;
      srv.nextId += 1;
      const id = "u" + String(srv.nextId);
      srv.uploads.set(id, { bytes: Number(r.body.bytes), size: 0, filename: String(r.body.filename), threadKey: String(r.body.threadKey) });
      return { status: 200, body: { uploadId: id, chunkBytes: opts.chunkBytes ?? 4, bootId: "B1" } };
    }
    if (path === "/api/uploads/release" && r.method === "POST") {
      const o = srv.onRelease?.(r.body, r.signal);
      if (o !== undefined) return o;
      return { status: 200, body: { boot: "same", results: Object.fromEntries((r.body.ids as string[]).map((id) => [id, "released"])) } };
    }
    if (path.startsWith("/api/uploads/") && r.method === "PUT") {
      const id = decodeURIComponent(path.slice("/api/uploads/".length));
      const offset = Number(new URLSearchParams(r.url.split("?")[1] ?? "").get("offset"));
      const len = Number(r.body && r.body.size);
      const o = srv.onPut?.(id, offset, len, r.signal);
      if (o !== undefined) return o;
      const u = srv.uploads.get(id);
      if (!u) return { status: 404, body: { error: "upload not found", code: "upload-gone" } };
      if (offset !== u.size) return { status: 409, body: { error: "offset does not match the current size", code: "offset-mismatch", size: u.size } };
      u.size += len;
      return { status: 200, body: { size: u.size } };
    }
    if (path === "/api/messages" && r.method === "POST") {
      const o = srv.onMessages?.(r.body, r.signal);
      if (o !== undefined) return o;
      return { status: 200, body: { ok: true } };
    }
    if (path === "/api/cancel-queued" && r.method === "POST") {
      const o = srv.onCancelQueued?.(r.body);
      if (o !== undefined) return o;
      return { status: 200, body: { result: "cancelled" } };
    }
    if (path === "/api/chat-history") return { status: 200, body: { entries: [] } };
    return { status: 404, body: {} };
  };
  const fetch = async (url: string, init?: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<any> => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    const req: Req = { url, method, body, ...(init?.signal ? { signal: init.signal } : {}) };
    requests.push(req);
    if (init?.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const reply = await route(req);
    if (reply === "throw") throw new TypeError("Failed to fetch");
    const res = jsonResponse(reply.body ?? {}, reply.status);
    return reply.brokenBody ? { ...res, json: () => Promise.reject(new TypeError("network error")) } : res;
  };
  const mkFile = (name: string, type: string, size: number) => ({
    name, type, size,
    slice: (a: number, b: number) => ({ size: Math.max(0, Math.min(b, size) - a), from: a, of: name }),
  });
  const dash = bootDashboard({
    clock,
    i18n: i18nForContext,
    upTo: "tabs.js",
    viewer: opts.viewer,
    allIds: true,
    fetch,
    extra: { URL: FakeURL, AbortController, __mkFile: mkFile },
    stubs: [
      'const form = document.getElementById("chat-form");',
      'const input = document.getElementById("chat-input");',
      'const sendBtn = document.getElementById("chat-send");',
      'const growWrap = document.querySelector("#chat-form .grow-wrap") || document.createElement("div");',
      "globalThis.slashClose = () => {};",
    ].join("\n"),
  });
  dash.run(dashSource("chat-send.js"), "chat-send.js");
  dash.run('globalThis.__opens = []; globalThis.__blockTabs = false; window.open = (u) => { const at = __opens.push(String(u)) - 1; return __blockTabs ? null : (globalThis.__tab = { opener: window, close() {}, location: { replace(next) { __opens[at] = String(next); } } }); };');
  await clock.advance(5);
  const doc = dash.document;
  const $ = (id: string): MElement => doc.getElementById(id) as MElement;
  const submit = async (text: string): Promise<void> => {
    $("chat-input").value = text;
    $("chat-form").dispatchEvent(makeEvent("submit", { bubbles: true, cancelable: true }));
    await clock.advance(1);
  };
  /** 화면에 뜬 로컬 안내(오류·정보) 글 — 진짜 `renderLocalChat` 이 그린 것. */
  const localTexts = (): string[] => doc.querySelectorAll(".ev.local .chat-message").map((e) => e.textContent);
  const count = (pred: (r: Req) => boolean): number => requests.filter(pred).length;
  const isPut = (r: Req): boolean => r.method === "PUT" && r.url.startsWith("/api/uploads/");
  const isMsg = (r: Req): boolean => r.url === "/api/messages";
  const isRelease = (r: Req): boolean => r.url === "/api/uploads/release";
  const isCreate = (r: Req): boolean => r.url === "/api/uploads" && r.method === "POST";
  const pending = (): any[] => dash.run("pendingAttachments.map((a) => ({ name: a.filename, url: a.previewUrl || null, hasFile: !!a.file }))") as any[];
  /** 큐에 파일을 채운다 — 진짜 `addFiles`(세 입구가 지나는 한 자리). */
  const queue = (files: Array<[string, string, number]>): void => {
    dash.run(`addFiles([${files.map(([n, t, s]) => `__mkFile(${JSON.stringify(n)}, ${JSON.stringify(t)}, ${s})`).join(",")}])`);
  };
  return { dash, clock, srv, requests, revoked, created, doc, $, submit, localTexts, count, isPut, isMsg, isRelease, isCreate, pending, queue, i18n: i18nForContext };
};
