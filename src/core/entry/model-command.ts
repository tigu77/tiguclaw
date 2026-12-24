/** /model 표시·선택은 기존 선택지 경로를 사용하며 LLM을 호출하지 않는다. */
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "../../channels/types.js";
import { canonicalSessionChannel, getThreadName } from "../../store/sessions.js";
import { getChannelSessionBinding } from "../../store/channel-session.js";
import { applySessionModelOverride, applySessionModelProfile, listSessionModelProfiles, sessionModelState } from "../session-model-selection.js";
import { parseModelSpec, parseModelSpecList, resolveSessionProfilePool, specLabel } from "../llm-runtime/index.js";
import type { ModelSpec } from "../llm-runtime/index.js";
import { translate, translate as t } from "../i18n.js";
import { presentAndClose, replyCommand } from "./reply-command.js";

const PAGE_SIZE = 8;
const MENU_TTL = 15 * 60_000;
const MENU_CAP = 100;
type Menu = { owner: string; sessionId: string; binding: string | null; names: string[]; expires: number };
const menus = new Map<string, Menu>();
const clip = (s: string, n: number): string => {
  const one = s.replace(/[\r\n\t]/g, " ");
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
const address = (msg: IncomingMessage): string => (msg.channelAddress ?? msg.session?.channelAddress ?? "").trim();
const owner = (msg: IncomingMessage): string => JSON.stringify([msg.channel, address(msg), msg.channelUserId]);
// resolveSessionId는 조회 실패를 기본값으로 내리므로 변경 직전에는 store를 직접 읽는다.
const binding = (msg: IncomingMessage): string | null => getChannelSessionBinding(msg.channel, address(msg));
const poolText = (pool: ModelSpec[]): string => clip(pool.map((s) => `${specLabel(s)}${s.reasoning === undefined ? "" : ` [${s.reasoning}]`}${s.speed === undefined ? "" : ` [${s.speed}]`}`).join(" → ") || t("srv.model.poolNone"), 650);

export const renderSessionModelStatus = (msg: IncomingMessage): string => {
  // 상태값은 비서 도구(`model_profile`)와 한 함수에서 받는다 — 문구만 여기서 만든다.
  const state = sessionModelState(canonicalSessionChannel(msg.threadKey, msg.channel), msg.threadKey);
  const base = state.base;
  const name = getThreadName(msg.threadKey);
  const lines = [
    t("srv.model.menu.session", { id: clip(msg.threadKey, 180), name: clip(name ?? t("srv.model.menu.unnamed"), 100) }),
    t("srv.model.menu.saved", { profile: clip(state.profileName ?? t("srv.model.menu.inherit"), 130) }),
    t("srv.model.menu.raw", { spec: clip(state.raw ?? t("srv.model.menu.none"), 200) }),
    t("srv.model.menu.applied", { source: state.source === "raw" ? t("srv.model.menu.direct") : state.source === "profile" ? clip(state.appliedProfile!, 130) : t("srv.model.menu.global", { profile: clip(base.profile ?? base.profileUnresolved ?? "default", 130) }) }),
    t("srv.model.menu.pool", { pool: poolText(state.candidates) }),
  ];
  if (state.invalidRaw) lines.push(t("srv.model.menu.invalidRaw"));
  if (state.profileUnavailable) lines.push(t("srv.model.menu.unavailable"));
  lines.push(t("srv.model.menu.next"), t("srv.model.menu.help"));
  return lines.join("\n");
};

const showPage = async (msg: IncomingMessage, token: string, menu: Menu, page: number): Promise<void> => {
  const pages = Math.max(1, Math.ceil(menu.names.length / PAGE_SIZE));
  const start = page * PAGE_SIZE;
  const names = menu.names.slice(start, start + PAGE_SIZE);
  const options = [{ label: t("srv.model.menu.useDefault"), value: `/model select ${token} -1` }];
  const pools: string[] = [];
  names.forEach((name, i) => {
    options.push({ label: clip(name, 60), value: `/model select ${token} ${start + i}` });
    pools.push(`${clip(name, 65)}: ${clip(poolText(resolveSessionProfilePool(name)), 120)}`);
  });
  if (page > 0) options.push({ label: t("srv.model.menu.previous"), value: `/model page ${token} ${page - 1}` });
  if (page + 1 < pages) options.push({ label: t("srv.model.menu.more"), value: `/model page ${token} ${page + 1}` });
  const text = [renderSessionModelStatus(msg), "", t("srv.model.menu.page", { page: page + 1, pages }), ...pools].join("\n");
  if (msg.presentOptions !== undefined) {
    const result = await presentAndClose(msg, text, options, {});
    if (result.ok) return;
  }
  await replyCommand(msg, `${text}\n\n${options.map((o) => `${o.label}: ${o.value}`).join("\n")}`);
};

/** true면 처리 완료. false는 기존 provider:model/reset 핸들러로 넘긴다. */
export const handleModelMenu = async (msg: IncomingMessage, args: string): Promise<boolean> => {
  if (args !== "" && !/^(select|page)(?:\s|$)/.test(args)) return false;
  try {
    const now = Date.now();
    for (const [key, menu] of menus) if (menu.expires <= now) menus.delete(key);
    if (args === "") {
      const who = owner(msg);
      for (const [key, menu] of menus) if (menu.owner === who) menus.delete(key);
      const token = randomBytes(12).toString("hex");
      const menu: Menu = {
        owner: who, sessionId: msg.threadKey, binding: binding(msg),
        // 대시보드에서 기본 항목은 상속 옵션이 대표한다. 기존 aliases도 같은 정규화 사용.
        names: listSessionModelProfiles().profiles.filter((p) => !p.isDefault).map((p) => p.name),
        expires: now + MENU_TTL,
      };
      menus.set(token, menu);
      if (menus.size > MENU_CAP) menus.delete(menus.keys().next().value!);
      await showPage(msg, token, menu, 0);
      return true;
    }
    const match = /^(select|page) ([a-f0-9]{24}) (-?\d{1,6})$/.exec(args);
    const token = match?.[2] ?? "";
    const menu = menus.get(token);
    if (match === null || menu === undefined || menu.owner !== owner(msg) || menu.sessionId !== msg.threadKey || menu.binding !== binding(msg)) {
      await replyCommand(msg, t("srv.model.menu.expired"));
      return true;
    }
    const index = Number(match[3]);
    if (match[1] === "page") {
      if (index < 0 || index >= Math.max(1, Math.ceil(menu.names.length / PAGE_SIZE))) {
        await replyCommand(msg, t("srv.model.menu.expired"));
      } else await showPage(msg, token, menu, index);
      return true;
    }
    const name = index === -1 ? "" : menu.names[index];
    // 선택할 때 목록 삭제를 alias 판정보다 먼저 검사한다. 정렬 후에도 발급 시 이름을 사용한다.
    if (name === undefined || (name !== "" && !listSessionModelProfiles().profiles.some((p) => p.name === name))) {
      await replyCommand(msg, t("srv.model.menu.expired"));
      return true;
    }
    // 검증→원자 저장→소비 사이 await를 두지 않는다. 실패 시 기존 raw/profile이 모두 남는다.
    applySessionModelProfile(canonicalSessionChannel(msg.threadKey, msg.channel), msg.threadKey, name, "command");
    menus.delete(token);
    await replyCommand(msg, `${t("srv.model.menu.selected")}\n${renderSessionModelStatus(msg)}`);
  } catch {
    await replyCommand(msg, t("srv.model.menu.failed"));
  }
  return true;
};

// `/model` set 시점 best-effort sanity (설계: model-spec-validation §3-3, 하이브리드 C).
// 차단 아님 — provider 와 model prefix 가 명백히 어긋날 때만 "혼동 가능성" 경고 1줄.
// 카탈로그가 아니라 얇은 휴리스틱 (principle-check Q5: 모델 카탈로그를 코어에 넣지 말 것).
// 새 모델명도 prefix 만 맞으면 통과 — claude-sonnet-4-7 처럼 형식상 정상·미실재 ID 는
// 일부러 통과시킨다 (그건 런타임 안전망이 권위 있게 잡음). false positive 억제 위해
// provider 가 맵에 없거나 prefix 가 하나라도 맞으면 무경고.
const MODEL_PREFIX_HINTS: Record<string, readonly string[]> = {
  anthropic: ["claude-"],
  codex: ["gpt", "o", "codex"],
  openai: ["gpt", "o"],
};

// args = 사용자가 친 `provider:model` 원문. 경고 문구(있으면) 또는 null 반환.
// 순수 함수 — 부수효과 없음. parseModelSpec 성공 후에만 호출(provider 는 유효 가정).
export const modelSpecSanityWarning = (args: string): string | null => {
  const idx = args.indexOf(":");
  if (idx === -1) return null; // parseModelSpec 통과 가정이므로 도달 안 함 — 방어.
  const provider = args.slice(0, idx).trim().toLowerCase();
  const model = args.slice(idx + 1).trim().toLowerCase();
  const hints = MODEL_PREFIX_HINTS[provider];
  // 모르는 provider 또는 빈 model → 판단 보류 (경고 안 함).
  if (hints === undefined || model === "") return null;
  // prefix 중 하나라도 맞으면 정상 — 무경고.
  if (hints.some((p) => model.startsWith(p))) return null;
  const expected = hints.map((p) => `\`${p}\``).join(" / ");
  return translate("srv.model.sanityWarning", { spec: args, provider, expected });
};

/**
 * `/model provider:model[,…]` — 이 대화에 모델 직접 지정(raw). 2026-12-04 `index.ts` 채널 입구에서 그대로 옮겼다(동작·문구 불변) —
 * 실제 입구를 회귀가 부를 수 있게. 저장은 비서 도구(`model_profile use_model`)와 같은 `applySessionModelOverride`.
 */
export const handleModelRawCommand = async (msg: IncomingMessage, args: string, sidChannel: string): Promise<void> => {
  // 콤마 풀 파싱 (architect 정책 b — 유효한 것만 저장 + 무효 경고, 유효 0개면 거부).
  // parseModelSpecList 는 무효 part 를 drop 하므로, 무효 식별을 위해 raw split 각각을
  // parseModelSpec 으로 재시도해 유효/무효 원문을 분리한다. 채널 입구 단일 지점 파싱
  // (원칙 4: 모델에게 슬래시/풀 처리 안 시킴).
  const rawParts = args
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const invalidParts = rawParts.filter((p) => parseModelSpec(p) === null);
  const validPool = parseModelSpecList(args);
  if (validPool.length === 0) {
    // 유효 spec 0개 → 기존 단일 거부 톤 재사용 (저장 안 함).
    await replyCommand(msg, translate("srv.model.invalid", { spec: args }));
    return;
  }
  // canonical 저장 — region specLabel 이 adapter→provider 복원 보장(round-trip 안전).
  // 원문이 아니라 정규화된 provider:model 풀을 저장해 router 재-parse 가 항상 성공.
  const canonical = applySessionModelOverride(sidChannel, msg.threadKey, validPool, "command");
  // sanity 경고 — 각 유효 spec(canonical 라벨)에 prefix 휴리스틱 적용, 합산.
  const sanityWarnings = validPool
    .map((s) => modelSpecSanityWarning(specLabel(s)))
    .filter((w): w is string => w !== null);
  const extraLines: string[] = [];
  if (invalidParts.length > 0) {
    extraLines.push(
      translate("srv.model.ignored", { items: invalidParts.map((p) => `\`${p}\``).join(", ") }),
    );
  }
  extraLines.push(...sanityWarnings);
  const setLine =
    validPool.length === 1
      ? translate("srv.model.set", { spec: canonical })
      : translate("srv.model.setPool", { spec: canonical, count: validPool.length });
  await replyCommand(msg,
    setLine + (extraLines.length === 0 ? "" : `\n${extraLines.join("\n")}`),
  );
};
