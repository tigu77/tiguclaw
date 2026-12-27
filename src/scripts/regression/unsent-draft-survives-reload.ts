/**
 * 회귀: **첫 메시지를 보내기 전 새 대화의 글이 새로고침 뒤에도 그 대화에서 열린다** (2026-12-27).
 *
 * 사고: 글은 떠날 때 `tc:drafts` 에 저장되는데, «아직 안 보낸 대화» 라는 사실은 메모리에만 있었다. 새로고침하면 서버가 모르는 탭이라
 *  고아로 정리됐고, 남은 글을 열 탭이 없었다. 글이 **없는** 새 대화는 종전대로 정리된다(빈 탭을 늘리지 않는다).
 * ★진짜 대시보드 파일을 다시 띄운다. 새로고침 = 두 저장소를 모두 잇고, 다른 창 = `localStorage` 만 같다(브라우저와 같게).
 *  브라우저 실물 확인은 헤드리스 프로브로 따로 했다(docs/decisions/2026-12-27-unsent-draft-reload.md).
 */
import { assert, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, dispatch, jsonResponse, makeClock, makeEvent, type MElement } from "./_mini-dom.js";

const D = "dashboard:default";
type Seen = { active: string; tabs: string[]; input: string };
type Page = {
  see: () => Seen; type: (text: string) => void; plus: () => string; go: (k: string) => Seen; close: (k: string) => void;
  send: () => Promise<void>; refresh: () => Promise<void>; settle: () => Promise<void>; leave: () => void; reload: (between?: () => void, upTo?: string) => Promise<Page>;
};

/** 브라우저 한 개 — `localStorage` 와 서버 세션 목록은 모든 창이 같이 본다. */
const browser = () => {
  const local = new Map<string, string>();
  const server = new Set<string>([D]);
  const sent: Array<{ threadKey: string; text: string }> = [];
  const named: string[] = [];
  const errors: string[] = [];
  const targets: Array<{ threadKey: string; text: string }> = []; // 서버에 닿은 전송(답을 붙들어 둔 것·거절한 것 포함)
  const mode: { reject: boolean; hold?: Promise<void> | undefined; quota: number } = { reject: false, quota: Infinity }; // quota — 창 저장소가 받는 최대 글자 수
  const area = (m: Map<string, string>, limit = () => Infinity) => ({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { if (String(v).length > limit()) throw new Error("QuotaExceededError"); m.set(k, String(v)); }, removeItem: (k: string) => void m.delete(k) });
  const open = async (session = new Map<string, string>(), upTo = "mic-input.js"): Promise<Page> => {
    const clock = makeClock();
    const dash = bootDashboard({
      clock, i18n: i18nForContext, allIds: true, upTo,
      extra: {
        console: { log() {}, warn() {}, error() {}, info() {}, debug() {} }, // 기본 대역엔 debug 가 없어 고아 정리가 첫 탭에서 끊긴다
        localStorage: area(local), sessionStorage: area(session, () => mode.quota),
        EventSource: class { close(): void {} addEventListener(): void {} },
      },
      fetch: async (url: string, init?: { body?: string }) => {
        if (url === "/api/sessions") return jsonResponse({ sessions: [...server].map((threadKey) => ({ threadKey, displayName: threadKey, ...(threadKey === D ? { name: "세션1" } : {}) })) });
        if (url === "/api/messages") {
          const reject = mode.reject; // 답은 도착한 순간의 서버가 정한다(붙들어 둔 동안 모드가 바뀌어도)
          const b = JSON.parse(init!.body!) as { threadKey: string; text: string };
          targets.push({ threadKey: b.threadKey, text: b.text });
          await mode.hold;
          if (reject) return jsonResponse({ error: "too large" }, 413);
          sent.push({ threadKey: b.threadKey, text: b.text });
          server.add(b.threadKey);
          return jsonResponse({ ok: true });
        }
        if (url === "/api/session-name") { named.push((JSON.parse(init!.body!) as { threadKey: string }).threadKey); return jsonResponse({}, 503); }
        if (url.startsWith("/api/chat-history")) return jsonResponse({ entries: [], activities: [] });
        return jsonResponse({}, 404);
      },
    });
    await clock.advance(50);
    const input = dash.document.getElementById("chat-input") as MElement;
    const see = (): Seen => ({ active: dash.run("activeThreadKey") as string, tabs: [...(dash.run("openTabs.map((t) => t.threadKey)") as string[])], input: input.value });
    const leave = (): void => { dispatch(dash.window as never, makeEvent("pagehide")); errors.push(...clock.errors); };
    return {
      see, leave,
      type: (text) => { input.value = text; },
      plus: () => { dash.run("newTab()"); return see().active; },
      go: (k) => { dash.run(`switchToThread(${JSON.stringify(k)})`); return see(); },
      close: (k) => { dash.run(`closeTab(${JSON.stringify(k)})`); },
      send: async () => { dispatch(dash.document.getElementById("chat-form") as never, makeEvent("submit", { bubbles: true, cancelable: true })); await clock.advance(50); },
      refresh: async () => { await clock.advance(30_000); },
      settle: async () => { await clock.advance(50); },
      reload: (between, upTo) => { leave(); between?.(); return open(session, upTo); }, // between — 떠난 뒤 다시 열리기 전에 다른 창이 한 일 · upTo — 이 파일 앞까지만 실린 화면
    };
  };
  /** 다른 창이 옛 탭 목록과 옛 글을 통째로 되쓴다 — 부른 순간의 저장분을 나중에 되돌려 놓는다. */
  const staleWindow = () => { const old = ["tc:drafts", "dash.tabs.v1", "dash.activeTab.v1"].map((k) => [k, local.get(k)!] as const); return () => { for (const [k, v] of old) local.set(k, v); }; };
  return { open: (session?: Map<string, string>) => open(session), mode, server, sent, targets, arrived: () => targets.length, named, errors, local, staleWindow };
};

export const check: RegressionCheck = {
  name: "unsent-draft-survives-reload",
  guards: "첫 메시지 전 새 대화에 쓰던 글이 새로고침하면 탭과 함께 사라지던 것 — 글은 저장돼 있어도 열 탭이 정리됐다",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const all: Array<ReturnType<typeof browser>> = [];
    const fresh = () => { const x = browser(); all.push(x); return x; };
    const show = (x: unknown): string => JSON.stringify(x);

    const b = fresh();
    let p = await b.open();
    const k = p.plus();
    p.type("쓰다 만 글");
    p = await p.reload();
    const first = p.see();
    await p.refresh();
    const later = p.see();
    out.push(assert("★새로고침 뒤 같은 대화가 열려 있고 글이 그대로다(다음 목록 갱신 뒤에도)",
      k !== D && [first, later].every((s) => s.active === k && s.input === "쓰다 만 글" && s.tabs.filter((t) => t === k).length === 1), show({ k, first, later })));

    p.type("이어 쓴 글");
    const other = p.go(D);
    p = await p.reload();
    const behind = p.see();
    const back = p.go(k);
    out.push(assert("★뒤에 둔 새 대화의 글도 남고, 다른 대화의 입력칸엔 나타나지 않는다",
      other.input === "" && behind.active === D && behind.input === "" && behind.tabs.includes(k) && back.input === "이어 쓴 글", show({ other, behind, back })));

    // 새 대화 둘에 각각 쓰던 글 — 둘 다 제자리로 돌아오고, 하나를 닫아도 나머지는 남는다.
    const t2 = fresh();
    let t = await t2.open();
    const k1 = t.plus();
    t.type("첫째 글");
    const k2 = t.plus();
    t.type("둘째 글");
    t = await t.reload();
    await t.refresh();
    const pair = [t.go(k1), t.go(k2)];
    t.close(k2);
    t = await t.reload();
    const rest = t.go(k1);
    out.push(assert("★새 대화 둘에 쓰던 글이 각각 돌아오고, 하나를 닫아도 나머지는 남는다",
      pair[0]!.input === "첫째 글" && pair[1]!.input === "둘째 글" && pair.every((s) => s.tabs.includes(k1) && s.tabs.includes(k2)) && rest.tabs.includes(k1) && !rest.tabs.includes(k2) && rest.input === "첫째 글", show({ k1, k2, pair, rest })));

    // 새 대화 하나를 보내는 중(답이 오기 전)에 새로고침해도, 안 보낸 다른 새 대화의 글은 남는다.
    const s2 = fresh();
    t = await s2.open();
    const stay = t.plus();
    t.type("아직 안 보낸 글");
    const going = t.plus();
    t.type("보낸 글");
    s2.mode.hold = new Promise<void>(() => {});
    await t.send();
    t = await t.reload();
    await t.refresh();
    const during = t.see();
    const stayed = t.go(stay);
    out.push(assert("★새 대화 하나를 보내는 중이어도 안 보낸 다른 새 대화의 글은 새로고침 뒤에 남는다",
      show(s2.targets) === show([{ threadKey: going, text: "보낸 글" }]) && !during.tabs.includes(going) && during.input !== "보낸 글" && stayed.active === stay && stayed.input === "아직 안 보낸 글" && during.tabs.includes(stay), show({ stay, going, during, stayed, targets: s2.targets })));

    // 서버가 거절해 입력칸으로 돌아온 글도 아직 첫 전송 전이다.
    b.mode.reject = true;
    await p.send();
    b.mode.reject = false;
    const returned = p.see();
    p = await p.reload();
    const rejected = p.see();
    out.push(assert("★첫 전송이 거절돼 돌아온 글도 새로고침 뒤 같은 대화에 남는다",
      b.arrived() === 1 && b.sent.length === 0 && [returned, rejected].every((s) => s.active === k && s.input === "이어 쓴 글"), show({ returned, rejected })));

    const beforeSend = b.sent.length;
    await p.send();
    p = await p.reload();
    const after = p.see();
    out.push(assert("★저절로 보내지 않고, 첫 전송은 그 대화로 한 번 — 보낸 글은 새로고침으로 되살아나지 않는다",
      beforeSend === 0 && show(b.sent) === show([{ threadKey: k, text: "이어 쓴 글" }]) && after.active === k && after.input === "", show({ beforeSend, sent: b.sent, after })));

    // 되살린 대화도 처음 보낸 뒤 이름을 남긴다 — 새로고침을 안 한 새 대화와 같다.
    const n = fresh();
    p = await n.open();
    const nk = p.plus();
    p.type("이름 남길 글");
    p = await p.reload();
    await p.send();
    await p.refresh();
    p = await p.reload();
    out.push(assert("되살린 대화도 첫 전송 뒤 이름을 한 번 남긴다", show(n.named) === show([nk]), show(n.named)));

    // 이미 시작된 대화는 이 보호의 대상이 아니다 — 다른 기기에서 보관돼 서버 목록에서 빠지면 쓰던 글이 있어도 종전대로 정리된다.
    //  입력칸으로 보냈든(n·m), 다른 길로 시작해 목록에서 보였든(f) 같다.
    const afterArchive = async (x: ReturnType<typeof browser>, key: string) => {
      p.type("보낸 대화에 쓰던 글");
      x.server.delete(key);
      p = await p.reload();
      const s = p.see();
      return { ...s, ok: (x.local.get("tc:drafts") ?? "").includes("보낸 대화에 쓰던 글") && !s.tabs.includes(key) && s.active === D && s.input === "" };
    };
    const archived = await afterArchive(n, nk);
    const m = fresh();
    p = await m.open();
    const mk = p.plus();
    p.type("첫 글");
    await p.send();
    const unseen = await afterArchive(m, mk);
    const f = fresh();
    p = await f.open();
    const fk = p.plus();
    f.server.add(fk);
    await p.refresh();
    const elsewhere = await afterArchive(f, fk);
    out.push(assert("★이미 시작된 대화는 종전대로 서버 목록을 따른다 — 쓰던 글이 있어도 서버에서 빠지면 탭이 남지 않는다",
      archived.ok && unseen.ok && elsewhere.ok, show({ archived, unseen, elsewhere })));

    // 다른 창 — 이 창이 쓰던 새 대화를 되살리지 않고(종전 그대로), 공유 탭 목록에서 빼더라도 이 창의 새로고침은 되찾는다.
    const w = fresh();
    p = await w.open();
    const wk = p.plus();
    p.type("이 창의 글");
    p.leave();
    const w2 = await w.open();
    await w2.refresh();
    const w2Seen = w2.see();
    const dropped = !(w.local.get("dash.tabs.v1") ?? "").includes(wk);
    p = await p.reload(() => w.local.set("tc:drafts", "{}")); // 떠난 뒤 다시 열리기 전에 이 글을 모르는 창이 초안도 되썼다
    await p.refresh();
    const mine = p.see();
    const wiped2 = p.go(wk);
    p = await p.reload(() => w.local.set("tc:drafts", JSON.stringify({ [wk]: "옛 판" }))); // 이번엔 옛 판을 들고 있던 창이 되썼다
    const newest = p.go(wk);
    out.push(assert("★다른 창에는 나타나지 않고, 다른 창이 탭 목록과 초안에서 뺐어도 쓰던 창의 새로고침은 글과 함께 되찾는다",
      !w2Seen.tabs.includes(wk) && w2Seen.input === "" && dropped && mine.tabs.includes(wk) && [wiped2, newest].every((s) => s.input === "이 창의 글" && s.active === wk), show({ w2Seen, dropped, mine, wiped2, newest })));

    // 보낸 글·닫은 글 — 다른 창이 옛 목록과 옛 글을 되써도 새로고침으로 돌아오지 않는다. 보낸 쪽은 답이 오기 전이다.
    const revived = async (act: (x: ReturnType<typeof browser>, key: string) => Promise<void> | void) => {
      const x = fresh();
      p = await x.open();
      const key = p.plus();
      p.type("끝난 글");
      p.leave();
      const rewrite = x.staleWindow();
      await act(x, key);
      p = await p.reload(rewrite);
      await p.refresh();
      const s = p.see();
      return { ...s, arrived: x.arrived(), back: s.tabs.includes(key) || s.input !== "" };
    };
    const gone = {
      sent: await revived(async (x) => { x.mode.hold = new Promise<void>(() => {}); await p.send(); }),
      closed: await revived((_x, key) => { p.close(key); }),
      control: await revived(() => {}),
    };
    out.push(assert("★보낸 글과 닫은 글은 다른 창이 옛 내용을 되써도 되살아나지 않는다(아무 일 없었으면 돌아온다)",
      gone.sent.arrived === 1 && !gone.sent.back && !gone.closed.back && gone.control.back, show(gone)));

    // 새로고침한 화면의 스크립트가 다 실리기 전(탭은 보이고 초안 코드는 아직)에 닫고 다시 새로고침한다.
    const h = fresh();
    p = await h.open();
    const hk = p.plus();
    p.type("닫을 글");
    p = await p.reload(undefined, "session-context.js");
    const early = p.see();
    p.close(hk);
    p = await p.reload();
    await p.refresh();
    const closedEarly = p.see();
    out.push(assert("★화면이 다 실리기 전에 닫은 새 대화도 다음 새로고침에 돌아오지 않는다",
      early.tabs.includes(hk) && !closedEarly.tabs.includes(hk) && closedEarly.input === "", show({ early, closedEarly })));

    // 저장이 실패하거나 저장분이 깨져도 보낸 글이나 글 없는 탭이 생기지 않는다.
    const q = fresh();
    p = await q.open();
    const qk = p.plus();
    p.type("보낼 글");
    const huge = p.plus();
    q.mode.quota = 500;
    p.type("긴 글".repeat(500));
    p.go(qk);
    q.mode.hold = new Promise<void>(() => {});
    await p.send();
    p = await p.reload();
    const overQuota = p.see();
    const broken: Seen[] = [];
    for (const saved of ['{"dashboard:x":null}', '{"dashboard:x":" "}', '["글"]', '"글"', "null", "{"]) {
      p = await fresh().open(new Map([["dash.unsent.v1", saved]]));
      broken.push(p.see());
    }
    out.push(assert("★창 저장소가 가득 찼거나 저장분이 깨졌어도 보낸 글이나 글 없는 탭이 생기지 않는다",
      qk !== huge && q.arrived() === 1 && !overQuota.tabs.includes(qk) && broken.every((s) => show(s) === show({ active: D, tabs: [D], input: "" })), show({ overQuota, broken })));

    // 거절이 늦게 왔고 그 사이 그 대화를 닫았거나 서버 목록에서 봤다 — 늦은 거절이 «안 보냄» 으로 되돌리지 않는다.
    const lateReject = async (meanwhile: (x: ReturnType<typeof browser>, key: string) => Promise<void> | void) => {
      const x = fresh();
      p = await x.open();
      const key = p.plus();
      p.type("거절될 글");
      p.leave();
      const rewrite = x.staleWindow();
      let release = (): void => {};
      x.mode.hold = new Promise<void>((r) => { release = r; });
      x.mode.reject = true;
      await p.send();
      await meanwhile(x, key);
      release();
      await p.settle();
      await p.settle();
      x.server.delete(key); // 시작된 경우엔 그 뒤 다른 기기에서 보관됐다
      const s = (await p.reload(rewrite)).see();
      return { ...s, back: s.tabs.includes(key) || s.input !== "" };
    };
    // 같은 창에서 이어 보냈고 하나는 받아들여졌다(행은 아직 못 봄) — 거절된 쪽이 먼저 오든 나중에 오든 시작된 대화다.
    const overlapped = async (rejectFirst: boolean) => {
      const x = fresh();
      p = await x.open();
      const key = p.plus();
      const release: Array<() => void> = [];
      for (const [text, reject] of [["거절될 글", true], ["받아들여질 글", false]] as const) {
        p.type(text);
        x.mode.reject = reject;
        x.mode.hold = new Promise<void>((r) => { release.push(r); });
        await p.send();
      }
      for (const i of rejectFirst ? [0, 1] : [1, 0]) { release[i]!(); await p.settle(); await p.settle(); }
      const returnedText = p.see().input;
      x.server.delete(key); // 이 창이 목록에서 보기 전에 다른 기기에서 보관됐다
      const s = (await p.reload()).see();
      return { ...s, returnedText, sent: x.sent.length, back: s.tabs.includes(key) || s.input !== "" };
    };
    const overlap = [await overlapped(true), await overlapped(false)];
    out.push(assert("★이어 보낸 글 중 하나라도 받아들여졌으면 «안 보냄» 이 아니다 — 거절이 먼저 오든 나중에 오든",
      overlap.every((o) => o.sent === 1 && o.returnedText === "거절될 글" && !o.back), show(overlap)));

    const late = {
      control: await lateReject(() => {}),
      closed: await lateReject((_x, key) => { p.close(key); }),
      seenInList: await lateReject((x, key) => { x.server.add(key); return p.refresh(); }),
    };
    out.push(assert("★늦은 거절은 그 사이 닫았거나 시작된 대화를 «안 보냄» 으로 되돌리지 않는다(아무 일 없었으면 되돌린다)",
      late.control.back && !late.closed.back && !late.seenInList.back, show(late)));

    const e = fresh();
    p = await e.open();
    const ek = p.plus();
    p = await p.reload();
    const blank = p.see();
    const xk = p.plus();
    p.type("지울 글");
    p = await p.reload();
    const kept = p.see();
    const rewriteOld = e.staleWindow();
    p.type("");
    p = await p.reload(rewriteOld); // 떠난 뒤 다시 열리기 전에 다른 창이 지우기 전의 글을 되썼다
    await p.refresh();
    const wiped = p.see();
    p = await p.reload(rewriteOld); // 그 다음 새로고침 때 되썼어도 같다
    await p.refresh();
    const old = p.see();
    out.push(assert("★글이 없으면 종전대로 — 빈 새 대화와 글을 지운 새 대화는 새로고침하면 정리되고, 지운 글은 다른 창이 되써도 돌아오지 않는다",
      !blank.tabs.includes(ek) && blank.active === D && kept.input === "지울 글" && !wiped.tabs.includes(xk) && wiped.active === D && wiped.input === "" && !old.tabs.includes(xk) && old.input === "", show({ blank, kept, wiped, old })));
    const errors = all.flatMap((x) => x.errors);
    out.push(assert("화면 코드 오류 0", errors.length === 0, show(errors)));
    return out;
  },
};
