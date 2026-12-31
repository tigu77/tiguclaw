/**
 * 영역 A 어댑터 공유 — `llm.activity` 시작 이벤트의 도구 입력(`ActivityInput`) 빌더. `_activity-output.ts` 의 입력 쪽 짝.
 *
 * 설계: `docs/decisions/2026-12-30-tool-input-expand.md`. 표시·복사 전용이다 — 실행 인자와 모델 입력은 건드리지 않는다.
 * ★가린 **뒤에** 자른다(잘린 비밀 조각은 저장·전송 단계의 가림에 안 걸린다). 가리는 종류는 그 단계와 같은 `redactSecrets` 하나다.
 */
import { redactSecrets, redactSecretsDeep } from "../../outbound-sanitize.js";
import type { ActivityInput } from "../types.js";

/** `text` 상한. 줄 수·줄 폭으로는 자르지 않는다 — 복사한 글이 중간에서 조용히 바뀌면 안 된다. */
export const INPUT_MAX_CHARS = 8000;
/** 곁 인자(`args`) 한 줄 상한 — 넘으면 «…». */
const ARGS_MAX_CHARS = 500;
/** 직렬화 상한 — 제어문자뿐인 글은 6배로 는다. 이벤트 저장 상한(`event-persist.ts` 64,000자)을 넘기면 `input` 이 통째로 버려진다. */
const JSON_MAX_CHARS = 16000;

const cut = (s: string, max: number): string => {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
};

const show = (v: unknown): string => (typeof v === "string" ? v : (JSON.stringify(v, null, 2) ?? String(v)));

/** 그 도구의 본문 인자 — 이것만 `text` 가 되어 그대로 복사된다. 없으면 모든 인자를 이름과 함께 적는다. */
const mainKeyOf = (toolName: string, input: Record<string, unknown>): string | undefined =>
  ["command", "cmd", ...(toolName === "Write" ? ["content"] : []), ...(toolName === "ExitPlanMode" ? ["plan"] : [])]
    .find((k) => typeof input[k] === "string" && input[k] !== "");

const compose = (input: Record<string, unknown>, main: string | undefined): string =>
  main !== undefined
    ? (input[main] as string)
    : Object.entries(input).map(([k, v]) => {
        const s = show(v);
        return s.includes("\n") ? `${k}:\n${s}` : `${k}: ${s}`;
      }).join("\n");

const bounded = (text: string, fullChars: number, args?: string): ActivityInput => {
  const out = cutToJsonSize(cut(text, INPUT_MAX_CHARS), JSON_MAX_CHARS);
  // ★저장·전송은 이벤트를 **JSON 글로 만든 뒤** env 값을 한 번 더 바꾼다. 줄바꿈의 `\\n` 에서 `n` 부터 우연히 비밀값과 맞으면 이벤트 전체가
  //  깨진다 — 그런 입력은 싣지 않는다(던지면 호출부가 undefined 로 받는다).
  JSON.parse(redactSecrets(JSON.stringify([out, args])));
  return {
    text: out,
    ...(args !== undefined && args !== "" ? { args } : {}),
    fullChars,
    ...(out.length < text.length ? { truncated: true as const } : {}),
  };
};

/** 직렬화 길이가 `max` 안에 들 때까지 뒤를 자른다. */
export const cutToJsonSize = (s: string, max: number): string => {
  let out = s;
  while (JSON.stringify(out).length > max) out = cut(out, Math.floor(out.length / 2));
  return out;
};

/** 도구 인자 → 가리고 묶은 입력. 인자가 없거나 만들 수 없으면 undefined(턴 무영향). */
export function buildActivityInput(
  toolName: string,
  input: Record<string, unknown> | undefined | null,
): ActivityInput | undefined {
  if (!input || typeof input !== "object") return undefined;
  try {
    const raw = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== null));
    if (Object.keys(raw).length === 0) return undefined;
    const main = mainKeyOf(toolName, raw);
    const safe = redactSecretsDeep(raw) as Record<string, unknown>;
    let args: string | undefined;
    if (main !== undefined) {
      args = redactSecrets(Object.entries(safe).filter(([k]) => k !== main)
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ")).replace(/\s+/g, " ").trim();
      if (args.length > ARGS_MAX_CHARS) args = cut(args, ARGS_MAX_CHARS - 1) + "…";
    }
    return bounded(redactSecrets(compose(safe, main)), compose(raw, main).length, args);
  } catch {
    return undefined;
  }
}

/** JSON 문자열 인자(codex/openai/외부 실행기)판. 못 풀면 원문을 가려서 싣는다. */
export function buildActivityInputFromJson(
  toolName: string,
  argsJson: string | undefined | null,
): ActivityInput | undefined {
  if (!argsJson || argsJson.trim() === "" || argsJson.trim() === "{}") return undefined;
  try {
    const parsed = JSON.parse(argsJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return buildActivityInput(toolName, parsed as Record<string, unknown>);
    }
  } catch {
    /* 부분 JSON — 아래에서 원문으로. */
  }
  try {
    return bounded(redactSecrets(argsJson), argsJson.length);
  } catch {
    return undefined;
  }
}
