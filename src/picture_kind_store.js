"use strict";

// The kind the picture classifier gave each picture (src/picture_kind.js),
// and the pass that works through the pictures it has not looked at yet.

const { classifyFileTensor } = require("./picture_kind");
const { UnsupportedImage } = require("./image_pixels");
const { fileFor } = require("./picture_similar");

const BATCH = 16;

const SCHEMA = [
  // state: '' = has a kind; unsupported (GIF, WebP) / unreadable = has none,
  // and why; missing = its file was not on disk (looked at again once the
  // picture's files change).
  `CREATE TABLE IF NOT EXISTS picture_kinds (
    md5 TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT '',
    confidence REAL NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT '',
    classified_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS idx_picture_kinds_kind ON picture_kinds(kind)",
];

const ensureKindSchema = (db) => {
  for (const statement of SCHEMA) {
    db.prepare(statement).run();
  }
  return db;
};

const hasKinds = (db) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'picture_kinds'").get() !== undefined;

// Has a local file, was never sent as a sticker (QQ's flag already says what
// those are) and has no answer yet.
const PENDING = `(f.thumb <> '' OR f.preview <> '')
  AND NOT EXISTS (SELECT 1 FROM pictures st WHERE st.md5 = f.md5 AND st.sticker = 1)
  AND NOT EXISTS (SELECT 1 FROM picture_kinds k WHERE k.md5 = f.md5 AND NOT (k.state = 'missing' AND f.updated_at > k.classified_at))`;

const pendingCount = (db) => db.prepare(`SELECT COUNT(*) AS n FROM picture_files f WHERE ${PENDING}`).get().n;

// Classifies pending pictures, newest first, until `limit` are done or
// `deadline()` says time is up. `classifier` comes from openClassifier().
const classifyPending = async (db, storeDir, classifier, { limit, deadline = () => false, nowUnix }) => {
  ensureKindSchema(db);
  const rows = db.prepare(`
    SELECT f.md5, f.thumb, f.preview FROM picture_files f
    WHERE ${PENDING}
    ORDER BY f.updated_at DESC LIMIT ?
  `).all(limit);
  const save = db.prepare("INSERT OR REPLACE INTO picture_kinds (md5, kind, confidence, state, classified_at) VALUES (?, ?, ?, ?, ?)");
  const outcome = { classified: 0, unsupported: 0, unreadable: 0, missing: 0, skipped: 0 };
  const note = (md5, state) => {
    save.run(md5, "", 0, state, nowUnix);
    outcome[state] += 1;
  };
  for (let start = 0; start < rows.length && !deadline(); start += BATCH) {
    const ready = [];
    for (const row of rows.slice(start, start + BATCH)) {
      const file = fileFor(storeDir, row);
      if (file === null) {
        note(row.md5, "missing");
        continue;
      }
      try {
        ready.push({ md5: row.md5, tensor: classifyFileTensor(file) });
      } catch (error) {
        if (error instanceof UnsupportedImage) {
          note(row.md5, "unsupported");
        } else if (error.code === "EBUSY" || error.code === "EPERM") {
          // Locked right now: no answer is written, it is tried again later.
          outcome.skipped += 1;
        } else {
          note(row.md5, "unreadable");
        }
      }
    }
    const answers = await classifier.classify(ready.map((item) => item.tensor));
    db.transaction(() => {
      answers.forEach((answer, index) => save.run(ready[index].md5, answer.kind, answer.confidence, "", nowUnix));
    })();
    outcome.classified += answers.length;
  }
  return { ...outcome, left: pendingCount(db) };
};

const counts = (db) => {
  if (!hasKinds(db)) {
    return { byKind: {}, classified: 0, left: null };
  }
  const byKind = Object.fromEntries(db.prepare("SELECT kind, COUNT(*) AS n FROM picture_kinds WHERE kind <> '' GROUP BY kind").all().map((row) => [row.kind, row.n]));
  return { byKind, classified: Object.values(byKind).reduce((total, n) => total + n, 0), left: pendingCount(db) };
};

// md5 -> kind for the given pictures (those with an answer).
const kindsOf = (db, md5s) => {
  const kinds = new Map();
  if (md5s.length === 0 || !hasKinds(db)) {
    return kinds;
  }
  const rows = db.prepare("SELECT md5, kind FROM picture_kinds WHERE kind <> '' AND md5 IN (SELECT value FROM json_each(?))").all(JSON.stringify(md5s));
  for (const row of rows) {
    kinds.set(row.md5, row.kind);
  }
  return kinds;
};

module.exports = { ensureKindSchema, hasKinds, classifyPending, pendingCount, counts, kindsOf, BATCH };
