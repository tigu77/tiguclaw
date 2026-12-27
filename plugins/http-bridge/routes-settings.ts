/**
 * **설정 라우트** — 읽고 쓰는 열여섯. 전부 `settings.json` 을 만진다.
 *
 * ★`index.ts` 의 `handleRequest` 에서 떼어냈다 (2026-08-30, R3). 324줄이고 **한 관심사**다 —
 *  모델 프로파일·테마·언어·제안·egress·모듈 on/off.
 *
 * ★여기가 08-29 「깨진 설정 파일 위에 덮어쓰기」 사고가 났던 부류다. 쓰기는 전부
 *  `src/core/settings-file.ts` 한 곳을 지나야 한다 — 그게 「없다」와 「깨졌다」를 가른다.
 *
 * ★조건(`if (pathname === …)`)은 `index.ts` 에 남겼다. 본문의 `return;` 을 한 글자도
 *  안 건드리려는 것이다(자세한 이유는 `routes-gateway.ts` 머리말).
 */
import { compactionSettings, setDashboardTitle, setLocale, setTheme } from "../../src/core/settings.js";
import { listOutboundChannels } from "../../src/core/channel-outbound.js";
import { resolveModelProfiles, setResolvedProfileColor } from "../../src/core/llm-runtime/builtin-profiles.js";
import { specLabel } from "../../src/core/llm-runtime/index.js";
import { modelCapsFor } from "../../src/core/llm-runtime/model-catalog.js";
import { writeJson } from "../../src/core/net/write-json.js";
import { readSuggestionSettings } from "../../src/core/next-message-suggestion.js";
import { collectInventory, isCoreModule, isSelfReferentialModule } from "../../src/core/plugins/inventory.js";
import { collectModules } from "../../src/core/plugins/providers.js";
import { readEgressChannels, setEgressChannels, setModuleDisabled, setSuggestionEnabled, setMemoryIndexCapBytes, isMemoryIndexCapValue, readMemoryIndexCapBytes, MEMORY_INDEX_CAP_MIN, MEMORY_INDEX_CAP_MAX, loadLimitResumeEnabled, setLimitResumeEnabled, loadNotifyOwnerEnabled, setNotifyOwnerEnabled } from "../../src/core/settings.js";
import { MEMORY_INDEX_CAP_BYTES } from "../../src/core/prompt-assembly.js";
import { resolveSessionId } from "../../src/core/threadkey.js";
import { SESSION_STORAGE_CHANNEL } from "../../src/store/sessions.js";
import { applyDefaultModelProfile, applySessionModelProfile, listSessionModelProfiles, sessionModelState, UnknownSessionModelProfile } from "../../src/core/session-model-selection.js";
import { readJsonBody, bodyErrorStatus, writeInternalError } from "./http-body.js";
import type { RouteCtx } from "./route-ctx.js";
import { translate } from "../../src/core/i18n.js";
import { SettingsFileCorruptError } from "../../src/core/settings-file.js";

/**
 * 설정 라우트의 500 (2026-11-28, CodeQL #28). 깨진 설정 파일 위 쓰기 거부는 **사용자에게 전할 안내**로
 *  설계된 문장이라 그대로 싣고(`settings-file.ts`), 그 밖의 예상 밖 예외는 고정 문구로 바꾼다.
 */
const writeSettingsFailure = (ctx: RouteCtx, e: unknown): void => {
  if (e instanceof SettingsFileCorruptError) {
    writeJson(ctx.res, 500, { error: e.message });
    return;
  }
  writeInternalError(ctx.res, ctx.pathname, e);
};


export const handleSetDefaultProfile = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let dbody: Record<string, unknown>;
  try {
    dbody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const name = typeof dbody.name === "string" ? dbody.name.trim() : "";
  if (name === "") {
    writeJson(res, 400, { error: "name required" });
    return;
  }
  // 판정·쓰기는 비서 도구(`model_profile`)와 같은 한 함수(2026-12-03) — 존재 검사 + 프로젝트 층이 덮으면 효과 없는 쓰기를 거절.
  try {
    const r = applyDefaultModelProfile(name);
    if (r.ok) {
      writeJson(res, 200, { ok: true, default: name });
    } else if (r.reason === "unknown") {
      writeJson(res, 400, {
        error: translate("srv.settings.noProfile", { name }),
        available: Object.keys(resolveModelProfiles().profiles),
      });
    } else {
      writeJson(res, 400, { error: translate("srv.settings.defaultOverridden", { path: r.path }) });
    }
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

export const handleSetProfileColor = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let cbody: Record<string, unknown>;
  try {
    cbody = await readJsonBody(req);
  } catch (e) {
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${e instanceof Error ? e.message : String(e)}` });
    return;
  }
  const name = typeof cbody.name === "string" ? cbody.name.trim() : "";
  if (name === "") {
    writeJson(res, 400, { error: "name(string) required" });
    return;
  }
  const raw = cbody.color;
  if (raw !== null && typeof raw !== "string") {
    writeJson(res, 400, { error: translate("srv.settings.badColor") });
    return;
  }
  try {
    const ok = setResolvedProfileColor(name, raw === null ? undefined : raw);
    if (!ok) {
      writeJson(res, 400, {
        error: translate("srv.settings.colorFailed", { name }),
      });
      return;
    }
    writeJson(res, 200, { ok: true, name, color: raw });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

export const handleSetSuggestion = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let sbody: Record<string, unknown>;
  try {
    sbody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  if (typeof sbody.enabled !== "boolean") {
    writeJson(res, 400, { error: "enabled(boolean) required" });
    return;
  }
  try {
    setSuggestionEnabled(sbody.enabled);
    writeJson(res, 200, { ok: true, enabled: sbody.enabled });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

/**
 * `/set-memory-cap` — 메모리 인덱스 캡(바이트) 쓰기. `handleSetSuggestion` 과 동형.
 *
 * ★`0` 은 **끄기**다 (2026-09-03 정태님). 판정은 코어 `isMemoryIndexCapValue` 한 곳 —
 *  여기서 범위를 다시 쓰면 두 곳이 갈린다.
 */
export const handleSetMemoryCap = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  if (!isMemoryIndexCapValue(body.bytes)) {
    writeJson(res, 400, {
      error: `bytes must be 0 (off) or ${MEMORY_INDEX_CAP_MIN}~${MEMORY_INDEX_CAP_MAX}`,
    });
    return;
  }
  try {
    setMemoryIndexCapBytes(body.bytes);
    writeJson(res, 200, { ok: true, bytes: body.bytes });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

/** `/memory-cap` — 현재 값 + 허용 범위. 슬라이더가 이걸로 그린다. */
export const handleGetMemoryCap = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  try {
    writeJson(res, 200, {
      bytes: readMemoryIndexCapBytes(MEMORY_INDEX_CAP_BYTES),
      min: MEMORY_INDEX_CAP_MIN,
      max: MEMORY_INDEX_CAP_MAX,
      default: MEMORY_INDEX_CAP_BYTES,
    });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

/**
 * 켜고 끄는 설정 한 줄의 쓰기 라우트 — `handleSetSuggestion` 과 동형이되 **쓴 뒤 다시 읽은 유효값**을 돌려준다 —
 *  쓰기는 홈 파일이고 읽기는 레이어 병합이라, 프로젝트 레이어가 덮고 있으면 요청값과 다르다(화면은 실제로 적용되는 값을 그린다).
 *  한도 자동 이어가기·작업자 알림이 같은 모양이라 한 곳에 둔다(2026-11-02). 기본값·판정은 각 코어 읽기 함수 한 곳.
 */
const boolSettingSetter = (write: (enabled: boolean) => void, read: () => boolean) => async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  if (typeof body.enabled !== "boolean") {
    writeJson(res, 400, { error: "enabled(boolean) required" });
    return;
  }
  try {
    write(body.enabled);
    writeJson(res, 200, { ok: true, enabled: read() });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

/** 같은 줄의 읽기 라우트 — 현재 유효값(설정 화면 줄이 그린다). */
const boolSettingGetter = (read: () => boolean) => async (ctx: RouteCtx): Promise<void> => {
  writeJson(ctx.res, 200, { enabled: read() });
  return;
};

/** `/set-limit-resume`·`/limit-resume` — 한도 자동 이어가기 on/off (`limitResume.enabled`). */
export const handleSetLimitResume = boolSettingSetter(setLimitResumeEnabled, () => loadLimitResumeEnabled());
export const handleGetLimitResume = boolSettingGetter(() => loadLimitResumeEnabled());

/** `/set-notify-owner`·`/notify-owner` — 작업자 알림 `notify_owner` on/off (`jobs.notifyOwner.enabled`, 기본 꺼짐 — 2026-11-02). */
export const handleSetNotifyOwner = boolSettingSetter(setNotifyOwnerEnabled, () => loadNotifyOwnerEnabled());
export const handleGetNotifyOwner = boolSettingGetter(() => loadNotifyOwnerEnabled());

export const handleSetLocale = async (ctx: RouteCtx): Promise<void> => {
  const { req, res, bus } = ctx;
  let lbody: Record<string, unknown>;
  try {
    lbody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const want = typeof lbody.locale === "string" ? lbody.locale.trim() : "";
  if (want === "") {
    writeJson(res, 400, { error: "locale(string) required" });
    return;
  }
  try {
    if (!setLocale(want)) {
      writeJson(res, 400, { error: translate("srv.settings.noLocale", { name: want }) });
      return;
    }
    // 명령 메뉴(텔레그램 `setMyCommands`)는 부팅·명령 변경 때만 다시 그린다 — 언어가 바뀌면 다시 그리게 알린다(2026-10-07 적대 검토 P4).
    bus?.publish({ type: "commands.changed", ts: Date.now(), payload: { reason: "locale" } });
    writeJson(res, 200, { ok: true, locale: want });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

export const handleSetTheme = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let tbody: Record<string, unknown>;
  try {
    tbody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  try {
    const changed: Record<string, unknown> = {};
    if (tbody.theme !== undefined) {
      const want = typeof tbody.theme === "string" ? tbody.theme.trim() : "";
      if (!setTheme(want === "" ? undefined : want)) {
        writeJson(res, 400, { error: translate("srv.settings.noTheme", { name: want }) });
        return;
      }
      changed.theme = want;
    }
    // 탭 제목 — 화면 모양의 한 줄이라 같은 저장 요청에 싣는다(경로를 따로 만들지 않는다). 빈 값 = 기본 제목.
    if (tbody.dashboardTitle !== undefined) {
      changed.dashboardTitle = setDashboardTitle(typeof tbody.dashboardTitle === "string" ? tbody.dashboardTitle : undefined);
    }
    writeJson(res, 200, { ok: true, ...changed });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

export const handleSetEgress = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let ebody: Record<string, unknown>;
  try {
    ebody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  if (!Array.isArray(ebody.channels)) {
    writeJson(res, 400, { error: "channels(string[]) required" });
    return;
  }
  const known = new Set(listOutboundChannels());
  const channels = ebody.channels.filter(
    (c): c is string => typeof c === "string" && known.has(c),
  );
  // 오타·사라진 채널은 조용히 버린다 — 댕글링 좌표를 저장하면 영구 무발신이 된다
  // (add_schedule dest_channel 이 그렇게 당했다).
  try {
    setEgressChannels(channels);
    writeJson(res, 200, { ok: true, channels, available: [...known] });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

export const handleGetEgress = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  writeJson(res, 200, {
    channels: readEgressChannels(),
    available: listOutboundChannels(),
  });
  return;
};

export const handleGetSuggestion = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  writeJson(res, 200, { enabled: readSuggestionSettings().enabled });
  return;
};

/**
 * `/session-model?threadKey=<대화>` — 그 대화에 **지금 적용되는 모델 선택**(해석은 라우터와 같은 `sessionModelState`)과 고를 수 있는 목록.
 * 컴포저 드롭다운이 한 응답으로 그린다 — 목록과 선택을 따로 받으면 둘이 어긋난 순간에 «기본» 으로 잘못 보였다(2026-12-23).
 * 대화 하나를 직접 읽으므로 최근 목록(`/sessions`) 밖의 대화도 맞다. 읽기 전용.
 */
export const handleGetSessionModel = async (ctx: RouteCtx): Promise<void> => {
  const threadKey = (ctx.url.searchParams.get("threadKey") ?? "").trim();
  if (threadKey === "") {
    writeJson(ctx.res, 400, { error: "threadKey required" });
    return;
  }
  try {
    // 저장(`handleSetSessionProfile`)과 같은 키 정규화.
    const selection = sessionModelState(SESSION_STORAGE_CHANNEL, resolveSessionId(ctx.channelName, threadKey, threadKey));
    writeJson(ctx.res, 200, {
      threadKey,
      /** 직접 지정한 모델 — 실제로 쓰일 때만. */
      direct: selection.source === "raw" ? selection.pool.map(specLabel) : null,
      /** 저장된 대화 프로필 이름 — 없으면 상속(기본). */
      profile: selection.profileName,
      /** 저장된 프로필이 지금 쓰이지 못해 기본을 쓴다(설정에서 사라짐 등). */
      profileUnavailable: selection.profileUnavailable,
      profiles: listSessionModelProfiles().profiles.map((p) => ({
        name: p.name,
        isDefault: p.isDefault,
        ...(p.description !== undefined ? { description: p.description } : {}),
      })),
    });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
};

export const handleSetSessionProfile = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let dbody: Record<string, unknown>;
  try {
    dbody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const rawThreadKey =
    typeof dbody.threadKey === "string" ? dbody.threadKey.trim() : "";
  if (rawThreadKey === "") {
    writeJson(res, 400, { error: "threadKey required" });
    return;
  }
  // profile 필드(계약) — name alias 도 관용 허용.
  const rawProfile =
    typeof dbody.profile === "string"
      ? dbody.profile.trim()
      : typeof dbody.name === "string"
        ? dbody.name.trim()
        : "";
  // /messages 와 동일 정규화 — sessionId = resolveSessionId(ctx.channelName, threadKey, threadKey).
  const sessionId = resolveSessionId(ctx.channelName, rawThreadKey, rawThreadKey);
  try {
    const profile = applySessionModelProfile(SESSION_STORAGE_CHANNEL, sessionId, rawProfile, "dashboard");
    writeJson(res, 200, { ok: true, threadKey: rawThreadKey, profile });
  } catch (e) {
    if (e instanceof UnknownSessionModelProfile) {
      writeJson(res, 400, {
        error: translate("srv.settings.noProfile", { name: rawProfile }),
        available: listSessionModelProfiles().profiles.map((p) => p.name),
      });
    } else {
      writeSettingsFailure(ctx, e);
    }
  }
  return;
};

export const handleSetModuleEnabled = async (ctx: RouteCtx): Promise<void> => {
  const { req, res } = ctx;
  let dbody: Record<string, unknown>;
  try {
    dbody = await readJsonBody(req);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    writeJson(res, bodyErrorStatus(e), { error: `invalid body: ${m}` });
    return;
  }
  const name = typeof dbody.name === "string" ? dbody.name.trim() : "";
  const enabled = dbody.enabled;
  if (name === "") {
    writeJson(res, 400, { error: "name required" });
    return;
  }
  if (typeof enabled !== "boolean") {
    writeJson(res, 400, { error: "enabled(boolean) required" });
    return;
  }
  // 존재 검증(댕글링 이름 차단) — inventory 의 channel/external_plugin 카테고리(loadPlugins
  // 가 <root>/plugins/* 에서 훑는 대상과 동일 모집단)에서 이름을 찾는다.
  try {
    const inv = await collectInventory();
    const known = [...inv.channel, ...inv.external_plugin].some(
      (e) => e.name === name,
    );
    if (!known) {
      writeJson(res, 400, {
        error: translate("srv.settings.noModule", { name }),
        available: [...inv.channel, ...inv.external_plugin].map((e) => e.name),
      });
      return;
    }
    // ★코어는 끄기 대상이 아니다 — 거절한다(2026-08-26). 켜기는 통과시킨다(되돌리기는
    //  언제나 열려 있어야 한다). 판정은 손 목록이 아니라 manifest 선언이다.
    if (!enabled && isCoreModule(name)) {
      writeJson(res, 400, {
        ok: false,
        name,
        error:
          translate("srv.settings.coreModule", { name }),
      });
      return;
    }
    setModuleDisabled(name, !enabled);
    // ★손 목록이 아니라 **매니페스트 선언**을 읽는다 (2026-08-30, B-2). 종전엔 이 Set 과
    //  `view-providers.js` 의 사본 두 벌이었고, **둘 다 플러그인 화면엔 없어서** 그 화면은
    //  확인도 경고도 없이 대시보드를 껐다.
    const warning = isSelfReferentialModule(name) ? "critical" : undefined;
    writeJson(res, 200, {
      ok: true,
      name,
      enabled,
      requiresRestart: true,
      ...(warning !== undefined ? { warning } : {}),
    });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

/** 강도 출처(내부 값) → 응답 이름. */
const EFFORT_FROM = { 설정: "settings", 실행: "run", 모델기본: "catalog" } as const;

export const handleGetModelProfiles = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  try {
    // ★설정이 0개면 **런타임이 실제로 쓰는 것**(빌트인 자동 조립)을 보여준다
    //  (2026-08-19 사용자 신고: "설치하면 기본 모델 프로파일들이 생기지가 않아 —
    //  대시보드에 비어 있는 상태"). 런타임은 원래 빌트인으로 잘 도는데 **화면만**
    //  비어 있어서 설치가 덜 된 것처럼 보였다. 같은 폴백을 2026-08-13 에 `/models`
    //  에는 넣었는데 여기와 프롬프트 인벤토리는 빠졌다 — 그래서 폴백을 소비처마다
    //  적지 않고 `resolveModelProfiles` 한 곳으로 모았다.
    const { profiles, builtin } = listSessionModelProfiles();
    writeJson(res, 200, {
      // 풀 원소가 강도를 안 정했으면 이 모델이 돌 강도와 출처를 함께 준다 — `/models` 와 같은 함수(화면이 순서를 다시 정하지 않는다).
      profiles: profiles.map((p) => ({
        ...p,
        pool: p.pool.map((e) => {
          const c = e.reasoning === undefined ? modelCapsFor(e.spec) : undefined;
          if (c?.reasoning === undefined || c.reasoningFrom === undefined) return e;
          return { ...e, shownReasoning: c.reasoning, shownReasoningFrom: EFFORT_FROM[c.reasoningFrom] };
        }),
      })),
      count: profiles.length,
      // 화면이 "자동 조립본" 임을 말할 수 있게(설정으로 고정한 것과 구분).
      builtin,
      generatedAt: new Date().toISOString(),
    });
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

export const handleGetProviders = async (ctx: RouteCtx): Promise<void> => {
  const { res } = ctx;
  try {
    const providers = await collectModules();
    writeJson(res, 200, providers);
  } catch (e) {
    writeSettingsFailure(ctx, e);
  }
  return;
};

export const handleCompaction = async ({ req, res }: RouteCtx): Promise<void> => {
  try {
    const body = await readJsonBody(req);
    writeJson(res, 200, compactionSettings(body));
  } catch (e) {
    writeJson(res, bodyErrorStatus(e), { error: "Check adapter, provider:model, token window and percentage" });
  }
};
