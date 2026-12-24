/**
 * SELF_GROWTH.md 확정 지침 층 (파일 관리 헬퍼).
 *
 * 위치: `<TIGUCLAW_HOME>/SELF_GROWTH.md` (getPaths().selfGrowthMd) — AGENT.md·SYSTEM.md
 *  와 동급 홈 markdown. 매 턴 프롬프트에 실린다(`formatSelfGrowthDirectives`, 08-02~).
 *  쓰는 쪽은 코어 도구 `confirm_feedback` 의 사용자 확정분(user, `capabilities/directives-mcp.ts`, 2026-10-13) 하나다.
 *  ★`source: auto` 블록은 옛 자가성장 플러그인(2026-11-03 제거)이 남긴 데이터다 — 새로 쓰는 쪽은 없지만 기존 파일에 남아
 *   있으니 읽고·보존하고·`set` 때 만료(TTL·상한)를 계속 적용한다. 이름(`SELF_GROWTH.md`·`selfGrowthMd`)은 데이터의 주소라 그대로 둔다.
 *
 * 설계 (임무 §1):
 *  - **원자적 쓰기**: temp 파일(`SELF_GROWTH.md.tmp-<pid>-<n>`) write → 같은 dir 로 rename.
 *    부분 쓰기·crash 중 손상 방지 (POSIX rename atomicity). 항상 *전체 파일*을 재직렬화해
 *    rename 으로 교체 (append 아님 — append 는 부분쓰기 위험 + 키 덮어쓰기 불가).
 *  - **단일 writer 직렬화**: 모든 변경(upsert/delete)을 in-process promise chain
 *    (`writeLock`) 으로 직렬화. 동시 쓰기로 last-write-wins 충돌·tmp 경합이 안 나게 한다.
 *    같은 프로세스 단일 writer 가정(데몬 1 인스턴스).
 *  - **교정 가능 구조**: 각 지침에 안정 키(상황 slug). 같은 키 재확정 시 그 블록을 *덮어씀*
 *    (append 아님). 사람이 읽는 markdown + 비서 1 Read 통독.
 *  - **하드캡·TTL**: 쓸 때(`upsertDirective`) top-N(DIRECTIVE_HARD_CAP) 초과분과 TTL(DIRECTIVE_TTL_DAYS) 지난
 *    auto 지침을 함께 정리한다. user 는 둘 다에서 보호된다.
 *
 * 견고성: 모든 공개 함수 try/catch boundary — 파일 I/O 실패해도 throw 0(데몬 생존).
 *  파싱 실패 시 빈 목록으로 수렴(손상 파일이 후속 쓰기를 막지 않음 — 다음 쓰기가 정상 재생성).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { getPaths } from "../core/paths.js";

// ─── 상수 ────────────────────────────────────────────────────────────────────

/** 확정 지침 최대 보관 수 — 초과 시 가장 오래 안 쓰인 것부터 제거. */
export const DIRECTIVE_HARD_CAP = 50;

/** 미사용 지침 TTL(일) — 마지막 확정·사용 이후 이 기간 지나면 정리. */
export const DIRECTIVE_TTL_DAYS = 120;

/** 파일 헤더 — 비서가 1 Read 로 맥락을 잡게. */
const FILE_HEADER = `# SELF_GROWTH.md — 확정 지침 층

이 파일은 사용자 반응에서 배운 규칙을 모은 운영 메모리입니다.

- 확정 지침은 매 턴 프롬프트에 실립니다(\`source: user\` 먼저, 상한 있음). 쓰기는 \`confirm_feedback\` 도구로만.
- 각 지침은 안정 키(상황 slug)로 식별되며 같은 상황 재확정 시 덮어쓰기됩니다(중복 누적 없음).
- 사용자 반응에서 온 지침은 \`source: user\` 로 표시됩니다. 옆의 \`confirmed: true\` 는 사용자가 그 문장을 확인한 것, \`confirmed: false\` 는 비서가 반응을 해석해 적은 것, 표시가 없으면 확인 여부를 모르는 예전 항목입니다. 예전 자동 지침(\`source: auto\`)이 남아 있으면 그대로 실리고, \`confirm_feedback\` 의 list·retire 로 보고 내릴 수 있습니다.

<!-- 이 아래 블록은 confirm_feedback 이 씁니다. 손으로 고치지 마세요 — 블록 밖 글은 다음 쓰기 때 사라지고, 머리 줄이 깨지면 쓰기가 멈춥니다. -->
`;

// 각 지침 블록 구분자 (machine-parse 가능 + 사람이 읽기 좋은 HTML 주석 마커).
// 본문에 이 둘이 들어가면 파일 전체가 읽히지 않는다 — 쓰는 쪽(`confirm_feedback`)이 같은 값으로 거절한다.
export const BLOCK_BEGIN = "<!-- directive:";
export const BLOCK_END = "<!-- /directive -->";

// ─── 데이터 모델 ──────────────────────────────────────────────────────────────

export type DirectiveSource = "auto" | "user";

export interface Directive {
  /** 안정 키 (상황 slug) — 같은 키 재확정 시 덮어쓰기 기준. */
  key: string;
  /** 사람·비서가 읽는 명령형 한 줄(+선택 다줄) 지침 본문. */
  text: string;
  /** user = 사용자 반응에서 온 것(`confirm_feedback`), auto = 옛 자가성장 플러그인이 남긴 자동 지침(새로 쓰는 쪽 없음 — 읽고 보존). */
  source: DirectiveSource;
  /**
   * user 지침에만: true = 사용자가 **이 문장**을 확인함 · false = 비서가 반응을 해석해 적음 · 없음 = 미상(이 칸이 생기기 전 항목).
   * 표시용이다 — 보호·만료·상한은 `source` 만 본다. 값은 `confirmedAfterWrite` 가 정한다.
   */
  confirmed?: boolean;
  /** 그룹/우선순위 표시용(선택). 예: "failure", "preference". */
  group?: string;
  /** 최초 확정 시각(ms). */
  createdAt: number;
  /** 마지막 확정·사용 시각(ms) — TTL·LRU 기준. */
  updatedAt: number;
}

// ─── 직렬화 / 파싱 ────────────────────────────────────────────────────────────

const escapeKey = (key: string): string => key.replace(/[^a-z0-9_.-]+/gi, "_");

const renderBlock = (d: Directive): string => {
  // 메타데이터는 마커 주석에 JSON 으로(사람이 본문만 읽어도 됨, 기계는 메타 파싱).
  const meta = JSON.stringify({
    key: d.key,
    source: d.source,
    group: d.group,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    confirmed: d.confirmed, // 미상(undefined)이면 JSON 에서 빠진다 — 예전 블록은 다시 써도 바이트가 그대로다.
  });
  const heading = d.group !== undefined ? `### [${d.group}] ${d.key}` : `### ${d.key}`;
  const confirmedNote = d.confirmed === undefined ? "" : `, confirmed: ${String(d.confirmed)}`;
  const tag = d.source === "user" ? ` (source: user${confirmedNote})` : "";
  return [
    `${BLOCK_BEGIN} ${escapeKey(d.key)} ${meta} -->`,
    `${heading}${tag}`,
    "",
    d.text.trim(),
    "",
    BLOCK_END,
  ].join("\n");
};

export const renderFile = (directives: Directive[]): string => {
  // 우선순위: source(user 먼저) → group → updatedAt desc. 사람이 보기 좋은 정렬.
  const sorted = [...directives].sort((a, b) => {
    if (a.source !== b.source) return a.source === "user" ? -1 : 1;
    const ga = a.group ?? "";
    const gb = b.group ?? "";
    if (ga !== gb) return ga.localeCompare(gb);
    return b.updatedAt - a.updatedAt;
  });
  const blocks = sorted.map(renderBlock).join("\n\n");
  return `${FILE_HEADER}\n${blocks}\n`;
};

/**
 * 파일 본문 파싱 — 마커 블록에서 메타 JSON 을 복원. 손상/구버전 블록은 skip(robust).
 * 파싱 실패 시 빈 배열(다음 쓰기가 정상 재생성). 절대 throw 안 함.
 */
export const parseFile = (body: string): Directive[] => {
  const out: Directive[] = [];
  if (typeof body !== "string" || body.length === 0) return out;
  // BLOCK_BEGIN 마커 줄에서 JSON 메타만 신뢰 (heading/본문은 표시용 — 메타가 진실 소스).
  const lines = body.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const beginIdx = line.indexOf(BLOCK_BEGIN);
    if (beginIdx === -1) {
      i++;
      continue;
    }
    // 메타 JSON 추출: `<!-- directive: <slug> {json} -->`
    const after = line.slice(beginIdx + BLOCK_BEGIN.length);
    const jsonStart = after.indexOf("{");
    const jsonEnd = after.lastIndexOf("}");
    let meta: Partial<Directive> | null = null;
    if (jsonStart !== -1 && jsonEnd !== -1 && jsonEnd > jsonStart) {
      try {
        meta = JSON.parse(after.slice(jsonStart, jsonEnd + 1)) as Partial<Directive>;
      } catch {
        meta = null;
      }
    }
    // 본문 = 다음 줄들 중 heading(### …) 다음, BLOCK_END 전까지.
    const textLines: string[] = [];
    let j = i + 1;
    let sawHeading = false;
    for (; j < lines.length; j++) {
      const l = lines[j]!;
      if (l.includes(BLOCK_END)) break;
      if (!sawHeading && l.trimStart().startsWith("###")) {
        sawHeading = true;
        continue;
      }
      if (sawHeading) textLines.push(l);
    }
    i = j + 1;
    if (
      meta !== null &&
      typeof meta.key === "string" &&
      meta.key.length > 0 &&
      typeof meta.createdAt === "number" &&
      typeof meta.updatedAt === "number"
    ) {
      out.push({
        key: meta.key,
        text: textLines.join("\n").trim(),
        source: meta.source === "user" ? "user" : "auto",
        group: typeof meta.group === "string" ? meta.group : undefined,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        // 없거나 형식이 다르면 미상 — 소급해서 확인·해석으로 추정하지 않는다.
        confirmed: meta.source === "user" && typeof meta.confirmed === "boolean" ? meta.confirmed : undefined,
      });
    }
  }
  return out;
};

// ─── 단일 writer 직렬화 ──────────────────────────────────────────────────────

// 모든 mutate 작업을 직렬화하는 promise chain. 쓰기가 동시에 들어와도(한 응답의 병렬 도구 호출 등)
// 한 번에 하나씩만 read-modify-write 한다(경합·last-write-wins 방지).
let writeLock: Promise<unknown> = Promise.resolve();
let tmpCounter = 0;

const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = writeLock.then(fn, fn);
  // 다음 작업이 이전 실패에 막히지 않게 — 결과 무시한 chain 으로 lock 만 이어감.
  writeLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
};

// ─── 저수준 read / atomic write ──────────────────────────────────────────────

/**
 * @param forWrite 쓰기 전에 읽는 것인가 — 그렇다면 **못 읽은 것을 «없다» 로 치지 않는다**(2026-10-09 적대 검토 P4).
 *  ★종전엔 어떤 읽기 오류든 `[]` 였고, 그 뒤 쓰기가 새 지침 하나만 담아 파일을 덮었다 — 권한·핸들 고갈 같은 일시 오류
 *   한 번에 사용자가 승격한 지침까지 통째로 사라졌다(chmod 000 으로 재현). 손으로 고치다 머리 JSON 이 깨진 블록도
 *   같은 길로 버려졌다. 그래서 쓰기 쪽은 «부재» 일 때만 빈 목록이고, 그 밖의 오류·깨진 블록이면 던져서 쓰기를 멈춘다.
 *  읽기 쪽(매 턴 지침 싣기)은 그대로 관대하다 — 깨진 블록 하나 때문에 나머지 지침까지 안 보이면 안 된다.
 */
const readDirectivesRaw = async (forWrite = false): Promise<Directive[]> => {
  const file = getPaths().selfGrowthMd;
  let body: string;
  try {
    body = await fs.readFile(file, "utf8");
  } catch (e) {
    if (!forWrite || (e as NodeJS.ErrnoException).code === "ENOENT") return []; // 부재 = 빈 목록.
    throw e;
  }
  const parsed = parseFile(body);
  if (forWrite) {
    const blocks = body.split(/\r?\n/).filter((l) => l.includes(BLOCK_BEGIN)).length;
    if (blocks > parsed.length) {
      throw new Error(`${file} 에 읽지 못한 지침 블록이 ${blocks - parsed.length}개 있어 쓰지 않습니다(덮으면 그 블록이 사라진다) — 블록의 머리 줄을 고쳐 주세요`);
    }
  }
  return parsed;
};

const atomicWrite = async (directives: Directive[]): Promise<void> => {
  const file = getPaths().selfGrowthMd;
  const dir = path.dirname(file);
  const tmp = path.join(
    dir,
    `.SELF_GROWTH.md.tmp-${process.pid}-${tmpCounter++}`,
  );
  const body = renderFile(directives);
  // temp write → 같은 dir 로 rename (atomic). dir 부재 시 mkdir(ensureHome 전 호출 대비).
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch {
    // 무시 — 이미 있거나 권한 문제면 write 에서 드러남.
  }
  await fs.writeFile(tmp, body, "utf8");
  try {
    await fs.rename(tmp, file);
  } catch (err) {
    // rename 실패 시 tmp 정리 시도 후 재throw (serialize 가 catch).
    try {
      await fs.unlink(tmp);
    } catch {
      // 무시.
    }
    throw err;
  }
};

// ─── 정리 (cap + TTL) ────────────────────────────────────────────────────────

/**
 * 캡·TTL 적용 — TTL 지난 auto 지침 제거 후, 하드캡 초과분을 updatedAt 오름차순(가장
 * 오래 안 쓰인 것)으로 제거. **user 승격 지침은 TTL·캡 양쪽에서 보호**(사용자 명시 확정은
 * 자동 폐기 금지 — 파괴적 행위 승인 원칙). auto 만 자동 정리 대상.
 */
export const applyCapAndTtl = (
  directives: Directive[],
  opts?: { cap?: number; ttlDays?: number; now?: number },
): { kept: Directive[]; removed: Directive[] } => {
  const cap = opts?.cap ?? DIRECTIVE_HARD_CAP;
  const ttlDays = opts?.ttlDays ?? DIRECTIVE_TTL_DAYS;
  const now = opts?.now ?? Date.now();
  const cutoff = now - ttlDays * 24 * 60 * 60 * 1000;

  const removed: Directive[] = [];
  // 1) TTL — auto 만, updatedAt 이 cutoff 이전.
  let kept = directives.filter((d) => {
    if (d.source === "user") return true;
    if (d.updatedAt <= cutoff) {
      removed.push(d);
      return false;
    }
    return true;
  });

  // 2) 하드캡 — 초과 시 auto 중 updatedAt 오름차순(LRU)으로 제거. user 는 보호.
  if (kept.length > cap) {
    const autos = kept
      .filter((d) => d.source === "auto")
      .sort((a, b) => a.updatedAt - b.updatedAt);
    let over = kept.length - cap;
    const dropKeys = new Set<string>();
    for (const d of autos) {
      if (over <= 0) break;
      dropKeys.add(d.key);
      removed.push(d);
      over--;
    }
    kept = kept.filter((d) => !dropKeys.has(d.key));
  }
  return { kept, removed };
};

// ─── 공개 API (전부 serialize + never-throw) ─────────────────────────────────

export interface UpsertDirectiveInput {
  key: string;
  text: string;
  source?: DirectiveSource;
  group?: string;
  /** 사용자가 이 문장을 확인했다는 근거가 있을 때만 true. 생략·false 의 뜻은 `confirmedAfterWrite`. */
  confirmed?: boolean;
}

/**
 * 쓰고 난 뒤의 `confirmed` — 판정은 **여기 한 곳**이다(상한을 재는 `planFeedback` 도 이걸로 표시 길이를 안다).
 *  - 확인 근거(true)가 있으면 확인.
 *  - 없으면: **같은 문장**의 user 지침은 있던 상태 그대로(확인은 안 잃고, 미상은 미상으로), 그 밖(새 규칙·바뀐 문장·auto 승격)은 해석.
 *    확인은 문장에 대한 것이라 문장이 바뀌면 이어받지 않는다.
 */
export const confirmedAfterWrite = (
  prev: { source: string; text: string; confirmed?: boolean } | undefined,
  next: { source: string; text: string; confirmed?: boolean },
): boolean | undefined => {
  if (next.source !== "user") return undefined;
  if (next.confirmed === true) return true;
  return prev?.source === "user" && prev.text.trim() === next.text.trim() ? prev.confirmed : false;
};

/**
 * 확정 지침 upsert — 같은 key 있으면 본문·source·group 덮어쓰기(append 아님) + updatedAt
 * 갱신, 없으면 추가. 쓰기 후 cap·TTL 적용. 직렬화 + never-throw.
 *
 * ★**사용자 확정분은 `source: "user"` 쓰기만 바꾼다** (2026-10-13 아스트라 검토). 자동 쪽은 읽고 → 판단(LLM, 수 초) → 쓰기라
 *  그 사이에 사용자가 같은 key 를 고치면, 늦게 도착한 자동 쓰기가 본문을 옛 것으로 되돌리거나 출처를 `auto` 로 내렸다.
 *  판정을 **잠금 안의 최신 항목**으로 하므로 언제 읽어 뒀든 닫힌다. 이때는 아무것도 안 쓰고 **기존 항목을 그대로** 돌려준다 —
 *  호출자는 `result.source !== 요청한 source` 로 «안 바뀌었다» 를 안다(새로 적용했다고 알리지 않게).
 * @returns 성공 시 최종 Directive(보호돼 안 바뀌었으면 기존 항목), 실패 시 null.
 */
export const upsertDirective = (
  input: UpsertDirectiveInput,
): Promise<Directive | null> =>
  serialize(async () => {
    try {
      const now = Date.now();
      const directives = await readDirectivesRaw(true);
      const idx = directives.findIndex((d) => d.key === input.key);
      const source = input.source ?? "auto";
      const confirmed = confirmedAfterWrite(directives[idx], { source, text: input.text, confirmed: input.confirmed });
      let result: Directive;
      if (idx >= 0) {
        const prev = directives[idx]!;
        if (prev.source === "user" && input.source !== "user") return { ...prev };
        result = {
          key: input.key,
          text: input.text,
          source,
          group: input.group ?? prev.group,
          createdAt: prev.createdAt,
          updatedAt: now,
          confirmed,
        };
        directives[idx] = result;
      } else {
        result = {
          key: input.key,
          text: input.text,
          source,
          group: input.group,
          createdAt: now,
          updatedAt: now,
          confirmed,
        };
        directives.push(result);
      }
      const { kept } = applyCapAndTtl(directives, { now });
      await atomicWrite(kept);
      return result;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(`self-growth-md: upsertDirective failed: ${reason}`);
      return null;
    }
  });

/** 전체 목록 (읽기 실패면 빈 배열). never-throw. */
export const listDirectives = (): Promise<Directive[]> =>
  serialize(async () => {
    try {
      return await readDirectivesRaw();
    } catch {
      return [];
    }
  });

/** 키로 1건 조회 (없으면 null). never-throw. */
export const getDirective = (key: string): Promise<Directive | null> =>
  serialize(async () => {
    try {
      const directives = await readDirectivesRaw();
      return directives.find((d) => d.key === key) ?? null;
    } catch {
      return null;
    }
  });

/** 키로 1건 삭제. 삭제했으면 true. never-throw. */
export const deleteDirective = (key: string): Promise<boolean> =>
  serialize(async () => {
    try {
      const directives = await readDirectivesRaw(true);
      const next = directives.filter((d) => d.key !== key);
      if (next.length === directives.length) return false;
      await atomicWrite(next);
      return true;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(`self-growth-md: deleteDirective failed: ${reason}`);
      return false;
    }
  });
