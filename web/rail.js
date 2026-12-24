"use strict";

/* ---------- left rail: followed groups + background status ----------
   The rail used to hold only the page list. Now it answers "anything new,
   anything for me?" from every page: each followed group with its unread
   count and a mark when someone @-ed or replied to you (click to open that
   group's page), and a small status card for the background work. */

const RAIL_POLL_MS = 60 * 1000;
const RAIL_GROUP_KEY = "cc-rail-groups-open";

const railState = { data: null, error: null, started: false, groupsOpen: wallReadPref(RAIL_GROUP_KEY, "1") !== "0" };

const railAgo = (unix) => {
  if (!Number.isFinite(unix) || unix <= 0) {
    return "";
  }
  const minutes = Math.max(0, Math.round((Date.now() / 1000 - unix) / 60));
  if (minutes < 1) {
    return "刚刚";
  }
  if (minutes < 60) {
    return `${minutes} 分钟前`;
  }
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} 小时前` : `${Math.round(hours / 24)} 天前`;
};

// Said wherever a group shows a count, as on 消息.
const RAIL_UNREAD_MEANING = "数字是本程序还没看过的消息，不是 QQ 未读";

// The server counts up to its cap (maxCounted, 999); below it the real number.
const railUnreadText = (count) => (count >= (railState.data?.maxCounted ?? 999) ? `${count}+` : String(count));

const railGroupRow = (group, cap) =>
  el("button", {
    class: `rail-group ${app.view === "group" && app.groupPage?.groupId === group.groupId ? "active" : ""}`,
    type: "button",
    title: `${group.name}${group.mentions > 0 ? `（有 ${group.mentions} 条 @你 或回复你）` : ""}`,
    onclick: () => openGroupView(group.groupId),
  },
  avatarEl(group.name, group.groupId, "sm", groupAvatarUrl(group.groupId)),
  el("span", { class: "rail-group-name" }, group.name),
  group.mentions > 0 ? el("span", { class: "rail-at", "aria-label": `${group.mentions} 条 @你` }, "@") : null,
  group.unread > 0 ? el("span", { class: "rail-unread", title: `${group.unread >= cap ? `${cap}+` : group.unread} 条：${RAIL_UNREAD_MEANING}` }, railUnreadText(group.unread)) : null);

// 细读 first and unnamed; a level below it gets its name above its groups.
const railGroupRows = (groups, cap) => groupsByLevel(groups).flatMap((part) => [
  part.level.id === "full" ? null : el("span", { class: "rail-level", title: part.level.title }, part.level.label),
  ...part.groups.map((group) => railGroupRow(group, cap)),
]).filter(Boolean);

const renderRailGroups = () => {
  const node = $("#rail-groups");
  // The minute poll must not swap the list out from under a drag.
  if (node === null || resizeState.active === "rail-groups") {
    return;
  }
  const groups = railState.data?.groups ?? [];
  const manageButton = (label) => el("button", {
    class: "rail-section-action desktop-action",
    type: "button",
    title: "添加或移除关注的群",
    onclick: () => openFromSheet("watchlist"),
  }, label);
  if (groups.length === 0) {
    setChildren(node, railState.data === null ? null : manageButton("+ 添加关注群"));
    return;
  }
  setChildren(node,
    el("div", { class: "rail-section-bar" },
      el("button", {
        class: "rail-section-head",
        type: "button",
        "aria-expanded": String(railState.groupsOpen),
        onclick: () => {
          railState.groupsOpen = !railState.groupsOpen;
          wallWritePref(RAIL_GROUP_KEY, railState.groupsOpen ? "1" : "0");
          renderRailGroups();
        },
        title: `点开或收起。${RAIL_UNREAD_MEANING}`,
      }, el("span", {}, "关注的群"), el("span", { class: "rail-caret" }, railState.groupsOpen ? "▾" : "▸")),
      manageButton("管理")),
    railState.groupsOpen
      ? sizedList("rail-groups", el("div", { class: "rail-group-list" }, railGroupRows(groups, railState.data.maxCounted)))
      : null);
};

const railBackgroundLine = (data) => {
  const background = data.background;
  if (background.demo === true) {
    return { tone: "ok", text: "示范数据", title: "这里的群、人和聊天都是编的，不会更新" };
  }
  if (data.pause?.paused) {
    return { tone: "paused", text: "AI 总结已暂停" };
  }
  // Setup unfinished: nothing failed, there is just nothing to refresh yet.
  if (background.readinessProblem) {
    return { tone: "paused", text: `还没设置好：${background.readinessProblem}` };
  }
  if (!background.enabled) {
    return { tone: "paused", text: "后台刷新已关闭，消息不会自己更新" };
  }
  if (background.running) {
    return { tone: "running", text: "正在更新…", title: refreshRunningText(background, "正在更新") };
  }
  if (background.lastError) {
    const when = railAgo(background.lastFinishedAt);
    return { tone: "error", text: when ? `上次更新出错（${when}）` : "上次更新出错" };
  }
  return { tone: "ok", text: background.lastFinishedAt ? `${railAgo(background.lastFinishedAt)}更新` : "还没更新过" };
};

// "消息到 今天 14:05 · 下次刷新 今天 14:30": how fresh the data is, without
// opening 设置. Shared with the 简报 status line (unix seconds; missing parts left out).
const dataFreshnessText = ({ newestAt, nextRunAt }) => [
  Number.isFinite(newestAt) && newestAt > 0 ? `消息到 ${briefWhen(newestAt)}` : null,
  Number.isFinite(nextRunAt) && nextRunAt > 0 ? `下次刷新 ${briefWhen(nextRunAt)}` : null,
].filter((part) => part !== null).join(" · ");

// One click from wherever it says refresh is off (rail, 简报).
const turnOnBackgroundRefresh = async () => {
  try {
    await api("/api/background", { method: "POST", body: JSON.stringify({ enabled: true }) });
  } catch (error) {
    notify(`没能打开后台刷新：${error.message}`, { isError: true });
    return;
  }
  loadRail();
  if (app.view === "brief") {
    await loadBriefing({ fresh: true }).catch(() => {});
    renderBriefView();
  }
};

// Refresh switched off by the user (setup itself is finished): say so and offer the switch.
const railRefreshOff = (background) => !background.enabled && !background.readinessProblem;

const railFreshnessLine = (background) => {
  const text = dataFreshnessText({ newestAt: background.newestMessageAt, nextRunAt: background.enabled && !background.readinessProblem ? background.nextRunAt : null });
  const isOff = railRefreshOff(background);
  if (text === "" && !isOff) {
    return null;
  }
  return el("p", { class: "rail-today" },
    text,
    isOff ? [text ? " · " : null, el("button", { class: "linklike desktop-action", type: "button", onclick: turnOnBackgroundRefresh }, "打开后台刷新")] : null);
};

const renderRailStatus = () => {
  const node = $("#rail-status");
  if (node === null) {
    return;
  }
  const data = railState.data;
  if (data === null) {
    setChildren(node, railState.error ? el("p", { class: "rail-status-line error" }, "状态读取失败") : null);
    return;
  }
  const line = railBackgroundLine(data);
  setChildren(node,
    el("button", {
      class: `rail-status-line ${line.tone}`,
      type: "button",
      // Unfinished setup is done in 简报's 「开始使用」, not in 设置.
      title: line.title ?? (data.background.readinessProblem ? "去简报页的「开始使用」把设置做完" : "后台刷新与通知设置"),
      onclick: () => openView(data.background.readinessProblem ? "brief" : "settings"),
    }, el("span", { class: "rail-dot" }), line.text),
    railFreshnessLine(data.background),
    el("p", { class: "rail-today" },
      `今天 ${briefNumber(data.today.messages)} 条消息 · ${briefNumber(data.today.pictures)} 张图`,
      data.today.aiPictures > 0 ? `（${briefNumber(data.today.aiPictures)} 张 AI）` : ""),
    data.expiringSoon > 0
      ? el("button", {
        class: "rail-expiring",
        type: "button",
        title: "这些 AI 图的原图还没存到电脑，腾讯过期后就找不回来",
        onclick: () => openView("backup"),
      }, `${briefNumber(data.expiringSoon)} 张 AI 原图快过期`)
      : null);
};

const renderRail = () => {
  renderRailGroups();
  renderRailStatus();
  renderRailVersion();
};

const loadRail = async () => {
  if (document.visibilityState !== "hidden") {
    try {
      const data = await api("/api/rail");
      // An older server (or a failed upgrade) answers without these; the rail
      // then stays quiet instead of throwing on every poll.
      if (!Array.isArray(data?.groups) || typeof data.background !== "object" || typeof data.today !== "object") {
        throw new Error("状态格式不对");
      }
      railState.data = data;
      railState.error = null;
    } catch (error) {
      railState.data = null;
      railState.error = error.message;
    }
    renderRail();
    autoCheckForUpdate();
  }
};

// Called once at boot; hidden tabs skip the poll (see loadRail).
const startRail = () => {
  loadRail();
  if (!railState.started) {
    railState.started = true;
    setInterval(loadRail, RAIL_POLL_MS);
  }
};

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    loadRail();
  }
});
