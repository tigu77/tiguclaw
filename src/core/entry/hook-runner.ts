/**
 * V7.4.a — Claude Code 훅 실행기 (UserPromptSubmit). 데몬에서 강제.
 * Phase 1 (2026-07-24) — PreToolUse(차단)/PostToolUse(관찰) 확장.
 * Phase 1.1 (2026-07-24) — SubagentStop(관찰) 확장. 지점: `worker-jobs.ts`
 *   `markDone`/`markFailed` 단일 진입점(kind==='agent' 만) — codex/openai(agent-registry.ts)
 *   ·claude(claude-agent-sdk.ts) 양쪽 경로가 이미 이 두 함수로 수렴하므로 새 실행 경로
 *   0 으로 3어댑터 대칭이 공짜로 확보된다(데몬레벨 단일 지점, README "데몬에서 강제").
 *
 * 진실 소스:
 *  - ADR: `docs/decisions/2026-05-23-region-a-v74a-userpromptsubmit-hook.md`,
 *    `docs/decisions/2026-05-24-...v74b-stop-hook.md`,
 *    `docs/decisions/2026-07-24-pretooluse-posttooluse-hooks.md`(예정).
 *  - 계약: `_workspace/hooks_phase1_architect_contract.md` (architect 확정본).
 *  - README §능력 매트릭스 "훅 (pre/post tool, user-prompt 등) — 데몬에서 강제".
 *  - Claude Code settings.json hooks 표준:
 *    `{ hooks: { UserPromptSubmit: [{ matcher?, hooks: [{ type:"command", command }] }] } }`
 *
 * LLM-agnostic 핵심 (README "데몬에서 강제"):
 *  - 훅은 *채널 입구* (`src/index.ts`) 단일 지점에서 실행 → 영역 A(codex/claude)
 *    어느 어댑터든 동일하게 강제 (V7.3 슬래시와 같은 위치, LLM 무관).
 *  - PreToolUse/PostToolUse 는 채널 입구가 아니라 *도구 호출 경계* (어댑터별 callTool
 *    직전/직후)에서 3어댑터가 각자 이 파일의 `runPreToolUseHooks`/`runPostToolUseHooks`
 *    를 호출 — 실행 엔진(`runHooks`)은 완전히 동일해 #2(멀티 LLM) 를 물리적으로 보장.
 *
 * UserPromptSubmit 동작 (Claude Code 표준):
 *  - stdin 으로 JSON (`hook_event_name`/`prompt`/`cwd`/`channel`/`threadKey`) 전달.
 *  - exit 0 + stdout → stdout 을 추가 컨텍스트로 prompt 에 prepend.
 *  - exit 2 → block (stderr 가 이유). 그 외 exit → 에러 격리 (데몬 보호, 무시+로그).
 *
 * PreToolUse/PostToolUse 동작 (Phase 1 — 계약 §0 "관찰 + 차단"만):
 *  - PreToolUse: exit 2 → 도구 실행 차단(`block`). exit 0 stdout(additionalContext)
 *    은 *의도적으로 버린다* — openai(@openai/agents) guardrail 이 입력수정/자유주입을
 *    지원하지 않아 3어댑터 대칭을 깨기 때문 (계약 §0 명시 제외, Phase 2 별건).
 *  - PostToolUse: 관찰 전용. block/additionalContext 전부 무시 — 반환 없음(void).
 *  - 두 이벤트 모두 `tool_name` 은 `normalizeToolName` 으로 어댑터 간 통일한 뒤
 *    payload 에 넣는다 (계약 §4-3, O2 — claude 의 `mcp__server__tool` 접두사 제거).
 *  - 차단 시 모델에게 보일 문자열은 `formatToolBlock` 단일 함수로만 생성(계약 §2).
 *
 * 보안·견고 게이트:
 *  - 셸 명령 자동 실행 — settings.json 은 *사용자 직접 정의* (신뢰 경계 안).
 *  - timeout 디폴트 60s (hook command `timeout` 필드로 조정). maxBuffer 1MB.
 *  - hook 실패가 데몬을 죽이지 않는다 (원칙 3 항상 떠있다) — spawn error/timeout
 *    모두 격리, block(exit 2) 만 명시 차단.
 *  - dep 추가 0 (node builtin child_process/fs/os/path).
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createShellOutputDecoder } from "../shell-output-decoder.js";
import { existsSync } from "node:fs";
import { loadSettingsLayersWithSource } from "../settings.js";
import { isTrustedProjectDir } from "../project-trust.js";
import { translate } from "../i18n.js";
import {
  EMITTED_HOOK_EVENTS,
  HOOK_BACKSTOP_GRACE_MS,
  classifyHookItem,
  hookTimeoutMs,
  pluginHookSources,
  substitutePluginVars,
  type HookItemStatus,
  type PluginHookInvalidReason,
  type PluginHookSource,
} from "../plugins/plugin-hooks.js";

interface HookCommand {
  type: string;
  command: string;
  /** 초 단위. 미지정 시 60. */
  timeout?: number;
}

interface HookMatcher {
  /** 정규식 (optional). UserPromptSubmit 은 보통 빈 문자열 = 전체 매칭. */
  matcher?: string;
  hooks: HookCommand[];
}

export interface UserPromptSubmitResult {
  /** exit 0 stdout 누적 — prompt 에 prepend 할 추가 컨텍스트. 없으면 "". */
  additionalContext: string;
  /** exit 2 발생 시 true — 채널 입구가 prompt 처리 중단. */
  block: boolean;
  /** block 사유 (stderr). */
  blockReason?: string;
}

/**
 * 훅 발화 관측 이벤트 (대시보드 emit 전용, 2026-07-24) — `PROJECT.md` daemon-engineer
 * 지시. 4이벤트(UserPromptSubmit/Stop/PreToolUse/PostToolUse) 공통 shape. `runHooks` 가
 * 매칭된 훅을 **실제로 spawn 했을 때만**(matchers.length>0) emit — 훅 미설정/미매칭이면
 * emit 0(노이즈 0·회귀 0, 아래 `setHookObserver` 참고).
 */
export interface HookActivity {
  /** UserPromptSubmit | Stop | PreToolUse | PostToolUse. */
  event: string;
  /** PreToolUse/PostToolUse 만 — `normalizeToolName` 적용된 값. */
  toolName?: string;
  /** true — matcher 매칭된 훅이 1개 이상 있어 실제 spawn 했다(emit 자체가 이 조건에서만 일어나므로 항상 true). */
  matched: boolean;
  /** exit 2 (차단) 발생 여부. */
  blocked: boolean;
  /** blocked=true 일 때만 의미 — stderr. */
  blockReason?: string;
  /** 매칭된 모든 훅 실행 합산 소요시간(ms). */
  durationMs: number;
  cwd?: string;
  channel?: string;
  threadKey?: string;
  /**
   * **차단한 훅이 플러그인 훅일 때만** 그 매니페스트 이름(2026-11-03 플러그인 훅 §3.4). 이벤트는 여전히 `runHooks` 한 번에 한 건이라,
   * 막지 않은 이벤트(홈+여러 플러그인을 함께 돈 결과)에는 단일 이름의 뜻이 없어 싣지 않는다.
   */
  plugin?: string;
}

// 모듈레벨 observer sink — self-update 의 `setSelfUpdateRestart` 와 동형 패턴(index.ts
// 부팅 시 1회 EventBus 로 배선). 어댑터 시그니처(runPreToolUseHooks 등)는 불변 — sink
// 는 부수효과로만 관여, 반환값에 영향 0(프런트 렌더는 별도 소비자 몫, 여기선 emit 만).
let hookObserver: ((ev: HookActivity) => void) | null = null;

/** 부팅 시 1회 등록 (index.ts). 미등록 상태(null)면 emit 은 완전 no-op. */
export const setHookObserver = (
  fn: ((ev: HookActivity) => void) | null,
): void => {
  hookObserver = fn;
};

/** observer 콜백 예외가 훅 실행 경로를 절대 방해하지 않도록 격리(원칙 3). */
const emitHookActivity = (
  event: string,
  toolName: string | undefined,
  blocked: boolean,
  blockReason: string | undefined,
  startedAt: number,
  payload: Record<string, unknown>,
  plugin?: string,
): void => {
  if (hookObserver === null) return;
  try {
    hookObserver({
      event,
      toolName,
      matched: true,
      blocked,
      blockReason,
      durationMs: Date.now() - startedAt,
      cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
      channel: typeof payload.channel === "string" ? payload.channel : undefined,
      threadKey:
        typeof payload.threadKey === "string" ? payload.threadKey : undefined,
      ...(plugin !== undefined ? { plugin } : {}),
    });
  } catch (err) {
    console.error("[hook] observer 콜백 예외(격리):", err);
  }
};

/**
 * settings.json 에서 hooks[event] 회수. V9.4 — 경로를 런타임 홈/프로젝트로 전환:
 *  - user 스코프 → `getPaths().settings`(=`<home>/settings.json`)
 *  - project 스코프 → `projectScope(cwd).settings`(=`<cwd>/settings.json`)
 * 이전 `.claude/settings.json` 폐기 (V9.3 §20 의도된 dev/runtime 분리 — `.claude` 는
 *  개발 레포 한정). 두 파일 병합 (user → project 순). 부재/파싱 실패는 빈 배열 (throw 0).
 * cwd 옵셔널 (기본 process.cwd()) — V9.3 discover* 하위호환 패턴 답습.
 *
 * 2026-07-14 — 공용 `loadSettingsLayers`(src/core/settings.ts) 로 일반화(ADR
 *  model-profiles-settings-json D4). 병합 순서·never-throw 격리·`.tiguclaw/`+레거시 flat
 *  경로는 그 헬퍼가 정확히 계승한다. 여기서는 hooks 의미(이벤트별 matcher concat/추가)만
 *  적용한다 — 소비자 2개(hooks + models.profiles)로 실증된 중복이라 추상화 정당.
 */
const loadSettingsHooks = (
  event: string,
  cwd: string = process.cwd(),
): HookMatcher[] => {
  const result: HookMatcher[] = [];
  // 홈 → 프로젝트 순 레이어. hooks 는 override 가 아니라 concat(프로젝트가 추가) — 병합
  // 순서 보존이 중요(기존 동작). 각 레이어에서 이벤트 matcher 배열만 뽑아 누적.
  // ★프로젝트 층의 훅은 **믿는 폴더**에서만 — 등록 안 된 남의 레포로 위임했을 때 그 레포의 settings.json 훅(명령)이
  //  확인 없이 돌았다(2026-10-09 적대 검토 · project-trust.ts). 홈 층은 사용자 것이라 그대로.
  const trusted = isTrustedProjectDir(cwd);
  for (const { scope, settings: layer } of loadSettingsLayersWithSource(cwd)) {
    if (scope === "project" && !trusted) continue;
    const hooks = layer.hooks?.[event];
    if (Array.isArray(hooks)) {
      for (const m of hooks) {
        if (
          m &&
          typeof m === "object" &&
          Array.isArray((m as HookMatcher).hooks)
        ) {
          result.push(m as HookMatcher);
        }
      }
    }
  }
  return result;
};

/**
 * 인벤토리 노출용 훅 이벤트 목록(2026-07-24, daemon-engineer PROJECT.md 지시) —
 * 대시보드가 "등록된 훅"을 1급 능력 카테고리로 봐야 하므로, `runHooks`가 실제 지원하는
 * 5이벤트를 열거한다(SubagentStop 추가, Phase 1.1). 새 이벤트 추가 시 이 배열도 갱신
 * (런타임 `runHooks` 자체는 임의 event 문자열을 받지만, settings.json 관례상 알려진
 * 이벤트만 사용자가 채운다).
 */
// ★목록 자체는 `plugin-hooks.ts` 한 곳(플러그인 훅의 «안 남» 판정이 같은 목록을 본다 — 2026-11-03).
const INVENTORY_HOOK_EVENTS = EMITTED_HOOK_EVENTS;

/** 인벤토리 한 항목 — 이벤트/matcher/command 요약 + 어느 settings.json 스코프에서 왔는지. */
export interface HookInventoryItem {
  event: string;
  /** 미지정/빈 문자열이면 "*"(전체 매칭) — `matchesTool` 시맨틱과 동일. */
  matcher: string;
  command: string;
  /**
   * "home" = `<home>/settings.json`. "project" = `.tiguclaw/settings.json`(+레거시 flat).
   * "plugin" = 켜진 플러그인의 `hooks/hooks.json`(2026-11-03).
   */
  scope: "home" | "project" | "plugin";
  /** settings.json(플러그인이면 hooks.json) 절대 경로. */
  source: string;
  /** scope "plugin" 만 — 매니페스트 이름. */
  plugin?: string;
  /**
   * scope "plugin" 만. 출처 한 줄(`event` 가 "")이면 `invalid`·`shadowed`, 항목 줄이면 `classifyHookItem` 값 그대로.
   * 실행 수 = `runnable` 줄 수 = `/status` 의 N(같은 판정을 센다).
   */
  status?: HookItemStatus | "invalid" | "shadowed";
  /** `invalid` 의 사유. */
  reason?: PluginHookInvalidReason;
  /** `shadowed` 일 때 그 이름을 먼저 차지한 폴더. */
  shadowedBy?: string;
}

/** 플러그인 훅 출처를 인벤토리 줄로 — 깨졌거나 가려진 파일은 플러그인당 한 줄, 읽힌 파일은 항목마다 한 줄(안 나는 이벤트도 보인다). */
const pluginInventoryRows = (sources: PluginHookSource[]): HookInventoryItem[] => {
  const out: HookInventoryItem[] = [];
  for (const s of sources) {
    const base = { scope: "plugin" as const, source: s.file, plugin: s.plugin };
    if (s.status !== "loaded") {
      out.push({
        ...base,
        event: "",
        matcher: "*",
        command: "",
        status: s.status,
        ...(s.reason !== undefined ? { reason: s.reason } : {}),
        ...(s.shadowedBy !== undefined ? { shadowedBy: s.shadowedBy } : {}),
      });
      continue;
    }
    for (const e of s.entries) {
      const cmd = (e.item as { command?: unknown } | null | undefined)?.command;
      out.push({
        ...base,
        event: e.event,
        matcher: e.matcher !== undefined && e.matcher.trim() !== "" ? e.matcher.trim() : "*",
        command: typeof cmd === "string" ? cmd : "",
        status: e.status,
      });
    }
  }
  return out;
};

/**
 * settings.json(홈+프로젝트) 에 등록된 모든 훅을 인벤토리 아이템으로 열거(2026-07-24).
 * `loadSettingsHooks`(런타임 매칭 실행 경로) 와 목적이 다르다 — 이건 "무엇이 설정돼
 * 있는가" 를 스코프 보존한 채 보여주는 읽기 전용 나열이라, 이벤트별 concat 이 아니라
 * 이벤트×레이어 조합을 그대로 펼친다. 파싱 자체는 `loadSettingsLayersWithSource`
 * (settings.ts) 단일 소스 재사용 — 여기서 JSON 읽기/파싱을 다시 구현하지 않는다(중복
 * 파서 금지, PROJECT.md §3). never-throw(한 hook 엔트리 실패는 skip, 나머지는 계속).
 *
 * ★2026-11-03 — **비동기**로 바꾸고 켜진 플러그인의 훅을 뒤에 붙인다(플러그인 발견이 비동기다 — 동기 사본을 따로 두면
 *  발견 판정이 두 자리가 된다). 홈·프로젝트 줄은 종전 그대로(아는 이벤트만·command 형식만·`status` 없음).
 */
export const listHooksForInventory = async (
  cwd: string = process.cwd(),
): Promise<HookInventoryItem[]> => {
  const out: HookInventoryItem[] = [];
  for (const layer of loadSettingsLayersWithSource(cwd)) {
    for (const event of INVENTORY_HOOK_EVENTS) {
      try {
        const matchers = layer.settings.hooks?.[event];
        if (!Array.isArray(matchers)) continue;
        for (const m of matchers) {
          if (
            !m ||
            typeof m !== "object" ||
            !Array.isArray((m as HookMatcher).hooks)
          ) {
            continue;
          }
          const rawMatcher = (m as HookMatcher).matcher;
          const matcher =
            typeof rawMatcher === "string" && rawMatcher.trim() !== ""
              ? rawMatcher.trim()
              : "*";
          for (const h of (m as HookMatcher).hooks) {
            if (!h || h.type !== "command" || typeof h.command !== "string") {
              continue;
            }
            out.push({
              event,
              matcher,
              command: h.command,
              scope: layer.scope,
              source: layer.path,
            });
          }
        }
      } catch {
        // 한 (레이어, 이벤트) 조합 실패 — 다른 조합은 계속(원칙 3).
      }
    }
  }
  try {
    out.push(...pluginInventoryRows(await pluginHookSources()));
  } catch (err) {
    console.error("[hook] 플러그인 훅 목록을 만들지 못했습니다(격리):", err);
  }
  return out;
};

/** spawn 셸 실행 — stdin JSON 주입, stdout/stderr 캡처, timeout. 백스톱 여유는 `plugin-hooks.ts`(timeout 판정과 한 곳). */
const runShellHook = (
  command: string,
  stdinData: string,
  timeoutMs: number,
  /**
   * 훅이 돌 폴더 = 그 턴의 cwd (2026-10-09 적대 검토). 종전엔 spawn 에 cwd 가 없어 **데몬 cwd** 에서 돌았다 —
   * 프로젝트 훅의 `./scripts/lint.sh` 같은 상대 경로가 엉뚱한 폴더를 봤다(Claude Code 는 프로젝트 폴더에서 돈다).
   * 폴더가 사라졌으면 데몬 cwd 로 물러난다(없는 cwd 는 spawn 자체가 실패해 훅이 통째로 안 돈다).
   */
  cwd: string,
  /** 플러그인 훅만 — 데몬 환경에 `CLAUDE_PLUGIN_*` 를 덧붙인 것. 홈·프로젝트 훅은 넘기지 않는다(종전처럼 상속). */
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; code: number; signal: NodeJS.Signals | null }> =>
  new Promise((resolve) => {
    const at = existsSync(cwd) ? { cwd } : {};
    const withEnv = env !== undefined ? { env } : {};
    let child: ChildProcessWithoutNullStreams;
    // ★spawn 은 인자를 **동기로** 검사해 던진다(명령 안 NUL → ERR_INVALID_ARG_VALUE 등, 2026-11-03 실측). 이 실행자 안의 throw 는
    //  곧 reject 라 `runHooks` 가 거절되고 뒤 훅이 안 돌았다. 아래 `error` 이벤트(비동기 spawn 실패)와 **같은 처리**(code -1)로 받는다 —
    //  같은 관용구의 빠진 반쪽이다. 리스너·백스톱은 자식이 생긴 뒤에만 단다.
    try {
      child =
        process.platform === "win32"
          ? spawn(process.env.ComSpec || "cmd", ["/d", "/s", "/c", `"${command}"`], {
              windowsVerbatimArguments: true,
              // ★창 숨김 (2026-09-24) — 데몬은 창 없이 돌아 자식이 콘솔을 새로 받는다. 훅마다 cmd 창이
              //  번쩍였다. 훅은 사용자 설정 명령이라 셸 선택은 `detectShell` 로 합치지 않는다(override 가
              //  훅까지 바꾸면 cmd 문법으로 쓴 기존 훅이 깨진다) — 창 숨김만 맞춘다.
              windowsHide: true,
              timeout: timeoutMs,
              ...at,
              ...withEnv,
            })
          : spawn("sh", ["-c", command], {
              timeout: timeoutMs,
              ...at,
              ...withEnv,
              // maxBuffer 는 spawn 에 없음 — stdout 누적 직접 cap.
            });
    } catch {
      resolve({ stdout: "", stderr: "", code: -1, signal: null });
      return;
    }
    let stdout = "";
    let stderr = "";
    const CAP = 1024 * 1024; // 1MB
    // 스트림별 디코더 — Windows 의 `cmd /c` 훅이 쓰는 OEM 코드 페이지 출력(한글 차단 사유 등)을 줄마다 가른다(`shell-output-decoder.ts`).
    const outDec = createShellOutputDecoder();
    const errDec = createShellOutputDecoder();
    child.stdout.on("data", (d: Buffer) => {
      const t = outDec.write(d);
      if (stdout.length < CAP) stdout += t;
    });
    child.stderr.on("data", (d: Buffer) => {
      const t = errDec.write(d);
      if (stderr.length < CAP) stderr += t;
    });
    // ★하드 백스톱 (2026-07-28) — `close` 는 프로세스 종료 **+ stdio 스트림 close** 를 모두
    //  요구한다. 훅 명령이 손자를 백그라운드로 남기면(`tail -f log &` 류) 그 손자가 stdout
    //  파이프를 상속해 **close 가 영영 오지 않는다**. spawn 의 `timeout` 은 `sh` 만 죽이므로
    //  이 promise 는 pending 으로 남고, PreToolUse 훅은 3어댑터가 **도구 호출마다 await** 하므로
    //  그 턴이 조용히 멈춘다(`/stop` 도 훅 경로엔 전파되지 않아 못 푼다).
    //  → 종료 신호가 안 와도 반드시 풀리게 한다. 이미 resolve 됐으면 no-op(멱등).
    let settled = false;
    // close·error·백스톱이 모두 여기로 모인다 — 잡아 둔 미완 줄을 확정한 뒤 낸다.
    const done = (code: number, signal: NodeJS.Signals | null = null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(backstop);
      { const t = outDec.end(); if (stdout.length < CAP) stdout += t; }
      { const t = errDec.end(); if (stderr.length < CAP) stderr += t; }
      resolve({ stdout, stderr, code, signal });
    };
    const backstop = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* 이미 죽었을 수 있음 */
      }
      console.warn(
        `[hook] 명령이 ${timeoutMs}ms + 여유 안에 끝나지 않아 강제 종료했습니다(백스톱): ${command.slice(0, 80)}`,
      );
      done(-1);
    }, timeoutMs + HOOK_BACKSTOP_GRACE_MS);
    backstop.unref?.();

    child.on("close", (code, signal) => {
      // ★시그널로 끝난 것은 «정상(0)» 이 아니다 (2026-12-18). 종전 `code ?? 0` 은 시한 초과(spawn timeout 의 SIGTERM)·바깥 kill·OOM 으로
      //  죽은 훅을 exit 0 으로 읽어, 죽기 전에 쓴 stdout 이 추가 지침·답변에 채택됐다. 실패(-1)로 내면 호출자가 종전 «그 외 exit» 처럼
      //  출력을 버리고 로그만 남긴다 — 차단은 아니다(exit 2 만 차단).
      done(code ?? -1, signal);
    });
    child.on("error", () => {
      // spawn 실패 (sh 부재 등) — 에러 격리 (데몬 보호).
      done(-1);
    });
    // ★stdio 스트림 에러를 **반드시** 받는다 (2026-08-19, CI 리눅스가 잡음).
    //  훅이 stdin 을 안 읽고 즉시 끝나면(`exit 0`·`sleep N &` 처럼 sh 가 바로 반환) 파이프가
    //  닫힌 뒤 우리가 쓰게 되고, 그때 `EPIPE` 가 **비동기 'error' 이벤트**로 온다. 아래
    //  try/catch 는 동기 throw 만 잡으므로 이건 못 잡고, 리스너가 없으면 Node 가
    //  **프로세스를 죽인다**(unhandled 'error' event on Socket). 즉 훅 하나가 데몬을 내린다.
    //  ★macOS 에선 재현되지 않았다(파이프 타이밍) — CI 리눅스에서만 터졌다. 그래서 이건
    //   "로컬 초록 ≠ CI 초록" 의 실례이기도 하다.
    //  ★done() 을 부르지 않는다: 파이프가 닫힌 것은 훅 실행 실패가 아니다(그 명령은 잘 돌고
    //   있을 수 있다). 종료 판정은 close·timeout·백스톱이 그대로 맡는다.
    for (const s of [child.stdin, child.stdout, child.stderr]) {
      s.on("error", () => {
        /* EPIPE 등 — 격리(데몬 보호). 판정은 close/backstop 이 낸다. */
      });
    }
    try {
      child.stdin.write(stdinData);
      child.stdin.end();
    } catch {
      // stdin write 실패 격리(동기 throw 경로).
    }
  });

/**
 * matcher 정규식이 현재 tool_name 에 매칭되는지 판정 (Claude Code 시맨틱, QA 결함
 * "matcher" 수정, 2026-07-24).
 *  - `toolName === undefined` → 이벤트 자체가 tool_name 을 안 실는다(UserPromptSubmit/
 *    Stop) → matcher 필드가 있을 수 없는 이벤트라 항상 매칭(기존 동작 불변, 회귀 0).
 *  - `matcher` 미지정/빈문자열 → Claude Code 표준상 전체 매칭.
 *  - 그 외 → 정규식 test. 잘못된 정규식은 throw 대신 매칭 실패로 격리(원칙 3).
 */
const matchesTool = (
  matcher: string | undefined,
  toolName: string | undefined,
): boolean => {
  if (toolName === undefined) return true;
  if (!matcher || matcher.trim() === "") return true;
  try {
    return new RegExp(matcher).test(toolName);
  } catch {
    return false;
  }
};

/**
 * 범용 훅 실행 엔진 — 어느 hook event 든 settings.json 에서 읽어 셸 실행.
 * UserPromptSubmit/Stop/PreToolUse/PostToolUse 등이 본 함수를 공유한다.
 *  - exit 0 + stdout → additionalContext 누적 (이벤트별 호출자가 활용 방식 결정).
 *  - exit 2 → block (Claude Code 표준 — block 의미는 이벤트별 호출자가 해석).
 *  - 그 외 exit → 에러 격리 (무시 + 로그). 데몬 생존 우선 (원칙 3).
 *  - hook 0개면 즉시 반환 — 단 켜진 플러그인 폴더 훑기는 매 호출 한 번 든다(2026-11-03 실측 ~2.3ms, 설계 §3.3이 받아들인 비용).
 *  - `toolName` (옵션) — PreToolUse/PostToolUse 호출자가 넘기면 각 matcher 엔트리의
 *    `matcher` 정규식을 이 값에 매칭해, 매칭되는 엔트리의 hooks 만 실행한다(Claude
 *    Code parity — QA 결함 "matcher" 수정). 미전달(UserPromptSubmit/Stop) 시 전부 매칭
 *    (기존 동작 불변).
 *
 * payload 는 stdin JSON 에 그대로 직렬화 (`hook_event_name` 은 event 로 자동).
 *
 * ★2026-11-03 플러그인 훅(설계 `2026-11-03-plugin-hooks-design.md`):
 *  - 순서 = 홈 → 프로젝트(믿는 폴더) → **켜진 플러그인**(번들 → 홈 뿌리, 폴더 이름순, 파일 순서). 사용자 훅이 먼저 판정하고,
 *    그 `exit 2` 는 플러그인 훅이 돌기도 전에 막는다(종전 «처음 exit 2 에서 멈춤» 그대로).
 *  - 플러그인 훅의 stdout 앞에는 출처 줄 «[🧩 이름 훅]» — 이 글은 사용자 글 앞·답 뒤에 붙으므로, 표시가 없으면 사용자·비서의 글로 읽힌다.
 *  - 세 층 모두 `classifyHookItem` 의 `malformed`(null 항목·command 없음·실행할 수 없는 timeout)를 건너뛴다 — 종전엔 throw·
 *    reject 로 뒤 훅까지 막거나 `sh -c undefined` 를 돌렸다. 정상 항목만 있는 설정의 결과는 바뀌지 않는다.
 */
export const runHooks = async (
  event: string,
  payload: Record<string, unknown>,
  cwd: string = process.cwd(),
  toolName?: string,
): Promise<UserPromptSubmitResult> => {
  const matchers = loadSettingsHooks(event, cwd).filter((m) =>
    matchesTool(m.matcher, toolName),
  );
  /** 한 번 돌릴 명령. `plugin` 이 있으면 플러그인 훅(출처 줄·환경변수). */
  const queue: Array<{ command: string; timeoutMs: number; plugin?: PluginHookSource; vars?: Record<string, string> }> = [];
  for (const m of matchers) {
    for (const h of m.hooks) {
      if (classifyHookItem(event, h) === "malformed") continue;
      if (h.type !== "command") continue;
      // 홈·프로젝트 층은 `args` 를 종전처럼 무시하고 `command` 만 돌린다(설계 §3.1 «의도된 일시 차이»).
      queue.push({ command: h.command, timeoutMs: hookTimeoutMs(h) as number });
    }
  }
  let sources: PluginHookSource[] = [];
  try {
    sources = await pluginHookSources();
  } catch (err) {
    // 발견 자체의 실패는 플러그인 층만 비운다 — 홈·프로젝트 훅은 그대로 돈다(외부 파일 경계의 격리).
    console.error("[hook] 플러그인 훅을 읽지 못했습니다(이번 호출은 플러그인 훅 없이):", err);
  }
  for (const s of sources) {
    if (s.status !== "loaded") continue;
    // 경로 변수 셋 — 명령 치환과 환경변수가 **같은 값**을 쓴다(설계 §3.2, 한 자리).
    const vars = { CLAUDE_PLUGIN_ROOT: s.root ?? s.dir, CLAUDE_PLUGIN_DATA: s.data ?? "", CLAUDE_PROJECT_DIR: cwd };
    for (const e of s.entries) {
      if (e.event !== event || e.status !== "runnable" || !matchesTool(e.matcher, toolName)) continue;
      const h = e.item as HookCommand;
      queue.push({ command: substitutePluginVars(h.command, vars), timeoutMs: hookTimeoutMs(h) as number, plugin: s, vars });
    }
  }
  if (matchers.length === 0 && queue.length === 0) {
    return { additionalContext: "", block: false };
  }

  const startedAt = Date.now();
  const stdinJson = JSON.stringify({ hook_event_name: event, ...payload });

  let additionalContext = "";
  for (const q of queue) {
    const env = q.vars !== undefined ? { ...process.env, ...q.vars } : undefined;
    const { stdout, stderr, code, signal } = await runShellHook(
      q.command,
      stdinJson,
      q.timeoutMs,
      cwd,
      env,
    );
    if (code === 2) {
      const blockReason = stderr.trim() || `${event} 훅이 차단했습니다.`;
      emitHookActivity(event, toolName, true, blockReason, startedAt, payload, q.plugin?.plugin);
      return {
        additionalContext: "",
        block: true,
        blockReason,
      };
    }
    if (code === 0 && stdout.trim()) {
      if (q.plugin === undefined) {
        additionalContext += stdout;
      } else {
        // 출처 줄은 늘 제 줄에서 시작한다 — 앞 훅 출력이 줄바꿈 없이 끝났어도 그 글에 붙지 않게.
        const gap = additionalContext === "" || additionalContext.endsWith("\n") ? "" : "\n";
        additionalContext += `${gap}${translate("srv.hook.pluginOutput", { plugin: q.plugin.plugin })}\n${stdout}`;
      }
    }
    if (code !== 0 && code !== 2) {
      console.error(
        `[hook] ${event} 명령 비정상 종료 (code ${code}${signal !== null ? `, signal ${signal}` : ""}): ${q.command}${q.plugin !== undefined ? ` [플러그인 ${q.plugin.plugin}]` : ""}`,
      );
    }
  }

  emitHookActivity(event, toolName, false, undefined, startedAt, payload);
  return { additionalContext: additionalContext.trim(), block: false };
};

/**
 * UserPromptSubmit 훅 — 채널 입구가 route 직전 호출.
 * exit 2 → 요청 차단, exit 0 stdout → prompt 에 prepend 할 컨텍스트.
 */
export const runUserPromptSubmitHooks = (params: {
  prompt: string;
  cwd: string;
  channel: string;
  threadKey: string;
}): Promise<UserPromptSubmitResult> =>
  runHooks(
    "UserPromptSubmit",
    {
      prompt: params.prompt,
      cwd: params.cwd,
      channel: params.channel,
      threadKey: params.threadKey,
    },
    params.cwd, // V9.4 🚩A — project 스코프 settings 가 실제 호출 cwd 와 정합.
  );

/**
 * Stop 훅 — 채널 출구가 응답 reply 직전 호출 (응답 후처리·관측·알림).
 * 데몬은 turn 단발이라 exit 2(계속 진행) 의미는 약함 — block 신호는 반환하되
 * 호출자가 무시(응답 그대로 전달). stdout 은 additionalContext 로 받아
 * 호출자가 응답에 덧붙일지 결정 (현재는 fire-and-forget 후처리 위주).
 */
export const runStopHooks = (params: {
  response: string;
  cwd: string;
  channel: string;
  threadKey: string;
}): Promise<UserPromptSubmitResult> =>
  runHooks(
    "Stop",
    {
      response: params.response,
      cwd: params.cwd,
      channel: params.channel,
      threadKey: params.threadKey,
    },
    params.cwd, // V9.4 🚩A — project 스코프 settings 가 실제 호출 cwd 와 정합.
  );

/**
 * **StopFailure** — 턴이 **에러로** 끝났을 때 (2026-09-08).
 *
 * ★`Stop` 과 **짝이자 상호배타**다. `Stop` 은 «응답을 마쳤을 때» 만 나므로, 실패한 턴에는
 *  어떤 훅도 안 났다 — 그런데 훅으로 하려는 일 중 «턴이 실패했을 때 알려줘» 가 가장
 *  흔하다. 실측 분모: **실패 130 / 전체 1,594 턴 = 8.2%**(6주 창). 드문 예외가 아니다.
 * ★이름·의미는 상류를 따른다(Claude Code 에 같은 이름의 훅이 있다 — 원칙 1 «누락은 버그»).
 *
 * ★**사용자 취소·매니저 취소에는 안 난다.** 상류도 user interrupt 엔 안 뜨고, 우리 `catch` 도
 *  그 둘을 먼저 `return` 으로 거른다. «취소도 알림» 은 다른 요구라 그때 따로 판단한다.
 *
 * ★`error` 는 **이미 사용자에게 나가는 문자열**이다(`redactSecrets(errorDetail(e))`) —
 *  훅이 새로 보는 게 아니라 채널로 이미 나간 것과 같은 값이라, 유출 면이 늘지 않는다.
 *  그 redact 는 이 레포의 보안 불변식이고 호출부가 그걸 통과시킨 뒤 넘긴다.
 */
export const runStopFailureHooks = (params: {
  error: string;
  cwd: string;
  channel: string;
  threadKey: string;
}): Promise<UserPromptSubmitResult> =>
  runHooks(
    "StopFailure",
    {
      error: params.error,
      cwd: params.cwd,
      channel: params.channel,
      threadKey: params.threadKey,
    },
    params.cwd,
  );

// ── Phase 1 (2026-07-24) — PreToolUse/PostToolUse ──────────────────────────
// 계약: `_workspace/hooks_phase1_architect_contract.md` §1/§2/§4-3.

/**
 * tool_name 정규화 (계약 §4-3, O2).
 *
 * claude Agent SDK 는 in-process MCP 도구를 `mcp__<server>__<tool>` 네임스페이스로
 * 노출한다(예: `mcp__file_ops__Read`, `mcp__memory__read_memory`). codex/openai 수동
 * 브리지는 같은 도구를 접두사 없는 원래 이름으로 노출한다(예: `Read`, `read_memory`
 * — `src/scripts/verify-external-mcp.ts` 실증: 외부 MCP 도 codex 는 `echo`, claude 는
 * `mcp__echo__echo`). matcher 가 정규식으로 `tool_name` 을 매칭하므로, 세 어댑터가
 * 같은 도구에 다른 이름을 넘기면 #2(멀티 LLM 대칭) 가 조용히 깨진다 — 그래서 hook
 * payload 에 넣기 전 항상 이 함수를 통과시켜 접두사를 벗긴다.
 *
 * `mcp__` 로 시작하지 않으면 원본 그대로 반환(codex/openai 는 이미 정규화된 이름).
 * 서버/도구 이름 자체는 이 코드베이스 관례상 `_`(단일 밑줄) 만 쓰고 `__`(이중 밑줄)
 * 은 세그먼트 구분자 전용이라 `split("__")` 로 안전하게 3파트(`mcp`/server/tool) 이상
 * 으로 나뉜다 — 마지막 세그먼트가 실제 도구명.
 */
export const normalizeToolName = (rawName: string): string => {
  if (!rawName.startsWith("mcp__")) return rawName;
  const parts = rawName.split("__");
  return parts.length >= 3 ? parts[parts.length - 1] : rawName;
};

/**
 * 도구 차단 시 모델에게 보일 단일 포맷 문자열 (계약 §2 — 3어댑터 바이트 동일 강제).
 * 어댑터가 제각각 포맷하지 못하도록 이 함수 하나만 사용한다.
 */
export const formatToolBlock = (toolName: string, blockReason?: string): string =>
  `⛔ Tool \`${toolName}\` blocked by PreToolUse hook: ${
    blockReason?.trim() || "PreToolUse 훅이 차단했습니다."
  }`;

/** PreToolUse 결과 — 차단 판정만(계약 §1.2). additionalContext 는 노출 안 함. */
export interface PreToolUseResult {
  block: boolean;
  /** exit2 stderr. `block=true` 일 때만 의미. */
  blockReason?: string;
}

/**
 * PreToolUse 훅 — 3어댑터가 callTool 직전에 호출(codex/openai 수동 배선,
 * claude 는 SDK hooks 콜백에서 위임). `runHooks("PreToolUse", ...)` 를 그대로 재사용
 * (새 실행 경로 0 — 계약 §1). exit2 → block, `additionalContext`(stdout) 는 의도적으로
 * 버린다 — openai guardrail 이 입력수정/자유주입을 지원하지 않아 살리면 3어댑터
 * 비대칭이 생기기 때문(계약 §0 명시 제외, Phase 2 별건).
 */
export const runPreToolUseHooks = async (params: {
  toolName: string;
  toolInput: Record<string, unknown>;
  cwd: string;
  channel: string;
  threadKey: string;
}): Promise<PreToolUseResult> => {
  const normalizedToolName = normalizeToolName(params.toolName);
  const result = await runHooks(
    "PreToolUse",
    {
      tool_name: normalizedToolName,
      tool_input: params.toolInput,
      cwd: params.cwd,
      channel: params.channel,
      threadKey: params.threadKey,
    },
    params.cwd, // V9.4 🚩A 패턴 계승 — project 스코프 settings 가 실제 호출 cwd 와 정합.
    normalizedToolName, // QA 결함 "matcher" 수정 — settings.json matcher 정규식 매칭용.
  );
  return { block: result.block, blockReason: result.blockReason };
};

/**
 * PostToolUse 훅 — 3어댑터가 callTool 결과 확정 직후 호출(관찰 전용, 계약 §1.2).
 * `runHooks("PostToolUse", ...)` 를 재사용하되 반환(block/additionalContext) 은 전부
 * 무시한다 — Phase 1 은 PostToolUse mutate/block 을 지원하지 않는다(계약 §0 제외).
 * 훅이 0 개면 `runHooks` 가 즉시 반환(오버헤드 0). fire-and-forget 호출 관례(codex
 * §3.1: `void runPostToolUseHooks(...)`) 를 지원하도록 내부에서 에러를 추가 격리한다
 * — 관찰 전용 경로가 도구 실행 결과 반환을 절대 지연·실패시키면 안 된다(원칙 3).
 */
export const runPostToolUseHooks = async (params: {
  toolName: string;
  toolInput: Record<string, unknown>;
  toolResponse: string;
  cwd: string;
  channel: string;
  threadKey: string;
}): Promise<void> => {
  try {
    const normalizedToolName = normalizeToolName(params.toolName);
    await runHooks(
      "PostToolUse",
      {
        tool_name: normalizedToolName,
        tool_input: params.toolInput,
        tool_response: params.toolResponse,
        cwd: params.cwd,
        channel: params.channel,
        threadKey: params.threadKey,
      },
      params.cwd,
      normalizedToolName, // QA 결함 "matcher" 수정 — settings.json matcher 정규식 매칭용.
    );
  } catch (err) {
    // runHooks 는 원래 never-throw 지만, 관찰 전용 경로라 이중 방어(원칙 3).
    console.error("[hook] PostToolUse 실행 중 예외(격리):", err);
  }
};

// ── Phase 1.1 (2026-07-24) — SubagentStop ───────────────────────────────────
// 지점: `src/core/worker-jobs.ts` `markDone`/`markFailed`(kind==='agent' 잡만).
// 서브에이전트(spawn_agent, claude 네이티브 Task 포함) 완료 시 daemon 이 강제 호출.
// 매니저(kind==='worker', run_in_background)는 Claude Code 시맨틱상 SubagentStop 대상이
// 아니라(SubagentStop = Task *서브에이전트* 종료 전용, 매니저는 별개 개념) 제외.

/**
 * SubagentStop 훅 — 서브에이전트(kind:'agent' 매니저 잡) 완료(done/failed) 시 daemon 이
 * 호출(관찰 전용, Claude Code 표준 SubagentStop 시맨틱 답습). PreToolUse/PostToolUse 와
 * 마찬가지로 `runHooks("SubagentStop", ...)` 를 재사용(새 실행 경로 0). 이미 종료된
 * 잡에 대한 통지라 block/additionalContext 는 의미가 없어 전부 버린다(반환 void) —
 * PostToolUse 와 동형(계약 §0 관찰형 이벤트 패턴).
 *
 * 호출자(`worker-jobs.ts`)가 동기 함수(markDone/markFailed) 안에서 fire-and-forget
 * (`void runSubagentStopHooks(...)`)으로 부르므로, 내부에서 예외를 이중 격리해
 * 훅 실행이 절대 잡 완료 마킹 경로를 지연·실패시키지 않는다(원칙 3).
 */
export const runSubagentStopHooks = async (params: {
  /** 완료된 잡 id (worker-jobs 의 jobId). */
  jobId: string;
  /** 서브에이전트 정의 이름(agent.md 의 name). */
  agentName?: string;
  /** 잡을 띄운 *원* 대화 thread (부모 threadKey — 실행 thread `agent:<jobId>` 가 아님). */
  threadKey: string;
  /** 잡이 실행된 cwd. 미지정 시 process.cwd() 폴백(호출자가 항상 채우는 게 원칙). */
  cwd?: string;
  channel: string;
  status: "done" | "failed";
  /** 결과(done) 또는 에러(failed) 요약 — stdin JSON 의 `summary` 필드. 길이 컷은 호출자 몫. */
  summary: string;
}): Promise<void> => {
  try {
    const cwd = params.cwd ?? process.cwd();
    await runHooks(
      "SubagentStop",
      {
        job_id: params.jobId,
        agent_name: params.agentName,
        threadKey: params.threadKey,
        cwd,
        channel: params.channel,
        status: params.status,
        summary: params.summary,
      },
      cwd,
    );
  } catch (err) {
    // runHooks 는 never-throw 지만, 완료-마킹 경로 안에서 fire-and-forget 되므로
    // 이중 방어(PostToolUse 패턴 동형, 원칙 3).
    console.error("[hook] SubagentStop 실행 중 예외(격리):", err);
  }
};
