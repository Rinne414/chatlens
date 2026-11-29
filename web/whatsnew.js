"use strict";

/* ---------- 这次更新的新东西 ----------
   A card at the top of the home page after an update: what is new and a link
   that goes to it and outlines it for a moment. Many past asks were about
   things that already existed but could not be found. Curated by hand for
   each release (update WHATS_NEW_RELEASE with the list); "知道了" hides it
   until the next one (per browser: localStorage). */

// v0.0.20 used "2026-09-30" and came out the same day: a date would not do.
const WHATS_NEW_RELEASE = "v0.0.35";
const WHATS_NEW_KEY = "cc-whats-new-seen";
const WHATS_NEW_FLASH_MS = 2400;
const WHATS_NEW_GIVE_UP_MS = 4000;
const WHATS_NEW_FIND_STEP_MS = 150;

// view: the page to open (null: stay); selector: what to outline; run: an
// action instead ("palette", "keys"). An item with none of them is only text.
const WHATS_NEW = [
  { title: "好图现在看有没有人回应", detail: "简报的「好图」现在是有人回应的图：有人求咒语、要原图、两个人以上回复、或被别人转发。每张图上写着原因。表情包不算。", view: "brief", selector: ".brief-picture-tabs" },
  { title: "不是好图就拿掉", detail: "好图里点「多选」，选中后按「不是好图」，它就不再出现；拿错了可以撤销，下面也能把标过的放回来。", view: "brief", selector: ".brief-picture-actions" },
  { title: "全部图片里只看 AI 图", detail: "简报「全部图片」多了「只看 AI 图」：只留带生成参数的图。", view: "brief", selector: ".brief-picture-tabs" },
  { title: "没收到的消息会标出来，还能补回来", detail: "电脑或 QQ 没开的那段时间，群页会有一条灰色的细线，写着几点到几点、大约没收到多少条。「在聊什么」最上面有一个「补回来」：QQ 开着、聊天窗口都关掉时按一下，程序让 QQ 在屏幕外把这段下载回来，不占你的鼠标键盘，随时能停；补回来的会自动总结。只支持 Windows。", view: "group", selector: ".gp-gap" },
  { title: "群页的时间更好读", detail: "「在聊什么」每天的日期只写一次，旁边一条 24 小时的小条：颜色深浅是那个小时的消息量，斜纹是没收到的。过了零点的话题归到它自己那天。", view: "group", selector: ".gp-day-head" },
  { title: "图片分类（要自己下载）", detail: "设置里按一下「下载」（约 278 MB），程序就能在这台电脑上把群里的图分成作品、截图、照片，好图默认只看作品。不下载也不影响别的功能。", view: "settings", selector: "[data-testid='picture-kinds-card']" },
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
