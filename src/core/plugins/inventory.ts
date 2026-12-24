/**
 * Plugin Inventory V1 — 5 카테고리 통합 walk + LLM/사용자 포맷터.
 * contract `_workspace/phaseB_inventory_architect_contract.md` §2 §3.
 *
 * 단방향 import: memory.ts 가 본 모듈을 import (역방향 0 — 순환 import 회피).
 * 격리 try/catch: 한 영역의 실패가 다른 영역에 전파 X.
 * 부재 디렉토리/파일 silent skip — `enabled = true` 디폴트 (외부 plugin 만 cross-ref).
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { appRoot, getPaths } from "../paths.js";
import { discoverSkills } from "../llm-runtime/capabilities/skill-registry.js";
import { discoverAgents } from "../llm-runtime/capabilities/agent-registry.js";
import { discoverEndpoints, type Endpoint } from "../entry/endpoint-registry.js";
import {
  discoverCommands,
  discoverCommonProjectCommands,
  BUILTIN_COMMANDS,
  type Command,
} from "../entry/command-registry.js";
import { isModuleDisabled } from "../settings.js";
import { listHooksForInventory, type HookInventoryItem } from "../entry/hook-runner.js";
import { translate } from "../i18n.js";

/**
 * 메모리 MCP 가 내보내는 도구 이름 — **정의점에서 가져온다.**
 *
 * ★지연 로드인 이유: `memory-mcp.ts` 가 이 모듈을 import 한다(위 단방향 규약). 정적으로
 *  되받으면 순환이다. 이름을 여기 다시 적는 대신 그 방향만 늦춘다
 *  (`settings.setLocale` 이 i18n 을 가져오는 것과 같은 수법).
 */
const memoryToolNames = (): string[] => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const m = createRequire(import.meta.url)("../memory-mcp.js") as {
      memoryToolNames: () => string[];
    };
    return m.memoryToolNames();
  } catch {
    return []; // 못 가져오면 **빈 목록** — 지어내지 않는다(틀린 이름보다 없는 게 낫다).
  }
};

export type PluginCategory =
  | "channel"
  | "external_plugin"
  | "skill"
  | "agent"
  | "mcp"
  | "endpoint"
  | "command"
  | "hook";

/**
 * 3 layer — 사용자 멘탈 모델: 개발 레포가 *in-tree* 로 들고 있는가, 외부가 떠 있는 걸 *발견* 만 하는가, 그도 저도 아닌 코어 *메타 인프라* 인가.
 * - meta_infra: tiguclaw 운영 자체에 의존하는 외부 메타 도구 (V1 hardcode: harness)
 * - in_tree: tiguclaw 개발 레포가 직접 들고 있는 dogfood plugin — repo working tree 안에 위치
 *   (Phase B Must #2 install 메커니즘 진입 시 `installed` layer 동반 추가 — 2026-05-16 결정 노트)
 * - discovered: 외부 install, 데몬이 자동 발견. 능력 카탈로그만.
 */
export type PluginLayer = "meta_infra" | "in_tree" | "discovered";

export interface PluginEntry {
  category: PluginCategory;
  layer: PluginLayer;
  name: string;
  description?: string;
  source: string; // 절대 경로 또는 "in-process:<id>"
  enabled: boolean; // (b) 만 settings cross-ref. 그 외 항상 true (V1).
  /**
   * ★제품의 일부인가 = **끄기 대상이 아닌가**(manifest `tiguclaw.core`, 2026-08-26).
   * **번들에서만 채운다** — 유효성을 선언이 아니라 **위치**로 판정하기 때문이다
   * (설치된 플러그인이 자기를 코어라 선언해도 코어가 되지 않는다).
   */
  core?: boolean;
  /** 끄면 지금 보고 있는 화면이 사라지는가 — 막지 않고 **확인을 받는 근거**. */
  selfReferential?: boolean;
  metadata?: Record<string, unknown>;
}

export interface InventoryResult {
  channel: PluginEntry[];
  external_plugin: PluginEntry[];
  skill: PluginEntry[];
  agent: PluginEntry[];
  mcp: PluginEntry[];
  endpoint: PluginEntry[];
  command: PluginEntry[];
  hook: PluginEntry[];
  generatedAt: number;
}

// ─── 내부 유틸 ───────────────────────────────────────────────────────────

/** 인용부호(작은/큰) 제거 — 값 그대로면 통과. */
const stripQuotes = (val: string): string => {
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    return val.slice(1, -1);
  }
  return val;
};

/**
 * 컨텍스트메뉴 외부 기여 — 항목 원시 스키마 (`_workspace/context-menu_architect_contract.md`
 * §2.1 §2.3). 스킬 frontmatter 선언 형식은 `on`/`label`(+선택 danger/group/icon) 만 —
 * **`action` 은 여기서 절대 읽지 않는다**: 스킬 기여의 실행 action 은 항상 `invoke_skill`
 * (그 스킬명, 집계기 http-bridge 가 고정) — frontmatter 가 임의 action 을 지정할 방법
 * 자체가 없다(구조적 화이트리스트, §2.4 보안).
 */
export interface ContextMenuItemRaw {
  on: string; // ctx.type 매칭 키 (예: "session" | "job" | ...)
  label: string;
  danger?: boolean;
  group?: string;
  icon?: string;
  /** 이 확장자의 대상에서만 보인다(소문자·점 없음). 적지 않았으면 없음 = 모든 대상. */
  ext?: string[];
}

/**
 * `ext:` 값 → 확장자 목록. `pptx, ppt` · `[.PPTX, "ppt"]` 를 받는다. 쓸 수 있는 것이 하나도 없으면 null —
 * 부르는 쪽이 **그 항목을 뺀다**(잘못 적은 조건이 «모든 파일» 로 넓어지지 않게, 2026-12-22 설계 §4.4).
 */
const parseExtList = (raw: string): string[] | null => {
  let v = raw.replace(/(^|\s)#.*$/, "").trim(); // YAML 주석
  if (v.startsWith("[") !== v.endsWith("]")) return null; // 여러 줄로 이어진 목록 — 한 줄만 읽으면 일부만 맞는다
  if (v.startsWith("[")) v = v.slice(1, -1);
  const exts = v
    .split(",")
    .map((t) => t.trim().replace(/^["']+|["']+$/g, "").trim().replace(/^\./, "").toLowerCase())
    .filter((t) => /^[\p{L}\p{N}_+-]+$/u.test(t));
  return exts.length > 0 ? [...new Set(exts)] : null;
};

/**
 * frontmatter `context-menu:` 중첩 리스트 정규식 파싱. yaml lib 0(계약 제약).
 * 지원 shape 은 딱 하나만:
 *   context-menu:
 *     - on: session
 *       label: "이 세션 요약"
 *       danger: false
 *     - on: job
 *       label: "실패 로그 분석"
 *       ext: log, txt          (선택 — 한 줄에 쉼표로)
 * 리스트 밖 최상위 라인(들여쓰기 0) 도달 시 종료. 항목 단위 개별 skip(파일 전체 drop
 * 아님) — `on`/`label` 둘 다 비어있지 않아야 유효. 파싱 실패는 빈 배열(never-throw).
 * `ext` 를 적었는데 읽을 수 없으면 그 항목을 빼고 `onDrop` 으로 이유를 알린다.
 */
const parseContextMenuBlock = (
  frontmatterBody: string,
  onDrop: (reason: string) => void,
): ContextMenuItemRaw[] => {
  const items: ContextMenuItemRaw[] = [];
  try {
    let inList = false;
    let current: Record<string, string> | null = null;
    let itemIndent = 0;
    /** `key: value` 한 줄. 값이 빈 `ext:` 는 «적지 않음» 과 달라서 빈 글자로 남긴다. */
    const readKey = (into: Record<string, string>, text: string): void => {
      const kv = text.match(/^([\w-]+)\s*:\s*(.+?)\s*$/);
      if (kv) into[kv[1]!] = stripQuotes(kv[2]!);
      else if (/^ext\s*:\s*$/.test(text)) into.ext = "";
    };
    const flush = (): void => {
      if (current === null) return;
      const on = (current.on ?? "").trim();
      const label = (current.label ?? "").trim();
      const c = current;
      current = null;
      const ext = c.ext === undefined ? undefined : parseExtList(c.ext);
      if (ext === null) {
        onDrop(`«${label || on}» 항목의 ext 를 읽을 수 없음(${JSON.stringify(c.ext)}) — 한 줄에 쉼표로 적어야 합니다(예: ext: md, txt)`);
        return;
      }
      if (on === "" || label === "") return; // 필수 필드 결여 — 항목 skip.
      const item: ContextMenuItemRaw = { on, label };
      if (ext !== undefined) item.ext = ext;
      if (c.danger !== undefined) {
        const d = c.danger.trim().toLowerCase();
        if (d === "true") item.danger = true;
        else if (d === "false") item.danger = false;
      }
      if (c.group !== undefined && c.group.trim() !== "") item.group = c.group.trim();
      if (c.icon !== undefined) {
        const ic = c.icon.trim();
        if (ic !== "" && ic.length <= 8) item.icon = ic; // 이모지/문자 1개 — 과도한 값은 조용히 생략.
      }
      items.push(item);
    };
    for (const rawLine of frontmatterBody.split(/\r?\n/)) {
      if (!inList) {
        if (/^context-menu\s*:\s*$/.test(rawLine)) inList = true;
        continue;
      }
      if (/^\S/.test(rawLine)) {
        // 들여쓰기 0 라인 도달 — context-menu 리스트 섹션 종료.
        flush();
        inList = false;
        continue;
      }
      const itemStart = rawLine.match(/^(\s*)-\s*(.*)$/);
      if (itemStart) {
        // `ext:` 를 적은 항목보다 더 들어간 `- md` 는 여러 줄 목록이지 새 항목이 아니다 — 새 항목으로 보면 뒤의 on·label 이
        //  조건 없는 항목이 된다. 값이 아니라 **들여쓰기**로 가른다(`ext: # 메모` 처럼 값 자리에 다른 것이 있어도 같다).
        if (current !== null && current.ext !== undefined && itemStart[1]!.length > itemIndent) continue;
        flush();
        current = {};
        itemIndent = itemStart[1]!.length;
        readKey(current, itemStart[2]!);
        continue;
      }
      if (current !== null && /^\s/.test(rawLine)) readKey(current, rawLine.trimStart());
    }
    flush();
  } catch {
    return [];
  }
  return items;
};

/** frontmatter `name`/`description`(+선택 `context-menu`) 정규식 추출. 외부 yaml lib 0. */
const parseFrontmatter = (
  filePath: string,
  onMenuDrop: (reason: string) => void,
): { name?: string; description?: string; contextMenu?: ContextMenuItemRaw[] } => {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return {};
    const out: { name?: string; description?: string; contextMenu?: ContextMenuItemRaw[] } = {};
    for (const line of m[1]!.split(/\r?\n/)) {
      const kv = line.match(/^(name|description)\s*:\s*(.+?)\s*$/);
      if (!kv) continue;
      const key = kv[1] as "name" | "description";
      out[key] = stripQuotes(kv[2]!);
    }
    const contextMenu = parseContextMenuBlock(m[1]!, onMenuDrop);
    if (contextMenu.length > 0) out.contextMenu = contextMenu;
    return out;
  } catch {
    return {};
  }
};

const safeReadJson = (p: string): unknown | undefined => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
};

const safeReaddir = (p: string): string[] => {
  try {
    return fs.readdirSync(p, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
};

// ─── (a) 채널 ─────────────────────────────────────────────────────────────

const collectChannels = (repoRoot: string): PluginEntry[] => {
  const root = path.join(repoRoot, "plugins");
  const out: PluginEntry[] = [];
  for (const dir of safeReaddir(root)) {
    try {
      const pluginDir = path.resolve(root, dir);
      const pkg = safeReadJson(path.join(pluginDir, "package.json")) as
        | { tiguclaw?: Record<string, unknown> }
        | undefined;
      const m = pkg?.tiguclaw;
      if (!m || typeof m !== "object") continue;
      const marker = m as {
        kind?: string | string[];
        name?: string;
        schemaVersion?: number;
        entry?: string;
        core?: boolean;
      };
      // kind 는 문자열 또는 배열(예 http-bridge: ['channel','observer']) — 정규화해 검사.
      const kinds = Array.isArray(marker.kind)
        ? marker.kind
        : marker.kind !== undefined
          ? [marker.kind]
          : [];
      if (!kinds.includes("channel")) continue; // 채널이 아니면 여기선 스킵(아래 번들 walker 가 담음).
      if (typeof marker.name !== "string") continue;
      out.push({
        category: "channel",
        layer: "in_tree", // <repo>/plugins/* — 위치 자체가 in-tree dogfood
        name: marker.name,
        source: pluginDir,
        // 사용자 비활성(ADR 2026-07-17 §5.6 MVP) — loadPlugins 스킵 대상과 **같은 함수**를
        // 쓴다(v0.40.0 F2 — 종전엔 각자 판정해서 코어를 한쪽만 봤다). "disabled" ≠ "inactive".
        enabled: isModuleActive(marker.name),
        ...(marker.core === true ? { core: true } : {}),
        ...(isSelfReferentialModule(marker.name) ? { selfReferential: true } : {}),
        metadata: {
          kind: kinds.join(", "),
          schemaVersion: marker.schemaVersion,
          entry: marker.entry,
        },
      });
    } catch {
      // 한 plugin 실패 무시.
    }
  }
  return out;
};

/**
 * ★번들 플러그인 이름 → **끄기 대상이 아닌가**(manifest `tiguclaw.core`, 2026-08-26).
 *
 * 종전엔 이 판정이 **손 목록 두 벌**이었다 — `plugins/http-bridge/index.ts` 의
 * `CRITICAL_MODULE_NAMES` 와 그것을 베낀 `packages/dashboard/js/view-providers.js` 의 미러
 * (그 미러 주석이 스스로 *"드리프트된 경우 대비"* 라고 적고 있었다). 이제 **선언**으로 읽는다.
 *
 * ★**레포 `plugins/` 만 본다** — 유효성을 선언이 아니라 **위치**로 판정한다. 설치된
 *  플러그인이 `core:true` 를 적어도 여기 안 걸린다(자기 선언은 검증할 수 없다).
 */
const bundledManifestBlocks = (): Array<Record<string, unknown>> => {
  const root = path.join(appRoot(), "plugins");
  const out: Array<Record<string, unknown>> = [];
  for (const dir of safeReaddir(root)) {
    const pkg = safeReadJson(path.join(root, dir, "package.json")) as
      | { tiguclaw?: Record<string, unknown> }
      | undefined;
    const m = pkg?.tiguclaw;
    if (m !== undefined && typeof m === "object" && typeof m["name"] === "string") out.push(m);
  }
  return out;
};

/**
 * **매니페스트를 아예 못 읽은 번들 디렉터리** — 그래도 폴더 이름은 예약한다.
 *
 * ★사고(2026-08-31, 적대 검토 F6): `bundledDeclaredNames` 의 선언이 *"깨진 번들은 그 이름으로
 *  들어올 가장 좋은 순간이라 오히려 더 막혀야 한다"* 인데, 실측하니 **절반만** 참이었다 —
 *  스키마 미통과(`entry` 없음)는 막았지만 **JSON 이 깨졌거나 `tiguclaw` 블록이 없으면**
 *  그 디렉터리가 아예 없는 것이 돼 이름이 열렸다. 그런데 현실에서 더 흔한 깨짐은
 *  후자다(중단된 `/update` · `copy-dist-assets` 중 디스크 참 · 부분 쓰기).
 *  덜 흔한 깨짐이 더 흔한 깨짐보다 더 보호받고 있었다.
 *
 * ★폴더 이름은 **디스크에 이미 있는 값**이다 — 새 목록을 만드는 게 아니다. 이름과 폴더가
 *  다른 번들이 있지만(`cli-channel`→`cli`), 매니페스트를 못 읽으면 그 대응을 알 길이
 *  없으므로 **아는 것으로 막는다**(그래서 깨진 `cli-channel` 은 `cli` 를 못 지킨다 —
 *  아는 한계다).
 *
 * ★술어는 *"디렉터리인가"* 가 **아니라** *"플러그인이려고 한 흔적이 있나"* 다
 *  (2026-08-31, 적대 검토 5R F2). 처음엔 디렉터리면 다 가져갔는데, 그러면 `plugins/` 에
 *  남은 **잔해 폴더 하나**(`.DS_Store` 만 있는 것)가 정상 홈 플러그인을 *"같은 이름의 번들
 *  플러그인이 있습니다"* 라는 **거짓 사유**로 막는다. 실측 재현됐고 도달 경로도 가정이
 *  아니다 — `/update` 는 `git pull` 이라 추적 안 되는 파일이 남은 폴더를 안 지우고,
 *  macOS 는 폴더를 열기만 해도 `.DS_Store` 를 만든다. 이 레포엔 번들이 실제로 지워진
 *  이력도 있다(`b81667ae` `observer-dashboard`).
 * ★그리고 그건 `docs/plugins.ko.md` §11 의 약속 *"폴더는 아무렇게나 둬도 됩니다"* 를
 *  거짓으로 만든다. **넓힌 술어의 거짓양성 쪽에 게이트를 안 단 것**이다.
 *  `package.json` 이 **있는데 못 읽히는** 경우만 보면 표적(중단된 `/update`·부분 쓰기)은
 *  그대로 잡고 잔해는 빠진다 — 번들 10개 전부 `package.json` 이 있으므로 보호력 손실 0.
 */
const unreadableBundleDirs = (): string[] => {
  const root = path.join(appRoot(), "plugins");
  return safeReaddir(root).filter((dir) => {
    const pkgPath = path.join(root, dir, "package.json");
    if (!fs.existsSync(pkgPath)) return false; // 플러그인이려던 적이 없다 = 잔해
    const pkg = safeReadJson(pkgPath) as { tiguclaw?: Record<string, unknown> } | undefined;
    const m = pkg?.tiguclaw;
    return m === undefined || typeof m !== "object" || typeof m["name"] !== "string";
  });
};

const bundledManifestFlag = (name: string, flag: string): boolean =>
  bundledManifestBlocks().some((m) => m["name"] === name && m[flag] === true);

/**
 * **앱과 함께 오는 이름들** — 예약 목록의 유일한 답이다.
 *
 * ★사고(2026-08-30, 3라운드 D-3): 같은 질문에 답이 **또** 둘이었다. 예약은
 *  `scanPluginManifests`(스키마를 통과해야 산다)를 봤고 `core`/`selfReferential` 판정은
 *  원시 `package.json` 을 봤다. 그래서 번들 하나의 `entry` 한 줄만 지우면 예약이 10→9 로
 *  줄어 그 이름이 홈에 열리는데, 같은 순간 `isSelfReferentialModule` 은 여전히 `true` 였다.
 *  한 겹 위에서 없앤 병이 한 겹 아래서 그대로 났다.
 *
 * ★**판정은 「선언이 디스크에 있는가」다 — 그것이 오늘 잘 떴느냐가 아니다.** 이름은 번들이
 *  깨졌을 때 오히려 더 막혀야 한다(깨진 번들 = 그 이름으로 들어올 가장 좋은 순간).
 */
export const bundledDeclaredNames = (): Set<string> =>
  new Set([
    ...bundledManifestBlocks().map((m) => m["name"] as string),
    ...unreadableBundleDirs(),
  ]);

export const isCoreModule = (name: string): boolean => bundledManifestFlag(name, "core");

/**
 * **끄면 지금 보고 있는 화면이 사라지는가**(manifest `tiguclaw.selfReferential`, 2026-08-30).
 *
 * ★`core` 와 축은 같고 세기가 다르다: `core` 는 **끌 수 없고**, 이건 **끌 수 있되 그 순간
 *  화면이 없어진다.** 그래서 막지 않고 **확인을 받는다**(파괴적 행위 = 소프트 게이트).
 *
 * ★위 `isCoreModule` 주석이 적어둔 바로 그 병이 **다시 났다.** 이 판정도 손 목록 두 벌이었고
 *  (`routes-settings.ts` 의 `SELF_REFERENTIAL_MODULE_NAMES` + `view-providers.js` 의 사본),
 *  **두 벌 다 플러그인 화면엔 없었다.** 그래서 그 화면의 토글은 확인도 경고도 없이 대시보드를
 *  껐다 — 실측: 63,216바이트 → `000`, 그리고 `settings.json` 에 굳어 재시작해도 안 돌아온다.
 *  목록은 늘 조용히 낡는다([[feedback_hand_maintained_lists]]).
 */
export const isSelfReferentialModule = (name: string): boolean =>
  bundledManifestFlag(name, "selfReferential");

/**
 * **이 모듈이 실제로 도는가** — 끌 수 없는 것(`core`)은 `disabled` 목록에 있어도 돈다.
 *
 * ★v0.40.0 적대 검토 F2. 종전엔 로더가 `isModuleDisabled` 만 봐서, `settings.json` 에
 *  `{"modules":{"disabled":["http-bridge"]}}` 한 줄이면 **코어 보호가 통째로 우회**됐다
 *  (실측 재현: `isCoreModule('http-bridge')=true` 인데 로드 0). 보호는 HTTP 엔드포인트에만
 *  있었고, 그 엔드포인트가 사는 브리지가 바로 꺼지는 대상이라 **제품 안에서 되돌릴 길이
 *  없었다.** 그리고 이 경로는 이론이 아니다 — 설정을 쓰는 도구를 비서에게 준 적이 없어
 *  *"비서는 JSON 을 직접 편집할 수밖에 없다"* 고 `model-settings-mcp.ts` 가 스스로 적어뒀다.
 *
 * ★**판정을 여기 하나로 모은다.** 종전엔 "도는가" 가 로더 스킵 · 인벤토리 `enabled` 두 곳 ·
 *  브리지 엔드포인트에 각자 있었고, 그중 하나만 코어를 봤다. 갈릴 수밖에 없는 배치다
 *  ([[feedback_hand_maintained_lists]]). 브리지 엔드포인트의 거절은 **다른 판정**이라
 *  (=사용자가 바꿀 수 있는가) 그대로 둔다.
 */
export const isModuleActive = (name: string): boolean => moduleActivityJudge()(name);

/**
 * 같은 판정을 **여러 이름에 한 번에** — 번들 매니페스트와 끔 목록을 한 번만 읽는다 (2026-10-16 적대 검토 P3 실측: 레지스트리가 플러그인
 *  폴더마다 `isModuleActive` 를 불러 한 번 훑는 데 동기 파일 읽기 325건). `isModuleActive` 도 이걸 쓴다 — 판정은 한 곳.
 */
export const moduleActivityJudge = (): ((name: string) => boolean) => {
  const blocks = bundledManifestBlocks();
  const flag = (name: string, f: string): boolean => blocks.some((m) => m["name"] === name && m[f] === true);
  return (name) => flag(name, "core") || !isModuleDisabled(name);
};

// 번들 비채널 플러그인 (appRoot/plugins/* 중 kind 에 "channel" 없는 것 — service·trigger·
// observer·provider: dashboard·scheduler·file-watch 등). 채널은 collectChannels 가
// "채널"로 담으니 여기선 제외(중복 방지). "플러그인"(external_plugin) 카테고리로 노출 —
// 이게 없어 홈 플러그인 0인 공개 설치에서 플러그인 섹션이 텅 비던 버그(2026-07-09).
const collectBundledPlugins = (repoRoot: string): PluginEntry[] => {
  const root = path.join(repoRoot, "plugins");
  const out: PluginEntry[] = [];
  for (const dir of safeReaddir(root)) {
    try {
      const pluginDir = path.resolve(root, dir);
      const pkg = safeReadJson(path.join(pluginDir, "package.json")) as
        | { tiguclaw?: Record<string, unknown>; description?: string }
        | undefined;
      const m = pkg?.tiguclaw as
        | { kind?: string | string[]; name?: string; core?: boolean }
        | undefined;
      if (!m || typeof m !== "object") continue;
      const kinds = Array.isArray(m.kind)
        ? m.kind
        : m.kind !== undefined
          ? [m.kind]
          : [];
      if (kinds.includes("channel")) continue; // 채널은 collectChannels 담당.
      if (typeof m.name !== "string") continue;
      out.push({
        category: "external_plugin",
        layer: "in_tree", // appRoot 번들 — in-tree.
        name: m.name,
        description: pkg?.description,
        source: pluginDir,
        // 사용자 비활성(ADR 2026-07-17 §5.6 MVP) — loadPlugins 스킵 대상과 **같은 함수**.
        enabled: isModuleActive(m.name),
        ...(m.core === true ? { core: true } : {}),
        ...(isSelfReferentialModule(m.name) ? { selfReferential: true } : {}),
        metadata: { kind: kinds.join(", ") },
      });
    } catch {
      // 한 plugin 실패 무시.
    }
  }
  return out;
};

// ─── (b) 외부 plugin ─────────────────────────────────────────────────────



/**
 * 2026-06-06 — `~/.claude/plugins/cache/` (Claude Code 마켓플레이스 캐시) walk 폐기.
 *  그 캐시는 Claude Code CLI 의 영역이지 tiguclaw 데몬이 발견·실행하지 않음 — 표시하면
 *  사용자 혼란 (예: 데몬과 무관한 "harness(비활성)" 가 외부 플러그인으로 보였던 사례).
 *  대신 tiguclaw 홈 플러그인 (`<home>/plugins/<plugin>/`) 의 package.json 메타데이터
 *  를 읽어 inventory 에 노출. 번들 플러그인 (`appRoot/plugins/`) 은 별도 walker
 *  (collectChannels 등) 가 카테고리별로 분해해 표시하므로 여기서 중복 listing X.
 */
const collectExternalPlugins = (): PluginEntry[] => {
  const homePluginsRoot = getPaths().commonPlugins;
  const out: PluginEntry[] = [];
  for (const name of safeReaddir(homePluginsRoot)) {
    try {
      if (name.startsWith(".") || name === "node_modules") continue;
      const pluginDir = path.join(homePluginsRoot, name);
      const pkg = safeReadJson(path.join(pluginDir, "package.json")) as
        | { name?: string; version?: string; description?: string }
        | undefined;
      const manifest = safeReadJson(
        path.join(pluginDir, ".tiguclaw-plugin", "plugin.json"),
      ) as { description?: string } | undefined;
      // 2026-06-06 — manifest 없는 디렉터리는 플러그인 아님 (옛 컨벤션 잔재 차단).
      //  진짜 플러그인은 package.json 또는 .tiguclaw-plugin/plugin.json 가 있어야.
      if (pkg === undefined && manifest === undefined) continue;
      const description = manifest?.description ?? pkg?.description;
      out.push({
        category: "external_plugin",
        layer: "discovered",
        name: pkg?.name ?? name,
        description,
        source: pluginDir,
        enabled: true,
        metadata:
          pkg?.version !== undefined ? { version: pkg.version } : undefined,
      });
    } catch {
      // 한 plugin 실패 무시.
    }
  }
  return out;
};

// ─── (c)(d) 스킬 / 에이전트 ──────────────────────────────────────────────


/**
 * 2026-06-06 — 데몬 발견 경로(discoverSkills)와 일치. 옛 `.claude/skills` walk 는
 *  데몬 런타임이 안 보는 dev-team 자산이라 inventory 에서 노출하면 두 시스템이 어긋남
 *  (사용자가 보는 /plugins 와 실제 invocable 능력이 다름). discoverSkills 는
 *  builtin(appRoot) · user(<home>) · project(<cwd>) · plugin(번들+홈) 모두 자연 회수.
 *
 * source → layer 매핑:
 *  - builtin → meta_infra (1st-party 부트스트랩)
 *  - user → discovered (홈 설치)
 *  - project → in_tree (현재 작업 폴더)
 *  - plugin → discovered (플러그인 자산)
 */
const sourceToLayer = (source: string): PluginLayer => {
  switch (source) {
    case "builtin":
      return "meta_infra";
    case "project":
      return "in_tree";
    default:
      return "discovered"; // user / plugin
  }
};

const collectSkills = async (cwd: string): Promise<PluginEntry[]> => {
  const skills = await discoverSkills(cwd);
  return skills.map((s) => ({
    category: "skill" as const,
    layer: sourceToLayer(s.source),
    name: s.name,
    description: s.description,
    source: s.filePath,
    enabled: true,
    metadata: s.pluginId !== undefined ? { pluginId: s.pluginId } : undefined,
  }));
};

// ─── 컨텍스트메뉴 외부 기여 (스킬 frontmatter) ────────────────────────────
// `_workspace/context-menu_architect_contract.md` §2.3 Phase 3. 스킬 discovery
// (discoverSkills — 이미 builtin/user/project/plugin 4 source 를 회수)를 그대로 타고,
// 각 스킬의 SKILL.md 를 위 확장된 parseFrontmatter 로 다시 읽어 `context-menu` 선언만
// 뽑는다. 스킬 목록 재-walk 0(discoverSkills 단일 진실원 재사용) — 새 디렉터리 순회
// 로직 추가 X.

export interface ContextMenuContribution {
  skillName: string;
  items: ContextMenuItemRaw[];
}

/**
 * 외부 기여 action 화이트리스트(계약 §2.4 보안). `endpoint`/`builtin` = 빌트인 전용 —
 * 외부 데이터에서 이 값이 나오면(향후 플러그인 매니페스트 기여 확장 대비 방어선) drop.
 * 스킬 기여는 애초에 action 을 frontmatter 에서 읽지 않으므로(항상 invoke_skill 고정)
 * 구조적으로 이미 안전 — 이 화이트리스트는 집계기(http-bridge)가 최종 항목을 만들 때
 * 통과시키는 defense-in-depth 체크포인트.
 */
export const CONTEXT_MENU_EXTERNAL_ACTION_WHITELIST = [
  "send_message",
  "invoke_skill",
  "navigate",
] as const;
export type ContextMenuExternalActionKind =
  (typeof CONTEXT_MENU_EXTERNAL_ACTION_WHITELIST)[number];

export const isWhitelistedContextMenuAction = (
  kind: string,
): kind is ContextMenuExternalActionKind =>
  (CONTEXT_MENU_EXTERNAL_ACTION_WHITELIST as readonly string[]).includes(kind);

/**
 * 전 스킬(4 source)을 discoverSkills 로 열거 → 각 SKILL.md frontmatter 의
 * `context-menu` 선언만 파싱해 반환. 항목 없는 스킬은 결과에서 제외. 한 스킬 실패가
 * 다른 스킬을 막지 않음(격리 try/catch), 전체 실패 시 빈 배열(never-throw).
 *
 * ★기준 폴더 = **홈**(대화 턴과 같다, 2026-12-22). 앱 폴더를 기준으로 하면 번들 `skills/` 가 가장 높은 순위의
 *  «프로젝트 스킬» 로도 읽혀, 같은 이름의 홈 스킬에 적은 메뉴가 가려지고 메뉴와 실행이 다른 파일을 골랐다.
 */
export const collectContextMenuContributions = async (
  cwd?: string,
): Promise<ContextMenuContribution[]> => {
  try {
    const skills = await discoverSkills(cwd ?? getPaths().home);
    const out: ContextMenuContribution[] = [];
    for (const s of skills) {
      try {
        const fm = parseFrontmatter(s.filePath, (reason) =>
          console.warn(`[context-menu] 스킬 ${s.name} 의 메뉴 항목을 뺌 — ${reason}`),
        );
        if (fm.contextMenu && fm.contextMenu.length > 0) {
          out.push({ skillName: s.name, items: fm.contextMenu });
        }
      } catch {
        // 한 스킬 실패 — 무시(격리).
      }
    }
    return out;
  } catch {
    return [];
  }
};

const collectAgents = async (cwd: string): Promise<PluginEntry[]> => {
  const agents = await discoverAgents(cwd);
  return agents.map((a) => {
    // 모델 티어(high/mid/low 또는 provider:model)를 메타에 노출 — 대시보드 에이전트 카드 표시.
    const meta: Record<string, unknown> = {};
    if (a.pluginId !== undefined) meta.pluginId = a.pluginId;
    if (a.model !== undefined && a.model !== "") meta.model = a.model;
    return {
      category: "agent" as const,
      layer: sourceToLayer(a.source),
      name: a.name,
      description: a.description,
      source: a.filePath,
      enabled: true,
      metadata: Object.keys(meta).length > 0 ? meta : undefined,
    };
  });
};

// ─── (e) MCP — 세 source ─────────────────────────────────────────────────

const collectMcp = async (repoRoot: string): Promise<PluginEntry[]> => {
  const out: PluginEntry[] = [];

  // <repoRoot>/.mcp.json 과 <home>/mcp.json 은 동일 shape(mcpServers 맵) — 한 헬퍼로 처리.
  const collectFromMcpFile = (file: string): void => {
    try {
      const mcpJson = safeReadJson(file) as
        | { mcpServers?: Record<string, Record<string, unknown>> }
        | undefined;
      const servers = mcpJson?.mcpServers;
      if (servers && typeof servers === "object") {
        for (const [name, cfg] of Object.entries(servers)) {
          try {
            // ★`env`·`headers` 는 **싣지 않는다** (2026-10-09, 전체 적대 검토 P2). 그 둘이
            //  바로 MCP 서버에 열쇠를 건네는 자리다(`API_KEY`·`Authorization: Bearer …`) —
            //  종전엔 설정을 통째로 펼쳐 `/inventory` 응답에 그대로 실었고, 그 응답은
            //  브라우저로 나간다. 목록이 알아야 할 것은 «무엇을 어떻게 띄우나» 까지다.
            // ★지우는 쪽으로 고른다(허용 목록이 아니다) — 서버 설정의 나머지 키는 형식이
            //  자유라, 허용 목록을 두면 그게 손으로 관리하는 목록이 되고 조용히 낡는다.
            const { env: _env, headers: _headers, ...shown } = cfg ?? {};
            out.push({
              category: "mcp",
              layer: "discovered", // 외부 server — 우리가 spawn/연결만, 소유 X
              name,
              source: file,
              enabled: true,
              metadata: { ...shown, inProcess: false, external: true },
            });
          } catch {
            // 한 server 실패 무시.
          }
        }
      }
    } catch {
      // 파일 부재/손상 무시.
    }
  };

  // (i) <repoRoot>/.mcp.json — Claude Code 호환 정적 config.
  collectFromMcpFile(path.join(repoRoot, ".mcp.json"));

  // (ii) <home>/mcp.json — 비서가 add_mcp_server 로 등록한 외부 MCP 서버(런타임 동적 연결).
  // external-mcp.ts 가 쓰는 파일과 동일 경로·shape(getPaths().home). 부팅이 연결하므로
  // 인벤토리에 노출해야 한다(예: mcp-unity). 이게 빠져 연결된 외부 MCP 가 목록에 안 뜨던 버그.
  try {
    collectFromMcpFile(path.join(getPaths().home, "mcp.json"));
  } catch {
    // getPaths 실패 등 — 무시(다른 source 는 계속).
  }

  // (iii) in-process MCP — contract §결정 5 에 따라 hardcode (memory.ts import X,
  // 단방향 보장: memory.ts 가 inventory.ts 를 import). server name "memory" 와
  // memory CRUD + search + list_installed_plugins = 6 도구.
  try {
    out.push({
      category: "mcp",
      layer: "in_tree", // in-process — 우리가 직접 구현·소유 (개발 레포 안에 위치)
      name: "memory",
      source: "in-process:memory",
      enabled: true,
      metadata: {
        tools: memoryToolNames(),
        inProcess: true,
      },
    });
  } catch {
    // 무시.
  }

  return out;
};

// ─── (f) 엔드포인트 — 능력(데이터) 축 (ADR 2026-07-17-module-capability-model P4c) ────────

/**
 * 슬래시 명령의 HTTP 판 — `discoverEndpoints`(endpoint-registry.ts, 진실 소스)를 그대로
 * 재사용(신규 walk 로직 0). endpoint-registry 는 inventory.ts 를 역참조하지 않음(단방향
 * import 유지 — 파일 상단 주석 §0 준수, memory.ts → inventory.ts 방향과 동일 결).
 *  - layer: user/project(개발 레포·홈이 직접 들고 있는 정의) → in_tree, plugin(번들/설치
 *    플러그인 산 정의) → discovered. skill/agent 의 sourceToLayer 와 소스 종류가 달라
 *    (endpoint 엔 builtin 이 없음) 별도 매핑.
 *  - enabled: 항상 true (V1 — skill/agent 동형, settings.modules.disabled 대상 아님).
 */
const endpointSourceToLayer = (source: Endpoint["source"]): PluginLayer =>
  source === "plugin" ? "discovered" : "in_tree"; // user | project

const collectEndpoints = async (cwd: string): Promise<PluginEntry[]> => {
  const endpoints = await discoverEndpoints(cwd);
  return endpoints.map((ep) => ({
    category: "endpoint" as const,
    layer: endpointSourceToLayer(ep.source),
    name: ep.name,
    description: ep.desc || ep.label || ep.routePath,
    source: ep.filePath,
    enabled: true,
    metadata: {
      routePath: ep.routePath,
      method: ep.method,
      role: ep.role,
      mode: ep.mode,
      source: ep.source,
    },
  }));
};

// ─── (g) 커맨드 — 능력(데이터) 축: 슬래시 명령 모음 ────────────────────────────
//
// 빌트인(코드 등록 코어 명령: /models·/update·/status …) = meta_infra, 유저/프로젝트/
// 플러그인 `<home>/commands/*.md`(discoverCommands, 진실 소스 재사용 — 신규 walk 0) =
// in_tree/discovered. ★비서 트리거 아님(사용자 단축키) — enabled 항상 true(비활성 개념 밖).
// command-registry 는 inventory 를 역참조 안 함(단방향 §0 유지).
const commandSourceToLayer = (source: Command["source"]): PluginLayer =>
  source === "plugin" ? "discovered" : "in_tree"; // user | project

const collectCommands = async (cwd: string): Promise<PluginEntry[]> => {
  const out: PluginEntry[] = [];
  // 빌트인 슬래시 명령(코드 등록·항상 존재) — meta_infra.
  for (const c of BUILTIN_COMMANDS) {
    out.push({
      category: "command" as const,
      layer: "meta_infra",
      name: c.name,
      description: c.description,
      source: "builtin:command",
      enabled: true,
      metadata: { builtin: true },
    });
  }
  // 유저/프로젝트/플러그인 슬래시 명령(.md) — 전역 + 모든 프로젝트 공통(`scope: projects`, 2026-11-03). 공통을 안 더하면
  //  전역 목록에서 빠진 공통 커맨드가 인벤토리에서도 사라진다.
  const [discovered, common] = await Promise.all([discoverCommands(cwd), discoverCommonProjectCommands(cwd)]);
  for (const c of [...discovered, ...common]) {
    out.push({
      category: "command" as const,
      layer: commandSourceToLayer(c.source),
      name: c.name,
      description: c.description,
      source: c.filePath,
      enabled: true,
      metadata: {
        source: c.source,
        ...(c.pluginId !== undefined ? { pluginId: c.pluginId } : {}),
        ...(c.scope !== undefined ? { scope: c.scope } : {}),
        ...(c.handler !== undefined ? { handler: c.handler } : {}),
      },
    });
  }
  return out;
};

// ─── (h) 훅 — settings.json `hooks[event]` (능력(데이터) 축, 2026-07-24) ──────────
//
// PROJECT.md daemon-engineer 지시: "등록된 훅을 채널·플러그인·스킬처럼 1급 능력
// 카테고리로" — hook-runner.ts 의 `listHooksForInventory`(단일 파서, settings.ts
// `loadSettingsLayersWithSource` 재사용) 를 그대로 소비. 신규 walk/파싱 로직 0.
//  - scope "home"(`<home>/settings.json`) → discovered (skill/agent 의 user-scope 와
//    동형 매핑 — 사용자가 홈에 설정해 "발견"되는 능력).
//  - scope "project"(`.tiguclaw/settings.json`+레거시) → in_tree (project-scope skill/
//    agent 와 동형 — 현재 작업 폴더가 직접 들고 있음).
//  - enabled: 항상 true(V1 — settings.json 훅엔 on/off 필드가 없다, disable 은 항목
//    자체를 지우는 것). name = "<event>" 또는 "<event> (<matcher>)"(matcher!="*" 일 때만).
const hookScopeToLayer = (scope: "home" | "project" | "plugin"): PluginLayer =>
  scope === "project" ? "in_tree" : "discovered";

/** 플러그인 훅 줄의 상태 낱말 — 출처 줄(`invalid` 사유·`shadowed`)과 항목 줄(`classifyHookItem` 값). */
const pluginHookStatusLabel = (h: HookInventoryItem): string => {
  if (h.status === "invalid") {
    return translate(
      h.reason === "bad-format"
        ? "srv.hook.status.badFormat"
        : h.reason === "bad-name"
          ? "srv.hook.status.badName"
          : "srv.hook.status.unreadable",
    );
  }
  if (h.status === "shadowed") return translate("srv.hook.status.shadowed", { by: h.shadowedBy ?? "" });
  if (h.status === "unsupported") return translate("srv.hook.status.unsupported");
  if (h.status === "not-emitted") return translate("srv.hook.status.notEmitted");
  if (h.status === "malformed") return translate("srv.hook.status.malformed");
  return translate("srv.hook.status.runnable");
};

/** command 요약 — 인벤토리 리스트/디테일에 그대로 노출하기엔 긴 셸 명령이 흔해 자름. */
const COMMAND_SUMMARY_CAP = 160;
const summarizeCommand = (command: string): string => {
  const oneLine = command.replace(/\s+/g, " ").trim();
  return oneLine.length > COMMAND_SUMMARY_CAP
    ? `${oneLine.slice(0, COMMAND_SUMMARY_CAP)}…`
    : oneLine;
};

const collectHooks = async (cwd: string): Promise<PluginEntry[]> => {
  const items = await listHooksForInventory(cwd);
  return items.map((h) => {
    const base = h.event === "" ? "hooks.json" : h.matcher === "*" ? h.event : `${h.event} (${h.matcher})`;
    // ★플러그인 훅은 «어느 플러그인의 것인가·도는가» 가 이름에 보인다 — 켜짐 점은 실행 대상(`runnable`)일 때만(2026-11-03 §3.6).
    const isPlugin = h.scope === "plugin";
    return {
      category: "hook" as const,
      layer: hookScopeToLayer(h.scope),
      name: isPlugin ? `${base} · 🧩 ${h.plugin ?? ""} · ${pluginHookStatusLabel(h)}` : base,
      description: summarizeCommand(h.command),
      source: h.source,
      enabled: isPlugin ? h.status === "runnable" : true,
      metadata: {
        event: h.event,
        matcher: h.matcher,
        command: h.command,
        scope: h.scope,
        ...(isPlugin ? { plugin: h.plugin, status: h.status } : {}),
      },
    };
  });
};

// ─── 통합 walker ─────────────────────────────────────────────────────────

export const collectInventory = async (opts?: {
  repoRoot?: string;
}): Promise<InventoryResult> => {
  // α (2026-05-25): plugins·.mcp.json 루트를 appRoot 로 정정 (앱 배포 아티팩트).
  //  결정 A: .mcp.json 은 appRoot 단일 (home 머지는 별도 라운드). dev=레포=cwd 동치라
  //  회귀 0. opts.repoRoot 명시 호출은 그대로 존중 (collectInventory({repoRoot}) 테스트·격리).
  const repoRoot = path.resolve(opts?.repoRoot ?? appRoot());

  // 5 영역 격리 — 한 영역 throw 가 다른 영역 막지 X.
  const safe = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  const safeAsync = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  };

  const channel = safe(() => collectChannels(repoRoot), [] as PluginEntry[]);
  // "플러그인"(external_plugin) = 번들 비채널 플러그인(appRoot) + 홈 플러그인. 이름 중복 제거
  // (번들 우선 — 데몬이 appRoot 에서 로드하는 canonical). 이게 없어 공개 설치서 텅 비던 버그.
  const external_plugin = safe(() => {
    const bundled = collectBundledPlugins(repoRoot);
    const home = collectExternalPlugins();
    const seen = new Set<string>();
    const merged: PluginEntry[] = [];
    for (const e of [...bundled, ...home]) {
      if (seen.has(e.name)) continue;
      seen.add(e.name);
      merged.push(e);
    }
    return merged;
  }, [] as PluginEntry[]);
  const skill = await safeAsync(
    () => collectSkills(repoRoot),
    [] as PluginEntry[],
  );
  const agent = await safeAsync(
    () => collectAgents(repoRoot),
    [] as PluginEntry[],
  );
  const mcp = await safeAsync(
    () => collectMcp(repoRoot),
    [] as PluginEntry[],
  );
  const endpoint = await safeAsync(
    () => collectEndpoints(repoRoot),
    [] as PluginEntry[],
  );
  const command = await safeAsync(
    () => collectCommands(repoRoot),
    [] as PluginEntry[],
  );
  const hook = await safeAsync(() => collectHooks(repoRoot), [] as PluginEntry[]);

  return {
    channel,
    external_plugin,
    skill,
    agent,
    mcp,
    endpoint,
    command,
    hook,
    generatedAt: Date.now(),
  };
};

// ─── 포맷터 ──────────────────────────────────────────────────────────────

const LLM_CAP_BYTES = 4096;
const USER_CAP_BYTES = 3072;

const formatEntryLine = (
  e: PluginEntry,
  showEnabledMark: boolean,
): string => {
  const mark = showEnabledMark ? (e.enabled ? "[+] " : "[-] ") : "";
  const desc = e.description ? ` — ${e.description}` : "";
  let suffix = "";
  if (e.category === "external_plugin") {
    const md = e.metadata as { vendor?: string; version?: string } | undefined;
    if (md?.vendor && md?.version) {
      suffix = ` (${md.vendor}@${md.version})`;
    }
  } else if (e.category === "mcp") {
    const md = e.metadata as { inProcess?: boolean; tools?: string[] } | undefined;
    if (md?.inProcess) {
      const n = md.tools?.length ?? 0;
      suffix = ` (in-process, 도구 ${n}개)`;
    }
  }
  return `- ${mark}${e.name}${suffix}${desc}`;
};

const totalEntries = (inv: InventoryResult): number =>
  inv.channel.length +
  inv.external_plugin.length +
  inv.skill.length +
  inv.agent.length +
  inv.mcp.length;

const buildCategorySection = (
  header: string,
  entries: PluginEntry[],
  showEnabledMark: boolean,
): string[] => {
  if (entries.length === 0) return [];
  const enabledCount = entries.filter((e) => e.enabled).length;
  const headerLine = showEnabledMark
    ? `### ${header} (${entries.length}개, ${enabledCount}개 활성)`
    : `### ${header} (${entries.length}개)`;
  const lines = [headerLine];
  for (const e of entries) lines.push(formatEntryLine(e, showEnabledMark));
  return lines;
};

/** layer 안에서 카테고리별 sub-섹션을 빌드. 카테고리 자체가 비면 sub-섹션 생략. */
const buildLayerBody = (
  inv: InventoryResult,
  layer: PluginLayer,
): string[] => {
  const filterByLayer = <T extends PluginEntry>(arr: T[]): T[] =>
    arr.filter((e) => e.layer === layer);

  const channel = filterByLayer(inv.channel);
  const ext = filterByLayer(inv.external_plugin);
  const skill = filterByLayer(inv.skill);
  const agent = filterByLayer(inv.agent);
  const mcp = filterByLayer(inv.mcp);

  const out: string[] = [];
  if (channel.length > 0) out.push(...buildCategorySection("채널", channel, false), "");
  if (ext.length > 0) out.push(...buildCategorySection("외부 플러그인", ext, true), "");
  if (skill.length > 0) out.push(...buildCategorySection("스킬", skill, false), "");
  if (agent.length > 0) out.push(...buildCategorySection("에이전트", agent, false), "");
  if (mcp.length > 0) {
    const inProc = mcp.filter(
      (e) => (e.metadata as { inProcess?: boolean } | undefined)?.inProcess,
    ).length;
    const e2 = mcp.length - inProc;
    out.push(
      `### MCP 서버 (${mcp.length}개, in-process ${inProc} / 외부 ${e2})`,
    );
    for (const e of mcp) out.push(formatEntryLine(e, false));
    out.push("");
  }
  return out;
};

const layerTotal = (inv: InventoryResult, layer: PluginLayer): number => {
  const all = [
    ...inv.channel,
    ...inv.external_plugin,
    ...inv.skill,
    ...inv.agent,
    ...inv.mcp,
  ];
  return all.filter((e) => e.layer === layer).length;
};

const capWithEllipsis = (text: string, capBytes: number): string => {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= capBytes) return text;
  // 줄 단위 절단
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const ln of lines) {
    const lnBytes = Buffer.byteLength(ln + "\n", "utf8");
    if (used + lnBytes > capBytes - 32) break;
    kept.push(ln);
    used += lnBytes;
  }
  kept.push("…(중략)");
  return kept.join("\n");
};

/**
 * layer 그룹 → 카테고리 sub-섹션 2단 구조.
 * 빈 layer 는 섹션 자체 생략 (사용자 멘탈 모델 잡음 회피).
 */
const buildLayeredBody = (inv: InventoryResult): string[] => {
  const out: string[] = [];

  const meta = layerTotal(inv, "meta_infra");
  if (meta > 0) {
    out.push(`## 메타 인프라 (tiguclaw 코어 의존, ${meta}건)`);
    out.push(...buildLayerBody(inv, "meta_infra"));
  }

  const inTree = layerTotal(inv, "in_tree");
  if (inTree > 0) {
    out.push(`## 개발 레포 in-tree (tiguclaw 개발 레포가 직접 들고 있는 dogfood, ${inTree}건)`);
    out.push(...buildLayerBody(inv, "in_tree"));
  }

  const discovered = layerTotal(inv, "discovered");
  if (discovered > 0) {
    out.push(`## 발견된 능력 (외부 install, 자동 발견 사용 가능, ${discovered}건)`);
    out.push(...buildLayerBody(inv, "discovered"));
  }

  return out;
};

export const formatInventoryForLlm = (inv: InventoryResult): string => {
  const total = totalEntries(inv);
  const out: string[] = [
    `# tiguclaw 플러그인 인벤토리 (총 ${total}건)`,
    "",
    ...buildLayeredBody(inv),
  ];
  return capWithEllipsis(out.join("\n"), LLM_CAP_BYTES);
};

/**
 * 사용자용 compact 포맷 (2026-06-06) — `/plugins` 명령 출력.
 *  - 카테고리별 한 줄, 이름들을 `·` 로 join.
 *  - description·layer 헤더·[+]/[-] 마커 제거 (장황함 차단).
 *  - 외부 플러그인 비활성은 `(비활성)` 접미사로 표시. 그 외는 모두 활성 가정 (조용).
 *  - MCP 만 in-process 갯수 보조 표기 (의미 있음).
 * 자세한 본문(layer 분리·description)이 필요하면 사용자가 LLM 에게 물어보면
 * `formatInventoryForLlm`(메모리 인벤토리 도구)이 제공.
 */
export const formatInventoryForUser = (inv: InventoryResult): string => {
  const total = totalEntries(inv);
  const compactLine = (name: string, entries: PluginEntry[]): string | null => {
    if (entries.length === 0) return null;
    const names = entries.map((e) =>
      e.category === "external_plugin" && e.enabled === false
        ? translate("srv.plugins.disabledName", { name: e.name })
        : e.name,
    );
    return `${name} (${entries.length}): ${names.join(" · ")}`;
  };

  const lines: string[] = [translate("srv.plugins.header", { total }), ""];

  const ch = compactLine(translate("srv.plugins.channels"), inv.channel);
  if (ch !== null) lines.push(ch);

  const sk = compactLine(translate("srv.plugins.skills"), inv.skill);
  if (sk !== null) lines.push(sk);

  const ag = compactLine(translate("srv.plugins.agents"), inv.agent);
  if (ag !== null) lines.push(ag);

  if (inv.mcp.length > 0) {
    const inProc = inv.mcp.filter(
      (e) => (e.metadata as { inProcess?: boolean } | undefined)?.inProcess,
    ).length;
    const suffix = inProc > 0 ? ` (in-proc ${inProc})` : "";
    lines.push(
      `MCP (${inv.mcp.length})${suffix}: ${inv.mcp.map((e) => e.name).join(" · ")}`,
    );
  }

  const ex = compactLine(translate("srv.plugins.externalPlugins"), inv.external_plugin);
  if (ex !== null) lines.push(ex);

  // ★플러그인 훅 — 설치·켜기만으로 매 턴 도는 셸이라(승인 없음) 어디서 무엇이 도는지가 여기 보여야 한다(2026-11-03 §3.5·§3.6).
  //  홈·프로젝트 훅은 사용자가 직접 쓴 것이라 종전처럼 이 목록에 넣지 않는다 — 플러그인 훅이 없으면 이 응답은 종전과 같다.
  const ph = compactLine(
    translate("srv.plugins.pluginHooks"),
    inv.hook.filter((e) => (e.metadata as { scope?: string } | undefined)?.scope === "plugin"),
  );
  if (ph !== null) lines.push(ph);

  return capWithEllipsis(lines.join("\n"), USER_CAP_BYTES);
};
