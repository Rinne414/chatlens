"use strict";

// 「按我平时看的自动分」: a level for every followed group from what the user did
// in it lately, so 40 groups need not be set one by one.
//
//   细读      they wrote there, somebody @ed or answered them, or they read the
//             chat here
//   只收图    not that, and most of what comes in is pictures
//   只看大事  the rest

const messageStore = require("./message_store");

const DAYS = 30;
const DAY = 86400;
const MOSTLY_PICTURES = 0.7;

const countsOf = (db, groupId, fromUnix) => db.prepare(`
  SELECT COUNT(*) AS total, TOTAL(is_media) AS media, TOTAL(is_self) AS mine
  FROM messages WHERE group_id = ? AND sent_at >= ?
`).get(String(groupId), fromUnix);

const readHere = (db, groupId, fromUnix) =>
  db.prepare("SELECT 1 FROM read_marks WHERE group_id = ? AND updated_at >= ?").get(String(groupId), fromUnix) !== undefined;

const suggestLevels = (db, { groupIds, identity, nowUnix }) => {
  const fromUnix = nowUnix - DAYS * DAY;
  const calledIn = new Set(messageStore.getMentions(db, { fromUnix, toUnix: nowUnix + 60, identity })
    .filter((item) => item.kind === "at" || item.kind === "reply")
    .map((item) => String(item.groupId)));
  return Object.fromEntries(groupIds.map((groupId) => {
    const counts = countsOf(db, groupId, fromUnix);
    if (counts.mine > 0 || calledIn.has(String(groupId)) || readHere(db, groupId, fromUnix)) {
      return [groupId, "full"];
    }
    return [groupId, counts.total > 0 && counts.media / counts.total >= MOSTLY_PICTURES ? "pictures" : "brief"];
  }));
};

module.exports = { suggestLevels, DAYS };
