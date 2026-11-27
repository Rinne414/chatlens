"use strict";

// 简报 → 好图: the pictures of a time window that people reacted to. A
// picture counts when someone asked for its prompt or its original, when at
// least two other people replied to it, or when a second person posted it.
// Having a prompt is not a reason: most AI pictures with a prompt drew no
// reaction at all (126 of 128 in the window this was measured on).

const fs = require("node:fs");
const Database = require("better-sqlite3-multiple-ciphers");

const MIN_REPLIERS = 2;
const MIN_POSTERS = 2;
// How far back another person's posting of the same file still counts.
const REPOST_LOOKBACK_SECONDS = 31 * 24 * 3600;
// Weights only order the list; what is listed is decided by the rule above.
const WEIGHT = { ask: 5, replier: 2, poster: 3 };
const NON_AI_GENERATORS = new Set(["", "stripped", "unknown"]);

const hasTable = (db, name) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

const ensureHiddenSchema = (db) => {
  db.exec(`CREATE TABLE IF NOT EXISTS good_picture_hidden (
    md5 TEXT PRIMARY KEY,
    hidden_at INTEGER NOT NULL
  ) WITHOUT ROWID`);
  return db;
};

const setHidden = (db, md5s, hidden, nowUnix) => {
  ensureHiddenSchema(db);
  const add = db.prepare("INSERT OR REPLACE INTO good_picture_hidden (md5, hidden_at) VALUES (?, ?)");
  const remove = db.prepare("DELETE FROM good_picture_hidden WHERE md5 = ?");
  db.transaction(() => {
    for (const md5 of md5s) {
      if (hidden) {
        add.run(md5, nowUnix);
      } else {
        remove.run(md5);
      }
    }
  })();
  return md5s.length;
};

// Who replied to which message: "group|seq" -> Set of uins. A reply carries
// the seq of the message it quotes; replies to a picture come after it, so
// reading from the window start on is enough.
const repliersBySeq = (db, fromUnix) => {
  const bySeq = new Map();
  const rows = db.prepare(
    "SELECT group_id AS groupId, reply_to_seq AS seq, speaker_uin AS uin, speaker FROM messages WHERE sent_at >= ? AND reply_to_seq <> ''",
  ).all(fromUnix);
  for (const row of rows) {
    const key = `${row.groupId}|${row.seq}`;
    if (!bySeq.has(key)) {
      bySeq.set(key, new Set());
    }
    bySeq.get(key).add(row.uin || row.speaker);
  }
  return bySeq;
};

// A picture posted together with text is stored twice: the text row carries
// the seq even when the media row (stored by an older version) does not.
const POSTINGS = `
  SELECT p.md5, p.group_id AS groupId, p.row_id AS rowId, p.sent_at AS sentAt,
         m.speaker, m.speaker_uin AS uin,
         COALESCE(NULLIF(g.name, ''), p.group_id) AS groupName,
         CASE WHEN m.msg_seq <> '' THEN m.msg_seq ELSE COALESCE(
           (SELECT t.msg_seq FROM messages t WHERE t.group_id = p.group_id AND t.row_id = substr(p.row_id, 2)), '') END AS seq
  FROM pictures p
  JOIN messages m ON m.group_id = p.group_id AND m.row_id = p.row_id
  LEFT JOIN group_names g ON g.group_id = p.group_id
  WHERE p.sent_at >= ? AND p.sent_at < ?
    AND NOT EXISTS (SELECT 1 FROM pictures st WHERE st.md5 = p.md5 AND st.sticker = 1)
  ORDER BY p.sent_at`;

const readKnowledge = (knowledgeDbPath, fromUnix) => {
  const asks = new Map();
  const generators = new Map();
  if (!knowledgeDbPath || !fs.existsSync(knowledgeDbPath)) {
    return { asks, generators };
  }
  const kb = new Database(knowledgeDbPath, { readonly: true, fileMustExist: true });
  try {
    // Only asks tied to the picture by a quote or by its answer: one matched
    // to whatever was posted last is a guess ("low").
    const rows = kb.prepare(`
      SELECT image_hash AS hash, COUNT(*) AS asks, SUM(intent = 'prompt') AS promptAsks
      FROM prompt_requests
      WHERE image_hash IS NOT NULL AND confidence IN ('high', 'medium') AND ask_sent_at >= ?
      GROUP BY image_hash`).all(fromUnix);
    for (const row of rows) {
      asks.set(row.hash, { asks: row.asks, promptAsks: row.promptAsks ?? 0 });
    }
    const images = kb.prepare(`
      SELECT DISTINCT i.hash, i.generator, i.prompt <> '' AS hasPrompt
      FROM sightings s JOIN images i ON i.hash = s.hash WHERE s.sent_at >= ?`).all(fromUnix);
    for (const row of images) {
      generators.set(row.hash, { generator: row.generator, hasPrompt: row.hasPrompt === 1 });
    }
  } catch {
    // An older knowledge.db without these tables: no asks, no generators.
  } finally {
    kb.close();
  }
  return { asks, generators };
};

const countPosters = (db, md5s, fromUnix) => {
  const posters = new Map();
  if (md5s.length === 0) {
    return posters;
  }
  const rows = db.prepare(`
    SELECT p.md5, COUNT(DISTINCT CASE WHEN m.speaker_uin <> '' THEN m.speaker_uin ELSE m.speaker END) AS posters
    FROM pictures p JOIN messages m ON m.group_id = p.group_id AND m.row_id = p.row_id
    WHERE p.md5 IN (SELECT value FROM json_each(?)) AND p.sent_at >= ?
    GROUP BY p.md5`).all(JSON.stringify(md5s), fromUnix - REPOST_LOOKBACK_SECONDS);
  for (const row of rows) {
    posters.set(row.md5, row.posters);
  }
  return posters;
};

const readExtras = (db, md5s) => {
  const extras = new Map();
  if (md5s.length === 0 || !hasTable(db, "picture_files")) {
    return extras;
  }
  const columns = new Set(db.prepare("PRAGMA table_info(picture_files)").all().map((column) => column.name));
  const kind = columns.has("kind") ? "kind" : "''";
  const rows = db.prepare(
    `SELECT md5, probe, gone, ${kind} AS kind FROM picture_files WHERE md5 IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(md5s));
  for (const row of rows) {
    extras.set(row.md5, row);
  }
  return extras;
};

// `hasQqFile(md5)`: QQ's own cache still holds the file (咒语库 shows it from
// there). `kinds`: when given (the picture classifier is installed), only
// pictures it put in one of these kinds, or has not looked at yet, are kept.
const goodPictures = (db, { knowledgeDbPath = "", fromUnix, toUnix, hasQqFile = () => false, kinds = null }) => {
  if (!hasTable(db, "pictures")) {
    return { images: [], hidden: 0 };
  }
  ensureHiddenSchema(db);
  const bySeq = repliersBySeq(db, fromUnix);
  const byMd5 = new Map();
  for (const posting of db.prepare(POSTINGS).all(fromUnix, toUnix)) {
    if (!byMd5.has(posting.md5)) {
      byMd5.set(posting.md5, { ...posting, repliers: new Set() });
    }
    const repliers = posting.seq === "" ? undefined : bySeq.get(`${posting.groupId}|${posting.seq}`);
    for (const uin of repliers ?? []) {
      if (uin !== (posting.uin || posting.speaker)) {
        byMd5.get(posting.md5).repliers.add(uin);
      }
    }
  }
  const md5s = [...byMd5.keys()];
  const { asks, generators } = readKnowledge(knowledgeDbPath, fromUnix);
  const posters = countPosters(db, md5s, fromUnix);
  const extras = readExtras(db, md5s);
  const hiddenSet = new Set(db.prepare("SELECT md5 FROM good_picture_hidden").all().map((row) => row.md5));

  const images = [];
  let hidden = 0;
  for (const [md5, first] of byMd5) {
    const ask = asks.get(md5) ?? { asks: 0, promptAsks: 0 };
    const repliers = first.repliers.size;
    const posterCount = posters.get(md5) ?? 1;
    const reacted = ask.asks > 0 || repliers >= MIN_REPLIERS || posterCount >= MIN_POSTERS;
    const extra = extras.get(md5);
    if (!reacted || extra?.gone === 1) {
      continue;
    }
    if (kinds !== null && extra?.kind && !kinds.includes(extra.kind)) {
      continue;
    }
    if (hiddenSet.has(md5)) {
      hidden += 1;
      continue;
    }
    const known = generators.get(md5);
    images.push({
      hash: md5,
      groupId: first.groupId,
      groupName: first.groupName,
      speaker: first.speaker,
      sentAt: first.sentAt,
      rowId: first.rowId,
      asks: ask.asks,
      promptAsks: ask.promptAsks,
      repliers,
      posters: posterCount,
      ai: extra?.probe === "ai" || (known !== undefined && !NON_AI_GENERATORS.has(known.generator)),
      hasPrompt: known?.hasPrompt === true,
      inLibrary: known !== undefined,
      kind: extra?.kind ?? "",
      hasFile: hasQqFile(md5),
      score: ask.asks * WEIGHT.ask + repliers * WEIGHT.replier + (posterCount - 1) * WEIGHT.poster,
    });
  }
  images.sort((left, right) => right.score - left.score || right.sentAt - left.sentAt);
  return { images, hidden };
};

const hiddenPictures = (db) => {
  ensureHiddenSchema(db);
  return db.prepare("SELECT md5, hidden_at AS hiddenAt FROM good_picture_hidden ORDER BY hidden_at DESC").all();
};

module.exports = { goodPictures, setHidden, hiddenPictures, ensureHiddenSchema, MIN_REPLIERS, MIN_POSTERS };
