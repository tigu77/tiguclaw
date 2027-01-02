/**
 * 회귀: SDK 빌트인을 우리 것으로 **일원화한 축들**이 한 쌍(막기+주기)을 지킨다.
 *
 * 현재 대상: **할일**(2026-08-14) · **스킬**(2026-08-15). 기준은 아키텍처 §9.
 *
 * 배경: `update_todos` 는 codex·openai 에만 등록돼 있었고 claude 는 SDK 빌트인을 썼다.
 * 그래서 같은 기능인데 **할일 카드가 claude 에서만 안 떴다**(원칙 #2 위반). 그리고
 * claude 의 빌트인은 우리가 추적하던 이름(`TodoWrite`)이 아니라 `TaskCreate/TaskUpdate`
 * 로 옮겨가 있었다 — 실사용 1,304건 중 `TodoWrite` 0건, 그 사실을 **아무도 몰랐다**.
 *
 * ★대체는 손해가 아니었다(A/B 실측, 같은 6단계 과제):
 *    SDK   `TaskCreate×6 + TaskUpdate×12` = 18 호출
 *    우리  `update_todos×6`               =  6 호출   (소요 54초 동일 · 산출 동일)
 *  SDK 는 항목별이라 "이전 완료 + 다음 시작" 에 2번이 들고, 우리는 배열 통째라 한 번에 둘 다.
 *
 * ★이 검사가 지키는 것 셋:
 *  ① 빌트인을 막았으면 **대체를 준다** — 한쪽만 하면 능력이 준다(원칙 1 슈퍼셋 위반).
 *  ② 이름은 **정의점 하나**에서 온다 — 어댑터가 다시 적으면 드리프트한다.
 *  ③ 상류 개명 감지 — ★**약한 검사**다(2026-08-14 정정, 등급을 정직하게 적는다).
 *    `sdk-tools.d.ts` 의 `<이름>Input` 은 **스키마 이름이지 도구 이름이 아니다**:
 *    `FileReadInput`→emit `Read` · `TaskOutputInput`→emit `BashOutput`. 우리가 막는
 *    이름 중 `TodoWrite`·`TaskCreate` 는 우연히 일치해 이 대조가 먹지만, **일반 규칙이
 *    아니다.** 그래서 "있으면 통과" 로만 쓰고 없을 때는 사람이 보라고만 말한다.
 *    ★진짜 개명 감지는 **우리 DB**(`llm.activity` 의 실제 emit 이름)로 해야 한다 —
 *    라이브 데이터가 필요해 회귀로는 못 만들고 자가 관측 쪽 일이다(백로그).
 */
import { readFile } from "node:fs/promises";
import { createTodoMcpServer, SDK_TODO_TOOL_NAMES } from "../../core/llm-runtime/capabilities/todo-mcp.js";
import { SDK_SKILL_TOOL_NAMES } from "../../core/llm-runtime/capabilities/skill-registry.js";
import { createMemoryMcpServer } from "../../core/memory-mcp.js";
import { adaptClaudeMcpServer } from "../../core/llm-runtime/adapters/_mcp-bridge.js";
import { applyToolLoadPolicy } from "../../core/llm-runtime/tool-load-policy.js";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const run = async (): Promise<Assertion[]> => {
  const out: Assertion[] = [];
  const claude = await readFile(
    new URL("../../core/llm-runtime/adapters/claude-agent-sdk.ts", import.meta.url),
    "utf8",
  );

  // ── ① 막았으면 준다 — 한 쌍이어야 한다 ─────────────────────────────────────
  const blocks = /\.\.\.SDK_TODO_TOOL_NAMES,/.test(claude);
  const gives = /todo: createTodoMcpServer\(input\.threadKey\),/.test(claude);
  out.push(
    assert(
      "★SDK 할일 도구를 막고 **우리 것을 준다**(한쪽만 하면 능력이 준다)",
      blocks && gives,
      `차단=${blocks} 대체제공=${gives}`,
    ),
  );

  // ── ② 이름은 정의점에서 — 어댑터가 다시 적지 않는다 ────────────────────────
  const relisted = SDK_TODO_TOOL_NAMES.filter((n) => claude.includes(`"${n}"`));
  out.push(
    assert(
      "★어댑터가 도구 이름을 다시 적지 않는다(정의점 하나)",
      relisted.length === 0,
      relisted.length === 0 ? "재기재 0" : `재기재: ${relisted.join(",")}`,
    ),
  );

  // ── ③ ★상류 개명을 시끄럽게 — SDK 타입 파일과 대조 ─────────────────────────
  //  우리가 막는 이름이 SDK 정의에서 사라졌다면 둘 중 하나다: 그 도구가 없어졌거나,
  //  **개명됐거나**. 어느 쪽이든 사람이 봐야 한다 — 조용히 지나가면 그게 지난 두 번의 사고다.
  {
    const sdk = await readFile(
      new URL("../../../node_modules/@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts", import.meta.url),
      "utf8",
    ).catch(() => "");
    if (sdk === "") {
      out.push(
        assert(
          "(건너뜀) SDK 도구 정의 파일을 못 읽음 — 개명 감지 불가",
          true,
          "sdk-tools.d.ts 없음 — 설치 형태가 바뀌었는지 확인",
        ),
      );
    } else {
      const gone = SDK_TODO_TOOL_NAMES.filter((n) => !sdk.includes(`${n}Input`));
      out.push(
        assert(
          "(약한 검사) 우리가 막는 할일 도구 이름이 SDK 정의에 아직 있다",
          gone.length === 0,
          gone.length === 0
            ? `${SDK_TODO_TOOL_NAMES.length}종 확인`
            : `★SDK 에서 사라진 이름: ${gone.join(",")} — 개명됐다면 그 새 이름을 막아야 한다(안 그러면 두 도구가 공존해 계획이 갈린다)`,
        ),
      );
    }
  }

  // ── 우리 도구가 실제로 그 이름으로 뜬다(등록 계약) ─────────────────────────
  {
    const srv = await adaptClaudeMcpServer(createTodoMcpServer("t"), "todo");
    const names = ((await srv.listTools()) as Array<{ name: string }>).map((t) => t.name);
    out.push(
      assert(
        "우리 할일 도구 이름은 update_todos 하나다",
        names.length === 1 && names[0] === "update_todos",
        names.join(","),
      ),
    );
  }

  // ── ★세 어댑터가 실제로 받는 정의 — 같은 설명 · 첫 문장이 «언제 쓰나» · 억제 문구 유지 · claude 는 안 접힘 (2026-12-13) ──
  //  claude 는 `systemPrompt: custom` 이라 할 일 사용 안내가 이 설명뿐이다. codex·openai 는 같은 서버를 브리지로 받는다(아래 배선).
  //  ★문구가 있다는 것은 모델이 쓴다는 증명이 아니다 — 자발적 작성률은 실모델 실측 전까지 미확인.
  {
    const codex = await readFile(new URL("../../core/llm-runtime/adapters/openai-codex-oauth.ts", import.meta.url), "utf8");
    const openai = await readFile(new URL("../../core/llm-runtime/adapters/openai-agents-sdk.ts", import.meta.url), "utf8");
    const wired = /adaptClaudeMcpServer\(createTodoMcpServer\(input\.threadKey\), "todo"\)/.test(codex) &&
      /adaptClaudeMcpServer\(createTodoMcpServer\(input\.threadKey\), "todo"\)/.test(openai);
    const applied = applyToolLoadPolicy({ todo: createTodoMcpServer("t") });
    const reg = ((applied.todo as unknown as { instance: { _registeredTools: Record<string, { description?: string; _meta?: Record<string, unknown> }> } })
      .instance._registeredTools);
    const claudeDef = reg["update_todos"];
    const bridged = ((await (await adaptClaudeMcpServer(createTodoMcpServer("t"), "todo")).listTools()) as Array<{ name: string; description?: string }>)
      .find((t) => t.name === "update_todos");
    const d = claudeDef?.description ?? "";
    const first = d.split(". ")[0] ?? "";
    out.push(
      assert(
        "★update_todos 정의: claude(정책 적용 뒤 안 접힘)·codex/openai(브리지) 설명 동일 · 첫 문장 = 역할별 맡은 일이 여러 단계면 착수 때 그 범위의 계획(늘어나면 그때) · 첫 작업 호출과 묶음 · 짧은 조회/단일 수정 제외·검증 전 완료 금지·실제 병행만 유지 · 고정 횟수 안내 없음",
        wired && claudeDef?._meta?.["anthropic/alwaysLoad"] === true && bridged?.description === d &&
          /^맡은 일\(메인은 사용자 목표, 매니저·서브에이전트는 받은 임무\)이 여러 단계면 착수할 때, 하다가 늘어나면 그때 그 범위의 짧은 계획을 올리세요/.test(first) &&
          d.includes("가능하면 결과에 의존하지 않는 첫 작업 도구 호출과 같은 응답에 묶으세요") &&
          d.includes("일반 대화·짧은 조회·단일 수정에는 쓰지 마세요") &&
          d.includes("검증하기 전이면 완료로 표시하지 마세요") && d.includes("순차는 현재 단계만, 병행은 실제로 함께 하는 것만 표시하세요") && d.includes("매번 전체 목록을 보냅니다") && !/\d+\s*회마다/.test(d),
        { wired, alwaysLoad: claudeDef?._meta?.["anthropic/alwaysLoad"], same: bridged?.description === d, first },
      ),
    );
    // ★갱신 안내는 한 곳 — 단계·범위가 바뀌면 그 시점에 갱신(미루지 않음)·변화 없으면 반복 안 함, 착수 안내 바로 뒤 (2026-12-20)
    //  재개 시 대조·표시 경로 문장은 그대로. 흩어진 두 문구가 돌아오면(중복) 빨강.
    const upd = "단계나 승인된 작업 범위가 바뀌거나 위임한 일의 결과·실패를 받으면 끝날 때까지 미루지 말고 목록과 상태를 실제 진행에 맞추세요. 변화가 없으면 반복하지 마세요";
    const count = (s: string) => d.split(s).length - 1;
    const sentences = d.split(". ");
    out.push(
      assert(
        "★update_todos 갱신 안내: 범위 변경·위임 결과와 실패 포함·미루지 않음·반복 금지가 착수 안내 바로 뒤 한 곳 · «바뀌»/«반복하지» 각 1회 · 재개·압축 뒤 대조·표시 경로 유지",
        count(upd) === 1 && sentences[2]?.startsWith("단계나 승인된 작업 범위가 바뀌거나 위임한 일의 결과·실패를 받으면") === true &&
          count("바뀌") === 1 && count("반복하지") === 1 &&
          d.includes("재개·대화 압축 뒤에는 기존 결과와 실행 중인 작업을 확인하고, 계획이 있었거나 여러 단계가 남았으면 갱신하세요") &&
          d.includes("목록은 다음 모델 입력·사용자 카드에 보이며"),
        { upd: count(upd), third: sentences[2], 바뀌: count("바뀌"), 반복하지: count("반복하지") },
      ),
    );
    // ★위임한 일의 몫 — 부모는 결과 단위로만 적고, 위임한 것만으로 끝났다고 하지 않는다 (2026-12-31 정태님: 세 역할 모두 · 2027-01-02)
    const delegated = {
      결과단위: d.includes("위임한 일은 맡은 쪽의 세부 단계 말고 받을 결과 단위로 적고, 후속 처리도 목록에 두세요"),
      완료조건: d.includes("위임만 했거나 결과를 확인·검증하기 전이면 완료로 표시하지 마세요"),
      기록은별개: d.includes("파일에 남긴 작업 기록이 대신하지 않습니다"),
    };
    out.push(
      assert(
        "★update_todos 위임한 일: 결과 단위로만(세부 복사 금지) · 결과를 확인해야 완료 · 후속도 목록에 · 파일 기록은 계획을 대신하지 않음",
        delegated.결과단위 && delegated.완료조건 && delegated.기록은별개,
        delegated,
      ),
    );
    // ★진행 중의 뜻 — 실제 착수·위임/백그라운드 결과 대기 포함·예정/범위만으론 아님 (2026-12-20 보존 계약)
    //  «실제로 병행 수행하는 항목만» 만 남고 대기 문장이 빠지면 기다리는 동안 진행 중이 사라진다 — 문장별로 본다.
    const inProgress = {
      착수: d.includes("in_progress 는 실제로 착수해 수행 중이거나 "),
      대기: d.includes("위임·백그라운드 결과를 기다리는 항목만입니다"),
      예정금지: d.includes("(범위·예정만이면 제외)"),
    };
    out.push(
      assert(
        "★update_todos 진행 중의 뜻: 실제 착수해 수행 중 · 위임·백그라운드 결과 대기 포함 · 범위 포함·예정만으론 진행 중 금지",
        inProgress.착수 && inProgress.대기 && inProgress.예정금지,
        inProgress,
      ),
    );
    // ★대화 조회 도구의 안전 지침과 전문으로 가는 길 (2027-01-02) — 정의를 줄이다 빠지면 빨강. 번호 목록으로 가는 길은 `chat-recall-reads-to-the-end` 가 본다.
    const memory = (await (await adaptClaudeMcpServer(createMemoryMcpServer(), "memory")).listTools()) as Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, { description?: string }> } }>;
    const search = memory.find((t) => t.name === "search_conversations");
    const recall = {
      기간회상: memory.find((t) => t.name === "list_conversations")?.description?.includes("처럼 키워드 없는 회상에 씁니다") === true,
      이도구로: search?.description?.includes("이 인스턴스의 지난 대화는 파일 검색·DB 직접 조회 대신 이 도구로 찾으세요") === true,
      범위밖: search?.description?.includes("사용자가 요청한 장애 진단·다른 인스턴스 조사처럼 이 도구가 다루지 못하는 일은 승인된 대상·범위 안에서 그 API·로그·필요한 DB 를 읽기 전용으로 확인합니다. 그렇다고 접근이 넓어지지 않고(자격 증명·경로 확인 규칙은 그대로), 승인된 조회를 다시 묻지도 않습니다") === true,
      전문: search?.description?.includes("`threadKey` 와 `id` 를 주면 그 메시지 전문을 읽습니다(길면 `offset`)") === true,
      번호출처: search?.inputSchema?.properties?.id?.description === "답글 인용의 #번호 또는 list_conversations 가 준 id." && search.inputSchema.properties.offset?.description === "앞 응답의 nextOffset.",
    };
    out.push(assert("★search_conversations: 지난 대화는 이 도구로 · 범위 밖 조회는 승인 범위·읽기 전용·접근 안 넓어짐 · 전문 읽기와 번호·이어 읽을 위치의 출처 · 키워드 없는 회상은 list_conversations", Object.values(recall).every(Boolean), recall));
    // ★정의가 늘면 그 글자만큼 이력 자리가 준다 (2027-01-02) — 1·2단계에서 573자가 늘자 모델을 바꾼 첫 입력의 정정이 486건 중 14건 새로 빠졌다.
    //  상한은 v0.96.0(a94c59fb)에서 같은 방법으로 잰 값이다. 올리려면 전환 비교(docs/decisions/2027-01-02-v097-history-room-first-comparison.md §12~13)를 다시 한다.
    const todoTools = (await (await adaptClaudeMcpServer(createTodoMcpServer("t"), "todo")).listTools()) as Array<{ name: string }>;
    const size = [...memory.filter((t) => t.name === "search_conversations" || t.name === "list_conversations"), ...todoTools].map((t) => JSON.stringify(t).length);
    out.push(assert("★대화 조회 두 도구와 update_todos 의 정의를 합친 글자가 v0.96.0 을 넘지 않는다", size.length === 3 && size.reduce((a, b) => a + b, 0) <= 2741, size));
  }

  // ── ★스킬도 같은 규칙 — 막았으면 줬는가 (2026-08-15) ──────────────────────
  //  SDK `Skill` 은 `.claude/skills`+번들을 보는데, tiguclaw 의 스킬 범위는 **의도적으로**
  //  Claude 영역을 포함하지 않는다(가져오려면 `claude-wrapper-sync` 로 래핑 = 맥락 이전).
  //  열어두면 claude 만 그 경계를 우회하고(실측 6건 중 5건) 통계에서도 빠진다.
  //  ★막기와 주기는 한 쌍 — `invoke_skill` 은 **lean 이 아닌 일반 경로**에 등록돼야 한다.
  {
    const blocksSkill = /\.\.\.SDK_SKILL_TOOL_NAMES,/.test(claude);
    // ⑥: 스킬 서버 cwd 는 `skillScope.cwd` 로 올 수 있다 — 그때는 그 scope 가 `cwd` 로 만들어졌는지까지 본다.
    const givesSkill =
      /skills: createSkillInvokeMcpServer\(cwd, \{/.test(claude) ||
      (/const skillScope = \{ cwd, turn: turnKind \};/.test(claude) && /skills: createSkillInvokeMcpServer\(skillScope\.cwd, \{/.test(claude));
    out.push(
      assert(
        "★SDK Skill 을 막고 invoke_skill 을 준다(경계 복원 + 대체 제공)",
        blocksSkill && givesSkill,
        `차단=${blocksSkill} 대체제공=${givesSkill}`,
      ),
    );
    const relistedSkill = SDK_SKILL_TOOL_NAMES.filter((n) => claude.includes(`"${n}"`));
    out.push(
      assert(
        "스킬 도구 이름도 정의점에서만 온다",
        relistedSkill.length === 0,
        relistedSkill.length === 0 ? "재기재 0" : `재기재: ${relistedSkill.join(",")}`,
      ),
    );
  }

  return out;
};

export const check: RegressionCheck = {
  name: "sdk-tool-unified",
  guards:
    "할일·스킬이 claude 에서만 SDK 빌트인이라 카드가 안 뜨고 통계에서 빠지던 것 + 막기와 주기가 한 쌍이 아니면 능력이 조용히 주는 것",
  run,
};
