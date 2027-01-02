/**
 * 자가 진단 스윕 (2026-07-26) — "티구클로가 자기 이상을 스스로 알아채고 먼저 보고한다".
 *
 * ★코어로 이관 (2026-08-12, 사용자: "기본적인 부분은 코어에 들어가는게 맞아").
 *  종전엔 자가성장 플러그인 안에 살았다. 소유는 갈라놨지만 **시동이 플러그인에** 있어서,
 *  그 플러그인이 안 뜨면(로더는 로드 실패를 **조용히 skip** 한다) 자기 진단도 DB 백업도
 *  같이 멎고 아무도 그 사실을 모른다 — 데이터 안전이 "성장" 기능의 부수효과였다.
 *  자기 상태를 보는 것은 성장이 아니라 **운영**이므로 코어가 소유한다.
 *  덤: 회귀가 `src/` 에서 `plugins/` 를 넘겨다보던 역방향 참조도 같이 사라진다.
 *
 * ★동기(실사고): 오늘 발견한 문제들은 **전부 데이터가 이미 있었는데 아무도 안 봐서** 방치됐다.
 *  - codex 가 한 답변에 같은 서두를 22번 반복 — 몇 주간, **사용자가** 발견
 *  - 아침 스케줄 알림 2건이 502 로 미도달 — 8시간, 헬스체크하다 발견
 *  즉 티구클로는 "고칠 능력"은 있는데 **"자기 이상을 알아채는 능력"** 이 없었다. 이 모듈이
 *  그 갭을 닫는다 — 새 수집 없이 **기존 DB(schedules·events·chat_log)만 훑는다**.
 *
 * 설계 원칙:
 *  - **읽기 전용**. 진단만 하고 조치는 안 한다(보고까지가 이 모듈 몫). 자동 조치가 있는
 *    영역은 **그 기능을 소유한 쪽**이 한다 — 예: 전달 실패 자동 재전송은 scheduler runner
 *    (내용·목적지를 이미 손에 쥔 쪽이라 DB 역추적도, 플러그인 간 결합도 필요 없다). 여기서
 *    남의 도메인에 손대면 관측자가 조용히 행위자가 된다.
 *  - 자동 조치가 성공하면 그 건은 `last_status` 가 ok 로 정정돼 **이 스윕에 안 잡힌다** →
 *    중복 통보 0. 즉 스윕은 "아직 복구되지 않은 것" 만 사용자에게 밀어 올린다.
 *  - **증분**: `sinceTs` 이후 *발생한* 것만 본다 → 같은 문제를 매 시간 재보고하지 않는다
 *    (별도 dedup 상태 불요). 정상이면 **아무것도 반환하지 않는다**(빈 배열 = 침묵).
 *  - **보수적 임계**: 오탐이 잦으면 사용자가 무시하게 돼 없느니만 못하다. 확실한 것만.
 *  - never-throw: 한 지표가 깨져도 나머지는 나온다(데몬·maintenance 무영향).
 */
import { listSchedules } from "../store/schedules.js";
import { listEvents } from "../store/events.js";
import { parsePortUnavailable } from "./port-hint.js";
import { isDerivedThread } from "./threadkey.js";
import { getRecentChatLog } from "../store/chat-log.js";
import { backupInfo } from "../store/backup.js";
import { listMemoriesForIndex } from "../store/memory.js";
// 실패 분류는 런타임과 **같은 판정**을 쓴다 — 여기서 정규식을 또 만들면 두 곳이 갈린다.
import { isModelOverloaded } from "./llm-runtime/rate-limit.js";
import { failureKind } from "./worker-jobs.js";
import { translate } from "./i18n.js";
import { rerunText } from "./schedule-rerun.js";
import { MEMORY_INDEX_CAP_BYTES } from "./prompt-assembly.js";
import { listProjects } from "../store/projects.js";
import { statSync } from "node:fs";
import path from "node:path";

/** 스윕 1건 — 사람이 읽는 한 줄 요약 + 필요 시 상세. */
export interface HealthFinding {
  /** 지표 종류(로그·이벤트 분류용). */
  kind: "schedule_failure" | "port_unavailable" | "plugin_down" | "turn_errors" | "repetition" | "backup_stale" | "memory_index_truncated" | "project_doc_oversized";
  /** 사용자에게 그대로 보여줄 한 줄. */
  summary: string;
}

/**
 * ★자원 축 보고 간격 — 상태형 지표는 **증분이 아니다.**
 *  다른 검사는 `sinceTs` 이후 *발생분* 만 봐서 자동으로 중복이 없는데, "백업이 없다"·
 *  "인덱스가 잘린다"는 **고쳐질 때까지 계속 참**이라 매 스윕(시간당) 뜬다. 그러면 정확히
 *  이 스윕이 피하려던 배경 소음이 된다. 그래서 여기만 하루 1회로 묶는다.
 */
const RESOURCE_REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** 상태형 지표 — 고쳐질 때까지 계속 참이라 하루 1회로 묶는 대상. */
export const RESOURCE_KINDS: ReadonlySet<string> = new Set(["backup_stale", "memory_index_truncated"]);

/**
 * ★프로젝트 입구 문서가 «볼 때가 됐다» 는 선 (2026-09-28).
 *  판정은 크기가 아니라 헌법 §4 의 「어떤 일을 하든 필요한가」다 — 이 숫자는 그 판정을 **하라고
 *  알리는** 문턱일 뿐이다. 실측: 등록 프로젝트 8개 중 7개가 1.7~9.3KB, 개발 레포 하나만
 *  25.8KB 였다(규칙을 머리말에 적어두고도 자랐다 — 적힌 규칙만으로는 안 지켜진다는 근거).
 *
 * ★**상태형이 아니라 증분이다** — «고친 뒤에도 크다» 일 때만 알린다(마지막 보고 이후 수정됨).
 *  상태형(하루 1회)으로 두었더니 적대 검토가 둘을 잡았다: 일부러 큰 문서를 두는 사용자에게
 *  **끌 수 없는 매일 알림**이 되고, 백업 통지와 **같은 시계**를 써서 서로를 묻었다.
 *  수정 시각을 기준으로 하면 둘 다 사라진다 — 안 고치면 조용하고, 시계는 이 지표만의 것이다.
 */
export const PROJECT_DOC_WARN_BYTES = 12 * 1024;
const PROJECT_DOC_KINDS: ReadonlySet<string> = new Set(["project_doc_oversized"]);

/**
 * 알릴 프로젝트 입구 문서 — 진행 중(active) · 문턱 초과 · `sinceTs` 이후 수정된 것만.
 * 순수 판정(회귀가 직접 부른다). 파일을 못 읽으면 조용히 뺀다.
 */
export const oversizedProjectDocs = (
  projects: Array<{ path: string; name: string; status: string }>,
  statOf: (file: string) => { size: number; mtimeMs: number } | null,
  sinceTs: number,
): Array<{ name: string; bytes: number }> =>
  projects
    .filter((p) => p.status === "active")
    .map((p) => ({ name: p.name, st: statOf(path.join(p.path, "PROJECT.md")) }))
    .filter((d) => d.st !== null && d.st.size > PROJECT_DOC_WARN_BYTES && d.st.mtimeMs > sinceTs)
    .map((d) => ({ name: d.name, bytes: d.st!.size }));

/**
 * 마지막으로 **상태형 지표를 보고한 시각** — 재시작을 넘어서 기억한다.
 *
 * ★종전엔 모듈 변수(`let lastResourceReportTs = 0`)였다. 그러면 **재시작마다 0 으로
 *  되돌아가** 하루 1회 억제가 통째로 풀린다. 실측(2026-08-19 사용자 로그): 부팅 5회에
 *  같은 통지 5회 — 사용자가 "재시작할 때마다 계속 나오는 게 맞아?" 라고 물어봤다.
 *  억제 장치는 **있었는데 돌지 않았다**(이 레포가 반복해서 겪은 형상).
 *
 * ★새 저장소를 만들지 않는다 — `self-maintenance` 가 이미 발견마다
 *  `self_growth.health.finding` 이벤트를 남기므로 **그게 곧 기록**이다. 쿨다운 테이블은
 *  쓰지 않는다: 거긴 어댑터 전용이고(`/status` 가 "쿨다운 중인 모델" 로 보여준다) 건강
 *  통지를 섞으면 그 화면이 오염된다.
 *
 * ★한계(정직하게): `events` 는 바운드 테이블이라 이 이벤트가 잘리면 억제도 풀린다.
 *  그때의 실패 방향은 **한 번 더 알리는 것**이지 침묵이 아니다 — 이 지표에선 그쪽이 맞다.
 */
const lastReportTs = (kinds: ReadonlySet<string>): number => {
  try {
    for (const e of listEvents({ types: ["self_growth.health.finding"], limit: 50 })) {
      const p = JSON.parse(e.payload) as { findings?: Array<{ kind?: string }> };
      if ((p.findings ?? []).some((f) => f.kind !== undefined && kinds.has(f.kind))) {
        return e.ts;
      }
    }
  } catch {
    /* 조회 실패 = 기록 없음으로 본다(한 번 더 알린다) */
  }
  return 0;
};

// 보수적 임계 — 넘으면 "확실히 이상"인 값만.
const TURN_ERROR_THRESHOLD = 3; // 창 안 턴 실패 3건 이상 = 이상(평소 0~1건)
/**
 * ★턴 실패는 **고정 창**으로 센다 (2026-10-09 적대 검토). 종전엔 «지난 스윕 이후» 였는데, 실패 하나하나가 스윕을 깨워
 *  그 시점을 지금으로 당기므로 창이 **실패 사이 간격**으로 줄었다 — 2분 간격 실패 10건은 0건 보고, 30초 안 3건만 울렸다.
 *  대신 같은 급증을 깨울 때마다 다시 말하지 않게, 보고는 창 하나에 한 번이고 **새 실패가 있을 때만** 한다.
 */
const TURN_ERROR_WINDOW_MS = 60 * 60_000;
let lastTurnErrorReportTs = 0;
const REPEAT_PARAGRAPH_THRESHOLD = 5; // 한 답변에 같은 앞머리 산문 문단 5개 이상 = 반복 이상

// ★반복 판정 재조정(2026-07-27) — 초판(앞머리 25자·최소 10자·코드펜스 미제외)은 실데이터에서
//  **오탐만 냈다**. dev corpus 5,418건(transcripts+chat_log) 실측: 발화 5건 전부 9k~14k자
//  정상 장문(같은 코드블록·유사 구조가 겹친 것)이고, 진짜 반복 사례는 0건이었다.
//  근본 원인 = 세는 대상이 틀렸다. "같은 25자로 시작하는 무언가"는 코드블록·리스트·표에서
//  자연히 반복된다. 우리가 잡으려는 건 **산문이 통째로 되풀이되는 것**(대화 재구성 결함).
//  그래서 임계(5)는 그대로 두고 *무엇을 세는지*를 바꾼다:
//    ① 코드펜스 제거  ② 리스트·표·헤딩 문단 제외  ③ 최소 40자 산문만  ④ 앞머리 60자 비교
//  실측 결과 정상 corpus 최대 반복 2(임계 5까지 마진 2.5배·발화 0건), 재현한 실사례 형상
//  (150자×22 동일 / tail 갈림 / 70자 짧은 문단)은 전부 rep=22 로 탐지.
//  ★최소 길이를 80자로 잡았다가 한국어 70자 문단 사례를 통째로 놓치는 것을 실측에서 발견 —
//   한국어는 정보 밀도가 높아 80자면 이미 긴 문단이다. 40자로 낮춰 재검증했다.
const REPEAT_HEAD_CHARS = 60; // 문단 앞머리 비교 길이(25 → 60: 우연 일치 차단)
const REPEAT_MIN_PARAGRAPH = 40; // 이보다 짧은 조각은 판정 대상 아님(한 줄 응답·라벨 등)
/** 리스트·표·헤딩·인용 = 구조적으로 같은 시작이 반복되는 게 정상인 문단. */
const STRUCTURAL_HEAD = /^[|#>*\-]|^\d+[.)]/;

/**
 * 한 답변 안에서 **같은 서두의 산문 문단**이 최대 몇 개 겹치는지.
 * 코드블록·리스트·표는 세지 않는다(정상적으로 반복되는 형식이라 신호가 아니라 잡음).
 * 검증 스크립트가 직접 호출하므로 export — 순수 함수(입출력만, 부수효과 0).
 */
export const maxParagraphRepeat = (text: string): number => {
  const parts = String(text)
    .replace(/```[\s\S]*?```/g, "\n\n") // ① 코드펜스 제거
    .split(/\n\n+/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length >= REPEAT_MIN_PARAGRAPH && !STRUCTURAL_HEAD.test(p)) // ②③
    .map((p) => p.slice(0, REPEAT_HEAD_CHARS)); // ④
  if (parts.length < 2) return 0;
  const counts = new Map<string, number>();
  let max = 0;
  for (const p of parts) {
    const n = (counts.get(p) ?? 0) + 1;
    counts.set(p, n);
    if (n > max) max = n;
  }
  return max;
};

/** turn_error payload(JSON 문자열) → 객체. 파싱 실패는 빈 객체(never-throw 원칙). */
const parseTurnError = (raw: string): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * **이미 제 손으로 처리된 실패인가** — 세지 않을 것들. (2026-08-12)
 *
 * ① 데몬 재시작 중단: 실패가 아니라 재시작이고, 중단 통지가 이미 따로 나간다.
 * ② 사용량 한도: 쿨다운 **진입 시점에** 채널 통지가 이미 나간다(상태 전이 1회). 여기서
 *    또 세면 같은 일을 두 번 말하고, 그 두 번째는 원인도 안 적혀 있어 소음만 된다.
 *
 * 순수 함수 — 회귀가 그대로 실행해 지킨다(소스 훑기 아님).
 */
export const isSelfHandled = (rawPayload: string): boolean => {
  const p = parseTurnError(rawPayload);
  if (str(p.reason) === "daemon-restart") return true;
  const detail = `${str(p.message)} ${str(p.error)}`;
  // 이름이 먼저 — 문장엔 서드파티 도구 이름이 섞인다(`rate_limit_status` 도구가 멈추면 «한도» 로 읽고 집계에서 빠졌다).
  const name = str(p.errorName);
  return failureKind(detail, name === "" ? undefined : name) === "limit";
};

/**
 * 실패들을 **원인·모델·스레드 종류**로 접어 한 줄로. (2026-08-12)
 *
 * ★알림에 근거를 싣는 이유: 종전 문구("어댑터·백엔드 이상일 수 있습니다")는 받는 사람이
 *  로그를 받아 분류해야만 뜻을 알 수 있었다 — 알림이 일을 만들었다. 어느 모델이 무슨
 *  이유로 몇 번인지가 있으면 대개 그 한 줄에서 판단이 끝난다.
 * ★배경 스레드(서브에이전트·매니저)를 따로 표시한다: 내 대화가 멀쩡한데 뒤에서 도는 잡이
 *  흔들린 것과, 내 대화가 죽은 것은 **다른 사건**이다(실측 08-11: 39건 중 34건이 서브에이전트).
 */
export const describeTurnErrors = (rawPayloads: string[]): string => {
  const byCause = new Map<string, number>();
  let background = 0;
  for (const raw of rawPayloads) {
    const p = parseTurnError(raw);
    const thread = str(p.threadKey);
    // ★외부 호출(엔드포인트·게이트웨이)도 '내 대화'가 아니다 (2026-08-12) — 게이트웨이 턴이
    //  이제 turn 이벤트를 내므로, 안 가르면 앱 호출 실패가 "내 대화가 죽었다"로 보고된다.
    // ★★목록을 손으로 들고 있다가 **이미 갈렸다** (2026-09-05 적대 검토). 넷을 적어놓고
    //  `scheduler:` 를 빠뜨려서, **스케줄 턴이 실패하면 "내 대화가 죽었다"로 보고**됐다 —
    //  정확히 이 주석이 막겠다고 적어둔 그 사고다. 코어 정본을 쓴다: 새 파생 종류가
    //  생기면 저절로 따라간다([[feedback_hand_maintained_lists]]).
    if (isDerivedThread(thread)) {
      background += 1;
    }
    const detail = `${str(p.message)} ${str(p.error)}`;
    // ★시간 종료는 **발행 때 정한 종류**(`errorKind`)를 먼저 본다 — 문장을 바꿔도 안 흔들린다.
    //  문구는 종류가 없는 기록용 폴백이고 두 언어를 다 본다(이 함수는 DB 의 옛 한국어 기록도 읽는다).
    const cause = isModelOverloaded(detail)
      ? translate("srv.health.cause.overloaded")
      : str(p.errorKind) === "timeout" || /timeout|timed out|time limit|abort|시간/i.test(detail)
        ? translate("srv.health.cause.timedOut")
        : translate("srv.health.cause.failed");
    const who = str(p.model) !== "" ? `${str(p.adapter)}/${str(p.model)}` : str(p.adapter);
    const label = translate("srv.health.cause.line", { who: who === "" ? translate("srv.health.cause.unknownWho") : who, cause });
    byCause.set(label, (byCause.get(label) ?? 0) + 1);
  }
  const top = [...byCause.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([label, n]) => translate("srv.health.cause.count", { label, n }))
    .join(" · ");
  const where =
    background === 0
      ? translate("srv.health.where.mine")
      : background === rawPayloads.length
        ? translate("srv.health.where.allBackground")
        : translate("srv.health.where.someBackground", { n: background });
  return translate("srv.health.turnErrorsDetail", { top, where });
};

/**
 * `sinceTs` 이후 발생분만 훑어 이상 징후를 반환. 정상이면 `[]`.
 * 조회·계산 실패는 그 지표만 건너뛴다(부분 결과라도 보고하는 게 침묵보다 낫다).
 */
export const runHealthSweep = (sinceTs: number): HealthFinding[] => {
  const out: HealthFinding[] = [];

  // ① 스케줄 실패 — 발화는 됐으나 실행/전달이 실패한 것. 사용자가 받았어야 할 알림이
  //    유실된 상태라 가장 중요(오늘 아침 리포트 2건 실사고).
  try {
    for (const s of listSchedules()) {
      const firedAt = typeof s.lastFiredAt === "number" ? s.lastFiredAt : 0;
      if (s.lastStatus !== "error" || firedAt <= sinceTs) continue;
      // 한도로 실패해 다시 실행할 예정 — 적힌 글이 아니라 **지금 칸**에서 말한다(취소됐으면 옛 약속을 말하지 않는다).
      const now = Date.now();
      if (s.rerunAt !== null && s.rerunAt > now) {
        out.push({ kind: "schedule_failure", summary: translate("srv.health.scheduleRerun", { label: s.label, plan: rerunText(s.rerunAt, now) }) });
        continue;
      }
      const reason = String(s.lastError ?? "").slice(0, 90);
      out.push({
        kind: "schedule_failure",
        summary:
          reason === ""
            ? translate("srv.health.scheduleFailedNoReason", { label: s.label })
            : translate("srv.health.scheduleFailed", { label: s.label, reason }),
      });
    }
  } catch {
    /* 이 지표만 스킵 */
  }

  // ② 포트를 못 열었다 — 대시보드·브리지가 안 떴는데 데몬은 «ready» 라 아무도 모른다(2026-10-08 윈도우 실기: 윈도우 예약 범위).
  //    텔레그램은 포트를 안 써서 살아 있으니 거기로 알린다. 표식(`[port-unavailable:…]`)은 port-hint.ts 가 정한다.
  try {
    const seen = new Set<string>();
    for (const e of listEvents({ types: ["plugin.error"], sinceTs, limit: 50 })) {
      const p = parsePortUnavailable(String(e.payload ?? "")); // 저장된 payload 는 JSON 문자열 — 표식은 그 안에서 바로 찾는다
      if (p === undefined || seen.has(p.key)) continue;
      seen.add(p.key);
      out.push({
        kind: "port_unavailable",
        summary: translate(p.code === "EACCES" ? "srv.health.portExcluded" : "srv.health.portInUse", { key: p.key, port: p.port }),
      });
    }
  } catch {
    /* 이 지표만 스킵 */
  }

  // ②-b 플러그인이 멈췄다 — 플러그인이 «사용자가 알아야 하는 멈춤» 이라고 표시한 것만(`userFacing: true`, 예: 텔레그램 폴링 사망·
  //  대시보드 재기동 포기). 종전엔 포트 표식만 알려서, 폴링이 409 로 죽어도 이벤트로만 남고 아무도 몰랐다(2026-10-09 적대 검토).
  //  ★표시는 플러그인이 정한다 — 답장 한 통 미배달처럼 건마다 나는 오류까지 알리면 소음이 된다.
  try {
    const seen = new Set<string>();
    for (const e of listEvents({ types: ["plugin.error"], sinceTs, limit: 50 })) {
      let p: { pluginName?: unknown; error?: unknown; userFacing?: unknown } = {};
      try {
        p = JSON.parse(String(e.payload ?? "{}")) as typeof p;
      } catch {
        continue;
      }
      if (p.userFacing !== true || typeof p.pluginName !== "string" || seen.has(p.pluginName)) continue;
      seen.add(p.pluginName);
      out.push({
        kind: "plugin_down",
        summary: translate("srv.health.pluginDown", { plugin: p.pluginName, error: String(p.error ?? "").slice(0, 200) }),
      });
    }
  } catch {
    /* 이 지표만 스킵 */
  }

  // ★자원·데이터 축 (2026-08-11) — 종전엔 **행동 이상만** 봤다(턴 실패·반복·스케줄).
  //  DB 가 커지든 백업이 없든 기억 절반이 안 실리든 **아무도 안 알려줬다.** 조용히 썩는
  //  것을 안 조용하게 만드는 게 이 스윕의 일이므로 여기가 제자리다.
  //  ★읽기 전용 원칙 유지 — 백업을 **뜨는** 건 DB 를 소유한 store/backup.ts 다.

  // ★기록(이벤트)을 시계로 쓴다 — 재시작해도 억제가 유지된다. 보고 시각은 여기서
  //  따로 안 적는다: 실제로 보고가 나가면 self-maintenance 가 이벤트를 남기고, 그게
  //  다음 판정의 기준이 된다(같은 사실을 두 곳에 적지 않는다).
  if (Date.now() - lastReportTs(RESOURCE_KINDS) >= RESOURCE_REPORT_INTERVAL_MS) {

  // ③ 백업이 없거나 오래됐다 — 크기·성능과 무관하게 가장 급하다(복구 불가 축).
  try {
    const b = backupInfo();
    const STALE_MS = 7 * 24 * 60 * 60 * 1000;
    if (b.latestAt === null) {
      out.push({
        kind: "backup_stale",
        summary: translate("srv.health.backup.never"),
      });
    } else if (Date.now() - b.latestAt > STALE_MS) {
      const days = Math.floor((Date.now() - b.latestAt) / 86_400_000);
      out.push({
        kind: "backup_stale",
        summary: translate(days === 1 ? "srv.health.backup.stale.one" : "srv.health.backup.stale.other", { days }),
      });
    }
  } catch {
    /* 이 지표만 스킵 */
  }

  // ④ 매 턴 실리는 기억 인덱스가 잘린다 — 잘린 만큼은 **그 턴에 없는 것**이다.
  //  ★조용한 실패의 전형: 문장은 멀쩡한데 안 실려서 안 지켜진다(2026-08-10 실사고).
  try {
    const r = listMemoriesForIndex(MEMORY_INDEX_CAP_BYTES);
    if (r.truncated > 0) {
      out.push({
        kind: "memory_index_truncated",
        summary: translate("srv.health.memoryTruncated", { truncated: r.truncated, total: r.total }),
      });
    }
  } catch {
    /* 이 지표만 스킵 */
  }

  }

  // ⑤ 프로젝트 입구 문서가 커졌다 — 읽을 때마다 통째로 실리고, 필요한 줄이 묻힌다.
  //  하루 1회 묶음 **밖**이다(위 PROJECT_DOC_WARN_BYTES 주석: 증분 — 마지막 보고 이후 수정된 것만).
  try {
    const since = lastReportTs(PROJECT_DOC_KINDS);
    const big = oversizedProjectDocs(
      listProjects(),
      (f) => {
        try {
          const st = statSync(f);
          return { size: st.size, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      },
      since,
    );
    if (big.length > 0) {
      const list = big.map((d) => `'${d.name}' ${(d.bytes / 1024).toFixed(1)}KB`).join(" · ");
      out.push({
        kind: "project_doc_oversized",
        summary: translate("srv.health.projectDocOversized", { list }),
      });
    }
  } catch {
    /* 이 지표만 스킵 */
  }

  // ② 턴 실패 급증 — 평소 0~1건이라 3건 이상이면 어댑터·백엔드 이상 신호.
  //
  // ★세는 대상을 골라내고, 근거를 실어 보낸다 (2026-08-12, 사용자 지적: "이상한 소음").
  //  종전엔 `llm.turn_error` 를 **평평하게** 세어 "턴 실패 N건 — 어댑터·백엔드 이상일 수
  //  있습니다" 만 보냈다. 그래서 세 가지가 한꺼번에 틀어졌다:
  //   ①데몬 재시작으로 중단된 턴이 "어댑터 이상"으로 둔갑(라벨이 틀림 — 그건 재시작이고
  //     자기 통지 경로가 따로 있다)
  //   ②사용량 한도가 이상으로 집계(실측 돌쇠 78건 중 67건) — 한도는 진입 시점에 이미
  //     쿨다운 통지가 나가므로 여기서 또 말하면 같은 일을 두 번 말하는 것이다
  //   ③어느 어댑터·어느 모델·무슨 오류인지가 없어서, 알림을 받을 때마다 사람이 로그를
  //     받아 분류해야 했다(실제로 그렇게 진단했다 — 알림이 일을 만들었다)
  //  ★"오래 걸림" 은 여기 없다 — 실패로 세는 것은 백엔드가 실패라고 말한 것뿐이다.
  try {
    const now = Date.now();
    const errs = listEvents({ types: ["llm.turn_error"], sinceTs: Math.min(sinceTs, now - TURN_ERROR_WINDOW_MS), limit: 200 });
    const actionable = errs.filter((e) => !isSelfHandled(e.payload));
    const fresh = actionable.some((e) => e.ts > sinceTs);
    if (actionable.length >= TURN_ERROR_THRESHOLD && fresh && now - lastTurnErrorReportTs >= TURN_ERROR_WINDOW_MS) {
      lastTurnErrorReportTs = now;
      out.push({
        kind: "turn_errors",
        summary: translate("srv.health.turnErrors", {
          n: actionable.length,
          detail: describeTurnErrors(actionable.map((e) => e.payload)),
        }),
      });
    }
  } catch {
    /* 이 지표만 스킵 */
  }

  // ③ 답변 반복 — 한 답변 안에서 같은 서두가 여러 번 반복되는 품질 저하.
  //    ★codex 자기발화 미재주입 버그(2026-07-26)가 정확히 이 모양이었다(22문단). 그때는
  //    사용자가 발견했지만, 이제 이 지표가 먼저 잡는다.
  try {
    for (const r of getRecentChatLog({ limit: 40 })) {
      if (r.role !== "assistant" || typeof r.ts !== "number" || r.ts <= sinceTs) continue;
      const repeat = maxParagraphRepeat(r.text ?? "");
      if (repeat >= REPEAT_PARAGRAPH_THRESHOLD) {
        out.push({
          kind: "repetition",
          summary: translate("srv.health.repetition", { n: repeat }),
        });
        break; // 같은 창에서 여러 건이어도 1회만 보고(노이즈 억제).
      }
    }
  } catch {
    /* 이 지표만 스킵 */
  }

  return out;
};
