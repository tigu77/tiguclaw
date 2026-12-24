/**
 * 회귀: **사람에게는 「매니저」, 코드에는 `worker`** — 한 개념에 두 어휘가 안 생기게 (2026-08-29).
 *
 * 2026-07-29 에 개명했다. 이름이 능력 서열과 **반대**였기 때문이다 — 매니저가 서브에이전트보다
 * 유능한데 옛 한국어 이름은 더 하찮게 들리는 말이었다. 그때 정한 선은 이랬다:
 *
 *  | 어디 | 뭐라고 부르나 |
 *  |---|---|
 *  | 화면·모델이 읽는 글·로그·주석 | **매니저** |
 *  | DB(`worker_jobs`)·이벤트(`worker.*`)·도구명 | `worker` 그대로 |
 *
 * ★이 파일엔 옛 한국어 이름이 **한 글자도 없다** — 런타임에 조립한다(아래 `OLD`).
 *
 * ★그런데 **한국어 주석 450건이 개명을 안 따라왔다**(2026-08-29 정태님이 잡음). 화면은
 *  매니저라 하고 코드 주석은 옛 이름 그대로라, 읽는 사람마다 다른 어휘를 갖는다 — 그리고
 *  그 어휘가 다시 화면으로 새어 나오는 게 시간 문제였다.
 *
 * ★**식별자는 일부러 안 바꾼다.** 마이그레이션이 이름값을 못 한다 — 테이블·이벤트를 개명하면
 *  옛 레코드·옛 구독자가 조용히 갈리는데 얻는 건 영문 단어 하나다. 그래서 이 검사는
 *  **양방향**이다: 한국어에서 옛 이름이 사라져야 하고, **동시에** 식별자는 `worker` 로 남아 있어야
 *  한다. 한쪽만 보면 다음 사람이 "일관성" 이라며 테이블을 개명한다.
 *
 * ★`docs/decisions/` 는 **대상이 아니다** — 그날의 기록이고, 고치면 이력을 고쳐 쓰는 것이다
 *  ([[project_hotpath_bound_preserve_record]]: 레코드는 안 지운다). 전달함의 날짜 박힌 원문·고정 소스 사본도 같다(아래).
 *
 * 등급: 소스 대조 — 지키려는 성질이 **글자** 자체다(동작이 아니라 어휘).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
/** 사는 코드 — `docs/decisions/`(기록)는 뺀다. */
const ROOTS = ["src", "plugins", "packages", "skills", "agents", "docs"];
const EXT = /\.(ts|js|md|html|css)$/;

/**
 * **날짜가 박힌 기록은 고치지 않는다** — `docs/decisions/` 는 *"그때 이렇게 정했다"* 의
 * 아카이브다. 거기 226건을 개명하면 기록이 **거짓**이 된다(그 결정을 내리던 날 우리는
 * 실제로 옛 이름을 썼다). 보존 대상은 안 지운다([[project_hotpath_bound_preserve_record]]).
 *
 * ★목록이 아니라 **성질**이다 — "날짜가 이름에 박힌 아카이브". 새 아카이브가 생기면
 *  같은 이유로 들어오고, 그때 이 주석이 근거가 된다([[feedback_hand_maintained_lists]]).
 */
const ARCHIVE = path.join("docs", "decisions");
/**
 * 전달함(`docs/handoffs/`)의 **날짜 박힌 인계 원문**도 같은 성질의 기록이다 — 받은 글을 고치면 원문이 거짓이 된다
 * (2026-10-29: 받은 버그 보고의 브라우저 용어 Service Worker 의 한국어 표기가 옛 이름 글자를 품어 잡혔다). 날짜 없는 안내(`README.md`)는 그대로 검사한다.
 */
const HANDOFFS = path.join("docs", "handoffs");
const DATED_RECORD = /^\d{4}-\d\d-\d\d-/;
const underHandoffs = (p: string, repo: string): boolean =>
  path.relative(repo, p).split(path.sep).slice(0, 2).join(path.sep) === HANDOFFS;
/**
 * 전달 묶음 안의 **고정 소스 사본**도 기록이다 — 옆의 `SOURCE-MANIFEST.json` 이 그 `source/` 의 파일을 SHA-256 으로
 * 못박은 그날의 후보다(2026-12-12: 11-07 Windows 인계 묶음의 `assembly/source/` 3파일이 날짜 없는 이름이라 잡혔다).
 * ★매니페스트가 **있다**는 것만으로는 빼지 않는다 — 거기 적힌 경로이고 바이트가 같은 파일만 기록이다. 새로 넣거나
 *  고친 파일·매니페스트 없는 사본·묶음의 안내(`README.md`)·도구는 그대로 검사한다.
 */
type Pin = { root: string; sha: Map<string, string> };
const pinOf = (dir: string, repo: string): Pin | undefined => {
  const manifest = path.join(path.dirname(dir), "SOURCE-MANIFEST.json");
  if (path.basename(dir) !== "source" || !underHandoffs(dir, repo) || !existsSync(manifest)) return undefined;
  // ★못 읽는 매니페스트는 고정을 입증하지 못한다 — 빼지 말고 검사한다(던지면 현재 위반 목록까지 못 낸다).
  let files: unknown;
  try {
    files = (JSON.parse(readFileSync(manifest, "utf8")) as { files?: unknown }).files;
  } catch {
    return undefined;
  }
  if (!Array.isArray(files)) return undefined;
  const sha = new Map<string, string>();
  for (const f of files as Array<{ relative?: unknown; sha256?: unknown }>) {
    if (typeof f?.relative === "string" && typeof f.sha256 === "string") sha.set(f.relative, f.sha256);
  }
  return { root: dir, sha };
};
const isPinned = (p: string, pin: Pin | undefined): boolean => {
  const want = pin?.sha.get(path.relative(pin.root, p).split(path.sep).join("/"));
  return want !== undefined && createHash("sha256").update(readFileSync(p)).digest("hex") === want;
};

/**
 * 찾는 옛 이름 — **런타임에 조립한다.**
 *
 * ★리터럴로 두면 이 파일이 그 단어를 담게 되어 **자기 자신을 잡는다**. 그리고 예외 목록을
 *  만들어 빼는 순간 그건 손으로 관리하는 목록이 된다([[feedback_hand_maintained_lists]]).
 *  조립하면 목록이 필요 없다 — 파일에 그 글자가 아예 없으므로.
 */
const OLD = ["\uc6cc", "\ucee4"].join("");

const walk = (dir: string, out: string[], repo: string, pin?: Pin): string[] => {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) {
      if (p.endsWith(ARCHIVE)) continue; // 날짜 박힌 기록 — 위 ARCHIVE 주석 참조.
      walk(p, out, repo, pin ?? pinOf(p, repo)); // 고정 소스 사본 — 위 Pin 주석 참조.
    }
    else if (EXT.test(name) && !(DATED_RECORD.test(name) && underHandoffs(dir, repo)) && !isPinned(p, pin)) out.push(p);
  }
  return out;
};
/** 검사 대상 파일 전부 — 실제 레포와 ①-b 픽스처가 **같은 진입점**을 쓴다. */
const scan = (repo: string): string[] => ROOTS.flatMap((root) => walk(path.join(repo, root), [], repo));

export const check: RegressionCheck = {
  name: "manager-naming-is-one-word",
  guards:
    "2026-07-29 개명이 화면·모델까지만 닿고 한국어 주석 450건은 옛 이름으로 남아, 같은 개념을 읽는 사람마다 다르게 부르던 것(그 어휘가 화면으로 새는 건 시간 문제였다) + 그걸 고치다 반대로 DB 테이블·이벤트·도구명까지 개명해 옛 레코드·옛 구독자가 조용히 갈리는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];

    // ── ① 한국어에서 옛 이름이 사라졌다 ───────────────────────────────────────
    const offenders: string[] = [];
    let scanned = 0;
    for (const f of scan(REPO)) {
      scanned += 1;
      const src = readFileSync(f, "utf8");
      const n = src.split(OLD).length - 1;
      if (n > 0) offenders.push(`${path.relative(REPO, f)}(${String(n)})`);
    }
    out.push(
      assert(
        `★★사는 코드의 한국어에 「${OLD}」가 없다 — 화면·모델은 「매니저」라 부르는데 주석만 옛 이름이면 읽는 사람마다 어휘가 갈리고, 그 어휘는 결국 화면으로 샌다(${String(scanned)}개 파일 검사)`,
        offenders.length === 0,
        offenders.length === 0
          ? `${String(scanned)}개 파일 · 0건`
          : `★${String(offenders.length)}개 파일: ${offenders.slice(0, 6).join(", ")}`,
      ),
    );

    // ── ①-b 기록 제외가 현재 글까지 삼키지 않는다 ─────────────────────────────
    // ★제외가 넓어지면 ①은 **조용히 초록**이 된다 — 그쪽 방향은 실제 레포만 봐서는 안 보인다.
    const fx = mkdtempSync(path.join(tmpdir(), "naming-fx-"));
    try {
      const put = (rel: string, body = OLD): void => {
        mkdirSync(path.dirname(path.join(fx, rel)), { recursive: true });
        writeFileSync(path.join(fx, rel), body);
      };
      for (const root of ROOTS) mkdirSync(path.join(fx, root), { recursive: true });
      const pack = "docs/handoffs/outgoing/2026-01-01-pack";
      const sha = createHash("sha256").update(OLD).digest("hex");
      // 맨 앞 `null` = 못 읽는 항목은 건너뛰고 뒤의 정상 항목은 그대로 고정한다.
      const manifest = JSON.stringify({ files: [null, ...["a.md", "f.md", "c.ts"].map((relative) => ({ relative, sha256: sha }))] });
      const pinned = `${pack}/assembly/source/a.md`;
      const caught = [
        `${pack}/assembly/README.md`, `${pack}/assembly/tools/d.md`, // 묶음의 안내·도구
        `${pack}/assembly/source/e.md`, // 매니페스트에 없는 새 파일
        `${pack}/assembly/source/f.md`, // 매니페스트에 있지만 바이트가 바뀐 파일(아래에서 덧붙임)
        "docs/handoffs/outgoing/2026-01-01-loose/source/b.md", // 매니페스트 없는 사본
        "docs/handoffs/README.md", "src/source/c.ts", "plugins/p/index.ts", // 전달함 안내·전달함 밖의 같은 모양·플러그인
        "docs/handoffs/outgoing/2026-01-01-shape/source/a.md", "docs/handoffs/outgoing/2026-01-01-cut/source/a.md", // 못 읽는 매니페스트
      ];
      for (const f of [pinned, ...caught]) put(f);
      put(`${pack}/assembly/source/f.md`, `${OLD}\n`);
      put(`${pack}/assembly/SOURCE-MANIFEST.json`, manifest);
      put("src/SOURCE-MANIFEST.json", manifest);
      put("docs/handoffs/outgoing/2026-01-01-shape/SOURCE-MANIFEST.json", '{"files":{}}');
      put("docs/handoffs/outgoing/2026-01-01-cut/SOURCE-MANIFEST.json", manifest.slice(0, 20));
      const seen = scan(fx).map((f) => path.relative(fx, f).split(path.sep).join("/"));
      const missed = caught.filter((f) => !seen.includes(f));
      out.push(
        assert(
          "★보존 기록 제외는 «전달함 안 `source/` 에서 옆 매니페스트가 못박은 바이트 그대로인 파일» 만 — 새로 넣거나 고친 파일·매니페스트 없는 사본·묶음과 전달함 안내·제품 코드의 같은 위반은 여전히 잡는다",
          !seen.includes(pinned) && missed.length === 0,
          seen.includes(pinned) ? `★고정 사본을 검사함: ${pinned}` : missed.length === 0 ? `고정 사본 제외 · 나머지 ${String(caught.length)}곳 검사` : `★빠짐: ${missed.join(", ")}`,
        ),
      );
    } finally {
      rmSync(fx, { recursive: true, force: true });
    }

    // ── ② 식별자는 `worker` 그대로 ──────────────────────────────────────────
    // ★반대편을 같이 지킨다. 이게 없으면 다음 사람이 "일관성" 이라며 테이블을 개명하고,
    //  그 순간 옛 레코드가 조용히 사라진다.
    const kept: Array<[string, string, boolean]> = [
      [
        "DB 테이블 `worker_jobs`",
        "src/store/sessions.ts",
        readFileSync(path.join(REPO, "src/store/sessions.ts"), "utf8").includes("worker_jobs"),
      ],
      [
        "이벤트 `worker.started`",
        "src/core/worker-jobs.ts",
        readFileSync(path.join(REPO, "src/core/worker-jobs.ts"), "utf8").includes("worker.started"),
      ],
    ];
    for (const [what, where, ok] of kept) {
      out.push(
        assert(
          `★${what} 은 **개명하지 않는다** — 마이그레이션이 이름값을 못 한다(옛 레코드·옛 구독자가 조용히 갈리는데 얻는 건 영문 단어 하나)`,
          ok,
          ok ? `${where} 에 그대로 있음` : `★사라짐 — 개명했다면 되돌려라`,
        ),
      );
    }
    const toolNames = ["run_in_background", "steer_worker", "cancel_worker", "list_workers"];
    const toolSrc = readFileSync(
      path.join(REPO, "src/core/llm-runtime/capabilities/worker-registry.ts"),
      "utf8",
    );
    const missing = toolNames.filter((n) => !toolSrc.includes(n));
    out.push(
      assert(
        "★도구 이름도 `worker` 그대로 — 도구명은 모델이 부르는 **식별자**다. 바꾸면 옛 대화의 도구 호출이 안 맞는다",
        missing.length === 0,
        missing.length === 0 ? `${String(toolNames.length)}개 전부 있음` : `★없음: ${missing.join(", ")}`,
      ),
    );

    // ── ③ 규칙이 **한 곳에** 적혀 있다 ───────────────────────────────────────
    const home = readFileSync(path.join(REPO, "src/core/worker-jobs.ts"), "utf8");
    out.push(
      assert(
        "★이 갈림의 근거가 개념의 집(`worker-jobs.ts` 머리말)에 적혀 있다 — 규칙만 있고 이유가 없으면 다음 사람이 둘 중 아무 쪽으로나 통일한다",
        home.includes("사람에게는 「매니저」, 코드에는") && home.includes("worker_jobs"),
        home.includes("사람에게는 「매니저」, 코드에는") ? "머리말에 표로 있음" : "★근거 없음",
      ),
    );

    return out;
  },
};
