/**
 * 회귀: **배포본에 자산이 실제로 복사된다** (2026-08-26).
 *
 * ★종전엔 이 축을 **소스 리터럴**로만 봤다 — `copyTree("locales")` 라는 글자가 있으면 통과.
 *  그래서 그 호출을 `if (false)` 로 감싸도 초록이고, 짝 단언(`appRoot()/locales` 존재)은
 *  소스 실행에서 `appRoot()`=레포 루트라 **구조적으로 실패 불가**였다. 즉 **dist 로의 실제
 *  복사는 어느 단언도 보지 않았다**(적대 검토 G축 ②).
 *
 * 하루에 두 번 그 대가를 치렀다:
 *  ① `themes/nord.css` 를 지우고 배포했는데 배포본 목록에 그대로 떴다 — `fs.cp` 는 덮어쓰기만
 *     하고 **사라진 파일을 dist 에 남긴다**. 목록의 정본이 "파일" 인 구조에서 지운 것이 안
 *     지워지면 **그 구조 자체가 거짓말**이 된다.
 *  ② 그 고침(`prune: true`)이 인자를 바꾸자 **리터럴 단언이 거짓 빨간불**을 냈다 —
 *     검사할 것은 *복사하는가*이지 인자 모양이 아니다.
 *
 * 그래서 **스크립트를 임시 디렉터리에 실제로 돌린다.** 리터럴 대신 결과를 본다.
 *
 * 등급: **동작 검사**(자식 프로세스로 `bin/copy-dist-assets.mjs` 실행 — 진짜 복사).
 * 격리: 대상 dist 를 `argv[2]`(self-update 스테이징이 쓰는 그 규약)로 임시 경로에 주므로
 * 레포의 `dist/` 는 건드리지 않는다.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SCRIPT = path.join(REPO, "bin/copy-dist-assets.mjs");

/** 목록의 정본이 **파일**인 트리 — 지운 것이 안 지워지면 그 구조가 거짓말이 된다. */
const PRUNED_TREES = ["locales", "themes", "defaults"] as const;

export const check: RegressionCheck = {
  name: "dist-assets-actually-copied",
  guards:
    "배포 자산 복사를 소스 리터럴(copyTree(\"locales\") 라는 글자)로만 봐서, 그 호출을 if(false) 로 감싸도 초록이던 것 + 지운 파일이 dist 에 남아 배포본 목록이 거짓말하던 것(themes/nord.css 실사고)",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    if (!existsSync(SCRIPT)) {
      return [
        assert("복사 스크립트 부재 시 통과(배포본 — 스크럽됨)", true, "★확인 못 함 — '이상 없음' 아님"),
      ];
    }

    const tmp = mkdtempSync(path.join(os.tmpdir(), "tgc-dist-"));
    try {
      const outDir = path.join(tmp, "dist");
      // ★변경 내역도 같은 대접 — 원본에 없는 이름을 심어두고 prune 되는지 본다
      //  (실측: `CHANGELOG.md` → `.en.md` 로 옮겼는데 옛 파일이 dist 에 살아남았다).
      mkdirSync(outDir, { recursive: true });
      writeFileSync(path.join(outDir, "CHANGELOG.zz.md"), "stale\n", "utf8");
      // ★지워져야 할 파일을 **미리 심는다** — prune 이 죽으면 이게 살아남는다.
      for (const tree of PRUNED_TREES) {
        mkdirSync(path.join(outDir, tree), { recursive: true });
        writeFileSync(path.join(outDir, tree, "zzz-stale-probe.json"), "{}\n", "utf8");
      }
      // ★기존 빌드본의 **같은 이름·옛 내용**도 미리 심는다 — 기본 설정 데이터는 값이 곧 동작이라 이름만 맞고 내용이 낡으면 조용히 옛 값으로 돈다.
      writeFileSync(path.join(outDir, "defaults", "settings.json"), '{"models":{"autoCompactWindow":123456}}\n', "utf8");

      // ★대상 dist 는 `argv[2]` 로 지정한다 — self-update 의 스테이징 빌드가 쓰는 규약
      //  그대로다(ADR 2026-07-14 D3). 검사가 자기 전용 인자를 새로 만들면 그건 검사만
      //  아는 경로라 제품 경로를 안 보게 된다.
      const r = spawnSync(process.execPath, [SCRIPT, outDir], {
        cwd: REPO,
        encoding: "utf8",
        timeout: 120_000,
      });
      const log = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      out.push(
        assert(
          "★복사 스크립트가 실제로 돈다(리터럴이 아니라 실행)",
          r.status === 0,
          r.status === 0 ? "exit 0" : `exit ${String(r.status)} — ${log.slice(-200)}`,
        ),
      );
      if (r.status !== 0) return out;

      // ① 실제로 실렸는가 — 레포에 있는 것이 dist 에도 있어야 한다.
      for (const tree of PRUNED_TREES) {
        const src = readdirSync(path.join(REPO, tree)).filter((f) => !f.startsWith("."));
        const dst = existsSync(path.join(outDir, tree))
          ? readdirSync(path.join(outDir, tree))
          : [];
        const missing = src.filter((f) => !dst.includes(f));
        out.push(
          assert(
            `★${tree}/ 가 dist 에 실린다(빠지면 배포본에서만 조용히 없다)`,
            src.length > 0 && missing.length === 0,
            missing.length === 0
              ? `${src.length}개 전부 복사됨`
              : `★빠진 것: ${missing.join(", ")}`,
          ),
        );
      }

      // ② ★지운 것이 지워지는가 — 이게 실사고의 자리다.
      const survivors = PRUNED_TREES.filter((t) =>
        existsSync(path.join(outDir, t, "zzz-stale-probe.json")),
      );
      out.push(
        assert(
          "★원본에서 사라진 파일은 dist 에서도 사라진다(prune — 안 그러면 목록이 거짓말한다)",
          survivors.length === 0,
          survivors.length === 0
            ? `${PRUNED_TREES.length}개 트리 전부 prune 됨`
            : `★남아버린 트리: ${survivors.join(", ")}`,
        ),
      );

      // ②' ★변경 내역은 **있는 언어를 전부** 실어야 한다 (2026-09-02).
      //   두 결함이 같은 자리에서 나왔다:
      //   ⓐ 손목록이 `CHANGELOG.md` 하나였다 — 그날 만든 `CHANGELOG.ko.md` 가 dist 에 안
      //     실려, 화면 언어를 따르는 기능이 **배포본에서 통째로 죽어** 있었다.
      //   ⓑ 옛 `copyFileAs` 는 «목적지가 있으면 건너뛴다» 였는데 dist 는 빌드마다 안 지워져
      //     그 조건이 항상 참이었다 — 실측으로 돌쇠의 「변경 이력」이 **9일간 8월 24일자**로
      //     굳어 있었다. 조용한 정지였다.
      //   그래서 **이름을 열거하지 않고** 「원본에 있는 것이 전부, 그리고 내용까지 같은가」를 본다.
      {
        const CL = /^CHANGELOG(\.[A-Za-z-]+)?\.md$/;
        //   ★원본 위치 판별에 **이름을 박지 마라** (2026-09-03, 배포 트리에서 걸렸다).
        //    종전엔 `CHANGELOG.md` 의 존재로 «공개 레포인가» 를 갈랐는데, 바로 그 파일을
        //    `CHANGELOG.en.md` 로 **개명하면서** 표지가 사라졌다 — 공개 트리에서 원본을
        //    `_workspace/public-overlay`(거긴 EXCLUDE 라 없다)로 찾아 **원본 0개**가 됐고,
        //    이 검사는 그 레포에서 **영영 빨간불**이 된다(CI 가 거기서 돈다).
        //    자기가 감시하는 대상을 표지로 쓴 것이다 — 같은 규칙(`CL`)으로 판별한다.
        const hasAtRoot = readdirSync(REPO).some((f) => CL.test(f));
        const srcDir = hasAtRoot ? REPO : path.join(REPO, "_workspace", "public-overlay");
        const want = existsSync(srcDir) ? readdirSync(srcDir).filter((f) => CL.test(f)) : [];
        const got = readdirSync(outDir).filter((f) => CL.test(f));
        out.push(
          assert(
            "★★변경 내역이 **있는 언어 전부** dist 에 실린다 — 하나라도 빠지면 그 언어 사용자에겐 기능이 없는 것과 같다",
            want.length >= 2 && want.every((f) => got.includes(f)),
            want.length < 2
              ? `★원본이 ${want.length}개뿐 — 언어별로 갈렸는지부터 확인(${srcDir})`
              : `원본 ${want.join(" · ")} → dist ${got.join(" · ")}`,
          ),
        );
        // ★없는 파일은 여기서 세지 않는다 — 위 단언이 이미 «빠졌다» 로 잡는다. 읽으려 들면
        //  검사가 **던져서** 나머지 단언이 통째로 안 돈다(실측: 변이가 빨강 대신 예외였다).
        const stale = want
          .filter((f) => got.includes(f))
          .filter(
            (f) =>
              readFileSync(path.join(srcDir, f), "utf8") !==
              readFileSync(path.join(outDir, f), "utf8"),
          );
        out.push(
          assert(
            "★원본에 없는 언어 파일은 dist 에서 **지워진다** — 산출물이 원본을 거짓으로 말하지 않게",
            !got.includes("CHANGELOG.zz.md"),
            got.includes("CHANGELOG.zz.md") ? "★남아버렸다" : "prune 됨",
          ),
        );
        out.push(
          assert(
            "★★내용이 **최신이다** — 옛 복사기는 목적지가 있으면 건너뛰어 9일 묵은 내역을 보여줬다(조용한 정지)",
            stale.length === 0,
            stale.length === 0 ? `${want.length}개 내용 일치` : `★묵은 파일: ${stale.join(", ")}`,
          ),
        );
      }

      // ③ 헌법·빌트인 자산도 함께 — 이것들이 빠지면 부팅이 "작동 헌법이 비었습니다" 를 찍는다.
      for (const rel of ["SYSTEM.md", "skills", "agents"]) {
        out.push(
          assert(
            `${rel} 이(가) dist 에 실린다`,
            existsSync(path.join(outDir, rel)),
            existsSync(path.join(outDir, rel)) ? "있음" : "★없다 — 부팅이 헌법 없이 뜬다",
          ),
        );
      }
      // ④ 배포 기본 설정 데이터는 **내용까지** 원본과 같다 — 기존 빌드본에 옛 값이 남으면 공통 압축 창 같은 기본값이 조용히 낡는다(2026-12-11).
      {
        const src = path.join(REPO, "defaults", "settings.json");
        const dst = path.join(outDir, "defaults", "settings.json");
        const same = existsSync(src) && existsSync(dst) && readFileSync(src, "utf8") === readFileSync(dst, "utf8");
        out.push(assert("★★배포 기본 설정 데이터(defaults/settings.json)가 dist 에서 원본과 내용까지 같다 — 기존 빌드본의 옛 값을 덮는다", same, same ? "내용 일치" : "★옛 내용이 남았거나 파일이 없다"));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    return out;
  },
};
