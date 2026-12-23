"use strict";

/* How closely each followed group is read (src/group_levels.js):
   细读 / 只看大事 / 只收图. The switch sits on every row of 关注的群 and in the
   group page's header; the side rail and the briefing list groups by it. */

const GROUP_LEVELS = [
  { id: "full", label: "细读", title: "每段都总结，话题、新东西和问答都进简报" },
  { id: "brief", label: "只看大事", title: "总结得省一些，简报里只放它的重要话题" },
  { id: "pictures", label: "只收图", title: "不用 AI 总结；消息和图片照收，有人 @你 照样提醒" },
];
const groupLevelInfo = (id) => GROUP_LEVELS.find((level) => level.id === id) ?? GROUP_LEVELS[0];
const groupLevelUi = { undo: null, busy: false };

const watchedEntry = (groupId) => (app.state?.watchlist ?? []).find((entry) => entry.groupId === String(groupId));

// levels: { groupId: level }. Every list that shows levels is drawn again.
const saveGroupLevels = async (levels) => {
  const result = await api("/api/watchlist", { method: "POST", body: JSON.stringify({ levels }) });
  app.state = { ...app.state, watchlist: result.watchlist };
  loadRail();
  if (app.view === "watchlist") {
    renderWatchlistView();
  } else if (app.view === "group") {
    renderGroupView();
  }
};

const groupLevelSwitch = (groupId, name) => {
  const entry = watchedEntry(groupId);
  if (entry === undefined) {
    return null;
  }
  const current = groupLevelInfo(entry.level).id;
  return el("div", { class: "level-switch", role: "radiogroup", "aria-label": `${name}：读多细` },
    GROUP_LEVELS.map((level) => el("button", {
      type: "button",
      class: level.id === current ? "on" : "",
      role: "radio",
      "aria-checked": String(level.id === current),
      title: level.title,
      onclick: () => {
        if (level.id !== current) {
          groupLevelUi.undo = null;
          saveGroupLevels({ [entry.groupId]: level.id }).catch(notifyError);
        }
      },
    }, level.label)));
};

/* ---------- 按我平时看的自动分 ---------- */

const levelsNow = () => Object.fromEntries((app.state?.watchlist ?? []).map((entry) => [entry.groupId, groupLevelInfo(entry.level).id]));

const levelCountsText = (levels) => GROUP_LEVELS
  .map((level) => [level.label, Object.values(levels).filter((id) => id === level.id).length])
  .filter(([, count]) => count > 0)
  .map(([label, count]) => `${label} ${count}`)
  .join(" · ");

const suggestGroupLevels = async () => {
  const before = levelsNow();
  groupLevelUi.busy = true;
  renderWatchlistView();
  try {
    const { levels } = await api("/api/watchlist/suggest-levels");
    await saveGroupLevels(levels);
    groupLevelUi.undo = before;
  } finally {
    groupLevelUi.busy = false;
    renderWatchlistView();
  }
};

const undoGroupLevels = async () => {
  const before = groupLevelUi.undo;
  groupLevelUi.undo = null;
  await saveGroupLevels(before);
};

// Above the followed groups: what the three words mean, once for the whole list.
const groupLevelBar = () => el("div", { class: "level-bar" },
  el("dl", { class: "level-legend" }, GROUP_LEVELS.map((level) => el("div", {}, el("dt", {}, level.label), el("dd", {}, level.title)))),
  el("div", { class: "row" },
    el("button", {
      class: "btn small",
      type: "button",
      disabled: groupLevelUi.busy,
      title: "最近 30 天你说过话、有人 @你 或回复你、或在这里看过聊天的群设为细读；大多是图的设为只收图；其余只看大事",
      onclick: () => suggestGroupLevels().catch(notifyError),
    }, groupLevelUi.busy ? "正在分…" : "按我平时看的自动分"),
    groupLevelUi.undo === null
      ? null
      : [el("span", { class: "kb-meta" }, `已分好：${levelCountsText(levelsNow())}`),
        el("button", { class: "btn small", type: "button", onclick: () => undoGroupLevels().catch(notifyError) }, "撤销")]));

/* ---------- lists in level order ---------- */

// [{ level, groups }] in the order 细读, 只看大事, 只收图; empty levels are left out.
const groupsByLevel = (groups) => GROUP_LEVELS
  .map((level) => ({ level, groups: groups.filter((group) => groupLevelInfo(group.level).id === level.id) }))
  .filter((part) => part.groups.length > 0);
