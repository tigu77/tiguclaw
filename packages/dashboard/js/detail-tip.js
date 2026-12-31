      /**
       * **누르면 고정되는 상세 상자** — hover·키보드 포커스는 미리보기, 누르기·탭은 고정(예약 카드에서 뽑아 게이지와 같이 쓴다, 2026-12-30).
       * 부르는 쪽이 정하는 것: 내용(`fill(상자, entry)`) · 가두는 상자(`bounds(entry)` — 없으면 화면) · 닫기를 부르는 스크롤 상자(`scroller`) · 위로 띄울지(`above`).
       * `entry` = `{ label, name }` — `label` 은 누르는 버튼, `name` 은 «안쪽» 으로 치는 영역.
       */
      const createDetailTip = ({ id, fill, bounds, scroller, above }) => {
        const tip = document.createElement("div");
        tip.id = id;
        tip.className = "detail-tip";
        tip.setAttribute("role", "tooltip");
        tip.hidden = true;
        document.body.appendChild(tip);
        let owner = null;
        let pinned = false;
        let leaving = null;
        const stay = () => {
          if (leaving !== null) clearTimeout(leaving);
          leaving = null;
        };
        const close = () => {
          stay();
          if (owner) owner.label.removeAttribute("aria-describedby");
          owner = null;
          pinned = false;
          tip.hidden = true;
        };
        const position = () => {
          if (!owner) return;
          const anchor = owner.label.getBoundingClientRect();
          const box = bounds ? bounds(owner) : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
          const left = Math.max(8, box.left);
          const right = Math.min(window.innerWidth - 8, box.right);
          const top = Math.max(8, box.top);
          const bottom = Math.min(window.innerHeight - 8, box.bottom);
          tip.style.maxWidth = Math.max(0, right - left) + "px";
          tip.style.maxHeight = Math.max(0, bottom - top) + "px";
          const rect = tip.getBoundingClientRect();
          tip.style.left = Math.max(left, Math.min(anchor.left, right - rect.width)) + "px";
          const over = anchor.top - 4 - rect.height;
          tip.style.top = (above && over >= top ? over : Math.max(top, Math.min(anchor.bottom + 4, bottom - rect.height))) + "px";
        };
        const show = (entry) => {
          stay();
          if (owner && owner !== entry) close();
          owner = entry;
          fill(tip, entry);
          entry.label.setAttribute("aria-describedby", tip.id);
          tip.hidden = false;
          position();
        };
        const pin = (entry) => { show(entry); pinned = true; };
        const leave = () => {
          stay();
          leaving = setTimeout(() => {
            leaving = null;
            if (!pinned && owner && document.activeElement !== owner.label) close();
          }, 120); // 이름에서 tooltip으로 포인터 이동은 허용한다(WCAG hoverable).
        };
        tip.addEventListener("pointerenter", stay);
        tip.addEventListener("pointerleave", leave);
        document.addEventListener("pointerdown", (e) => {
          if (owner && !owner.name.contains(e.target) && !tip.contains(e.target)) close();
        });
        document.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && owner) { e.preventDefault(); e.stopPropagation(); close(); }
        }, true);
        window.addEventListener("resize", close);
        if (scroller) scroller.addEventListener("scroll", () => { if (owner && scroller.contains(owner.label)) close(); });
        return {
          show, pin, close,
          owner: () => owner,
          pinned: () => pinned,
          /** 다시 그린 뒤 되돌리기 — 고정 여부까지. */
          restore: (entry, wasPinned) => { show(entry); pinned = wasPinned; },
          /** 내용이 바뀌었다 — 열려 있을 때만 다시 채운다. */
          refresh: (entry) => { if (owner === entry) { fill(tip, entry); position(); } },
          wire: (entry) => {
            const label = entry.label;
            label.addEventListener("pointerenter", (e) => {
              if (e.pointerType !== "touch" && !pinned) show(entry);
            });
            label.addEventListener("pointerleave", leave);
            label.addEventListener("focus", () => show(entry));
            label.addEventListener("blur", () => { if (owner === entry && !pinned) close(); });
            // hover/focus는 preview, click은 pin. touch의 pointerdown→focus→click 첫 입력도
            // preview가 열렸다는 이유로 닫지 않는다. 둘째 click만 닫음. Enter/Space는 native click.
            label.addEventListener("click", (e) => {
              e.stopPropagation();
              if (owner === entry && pinned) close();
              else pin(entry);
            });
          },
        };
      };
