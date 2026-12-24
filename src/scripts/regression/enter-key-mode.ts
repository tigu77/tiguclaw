/**
 * 회귀: **설정 «Enter 키» 3모드 — 메인 입력·선택지 직접 입력·안내문이 한 판정을 따른다** (2026-12-15 정태님).
 *
 * 요구: 자동(기본 — 터치 주입력이면 Enter=줄바꿈·버튼 전송, 아니면 Enter=전송·Shift+Enter=줄바꿈) ·
 *  Enter로 전송(터치 포함) · Enter로 줄바꿈(기기 무관, 전송은 버튼). 이 브라우저(localStorage)에 저장, 새로고침 뒤 유지.
 *
 * 지키는 것(진짜 대시보드 파일을 `_manifest.json` 순서로 vm 에 싣고 — util·view-models·prompt-options·slash·input-history·perf —
 *  진짜 keydown 을 보낸다. 판정 함수를 떼어 베끼지 않는다):
 *  ① 세 모드 × 터치/마우스 — 메인 입력 Enter 전송 여부 · 선택지 직접 입력 Enter 전송 여부 · 안내문 문구가 **같은 답**
 *  ② 자동 모드는 기존과 같다(기본값 회귀 0) — 안내문·동작·enterkeyhint 없음
 *  ③ 모든 모드에서 Shift+Enter · 조합 중 Enter · 조합 확정 Enter(Safari 류 isComposing:false·keyCode 229)는 보내지 않는다 /
 *     응답 중 빈 입력(버튼 중지 모드) Enter 는 진짜 제출·중지 처리기 경로에서 제출도 중지도 0
 *  ④ 슬래시 팝업이 열려 있으면 Enter 는 팝업 몫이다(전송 모드에서도)
 *  ⑤ 설정 화면에서 고르면 즉시 안내문이 바뀌고 저장된다 → 새로 띄운 화면(새로고침)도 그 모드다
 *  ⑥ 저장 불가(읽기·쓰기 예외)·이상값 → 자동. 저장 실패 시 이 화면엔 적용하고 알린다 — 쓰기만 막혀 기존 값이 남아도 안내가 사실과 맞다
 *  ⑦ 좁은 화면 짧은 안내문·고스트 중 빈 안내문은 모드와 무관하게 유지 · 다른 탭의 변경(storage 이벤트)을 따른다(열린 선택 상자 포함) ·
 *     자동 모드는 matchMedia change 리스너로 포인터·폭 전환을 따른다 · 늦게 처리된 다른 탭 이벤트가 이 탭의 더 최근 선택을 덮지 않는다
 *     (저장 실패로 «이 화면에만 적용» 중일 때도 — 다시 저장에 성공하면 정상 동기화로 복귀)
 *  ⑧ 전송 버튼은 모든 모드에서 동작한다(«Enter로 줄바꿈» 에서도 메인·직접 입력 버튼 전송 1건)
 *
 * 등급: **동작**(미니 DOM). 실제 브라우저 키 이벤트·소프트 키보드는 못 본다(실브라우저 검증은 별도 단계).
 */
import { readFileSync } from "node:fs";
import { assert, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, dispatch, jsonResponse, makeClock, makeEvent } from "./_mini-dom.js";

type Mode = "auto" | "send" | "newline";
const LS_KEY = "dash.enterMode.v1";

/**
 * 저장소 대역 — `map` 을 넘기면 «새로고침» 끼리 공유한다. `broken` 이면 **이 설정 키의** 읽기·쓰기가 던진다.
 * (키 전체를 막으면 이 기능과 무관한 다른 화면 파일이 부팅 중 먼저 던져 이 검사가 그 파일을 재게 된다.)
 */
const makeStorage = (map: Map<string, string>, broken: boolean, flags: { writeBroken: boolean }) => ({
  getItem: (k: string) => { if (broken && k === LS_KEY) throw new Error("SecurityError"); return map.get(k) ?? null; },
  setItem: (k: string, v: string) => { if (flags.writeBroken && k === LS_KEY) throw new Error("QuotaExceededError"); map.set(k, String(v)); },
  removeItem: (k: string) => void map.delete(k),
  key: (i: number) => [...map.keys()][i] ?? null,
  get length() { return map.size; },
});

/**
 * @param real 진짜 `chat-send.js`(제출·중지 처리기)까지 싣고, `requestSubmit` 은 브라우저처럼 submit 이벤트만 낸다 — 중지 모드 실제 경로용.
 * @param writeBroken 이 설정 키의 **쓰기만** 던진다(읽기는 된다 — 기존 저장값이 남는 경우).
 */
const boot = (o: { coarse?: boolean; width?: number; store?: Map<string, string>; broken?: boolean; writeBroken?: boolean; real?: boolean } = {}) => {
  const clock = makeClock();
  const store = o.store ?? new Map<string, string>();
  /** 쓰기 실패 여부 — 도중에 풀 수 있다(저장이 다시 되는 경우). */
  const storageFlags = { writeBroken: o.broken === true || o.writeBroken === true };
  let coarse = o.coarse === true;
  /** `/api/messages` 로 실제 나간 본문 — 선택지 직접 입력은 진짜 reply.js 전송 경로를 탄다. */
  const posted: string[] = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }): Promise<unknown> => {
    if (String(url).startsWith("/api/commands")) return jsonResponse({ commands: [{ name: "help", description: "도움말" }] });
    if (String(url).startsWith("/api/messages") && init?.method === "POST") {
      try { posted.push(String((JSON.parse(String(init.body)) as { text?: unknown }).text)); } catch { posted.push("?"); }
      return jsonResponse({ ok: true, queued: true });
    }
    return jsonResponse({}, 404);
  };
  const dash = bootDashboard({
    clock, i18n: i18nForContext, fetch, upTo: o.real === true ? "mic-input.js" : "chat-send.js", allIds: true,
    width: o.width ?? 1280,
    extra: { localStorage: makeStorage(store, o.broken === true, storageFlags),
      EventSource: class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} },
      Event: class { type: string; bubbles: boolean; constructor(t: string, i?: { bubbles?: boolean }) { this.type = t; this.bubbles = !!i?.bubbles; } } },
  });
  // 주 포인터 — 읽을 때마다 판정(브라우저 MediaQueryList 와 같게). 폭 판정은 mini-dom 기본을 그대로 쓴다.
  const win = dash.window as { matchMedia: (q: string) => { matches: boolean }; innerWidth: number; _mqChange: Array<{ q: string; fn: (ev: unknown) => void }> };
  const baseMM = win.matchMedia;
  win.matchMedia = (q: string) => (/pointer:\s*coarse/.test(q) ? { matches: coarse, addEventListener() {}, removeEventListener() {} } as never : baseMM(q));
  /** 회전·포인터 전환 — 값을 바꾸고 화면 파일이 **부팅 때 단** `change` 리스너를 실제로 부른다(직접 갱신 호출 없이). */
  const fireMq = (q: string): number => {
    const ls = win._mqChange.filter((l) => l.q === q);
    for (const l of ls) l.fn(makeEvent("change", { media: q }));
    return ls.length;
  };
  const setCoarse = (v: boolean): number => { coarse = v; return fireMq("(pointer: coarse)"); };
  const setWidth = (w: number): number => { win.innerWidth = w; return fireMq("(max-width: 900px)"); };
  const R = (js: string): any => dash.run(js);
  /** 실제 경로(`real`): 브라우저 requestSubmit 처럼 submit 이벤트를 내고 진짜 제출 처리기가 받는다. 그 밖엔 제출 시점의 입력만 기록. */
  const form = R(`document.getElementById("chat-form")`);
  let submitEvents = 0;
  if (o.real === true) {
    form.addEventListener("submit", () => { submitEvents += 1; });
    form.requestSubmit = () => { dispatch(form, makeEvent("submit", { cancelable: true })); };
    R(`window.__submits = []`);
  } else {
    R(`window.__submits = []; document.getElementById("chat-form").requestSubmit = () => window.__submits.push(document.getElementById("chat-input").value);`);
  }
  R("refreshChatPlaceholder()");
  const input = R(`document.getElementById("chat-input")`);
  input.setSelectionRange = () => {}; // 미니 DOM 에 캐럿이 없다 — 슬래시 수락이 부른다.
  const sendBtn = R(`document.getElementById("chat-send")`);
  const key = (el: unknown, init: Record<string, unknown>): boolean =>
    dispatch(el as never, makeEvent("keydown", { key: "Enter", shiftKey: false, isComposing: false, ...init }));
  /** 메인 입력 Enter — 전송됐는가 · 기본 동작(줄바꿈)을 막았는가. */
  const mainEnter = (init: Record<string, unknown> = {}) => {
    input.value = "안녕";
    const before = (R("window.__submits.length") as number);
    const allowed = key(input, init);
    return { sent: (R("window.__submits.length") as number) > before, prevented: !allowed };
  };
  /** 선택지 «직접 입력» Enter — 전송됐는가. 매번 새 카드(한 카드는 한 번만 답한다). */
  let cardN = 0;
  const otherEnter = async (init: Record<string, unknown> = {}) => {
    cardN += 1;
    const div = R(`buildPromptOptions({ question: "어느 쪽? ${cardN}", options: [{ label: "A", value: "a" }] }, "10:00", ${1700000000000 + cardN})`);
    R("document.body").appendChild(div);
    const oi = div.querySelector(".prompt-other-input");
    oi.value = "직접 답";
    const before = posted.length;
    const allowed = key(oi, init);
    await clock.flush();
    return { sent: posted.length > before && posted[posted.length - 1] === "직접 답", prevented: !allowed };
  };
  const ph = (): string => input.getAttribute("placeholder");
  const t = (k: string): string => R(`i18n(${JSON.stringify(k)})`);
  return { R, dash, clock, store, storageFlags, input, sendBtn, mainEnter, otherEnter, ph, t, posted, setCoarse, setWidth, submitEvents: () => submitEvents };
};

const expectSends = (mode: Mode, coarse: boolean): boolean => mode === "send" || (mode === "auto" && !coarse);

export const check: RegressionCheck = {
  name: "enter-key-mode",
  guards:
    "설정 «Enter 키»(자동·Enter로 전송·Enter로 줄바꿈)가 메인 입력·선택지 직접 입력·안내문 중 일부에만 적용돼 화면이 동작과 다르게 말하거나, 저장 불가·이상값에서 깨지거나, 자동(기본) 동작이 바뀌는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];

    // ── ①② 세 모드 × 터치/마우스 진리표 ─────────────────────────────────────
    const rows: string[] = [];
    let allOk = true;
    for (const mode of ["auto", "send", "newline"] as Mode[]) {
      for (const coarse of [false, true]) {
        const store = new Map<string, string>();
        if (mode !== "auto") store.set(LS_KEY, mode);
        const b = boot({ coarse, store });
        const want = expectSends(mode, coarse);
        const main = b.mainEnter();
        const other = await b.otherEnter();
        const wantPh = want ? b.t("chat.ph.enter") : b.t("chat.ph.button");
        const hint = b.input.getAttribute("enterkeyhint");
        const wantHint = mode === "send" ? "send" : null;
        const ok =
          main.sent === want && main.prevented === want &&
          other.sent === want && other.prevented === want &&
          b.ph() === wantPh && hint === wantHint && b.clock.errors.length === 0;
        if (!ok) allOk = false;
        rows.push(`${mode}/${coarse ? "터치" : "마우스"}: 메인=${main.sent ? "전송" : "줄바꿈"} 직접=${other.sent ? "전송" : "줄바꿈"} 안내=${b.ph() === b.t("chat.ph.enter") ? "enter" : b.ph() === b.t("chat.ph.button") ? "button" : JSON.stringify(b.ph())} hint=${hint}${ok ? "" : " ★기대 " + (want ? "전송/enter" : "줄바꿈/button") + "/" + wantHint}${b.clock.errors.length ? " 오류=" + b.clock.errors.join("|") : ""}`);
      }
    }
    out.push(assert("★① 세 모드 × 터치/마우스 — 메인 입력·직접 입력·안내문·enterkeyhint 가 한 판정으로 일치(② 자동=기존: 마우스 전송·터치 줄바꿈·hint 없음)", allOk, rows.join("\n")));

    // ── ③ 모든 모드에서 Shift·조합(조합 중 · 조합 확정 keyCode 229)·중지 모드 보호, ④ 슬래시 팝업 우선 ──────────
    {
      const detail: string[] = [];
      let ok = true;
      for (const mode of ["auto", "send", "newline"] as Mode[]) for (const coarse of [false, true]) {
        const store = new Map<string, string>(mode === "auto" ? [] : [[LS_KEY, mode]]);
        const b = boot({ coarse, store });
        const shift = b.mainEnter({ shiftKey: true });
        const comp = b.mainEnter({ isComposing: true });
        // Safari 류 — 조합 확정 Enter 가 isComposing:false · keyCode 229 로 온다(R1 재현: 메인·직접 입력 둘 다 전송됐다).
        const c229 = b.mainEnter({ keyCode: 229 });
        const oShift = await b.otherEnter({ shiftKey: true });
        const oComp = await b.otherEnter({ isComposing: true });
        const o229 = await b.otherEnter({ keyCode: 229 });
        const all = [shift, comp, c229, oShift, oComp, o229];
        const good = all.every((r) => !r.sent && !r.prevented) && b.clock.errors.length === 0;
        if (!good) ok = false;
        detail.push(`${mode}/${coarse ? "터치" : "마우스"}: shift=${JSON.stringify(shift)} 조합=${JSON.stringify(comp)} 확정229=${JSON.stringify(c229)} 직접shift=${JSON.stringify(oShift)} 직접조합=${JSON.stringify(oComp)} 직접확정229=${JSON.stringify(o229)}${good ? "" : " ★"}`);
      }
      out.push(assert("★③ 모든 모드 × 터치/마우스에서 Shift+Enter·조합 중 Enter·조합 확정 Enter(isComposing:false·keyCode 229)는 메인·직접 입력 모두 보내지 않고 기본 동작을 막지 않는다", ok, detail.join("\n")));

      // ③-2 응답 중 빈 입력(버튼 = 진짜 판정으로 칠한 중지 모드)에서 Enter — 진짜 chat-send.js 제출·중지 처리기까지 싣고 본다.
      const sdetail: string[] = [];
      let sok = true;
      for (const [mode, c] of [["auto", false], ["send", false], ["send", true]] as Array<[Mode, boolean]>) {
        const s = boot({ coarse: c, real: true, store: new Map(mode === "auto" ? [] : [[LS_KEY, mode]]) });
        s.input.value = "";
        s.R(`activeTurns.set(activeThreadKey, Date.now()); window.refreshComposerButton();`);
        const painted = s.sendBtn.dataset.mode;
        const allowed = dispatch(s.input, makeEvent("keydown", { key: "Enter", shiftKey: false, isComposing: false }));
        await s.clock.flush();
        const good = painted === "stop" && s.submitEvents() === 0 && s.posted.length === 0 && s.clock.errors.length === 0;
        if (!good) sok = false;
        sdetail.push(`${mode}/${c ? "터치" : "마우스"}: 버튼=${painted} 제출=${s.submitEvents()} 요청=${JSON.stringify(s.posted)} 기본동작막음=${!allowed}${s.clock.errors.length ? " 오류=" + s.clock.errors.join("|") : ""}`);
      }
      // 대조 — 같은 실제 경로에서 글이 있으면(버튼 = 전송) Enter 가 제출·전송된다(검사가 «아무것도 안 됨» 으로 통과하지 않게).
      const ctl = boot({ coarse: false, real: true });
      ctl.input.value = "안녕";
      ctl.R(`activeTurns.set(activeThreadKey, Date.now()); window.refreshComposerButton();`);
      const ctlMode = ctl.sendBtn.dataset.mode;
      dispatch(ctl.input, makeEvent("keydown", { key: "Enter", shiftKey: false, isComposing: false }));
      await ctl.clock.flush();
      const ctlOk = ctlMode === "send" && ctl.submitEvents() === 1 && ctl.posted.length === 1 && ctl.posted[0] === "안녕";
      out.push(assert("★③-2 응답 중 빈 입력(버튼 중지 모드)에서 Enter 는 제출도 중지 요청도 0 — 진짜 제출·중지 처리기 경로(대조: 글이 있으면 제출 1·전송 1)",
        sok && ctlOk, sdetail.join("\n") + `\n대조: 버튼=${ctlMode} 제출=${ctl.submitEvents()} 요청=${JSON.stringify(ctl.posted)}`));

      // ④ 진짜 slash.js — /api/commands 로 받은 목록에서 "/he" 입력이 팝업을 연다. 전송 모드(터치)에서도 Enter 는 수락이다.
      const b = boot({ coarse: true, store: new Map([[LS_KEY, "send"]]) });
      await b.clock.flush();
      b.input.value = "/he";
      dispatch(b.input, makeEvent("input", { bubbles: true }));
      const opened = b.R(`slashOpen()`) as boolean;
      const n = b.R("window.__submits.length") as number;
      const allowed = dispatch(b.input, makeEvent("keydown", { key: "Enter", shiftKey: false, isComposing: false }));
      out.push(assert(
        "④ 슬래시 팝업이 열려 있으면 «Enter로 전송» 모드에서도 Enter 는 팝업 수락이다(전송 0 · 입력 = 고른 명령)",
        opened && (b.R("window.__submits.length") as number) === n && !allowed && b.input.value === "/help " && b.clock.errors.length === 0,
        { 팝업: opened, 전송: (b.R("window.__submits.length") as number) - n, 기본동작막음: !allowed, 입력: b.input.value, 오류: b.clock.errors },
      ));
    }

    // ── ⑤ 설정 화면에서 고르기 → 즉시 반영 + 저장 → 새로고침 유지 ───────────────
    {
      const store = new Map<string, string>();
      const b = boot({ coarse: true, store });
      const before = b.ph();
      const row = b.R(`buildEnterKeyRow()`);
      const sel = row.querySelector("select");
      const initial = [...sel.querySelectorAll("option")].find((o: { selected?: boolean }) => o.selected)?.value;
      const values = [...sel.querySelectorAll("option")].map((o: { value: string }) => o.value);
      // 선택지 문구 — 모드를 늘리고 문구 맵을 빠뜨리면 빈칸·"undefined"·키 이름이 뜬다.
      const texts = [...sel.querySelectorAll("option")].map((o: { textContent: string }) => String(o.textContent ?? ""));
      const textsOk = texts.length === values.length && new Set(texts).size === texts.length &&
        texts.every((x) => x.trim() !== "" && x !== "undefined" && !x.startsWith("settings."));
      sel.value = "send";
      dispatch(sel, makeEvent("change"));
      await b.clock.flush();
      const afterPh = b.ph();
      const afterMain = b.mainEnter();
      const reload = boot({ coarse: true, store });
      const rMain = reload.mainEnter();
      const rSel = reload.R(`buildEnterKeyRow()`).querySelector("select");
      const rInitial = [...rSel.querySelectorAll("option")].find((o: { selected?: boolean }) => o.selected)?.value;
      out.push(assert(
        "★⑤ 설정에서 «Enter로 전송» 을 고르면(터치) 안내문이 즉시 enter 문구로 바뀌고 Enter 가 전송된다 → 저장돼 새로고침한 화면도 같은 모드·같은 선택 표시",
        initial === "auto" && values.join(",") === "auto,send,newline" && textsOk &&
          before === b.t("chat.ph.button") && afterPh === b.t("chat.ph.enter") && afterMain.sent &&
          store.get(LS_KEY) === "send" && rMain.sent && reload.ph() === reload.t("chat.ph.enter") && rInitial === "send",
        { 처음선택: initial, 선택지: values, 문구: texts, 전안내: before, 후안내: afterPh, 후전송: afterMain.sent, 저장: store.get(LS_KEY), 새로고침전송: rMain.sent, 새로고침안내: reload.ph(), 새로고침선택: rInitial },
      ));
    }

    // ── ⑥ 저장 불가·이상값 → 자동 / 저장 실패는 이 화면에만 적용 + 알림 ─────────────
    {
      const bad = boot({ coarse: false, store: new Map([[LS_KEY, "bogus"]]) });
      const badMain = bad.mainEnter();
      const badT = boot({ coarse: true, store: new Map([[LS_KEY, "SEND"]]) });
      const badTMain = badT.mainEnter();
      out.push(assert("⑥-1 이상값(알 수 없는 문자열)은 자동으로 — 마우스 전송·터치 줄바꿈", badMain.sent && !badTMain.sent && bad.R("getEnterMode()") === "auto" && badT.R("getEnterMode()") === "auto",
        { 마우스: badMain, 터치: badTMain }));

      const broken = boot({ coarse: true, broken: true });
      const bootOk = broken.clock.errors.length === 0 && broken.R("getEnterMode()") === "auto";
      const bMainAuto = broken.mainEnter();
      const row = broken.R(`buildEnterKeyRow()`);
      const sel = row.querySelector("select");
      sel.value = "send";
      dispatch(sel, makeEvent("change"));
      await broken.clock.flush();
      const toast = broken.R(`document.getElementById("toast").textContent`);
      const bMain = broken.mainEnter();
      out.push(assert(
        "★⑥-2 저장소가 막혀도(읽기·쓰기 예외) 자동으로 뜨고, 고른 모드는 이 화면에 적용되며 «저장 못 함» 을 알린다",
        bootOk && !bMainAuto.sent && bMain.sent && broken.ph() === broken.t("chat.ph.enter") && toast === broken.t("settings.enter.notSaved") && broken.clock.errors.length === 0,
        { 부팅: bootOk, 자동전송: bMainAuto.sent, 고른뒤전송: bMain.sent, 안내: broken.ph(), 알림: toast, 오류: broken.clock.errors },
      ));

      // ⑥-3 쓰기만 막힘(읽기는 됨) + 기존 저장값 send → «줄바꿈» 고름: 지금 화면은 줄바꿈 · 저장값은 send 그대로 · 새로고침하면 send.
      //  안내가 «돌아갈 값» 을 단언하면 이 사실과 모순된다(R1: «새로고침하면 자동으로 돌아갑니다» — 실제론 send 가 복원).
      const store = new Map([[LS_KEY, "send"]]);
      const w = boot({ coarse: false, writeBroken: true, store });
      const wBefore = w.mainEnter().sent;
      const wSel = w.R(`buildEnterKeyRow()`).querySelector("select");
      wSel.value = "newline";
      dispatch(wSel, makeEvent("change"));
      await w.clock.flush();
      const wToast = w.R(`document.getElementById("toast").textContent`) as string;
      const wNow = w.mainEnter().sent;
      const wReload = boot({ coarse: false, writeBroken: true, store });
      const reloadMode = wReload.R("getEnterMode()");
      const en = JSON.parse(readFileSync(new URL("../../../locales/en.json", import.meta.url), "utf8")) as Record<string, string>;
      // 모드 이름(설정 선택지 문구)·«자동» 을 돌아갈 값으로 말하지 않는다 — 두 카탈로그 모두.
      const namesMode = (txt: string, labels: string[]): string[] => labels.filter((l) => txt.includes(l));
      const koNamed = namesMode(wToast, ["자동", w.t("settings.enter.send"), w.t("settings.enter.newline")]);
      const enNamed = namesMode(en["settings.enter.notSaved"] ?? "", ["Automatic", en["settings.enter.send"] ?? "?", en["settings.enter.newline"] ?? "?", "goes back"]);
      out.push(assert(
        "★⑥-3 쓰기만 실패(기존 send 저장) → 지금 화면은 고른 줄바꿈, 저장값은 그대로, 새로고침하면 send — 안내는 «저장 못 함» 을 알리되 돌아갈 모드를 단언하지 않는다(ko·en)",
        wBefore && !wNow && store.get(LS_KEY) === "send" && reloadMode === "send" && wToast === w.t("settings.enter.notSaved") && koNamed.length === 0 && enNamed.length === 0 && w.clock.errors.length === 0,
        { 전: wBefore, 지금전송: wNow, 저장값: store.get(LS_KEY), 새로고침모드: reloadMode, 알림: wToast, ko단언: koNamed, en단언: enNamed, 오류: w.clock.errors },
      ));
    }

    // ── ⑦ 좁은 화면·고스트 · 다른 탭 변경 ────────────────────────────────────────
    {
      const narrow = boot({ coarse: false, width: 800, store: new Map([[LS_KEY, "newline"]]) });
      const nShort = narrow.ph() === narrow.t("chat.ph.short");
      const nMain = narrow.mainEnter();
      narrow.R("setChatGhostShowing(true)");
      const ghostPh = narrow.ph();
      narrow.R("setEnterMode('send')");
      const ghostAfterMode = narrow.ph();
      narrow.R("setChatGhostShowing(false)");
      const shortAgain = narrow.ph() === narrow.t("chat.ph.short");
      out.push(assert("⑦-1 좁은 화면은 모드와 무관하게 짧은 안내문 · 고스트 중엔 빈 안내문(모드를 바꿔도) · 동작은 모드를 따른다(줄바꿈 모드 = 좁은 데스크톱에서도 Enter 줄바꿈)",
        nShort && !nMain.sent && ghostPh === "" && ghostAfterMode === "" && shortAgain,
        { 짧은안내: nShort, 줄바꿈모드전송: nMain.sent, 고스트: ghostPh, 고스트중모드변경: ghostAfterMode, 복귀: shortAgain }));

      // 다른 탭의 변경은 저장소를 공유하므로 이벤트가 올 때 저장소엔 이미 그 값이 있다 — 대역도 먼저 바꾼다.
      const b = boot({ coarse: false });
      const before = b.mainEnter().sent;
      b.store.set(LS_KEY, "newline");
      const ev = makeEvent("storage", { key: LS_KEY, newValue: "newline" });
      (b.dash.window as { dispatchEvent: (e: unknown) => boolean }).dispatchEvent(ev);
      const after = b.mainEnter().sent;
      const phAfter = b.ph();
      b.store.clear();
      (b.dash.window as { dispatchEvent: (e: unknown) => boolean }).dispatchEvent(makeEvent("storage", { key: null, newValue: null }));
      const cleared = b.mainEnter().sent;
      out.push(assert("⑦-2 다른 탭에서 «Enter로 줄바꿈» 으로 바꾸면 이 탭도 즉시 줄바꿈·버튼 안내문 · 저장소 전체 비움이면 자동",
        before && !after && phAfter === b.t("chat.ph.button") && cleared,
        { 전: before, 후: after, 안내: phAfter, 비움후: cleared }));

      // ⑦-3 설정 행을 **먼저 열어 둔** 상태에서 다른 탭이 바꾼다 — 선택 상자 값까지 따라간다(변경 · 삭제 · 전체 비움 · 다른 저장소 무시).
      {
        const s = boot({ coarse: false });
        const page = s.R(`document.createElement("div")`);
        s.R("document.body").appendChild(page);
        const row = s.R(`buildEnterKeyRow()`);
        page.appendChild(row);
        const sel = row.querySelector("select");
        const ls = s.R("localStorage");
        const win = s.dash.window as { dispatchEvent: (e: unknown) => boolean };
        const fire = (init: Record<string, unknown>): string => { win.dispatchEvent(makeEvent("storage", { storageArea: ls, ...init })); return String(sel.value); };
        s.store.set(LS_KEY, "newline");
        const vChange = fire({ key: LS_KEY, newValue: "newline" });
        const mChange = s.R("getEnterMode()");
        const vOther = fire({ key: LS_KEY, newValue: "send", storageArea: { other: true } }); // sessionStorage 등 — 무시
        s.store.delete(LS_KEY);
        const vRemoved = fire({ key: LS_KEY, newValue: null });
        s.store.set(LS_KEY, "send");
        const vSend = fire({ key: LS_KEY, newValue: "send" });
        s.store.clear();
        const vCleared = fire({ key: null, newValue: null });
        const mCleared = s.R("getEnterMode()");
        // 전체 비움 뒤 같은 이벤트 묶음에서 다시 써졌으면(비움 이벤트의 newValue 는 늘 null) 저장소의 지금 값을 따른다.
        s.store.set(LS_KEY, "newline");
        const vReread = fire({ key: null, newValue: null });
        out.push(assert(
          "★⑦-3 열린 설정 «Enter 키» 선택 상자가 다른 탭 변경을 따른다 — 변경=newline · 다른 저장소 무시 · 삭제=auto · send · 전체 비움=auto(저장소 다시 읽음)",
          vChange === "newline" && mChange === "newline" && vOther === "newline" && vRemoved === "auto" && vSend === "send" && vCleared === "auto" && mCleared === "auto" && vReread === "newline" && s.clock.errors.length === 0,
          { 변경: vChange, 다른저장소: vOther, 삭제: vRemoved, 다시send: vSend, 전체비움: vCleared, 비움후모드: mCleared, 비움후재읽기: vReread, 오류: s.clock.errors },
        ));
      }

      // ⑦-4 자동 모드 — 포인터 전환(coarse↔fine)·화면 폭 전환을 **부팅 때 단 matchMedia change 리스너**로 따른다(직접 갱신 호출 없음).
      {
        const m = boot({ coarse: false, width: 1280 });
        const p0 = m.ph();
        const s0 = m.mainEnter().sent;
        const nPtr = m.setCoarse(true);
        const p1 = m.ph();
        const s1 = m.mainEnter().sent;
        m.setCoarse(false);
        const p2 = m.ph();
        const s2 = m.mainEnter().sent;
        const nW = m.setWidth(800);
        const p3 = m.ph();
        m.setWidth(1280);
        const p4 = m.ph();
        out.push(assert(
          "★⑦-4 자동 모드: 마우스→터치→마우스 전환에 안내문(enter→button→enter)·Enter 판정(전송→줄바꿈→전송)이 따라가고, 좁아지면 짧은 안내문·넓어지면 복귀 — 실제 change 리스너로",
          nPtr > 0 && nW > 0 && p0 === m.t("chat.ph.enter") && s0 && p1 === m.t("chat.ph.button") && !s1 && p2 === m.t("chat.ph.enter") && s2 &&
            p3 === m.t("chat.ph.short") && p4 === m.t("chat.ph.enter") && m.clock.errors.length === 0,
          { 리스너: { 포인터: nPtr, 폭: nW }, 안내: [p0, p1, p2, p3, p4], 전송: [s0, s1, s2], 오류: m.clock.errors },
        ));
      }

      // ⑦-5 늦게 처리된 다른 탭 이벤트가 **이 탭의 더 최근 선택**을 덮지 않는다(R2 재현: 저장소는 newline 인데 화면·전송은 send).
      //  탭 A 가 저장 → 이 탭이 그 이벤트를 처리하기 전에 설정에서 다른 값을 골라 저장 성공 → 앞선 이벤트 도착.
      {
        const detail: Record<string, unknown> = {};
        let ok = true;
        const cases: Array<{ name: string; coarse: boolean; other: (st: Map<string, string>) => void; ev: Record<string, unknown>; pick: Mode; sends: boolean }> = [
          // 변경: A=send → 이 탭 newline(마우스). 덮이면 send 라 Enter 가 전송된다.
          { name: "늦은변경", coarse: false, other: (st) => st.set(LS_KEY, "send"), ev: { key: LS_KEY, oldValue: null, newValue: "send" }, pick: "newline", sends: false },
          // 삭제: A 가 지움 → 이 탭 send(터치). 덮이면 auto 라 터치에선 Enter 가 줄바꿈이 된다.
          { name: "늦은삭제", coarse: true, other: (st) => st.delete(LS_KEY), ev: { key: LS_KEY, oldValue: "newline", newValue: null }, pick: "send", sends: true },
        ];
        for (const c of cases) {
          const s = boot({ coarse: c.coarse, store: new Map([[LS_KEY, "newline"]]) });
          const page = s.R(`document.createElement("div")`);
          s.R("document.body").appendChild(page);
          const row = s.R(`buildEnterKeyRow()`);
          page.appendChild(row);
          const sel = row.querySelector("select");
          c.other(s.store);
          sel.value = c.pick;
          dispatch(sel, makeEvent("change"));
          await s.clock.flush();
          (s.dash.window as { dispatchEvent: (e: unknown) => boolean }).dispatchEvent(makeEvent("storage", { storageArea: s.R("localStorage"), ...c.ev }));
          const main = s.mainEnter();
          const other = await s.otherEnter();
          const wantPh = c.sends ? s.t("chat.ph.enter") : s.t("chat.ph.button");
          const good = s.store.get(LS_KEY) === c.pick && s.R("getEnterMode()") === c.pick && sel.value === c.pick &&
            main.sent === c.sends && other.sent === c.sends && s.ph() === wantPh && s.clock.errors.length === 0;
          if (!good) ok = false;
          detail[c.name] = { 저장: s.store.get(LS_KEY), 모드: s.R("getEnterMode()"), 선택상자: sel.value, 메인전송: main.sent, 직접전송: other.sent, 안내맞음: s.ph() === wantPh, 기대: c.pick, 오류: s.clock.errors };
        }
        // 저장소를 못 읽는 탭은 이벤트 값으로(전체 비움은 자동) — 폴백 한 가지.
        const r = boot({ coarse: false, broken: true });
        const rw = r.dash.window as { dispatchEvent: (e: unknown) => boolean };
        rw.dispatchEvent(makeEvent("storage", { key: LS_KEY, newValue: "newline" }));
        const rChange = r.R("getEnterMode()");
        rw.dispatchEvent(makeEvent("storage", { key: null, newValue: null }));
        const rClear = r.R("getEnterMode()");
        detail["읽기불가"] = { 변경: rChange, 전체비움: rClear, 오류: r.clock.errors };
        out.push(assert(
          "★⑦-5 이 탭이 더 최근에 저장한 뒤 도착한 다른 탭의 이전 변경·삭제 이벤트는 그 선택을 덮지 않는다 — 저장값·선택 상자·메인/직접 입력 전송·안내문 모두 최신값(저장소를 못 읽으면 이벤트 값, 전체 비움=자동)",
          ok && rChange === "newline" && rClear === "auto" && r.clock.errors.length === 0, detail,
        ));
      }

      // ⑦-6 저장 **실패** 뒤 도착한 다른 탭 이벤트가 «이 화면에만 적용» 한 선택을 덮지 않는다(R3 재현: 저장소의 send 를 재읽어 화면·전송이 send).
      //  다른 탭 send 저장(이벤트 미처리) → 이 탭 newline 고름·쓰기 실패 → 이전 변경·삭제·전체 비움 이벤트 도착.
      //  → 이후 쓰기가 다시 되어 저장에 성공하면 정상 동기화로 돌아온다(다른 탭의 새 변경을 따른다).
      {
        const s = boot({ coarse: false, writeBroken: true });
        const page = s.R(`document.createElement("div")`);
        s.R("document.body").appendChild(page);
        const row = s.R(`buildEnterKeyRow()`);
        page.appendChild(row);
        const sel = row.querySelector("select");
        const ls = s.R("localStorage");
        const win = s.dash.window as { dispatchEvent: (e: unknown) => boolean };
        const fire = (init: Record<string, unknown>): void => void win.dispatchEvent(makeEvent("storage", { storageArea: ls, ...init }));
        const snap = async () => {
          const main = s.mainEnter();
          const other = await s.otherEnter();
          return { 모드: s.R("getEnterMode()"), 선택상자: String(sel.value), 안내: s.ph(), 메인전송: main.sent, 직접전송: other.sent, 저장: s.store.get(LS_KEY) ?? null };
        };
        const keepsNewline = (x: Awaited<ReturnType<typeof snap>>) =>
          x.모드 === "newline" && x.선택상자 === "newline" && x.안내 === s.t("chat.ph.button") && !x.메인전송 && !x.직접전송;
        s.store.set(LS_KEY, "send"); // 다른 탭 저장 — 이벤트는 아직
        sel.value = "newline";
        dispatch(sel, makeEvent("change"));
        await s.clock.flush();
        const toast = s.R(`document.getElementById("toast").textContent`) as string;
        fire({ key: LS_KEY, oldValue: null, newValue: "send" });
        const afterChange = await snap();
        s.store.delete(LS_KEY);
        fire({ key: LS_KEY, oldValue: "send", newValue: null });
        const afterRemove = await snap();
        s.store.set(LS_KEY, "send");
        s.store.clear();
        fire({ key: null, newValue: null });
        const afterClear = await snap();
        const held = toast === s.t("settings.enter.notSaved") && keepsNewline(afterChange) && afterChange.저장 === "send" &&
          keepsNewline(afterRemove) && afterRemove.저장 === null && keepsNewline(afterClear) && afterClear.저장 === null;
        // 복귀: 쓰기가 다시 되고 «Enter로 전송» 을 고르면 저장 → 다른 탭이 newline 으로 바꾸면 따른다.
        s.storageFlags.writeBroken = false;
        sel.value = "send";
        dispatch(sel, makeEvent("change"));
        await s.clock.flush();
        const savedOk = s.store.get(LS_KEY) === "send";
        s.store.set(LS_KEY, "newline");
        fire({ key: LS_KEY, oldValue: "send", newValue: "newline" });
        const resumed = await snap();
        const back = savedOk && keepsNewline(resumed) && resumed.저장 === "newline";
        out.push(assert(
          "★⑦-6 저장 실패(쓰기만)로 «이 화면에만 적용» 중엔 늦게 온 다른 탭의 변경·삭제·전체 비움 이벤트가 그 선택을 덮지 않는다(선택 상자·안내문·메인/직접 입력 Enter·저장값 그대로) → 다시 골라 저장에 성공하면 다른 탭 변경을 다시 따른다",
          held && back && s.clock.errors.length === 0,
          { 알림: toast, 늦은변경후: afterChange, 늦은삭제후: afterRemove, 전체비움후: afterClear, 복귀저장: savedOk, 복귀후다른탭: resumed, 오류: s.clock.errors },
        ));
      }
    }

    // ── ⑧ 전송 버튼은 모든 모드에서 동작한다 — «Enter로 줄바꿈» 에서 Enter 는 안 보내고, 버튼은 보낸다 ─────────
    {
      const nb = boot({ coarse: false, real: true, store: new Map([[LS_KEY, "newline"]]) });
      nb.input.value = "안녕";
      nb.R(`window.refreshComposerButton()`);
      dispatch(nb.input, makeEvent("keydown", { key: "Enter", shiftKey: false, isComposing: false }));
      await nb.clock.flush();
      const afterEnter = nb.posted.length;
      // 메인: 전송 모드 버튼은 type=submit — click 처리기가 막지 않으면 브라우저가 폼을 제출한다(그 기본 동작을 재연).
      const btnType = String(nb.sendBtn.type ?? nb.sendBtn.getAttribute("type"));
      const clickAllowed = dispatch(nb.sendBtn, makeEvent("click", { bubbles: true, cancelable: true }));
      if (clickAllowed && btnType === "submit") nb.R(`document.getElementById("chat-form")`).requestSubmit();
      await nb.clock.flush();
      const mainPosted = [...nb.posted];
      // 선택지 직접 입력: Enter 는 줄바꿈, «보내기» 버튼은 전송.
      const card = nb.R(`buildPromptOptions({ question: "버튼?", options: [{ label: "A", value: "a" }] }, "10:00", 1700000009999)`);
      nb.R("document.body").appendChild(card);
      const oi = card.querySelector(".prompt-other-input");
      oi.value = "직접 답";
      dispatch(oi, makeEvent("keydown", { key: "Enter", shiftKey: false, isComposing: false }));
      await nb.clock.flush();
      const otherAfterEnter = nb.posted.length;
      card.querySelector(".prompt-other-send").click();
      await nb.clock.flush();
      out.push(assert(
        "★⑧ «Enter로 줄바꿈» 에서 Enter 는 메인·직접 입력 모두 전송 0, 전송 버튼은 각각 1건 — 메인(제출 버튼)·직접 입력(보내기 버튼)",
        afterEnter === 0 && btnType === "submit" && clickAllowed && mainPosted.length === 1 && mainPosted[0] === "안녕" &&
          otherAfterEnter === 1 && nb.posted.length === 2 && nb.posted[1] === "직접 답" && nb.clock.errors.length === 0,
        { Enter후: afterEnter, 버튼type: btnType, 클릭허용: clickAllowed, 메인버튼후: mainPosted, 직접Enter후: otherAfterEnter, 전체: nb.posted, 오류: nb.clock.errors },
      ));
    }

    return out;
  },
};
export default check;
