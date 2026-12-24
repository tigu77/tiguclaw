/**
 * 회귀: **파일은 링크로 알리라는 지침은 대시보드 대화에만 실린다** (2026-12-24, 파일 메뉴 설계 §14).
 *
 * 누를 수 있는 화면이 대시보드뿐이다. 대시보드 답은 📤 로 텔레그램에도 가는데 텔레그램은 로컬 경로 링크의 주소를 버린다(이름만 남는다) —
 *  그 채널이 변환 전에 «이름 (경로)» 로 풀어야 사용자가 파일 자리를 잃지 않는다.
 * 링크 표기가 실제로 링크가 되는지는 `file-actions-menu` ①이 본다. 등급: 동작(조립 함수 하나). 모델이 따르는지는 여기서 못 본다.
 */
import { readFileSync } from "node:fs";
import { telegramFormat } from "telegram-markdown-formatter";
import { formatConversationContext } from "../../core/prompt-assembly.js";
import { assert, assertIsolated, loadPluginModule, type Assertion, type RegressionCheck } from "./_framework.js";

export const check: RegressionCheck = {
  name: "file-link-guidance-dashboard-only",
  guards: "비서가 파일을 글자 경로로만 알려 파일 메뉴를 쓸 수 없던 것 — 링크로 알리되, 경로가 사라지는 채널에는 시키지 않는다",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const { spellOutLocalFileLinks } = await loadPluginModule<{ spellOutLocalFileLinks: (md: string) => string }>("../../../plugins/telegram-channel/local-file-links.ts");
    const has = (channel: string, threadKey: string): boolean => formatConversationContext({ channel, threadKey }).includes("](</전체 경로>)");
    const got = { dash: has("http-bridge", "dashboard:default"), tab: has("http-bridge", "dashboard:abc"), telegram: has("telegram", "dashboard:default"), tg: has("telegram", "tg:1"), cli: has("cli", "dashboard:default"), api: has("http-bridge", "my-app"), scheduler: has("scheduler", "scheduler:3") };
    const seen = (md: string): string => telegramFormat(spellOutLocalFileLinks(md)).replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    const cases: [string, string][] = [
      ["[내 보고 (1).md](</Users/a/내 보고 (1).md>) 확인하세요", "내 보고 (1).md (/Users/a/내 보고 (1).md) 확인하세요"],
      ["[a.md](/a/b.md)·[b](<C:/내 문서/b.md>)", "a.md (/a/b.md)·b (C:/내 문서/b.md)"],
      ["[`a.ts`](/s/a.ts) [/x/y.md](/x/y.md)", "a.ts (/s/a.ts) /x/y.md"],
      ["[[공지] 안내 (1).pdf](</Users/a/[공지] 안내 (1).pdf>)", "[공지] 안내 (1).pdf (/Users/a/[공지] 안내 (1).pdf)"],
      ["- [ ] [[id].tsx](</p/app/[id].tsx>) [\\[최종\\] b.md](</a/[최종] b.md>)", "• [ ] [id].tsx (/p/app/[id].tsx) [최종] b.md (/a/[최종] b.md)"],
      ["[[[...slug]].tsx](</p/[[...slug]].tsx>)", "[[...slug]].tsx (/p/[[...slug]].tsx)"],
      ["````\n```\n[a](/b)\n```\n[c](/d)\n````", "```\n[a](/b)\n```\n[c](/d)"],
      ["[웹](https://x.y/z) `[a](/b)`", "웹 [a](/b)"],
      ["```\n[a](/b)\n```", "[a](/b)"],
    ];
    const wrong = cases.filter(([md, want]) => seen(md).trim() !== want).map(([md]) => [md, seen(md)]);
    const t0 = performance.now(); for (const u of ["\\[", "[a\\[", "[a [b] ", "[a](</x "]) spellOutLocalFileLinks(u.repeat(40000)); const ms = performance.now() - t0; // 묶지 않으면 수 초
    const channel = readFileSync(new URL("../../../plugins/telegram-channel/index.ts", import.meta.url), "utf8");
    return [
      assert("★대시보드 대화에만 실린다", got.dash && got.tab && !got.telegram && !got.tg && !got.cli && !got.api && !got.scheduler, JSON.stringify(got)),
      assert("★텔레그램으로 간 사본에는 이름과 경로가 글로 남는다(공백·괄호·대괄호·Windows 경로) · 웹 링크와 코드 안의 글은 그대로", wrong.length === 0, JSON.stringify(wrong)),
      assert("긴 글에서도 멈추지 않는다", ms < 1000, `${ms.toFixed(0)}ms`),
      assert("텔레그램 채널의 변환은 모두 그것을 거친다", (channel.match(/telegramFormat\(/g) ?? []).length === (channel.match(/telegramFormat\(spellOutLocalFileLinks\(/g) ?? []).length, "telegramFormat 을 바로 부르는 곳이 있다"),
    ];
  },
};
