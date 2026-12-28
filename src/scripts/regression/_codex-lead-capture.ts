/**
 * 기존 codex 자식을 그대로 돌리면서 **가짜 네트워크에 도착한 본문**을 모아 끝에 한 줄로 낸다(`codex-instructions-placement`).
 * 쓰임: `tsx _codex-lead-capture.ts <자식 파일> [자식 인자…]`. 자식의 가짜 fetch 를 감쌀 뿐 응답은 바꾸지 않는다.
 */
import { writeSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertIsolated } from "./_framework.js";
assertIsolated();
const [child, ...args] = process.argv.slice(2);
const bodies: string[] = [];
let current = globalThis.fetch;
Object.defineProperty(globalThis, "fetch", {
  configurable: true, enumerable: true,
  set: (f: typeof fetch) => { current = f; },
  get: () => {
    const target = current;
    const wrapped = function (this: unknown, url: unknown, init?: RequestInit) {
      if (typeof init?.body === "string" && init.body.includes('"store":false')) bodies.push(init.body);
      return target.call(this as never, url as string, init);
    };
    // `fakeNetwork` 표식은 Symbol 속성이라 옮겨야 실모델 차단기가 가짜로 알아본다.
    for (const key of Object.getOwnPropertySymbols(target)) Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(target, key)!);
    return wrapped;
  },
});
type Wire = { model?: string; instructions?: string; input?: Array<{ type?: string; role?: string; content?: Array<{ type?: string; text?: string }> }>; tools?: unknown[] };
process.on("exit", () => {
  const rows = bodies.map((raw) => {
    const b = JSON.parse(raw) as Wire;
    const input = b.input ?? [];
    const lead = input[0]?.role === "developer" ? input[0] : undefined;
    const text = lead?.content?.[0]?.text ?? "";
    return {
      model: b.model, field: (b.instructions ?? "").slice(0, 80), developers: input.filter((i) => i.role === "developer").length,
      first: lead !== undefined && lead.type === "message" && Object.keys(lead).join(",") === "type,role,content" && lead.content?.length === 1 && lead.content[0]?.type === "input_text",
      copies: text === "" ? 0 : raw.split(JSON.stringify(text).slice(1, -1)).length - 1, chars: text.length, sha: createHash("sha256").update(text).digest("hex").slice(0, 16), tools: b.tools?.length ?? 0,
    };
  });
  let left = Buffer.from(`\nLEAD_ROWS ${JSON.stringify(rows)}\n`);
  while (left.length > 0) left = left.subarray(writeSync(1, left));
});
const file = path.resolve(import.meta.dirname, path.basename(child!));
process.argv = [process.argv[0]!, file, ...args];
await import(pathToFileURL(file).href);
