"use strict";

/* ---------- 这次更新的新东西 ----------
   A card at the top of the home page after an update: what is new and a link
   that goes to it and outlines it for a moment. Many past asks were about
   things that already existed but could not be found. Curated by hand for
   each release (update WHATS_NEW_RELEASE with the list); "知道了" hides it
   until the next one (per browser: localStorage). */

// v0.0.20 used "2026-09-30" and came out the same day: a date would not do.
const WHATS_NEW_RELEASE = "v0.0.36";
const WHATS_NEW_KEY = "cc-whats-new-seen";
const WHATS_NEW_FLASH_MS = 2400;
const WHATS_NEW_GIVE_UP_MS = 4000;
const WHATS_NEW_FIND_STEP_MS = 150;

// view: the page to open (null: stay); selector: what to outline; run: an
// action instead ("palette", "keys"). An item with none of them is only text.
const WHATS_NEW = [
  { title: "关注的群分三级", detail: "每个关注群可以选「细读」「只看大事」「只收图」。不重要的群在简报里只占一行，也少花 AI 用量；「只收图」的群不会交给 AI。可以按你平时看的自动分，分错了能撤销。", view: "watchlist", selector: ".level-bar" },
  { title: "把几天写成一篇文章", detail: "在「回顾」里选几个群、几天，AI 用已有的总结写成一篇从头读到尾的文章，每一段都能点回原来的聊天。", view: "review", selector: ".review-article" },
  { title: "年度回顾", detail: "这一年每天多热闹、哪天最吵、大家的口头禅、你自己说了多少，还有每个月的故事。可以存成一张长图，也可以不带名字。", view: "review", selector: ".review-article ~ .review-article" },
  { title: "炼丹配方", detail: "群友报过的训练和出图速度、学习率、显存占用，整理成能排序、能按模型和显卡筛选的表，每一行都能点回原话。", view: "recipes", selector: ".kb-tabs" },
  { title: "帮我接话", detail: "在「消息」里点一条消息，再按「帮我接话」：AI 按你平时说话的样子写出几种回法，点一下就复制。不会替你发出去。", view: null, selector: null },
  { title: "角色卡重做了，能放进酒馆", detail: "个人页的角色卡换了写法，可以存成图片或 JSON，按 SillyTavern（酒馆）的角色卡格式。写的是真人，只留给自己用。", view: null, selector: null },
  { title: "给 AI 助手查（要自己接上）", detail: "在设置里复制一条命令，Claude Code、Codex 等就能查这台电脑上整理好的总结。只读，默认不给群友的原话。", view: "settings", selector: "#agent-card" },
  { title: "简报多一种样子：报纸", detail: "少一点框，用线分段。设置里随时切换，默认还是原来的卡片。", view: "settings", selector: "[data-testid='look-card']" },
];

const whatsNewState = { hidden: false };

const whatsNewSeen = () => {
  try {
    return localStorage.getItem(WHATS_NEW_KEY) === WHATS_NEW_RELEASE;
  } catch {
    return false;
  }
};

const dismissWhatsNew = () => {
  whatsNewState.hidden = true;
  try {
    localStorage.setItem(WHATS_NEW_KEY, WHATS_NEW_RELEASE);
  } catch {
    // Hidden for this visit anyway.
  }
  renderBriefView();
};

// Pages draw again once their data arrives, replacing the node: for a moment
// keep outlining whatever matches now, scrolling to it whenever it changes.
const whatsNewFlash = (selector) => {
  const started = Date.now();
  let shown = null;
  let firstSeen = null;
  const step = () => {
    const node = document.querySelector(selector);
    if (node !== null && node !== shown) {
      node.classList.add("whats-new-flash");
      node.scrollIntoView({ block: "center", behavior: "smooth" });
      shown = node;
      firstSeen = firstSeen ?? Date.now();
    }
    const over = firstSeen === null
      ? Date.now() - started > WHATS_NEW_GIVE_UP_MS
      : Date.now() - firstSeen > WHATS_NEW_FLASH_MS;
    if (over) {
      shown?.classList.remove("whats-new-flash");
      return;
    }
    setTimeout(step, WHATS_NEW_FIND_STEP_MS);
  };
  step();
};

// run: "palette" opens Ctrl+K, "keys" the home keyboard help; otherwise the
// page opens (view) and the spot is outlined (selector).
const whatsNewGo = (item) => {
  if (item.run === "palette") {
    openPalette();
    return;
  }
  if (item.run === "keys") {
    toggleKeyHelp();
    return;
  }
  if (item.view !== null && app.view !== item.view) {
    openView(item.view);
  }
  if (item.selector !== null) {
    whatsNewFlash(item.selector);
  }
};

const whatsNewActionable = (item) => item.view !== null || item.selector !== null || item.run !== undefined;

// null once dismissed (this release) — the home page shows it first.
const whatsNewCard = () => {
  if (whatsNewState.hidden || whatsNewSeen()) {
    return null;
  }
  // One line until opened: the news about the program never outweighs the
  // news from the groups.
  const open = whatsNewState.open === true;
  return el("section", { class: open ? "whats-new" : "whats-new folded", "aria-label": "ChatLens 这次更新了什么" },
    el("div", { class: "whats-new-head" },
      el("strong", {}, `ChatLens 这次更新了什么（${WHATS_NEW.length} 项）`),
      el("span", { class: "whats-new-actions" },
        el("button", {
          class: "btn small ghost",
          type: "button",
          "aria-expanded": String(open),
          onclick: () => {
            whatsNewState.open = !open;
            renderBriefView();
          },
        }, open ? "收起" : "看看有什么"),
        el("button", { class: "btn small ghost", type: "button", onclick: dismissWhatsNew }, "知道了"))),
    !open ? null : el("ul", { class: "whats-new-list" }, WHATS_NEW.map((item) => el("li", {},
      !whatsNewActionable(item)
        ? el("div", { class: "whats-new-item" }, el("b", {}, item.title), el("span", {}, item.detail))
        : el("button", { class: "whats-new-item", type: "button", onclick: () => whatsNewGo(item), title: "去看看" },
          el("b", {}, item.title, " →"), el("span", {}, item.detail))))));
};
