/**
 * 공용 settings.json 로더 (2026-07-14, ADR docs/decisions/2026-07-14-model-profiles-settings-json.md).
 *
 * 진실 소스: Claude Code `settings.json` 표준. `<home>/settings.json`(홈) + 프로젝트
 *  `.tiguclaw/settings.json`(+레거시 flat) 을 병합해 읽는다. 이 파일은 hook-runner 의
 *  사설 로더(loadSettingsHooks) 를 일반화한 것 — 소비자 2개(hooks + models.profiles).
 *
 * 설계 원칙(ADR D4·D5·(d)):
 *  - never-throw: 부재·파싱실패는 조용히 스킵(부팅/턴 생존 우선, 원칙 3). 기존
 *    loadSettingsHooks 의 per-file try/catch 격리를 정확히 계승.
 *  - 병합 순서: 홈 → 프로젝트(.tiguclaw) → 프로젝트(레거시 flat). 소비자별 병합 의미는
 *    다르다(hooks=concat/추가, profiles=이름별 override/뒤가 이김) → 그래서 여기서는
 *    "레이어 배열"만 순서대로 돌려주고, 각 소비자가 자기 의미로 접는다.
 *  - resolve-time 신선 읽기: 캐시 없음(hooks 동형). settings.json 편집이 재시작 없이
 *    라이브 반영된다. 읽기 IO 는 동기(readFileSync) — 모델 해석 경로(resolveTier/
 *    resolveModelSpecs)가 동기라 async 전파를 피해 시그니처 보존. 파일은 <1KB, 턴당 1회.
 *
 * 시크릿은 여기 없다(D5): API 키·토큰은 `.env`(provider-registry). 프로파일 pool 은
 *  `provider:model` 문자열만 참조.
 */
import { createRequire } from "node:module";
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { PROVIDER_REGISTRY } from "./llm-runtime/provider-registry.js";
import { isExecutorId } from "./llm-runtime/executor-registry.js";
import { readSettingsRootForWrite, writeSettingsRootAtomic } from "./settings-file.js";
import { getEventBus } from "./eventbus.js";
import { appRoot, getPaths, projectScope, projectScopeLegacy } from "./paths.js";

/**
 * 풀 원소 — `provider:model` + **그 프로파일에서만** 쓸 오버라이드 (2026-08-24).
 *
 * settings.json 엔 문자열로도, 객체로도 쓴다(둘 다 유효, 여기서 한 모양으로 정규화):
 * ```json
 * "pool": ["codex:gpt-5.6-sol", { "model": "anthropic:claude-opus-5", "reasoning": "high" }]
 * ```
 *
 * ★왜 프로파일 레벨 맵(`"reasoning": {"codex:gpt-5.6-sol":"low"}`)이 아니라 **객체**인가:
 *  맵이면 모델 이름을 **두 번** 적어야 하고, 오타 나면 조용히 아무 일도 안 일어난다 —
 *  이 레포가 반복해서 데인 부류다. 객체 안에 두면 이름이 한 번만 등장해 그 실패가
 *  **구조적으로 불가능**하다. 대가는 소비처가 `.spec` 을 거치는 것뿐이다.
 *
 * ★`reasoning` 유효값은 **검증하지 않는다** — `models.reasoning`(전역) 과 같은 규칙이다.
 *  지원 등급은 모델마다 다르고(sol 은 ultra 까지, claude SDK 는 max 까지) 벤더가 늘린다.
 *  우리가 흉내 낸 목록은 새 등급이 나올 때 멀쩡한 값을 막는다. 판정은 API 가 한다.
 *
 * 한계(정직하게): 같은 모델을 한 풀에 **두 번** 다른 강도로 넣는 것은 표현되지만,
 * 그럴 이유는 아직 없었다(자기 자신으로의 폴백). 필요해지면 그때 본다.
 */
export interface PoolEntry {
  /** `provider:model`. 파싱은 소비자 몫(parseModelSpec). */
  spec: string;
  /** 이 프로파일에서 이 모델의 추론 강도. 미지정 = 전역·카탈로그로 내려간다. */
  reasoning?: string;
  /**
   * 이 프로파일에서 이 모델을 **빠른 티어**로 굴릴지. 미지정 = 끔(종전 동작).
   *
   * ★유일한 값이 `"fast"` 인 이유: 백엔드가 모델마다 광고하는 추가 티어가 그것 하나다
   *  (`/models` 의 `additional_speed_tiers: ["fast"]`). 새 티어가 생기면 **의식적으로**
   *  더한다 — 아무 문자열이나 통과시키면 오타가 조용히 «켜짐» 이 된다.
   * ★대가가 있다: 백엔드 설명이 «1.5~2x speed, **increased usage**» 다(구독 한도를 더
   *  빨리 쓴다). 그래서 기본이 꺼짐이고 프로파일에 적어야만 켜진다.
   */
  speed?: "fast";
}

/** 명명된 모델 프로파일 — settings.json `models.profiles.<name>` 의 검증된 형태. */
export interface ModelProfile {
  /** 사람용 설명 (optional). */
  description?: string;
  /** 풀 안 순차 폴백(runPool) 순서. 표시용 문자열이 필요하면 `poolSpecs()`. */
  pool: PoolEntry[];
  /** 단일 프로파일 참조 — 프로파일 간(inter) 폴백 체인. 리스트 아님(순환·댕글링 차단). */
  fallback?: string;
  /**
   * 화면 배지 색 — `#rrggbb` (2026-08-24 사용자 요청).
   *
   * ★**형식을 고정하는 이유**: 이 값은 대시보드에서 CSS 로 나간다. 임의 문자열을 그대로
   *  꽂으면 스타일 주입이 된다. 그래서 경계(여기)에서 `#rrggbb` 만 통과시키고, 아니면
   *  **무시 + 부팅 경고**(조용히 버리면 사용자는 적었는데 왜 안 되는지 모른다).
   *
   * ★미지정 = 화면이 알아서 — `high`·`mid`·`low` 는 종전 색을 유지하고(회귀 0) 그 외
   *  이름은 중립. 색을 **이름에서 자동 생성하지 않는다**: 지금 필요 없는 부품이고,
   *  고를 수 없는 색이 예쁘지 않게 나오는 쪽이 더 나쁘다.
   */
  color?: string;
  /** 이 프로파일을 더한 플러그인. 사용자가 만든 것이 아니라서, 지정이 없을 때의 기본은 이것을 마지막에 고른다(`getDefaultProfileName`). */
  addedBy?: string;
  /** 파일에 없는 자동 조립이다(`AUTO_PROFILE`). */
  auto?: true;
}

/**
 * **플러그인이 더한 프로파일만 있을 때 함께 보이는 자동 조립** (2026-12-23). 프로파일이 하나라도 있으면 빌트인 자동 조립이 꺼지는데, 플러그인이 모델을
 * 하나 더했다고 쓰던 기본이 사라지면 안 된다. 파일에는 적지 않는다 — 읽을 때마다 지금 인증된 것으로 만들고, 사용자가 프로파일을 만들면 종전처럼 사라진다.
 * 이름이 `default` 가 아닌 것은 그 이름이 «상속» 별칭이라서다(`normalizeSessionModelProfile`).
 * 조립은 인증 판정을 아는 `llm-runtime/builtin-profiles.ts` 가 꽂는다.
 */
export const AUTO_PROFILE = "auto";
let autoProfile: (cwd: string) => ModelProfile | undefined = () => undefined;
export const setAutoProfileSource = (source: typeof autoProfile): void => { autoProfile = source; };

/** `#rrggbb` 만 통과 — 대시보드가 이 값을 CSS 로 쓴다(주입 차단은 여기 한 곳). */
export const isBadgeColor = (v: unknown): v is string =>
  typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v.trim());

/**
 * **프로파일 → settings.json 모양** — 읽기(`validateProfile`)의 거울 (2026-09-29).
 * ★메모리 모양(`PoolEntry.spec`)을 그대로 쓰면 **읽히지 않는다** — 파일의 풀 원소는 문자열이거나 `{ model, reasoning, speed }`
 *  이다. 2026-08-24(풀 원소 객체화) 뒤로 설치 마법사가 `{ spec }` 을 써 왔고, 그래서 수동 모드 설치의 프로파일이 통째로
 *  무시돼 옛 `.env` 의 REGION_A_MODELS 가 실제 모델을 정하고 있었다. 쓰는 곳은 전부 이걸 지난다.
 */
export const profileToSettingsJson = (p: ModelProfile): Record<string, unknown> => ({
  ...(p.description !== undefined ? { description: p.description } : {}),
  pool: p.pool.map((e) =>
    e.reasoning === undefined && e.speed === undefined
      ? e.spec
      : { model: e.spec, ...(e.reasoning !== undefined ? { reasoning: e.reasoning } : {}), ...(e.speed !== undefined ? { speed: e.speed } : {}) },
  ),
  ...(p.fallback !== undefined ? { fallback: p.fallback } : {}),
  ...(p.color !== undefined ? { color: p.color } : {}),
  ...(p.addedBy !== undefined ? { addedBy: p.addedBy } : {}),
});

/** 표시·파싱용 spec 문자열만 — 표현을 두 벌 들고 다니지 않기 위한 **파생**(정의점은 pool). */
export const poolSpecs = (pool: readonly PoolEntry[]): string[] =>
  pool.map((e) => e.spec);

/**
 * 사용자 정의 LLM provider — settings.json `models.providers.<name>` 의 검증된 형태
 * (2026-07-18, config-driven provider 개방). 하드코딩 5종(provider-registry) 과 동형이되
 * **새 이름만 추가**한다(precedence: 하드코딩 authoritative). 시크릿은 여기 없다 — apiKeyEnv
 * 로 env 를 참조하고 raw 키는 파일에 두지 않는다(loadModelProfiles 의 D5 원칙 계승).
 *
 * ★adapter 는 여기서 문자열로만 검증(비어있지 않음). "알려진 adapter 인가"(openai/claude/
 * codex-oauth) 판정은 LLM 층(provider-registry·llm-runtime)에서 — settings.ts 는 llm-runtime
 * 무참조(순환 0)라 RegionAAdapter 를 알지 못한다. 미지 adapter 거부는 소비 지점의 몫.
 */
export interface ModelProviderConfig {
  /** 이 provider 가 타는 어댑터 이름(문자열). known 검증은 LLM 층. */
  adapter: string;
  /** OpenAI-compatible baseURL(optional). undefined = 어댑터 정품 경로. */
  baseURL?: string;
  /**
   * apiKey 를 읽을 env 변수명. 파일에 raw 키 금지 — env 참조만. ★없으면 **키 없는 서버**(ollama·LM Studio 같은 로컬
   * 서버, 2026-09-28) — settings.json 에 `"apiKeyEnv": null` 로 **명시한** 것만 이렇게 된다(빠뜨림·오타는 버린다).
   * 그때는 `baseURL` 이 필수다(주소 없는 키 없는 provider 는 갈 곳이 없다).
   */
  apiKeyEnv?: string;
}

/** settings.json 최상위 형태 — 임의 키 허용(hooks·models·기타). */
export interface LoadedSettings {
  hooks?: Record<string, unknown>;
  /**
   * `models.default` = 기본 프로파일 포인터(어떤 프로파일이든 기본 지정), `models.profiles` =
   * 명명된 풀, `models.providers` = 사용자 정의 LLM provider(config-driven, 2026-07-18).
   */
  models?: {
    default?: unknown;
    profiles?: Record<string, unknown>;
    providers?: Record<string, unknown>;
    /** `models.limits` = 모델별 입력 크기 상한(관측값, 2026-07-26). loadModelInputLimits 참조. */
    limits?: Record<string, unknown>;
    compaction?: Record<string, unknown>;
    /** `models.reasoning` = 모델별 추론 강도 덮어쓰기(2026-08-14). loadModelReasoning 참조. */
    reasoning?: Record<string, unknown>;
  };
  /**
   * `modules.disabled` = 사용자가 끈 `kind:plugin` 모듈 이름 목록(ADR
   * 2026-07-17-module-capability-model §5.6 MVP). loadPlugins 가 이 목록을 스킵.
   * 코어(라우터·스토어)는 이 목록과 무관 — 애초에 kind:plugin 이 아니다.
   */
  /**
   * 모듈(플러그인) 상태.
   *
   * ★**두 모양을 다 읽는다** (2026-08-28). 새 모양은 이름별 객체(`{ weather: { enabled: false } }`)
   *  이고 옛 모양은 이름 배열(`{ disabled: ["weather"] }`)이다. 이 레포엔 설치본이 넷 돌고
   *  있어서 한쪽만 읽으면 **그 기계들이 조용히 설정을 잃는다.** 쓰기는 새 모양으로만 한다.
   */
  modules?: { disabled?: unknown; [name: string]: unknown };
  [key: string]: unknown;
}

/** 한 파일 읽기·파싱 — 부재/파싱실패/비객체 = undefined (never throw). */
const readOne = (p: string): LoadedSettings | undefined => {
  try {
    const raw = readFileSync(p, "utf8");
    const json = JSON.parse(raw) as unknown;
    if (json !== null && typeof json === "object" && !Array.isArray(json)) {
      return json as LoadedSettings;
    }
    return undefined;
  } catch {
    // 부재·파싱 실패 격리 (기존 loadSettingsHooks 동작 계승).
    return undefined;
  }
};

/** 레이어 하나 — 파싱된 settings + 어느 스코프/경로에서 왔는지(인벤토리 노출용, 2026-07-24). */
export interface SettingsLayer {
  /** "home" = `<home>/settings.json`. "project" = `.tiguclaw/settings.json`(+레거시 flat). */
  scope: "home" | "project";
  /** 절대 경로 — inventory 등 소비자가 source 로 노출. */
  path: string;
  settings: LoadedSettings;
}

/**
 * settings.json 레이어를 우선순위 순서로, 출처(scope/path) 를 보존한 채 반환: 홈 →
 * 프로젝트(.tiguclaw) → 프로젝트(레거시 flat). 존재·파싱 성공한 것만. 병합은 호출자가
 * 자기 의미로 수행(hooks=concat / profiles=override). cwd 옵셔널(기본 process.cwd()).
 *
 * 2026-07-24 — hooks 인벤토리 노출(daemon-engineer) 이 "어느 파일에서 온 훅인지" 를
 *  필요로 해 신설. `loadSettingsLayers` 는 이 함수의 `.settings` 투영(단일 파서 유지 —
 *  중복 readOne 0).
 */
/** 읽는 순서 그대로의 설정 파일 경로(뒤가 이긴다) — 로더와 «홈을 덮는 층» 판정이 같은 순서를 쓴다. */
const settingsSources = (cwd: string): { scope: "home" | "project"; path: string }[] => [
  { scope: "home", path: getPaths().settings },
  { scope: "project", path: projectScope(cwd).settings },
  { scope: "project", path: projectScopeLegacy(cwd).settings },
];

export const loadSettingsLayersWithSource = (
  cwd: string = process.cwd(),
): SettingsLayer[] => {
  const layers: SettingsLayer[] = [];
  for (const { scope, path } of settingsSources(cwd)) {
    const settings = readOne(path);
    if (settings !== undefined) layers.push({ scope, path, settings });
  }
  return layers;
};

/**
 * **프로필 컨테이너의 (이름, 원본 값) — 병합기와 같은 순회** (2026-12-03). `loadModelProfiles` 가 이것으로 읽고, 출처·쓰기 가드·풀 쓰기도
 * 이것으로 읽는다(같은 규칙을 여러 자리에서 흉내 내지 않으려고 — 배열 컨테이너·비열거 키(`length`)·상속 속성이 다 같은 답).
 */
export const profileEntries = (container: unknown): Array<[string, unknown]> =>
  container !== null && typeof container === "object" ? Object.entries(container as Record<string, unknown>) : [];

/**
 * **저장이 실제로 쓰는 자리** — 부모 폴더의 실경로 + 파일 이름. 마지막 요소(파일 자체의 심볼릭 링크)는 따라가지 않는다:
 * 원자 저장(`writeSettingsRootAtomic` — 임시 파일 → `rename`)은 링크 대상을 고치지 않고 **그 이름의 링크를 일반 파일로 바꾼다**(구현 R4).
 * 폴더 링크(macOS `/var` → `/private/var`)는 같게 본다 · 파일이 아직 없어도 된다.
 * ★**자리가 없으면 undefined** — 부모 폴더를 운영체제가 풀 수 없거나(없는 폴더를 지나는 `..` 등) 끝이 구분자(폴더여야 하는 경로)면
 *  그 경로로는 파일을 읽을 수 없다. 글자 정규화로 «같은 자리» 를 만들어 내지 않는다(구현 R8).
 */
const writePlaceOf = (p: string): string | undefined => {
  if (p.endsWith("/") || p.endsWith(path.sep)) return undefined;
  try {
    // ★`.native` — JS 판 `realpathSync` 는 `..` 를 먼저 글자로 지운다(실측: `h/jump/..` → `h`, native → 링크 대상의 부모).
    const parent = realpathSync.native(path.dirname(p));
    // 부모가 **폴더**여야 그 안의 파일이다 — `홈/settings.json/.` 처럼 부모가 파일이면 읽을 수 없는 경로다(구현 R9).
    if (!statSync(parent).isDirectory()) return undefined;
    return path.join(parent, path.basename(p));
  } catch {
    return undefined;
  }
};

/**
 * **이 층 경로가 홈에 쓴 파일을 읽는가 — 방향이 있다**(구현 R5): 홈은 «쓰는 자리»(`writePlaceOf` — 원자 저장은 그 이름을 교체한다),
 * 다른 층은 «나중에 읽는 자리»(링크를 끝까지 따라간 실경로 · 파일이 아직 없으면 쓰는 자리와 같은 규칙). 그래서
 * 홈 파일이 프로젝트 파일을 가리키는 링크면 아니고(쓰면 링크가 끊긴다), 프로젝트 파일이 홈 파일을 가리키는 링크면 맞다(새 홈을 읽는다).
 */
export const readsHomeFile = (layerPath: string, home: string): boolean => {
  // 링크를 **한 단계씩** 따라가다 홈의 쓰기 자리에 닿으면 «홈을 읽는다» — 그 홈이 링크이거나 아직 없어도(구현 R6). 최종 실경로만 비교하면
  //  «프로젝트 → 홈 → 다른 파일» 이나 «아직 없는 홈을 가리키는 링크» 를 놓친다.
  // ★POSIX 링크 대상은 **글자로 정규화하지 않고** 이어 붙인다 — `a/jump/../x` 의 `..` 는 파일시스템이 `jump` 를 먼저 따라간 뒤 적용한다(구현 R7-1).
  //  자리 비교는 `writePlaceOf`(부모 폴더 실경로)가 그 순서로 푼다. 상한은 **따라가는 횟수** 40 — 마지막에 도착한 자리도 비교한다(R7-2).
  // 홈 폴더가 없으면(아직 만들지 않은 홈) 정규화 경로로 — 홈은 쓰기 때 만들어진다.
  const homePlace = writePlaceOf(home) ?? path.resolve(home);
  let p = layerPath;
  for (let follows = 0; ; follows += 1) {
    const here = writePlaceOf(p);
    if (here === undefined) return false; // 읽을 수 없는 경로 — 홈을 다시 읽는 층이 아니다(R8)
    if (here === homePlace) return true;
    if (follows >= 40) return false;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return false;
    }
    if (!st.isSymbolicLink()) return false;
    const target = readlinkSync(p);
    const next = path.isAbsolute(target) ? target : `${path.dirname(p)}${path.sep}${target}`;
    // Windows는 링크를 따라갈 때 .·..를 먼저 접는다. normalize는 끝 구분자(파일로 읽을 수 없음)는 남긴다.
    p = process.platform === "win32" ? path.normalize(next) : next;
  }
};

/**
 * **홈을 실제로 덮는 프로젝트 층** — 홈과 **다른 파일**인 프로젝트 층만 (2026-12-03, `model_profile` 구현 R1-1).
 * ★데몬 cwd 가 홈이면 레거시 프로젝트 경로(`<cwd>/settings.json`)가 홈 파일 그 자체라 로더가 같은 파일을 두 층으로 낸다 —
 *  그걸 «프로젝트가 덮는다» 로 읽으면 정상 쓰기를 «효과 없음» 으로 거절한다.
 */
export const projectLayersOverHome = (cwd: string = process.cwd()): SettingsLayer[] => {
  const home = getPaths().settings;
  // 홈에 쓴 값을 실제로 덮는 것은 **홈 파일이 마지막으로 읽힐 자리 뒤**의 층뿐이다(뒤 층이 이긴다) — cwd 가 홈이면 레거시 경로로 홈이
  //  맨 뒤에 다시 읽혀 그 앞의 `.tiguclaw` 층은 덮지 못한다(구현 R2-1). 판정은 **경로 순서**로 한다 — 홈 파일이 아직 없어도(첫 쓰기)
  //  쓰고 나면 그 자리에서 읽힌다(구현 R3-1).
  const sources = settingsSources(cwd);
  let lastHome = 0;
  sources.forEach((s, i) => { if (i > 0 && readsHomeFile(s.path, home)) lastHome = i; });
  const out: SettingsLayer[] = [];
  sources.forEach((s, i) => {
    if (i <= lastHome || s.scope !== "project") return;
    const settings = readOne(s.path);
    if (settings !== undefined) out.push({ scope: s.scope, path: s.path, settings });
  });
  return out;
};

/**
 * **병합에서 채택된 그 프로필의 출처 층** — 같은 이름은 뒤 층이 이기되 **유효한 항목만** 채택된다(`loadModelProfiles` 와 같은 판정).
 * 원본 층 객체는 `JSON.parse` 결과(일반 객체)라 자기 키로만 본다. 없으면 undefined. (2026-12-03, `model_profile` 구현 R1-3)
 */
export const profileOrigin = (name: string, cwd: string = process.cwd()): "home" | "project" | undefined => {
  const home = getPaths().settings;
  let origin: "home" | "project" | undefined;
  for (const l of loadSettingsLayersWithSource(cwd)) {
    // 병합기와 같은 순회(`profileEntries`) — 그 이름의 항목이 유효할 때만 채택된다(구현 R2-2·R3-2).
    const hit = profileEntries(l.settings.models?.profiles).find(([n]) => n === name);
    if (hit === undefined || validateProfile(name, hit[1], false) === undefined) continue;
    origin = l.scope === "project" && !readsHomeFile(l.path, home) ? "project" : "home";
  }
  return origin;
};

/**
 * settings.json 레이어를 우선순위 순서로 반환: 홈 → 프로젝트(.tiguclaw) → 프로젝트(레거시 flat).
 * 존재·파싱 성공한 것만. 병합은 호출자가 자기 의미로 수행(hooks=concat / profiles=override).
 * cwd 옵셔널(기본 process.cwd()) — 프로젝트 스코프 정합.
 */
export const loadSettingsLayers = (
  cwd: string = process.cwd(),
): LoadedSettings[] => loadSettingsLayersWithSource(cwd).map((l) => l.settings);

/** 한 프로파일 값 shape 검증 — pool 이 문자열 배열이 아니면 무효(undefined). */
const validateProfile = (
  name: string,
  val: unknown,
  diagnose: boolean,
): ModelProfile | undefined => {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    if (diagnose) {
      console.warn(`[settings] models.profiles.${name}: 객체가 아님 — 무시.`);
    }
    return undefined;
  }
  const o = val as Record<string, unknown>;
  const raw = o.pool;
  if (!Array.isArray(raw)) {
    if (diagnose) {
      console.warn(`[settings] models.profiles.${name}: pool 이 배열이 아님 — 무시.`);
    }
    return undefined;
  }
  // ★문자열·객체 둘 다 받아 **여기서** 한 모양으로 만든다(2026-08-24). 경계에서 정규화하면
  //  하류 전부가 한 모양만 본다 — 각 소비처가 "문자열인가 객체인가" 를 다시 묻지 않는다.
  const pool: PoolEntry[] = [];
  for (const x of raw) {
    if (typeof x === "string") {
      if (x.trim() !== "") pool.push({ spec: x.trim() });
      continue;
    }
    if (x === null || typeof x !== "object" || Array.isArray(x)) {
      if (diagnose) {
        console.warn(
          `[settings] models.profiles.${name}: pool 원소가 문자열·객체가 아님 — 그 원소만 무시.`,
        );
      }
      continue;
    }
    const e = x as Record<string, unknown>;
    const spec = typeof e.model === "string" ? e.model.trim() : "";
    if (spec === "") {
      // ★조용히 넘기지 않는다 — 객체를 썼는데 `model` 이 없으면 그 줄은 의도가 있었다.
      if (diagnose) {
        console.warn(
          `[settings] models.profiles.${name}: pool 객체에 model 이 없음 — 그 원소만 무시.`,
        );
      }
      continue;
    }
    const r = typeof e.reasoning === "string" ? e.reasoning.trim() : "";
    // ★모르는 값은 **조용히 켜지 않는다** — 배지 색(`#rrggbb`)과 같은 규칙이다. 적었는데
    //  안 먹는 쪽이, 오타가 «켜짐» 이 되어 한도를 태우는 쪽보다 낫다.
    const sp = typeof e.speed === "string" ? e.speed.trim() : "";
    if (sp !== "" && sp !== "fast" && diagnose) {
      console.warn(
        `[settings] models.profiles.${name}: pool 원소 ${spec} 의 speed="${sp}" 는 모르는 값 — 무시(아는 값: fast).`,
      );
    }
    pool.push({
      spec,
      ...(r === "" ? {} : { reasoning: r }),
      ...(sp === "fast" ? { speed: "fast" as const } : {}),
    });
  }
  if (pool.length === 0 && raw.length > 0) {
    if (diagnose) {
      console.warn(`[settings] models.profiles.${name}: pool 에 유효 원소가 없음 — 무시.`);
    }
    return undefined;
  }
  const profile: ModelProfile = { pool };
  if (typeof o.addedBy === "string" && o.addedBy !== "") profile.addedBy = o.addedBy;
  if (typeof o.description === "string") profile.description = o.description;
  if (typeof o.fallback === "string" && o.fallback.trim() !== "") {
    profile.fallback = o.fallback.trim();
  }
  if (o.color !== undefined) {
    if (isBadgeColor(o.color)) profile.color = o.color.trim().toLowerCase();
    else if (diagnose) {
      console.warn(
        `[settings] models.profiles.${name}.color: '#rrggbb' 형식이 아님 — 무시(색은 기본값).`,
      );
    }
  }
  return profile;
};

/**
 * 검증된 모델 프로파일 맵 — 홈→프로젝트 병합(이름 충돌 시 프로젝트가 이김).
 * 무효 프로파일은 drop. diagnose=true(부팅 진단)일 때만 콘솔 경고(resolve-time 은 무음
 * — 턴당 스팸 방지). resolve-time 순환/댕글링은 resolveProfileChain 의 cycle-guard 가 처리.
 */
/**
 * 테스트용 — `pool` 배열만 떼어 정규화한다(파일·홈 없이 경계 판정을 실행으로 재려고).
 *
 * ★`__setCatalogForTest` 와 같은 관용구다. 이 판정(«아는 값만 켠다»)이 실행으로 안 재지면
 *  검사가 정규식 grep 으로 약해지고, 그러면 오타가 «켜짐» 이 되는 걸 못 잡는다.
 */
export const __parsePoolForTest = (raw: readonly unknown[]): PoolEntry[] =>
  validateProfile("__test", { pool: raw }, false)?.pool ?? [];

export const loadModelProfiles = (
  cwd: string = process.cwd(),
  diagnose = false,
): Record<string, ModelProfile> => {
  // ★프로토타입 없는 맵 (2026-12-03, `model_profile` 설계 R2-1) — 소비자가 이름으로 `profiles[name]` 을 읽는다. 일반 객체면
  //  `constructor` 같은 상속 속성이 «있는 프로필» 로 읽혀, 저장된 `models.default: "constructor"` 가 기본 프로필로 행세했다.
  const merged: Record<string, ModelProfile> = Object.create(null) as Record<string, ModelProfile>;
  // 홈이 먼저, 프로젝트가 나중 → 같은 이름은 프로젝트가 override(뒤가 이김).
  for (const layer of loadSettingsLayers(cwd)) {
    for (const [name, val] of profileEntries(layer.models?.profiles)) {
      const validated = validateProfile(name, val, diagnose);
      if (validated !== undefined) merged[name] = validated;
    }
  }
  const all = Object.values(merged);
  if (all.length > 0 && all.every((p) => p.addedBy !== undefined) && merged[AUTO_PROFILE] === undefined) {
    const auto = autoProfile(cwd);
    if (auto !== undefined) merged[AUTO_PROFILE] = { ...auto, auto: true };
  }
  return merged;
};

/**
 * **홈 층에서 읽히는 프로파일 수** — 프로젝트 층을 섞지 않는다 (2026-09-29).
 * ★홈에 무엇을 쓸지 정하는 판정(옛 .env 이전·설치 마법사 시드)은 홈만 봐야 한다 — 병합값을 보면 데몬 cwd 의 프로젝트
 *  프로파일 때문에 홈 이전이 건너뛰어졌다(적대 검토 P-3). 원시 키 수가 아니라 **읽히는** 수다 — 읽히지 않는 `{ spec }`
 *  시드를 «있음» 으로 세면 다시 시드하지 않았다(P-7). 플러그인이 더한 것(`addedBy`)은 사용자가 만든 것이 아니라서 세지 않는다.
 */
export const countHomeModelProfiles = (): number => {
  let n = 0;
  for (const layer of loadSettingsLayersWithSource()) {
    if (layer.scope !== "home") continue;
    const profiles = layer.settings.models?.profiles;
    if (profiles === null || typeof profiles !== "object") continue;
    for (const [name, val] of Object.entries(profiles as Record<string, unknown>)) {
      const p = validateProfile(name, val, false);
      if (p !== undefined && p.addedBy === undefined) n += 1;
    }
  }
  return n;
};

/**
 * 한 provider 값 shape 검증(2026-07-18) — adapter 가 비어있지 않은 문자열이어야 유효. `apiKeyEnv` 는 env 이름이거나
 * `null`(키 없는 서버 — 이때 baseURL 필수, 2026-09-28)이어야 한다. baseURL 은 optional. adapter 의 "known 여부"(openai/claude/codex-oauth)는 여기서
 * 판정하지 않는다(settings.ts 는 llm-runtime 무참조) — 소비 지점(provider-registry·parseModelSpec)
 * 이 미지 adapter 를 거부한다.
 */
const validateProviderConfig = (
  name: string,
  val: unknown,
  diagnose: boolean,
): ModelProviderConfig | undefined => {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    if (diagnose) {
      console.warn(`[settings] models.providers.${name}: 객체가 아님 — 무시.`);
    }
    return undefined;
  }
  const o = val as Record<string, unknown>;
  if (typeof o.adapter !== "string" || o.adapter.trim() === "") {
    if (diagnose) {
      console.warn(
        `[settings] models.providers.${name}: adapter 가 비어있지 않은 문자열이 아님 — 무시.`,
      );
    }
    return undefined;
  }
  const baseURL = typeof o.baseURL === "string" && o.baseURL.trim() !== "" ? o.baseURL.trim() : undefined;
  const known = new Set(["adapter", "baseURL", "apiKeyEnv", "addedBy"]); // addedBy = 더한 플러그인(`plugins/executor-model.ts`)
  const unknown = Object.keys(o).filter((k) => !known.has(k));
  if (diagnose && unknown.length > 0) {
    console.warn(`[settings] models.providers.${name}: 모르는 필드 ${unknown.map((k) => `\`${k}\``).join(", ")} — 무시합니다(쓰는 필드: adapter · baseURL · apiKeyEnv).`);
  }
  // 외부 실행기(`plugin:<이름>`)는 키도 주소도 없다 — 로그인은 상대 프로그램이 갖고 있다(2026-12-23).
  if (isExecutorId(o.adapter.trim())) {
    if (diagnose && (baseURL !== undefined || typeof o.apiKeyEnv === "string")) {
      console.warn(`[settings] models.providers.${name}: 플러그인 실행기는 \`baseURL\`·\`apiKeyEnv\` 를 쓰지 않습니다 — 그 두 값은 무시합니다.`);
    }
    return { adapter: o.adapter.trim() };
  }
  // ★**키 없는 서버는 `"apiKeyEnv": null` 로 명시한다** (2026-09-28 — 적대 검토 3라운드 끝에 판정 방식을 바꿈).
  //  «`apiKeyEnv` 가 없으면 키 없는 서버» 로 추론했더니, 빠뜨림·오타(`apikeyEnv`)·다른 도구 철자(`apiKey`)·가짜 키가 전부
  //  같은 모양이라 필드 이름으로 가를 때마다 한쪽이 샜다(원격 서버가 «인증됨» 으로 보이고 401 · 가짜 키가 있는 로컬 서버가
  //  통째로 버려짐). 모양이 겹치지 않게 **선언**을 받는다 — 없거나 잘못 적었으면 종전처럼 경고하고 버린다.
  if (o.apiKeyEnv === null) {
    if (baseURL === undefined) {
      if (diagnose) {
        console.warn(`[settings] models.providers.${name}: 키 없는 서버(\`"apiKeyEnv": null\`)는 \`baseURL\` 이 필요합니다 — 무시.`);
      }
      return undefined;
    }
    return { adapter: o.adapter.trim(), baseURL };
  }
  if (typeof o.apiKeyEnv !== "string" || o.apiKeyEnv.trim() === "") {
    if (diagnose) {
      console.warn(
        `[settings] models.providers.${name}: \`apiKeyEnv\`(키를 담은 환경변수 이름)가 없거나 비었습니다 — 무시. ` +
          `키가 필요 없는 서버면 \`"apiKeyEnv": null\` 로 적으세요.`,
      );
    }
    return undefined;
  }
  const apiKeyEnv = o.apiKeyEnv.trim();
  const config: ModelProviderConfig = { adapter: o.adapter.trim() };
  if (apiKeyEnv !== undefined) config.apiKeyEnv = apiKeyEnv;
  if (baseURL !== undefined) config.baseURL = baseURL;
  return config;
};

/**
 * 검증된 사용자 provider 맵(2026-07-18) — 홈→프로젝트 병합(이름 충돌 시 프로젝트가 이김,
 * loadModelProfiles 동형). 무효 config 는 drop. diagnose=true(부팅 진단)일 때만 콘솔 경고.
 *
 * ★precedence 는 여기서 강제하지 않는다 — 이 맵은 "settings.json 에 쓰인 것"의 순수 뷰다.
 * 하드코딩 5종이 authoritative(사용자가 override 못 함)라는 규칙은 소비 지점(provider-registry
 * resolveProviderConn / listProviderNames)이 하드코딩 우선 lookup 으로 강제한다.
 */
/**
 * settings.json 에 **적혀 있는** provider 이름(검증 전) — 적혀 있는데 검증에서 버려진 것을 «없음» 과 구분해 말하려고 쓴다.
 * ★구분하지 않으면 진단이 «`models.providers.X` 에 정의하세요» 라고 **틀리게** 안내한다 — 이미 정의했다(재검토 P2).
 */
export const writtenProviderNames = (cwd: string = process.cwd()): Set<string> => {
  const out = new Set<string>();
  for (const layer of loadSettingsLayers(cwd)) {
    const providers = layer.models?.providers;
    if (providers !== null && typeof providers === "object") for (const k of Object.keys(providers as object)) out.add(k);
  }
  return out;
};

export const loadModelProviders = (
  cwd: string = process.cwd(),
  diagnose = false,
): Record<string, ModelProviderConfig> => {
  // 프로토타입 없는 맵 — `loadModelProfiles` 와 같은 이유(이름으로 조회한다, 2026-12-03).
  const merged: Record<string, ModelProviderConfig> = Object.create(null) as Record<string, ModelProviderConfig>;
  for (const layer of loadSettingsLayers(cwd)) {
    const providers = layer.models?.providers;
    if (providers === null || typeof providers !== "object") continue;
    for (const [name, val] of Object.entries(
      providers as Record<string, unknown>,
    )) {
      const validated = validateProviderConfig(name, val, diagnose);
      if (validated !== undefined) merged[name] = validated;
    }
  }
  return merged;
};

/**
 * config-driven 오디오 전사 설정(2026-07-18, ADR 후보
 * docs/decisions/2026-07-18-transcription-config-driven.md) — settings.json `transcription:{}`.
 * `models.providers` 로더 패턴 동형(never-throw·layer 병합·diagnose 경고). 시크릿은 여기 없다 —
 * openai apiKey 는 `models.providers.<name>.apiKeyEnv`(env 참조) 경유. settings.ts 는 llm-runtime
 * 무참조라 provider/model 문자열만 담고, "known 여부"·해석은 소비 지점(transcription/ 팩토리) 몫.
 */
export interface TranscriptionConfig {
  /** 생략=true. false = 전사 끔(현행 path-reference 렌더). */
  enabled: boolean;
  /** 선택된 impl — "openai" | "local"(미래 user-defined). 생략 시 "openai". */
  provider: string;
  /** 언어 힌트(양 provider 공유, 예 "ko"). 미지정 = provider 자동감지. */
  language?: string;
  /** openai impl 설정(HTTP `/audio/transcriptions`). */
  openai?: {
    /** models.providers 중 baseURL/apiKey 공급원 이름. 생략 = "openai". */
    provider?: string;
    /** 전사 model 문자열. 생략 시 소비 지점 기본("gpt-4o-transcribe"). */
    model?: string;
  };
  /** local impl 설정(CLI spawn). */
  local?: {
    /** 바이너리 경로/이름(예 "whisper-cli"). */
    command?: string;
    /** 인자 배열 — 플레이스홀더 {file}/{language} 치환. */
    args?: string[];
    /** spawn 타임아웃(ms). 생략 시 소비 지점 기본. */
    timeoutMs?: number;
    /** 출력 회수 방식 지정 파일 — 지정 시 stdout 대신 이 파일({file} 치환 가능)을 읽음. */
    outputFile?: string;
  };
}

/**
 * 한 transcription 값 shape 검증 — never-throw, 무효/부재 필드는 안전 기본으로 채운다.
 * validateProviderConfig 동형(diagnose=true 부팅 진단에서만 경고). 최상위가 객체 아니면 undefined
 * → 로더가 해당 레이어 스킵. enabled 생략=true, provider 생략="openai".
 */
const validateTranscriptionConfig = (
  val: unknown,
  diagnose: boolean,
): TranscriptionConfig | undefined => {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    if (diagnose) {
      console.warn(`[settings] transcription: 객체가 아님 — 무시.`);
    }
    return undefined;
  }
  const o = val as Record<string, unknown>;
  const config: TranscriptionConfig = {
    enabled: o.enabled === undefined ? true : o.enabled === true,
    provider:
      typeof o.provider === "string" && o.provider.trim() !== ""
        ? o.provider.trim()
        : "openai",
  };
  if (typeof o.language === "string" && o.language.trim() !== "") {
    config.language = o.language.trim();
  }
  if (o.openai !== null && typeof o.openai === "object" && !Array.isArray(o.openai)) {
    const oa = o.openai as Record<string, unknown>;
    const openai: NonNullable<TranscriptionConfig["openai"]> = {};
    if (typeof oa.provider === "string" && oa.provider.trim() !== "") {
      openai.provider = oa.provider.trim();
    }
    if (typeof oa.model === "string" && oa.model.trim() !== "") {
      openai.model = oa.model.trim();
    }
    config.openai = openai;
  }
  if (o.local !== null && typeof o.local === "object" && !Array.isArray(o.local)) {
    const lo = o.local as Record<string, unknown>;
    const local: NonNullable<TranscriptionConfig["local"]> = {};
    if (typeof lo.command === "string" && lo.command.trim() !== "") {
      local.command = lo.command.trim();
    }
    if (Array.isArray(lo.args) && lo.args.every((x) => typeof x === "string")) {
      local.args = lo.args as string[];
    }
    if (typeof lo.timeoutMs === "number" && Number.isFinite(lo.timeoutMs) && lo.timeoutMs > 0) {
      local.timeoutMs = lo.timeoutMs;
    }
    if (typeof lo.outputFile === "string" && lo.outputFile.trim() !== "") {
      local.outputFile = lo.outputFile.trim();
    }
    config.local = local;
  }
  return config;
};

/**
 * 병합된 전사 설정(2026-07-18) — 홈→프로젝트(.tiguclaw) layer 병합(뒤가 이김, loadModelProfiles
 * 동형). 어느 레이어에도 `transcription` 키가 없으면 `undefined` 반환(호출자가 "기본 openai" 판정).
 * never-throw. diagnose=true(부팅 진단)일 때만 무효 shape 경고.
 *
 * ★반환 undefined 의 의미 = "명시 설정 없음"이지 "전사 끔"이 아니다 — 소비 지점(팩토리)이
 * undefined 를 "기본 openai enabled" 로 해석(contract §3, apiKey 부재면 graceful fallback).
 */
export const loadTranscriptionConfig = (
  cwd: string = process.cwd(),
  diagnose = false,
): TranscriptionConfig | undefined => {
  let merged: TranscriptionConfig | undefined;
  for (const layer of loadSettingsLayers(cwd)) {
    if (!("transcription" in layer)) continue;
    const validated = validateTranscriptionConfig(layer.transcription, diagnose);
    if (validated !== undefined) merged = validated; // 뒤 레이어(프로젝트)가 이김.
  }
  return merged;
};

/**
 * LLM 게이트웨이 설정(2026-07-26, ADR docs/decisions/2026-07-25-llm-gateway-openrouter-scope.md)
 * — settings.json `gateway:{}`. `transcription` 로더 패턴 동형(never-throw·layer 병합·diagnose).
 *
 * ★왜 settings.json 인가: 여기는 **매 요청 fresh read**(캐시 0)라 게이트웨이를 켜고/끄고 모델을
 *  바꾸는 데 **데몬 재시작이 불요**하다(env 는 부팅 고정이라 재시작 필요). 비서가 스스로
 *  게이트웨이를 토글할 수 있게 되는 것도 이 때문.
 *
 * ★시크릿은 여기 없다(D5 계승) — 게이트웨이 **토큰은 raw 로 파일에 두지 않고** `tokenEnv` 가
 *  가리키는 env 변수에서 읽는다(models.providers.apiKeyEnv 동형).
 */
export interface GatewayConfig {
  /** 생략=true(섹션을 썼다 = 구성 의도). false = 킬스위치(토큰은 둔 채 끔). */
  enabled: boolean;
  /** 토큰을 읽을 env 변수명. 생략 = "LLM_GATEWAY_TOKEN". 파일에 raw 토큰 금지 — env 참조만. */
  tokenEnv: string;
  /** 기본 모델 풀(`provider:model` | `tier:<프로파일>`). 생략 = env 폴백(소비 지점). */
  models?: string[];
  /** 동시 처리 상한(초과 429). 생략 = 소비 지점 기본(4). */
  maxConcurrency?: number;
}

/**
 * 한 gateway 값 shape 검증 — never-throw, 무효/부재는 안전 기본. validateTranscriptionConfig 동형.
 * 최상위가 객체 아니면 undefined → 로더가 해당 레이어 스킵(= 그 레이어엔 설정 없음).
 */
const validateGatewayConfig = (
  val: unknown,
  diagnose: boolean,
): GatewayConfig | undefined => {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    if (diagnose) console.warn(`[settings] gateway: 객체가 아님 — 무시.`);
    return undefined;
  }
  const o = val as Record<string, unknown>;
  const config: GatewayConfig = {
    enabled: o.enabled === undefined ? true : o.enabled === true,
    tokenEnv:
      typeof o.tokenEnv === "string" && o.tokenEnv.trim() !== ""
        ? o.tokenEnv.trim()
        : "LLM_GATEWAY_TOKEN",
  };
  if (Array.isArray(o.models)) {
    const models = o.models
      .filter((x): x is string => typeof x === "string" && x.trim() !== "")
      .map((x) => x.trim());
    if (models.length > 0) config.models = models;
  }
  if (
    typeof o.maxConcurrency === "number" &&
    Number.isInteger(o.maxConcurrency) &&
    o.maxConcurrency > 0
  ) {
    config.maxConcurrency = o.maxConcurrency;
  }
  return config;
};

/**
 * 병합된 게이트웨이 설정 — 홈→프로젝트 layer 병합(뒤가 이김). never-throw.
 *
 * ★반환 `undefined` = "settings.json 에 gateway 섹션 없음" → 소비 지점이 **레거시 env 경로**
 *  (LLM_GATEWAY_TOKEN 존재 = 활성)로 폴백한다 = 기존 사용자 회귀 0.
 */
export const loadGatewayConfig = (
  cwd: string = process.cwd(),
  diagnose = false,
): GatewayConfig | undefined => {
  let merged: GatewayConfig | undefined;
  for (const layer of loadSettingsLayers(cwd)) {
    if (!("gateway" in layer)) continue;
    const validated = validateGatewayConfig(layer.gateway, diagnose);
    if (validated !== undefined) merged = validated;
  }
  return merged;
};

/**
 * 웹 검색 provider 설정 (2026-07-26) — settings.json `search`.
 *
 * ```json
 * { "search": { "provider": "brave", "apiKeyEnv": "BRAVE_SEARCH_API_KEY" } }
 * ```
 *
 * ★왜 필요한가(원칙 #2 parity): claude 어댑터는 SDK 내장 WebSearch 로 열린 웹을 검색하는데
 *  codex 어댑터엔 검색 도구가 아예 없었다(WebFetch=URL 을 이미 알 때만). "모르는 것을 찾는" 게
 *  검색인데 그게 안 되니, 능력이 어댑터에 따라 갈렸다. 폴백(claude)으로 덮는 건 금지
 *  ([[feedback_no_cross_adapter_fallback]]) — 그 어댑터 안에서 닫는다.
 *
 * ★키는 settings 에 **넣지 않는다**(D5) — `apiKeyEnv` 로 env 이름만 가리킨다.
 * ★미설정이면 도구를 **등록조차 하지 않는다** — 항상 실패하는 도구를 목록에 두면 매 턴
 *  스키마 토큰만 먹는다(토큰 위생).
 */
export interface WebSearchConfig {
  provider: "brave" | "tavily";
  apiKey: string;
}

/** provider → 기본 env 이름. settings 없이 env 만 있어도 켜지게(설정 부담 0). */
const SEARCH_ENV_DEFAULTS: { provider: "brave" | "tavily"; env: string }[] = [
  { provider: "brave", env: "BRAVE_SEARCH_API_KEY" },
  { provider: "tavily", env: "TAVILY_API_KEY" },
];

/**
 * 검색 설정 해석 — settings.json 우선, 없으면 env 자동 감지. 키가 실제로 있어야 반환한다
 * (이름만 있고 값이 없으면 미설정과 같다). 미설정 = `undefined` = 도구 미등록.
 */
export const loadWebSearchConfig = (
  cwd: string = process.cwd(),
): WebSearchConfig | undefined => {
  for (const layer of loadSettingsLayers(cwd)) {
    const sec = layer.search;
    if (sec === null || typeof sec !== "object" || Array.isArray(sec)) continue;
    const o = sec as Record<string, unknown>;
    const provider = o.provider;
    if (provider !== "brave" && provider !== "tavily") continue;
    const envName =
      typeof o.apiKeyEnv === "string" && o.apiKeyEnv.trim() !== ""
        ? o.apiKeyEnv.trim()
        : SEARCH_ENV_DEFAULTS.find((d) => d.provider === provider)?.env;
    const key = envName === undefined ? "" : (process.env[envName] ?? "");
    if (key.trim() !== "") return { provider, apiKey: key.trim() };
  }
  // settings 미설정 — env 만으로 자동 감지.
  for (const d of SEARCH_ENV_DEFAULTS) {
    const key = process.env[d.env] ?? "";
    if (key.trim() !== "") return { provider: d.provider, apiKey: key.trim() };
  }
  return undefined;
};

/**
 * 모델별 **입력 크기 상한**(문자 수) — settings.json `models.limits`.
 *
 * ```json
 * { "models": { "limits": { "codex:gpt-5.5": { "maxInputChars": 600000 } } } }
 * ```
 *
 * ★왜 코드에 상수로 안 박는가: 이건 **관측값**이지 사양이 아니다. 백엔드가 바뀌면 같이
 *  변하고, 사용자마다 다른 모델을 쓴다. 코어는 "한도가 있으면 지킨다" 만 알고 **숫자는
 *  데이터로** 온다(핵심 설계: 코어 단순 불변 / 능력은 데이터).
 *
 * ★기본은 **한도 없음**. 관측 안 된 모델에 추측 한도를 씌우면 멀쩡한 모델을 건너뛴다 —
 *  모르는 것에 대해선 아무 것도 하지 않는 쪽이 안전하다.
 *
 * 키는 `adapter:model`(풀 표기 그대로). 값이 양의 정수가 아니면 무시(never-throw).
 */
export const loadModelInputLimits = (
  cwd: string = process.cwd(),
): Map<string, number> => {
  const out = new Map<string, number>();
  for (const layer of loadSettingsLayers(cwd)) {
    const limits = layer.models?.limits;
    if (limits === null || typeof limits !== "object" || Array.isArray(limits)) continue;
    for (const [key, val] of Object.entries(limits as Record<string, unknown>)) {
      if (val === null || typeof val !== "object" || Array.isArray(val)) continue;
      const n = (val as Record<string, unknown>).maxInputChars;
      if (typeof n === "number" && Number.isInteger(n) && n > 0) out.set(key, n);
    }
  }
  return out;
};

/** SDK 가 받는 `autoCompactWindow` 범위(토큰) — `sdk.d.ts` modelSettings 설명. 밖이면 SDK 가 조용히 기본으로 돌린다(실측 2026-11-28). */
export const AUTO_COMPACT_WINDOW_MIN = 100_000;
export const AUTO_COMPACT_WINDOW_MAX = 1_000_000;
const warnedAutoCompact = new Set<string>();

/**
 * 모델별 **Claude 자동 압축 창**(토큰) — settings.json `models.limits.<provider:model>.autoCompactWindow`.
 *
 * ```json
 * { "models": { "limits": { "anthropic:claude-opus-5-5": { "autoCompactWindow": 400000 } } } }
 * ```
 *
 * ★`maxInputChars` 와 **다른 계약**이다 — 저건 «이만큼 넘으면 이 모델을 건너뛴다»(입력 상한), 이건
 *  «SDK 가 이 창 크기 기준(− 3.3만)에서 스스로 접는다»(압축 시점). 그래서 로더를 따로 두고 모델 선별은
 *  이 값을 읽지 않는다. 읽는 쪽은 Claude 어댑터뿐이다.
 * ★이 로더는 **사용자가 적은 선택만** 돌려준다 — 숫자 = 그 창, `null` = «SDK 기본» 을 명시로 고름. 맵에 없는
 *  모델은 공통값(`loadAutoCompactWindowCommon` — 배포 기본 데이터 `defaults/settings.json`, 2026-12-11)을 받을 수
 *  있고, 받는 대상은 읽는 쪽(Claude 어댑터 `resolveClaudeAutoCompactWindow`)이 정한다.
 *  Claude 자동 압축을 끄는 손잡이가 아니다.
 * ★층 순서는 `loadSettingsLayers` 그대로, 뒤 층이 **이 필드 단위로** 이긴다. `null` = 앞 층 값을 지우고 SDK
 *  기본을 고른다(공통값도 안 건다). 정수 100,000~1,000,000 밖은 그 층만 무시하고 경고 한 번 —
 *  오타로 조용히 기본이 되지도, 앞 층 값이 조용히 사라지지도 않게.
 * ★키는 `provider:model` 풀 표기 그대로(`maxInputChars`·`models.reasoning` 과 같은 규칙). 별칭·`[1m]` 을
 *  정규화하지 않는다 — 명시한 대상에만 걸린다. 설계: docs/decisions/2026-11-28-claude-compaction-window-design.md §4.
 */
export const loadModelAutoCompactWindows = (
  cwd: string = process.cwd(),
): Map<string, number | null> => {
  const out = new Map<string, number | null>();
  for (const { path, settings } of loadSettingsLayersWithSource(cwd)) {
    const limits = settings.models?.limits;
    if (limits === null || typeof limits !== "object" || Array.isArray(limits)) continue;
    for (const [key, val] of Object.entries(limits as Record<string, unknown>)) {
      if (val === null || typeof val !== "object" || Array.isArray(val)) continue;
      if (!Object.prototype.hasOwnProperty.call(val, "autoCompactWindow")) continue;
      const n = (val as Record<string, unknown>).autoCompactWindow;
      if (n === null) {
        out.set(key, null);
      } else if (
        typeof n === "number" && Number.isInteger(n) &&
        n >= AUTO_COMPACT_WINDOW_MIN && n <= AUTO_COMPACT_WINDOW_MAX
      ) {
        out.set(key, n);
      } else {
        const sig = `${path}\u0000${key}\u0000${JSON.stringify(n)}`;
        if (!warnedAutoCompact.has(sig)) {
          warnedAutoCompact.add(sig);
          console.warn(
            `[settings] models.limits.${key}.autoCompactWindow=${JSON.stringify(n)} 무시(${path}) — ` +
              `정수 ${AUTO_COMPACT_WINDOW_MIN}~${AUTO_COMPACT_WINDOW_MAX} 또는 null(해제)만 받는다.`,
          );
        }
      }
    }
  }
  return out;
};

/** 앱이 싣고 나가는 **기본 설정 데이터** — 사용자 층(홈 → 프로젝트) 아래 맨 앞 층이다. built 는 `dist/defaults/`(copy-dist-assets). */
export const appDefaultSettingsPath = (): string => path.join(appRoot(), "defaults", "settings.json");

/**
 * **공통 Claude 자동 압축 창**(토큰) — settings.json `models.autoCompactWindow`.
 *
 * ```json
 * { "models": { "autoCompactWindow": 300000 } }
 * ```
 *
 * ★정본은 코드가 아니라 **배포 기본 데이터** `defaults/settings.json` 이다(2026-12-11 정태님 «공통 압축값도 데이터로
 *  빼두자»). 그 위에 홈 → 프로젝트 층을 `loadSettingsLayers` 순서로 얹고 **이 필드 단위로** 뒤 층이 이긴다 — 사용자는
 *  자기 settings.json 에 이 키 하나만 적으면 된다. `null` = 공통값 없음(SDK 기본). 숫자 범위·경고는 모델별 값과 같다
 *  (잘못된 층만 무시, 앞 층 유지). 기본 데이터를 못 읽으면 경고 한 번 뒤 공통값 없음(코드에 숨은 대체 숫자 없음).
 * ★이 값은 **창 크기**일 뿐이다 — 어느 모델이 받는지(대상)는 Claude 어댑터가 따로 정하고, 모델별 값(`models.limits`)이 이긴다.
 */
export const loadAutoCompactWindowCommon = (
  cwd: string = process.cwd(),
  defaultsPath: string = appDefaultSettingsPath(),
): number | null | undefined => {
  const base = readOne(defaultsPath);
  if (base === undefined && !warnedAutoCompact.has(`defaults\u0000${defaultsPath}`)) {
    warnedAutoCompact.add(`defaults\u0000${defaultsPath}`);
    console.warn(`[settings] 배포 기본 설정 데이터를 읽지 못해 그 층을 건너뛴다(${defaultsPath}) — 공통 models.autoCompactWindow 는 사용자 설정에 적은 값만 쓴다.`);
  }
  const layers = [...(base === undefined ? [] : [{ path: defaultsPath, settings: base }]), ...loadSettingsLayersWithSource(cwd)];
  let out: number | null | undefined;
  for (const { path, settings } of layers) {
    const models = settings.models;
    if (models === null || typeof models !== "object" || Array.isArray(models)) continue;
    if (!Object.prototype.hasOwnProperty.call(models, "autoCompactWindow")) continue;
    const n = (models as Record<string, unknown>).autoCompactWindow;
    if (n === null) {
      out = null;
    } else if (typeof n === "number" && Number.isInteger(n) && n >= AUTO_COMPACT_WINDOW_MIN && n <= AUTO_COMPACT_WINDOW_MAX) {
      out = n;
    } else {
      const sig = `${path}\u0000models\u0000${JSON.stringify(n)}`;
      if (!warnedAutoCompact.has(sig)) {
        warnedAutoCompact.add(sig);
        console.warn(
          `[settings] models.autoCompactWindow=${JSON.stringify(n)} 무시(${path}) — ` +
            `정수 ${AUTO_COMPACT_WINDOW_MIN}~${AUTO_COMPACT_WINDOW_MAX} 또는 null(해제)만 받는다.`,
        );
      }
    }
  }
  return out;
};

/**
 * 모델별 **추론 강도**(reasoning effort) 덮어쓰기 — settings.json `models.reasoning`.
 *
 * ```json
 * { "models": { "reasoning": { "codex:gpt-5.6-sol": "medium" } } }
 * ```
 *
 * ★기본값은 여기 없다 — **모델 카탈로그가 말해준다**(`default_reasoning_level`). codex
 *  백엔드는 모델마다 설계된 기본을 목록에 실어 내려주고(실측: sol=low · terra/luna/5.5=
 *  medium), 정품 CLI 는 그 값을 그대로 명시해 보낸다. 우리는 종전에 **아무것도 안 보내서**
 *  백엔드 기본을 받았고, 그건 카탈로그 기본과 달랐다(실측: 명시 low 로 바꾸니 출력 −37%).
 *  즉 우리는 "빠르게 쓰라고 만든 모델"을 더 무겁게 굴리고 있었다 — 고른 적 없이.
 *
 * ★그래서 모델별 표를 코드에 박지 않는다. sol=low·terra=medium 처럼 **이미 갈려 있고**
 *  모델이 늘 때마다 손으로 따라가야 하는 목록이 된다([[feedback_hand_maintained_lists]]).
 *  벤더가 내려주는 값을 쓰면 새 모델이 나와도 저절로 맞는다. 이 설정은 그 값을 **덮고
 *  싶을 때만** 쓰는 손잡이다(부재 = 카탈로그 기본).
 *
 * ★키는 `adapter:model`(풀 표기 그대로) — `models.limits` 와 같은 모양이다. 값은 문자열
 *  하나. **유효값 목록을 여기 박지 않는다**: 지원 강도도 모델마다 다르고(sol 은 max·ultra
 *  까지, 5.5 는 xhigh 까지) 카탈로그가 알려준다. 코어는 "문자열이면 전달" 만 하고, 안 되는
 *  값은 백엔드가 400 으로 말한다 — 우리가 흉내 낸 목록으로 멀쩡한 값을 막는 것보다 낫다.
 *
 * ★**claude 도 읽는다**(2026-08-14 22:15, cb67a55). 이 문단은 같은 날 12:20 에 "claude 는
 *  대상이 아니다 · 여기 적어도 claude 어댑터는 안 읽는다" 라고 적혔는데 열 시간 뒤에
 *  거짓이 됐다 — 손잡이가 한쪽에만 있으면 "설정을 적었는데 어댑터를 바꾸니 무시된다" 가
 *  되고 그게 원칙 #2 위반이라, claude 도 같은 함수(`resolveReasoningEffort`)를 쓰게 했다.
 *  차이는 **기본값**뿐이다: 카탈로그에 anthropic 기본이 없으므로 claude 는 자연히
 *  "덮어쓰기가 있을 때만" 이 된다(정품 Claude Code 도 안 보내니 그게 이미 같은 동작).
 *  SDK 유효값은 low|medium|high|xhigh|max.
 */
export const loadModelReasoning = (
  cwd: string = process.cwd(),
): Map<string, string> => {
  const out = new Map<string, string>();
  for (const layer of loadSettingsLayers(cwd)) {
    const r = layer.models?.reasoning;
    if (r === null || typeof r !== "object" || Array.isArray(r)) continue;
    for (const [key, val] of Object.entries(r as Record<string, unknown>)) {
      if (typeof val === "string" && val.trim() !== "") out.set(key, val.trim());
    }
  }
  return out;
};

/**
 * `models.reasoning.<provider:model>` **한 키만** 병합 수정 — `setDefaultProfile` 동형
 * (read-modify-write + 원자적 rename). 손으로 넣은 다른 키를 절대 안 건드린다.
 *
 * ★`effort === undefined` 는 **해제**다(그 키를 지운다 = 카탈로그 기본으로 복귀). 켜는 길만
 *  있고 끄는 길이 없으면 손잡이가 아니라 덫이다 — 한 번 적은 값이 영영 남는다.
 *
 * ★비면 섹션을 지운다(`reasoning: {}` · `models: {}` 를 남기지 않음). 빈 껍데기는 "여기
 *  뭔가 설정돼 있다" 는 거짓 신호를 준다 — 다음에 파일을 읽는 사람(사람이든 나든)이 잘못
 *  읽는다.
 *
 * 값 검증은 **여기 없다**(위 loadModelReasoning 주석과 같은 규칙): 지원 등급은 벤더가
 * 모델마다 늘리고, 우리가 흉내 낸 목록은 새 등급이 나올 때 멀쩡한 값을 막는다. 저장 즉시
 * 다음 턴부터 반영된다(설정은 매 턴 fresh — 재시작 불요).
 */
export const setModelReasoning = (
  key: string,
  effort: string | undefined,
): void => {
  const file = getPaths().settings;
  // ★깨져 있으면 **던진다** — 종전엔 `{}` 로 시작해 그 위에 덮었고, 그러면 이 파일의
  //  다른 설정(모델 프로파일·테마·gateway)이 함께 사라졌다([[settings-file]], 08-29).
  const root = readSettingsRootForWrite(file);
  const existingModels = root.models;
  const models: Record<string, unknown> =
    existingModels !== null &&
    typeof existingModels === "object" &&
    !Array.isArray(existingModels)
      ? (existingModels as Record<string, unknown>)
      : {};
  const existingReasoning = models.reasoning;
  const reasoning: Record<string, unknown> =
    existingReasoning !== null &&
    typeof existingReasoning === "object" &&
    !Array.isArray(existingReasoning)
      ? (existingReasoning as Record<string, unknown>)
      : {};
  if (effort === undefined) delete reasoning[key];
  else reasoning[key] = effort;
  if (Object.keys(reasoning).length === 0) delete models.reasoning;
  else models.reasoning = reasoning;
  if (Object.keys(models).length === 0) delete root.models;
  else root.models = models;
  writeSettingsRootAtomic(file, root);
};

/**
 * `models.profiles.<name>.pool` 의 **한 원소**에 추론 강도를 쓴다 (2026-08-24).
 *
 * ★`setModelReasoning`(전역)의 형제다. 다른 질문에 답한다 — 저건 *"이 모델은 어디서든"*,
 *  이건 *"이 프로파일에서 이 모델은"*. 비서가 "high 의 opus 를 중간강도로" 를 받으면
 *  이쪽이다. 이 길이 없으면 비서는 전역을 고쳐 **다른 프로파일까지 같이 바꾼다.**
 *
 * ★문자열 원소를 만나면 **객체로 승격**한다(`"a"` → `{model:"a",reasoning:"…"}`). 해제
 *  (`effort === undefined`)면 반대로 **문자열로 되돌린다** — 빈 껍데기(`{model:"a"}`)를
 *  남기지 않는다. 켜는 길만 있고 끄는 길이 없으면 손잡이가 아니라 덫이다(setModelReasoning
 *  과 같은 규칙).
 *
 * @returns 그 프로파일·모델을 못 찾았으면 false(조용히 만들지 않는다 — 없는 프로파일에
 *          설정을 심으면 사용자는 됐다고 믿는다). 홈 `settings.json` 만 쓴다.
 */
export const setProfilePoolReasoning = (
  profile: string,
  spec: string,
  effort: string | undefined,
): boolean => {
  const file = getPaths().settings;
  // ★깨져 있으면 **던진다** — 종전엔 `{}` 로 시작해 그 위에 덮었고, 그러면 이 파일의
  //  다른 설정(모델 프로파일·테마·gateway)이 함께 사라졌다([[settings-file]], 08-29).
  const root = readSettingsRootForWrite(file);
  const models = root.models;
  if (models === null || typeof models !== "object" || Array.isArray(models)) return false;
  const profiles = (models as Record<string, unknown>).profiles;
  if (profiles === null || typeof profiles !== "object" || Array.isArray(profiles)) return false;
  const prof = (profiles as Record<string, unknown>)[profile];
  if (prof === null || typeof prof !== "object" || Array.isArray(prof)) return false;
  const pool = (prof as Record<string, unknown>).pool;
  if (!Array.isArray(pool)) return false;

  let hit = false;
  for (let i = 0; i < pool.length; i += 1) {
    const x = pool[i];
    const cur =
      typeof x === "string"
        ? x.trim()
        : x !== null && typeof x === "object" && !Array.isArray(x)
          ? String((x as Record<string, unknown>).model ?? "").trim()
          : "";
    if (cur !== spec) continue;
    hit = true;
    if (effort === undefined) {
      pool[i] = cur; // 해제 = 문자열로 환원(빈 객체를 남기지 않는다).
    } else if (typeof x === "string") {
      pool[i] = { model: cur, reasoning: effort };
    } else {
      (x as Record<string, unknown>).reasoning = effort;
    }
  }
  if (!hit) return false;

  writeSettingsRootAtomic(file, root);
  return true;
};

/**
 * **홈 프로필 풀의 한 자리를 바꾼다** (2026-12-03, `model_profile` 의 `replace_model` — 설계 `docs/decisions/2026-12-03-model-profile-tool.md` §2-5).
 *
 * ★자리를 여기서 고르지 않는다 — 부르는 쪽이 넘긴 `pick(rawPool)` 이 **쓰기 직전 다시 읽은 원본 배열**로 판정을 처음부터 다시 하고
 *  바꿀 자리(또는 거절 사유)를 돌려준다. 계획과 쓰기 사이의 외부 편집(이름이 새로 모호해짐 · 같은 원소의 부속 설정 변경 · 다른 자리에
 *  같은 모델 추가 · 앞에 원소 삽입)을 같은 판정이 잡는다.
 * ★그 자리만 `to` 문자열로 바꾸고 프로필의 다른 키·다른 원소·다른 프로필·다른 최상위 키는 그대로 둔다(파일은 원자 쓰기로 다시 직렬화된다).
 * ★깨진 파일이면 던진다(그 위에 쓰지 않는다). 프로필·풀이 원본에 없으면 `"missing"`.
 */
export const replaceProfilePoolModel = (
  profile: string,
  pick: (rawPool: readonly unknown[]) => { index: number } | { reason: string },
  to: string,
): { ok: true } | { ok: false; reason: string } => {
  const file = getPaths().settings;
  const root = readSettingsRootForWrite(file);
  const models = root.models;
  const profiles = models !== null && typeof models === "object" && !Array.isArray(models) ? (models as Record<string, unknown>).profiles : undefined;
  // 병합기와 같은 순회로 그 이름의 원본 항목을 찾는다(배열 컨테이너도 — 구현 R3-3). 찾은 값은 `root` 안의 같은 객체라 그 자리에서 고친다.
  const prof = profileEntries(profiles).find(([n]) => n === profile)?.[1];
  const pool = prof !== null && typeof prof === "object" && !Array.isArray(prof) ? (prof as Record<string, unknown>).pool : undefined;
  if (!Array.isArray(pool)) return { ok: false, reason: "missing" };
  const r = pick(pool);
  if ("reason" in r) return { ok: false, reason: r.reason };
  pool[r.index] = to;
  writeSettingsRootAtomic(file, root);
  return { ok: true };
};

/**
 * 화면 **언어**를 쓴다 (2026-08-25). `settings.json` 의 `locale` 한 키만 read-modify-write.
 *
 * ★설치 안 된 언어는 거절한다 — 조용히 기본으로 떨어지면 사용자는 "바꿨는데 왜 그대로지" 만
 *  본다. 목록은 `locales/` 파일이 정하므로 여기서 이름을 열거하지 않는다.
 * ★캐시 무효화는 `i18n` 이 **파일 수정 시각**으로 한다 — 여기서 손으로 비우지 않는다.
 */
/**
 * `i18n` 지연 로드 — `i18n` 이 `settings` 를 import 하므로 최상위에서 맞물면 순환이다.
 * 쓰기 경로에서만 필요하니 그때 가져온다(부팅 경로 영향 0).
 */
const requireI18n = (): { availableLocales: () => string[] } =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  createRequire(import.meta.url)("./i18n.js") as { availableLocales: () => string[] };

export const setLocale = (locale: string): boolean => {
  const want = locale.trim();
  if (want === "") return false;
  // 순환 import 를 피해 지연 로드(i18n → settings 를 이미 쓴다).
  const { availableLocales } = requireI18n();
  if (!availableLocales().includes(want)) return false;
  const file = getPaths().settings;
  // ★깨져 있으면 **던진다** — 종전엔 `{}` 로 시작해 그 위에 덮었고, 그러면 이 파일의
  //  다른 설정(모델 프로파일·테마·gateway)이 함께 사라졌다([[settings-file]], 08-29).
  const root = readSettingsRootForWrite(file);
  root.locale = want;
  writeSettingsRootAtomic(file, root);
  return true;
};

/**
 * 테마 프리셋을 고른다 (2026-08-26). `setLocale` 과 **같은 모양**이다 —
 * `themes/<이름>.css` 가 목록이고 여기 이름만 적는다.
 *
 * ★`name === undefined` 면 **지운다**(= 프리셋 없이 제품 기본 팔레트). 안 고른 상태가
 *  정상이라 "해제" 가 있어야 한다.
 * ★설치 안 된 이름은 `false` — 조용한 성공 금지(호출자가 말해야 한다). 판정은 코어
 *  `availableThemes()` 한 곳이고, 호출자가 목록을 다시 만들지 않는다.
 *
 * @returns 설치 안 된 이름이면 `false`.
 */
export const setTheme = (name: string | undefined): boolean => {
  const want = name?.trim() ?? "";
  if (want !== "") {
    // 순환 import 회피 — `setLocale` 이 i18n 을 가져오는 것과 같은 수법.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { availableThemes } = createRequire(import.meta.url)("./theme.js") as {
      availableThemes: () => string[];
    };
    if (!availableThemes().includes(want)) return false;
  }
  const file = getPaths().settings;
  // ★깨져 있으면 **던진다** — 종전엔 `{}` 로 시작해 그 위에 덮었고, 그러면 이 파일의
  //  다른 설정(모델 프로파일·테마·gateway)이 함께 사라졌다([[settings-file]], 08-29).
  const root = readSettingsRootForWrite(file);
  if (want === "") delete root.theme;
  else root.theme = want;
  writeSettingsRootAtomic(file, root);
  return true;
};

/**
 * 대시보드 **브라우저 탭 제목** — `settings.json` 의 `dashboardTitle` (2026-10-01 정태님 «다른 걸로 바꿀 수 있으면»).
 * 비우면 기본 제목(`index.html` 의 것). 길이는 `DASHBOARD_TITLE_MAX` 로 자른다 — 탭에 다 보이지도 않는다.
 */
export const DASHBOARD_TITLE_MAX = 60;
/** 자르기는 **글자 단위**(UTF-16 단위로 자르면 이모지 반쪽이 남아 탭에 � 가 뜬다) · 자른 뒤 공백 정리 · 읽기·쓰기 같은 함수. */
const clampTitle = (v: string): string => Array.from(v.trim()).slice(0, DASHBOARD_TITLE_MAX).join("").trim();
export const readDashboardTitle = (cwd: string = process.cwd()): string => {
  let picked = "";
  for (const layer of loadSettingsLayers(cwd)) {
    const v = (layer as { dashboardTitle?: unknown }).dashboardTitle;
    if (typeof v === "string" && v.trim() !== "") picked = v;
  }
  return clampTitle(picked); // 손으로 고친 긴 값도 같은 상한
};
export const setDashboardTitle = (title: string | undefined): string => {
  const want = clampTitle(title ?? "");
  const file = getPaths().settings;
  const root = readSettingsRootForWrite(file); // 깨져 있으면 던진다 — 다른 설정을 덮지 않는다(setTheme 과 같은 규칙).
  if (want === "") delete root.dashboardTitle;
  else root.dashboardTitle = want;
  writeSettingsRootAtomic(file, root);
  return want;
};

/**
 * 프로파일 **배지 색**을 쓴다 (2026-08-25 사용자 요청 — 대시보드에서 고른다).
 *
 * `color === undefined` 면 **지운다**(= 기본색으로 되돌리기). 형식은 `isBadgeColor` 한 곳이
 * 판정한다 — 이 값은 화면에서 `el.style.color` 로 나가므로 경계가 하나여야 뚫리지 않는다.
 *
 * ★`setProfilePoolReasoning` 과 같은 형제 패턴이다: 읽고-고치고-원자 교체(tmp+rename).
 *  새 쓰기 경로를 만들지 않는다.
 * ★대비(WCAG) 검사는 **일부러 안 넣었다**(사용자 결정 2026-08-25): 배지 색은 화면을 보면서
 *  고르는 취향이고, 막는 것보다 고르게 두는 쪽이 맞다는 판단이다.
 *
 * @returns 그런 프로파일이 없으면 `false`(조용한 성공 금지 — 호출자가 말해야 한다).
 */
export const setProfileColor = (profile: string, color: string | undefined): boolean => {
  if (color !== undefined && !isBadgeColor(color)) return false;
  const file = getPaths().settings;
  // ★깨져 있으면 **던진다** — 종전엔 `{}` 로 시작해 그 위에 덮었고, 그러면 이 파일의
  //  다른 설정(모델 프로파일·테마·gateway)이 함께 사라졌다([[settings-file]], 08-29).
  const root = readSettingsRootForWrite(file);
  const models = root.models;
  if (models === null || typeof models !== "object" || Array.isArray(models)) return false;
  const profiles = (models as Record<string, unknown>).profiles;
  if (profiles === null || typeof profiles !== "object" || Array.isArray(profiles)) return false;
  const prof = (profiles as Record<string, unknown>)[profile];
  if (prof === null || typeof prof !== "object" || Array.isArray(prof)) return false;

  const rec = prof as Record<string, unknown>;
  if (color === undefined) delete rec.color;
  else rec.color = color.trim().toLowerCase();

  writeSettingsRootAtomic(file, root);
  return true;
};

/**
 * **빌트인 프로파일의 배지 색** — `models.builtinColors.<등급>` (2026-10-14 정태님 신고: «설정 파일이 없는
 * 기본 프로파일 상태에서 색을 고르면 오류»).
 *
 * ★빌트인은 디스크에 **프로파일로** 쓰지 않는다(`builtin-profiles.ts` — `models.profiles` 에 하나라도 생기면
 *  사용자 프로파일이 통째로 이겨 자동 조립이 꺼진다). 그래서 색만 이 칸에 둔다. 사용자 프로파일의 색은 지금처럼
 *  그 프로파일 안(`models.profiles.<name>.color`)이고, 이 칸은 **빌트인이 보일 때만** 읽힌다.
 */
export const readBuiltinProfileColors = (cwd?: string): Record<string, string> => {
  const out: Record<string, string> = {};
  try {
    for (const layer of loadSettingsLayers(cwd)) {
      const m = (layer as { models?: unknown }).models;
      if (typeof m !== "object" || m === null) continue;
      const c = (m as { builtinColors?: unknown }).builtinColors;
      if (typeof c !== "object" || c === null || Array.isArray(c)) continue;
      for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
        if (out[k] === undefined && isBadgeColor(v)) out[k] = v.trim().toLowerCase();
      }
    }
  } catch {
    /* 읽기·파싱 실패 = 없음(never throw) */
  }
  return out;
};

/** `color === undefined` = 지우기(기본색). 형식이 틀리면 `false`. 등급 이름 판정은 호출자(`builtin-profiles`)가 한다. */
export const setBuiltinProfileColor = (tier: string, color: string | undefined): boolean => {
  if (color !== undefined && !isBadgeColor(color)) return false;
  const file = getPaths().settings;
  const root = readSettingsRootForWrite(file);
  const models = root.models;
  if (models !== undefined && (models === null || typeof models !== "object" || Array.isArray(models))) return false;
  const m = { ...((models ?? {}) as Record<string, unknown>) };
  const cur = m.builtinColors;
  if (cur !== undefined && (cur === null || typeof cur !== "object" || Array.isArray(cur))) return false;
  const colors = { ...((cur ?? {}) as Record<string, unknown>) };
  if (color === undefined) delete colors[tier];
  else colors[tier] = color.trim().toLowerCase();
  if (Object.keys(colors).length === 0) delete m.builtinColors;
  else m.builtinColors = colors;
  // 지울 것도 없던 새 설치에 빈 `models: {}` 를 만들지 않는다.
  if (Object.keys(m).length === 0) delete root.models;
  else root.models = m;
  writeSettingsRootAtomic(file, root);
  return true;
};

/**
 * 스케줄 **전달** 실패 시 자동 재전송 여부 — settings.json `scheduler.retryFailedDispatch`
 * (기본 **켜짐**). 명시 `false` 일 때만 끈다(부재·오타·비-boolean = 기본값 유지, never-throw).
 *
 * ★왜 코드가 읽는 플래그인가(soft enforcement 와의 구분): SYSTEM.md 문구는 **비서의 판단**을
 *  제약하는 수단이라 자동화된 코드 경로엔 집행력이 없다. 이건 사람 없이 도는 동작이므로
 *  실제 스위치가 필요하다. 반대로 `selfDevelopment` 처럼 비서가 지키는 규칙은 코드가 읽지
 *  않는다(하드 게이트 금지 — feedback_destructive_actions_soft_enforcement).
 *
 * ★이 스위치가 있어야 "자동 조치 + 통보" 가 성립한다. 통보를 받은 사용자가 "그거 하지 마"
 *  라고 했을 때 끌 수단이 없으면 통보는 사후 고지일 뿐 선택지가 아니다.
 */
export const loadSchedulerRetryEnabled = (
  cwd: string = process.cwd(),
): boolean => {
  let enabled = true;
  for (const layer of loadSettingsLayers(cwd)) {
    const sec = layer.scheduler;
    if (sec === null || typeof sec !== "object" || Array.isArray(sec)) continue;
    const v = (sec as Record<string, unknown>).retryFailedDispatch;
    if (typeof v === "boolean") enabled = v;
  }
  return enabled;
};

/**
 * 한도 자동 이어가기 — `settings.json` `limitResume.enabled` (2026-10-23, 설계 2026-10-22-limit-auto-resume §3.1).
 * ★기본 **꺼짐**(사용자 결정 §9-1) — 자는 동안 비서가 스스로 일을 재개하는 것이라, 처음 받는 사용자가 모르는 사이 비용·변경이 생기면 안 된다.
 * 읽는 시점은 한도 실패가 난 그 순간뿐이다(매 턴 아님). 끈 뒤에도 대화에 이미 걸린 타이머는 그대로 운다(패널·`/schedule delete` 로 지운다).
 *  전용 세션 스케줄의 다시 실행(`schedule-rerun.ts`)은 지울 표시가 없어 돌리기 직전에도 이 값을 본다 — 끄면 멈춘다(2026-12-26).
 */
export const loadLimitResumeEnabled = (
  cwd: string = process.cwd(),
): boolean => layeredBool(cwd, ["limitResume", "enabled"]) ?? false;

/**
 * 레이어(홈 → 프로젝트 → 레거시)를 돌며 `path` 의 **불리언만** 본다 — **뒤가 이긴다**, 불리언이 아니거나 없으면 그 레이어는 건너뛴다.
 * 켜고 끄는 설정 줄(`limitResume.enabled`·`jobs.notifyOwner.enabled`)이 같은 규칙이라 한 곳에 둔다(2026-11-02 GPT 설계 검토 — 같은 정책의 두 번째 자리).
 */
const layeredBool = (cwd: string, path: readonly string[]): boolean | undefined => {
  let out: boolean | undefined;
  for (const layer of loadSettingsLayers(cwd)) {
    let cur: unknown = layer;
    for (const k of path) cur = cur !== null && typeof cur === "object" && !Array.isArray(cur) ? (cur as Record<string, unknown>)[k] : undefined;
    if (typeof cur === "boolean") out = cur;
  }
  return out;
};

/**
 * 작업자 알림 `notify_owner` 켜기 — `settings.json` `jobs.notifyOwner.enabled` (2026-11-02 정태님 «설정으로 컨트롤 · 기본은 일단 꺼놓고»,
 * 설계 docs/decisions/2026-11-02-notify-owner-setting.md). ★기본 **꺼짐** — 키가 없는 기존 설치도 꺼짐이고, 명시한 `true` 만 켠다.
 * 꺼짐 = 작업자에게 도구를 안 주고(`notify-owner-mcp.ts`), 이미 등록된 도구의 호출도 거절하고(`notifyOwner`), 알림 때문에 따로 여는 모델
 * 호출(세션 알림 턴·매니저 거두기 깨움)을 하지 않는다. 그 자리들이 **매번 새로 읽는다** — 재시작 없이 반영된다.
 * ★`jobs.progressNotice`(하네스의 주기 진행 알림)와 다른 기능이다 — 서로 읽지도 쓰지도 않는다.
 */
export const loadNotifyOwnerEnabled = (
  cwd: string = process.cwd(),
): boolean => layeredBool(cwd, ["jobs", "notifyOwner", "enabled"]) ?? false;

/**
 * 작업자 알림 켜기 쓰기 — 대시보드 설정 줄이 부른다. 홈 `settings.json` 의 `jobs.notifyOwner.enabled` **한 키만** 바꾼다
 * (`jobs.progressNotice`·같은 블록의 다른 키·다른 설정 보존 · 깨진 파일 위엔 쓰지 않는다 — 형제 `setLimitResumeEnabled` 와 같은 모양).
 */
export const setNotifyOwnerEnabled = (enabled: boolean): void => {
  const file = getPaths().settings;
  const root = readSettingsRootForWrite(file);
  const obj = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const jobs = obj(root.jobs);
  const notifyOwner = obj(jobs.notifyOwner);
  notifyOwner.enabled = enabled;
  jobs.notifyOwner = notifyOwner;
  root.jobs = jobs;
  writeSettingsRootAtomic(file, root);
};

/**
 * 한도 자동 이어가기 쓰기 — 대시보드 설정 줄이 부른다(2026-10-23, docs/decisions/2026-10-23-limit-resume-dashboard-toggle.md).
 * 홈 `settings.json` 의 `limitResume.enabled` **한 키만** 바꾼다(같은 블록·다른 설정 보존). 읽기는 위 `loadLimitResumeEnabled` 한 곳 —
 * 프로젝트 레이어가 덮고 있으면 유효값은 쓴 값과 다를 수 있다(그래서 브리지는 쓴 뒤 다시 읽은 값을 돌려준다).
 */
export const setLimitResumeEnabled = (enabled: boolean): void => {
  const file = getPaths().settings;
  // ★깨져 있으면 던진다 — `{}` 로 덮으면 이 파일의 다른 설정이 함께 사라진다(형제와 동형).
  const root = readSettingsRootForWrite(file);
  const existing = root.limitResume;
  const limitResume: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  limitResume.enabled = enabled;
  root.limitResume = limitResume;
  writeSettingsRootAtomic(file, root);
};

/**
 * 프로파일 이름 → 순서 있는 풀 체인(raw `provider:model` 배열들).
 *  - 각 원소 = 한 프로파일의 pool(파싱 전 raw). 파싱/ModelSpec 변환은 llm-runtime 몫.
 *  - `.fallback` 을 따라 조립하되 visited-set 로 순환 절단, 댕글링 참조는 그 엣지 drop(체인 종료).
 *  - 빈 풀도 그대로 push(다운스트림이 [] 로 걸러 다음 풀로 흐름 — ADR (d)).
 *  - name 이 프로파일이 아니면 [](직접 spec·어댑터 디폴트는 호출자가 폴백 처리).
 */
export const resolveProfileChain = (
  name: string,
  cwd: string = process.cwd(),
): PoolEntry[][] => {
  const profiles = loadModelProfiles(cwd);
  if (profiles[name] === undefined) return [];
  const chain: PoolEntry[][] = [];
  const visited = new Set<string>();
  // 한 프로파일에서 .fallback 링크를 따라가며 풀을 누적(순환·댕글링 절단). visited 공유.
  const follow = (start: string | undefined): void => {
    let cur = start;
    while (cur !== undefined && !visited.has(cur)) {
      const prof: ModelProfile | undefined = profiles[cur];
      if (prof === undefined) break; // 댕글링 fallback → 엣지 drop(체인 종료).
      visited.add(cur);
      chain.push(prof.pool);
      cur = prof.fallback; // 다음 프로파일(있으면). 순환은 while 조건이 절단.
    }
  };
  follow(name);
  // ★최종 폴백 = 지정된 default 프로파일(사용자 요청 2026-07-18). 명시 .fallback 체인이
  //  default 를 안 거쳤으면 default 프로파일 풀(+그 자신의 .fallback 체인)을 말미에 덧붙인다.
  //  요청 프로파일이 default 이거나 이미 경유했으면 visited 로 no-op. 이건 인터-프로파일
  //  (구조적) 폴백 층 — 풀 내(runPool) 임의실패 폴백과 분리 유지(feedback_no_cross_adapter_fallback).
  follow(getDefaultProfileName(cwd));
  return chain;
};

/**
 * 기본 프로파일 이름 — settings.json `models.default`(포인터).
 *  - 어떤 프로파일도 기본이 될 수 있게 하는 간접 지시자. resolveModelSpecs 의 메인 턴 풀 해석이
 *    하드코딩 `"default"` 대신 이 값을 쓴다.
 *  - 병합 의미: 홈→프로젝트 순서로 훑어 마지막 비어있지 않은 문자열이 이김(프로파일 override 와 동형).
 *  - ★미지정/댕글링 폴백 = **첫 프로파일**(사용자 요청 2026-07-18). 포인터가 없거나 오타·
 *    삭제된 이름을 가리키면, 하드코딩 `"default"` 가 아니라 settings.json 에 쓰인 순서상
 *    첫 프로파일을 기본으로 쓴다(사용자가 커스텀 이름만 뒀을 때 어댑터 디폴트로 무너지지
 *    않게). 프로파일이 0개면 `"default"`(어댑터 디폴트로 흐르는 무해한 이름).
 */
export const getDefaultProfileName = (
  cwd: string = process.cwd(),
): string => {
  let explicit: string | undefined;
  for (const layer of loadSettingsLayers(cwd)) {
    const d = layer.models?.default;
    if (typeof d === "string" && d.trim() !== "") explicit = d.trim();
  }
  const profiles = loadModelProfiles(cwd);
  // 명시 포인터가 실존 프로파일이면 그것.
  if (explicit !== undefined && profiles[explicit] !== undefined) return explicit;
  // 사용자 프로파일이 **하나도 없으면**(빌트인) 포인터를 그대로 돌려준다(2026-10-14). ★2026-10-22 부터 빌트인은 `default` 하나라
  //  이 값은 실행·표시에 영향이 없다 — 화면은 `effectiveDefaultProfileName`(빌트인이면 `default`), 실행은 `defaultPool`(빌트인 풀).
  if (explicit !== undefined && Object.keys(profiles).length === 0) return explicit;
  // 미지정/댕글링 → 첫 프로파일(순서상 처음). 없으면 "default"(어댑터 디폴트 폴백).
  //  ★플러그인이 더한 것은 뒤로 미룬다 — Gemini 를 연결했다고 기본 모델이 조용히 바뀌지 않게(2026-12-23).
  const names = Object.keys(profiles);
  return names.find((n) => profiles[n]!.addedBy === undefined) ?? names[0] ?? "default";
};

/**
 * 기본 프로파일 포인터 쓰기 — **홈 settings.json**(`getPaths().settings`) read-modify-write.
 *  - ★나머지 키 전부 보존: 파일 전체를 parse → `models.default` 만 세팅 → 2-space stringify.
 *    hooks·models.profiles·기타 최상위 키를 절대 건드리지 않는다(데이터 안전 핵심).
 *  - 파일 부재/파싱 실패 시 최소 `{}` 에서 시작(신규 생성). 원자적 쓰기(temp→rename)로 부분쓰기 차단.
 *  - name 유효성(실존 프로파일 여부)은 호출자(엔드포인트)가 검증 — 여기선 순수 저장.
 */
export const setDefaultProfile = (name: string): void => {
  const file = getPaths().settings;
  // ★깨져 있으면 **던진다** — 종전엔 `{}` 로 시작해 그 위에 덮었고, 그러면 이 파일의
  //  다른 설정(모델 프로파일·테마·gateway)이 함께 사라졌다([[settings-file]], 08-29).
  const root = readSettingsRootForWrite(file);
  const existingModels = root.models;
  const models: Record<string, unknown> =
    existingModels !== null &&
    typeof existingModels === "object" &&
    !Array.isArray(existingModels)
      ? (existingModels as Record<string, unknown>)
      : {};
  models.default = name;
  root.models = models;
  writeSettingsRootAtomic(file, root);
};

/**
 * egress 채널 — "이 답도 함께 보낼" 추가 채널 목록. `egress.channels` (문자열 배열).
 *
 * ★브라우저 localStorage 에 있던 것을 서버로 올렸다 (2026-08-10). 종전 주석은
 *  *"발신 좌표가 아니라 화면 설정"* 이라 적어놨는데 **틀렸다** — 이건 메시지를 어디로
 *  보낼지 정하는 값이라 동작 설정이다. 브라우저에만 있으니 **서버는 사용자가 켠 걸
 *  아예 몰랐고**, 그래서 서버가 스스로 만드는 발화(매니저 완료 재주입·스케줄·파일감시)는
 *  구조적으로 fan-out 을 못 탔다. 실사고: 몇 시간짜리 매니저가 끝났는데 텔레그램으로
 *  안 왔다 — 정작 그 자리에 없을 확률이 가장 높은 경우다.
 *
 * ★전역이다(세션별 아님). 컴포저 토글이 원래 탭 구분 없는 단일 집합이었고, 그걸
 *  세션별로 쪼개면 한 번 켠 게 새 탭마다 꺼져 사용자 기대와 어긋난다.
 */
/**
 * 메모리 인덱스 캡 — `settings.json` 의 `memory.indexCapBytes` (2026-09-02 정태님 요청:
 * *"옵션에 크기 조절 옵션을 넣고 줄일 수도 있고 늘릴 수도 있는거지"*).
 *
 * ★**기본값은 안 내렸다.** 정태님이 «반으로» 를 제안하셨고 재봤는데, 이 설치에선 20,480B
 *  에서 **사람이 쓴 77건**이 잘리고 그 안에 상시 행동 규칙이 들어 있었다
 *  (`style-never-auto-push-…`·`style-persistently-diagnose-…`, access 17~18).
 *  경계도 촘촘하다 — 잘리는 것의 최대 access 19 / 남는 것의 최소 20. 17~19회 읽힌 건
 *  죽은 게 아니라 **쓰이고 있는** 것이다. 이 레포는 같은 기제로 두 번 데였다
 *  ([[project_hotpath_bound_preserve_record]] — 캡 있는 자리에 도달해야 할 것을 두지 마라).
 * ★게다가 비용 근거도 약해졌다: 인덱스가 시스템 채널로 옮겨가(같은 날) 캐시가 10%다.
 *
 * ★그래서 **정하는 자리만 연다** — 설치마다 메모리 양도 예산도 다르고, 그건 우리가 아니라
 *  사용자가 안다. 값을 정하는 건 사용자, 기본을 정하는 건 실측이다.
 *
 * 범위는 **0 또는 4KB~512KB**. 상한이 없으면 무한 증가하고, 4KB 미만은 한 줄도 못 담아
 * «있는데 비어 보이는» 상태가 된다. 이상값은 **무시하고 기본값** — 설정 오타 하나로
 * 비서가 기억을 잃지 않게.
 *
 * ★**0 은 «인덱스를 아예 싣지 않는다» 는 뜻으로 연다** (2026-09-03 정태님: *"0이면 메모리
 *  인덱스가 하나도 안 들어가는 거고"*). 종전엔 0을 이상값으로 막았는데, 그건 «오타» 와
 *  «끄겠다는 의사» 를 같은 것으로 본 것이다. 슬라이더로 조절하는 자리가 생기면서 0은
 *  **도달 가능한 선택**이 됐고, 선택은 막는 게 아니라 그 뜻대로 따르는 게 맞다.
 *  ★끄면 비서는 검색(`search_memory`)으로만 기억에 닿는다 — 목록이 없으니 «무엇이 있는지»
 *   를 모른다. 그래도 그건 사용자가 아는 트레이드오프다.
 */
export const readMemoryIndexCapBytes = (fallback: number, cwd?: string): number => {
  try {
    for (const layer of loadSettingsLayers(cwd)) {
      const m = (layer as { memory?: unknown }).memory;
      if (typeof m !== "object" || m === null) continue;
      const raw = (m as { indexCapBytes?: unknown }).indexCapBytes;
      if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
      const v = Math.floor(raw);
      // 0 = 끄기(의사) / 1~4,095 = 한 줄도 못 담는 값(오타로 본다) / >512KB = 무한 증가
      if (v !== 0 && (v < 4_096 || v > 524_288)) continue;
      return v;
    }
  } catch {
    /* 읽기·파싱 실패 = 없음(never throw) */
  }
  return fallback;
};

/**
 * **오래 도는 매니저의 진행 알림** 설정 — `jobs.progressNotice = { enabled, intervalMinutes }` (2026-10-14 정태님:
 * *«시간은 변경 가능하고 켜고 끌 수도 있어야지»*). 설계 `docs/decisions/2026-10-14-job-progress-notice.md`.
 *
 * 기본: 켜짐 · 60분. 간격은 **10분~24시간**(분). 범위 밖·잘못된 값은 무시하고 기본값 — 오타 하나로 알림이 분 단위로 쏟아지거나
 * 영영 안 오지 않게. 점검 틱마다 새로 읽으므로 **재시작 없이** 반영된다.
 */
export const PROGRESS_NOTICE_DEFAULT_MINUTES = 60;
export const PROGRESS_NOTICE_MIN_MINUTES = 10;
export const PROGRESS_NOTICE_MAX_MINUTES = 24 * 60;

export const isProgressIntervalMinutes = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= PROGRESS_NOTICE_MIN_MINUTES && v <= PROGRESS_NOTICE_MAX_MINUTES;

export const readProgressNoticeSettings = (cwd?: string): { enabled: boolean; intervalMinutes: number } => {
  let enabled: boolean | undefined;
  let intervalMinutes: number | undefined;
  try {
    for (const layer of loadSettingsLayers(cwd)) {
      const j = (layer as { jobs?: unknown }).jobs;
      if (typeof j !== "object" || j === null) continue;
      const pn = (j as { progressNotice?: unknown }).progressNotice;
      if (typeof pn !== "object" || pn === null) continue;
      const e = (pn as { enabled?: unknown }).enabled;
      if (enabled === undefined && typeof e === "boolean") enabled = e;
      const m = (pn as { intervalMinutes?: unknown }).intervalMinutes;
      if (intervalMinutes === undefined && isProgressIntervalMinutes(m)) intervalMinutes = m;
    }
  } catch {
    /* 읽기·파싱 실패 = 없음(never throw) */
  }
  return { enabled: enabled ?? true, intervalMinutes: intervalMinutes ?? PROGRESS_NOTICE_DEFAULT_MINUTES };
};

/** 진행 알림 설정 쓰기 — `jobs.progressNotice` 의 **준 키만** 병합 수정(다른 키 보존). 간격 판정은 `isProgressIntervalMinutes` 한 곳. */
export const setProgressNoticeSettings = (patch: { enabled?: boolean; intervalMinutes?: number }): void => {
  if (patch.intervalMinutes !== undefined && !isProgressIntervalMinutes(patch.intervalMinutes)) {
    throw new Error(`intervalMinutes 는 ${String(PROGRESS_NOTICE_MIN_MINUTES)}~${String(PROGRESS_NOTICE_MAX_MINUTES)} 사이 정수여야 합니다.`);
  }
  const file = getPaths().settings;
  const root = readSettingsRootForWrite(file);
  const obj = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const jobs = obj(root.jobs);
  const pn = obj(jobs.progressNotice);
  if (patch.enabled !== undefined) pn.enabled = patch.enabled;
  if (patch.intervalMinutes !== undefined) pn.intervalMinutes = patch.intervalMinutes;
  jobs.progressNotice = pn;
  root.jobs = jobs;
  writeSettingsRootAtomic(file, root);
};

export const readEgressChannels = (cwd?: string): string[] => {
  try {
    for (const layer of loadSettingsLayers(cwd)) {
      const e = (layer as { egress?: unknown }).egress;
      if (typeof e !== "object" || e === null) continue;
      const raw = (e as { channels?: unknown }).channels;
      if (!Array.isArray(raw)) continue;
      return raw.filter(
        (x): x is string => typeof x === "string" && x.trim() !== "",
      );
    }
  } catch {
    /* 읽기·파싱 실패 = 없음(never throw) */
  }
  return [];
};

/** `egress.channels` **한 키만** 병합 수정 — setDefaultProfile 동형(다른 키 보존). */
export const setEgressChannels = (channels: string[]): void => {
  const file = getPaths().settings;
  // ★깨져 있으면 **던진다** — 종전엔 `{}` 로 시작해 그 위에 덮었고, 그러면 이 파일의
  //  다른 설정(모델 프로파일·테마·gateway)이 함께 사라졌다([[settings-file]], 08-29).
  const root = readSettingsRootForWrite(file);
  const existing = root.egress;
  const egress: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  egress.channels = channels.filter(
    (c) => typeof c === "string" && c.trim() !== "",
  );
  root.egress = egress;
  writeSettingsRootAtomic(file, root);
};

/**
 * 다음 메시지 제안 on/off — `suggestions.nextMessage.enabled` **한 키만** 병합 수정.
 *
 * `setDefaultProfile` 과 같은 패턴이다(read-modify-write + 원자적 rename): 손으로 넣은
 * 다른 키(모델 프로파일·게이트웨이·selfDevelopment…)를 통째로 덮어쓰면 안 된다.
 * 저장 즉시 다음 턴부터 반영된다 — 설정은 매 턴 fresh 로 읽힌다(재시작 불요).
 */
/**
 * 메모리 인덱스 캡 쓰기 — `memory.indexCapBytes` **한 키만** 병합 수정.
 *
 * ★화면(설정 → 슬라이더)이 부른다 (2026-09-03 정태님: *"설정에 메모리 인덱스 캡 사이즈
 *  수정하는 공간이 없어 … 슬라이더 같은 걸로 둬도 괜찮을 듯"*). 종전엔 `settings.json` 을
 *  손으로 고쳐야만 바뀌었다 — 옵션은 있는데 **사람이 쓸 자리가 없었다.**
 * ★값 판정은 **읽는 쪽과 같은 규칙**이다(`readMemoryIndexCapBytes`): `0`(끄기) 또는
 *  4,096~524,288. 여기서 범위를 다시 적으면 두 곳이 갈리므로 상수를 공유한다.
 */
export const MEMORY_INDEX_CAP_MIN = 4_096;
export const MEMORY_INDEX_CAP_MAX = 524_288;

/** 쓸 수 있는 값인가 — 화면·엔드포인트·읽기가 같은 판정을 쓴다(순수). */
export const isMemoryIndexCapValue = (v: unknown): v is number =>
  typeof v === "number" &&
  Number.isFinite(v) &&
  Number.isInteger(v) &&
  (v === 0 || (v >= MEMORY_INDEX_CAP_MIN && v <= MEMORY_INDEX_CAP_MAX));

export const setMemoryIndexCapBytes = (bytes: number): void => {
  if (!isMemoryIndexCapValue(bytes)) {
    throw new Error(
      `메모리 인덱스 캡은 0(끄기) 또는 ${MEMORY_INDEX_CAP_MIN}~${MEMORY_INDEX_CAP_MAX} 바이트여야 합니다.`,
    );
  }
  const file = getPaths().settings;
  // ★깨져 있으면 던진다 — `{}` 로 덮으면 이 파일의 다른 설정이 함께 사라진다(형제와 동형).
  const root = readSettingsRootForWrite(file);
  const existing = root.memory;
  const memory: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  memory.indexCapBytes = bytes;
  root.memory = memory;
  writeSettingsRootAtomic(file, root);
};

export const setSuggestionEnabled = (enabled: boolean): void => {
  const file = getPaths().settings;
  // ★깨져 있으면 **던진다** — 종전엔 `{}` 로 시작해 그 위에 덮었고, 그러면 이 파일의
  //  다른 설정(모델 프로파일·테마·gateway)이 함께 사라졌다([[settings-file]], 08-29).
  const root = readSettingsRootForWrite(file);
  const existing = root.suggestions;
  const suggestions: Record<string, unknown> =
    existing !== null && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  const existingNext = suggestions.nextMessage;
  const nextMessage: Record<string, unknown> =
    existingNext !== null &&
    typeof existingNext === "object" &&
    !Array.isArray(existingNext)
      ? (existingNext as Record<string, unknown>)
      : {};
  // enabled 만 건드린다 — 같은 블록의 `profile` 등 사용자가 넣은 값은 보존.
  nextMessage.enabled = enabled;
  suggestions.nextMessage = nextMessage;
  root.suggestions = suggestions;
  writeSettingsRootAtomic(file, root);
};

/**
 * 모듈(kind:plugin) 비활성 목록 — `modules.disabled` 문자열 배열을 레이어(홈→프로젝트)
 * 전체에서 합집합(union)으로 읽는다. hooks(concat) 와 같은 "추가적" 병합 의미 — 어느
 * 레이어든 그 이름을 disabled 로 올리면 전체에서 비활성(로컬이 홈 설정을 몰래 되살리지
 * 못하게 — 안전 쪽으로 편향). MVP 는 홈 settings.json 만 쓰지만(setModuleDisabled),
 * 읽기는 loadSettingsLayers 동형으로 프로젝트 레이어도 존중.
 */
const readDisabledModules = (cwd: string = process.cwd()): Set<string> => {
  const disabled = new Set<string>();
  for (const layer of loadSettingsLayers(cwd)) {
    const m = layer.modules;
    if (m === undefined || m === null || typeof m !== "object") continue;
    // ── 옛 모양: `disabled: ["a","b"]` (읽기 계속 지원) ──
    const list = (m as { disabled?: unknown }).disabled;
    if (Array.isArray(list)) {
      for (const name of list) {
        if (typeof name === "string" && name.trim() !== "") disabled.add(name.trim());
      }
    }
    // ── 새 모양: `{ a: { enabled: false } }` ──
    // ★**AND 로 합친다** — 어느 레이어든 `enabled: false` 면 꺼짐이다. 순진하게 "나중
    //  레이어가 이김" 으로 하면 **프로젝트 설정이 홈의 차단을 되살린다** — 그건 편의가
    //  아니라 보안 성질이 뒤집히는 것이다(옛 배열이 합집합이었던 이유가 그거다).
    // ★**없으면 켜짐**이다. 침묵을 꺼짐으로 읽으면 `/update` 로 새 번들 플러그인이 들어왔을
    //  때 **조용히 안 뜬다** — 사용자는 기능이 없어진 줄 안다.
    for (const [name, v] of Object.entries(m as Record<string, unknown>)) {
      if (name === "disabled") continue; // 옛 키는 위에서 처리했다.
      if (v === null || typeof v !== "object" || Array.isArray(v)) continue;
      if ((v as { enabled?: unknown }).enabled === false) disabled.add(name);
    }
  }
  return disabled;
};

/** 모듈(plugin) 이름 → 사용자가 껐는지(disabled). "off" 만 참 — 목록 부재/미기재는 false(inactive 아님, 이 함수 관할 밖). */
export const isModuleDisabled = (
  name: string,
  cwd: string = process.cwd(),
): boolean => readDisabledModules(cwd).has(name);

/**
 * 모듈 활성/비활성 쓰기 — **홈 settings.json** read-modify-write(setDefaultProfile 동형).
 *  - ★나머지 키 전부 보존(hooks·models·기타 최상위 키 무수정). 원자적 쓰기(temp→rename).
 *  - disabled=true → 목록에 추가(dedup). disabled=false → 목록에서 제거. 목록이 빈
 *    배열이 되면 `modules.disabled: []` 로 남긴다(부재와 동일 의미지만 파일에 흔적을
 *    남겨 다음 read 가 명시적 — 삭제 대신 빈 배열, 데이터 보존 철학).
 *  - name 유효성(실존 플러그인 여부)은 호출자(엔드포인트)가 검증 — 여기선 순수 저장.
 *  - MVP(ADR §5.6): 재시작해야 loadPlugins 스킵이 적용된다(핫토글 아님) — 호출자가
 *    안내(`requiresRestart:true`).
 */
export const setModuleDisabled = (name: string, disabled: boolean, opts: { forgetApprovals?: boolean } = {}): void => {
  const file = getPaths().settings;
  // ★깨져 있으면 **던진다** — 종전엔 `{}` 로 시작해 그 위에 덮었고, 그러면 이 파일의
  //  다른 설정(모델 프로파일·테마·gateway)이 함께 사라졌다([[settings-file]], 08-29).
  const root = readSettingsRootForWrite(file);
  const existingModules = root.modules;
  const modules: Record<string, unknown> =
    existingModules !== null &&
    typeof existingModules === "object" &&
    !Array.isArray(existingModules)
      ? (existingModules as Record<string, unknown>)
      : {};
  // ★**새 모양으로 쓴다** — 이름별 객체. 옛 배열은 읽기만 지원하고(위 `readDisabledModules`),
  //  여기서 그 이름을 **빼 준다**: 두 모양이 같은 이름을 두고 서로 다른 말을 하면 AND 규칙
  //  때문에 "켜기" 가 영영 안 먹는다(배열이 계속 이긴다).
  const existingList = modules.disabled;
  if (Array.isArray(existingList)) {
    const rest = existingList.filter((x) => typeof x === "string" && x !== name);
    if (rest.length > 0) modules.disabled = rest.sort();
    else delete modules.disabled;
  }
  const prev = modules[name];
  const entry: Record<string, unknown> =
    prev !== null && typeof prev === "object" && !Array.isArray(prev)
      ? (prev as Record<string, unknown>)
      : {};
  entry.enabled = !disabled;
  // 제거는 그 플러그인 커맨드의 승인도 같이 잊는다 — **같은 한 번의 쓰기**에(2026-11-03 공통 커맨드 §2.5 «제거»). 끄기는 보존한다.
  if (opts.forgetApprovals === true) delete entry.approvedCommands;
  modules[name] = entry;
  root.modules = modules;
  writeSettingsRootAtomic(file, root);
  // ★플러그인을 켜고 끄면 그 커맨드가 메뉴에 생기거나 사라진다 — **발행 자리는 여기 한 곳**(§2.5). 이 함수를 부르는 문이 다섯
  //  (제거·끄기·켜기·설치·모듈 화면)이라 문마다 달면 다음 문에서 샌다. 쓰기가 던지면 여기 오지 않는다(발행 0).
  getEventBus().publish({ type: "commands.changed", ts: Date.now(), payload: { reason: "module", name } });
};

/**
 * 플러그인 공통 실행형 커맨드의 **승인 기록** — 홈 `settings.json` `modules.<매니페스트 이름>.approvedCommands.<커맨드>` = 승인 지문
 * (2026-11-03 공통 커맨드 §2.5). ★**홈 파일만** 읽는다 — 데몬 cwd 레포의 설정이 플러그인 셸 실행을 미리 승인하지 못하게(층 병합 금지).
 * 호출마다 파일에서 읽는다(캐시 없음 — 키를 지우면 다음 호출부터 다시 묻는다). 깨진 파일이면 없는 것으로 읽는다(늘 묻는 쪽 — 안전 방향).
 */
export const readPluginCommandApproval = (pluginName: string, command: string): string | undefined => {
  let root: Record<string, unknown>;
  try {
    root = readSettingsRootForWrite(getPaths().settings);
  } catch {
    return undefined;
  }
  const entry = asRecord(asRecord(root.modules)?.[pluginName]);
  const v = asRecord(entry?.approvedCommands)?.[command];
  return typeof v === "string" ? v : undefined;
};

/**
 * 승인을 기록한다 — 동기 read-modify-write(다른 홈 설정 쓰기와 같은 규약: 읽기를 쓰기 직전에, 사이에 `await` 없음 → 프로세스 안 직렬화).
 * ★**쓰는 순간 읽은 파일**에서 그 플러그인이 꺼져 있으면(`enabled:false`·옛 `disabled` 목록) 기록하지 않고 `"disabled"` —
 *  발견(비동기)과 기록 사이에 제거·끄기가 끼어도 지운 승인이 되살아나지 않게(§2.5 «제거»). 깨진 파일·쓰기 실패는 **던진다**(호출자가 실행하지 않는다).
 */
export const recordPluginCommandApproval = (pluginName: string, command: string, print: string): "recorded" | "disabled" => {
  const file = getPaths().settings;
  const root = readSettingsRootForWrite(file);
  const modules = asRecord(root.modules) ?? {};
  const legacy = modules.disabled;
  if (Array.isArray(legacy) && legacy.includes(pluginName)) return "disabled";
  const entry = asRecord(modules[pluginName]) ?? {};
  if (entry.enabled === false) return "disabled";
  entry.approvedCommands = { ...(asRecord(entry.approvedCommands) ?? {}), [command]: print };
  modules[pluginName] = entry;
  root.modules = modules;
  writeSettingsRootAtomic(file, root);
  return "recorded";
};

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * 부팅 진단 — 프로파일의 댕글링 fallback·순환·빈 풀을 사람이 읽을 경고 문자열로 수집.
 * 데몬을 죽이지 않는다(never-throw at boot, ADR (d)) — 호출자가 로그로 표면화만.
 * resolve-time cycle-guard(resolveProfileChain)가 실집행이라 여기서는 가시화가 목적.
 */
export const diagnoseModelProfiles = (
  cwd: string = process.cwd(),
): string[] => {
  const issues: string[] = [];
  // diagnose=true → 무효 shape 프로파일은 loadModelProfiles 가 콘솔로 직접 경고(+drop).
  const profiles = loadModelProfiles(cwd, true);
  for (const [name, prof] of Object.entries(profiles)) {
    if (prof.pool.length === 0) {
      issues.push(`프로파일 '${name}' 의 pool 이 비어 있습니다(어댑터 디폴트/폴백으로 강등).`);
    }
    if (prof.fallback !== undefined && profiles[prof.fallback] === undefined) {
      issues.push(
        `프로파일 '${name}' 의 fallback '${prof.fallback}' 이 존재하지 않습니다(댕글링 — 폴백 없음처럼 처리).`,
      );
    }
  }
  // 순환 탐지 — 각 프로파일에서 fallback 을 따라가다 재방문하면 순환.
  for (const start of Object.keys(profiles)) {
    const seen = new Set<string>();
    let cur: string | undefined = start;
    while (cur !== undefined) {
      const prof: ModelProfile | undefined = profiles[cur];
      if (prof === undefined) break; // 댕글링 — 별도 위 진단.
      if (seen.has(cur)) {
        issues.push(
          `프로파일 '${start}' 의 fallback 체인에 순환이 있습니다('${cur}' 에서 절단).`,
        );
        break;
      }
      seen.add(cur);
      cur = prof.fallback;
    }
  }
  return issues;
};

// Adapter defaults and exact provider:model overrides are independent per field.
export const defaultKeepRatio = (() => {
  const n = Number(process.env.CODEX_COMPACT_LOW_WATER_RATIO);
  return Number.isFinite(n) && n > 0 && n < 1 ? n : 0.6;
})();
type CompactField = "compactWindowTokens" | "keepPercent";
const validCompactValue = (field: CompactField, v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 && (field !== "keepPercent" || v < 100);

export function readCompaction(adapter: "codex" | "openai", key = "", cwd?: string, defaultsPath = appDefaultSettingsPath()) {
  const layers = loadSettingsLayers(cwd);
  const base = readOne(defaultsPath);
  if (base) layers.unshift(base);
  function resolve(field: CompactField, fallback: number | null) {
    let model: number | undefined, common: number | undefined;
    for (const { models } of layers) {
      const a = asRecord(models?.compaction?.[adapter])?.[field];
      const m = key ? asRecord(models?.limits?.[key])?.[field] : undefined;
      if (a === null || validCompactValue(field, a)) common = a ?? undefined;
      if (m === null || validCompactValue(field, m)) model = m ?? undefined;
    }
    return { value: model ?? common ?? fallback, source: model != null ? "model" : common != null ? "adapter" : "product" };
  }
  return { window: resolve("compactWindowTokens", null), keep: resolve("keepPercent", defaultKeepRatio * 100) };
}

export function compactionSettings(body: Record<string, unknown>) {
  const { adapter, key, compactWindowTokens, keepPercent } = body;
  if ((adapter !== "codex" && adapter !== "openai") || typeof key !== "string" || (key && !/^[^:\s]+:\S.*$/u.test(key)))
    throw new Error("Invalid adapter or provider:model");
  if (key) {
    const provider = key.slice(0, key.indexOf(":"));
    const kind = PROVIDER_REGISTRY[provider]?.().adapter ?? loadModelProviders()[provider]?.adapter ?? "openai";
    if (kind !== (adapter === "codex" ? "codex-oauth" : "openai")) throw new Error("Incompatible provider");
  }
  if (compactWindowTokens !== undefined || keepPercent !== undefined) {
    if ((compactWindowTokens !== null && !validCompactValue("compactWindowTokens", compactWindowTokens)) ||
        (keepPercent !== null && !validCompactValue("keepPercent", keepPercent))) throw new Error("Invalid token window or percentage");
    const file = getPaths().settings;
    const root = readSettingsRootForWrite(file);
    const models = asRecord(root.models ?? {});
    const section = key ? "limits" : "compaction";
    const table = asRecord(models?.[section] ?? {});
    const row = asRecord(table?.[key || adapter] ?? {});
    if (!models || !table || !row) throw new Error("Invalid existing model settings");
    table[key || adapter] = { ...row, compactWindowTokens, keepPercent };
    models[section] = table;
    root.models = models;
    writeSettingsRootAtomic(file, root);
  }
  return readCompaction(adapter, key);
}
