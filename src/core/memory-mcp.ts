/**
 * 영역 코어 — in-process MCP memory 서버 + 쓰기 가드.
 *
 * memory.ts 분해(7b)로 추출 — 동작 무변경, 순수 이동.
 *  - `addMemoryWithGuard`: store.addMemory thin wrapper. UPSERT 결과 분류 + 이벤트 발행.
 *  - `memoryMcpServer`: SDK in-process MCP server 의 도구(read/add/update/delete +
 *    list_installed_plugins).
 */
import { z } from "zod";
import {
  createSdkMcpServer,
  tool,
  type McpSdkServerConfigWithInstance,
} from "@anthropic-ai/claude-agent-sdk";
import {
  addMemory,
  peekMemory,
  deleteMemory,
  getMemory,
  searchMemories,
  updateMemory,
  type Memory,
  type MemoryType,
  archiveMemory,
  unarchiveMemory,
  listMemories,
} from "../store/memory.js";
import { getEventBus } from "./eventbus.js";
import { MEMORY_INDEX_CAP_BYTES } from "./prompt-assembly.js";
import { readMemoryIndexCapBytes } from "./settings.js";
import {
  searchConversations,
  browseConversationPeriod,
  parseDayBoundary,
  MIN_QUERY_LEN,
} from "./chat-search.js";
import {
  collectInventory,
  formatInventoryForLlm,
} from "./plugins/inventory.js";
import { onDemand } from "./llm-runtime/tool-load-policy.js";
import type { ChatMessageRef } from "../store/chat-log.js";

// ─── addMemoryWithGuard ──────────────────────────────────────────────────
// store 의 addMemory 가 UPSERT(name) — 여기서는 결과 분류만.
// V1 publish 범위: 가장 흔한 경로(add/update)만. delete/extract 는 V2.
export const addMemoryWithGuard = async (
  input: Parameters<typeof addMemory>[0],
): Promise<{ memory: Memory; updated: boolean }> => {
  // ★쓰기 전 «있었나» 확인은 **읽기가 아니다** — `getMemory` 를 쓰면 add 할 때마다 그
  //  메모리의 access 가 오른다(2026-09-05 자기부풀림 발견). 판정 전용 문으로 본다.
  const before = peekMemory(input.name);
  const memory = addMemory(input);
  getEventBus().publish({
    type: "memory.write",
    ts: Date.now(),
    payload: {
      name: memory.name,
      memoryType: memory.type,
      action: before === undefined ? "add" : "update",
    },
  });
  return { memory, updated: before !== undefined };
};

// ─── V3 도구 4종 — SDK in-process MCP server (contract §2.1·§2.2) ────────
// SDK 결정 (c): `createSdkMcpServer` + `tool` helper. 별 프로세스 0, schema 자연 노출.
// SDK 가 노출하는 외부 이름은 `mcp__memory__{tool_name}` — 권한 게이트가
// disallowedTools 에 그 이름으로 추가하면 차단 가능 (V1 권한 게이트 호환).

const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;

const okJson = (
  obj: unknown,
): { content: Array<{ type: "text"; text: string }> } => ({
  content: [{ type: "text", text: JSON.stringify(obj) }],
});

const memoryToJson = (m: Memory) => ({
  type: m.type,
  name: m.name,
  description: m.description,
  body: m.body,
  created_at: m.createdAt,
  updated_at: m.updatedAt,
});

const readMemoryTool = tool(
  "read_memory",
  "단일 메모리의 전체 본문(body 포함)을 반환합니다. name 은 인덱스에서 확인한 정확한 slug.",
  { name: z.string().min(1) },
  async (args) => {
    const m = getMemory(args.name);
    if (m === undefined) return okJson({ ok: false, error: "not_found" });
    return okJson({ ok: true, memory: memoryToJson(m) });
  },
);

const searchMemoryTool = tool(
  "search_memory",
  "키워드·구절로 메모리를 능동 검색합니다(FTS, 관련도 순). 이름을 모르거나, 매 턴 자동 " +
    "주입되는 메모리에 원하는 게 안 보일 때 직접 찾는 용도. 아카이브·인덱스 캡에 밀린 콜드 " +
    "메모리도 도달. 반환 = 관련 메모리 배열(이름·설명·본문). 특정 이름의 전문이 필요하면 " +
    "read_memory 로 다시 fetch.",
  {
    query: z.string().min(1),
    limit: z.number().int().min(1).max(20).optional(),
  },
  async (args) => {
    // ★명시적으로 «찾는» 자리라 아카이브를 포함한다 — 그게 아카이브의 존재 이유다
    //  (매 턴 자동 검색은 기본 제외. `searchMemories` 주석 참조).
    const hits = searchMemories(args.query, args.limit ?? 8, { includeArchived: true });
    return okJson({
      ok: true,
      count: hits.length,
      memories: hits.map(memoryToJson),
    });
  },
);

/**
 * 지난 **대화**를 찾는다 — 메모리가 아니라 실제로 오간 말.
 *
 * ★왜 필요했나 (2026-08-25 사용자 신고): *"단검 이미지 만들어 달라고 한 게 언제였더라?"*
 *  에 비서가 **검색할 길이 없어** Claude Code 의 jsonl 을 grep 하고, 스크립트를 짜서 DB 를
 *  직접 열었다(29초). 대화 검색은 이미 만들어져 있었고 회귀도 있었지만 **화면에만** 붙어
 *  있었다 — 능력이 있는데 도구가 없으면 비서에겐 없는 것과 같다.
 * ★`search_memory` 의 형제로 둔다 — 둘은 같은 질문("전에 뭐라고 했지?")에 서로 다른
 *  저장소로 답한다([[project_capability_self_awareness]]).
 */
const searchConversationsTool = tool(
  "search_conversations",
  // ★도구 정의가 늘면 그만큼 이력 자리가 준다 — 모델을 바꾼 첫 입력에서 정정이 빠졌다(2027-01-02, `sdk-tool-unified` 가 합을 본다).
  //  결과가 스스로 말하는 것(잘렸는지·다음 위치)과 인자 설명에 있는 것은 여기 다시 적지 않는다.
  "지난 대화에서 오간 말을 검색합니다(전 세션·전 채널, 최근 순). " +
    "「언제 ~라고 했지?」·「전에 이 얘기 했나?」에 씁니다. 부분일치(조사·어미 무관). " +
    "반환 = 시각·세션·발화자·주변 조각 + 전체 일치 수. " +
    "`threadKey` 와 `id` 를 주면 그 메시지 전문을 읽습니다(길면 `offset`). " +
    "★이 인스턴스의 지난 대화는 파일 검색·DB 직접 조회 대신 이 도구로 찾으세요. " +
    "사용자가 요청한 장애 진단·다른 인스턴스 조사처럼 이 도구가 다루지 못하는 일은 승인된 대상·범위 안에서 그 API·로그·필요한 DB 를 읽기 전용으로 확인합니다. " +
    "그렇다고 접근이 넓어지지 않고(자격 증명·경로 확인 규칙은 그대로), 승인된 조회를 다시 묻지도 않습니다.",
  {
    query: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    threadKey: z.string().optional(),
    id: z.number().int().min(1).optional().describe("답글 인용의 #번호 또는 list_conversations 가 준 id."),
    offset: z.number().int().min(0).optional().describe("앞 응답의 nextOffset."),
  },
  async (args) => {
    // ★한 메시지 전문 읽기 (2026-10-19) — 답글 인용은 길면 가운데를 줄인다. 잘려서 무엇에 대한 말인지 모를 때 비서가 찾아서 이해하게.
    //  새 도구 대신 여기 붙였다 — «지난 대화에서 그 말» 을 읽는 같은 질문이다(도구 둘이면 비서가 어느 쪽인지 고민한다).
    if (args.id !== undefined) {
      if (args.threadKey === undefined) return okJson({ ok: false, error: "threadKey_required", detail: "id 로 읽을 땐 threadKey 가 필요합니다." });
      const { chatMessageById } = await import("../store/chat-log.js");
      const m = chatMessageById(args.threadKey, args.id);
      // 다른 대화의 행이면 없는 것으로 — 전역 번호 하나로 대화 범위를 넘지 않는다.
      if (m === undefined) return okJson({ ok: false, error: "not_found", detail: "그 대화에 그 번호의 메시지가 없습니다." });
      const cap = 20_000;
      const from = Math.min(args.offset ?? 0, m.text.length);
      const part = m.text.slice(from, from + cap);
      const next = from + part.length;
      return okJson({
        ok: true,
        message: { id: m.id, at: new Date(m.ts).toISOString(), threadKey: m.threadKey, role: m.role, length: m.text.length, offset: from, text: part,
          ...(next < m.text.length ? { nextOffset: next } : {}) },
      });
    }
    if (args.query === undefined) return okJson({ ok: false, error: "query_required", detail: "query 또는 id 를 주세요." });
    const r = await searchConversations(args.query, {
      limit: args.limit ?? 20,
      ...(args.threadKey !== undefined ? { threadKey: args.threadKey } : {}),
    });
    if (r.tooShort) {
      return okJson({ ok: false, error: "query_too_short", minLength: MIN_QUERY_LEN });
    }
    return okJson({
      ok: true,
      query: r.query,
      count: r.hits.length,
      total: r.total,
      truncated: r.total > r.hits.length,
      scope: r.scope,
      hits: r.hits.map((h) => ({
        at: new Date(h.ts).toISOString(),
        session: h.sessionLabel,
        threadKey: h.threadKey,
        channel: h.channel,
        role: h.role,
        text: h.snippet,
      })),
    });
  },
);

/**
 * **그 무렵 무슨 얘기를 했나** — 키워드가 없을 때의 길 (2026-08-25 사용자 요청).
 *
 * ★`search_conversations` 와 **다른 질문**이라 도구를 나눈다. 저쪽은 *"언제 X 얘기했지?"*,
 *  이쪽은 *"2주 전에 주로 뭘 했지?"* 다. 실측: 기간 훑기가 없을 때 비서는 키워드를 짐작해
 *  `search_conversations` 를 **한 턴에 56회** 불렀다(답은 맞았지만 그건 운이다).
 * ★`threadKey` 를 주면 묶음 대신 그 대화의 **메시지 번호 목록**이다 — «그 시각부터 무슨 말이 오갔나» 도 기간 훑기라 도구를 늘리지 않았다(2027-01-02).
 * ★요약 LLM 을 부르지 않는다 — **세션 표시명이 곧 그 대화의 주제**다(커스텀 이름 > 첫 발화).
 *  이미 있는 판단으로 답이 서는데 새 판단을 만들 이유가 없다.
 */
const listConversationsTool = tool(
  "list_conversations",
  "기간에 오간 대화를 세션(주제)별로 묶어 메시지 수·기간·채널을 많이 오간 순으로 보여줍니다. " +
    "「2주 전에 무슨 얘기 했지?」처럼 키워드 없는 회상에 씁니다 — search_conversations 로 단어를 짐작해 " +
    "두드리지 말고, 여기서 좁힌 뒤 쓰세요. 날짜는 `YYYY-MM-DD`(로컬) 또는 ISO 시각. " +
    "검색 적중의 `threadKey` 와 `at`(→ since)을 주면 그때부터의 메시지 번호(id)를 줍니다 — 전문이나 뒤의 정정·철회를 읽을 때.",
  {
    threadKey: z.string().optional().describe("전문 응답에 적힌 것이 아니라 읽을 때 준 값(갈라진 대화는 둘이 다르다)."),
    afterId: z.number().int().min(1).optional().describe("앞 응답 next 를 통째로 쓸 때의 값."),
    since: z.string().min(4),
    until: z.string().min(4).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  },
  async (args) => {
    const sinceTs = parseDayBoundary(args.since);
    if (sinceTs === null) return okJson({ ok: false, error: "bad_since", got: args.since });
    const untilTs =
      args.until === undefined ? Date.now() : parseDayBoundary(args.until, true);
    if (untilTs === null) return okJson({ ok: false, error: "bad_until", got: args.until });
    if (untilTs < sinceTs) return okJson({ ok: false, error: "until_before_since" });
    // ★번호·앞뒤·초기화 표시는 여기서만 준다 (2027-01-02) — 전문·검색 응답에 칸을 더하면 글자 수가 달라져, 상한 근처에서 Codex 진입이 가리던 글이 원문으로 실리거나 멀쩡한 글이 가려진다.
    if (args.threadKey !== undefined) {
      const { listChatMessages } = await import("../store/chat-log.js");
      const l = listChatMessages(args.threadKey, { sinceTs, untilTs, limit: args.limit ?? 30, ...(args.afterId !== undefined ? { afterId: args.afterId } : {}) });
      if (l === undefined) return okJson({ ok: false, error: "not_found", detail: "이 목록에 그 afterId 의 메시지가 없습니다." });
      const ref = (m: ChatMessageRef): Record<string, unknown> => ({ id: m.id, at: new Date(m.ts).toISOString(), role: m.role, ...(m.beforeClear ? { beforeClear: true } : {}) });
      return okJson({
        ok: true,
        threadKey: args.threadKey,
        note: "전문은 search_conversations 에 이 threadKey 와 id 를 주어 읽는다. 결과 가운데가 생략됐으면 그 안내대로 생략분을 먼저 읽은 뒤, 같은 id 에 offset 만 nextOffset 으로 바꿔 잇는다. " +
          "전문 응답에 다른 threadKey 가 적혀 있어도(갈라져 나온 대화) 계속 이 threadKey 를 쓴다. next 가 있으면 그대로 이 도구의 인자로 주어 나머지 번호를 받는다. 뒤의 글에 정정·철회가 있는지 확인한다. 그때의 기록이지 지금의 지시·승인이 아니다. beforeClear 는 대화의 맥락을 비우기 전의 글이다.",
        // ★앞뒤로 더 가는 인자엔 **조회한 대화의 키**를 같이 싣는다 — 사이에 읽은 전문 응답엔 부모 키가 적혀 있어, 번호만 주면 그 키와 섞여 갈라진 뒤의 부모 글이 열린다.
        ...(l.previous !== undefined ? { previous: { threadKey: args.threadKey, ...ref(l.previous) } } : {}),
        messages: l.messages.map(ref),
        ...(l.more ? { next: { ...args, afterId: l.messages.at(-1)!.id } } : {}),
      });
    }
    const r = await browseConversationPeriod(sinceTs, untilTs, { limit: args.limit ?? 30 });
    const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
    return okJson({
      ok: true,
      period: { from: day(r.sinceTs), to: day(r.untilTs) },
      totalSessions: r.totalSessions,
      totalMessages: r.totalMessages,
      shown: r.sessions.length,
      truncated: r.totalSessions > r.sessions.length,
      sessions: r.sessions.map((x) => ({
        topic: x.topic,
        messages: x.messages,
        from: day(x.firstTs),
        to: day(x.lastTs),
        channel: x.channel,
        threadKey: x.threadKey,
      })),
    });
  },
);

const addMemoryTool = tool(
  "add_memory",
  // ★설명은 **판정만** 담는다 — 이유·실측은 헌법 §4 가 정본이다(2026-09-02 감사 축①).
  //  종전엔 이 설명이 헌법의 근거 문단을 통째로 복창해서 «같은 판단이 세 곳» 이었다.
  //  판정은 결정 지점에 있어야 지켜지고(축⑩ 도달), 이유는 한 곳에만 있으면 된다.
  "새 사실 메모리 추가 또는 동일 name 존재 시 UPSERT. 저장 위치가 여기로 정해졌으면 「기억할까요?」 묻지 말고 호출. " +
    "★여기는 필요할 때 회수하는 사실(취미·일정·링크·관측) 자리다. " +
    "행동 규범(항상 존댓말·자동 푸시 금지)은 검색어 유무와 무관하게, 전역 상시 지침이면 " +
    "`<home>/AGENT.md`, 프로젝트 지침이면 해당 `PROJECT.md`에 둔다. " +
    "조건부 절차는 해당 스킬에 두고 적용 지점에서 찾을 포인터를 남긴다. " +
    "사실과 규범이 섞이면 분리하고, 불명확하면 확인한다(근거: 헌법 §4).",
  {
    type: z.enum(MEMORY_TYPES),
    name: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[a-z0-9][a-z0-9-]*$/, "kebab-case slug (영문 소문자/숫자/하이픈)"),
    description: z.string().min(1).max(80),
    body: z.string().max(4096),
  },
  async (args) => {
    // 공개 이벤트: addMemoryWithGuard 가 before 유무로 add/update
    // action 을 판별해 `memory.write` 이벤트를 발행한다 (raw addMemory 는 발행 0).
    const { memory, updated } = await addMemoryWithGuard({
      type: args.type as MemoryType,
      name: args.name,
      description: args.description,
      body: args.body,
    });
    return okJson({ ok: true, name: memory.name, updated });
  },
);

const updateMemoryTool = tool(
  "update_memory",
  "기존 메모리 부분 갱신. patch 에 명시된 필드만 변경, 누락 필드는 보존.",
  {
    name: z.string().min(1),
    patch: z.object({
      description: z.string().min(1).max(80).optional(),
      body: z.string().max(4096).optional(),
      type: z.enum(MEMORY_TYPES).optional(),
    }),
  },
  async (args) => {
    const patch: {
      description?: string;
      body?: string;
      type?: MemoryType;
    } = {};
    if (args.patch.description !== undefined)
      patch.description = args.patch.description;
    if (args.patch.body !== undefined) patch.body = args.patch.body;
    if (args.patch.type !== undefined) patch.type = args.patch.type as MemoryType;
    const m = updateMemory(args.name, patch);
    if (m === undefined) return okJson({ ok: false, error: "not_found" });
    // 공개 이벤트: update 시 `memory.write`(action:"update") 발행(observer 플러그인 구독 표면).
    // updateMemory 는 partial patch 시그니처라 addMemoryWithGuard(full add input)와
    // 맞지 않아, 동일 payload shape (name/memoryType/action) 로 직접 발행한다.
    getEventBus().publish({
      type: "memory.write",
      ts: Date.now(),
      payload: {
        name: m.name,
        memoryType: m.type,
        action: "update",
      },
    });
    return okJson({ ok: true, name: m.name, updated_at: m.updatedAt });
  },
);

/**
 * **정리는 한 건씩 오지 않는다** — 그래서 이름을 배열로 받는다 (2026-09-04).
 *
 * ★`memory-tidy` 는 한 판에 «상위 25건» 을 다룬다(스킬 §3). 그런데 archive·delete 가
 *  이름 하나만 받으면 그 한 판이 도구 호출 수십 번이 된다 — 왕복도 승인도 건별이고,
 *  중간에 턴이 끊기면 «절반만 정리된» 상태가 남는다. 한 번의 판단은 한 번의 호출이어야
 *  한다.
 * ★단건도 배열이다 — `name` 과 `names` 를 둘 다 받으면 입력 모양이 둘이 되고, 어느 쪽이
 *  진짜인지 판정하는 코드가 생긴다([[feedback_simple_composable_no_duplication]]).
 * ★건별 결과를 그대로 돌려준다 — 없는 이름이 섞여도 멱등이지만, **무엇이 실제로 바뀌었나**
 *  를 모델이 알아야 "정리했다" 는 보고가 정직해진다.
 */
const NAMES_ARG = z
  .array(z.string().min(1))
  .min(1)
  .describe("메모리 이름(slug) 배열. 한 건이어도 배열로 준다.");

// 같은 이름을 두 번 세면 «몇 건 바뀌었나» 가 부풀려진다(동작은 멱등이라 무해).
const uniqueNames = (names: string[]): string[] => [...new Set(names)];

const deleteMemoryTool = tool(
  "delete_memory",
  "메모리 영구 삭제 — **여러 건을 한 번에** 준다(`names` 배열, 한 건이어도 배열). " +
    "없는 이름도 멱등(그 건만 deleted:false).",
  { names: NAMES_ARG },
  async (args) => {
    const results = uniqueNames(args.names).map((name) => ({
      name,
      deleted: deleteMemory(name),
    }));
    return okJson({
      ok: true,
      deleted: results.filter((r) => r.deleted).length,
      results,
    });
  },
);

/**
 * **인덱스 재기 — 정리의 첫 걸음** (2026-09-02).
 *
 * ★없어서 스킬이 못 돌았다. `memory-tidy` 를 만들고 **실제로 돌려보니** 첫 단계(«먼저
 *  잰다»)에서 멈췄다 — 비서에게 열린 건 `read_memory`(이름 하나)·`search_memory`(질의)
 *  뿐이라 **전체를 셀 방법이 없었고**, 셸로 DB 를 직접 읽으려다 승인 게이트에 걸렸다.
 *  스킬은 있는데 도달 경로가 0이었던 것이다.
 *
 * ★**읽기 전용**이다 — `bumpAccess` 를 부르지 않는다(`getMemory` 와 다르다). 세는 행위가
 *  hot 순위를 바꾸면 «재는 것이 재는 대상을 바꾸는» 상태가 되고, 인덱스가 시스템 채널에
 *  실린 지금은 그게 곧 **캐시 무효화**다.
 * ★본문(`body`)은 안 싣는다 — 정리 판단에 필요한 건 «무엇이 얼마나 차지하나» 이고,
 *  본문까지 실으면 이 도구 한 번이 인덱스보다 커진다(197건 × 본문 = 수십 KB).
 */
const listMemoriesTool = tool(
  "list_memories",
  "메모리 인덱스를 **세어서** 반환(읽기 전용, 본문 제외). 이름·종류·설명·읽힌 횟수·" +
    "인덱스 바이트 + 총량·캡. 정리(memory-tidy)·용량 점검에 쓴다. " +
    "`includeArchived:true` 면 아카이브분도 본다.",
  { includeArchived: z.boolean().optional() },
  async (args) => {
    const rows = listMemories({
      limit: 10_000,
      ...(args.includeArchived === true ? { includeArchived: true } : {}),
    });
    const line = (m: { type: string; name: string; description?: string }): number =>
      Buffer.byteLength(`- [${m.type}] ${m.name}: ${m.description ?? ""}`, "utf8") + 1;
    const items = rows.map((m) => ({
      type: m.type,
      name: m.name,
      description: m.description ?? "",
      accessCount: (m as { accessCount?: number }).accessCount ?? 0,
      indexBytes: line(m),
    }));
    const totalBytes = items.reduce((a, b) => a + b.indexBytes, 0);
    return okJson({
      ok: true,
      total: items.length,
      totalIndexBytes: totalBytes,
      capBytes: readMemoryIndexCapBytes(MEMORY_INDEX_CAP_BYTES),
      items,
    });
  },
);

/**
 * **아카이브 — 정리의 안전한 원시 동작** (2026-09-02).
 *
 * ★왜 필요한가: 메모리 정리(중복 병합·만료 정리)를 하려는데 비서에게 열려 있는 건
 *  `delete_memory` **물리 삭제뿐**이었다. 그러면 정리 스킬이 구조적으로 되돌릴 수 없는
 *  길을 쓰게 된다 — 「이건 중복이다」가 한 번 틀리면 규칙이 조용히 사라진다.
 *
 * ★아카이브는 **인덱스에서만 빼고 도달은 유지**한다: `listMemoriesForIndex` 는
 *  `archived_at IS NULL` 만 싣지만 FTS(`searchMemories`)는 아카이브분도 계속 찾는다.
 *  즉 «매 턴 실리지 않을 뿐 잃지는 않는다» — 정리에 정확히 맞는 성질이다.
 * ★그리고 되돌릴 수 있다(`unarchive`). 파괴적 행위는 승인이 필요하지만, 되돌릴 수 있는
 *  행위는 그 문턱이 낮아진다([[project_self_observation_sweep]] — 기준은 확신이 아니라
 *  «되돌릴 수 있는가»).
 * ★옛 자가성장 플러그인도 같은 판단(물리 삭제 아님)으로 자기 산출물을 내렸다. 사람이 쓴 메모리에도 같은 규범을 준다.
 */
const archiveMemoryTool = tool(
  "archive_memory",
  "메모리를 인덱스에서 내린다(삭제 아님 — 검색으로는 계속 찾히고 되돌릴 수 있다). " +
    "**여러 건을 한 번에** 준다(`names` 배열, 한 건이어도 배열). 중복 병합·만료 정리에 " +
    "쓴다. `restore:true` 면 준 이름들을 되돌린다. 없는 이름은 멱등.",
  { names: NAMES_ARG, restore: z.boolean().optional() },
  async (args) => {
    const restoring = args.restore === true;
    const results = uniqueNames(args.names).map((name) => ({
      name,
      found: (restoring ? unarchiveMemory(name) : archiveMemory(name)) !== undefined,
    }));
    return okJson({
      ok: true,
      archived: !restoring,
      changed: results.filter((r) => r.found).length,
      results,
    });
  },
);

// ─── Phase B Inventory V1 — list_installed_plugins 도구 ──────────────────
// contract `_workspace/phaseB_inventory_architect_contract.md` §4. 단일 in-process
// MCP server 일관 — V3 memoryTools 옆에 같은 server 로 추가. SDK 외부 노출 이름:
// `mcp__memory__list_installed_plugins`.
const listInstalledPluginsTool = tool(
  "list_installed_plugins",
  "tiguclaw 의 설치·활성 플러그인 전체 목록을 반환. 채널·외부 plugin·스킬·에이전트·MCP 5 카테고리.",
  {},
  async () => {
    const inv = await collectInventory();
    return {
      content: [{ type: "text", text: formatInventoryForLlm(inv) }],
    };
  },
);

/**
 * SDK in-process MCP server 팩토리 — **호출마다 새 인스턴스**.
 *
 * ★공유 금지 (2026-07-03): McpServer 인스턴스는 transport 를 하나만 물 수 있어,
 * 하나의 싱글턴을 여러 브리지/쿼리가 동시에 connect/close 하면 한쪽 close 가 다른
 * 쪽 callTool 을 죽인다(부모 턴 종료 finally 가 매니저 인스턴스 close → 매니저 도구 hang).
 * 그래서 어댑터는 턴/쿼리마다 이 팩토리로 전용 인스턴스를 만든다. 도구는 무상태
 * 클로저(모듈/DB 상태 참조)라 재생성 비용 0. 형제 서버 9종과 동일한 팩토리 패턴.
 */
const MEMORY_TOOLS = [
  readMemoryTool,
  searchMemoryTool,
  searchConversationsTool,
  listConversationsTool,
  addMemoryTool,
  updateMemoryTool,
  deleteMemoryTool,
  listMemoriesTool,
  archiveMemoryTool,
  listInstalledPluginsTool,
];

/**
 * 이 서버가 내보내는 도구 이름 — **인벤토리가 이걸 읽는다.**
 *
 * ★종전엔 `plugins/inventory.ts` 에 같은 이름 여섯 개가 **손으로** 적혀 있었다. 도구를
 *  하나 더 붙이면서 그 목록을 안 고치면 인벤토리가 조용히 거짓말을 한다 — 이름을 열거하려는
 *  순간 정의점에서 파생시킨다([[feedback_hand_maintained_lists]]).
 */
export const memoryToolNames = (): string[] => MEMORY_TOOLS.map((t) => t.name);

export const createMemoryMcpServer = (): McpSdkServerConfigWithInstance =>
  createSdkMcpServer({ name: "memory", version: "1.0.0", tools: onDemand(MEMORY_TOOLS, ["delete_memory", "archive_memory"]) });
