/**
 * 영역 A V7.2.a — provider-agnostic agent (sub-agent) registry.
 *
 * 진실 소스:
 *  - ADR: `docs/decisions/2026-05-23-region-a-v72a-agent-discovery.md`
 *  - V7.1 `skill-registry.ts` 동형 패턴 (frontmatter 파서 재사용).
 *  - Claude Code 표준 sub-agent 정의: `.claude/agents/<name>.md` frontmatter
 *    (`name` / `description` / `model` / `tools` / `subagent_type`).
 *
 * skill 과의 구조 차이 (핵심):
 *  - skill: `<root>/<skill>/SKILL.md` (디렉터리 + 고정 파일명).
 *  - agent: `<root>/<name>.md` (디렉터리 안 .md 파일 직접). 그래서 walk 로직 분리.
 *
 * 정책 게이트:
 *  - dep 추가 0. frontmatter 파서는 `skill-registry.ts` 의 `parseFrontmatter` 재사용.
 *  - 매 호출 fs read (cache 0). V7.5+ cache 후속.
 *  - V9.3 — 세 source walk 가 tiguclaw 런타임 컨벤션으로 전환:
 *    user = `getPaths().commonAgents`(=`<home>/agents`) + project = `projectScope(cwd).agents`
 *    (=`<cwd>/agents`) + plugin = `<cwd>/plugins/<plugin>/agents/` (앱 번들, cwd 전파 안 함).
 *  - frontmatter `name`(우선)/`description` 필수. 누락 시 agent drop.
 *  - V7.2.a 는 *자동 발견 인프라만* — codex 측 `spawn_agent` MCP tool +
 *    실제 LLM turn 중첩 실행은 V7.2.b 후속.
 *  - 2026-05-25 격리 fix: claude 어댑터도 본 모듈을 직접 호출한다. SDK 는 격리
 *    모드(settingSources 미설정)라 `.claude/agents` 를 자동 발견하지 않으므로,
 *    `discoverAgents(cwd)` 결과를 SDK `options.agents` 로 주입 → native Task tool
 *    이 발견·실행. 이전 "SDK 자동 발견 — 본 모듈 호출 0" 전제는 거짓이었다.
 */
import { untrustedDelegationNote } from "../../project-trust.js";
import { activePluginDirs } from "../../plugins/active-dirs.js";
import { coreMcpServer } from "./_core-server.js";
import { joinNoticeBlock, NOTICE_ID_DESCRIBE } from "../../job-notice.js";
import { tierDescription, unresolvableTierText } from "./tier-description.js";
import { getEventBus } from "../../eventbus.js";
import { DAEMON_SUBAGENT_TOOL } from "../subagent-tools.js";
import type { SteeringChannel, SteeringInput } from "../../steering.js";
import type { WorkerOutcome } from "../../worker-jobs.js";
import { RESULT_JUDGMENT_LINE } from "../../result-judgment.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  tool,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import { parseFrontmatter } from "./skill-registry.js";
import { dedupeWithShadows, warnShadowed } from "./dedup-by-source.js";
import {
  packJoinResponse,
  sliceResultPage,
  RESULT_PAGE_CHARS,
  type JoinEntry,
} from "./join-response.js";
import { appRoot, getPaths, projectScope, projectScopeLegacy } from "../../paths.js";
import type { RegionASdkInput, RegionASdkOutput } from "../types.js";
import { onDemand } from "../tool-load-policy.js";
import { reaches, turnKindOf } from "../capability-reach.js";

export interface Agent {
  /** frontmatter `name` (우선) 또는 파일 basename (확장자 제외). */
  name: string;
  /** frontmatter `description` 필수 — 미존재 시 agent drop. */
  description: string;
  /**
   * frontmatter `model`. settings.json 의 프로파일 이름(default/high/mid/low 또는 커스텀)을
   * 쓰면 그 프로파일의 풀+폴백으로 실행(resolveModelChain). `provider:model` 직접 지정도 가능.
   * 미지정 시 undefined(호출자 디폴트). (claude 네이티브 Task 는 opus/sonnet/haiku 3등급 축약,
   * codex/openai 서브에이전트는 프로파일 체인 완전 사용 — ADR 경계 c.)
   */
  model?: string;
  /** frontmatter `tools` (콤마 구분 raw 문자열). 미지정 시 undefined. */
  tools?: string;
  /** absolute .md path. `getAgentDefinition` 이 매 호출 read. */
  filePath: string;
  /**
   * 발견 출처 (V9.3 — tiguclaw 런타임 컨벤션):
   *  - "builtin": `appRoot()/agents` (앱 번들 빌트인 범용 에이전트 — quick/general 등)
   *  - "user": `getPaths().commonAgents` (=`<home>/agents`)
   *  - "project": `projectScope(cwd).agents` (=`<cwd>/agents`)
   *  - "plugin": `<cwd>/plugins/<plugin>/agents/`
   */
  source: "builtin" | "user" | "project" | "plugin";
  /** source === "plugin" 시 plugin id (디렉터리 이름). 그 외 undefined. */
  pluginId?: string;
}

/**
 * 세 source walk → 모든 agent 회수 (V9.3 — tiguclaw 컨벤션 + cwd 인자화).
 * cwd 기본값 `process.cwd()` → 무인자 호출은 현 동작 동일 (회귀 0). cwd 는 user/project
 * 에만 영향 — plugins 줄은 앱 번들이라 `appRoot()/plugins` (α 2026-05-25: cwd 무관 앱
 * 설치 루트. dev=레포=cwd 동치, prod 정정).
 * 미존재 디렉터리는 빈 배열 (throw 0).
 *
 * V9.5 — 동일 이름 충돌 dedup(`dedupeWithShadows`): project > plugin > user override,
 * 이름당 1개만 (인덱스↔fetch 단일 진실). `getAgentDefinition` 의 `project ?? plugin ??
 * first` 와 동일 규칙을 discover 레벨로 확장. codex `agentIndex` 가 중복 제거 혜택,
 * claude 측은 SDK 가 agents 자동발견(Task tool)이라 discoverAgents 인덱스 미사용 →
 * C-4(plugin 회귀) 무관, plain dedup. (contract `_workspace/v95_architect_contract.md`)
 */
export const discoverAgents = async (
  cwd: string = process.cwd(),
): Promise<Agent[]> => {
  // 빌트인 범용 에이전트 (appRoot()/agents) — 앱과 함께 배포되는 quick/general 등.
  // 사용자가 명세를 안 써도 저티어(quick=low) 즉석 위임이 되게. skills 의 appRoot()/skills
  // 미러. dedupeWithShadows rank 최하(builtin) — 홈에 같은 이름 두면 사용자 것이 우선.
  const builtinRoot = path.join(appRoot(), "agents");
  const userRoot = getPaths().commonAgents;
  const projectRoot = projectScope(cwd).agents; // .tiguclaw/agents (우선)
  const projectLegacyRoot = projectScopeLegacy(cwd).agents; // <cwd>/agents (deprecated 폴백)
  // 플러그인 2루트 (2026-05-27): 번들(appRoot, 앱 배포 코드) + 유저 설치(<home>/plugins).
  const bundledPluginsRoot = path.join(appRoot(), "plugins");
  const homePluginsRoot = getPaths().commonPlugins;

  const [
    builtinAgents,
    userAgents,
    projectAgents,
    projectLegacyAgents,
    bundledPluginAgents,
    homePluginAgents,
  ] = await Promise.all([
    walkAgentsDir(builtinRoot, "builtin"),
    walkAgentsDir(userRoot, "user"),
    walkAgentsDir(projectRoot, "project"),
    walkAgentsDir(projectLegacyRoot, "project"),
    walkPluginsAgents(bundledPluginsRoot),
    walkPluginsAgents(homePluginsRoot),
  ]);

  const _d = dedupeWithShadows([
    ...builtinAgents,
    ...userAgents,
    ...projectAgents, // .tiguclaw/ 우선 — 같은 이름은 신규가 이기게 legacy 앞에.
    ...projectLegacyAgents,
    ...bundledPluginAgents,
    ...homePluginAgents,
  ]);
  warnShadowed("agent", _d.shadowed);
  return _d.kept;
};

/**
 * 단일 agents 디렉터리 walk — 안의 `*.md` 파일 직접 순회.
 * (skill 의 `<dir>/SKILL.md` 와 달리 agent 는 `<dir>/<name>.md` 직접.)
 * 부재 디렉터리는 빈 배열 (realpath/readdir throw 흡수).
 */
const walkAgentsDir = async (
  root: string,
  source: "builtin" | "user" | "project" | "plugin",
): Promise<Agent[]> => {
  let rootReal: string;
  try {
    rootReal = await fs.realpath(root);
  } catch {
    return [];
  }

  let entries: Array<{ name: string; isFile: () => boolean }>;
  try {
    entries = await fs.readdir(rootReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.startsWith("."))
    .map((e) => path.join(rootReal, e.name))
    .sort((a, b) => a.localeCompare(b));

  const loaded = await Promise.all(
    mdFiles.map((filePath) => loadSingleAgent(filePath, source)),
  );
  return loaded.filter((a): a is Agent => a !== null);
};

/**
 * `<cwd>/plugins/<plugin>/agents/` walk — V7.1 walkPluginsRoot 동형.
 * 각 plugin 디렉터리의 `agents/` 서브디렉터리 회수, pluginId 박음.
 */
const walkPluginsAgents = async (pluginsRoot: string): Promise<Agent[]> => {
  // 꺼 둔 플러그인의 자산은 싣지 않는다 — 판정은 한 곳(`activePluginDirs`).
  const pluginDirs = await activePluginDirs(pluginsRoot);

  const perPlugin = await Promise.all(
    pluginDirs.map(async ({ id, dir }) => {
      const agentsDir = path.join(dir, "agents");
      const agents = await walkAgentsDir(agentsDir, "plugin");
      return agents.map((a) => ({ ...a, pluginId: id }));
    }),
  );

  return perPlugin.flat();
};

/**
 * 단일 agent .md 파일 → Agent 객체.
 * 누락 케이스: read 실패 / frontmatter 파싱 실패 / name·description 누락 → null.
 */
const loadSingleAgent = async (
  filePath: string,
  source: "builtin" | "user" | "project" | "plugin",
): Promise<Agent | null> => {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }

  const frontmatter = parseFrontmatter(raw);
  if (frontmatter === null) return null;

  const fallbackName = path.basename(filePath, ".md").trim();
  const name = (frontmatter.name ?? "").trim() || fallbackName;
  const description = (frontmatter.description ?? "").trim();
  if (name === "" || description === "") return null;

  const model = (frontmatter.model ?? "").trim() || undefined;
  const tools = (frontmatter.tools ?? "").trim() || undefined;

  return {
    name,
    description,
    model,
    tools,
    filePath: path.resolve(filePath),
    source,
  };
};

// ─── lean 신호 정규화 (2026-06-15, architect contract §4) ───────────────
// agent.md frontmatter → 중립 lean 신호(RegionASdkInput.toolPolicy/leanMemory).
// 순수함수 — 모델/provider/adapter 조건 분기 0 (불변식 I-1). lean 은 *agent 정의의
// 속성*에서만 갈린다. 도구명→실제 도구 매핑은 어댑터 안에서(추상 누수 0, I-3).

/**
 * agent.md `tools` 필드(콤마 raw 문자열) → toolPolicy 중립 신호.
 *  - 미지정(undefined): undefined → 어댑터가 전체 도구 (회귀 0).
 *  - "none" (또는 빈/공백): { mode: "none" } → 도구 0 (lean·도구 미지원 모델 graceful).
 *  - "Read, Grep" 류 콤마 리스트: { mode: "allow", names } → allowlist (Claude Code 답습).
 * Claude Code sub-agent `tools` frontmatter 의미를 그대로 옮긴다.
 */
export const deriveToolPolicy = (
  tools: string | undefined,
): RegionASdkInput["toolPolicy"] => {
  if (tools === undefined) return undefined; // 미지정 = 전체 도구 (회귀 0).
  const s = tools.trim();
  if (s === "" || s.toLowerCase() === "none") return { mode: "none" };
  const names = s
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");
  if (names.length === 0) return { mode: "none" };
  return { mode: "allow", names };
};

/**
 * agent → leanMemory 신호 (메모리 스니펫·인덱스 prepend 생략 여부).
 * 권고(task spec §5): `tools: none` 인 단순작업 child 는 lean — 장기기억은 잡음.
 * tools 미지정·allowlist agent 는 현행대로 메모리 주입(회귀 0). 모델/티어로 분기
 * 절대 금지(I-1) — 오직 agent 속성(tools)에서만 파생.
 */
export const deriveLeanMemory = (agent: Agent): boolean => {
  const policy = deriveToolPolicy(agent.tools);
  return policy?.mode === "none";
};

/**
 * agent 인덱스 → user prompt prepend 용 문자열.
 * 비어 있으면 빈 문자열 — 호출자가 prepend skip.
 *
 * `invocationHint` — 어댑터별 위임 도구가 달라 파라미터화 (LLM-agnostic).
 *  세 어댑터 공통 `spawn_agent` MCP 도구 (claude 의 SDK native Task/Agent 는 차단됨)
 *  (`options.agents` 주입분을 subagent_type 으로 위임). 도구명을 어댑터가 주입해
 *  없는 도구로 오도되는 것을 방지.
 */
const DEFAULT_AGENT_INVOCATION_HINT =
  "`spawn_agent({name, prompt})` 도구로 실행하세요";

// ─── 능력 인덱스 스케일링 (ADR 2026-07-07-capability-index-scaling) ──────────
// 상한 K — 에이전트가 아무리 많아져도 상시 프롬프트 무게 바운드. 총 ≤K 전부 표시
// (회귀 0), >K 상위 K + find_agents 검색 안내. 랭킹=source(project 우선)+이름
// (에이전트 사용 텔레메트리 부재 — 별건, ADR §4).
const AGENT_INDEX_CAP = 40;
const agentSourceRank = (s: Agent["source"]): number =>
  s === "project" ? 0 : s === "user" ? 1 : s === "plugin" ? 2 : 3;

export const formatAgentIndex = (
  agents: ReadonlyArray<Agent>,
  invocationHint: string = DEFAULT_AGENT_INVOCATION_HINT,
): string => {
  if (agents.length === 0) return "";
  const header = `## 사용 가능 서브에이전트\n\n적합한 하위 작업을 위임할 서브에이전트가 있으면 ${invocationHint} (결과를 받아 이어서 행동).`;
  const fmt = (list: ReadonlyArray<Agent>) =>
    list.map((a) => `- ${a.name}: ${a.description}`).join("\n");
  if (agents.length <= AGENT_INDEX_CAP) {
    return `${header}\n\n${fmt(agents)}`;
  }
  const top = [...agents]
    .sort((a, b) => {
      const r = agentSourceRank(a.source) - agentSourceRank(b.source);
      return r !== 0 ? r : a.name.localeCompare(b.name);
    })
    .slice(0, AGENT_INDEX_CAP);
  const rest = agents.length - AGENT_INDEX_CAP;
  return `${header}\n\n${AGENT_INDEX_CAP}개만 표시합니다. 나머지 ${rest}개는 \`find_agents({query})\` 로 검색하세요.\n\n${fmt(top)}`;
};

// ─── spawn_agent MCP server (V7.2.b) ─────────────────────────────────────
// codex 측 sub-agent spawn — claude 어댑터는 SDK Task tool 자동 (회귀 0).
//
// depth 가드 (OpenClaw `subagent-spawn.ts` maxSpawnDepth 단순화):
//  - 본 server 는 codex 어댑터가 *depth 0 turn 에서만* 등록.
//  - child turn 은 `subagentDepth: 1` 로 실행 → 어댑터가 본 server 미등록
//    → 재spawn 물리적 불가 (depth 1 제한).
//
// child system prompt 전략 (단일 인격 원칙 정합):
//  - agent 정의 본문은 child *user prompt prepend* (공통 SYSTEM_PROMPT 무변).
//    서브에이전트도 같은 인격의 *다른 역할* — system prompt 분기 0.

const okText = (text: string) => ({
  content: [{ type: "text" as const, text }],
});
const errText = (text: string) => ({
  content: [{ type: "text" as const, text }],
  isError: true,
});

/**
 * 에이전트 정의 → 자식 turn 입력. **awaited(`wait:true`)·detached(`wait:false`) 공용.**
 *
 * ★함수로 뽑은 이유(ADR 2026-08-19 Q7 조건): 종전엔 이 변환이 spawn_agent 핸들러에
 *  인라인이라, 백그라운드 경로가 생기면 **복사**될 수밖에 없었다. 복사하면 갈린다 —
 *  그리고 갈린 쪽은 조용하다(자식이 도구를 못 쓰거나 선택지를 못 내는데 에러가 없다).
 *  둘 중 하나만 고치는 일이 반드시 생기므로, 애초에 소유자를 하나로 둔다.
 *
 * 여기 담기는 판단 넷 — 어느 것도 경로마다 달라선 안 된다:
 *  - 프롬프트 조립(`정의 + [Subagent Task]`)
 *  - `toolPolicy`: `tools: none` → {mode:"none"} / 콤마 리스트 → allow / 미지정 → undefined
 *  - `leanMemory`: `tools: none` 에이전트는 메모리 생략(단순작업 child)
 *  - `presentOptions` 는 **넘기지 않는다**(아래 주석 — 답이 돌아올 자리가 없다)
 */
const buildAgentChildInput = (o: {
  jobId: string;
  agent: Agent;
  def: string;
  prompt: string;
  targetCwd: string;
  parentInput: RegionASdkInput;
  abortSignal: AbortSignal;
  /** detached 경로만 넘긴다 — 돌고 있는 서브에 지시를 얹는 채널(ADR §2). */
  steering?: SteeringChannel;
}): RegionASdkInput => {
  const toolPolicy = deriveToolPolicy(o.agent.tools);
  const leanMemory = deriveLeanMemory(o.agent);
  return {
    text: o.def.trim() === "" ? `[Subagent Task]: ${o.prompt}` : `${o.def}\n\n[Subagent Task]: ${o.prompt}`,
    threadKey: `agent:${o.jobId}`,
    turnOrigin: "subagent",
    channel: o.parentInput.channel,
    cwd: o.targetCwd,
    subagentDepth: 1,
    abortSignal: o.abortSignal,
    ...(toolPolicy !== undefined ? { toolPolicy } : {}),
    ...(leanMemory ? { leanMemory: true } : {}),
    // ★presentOptions 는 **전파하지 않는다** (2026-10-09 적대 검토 — 2026-07-17 전파를 되돌림). 자식이 띄운 선택지는
    //  어댑터가 `agent:<jobId>` 좌표로 대기 답을 기억하는데, 사용자의 답은 **사람의 세션**으로 들어온다 — 그 답을 받을
    //  자리가 자식에게 없어 보기만 뜨고 고른 값은 아무에게도 안 갔다. 서브는 물을 게 생기면 결과로 **부모에게 보고**하고,
    //  사용자에게 묻는 것은 사람과 대화 중인 부모가 한다(prompt-options 미등록 = 그 도구가 안 보인다).
    ...(o.steering !== undefined ? { steering: o.steering } : {}),
  };
};

/**
 * **백그라운드 서브에이전트 실행** — `spawn_agent(wait:false)` (ADR 2026-08-19).
 *
 * 동기 반환한다(자식은 detached promise). throw 금지 — 모든 종료는 `onWorkerComplete`
 * 로 닫는다. 형태는 `worker-registry.ts` 의 runner 와 같다: 그쪽이 이미 스티어 채널·
 * 잔여 회수·자원 해제·통지를 다 갖고 있어서, 새 프리미티브가 **0개**다.
 *
 * ★매니저 runner 와 **다른 점 하나**: 하드 백스톱(Promise.race)을 두지 않는다. 매니저는
 *  `WORKER_TIMEOUT_MS` 를 갖지만 서브는 `createJobAbort(timeoutMs: SUBAGENT_TIMEOUT_MS)`
 *  가 이미 자체 상한이고, 그 위에 두 번째 상한을 얹으면 어느 쪽이 끊었는지 로그가
 *  갈린다(경계 순서 불변식은 *중첩*을 요구하지 중복을 요구하지 않는다).
 */
export const startDetachedAgent = (o: {
  jobId: string;
  agent: Agent;
  def: string;
  prompt: string;
  targetCwd: string;
  parentInput: RegionASdkInput;
  abort: { signal: AbortSignal; done: () => void };
  /**
   * 자식 실행 주입 — **검사 전용**. 기본은 진짜 `runRegionA`.
   *
   * ★왜 이음매가 필요한가 (2026-08-20 전체 검토 A-F1, 위험도 5): 이 함수 안의
   *  `onWorkerComplete` 호출을 **지워도 1,299건 스위트가 전부 초록**이었다. 결과가
   *  아무에게도 안 가고, `markDone/markFailed` 가 그 안이라 잡이 영원히 running 으로
   *  굳고, 매니저는 자기 상한(SUBAGENT_TIMEOUT_MS)까지 그 자식을 거둔다 — 헤드라인 기능이 통째로 무음 사망.
   *  회귀가 `onWorkerComplete` 를 **직접** 부르고 실행 경로는 문자열로만 봤기 때문이다.
   *  모델 호출만 갈아끼우면 나머지 배선은 **진짜로** 돌릴 수 있다.
   */
  __runForTest?: (input: RegionASdkInput) => Promise<RegionASdkOutput>;
}): void => {
  void (async () => {
    const {
      onWorkerComplete,
      setSteerChannel,
      clearSteerChannel,
      getSteerChannel,
      WORKER_STEERING_ENABLED,
      SUBAGENT_TIMEOUT_MS,
      WORKER_HARD_GRACE_MS,
      WorkerTimeoutError,
      asFiniteTimeoutMs,
      failureOutcome,
    } = await import("../../worker-jobs.js");
    const { createSteeringChannel, partitionSteering } = await import("../../steering.js");

    // ★서브에도 스티어 채널 (ADR §2). 오래 도는 게 기본이 되면 개입 수단이 있어야 한다.
    //  `setSteerChannel` 은 jobId 기준이라 kind 를 안 본다 — 매니저용으로 만든 배관이
    //  그대로 맞는다(중복 구현 0). 끄면(WORKER_STEERING_ENABLED=0) 채널 자체를 안 만든다:
    //  steering 유무가 claude 실행 경로(string-prompt ↔ streaming-input)를 바꾸므로.
    const steerCh = WORKER_STEERING_ENABLED ? createSteeringChannel() : undefined;
    if (steerCh !== undefined) setSteerChannel(o.jobId, steerCh);

    let outcome: WorkerOutcome;
    // ★도구 스텝 카운터·구독 해제는 `try` **밖**에 둔다 — finally 와 결과 판정이 둘 다 본다.
    let childToolSteps = 0;
    let unsubTools: () => void = () => {};
    /** 서브가 끝나는 순간 도착해 반영 못 한 지시(원문). 결과 보고 뒤에 정직 통지. */
    let pendingSteerNotice: string[] = [];
    /** 같은 창에 도착한 소환자 작업의 지시 — 보낸 작업에게 돌려준다(`onWorkerComplete`). */
    let pendingSummonerSteers: SteeringInput[] = [];
    try {
      const inject = o.__runForTest;
      const { runRegionA, resolveModelChain } = inject
        ? { runRegionA: null as never, resolveModelChain: (() => []) as unknown as typeof import("../index.js").resolveModelChain }
        : await import("../index.js");
      const chain = resolveModelChain(o.agent.model, o.targetCwd);
      const childInput = buildAgentChildInput({
        jobId: o.jobId,
        agent: o.agent,
        def: o.def,
        prompt: o.prompt,
        targetCwd: o.targetCwd,
        parentInput: o.parentInput,
        abortSignal: o.abort.signal,
        ...(steerCh !== undefined ? { steering: steerCh } : {}),
      });
      // ─── 자식이 **도구를 한 번도 안 썼나** — 품질 신호 (2026-08-08) ──────────────
      //  실측 근거: 파일을 읽으라고 시켰는데 도구 0회로 값을 지어냈고(실제 0.18.0 인데
      //  "0.5.5"), 40초 대기를 17초에 백그라운드로 던지고 끝냈다. 정상 건은 9~30회 쓴다.
      //  ★단정하지 않는다 — 요약·판단만 시키면 0회가 정상이다. 실패로 닫지 않고 신호만.
      //  ★★**여기로 옮겼다** (2026-09-03). 종전엔 `spawn_agent` 의 awaited 분기에만 있었는데,
      //   `wait` 인자를 없애 모든 서브가 이 경로로 오면서 그 분기가 사라졌다 — 같이 안 옮겼으면
      //   **감지가 통째로 죽는다**(회귀가 잡았다). 「A 를 바꿨으면 A 에 의존하던 B 를 봐라」.
      const childKey = `agent:${o.jobId}`;
      const busRef = getEventBus();
      unsubTools = busRef.subscribe((ev) => {
        if (ev.type !== "llm.activity") return;
        if (ev.payload?.threadKey !== childKey) return;
        // ★allowlist 다 — `kind !== "text"` 로 쓰면 denylist 라 새 kind 가 생기면 조용히 열린다.
        //  ★단위 주의: 도구 1개당 start+end 2건이 온다 — `=== 0` 판정에만 쓰므로 무해하다.
        if (ev.payload?.kind !== "tool") return;
        childToolSteps += 1;
      });

      const childP = inject
        ? inject(childInput)
        : runRegionA(childInput, chain.length > 0 ? { chain } : undefined);

      // ─── 하드 백스톱 — **형제(worker-registry)와 대칭** (2026-08-22) ──────────────
      //  ★없었다. `abort.signal` 은 LLM 스트림은 끊지만 hung MCP callTool 은 못 끊는다
      //   (MCP 한계). 매니저 레인엔 2026-06-20 에 이 race 가 들어갔는데 **이 레인은 그대로**
      //   였다 — 또 "한 쪽만 고치고 옆 레인을 안 봤다".
      //  실측(2026-08-22, `_workspace/probe_agent_timeout_notice.ts`): abort 를 무시하는
      //   자식을 상한 400ms 로 띄우면 매니저는 실패 통지 1건이 나가는데, 이 레인은 12초
      //   관측 내내 **잡이 running 으로 굳고 통지 0건**이었다. `onWorkerComplete` 가 영영
      //   안 불리므로 사용자는 끝났는지조차 모른다 — 사용자 신고 "타임아웃 이후 아무런
      //   응답이 없어" 의 실체.
      //  ★상한이 무한이면(현행 기본) 타이머를 안 건다 — `setTimeout(fn, Infinity)` 은 1ms
      //   로 클램프돼 모든 서브가 즉시 죽는다. 그 경우 종료 경로는 사용자 취소뿐이고,
      //   잡은 카드에 계속 "진행 중" 으로 **보인다**(조용한 죽음 아님).
      const bounded = Number.isFinite(SUBAGENT_TIMEOUT_MS);
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      const out = await (async (): Promise<RegionASdkOutput> => {
        if (!bounded) return childP;
        const hardDeadline = new Promise<never>((_resolve, reject) => {
          hardTimer = setTimeout(
            () => reject(new WorkerTimeoutError(SUBAGENT_TIMEOUT_MS)),
            // ★클램프 필수 — 매니저 레인과 같은 이유(검토 F2).
            asFiniteTimeoutMs(SUBAGENT_TIMEOUT_MS + WORKER_HARD_GRACE_MS),
          );
          (hardTimer as { unref?: () => void }).unref?.();
        });
        // 버려진 자식의 늦은 reject 흡수 — unhandledRejection→crash-fast 오발 방지
        // (worker-registry 동형).
        void childP.catch(() => {});
        try {
          return await Promise.race([childP, hardDeadline]);
        } finally {
          if (hardTimer !== undefined) clearTimeout(hardTimer);
        }
      })();
      outcome = { result: out.text };
    } catch (e) {
      outcome = failureOutcome(e);
    } finally {
      // 정상·throw·취소 모두 해제 — 구독 누수 0(worker-registry 동형 패턴).
      try { unsubTools(); } catch { /* best-effort */ }
      o.abort.done();
      // 스티어 채널 종료 + 잔여 회수. 서브에겐 다음 턴이 없으므로 그냥 close 하면 막
      // 도착한 지시가 조용히 사라진다(매니저와 같은 손실창 — 같은 처리로 닫는다).
      if (steerCh !== undefined) {
        // ★**레지스트리에서 현재 채널을 다시 읽는다** (2026-08-20 적대 검토 A-F5).
        //  `steerJob` 은 채널이 닫혔어도 잡이 살아 있으면 갈아끼우고 `"delivered"` 를 준다.
        //  그런데 여기서 **자기 지역 변수**를 drain 하면 그 새 채널을 아무도 안 읽는다 —
        //  지시가 사라지는데 사용자에겐 "전달했어요" 가 뜨고, 잔여 통지조차 안 나간다.
        //  (`startDetachedAgent` 는 회전을 안 하므로 항상 이 창에 노출돼 있었다.)
        const current = getSteerChannel(o.jobId) ?? steerCh;
        clearSteerChannel(o.jobId);
        current.close();
        // ★출처로 가른다 (2026-10-25) — 소환자(매니저)가 보낸 지시를 «방금 보내신 지시» 로 사용자에게 돌리지 않는다.
        //  분류는 매니저 러너와 같은 함수 한 곳(`partitionSteering`), 결정은 `onWorkerComplete` 한 곳.
        const leftover = [...current.drain()];
        // 지역 참조가 다른 객체면 그쪽 잔여도 함께 회수한다(교체 순간 갇힌 것).
        if (current !== steerCh) {
          steerCh.close();
          leftover.push(...steerCh.drain());
        }
        const parts = partitionSteering(leftover);
        pendingSteerNotice = parts.userMessages.map((m) => m.raw).filter((t) => t !== "");
        pendingSummonerSteers = parts.summonerMessages;
      }
    }

    // 도구 0회 신호 — 성공했을 때만 본다(실패는 원인이 따로 있다).
    const { toolsWereExpected } = await import("./tools-expected.js");
    if ("result" in outcome && childToolSteps === 0 && toolsWereExpected(o.prompt)) {
      console.warn(
        `[agent-no-tools] ${o.parentInput.threadKey} 서브에이전트 '${o.agent.name}' 가 ` +
          `도구를 **한 번도 쓰지 않고** 끝났습니다(내부 스텝 0). 지시가 파일·명령 실행을 ` +
          `요구했다면 결과가 지어낸 것일 수 있습니다 — 반환 ${outcome.result.length}자.`,
      );
      try {
        getEventBus().publish({
          // ★`worker.` 접두 금지 — sse.js 가 worker.* 를 타입 없이 블라인드 라우팅해
          //  상태 없는 페이로드가 카드 상태를 건드린다. 잡 생애주기가 아니라 품질 신호다.
          type: "llm.agent_no_tools",
          ts: Date.now(),
          payload: {
            channel: o.parentInput.channel,
            threadKey: o.parentInput.threadKey,
            jobId: o.jobId,
            agentName: o.agent.name,
            task: o.prompt.slice(0, 200),
            resultChars: outcome.result.length,
          },
        });
      } catch { /* best-effort — 관측 실패가 완료를 무르지 않는다 */ }
    }

    // 결과를 소환자에게 — 매니저면 그 턴의 steering 큐, 세션이면 새 턴(deliverToSummoner).
    // ★늦게 온 지시도 넘긴다 — 싣거나 통지하는 판단은 onWorkerComplete 한 곳이다(2026-10-02).
    try {
      await onWorkerComplete(o.jobId, outcome, pendingSteerNotice, pendingSummonerSteers);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(
        `agent-registry: 백그라운드 서브 완료 통지 예외 흡수 (job=${o.jobId}): ${reason}`,
      );
    }

  })();
};

/**
 * codex 어댑터 mcpServers 등록용 spawn_agent server 팩토리.
 *  - parentInput: 현재 turn input — child 의 channel/cwd 상속 + threadKey 파생.
 *
 * V7.2.d — child 를 **agent 정의의 `model:` 등급**으로 실행한다 (Claude Code
 * sub-agent model 답습). agent.model = "high"/"mid"/"low" 등급 → `MODEL_TIER_*`
 * 폴백 풀, 또는 "provider:model" 직접. runRegionA(facade)로 위임해 어느 어댑터든
 * (claude/codex/...) child 가능 — runner 고정(codex) 폐기. circular 회피 위해
 * runRegionA/resolveTier 는 lazy import.
 */
export const createSpawnAgentMcpServer = (
  parentInput: RegionASdkInput,
): McpSdkServerConfigWithInstance => {
  const spawnTool = tool(
    // ★**등록 이름이 곧 정의점이어야 한다** (2026-09-11 적대 검토 G). 종전엔 여기 리터럴이고
    //  `subagent-tools.ts` 의 상수는 그 **거울**이었다 — 형제 `todo-mcp.ts` 는 이미 상수를
    //  쓰고 있어 비대칭이었고, 실제로 «등록 이름만 바꾸고 상수는 낡은 채로» 두는 변이가
    //  어휘 검사를 통과했다(다른 검사 둘이 우연히 막았을 뿐).
    DAEMON_SUBAGENT_TOOL,
    "서브에이전트(역할 명세 `name` 또는 등급 `tier`)를 **띄우고 즉시 jobId 를 돌려줍니다** — 기다리지 않습니다. 결과가 필요하면 `wait_for_worker([jobId, ...])` 로 합류하세요. ★**서로 독립인 일은 전부 띄운 뒤 한 번에 합류하세요** — 그러면 자식들이 동시에 돕니다. 하나 띄우고 바로 합류하기를 반복하면 줄을 서게 되니, 앞 결과가 있어야 다음을 정할 수 있을 때만 그렇게 하세요. 모델은 `tier` 로 정합니다 — 명세(`name`)를 쓰면 그 명세의 모델이 기본이고 `tier` 가 덮습니다, 명세 없이 `tier` 만 주면 그 등급의 즉석 서브에이전트입니다(기준은 `tier` 설명). 역할 명세 인덱스는 작동 컨텍스트의 `## 사용 가능 서브에이전트` 섹션에 이미 실려 있습니다. 서브에이전트는 자체적으로 다시 spawn 할 수 없습니다 (depth 1 제한). **`path`(폴더 경로)를 주면 그 폴더 컨텍스트로 실행됩니다 — 그 폴더의 에이전트 명세로 생성되고, 그 폴더 전용 스킬/파일작업(상대경로)이 그 폴더 기준이 됩니다. 미지정 시 현재 컨텍스트 상속.** 그 폴더에 무슨 에이전트/스킬이 있는지는 project_capabilities 로 먼저 확인하세요. 합류하지 않고 턴을 끝내도 결과는 사라지지 않습니다 — 끝나면 당신에게 돌아옵니다(당신이 매니저면 진행 중인 턴에 이어지고, 메인 대화면 새 답변으로 옵니다). 규모가 크고 스스로 팬아웃까지 해야 하는 작업은 run_in_background(매니저) 가 더 맞습니다. **`label` 에 이 작업이 무엇인지 한 줄로 적어 주세요** — 백그라운드 작업 카드에서 여럿을 구분하는 데 씁니다(`name` 은 에이전트 이름이지 제목이 아닙니다).",
    {
      // ★`subagent_type` 은 SDK 빌트인 `Agent` 의 인자 이름이다 (2026-08-08).
      //  그 도구를 차단한 뒤에도 모델은 **습관으로** 그 이름을 부르고(그래서 toolAliases 로
      //  여기로 회수한다), 그때 인자는 **기억 속 SDK 스키마**로 온다 — 차단 상태에선 우리
      //  스키마가 컨텍스트에 없으니까. 실측: 첫 호출이 `subagent_type:"Explore"` 로 와서
      //  검증 에러 → 모델이 스키마를 다시 읽고 재호출(자가 교정은 됐지만 실패 카드가 남았다).
      //  둘 다 받아 그 왕복을 없앤다. 정본은 `name` — 설명·인덱스가 쓰는 이름이다.
      // ★설명을 단다 (2026-09-01 사용자 신고). 비서가 **이름 자리에 제목을 넣어** 호출했고
      //  «미발견» 을 받은 뒤 `deep` 으로 다시 불렀다. 원인 둘 다 여기 있었다:
      //  ①`name` 에 «목록에 있는 이름이어야 한다» 는 말이 없었고 ②작업 제목을 넣을 자리가
      //  아예 없었다(매니저의 `run_in_background` 엔 `label` 이 있다). 모델이 설명을 쓰고
      //  싶으면 남는 문자열 칸은 `name` 뿐이다 — 스키마가 그렇게 유도한 것이다.
      name: z
        .string()
        .min(1)
        .optional()
        .describe(
          "선택 — **역할 명세**의 이름(작동 컨텍스트의 `## 사용 가능 서브에이전트` 에 있는 것만). 고정된 역할과 작업 지침이 필요할 때 쓰세요. 그냥 일을 맡길 땐 비우고 `tier` 로 등급만 정하면 됩니다. ★작업 제목을 여기 쓰지 마세요 — 제목은 `label` 입니다.",
        ),
      subagent_type: z.string().min(1).optional(),
      // ★등급 = 모델, 이름 = 역할 (2026-10-03 정태님). 기본 범용 명세(deep·general·quick·explore)는 «모델 등급 + 일반론»
      //  이라 모델 프로필과 같은 선택을 두 이름 체계로 했다 — 그래서 뺐고, 등급은 매니저처럼 여기서 직접 준다.
      //  이름과 같이 주면 명세의 모델을 덮는다(Claude Code Agent 의 `model` 과 같은 규칙).
      tier: z.string().min(1).optional().describe(tierDescription("서브에이전트")),
      // `model` 은 Claude Code Agent 도구의 인자 이름이다 — 모델이 습관으로 그렇게 부르면 `tier` 로 받는다(`subagent_type` 과 같은 처리).
      //  종전 안내문이 `model` 이라고 시켰던 것도 있다: 받지 않으면 모르는 키로 걸러져 **조용히 기본 모델**이 됐다(적대 검토 P-1).
      model: z.string().min(1).optional(),
      prompt: z.string().min(1).describe("서브에이전트에게 줄 작업 지시 — 사용자의 언어로(코드·식별자·인용은 원문)."),
      // ★작업 제목 (2026-09-01) — 매니저의 `run_in_background({label})` 과 같은 자리.
      //  없으면 잡 카드가 전부 `deep`·`general` 로만 보여 여럿을 동시에 띄우면 구분이 안 된다.
      label: z
        .string()
        .optional()
        .describe(
          "이 작업이 무엇인지 한 줄, 사용자의 언어로(예: 'Q6-5b 회귀 감사'). 백그라운드 작업 카드에 에이전트 이름과 함께 표시됩니다. 미지정이면 에이전트 이름만 보입니다.",
        ),
      path: z.string().optional(),
      // ★`wait` 인자는 **없앴다** (2026-09-03). 실사용 잡 21건이 전부 `wait:true` 였다 —
      //  설명에 `wait:false` 안내가 이미 있었는데 **한 번도** 안 쓰였다. 인자가 죽어 있었고
      //  기본값이 곧 동작이었다(같은 태스크 5런이 전부 직렬, 벽시계 3.41배).
      //  그래서 「띄우기」와 「기다리기」를 **동사 둘로 갈랐다**: 여기는 항상 띄우기,
      //  기다리기는 `wait_for_worker`.
    },
    async (rawArgs) => {
      const agentName = rawArgs.name ?? rawArgs.subagent_type;
      const tier = (rawArgs.tier ?? rawArgs.model)?.trim() || undefined;
      // 잡 카드·중복 판정에 쓰는 이름 — 명세가 없으면 등급으로 보인다.
      const shownName = agentName ?? `subagent(${tier ?? "default"})`;
      const args = { ...rawArgs, name: shownName };
      // 관측 잡 (kind:'agent') — 서브에이전트를 매니저와 동일한 대시보드 잡으로 노출
      // (ADR 2026-07-03 subagent-worker-unify, Phase A). 실행 모델은 불변(블로킹 await).
      // markDone/markFailed 는 재주입을 안 타므로 U-I1(재주입=매니저만) 자동 충족.
      // 자식 실행 threadKey = `agent:<jobId>` → 활동(llm.activity)이 그 좌표로 흘러
      // 대시보드가 매니저(`worker:`)와 동형으로 서브 카드에 귀속(per-step 관측).
      const { registerJob, markFailed, createJobAbort, WorkerCancelledError, SUBAGENT_TIMEOUT_MS, spawnNotifyDest } =
        await import("../../worker-jobs.js");
      // 중복 스폰 판정 — LLM 무관 공용(어댑터 3종에 흩어지지 않게 코어에 둔다).
      const { findDuplicateSpawn, rememberSpawn, spawnKey } = await import("../../spawn-dedupe.js");
      let jobId: string | undefined;
      let abort: ReturnType<typeof createJobAbort> | undefined;
      try {
        // ★3a(2026-07-07) — 위임 대상 cwd 결정. path 지정 시 그 폴더로 스코프
        // (상대경로는 부모 cwd 기준 절대화), 미지정 시 부모 cwd 상속(회귀 0). 이 cwd 로
        // 에이전트 명세를 발견하고 자식을 실행 → 자식이 그 폴더의 에이전트/스킬/파일
        // 작업(상대경로) 정합. 서로 다른 path 로 다중 호출 = 폴더(프로젝트)별 병렬 위임.
        // ★코어는 "프로젝트"를 모른다 — 인자는 일반 path(디렉터리)일 뿐(단방향 §0).
        const parentCwd = parentInput.cwd ?? process.cwd();
        const targetCwd =
          args.path !== undefined
            ? path.resolve(parentCwd, args.path)
            : parentCwd;
        // agent 정의 회수 (model 등급 포함). 우선순위 project > plugin > user.
        // targetCwd 로 발견 → project 지정 시 그 프로젝트의 에이전트 명세를 집는다.
        {
          const bad = await unresolvableTierText(tier, targetCwd);
          if (bad !== undefined) return errText(bad);
        }
        const agents = agentName === undefined ? [] : await discoverAgents(targetCwd);
        // ★대소문자를 구분하지 않는다 (2026-08-08). 모델이 SDK 어휘를 습관으로 쓰면
        //  `Explore`(대문자)로 오는데 우리 정의는 `explore` 다 — 한 글자 차이로 미발견이었다.
        //  이름은 파일명에서 오고 전부 소문자-하이픈이라(전수 확인) 폴딩 충돌이 없다.
        //  ★앞 라운드엔 이 수정을 `getAgentDefinition` 에 넣었는데 **그 함수는 호출자가
        //   0개**였다(레드팀 적발). 고치는 자리를 확인하지 않으면 고친 게 아니다.
        const wanted = agentName?.toLowerCase();
        const cands = wanted === undefined ? [] : agents.filter((a) => a.name.toLowerCase() === wanted);
        if (agentName !== undefined && cands.length === 0) {
          // ★후보를 **알려준다**. 종전엔 막다른 문자열이라 모델이 턴 하나를 더 태웠다 —
          //  같은 스코프에 목록이 있는데 안 쓰고 있었다.
          // ★등급 이름(`deep`·`high` 등)을 **몰래 등급으로 바꾸지 않는다** — 이름이 곧 등급이던 겹침이 코드에서 되살아난다.
          //  대신 고칠 길을 같이 준다(옛 기본 명세를 부르던 스킬·습관이 한 번에 고치게).
          const names = agents.map((a) => a.name).sort();
          const shown = names.slice(0, 20).join(", ");
          return errText(
            `'${agentName}' 라는 서브에이전트 명세가 없습니다. 그냥 일을 맡기려면 name 없이 tier(모델 프로파일 이름 — 예: high·mid·low — 또는 provider:model)만 주세요. ` +
              `역할 명세는 이 이름들만 됩니다: ${shown || "(없음)"}` +
              (names.length > 20 ? ` 외 ${names.length - 20}개(find_agents 로 검색)` : ""),
          );
        }
        const found =
          cands.find((a) => a.source === "project") ??
          cands.find((a) => a.source === "plugin") ??
          cands[0];
        // 즉석 서브에이전트 — 본문 없이 맡긴 일만(공용 시스템 프롬프트·역할 헌법은 그대로 받는다).
        const agent: Agent =
          found === undefined
            ? { name: shownName, description: "즉석 서브에이전트", filePath: "", source: "builtin", ...(tier !== undefined ? { model: tier } : {}) }
            : tier !== undefined
              ? { ...found, model: tier }
              : found;
        const def = found === undefined ? "" : await fs.readFile(found.filePath, "utf8");

        // ★같은 창에 **같은 인자**로 또 왔으면 다시 안 띄운다 (2026-08-20 사용자 신고).
        //  모델이 한 응답에 동일 `spawn_agent` 을 두 번 발행해 에이전트가 둘 떴다(토큰 2배).
        //  병렬 팬아웃은 이 기능의 목적이라 막지 않는다 — 막는 건 **동일 인자**뿐이다.
        //  조용히 삼키지 않고 로그를 남긴 뒤, 모델에겐 **이미 띄웠다는 사실**을 돌려준다.
        // 키는 **한 번** 계산해 조회·기억이 같이 쓴다 — 두 곳에 따로 적으면 한쪽만 고쳐져 중복 방지가 통째로 죽는다(재검토 D1).
        // 등급을 키에 넣는다 — 같은 명세를 다른 등급으로 동시에 띄우는 건 중복이 아니다(적대 검토 P-4).
        const dedupeKey = spawnKey({ tool: "spawn_agent", name: `${args.name}@${tier ?? ""}`, prompt: args.prompt, path: targetCwd });
        {
          const key = dedupeKey;
          const dup = findDuplicateSpawn(parentInput.threadKey, key, Date.now());
          if (dup !== undefined) {
            console.warn(
              `[spawn-dedupe] '${args.name}' 를 같은 인자로 다시 소환하려 했습니다 — ` +
                `기존 jobId=${dup} 를 그대로 씁니다 (thread=${parentInput.threadKey}).`,
            );
            return okText(
              `'${args.name}' 는 **이미 방금 띄웠습니다** (jobId=${dup}). 같은 인자라 새로 띄우지 않았습니다.\n` +
                `그 작업이 끝나면 결과가 돌아옵니다 — 다시 부르지 말고 계속 진행하세요.`,
            );
          }
        }

        // 관측 잡 등록 — threadKey=부모(어느 대화가 띄웠나 상관), 실행은 agent:<jobId>.
        // channelUserId 는 재주입/통지용인데 agent 잡은 둘 다 안 하므로 빈 문자열.
        jobId = registerJob({
          kind: "agent",
          agentName: args.name,
          modelTier: agent.model ?? "default",
          // 실행 cwd 기록 — 대시보드가 프로젝트별 서브에이전트 귀속(ADR §6 G2).
          // targetCwd = path 지정 시 그 폴더, 미지정 시 부모 cwd(=무귀속 근사).
          cwd: targetCwd,
          // 제목이 있으면 제목, 없으면 종전대로 에이전트 이름(회귀 0).
          label: args.label !== undefined && args.label.trim() !== "" ? args.label.trim() : args.name,
          task: args.prompt,
          threadKey: parentInput.threadKey,
          channel: parentInput.channel,
          // ★종전엔 `""` 였고 주석이 "agent 잡은 재주입·통지를 둘 다 안 하므로" 라고
          //  단언했다. `wait:false` 가 생기면서 **그 단언이 거짓이 됐다** — detached 서브는
          //  onWorkerComplete 를 타고 소환자에게 결과를 돌려준다. 매니저와 같은 근거로
          //  같은 값을 쓴다(재주입 reply 는 threadKey 로 좌표를 잡는다, worker-registry 동형).
          //  awaited 경로는 이 필드를 안 읽으므로 값이 생겨도 회귀 0.
          channelUserId: parentInput.threadKey,
          // 보고 좌표 — 매니저와 **같은 판정**(spawnNotifyDest). 빠져 있어 텔레그램에서 띄운
          //  서브의 결과 보고가 세션 id 를 chatId 로 써서 사라졌다(2026-09-26).
          notifyDest: spawnNotifyDest(parentInput),
          // 띄운 턴의 egress 끔 — 이 서브의 보고도 따른다(매니저와 같다, 2026-12-15).
          ...(parentInput.noEgress === true ? { noEgress: true as const } : {}),
          // 실행 축 — 재시작 복구가 "통지할 소환자가 있나" 를 이걸로 가른다(ADR Q0).
          detached: true, // 항상 비동기 — 기다리기는 `wait_for_worker` 가 한다.
        });
        rememberSpawn(
          parentInput.threadKey,
          dedupeKey,
          jobId,
          Date.now(),
        );

        // 취소용 abort 핸들 (U-I4 개정, 2026-07-17) — 백그라운드 잡 카드 중지 버튼이 이
        // jobId 로 cancelJob() 을 부르면 signal 이 abort 돼 runRegionA 가 reject 한다.
        // timeoutMs 생략 = cancel-only(자동 타임아웃 없음 — 부모 턴 종속). 매니저는 timeoutMs 지정.
        // ★자체 상한을 준다 (2026-07-29 검토). 종전엔 cancel-only 라 멈춘 서브에이전트가
        //  부모 턴을 브리지 천장까지 잡았다. 안쪽(이 상한)이 바깥(천장=상한+5분)보다 먼저
        //  끝나야 "무엇이 왜 끝났는지" 가 정확히 남는다 — 경계 순서 불변식의 안쪽 축.
        abort = createJobAbort(jobId, { timeoutMs: SUBAGENT_TIMEOUT_MS });

        // ─── wait:false — 소환하고 **턴을 놓는다**. 책임은 안 놓는다 (ADR 2026-08-19) ───
        //  결과는 `deliverToSummoner` 가 소환자에게 되돌린다: 매니저면 그 턴의 steering
        //  큐로, 세션이면 새 턴으로. 즉 "안 기다리지만 반드시 거둔다".
        //  ★abort 는 여기서 done() 하면 안 된다 — 자식이 아직 돌고 있고, 중지 버튼·
        //   부모 취소 캐스케이드가 이 핸들로 자식을 끊는다. detached runner 가 해제한다.
        // 항상 비동기 — 띄우고 jobId 만 돌려준다. 기다리기는 `wait_for_worker`.
          startDetachedAgent({
            jobId,
            agent,
            def,
            prompt: args.prompt,
            targetCwd,
            parentInput,
            abort,
          });
          abort = undefined; // 아래 공통 finally 가 조기 해제하지 않도록 소유권 이전.
          return okText(
            `'${args.name}' 를 백그라운드로 시작했습니다 (jobId=${jobId}).\n` +
              `기다리지 않고 계속 진행하세요 — 끝나면 결과가 당신에게 돌아옵니다.\n` +
              `진행 상황은 list_workers, 중지는 cancel_worker 로 볼 수 있습니다.` +
              untrustedDelegationNote(targetCwd),
          );


        // ★옛 **awaited 경로**(`wait:true`)는 지웠다 (2026-09-03). 인자를 없애 항상 비동기가
        //  됐으므로 여기까지 도달할 수 없다 — 남기면 «같은 일을 하는 두 벌» 이 되고,
        //  둘 중 안 도는 쪽은 조용히 낡는다([[feedback_simple_composable_no_duplication]]).
        //  기다리기는 `wait_for_worker` 가 한다.
      } catch (e) {
        // 위 finally 가 이미 abort.done() 을 부르므로 여기서 재호출 불요(멱등이라도 무해).
        const isCancelled = e instanceof WorkerCancelledError;
        const msg = isCancelled
          ? "사용자 요청으로 취소되었습니다."
          : e instanceof Error
            ? e.message
            : String(e);
        // #1 가드(markDone/markFailed 의 status==="cancelled" 보존)가 있어 여기서 markFailed 를
        // 불러도 이미 cancelled 인 잡은 뒤집히지 않는다 — 안전하게 그대로 호출.
        if (jobId !== undefined) markFailed(jobId, msg);
        return errText(msg);
      }
    },
  );

  // find_agents — 인덱스가 상한(AGENT_INDEX_CAP)으로 잘렸을 때, 필요한 서브에이전트를
  // 이름/키워드로 검색(ADR 2026-07-07-capability-index-scaling). 부분일치, throw 0.
  // parentInput.cwd 소스라 인덱스↔검색↔spawn 정합.
  const findAgentsTool = tool(
    "find_agents",
    "이름·설명에 query 가 포함된 서브에이전트를 검색합니다. 사용 가능 서브에이전트가 많아 인덱스에 다 표시되지 않을 때 키워드/이름 조각으로 찾을 때 사용. 찾은 뒤 spawn_agent 로 위임하세요.",
    { query: z.string().min(1) },
    async (args) => {
      try {
        const agents = await discoverAgents(parentInput.cwd ?? process.cwd());
        const q = args.query.toLowerCase();
        const matched = agents.filter(
          (a) =>
            a.name.toLowerCase().includes(q) ||
            a.description.toLowerCase().includes(q),
        );
        if (matched.length === 0) {
          return errText(`'${args.query}' 에 매칭되는 서브에이전트가 없습니다.`);
        }
        const lines = matched
          .slice(0, 50)
          .map(
            (a) =>
              `- ${a.name} (모델: ${a.model ?? "default"}): ${a.description}`,
          );
        return okText(
          `'${args.query}' 매칭 서브에이전트 ${matched.length}개:\n${lines.join("\n")}`,
        );
      } catch (e) {
        return errText(e instanceof Error ? e.message : String(e));
      }
    },
  );

  /**
   * **합류(join)** — 띄워둔 자식이 끝날 때까지 기다렸다가 결과를 받는다.
   *
   * ★왜 이 도구가 생겼나 (2026-09-03 실측). `spawn_agent` 이 `wait` 인자 하나로 «띄우기» 와
   *  «기다리기» 를 겸하고 있었고, 그래서 **넷을 띄우면 자동으로 줄섰다** — 같은 태스크
   *  5런이 전부 직렬이었고 벽시계가 상대 엔진의 3.41배(135초 vs 40초)였다. 기계는 병렬을
   *  지원하는데(겹침 52% 런이 실제로 있었다) 기본값이 정하고 있었던 것이다.
   *  ★그리고 실사용 잡 **21건이 전부 `wait:true`** 였다 — 설명에 `wait:false` 안내가 이미
   *   있었는데 **한 번도** 안 쓰였다. 즉 인자는 죽어 있었고 「판단에 맡긴다」가 실제로는
   *   일어나지 않았다. 그래서 인자를 없애고 **동사를 둘로 갈랐다.**
   *
   * ★**소환과 같은 서버에 둔다** (2026-09-03, 정태님 지적으로 옮김). 처음엔 `worker-registry`
   *  에 뒀는데 그 서버는 `workers:"main"` 이라 **매니저가 못 닿는다** — 그런데 매니저는
   *  `agents:"manager"` 로 자식을 띄울 수 있다. 즉 «띄울 수는 있는데 합류할 수 없는» 상태였다.
   *  띄우는 자리와 거두는 자리는 **같은 도달 범위**여야 한다.
   * ★폴링을 **프로세스 안에서** 한다 — 모델 왕복 0. 대안(모델이 `list_workers` 를 반복 호출)은
   *  폴링 한 번마다 프롬프트 한 벌(82KB)을 다시 싣는다.
   * ★부분 실패는 **부분 결과를 준다** — 넷 중 하나가 실패해도 나머지 셋은 그대로 보고한다.
   *  통째로 실패시키면 성공분이 버려진다.
   */
  const waitForWorker = tool(
    "wait_for_worker",
    "띄워둔 서브에이전트·매니저가 **끝날 때까지 기다렸다가 결과를 받습니다**. `spawn_agent` 은 jobId 만 주고 바로 돌아오므로, 그 결과가 필요하면 이 도구로 합류하세요. **여러 jobId 를 한 번에 넘기면 그것들이 동시에 도는 채로 함께 기다립니다** — 서로 독립인 일은 전부 띄운 뒤 여기서 한 번에 거두세요(하나씩 띄우고 하나씩 기다리면 줄을 서게 됩니다). 하나가 실패해도 나머지 결과는 그대로 돌려줍니다.",
    {
      job_ids: z
        .array(z.string())
        .min(1)
        .describe("기다릴 jobId 목록. spawn_agent·run_in_background 가 반환한 값."),
      timeout_seconds: z
        .number()
        .optional()
        .describe("이만큼 지나면 아직 도는 것은 «진행 중» 으로 보고하고 돌아옵니다(작업은 계속 됩니다). 미지정이면 1분입니다. 안 끝났으면 다시 부르면 이어서 기다립니다."),
    },
    async (args, extra) => {
      try {
        // lazy import — capabilities → worker-jobs circular 회피(이 파일의 다른 경로와 동형).
        // ★`SUBAGENT_TIMEOUT_MS` 를 **안 쓴다** — 그건 «자식을 죽이는 시계» 이고 기본이
        //  `Infinity` 다(2026-09-03 P-A 실측). 여기는 «부모가 기다리는 시계» 라 유한해야 한다.
        const {
          awaitJobOutcome, claimJobJoin, releaseJobJoin, JOIN_WAIT_TIMEOUT_MS, jobLimitResumeLine,
          hasNoticesFor, takeNoticesForJoin, flushNoticeJoin,
        } = await import("../../worker-jobs.js");
        const { beginNoticeJoin, endNoticeJoin } = await import("../../job-notice.js");
        const capMs =
          args.timeout_seconds !== undefined && Number.isFinite(args.timeout_seconds)
            ? Math.max(1000, Math.round(args.timeout_seconds * 1000))
            : JOIN_WAIT_TIMEOUT_MS;
        // ★이 대기의 취소 신호 — 턴(`/stop`·턴 시한·잡 취소, 어댑터가 클로저로 넘긴 `parentInput`)과 도구 호출 자체(`extra.signal`,
        //  있는 SDK 만). codex 는 callTool 에 신호가 없어 앞쪽이 유일하다(file-ops Bash 와 같은 조합). 취소된 대기는 보고를 막지 못한다.
        const signals = [parentInput.abortSignal, (extra as { signal?: AbortSignal } | undefined)?.signal].filter(
          (x): x is AbortSignal => x !== undefined,
        );
        // ★선점을 **기다리기 전에** 전부 건다 — 하나씩 기다리며 걸면 그 사이에 끝난 자식이
        //  재주입으로 새어 나가 이중 보고가 된다.
        // ★2026-10-23 — 권리는 **이 작업의 직속 소환자**일 때만 생기고(좌표는 호출 문맥, 인자 아님) 이 호출의 토큰으로 든다.
        //  소환자가 아니어도 기다려 결과를 받는 건 된다(관찰) — 그 작업의 소환자 보고는 그대로 나간다(외부 GPT 검토 P1·P2).
        // ★보고 기본 생략 턴(작업자 알림 턴)은 권리를 얻지 않는다 — 관찰만(notify-owner-report-contract §3-1, GPT R1 #2). 권리가 있으면 완료 배달이
        //  보류되고 «넘겨받음» 으로 정산돼, 표시 없이 끝나는 이 턴이 최종 결과의 유일한 전달을 삼킨다. 알림 깨우기 좌표(`joinThread`)는 그대로 둔다.
        const claimAs = parentInput.reportOmittable === true ? undefined : parentInput.threadKey;
        const claims = args.job_ids.map((id) => claimJobJoin(id, claimAs, signals));
        const handed = new Set<string>(); // 응답에 «최종 상태» 로 실은 작업 — 그것만 «넘겨받음» 이다.
        let returned = false;
        const deadline = Date.now() + capMs;
        // ★이 턴(`T` = 부른 턴의 좌표)이 합류 중이라고 등록한다(2026-10-25 `notify_owner` 설계 §5.3). 그동안 `T` 앞으로 온 작업자 알림은
        //  스티어·메인 턴이 아니라 **이 합류가** 꺼내 맨 위에 싣고 곧바로 돌아온다 — 기다리던 id 와 무관하게. `finally` 에서 내리고,
        //  꺼내지 않고 끝났으면(시한·중단·예외) 남은 알림을 받을 자리로 넘긴다(결과를 잃지 않는 쪽으로 실패).
        const joinThread = typeof parentInput.threadKey === "string" ? parentInput.threadKey : "";
        beginNoticeJoin(joinThread);
        const noticeWaiting = (): boolean => joinThread !== "" && hasNoticesFor(joinThread);
        let woke = false;
        // ★**자식별로 조립한다** (2026-09-14). 종전엔 본문을 그대로 이어 붙였고, 어댑터
        //  진입 cap 이 **묶음 전체**에 걸려 가운데 자식이 통째로 사라졌다(실측: 18,169자 →
        //  표식 9개 중 5개, 둘째 자식 전멸). 자르는 자리를 자식별로 옮기고 머리에 명세를
        //  둔다 — 판정은 `join-response.ts` 한 곳이다.
        const entries: JoinEntry[] = [];
        try {
        for (const id of args.job_ids) {
          // 알림으로 깨어났으면 나머지 id 는 **기다리지 않고** 지금 상태로 적는다(시한 0).
          const left = woke ? 0 : Math.max(0, deadline - Date.now());
          const job = await awaitJobOutcome(id, left, undefined, signals, noticeWaiting);
          if (!woke && noticeWaiting() && !signals.some((s) => s.aborted)) woke = true;
          if (job !== undefined && job.status !== "running") handed.add(id);
          if (job === undefined) {
            entries.push({ jobId: id, label: "(알 수 없음)", status: "그런 작업이 없습니다(이미 정리됐거나 잘못된 id).", body: "" });
          } else if (job.status === "running") {
            entries.push({
              jobId: id,
              label: job.label,
              status: woke
                ? "⏳ 아직 진행 중 — 작업자 알림이 와서 일찍 돌아왔습니다(작업은 계속 됩니다). 결과가 필요하면 다시 wait_for_worker."
                : "⏳ 아직 진행 중 — 시한이 지나 기다리기를 멈췄습니다(작업은 계속 됩니다).",
              body: "",
            });
          } else if (job.status === "done") {
            entries.push({ jobId: id, label: job.label, status: "✅ 완료", body: job.result ?? "(결과 없음)" });
          } else if (job.status === "cancelled") {
            entries.push({ jobId: id, label: job.label, status: "🚫 취소됨", body: "" });
          } else {
            // 한도로 멈춰 재개를 걸었으면(또는 상한이면) raw 통지와 **같은 칸**의 한 줄을 붙인다(2026-10-23 §3.8).
            // 마무리 단계 실패면 완성된 본 보고(원결과)를 본문으로 — 상태는 실패 그대로(2026-10-31 완료 보고 복구 §4-1). 자르기는 `join-response.ts` 그대로.
            entries.push({
              jobId: id,
              label: job.label,
              status: `🔴 실패${job.result !== undefined ? "(실패 전 보고는 아래)" : ""} — ${job.error ?? "(원인 미상)"}${jobLimitResumeLine(job)}`,
              body: job.result ?? "",
            });
          }
        }
        // 취소된 대기는 결과를 넘기지 않는다 — 받는 턴이 이미 죽었다. 보류된 결과는 아래 해제가 소환자 보고로 보낸다.
        if (signals.some((s) => s.aborted)) {
          return { content: [{ type: "text" as const, text: "wait_for_worker 취소됨 — 기다리기를 멈췄습니다. 끝난 작업의 결과는 소환자 보고로 갑니다." }], isError: true };
        }
        // ★알림은 **신호가 안 선 동안에만**, 그리고 꺼낸 뒤 반환까지 `await` 없이 꺼낸다(설계 §5.3) — 중단된 합류는 꺼내지 않는다.
        const notices = joinThread !== "" ? takeNoticesForJoin(joinThread) : [];
        const body = packJoinResponse(entries);
        const text = notices.length > 0 ? `${joinNoticeBlock(notices)}\n\n${body}` : body;
        returned = true; // 위 취소 확인부터 여기까지 동기 구간이라 그 사이에 취소가 끼지 못한다.
        return okText(text);
        } finally {
          // ★★**어떤 경로로 끝나든 이 호출의 권리를 푼다** (2026-09-03 P-B · 2026-10-23 자기 권리만). 정상·예외·취소 모두
          //  여기를 지난다. 결과를 살아 있는 채로 넘긴 작업만 «넘겨받음» — 나머지(취소·예외·시한 «진행 중»)는 보류된 배달이
          //  소환자 보고로 간다. 이 집합은 결과를 잃지 않는 쪽으로 실패해야 한다.
          claims.forEach((c, i) => releaseJobJoin(c, { handedOff: returned && handed.has(args.job_ids[i]!) }));
          // 합류 등록을 내리고, 못 꺼낸 알림은 받을 자리로(매니저면 스티어, 세션이면 줄 선 합성 턴이 이미 있다).
          endNoticeJoin(joinThread);
          flushNoticeJoin(joinThread);
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        return { content: [{ type: "text" as const, text: `wait_for_worker 실패: ${reason}` }], isError: true };
      }
    },
  );

  /**
   * **끝난 작업자의 결과를 읽는다 — 읽기 전용** (2026-09-14).
   *
   * ★왜 `wait_for_worker` 와 나누나: 저건 «기다리는» 도구다. 여기 offset/limit 을 얹으면 한
   *  도구가 «기다림» 과 «읽기» 를 겸해 호출부가 무엇을 시키는지 흐려진다. 그리고 압축
   *  안내문이 **이름 하나**를 가리킬 수 있어야 복구 경로가 짧아진다.
   * ★자식을 다시 돌리지 않는다 — 이미 저장된 `job.result` 를 읽기만 한다.
   */
  const readWorkerResult = tool(
    "read_worker_result",
    "끝난 작업자(서브에이전트·매니저)의 **결과 원문을 읽습니다 — 읽기 전용이라 작업을 다시 돌리지 않습니다.** `job_id` 없이 부르면 이 대화에서 띄운 작업자 **목록**(jobId·상태·결과 길이)을 한 쪽씩 줍니다 — 찾는 것이 첫 쪽에 없으면 응답이 알려주는 `cursor` 로 **다음 쪽**(더 오래된 것)을 부르세요. `job_id` 를 주면 그 결과를 `offset` 부터 한 구간씩 돌려주고, 다음 `offset` 과 마지막 여부를 함께 알려줍니다 — 합류 응답이 길어 생략된 가운데를 읽을 때 쓰세요. 단위는 **문자**입니다.",
    {
      job_id: z.string().optional().describe("읽을 작업자의 jobId. 없으면 목록."),
      cursor: z
        .string()
        .optional()
        .describe("목록의 다음 쪽. 앞 응답이 알려준 값을 그대로 넣으세요(목록일 때만 씁니다)."),
      offset: z.number().optional().describe("이 위치(문자)부터 읽습니다. 기본 0."),
      limit: z
        .number()
        .optional()
        .describe(`한 번에 읽을 문자 수. 기본·최대 ${RESULT_PAGE_CHARS}.`),
      run_info: z
        .boolean()
        .optional()
        .describe("true 면 단건 응답에 실행 정보(요청 프로필·관측 모델·폴백·토큰 사용량·종료 유형)를 덧붙입니다. 기본 false(목록에는 붙지 않습니다)."),
    },
    async (args) => {
      try {
        const { formatRunInfo, getJobForRead, isJobReadableBy, listChildJobs } = await import("../../worker-jobs.js");
        const { noticeListNote, noticeSingleLine } = await import("../../job-report-delivery.js");
        if (args.job_id === undefined || args.job_id === "") {
          // ★목록 — 압축이 본문과 jobId 를 치운 뒤에도 **대상을 되찾는 자리**다.
          const page = listChildJobs(parentInput.threadKey ?? "", { cursor: args.cursor });
          if (page.total === 0) return okText("띄운 작업자가 없습니다.");
          // 전달 상태 한 마디(목록은 짧게 — 미전달·보내는 중·실패만). 정본은 표 — 이 쪽의 jobId 묶음으로 한 번 읽는다(최대 100건).
          let notes = new Map<string, string>();
          try {
            const { getWorkerJobNotices } = await import("../../../store/worker-jobs.js");
            notes = new Map([...getWorkerJobNotices(page.rows.map((r) => r.jobId))].map(([id, r]) => [id, noticeListNote(r)]));
          } catch {
            /* 전달 상태만 생략 — 목록은 나간다 */
          }
          if (page.rows.length === 0) {
            return okText(
              `이 쪽에는 더 없습니다 — 보관 중인 작업자는 모두 ${page.total}건입니다(cursor 없이 다시 부르면 처음부터).`,
            );
          }
          // ★**«없다» 와 «다음 쪽에 있다» 를 섞지 않는다** — 전체 건수와 다음 쪽 여부를 같이 낸다.
          //  그래야 찾는 id 가 안 보일 때 «퇴거됐다» 와 «아직 안 넘겼다» 를 가를 수 있다.
          return okText(
            `작업자 ${page.rows.length}건 (보관 중 전체 ${page.total}건) — 원문은 read_worker_result(job_id, offset) 로 읽으세요.\n` +
              page.rows
                .map(
                  (r) =>
                    `· ${r.label} (${r.jobId}): ${r.status}` +
                    (r.resultChars > 0 ? ` · 결과 ${r.resultChars.toLocaleString()}자` : "") +
                    (notes.get(r.jobId) ?? ""),
                )
                .join("\n") +
              (page.nextCursor === undefined
                ? "\n— 마지막 쪽입니다."
                : `\n— 더 오래된 작업자가 있습니다: read_worker_result(cursor="${page.nextCursor}")`),
          );
        }
        // ★메모리에 없으면 저장 행에서 — 재시작·정리 뒤에도 같은 도구로 읽힌다(2026-10-31 완료 보고 복구 §4-3).
        const job = getJobForRead(args.job_id);
        // ★**빈 문자열로 «성공» 을 흉내 내지 않는다** — 못 읽는 이유를 각각 말한다.
        // ★다른 대화의 작업은 **없는 id 와 같은 응답**이다 — 상태·라벨·오류·길이·전달 상태 어느 것도 새지 않게, 아래 갈래보다 먼저 거른다(2026-12-19).
        if (job === undefined || !isJobReadableBy(job, parentInput.threadKey ?? "")) {
          return errText(
            `그런 작업이 없습니다(${args.job_id}) — 이미 정리됐거나 잘못된 id 입니다. read_worker_result() 로 목록을 보세요.`,
          );
        }
        // 실행 정보는 요청할 때만 — 소유 판정을 지난 뒤라 다른 대화엔 나가지 않는다. 원오류·본문은 싣지 않는다(`formatRunInfo`).
        const runNote = args.run_info === true ? `\n${formatRunInfo(job)}` : "";
        if (job.status === "running") {
          return errText(`'${job.label}' 은 아직 진행 중입니다 — 결과가 아직 없습니다.${runNote}`);
        }
        // 사용자 통지가 갔는지 — 표의 전달 상태(없으면 생략). «이 대화» 라고 쓰지 않는다(띄운 대화와 보고받은 대화가 다를 수 있다 — `isJobReadableBy`).
        const noticeLine =
          (job.notice === undefined
            ? ""
            : `\n${noticeSingleLine({ noticeState: job.notice.state, noticeSession: job.notice.session, noticeAttempts: job.notice.attempts })}`) + runNote;
        if (job.status === "cancelled") return errText(`'${job.label}' 은 중지됐습니다.${noticeLine}`);
        if (job.status === "interrupted") {
          return errText(`'${job.label}' 은 재시작으로 추적이 중단됐습니다. 실행 결과는 불명입니다. 다시 실행하기 전에 기존 작업 내역을 확인하세요.${noticeLine}`);
        }
        if (job.bodyPredates === true) {
          return errText(`'${job.label}' 은 본문 저장 이전 판 또는 저장 실패로 원문을 복구할 수 없습니다. 재실행 전에 기존 작업 내역을 확인하세요 — 상태: ${job.status}${noticeLine}`);
        }
        const cappedNote = (c: { kept: number; total: number } | undefined): string =>
          c === undefined ? "" : ` · 저장 상한으로 앞부분만 보존(앞 ${c.kept.toLocaleString()}/전체 ${c.total.toLocaleString()}자)`;
        if (job.result === undefined) {
          return errText(
            `'${job.label}' 은 결과 본문이 없습니다 — ${job.status}` +
              (job.error !== undefined ? ` · ${job.error}${cappedNote(job.errorCapped)}` : "") +
              noticeLine,
          );
        }
        const page = sliceResultPage(job.result, args.offset, args.limit);
        if (page.start >= page.total && page.total > 0) {
          return errText(
            `범위를 넘었습니다 — '${job.label}' 결과는 ${page.total.toLocaleString()}자입니다(offset 0~${page.total - 1}).`,
          );
        }
        // 실패 전 보고는 미완일 수 있다 — 상태를 머리에 밝혀 성공 결과와 구분한다.
        const failedHead =
          job.status === "failed" ? `실패(보고 보존) · 원인: ${job.error ?? "(원인 미상)"}\n아래는 실패 전 보고이며 전체 작업 완료를 뜻하지 않습니다.\n` : "";
        return okText(
          failedHead +
          `${job.label} (${args.job_id}) · 전체 ${page.total.toLocaleString()}자${cappedNote(job.resultCapped)} · ` +
            `이 구간 ${page.start.toLocaleString()}~${page.end.toLocaleString()}` +
            (page.done
              ? " · 마지막 구간입니다."
              : ` · 다음은 read_worker_result("${args.job_id}", ${page.end}).`) +
            // 본문을 돌려줄 때마다 수령 판정 기준 한 줄 — 합류 응답이 압축된 뒤엔 이 자리만 남는다(`result-judgment.ts`).
            `${noticeLine}\n${RESULT_JUDGMENT_LINE}\n──\n${page.text}`,
        );
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        return errText(`read_worker_result 실패: ${reason}`);
      }
    },
  );

  /**
   * **소환자는 직속 자식에게 지시할 수 있다** (2026-10-25 사용자) — 띄우고(`spawn_agent`)·거두는(`wait_for_worker`) 이 자리에서
   * 지시도 한다(띄울 수 있으면 지시할 수 있어야 한다 — 위 `wait_for_worker` 를 여기 둔 이유와 같다).
   * ★판단은 `steerChildJob` 한 곳(메인 `workers` 의 `steer_worker` 와 같은 함수). 여기 다른 것은 **설명**뿐이다.
   * ★메인은 `workers` 서버에 이미 같은 도구가 있다 — `workers` 를 받는 턴엔 두 번 싣지 않는다(메인 도구 목록 불변).
   *  서브에이전트는 이 서버 자체가 없다(`REACH.agents="manager"`).
   */
  const steerChildTool = tool(
    "steer_worker",
    "**당신이 `spawn_agent` 로 띄워 지금 실행 중인 작업(직속 자식)에 추가 지시를 전달합니다.** 직속 자식이 아닌 작업(형제·부모·다른 작업이 띄운 것)에는 어떤 식별자로도 전달되지 않습니다. 반영은 그 작업의 **다음 판단 시점**입니다 — 오래 걸리는 도구를 실행 중이면 그게 끝난 뒤입니다. 자식은 이 지시를 사용자 지시가 아니라 «소환자(당신)의 지시» 로 받습니다. 이미 끝난 작업에는 전달되지 않으며 결과로 알려드립니다. ★`wait_for_worker` 로 기다리는 동안엔 당신이 판단할 수 없습니다 — 도중에 방향을 바꿀 수 있어야 하면 `timeout_seconds` 를 짧게 주고 돌아와 이 도구를 쓰세요.",
    {
      message: z.string().min(1).describe("자식 작업에 전달할 지시."),
      label: z.string().optional().describe("대상 작업의 label — 당신이 띄운 작업 안에서만 찾습니다."),
      job_id: z.string().optional().describe("대상 작업의 jobId(spawn_agent 가 돌려준 값) — 당신이 띄운 작업만 됩니다."),
      notice_id: z.string().optional().describe(NOTICE_ID_DESCRIBE),
    },
    // lazy import — 이 파일의 다른 경로와 같은 이유(capabilities → worker 쪽 순환·부작용 회피).
    async (args) => (await import("./worker-registry.js")).steerChildJob(parentInput, args),
  );

  return coreMcpServer({
    name: "agents",
    version: "1.1.0",
    tools: onDemand(
      [spawnTool, waitForWorker, readWorkerResult, findAgentsTool, ...(reaches("workers", turnKindOf(parentInput)) ? [] : [steerChildTool])],
      ["find_agents"],
    ),
  });
};
