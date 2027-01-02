/**
 * **모델 카탈로그 — 백엔드에게 직접 물어 최신 모델을 안다** (2026-08-13).
 *
 * 사용자: "최신 자동 추정이 가능한지가 중요한 부분이야" · "구독 어댑터 사용에 대한
 * 편의성 기능 같은 거지".
 *
 * ★왜 필요한가: 빌트인 표(`builtin-profiles.ts`)는 손으로 적은 모델 이름이라 세대가 바뀌면
 *  늙는다 — 실제로 `gpt-5.5` 로 굳어 있는 동안 실사용은 `gpt-5.6-sol`(119턴)이었고,
 *  claude 쪽은 `opus-4-8` 로 두 세대 뒤처져 있었다. **구독 사용자는 그걸 알 방법이 없다**
 *  (API 키 사용자는 콘솔·청구서가 있지만 구독은 없고, codex 는 비공식 endpoint 라 더욱).
 *
 * ★두 백엔드 모두 실물 목록을 준다(2026-08-13 실측):
 *   - anthropic: `GET /v1/models` — **구독 OAuth 토큰으로도 200**
 *     (`Authorization: Bearer` + `anthropic-beta: oauth-2025-04-20`). `created_at` 최신순.
 *   - codex:     `GET <codex>/models?client_version=…` — `models[]`(`slug`·`priority`·`visibility` …).
 *     ★배열 순서를 추천·최신으로 읽지 않는다 — 기본 선정은 공식 규칙(`codexRecommendedModel`, 2026-11-05).
 *
 * ★비용은 안 움직인다: 자동 최신은 **패밀리 안에서만** 고른다(opus→opus, sonnet→sonnet).
 *  등급이 곧 비용이고 그 선택은 티어 표가 고정하므로, 조용히 비싼 등급으로 올라가지 않는다.
 *
 * ★핫 경로는 동기다. `resolveModelSpecs` 는 동기 계약이라(settings.ts 헤더 참조) 여기서
 *  네트워크를 탈 수 없다. 그래서 **캐시를 읽는 동기 함수**와 **갱신하는 비동기 함수**를
 *  나눈다. 갱신은 이미 있는 `self-maintenance` 시계(부팅 즉시 + 매시)가 부른다 — 새 타이머 0.
 *  캐시가 비었거나 못 읽으면 정적 표로 강등되므로 **네트워크가 죽어도 동작이 안 바뀐다.**
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getPaths } from "../paths.js";
import { claudeAuthAvailable, providerAuthAvailable } from "./provider-availability.js";
import { getAuthProvider } from "./auth-registry.js";
import { anthropicModelsHeaders } from "./claude-token.js";
import { CODEX_BASE_URL } from "./adapters/openai-codex-oauth-history.js";
import { loadModelReasoning } from "../settings.js";
import { listProviderNames, resolveProviderConn } from "./provider-registry.js";

/** provider → 최신순 모델 이름들(접두사 없음). 빈 배열 = 조회 실패/미인증. */
export interface ModelCatalog {
  fetchedAt: number;
  models: Record<string, string[]>;
  /**
   * `provider:model` → 그 모델이 **설계된 추론 강도**(백엔드가 목록에 실어 내려주는
   * `default_reasoning_level`). 2026-08-14 신설.
   *
   * ★이미 받고 있던 값을 버리고 있었다. codex `/models` 응답은 모델마다 이 필드를 주고
   *  (실측: sol=low · terra/luna/5.5=medium) 정품 CLI 는 그 값을 명시해 보낸다. 우리는
   *  아무것도 안 보내 백엔드 기본을 받았고 그건 카탈로그 기본과 달랐다 — "빠르라고 만든
   *  모델"을 고른 적 없이 무겁게 굴리고 있었다(실측: 명시 low 로 바꾸니 출력 −37%).
   *
   * 옛 캐시 파일엔 이 키가 없다 — 부재는 "모른다"이고, 모르면 아무것도 안 보낸다(종전 동작).
   */
  reasoning?: Record<string, string>;
  /**
   * `provider:model` → 강도를 정하지 않고 돌렸을 때 **실행이 알려 준 실제 강도**(마지막 확인값, 2026-12-27). 목록 조회가 아니라
   *  실행이 채운다(`rememberObservedReasoning`). ★**표시 전용** — `shownReasoning` 만 읽고 요청에는 싣지 않는다.
   */
  observedReasoning?: Record<string, string>;
  /**
   * `provider:model` → 그 모델이 **받아 주는 가장 낮은 추론 강도**(백엔드 `/models` 의
   * `supported_reasoning_levels` 첫 원소). 2026-09-10 신설.
   *
   * ★왜 필요한가: final-flush 턴은 «생각 말고 텍스트를 뱉어라» 가 목적이라 강도를 바닥으로
   *  내리는데, 종전엔 모델과 무관하게 `"none"` 을 박았다. 그런데 실측으로 **`gpt-6-astra`
   *  는 `none` 을 400 으로 거절한다**(`Unsupported value: 'none' is not supported`).
   *  400 은 재시도 대상이 아니라 즉시 throw → `runPool` 이 **턴을 통째로 다음 모델에 다시
   *  돌린다**(37 iteration 짜리 작업이면 그걸 다 버린다).
   *
   * ★그리고 `"low"` 를 코드에 박지 않는다 — 그것도 손으로 관리하는 목록이다
   *  ([[feedback_hand_maintained_lists]]). 백엔드가 모델마다 목록을 주므로 그걸 쓴다.
   *
   * ★**목록의 순서를 의미로 읽는다**(첫 원소 = 최저). 실측 7개 모델 전부 `low → medium →
   *  high → xhigh → max(→ ultra)` 오름차순이었다. 순서가 뒤집히면 우리가 틀리지만, 그건
   *  강도 이름을 우리가 다시 서열화하는 것(=또 하나의 손 목록)보다 낫다.
   *
   * 옛 캐시엔 이 키가 없다 — 부재는 «모른다» 이고, 모르면 종전값(`"none"`)으로 간다.
   */
  reasoningFloor?: Record<string, string>;
  /**
   * 순서에 의미가 없는 provider 들 — `catalogDefaultModel` 이 고르기를 주장하지 않는다.
   * ★**없음 = 순위 있음**으로 읽는다(옛 캐시 무회귀). 2026-08-31.
   */
  unranked?: string[];
  /**
   * `provider:model` → 컨텍스트 토큰. **벤더가 알려줄 때만** 채운다(실측: OpenRouter·Groq 는
   * 준다, google 은 안 준다). 없으면 모르는 것이고, 모르면 아무 말도 안 한다.
   */
  context?: Record<string, number>;
  /** `provider:model` → 도구 지원. **선언이 있을 때만**(부재 = 모름). */
  tools?: Record<string, boolean>;
  /**
   * `provider:model` → **도구 검색(`tool_search`) 지원** — 벤더가 선언할 때만(codex `/models` 의 `supports_search_tool`,
   *  2026-10-17). 부재 = 모름 = 도구를 접지 않는다(지금처럼 전부 펼침).
   */
  toolSearch?: Record<string, boolean>;
  /**
   * `provider:model` → 공식 Codex 정렬 키 `priority`(작을수록 앞, i32) · `visibility`(`list`|`hide`|`none`).
   * 2026-11-05 — codex 기본 모델을 공식 Codex 와 같은 규칙으로 고르려고 담는다(`codexRecommendedModel`).
   * 부재 = 모름 = 고르기를 주장하지 않는다(옛 캐시 무회귀).
   */
  priority?: Record<string, number>;
  visibility?: Record<string, string>;
  /**
   * provider → **마지막으로 조회에 성공한 시각**(ms). 2026-11-05.
   * ★`fetchedAt` 은 조회가 전부 실패해도 갱신되고(직전 값을 옮겨 담으므로), 디스크엔 목록이 바뀔 때만 써진다 —
   *  그래서 «얼마나 오래된 값인가» 를 말하지 못한다. codex 추천의 신선도는 이 값으로 잰다(다른 provider 의 판정은 종전 그대로).
   */
  succeededAt?: Record<string, number>;
}

/**
 * ★codex 목록은 `client_version` 으로 **게이팅**된다(실측): 0.104 → gpt-5.4 까지,
 *  0.140 → gpt-5.5 까지, 0.200+ → gpt-5.6 계열까지. 즉 이 숫자가 낮으면 목록이 낡는다.
 *
 * ★정직하게 적어둔다: 이건 **우리가 호환을 주장하는 클라이언트 버전**이지 실제로 그
 *  버전의 CLI 를 흉내 낸 게 아니다. 낮으면 낡은 목록, 높으면 과장 — 그래서 env 로 덮을
 *  수 있게 두고(`CODEX_CLIENT_VERSION`), 이 숫자가 늙어도 실패가 조용하지 않게
 *  `catalogNote()` 로 무엇을 받았는지 드러낸다.
 */
const CODEX_CLIENT_VERSION = (): string =>
  (process.env.CODEX_CLIENT_VERSION ?? "").trim() || "0.200.0";

/**
 * **낡았는지 재기 위한 탐침 버전** — 이 값으로 받은 건 **쓰지 않는다.** 오직 "우리가 주장하는
 * 버전 때문에 못 보고 있는 모델이 있나" 를 알기 위해서만 부른다.
 *
 * ★왜 필요한가 (사용자 제안 2026-08-13: "릴리즈 할 때 한 번씩 최신으로 업데이트"):
 *  그 방향은 맞다 — 우리가 주장하는 버전은 우리가 정하는 게 맞다. 문제는 **잊었을 때
 *  아무 신호가 없다**는 것이다. 목록이 짧게 올 뿐 에러도 경고도 없고, 응답 어디에도
 *  "당신 버전이 낡았다" 는 힌트가 없다(실측: 본문 최상위 키는 `models` 하나뿐).
 *  이 레포가 반복해서 데인 부류가 정확히 그거다 — **조용히 늙는 손 관리 값**.
 *  그래서 숫자는 손으로 두되, **낡음은 기계가 말하게** 한다.
 */
const CODEX_PROBE_VERSION = "9.9.9";
/** 탐침 결과 — 우리 버전에선 안 보이는 모델 slug 들. 비어 있으면 최신이라는 뜻. */
let codexHiddenByVersion: string[] = [];

const CATALOG_FILE = (): string => path.join(getPaths().home, "model-catalog.json");
/** 이보다 오래된 캐시는 안 쓴다 — 늙은 값을 최신인 척하지 않는다(정적 표로 강등). */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

let cache: ModelCatalog | null = null;
let loadedFromDisk = false;

/** 디스크 캐시 1회 지연 로드 — 부팅 직후(첫 갱신 전)에도 지난 회차 값을 쓴다. */
const ensureLoaded = (): void => {
  if (loadedFromDisk) return;
  loadedFromDisk = true;
  try {
    const p = CATALOG_FILE();
    if (!existsSync(p)) return;
    const parsed = JSON.parse(readFileSync(p, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object") return;
    const o = parsed as ModelCatalog;
    if (typeof o.fetchedAt !== "number" || o.models === null || typeof o.models !== "object") {
      return;
    }
    cache = {
      fetchedAt: o.fetchedAt,
      models: o.models,
      ...(o.reasoning !== null && typeof o.reasoning === "object"
        ? { reasoning: o.reasoning }
        : {}),
      ...(o.observedReasoning !== null && typeof o.observedReasoning === "object" ? { observedReasoning: o.observedReasoning } : {}),
      // 도구 검색 지원도 되살린다 — 안 그러면 재시작 직후 첫 조회 전까지 도구를 펼쳤다가 조회 뒤 접어, 도구 목록이 한 번 바뀐다(캐시 손실).
      ...(o.toolSearch !== null && typeof o.toolSearch === "object"
        ? { toolSearch: o.toolSearch }
        : {}),
      // codex 추천 재료도 되살린다 — 안 그러면 재시작 직후 첫 갱신 전 턴은 정적 표로, 갱신 뒤엔 추천으로 모델이 한 번 바뀐다.
      //  값 검증은 고르는 자리(`codexRecommendedModel`) 한 곳이 한다.
      ...(o.priority !== null && typeof o.priority === "object" ? { priority: o.priority } : {}),
      ...(o.visibility !== null && typeof o.visibility === "object" ? { visibility: o.visibility } : {}),
      ...(o.succeededAt !== null && typeof o.succeededAt === "object" ? { succeededAt: o.succeededAt } : {}),
    };
  } catch {
    // 캐시는 편의다 — 못 읽으면 정적 표로 간다(throw 0).
  }
};

const saveCatalog = (c: ModelCatalog): void => {
  try {
    writeFileSync(CATALOG_FILE(), `${JSON.stringify(c, null, 2)}\n`, "utf8");
  } catch (e) {
    console.warn(
      `[model-catalog] 캐시 저장 실패 — ${e instanceof Error ? e.message : String(e)}`,
    );
  }
};

const fresh = (): ModelCatalog | null => {
  ensureLoaded();
  if (cache === null) return null;
  return Date.now() - cache.fetchedAt <= MAX_AGE_MS ? cache : null;
};

/** 지금 캐시 상태 한 줄 — `/models` 등이 "어디서 온 값인지" 말할 때 쓴다. */
export const catalogNote = (): string | null => {
  const c = fresh();
  if (c === null) return null;
  const parts = Object.entries(c.models)
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}:${v[0]}`);
  if (parts.length === 0) return null;
  const ageH = Math.round((Date.now() - c.fetchedAt) / 3_600_000);
  const stale =
    codexHiddenByVersion.length > 0
      ? ` · ⚠️ codex client_version 이 낡아 ${codexHiddenByVersion.length}개가 안 보입니다` +
        `(${codexHiddenByVersion.slice(0, 3).join(", ")}…)`
      : "";
  return `백엔드 조회값(${ageH}시간 전) — ${parts.join(" · ")}${stale}`;
};

/** 공식 Codex `ModelVisibility` 의 값 전부(openai/codex `protocol/src/openai_models.rs` — 이 밖의 값이면 공식은 응답 디코드를 거절한다). */
const CODEX_VISIBILITY = new Set(["list", "hide", "none"]);
/** 공식 `priority: i32` 와 같은 범위 — 범위 밖이면 공식은 응답 디코드를 거절한다. */
const isI32 = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= -2_147_483_648 && v <= 2_147_483_647;
/** 한 모델의 순위 재료가 공식 계약에 맞나 — 조회 때 담을지와 고를 때 믿을지를 **같은 판정**으로 한다. */
const validRank = (priority: unknown, visibility: unknown): boolean =>
  isI32(priority) && typeof visibility === "string" && CODEX_VISIBILITY.has(visibility);

/**
 * **codex 기본 모델 = 공식 Codex 가 고르는 것** (2026-11-05, 사용자 승인).
 *
 * 공식(openai/codex `388aee4b`)의 규칙 그대로: `priority` 오름차순 **안정** 정렬(동률은 응답 순서) →
 * `visibility == "list"` 인 첫 모델. 인증 필터(`supported_in_api`)는 ChatGPT 인증이면 걸리지 않고,
 * 우리 codex provider 는 ChatGPT OAuth 뿐이라 거르지 않는다.
 * ★**목록 순서를 추천·최신으로 읽지 않는다** — 공식 번들 카탈로그조차 배열 첫 원소와 priority 최소가 다르다.
 * ★고르지 않는 경우(호출자는 정적 표로 간다 — 정적 표가 공식의 «번들 카탈로그» 자리다):
 *  - 한 모델이라도 재료가 없거나 공식 범위 밖 — 공식은 그런 응답을 통째로 거절하고 캐시·번들로 폴백한다.
 *  - 목록이 비었거나 노출(`list`) 모델이 없다 — 공식은 그때 원격을 번들 카탈로그에 덧대어 번들의 노출 모델을 고른다
 *    (`apply_remote_models`). 우리는 번들을 싣지 않으므로 숨김 모델을 고르지 않고 정적 표로 간다.
 *  - 마지막 성공 조회가 없거나 7일보다 오래됐다.
 */
const codexRecommendedModel = (): string | undefined => {
  ensureLoaded();
  const c = cache;
  const at = c?.succeededAt?.["codex"];
  if (c === null || typeof at !== "number" || Date.now() - at > MAX_AGE_MS) return undefined;
  const list = c.models["codex"] ?? [];
  if (list.length === 0) return undefined;
  const rows: Array<{ slug: string; priority: number; visibility: string }> = [];
  for (const slug of list) {
    const priority = c.priority?.[`codex:${slug}`];
    const visibility = c.visibility?.[`codex:${slug}`];
    if (!validRank(priority, visibility)) return undefined;
    rows.push({ slug, priority: priority as number, visibility: visibility as string });
  }
  rows.sort((a, b) => a.priority - b.priority); // Array.prototype.sort 는 안정 정렬(ES2019) — 동률은 응답 순서.
  return rows.find((r) => r.visibility === "list")?.slug;
};

/**
 * 카탈로그에서 provider 의 빌트인 모델 하나. 없으면 undefined(호출자가 정적 표로 강등).
 *
 * ★anthropic 은 **패밀리 접두 + 최신순**으로 고른다 — 목록 첫 항목을 그냥 쓰면 다른 패밀리
 *  (예: fable)가 끼어든다. 손으로 관리하는 건 `opus` 라는 **패밀리 이름**뿐이고, 그건 버전과 달리 안 늙는다.
 *  그래서 비용 등급이 조용히 오르지 않는다(opus→다음 opus).
 * ★codex 는 공식 Codex 의 추천 규칙(`codexRecommendedModel`)이다 — 2026-11-05 전엔 목록 첫 원소였다.
 */
export const catalogDefaultModel = (provider: string): string | undefined => {
  if (provider === "codex") return codexRecommendedModel();
  const c = fresh();
  const raw = c?.models[provider];
  if (raw === undefined || raw.length === 0) return undefined;
  // ★특수 목적 모델은 **선택**에서 뺀다 — 조회에서 빼면 캐시가 백엔드가 말한 것과
  //  달라진다(레코드는 보존, 의견은 선택 시점에). 조회 쪽에서 걸렀더니 디스크 캐시엔
  //  들어갈 수 있는 값이 선택을 통과해 `codex-auto-review` 가 high 로 뽑혔다(회귀가 잡음).
  const list = raw.filter((m) => !m.startsWith("codex-auto-"));
  if (list.length === 0) return undefined;
  // ★**순서에 의미가 없는 목록엔 고르기를 주장하지 않는다** (2026-08-31). 아래 일반 경로는
  //  *"첫 원소가 최상급"* 을 전제하는데 그건 최신순을 주는 조회에서만 참이다. 표준
  //  `/models` 를 붙이면서 실측으로 걸렸다 — 정품 openai 는 임베딩·TTS 까지 한 배열이라
  //  `text-embedding-…` 이 뽑힐 수 있었다. 모르면 호출자가 정적 표로 강등한다.
  if (provider !== "anthropic" && (c?.unranked ?? []).includes(provider)) return undefined;
  if (provider === "anthropic") return list.find((m) => m.startsWith("claude-opus"));
  return list[0];
};

/**
 * 카탈로그가 아는 모든 `provider:model` — **이름 해석용**(set_model_reasoning 이 "sol" 을
 * `codex:gpt-5.6-sol` 로 푼다). 목록을 코드에 박지 않기 위한 조회면이다.
 *
 * ★신선도(MAX_AGE_MS)를 요구하지 않는다 — `resolveReasoningEffort` 와 같은 이유다. 모델
 *  **이름**은 목록처럼 늙지 않고, 낡았다고 안 쓰면 오프라인·조회실패 상태에서 이름 해석이
 *  조용히 실패한다(그때 사용자는 "sol 로 설정해줘" 가 왜 안 되는지 알 길이 없다).
 */
export const catalogModelKeys = (): string[] => {
  ensureLoaded();
  if (cache === null) return [];
  return Object.entries(cache.models).flatMap(([provider, list]) =>
    list.map((m) => `${provider}:${m}`),
  );
};

/** anthropic `/v1/models` — 키 또는 구독 OAuth 토큰. 실패는 빈 배열(throw 0). */
const discoverAnthropic = async (): Promise<DiscoverResult> => {
  if (!claudeAuthAvailable()) return { slugs: [] };
  const key = (process.env.ANTHROPIC_API_KEY ?? "").trim();
  const oauth = (process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "").trim();
  // 머리는 토큰 확인(`claude-token.ts`)과 **같은 것** — 한쪽만 고치면 확인은 통과하는데 조회는 401 이 된다.
  const headers = anthropicModelsHeaders(key, oauth);
  const res = await fetch("https://api.anthropic.com/v1/models?limit=100", { headers });
  if (!res.ok) throw new Error(`anthropic /v1/models ${res.status}`);
  const json = (await res.json()) as { data?: Array<{ id?: unknown; created_at?: unknown }> };
  const rows = Array.isArray(json.data) ? json.data : [];
  // ★anthropic 은 추론 강도 등급 개념이 없다(adaptive thinking) → reasoning 없음.
  //  "안 준 것" 과 "0" 을 구분한다 — 없으면 아무것도 안 보낸다.
  return {
    slugs: rows
      .filter((r): r is { id: string; created_at?: string } => typeof r.id === "string")
      // 응답이 이미 최신순이지만 순서에 기대지 않는다 — created_at 으로 직접 정렬.
      .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
      .map((r) => r.id),
  };
};

/** codex `<base>/models` — 구독 OAuth. 실패는 throw(호출자가 provider 별로 격리). */
const codexModelsAt = async (
  clientVersion: string,
): Promise<{
  slugs: string[];
  reasoning: Record<string, string>;
  reasoningFloor: Record<string, string>;
  toolSearch: Record<string, boolean>;
  priority: Record<string, number>;
  visibility: Record<string, string>;
  answered?: boolean;
}> => {
  const auth = getAuthProvider("codex");
  if (auth === undefined) {
    return { slugs: [], reasoning: {}, reasoningFloor: {}, toolSearch: {}, priority: {}, visibility: {} };
  }
  const token = await auth.getAccessToken();
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    originator: "codex_cli_rs",
  };
  // account id 는 JWT 안에 있다 — 어댑터가 /responses 에 싣는 것과 같은 값.
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64").toString("utf8"),
    ) as Record<string, { chatgpt_account_id?: string }>;
    const acct = payload["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (typeof acct === "string" && acct !== "") headers["chatgpt-account-id"] = acct;
  } catch {
    // account id 없이도 대개 통과한다 — 실패하면 아래 status 로 드러난다.
  }
  const url = `${CODEX_BASE_URL}/models?client_version=${encodeURIComponent(clientVersion)}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`codex /models ${res.status}`);
  const json = (await res.json()) as {
    models?: Array<{
      slug?: unknown;
      default_reasoning_level?: unknown;
      supported_reasoning_levels?: unknown;
      supports_search_tool?: unknown;
      priority?: unknown;
      visibility?: unknown;
    }>;
  };
  const rows = Array.isArray(json.models) ? json.models : [];
  const slugs: string[] = [];
  const reasoning: Record<string, string> = {};
  const reasoningFloor: Record<string, string> = {};
  const toolSearch: Record<string, boolean> = {};
  const priority: Record<string, number> = {};
  const visibility: Record<string, string> = {};
  for (const r of rows) {
    if (typeof r.slug !== "string" || r.slug === "") continue;
    slugs.push(r.slug);
    // 공식 기본 선정 재료 — 공식 계약에 맞을 때만 담는다(없거나 어긋나면 «모름» → 그 목록으론 고르지 않는다).
    if (validRank(r.priority, r.visibility)) {
      priority[`codex:${r.slug}`] = r.priority as number;
      visibility[`codex:${r.slug}`] = r.visibility as string;
    }
    // 도구 검색 지원 — 불리언으로 말했을 때만 담는다(모양이 다르면 모름).
    if (typeof r.supports_search_tool === "boolean") toolSearch[r.slug] = r.supports_search_tool;
    // ★**최저 수용 강도** — 첫 원소를 쓴다(목록은 오름차순으로 온다).
    //  모양이 다르면 조용히 건너뛴다 — 지어내는 것보다 모르는 게 낫다.
    const lv = r.supported_reasoning_levels;
    if (Array.isArray(lv) && lv.length > 0) {
      const first = (lv[0] as { effort?: unknown }).effort;
      if (typeof first === "string" && first !== "") {
        reasoningFloor[`codex:${r.slug}`] = first;
      }
    }
    // ★백엔드가 말한 그대로 담는다 — 유효값 목록을 우리가 흉내 내지 않는다(모델마다 다르다:
    //  sol 은 max·ultra 까지, 5.5 는 xhigh 까지). 이상한 값이면 백엔드가 400 으로 말한다.
    if (typeof r.default_reasoning_level === "string" && r.default_reasoning_level !== "") {
      reasoning[`codex:${r.slug}`] = r.default_reasoning_level;
    }
  }
  return { slugs, reasoning, reasoningFloor, toolSearch, priority, visibility, answered: true };
  // ★여기서 거르지 않는다 — 캐시는 백엔드가 말한 그대로 둔다(레코드 보존).
  //  후보에서 빼는 판단은 `catalogDefaultModel`(선택) 몫이다.
};

/**
 * 우리 버전으로 받고, **탐침 버전으로 한 번 더 받아 차이를 기록**한다.
 * 반환은 언제나 **우리 버전의 목록** — 탐침 결과를 쓰지는 않는다(주장하지 않은 것을
 * 쓰면 안 된다). 차이는 `codexHiddenByVersion` 에 남아 로그·`/models` 로 드러난다.
 *
 * 탐침이 실패하면 조용히 넘어간다 — 감지 못 한 것이지 조회가 깨진 게 아니다.
 */
const discoverCodex = async (): Promise<DiscoverResult> => {
  const ours = await codexModelsAt(CODEX_CLIENT_VERSION());
  try {
    const probe = await codexModelsAt(CODEX_PROBE_VERSION);
    const mine = new Set(ours.slugs);
    codexHiddenByVersion = probe.slugs.filter((s) => !mine.has(s));
    if (codexHiddenByVersion.length > 0) {
      console.warn(
        `[model-catalog] ⚠️ codex client_version=${CODEX_CLIENT_VERSION()} 이 낡았습니다 — ` +
          `이 버전에선 안 보이는 모델 ${codexHiddenByVersion.length}개: ` +
          `${codexHiddenByVersion.join(", ")}. ` +
          `릴리스 때 CODEX_CLIENT_VERSION 을 올리세요(env 로도 즉시 덮을 수 있습니다).`,
      );
    }
  } catch {
    // 탐침 실패는 무해 — 본 조회는 위에서 이미 성공했다.
  }
  return ours;
};

/**
 * **OpenAI 호환 `<base>/models`** — 표준 경로 하나로 provider 전부 (2026-08-31).
 *
 * ★왜 필요한가(실측): 종전엔 조회하는 provider 가 `anthropic`·`codex` **둘뿐**이었고 그
 *  둘은 **구독** 경로다. 공식 API 키 경로(`openai`·`google`·`ollama` + 사용자 정의 전부)는
 *  목록이 **0** 이라, 사용자가 벤더 사이트를 보고 모델 이름을 손으로 알아내야 했고
 *  티어(`tier:high`) 자동 선택에서도 통째로 빠졌다. `parseModelSpec` 은 `provider:model`
 *  을 요구하는데 *"어떤 provider 가 이 모델을 지원하나"* 에 답할 자리가 제품 안에 없었다.
 *
 * ★**provider 별 분기 0.** 판정은 *"이 provider 가 openai 어댑터를 쓰나"* 하나다 — 그러면
 *  OpenAI 호환을 말한다는 뜻이고 `/models` 는 그 규약의 표준이다. 새 provider 를 붙이면
 *  **저절로** 들어온다(손 목록을 늘리지 않는다).
 *  실측 200: openrouter(396) · google(54) · ollama. 정품 openai 는 baseURL 이 없어
 *  규약 기본값으로 친다.
 *
 * ★**목록 ≠ 호출 가능**이다 — google 은 `gemini-2.5-flash` 를 목록에 계속 실으면서 호출은
 *  404(*"no longer available to new users"*)로 거절한다. 그래서 이 목록은 **후보**이지
 *  보증이 아니다. 고르면 왜 안 되는지는 폴백 고지가 말한다(`index.ts` 의 `사유:`).
 */
/**
 * `/models` 행들 → `모델 → 컨텍스트 토큰`. **아는 이름만 읽고 없으면 뺀다.**
 *
 * ★필드 이름이 벤더마다 다르다(실측: OpenRouter `context_length` · Groq `context_window` ·
 *  google 은 **안 준다**). 별칭 목록은 어쩔 수 없지만 **지어내지는 않는다** — 모르는 모델은
 *  없는 채로 둔다. 추측한 컨텍스트로 경고하면 멀쩡한 모델을 못 쓰게 막는 것처럼 읽힌다.
 * ★**함수로 뽑아 둔 이유**: 조회 안에 인라인으로 두면 이 판정을 재려고 네트워크를 타야 하고,
 *  그러면 그물이 약해진다(실측: 이 추출을 통째로 지워도 스위트가 초록이었다).
 */
export const readContextLengths = (
  rows: ReadonlyArray<Record<string, unknown>>,
): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const id = typeof r["id"] === "string" ? r["id"].replace(/^models\//, "") : "";
    const n = ["context_length", "context_window"]
      .map((k) => r[k])
      .find((v): v is number => typeof v === "number" && v > 0);
    if (id !== "" && n !== undefined) out[id] = n;
  }
  return out;
};

/**
 * `/models` 행들 → `모델 → 도구 지원 여부`. **선언이 있을 때만** 담는다 (2026-08-31).
 *
 * ★삼상태다 — **지원함 / 선언했는데 없음 / 모름.** 부재를 "지원 안 함" 으로 읽으면 안 된다
 *  (실측: Groq `whisper-large-v3` 는 `supported_features: null` 이다). 모르는 건 빼 둔다.
 * ★필드 이름은 벤더마다 다르다(실측: OpenRouter `supported_parameters` · Groq
 *  `supported_features` · google 은 **안 준다**). 둘 다 문자열 배열이고 `"tools"` 가 들어
 *  있으면 지원 선언이다.
 * ★**추측하지 않는다** — 모델 이름으로 "이건 도구 되겠지" 를 판정하면 그게 곧 화이트리스트다.
 */
export const readToolSupport = (
  rows: ReadonlyArray<Record<string, unknown>>,
): Record<string, boolean> => {
  const out: Record<string, boolean> = {};
  for (const r of rows) {
    const id = typeof r["id"] === "string" ? r["id"].replace(/^models\//, "") : "";
    const arr = ["supported_parameters", "supported_features"]
      .map((k) => r[k])
      .find((v): v is unknown[] => Array.isArray(v));
    if (id === "" || arr === undefined) continue; // 선언 없음 = 모름
    out[id] = arr.some((x) => x === "tools");
  }
  return out;
};

/**
 * `/models` 행들 → 조회 결과 **전체**. 네트워크 밖의 모든 판단이 여기 있다 (2026-08-31).
 *
 * ★**조립까지 뽑아낸 이유**: 추출 함수(`readContextLengths`·`readToolSupport`)만 뽑았더니
 *  그것들을 **결과에 싣는 줄**이 그물 밖이었다 — 실측으로 `...(tools 있으면 싣기)` 한 줄을
 *  지워도 스위트가 초록이었다. **부품은 검사되는데 이음매가 비는** 이 레포의 그 모양이다.
 *  이제 조립 결과 전체를 실행으로 잰다.
 */
export const buildCompatDiscoverResult = (
  rows: ReadonlyArray<Record<string, unknown>>,
): DiscoverResult => {
  const context = readContextLengths(rows);
  const tools = readToolSupport(rows);
  return {
    // ★표준 `/models` 는 **정렬을 약속하지 않는다** — 등급을 주장하지 않는다(아래 unranked).
    unranked: true,
    ...(Object.keys(context).length > 0 ? { context } : {}),
    ...(Object.keys(tools).length > 0 ? { tools } : {}),
    slugs: rows
      .filter((r): r is { id: string } => typeof r["id"] === "string")
      // google 은 `models/gemini-…` 처럼 접두를 붙여 준다 — 호출할 때 쓰는 이름으로 맞춘다.
      .map((r) => (r["id"] as string).replace(/^models\//, "")),
  };
};

const discoverOpenAiCompat = async (provider: string): Promise<DiscoverResult> => {
  const conn = resolveProviderConn(provider);
  if (conn === null || conn.adapter !== "openai") return { slugs: [] };
  const base = (conn.baseURL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const key = (conn.apiKey ?? "").trim();
  const res = await fetch(`${base}/models`, {
    ...(key === "" ? {} : { headers: { authorization: `Bearer ${key}` } }),
  });
  if (!res.ok) throw new Error(`${provider} ${base}/models ${String(res.status)}`);
  const json = (await res.json()) as { data?: Array<{ id?: unknown }> };
  const rows = Array.isArray(json.data) ? json.data : [];
  // ★**벤더가 알려주면 받는다** (2026-08-31). 컨텍스트 길이를 알면 잘림을 **보내기 전에**
  //  말할 수 있다. 필드 이름은 벤더마다 다르다(실측: OpenRouter `context_length` ·
  //  Groq `context_window` · google 은 **안 준다**) — 아는 이름만 읽고 없으면 침묵한다.
  //  **지어내지 않는다**: 모르는 컨텍스트를 추측하면 멀쩡한 모델을 못 쓰게 막는 것처럼 된다.
  return buildCompatDiscoverResult(rows as Array<Record<string, unknown>>);
};

/** provider 조회 결과 — 모델 목록 + (있으면) 모델별 설계 기본 추론 강도. */
interface DiscoverResult {
  slugs: string[];
  reasoning?: Record<string, string>;
  /** 모델별 **최저 수용 추론 강도** — 벤더가 목록을 줄 때만. 부재 = 모름. */
  reasoningFloor?: Record<string, string>;
  /** 모델별 컨텍스트 토큰 — 벤더가 알려줄 때만. 없으면 모르는 것이다(추측 금지). */
  context?: Record<string, number>;
  /** 모델별 도구 지원 — 벤더가 **선언했을 때만**. 부재 = 모름(≠ 지원 안 함). */
  tools?: Record<string, boolean>;
  /** 모델별 도구 검색(`tool_search`) 지원 — 벤더가 선언했을 때만. 부재 = 모름. */
  toolSearch?: Record<string, boolean>;
  /** 모델별 공식 `priority`·`visibility`(`provider:model` 키) — codex 만 준다. 부재 = 모름. */
  priority?: Record<string, number>;
  visibility?: Record<string, string>;
  /**
   * 백엔드가 **성공 응답으로** 답했다 — 빈 목록이어도 «없다» 가 답이다(codex 만, 2026-11-05). 없으면 빈 목록은 종전처럼
   *  «모름» 으로 건너뛴다(다른 provider 정책 불변). 안 그러면 빈 성공 응답 뒤에도 철회된 옛 추천이 7일간 살아남는다.
   */
  answered?: boolean;
  /**
   * ★**이 목록의 순서에 의미가 없다**(2026-08-31). 표준 `/models` 는 정렬을 약속하지 않고
   *  종류도 섞여 나온다(정품 openai 는 임베딩·TTS·이미지까지 한 배열이다). 그런데
   *  `catalogDefaultModel` 의 일반 경로는 *"첫 원소가 최상급"* 을 전제한다 — 그건 **최신순을
   *  주는 조회**(codex)를 위해 쓰인 것이다.
   * ★없으면 순위 있음(기존 동작 보존) — 옛 캐시를 읽어도 회귀 0.
   */
  unranked?: boolean;
}

/**
 * 카탈로그 갱신 — **인증된 provider 만** 조회하고, 실패는 provider 단위로 격리한다.
 * 절대 throw 하지 않는다(시계가 이걸 부른다). 성공한 provider 만 캐시에 반영하고
 * 실패한 쪽은 **직전 값을 유지**한다(한 번 흔들렸다고 아는 것을 잃지 않는다).
 */
/**
 * 한 provider 의 추론 강도 맵을 **조회 결과로 교체**한다(제자리 변경, 바뀌었으면 true).
 *
 * ★병합만 하면 벤더가 어떤 모델의 `default_reasoning_level` 을 없애도 우리 옛 값이 영구히
 *  이긴다 — `resolveReasoningEffort` 가 신선도를 요구하지 않는 것(오프라인에서 조용히 옛
 *  동작으로 돌아가는 걸 막으려는 의도)과 겹쳐 **되돌릴 방법이 없어진다**. 조회가 성공했을
 *  때만 부르므로 "실패 시 직전 값 보존" 은 그대로다.
 *
 * ★다른 provider 의 키는 **안 건드린다** — codex 조회 성공이 anthropic 값을 지우면 안 된다.
 *
 * ★`refreshModelCatalog` 안에 두면 네트워크·인증 뒤라 검사가 못 닿는다(적대 검토 F9:
 *  이 경로 커버리지가 0이었고, 삭제 로직을 통째로 되돌려도 초록이었다). 판정만 순수
 *  함수로 꺼내 실행으로 지킨다.
 */
export const mergeReasoning = <V extends string | boolean | number>(
  target: Record<string, V>,
  provider: string,
  incoming: Record<string, V>,
): boolean => {
  let changed = false;
  const prefix = `${provider}:`;
  for (const k of Object.keys(target)) {
    if (k.startsWith(prefix) && !(k in incoming)) {
      delete target[k];
      changed = true;
    }
  }
  for (const [k, v] of Object.entries(incoming)) {
    if (target[k] !== v) changed = true;
    target[k] = v;
  }
  return changed;
};

export const refreshModelCatalog = async (): Promise<ModelCatalog | null> => {
  ensureLoaded();
  const next: Record<string, string[]> = { ...(cache?.models ?? {}) };
  // ★reasoning 은 provider 실패 시에도 **직전 값을 잃지 않는다** — 목록과 같은 규칙
  //  ("한 번 흔들렸다고 아는 것을 잃지 않는다").
  const nextReasoning: Record<string, string> = { ...(cache?.reasoning ?? {}) };
  const nextFloor: Record<string, string> = { ...(cache?.reasoningFloor ?? {}) };
  const nextUnranked = new Set<string>(cache?.unranked ?? []);
  const nextContext: Record<string, number> = { ...(cache?.context ?? {}) };
  const nextTools: Record<string, boolean> = { ...(cache?.tools ?? {}) };
  const nextToolSearch: Record<string, boolean> = { ...(cache?.toolSearch ?? {}) };
  const nextPriority: Record<string, number> = { ...(cache?.priority ?? {}) };
  const nextVisibility: Record<string, string> = { ...(cache?.visibility ?? {}) };
  const nextSucceeded: Record<string, number> = { ...(cache?.succeededAt ?? {}) };
  let changed = false;
  // ★조회 대상을 **손으로 적지 않는다** (2026-08-31). 종전엔 배열에 둘을 적어뒀고, 그래서
  //  새 provider 를 붙여도 목록이 영원히 비어 있었다([[feedback_hand_maintained_lists]]).
  //  규칙: 전용 조회가 있는 둘 + **openai 어댑터를 쓰는 provider 전부**(표준 `/models`).
  const compat = listProviderNames().filter(
    (n) => resolveProviderConn(n)?.adapter === "openai",
  );
  const jobs: Array<[string, () => Promise<DiscoverResult>]> = [
    ["anthropic", discoverAnthropic],
    ["codex", discoverCodex],
    ...compat.map(
      (n): [string, () => Promise<DiscoverResult>] => [n, () => discoverOpenAiCompat(n)],
    ),
  ];
  for (const [provider, fn] of jobs) {
    if (!providerAuthAvailable(provider)) continue;
    try {
      const res = await fn();
      const list = res.slugs;
      if (list.length === 0 && res.answered !== true) continue;
      const before = (next[provider] ?? []).join(",");
      if (before !== list.join(",")) {
        console.log(
          `[model-catalog] ${provider}: ${list.length}개 — 최신 ${list[0] ?? "-"}` +
            (before === "" ? " (첫 조회)" : ` (이전 최신 ${before.split(",")[0]})`),
        );
        changed = true;
      }
      next[provider] = list;
      if (res.unranked === true) nextUnranked.add(provider);
      else nextUnranked.delete(provider);
      for (const [m, n] of Object.entries(res.context ?? {})) nextContext[`${provider}:${m}`] = n;
      for (const [m, t] of Object.entries(res.tools ?? {})) nextTools[`${provider}:${m}`] = t;
      // 도구 검색 지원도 **같은 교체 규칙** — 성공한 조회에서 필드가 사라진 모델은 «모름» 으로 돌아가야 한다(부재 = 모름 = 펼침).
      //  병합만 하면 예전 true 가 남아 지원이 철회된 모델에 접힌 요청을 계속 보냈다(아스트라 10-19 재현). 실패 시엔 위 catch 로 직전 값 보존.
      if (mergeReasoning(nextToolSearch, provider, Object.fromEntries(Object.entries(res.toolSearch ?? {}).map(([m, t]) => [`${provider}:${m}`, t])))) changed = true;
      // ★그 provider 의 키를 **통째로 교체**한다 (적대 검토 B1 곁가지). 병합만 하면 벤더가
      //  어떤 모델의 `default_reasoning_level` 을 없애도 우리 옛 값이 영구히 이긴다 —
      //  신선도 미요구와 겹쳐 되돌릴 방법이 없어진다. 조회가 **성공했을 때만** 교체하므로
      //  실패 시 직전 값 보존이라는 원칙은 그대로다.
      if (res.reasoning !== undefined) {
        if (mergeReasoning(nextReasoning, provider, res.reasoning)) changed = true;
      }
      // 최저 수용 강도도 **같은 규칙**으로 — 값이 문자열이라 판단이 같다(두 벌 만들지 않는다).
      if (res.reasoningFloor !== undefined) {
        if (mergeReasoning(nextFloor, provider, res.reasoningFloor)) changed = true;
      }
      // 공식 기본 선정 재료도 **같은 교체 규칙** — 성공한 조회에서 사라진 값은 «모름» 으로 돌아가야 옛 추천이 살아남지 않는다.
      if (res.priority !== undefined && mergeReasoning(nextPriority, provider, res.priority)) changed = true;
      if (res.visibility !== undefined && mergeReasoning(nextVisibility, provider, res.visibility)) changed = true;
      // ★성공 시각은 매번 디스크까지 쓴다 — 목록이 그대로여도 «방금 확인했다» 가 남아야 재시작 직후 첫 턴이 같은 선택을 한다.
      nextSucceeded[provider] = Date.now();
      changed = true;
    } catch (e) {
      console.warn(
        `[model-catalog] ${provider} 조회 실패 — ${e instanceof Error ? e.message : String(e)} ` +
          `(직전 값 유지${next[provider] === undefined ? " 없음 → 정적 표 사용" : ""})`,
      );
    }
  }
  if (Object.keys(next).length === 0) return null;
  cache = {
    fetchedAt: Date.now(),
    models: next,
    ...(Object.keys(nextReasoning).length > 0 ? { reasoning: nextReasoning } : {}),
    // 조회가 채우는 값이 아니다 — 조회를 기다리는 사이 실행이 기억한 것까지 지금 값을 그대로 옮긴다.
    ...(cache?.observedReasoning !== undefined ? { observedReasoning: cache.observedReasoning } : {}),
    ...(Object.keys(nextFloor).length > 0 ? { reasoningFloor: nextFloor } : {}),
    ...(nextUnranked.size > 0 ? { unranked: [...nextUnranked].sort() } : {}),
    ...(Object.keys(nextContext).length > 0 ? { context: nextContext } : {}),
    ...(Object.keys(nextTools).length > 0 ? { tools: nextTools } : {}),
    ...(Object.keys(nextToolSearch).length > 0 ? { toolSearch: nextToolSearch } : {}),
    ...(Object.keys(nextPriority).length > 0 ? { priority: nextPriority } : {}),
    ...(Object.keys(nextVisibility).length > 0 ? { visibility: nextVisibility } : {}),
    ...(Object.keys(nextSucceeded).length > 0 ? { succeededAt: nextSucceeded } : {}),
  };
  if (changed || !existsSync(CATALOG_FILE())) saveCatalog(cache);
  return cache;
};

/** 테스트용 — 탐침 결과를 직접 세운다(네트워크 없이 "낡으면 말한다" 를 실행으로 확인). */
export const __setCodexHiddenForTest = (slugs: string[]): void => {
  codexHiddenByVersion = [...slugs];
};

/** 테스트용 — 캐시를 직접 세운다(디스크·네트워크 없이 판정 경로를 실행하기 위해). */
export const __setCatalogForTest = (c: ModelCatalog | null): void => {
  cache = c;
  loadedFromDisk = true;
};

/**
 * 이 모델을 **얼마나 생각하게 할 것인가** — `provider:model` → reasoning effort.
 *
 * 우선순위: `settings.json models.reasoning` 덮어쓰기 → 카탈로그가 말한 설계 기본 →
 * **없으면 undefined**(= 아무것도 안 보냄, 종전 동작).
 *
 * ★모르는 것에 추측값을 씌우지 않는다. 카탈로그가 없거나(미인증·조회 실패·옛 캐시) 그
 *  모델에 값이 없으면 종전처럼 필드를 생략한다 — 백엔드 기본으로 가는 게, 우리가 지어낸
 *  값으로 가는 것보다 낫다.
 *
 * ★anthropic 도 **이 함수를 지난다**(claude-agent-sdk.ts, 2026-08-14 22:15). 카탈로그에
 *  anthropic 기본이 없을 뿐이라, 결과적으로 "덮어쓰기가 있을 때만" 이 된다 — 손잡이는
 *  양쪽에 있고 기본값만 한쪽에 없다. (이 주석은 같은 날 12:20 에 "anthropic 은 여기 안
 *  들어온다" 였는데 열 시간 뒤 거짓이 됐다.)
 */
export const resolveReasoningEffort = (
  provider: string,
  model: string,
  cwd: string = process.cwd(),
): string | undefined => resolveReasoning(provider, model, cwd)?.value;

/**
 * 그 값이 **어디서 왔나** — `"설정"`(settings.json models.reasoning) 또는
 * `"모델기본"`(카탈로그 `default_reasoning_level`). 값이 없으면 `undefined`.
 *
 * ★`/models` 화면이 쓴다 (2026-09-10 사용자: *"기본값이더라도 항상 추론강도 표시"*).
 *  층이 셋인데(풀 원소 > 설정 > 카탈로그) 뒤의 둘을 «기본» 으로 뭉치면, 이 표시가 풀려던
 *  «전역을 바꿨는데 왜 안 먹지» 가 그대로 남는다.
 * ★**순서를 여기서 다시 적지 않는다** — `resolveReasoning` 한 곳이 판단하고 둘은 그걸
 *  꺼내 쓴다. 층 순서가 두 자리에 적히면 언젠가 갈린다.
 */
export const resolveReasoningOrigin = (
  provider: string,
  model: string,
  cwd: string = process.cwd(),
): "설정" | "모델기본" | undefined => resolveReasoning(provider, model, cwd)?.origin;

/** 값과 출처를 **한 번에** 정한다 — 층 순서를 아는 유일한 자리. */
const resolveReasoning = (
  provider: string,
  model: string,
  cwd: string,
): { value: string; origin: "설정" | "모델기본" } | undefined => {
  const key = `${provider}:${model}`;
  const override = loadModelReasoning(cwd).get(key);
  if (override !== undefined) return { value: override, origin: "설정" };
  ensureLoaded();
  // ★신선도(MAX_AGE_MS)를 요구하지 않는다 — 모델의 설계 강도는 목록처럼 늙는 값이 아니고,
  //  낡았다고 안 쓰면 오프라인에서 조용히 종전 동작(백엔드 기본)으로 되돌아간다.
  const t = effortText(cache?.reasoning?.[key]);
  return t === undefined ? undefined : { value: t, origin: "모델기본" };
};

/** 카탈로그 파일의 강도 값 하나 — 빈 값·문자열이 아닌 것은 모름. */
const effortText = (v: unknown): string | undefined => {
  // ★값 검증을 settings 와 **같은 판정**으로 (2026-08-15, 적대 검토 B1). 종전엔
  //  `typeof o.reasoning === "object"` 만 보고 값은 무검증이라, 손편집·부분기록된 캐시의
  //  숫자·객체·null 이 그대로 새어 wire 로 갔다(`{"effort":3}` → 400 → 그 모델 전 턴 폴백).
  //  `undefined` 만 보던 가드가 `null` 을 통과시킨 것이 본질이다 — 두 자리가 같은 판단을
  //  다르게 하고 있었다.
  if (typeof v !== "string") return undefined;
  // settings 쪽(loadModelReasoning)이 trim 해서 저장하므로 **여기서도 trim** 한다 —
  // '같은 판정으로 통일' 이 절반만 참이면 두 자리는 언젠가 다시 갈린다(적대 검토 지적).
  const t = v.trim();
  return t === "" ? undefined : t;
};

/**
 * **모델 프로필 화면(`/models`·대시보드)에 보일 강도** — 설정 → 실행이 알려 준 값(기억) → 카탈로그 기본 (2026-12-27). 모두 모르면 `undefined` = 화면은 «강도 기본».
 * 풀 원소가 정한 강도는 부르는 쪽이 먼저 쓴다(`input.reasoning ?? …` 와 같은 자리). 답변·작업 카드는 그 실행이 보내거나 알려 준 값만 쓴다.
 * ★요청에 쓰지 않는다 — 보낼 값은 `resolveReasoningEffort` 다. 기억한 값을 보내면 모델의 기본이 바뀌어도 옛 값에 묶인다.
 */
export const shownReasoning = (
  provider: string,
  model: string,
  cwd: string = process.cwd(),
): { value: string; origin: "설정" | "실행" | "모델기본" } | undefined => {
  const sent = resolveReasoning(provider, model, cwd);
  if (sent?.origin === "설정") return sent;
  ensureLoaded();
  const seen = effortText(cache?.observedReasoning?.[`${provider}:${model}`]);
  return seen === undefined ? sent : { value: seen, origin: "실행" };
};

/**
 * 실행이 알려 준 강도를 모델별로 기억한다 — **사용자가 강도를 정하지 않은 턴**의 값만(정한 턴의 값은 모델의 기본이 아니다).
 * 바뀔 때만 디스크에 쓴다.
 */
export const rememberObservedReasoning = (provider: string, model: string, level: string): void => {
  const t = effortText(level);
  if (t === undefined || model === "") return;
  ensureLoaded();
  const key = `${provider}:${model}`;
  if (cache?.observedReasoning?.[key] === t) return;
  // 목록을 아직 못 받았으면 빈 목록으로 둔다 — `fetchedAt: 0` 이라 어느 판정도 신선한 목록으로 읽지 않는다.
  const observedReasoning = { ...cache?.observedReasoning, [key]: t };
  cache = { ...(cache ?? { fetchedAt: 0, models: {} }), observedReasoning };
  // ★파일에는 이 값만 바꿔 쓴다 — `ensureLoaded` 가 되살리지 않는 필드(컨텍스트·도구·최저 강도 등)가 첫 갱신 전의 `cache` 에는 없다.
  let saved: Partial<ModelCatalog> = {};
  try {
    saved = JSON.parse(readFileSync(CATALOG_FILE(), "utf8")) as Partial<ModelCatalog>;
  } catch {
    // 아직 없거나 깨졌다 — 지금 `cache` 만 쓴다.
  }
  saveCatalog({ ...cache, ...saved, observedReasoning });
};

/**
 * 이 모델이 **받아 주는 가장 낮은 추론 강도** — 모르면 `undefined`.
 *
 * final-flush 턴이 쓴다: 목적이 «생각 말고 텍스트를 뱉어라» 라 강도를 바닥으로 내리는데,
 * 바닥이 모델마다 다르다(실측: astra 는 `none` 을 400 으로 거절, sol 은 받는다). 우리가
 * 서열을 흉내 내지 않고 **백엔드가 광고한 첫 원소**를 쓴다.
 *
 * ★신선도를 요구하지 않는다 — `resolveReasoningEffort` 와 같은 이유(설계 값은 목록처럼
 *  늙지 않고, 낡았다고 안 쓰면 오프라인에서 조용히 옛 동작으로 돌아간다).
 * ★값 검증은 `resolveReasoningEffort` 와 **같은 판정**이다 — 두 자리가 같은 판단을 다르게
 *  하면 언젠가 갈린다(손편집된 캐시의 숫자·null 이 wire 로 새어 400 을 낸 전례가 있다).
 */
export const catalogReasoningFloor = (
  provider: string,
  model: string,
): string | undefined => {
  ensureLoaded();
  return effortText(cache?.reasoningFloor?.[`${provider}:${model}`]);
};

/**
 * `provider:model` 의 컨텍스트 토큰 — 모르면 `undefined`.
 *
 * ★신선도를 요구하지 않는다(`catalogModelKeys` 와 같은 이유) — 컨텍스트 길이는 목록처럼
 *  늙지 않고, 낡았다고 안 쓰면 오프라인에서 경고가 조용히 사라진다.
 */
export const catalogContextTokens = (provider: string, model: string): number | undefined => {
  ensureLoaded();
  return cache?.context?.[`${provider}:${model}`];
};

/**
 * `provider:model` 이 도구를 지원하나 — **모르면 `undefined`**(≠ `false`).
 *
 * ★삼상태를 소비처까지 들고 간다. `false` 로 뭉개면 *"선언 안 한 모델"* 이 *"도구 못 쓰는
 *  모델"* 이 되어, 실제로는 되는 모델을 못 쓰게 막는 것처럼 읽힌다.
 */
export const catalogSupportsTools = (provider: string, model: string): boolean | undefined =>
  (ensureLoaded(), cache?.tools?.[`${provider}:${model}`]);

/** 그 모델이 도구 검색(`tool_search`)을 받는가 — 벤더 선언 그대로(부재 = 모름 = 접지 않는다). */
export const catalogSupportsToolSearch = (provider: string, model: string): boolean | undefined =>
  (ensureLoaded(), cache?.toolSearch?.[`${provider}:${model}`]);

/**
 * `provider:model` → 화면이 쓸 능력 꼬리표 재료. **`/models` 렌더러에 주입한다.**
 *
 * ★**`index.ts` 에서 뽑아냈다** (2026-08-31). 조회를 부팅 파일 안 인라인 클로저로 두면
 *  그 배선을 재려고 데몬을 띄워야 하고, 그래서 **끊어도 스위트가 초록**이었다(실측).
 *  이 레포가 이미 같은 대가를 치렀다 — `/logs` 규칙을 `index.ts` 에 뒀다가 grep 검사밖에
 *  못 했고, 모듈로 뽑자 동작 검사가 변이를 5/5 잡았다
 *  ([[feedback_simple_composable_no_duplication]]).
 * ★**아무것도 모르면 `undefined`** — 삼상태를 화면까지 그대로 옮긴다(뭉개면 화면이 거짓말).
 */
export const modelCapsFor = (
  spec: string,
): {
  context?: number;
  tools?: boolean;
  reasoning?: string;
  reasoningFrom?: "설정" | "실행" | "모델기본";
} | undefined => {
  const i = spec.indexOf(":");
  if (i < 0) return undefined;
  const provider = spec.slice(0, i);
  const model = spec.slice(i + 1);
  const context = catalogContextTokens(provider, model);
  const tools = catalogSupportsTools(provider, model);
  // ★**이 모델이 돌 강도**를 같이 준다 (2026-09-10). 요청이 쓰는 것과 **같은 층**에 기억을 끼운 것이다
  //  — 두 자리가 같은 판단을 따로 하면 언젠가 어긋난다.
  // ★단 «갈릴 수 없다» 고까지는 말하지 않는다 (2026-09-10 적대 검토 정정). 여기 cwd 는
  //  `process.cwd()`(데몬)이고 어댑터는 `input.cwd` 를 쓴다. **메인 턴은 router 가 cwd 를
  //  안 실어 `undefined` → 같은 기본값**이라 오늘 화면=wire 가 맞지만, 그건 «구조상 불가»
  //  가 아니라 **두 경로가 우연히 같은 값에 떨어지는 것**이다. 프로젝트 위임 턴은 갈린다
  //  (`models.profiles` 는 데몬 스코프인데 `models.reasoning` 만 턴 스코프 — 백로그:
  //  «`models.*` 해석 스코프를 한 곳에서 정한다»).
  const shown = shownReasoning(provider, model);
  return context === undefined && tools === undefined && shown === undefined
    ? undefined
    : { context, tools, reasoning: shown?.value, reasoningFrom: shown?.origin };
};
