/**
 * **한도(rate-limit) 판정 · 쿨다운 시간 파싱 — 단일 진실 소스** (2026-07-30).
 *
 * ★왜 리프 모듈인가: 같은 휴리스틱이 **3곳에 사본**으로 있었고(llm-runtime facade ·
 *  `src/index.ts` 사용자 안내 · `core/worker-jobs.ts` 매니저 통지) 주석엔 "진실 통일"이라
 *  적혀 있었지만 사실이 아니었다. claude 의 `You've hit your limit · resets 2:20am` 을
 *  facade 만 인식해서, 사용자에겐 원문 덤프가 나가고 매니저 통지는 **"잠시 후 다시
 *  시켜주세요"**(실제론 수 시간 계정 한도)를 냈다.
 *
 *  그래서 한 곳으로 모으는데, facade(`llm-runtime/index.ts`)에 두면
 *  `worker-jobs → llm-runtime → … → worker-registry → worker-jobs` **순환**이 생긴다.
 *  의존 0인 리프로 빼서 세 곳이 모두 여기만 import 한다(예외는 문구 카탈로그 `i18n` 하나 — 그쪽은 이 트리를 안 본다).
 */

import { translate } from "../i18n.js";

export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000; // 10분
export const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000; // 7일 상한(비정상 값 방어, 실측 다일 한도는 통과)

export const isRateLimited = (errStr: string): boolean =>
  // ★claude 문구 추가 (2026-07-30 라이브): claude SDK 는 "You've hit your limit · resets
  //  2:20am (Asia/Seoul)" 로 말한다 — 위 어느 패턴에도 안 걸려 **쿨다운이 등록되지 않았고**
  //  죽은 백엔드를 매 턴 다시 때렸다(윈도우 로그 00:39·00:40·00:43). 그 사이 codex 도 흔들려
  //  "모든 어댑터 실패"가 반복됐다.
  // ★지금 CLI 는 한도마다 이름을 붙인다 (2026-10-09 적대 검토 — 번들 CLI 2.1.280 문자열 실측):
  //  `You've hit your ${session|weekly|Opus|Sonnet|Fable} limit` · `monthly spend limit` · `team's shared budget` ·
  //  `out of usage credits`. 옛 패턴은 «hit your limit» 만 알아 이것들이 전부 한도가 아니었다 → 쿨다운 없이 매 턴 다시 때렸다.
  /usage_limit_reached|rate[-_ ]?limit|too many requests|\bquota\b|\b429\b|hit your [\w' ]{0,30}?(?:limit|budget)|usage limit|out of usage credits/i.test(
    errStr,
  );

/**
 * **구조화된 한도 신호** — 어댑터가 오류에 «언제까지 막혔나» 를 실어 보낸다 (2026-10-10 사용자: «메시지로 인식하는 거였어? 다른 좋은 방법은?»).
 * ★문구 판독(위 `isRateLimited`·아래 `parseCooldownMs`)은 업스트림이 문장을 조금만 바꿔도 놓친다 — v0.68 이 «hit your **weekly** limit»
 *  을 못 읽어 주간 한도 동안 매 턴 claude 를 다시 두드렸다. claude SDK 는 턴 중에 `rate_limit_event`(status·resetsAt epoch)를 주므로
 *  거절(`rejected`)이면 그 시각을 그대로 쓴다. 문구 판독은 신호가 없을 때(다른 어댑터·옛 SDK)의 보조로 남는다.
 */
export const RATE_LIMIT_UNTIL_KEY = "rateLimitUntilMs";
export const withRateLimitUntil = <E extends Error>(err: E, untilMs: number | undefined): E => {
  // 이미 지난 시각은 싣지 않는다 — 무관한 실패가 «한도» 로 읽혀 기본 쿨다운이 걸렸다(적대 검토 F10①).
  if (untilMs === undefined || !Number.isFinite(untilMs) || untilMs <= Date.now()) return err;
  // 인증 거부는 재로그인이 할 일이다 — 남아 있던 거절 신호로 «한도» 를 덧씌우지 않는다(적대 검토 F3 부수).
  if (isAuthRejected(err.message)) return err;
  (err as unknown as Record<string, unknown>)[RATE_LIMIT_UNTIL_KEY] = untilMs;
  // ★문장에도 싣는다 — 사용자 답(`formatRegionAError`)·매니저 통지(`failureKind`)는 문자열만 받는다. 속성만 두면 쿨다운은 «한도» 인데
  //  답은 «요청 처리 중 오류: 원문» 이 나가 한 턴에 판정이 갈렸다(적대 검토 F4). 이 꼬리는 `isRateLimited`·`parseCooldownMs` 가 읽는다.
  err.message += ` (rate limit reached — resets ${new Date(untilMs).toISOString()})`;
  return err;
};
export const rateLimitUntilOf = (e: unknown): number | undefined => {
  const v = e !== null && typeof e === "object" ? (e as Record<string, unknown>)[RATE_LIMIT_UNTIL_KEY] : undefined;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
};
/** 이 실패가 한도인가·인증 거부인가 — 쿨다운 등록과 턴 오류 기록이 **같은 판정**을 쓴다(두 곳에 적으면 갈린다). */
export const classifyCooldown = (e: unknown, detail: string): "limit" | "auth" | null => {
  if (isRateLimited(detail)) return "limit";
  // 인증 거부가 남아 있던 한도 신호보다 먼저다 — «401 + 거절 신호» 는 재로그인이 할 일이다(적대 검토 F3 부수).
  if (isAuthRejected(detail)) return "auth";
  const until = rateLimitUntilOf(e);
  return until !== undefined && until > Date.now() ? "limit" : null;
};
/** 한도 쿨다운 길이와 그 출처 — 구조화 신호가 있으면 그것(문구보다 먼저), 없으면 문구 판독, 둘 다 없으면 null(호출자가 기본값). */
export const limitCooldownMs = (e: unknown, detail: string, now: number = Date.now()): { ms: number; source: "event" | "text" } | null => {
  const until = rateLimitUntilOf(e);
  if (until !== undefined && until > now) return { ms: Math.min(until - now, MAX_COOLDOWN_MS), source: "event" };
  const parsed = parseCooldownMs(detail);
  return parsed === null ? null : { ms: parsed, source: "text" };
};

/**
 * **인증 거부 판정** (2026-09-26) — 한도(계정 사용량)와 **다른 축**이다.
 *
 * ★사고(돌쇠 9/26 08:00~08:10): Codex 가 `401 invalid_api_key` 를 6턴 연속 냈다. 한도가 아니라
 *  쿨다운에 안 걸려 **매 턴 Codex 부터** 시도해 0.6~1.9초씩 버리고 폴백했고, 요약 호출 2회도 같은
 *  벽에 부딪혔다. 인증이 죽은 동안은 재로그인 전까지 몇 번을 다시 해도 같다 — 한도처럼 쉬게 한다.
 */
export const AUTH_COOLDOWN_MS = 12 * 60 * 60 * 1000; // 12시간 — 4시간 탐침·재로그인·성공이 먼저 푼다
// ★**HTTP 상태 자리의 401 이거나 인증 오류 코드·문구만** 잡는다 (2026-09-26 싱크 레드팀 P3).
//  첫 판은 맨 `\b401\b`·`unauthorized` 였는데 `612,401자`(쉼표·한글이 단어 경계)·`input[401]`·
//  도구 오류의 `12,401 tokens` 에도 걸려 **멀쩡한 provider 를 12시간 막고 «다시 로그인» 을 거짓으로**
//  안내할 수 있었다. 실측 문자열: `Codex backend 호출 실패: 401 { "code": "invalid_api_key" …`.
//  ★메시지 **맨 앞**의 401(openai SDK 는 `401 Incorrect API key provided` 처럼 상태를 앞에 둔다)과
//   `…failed: 401`(Codex 토큰 갱신 실패 `OAuth token refresh failed: 401`)도 상태 자리다 — 첫 좁힘이
//   이 둘을 놓쳤다(재검토 F1).
export const isAuthRejected = (errStr: string): boolean =>
  /^\s*401\b|\bfailed:\s*401\b|호출 실패:\s*401\b|\bAPI Error:\s*401\b|\bHTTP(?:\/[\d.]+)?\s+401\b|\bstatus(?: code)?[:=]?\s*401\b|\b401 Unauthorized\b|invalid_api_key|authentication_error|Invalid API key|Please run \/login|OAuth token (?:has )?(?:expired|been revoked|revoked)/i.test(errStr);

/**
 * 요약 실패가 **크기 탓이 아닌** 실패인가 — 그러면 다음 요약 예산을 줄이지 않는다(한도·인증·백엔드 과부하).
 * ★함수로 둔다 — 호출부 삼항에 박아 두면 검사가 소스 글자만 보게 되고, 죽은 분기도 통과했다(레드팀 M5).
 * ★과부하도 넣는다 (2026-10-05 벤치) — `server_is_overloaded` 가 이어진 날 요약 예산이 2만→1만→5천 자로 줄었고, 그
 *  예산으로는 큰 턴(11.6만 자 일지)이 안 들어가 앞쪽이 잘려 «5일차부터 sev4 제외» 규칙이 요약에서 사라졌다(18→11점).
 *  과부하는 백엔드 사정이지 입력 크기와 무관하다 — 줄이면 복구 뒤에도 요약만 작아진다.
 */
export const keepsFoldBudget = (errStr: string): boolean =>
  isRateLimited(errStr) || isAuthRejected(errStr) || isModelOverloaded(errStr);

/**
 * 요약 호출부가 «크기 탓이 아니다» 라고 **직접 표시한** 실패 — 외부 실행기의 고정 문장은 위 문구 판정에 안 걸린다(2026-12-23,
 *  `adapters/plugin-executor.ts`). 내장 실행기는 표시하지 않으므로 종전 그대로다.
 */
export const markKeepFoldBudget = <E extends Error>(e: E): E => Object.assign(e, { keepFoldBudget: true });
export const keepsFoldBudgetMark = (e: unknown): boolean =>
  e instanceof Error && (e as Error & { keepFoldBudget?: unknown }).keepFoldBudget === true;

/**
 * **자격 증명 부재** — 어댑터가 API 를 부르기 **전에** 던지는 사전 가드(키·토큰이 아예 없음).
 *
 * ★판정은 **이름**으로 한다 (2026-10-05). 종전엔 문구(`인증 없음`·`토큰 없음`)를 정규식으로 맞춰서,
 *  사용자에게 보이는 이 문장을 영어로 바꾸면 «풀 간 폴백» 판정이 조용히 죽었다. 문구 매칭은
 *  감싸진 오류용 폴백으로만 남는다(`isProviderUnavailable`).
 */
export class ProviderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderUnavailableError";
  }
}

/**
 * **외부 실행기를 쓸 수 없다** — 꺼짐·미지원·로그인 필요(2026-12-23). 폴백 판정은 위와 같다. 이름을 가른 까닭은 하나다: 위의 화면 안내는 `.env` 의
 *  API 키를 확인하라고 하는데 외부 실행기엔 키가 없다 — 이 오류는 문장 자체가 할 일을 말하므로 그대로 보인다.
 */
export class ExecutorUnavailableError extends ProviderUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "ExecutorUnavailableError";
  }
}

/**
 * **모델 과부하 판정** (2026-08-12) — 한도(계정 축)와 **다른 축**의 실패다.
 *
 * ★왜 나누나: 같은 "실패"라도 **누가 죽었는지**가 다르고, 그래서 대책이 다르다.
 *  - 한도(`isRateLimited`) = **계정**이 막혔다 → 그 provider 전체를 쉬어야 한다.
 *  - 과부하(여기)        = **그 모델**이 막혔다 → 풀의 **다른 모델**로 옮기면 즉시 산다.
 *  실측(2026-08-11 외부 설치본): `server_is_overloaded` 39건이 전부 `model=gpt-5.6-sol`
 *  하나였다 — 계정이 막힌 것이었다면 형제 모델도 같이 죽었을 것이다.
 *  ★이 판정은 **분류·보고 전용**이다(자가 점검 문구·실패 분류). 2026-08-13 사용자 결정으로
 *   이걸 근거로 모델을 쉬게 하거나 회전시키지 않는다 — 답하는 모델이 조용히 바뀌면
 *   "이 모델을 쓸 때 어떤가" 를 알 수 없게 된다.
 *
 * ★"오래 걸린다"는 여기 안 들어온다 (사용자 2026-08-12): 판정 근거는 **백엔드가 실패라고
 *  말한 응답**뿐이고, 경과 시간은 재료가 아니다. 느린 것은 실패가 아니다.
 */
export const isModelOverloaded = (errStr: string): boolean =>
  /server_is_overloaded|servers are currently overloaded|overloaded_error/i.test(errStr);

export const parseCooldownMs = (errStr: string): number | null => {
  // 어댑터가 실은 구조화 신호의 꼬리(`withRateLimitUntil`) — 정확한 시각이라 먼저 본다.
  const iso = /rate limit reached — resets (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(errStr);
  if (iso !== null) {
    const ms = Date.parse(iso[1]!) - Date.now();
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, MAX_COOLDOWN_MS);
  }
  const m =
    errStr.match(/"resets_in_seconds"\s*:\s*(\d+)/) ||
    errStr.match(/retry[-_ ]?after["'\s:=]+(\d+)/i);
  if (m !== null) {
    const sec = Number(m[1]);
    if (Number.isFinite(sec) && sec > 0) return Math.min(sec * 1000, MAX_COOLDOWN_MS);
  }
  return parseResetsAtMs(errStr);
};

/**
 * **벽시계 해제 시각 파싱** — claude SDK 는 초가 아니라 `resets 2:20am (Asia/Seoul)` 로 말한다.
 *
 * 위 초 단위 파서가 못 읽어 DEFAULT(10분)로 강등되거나 아예 쿨다운이 안 걸렸다. 다음 도래
 * 시각까지의 ms 로 환산한다(이미 지난 시각이면 내일 그 시각).
 *
 * ★타임존: 메시지가 TZ 이름을 주지만 우리는 **로컬 시간으로 해석**한다. 데몬과 계정 TZ 가
 *  다르면 몇 시간 어긋날 수 있는데, 그 방향은 안전하다 — 짧으면 재시도 한 번 더일 뿐이고,
 *  길어도 `cooldownRemainingMs` 의 **2시간 주기 탐침**이 실제로 다시 시도한다(6일 공백 사고
 *  대응으로 이미 들어가 있다). 즉 이 파싱이 틀려도 백엔드를 영구히 놀리지 않는다.
 */
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * 날짜가 붙은 리셋 — CLI 는 24시간 넘게 남으면 `resets Oct 14, 7:59pm (Asia/Seoul)` 로 말한다(2026-10-09 적대 검토).
 * 종전엔 시각만 읽어 이 꼴은 못 읽고 10분 기본값이 됐다 — 주간 한도 동안 10분마다 다시 때리고 안내도 반복됐다.
 * 해가 없다 — 이미 지났으면(한 달 넘게 과거) 내년이다.
 */
const parseResetsOnDateMs = (errStr: string, now: number = Date.now()): number | null => {
  const m = errStr.match(/resets\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (m === null) return null;
  const month = MONTHS.indexOf((m[1] ?? "").toLowerCase());
  const day = Number(m[2]);
  let hour = Number(m[3]);
  const min = m[4] === undefined ? 0 : Number(m[4]);
  if (month < 0 || day < 1 || day > 31 || hour < 1 || hour > 12 || min > 59) return null;
  const pm = (m[5] ?? "").toLowerCase() === "pm";
  if (pm && hour !== 12) hour += 12;
  if (!pm && hour === 12) hour = 0;
  const year = new Date(now).getFullYear();
  let at = new Date(year, month, day, hour, min, 0, 0).getTime();
  if (at < now - 30 * 24 * 3600_000) at = new Date(year + 1, month, day, hour, min, 0, 0).getTime();
  const ms = at - now;
  return ms > 0 ? Math.min(ms, MAX_COOLDOWN_MS) : null;
};

const parseResetsAtMs = (errStr: string): number | null => {
  const dated = parseResetsOnDateMs(errStr);
  if (dated !== null) return dated;
  const m = errStr.match(/resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (m === null) return null;
  let hour = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  const mer = (m[3] ?? "").toLowerCase();
  if (!Number.isFinite(hour) || hour < 1 || hour > 12 || min > 59) return null;
  if (mer === "pm" && hour !== 12) hour += 12;
  if (mer === "am" && hour === 12) hour = 0;
  const now = new Date();
  const at = new Date(now);
  at.setHours(hour, min, 0, 0);
  // ★같은 분 안의 재시도를 하루로 밀지 않는다 (2026-07-30 검토 지적).
  //  백엔드는 리셋 시각을 **분 단위로 잘라** 말한다("2:20am"). 실제 리셋이 02:20:47 인데
  //  02:20:10 에 재시도하면 여전히 한도 에러 + 같은 문구가 온다. 그때 "이미 지났으니 내일"
  //  로 계산하면 **1,439분(≈24h)** 쿨다운이 걸리고, 2시간 주기 탐침까지 겹쳐 리셋 직후
  //  최대 2시간 그 백엔드를 놀린다("6일 공백" 의 축소판). 경계 근처면 기본값(10분)에 맡긴다.
  const RESET_EDGE_MS = 10 * 60 * 1000;
  if (at.getTime() <= now.getTime() && now.getTime() - at.getTime() < RESET_EDGE_MS) {
    return null; // 호출자가 DEFAULT_COOLDOWN_MS(10분)로 강등 → 곧 다시 시도.
  }
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1); // 충분히 지났으면 내일.
  const ms = at.getTime() - now.getTime();
  return ms > 0 ? Math.min(ms, MAX_COOLDOWN_MS) : null;
};

/** 달 이름 키(0 = 1월) — 언어마다 표기가 달라(Oct / 10월) 카탈로그가 정한다. */
const MONTH_KEYS = [
  "srv.resetAt.month1", "srv.resetAt.month2", "srv.resetAt.month3", "srv.resetAt.month4",
  "srv.resetAt.month5", "srv.resetAt.month6", "srv.resetAt.month7", "srv.resetAt.month8",
  "srv.resetAt.month9", "srv.resetAt.month10", "srv.resetAt.month11", "srv.resetAt.month12",
] as const;
/** 오전·오후 표기 — 어순까지 언어마다 다르므로(3:14 PM / 오후 3시 14분) 시각 전체를 키 하나로. */
const TIME_KEY = { AM: "srv.resetAt.timeAm", PM: "srv.resetAt.timePm" } as const;
const TIME_ON_HOUR_KEY = { AM: "srv.resetAt.timeAmOnHour", PM: "srv.resetAt.timePmOnHour" } as const;

/**
 * 한도 리셋 시점을 **사람이 읽는 문장**으로 — 여기가 정의점이다 (2026-08-14).
 *
 * ★사고: 윈도우 인스턴스가 `약 8118분 후 리셋됩니다` 를 출력했다(사용자 신고).
 *  **읽을 수 없는 숫자**다 — 8,118분이 5.6일이라는 걸 암산하라는 뜻이고, 그러면
 *  "언제 다시 시도하나" 라는 이 문장의 유일한 목적이 무너진다. 분은 한 시간 안쪽에서만
 *  쓸모 있다.
 *
 * ★그리고 같은 판단이 **두 곳**에 각자 적혀 있었다(`index.ts` 의 채널 응답, `worker-jobs`
 *  의 매니저 통지) — 한쪽만 고치면 다른 쪽이 늙는다. 오늘만 같은 부류로 두 번 겪었다.
 *
 * 규칙: 한 시간 안이면 분, 하루 안이면 시각, 그 밖이면 **날짜+시각**. 어느 쪽이든
 * **절대 시각을 먼저** 말하고 상대 시간을 괄호로 보탠다("언제" 가 묻는 것이므로).
 */
export const formatResetAt = (
  ms: number,
  now: number = Date.now(),
): string => {
  const at = new Date(now + ms);
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return translate("srv.resetAt.inMinutes", { n: min });
  // ★로케일 API 를 안 쓴다 — 같은 코드가 맥·윈도우·리눅스에서 도는데 `toLocaleTimeString`
  //  은 ICU 에 따라 "오전 3:14"·"AM 3:14"·"3:14 AM" 로 갈린다(실측: 맥에서 "AM 3:14").
  //  사용자에게 나가는 문장이 플랫폼마다 다르면 그 자체가 결함이다. 직접 조립한다.
  //  ★표기는 카탈로그가 정한다(2026-10-06 서버 문구 번역) — 월 이름·오전/오후도 키로 든다(로케일 API 금지 이유와 같다).
  const h24 = at.getHours();
  const ampm = h24 < 12 ? "AM" : "PM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  // 정각은 따로 — 한국어 «오후 3시쯤» 이 «오후 3시 00분쯤» 이 되지 않게(2026-10-07 적대 검토 P6). 영어 값은 `{h}:00 AM` 이라 출력이 같다.
  const hhmm = at.getMinutes() === 0
    ? translate(TIME_ON_HOUR_KEY[ampm], { h: h12 })
    : translate(TIME_KEY[ampm], { h: h12, mm: String(at.getMinutes()).padStart(2, "0") });
  const hours = Math.round(min / 60);
  const hoursRel = translate(hours === 1 ? "srv.resetAt.inHours.one" : "srv.resetAt.inHours.other", { n: hours });
  const sameDay = at.toDateString() === new Date(now).toDateString();
  if (sameDay) return translate("srv.resetAt.today", { time: hhmm, rel: hoursRel });
  const days = ms / 86_400_000;
  const rel = days < 2 ? hoursRel : translate("srv.resetAt.inDays", { n: days.toFixed(1) });
  return translate("srv.resetAt.date", { month: translate(MONTH_KEYS[at.getMonth()]!), day: at.getDate(), time: hhmm, rel });
};
