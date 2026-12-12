/**
 * 자식의 자식 — **다른 프로세스의 브리지**가 같은 홈에서 업로드를 하나 만들고 `stop()` 없이 죽는다(재시작 흉내).
 * 부모(`_bridge-upload-flow-child.ts`)는 그 뒤 자기 정리가 이 pid 의 폴더를 회수하는지 본다. 결과는 `PEER=` 한 줄.
 */
import { assertIsolated } from "./_framework.js";

assertIsolated();
const port = Number(process.env.HTTP_BRIDGE_PORT);
const { initStore } = await import("../../store/sessions.js");
initStore();
const { default: HttpBridge } = (await import(new URL("../../../plugins/http-bridge/index.ts", import.meta.url).href)) as {
  default: new () => { startChannel: (h: () => Promise<void>) => Promise<void> };
};
const bridge = new HttpBridge();
await bridge.startChannel(async () => {});
const headers = { Authorization: `Bearer ${process.env.HTTP_BRIDGE_TOKEN}`, "Content-Type": "application/json" };
const c = (await (await fetch(`http://127.0.0.1:${port}/uploads`, { method: "POST", headers, body: JSON.stringify({ threadKey: "dashboard:peer", filename: "p.bin", bytes: 100 }) })).json()) as { uploadId: string };
await fetch(`http://127.0.0.1:${port}/uploads/${c.uploadId}?offset=0`, { method: "PUT", headers, body: new Uint8Array(40).fill(1) });
const inst = (bridge as unknown as { uploads: { dirName: string } }).uploads;
process.stdout.write(`PEER=${JSON.stringify({ dir: inst.dirName, id: c.uploadId })}\n`, () => process.exit(0));
