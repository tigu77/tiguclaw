import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import path from "node:path";

const WORKSPACE = "_workspace";

/** 검사 대상 — 배포되는 코드와 개발 스크립트 전부. 폴더에서 **유도**한다(손 목록 금지). */
// gitignored 라는 이유만으로 검사에서 빼지 않는다.
export const SOURCE_ROOTS = ["src", "plugins", "packages", "bin", WORKSPACE];

/** mutation-hunt 의 복제본 전용 자리. 보존 증거(_workspace/hunt)는 여기에 넣지 않는다. */
export const CLONE_CONTAINER = "_workspace/clones";

/**
 * 스스로 회귀를 돌릴 수 있는 제품 트리 사본인가. 위치·폴더 이름이 아니라 내용을 본다 —
 * 회귀 실행기와 `package.json` 의 제품 이름. 하나라도 없거나 읽지 못하면 사본이 아니라고
 * 보고 계속 검사한다(부분 사본도 검사 대상이다). 링크도 근거로 치지 않는다 — 원본을
 * 링크로 끌어다 쓰는 폴더는 사본이 아니라 자기 스크립트를 둔 작업 폴더일 수 있다.
 */
const isProductCopy = (dir: string): boolean => {
  const own = (rel: string): Stats => lstatSync(path.join(dir, rel));
  try {
    if (!["src", "src/scripts", "src/scripts/regression"].every((rel) => own(rel).isDirectory())) return false;
    if (!["src/scripts/regression/run.ts", "package.json"].every((rel) => own(rel).isFile())) return false;
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown } | null;
    return pkg?.name === "tiguclaw";
  } catch {
    return false;
  }
};

/** 두 소스 검사의 동일한 순회·제외 정책을 한 곳에서 적용한다. */
export const listSourceFiles = (repoRoot: string): string[] => {
  const cloneContainer = path.resolve(repoRoot, CLONE_CONTAINER);
  const insideWorkspace = path.resolve(repoRoot, WORKSPACE) + path.sep;
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: { name: string; isDirectory: () => boolean }[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // 과거 제품 사본은 통째로 건너뛴다 — 원본에서는 검사 범위 밖인 `docs/` 증거까지 사본에서만
    // 걸린다. 사본의 제품 코드는 그 사본을 루트로 돌린 회귀가 본다.
    if (dir.startsWith(insideWorkspace) && isProductCopy(dir)) return;
    for (const e of entries) {
      const full = path.join(dir, e.name);
      // ★`rt-*` 는 적대 검토가 만든 **트리 사본**이다 — 원본을 고치면 같이 사라지므로 센다면
      //  같은 결함을 두 번 세게 된다. `node_modules`·`dist` 는 우리 코드가 아니다.
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith("rt-")) continue;
        // 이름이 같은 다른 폴더가 아니라 레포 루트의 전용 컨테이너 하나만 제외한다.
        if (full === cloneContainer) continue;
        walk(full);
      } else if (e.name.endsWith(".ts") || e.name.endsWith(".mts") || e.name.endsWith(".mjs")) {
        out.push(full);
      }
    }
  };
  for (const root of SOURCE_ROOTS) walk(path.resolve(repoRoot, root));
  return out;
};
