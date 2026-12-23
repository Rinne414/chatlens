"use strict";

// 年度回顾, inside the message store: one row a year. The numbers and the
// stories are kept apart, so that the stories can be written again without
// counting a million messages again.

const SCHEMA = `CREATE TABLE IF NOT EXISTS year_reviews (
  year INTEGER PRIMARY KEY,
  made_at INTEGER NOT NULL,
  stats_json TEXT NOT NULL,
  story_json TEXT
)`;

const ensureYearSchema = (db) => {
  db.prepare(SCHEMA).run();
  return db;
};

const saveStats = (db, { year, madeAt, stats }) => db.prepare(`
  INSERT INTO year_reviews (year, made_at, stats_json) VALUES (?, ?, ?)
  ON CONFLICT(year) DO UPDATE SET made_at = excluded.made_at, stats_json = excluded.stats_json
`).run(year, madeAt, JSON.stringify(stats));

const saveStory = (db, { year, story }) => db.prepare("UPDATE year_reviews SET story_json = ? WHERE year = ?").run(JSON.stringify(story), year);

const getYear = (db, year) => {
  const row = db.prepare("SELECT year, made_at AS madeAt, stats_json AS stats, story_json AS story FROM year_reviews WHERE year = ?").get(year);
  return row === undefined ? null : { year: row.year, madeAt: row.madeAt, stats: JSON.parse(row.stats), story: row.story === null ? null : JSON.parse(row.story) };
};

module.exports = { ensureYearSchema, saveStats, saveStory, getYear };
