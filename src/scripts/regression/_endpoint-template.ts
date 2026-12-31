/** 엔드포인트 본문 한 편을 임시 파일에 두고 제품의 `expandEndpoint` 로 펼친다. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const expandTemplate = async (template: string, params: { body: string; query: string }): Promise<string | undefined> => {
  const { expandEndpoint } = await import("../../core/entry/endpoint-registry.js");
  const dir = mkdtempSync(path.join(tmpdir(), "tiguclaw-regression-eptpl-"));
  try {
    const filePath = path.join(dir, "probe.md");
    writeFileSync(filePath, `---\nmethod: POST\n---\n${template}\n`);
    return await expandEndpoint({ name: "probe", routePath: "probe", method: "POST", role: "write", mode: "restricted", model: "", label: "", desc: "", source: "user", filePath }, params);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
