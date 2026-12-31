/**
 * 회귀: **대시보드 대용량 첨부 — 컴포저·전송·취소·URL 소유** (2026-12-12 설계 §2-4 · §11-9 화면).
 *
 * 지키는 것(진짜 대시보드 파일 — 미니 DOM · 손으로 조종하는 가짜 `/api` · 손으로 돌리는 시계):
 *  ① 선택·드롭·붙여넣기·크게 보기·칩 ✕ = **요청 0**(초기 `/health` 실패 뒤에도 — 한도 조회 포함) · 큐 항목은 파일 참조 + object URL
 *  ② 큐 미리 거절은 staged 상한으로(inline 상한을 넘는 파일도 붙는다) · ✕ 제거는 그 URL 을 폐기
 *  ③ 전송 버튼 1회 → 파일별 생성 + 조각 PUT(큐 순서·하나씩) + `/messages` 1회(`uploads` = 큐 순서 · base64 없음)
 *  ④ 업로드 실패(507)·로컬 ✕(유휴 방·바쁜 방) → 글·첨부 복원(URL 유지 — 소유가 큐로 돌아옴) · 올린 것 회수 · 큐 취소 ✕ 는 안 나감 · 다른 방으로 옮겼으면 그 방 draft 로
 *  ⑤ 조각 `404 upload-gone` → 추가 PUT 0 · `/messages` 0 · 복원 정확히 1회 / 5xx·429 는 재시도, `409 {size}` 는 그 위치부터
 *  ⑥ SSE echo 승격 → 카드 썸네일·열기가 서버 rel 로(새로고침 없이) · 그 cid 의 URL 폐기
 *  ⑦ 탭을 옮긴 뒤 echo · 닫힌 선택지 거절 · `cancelled` 결과 · 큐 취소 확정 — 넷 다 그 cid 의 URL 정리(DOM 없어도) ·
 *     다른 cid 의 빈 글 echo 는 첨부 버블을 승격하지 않음(첨부 없는 글 버블의 글 폴백은 그대로)
 *  ⑧ inline 상한(20B)을 넘는 사진은 썸네일 없이 파일 카드(큐·이력 둘 다)
 * 등급: 동작(진짜 소스). 실제 브라우저의 Blob 전송·회선은 격리 브라우저 실흐름·수동 검증 몫이다.
 */
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootUploadDash, deferred, hang, LIMITS } from "./_dashboard-upload-dom.js";
import { makeEvent, type MElement } from "./_mini-dom.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
const show = (v: unknown): string => JSON.stringify(v).slice(0, 700);

export const check: RegressionCheck = {
  name: "dashboard-upload-composer",
  guards:
    "대시보드 첨부가 고를 때 요청을 내거나 파일을 읽음 · 전송 1회가 업로드 n + 메시지 1 이 아님 · 실패·취소·404 에서 글·첨부가 사라지거나 다시 시도함 · 미리보기 주소가 새거나 남의 카드를 승격함",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const boots: Array<Awaited<ReturnType<typeof bootUploadDash>>> = [];
    const boot = async (o?: Parameters<typeof bootUploadDash>[0]) => { const t = await bootUploadDash(o); boots.push(t); return t; };

    // ── ① 요청 0 — 초기 /health 실패 뒤 세 입구·크게 보기·✕ ──────────────────────
    {
      const t = await boot({ health: "fail" });
      const before = t.requests.length;
      const mk = t.dash.ctx["__mkFile"] as (n: string, ty: string, size: number) => unknown;
      const fileInput = t.$("chat-file") as R;
      fileInput.files = [mk("pick.png", "image/png", 5)];
      fileInput.dispatchEvent(makeEvent("change", { bubbles: true }));
      const drop = (t.$("right") || t.$("chat")) as MElement;
      drop.dispatchEvent(makeEvent("drop", { bubbles: true, cancelable: true, dataTransfer: { types: ["Files"], files: [mk("drop.txt", "text/plain", 3)] } }));
      t.$("chat-input").dispatchEvent(makeEvent("paste", { bubbles: true, cancelable: true, clipboardData: { files: [mk("paste.jpg", "image/jpeg", 4)] } }));
      await t.clock.advance(5);
      const q = t.pending();
      (t.$("chat-attach").querySelector(".att-open") as MElement).click(); // 크게 보기
      const ov = t.doc.body.querySelector(".att-view-img") as R | null;
      const ovSrc = ov ? ov.src : null;
      (t.doc.body.querySelector(".att-view-close") as MElement).click();
      const xs = t.$("chat-attach").querySelectorAll(".att-x");
      (xs[1] as MElement).click(); // drop.txt 제거
      await t.clock.advance(5);
      const after = t.pending();
      out.push(assert(
        "★① 초기 /health 실패 뒤 선택·드롭·붙여넣기·크게 보기·✕ 제거 — 요청 0(한도 조회 포함) · 큐 = 파일 참조 + object URL(base64 없음) · 크게 보기 = 같은 URL · ✕ 는 그 URL 폐기",
        t.requests.length === before && q.length === 3 && q.every((a: R) => a.hasFile && /^blob:/.test(String(a.url))) &&
          ovSrc === q[0].url && after.length === 2 && after.map((a: R) => a.name).join() === "pick.png,paste.jpg" &&
          t.revoked.length === 1 && t.revoked[0] === q[1].url &&
          !(t.dash.run("pendingAttachments.some((a) => 'dataBase64' in a)") as boolean),
        show({ reqs: t.requests.slice(before).map((r) => r.url), q, ovSrc, after, revoked: t.revoked }),
      ));
    }

    // ── ② staged 상한으로 미리 거절 + ⑧ inline 상한 넘는 사진은 파일 카드 ─────────────
    {
      const t = await boot();
      const before = t.requests.length;
      t.queue([["big.png", "image/png", 60], ["ok.png", "image/png", 10], ["over.bin", "application/octet-stream", 101]]);
      await t.clock.advance(5);
      const q = t.pending();
      const thumbs = t.$("chat-attach").querySelectorAll(".att-open").length;
      const hist = t.dash.run(`(() => { const w = buildAttachmentsPreview([{ rel: "http-bridge/x/big.png", name: "big.png", mime: "image/png", kind: "image", bytes: 21 }, { rel: "http-bridge/x/s.png", name: "s.png", mime: "image/png", kind: "image", bytes: 20 }]); return w.querySelectorAll("img.att-thumb").map((i) => i.src); })()`) as string[];
      out.push(assert(
        "★② 큐 미리 거절은 staged 상한(파일 100B) — inline 상한(20B)을 넘는 60B 사진도 붙고 101B 는 거절 · 요청 0 / ⑧ 20B 초과 사진은 썸네일 없음(큐·이력) · 정확히 20B 는 썸네일",
        t.requests.length === before && q.map((a: R) => a.name).join() === "big.png,ok.png" && thumbs === 1 &&
          hist.length === 1 && hist[0] === "/api/attachments/http-bridge/x/s.png",
        show({ q, thumbs, hist, reqs: t.requests.slice(before).map((r) => r.url) }),
      ));
    }

    // ── ③ 전송 1회 → 업로드 n + /messages 1 · 큐 순서 ──────────────────────────────
    {
      const t = await boot();
      t.queue([["a.png", "image/png", 10], ["b.txt", "text/plain", 3]]);
      const q = t.pending();
      const before = t.requests.length;
      await t.submit("두 파일");
      await t.clock.advance(50);
      const seq = t.requests.slice(before).map((r) => `${r.method} ${r.url.split("?")[0]}${r.url.includes("offset=") ? "@" + r.url.split("offset=")[1] : ""}`);
      const msg = t.requests.find(t.isMsg);
      out.push(assert(
        "★③ 전송 1회 → 생성·조각이 큐 순서대로 하나씩(a: 0·4·8 → b: 0) → /messages 1회 · 본문 uploads = 큐 순서 · base64·attachments 없음 · 성공이면 URL 폐기·컴포저 빈 채",
        JSON.stringify(seq) === JSON.stringify([
          "POST /api/uploads", "PUT /api/uploads/u1@0", "PUT /api/uploads/u1@4", "PUT /api/uploads/u1@8",
          "POST /api/uploads", "PUT /api/uploads/u2@0", "POST /api/messages",
        ]) && msg !== undefined && JSON.stringify(msg.body.uploads) === JSON.stringify(["u1", "u2"]) && !("attachments" in msg.body) &&
          msg.body.text === "두 파일" && t.pending().length === 0 && q.every((a: R) => t.revoked.includes(a.url)),
        show({ seq, body: msg?.body, pending: t.pending(), revoked: t.revoked }),
      ));
    }

    // ── ④ 업로드 실패·로컬 ✕ → 복원 ────────────────────────────────────────────
    {
      // 507(디스크 부족) — 생성에서 거절.
      const t = await boot();
      t.queue([["a.png", "image/png", 10]]);
      const q = t.pending();
      t.srv.onCreate = () => ({ status: 507, body: { error: "not enough free disk space", code: "disk-full" } });
      await t.submit("디스크");
      await t.clock.advance(50);
      const r = t.pending();
      out.push(assert(
        "★④ 생성 507 → /messages 0 · 글·첨부 복원(같은 항목·같은 URL — 폐기 안 함) · 디스크 부족 문구",
        t.count(t.isMsg) === 0 && r.length === 1 && r[0].url === q[0].url && r[0].hasFile && t.revoked.length === 0 &&
          t.$("chat-input").value === "디스크" && t.localTexts().includes(t.i18n("chat.upload.disk")),
        show({ r, revoked: t.revoked, input: t.$("chat-input").value, local: t.localTexts() }),
      ));
    }
    for (const busyRoom of [false, true]) {
      const t = await boot();
      if (busyRoom) t.dash.run("markTurnActive(activeThreadKey)");
      t.queue([["a.png", "image/png", 10], ["b.txt", "text/plain", 3]]);
      const q = t.pending();
      // 두 번째 조각이 매달린다 — 사용자가 버블의 로컬 ✕ 를 누른다.
      t.srv.onPut = (_id, offset, _len, signal) => (offset === 4 ? hang(signal) : undefined);
      await t.submit("취소할 글");
      await t.clock.advance(20);
      const bubble = t.doc.querySelector(".ev.local .upload-cancel") as MElement | null;
      const queuedX = t.doc.querySelector(".queued-cancel") as R | null;
      const progress = (t.doc.querySelector(".upload-badge") as MElement | null)?.textContent ?? null;
      if (bubble) bubble.click();
      await t.clock.advance(50);
      const rel = t.requests.filter(t.isRelease);
      out.push(assert(
        `★④ 로컬 ✕(${busyRoom ? "바쁜 방 — 큐 취소 ✕ 는 업로드 중 숨김" : "유휴 방"}) → 진행 중 조각 중단 · /messages 0 · /cancel-queued 0 · 올린 것 회수(release u1) · 글·첨부 복원(URL 유지) · 취소 안내`,
        bubble !== null && progress !== null && /1\/2/.test(progress) && (!busyRoom || (queuedX !== null && queuedX.hidden === true)) &&
          t.count(t.isMsg) === 0 && t.count((r) => r.url === "/api/cancel-queued") === 0 &&
          rel.length === 1 && JSON.stringify(rel[0]!.body) === JSON.stringify({ bootId: "B1", ids: ["u1"] }) &&
          JSON.stringify(t.pending().map((a: R) => a.url)) === JSON.stringify(q.map((a: R) => a.url)) && t.revoked.length === 0 &&
          t.$("chat-input").value === "취소할 글" && t.localTexts().includes(t.i18n("chat.upload.cancelled")),
        show({ bubble: !!bubble, progress, queuedXHidden: queuedX?.hidden, msgs: t.count(t.isMsg), rel: rel.map((r) => r.body), pending: t.pending(), revoked: t.revoked, local: t.localTexts() }),
      ));
    }
    {
      // 다른 방으로 옮긴 뒤 실패 — 그 방 draft 로만(지금 방 입력창은 그대로).
      const t = await boot();
      t.queue([["a.png", "image/png", 10]]);
      const q = t.pending();
      const gate = deferred<{ status: number; body?: unknown }>();
      t.srv.onPut = () => gate.promise;
      await t.submit("A 방 글");
      const sentFrom = t.dash.run("activeThreadKey") as string;
      t.dash.run('window.saveChatDraft(activeThreadKey); activeThreadKey = "dashboard:other"; window.restoreChatDraft(activeThreadKey); pendingQueued.length = 0;');
      t.$("chat-input").value = "B 방에서 치는 중";
      gate.resolve({ status: 413, body: { error: "too large", code: "chunk-too-large" } });
      await t.clock.advance(50);
      const draft = t.dash.run(`(() => { const d = chatDrafts.get(${JSON.stringify(sentFrom)}); return d ? { text: d.text, urls: d.attachments.map((a) => a.previewUrl) } : null; })()`) as R | null;
      out.push(assert(
        "★④ 보내는 사이 다른 방으로 옮기고 실패 → 보낸 방 draft 에 글·첨부(URL 유지) · 지금 방 입력창·첨부는 그대로",
        draft !== null && draft.text === "A 방 글" && JSON.stringify(draft.urls) === JSON.stringify(q.map((a: R) => a.url)) &&
          t.$("chat-input").value === "B 방에서 치는 중" && t.pending().length === 0 && t.revoked.length === 0,
        show({ draft, input: t.$("chat-input").value, pending: t.pending(), revoked: t.revoked }),
      ));
    }

    // ── ⑤ 404 upload-gone · 재시도 · 409 {size} ──────────────────────────────────
    {
      const t = await boot();
      t.queue([["a.png", "image/png", 10]]);
      t.srv.onPut = () => ({ status: 404, body: { error: "upload not found", code: "upload-gone" } });
      await t.submit("재시작 흉내");
      await t.clock.advance(60_000); // 재시도 간격(1·2·4초)을 넉넉히 넘긴다.
      out.push(assert(
        "★⑤ 조각 404 upload-gone → 추가 PUT 0(정확히 1회) · /messages 0 · 원래 방에 글·첨부 복원 정확히 1회 · 업로드 유실 안내",
        t.count(t.isPut) === 1 && t.count(t.isMsg) === 0 && t.pending().length === 1 && t.$("chat-input").value === "재시작 흉내" &&
          t.localTexts().filter((s) => s === t.i18n("chat.upload.gone")).length === 1,
        show({ puts: t.count(t.isPut), msgs: t.count(t.isMsg), pending: t.pending(), input: t.$("chat-input").value, local: t.localTexts() }),
      ));
    }
    {
      // 첫 조각: 서버는 받았는데 응답 유실(네트워크) → 재시도 → 409 {size:4} → 4 부터 · 두 번째: 503 → 429 → 200 · 마지막 조각 응답 유실 → 409 {size:bytes} = 완료.
      const t = await boot();
      t.queue([["a.png", "image/png", 10]]);
      let n = 0;
      t.srv.onPut = (id, offset, len) => {
        n += 1;
        const u = t.srv.uploads.get(id)!;
        if (n === 1) { u.size += len; return "throw"; }
        if (n === 3) return { status: 503, body: { error: "uploads-unavailable" } };
        if (n === 4) return { status: 429, body: { error: "too many", retryAfterMs: 1500 } };
        if (n === 6) { u.size += len; return "throw"; }
        return undefined;
      };
      await t.submit("재시도");
      await t.clock.advance(30_000);
      const offs = t.requests.filter(t.isPut).map((r) => Number(r.url.split("offset=")[1]));
      const msg = t.requests.find(t.isMsg);
      out.push(assert(
        "★⑤ 응답 유실 → 재전송이 409 {size} 로 그 위치부터 · 503·429 재시도 · 마지막 조각 응답 유실 → 409 {size==bytes} 로 완료 → /messages 정확히 1회 · 서버 크기 = 파일 크기",
        JSON.stringify(offs) === JSON.stringify([0, 0, 4, 4, 4, 8, 8]) && t.count(t.isMsg) === 1 && msg !== undefined &&
          JSON.stringify(msg.body.uploads) === JSON.stringify(["u1"]) && t.srv.uploads.get("u1")!.size === 10 && t.pending().length === 0,
        show({ offs, msgs: t.count(t.isMsg), size: t.srv.uploads.get("u1")?.size }),
      ));
    }

    // ── ⑥ SSE 승격 → 서버 rel 로 열기 · URL 폐기 ───────────────────────────────────
    {
      const t = await boot();
      t.queue([["a.png", "image/png", 10], ["b.txt", "text/plain", 3]]);
      const q = t.pending();
      const held = deferred<{ status: number; body?: unknown }>();
      t.srv.onMessages = () => held.promise;
      await t.submit("");
      await t.clock.advance(50);
      const msg = t.requests.find(t.isMsg)!;
      const cid = msg.body.correlationId as string;
      const el = t.dash.run(`pendingQueued.find((p) => p.cid === ${JSON.stringify(cid)}).el`) as MElement;
      const tk = t.dash.run("activeThreadKey") as string;
      t.dash.run(`renderEvent({ type: "channel.message.in", ts: Date.now(), payload: { threadKey: ${JSON.stringify(tk)}, text: "", correlationId: ${JSON.stringify(cid)},
        attachments: [{ rel: "http-bridge/20261212/aa.png", name: "a.png", mime: "image/png", kind: "image", bytes: 10 }, { rel: "http-bridge/20261212/bb.txt", name: "b.txt", mime: "text/plain", kind: "file", bytes: 3 }] } })`);
      const img = el.querySelector("img.att-thumb") as R | null;
      const chips = el.querySelectorAll(".att-chip");
      (chips[1] as MElement).click();
      (chips[0] as MElement).click();
      const opens = t.dash.run("__opens.slice()") as string[];
      const revokedAtEcho = t.revoked.slice();
      held.resolve({ status: 200, body: { ok: true } });
      await t.clock.advance(20);
      out.push(assert(
        "★⑥ echo 승격 → 썸네일·열기가 서버 rel(새로고침 없이 — 폐기된 blob 아님) · 그 cid 의 URL 폐기(echo 시점) · 결과 처리의 두 번째 정리는 아무것도 안 함(멱등)",
        img !== null && img.src === "/api/attachments/http-bridge/20261212/aa.png" &&
          JSON.stringify(opens) === JSON.stringify(["/file.html?rel=http-bridge%2F20261212%2Fbb.txt&name=b.txt", "/api/file-open/a.png?rel=http-bridge%2F20261212%2Faa.png&name=a.png"]) && // 누르기 = 새 탭(2026-12-24)
          q.every((a: R) => revokedAtEcho.includes(a.url)) && t.revoked.length === revokedAtEcho.length &&
          (t.dash.run("sentObjectUrls.size") as number) === 0,
        show({ src: img?.src, opens, revokedAtEcho, revoked: t.revoked }),
      ));
    }

    // ── ⑦ 탭을 옮긴 뒤 네 갈래 + 남의 빈 글 echo ─────────────────────────────────────
    const fourWays: Array<[string, (t: Awaited<ReturnType<typeof bootUploadDash>>, cid: string, home: string, held: ReturnType<typeof deferred<{ status: number; body?: unknown }>>) => Promise<void>]> = [
      ["echo", async (t, cid, home) => {
        t.dash.run(`renderEvent({ type: "channel.message.in", ts: Date.now(), payload: { threadKey: ${JSON.stringify(home)}, text: "글", correlationId: ${JSON.stringify(cid)}, attachments: [{ rel: "http-bridge/x/a.png", name: "a.png", mime: "image/png", kind: "image" }] } })`);
      }],
      ["prompt-closed", async (_t, _cid, _home, held) => { held.resolve({ status: 409, body: { error: "closed", code: "prompt-closed", reason: "answered" } }); }],
      ["cancelled", async (_t, _cid, _home, held) => { held.resolve({ status: 200, body: { cancelled: true } }); }],
      ["lost-then-consumed", async (t, _cid, _home, held) => {
        t.srv.onRelease = (b) => ({ status: 200, body: { boot: "same", results: Object.fromEntries((b.ids as string[]).map((id) => [id, "consumed"])) } });
        held.resolve("throw" as never);
      }],
    ];
    for (const [label, act] of fourWays) {
      const t = await boot();
      t.queue([["a.png", "image/png", 10]]);
      const q = t.pending();
      const held = deferred<{ status: number; body?: unknown }>();
      t.srv.onMessages = () => held.promise.then((v) => v);
      await t.submit("글");
      await t.clock.advance(50);
      const home = t.dash.run("activeThreadKey") as string;
      const cid = t.requests.find(t.isMsg)!.body.correlationId as string;
      t.dash.run('window.saveChatDraft(activeThreadKey); activeThreadKey = "dashboard:elsewhere"; window.restoreChatDraft(activeThreadKey); pendingQueued.length = 0;');
      await act(t, cid, home, held);
      await t.clock.advance(5_000);
      out.push(assert(
        `★⑦ 탭을 옮긴 뒤 «${label}» — 그 cid 의 미리보기 URL 이 정리된다(DOM 없어도) · 표가 빈다 · 되돌리지 않는 갈래라 큐로 안 돌아옴`,
        q.every((a: R) => t.revoked.includes(a.url)) && (t.dash.run("sentObjectUrls.size") as number) === 0 && t.pending().length === 0,
        show({ revoked: t.revoked, table: t.dash.run("sentObjectUrls.size"), pending: t.pending() }),
      ));
    }
    {
      // 큐 취소 확정 응답(①′) — 원 POST 가 아직 끝나지 않았어도 취소 확정 순간 정리된다.
      const t = await boot();
      t.dash.run("markTurnActive(activeThreadKey)");
      t.queue([["a.png", "image/png", 10]]);
      const q = t.pending();
      const held = deferred<{ status: number; body?: unknown }>();
      t.srv.onMessages = () => held.promise;
      await t.submit("대기 글");
      await t.clock.advance(50);
      const x = t.doc.querySelector(".queued-cancel") as R | null;
      const shownAfterUpload = x !== null && x.hidden === false && t.doc.querySelector(".upload-cancel") === null;
      if (x) (x as MElement).click();
      await t.clock.advance(5);
      const revokedAtCancel = t.revoked.slice();
      held.resolve({ status: 200, body: { cancelled: true } });
      await t.clock.advance(20);
      out.push(assert(
        "★⑦ 업로드가 끝나면 로컬 ✕ 대신 큐 취소 ✕(두 단계) · 큐 취소 확정 응답에서 그 cid 의 URL 정리(원 POST 결과 전) · 뒤이은 결과 처리는 멱등",
        shownAfterUpload && t.count((r) => r.url === "/api/cancel-queued") === 1 && q.every((a: R) => revokedAtCancel.includes(a.url)) &&
          t.revoked.length === revokedAtCancel.length,
        show({ shownAfterUpload, cancels: t.count((r) => r.url === "/api/cancel-queued"), revokedAtCancel, revoked: t.revoked }),
      ));
    }
    {
      // 첨부만 있는 두 버블(글 "") — 다른 cid 의 빈 글 echo 가 끌어가지 않는다. 글 폴백은 양쪽 모두 ID가 없을 때만.
      const t = await boot();
      t.dash.run("markTurnActive(activeThreadKey)");
      const held = deferred<{ status: number; body?: unknown }>();
      t.srv.onMessages = () => held.promise;
      t.queue([["a.png", "image/png", 10]]);
      await t.submit("");
      t.queue([["b.png", "image/png", 10]]);
      await t.submit("");
      await t.clock.advance(50);
      t.dash.run('queueOptimisticBubble("텔레그램 글", { cid: "c-text", queued: true })');
      const tk = t.dash.run("activeThreadKey") as string;
      const before = t.dash.run("pendingQueued.length") as number;
      t.dash.run(`renderEvent({ type: "channel.message.in", ts: Date.now(), payload: { threadKey: ${JSON.stringify(tk)}, text: "", correlationId: "someone-else" } })`);
      const afterEmpty = t.dash.run("pendingQueued.length") as number;
      const revokedAfterEmpty = t.revoked.length;
      const echo = (text: string, correlationId?: string) => t.dash.run(`renderEvent({ type: "channel.message.in", ts: Date.now() + 1, payload: ${JSON.stringify({ threadKey: tk, text, correlationId })} })`);
      t.dash.run(`globalThis.originalRows = pendingQueued.slice()`);
      const intact = () => t.revoked.length === 0 && t.dash.run(`pendingQueued.length === 3 &&
        originalRows.every((p,i) => p === pendingQueued[i] && (i < 2 ? p.hasAtt : p.cid === 'c-text' && p.el.querySelector('.queued-cancel')))`);
      echo("텔레그램 글", "other");
      const other = intact();
      echo("텔레그램 글");
      const missing = intact();
      echo("텔레그램 글", "c-text");
      const afterText = t.dash.run("pendingQueued.map((p) => p.text)") as string[];
      const promoted = t.dash.run(`pendingQueued.every((p,i) => p === originalRows[i] && p.hasAtt) &&
        !originalRows[2].el.classList.contains('queued') && !originalRows[2].el.querySelector('.queued-cancel')`);
      out.push(assert(
        "★⑦ 다른 cid 빈 글·같은 글·무ID에 대기와 취소권 유지, c-text만 승격·첨부 두 건과 URL 보존",
        before === 3 && afterEmpty === 3 && revokedAfterEmpty === 0 && !!other && !!missing && !!promoted &&
          JSON.stringify(afterText) === JSON.stringify(["", ""]) && t.revoked.length === 0,
        show({ before, afterEmpty, revokedAfterEmpty, other, missing, promoted, afterText, revoked: t.revoked }),
      ));
      t.dash.run(`queueOptimisticBubble('legacy', {queued:true}); globalThis.legacyRow = pendingQueued[2]`);
      echo("legacy");
      out.push(assert("★⑦ 양쪽 무ID 글은 호환 승격", !!t.dash.run(`legacyRow && !legacyRow.cid && !legacyRow.el.classList.contains('queued') &&
        pendingQueued.length === 2 && pendingQueued.every((p,i) => p === originalRows[i])`) && t.revoked.length === 0, show({ revoked: t.revoked })));
      held.resolve({ status: 200, body: { ok: true } });
      await t.clock.advance(20);
    }

    // ── ⑨ 누른 순간의 것으로 보낸다 · 차례 대기 중 취소 · 본문 유실 · 507 원인 (GPT R1 결함 1~5·7) ─────────────
    {
      // 1: 한도를 모르는 채 전송 → 보내기 전에 한도를 다시 묻고 **기다린다**(2026-12-13 ① — «모름» 은 통과가 아니다).
      //  1a 조회가 매달린 채 탭을 옮겼다 → 아무것도 보내지 않는다(옮긴 방으로 새지 않는다 — GPT R1 결함 1 의 그 위험) · 입력창·첨부는 비우지 않았다.
      const t = await boot({ health: "fail" });
      t.queue([["a.png", "image/png", 10]]);
      t.srv.onHealth = () => hang(); // 전송 때의 한도 재조회가 끝나지 않는다.
      t.$("chat-input").value = "A 방 글";
      t.$("chat-form").dispatchEvent(makeEvent("submit", { bubbles: true, cancelable: true }));
      t.dash.run('activeThreadKey = "dashboard:room-b";'); // 같은 동기 구간 직후 — 한도 조회는 아직 매달려 있다.
      await t.clock.advance(50);
      const kept1 = { input: t.$("chat-input").value, pending: t.pending().map((a: R) => a.name) };
      const sent1 = t.count(t.isCreate) + t.count(t.isMsg) + t.count(t.isPut);
      // 1b 다시 물어 한도를 받았다 → 그 한도로 재검사한 뒤 보낸 방으로 보낸다.
      const t2 = await boot({ health: "fail" });
      const tkA = t2.dash.run("activeThreadKey") as string;
      t2.queue([["a.png", "image/png", 10]]);
      t2.srv.onHealth = () => ({ status: 200, body: { ok: true, limits: LIMITS } });
      await t2.submit("한도 받음");
      await t2.clock.advance(50);
      const msg2 = t2.requests.find(t2.isMsg);
      // 1c 다시 물어도 모른다 → 보내지 않고 이유를 알린다(요청 0) · 글·첨부는 입력창에 그대로.
      const t3 = await boot({ health: "fail" });
      t3.queue([["a.png", "image/png", 10]]);
      await t3.submit("한도 모름");
      await t3.clock.advance(50);
      const toasts3 = [String(t3.$("toast").textContent)]; // 진짜 `showToast` 가 쓴 글
      const kept3 = { input: t3.$("chat-input").value, pending: t3.pending().map((a: R) => a.name) };
      const sent3 = t3.count(t3.isCreate) + t3.count(t3.isMsg) + t3.count(t3.isPut);
      // 1d 조회를 기다리는 사이 **진짜 탭 전환**(떠나는 방 draft 저장 → 새 방 draft 복원) · 새 방에서 글을 치고 → 그 뒤 조회가 한도를 들고 끝난다
      //  → 아무것도 보내지 않는다(옮긴 방의 입력창·첨부를 보낸 방 것으로 보내지 않는다 — R1 결함 1 · GPT R1 #8) · 원래 방 draft 에 글·첨부 그대로.
      const t4 = await boot({ health: "fail" });
      const tk4 = t4.dash.run("activeThreadKey") as string;
      t4.queue([["a.png", "image/png", 10]]);
      const health4 = deferred<{ status: number; body?: unknown }>();
      t4.srv.onHealth = () => health4.promise;
      t4.$("chat-input").value = "원래 방 글";
      t4.$("chat-form").dispatchEvent(makeEvent("submit", { bubbles: true, cancelable: true }));
      t4.dash.run('window.saveChatDraft(activeThreadKey); activeThreadKey = "dashboard:room-b"; window.restoreChatDraft(activeThreadKey);');
      t4.$("chat-input").value = "새 방에서 치는 중";
      health4.resolve({ status: 200, body: { ok: true, limits: LIMITS } });
      await t4.clock.advance(50);
      const sent4 = t4.count(t4.isCreate) + t4.count(t4.isMsg) + t4.count(t4.isPut);
      const draft4 = t4.dash.run(`(() => { const d = chatDrafts.get(${JSON.stringify(tk4)}); return d ? { text: d.text, n: d.attachments.length } : null; })()`) as R | null;
      out.push(assert(
        "★⑨-1d 한도 조회 중 진짜 탭 전환·새 방 입력 뒤 조회 성공 → 생성·조각·메시지 0 · 원래 방 draft 에 글·첨부 · 새 방 입력창 그대로",
        sent4 === 0 && draft4 !== null && draft4.text === "원래 방 글" && draft4.n === 1 && t4.$("chat-input").value === "새 방에서 치는 중",
        show({ sent4, draft4, input: t4.$("chat-input").value }),
      ));
      out.push(assert(
        "★⑨-1 한도를 모르면 보내기 전에 다시 묻고 기다린다 — a 매달린 채 탭을 옮기면 요청 0·입력창 그대로 / b 받으면 보낸 방으로 전송 / c 끝내 모르면 요청 0·안내·입력창 그대로",
        sent1 === 0 && kept1.input === "A 방 글" && JSON.stringify(kept1.pending) === JSON.stringify(["a.png"]) &&
          msg2 !== undefined && msg2.body.threadKey === tkA &&
          sent3 === 0 && kept3.input === "한도 모름" && JSON.stringify(kept3.pending) === JSON.stringify(["a.png"]) &&
          toasts3.includes(t3.i18n("chat.attach.limitsUnknown")),
        show({ sent1, kept1, msg2: msg2?.body, sent3, kept3, toasts3 }),
      ));
    }
    {
      // 2·3: 업로드를 기다리는 사이 추가 발신 채널을 켜고 탭을 옮긴다 — 원 메시지엔 누른 순간의 채널(없음), 작업 중 표시는 보낸 방.
      const t = await boot();
      const tkA = t.dash.run("activeThreadKey") as string;
      t.queue([["a.png", "image/png", 10]]);
      const gate = deferred<{ status: number; body?: unknown }>();
      t.srv.onPut = (id, offset, len) => {
        if (offset !== 0) return undefined;
        t.srv.uploads.get(id)!.size += len; // 서버는 받았다 — 응답만 붙잡아 둔다.
        return gate.promise;
      };
      t.srv.onMessages = () => hang(); // 응답 전 — 작업 중 표시가 켜진 상태를 본다.
      await t.submit("채널 고정");
      t.dash.run('egressChecked.add("telegram"); activeThreadKey = "dashboard:room-b";');
      gate.resolve({ status: 200, body: { size: 4 } });
      await t.clock.advance(50);
      const msg = t.requests.find(t.isMsg);
      const working = t.dash.run(`[activeTurns.has(${JSON.stringify(tkA)}), activeTurns.has("dashboard:room-b")]`) as boolean[];
      out.push(assert(
        "★⑨-2·3 업로드 중 켠 추가 발신 채널은 원 메시지에 실리지 않는다 · 작업 중 표시는 보낸 방에만(옮긴 방 아님)",
        msg !== undefined && !("outboundChannels" in msg.body) && working[0] === true && working[1] === false,
        show({ msg: msg?.body, working }),
      ));
    }
    {
      // 4: 같은 방 두 번째 전송이 앞 전송 차례를 기다리는 중 로컬 ✕ → 생성 요청 없이 즉시 복원, 앞 전송은 계속.
      const t = await boot();
      t.queue([["a.png", "image/png", 3]]);
      const gate = deferred<{ status: number; body?: unknown }>();
      t.srv.onPut = (id, _offset, len) => {
        if (id !== "u1") return undefined;
        t.srv.uploads.get(id)!.size += len;
        return gate.promise;
      };
      await t.submit("첫째");
      t.queue([["b.txt", "text/plain", 3]]);
      await t.submit("둘째");
      await t.clock.advance(20);
      const xs = t.doc.querySelectorAll(".ev.local .upload-cancel") as MElement[];
      if (xs.length === 2) xs[1]!.click();
      await t.clock.advance(20);
      const createsWhileWaiting = t.count(t.isCreate);
      const restored = { input: t.$("chat-input").value, pending: t.pending().map((a: R) => a.name) };
      // 셋째(복원된 둘째를 다시 보냄)는 첫째가 끝나기 전엔 시작하지 않는다 — 취소된 것이 먼저 끝나도 줄은 첫째를 기다린다.
      await t.submit("셋째");
      await t.clock.advance(20);
      const createsBeforeFirstDone = t.count(t.isCreate);
      gate.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(50);
      const msgs = t.requests.filter(t.isMsg);
      out.push(assert(
        "★⑨-4 차례를 기다리던 둘째 전송의 로컬 ✕ → 생성 요청 0·즉시 복원(글·첨부) · 셋째는 첫째가 끝나기 전 생성 0(탭당 동시 1) · 끝난 뒤 첫째(u1)·셋째(u2) 순서로 /messages",
        xs.length === 2 && createsWhileWaiting === 1 && restored.input === "둘째" && JSON.stringify(restored.pending) === JSON.stringify(["b.txt"]) &&
          createsBeforeFirstDone === 1 && msgs.length === 2 && JSON.stringify(msgs.map((m) => m.body.uploads)) === JSON.stringify([["u1"], ["u2"]]),
        show({ xs: xs.length, createsWhileWaiting, restored, createsBeforeFirstDone, msgs: msgs.map((m) => m.body) }),
      ));
    }
    {
      // 5: 조각 200 의 본문만 끊김(서버는 받았다) → 같은 오프셋 재시도 → 409 {size} 로 이어 감 · 중복 바이트 0.
      const t = await boot();
      t.queue([["a.png", "image/png", 10]]);
      let first = true;
      t.srv.onPut = (id, offset, len) => {
        if (!first || offset !== 0) return undefined;
        first = false;
        const u = t.srv.uploads.get(id)!;
        u.size += len; // 서버는 받았다
        return { status: 200, brokenBody: true };
      };
      await t.submit("본문 유실");
      await t.clock.advance(60_000);
      const puts = t.requests.filter(t.isPut).map((r) => r.url.split("offset=")[1]);
      const msg = t.requests.find(t.isMsg);
      out.push(assert(
        "★⑨-5 조각 응답 헤더 뒤 본문 유실 → 같은 오프셋 재시도 → 409 {size} 에서 이어 감 → /messages 1회 · 서버 크기 = 파일 크기",
        JSON.stringify(puts) === JSON.stringify(["0", "0", "4", "8"]) && msg !== undefined && t.srv.uploads.get("u1")!.size === 10,
        show({ puts, msg: msg?.body, size: t.srv.uploads.get("u1")?.size, local: t.localTexts() }),
      ));
    }
    {
      // 7: 507 의 원인 코드로 문구를 가른다 — 공간 부족 vs 확인 불가.
      const t = await boot();
      t.queue([["a.png", "image/png", 10]]);
      t.srv.onCreate = () => ({ status: 507, body: { error: "disk unknown", code: "disk-unknown" } });
      await t.submit("확인 불가");
      await t.clock.advance(50);
      const local = t.localTexts();
      out.push(assert(
        "★⑨-7 생성 507 disk-unknown → «확인할 수 없음» 문구(«공간 부족» 아님) · 복원",
        local.includes(t.i18n("chat.upload.storageUnavailable")) && !local.includes(t.i18n("chat.upload.disk")) && t.pending().length === 1,
        show({ local, pending: t.pending() }),
      ));
    }
    {
      // 7b: 507 인데 본문(원인 코드)을 못 읽었다 — 공간 부족이라 단정하지 않는다(일반 실패 문구) · 재시도 없음 · 복원.
      const t = await boot();
      t.queue([["a.png", "image/png", 10]]);
      t.srv.onPut = () => ({ status: 507, brokenBody: true });
      await t.submit("원인 모름");
      await t.clock.advance(60_000);
      const local = t.localTexts();
      out.push(assert(
        "★⑨-7b 조각 507 + 본문 유실 → «공간 부족» 아님·일반 실패 문구 · PUT 1회(재시도 없음) · 복원",
        !local.includes(t.i18n("chat.upload.disk")) && local.includes(t.i18n("chat.upload.failed", { name: "a.png" })) &&
          t.count(t.isPut) === 1 && t.pending().length === 1,
        show({ local, puts: t.count(t.isPut), pending: t.pending() }),
      ));
    }

    const errors = boots.flatMap((b) => b.clock.errors);
    out.push(assert("실행 오류 0(타이머·프라미스 거부가 조용히 삼켜지지 않았다)", errors.length === 0 && boots.length >= 12, show({ boots: boots.length, errors })));
    return out;
  },
};
