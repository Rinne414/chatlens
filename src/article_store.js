"use strict";

// 写成文章, inside the message store: every article made, newest first. A
// deleted one stays for a while so that 撤销 can bring it back.

const SCHEMA = `CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  made_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  from_day TEXT NOT NULL,
  to_day TEXT NOT NULL,
  groups_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  deleted_at INTEGER
)`;

const PAGE = 50;
const KEEP_DELETED_SECONDS = 30 * 86400;

const ensureArticleSchema = (db) => {
  db.prepare(SCHEMA).run();
  return db;
};

const parse = (json) => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

// groups: [{ groupId, name }]
const saveArticle = (db, { madeAt, fromDay, toDay, groups, result }) => {
  db.prepare("DELETE FROM articles WHERE deleted_at IS NOT NULL AND deleted_at < ?").run(madeAt - KEEP_DELETED_SECONDS);
  return Number(db.prepare("INSERT INTO articles (made_at, title, from_day, to_day, groups_json, result_json) VALUES (?, ?, ?, ?, ?, ?)")
    .run(madeAt, result.title, fromDay, toDay, JSON.stringify(groups), JSON.stringify(result)).lastInsertRowid);
};

const briefOf = (row) => ({ id: row.id, madeAt: row.madeAt, title: row.title, fromDay: row.fromDay, toDay: row.toDay, groups: parse(row.groupsJson) ?? [] });

const COLUMNS = "id, made_at AS madeAt, title, from_day AS fromDay, to_day AS toDay, groups_json AS groupsJson";

const listArticles = (db, { offset = 0 } = {}) =>
  db.prepare(`SELECT ${COLUMNS} FROM articles WHERE deleted_at IS NULL ORDER BY id DESC LIMIT ${PAGE} OFFSET ?`)
    .all(Math.max(0, Number.parseInt(offset, 10) || 0)).map(briefOf);

const getArticle = (db, id) => {
  const row = db.prepare(`SELECT ${COLUMNS}, result_json AS resultJson FROM articles WHERE id = ? AND deleted_at IS NULL`).get(Number(id));
  const result = row === undefined ? null : parse(row.resultJson);
  return result === null ? null : { ...briefOf(row), ...result };
};

const setDeleted = (db, id, deletedAt) => db.prepare("UPDATE articles SET deleted_at = ? WHERE id = ?").run(deletedAt, Number(id)).changes > 0;

module.exports = { PAGE, ensureArticleSchema, saveArticle, listArticles, getArticle, setDeleted };
