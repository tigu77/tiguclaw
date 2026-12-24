/**
 * 모델 설정 도구 — `set_model_reasoning` (2026-08-18).
 *
 * 사용자: *"코덱스 특정 모델 에포트 설정하려면 티구클로한테 솔 중간으로 설정해달라고 하면
 * 되나?"* → 되긴 했다. **`settings.json` 을 손으로 편집하는 방식으로.** 설정을 쓰는 함수는
 * 넷(`setDefaultProfile`·`setEgressChannels`·`setSuggestionEnabled`·`setModuleDisabled`)이나
 * 있었지만 **전부 대시보드 엔드포인트로만** 나가 있었고, 비서에게 준 적은 한 번도 없다.
 * 그래서 비서는 JSON 을 직접 편집할 수밖에 없었다 — 키 형식을 맞추는 것도, 기존 키를 안
 * 날리는 것도 전부 모델의 손끝에 달린 일이 된다.
 *
 * ★그래서 범위를 **이 한 키로 좁혔다.** "설정을 고치는 범용 도구" 는 만들지 않는다:
 *  `settings.json` 에는 `selfDevelopment`(본체 수정 게이트)·게이트웨이 설정처럼 **일부러
 *  코드가 아니라 사람이 쥐고 있는** 값이 있다. 범용 writer 는 그것들까지 모델 손에 쥐여준다.
 *  [[project_self_dev_flag_gate]] 가 "하드 게이트 금지" 인 것과 같은 이유로, 반대쪽도 참이다 —
 *  **줄 이유가 없는 권한은 안 준다.**
 *
 * ★LLM 무관(원칙 #2): 키가 `provider:model` 이라 codex·anthropic·openai 어디든 같은 도구로
 *  적는다. 세 어댑터가 전부 `resolveReasoningEffort` 하나를 읽으므로 배선도 하나다.
 *
 * ★판정을 **순수 함수로 뽑아** 내보낸다(`resolveModelKey`·`applyModelReasoning`). 도구 핸들러
 *  안에 두면 검사가 문자열 grep 밖에 못 하고, 그러면 지키는 게 없다
 *  ([[feedback_simple_composable_no_duplication]] — "검사가 껄끄러우면 코드가 잘못 놓인 것").
 */
import { coreMcpServer } from "./_core-server.js";
import path from "node:path";
import { z } from "zod";
import {
  tool,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import {
  loadModelProfiles,
  loadModelReasoning,
  setModelReasoning,
} from "../../settings.js";
import { catalogModelKeys, resolveReasoningEffort } from "../model-catalog.js";
import { setProfilePoolReasoning } from "../../settings.js";
import { readSettingsRootForWrite } from "../../settings-file.js";
import { getPaths } from "../../paths.js";
import { onDemand } from "../tool-load-policy.js";

const okText = (text: string) => ({ content: [{ type: "text" as const, text }] });
const errText = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: true as const,
});

/**
 * 이 설치가 아는 `provider:model` 전부 — 카탈로그 ∪ 프로파일 풀 ∪ 이미 적힌 reasoning 키.
 *
 * ★셋을 합치는 이유는 각각이 **혼자서는 빈다**: 카탈로그는 그 provider 인증이 없으면 통째로
 *  비고(실측: 개발돌쇠 홈은 anthropic 10개뿐 codex 0개), 프로파일은 사용자가 쓰는 것만 담고,
 *  reasoning 키는 이미 손댄 것만 있다. 어느 하나를 진실 소스로 삼으면 그게 빈 기계에서
 *  이름 해석이 조용히 죽는다.
 */
export const knownModelKeys = (cwd: string = process.cwd()): string[] => {
  const keys = new Set<string>();
  for (const k of catalogModelKeys()) keys.add(k);
  try {
    for (const p of Object.values(loadModelProfiles(cwd))) {
      for (const entry of p.pool) {
        const s = entry.spec.trim();
        if (s.includes(":")) keys.add(s);
      }
    }
  } catch {
    /* 프로파일 읽기 실패 = 그 출처만 비는 것(never throw) */
  }
  for (const k of loadModelReasoning(cwd).keys()) keys.add(k);
  return [...keys];
};

export type KeyResolution =
  | { kind: "key"; key: string }
  | { kind: "ambiguous"; candidates: string[] }
  | { kind: "unknown" };

/**
 * 사람이 부르는 이름 → `provider:model`. "솔 중간으로" 의 **"솔"** 을 여기서 푼다.
 *
 * 순서: `:` 가 있으면 그대로(정확 지정을 이기지 않는다) → 모델명 완전일치 → 부분일치.
 * 후보가 여럿이면 **고르지 않고 되묻는다** — 엉뚱한 모델의 강도를 바꾸는 건 조용한 오답이다.
 */
export const resolveModelKey = (input: string, keys: string[]): KeyResolution => {
  const q = input.trim();
  if (q === "") return { kind: "unknown" };
  if (q.includes(":")) return { kind: "key", key: q };
  const modelOf = (k: string): string => k.slice(k.indexOf(":") + 1);
  const exact = keys.filter((k) => modelOf(k) === q);
  if (exact.length === 1) return { kind: "key", key: exact[0]! };
  if (exact.length > 1) return { kind: "ambiguous", candidates: exact };
  const lower = q.toLowerCase();
  const partial = keys.filter((k) => modelOf(k).toLowerCase().includes(lower));
  if (partial.length === 1) return { kind: "key", key: partial[0]! };
  if (partial.length > 1) return { kind: "ambiguous", candidates: partial };
  return { kind: "unknown" };
};

/**
 * 실제 적용 — 해석 → 쓰기 → **결과를 다시 읽어** 보고한다.
 *
 * ★쓰고 나서 `resolveReasoningEffort` 를 다시 부르는 게 핵심이다. 우리는 **홈**
 *  `settings.json` 에 쓰지만 읽기는 홈+프로젝트 병합이라, 프로젝트 층에 같은 키가 있으면
 *  우리 쓰기는 **아무 효과가 없다**. 안 재보면 "설정했습니다" 라고 말해놓고 아무 일도 안
 *  일어난다 — 이 레포가 반복해서 당한 부류다([[feedback_gate_must_actually_run]] 의 반대편:
 *  했다고 말하는 것과 된 것은 다르다).
 */
/**
 * **병합본 기준** 그 프로파일의 그 spec 에 실제로 적용될 강도(없으면 undefined).
 *
 * ★`loadModelProfiles` 는 홈→프로젝트 병합이고 같은 이름이면 프로젝트가 이긴다. 그래서
 *  "내가 쓴 값이 실제로 유효한가" 는 이 함수로만 답할 수 있다 — 홈 파일을 되읽는 것으로는
 *  프로젝트가 덮은 경우를 못 본다.
 */
const poolReasoningOf = (
  profile: string,
  spec: string,
  cwd: string,
): string | undefined =>
  loadModelProfiles(cwd)[profile]?.pool.find((e) => e.spec === spec)?.reasoning;

export const applyModelReasoning = (args: {
  model: string;
  effort?: string;
  /** 지정하면 **그 프로파일의 풀 원소**에만 쓴다(전역 `models.reasoning` 아님). */
  profile?: string;
  cwd?: string;
}): { ok: boolean; text: string } => {
  const cwd = args.cwd ?? process.cwd();
  const keys = knownModelKeys(cwd);
  const r = resolveModelKey(args.model, keys);
  if (r.kind === "ambiguous") {
    return {
      ok: false,
      text:
        `'${args.model}' 이 ${r.candidates.length}개 모델에 맞습니다 — 하나로 지정하세요:\n` +
        r.candidates.map((c) => `- ${c}`).join("\n"),
    };
  }
  if (r.kind === "unknown") {
    return {
      ok: false,
      text:
        `'${args.model}' 에 맞는 모델을 못 찾았습니다.\n` +
        (keys.length === 0
          ? "이 설치가 아는 모델이 하나도 없습니다(카탈로그 미조회 · 프로파일 없음) — `provider:model` 로 정확히 지정하세요."
          : `아는 모델:\n${keys.map((k) => `- ${k}`).join("\n")}`),
    };
  }

  const key = r.key;
  const sep = key.indexOf(":");
  const provider = key.slice(0, sep);
  const model = key.slice(sep + 1);
  if (provider === "" || model === "") {
    return { ok: false, text: `키 형식이 아닙니다: '${key}' (provider:model)` };
  }

  const before = resolveReasoningEffort(provider, model, cwd);
  const raw = args.effort?.trim() ?? "";
  const want = raw === "" ? undefined : raw;

  // ★프로파일을 지정했으면 **거기에만** 쓴다 (2026-08-24). 이 갈래가 없으면 "high 의
  //  opus 를 중간으로" 가 전역을 고쳐 **다른 프로파일까지 같이 바뀐다** — 사용자는
  //  한 곳만 바꿨다고 믿는다.
  const profileName = args.profile?.trim() ?? "";
  if (profileName !== "") {
    // ★쓰기 **전에** 그 프로파일이 어느 층에서 오는지 본다 (2026-08-24 적대 검토 P1).
    //  우리는 **홈**에만 쓰는데(`setProfilePoolReasoning` → `getPaths().settings`) 해석은
    //  홈+프로젝트 병합이고 **같은 이름이면 프로젝트가 통째로 이긴다**. 그래서 프로젝트에
    //  같은 이름 프로파일이 있으면 홈에 아무리 써도 유효값이 안 바뀐다 — 그런데 종전엔
    //  "됐습니다" 라고 답했다. 전역 갈래엔 이미 이 가드가 있는데(`stillOverridden`) **새로
    //  만든 이 갈래만 그 재측정을 건너뛰었다.** 같은 기능의 두 갈래가 갈린 자리다.
    const before = poolReasoningOf(profileName, key, cwd);
    let wrote: boolean;
    try {
      wrote = setProfilePoolReasoning(profileName, key, want);
    } catch (e) {
      // ★깨진 settings.json 위에는 안 쓴다 — 던져진 사유를 모델이 사용자에게 전한다
      //  (2026-08-29 A-F1). 종전엔 덮어써서 프로파일 전체가 사라졌다.
      return { ok: false, text: e instanceof Error ? e.message : String(e) };
    }
    if (!wrote) {
      const names = Object.keys(loadModelProfiles(cwd));
      return {
        ok: false,
        text:
          `프로파일 '${profileName}' 의 풀에서 '${key}' 를 못 찾았습니다 — 아무것도 쓰지 않았습니다.\n` +
          (names.length === 0
            ? "정의된 프로파일이 없습니다(빌트인 조립으로 도는 중 — 먼저 settings.json 에 프로파일을 만드세요)."
            : `있는 프로파일: ${names.join(", ")}`),
      };
    }
    // ★쓰고 나서 **되읽는다.** 유효값이 우리가 쓴 값이 아니면 프로젝트 층이 덮은 것이다.
    const effective = poolReasoningOf(profileName, key, cwd);
    if (effective !== want) {
      return {
        ok: false,
        text:
          `홈 설정엔 썼지만 **실제로는 안 바뀝니다** — 프로젝트 설정(${path.join(cwd, ".tiguclaw/settings.json")})에 ` +
          `같은 이름의 \`${profileName}\` 프로파일이 있어 그쪽이 통째로 이깁니다.\n` +
          `유효값: ${before ?? "(없음)"} → ${effective ?? "(없음)"} (원한 값: ${want ?? "(해제)"}). ` +
          `프로젝트 쪽 \`${profileName}\` 의 풀에서 고쳐야 실제로 반영됩니다.`,
      };
    }
    const global = loadModelReasoning(cwd).get(key);
    return {
      ok: true,
      text: [
        want === undefined
          ? `프로파일 \`${profileName}\` 의 ${key} 강도 **해제** — 이제 전역·카탈로그를 따릅니다.`
          : `프로파일 \`${profileName}\` 의 ${key} 강도 **${want}**.`,
        "다음 턴부터 반영됩니다(재시작 불요).",
        // ★어느 층이 이기는지 말한다. 층이 셋이라(풀 > 전역 > 카탈로그) 안 말하면
        //  사용자가 전역을 바꿔놓고 "왜 안 먹지" 를 겪는다.
        ...(want !== undefined && global !== undefined && global !== want
          ? [`ℹ️ 전역 \`models.reasoning\` 에도 '${global}' 이 있지만, **이 프로파일에선 ${want} 가 이깁니다**(좁은 것이 우선).`]
          : []),
      ].join("\n"),
    };
  }

  try {
    setModelReasoning(key, want);
  } catch (e) {
    return { ok: false, text: e instanceof Error ? e.message : String(e) };
  }
  const after = resolveReasoningEffort(provider, model, cwd);

  // ★쓴 뒤에도 **덮어쓰기 층이 남아 있나.** 홈은 방금 우리가 썼으므로, 남아 있다면 그건
  //  프로젝트 층(`<cwd>/.tiguclaw/settings.json`)이다. 이 한 줄이 "카탈로그 기본으로
  //  돌아갔다" 와 "프로젝트가 덮어서 안 먹었다" 를 가른다 — 종전엔 `after !== want` 하나로
  //  둘을 뭉쳐서, ①정상 해제에도 **매번** 경고가 떴고(want=undefined vs 카탈로그 기본은
  //  항상 다르다 = 배경소음) ②정작 프로젝트가 덮은 진짜 경우엔 "…이거나 …이거나" 라고
  //  구분 못 하는 척했다. 구분할 수 있는데 안 하고 있었다(적대 검토 F2).
  const stillOverridden = loadModelReasoning(cwd).get(key);

  const notes: string[] = [];
  if (!keys.includes(key)) {
    notes.push(
      `⚠️ '${key}' 는 카탈로그·프로파일 어디에도 없는 이름입니다 — 오타라면 그 모델을 쓸 때 백엔드가 400 을 냅니다.`,
    );
  }
  // ★프로젝트 층이 이기는 경우 — 쓰긴 썼는데 효과가 없다. 조용히 넘기면 안 된다.
  if (stillOverridden !== undefined && stillOverridden !== want) {
    notes.push(
      want === undefined
        ? `⚠️ 해제했지만 유효값은 여전히 '${after ?? "(없음)"}' 입니다 — 프로젝트 설정(${path.join(cwd, ".tiguclaw/settings.json")})이 같은 키를 들고 있습니다. 거기서 지워야 실제로 풀립니다.`
        : `⚠️ 홈 설정에 '${want}' 를 썼지만 실제 유효값은 '${after ?? "(없음)"}' 입니다 — 프로젝트 설정(${path.join(cwd, ".tiguclaw/settings.json")})이 같은 키로 덮고 있습니다. 그쪽을 고쳐야 합니다.`,
    );
  }

  // ★머리말은 **실제로 된 것**만 말한다. 종전엔 해제 시 무조건 "이제 카탈로그 기본을
  //  따릅니다" 라고 했는데, 프로젝트 층이 덮고 있으면 그건 거짓이었다 — 모델은 머리말을
  //  요약해 "해제했습니다" 라고 보고하고 사용자는 다음 턴에도 옛 강도로 돌게 된다.
  const head =
    want === undefined
      ? `${key} 추론 강도 **해제** (${before ?? "(없음)"} → ${after ?? "(없음)"}` +
        (stillOverridden !== undefined
          ? " · ★프로젝트 설정이 덮고 있어 아직 안 풀렸습니다)"
          : after === undefined
            ? " · 이제 백엔드 기본을 따릅니다)"
            : " · 이제 카탈로그 기본을 따릅니다)")
      : `${key} 추론 강도 **${want}** (이전: ${before ?? "(없음)"})`;
  return {
    ok: true,
    text: [head, "다음 턴부터 반영됩니다(재시작 불요).", ...notes].join("\n"),
  };
};

// ─── model_profile (2026-12-03, 설계 `docs/decisions/2026-12-03-model-profile-tool.md`) ─────────────────────────────────
//
// ★대화 좌표는 **인자로 받지 않는다** — 라우터가 이번 턴의 모델 선택을 읽은 그 키(`RegionASdkInput.modelSelection`)를 어댑터가
//  서버 생성 때 넘긴다. 없으면(전용 스케줄·감시·엔드포인트) 대화 선택은 무변경 거절.
// ★설정 기준 폴더는 **데몬 cwd** — 대화 선택·기본 프로필·프로필 목록을 읽는 소비자(라우터·대시보드·`/model`)가 전부 `process.cwd()` 병합본을 본다.
//  서버 생성 `cwd`(추론 강도 도구용 — 어댑터마다 다르다)는 여기서 쓰지 않는다.
// ★판정은 순수 함수로(`planPoolReplace`·`resolveReplaceTarget`) — 실행으로 검사한다.

/**
 * 원본 풀 원소의 spec — **런타임이 읽는 규칙 그대로**(`settings.ts` `validateProfile`): 문자열이거나 `model` 이 **문자열**인 객체(trim).
 * 그 밖(배열 `model`·숫자·빈 값)은 런타임이 건너뛰는 원소라 "" — 교체 대상·중복 판정에 넣지 않는다(구현 R1-2).
 */
export const rawPoolSpec = (x: unknown): string =>
  typeof x === "string"
    ? x.trim()
    : x !== null && typeof x === "object" && !Array.isArray(x) && typeof (x as Record<string, unknown>).model === "string"
      ? ((x as Record<string, unknown>).model as string).trim()
      : "";

/** 모델 동일성 — 런타임 파서(`parseModelSpec`)처럼 provider·model 을 각각 trim 한 `provider:model`. `:` 가 없으면 trim 만. */
export const canonSpec = (s: string): string => {
  const t = s.trim();
  const i = t.indexOf(":");
  return i < 0 ? t : `${t.slice(0, i).trim()}:${t.slice(i + 1).trim()}`;
};

export type PoolPlan = { index: number; fromSpec: string; expected: string; dropped: string[] };
export type PoolPlanRefusal = { reason: "ambiguous" | "not-found" | "same" | "duplicate"; candidates?: string[] };

/**
 * **풀에서 바꿀 한 자리 — 판정 한 곳.** 계획 때와 쓰기 직전(다시 읽은 원본)에 **같은 입력(사용자가 준 `from` 그대로)** 으로 부른다.
 * `from` 은 그 풀의 원소들 안에서만 푼다(`resolveModelKey` 규칙 — 정확 → 모델명 완전일치 → 부분일치). 맞는 원소가 정확히 하나이고
 * `toSpec` 이 그 풀에 없을 때만 자리를 돌려준다. `dropped` = 그 원소의 부속 설정(옮기지 않는다 — 옛 모델에 붙은 값).
 */
export const planPoolReplace = (rawPool: readonly unknown[], from: string, toSpec: string): PoolPlan | PoolPlanRefusal => {
  const specs = rawPool.map((x) => { const s = rawPoolSpec(x); return s === "" ? "" : canonSpec(s); });
  toSpec = canonSpec(toSpec);
  const r = resolveModelKey(from.includes(":") ? canonSpec(from) : from, [...new Set(specs.filter((s) => s.includes(":")))]);
  if (r.kind === "ambiguous") return { reason: "ambiguous", candidates: r.candidates };
  if (r.kind === "unknown") return { reason: "not-found" };
  const at = specs.flatMap((s, i) => (s === r.key ? [i] : []));
  if (at.length === 0) return { reason: "not-found" };
  if (at.length > 1) return { reason: "ambiguous", candidates: at.map((i) => `${String(i + 1)}번째 ${r.key}`) };
  if (r.key === toSpec) return { reason: "same" };
  if (specs.includes(toSpec)) return { reason: "duplicate" };
  const el = rawPool[at[0]!];
  const dropped =
    el !== null && typeof el === "object" && !Array.isArray(el)
      ? Object.entries(el as Record<string, unknown>).filter(([k]) => k !== "model").map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      : [];
  return { index: at[0]!, fromSpec: r.key, expected: JSON.stringify(el), dropped };
};

/**
 * **쓰기 직전 재판정** — `replaceProfilePoolModel` 에 넘기는 판정. 다시 읽은 원본에 **같은 입력(원래 `from`)** 으로 `planPoolReplace` 를 처음부터
 * 돌려, 계획과 같은 자리·같은 `fromSpec`·전체가 같은 원소일 때만 그 자리를 돌려준다(아니면 `conflict` 또는 새 판정의 거절 사유).
 */
export const samePlanPick =
  (plan: PoolPlan, from: string, toSpec: string) =>
  (rawPool: readonly unknown[]): { index: number } | { reason: PoolPlanRefusal["reason"] | "conflict" } => {
    const again = planPoolReplace(rawPool, from, toSpec);
    if ("reason" in again) return { reason: again.reason };
    return again.index === plan.index && again.fromSpec === plan.fromSpec && again.expected === plan.expected
      ? { index: again.index }
      : { reason: "conflict" };
  };

/** 교체할 새 모델 — **카탈로그만** 근거로 풀고, 지금 설치에서 런타임이 풀 수 있어야(`parseModelSpec`) 한다. */
export const resolveReplaceTarget = (
  to: string,
  catalog: readonly string[],
  parses: (key: string) => boolean,
): { key: string } | { reason: "empty-catalog" | "unknown" | "ambiguous" | "unparsable"; candidates?: string[] } => {
  if (catalog.length === 0) return { reason: "empty-catalog" };
  const r = resolveModelKey(to, [...catalog]);
  if (r.kind === "ambiguous") return { reason: "ambiguous", candidates: r.candidates };
  if (r.kind === "unknown" || !catalog.includes(r.key)) return { reason: "unknown" };
  if (!parses(r.key)) return { reason: "unparsable" };
  return { key: r.key };
};

/** 그 층들 중 하나에 그 프로필이 **자기 키로** 있나 — 원본 층 객체(`JSON.parse` 결과)는 일반 객체라 자기 키로만 본다(유효성과 무관 — 보수적 판정용). */
const hasProfileKey = (
  layers: ReadonlyArray<{ settings: { models?: { profiles?: unknown } } }>,
  name: string,
  entries: (container: unknown) => Array<[string, unknown]>,
): boolean =>
  // 병합기와 같은 순회(`settings.profileEntries`) — 배열·비열거 키·상속 속성이 병합과 같은 답(구현 R2-2·R3-2).
  layers.some((l) => entries(l.settings.models?.profiles).some(([n]) => n === name));

type ModelSelectionCoord = { channel: string; sessionId: string };
const PROFILE_ACTIONS = ["status", "list", "show", "select", "use_model", "set_default", "replace_model"] as const;
/** 결과 머리 — **사용**(이 대화의 선택만)과 **설정 편집**(공용 설정만)을 가른다(2026-12-04 정태님 정정 · 설계 §8). */
const USE_HEAD = "[이 대화 사용]";
const EDIT_HEAD = "[설정 편집]";
const NO_RETRO = "실행 중인 작업(매니저·서브에이전트)에는 소급 적용을 보장하지 않습니다 — 다음 턴·새 작업부터.";

const runModelProfile = async (
  args: { action?: (typeof PROFILE_ACTIONS)[number]; profile?: string; from?: string; to?: string },
  sel: ModelSelectionCoord | undefined,
): Promise<{ ok: boolean; text: string }> => {
  // 지연 로드 — 이 서버는 매 턴 만들어지고, 아래 둘은 런타임 본체(어댑터 포함)를 끌어온다(순환·부팅 경로 회피).
  const msel = await import("../../session-model-selection.js");
  const rt = await import("../index.js");
  const settings = await import("../../settings.js");
  const { resolveModelProfiles } = await import("../builtin-profiles.js");
  const store = await import("../../../store/sessions.js");
  const cwd = process.cwd();
  const specText = (s: { adapter: string; model: string; provider?: string; reasoning?: string; speed?: string }): string =>
    `${rt.specLabel(s as Parameters<typeof rt.specLabel>[0])}${s.reasoning === undefined ? "" : ` [${s.reasoning}]`}${s.speed === undefined ? "" : ` [${s.speed}]`}`;
  const poolLine = (specs: ReadonlyArray<Parameters<typeof specText>[0]>): string => (specs.length === 0 ? "(없음)" : specs.map(specText).join(" → "));
  const noCoord = "이 실행은 대화별 모델 선택을 쓰지 않습니다(사람의 대화 턴이 아님 — 전용 스케줄·감시·엔드포인트 등). 아무것도 바꾸지 않았습니다.";
  const status = (s: ModelSelectionCoord): string => {
    const st = msel.sessionModelState(s.channel, s.sessionId);
    // 관측(기록)은 설정과 다른 줄로 — 턴이 끝날 때 `threads.model` 에 남는 값이라 이번 턴은 아직 없다(지난 턴까지).
    const observed = store.getSession(s.channel, s.sessionId)?.model ?? null;
    const from =
      st.source === "raw" ? "직접 지정(raw)"
        : st.source === "profile" ? `대화 프로필 ${st.appliedProfile ?? ""}`
          : st.base.source === "profile" ? `기본 프로필 ${st.base.profile ?? ""}`
            : st.base.profileUnresolved !== undefined ? `빌트인 자동 조립(기본 프로필 '${st.base.profileUnresolved}' 이 풀리지 않음)` : "빌트인 자동 조립";
    return [
      "이 대화의 모델 선택 — **설정 기준**(실제로 응답한 모델이 아닙니다 · 폴백·쿨다운으로 다른 모델이 응답할 수 있음)",
      `- 대화 프로필: ${st.profileName ?? "상속(기본 프로필을 따름)"}`,
      `- 직접 지정(raw): ${st.raw ?? "없음"}`,
      `- 적용 출처: ${from}`,
      `- 설정 후보(앞에서부터 시도): ${poolLine(st.candidates)}`,
      ...(observed !== null ? [`- 마지막 기록 모델(지난 턴까지의 응답 기록 · 분기한 대화는 부모 기록일 수 있음): ${observed}`] : []),
      ...(st.invalidRaw ? ["- 주의: 저장된 직접 지정이 풀리지 않아 쓰이지 않습니다."] : []),
      ...(st.profileUnavailable ? ["- 주의: 저장된 대화 프로필이 풀리지 않아 기본을 씁니다."] : []),
    ].join("\n");
  };
  const resolvedNow = () => resolveModelProfiles(cwd);
  const available = (): string => Object.keys(resolvedNow().profiles).join(", ") || "(없음)";
  /**
   * **홈 풀 쓰기 가능 판정 — 한 곳**(설계 §8-3). `replace_model` 과 대상 조회(`status`+`to`)가 같이 쓴다.
   * 빌트인 자동 조립 · 프로젝트 층의 같은 이름(홈 쓰기 무효) · 홈 부재면 거절 사유, 아니면 홈 원본 풀.
   */
  const homePoolOf = (name: string): { pool: readonly unknown[] } | { refusal: string } => {
    if (resolvedNow().builtin || resolvedNow().profiles[name]?.auto === true) return { refusal: "빌트인 자동 조립입니다(설정 파일에 없는 프로필) — 풀을 쓰면 자동 조립이 꺼지므로 바꾸지 않습니다" };
    const layers = settings.loadSettingsLayersWithSource(cwd);
    // 프로젝트 층에 같은 이름이 있으면(홈과 다른 파일 · 유효성과 무관 — 보수적) 홈 쓰기는 효과가 없을 수 있다.
    if (hasProfileKey(settings.projectLayersOverHome(cwd), name, settings.profileEntries)) return { refusal: `프로젝트 설정에 같은 이름의 '${name}' 프로필이 있어 홈에 써도 효과가 없습니다` };
    if (!hasProfileKey(layers.filter((l) => l.scope === "home"), name, settings.profileEntries)) return { refusal: `'${name}' 프로필이 홈 설정에 없습니다(있는 프로필: ${available()})` };
    const homeLayer = layers.find((l) => l.scope === "home");
    const homeEntry = settings.profileEntries(homeLayer?.settings.models?.profiles).find(([n]) => n === name)?.[1] as { pool?: unknown } | undefined;
    const homePool = (homeEntry !== null && typeof homeEntry === "object" ? homeEntry.pool : undefined) ?? [];
    return { pool: Array.isArray(homePool) ? homePool : [] };
  };
  const refuse = (p: PoolPlanRefusal, name: string, from: string, toKey: string): string =>
    p.reason === "same" ? `이미 ${toKey} 입니다 — 바꿀 것이 없습니다`
      : p.reason === "duplicate" ? `${toKey} 가 이미 '${name}' 풀에 있어 중복이 됩니다(순서 변경은 지원하지 않음)`
        : p.reason === "ambiguous" ? `'${from}' 이 '${name}' 풀의 여러 항목에 맞습니다: ${(p.candidates ?? []).join(", ")}`
          : `'${from}' 에 맞는 항목이 '${name}' 풀에 없습니다`;
  /** 새 모델 이름 — **카탈로그 근거 + 런타임 파싱**(`replace_model`·`use_model`·대상 조회가 같은 판정). */
  const resolveTo = (toIn: string): { key: string } | { refusal: string } => {
    const target = resolveReplaceTarget(toIn, catalogModelKeys(), (k) => rt.parseModelSpec(k, cwd) !== null);
    if (!("reason" in target)) return target;
    return {
      refusal: {
        "empty-catalog": "모델 카탈로그가 비어 있어(조회 전·미인증) 지원 여부를 확인할 수 없습니다 — 이 대화만이면 사용자가 `/model provider:model` 로, 프로필이면 settings.json 을 직접 고치는 길이 남아 있습니다",
        unknown: `'${toIn}' 은 카탈로그에 없는 모델입니다`,
        ambiguous: `'${toIn}' 이 여러 모델에 맞습니다: ${(target.candidates ?? []).join(", ")}`,
        unparsable: `'${toIn}' 의 provider 를 이 설치가 풀 수 없습니다(설정에서 빠진 provider)`,
      }[target.reason],
    };
  };
  /**
   * 직접 지정(raw)으로 저장했을 때 **정확히 같은 한 모델로 다시 읽히는가** — 저장은 콤마 목록 형식이라(`/model` 풀) 이름에 쉼표가 든 모델은
   * 다음 턴에 다른 모델로 읽힌다(구현 R1-3). 읽히면 그 spec, 아니면 null.
   */
  const asRawSpec = (key: string): ReturnType<typeof rt.parseModelSpec> => {
    const spec = rt.parseModelSpec(key, cwd);
    if (spec === null) return null;
    const label = rt.specLabel(spec);
    const back = rt.parseModelSpecList(label, cwd);
    return back.length === 1 && rt.specLabel(back[0]!) === label ? spec : null;
  };
  const rawRefusal = (key: string): string => `'${key}' 는 직접 지정으로 저장하면 같은 모델로 다시 읽히지 않습니다(이름의 쉼표 등) — 직접 지정할 수 없습니다`;
  /**
   * **«이 모델로 바꾸려면» — 실제로 가능한 대상만, 사용/설정을 갈라서(읽기 전용)** (설계 §8-3).
   * 각 후보의 판정은 그 쓰기 갈래가 실제로 쓰는 함수 그대로다(`resolveTo`·`homePoolOf`·`planPoolReplace`) — 여기서 «가능» 이면 그 인자로 실행해도 같은 판정.
   */
  const changeOptions = (s: ModelSelectionCoord, toIn: string): string => {
    try {
      readSettingsRootForWrite(getPaths().settings);
    } catch (e) {
      return `'${toIn}' 로 바꿀 대상: 없음 — ${e instanceof Error ? e.message : String(e)} (모든 쓰기 갈래가 거절됩니다). 아무것도 바꾸지 않았습니다.`;
    }
    const st = msel.sessionModelState(s.channel, s.sessionId);
    const t = resolveTo(toIn);
    const label = (x: Parameters<typeof rt.specLabel>[0] | undefined): string => (x === undefined ? "" : rt.specLabel(x));
    // 기존 프로필 사용은 카탈로그 근거가 필요 없다 — 카탈로그로 못 풀면 프로필들의 첫 후보 안에서 이름을 푼다(정확 지정은 그대로).
    const listed = msel.listSessionModelProfiles().profiles;
    // 그 프로필 자신의 첫 후보(런타임이 푸는 풀 그대로). 실제 `select` 의 별칭 정규화는 아래에서 따로 본다.
    const firstOf = (name: string): string => label(rt.resolveSessionProfilePool(name, cwd)[0]);
    const key = "key" in t ? t.key : (() => {
      if (toIn.includes(":")) return canonSpec(toIn);
      const r = resolveModelKey(toIn, [...new Set(listed.map((p) => firstOf(p.name)).filter((k) => k !== ""))]);
      return r.kind === "key" ? r.key : "";
    })();
    const use: string[] = [];
    for (const p of listed) {
      if (key === "" || firstOf(p.name) !== key) continue;
      // 실제 `select` 와 같은 정규화(이름 trim → 상속 별칭) — 그 인자로 실행했을 때 **이 프로필 자신**이 선택될 때만 후보(구현 R1-2).
      const argName = p.name.trim();
      const norm = msel.normalizeSessionModelProfile(argName);
      if (argName !== p.name || (norm === null && !p.isDefault)) { use.push(`- 기존 프로필 사용(${p.name}): 불가 — 이 이름으로는 이 프로필이 선택되지 않습니다(상속 별칭이거나 앞뒤 공백)`); continue; }
      if (norm === st.profileName && st.raw === null) continue; // 이미 이것을 쓰고 있다
      use.push(`- 기존 프로필 사용: \`select profile=${p.name}\`${norm === null ? "(기본 — 상속으로 저장)" : ""}${st.raw !== null ? " · 직접 지정 해제" : ""}`);
    }
    use.push("refusal" in t ? `- 모델 직접 지정: 불가 — ${t.refusal}`
      : asRawSpec(t.key) === null ? `- 모델 직접 지정: 불가 — ${rawRefusal(t.key)}`
      : st.raw === t.key ? `- 모델 직접 지정: 해당 없음 — 이미 ${t.key} 로 직접 지정돼 있습니다`
        : `- 모델 직접 지정: \`use_model to=${t.key}\` — 이 대화만 ${t.key}`);
    // 이 대화가 지금 따르는 프로필 — `sessionModelState` 의 판정 그대로(대화 프로필 또는 상속한 기본 · 직접 지정·빌트인이면 없음).
    const following = st.source === "profile" ? st.appliedProfile : st.source === "default" && st.base.source === "profile" ? (st.base.profile ?? null) : null;
    let edit: string;
    if (following === null) {
      edit = st.source === "raw" ? "- 프로필 항목 교체: 해당 없음 — 이 대화는 직접 지정으로 돌아 프로필을 고쳐도 이 대화에는 영향이 없습니다" : "- 프로필 항목 교체: 불가 — 이 대화가 따르는 사용자 프로필이 없습니다(빌트인 자동 조립)";
    } else if ("refusal" in t) {
      edit = `- 프로필 항목 교체(${following}): 불가 — ${t.refusal}`;
    } else {
      const from = label(st.candidates[0]);
      const hp = homePoolOf(following);
      const plan = "refusal" in hp ? hp.refusal : planPoolReplace(hp.pool, from, t.key);
      edit = typeof plan === "string" ? `- 프로필 항목 교체(${following}): 불가 — ${plan}`
        : "reason" in plan
          ? plan.reason === "same" ? `- 프로필 항목 교체: 해당 없음 — ${t.key} 는 이미 ${following} 의 첫 후보입니다` : `- 프로필 항목 교체(${following}): 불가 — ${refuse(plan, following, from, t.key)}`
          : `- 프로필 항목 교체: \`replace_model profile=${following} from=${plan.fromSpec} to=${t.key}\` — ${following} 의 ${String(plan.index + 1)}번째 한 항목${st.source === "default" ? " · 기본 프로필이라 상속하는 대화도 따름" : ""}`;
    }
    return [
      `${key === "" ? `'${toIn}'` : key} 로 바꿀 수 있는 대상 — 조회만 했고 아무것도 바꾸지 않았습니다(사용자가 고른 것만 실행):`,
      `${USE_HEAD} 이 대화의 선택만 바뀝니다 — 프로필은 이름 참조(그 프로필 풀의 이후 편집을 따름) · 직접 지정은 프로필보다 우선 · 공용 설정은 그대로`,
      ...use,
      `${EDIT_HEAD} 공용 설정이 바뀝니다 — 어느 대화의 선택값도 바뀌지 않고, 그 프로필을 따르는(직접 지정 없는) 대화와 이후 그 프로필을 해석하는 작업에 반영`,
      edit,
      NO_RETRO,
    ].join("\n");
  };
  // action 생략 = 조회. `to` 만 주면 «그 모델로 바꿀 수 있는 대상» 조회(읽기 전용) — profile·from 이 끼면 쓰기를 인자 모양으로 추정하지 않고 거절한다.
  const writeArgs = args.profile !== undefined || args.from !== undefined;
  const action = args.action ?? (writeArgs ? undefined : "status");
  if (action === undefined) {
    return { ok: false, text: "무엇을 할지 `action` 을 지정하세요(show·select·use_model·set_default·replace_model) — 인자 모양으로 쓰기를 추정하지 않습니다. 아무것도 바꾸지 않았습니다." };
  }
  if (action === "status") {
    if (sel === undefined) return { ok: false, text: noCoord };
    return { ok: true, text: args.to === undefined || args.to.trim() === "" ? status(sel) : `${status(sel)}\n${changeOptions(sel, args.to)}` };
  }
  if (action === "list") {
    const { profiles, builtin } = msel.listSessionModelProfiles();
    return {
      ok: true,
      text: [
        `프로필 ${String(profiles.length)}개${builtin ? " — 빌트인 자동 조립(설정 파일에 프로필 없음)" : ""}:`,
        ...profiles.map((p) => `- ${p.name}${p.isDefault ? " (기본)" : ""}: ${p.pool.map((e) => e.spec).join(" → ")}${p.fallback !== undefined ? ` · 다음 ${p.fallback}` : ""}`),
      ].join("\n"),
    };
  }
  // 쓰기 갈래는 **그 동작의 인자만** 받는다 — 프로필 사용(select profile)과 모델 직접 지정(use_model to)처럼 대상이 다른 인자가 섞이면 하나를 버리고 쓰지 않는다(구현 R1-1).
  const WRITE_ARGS = { select: ["profile"], use_model: ["to"], set_default: ["profile"], replace_model: ["profile", "from", "to"] } as const;
  if (action in WRITE_ARGS) {
    const allowed: readonly string[] = WRITE_ARGS[action as keyof typeof WRITE_ARGS];
    const extra = (["profile", "from", "to"] as const).filter((k) => args[k] !== undefined && !allowed.includes(k));
    if (extra.length > 0) return { ok: false, text: `\`${action}\` 에는 ${extra.join("·")} 를 쓰지 않습니다 — 대상이 섞여 아무것도 바꾸지 않았습니다(이 대화 프로필 사용 = select profile · 모델 직접 지정 = use_model to · 설정 편집 = set_default / replace_model).` };
    // 쓰기 갈래는 **깨진 홈 settings.json 이면 아무것도 쓰지 않는다** — 조회 로더는 깨진 파일을 «없음» 으로 보아 프로필·provider 가 비어 보이고,
    //  그 상태의 별칭·이름 해석이 대화 선택(DB)까지 바꿀 수 있다(구현 R1-5). 부재(새 설치)는 정상 — `{}`.
    try {
      readSettingsRootForWrite(getPaths().settings);
    } catch (e) {
      return { ok: false, text: `${e instanceof Error ? e.message : String(e)}\n아무것도 바꾸지 않았습니다.` };
    }
  }
  if (action === "use_model") {
    // 이 대화 사용 — 모델 직접 지정(`/model provider:model` 과 같은 저장). 설정 파일은 건드리지 않는다.
    if (sel === undefined) return { ok: false, text: noCoord };
    const toIn = args.to;
    if (toIn === undefined || toIn.trim() === "") return { ok: false, text: "`use_model` 에는 `to` 가 필요합니다. 아무것도 바꾸지 않았습니다." };
    const t = resolveTo(toIn);
    if ("refusal" in t) return { ok: false, text: `${t.refusal}. 아무것도 바꾸지 않았습니다.` };
    const spec = asRawSpec(t.key);
    if (spec === null) return { ok: false, text: `${rawRefusal(t.key)}. 아무것도 바꾸지 않았습니다.` };
    if (store.getSessionModelOverride(sel.channel, sel.sessionId) === t.key) return { ok: true, text: `이미 이 대화에 ${t.key} 가 직접 지정돼 있습니다 — 바꿀 것이 없습니다.` };
    msel.applySessionModelOverride(sel.channel, sel.sessionId, [spec], "tool");
    return { ok: true, text: `${USE_HEAD} 이 대화에 ${t.key} 를 직접 지정했습니다 — 다음 턴부터. 대화 프로필 선택값은 남지만 직접 지정이 우선합니다(해제: select). 공용 모델·프로필·기본 설정은 그대로입니다.\n${status(sel)}` };
  }
  // 대시보드 핸들러와 같은 이름 정규화(trim) — 누락(undefined)과 명시한 "" 는 구별한다(구현 R1-4).
  const name = args.profile?.trim();
  if (name === undefined) return { ok: false, text: `\`${action}\` 에는 \`profile\` 이 필요합니다. 아무것도 바꾸지 않았습니다.` };
  const resolved = resolvedNow();
  if (action === "show") {
    const p = resolved.profiles[name];
    if (p === undefined) return { ok: false, text: `'${name}' 프로필이 없습니다. 있는 프로필: ${available()}` };
    // 출처 = 병합에서 **채택된** 층(무효 항목은 채택되지 않는다 · 홈과 같은 파일은 홈 — 구현 R1-1·R1-3).
    const origin = resolved.builtin || resolved.profiles[name]?.auto === true ? "빌트인 자동 조립" : settings.profileOrigin(name, cwd) === "project" ? "프로젝트 설정(홈보다 우선)" : "홈 설정";
    return {
      ok: true,
      text: [
        `프로필 ${name} — ${origin}${name === msel.listSessionModelProfiles().profiles.find((x) => x.isDefault)?.name ? " · 기본" : ""}`,
        ...(p.description !== undefined ? [`- 설명: ${p.description}`] : []),
        ...p.pool.map((e, i) => `- ${String(i + 1)}. ${e.spec}${e.reasoning !== undefined ? ` [reasoning=${e.reasoning}]` : ""}${e.speed !== undefined ? ` [speed=${e.speed}]` : ""}`),
        ...(p.fallback !== undefined ? [`- 다음(fallback): ${p.fallback}`] : []),
      ].join("\n"),
    };
  }
  if (action === "select") {
    // 이 대화 사용 — 프로필 **이름**을 참조로 저장(첫 모델 고정·복사 아님). 설정 파일은 건드리지 않는다.
    if (sel === undefined) return { ok: false, text: noCoord };
    try {
      msel.applySessionModelProfile(sel.channel, sel.sessionId, name, "tool");
    } catch (e) {
      if (e instanceof msel.UnknownSessionModelProfile) return { ok: false, text: `'${name}' 프로필이 없습니다 — 아무것도 바꾸지 않았습니다. 있는 프로필: ${available()}` };
      throw e;
    }
    return { ok: true, text: `${USE_HEAD} 이 대화가 쓰는 프로필을 바꿨습니다(이름 참조 — 그 프로필의 후보를 따름 · 직접 지정은 해제) — 다음 턴부터. 공용 모델·프로필·기본 설정은 그대로입니다.\n${status(sel)}` };
  }
  if (action === "set_default") {
    const r = msel.applyDefaultModelProfile(name);
    if (!r.ok) {
      return {
        ok: false,
        text: r.reason === "unknown"
          ? `'${name}' 프로필이 없습니다 — 아무것도 바꾸지 않았습니다. 있는 프로필: ${available()}`
          : `프로젝트 설정(${r.path})의 models.default 가 홈 설정을 덮어 바꿔도 효과가 없습니다 — 아무것도 바꾸지 않았습니다. 그쪽에서 바꿔야 합니다.`,
      };
    }
    const base = rt.describeBasePool(cwd);
    return { ok: true, text: `${EDIT_HEAD} 기본 프로필을 ${name} 로 바꿨습니다 — 어느 대화의 선택값도 바꾸지 않았습니다(상속하는 대화는 다음 턴부터 따름). 기본 후보: ${poolLine(base.specs)}\n${NO_RETRO}` };
  }
  // replace_model — 설정 편집(홈 풀 한 자리). 대화 선택(DB)은 건드리지 않는다.
  const from = args.from;
  const toIn = args.to;
  if (from === undefined || from.trim() === "" || toIn === undefined || toIn.trim() === "") {
    return { ok: false, text: "`replace_model` 에는 `profile`·`from`·`to` 가 모두 필요합니다. 아무것도 바꾸지 않았습니다." };
  }
  const hp = homePoolOf(name);
  if ("refusal" in hp) return { ok: false, text: `${hp.refusal} — 아무것도 바꾸지 않았습니다.` };
  const target = resolveTo(toIn);
  if ("refusal" in target) return { ok: false, text: `${target.refusal}. 아무것도 바꾸지 않았습니다.` };
  const plan = planPoolReplace(hp.pool, from, target.key);
  if ("reason" in plan) return { ok: plan.reason === "same", text: `${refuse(plan, name, from, target.key)}${plan.reason === "same" ? "." : " — 아무것도 바꾸지 않았습니다."}` };
  const w = settings.replaceProfilePoolModel(name, samePlanPick(plan, from, target.key), target.key);
  if (!w.ok) {
    return {
      ok: false,
      text: w.reason === "missing" ? `'${name}' 프로필이 홈 설정에 없습니다 — 아무것도 바꾸지 않았습니다.`
        : w.reason === "conflict" ? "판정과 쓰기 사이에 설정 파일이 바뀌었습니다 — 아무것도 바꾸지 않았습니다. 다시 확인하세요."
          : `쓰기 직전 다시 보니: ${refuse({ reason: w.reason as PoolPlanRefusal["reason"] }, name, from, target.key)} — 아무것도 바꾸지 않았습니다.`,
    };
  }
  const now = settings.loadModelProfiles(cwd)[name];
  return {
    ok: true,
    text: [
      `${EDIT_HEAD} '${name}' 의 ${String(plan.index + 1)}번째 ${plan.fromSpec} → ${target.key} 로 바꿨습니다 — 순서·다른 항목·fallback 은 그대로. 어느 대화의 선택값도 바꾸지 않았습니다(${name} 를 쓰는 대화는 다음 턴부터 따름).`,
      ...(plan.dropped.length > 0 ? [`옮기지 않은 설정(옛 모델에 붙은 값): ${plan.dropped.join(", ")} — 필요하면 set_model_reasoning(profile=…) 으로 다시.`] : []),
      `지금 풀: ${now === undefined ? "(읽기 실패)" : now.pool.map((e) => e.spec).join(" → ")}`,
      NO_RETRO,
    ].join("\n"),
  };
};

export const createModelSettingsMcpServer = (
  cwd: string,
  /** 이 턴의 모델 선택을 라우터가 읽은 대화 좌표(`RegionASdkInput.modelSelection`) — 없으면 대화 선택은 무변경 거절. */
  modelSelection?: ModelSelectionCoord,
): McpSdkServerConfigWithInstance =>
  coreMcpServer({
    name: "model-settings",
    version: "1.0.0",
    tools: onDemand([
      tool(
        "model_profile",
        "모델 사용·설정의 한 진입점. 조회: 인자 없음 = 이 대화의 모델 선택(설정 기준 — 실제 응답 아님)·최근 응답 기록 · to 만 = 그 모델로 바꿀 수 있는 대상(무변경) · list · show(profile). " +
          "이 대화 사용(공용 설정 불변): select(이 대화가 profile 을 사용 — default 나 \"\" 는 상속) · use_model(이 대화에 to 를 직접 지정). " +
          "설정 편집(대화 선택 불변): set_default(기본 프로필) · replace_model(profile 풀의 from 한 항목을 to 로). " +
          "동작과 대상이 명확하면 되묻지 말고 수행. 모호하면 바꾸지 말고 to 조회 결과의 대상 중 맥락상 맞는 것만 물으세요. 추론 강도는 set_model_reasoning.",
        {
          action: z.enum(PROFILE_ACTIONS).optional(),
          profile: z.string().optional(),
          from: z.string().optional().describe("replace_model — 바꿀 항목(provider:model 또는 짧은 이름)"),
          to: z.string().optional().describe("새 모델(provider:model 또는 짧은 이름) — use_model·replace_model, action 없이 주면 대상 조회"),
        },
        async (args) => {
          try {
            const r = await runModelProfile(args, modelSelection);
            return r.ok ? okText(r.text) : errText(r.text);
          } catch (e) {
            return errText(e instanceof Error ? e.message : String(e));
          }
        },
      ),
      tool(
        "set_model_reasoning",
        "이 도구는 추론 강도만 설정합니다 — 모델 선택·변경은 `model_profile` 로 이 대화와 등록된 프로필을 먼저 확인하고, 대상이 여전히 불분명할 때만 물으세요. 추론 강도(reasoning effort)는 홈 settings.json의 `models.reasoning`에 저장합니다. " +
          "model 은 `provider:model`(예: codex:gpt-5.6-sol) 이 정확하지만, 짧은 이름도 풀어줍니다(예: 'sol' → codex:gpt-5.6-sol). " +
          "여럿에 맞으면 후보를 돌려주니 그때 정확히 지정하세요. " +
          "**effort 를 비우면 해제**(그 모델의 설계 기본값으로 복귀)입니다. " +
          "값은 벤더 등급 문자열 그대로 넘깁니다(codex: low·medium·high·xhigh·max 등 모델마다 다름 / anthropic: low·medium·high·xhigh·max) — " +
          "우리는 검증하지 않으니 지원 안 하는 값이면 그 모델을 쓸 때 백엔드가 400 을 냅니다. " +
          "저장 즉시 다음 턴부터 반영됩니다(재시작 불요). " +
          "★강도를 올리면 출력·비용·지연이 함께 오릅니다(실측: sol 을 설계 기본 low 로 명시했더니 출력 −37%) — 사용자가 요청한 게 아니면 올리기 전에 확인하세요.",
        {
          model: z
            .string()
            .min(1)
            .describe("provider:model 또는 짧은 이름(sol, terra, opus …)"),
          effort: z
            .string()
            .optional()
            .describe("강도 문자열. 비우거나 생략하면 **해제**(기본값 복귀)"),
          profile: z
            .string()
            .optional()
            .describe(
              "모델 프로파일 이름(high·mid·low 등). 주면 **그 프로파일에서만** 바뀝니다" +
                "(models.profiles.<name>.pool 원소). 생략하면 전역(models.reasoning) — " +
                "그 모델을 쓰는 **모든** 프로파일이 함께 바뀝니다. " +
                "사용자가 '프로파일 X 의 Y 를' 이라고 하면 반드시 이걸 주세요.",
            ),
        },
        async (args) => {
          try {
            const r = applyModelReasoning({
              model: args.model,
              ...(args.effort !== undefined ? { effort: args.effort } : {}),
              ...(args.profile !== undefined ? { profile: args.profile } : {}),
              cwd,
            });
            return r.ok ? okText(r.text) : errText(r.text);
          } catch (e) {
            return errText(e instanceof Error ? e.message : String(e));
          }
        },
      ),
      /**
       * 화면 설정 — 테마(`themes/<이름>.css` 중 하나, 홈 settings.json 의 `theme`)와 브라우저 탭 제목(`dashboardTitle`).
       *
       * ★**같은 서버에 얹는다.** 서버를 하나 더 만들면 3어댑터 배선이 늘고 매 턴 프롬프트도
       *  그만큼 붇는다(MCP 도구 수엔 상한이 없다). 이 서버의 규약은 *"범용 settings writer 를
       *  만들지 않는다"* 이지 *"도구를 하나만 둔다"* 가 아니다 — 여기 있는 것들은 전부
       *  **키 하나씩** 만진다.
       * ★**도구 하나로 조회·해제·설정을 다 한다.** `name` 을 비우면 현재값과 목록을 돌려주므로
       *  "테마 뭐 있어?" 에 별도 도구가 필요 없다(도구 수를 늘리지 않는 게 이 자리의 값이다).
       */
      tool(
        "set_appearance",
        "대시보드 화면 설정 — 테마(`name`)와 브라우저 탭 제목(`title`). 둘 다 생략: 현재값·테마 목록 조회. " +
          "테마: 홈 settings.json의 theme에 저장, `none`이면 기본 팔레트, 미설치 이름은 거절하고 목록 반환. " +
          "재시작 없이 대시보드를 다시 열거나 활성화하면 반영됩니다. " +
          "세밀한 색 수정은 `<home>/theme.css`에서 하세요. 프리셋 위에 얹혀 지정한 CSS 토큰만 덮습니다(예: `:root { --accent: #ff00aa; }`). " +
          // 생성 경로·이름 제약·홈 위치를 보존한다: 생략하면 새 테마 만들기에 도달하지 못한다.
          "새 테마는 `<home>/themes/<이름>.css`에 만들면 별도 등록 없이 목록에 뜹니다. " +
          "이름은 영숫자로 시작하고 `[A-Za-z0-9_-]`만 사용하며 최대 64자입니다. 위반하면 목록에서 제외됩니다. " +
          "홈 위치는 `<env>`의 `tiguclaw home`을 보세요. 번들 dark·light는 업데이트로 덮이므로 고치지 말고 홈에 새로 만드세요. " +
          // ★탭 제목은 테마가 아니다 — 그래서 도구 이름을 «화면 설정»(set_appearance)으로 바꿨다(2026-10-01 정태님 «타이틀도 테마라고
          //  봐야 하나?»). 도구를 하나 더 만들면 매 턴 도구 목록이 길어지므로 같은 도구 안의 다른 인자로 둔다.
          "`title`: 탭 제목(최대 60자, `none`이면 기본 제목). 새로고침하면 반영됩니다.",
        {
          name: z
            .string()
            .optional()
            .describe("고를 테마 이름. 비우면 조회, `none` 이면 해제."),
          title: z
            .string()
            .optional()
            .describe("브라우저 탭 제목. `none` 이면 기본 제목으로."),
        },
        async (args: { name?: string; title?: string }) => {
          try {
            // 지연 로드 — 이 서버는 매 턴 만들어지므로 부팅 경로에 얹지 않는다.
            const { availableThemes, readTheme } = await import("../../theme.js");
            const { setTheme } = await import("../../settings.js");
            const list = availableThemes();
            const shown = list.length === 0 ? "(설치된 테마 없음)" : list.join(", ");
            const want = args.name?.trim() ?? "";
            // ★테마부터 검증한다 — 틀린 테마로 실패를 알리면서 제목은 이미 바꿔 둔 «부분 성공 + 오류» 를 만들지 않는다(적대 검토 F5).
            if (want !== "" && want.toLowerCase() !== "none" && !list.includes(want)) {
              return errText(`'${want}' 는 설치된 테마가 아닙니다. 설치됨: ${shown}`);
            }
            // 탭 제목 — 테마와 독립이다. ★빈 값은 «변경 없음»(name 과 같은 규칙) · 해제는 `none` 만(적대 검토 F4: 안 쓰는 인자를 ""
            //  로 채워 보낸 호출이 사용자 제목을 지웠다). 제목만 바꾸러 온 호출이면(name 없음) 여기서 끝낸다.
            let titleNote = "";
            if (args.title !== undefined && args.title.trim() !== "") {
              const { setDashboardTitle } = await import("../../settings.js");
              const t = args.title.trim();
              const saved = setDashboardTitle(t.toLowerCase() === "none" ? "" : t);
              titleNote = saved === "" ? "탭 제목을 기본으로 되돌렸습니다." : `탭 제목을 **${saved}** 로 바꿨습니다.`;
              titleNote += " 대시보드를 새로고침하면 보입니다.";
              if (want === "") return okText(titleNote);
            }

            if (want === "") {
              const now = readTheme(cwd);
              const { readDashboardTitle } = await import("../../settings.js");
              const title = readDashboardTitle(cwd);
              return okText(
                `현재 테마: **${now === "" ? "(없음 — 제품 기본)" : now}**\n설치됨: ${shown}\n탭 제목: ${title === "" ? "(기본)" : title}`,
              );
            }
            const withTitle = (t: string): string => (titleNote === "" ? t : `${t}\n${titleNote}`);
            if (want.toLowerCase() === "none") {
              setTheme(undefined);
              return okText(withTitle("테마 해제 — 제품 기본 팔레트로 돌아갑니다."));
            }
            if (!setTheme(want)) {
              return errText(withTitle(`'${want}' 는 설치된 테마가 아닙니다. 설치됨: ${shown}`));
            }
            return okText(
              withTitle(`테마 **${want}** 로 바꿨습니다. 대시보드를 새로 열거나 창을 다시 활성화하면 보입니다.`),
            );
          } catch (e) {
            return errText(e instanceof Error ? e.message : String(e));
          }
        },
      ),
    ], ["set_model_reasoning", "model_profile"]),
  });
