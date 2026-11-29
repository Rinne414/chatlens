"use strict";

/* ---------- 群: 补回来 ----------
   On a stretch QQ never received (group_time.js), one button makes the
   running QQ download it: the server opens that group in a QQ window parked
   off screen and scrolls it upward (src/server/qq_fill_ops.js). It uses no
   real mouse or keyboard, and 停 ends it at once. The controls of every gap
   row are redrawn in place while it runs; the page itself is not. */

const FILL_POLL_MS = 1500;
// After QQ has downloaded a stretch, the next refresh brings it in: look
// again this often until the gap is gone from the page.
const FILL_RELOAD_MS = 60 * 1000;
const FILL_RELOAD_TRIES = 25;
const FILL_BUTTON_TITLE = "在屏幕外打开这个群往上翻，让 QQ 把这段下载回来。不动你的鼠标和键盘，随时能停；QQ 里这个群的未读数会清掉。";

const groupFill = { status: null, error: "", putAway: null, pollTimer: null, reloadTimer: null, reloadsLeft: 0 };

const fillJob = () => groupFill.status?.job ?? null;
const fillJobHere = () => (fillJob()?.groupId === app.groupPage.groupId ? fillJob() : null);
const fillRunning = () => fillJob()?.status === "running";

const FILL_ENDINGS = {
  done: (job) => `QQ 已下载到 ${job.oldestLabel}，下次刷新（15 分钟内）收进来`,
  stopped: (job) => (job.oldestLabel ? `已停在 ${job.oldestLabel}，下载到的下次刷新收进来` : "已停"),
  timeout: (job) => `补了 40 分钟先停下，到了 ${job.oldestLabel}`,
  stalled: (job) => `QQ 拿不到更早的了，停在 ${job.oldestLabel}`,
  "unknown-date": (job) => `读不懂 QQ 显示的时间「${job.oldestLabel}」，先停下`,
  "qq-not-running": () => "QQ 没开，开着才能补",
  "no-main-window": () => "没找到 QQ 的主窗口：它收在托盘里的话，点一下托盘里的 QQ 图标再试",
  "group-not-found": () => "在 QQ 的会话列表里没找到这个群",
  "chat-open": () => "QQ 里有聊天窗口开着，补的时候会动到它，所以没开始。关掉聊天窗口再试",
};
const FILL_RETRY_AFTER = new Set(["stopped", "timeout", "no-main-window", "chat-open", "qq-not-running", "could-not-open", "window-closed", "failed"]);

const fillEnding = (job) => (FILL_ENDINGS[job.status] ?? (() => "QQ 没有按预期打开这个群，没补成"))(job);

const stopFillTimers = () => {
  clearTimeout(groupFill.pollTimer);
  clearTimeout(groupFill.reloadTimer);
  groupFill.pollTimer = null;
  groupFill.reloadTimer = null;
};

// Until the refresh has brought the downloaded messages in and the gap rows
// are gone, or it has been tried long enough.
const scheduleFillReload = () => {
  clearTimeout(groupFill.reloadTimer);
  if (groupFill.reloadsLeft <= 0 || app.view !== "group") {
    return;
  }
  groupFill.reloadTimer = setTimeout(async () => {
    groupFill.reloadsLeft -= 1;
    await loadGroupPage(app.groupPage.groupId);
    if ((app.groupPage.data?.gaps ?? []).length > 0) {
      scheduleFillReload();
    }
  }, FILL_RELOAD_MS);
};

const loadFillStatus = async () => {
  const wasRunning = fillRunning();
  try {
    groupFill.status = await api("/api/qq-fill");
  } catch {
    groupFill.status = null;
  }
  redrawFillControls();
  clearTimeout(groupFill.pollTimer);
  if (fillRunning()) {
    groupFill.pollTimer = setTimeout(loadFillStatus, FILL_POLL_MS);
  } else if (wasRunning && fillJobHere() !== null) {
    groupFill.reloadsLeft = FILL_RELOAD_TRIES;
    scheduleFillReload();
  }
};

const startFill = async (fromAt) => {
  groupFill.error = "";
  try {
    groupFill.status = await api("/api/qq-fill/start", { method: "POST", body: JSON.stringify({ groupId: app.groupPage.groupId, fromAt }) });
  } catch (error) {
    groupFill.error = error.message;
  }
  redrawFillControls();
  clearTimeout(groupFill.pollTimer);
  groupFill.pollTimer = setTimeout(loadFillStatus, FILL_POLL_MS);
};

const stopFill = async () => {
  try {
    groupFill.status = await api("/api/qq-fill/stop", { method: "POST", body: "{}" });
  } catch (error) {
    groupFill.error = error.message;
  }
  redrawFillControls();
};

const fillButton = (fromAt, label, disabledWhy = "") => el("button", {
  class: "btn small gp-gap-fill-btn",
  type: "button",
  disabled: disabledWhy !== "",
  title: disabledWhy || FILL_BUTTON_TITLE,
  onclick: () => startFill(fromAt),
}, label);

// How a run ended stays until the reader puts it away or starts another.
const fillPutAway = () => el("button", {
  class: "kb-facet-more gp-gap-fill-x",
  type: "button",
  title: "知道了",
  "aria-label": "知道了",
  onclick: () => {
    groupFill.error = "";
    groupFill.putAway = fillJob()?.finishedAt ?? null;
    redrawFillControls();
  },
}, "×");

// The section's one control, beside how much is missing.
const fillParts = (fromAt) => {
  const status = groupFill.status;
  if (status === null || !status.supported) {
    return [];
  }
  const job = fillJobHere();
  if (job?.status === "running") {
    // One run covers every stretch of the group newer than its target.
    return fromAt >= job.targetAt
      ? [
        el("span", { class: "gp-gap-fill-now" }, job.oldestLabel ? `正在让 QQ 下载，已到 ${job.oldestLabel}` : "正在 QQ 里打开这个群…"),
        el("button", { class: "btn small gp-gap-fill-btn", type: "button", onclick: stopFill }, "停"),
      ]
      : [fillButton(fromAt, "补回来", "这个群正在补更近的一段，等它好了再点")];
  }
  if (fillRunning()) {
    return [fillButton(fromAt, "补回来", "正在补另一个群，等它好了再点")];
  }
  if (groupFill.error !== "") {
    return [el("span", { class: "gp-gap-fill-now" }, groupFill.error), fillButton(fromAt, "再试"), fillPutAway()];
  }
  if (job !== null && job.finishedAt !== groupFill.putAway) {
    return [
      el("span", { class: "gp-gap-fill-now" }, fillEnding(job)),
      FILL_RETRY_AFTER.has(job.status) ? fillButton(fromAt, job.status === "stopped" || job.status === "timeout" ? "接着补" : "再试") : null,
      fillPutAway(),
    ];
  }
  if (status.qqRunning === false) {
    return [el("span", { class: "gp-gap-fill-now" }, "QQ 没开，开着才能补")];
  }
  return [fillButton(fromAt, "补回来")];
};

const fillControls = (fromAt) => el("span", { class: "gp-gap-fill", dataset: { from: String(fromAt) } }, fillParts(fromAt));

const redrawFillControls = () => {
  for (const node of document.querySelectorAll(".gp-gap-fill")) {
    setChildren(node, fillParts(Number(node.dataset.from)));
  }
};
