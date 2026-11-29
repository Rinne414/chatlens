"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { parseStamp, parseHelperLine, widenRange, extraReadRange, daysOfRange } = require("../src/qq_fill");

// Sunday 2026-11-29 18:00 local time.
const NOW = new Date(2026, 10, 29, 18, 0, 0);
const local = (...parts) => Math.floor(new Date(...parts).getTime() / 1000);

test("a bare clock is today", () => {
  assert.equal(parseStamp("17:46", NOW), local(2026, 10, 29, 17, 46));
  assert.equal(parseStamp("0:05", NOW), local(2026, 10, 29, 0, 5));
});

test("昨天 and 前天 are counted back from today", () => {
  assert.equal(parseStamp("昨天 16:48", NOW), local(2026, 10, 28, 16, 48));
  assert.equal(parseStamp("前天 09:00", NOW), local(2026, 10, 27, 9, 0));
});

test("a weekday is the latest such day before today", () => {
  assert.equal(parseStamp("星期五 22:52", NOW), local(2026, 10, 27, 22, 52));
  assert.equal(parseStamp("周一 08:00", NOW), local(2026, 10, 23, 8, 0));
  // Today is a Sunday: 星期日 means a week ago, QQ would say a bare clock for today.
  assert.equal(parseStamp("星期日 10:00", NOW), local(2026, 10, 22, 10, 0));
});

test("full and short dates", () => {
  assert.equal(parseStamp("2026/11/20 21:15", NOW), local(2026, 10, 20, 21, 15));
  assert.equal(parseStamp("2026-11-20 21:15:09", NOW), local(2026, 10, 20, 21, 15));
  assert.equal(parseStamp("2025年12月31日 23:59", NOW), local(2025, 11, 31, 23, 59));
  assert.equal(parseStamp("11-20 21:15", NOW), local(2026, 10, 20, 21, 15));
  assert.equal(parseStamp("11月20日 21:15", NOW), local(2026, 10, 20, 21, 15));
  // A month and day later than today is last year's.
  assert.equal(parseStamp("12-25 08:00", NOW), local(2025, 11, 25, 8, 0));
});

test("what cannot be read is null, never a guess", () => {
  for (const label of ["", "刚刚", "以下是新消息", "25:00", "昨天", "上午好 12:99"]) {
    assert.equal(parseStamp(label, NOW), null, label);
  }
});

test("helper lines", () => {
  assert.deepEqual(parseHelperLine('progress={"oldest":"昨天 16:48","step":120}'), { kind: "progress", data: { oldest: "昨天 16:48", step: 120 } });
  assert.deepEqual(parseHelperLine('result={"status":"stopped"}\r'), { kind: "result", data: { status: "stopped" } });
  assert.equal(parseHelperLine("WARNING: something"), null);
  assert.equal(parseHelperLine("progress={broken"), null);
});

test("the range to read again only grows", () => {
  assert.deepEqual(widenRange(null, { fromUnix: 500, toUnix: 900 }), { fromUnix: 500, toUnix: 900 });
  assert.deepEqual(widenRange({ fromUnix: 600, toUnix: 800 }, { fromUnix: 500, toUnix: 900 }), { fromUnix: 500, toUnix: 900 });
  assert.deepEqual(widenRange({ fromUnix: 100, toUnix: 950 }, { fromUnix: 500, toUnix: 900 }), { fromUnix: 100, toUnix: 950 });
  assert.deepEqual(widenRange({ broken: true }, { fromUnix: 500, toUnix: 900 }), { fromUnix: 500, toUnix: 900 });
});

test("only the part older than the regular re-read needs an export of its own", () => {
  const lateFrom = 1000000;
  assert.equal(extraReadRange(null, lateFrom), null);
  assert.equal(extraReadRange({ fromUnix: lateFrom + 5, toUnix: lateFrom + 900 }, lateFrom), null);
  assert.deepEqual(extraReadRange({ fromUnix: lateFrom - 5000, toUnix: lateFrom + 900 }, lateFrom), { fromUnix: lateFrom - 5000 - 86400, toUnix: lateFrom });
});

test("the Beijing days a downloaded range touches, newest first", () => {
  const at = (day, hour) => Date.UTC(2026, 10, day, hour - 8) / 1000;
  assert.deepEqual(daysOfRange({ fromUnix: at(28, 2), toUnix: at(29, 13) }), ["2026-11-29", "2026-11-28"]);
  assert.deepEqual(daysOfRange({ fromUnix: at(28, 23), toUnix: at(29, 1) }), ["2026-11-29", "2026-11-28"]);
  assert.deepEqual(daysOfRange({ fromUnix: at(28, 9), toUnix: at(28, 9) }), ["2026-11-28"]);
  assert.deepEqual(daysOfRange(null), []);
  assert.deepEqual(daysOfRange({ fromUnix: 5, toUnix: 1 }), []);
  assert.equal(daysOfRange({ fromUnix: at(1, 0), toUnix: at(29, 13) }).length, 14);
});
