/**
 * 회귀: **같은 대화의 전송 순서 — 앞 첨부 메시지가 접수되기 전엔 뒤 메시지가 나가지 않는다** (2026-12-13 v0.91.0 후보 ②·①·③·④).
 *
 * 지키는 것(진짜 대시보드 파일 — 미니 DOM · 손으로 조종하는 가짜 `/api` · 손으로 돌리는 시계):
 *  ② 첨부 A 를 올리는 동안·A 의 `/messages` 응답(=턴)이 아직인 동안 뒤 글 B·선택지 답은 `/messages` 0 →
 *     A 의 접수 echo(그 상관 id 의 `channel.message.in`)가 오면 **A 응답을 붙잡은 채** B 가 정확히 1회 나간다(답변 완료까지 줄 세우지 않는다) ·
 *     echo 없이 A 응답이 오면 그때 · A 업로드 실패·로컬 ✕·명확한 4xx 에도 B 는 1회(붙들어 두지도 버리지도 않는다) ·
 *     `/stop`·다른 대화는 붙들지 않는다 · 붙들린 B 의 로컬 ✕ → B 는 영영 안 나가고 글은 입력창으로, 그 뒤 메시지도 A 를 추월하지 않는다
 *  ① 4xx 로 끝난 업로드 메시지의 id 회수(요청당 서버 개수 상한 이하) · 실패 복원이 넘친 묶음(10+1)·총량 초과(2+2+1.5GiB)는 보낼 때 막는다(요청 0)
 *  ③ 0바이트 파일만 알리고 빼며 다른 첨부·글은 간다
 *  ④ 업로드 중에 이 방에서 다른 턴이 시작됐으면 — 보낼 때 큐 취소 ✕ 를 단다 · 실패해도 그 턴의 작업 표시를 끄지 않는다
 * 등급: 동작(진짜 소스). 실제 브리지 접수·진행 턴 끼워넣기는 격리 브라우저 실흐름(증거 폴더) 몫이다.
 */
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootUploadDash, deferred, LIMITS } from "./_dashboard-upload-dom.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
const show = (v: unknown): string => JSON.stringify(v).slice(0, 900);
const GiB = 1024 ** 3;
/** 응답이 오지 않는 요청(=턴이 아직 끝나지 않음). */
const hangReply = (): Promise<never> => new Promise(() => {});

export const check: RegressionCheck = {
  name: "dashboard-send-order",
  guards:
    "첨부를 올리는 사이 보낸 글·선택지 답이 앞 첨부 메시지를 추월 · 순서를 지키려다 앞 답변이 끝날 때까지 뒤 메시지(진행 중 추가 지시)를 막음 · 앞 실패·취소에 뒤 메시지가 사라지거나 두 번 감 · 4xx 뒤 업로드 미회수 · 복원으로 넘친 첨부가 그대로 올라감 · 빈 파일 하나로 메시지 전체 실패 · 업로드 전 바쁨 값으로 다른 턴 표시를 끔",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const boots: Array<Awaited<ReturnType<typeof bootUploadDash>>> = [];
    const boot = async (o?: Parameters<typeof bootUploadDash>[0]) => { const t = await bootUploadDash(o); boots.push(t); return t; };
    type T = Awaited<ReturnType<typeof bootUploadDash>>;
    const msgs = (t: T): R[] => t.requests.filter(t.isMsg).map((r) => r.body as R);
    /** 그 글의 낙관 버블에서 로컬 ✕(보내기 전 단계)를 누른다 — 진짜 처리기. 있었으면 true. */
    const clickLocalX = (t: T, text: string): boolean =>
      t.dash.run(`(() => { const p = pendingQueued.find((q) => q.text === ${JSON.stringify(text)}); const x = p && p.el.querySelector(".upload-cancel"); if (!x) return false; x.click(); return true; })()`) as boolean;
    const echo = (t: T, tk: string, cid: string): void => {
      t.dash.run(`renderEvent({ type: "channel.message.in", ts: Date.now(), payload: { threadKey: ${JSON.stringify(tk)}, text: "", correlationId: ${JSON.stringify(cid)} } })`);
    };
    /** 브리지가 그 상관 id 의 자리 확정(또는 끝남)을 알렸다 — `channel.message.placed`. */
    const placed = (t: T, tk: string, cid: string): void => {
      t.dash.run(`renderEvent({ type: "channel.message.placed", ts: Date.now(), payload: { threadKey: ${JSON.stringify(tk)}, correlationId: ${JSON.stringify(cid)} } })`);
    };
    /** 그 대화의 턴이 시작됐다 — 어댑터가 내는 `llm.turn_meta`(끼워넣기 채널은 그보다 먼저 열린다). */
    const turnMeta = (t: T, tk: string): void => {
      t.dash.run(`renderEvent({ type: "llm.turn_meta", ts: Date.now(), payload: { threadKey: ${JSON.stringify(tk)}, adapter: "codex", model: "m" } })`);
    };
    /** A 가 접수돼 그 턴이 시작됐다(echo → turn_meta). */
    const started = (t: T, tk: string, cid: string): void => { echo(t, tk, cid); turnMeta(t, tk); };
    /** A(첨부·조각 응답을 붙잡음) → B(글). A 의 `/messages` 는 붙잡아 둔다(=턴이 아직 끝나지 않음). */
    const startAB = async (t: T, opts?: { aMessages?: (b: R) => unknown }) => {
      const put = deferred<{ status: number; body?: unknown }>();
      t.srv.onPut = (id, offset, len, signal) => {
        if (id !== "u1" || offset !== 0) return undefined;
        t.srv.uploads.get(id)!.size += len;
        // 브라우저 fetch 처럼 중단 신호에 끊긴다(로컬 ✕).
        return new Promise((resolve, reject) => {
          void put.promise.then(resolve);
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
      };
      const aHeld = deferred<{ status: number; body?: unknown }>();
      t.srv.onMessages = (b) => {
        if (Array.isArray(b.uploads)) return (opts?.aMessages?.(b) as never) ?? aHeld.promise;
        return { status: 200, body: { replyText: "", steered: true } };
      };
      t.queue([["a.png", "image/png", 3]]);
      await t.submit("A 이 사진 봐줘");
      await t.submit("B 3절만 요약");
      await t.clock.advance(20);
      return { put, aHeld };
    };

    // ── ② 핵심: 업로드 중·A 응답 대기 중엔 B 0 → A echo 에 B 1회(A 응답은 아직 붙잡힘) ─────────────
    {
      const t = await boot();
      const tk = t.dash.run("activeThreadKey") as string;
      const { put, aHeld } = await startAB(t);
      const duringUpload = msgs(t).length;
      const heldBubble = t.dash.run(`pendingQueued.some((p) => p.text === "B 3절만 요약" && p.el.classList.contains("queued") && !!p.el.querySelector(".upload-cancel"))`) as boolean;
      put.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(20);
      const afterUpload = msgs(t).map((m) => m.text);
      const aCid = String(msgs(t)[0]?.correlationId ?? "");
      echo(t, tk, aCid); // 브리지가 A 를 받았다 — 그 턴은 아직 시작 준비 중(끼워넣기 채널 전)일 수 있다.
      await t.clock.advance(20);
      const echoOnly = msgs(t).length;
      turnMeta(t, tk); // A 의 턴이 시작됐다 — A 응답(턴 끝)은 아직이다.
      await t.clock.advance(20);
      const afterEcho = msgs(t).map((m) => m.text);
      const bOrderAfter = msgs(t)[1]?.orderAfter;
      await t.clock.advance(5_000);
      const later = msgs(t).length;
      aHeld.resolve({ status: 200, body: { replyText: "" } });
      await t.clock.advance(20);
      out.push(assert(
        "★②-1 A 업로드 중 B 의 /messages 0(B 는 «대기 중» 버블·로컬 ✕) → A 업로드 끝 → A 만 → A 의 접수 echo 만으로는 B 0(턴 시작 준비 중) → 그 대화의 turn_meta 에 B 정확히 1회(A 응답은 아직 붙잡힘 — 답변 완료까지 줄 세우지 않는다) · B 는 `orderAfter`=A 를 싣는다(echo 가 그 값보다 늦을 수 있는 브리지 쪽 순서 보장)",
        duringUpload === 0 && heldBubble && JSON.stringify(afterUpload) === JSON.stringify(["A 이 사진 봐줘"]) &&
          echoOnly === 1 && JSON.stringify(afterEcho) === JSON.stringify(["A 이 사진 봐줘", "B 3절만 요약"]) && later === 2 && msgs(t).length === 2 &&
          (bOrderAfter === undefined || JSON.stringify(bOrderAfter) === JSON.stringify([aCid])), // 턴 시작 뒤엔 A 가 자리를 잡았다 — 실어도·안 실어도 브리지는 곧바로 넘긴다(②-1c)
        show({ duringUpload, heldBubble, afterUpload, echoOnly, afterEcho, bOrderAfter, aCid, later, final: msgs(t).map((m) => m.text) }),
      ));
    }
    // ── ② echo 만 받고(턴 시작 신호 없음) 10초 · A 가 응답 시한 504(running) — 둘 다 B 는 `orderAfter`=A 를 싣는다 (2026-12-13 GPT R2 #1) ──
    //  echo 는 핸들러 진입일 뿐이다 — 브리지는 그 뒤 A 의 자리 확정(끼워넣기 채널이 열림)까지 B 를 붙든다. 싣지 않으면 B 가 A 의 턴 준비 사이에
    //  닿아 다음 턴으로 줄 섰다. 504 running 도 핸들러는 아직 돈다.
    {
      const t = await boot();
      const tk = t.dash.run("activeThreadKey") as string;
      const { put } = await startAB(t);
      put.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(20);
      const aCid = String(msgs(t)[0]?.correlationId ?? "");
      echo(t, tk, aCid);
      await t.clock.advance(9_000);
      const at9s = msgs(t).length;
      await t.clock.advance(1_100);
      const bAfter = msgs(t)[1]?.orderAfter;
      const bArrived = msgs(t)[1]?.orderAfterArrived;
      const t2 = await boot();
      const { put: put2, aHeld: aHeld2 } = await startAB(t2);
      put2.resolve({ status: 200, body: { size: 3 } });
      await t2.clock.advance(20);
      const a2Cid = String(msgs(t2)[0]?.correlationId ?? "");
      aHeld2.resolve({ status: 504, body: { error: "timeout", accepted: true, running: true } });
      await t2.clock.advance(20);
      const b2After = msgs(t2)[1]?.orderAfter;
      const b2Arrived = msgs(t2)[1]?.orderAfterArrived;
      // A 하나만(뒤 메시지의 응답이 A 를 빼는 길을 막고) 504 running → echo 만이면 다음 C 가 A 를 싣는다 · 같은 대화의 턴 시작(재연결이 다시 보낸 옛 턴
      //  신호일 수 있다)으로는 빼지 않는다 — D 도 싣는다 · 브리지의 그 id 자리 확정 알림(`channel.message.placed`)에만 뺀다 — E 는 싣지 않고 추적 상태 0
      const t3 = await boot();
      const tk3 = t3.dash.run("activeThreadKey") as string;
      t3.queue([["a.png", "image/png", 3]]);
      t3.srv.onMessages = (b) => (Array.isArray(b.uploads) ? { status: 504, body: { error: "timeout", accepted: true, running: true } } : hangReply()) as never;
      await t3.submit("A3 시한");
      await t3.clock.advance(50);
      const a3Cid = String(msgs(t3)[0]?.correlationId ?? "");
      echo(t3, tk3, a3Cid);
      await t3.submit("C3 echo 뒤");
      await t3.clock.advance(20);
      const c3 = msgs(t3).find((m) => m.text === "C3 echo 뒤");
      turnMeta(t3, tk3); // 옛 턴 신호의 재생일 수 있다 — A 의 자리 증거가 아니다
      await t3.submit("D3 턴 신호 뒤");
      await t3.clock.advance(20);
      const d3s = msgs(t3).filter((m) => m.text === "D3 턴 신호 뒤");
      placed(t3, "dashboard:other-thread", a3Cid); // 다른 대화의 같은 상관 id — 이 대화의 A 는 그대로
      await t3.submit("D3b 다른 대화 알림 뒤");
      await t3.clock.advance(20);
      const d3b = msgs(t3).filter((m) => m.text === "D3b 다른 대화 알림 뒤");
      const evCountBefore = t3.dash.run(`evCount`) as number;
      placed(t3, tk3, a3Cid);
      const evCountAfter = t3.dash.run(`evCount`) as number; // 순서 신호는 이벤트 수에 안 샌다
      await t3.submit("E3 자리 확정 뒤");
      await t3.clock.advance(20);
      const e3s = msgs(t3).filter((m) => m.text === "E3 자리 확정 뒤");
      const left3 = t3.dash.run(`unadmittedArrived.size > 0 || unadmittedBoot.size > 0 || (unadmitted.get(${JSON.stringify(tk3)}) || []).length > 0`) as boolean;
      // 자리 확정 알림으로 먼저 뺀 A 에 늦은 504 가 와도 도착 표시·목록을 되살리지 않는다
      const t7 = await boot();
      const tk7 = t7.dash.run("activeThreadKey") as string;
      t7.queue([["a.png", "image/png", 3]]);
      const a7Held = deferred<{ status: number; body?: unknown }>();
      t7.srv.onMessages = (b) => (Array.isArray(b.uploads) ? a7Held.promise : { status: 200, body: { replyText: "" } }) as never;
      await t7.submit("A7 늦은 504");
      await t7.clock.advance(50);
      const a7Cid = String(msgs(t7)[0]?.correlationId ?? "");
      echo(t7, tk7, a7Cid);
      placed(t7, tk7, a7Cid);
      a7Held.resolve({ status: 504, body: { error: "timeout", accepted: true, running: true } });
      await t7.clock.advance(50);
      const late504 = t7.dash.run(`unadmittedArrived.has(${JSON.stringify(a7Cid)}) || (unadmitted.get(${JSON.stringify(tk7)}) || []).includes(${JSON.stringify(a7Cid)})`) as boolean;
      // 첨부 + 턴 없는 명령 · echo 두 번 · 자리 확정 알림 · 응답 유실(502) → release 관측 consumed — 뒤 메시지 없이도 추적 상태 0
      const t8 = await boot();
      const tk8 = t8.dash.run("activeThreadKey") as string;
      t8.queue([["a.png", "image/png", 3]]);
      const a8Held = deferred<{ status: number; body?: unknown }>();
      t8.srv.onMessages = (b) => (Array.isArray(b.uploads) ? a8Held.promise : { status: 200, body: { replyText: "" } }) as never;
      t8.srv.onRelease = () => ({ status: 200, body: { boot: "same", results: { u1: "consumed" } } });
      await t8.submit("/clear 첨부 응답 유실");
      await t8.clock.advance(50);
      const a8Cid = String(msgs(t8)[0]?.correlationId ?? "");
      echo(t8, tk8, a8Cid);
      echo(t8, tk8, a8Cid);
      placed(t8, tk8, a8Cid);
      a8Held.resolve({ status: 502, body: { error: "bridge unreachable" } });
      await t8.clock.advance(300);
      const left8 = t8.dash.run(`unadmittedArrived.size > 0 || unadmittedBoot.size > 0 || (unadmitted.get(${JSON.stringify(tk8)}) || []).length > 0`) as boolean;
      out.push(assert(
        "★②-1c A 504 running 뒤 echo 만이면 다음 C 는 `orderAfter`=A·`orderAfterArrived`=A · 같은 대화의 턴 신호(옛 신호 재생일 수 있다)로는 안 뺌 — D 도 `orderAfter`=A · 다른 대화의 같은 id 알림으로는 안 뺌 · 브리지의 그 대화·그 id 자리 확정 알림(`channel.message.placed`)에만 뺌(이벤트 수에 안 샘) — E 는 정확히 1건·`orderAfter` 없음·추적 상태 0 · 알림 뒤 늦은 504 는 되살리지 않음 · 턴 없는 첨부 명령은 echo 두 번+알림+응답 유실(consumed)에도 추적 상태 0",
        a3Cid !== "" && JSON.stringify(c3?.orderAfter) === JSON.stringify([a3Cid]) && JSON.stringify(c3?.orderAfterArrived) === JSON.stringify([a3Cid]) &&
          d3s.length === 1 && JSON.stringify(d3s[0]!.orderAfter) === JSON.stringify([a3Cid]) &&
          d3b.length === 1 && JSON.stringify(d3b[0]!.orderAfter) === JSON.stringify([a3Cid]) && evCountAfter === evCountBefore &&
          e3s.length === 1 && e3s[0]!.orderAfter === undefined && e3s[0]!.orderAfterArrived === undefined && !left3 &&
          a7Cid !== "" && late504 === false && a8Cid !== "" && left8 === false,
        show({ a3Cid, c3, d3s, d3b, evCountBefore, evCountAfter, e3s, left3, late504, left8 }),
      ));
      out.push(assert(
        "★②-1b A 의 echo 만 받고 턴 시작 신호가 없으면 9초엔 B 0 → 10초에 B 1회 `orderAfter`=A(echo 로 A 를 빼지 않는다)·`orderAfterArrived`=A(echo = 도착 증거) · A 가 504 running 이면(echo 없이도) B 는 곧바로 나가되 `orderAfter`=A·`orderAfterArrived`=A",
        at9s === 1 && msgs(t).length === 2 && JSON.stringify(bAfter) === JSON.stringify([aCid]) && JSON.stringify(bArrived) === JSON.stringify([aCid]) &&
          msgs(t2).length === 2 && JSON.stringify(b2After) === JSON.stringify([a2Cid]) && JSON.stringify(b2Arrived) === JSON.stringify([a2Cid]),
        show({ at9s, bAfter, bArrived, aCid, n2: msgs(t2).length, b2After, b2Arrived, a2Cid }),
      ));
    }
    // ── ② echo 를 못 받아도(SSE 끊김) — A 응답이 오면 그때, 응답도 없으면 10초 뒤 B 1회 · 접수를 모르는 동안 뒤 메시지는 `orderAfter`=A ──
    {
      const t = await boot();
      const { put, aHeld } = await startAB(t);
      put.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(20);
      const beforeReply = msgs(t).length;
      aHeld.resolve({ status: 200, body: { replyText: "", steered: true } });
      await t.clock.advance(20);
      const afterReply = msgs(t).map((m) => `${m.text}|${m.orderAfter ?? ""}`);
      const aCid = String(msgs(t)[0]?.correlationId ?? "");
      // 응답도 echo 도 없다(A 턴이 길고 SSE 가 끊김) — 10초 상한에서 놓는다. 그 뒤 보낸 글도 A 의 접수를 모르므로 `orderAfter`=A.
      const t2 = await boot();
      const { put: put2 } = await startAB(t2);
      put2.resolve({ status: 200, body: { size: 3 } });
      await t2.clock.advance(9_000);
      const at9s = msgs(t2).length;
      await t2.clock.advance(1_100);
      const a2Cid = String(msgs(t2)[0]?.correlationId ?? "");
      const after10s = msgs(t2).map((m) => `${m.text}|${JSON.stringify(m.orderAfter) === JSON.stringify([a2Cid]) ? "A" : m.orderAfter ?? ""}`);
      // B 가 `orderAfter`=A 를 싣고 핸들러까지 간 응답(200)을 받았다 = 브리지가 A 를 이미 정리했다 → 그 뒤 글 D 는 A 를 싣지 않는다.
      await t2.submit("D 하나 더");
      await t2.clock.advance(20);
      const dOrder = msgs(t2).at(-1)?.orderAfter !== undefined;
      echo(t2, t2.dash.run("activeThreadKey") as string, a2Cid); // 늦은 echo — 이미 D 앞에서 빠졌으니 E 도 싣지 않는다(echo 자체는 빼는 근거가 아니다 — ②-1b).
      await t2.submit("E 마지막");
      await t2.clock.advance(20);
      const eOrder = msgs(t2).at(-1)?.orderAfter;
      out.push(assert(
        "★②-2 echo 없이 A 응답이 오면 그때 B 1회(응답 = 접수 확정 → `orderAfter` 없음) · 응답도 echo 도 없으면 9초엔 B 0 → 10초 상한에 B 1회(`orderAfter`=A) · B 가 핸들러까지 간 응답을 받으면 그 뒤 D 는 A 를 싣지 않음 · E 도 없음",
        beforeReply === 1 && JSON.stringify(afterReply) === JSON.stringify(["A 이 사진 봐줘|", "B 3절만 요약|"]) && aCid !== "" &&
          at9s === 1 && JSON.stringify(after10s) === JSON.stringify(["A 이 사진 봐줘|", "B 3절만 요약|A"]) && dOrder === false && eOrder === undefined,
        show({ beforeReply, afterReply, at9s, after10s, dOrder, eOrder }),
      ));
    }
    // ── ② A 의 /messages 가 수락 불명(accepted 없는 502)으로 끝남 → 확인(release 관측)이 끝날 때까지 뒤 메시지는 `orderAfter`=A ──
    {
      const t = await boot();
      t.queue([["a.png", "image/png", 3]]);
      const rel = deferred<{ status: number; body?: unknown }>();
      t.srv.onMessages = (b) => (Array.isArray(b.uploads) ? { status: 502, body: { error: "bridge unreachable" } } : { status: 200, body: { replyText: "", steered: true } });
      t.srv.onRelease = () => rel.promise; // 확인 중(브리지가 아직 첨부를 옮기는 중일 수 있다)
      await t.submit("A 불명");
      await t.clock.advance(50);
      await t.submit("C 확인 중에 보냄");
      await t.clock.advance(20);
      const aCid = String(msgs(t)[0]?.correlationId ?? "");
      const cWhileChecking = JSON.stringify(msgs(t).find((m) => m.text === "C 확인 중에 보냄")?.orderAfter) === JSON.stringify([aCid]);
      rel.resolve({ status: 200, body: { boot: "same", results: { u1: "consumed" } } });
      await t.clock.advance(50);
      const resurrected = t.dash.run(`unadmittedArrived.has(${JSON.stringify(aCid)})`) as boolean; // C 의 응답으로 이미 뺀 A — 늦은 consumed 가 되살리지 않는다
      await t.submit("D 확인 뒤");
      await t.clock.advance(20);
      const ds = msgs(t).filter((m) => m.text === "D 확인 뒤");
      const dAfter = ds.length === 1 ? ds[0]!.orderAfter : "D 가 정확히 1건이 아님";
      out.push(assert(
        "★②-2b A /messages 502(수락 불명) → release 관측이 끝나기 전 보낸 C 는 `orderAfter`=A(브리지가 A 의 넘김까지 기다리게) · C 가 핸들러까지 간 응답을 받은 뒤 D 는 싣지 않음 · 그 뒤 늦은 consumed 가 A 의 도착 표시를 되살리지 않음",
        aCid !== "" && cWhileChecking && dAfter === undefined && resurrected === false,
        show({ aCid, posts: msgs(t).map((m) => `${m.text}|${JSON.stringify(m.orderAfter ?? "")}`), dAfter }),
      ));
      // ★«넘김»(consumed — 핸들러에 넘겼다)은 자리 확정이 아니다(GPT R3 #1): 그 뒤 처음 보낸 D2 는 `orderAfter`=A2 · 그 첨부의 브리지 수명(`orderAfterBoots`)도 싣는다.
      //  «안 넘김»(released)이면 뺀다 — 그 뒤 E3 는 싣지 않는다.
      const t2 = await boot();
      t2.queue([["a.png", "image/png", 3]]);
      t2.srv.onMessages = (b) => (Array.isArray(b.uploads) ? { status: 502, body: { error: "bridge unreachable" } } : { status: 200, body: { replyText: "", steered: true } });
      t2.srv.onRelease = () => ({ status: 200, body: { boot: "same", results: { u1: "consumed" } } });
      await t2.submit("A2 불명");
      await t2.clock.advance(200);
      await t2.submit("D2 넘김 확인 뒤");
      await t2.clock.advance(20);
      const a2Cid = String(msgs(t2)[0]?.correlationId ?? "");
      const d2 = msgs(t2).find((m) => m.text === "D2 넘김 확인 뒤");
      const t3 = await boot();
      t3.queue([["a.png", "image/png", 3]]);
      t3.srv.onMessages = (b) => (Array.isArray(b.uploads) ? { status: 502, body: { error: "bridge unreachable" } } : { status: 200, body: { replyText: "", steered: true } });
      t3.srv.onRelease = () => ({ status: 200, body: { boot: "same", results: { u1: "released" } } });
      await t3.submit("A3 불명");
      await t3.clock.advance(200);
      await t3.submit("E3 안 넘김 확인 뒤");
      await t3.clock.advance(20);
      const e3 = msgs(t3).find((m) => m.text === "E3 안 넘김 확인 뒤");
      // 연결 예외 가지(응답 자체가 없음 — «Failed to fetch»)도 같다: «넘김» 이면 남긴다
      const t4 = await boot();
      t4.queue([["a.png", "image/png", 3]]);
      t4.srv.onMessages = (b) => (Array.isArray(b.uploads) ? "throw" : { status: 200, body: { replyText: "", steered: true } }) as never;
      t4.srv.onRelease = () => ({ status: 200, body: { boot: "same", results: { u1: "consumed" } } });
      await t4.submit("A4 끊김");
      await t4.clock.advance(200);
      await t4.submit("D4 넘김 확인 뒤");
      await t4.clock.advance(20);
      const a4Cid = String(msgs(t4)[0]?.correlationId ?? "");
      const d4 = msgs(t4).find((m) => m.text === "D4 넘김 확인 뒤");
      out.push(assert(
        "★②-2c 응답 유실 뒤 release 관측 «넘김»(consumed)이면 A 는 남아 다음 D 가 `orderAfter`=A·`orderAfterBoots`={A:첨부의 bootId} · «안 넘김»(released)이면 다음 E 는 싣지 않음 · 연결 예외 가지도 «넘김» 이면 남김",
        a2Cid !== "" && JSON.stringify(d2?.orderAfter) === JSON.stringify([a2Cid]) && JSON.stringify(d2?.orderAfterBoots) === JSON.stringify({ [a2Cid]: "B1" }) &&
          JSON.stringify(d2?.orderAfterArrived) === JSON.stringify([a2Cid]) &&
          msgs(t3).filter((m) => m.text === "E3 안 넘김 확인 뒤").length === 1 && e3 !== undefined && e3.orderAfter === undefined && a4Cid !== "" && JSON.stringify(d4?.orderAfter) === JSON.stringify([a4Cid]),
        show({ d2, e3, d4 }),
      ));
    }
    // ── ② A 업로드 실패 · 로컬 ✕ · 4xx — B 는 1회, A 는 복원 · 4xx 는 회수 ──
    {
      const fail = await boot();
      await startAB(fail).then(async ({ put }) => { put.resolve({ status: 507, body: { error: "disk", code: "disk-full" } }); await fail.clock.advance(50); });
      const cancel = await boot();
      await startAB(cancel);
      clickLocalX(cancel, "A 이 사진 봐줘"); // A 의 로컬 ✕
      await cancel.clock.advance(50);
      const reject = await boot();
      const { put } = await startAB(reject, { aMessages: () => ({ status: 413, body: { error: "too large", code: "upload-total-too-large" } }) });
      put.resolve({ status: 200, body: { size: 3 } });
      await reject.clock.advance(50);
      const rel = reject.requests.filter(reject.isRelease).map((r) => r.body.ids);
      const texts = (t: T) => msgs(t).map((m) => m.text);
      out.push(assert(
        "★②-3 A 업로드 실패(507)·A 로컬 ✕·A /messages 413 — 셋 다 B /messages 정확히 1회 · A 의 글·첨부는 입력창으로 복원 · 413 은 이번 전송 id 회수(u1)",
        JSON.stringify(texts(fail)) === JSON.stringify(["B 3절만 요약"]) && fail.$("chat-input").value === "A 이 사진 봐줘" && fail.pending().length === 1 &&
          JSON.stringify(texts(cancel)) === JSON.stringify(["B 3절만 요약"]) && cancel.$("chat-input").value === "A 이 사진 봐줘" && cancel.pending().length === 1 &&
          JSON.stringify(texts(reject)) === JSON.stringify(["A 이 사진 봐줘", "B 3절만 요약"]) && reject.pending().length === 1 && JSON.stringify(rel) === JSON.stringify([["u1"]]),
        show({ fail: texts(fail), cancel: texts(cancel), reject: texts(reject), rel, pend: [fail.pending().length, cancel.pending().length, reject.pending().length] }),
      ));
    }
    // ── ② 선택지 답은 붙들고 · /stop 과 다른 대화는 붙들지 않는다 ──
    {
      const t = await boot();
      const tk = t.dash.run("activeThreadKey") as string;
      const { put } = await startAB(t);
      t.dash.run('globalThis.__opt = submitOptionValue("옵션2", "p-1", { promptAnswerBy: "typed" });');
      t.dash.run('void sendChatMessage("/stop", [], undefined);');
      t.dash.run('activeThreadKey = "dashboard:room-b";');
      await t.submit("다른 방 글");
      await t.clock.advance(20);
      const early = msgs(t).map((m) => `${m.threadKey === tk ? "A방" : "B방"}:${m.text}`);
      put.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(20);
      const aCid = String(msgs(t).find((m) => Array.isArray(m.uploads))?.correlationId ?? "");
      started(t, tk, aCid);
      await t.clock.advance(20);
      const all = msgs(t).map((m) => `${m.threadKey === tk ? "A방" : "B방"}:${m.text}${m.promptId ? "#" + m.promptId + ":" + m.promptAnswerBy : ""}`);
      out.push(assert(
        "★②-4 업로드 중 `/stop`·다른 대화 글은 바로 나가고, 같은 대화 선택지 답·글은 A 접수 뒤 누른 순서대로 1회씩",
        JSON.stringify(early) === JSON.stringify(["A방:/stop", "B방:다른 방 글"]) &&
          JSON.stringify(all) === JSON.stringify(["A방:/stop", "B방:다른 방 글", "A방:A 이 사진 봐줘", "A방:B 3절만 요약", "A방:옵션2#p-1:typed"]),
        show({ early, all }),
      ));
    }
    // ── ② 붙들린 B 의 로컬 ✕ → B 는 안 나가고 글은 입력창으로 · 그 뒤 C 도 A 를 추월하지 않는다 ──
    {
      const t = await boot();
      const tk = t.dash.run("activeThreadKey") as string;
      const { put } = await startAB(t);
      const bx = clickLocalX(t, "B 3절만 요약");
      await t.clock.advance(20);
      const restored = t.$("chat-input").value;
      t.$("chat-input").value = "";
      await t.submit("C 이어서");
      await t.clock.advance(20);
      const beforeA = msgs(t).length;
      put.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(20);
      started(t, tk, String(msgs(t)[0]?.correlationId ?? ""));
      await t.clock.advance(20);
      out.push(assert(
        "★②-5 붙들린 B 의 로컬 ✕ → B /messages 0 · B 글은 입력창으로 · 뒤에 보낸 C 도 A 접수 전엔 0 → A, C 순서",
        bx && restored === "B 3절만 요약" && beforeA === 0 &&
          JSON.stringify(msgs(t).map((m) => m.text)) === JSON.stringify(["A 이 사진 봐줘", "C 이어서"]),
        show({ restored, beforeA, final: msgs(t).map((m) => m.text) }),
      ));
    }
    // ── ④ 업로드 중 이 방에서 다른 턴이 시작 → 보낼 때 큐 ✕ · 4xx 에도 그 턴 표시 유지 ──
    {
      const t = await boot();
      const tk = t.dash.run("activeThreadKey") as string;
      t.queue([["a.png", "image/png", 3]]);
      const put = deferred<{ status: number; body?: unknown }>();
      t.srv.onPut = (id, offset, len) => { if (offset !== 0) return undefined; t.srv.uploads.get(id)!.size += len; return put.promise; };
      t.srv.onMessages = () => ({ status: 413, body: { error: "too large" } });
      await t.submit("유휴 방에서 보냄");
      t.dash.run("markTurnActive(activeThreadKey)"); // 업로드 중 다른 입구(텔레그램 등)의 턴이 이 방에서 시작됐다.
      let queuedX = false;
      t.srv.onMessages = () => { queuedX = t.dash.run(`pendingQueued.some((p) => p.text === "유휴 방에서 보냄" && p.el.querySelectorAll(".queued-cancel").some((x) => !x.hidden) && !p.el.querySelector(".upload-cancel"))`) as boolean; return { status: 413, body: { error: "too large" } }; };
      put.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(50);
      const stillWorking = t.dash.run(`activeTurns.has(${JSON.stringify(tk)})`) as boolean;
      out.push(assert(
        "★④ 누를 땐 유휴였는데 업로드 중 다른 턴이 시작 → /messages 때 큐 취소 ✕ 가 보인다 · 413 복원 뒤에도 그 턴의 작업 표시는 켜진 채",
        queuedX && stillWorking && t.pending().length === 1,
        show({ queuedX, stillWorking, pending: t.pending().length }),
      ));
    }
    // ── ① 보낼 때 재검사: 복원으로 넘친 10+1 · 총량 2+2+1.5GiB → 요청 0 · 입력창 그대로 ──
    {
      const t = await boot();
      t.queue(Array.from({ length: 10 }, (_v, i) => [`f${i}.txt`, "text/plain", 1] as [string, string, number]));
      const held = deferred<{ status: number; body?: unknown }>();
      t.srv.onMessages = () => held.promise;
      await t.submit("열 개");
      await t.clock.advance(50);
      t.queue([["new.txt", "text/plain", 1]]); // 보내는 동안 새로 붙였다.
      held.resolve({ status: 413, body: { error: "too large" } });
      await t.clock.advance(50);
      const restored = t.pending().length;
      const before = t.requests.length;
      await t.submit("열 개");
      await t.clock.advance(50);
      const sentCount = t.requests.slice(before).filter((r) => t.isCreate(r) || t.isPut(r) || t.isMsg(r)).length;
      const big = await boot({ health: "fail" });
      big.queue([["a.bin", "application/octet-stream", 2 * GiB], ["b.bin", "application/octet-stream", 2 * GiB], ["c.bin", "application/octet-stream", 1.5 * GiB]]);
      big.srv.onHealth = () => ({ status: 200, body: { ok: true, limits: { ...LIMITS, staged_file_bytes: 2 * GiB, staged_message_bytes: 4 * GiB } } });
      // 막히지 않고 업로드가 시작되면(=결함) 생성에서 바로 끝낸다 — 4바이트 조각으로 5.5GiB 를 도는 일이 없게(검사가 끝나야 빨강을 본다).
      big.srv.onCreate = () => ({ status: 400, body: { error: "should not upload", code: "invalid-bytes" } });
      const bigBefore = big.requests.length;
      await big.submit("큰 셋");
      await big.clock.advance(50);
      const bigSent = big.requests.slice(bigBefore).filter((r) => big.isCreate(r) || big.isPut(r) || big.isMsg(r)).length;
      out.push(assert(
        "★① 실패 복원으로 11개(10+1) → 보낼 때 막힘(생성·조각·메시지 0) · 입력창 11개·글 그대로 / 2+2+1.5GiB(한도 2/4GiB, 전송 때 한도 재조회) → 막힘(요청 0)",
        restored === 11 && sentCount === 0 && t.pending().length === 11 && t.$("chat-input").value === "열 개" &&
          t.$("toast").textContent === t.i18n("chat.attach.sendTooMany", { n: 10 }) &&
          bigSent === 0 && big.pending().length === 3 && big.$("chat-input").value === "큰 셋" &&
          big.$("toast").textContent === big.i18n("chat.attach.sendOverLimit", { name: "c.bin", limit: big.dash.run(`fmtBytes(${4 * GiB})`) as string }),
        show({ restored, sentCount, pending: t.pending().length, toast: t.$("toast").textContent, bigSent, bigToast: big.$("toast").textContent }),
      ));
    }
    // ── ① 회수 함수 자체가 개수 상한을 지킨다 ──
    {
      const t = await boot();
      t.dash.run(`releaseUploads(${JSON.stringify(Array.from({ length: 11 }, (_v, i) => "r" + i))}, "B1")`);
      await t.clock.advance(20);
      const sizes = t.requests.filter(t.isRelease).map((r) => (r.body.ids as string[]).length);
      out.push(assert("★① 회수 요청 하나에 서버 개수 상한(10) 이하 — 11개는 10+1", JSON.stringify(sizes) === JSON.stringify([10, 1]), show({ sizes })));
    }
    // ── ③ 0바이트 파일만 빠진다 ──
    {
      const t = await boot();
      t.queue([["empty.txt", "text/plain", 0], ["ok.txt", "text/plain", 3]]);
      const toast = String(t.$("toast").textContent);
      await t.submit("빈 파일 섞임");
      await t.clock.advance(50);
      const m = msgs(t)[0];
      out.push(assert(
        "★③ 0바이트 파일은 안내 후 제외 · 정상 첨부와 글은 /messages 로(업로드 1개)",
        toast === t.i18n("chat.attach.empty", { name: "empty.txt" }) && m !== undefined && m.text === "빈 파일 섞임" &&
          Array.isArray(m.uploads) && m.uploads.length === 1 && t.count(t.isCreate) === 1,
        show({ toast, m, creates: t.count(t.isCreate) }),
      ));
    }

    // ── ③(R1) 한도를 다시 묻는 동안 누른 선택지 답도 첨부 메시지를 추월하지 않는다 ──
    {
      const t = await boot({ health: "fail" });
      const tk = t.dash.run("activeThreadKey") as string;
      t.queue([["a.png", "image/png", 3]]);
      const health = deferred<{ status: number; body?: unknown }>();
      t.srv.onHealth = () => health.promise;
      t.srv.onMessages = (b) => (Array.isArray(b.uploads) ? hangReply() : { status: 200, body: { replyText: "", steered: true } });
      await t.submit("한도 묻는 중 보낸 사진");
      t.dash.run('void submitOptionValue("옵션1", "p-9", {});');
      await t.clock.advance(20);
      const whileAsking = msgs(t).map((m) => m.text);
      health.resolve({ status: 200, body: { ok: true, limits: LIMITS } });
      await t.clock.advance(50);
      const aCid = String(msgs(t).find((m) => Array.isArray(m.uploads))?.correlationId ?? "");
      started(t, tk, aCid);
      await t.clock.advance(20);
      out.push(assert(
        "★③ 한도 재조회 중 누른 선택지 답은 /messages 0 → 사진 메시지(업로드 뒤) → 접수 echo 뒤 선택지 답 1회",
        JSON.stringify(whileAsking) === JSON.stringify([]) &&
          JSON.stringify(msgs(t).map((m) => m.text)) === JSON.stringify(["한도 묻는 중 보낸 사진", "옵션1"]),
        show({ whileAsking, final: msgs(t).map((m) => m.text) }),
      ));
    }
    // ── ④(R1) 아직 보내지 않은 버블은 다른 메시지의 같은 글 echo 에 끌려가지 않는다 ──
    {
      const t = await boot();
      const tk = t.dash.run("activeThreadKey") as string;
      await startAB(t);
      t.dash.run(`renderEvent({ type: "channel.message.in", ts: Date.now(), payload: { threadKey: ${JSON.stringify(tk)}, text: "B 3절만 요약", correlationId: "other-window" } })`);
      await t.clock.advance(20);
      const stillLocal = t.dash.run(`pendingQueued.some((p) => p.text === "B 3절만 요약" && p.local === true && !!p.el.querySelector(".upload-cancel"))`) as boolean;
      out.push(assert("★④ 다른 창의 같은 글 echo(다른 상관 id)는 붙들린 B 버블을 승격하지 않는다(로컬 ✕·대기 유지)", stillLocal, show({ stillLocal })));
    }
    // ── ⑤·⑥(R1) 큐 ✕ 취소·유휴 POST·4xx 거절 — 다른 턴 표시 보존 · 누를 것 없는 ✕ 없음 · 거절 버블 접힘 ──
    {
      // ⑤ 업로드 중 다른 턴 시작 → 보낼 때 큐 ✕ → 그 ✕ 로 큐에서 취소 → 원래 턴의 작업 표시는 켜진 채
      const t = await boot();
      const tk = t.dash.run("activeThreadKey") as string;
      t.queue([["a.png", "image/png", 3]]);
      const put = deferred<{ status: number; body?: unknown }>();
      t.srv.onPut = (id, offset, len) => { if (offset !== 0) return undefined; t.srv.uploads.get(id)!.size += len; return put.promise; };
      const posted = deferred<{ status: number; body?: unknown }>();
      t.srv.onMessages = () => posted.promise;
      await t.submit("큐에서 취소할 것");
      t.dash.run("markTurnActive(activeThreadKey)");
      put.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(20);
      t.dash.run(`(() => { const p = pendingQueued.find((q) => q.text === "큐에서 취소할 것"); p.el.querySelector(".queued-cancel").click(); })()`);
      await t.clock.advance(20);
      posted.resolve({ status: 200, body: { replyText: "", cancelled: true } });
      await t.clock.advance(20);
      const working = t.dash.run(`activeTurns.has(${JSON.stringify(tk)})`) as boolean;
      // ⑥ 붙들렸던 B 가 유휴 방에서 나간다(A 업로드 실패) → 대기 표시·큐 ✕ 없음 / 4xx 거절된 업로드 메시지 버블은 접힌다
      const u = await boot();
      const { put: put2 } = await startAB(u);
      let idleMarks: unknown = null;
      u.srv.onMessages = (b) => {
        if (b.text === "B 3절만 요약") idleMarks = u.dash.run(`(() => { const p = pendingQueued.find((q) => q.text === "B 3절만 요약"); return p ? { queued: p.el.classList.contains("queued"), x: !!p.el.querySelector(".queued-cancel"), local: !!p.el.querySelector(".upload-cancel") } : "gone"; })()`);
        return { status: 200, body: { replyText: "" } };
      };
      put2.resolve({ status: 507, body: { error: "disk", code: "disk-full" } });
      await u.clock.advance(50);
      const r4 = await boot();
      r4.queue([["a.png", "image/png", 3]]);
      r4.srv.onMessages = () => ({ status: 413, body: { error: "too large" } });
      await r4.submit("거절될 사진");
      await r4.clock.advance(50);
      const folded = r4.dash.run(`!pendingQueued.some((q) => q.text === "거절될 사진")`) as boolean;
      out.push(assert(
        "★⑤ 큐 ✕ 로 취소돼도 POST 직전에 돌던 턴의 작업 표시는 켜진 채 · ⑥ 유휴 방으로 나가는 붙들렸던 글엔 대기 표시·큐 ✕·로컬 ✕ 없음 · 4xx 로 되돌린 업로드 메시지 버블은 접힘",
        working && JSON.stringify(idleMarks) === JSON.stringify({ queued: false, x: false, local: false }) && folded,
        show({ working, idleMarks, folded }),
      ));
    }

    // ── R2: 확인 «모름» 뒤에도 순서 표식 유지 · 뒤 첨부가 끝나도 앞 첨부 표식 유지 ──
    {
      // 확인이 마감(«모름»)으로 끝나면 A 는 여전히 «앞 메시지» — 그 뒤 글도 `orderAfter`=A
      const t = await boot();
      t.queue([["a.png", "image/png", 3]]);
      t.srv.onMessages = (b) => (Array.isArray(b.uploads) ? { status: 502, body: { error: "bridge unreachable" } } : { status: 200, body: { replyText: "", steered: true } });
      t.srv.onRelease = () => ({ status: 200, body: { boot: "same", results: { u1: "busy" } } }); // 계속 «확정 중» → 마감에 «모름»
      await t.submit("A 모름");
      await t.clock.advance(130_000);
      const aCid = String(msgs(t)[0]?.correlationId ?? "");
      await t.submit("D 모름 뒤");
      await t.clock.advance(20);
      const dAfterUnknown = JSON.stringify(msgs(t).find((m) => m.text === "D 모름 뒤")?.orderAfter) === JSON.stringify([aCid]);
      // A(업로드, 응답 없음) → C(업로드, 브리지에 못 닿고 release 로 «안 넘김») → D 는 A 를 기다린다
      const u = await boot();
      u.queue([["a.png", "image/png", 3]]);
      u.srv.onMessages = (b) => {
        if (Array.isArray(b.uploads) && b.text === "A 길게") return new Promise(() => {});
        if (Array.isArray(b.uploads)) return "throw";
        return { status: 200, body: { replyText: "", steered: true } };
      };
      const cConfirm = deferred<void>(); // C 의 도착 확인(release 관측)을 E 를 보낼 때까지 붙든다
      u.srv.onRelease = (b) => cConfirm.promise.then(() => ({ status: 200, body: { boot: "same", results: Object.fromEntries((b.ids as string[]).map((id) => [id, "released"])) } }));
      await u.submit("A 길게");
      await u.clock.advance(20);
      const a2 = String(msgs(u)[0]?.correlationId ?? "");
      await u.clock.advance(10_500); // 접수 신호 없음 — 10초 상한에 줄이 풀린다
      u.queue([["c.png", "image/png", 3]]);
      await u.submit("C 실패");
      await u.clock.advance(20);
      // C 의 도착 확인이 아직 끝나지 않은 사이 보낸 E 는 A·C 를 **둘 다** 싣는다(C 가 브리지에 못 닿아도 A 를 직접 기다리게 — R3)
      await u.submit("E 확인 전");
      await u.clock.advance(20);
      const eOrder = msgs(u).find((m) => m.text === "E 확인 전")?.orderAfter;
      const c2 = String(msgs(u).find((m) => m.text === "C 실패")?.correlationId ?? "");
      cConfirm.resolve();
      await u.clock.advance(5_000);
      await u.submit("D 뒤 글");
      await u.clock.advance(20);
      const dOrder = msgs(u).find((m) => m.text === "D 뒤 글")?.orderAfter;
      const cOrder = msgs(u).find((m) => m.text === "C 실패")?.orderAfter;
      out.push(assert(
        "★R2·R3 확인이 «모름» 으로 끝나도 A 는 앞 메시지로 남음(D 가 `orderAfter`=[A]) · C 는 [A] 를 실음 · C 의 확인 전에 보낸 E 는 [A, C] 를 둘 다 실음 · E 가 핸들러까지 간 응답을 받은 뒤(브리지가 A·C 를 정리) D 는 싣지 않음",
        aCid !== "" && dAfterUnknown && JSON.stringify(cOrder) === JSON.stringify([a2]) && JSON.stringify(eOrder) === JSON.stringify([a2, c2]) && dOrder === undefined,
        show({ dAfterUnknown, a2, c2, cOrder, eOrder, dOrder, posts: msgs(u).map((m) => m.text) }),
      ));
    }
    // ── R2: 붙들렸던 글 B 의 POST 가 곧바로 실패해도 그사이 시작된 다른 턴의 작업 표시는 켜진 채 · B 글은 입력창으로 ──
    {
      const t = await boot();
      const tk = t.dash.run("activeThreadKey") as string;
      const { put } = await startAB(t);
      t.srv.onMessages = (b) => (Array.isArray(b.uploads) ? new Promise(() => {}) : "throw");
      put.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(20);
      t.dash.run("markTurnActive(activeThreadKey)"); // 그사이 이 방에서 다른 턴(예: A 의 턴)이 돈다
      started(t, tk, String(msgs(t)[0]?.correlationId ?? ""));
      await t.clock.advance(50);
      const working = t.dash.run(`activeTurns.has(${JSON.stringify(tk)})`) as boolean;
      out.push(assert(
        "★R2 붙들렸던 B 의 즉시 네트워크 실패 → B 글은 입력창으로 · POST 직전에 돌던 턴의 작업 표시는 유지",
        working && t.$("chat-input").value === "B 3절만 요약" && msgs(t).some((m) => m.text === "B 3절만 요약"),
        show({ working, input: t.$("chat-input").value, posts: msgs(t).map((m) => m.text) }),
      ));
    }

    // ── R3: 답 큐가 다른 대화인 선택지 답은 이 대화의 첨부 순서와 무관 — 붙들지 않고 `orderAfter` 도 없으며, 그 성공이 A 표식을 지우지 않는다 ──
    {
      const t = await boot();
      const { put } = await startAB(t);
      t.dash.run('void submitOptionValue("다른 큐 답", "p-q", { queueKey: "worker:job-1" });');
      await t.clock.advance(20);
      const optPost = msgs(t).find((m) => m.text === "다른 큐 답");
      put.resolve({ status: 200, body: { size: 3 } });
      await t.clock.advance(20);
      const aCid = String(msgs(t).find((m) => Array.isArray(m.uploads))?.correlationId ?? "");
      t.dash.run('void submitOptionValue("다른 큐 답 2", "p-q2", { queueKey: "worker:job-1" });'); // A 를 아직 모르는 사이 — 성공해도 A 표식은 남아야
      await t.clock.advance(20);
      await t.clock.advance(10_500); // 화면 줄은 상한에 풀리고 B 는 `orderAfter`=[A] 를 싣는다(다른 큐 답의 성공이 A 를 지웠다면 빈다)
      const bOrder = msgs(t).find((m) => m.text === "B 3절만 요약")?.orderAfter;
      out.push(assert(
        "★R3 답 큐가 다른 선택지 답은 업로드 중에도 바로 나감(`orderAfter` 없음) · 그 성공이 표시 탭 A 의 표식을 지우지 않음(B 는 [A])",
        optPost !== undefined && optPost.orderAfter === undefined && JSON.stringify(bOrder) === JSON.stringify([aCid]),
        show({ optPost, bOrder, aCid }),
      ));
    }
    // ── R4: 접수를 모르는 앞 첨부가 11개여도 뒤 글은 전부(11개)를 싣는다(자르면 가장 오래된 것을 조용히 버린다) ──
    {
      const t = await boot();
      t.srv.onMessages = (b) => (Array.isArray(b.uploads) ? new Promise(() => {}) : { status: 200, body: { replyText: "", steered: true } });
      for (let i = 0; i < 11; i++) {
        t.queue([[`f${i}.png`, "image/png", 3]]);
        await t.submit(`첨부 ${i}`);
        await t.clock.advance(10_500); // 접수 신호 없음 — 화면 줄은 상한에 풀린다
      }
      await t.submit("D 열한 개 뒤");
      await t.clock.advance(10_500);
      const cids = msgs(t).filter((m) => Array.isArray(m.uploads)).map((m) => m.correlationId);
      const d = msgs(t).find((m) => m.text === "D 열한 개 뒤");
      out.push(assert(
        "★R4 접수를 모르는 앞 첨부 11개 → 뒤 글 D 의 `orderAfter` = 11개 전부(보낸 순서)",
        cids.length === 11 && JSON.stringify(d?.orderAfter) === JSON.stringify(cids),
        show({ n: cids.length, dOrder: d?.orderAfter?.length }),
      ));
    }
    const errors = boots.flatMap((b) => b.clock.errors);
    out.push(assert("실행 오류 0(타이머·프라미스 거부가 조용히 삼켜지지 않았다)", errors.length === 0, show({ boots: boots.length, errors })));
    return out;
  },
};
