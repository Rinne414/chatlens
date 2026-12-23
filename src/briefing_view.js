"use strict";

// Assembles the home-page briefing from what the background refresh already
// prepared: per-group briefs, "跟我有关" mentions, cross-group highlights and
// the images people asked about. Pure reads — nothing here calls the LLM.

const { goodPictures } = require("./good_pictures");
const messageStore = require("./message_store");
const briefingStore = require("./briefing_store");
const { failedChunkReasons } = require("./briefing_engine");
const { wordHits } = require("./watch_words");
const { DEFAULT_LEVEL, isShownTopic, levelMap } = require("./group_levels");

// Everything in the window is returned; the page shows a short preview of
// each section and expands to the rest on request.
const IMPORTANCE_RANK = { high: 3, medium: 2, low: 1 };

const groupActivity = (db, fromUnix, toUnix) =>
  db.prepare(`
    SELECT m.group_id AS groupId, COALESCE(n.name, '') AS name,
           SUM(CASE WHEN m.is_media = 0 THEN 1 ELSE 0 END) AS textMessages,
           SUM(CASE WHEN m.is_media = 1 THEN 1 ELSE 0 END) AS mediaMessages,
           COUNT(DISTINCT m.speaker) AS speakers,
           MAX(m.sent_at) AS lastSentAt
    FROM messages m LEFT JOIN group_names n ON n.group_id = m.group_id
    WHERE m.sent_at >= ? AND m.sent_at < ?
    GROUP BY m.group_id
  `).all(fromUnix, toUnix);

const unsummarizedCount = (db, groupId, fromUnix) => {
  const boundary = briefingStore.lastChunkBoundary(db, groupId);
  if (boundary === null || boundary.sentAt < fromUnix) {
    return db.prepare("SELECT COUNT(*) AS n FROM messages WHERE group_id = ? AND is_media = 0 AND sent_at >= ?")
      .get(String(groupId), fromUnix).n;
  }
  return db.prepare(`
    SELECT COUNT(*) AS n FROM messages WHERE group_id = ? AND is_media = 0
      AND (sent_at > ? OR (sent_at = ? AND CAST(row_id AS INTEGER) > CAST(? AS INTEGER)))
  `).get(String(groupId), boundary.sentAt, boundary.sentAt, boundary.rowId).n;
};

// Messages of the window that come after the group's read mark (all of the
// window when the chat was never opened, or read up to before it): what the
// user has not gone through yet.
const unseenCount = (db, groupId, fromUnix) => {
  const mark = messageStore.getReadMark(db, groupId);
  if (mark === null || mark.sentAt < fromUnix) {
    return db.prepare("SELECT COUNT(*) AS n FROM messages WHERE group_id = ? AND sent_at >= ?").get(String(groupId), fromUnix).n;
  }
  return db.prepare(`
    SELECT COUNT(*) AS n FROM messages WHERE group_id = ?
      AND (sent_at > ? OR (sent_at = ? AND CAST(row_id AS INTEGER) > CAST(? AS INTEGER)))
  `).get(String(groupId), mark.sentAt, mark.sentAt, mark.rowId).n;
};

const withGroup = (group) => (item) => ({ ...item, groupId: group.groupId, groupName: group.name });

// Round-robin across groups, so one busy group cannot fill every slot.
const interleave = (lists) => {
  const result = [];
  for (let index = 0; lists.some((list) => index < list.length); index += 1) {
    for (const list of lists) {
      if (index < list.length) {
        result.push(list[index]);
      }
    }
  }
  return result;
};

const crossGroupHighlights = (groups) => {
  const briefed = groups.filter((group) => group.brief !== null);
  // A 只看大事 group adds its important topics, not every find and question.
  const readInFull = briefed.filter((group) => group.level !== "brief");
  const newThings = interleave(readInFull.map((group) => (group.brief.newThings ?? []).map(withGroup(group))));
  const qaOf = (resolved) => interleave(readInFull.map((group) => (group.brief.qa ?? []).filter((item) => Boolean(item.resolved) === resolved).map(withGroup(group))));
  const qa = [...qaOf(true), ...qaOf(false)];
  const hotTopics = briefed
    .flatMap((group) => (group.brief.topics ?? []).filter((topic) => isShownTopic(group.level, topic)).map(withGroup(group)))
    .sort((left, right) =>
      (IMPORTANCE_RANK[right.importance] ?? 0) - (IMPORTANCE_RANK[left.importance] ?? 0)
      || (right.messageCountEstimate ?? 0) - (left.messageCountEstimate ?? 0));
  return {
    newThings,
    qa,
    hotTopics: hotTopics.map((topic) => ({
      title: topic.title,
      summary: topic.summary,
      importance: topic.importance,
      messageCountEstimate: topic.messageCountEstimate,
      // Filled by the detailed level's full merge; empty at the standard level.
      details: topic.details ?? [],
      evidence: topic.evidence ?? [],
      groupId: topic.groupId,
      groupName: topic.groupName,
    })),
  };
};

const buildBriefing = ({ db, knowledgeDbPath, watchlist, watchWords = [], nowUnix, extraSelfUins = [], status = {}, hasQqFile }) => {
  briefingStore.ensureBriefingSchema(db);
  const windowStart = Number(briefingStore.getState(db, "briefing_since", nowUnix - 24 * 3600));
  const watchNames = new Map(watchlist.map((item) => [item.groupId, item.name ?? ""]));
  const levels = levelMap(watchlist);
  const activity = groupActivity(db, windowStart, nowUnix + 60);
  const activityById = new Map(activity.map((row) => [row.groupId, row]));
  const groupIds = [...new Set([...watchlist.map((item) => item.groupId), ...activity.map((row) => row.groupId)])];

  const groups = groupIds.map((groupId) => {
    const row = activityById.get(groupId);
    const level = levels.get(String(groupId)) ?? DEFAULT_LEVEL;
    const stored = level === "pictures" ? null : briefingStore.getGroupBrief(db, groupId);
    const brief = stored !== null && stored.windowStart === windowStart ? stored.summary : null;
    return {
      groupId,
      name: row?.name || watchNames.get(groupId) || groupId,
      watched: watchNames.has(groupId),
      level,
      textMessages: row?.textMessages ?? 0,
      mediaMessages: row?.mediaMessages ?? 0,
      speakers: row?.speakers ?? 0,
      lastSentAt: row?.lastSentAt ?? null,
      unsummarized: level === "pictures" ? 0 : unsummarizedCount(db, groupId, windowStart),
      unseen: row === undefined ? 0 : unseenCount(db, groupId, windowStart),
      brief,
    };
  }).sort((left, right) => (right.textMessages + right.mediaMessages) - (left.textMessages + left.mediaMessages));

  const identity = messageStore.getSelfIdentity(db, extraSelfUins);
  const mentions = messageStore.getMentions(db, { fromUnix: windowStart, toUnix: nowUnix + 60, identity });
  const chunkStats = briefingStore.chunkStatsInWindow(db, windowStart);

  const good = goodPictures(db, { knowledgeDbPath, fromUnix: windowStart, toUnix: nowUnix + 60, hasQqFile });

  return {
    windowStart,
    now: nowUnix,
    identity: { known: identity.uins.length > 0, names: identity.names },
    totals: {
      groups: groups.filter((group) => group.textMessages + group.mediaMessages > 0).length,
      textMessages: groups.reduce((total, group) => total + group.textMessages, 0),
      mediaMessages: groups.reduce((total, group) => total + group.mediaMessages, 0),
      unsummarized: groups.reduce((total, group) => total + group.unsummarized, 0),
      queuedChunks: chunkStats.reduce((total, row) => total + row.queued, 0),
      failedChunks: chunkStats.reduce((total, row) => total + row.failed, 0),
      // Why they failed, most common first ({ kind, text, chunks, messages }).
      failedReasons: failedChunkReasons(db, windowStart),
      // Any message ever stored: the page shows the setup guide only before
      // the first one, never because the current window happens to be empty.
      everStored: db.prepare("SELECT EXISTS (SELECT 1 FROM messages) AS found").get().found === 1,
    },
    mentions,
    // 关注词: where each followed word was said in the window.
    watch: wordHits(db, { fromUnix: windowStart, toUnix: nowUnix + 60, words: watchWords }),
    highlights: crossGroupHighlights(groups),
    images: good.images,
    // 好图 the owner marked 「不是好图」 that would otherwise be listed.
    hiddenImages: good.hidden,
    groups: groups.map(({ brief, ...group }) => ({
      ...group,
      summary: brief?.summary ?? null,
      topics: (brief?.topics ?? []).map((topic) => topic.title),
      coverage: brief?.coverage ?? null,
    })),
    status,
  };
};

module.exports = { buildBriefing, crossGroupHighlights, interleave };
