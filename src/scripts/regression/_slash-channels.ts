// 슬래시 커맨드를 두 채널의 **실제 입구**로 보내고 카드의 버튼을 누르는 도우미 — 대시보드 = 진짜 http-bridge 의 `POST /messages`,
// 텔레그램 = 진짜 채널 + 가짜 Bot API. 외부 전송 0. 격리 홈을 정한 **뒤에** 부른다(코어를 그때 싣는다).
// 코어 입구는 index.ts 와 같은 두 함수(`parseSlashCommand` → `dispatchCommandSlash`)이고, `handled` 가 아니면 «비서에게 갔다» 로 적는다.
import { freePort } from "./_probe-helpers.js";
import { callbackUpdate, fakeChannel, loadTelegram, settle, startWithOwners, textUpdate } from "./_fake-telegram.js";

export type Opt = { label: string; value?: string; press: () => Promise<Out> };
/** `kept` = 대화 기록에 남는 답 수(휘발 표식 없이 발행된 것). */
export type Out = { texts: string[]; cards: Opt[][]; questions: string[]; kept: number };
export type Entry = { name: string; send: (text: string) => Promise<Out> };

/** 뒤에서 도는 실행이 끝나기를 기다린다(최대 10초). */
export const until = async (cond: () => boolean): Promise<boolean> => {
  for (let i = 0; i < 200 && !cond(); i++) await settle(50);
  return cond();
};

export const openSlashChannels = async (tag: string) => {
  const port = await freePort();
  process.env.HTTP_BRIDGE_PORT = String(port);
  process.env.HTTP_BRIDGE_TOKEN = "regr-slash-admin"; // 시험용 합성 토큰(임시 홈·임시 포트)
  const pc = await import("../../core/entry/project-command.js");
  const { parseSlashCommand } = await import("../../core/entry/command-registry.js");
  const bus = (await import("../../core/eventbus.js")).getEventBus();

  /** 비서에게 갈 글 — 펼친 글(`prompt`)은 그 글, 원문 그대로 가는 것(`none`)은 `RAW:` 를 붙인다. */
  const toModel: string[] = [];
  let lastThread = "";
  let handled = 0; // 코어가 처리를 끝낸 메시지 수 — 텔레그램은 처리를 기다려 주지 않아 이 수로 끝을 안다(고정 대기는 부하에서 빨라 판정이 흔들렸다)
  type Msg = { text: string; threadKey: string };
  const core = async (m: Msg): Promise<void> => {
    lastThread = m.threadKey;
    const { cmd, args } = parseSlashCommand(m.text);
    const r = cmd.startsWith("/") ? await pc.dispatchCommandSlash({ msg: m, args, trimmed: m.text.trim(), sidChannel: "cli" } as never, cmd) : ({ kind: "none" } as const);
    if (r.kind !== "handled") toModel.push(r.kind === "prompt" ? r.text : `RAW:${m.text}`);
    handled++;
  };

  // ── 대시보드: 카드 = `prompt.options` 이벤트, 버튼 = 그 값을 다시 `POST /messages`(prompt-options.js `submitOptionValue`)
  const { default: HttpBridge } = (await import(new URL("../../../plugins/http-bridge/index.ts", import.meta.url).href)) as {
    default: new () => { startChannel: (h: unknown) => Promise<void>; startObserver: (b: unknown) => Promise<void>; stop: () => Promise<void> };
  };
  const bridge = new HttpBridge();
  await bridge.startChannel(core);
  await bridge.startObserver(bus);
  const DASH = `dashboard:regr-${tag}`;
  const dashboard: Entry = {
    name: "대시보드",
    send: async (text) => {
      const out: Out = { texts: [], cards: [], questions: [], kept: 0 };
      const off = bus.subscribe((e) => {
        const p = e.payload as { threadKey?: string; text?: string; question?: string; ephemeral?: boolean; options?: { label: string; value: string }[] };
        if (p.threadKey !== DASH) return;
        if (e.type === "prompt.options") {
          out.questions.push(p.question ?? "");
          out.cards.push((p.options ?? []).map((o) => ({ label: o.label, value: o.value, press: () => dashboard.send(o.value) })));
        }
        if (e.type === "channel.message.out") {
          out.texts.push(p.text ?? "");
          if (p.ephemeral !== true) out.kept++;
        }
      });
      const res = await fetch(`http://127.0.0.1:${port}/messages`, {
        method: "POST",
        headers: { Authorization: "Bearer regr-slash-admin", "Content-Type": "application/json", Connection: "close" },
        body: JSON.stringify({ text, threadKey: DASH }),
      });
      await res.text();
      off();
      return out;
    },
  };

  // ── 텔레그램: 카드 = inline keyboard, 버튼 = callback_query. 글은 HTML 로 나가므로 이스케이프를 풀어 돌려준다.
  const OWNER = 333;
  const { channel, bot, calls } = fakeChannel(await loadTelegram(tag));
  await startWithOwners(channel, String(OWNER), core as never);
  const plain = (t: unknown): string => String(t).replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
  const tgUpdate = async (update: unknown): Promise<Out> => {
    const from = calls.length;
    const done = handled;
    let kept = 0;
    const off = bus.subscribe((e) => {
      if (e.type === "channel.message.out" && (e.payload as { ephemeral?: boolean }).ephemeral !== true) kept++;
    });
    await bot.handleUpdate(update as never);
    if (!(await until(() => handled > done))) throw new Error("텔레그램 입구가 10초 안에 처리를 끝내지 않았다");
    await settle(50);
    off();
    const sent = calls.slice(from).filter((x) => x.method === "sendMessage");
    type Kb = { inline_keyboard?: { text: string; callback_data: string }[][] };
    const kb = (x: (typeof sent)[number]) => ((x.payload.reply_markup as Kb | undefined)?.inline_keyboard ?? []).flat();
    const cards = sent.filter((x) => kb(x).length > 0);
    return {
      texts: sent.filter((x) => kb(x).length === 0).map((x) => plain(x.payload.text)),
      cards: cards.map((x) => kb(x).map((b) => ({ label: b.text, press: () => tgUpdate(callbackUpdate(OWNER, b.callback_data)) }))),
      questions: cards.map((x) => plain(x.payload.text)),
      kept,
    };
  };
  const telegram: Entry = { name: "텔레그램", send: (text) => tgUpdate(textUpdate(OWNER, text)) };

  return {
    dashboard,
    telegram,
    entries: [dashboard, telegram],
    DASH,
    toModel,
    /** 텔레그램 대화의 세션 키 — 한 번 보내 보고 알아낸다. */
    telegramThread: async (): Promise<string> => {
      await telegram.send("/project");
      return lastThread;
    },
    close: async (): Promise<void> => {
      await channel.stop();
      await bridge.stop();
    },
  };
};
