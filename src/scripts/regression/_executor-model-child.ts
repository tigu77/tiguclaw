/** `gemini-connect` 의 자식 — 실행기를 모델 목록에 올리고 내리기(`core/plugins/executor-model.ts`). 기본 모델이 몰래 바뀌지 않는다. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { check, done, home, rt } from "./_executor-harness.js";
import { connectExecutorModel, disconnectExecutorModel, executorModel } from "../../core/plugins/executor-model.js";
import { effectiveDefaultProfileName, isSelectableProfile, resolveModelProfiles, setResolvedProfileColor } from "../../core/llm-runtime/builtin-profiles.js";
import { countHomeModelProfiles, getDefaultProfileName, loadModelProfiles } from "../../core/settings.js";

const file = path.join(home, "settings.json");
const write = (o: unknown): void => { if (o === undefined) rmSync(file, { force: true }); else writeFileSync(file, typeof o === "string" ? o : JSON.stringify(o)); };
const read = (): { models?: Record<string, never> } & Record<string, unknown> => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}) as never;
const claude = (on: boolean): void => { if (on) process.env.ANTHROPIC_API_KEY = "k"; else delete process.env.ANTHROPIC_API_KEY; };
const add = () => connectExecutorModel("antigravity", { name: "gemini", model: "gemini-4-neon", description: "G" });
const base = (cwd?: string): string => rt.resolveModelSpecs(undefined, cwd).map(rt.specLabel).join();
const ag = { adapter: "plugin:antigravity" };
const mine = { pool: ["anthropic:mine"] };

{
  const wrong: unknown[] = [];
  const same = (name: string, before: unknown, cwd?: string): void => {
    write(before);
    const was = base(cwd);
    const { profile } = add();
    const now = base(cwd);
    const back = (disconnectExecutorModel("antigravity"), JSON.stringify(read()));
    if (was === "" || was !== now || profile === undefined || back !== JSON.stringify(before ?? {})) wrong.push({ name, was, now, profile, back });
  };
  claude(true);
  same("설정 없음", undefined);
  same("다른 설정만", { theme: "x", hooks: { a: 1 } });
  for (const d of ["default", "gone", "gemini", "auto"]) same(`프로필 0개, 기본이 ${d}`, { models: { default: d } });
  same("사용자 프로필", { models: { profiles: { high: mine } } });
  same("사용자 프로필 + 유효한 기본", { models: { default: "b", profiles: { a: { pool: ["anthropic:a"] }, b: mine } } });
  same("사용자 프로필 + 끊어진 기본이 gemini", { models: { default: "gemini", profiles: { a: mine } } });
  same("사용자 프로필의 끊어진 fallback 이 gemini", { models: { profiles: { a: { ...mine, fallback: "gemini" } } } });
  check("연결해도 쓰던 기본 모델이 그대로고, 해제하면 파일이 처음과 같다", wrong.length === 0, wrong);

  write({ models: { profiles: { a: { ...mine, fallback: "gemini" } } } });
  add();
  check("끊어진 fallback 이 되살아나지 않는다", rt.resolveModelChain("a").length === 1, rt.resolveModelChain("a").map((p) => p.map(rt.specLabel)));

  // 프로젝트에만 프로필이 있을 때 — 프로필이 없는 다른 폴더의 기본도 그대로다.
  const proj = path.join(home, "proj");
  mkdirSync(path.join(proj, ".tiguclaw"), { recursive: true });
  mkdirSync(path.join(home, "other"), { recursive: true });
  writeFileSync(path.join(proj, ".tiguclaw", "settings.json"), JSON.stringify({ models: { profiles: { p: { pool: ["anthropic:p"] } } } }));
  const other = path.join(home, "other");
  write(undefined);
  process.chdir(proj);
  const before = [base(proj), base(other)];
  add();
  const after = [base(proj), base(other)];
  process.chdir(home);
  check("프로젝트에만 프로필이 있어도 두 폴더의 기본이 모두 그대로다", before.join("|") === after.join("|") && before[0] !== before[1], { before, after });

  write({ models: { profiles: { high: { pool: ["anthropic:high"] } } } });
  add();
  const o = read() as unknown as { models: { profiles: Record<string, unknown> } };
  delete o.models.profiles.high;
  write(o);
  check("연결한 뒤 자기 프로필을 지우면 전처럼 자동 조립으로 돌아간다(Gemini 가 아니라)", base().startsWith("anthropic:claude"), base());
}
{
  claude(true);
  write(undefined);
  add();
  const names = Object.keys(resolveModelProfiles().profiles).sort().join();
  const inFile = Object.keys((read().models as unknown as { profiles: object }).profiles).join();
  check("자동 조립은 목록에 `auto` 로 보이고 고를 수 있지만 파일에는 적히지 않는다", names === "auto,gemini" && inFile === "gemini" && isSelectableProfile("auto") && isSelectableProfile("gemini") && effectiveDefaultProfileName() === "auto" && countHomeModelProfiles() === 0, { names, inFile });
  const painted = setResolvedProfileColor("auto", "#112233");
  check("`auto` 의 색은 빌트인 색 칸에 적힌다(프로필로 굳지 않는다)", painted && loadModelProfiles().auto?.color === "#112233" && Object.keys((read().models as unknown as { profiles: object }).profiles).join() === "gemini", read());
  check("Gemini 가 안 되면 자동 조립으로 이어진다", rt.resolveModelChain("gemini").map((p) => rt.specLabel(p[0]!).split(":")[0]).join() === "gemini,anthropic", rt.resolveModelChain("gemini"));
}
{
  claude(false);
  write({ models: { default: "gone" } });
  add();
  const only = getDefaultProfileName();
  claude(true);
  check("다른 모델이 없으면 Gemini 가 기본이고, 나중에 다른 인증이 생겨도 그대로다", only === "gemini" && getDefaultProfileName() === "gemini" && base() === "gemini:gemini-4-neon", { only, now: base() });
  disconnectExecutorModel("antigravity");
  check("해제하면 우리가 적은 기본도 사라진다", (read().models as unknown as { default?: string } | undefined)?.default === undefined && base().startsWith("anthropic:"), read());
}
{
  claude(true);
  write({ models: { providers: { gemini: { adapter: "openai", baseURL: "http://127.0.0.1:1/v1" } }, profiles: { gemini: mine, "gemini-2": "깨진 모양" } } });
  const r = add();
  const p = (read().models as unknown as { providers: Record<string, unknown>; profiles: Record<string, unknown> });
  check("같은 이름이 있으면(읽히지 않는 것도) 덮지 않고 다른 이름으로 더한다", r.provider === "gemini-2" && r.profile === "gemini-3" && JSON.stringify(p.profiles.gemini) === JSON.stringify(mine) && p.profiles["gemini-2"] === "깨진 모양", { r, p });

  write({ models: { providers: { google: ag, ag }, profiles: { mine: { pool: ["anthropic:x", "ag:gemini-helium"] } } } });
  const text = readFileSync(file, "utf8");
  const have = add();
  const off = disconnectExecutorModel("antigravity");
  check("손으로 이미 등록한 사람의 것은 그대로 쓰고, 해제도 지우지 않는다", have.provider === "ag" && have.profile === "mine" && !off.removed && off.kept && readFileSync(file, "utf8") === text, { have, off });

  const kept: unknown[] = [];
  const keep = (name: string, change: (m: { profiles: Record<string, { pool: string[] }>; providers: object }, root: Record<string, unknown>) => void, wantProfile: boolean): void => {
    write(undefined);
    add();
    const root = read() as unknown as { models: { profiles: Record<string, { pool: string[] }>; providers: object } } & Record<string, unknown>;
    change(root.models, root);
    write(root);
    const r2 = disconnectExecutorModel("antigravity");
    if (!r2.kept || executorModel("antigravity")?.provider !== "gemini" || (loadModelProfiles().gemini !== undefined) !== wantProfile) kept.push({ name, r2, now: read() });
  };
  keep("우리 프로필에 다른 모델을 더함", (m) => { m.profiles.gemini!.pool.push("anthropic:x"); }, true);
  keep("다른 프로필에서 Gemini 를 씀", (m) => { m.profiles.mine = { pool: ["gemini:gemini-helium"] }; }, false);
  keep("게이트웨이가 씀", (_m, root) => { root.gateway = { models: ["gemini:gemini-4-neon"] }; }, false);
  check("사용자가 쓰고 있는 것은 해제해도 남긴다", kept.length === 0, kept);
}
{
  const wrong: unknown[] = [];
  for (const bad of ["{ 깨짐", { models: [] }, { models: { profiles: "x" } }, { models: { providers: [] } }]) {
    write(bad);
    const was = readFileSync(file, "utf8");
    let threw = false;
    try { add(); } catch { threw = true; }
    if (!threw || readFileSync(file, "utf8") !== was) wrong.push(bad);
  }
  check("깨졌거나 모르는 모양의 설정에는 쓰지 않는다", wrong.length === 0, wrong);
}
done();
