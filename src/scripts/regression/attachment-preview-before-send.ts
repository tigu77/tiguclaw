/**
 * 회귀: **전송 전 사진을 크게 본다 — 보기만 하고 아무것도 바꾸지 않는다** (2026-12-11 정태님 «전송 전에도 크게 볼 수 있게 해줘»).
 *
 * 이 검사가 지키는 것(제품 `chat-send.js` 그대로 — 미니 DOM):
 *  ① 대기 사진 썸네일은 단추(type="button" — 폼 제출 아님·키보드로 고를 수 있음)이고, 누르면 **그 사진만** 겹침 창에 크게(같은 object URL — 2026-12-12) 뜬다
 *  ② 닫기 — ✕ · 아무 데나 누름 · Esc. 열린 동안 키는 뒤 화면 처리기에 안 닿고 Tab 은 ✕ 에 머문다. 닫으면 지금 그 사진의 단추로(없으면 📎)
 *     · 파일 보기(file-view.js) 위에서 열었으면 Esc 한 번은 사진만 닫는다(둘 다 닫히지 않는다)
 *  ③ 열고 닫는 동안 요청 0(업로드·전송·모델 호출 없음) · 입력 중 글·첨부 순서·내용 그대로 · 글 없이 첨부만이어도 같다
 *  ④ 칩의 ✕ 는 제거만(겹침 창이 안 뜬다) · 비이미지 칩은 크게 보기가 없다(기존 그대로)
 * 등급: 동작(진짜 소스 · 미니 DOM). 실제 브라우저의 키보드·탭·표시 크기는 격리 브라우저 실흐름이 잰다.
 */
import { assert, i18nForContext, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, dashSource, jsonResponse, makeClock, makeEvent, type MElement } from "./_mini-dom.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;

// 대기 첨부는 파일 참조 + 그 파일의 object URL 이다(2026-12-12 대용량 첨부 — base64 를 들고 있지 않다).
const PNG = (tag: string): string => "blob:http://dash.test/png-" + tag;

export const check: RegressionCheck = {
  name: "attachment-preview-before-send",
  guards: "전송 전 사진 크게 보기 — 다른 사진이 뜨거나 · 닫을 길이 없거나 · 보기가 첨부·입력을 바꾸거나 요청을 내거나 · ✕ 가 크게 보기로 번지는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const show = (v: unknown): string => JSON.stringify(v).slice(0, 600);
    const clock = makeClock();
    const requests: string[] = [];
    const dash = bootDashboard({
      clock,
      i18n: i18nForContext,
      upTo: "tabs.js",
      allIds: true,
      fetch: async (url: string) => { requests.push(url); return jsonResponse({}, 404); },
      stubs: [
        'const form = document.getElementById("chat-form");',
        'const input = document.getElementById("chat-input");',
        'const sendBtn = document.getElementById("chat-send");',
        'const growWrap = document.querySelector("#chat-form .grow-wrap");',
      ].join("\n"),
    });
    dash.run(dashSource("chat-send.js"), "chat-send.js");
    await clock.advance(5);
    const doc = dash.document;
    const $ = (id: string): MElement => doc.getElementById(id) as MElement;
    const snap = (): R => dash.run(`({ input: input.value, atts: pendingAttachments.map((a) => a.filename + ":" + a.previewUrl), draft: window.composerHasDraft() })`) as R;
    const overlays = (): MElement[] => doc.body.querySelectorAll(".att-view");

    // 사진 셋 + 문서 하나, 입력 중 글.
    const atts = [
      { filename: "a.png", mimeType: "image/png", previewUrl: PNG("a"), bytes: 5 },
      { filename: "note.txt", mimeType: "text/plain", previewUrl: "blob:http://dash.test/note", bytes: 1 },
      { filename: "b.png", mimeType: "image/png", previewUrl: PNG("b"), bytes: 5 },
      { filename: "c.jpg", mimeType: "image/jpeg", previewUrl: PNG("c"), bytes: 5 },
    ];
    dash.run(`input.value = "쓰던 글"; pendingAttachments = ${JSON.stringify(atts)}; renderAttachChips();`);
    const before = snap();
    const reqBefore = requests.length;
    const chips = $("chat-attach").querySelectorAll(".att-chip");
    const opens = $("chat-attach").querySelectorAll(".att-open");
    const openB = opens[1] as MElement;

    // ① 두 번째 사진(b.png)을 누른다.
    openB.click();
    const ov = overlays();
    const img = ov[0] ? (ov[0].querySelector(".att-view-img") as MElement | null) : null;
    const closeBtn = ov[0] ? (ov[0].querySelector(".att-view-close") as MElement | null) : null;
    out.push(assert(
      "★① 사진 칩 3개만 단추(type=button·이름표 있음) · 문서 칩엔 없음 · b.png 를 누르면 겹침 창 1개에 **그 사진**(같은 object URL)이 뜬다 · 포커스는 ✕",
      chips.length === 4 && opens.length === 3 && opens.every((o) => o.tagName.toLowerCase() === "button" && (o as R).type === "button" && !!o.getAttribute("aria-label")) &&
        !(chips[1] as MElement).querySelector(".att-open") &&
        ov.length === 1 && !!img && (img as R).src === PNG("b") && doc.activeElement === closeBtn,
      show({ chips: chips.length, opens: opens.length, ov: ov.length, src: img ? (img as R).src : null, focus: doc.activeElement?.className }),
    ));

    // ② 열려 있는 동안 키는 이 창의 것 — 뒤 화면 키 처리기(문서 버블: 모바일 메뉴·이그레스 팝오버·검색과 같은 자리)에 안 닿는다.
    const bg: string[] = [];
    doc.addEventListener("keydown", (e: R) => { bg.push(String(e.key)); });
    const kTab = makeEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    if (closeBtn) closeBtn.dispatchEvent(kTab);
    const kFind = makeEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
    if (closeBtn) closeBtn.dispatchEvent(kFind);
    const whileOpen = { ov: overlays().length, focus: doc.activeElement === closeBtn, tabPrevented: kTab.defaultPrevented, findPrevented: kFind.defaultPrevented, bg: bg.slice() };
    const kEsc = makeEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    if (closeBtn) closeBtn.dispatchEvent(kEsc);
    const afterEsc = { n: overlays().length, focusBack: doc.activeElement === openB, bg: bg.slice() };
    // 닫힌 뒤 Esc 는 가로채지 않는다(듣는 손이 남지 않았다) — 뒤 화면 처리기에 1회 닿는다.
    const late = makeEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    $("chat-input").dispatchEvent(late);
    out.push(assert(
      "★② 열린 동안: Tab 은 ✕ 에 머묾(기본 이동 막음) · Tab·Ctrl+F·Esc 가 뒤 화면 키 처리기에 0회(브라우저 찾기 기본 동작은 안 막음) · Esc 로 닫히고 포커스는 연 단추로 · 닫힌 뒤 Esc 는 뒤 화면에 1회·가로채지 않음",
      whileOpen.ov === 1 && whileOpen.focus && whileOpen.tabPrevented && !whileOpen.findPrevented && whileOpen.bg.length === 0 &&
        afterEsc.n === 0 && afterEsc.focusBack && afterEsc.bg.length === 0 &&
        JSON.stringify(bg) === JSON.stringify(["Escape"]) && late.defaultPrevented === false && late._stopped === false,
      show({ whileOpen, afterEsc, bg, late: { p: late.defaultPrevented, s: late._stopped } }),
    ));

    // ②' 누름으로 닫기 — 사진 위·겹침 창 바탕·✕ 어디든(사진이 창을 거의 다 덮으므로).
    const closeBy = (pick: (ov: MElement) => MElement | null, which: number): number => {
      (opens[which] as MElement).click();
      const o = overlays()[0];
      const t = o ? pick(o) : null;
      if (t) t.click();
      return overlays().length;
    };
    const byImg = closeBy((o) => o.querySelector(".att-view-img") as MElement | null, 0);
    const byBack = closeBy((o) => o, 1);
    const byX = closeBy((o) => o.querySelector(".att-view-close") as MElement | null, 2);
    out.push(assert(
      "②' 사진 위·바탕·✕ 누름 모두 닫힘(남는 창 0)",
      byImg === 0 && byBack === 0 && byX === 0,
      show({ byImg, byBack, byX }),
    ));

    const after = snap();
    out.push(assert(
      "★③ 열고 닫는 동안 요청 0(업로드·전송·모델 호출 없음) · 입력 중 글·첨부 순서·내용 그대로",
      requests.length === reqBefore && JSON.stringify(after) === JSON.stringify(before),
      show({ reqs: requests.slice(reqBefore), before, after }),
    ));

    // ②'' 열어 둔 사이 칩이 다시 그려지면(전송 실패 복원·탭 전환) 포커스는 **지금 그 사진의 단추**로 · 사진이 큐에서 빠졌으면 첨부 단추(📎)로.
    (opens[1] as MElement).click();
    dash.run("renderAttachChips();");
    const k1 = makeEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    (doc.activeElement as MElement).dispatchEvent(k1);
    const nowB = $("chat-attach").querySelectorAll(".att-open")[1] as MElement;
    const reFocus = { ov: overlays().length, newB: doc.activeElement === nowB, stale: doc.activeElement === openB, label: doc.activeElement?.getAttribute("aria-label") };
    ($("chat-attach").querySelectorAll(".att-open")[2] as MElement).click();
    dash.run(`pendingAttachments = pendingAttachments.filter((a) => a.filename !== "c.jpg"); renderAttachChips();`);
    const k2 = makeEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    (doc.activeElement as MElement).dispatchEvent(k2);
    const goneFocus = { ov: overlays().length, attachBtn: doc.activeElement === $("chat-attach-btn"), id: doc.activeElement?.id };
    dash.run(`pendingAttachments = ${JSON.stringify(atts)}; renderAttachChips();`); // 아래 ③ 비교용으로 되돌린다.
    out.push(assert(
      "②'' 다시 그려진 뒤 닫으면 포커스는 새로 그려진 그 사진 단추(옛 단추 아님) · 사진이 빠졌으면 📎 단추",
      reFocus.ov === 0 && reFocus.newB && !reFocus.stale && goneFocus.ov === 0 && goneFocus.attachBtn,
      show({ reFocus, goneFocus }),
    ));

    // ②‴ 파일 보기(file-view.js — 문서 캡처로 Esc 를 듣는 기존 겹침 창)가 열린 채 그 위에서 사진을 열면, Esc 한 번은 **위의 사진만** 닫는다.
    dash.run("window.openFileView({})"); // 경로 없는 조각 — 요청 없이 «못 보여 줌» 으로 열린다.
    const fileViews = (): number => doc.body.querySelectorAll(".fv-back").filter((e) => !e.matches(".att-view")).length;
    const fvOpen = fileViews();
    ($("chat-attach").querySelectorAll(".att-open")[0] as MElement).click();
    const both = { fv: fileViews(), ov: overlays().length };
    (doc.activeElement as MElement).dispatchEvent(makeEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const afterOne = { fv: fileViews(), ov: overlays().length };
    $("chat-input").dispatchEvent(makeEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const afterTwo = { fv: fileViews(), ov: overlays().length };
    out.push(assert(
      "★②‴ 파일 보기 위에서 연 사진 — Esc 1번 = 사진만 닫힘(파일 보기는 남음) · Esc 2번째에 파일 보기 닫힘 · 요청 0",
      fvOpen === 1 && both.fv === 1 && both.ov === 1 && afterOne.fv === 1 && afterOne.ov === 0 && afterTwo.fv === 0 && requests.length === reqBefore,
      show({ fvOpen, both, afterOne, afterTwo, reqs: requests.slice(reqBefore) }),
    ));

    // ③' 글 없이 첨부만.
    dash.run(`input.value = ""; pendingAttachments = ${JSON.stringify([atts[2]])}; renderAttachChips();`);
    const onlyBefore = snap();
    ($("chat-attach").querySelector(".att-open") as MElement).click();
    const onlyOpen = overlays().length;
    const x4 = overlays()[0]?.querySelector(".att-view-close") as MElement | undefined;
    if (x4) x4.click();
    const onlyAfter = snap();
    out.push(assert(
      "③' 글 없이 첨부만 — 크게 보기 열림·닫힘, 첨부 그대로 · 여전히 «칠 말이 있다»(전송 단추) · 요청 0",
      onlyOpen === 1 && overlays().length === 0 && JSON.stringify(onlyAfter) === JSON.stringify(onlyBefore) && onlyAfter.draft === true && requests.length === reqBefore,
      show({ onlyOpen, onlyBefore, onlyAfter }),
    ));

    // ④ 칩 ✕ = 제거만.
    dash.run(`input.value = "쓰던 글"; pendingAttachments = ${JSON.stringify(atts)}; renderAttachChips();`);
    (($("chat-attach").querySelectorAll(".att-chip")[2] as MElement).querySelector(".att-x") as MElement).click();
    const removed = snap();
    const textChip = $("chat-attach").querySelectorAll(".att-chip")[1] as MElement;
    textChip.click();
    out.push(assert(
      "★④ 사진 칩 ✕ = 그 사진만 제거(겹침 창 안 뜸·나머지 순서 그대로·글 그대로) · 문서 칩 누름은 아무것도 안 띄움",
      overlays().length === 0 && JSON.stringify(removed.atts) === JSON.stringify([atts[0], atts[1], atts[3]].map((a) => a.filename + ":" + a.previewUrl)) &&
        removed.input === "쓰던 글" && requests.length === reqBefore,
      show({ removed, ov: overlays().length }),
    ));
    if (clock.errors.length > 0) out.push(assert("부팅·실행 오류 없음", false, show(clock.errors)));
    return out;
  },
};
