      /**
       * **컨텍스트 게이지** — 메인 대화(`#chat-gauge`, 입력창 위 우상단)와 작업 카드가 같은 부품을 쓴다 (2026-12-30,
       * `docs/decisions/2026-12-30-context-gauge-and-compaction-count.md`).
       *
       * 값은 서버가 정한 한 모양 `{ threadKey, epoch, seq, measure, compactions }` 뿐이다 — 여기서 더하거나 추정하지 않는다.
       *  오는 길: `context.gauge` 이벤트 · 스냅샷(`/api/session-context`·`/api/worker-jobs` 의 `gauge`) · `worker.*` 이벤트의 `gauge`.
       * ★`(epoch, seq)` 가 더 큰 것만 반영한다 — 늦은 응답·재생된 옛 이벤트가 새 값을 못 덮는다. 데몬이 다시 떴으면(더 새 epoch)
       *  옛 점유율은 `—` 로 내린다(횟수는 저장된 값이라 그대로).
       */
      const gaugeNewer = (cur, v) => cur === null || v.epoch > cur.epoch || (v.epoch === cur.epoch && v.seq > cur.seq);
      const gaugeTokens = (n) => fmtTokens(n).replace(/\.0(?=[KM]$)/, "");
      const gaugePercent = (m) => (m && m.basisTokens > 0 ? Math.round((m.inputTokens / m.basisTokens) * 100) : null);
      const gaugeCountText = (c) => {
        if (!c || (!c.exact && !(c.count > 0))) return i18n("gauge.countUnknown"); // 못 본 것이 있을 수 있다 — 0회라고 하지 않는다
        return i18n(c.exact ? "gauge.count" : "gauge.countMin", { n: c.count });
      };
      const gaugeSpan = (cls, text) => {
        const s = document.createElement("span");
        s.className = cls;
        if (text !== undefined) s.textContent = text;
        return s;
      };
      const gaugePctText = (m) => { const p = gaugePercent(m); return p === null ? "—" : p + "%"; };
      const setGaugeRing = (ring, m) => ring.style.setProperty("--gauge-p", String(Math.min(100, gaugePercent(m) ?? 0)));

      const bgPanelBox = () => document.getElementById("bg-panel");
      const gaugeTip = createDetailTip({
        id: "context-gauge-detail",
        above: true,
        bounds: (g) => {
          const panel = bgPanelBox();
          return panel && panel.contains(g.label) ? panel.getBoundingClientRect() : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
        },
        scroller: document.getElementById("bg-scroll"),
        fill: (el, g) => {
          const m = g.view && g.view.measure;
          const head = document.createElement("div");
          head.className = "gauge-detail-head";
          const ring = gaugeSpan("gauge-ring");
          setGaugeRing(ring, m);
          head.append(ring, gaugeSpan("gauge-pct", gaugePctText(m)));
          if (m) head.append(gaugeSpan("gauge-detail-tokens", gaugeTokens(m.inputTokens) + " / " + (m.basisTokens > 0 ? gaugeTokens(m.basisTokens) : "—")));
          const line = (text) => { const d = document.createElement("div"); d.textContent = text; return d; };
          el.replaceChildren(head,
            ...(m ? [line(i18n(m.modelConfirmed ? "gauge.model" : "gauge.modelAsked", { m: m.model }))] : [line(i18n("gauge.unmeasured"))]),
            line(gaugeCountText(g.view && g.view.compactions)),
            ...(m ? [line(i18n(m.basis === "effective" ? "gauge.basis.effective" : m.basis === "modelMax" ? "gauge.basis.modelMax" : "gauge.basis.unknown"))] : []));
        },
      });
      /** 이 상자 안의 게이지 상세가 열려 있으면 닫는다(패널 닫기·묶음 접기·카드 치우기). */
      const closeGaugeDetailIn = (box) => { const g = gaugeTip.owner(); if (g && box && box.contains(g.label)) gaugeTip.close(); };

      /** 지금까지 본 가장 새 데몬 세대. */
      let gaugeEpoch = 0;

      /** 게이지 하나. `withCount` = 압축 횟수를 옆에 늘 보인다(작업 카드). */
      const createGauge = (btn, withCount) => {
        btn.type = "button";
        btn.classList.add("ctx-gauge");
        const ring = gaugeSpan("gauge-ring");
        const pct = gaugeSpan("gauge-pct");
        const count = gaugeSpan("gauge-count");
        btn.append(ring, pct);
        if (withCount) btn.append(count);
        const g = { label: btn, name: btn, view: null };
        const draw = () => {
          const m = g.view && g.view.measure;
          const c = g.view && g.view.compactions;
          const v = gaugePctText(m);
          setGaugeRing(ring, m);
          pct.textContent = v;
          // 확인된 0회만 생략한다 — 모르는 것은 «—» 로 말한다.
          count.textContent = c && c.exact && c.count === 0 ? "" : gaugeCountText(c);
          btn.setAttribute("aria-label", i18n("gauge.aria", { v }) + (withCount && count.textContent ? ", " + count.textContent : ""));
          gaugeTip.refresh(g);
        };
        g.offer = (v) => {
          if (!v || typeof v !== "object" || typeof v.epoch !== "number" || typeof v.seq !== "number") return;
          noteGaugeEpoch(v.epoch);
          if (v.epoch < gaugeEpoch || !gaugeNewer(g.view, v)) return; // 다시 뜬 것을 봤으면 옛 데몬의 늦은 값은 횟수도 안 받는다
          g.view = v;
          draw();
        };
        /** 다시 뜬 데몬은 이 점유율을 모른다. */
        g.dropStale = () => {
          if (g.view === null || g.view.epoch >= gaugeEpoch || !g.view.measure) return;
          g.view = { ...g.view, measure: null };
          draw();
        };
        g.reset = () => { g.view = null; draw(); };
        draw();
        gaugeTip.wire(g);
        return g;
      };

      const mainGaugeBtn = document.getElementById("chat-gauge");
      const mainGauge = mainGaugeBtn ? createGauge(mainGaugeBtn, false) : null;

      const noteGaugeEpoch = (epoch) => {
        if (typeof epoch !== "number" || epoch <= gaugeEpoch) return;
        gaugeEpoch = epoch;
        if (mainGauge) mainGauge.dropStale();
        for (const e of jobCards.values()) if (e.gauge) e.gauge.dropStale();
      };
      const gaugeJobId = (threadKey) => { const m = /^(?:worker|agent):(.+)$/.exec(String(threadKey)); return m ? m[1] : null; };
      /**
       * 목록을 받을 때 **화면에 있는 카드 전부**의 지금 값도 같이 묻는다 — 끝난 카드는 진행 중 목록에도 단건 대조에도 없어, 종료 뒤 바로잡힌
       *  횟수를 놓치면 다시 알 길이 없다(데몬이 다시 떴거나, 그사이 다른 작업이 많이 바로잡힌 경우까지). ★끝난 것만 고르지 않는다 — 묻고 답을
       *  받는 사이 옛 응답이 도는 카드를 끝낼 수 있다. 좌표를 아직 모르는 카드는 jobId 로 묻는다. 50개를 넘는 것은 모두 도는 카드일 때뿐이다.
       */
      const cardGaugesQuery = () => {
        const keys = [...jobCards].slice(0, 100).map(([jobId, e]) => (e.gauge && e.gauge.view ? e.gauge.view.threadKey : jobId));
        return keys.length === 0 ? "" : "?gauges=" + encodeURIComponent(keys.join(","));
      };
      /** 목록이 준 카드의 지금 값(`lateGauges`) — 카드가 이 목록보다 늦게(재생된 종료 이벤트로) 설 수 있어 들고 있다가 카드가 받아 간다. */
      let lateGauges = new Map();
      const noteLateGauges = (list) => {
        if (!Array.isArray(list)) return;
        lateGauges = new Map(list.map((v) => [gaugeJobId(v.threadKey), v]));
        list.forEach(offerGauge);
      };
      /** `context.gauge` 이벤트 — 지금 보는 대화 또는 화면에 있는 작업 카드 하나에만 간다(부모·자식에 더하지 않는다). */
      const offerGauge = (v) => {
        if (!v || typeof v.threadKey !== "string") return;
        const jobId = gaugeJobId(v.threadKey);
        if (jobId !== null) {
          const e = jobCards.get(jobId);
          if (e && e.gauge) e.gauge.offer(v);
        } else if (mainGauge && v.threadKey === activeThreadKey) mainGauge.offer(v);
        noteGaugeEpoch(v.epoch);
      };
