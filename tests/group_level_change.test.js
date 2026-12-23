"use strict";

// Setting the level of followed groups, and 「按我平时看的自动分」.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const { suggestLevels } = require("../src/group_level_suggest");
const { changedWatchlist, watchlistToSave } = require("../src/server/toolkit_state");

const NOW = 1_800_000_000;
const DAY = 86400;
const ME = "900";
const FOLLOWED = [{ groupId: "1", name: "一", level: "full" }, { groupId: "2", name: "二", level: "brief" }];

test("a level is changed for followed groups only, and 细读 is not written down", () => {
  const changed = changedWatchlist(FOLLOWED, { levels: { 1: "pictures", 2: "full", 99: "brief" } }, new Map());
  assert.deepEqual(changed.map((entry) => [entry.groupId, entry.level]), [["1", "pictures"], ["2", "full"]]);
  assert.deepEqual(watchlistToSave(changed), [{ groupId: "1", name: "一", level: "pictures" }, { groupId: "2", name: "二" }]);
});

test("adding or removing a group keeps the others' levels, and a new one is read in full", () => {
  const added = changedWatchlist(FOLLOWED, { add: ["3"], remove: ["1"] }, new Map([["3", "三"]]));
  assert.deepEqual(added, [{ groupId: "2", name: "二", level: "brief" }, { groupId: "3", name: "三", level: "full" }]);
});

test("an unknown level or a bad group number is refused", () => {
  assert.throws(() => changedWatchlist(FOLLOWED, { levels: { 1: "loud" } }, new Map()), /Invalid level/u);
  assert.throws(() => changedWatchlist(FOLLOWED, { add: ["abc"] }, new Map()), /Invalid group id/u);
});

const openDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatlens-suggest-"));
  const db = messageStore.openStore(path.join(dir, "messages.db"));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
};

let row = 1;
const say = (groupId, sentAt, extra = {}) => {
  row += 1;
  return { groupId, rowId: String(row), msgSeq: String(row), sentAt, senderUin: "222", senderName: "Alice", text: "你好", isSelf: false, atUins: [], atAll: false, replyTo: null, ...extra };
};
const picture = (groupId, sentAt) => {
  row += 1;
  return { groupId, rowId: String(row), msgSeq: String(row), sentAt, senderUin: "222", senderName: "Alice", isSelf: false, imageCount: 1, imageNames: [`${row}.jpg`] };
};

test("levels follow what the user did in each group during the last 30 days", (t) => {
  const db = openDb(t);
  const recent = NOW - DAY;
  const messages = [
    say("1", recent, { senderUin: ME, senderName: "我", isSelf: true }),
    say("2", recent, { atUins: [ME] }),
    say("3", recent),
    say("4", recent),
    say("5", recent),
    say("6", NOW - 60 * DAY, { senderUin: ME, senderName: "我", isSelf: true }), say("6", recent),
  ];
  const mediaMessages = Array.from({ length: 9 }, (_, index) => picture("5", recent + index));
  messageStore.ingestExport(db, { groupIds: ["1", "2", "3", "4", "5", "6"], groupNames: {}, startUnix: NOW - 61 * DAY, endUnix: NOW, coveredFromUnix: NOW - 61 * DAY, messages, mediaMessages }, "run");
  db.prepare("INSERT INTO read_marks (group_id, sent_at, row_id, updated_at) VALUES ('4', ?, '1', ?)").run(recent, recent);

  const levels = suggestLevels(db, { groupIds: ["1", "2", "3", "4", "5", "6", "7"], identity: { uins: [ME], names: [] }, nowUnix: NOW });
  assert.deepEqual(levels, {
    1: "full", // wrote there
    2: "full", // was @ed
    3: "brief",
    4: "full", // read here
    5: "pictures", // 9 of 10 are pictures
    6: "brief", // wrote there two months ago
    7: "brief", // nothing came in at all
  });
});
