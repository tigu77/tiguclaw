/**
 * **플러그인 실행기를 모델 목록에 올리고 내린다** (2026-12-23, `docs/decisions/2026-12-23-gemini-connect-from-dashboard.md` 4절).
 *
 * 플러그인은 `settings.json` 을 직접 쓰지 않는다 — 이름 충돌·기본 모델·깨진 파일의 판단이 여기 한 곳이다. 쓰는 것은 홈 파일뿐이고, 더한
 * 항목에는 `addedBy` 를 적어 내릴 때 우리 것만 지운다.
 */
import { builtinPool } from "../llm-runtime/builtin-profiles.js";
import { executorIdFor } from "../llm-runtime/executor-registry.js";
import { PROVIDER_REGISTRY } from "../llm-runtime/provider-registry.js";
import { getPaths } from "../paths.js";
import { readSettingsRootForWrite, SettingsFileCorruptError, writeSettingsRootAtomic } from "../settings-file.js";
import {
  AUTO_PROFILE, loadGatewayConfig, loadModelProfiles, loadModelProviders, loadSettingsLayers, profileEntries, projectLayersOverHome, writtenProviderNames,
} from "../settings.js";

export interface ExecutorModel {
  provider: string;
  /** 이 공급자를 쓰는 프로파일 — 사용자가 지웠으면 없다. */
  profile?: string;
}
type Json = Record<string, unknown>;
/** 프로파일 이름으로 쓰지 않는 것 — «상속» 별칭과 자동 조립. */
const RESERVED = ["default", AUTO_PROFILE];

const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
/** 그 이름의 객체 칸 — 없으면 만들고, 모르는 모양이면 던진다(그 위에 쓰면 사용자의 것이 사라진다). */
const objectAt = (parent: Json, key: string, where: string): Json => {
  if (parent[key] === undefined) parent[key] = {};
  const v = parent[key];
  if (!isObject(v)) throw new SettingsFileCorruptError(getPaths().settings, `${where} 가 객체가 아닙니다`);
  return v;
};
const specsOf = (profile: unknown): string[] => {
  const pool = isObject(profile) ? profile.pool : undefined;
  return (Array.isArray(pool) ? pool : []).map((e) => (typeof e === "string" ? e : isObject(e) && typeof e.model === "string" ? e.model : "").trim()).filter((s) => s !== "");
};
const uses = (specs: readonly string[], provider: string): boolean => specs.some((s) => s.startsWith(`${provider}:`));
/** 프로젝트 층의 프로파일이 쓰는 모델 — 홈에서 공급자를 지우면 그것들이 끊긴다. */
const projectSpecs = (): string[] => projectLayersOverHome().flatMap((l) => profileEntries(l.settings.models?.profiles).flatMap(([, p]) => specsOf(p)));
const freeName = (base: string, taken: ReadonlySet<string>): string => {
  for (let i = 1; ; i += 1) {
    const name = i === 1 ? base : `${base}-${i}`;
    if (!taken.has(name)) return name;
  }
};

export const executorModel = (plugin: string): ExecutorModel | undefined => {
  const id = executorIdFor(plugin);
  const provider = Object.entries(loadModelProviders()).find(([name, c]) => c.adapter === id && !Object.hasOwn(PROVIDER_REGISTRY, name))?.[0];
  if (provider === undefined) return undefined;
  const profile = Object.entries(loadModelProfiles()).find(([, p]) => p.pool.some((e) => e.spec.startsWith(`${provider}:`)))?.[0];
  return { provider, ...(profile !== undefined ? { profile } : {}) };
};

export const connectExecutorModel = (plugin: string, o: { name: string; model: string; description?: string }): ExecutorModel => {
  const have = executorModel(plugin);
  if (have?.profile !== undefined) return have;
  const file = getPaths().settings;
  const root = readSettingsRootForWrite(file);
  const models = objectAt(root, "models", "models");
  const providers = objectAt(models, "providers", "models.providers");
  const profiles = objectAt(models, "profiles", "models.profiles");
  const provider = have?.provider ?? freeName(o.name, new Set([...writtenProviderNames(), ...Object.keys(PROVIDER_REGISTRY)]));
  if (have === undefined) providers[provider] = { adapter: executorIdFor(plugin), addedBy: plugin };

  // 이름은 읽히는 것이 아니라 **적힌 것**으로 본다 — 형식이 틀려 안 읽히는 사용자의 항목을 덮지 않게. 없어진 이름을 가리키는 `default`·`fallback` 도
  // 센다: 그 이름으로 만들면 끊어져 있던 지정이 살아나 기본 모델이 바뀐다.
  const taken = new Set(RESERVED);
  for (const { models: m } of loadSettingsLayers()) {
    if (typeof m?.default === "string") taken.add(m.default.trim());
    for (const [name, p] of profileEntries(m?.profiles)) {
      taken.add(name);
      if (isObject(p) && typeof p.fallback === "string") taken.add(p.fallback.trim());
    }
  }
  const profile = freeName(o.name, taken);
  // 쓸 수 있는 다른 모델이 없을 때만 기본으로 적는다 — 나중에 다른 구독을 연결해도 쓰던 모델이 바뀌지 않게.
  if (Object.keys(loadModelProfiles()).length === 0 && builtinPool().length === 0) models.default = profile;
  profiles[profile] = { ...(o.description !== undefined ? { description: o.description } : {}), pool: [`${provider}:${o.model}`], addedBy: plugin };
  writeSettingsRootAtomic(file, root);
  return { provider, profile };
};

export const disconnectExecutorModel = (plugin: string): { removed: boolean; kept: boolean } => {
  const file = getPaths().settings;
  const root = readSettingsRootForWrite(file);
  const models = isObject(root.models) ? root.models : {};
  const providers = isObject(models.providers) ? models.providers : {};
  const profiles = isObject(models.profiles) ? models.profiles : {};
  const mine = Object.keys(providers).filter((n) => isObject(providers[n]) && (providers[n] as Json).adapter === executorIdFor(plugin));
  const gone: string[] = [];
  for (const [name, p] of Object.entries(profiles)) {
    // 사용자가 다른 모델을 섞어 넣었으면 이제 사용자의 것이다.
    if (isObject(p) && p.addedBy === plugin && specsOf(p).every((s) => mine.some((m) => uses([s], m)))) {
      delete profiles[name];
      gone.push(name);
    }
  }
  const inUse = [...Object.values(profiles).flatMap(specsOf), ...projectSpecs(), ...(loadGatewayConfig()?.models ?? []), ...(process.env.LLM_GATEWAY_MODELS ?? "").split(",").map((s) => s.trim())];
  let removed = gone.length > 0;
  let kept = false;
  for (const name of mine) {
    if ((providers[name] as Json).addedBy !== plugin || uses(inUse, name)) kept = true;
    else { delete providers[name]; removed = true; }
  }
  if (!removed) return { removed, kept };
  if (typeof models.default === "string" && gone.includes(models.default.trim())) delete models.default;
  for (const key of ["providers", "profiles"]) if (isObject(models[key]) && Object.keys(models[key] as Json).length === 0) delete models[key];
  if (Object.keys(models).length === 0) delete root.models;
  writeSettingsRootAtomic(file, root);
  return { removed, kept };
};
