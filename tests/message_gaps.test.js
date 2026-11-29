"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const { messageGaps } = require("../src/message_gaps");

const START = Date.UTC(2026, 10, 27, 10, 0, 0) / 1000;
const HOUR = 3600;
const RANGE = { fromUnix: START - HOUR, toUnix: START + 100 * HOUR };

const withStore = (work) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gaps-"));
  const db = messageStore.openStore(path.join(dir, "messages.db"));
  try {
    work(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

// `count` messages one minute apart, numbered from `seq` on.
const addRun = (db, { seq, at, count, group = "12345", numbered = true }) => {
  const insert = db.prepare("INSERT INTO messages (group_id, row_id, sent_at, speaker, text, msg_seq) VALUES (?, ?, ?, 'A', 'x', ?)");
  for (let index = 0; index < count; index += 1) {
    insert.run(group, `${group}-${seq + index}-${at}`, at + index * 60, numbered ? String(seq + index) : "");
  }
};

test("a chat stored without breaks has no gaps", () => {
  withStore((db) => {
    addRun(db, { seq: 100, at: START, count: 50 });
    // System tips and recalls use numbers the store never keeps.
    addRun(db, { seq: 155, at: START + HOUR, count: 50 });
    assert.deepEqual(messageGaps(db, "12345", RANGE), []);
  });
});

test("a jump in message numbers is a gap from the last stored message to the next", () => {
  withStore((db) => {
    addRun(db, { seq: 100, at: START, count: 20 });
    addRun(db, { seq: 1120, at: START + 30 * HOUR, count: 20 });
    assert.deepEqual(messageGaps(db, "12345", RANGE), [
      { fromAt: START + 19 * 60, toAt: START + 30 * HOUR, missing: 1000, stored: 0, open: false },
    ]);
  });
});

test("lone messages inside a gap stay part of it and are not counted as missing", () => {
  withStore((db) => {
    addRun(db, { seq: 100, at: START, count: 20 });
    addRun(db, { seq: 500, at: START + 5 * HOUR, count: 2 });
    addRun(db, { seq: 900, at: START + 9 * HOUR, count: 1 });
    addRun(db, { seq: 1120, at: START + 30 * HOUR, count: 20 });
    const gaps = messageGaps(db, "12345", RANGE);
    assert.equal(gaps.length, 1);
    assert.deepEqual(gaps[0], { fromAt: START + 19 * 60, toAt: START + 30 * HOUR, missing: 997, stored: 3, open: false });
  });
});

test("lone messages after the last full stretch mean the gap is still open", () => {
  withStore((db) => {
    addRun(db, { seq: 100, at: START, count: 20 });
    addRun(db, { seq: 500, at: START + 5 * HOUR, count: 1 });
    const gaps = messageGaps(db, "12345", RANGE);
    assert.deepEqual(gaps, [{ fromAt: START + 19 * 60, toAt: START + 5 * HOUR, missing: 380, stored: 1, open: true }]);
  });
});

test("only gaps touching the asked range come back, measured from their real ends", () => {
  withStore((db) => {
    addRun(db, { seq: 100, at: START, count: 20 });
    addRun(db, { seq: 1120, at: START + 30 * HOUR, count: 20 });
    const inside = messageGaps(db, "12345", { fromUnix: START + 10 * HOUR, toUnix: START + 12 * HOUR });
    assert.equal(inside.length, 1);
    assert.equal(inside[0].fromAt, START + 19 * 60);
    assert.equal(inside[0].toAt, START + 30 * HOUR);
    assert.deepEqual(messageGaps(db, "12345", { fromUnix: START + 31 * HOUR, toUnix: START + 40 * HOUR }), []);
  });
});

test("a jump across messages stored without a number proves nothing", () => {
  withStore((db) => {
    addRun(db, { seq: 100, at: START, count: 20 });
    addRun(db, { seq: 0, at: START + 2 * HOUR, count: 30, numbered: false });
    addRun(db, { seq: 1120, at: START + 30 * HOUR, count: 20 });
    assert.deepEqual(messageGaps(db, "12345", RANGE), []);
  });
});

test("another group's messages do not hide or make a gap", () => {
  withStore((db) => {
    addRun(db, { seq: 100, at: START, count: 20 });
    addRun(db, { seq: 1120, at: START + 30 * HOUR, count: 20 });
    addRun(db, { seq: 120, at: START + HOUR, count: 900, group: "67890" });
    assert.equal(messageGaps(db, "12345", RANGE).length, 1);
    assert.deepEqual(messageGaps(db, "67890", RANGE), []);
  });
});
