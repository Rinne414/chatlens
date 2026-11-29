"use strict";

// Stretches of a group's chat that QQ never stored on this computer.
//
// QQ only receives messages while it is running. After it was closed (or the
// computer was off) it downloads the newest messages of each group and leaves
// the rest on the server until the user scrolls up in that group. The store
// can only hold what QQ holds, so such a stretch looked like a quiet group:
// measured on 2026-11-29, one group had 35 of about 3,200 messages between
// 11-28 02:00 and 11-29 12:53, and the page showed two topics for that day.
//
// Every message of a group carries a running number (msg_seq), so a jump in
// the numbers of two neighbouring stored messages says how many are missing.
// Messages the store never keeps (system tips, recalls) use numbers too, so
// small jumps are normal and only a jump of MIN_MISSING or more counts.

const MIN_MISSING = 30;
// A few lone messages inside a missing stretch (QQ fetches the ones somebody
// quoted) do not end it: fewer than this many in a row belong to the gap.
const SOLID_RUN = 8;
// Read this much around the asked range, so a stretch that starts before it
// or ends after it is still measured from its real ends.
const MARGIN_SECONDS = 3 * 86400;

const numbered = (db, groupId, fromUnix, toUnix) => db.prepare(`
  SELECT sent_at AS sentAt, CAST(msg_seq AS INTEGER) AS seq FROM messages
  WHERE group_id = ? AND sent_at >= ? AND sent_at < ? AND msg_seq <> ''
  ORDER BY seq, sent_at
`).all(groupId, fromUnix, toUnix);

// Rows stored before message numbers were kept: a jump across one of them
// proves nothing.
const unnumberedTimes = (db, groupId, fromUnix, toUnix) => db.prepare(`
  SELECT sent_at AS sentAt FROM messages
  WHERE group_id = ? AND sent_at >= ? AND sent_at < ? AND msg_seq = ''
  ORDER BY sent_at
`).all(groupId, fromUnix, toUnix).map((row) => row.sentAt);

const splitRuns = (rows) => {
  const runs = [];
  for (const row of rows) {
    const run = runs.at(-1);
    if (run === undefined || row.seq - run.at(-1).seq - 1 >= MIN_MISSING) {
      runs.push([row]);
    } else {
      run.push(row);
    }
  }
  return runs;
};

const anyBetween = (sortedTimes, fromAt, toAt) => sortedTimes.some((time) => time > fromAt && time < toAt);

// Gaps between solid runs; lone messages between two solid runs are counted
// as stored inside the gap. A gap still open at the end of the data (lone
// messages after the last solid run) ends at the last of them.
const gapsOfRuns = (runs) => {
  const gaps = [];
  let last = null;
  let strays = [];
  const close = (next) => {
    const end = next ?? strays.at(-1);
    if (last !== null && end !== undefined) {
      const missing = end.seq - last.seq - 1 - (next === null ? strays.length - 1 : strays.length);
      if (missing >= MIN_MISSING) {
        gaps.push({ fromAt: last.sentAt, toAt: end.sentAt, missing, stored: strays.length, open: next === null });
      }
    }
  };
  runs.forEach((run, index) => {
    if (run.length < SOLID_RUN && index > 0) {
      strays = [...strays, ...run];
      return;
    }
    close(run[0]);
    last = run.at(-1);
    strays = [];
  });
  if (strays.length > 0) {
    close(null);
  }
  return gaps;
};

// [{ fromAt, toAt, missing, stored, open }] oldest first: the stretches that
// touch [fromUnix, toUnix). `missing` is a count of message numbers, so it
// includes the few a store never keeps: the page says "约".
const messageGaps = (db, groupId, { fromUnix, toUnix }) => {
  const from = fromUnix - MARGIN_SECONDS;
  const to = toUnix + MARGIN_SECONDS;
  const unnumbered = unnumberedTimes(db, groupId, from, to);
  return gapsOfRuns(splitRuns(numbered(db, groupId, from, to)))
    .filter((gap) => gap.toAt > fromUnix && gap.fromAt < toUnix)
    .filter((gap) => !anyBetween(unnumbered, gap.fromAt, gap.toAt))
    .sort((left, right) => left.fromAt - right.fromAt);
};

module.exports = { messageGaps, MIN_MISSING, SOLID_RUN };
