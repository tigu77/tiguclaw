/**
 * 회귀: **스케줄 목록의 반복 주기는 흔한 형태만 쉬운 말로, 나머지는 Cron 원문으로 — 로직은 하나, 언어는 데이터로** (2026-12-22).
 *
 * 지키는 것:
 *  ① `scheduleRepeat` — 흔한 형태 → 언어 중립 구조(키 + 분·시·요일·일·간격), 모호·비지원 → null(원문 폴백)
 *  ② 카탈로그 — 반환 키가 en·ko 에 있고 자리표시자가 치환 값과 맞는다 · 시각·요일은 표준 포맷(`Intl`) · 화면(`util.js` — 패널·인벤토리 공용)과 서버의 치환 값이 같다
 *  ③ 패널(진짜 `bg-timers.js`) — ko↔en 을 바꿔도 같은 예약이 **같은 의미**(주기·시각·요일·다음 실행·끝·상태·시간대·원문)로 보인다 ·
 *     다음 실행·끝 시각은 **예약 시간대** 기준 · 원문 폴백 · «종료됨»·«꺼짐»·«데몬 시작 시» 보존
 *  ④ 서버 면 — `/timers` 의 `repeat` · `/schedule list` 접두(원문·시간대·끝 시각은 종전 그대로) · `/inventory` 스케줄 항목의 위층 `repeat`(metadata 아님, 설명 스펙의 원문·ISO 는 그대로)
 *  ⑤ 인벤토리 «⏰ 스케줄»(진짜 `view-inventory.js` 에 진짜 `/inventory` 응답) — 패널과 같은 util.js 함수로 같은 의미(주기·«{tz} 기준»·«{when}까지»·예약 시간대 시각) ·
 *     ko↔en 같은 판정 · 상태/꺼짐/종료됨·last status·reboot 문장 · 잘못된 tz(UTC) · 지원 밖 원문 · 원문 검색 · 종전 검색 문자열 전체(이름·그룹명·층·종전 설명이 이어진 그대로 — 종료됨·꺼짐·잘못된 tz 포함) 보존 · 스케줄 아닌 항목의 검색 문자열은 종전과 같음 · 상세 kv 원문 · sig 무변 시 재구성 없음
 *
 * 등급: **동작** — ①② 순수 함수·진짜 카탈로그, ③⑤ 진짜 화면 파일을 `_mini-dom` 에, ④ 진짜 라우트·슬래시 함수 + 격리 홈 저장소.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootDashboard, dashSource, jsonResponse, makeClock } from "./_mini-dom.js";
import { assert, assertIsolated, i18nForContext, loadPluginModule, type Assertion, type RegressionCheck } from "./_framework.js";
import { repeatParams, scheduleRepeat, type ScheduleRepeat } from "../../core/schedule-repeat.js";
import { readLocale, translate } from "../../core/i18n.js";
import { handleSchedule } from "../../core/entry/slash-commands.js";
import { initStore } from "../../store/sessions.js";
import { addSchedule, deleteSchedule, updateSchedule } from "../../store/schedules.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const catalog = (loc: string): Record<string, string> => JSON.parse(readFileSync(path.join(REPO, "locales", `${loc}.json`), "utf8")) as Record<string, string>;
/** ICU 판에 따라 오전/AM 앞이 좁은 공백(U+202F)일 수 있다 — 비교용으로만 보통 공백으로. */
const sp = (s: string): string => s.replace(/[  ]/g, " ");

/** 흔한 형태 → 언어 중립 구조. */
const SUPPORTED: Array<[string, ScheduleRepeat]> = [
  ["* * * * *", { key: "schedule.repeat.everyMinute" }],
  ["*/1 * * * *", { key: "schedule.repeat.everyMinute" }],
  ["*/01 * * * *", { key: "schedule.repeat.everyMinute" }], // «1분마다» 가 아니라 «매분»
  ["*/5 * * * *", { key: "schedule.repeat.everyMinutes", n: 5 }],
  ["*/30 * * * *", { key: "schedule.repeat.everyMinutes", n: 30 }],
  ["15 * * * *", { key: "schedule.repeat.hourly", minute: 15 }],
  ["30 */1 * * *", { key: "schedule.repeat.hourly", minute: 30 }],
  ["30 */01 * * *", { key: "schedule.repeat.hourly", minute: 30 }],
  ["0 */2 * * *", { key: "schedule.repeat.everyHours", n: 2, minute: 0 }],
  ["30 9 * * *", { key: "schedule.repeat.daily", hour: 9, minute: 30 }],
  ["  0  8 * * * ", { key: "schedule.repeat.daily", hour: 8, minute: 0 }],
  ["0 9 * * 1-5", { key: "schedule.repeat.weekdays", hour: 9, minute: 0 }],
  ["0 9 * * 0", { key: "schedule.repeat.weekly", weekday: 0, hour: 9, minute: 0 }],
  ["5 18 * * 6", { key: "schedule.repeat.weekly", weekday: 6, hour: 18, minute: 5 }],
  ["0 9 15 * *", { key: "schedule.repeat.monthly", day: 15, hour: 9, minute: 0 }],
];
/** 모호하거나 흔하지 않은 형태 — 억지로 옮기지 않는다(원문). */
const FALLBACK = [
  "*/7 * * * *", // 60 을 안 나눈다 — 매시 경계에서 간격이 어긋난다
  "0 */5 * * *", // 24 를 안 나눈다
  "0 9 * * 7", "0 9 * * MON", "0 9 * * 1,3,5", "0 9 * * 1-6",
  "0 9 31 * *", "0 9 29 * *", // 없는 달을 건너뛴다
  "0 9 1 1 *", "0 9 1 * 1", "0 9 L * *",
  "0 0 9 * * *", // 초 필드
  "@daily", "0 9,18 * * *", "0-30 9 * * *", "0 24 * * *", "60 9 * * *", "* 9 * * *", "* */1 * * *",
  "not a cron", "",
];
const LOCALES = ["ko", "en"] as const;
/** UTC 오프셋 표기 — ICU 판에 따라 `GMT` 또는 `GMT+0` 이다. 다른 오프셋(`GMT+9`·`GMT -5`·`GMT+5:30`)은 아니다. */
const UTC_OFFSET = /GMT(?:\+0)?(?!\s*[+\-−:\d])/;

export const check: RegressionCheck = {
  name: "schedule-repeat-display",
  guards: "스케줄 목록이 Cron 원문만 보여 반복 주기를 읽기 어렵거나, 쉬운 말로 바꾸며 모호한 식을 틀리게 옮기거나 언어마다 다른 시각·요일로 보이거나 원문·시간대·종료·꺼짐 표시를 잃는 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    initStore();
    const out: Assertion[] = [];

    // ① 해석
    const wrong = SUPPORTED.filter(([e, want]) => JSON.stringify(scheduleRepeat(e)) !== JSON.stringify(want));
    const notNull = FALLBACK.filter((e) => scheduleRepeat(e) !== null);
    out.push(
      assert("흔한 형태는 언어 중립 구조(키 + 분·시·요일·일·간격 숫자)로 옮긴다 — 문자열·언어 없음", wrong.length === 0, wrong.map(([e]) => [e, scheduleRepeat(e)])),
      assert("★모호·비지원 형태(나누어떨어지지 않는 간격·7/이름 요일·목록·범위·29~31일·특정 달·일+요일·초 필드·매크로·잘못된 식)는 null — 원문 폴백", notNull.length === 0, notNull.map((e) => [e, scheduleRepeat(e)])),
    );

    // ② 카탈로그·표준 포맷
    const specs = [...SUPPORTED.map(([e]) => scheduleRepeat(e)!), ...[1, 2, 3, 4, 5].map((d) => scheduleRepeat(`0 9 * * ${d}`)!)];
    const ph = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
    const bad: string[] = [];
    for (const loc of LOCALES) {
      const cat = catalog(loc);
      for (const s of specs) {
        const v = cat[s.key];
        if (typeof v !== "string" || v === "") bad.push(`${loc}:${s.key} 없음`);
        else if (JSON.stringify(ph(v)) !== JSON.stringify(Object.keys(repeatParams(s, loc)).sort())) bad.push(`${loc}:${s.key} 자리표시자`);
      }
      for (const [k, want] of [["bg.schedules.until", '["when"]'], ["bg.schedules.tz", '["tz"]']] as const)
        if (typeof cat[k] !== "string" || JSON.stringify(ph(cat[k]!)) !== want) bad.push(`${loc}:${k}`);
    }
    const say = (e: string, loc: string): string => { const s = scheduleRepeat(e)!; return sp(translate(s.key, repeatParams(s, loc), loc)); };
    const exprs = ["30 9 * * *", "0 9 * * 1-5", "0 9 * * 1", "5 18 * * 6", "0 9 15 * *", "*/5 * * * *", "0 */2 * * *", "15 * * * *"];
    const examples = Object.fromEntries(LOCALES.map((loc) => [loc, exprs.map((e) => say(e, loc))]));
    // 오전/오후 표기는 실행 환경 ICU 판이 정한다(이 기계 Node ICU 78.2 의 ko 는 «AM 9:30») — 시각은 그 환경의 표준 포맷 호출(`timeStyle`)과 대조한다.
    const T = (loc: string, h: number, m: number) => sp(new Intl.DateTimeFormat(loc, { timeStyle: "short", timeZone: "UTC" }).format(Date.UTC(2000, 0, 1, h, m)));
    const W = (loc: string, d: number) => new Intl.DateTimeFormat(loc, { weekday: "long", timeZone: "UTC" }).format(Date.UTC(2000, 0, 2 + d));
    const expected = {
      ko: [`매일 ${T("ko", 9, 30)}`, `평일 ${T("ko", 9, 0)}`, `매주 월요일 ${T("ko", 9, 0)}`, `매주 토요일 ${T("ko", 18, 5)}`, `매월 15일 ${T("ko", 9, 0)}`, "5분마다", "2시간마다 00분", "매시 15분"],
      en: [`Daily at ${T("en", 9, 30)}`, `Weekdays at ${T("en", 9, 0)}`, `Every Monday at ${T("en", 9, 0)}`, `Every Saturday at ${T("en", 18, 5)}`, `Monthly on day 15 at ${T("en", 9, 0)}`, "Every 5 min", "Every 2 hours at :00", "Hourly at :15"],
    };
    out.push(
      assert("반환 키 전부가 ko·en 카탈로그에 있고 자리표시자가 치환 값과 맞는다(끝 시각·시간대 키 포함)", bad.length === 0, bad),
      assert(
        "en/ko 예시 문장 — 요일 이름·시각은 그 언어의 표준 포맷(Intl, 요일 표 없음)",
        W("ko", 1) === "월요일" && W("en", 6) === "Saturday" && T("en", 18, 5) === "6:05 PM" && JSON.stringify(examples) === JSON.stringify(expected),
        { examples, expected },
      ),
    );

    // ③ 패널 — 진짜 bg-timers.js
    const clock = makeClock();
    const now = Date.now();
    const FakeDate = class extends Date { static now(): number { return now + clock.now(); } };
    const nextAt = now + 3_600_000;
    const endsAt = now + 3 * 86_400_000;
    const row = (id: number, label: string, triggerType: string, cronExpr: string, timezone: string, extra: Record<string, unknown>) => ({
      id, label, triggerType, cronExpr, timezone, originThreadKey: "dashboard:default", enabled: true, nextRun: null, endsAt: null, ended: false,
      repeat: triggerType === "cron" ? scheduleRepeat(cronExpr) : null, ...extra,
    });
    // ★다음 실행·끝 시각이 예약 시간대로 보여야 한다 — 같은 순간을 두 예약 시간대(뉴욕·콜카타, 오프셋이 늘 다르다)로 대조해 러너 시간대와 무관하게 판정한다.
    // DST 중복 구간 값은 `schedule-ends-timing` 사례10과 같다(`30 1 * * *`·NY·다음 05:30Z = 01:30−04:00, 끝 06:15Z = 01:15−05:00).
    const dstNext = Date.parse("2026-11-01T05:30:00Z");
    const dstEnd = Date.parse("2026-11-01T06:15:00Z");
    const schedules = [
      row(31, "쉬운말", "cron", "30 9 * * *", "America/New_York", { nextRun: nextAt, endsAt }),
      row(32, "원문", "cron", "0 9 * * 1,3,5", "Asia/Seoul", { nextRun: nextAt + 1 }),
      row(33, "끝남", "cron", "0 8 * * *", "Asia/Seoul", { enabled: false, ended: true, endsAt: now - 60_000 }),
      row(34, "꺼둠", "cron", "5 18 * * 6", "Asia/Seoul", { enabled: false }),
      row(35, "부팅", "reboot", "", "Asia/Seoul", {}),
      row(36, "콜카타", "cron", "30 9 * * *", "Asia/Kolkata", { nextRun: nextAt }),
      row(37, "DST중복", "cron", "30 1 * * *", "America/New_York", { nextRun: dstNext, endsAt: dstEnd }),
      // 잘못된(또는 브라우저가 모르는) 시간대 — 서버 계산은 다음 실행 미정(`scheduleTiming`), 끝은 저장값 그대로.
      row(38, "잘못된tz", "cron", "30 9 * * *", "Bad/Zone", { nextRun: null, endsAt }),
      row(39, "미정", "cron", "30 9 * * *", "Asia/Seoul", { nextRun: null }),
    ];
    const dash = bootDashboard({
      clock, i18n: i18nForContext, upTo: "bg-timers.js", allIds: true, ids: ["bg-timers", "bg-timers-list", "toast"],
      fetch: async (url: string) => (url === "/api/timers" ? jsonResponse({ timers: [], schedules }) : jsonResponse({}, 404)),
      stubs: 'document.visibilityState = "visible";',
      extra: { Date: FakeDate },
    });
    dash.run(dashSource("bg-timers.js"), "bg-timers.js");
    dash.run("window.resyncTimers()");
    await clock.advance(500);
    const doc = dash.document;
    type Shown = { text: string; title: string };
    const shown = (): Map<string, Shown> => {
      const m = new Map<string, Shown>();
      for (const r of [...(doc.getElementById("bg-schedules-list")?.querySelectorAll(".bg-schedule") ?? []), ...(doc.getElementById("bg-schedules-off-list")?.querySelectorAll(".bg-schedule") ?? [])]) {
        const w = r.querySelector(".bg-schedule-when");
        m.set(r.querySelector(".bg-timer-label")?.textContent ?? "", { text: sp(w?.textContent ?? ""), title: sp((w as unknown as { title?: string } | null)?.title ?? "") });
      }
      return m;
    };
    const byLoc: Record<string, Map<string, Shown>> = {};
    for (const loc of LOCALES) {
      dash.window.__TIGU_I18N__ = { locale: loc, strings: catalog(loc) };
      dash.run("renderBgTimers()");
      byLoc[loc] = shown();
    }
    /** 그 언어에서 기대하는 의미 단위 — 주기 문장·다음 실행·끝(예약 시간대)·상태·시간대·원문. 두 언어에 **같은 판정**을 댄다. */
    const meaning = (loc: string): string[] => {
      const cat = catalog(loc);
      const t = (k: string, p: Record<string, string | number>) => sp(translate(k, p, loc));
      const at = (ms: number, tz: string) => sp(new Date(ms).toLocaleString(loc, { timeZone: tz, timeZoneName: "shortOffset" }));
      const m = byLoc[loc]!;
      const g = (k: string): Shown => m.get(k) ?? { text: "", title: "" };
      const miss: string[] = [];
      const need = (label: string, part: "text" | "title", s: string) => { if (!g(label)[part].includes(s)) miss.push(`${loc}:${label}:${part}∌${s}`); };
      const lacks = (label: string, s: string) => { if (g(label).text.includes(s)) miss.push(`${loc}:${label}:text∋${s}`); };
      const plain = (e: string) => { const s = scheduleRepeat(e)!; return sp(translate(s.key, repeatParams(s, loc), loc)); };
      need("쉬운말", "text", t("bg.schedules.waiting", { when: at(nextAt, "America/New_York") }));
      need("쉬운말", "text", `${plain("30 9 * * *")} · ${t("bg.schedules.tz", { tz: "America/New_York" })} · ${t("bg.schedules.until", { when: at(endsAt, "America/New_York") })}`);
      lacks("쉬운말", "30 9 * * *");
      need("쉬운말", "title", " · 30 9 * * *");
      need("원문", "text", ` · 0 9 * * 1,3,5 · ${t("bg.schedules.tz", { tz: "Asia/Seoul" })}`);
      lacks("원문", t("bg.schedules.until", { when: "" }).trim());
      need("끝남", "text", `${cat["common.ended"]} · ${plain("0 8 * * *")} · `);
      need("끝남", "text", t("bg.schedules.until", { when: at(now - 60_000, "Asia/Seoul") }));
      need("꺼둠", "text", `${cat["bg.timers.off"]} · ${plain("5 18 * * 6")} · ${t("bg.schedules.tz", { tz: "Asia/Seoul" })}`);
      // DST 중복: 벽시계만으로는 «01:30 … 01:15까지» 가 거꾸로 읽힌다 — 두 시각에 서로 다른 UTC 오프셋이 붙어야 한다.
      need("DST중복", "text", t("bg.schedules.waiting", { when: at(dstNext, "America/New_York") }));
      need("DST중복", "text", t("bg.schedules.until", { when: at(dstEnd, "America/New_York") }));
      { const d = g("DST중복").text; const a = d.indexOf("GMT-4"); const b = d.indexOf("GMT-5"); if (a < 0 || b < 0 || a > b) miss.push(`${loc}:DST중복 오프셋(−4 다음 −5) 없음: ${d}`); }
      // 잘못된 시간대: 다음 실행 미정 · 끝 시각은 실제 쓴 기준(UTC 오프셋 표기)·선택 언어 · 저장된 시간대 원문은 보존.
      const unknownWait = t("bg.schedules.waiting", { when: cat["bg.schedules.unknown"]! });
      need("잘못된tz", "text", `${unknownWait} · ${plain("30 9 * * *")} · ${t("bg.schedules.tz", { tz: "Bad/Zone" })}`);
      need("잘못된tz", "text", t("bg.schedules.until", { when: at(endsAt, "UTC") }));
      if (!UTC_OFFSET.test(g("잘못된tz").text)) miss.push(`${loc}:잘못된tz:UTC 오프셋 없음: ${g("잘못된tz").text}`);
      // 활성 cron 인데 다음 실행이 없으면 «미정» — 주기·시간대는 그대로.
      need("미정", "text", `${unknownWait} · ${plain("30 9 * * *")} · ${t("bg.schedules.tz", { tz: "Asia/Seoul" })}`);
      if (g("부팅").text !== cat["bg.schedules.reboot"]) miss.push(`${loc}:부팅=${g("부팅").text}`);
      if (!g("끝남").text.startsWith(cat["common.ended"]!) || !g("꺼둠").text.startsWith(cat["bg.timers.off"]!)) miss.push(`${loc}:상태가 맨 앞이 아님`);
      return miss;
    };
    const missKo = meaning("ko");
    const missEn = meaning("en");
    const inZone = (tz: string) => sp(new Date(nextAt).toLocaleString("ko", { timeZone: tz, timeZoneName: "shortOffset" }));
    const nyZone = inZone("America/New_York");
    const inZoneKolkata = inZone("Asia/Kolkata");
    const nyText = byLoc.ko!.get("쉬운말")!.text;
    const kolText = byLoc.ko!.get("콜카타")!.text;
    out.push(
      assert(
        "★★ko↔en 전환: 같은 예약이 같은 의미(주기·시각·요일·다음 실행·끝·종료됨/꺼짐/데몬 시작 시·시간대·hover 원문)로 보인다 — 두 언어에 같은 판정",
        missKo.length === 0 && missEn.length === 0 && byLoc.ko!.get("쉬운말")!.text !== byLoc.en!.get("쉬운말")!.text,
        { missKo, missEn, ko: [...byLoc.ko!], en: [...byLoc.en!] },
      ),
      assert(
        "★다음 실행 시각은 각 예약 시간대 기준 — 같은 순간이 뉴욕 행·콜카타 행에서 서로 다른 그 시간대 시각으로 보인다(러너 시간대 무관)",
        nyZone !== inZoneKolkata && nyText.includes(nyZone) && !nyText.includes(inZoneKolkata) && kolText.includes(inZoneKolkata) && !kolText.includes(nyZone),
        { nyZone, inZoneKolkata, nyText, kolText },
      ),
    );
    // 화면과 서버의 치환 값이 같다(런타임이 달라 두 벌 — 같음을 실행으로 고정)
    const parity: unknown[] = [];
    for (const loc of LOCALES) for (const s of specs) {
      const browser = String(dash.run(`JSON.stringify(repeatParams(${JSON.stringify(s)}, ${JSON.stringify(loc)}))`));
      const server = JSON.stringify(repeatParams(s, loc));
      if (browser !== server) parity.push({ loc, s, browser, server });
    }
    out.push(assert("★화면(`util.js` — 패널·인벤토리 공용)과 서버(`schedule-repeat.ts`)의 `repeatParams` 가 모든 지원 형태·두 언어에서 같은 값", parity.length === 0, parity));

    // ④ 서버 면
    const ids: number[] = [];
    try {
      const daily = addSchedule({ label: "regr-repeat-매일", cronExpr: "30 9 * * *", prompt: "p", destChannel: "test-no-send" });
      const odd = addSchedule({ label: "regr-repeat-원문", cronExpr: "0 9 * * 1,3,5", prompt: "p", destChannel: "test-no-send" });
      const boot = addSchedule({ label: "regr-repeat-부팅", cronExpr: "", prompt: "p", triggerType: "reboot", destChannel: "test-no-send" });
      ids.push(daily.id, odd.id, boot.id);
      // ⑤ 인벤토리용 — 예약 시간대·끝·종료됨·꺼짐·잘못된 tz(저장소 실제 행 → 진짜 라우트 → 진짜 화면).
      const invEnds = Date.now() + 3 * 86_400_000;
      const invNy = addSchedule({ label: "regr-inv-뉴욕", cronExpr: "30 9 * * *", timezone: "America/New_York", prompt: "p", destChannel: "test-no-send", endAt: invEnds });
      const invEnded = addSchedule({ label: "regr-inv-끝남", cronExpr: "0 8 * * *", prompt: "p", destChannel: "test-no-send", endAt: Date.now() - 60_000 });
      updateSchedule(invEnded.id, { enabled: false });
      const invOff = addSchedule({ label: "regr-inv-꺼둠", cronExpr: "5 18 * * 6", prompt: "p", destChannel: "test-no-send" });
      updateSchedule(invOff.id, { enabled: false });
      const invBad = addSchedule({ label: "regr-inv-잘못된tz", cronExpr: "30 9 * * *", timezone: "Bad/Zone", prompt: "p", destChannel: "test-no-send", endAt: invEnds });
      ids.push(invNy.id, invEnded.id, invOff.id, invBad.id);
      const res = () => { const r = { status: 0, body: "", writeHead(s: number) { r.status = s; return r; }, setHeader() {}, end(b?: string) { r.body = b ?? ""; } }; return r; };
      const routes = await loadPluginModule<{ handleTimers: (c: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-work.ts");
      const inv = await loadPluginModule<{ handleInventory: (c: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-inventory.ts");
      const rT = res();
      await routes.handleTimers({ res: rT });
      const tOf = (id: number) => (JSON.parse(rT.body).schedules as Array<Record<string, unknown>>).find((x) => x.id === id);
      const rI = res();
      await inv.handleInventory({ res: rI });
      type Inv = { source: string; name: string; repeat?: unknown; metadata: Record<string, unknown>; description: { key: string; params?: Record<string, unknown> } };
      const iOf = (id: number) => ((JSON.parse(rI.body).schedules ?? []) as Inv[]).find((x) => x.source === `schedule:${id}`);
      const slash: string[] = [];
      await handleSchedule({ msg: { channel: "cli", threadKey: "cli:regr-repeat", reply: async (s: string) => { slash.push(s); } }, args: "list", trimmed: "", sidChannel: "cli" } as never);
      const line = (id: number) => (slash[0] ?? "").split("\n").find((l) => l.startsWith(`#${id} `)) ?? "";
      const spec = scheduleRepeat("30 9 * * *")!;
      const dailyText = translate(spec.key, repeatParams(spec, readLocale()));
      out.push(
        assert(
          "`/timers`: cron 행은 `repeat` 언어 중립 구조(옮길 수 없으면 null) · reboot 은 null · `cronExpr` 원문은 그대로",
          JSON.stringify(tOf(daily.id)?.repeat) === JSON.stringify(spec) && tOf(daily.id)?.cronExpr === "30 9 * * *" && tOf(odd.id)?.repeat === null && tOf(boot.id)?.repeat === null,
          [tOf(daily.id), tOf(odd.id), tOf(boot.id)],
        ),
        assert(
          "`/schedule list`: 흔한 형태는 그 언어 문장을 앞에 붙이고 `cron (원문 | 시간대)` 는 그대로 · 원문 폴백 행·reboot 은 종전 모양",
          line(daily.id).includes(`${dailyText} · cron (30 9 * * * | Asia/Seoul)`) && line(odd.id).includes(" cron (0 9 * * 1,3,5 | Asia/Seoul)") &&
            !line(odd.id).includes(" · cron (") && line(boot.id).includes(" reboot → "),
          { daily: line(daily.id), odd: line(odd.id), boot: line(boot.id) },
        ),
      );
      // ④ 인벤토리 응답 — 위층 `repeat`(서버 해석 하나) · metadata 엔 안 넣는다 · 설명 스펙(원문 `cron`·ISO `next`)과 metadata 원문은 종전 그대로.
      const invRows = (JSON.parse(rI.body).schedules ?? []) as Inv[];
      out.push(
        assert(
          "`/inventory`: 스케줄 항목 위층 `repeat` = `scheduleRepeat` 구조(지원 밖·reboot 은 null) · metadata 에 `repeat` 없음 · 설명 `cron` 자리·`metadata.cron_expr` 는 원문 그대로",
          rI.status === 200 && JSON.stringify(iOf(daily.id)?.repeat) === JSON.stringify(spec) && iOf(odd.id)?.repeat === null && iOf(boot.id)?.repeat === null &&
            invRows.every((x) => !("repeat" in x.metadata)) && iOf(daily.id)?.description.params?.cron === "30 9 * * *" && iOf(daily.id)?.metadata.cron_expr === "30 9 * * *",
          [iOf(daily.id), iOf(odd.id), iOf(boot.id)],
        ),
      );

      // ⑤ 인벤토리 화면 — 진짜 view-inventory.js(③ 의 같은 대시보드, 같은 util.js) 에 진짜 응답을 싣는다.
      const invJson = JSON.parse(rI.body) as Record<string, unknown>;
      type InvShown = { no: string; summary: string; search: string; detail: string; kv: string };
      const invShown = (): Map<string, InvShown> => {
        const m = new Map<string, InvShown>();
        for (const id of ids) {
          const row = invRows.find((x) => x.source === `schedule:${id}`);
          if (!row) continue;
          const dataId = `schedules:${id}`;
          const item = [...(doc.getElementById("capabilities-list")?.querySelectorAll(".provider-item") ?? [])].find((e) => (e as unknown as { dataset: Record<string, string> }).dataset.id === dataId);
          dash.run(`window.regrInv.selectCapability(${JSON.stringify(dataId)})`);
          const panel = doc.getElementById("detail-panel");
          m.set(row.name, {
            no: `${item?.querySelector(".pi-head")?.children.slice(0, 2).map((e) => e.textContent).join("|")} / ${panel?.querySelector(".detail-name")?.textContent}`,
            summary: sp(item?.querySelector(".pi-summary")?.textContent ?? ""),
            search: sp((item as unknown as { dataset: Record<string, string> } | undefined)?.dataset.searchText ?? ""),
            detail: sp(panel?.querySelector(".detail-summary")?.textContent ?? ""),
            kv: sp(panel?.querySelector(".views")?.textContent ?? ""),
          });
        }
        return m;
      };
      const invByLoc: Record<string, Map<string, InvShown>> = {};
      let sameNode = false;
      /** 종전(HEAD) 검색 문자열 — `[이름, 그룹명, 층, 서버 설명 그대로]` 를 빈 값 빼고 공백으로 잇고 소문자로. */
      type Plain = { name: string; layer?: string; description?: unknown };
      const legacyText = (v: unknown, loc: string): string => {
        if (typeof v === "string" || typeof v === "number") return String(v);
        const d = v as { key?: unknown; params?: Record<string, unknown> } | null | undefined;
        return typeof d?.key === "string" ? translate(d.key, Object.fromEntries(Object.entries(d.params ?? {}).map(([k, x]) => [k, legacyText(x, loc)])), loc) : "";
      };
      const legacySearch = (e: Plain, cat: string, loc: string): string => {
        const layer: Record<string, string> = { meta_infra: translate("inv.layer.metaInfra", {}, loc), in_tree: "in-tree", discovered: translate("inv.layer.discovered", {}, loc) };
        return sp([e.name, translate(`inv.cat.${cat}`, {}, loc), layer[e.layer ?? ""] ?? e.layer, legacyText(e.description, loc)].filter(Boolean).join(" ").toLowerCase());
      };
      const wrongNo = (loc: string) => ids.filter((id) => { const n = invRows.find((x) => x.source === `schedule:${id}`)?.name ?? ""; return invByLoc[loc]!.get(n)?.no !== `#${id}|${n} / #${id} ${n}`; });
      const plainRows = (["skill", "agent", "command"] as const).flatMap((cat) => ((invJson[cat] ?? []) as Plain[]).map((e) => ({ cat, e })));
      const plainDiff: string[] = [];
      const boundaryMiss: string[] = [];
      for (const loc of LOCALES) {
        dash.window.__TIGU_I18N__ = { locale: loc, strings: catalog(loc) };
        const list = doc.getElementById("capabilities-list") as unknown as { dataset: Record<string, string> } | null;
        if (list) list.dataset.sig = ""; // 언어만 바꿔 다시 그린다(데이터 무변 sig 생략을 이 대조에서만 비운다).
        // 그룹명·층 이름은 파일이 실릴 때 풀린다(언어를 바꾸면 화면이 새로 실린다) — 그 언어로 진짜 파일을 블록 범위에 다시 싣는다.
        dash.run(`{${dashSource("view-inventory.js")}\nwindow.regrInv = { renderInventory, selectCapability };}`, "view-inventory.js");
        dash.run(`window.regrInv.renderInventory(${JSON.stringify(invJson)})`);
        invByLoc[loc] = invShown();
        // 스케줄이 아닌 항목은 종전 검색 문자열과 정확히 같다. (같은 이름이 둘이면 id 가 같으므로 «그중 하나와 같음» 으로 본다.)
        const items = [...(doc.getElementById("capabilities-list")?.querySelectorAll(".provider-item") ?? [])] as unknown as Array<{ dataset: Record<string, string>; classList: { contains(c: string): boolean } }>;
        for (const { cat, e } of plainRows) {
          const got = items.filter((i) => i.dataset.id === `${cat}:${e.name}`).map((i) => sp(i.dataset.searchText ?? ""));
          if (!got.includes(legacySearch(e, cat, loc))) plainDiff.push(`${loc}:${cat}:${e.name}: ${JSON.stringify(got)} ≠ «${legacySearch(e, cat, loc)}»`);
        }
        // 진짜 검색 필터로 «그룹명 + Cron 원문»(항목 문자열의 경계를 걸치는 종전 검색어)을 친다 — 그 식의 행만 남는다.
        const boundary = `${loc === "ko" ? "스케줄" : "Schedules"} 30 9 * * *`;
        dash.run(`applyListSearchFilter(document.getElementById("capabilities-list"), ${JSON.stringify(boundary)})`);
        const visible = items.filter((i) => !i.classList.contains("search-hidden")).map((i) => i.dataset.id ?? "").sort();
        const wantVisible = [daily, invNy, invBad].map((x) => `schedules:${x.id}`).sort();
        if (JSON.stringify(visible) !== JSON.stringify(wantVisible)) boundaryMiss.push(`${loc}:«${boundary}» → ${JSON.stringify(visible)}`);
        dash.run('applyListSearchFilter(document.getElementById("capabilities-list"), "")');
        if (loc === "en") {
          // 데이터가 같으면 다시 받아도 목록을 재구성하지 않는다(종전 sig 동작) — 같은 노드가 남는다.
          const first = doc.getElementById("capabilities-list")?.querySelector(".provider-item");
          dash.run(`window.regrInv.renderInventory(${JSON.stringify(invJson)})`);
          sameNode = first !== null && first !== undefined && doc.getElementById("capabilities-list")?.querySelector(".provider-item") === first;
        }
      }
      const rowOf = (id: number) => invRows.find((x) => x.source === `schedule:${id}`)!;
      const invMeaning = (loc: string): string[] => {
        const t = (k: string, p: Record<string, string | number> = {}) => sp(translate(k, p, loc));
        const at = (iso: unknown, tz: string) => sp(new Date(Date.parse(String(iso))).toLocaleString(loc, { timeZone: tz, timeZoneName: "shortOffset" }));
        const plain = (e: string) => { const s = scheduleRepeat(e)!; return sp(translate(s.key, repeatParams(s, loc), loc)); };
        const on = t("common.on"); const off = t("common.off"); const ended = t("common.ended"); const never = t("inv.schedule.neverRan");
        const cronLine = (cron: string, next: string, state: string) => t("inv.schedule.cron", { cron, next, state, status: never });
        const want: Array<[string, string]> = [
          [daily.label, cronLine(`${plain("30 9 * * *")} · ${t("bg.schedules.tz", { tz: "Asia/Seoul" })}`, at(rowOf(daily.id).metadata.next_run, "Asia/Seoul"), on)],
          [odd.label, cronLine(`0 9 * * 1,3,5 · ${t("bg.schedules.tz", { tz: "Asia/Seoul" })}`, at(rowOf(odd.id).metadata.next_run, "Asia/Seoul"), on)],
          [boot.label, t("inv.schedule.reboot", { state: on, status: never })],
          [invNy.label, cronLine(`${plain("30 9 * * *")} · ${t("bg.schedules.tz", { tz: "America/New_York" })} · ${t("bg.schedules.until", { when: at(rowOf(invNy.id).metadata.ends_at, "America/New_York") })}`, at(rowOf(invNy.id).metadata.next_run, "America/New_York"), on)],
          [invEnded.label, cronLine(`${plain("0 8 * * *")} · ${t("bg.schedules.tz", { tz: "Asia/Seoul" })} · ${t("bg.schedules.until", { when: at(rowOf(invEnded.id).metadata.ends_at, "Asia/Seoul") })}`, "-", ended)],
          [invOff.label, cronLine(`${plain("5 18 * * 6")} · ${t("bg.schedules.tz", { tz: "Asia/Seoul" })}`, "-", off)],
          // 잘못된 시간대 — 서버 다음 실행 미정(`-`), 끝 시각은 실제 쓴 기준 UTC·선택 언어, 저장된 시간대 원문은 «… 기준» 에 보존.
          [invBad.label, cronLine(`${plain("30 9 * * *")} · ${t("bg.schedules.tz", { tz: "Bad/Zone" })} · ${t("bg.schedules.until", { when: at(rowOf(invBad.id).metadata.ends_at, "UTC") })}`, "-", on)],
        ];
        const m = invByLoc[loc]!;
        const miss: string[] = [];
        for (const [label, s] of want) {
          const g = m.get(label);
          if (!g) { miss.push(`${loc}:${label} 행 없음`); continue; }
          if (g.summary !== s) miss.push(`${loc}:${label}: «${g.summary}» ≠ «${s}»`);
          if (g.detail !== g.summary) miss.push(`${loc}:${label}: 상세 머리 «${g.detail}» ≠ 목록`);
        }
        if (!UTC_OFFSET.test(m.get(invBad.label)?.summary ?? "")) miss.push(`${loc}:잘못된tz UTC 오프셋 없음`);
        if ((m.get(daily.label)?.summary ?? "").includes("30 9 * * *")) miss.push(`${loc}:쉬운 말 행에 원문이 남음`);
        // 원문 검색 — 쉬운 말 행도 Cron 원문으로 찾힌다. 상세 kv 는 원문(cron_expr)·시간대를 그대로, 객체(`repeat`)는 찍지 않는다.
        for (const [id, expr] of [[daily.id, "30 9 * * *"], [odd.id, "0 9 * * 1,3,5"], [invNy.id, "30 9 * * *"]] as const) {
          const g = m.get(rowOf(id).name);
          if (!g?.search.includes(expr)) miss.push(`${loc}:#${id} 검색에 원문 없음`);
          if (!g?.kv.includes("cron_expr") || !g.kv.includes(expr) || g.kv.includes("[object Object]")) miss.push(`${loc}:#${id} 상세 kv: ${g?.kv}`);
        }
        return miss;
      };
      // 종전 검색어 보존 — 종전 검색 문자열 전체가 끊기지 않고 들어 있다(종료됨·꺼짐·잘못된 tz·reboot 포함). 실제 `next_run` ISO 와 그 날짜도 찾힌다.
      const searchMiss: string[] = [];
      for (const loc of LOCALES) for (const id of ids) {
        const row = rowOf(id);
        const search = invByLoc[loc]!.get(row.name)?.search ?? "";
        const old = legacySearch(row, "schedule", loc);
        if (!search.includes(old)) searchMiss.push(`${loc}:${row.name}: «${old}» ⊄ «${search}»`);
        const iso = row.metadata.next_run;
        if ([daily.id, odd.id, invNy.id].includes(id) && (typeof iso !== "string" || !search.includes(iso.toLowerCase()) || !search.includes(iso.slice(0, 10)))) searchMiss.push(`${loc}:${row.name} ISO 다음 실행(${String(iso)}) 없음`);
      }
      const invMissKo = invMeaning("ko");
      const invMissEn = invMeaning("en");
      // 이름이 같은 예약 둘 — 누른 번호의 상세가 열린다.
      dash.run(`window.regrInv.renderInventory({ schedules: [21, 22].map((n) => ({ category: "schedule", name: "같은 이름", source: "schedule:" + n, enabled: true, metadata: {}, description: "" })) })`);
      const twins = [...(doc.getElementById("capabilities-list")?.querySelectorAll(".provider-item") ?? [])];
      (twins[1] as unknown as { click(): void } | undefined)?.click();
      const twin = { n: twins.length, name: doc.getElementById("detail-panel")?.querySelector(".detail-name")?.textContent, selected: twins.map((e) => (e as unknown as { classList: { contains(c: string): boolean } }).classList.contains("selected")) };
      out.push(
        assert("★인벤토리 스케줄은 목록·상세 모두 이름 앞에 예약 번호(`list_schedules` 의 id)를 보인다 · 이름이 같은 예약 둘도 누른 번호의 상세가 열린다",
          LOCALES.every((l) => wrongNo(l).length === 0) && twin.n === 2 && twin.name === "#22 같은 이름" && JSON.stringify(twin.selected) === "[false,true]",
          { wrong: LOCALES.map(wrongNo), shown: [...invByLoc.ko!].map(([, v]) => v.no), twin }),
      );
      out.push(
        assert(
          "★★인벤토리 «⏰ 스케줄»: ko↔en 에 같은 판정 — 패널과 같은 주기 문장·«{tz} 기준»·«{when}까지»·예약 시간대 시각(UTC 오프셋), 상태/꺼짐/종료됨({status})·reboot 문장, 잘못된 tz 는 UTC, 지원 밖은 원문 · 상세 머리 = 목록 · 원문 검색·상세 kv 원문 유지",
          invMissKo.length === 0 && invMissEn.length === 0 && invByLoc.ko!.get(daily.label)?.summary !== invByLoc.en!.get(daily.label)?.summary,
          { invMissKo, invMissEn, ko: [...invByLoc.ko!], en: [...invByLoc.en!] },
        ),
        assert("★인벤토리 검색: 스케줄 검색 문자열이 종전 문자열 전체(이름·그룹명·층·종전 설명)를 끊김 없이 품는다 — 켜짐·원문·reboot·종료됨·꺼짐·잘못된 tz, ko·en", ids.length === 7 && searchMiss.length === 0, searchMiss),
        assert("★인벤토리 검색: 진짜 필터에 «그룹명 + Cron 원문» 을 치면 그 식의 스케줄만 남는다(ko·en)", boundaryMiss.length === 0, boundaryMiss),
        assert("인벤토리 검색: 스케줄 아닌 항목(스킬·에이전트·커맨드)의 검색 문자열은 종전과 정확히 같다(ko·en)", plainRows.length > 0 && plainDiff.length === 0, { rows: plainRows.length, plainDiff: plainDiff.slice(0, 5) }),
        assert("인벤토리: 같은 데이터를 다시 받으면 목록을 재구성하지 않는다(종전 sig 동작)", sameNode, { sameNode }),
      );
    } finally {
      for (const id of ids) deleteSchedule(id);
    }
    out.push(assert("화면 실행 중 비동기 오류 없음", clock.errors.length === 0, clock.errors));
    return out;
  },
};
