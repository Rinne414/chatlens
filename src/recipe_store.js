"use strict";

// 炼丹配方, inside the message store: the setups people reported, and which
// messages were already asked about (so that a message costs AI once).

const { getState, setState } = require("./briefing_store");
const { gpuName, modelName } = require("./recipe_names");
const { megapixelsOf } = require("./recipe_scan");

const MAX_TRIES = 3;
// { groupId: unix }: each group's own mark, so one that is followed (or read)
// later still has its old messages looked at.
const SCANNED_KEY = "recipes_scanned_groups";
// Messages are sometimes stored days after they were sent.
const RESCAN_SECONDS = 14 * 86400;
const FIELDS = ["model", "gpu", "gpuCount", "resolution", "batch", "steps", "secondsPerStep", "secondsPerImage", "vramGb", "method", "rank", "learningRate", "optimizer", "note"];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS recipes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL,
    row_id TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    speaker TEXT NOT NULL,
    kind TEXT NOT NULL,
    fields_json TEXT NOT NULL,
    quote TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0
  )`,
  "CREATE INDEX IF NOT EXISTS idx_recipes_kind ON recipes(kind, hidden, sent_at)",
  `CREATE TABLE IF NOT EXISTS recipe_looked (
    group_id TEXT NOT NULL,
    row_id TEXT NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (group_id, row_id)
  ) WITHOUT ROWID`,
];

const ensureRecipeSchema = (db) => {
  for (const statement of SCHEMA) {
    db.prepare(statement).run();
  }
  return db;
};

const settledKeys = (db) => new Set(db.prepare("SELECT group_id || '|' || row_id AS key FROM recipe_looked WHERE done = 1").all().map((row) => row.key));

const scanFrom = (db, groupId) => Math.max(0, (Number(getState(db, SCANNED_KEY, {})?.[groupId]) || 0) - RESCAN_SECONDS);
const setScannedUntil = (db, groupIds, unix) => setState(db, SCANNED_KEY, { ...getState(db, SCANNED_KEY, {}), ...Object.fromEntries(groupIds.map((groupId) => [groupId, unix])) });

const pick = (recipe) => Object.fromEntries(FIELDS.filter((name) => recipe[name] !== null && recipe[name] !== undefined && recipe[name] !== "").map((name) => [name, recipe[name]]));

// One answered call: what was found, and that these messages are settled.
const saveAnswer = (db, { recipes, candidates }) => {
  const insert = db.prepare("INSERT INTO recipes (group_id, row_id, sent_at, speaker, kind, fields_json, quote) VALUES (@groupId, @rowId, @sentAt, @speaker, @kind, @fields, @quote)");
  const settle = db.prepare("INSERT INTO recipe_looked (group_id, row_id, tries, done) VALUES (?, ?, 1, 1) ON CONFLICT(group_id, row_id) DO UPDATE SET tries = tries + 1, done = 1");
  db.transaction(() => {
    for (const { groupId, rowId, sentAt, speaker, kind, quote, ...recipe } of recipes) {
      insert.run({ groupId, rowId, sentAt, speaker, kind, quote, fields: JSON.stringify(pick(recipe)) });
    }
    for (const candidate of candidates) {
      settle.run(candidate.groupId, candidate.rowId);
    }
  })();
};

// A call that failed: asked again next time, a few times at most.
const saveFailure = (db, candidates) => {
  const mark = db.prepare(`INSERT INTO recipe_looked (group_id, row_id, tries, done) VALUES (?, ?, 1, 0)
    ON CONFLICT(group_id, row_id) DO UPDATE SET tries = tries + 1, done = CASE WHEN tries + 1 >= ${MAX_TRIES} THEN 1 ELSE 0 END`);
  db.transaction(() => candidates.forEach((candidate) => mark.run(candidate.groupId, candidate.rowId)))();
};

const listRecipes = (db) => db.prepare(`
  SELECT r.id, r.group_id AS groupId, COALESCE(NULLIF(n.name, ''), r.group_id) AS groupName, r.row_id AS rowId, r.sent_at AS sentAt,
         r.speaker, r.kind, r.fields_json AS fields, r.quote
  FROM recipes r LEFT JOIN group_names n ON n.group_id = r.group_id WHERE r.hidden = 0 ORDER BY r.sent_at DESC, r.id DESC
`).all().map(({ fields, ...row }) => {
  const recipe = JSON.parse(fields);
  return { ...row, ...recipe, megapixels: megapixelsOf(recipe.resolution), model: modelName(recipe.model), gpu: gpuName(recipe.gpu) };
});

const setHidden = (db, { id, hidden }) => db.prepare("UPDATE recipes SET hidden = ? WHERE id = ?").run(hidden ? 1 : 0, id).changes > 0;

module.exports = { ensureRecipeSchema, settledKeys, scanFrom, setScannedUntil, saveAnswer, saveFailure, listRecipes, setHidden };
