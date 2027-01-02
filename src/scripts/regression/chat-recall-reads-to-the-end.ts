/**
 * 회귀: **검색으로 찾은 지난 말을, 모델이 실제로 받은 글만 보고 끝까지 읽고 뒤의 철회까지 간다** (2027-01-02, v0.97 P0 ① 1단계).
 *
 * 종전 결함: ① 검색 결과에 메시지 번호가 없어 전문 읽기(`threadKey`+`id`)로 이어질 수 없었다. ② 검색어 없는 정정·철회에 닿을 길이 없었다.
 *  ③ 전문 한 쪽(2만 자)이 Codex 진입 상한(1.6만 자)보다 커서 가운데가 생략되는데 «생략분 먼저» 라는 말이 없었다. ④ 가지에서 읽으면 응답의 `threadKey` 가 부모다.
 * ★번호·안내는 `list_conversations({threadKey, since})` 가 따로 준다. **전문·검색 응답은 한 글자도 바꾸지 않는다** — 길이가 달라지면 상한 근처에서
 *  가려지던 글이 원문으로 실리거나 멀쩡한 글이 가려진다(2027-01-02 R4·p1).
 *
 * ★모델 대역은 **진입 뒤의 글**만 읽는다(`_chat-recall-reader.ts`) — 도구 반환값을 직접 보면 ③ 을 놓친다.
 * 등급: **실행**(격리 DB · 진짜 이벤트 적재 · 진짜 도구 · 진짜 진입 함수). 실모델이 그렇게 행동한다는 증명은 아니다.
 */
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { assert, assertIsolated, spawnWithin, type Assertion, type RegressionCheck } from "./_framework.js";
import type { ListArgs, Listing } from "./_chat-recall-reader.js";

interface Hit { at: string; threadKey: string; role: string; text: string }

export const check: RegressionCheck = {
  name: "chat-recall-reads-to-the-end",
  guards: "대화 검색 결과에서 전문·뒤의 철회로 이을 번호를 얻을 길이 없고, 생략된 가운데를 먼저 읽으라는 안내가 없으며, 번호를 더하느라 전문·검색 응답의 길이가 바뀌어 가려지던 글이 드러나던 것",
  run: async (): Promise<Assertion[]> => {
    assertIsolated();
    const out: Assertion[] = [];
    const { initStore, getDb, setContextBoundary, SESSION_STORAGE_CHANNEL: CH } = await import("../../store/sessions.js");
    initStore();
    const { recordChatMessage } = await import("../../store/chat-log.js");
    const { setSessionArchived } = await import("../../store/channel-session.js");
    const mem = await import("../../store/memory.js");
    const { forkThread } = await import("../../core/thread-fork.js");
    const { createEventBus } = await import("../../core/eventbus.js");
    const { startEventPersistence } = await import("../../core/event-persist.js");
    const { createReader } = await import("./_chat-recall-reader.js");
    const { createMemoryMcpServer } = await import("../../core/memory-mcp.js");

    const { raw, entry, call, list, readAll } = createReader({ channel: CH, threadKey: "dashboard:reader" });
    const find = async (query: string, threadKey?: string): Promise<Hit[]> => ((await call({ query, ...(threadKey !== undefined ? { threadKey } : {}) })).json?.hits ?? []) as Hit[];
    const ids = (l: Listing | undefined): number[] => (l?.messages ?? []).map((m) => m.id);
    const db = getDb();
    const seed = (k: string, name: string): void => {
      db.prepare(`INSERT INTO threads (channel, channel_thread_id, claude_session_id, model, last_used_at, created_at, name) VALUES (?, ?, ?, 'm', 1, 1, ?)`).run(CH, k, `codex-${k}`, name);
      mem.appendTranscript({ claudeSessionId: `codex-${k}`, role: "user", content: "q" });
      mem.indexCodexTurn({ channel: CH, threadKey: k, claudeSessionId: `codex-${k}` });
    };
    const fork = async (parent: string, child: string): Promise<boolean> =>
      (await forkThread(parent, child, { forkSession: async () => { throw new Error("SDK 를 부르면 안 된다"); }, sessionKnown: async () => true })).ok;
    let clock = Date.now() - 600_000;
    const iso = (ts: number): string => new Date(ts).toISOString();
    const say = (k: string, role: "user" | "assistant", text: string, ts = ++clock): number => recordChatMessage({ ts, threadKey: k, channel: CH, role, text })!;

    // ── ① 검색 → 번호 → 전문 끝까지 ──────────────────────────────────────────────
    const A = `dashboard:${randomUUID()}`;
    seed(A, "긴 글 대화");
    const block = (i: number): string => `${i}행 "인용" 줄\n\t값=\\${i} 😀😀 항목-${i} 끝. `; // 이스케이프(직렬화하면 길어진다)·이모지(쪽 경계)
    const long = `두루미-보고서 시작\n${Array.from({ length: 620 }, (_, i) => block(i)).join("")}[가운데-표식]${Array.from({ length: 620 }, (_, i) => block(i + 620)).join("")}마지막 줄: 최종 수치 7319`;
    const longId = say(A, "assistant", long);
    const h1 = (await find("두루미-보고서"))[0]!;
    const l1 = await list({ threadKey: h1.threadKey, since: h1.at });
    out.push(assert("★검색 적중의 threadKey·at 을 그대로 주면 첫 번호가 그 메시지다", l1?.messages[0]?.id === longId && l1.threadKey === A, l1));
    const r1 = await readAll({ threadKey: l1!.threadKey, id: l1!.messages[0]!.id });
    out.push(assert("★모델이 받은 글만으로 2만 자 넘는 원문을 끝까지 읽어 합치면 원문 그대로다 · 가운데가 실제로 생략된 쪽이 있었다",
      long.length > 40_000 && !r1.stuck && r1.text === long && r1.seen.length > r1.firsts.length, { 원문: long.length, 읽음: r1.text.length, 쪽: r1.pages.length, 결과: r1.seen.length }));
    out.push(assert("★번호 목록이 «생략분 먼저 → offset 만 바꿔 다음 쪽», «계속 이 threadKey», «next 를 그대로», «뒤의 정정·철회 확인», «지금의 승인이 아니다» 를 말한다",
      [/생략분을 먼저 읽은 뒤.*nextOffset/, /계속 이 threadKey/, /next 가 있으면 그대로 이 도구의 인자로/, /정정·철회/, /승인이 아니다/].every((re) => re.test(l1?.note ?? "")), l1?.note));

    // ── ② 최신 정정·철회 — 작업 중 추가 지시까지 ─────────────────────────────────
    const B = `dashboard:${randomUUID()}`;
    seed(B, "배포 대화");
    const bus = createEventBus();
    startEventPersistence(bus);
    const heard = (type: string, text: string): void => bus.publish({ type, ts: ++clock, payload: { channel: CH, threadKey: B, text } });
    heard("channel.message.out", "왜가리-서버에 지금 배포할까요?");
    heard("channel.message.in", "응 이번 한 번만 배포해");
    heard("channel.message.in", "왜가리-서버는 배포하지 말고 초안만 남겨"); // 작업 중 끼워 넣은 말도 같은 이벤트로 적재된다(`publishInboundEcho`)
    bus.publish({ type: "channel.message.in", ts: ++clock, payload: { channel: CH, threadKey: B, synthetic: true, reason: "결과 정리 중" } });
    heard("channel.message.out", "초안만 남겼습니다.");
    const blank = recordChatMessage({ ts: ++clock, threadKey: B, channel: CH, role: "assistant", text: "", kind: "options" }); // 행은 있고 읽을 글이 없다(첨부만·옛 카드)
    say(A, "user", "다른 대화에서 끼어든 말"); // 전역 번호로는 바로 다음이다
    heard("channel.message.in", "그것도 취소해");
    const oldest = (await find("왜가리-서버", B)).at(-1)!; // 가장 오래된 적중(옛 승인 질문)
    const said: string[] = [], pageSizes: number[] = [];
    for (let next: ListArgs | undefined = { threadKey: oldest.threadKey, since: oldest.at, limit: 2 }; next !== undefined && pageSizes.length < 10;) {
      const l: Listing | undefined = await list(next);
      pageSizes.push(l?.messages.length ?? 0);
      for (const m of l?.messages ?? []) said.push(`${m.role}:${(await readAll({ threadKey: l!.threadKey, id: m.id })).text}`);
      next = l?.next;
    }
    out.push(assert("★옛 승인 질문에서 이어 보면 검색어가 없는 동의·철회까지 차례로 닿는다 — 다른 대화·글 없는 내부 이벤트는 안 섞이고, 나눠 받아도 빠지거나 겹치지 않는다",
      JSON.stringify(said) === JSON.stringify(["assistant:왜가리-서버에 지금 배포할까요?", "user:응 이번 한 번만 배포해", "user:왜가리-서버는 배포하지 말고 초안만 남겨", "assistant:초안만 남겼습니다.", "user:그것도 취소해"]) && JSON.stringify(pageSizes) === "[2,2,1]" && blank !== undefined, { said, pageSizes }));
    const yes = (await find("이번 한 번만", B))[0]!;
    const q = (await list({ threadKey: yes.threadKey, since: yes.at }))?.previous;
    out.push(assert("★짧은 동의의 앞 질문을 짚는다(previous)", q !== undefined && (await readAll({ threadKey: B, id: q.id })).text === "왜가리-서버에 지금 배포할까요?", q));
    // 같은 시각(소수 ms 포함)의 글이 아무리 많아도 한 응답은 `limit` 안이고, 번호로 이으면 전부 한 번씩 나온다.
    const T = `dashboard:${randomUUID()}`;
    seed(T, "같은 시각");
    const t0 = ++clock, t1 = ++clock, first = say(T, "user", "앞", t0);
    const same = Array.from({ length: 1_500 }, (_, i) => say(T, "user", i === 700 ? "그거 취소해" : `같은 시각 ${i}`, i < 1_400 ? t1 : t1 + 0.5)), lastT = say(T, "user", "끝", ++clock);
    const walk = async (limit: number, until?: string): Promise<{ all: number[]; pages: Listing[] }> => {
      const pages: Listing[] = [];
      for (let next: ListArgs | undefined = { threadKey: T, since: iso(t1), limit, ...(until !== undefined ? { until } : {}) }; next !== undefined && pages.length < 50;) {
        const l: Listing | undefined = await list(next);
        if (l === undefined) break;
        pages.push(l);
        next = l.next;
      }
      return { all: pages.flatMap(ids), pages };
    };
    const w100 = await walk(100), until = await walk(100, iso(t1));
    const edge = await list({ threadKey: T, since: iso(t1), limit: 100, afterId: same[1_400] });
    out.push(assert("★같은 시각의 글 1,500건도 한 응답은 limit 안이고 번호로 이으면 빠짐·겹침 없이 끝난다 · until 밖은 없고, 꼭 맞게 끝나면 «더 있음» 이 안 붙는다",
      JSON.stringify(w100.all) === JSON.stringify([...same, lastT]) && w100.pages.length === 16 && w100.pages.every((p) => p.messages.length <= 100) && w100.pages[0]!.previous?.id === first && w100.pages.slice(1).every((p) => p.previous === undefined) &&
        JSON.stringify(until.all) === JSON.stringify(same.slice(0, 1_400)) && until.pages.length === 14 && JSON.stringify(ids(edge)) === JSON.stringify([...same.slice(1_401), lastT]) && edge?.next === undefined,
      { 전체: w100.all.length, 쪽: w100.pages.length, until: until.all.length, untilPages: until.pages.length, edge: edge?.messages.length }));
    const cursor = async (threadKey: string, since: string, afterId: number, until?: string): Promise<unknown> => {
      const j = (await call({ threadKey, since, afterId, ...(until !== undefined ? { until } : {}) }, "list_conversations")).json;
      return j?.error ?? ids(j as unknown as Listing);
    };
    const bad = [await cursor(T, iso(t0), longId), await cursor(T, iso(t1), first), await cursor(T, iso(t0), lastT, iso(t1))];
    out.push(assert("★목록에 나올 글이 아닌 번호로 이으면 없는 번호라고 답한다 — 다른 대화 · since 이전(기간이 넓어지지 않는다) · until 이후", JSON.stringify(bad) === JSON.stringify(["not_found", "not_found", "not_found"]), bad));
    const D = `dashboard:${randomUUID()}`;
    seed(D, "채널이 둘");
    db.prepare(`INSERT INTO threads (channel, channel_thread_id, claude_session_id, model, last_used_at, created_at) VALUES ('telegram', ?, 's', 'm', 1, 1)`).run(D);
    const d0 = say(D, "user", "하나뿐인 글"), dAt = iso(clock), twice = await list({ threadKey: D, since: dAt, limit: 1 });
    out.push(assert("★같은 대화 키가 두 채널로 저장돼 있어도 글은 한 번이고, 더 없는데 «더 있음» 이라 하지 않는다",
      JSON.stringify(ids(await list({ threadKey: D, since: dAt }))) === JSON.stringify([d0]) && JSON.stringify(ids(twice)) === JSON.stringify([d0]) && twice?.next === undefined, twice));
    const desc = createMemoryMcpServer().instance as unknown as { _registeredTools: Record<string, { description: string; inputSchema: { shape: Record<string, { description?: string }> } }> };
    out.push(assert("★검색 결과에서 번호 목록으로 가는 길을 도구 설명이 말한다(threadKey · at → since · id) · 전문을 읽은 뒤엔 읽을 때 준 키를 쓰라고 인자 설명이 말한다",
      /검색 적중의 `threadKey` 와 `at`\(→ since\).*메시지 번호\(id\)/.test(desc._registeredTools.list_conversations!.description) &&
        /응답에 적힌 것이 아니라 읽을 때 준 값/.test(desc._registeredTools.list_conversations!.inputSchema.shape.threadKey!.description ?? ""), desc._registeredTools.list_conversations!.description));

    // ── ③ 가지·보관 — 범위는 검색과 같다 ─────────────────────────────────────────
    const P = `dashboard:${randomUUID()}`, K = `dashboard:${randomUUID()}`;
    seed(P, "부모 대화");
    const body = long.replace("두루미-보고서", "물려받은-보고서"), inherited = say(P, "assistant", body);
    const forked = await fork(P, K);
    const parentLater = say(P, "user", "갈라진뒤-부모-지시"), own = say(K, "user", "가지-지시");
    const h3 = (await find("물려받은-보고서", K))[0]!;
    const l3 = await list({ threadKey: h3.threadKey, since: h3.at });
    const r3 = await readAll({ threadKey: l3!.threadKey, id: l3!.messages[0]!.id });
    out.push(assert("★가지에서 물려받은 글 → 전문 끝까지 → 가지 자기 글. 목록은 가지 키를 주고 갈라진 뒤 부모 글은 없다",
      forked && l3?.threadKey === K && JSON.stringify(ids(l3)) === JSON.stringify([inherited, own]) && r3.text === body, { l3, parentLater }));
    // 전문을 읽을 때마다 마지막에 본 키는 부모다. 다음 걸음은 **응답이 준 인자를 통째로** 쓴다(앞으로 = next, 뒤로 = previous 의 threadKey·at).
    const back = (await list({ threadKey: K, since: iso(clock) }))?.previous;
    const fromParent = await list({ threadKey: K, since: h3.at, limit: 1 }), afterParentRead = (await call({ threadKey: K, id: inherited })).json?.message as { threadKey: string; nextOffset: number };
    const on = await list(fromParent?.next), behind = await list(back && { threadKey: back.threadKey, since: back.at });
    out.push(assert("★가지에서 앞뒤로 더 가는 인자는 조회한 가지의 키를 품는다 — 전문 응답에서 부모 키를 본 뒤에도 그 인자를 그대로 주면 갈라진 뒤 부모 글이 안 나오고 가지 글에 닿는다",
      afterParentRead.threadKey === P && JSON.stringify(fromParent?.next) === JSON.stringify({ threadKey: K, since: h3.at, limit: 1, afterId: inherited }) && JSON.stringify(ids(on)) === JSON.stringify([own]) && back?.threadKey === K && back.id === inherited && JSON.stringify(ids(behind)) === JSON.stringify([inherited, own]), { next: fromParent?.next, on: ids(on), back, behind: ids(behind) }));
    const cont = await Promise.all([K, P].map((threadKey) => raw("search_conversations", { threadKey, id: inherited, offset: afterParentRead.nextOffset })));
    out.push(assert("★같은 번호를 nextOffset 으로 잇는 것은 부모 키로 해도 같은 글이다 · 가지 키로는 갈라진 뒤 부모 글을 번호로도 못 읽고 · 부모를 따로 조회하는 길은 그대로다",
      cont[0] === cont[1] && (JSON.parse(cont[0]!) as { ok: boolean }).ok && (await call({ threadKey: K, id: parentLater })).json?.error === "not_found" && JSON.stringify(ids(await list({ threadKey: P, since: h3.at }))) === JSON.stringify([inherited, parentLater]), cont.map((c) => c.slice(0, 200))));
    setSessionArchived(P, true);
    const arch = { self: ids(await list({ threadKey: P, since: h3.at })), fork: ids(await list({ threadKey: K, since: h3.at })), none: ids(await list({ threadKey: "dashboard:없는-대화", since: h3.at })),
      selfCursor: [await cursor(P, h3.at, inherited), await cursor(P, h3.at, longId)], forkCursor: [await cursor(K, h3.at, inherited), await cursor(K, h3.at, parentLater)] };
    setSessionArchived(P, false);
    out.push(assert("보관한 대화는 검색처럼 번호 목록에도 없고, 물려받은 가지에서는 나온다 · 이어 보기 번호도 같은 판정이라 보관한 대화의 번호가 있는지 드러나지 않는다", JSON.stringify(arch) === JSON.stringify({ self: [], fork: [inherited, own], none: [], selfCursor: ["not_found", "not_found"], forkCursor: [[own], "not_found"] }), arch));

    // ── ④ 초기화 — 조회한 대화의 경계 ────────────────────────────────────────────
    const X = `dashboard:${randomUUID()}`, Y = `dashboard:${randomUUID()}`;
    seed(X, "비운 대화");
    const x0 = ++clock, x1 = ++clock, x2 = ++clock, x3 = ++clock;
    const xa = say(X, "user", "해오라기 승인", x0), xb = say(X, "assistant", "해오라기 답", x1);
    const fy = await fork(X, Y);
    setContextBoundary(CH, X, x1); // 마지막 글과 **같은 시각**에 부모만 비운다
    const xc = say(X, "user", "해오라기 다시", x2), yc = say(Y, "user", "해오라기 가지", x2), xd = say(X, "assistant", "네", x3);
    const view = async (threadKey: string, since: number): Promise<unknown> => { const l = await list({ threadKey, since: iso(since) }); return [l?.previous?.id ?? null, l?.messages.map((m) => [m.id, m.beforeClear ?? false])]; };
    const got = { 처음부터: await view(X, x0), 비운그시각: await view(X, x1), 비운뒤: await view(X, x2), 그다음: await view(X, x3), 가지: await view(Y, x2) };
    setContextBoundary(CH, Y, x1);
    const gotY = await view(Y, x2);
    const want = { 처음부터: [null, [[xa, true], [xb, true], [xc, false], [xd, false]]], 비운그시각: [xa, [[xb, true], [xc, false], [xd, false]]], 비운뒤: [null, [[xc, false], [xd, false]]], 그다음: [xc, [[xd, false]]], 가지: [xb, [[yc, false]]] };
    out.push(assert("★비우기 전 글은 표시되고 그 뒤의 글로는 이어지며, 비운 뒤에서 앞(previous)은 경계를 넘지 않는다 — 경계는 조회한 대화의 것이다",
      fy && JSON.stringify([got, gotY]) === JSON.stringify([want, [null, [[yc, false]]]]), { got, gotY, want }));

    // ── ⑤ 전문·검색 응답은 종전과 한 글자도 다르지 않다 ──────────────────────────
    const at = (id: number): string => iso((db.prepare(`SELECT ts FROM chat_log WHERE id = ?`).get(id) as { ts: number }).ts);
    const full = (id: number, key: string, text: string, from: number): string =>
      JSON.stringify({ ok: true, message: { id, at: at(id), threadKey: key, role: "assistant", length: text.length, offset: from, text: text.slice(from, from + 20_000), ...(from + 20_000 < text.length ? { nextOffset: from + 20_000 } : {}) } });
    const texts = await Promise.all([[A, longId, 0], [A, longId, 20_000], [A, longId, 40_000], [A, longId, 12_345], [K, inherited, 0], [X, xb, 0]].map(([threadKey, id, offset]) => raw("search_conversations", { threadKey, id, offset })));
    out.push(assert("★전문 응답의 바이트가 종전 모양 그대로다 — 2만 자 쪽 · 임의 offset · 가지 · 비우기 전",
      JSON.stringify(texts) === JSON.stringify([full(longId, A, long, 0), full(longId, A, long, 20_000), full(longId, A, long, 40_000), full(longId, A, long, 12_345), full(inherited, P, body, 0), full(xb, X, "해오라기 답", 0)]), texts.map((t) => t.slice(0, 200))));
    const hitOf = (id: number, threadKey: string, session: string, role: string, text: string): unknown => ({ at: at(id), session, threadKey, channel: CH, role, text });
    const s5 = await raw("search_conversations", { query: "해오라기", threadKey: X });
    out.push(assert("★검색 응답의 바이트도 종전 모양 그대로다 — 비운 대화에서도 칸이 늘지 않는다",
      s5 === JSON.stringify({ ok: true, query: "해오라기", count: 3, total: 3, truncated: false, scope: (JSON.parse(s5) as { scope: unknown }).scope, hits: [hitOf(xc, X, "비운 대화", "user", "해오라기 다시"), hitOf(xb, X, "비운 대화", "assistant", "해오라기 답"), hitOf(xa, X, "비운 대화", "user", "해오라기 승인")] }), s5));
    const SK = "sk-" + "proj-MKSKabcdefghij0123456789", M = `dashboard:${randomUUID()}`;
    seed(M, "가림");
    const secret = say(M, "assistant", `${"가".repeat(7_000)} ${SK} ${"나".repeat(10_000)}`);
    const inReq = entry("search_conversations", await raw("search_conversations", { threadKey: M, id: secret }));
    out.push(assert("★상한을 넘는 전문의 비밀값은 Codex 입력에 가려 실린다(앞 8천 자 보기 안에 있는 값)", inReq.includes("…[중략") && inReq.includes("REDACTED") && !inReq.includes("MKSK"), inReq.slice(6_900, 7_400)));

    const period = JSON.parse(await raw("list_conversations", { since: iso(clock - 600_000) })) as Record<string, unknown>;
    out.push(assert("threadKey 없이 부른 기간 훑기는 종전 모양 그대로다", JSON.stringify(Object.keys(period)) === JSON.stringify(["ok", "period", "totalSessions", "totalMessages", "shown", "truncated", "sessions"]) && period.totalSessions === 9, period));

    // ── ⑥ 상한을 바꾼 설정 — 실제 Codex 진입이 돌려준 글만으로(자식 프로세스, 상한은 모듈을 읽을 때 정해진다) ─────
    const CAPS = [200, 257, 300, 999, 4_000, 16_000, 21_000, 60_000];
    const runs = await Promise.all(CAPS.map(async (cap) => {
      const r = await spawnWithin(90_000, `chat-recall-${cap}`, ["--import", "tsx", fileURLToPath(new URL("./_chat-recall-low-cap-child.ts", import.meta.url))],
        { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CODEX_TOOL_OUTPUT_ENTRY_CAP: String(cap) } });
      const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      return (line === undefined ? { cap, err: r.timedOut ? "timeout" : r.err.slice(-400) } : JSON.parse(line)) as Record<string, unknown>;
    }));
    out.push(assert("★상한이 낮거나 높아도(200~60,000자) 어댑터가 돌려준 글만으로 검색 → 번호 → 전문 끝까지 → 검색어 없는 철회까지 가고, 줄어든 번호 목록도 되찾아 끝까지 잇는다",
      runs.every((c, i) => c.cap === CAPS[i] && ["ids", "same", "undo", "walked"].every((k) => c[k] === true)), runs));
    return out;
  },
};
