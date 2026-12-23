"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const messageStore = require("../src/message_store");
const pictureStore = require("../src/picture_store");

test("the size of kept originals counts a picture once, however often it was posted", () => {
  const db = pictureStore.ensurePictureSchema(messageStore.openStore(":memory:"));
  const columns = new Set(db.prepare("PRAGMA table_info(pictures)").all().map((column) => column.name));
  assert.ok(columns.has("md5") && columns.has("size"));
  const post = (rowId, md5, size) => db.prepare("INSERT INTO pictures (group_id, row_id, seq, file_name, md5, size, sent_at) VALUES ('1', ?, 0, '', ?, ?, 1)").run(rowId, md5, size);
  post("1", "a".repeat(32), 100);
  post("2", "a".repeat(32), 100);
  post("3", "b".repeat(32), 30);
  post("4", "c".repeat(32), 7000);
  const file = db.prepare("INSERT INTO picture_files (md5, kept) VALUES (?, ?)");
  file.run("a".repeat(32), 1);
  file.run("b".repeat(32), 1);
  file.run("c".repeat(32), 0);
  assert.equal(pictureStore.keptBytes(db), 130);
  db.close();
});
