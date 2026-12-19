/**
 * `memory-search-short-terms` 의 자식 — **자기 DB 하나**에 합성 기억을 넣고 실제로 검색한다.
 *
 * ★왜 자식인가: 순위는 «그 낱말이 몇 행에 나오나» 에 달려 있다. 스위트가 함께 쓰는 DB 에 넣으면 앞선 검사가
 *  남긴 행이 분모를 바꾸고, 여기서 넣은 행이 뒤따르는 검사의 검색에 섞인다. 부모가 러너 홈 아래에 전용 홈을 준다.
 *
 * 출력: 마지막 줄에 `Assertion[]` JSON 한 줄.
 */
import { assert, assertIsolated, type Assertion } from "./_framework.js";

assertIsolated();
const { initStore, getDb } = await import("../../store/sessions.js");
initStore();
const { addMemory, peekMemory, searchMemories } = await import("../../store/memory.js");
const { retrieveContext } = await import("../../core/memory.js");
const { formatMemorySnippet } = await import("../../core/prompt-assembly.js");
const db = getDb();

type Row = { name: string; description: string; body: string; archived?: boolean };
const pad = (lead: string, n: number): string => `${lead} ${"기록 정리 notes ".repeat(n)}`.trim();
// 같은 긴 낱말을 가진 묶음 — 정답 둘(0·1번)만 본문이 길어, 긴 낱말만으로는 상위 5 밖에 놓인다.
const family = (prefix: string, lead: string, describe: (item: string) => string, items: string[]): Row[] =>
  items.map((item, i) => ({
    name: `${prefix}-${i}`,
    description: describe(item),
    body: i < 2 ? pad(`${lead} 관련.`, 120) : `${lead} ${lead} ${lead}`,
  }));
const NFD_REAPER = "사신 분해형 표기"; // «사신» 의 분해형
const rows: Row[] = [
  { name: "reaper-weapon", description: "사신의 무기는 대낫으로 확정", body: pad("캐릭터 회의.", 20) },
  { name: "reaper-voice", description: "사신 캐릭터 말투는 건조한 존댓말", body: pad("캐릭터 회의.", 20) },
  { name: "reaper-nfd", description: NFD_REAPER, body: pad("표기 회의.", 20) },
  ...family("patrol", "별빛순찰대", (it) => `별빛순찰대 ${it} 설정`, ["무기", "방패", "갑옷", "본부", "제복", "구호", "단장", "신입", "예산"]),
  ...family("editor", "Editor", (it) => `Editor ${it} preferences`, ["UI", "AI", "plugin", "theme", "keymap", "font", "lint", "macro", "tabs"]),
  { name: "knight-weapon", description: "기사단 무기 목록 초안", body: pad("장비 회의.", 20) }, // 묶음보다 최근 — «무기» 가 걸린 행 가운데 긴 낱말을 안 가진 쪽
  { name: "editor-build", description: "Editor build guide quick suite", body: "Editor Editor Editor" },
  { name: "editor-maintain", description: "Editor maintain detail email", body: "Editor Editor Editor" },
  { name: "panel-ui-hyphen", description: "UI-based layout for panels", body: pad("panel.", 5) },
  { name: "csharp-style", description: "C# 코딩 스타일: var 지양", body: pad("닷넷.", 10) },
  { name: "cpp-flags", description: "C++ 빌드 플래그는 -O2 고정", body: pad("네이티브.", 10) },
  { name: "c-pointer", description: "C 포인터 산술 주의점", body: pad("임베디드.", 10) },
  { name: "r-lang", description: "R 통계 스크립트 실행법", body: pad("분석.", 10) },
  { name: "render-rule", description: "render report retry order", body: pad("renderer.", 10) },
  { name: "is-in-notes", description: "what is in the weekly notes", body: pad("weekly.", 10) },
  { name: "sword", description: "剣 の設定: 炎属性", body: pad("記録.", 10) },
  { name: "swordsman", description: "剣士ギルドの規約", body: pad("記録.", 10) },
  { name: "zh-user", description: "用户偏好设置：深色模式", body: pad("界面.", 10) },
  { name: "ja-weapon", description: "星の武器設定まとめ", body: pad("星.", 10) },
  { name: "ar-ai", description: "ملاحظات ذكاء AI للمشروع", body: pad("مشروع.", 10) },
  { name: "ar-ui", description: "ملاحظات ذكاء UI للمشروع", body: pad("مشروع.", 10) },
  { name: "yoshinoya", description: "\u{20BB7}野家 주문 메모", body: pad("\u{20BB7}野家 점심.", 10) },
  { name: "widget-layout", description: "대시보드 위젯 배치는 사용자가 정한 순서를 유지", body: pad("대시보드 위젯 배치 규칙.", 30) },
  // 긴 낱말의 정답이 FTS 4위에 놓이는 묶음 — 흔한 짧은 낱말(we·on·to)이 든 최근 기억이 그것을 밀어내면 안 된다.
  { name: "sched-a", description: "scheduler cron", body: "scheduler scheduler notification notification phrasing" },
  { name: "sched-b", description: "scheduler timer", body: "scheduler scheduler notification notification phrasing" },
  { name: "sched-c", description: "scheduler boot", body: "scheduler scheduler notification notification phrasing" },
  { name: "sched-phrasing", description: "Scheduler notification prompts must say OK reply", body: pad("Scheduler notification phrasing decision.", 30) },
  { name: "prefs-ui", description: "UI preferences only", body: pad("panel.", 5) }, // 긴 낱말 둘 중 하나만 가졌다 — 둘 다 가진 editor-0 보다 최근이지만 뒤다
  { name: "bracket-only", description: "irrelevant note", body: "「UI」 「UI」 “UI” 99 OX" }, // 본문에만 있다 — 짧은 낱말은 본문을 안 보고, 감싼 표기는 긴 낱말이 아니다
  { name: "ox-guide", description: "소 사육 안내", body: pad("축산.", 5) }, // 이름에만 있다
  { name: "port-note", description: "포트 99 사용", body: pad("네트워크.", 5) },
  { name: "twice-note", description: "blitzt ZT 메모", body: pad("표기.", 5) }, // 같은 글자가 낱말 안에 먼저 나오고(blitzt) 떨어진 낱말로 뒤에 또 나온다
  { name: "twice-back", description: "VJ 메모 blockvj", body: pad("표기.", 5) }, // 반대 순서 — 떨어진 낱말이 먼저다
  { name: "slash-mark", description: "r\u0338 기호 표기", body: pad("표기.", 5) }, // 결합 부호가 붙은 r 은 낱말 R 이 아니다
  { name: "harbor-top", description: "Harbor 일정", body: "Harbor Harbor Harbor lantern lantern lantern" }, // «lantern» 은 본문에만 있다
  { name: "harbor-ui", description: "Harbor UI 초안", body: pad("Harbor.", 20) },
  { name: "nfd-trap", description: "note", body: "\u1106\u116E\u1100\u1175 ".repeat(8) }, // 본문에만 분해형 «무기» — 분해형으로 친 두 글자가 긴 낱말로 새면 이 행이 걸린다
  // 긴 낱말은 본문으로만, 짧은 낱말은 설명으로 걸리는 정답(FTS 5위) — 짧은 낱말만 걸린 더 최근 행에 밀리면 안 된다.
  ...Array.from({ length: 4 }, (_, i): Row => ({ name: `nova-${i}`, description: "supernova supernova supernova", body: "supernova" })),
  { name: "nova-real", description: "JF", body: "supernova" },
  { name: "nova-wrong", description: "JF", body: pad("별도.", 5) },
  { name: "deva-note", description: "\u0958\u0932 \u0928\u094B\u091F", body: pad("표기.", 5) }, // 친 글자는 둘인데 합성형(NFC)으로는 셋이 되는 낱말
  { name: "bug-tag", description: "버그 재현 절차", body: pad("절차.", 5) },
  { name: "star-sym", description: "별표 ★★★ 등급 표기", body: pad("표기.", 5) },
  // 감싼 긴 낱말 — 괄호까지 든 그램이 종전처럼 남아야 감싼 표기의 행이 앞선다.
  { name: "kanji-plain", description: "壱弐参 기록", body: pad("표기.", 5) },
  { name: "kanji-wrapped", description: "「壱弐参」 기록", body: pad("표기.", 5) },
  // 같은 긴 낱말을 가진 보관분 둘 — 명시 조회에서 보관분에 돌아가는 한 칸을 짧은 낱말이 가른다.
  { name: "old-ed-wx", description: "Editor WX 옛 초안", body: pad("옛 기록.", 10), archived: true },
  { name: "old-ed-wy", description: "Editor WY 옛 초안", body: pad("옛 기록.", 10), archived: true },
  // 보관분의 동률 — 본문으로 긴 낱말에 걸린 쪽이 더 최근인 쪽보다 앞이어야 한다.
  { name: "old-nova-real", description: "JF 옛 기록", body: "supernova", archived: true },
  { name: "old-nova-wrong", description: "JF 옛 기록", body: pad("별도.", 5), archived: true },
  // 보관분 한 칸 — 긴 낱말의 정답과 군말 짧은 낱말(we)만 걸린 더 최근 행. 군말 쪽이 그 칸을 차지하면 안 된다.
  { name: "old-sched", description: "scheduler notification phrasing zqxjvkw 옛 결정", body: pad("옛 기록.", 10), archived: true },
  { name: "old-zeph", description: "별도 옛 기록", body: "zqxjvkw", archived: true },
  { name: "old-we", description: "we KP 옛 메모", body: pad("옛 기록.", 10), archived: true },
  { name: "old-we-version", description: "we bumped the version 옛 메모", body: pad("옛 기록.", 10), archived: true }, // «notification» 과 그램 하나(ion)만 겹친다
  // 긴 낱말을 본문에만 가진 보관 정답과, 군말(to) + 그 긴 낱말의 그램 하나(ion)만 설명에 가진 더 최근 행.
  { name: "old-body-only", description: "옛 결정 기록 VQ", body: pad("xylocarpation 결정.", 10), archived: true },
  { name: "old-to-version", description: "moved to version 옛 메모", body: pad("옛 기록.", 10), archived: true },
  // FTS 는 걸리지만 겹침은 0 으로 세어지는 보관 정답(질의 «ΚΟΣ» 의 어말 시그마 ≠ 본문 «ΚΟΣΜΟΣ» 의 가운데 시그마).
  { name: "old-kosmos", description: "옛 우주 기록", body: "ΚΟΣΜΟΣ", archived: true },
  // 설명의 긴 낱말이 같은 보관분 둘(본문에는 없다) — 어느 쪽이 FTS 1위든 짧은 낱말이 걸린 쪽이 앞이다.
  { name: "old-pq-a", description: "quasarlog PA 옛 초안", body: pad("옛 기록.", 10), archived: true },
  { name: "old-pq-b", description: "quasarlog PB 옛 초안", body: pad("옛 기록.", 10), archived: true },
  { name: "old-ui", description: "UI 옛 배치안", body: pad("Editor 옛 기록.", 10), archived: true },
  { name: "old-reaper", description: "사신 무기 초안", body: pad("옛 기록.", 10), archived: true },
  // 가장 최근 12건 — 정답은 전부 «최근 10건» 밖에 있다. 설명에는 흔한 짧은 낱말(추가·we·on·to)이, 본문에는 긴 낱말이 지나가듯 들어 있다
  // (실제 기억 더미에서 흔한 모양 — 이런 행이 긴 낱말의 FTS 줄을 밀어내면 안 된다).
  ...Array.from({ length: 12 }, (_, i): Row => ({ name: `recent-${i}`, description: `회의록 ${i}번 추가로 정리 we agreed on hold to wait`, body: pad("회의록. 별빛순찰대 Editor scheduler 대시보드 얘기가 잠깐 나왔다.", 10) })),
];
const T0 = 1_700_000_000_000;
rows.forEach((r, i) => {
  addMemory({ type: "project", name: r.name, description: r.description, body: r.body });
  db.prepare(`UPDATE memories SET created_at = ?, updated_at = ?, archived_at = ? WHERE name = ?`).run(
    T0 + i * 1000,
    T0 + i * 1000,
    r.archived === true ? T0 + i * 1000 : null,
    r.name,
  );
});

const names = (q: string, limit = 5, includeArchived = false): string[] =>
  searchMemories(q, limit, includeArchived ? { includeArchived: true } : undefined).map((m) => m.name);
const before = (got: string[], a: string, b: string): boolean => got.includes(a) && (!got.includes(b) || got.indexOf(a) < got.indexOf(b));
const out: Assertion[] = [];
const expectTop = (label: string, q: string, first: string, notAbove: string[] = [], absent: string[] = []): void => {
  const got = names(q);
  out.push(
    assert(
      label,
      got[0] === first && notAbove.every((x) => before(got, first, x)) && absent.every((x) => !got.includes(x)),
      `«${q}» → ${got.join(", ") || "(없음)"}`,
    ),
  );
};
// 긴 낱말이 섞인 질의 — 짧은 낱말의 정답이 맨 앞, 그 뒤는 종전 FTS 줄 순서 그대로(맨 끝 한 행만 나간다).
const expectMixed = (label: string, q: string, longPart: string, want: string, absent: string[] = []): void => {
  const got = names(q);
  const old = names(longPart);
  out.push(
    assert(
      label,
      old.length === 5 && !old.includes(want) && got[0] === want && JSON.stringify(got.slice(1)) === JSON.stringify(old.slice(0, 4)) && absent.every((x) => !got.includes(x)),
      `«${q}» → ${got.join(", ") || "(없음)"} · 긴 낱말만 → ${old.join(", ")}`,
    ),
  );
};

// ── 전제 — 긴 낱말만으로는 정답이 상위 5 밖이다(이게 깨지면 아래 혼합 단언이 아무것도 못 잰다) ──
const longOnly = [names("별빛순찰대"), names("Editor")];
out.push(
  assert(
    "전제: 긴 낱말만으로는 정답(0·1번)이 상위 5 밖이다",
    !longOnly[0]!.some((n) => n === "patrol-0" || n === "patrol-1") && !longOnly[1]!.some((n) => n === "editor-0" || n === "editor-1"),
    longOnly.map((g) => g.join(",")).join(" | "),
  ),
);

// ── ① 짧은 낱말만 ────────────────────────────────────────────────────────
const reaper = names("사신");
out.push(
  assert(
    "★두 글자 단독 «사신» — 조사가 붙은 설명(«사신의»)과 분해형으로 저장된 설명까지 찾는다",
    ["reaper-weapon", "reaper-voice", "reaper-nfd"].every((n) => reaper.includes(n)) && !reaper.includes("old-reaper"),
    reaper.join(", "),
  ),
);
expectTop("★«사신 무기» — 두 낱말이 다 걸린 기억이 한 낱말만 걸린 것보다 앞이다", "사신 무기", "reaper-weapon", ["reaper-voice", "knight-weapon", "patrol-0"], ["old-reaper"]);
out.push(assert("«C#» 은 C# 만 찾는다(C++·C 가 섞이지 않는다)", JSON.stringify(names("C#")) === `["csharp-style"]`, names("C#").join(", ")));
out.push(assert("«C++» 은 C++ 만 찾는다(C#·C 가 섞이지 않는다)", JSON.stringify(names("C++")) === `["cpp-flags"]`, names("C++").join(", ")));
out.push(assert("감싼 괄호·문장부호는 벗긴다 — «(C#)»", JSON.stringify(names("(C#)")) === `["csharp-style"]`, names("(C#)").join(", ")));
out.push(
  assert(
    "«C++, C#?» — 둘 다 찾고 C 는 안 섞인다",
    JSON.stringify(names("C++, C#?").slice().sort()) === `["cpp-flags","csharp-style"]`,
    names("C++, C#?").join(", "),
  ),
);
out.push(assert("★한 글자 «R» — 낱말로 떨어진 R 만 찾는다(render·report 의 r 에 안 걸린다)", JSON.stringify(names("R", 10)) === `["r-lang"]`, names("R").join(", ")));
out.push(assert("★한 글자 «剣» — 낱말로 떨어진 것만(«剣士» 에 안 걸린다)", JSON.stringify(names("剣")) === `["sword"]`, names("剣").join(", ")));
const ui = names("UI", 10);
out.push(
  assert(
    "★두 글자 라틴 «UI» — 낱말 경계에서만 걸린다(build·guide·quick 안의 ui 는 아니다 · 하이픈 뒤는 경계다)",
    ["editor-0", "ar-ui", "panel-ui-hyphen"].every((n) => ui.includes(n)) && !ui.includes("editor-build") && !ui.includes("old-ui") && !ui.includes("bracket-only"),
    ui.join(", "),
  ),
);
out.push(
  assert(
    "같은 글자가 낱말 안에도 들어 있을 때 떨어진 낱말 쪽을 찾는다(앞뒤 어느 쪽이든) — «ZT»(blitzt ZT)·«VJ»(VJ … blockvj)",
    JSON.stringify(names("ZT", 10)) === `["twice-note"]` && JSON.stringify(names("VJ", 10)) === `["twice-back"]`,
    `${names("ZT", 10).join(", ") || "(없음)"} | ${names("VJ", 10).join(", ") || "(없음)"}`,
  ),
);
out.push(assert("띄어 쓰지 않는 표기 «用户» — 붙여 쓴 설명 안에서 찾는다", JSON.stringify(names("用户")) === `["zh-user"]`, names("用户").join(", ")));
out.push(assert("«武器 設定» — 붙여 쓴 «星の武器設定» 을 찾는다", names("武器 設定")[0] === "ja-weapon", names("武器 設定").join(", ")));
out.push(assert("대소문자를 가리지 않는다 — «ui» = «UI», «c#» = «C#»", JSON.stringify(names("ui", 10)) === JSON.stringify(ui) && JSON.stringify(names("c#")) === `["csharp-style"]`, `${names("ui", 10).join(", ")} | ${names("c#").join(", ")}`));
const nfdQuery = names("\u1109\u1161\u1109\u1175\u11AB");
out.push(assert("분해형으로 친 질의도 합성형으로 저장된 설명을 찾는다 — 분해형 «사신»", ["reaper-weapon", "reaper-voice", "reaper-nfd"].every((n) => nfdQuery.includes(n)), nfdQuery.join(", ")));
out.push(assert("중복 낱말은 한 번만 센다 — «UI UI UI» = «UI»", JSON.stringify(names("UI UI UI", 10)) === JSON.stringify(ui), names("UI UI UI", 10).join(", ")));

// ── ② 긴 낱말 + 짧은 낱말 ────────────────────────────────────────────────
expectMixed("★★«별빛순찰대 무기» — 상위 5 밖에 있던 정답이 맨 앞에 든다(종전 FTS 1~4위는 순서 그대로 뒤따른다)", "별빛순찰대 무기", "별빛순찰대", "patrol-0");
expectMixed("★★«별빛순찰대 방패» — 같은 긴 낱말에서 짧은 낱말이 가른다", "별빛순찰대 방패", "별빛순찰대", "patrol-1");
expectMixed("★★«Editor UI» — UI 쪽 정답이 든다(보관분은 아니다)", "Editor UI", "Editor", "editor-0", ["old-ui"]);
expectMixed("★★«Editor AI» — AI 쪽 정답이 든다", "Editor AI", "Editor", "editor-1");
expectMixed("흔한 짧은 낱말이 드문 낱말을 묻지 않는다 — «별빛순찰대 무기 설정»(«설정» 은 묶음 전부에 있다)", "별빛순찰대 무기 설정", "별빛순찰대", "patrol-0");
expectMixed("긴 낱말을 함께 가진 행이 짧은 낱말만 가진 행보다 먼저다 — «Editor preferences UI»(prefs-ui·harbor-ui 가 더 최근이다)", "Editor preferences UI", "Editor preferences", "editor-0");
const arAi = names("ذكاء AI");
const arUi = names("ذكاء UI");
out.push(
  assert(
    "★문자 체계 혼용 «ذكاء AI»·«ذكاء UI» — 같은 긴 낱말을 가진 두 행의 순서를 짧은 낱말이 가른다(긴 낱말만으로는 한 가지 순서다)",
    JSON.stringify(arAi.slice(0, 2)) === `["ar-ai","ar-ui"]` && JSON.stringify(arUi.slice(0, 2)) === `["ar-ui","ar-ai"]` && names("ذكاء").length === 2,
    `${arAi.join(", ")} | ${arUi.join(", ")}`,
  ),
);
expectTop("★드문 낱말이 걸린 기억이 흔한 낱말만 걸린 기억보다 앞이다 — «무기 추가»(«추가» 는 더 최근인 12건에 있다)", "무기 추가", "knight-weapon", ["recent-11"]);
const rare = names("we on to C#");
const rare2 = names("무기 we on to 추가");
out.push(
  assert(
    "★흔한 낱말 여럿이 드문 낱말 하나를 이기지 못한다 — «we on to C#» 의 1위는 C#, «무기 we on to 추가» 의 1위는 무기",
    rare[0] === "csharp-style" && rare.length === 5 && rare2[0] === "knight-weapon",
    `${rare.join(", ")} | ${rare2.join(", ")}`,
  ),
);
const mixedAll = names("별빛순찰대 무기 설정", 20);
out.push(
  assert(
    "한 기억은 한 번만 싣는다 — «별빛순찰대 무기 설정» 한도 20",
    mixedAll.length === 20 && new Set(mixedAll).size === 20 && mixedAll[0] === "patrol-0",
    mixedAll.join(", "),
  ),
);
out.push(
  assert(
    "짧은 낱말이 아무 데도 안 걸리면 종전 FTS 결과 그대로다 — «별빛순찰대 ZQ» = «별빛순찰대»",
    JSON.stringify(names("별빛순찰대 ZQ")) === JSON.stringify(names("별빛순찰대")) && names("별빛순찰대").length === 5,
    names("별빛순찰대 ZQ").join(", "),
  ),
);
out.push(
  assert(
    "긴 낱말이 아무 데도 안 걸리면 짧은 낱말의 결과 그대로다 — «qzxvwk UI» = «UI»",
    JSON.stringify(names("qzxvwk UI", 10)) === JSON.stringify(names("UI", 10)) && names("UI", 10).length > 3,
    names("qzxvwk UI", 10).join(", "),
  ),
);

// 종전 FTS 줄 보존 — 짧은 낱말이 흔하든 드물든, 몇 개든 종전 줄에서 나가는 것은 맨 끝 한 행뿐이다(1위부터 끝에서 둘째까지 전부 남는다).
const keeps = (q: string, longPart: string, limit = 5): boolean => {
  const got = names(q, limit);
  const old = names(longPart, limit);
  return old.length === limit && got.length === limit && new Set(got).size === limit && old.slice(0, limit - 1).every((n) => got.includes(n));
};
const SCHED_Q = "what did we agree on scheduler notification phrasing";
const SCHED_LONG = "what did agree scheduler notification phrasing";
out.push(
  assert(
    "★흔한 짧은 낱말(we·on·추가·is·in)이 FTS 줄을 밀어내지 않는다 — 본문에 긴 낱말이 든 최근 기억이 있어도 FTS 1~4위가 남는다",
    names(SCHED_LONG)[3] === "sched-phrasing" && keeps(SCHED_Q, SCHED_LONG) && keeps("별빛순찰대 설정 추가", "별빛순찰대") && keeps("대시보드 위젯 배치 추가", "대시보드 위젯 배치") &&
      names("대시보드 위젯 배치 추가")[0] === "widget-layout" && keeps("is the Editor keymap in use", "the Editor keymap use") && keeps("나왔다 UI", "나왔다"),
    `${names(SCHED_Q).join(", ")} · 긴 낱말만 → ${names(SCHED_LONG).join(", ")}`,
  ),
);
// 고르는 두 행이 서로 다를 때(흔한 낱말 쪽 한 행 + 드문 낱말 쪽 한 행)도 줄 밖에서 드는 것은 한 행이다(한도 6 — 줄 안의 고른 행은 5위다).
const twoPicks: [string, string, string[]][] = [
  [`${SCHED_Q} for C#`, `${SCHED_LONG} for`, ["csharp-style"]],
  [`${SCHED_Q} 99`, SCHED_LONG, ["port-note"]],
  [`${SCHED_Q} for C# 99 OX`, `${SCHED_LONG} for`, ["csharp-style", "port-note", "ox-guide"]],
];
const twoPicksBad = twoPicks.filter(([q, l, enters]) => {
  const fresh = names(q, 6).filter((n) => !names(l, 6).includes(n));
  return names(l, 6)[3] !== "sched-phrasing" || names(l, 6)[4] !== "recent-0" || !keeps(q, l, 6) || fresh.length !== 1 || !enters.includes(fresh[0]!) ||
    JSON.stringify(names(q, 6).slice(0, 2).sort()) !== JSON.stringify([fresh[0]!, "recent-0"].sort());
});
out.push(
  assert(
    "★짧은 낱말이 여럿이어도 줄 밖에서 드는 것은 한 행이다 — 흔한 낱말(we·on)과 드문 낱말(C#·99·OX)이 함께 있어도 FTS 1~5위가 남는다(한도 6)",
    twoPicksBad.length === 0,
    twoPicksBad.length === 0 ? twoPicks.map(([q]) => names(q, 6).join(", ")).join(" | ") : twoPicksBad.map(([q, l]) => `«${q}» → ${names(q, 6).join(", ")} · 긴 낱말만 → ${names(l, 6).join(", ")}`).join(" | "),
  ),
);
// 고른 행이 FTS 줄의 끝 행이면 다른 고른 행(줄 밖)을 들이지 않는다 — 들이면 끝 행(정답일 수 있다)이 나간다.
const lastBad = twoPicks.filter(([q, l]) => {
  const got = names(q);
  const old = names(l);
  return old[4] !== "recent-0" || got[0] !== "recent-0" || JSON.stringify(got.slice(1)) !== JSON.stringify(old.slice(0, 4));
});
const lastLimits = [4, 5, 6, 20].filter((n) => !names("별빛순찰대 무기 OK", n).includes("patrol-0") || !names("Editor UI OK", n).includes("editor-0"));
out.push(
  assert(
    "★고른 행이 FTS 줄의 끝 행이면 줄 밖의 다른 고른 행 때문에 나가지 않는다 — 한도 5 의 «… phrasing for C#» 는 종전 줄 그대로, «별빛순찰대 무기 OK»·«Editor UI OK» 는 한도 4·5·6·20 에서 정답이 남는다",
    lastBad.length === 0 && lastLimits.length === 0,
    `${twoPicks.map(([q]) => names(q).join(", ")).join(" | ")} · 정답이 빠진 한도: ${lastLimits.join(",") || "없음"}`,
  ),
);
const filler = names("scheduler notification C#");
const patrolSharp = names("별빛순찰대 C#");
out.push(
  assert(
    "★긴 낱말이 군말이고 짧은 낱말이 본론이어도 정답이 맨 앞에 든다 — «scheduler notification C#»·«별빛순찰대 C#»",
    filler[0] === "csharp-style" && keeps("scheduler notification C#", "scheduler notification") && patrolSharp[0] === "csharp-style" && keeps("별빛순찰대 C#", "별빛순찰대"),
    `${filler.join(", ")} | ${patrolSharp.join(", ")}`,
  ),
);
const one: [string, string][] = [[SCHED_Q, SCHED_LONG], ["Editor UI", "Editor"], ["별빛순찰대 추가", "별빛순찰대"], ["scheduler notification C#", "scheduler notification"]];
const oneBad = one.filter(([q, l]) => names(l, 1).length !== 1 || JSON.stringify(names(q, 1)) !== JSON.stringify(names(l, 1)));
out.push(
  assert(
    "★한도 1 — 긴 낱말이 걸리면 FTS 1위 그대로다(줄에 1위뿐이면 밖에서 들이지 않는다 · 짧은 낱말뿐이면 그 정답)",
    oneBad.length === 0 && JSON.stringify(names("C#", 1)) === `["csharp-style"]`,
    oneBad.length === 0 ? "전부 FTS 1위" : oneBad.map(([q]) => `«${q}» → ${names(q, 1).join(",")}`).join(" | "),
  ),
);
const two = names("Editor UI", 2);
out.push(assert("한도 2 — 짧은 낱말의 정답 다음이 FTS 1위다 — «Editor UI»", JSON.stringify(two) === JSON.stringify(["editor-0", names("Editor", 1)[0]]), two.join(", ")));
const moved = names("scheduler notification phrasing OK");
const movedOld = names("scheduler notification phrasing");
out.push(
  assert(
    "정답이 이미 FTS 줄에 있으면 맨 앞으로 옮기기만 한다(나가는 행이 없고 다른 행의 순서는 그대로) — «scheduler notification phrasing OK»",
    movedOld.indexOf("sched-phrasing") >= 2 && moved[0] === "sched-phrasing" &&
      JSON.stringify(moved.slice(1)) === JSON.stringify(movedOld.filter((n) => n !== "sched-phrasing")),
    `${moved.join(", ")} · 긴 낱말만 → ${movedOld.join(", ")}`,
  ),
);
const harbor = names("Harbor lantern UI");
out.push(
  assert(
    "정답이 이미 맨 앞이면 아무것도 안 바뀐다 — «Harbor 일정» = «Harbor» · 2번 칸에 있던 정답은 맨 앞으로 옮기기만 한다 — «Harbor lantern UI»",
    names("Harbor")[0] === "harbor-top" && JSON.stringify(names("Harbor 일정")) === JSON.stringify(names("Harbor")) &&
      names("Harbor lantern")[1] === "harbor-ui" && harbor[0] === "harbor-ui" && JSON.stringify(harbor.slice(1)) === JSON.stringify(names("Harbor lantern").filter((n) => n !== "harbor-ui")),
    harbor.join(", "),
  ),
);
const dup = names("scheduler agreed on", 20);
out.push(
  assert(
    "FTS 줄에 이미 든 행을 남는 칸에 또 싣지 않는다 — «scheduler agreed on» 한도 20",
    new Set(dup).size === dup.length && dup.includes("recent-11") && dup.includes("sched-a"),
    dup.join(", "),
  ),
);
out.push(
  assert(
    "되풀이한 낱말은 결과를 바꾸지 않는다 — «Editor UI AI»·«무기 추가»·«OX 99»(같은 희소함의 두 낱말 중 하나만 되풀이)",
    JSON.stringify(names("Editor UI AI", 10)) === JSON.stringify(names("Editor UI UI UI AI", 10)) &&
      JSON.stringify(names("무기 추가", 10)) === JSON.stringify(names("무기 추가 추가 추가", 10)) &&
      JSON.stringify(names("OX 99", 10)) === `["port-note","ox-guide"]` && JSON.stringify(names("OX OX 99", 10)) === `["port-note","ox-guide"]`,
    `${names("Editor UI UI UI AI", 10).join(",")} | ${names("OX OX 99", 10).join(",")}`,
  ),
);
const junk = [names("별빛순찰대 무기 OK"), names("별빛순찰대 무기 99"), names("Editor UI 일정")];
out.push(
  assert(
    "★우연히 드문 군말(«OK»·«99»·«일정»)이 붙어도 긴 낱말을 함께 가진 정답이 맨 앞이다(줄 밖에서 드는 것은 그 한 행 · 군말 쪽 행은 들지 않는다 · FTS 1~4위는 남는다)",
    junk[0]![0] === "patrol-0" && !junk[0]!.includes("sched-phrasing") && junk[1]![0] === "patrol-0" && !junk[1]!.includes("port-note") && junk[2]![0] === "editor-0" && !junk[2]!.includes("harbor-top") &&
      JSON.stringify(junk[0]!.slice(1)) === JSON.stringify(names("별빛순찰대").slice(0, 4)) && JSON.stringify(junk[2]!.slice(1)) === JSON.stringify(names("Editor").slice(0, 4)),
    junk.map((g) => g.join(", ")).join(" | "),
  ),
);
const twoTopics = names("별빛순찰대 설정 C#");
out.push(
  assert(
    "긴 낱말을 가진 행에 흔한 짧은 낱말이 걸려도 드문 짧은 낱말의 정답이 든다(종전 줄에서 나가는 것은 끝 행뿐) — «별빛순찰대 설정 C#»",
    twoTopics[1] === "csharp-style" && JSON.stringify(twoTopics.filter((n) => n !== "csharp-style")) === JSON.stringify(names("별빛순찰대").slice(0, 4)),
    twoTopics.join(", "),
  ),
);
const nova = names("supernova JF");
out.push(
  assert(
    "★본문으로 긴 낱말에 걸린 정답이 짧은 낱말만 걸린 더 최근 행에 밀리지 않는다(FTS 줄 밖이어도 · 한도와 무관) — «supernova JF» 한도 5·4·20",
    names("supernova")[4] === "nova-real" && nova[0] === "nova-real" && JSON.stringify(nova.slice(1)) === JSON.stringify(names("supernova").slice(0, 4)) && !nova.includes("nova-wrong") &&
      names("supernova JF", 4)[0] === "nova-real" && !names("supernova JF", 4).includes("nova-wrong") && names("supernova JF", 20)[0] === "nova-real",
    `${nova.join(", ")} · 긴 낱말만 → ${names("supernova").join(", ")}`,
  ),
);
const novaArch = names("supernova JF", 5, true);
out.push(
  assert(
    "보관분의 동률도 긴 낱말의 FTS 순서가 가른다 — «supernova JF» 명시 조회의 보관 한 칸은 본문에 긴 낱말이 든 쪽이다",
    novaArch.length === 5 && novaArch[0] === "nova-real" && novaArch[4] === "old-nova-real" && !novaArch.includes("old-nova-wrong"),
    novaArch.join(", "),
  ),
);
const harborOnly = names("Harbor", 10);
const harborFill = names("Harbor UI", 10);
out.push(
  assert(
    "FTS 줄이 한도보다 짧으면 남는 칸을 짧은 낱말의 행이 채운다(FTS 줄은 전부 남는다) — «Harbor UI» 한도 10",
    harborOnly.length < 10 && harborFill.length > harborOnly.length && new Set(harborFill).size === harborFill.length &&
      harborOnly.every((n) => harborFill.includes(n)) && harborFill.filter((n) => !harborOnly.includes(n)).every((n) => names("UI", 20).includes(n)),
    `${harborFill.join(", ")} · 긴 낱말만 → ${harborOnly.join(", ")}`,
  ),
);
const cap15 = Array.from({ length: 15 }, (_, i) => `q${String.fromCharCode(97 + i)}`).join(" ");
out.push(
  assert(
    "짧은 낱말은 서로 다른 16개까지 본다(대소문자만 다른 것은 같은 낱말) — 16번째는 찾고 17번째는 안 본다 · «OX ox 99» = «OX 99»",
    JSON.stringify(names(`${cap15} OX`)) === `["ox-guide"]` && JSON.stringify(names(`${cap15} QA qb OX`)) === `["ox-guide"]` && names(`${cap15} qp OX`).length === 0 &&
      JSON.stringify(names("OX ox 99", 10)) === `["port-note","ox-guide"]`,
    `${names(`${cap15} OX`).join(",")} | ${names(`${cap15} qp OX`).join(",") || "(없음)"} | ${names("OX ox 99", 10).join(",")}`,
  ),
);
const NFD_WEAPON = "\u1106\u116E\u1100\u1175";
out.push(
  assert(
    "분해형으로 친 두 글자가 긴 낱말 경로로 새지 않는다 — 분해형 «무기» = «무기»(본문에만 분해형이 든 행은 아니다)",
    JSON.stringify(names(NFD_WEAPON, 10)) === JSON.stringify(names("무기", 10)) && names("무기", 10).length === 3 && !names(NFD_WEAPON, 10).includes("nfd-trap"),
    names(NFD_WEAPON, 10).join(", "),
  ),
);
const bigInputs: [string, string][] = [
  ["낱말 15만 개", `${"abc+".repeat(150_000)}Editor`],
  ["+ 로 이은 한 글자 4만 개", `${"a+".repeat(40_000)}a`],
  ["# 로 이은 두 글자 3만 5천 개", `${"aa#".repeat(35_000)}aa`],
  ["낱말 가운데 문장부호 4만 개", `editor${"。".repeat(40_000)}app`],
];
const bigBad: string[] = [];
for (const [label, q] of bigInputs) {
  const t0 = Date.now();
  try {
    names(q, 1);
    if (Date.now() - t0 > 5000) bigBad.push(`${label}: ${Date.now() - t0}ms`);
  } catch (e) {
    bigBad.push(`${label}: ${(e instanceof Error ? e.message : String(e)).slice(0, 80)}`);
  }
}
out.push(assert("아주 긴 질의에도 예외가 없고 오래 걸리지 않는다(각 5초 안)", bigBad.length === 0, bigBad.join(" | ") || "전부 정상"));

const edges: [string, string, string][] = [["OX", "ox-guide", "이름만"], ["99", "port-note", "숫자"], ["#버그", "bug-tag", "앞의 #"], ["\u0958\u0932", "deva-note", "NFC 로 길어지는 두 글자"]];
const edgeBad = edges.filter(([q, want]) => JSON.stringify(names(q, 10)) !== JSON.stringify([want]));
out.push(
  assert(
    "이름에만 든 낱말·숫자 낱말·앞에 # 이 붙은 낱말·합성형으로 길어지는 두 글자를 찾는다(본문에만 든 행은 아니다) — «OX»·«99»·«#버그»",
    edgeBad.length === 0,
    edgeBad.length === 0 ? "전부 한 건씩" : edgeBad.map(([q]) => `«${q}» → ${names(q, 10).join(",") || "(없음)"}`).join(" | "),
  ),
);
out.push(
  assert(
    "감싼 표기가 본문에만 든 행이 정답을 앞서지 않는다 — «「UI」» = «UI» (한도 1·10)",
    JSON.stringify(names("「UI」", 1)) === JSON.stringify(names("UI", 1)) && JSON.stringify(names("「UI」", 10)) === JSON.stringify(names("UI", 10)) && !names("「UI」", 10).includes("bracket-only"),
    `${names("「UI」", 10).join(", ")}`,
  ),
);
const sepCases: [string, string][] = [["Editor/UI", "Editor UI"], ["Editor-AI", "Editor AI"], ["Editor,UI", "Editor UI"], ["사신,무기", "사신 무기"], ["사신/무기", "사신 무기"], ["UI/AI", "UI AI"], ["「UI」", "UI"], ["“UI”", "UI"], ["C#,C++", "C# C++"]];
const sepBad = sepCases.filter(([a, b]) => names(a, 10).length === 0 || JSON.stringify(names(a, 10)) !== JSON.stringify(names(b, 10)));
out.push(
  assert(
    "★구분자로 붙여 쓴 낱말도 띄어 쓴 것과 같다 — «Editor/UI»·«사신,무기»·«「UI」»·«C#,C++»",
    sepBad.length === 0 && names("Editor/UI")[0] === "editor-0" && names("Editor-AI")[0] === "editor-1",
    sepBad.length === 0 ? "전부 같음" : sepBad.map(([a, b]) => `«${a}» → ${names(a, 10).join(",") || "(없음)"} ≠ «${b}» → ${names(b, 10).join(",")}`).join(" | "),
  ),
);
const mixedArch = names("Editor UI", 10, true);
out.push(
  assert(
    "혼합 질의 + 보관 포함 — 살아 있는 정답이 맨 앞에 남고 보관분은 맨 끝에 나온다",
    mixedArch.length === 10 && mixedArch[0] === "editor-0" && mixedArch[9] === "old-ui" && JSON.stringify(mixedArch.slice(0, 9)) === JSON.stringify(names("Editor UI", 10).slice(0, 9)),
    mixedArch.join(", "),
  ),
);
const archWx = names("Editor WX", 8, true);
const archWy = names("Editor WY", 8, true);
out.push(
  assert(
    "★같은 긴 낱말을 가진 보관분이 둘일 때 보관분에 돌아가는 한 칸을 짧은 낱말이 가른다 — «Editor WX»·«Editor WY» 명시 조회(한도 8)",
    archWx.length === 8 && archWx[7] === "old-ed-wx" && !archWx.includes("old-ed-wy") && archWy[7] === "old-ed-wy" && !archWy.includes("old-ed-wx") &&
      !names("Editor WX", 8).includes("old-ed-wx") && JSON.stringify(names("Editor WX", 8)) === JSON.stringify(names("Editor", 8)),
    `${archWx.join(", ")} | ${archWy.join(", ")}`,
  ),
);
const archJunk = names(SCHED_Q, 8, true);
out.push(
  assert(
    "★보관분의 한 칸을 군말 짧은 낱말로 걸린 행(긴 낱말이 없거나 그램 하나만 우연히 겹친 것)이 차지하지 않는다 — «… scheduler notification phrasing» 에 we 가 있어도 그 칸은 긴 낱말의 정답이다",
    archJunk.length === 8 && archJunk[7] === "old-sched" && !archJunk.includes("old-we") && !archJunk.includes("old-we-version") && names(SCHED_LONG, 8, true)[7] === "old-sched" &&
      ["old-we", "old-we-version"].every((n) => names("we", 30, true).includes(n)) &&
      names("xylocarpation to", 8, true)[7] === "old-body-only" && names("xylocarpation", 8, true)[7] === "old-body-only" && names("to", 40, true).includes("old-to-version") &&
      names("xylocarpation to VQ", 8, true)[7] === "old-body-only" &&
      names("ΚΟΣ to", 8, true)[7] === "old-kosmos" && JSON.stringify(names("ΚΟΣ", 8, true)) === `["old-kosmos"]` &&
      JSON.stringify(names("zqxjvkw KP", 5, true)) === `["old-zeph","old-we","old-sched"]` && JSON.stringify(names("zqxjvkw", 5, true)) === `["old-zeph","old-sched"]`,
    `${archJunk.join(", ")} | ${names("zqxjvkw KP", 5, true).join(", ")}`,
  ),
);
const pqOld = (q: string): string[] => names(q, 30, true).filter((n) => n.startsWith("old-"));
const pqLong = pqOld("quasarlog");
const pqKp = pqOld("quasarlog 초안 KP"); // FTS 1위도 고른 행이다 — 짧은 낱말만 걸린 고른 행(old-we)은 그 바로 뒤다
const pq = (q: string): string => names(q, 8, true).filter((n) => n.startsWith("old-pq")).join(",");
out.push(
  assert(
    "보관분에서 이름·설명의 긴 낱말이 FTS 1위와 같은 만큼 걸린 고른 행은 1위 앞에 선다 — «quasarlog PA»·«quasarlog PB»",
    pq("quasarlog PA") === "old-pq-a,old-pq-b" && pq("quasarlog PB") === "old-pq-b,old-pq-a" &&
      JSON.stringify(pqKp.slice(0, 3)) === JSON.stringify([pqLong[0], "old-we", pqLong[1]]) && pqLong.length === 2,
    `${pq("quasarlog PA")} | ${pq("quasarlog PB")} | ${pqKp.join(",")} · 긴 낱말만 → ${pqLong.join(",")}`,
  ),
);

// ── ③ 종전 경로 보존 ─────────────────────────────────────────────────────
const direct = (q: string): string[] =>
  (
    db
      .prepare(
        `SELECT m.name FROM memories_fts f JOIN memories m ON m.id = f.rowid
         WHERE memories_fts MATCH ? AND m.archived_at IS NULL ORDER BY bm25(memories_fts) LIMIT 5`,
      )
      .all(q) as { name: string }[]
  ).map((r) => r.name);
const longCases: [string, string][] = [
  ["별빛순찰대", `"별빛순" OR "빛순찰" OR "순찰대"`],
  ["Editor preferences", `"Edi" OR "dit" OR "ito" OR "tor" OR "pre" OR "ref" OR "efe" OR "fer" OR "ere" OR "ren" OR "enc" OR "nce" OR "ces"`],
];
out.push(
  assert(
    "★긴 낱말뿐인 질의는 종전 FTS 순서 그대로다",
    longCases.every(([q, expr]) => JSON.stringify(names(q)) === JSON.stringify(direct(expr)) && names(q).length === 5),
    longCases.map(([q]) => `«${q}» → ${names(q).join(",")}`).join(" | "),
  ),
);
out.push(
  assert(
    "세 글자 이상 이어진 기호는 종전대로 글자 그대로 찾는다(바꾸지 않았다) — «★★★»",
    JSON.stringify(names("★★★")) === JSON.stringify(direct(`"★★★"`)) && JSON.stringify(names("★★★")) === `["star-sym"]`,
    names("★★★").join(", ") || "(없음)",
  ),
);
const wrappedLong = names("「壱弐参」");
out.push(
  assert(
    "★감싼 긴 낱말은 종전 그램 그대로다(괄호까지 든 그램이 남는다) — «「壱弐参」» 은 감싼 표기의 행이 앞이고, «「UI」» 처럼 짧은 낱말로 바뀌지 않는다",
    JSON.stringify(wrappedLong) === JSON.stringify(direct(`"「壱弐" OR "壱弐参" OR "弐参」"`)) && JSON.stringify(wrappedLong) === `["kanji-wrapped","kanji-plain"]` &&
      JSON.stringify(names("壱弐参").slice().sort()) === `["kanji-plain","kanji-wrapped"]`,
    wrappedLong.join(", ") || "(없음)",
  ),
);
out.push(assert("붙여 쓴 긴 문자열은 종전 경로로 찾는다 — «星の武器»", JSON.stringify(names("星の武器")) === `["ja-weapon"]`, names("星の武器").join(", ")));
out.push(assert("★보충 평면 글자가 든 낱말이 잘리지 않는다 — «𠮷野家»", JSON.stringify(names("\u{20BB7}野家")) === `["yoshinoya"]`, names("\u{20BB7}野家").join(", ")));

// ── ④ 가장자리 — 빈·기호·없는 낱말은 빈 결과(억지로 채우지 않는다) ─────────
const empties = ["", "   ", "!!! ?? …", "# + ++", "ZQ", "qzxv 없는말", "\u{1F525}"];
const filled = empties.filter((q) => names(q).length > 0);
out.push(assert("빈 입력·기호뿐·없는 낱말은 빈 결과다", filled.length === 0, filled.length === 0 ? "전부 0건" : filled.map((q) => `«${q}» → ${names(q).join(",")}`).join(" | ")));
const lim = names("설정", 3);
out.push(assert("한도를 지키고 중복이 없다 — «설정» 한도 3", lim.length === 3 && new Set(lim).size === 3, lim.join(", ")));

// ── ⑤ 보관 — 자동 검색은 빼고, 명시 조회는 살아 있는 것을 밀지 않고 보여 준다 ──
const liveUi = names("UI", 10);
const optUi = names("UI", 10, true);
out.push(
  assert(
    "★보관한 기억: 기본 검색엔 안 나오고(짧은 낱말·혼합 모두), 명시 조회엔 살아 있는 것 뒤에 나온다",
    !liveUi.includes("old-ui") && !names("Editor UI", 10).includes("old-ui") &&
      optUi.includes("old-ui") && liveUi.every((n) => optUi.includes(n)) && optUi.indexOf("old-ui") >= liveUi.length &&
      names("사신 무기", 10, true).includes("old-reaper"),
    `기본 ${liveUi.join(",")} | 명시 ${optUi.join(",")}`,
  ),
);

// ── ⑥ 실제 입력 조립 — 최근 10건 밖의 정답이 매 턴 컨텍스트 앞 5건에 든다 ──────
const recent10 = new Set((db.prepare(`SELECT name FROM memories WHERE archived_at IS NULL ORDER BY updated_at DESC LIMIT 10`).all() as { name: string }[]).map((r) => r.name));
const ctxCases: [string, string][] = [["사신 무기", "reaper-weapon"], ["별빛순찰대 방패", "patrol-1"], ["Editor UI", "editor-0"], ["C#", "csharp-style"]];
const ctxGot = ctxCases.map(([q, want]) => {
  const ctx = retrieveContext("cli", "probe", q);
  const top5 = ctx.memories.slice(0, 5).map((m) => m.name);
  return { q, want, top5, outsideRecent: !recent10.has(want), inSnippet: formatMemorySnippet(ctx).includes(`[${want}]`), archived: ctx.memories.some((m) => m.name.startsWith("old-")) };
});
out.push(
  assert(
    "★★매 턴 컨텍스트: 최근 10건 밖의 정답이 앞 2건 안에 들고 조립된 글에 실린다(보관분은 안 실린다)",
    ctxGot.every((c) => c.outsideRecent && c.top5.indexOf(c.want) >= 0 && c.top5.indexOf(c.want) <= 1 && c.inSnippet && !c.archived),
    ctxGot.map((c) => `«${c.q}» → ${c.top5.join(",")}${c.inSnippet ? "" : " (조립 글에 없음)"}`).join(" | "),
  ),
);

// ── ⑦ 검색은 읽기만 한다 — 저장 원문·색인 그대로 ────────────────────────────
const stat = (): string => JSON.stringify(db.prepare(`SELECT COUNT(*) n, SUM(access_count) a, MAX(updated_at) u, SUM(length(description)) d FROM memories`).get());
const s0 = stat();
for (const q of ["사신", "Editor UI", "C#", "R", "별빛순찰대 무기"]) searchMemories(q, 5, { includeArchived: true });
let ftsOk = true;
try {
  db.exec(`INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')`);
} catch {
  ftsOk = false;
}
out.push(
  assert(
    "검색 뒤에도 저장 원문(분해형 그대로)·행·색인이 그대로다",
    stat() === s0 && peekMemory("reaper-nfd")?.description === NFD_REAPER && ftsOk,
    `행 통계 ${stat() === s0 ? "동일" : "변함"} · 분해형 원문 ${peekMemory("reaper-nfd")?.description === NFD_REAPER ? "유지" : "바뀜"} · 색인 ${ftsOk ? "정상" : "불일치"}`,
  ),
);

console.log(JSON.stringify(out));
