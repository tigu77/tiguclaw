/**
 * 영역 A V7.0 — provider-agnostic skill registry.
 *
 * 진실 소스:
 *  - ADR: `docs/decisions/2026-05-23-codex-skill-discovery.md`
 *  - OpenClaw 답습:
 *    `~/work/tiguclaw-dev/openclaw/src/agents/skills/local-loader.ts`
 *      L96-109 `listCandidateSkillDirs` — `.`/`node_modules` prefix 제외
 *      L44-94  `loadSingleSkillDirectory` — SKILL.md frontmatter 파싱
 *      L209-219 `resolveSkillInvocationPolicy` — `disable-model-invocation` 디폴트 false
 *      L21-42 `readSkillFileSync` 의 try/catch 본체 (안전 read)
 *
 * 정책 게이트:
 *  - dep 추가 0. yaml frontmatter 파서는 자체 답습 (OpenClaw `markdown/frontmatter`
 *    의존 그대로 끌어오면 monorepo 외부 의존 폭주 → `---\n...\n---` 한 블록만 처리
 *    하는 단순 파서로 충분).
 *  - 매 호출 fs read — cache 0 (본 라운드 단순). V7.5+ cache 후속.
 *  - V9.3 — 디렉터리 walk 가 tiguclaw 런타임 컨벤션으로 전환:
 *    user = `getPaths().commonSkills`(=`<home>/skills`) + project = `projectScope(cwd).skills`
 *    (=`<cwd>/skills`). (`.claude` → tiguclaw 자체 컨벤션, ADR 2026-05-24-v9-runtime-home.)
 *    user-level + project-level 두 source 구분 박음 (`source: "user" | "project"`).
 *  - 부재 디렉터리는 빈 배열 (OpenClaw L97-108 try/catch 답습 — readdirSync throw 흡수).
 *  - 루트 자체 SKILL.md (단일 스킬 디렉터리) 우선 — 부재 시 서브디렉터리 walk
 *    (OpenClaw L123-145 답습).
 *  - frontmatter 키 → `name`, `description` 필수. 누락 시 skill drop
 *    (OpenClaw L67-72 답습). `disable-model-invocation: true` 면 `disableModelInvocation`
 *    박음 — `formatSkillIndex` 에서 제외.
 *
 * provider-agnostic 위치 (`src/core/`) — 향후 V7.1+ 플러그인 발견 통합과
 * 충돌 0. claude·codex 양 어댑터가 본 모듈을 호출한다 (claude 는 SDK 격리 모드라
 * `.claude` 자동발견 0 → discoverSkills 로 전체 인덱스 직접 구성, codex 도 동일).
 */
import type { ExecutorId } from "../executor-registry.js";
import { coreMcpServer } from "./_core-server.js";
import { activePluginDirs } from "../../plugins/active-dirs.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  tool,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import { appRoot, getPaths, projectScope, projectScopeLegacy } from "../../paths.js";
import { getEventBus } from "../../eventbus.js";
import { asReach, turnReaches, type Reach, type TurnKind } from "../capability-reach.js";
import type { ChannelName } from "../../../channels/types.js";
import { dedupeWithShadows, warnShadowed } from "./dedup-by-source.js";
import { listSkillUsage, recordSkillInvocation } from "../../../store/skill-usage.js";

export interface Skill {
  /** frontmatter `name` (우선) 또는 디렉터리 basename. */
  name: string;
  /** frontmatter `description` 필수 — 미존재 시 skill drop. */
  description: string;
  /** absolute SKILL.md path. `getSkillBody` 가 매 호출 read. */
  filePath: string;
  /** absolute skill 디렉터리 (filePath 의 parent). */
  baseDir: string;
  /**
   * 발견 출처 (V9.3+ — tiguclaw 런타임 컨벤션):
   *  - "builtin": `appRoot()/skills` (앱과 함께 배포되는 부트스트랩 기본 스킬)
   *  - "user": `getPaths().commonSkills` (=`<home>/skills`, 공통 스킬)
   *  - "project": `projectScope(cwd).skills` (=`<cwd>/skills`, 프로젝트 스킬)
   *  - "plugin": `<root>/plugins/<plugin>/skills/` (앱 번들/홈 플러그인 자산.
   *    Claude Agent SDK 가 자동 발견 못 함. invoke_skill MCP server 로 보강).
   */
  source: "builtin" | "user" | "project" | "plugin";
  /** frontmatter `disable-model-invocation: true` 시 true. 디폴트 false. */
  disableModelInvocation: boolean;
  /**
   * **이 스킬이 인덱스에 실리는 가장 깊은 칸** — frontmatter `reach: main|manager|subagent`.
   *
   * ★기본은 `subagent`(= 전부). 안 적으면 종전대로 모두에게 실린다 — 사용자가 쓴 스킬이
   *  표시 하나 없다고 조용히 사라지면 안 된다(빠뜨림이 «종전대로» 쪽으로 틀리게).
   * ★판정은 헌법과 **같은 사다리**(`capability-reach` 의 `turnReaches`)를 쓴다.
   * ★**발견까지 막지는 않는다** — `find_skills` 는 전 칸이 전부를 검색한다. 이건 «매 호출
   *  미리 실어 보낼 값이 있나» 이지 «쓸 수 있나» 가 아니다(그건 `invoke_skill` 이 정한다).
   */
  reach: Reach;
  /**
   * source === "plugin" 시 plugin id (디렉터리 이름). 그 외 undefined.
   * 디버깅·관측·향후 plugin enable/disable 정책 분기용.
   */
  pluginId?: string;
  /**
   * source === "plugin" 시 그 폴더의 켜짐 판정 이름(매니페스트 `name`, 없으면 폴더 이름)과 폴더 경로 —
   * 커맨드 레지스트리와 같은 출처·같은 모양(`command-registry.ts`). **소유 판정용이 아니다** — «이 데몬에 로드된 그 플러그인의
   * 스킬인가» 는 `liveOwnerOf`(플러그인 관리자의 이름 + 폴더 대조)가 정한다(2026-11-24 ⑥).
   */
  pluginName?: string;
  pluginDir?: string;
}

/**
 * **이 칸에서 모델이 스스로 고를 수 있는 스킬인가** — 상시 인덱스·`find_skills`·`find_capabilities` 가 같이 쓰는 한 판정(2026-11-24 ⑥).
 * `disable-model-invocation` 은 제외, `turn` 을 주면 그 칸에 닿는 `reach` 만. ★이름 지정 `invoke_skill` 은 이 판정을 안 탄다(부모 지정 탈출구).
 */
export const skillVisibleTo = (skill: Skill, turn?: TurnKind): boolean =>
  !skill.disableModelInvocation &&
  // ★`asReach` 를 **여기서도** 판다 — 정규화가 파서에만 있으면 다른 경로로 들어온 값이 조용히 걸러진다(회귀가 그 구멍을 잡았다).
  (turn === undefined || turnReaches(turn, asReach(skill.reach)));

/**
 * 검색어 → 낱말(공백 단위, 소문자). 하나라도 걸리면 후보, **걸린 낱말 수**로 순위 — `find_skills`·`find_capabilities` 가 같은 규칙.
 * ★모델은 «화면 클릭» 처럼 여러 낱말을 보낸다 — 질의 통째 부분일치로는 0건이었다(2026-11-24 ⑥ 실측).
 */
export const queryTerms = (query: string | undefined): string[] =>
  (query ?? "").toLowerCase().split(/\s+/).filter((t) => t !== "");

/** 스킬 검색이 보는 글 = 이름 + 설명 — `find_skills`·`find_capabilities` 의 스킬 채점이 같이 쓴다(무엇을 채점하나도 한 곳). */
export const skillSearchText = (s: { name: string; description: string }): string => `${s.name} ${s.description}`;

/** `hay` 에 걸린 낱말 수(대소문자 무시). */
export const termHits = (hay: string, terms: ReadonlyArray<string>): number => {
  const h = hay.toLowerCase();
  return terms.reduce((n, t) => (h.includes(t) ? n + 1 : n), 0);
};

/**
 * 세 source walk → 모든 스킬 회수 (V9.3 — tiguclaw 런타임 컨벤션 + cwd 인자화).
 *  - user: `getPaths().commonSkills` (=`<home>/skills`)
 *  - project: `projectScope(cwd).skills` (=`<cwd>/skills`)
 *  - plugin: `<cwd>/plugins/<plugin>/skills/` (V7.1 — 앱 번들 자산. cwd 전파 안 함.)
 *
 * cwd 기본값 `process.cwd()` → 무인자 호출은 현 동작 동일 (cwd 인자 회귀 0). cwd 는
 * user/project 두 source 에만 영향 — plugins 줄은 앱 번들이라 `appRoot()/plugins`
 * (α 2026-05-25: cwd 무관 앱 설치 루트. dev=레포=cwd 동치, prod 정정).
 * 미존재 디렉터리는 빈 배열 (throw 0).
 *
 * V9.5 — 동일 이름 충돌 dedup(`dedupeWithShadows`): project > plugin > user override,
 * 이름당 1개만 (인덱스↔fetch 단일 진실). `getSkillBody` 의 `project ?? plugin ?? first`
 * 와 동일 규칙을 discover 레벨로 확장 (contract `_workspace/v95_architect_contract.md`).
 *
 * `opts.dedupe`: 내부/테스트용 escape hatch (dedup 전 원본 회수). 현재 프로덕션
 * 사용처 0 — claude·codex 어댑터 모두 기본 deduped 전체 인덱스를 쓴다
 * (parity, 2026-05-25 격리 fix 로 C-4 plugin-only 워크어라운드 소멸).
 */
export const discoverSkills = async (
  cwd: string = process.cwd(),
  opts: { dedupe?: boolean } = {},
): Promise<Skill[]> => {
  // builtin (2026-06-06): 앱과 함께 배포되는 부트스트랩 스킬 (`appRoot()/skills`).
  //  harness 같은 메타 능력은 외부 플러그인이 아닌 *티구클로 기본 시동 장치* 라
  //  설치 직후부터 항상 발견되어야 함. dedup 우선순위 최하 — 사용자가 홈에 같은
  //  이름을 두면 home(user) override 가 이김 ("기본 번들 + 홈 오버라이드" 모델).
  const builtinRoot = path.join(appRoot(), "skills");
  const userRoot = getPaths().commonSkills;
  const projectRoot = projectScope(cwd).skills; // .tiguclaw/skills (우선)
  const projectLegacyRoot = projectScopeLegacy(cwd).skills; // <cwd>/skills (deprecated 폴백)
  // 플러그인 2루트 (2026-05-27): 번들(appRoot, 앱 배포 코드) + 유저 설치(<home>/plugins).
  const bundledPluginsRoot = path.join(appRoot(), "plugins");
  const homePluginsRoot = getPaths().commonPlugins;

  const [
    builtinSkills,
    userSkills,
    projectSkills,
    projectLegacySkills,
    bundledPluginSkills,
    homePluginSkills,
  ] = await Promise.all([
    walkSkillsRoot(builtinRoot, "builtin"),
    walkSkillsRoot(userRoot, "user"),
    walkSkillsRoot(projectRoot, "project"),
    walkSkillsRoot(projectLegacyRoot, "project"),
    walkPluginsRoot(bundledPluginsRoot),
    walkPluginsRoot(homePluginsRoot),
  ]);

  const all = [
    ...builtinSkills,
    ...userSkills,
    ...projectSkills, // .tiguclaw/ 우선 — 같은 이름은 신규가 이기게 legacy 앞에.
    ...projectLegacySkills,
    ...bundledPluginSkills,
    ...homePluginSkills,
  ];
  if (opts.dedupe === false) return all;
  const d = dedupeWithShadows(all);
  warnShadowed("skill", d.shadowed);
  return d.kept;
};

/**
 * V7.1 — `<cwd>/plugins/<plugin>/skills/` walk.
 * OpenClaw `resolvePluginSkillDirs` (`agents/skills/plugin-skills.ts` L46-120) 답습:
 *  - 각 plugin 디렉터리 순회 (sort + `.`/`node_modules` 제외, V7.0 listCandidateSkillDirs 동형).
 *  - 각 plugin 의 `skills/` 서브디렉터리 회수.
 *  - path escape 가드는 V7.0 walkSkillsRoot 의 realpath 검사로 자연 흡수
 *    (각 plugin 의 skills/ 가 root 가 됨).
 *  - manifest `tiguclaw.skills` 명시 선언은 V7.x 후속 (현재 0 plugin 이 사용).
 *
 * 부재 plugins/ 디렉터리는 빈 배열.
 */
const walkPluginsRoot = async (pluginsRoot: string): Promise<Skill[]> => {
  // 꺼 둔 플러그인의 자산은 싣지 않는다 — 판정은 한 곳(`activePluginDirs`).
  const pluginDirs = await activePluginDirs(pluginsRoot);

  const perPlugin = await Promise.all(
    pluginDirs.map(async ({ id, dir, name }) => {
      const skillsDir = path.join(dir, "skills");
      const skills = await walkSkillsRoot(skillsDir, "plugin");
      return skills.map((s) => ({ ...s, pluginId: id, pluginName: name, pluginDir: path.resolve(dir) }));
    }),
  );

  return perPlugin.flat();
};

/**
 * 단일 root 디렉터리 walk.
 * (a) root 자체에 SKILL.md 있으면 단일 스킬로 회수 (OpenClaw L123-134).
 * (b) 부재 시 서브디렉터리 candidate 들 (L96-109 의 `listCandidateSkillDirs`)
 *     순회하며 SKILL.md 파싱.
 */
const walkSkillsRoot = async (
  root: string,
  source: "builtin" | "user" | "project" | "plugin",
): Promise<Skill[]> => {
  // OpenClaw L116-121 답습 — root realpath. 부재 시 빈 배열.
  let rootReal: string;
  try {
    rootReal = await fs.realpath(root);
  } catch {
    return [];
  }

  // (a) root 자체에 SKILL.md — 단일 스킬 디렉터리.
  const rootSkill = await loadSingleSkillDirectory(rootReal, source);
  if (rootSkill !== null) {
    return [rootSkill];
  }

  // (b) 서브디렉터리 candidate 들 — OpenClaw L96-109 답습.
  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await fs.readdir(rootReal, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidateDirs = entries
    .filter(
      (e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules",
    )
    .map((e) => path.join(rootReal, e.name))
    .sort((a, b) => a.localeCompare(b));

  const loaded = await Promise.all(
    candidateDirs.map((dir) => loadSingleSkillDirectory(dir, source)),
  );
  return loaded.filter((s): s is Skill => s !== null);
};

/**
 * **SKILL.md 를 읽었는데 못 쓰는 이유** — 없으면 `null`.
 *
 * ★판정을 순수 함수로 떼어 둔다. 로더 안에 두면 «건너뛰었나» 를 데몬을 띄워야만 볼 수
 *  있고, 그러면 검사가 문자열 grep 으로 약해진다
 *  ([[feedback_simple_composable_no_duplication]] 「검사가 껄끄러우면 코드가 잘못 놓인 것」).
 * ★**실제로 일어나는 것만 센다.** 드롭 지점을 전수로 보면 넷인데, `SKILL.md` 부재는
 *  정상(스킬 루트 자신을 한 번 떠보는 경로가 있다)이고 `name` 은 폴더명으로 폴백되므로,
 *  남는 진짜 원인은 **아래 둘**이다. 없는 원인을 지어내면 그게 배경소음이 된다.
 * ★이유엔 **고치는 법**을 붙인다 — 증상만 적힌 로그는 한 번 더 묻게 만든다.
 */
export const skillLoadDefect = (
  frontmatter: Readonly<Record<string, string>> | null,
): { reason: string; hint: string } | null => {
  if (frontmatter === null) {
    return {
      reason: "frontmatter 를 못 읽었다",
      hint: "파일 **첫 줄**이 `---` 이어야 하고 아래에서 `---` 로 다시 닫아야 합니다.",
    };
  }
  if ((frontmatter.description ?? "").trim() === "") {
    return {
      reason: "`description` 이 비었다",
      hint: "무엇을 하고 언제 쓰는 스킬인지 한 줄 적어 주세요 — 비면 고를 근거가 없어 싣지 않습니다.",
    };
  }
  return null;
};

/**
 * 같은 결함을 매 턴 다시 찍지 않는다 — `discoverSkills` 는 **턴마다** 돈다(캐시 0).
 *
 * ★이 레포가 반복해서 데인 자리다: 상시 발화하는 경고는 아무도 안 보게 되고, 그러면
 *  진짜 사고가 그 사이에 묻힌다(실측 12일). 그래서 **경로별로 이유가 바뀔 때만** 찍고,
 *  성공하면 잊는다(잊지 않으면 고쳤다 다시 깨졌을 때 조용하다).
 * ★바운드한다 — 진단용 곁가지가 메모리를 먹으면 안 된다([[project_hotpath_bound_preserve_record]]).
 */
const DEFECT_CAP = 128;
const reportedDefects = new Map<string, string>();

const reportSkillDefect = (
  filePath: string,
  defect: { reason: string; hint: string },
): void => {
  if (reportedDefects.get(filePath) === defect.reason) return;
  reportedDefects.delete(filePath);
  reportedDefects.set(filePath, defect.reason);
  if (reportedDefects.size > DEFECT_CAP) {
    const oldest = reportedDefects.keys().next().value;
    if (oldest !== undefined) reportedDefects.delete(oldest);
  }
  console.warn(`[skills] 건너뜀 — ${filePath}: ${defect.reason}. ${defect.hint}`);
};

const clearSkillDefect = (filePath: string): void => {
  reportedDefects.delete(filePath);
};

/**
 * 단일 스킬 디렉터리에서 SKILL.md frontmatter 파싱 → Skill 객체.
 * OpenClaw L44-94 `loadSingleSkillDirectory` 답습.
 *
 * 누락 케이스:
 *  - SKILL.md 부재 → null
 *  - frontmatter 파싱 실패 → null
 *  - `name` / `description` 누락 → null (OpenClaw L70-72)
 */
const loadSingleSkillDirectory = async (
  skillDir: string,
  source: "builtin" | "user" | "project" | "plugin",
): Promise<Skill | null> => {
  const filePath = path.join(skillDir, "SKILL.md");
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }

  const frontmatter = parseFrontmatter(raw);
  // ★**못 싣는 스킬은 이유를 말한다** (2026-09-10). 종전엔 이 파일에 `console` 호출이
  //  **0개**였다 — frontmatter 오타 하나면 스킬이 `return null` 로 사라지고 로그엔 한 줄도
  //  안 남았다. 사용자는 «왜 안 뜨지» 를 알 방법이 없고, 원격 설치본(회사돌쇠·회사 PC)에선
  //  그게 곧 «영영 못 잡는다» 는 뜻이다([[feedback_logs_must_stand_alone]]).
  //  ★Agent Skills 가 공개 표준이 되면서 **밖에서 온 스킬**이 들어오기 시작한다 —
  //   남이 쓴 파일일수록 조용한 드롭이 비싸다.
  const defect = skillLoadDefect(frontmatter);
  if (defect !== null) {
    reportSkillDefect(filePath, defect);
    return null;
  }

  const fallbackName = path.basename(skillDir).trim();
  const name = (frontmatter?.name ?? "").trim() || fallbackName;
  const description = (frontmatter?.description ?? "").trim();
  if (name === "" || description === "") return null;
  // 고쳤으면 잊는다 — 안 그러면 다시 깨졌을 때 «이미 알린 것» 으로 보고 조용해진다.
  clearSkillDefect(filePath);

  // OpenClaw L209-219 답습 — `disable-model-invocation` 디폴트 false.
  const disableModelInvocation = parseBool(
    frontmatter?.["disable-model-invocation"],
    false,
  );

  // ★모르는 값은 **기본으로 떨어뜨린다**(전부에게 실림). 오타 하나로 스킬이 조용히
  //  안 보이게 되는 쪽보다, 표시가 안 먹는 쪽이 낫다 — 전자는 알아챌 방법이 없다.
  const reach: Reach = asReach((frontmatter?.reach ?? "").trim());

  return {
    name,
    description,
    filePath: path.resolve(filePath),
    baseDir: path.resolve(skillDir),
    source,
    disableModelInvocation,
    reach,
  };
};

/**
 * 단순 yaml `---` frontmatter 파서.
 *
 * OpenClaw 의 `parseFrontmatterBlock` (markdown/frontmatter.ts) 답습이되,
 * monorepo 외부 의존 회피용 자체 구현. 본 라운드 frontmatter 가 단순 (key: value
 * 라인만, multi-line/quoted/nested 0).
 *
 * shape:
 *   ---
 *   key1: value1
 *   key2: value 2 with spaces
 *   ---
 *   본문...
 *
 * 반환: 키/값 record. frontmatter block 부재 또는 닫는 `---` 부재 시 null.
 */
export const parseFrontmatter = (
  raw: string,
): Record<string, string> | null => {
  // 첫 `---` 라인 검사 — BOM 허용.
  const head = raw.replace(/^﻿/, "");
  if (!head.startsWith("---")) return null;
  const afterOpen = head.slice(3);
  // 닫는 `---` 위치 — 라인 시작이어야 함.
  const closeMatch = afterOpen.match(/\r?\n---\s*(?:\r?\n|$)/);
  if (closeMatch === null || closeMatch.index === undefined) return null;
  const block = afterOpen.slice(0, closeMatch.index);
  const lines = block.split(/\r?\n/);
  const result: Record<string, string> = {};
  for (const line of lines) {
    // 빈 라인 skip. 주석(#)도 skip.
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();
    // 둘러싼 따옴표 제거 (yaml 표준 일부 답습 — 단순한 면만).
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key !== "") result[key] = value;
  }
  return result;
};

/**
 * OpenClaw `parseFrontmatterBool` (shared/frontmatter.ts) 답습 —
 * "true"/"false"/"1"/"0"/"yes"/"no" 케이스. 미지정 시 defaultValue.
 */
export const parseBool = (
  raw: string | undefined,
  defaultValue: boolean,
): boolean => {
  if (raw === undefined) return defaultValue;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return defaultValue;
};

/**
 * 스킬 인덱스 → 작동 컨텍스트(어댑터 시스템 채널) 주입용 문자열.
 * `disableModelInvocation: true` 는 제외 (LLM 자동 호출 금지 정책).
 * 비어 있으면 빈 문자열 — 호출자가 주입 skip.
 *
 * ★안정 조각이다 — 같은 스킬 집합이면 **바이트 동일**해야 한다(prompt-assembly
 * splitSystemContext). 여기 순서를 턴마다 변하는 값으로 정하지 마라.
 */
// ─── 능력 인덱스 스케일링 (ADR 2026-07-07-capability-index-scaling) ──────────
// 상한 K — 스킬/에이전트가 아무리 많아져도 상시 프롬프트 무게를 바운드. 하드코딩
// 상수(env 플래그로 빼지 않음 — future-config 안티패턴 회피). 총 ≤K 면 전부 표시
// (현행 동일·회귀 0), >K 면 상위 K + find_skills 검색 안내.
const SKILL_INDEX_CAP = 40;

/**
 * 인덱스의 **바이트** 상한 (2026-09-04).
 *
 * ★**개수 캡만으로는 안 묶인다** — 정태님 지적(*"스킬은 계속 추가될 수 있고 몇 개가
 *  들어갈지는 아무도 모른다"*)을 재다가 나왔다. 캡이 개수에만 걸려 있어서 **설명 길이는
 *  무제한**이었다. 실측: 39개 × 설명 5,000자 = **585,675B 인데 캡이 안 걸린다.**
 *  스킬 설명은 사용자·마켓이 쓰는 값이라 우리가 못 정한다 — 그러면 묶어야 할 축은
 *  개수가 아니라 바이트다([[project_hotpath_bound_preserve_record]] — 핫 워킹셋만 바운드).
 *
 * ★이 축은 **메모리 인덱스가 이미 배운 것**이다(`MEMORY_INDEX_CAP_BYTES`). 같은 종류의
 *  «매 턴 실리는 목록» 인데 한쪽만 바이트로 묶여 있었다.
 *
 * ★**숫자는 지어내지 않았다** — 현행 개수 캡(40)에 실측 평균 설명 길이(번들 10개
 *  6,498B ≈ 650B/개)를 곱하면 **약 26,000B** 다. 25,600B 는 *"오늘 동작을 바꾸지 않으면서
 *  바이트 축을 닫는"* 값이다. 평균보다 긴 설명을 쓰는 설치에서만 먼저 걸린다.
 * ★칸마다 다른 값을 줄지는 **안 쟀다** — 자식의 프롬프트 예산이 더 빠듯한 건 맞지만
 *  근거 없이 숫자를 나누지 않는다(이 파일의 옛 12·16 이 그렇게 생겼다).
 */
const SKILL_INDEX_CAP_BYTES = 25_600;

/**
 * `find_skills` 한 응답의 최대 항목 수.
 *
 * ★**잘리면 잘렸다고 말한다** — 이 상한 자체는 응답 크기를 묶는 것이고, 조용히 자르면
 *  모델이 «전체를 봤다» 고 믿는다(적대 검토 P-3: 122개 도달인데 «122개(전체)» 라 적고
 *  50줄만 줬다). 넘치면 «N개 더 있습니다 — query 로 좁히세요» 를 붙인다.
 */
export const FIND_SKILLS_MAX = 50;

// 사용빈도 랭킹 재료 — skill_usage(일반 store 테이블, 아래 invoke_skill 이 채움). 코어는
// opportunistic read(빈 테이블·미초기화 시 무랭킹 폴백).
const skillUsageRank = (): Map<string, number> => {
  try {
    return new Map(
      listSkillUsage({ limit: 500 }).map((r) => [r.skillName, r.invokeCount]),
    );
  } catch {
    return new Map();
  }
};

/**
 * 인덱스 본문.
 *
 * ★`turn` 을 주면 **그 칸에 닿는 스킬만** 싣는다(frontmatter `reach`, 기본 = 전부).
 *  근거는 헌법 역할 분할과 같다 — 번들 스킬 다수는 트리거가 *«사용자가 이렇게 말하면»*
 *  인데 **자식에겐 사용자 발화가 없다.** 부모가 준 지시 한 건만 있다. 그런 스킬의 설명을
 *  매 호출 싣는 건 크기 이전에 **발동 조건이 성립하지 않는 텍스트**를 보내는 것이다.
 * ★**발견을 막지는 않는다** — `find_skills` 는 전 칸이 전부를 검색하고 `invoke_skill` 도
 *  그대로다. 이건 «미리 실어 보낼 값이 있나» 이지 «쓸 수 있나» 가 아니다.
 * ★`turn` 생략 = 종전 그대로(전부). 옛 호출부·검사가 안 깨진다.
 */
export const formatSkillIndex = (
  skills: ReadonlyArray<Skill>,
  turn?: TurnKind,
): string => {
  const invocable = skills.filter((s) => skillVisibleTo(s, turn));
  // ★**가려진 개수를 자식에게 알리지 않는다** (2026-09-04 정태님 반문: *"가려진 게 있다는
  //  걸 자식이 알 이유가 있어?"*). 한 판 전엔 «N개가 더 있다» 를 한 줄 실었는데, 근거로
  //  든 선례(자가성장 제안이 캡 밖으로 밀려나 5주간 안 보임)가 **이 자리엔 안 맞았다** —
  //  거기서 가려진 건 *비서가 했어야 할 일* 이고, 여기서 가려진 건 *자식이 완료할 수 없는
  //  절차* 다.
  // ★그리고 **탈출구는 부모가 쓴다.** 부모가 위임 프롬프트에 이름을 대면 자식이
  //  `invoke_skill` 을 부른다 — 자식이 그 스킬의 **존재를 발견할 필요가 없다.**
  //  필요가 생기면 «필요» 를 보고하면 되고(헌법이 이미 시킨다) 카탈로그 이름은 안 든다.
  //  행동으로 이어지지 않는 정보를 매 호출 싣지 않는다.
  if (invocable.length === 0) return "";
  // 헤더 다음 한 줄 — codex 측에 invoke 도구 이름 명시. sysprompt L18-22 의
  // "하네스 라우팅 — 적합 스킬 호출" 추상 지시를 *도구 이름* 으로 구체화.
  const header = `## 사용 가능 스킬\n\n적합한 스킬을 발견하면 \`invoke_skill({name})\` 도구로 본문 (frontmatter+가이드) 을 로드한 뒤 그 본문에 따라 행동하세요.`;
  const fmt = (list: ReadonlyArray<Skill>) =>
    list.map((s) => `- ${s.name}: ${s.description}`).join("\n");
  // 캡 이하 — 전부 표시(현행과 동일, 회귀 0). ★개수 **와** 바이트 둘 다 넘지 않아야 한다.
  if (
    invocable.length <= SKILL_INDEX_CAP &&
    Buffer.byteLength(fmt(invocable), "utf8") <= SKILL_INDEX_CAP_BYTES
  ) {
    return `${header}\n\n${fmt(invocable)}`;
  }
  // 캡 초과 — 사용빈도순 상위 K + 검색 안내(상시 무게 바운드). Array.sort 안정정렬로
  // 동점은 입력(discover) 순서 유지.
  // ★빈도는 **선정에만** 쓰고 **표시는 discover 순서**로 되돌린다 (2026-07-30):
  //  이 인덱스는 이제 시스템 채널(프리픽스 캐시 대상)에 실린다. 빈도순 그대로 렌더하면
  //  invoke_skill 한 번이 카운트를 올려 다음 턴 문자열이 달라지고 — 스킬이 캡을 넘는
  //  순간부터 — "스킬을 쓴 턴 다음 턴"마다 30KB 캐시가 통째로 깨진다. 선정 집합이
  //  바뀔 때만 문자열이 바뀌게 하면 무효화가 실제 변화에만 국한된다.
  const usage = skillUsageRank();
  const order = new Map(invocable.map((s, i) => [s.name, i]));
  // 빈도순으로 고르되 **개수와 바이트 둘 다** 지킨다. 한 줄이 통째로 상한을 넘으면
  // 그 줄은 안 넣는다(반쪽 설명을 싣느니 검색으로 보낸다 — 잘린 설명은 오독을 만든다).
  const picked: Skill[] = [];
  let bytes = 0;
  for (const s of [...invocable].sort(
    (a, b) => (usage.get(b.name) ?? 0) - (usage.get(a.name) ?? 0),
  )) {
    if (picked.length >= SKILL_INDEX_CAP) break;
    const lineBytes = Buffer.byteLength(`- ${s.name}: ${s.description}\n`, "utf8");
    if (bytes + lineBytes > SKILL_INDEX_CAP_BYTES) continue;
    picked.push(s);
    bytes += lineBytes;
  }
  const top = picked.sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0));
  const rest = invocable.length - top.length;
  return `${header}\n\n자주 쓰는 ${top.length}개만 표시합니다. 나머지 ${rest}개는 \`find_skills\` 로 검색하세요(인자 없이 부르면 전체 목록).\n\n${fmt(top)}`;
};

/** 스킬 이름 → SKILL.md 경로 + raw 본문(frontmatter 포함). 매 호출 fs read · 미발견 시 undefined. 우선순위는 아래 한 곳. */
export const getSkillFile = async (
  name: string,
  cwd: string = process.cwd(),
): Promise<{ filePath: string; body: string } | undefined> => {
  const skills = await discoverSkills(cwd);
  const candidates = skills.filter((s) => s.name === name);
  if (candidates.length === 0) return undefined;
  // 우선순위 (2026-06-06 갱신, dedupeWithShadows 와 동일):
  //   project > user(home) > plugin > builtin (=appRoot/skills).
  // discoverSkills 기본 deduped 라 candidates.length===1 인 경우가 대부분 (find 들이
  // 사실상 redundant). dedupe=false escape hatch 시 명시 우선순위로 안전 선택.
  const project = candidates.find((s) => s.source === "project");
  const user = candidates.find((s) => s.source === "user");
  const plugin = candidates.find((s) => s.source === "plugin");
  const builtin = candidates.find((s) => s.source === "builtin");
  const chosen = project ?? user ?? plugin ?? builtin ?? candidates[0]!;
  try {
    return { filePath: chosen.filePath, body: await fs.readFile(chosen.filePath, "utf8") };
  } catch {
    return undefined;
  }
};

// ─── invoke_skill MCP server (V7.1) ──────────────────────────────────────
// 비표준 위치 paradox 해소: Claude Agent SDK 는 자체 표준 위치(`.claude/skills/`)만
// 자동 발견 — tiguclaw 번들 `plugins/<plugin>/skills/` 는 못 봄.
// claude 어댑터에도 본 in-process MCP server 를 등록해 codex 와 능력 동등 보장.
// codex 어댑터(V7.8~)도 본 server 를 bridge 등록해 invoke_skill 노출 — file-ops-mcp
// 중복 정의는 V7.8 에 제거됨(단일 정의 = skill-registry).
//
// V9.3 — 싱글톤 → `createSkillInvokeMcpServer(cwd)` factory 로 전환. 싱글톤은
// tool 핸들러가 `getSkillBody(name)` 를 cwd 없이 호출 → `process.cwd()` 해석되어,
// 스킬 인덱스(`discoverSkills(input.cwd)`)와 invoke 가 input.cwd≠process.cwd() 시
// 비대칭(인덱스엔 보이는 project 스킬을 invoke 가 미발견). spawn_agent factory 패턴을
// 미러해 cwd 를 클로저로 받아 인덱스↔invoke cwd 정합 보장.

const okText = (text: string) => ({
  content: [{ type: "text" as const, text }],
});
const errText = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: true,
});

/**
 * invoke_skill MCP server 팩토리 (claude/codex/openai 공통).
 *  - cwd: 스킬 본문 해석 기준 디렉터리. 스킬 인덱스(`discoverSkills(cwd)`)와 동일
 *    cwd 를 받아 인덱스↔invoke 정합 보장. 미지정 시 `process.cwd()` (회귀 0).
 *  - ctx: 텔레메트리 상관 컨텍스트(채널·thread·어댑터). 지정 시 핸들러 성공 분기에서
 *    generic `skill.invoked` 이벤트를 발행한다(단일 지점 = 세 어댑터 자동 parity,
 *    contract §2.3). **미지정 시 발행 skip = 하위호환·회귀 0** (ctx 안 넘기는 기존
 *    호출 경로는 무영향). 발행은 never-throw 로 감싸 invoke_skill 도구 응답·데몬을
 *    절대 못 깨게(관측 best-effort, turn_done 발행 패턴 답습).
 *
 * V9.3 — 싱글톤 → factory. tool 핸들러가 `getSkillBody(name, cwd)` 로 cwd 전달.
 * spawn_agent 의 `createSpawnAgentMcpServer` factory 패턴 답습.
 */
export const createSkillInvokeMcpServer = (
  cwd: string = process.cwd(),
  ctx?: {
    channel: ChannelName;
    threadKey: string;
    adapter: "claude" | "codex" | "openai" | ExecutorId;
    /**
     * 이 턴의 칸 — `find_skills` 가 **자기 칸 스킬만** 돌려주기 위해 쓴다.
     *
     * ★생략하면 전부(종전 그대로). 옛 호출부·검사가 안 깨진다.
     */
    turn?: TurnKind;
  },
): McpSdkServerConfigWithInstance => {
  const skillInvokeTool = tool(
    "invoke_skill",
    "발견된 스킬의 SKILL.md raw 본문 (frontmatter 포함) 을 반환합니다. 사용 가능 스킬 인덱스는 작동 컨텍스트의 `## 사용 가능 스킬` 섹션에 이미 실려 있습니다. **`path`(폴더 경로)를 주면 그 폴더의 `skills/` 기준으로 스킬을 찾습니다 — 다른 프로젝트/폴더 전용 스킬을 '들어가지 않고' 그 자리에서 사용할 때. 그 폴더에 무슨 스킬이 있는지는 project_capabilities 로 먼저 확인하세요. 미지정 시 현재 컨텍스트 기준.**",
    {
      name: z.string().min(1),
      path: z.string().optional(),
    },
    async (args) => {
      try {
        // ★path(2026-07-07) — 지정 시 그 폴더 기준으로 스킬 발견(상대경로는 현재 cwd
        // 기준 절대화). 마스터가 enter 없이 임의 폴더 전용 스킬을 per-call 로 사용.
        // 미지정 시 현재 cwd(회귀 0). V9.3 — 인덱스(discoverSkills(cwd))와 동일 컨텍스트.
        const resolveCwd =
          args.path !== undefined ? path.resolve(cwd, args.path) : cwd;
        const found = await getSkillFile(args.name, resolveCwd);
        if (found === undefined) {
          return errText(`스킬 '${args.name}' 미발견.`);
        }
        // ★기준 폴더를 같이 준다 — 스킬 본문은 `references/…`·`scripts/…` 를 **상대경로**로 가리키는데, 번들 스킬은 앱 폴더에 있어
        //  작업 폴더(홈) 기준 Read 가 실패했다(2026-10-09 적대 검토). Claude Code 도 같은 줄을 준다.
        const body = `Base directory for this skill: ${path.dirname(found.filePath)}\n\n${found.body}`;
        // 텔레메트리 — 성공 호출(body !== undefined)만 generic skill.invoked 발행.
        // ctx 미지정 시 skip(회귀 0). never-throw — 관측 실패가 도구 응답·데몬을
        // 절대 못 깨게(turn_done 발행 best-effort 패턴 답습). 코어는 어느 스킬인지
        // 모름(generic) — 홈 observer 플러그인이 구독할 수 있는 공개 이벤트(단방향).
        if (ctx !== undefined) {
          // ★횟수 기록은 코어가 한다 (2026-10-15 릴리스 적대 검토 F2). 종전엔 자가성장 플러그인이 이 이벤트를 받아
          //  적었는데, 그 플러그인을 기본 꺼짐으로 바꾸자 기록이 통째로 멈췄다 — 스킬 인덱스 사용빈도 순서와
          //  `find_skills` 랭킹이 이 표를 읽는다. 기록 실패는 도구 응답을 깨지 않는다(관측 best-effort).
          try {
            recordSkillInvocation(args.name, Date.now());
          } catch {
            // 저장소 미준비·쓰기 실패 — 랭킹이 한 번 덜 오를 뿐이다.
          }
          try {
            getEventBus().publish({
              type: "skill.invoked",
              ts: Date.now(),
              payload: {
                name: args.name,
                channel: ctx.channel,
                threadKey: ctx.threadKey,
                adapter: ctx.adapter,
              },
            });
          } catch {
            // 발행 실패 무시 — 관측 best-effort. 스킬 실행 결과는 그대로 반환.
          }
        }
        return okText(body);
      } catch (e) {
        return errText(e instanceof Error ? e.message : String(e));
      }
    },
  );

  // find_skills — 인덱스에 안 실린 스킬을 이름/키워드로 찾는다
  // (ADR 2026-07-07-capability-index-scaling). 부분일치(임베딩 없음), 사용빈도순.
  // throw 0(에러텍스트). cwd 는 인덱스와 동일 소스라 인덱스↔검색 정합.
  //
  // ★**`query` 를 선택 인자로 열었다** (2026-09-04 정태님 지적). 종전엔 `min(1)` 이라
  //  **열거가 불가능**했다 — 키워드를 알아야 찾는데, 무엇이 있는지 모르면 키워드를 못 짠다.
  //  인덱스가 전부를 보여주던 때는 그 순환이 안 보였지만, 역할 범위로 인덱스가 칸마다
  //  줄어든 순간(같은 날) **자식은 자기가 뭘 쓸 수 있는지 알 방법이 0이 됐다.**
  //  ★새 도구(`list_skills`)를 만들지 않았다 — 도구 설명은 매 턴 실리고 이미 25.6KB 다.
  //   같은 물음("무엇이 있나")에 도구가 둘이면 모델이 고르는 데 턴을 버린다.
  // ★**검색도 `reach` 를 탄다 — 인덱스와 같은 규칙이다** (2026-09-04 정태님: *"비서도
  //  마찬가지고"*). 첫 판은 «인덱스는 미리 알림, 검색은 닿는 길» 이라며 검색을 안 걸렀는데,
  //  **앞뒤가 안 맞았다**: `reach` 를 `main` 으로 준 근거가 *"그 칸에선 절차를 완료할 수
  //  없다"* 였다(승인받을 사용자가 없다 · 그 도구가 등록되지 않는다). 완료할 수 없는 절차를
  //  검색에 띄우면 자식은 8KB 본문을 로드하고 따라가다 마지막에 막힌다 — 그건 «닿는 길» 이
  //  아니라 **막다른 길**이다.
  // ★**규칙은 하나다 — 모든 칸이 자기 칸 것만 본다.** 비서는 최상단이라 결과가 전부이지만
  //  예외를 두지 않는다(예외를 두면 그게 곧 두 번째 규칙이다).
  // ★**탈출구는 `invoke_skill(name)`** — 거긴 게이트가 없다. 자식이 **스스로 찾을 때** 는
  //  자기 칸 것만 나오고, **부모가 이름을 대면** 그대로 로드된다. 표시가 잘못 붙어도 사람·
  //  부모가 이름을 대면 닿으므로, 자동 발견만 막고 명시 지정은 남기는 «되돌릴 수 있는» 쪽이다.
  const findSkillsTool = tool(
    "find_skills",
    "**이 자리에서 쓸 수 있는** 스킬을 찾습니다. **query 를 생략하면 전체 목록**(이름+설명)을 돌려주니, 무엇을 쓸 수 있는지 모를 때 먼저 이렇게 부르세요. query 를 주면 낱말(공백 단위) 중 하나라도 이름·설명에 걸리는 것을, 걸린 낱말 수 → 사용빈도순으로 돌려줍니다. 찾은 뒤 invoke_skill 로 로드하세요.",
    { query: z.string().optional() },
    async (args) => {
      try {
        const invocable = (await discoverSkills(cwd)).filter((s) => skillVisibleTo(s, ctx?.turn));
        // ★낱말 단위(2026-11-24 ⑥) — 하나라도 걸리면 후보, 걸린 수 → 사용빈도 순. 빈 질의 = 전체(종전).
        const terms = queryTerms(args.query);
        const scored = invocable
          .map((s) => ({ s, hits: terms.length === 0 ? 0 : termHits(skillSearchText(s), terms) }))
          .filter((x) => terms.length === 0 || x.hits > 0);
        if (scored.length === 0) {
          return errText(`'${args.query ?? ""}' 에 매칭되는 스킬이 없습니다.`);
        }
        const usage = skillUsageRank();
        scored.sort(
          (a, b) => b.hits - a.hits || (usage.get(b.s.name) ?? 0) - (usage.get(a.s.name) ?? 0),
        );
        const matched = scored.map((x) => x.s);
        const q = terms.join(" ");
        const shown = matched.slice(0, FIND_SKILLS_MAX);
        const lines = shown.map((s) => `- ${s.name}: ${s.description}`);
        // ★**잘렸으면 잘렸다고 말한다** (2026-09-04 적대 검토 P-3). 종전엔 50건에서 자르면서
        //  머리말이 «N개(전체)» 라고 했다 — 모델이 «다 봤다» 고 믿는다. 열거 경로를 연 이유가
        //  «무엇이 있는지 모르면 키워드를 못 짠다» 였는데, 그 순환이 0 → 50 으로 옮겨졌을 뿐이고
        //  라벨이 거짓이라 **더 나빴다**. 잘렸으면 좁히는 법을 같이 준다(막다른 길 금지).
        const rest = matched.length - shown.length;
        const tail = rest > 0 ? `\n\n… ${rest}개 더 있습니다 — query 로 좁혀서 다시 부르세요.` : "";
        return okText(
          (q === ""
            ? `사용 가능 스킬 ${matched.length}개${rest > 0 ? ` 중 ${shown.length}개` : "(전체)"}:\n${lines.join("\n")}`
            : `'${args.query}' 매칭 스킬 ${matched.length}개${rest > 0 ? ` 중 ${shown.length}개` : ""}:\n${lines.join("\n")}`) + tail,
        );
      } catch (e) {
        return errText(e instanceof Error ? e.message : String(e));
      }
    },
  );

  return coreMcpServer({
    name: "skills",
    version: "1.1.0",
    tools: [skillInvokeTool, findSkillsTool],
  });
};

/**
 * SDK 빌트인 스킬 도구 이름 — **여기가 정의점**이다(어댑터가 다시 적지 않는다).
 * `SHELL_TOOL_NAMES`·`SDK_TODO_TOOL_NAMES` 와 같은 수법.
 *
 * ★왜 막는가 (2026-08-15, 사용자 확정): SDK `Skill` 은 우리 스킬 인덱스가 아니라 **claude
 *  자기 자산**(`.claude/skills` + SDK 번들)을 본다. 그런데 tiguclaw 의 스킬 범위는 **의도적으로
 *  Claude 영역을 포함하지 않는다** — 가져오고 싶으면 `claude-wrapper-sync` 스킬로 래핑하는
 *  것이 정식 경로다. 그 스킬 §0 이 이유를 적어놨다: Claude Code 스킬은 `CLAUDE.md` 컨텍스트를
 *  전제하므로 **그냥 복사하면 겉돈다**. 래핑은 복사가 아니라 `PROJECT.md` 로의 **맥락 이전**이고,
 *  그래야 codex·openai 에서도 같은 맥락이 선다.
 *
 * ★즉 `Skill` 을 열어두면 claude 만 그 경계를 우회한다(실측 6건 중 5건). 같은 요청이 어댑터에
 *  따라 다르게 도는 것이고(#2 위반), 래퍼가 하는 맥락 이전도 건너뛴다. 게다가 claude 의 스킬
 *  사용이 `skill_usage` 통계에서 통째로 빠진다(실측: `invoke_skill` 33건이 전부 codex).
 *  덤으로 두 경로 공존이 만든 오호출도 있었다 — `Skill(skill=mcp__file-ops__Grep)`.
 *
 * ★잃는 것은 **SDK 번들 스킬**뿐이고 오늘 기준 `claude-api` 하나다(924KB·65파일, Anthropic 이
 *  SDK 버전마다 갱신하는 "Claude API 로 앱 만들기" 레퍼런스). 우리가 사본을 들면 벤더 문서를
 *  재구현하는 것이고(원칙 5) 그 사본은 늙는다 — 그 스킬 자체가 "네 사전 지식은 낡았다" 를
 *  경고하는 문서다. 그래서 **tiguclaw 능력이 아니라 Claude Code 제품 지식**으로 보고 경계 밖에
 *  둔다. 되돌리기는 이 배열에서 한 줄 빼면 된다.
 */
export const SDK_SKILL_TOOL_NAMES = ["Skill"] as const;
