"use strict";

// HTTP side of 补回来: makes the running QQ download a stretch it never
// received (src/message_gaps.js) by scrolling that group's chat upward in a
// window parked off screen (scripts/qq_fill.ps1). The helper uses no real
// mouse or keyboard and never takes the focus; the user can stop it at any
// moment. One group at a time. QQ is never started from here.

const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const state = require("./toolkit_state");
const background = require("./background");
const platform = require("../platform");
const briefingStore = require("../briefing_store");
const { parseStamp, parseHelperLine, widenRange, FILL_RANGE_KEY } = require("../qq_fill");

const MAX_SECONDS = 40 * 60;
// Scroll a little past the gap's start: QQ downloads in pages.
const PAST_TARGET_SECONDS = 120;
const UNREADABLE_LABELS_ALLOWED = 3;
const QQ_CHECK_CACHE_MS = 20 * 1000;
const STDERR_TAIL_CHARS = 300;

const helperScript = () => path.join(state.toolRoot, "scripts", "qq_fill.ps1");
const workDir = () => path.join(state.toolRoot, "store", "tmp");

let job = null;
let child = null;
let qqCheck = { at: 0, running: null };

const publicJob = () => (job === null ? null : {
  groupId: job.groupId,
  targetAt: job.targetAt,
  status: job.status,
  oldestLabel: job.oldestLabel,
  oldestAt: job.oldestAt,
  startedAt: job.startedAt,
  finishedAt: job.finishedAt,
  error: job.error,
});

// Whether a QQ process exists (never starts one).
const isQqRunning = () => new Promise((resolve) => {
  if (!platform.isWindows) {
    resolve(null);
    return;
  }
  if (Date.now() - qqCheck.at < QQ_CHECK_CACHE_MS) {
    resolve(qqCheck.running);
    return;
  }
  execFile("tasklist", ["/FI", "IMAGENAME eq QQ.exe", "/FO", "CSV", "/NH"], { windowsHide: true }, (error, stdout) => {
    qqCheck = { at: Date.now(), running: error ? null : /"QQ\.exe"/iu.test(stdout) };
    resolve(qqCheck.running);
  });
});

const getStatus = async () => ({ supported: platform.isWindows, qqRunning: await isQqRunning(), job: publicJob() });

const requestStop = (reason) => {
  if (job === null || job.status !== "running") {
    return;
  }
  job.stopReason = job.stopReason ?? reason;
  fs.writeFileSync(job.stopFile, reason);
};

const onProgress = (data) => {
  job.oldestLabel = String(data.oldest ?? "");
  const at = parseStamp(job.oldestLabel);
  if (at === null) {
    job.unreadable += job.oldestLabel === "" ? 0 : 1;
    if (job.unreadable >= UNREADABLE_LABELS_ALLOWED) {
      requestStop("unknown-date");
    }
    return;
  }
  job.unreadable = 0;
  job.oldestAt = at;
  if (at <= job.targetAt - PAST_TARGET_SECONDS) {
    requestStop("reached");
  }
};

// What QQ downloaded has to be read by the next refresh, old times included.
const rememberRange = () => {
  if (job.oldestAt === null) {
    return;
  }
  const db = briefingStore.ensureBriefingSchema(state.getStore());
  const range = widenRange(briefingStore.getState(db, FILL_RANGE_KEY, null), { fromUnix: Math.min(job.oldestAt, job.targetAt), toUnix: Math.floor(Date.now() / 1000) });
  briefingStore.setState(db, FILL_RANGE_KEY, range);
};

const finish = (helperStatus, stderrText) => {
  const reasons = { reached: "done", user: "stopped", "unknown-date": "unknown-date" };
  job.status = helperStatus === "stopped" ? reasons[job.stopReason] ?? "stopped" : helperStatus ?? "failed";
  job.finishedAt = new Date().toISOString();
  job.error = job.status === "failed" ? stderrText.trim().slice(-STDERR_TAIL_CHARS) : null;
  fs.rmSync(job.stopFile, { force: true });
  fs.rmSync(job.jobFile, { force: true });
  if (job.scrolled) {
    rememberRange();
    // Bring it in now when nothing else is using the QQ database copy;
    // otherwise the refresh already under way or due picks it up.
    background.runNow({ force: false });
  }
};

const start = ({ groupId, fromAt }) => {
  const id = String(groupId ?? "");
  const targetAt = Number(fromAt);
  if (!/^\d{5,}$/u.test(id) || !Number.isFinite(targetAt) || targetAt <= 0) {
    throw new Error("群号或时间无效。");
  }
  if (!platform.isWindows) {
    throw new Error("补回来目前只支持 Windows。");
  }
  if (job !== null && job.status === "running") {
    throw new Error("正在补另一段，等它好了或先停掉。");
  }
  const groupName = state.getStore().prepare("SELECT name FROM group_names WHERE group_id = ?").get(id)?.name ?? "";
  if (groupName === "") {
    throw new Error("不知道这个群在 QQ 里叫什么，先刷新一次群列表。");
  }
  fs.mkdirSync(workDir(), { recursive: true });
  const stamp = Date.now();
  job = {
    groupId: id,
    targetAt,
    status: "running",
    oldestLabel: "",
    oldestAt: null,
    unreadable: 0,
    scrolled: false,
    stopReason: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    jobFile: path.join(workDir(), `qq-fill-${stamp}.json`),
    stopFile: path.join(workDir(), `qq-fill-${stamp}.stop`),
  };
  fs.writeFileSync(job.jobFile, JSON.stringify({ groupName, stopFile: job.stopFile, maxSeconds: MAX_SECONDS }));
  child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helperScript(), "-JobFile", job.jobFile], {
    windowsHide: true,
    env: platform.windowsPowershellEnv(),
  });
  let pending = "";
  let stderrText = "";
  let helperStatus = null;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (text) => {
    const lines = (pending + text).split(/\r?\n/u);
    pending = lines.pop();
    for (const line of lines) {
      const parsed = parseHelperLine(line);
      if (parsed?.kind === "progress") {
        job.scrolled = true;
        onProgress(parsed.data);
      } else if (parsed?.kind === "result") {
        helperStatus = String(parsed.data.status ?? "");
      }
    }
  });
  child.stderr.on("data", (text) => {
    stderrText += text;
  });
  child.on("error", (error) => {
    stderrText += error.message;
  });
  child.on("close", () => {
    child = null;
    finish(helperStatus, stderrText);
  });
  return getStatus();
};

const stop = () => {
  requestStop("user");
  return getStatus();
};

// The console is closing: the helper closes the chat window it opened.
const shutdown = () => {
  requestStop("user");
};

module.exports = { getStatus, start, stop, shutdown };
