/**
 * «현재 세션 컨텍스트» 위젯 — 지금 보는 대화의 **마지막 완료 메인 요청** 측정 한 묶음을 그린다 (2026-12-19).
 *
 * ★값은 `ctx.resource("session-context")` 뿐이다 — `null`(아직 모름) 또는 `{ threadKey, context }`. 어느 대화의 값인지·늦은 응답·
 *  무효화는 코어가 이미 걸렀다(`packages/dashboard/js/session-context.js`). 이 파일은 **표현만** 한다.
 * ★분모는 서버가 정한 것(`basis`·`basisTokens`)을 쓴다 — 위젯마다 기준을 다시 고르지 않는다. 문자 수로 토큰을 추정하지 않는다.
 *  기본: 사용률과 입력량/기준값 · 기준이 없으면 입력량만 · 입력 미보고면 «미측정». 상세: 실행 모델·측정 시각·모델 최대치·적용 창·압축·발동 조건·유지율.
 */
(() => {
  if (!document.getElementById("sc-css")) {
    const l = document.createElement("link");
    l.id = "sc-css"; l.rel = "stylesheet"; l.href = "/plugin-asset/session-context/widget.css";
    document.head.appendChild(l);
  }
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const isCount = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;

  window.tiguWidgets.register("session-context/current", {
    mount(root, _data, ctx) {
      const box = el("div", "sc");
      root.appendChild(box);
      const num = (n) => {
        try { return Number(n).toLocaleString(ctx.locale); } catch { return String(n); }
      };
      const tokens = (n) => (isCount(n) ? ctx.t("tokens", { n: num(n) }) : ctx.t("none"));

      const details = (c) => {
        const d = el("details", "sc-details");
        d.appendChild(el("summary", "", ctx.t("details")));
        const dl = el("dl");
        const row = (k, v) => { dl.appendChild(el("dt", "", ctx.t(k))); dl.appendChild(el("dd", "sc-" + k.replace(".", "-"), v)); };
        const who = [c.provider, c.adapter].filter((x) => typeof x === "string" && x !== "").join(" · ");
        row("d.model", (typeof c.model === "string" && c.model !== "" ? c.model : ctx.t("none")) + (who ? " (" + who + ")" : ""));
        row("d.at", typeof c.measuredAt === "number" ? new Date(c.measuredAt).toLocaleString(ctx.locale) : ctx.t("none"));
        row("d.modelMax", tokens(c.modelMaxTokens));
        row("d.effective", tokens(c.effectiveWindowTokens));
        row("d.compaction", c.compaction === "sdk" || c.compaction === "history" ? ctx.t("c." + c.compaction) : ctx.t("none"));
        // 발동 조건 — 단위 그대로(이력 요약은 글자). SDK 는 정확한 지점을 모른다고 적는다. 유효 창을 발동 기준으로 대신 쓰지 않는다.
        row("d.trigger", c.compaction === "sdk" ? ctx.t("t.sdk")
          : c.compaction === "history" && isCount(c.compactionTriggerChars) ? ctx.t("t.chars", { n: num(c.compactionTriggerChars) })
          : ctx.t("none"));
        row("d.keep", isCount(c.keepPercent) ? c.keepPercent + "%" : ctx.t("none"));
        d.appendChild(dl);
        return d;
      };

      const draw = (v) => {
        box.replaceChildren();
        box.appendChild(el("div", "sc-title", ctx.t("title")));
        if (v === null || v === undefined || typeof v !== "object") {
          box.appendChild(el("div", "sc-hint sc-loading", ctx.t("loading")));
          return;
        }
        const c = v.context && typeof v.context === "object" ? v.context : null;
        if (c === null || !isCount(c.inputTokens)) {
          box.appendChild(el("div", "sc-state sc-unmeasured", ctx.t("unmeasured")));
          box.appendChild(el("div", "sc-hint", ctx.t("unmeasured.hint")));
          if (c !== null) box.appendChild(details(c));
          return;
        }
        if ((c.basis === "effective" || c.basis === "modelMax") && isCount(c.basisTokens) && c.basisTokens > 0) {
          const main = el("div", "sc-main");
          main.appendChild(el("span", "sc-pct", Math.round((c.inputTokens / c.basisTokens) * 100) + "%"));
          main.appendChild(el("span", "sc-basis", ctx.t("basis." + c.basis)));
          box.appendChild(main);
          box.appendChild(el("div", "sc-usage", ctx.t("usage", { input: num(c.inputTokens), basis: num(c.basisTokens) })));
        } else {
          box.appendChild(el("div", "sc-state sc-input", ctx.t("input", { input: num(c.inputTokens) })));
          box.appendChild(el("div", "sc-hint", ctx.t("basis.unknown")));
        }
        box.appendChild(details(c));
      };
      // 첫 값 전엔 «불러오는 중» — 구독은 값이 있으면 곧바로 한 번 준다(그 값이 덮는다). 해지는 코어가 한다.
      draw(null);
      ctx.resource("session-context").subscribe(draw);
    },
    unmount(root) {
      root.replaceChildren();
    },
  });
})();
