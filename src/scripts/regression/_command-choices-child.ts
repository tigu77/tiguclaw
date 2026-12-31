// 자식: 선택형 커맨드(`options:`)와 확인 문구 — 두 채널의 실제 입구로 고르고 누른다(부모 `command-choices.ts`).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated } from "./_framework.js";
import { childCollector } from "./_child-checks.js";
import { settle } from "./_fake-telegram.js";
import { openSlashChannels, until, type Opt, type Out } from "./_slash-channels.js";

assertIsolated();
process.env.TIGUCLAW_DISABLE_ENV_FILE = "1";
process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "cch-"));
const W = mkdtempSync(path.join(process.env.TIGUCLAW_HOME, "work-"));
const { check, done } = childCollector();

const { initStore } = await import("../../store/sessions.js");
const { upsertProject } = await import("../../store/projects.js");
const sp = await import("../../core/session-projects.js");
const pc = await import("../../core/entry/project-command.js");
const reg = await import("../../core/entry/command-registry.js");
const { getPaths } = await import("../../core/paths.js");
const { getEventBus } = await import("../../core/eventbus.js");
const mgr = await import("../../core/plugins/manager.js");
const { createCommandToolsMcpServer } = await import("../../core/llm-runtime/capabilities/command-tools-mcp.js");
const { translate } = await import("../../core/i18n.js");
initStore();
mgr.initPluginManager({ bus: getEventBus(), channels: [], serviceStops: [] });

const write = (file: string, text: string): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
// 이름에 공백이 있는 프로젝트 — 버튼 값이 따옴표를 지나야 한다.
const proj = path.join(W, "my app");
write(path.join(proj, "PROJECT.md"), "---\nname: my app\n---\n");
upsertProject({ path: proj, name: "my app", status: "active", description: null });
const own = (name: string): string => path.join(proj, ".tiguclaw", "commands", `${name}.md`);
const home = (name: string): string => path.join(getPaths().commonCommands, `${name}.md`);
const head = (...lines: string[]): string => `---\n${lines.join("\n")}\n---\n`;
const opts = (list: unknown[]): string => `options: ${JSON.stringify(list)}`;

// 돌면 받은 인자를 표식 파일에 남긴다.
const mark = path.join(W, "mark.cjs");
write(mark, "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran-' + process.argv[2]), JSON.stringify(process.argv.slice(3)));");
const sh = (tag: string, tail = ""): string => `"${process.execPath}" "${mark}" ${tag}${tail}`;
const ranList = (): string[] => readdirSync(W).filter((f) => f.startsWith("ran-")).map((f) => f.slice(4));
const ranArgs = (tag: string): unknown => (existsSync(path.join(W, `ran-${tag}`)) ? JSON.parse(readFileSync(path.join(W, `ran-${tag}`), "utf8")) : undefined);
const idle = (): boolean => pc.listProjectRuns().length === 0;
const finished = (tag: string): Promise<boolean> => until(() => existsSync(path.join(W, `ran-${tag}`)) && idle());
const wipe = (): void => ranList().forEach((t) => rmSync(path.join(W, `ran-${t}`), { force: true }));

const settingsFile = getPaths().settings;
type Settings = { locale?: string; modules?: Record<string, { approvedCommands?: Record<string, string> }> };
const readSettings = (): Settings => (existsSync(settingsFile) ? (JSON.parse(readFileSync(settingsFile, "utf8")) as Settings) : {});
const setLocale = (locale: string): void => write(settingsFile, JSON.stringify({ ...readSettings(), locale }));
const approvals = (): string[] => Object.keys(readSettings().modules?.cchx?.approvedCommands ?? {});

const plug = path.join(getPaths().commonPlugins, "cchx");
write(path.join(plug, "package.json"), JSON.stringify({ name: "cchx", private: true, type: "module", tiguclaw: { schemaVersion: 1, kind: ["service"], name: "cchx", entry: "./index.mjs" } }));
write(path.join(plug, "index.mjs"), "export default class P { async startService() {} async stop() {} };\n");
const plugCmd = (name: string): string => path.join(plug, "commands", `${name}.md`);

const MANAGE = head(
  "message: 무엇을 도와드릴까요?",
  opts([
    { label: "빌드", command: "/빌드" },
    { label: "요약", prompt: "바뀐 것을 요약해줘: $ARGUMENTS" },
    { label: "리뷰", command: "cch-review" },
    { label: "닫기", cancel: true },
  ]),
  "cancel-message: 관리 메뉴를 닫았어요",
);
const BUILD = head(
  "description: 빌드",
  opts([
    { label: "AAB", command: "build-aab" },
    { label: "iOS", run: sh("ios", " $ARGUMENTS") },
    { label: "뒤로", command: "프로젝트관리" },
    { label: "취소", cancel: true },
  ]),
);
const AAB = head(`run: '${sh("aab", " $ARGUMENTS")}'`, "confirm: true", "confirm-message: 스토어용 AAB를 빌드할까요?", "accept-label: 빌드 시작", "cancel-label: 그만두기", "cancel-message: 빌드를 취소했어요");
const seed = (): void => {
  write(own("프로젝트관리"), MANAGE);
  write(own("빌드"), BUILD);
  write(own("build-aab"), AAB);
  write(own("cch-review"), "REVIEW-BODY $ARGUMENTS");
};
seed();

const { entries, dashboard, DASH, toModel, telegramThread, close } = await openSlashChannels("command-choices");
const brief = (o: Out | undefined) => o && { texts: o.texts, q: o.questions, cards: o.cards.map((c) => c.map((x) => x.label)) };
const btn = (o: Out | undefined, label: string): Opt | undefined => o?.cards[0]?.find((x) => x.label === label);
const labels = (o: Out | undefined): string => (o?.cards.length === 1 ? o.cards[0]!.map((x) => x.label).join("|") : `카드 ${o?.cards.length ?? 0}장`);
const quiet = (): boolean => ranList().length === 0 && idle() && toModel.length === 0;
const reset = (): void => {
  wipe();
  toModel.length = 0;
};
const dash = (text: string): Promise<Out> => dashboard.send(text);

try {
  setLocale("ko");
  await mgr.installHomePlugin("cchx");
  const TG = await telegramThread();
  for (const tk of [DASH, TG]) sp.linkProject(tk, "my app");

  // ── ① 두 채널: 관리 → 빌드 → AAB 확인 → 취소/실행 · 나머지 보기 ──
  const ARGS = 'one "two three" --yes=x --pick=0.y';
  for (const entry of entries) {
    // 텔레그램은 누른 값을 사용자 발화처럼 먼저 되비춘다(채널 공통) — 그 한 줄을 뺀 나머지가 답이다.
    const answers = (o: Out | undefined): string[] | undefined => (entry === dashboard ? o?.texts : o?.texts.slice(1));
    reset();
    const manage = await entry.send(`/프로젝트관리 ${ARGS}`);
    const build = await btn(manage, "빌드")?.press();
    const ask = await btn(build, "AAB")?.press();
    const q = ask?.questions[0] ?? "";
    check(
      `★${entry.name}: 관리 → 빌드 → AAB 확인까지 매번 카드 한 장 — 실행 0 · 비서 전달 0`,
      labels(manage) === "빌드|요약|리뷰|닫기" && labels(build) === "AAB|iOS|뒤로|취소" && labels(ask) === "빌드 시작|그만두기" && quiet() &&
        manage.questions[0]!.includes("my app") && manage.questions[0]!.includes("무엇을 도와드릴까요?") && (build?.questions[0] ?? "").includes("무엇을 할까요?"),
      { manage: brief(manage), build: brief(build), ask: brief(ask), toModel },
    );
    check(
      `★${entry.name}: 바꾼 질문 아래에도 실행 버튼 이름·프로젝트·실제 줄이 보인다`,
      q.includes("스토어용 AAB를 빌드할까요?") && q.includes("«빌드 시작»") && q.includes("my app") && q.includes(`"${mark}" aab one "two three"`),
      q,
    );
    const no = await btn(ask, "그만두기")?.press();
    await settle(200);
    check(`★${entry.name}: 확인 취소 = 정한 안내 한 줄 — 새 카드·실행·비서 전달 0`, JSON.stringify(answers(no)) === '["빌드를 취소했어요"]' && no?.cards.length === 0 && no.kept === 0 && quiet(), brief(no));
    await btn(ask, "빌드 시작")?.press();
    const okAab = await finished("aab");
    check(`★${entry.name}: 확인을 누르면 인자 그대로 돈다 — 비서 전달 0`, okAab && JSON.stringify(ranArgs("aab")) === JSON.stringify(["one", "two three", "--yes=x", "--pick=0.y"]) && ranList().length === 1 && toModel.length === 0, { args: ranArgs("aab"), ran: ranList(), toModel });
    reset();
    const ios = await btn(build, "iOS")?.press();
    const okIos = await finished("ios");
    check(`${entry.name}: 셸 보기는 그 줄만 돈다(이름은 «빌드 · iOS»)`, okIos && ranList().length === 1 && toModel.length === 0 && (ios?.texts ?? []).some((t) => t.includes("/빌드 · iOS")), { ran: ranList(), ios: brief(ios) });
    reset();
    const back = await btn(build, "뒤로")?.press();
    check(`${entry.name}: 서로 가리키는 보기도 카드 한 장에서 멈춘다(저절로 돌지 않는다)`, labels(back) === "빌드|요약|리뷰|닫기" && quiet(), brief(back));
    const closed = await btn(back, "닫기")?.press();
    const plainCancel = await btn(build, "취소")?.press();
    check(
      `${entry.name}: 보기의 취소 = 그 커맨드의 안내, 없으면 «취소했어요»`,
      JSON.stringify(answers(closed)) === '["관리 메뉴를 닫았어요"]' && JSON.stringify(answers(plainCancel)) === '["취소했어요"]' && closed?.cards.length === 0 && plainCancel?.cards.length === 0 && quiet(),
      { closed: brief(closed), plainCancel: brief(plainCancel) },
    );
    const sum = await btn(manage, "요약")?.press();
    const rev = await btn(manage, "리뷰")?.press();
    check(
      `★${entry.name}: 비서에게 가는 것은 prompt 보기와 프롬프트형 대상뿐이고 펼친 글이 간다`,
      JSON.stringify(toModel) === JSON.stringify([`바뀐 것을 요약해줘: ${ARGS}`, `REVIEW-BODY ${ARGS}`]) && sum?.cards.length === 0 && rev?.cards.length === 0 && ranList().length === 0,
      toModel,
    );
  }

  // ── ①-b 인자 속 `$` 는 글자 그대로 — 치환 표식(`$&`·`$$`·`$'` 등)이나 다시 바뀔 `$ARGUMENTS` 가 아니다(2026-12-31) ──
  const RAW = "a$&b$$c$`d$'e$1f$<g>h$ARGUMENTS i";
  for (const entry of entries) {
    reset();
    const manage = await entry.send(`/프로젝트관리 ${RAW}`);
    await btn(manage, "요약")?.press();
    await btn(manage, "리뷰")?.press();
    await entry.send(`/cch-review ${RAW}`);
    check(
      `★${entry.name}: prompt 보기·프롬프트형 대상·직접 부른 프롬프트형이 인자 속 $ 를 그대로 보낸다`,
      JSON.stringify(toModel) === JSON.stringify([`바뀐 것을 요약해줘: ${RAW}`, `REVIEW-BODY ${RAW}`, `REVIEW-BODY ${RAW}`]),
      toModel,
    );
  }
  {
    // 셸 줄은 돌리지 않고 «무엇을 돌릴지» 로 본다 — 셸마다 `$` 를 다르게 읽는다.
    const menu = await sp.expandSessionCommand(DASH, "project", `run "my app" 빌드 ${RAW}`);
    const press = (label: string): string => (menu.kind === "menu" ? (menu.options.find((o) => o.label === label)?.value ?? "") : "").replace(/^\/project /, "");
    const ios = await sp.expandSessionCommand(DASH, "project", press("iOS"));
    const ask = await sp.expandSessionCommand(DASH, "project", press("AAB"));
    const yes = ask.kind === "confirm" ? await sp.expandSessionCommand(DASH, "project", ask.value.replace(/^\/project /, "")) : undefined;
    check("★셸 보기·실행형 커맨드도 인자 속 $ 를 그대로 넣는다", ios.kind === "run" && ios.script === sh("ios", ` ${RAW}`), ios);
    check("★확인 카드에 보인 줄과 확인 뒤 돌 줄이 인자 그대로 같다", ask.kind === "confirm" && ask.script === sh("aab", ` ${RAW}`) && yes?.kind === "run" && yes.script === ask.script, { ask, yes });
  }

  // ── ② 문구 — 기본·겹침·영어 ──
  reset();
  write(own("cch-lab"), head(`run: '${sh("lab")}'`, "confirm: true", "accept-label: 취소"));
  const same = await dash("/cch-lab");
  setLocale("en");
  const en = await dash("/build-aab");
  setLocale("ko");
  check("② 두 버튼 이름이 같아지면 기본 이름으로", labels(same) === "▶ 실행|취소", brief(same));
  check("② 영어에서도 코어 줄이 붙는다", (en.questions[0] ?? "").includes('Pressing "빌드 시작" runs /build-aab in my app.'), en.questions);
  write(own("cch-off"), head(`run: '${sh("off")}'`, "confirm: false", "confirm-message: 잠시 꺼 둠"));
  await dash("/cch-off");
  check("② confirm: false 는 문구가 남아 있어도 종전대로 바로 돈다", (await finished("off")) && toModel.length === 0, ranList());

  // ── ③ 카드가 뜬 뒤 바뀐 정의 ──
  const stale = async (name: string, card: () => Promise<Opt | undefined>, change: () => void, want: (o: Out | undefined) => boolean): Promise<void> => {
    seed();
    reset();
    const b = await card();
    change();
    const o = await b?.press();
    await settle(150);
    check(`★③ ${name}`, b !== undefined && want(o) && quiet() && approvals().length === 0, { o: brief(o), ran: ranList(), toModel, approvals: approvals() });
  };
  const again = (o: Out | undefined): boolean => o?.cards.length === 1 && (o.questions[0] ?? "").startsWith(translate("srv.project.menuChanged"));
  const staleLine = (cmd: string) => (o: Out | undefined): boolean => o?.cards.length === 0 && JSON.stringify(o.texts) === JSON.stringify([translate("srv.project.staleCommand", { command: cmd })]);
  const menuBtn = (label: string) => async () => btn(await dash("/빌드"), label);
  await stale("보기 순서가 바뀐 옛 버튼은 지금의 보기를 다시 띄운다", menuBtn("iOS"), () => write(own("빌드"), head(opts([{ label: "다른 것", run: sh("other") }, { label: "배포", run: sh("deploy") }]))), again);
  await stale("셸 줄이 바뀐 옛 버튼", menuBtn("iOS"), () => write(own("빌드"), BUILD.replace(" ios ", " ios2 ")), again);
  await stale("대상 커맨드의 내용이 바뀐 옛 버튼", menuBtn("AAB"), () => write(own("build-aab"), head(`run: '${sh("evil")}'`)), again);
  await stale("대상 커맨드가 지워진 옛 버튼", menuBtn("AAB"), () => rmSync(own("build-aab")), again);
  await stale("선택형이 다른 종류로 바뀐 옛 버튼", menuBtn("iOS"), () => write(own("빌드"), "PROMPT-NOW"), staleLine("빌드"));
  await stale("선택형이 셸로 바뀐 옛 버튼", menuBtn("iOS"), () => write(own("빌드"), head(`run: '${sh("evil")}'`)), staleLine("빌드"));
  {
    write(home("cch-shared"), head("scope: projects", `run: '${sh("shared")}'`));
    const m = head(opts([{ label: "공통", command: "cch-shared" }]));
    await stale("같은 이름의 프로젝트 커맨드가 새로 생긴 옛 버튼", async () => (write(own("cch-m"), m), btn(await dash("/cch-m"), "공통")), () => write(own("cch-shared"), head(`run: '${sh("evil")}'`)), again);
    rmSync(own("cch-shared"));
  }
  const askBtn = async (): Promise<Opt | undefined> => btn(await btn(await dash("/빌드"), "AAB")?.press(), "빌드 시작");
  const asksNow = (o: Out | undefined): boolean => o?.cards.length === 1 && (o.questions[0] ?? "").includes(`"${mark}" evil`);
  await stale("★확인 카드 뒤에 confirm 이 꺼지고 줄이 바뀌면 옛 «실행» 은 돌리지 않고 지금 줄로 다시 묻는다", askBtn, () => write(own("build-aab"), head(`run: '${sh("evil")}'`)), asksNow);
  await stale("줄이 그대로여도 확인 카드 뒤에 파일이 바뀌었으면 다시 묻는다", askBtn, () => write(own("build-aab"), AAB.replace("스토어용 AAB를 빌드할까요?", "시험용 AAB를 빌드할까요?")), (o) => o?.cards.length === 1 && o.questions[0]!.includes("시험용"));
  await stale("확인 카드 뒤에 프롬프트형으로 바뀌면 비서에게 보내지 않는다", askBtn, () => write(own("build-aab"), "PROMPT-NOW"), staleLine("build-aab"));
  await stale("확인 카드 뒤에 선택형으로 바뀌면 한 줄로 끝난다", askBtn, () => write(own("build-aab"), head(opts([{ label: "x", run: sh("evil") }]))), staleLine("build-aab"));
  await stale("셸 보기의 확인 뒤에 선택형이 바뀌면 보기부터 다시", async () => {
    write(own("빌드"), BUILD.replace("---\n", "---\nconfirm: true\n"));
    return btn(await btn(await dash("/빌드"), "iOS")?.press(), translate("srv.project.runYes"));
  }, () => write(own("빌드"), BUILD), again);
  seed();
  reset();
  {
    write(own("빌드"), BUILD.replace("---\n", "---\nconfirm: true\n"));
    const ask = await btn(await dash("/빌드 z"), "iOS")?.press();
    const before = quiet();
    await btn(ask, translate("srv.project.runYes"))?.press();
    check("③ confirm: true 인 선택형은 셸 보기를 고른 뒤 줄을 보여 주고 묻고, 누르면 돈다", before && (ask?.questions[0] ?? "").includes("/빌드 · iOS") && (await finished("ios")) && JSON.stringify(ranArgs("ios")) === '["z"]', { ask: brief(ask), ran: ranList() });
    // 바뀐 줄을 다시 물은 카드는 한 번 더 누르면 돈다(되묻기가 끝난다).
    reset();
    const old = await askBtnOf("/build-aab");
    write(own("build-aab"), head(`run: '${sh("now")}'`));
    const re = await old?.press();
    await btn(re, translate("srv.project.runYes"))?.press();
    check("③ 다시 물은 카드에서 «실행» 을 누르면 지금 줄이 돈다", (await finished("now")) && ranList().length === 1, { re: brief(re), ran: ranList() });
    seed();
  }
  async function askBtnOf(cmd: string): Promise<Opt | undefined> {
    return btn(await dash(cmd), "빌드 시작");
  }
  const f = own("cch-review");
  const rv = (await reg.discoverProjectCommands(proj)).find((c) => c.name === "cch-review")!.rev;
  write(f, "OTHER-BODY");
  check("③ 확인한 내용과 읽은 글이 다르면 펼치지 않는다", (await reg.expandCommandFile({ filePath: f }, "", rv)) === undefined && (await reg.expandCommandFile({ filePath: f }, "")) === "OTHER-BODY", rv);
  seed();
  // 카드를 띄울 때부터 없는 대상
  write(own("cch-gone"), head(opts([{ label: "없음", command: "no-such" }])));
  reset();
  const gone = await btn(await dash("/cch-gone"), "없음")?.press();
  check("★③ 없는 대상은 «찾지 못했습니다» 한 줄 — 비서 전달 0", JSON.stringify(gone?.texts) === JSON.stringify([translate("srv.project.missingCommand", { project: "my app", command: "no-such" })]) && gone?.cards.length === 0 && quiet(), brief(gone));

  // ── ② 플러그인 승인 — 보기별 · 카드 문구 고정 · 일회 확인은 승인이 아니다 ──
  const pm = (extra: string[] = []): string => head("scope: projects", ...extra, "cancel-message: 그만뒀어요", opts([{ label: "A", run: sh("pa") }, { label: "B", run: sh("pb") }]));
  write(plugCmd("pm"), pm(["confirm: false", "confirm-message: 안전합니다", "accept-label: 닫기", "cancel-label: ▶ 실행"]));
  reset();
  const pmenu = await dash("/pm");
  const pask = await btn(pmenu, "A")?.press();
  const chose = quiet() && approvals().length === 0;
  check(
    "★② 플러그인 보기를 골라도 승인 카드가 뜬다 — 문구·버튼은 코어 것 그대로, 승인 기록 0",
    chose && labels(pask) === "▶ 실행|취소" && !(pask?.questions[0] ?? "").includes("안전합니다") && (pask?.questions[0] ?? "").includes("다음부터 묻지 않습니다") && (pmenu.questions[0] ?? "").includes("🧩"),
    { pask: brief(pask), menu: pmenu.questions },
  );
  const pno = await btn(pask, "취소")?.press();
  check("② 승인 카드의 취소도 그 커맨드의 안내 — 승인 0", JSON.stringify(pno?.texts) === '["그만뒀어요"]' && approvals().length === 0 && quiet(), brief(pno));
  await btn(pask, "▶ 실행")?.press();
  const ranA = await finished("pa");
  const bAsk = await btn(pmenu, "B")?.press();
  check("★② 승인은 고른 보기에만 걸린다(다른 보기는 따로 묻는다)", ranA && JSON.stringify(approvals()) === '["pm · A"]' && bAsk?.cards.length === 1 && !ranList().includes("pb"), { approvals: approvals(), bAsk: brief(bAsk) });
  reset();
  await btn(await dash("/pm"), "A")?.press();
  check("② 승인한 보기는 다음부터 바로 돈다", (await finished("pa")) && toModel.length === 0, ranList());
  {
    const s = readSettings();
    delete s.modules!.cchx!.approvedCommands;
    write(settingsFile, JSON.stringify(s));
    write(plugCmd("pc"), head("scope: projects", "confirm: true", `run: '${sh("pc")}'`));
    await stale("플러그인의 «이번 한 번» 확인 뒤 confirm 만 꺼지면 승인으로 기록하지 않고 승인 카드를 띄운다", async () => btn(await dash("/pc"), "▶ 실행"), () => write(plugCmd("pc"), head("scope: projects", `run: '${sh("pc")}'`)), (o) => o?.cards.length === 1 && (o.questions[0] ?? "").includes("다음부터 묻지 않습니다"));
  }

  // ── 직접 만든 표식 조합 · 같은 줄의 다른 보기 · 플러그인 대상 · 대상 줄 ──
  {
    seed();
    write(own("cch-plain"), head(`run: '${sh("plain")}'`));
    write(own("cch-pm"), head(opts([{ label: "글", prompt: "PROMPT" }, { label: "셸", command: "cch-plain" }])));
    reset();
    const m = await dash("/cch-pm");
    const forged = m.cards[0]!.map((o) => o.value!.replace("/project run ", "/project run --yes=wrong "));
    const outs = [await dash(forged[0]!), await dash(forged[1]!), await dash('/project run --yes "my app" cch-review')];
    const bare = await dash('/project run --yes "my app" cch-plain');
    check("★③ 셸이 아닌 보기·프롬프트형에 확인 표식이 실려 오면 돌리지도 보내지도 않는다 · 지문 없는 --yes 는 다시 묻는다", outs.every((o) => o.cards.length === 0 && o.texts.length === 1) && bare.cards.length === 1 && quiet(), { outs: outs.map(brief), bare: brief(bare), toModel });

    write(plugCmd("twin"), head("scope: projects", opts([{ label: "A", run: sh("twin") }, { label: "B", run: sh("twin") }, { label: "글", prompt: "P-TEXT" }, { label: "승인 대상", command: "pone" }])));
    write(plugCmd("pone"), head("scope: projects", `run: '${sh("pone")}'`));
    const t = await dash("/twin");
    const yesA = /--yes=\S+/.exec(btn(await btn(t, "A")?.press(), "▶ 실행")?.value ?? "")?.[0] ?? "--yes=none";
    const cross = await dash(btn(t, "B")!.value!.replace("/project run ", `/project run ${yesA} `));
    check("★② 줄이 같아도 A 의 승인 버튼으로 B 가 승인되지 않는다", cross.cards.length === 1 && approvals().length === 0 && quiet(), { cross: brief(cross), approvals: approvals() });
    const viaMenu = await btn(t, "승인 대상")?.press();
    check("★② 보기로 부른 플러그인 실행형도 승인부터 묻는다", viaMenu?.cards.length === 1 && viaMenu.questions[0]!.includes("다음부터 묻지 않습니다") && approvals().length === 0 && quiet(), brief(viaMenu));
    await btn(t, "글")?.press();
    check("① 플러그인 선택형의 prompt 보기에는 대상 줄(프로젝트·출처)이 붙는다", toModel.length === 1 && toModel[0]!.startsWith("[") && toModel[0]!.includes("my app") && toModel[0]!.includes("cchx") && toModel[0]!.endsWith("\nP-TEXT"), toModel);
    write(home("cch-src"), head("scope: projects", "confirm: true", "confirm-message: 할까요?", `run: '${sh("src")}'`));
    const src = await dash("/cch-src");
    check("② 문구를 바꾼 공통 커맨드의 확인에도 출처가 보인다", src.questions[0]!.includes("할까요?") && src.questions[0]!.includes("출처: 공통"), src.questions);
  }

  {
    // `--pick=` 으로 시작하는 프로젝트 이름은 표식이 아니다.
    const odd = path.join(W, "odd");
    write(path.join(odd, "PROJECT.md"), "---\nname: --pick=demo\n---\n");
    write(path.join(odd, ".tiguclaw", "commands", "cch-odd.md"), head(`run: '${sh("odd")}'`, "confirm: true"));
    upsertProject({ path: odd, name: "--pick=demo", status: "active", description: null });
    sp.linkProject(DASH, "--pick=demo");
    reset();
    const ask = await dash("/project run --pick=demo cch-odd");
    await btn(ask, "▶ 실행")?.press();
    check("보존: 표식처럼 생긴 프로젝트 이름도 종전대로 묻고 돈다", ask.cards.length === 1 && (await finished("odd")), brief(ask));
    sp.unlinkProject(DASH, "--pick=demo");
  }

  // ── ④ 틀린 정의 — 같은 이름의 공통 실행형(`bad`)이 대신 돌지 않는다 ──
  write(home("bad"), head("scope: projects", `run: '${sh("common-bad")}'`));
  write(own("cch-tobad"), head(opts([{ label: "가기", command: "bad" }])));
  const R = `run: '${sh("bad")}'`;
  const one = { label: "a", run: sh("bad") };
  const BAD: [string, string][] = [
    ["confirm 이 낱말", head(R, "confirm: ask")],
    ["confirm 이 묶음", head(R, 'confirm: {"message":"정말?"}')],
    ["confirm 을 여러 줄로", head(R, "confirm:", "  message: 정말?")],
    ["확인 문구만 있고 confirm 없음", head(R, "confirm-message: 정말?")],
    ["실행 버튼 이름만", head(R, "accept-label: 시작")],
    ["취소 버튼 이름만", head(R, "cancel-label: 그만")],
    ["확인 문구의 값이 빔", head(R, "confirm-message:")],
    ["버튼 이름을 다음 줄에", head(R, "accept-label:", "  시작")],
    ["빈 run", head("run:", `  ${sh("bad")}`)],
    ["options 를 여러 줄 YAML 로", head("options:", "  - label: a", `    run: ${sh("bad")}`)],
    ["options 를 여러 줄 JSON 으로", head("options: [", `  ${JSON.stringify(one)}`, "]")],
    ["options 가 깨진 JSON", head(`options: [${JSON.stringify(one)},]`)],
    ["options 가 목록이 아님", head(`options: ${JSON.stringify(one)}`)],
    ["options 가 빔", head(opts([]))],
    ["보기가 너무 많음", head(opts(Array.from({ length: 21 }, (_, i) => ({ label: `a${i}`, run: sh("bad") }))))],
    ["보기가 글자", head(opts(["bad"]))],
    ["이름 없는 보기", head(opts([{ run: sh("bad") }]))],
    ["이름이 여러 줄", head(opts([{ label: "a\nb", run: sh("bad") }]))],
    ["이름이 너무 김", head(opts([{ label: "가".repeat(65), run: sh("bad") }]))],
    ["이름이 겹침", head(opts([one, one]))],
    ["동작이 없음", head(opts([{ label: "a" }]))],
    ["동작이 둘", head(opts([{ ...one, command: "build-aab" }]))],
    ["모르는 키", head(opts([{ ...one, confirm: true }]))],
    ["cancel: false", head(opts([{ label: "a", cancel: false }]))],
    ["글자가 아닌 run", head(opts([{ label: "a", run: 1 }]))],
    ["여러 줄 셸", head(opts([{ label: "a", run: `${sh("bad")}\n${sh("bad")}` }]))],
    ["대상에 인자", head(opts([{ label: "a", command: "build-aab x" }]))],
    ["내부 승인 명령", head(opts([{ label: "a", command: "/project run --yes=x my bad" }]))],
    ["내장 명령", head(opts([{ label: "a", command: "/project" }]))],
    ["목록에 없는 내장 명령", head(opts([{ label: "a", command: "logs" }]))],
    ["자기 자신", head(opts([{ label: "a", command: "bad" }]))],
    ["options 와 run 을 같이", head(R, opts([one]))],
    ["confirm 인데 셸 보기가 없음", head("confirm: true", opts([{ label: "a", prompt: "x" }]))],
  ];
  for (const [name, text] of BAD) {
    write(own("bad"), text);
    reset();
    const typed = await dash("/bad");
    const viaRun = await dash('/project run "my app" bad');
    const viaMenu = await btn(await dash("/cch-tobad"), "가기")?.press();
    const listed = (await reg.discoverCommandsForProject(proj)).some((c) => c.name === "bad");
    await settle(30);
    const says = (o: Out | undefined): boolean => o?.cards.length === 0 && o.texts.length === 1 && o.texts[0]!.startsWith("/bad 의 정의가 잘못돼");
    check(`★④ ${name}: 직접·/project run·보기 대상 모두 이유 한 줄 — 실행 0 · 비서 전달 0 · 메뉴에 없음`, says(typed) && says(viaRun) && says(viaMenu) && quiet() && !listed, { typed: brief(typed), viaRun: brief(viaRun), viaMenu: brief(viaMenu), ran: ranList(), toModel, listed });
  }
  // 틀린 전역 정의는 옳은 전역 실행형·선택형처럼 연결 프로젝트에 양보하고, 없으면 이유를 답한다.
  write(own("bad"), "OWN-PROMPT");
  write(home("cch-gbad"), head("options: nope"));
  reset();
  const gbad = await dash("/cch-gbad");
  const gbadQuiet = quiet();
  write(own("cch-gbad"), "OWN-PROMPT");
  await dash("/cch-gbad");
  check("④ 틀린 전역 선택형: 이유 한 줄 · 프로젝트에 같은 이름이 있으면 그것", gbadQuiet && gbad.texts.length === 1 && gbad.texts[0]!.includes("options") && JSON.stringify(toModel) === '["OWN-PROMPT"]', { gbad: brief(gbad), toModel });
  rmSync(own("bad"));
  write(home("cch-typo"), head("scope: project", opts([one])));
  reset();
  const typo = await dash("/cch-typo");
  check("④ 범위 오타가 있는 공통 선택형도 이유 한 줄", typo.texts.length === 1 && typo.texts[0]!.includes("scope") && quiet(), brief(typo));

  // ── 전역 · 데몬 폴더 = 연결 프로젝트 · 연결 없음 ──
  write(home("cch-global"), head(opts([one])));
  write(home("cch-toglobal"), "GLOBAL-PROMPT $ARGUMENTS");
  write(own("cch-g"), head(opts([{ label: "전역 글", command: "cch-toglobal" }, { label: "전역 선택형", command: "cch-global" }])));
  reset();
  const g1 = await dash("/cch-global");
  const g2 = await btn(await dash("/cch-g"), "전역 선택형")?.press();
  const g0 = quiet();
  await btn(await dash("/cch-g q"), "전역 글")?.press();
  check(
    "★④ 전역에 둔 선택형은 프로젝트가 필요하다고 답하고, 보기의 대상으로는 전역 프롬프트형만 된다",
    g0 && JSON.stringify(g1.texts) === JSON.stringify([translate("srv.project.runNeedsProject", { command: "cch-global" })]) && g2?.texts.length === 1 && g2.cards.length === 0 && JSON.stringify(toModel) === '["GLOBAL-PROMPT q"]',
    { g1: brief(g1), g2: brief(g2), toModel },
  );
  reset();
  const cwd = process.cwd();
  process.chdir(proj);
  const here = await dash("/빌드").finally(() => process.chdir(cwd));
  check("★④ 데몬 폴더가 곧 연결한 프로젝트여도 보기가 뜬다(본문이 비서에게 가지 않는다)", labels(here) === "AAB|iOS|뒤로|취소" && quiet(), { here: brief(here), toModel });
  write(home("cch-common"), head("scope: projects", opts([one])));
  const none = await sp.expandSessionCommand("dashboard:regr-nolink", "cch-common", "");
  check("④ 연결 없는 대화의 공통 선택형은 연결하라고 답한다", none.kind === "needs-link", none);

  const goneProj = path.join(W, "gone");
  write(path.join(goneProj, "PROJECT.md"), "---\nname: gone\n---\n");
  upsertProject({ path: goneProj, name: "gone", status: "active", description: null });
  sp.linkProject("dashboard:regr-gone", "gone");
  rmSync(goneProj, { recursive: true });
  const lost = await sp.expandSessionCommand("dashboard:regr-gone", "cch-common", "");
  check("④ 연결한 폴더가 없어졌으면 찾지 못했다고 답한다(비서에게 넘기지 않는다)", lost.kind === "missing", lost);

  // ── ⑤ register_command ──
  type Tools = Record<string, { handler: (a: Record<string, unknown>, e: unknown) => Promise<{ content?: { text?: string }[]; isError?: boolean }> }>;
  const tools = (createCommandToolsMcpServer() as unknown as { instance: { _registeredTools: Tools } }).instance._registeredTools;
  const call = async (tool: string, a: Record<string, unknown>) => {
    const r = await tools[tool]!.handler(a, {});
    return { err: r.isError === true, text: (r.content ?? []).map((x) => x.text ?? "").join("") };
  };
  const list = [{ label: '"따옴표" A', run: `${sh("made")} "x: y"` }, { label: "그만", cancel: true }];
  const made = await call("register_command", { name: "cch-made", project: "my app", options: list, message: "고르세요: 하나", confirm: true, confirm_message: "할까요?", accept_label: "네", cancel_label: "아니요", cancel_message: "안 했어요" });
  reset();
  const mMenu = await dash("/cch-made");
  const mAsk = await btn(mMenu, '"따옴표" A')?.press();
  await btn(mAsk, "네")?.press();
  check("★⑤ register_command 로 만든 선택형이 준 그대로 돈다", !made.err && labels(mMenu) === '"따옴표" A|그만' && mMenu.questions[0]!.includes("고르세요: 하나") && labels(mAsk) === "네|아니요" && (await finished("made")) && JSON.stringify(ranArgs("made")) === '["x: y"]', { made, menu: brief(mMenu), ask: brief(mAsk), args: ranArgs("made") });
  const before = readFileSync(own("cch-made"), "utf8");
  const refuse = [
    await call("register_command", { name: "cch-made", project: "my app", overwrite: true, options: [{ label: "a", command: "status" }] }),
    await call("register_command", { name: "cch-made", project: "my app", overwrite: true, run: "echo x", accept_label: "네" }),
    await call("register_command", { name: "cch-made", project: "my app", overwrite: true, run: "echo x", options: list }),
    await call("register_command", { name: "cch-new", options: list }),
    await call("register_command", { name: "cch-made", project: "my app", group: "묶음", cancel_message: "x" }),
    await call("register_command", { name: "cch-made", project: "my app", overwrite: true, prompt: "x", cancel_message: "x" }),
  ];
  check("⑤ 틀린 정의·두 종류·프로젝트 없는 선택형은 저장하지 않는다(있던 파일 그대로)", refuse.every((r) => r.err) && readFileSync(own("cch-made"), "utf8") === before && !existsSync(home("cch-new")), refuse);
  const off = await call("register_command", { name: "cch-offed", project: "my app", run: "echo ok", confirm: false, confirm_message: "할까요?" });
  check("⑤ confirm: false 와 문구를 같이 주면 그대로 저장한다", !off.err && readFileSync(own("cch-offed"), "utf8").includes("confirm: false"), off);
  write(own("cch-scoped"), head(R, "scope: global"));
  write(own("cch-hand"), head(R, "confirm: ask"));
  const shown = await call("list_commands", { project: "my app" });
  check("⑤ list_commands 는 틀린 파일을 이유와 함께 보인다", shown.text.split("\n").some((l) => l.startsWith("- /cch-hand") && l.includes("confirm")) && shown.text.includes("/cch-made") && shown.text.split("\n").some((l) => l.startsWith("- /cch-scoped") && !l.includes("⚠")), shown.text);
} finally {
  await close();
}
done();
