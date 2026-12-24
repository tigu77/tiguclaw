/**
 * 회귀: **macOS 서비스 등록은 다른 설치의 것을 덮어쓰지 않는다** (2026-12-22).
 *
 * 종전 `daemon.mjs install` 은 같은 라벨의 plist 를 확인 없이 다시 쓰고 `bootout` 했다 — 두 번째 클론에서 `onboard` 를 돌리면
 *  첫 설치의 서비스가 내려가고 등록이 넘어갔다. 지키는 것: 다른 설치·소유 불명이면 **파일 그대로 · 바꾸는 launchctl 0회**,
 *  새 등록과 같은 설치의 갱신(폴더를 옮긴 뒤 포함)은 종전대로.
 *
 * 등급: **동작** — 실제 `bin/daemon.mjs` 를 합성 HOME 과 가짜 `launchctl` 로 돌린다(진짜 launchd 는 부르지 않는다).
 *  가짜는 등록 명령에서 실패해 기동 대기 없이 끝난다 — 여기서 보는 것은 «등록을 건드렸나» 다.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, skip, type Assertion, type RegressionCheck } from "./_framework.js";

const DAEMON = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../bin/daemon.mjs");
const LABEL = "com.tiguclaw.daemon";

export const check: RegressionCheck = {
  name: "launchd-registration-owner",
  guards: "다른 설치가 같은 서비스 이름으로 등록돼 있을 때 macOS 설치가 그 등록을 덮어쓰고 서비스를 내리던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    if (process.platform !== "darwin") return [skip("macOS 서비스 등록 소유 확인", "macOS 전용")];
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "tiguclaw-regression-owner-")));
    const out: Assertion[] = [];
    let n = 0;
    /** 사례마다 새 사용자 홈. */
    const world = (): { dir: string; user: string; plist: string; repo: (name: string) => string } => {
      const dir = path.join(root, `w${++n}`);
      const user = path.join(dir, "user");
      const agents = path.join(user, "Library", "LaunchAgents");
      mkdirSync(agents, { recursive: true });
      mkdirSync(path.join(dir, "tools"));
      writeFileSync(
        path.join(dir, "tools", "launchctl"),
        // print: LC_LOADED=yes 올라가 있음 · 숫자 N = bootout 뒤 N번 더 보이다 사라짐(비동기 정리) · io·domain = 다른 오류 ·
        //  text·code = «그런 서비스 없음» 을 문구나 종료 코드 하나로만 답함 · 그 밖 = 둘 다로 답함.
        '#!/bin/sh\necho "$*" >> "$LC_LOG"\n[ "$1" = print ] || exit 1\ncase "$LC_LOADED" in\n  yes) exit 0 ;;\n' +
          '  [0-9]*) [ "$(grep -c "^print " "$LC_LOG")" -le "$LC_LOADED" ] && exit 0 ;;\n  io) echo "Input/output error" >&2; exit 5 ;;\n  domain) echo "Could not find domain for" >&2; exit 112 ;;\n  code) exit 113 ;;\n' +
          '  text) echo "Could not find service" >&2; exit 1 ;;\nesac\necho "Could not find service" >&2\nexit 113\n',
        { mode: 0o755 },
      );
      return {
        dir, user, plist: path.join(agents, `${LABEL}.plist`),
        repo: (name) => {
          const repo = path.join(dir, name);
          mkdirSync(repo, { recursive: true });
          if (!existsSync(path.join(repo, "bin"))) symlinkSync(path.dirname(DAEMON), path.join(repo, "bin"));
          return repo;
        },
      };
    };
    type World = ReturnType<typeof world>;
    const drive = (w: World, repo: string, home: string, opts: { loaded?: string; label?: string; shell?: string } = {}) => {
      const log = path.join(w.dir, "launchctl.log");
      writeFileSync(log, "");
      const [bin, args] = opts.shell !== undefined ? ["/bin/sh", ["-c", opts.shell]] : [process.execPath, [DAEMON, "install", "--home", home]];
      const r = spawnSync(bin, args, {
        cwd: opts.shell !== undefined ? w.dir : repo, encoding: "utf8", timeout: 60_000,
        env: {
          HOME: w.user,
          // none = launchctl 을 실행할 수 없음(답이 없다).
          PATH: opts.loaded === "none" ? path.join(w.dir, "empty") : `${w.dir}/tools:/usr/bin:/bin`, LC_LOG: log, HTTP_BRIDGE_PORT: "1",
          ...(opts.loaded !== undefined ? { LC_LOADED: opts.loaded } : {}), ...(opts.label !== undefined ? { TIGUCLAW_SERVICE_LABEL: opts.label } : {}),
        },
      });
      const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
      return { rc: r.status, err: r.stderr, changes: calls.filter((l) => !l.startsWith("print ")), calls };
    };
    /** 실제 설치기가 쓴 등록 파일 — 검사용 모양을 따로 만들지 않는다. */
    const register = (w: World, repo: string, home: string): string => {
      drive(w, repo, home);
      return readFileSync(w.plist, "utf8");
    };
    const stops = (name: string, w: World, repo: string, home: string, tell: string[] = [], opts: { loaded?: string; label?: string } = {}): string => {
      const before = existsSync(w.plist) ? readFileSync(w.plist).toString("base64") : undefined;
      const r = drive(w, repo, home, opts);
      const after = existsSync(w.plist) ? readFileSync(w.plist).toString("base64") : undefined;
      out.push(assert(
        `${name} → 등록 파일 그대로 · 바꾸는 launchctl 0회 · 실패로 끝나고 안내`,
        r.rc === 1 && before === after && r.changes.length === 0 && /already registered (to another|by an) install/.test(r.err) &&
          /daemon\.mjs uninstall --home/.test(r.err) && tell.every((t) => r.err.includes(t)),
        `rc=${r.rc} same=${before === after} changes=${JSON.stringify(r.changes)} err=${r.err.slice(0, 600)}`,
      ));
      return r.err.trim().split("\n").at(-1)!.trim(); // 안내한 해제 명령
    };
    const registers = (name: string, w: World, repo: string, home: string, opts: { loaded?: string; label?: string } = {}): void => {
      const r = drive(w, repo, home, opts);
      const label = opts.label ?? LABEL;
      const file = path.join(path.dirname(w.plist), `${label}.plist`);
      const domain = `gui/${process.getuid!()}`;
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      out.push(assert(
        `${name} → 등록을 새로 쓰고 다시 올린다`,
        text.includes(`<key>WorkingDirectory</key><string>${repo.replace(/&/g, "&amp;").replace(/'/g, "&apos;")}</string>`) &&
          r.changes[0] === `bootout ${domain}/${label}` && r.changes[1] === `bootstrap ${domain} ${file}` &&
          r.calls.filter((l) => l.startsWith("print ")).every((l) => l === `print ${domain}/${label}`) &&
          !/already registered|could not check/.test(r.err),
        `rc=${r.rc} calls=${JSON.stringify(r.calls)} err=${r.err.slice(0, 600)}`,
      ));
    };
    try {
      // ── 멈춘다 ──
      {
        const w = world();
        const [a, b] = [w.repo("a"), w.repo("b")];
        const [ha, hb] = [path.join(w.dir, "home-a"), path.join(w.dir, "home-b")];
        const mine = register(w, a, ha);
        stops("다른 폴더·다른 홈", w, b, hb, [a, ha, b, hb]);
        stops("다른 폴더·같은 홈(기본 홈으로 두 번째 클론을 설치)", w, b, ha, [a, b]);
        stops("같은 폴더·다른 홈", w, a, hb, [ha, hb]);
        registers("서비스 이름을 따로 주면 둘 다", w, b, hb, { label: "com.tiguclaw.second" });
        out.push(assert("… 첫 설치의 등록은 그대로", readFileSync(w.plist, "utf8") === mine, undefined));
      }
      {
        // 안내한 명령을 **글자 그대로** 붙여넣어 풀린다 — 다른 라벨·공백·작은따옴표 경로, 새 터미널(라벨 환경변수 없음), 다른 폴더에서.
        const w = world();
        const label = "com.tiguclaw.shared";
        const [a, b] = [w.repo("a"), w.repo("b & b's")];
        const [ha, hb] = [path.join(w.dir, "home-a"), path.join(w.dir, "home & b's")];
        const file = path.join(path.dirname(w.plist), `${label}.plist`);
        register(w, a, ha);
        drive(w, a, ha, { label });
        const before = readFileSync(file, "utf8");
        const command = stops("다른 라벨·특수문자 경로", w, b, hb, [label], { label });
        out.push(assert("… 그 라벨의 등록 파일도 그대로", readFileSync(file, "utf8") === before, undefined));
        // bootout 은 비동기 — 정리가 끝난 뒤에 돌아와야 바로 이은 설치가 제 서비스를 소유 불명으로 읽지 않는다.
        const un = drive(w, b, hb, { shell: command, loaded: "2" });
        out.push(assert(
          "안내한 명령 그대로 → 그 라벨의 등록만 지우고, 서비스가 사라진 뒤 돌아온다",
          un.rc === 0 && !existsSync(file) && existsSync(w.plist) && existsSync(ha) &&
            un.changes.length === 1 && un.changes[0]!.endsWith(`/${label}`) && un.calls.length === 4,
          `rc=${un.rc} calls=${JSON.stringify(un.calls)} err=${un.err.slice(0, 400)} cmd=${command}`,
        ));
        registers("… 그 뒤 설치", w, b, hb, { label });
      }
      for (const [name, edit] of [
        ["키가 없는 등록 파일", (t: string) => t.replace("<key>TIGUCLAW_HOME</key>", "<key>OTHER</key>")],
        ["폴더 키가 없는 등록 파일", (t: string) => t.replace("<key>WorkingDirectory</key>", "<key>OTHER</key>")],
        ["같은 키가 둘인 등록 파일", (t: string) => t.replace("<key>TIGUCLAW_HOME</key>", "<key>TIGUCLAW_HOME</key><string>/x</string>\n<key>TIGUCLAW_HOME</key>")],
        ["같은 키가 둘인데 하나는 빈 값", (t: string) => t.replace("<key>TIGUCLAW_HOME</key>", "<key>TIGUCLAW_HOME</key><string/>\n<key>TIGUCLAW_HOME</key>")],
        ["빈 등록 파일", () => ""],
        ["바이너리 등록 파일", () => "bplist00\u0001\u0002"],
      ] as const) {
        const w = world();
        const [a, ha] = [w.repo("a"), path.join(w.dir, "home-a")];
        writeFileSync(w.plist, edit(register(w, a, ha)));
        stops(`소유 불명 — ${name}`, w, a, ha, ["by an install that cannot be identified"]);
      }
      {
        const w = world();
        stops("소유 불명 — 등록 파일은 없는데 서비스가 올라가 있음", w, w.repo("a"), path.join(w.dir, "home-a"), ["by an install that cannot be identified"], { loaded: "yes" });
      }
      // 등록 파일이 없을 때의 조회 — 실패를 «미등록» 으로 읽지 않는다. 명확한 미등록만 새 등록이다.
      for (const [name, loaded, why] of [["실행할 수 없음", "none", "ENOENT"], ["입출력 오류", "io", "Input/output error"], ["도메인 없음", "domain", "Could not find domain"]] as const) {
        const w = world();
        const r = drive(w, w.repo("a"), path.join(w.dir, "home-a"), { loaded });
        out.push(assert(
          `조회 실패 — ${name} → 등록 파일 안 씀 · 바꾸는 launchctl 0회 · 실패로 끝나고 이유와 할 일`,
          r.rc === 1 && !existsSync(w.plist) && r.changes.length === 0 && r.err.includes("could not check whether") && r.err.includes(why) && r.err.includes("install again"),
          `rc=${r.rc} plist=${existsSync(w.plist)} changes=${JSON.stringify(r.changes)} err=${r.err.slice(0, 400)}`,
        ));
      }
      for (const [name, loaded] of [["문구로만", "text"], ["종료 코드로만", "code"]] as const) {
        const w = world();
        registers(`미등록이라고 ${name} 답함`, w, w.repo("a"), path.join(w.dir, "home-a"), { loaded });
      }
      // ── 종전대로 ──
      {
        const w = world();
        const [a, ha] = [w.repo("a & b's"), path.join(w.dir, "home & a's")];
        registers("새 등록(특수문자 경로)", w, a, ha);
        registers("같은 설치의 갱신(특수문자 경로)", w, a, ha);
        mkdirSync(ha, { recursive: true });
        symlinkSync(ha, path.join(w.dir, "home-link"));
        registers("같은 홈을 심링크로", w, a, path.join(w.dir, "home-link"));
      }
      {
        const w = world();
        const a = w.repo("a");
        registers("상대 홈으로 새 등록", w, a, "./data-home");
        registers("같은 설치를 절대 홈으로 갱신", w, a, path.join(a, "data-home"));
      }
      {
        const w = world();
        const [a, ha] = [w.repo("moved"), path.join(w.dir, "home-a")];
        const text = register(w, a, ha);
        writeFileSync(w.plist, text.split(a).join(path.join(w.dir, "gone")));
        registers("코드 폴더를 옮긴 뒤(옛 폴더 없음) 같은 홈", w, a, ha);
        writeFileSync(w.plist, text.split(a).join(path.join(w.dir, "gone")));
        stops("옛 폴더가 없어도 홈이 다르면", w, a, path.join(w.dir, "home-b"), [ha]);
        mkdirSync(path.join(w.dir, "gone"));
        stops("옛 폴더가 비어 있어도 남아 있으면", w, a, ha, [path.join(w.dir, "gone")]);
      }
      {
        const w = world();
        const a = w.repo("moved");
        const text = register(w, a, "./data-home");
        writeFileSync(w.plist, text.split(a).join(path.join(w.dir, "gone")));
        registers("상대 홈을 품은 코드 폴더를 옮긴 뒤", w, a, "./data-home");
      }
      {
        // 코드 폴더 **밖**의 상대 홈은 폴더를 따라 옮겨지지 않는다 — 다른 자리의 같은 상대 경로는 다른 홈이다.
        const w = world();
        const [a, b] = [w.repo("A/repo"), w.repo("B/repo")];
        const text = register(w, a, "../data-home");
        writeFileSync(w.plist, text.split(a).join(path.join(w.dir, "A", "gone")));
        stops("옛 폴더가 없고 상대 홈이 그 폴더 밖이면", w, b, "../data-home", [path.join(w.dir, "A", "data-home")]);
        registers("… 옛 폴더 옆으로 옮긴 같은 설치는", w, a, "../data-home");
      }
      {
        // bootout 은 비동기 — 갱신은 옛 서비스가 사라진 뒤에 다시 올린다.
        const w = world();
        const [a, ha] = [w.repo("a"), path.join(w.dir, "home-a")];
        register(w, a, ha);
        const r = drive(w, a, ha, { loaded: "2" });
        const order = r.calls.map((l) => l.split(" ")[0]).join(" ");
        out.push(assert("갱신은 bootout 뒤 사라진 것을 보고 올린다", order.startsWith("bootout print print print bootstrap"), order));
      }
      return out;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
};
