/**
 * 회귀: **수정이 낸 2차 결함** (2026-07-31, 검토가 전부 재현).
 *
 * 오늘 P0 을 고치면서 새로 5건을 깨뜨렸다. 넷은 같은 병이다 — **판정을 이름 목록으로 쓰거나,
 * 가드를 한 갈래에만 달았다.** 고친 뒤 각각 그물을 건다.
 *
 *  ①**부팅 크래시 루프.** `dispatch` 가 미배달에 throw 하게 바꿨는데, `!say` 직송 경로엔
 *   catch 가 없고 호출부가 `void` 라 → unhandledRejection → crash-fast → respawn → 재발.
 *   하필 라이브에 `trigger_type=reboot` + `!say` 스케줄이 있어 **부팅마다** 터진다.
 *   게다가 `recordFiring` 이 아예 안 불려 **DB 에 실패 기록조차 안 남았다** — 그 수정이
 *   노린 것의 정반대.
 *
 *  ②**읽기 전용 도구가 폴백을 잃었다.** 부작용 판정이 무해 도구 **7개 열거**였는데 실제
 *   등록 도구 중 읽기 전용인데 목록 밖인 게 **12개**였다(`read_memory`·`list_*`·`find_*`…).
 *   종전엔 무해했다(어차피 throw → 폴백). 가드를 `if (sideEffectExecuted)` 로 뒤집으면서
 *   **오분류의 대가가 "폴백 상실"로 바뀌었다** — 메모리를 한 번 읽은 턴은 502 에서
 *   claude 안전망 없이 죽는다.
 *
 *  ③**취소가 삼켜졌다.** 내가 단 주석이 "취소류는 위에서 단락되니 여기 안 온다" 고 단언
 *   했는데 **거짓**이었다(단락되는 건 TurnTimeoutError 하나). 결과: `/stop` 후 가짜 에러
 *   답장 + 취소된 턴이 **성공으로** 적재, **매니저 타임아웃이 "완료" 로 보고**.
 *
 *  ④**`[fatal]` 을 `/logs` 가 버렸다.** 같은 날 `logFatal` 이 새 레벨을 만들었는데
 *   `LOG_LINE_PREFIX` 가 레벨을 **열거**해서 크래시 원인 줄이 통째로 접혔다 —
 *   두 수정이 서로를 무력화했고, `logFatal` 의 존재 이유가 정확히 안 닫혔다.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";
import { sourceHas } from "./_wiring.js";

const CODEX = "../../core/llm-runtime/adapters/openai-codex-oauth.ts";

export const check: RegressionCheck = {
  name: "fix-fallout",
  guards:
    "P0 수정이 낸 2차 결함 — 부팅 크래시 루프, 읽기전용 도구 폴백 상실, 취소 삼킴, /logs 가 [fatal] 을 버림",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];

    // ★① 부팅 크래시 루프(직송 경로 catch 누락)는 **동작 검사로 이관**했다 —
    //  `silent-loss` 가 실제로 `runScheduleFiring` 을 전달 실패로 돌려, reject 가 새지
    //  않고 ok:false 로 기록되는지 본다. 여기 있던 정규식은 catch 블록의 **모양**만 봐서,
    //  에러 문자열 한 글자만 바뀌어도 빨간불이 되면서 정작 동작은 안 봤다.

    // ★② 부작용 판정이 **열거가 아니라 판정** — 읽기전용 12개가 옳게 분류돼야 한다.
    const criterion = await sourceHas(CODEX, [
      /if \(isSideEffectTool\(tc\.name\)\) sideEffectExecuted = true;/,
    ]);
    out.push(
      assert(
        "부작용 판정이 도구 실행 지점에 배선돼 있다",
        criterion.ok,
        criterion.ok ? "배선 확인" : `누락 ${criterion.missing.join(" ")}`,
      ),
    );

    // ★판정을 **프로덕션 함수로, 실제 등록 도구 전수에** 돌린다 (2026-07-31 3차 검토).
    //  종전엔 이 검사가 판정 로직을 **복사**해서 손으로 적은 25개에 돌렸다. 그래서
    //  ①프로덕션이 바뀌어도 사본은 안 바뀌고 ②목록에 없는 도구는 아예 안 보였다.
    //  실제로 `project_capabilities`(라이브 124회)·`project_list`·`maintenance_status`
    //  세 개가 그 목록 밖이라 오분류가 통째로 숨었다 — 25개 전부 정확이라고 초록이었다.
    //  이제 소스에서 도구를 긁어와 분류표와 대조한다. **새 도구가 표에 없으면 실패**한다
    //  — 조용히 빠지는 대신 요란하게 결정을 요구하는 것이 이 검사의 요점이다.
    const { isReadOnlyTool } = await import(
      "../../core/llm-runtime/adapters/openai-codex-oauth.js"
    );
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const registered = new Set<string>();
    // ★상수로 등록한 도구도 센다 (2026-11-01 — `notify_owner` 보류 해제 GPT 검토). 리터럴만 긁으면 `tool(NOTIFY_OWNER_TOOL, …)`·
    //  `DAEMON_SUBAGENT_TOOL`·`DAEMON_TODO_TOOL`·`TOOL_RECALL_NAME` 등록이 통째로 이 검사 밖이었다(«등록 이름이 곧 정의점» 관례가 오히려 숨겼다).
    //  이름은 `export const 상수 = "이름"` 정의에서 푼다 — 못 풀거나 값이 둘이면 실패(조용히 빠지지 않게).
    const toolRefs = new Map<string, string>();
    const consts = new Map<string, Set<string>>();
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          // ★**basename 으로 거른다** — 종전엔 전체 경로에 `/node_modules|dist/` 를 대서,
          //  레포가 이름에 `dist` 가 든 디렉터리 아래 있으면(예: 릴리스 §7 이 쓰던
          //  `/tmp/tiguclaw-dist-check.XXXX`) **트리 전체가 스킵**돼 «소비처 0» 이라는
          //  거짓 빨강이 났다(2026-09-01 실측: 클린룸 2건 빨강, 경로만 바꾸니 초록).
          if (!/^(node_modules|dist)$/.test(e.name)) await walk(p);
          continue;
        }
        if (!e.name.endsWith(".ts")) continue;
        const src = await readFile(p, "utf8");
        for (const m of src.matchAll(/\btool\(\s*\n?\s*"([a-zA-Z][\w]*)"/g)) {
          registered.add(m[1]);
        }
        for (const m of src.matchAll(/\btool\(\s*(?:\/\/[^\n]*\n\s*)*([A-Z][A-Z0-9_]+)\s*,/g)) toolRefs.set(m[1], path.relative(repoRoot, p));
        for (const m of src.matchAll(/\bexport const ([A-Z][A-Z0-9_]+)\s*=\s*"([a-zA-Z][\w]*)"/g)) {
          consts.set(m[1], (consts.get(m[1]) ?? new Set()).add(m[2]));
        }
      }
    };
    await walk(path.join(repoRoot, "src/core"));
    await walk(path.join(repoRoot, "plugins"));
    // 상수 정의는 등록 자리 밖(`src/store/tool-recall.ts` 등)에도 산다 — 정의만 더 긁는다.
    for (const sub of ["src/store", "src/channels", "src/auth"]) {
      const scan = async (dir: string): Promise<void> => {
        for (const e of await readdir(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) { await scan(p); continue; }
          if (!e.name.endsWith(".ts")) continue;
          for (const m of (await readFile(p, "utf8")).matchAll(/\bexport const ([A-Z][A-Z0-9_]+)\s*=\s*"([a-zA-Z][\w]*)"/g)) {
            consts.set(m[1], (consts.get(m[1]) ?? new Set()).add(m[2]));
          }
        }
      };
      await scan(path.join(repoRoot, sub));
    }
    const unresolvedRefs: string[] = [];
    const resolvedRefs: string[] = [];
    for (const [ident, file] of toolRefs) {
      const vs = consts.get(ident);
      if (vs === undefined || vs.size !== 1) { unresolvedRefs.push(`${ident}(${file}${vs === undefined ? "" : `: ${[...vs].join("|")}`})`); continue; }
      const name = [...vs][0]!;
      registered.add(name);
      resolvedRefs.push(`${ident}=${name}`);
    }
    out.push(
      assert(
        "★상수로 등록한 도구도 이름을 풀어 센다 — 못 풀거나 값이 둘인 상수 0 · (양성) request_owner_intervention·spawn_agent 를 상수에서 풀었다",
        unresolvedRefs.length === 0 && resolvedRefs.includes("NOTIFY_OWNER_TOOL=request_owner_intervention") && resolvedRefs.includes("DAEMON_SUBAGENT_TOOL=spawn_agent"),
        unresolvedRefs.length === 0 ? `풀었음 ${resolvedRefs.join(" ")}` : `못 풂 ${unresolvedRefs.join(" ")}`,
      ),
    );

    /** 읽기 전용 = 폴백이 다시 실행해도 무해한 것. 그 밖은 전부 부작용(보수적). */
    const EXPECT_READ_ONLY = new Set([
      "Glob", "Grep", "Read", "WebFetch", "WebSearch",
      "find_agents", "find_capabilities", "find_skills",
      "list_all_workers", "list_commands", "list_endpoints", "list_installed_plugins",
      "list_mcp_servers", "list_memories", "list_schedules", "list_watches", "list_workers",
      "maintenance_status", "project_capabilities", "project_list",
      "read_memory", "search_memory",
      // ★`read_worker_result` — **읽기전용이 맞다** (2026-09-14). 끝난 잡의 `job.result` 를
      //  구간별로 읽기만 한다: 합류 선점 없음 · 턴 막지 않음 · 결과 수신함 미소비 · 자식
      //  재실행 없음. `wait_for_worker`(부작용)와 **일부러 나눈** 도구라 폴백이 되불러도 무해.
      "read_worker_result",
      // 지난 대화 조회 — 순수 읽기(2026-08-25).
      "search_conversations", "list_conversations",
      // 이 대화의 앞선 도구 결과 다시 읽기 — 순수 읽기(2026-09-30). 기록을 찾고 읽을 뿐 원래 도구를 다시 실행하지 않는다.
      "read_past_tool_result",
      // 부작용이 있으나 재실행이 무해(멱등·표시 전용).
      "reply_to_current_message", "update_todos",
      // 세션 목록 조회 — 순수 읽기.
      "list_sessions",
      // 화면 관측 — 보기만 한다(클릭·입력 없음). 프레임 파일을 쓰지만 그건 우리 기록이고
      // 되불러도 무해하다. 조작은 **별도 이름**(`do`)이라 여기 자동으로 안 딸려온다.
      "look",
    ]);
    const EXPECT_SIDE_EFFECT = new Set([
      // ★`do` — 클릭·글자·키를 **실제로 낸다.** 되돌릴 수 없으므로 폴백이 되부르면 안 된다.
      "do",
      "Bash", "Edit", "KillShell", "Write",
      // ★BashOutput 은 읽기처럼 보이지만 **증분 커서를 전진**시킨다 — 폴백이 다시 부르면
      //  이미 소비한 출력이 사라진다. 멱등이 아니므로 부작용으로 둔다.
      "BashOutput",
      // 사용자에게 선택지를 다시 띄운다 — 표시 중복.
      "prompt_options",
      // ★소환자에게 알림을 배달한다(합성 턴·지시 채널·대기 깨움) — 되부르면 알림이 두 번 간다(중복 방지는 같은 글만). 2026-11-01 보류 해제 때 기재.
      "request_owner_intervention",
      // ★보고 표시(2026-11-01, 작업자 알림 턴 전용) — 클로저 플래그 하나라 재실행 자체는 무해하지만, **분류를 바꾸지 않는다**(지금 판정 기재).
      //  «재실행 무해» 로 옮기는 것은 재실행 안전 정책 변경이라 별도 승인 사안이다(notify-owner-report-contract §8 D8). 부작용이면 표시 뒤 폴백이 막혀
      //  실패가 그대로 전달된다 — 안전 쪽이다.
      "report_to_user",
      // ★`archive_memory` 는 **되돌릴 수 있지만 부작용**이다 — 인덱스에서 내려가므로
      //  폴백이 다시 부르면 «이미 내린 것» 위에 또 실행된다(멱등이긴 하나 상태를 바꾼다).
      //  되돌릴 수 있다는 건 승인 문턱을 낮출 뿐, 읽기전용으로 분류할 근거가 아니다.
      "archive_memory",
      "add_mcp_server", "add_memory", "add_schedule", "add_watch",
      // 이 대화(세션)에 프로젝트 연결·해제 — 세션 설정을 바꾼다(2026-10-08).
      "link_project", "unlink_project",
      "cancel_worker", "delete_command", "delete_endpoint", "delete_memory",
      "delete_schedule", "delete_watch", "invoke_skill",
      // ★지금 실행 — 루틴을 실제로 돌리고 결과를 목적지로 보낸다. 폴백이 되부르면 리포트가 두 번 간다.
      "run_schedule",
      "project_forget", "project_register", "project_update",
      "register_command", "register_endpoint", "remove_mcp_server", "login_mcp_server",
      "run_in_background", "send_file", "spawn_agent", "steer_worker",
      "update_memory", "update_schedule", "update_self",
      // 감시 이력 정책 변경 — 상태를 바꾼다(2026-10-19).
      "update_watch",
      // 세션 이름 변경 — 되돌릴 수 있지만 상태를 바꾼다(읽기전용 폴백 대상 아님).
      "rename_session",
      // 세션 보관 — 되돌릴 수 있지만(restore) 목록에서 치우고 **대화방 바인딩을 푼다**.
      // 재실행이 무해해 보여도(멱등) 폴백이 되부르는 상황은 앞 시도가 어디까지 갔는지
      // 모르는 때다. 상태를 바꾸는 것은 부작용으로 둔다(보수적 기본).
      "archive_session",
      // 다른 대화에 메시지 전달 — 받은 대화가 실제로 처리한다. 다시 돌리면 두 번 전달된다(2026-12-26).
      "send_session_message",
      // 추론 강도 설정 — settings.json 을 쓴다. 같은 값으로 다시 부르면 결과는 같지만
      // (멱등), 폴백이 되부르는 상황은 보통 **앞 시도가 어디까지 갔는지 모르는** 때다.
      // 설정 파일 쓰기를 재실행 무해로 분류할 이유가 없다(보수적 기본).
      "set_model_reasoning",
      // 모델 프로필 조회·지정(2026-12-03) — 인자 없이는 조회지만 같은 도구가 대화 선택(DB)·기본 프로필·풀 항목(settings.json)을 쓴다.
      //  `set_appearance` 와 같은 이유로 부작용이다(앞 시도가 어디까지 갔는지 모르는 재실행을 막는 보수적 기본).
      "model_profile",
      // 확정 지침 올리기·내리기(2026-10-13) — `SELF_GROWTH.md` 를 쓴다. 같은 key 덮어쓰기라 멱등이지만
      //  위와 같은 이유(앞 시도가 어디까지 갔는지 모름)로 부작용이다.
      "confirm_feedback",
      // 화면 설정(테마·탭 제목) — 같은 이유로 부작용이다(settings.json 쓰기). 인자를 비우면
      // 조회지만 **분류는 도구 단위**라, 쓰는 갈래가 있으면 부작용으로 둔다(보수적 기본).
      "set_appearance",
      // 홈 위젯 배치 — `set_appearance` 과 **똑같은 모양**이다. `widgets` 를 비우면 조회지만
      // 분류는 도구 단위이고, 쓰는 갈래가 settings.json 을 건드리므로 부작용으로 둔다.
      "configure_home",
      // 날씨 조회 — **읽기처럼 보이지만 부작용이다** (2026-08-28, 위젯 플랫폼 증분 2).
      //  외부에서 값을 읽어오기만 하는 게 아니라 **대화에 카드를 발행한다**. 폴백이 되부르면
      //  같은 카드가 두 장 뜨고 남의 API 도 두 번 부른다. 이름(`_lookup`)이 읽기처럼 읽히는
      //  것이 함정이라 여기에 근거를 남긴다 — 분류는 **이름이 아니라 하는 일**로 한다.
      "weather_lookup",
      // 지도 조회 — `weather_lookup` 과 **같은 이유**로 부작용이다(카드를 발행한다).
      //  타일은 서버가 TTL 로 캐시하지만, 그건 남의 API 호출을 줄일 뿐 **카드 중복**을
      //  막지 못한다 — 분류의 근거는 캐시가 아니라 *"다시 불러도 무해한가"* 다.
      "map_lookup",
      // ★`wait_for_worker` — 읽기처럼 보이지만 **부작용**이다 (2026-09-03).
      //  처음엔 읽기전용으로 뒀다가 프로덕션 판정과 어긋나 걸렸고, 다시 보니 **이 파일이
      //  이미 정한 규칙**에 내가 어긋난 것이었다: *"상태를 바꾸는 것은 부작용으로 둔다
      //  (보수적 기본)"*. 둘을 바꾼다 — ①**합류를 선점**해 그 잡의 결과를 «누가 받나» 를
      //  바꾸고(재주입 생략) ②**턴을 막는다**. 폴백이 되부르면 상한만큼 또 기다린다.
      //  `weather_lookup` 과 같은 함정이다 — 분류는 **이름이 아니라 하는 일**로 한다.
      "wait_for_worker",
      // ★★**조작 도구 넷** (2026-09-17). 이 표에서 가장 명백한 부작용이다 — 다른 것들은
      //  «되돌릴 수 있지만 상태를 바꾼다» 라서 보수적으로 분류한 것인데, 이쪽은 **되돌릴
      //  수단 자체가 없다.** 클릭은 취소가 없고, 폴백이 되부르면 **두 번 눌린다.**
      //  ★그리고 재실행이 특히 나쁘다: 앞 시도가 어디까지 갔는지 모르는 상태에서 되부르면
      //   화면이 이미 바뀌어 있어 **다른 것을 누른다**(그래서 플러그인 자신도 «불확실하면
      //   재시도 말고 재관측» 으로 정했다 — 설계 §14-2).
      // ★★도구 다섯(`click`·`type_text`·`key`·`scroll`·`drag`)은 2026-09-19 에 `do` 의
      //  **step 원소로 녹아 없어졌다.** 없는 이름을 표에 두면 «분류돼 있다» 는 착시만 남고,
      //  그 착시가 다음 사람에게 «이 표는 최신이다» 로 읽힌다.
      //  ★드래그가 이 중에서도 특히 나빴다는 것(되부르면 창이 두 번 옮겨진다)은 이제
      //   `do` 가 통째로 진다 — 그래서 `do` 하나로 충분하다.
    ]);

    const unclassified = [...registered].filter(
      (n) => !EXPECT_READ_ONLY.has(n) && !EXPECT_SIDE_EFFECT.has(n),
    );
    out.push(
      assert(
        "★등록된 도구가 전부 분류표에 있다(새 도구가 조용히 빠지지 않는다)",
        unclassified.length === 0,
        unclassified.length === 0
          ? `등록 ${registered.size}개 전부 분류됨`
          : `★분류표에 없는 도구 ${unclassified.length}개: ${unclassified.join(" ")} — 읽기전용/부작용을 결정해 표에 넣어라`,
      ),
    );
    const wrong = [...registered]
      .map((n) => {
        const ro = isReadOnlyTool(n);
        if (EXPECT_READ_ONLY.has(n) && !ro) return `읽기전용→부작용:${n}(폴백 상실)`;
        if (EXPECT_SIDE_EFFECT.has(n) && ro) return `부작용→읽기전용:${n}(중복 실행)`;
        return "";
      })
      .filter((s) => s !== "");
    out.push(
      assert(
        `★등록 도구 ${registered.size}개가 프로덕션 판정으로 옳게 갈린다`,
        wrong.length === 0,
        wrong.length === 0
          ? `읽기전용 ${[...registered].filter(isReadOnlyTool).length} / 부작용 ${[...registered].filter((n) => !isReadOnlyTool(n)).length}`
          : wrong.join(" "),
      ),
    );
    // 모르는 도구는 안전한 쪽(부작용) — 외부 플러그인·신규 능력이 조용히 무해로 새지 않는다.
    out.push(
      assert(
        "미지의 도구는 부작용으로 간주한다(보수적 기본값)",
        !isReadOnlyTool("unknown_future_tool") && !isReadOnlyTool("frobnicate"),
        "미지 2종 → 부작용",
      ),
    );
    // ★접미 규약의 안전 가드 — 지금 레지스트리엔 이 형상이 **없어서** 위 전수 대조로는
    //  이 가드가 지워져도 초록이다(실측: 변이 M2 가 통과했다). 합성 이름으로 직접 건다.
    //  방향이 중요하다: 읽기전용을 부작용으로 오판하면 폴백을 잃을 뿐이지만, 그 반대는
    //  폴백이 **부작용을 중복 실행**한다. 비싼 쪽을 막는 가드다.
    const hazards = ["update_status", "delete_list", "set_info", "remove_capabilities"];
    const leaked = hazards.filter((n) => isReadOnlyTool(n));
    out.push(
      assert(
        "★변형 동사로 시작하면 읽기 접미사여도 부작용이다(중복 실행 차단)",
        leaked.length === 0,
        leaked.length === 0
          ? `위험 형상 ${hazards.length}종 전부 부작용 · 대조군 project_status=${isReadOnlyTool("project_status") ? "읽기전용(정상)" : "부작용(과잉)"}`
          : `★읽기전용으로 샘: ${leaked.join(" ")}`,
      ),
    );

    // ★③ 취소는 부작용과 무관하게 rethrow — **동작으로** 본다.
    //  (2026-07-31: 여기 있던 정규식은 "동일성 판정 코드가 소스에 있다" 만 봤다. 그 코드는
    //   멀쩡히 있는 채로 상류(`:1557`)가 IdleTimeoutError 를 던져 판정을 비껴갔고, 정규식은
    //   그대로 통과시켰다. 코드의 존재가 아니라 취소가 실제로 올라오는지를 본다.)
    const child = path.join(path.dirname(fileURLToPath(import.meta.url)), "_codex-cancel-child.ts");
    // ★시한을 넘기면 **자식을 죽인다** — `spawnWithin` 이 spawn 과 시한을 함께 소유한다
    //  (2026-09-20). 종전엔 여기서 spawn 하고 아래에서 `within` 으로 감쌌는데, 시한을
    //  넘기면 자식이 **살아남아** 러너 홈을 붙들었다(맥에선 안 보이는 축이다).
    const drive = async (mode: "read" | "stall"): Promise<string> => {
      const r = await spawnWithin(60_000, `취소 e2e(${mode})`, ["--import", "tsx", child, mode], {
        stdio: ["ignore", "pipe", "ignore"],
        env: process.env,
      });
      return r.timedOut ? "" : r.out;
    };
    const parse = (raw: string): { outcome?: string; identical?: boolean; name?: string } => {
      const line = raw.trim().split("\n").filter((l) => l.startsWith("{")).pop() ?? "";
      try {
        return JSON.parse(line) as { outcome?: string; identical?: boolean; name?: string };
      } catch {
        return {};
      }
    };
    // 대조군 먼저 — 이 경로는 원래도 전파됐다. 여기가 빨간불이면 하네스가 고장난 것이지
    //  회귀가 아니다(둘을 구분 못 하면 검사가 거짓말을 한다).
    const readRaw = await drive("read");
    const readJ = parse(readRaw);
    out.push(
      assert(
        "대조군 — SSE 읽는 중 취소는 그대로 올라온다",
        readJ.outcome === "threw" && readJ.identical === true,
        `outcome=${String(readJ.outcome)} 동일성=${String(readJ.identical)} name=${String(readJ.name)}`,
      ),
    );
    const stallRaw = await drive("stall");
    const stallJ = parse(stallRaw);
    out.push(
      assert(
        "★스톨 백오프 중 취소도 삼키지 않는다(매니저 타임아웃이 '완료' 로 보고되던 것)",
        stallJ.outcome === "threw" && stallJ.identical === true,
        stallJ.outcome === "returned"
          ? "★정상 반환 = 취소가 삼켜졌다(가짜 답장 + 성공 적재)"
          : `outcome=${String(stallJ.outcome)} 동일성=${String(stallJ.identical)} name=${String(stallJ.name)}`,
      ),
    );

    // ★④ /logs 가 레벨을 열거하지 않는다 — 새 레벨이 생겨도 따라온다.
    const { sanitizeLogTail } = await import("../../core/log-sanitize.js");
    const r = sanitizeLogTail([
      "[2026-07-31 18:00:00] [log] 정상",
      "[2026-07-31 18:00:01] [fatal] daemon: uncaughtException — crash-fast",
      "[2026-07-31 18:00:02] [trace] 미래에 생길 레벨",
    ]);
    const joined = r.out.join("\n");
    out.push(
      assert(
        "★[fatal]·미지 레벨도 /logs 를 통과한다(크래시 원인이 보인다)",
        joined.includes("uncaughtException") && joined.includes("미래에 생길 레벨"),
        `dropped=${r.dropped} out=${r.out.length}줄`,
      ),
    );
    return out;
  },
};
