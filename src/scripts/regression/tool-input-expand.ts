/**
 * 회귀: **도구 입력을 출력과 따로 펼치고 복사한다 — 비밀값은 자르기 전에 가린다** (2026-12-30, 설계 `docs/decisions/2026-12-30-tool-input-expand.md`).
 *
 * 지키는 것: ①저장·전송이 전부터 가리던 값(`redactSecrets`)을 자르기보다 먼저 가린다(잘린 조각도 안 남는다) ②상한·생략 안내·저장 가능한 크기 ③저장 → 이력·작업 단건에는 통과, 전체 활동엔 안 실림
 *  ④세 화면에서 입력·출력이 따로 열리고, 복사는 접지 않는다 ⑤늦은 출력·옛 턴의 끝·복원 중 끝이 제 줄에만 붙는다 ⑥어댑터가 가린 사본만 싣고 원문을 실행하며, 실시간·저장·이력의 입력이 같다.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildActivityDetail, buildActivityDetailFromJson } from "../../core/llm-runtime/adapters/_activity-detail.js";
import { buildActivityDiff, buildActivityFile } from "../../core/llm-runtime/adapters/_activity-diff.js";
import { buildActivityInput, buildActivityInputFromJson, INPUT_MAX_CHARS } from "../../core/llm-runtime/adapters/_activity-input.js";
import { buildActivityOutput } from "../../core/llm-runtime/adapters/_activity-output.js";
import { MAX_PAYLOAD_CHARS } from "../../core/event-persist.js";
import { redactSecrets, redactSecretsDeep } from "../../core/outbound-sanitize.js";
import { insertEvent } from "../../store/events.js";
import { initStore } from "../../store/sessions.js";
import { bgPanelHtml } from "./_bg-panel-fixture.js";
import { assert, assertIsolated, i18nForContext, loadPluginModule, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";
import { bootDashboard, dispatch, jsonResponse, makeClock, makeEvent } from "./_mini-dom.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const J = (v: unknown): string => JSON.stringify(v);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 합성 값 — 어느 6글자 조각이 남아도 샌 것이다. */
const leaks = (hay: unknown, secret: string): string | null => {
  const s = typeof hay === "string" ? hay : (J(hay) ?? "");
  for (let i = 0; i + 6 <= secret.length; i++) if (s.includes(secret.slice(i, i + 6))) return secret.slice(i, i + 6);
  return null;
};

const builders = (out: Assertion[]): void => {
  const KEY = "REGR_TOOL_INPUT_TOKEN";
  const ENV = "Zq7RkWv2Xn9BtLm4";
  const S = "Jw3HsYc8Pd6GfQa5Vb2NkTx9Rm4LzUe7";
  const saved = process.env[KEY];
  process.env[KEY] = ENV;
  // 저장·전송이 정식 v0.95.0 부터 가리던 것 전부 — 이 데몬의 비밀 env 값과 토큰 모양. 입력은 같은 함수를 자르기 **전에** 부른다.
  const kept: [string, string][] = [[ENV, ENV], [`sk-ant-${S}`, S], [`sk-proj-${S}`, S], [`eyJ${S}.${S}.${S}`, S], [`123456789:${S}`, S], [`Authorization: Bearer ${S}`, S]];
  try {
    // ① 모든 절단 위치 — 상한 앞뒤로 비밀을 한 글자씩 밀어 본다.
    const found: string[] = [];
    const see = (where: string, v: unknown, secret: string): void => {
      const hit = leaks(v, secret);
      if (hit !== null && found.length < 5) found.push(`${where}: ${hit}`);
    };
    for (const [form, secret] of kept) {
      const pad = (cap: number, back: number): string => "a ".repeat(cap).slice(0, cap - back) + " " + form + " z";
      for (let back = 0; back <= form.length + 14; back++) {
        see(`detail-${back}`, buildActivityDetail({ command: pad(150, back) }), secret);
        see(`detail-json-${back}`, buildActivityDetailFromJson(`{"command":"${pad(150, back)}`), secret); // 끊긴 JSON 은 원문 요약
        see(`input-${back}`, buildActivityInput("Bash", { command: pad(INPUT_MAX_CHARS, back) }), secret);
        see(`input-json-${back}`, buildActivityInputFromJson("Bash", `{"command":"${pad(INPUT_MAX_CHARS, back)}`), secret);
        see(`args-${back}`, buildActivityInput("Bash", { command: "ls", description: pad(486, back) }), secret);
        see(`diff-${back}`, buildActivityDiff("Write", { file_path: "/x/a", content: pad(400, back) }), secret);
        see(`edit-${back}`, buildActivityDiff("Edit", { file_path: "/x/a", old_string: pad(400, back), new_string: "b" }), secret);
        see(`output-${back}`, [buildActivityOutput("Bash", pad(400, back)), buildActivityOutput("Bash", pad(4000, back)), buildActivityOutput("Read", pad(400, back))], secret);
      }
    }
    out.push(assert("★★가림이 자르기보다 먼저 — 요약·입력·곁 인자·diff·출력의 어느 절단 위치에도 기존에 가리던 값의 조각이 없다", found.length === 0, found));

    // 요약(160자) 밖 — 새로 보이게 된 자리도 같은 함수로 가리고, 나머지는 그대로다.
    const far = (x: string): string => `${"echo 1  \n".repeat(60)}\tcurl -H '${x}' h\n\n`;
    const wrong = kept.filter(([form]) => buildActivityInput("Bash", { command: far(form) })?.text !== far(redactSecrets(form)) || redactSecrets(form) === form).map(([f]) => f);
    // 표시·저장·전송이 차례로 부른다 — 다시 불러도 그대로, 줄 수도 그대로.
    const grows = kept.filter(([form]) => { const r = redactSecrets(far(form)); return redactSecrets(r) !== r || r.split("\n").length !== far(form).split("\n").length; }).map(([f]) => f);
    // 직렬화하면 모양이 바뀌는 값(따옴표·줄바꿈) · 글이 아닌 값 · 키 이름 자리 — 객체 인자 속에서도.
    const nested: unknown[] = [];
    for (const [value, arg] of [[`Zq"7Rk\nWv2Xn9`, (v: string) => v], ["48151623", (v: string) => Number(v)]] as const) {
      process.env[KEY] = value;
      if (redactSecrets(`a\n${value}\nb`).split("\n").length !== `a\n${value}\nb`.split("\n").length) nested.push("줄 수"); // diff 는 줄로 짝짓는다
      for (const o of [{ env: { A: arg(value) } }, { argv: ["x", arg(value)] }, { command: "ls", env: { A: arg(value) } }, { m: { [value]: 1 } }, { command: "ls", env: { [value]: 1 } }]) {
        const shown = [buildActivityInput("Bash", o), buildActivityDetail(o)];
        if (leaks(shown, "Wv2Xn9") !== null || leaks(shown, "48151623") !== null || !J(shown[0]).includes(`[REDACTED:${KEY}]`)) nested.push(shown);
      }
    }
    process.env[KEY] = "abcdefgh\nijklmnop"; // 가려도 줄 수와 집계는 원문대로 — 본문 끝이 여러 줄 비밀이어도
    const tail = buildActivityDiff("Write", { file_path: "/x/a", content: "abcdefgh\nijklmnop" });
    if (tail?.added !== 2 || tail.lines.length !== 2) nested.push(tail);
    process.env[KEY] = ENV;
    const twins = buildActivityInput("t", { m: { [`sk-${S}`]: 1, [`sk-${S}x`]: 2 } })?.text ?? "";
    if (leaks(twins, S) !== null || !twins.includes(": 1") || !twins.includes(": 2")) nested.push(twins);
    // 이미 가린 표시 꼴로 시작할 뿐인 토큰도 가린다.
    if (redactSecrets(`Bearer [REDACTED${S}`).includes(S)) nested.push("표시 꼴 토큰");
    out.push(assert("★요약 밖의 값도 가리고 둘레의 공백·줄바꿈은 그대로 · 객체 인자 속의 값도 가린다 · 여러 번 가려도 같다", wrong.length + grows.length + nested.length === 0, { wrong, grows, nested }));

    // 원래 이름은 겹칠 이름보다 뒤에 둔다 — 앞에 두면 차례로 등록돼 «뒤에 오는 이름을 덮는» 결함이 안 보인다.
    const many = Object.fromEntries([...Array.from({ length: 10_000 }, (_, i) => [`sk-${i}`, i]), ["[REDACTED]", "a"], ["[REDACTED]#2", "b"]]);
    const from = process.cpuUsage();
    const all = redactSecretsDeep(many) as Record<string, unknown>;
    const cpu = process.cpuUsage(from), size = J(all).length - J(many).length, ms = Math.round((cpu.user + cpu.system) / 1000);
    out.push(assert("★가린 이름이 1만 개 겹쳐도(뒤에 오는 원래 이름과도) 인자가 다 남고 크기·시간이 개수만큼만 는다",
      Object.keys(all).length === 10_002 && all["[REDACTED]"] === "a" && all["[REDACTED]#2"] === "b" && size < 200_000 && ms < 1500, { keys: Object.keys(all).length, size, ms }));

    const normal = [
      "echo $TOKEN && export API_KEY=$(cat f)", "sort -u a:b", "docker run -u 1000:1000 img", "max_tokens: 4096, threadKey=dashboard:x", "const token: string = await getToken();",
      "git commit -m 'fix password form'", "client --password -h host", "client --token --verbose", 'f(token="$TOKEN", x=1)', 'curl -u "$U:$P" h', 'client --password "$(get_password)" --verbose', "f(token='', y=1)", "a.eyJ b-c.d-e.f", "mysql --password= -e x", "TOKEN_FILE=/run/x PWD=/tmp ls", "grep -n 'tokens' a.ts | head -5", 'press key: "enter"', "https://a:$TOKEN@h/r", "  token: getToken(a,b),\n  password: string;\n  secret: this.a.b,", "curl -o a h && docker run -u 1000:1000 img", "  token: string|null;", "TOKEN=${X}\nB=1", 'x("token: " + t)', 'docker run -e "DB_PASSWORD=$P" img', "password: ***", `ssh h "PGPASSWORD=$PW psql -c 'select 1'"`, `tmux send-keys "API_TOKEN=\${T} ./run.sh" Enter`, "  token: Optional[str]\n  secret: process.env.S\n", "ssh h <<E\nDB_PASSWORD=$P\nE", "curl h; docker run -u 1000:1000 img", 'ssh "$HOST" "API_TOKEN=$TOKEN ./deploy.sh && systemctl restart app"', 'ssh -i "$KEY" -o "StrictHostKeyChecking no" "$U@$H" "API_TOKEN=$TOKEN ./x"', 'su "$U" -c "API_TOKEN=$T ./x"', `ssh '$H' "API_TOKEN=$T ./x"`, `ssh ${"-o ServerAliveInterval=30 ".repeat(8)}h "API_TOKEN=$T ./x"`, 'TOKEN="$X"\nB=1', 'printf "A=1\\nTOKEN=\\"$X\\"\\nB=1\\n"',  'tmux send-keys -t "$S" "API_TOKEN=$T ./x" Enter', 'sh -c "ssh \\"$H\\" \\"API_TOKEN=$T ./x\\""', 'sh -c "client --password \\"$T\\" x"', 'curl -H "X-Api-Key: $K" -H "Authorization: Token $T" h',
    ];
    const hurt = normal.filter((n) => buildActivityInput("Bash", { command: n })?.text !== n);
    // 자르기 전 전문에 부른다 — 안 맞는 긴 글이 길이의 제곱으로 느려지면 턴이 멈춘다(10만 자가 옛 규칙으로는 수 초).
    const slow = ["1".repeat(60_000), "-eyJ".repeat(5_000), "-eyJa".repeat(20_000) + ".b", "Bearer ".repeat(20_000), "Bearer" + " ".repeat(60_000)]
      .map((t) => { const at = process.cpuUsage(); redactSecrets(t); const used = process.cpuUsage(at); return Math.round((used.user + used.system) / 1000); }); // 벽시계가 아니라 CPU 시간 — 바쁜 기계에서 빨강이 되지 않는다
    out.push(assert("안 맞는 긴 글(숫자 6만 자 등)도 짧게 끝난다", slow.every((ms) => ms < 1500), slow));
    out.push(assert("정상 명령은 한 글자도 안 바뀐다", hurt.length === 0, hurt));

    // ② 모양·상한
    const cmd = "printf 'a\\n'\n\tcat <<'E'\n  x  \nE";
    const bash = buildActivityInput("Bash", { command: cmd, timeout: 30, description: "설명" });
    const edit = buildActivityInput("Edit", { file_path: "/a", old_string: "1\n2", new_string: "3" });
    const write = buildActivityInput("Write", { file_path: "/a", content: "본문" });
    out.push(assert("명령은 글자 그대로(곁 인자는 따로) · 다른 도구는 이름과 함께 줄바꿈 그대로 · Write 는 본문 · 빈 인자는 없음",
      bash?.text === cmd && bash.args === "timeout=30, description=설명" && bash.truncated === undefined && edit?.text === "file_path: /a\nold_string:\n1\n2\nnew_string: 3" &&
      write?.text === "본문" && write.args === "file_path=/a" && buildActivityInput("x", {}) === undefined && buildActivityInputFromJson("x", "{}") === undefined &&
      buildActivityInputFromJson("Bash", '{"command":"l')?.text === '{"command":"l', { bash, edit, write }));
    const long = buildActivityInput("Bash", { command: "가".repeat(INPUT_MAX_CHARS + 1) });
    const exact = buildActivityInput("Bash", { command: "가".repeat(INPUT_MAX_CHARS), note: "n".repeat(900) });
    const pair = buildActivityInput("Bash", { command: "x" + "😀".repeat(INPUT_MAX_CHARS) });
    const ctrl = buildActivityInput("Bash", { command: "\u0001".repeat(INPUT_MAX_CHARS) });
    out.push(assert("상한을 넘으면 앞부분과 생략 표시 · 딱 맞으면 표시 없음(곁 인자만 «…») · 문자쌍을 안 쪼갠다 · 제어문자뿐이어도 저장 상한에 여유",
      long?.text.length === INPUT_MAX_CHARS && long.truncated === true && long.fullChars === INPUT_MAX_CHARS + 1 && exact?.truncated === undefined && exact?.args?.endsWith("…") === true &&
      !/[\uD800-\uDBFF]$/.test(pair?.text ?? "") && pair?.truncated === true && J(ctrl).length < MAX_PAYLOAD_CHARS / 3 && ctrl?.truncated === true,
      { long: long?.text.length, args: exact?.args?.length, ctrl: J(ctrl).length }));
    // 줄바꿈의 «\n» 에서 n 부터 비밀값과 맞으면 저장 단계의 가림이 JSON 을 깨뜨린다 → 싣지 않는다.
    process.env[KEY] = "nABCDEFGH";
    const broken = buildActivityInput("Bash", { command: "x\nABCDEFGH" });
    process.env[KEY] = ENV;
    out.push(assert("★저장 단계의 가림이 이벤트 JSON 을 깨뜨릴 입력은 싣지 않는다", broken === undefined, broken));

    // 경로 · 비밀만 바뀐 편집
    const pd = buildActivityDiff("Write", { file_path: `/x/${ENV}/a`, content: "b" });
    const pf = buildActivityFile("Read", { file_path: `/x/${ENV}/a` });
    const pr = buildActivityDiff("Write", { path: "src/a", content: "b" }, `/x/${ENV}`); // 비밀이 작업 폴더에만 — 화면이 상대 경로로 물러서면 데몬 폴더의 다른 파일이 열린다
    const sd = buildActivityDiff("Edit", { file_path: "/x/a", old_string: `k\npassword=${ENV}`, new_string: `k\npassword=sk-${S}` });
    out.push(assert("가릴 것이 든 경로는 가린 절대 경로로 싣는다(다른 파일로 열리지 않는다) · 비밀만 바뀐 편집도 변경으로 남는다",
      pd?.absPath === `/x/[REDACTED:${KEY}]/a` && pd.path === pd.absPath && pf?.absPath === pd.absPath && pf.path === pd.path && pr?.path === "src/a" && pr.absPath === path.resolve(`/x/[REDACTED:${KEY}]`, "src/a") && sd?.lines.filter((l) => l.op !== " ").length === 2 && leaks(sd, S) === null && leaks(sd, ENV) === null,
      { pd, pf, pr, sd }));
  } finally {
    if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved;
  }
};

type Step = { seq: number; ts: number; input?: { text?: string }; output?: { text?: string }; durationMs?: number };
const server = async (out: Assertion[]): Promise<void> => {
  const { historyActivities } = await loadPluginModule<{ historyActivities: (e: { ts: number }[], tk?: string, ub?: boolean, withInput?: boolean) => Step[] }>("../../../plugins/http-bridge/history-activities.js");
  const { handleWorkerJobs } = await loadPluginModule<{ handleWorkerJobs: (ctx: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-work.js");
  const { handleAllActivity } = await loadPluginModule<{ handleAllActivity: (ctx: unknown) => Promise<void> }>("../../../plugins/http-bridge/routes-activity.js");
  const { recordChatMessage } = await import("../../store/chat-log.js");
  const call = async (h: (ctx: unknown) => Promise<void>, url: string): Promise<Record<string, unknown>> => {
    let body = "";
    await h({ req: {}, res: { headersSent: false, writableEnded: false, setHeader: () => {}, writeHead: () => {}, end: (s?: string) => { body = String(s ?? ""); } }, url: new URL(`http://x${url}`) });
    return JSON.parse(body) as Record<string, unknown>;
  };
  const t0 = Date.now() - 60_000;
  const put = (tk: string, dt: number, p: Record<string, unknown>): void => insertEvent(t0 + dt, "llm.activity", J({ threadKey: tk, adapter: "codex", kind: "tool", label: "Bash", ...p }));
  const turns = (tk: string): void => {
    put(tk, 10, { seq: 0, detail: "a", input: { text: "첫 명령", fullChars: 4 } });
    put(tk, 20, { seq: 0, phase: "end", durationMs: 9, output: { text: "첫 출력" } });
    put(tk, 30, { seq: 0, detail: "b", input: { text: "둘째 명령", fullChars: 5 } });
    put(tk, 35, { seq: 1, kind: "text", text: "글" });
  };
  const TK = "dashboard:regr-tool-input-hist";
  turns(TK); turns("agent:regr-in-job"); turns("agent:regr-in-other");
  const hist = historyActivities([{ ts: t0 }], TK, false, true);
  recordChatMessage({ ts: t0, threadKey: TK, channel: "dashboard", role: "user", text: "질문" } as never);
  const all = await call(handleAllActivity, "/all-activity");
  const allActs = (all.activities ?? []) as Step[];
  out.push(assert("★저장된 입력이 이 대화의 이력에 실린다 · 전체 활동 목록엔 안 실린다(단계는 그대로)",
    hist.length === 3 && hist[0]?.input?.text === "첫 명령" && hist[1]?.input?.text === "둘째 명령" && allActs.length >= 2 && !J(all).includes("첫 명령"), { hist, all: allActs.length }));
  const plain = await call(handleWorkerJobs, "/worker-jobs?jobId=regr-in-job");
  const steps = (await call(handleWorkerJobs, "/worker-jobs?jobId=regr-in-job&steps=1")).steps as Step[] | undefined;
  out.push(assert("★작업 단건은 요청할 때만(steps=1) 그 작업의 도구 단계를 턴별 출력·실행시간과 함께 준다",
    plain.steps === undefined && steps?.length === 2 && steps[0]?.input?.text === "첫 명령" && steps[0].output?.text === "첫 출력" && steps[0].durationMs === 9 &&
    steps[1]?.input?.text === "둘째 명령" && steps[1].output === undefined && steps[1].durationMs === undefined, { plain: Object.keys(plain), steps }));
  for (let i = 0; i < 1001; i++) put("worker:regr-in-many", 100 + i, { seq: i, detail: String(i) });
  const many = await call(handleWorkerJobs, "/worker-jobs?jobId=regr-in-many&steps=1");
  out.push(assert("작업 단계는 최근 1,000행까지 · 넘으면 생략을 알린다", (many.steps as Step[]).length === 1000 && (many.steps as Step[])[999]?.seq === 1000 && many.stepsTruncated === true, many.stepsTruncated));
};

const screens = async (out: Assertion[]): Promise<void> => {
  const copies: string[] = [];
  const clock = makeClock();
  let stepsReply: (() => Promise<unknown>) | null = null;
  let stepCalls = 0;
  const dash = bootDashboard({
    html: bgPanelHtml(), clock, i18n: i18nForContext, upTo: "tabs.js", allIds: true,
    extra: { navigator: { clipboard: { writeText: async (t: string) => { copies.push(t); } } } },
    fetch: async (url: string) => {
      if (url.includes("steps=1")) { stepCalls++; return jsonResponse(stepsReply ? await stepsReply() : {}); }
      return jsonResponse({}, 404);
    },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const R = (js: string): any => dash.run(js);
  const settle = async (): Promise<void> => { await clock.advance(20); await sleep(5); };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const click = (el: any): void => { dispatch(el, makeEvent("click", { bubbles: true, detail: 1 })); };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const one = (el: any, sel: string): any => el.querySelectorAll(sel)[0];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = (line: any): string => ["diff", "input", "output"].map((k) => { const b = one(line, `:scope > .act-${k}`); return b ? `${k[0]}${b.classList.contains("is-open") ? 1 : 0}` : ""; }).join("") + (line.classList.contains("expanded") ? "E" : "");
  const CMD = "echo 1\n  echo 2";
  const P = { threadKey: "dashboard:default", seq: 3, ts: 1000, kind: "tool", label: "Bash", detail: "command=echo", input: { text: CMD, args: "timeout=3", fullChars: 15 } };
  const live = (p: unknown): string => `(() => { const p = ${J(p)}; activityByStep.set(stepKey(p.threadKey, p.seq), p); const l = buildActivityLine(p); document.getElementById("stream").appendChild(l); return l; })()`;
  const end = (p: Record<string, unknown>): void => { R(`annotateToolDuration(${J({ phase: "end", durationMs: 100, label: "Bash", ...p })})`); };

  // 세 화면 공통 — 따로 열고, 복사는 접지 않는다.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const exercise = async (line: any, lazy = false): Promise<unknown> => {
    copies.length = 0;
    const s: string[] = [];
    if (lazy) { click(line); s.push(state(line)); click(one(line, ".act-input .act-fold")); click(one(line, ".act-output .act-fold")); }
    else s.push(state(line));
    click(one(line, ".act-input .act-fold")); s.push(state(line));
    click(one(line, ".act-input .code-copy")); await settle(); s.push(state(line));
    dispatch(one(line, ".act-output .act-fold"), makeEvent("keydown", { key: "Enter", bubbles: true })); s.push(state(line));
    click(one(line, ".act-input .act-fold")); s.push(state(line));
    return { s, copies: [...copies], text: one(line, ".act-input pre code").textContent, args: one(line, ".act-input .act-read-caption")?.textContent };
  };
  const want = (first: string[], last: string): unknown => ({ s: [...first, "i1o0E", "i1o0E", "i1o1E", last], copies: [CMD], text: CMD, args: "timeout=3" });
  const liveLine = R(live(P));
  end({ threadKey: P.threadKey, seq: 3, ts: 1100, output: { text: "1\n2" } });
  const a = await exercise(liveLine);
  const histLine = R(`(() => { const l = buildHistStepLine(${J({ ...P, output: { text: "1\n2" } })}); document.body.appendChild(l); return l; })()`);
  const b = await exercise(histLine);
  R(`handleWorkerActivity(${J({ ...P, threadKey: "worker:j1" })}, "t")`);
  end({ threadKey: "worker:j1", seq: 3, ts: 1100, output: { text: "1\n2" } });
  const jobLine = one(R(`jobCards.get("j1").el`), ".bg-step");
  const c = await exercise(jobLine, true);
  out.push(assert("★★라이브·이력·작업 카드: 입력과 출력이 따로 열리고(글쇠 포함) 복사는 원문 그대로이며 접히지 않는다",
    J(a) === J(want(["i0o0"], "i0o1E")) && J(b) === J(want(["i0o0"], "i0o1E")) && J(c) === J(want(["i1o1E"], "i0o1E")), { a, b, c }));

  click(histLine); const closed = state(histLine); click(histLine); const opened = state(histLine);
  const withDiff = R(live({ ...P, seq: 4, label: "Edit", diff: { path: "/x/a", added: 1, removed: 0, lines: [{ op: "+", text: "x" }] } }));
  click(withDiff);
  out.push(assert("요약 줄은 전부 여닫는다 · diff 가 있으면 입력은 접어 둔다", closed === "i0o0" && opened === "i1o1E" && state(withDiff) === "d1i0E", { closed, opened, d: state(withDiff) }));

  // 늦은 출력
  const s1 = R(live({ ...P, seq: 5 })); click(s1); end({ threadKey: P.threadKey, seq: 5, ts: 1200, output: { text: "늦음" } });
  const s2 = R(live({ ...P, seq: 6 })); click(one(s2, ".act-input .act-fold")); end({ threadKey: P.threadKey, seq: 6, ts: 1200, output: { text: "늦음" } });
  const merged = R(live({ ...P, seq: 7, output: { text: "이미" } }));
  const cutLine = R(live({ ...P, seq: 8, input: { text: "머리", fullChars: 9000, truncated: true } }));
  out.push(assert("늦은 출력: 요약 줄로 연 스텝은 열린 채, 입력만 연 스텝은 접힌 채 붙는다 · 이미 합쳐진 출력도 그린다 · 생략 안내는 복사되는 글 안에",
    state(s1) === "i1o1E" && state(s2) === "i1o0E" && state(merged) === "i0o0" && one(cutLine, ".act-input pre code").textContent === "머리" + i18nForContext("stream.truncated.nl"), { s1: state(s1), s2: state(s2), merged: state(merged) }));

  // 같은 번호의 두 턴 — 옛 끝·재수신
  const t1 = R(live({ ...P, seq: 9, ts: 2000 })); end({ threadKey: P.threadKey, seq: 9, ts: 2100, output: { text: "턴1" } });
  const t2 = R(live({ ...P, seq: 9, ts: 3000 })); end({ threadKey: P.threadKey, seq: 9, ts: 2100, output: { text: "턴1" } });
  const stale = state(t2);
  end({ threadKey: P.threadKey, seq: 9, ts: 3100, output: { text: "턴2" } }); end({ threadKey: P.threadKey, seq: 9, ts: 3100, output: { text: "턴2" } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const outs = (l: any): string => l.querySelectorAll(":scope > .act-output pre").map((x: { textContent: string }) => x.textContent).join("|");
  out.push(assert("★재생된 옛 턴의 끝은 새 턴의 줄에 안 붙고, 같은 끝을 다시 받아도 한 번만 붙는다", stale === "i0" && outs(t1) === "턴1" && outs(t2) === "턴2", { stale, t1: outs(t1), t2: outs(t2) }));

  // 재연결 재생은 옛 턴의 **시작부터** 온다 — 실제 수신 함수로. 새 턴이 출력 없이 끝났을 때와 아직 실행 중일 때.
  const RK = "dashboard:default";
  const emit = (seq: number, ts: number, extra: object): void => { R(`renderEvent(${J({ type: "llm.activity", ts, payload: { threadKey: RK, adapter: "codex", seq, kind: "tool", label: "Bash", ...extra } })})`); };
  const T = Date.now();
  const replay = async (seq: number, at: number, secondEnd: boolean): Promise<string> => {
    const one1 = [(): void => emit(seq, at, { detail: `옛${seq}`, input: { text: "옛", fullChars: 1 } }), (): void => emit(seq, at + 10, { phase: "end", durationMs: 1, output: { text: "옛 출력" } })];
    one1.forEach((f) => f()); await settle();
    emit(seq, at + 20, { detail: `새${seq}`, input: { text: "새", fullChars: 1 } }); await settle();
    if (secondEnd) emit(seq, at + 30, { phase: "end", durationMs: 1 });
    one1.forEach((f) => f()); // 재생
    const lines = [...R(`document.querySelectorAll('.act-line[data-seq="${seq}"]')`)];
    const kept = R(`activityByStep.get(stepKey(${J(RK)}, ${seq}))`); // 줄뿐 아니라 저장된 시작도 새 턴의 것이어야 한다(Read 의 파일 경로가 여기서 온다).
    const before = `${lines.map(outs).join("/")}[${kept.detail},${kept.output?.text ?? "-"}]`;
    if (!secondEnd) emit(seq, at + 40, { phase: "end", durationMs: 2, output: { text: "새 출력" } });
    return `${before}→${[...R(`document.querySelectorAll('.act-line[data-seq="${seq}"]')`)].map(outs).join("/")}`;
  };
  const r1 = await replay(70, T, true);
  const r2 = await replay(71, T + 100, false);
  out.push(assert("★★재연결로 옛 시작·끝이 함께 재생돼도 새 턴의 줄에 옛 출력이 안 붙고, 새 턴의 진짜 출력은 붙는다", r1 === "옛 출력/[새70,-]→옛 출력/" && r2 === "옛 출력/[새71,-]→옛 출력/새 출력", { r1, r2 }));

  // 새 턴의 줄이 화면 밖(문서에서 떼어 보관)인 동안 끝났다 — 화면에 남은 옛 줄이 아니라 그 줄에.
  emit(72, T + 200, { detail: "옛" }); emit(72, T + 210, { phase: "end", durationMs: 1 }); await settle();
  R(`renderEvent(${J({ type: "channel.message.out", ts: T + 215, payload: { threadKey: RK, channel: "dashboard", text: "답" } })})`); await settle();
  emit(72, T + 220, { detail: "새" }); await settle();
  const pair = R(`vtItems.flatMap((it) => [...it.node.querySelectorAll('.act-line[data-seq="72"]')])`);
  const holder = R(`(ts) => vtItems.find((it) => it.node.querySelector('.act-line[data-step-ts="' + ts + '"]')).node`)(T + 220);
  const apart = pair.length === 2 && !holder.contains(pair[0]);
  holder.parentNode?.removeChild(holder);
  emit(72, T + 230, { phase: "end", durationMs: 1, output: { text: "새 출력" } });
  out.push(assert("★화면 밖에 떼어 둔 줄의 출력도 그 줄에 붙는다", apart && outs(pair[0]) === "" && outs(pair[1]) === "새 출력", { apart, n: pair.length, outs: [...pair].map(outs) }));

  // 작업 카드 복원 — 놓친 단계·놓친 끝·조회 중 끝, 다시 펼쳐도 한 번.
  const JT = "agent:j2";
  const st = (seq: number, ts: number, text: string, extra: object = {}): Record<string, unknown> => ({ ...P, threadKey: JT, seq, ts, detail: text, input: { text, fullChars: 1 }, ...extra });
  R(`handleWorkerActivity(${J(st(0, 5000, "D"))}, "t")`);
  let release: () => void = () => {};
  stepsReply = () => new Promise((r) => { release = () => r({ jobId: "j2", stepsTruncated: true, steps: [st(0, 4000, "A", { durationMs: 1, output: { text: "oA" } }), st(1, 4100, "B", { durationMs: 1, output: { text: "oB" } }), st(2, 4200, "C"), st(0, 5000, "D", { durationMs: 1, output: { text: "oD" } })] }); });
  const card = R(`jobCards.get("j2").el`);
  R(`setJobOpen("j2", jobCards.get("j2"), true)`);
  end({ threadKey: JT, seq: 2, ts: 4300, output: { text: "oC" } });
  release(); await settle(); await settle();
  R(`setJobOpen("j2", jobCards.get("j2"), false)`); R(`setJobOpen("j2", jobCards.get("j2"), true)`); await settle();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = card.querySelectorAll(".bg-step[data-ts]").map((l: any) => `${l._input?.text}:${l._output?.text}`);
  out.push(assert("★★새로고침한 작업 카드: 펼치면 놓친 단계가 시각 순서로 한 번만 서고, 놓친 끝과 조회 중 온 끝이 제 줄에 붙는다 · 생략 안내",
    J(rows) === J(["A:oA", "B:oB", "C:oC", "D:oD"]) && stepCalls === 1 && card.textContent.includes(i18nForContext("stream.truncated")), { rows, stepCalls }));

  // 새 시작을 못 받은 끝(재생 창 밖) — 더 옛 턴의 같은 번호 줄에 붙이지 않는다. 메인 · 복원을 마친 카드 · 복원이 실패한 카드.
  R(live({ ...P, seq: 80, ts: T })); end({ threadKey: P.threadKey, seq: 80, ts: T + 9000, output: { text: "남의 것" } });
  R(live({ ...P, seq: 81, ts: T })); end({ threadKey: P.threadKey, seq: 81, ts: T + 600, durationMs: 10, output: { text: "남의 것" } }); // 짧은 턴이 바로 이어져도
  const near = outs(R(`document.querySelectorAll('.act-line[data-seq="81"]')`)[0]);
  const lone = R(`document.querySelectorAll('.act-line[data-seq="80"]')`)[0];
  const rowsNow = (id: string): string => R(`jobCards.get("${id}").el`).querySelectorAll(".bg-step[data-ts]").map((l: { _input?: { text: string }; _output?: { text: string } }) => `${l._input?.text}:${l._output?.text}`).join(" ");
  end({ threadKey: JT, seq: 0, ts: 9000, output: { text: "oE" } }); const missed = rowsNow("j2");
  R(`handleWorkerActivity(${J({ ...st(0, 6000, "A"), threadKey: "agent:j5" })}, "t")`);
  stepsReply = async () => ({ jobId: "j5" });
  R(`setJobOpen("j5", jobCards.get("j5"), true)`); end({ threadKey: "agent:j5", seq: 0, ts: 9000, output: { text: "oB" } }); await settle(); await settle();
  const failed = rowsNow("j5");
  // 연결이 다시 서면 열린 카드는 놓친 단계를 다시 받는다 — 있던 줄은 그대로, 생략 안내도 하나.
  stepsReply = async () => ({ stepsTruncated: true, steps: [st(0, 5000, "D", { durationMs: 1, output: { text: "oD" } }), st(0, 8900, "E", { durationMs: 90, output: { text: "oE" } })] });
  R(`refreshJobSteps()`); await settle(); await settle();
  const notes = card.textContent.split(i18nForContext("stream.truncated")).length - 1;
  out.push(assert("★★제 시작을 못 받은 끝은 더 옛 턴의 줄에 안 붙는다(메인·카드·복원 실패) · 다시 연결되면 놓친 단계를 채운다",
    outs(lone) === "" && near === "" && missed === "A:oA B:oB C:oC D:oD" && failed === "A:undefined" && rowsNow("j2") === "A:oA B:oB C:oC D:oD E:oE" && notes === 1, { lone: outs(lone), near, missed, failed, now: rowsNow("j2"), notes }));

  // 같은 번호의 옛 줄이 있는 채로 복원 중인데, 아직 안 그려진 새 턴의 끝이 먼저 온다 · 서버가 못 읽으면 미룬 끝은 붙이고 다음에 다시 묻는다.
  const sj = (tk: string, ts: number, text: string, extra: object = {}): Record<string, unknown> => ({ ...st(0, ts, text, extra), threadKey: tk });
  R(`handleWorkerActivity(${J(sj("agent:j3", 6000, "A"))}, "t")`);
  stepsReply = () => new Promise((r) => { release = () => r({ steps: [sj("agent:j3", 6000, "A", { durationMs: 1, output: { text: "oA" } }), sj("agent:j3", 7000, "B")] }); });
  R(`setJobOpen("j3", jobCards.get("j3"), true)`);
  end({ threadKey: "agent:j3", seq: 0, ts: 7100, output: { text: "oB" } });
  release(); await settle(); await settle();
  R(`handleWorkerActivity(${J(sj("agent:j4", 6000, "A"))}, "t")`);
  stepsReply = async () => ({ jobId: "j4" });
  R(`setJobOpen("j4", jobCards.get("j4"), true)`); end({ threadKey: "agent:j4", seq: 0, ts: 6100, output: { text: "oA" } }); await settle(); await settle();
  const calls = stepCalls; R(`setJobOpen("j4", jobCards.get("j4"), false)`); R(`setJobOpen("j4", jobCards.get("j4"), true)`); await settle();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rowsOf = (id: string): string => R(`jobCards.get("${id}").el`).querySelectorAll(".bg-step[data-ts]").map((l: any) => `${l._input?.text}:${l._output?.text}`).join(" ");
  out.push(assert("★복원 중 온 끝은 같은 번호의 옛 줄이 아니라 제 줄에 붙는다 · 복원이 실패해도 끝은 붙고 다음 펼침에 다시 묻는다",
    rowsOf("j3") === "A:oA B:oB" && rowsOf("j4") === "A:oA" && stepCalls === calls + 1, { j3: rowsOf("j3"), j4: rowsOf("j4"), retry: stepCalls - calls }));

  // 받는 중에 연결이 다시 섰으면 끝난 뒤 한 번 더 · 전에 실패한 열린 카드도 다시 받는다.
  const held: Array<() => void> = [];
  R(`handleWorkerActivity(${J(sj("agent:j6", 6000, "A"))}, "t")`);
  stepsReply = () => new Promise((r) => { const n = held.length; held.push(() => r({ steps: n === 0 ? [] : [sj("agent:j6", 6500, "B")] })); });
  R(`setJobOpen("j6", jobCards.get("j6"), true)`);
  R(`for (const [id, e] of jobCards) if (id !== "j6") e.el.classList.remove("open"); refreshJobSteps(); refreshJobSteps()`);
  const during = held.length;
  held[0]!(); await settle(); held[1]?.(); await settle(); await settle();
  stepsReply = async () => ({ steps: [sj("agent:j4", 6500, "B")] });
  R(`(() => { const e = jobCards.get("j4"); e.el.classList.add("open"); e.stepsHydrated = false; refreshJobSteps(); })()`); await settle(); await settle();
  out.push(assert("★받는 중 다시 연결되면 끝난 뒤 한 번만 더 받고, 복원에 실패했던 열린 카드도 다시 받는다",
    during === 1 && held.length === 2 && rowsOf("j6") === "A:undefined B:undefined" && rowsOf("j4") === "A:oA B:undefined", { during, calls: held.length, j6: rowsOf("j6"), j4: rowsOf("j4") }));

  // 카드에서 머리로 둘 다 접으면 요약 줄 한 번에 다시 열린다.
  click(one(jobLine, ".act-output .act-fold")); const folded = state(jobLine); click(jobLine);
  out.push(assert("작업 카드도 «하나라도 열림» 이 펼침이다", folded === "i0o0" && state(jobLine) === "i1o1E", { folded, now: state(jobLine) }));

  const loc = R(`locateEdit("a [REDACTED] b\\nq", ${J({ lines: [{ op: "+", text: "a [REDACTED] b" }] })})`);
  out.push(assert("가린 조각은 «지금 파일»에서 위치를 지어내지 않는다", loc?.reason === "fv.reason.notFound", loc));
};

export const check: RegressionCheck = {
  name: "tool-input-expand",
  guards: "도구 입력이 160자 요약뿐이라 끝까지 볼 수도 복사할 수도 없던 것 — 펼치되 잘린 비밀 조각이 저장·전송되거나, 복사하려다 접히거나, 다른 턴의 출력이 붙지 않게",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    initStore();
    const out: Assertion[] = [];
    builders(out);
    await server(out);
    await screens(out);
    for (const adapter of ["claude", "codex", "openai"]) {
      const r = await spawnWithin(120_000, `tool-input-${adapter}`, ["--import", "tsx", path.join(HERE, "_tool-input-adapters-child.ts"), adapter]);
      const line = r.out.trim().split("\n").reverse().find((l) => l.startsWith("[{"));
      const got = line ? (JSON.parse(line) as Array<{ plan?: number; mark: string; want: string; live?: { text?: string; args?: string }; history?: unknown; output?: string; leaked: boolean; err?: string }>)[0] : undefined;
      out.push(assert(`★${adapter}: 시작 이벤트에 가린 입력을 싣고 실시간·이력이 같다`,
        got !== undefined && got.live?.text === got.want && got.live.args === "timeout=30" && J(got.live) === J(got.history) && got.leaked === false && got.err === undefined && (adapter !== "claude" || (got.plan ?? 0) > 16000),
        got ?? r.err.slice(-400)));
      // claude 의 도구는 SDK 가 실행한다(이 검사에서는 돌지 않는다).
      if (adapter !== "claude") out.push(assert(`★${adapter}: 도구에는 가리지 않은 원문을 넘긴다(셸이 받은 값의 길이·해시)`,
        got !== undefined && got.output?.includes(got.mark) === true, { mark: got?.mark, output: got?.output, err: got?.err ?? r.err.slice(-400) }));
    }
    return out;
  },
};
