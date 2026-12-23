"use strict";

/* ---------- messages: inbox (QQ-like group list) + chat (Telegram-like) ---------- */

const nowUnix = () => Math.floor(Date.now() / 1000);

const MSG_PAGE_SIZE = 300;
// Messages kept in the chat at once. A page loaded at one end drops as many
// from the far end; they load again when scrolled back to. Keeping every page
// ever loaded (and rebuilding them all on each page) reached 3,320 messages,
// ~100k DOM nodes and +700 MB in the browser after 70 s of scrolling.
const CHAT_WINDOW = MSG_PAGE_SIZE * 3;
const BUBBLE_GROUP_GAP_SECONDS = 300;
const AUTO_READ_DEBOUNCE_MS = 1500;

const msgObservers = { scroll: null, scrollUp: null, read: null, readTimer: null, maxSeen: null };

const shortTime = (unix) => {
  if (!Number.isFinite(unix)) {
    return "";
  }
  const text = unixToHkt(unix);
  const today = unixToHkt(nowUnix()).slice(0, 10);
  return text.slice(0, 10) === today ? text.slice(11, 16) : text.slice(5, 10);
};

const displayText = (item) =>
  item.isMedia === 1 ? mediaLabelText(item.mediaKinds, item.text) : item.text.replace(/�/gu, "");

/* ---------- inbox ---------- */

const inboxRow = (group) => {
  const name = group.name || group.groupId;
  // The newest words rather than a bare "[图片]" / "[表情]" (the newest message
  // is often just that); pictures only when there is no text at all.
  const last = group.lastText ?? group.lastMessage;
  const extra = app.msg.extras?.[group.groupId] ?? null;
  const preview = last === null || last === undefined
    ? "（暂无消息）"
    : `${last.speaker}: ${last.isMedia === 1 ? mediaLabelText(last.mediaKinds, last.text) : last.text}`;
  return el("button", {
    class: "inbox-row",
    onclick: () => openChat({ groupId: group.groupId, groupName: name, fromLastRead: true }),
  },
    avatarEl(name, group.groupId, undefined, groupAvatarUrl(group.groupId)),
    el("span", { class: "inbox-main" },
      el("span", { class: "inbox-top" },
        el("span", { class: "inbox-name" }, name),
        extra === null ? null : inboxBadges(extra),
        el("span", { class: "inbox-time" }, shortTime(group.lastUnix))),
      el("span", { class: "inbox-bottom" },
        el("span", { class: "inbox-preview" }, preview),
        group.unreadCount > 0
          ? el("span", { class: "badge", title: `${group.unreadCount} 条本程序还没看过的消息` }, compactCount(group.unreadCount))
          : null),
      extra === null || extra.topics.length === 0
        ? null
        : el("span", { class: "inbox-topics" }, el("span", {}, "在聊"), extra.topics.map((topic) => el("span", { class: "inbox-topic" }, topic)))));
};

const renderInbox = () => {
  const groups = app.msg.overview?.groups ?? [];
  const extras = app.msg.extras;
  const active = INBOX_FILTERS.find(([key]) => key === app.msg.filter) ?? INBOX_FILTERS[0];
  const shown = extras === null ? groups : groups.filter((group) => active[2](extras[group.groupId] ?? { mentions: 0, newAi: 0, qa: 0 }));
  const countFor = (test) => (extras === null ? null : groups.filter((group) => test(extras[group.groupId] ?? { mentions: 0, newAi: 0, qa: 0 })).length);

  setChildren($("#view-messages"),
    el("div", { class: "card" },
      el("div", { class: "row inbox-head" },
        el("h2", {}, "群消息"),
        el("div", { class: "wall-modes", role: "group", "aria-label": "筛选" }, INBOX_FILTERS.map(([key, label, test]) => el("button", {
          class: app.msg.filter === key ? "wall-mode active" : "wall-mode",
          type: "button",
          "aria-pressed": String(app.msg.filter === key),
          onclick: () => {
            app.msg.filter = key;
            renderInbox();
          },
        }, label, key === "all" || countFor(test) === null ? "" : ` ${countFor(test)}`))),
        el("span", {
          class: "card-sub inbox-note",
          title: "从你在这里看到的位置算起；没打开过的群从简报上次「看完了」算起。和 QQ 的未读数不同。",
        }, "未读条数（k = 千）")),
      groups.length === 0
        ? el("div", { class: "empty" }, "还没有本地消息记录。后台刷新第一次跑完后这里就会有群。")
        : shown.length === 0
          ? el("div", { class: "empty" }, "没有符合这个筛选的群。")
          : el("div", { class: "inbox-list" }, shown.map(inboxRow))));
};

/* ---------- chat data ---------- */

const buildMessagesQuery = (reset) => {
  const msg = app.msg;
  const params = new URLSearchParams({ groupId: msg.groupId, limit: String(MSG_PAGE_SIZE) });
  if (Number.isFinite(msg.from)) {
    params.set("from", String(msg.from));
  }
  if (Number.isFinite(msg.to)) {
    params.set("to", String(msg.to));
  }
  if (msg.q.trim().length > 0) {
    params.set("q", msg.q.trim());
  }
  if (msg.mediaOnly) {
    params.set("media", "1");
  }
  if (chatReading.speaker !== null) {
    params.set("speaker", chatReading.speaker.uin);
  }
  if (!reset && msg.items.length > 0) {
    const last = msg.items.at(-1);
    params.set("afterSentAt", String(last.sentAt));
    params.set("afterRowId", last.rowId);
  }
  return params;
};

// Media messages carry no file path; join against the media index. Preferred
// key is the exact message row id (handles multi-image messages); the
// second-precision timestamp join remains as fallback for old manifests.
const MEDIA_MAP_TTL_MS = 60 * 1000;

// Only the open group's part of the index: the whole of it is ~45 MB.
const ensureMediaMap = async () => {
  const msg = app.msg;
  if (msg.mediaMap instanceof Map && msg.mediaMapGroup === msg.groupId && Date.now() - (msg.mediaMapAt ?? 0) < MEDIA_MAP_TTL_MS) {
    return;
  }
  const groupId = msg.groupId;
  msg.mediaMapGroup = groupId;
  try {
    const data = await api(`/api/media-index?groupId=${encodeURIComponent(groupId)}`);
    // The user moved to another chat meanwhile: its own request fills the map.
    if (msg.mediaMapGroup !== groupId) {
      return;
    }
    const byTime = new Map();
    const byRow = new Map();
    for (const item of data.items ?? []) {
      const timeKey = `${item.groupId}|${item.hkt}`;
      if (!byTime.has(timeKey)) {
        byTime.set(timeKey, []);
      }
      byTime.get(timeKey).push(item);
      if (typeof item.rowId === "string" && item.rowId.length > 0) {
        const rowKey = `${item.groupId}|${item.rowId}`;
        if (!byRow.has(rowKey)) {
          byRow.set(rowKey, []);
        }
        byRow.get(rowKey).push(item);
      }
    }
    msg.mediaMap = byTime;
    msg.mediaRowMap = byRow;
    msg.mediaMapAt = Date.now();
  } catch {
    if (msg.mediaMapGroup !== groupId) {
      return;
    }
    msg.mediaMap = msg.mediaMap instanceof Map ? msg.mediaMap : new Map();
    msg.mediaRowMap = msg.mediaRowMap instanceof Map ? msg.mediaRowMap : new Map();
    msg.mediaMapAt = Date.now();
  }
};

const NO_PAGE = { added: [], dropped: [] };

// At most `max` items. `dropFrom` is the end away from the page just added:
// "start" after appending newer messages, "end" after prepending older ones.
const windowedItems = (items, max, dropFrom) => {
  const excess = items.length - max;
  if (excess <= 0) {
    return { items, dropped: [] };
  }
  return dropFrom === "start"
    ? { items: items.slice(excess), dropped: items.slice(0, excess) }
    : { items: items.slice(0, max), dropped: items.slice(max) };
};

// Each reset (a chat opened, a range or filter changed, a jump) starts a new
// generation, and an answer for an older one is dropped. Switching groups
// while a page was loading used to show the old group's messages in the new
// chat, and auto-read could then move the NEW group's read mark to their times.
const nextLoadGeneration = () => {
  app.msg.loadGeneration = (app.msg.loadGeneration ?? 0) + 1;
  return app.msg.loadGeneration;
};
const isStaleLoad = (generation, groupId) => generation !== (app.msg.loadGeneration ?? 0) || groupId !== app.msg.groupId;
const finishLoad = (generation) => {
  if (generation === (app.msg.loadGeneration ?? 0)) {
    app.msg.loading = false;
  }
};

// Returns the page added at the bottom and the messages dropped at the top.
const loadMessages = async (reset) => {
  const msg = app.msg;
  if (msg.groupId === null || (msg.loading && !reset)) {
    return NO_PAGE;
  }
  const generation = reset ? nextLoadGeneration() : msg.loadGeneration ?? 0;
  const groupId = msg.groupId;
  msg.loading = true;
  try {
    if (reset) {
      await ensureMediaMap();
    }
    const result = await api(`/api/messages?${buildMessagesQuery(reset)}`);
    if (isStaleLoad(generation, groupId)) {
      return NO_PAGE;
    }
    const { items, dropped } = windowedItems(reset ? result.messages : [...msg.items, ...result.messages], CHAT_WINDOW, "start");
    msg.items = items;
    msg.hasMore = result.hasMore;
    if (dropped.length > 0) {
      msg.hasOlder = true;
    }
    msg.coverage = result.coverage ?? [];
    msg.readMark = result.readMark ?? null;
    msg.selfUins = Array.isArray(result.selfUins) ? result.selfUins : msg.selfUins;
    if (reset && msg.dividerAt === null && msg.readMark !== null) {
      msg.dividerAt = msg.readMark.sentAt;
    }
    return { added: result.messages, dropped };
  } finally {
    finishLoad(generation);
  }
};

// Backward (older) page loader for the top sentinel; prepends and keeps the
// forward cursor untouched. Returns the page added at the top and the
// messages dropped at the bottom.
const loadOlderMessages = async () => {
  const msg = app.msg;
  if (msg.loading || msg.items.length === 0) {
    return NO_PAGE;
  }
  const generation = msg.loadGeneration ?? 0;
  const groupId = msg.groupId;
  msg.loading = true;
  try {
    const first = msg.items[0];
    const params = new URLSearchParams({ groupId: msg.groupId, limit: String(MSG_PAGE_SIZE) });
    params.set("beforeSentAt", String(first.sentAt));
    params.set("beforeRowId", first.rowId);
    // A bounded range pages back only to its own start (to reload messages
    // the window dropped); an open-ended one may go further back.
    if (Number.isFinite(msg.from) && Number.isFinite(msg.to)) {
      params.set("from", String(msg.from));
    }
    if (msg.q.trim().length > 0) {
      params.set("q", msg.q.trim());
    }
    if (msg.mediaOnly) {
      params.set("media", "1");
    }
    if (chatReading.speaker !== null) {
      params.set("speaker", chatReading.speaker.uin);
    }
    const result = await api(`/api/messages?${params}`);
    if (isStaleLoad(generation, groupId)) {
      return NO_PAGE;
    }
    const { items, dropped } = windowedItems([...result.messages, ...msg.items], CHAT_WINDOW, "end");
    msg.items = items;
    msg.hasOlder = result.hasMore && result.messages.length > 0;
    if (dropped.length > 0) {
      msg.hasMore = true;
    }
    return { added: result.messages, dropped };
  } finally {
    finishLoad(generation);
  }
};

// Past every stored message: the newest page is the one "before" this.
const AFTER_ALL_MESSAGES = { sentAt: 4102444800, rowId: "9" };

// The newest page of the current range in one request (a new generation);
// older pages stay reachable by scrolling up.
const loadNewestPage = async () => {
  const msg = app.msg;
  const generation = nextLoadGeneration();
  const groupId = msg.groupId;
  msg.loading = true;
  try {
    const params = new URLSearchParams({ groupId, limit: String(MSG_PAGE_SIZE) });
    params.set("beforeSentAt", String(Number.isFinite(msg.to) ? msg.to : AFTER_ALL_MESSAGES.sentAt));
    params.set("beforeRowId", AFTER_ALL_MESSAGES.rowId);
    if (Number.isFinite(msg.from)) {
      params.set("from", String(msg.from));
    }
    if (msg.q.trim().length > 0) {
      params.set("q", msg.q.trim());
    }
    if (msg.mediaOnly) {
      params.set("media", "1");
    }
    if (chatReading.speaker !== null) {
      params.set("speaker", chatReading.speaker.uin);
    }
    const result = await api(`/api/messages?${params}`);
    if (isStaleLoad(generation, groupId)) {
      return false;
    }
    msg.items = result.messages;
    msg.hasOlder = result.hasMore;
    msg.hasMore = false;
    return true;
  } finally {
    finishLoad(generation);
  }
};

// A chat as a history step: enough to open it again where it was opened.
const chatStep = ({ groupId, groupName, fromUnix, toUnix, fromLastRead, origin, scrollToTime, scrollToRowIds, answerRowId }) => ({
  chat: {
    groupId: String(groupId),
    groupName: groupName ?? null,
    fromUnix: Number.isFinite(fromUnix) ? fromUnix : null,
    toUnix: Number.isFinite(toUnix) ? toUnix : null,
    fromLastRead: fromLastRead === true,
    origin: origin ?? null,
    scrollToTime: Number.isFinite(scrollToTime) ? scrollToTime : null,
    scrollToRowIds: Array.isArray(scrollToRowIds) ? [...scrollToRowIds] : [],
    answerRowId: answerRowId ?? null,
  },
});

const openChat = async ({ groupId, groupName, fromUnix, toUnix, fromLastRead, origin, scrollToTime, scrollToRowIds, answerRowId }) => {
  const msg = app.msg;
  msg.step = chatStep({ groupId, groupName, fromUnix, toUnix, fromLastRead, origin, scrollToTime, scrollToRowIds, answerRowId });
  msg.answerRowId = answerRowId ?? null;
  markViewStep(msg.step);
  // A pending auto-read from the previous chat must never fire against this group.
  if (msgObservers.readTimer !== null) {
    clearTimeout(msgObservers.readTimer);
    msgObservers.readTimer = null;
  }
  msgObservers.maxSeen = null;
  msg.mode = "chat";
  msg.groupId = groupId;
  msg.groupName = groupName ?? msg.overview?.groups?.find((group) => group.groupId === groupId)?.name ?? groupId;
  resetChatReading();
  loadChatMentions();
  msg.q = "";
  msg.items = [];
  msg.coverage = null;
  msg.selA = null;
  msg.selB = null;
  msg.scrollToUnread = fromLastRead === true;
  msg.origin = origin ?? null;
  msg.mediaOnly = false;
  msg.panelItems = null;
  msg.scrollToTime = Number.isFinite(scrollToTime) ? scrollToTime : null;
  msg.scrollToRowIds = Array.isArray(scrollToRowIds) ? [...scrollToRowIds] : [];

  const readMark = msg.overview?.groups?.find((group) => group.groupId === groupId)?.readMark ?? null;
  msg.dividerAt = readMark?.sentAt ?? null;
  if (fromLastRead === true) {
    msg.from = readMark !== null ? readMark.sentAt - 1800 : nowUnix() - 48 * 3600;
    msg.to = null;
    msg.rangeKey = "lastread";
  } else {
    msg.from = fromUnix ?? null;
    msg.to = toUnix ?? null;
    msg.rangeKey = "custom";
  }
  // A bounded drill-down must stay inside its selected timeline slot.
  // Only open-ended ranges may page backward into earlier messages.
  msg.hasOlder = Number.isFinite(msg.from) && !Number.isFinite(msg.to);

  const openedStep = msg.step;
  renderMessagesView();
  try {
    await loadMessages(true);
  } catch (error) {
    notify(`读取消息失败: ${error.message}`, { isError: true });
  }
  renderMessagesView();
  // A target these messages could not show (none loaded) must not fire on some
  // later redraw -- unless another chat was opened meanwhile with its own.
  if (msg.step === openedStep) {
    msg.scrollToTime = null;
    msg.scrollToRowIds = [];
    msg.scrollToUnread = false;
  }
  if (msg.panel) {
    loadChatPanel();
  }
};

const openMessagesView = async (preset) => {
  showView("messages");
  if (preset?.groupId !== undefined) {
    // Labels the entry before the wait below, so back during it lands right.
    const wanted = chatStep({ ...preset, fromLastRead: preset.fromLastRead === true });
    markViewStep(wanted);
    try {
      app.msg.overview = await api("/api/store-overview");
    } catch {
      app.msg.overview = app.msg.overview ?? null;
    }
    // The reader went elsewhere meanwhile (another page, or back to the
    // inbox): opening the chat now would label that entry with it.
    const entry = currentEntry();
    if (app.view !== "messages" || (entry !== null && !sameStep(entry.step, wanted))) {
      return;
    }
    await openChat({ ...preset, fromLastRead: preset.fromLastRead === true });
    return;
  }
  app.msg.mode = "inbox";
  app.msg.step = { chat: null };
  markViewStep(app.msg.step);
  renderMessagesView();
  try {
    app.msg.overview = await api("/api/store-overview");
  } catch (error) {
    setChildren($("#view-messages"),
      el("div", { class: "card" }, el("div", { class: "notice risk" }, `读取消息库失败: ${error.message}`)));
    return;
  }
  renderMessagesView();
  loadInboxExtras();
};

const rangeCoverage = (coverage, fromUnix, toUnix) => {
  if (!Array.isArray(coverage) || !Number.isFinite(fromUnix) || !Number.isFinite(toUnix) || fromUnix >= toUnix) {
    return null;
  }
  const coveredSeconds = coverage.reduce((total, range) =>
    total + Math.max(0, Math.min(toUnix, range.endUnix) - Math.max(fromUnix, range.startUnix)), 0);
  return {
    coveredSeconds,
    missingSeconds: toUnix - fromUnix - coveredSeconds,
    coverageRatio: coveredSeconds / (toUnix - fromUnix),
  };
};

const returnToMessageOrigin = () => {
  const origin = app.msg.origin;
  goBackTo((prev) => prev.view === origin?.view, () => {
    if (origin?.view === "reader" && typeof origin.runId === "string") {
      openReader(origin.runId);
      return;
    }
    showView(origin?.view ?? "messages");
    renderCurrentView();
  });
};

const backToInbox = () => goBackTo((prev) => prev.view === "messages" && prev.step?.chat === null, () => openMessagesView());

// A hidden list loses its scroll position: the chat keeps its place while
// another page is open, for when back returns to it.
VIEW_LEAVE_HOOKS.push(() => {
  if (app.view === "messages" && app.msg.mode === "chat") {
    app.msg.leftScrollTop = document.querySelector(".chat-scroll")?.scrollTop ?? null;
  }
});

const restoreChatStep = (step) => {
  if (!step?.chat) {
    openMessagesView();
    return;
  }
  if (app.msg.mode !== "chat" || !sameStep(app.msg.step, step)) {
    openMessagesView(step.chat);
    return;
  }
  // The same chat is still drawn underneath: show it as it was left.
  showView("messages");
  const scrollTop = app.msg.leftScrollTop;
  const list = document.querySelector(".chat-scroll");
  if (list !== null && Number.isFinite(scrollTop)) {
    list.scrollTop = scrollTop;
  }
};

VIEW_STEP_RESTORERS.messages = (step, overlay) => {
  restoreChatStep(step);
  // A picture was open over the chat when the reader left: open it again, so
  // the next back closes it instead of doing nothing.
  reopenPictureOverlay(overlay);
};

/* ---------- read mark ---------- */

const postReadMark = async (body) => {
  const result = await api("/api/readmark", { method: "POST", body: JSON.stringify({ groupId: app.msg.groupId, ...body }) });
  app.msg.readMark = result.readMark;
  if (app.msg.overview?.groups !== undefined) {
    const group = app.msg.overview.groups.find((entry) => entry.groupId === app.msg.groupId);
    if (group !== undefined && result.readMark !== null) {
      group.readMark = result.readMark;
      // unreadCount refreshes with the next store-overview fetch (returning to the
      // inbox refetches it); recounting only loaded items here undercounts and
      // ignores the server's same-second row_id tie-break.
    }
  }
  loadRail();
};

const markReadToLatest = async () => {
  try {
    await postReadMark({ toLatest: true });
    renderMessagesView();
  } catch (error) {
    notifyError(error);
  }
};

// Advance the read mark as messages actually scroll into view (advance-only on the server).
const scheduleAutoRead = (sentAt, rowId) => {
  // Never advance the read mark while the window/tab is not actually visible:
  // an open-but-backgrounded chat used to mark messages read that the user
  // never saw, making "从上次已读" skip past them.
  if (document.hidden) {
    return;
  }
  // Nor while looking somewhere else than where the reading stopped: a jump
  // to a quoted message or to an @, or one person's messages alone, would
  // move the mark past everything not read in between.
  if (chatReadingHoldsReadMark()) {
    return;
  }
  const seen = msgObservers.maxSeen;
  if (seen === null || seen.groupId !== app.msg.groupId || sentAt > seen.sentAt) {
    msgObservers.maxSeen = { groupId: app.msg.groupId, sentAt, rowId };
  }
  if (msgObservers.readTimer !== null) {
    return;
  }
  msgObservers.readTimer = setTimeout(async () => {
    msgObservers.readTimer = null;
    if (document.hidden) {
      return;
    }
    const target = msgObservers.maxSeen;
    if (target === null
      || target.groupId !== app.msg.groupId
      || (app.msg.readMark !== null && target.sentAt <= app.msg.readMark.sentAt)) {
      return;
    }
    try {
      await postReadMark({ sentAt: target.sentAt, rowId: target.rowId });
    } catch {
      // Losing one auto-mark is fine; the next scroll retries.
    }
  }, AUTO_READ_DEBOUNCE_MS);
};

/* ---------- selection + quick summary ---------- */

// Selection ends are kept by message, not by list index: pages added above
// or dropped from the window shift every index.
const selectionMark = (item) => ({ rowId: item.rowId, sentAt: item.sentAt });

// A selection end's index in the loaded window; an end the window dropped
// sits just before (-1) or just after (length) it.
const selectionIndex = (mark) => {
  const items = app.msg.items;
  const found = items.findIndex((item) => item.rowId === mark.rowId);
  if (found >= 0) {
    return found;
  }
  return items.length > 0 && mark.sentAt >= items.at(-1).sentAt ? items.length : -1;
};

const selectionRange = () => {
  const { selA, selB } = app.msg;
  if (selA === null) {
    return null;
  }
  const start = selectionIndex(selA);
  const end = selectionIndex(selB ?? selA);
  return { lo: Math.min(start, end), hi: Math.max(start, end) };
};

// Messages in the selection, or null when part of it is outside the window.
const selectionCount = (range) =>
  range !== null && range.lo >= 0 && range.hi < app.msg.items.length ? range.hi - range.lo + 1 : null;

const onSelectMessage = (item) => {
  const msg = app.msg;
  if (msg.selA === null || msg.selB !== null) {
    msg.selA = selectionMark(item);
    msg.selB = null;
  } else {
    msg.selB = selectionMark(item);
  }
  renderMessagesView();
};

const clearSelection = () => {
  app.msg.selA = null;
  app.msg.selB = null;
  renderMessagesView();
};

const showModal = (title, ...bodyNodes) => {
  const close = () => {
    document.removeEventListener("keydown", onKey);
    mask.remove();
  };
  const onKey = (event) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      close();
    }
  };
  document.addEventListener("keydown", onKey);
  const mask = el("div", { class: "modal-mask", onclick: (event) => { if (event.target === mask) { close(); } } },
    el("div", { class: "modal card" },
      el("div", { class: "row", style: "justify-content:space-between;margin-bottom:10px" },
        el("h2", { style: "margin:0" }, title),
        el("button", { class: "btn small", onclick: close }, "关闭")),
      el("div", { class: "modal-body" }, bodyNodes)));
  document.body.append(mask);
  return { close, mask };
};

const quickSummaryResultNodes = (result) => [
  el("p", { style: "margin:0 0 10px" }, result.summary || "（无总结）"),
  result.points?.length > 0
    ? el("ul", { style: "margin:0 0 10px;padding-left:18px" }, result.points.map((point) => el("li", {}, point)))
    : null,
  result.actions?.length > 0
    ? el("div", {},
        el("h4", { style: "margin:8px 0 4px;font-size:13px" }, "待办 / 提问"),
        el("ul", { class: "item-list" }, result.actions.map((action) =>
          el("li", { class: action.status === "resolved" ? "resolved" : "" },
            `${action.status === "resolved" ? emojiMark("✅", "✓") : emojiMark("⏳", "○")} ${action.text}`,
            action.resolution ? el("span", { class: "ev" }, `处理：${action.resolution}`) : null))))
    : null,
  el("p", { class: "card-sub", style: "margin:10px 0 0" },
    `基于全部 ${result.messageCount ?? "?"} 条文本消息`,
    result.parts > 1 ? `（分 ${result.parts} 段总结后合并）` : "",
    ` · ${result.model ?? ""}`),
];

const summarizeSelection = async () => {
  const { selA, selB } = app.msg;
  if (selA === null) {
    return;
  }
  const end = selB ?? selA;
  const fromUnix = Math.min(selA.sentAt, end.sentAt);
  const toUnix = Math.max(selA.sentAt, end.sentAt);
  const count = selectionCount(selectionRange());

  const status = el("p", { style: "margin:0" },
    `正在总结${count === null ? "所选时段的消息" : `选中的 ${count} 条消息`}…（约 10-30 秒）`);
  const modal = showModal("选段总结", status);
  try {
    await api("/api/quick-summary", { method: "POST", body: JSON.stringify({ groupId: app.msg.groupId, fromUnix, toUnix }) });
  } catch (error) {
    status.textContent = `启动失败: ${error.message}`;
    return;
  }

  const poll = setInterval(async () => {
    if (!document.body.contains(modal.mask)) {
      clearInterval(poll);
      return;
    }
    try {
      const snapshot = await api("/api/quick-summary");
      const job = snapshot.job;
      if (job === null || job.status === "running") {
        return;
      }
      clearInterval(poll);
      if (job.status === "done" && job.result !== null) {
        setChildren(modal.mask.querySelector(".modal-body"), quickSummaryResultNodes(job.result));
        clearSelection();
      } else {
        status.textContent = `总结失败: ${job.error ?? "未知错误"}`;
      }
    } catch (error) {
      clearInterval(poll);
      status.textContent = `查询失败: ${error.message}`;
    }
  }, 1500);
};

/* ---------- chat rendering ---------- */

const coverageGapBetween = (prevUnix, nextUnix) =>
  app.msg.coverage.some((range) => range.endUnix > prevUnix && range.endUnix < nextUnix);

const isImageFile = (kind) => kind === "image" || kind === "sticker" || kind === "face" || kind === "emoji";

const mediaFilesFor = (item, counters) => {
  if (item.isMedia !== 1 || !(app.msg.mediaMap instanceof Map)) {
    return [];
  }
  // Exact join by message row id first: store media rows are m<rowId>, the
  // manifest carries the same rowId once per file, so albums return ALL files.
  const rawRowId = String(item.rowId ?? "");
  const messageRowId = rawRowId.startsWith("m") ? rawRowId.slice(1) : rawRowId;
  if (app.msg.mediaRowMap instanceof Map && messageRowId.length > 0) {
    const byRow = app.msg.mediaRowMap.get(`${item.groupId}|${messageRowId}`);
    if (byRow !== undefined && byRow.length > 0) {
      return byRow;
    }
  }
  const key = `${item.groupId}|${unixToHkt(item.sentAt)}`;
  const list = app.msg.mediaMap.get(key);
  if (list === undefined) {
    return [];
  }
  const used = counters.get(key) ?? 0;
  counters.set(key, used + 1);
  const picked = list[used] ?? list[0];
  return picked === undefined ? [] : [picked];
};

const remotePicturesFor = (item) =>
  (Array.isArray(item.pictures) ? item.pictures : [])
    .filter((picture) => PICTURE_MD5.test(String(picture?.md5 ?? "")));

// Tencent's thumbnail is the picture scaled to 300 px on its long side, never
// enlarged (measured 2026-09-25). Giving the <img> its shown size up front
// keeps the list from changing height as thumbnails arrive, so a page
// inserted above the reader leaves them where they were. `box` is the CSS
// max size the picture is shown within (stickers: 140).
const THUMB_LONG_SIDE = 300;
const STICKER_BOX = 140;

const thumbBox = (picture, box = THUMB_LONG_SIDE) => {
  const width = Number(picture.width);
  const height = Number(picture.height);
  if (!(width > 0 && height > 0)) {
    return { width: undefined, height: undefined };
  }
  const thumb = Math.min(1, THUMB_LONG_SIDE / Math.max(width, height));
  const thumbWidth = Math.round(width * thumb);
  const thumbHeight = Math.round(height * thumb);
  const fit = Math.min(1, box / thumbWidth, box / thumbHeight);
  return { width: Math.round(thumbWidth * fit), height: Math.round(thumbHeight * fit) };
};

const remotePictureNode = (picture) =>
  el("img", {
    class: "bubble-img",
    ...thumbBox(picture),
    src: pictureUrl(picture.md5, "thumb"),
    loading: "lazy",
    alt: "图片",
    onclick: (event) => {
      event.stopPropagation();
      openPictureViewer(picture);
    },
    onerror: (event) => {
      event.currentTarget.replaceWith(el("span", { class: "bubble-img missing" }, "图片还没抓到"));
    },
  });

const GIF_FORMAT = 2000;

// Stickers show Tencent's small copy (~17 KB, a still frame); a click loads
// the original, which is the animated one.
const remoteStickerNode = (picture) =>
  el("img", {
    class: "bubble-sticker",
    ...thumbBox(picture, STICKER_BOX),
    src: pictureUrl(picture.md5, "thumb"),
    loading: "lazy",
    alt: "表情",
    title: picture.format === GIF_FORMAT ? "点击播放" : "",
    onclick: (event) => {
      event.stopPropagation();
      const img = event.currentTarget;
      if (img.dataset.state === undefined) {
        img.dataset.state = "original";
        img.src = pictureUrl(picture.md5, "original");
      }
    },
    onerror: (event) => {
      const img = event.currentTarget;
      if (img.dataset.state === "original") {
        img.dataset.state = "failed";
        img.src = pictureUrl(picture.md5, "thumb");
        return;
      }
      img.replaceWith(el("span", { class: "bubble-sticker missing" }, emojiMark("😃 表情", "[表情]")));
    },
  });

const isStickerFile = (kind) => kind === "sticker" || kind === "emoji" || kind === "face";

const chatMessageNode = (item, inSelection, mediaFiles) => {
  const isUnread = app.msg.dividerAt !== null && item.sentAt > app.msg.dividerAt;
  const imageFiles = mediaFiles.filter((file) => isImageFile(file.kind));
  const showImage = imageFiles.length > 0;
  const remotePictures = showImage ? [] : remotePicturesFor(item);
  const showRemote = remotePictures.length > 0;
  const firstFile = mediaFiles[0];
  const classes = ["bubble"];
  if (item.isMedia === 1) {
    classes.push("media");
  }
  if (showImage || showRemote) {
    classes.push("has-img");
  }
  if (inSelection) {
    classes.push("sel");
  }
  if (isUnread) {
    classes.push("unread");
  }
  classes.push(...markClasses(item));
  const body = showImage
    ? imageFiles.slice(0, 9).map((file) =>
      el("img", {
        class: isStickerFile(file.kind) ? "bubble-sticker" : "bubble-img",
        src: file.webPath,
        loading: "lazy",
        alt: "图片",
        onclick: (event) => {
          event.stopPropagation();
          window.open(file.webPath, "_blank", "noopener");
        },
      }))
    : showRemote
      ? remotePictures.slice(0, 9).map((picture) => (picture.sticker ? remoteStickerNode(picture) : remotePictureNode(picture)))
      : displayText(item);
  return el("div", {
    class: classes.join(" "),
    dataset: { sentat: String(item.sentAt), rowid: item.rowId },
    onclick: !showImage && !showRemote && firstFile !== undefined ? () => window.open(firstFile.webPath, "_blank", "noopener") : undefined,
    oncontextmenu: (event) => {
      event.preventDefault();
      onSelectMessage(item);
    },
  },
    replyQuoteNode(item),
    body,
    el("time", {}, unixToHkt(item.sentAt).slice(11, 16)),
    replyHereButton(item));
};

const compactMessageNode = (item, inSelection) => {
  const classes = ["msg-row"];
  if (item.isMedia === 1) {
    classes.push("media");
  }
  if (inSelection) {
    classes.push("sel");
  }
  if (app.msg.dividerAt !== null && item.sentAt > app.msg.dividerAt) {
    classes.push("unread");
  }
  classes.push(...markClasses(item));
  return el("div", {
    class: classes.join(" "),
    dataset: { sentat: String(item.sentAt), rowid: item.rowId },
    oncontextmenu: (event) => {
      event.preventDefault();
      onSelectMessage(item);
    },
  },
    el("time", {}, unixToHkt(item.sentAt).slice(5, 16)),
    chatSpeakerName(item, "msg-speaker"),
    el("span", { class: "msg-text" }, replyQuoteNode(item), displayText(item), replyHereButton(item)));
};

// Chat nodes for `items`, continuing after `prev` (the message rendered just
// before them, or null at the top of the list). In bubble style `openBody` is
// the bubble column `prev` sits in, so a speaker's run continues across a page
// boundary. `messageNodes` lists every message node created.
const buildChatNodes = (items, { prev = null, openBody = null, dividerPlaced = app.msg.dividerAt === null } = {}) => {
  const msg = app.msg;
  const nodes = [];
  const messageNodes = [];
  const range = selectionRange();
  const indexOf = range === null ? null : new Map(msg.items.map((item, index) => [item.rowId, index]));
  const mediaCounters = new Map();
  let currentDay = prev === null ? "" : unixToHkt(prev.sentAt).slice(0, 10);
  let placed = dividerPlaced;
  let bubbleBody = openBody;
  let prevItem = prev;

  for (const item of items) {
    const day = unixToHkt(item.sentAt).slice(0, 10);
    let breakGroup = false;

    if (!placed && item.sentAt > msg.dividerAt) {
      nodes.push(el("div", { class: "msg-unread-divider", id: "unread-divider" }, "── 上次读到这里 ──"));
      placed = true;
      breakGroup = true;
    }
    if (day !== currentDay) {
      nodes.push(el("div", { class: "msg-day" }, day));
      currentDay = day;
      breakGroup = true;
    }
    if (prevItem !== null && coverageGapBetween(prevItem.sentAt, item.sentAt)) {
      nodes.push(el("div", { class: "msg-gap" }, "⚠ 这段时间之间可能存在未扫描的消息"));
      breakGroup = true;
    }

    const index = indexOf?.get(item.rowId);
    const inSelection = index !== undefined && index >= range.lo && index <= range.hi;
    if (msg.style === "compact") {
      const node = compactMessageNode(item, inSelection);
      nodes.push(node);
      messageNodes.push(node);
    } else {
      const sameGroup = !breakGroup
        && prevItem !== null
        && prevItem.speaker === item.speaker
        && item.sentAt - prevItem.sentAt < BUBBLE_GROUP_GAP_SECONDS
        && bubbleBody !== null;
      if (!sameGroup) {
        bubbleBody = el("div", { class: "bg-col" },
          el("div", { class: "bg-head" }, chatSpeakerName(item, "bg-name"), el("time", {}, shortTime(item.sentAt))));
        nodes.push(el("div", { class: "bubble-group" },
          avatarEl(item.speaker, item.speaker, "sm", userAvatarUrl(item.speakerUin)), bubbleBody));
      }
      const node = chatMessageNode(item, inSelection, mediaFilesFor(item, mediaCounters));
      bubbleBody.append(node);
      messageNodes.push(node);
    }
    prevItem = item;
  }

  return { nodes, messageNodes };
};

const chatRangeChips = () => {
  const msg = app.msg;
  const chip = (key, label, apply) =>
    el("button", {
      class: `chip ${msg.rangeKey === key ? "on" : ""}`,
      onclick: async () => {
        msg.rangeKey = key;
        apply();
        msg.items = [];
        msg.selA = null;
        msg.selB = null;
        msg.hasOlder = Number.isFinite(msg.from);
        msg.scrollToUnread = key === "lastread";
        renderMessagesView();
        try {
          await loadMessages(true);
        } catch (error) {
          notifyError(error);
        }
        renderMessagesView();
      },
    }, label);

  return el("div", { class: "chips" },
    chip("lastread", "从上次已读", () => {
      msg.from = msg.readMark !== null ? msg.readMark.sentAt - 1800 : nowUnix() - 48 * 3600;
      msg.to = null;
      msg.dividerAt = msg.readMark?.sentAt ?? null;
    }),
    chip("today", "今天", () => {
      msg.from = hktToUnix(`${unixToHkt(nowUnix()).slice(0, 10)} 00:00:00`);
      msg.to = null;
    }),
    chip("24h", "最近 24 小时", () => {
      msg.from = nowUnix() - 24 * 3600;
      msg.to = null;
    }),
    chip("all", "全部记录", () => {
      msg.from = null;
      msg.to = null;
    }));
};

// Jump the chat to a typed date/time: load a window around it and scroll it into view.
const jumpToTime = async (text) => {
  const target = hktToUnix(text);
  if (target === null) {
    notify("时间格式：2026-07-04 或 2026-07-04 14:30", { isError: true });
    return;
  }
  const msg = app.msg;
  msg.rangeKey = "jump";
  msg.from = target - 900;
  msg.to = null;
  msg.items = [];
  msg.selA = null;
  msg.selB = null;
  msg.hasOlder = true;
  msg.scrollToTime = target;
  renderMessagesView();
  try {
    await loadMessages(true);
  } catch (error) {
    notifyError(error);
  }
  renderMessagesView();
};

// Late-loading images near the bottom change scrollHeight after we scroll, so
// re-pin a few times as layout settles instead of a single scrollTop assignment.
const pinToBottom = () => {
  for (const delay of [0, 120, 350, 700]) {
    setTimeout(() => {
      const list = document.querySelector(".chat-scroll");
      if (list !== null) {
        list.scrollTop = list.scrollHeight;
      }
    }, delay);
  }
};

// Reach the newest message and pin to it. Paging forward page by page used to
// give up after 20 pages (6,000 messages) in a busy group, short of the newest.
const goToLatest = async () => {
  if (app.msg.hasMore) {
    try {
      await loadNewestPage();
    } catch (error) {
      notify(`读取最新消息失败：${error.message}`, { isError: true });
    }
  }
  renderMessagesView();
  pinToBottom();
};

const renderChat = () => {
  const msg = app.msg;
  // Rebuilding the list resets scroll to the top; remember where the reader was
  // so selection clicks and style/icon toggles don't jump the chat away.
  const previousScrollTop = document.querySelector(".chat-scroll")?.scrollTop ?? 0;
  const { nodes: listNodes } = buildChatNodes(msg.items);
  const boundedCoverage = rangeCoverage(msg.coverage, msg.from, msg.to);
  const rangeStatus = !Number.isFinite(msg.from) || !Number.isFinite(msg.to)
    ? null
    : boundedCoverage === null
      ? el("div", { class: "chat-range-status loading", "data-testid": "message-range-context" },
          el("strong", {}, `${unixToHkt(msg.from).slice(0, 16)} - ${unixToHkt(msg.to).slice(5, 16)}`),
          el("span", {}, "正在核对扫描覆盖…"))
    : el("div", { class: `chat-range-status ${boundedCoverage.missingSeconds === 0 ? "complete" : "partial"}`, "data-testid": "message-range-context" },
        el("strong", {}, `${unixToHkt(msg.from).slice(0, 16)} - ${unixToHkt(msg.to).slice(5, 16)}`),
        el("span", {}, boundedCoverage.missingSeconds === 0
          ? "完整扫描"
          : `扫描 ${Math.round(boundedCoverage.coverageRatio * 100)}% · 缺失 ${formatDuration(boundedCoverage.missingSeconds)}`));

  // The sentinels stay in the list (hidden when there is nothing to load) so
  // pages can be inserted next to them without rebuilding the list.
  const list = el("div", { class: `chat-scroll ${msg.style === "compact" ? "msg-list" : "chat-list"}` },
    el("div", { class: "load-sentinel-top empty" }, "上滑加载更早…"),
    msg.items.length === 0 && !msg.loading
      ? el("div", { class: "empty" }, "这个范围内没有本地记录。")
      : listNodes,
    el("div", { class: "load-sentinel empty" }, "下滑加载更多…"));
  refreshChatChrome(list);

  // chat-tools-actions and chat-tools are layout-neutral wrappers on the
  // computer (display: contents); the phone folds them behind 「选项」.
  const pressWord = selectGestureWord();
  const header = el("div", { class: `card chat-head${msg.toolsOpen ? " tools-open" : ""}` },
    el("div", { class: "row chat-title-row", style: "margin-bottom:10px" },
      el("button", {
        class: "btn small",
        onclick: () => msg.origin === null ? backToInbox() : returnToMessageOrigin(),
      }, msg.origin === null ? "← 群列表" : `← ${msg.origin.label}`),
      avatarEl(msg.groupName, msg.groupId, "sm", groupAvatarUrl(msg.groupId)),
      el("h2", { style: "margin:0;font-size:16px" }, msg.groupName),
      el("span", { class: "card-sub chat-count", style: "margin:0" }, chatCountText()),
      el("span", { class: "chat-spacer", style: "flex:1" }),
      el("button", {
        class: "btn small chat-tools-toggle",
        type: "button",
        "aria-expanded": String(msg.toolsOpen === true),
        onclick: () => {
          msg.toolsOpen = !msg.toolsOpen;
          renderMessagesView();
        },
      }, msg.toolsOpen ? "收起" : "选项"),
      el("div", { class: "chat-tools-actions" },
        el("button", {
          class: "btn small",
          onclick: () => {
            msg.style = msg.style === "compact" ? "bubble" : "compact";
            localStorage.setItem("cc-msgstyle", msg.style);
            renderMessagesView();
          },
        }, msg.style === "compact" ? emojiLabel("🗨️", "气泡模式") : "☰ 紧凑模式"),
        el("button", {
          class: msg.mediaOnly ? "btn small active" : "btn small",
          type: "button",
          "aria-pressed": String(msg.mediaOnly),
          onclick: toggleMediaOnly,
        }, "只看图片"),
        chatMentionNav(),
        el("button", {
          class: msg.panel ? "btn small active" : "btn small",
          type: "button",
          "aria-pressed": String(msg.panel),
          onclick: toggleChatPanel,
        }, "本群摘要"),
        el("button", { class: "btn small", onclick: markReadToLatest }, "全部标为本程序已查看"))),
    el("div", { class: "chat-tools" },
      rangeStatus,
      el("div", { class: "row" },
        chatRangeChips(),
        chatSpeakerChip(),
        el("input", {
          type: "text",
          placeholder: "跳到时间 例如 2026-07-04 14:30",
          style: "width:220px",
          onchange: (event) => jumpToTime(event.target.value.trim()),
        }),
        el("input", {
          type: "text",
          placeholder: "搜索关键词或发言人…",
          value: msg.q,
          style: "width:180px;margin-left:auto",
          onchange: async (event) => {
            msg.q = event.target.value;
            msg.items = [];
            msg.selA = null;
            msg.selB = null;
            renderMessagesView();
            try {
              await loadMessages(true);
            } catch (error) {
              notifyError(error);
            }
            renderMessagesView();
          },
        })),
      el("p", { class: "card-sub", style: "margin:8px 0 0" },
        `提示：${pressWord === "右键" ? "右键点" : pressWord}一条消息选起点，再${pressWord}另一条选终点，可对选中段落做 AI 总结；只选一条，可以让 AI 帮你接话。`,
        msg.q.trim().length > 0 ? " 搜索只匹配文本与发言人，媒体消息可能不出现在结果里。" : null)));

  const range = selectionRange();
  const selectionBar = range === null ? null
    : el("div", { class: "sel-bar" },
        el("span", {}, app.msg.selB === null
          ? `已选起点，${pressWord}另一条消息选终点`
          : selectionCount(range) === null ? "已选一段（部分不在当前载入的消息里）" : `已选 ${selectionCount(range)} 条`),
        el("button", { class: "btn small primary", onclick: summarizeSelection, disabled: app.msg.selB === null && app.msg.selA === null }, emojiLabel("🧠", "总结所选")),
        replyHelpButton(),
        el("button", { class: "btn small", onclick: clearSelection }, "取消"));

  const toBottom = el("button", { class: "to-bottom", title: "回到最新", onclick: goToLatest }, "⤓");

  setChildren($("#view-messages"), header,
    el("div", { class: msg.panel ? "chat-body with-panel" : "chat-body" },
      el("div", { class: "chat-wrap" }, list, chatReadingBar(), toBottom),
      msg.panel ? el("aside", { id: "chat-panel", class: "chat-panel" }, chatPanelBody()) : null),
    selectionBar);
  setupChatObservers(list);
  scrollChatToTarget(list, previousScrollTop);
};

// Where a freshly drawn chat lands: the message or time it was opened at, the
// last-read divider, or where the reader was. openChat draws once before the
// messages are loaded; a target used on that empty draw was lost, so every
// jump to a time (群, 人, 热点, 回顾, 问群聊, Obsidian notes) opened the chat
// somewhere else. A target now waits until there are messages to land on.
const scrollChatToTarget = (list, previousScrollTop) => {
  const msg = app.msg;
  const hasTarget = (Array.isArray(msg.scrollToRowIds) && msg.scrollToRowIds.length > 0) || msg.scrollToTime != null || msg.scrollToUnread;
  if (hasTarget && list.querySelectorAll("[data-sentat]").length === 0) {
    return;
  }
  if (Array.isArray(msg.scrollToRowIds) && msg.scrollToRowIds.length > 0) {
    const messageNodes = [...list.querySelectorAll("[data-rowid]")];
    const hit = msg.scrollToRowIds
      .map((rowId) => messageNodes.find((node) => node.dataset.rowid === rowId))
      .find((node) => node !== undefined);
    // Not among the loaded messages: the time below still lands nearby.
    msg.scrollToRowIds = [];
    if (hit !== undefined) {
      msg.scrollToTime = null;
      hit.classList.add("msg-origin-hit");
      hit.scrollIntoView({ block: "center" });
      return;
    }
  }
  if (msg.scrollToTime != null) {
    const targetTime = msg.scrollToTime;
    msg.scrollToTime = null;
    const hit = [...list.querySelectorAll("[data-sentat]")].find((node) => Number(node.dataset.sentat) >= targetTime);
    (hit ?? list.querySelector("[data-sentat]"))?.scrollIntoView({ block: "start" });
  } else if (msg.scrollToUnread) {
    msg.scrollToUnread = false;
    const divider = list.querySelector("#unread-divider");
    if (divider !== null) {
      divider.scrollIntoView({ block: "center" });
    } else {
      pinToBottom();
    }
  } else if (previousScrollTop > 0) {
    list.scrollTop = previousScrollTop;
  }
};

const renderMessagesView = () => {
  if (app.msg.mode === "chat" && app.msg.groupId !== null) {
    renderChat();
  } else {
    renderInbox();
  }
};
