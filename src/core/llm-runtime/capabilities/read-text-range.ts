/**
 * Read 텍스트 경로 — **요청 구간만 스트림으로 읽는다** (2026-12-12).
 *
 * ★왜: 종전엔 `fs.readFile(abs, "utf8")` 로 파일 전체를 올린 뒤 `split("\n")` 으로 잘랐다.
 *  대시보드 첨부가 파일당 2GiB 까지 늘어 1GiB 로그·CSV 를 Read 하면 메모리를 파일 크기만큼
 *  쓰고, V8 문자열 한도를 넘으면 던진다(설계 docs/decisions/2026-12-11-dashboard-large-attachments-design.md §7-2).
 *
 * 지키는 것:
 *  - 메모리는 파일 크기가 아니라 (반환 상한 + 청크 버퍼) 에 비례한다. offset 앞 줄은 **세기만** 한다.
 *  - 상한 이하 구간은 종전 `raw.split("\n").slice(start, start+limit).join("\n")` 와 **같은 본문**,
 *    같은 `ActivityRead` 를 낸다(바이트 단위 — 구간 경계가 언제나 `\n` 이라 UTF-8 디코딩 상태가 깨끗하다).
 *  - 반환 상한(문자)에 걸리면 **문자(코드 포인트) 경계에서** 자르고, 어디까지 읽었는지와 이어 읽을
 *    바이트 위치(`byteOffset`)를 말한다. 읽지 않은 범위를 읽었다고 표시하지 않는다.
 *  - 요청 구간을 다 채우면 나머지 파일은 읽지 않는다(그래서 총 줄 수는 모른다 — 말하지 않는다).
 */
import { promises as fs } from "node:fs";
import type { ActivityRead } from "../types.js";

export interface ReadTextRangeOptions {
  /** 1-based 시작 줄(종전 `offset`). `byteOffset` 과 함께 쓰지 않는다. */
  readonly line?: number;
  /** 이 바이트 위치부터 읽는다(앞선 Read 의 이어 읽기 안내 값). 문자 중간이면 그 문자의 첫 바이트로 물린다. */
  readonly byteOffset?: number;
  readonly limit: number;
  /** 본문 상한(UTF-16 문자 수 — 종전 `READ_BODY_HARD_CAP` 의미). */
  readonly maxChars: number;
  /** 시험용 — 청크 크기를 작게 주면 경계 처리가 드러난다. */
  readonly chunkBytes?: number;
}

export interface ReadTextRangeResult {
  /** 모델에 돌려줄 글(잘렸으면 `…` 와 이어 읽기 안내 포함). */
  readonly text: string;
  readonly read: ActivityRead;
  /** 턴 캐시용 — 종전 `slice.length`(잘렸으면 실제 반환 줄 수). */
  readonly cacheLines: number;
  /** 턴 캐시용 — 종전 `body.length`(잘렸으면 `…` 포함, 안내문 제외). */
  readonly cacheBytes: number;
}

const NL = 0x0a;
const DEFAULT_CHUNK = 1 << 20;

/**
 * UTF-8 → UTF-16 문자 수 세기 — **실제 디코더(`Buffer.toString`, WHATWG 대체 규칙)를 넘지 않게** 센다(R1 결함 6).
 * ★종전엔 이어지는 바이트를 무조건 0 으로 셌다 — 앞 8KiB 가 정상 텍스트이고 뒤에 깨진 바이트가 이어지는 파일에서
 *  디코더는 바이트마다 U+FFFD 를 내는데 우리는 0 으로 세어, 상한을 넘는 본문을 잘림 표시 없이 돌려줄 수 있었다.
 * 규칙: 새 문자 시작 바이트에서 1 을 더하고, 4바이트 문자는 **마지막 바이트까지 유효하게 이어졌을 때** 1 을 더한다(서로게이트 쌍).
 *  이어지는 바이트는 허용 범위 안일 때만 잇고, 아니면 앞 문자를 끝내(디코더가 U+FFFD 하나 — 시작 때 이미 셌다) 그 바이트를 새 시작으로 센다.
 *  → 디코더 길이와 **같다**(끊긴 4바이트를 2 로 세면 상한 이하 본문을 거짓으로 잘랐다 — GPT R2).
 * ★자르는 자리(문자 경계)는 시작 바이트에서만 정한다 — 마지막 바이트의 +1 은 경계가 아니다(서로게이트 쌍을 쪼개지 않는다).
 */
class Utf8Units {
  private need = 0;
  private four = false;
  private lower = 0x80;
  private upper = 0xbf;
  /** 이 바이트가 더하는 단위 수. 0 = 앞 문자를 잇는 바이트(문자 경계가 아니다). */
  add(b: number): number {
    if (this.need > 0) {
      if (b >= this.lower && b <= this.upper) {
        this.need--;
        this.lower = 0x80;
        this.upper = 0xbf;
        return this.need === 0 && this.four ? 1 : 0;
      }
      this.need = 0;
      this.lower = 0x80;
      this.upper = 0xbf;
    }
    this.four = false;
    if (b <= 0x7f) return 1;
    if (b >= 0xc2 && b <= 0xdf) { this.need = 1; return 1; }
    if (b >= 0xe0 && b <= 0xef) { this.need = 2; if (b === 0xe0) this.lower = 0xa0; if (b === 0xed) this.upper = 0x9f; return 1; }
    if (b >= 0xf0 && b <= 0xf4) { this.need = 3; this.four = true; if (b === 0xf0) this.lower = 0x90; if (b === 0xf4) this.upper = 0x8f; return 1; }
    return 1; // 홀로 선 이어지는 바이트·C0/C1·F5~FF — 디코더가 U+FFFD 하나
  }
  /** 다바이트 문자 중간인가(시작 바이트를 받고 아직 끝나지 않음). */
  pending(): boolean {
    return this.need > 0;
  }
  /** 이 바이트가 지금 문자를 잇는가(새 문자의 시작이 아님). 상태를 바꾸지 않는다. */
  continues(b: number): boolean {
    return this.need > 0 && b >= this.lower && b <= this.upper;
  }
}

export const readTextRange = async (abs: string, opts: ReadTextRangeOptions): Promise<ReadTextRangeResult> => {
  const chunkBytes = Math.max(1, opts.chunkBytes ?? DEFAULT_CHUNK);
  const { limit, maxChars } = opts;
  // 유효하지 않은 UTF-8(문자 수 0 으로 세는 바이트)만 이어져도 메모리가 묶이도록 바이트 상한을 따로 둔다.
  const maxBytes = maxChars * 4 + 4;
  const byteMode = opts.byteOffset !== undefined;
  const fh = await fs.open(abs, "r");
  try {
    const buf = Buffer.alloc(chunkBytes);
    let pos = 0; // 다음에 읽을 파일 위치
    let newlinesBefore = 0; // 구간 시작 앞의 줄바꿈 수
    let lastByte = -1; // 지금까지 읽은 마지막 바이트(파일 끝 개행 판정)
    let begin: number | undefined; // 구간 시작 바이트(정해지면)

    if (byteMode) {
      // 문자 중간을 가리키면 앞으로 물린다(최대 3바이트) — 건너뛰기보다 겹쳐 읽는 쪽이 정직하다.
      let at = Math.max(0, opts.byteOffset!);
      if (at > 0) {
        // ★«문자 중간» 은 디코더 기준으로 가린다 — 1~3바이트 앞의 시작 바이트에서 `at` 까지가 **유효하게 이어질 때만** 물린다.
        //  `10xxxxxx` 모양만 보면 홀로 선 깨진 바이트(디코더에선 그 자체가 U+FFFD 한 글자) 위에서 앞 글자로 되돌아가
        //  같은 구간을 다시 읽는다(이어 읽기가 끝나지 않는다).
        const back = Buffer.alloc(4);
        const from = Math.max(0, at - 3);
        const { bytesRead } = await fh.read(back, 0, Math.min(4, at - from + 1), from);
        const idx = at - from;
        if (idx < bytesRead) {
          for (let k = 1; k <= idx; k++) {
            const u = new Utf8Units();
            u.add(back[idx - k]!);
            if (!u.pending()) continue; // 다바이트 문자의 시작 바이트가 아니다(시작 바이트 범위는 `Utf8Units` 한 곳이 안다)
            let ok = true;
            for (let j = idx - k + 1; j <= idx; j++) { if (!u.continues(back[j]!)) { ok = false; break; } u.add(back[j]!); }
            if (ok) { at -= k; break; }
          }
        }
      }
      // 시작 줄 번호는 앞의 줄바꿈을 **세어서** 안다(보관하지 않는다).
      while (pos < at) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(chunkBytes, at - pos), pos);
        if (bytesRead === 0) break;
        const v = buf.subarray(0, bytesRead);
        for (let i = v.indexOf(NL); i !== -1; i = v.indexOf(NL, i + 1)) newlinesBefore++;
        lastByte = v[bytesRead - 1]!;
        pos += bytesRead;
      }
      begin = pos;
    } else if ((opts.line ?? 1) <= 1) {
      begin = 0;
    }
    const start = byteMode ? newlinesBefore : (opts.line ?? 1) - 1;

    // ─── 수집 상태 ───
    const parts: Buffer[] = [];
    let collected = 0; // 구간 안에서 본 바이트 수
    let units = 0; // 구간 본문의 UTF-16 문자 수(유효 UTF-8 기준)
    let nlInRange = 0;
    let cutAt: number | undefined; // 상한-1 문자를 넘기지 않는 마지막 문자 경계(구간 기준)
    let stop: "limit" | "cap" | "eof" | undefined;
    let over = false; // 상한을 넘었다 — 잘린다(남은 건 지금 문자를 마저 담는 일뿐)
    const u8 = new Utf8Units();

    while (stop === undefined) {
      const { bytesRead } = await fh.read(buf, 0, chunkBytes, pos);
      if (bytesRead === 0) { stop = over ? "cap" : "eof"; break; }
      const v = buf.subarray(0, bytesRead);
      let i = 0;
      if (begin === undefined) {
        // offset 앞 줄: 줄바꿈만 센다(내용은 보관하지 않는다).
        for (let j = v.indexOf(NL); j !== -1; j = v.indexOf(NL, j + 1)) {
          newlinesBefore++;
          if (newlinesBefore === start) { begin = pos + j + 1; i = j + 1; break; }
        }
        if (begin === undefined) { lastByte = v[bytesRead - 1]!; pos += bytesRead; continue; }
      }
      const segStart = i;
      for (; i < bytesRead; i++) {
        const b = v[i]!;
        // 상한을 넘었으면 지금 문자의 이어지는 바이트까지만 더 담고 멈춘다(첫 문자를 통째로 줄 수 있게).
        if (over && (!u8.continues(b) || collected > maxBytes + 4)) { stop = "cap"; break; }
        if (!over && b === NL && nlInRange + 1 === limit) { stop = "limit"; break; }
        const charStart = !u8.continues(b);
        const add = u8.add(b);
        // 상한-1 문자에 들어가는 마지막 **문자 경계** — 잘릴 때 여기서 끊는다(다바이트 문자를 쪼개지 않는다).
        //  경계는 시작 바이트에서만 · 4바이트 시작은 2 단위로 보고 판단한다(완성되면 2 — 끊겨도 일찍 자를 뿐).
        if (charStart && cutAt === undefined && units + (u8.pending() && b >= 0xf0 ? 2 : add) > maxChars - 1) cutAt = collected;
        units += add;
        collected++;
        if (b === NL) nlInRange++;
        if (units > maxChars || collected > maxBytes) over = true;
      }
      parts.push(Buffer.from(v.subarray(segStart, i)));
      if (stop === undefined) lastByte = v[bytesRead - 1]!;
      pos += bytesRead;
    }

    const region = Buffer.concat(parts);
    const baseLine = start + 1;

    if (stop === "cap") {
      let cut = cutAt ?? collected - 1;
      // 첫 문자도 상한에 안 들어가면(상한이 아주 작을 때만) 그 문자 하나는 준다 — 이어 읽기가 제자리를 돌지 않게.
      if (cut === 0) do cut++; while (cut < region.length && (region[cut]! & 0xc0) === 0x80);
      const retained = region.subarray(0, cut).toString("utf8");
      const nextByte = begin! + cut;
      const midLine = !retained.endsWith("\n");
      const retainedCount = retained.split("\n").length - (midLine ? 0 : 1);
      const body = `${retained}…`;
      const lastLine = baseLine + Math.max(0, retainedCount - 1);
      // ★읽지 않은 범위를 읽었다고 하지 않는다 — 반환한 끝과 이어 읽을 자리만 말한다(총 줄 수는 모른다).
      const text =
        `${body}\n\n(반환 상한 ${maxChars.toLocaleString("en-US")}자에 걸려 여기까지만 읽었습니다 — ` +
        `${baseLine}~${lastLine}번째 줄${midLine ? `(${lastLine}번째 줄은 중간에서 끊김)` : ""}, 파일의 ${nextByte}바이트 위치 앞까지. ` +
        `이어 읽으려면 Read 에 같은 path 와 byteOffset=${nextByte} 를 주세요(offset 없이).)`;
      return {
        text,
        read: {
          kind: "text", startLine: baseLine, returnedLineCount: retainedCount, sourceTruncated: true,
          ...(midLine ? { partialLastLine: true } : {}),
        },
        cacheLines: retainedCount,
        cacheBytes: body.length,
      };
    }

    const body = region.toString("utf8");
    if (stop === "limit") {
      return { text: body, read: { kind: "text", startLine: baseLine, returnedLineCount: limit }, cacheLines: limit, cacheBytes: body.length };
    }
    // 파일 끝까지 왔다 — 종전 `raw.split` 산식을 그대로 재현한다.
    const fileEmpty = lastByte === -1 && region.length === 0;
    const endsNL = lastByte === NL;
    let sliceLength: number;
    let selectedCount: number;
    if (begin === undefined) {
      sliceLength = 0; // offset 이 줄 수를 넘었다
      selectedCount = 0;
    } else if (byteMode && region.length === 0) {
      sliceLength = 0; // 파일 끝 이후를 가리켰다
      selectedCount = 0;
    } else {
      sliceLength = Math.min(limit, nlInRange + 1);
      selectedCount = Math.max(0, Math.min(sliceLength, nlInRange + 1 - (endsNL ? 1 : 0)));
    }
    const read: ActivityRead = fileEmpty ? { kind: "empty" }
      : selectedCount === 0 ? { kind: "eof" }
      : { kind: "text", startLine: baseLine, returnedLineCount: selectedCount };
    return { text: body, read, cacheLines: sliceLength, cacheBytes: body.length };
  } finally {
    await fh.close();
  }
};
