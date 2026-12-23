"use strict";

// Group pictures recorded from message bodies (see picture_elements.js) and
// what the tool has fetched for each, in the message store (messages.db).
//
// pictures:      one row per picture per message; sticker = 1 for stickers,
//                which only ever get a thumbnail (never an AI check, preview
//                or kept original). file_name is set for a picture sent as a
//                file: Tencent serves those only as group files, so nothing
//                is fetched for them; QQ's own local preview (local_path) is
//                copied in as their preview instead (copyQqPreview).
//                row_id matches the media row in `messages` (m<rowId>).
// picture_files: one row per md5: which copies exist under store/pictures/
//                (thumb = Tencent's spec 198: 300px; preview = its spec 720, which is up
//                to 1280px and a PNG for a PNG, ~1.7 MB for AI pictures; cache = an
//                original kept only while the cache budget allows) and whether
//                the original was saved for good into store/media-objects.

const fs = require("node:fs");
const path = require("node:path");

// Tencent deletes a group picture 31 days after upload; nothing can fetch it
// after that, QQ included.
const REMOTE_LIFETIME_SECONDS = 31 * 24 * 3600;
const KINDS = new Set(["thumb", "preview", "cache"]);
const MD5 = /^[a-f0-9]{32}$/u;
const EXTENSION = /^[a-z0-9]{2,5}$/u;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS pictures (
    group_id TEXT NOT NULL,
    row_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    md5 TEXT NOT NULL,
    file_id TEXT NOT NULL DEFAULT '',
    legacy_path TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    format INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL DEFAULT 0,
    sticker INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (group_id, row_id, seq)
  )`,
  "CREATE INDEX IF NOT EXISTS idx_pictures_md5 ON pictures(md5)",
  "CREATE INDEX IF NOT EXISTS idx_pictures_time ON pictures(sent_at)",
  "CREATE INDEX IF NOT EXISTS idx_pictures_expires ON pictures(expires_at)",
  `CREATE TABLE IF NOT EXISTS picture_files (
    md5 TEXT PRIMARY KEY,
    thumb TEXT NOT NULL DEFAULT '',
    thumb_bytes INTEGER NOT NULL DEFAULT 0,
    preview TEXT NOT NULL DEFAULT '',
    preview_bytes INTEGER NOT NULL DEFAULT 0,
    cache TEXT NOT NULL DEFAULT '',
    cache_bytes INTEGER NOT NULL DEFAULT 0,
    kept INTEGER NOT NULL DEFAULT 0,
    probe TEXT NOT NULL DEFAULT '',
    gone INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    last_used INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    evicted INTEGER NOT NULL DEFAULT 0,
    kept_by TEXT NOT NULL DEFAULT '',
    removed INTEGER NOT NULL DEFAULT 0
  )`,
  // Every copy the user saved out to a folder of their own (存图托盘, 另存到
  // 文件夹): the wall marks those pictures and can show only the others.
  `CREATE TABLE IF NOT EXISTS picture_saves (
    md5 TEXT NOT NULL,
    dir TEXT NOT NULL,
    file TEXT NOT NULL,
    saved_at INTEGER NOT NULL,
    PRIMARY KEY (md5, dir, file)
  ) WITHOUT ROWID`,
];

const ensurePictureSchema = (db) => {
  for (const statement of SCHEMA) {
    db.prepare(statement).run();
  }
  // Columns added after the tables first shipped.
  const fileColumns = db.prepare("PRAGMA table_info(picture_files)").all().map((column) => column.name);
  if (!fileColumns.includes("evicted")) {
    db.prepare("ALTER TABLE picture_files ADD COLUMN evicted INTEGER NOT NULL DEFAULT 0").run();
  }
  // kept_by: what kept the original ('manual', 'group', 'ai'; 'group_guess' /
  // 'early' for ones kept before this was recorded; 'local' while removed means
  // it was only the prompt library's copy). removed: 1 = the user took it out of
  // the kept library (the file waits in media-removed), 2 = and emptied it.
  if (!fileColumns.includes("kept_by")) {
    db.prepare("ALTER TABLE picture_files ADD COLUMN kept_by TEXT NOT NULL DEFAULT ''").run();
  }
  if (!fileColumns.includes("removed")) {
    db.prepare("ALTER TABLE picture_files ADD COLUMN removed INTEGER NOT NULL DEFAULT 0").run();
  }
  const pictureColumns = db.prepare("PRAGMA table_info(pictures)").all().map((column) => column.name);
  if (!pictureColumns.includes("sticker")) {
    db.prepare("ALTER TABLE pictures ADD COLUMN sticker INTEGER NOT NULL DEFAULT 0").run();
  }
  for (const column of ["file_name", "local_path"]) {
    if (!pictureColumns.includes(column)) {
      db.prepare(`ALTER TABLE pictures ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`).run();
    }
  }
  // After the column upgrade above: an old table has no sticker column yet.
  db.prepare("CREATE INDEX IF NOT EXISTS idx_pictures_sticker_md5 ON pictures(md5) WHERE sticker = 1").run();
  return db;
};

const pictureRoot = (storeDir) => path.join(storeDir, "pictures");

const recordSave = (db, { md5, dir, file, savedAt }) =>
  db.prepare("INSERT OR REPLACE INTO picture_saves (md5, dir, file, saved_at) VALUES (?, ?, ?, ?)").run(md5, dir, file, savedAt);

// Where one picture was saved to, newest first.
const savesOf = (db, md5) =>
  db.prepare("SELECT dir, file, saved_at AS savedAt FROM picture_saves WHERE md5 = ? ORDER BY saved_at DESC").all(md5);

// kind is thumb | preview | cache; the file name is <md5>.<ext>.
const picturePath = (storeDir, kind, md5, ext) => {
  if (!KINDS.has(kind) || !MD5.test(md5) || !EXTENSION.test(ext)) {
    throw new Error(`Invalid picture file: ${kind}/${md5}.${ext}`);
  }
  return path.join(pictureRoot(storeDir), kind, md5.slice(0, 2), `${md5}.${ext}`);
};

const ingestPictures = (db, rows) => {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO pictures (group_id, row_id, seq, md5, file_id, legacy_path, size, width, height, format, sent_at, expires_at, sticker, file_name, local_path)
    VALUES (@groupId, @rowId, @seq, @md5, @fileId, @legacyPath, @size, @width, @height, @format, @sentAt, @expiresAt, @sticker, @fileName, @localPath)
  `);
  let inserted = 0;
  for (const row of rows) {
    inserted += insert.run({
      groupId: String(row.groupId),
      rowId: String(row.rowId),
      seq: row.seq,
      md5: row.md5,
      fileId: row.fileId ?? "",
      legacyPath: row.legacyPath ?? "",
      size: row.size ?? 0,
      width: row.width ?? 0,
      height: row.height ?? 0,
      format: row.format ?? 0,
      sentAt: row.sentAt,
      // Older bodies carry no expiry; upload + 31 days is what Tencent applies.
      expiresAt: row.expiresAt > 0 ? row.expiresAt : row.sentAt + REMOTE_LIFETIME_SECONDS,
      sticker: row.sticker === true ? 1 : 0,
      fileName: row.fileName ?? "",
      localPath: row.localPath ?? "",
    }).changes;
  }
  return inserted;
};

const fileRow = (db, md5) => db.prepare("SELECT * FROM picture_files WHERE md5 = ?").get(md5) ?? null;

const FILE_COLUMNS = new Set([
  "thumb", "thumb_bytes", "preview", "preview_bytes", "cache", "cache_bytes",
  "kept", "probe", "gone", "failures", "last_used", "evicted", "kept_by", "removed",
]);

const updateFile = (db, md5, patch, now = Math.floor(Date.now() / 1000)) => {
  const columns = Object.keys(patch).filter((column) => FILE_COLUMNS.has(column));
  db.prepare("INSERT OR IGNORE INTO picture_files (md5, updated_at) VALUES (?, ?)").run(md5, now);
  if (columns.length === 0) {
    return;
  }
  db.prepare(`UPDATE picture_files SET ${columns.map((column) => `${column} = @${column}`).join(", ")}, updated_at = @updatedAt WHERE md5 = @md5`)
    .run({ ...Object.fromEntries(columns.map((column) => [column, patch[column]])), md5, updatedAt: now });
};

// The newest sighting of an md5: its URL fields are the freshest (a repost
// re-uploads, so it expires later than the first post).
const locate = (db, md5) =>
  db.prepare(`
    SELECT md5, file_id AS fileId, legacy_path AS legacyPath, size, width, height, format,
           sent_at AS sentAt, expires_at AS expiresAt, group_id AS groupId, row_id AS rowId,
           file_name AS fileName, local_path AS localPath
    FROM pictures WHERE md5 = ? ORDER BY file_name <> '', expires_at DESC LIMIT 1
  `).get(md5) ?? null;

// Distinct pictures still on Tencent's servers that match `where` (SQL over
// p = pictures, f = picture_files). With a single MAX() aggregate SQLite takes
// the bare columns from that row, so the URL fields are the newest upload's (a
// repost re-uploads and expires later). `order` may use the output aliases.
const liveCandidates = (db, { now, where, order, limit, params = {} }) =>
  db.prepare(`
    SELECT p.md5, p.file_id AS fileId, p.legacy_path AS legacyPath, p.size, p.width, p.height,
           p.format, p.sent_at AS sentAt, MAX(p.expires_at) AS expiresAt, p.group_id AS groupId, p.row_id AS rowId
    FROM pictures p
    LEFT JOIN picture_files f ON f.md5 = p.md5
    WHERE p.expires_at > @now
      AND p.file_name = ''
      AND COALESCE(f.gone, 0) = 0
      AND COALESCE(f.failures, 0) < 3
      AND (${where})
    GROUP BY p.md5
    ORDER BY ${order}
    LIMIT @limit
  `).all({ now, limit, ...params });

// Recent NT pictures (well before expiry) to test rkey candidates against.
const recentNt = (db, now, limit) =>
  db.prepare(`
    SELECT md5, file_id AS fileId FROM pictures
    WHERE file_id <> '' AND expires_at > ? ORDER BY sent_at DESC LIMIT ?
  `).all(now + 24 * 3600, limit);

// Every place an md5 was posted, with who posted it, for knowledge sightings.
const occurrences = (db, md5) =>
  db.prepare(`
    SELECT p.group_id AS groupId, p.row_id AS rowId, p.sent_at AS sentAt,
           COALESCE(m.speaker, '') AS speaker, COALESCE(m.speaker_uin, '') AS speakerUin,
           COALESCE(g.name, '') AS groupName
    FROM pictures p
    LEFT JOIN messages m ON m.group_id = p.group_id AND m.row_id = p.row_id
    LEFT JOIN group_names g ON g.group_id = p.group_id
    WHERE p.md5 = ?
  `).all(md5);

// A thumbnail or preview cleared for space is not fetched again automatically
// (opening the picture still fetches it).
const THUMB_WANTED = "COALESCE(f.thumb, '') = '' AND COALESCE(f.evicted, 0) = 0";
const PREVIEW_WANTED = "f.probe = 'ai' AND COALESCE(f.preview, '') = '' AND COALESCE(f.evicted, 0) = 0";

const needingThumbs = (db, { now, limit }) =>
  liveCandidates(db, { now, limit, where: THUMB_WANTED, order: "sentAt DESC" });

// Newest first: when the budget runs short, the newest previews are kept.
const needingPreviews = (db, { now, limit }) =>
  liveCandidates(db, { now, limit, where: PREVIEW_WANTED, order: "sentAt DESC" });

// The sticker flag is per posting: the same file is a sticker when sent from
// the sticker panel and a plain picture when pasted. Sent as a sticker even
// once, it is a sticker everywhere (measured: 4,773 such files, mostly small
// reaction pictures posted dozens of times). For a row of `pictures p`.
const KNOWN_STICKER = "EXISTS (SELECT 1 FROM pictures st WHERE st.md5 = p.md5 AND st.sticker = 1)";

// Big enough to be a generated image; measured: no smaller file carried a
// prompt. PNG (1001) from 256 KB, JPG/WebP (1000/1002) from 512 KB.
const PROBE_WHERE = `COALESCE(f.probe, '') = '' AND p.sticker = 0 AND (
  (p.format = 1001 AND p.size >= 262144) OR (p.format IN (1000, 1002) AND p.size >= 524288))`;

// Closest to expiry first: those are the ones about to be lost.
const needingProbe = (db, { now, limit }) =>
  liveCandidates(db, { now, limit, where: PROBE_WHERE, order: "expiresAt ASC" });

const needingKeep = (db, { now, limit, groupIds }) => {
  if (groupIds.length === 0) {
    return [];
  }
  const placeholders = groupIds.map((_, index) => `@g${index}`).join(", ");
  return liveCandidates(db, {
    now,
    limit,
    where: `COALESCE(f.kept, 0) = 0 AND COALESCE(f.removed, 0) = 0 AND NOT ${KNOWN_STICKER} AND p.md5 IN (SELECT md5 FROM pictures WHERE group_id IN (${placeholders}))`,
    order: "expiresAt ASC",
    params: Object.fromEntries(groupIds.map((groupId, index) => [`g${index}`, String(groupId)])),
  });
};

// Every AI picture whose original is not saved yet, closest to expiry first.
const needingKeepAi = (db, { now, limit }) =>
  liveCandidates(db, { now, limit, where: `f.probe = 'ai' AND COALESCE(f.kept, 0) = 0 AND COALESCE(f.removed, 0) = 0 AND NOT ${KNOWN_STICKER}`, order: "expiresAt ASC" });

// Pictures per media row for the chat view, in message order.
const picturesForRows = (db, groupId, rowIds) => {
  if (rowIds.length === 0) {
    return new Map();
  }
  const rows = db.prepare(`
    SELECT p.row_id AS rowId, p.seq, p.md5, p.width, p.height, p.size, p.format, p.expires_at AS expiresAt, p.sticker, p.file_name AS fileName,
           COALESCE(f.thumb, '') <> '' AS hasThumb, COALESCE(f.kept, 0) AS kept,
           CASE WHEN p.file_name <> '' THEN 0 ELSE COALESCE(f.gone, 0) END AS gone,
           COALESCE(f.probe, '') AS probe
    FROM pictures p LEFT JOIN picture_files f ON f.md5 = p.md5
    WHERE p.group_id = ? AND p.row_id IN (SELECT value FROM json_each(?))
    ORDER BY p.row_id, p.seq
  `).all(String(groupId), JSON.stringify(rowIds.map(String)));
  const byRow = new Map();
  for (const row of rows) {
    byRow.set(row.rowId, [...(byRow.get(row.rowId) ?? []), row]);
  }
  return byRow;
};

const usage = (db) =>
  db.prepare(`
    SELECT COUNT(CASE WHEN thumb <> '' THEN 1 END) AS thumbs,
           COALESCE(SUM(thumb_bytes), 0) AS thumbBytes,
           COUNT(CASE WHEN preview <> '' THEN 1 END) AS previews,
           COALESCE(SUM(preview_bytes), 0) AS previewBytes,
           COUNT(CASE WHEN cache <> '' THEN 1 END) AS cached,
           COALESCE(SUM(cache_bytes), 0) AS cacheBytes,
           COUNT(CASE WHEN kept = 1 THEN 1 END) AS kept,
           COUNT(CASE WHEN probe = 'ai' THEN 1 END) AS aiFound
    FROM picture_files
  `).get();

// One posting of each is enough (the same md5 is the same file). Joining all of
// them took 12 s on a library of 600,000 and held up every page meanwhile.
const keptBytes = (db) =>
  db.prepare(`
    SELECT COALESCE(SUM((SELECT p.size FROM pictures p WHERE p.md5 = f.md5 LIMIT 1)), 0) AS bytes
    FROM picture_files f WHERE f.kept = 1
  `).get().bytes;

// Originals kept before the reason was recorded: a group that keeps every
// picture today most likely kept it (a guess, and labelled as one); the rest
// were kept by hand or by a group setting that has since been turned off.
const labelEarlyKept = (db, groupIds) => {
  if (db.prepare("SELECT 1 FROM picture_files WHERE kept = 1 AND kept_by = '' LIMIT 1").get() === undefined) {
    return 0;
  }
  const ids = groupIds.map(String);
  return db.prepare(`
    UPDATE picture_files SET kept_by = CASE
      WHEN md5 IN (SELECT md5 FROM pictures WHERE group_id IN (SELECT value FROM json_each(?))) THEN 'group_guess'
      ELSE 'early' END
    WHERE kept = 1 AND kept_by = ''
  `).run(JSON.stringify(ids)).changes;
};

// AI pictures whose original is not saved for good that Tencent still has
// (the same rules as liveCandidates). AI pictures are a small share of
// picture_files, so this walks those and looks up their posts; CROSS JOIN
// fixes that order. Grouping every live post instead took ~1.1 s on 195k
// posts (measured 2026-09-30), this ~70 ms.
const AI_UNSAVED_LIVE = `
  FROM picture_files f CROSS JOIN pictures p ON p.md5 = f.md5
  WHERE f.probe = 'ai' AND f.kept = 0 AND f.removed = 0 AND f.gone = 0 AND f.failures < 3 AND p.expires_at > @now
  GROUP BY p.md5`;

// Soonest expiry first; limit -1 = all.
const expiringAi = (db, { now, limit = 200 }) =>
  db.prepare(`
    SELECT p.md5, p.file_id AS fileId, p.legacy_path AS legacyPath, p.size, p.width, p.height,
           p.format, p.sent_at AS sentAt, MAX(p.expires_at) AS expiresAt, p.group_id AS groupId, p.row_id AS rowId
    ${AI_UNSAVED_LIVE}
    ORDER BY expiresAt ASC
    LIMIT @limit
  `).all({ now, limit });

// How many there are in all, optionally only those Tencent deletes within
// `withinSeconds`.
const countExpiringAi = (db, { now, withinSeconds = null }) =>
  db.prepare(`
    SELECT COUNT(*) AS n FROM (SELECT MAX(p.expires_at) AS expiresAt ${AI_UNSAVED_LIVE}) WHERE expiresAt <= @until
  `).get({ now, until: withinSeconds === null ? Number.MAX_SAFE_INTEGER : now + withinSeconds }).n;

// One pass over the live posts for all three counts (three passes took ~3 s).
const pendingCounts = (db, now) =>
  db.prepare(`
    SELECT COUNT(DISTINCT CASE WHEN ${THUMB_WANTED} THEN p.md5 END) AS thumbs,
           COUNT(DISTINCT CASE WHEN ${PROBE_WHERE} THEN p.md5 END) AS probes,
           COUNT(DISTINCT CASE WHEN ${PREVIEW_WANTED} THEN p.md5 END) AS previews
    FROM pictures p LEFT JOIN picture_files f ON f.md5 = p.md5
    WHERE p.expires_at > ? AND p.file_name = '' AND COALESCE(f.gone, 0) = 0 AND COALESCE(f.failures, 0) < 3
  `).get(now);

// What to clear when over the budget, tier by tier: originals opened in the
// console, ordinary pictures' previews and thumbnails, AI previews, and last
// AI thumbnails. Within a tier the oldest picture goes first.
const EVICTION_TIERS = {
  cache: { kind: "cache", where: "f.cache <> ''" },
  "plain-preview": { kind: "preview", where: "f.preview <> '' AND f.probe <> 'ai'" },
  "plain-thumb": { kind: "thumb", where: "f.thumb <> '' AND f.probe <> 'ai'" },
  "ai-preview": { kind: "preview", where: "f.preview <> ''" },
  "ai-thumb": { kind: "thumb", where: "f.thumb <> ''" },
};

const evictionCandidates = (db, tier, limit) => {
  const { kind, where } = EVICTION_TIERS[tier];
  return db.prepare(`
    SELECT f.md5, f.${kind} AS name, f.${kind}_bytes AS bytes, '${kind}' AS kind
    FROM picture_files f
    WHERE ${where}
    ORDER BY (SELECT MAX(p.sent_at) FROM pictures p WHERE p.md5 = f.md5) ASC, f.last_used ASC
    LIMIT ?
  `).all(limit);
};

/* ---------- pictures sent as files: QQ's own preview ---------- */

// Only files inside QQ's own file folder are ever read.
const QQ_FILE_FOLDER = /[\\/]nt_data[\\/]File[\\/]/iu;
const MAX_QQ_PREVIEW_BYTES = 64 * 1024 * 1024;

const sniffExtension = (bytes) => {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpg";
  }
  if (bytes.length >= 6 && bytes.toString("latin1", 0, 4) === "GIF8") {
    return "gif";
  }
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
    return "webp";
  }
  return bytes.length >= 2 && bytes.toString("latin1", 0, 2) === "BM" ? "bmp" : null;
};

// The path is resolved first, so "../" cannot leave QQ's folder.
const readQqPreview = (localPath) => {
  const resolved = path.resolve(localPath);
  if (!QQ_FILE_FOLDER.test(resolved)) {
    return null;
  }
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_QQ_PREVIEW_BYTES) {
      return null;
    }
    const bytes = fs.readFileSync(resolved);
    const ext = sniffExtension(bytes);
    return ext === null ? null : { bytes, ext };
  } catch {
    return null;
  }
};

// Copies QQ's preview of a picture sent as a file into the store as its
// preview: the path the message names, else where QQ puts it under its data
// folder (File/Thumb/<md5>_750.jpg; the message may name it only later).
// Returns the stored path, or null when QQ has no preview (yet).
const copyQqPreview = (db, storeDir, md5, { ntDataDir = "" } = {}) => {
  const named = db.prepare("SELECT DISTINCT local_path AS localPath FROM pictures WHERE md5 = ? AND local_path <> ''").all(md5)
    .map((row) => row.localPath);
  const derived = ntDataDir === "" || !MD5.test(md5) ? [] : [path.join(ntDataDir, "File", "Thumb", `${md5}_750.jpg`)];
  for (const localPath of [...named, ...derived]) {
    const preview = readQqPreview(localPath);
    if (preview === null) {
      continue;
    }
    const target = picturePath(storeDir, "preview", md5, preview.ext);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(temp, preview.bytes);
    fs.renameSync(temp, target);
    updateFile(db, md5, { preview: path.basename(target), preview_bytes: preview.bytes.length, evicted: 0 });
    return target;
  }
  return null;
};

// Picture files of the last 31 days without a copied preview, newest first.
// One cleared for space is copied again only when it is opened.
const pendingQqPreviews = (db, { now, limit }) =>
  db.prepare(`
    SELECT p.md5 FROM pictures p LEFT JOIN picture_files f ON f.md5 = p.md5
    WHERE p.file_name <> '' AND p.sent_at > ? AND COALESCE(f.preview, '') = '' AND COALESCE(f.evicted, 0) = 0
    GROUP BY p.md5 ORDER BY MAX(p.sent_at) DESC LIMIT ?
  `).all(now - REMOTE_LIFETIME_SECONDS, limit).map((row) => row.md5);

// True when every posting of the md5 was a file (nothing to fetch from Tencent).
const isFileOnly = (db, md5) =>
  db.prepare("SELECT COUNT(*) AS n FROM pictures WHERE md5 = ? AND file_name = ''").get(md5).n === 0
  && db.prepare("SELECT 1 FROM pictures WHERE md5 = ? LIMIT 1").get(md5) !== undefined;

const removeFile = (storeDir, kind, md5, name) => {
  if (name === "") {
    return;
  }
  const ext = path.extname(name).slice(1);
  fs.rmSync(picturePath(storeDir, kind, md5, ext), { force: true });
};

module.exports = {
  REMOTE_LIFETIME_SECONDS,
  copyQqPreview,
  pendingQqPreviews,
  isFileOnly,
  ensurePictureSchema,
  recordSave,
  savesOf,
  pictureRoot,
  picturePath,
  ingestPictures,
  fileRow,
  updateFile,
  locate,
  recentNt,
  occurrences,
  needingThumbs,
  needingPreviews,
  needingProbe,
  KNOWN_STICKER,
  needingKeep,
  needingKeepAi,
  picturesForRows,
  usage,
  keptBytes,
  labelEarlyKept,
  expiringAi,
  countExpiringAi,
  pendingCounts,
  EVICTION_TIERS,
  evictionCandidates,
  removeFile,
};
