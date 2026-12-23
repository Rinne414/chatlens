"use strict";

// The totals 设置 shows that go through every stored message or picture. They
// are counted in the read worker: with the files not in memory yet they take
// seconds, and on the server's thread every other page waited for them.

const path = require("node:path");
const Database = require("better-sqlite3-multiple-ciphers");
const { toolRoot } = require("./toolkit_state");
const pictureStore = require("../picture_store");
const { coverageOf } = require("../vault_data");

const withStore = (work) => {
  const db = new Database(path.join(toolRoot, "store", "messages.db"), { readonly: true, fileMustExist: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
};

const pictureTotals = (now) => withStore((db) => ({
  usage: { ...pictureStore.usage(db), keptBytes: pictureStore.keptBytes(db) },
  pending: pictureStore.pendingCounts(db, now),
}));

const notesCoverage = () => withStore(coverageOf);

module.exports = { pictureTotals, notesCoverage };
