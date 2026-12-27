/** 대시보드·/model·router가 공유하는 세션 모델 선택. 모델 호출이나 실행 중 턴 변경은 하지 않는다. */
import { getSessionModelOverride, getSessionModelProfile, selectSessionModelProfile, setSessionModelOverride } from "../store/sessions.js";
import { effectiveDefaultProfileName, isSelectableProfile, resolveModelProfiles } from "./llm-runtime/builtin-profiles.js";
import { describeBasePool, parseModelSpecList, resolveSessionProfilePool, specLabel, watchPool } from "./llm-runtime/index.js";
import type { ModelSpec } from "./llm-runtime/index.js";
import type { SessionModelVia } from "../store/sessions.js";
import { projectLayersOverHome, setDefaultProfile } from "./settings.js";

export const listSessionModelProfiles = () => {
  const { profiles: map, builtin } = resolveModelProfiles();
  const defaultName = effectiveDefaultProfileName();
  const names = Object.keys(map);
  const ordered = names.includes(defaultName)
    ? [defaultName, ...names.filter((n) => n !== defaultName)] : names;
  const profiles = ordered.map((name) => {
    const p = map[name]!;
    return {
      name, isDefault: name === defaultName,
      ...(p.description !== undefined ? { description: p.description } : {}),
      pool: p.pool,
      ...(p.fallback !== undefined ? { fallback: p.fallback } : {}),
      ...(p.color !== undefined ? { color: p.color } : {}),
    };
  });
  return { profiles, builtin };
};

/** 기존 대시보드의 상속 aliases 보존. /model reset(raw만 해제)과는 다른 동작이다. */
export const normalizeSessionModelProfile = (name: string): string | null =>
  name === "" || name === "default" || name === effectiveDefaultProfileName() ? null : name;

export class UnknownSessionModelProfile extends Error {}

export const applySessionModelProfile = (channel: string, sessionId: string, name: string, via: SessionModelVia): string | null => {
  const profile = normalizeSessionModelProfile(name);
  if (profile !== null && (!Object.hasOwn(resolveModelProfiles().profiles, profile) || !isSelectableProfile(profile))) {
    throw new UnknownSessionModelProfile(`존재하지 않는 프로파일: ${name}`);
  }
  selectSessionModelProfile(channel, sessionId, profile, via);
  return profile;
};

/**
 * **이 대화에 모델 직접 지정(raw) — `/model provider:model[,…]` 과 비서 도구(`model_profile use_model`)가 같이 쓰는 한 곳** (2026-12-04).
 * 정규화 라벨(`specLabel`) 콤마 목록으로 저장해 라우터 재파싱이 항상 성공한다. 대화 프로필 선택값은 건드리지 않는다(직접 지정이 우선).
 */
export const applySessionModelOverride = (channel: string, sessionId: string, pool: readonly ModelSpec[], via: SessionModelVia): string => {
  const canonical = pool.map(specLabel).join(",");
  setSessionModelOverride(channel, sessionId, canonical, via);
  return canonical;
};

/** 메인 턴은 자기 풀만 적용한다(프로파일 간 fallback 체인을 추가하지 않는다). */
export const resolveSessionModelSelection = (channel: string, sessionId: string) => {
  const raw = getSessionModelOverride(channel, sessionId);
  const profileName = getSessionModelProfile(channel, sessionId);
  const rawPool = raw === null ? [] : parseModelSpecList(raw);
  if (rawPool.length > 0) return { raw, profileName, pool: rawPool, appliedProfile: null, source: "raw" as const };
  const profilePool = profileName === null ? [] : resolveSessionProfilePool(profileName, process.cwd());
  if (profilePool.length > 0) return { raw, profileName, pool: profilePool, appliedProfile: profileName, source: "profile" as const };
  return { raw, profileName, pool: [], appliedProfile: null, source: "default" as const };
};

/**
 * **이 대화의 모델 선택 상태 — 설정 기준** (2026-12-03). `/model` 상태 문구와 `model_profile` 조회가 같은 값을 쓴다(판정 한 곳).
 * `candidates` = 지금 규칙상 시도될 설정 후보 풀(상속이면 기본 풀 — 기본 프로필이 안 풀리면 빌트인). 실제로 응답한 모델이 아니다.
 */
export const sessionModelState = (channel: string, sessionId: string) => {
  const selection = resolveSessionModelSelection(channel, sessionId);
  const base = describeBasePool();
  return {
    ...selection,
    base,
    candidates: selection.source === "default" ? base.specs : selection.pool,
    /** 저장된 직접 지정(raw)이 풀리지 않아 쓰이지 않는다. */
    invalidRaw: selection.raw !== null && selection.source !== "raw",
    /** 저장된 대화 프로필이 풀리지 않아 기본을 쓴다. */
    profileUnavailable: selection.profileName !== null && selection.source === "default",
  };
};

/** 이 대화의 모델 후보가 지금과 같은지 나중에 묻는 함수 — 직접 지정·대화 프로필·기본 프로필과 그 내용이 바뀐 것을 모두 본다. */
export const watchSessionModel = (channel: string, sessionId: string): (() => boolean) =>
  watchPool(() => sessionModelState(channel, sessionId).candidates);

/** 홈과 다른 파일인 프로젝트 층(데몬 cwd)에 비어 있지 않은 `models.default` 가 있나 — 있으면 홈에 쓴 기본 프로필은 효과가 없다(뒤 층이 이긴다). */
const projectDefaultOverride = (): string | undefined => {
  for (const layer of projectLayersOverHome(process.cwd())) {
    const d = layer.settings.models?.default;
    if (typeof d === "string" && d.trim() !== "") return layer.path;
  }
  return undefined;
};

export type DefaultProfileResult =
  | { ok: true; name: string }
  | { ok: false; reason: "unknown" }
  | { ok: false; reason: "overridden"; path: string };

/**
 * **기본 프로필 지정 — 대시보드(`/set-default-profile`)와 비서 도구(`model_profile`)가 같이 쓰는 한 곳** (2026-12-03).
 * 존재는 `isSelectableProfile` 하나로 본다 · 프로젝트 층이 `models.default` 를 쥐고 있으면 홈에 써도 효과가 없으므로 **쓰기 전에** 거절한다.
 * 깨진 홈 `settings.json` 이면 `setDefaultProfile` 이 던진다(그 위에 쓰지 않는다).
 */
export const applyDefaultModelProfile = (name: string): DefaultProfileResult => {
  if (!isSelectableProfile(name)) return { ok: false, reason: "unknown" };
  const over = projectDefaultOverride();
  if (over !== undefined) return { ok: false, reason: "overridden", path: over };
  setDefaultProfile(name);
  return { ok: true, name };
};
