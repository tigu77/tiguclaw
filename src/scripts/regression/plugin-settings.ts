/**
 * 회귀: **플러그인 설정 — 선언은 값이고, 화면은 그 값에서 생긴다** (2026-08-28, §D).
 *
 * 지키는 것 다섯:
 *  ① **모르는 type 을 거부한다** — 화면이 못 그리는 종류를 받으면 선언은 있는데 아무것도
 *     안 생기고, 작성자는 자기가 뭘 잘못했는지 모른다(`readNeeds` 와 같은 규범).
 *  ② **나쁜 칸 하나가 나머지를 안 죽인다** — 통째로 거부하면 오타 하나에 설정이 다 사라진다.
 *  ③ ★**secret 은 파일에 안 들어간다** — 이 레코드는 화면에 뿌려지고 백업에 들어간다.
 *     쓰기 문이 거절하고, 화면엔 있다/없다만 간다.
 *  ④ **런타임은 자기 몫만 본다** — 선언에 없는 키는 파일에 남아 있어도 안 흘러든다.
 *  ⑤ ★**화면이 행을 손으로 짓지 않는다** — `view-plugins.js` 에 플러그인 이름이 없어야
 *     플러그인이 늘어도 그 파일을 안 고친다([[feedback_hand_maintained_lists]]).
 *  ⑥ **동작 결과 토스트 = 실제 성공**(2026-12-04) — 화면의 `pluginAction` 과 홈 위젯 스위치 처리기를 그대로 꺼내 응답 여러 모양으로 부른다.
 *     «완료» 는 HTTP 성공 + 본문 `ok:true` 일 때만이다 — 비 JSON·`ok` 없는 오류(프록시 502 등)를 «완료» 로 띄우면 실패한 변경을 성공이라 말한다.
 *
 * 등급: ①~④·⑥은 **동작**(순수 함수·파일·화면 함수를 실제로 실행), ⑤는 소스 대조.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import { getPaths } from "../../core/paths.js";
import {
  effectiveSettings,
  readSettingsSpec,
  secretEnvName,
  settingsForClient,
  writePluginSetting,
  type PluginSettingSpec,
} from "../../core/plugins/settings.js";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export const check: RegressionCheck = {
  name: "plugin-settings",
  guards:
    "플러그인이 설정을 가질 길이 없던 것 + 그 길을 열면서 생기는 셋: 화면이 못 그리는 type 을 받아 선언만 남는 것 · secret 이 설정 파일(화면·백업)로 새는 것 · 화면이 플러그인마다 행을 손으로 지어 드리프트가 되는 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];

    // ── ① ② 선언 검사 (순수) ─────────────────────────────────────────────
    const v = readSettingsSpec([
      { key: "units", type: "enum", values: ["c", "f"], default: "c" },
      { key: "apiKey", type: "secret" },
      { key: "nope", type: "date" }, // 화면이 못 그린다(`color` 는 2026-12-01 부터 그린다)
      { key: "units", type: "string" }, // 중복
      { key: "9bad", type: "string" }, // 이름 규칙 위반
      { key: "n", type: "number", default: "셋" }, // default 타입 불일치
      { key: "k", type: "secret", default: "sk-live" }, // secret 에 default
      { key: "e", type: "enum" }, // values 없음
    ]);
    out.push(
      assert(
        "★좋은 칸은 통과하고 나머지는 **각자** 떨어진다(오타 하나에 설정이 통째로 사라지지 않는다)",
        v.specs.length === 2 &&
          v.specs[0]?.key === "units" &&
          v.specs[1]?.key === "apiKey" &&
          v.problems.length === 6,
        `통과 ${v.specs.map((s) => s.key).join(",")} · 거부 ${v.problems.length}건`,
      ),
    );
    out.push(
      assert(
        "★모르는 type 을 거부하고 **아는 것을 말해준다**(집행·묘사 못 하는 선언은 안 받는다 — `readNeeds` 와 같은 규범)",
        v.problems.some((p) => p.includes("date") && p.includes("아는 것은") && p.includes("color")),
        v.problems.find((p) => p.includes("date")) ?? "없음",
      ),
    );
    out.push(
      assert(
        "★★`secret` 에는 default 를 못 둔다 — 열쇠를 코드(매니페스트)에 적게 하는 길을 아예 막는다",
        v.problems.some((p) => p.includes("secret") && p.includes("default")),
        v.problems.find((p) => p.includes("secret")) ?? "없음",
      ),
    );
    out.push(
      assert(
        "배열이 아니면 이유를 남긴다",
        readSettingsSpec({ units: "c" }).problems.length === 1,
        JSON.stringify(readSettingsSpec({ units: "c" }).problems),
      ),
    );

    // ── ③ ④ 값 읽기·쓰기 (동작 — 실제 파일) ──────────────────────────────
    const SPECS: PluginSettingSpec[] = [
      { key: "units", type: "enum", values: ["c", "f"], default: "c" },
      { key: "apiKey", type: "secret" },
      { key: "count", type: "number", default: 3 },
    ];
    const PLUGIN = "regr-settings";
    const dir = path.join(getPaths().commonPlugins, PLUGIN);
    mkdirSync(dir, { recursive: true });
    // 선언에 **없는** 키를 일부러 파일에 심어 둔다 — 흘러들면 안 된다.
    writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ units: "f", ghost: "남의 것", count: 9 }, null, 2),
      "utf8",
    );

    const eff = effectiveSettings(PLUGIN, SPECS);
    out.push(
      assert(
        "★런타임은 **선언된 키만** 본다 — 파일에 남은 옛 키가 조용히 흘러들지 않는다",
        eff.units === "f" && eff.count === 9 && !("ghost" in eff),
        JSON.stringify(eff),
      ),
    );

    delete process.env[secretEnvName(PLUGIN, "apiKey")];
    const noSecret = effectiveSettings(PLUGIN, SPECS);
    process.env[secretEnvName(PLUGIN, "apiKey")] = "sk-test";
    const withSecret = effectiveSettings(PLUGIN, SPECS);
    out.push(
      assert(
        "★secret 은 `.env` 에서만 온다 — 없으면 **키 자체가 없다**(빈 문자열이면 '설정됐는데 비었다' 로 오해한다)",
        !("apiKey" in noSecret) && withSecret.apiKey === "sk-test",
        `없을 때 ${JSON.stringify(noSecret)} · 있을 때 apiKey=${String(withSecret.apiKey)}`,
      ),
    );

    const client = settingsForClient(PLUGIN, SPECS, "home");
    const secretRow = client.find((c) => c.key === "apiKey");
    out.push(
      assert(
        "★★화면으로 나가는 값에 **secret 이 없다**(있다/없다만) — 이 응답은 브라우저에 그려지고 백업에 들어간다",
        secretRow?.hasSecret === true &&
          !("value" in (secretRow as unknown as Record<string, unknown>)) &&
          !JSON.stringify(client).includes("sk-test"),
        JSON.stringify(client),
      ),
    );
    delete process.env[secretEnvName(PLUGIN, "apiKey")];

    const wSecret = writePluginSetting(PLUGIN, SPECS, "apiKey", "sk-oops");
    const wUnknown = writePluginSetting(PLUGIN, SPECS, "ghost", "x");
    const wBadType = writePluginSetting(PLUGIN, SPECS, "units", "kelvin");
    const wOk = writePluginSetting(PLUGIN, SPECS, "units", "c");
    const afterWrite = JSON.parse(
      readFileSync(path.join(dir, "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    out.push(
      assert(
        "★★쓰기 문이 secret · 모르는 키 · 타입 불일치를 **거절하고 이유를 말한다**(그리고 파일엔 안 들어간다)",
        !wSecret.ok &&
          (wSecret.error ?? "").includes(".env") &&
          !wUnknown.ok &&
          !wBadType.ok &&
          wOk.ok &&
          afterWrite.units === "c" &&
          !("apiKey" in afterWrite) &&
          // ★모르는 키(`ghost`)는 파일에 **그대로 둔다** — 코어가 지우면 플러그인을 옛
          //  버전으로 되돌렸을 때 설정이 날아간다(정리≠삭제). 런타임에 안 흘러드는 것은
          //  위 ④가 이미 지킨다 — 노출을 막는 것과 파일을 지우는 것은 다른 판단이다.
          afterWrite.ghost === "남의 것",
        `secret=${wSecret.ok} unknown=${wUnknown.ok} badType=${wBadType.ok} ok=${wOk.ok} · 파일=${JSON.stringify(afterWrite)}`,
      ),
    );
    out.push(
      assert(
        "지우면 기본값으로 돌아간다(비우기를 별도 동사로 두지 않는다 — 같은 판단이 두 곳이 된다)",
        writePluginSetting(PLUGIN, SPECS, "count", undefined).ok &&
          effectiveSettings(PLUGIN, SPECS).count === 3,
        String(effectiveSettings(PLUGIN, SPECS).count),
      ),
    );

    // ── ⑤ 화면이 손으로 행을 짓지 않는다 (소스) ───────────────────────────
    const view = readFileSync(
      path.join(REPO, "packages/dashboard/js/view-plugins.js"),
      "utf8",
    );
    const named = ["weather", "map", "scheduler", "telegram"].filter((n) =>
      new RegExp(`["'\`]${n}["'\`]`).test(view),
    );
    out.push(
      assert(
        "★★설정 화면에 **플러그인 이름이 없다** — 있으면 플러그인이 늘 때마다 이 파일을 고쳐야 하고, 그게 곧 드리프트다",
        named.length === 0,
        named.length === 0 ? "이름 0개(선언에서 생성)" : `★박힌 이름: ${named.join(", ")}`,
      ),
    );
    out.push(
      assert(
        "★화면이 secret 값을 그리려 하지 않는다(있다/없다 행만)",
        /hasSecret/.test(view) && !/spec\.value.*secret|secret.*spec\.value/.test(view),
        `hasSecret 사용=${/hasSecret/.test(view)}`,
      ),
    );

    // 매니페스트 실물 — 첫 소비자가 실제로 선언했나.
    // ★**예제 플러그인은 배포본에 없다**(2026-08-29, 제공자 약관 때문에 제외). dev 에서만
    //  돌고, 건너뛰는 사실을 증거란에 남긴다(조용한 면제 금지).
    const wpkgPath = path.join(REPO, "plugins/weather/package.json");
    const wv = existsSync(wpkgPath)
      ? readSettingsSpec(
          (JSON.parse(readFileSync(wpkgPath, "utf8")) as { tiguclaw?: { settings?: unknown } })
            .tiguclaw?.settings,
        )
      : null;
    out.push(
      assert(
        "첫 소비자(weather)의 선언이 실제로 통과한다 — 선언만 있고 아무도 안 쓰는 기능이 아니다",
        wv === null || (wv.problems.length === 0 && wv.specs.some((s) => s.key === "units")),
        wv === null ? "예제 플러그인 없음(배포본) — 대상 없음" : JSON.stringify(wv),
      ),
    );

    if (existsSync(dir)) {
      // 검사가 만든 것은 검사가 치운다(격리 홈이라 지워도 안전).
      writeFileSync(path.join(dir, "settings.json"), "{}\n", "utf8");
    }
    // ── ⑥ 동작 결과 토스트 = 실제 성공 판정 (동작 — 화면 코드의 그 함수를 꺼내 실행) ──────────
    //  `pluginAction`(설정 저장·켜기·끄기·설치·제거)과 홈 위젯 스위치 — 둘 다 «HTTP 성공 + 본문 `ok:true`» 일 때만 «완료».
    {
      const sf = ts.createSourceFile("view-plugins.js", view, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      let init: string | undefined;
      let widgetClick: string | undefined;
      const visit = (n: ts.Node): void => {
        if (init === undefined && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "pluginAction" && n.initializer)
          init = n.initializer.getText(sf);
        if (
          widgetClick === undefined && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "addEventListener" && n.expression.expression.getText(sf) === "tg" &&
          n.arguments.length === 2 && ts.isStringLiteral(n.arguments[0]!) && n.arguments[0]!.text === "click"
        )
          widgetClick = n.arguments[1]!.getText(sf);
        ts.forEachChild(n, visit);
      };
      visit(sf);
      type Res = { ok: boolean; json: () => Promise<unknown> };
      const body = (status: number, b: unknown): Res => ({ ok: status >= 200 && status < 300, json: async () => b });
      const notJson = (status: number): Res => ({ ok: status >= 200 && status < 300, json: async () => { throw new SyntaxError("Unexpected token <"); } });
      const cases: Array<{ label: string; action: string; fetch: () => Promise<Res>; want: boolean }> = [
        { label: "저장 200 ok:true", action: "set-setting", fetch: async () => body(200, { ok: true }), want: true },
        { label: "저장 200 ok:true+restart", action: "set-setting", fetch: async () => body(200, { ok: true, restartNeeded: true }), want: true },
        { label: "켜기 200 ok:true", action: "enable", fetch: async () => body(200, { ok: true }), want: true },
        { label: "끄기 200 ok:true", action: "disable", fetch: async () => body(200, { ok: true }), want: true },
        { label: "제거 200 ok:true", action: "remove", fetch: async () => body(200, { ok: true }), want: true },
        { label: "저장 400 ok:false+key", action: "set-setting", fetch: async () => body(400, { ok: false, reason: "x", reasonKey: "plugins.reason.badValueType" }), want: false },
        { label: "저장 400 ok 없음", action: "set-setting", fetch: async () => body(400, { error: "name required" }), want: false },
        { label: "끄기 502 ok 없음(프록시)", action: "disable", fetch: async () => body(502, { error: "bridge unreachable" }), want: false },
        { label: "제거 500 비 JSON", action: "remove", fetch: async () => notJson(500), want: false },
        { label: "저장 200 ok 없음", action: "set-setting", fetch: async () => body(200, {}), want: false },
        { label: "설치 500 + ok:true 충돌", action: "install", fetch: async () => body(500, { ok: true }), want: false },
        { label: "저장 전송 실패", action: "set-setting", fetch: async () => { throw new Error("offline"); }, want: false },
      ];
      const seen: string[] = [];
      let allMatch = init !== undefined;
      for (const c of cases) {
        if (init === undefined) break;
        const kinds: string[] = [];
        const told: unknown[] = []; // 입력창 위 자리에 알린 것 — 끄기·제거는 뗄 대상, 켜기·설치는 다시 읽기, 설정 저장·실패는 없음
        const fn = vm.runInNewContext(`(${init})`, {
          pluginsState: { busy: "" }, renderPluginsView: () => {}, fetchPlugins: async () => true, needsText: () => "",
          i18n: (k: string) => k, showToast: (_m: string, kind: string) => kinds.push(kind), fetch: c.fetch, JSON,
          window: { composerWidgetsChanged: (gone?: (w: { type: string }) => boolean) => told.push(gone ? [gone({ type: "computer-use/a" }), gone({ type: "computer-use-2/a" })] : "reload") },
        }) as (a: string, n: string, e?: unknown) => Promise<boolean>;
        const got = await fn(c.action, "computer-use", c.action === "set-setting" ? { key: "indicatorColor", value: "#123456" } : undefined);
        const tell = !c.want || c.action === "set-setting" ? [] : c.action === "enable" || c.action === "install" ? ["reload"] : [[true, false]];
        const ok = got === c.want && kinds.length === 1 && kinds[0] === (c.want ? "good" : "bad") && JSON.stringify(told) === JSON.stringify(tell);
        if (!ok) allMatch = false;
        seen.push(`${c.label}: 반환=${String(got)} 토스트=${kinds.join("+") || "없음"} 자리알림=${JSON.stringify(told)}${ok ? "" : " ★"}`);
      }
      out.push(
        assert(
          "★⑥ 플러그인 동작 결과 토스트가 실제 성공과 같다 — HTTP 성공이면서 본문 `ok:true` 일 때만 «완료»(good)·반환 true, 거절·`ok` 없는 응답·비 JSON·HTTP 실패와 본문 충돌·전송 실패는 실패(bad)·반환 false(설정 저장 밖 동작 포함)",
          allMatch,
          init === undefined ? "★pluginAction 선언을 못 찾음" : seen.join(" · "),
        ),
      );
      const wcases: Array<{ label: string; fetch: () => Promise<Res>; want: boolean }> = [
        { label: "200 ok:true", fetch: async () => body(200, { ok: true }), want: true },
        { label: "200 ok:false", fetch: async () => body(200, { ok: false, error: "x" }), want: false },
        { label: "502 ok 없음(프록시)", fetch: async () => body(502, { error: "bridge unreachable" }), want: false },
        { label: "503 비 JSON", fetch: async () => notJson(503), want: false },
        { label: "500 + ok:true 충돌", fetch: async () => body(500, { ok: true }), want: false },
        { label: "전송 실패", fetch: async () => { throw new Error("offline"); }, want: false },
      ];
      const wseen: string[] = [];
      let wMatch = widgetClick !== undefined;
      for (const c of wcases) {
        if (widgetClick === undefined) break;
        const kinds: string[] = [];
        const tg = { disabled: false };
        const click = vm.runInNewContext(`(${widgetClick})`, {
          tg, w: { type: "running-work/live", onHome: false }, renderPluginsView: () => {}, fetchPlugins: async () => true,
          i18n: (k: string) => k, showToast: (_m: string, kind: string) => kinds.push(kind), fetch: c.fetch, JSON, window: {},
        }) as () => Promise<void>;
        await click();
        const ok = kinds.length === 1 && kinds[0] === (c.want ? "good" : "bad") && tg.disabled === false;
        if (!ok) wMatch = false;
        wseen.push(`${c.label}: 토스트=${kinds.join("+") || "없음"}${ok ? "" : " ★"}`);
      }
      out.push(
        assert(
          "★⑥b 홈 위젯 스위치도 같은 판정 — HTTP 성공이면서 본문 `ok:true` 일 때만 «완료», 프록시 502 `{error}`·비 JSON·충돌·전송 실패는 실패",
          wMatch,
          widgetClick === undefined ? "★위젯 스위치 클릭 처리기를 못 찾음" : wseen.join(" · "),
        ),
      );
    }

    return out;
  },
};
