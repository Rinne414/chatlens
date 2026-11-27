"use strict";

// 设置 → 图片分类: downloading the picture classifier when the user asks,
// saying how far it is, and removing it again. The classifying itself runs in
// a process of its own (src/pipeline/picture_kind_run.js): right after the
// download, and then for a minute of every refresh.

const path = require("node:path");
const { spawn } = require("node:child_process");
const state = require("./toolkit_state");
const install = require("../picture_kind_install");
const kindStore = require("../picture_kind_store");
const platform = require("../platform");

// Long enough for a library of a hundred thousand pictures on a graphics
// card; what is left is done by the refreshes.
const FIRST_RUN_SECONDS = 20 * 60;

const storeDir = () => path.join(state.toolRoot, "store");

const job = { running: false, cancelled: false, doneBytes: 0, step: "", error: null, source: "official" };
const classifying = { child: null, last: null };

const startClassifying = () => {
  if (classifying.child !== null || !install.isInstalled(storeDir())) {
    return false;
  }
  const child = spawn(process.execPath, [path.join(state.toolRoot, "src", "pipeline", "picture_kind_run.js"), String(FIRST_RUN_SECONDS)], {
    cwd: state.toolRoot,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.on("close", () => {
    const line = stdout.split(/\r?\n/u).find((item) => item.startsWith("kindResult="));
    try {
      classifying.last = line === undefined ? { failed: true } : JSON.parse(line.slice("kindResult=".length));
    } catch {
      classifying.last = { failed: true };
    }
    classifying.child = null;
  });
  child.on("error", () => {
    classifying.last = { failed: true };
    classifying.child = null;
  });
  classifying.child = child;
  return true;
};

const status = () => {
  const dir = storeDir();
  const installed = install.isInstalled(dir);
  return {
    supported: install.isSupported(),
    installed,
    downloadBytes: install.TOTAL_BYTES,
    diskBytes: installed ? install.sizeOnDisk(install.installDir(dir)) : 0,
    sources: Object.entries(install.SOURCES).map(([id, source]) => ({ id, label: source.label })),
    job: { running: job.running, doneBytes: job.doneBytes, totalBytes: install.TOTAL_BYTES, step: job.step, error: job.error, source: job.source },
    classifying: classifying.child !== null,
    // What the last run on its own said: { classified, device, ... } or { failed }.
    lastRun: classifying.last,
    counts: kindStore.counts(state.getStore()),
  };
};

const start = (body) => {
  const source = String(body?.source ?? "official");
  if (install.SOURCES[source] === undefined) {
    return { error: "下载来源不对" };
  }
  if (job.running) {
    return status();
  }
  if (classifying.child !== null) {
    return { error: "正在给图片分类，等它停下再重新下载。" };
  }
  Object.assign(job, { running: true, cancelled: false, doneBytes: 0, step: "runtime", error: null, source });
  install.install(storeDir(), {
    source,
    onProgress: ({ doneBytes, step }) => {
      job.doneBytes = doneBytes;
      job.step = step;
    },
    isCancelled: () => job.cancelled,
  }).then(() => {
    job.running = false;
    startClassifying();
  }).catch((error) => {
    job.running = false;
    job.error = job.cancelled ? null : error.message;
    if (!job.cancelled) {
      console.error(`picture classifier download failed: ${error.message}`);
    }
  });
  return status();
};

const cancel = () => {
  if (job.running) {
    job.cancelled = true;
  }
  return status();
};

const stopClassifying = () => {
  if (classifying.child !== null) {
    platform.killTree(classifying.child.pid);
  }
};

// The downloaded files go; what was already classified stays (it is still
// true, and a later download carries on from there).
const remove = () => {
  if (job.running) {
    return { error: "正在下载，先取消。" };
  }
  stopClassifying();
  try {
    install.remove(storeDir());
  } catch {
    // The classifying process still holds the files for a moment after it is
    // told to stop.
    return { error: "文件还在被占用，过几秒再试一次。" };
  }
  return status();
};

module.exports = { status, start, cancel, remove, stopClassifying, startClassifying };
