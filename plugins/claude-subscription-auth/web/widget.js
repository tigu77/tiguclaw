/** 구독 한도 위젯 — 값·조회·그림은 플러그인 상세와 같다(`ctx.providerUsage`). 여기는 어느 구독인지와 제목만 정한다. */
window.tiguWidgets.register("claude-subscription-auth/usage", {
  mount(root, _data, ctx) {
    ctx.providerUsage(root, "claude-subscription", ctx.t("widget.usage"));
  },
  unmount(root) {
    root.replaceChildren();
  },
});
