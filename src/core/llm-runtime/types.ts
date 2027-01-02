/**
 * 영역 A SDK 인터페이스 contract (V2 진입 = 1 면).
 *
 * 진실 소스:
 *  - `docs/decisions/2026-05-17-llm-agnostic-vision.md` §3 (8 면 sketch)
 *  - `_workspace/region_a_abstract_architect_contract.md` §2 (V2 = 1 면 결정)
 *
 * V2 진입 면 = `run(input) → output` 1 시그니처. 나머지 7 면 (session resume /
 * 도구 실행 흐름 / MCP 등록 / permission / hook / 자동 발견 / stream fan-out) 은
 * 첫 어댑터 안쪽 캡슐화. V3 두 번째 어댑터 spike 시 면 추가 = additive 변경.
 */
import type { ReplayGuard } from "./replay-safety.js";
import type { TurnSpend } from "./turn-spend.js";
import type { ExecutorId } from "./executor-registry.js";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { Attachment, ChannelName, IncomingMessage, TurnOrigin } from "../../channels/types.js";
import type { WorkerNotifyDest } from "../worker-jobs.js";
import type { SteeringChannel } from "../steering.js";
import type { CodexTurnItem } from "../../store/memory.js";
import type { TurnMark } from "../../store/turn-marks.js";
import type { TurnTimingSummary } from "./adapters/_request-timing.js";

/**
 * «빠름» 의 **대가** — **어댑터**마다 모양이 다르다.
 *
 * ★키가 **어댑터**인 이유 (2026-09-11 적대 검토 P1). 처음엔 provider 이름(`codex`·
 *  `anthropic`)으로 잡았는데, `speed` 를 실제로 읽는 주체는 **어댑터**다. 사용자는
 *  `models.providers` 로 임의 이름을 claude 어댑터에 붙일 수 있어서 둘이 갈렸다 —
 *  `myclaude:claude-opus-5` 에 «빠름» 을 적으면 화면은 «이 provider 는 안 읽음» 이라고
 *  하는데 **실제로는 단가 2배가 청구됐다.** 오류 방향이 «안 나간다» 쪽이라 사용자가
 *  안심하고 켜 둔다 — 2026-09-10 P4(«없는 비용을 지어냄»)의 정확한 반대 방향이다.
 * ★어댑터로 키를 잡으면 **열거가 사라진다** — 새 provider 이름이 몇 개 생기든 어댑터는
 *  셋뿐이고, 판정이 `parseModelSpec().adapter` 한 곳에서 온다
 *  ([[feedback_hand_maintained_lists]]: 이름 열거를 판정 기준으로 바꾼다).
 *
 * - `credits` — 구독 크레딧을 그 배수로 소비한다(codex: 2.5배).
 * - `rate`    — 토큰 **단가**가 그 배수다(claude Opus 5 fast: $10/$50 vs 표준 $5/$25 = 2배).
 *
 * ★**축이 섞이지 않게 주의한다** (2026-09-11 적대 검토 N9). `rate` 는 **API 과금** 축의
 *  숫자다. 그런데 우리 claude 기본 경로는 **구독 OAuth** 이고, 거기서 5시간/7일 한도가
 *  2배로 닳는지는 **아무도 안 쟀다.** codex 쪽은 «크레딧» 으로 축을 구분해 뒀는데 claude
 *  쪽만 섞여 있었다 — 그래서 화면 문구를 «단가» 로 못박지 않고 «더 비싸다» 는 사실만
 *  말한다. 구독 한도 축을 실측하면 그때 단위를 나눠라.
 *
 * ★배수를 **한 곳에** 둔다 — 로그·화면이 각자 적으면 벤더가 바꿀 때 갈린다.
 *  낱말(«크레딧»/«단가»)은 화면이 정한다(계약에 한국어를 박으면 로케일이 갈린다).
 *
 * ★**`multiplier` 는 옵셔널이다** (2026-09-12, N6). 이 표는 두 가지를 답하는데 — ①이 어댑터가
 *  `speed` 를 **읽는가** ②대가가 **얼마인가** — 둘을 한 필드에 묶어 두면 «읽긴 읽는데 배수는
 *  아직 안 쟀다» 를 말할 방법이 없다. 그러면 남는 선택지가 둘 다 나쁘다: 숫자를 **지어내거나**
 *  (2026-09-10 P4 «없는 비용») 표에서 **빼거나**(2026-09-11 P1 «안 읽는다면서 돈은 나간다»).
 *  P1 방향이 특히 나쁘다 — 오류가 «안 나간다» 쪽이라 사용자가 안심하고 켜 둔다. 그래서 축을
 *  나눈다: **표에 있으면 읽는 것**이고, **배수는 잰 것만** 적는다.
 * ★`openai` 는 배수가 없다 — OpenAI 우선 처리는 모델마다 값이 다르고 **우리가 잰 적이 없다.**
 *  재고 나서 적어라. 안 잰 수를 사용자 대면 문구에 쓰는 것이 이 레포의 «단가 2배» 사고였다.
 */
export const SPEED_TIER_COST: Readonly<
  Record<string, { multiplier?: number; unit: "credits" | "rate" }>
> = {
  "codex-oauth": { multiplier: 2.5, unit: "credits" },
  claude: { multiplier: 2, unit: "rate" },
  // 읽는다(= 대가가 난다). 배수는 미측정 — 화면이 그 사실을 그대로 말한다.
  openai: { unit: "rate" },
};

export const claudeSpeedSettings = (
  speed: string | undefined,
): { settings?: { fastMode: true } } =>
  speed === "fast" ? { settings: { fastMode: true } } : {};

/**
 * Claude SDK `options.settings`(flag settings 층) **한 곳 조립** — 늘 끄는 것 · «빠름» · 자동 압축 창(2026-11-28).
 *
 * ★모두 같은 `settings` 객체에 산다. 따로 펼치면 뒤 것이 앞 것을 통째로 덮는다(빠름 + 압축 창을 같이
 *  적으면 한쪽이 조용히 죽는다). 그래서 `options` 리터럴은 이 함수 하나만 펼친다.
 * ★**늘 끄는 것 둘**(2026-12-30) — Claude 의 자동 기억(`MEMORY.md` 주입)과 claude.ai 계정에 연결한 MCP. 둘 다 티구클로에 등록하지 않은
 *  것이 Claude 로 답할 때만 끼어들었다. 기억 파일과 계정 설정은 건드리지 않는다. 근거·남은 범위: `docs/decisions/2026-12-30-claude-settings-isolation.md`.
 * ★`autoCompactWindow` 검증은 로더(`loadModelAutoCompactWindows`)가 한다 — 여기는 받은 값을 싣기만 한다.
 */
export const claudeFlagSettings = (
  speed: string | undefined,
  autoCompactWindow: number | undefined,
): { settings: { autoMemoryEnabled: false; disableClaudeAiConnectors: true; fastMode?: true; autoCompactWindow?: number } } => ({
  settings: {
    autoMemoryEnabled: false,
    disableClaudeAiConnectors: true,
    ...claudeSpeedSettings(speed).settings,
    ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
  },
});

/** 이 턴을 연 트리거 실행 — `RegionASdkInput.triggerRun`. `path` 는 감지한 경로(여럿이면 줄바꿈으로, 실행기가 개수를 바운드한다). */
export type TriggerRun =
  /**
   * 스케줄·타이머 실행. `once` = 한 번 울리는 타이머(울리면 지워진다) · `lateFrom` = 데몬이 꺼져 있어 **늦게** 실행(원래 시각 ms) ·
   *  `inOrigin` = 만든 대화 안에서 도는 실행(2026-10-20) · `wait` = 사용자가 할 일의 대기(`wait_path`)가 이어가는 실행(2026-12-26).
   */
  | { kind: "schedule"; id: number; once?: true; lateFrom?: number; inOrigin?: true; wait?: true }
  /** `inOrigin` = 감시를 **만든 대화 안**에서 도는 실행(2026-10-20) — 그 대화의 앞선 기록이 그대로 있다. 없으면 감시 전용 세션. */
  | { kind: "watch"; id: number; event: string; path: string; inOrigin?: true }
  /** 사용자가 다른 대화(`from` = 그 이름)에서 보낸 메시지를 받은 대화가 처리하는 턴(2026-12-26). */
  | { kind: "session"; id: number; from: string; inOrigin?: true };

/** 한 요청 몫으로 꺼낸 한 번짜리 안내 — 직전 선택지 질문 · 작업 보고 재전달 중. 없으면 빈 글. */
export interface OnceNotices {
  asked: string;
  recovering: string;
}

export interface RegionASdkInput {
  text: string;
  threadKey: string;
  /**
   * 턴 출처 — **진단 전용**(`TurnOrigin`). 라우터 또는 worker/subagent 실행 진입점에서 채운다.
   * 그 외 미지정 직접 호출은 `unknown`이며 본문·스레드 접두로 추정하지 않는다.
   * ★요청 payload 에 실리지 않는다.
   */
  turnOrigin?: TurnOrigin;
  /**
   * 이 턴은 **사용자 보고 기본 생략 허용**(2026-11-01 — `docs/decisions/2026-11-01-notify-owner-report-contract.md`). 라우터가
   *  `IncomingMessage.reportDefault === "omit"` 일 때만 싣는다. 어댑터는 이 턴에만 `report_to_user` 를 노출하고, 깨끗하게 끝났는데
   *  표시가 없으면 `reportOmitted` 를 싣고, 글 조각(활동·델타)에 `audience:"internal"` 을 단다. 요청 payload 에는 실리지 않는다.
   */
  reportOmittable?: true;
  /**
   * 이 턴을 **기다리는 사용자의 실채널·주소**(2026-11-19) — 라우터만 싣는다: 사람 턴(`capturesSessionChannelMeta`)이면 이 턴의 채널·주소,
   *  끼워넣기 잔여 재주입이면 남은 사람 입력의 좌표(`IncomingMessage.waiterReach`). «앞선 대화가 다 실리지 못했다» 안내의 받는 곳으로 이벤트에 실린다
   *  (`publishHistoryTrimmed`). 합성 턴(작업 완료·대화 안 예약·감시)은 기다리는 사람이 없고 주소도 세션 메타에서 꺼낸 것이라 없다.
   *  요청 payload 에는 실리지 않는다.
   */
  userWaiting?: { channel: ChannelName; address?: string };
  channel: ChannelName;
  /**
   * 신규(additive, 2026-07-15) — **세션-정체성 저장 채널** (채널/세션 분리 Phase 1,
   * ADR `docs/decisions/2026-07-15-channel-session-decoupling.md` §D1/§D4, 급소).
   *
   * `threadKey`(=세션 id)로 세션-정체성(resume=claude_session_id / transcript_index /
   * context boundary / model override)을 read/write 할 때 쓸 **canonical 채널**. 세션이
   * 채널 무관(#4)이 되려면 저장 채널이 인입 채널이 아니라 *세션의 함수(상수)* 여야 한다
   * → route() 가 채널 인입을 세션으로 정규화할 때 `SESSION_STORAGE_CHANNEL`(store 소유
   * 상수)을 실어보낸다. 그래야 텔레그램·CLI 인입이 기존 대시보드 기본 세션의 resume/
   * transcripts 를 **같은 행으로 계승**한다(파편화 0).
   *
   * ★미지정 → `channel` 폴백(회귀 0). 셀렉터 없는 채널을 세션으로 정규화하지 않는 경로
   * (스케줄러·매니저·서브에이전트·file-watch·엔드포인트·Phase 1 이전 채널)는 이 필드를 안
   * 채우므로 현행 (channel, threadKey) 키잉 그대로 — 라이브 데몬 비파괴.
   *
   * ★§0/2분리: 이건 *저장 정체성* 채널일 뿐. 표시·감사(llm.activity/delta payload,
   * turn_done/error, prompt-assembly 좌표)는 `channel`(실채널) 유지 — 대시보드가
   * "텔레그램 경유" 를 알게. 어댑터는 이 값으로 채널 정체성을 분기하지 않는다(LLM-agnostic).
   */
  sessionChannel?: ChannelName;
  /**
   * **이 턴의 모델 선택을 라우터가 읽은 대화 좌표** (2026-12-03, `docs/decisions/2026-12-03-model-profile-tool.md` §2-1).
   * 라우터만 싣는다 — 세션 정규화된 **사람의 대화**(`isHumanSessionKey`)일 때만. 어댑터는 그대로 `model-settings` 서버에 넘기고
   *  `model_profile` 이 «이 대화» 의 조회·선택에 쓴다(모델 인자로 받지 않는다). 없으면(전용 스케줄·감시·엔드포인트·매니저 등
   *  선택을 읽지 않는 실행) 그 도구는 대화 선택을 무변경 거절한다. 요청 payload 에 실리지 않는다.
   */
  modelSelection?: { channel: ChannelName; sessionId: string };
  /**
   * **이 턴이 시작할 때의 모델 선택이 지금도 그대로인가** (2026-12-26). `modelSelection` 과 같은 때 라우터가 싣고, 라우터 없이 기본 풀을 쓰는 턴은 공통 경로(`runRegionA`)가 싣는다. 턴이 끝난 뒤 늦게 도는
   *  이력 정리가 «그사이 모델을 바꿨나» 를 묻는다(`compactHistoryAfterTurn`). 없으면 비교하지 않는다(호출자가 풀을 정해 준 파생 스레드).
   */
  modelUnchanged?: () => boolean;
  /**
   * 신규(additive, 2026-07-15) — **배달 좌표(delivery address)** (채널/세션 분리 §D3).
   * telegram=chatId, http=threadKey 등 이 인입의 outbound 목적지. 세션 id 를 파싱해
   * 좌표를 도출하던 것(extractTelegramChatId/deriveTargetFromThreadKey)을 대체하는
   * **캡처된 메타**. 매니저 완료 통지 등 비동기 outbound 가 세션 id(=이제 채널 무관 dashboard:*)
   * 를 파싱해도 텔레그램 chatId 를 못 얻으므로, 인입 시점 좌표를 여기로 운반해
   * `notifyDestFromCoords` 가 파싱 대신 이 값을 우선 쓴다(파싱은 폴백 보존, 회귀 0).
   * 미지정(Phase 1 이전·좌표 없는 채널) → 기존 threadKey 파싱 폴백.
   */
  channelAddress?: string;
  /**
   * 멀티모달 입력 V1 (additive) — 사용자가 채널로 보낸 첨부(이미지/문서/음성 등).
   * 운반 타입(`Attachment`)은 SDK 비종속 — path+메타(kind/mime/크기/caption)만.
   * 어댑터는 formatAttachments() 로 placeholder text 를 prompt 에 prepend 하고,
   * 비서가 native file 도구(claude=Read, codex=file-ops MCP read)로 절대경로를 읽는다.
   * 미지정/빈 배열 = 현행 text-only 경로 (회귀 0). native vision 은 V1.1 (어댑터 경계 안).
   */
  attachments?: Attachment[];
  /**
   * 영역 A SDK 가 작업할 cwd. 미지정 시 어댑터가 process.cwd() default
   * (Phase 2 동작 보존).
   */
  cwd?: string;
  /**
   * 호출자가 주입하는 추가 MCP server map. memory 는 어댑터 내장.
   * scheduler 등 plugin MCP server 가 부팅 시 등록되어 router 에서 전달
   * (scheduler v1 §8.1 대안 C 보존).
   *
   * 추상화 leak (의도) — `McpSdkServerConfigWithInstance` 는 Claude Agent SDK 타입.
   * V2 진입 = 그대로 두기 (contract §2.4). V3 두 번째 어댑터 spike 결과 다른 SDK 가
   * 호환되지 않는 shape 가지면 정규화 층 신규.
   */
  extraMcpServers?: Record<string, McpSdkServerConfigWithInstance>;
  /**
   * V7.2.b — sub-agent 중첩 실행 깊이. top-level turn = 0 (또는 undefined),
   * spawn_agent 로 실행되는 child turn = 1. depth ≥ 1 인 turn 에는
   * spawn_agent 도구를 등록하지 않아 재spawn 을 물리적으로 차단 (depth 1 제한).
   * OpenClaw `subagent-spawn.ts` 의 maxSpawnDepth 가드를 *도구 가용성* 으로 단순화.
   */
  subagentDepth?: number;
  /**
   * 신규(additive, 2026-06-17) — 백그라운드 매니저 중첩 깊이. 메인(채널) turn = 0
   * (또는 undefined), `spawn_worker`(run_in_background) 로 실행되는 매니저 작업 turn = 1.
   * depth ≥ 1 인 turn 에는 run_in_background/list_workers 도구를 등록하지 않아
   * 매니저가 또 매니저를 발사하는 것을 물리적으로 차단(무한 매니저 봉쇄, W-I5).
   * subagentDepth 와 동형 메커니즘(도구 가용성 가드) — 직교(매니저 안의 spawn_agent 블로킹
   * 위임은 허용). architect contract `_workspace/background-worker_architect.md` §2·§9-a.
   */
  workerDepth?: number;
  /**
   * 사용할 모델 (provider 별 모델명, 예 "gpt-5.5" / "claude-opus-4-7").
   * facade 가 `provider:model` 스펙에서 추출해 주입. 미지정 시 어댑터 디폴트
   * (codex=env/gpt-5.5, claude=SDK 디폴트). provider→어댑터 매핑은 facade 책임.
   */
  model?: string;
  /**
   * 신규(additive, 2026-06-15) — provider id (예 "openai"/"ollama"/"google").
   * facade(runPool)가 spec.provider 를 운반. openai 어댑터가 resolveProviderConn 으로
   * baseURL/apiKey 를 self-lookup 하는 데 사용. claude/codex 어댑터는 무시(읽지 않음).
   * 미지정 = openai 어댑터의 경우 정품 OpenAI 경로(현행 회귀 0).
   */
  provider?: string;
  /**
   * 신규(additive, 2026-08-24) — **모델 프로파일이 정한** 추론 강도. 풀 원소
   * (`{model, reasoning}`)에서 실려 온다. 어댑터는 이 값을 `resolveReasoningEffort`
   * (전역 `models.reasoning` → 카탈로그 기본)보다 **우선** 쓴다 — 좁은 것이 이긴다.
   * 미지정 = 종전 동작(회귀 0). 유효값 검증 없음 — 판정은 API 가 한다(codex·claude 동일 규칙).
   */
  reasoning?: string;
  /**
   * 신규(additive, 2026-09-10) — **모델 프로파일이 정한** 속도 티어. 풀 원소
   * (`{model, speed:"fast"}`)에서 실려 온다. 미지정 = 종전 동작(회귀 0).
   *
   * ★어휘를 중립으로 둔다: `service_tier` 는 OpenAI 낱말이고, 그걸 공용 계약에 박으면
   *  다른 provider 를 붙일 때 남의 벤더 말을 쓰게 된다. 여기선 «빠르게» 라는 **의도**만
   *  운반하고, 그걸 무엇으로 부르는지는 어댑터가 정한다(codex → `service_tier:"priority"`).
   *  값을 읽지 않는 어댑터는 그냥 무시한다 — 다만 **`reasoning` 과 같은 모양이 아니다**
   *  (2026-09-10 적대 검토 P4 정정): `reasoning` 은 세 어댑터가 **전부** 읽고 codex 만
   *  기본값을 갖는 반면, `speed` 는 **codex·claude 어댑터만** 읽는다(openai 는 아직 안
   *  읽는다 — 못 하는 게 아니라 안 한 것이다). 그래서 «어느 **어댑터**가 이걸 실제로
   *  쓰는가» 를 `SPEED_TIER_COST` 한 곳에 적어 두고, 화면이 없는 비용을 지어내거나
   *  (로컬 ollama 에 «크레딧 2.5배») 있는 비용을 숨기지(사용자 정의 provider 가 claude
   *  어댑터를 타는데 «안 읽음») 않게 한다.
   * ★공짜가 아니다: 속도는 1.5배인데 **크레딧은 2.5배** 나간다(공식 문서
   *  learn.chatgpt.com/docs/agent-configuration/speed, 2026-09-10 확인). 그래서
   *  **기본은 꺼짐**이고, 프로파일에 적었을 때만 켜진다.
   */
  speed?: "fast";
  /**
   * 아웃바운드 첨부 전송 클로저 — 채널 원본(IncomingMessage.sendAttachment)을 router가 주입.
   * send_file MCP 도구가 호출. 미지정(스케줄러 등 비채널 turn) 이면 도구가 미지원 안내.
   * ★계약은 채널 선언 **한 곳**을 가리킨다 — 두 벌로 적으면 갈린다(`unavailable` 표식을 더하며 정리, 2026-09-27).
   */
  sendAttachment?: IncomingMessage["sendAttachment"];
  /**
   * 신규(additive, 2026-06-25, 축1) — 객관식 선택지 제시 클로저. 채널 원본
   * (IncomingMessage.presentOptions)을 router 가 sendAttachment 와 *동일 경로*로 주입.
   * prompt_options MCP 도구가 호출. 미지정(미지원 채널·비채널 turn) = 도구가 graceful
   * 텍스트 안내. ★비차단 — 렌더만 하고 즉시 반환, 사용자 선택은 다음 인바운드 메시지.
   * 어댑터는 이 필드를 *값으로* createPromptOptionsMcpServer 에 주입만(읽어 분기 0,
   * LLM-agnostic). claude·codex 양쪽 동일 등록 = #2 parity 하드게이트.
   */
  presentOptions?: IncomingMessage["presentOptions"];
  /**
   * 신규(additive, 2026-06-15) — 이 turn 에 등록할 도구 정책. 어댑터 무관 *추상 신호*.
   * spawn_agent 가 agent.md `tools` 필드를 정규화해 주입.
   *  - 미지정(undefined): 현행 = 전체 도구 (회귀 0).
   *  - { mode: "none" }: 도구 0 (lean 단순작업·도구 미지원 모델 graceful).
   *  - { mode: "allow", names: string[] }: allowlist (Claude Code tools 답습).
   * 어댑터가 자기 도구 집합(claude builtin / codex·openai MCP)에서 이 신호로
   * 필터. 도구명 매핑은 *어댑터 안*에서 (추상 누수 0 — childInput 은 중립 신호만).
   * 본 라운드 구현 범위는 mode:"none" 강제. mode:"allow" 정밀 필터는 후속(YAGNI) —
   * 미지원 시 안전 degrade(전체 또는 none). (architect contract §2a, I-2·I-3)
   */
  toolPolicy?: { mode: "none" } | { mode: "allow"; names: string[] };
  /**
   * 신규(additive, 2026-06-15) — lean child 의 컨텍스트 생략 신호. 어댑터 무관.
   *  - 미지정/false: 현행 = retrieveContext + memoryIndex prepend (회귀 0).
   *  - true: 메모리 스니펫·인덱스 prepend 생략 (단순 텍스트 작업 child).
   * persona(SYSTEM/AGENT)는 영향 없음 — 불변식 I-4. memory MCP *도구*는
   * toolPolicy 가 따로 관할(직교, I-5). (architect contract §2c)
   */
  leanMemory?: boolean;
  /**
   * 신규(additive, 2026-06-17) — 2층 턴 타임아웃 신호. 핸들러가 턴당 AbortController
   * 를 만들어 signal 을 route→runRegionA→어댑터로 운반한다. 어댑터는 자기 1층 idle
   * AbortController 와 OR 결합(linkAbort) — 둘 중 하나 abort 시 LLM 호출/도구 실행
   * 중단. 미지정(스케줄러 등 비채널 turn) = 백스톱 없음(현행 회귀 0, TT-I7).
   * 1층(idle, iteration 단위)과 직교 — 본 신호는 턴 전체 wall-clock.
   * abort reason 은 TurnTimeoutError(turn-timeout.ts) — isModelRejected 비매칭(TT-I3).
   */
  abortSignal?: AbortSignal;
  /**
   * **논리 턴 하나가 공유하는 replay 금지 상태** (2026-09-14, `replay-safety.ts`).
   *
   * ★도구 실행은 어댑터 **안**에서 일어나는데 모델 후보 전환은 `runPool` **밖**에서 한다.
   *  그래서 예외를 받은 풀이 «이미 부작용이 시작됐는지» 를 알 방법이 이것뿐이다. 같은
   *  객체를 모든 후보와 **어댑터 내부 재시작**(claude fresh · openai no-tools)에 넘겨야
   *  «한 논리 턴» 이 성립한다 — 새로 만들면 그 순간 판정이 리셋된다.
   * ★결과 객체가 아니라 **여기**에 싣는 이유: 예외로 끝나는 턴엔 결과가 없다.
   */
  replay?: ReplayGuard;
  /** **논리 턴이 시작할 때의 초기화 경계** — `replay` 와 같은 자리에서 정한다. 폴백한 어댑터가 시작한 때를 기준으로 삼으면 도중의 `/clear` 를 못 본다. */
  turnBoundary?: number;
  /**
   * **이 요청이 꺼낸 한 번짜리 안내** (2026-12-30) — `runRegionA` 가 시작할 때 한 번 채우고 모든 후보가 같은 값을 쓴다. 이 입력과 함께
   *  사라지므로 다음 요청·다른 대화로 새지 않는다. 어댑터는 `formatConversationContext(input)` 로 넘기기만 한다.
   */
  onceNotices?: OnceNotices;
  /** 이 요청의 글에 답한 질문 카드가 이미 있다(`IncomingMessage.promptAnswer`) — 대화의 «직전 질문» 을 싣지도 꺼내지도 않는다. */
  answersPrompt?: true;
  /** 이 요청을 연 메시지가 들고 온 회수 안내(`IncomingMessage.recoveryNotice`) — `takeOnceNotices` 만 본다. */
  recoveryNotice?: import("../job-report-delivery.js").RecoveryNotice;
  /**
   * 신규(additive, 2026-06-22) — *내부 단발* 호출 플래그. 코어의 내부 호출(웹 본문 추출·매니저 진행
   * 요약 등)이 작은 일을 현재 활성 어댑터로 돌릴 때 세팅한다.
   *
   * true 일 때 facade(runPool)가:
   *  1. llm.turn_done / llm.turn_error 를 **발행하지 않음** (관측 입력에서 제외 — 내부 호출이
   *     사용자 턴처럼 집계되거나, 그 이벤트를 구독하는 쪽이 다시 내부 호출을 부르는 루프를 막는다).
   *  2. persistOutput 을 **건너뜀** (transcripts/sessions 미오염 — 분류는 대화가 아니다).
   *
   * 어댑터는 이 필드를 읽지 않는다(LLM-agnostic — facade 단일 지점에서만 분기). 모델 선택·
   * 폴백·provider 해석은 일반 turn 과 *동일* 코드(runPool/resolveModelSpecs)를 타므로
   * 어댑터 락인 0. 미지정/false = 현행(회귀 0).
   */
  internal?: boolean;
  /**
   * 신규(additive, 2026-07-09) — **중립 시스템 프롬프트 override** (LLM 게이트웨이용).
   * 지정 시(빈 문자열 포함) 어댑터는 tiguclaw 작동헌법(REGION_A_SYSTEM_PROMPT)·AGENT.md
   * 페르소나·SYSTEM.md·메모리/스킬 인덱스 등 **모든 tiguclaw context prefix 를 넣지 않고**
   * 이 값만 시스템 프롬프트로 쓴다. 앱이 자기 system 메시지를 그대로 쓰게(비서 페르소나 누수 0).
   * 미지정 = 현행(SYSTEM_PROMPT + 전체 context, 회귀 0). 3어댑터 동형 처리.
   */
  systemPromptOverride?: string;
  /**
   * 신규(additive, 2026-06-24) — 이 turn 이 발사하는 백그라운드 매니저의 완료/실패 *통지
   * 목적지*. generic 좌표(`WorkerNotifyDest` = {channel, target}) — 코어 소유, scheduler 무관.
   *
   * 채우는 주체: 비채널 트리거 플러그인(예 scheduler runner)이 자신이 아는 dest
   * (schedule.destChannel/destTarget)를 주입한다. 텔레그램 등 채널 직접 발화 turn 은
   * 미지정(undefined) — 그 경우 매니저는 job.channel/threadKey 폴백으로 통지(회귀 0).
   *
   * 읽는 주체: ★어댑터는 이 필드를 읽지 않는다(LLM-agnostic — 통지 라우팅은 daemon 경계,
   * 모델 무관·claude/codex/openai 동일 동작·어댑터 분기 0). 코어·도구 쪽 둘:
   *  ①매니저 발사 도구(run_in_background, worker-registry.ts)가 parentInput.notifyDest 를 읽어
   *   startWorkerJob 으로 잡에 박는다 → onWorkerComplete 가 이 generic dest 로 dispatch.
   *  ②코어의 **턴 밖 통지**(쿨다운 알림, llm-runtime/index.ts)가 좌표로 쓴다.
   *
   * ★이름은 "매니저 통지" 지만 실제 의미는 **이 턴의 사람 도달 좌표**다 (2026-08-06 확장).
   *  ②를 안 쓰던 동안 스케줄 턴의 한도 알림이 `channel="scheduler"`(발송 채널이 아니라
   *  트리거 이름)로 나가 조용히 미배달됐다. 비채널 트리거 턴에서 사람에게 뭔가 보낼 일이
   *  생기면 `input.channel` 이 아니라 **이 필드부터** 봐라.
   *
   * 멀티모달 attachments(텍스트 prepend)·sendAttachment(아웃바운드 클로저)와 직교 —
   * 이건 *통지의 라우팅 좌표* 일 뿐 prompt·전송 클로저와 무관.
   */
  notifyDest?: WorkerNotifyDest;
  /**
   * 이 턴의 메시지가 egress 사본을 껐다(`IncomingMessage.noEgress`, 2026-12-15) — `notifyDest` 와 같은 운반.
   *  어댑터는 읽지 않는다. 매니저·분리 서브 발사부가 잡에 기록해, 그 잡의 보고(완료 합성 턴·실패 통지 사본)가 같은 제한을 따른다.
   */
  noEgress?: true;
  /**
   * 이 턴이 **등록된 트리거의 발화 그 자체**다 — 채우는 주체는 그 트리거의 실행기 하나(스케줄러·파일 감시). 대화 컨텍스트가
   * «이 턴은 무엇의 실행인가» 를 말하는 유일한 근거다(`formatConversationContext`).
   * ★같은 세션의 다른 턴(매니저 완료 턴·선택지 답)은 채우지 않는다 — 그 턴의 지시문은 트리거 지시가 아니다. 자식 턴(매니저·
   *  서브에이전트)에도 전파하지 않는다.
   * ★종류마다 뜻이 다르다: `schedule` 은 헌법 «홈 밖·위험 경로» ④ 면제의 근거다(2026-10-02). `watch` 는 **사실만** 말한다 —
   *  파일 변경이 이 실행의 원인이고, 변경만으로 누가·왜 바꿨는지는 모른다(2026-10-19 외부 설치본: 작업자 기록을 «사용자 재제출» 로
   *  읽고 결정을 뒤집어 보고). ④ 면제는 감시에 넓히지 않는다(헌법이 정기 스케줄만 말한다).
   * 종전 `scheduleRun?: number` 를 합쳤다 — 두 표시가 따로 있으면 같은 판단이 두 갈래고 둘 다 붙는 상태가 생긴다.
   */
  triggerRun?: TriggerRun;
  /**
   * 신규(additive, 2026-07-16) — **진행 중 턴에 끼워넣을 사용자 steering 소스**(채널·LLM 무관).
   * ADR `docs/decisions/2026-07-16-midturn-steering.md` §4. 핸들러가 turn 별 SteeringChannel
   * 을 만들어 주입(inflightTurns 자매 레지스트리). 어댑터는 이 필드를 *값으로* 소비만 —
   * 읽어서 채널/모델 분기 0(#2). 소비 idiom 은 어댑터별(claude=stream·codex/openai=drain)이나
   * 계약(다음 model-call 경계 append)은 동일 = 인터페이스 parity 하드게이트.
   *
   * ★미지정 → 주입 없음(회귀 0). 스케줄러·매니저·서브에이전트·비대화 turn 및 STEERING_ENABLED
   * off(기본) = 이 필드를 안 채움 = 현행 route input 바이트 동일. P0 = 계약·프리미티브·개입점만;
   * 어댑터 소비(drain/stream)는 P1(codex→openai→claude) 범위.
   */
  steering?: SteeringChannel;
  /**
   * 신규(additive, 2026-07-25) — **caller-supplied 함수 스키마 패스스루** (LLM 게이트웨이
   * 함수콜, ADR `docs/decisions/2026-07-25-llm-gateway-openrouter-scope.md` §Decision-5).
   * `toolPolicy`(tiguclaw 내장 도구 allowlist)와 시맨틱이 다르다 — 이 스키마들은 tiguclaw 가
   * *실행하지 않고* 모델에게 제시만 한다. 모델이 하나를 고르면 실행 대신
   * `RegionASdkOutput.externalToolCalls` 로 그대로 caller 에 반환. 미지정 = 현행(회귀 0).
   * 세 어댑터가 각자 SDK 별 방식으로 "제시하되 실행 가로채기"를 구현(#2 parity, region 소유).
   */
  externalTools?: Array<{ name: string; description?: string; parameters: unknown }>;
  /**
   * 신규(additive, 2026-07-25) — externalTools 와 짝(같은 ADR). OpenAI `tool_choice` 그대로:
   * "auto"=모델 재량, "none"=이번 turn 무시, "required"=반드시 하나 호출,
   * `{name}`=특정 함수 강제. 미지정 = "auto" 와 동형(어댑터 디폴트).
   */
  externalToolChoice?: "auto" | "none" | "required" | { name: string };
}

/**
 * 한 시도의 컨텍스트 기준(`RegionASdkOutput.contextPolicy`). 단위를 섞지 않는다 — 창은 토큰, 이력 요약 발동은 글자.
 *  - `sdk`: Claude SDK 가 스스로 접는다. 정확한 발동 지점은 SDK 내부 판정이라 모른다(유효 창은 그 판정의 기준으로만 넘긴다).
 *  - `history`: 우리 이력 요약(Codex·OpenAI). 미요약 이력이 `triggerChars`(글자)를 넘으면 접고, 접은 뒤 `keepPercent`% 를 남긴다.
 *    `triggerChars` 는 이 요청의 예산으로 잰 값이다(이력 조립 전에 실패했으면 null).
 */
export interface TurnContextPolicy {
  /** 이 요청에 실제로 적용한 창(토큰) — Claude `autoCompactWindow`, Codex·OpenAI `compactWindowTokens`. 없으면 null. */
  effectiveWindowTokens: number | null;
  compaction: { kind: "sdk" } | { kind: "history"; triggerChars: number | null; keepPercent: number };
}

export interface RegionASdkOutput {
  text: string;
  /**
   * V5 — 어댑터가 자기 session id 박음 (claude = SDK 보고, 다른 어댑터 = 자체 uuid).
   * runRegionA 가 이 값 보고 saveSession 자동 호출.
   */
  sessionId?: string;
  /** 사용 모델 — saveSession 저장용. */
  model?: string | null;
  /**
   * **이 턴의 추론 강도** (2026-09-29). 상대가 알려 준 실제 값(Claude 훅 `effort` · `ExecutorSession.applied`)이 먼저고, 없으면
   *  요청에 실은 값이다. 둘 다 없으면 `REASONING_NOT_SENT`("default" — 화면이 «강도 기본» 으로 읽는다).
   * ★화면·기록이 설정을 다시 읽어 계산하지 않는다 — 턴 도중 설정이 바뀌거나 어댑터마다 해석이 다르면 갈린다.
   */
  reasoning?: string;
  /** sysprompt hash — claude 어댑터만 (fingerprint 가드). */
  systemPromptHash?: string | null;
  /**
   * **이 턴에 새로 생긴 도구 항목**(Responses 항목 JSON: 도구 호출·출력·중간 메시지) — 턴 간 도구 기억
   * (2026-09-27). 퍼사드가 비서 답 행에 묶어 저장하고, 다음 턴 이력이 되살린다. 이력을 우리가 주입하는
   * 어댑터만 채운다(지금은 codex). claude 는 SDK 가 도구 결과까지 이어 주므로 비운다.
   * ★정상 완료 턴만 남는다(퍼사드가 성공·비어 있지 않은 답일 때만 저장) — 실패·취소 턴의 도구 작업은 이번 범위 밖.
   */
  turnItems?: CodexTurnItem[];
  /**
   * **이 턴에 실제로 보낸 사용자 메시지**(휘발 블록 포함, 2026-09-28) — 퍼사드가 사용자 행에 묶어 저장하고 다음 턴 이력이
   * 그대로 되살린다. 그래야 다음 요청이 이번 요청의 **연장**이 되어 이력이 캐시를 탄다(`CodexTurn.sent`). 이력을 우리가
   * 주입하는 어댑터만 채운다(지금은 codex).
   */
  sentUserText?: string;
  /**
   * SDK 자체 jsonl 경로 — claude 어댑터만 (`~/.claude/projects/.../sid.jsonl`).
   * 있으면 jsonl catch-up 진실 소스, 없으면 runRegionA 가 transcripts INSERT 직접.
   */
  jsonlPath?: string;
  /**
   * 이 턴의 마지막 **최상위** assistant 메시지 uuid — claude 어댑터만(하위 에이전트·사이드체인 제외). 퍼사드가 적재 기록의
   *  «마지막으로 적재한 메시지 uuid» 와 맞춰 본 뒤에만 완료 턴 표식의 Claude 체크포인트로 쓴다(메시지 지점 가지치기, 2026-10-15).
   */
  lastMessageUuid?: string;
  /**
   * **완료 턴 표식** — 퍼사드가 이 턴의 저장을 확인한 뒤에만 채운다(`store/turn-marks.ts`). `channel.message.out` 으로 화면 기록에
   *  같이 남아 «여기까지로 갈라내기» 의 좌표가 된다. 어댑터는 채우지 않는다.
   */
  turn?: TurnMark;
  /**
   * 신규 (additive) — 이 turn 응답을 트리거 메시지 직접 답글로 마킹.
   * 비서가 reply_to_current_message() 도구를 호출했을 때만 true.
   * 추상적 의도 — 채널이 렌더(telegram=reply_parameters, 그 외 no-op).
   */
  replyToTrigger?: boolean;
  /**
   * 사용자 보고 **생략 증명**(2026-11-01) — 입력이 `reportOmittable` 이고, 모델이 `report_to_user` 를 부르지 않았고, 이 시도가 **깨끗하게**
   *  끝났을 때만 어댑터가 싣는다(흡수된 실패·대체 문구·패스스루·도구 없는 재시도·선택지를 못 전달해 텍스트로 대신 물은 질문이 남은 시도엔 없음). 어댑터 반환 뒤 호스트가 사용자에게 갈 안내를
   *  본문에 덧붙이면 그 자리가 이 필드를 지운다(`runRegionA` 폴백 안내). 소비는 핸들러 한 곳 — 허용 없는 메시지면 무시한다.
   */
  reportOmitted?: true;
  /**
   * **정상 선택지 종료**(2026-11-17) — 이 턴은 사용자에게 보일 글 없이 설계상 턴을 끝내는 도구(`TURN_ENDING_TOOLS` — 선택지)만 돌고
   *  정상으로 끝났다. 어댑터가 최종 답 선택과 **같은 판정**(`pickVisibleAnswer`·`needsClosingReport`)으로만 싣는다. 퍼사드는 이 표식으로
   *  본문이 비어도 대화 기록·세션 연결을 저장한다(제안 태그 유무와 무관 — `persistOutput`). 채널 송신 여부와는 독립이다.
   */
  choiceEnd?: true;
  /**
   * **건넬 것이 없는 종료**(2026-12-18) — 이 턴은 사용자에게 보일 글도, 실행한 도구도 없이 정상 형식으로 끝났다(빈 글·공백뿐인 글).
   *  어댑터가 최종 답 선택과 **같은 판정**(`pickVisibleAnswer`)으로만 싣는다 — 도구가 하나라도 돌았거나(첨부·선택지·작업), 앱 도구 호출을
   *  돌려주거나(`externalToolCalls`), 앞 답을 이어 받은 턴이면 없다. 퍼사드는 이 턴을 대화 기록에 저장하지 않고(`persistOutput`),
   *  채널 출구는 실제로 나갈 글도 없을 때 «전달됨» 대신 실패로 올린다(`deliverTurnReply`). 모델을 다시 부르는 재료가 아니다.
   */
  emptyAnswer?: true;
  /**
   * **도구 없이 답했다**(2026-12-11) — 도구를 받기로 한 턴인데 모델이 첫 요청에서 도구를 거부해(도구 미지원) 어댑터가 도구 없이
   *  다시 물어 받은 답이다. 퍼사드(`runPool`)가 저장 **뒤** 사용자에게 갈 본문에 안내를 한 번 붙인다(모델 기록엔 안 들어간다).
   *  도구를 이미 부른 뒤의 거부는 이 표식으로 오지 않는다 — 어댑터가 부분 실패로 던진다.
   */
  toolsDropped?: true;
  /**
   * **퍼사드가 본문 끝에 덧붙인 런타임 안내 — 그 글자 그대로**(2026-12-11). `text` 에는 이미 `\n\n` + 이 글이 붙어 있다(채널 답·작업자 결과는
   *  `text` 하나만 쓰면 된다). 대화 기록 화면은 이 값으로 본문과 갈라 **시스템 통지 행**으로 따로 남긴다(`deliverTurnReply`) — 본문 행 상한(5만 자)에
   *  잘리지 않고, 세그먼트로 이미 그린 답 행이 버려져도 실시간 화면에서 사라지지 않게.
   */
  runtimeNotice?: string;
  /**
   * 인라인 다음-메시지 제안 (2026-08-25) — 모델이 답변 꼬리에 `<next-message>` 로 붙인 한 줄.
   * ★`text` 에서는 **이미 제거돼 있다**(`callAdapter` 반환 직후, persist·publish 보다 앞).
   *  어댑터는 이 필드를 모른다 — 코어가 한 곳에서 뜯는다(LLM-agnostic).
   *  모델이 안 붙였으면 미지정. 그건 실패가 아니라 "확신 없음"이다.
   */
  nextSuggestion?: string;
  /**
   * 요청별 벽시계 분해의 턴 요약 (2026-10-03) — `[*-turn-end]` 줄과 **같은 값**(`_request-timing.ts`).
   * facade 가 `llm.turn_done` 에 그대로 싣는다 — 로그만이 아니라 DB 로도 남아 나중에 «어디서 시간을 썼나» 를 조회할 재료.
   */
  timing?: TurnTimingSummary;
  /**
   * **이 시도에서 어댑터가 확정한 컨텍스트 기준**(2026-12-19, «현재 세션 컨텍스트») — 요청에 실제로 쓴 창과 압축 발동 조건을 그대로 싣는다.
   *  퍼사드는 저장에 성공한 시도의 이 값만 기록한다. ★응답 뒤 설정을 다시 읽어 만들지 않는다 — 요청 중 설정이 바뀌거나 보고된 모델명이
   *  풀 표기와 다르면 다른 기준이 나온다. 어댑터가 싣지 않으면 «기준 모름»(입력만 표시)이다.
   */
  contextPolicy?: TurnContextPolicy;
  /**
   * 신규 (additive, /status 개편) — 이 turn 의 토큰 사용량. 세 어댑터 공통 형상.
   * 어댑터가 *이미 받는* result/SSE 에서 추출 (추가 호출 0). 미캡처 시 미지정.
   * ★두 축을 **분리**한다 (2026-07-30, 세 어댑터 공통 계약):
   *   `inputTokens`/`cachedTokens` = **마지막 API 호출 1회** ("얼마나 찼나" — /status 컨텍스트 %)
   *   `*Total`                     = **턴 전체 합계**       (진짜 비용·진짜 적중률)
   *  섞으면 조용히 틀린다 — claude 가 누적합을 inputTokens 에 넣었을 때 실측 한 턴이
   *  cachedTokens=10,182,800(200K 창의 50.9배)이라 /status 가 "컨텍스트 ~3293%" 를 띄웠다.
   *  ★캐시 읽기 포함 여부도 통일: 셋 다 "이 호출이 실제로 먹은 입력"(비캐시+캐시읽기+캐시생성).
   *   Anthropic 원값은 캐시 읽기를 빼고 주므로 어댑터가 더해서 올린다.
   *  - claude: assistant 메시지 usage(호출 단위) + result `modelUsage`(누적) → Total.
   *  - codex: 마지막 turn 의 `response.completed` usage + iteration 합계 → Total.
   *  - openai: RunContext.usage(run 누적) — 미보고 빈번 → 생략.
   */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    /** SDK가 보고한 요청 횟수. 토큰이 누적인지 여부와 독립이다. */
    requests?: number;
    /** 전송을 시도했지만 사용량을 얻지 못한 요청. 과금 0을 뜻하지 않는다. */
    unreportedRequests?: number;
    /**
     * ★prefix 캐시 적중 입력 토큰 (2026-07-26, additive). 어댑터가 보고할 때만.
     * inputTokens 중 **재전송이지만 캐시로 처리된 몫** — 실효 비용은 (input - cached).
     * codex 처럼 매 반복 전체 재전송하는 루프에서 이 값이 곧 효율 지표다. 미보고 = 생략.
     */
    cachedTokens?: number;
    /**
     * ★턴 전체 합계 (2026-07-26, additive) — 도구 루프가 2회 이상 돈 턴에만 채운다.
     * codex 는 resume 이 없어 **매 iteration 마다 누적 입력을 통째로 재전송**한다.
     * 위 inputTokens 는 *마지막 한 번*이라 턴의 실제 비용을 iteration 수만큼
     * 과소평가한다. 진짜 비용·진짜 캐시 적중률은 이 합계 기준이다.
     */
    iterations?: number;
    inputTokensTotal?: number;
    /** 턴 전체 출력 합계 — inputTokensTotal 과 대칭(2026-08-09). */
    outputTokensTotal?: number;
    cachedTokensTotal?: number;
    /** 요청 경계가 확인된 원본 관측분. 누적값을 요청 한 건으로 변환하지 않는다. */
    requestUsageEntries?: RequestUsageEntry[];
    /**
     * **마지막 호출의 사용량을 관측했다고 증명할 수 없다** (2026-10-19, 아스트라 인계). 그러면 위 `inputTokens`·`outputTokens`·`cachedTokens` 는
     * 마지막 호출 값이 아니다(마지막으로 **관측한** 요청이거나 합계) — «현재 컨텍스트» 로 쓰지 마라. 소비처(세션 저장·턴 기록·캐시 경고)는 이 표시를 본다.
     * 합계(`*Total`)와 요청별 원장은 그대로 유효하다(못 받은 요청이 있으면 `unreportedRequests` 만큼 하한이다).
     */
    lastCallUnknown?: true;
    /**
     * 위 값은 **턴 합계 하나**이고 그 안에서 모델을 몇 번 불렀는지는 모른다(외부 실행기, 2026-12-23). 집계는 토큰만 더하고 요청 수로 세지 않는다.
     */
    turnTotal?: true;
  };
  /** 어느 모델이 돌았는지 모른다(외부 실행기가 답한 모델도, 세션에 걸린 모델도 알려주지 않았다) — 요청한 모델로 채워 «실제값» 처럼 적지 않는다. */
  modelUnknown?: true;
  /**
   * 신규 (additive) — 세션 모델 override(opts.specs 단일 spec)가 런타임에 거부되어
   * env 풀로 자동 폴백했음을 호출자에게 알리는 신호. facade(runRegionA)만 세팅한다.
   * 어댑터 무관 — facade 단일 지점에서 에러 종류를 분류하므로 claude/codex/openai
   * 어느 어댑터든 동일하게 채워진다 (LLM-agnostic parity 보장 지점).
   *
   * router 가 이 신호를 보면 clearSessionModelOverride 로 깨진 override 를 DB 에서
   * 제거 → 다음 turn 정상화 (매 turn 경고 반복 방지). 고지 문구 자체는 facade 가
   * 이미 output.text 에 덧붙였으므로 이 필드는 순수 제어 신호다.
   *  - requested: 사용자가 지정했던(거부된) 모델 spec ("provider:model").
   *  - fellBackTo: 실제로 응답한 폴백 모델 spec ("provider:model").
   */
  modelOverrideRejected?: { requested: string; fellBackTo: string };
  /**
   * 신규(additive, 2026-07-25) — `externalTools` 로 제시된 스키마 중 모델이 실제로 호출을
   * 선택한 것들(LLM 게이트웨이 함수콜, ADR `2026-07-25-llm-gateway-openrouter-scope.md`
   * §Decision-5). 값이 있으면 호출자(게이트웨이)가 `finish_reason:"tool_calls"` 로 매핑하고
   * `content:null`. 미지정/빈 배열 = 현행(텍스트 응답, 회귀 0). 실행은 어댑터가 하지 않는다 —
   * 의도만 그대로 caller 에 반환(client-side function calling).
   */
  externalToolCalls?: Array<{ id: string; name: string; argumentsJson: string }>;
}

export interface RegionASdk {
  run(input: RegionASdkInput): Promise<RegionASdkOutput>;
}

/**
 * 도구 **입력** 전문(가린 뒤 상한까지) — `detail`(160자 한 줄)과 달리 펼쳐 읽고 복사하는 글(2026-12-30).
 *  시작 이벤트에만 실린다. 만드는 곳은 `adapters/_activity-input.ts` 하나, 가림은 `redactSecrets`(자르기 전).
 */
export interface ActivityInput {
  /** 그대로 복사되는 글 — 명령·파일 내용은 원문, 그 밖은 `이름: 값`. */
  text: string;
  /** `text` 가 본문 인자 하나일 때의 나머지 인자 한 줄(길면 «…»로 끝난다). */
  args?: string;
  /** 자르기·가림 전 글자 수. */
  fullChars: number;
  /** `text` 가 상한에서 잘렸다. */
  truncated?: true;
}

/**
 * llm.activity — LLM-agnostic per-step 활동 관측 이벤트 (Round 1).
 *
 * 세 어댑터(claude/codex/openai) 공통. 대시보드가 "지금 무슨 도구를 쓰는 중"을
 * 실시간 표시하기 위한 *중립 rich* 이벤트. claude 전용 raw `llm.sdk_message`
 * 와는 별개 레이어(병존) — 그쪽은 firehose, 이쪽은 정규화된 활동 단위.
 *
 * EventBus publish 시:
 *   { type: "llm.activity", ts: Date.now(), payload: RegionAActivityPayload }
 *
 * turnId/throttle/nonce 없음 (의도) — 대시보드는 전역 관측면이라 per-turn reply
 * 라우팅 불요(2026-05-27 progress-indicator 철회 교훈). channel/threadKey 는
 * 표시·필터용 라벨일 뿐, 라우팅 키 아님. throttle 없음 — 관측은 전 이벤트 표시.
 */
export interface RegionAActivityPayload {
  /** 표시·필터용 라벨 (라우팅 아님). 트리거 메시지의 채널. */
  channel: ChannelName;
  /** 표시·필터용 라벨 (라우팅 아님). 트리거 메시지의 thread. */
  threadKey: string;
  /** 어느 LLM 어댑터가 흘렸는지 — parity 가시화 + 대시보드 색/그룹 단서. */
  adapter: "claude" | "codex" | "openai" | ExecutorId;
  /** 사용 모델 (있으면). 어댑터가 아는 시점에 박음, 모르면 생략. */
  model?: string;
  /**
   * 어댑터 로컬 단조 증가 시퀀스 (이 run() 호출 안에서 0,1,2…).
   * 대시보드가 동일 turn 활동 순서를 알게(Round 2 그룹핑 단서).
   * turn 격리 nonce 아님 — 어댑터 함수 지역 변수라 동시 run 끼리 자연 격리.
   */
  seq: number;
  /**
   * 1 활동의 종류. Round 1 핵심 = "tool".
   *  - "tool": 도구/함수 호출 1개 (claude tool_use 블록, codex toolCalls 항목).
   *  - "turn": iteration 시작 1개 — openai spike 의 coarse floor 전용.
   *  - "text" (2026-07-13, additive·하위호환): 도구 호출 사이(및 턴 종료 직전)에
   *    낀 연속 assistant 텍스트 1덩어리(마크다운 원문). `seq` 는 tool activity 와
   *    *같은* 어댑터 로컬 카운터(`activitySeq`)에서 뽑는다 — 그래서 seq 정렬 순서 =
   *    실제 발행(=텍스트↔도구 인터리브) 순서가 된다. `_delta-stream.ts` 의
   *    `llm.delta`(고volume·비영속·타이핑 보조 렌더용)와는 별개 레이어 — 이쪽은
   *    "경계 확정된 완성 세그먼트 1건"으로, 저volume·영속 대상(기존 llm.activity
   *    denylist 파이프 그대로 탄다). 빈 세그먼트는 발행 안 함(closeSegment() no-op).
   */
  kind: "tool" | "turn" | "text";
  /**
   * 글 조각의 출처(2026-11-01, additive) — `"internal"` 이면 사용자 보고 기본 생략 턴(`RegionASdkInput.reportOmittable`)의 글이다.
   *  대시보드는 답 말풍선이 아니라 그 턴의 «내부 기록» 스텝으로 그린다(라이브·재연결·이력이 같은 뜻). 그 밖의 턴엔 없다. `kind:"text"` 에만 싣는다.
   */
  audience?: "internal";
  /**
   * 사람이 읽는 한 줄. kind="tool" 이면 도구명, kind="turn" 이면 코어스 문구.
   */
  label: string;
  /**
   * 그 활동 한 단계의 *중립 상세* — 사이드바 "자세히" 가 읽는 사람이 읽을 1줄
   * 요약(구조화 객체 아님, 단순 문자열). 예: "path=src/foo.ts" / "cmd: npm test".
   *
   * ★LLM-agnostic 하드게이트(원칙 #2): claude·codex·openai-agents 세 어댑터가
   * *동일 의미*로 채운다 — 각 어댑터가 이미 가진 도구 인자(tool input)에서 핵심만
   * 중립 요약. 한쪽만 채우면 #2 위반 — kind="tool"(per-tool activity)이면 셋 다
   * 채우고, 인자 정보가 없는 코어스 활동(kind="turn", openai spike floor)은 셋 다
   * 생략한다(= 정보 없으면 생략, optional).
   *
   * ★raw `llm.sdk_message`/SDK 내부 구조를 쏟지 말 것 — 사람이 읽을 중립 요약만.
   * 길면 어댑터에서 적당히 컷(현재 ~160자 상한).
   */
  detail?: string;
  /** 도구 입력 전문(가림·상한 적용) — `phase` 없는 시작 이벤트에만. 인자가 없으면 생략. */
  input?: ActivityInput;
  /**
   * 도구 실행 단계 (2026-07-08, additive·하위호환). 미지정 = "start"(도구 시작, 기존 동작).
   *  - "start": 도구 호출 시작 — 대시보드가 새 스텝 렌더(기존과 동일).
   *  - "end"  : 같은 도구 완료 — 같은 좌표+같은 `seq` 로 1건 더 발행. 대시보드는
   *    (threadKey, adapter, seq)로 이미 렌더된 스텝을 찾아 `durationMs` 를 주석한다
   *    (새 스텝 만들지 않음). 못 찾으면 무시(best-effort).
   */
  phase?: "start" | "end";
  /**
   * 도구 실행 벽시계(ms). `phase:"end"` 에만 실린다 — 도구 시작→완료 구간 실측.
   * ★LLM-agnostic(#2): 측정 기전은 어댑터 로컬(codex=callTool race 구간,
   * claude/openai=tool_use→tool_result 구간)이나 필드 의미·단위는 셋 다 동일.
   */
  durationMs?: number;
  /**
   * 리치 렌더용 구조화 diff (2026-07-09, additive·하위호환·optional).
   * kind="tool" & 도구가 Edit/Write 일 때만 채운다(그 외 미설정). `phase:"start"` 에만
   * 실림 — 인자가 알려지는 시점.
   *
   * ★캡처/렌더 분리(ADR 2026-07-09): 여기(런타임)서 구조화만 하고, diff *뷰*(초록/빨강)
   * 는 대시보드 몫. 채널 무관 — 텔레그램은 안 그리지만 데이터는 채널 무관 payload 에 실려
   * events 로 영속(이력 복원·미래 채널 재사용 가능).
   *
   * ★LLM-agnostic 하드게이트(#2): 세 어댑터가 공유 빌더(`_activity-diff.ts`)로 동일하게
   * 채운다(detail 과 동형). 한쪽만 채우면 #2 위반.
   */
  diff?: ActivityDiff;
  /**
   * 그 도구가 **읽은** 파일 (2026-11-05, additive·optional) — 지금은 Read 만. `phase:"start"` 에만(인자가 알려지는 시점 — diff 와 같은 자리).
   *  화면이 Write/Edit 카드처럼 경로 복사·↗ 열기·⤢ 지금 파일 보기를 붙인다(`docs/decisions/2026-11-05-read-card-path-actions.md`).
   *  ★`diff` 가 아니다 — 읽기를 쓰기처럼 보이게 하지 않는다. 파일 내용도 싣지 않는다(누를 때 읽는다).
   *  ★LLM-agnostic(#2): 세 어댑터가 공유 빌더(`_activity-diff.ts` `buildActivityFile`)로 채운다.
   */
  file?: ActivityFileRef;
  /**
   * 리치 렌더용 도구 출력 프리뷰 (2026-07-09, additive·optional). diff 와 달리 *결과*
   * (tool_result)라 `phase:"end"` 에만 실린다 — Bash 출력·Read 내용·Grep/Glob 결과.
   * 화이트리스트(Bash/Read/Grep/Glob) 밖 도구는 미설정. 크기 캡(프리뷰).
   *
   * ★LLM-agnostic(#2): 세 어댑터가 공유 빌더(`_activity-output.ts`)로 동일하게 채운다.
   * ★캡처/렌더 분리(ADR 2026-07-09): 여기(런타임)선 프리뷰 텍스트만, 렌더는 대시보드 몫.
   */
  output?: ActivityOutput;
  /**
   * 텍스트 세그먼트 본문 (2026-07-13, additive·optional). `kind==="text"` 일 때만
   * 채운다 — 도구 경계 직전(또는 턴 종료)까지 누적된 연속 assistant 텍스트 원문
   * (마크다운, 모델이 생성한 그대로). `kind` 가 "tool"/"turn" 이면 항상 미설정.
   *
   * ★LLM-agnostic(#2): 세 어댑터가 공유 레이어(`_delta-stream.ts` `closeSegment()`)로
   * 동일하게 누적·경계 판단하고, 각 어댑터가 자기 `activitySeq++` 로 발행한다 —
   * 세그먼트 경계 정책은 공유, seq 출처는 도구와 동일(어댑터 로컬).
   */
  text?: string;
  /**
   * 서브에이전트 스폰 스텝 ↔ 백그라운드 잡 연결 (2026-07-13, additive·optional).
   * claude Task tool_use 처럼 어댑터가 이 스텝에서 관측 잡을 등록했을 때 그 `jobId` 를 실어
   * 대시보드가 인라인 스폰 스텝을 드로어 잡카드로 링크(클릭→점프·상태)한다. 어댑터가 jobId 를
   * 못 보는 경우(codex spawn_agent = 도구 핸들러가 생성)엔 미설정 → 프런트는 라벨로 감지해
   * 드로어 열기만(graceful). 세그먼트/도구 외 필드라 항상 optional.
   */
  jobId?: string;
  /**
   * 계획 승인(ExitPlanMode) 전체 계획 본문 (2026-07-19, additive·optional).
   * claude 가 plan 모드에서 `ExitPlanMode({plan})` 를 호출할 때 그 계획(마크다운)을 *잘리지
   * 않게* 실어 대시보드가 전체 렌더한다. `detail`(1줄 요약, ~160자)로는 계획이 잘려 사용자가
   * 계획을 못 보던 갭 수정(A안 — 계획 표시). `kind==="tool" & label==="ExitPlanMode"` 일 때만
   * 채운다(그 외 미설정). 크기 캡은 어댑터(과대 payload 방지).
   *
   * ★#2 노트: ExitPlanMode 는 Claude Code SDK 네이티브 도구(plan 모드) — codex/openai 모델은
   * 이 도구를 호출하지 않으므로 현재 claude 전용 필드다(존재하지 않는 도구의 parity 대상 아님).
   * 추상 "계획 승인" 능력의 3어댑터 parity 는 별건(인터랙티브 승인 UI = B안, 후속).
   */
  plan?: string;
}

/** 리치 도구 출력 프리뷰 (ADR 2026-07-09 슬라이스 2/3). */
/** Read 당시 반환의 근거만. 본문은 ActivityOutput.text 하나에 유지한다. */
export interface ActivityRead {
  kind: "text" | "empty" | "eof" | "notice" | "non-text" | "unknown";
  startLine?: number;
  returnedLineCount?: number;
  sourceTruncated?: true;
  partialLastLine?: true;
  previewLastLinePartial?: true;
}

export interface ActivityOutput {
  /** 선택적인 Read 관측. 요청 offset/limit으로 범위를 추측하지 않는다. */
  read?: ActivityRead;
  /** 출력 프리뷰 텍스트 (크기 캡 적용). */
  text: string;
  /**
   * ★**캡 적용 전** 도구 결과의 전체 문자 수 (2026-09-05).
   *
   * `text` 는 프리뷰(40줄·4,000자 캡)라 «이 도구가 컨텍스트에 얼마나 얹었나» 를 못 말한다.
   * 그런데 실측상 **비용의 58%가 정가 input** 이고 그중 86~91%가 «턴이 진행되며 쌓이는
   * 내용» 이다(콜드 프리픽스는 9~14%뿐). 즉 돈을 쥔 것은 프리픽스 크기가 아니라 **도구가
   * 돌려주는 양**인데, 그걸 재는 자리가 없었다.
   *
   * ★문자 수다(토큰 아님) — 토큰은 어댑터·모델마다 다르고 여기선 알 수 없다. 비율은
   *  사후에 곱한다. 「잰 것」과 「환산한 것」을 섞지 않기 위해 원시값만 남긴다.
   * ★`buildActivityOutput` 이 프리뷰를 만들기 **전에** 잰다 — 캡 뒤에 재면 4,000 에서
   *  전부 평평해져 «어느 도구가 큰가» 가 사라진다.
   */
  fullChars?: number;
  /** 크기 캡으로 잘렸나. */
  truncated?: boolean;
  /** 도구 실행 에러 결과인가 (렌더 붉은 틴트). */
  isError?: boolean;
}

/**
 * 리치 도구 렌더용 구조화 diff (ADR 2026-07-09 슬라이스 1).
 * Edit=old_string↔new_string 줄 diff, Write=쓴 내용 전부 추가.
 */
export interface ActivityDiff {
  /** 대상 파일 경로 (렌더 헤더 편의 — detail 과 중복이나 파싱 불요하게). */
  path?: string;
  /**
   * 그 턴의 cwd 로 푼 **절대** 경로(2026-10-21) — `path` 가 상대일 때 화면이 «지금 파일에서 보기»·「↗ 열기」로 그 파일을 찾게.
   *  못 풀면 생략(지어내지 않는다). 파일 내용은 싣지 않는다 — 누를 때 읽는다.
   */
  absPath?: string;
  /** 추가된 줄 수 (총계 — `lines` 컷 전 실제값). */
  added: number;
  /** 삭제된 줄 수 (총계 — `lines` 컷 전 실제값). */
  removed: number;
  /** 렌더용 줄들 (크기 캡 적용 — 초과 시 컷 + truncated). */
  lines: ActivityDiffLine[];
  /** `lines` 가 크기 캡으로 잘렸나. added/removed 카운트는 총계 유지. */
  truncated?: boolean;
  /**
   * 이 diff 가 **파일의 몇 번째 줄에서 시작**하는가(1-based). 구할 수 없으면 생략.
   *
   * ★못 구하면 **생략한다** — 지어내지 않는다. 파일이 없거나(도구 실행 후 관측), 너무 크거나,
   *  `old_string` 이 안 맞으면 없는 채로 간다. 화면은 번호 없이 그리면 그만이다.
   */
  startLine?: number;
}

/**
 * 도구가 읽은 파일의 참조(2026-11-05, Read) — 기록 시점의 **경로만**(내용 없음).
 *  `absPath` 는 그 Read 를 실제로 푼 기준(그 턴의 cwd)으로 푼 절대 경로다 — **못 풀면 이 값 자체를 싣지 않는다**(지어내지 않는다).
 */
export interface ActivityFileRef {
  /** 모델이 준 경로 그대로(화면 표시·복사용). */
  path: string;
  /** 그 턴의 cwd 로 푼 절대 경로 — ↗ 열기·⤢ 지금 파일 보기의 대상. */
  absPath: string;
  /** 읽기 시작 줄(입력 `offset`, 1부터) — 준 경우만. 화면은 `경로:줄` 로 쓴다(Edit 의 `startLine` 과 같은 관습). */
  startLine?: number;
}

/** diff 한 줄 — op(+추가/-삭제/공백=context) + 텍스트(개행 제외). */
export interface ActivityDiffLine {
  op: "+" | "-" | " ";
  text: string;
}

/**
 * llm.delta — LLM-agnostic 토큰 스트리밍 증분 관측 이벤트 (대시보드 L3 보조 렌더).
 *
 * 진실 소스: `docs/decisions/2026-06-25-dashboard-chat-cc-parity.md` §5.2 + §6.2(D6).
 *
 * 세 어댑터(claude/codex/openai) 공통 — 각자 *이미 텍스트가 지나가는 자리*에서
 * coalesce 후 fan-out. `llm.activity`(이산 step, 저volume, 영속) 와 다른 레이어:
 * delta = 연속 토큰 스트림(고volume, 영속 SKIP). 대시보드는 델타를 진행 버블에
 * progressive append 하다가 권위 전체본(`channel.message.out`) 도착 시 그 버블을
 * 전체본으로 *치환*(자가치유) — 델타 누적이 최종본과 미세 불일치해도 out 우선.
 *
 * EventBus publish 시:
 *   { type: "llm.delta", ts: Date.now(), payload: RegionADeltaPayload }
 *
 * ★turnNonce 없음 (D6 확정) — "nonce 제거 + 전체본 자가치유" 채택. 동시 turn 교차
 * 오염은 depth-0 가드(subagentDepth===0 && workerDepth===0 turn 만 발행)로 차단,
 * 순차 turn 빠른 전환의 미세 오귀속은 out 전체본 교체로 자가치유. "발행만 nonce"
 * 중간 상태 구현 금지(ADR §6.2).
 *
 * ★raw `llm.sdk_message`/SDK 내부 구조를 delta 에 넣지 말 것 — 순수 텍스트 증분만.
 */
export interface RegionADeltaPayload {
  /** 표시·필터·상관용 라벨 (라우팅 아님). 트리거 메시지의 채널. */
  channel: ChannelName;
  /** 진행 버블 상관 키 — 대시보드가 어느 버블에 append 할지. 트리거 메시지의 thread. */
  threadKey: string;
  /** 어느 LLM 어댑터가 흘렸는지 — parity 가시화 + 대시보드 색/그룹 단서. */
  adapter: "claude" | "codex" | "openai" | ExecutorId;
  /** 사용 모델 (있으면). 어댑터가 아는 시점에 박음, 모르면 생략. */
  model?: string;
  /**
   * 어댑터 로컬 단조 증가 시퀀스 (이 run() 호출 안에서 0,1,2…).
   * 대시보드가 델타 순서·유실을 감지. activity 의 seq 와 동일 의미·동일 카운터 패턴
   * (어댑터 함수 지역 변수라 동시 run 끼리 자연 격리).
   */
  seq: number;
  /**
   * 증분 텍스트 조각 — 이번 델타에서 *추가된 부분만*(누적본 아님).
   * coalesce(어댑터측 ~80ms ∥ ~120자) 후의 묶음일 수 있다.
   */
  delta: string;
  /** 글 조각의 출처 — `RegionAActivityPayload.audience` 와 같은 뜻(보고 기본 생략 턴이면 `"internal"`). 대시보드는 이 델타를 진행 말풍선으로 그리지 않는다. */
  audience?: "internal";
}

/**
 * llm.tool_call_delta — LLM-agnostic 함수콜 스트리밍 증분 관측 이벤트 (LLM 게이트웨이 전용
 * 소비자, ADR `docs/decisions/2026-07-25-llm-gateway-openrouter-scope.md` §Decision-5).
 *
 * `RegionADeltaPayload`(순수 텍스트 증분)와 **형제 이벤트**로 신설 — ADR
 * `2026-06-25-dashboard-chat-cc-parity.md` §6.2 "llm.delta 는 순수 텍스트 증분만" 불변식을
 * `llm.delta` 필드 확장이 아니라 별도 타입으로 우회. `externalTools`(패스스루 함수 스키마)를
 * 받은 turn 에서만 발행 — 그 외 turn 은 발행처 자체가 없음(§2-c 의존).
 *
 * OpenAI 스트리밍 `delta.tool_calls[]` 와 동형 index-기반 조각 계약: 첫 조각에 id+name,
 * 이후 조각은 argumentsDelta(누적 아닌 증분) 만.
 *
 * EventBus publish 시:
 *   { type: "llm.tool_call_delta", ts: Date.now(), payload: RegionAToolCallDeltaPayload }
 */
export interface RegionAToolCallDeltaPayload {
  channel: ChannelName;
  threadKey: string;
  adapter: "claude" | "codex" | "openai" | ExecutorId;
  /** 어댑터 로컬 단조 증가 시퀀스 — llm.delta 의 seq 와 동일 패턴. */
  seq: number;
  /** OpenAI tool_calls[] 배열 위치. */
  index: number;
  /** 신규 tool_call 시작 조각에만(이후 조각은 생략). */
  id?: string;
  /** 신규 tool_call 시작 조각에만. */
  name?: string;
  /** 매 조각 — 누적 아닌 증분(text delta 와 동형 계약). */
  argumentsDelta?: string;
}

/**
 * skill.invoked — LLM-agnostic 스킬 호출 관측 이벤트 (텔레메트리 Phase 1.5).
 *
 * 진실 소스: `_workspace/skill_telemetry_architect_contract.md` §2.1.
 *
 * invoke_skill MCP 핸들러가 스킬 본문을 *성공 반환*하는 단일 지점에서 발행한다
 * (skill-registry.ts `createSkillInvokeMcpServer`). 세 어댑터(claude/codex/openai)가
 * 같은 팩토리를 per-call 호출하므로 발행 코드 한 벌 = 자동 parity(어댑터별 분기 0,
 * 원칙 2 하드게이트). 미발견·에러 분기는 발행 안 함 — "실제 호출"만 카운트.
 *
 * EventBus publish 시:
 *   { type: "skill.invoked", ts: Date.now(), payload: SkillInvokedPayload }
 *
 * generic 이벤트(turn_done·llm.activity 동형) — 코어는 *어느 스킬인지* 의미를 모름.
 * 횟수 누적(skill_usage)은 코어 `invoke_skill` 이 직접 한다 — 이 이벤트는 홈 observer 플러그인이 구독할 수 있는
 * 공개 표면이다(코어 안 구독자 0). `ts` 는 EventBus 봉투에 있다
 * (payload 중복 금지 — turn_done 답습).
 */
export interface SkillInvokedPayload {
  /** 호출된 스킬명 (invoke_skill args.name 그대로). 어느 스킬이든 generic. */
  name: string;
  /** 표시·상관(P2)용 라벨 — 트리거 메시지의 채널. RegionAActivityPayload 동형. */
  channel: ChannelName;
  /** 표시·상관(P2)용 라벨 — 트리거 메시지의 thread. 세그먼트 상관 키. */
  threadKey: string;
  /** 어느 어댑터 경로에서 호출됐는지 — parity 가시화(분기 키 아님). */
  adapter: "claude" | "codex" | "openai" | ExecutorId;
}

/**
 * llm.turn_done / llm.turn_error — LLM-agnostic per-turn 종료 신호 (건강 점검·대시보드·observer 플러그인 입력).
 *
 * 진실 소스: `_workspace/selfgrowth_events_region_contract.md`.
 *
 * 발행처는 facade(`runPool`)의 `callAdapter` 래퍼 *단일 지점* — 세 어댑터를
 * parity 로 덮는다(어댑터별 분기 0, 원칙 2 하드게이트). 한 어댑터 run() 호출(=한 턴)이
 * 종료할 때마다 정확히 1회:
 *  - 성공(return) → llm.turn_done { ok:true }
 *  - 실패·타임아웃(throw) → llm.turn_error (+ llm.turn_done { ok:false } 미발행,
 *    아래 contract 참조: error 와 done 은 상호배타 — 한 턴 = 정확히 둘 중 하나 1회)
 *
 * llm.activity(per-step firehose)와 별개 레이어: activity 는 "지금 무슨 도구"이고,
 * 이쪽은 "한 턴이 어떻게 끝났나(효율·실패)" 의 turn-terminal 신호.
 *
 * ⚠ 관측 발행 전용 — 코어에 "claude 가 빠르니 claude 로 라우팅" 같은 어댑터별 라우팅
 * 분기를 만드는 입력으로 *코어 안에서* 쓰지 말 것(feedback_every_feature_llm_agnostic).
 * 학습·정책이 필요하면 observer 플러그인(데이터 평면)에서.
 *
 * 메타-재귀 안전: 구독자가 LLM 턴을 다시 돌리려면 internal 호출을 써야 이 이벤트를 또 낳지 않는다
 * (피드백 루프 0). 서브에이전트(subagentDepth)·
 * 매니저(workerDepth)가 runRegionA 를 재귀 호출하는 경로는 *원래 사용자 턴의 하위 작업*
 * 으로 각자 1 이벤트를 내는 것이 정상이며(중복 아님), depth 필드로 소비자가 구분.
 */
/** 공급자가 보고한 개별 요청 사용량. 존재만으로 실패·재시도 전체의 계측 완전성을 보장하지 않는다. */
export interface RequestUsageEntry {
  /** 요청 메시지가 보고한 실제 모델. 턴의 설정값으로 추정하지 않는다. */
  model?: string;
  /** 입력 총량에 포함된 캐시 생성 토큰. 읽기 할인과 구별한다. */
  cacheCreationTokens?: number;
  inputTokens: number;
  outputTokens: number;
  /** 미보고는 생략. 관측된 0은 보존한다. */
  cachedTokens?: number;
  /**
   * 공급자가 **이 요청에** 보고한 추론 토큰. `outputTokens` 의 **부분집합**이다
   * (출력에 중복 가산하지 않는다).
   *
   * ★미보고는 **생략**이고 0이 아니다 — 공급자 경계에서 «안 줬다» 와 «0이다» 를 섞지
   *  않는다. 어댑터가 공급자 값을 그대로 옮길 때만 채운다(다른 어댑터 값을 추정하지 않는다).
   */
  reasoningTokens?: number;
  /** 생성과 압축 등 서로 다른 요청을 구별한다. */
  endpoint?: string;
  /** 요청 한 건이 아니라 그 시도의 합계다 — 요청 수로 세지 않는다(`RegionASdkOutput.usage.turnTotal` 과 같은 뜻). */
  turnTotal?: true;
}

export interface RegionATurnDonePayload {
  /** 요청별 벽시계 분해의 턴 요약 — 어댑터 `timing` 그대로(`_request-timing.ts`). */
  timing?: TurnTimingSummary;
  unreportedRequests?: number;
  /** 어댑터가 보고한 요청별 관측분. 실패 요청의 누락 여부는 별도 검증 대상이다. */
  requestUsageEntries?: RequestUsageEntry[];
  /** 표시·필터·집계용 라벨 (라우팅 아님). 트리거 메시지의 채널. */
  channel: ChannelName;
  /** 표시·필터·집계용 라벨 (라우팅 아님). 트리거 메시지의 thread. */
  threadKey: string;
  /**
   * 어느 어댑터가 이 턴을 돌렸는지. activity payload 와 동일 라벨 도메인
   * (facade 내부 "codex-oauth" → 사용자/관측 라벨 "codex" 정규화).
   */
  adapter: "claude" | "codex" | "openai" | ExecutorId;
  /** 사용 모델 (어댑터가 보고하면). spec.model "" (어댑터 디폴트) 거나 미보고면 생략. */
  model?: string;
  /** 이 턴에 실제로 보낸 추론 강도(`RegionASdkOutput.reasoning`) — «안 보냄» 표식 포함. 모르면 생략. */
  reasoning?: string;
  /** 이 턴(어댑터 run() 호출)의 wall-clock 소요. 항상 채움 (facade 가 측정 — 어댑터 무관). */
  durationMs: number;
  /** 항상 true (turn_done 은 성공 종료에만 발행). 분류 가독용 명시 필드. */
  ok: true;
  /**
   * usage 페이로드 의미 버전 (2026-07-30 도입, 현재 2). 없거나 1 = **옛 의미**
   * (claude 는 캐시 읽기 제외 증분). 같은 컬럼에 두 시대가 섞여 있으니 사후 집계는
   * 반드시 이 값으로 가를 것 — 날짜 손목록 말고.
   */
  usageSchema?: number;
  /**
   * 입력 토큰 — **마지막 API 호출 1회**(컨텍스트 참 정도). 턴 합계는 inputTokensTotal.
   * 캐시 읽기·생성을 **포함**한다(어댑터가 정규화). 캡처한 경우만.
   *  - claude: 마지막 parent assistant 메시지의 usage — 거의 항상 채워짐.
   *  - codex : 마지막 turn `response.completed` usage.input_tokens — 거의 항상.
   *  - openai: RunContext.usage 노출 시 — 스파이크 어댑터라 미보고 빈번 → 생략.
   * 거짓값 금지 — 못 얻으면 필드 자체를 생략(0 도 박지 않음).
   */
  inputTokens?: number;
  /** 출력 토큰. inputTokens 와 동일 출처·동일 생략 규칙. */
  outputTokens?: number;
  /** 캐시 적중 입력 토큰(2026-07-26). 실효 입력 = inputTokens - cachedTokens. 미보고 시 생략. */
  cachedTokens?: number;
  /** 도구 루프 iteration(=API 호출) 수. 2 이상일 때만. codex 는 매 iteration 전체 재전송. */
  iterations?: number;
  /** 턴 전체 입력 합계 — 진짜 비용(위 inputTokens 는 **마지막 호출 1회** 값). */
  inputTokensTotal?: number;
  /**
   * ★턴 전체 **출력** 합계 (2026-08-09). `outputTokens` 는 `inputTokens` 와 같은 규칙이라
   * **마지막 호출 1회**다 — 도구 루프가 긴 턴은 iteration 수만큼 과소계상된다.
   * 벤치가 그걸로 claude-code(세션 누적)와 비교해 **11배 유리하게** 나왔다(2026-08-09 실측:
   * 387 vs 4,338. 같은 모델·같은 수렴 스텝 11 vs 11인데 그럴 수 없다).
   * 입력엔 합계가 있었는데 출력만 없어서, 소비처가 대칭을 맞출 수가 없었다.
   */
  outputTokensTotal?: number;
  /** 턴 전체 캐시 적중 합계 — 진짜 적중률 = cachedTokensTotal / inputTokensTotal. */
  cachedTokensTotal?: number;
  /**
   * ★턴 실비용 (2026-09-23) — 위 두 층(마지막 호출 / 턴 합계) 중 무엇을 쓸지 **발행 시 한 번**
   * 고른 값(`turnSpend`). 화면·잡 합계는 이걸 읽는다 — 소비자가 층을 다시 고르지 않는다.
   * 입력 미보고면 생략.
   */
  spend?: TurnSpend;
  /**
   * 하위 작업 컨텍스트 — 소비자(건강 점검 등)가 채널 턴 vs 매니저 vs 서브에이전트를 구분.
   *  - subagentDepth: spawn_agent child 면 ≥1, 메인 턴이면 0/생략.
   *  - workerDepth: 백그라운드 매니저 작업이면 ≥1, 메인 턴이면 0/생략.
   * (depth>0 턴이 자체 turn_done 을 내는 건 정상 — 중복 아님. contract 참조.)
   */
  subagentDepth?: number;
  workerDepth?: number;
}

export interface RegionATurnErrorPayload {
  /** 표시·필터·집계용 라벨 (라우팅 아님). 트리거 메시지의 채널. */
  channel: ChannelName;
  /** 표시·필터·집계용 라벨 (라우팅 아님). 트리거 메시지의 thread. */
  threadKey: string;
  /** 어느 어댑터가 실패했는지 (turn_done 과 동일 라벨 도메인). */
  adapter: "claude" | "codex" | "openai" | ExecutorId;
  /** 시도한 모델 (있으면). spec.model "" 거나 미상이면 생략. */
  model?: string;
  /** 실패까지의 wall-clock 소요. 항상 채움 (타임아웃 진단·효율 학습용). */
  durationMs: number;
  /** 항상 false. turn_done(ok:true)과 대칭 — 분류 가독용. */
  ok: false;
  /**
   * 사용량 한도로 이 백엔드가 쉬는 **해제 시각**(epoch ms). 한도 실패일 때만.
   *
   * ★왜 페이로드에 싣나(2026-08-01, 사용자 지적): 429 원문에 `resets_at` 이 오는데
   *  사용자 대면 문구는 원문을 200자에서 잘라 **그 값 바로 앞에서 끊겼다**. 정작 우리는
   *  파싱해서 쿨다운까지 걸어 놓고 있었다 — **아는데 말을 안 한 것**이다.
   *  채널마다 문구를 다시 조립하지 않게 값으로 싣는다(대시보드·텔레그램 공용).
   */
  cooldownUntilTs?: number;
  /**
   * 그 쉼의 **사유** — `limit`(사용량 한도) · `auth`(인증 거부). 이 턴의 오류로 가릴 수 없으면 없다.
   * ★없으면 화면이 인증 거부를 «사용량 한도 — 12시간 뒤» 로 보여줬다(2026-09-29 지인 설치본). 인증은
   *  기다린다고 안 풀린다 — 다시 로그인해야 한다. 판정은 쿨다운 등록과 **같은 함수**(`isRateLimited`·`isAuthRejected`).
   */
  cooldownReason?: "limit" | "auth";
  /**
   * 실패 분류 (facade 단일 휴리스틱 — 어댑터별 분기 0).
   *  - "timeout": 1층 유휴 또는 2층 턴 타임아웃(Idle/TurnTimeoutError).
   *  - "model_rejected": 모델 부재·거부(isModelRejected 매칭) — 폴백 트리거 류.
   *  - "error": 그 외 일반 실패(네트워크·SDK·빈 응답 throw 등).
   */
  errorKind: "timeout" | "model_rejected" | "error";
  /** 이 실패 뒤에 시도할 다음 모델이 있나 — 없으면 UI 가 "다른 모델로 이어서" 라고 하면 안 된다. */
  hasFallback?: boolean;
  /**
   * 던져진 오류의 이름(우리 타입 오류면 그 이름). 분류는 **이름이 먼저**다 — `message` 에는 서드파티 문자열(도구 이름 등)이
   * 섞이므로 문자열만 보면 `rate_limit_status` 도구가 멈춘 것을 «사용량 한도» 로 읽는다(2026-10-05 재검토).
   */
  errorName?: string;
  /**
   * 사람이 읽는 짧은 에러 요약 (errorDetail 결과를 cap). 건강 점검·대시보드가 보여 주는 실패 사유.
   * PII/대형 본문 방지 위해 길이 cap.
   */
  message: string;
  /** `message` 가 상한에서 잘렸다 — 화면이 «뒷부분은 생략됐다» 고 말한다(원문이 스스로 `…` 로 끝난 것과 가른다). */
  messageTruncated?: true;
  /** turn_done 과 동형 하위 작업 컨텍스트. */
  subagentDepth?: number;
  workerDepth?: number;
  /**
   * 실패 전에 **이미 완료된 요청**이 보고한 사용량(turn_done 과 같은 모양). 끝나지 않은 요청은 없다 — 시도 전체는
   * 여전히 미확인(하한)이다. 완료 요청이 없으면 생략. (`llm.turn_cancelled` 도 같은 키를 싣는다.)
   */
  requestUsageEntries?: RequestUsageEntry[];
}

// Legacy alias — V1 facade 호환 (plugin 진입점 import 무수정 게이트).
export type ClaudeRunInput = RegionASdkInput;
export type ClaudeRunOutput = RegionASdkOutput;
