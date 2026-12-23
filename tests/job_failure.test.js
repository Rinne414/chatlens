"use strict";

// A failed job used to say only "进程退出码 1" while the real cause sat in the
// log. The message shown must name the cause and, for a wrong database key,
// what to do about it.

const assert = require("node:assert/strict");
const test = require("node:test");

const { describeJobFailure, isProgressLine, wasInterrupted } = require("../src/server/job_failure");

// The shape Node prints for an uncaught SqliteError, followed by runMain's line.
const WRONG_KEY_LOG = [
  "progress=export-start",
  "L:\\tool\\node_modules\\better-sqlite3-multiple-ciphers\\lib\\methods\\wrappers.js:9",
  "SqliteError: file is not a database",
  "    at Database.pragma (L:\\tool\\node_modules\\better-sqlite3-multiple-ciphers\\lib\\methods\\pragma.js:11:44)",
  "  code: 'SQLITE_NOTADB'",
  "Node.js v25.2.1",
  "导出消息失败（退出码 1）",
];

test("a database the saved key cannot open says the key is wrong and how to fix it", () => {
  const message = describeJobFailure(WRONG_KEY_LOG, 1);

  assert.match(message, /密钥/u);
  assert.match(message, /自动获取密钥/u);
  assert.doesNotMatch(message, /进程退出码/u);
});

test("an unknown failure shows the step that failed together with the error behind it", () => {
  const log = [
    "progress=export-start",
    "RangeError: Invalid time value",
    "    at exportRange (L:\\tool\\src\\pipeline\\backup_run.js:80:11)",
    "导出消息失败（退出码 1）",
  ];

  assert.equal(describeJobFailure(log, 1), "导出消息失败（退出码 1）：RangeError: Invalid time value");
});

test("a failure whose last line already is the error shows just that line", () => {
  assert.equal(describeJobFailure(["progress=copy-start", "找不到 nt_msg.db"], 1), "找不到 nt_msg.db");
});

test("progress markers and stack frames are never shown as the reason", () => {
  assert.equal(describeJobFailure(["progress=export-start", "    at main (x.js:1:1)"], 3), "进程退出码 3");
});

test("an empty log falls back to the exit code", () => {
  assert.equal(describeJobFailure([], 1), "进程退出码 1");
});

/* ---------- a job that was cut off is not a job that failed ---------- */

// 2026-12-21: Windows shut down in the middle of a refresh, and the next start
// said 「上次刷新出错：briefing map ok group=… messages=7」.
test("a line that reports progress is never shown as the reason", () => {
  const log = ["progress=ai-start", "briefing map ok group=1 messages=7"];

  assert.equal(describeJobFailure(log, 1), "进程退出码 1");
  assert.equal(describeJobFailure(["briefing reduce group=1 chunks=3 mode=mapreduce"], 1), "进程退出码 1");
  assert.equal(describeJobFailure(["briefing map ok group=1 messages=7 (detailed job)"], 1), "进程退出码 1");
});

test("a step that failed is still the reason when progress lines follow it", () => {
  const log = ["briefing map failed group=1: LLM request failed. StatusCode=500", "briefing map ok group=2 messages=9"];

  assert.match(describeJobFailure(log, 1), /StatusCode=500/u);
});

test("ended from outside (shutdown, closed session, terminated) counts as interrupted, a crash does not", () => {
  for (const ended of [{ code: 1073807364, signal: null }, { code: 3221225786, signal: null }, { code: null, signal: "SIGTERM" }, { code: null, signal: "SIGHUP" }]) {
    assert.equal(wasInterrupted(ended), true, JSON.stringify(ended));
  }
  for (const failed of [{ code: 1, signal: null }, { code: 0, signal: null }, { code: 134, signal: null }, { code: null, signal: "SIGKILL" }, { code: null, signal: "SIGSEGV" }]) {
    assert.equal(wasInterrupted(failed), false, JSON.stringify(failed));
  }
});

test("a progress line an older version saved as the error is recognised", () => {
  assert.equal(isProgressLine("briefing map ok group=996 messages=7"), true);
  assert.equal(isProgressLine("导出消息失败（退出码 1）"), false);
  assert.equal(isProgressLine(null), false);
});
