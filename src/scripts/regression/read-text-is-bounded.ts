/**
 * 회귀: **Read 텍스트는 요청 구간만 읽는다** (2026-12-12).
 *
 * 사고 배경: Read 가 `fs.readFile(abs, "utf8")` 로 파일 전체를 올린 뒤 잘랐다. 첨부가 파일당 2GiB 까지
 *  늘면 1GiB 로그 하나에 메모리를 파일 크기만큼 쓰고, V8 문자열 한도를 넘으면 던진다
 *  (docs/decisions/2026-12-11-dashboard-large-attachments-design.md §7-2).
 *
 * 지키는 것:
 *  ①상한 이하 구간은 **종전 구현과 같은 본문·관측**(아래 `legacy` 는 바뀌기 전 코드를 그대로 옮긴 오라클) —
 *    청크 크기를 1바이트까지 줄여 경계를 흔들어도 같다.
 *  ②잘리면 종전처럼 `…` 와 같은 관측을 내고, 다바이트 문자를 쪼개지 않으며, 안내한 `byteOffset` 으로 이으면
 *    원문이 빠짐·겹침 없이 다시 붙는다.
 *  ③파일 전체를 읽지 않는다 — 실제로 읽은 바이트 수를 잰다(전체 readFile 로 되돌리면 빨강).
 *  ④도구 층: 새 매개변수가 기존 호출을 바꾸지 않고, `.ipynb`·허용 목록 순서는 그대로다.
 */
import { promises as fsp, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readTextRange } from "../../core/llm-runtime/capabilities/read-text-range.js";
import { createFileOpsMcpServer } from "../../core/llm-runtime/capabilities/file-ops-mcp.js";
import { adaptClaudeMcpServer } from "../../core/llm-runtime/adapters/_mcp-bridge.js";
import { readObservationFromContent, splitMcpToolContent } from "../../core/llm-runtime/adapters/_mcp-content.js";
import type { ActivityRead } from "../../core/llm-runtime/types.js";
import { assert, type Assertion, type RegressionCheck } from "./_framework.js";

/** 바뀌기 전 file-ops-mcp.ts Read 텍스트 경로(상한만 매개변수로) — 동작 비교의 기준. */
const legacy = (raw: string, offset: number, limit: number, cap: number) => {
  const lines = raw.split("\n");
  const start = offset - 1;
  const slice = lines.slice(start, start + limit);
  let body = slice.join("\n");
  const sourceTruncated = body.length > cap;
  if (body.length > cap) body = `${body.slice(0, cap - 1)}…`;
  const logicalCount = raw === "" ? 0 : lines.length - (raw.endsWith("\n") ? 1 : 0);
  const selectedCount = Math.max(0, Math.min(slice.length, logicalCount - start));
  const retainedBody = sourceTruncated ? body.slice(0, -1) : body;
  const retainedCount = retainedBody.split("\n").length - (retainedBody.endsWith("\n") ? 1 : 0);
  const read: ActivityRead = raw === "" ? { kind: "empty" }
    : selectedCount === 0 ? { kind: "eof" }
    : { kind: "text", startLine: start + 1,
        returnedLineCount: sourceTruncated ? Math.min(selectedCount, retainedCount) : selectedCount,
        ...(sourceTruncated ? { sourceTruncated: true, ...(!retainedBody.endsWith("\n") ? { partialLastLine: true } : {}) } : {}) };
  return { body, read, sliceLength: slice.length, sourceTruncated };
};

/** 실제로 읽은 바이트를 센다 — FileHandle.read 를 감싸고, 통째 읽기(readFile)는 따로 센다. */
const meter = async (probe: string) => {
  const fh = await fsp.open(probe, "r");
  const proto = Object.getPrototypeOf(fh) as { read: (...a: unknown[]) => Promise<{ bytesRead: number }>; readFile: (...a: unknown[]) => Promise<unknown> };
  await fh.close();
  const origRead = proto.read, origHandleReadFile = proto.readFile, origReadFile = fsp.readFile;
  const m = { bytes: 0, wholeReads: 0 };
  proto.read = async function (this: unknown, ...a: unknown[]) { const r = await origRead.apply(this, a); m.bytes += r.bytesRead; return r; };
  proto.readFile = async function (this: unknown, ...a: unknown[]) { m.wholeReads++; return origHandleReadFile.apply(this, a); };
  (fsp as { readFile: unknown }).readFile = async (...a: unknown[]) => { m.wholeReads++; return (origReadFile as (...x: unknown[]) => Promise<unknown>)(...a); };
  const restore = () => { proto.read = origRead; proto.readFile = origHandleReadFile; (fsp as { readFile: unknown }).readFile = origReadFile; };
  return { m, restore };
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export const check: RegressionCheck = {
  name: "read-text-is-bounded",
  guards: "Read 가 텍스트 파일 전체를 메모리에 올려 큰 첨부(수백 MiB~GiB 로그)에서 메모리를 파일 크기만큼 쓰거나 던지던 것 — 긴 한 줄은 이어 읽을 길이 없던 것",
  run: async (): Promise<Assertion[]> => {
    const out: Assertion[] = [];
    const dir = mkdtempSync(path.join(tmpdir(), "read-bounded-"));
    try {
      // ── ① 상한 이하: 종전과 같은 본문·관측·캐시 값 ─────────────────────────────
      const corpus: Array<[string, Buffer]> = [
        ["빈 파일", Buffer.alloc(0)], ["개행 하나", Buffer.from("\n")], ["개행 둘", Buffer.from("\n\n")],
        ["끝 개행 없음", Buffer.from("a")], ["끝 개행", Buffer.from("a\n")], ["두 줄", Buffer.from("a\nb")],
        ["보통", Buffer.from("alpha\nbeta\ngamma\ndelta\n")], ["공백 줄", Buffer.from(" \t\n\nnext")],
        ["한글·CRLF·이모지", Buffer.from("가나다\r\n라마\n😀x\n\n끝")],
        ["BOM", Buffer.from("﻿head\nbody\n")],
        ["잘못된 UTF-8", Buffer.from([0x61, 0xff, 0x0a, 0xe3, 0x81, 0x0a, 0x62, 0xf0, 0x9f])],
      ];
      const offsets = [1, 2, 3, 4, 5, 7], limits = [1, 2, 3, 2000], chunks = [1, 2, 3, 5, 1 << 20];
      const diffs: string[] = [];
      let compared = 0;
      for (const [name, bytes] of corpus) {
        const p = path.join(dir, `c-${compared}.txt`);
        writeFileSync(p, bytes);
        const raw = bytes.toString("utf8");
        for (const offset of offsets) for (const limit of limits) for (const chunkBytes of chunks) {
          const want = legacy(raw, offset, limit, 1_000_000);
          const got = await readTextRange(p, { line: offset, limit, maxChars: 1_000_000, chunkBytes });
          compared++;
          if (got.text !== want.body || !same(got.read, want.read) || got.cacheLines !== want.sliceLength || got.cacheBytes !== want.body.length) {
            if (diffs.length < 3) diffs.push(`${name} off=${offset} lim=${limit} chunk=${chunkBytes}: got ${JSON.stringify([got.text, got.read, got.cacheLines])} want ${JSON.stringify([want.body, want.read, want.sliceLength])}`);
          }
        }
      }
      out.push(assert("★상한 이하 구간은 종전 전체 적재와 본문·관측·캐시 값이 같다(청크 1바이트~1MiB)", diffs.length === 0, diffs.length === 0 ? `${compared}조합 동일` : diffs.join(" | ")));

      // 고정 기대값(오라클이 같이 틀려도 잡히게) — 종전 구현에서 실측한 값.
      {
        const p = path.join(dir, "fixed.txt");
        writeFileSync(p, "alpha\nbeta\ngamma\ndelta\n");
        const a = await readTextRange(p, { line: 2, limit: 2, maxChars: 1_000_000 });
        const b = await readTextRange(p, { line: 5, limit: 1, maxChars: 1_000_000 });
        const c = await readTextRange(p, { line: 1, limit: 2000, maxChars: 1_000_000 });
        out.push(assert("고정 기대값: 구간·끝 개행 뒤 센티널(eof)·전체", a.text === "beta\ngamma" && same(a.read, { kind: "text", startLine: 2, returnedLineCount: 2 })
          && b.text === "" && same(b.read, { kind: "eof" }) && c.text === "alpha\nbeta\ngamma\ndelta\n" && same(c.read, { kind: "text", startLine: 1, returnedLineCount: 4 }) && c.cacheLines === 5,
          JSON.stringify([a, b, c])));
      }

      // ── ② 잘림: 종전과 같은 관측 + 문자 경계 + 이어 읽기 ─────────────────────────
      {
        const bmp = Buffer.from("가나다라마바사\nabcdefghij\n하나둘셋\nend");
        const p = path.join(dir, "trunc.txt");
        writeFileSync(p, bmp);
        const raw = bmp.toString("utf8");
        const bad: string[] = [];
        let n = 0;
        for (const cap of [2, 3, 5, 8, 9, 13, 20]) for (const offset of [1, 2, 3]) for (const chunkBytes of [1, 4, 1 << 20]) {
          const want = legacy(raw, offset, 2000, cap);
          if (!want.sourceTruncated) continue;
          const got = await readTextRange(p, { line: offset, limit: 2000, maxChars: cap, chunkBytes });
          n++;
          if (!got.text.startsWith(`${want.body}\n\n(`) || !same(got.read, want.read) || got.cacheBytes !== want.body.length) bad.push(`cap=${cap} off=${offset} chunk=${chunkBytes}: ${JSON.stringify([got.text.slice(0, 40), got.read])} want ${JSON.stringify([want.body, want.read])}`);
        }
        out.push(assert("잘림도 종전과 같은 본문 앞부분(…)·sourceTruncated·partialLastLine·returnedLineCount", n > 10 && bad.length === 0, bad.length ? bad.slice(0, 2).join(" | ") : `${n}조합`));
      }

      // 긴 한 줄(줄바꿈 없음) — 상한 단위로 이어 읽어 원문을 빠짐·겹침 없이 복원, 다바이트를 쪼개지 않는다.
      {
        const line = Array.from({ length: 40 }, (_, i) => `${i}가😀é`).join("");
        const whole = `${line}\n둘째 줄\n`;
        const p = path.join(dir, "long.txt");
        writeFileSync(p, whole);
        const bad: string[] = [];
        let rounds = 0;
        for (const cap of [1, 2, 3, 7, 16]) for (const chunkBytes of [1, 3, 1 << 20]) {
          let acc = "", byteOffset: number | undefined, guard = 0, firstStart = 0;
          for (;;) {
            if (++guard > 2000) { bad.push(`cap=${cap} 끝나지 않음`); break; }
            const r = await readTextRange(p, { ...(byteOffset === undefined ? { line: 1 } : { byteOffset }), limit: 2000, maxChars: cap, chunkBytes });
            rounds++;
            if (byteOffset === undefined) firstStart = r.read.startLine ?? -1;
            if (r.read.sourceTruncated !== true) { acc += r.text; break; }
            const m = /byteOffset=(\d+)/.exec(r.text);
            const retained = r.text.slice(0, r.text.indexOf("…\n\n("));
            if (m === null || /[\ud800-\udbff]$/.test(retained) || retained.includes("�")) { bad.push(`cap=${cap} chunk=${chunkBytes}: 안내/경계 ${JSON.stringify(r.text.slice(-120))}`); break; }
            // 반환한 문자 수가 상한-1 을 넘지 않는다(…는 설명이지 원문이 아니다).
            if (retained.length > Math.max(cap - 1, 2)) { bad.push(`cap=${cap}: ${retained.length}자 반환`); break; }
            // 안내 위치 = 지금까지 반환한 원문의 바이트 길이(빠짐·겹침 없음).
            const next = Number(m[1]);
            if (next !== Buffer.byteLength(acc + retained)) { bad.push(`cap=${cap} chunk=${chunkBytes}: next=${next} vs ${Buffer.byteLength(acc + retained)}`); break; }
            acc += retained;
            byteOffset = next;
          }
          if (acc !== whole || firstStart !== 1) bad.push(`cap=${cap} chunk=${chunkBytes}: 복원 불일치 ${acc.length}/${whole.length}`);
        }
        out.push(assert("★긴 한 줄: byteOffset 이어 읽기로 원문이 정확히 복원되고 문자(서로게이트 포함)를 쪼개지 않는다", bad.length === 0, bad.length ? bad.slice(0, 2).join(" | ") : `${rounds}회 읽기로 복원`));
      }

      // ★깨진 UTF-8 이 섞인 텍스트(R1 결함 6) — 디코더는 깨진 바이트마다 U+FFFD 를 낸다. 실제로 돌려준 글자 수가
      //  상한을 넘지 않고, 넘으면 잘림이 표시되며, 안내한 byteOffset 으로 이으면 같은 디코딩 결과가 빠짐·겹침 없이 붙는다.
      //  + 무작위 바이트 퍼즈: 잘리지 않은 본문은 언제나 상한 이하(세는 값이 디코더보다 작아지지 않는다).
      {
        const head = Buffer.from("정상 텍스트 앞부분 ".repeat(4));
        const junk = Buffer.alloc(200);
        for (let i = 0; i < junk.length; i++) junk[i] = [0x80, 0xbf, 0xc0, 0xff, 0xe0, 0x80, 0xed, 0xa0, 0xf0, 0x80][i % 10]!;
        const raw = Buffer.concat([head, junk, Buffer.from("끝\n")]);
        const p = path.join(dir, "mixed-invalid.txt");
        writeFileSync(p, raw);
        const whole = raw.toString("utf8");
        const bad: string[] = [];
        for (const cap of [5, 40, 120, whole.length, whole.length + 1]) for (const chunkBytes of [1, 7, 1 << 20]) {
          let acc = "", byteOffset: number | undefined, guard = 0;
          for (;;) {
            if (++guard > 2000) { bad.push(`cap=${cap} 끝나지 않음`); break; }
            const r = await readTextRange(p, { ...(byteOffset === undefined ? { line: 1 } : { byteOffset }), limit: 2000, maxChars: cap, chunkBytes });
            if (r.read.sourceTruncated !== true) {
              if (r.text.length > cap) bad.push(`cap=${cap} chunk=${chunkBytes}: 잘림 표시 없이 ${r.text.length}자`);
              acc += r.text;
              break;
            }
            const retained = r.text.slice(0, r.text.indexOf("…\n\n("));
            if (retained.length > Math.max(cap - 1, 2)) { bad.push(`cap=${cap} chunk=${chunkBytes}: ${retained.length}자 반환`); break; }
            const m = /byteOffset=(\d+)/.exec(r.text);
            if (m === null) { bad.push(`cap=${cap}: 안내 없음`); break; }
            acc += retained;
            byteOffset = Number(m[1]);
          }
          if (acc !== whole) bad.push(`cap=${cap} chunk=${chunkBytes}: 이어 읽기 결과가 통째 디코딩과 다름(${acc.length}/${whole.length})`);
        }
        let fuzzBad = 0;
        let seed = 12345;
        const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
        for (let t = 0; t < 300; t++) {
          const b = Buffer.alloc(1 + (rnd() % 60));
          for (let i = 0; i < b.length; i++) b[i] = rnd() % 4 === 0 ? 0x0a : rnd() & 0xff;
          writeFileSync(p, b);
          const cap = 1 + (rnd() % 40);
          const r = await readTextRange(p, { line: 1, limit: 2000, maxChars: cap, chunkBytes: 1 + (rnd() % 8) });
          const body = r.read.sourceTruncated === true ? r.text.slice(0, r.text.indexOf("…\n\n(")) : r.text;
          if (body.length > (r.read.sourceTruncated === true ? Math.max(cap - 1, 2) : cap)) fuzzBad++;
        }
        // 거짓 잘림 금지(GPT R2): 디코딩 길이가 정확히 상한인 본문은 한 번에 전부·잘림 없음 — 끝이 끊긴 4바이트 시작(F0)이어도.
        //  + 퍼즈: 잘리지 않았다면 통째 디코딩과 같고, 잘렸다면 통째 디코딩이 정말 상한을 넘는다(세는 값 = 디코더 길이).
        const exact: string[] = [];
        for (const tail of [[0xf0], [0xf0, 0x9f], [0xf0, 0x9f, 0x98], [0xe0, 0xa0], [0x80], [0xf0, 0x9f, 0x98, 0x80]]) {
          const b = Buffer.concat([Buffer.from("a".repeat(50)), Buffer.from(tail)]);
          writeFileSync(p, b);
          const n = b.toString("utf8").length;
          for (const chunkBytes of [1, 2, 1 << 20]) {
            const r = await readTextRange(p, { line: 1, limit: 2000, maxChars: n, chunkBytes });
            if (r.read.sourceTruncated === true || r.text !== b.toString("utf8")) exact.push(`${tail.map((x) => x.toString(16)).join(" ")} chunk=${chunkBytes}: ${JSON.stringify(r.read)}`);
          }
        }
        let falseCut = 0;
        seed = 777;
        for (let t = 0; t < 300; t++) {
          const b = Buffer.alloc(1 + (rnd() % 60));
          for (let i = 0; i < b.length; i++) b[i] = rnd() % 5 === 0 ? 0x0a : rnd() & 0xff;
          writeFileSync(p, b);
          const whole = b.toString("utf8");
          const cap = 1 + (rnd() % 70);
          const r = await readTextRange(p, { line: 1, limit: 2000, maxChars: cap });
          if (r.read.sourceTruncated === true ? whole.length <= cap : r.text !== whole) falseCut++;
        }
        out.push(assert("★깨진 UTF-8 섞인 텍스트: 반환 글자 수가 상한을 넘지 않고(넘으면 잘림 표시) 이어 읽기가 통째 디코딩과 같다 · 정확히 상한인 본문은 거짓 잘림 없음 · 무작위 바이트 600건",
          bad.length === 0 && fuzzBad === 0 && exact.length === 0 && falseCut === 0,
          bad.length ? bad.slice(0, 2).join(" | ") : exact.length ? exact.slice(0, 2).join(" | ") : `퍼즈 위반 ${fuzzBad} · 거짓 잘림 ${falseCut}`));
      }

      // byteOffset: 문자 중간이면 그 문자 첫 바이트로 물리고, 줄 번호는 앞 줄바꿈을 세어 정한다. 끝 이후는 eof.
      {
        const p = path.join(dir, "bo.txt");
        writeFileSync(p, "가나\n다라\n");
        const mid = await readTextRange(p, { byteOffset: 4, limit: 2000, maxChars: 100 }); // '나' 의 둘째 바이트
        const line2 = await readTextRange(p, { byteOffset: 7, limit: 1, maxChars: 100 });
        const end = await readTextRange(p, { byteOffset: 14, limit: 10, maxChars: 100 });
        const past = await readTextRange(p, { byteOffset: 999, limit: 10, maxChars: 100 });
        out.push(assert("byteOffset: 문자 중간은 앞으로 물림·줄 번호 계산·파일 끝/끝 이후는 eof", mid.text === "나\n다라\n" && same(mid.read, { kind: "text", startLine: 1, returnedLineCount: 2 })
          && line2.text === "다라" && same(line2.read, { kind: "text", startLine: 2, returnedLineCount: 1 }) && same(end.read, { kind: "eof" }) && end.text === "" && same(past.read, { kind: "eof" }),
          JSON.stringify([mid, line2, end.read, past.read])));
      }

      // ── ③ 파일 전체를 읽지 않는다 ────────────────────────────────────────────
      {
        const p = path.join(dir, "big.txt");
        const rows = 120_000;
        writeFileSync(p, Array.from({ length: rows }, (_, i) => `row ${i} ${"x".repeat(20)}`).join("\n") + "\n");
        const size = (await fsp.stat(p)).size;
        const { m, restore } = await meter(p);
        let head, far, long;
        try {
          head = await readTextRange(p, { line: 1, limit: 2, maxChars: 1_000_000, chunkBytes: 64 * 1024 });
          const afterHead = m.bytes;
          far = await readTextRange(p, { line: 100_001, limit: 3, maxChars: 1_000_000, chunkBytes: 64 * 1024 });
          long = { headBytes: afterHead, farBytes: m.bytes - afterHead };
        } finally { restore(); }
        out.push(assert("★앞 구간만 읽으면 앞 청크만 읽는다 · 먼 offset 은 끝까지 안 간다 · 통째 읽기 0회",
          head.text === "row 0 xxxxxxxxxxxxxxxxxxxx\nrow 1 xxxxxxxxxxxxxxxxxxxx" && far.text.startsWith("row 100000 ") && far.read.startLine === 100_001
            && long.headBytes <= 64 * 1024 && long.farBytes < size && m.wholeReads === 0,
          `size=${size} head=${long.headBytes}B far=${long.farBytes}B wholeReads=${m.wholeReads}`));
      }

      // ── ④ 도구 층 ────────────────────────────────────────────────────────────
      {
        const files: Record<string, string> = {
          "a.txt": "a\nb\n",
          "hard.txt": `${"가".repeat(999_999)}😀${"나".repeat(10)}`,
          "nb.ipynb": JSON.stringify({ nbformat: 4, cells: [{ cell_type: "code", source: ["print(1)\n"] }] }),
          "big.txt": "",
        };
        for (const [n, c] of Object.entries(files)) writeFileSync(path.join(dir, n), c);
        writeFileSync(path.join(dir, "big.txt"), Array.from({ length: 200_000 }, (_, i) => `line ${i} ${"y".repeat(30)}`).join("\n"));
        const srv = await adaptClaudeMcpServer(createFileOpsMcpServer(dir, "regression:read-bounded"), "file-ops");
        const call = async (args: Record<string, unknown>) => {
          const content = await srv.callTool("Read", args);
          return { text: splitMcpToolContent(content).text, meta: readObservationFromContent(content) };
        };
        try {
          const a = await call({ path: "a.txt" });
          out.push(assert("도구: 작은 파일은 종전 그대로(본문·관측)", a.text === "a\nb\n" && same(a.meta, { kind: "text", startLine: 1, returnedLineCount: 2 }), JSON.stringify(a)));
          const h1 = await call({ path: "hard.txt" });
          const m = /byteOffset=(\d+)/.exec(h1.text);
          const h2 = m ? await call({ path: "hard.txt", byteOffset: Number(m[1]) }) : undefined;
          out.push(assert("★도구: 반환 상한에 걸린 긴 한 줄 → 안내한 byteOffset 으로 이어 읽으면 이모지부터 정확히 이어진다",
            h1.meta?.sourceTruncated === true && h1.meta.partialLastLine === true && h1.meta.returnedLineCount === 1
              && h1.text.startsWith(`${"가".repeat(999_999)}…`) && m !== null && Number(m[1]) === 999_999 * 3
              && h2?.text === `😀${"나".repeat(10)}` && same(h2.meta, { kind: "text", startLine: 1, returnedLineCount: 1 }),
            JSON.stringify({ h1meta: h1.meta, next: m?.[1], h2: h2?.text.slice(0, 20), h2meta: h2?.meta })));
          const both = await call({ path: "a.txt", offset: 1, byteOffset: 0 });
          const nbBo = await call({ path: "nb.ipynb", byteOffset: 0 });
          const nb = await call({ path: "nb.ipynb" });
          out.push(assert("도구: offset+byteOffset 동시 지정은 오류 · .ipynb 는 종전처럼 셀을 펴고(unknown) byteOffset 은 거절",
            both.text.startsWith("Error:") && nbBo.text.startsWith("Error:") && nb.text.includes("# ── cell 1 [code] ──") && nb.text.includes("print(1)") && same(nb.meta, { kind: "unknown" }),
            JSON.stringify([both.text.slice(0, 60), nbBo.text.slice(0, 60), nb])));
          const { m: tm, restore } = await meter(path.join(dir, "big.txt"));
          let far;
          try { far = await call({ path: "big.txt", offset: 10, limit: 2 }); } finally { restore(); }
          const bigSize = (await fsp.stat(path.join(dir, "big.txt"))).size;
          out.push(assert("★도구: 큰 파일 앞 구간 Read 가 파일 전체를 읽지 않는다(통째 읽기 0회)",
            far.text === `line 9 ${"y".repeat(30)}\nline 10 ${"y".repeat(30)}` && tm.wholeReads === 0 && tm.bytes < bigSize,
            `size=${bigSize} read=${tm.bytes}B wholeReads=${tm.wholeReads}`));
        } finally { await srv.close(); }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return out;
  },
};
