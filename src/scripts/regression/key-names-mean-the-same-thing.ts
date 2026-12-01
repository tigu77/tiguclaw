/**
 * 회귀: **같은 키 이름이 플랫폼마다 같은 뜻인가** (2026-09-18, 아스트라 적대 검토 N-P1).
 *
 * ★사고: 도구 설명은 `delete`·`home`·`end`·`pageup`·`pagedown` 을 **지원한다고 광고**했는데,
 *  - Windows `delete` = `0x2E`(**뒤** 글자 삭제) · mac `delete` = `51`(= backspace, **앞** 글자)
 *  - 탐색키 넷은 **mac 표에 아예 없었다** — 부르면 «알 수 없는 키 이름» 으로 던졌다
 *
 * ★★**이름은 계약이다.** 모델은 `key(["delete"])` 를 한 뜻으로 쓰는데 기계마다 다른 일이
 *  일어나면, 그건 조용한 오답이다(맥에서 앞 글자가 지워진다). 그리고 «지원한다» 고 적어놓고
 *  던지는 것은 문서가 거짓말하는 것이다.
 *
 * ★판정은 **손 목록이 아니라 대조**다 — 세 곳(도구 설명·mac 표·Windows 표)에서 이름을
 *  **뽑아서** 견준다. 새 키를 한 곳에만 추가하면 이 검사가 빨개진다
 *  ([[feedback_hand_maintained_lists]]).
 *
 * ★소스를 읽는 이유: 두 실행부의 표는 **다른 언어의 문자열**이라 tsc 가 안쪽을 못 본다.
 *  그래서 이 축은 «있는가» 를 텍스트로 묻는 수밖에 없다 — 대신 **양쪽을 다 읽어 견준다.**
 */
import { readFile } from "node:fs/promises";
import { assert, type Assertion, type RegressionCheck, loadPluginModule } from "./_framework.js";

const REPO = new URL("../../../", import.meta.url);

/** `name:코드` · `'name':코드` 를 모아 이름만 낸다(한 글자·숫자 키는 제외 — 그건 문자다). */
const macNames = (src: string): Set<string> => {
  const m = /var K = \{([\s\S]*?)\};/.exec(src.replace(/"\s*\+?\s*\n\s*"/g, ""));
  const out = new Set<string>();
  for (const hit of (m?.[1] ?? "").matchAll(/'?([A-Za-z][A-Za-z0-9]+)'?\s*:\s*\d+/g)) {
    out.add((hit[1] ?? "").toLowerCase());
  }
  return out;
};

/** `$VK=@{ name=0x..; 'name'=0x..; }` 에서 이름만 낸다. */
const winNames = (src: string): Set<string> => {
  // ★**`$VK=@{ … }` 안쪽만** 읽는다 (자기 변이로 적발). 고정 길이로 자르면 표 밖의
  //  상수(`$KEYUP`·`$UNI`·`$EXT`)까지 긁혀 «win 에만 있는 키» 로 보고된다 —
  //  스캐너가 눈이 큰 것도 눈이 먼 것과 같은 부류의 거짓이다.
  const start = src.indexOf("$VK=@{");
  if (start < 0) return new Set<string>();
  const close = src.indexOf("}", start);
  const chunk = src.slice(start, close < 0 ? start : close);
  const out = new Set<string>();
  for (const hit of chunk.matchAll(/'?([A-Za-z][A-Za-z0-9]+)'?\s*=\s*0x[0-9A-Fa-f]+/g)) {
    out.add((hit[1] ?? "").toLowerCase());
  }
  return out;
};

export const check: RegressionCheck = {
  name: "key-names-mean-the-same-thing",
  guards:
    "같은 키 이름이 플랫폼마다 다른 일을 하던 것(`delete` 가 맥에선 backspace 였다) · 도구 설명이 «지원한다» 고 광고한 탐색키가 맥 표에 아예 없어 던지던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const mac = await readFile(new URL("plugins/computer-use/src/mac.ts", REPO), "utf8");
    const win = await readFile(new URL("plugins/computer-use/src/win.ts", REPO), "utf8");
    const idx = await readFile(new URL("plugins/computer-use/src/index.ts", REPO), "utf8");

    const m = macNames(mac);
    const w = winNames(win);

    // ★**눈이 살아 있나** — 한쪽이 0개면 아래 대조가 공허하게 참이 된다.
    out.push(
      assert(
        "★스캐너의 눈이 살아 있다 — 양쪽 표에서 이름이 실제로 모인다",
        m.size >= 8 && w.size >= 8,
        `mac ${m.size}개 · win ${w.size}개`,
      ),
    );

    // ★**이름 집합의 차이가 계약에 적힌 그대로다** — 한쪽에만 있는 이름은 `PLATFORM_ONLY_KEY_NAMES` 에 적혀 있어야 한다(그래야 계획기가 쏘기 전에 거른다).
    //  (2026-10-18 종전엔 «같다» 였다 — 기능키·미디어 키를 넣으며 맥에 없는 키가 생겼다. 수식키 `win` 과 같은 규칙으로.)
    const { PLATFORM_ONLY_KEY_NAMES: ONLY } = await loadPluginModule<{ PLATFORM_ONLY_KEY_NAMES: Record<string, readonly string[]> }>(
      "../../../plugins/computer-use/src/control.ts",
    );
    const onlyMac = [...m].filter((k) => !w.has(k));
    const onlyWin = [...w].filter((k) => !m.has(k));
    const declaredWin = new Set(ONLY.win32 ?? []);
    out.push(
      assert(
        "★★**양쪽 표의 차이 = 계약(PLATFORM_ONLY_KEY_NAMES)** — 말없이 한쪽에만 있으면 그 기계에서 «알 수 없는 키» 로 던진다",
        onlyMac.length === 0 && onlyWin.every((k) => declaredWin.has(k)) && [...declaredWin].every((k) => onlyWin.includes(k)),
        `mac 만: ${onlyMac.join(",") || "-"} · win 만(계약 밖): ${onlyWin.filter((k) => !declaredWin.has(k)).join(",") || "-"} · 계약인데 차이 아님: ${[...declaredWin].filter((k) => !onlyWin.includes(k)).join(",") || "-"}`,
      ),
    );

    // ★**`delete` 는 backspace 와 달라야 한다** — 같으면 이름 둘이 한 일을 한다.
    const macDel = /'delete':\s*(\d+)/.exec(mac)?.[1];
    const macBack = /backspace:\s*(\d+)/.exec(mac)?.[1];
    out.push(
      assert(
        "★`delete` 가 `backspace` 와 **다른 키**다(맥에서 둘 다 51 이라 앞 글자를 지웠다)",
        macDel !== undefined && macBack !== undefined && macDel !== macBack,
        `mac delete=${String(macDel)} · backspace=${String(macBack)}`,
      ),
    );

    // ★**도구 설명이 광고한 것이 양쪽에 다 있다** — 없으면 문서가 거짓말이다.
    const advertised = /이름: ([^"]+?)· 또는/.exec(idx.replace(/\s*"\s*\+\s*\n\s*"/g, ""))?.[1] ?? "";
    const names = [...advertised.matchAll(/([a-z][a-z0-9]+)/g)].map((x) => x[1] ?? "");
    const missing = names.filter((n) => n !== "" && (!m.has(n) || !w.has(n)));
    out.push(
      assert(
        "★도구 설명이 **광고한 이름이 양쪽에 다 있다** — 없으면 «지원한다» 가 거짓말이다",
        names.length >= 8 && missing.length === 0,
        names.length < 8
          ? `설명에서 이름을 ${names.length}개밖에 못 읽었다(파서가 눈을 잃었다)`
          : `광고 ${names.length}개 · 빠진 것: ${missing.join(",") || "없음"}`,
      ),
    );
    // ★★**«있다» 가 «같은 뜻이다» 를 보장하지 않는다** (2026-09-19, 돌쇠 실기).
    //  `home` 은 양쪽 표에 다 있고 위 대조를 **통과한다** — 그런데 Windows 는 캐럿을 옮기고
    //  **맥은 화면만 스크롤한다.** `delete`(51 vs 117)와 같은 부류인데 이쪽은 **조용하다**:
    //  키는 성공으로 돌아오고 캐럿만 안 움직여서 재관측 없이는 못 본다.
    //  → 그래서 이름 대조와 **별개로**, 뜻이 갈리는 이름은 **광고하지 않는다**를 잰다.
    const AMBIGUOUS = ["home", "end", "pageup", "pagedown"];
    const advertisedAmbiguous = AMBIGUOUS.filter((n) => names.includes(n));
    out.push(
      assert(
        "★★뜻이 플랫폼마다 갈리는 이름은 **광고하지 않는다**(맥 home 은 스크롤만 한다)",
        advertisedAmbiguous.length === 0,
        advertisedAmbiguous.length === 0
          ? `광고 목록에 없음: ${AMBIGUOUS.join(",")}`
          : `★광고돼 있다: ${advertisedAmbiguous.join(",")}`,
      ),
    );
    out.push(
      assert(
        "★그리고 **왜 쓰지 말라는지**를 같이 말한다 — 이름만 빼면 모델은 그냥 모른 채 쓴다",
        AMBIGUOUS.every((n) => idx.includes(n)) && idx.includes("스크롤"),
        `설명에 있는 이름: ${AMBIGUOUS.filter((n) => idx.includes(n)).join(",") || "없음"}` +
          ` · «스크롤» 이라는 사유: ${String(idx.includes("스크롤"))}`,
      ),
    );

    // ── ★수식키 표도 대조한다 (2026-09-19, 아스트라 재검토 §3) ────────────────────
    //  ★종전엔 **일반 키 표(K·$VK)만** 봤다. 수식키는 `MODK`·`$MODVK` 에 따로 사는데
    //   아무도 안 봤고, 실제로 **`win` 이 한쪽에만** 있다(맥엔 없어서 던진다).
    //  ★차이 자체는 결함이 아니다 — **그 차이가 계약(`PLATFORM_KEY_GAPS`)과 같은가**가 계약이다.
    const modNames = (src: string, re: RegExp): Set<string> =>
      new Set([...(re.exec(src)?.[1] ?? "").matchAll(/([a-z]+)\s*[:=]/g)].map((m) => m[1] ?? ""));
    const mMod = modNames(mac, /var MODK = \{([^}]*)\}/);
    const wMod = modNames(win, /\$MODVK=@\{([^}]*)\}/);
    out.push(
      assert(
        "★수식키 스캐너의 눈이 살아 있다 — 양쪽에서 이름이 실제로 모인다",
        mMod.size >= 4 && wMod.size >= 4,
        `mac ${[...mMod].join(",")} · win ${[...wMod].join(",")}`,
      ),
    );
    const modDiff = [...new Set([...mMod, ...wMod])].filter((k) => !mMod.has(k) || !wMod.has(k));
    out.push(
      assert(
        "★★수식키 표의 차이가 **계약에 적힌 그대로**다(PLATFORM_KEY_GAPS) — 말없이 갈리면 발사 도중에 던진다",
        modDiff.length === 1 && modDiff[0] === "win" && !mMod.has("win") && wMod.has("win"),
        `차이: ${modDiff.join(",") || "없음"} (계약: darwin 에 win 없음)`,
      ),
    );

    // ── ★★허용 목록이 **실행부 표와 묶여 있다** (아스트라 재검토 §2·§3) ──────────
    //  ★종전 사전 검증은 **금지 목록**이라 `win` 하나만 막았다 — `f5` 는 양쪽 표 어디에도
    //   없는데 계획을 통과하고 실행부가 **열 한가운데서** 던졌다(앞 step 은 이미 발사됨).
    //   허용 목록으로 뒤집었으니, 이제 그 목록이 **실물과 같은지**를 여기서 잰다.
    // ★★**제품의 목록을 본다 — 사본을 만들지 않는다** (2026-09-19, 아스트라 3차 §3).
    //  종전엔 이 파일 안에 같은 목록을 **베껴** 두고 실행부 표와 비교했다. 그래서
    //  **제품 목록에 `printstreen` 을 더해도 190건이 전부 통과**했다 — 검사와 실행부는
    //  맞는데 **제품만 달라진 것**을 못 본다. 검사에 별도 정본을 만들면 그 순간 셋이 된다.
    const { KEY_NAMES } = await loadPluginModule<{ KEY_NAMES: readonly string[] }>(
      "../../../plugins/computer-use/src/control.ts",
    );
    const missingMac = KEY_NAMES.filter((k) => !m.has(k));
    const missingWin = KEY_NAMES.filter((k) => !w.has(k));
    out.push(
      assert(
        "★★허용 목록의 이름이 **양 실행부 표에 전부 있다** — 없으면 «지원한다» 가 거짓이고 발사 도중에 던진다",
        missingMac.length === 0 && missingWin.length === 0,
        missingMac.length + missingWin.length === 0
          ? `허용 ${String(KEY_NAMES.length)}개 · 양쪽 모두 보유`
          : `mac 없음: ${missingMac.join(",") || "-"} · win 없음: ${missingWin.join(",") || "-"}`,
      ),
    );
    // ── 플랫폼 전용 키(2026-10-18 — 기능키·미디어 등 «모든 키») ────────────────────────────
    //  ★Windows 전용 목록은 **Windows 표에 전부 있고 · 맥 표엔 없다** · Windows 표의 이름은 공통 ∪ Windows 전용 안에 다 있다(못 쓰는 키 없음).
    const { PLATFORM_ONLY_KEY_NAMES } = await loadPluginModule<{ PLATFORM_ONLY_KEY_NAMES: Record<string, readonly string[]> }>(
      "../../../plugins/computer-use/src/control.ts",
    );
    const winOnly = PLATFORM_ONLY_KEY_NAMES.win32 ?? [];
    const winOnlyMissing = winOnly.filter((k) => !w.has(k));
    const winOnlyOnMac = winOnly.filter((k) => m.has(k));
    const winUnlisted = [...w].filter((k) => k.length > 1 && !KEY_NAMES.includes(k) && !winOnly.includes(k));
    out.push(
      assert(
        "★Windows 전용 키 — Windows 표에 전부 있고 맥 표엔 없다 · Windows 표에 있는데 어느 목록에도 없는 이름(못 쓰는 키)이 없다",
        winOnly.length >= 20 && winOnlyMissing.length === 0 && winOnlyOnMac.length === 0 && winUnlisted.length === 0,
        `전용 ${String(winOnly.length)}개 · win 표에 없음: ${winOnlyMissing.join(",") || "-"} · 맥 표에 있음: ${winOnlyOnMac.join(",") || "-"} · 목록 밖: ${winUnlisted.join(",") || "-"}`,
      ),
    );
    out.push(
      assert(
        "★반대 방향 — 실행부가 아는데 **허용 목록에서 빠진** 이름이 없다(그러면 쓸 수 있는 걸 막는다)",
        [...m].filter((k) => k.length > 1 && !KEY_NAMES.includes(k)).length === 0,
        `mac 표의 여러 글자 이름 중 목록 밖: ${
          [...m].filter((k) => k.length > 1 && !KEY_NAMES.includes(k)).join(",") || "없음"
        }`,
      ),
    );

    // ── ★★겹쳐 누르기의 «같은 키» = 실행부 표의 같은 코드 (2026-11-30, `…-stop-combo.md` §6 한계 ①) ─────────────
    //  `physicalKeyId` 는 손으로 적은 별칭이다 — 표에서 이름→코드를 뽑아 **같은 코드 ⇔ 같은 정체성** 을 양방향으로 잰다.
    //  한쪽만 늘면(새 별칭을 표에만 넣음 → 이미 뗀 키 재해제 / 정체성만 넓힘 → 다른 키 동시 누름을 막음) 빨개진다.
    //  ★Windows 의 배치 의존 글자(`VkKeyScan`)는 표가 없어 여기서 못 잰다 — `computer-use-steps-contract` 가 순수 사례로 본다.
    const { physicalKeyId, MAC_KEY_CHARS } = await loadPluginModule<{ physicalKeyId: (k: string, p?: string) => string; MAC_KEY_CHARS: string }>(
      "../../../plugins/computer-use/src/control.ts",
    );
    const codes = (src: string, open: string, close: string, re: RegExp): Map<string, string> => {
      const s = src.indexOf(open);
      const e = src.indexOf(close, s);
      const out2 = new Map<string, string>();
      if (s < 0 || e < 0) return out2;
      const body = src.slice(s + open.length, e).split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
      for (const hit of body.matchAll(re)) out2.set(hit[1] ?? hit[2] ?? "", (hit[3] ?? "").toLowerCase());
      return out2;
    };
    const macRe = /(?:'([^']+)'|([A-Za-z][A-Za-z0-9]*))\s*:\s*(\d+)/g;
    const winRe = /(?:'([^']+)'|([A-Za-z][A-Za-z0-9]*))\s*=\s*(0x[0-9A-Fa-f]+)/g;
    const macKeys = codes(mac, "var K = {", "};", macRe);
    const macMods = codes(mac, "var MODK = {", "}", macRe);
    const winKeys = codes(win, "$VK=@{", "}", winRe);
    const winMods = codes(win, "$MODVK=@{", "}", winRe);
    // Windows 는 표보다 먼저 가로채 확장 플래그를 세우는 이름이 있다(`numenter`) — 같은 VK 라도 다른 키 이벤트다(독립 검토 R1).
    //  코드는 실행 분기가 실제로 쏘는 VK 를 쓴다(표의 같은 이름 칸은 그 분기에선 안 읽힌다 — 독립 검토 R2).
    //  (§7 v4: 풀이 `Res` 가 첫 입력 전에 `$v`·`$x`(확장 강제)를 정하고 발사는 그 풀이를 쓴다.)
    const forcedExtVk = new Map([...win.matchAll(/-eq '([a-z0-9]+)'\)\{\$v=(0x[0-9A-Fa-f]+);\$x=\$true\}/g)].map((x) => [x[1] ?? "", (x[2] ?? "").toLowerCase()] as const));
    const forcedExt = new Set(forcedExtVk.keys());
    // ★눈이 살아 있나 — 계획기가 받는 이름(공통·Windows 전용·수식키)이 전부 코드와 함께 읽혀야 아래 대조가 공허하지 않다.
    const { MODIFIERS } = await loadPluginModule<{ MODIFIERS: readonly string[] }>("../../../plugins/computer-use/src/control.ts");
    const macCodeless = [...KEY_NAMES, ...MODIFIERS.filter((x) => x !== "win")].filter((k) => !macKeys.has(k) && !macMods.has(k));
    const winCodeless = [...KEY_NAMES, ...winOnly, ...MODIFIERS].filter((k) => !winKeys.has(k) && !winMods.has(k));
    out.push(
      assert(
        "★코드 파서의 눈 — 받는 이름이 전부 코드와 함께 읽히고, 표보다 먼저 가로채는 확장 키(`numenter`)도 읽힌다",
        macCodeless.length === 0 && winCodeless.length === 0 && macMods.size === 4 && winMods.size === 5 && forcedExt.has("numenter"),
        `맥 코드 없음: ${macCodeless.join(",") || "-"} · Windows 코드 없음: ${winCodeless.join(",") || "-"} · 수식 ${String(macMods.size)}/${String(winMods.size)} · 확장 강제: ${[...forcedExt].join(",") || "-"}`,
      ),
    );
    // 맥 실행부가 키로 누르는 한 글자 = 표의 한 글자 항목(양방향) · 그 밖의 인쇄 가능 ASCII 는 붙여넣기 ⌘V = V 키.
    const macTableChars = [...macKeys.keys()].filter((k) => k.length === 1).sort().join("");
    // 붙여넣기(`uni()`)가 실제로 누르는 키코드 → 그 코드를 가진 표의 이름(독립 검토 R2 — 기대값을 손으로 박지 않는다).
    const pasteCode = /function uni\(text\)\{[\s\S]*?CGEventCreateKeyboardEvent\(\$\(\), (\d+), true\)/.exec(mac)?.[1];
    const pasteName = [...macKeys].find(([, c]) => c === pasteCode)?.[0];
    const pasteWrong = [...Array(95).keys()].map((i) => String.fromCharCode(32 + i)).filter((ch) => {
      const lower = ch.toLowerCase();
      const want = macKeys.has(lower) ? lower : pasteName;
      return physicalKeyId(ch, "darwin") !== want;
    });
    out.push(
      assert(
        "★★맥 한 글자 — `MAC_KEY_CHARS` = 실행부 표의 한 글자 항목, 표 밖 글자는 붙여넣기가 누르는 키(`uni()` 의 키코드)로 판정",
        macTableChars === [...MAC_KEY_CHARS].sort().join("") && macTableChars.length >= 40 && pasteName !== undefined && pasteWrong.length === 0,
        `표 ${macTableChars.length}자 · 목록 ${String(MAC_KEY_CHARS.length)}자 · 붙여넣기 키코드 ${String(pasteCode)}=${String(pasteName)} · 판정 어긋남: ${pasteWrong.map((c) => JSON.stringify(c)).join(",") || "없음"}`,
      ),
    );
    for (const [plat, tbl] of [
      // 맥은 일반 키·수식키가 같은 `CGEventCreateKeyboardEvent` 키코드 공간이다 — 같은 접두사로 견준다(독립 검토 R1).
      ["darwin", new Map([...[...macKeys].map(([k, c]) => [k, `k${c}`] as const), ...[...macMods].map(([k, c]) => [k, `k${c}`] as const)])],
      ["win32", new Map([
        ...[...winKeys].map(([k, c]) => [k, forcedExtVk.has(k) ? `v${forcedExtVk.get(k) ?? ""}+ext` : `v${c}`] as const),
        ...[...winMods].map(([k, c]) => [k, `v${c}`] as const),
      ])],
    ] as const) {
      const names = [...tbl.keys()];
      const bad: string[] = [];
      let samePairs = 0;
      for (let i = 0; i < names.length; i += 1)
        for (let j = i + 1; j < names.length; j += 1) {
          const a = names[i] ?? "";
          const b = names[j] ?? "";
          const sameCode = tbl.get(a) === tbl.get(b);
          if (sameCode) samePairs += 1;
          if (sameCode !== (physicalKeyId(a, plat) === physicalKeyId(b, plat))) bad.push(`${a}/${b}(코드 ${sameCode ? "같음" : "다름"})`);
        }
      out.push(
        assert(
          `★★${plat} 겹쳐 누르기의 «같은 키» = 실행부 표의 같은 코드(양방향) — 별칭을 놓치면 이미 뗀 키를 다시 떼고, 넓히면 다른 키 동시 누름을 막는다`,
          names.length >= (plat === "darwin" ? 90 : 80) && samePairs >= 2 && bad.length === 0,
          `이름 ${String(names.length)}개 · 같은 코드 쌍 ${String(samePairs)} · 어긋남: ${bad.join(",") || "없음"}`,
        ),
      );
    }

    return out;
  },
};
