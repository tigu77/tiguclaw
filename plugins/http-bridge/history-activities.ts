/**
 * **이력 도구 스텝 복원** — `chat-history` 가 메시지만 주면 새로고침에 도구 사용이 사라진다.
 *
 * 같은 ts 범위의 영속 `llm.activity`(매니저·서브·게이트웨이 제외)를 복원용으로 돌려주고,
 * 대시보드가 메시지와 시간순으로 인터리브해 그린다. best-effort — 실패하면 빈 배열이다.
 *
 * ★`index.ts` 에서 떼어냈다 (2026-08-30). 143줄에 import 는 `listEvents` 하나뿐이었다.
 */
import { listEvents } from "../../src/store/events.js";
import { isDerivedThread } from "../../src/core/threadkey.js";
import { SESSION_STORAGE_CHANNEL } from "../../src/store/sessions.js";
import { lineageChain } from "../../src/store/thread-members.js";

interface HistoryActivity {
  ts: number;
  threadKey: string;
  adapter: string;
  seq: number;
  label: string;
  detail: string;
  diff?: unknown; // 리치 diff(ActivityDiff) — 있으면 그대로 통과(대시보드가 렌더). 2026-07-09.
  file?: unknown; // 읽은 파일 참조(ActivityFileRef, Read) — 시작 스텝에서 그대로 통과(대시보드가 경로 동작을 붙인다). 2026-11-05.
  input?: unknown; // 도구 입력 전문(ActivityInput) — 이 대화의 이력과 작업 단건에서만 통과(전체 활동은 쓰지 않아 뺀다). 2026-12-30.
  durationMs?: number; // 끝난 단계의 실행시간 — 작업 단건에서만(카드가 끝난 단계를 가려 실행시간을 붙인다). 2026-12-30.
  output?: unknown; // 리치 출력(ActivityOutput) — phase:"end" 에서 시작 스텝으로 병합. 2026-07-09.
  plan?: string; // ExitPlanMode 전체 계획(마크다운) — 있으면 통과(대시보드 전체 렌더). 2026-07-19.
  /**
   * "tool" | "text" (2026-07-13, additive). 미지정 시 프런트 기본 해석 = "tool"
   * (하위호환 — 옛 이력에 kind 필드가 아예 없던 시절과 동형 형상). "text" 면 `text`
   * 필드가 그 세그먼트 본문(마크다운). seq 는 tool 활동과 같은 카운터 공간 — seq 정렬
   * = 인터리브 렌더 순서(`docs/decisions/2026-07-13-dashboard-turn-interleave.md`).
   */
  kind?: "tool" | "text";
  /** kind==="text" 일 때만 — 그 세그먼트의 마크다운 원문. 2026-07-13. */
  text?: string;
  /** kind==="text" 이고 보고 기본 생략 턴의 글이면 `"internal"`(2026-11-01) — 화면은 답 말풍선이 아니라 «내부 기록» 스텝. */
  audience?: "internal";
}
/** 발행 순서(ASC)로 온 `llm.activity` 를 도구 단계로 — 끝의 출력을 그 실행의 시작에 붙인다. `keyOf` 가 null 이면 그리지 않는다. */
const pairSteps = (
  raw: ReadonlyArray<{ ts: number; payload: string }>,
  keyOf: (rawThreadKey: string) => string | null,
  carry: { input?: boolean; duration?: boolean },
): HistoryActivity[] => {
  // end 이벤트의 output 은 같은 **실행 구간**의 같은 seq 시작 스텝에 붙인다(라이브의 phase:end→스텝 주석과 동형). durationMs 는 이력 불필요.
  // ★`seq` 는 run() 지역 카운터라(`types.ts` RegionAActivityPayload.seq) 턴마다 0부터 다시 센다 (2026-10-26 라이브).
  //  종전엔 `대화|어댑터|seq` 전역 맵이라 seq 0 스텝 30개가 전부 가장 오래된 seq 0 출력을 달고 나왔고, 텍스트 세그먼트에도 붙었다.
  //  구간 = (원래 대화 키·어댑터)별로 seq 가 앞보다 커지지 않으면 새 실행 — 같은 대화의 실행은 줄(`enqueueThreadTurn`)이 앞 작업이 끝난 뒤에야
  //  시작하므로 섞이지 않는다. 짝을 못 찾은 끝(시작이 창 밖·앞 구간)은 어디에도 안 붙인다.
  const out: HistoryActivity[] = [];
  const runs = new Map<string, { lastSeq: number; open: Map<number, HistoryActivity> }>();
  const runOf = (key: string, seq: number, isStart: boolean) => {
    let r = runs.get(key);
    if (isStart && (r === undefined || seq <= r.lastSeq)) {
      r = { lastSeq: seq, open: new Map() };
      runs.set(key, r);
    } else if (isStart && r !== undefined) r.lastSeq = seq;
    return r;
  };
  for (const e of raw) {
    let p: {
      threadKey?: unknown;
      adapter?: unknown;
      model?: unknown;
      seq?: unknown;
      label?: unknown;
      detail?: unknown;
      phase?: unknown;
      kind?: unknown;
      diff?: unknown;
      file?: unknown;
      output?: unknown;
      text?: unknown;
      audience?: unknown;
      plan?: unknown;
      input?: unknown;
      durationMs?: unknown;
    };
    try {
      p = JSON.parse(e.payload);
    } catch {
      continue;
    }
    const rawTk = typeof p.threadKey === "string" ? p.threadKey : "";
    const seq = typeof p.seq === "number" ? p.seq : 0;
    const adapter = typeof p.adapter === "string" ? p.adapter : "";
    // 실행 구간은 그리지 않는 활동("turn")까지 세어 나눈다 — 같은 카운터에서 seq 를 받는다. 원래 대화 키로(가지·부모 seq 가 겹쳐도 안 섞이게).
    const run = runOf(rawTk + "|" + adapter, seq, p.phase !== "end");
    // 2026-07-13 인터리브 — "tool" 외에 "text"(도구 경계 텍스트 세그먼트)도 이력에 admit.
    // "turn"(coarse floor) 은 여전히 제외 — 렌더 대상 아님(기존과 동일).
    if (p.kind !== "tool" && p.kind !== "text") continue;
    const tk = keyOf(rawTk);
    if (tk === null) continue;
    // ★실제 응답 모델을 이력 투영에 포함 (2026-07-27). 종전엔 여기서 버려져, 라이브 SSE 에는
    //  모델이 보이는데 **새로고침하면 사라지고** 전체활동 뷰엔 아예 안 나왔다(같은 데이터인데
    //  경로에 따라 달라지는 것 = 관측을 믿을 수 없게 만든다). 없으면 키 자체를 생략(거짓값 금지).
    const model = typeof p.model === "string" && p.model !== "" ? p.model : undefined;
    if (p.kind === "text") {
      // 텍스트 세그먼트 — phase/output/diff 없음(발행측이 안 채움). 그대로 1건.
      out.push({
        ts: e.ts,
        threadKey: tk,
        adapter,
        ...(model !== undefined ? { model } : {}),
        seq,
        label: typeof p.label === "string" ? p.label : "text",
        detail: "",
        kind: "text",
        text: typeof p.text === "string" ? p.text : "",
        // 보고 기본 생략 턴의 글 — 이력도 라이브와 같은 뜻으로 «내부 기록» 스텝이 된다(notify-owner-report-contract §3-5).
        ...(p.audience === "internal" ? { audience: "internal" as const } : {}),
      });
      continue;
    }
    if (p.phase === "end") {
      // 실행시간 주석 이벤트 — 스텝은 아니나 output 이 있으면 **이 실행 구간의** 같은 seq 시작 스텝에 병합(끝 하나 ↔ 시작 하나).
      const started = run?.open.get(seq);
      if (started !== undefined) {
        run!.open.delete(seq);
        if (p.output !== undefined && p.output !== null) started.output = p.output;
        if (carry.duration === true && typeof p.durationMs === "number") started.durationMs = p.durationMs;
      }
      continue;
    }
    const step: HistoryActivity = {
      ts: e.ts,
      threadKey: tk,
      adapter,
      ...(model !== undefined ? { model } : {}),
      seq,
      label: typeof p.label === "string" ? p.label : "tool",
      detail: typeof p.detail === "string" ? p.detail : "",
      kind: "tool",
      ...(p.diff !== undefined && p.diff !== null ? { diff: p.diff } : {}),
      ...(p.file !== undefined && p.file !== null ? { file: p.file } : {}),
      ...(typeof p.plan === "string" ? { plan: p.plan } : {}),
      ...(carry.input === true && p.input !== undefined && p.input !== null ? { input: p.input } : {}),
    };
    run?.open.set(seq, step);
    out.push(step);
  }
  return out;
};

/** 작업 단건의 단계를 한 번에 돌려주는 활동 행 수 — 시작·끝이 한 행씩이라 약 500단계. */
const JOB_ACTIVITY_LIMIT = 1000;

/**
 * 매니저·서브에이전트 **작업 하나**의 도구 단계(2026-12-30) — 새로고침한 작업 카드가 펼칠 때 받아 간다.
 *  활동은 이미 저장돼 있고 카드만 SSE 재생(최근 50건)에 기대고 있었다. 좌표는 `worker:`·`agent:` 둘 중 하나다(작업 번호는 겹치지 않는다).
 */
export const jobActivities = (jobId: string, sinceTs?: number): { steps?: HistoryActivity[]; stepsTruncated?: true } => {
  try {
    const raw = listEvents({
      types: ["llm.activity"], limit: JOB_ACTIVITY_LIMIT,
      threadScopes: [{ threadKey: `worker:${jobId}` }, { threadKey: `agent:${jobId}` }],
      ...(sinceTs !== undefined ? { sinceTs } : {}),
    }).reverse();
    const steps = pairSteps(raw, (tk) => tk, { input: true, duration: true }).filter((s) => s.kind === "tool");
    return { steps, ...(raw.length >= JOB_ACTIVITY_LIMIT ? { stepsTruncated: true as const } : {}) };
  } catch {
    return {}; // «단계 없음» 과 구별된다 — 화면이 다음 펼침에 다시 묻는다.
  }
};

export const historyActivities = (
  entries: Array<{ ts: number }>,
  scopeThreadKey?: string,
  /**
   * ★상한 적용 여부 (2026-07-30) — **최신 페이지에서는 상한을 걸면 안 된다.**
   *
   * 사고: 탭을 전환하면 그 세션에서 *진행 중인* 턴이 통째로 안 보였다. 원인은 아래
   * `newestTs` 컷이다 — `chat_log` 는 `channel.message.in`(사용자 발화, 인바운드 즉시)과
   * `channel.message.out`(비서 응답, **턴 완료 후**)로만 쌓이므로, 진행 중 턴에는
   * assistant 행이 아직 없어 `newestTs` = 사용자 발화 시각이다. 그 턴의 도구 스텝·텍스트
   * 세그먼트는 전부 그 이후라 **100% 버려졌다**. 그래서 `tabs.js` 의 "진행 중 턴 seamless
   * 재개"(activeTurns && activities.length > 0)가 **한 번도 발동하지 못했다** — 방어 코드는
   * 있는데 서버가 재료를 안 줬다.
   *
   * 상한의 원래 의도는 **역방향 페이지네이션**(옛 페이지를 볼 때 창 밖 활동 배제)이다.
   * 그래서 `beforeTs` 가 지정된 과거 페이지에서만 건다.
   */
  upperBounded = false,
  /** 도구 입력 전문을 싣나 — 쓰는 화면(이 대화의 이력)만 켠다. */
  withInput = false,
): HistoryActivity[] => {
  if (entries.length === 0) return [];
  const sinceTs = entries[0].ts; // ASC — oldest.
  try {
    // 가지면 조상 대화의 도구 스텝도 **갈라진 시각까지** 이 대화 것으로 그린다(화면 메시지 범위와 같은 사슬 — `chatScreenSegments`).
    const scope = new Map<string, number>();
    if (scopeThreadKey !== undefined && scopeThreadKey !== "") {
      scope.set(scopeThreadKey, Number.POSITIVE_INFINITY);
      for (const a of lineageChain(SESSION_STORAGE_CHANNEL, scopeThreadKey)) scope.set(a.key, a.forkedAt);
    }
    // ★발행 순서로 훑는다 — `listEvents` 는 id DESC 다. 끝 이벤트의 출력을 **그 실행의** 시작 스텝에 붙이려면 순서가 필요하다.
    const raw = listEvents({
      types: ["llm.activity"], sinceTs, limit: 3000,
      ...(upperBounded ? { untilTs: entries[entries.length - 1].ts } : {}),
      ...(scope.size > 0 ? {
        threadScopes: [...scope].map(([threadKey, untilTs]) => ({
          threadKey,
          ...(Number.isFinite(untilTs) ? { untilTs } : {}),
        })),
      } : {}),
    }).reverse();
    const out = pairSteps(raw, (rawTk) =>
      // ★손 목록이 갈려 있었다 (2026-09-05 적대 검토) — 셋만 적어 `scheduler:`·`endpoint:`
      //  가 빠졌고, 그래서 스케줄·엔드포인트 도구 스텝이 채팅 이력에 섞였다. 코어 정본을 쓴다.
      isDerivedThread(rawTk) ? null // 파생 턴(잡·에이전트·스케줄·엔드포인트·게이트웨이) 스텝은 채팅 이력 아님.
      // 멀티세션 탭(ADR 2026-07-15) — 요청 threadKey 로 스코프해 entries 와 동일 계약 유지
      //  (안 하면 타 스레드 도구 스텝이 세션 이력에 샘 = 크로스세션 누수). 미지정=현행(전 스레드).
      //  가지면 조상의 스텝은 갈라진 시각까지만, 그리고 **이 대화의 키로** 그린다(메시지와 같은 키여야 인터리브된다).
      // 범위 판정은 LIMIT 전 SQL에서 끝났다. 여기서는 표시 키만 요청 가지로 바꾼다.
      : scope.size > 0 ? scopeThreadKey! : rawTk, { input: withInput });
    // ★ASC 로 돌려준다 (2026-07-30) — `entries`(ASC, 위 sinceTs 주석)와 **같은 방향**이어야
    //  한다. listEvents 는 `ORDER BY id DESC` 라(위에서 뒤집어 훑는다) 시각 기준으로 다시 맞춘다. 소비처는 ASC 를
    //  가정한다: `tabs.js` 의 진행 중 턴 분할이 배열 끝에서부터 seq 증가 구간을 되짚어
    //  "마지막 turn" 을 찾는다(DESC 면 가장 오래된 1건만 집어 재개가 깨진다).
    //  `groupMergedItems` 는 자체 정렬이라 무영향 — 즉 지금까지 이 뒤집힘이 드러난 곳이
    //  분할 로직 하나뿐이었고, 그마저 위 상한 컷 때문에 실행된 적이 없어 가려져 있었다.
    out.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    return out;
  } catch {
    return [];
  }
};

// endpoint × role 매핑 — contract §1.Q3 표 그대로.
// admin 은 모든 role 포함 (superset). dashboard V2 contract §1.Q3.
