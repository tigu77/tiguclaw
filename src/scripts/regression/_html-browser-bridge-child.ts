/** `html-local-browser` 의 진짜 브리지 — 합성 홈과 가짜 여는 명령(PATH)은 부른 쪽이 준다. */
import { initStore } from "../../store/sessions.js";
import { loadPluginModule } from "./_framework.js";

initStore();
const { default: Bridge } = await loadPluginModule<{ default: new () => { startChannel: (h: () => Promise<void>) => Promise<void> } }>("../../../plugins/http-bridge/index.ts");
await new Bridge().startChannel(async () => {});
