"use strict";

// Assembles the home-page briefing from what the background refresh already
// prepared: per-group briefs, "跟我有关" mentions, cross-group highlights and
// the images people asked about. Pure reads — nothing here calls the LLM.

const fs = require("node:fs");
const Database = require("better-sqlite3-multiple-ciphers");
const messageStore = require("./message_store");
const briefingStore = require("./briefing_store");
const { failedChunkReasons } = require("./briefing_engine");
const { wordHits } = require("./watch_words");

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
  const newThings = interleave(briefed.map((group) => (group.brief.newThings ?? []).map(withGroup(group))));
  const qaOf = (resolved) => interleave(briefed.map((group) => (group.brief.qa ?? []).filter((item) => Boolean(item.resolved) === resolved).map(withGroup(group))));
  const qa = [...qaOf(true), ...qaOf(false)];
  const hotTopics = briefed
    .flatMap((group) => (group.brief.topics ?? []).map(withGroup(group)))
    .filter((topic) => topic.importance !== "low")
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

// AI images seen in the window, most-asked-about first ("求tag"/"看看原图"
// asks are the clearest sign people liked a picture), then the one most
// people posted, then newest. `pictureSource(hash)` says where the page can show it from:
// "qq" (QQ's own cache file), "store" (the copy 画廊 keeps or fetches), or
// null for a picture nobody can see any more, which is left out.
const popularImages = (knowledgeDbPath, fromUnix, toUnix, pictureSource = () => "qq") => {
  if (!fs.existsSync(knowledgeDbPath)) {
    return [];
  }
  const db = new Database(knowledgeDbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(`
      SELECT s.hash, s.group_id AS groupId, s.group_name AS groupName, s.speaker, MIN(s.sent_at) AS sentAt,
             i.width, i.height, i.checkpoint,
             -- Only asks tied to this picture by a quote or by its answer: a
             -- "kko" / "原图" matched to whatever was posted last is a guess
             -- ("low"), and those guesses landed on stickers.
             (SELECT COUNT(*) FROM prompt_requests p WHERE p.image_hash = s.hash
                AND p.confidence IN ('high', 'medium')) AS asks,
             (SELECT COUNT(*) FROM prompt_requests p WHERE p.image_hash = s.hash
                AND p.confidence IN ('high', 'medium') AND p.intent = 'prompt') AS promptAsks,
             (SELECT COUNT(*) FROM sightings s2 WHERE s2.hash = s.hash) AS sightings,
             -- People, not postings: most AI pictures seen twice are one
             -- person posting their own picture to several groups.
             (SELECT COUNT(DISTINCT s3.speaker_uin) FROM sightings s3 WHERE s3.hash = s.hash) AS posters
      FROM sightings s JOIN images i ON i.hash = s.hash
      WHERE s.sent_at >= ? AND s.sent_at < ?
      GROUP BY s.hash
      -- Metadata-less ("stripped") pictures are mostly reaction stickers
      -- reposted all day; keep one only if someone asked for its prompt.
      HAVING i.generator <> 'stripped' OR asks > 0
      ORDER BY asks DESC, posters DESC, sentAt DESC
    `).all(fromUnix, toUnix);
    return rows.flatMap((image) => {
      const source = pictureSource(image.hash);
      return source === null ? [] : [{ ...image, hasFile: source === "qq" }];
    });
  } catch {
    // An older knowledge.db without these tables simply has no gallery yet.
    return [];
  } finally {
    db.close();
  }
};

// Where 简报 → 好图 can show a picture from: QQ's own cache file first
// (`hasQqFile`), else the copy 画廊 keeps or fetches from the picture store in
// `db` (the same fallback 咒语库 uses). Checking QQ's cache alone left 好图 at
// 0 while 全部图片 showed the same pictures. null leaves the picture out:
// nobody can see it any more, or it was ever sent as a sticker (reaction
// pictures are not 好图, whatever was said next to them).
const pictureSourceCheck = (db, hasQqFile) => {
  const hasPictureTables = db.prepare(
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('pictures', 'picture_files')",
  ).get().count === 2;
  if (!hasPictureTables) {
    return (hash) => (hasQqFile(hash) ? "qq" : null);
  }
  const isSticker = db.prepare("SELECT 1 FROM pictures WHERE md5 = ? AND sticker = 1 LIMIT 1");
  const inStore = db.prepare(`SELECT 1 FROM pictures p WHERE p.md5 = ?
    AND NOT EXISTS (SELECT 1 FROM picture_files f WHERE f.md5 = p.md5 AND f.gone = 1) LIMIT 1`);
  return (hash) => {
    const md5 = String(hash).toLowerCase();
    if (isSticker.get(md5) !== undefined) {
      return null;
    }
    if (hasQqFile(hash)) {
      return "qq";
    }
    return inStore.get(md5) !== undefined ? "store" : null;
  };
};

const buildBriefing = ({ db, knowledgeDbPath, watchlist, watchWords = [], nowUnix, extraSelfUins = [], status = {}, pictureSource }) => {
  briefingStore.ensureBriefingSchema(db);
  const windowStart = Number(briefingStore.getState(db, "briefing_since", nowUnix - 24 * 3600));
  const watchNames = new Map(watchlist.map((item) => [item.groupId, item.name ?? ""]));
  const activity = groupActivity(db, windowStart, nowUnix + 60);
  const activityById = new Map(activity.map((row) => [row.groupId, row]));
  const groupIds = [...new Set([...watchlist.map((item) => item.groupId), ...activity.map((row) => row.groupId)])];

  const groups = groupIds.map((groupId) => {
    const row = activityById.get(groupId);
    const stored = briefingStore.getGroupBrief(db, groupId);
    const brief = stored !== null && stored.windowStart === windowStart ? stored.summary : null;
    return {
      groupId,
      name: row?.name || watchNames.get(groupId) || groupId,
      watched: watchNames.has(groupId),
      textMessages: row?.textMessages ?? 0,
      mediaMessages: row?.mediaMessages ?? 0,
      speakers: row?.speakers ?? 0,
      lastSentAt: row?.lastSentAt ?? null,
      unsummarized: unsummarizedCount(db, groupId, windowStart),
      unseen: row === undefined ? 0 : unseenCount(db, groupId, windowStart),
      brief,
    };
  }).sort((left, right) => (right.textMessages + right.mediaMessages) - (left.textMessages + left.mediaMessages));

  const identity = messageStore.getSelfIdentity(db, extraSelfUins);
  const mentions = messageStore.getMentions(db, { fromUnix: windowStart, toUnix: nowUnix + 60, identity });
  const chunkStats = briefingStore.chunkStatsInWindow(db, windowStart);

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
    images: popularImages(knowledgeDbPath, windowStart, nowUnix + 60, pictureSource),
    groups: groups.map(({ brief, ...group }) => ({
      ...group,
      summary: brief?.summary ?? null,
      topics: (brief?.topics ?? []).map((topic) => topic.title),
      coverage: brief?.coverage ?? null,
    })),
    status,
  };
};

module.exports = { buildBriefing, crossGroupHighlights, interleave, pictureSourceCheck };
