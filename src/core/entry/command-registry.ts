/**
 * V7.3 — provider-agnostic 슬래시 커맨드 (사용자 정의 prompt 매크로) registry.
 *
 * 진실 소스:
 *  - ADR: `docs/decisions/2026-05-23-region-a-v73-slash-commands.md`
 *  - Claude Code 표준 슬래시 커맨드: `.claude/commands/<name>.md`.
 *    본문 = LLM 에 보내는 prompt template. `$ARGUMENTS` = 전체 인자 치환.
 *    frontmatter (optional): `description` / `argument-hint` / `model` 등.
 *  - V7.2.a `agent-registry.ts` 동형 (`<name>.md` 직접 파일 구조).
 *
 * LLM-agnostic 핵심 (README 능력 매트릭스 "슬래시 명령 — 채널 어댑터에서 파싱"):
 *  - 슬래시는 *채널 입구* (`src/index.ts`) 단일 지점에서 확장 → 영역 A(runRegionA)
 *    로 일반 prompt 전달. codex/claude 어느 어댑터든 자동 동등 (LLM 무관).
 *  - 하드코딩 데몬 기능 슬래시 (`/memo`/`/schedule`/`/plugins` 등) 와 분리 —
 *    하드코딩 미매치 시에만 본 registry fallthrough (데몬 기능 보호).
 *
 * 정책 게이트:
 *  - dep 추가 0. frontmatter 파서는 `skill-registry.ts` `parseFrontmatter` 재사용.
 *  - 매 호출 fs read (cache 0). V7.5+ cache 후속.
 *  - V9.3 — 세 source walk 가 tiguclaw 런타임 컨벤션으로 전환:
 *    user = `getPaths().commonCommands`(=`<home>/commands`) + project = `projectScope(cwd).commands`
 *    (=`<cwd>/commands`) + plugin = `<cwd>/plugins/<plugin>/commands/` (앱 번들, cwd 전파 안 함).
 *  - frontmatter 는 *optional* — agent/skill 과 달리 슬래시 본문 자체가 prompt
 *    이므로 frontmatter 없어도 유효 (name = 파일 basename, description = "").
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { activePluginDirs } from "../plugins/active-dirs.js";
import path from "node:path";
import { parseBool, parseFrontmatter } from "../llm-runtime/capabilities/skill-registry.js";
import { dedupeWithShadows, warnShadowed } from "../llm-runtime/capabilities/dedup-by-source.js";
import { appRoot, getPaths, projectScope, projectScopeLegacy } from "../paths.js";
import { translate } from "../i18n.js";

/**
 * 빌트인(하드코딩) 슬래시 명령의 채널중립 표현 — 커스텀 `Command` 와 달리 파일이 없다.
 * 채널 입구(`src/index.ts`)가 command-registry fallthrough *이전에* 하드코딩 매치하는
 * 데몬 기능 슬래시. 여기 정의가 그 목록의 단일 canonical 소스.
 */
export interface BuiltinCommand {
  /** 슬래시 이름(선행 슬래시 제외). `/name` 으로 호출. */
  name: string;
  /** 사용자 노출 설명(텔레그램 메뉴·대시보드·MCP 인덱스 공용). */
  description: string;
  /** 커스텀 커맨드가 하위 폴더에 있으면 그 경로(`aaa/bbb`) — 대시보드가 묶어 보여준다. 빌트인엔 없다. */
  folder?: string;
}

/**
 * ★빌트인 슬래시 명령의 단일 canonical 소스 (진실 = `src/index.ts` 하드코딩 분기).
 *
 * 목적: 이전엔 이 목록이 3곳(telegram refreshMenu 배열·command-tools-mcp 예약어 Set·
 * index.ts 분기)에 중복·drift 됐다(채널마다 명령이 다르게 보임 = 원칙 4 단일 인격 위반).
 * 이제 텔레그램·대시보드·MCP 가 모두 이 상수(또는 `getAllCommands`)를 소비한다.
 *
 * 신규 빌트인 슬래시를 `src/index.ts` 에 추가하면 반드시 여기에도 한 줄 추가할 것.
 */
// ★설명은 **읽는 순간** 번역한다(getter) — 모듈 로드 때 굳히면 언어를 바꿔도 메뉴가 옛 언어로 남는다.
//  `{ name: "…"` 리터럴 꼴은 `commands-have-handlers` 회귀가 소스에서 이름을 걷는 자리라 그대로 둔다.
export const BUILTIN_COMMANDS: readonly BuiltinCommand[] = [
  // ★`/reset` 은 뺐다 (2026-08-20 사용자 결정) — `/clear` 와 거의 같은데 되돌릴 수 없이
  //  대화 이름·모델 설정·탭까지 지웠다. 치우고 싶으면 **보관**(archive)이 있다.
  { name: "clear", get description() { return translate("srv.cmd.desc.clear"); } },
  { name: "compact", get description() { return translate("srv.cmd.desc.compact"); } },
  { name: "memo", get description() { return translate("srv.cmd.desc.memo"); } },
  { name: "forget", get description() { return translate("srv.cmd.desc.forget"); } },
  { name: "memos", get description() { return translate("srv.cmd.desc.memos"); } },
  { name: "plugins", get description() { return translate("srv.cmd.desc.plugins"); } },
  { name: "agents", get description() { return translate("srv.cmd.desc.agents"); } },
  { name: "status", get description() { return translate("srv.cmd.desc.status"); } },
  { name: "restart", get description() { return translate("srv.cmd.desc.restart"); } },
  { name: "update", get description() { return translate("srv.cmd.desc.update"); } },
  { name: "cooldown", get description() { return translate("srv.cmd.desc.cooldown"); } },
  { name: "sessions", get description() { return translate("srv.cmd.desc.sessions"); } },
  { name: "fork", get description() { return translate("srv.cmd.desc.fork"); } },
  { name: "project", get description() { return translate("srv.cmd.desc.project"); } },
  { name: "model", get description() { return translate("srv.cmd.desc.model"); } },
  { name: "models", get description() { return translate("srv.cmd.desc.models"); } },
  { name: "providers", get description() { return translate("srv.cmd.desc.providers"); } },
  { name: "schedule", get description() { return translate("srv.cmd.desc.schedule"); } },
  { name: "stop", get description() { return translate("srv.cmd.desc.stop"); } },
  { name: "mcp_login", get description() { return translate("srv.cmd.desc.mcp_login"); } },
] as const;

/**
 * **휘발성 명령** — 그 대화방에만 보이고 기록에 안 남는 슬래시 (2026-08-23).
 *
 * ★판정을 여기 한 곳에 둔다. 소비처가 둘이라 각자 적으면 갈린다:
 *  ①채널 입구가 **인바운드 에코**를 건너뛰고(명령 자체가 안 남게)
 *  ②`replyCommand(..., {ephemeral:true})` 가 **응답 관측**을 건너뛴다.
 *  종전엔 ②만 있어서 **절반만 휘발**했다 — 답은 사라지는데 명령은 남아, 대화 기록에
 *  *답 없는 명령 버블*이 남았다(라이브 DB 실측 140행). 짝이 있을 때보다 오히려 어색하다.
 *
 * ★대상 기준: **그 방의 설정을 바꾸는 조작 확인**만. 대화·결과 보고는 기록이 곧 가치라
 *  절대 넣지 마라(넣으면 이력에서 조용히 사라진다).
 */
/**
 * 슬래시 명령 한 줄을 가른다 — **핸들러와 판정이 같은 문을 쓰게 하는 유일한 파서**.
 *
 * ★두 벌이면 갈린다. 실제로 하루에 두 번 갈렸다(2026-08-23):
 *   ①판정은 원문 접두 매칭인데 핸들러는 `split(/\s+/)` → `/sessions  use x`(공백 2개)가
 *     핸들러엔 `use` 인데 판정엔 아니었다
 *   ②그걸 고치며 판정만 명령 토큰을 소문자로 접었는데 핸들러는 `cmd === "/sessions"` 로
 *     구분 비교 → `/SESSIONS use x` 가 반대 방향으로 갈렸다
 *   두 번 다 결과는 같다: **명령과 답 중 한쪽만 사라진다.** 검사를 더 짜는 대신 갈릴 수
 *   있는 구조를 없앤다. [[feedback_hand_maintained_lists]]
 *
 * 규칙(핸들러의 기존 동작 그대로): 명령 토큰은 **대소문자 구분**, 하위명령은 소문자로 접는다.
 */
export const parseSlashCommand = (
  text: string,
): { cmd: string; args: string; sub: string; rest: string } => {
  const trimmed = (typeof text === "string" ? text : "").trim();
  const sepIdx = trimmed.search(/\s/);
  const cmd = sepIdx === -1 ? trimmed : trimmed.slice(0, sepIdx);
  const args = sepIdx === -1 ? "" : trimmed.slice(sepIdx + 1).trim();
  const sub = args === "" ? "" : (args.split(/\s+/)[0] ?? "").toLowerCase();
  const rest = args.slice(sub.length).trim(); // 하위명령 뒤 나머지(대상 id 등).
  return { cmd, args, sub, rest };
};

/**
 * `"SMGS Android" deploy 나머지` → 첫 낱말(따옴표 가능)과 나머지. `/project` 인자 파서 — 프로젝트 이름에 공백이 있어 따옴표를 쓴다.
 * ★`/project` 의 실행 분기(index.ts·project-command.ts)와 휘발 판정(아래)이 **이 하나**를 쓴다 — 파서가 둘이면
 *  `/project "run" …` 을 한쪽은 실행, 한쪽은 조회로 읽어 사용자 메시지만 기록에서 빠진다(2026-10-08 적대 검토).
 */
export const splitFirstToken = (s: string): { first: string; rest: string } => {
  const t = s.trimStart();
  const close = t.startsWith('"') ? t.indexOf('"', 1) : -1;
  if (close > 0) return { first: t.slice(1, close), rest: t.slice(close + 1).trimStart() };
  const m = /^(\S+)\s*([\s\S]*)$/.exec(t); // 닫는 따옴표가 없으면 그냥 낱말로
  return m === null ? { first: "", rest: "" } : { first: m[1] ?? "", rest: m[2] ?? "" };
};

/** 이 입력이 휘발성 명령인가 — 입구(에코 스킵)와 응답(관측 스킵)이 같은 답을 쓰게. */
export const isEphemeralCommandText = (text: string): boolean => {
  const { cmd, args } = parseSlashCommand(text);
  // `/project` 도 같은 규칙 — 목록·메뉴·보기는 휘발, **상태 변경(연결·해제 확정)과 실행(비서 턴)은 기록** (2026-10-08).
  //  ★`run` 을 휘발로 두면 사용자 메시지가 기록에서 빠진 채 비서가 답한다.
  if (cmd === "/project") {
    const { first: sub, rest } = splitFirstToken(args);
    if (sub === "run") return false;
    if (sub === "link" && rest !== "") return false;
    if (sub === "unlink" && /(^|\s)confirm$/.test(rest.trim())) return false;
    return true;
  }
  // `/fork` — 세션 조작 확인(가지 화면엔 구분선이 남는다). 기록하면 명령 버블이 가지로 상속돼 답 없는 버블이 된다(2026-10-15).
  if (cmd === "/fork") return true;
  if (cmd !== "/sessions") return false;
  const { sub, rest } = parseSlashCommand(text);
  // ★**선택지를 띄우는 호출은 휘발**이다 (2026-08-23 4라운드). 인자 없는 `/sessions` 와
  //  인자 없는 `archive|unarchive` 는 목록/선택 UI 이지 대화가 아니다. 그런데 그 응답은
  //  **어느 채널에서도 기록되지 않는다** — `presentOptions` 는 cli=stdout, telegram=
  //  `ctx.reply` 라 버스를 안 타고, `prompt.options` 를 발행하는 http-bridge 는 이 분기에
  //  오지도 않는다(`hasSelector` 로 조기 반환). 실측: CLI 에서 `/sessions` 를 치면
  //  chat_log 에 `user:/sessions` 만 남는다 — **답 없는 명령 버블**, 우리가 4점으로
  //  고쳤다던 그 모양 그대로다. 명령만 남기느니 짝을 맞춰 둘 다 안 남긴다.
  //  ★선택 결과는 잃지 않는다 — 번호를 고르면 `/sessions archive <id>` 가 다시 들어오고
  //   **그 쌍은 기록된다**(상태 변경이므로). 조회는 휘발, 변경은 기록.
  // ★**열거가 아니라 판정이다** (2026-08-24 5라운드). 종전엔 하위명령을 열거하고
  //  기본값을 `false`(=기록)로 뒀는데, **핸들러의 기본 분기가 곧 선택지 분기**다
  //  (`/sessions foo`·`/sessions list`·`/sessions rename` 전부 선택지로 답한다).
  //  두 기본값이 정반대라 미지 하위명령마다 **답 없는 명령 버블**이 남았다 — 실측:
  //  `user:/sessions foo` 만 남고 답이 없다. 우리가 3점으로 닫았다고 선언한 그 모양이다.
  //  뒤집는다: **기록되는 것은 id 를 동반한 상태 변경뿐**이고 나머지는 전부 휘발이다
  //  (핸들러의 분기 구조와 동형이라 새 하위명령이 생겨도 안 갈린다).
  //  [[feedback_hand_maintained_lists]] 이름 열거를 새로 만들려는 순간 멈춰라.
  return !((sub === "archive" || sub === "unarchive") && rest !== "");
};

/** 선택형 커맨드의 보기 하나 — `value` 는 셸 한 줄(`run`) · 커맨드 이름(`command`) · 비서에게 보낼 글(`prompt`) · 빈 글(`cancel`). */
export interface CommandOption {
  label: string;
  kind: "run" | "command" | "prompt" | "cancel";
  value: string;
}

export interface Command {
  /** 슬래시 이름 = 파일 basename (확장자 제외). `/name` 으로 호출. */
  name: string;
  /** frontmatter `description` (optional, 인덱스 표시용). 미존재 시 "". */
  description: string;
  /** absolute .md path. `expandCommand` 가 매 호출 read. */
  filePath: string;
  /** 발견 출처 — "user" | "project" | "plugin". */
  source: "user" | "project" | "plugin";
  /** source === "plugin" 시 plugin id. */
  pluginId?: string;
  /**
   * frontmatter `run:` — 있으면 **실행형**: 비서 턴 없이 이 한 줄을 셸로 돌린다(연결한 프로젝트 폴더에서, 2026-10-08
   * docs/decisions/2026-10-08-session-project-links.md). 여러 단계는 스크립트 파일·npm 스크립트로 묶어 이 줄이 부른다.
   */
  run?: string;
  /** frontmatter `confirm: true` — 실행형을 돌리기 전에 한 번 묻는다(배포처럼 되돌리기 어려운 일). */
  confirm: boolean;
  /** 확인 카드의 작성자 문구(`confirm-message`·`accept-label`·`cancel-label`) — 실제로 돌 줄·출처는 코어가 늘 붙인다. */
  confirmMessage?: string;
  acceptLabel?: string;
  cancelLabel?: string;
  /** `cancel-message` — 이 커맨드의 취소 버튼(확인·보기)을 눌렀을 때의 한 줄. */
  cancelMessage?: string;
  /** `options:` — 있으면 **선택형**: 보기를 띄우고 고른 것만 한다(2026-12-30, docs/decisions/2026-12-30-command-choices.md). */
  options?: CommandOption[];
  /** 선택형의 질문(`message`). */
  message?: string;
  /** 파일 내용의 해시 — 카드가 뜬 뒤 정의가 바뀌었는지 본다. */
  rev: string;
  /** 틀린 정의의 이유 — 있으면 돌리지 않고 이유를 답한다(이름 자리는 지킨다). */
  invalid?: string;
  /**
   * 하위 폴더에 있으면 그 경로(`aaa/bbb`) — **묶어 보여주기만** 한다(2026-10-09 사용자: 칩 메뉴 aaa › bbb › /ccc).
   * ★이름은 파일 이름 그대로다(Claude Code 와 같다) — 부르는 법은 폴더와 무관하게 `/ccc`.
   */
  folder?: string;
  /**
   * frontmatter `scope: projects` — **모든 연결 프로젝트 공통** 커맨드(2026-11-03, docs/decisions/2026-11-03-project-common-commands-design.md §2.1).
   * user·plugin 출처에서만 읽는다(프로젝트 폴더 것은 이미 그 프로젝트 것). 없으면 전역. 그 밖의 값은 틀린 정의다(오타가 전역으로 새지 않게).
   */
  scope?: "projects";
  /** frontmatter `handler:` — 플러그인 처리기 이름(§2.8). plugin 출처 + `scope: projects` 에서만 유효, `run` 과 함께 못 쓴다. */
  handler?: string;
  /** source === "plugin" 시 **매니페스트 이름**(끄기·켜기·승인 기록의 키). `pluginId` 는 폴더 이름이라 다를 수 있다. */
  pluginName?: string;
  /** source === "plugin" 시 그 플러그인 폴더(절대 경로) — 처리기를 찾을 때 로드된 코드의 폴더와 대조한다(§2.8 흐름 4). */
  pluginDir?: string;
}

/** 출처 다섯(사용자·데몬 cwd 프로젝트 둘·번들 플러그인·홈 플러그인)을 **걷기만** — 중복 제거 전. 범위 분할은 이 뒤 한 곳에서(§2.2). */
const walkAll = async (cwd: string, opts: { includeCwdProject: boolean }): Promise<Command[]> => {
  const userRoot = getPaths().commonCommands;
  const projectRoot = projectScope(cwd).commands; // .tiguclaw/commands (우선)
  const projectLegacyRoot = projectScopeLegacy(cwd).commands; // <cwd>/commands (deprecated 폴백)
  // 플러그인 2루트 (2026-05-27): 번들(appRoot, 앱 배포 코드) + 유저 설치(<home>/plugins).
  const bundledPluginsRoot = path.join(appRoot(), "plugins");
  const homePluginsRoot = getPaths().commonPlugins;
  const [userCmds, projectCmds, projectLegacyCmds, bundledPluginCmds, homePluginCmds] = await Promise.all([
    walkCommandsDir(userRoot, "user"),
    opts.includeCwdProject ? walkCommandsDir(projectRoot, "project") : Promise.resolve([]),
    // 옛 평면 폴더 — 코드 레포의 문서 폴더일 수 있어 안 내려간다
    opts.includeCwdProject ? walkCommandsDir(projectLegacyRoot, "project", { nested: false }) : Promise.resolve([]),
    walkPluginsCommands(bundledPluginsRoot),
    walkPluginsCommands(homePluginsRoot),
  ]);
  // .tiguclaw/ 우선 — 같은 이름은 신규가 이기게 legacy 앞에.
  return [...userCmds, ...projectCmds, ...projectLegacyCmds, ...bundledPluginCmds, ...homePluginCmds];
};

/**
 * 세 source walk → 모든 슬래시 커맨드 회수 (V9.3 — tiguclaw 컨벤션 + cwd 인자화).
 * cwd 기본값 `process.cwd()` → 무인자 호출은 현 동작 동일 (회귀 0). cwd 는 user/project
 * 에만 영향 — plugins 줄은 앱 번들이라 `appRoot()/plugins` (α 2026-05-25: cwd 무관 앱
 * 설치 루트. dev=레포=cwd 동치, prod 정정).
 * 미존재 디렉터리는 빈 배열.
 *
 * V9.5 — 동일 이름 충돌 dedup(`dedupeWithShadows`): project > plugin > user override,
 * 이름당 1개만 (인덱스↔fetch 단일 진실). `expandCommand` 의 `project ?? plugin ?? first`
 * 와 동일 규칙을 discover 레벨로 확장. 슬래시 인덱스는 `expandCommand` 단일 경로로
 * 소비 → C-4(plugin 필터) 무관, plain dedup. (contract `_workspace/v95_architect_contract.md`)
 */
export const discoverCommands = async (
  cwd: string = process.cwd(),
  opts: { keepInvalid?: boolean } = {},
): Promise<Command[]> => {
  // ★**걷기 → 범위 분할 → 범위별 중복 제거** 순서다(2026-11-03 설계 §2.2, R1). 다섯 목록을 먼저 중복 제거하면 이름당 하나만 남은 뒤에
  //  범위를 가르게 되어, 다른 범위의 같은 이름(플러그인 전역 `deploy` + 사용자 공통 `deploy`)이 분할 전에 사라진다.
  //  «전역인가 공통인가» 판단은 이 `scope === undefined` 한 곳뿐이다 — 소비처마다 다시 거르지 않는다.
  const _d = dedupeWithShadows((await walkAll(cwd, { includeCwdProject: true })).filter((c) => c.scope === undefined));
  warnShadowed("command", _d.shadowed);
  return hideInvalid(_d.kept, opts.keepInvalid);
};

/**
 * **모든 연결 프로젝트 공통** 커맨드(`scope: projects`, 사용자·플러그인 출처) — 이름당 하나, 순위는 기존 그대로 사용자 > 플러그인(§2.2).
 * ★가려진 것은 알리지 않는다 — 사용자가 같은 이름을 두는 것은 의도된 덮기다(`dedupeWithShadows` 는 플러그인→빌트인만 모은다).
 */
export const discoverCommonProjectCommands = async (cwd: string = process.cwd(), opts: { keepInvalid?: boolean } = {}): Promise<Command[]> =>
  hideInvalid(dedupeWithShadows((await walkAll(cwd, { includeCwdProject: false })).filter((c) => c.scope === "projects")).kept, opts.keepInvalid);

/**
 * 한 프로젝트 메뉴·실행에 보이는 커맨드 — **그 프로젝트 자기 것(3) > 사용자 공통(2) > 플러그인 공통(1)**(§2.2). 자기 것 먼저, 그다음 공통.
 * @param common 여러 프로젝트를 한 번에 그릴 때 공통 목록을 한 번만 걷도록 넘겨받는다(결과는 같다).
 */
export const discoverCommandsForProject = async (
  projectPath: string,
  common?: Command[],
  opts: { keepInvalid?: boolean } = {},
): Promise<Command[]> => {
  const [own, shared] = await Promise.all([
    walkCommandsDir(projectScope(projectPath).commands, "project"),
    common ?? discoverCommonProjectCommands(undefined, { keepInvalid: true }),
  ]);
  return hideInvalid(dedupeWithShadows([...own, ...shared]).kept, opts.keepInvalid);
};

/** 비서 없이 도는 커맨드인가(실행형 `run:` · 플러그인 처리기 `handler:` · 선택형 `options:`) — 텔레그램 ▶ 라벨과 브리지 `run` 플래그가 같이 쓴다(§2.8 흐름 2). */
export const runsWithoutModel = (c: Pick<Command, "run" | "handler" | "options">): boolean =>
  c.run !== undefined || c.handler !== undefined || c.options !== undefined;

/**
 * 한 프로젝트 폴더의 커맨드만 — 세션에 연결한 프로젝트용(2026-10-08, docs/decisions/2026-10-08-session-project-links.md).
 * ★`.tiguclaw/commands` 만 본다. 옛 평면 폴더(`<프로젝트>/commands`)까지 보면 코드 레포의 `commands/` **소스 폴더**에 있는
 *  `.md` 문서를 커맨드로 올린다(연결은 남의 레포에도 걸 수 있다 — 데몬 cwd 와 달리 우리가 고른 자리가 아니다).
 */
export const discoverProjectCommands = async (projectPath: string): Promise<Command[]> =>
  hideInvalid(await walkCommandsDir(projectScope(projectPath).commands, "project"), false);

/**
 * 단일 commands 디렉터리 walk — `*.md` 를 하위 폴더까지(깊이 상한) 순회한다. `nested:false` 면 맨 위만.
 * 부재 디렉터리는 빈 배열.
 */
const walkCommandsDir = async (
  root: string,
  source: "user" | "project" | "plugin",
  opts: { nested?: boolean } = {},
): Promise<Command[]> => {
  let rootReal: string;
  try {
    rootReal = await fs.realpath(root);
  } catch {
    return [];
  }

  // ★하위 폴더는 **묶음**이다(이름공간 아님) — 같은 범위의 동명은 하나만 쓴다: 얕은 쪽, 같은 깊이면 경로순.
  // 전역·프로젝트 공통은 독립 이름 공간 — 호출부의 범위 분할 전에 다른 범위의 동명을 버리지 않는다.
  //  조용히 버리지 않고 로그에 남긴다. 링크(심볼릭)는 파일이든 폴더든 따라가지 않는다(Dirent 가 isFile·isDirectory 둘 다 false).
  const files: Array<{ filePath: string; folder: string; depth: number }> = [];
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    let entries: Array<{ name: string; isFile: () => boolean; isDirectory: () => boolean }>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      if (e.isFile() && e.name.endsWith(".md")) files.push({ filePath: path.join(dir, e.name), folder: rel, depth });
      else if (e.isDirectory() && opts.nested !== false && depth < MAX_COMMAND_FOLDER_DEPTH && isWalkedCommandFolder(e.name)) subdirs.push(e.name);
    }
    await Promise.all(subdirs.map((d) => walk(path.join(dir, d), rel === "" ? d : `${rel}/${d}`, depth + 1)));
  };
  await walk(rootReal, "", 0);
  files.sort((a, b) => a.depth - b.depth || a.filePath.localeCompare(b.filePath));

  const loaded = await Promise.all(
    files.map(async (f) => {
      const c = await loadSingleCommand(f.filePath, source);
      return c === null || f.folder === "" ? c : { ...c, folder: f.folder };
    }),
  );
  const seen = new Map<string, Command>();
  for (const c of loaded) {
    if (c === null) continue;
    const key = `${c.scope ?? "global"}:${c.name}`;
    const first = seen.get(key);
    if (first === undefined) seen.set(key, c);
    else warnDuplicateCommandOnce(c.name, first.filePath, c.filePath);
  }
  return [...seen.values()];
};

/** 탐색이 들어가는 묶음 폴더인가 — 숨김(점)·`node_modules` 는 안 들어간다. 관리 도구가 묶음 이름을 받을 때도 **같은 판정**을 쓴다
 *  (갈리면 «만들었습니다» 라고 답하고 목록·메뉴엔 안 보였다 — 2026-10-11 릴리스 검토 F4). */
export const isWalkedCommandFolder = (name: string): boolean => !name.startsWith(".") && name !== "node_modules";

/**
 * 한 폴더(전역 `<home>/commands` 또는 프로젝트 `.tiguclaw/commands`)의 커맨드 — 묶음 경로(`folder`)와 함께. 관리 도구의 목록이 쓴다.
 * ★관리 도구는 **파일**을 다루므로 틀린 정의(목록·메뉴에선 뺀다)도 보여야 한다 — 안 보이면 같은 이름을 덮어쓰거나 못 지운다.
 */
export const listCommandsIn = async (dir: string, source: "user" | "project" = "user"): Promise<Command[]> => walkCommandsDir(dir, source);

/** 묶음(하위 폴더) 깊이 상한 — 관리 도구가 만들 때도 탐색과 같은 상한을 지킨다(더 깊이 두면 목록에서 안 보인다). */
export const maxCommandFolderDepth = (): number => MAX_COMMAND_FOLDER_DEPTH;

/**
 * 한 commands 폴더에서 이름으로 파일을 찾는다(하위 폴더 포함 — 목록과 **같은 규칙**: 겹치면 얕은 쪽).
 * ★만들기·지우기 도구가 `<dir>/<name>.md` 만 보면 하위 폴더의 커맨드를 못 지우고, 같은 이름을 맨 위에 또 만든다.
 */
export const findCommandFile = async (dir: string, name: string, source: "user" | "project" = "user"): Promise<string | undefined> =>
  (await walkCommandsDir(dir, source)).find((c) => c.name === name)?.filePath;

/** 하위 폴더 깊이 상한 — 묶음은 두세 단이면 충분하고, 끝없이 내려가면 엉뚱한 폴더(복사해 둔 레포 등)까지 훑는다. */
const MAX_COMMAND_FOLDER_DEPTH = 3;
const reportedDuplicateCommands = new Set<string>();
/** 같은 이름이 두 폴더에 — 한 번만 알린다(목록은 턴·화면마다 다시 읽힌다 — 매번 찍으면 배경소음이 된다). */
const warnDuplicateCommandOnce = (name: string, kept: string, dropped: string): void => {
  const key = `${kept}\n${dropped}`;
  if (reportedDuplicateCommands.has(key)) return;
  reportedDuplicateCommands.add(key);
  console.warn(`[commands] 같은 이름 '/${name}' 이 두 곳에 있어 앞의 것만 씁니다 — 사용: ${kept} · 무시: ${dropped}`);
};

/** `<cwd>/plugins/<plugin>/commands/` walk — V7.2.a walkPluginsAgents 동형. */
const walkPluginsCommands = async (pluginsRoot: string): Promise<Command[]> => {
  // 꺼 둔 플러그인의 자산은 싣지 않는다 — 판정은 한 곳(`activePluginDirs`).
  const pluginDirs = await activePluginDirs(pluginsRoot);

  const perPlugin = await Promise.all(
    pluginDirs.map(async ({ id, dir, name }) => {
      const cmdsDir = path.join(dir, "commands");
      const cmds = await walkCommandsDir(cmdsDir, "plugin");
      // ★`pluginName` 은 켜짐 판정과 **같은 값**(매니페스트 이름)이다 — 승인 기록·처리기 찾기의 키(§2.5·§2.8). `pluginId`(폴더 이름)는 표시용.
      return cmds.map((c) => ({ ...c, pluginId: id, pluginName: name, pluginDir: path.resolve(dir) }));
    }),
  );

  return perPlugin.flat();
};

const revOf = (raw: string): string => createHash("sha256").update(raw).digest("hex");

/** 보기 하나로 적을 수 있는 동작 — 정확히 하나만(`cancel` 은 `true` 만). */
const OPTION_KINDS = ["run", "command", "prompt", "cancel"] as const;
const MAX_OPTIONS = 20;
const MAX_LABEL = 64;

/** `options:` 한 줄 JSON → 보기. 하나라도 틀리면 이유(그 커맨드 전체를 안 쓴다 — 오타가 다른 동작이 되지 않게). */
const parseOptions = (raw: string, self: string): CommandOption[] | { why: string } => {
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_OPTIONS) return { why: translate("srv.cmdFile.optionsJson", { max: String(MAX_OPTIONS) }) };
  const out: CommandOption[] = [];
  for (const item of list) {
    const { label: rawLabel, ...action } = (item !== null && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
    if (label === "" || label.length > MAX_LABEL || /[\r\n]/.test(label) || out.some((o) => o.label === label)) {
      return { why: translate("srv.cmdFile.optionLabel", { n: String(out.length + 1), max: String(MAX_LABEL) }) };
    }
    const keys = Object.keys(action);
    const kind = OPTION_KINDS.find((k) => k === keys[0]);
    const given = kind === undefined ? undefined : action[kind];
    const value = typeof given === "string" ? given.trim() : "";
    if (keys.length !== 1 || kind === undefined || (kind === "cancel" ? given !== true : value === "") || (kind === "run" && /[\r\n]/.test(value))) {
      return { why: translate("srv.cmdFile.optionAction", { label }) };
    }
    if (kind === "command") {
      const target = value.replace(/^\//, "");
      // ★이름 하나만 — 인자·내장 명령(`/project run --yes=…` 같은 내부 승인 값 포함)·자기 자신은 못 부른다.
      const builtin = BUILTIN_COMMANDS.some((b) => b.name === target) || UNLISTED_BUILTIN_COMMANDS.includes(target);
      if (!/^[^\s/"]+$/.test(target) || builtin || target === self) return { why: translate("srv.cmdFile.optionCommand", { label }) };
      out.push({ label, kind, value: target });
    } else out.push({ label, kind, value });
  }
  return out;
};

/**
 * 커맨드 파일 글 → 정의. frontmatter 는 optional(Claude Code 표준). 발견(`loadSingleCommand`)과 만들기 도구(`register_command`)가 같은 검사를 쓴다.
 *
 * ★틀린 정의는 버리지 않고 **이유(`invalid`)를 달아 이름 자리를 지킨다**(2026-12-30). 버리면 같은 이름의 다른 파일(공통·플러그인)이 대신
 *  돌거나 `/이름` 이 비서에게 갔다. 목록에서는 `hideInvalid` 가 뺀다.
 */
export const parseCommandText = (raw: string, name: string, source: Command["source"]): Omit<Command, "name" | "filePath" | "source"> => {
  const fm = parseFrontmatter(raw) ?? {};
  const field = (key: string): string => (fm[key] ?? "").trim();
  const run = field("run");
  const handler = field("handler");
  const scopeRaw = field("scope");
  // 범위는 사용자·플러그인 출처만 — 프로젝트 폴더 것은 이미 그 프로젝트 것이라 표식이 뜻이 없다(§2.1).
  //  값이 틀렸으면(오타) 공통 자리에서 이름을 지킨다 — 전역 봇 메뉴로 새지 않는다.
  const scoped = source !== "project" && scopeRaw !== "";
  // 비서 없이 도는 정의에서만 본다 — 프롬프트형은 이 키들을 읽지 않는다. ★값이 아니라 **키**로 본다(여러 줄로 적으면 값이 빈다).
  const acts = fm.run !== undefined || fm.handler !== undefined || fm.options !== undefined;
  const options = fm.options === undefined ? undefined : parseOptions(fm.options, name);
  const confirmRaw = fm.confirm;
  const words = {
    ...(field("message") !== "" ? { message: field("message") } : {}),
    ...(field("confirm-message") !== "" ? { confirmMessage: field("confirm-message") } : {}),
    ...(field("accept-label") !== "" ? { acceptLabel: field("accept-label") } : {}),
    ...(field("cancel-label") !== "" ? { cancelLabel: field("cancel-label") } : {}),
    ...(field("cancel-message") !== "" ? { cancelMessage: field("cancel-message") } : {}),
  };
  const confirm = parseBool(confirmRaw, false);
  const invalid = ((): string | undefined => {
    if (scoped && scopeRaw !== "projects") return translate("srv.cmdFile.scope", { value: scopeRaw });
    if (handler !== "") {
      if (source !== "plugin") return translate("srv.cmdFile.handlerPluginOnly");
      if (run !== "") return translate("srv.cmdFile.handlerWithRun");
      if (!scoped) return translate("srv.cmdFile.handlerScope");
      if (!/^[a-z][a-z0-9_]*$/.test(handler)) return translate("srv.cmdFile.handlerName", { value: handler });
    }
    if (!acts) return undefined;
    if ((fm.run !== undefined && run === "") || (fm.handler !== undefined && handler === "")) return translate("srv.cmdFile.emptyAction");
    // ★못 읽는 `confirm` 은 «묻지 않음» 이 아니라 틀린 정의다 — 물을 뜻으로 적은 것이 묻지 않고 돌지 않게.
    if (confirmRaw !== undefined && parseBool(confirmRaw, true) !== parseBool(confirmRaw, false)) return translate("srv.cmdFile.confirm", { value: confirmRaw });
    if (confirmRaw === undefined && ["confirm-message", "accept-label", "cancel-label"].some((k) => fm[k] !== undefined)) return translate("srv.cmdFile.confirmMissing");
    if (options === undefined) return undefined;
    if (run !== "" || handler !== "") return translate("srv.cmdFile.optionsWith");
    if ("why" in options) return options.why;
    if (confirm && !options.some((o) => o.kind === "run")) return translate("srv.cmdFile.confirmNoRun");
    return undefined;
  })();
  return {
    description: field("description"),
    confirm,
    ...words,
    ...(run !== "" ? { run } : {}),
    ...(scoped ? { scope: "projects" as const } : {}),
    ...(invalid === undefined && handler !== "" ? { handler } : {}),
    ...(options !== undefined && !("why" in options) ? { options } : {}),
    rev: revOf(raw),
    ...(invalid !== undefined ? { invalid } : {}),
  };
};

/** 단일 커맨드 .md → Command. name 은 항상 파일 basename. read 실패만 null. */
const loadSingleCommand = async (filePath: string, source: Command["source"]): Promise<Command | null> => {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
  const name = path.basename(filePath, ".md").trim();
  if (name === "") return null;
  const parsed = parseCommandText(raw, name, source);
  if (parsed.invalid !== undefined) warnInvalidCommandOnce(filePath, parsed.invalid);
  return { name, filePath: path.resolve(filePath), source, ...parsed };
};

/** 목록·메뉴에는 틀린 정의를 싣지 않는다 — 중복 제거 **뒤에** 뺀다(가려진 같은 이름이 올라오지 않게). 부를 때는 `keepInvalid` 로 이유를 받는다. */
const hideInvalid = (cmds: Command[], keepInvalid: boolean | undefined): Command[] =>
  keepInvalid === true ? cmds : cmds.filter((c) => c.invalid === undefined);

const reportedInvalidCommands = new Set<string>();
/** 틀린 커맨드 파일 — 한 번만 알린다(목록은 턴·화면마다 다시 읽힌다). */
const warnInvalidCommandOnce = (filePath: string, why: string): void => {
  const key = `${filePath}\n${why}`;
  if (reportedInvalidCommands.has(key)) return;
  reportedInvalidCommands.add(key);
  console.warn(`[commands] 커맨드 파일을 쓰지 않습니다 — ${why}: ${filePath}`);
};

/**
 * 슬래시 본문에서 frontmatter 블록 제거 → 순수 prompt template 반환.
 * frontmatter 부재 시 raw 전체.
 */
const stripFrontmatter = (raw: string): string => {
  const head = raw.replace(/^﻿/, "");
  if (!head.startsWith("---")) return raw;
  const afterOpen = head.slice(3);
  const closeMatch = afterOpen.match(/\r?\n---\s*(?:\r?\n|$)/);
  if (closeMatch === null || closeMatch.index === undefined) return raw;
  // 닫는 `---` 라인 이후 본문.
  const bodyStart = 3 + closeMatch.index + closeMatch[0].length;
  return head.slice(bodyStart);
};

/** 전역 커맨드 하나를 고른다(우선순위 project > plugin > user) — 펼치기 전에 그 정의(`run:`·`invalid` 등)를 봐야 하는 호출용. */
export const resolveCommand = async (name: string, cwd: string = process.cwd()): Promise<Command | undefined> => {
  const candidates = (await discoverCommands(cwd, { keepInvalid: true })).filter((c) => c.name === name);
  if (candidates.length === 0) return undefined;
  return candidates.find((c) => c.source === "project") ?? candidates.find((c) => c.source === "plugin") ?? candidates[0]!;
};

/**
 * 고른 커맨드 하나를 펼친다 — 본문(frontmatter 제외)의 `$ARGUMENTS` 를 인자로. 파일을 못 읽으면 undefined.
 * @param rev 주면 **읽은 글이 그 내용일 때만** 펼친다(보기 카드에서 본 정의와 실제로 보낼 글이 갈리지 않게).
 */
export const expandCommandFile = async (command: Pick<Command, "filePath">, args: string, rev?: string): Promise<string | undefined> => {
  let raw: string;
  try {
    raw = await fs.readFile(command.filePath, "utf8");
  } catch {
    return undefined;
  }
  if (rev !== undefined && revOf(raw) !== rev) return undefined;
  const body = stripFrontmatter(raw).trim();
  // $ARGUMENTS 치환 — 전역. args 빈 문자열이면 빈 치환. ★함수로 넣는다 — 문자열로 넣으면 인자 속 `$&`·`$$` 를 JS 가 치환 표식으로 읽는다.
  return body.replaceAll("$ARGUMENTS", () => args);
};

/**
 * 슬래시 인덱스 (텔레그램 setMyCommands·도움말 등 향후 활용).
 * 비어 있으면 빈 문자열.
 */
export const formatCommandIndex = (commands: ReadonlyArray<Command>): string => {
  if (commands.length === 0) return "";
  const lines = commands.map(
    (c) => `- /${c.name}${c.description ? ` — ${c.description}` : ""}`,
  );
  return lines.join("\n");
};

/**
 * ★빌트인 + 발견 커스텀 슬래시 명령의 병합 목록 — 채널중립 `{name, description}[]`.
 *
 * 텔레그램·대시보드·MCP 가 공통으로 소비하는 단일 진입점. 채널별 변환(정규식 필터·slice·
 * `{command}` 리네임 등)은 각 어댑터에 잔류시키고, 여기선 순수 목록만 낸다.
 *
 * happy path 에 예외를 묻지 않도록 try/catch 는 이 병합 경계에만 둔다: `discoverCommands`
 * 가 던지면(fs 오류 등) 빌트인만이라도 반환해 명령 메뉴가 통째로 사라지지 않게 한다.
 */
/**
 * **목록엔 없지만 이름은 예약된** 빌트인 (2026-09-06 적대 검토 P2).
 *
 * ★`/diagnose` 를 자동완성 목록에서 빼자(사용자가 할 수 있는 일이 없는 내부 진단)
 *  **예약어에서도 같이 빠졌다** — 예약어가 `BUILTIN_COMMANDS` 에서만 파생하기 때문이다.
 *  그러면 `create_command({name:"diagnose"})` 가 통과하는데, 채널 입구의 아웃오브밴드
 *  매치가 먼저 잡으므로 사용자가 만든 그 명령은 **영원히 안 돈다** — 정확히
 *  `command-tools-mcp` 주석이 *"영원히 가려진 죽은 정의"* 라고 적어둔 그 사고다.
 *
 * ★`/logs` 는 **이전부터** 같은 구멍이었다(목록에도 예약어에도 없다). 같이 닫는다.
 * ★이 배열은 **정의점**이지 사본이 아니다 — `commands-have-handlers` 회귀가
 *  «처리기 옆 `@unlisted` 표시 ↔ 이 배열» 을 맞물려 검사하므로 조용히 갈릴 수 없다.
 */
export const UNLISTED_BUILTIN_COMMANDS: readonly string[] = ["diagnose", "logs"];

export const getAllCommands = async (cwd?: string): Promise<BuiltinCommand[]> => {
  const builtins = BUILTIN_COMMANDS.map((c) => ({
    name: c.name,
    description: c.description,
  }));
  let discovered: Command[] = [];
  try {
    discovered = await discoverCommands(cwd);
  } catch {
    return builtins;
  }
  return [
    ...builtins,
    ...discovered.map((c) => ({ name: c.name, description: c.description, ...(c.folder === undefined ? {} : { folder: c.folder }) })),
  ];
};
