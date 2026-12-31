// 자식: 실행 확인 카드의 «취소»·«실행» 을 두 채널의 실제 입구로 누른다(부모 `project-confirm-cancel.ts`).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertIsolated } from "./_framework.js";
import { childCollector } from "./_child-checks.js";
import { settle } from "./_fake-telegram.js";
import { openSlashChannels, until, type Opt, type Out } from "./_slash-channels.js";

assertIsolated();
process.env.TIGUCLAW_DISABLE_ENV_FILE = "1";
process.env.TIGUCLAW_HOME = mkdtempSync(path.join(process.env.TIGUCLAW_HOME!, "pcc-"));
const W = mkdtempSync(path.join(process.env.TIGUCLAW_HOME, "work-"));
const { check, done } = childCollector();

const { initStore } = await import("../../store/sessions.js");
const { upsertProject } = await import("../../store/projects.js");
const sp = await import("../../core/session-projects.js");
const pc = await import("../../core/entry/project-command.js");
const { isEphemeralCommandText } = await import("../../core/entry/command-registry.js");
const { getPaths } = await import("../../core/paths.js");
const { getEventBus } = await import("../../core/eventbus.js");
const mgr = await import("../../core/plugins/manager.js");
const { translate } = await import("../../core/i18n.js");
initStore();
const bus = getEventBus();
mgr.initPluginManager({ bus, channels: [], serviceStops: [] });

const write = (file: string, text: string): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
// 프로젝트의 확인형 `careful` · 플러그인 공통 `papp`(처음 한 번 승인) — 돌면 표식 파일만 남긴다.
const proj = path.join(W, "pcc");
write(path.join(proj, "PROJECT.md"), "---\nname: pcc\n---\n");
const mark = path.join(W, "mark.cjs");
write(mark, "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'ran-' + process.argv[2]), '1');");
const line = (name: string): string => `run: '"${process.execPath}" "${mark}" ${name}'`;
write(path.join(proj, ".tiguclaw", "commands", "careful.md"), `---\nconfirm: true\n${line("careful")}\n---\n`);
upsertProject({ path: proj, name: "pcc", status: "active", description: null });
const plug = path.join(getPaths().commonPlugins, "pccx");
write(
  path.join(plug, "package.json"),
  JSON.stringify({ name: "pccx", private: true, type: "module", tiguclaw: { schemaVersion: 1, kind: ["service"], name: "pccx", entry: "./index.mjs" } }),
);
write(path.join(plug, "index.mjs"), "export default class P { async startService() {} async stop() {} };\n");
write(path.join(plug, "commands", "papp.md"), `---\nscope: projects\n${line("papp")}\n---\n`);
const ran = (name: string): boolean => existsSync(path.join(W, `ran-${name}`));

type Settings = { locale?: string; modules?: Record<string, { approvedCommands?: Record<string, string> }> };
const readSettings = (): Settings => JSON.parse(readFileSync(getPaths().settings, "utf8")) as Settings;
const setLocale = (locale: string): void => write(getPaths().settings, JSON.stringify({ ...(existsSync(getPaths().settings) ? readSettings() : {}), locale }));
const approved = (): boolean => readSettings().modules?.pccx?.approvedCommands?.papp !== undefined;

const { entries, dashboard, telegram, DASH, toModel, telegramThread, close } = await openSlashChannels("confirm-cancel");

const brief = (o: Out | undefined) => o && { texts: o.texts, kept: o.kept, cards: o.cards.map((c) => c.map((x) => x.label)) };
const pick = (o: Out, key: string): Opt | undefined => o.cards[0]?.find((x) => x.label === translate(key));

try {
  setLocale("ko");
  await mgr.installHomePlugin("pccx");
  const TG = await telegramThread();
  sp.linkProject(DASH, "pcc");
  sp.linkProject(TG, "pcc");

  for (const entry of entries) {
    const tk = entry === dashboard ? DASH : TG;
    // ① 취소 — 종류 × 언어. 문구는 카탈로그를 거치지 않고 적는다(키 누락·언어 뒤바뀜도 보인다).
    for (const [locale, line1] of [["ko", "취소했어요"], ["en", "Cancelled."]] as const) {
      setLocale(locale);
      for (const [cmd, what] of [["careful", "실행 확인"], ["papp", "플러그인 승인 확인"]] as const) {
        toModel.length = 0;
        const asked = await entry.send(`/${cmd}`);
        const cancel = pick(asked, "srv.project.cancel");
        const out = await cancel?.press();
        await settle(200);
        // 텔레그램은 누른 값을 사용자 발화처럼 먼저 되비춘다(채널 공통) — 그 한 줄을 뺀 나머지가 답이다.
        const answers = entry === telegram ? out?.texts.slice(1) : out?.texts;
        check(
          `★${entry.name}·${what}·${locale}: 취소 = «${line1}» 한 줄 · 새 카드 0 · 실행 0 · 승인 기록 0 · 비서 전달 0 · 명령과 답이 함께 기록에서 빠진다`,
          asked.cards.length === 1 && out !== undefined && JSON.stringify(answers) === JSON.stringify([line1]) && out.cards.length === 0 && out.kept === 0 &&
              (cancel?.value === undefined || isEphemeralCommandText(cancel.value)) &&
            !ran(cmd) && !approved() && pc.listProjectRuns().length === 0 && toModel.length === 0,
          { asked: brief(asked), out: brief(out), ran: ran(cmd), approved: approved(), toModel },
        );
      }
    }
    setLocale("ko");
    // ② 취소한 뒤 다시 불러 «실행» — 종전대로 돈다. 플러그인은 승인도 기록된다.
    for (const cmd of ["careful", "papp"]) {
      const asked = await entry.send(`/${cmd}`);
      const yes = await pick(asked, "srv.project.runYes")?.press();
      const ok = await until(() => ran(cmd) && pc.listProjectRuns().length === 0);
      check(`${entry.name}·${cmd}: 다시 불러 «실행» 을 누르면 돈다(플러그인은 승인 기록)`, asked.cards.length === 1 && ok && (cmd !== "papp" || approved()), { asked: brief(asked), yes: brief(yes), ok });
      rmSync(path.join(W, `ran-${cmd}`), { force: true });
    }
    const s = readSettings(); // 다음 채널도 처음 승인부터
    delete s.modules!.pccx!.approvedCommands;
    write(getPaths().settings, JSON.stringify(s));
    // 무엇이 붙든 취소다 — 없는 프로젝트·커맨드를 가리켜도 한 줄로 끝난다(카드가 뜬 뒤 파일이 지워진 경우).
    const extra = await entry.send("/project cancel pcc nope");
    check(`${entry.name}: 못 찾는 커맨드를 가리키는 취소도 기본 문구 한 줄`, JSON.stringify(extra.texts) === JSON.stringify(["취소했어요"]) && extra.cards.length === 0, brief(extra));
    // ③ 연결 해제 확인의 취소는 종전대로 목록 카드로 — 연결은 유지
    const unlink = await entry.send("/project unlink pcc");
    const back = await pick(unlink, "srv.project.cancel")?.press();
    check(
      `${entry.name}: 연결 해제 확인의 취소는 그대로 프로젝트 목록으로 돌아가고 연결은 유지`,
      back?.cards.length === 1 && back.cards[0]!.some((x) => x.label.includes("pcc")) && sp.linkedProjects(tk).length === 1,
      { unlink: brief(unlink), back: brief(back) },
    );
  }
} finally {
  await close();
}
done();
