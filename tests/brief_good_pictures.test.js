"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const messageStore = require("../src/message_store");
const pictureStore = require("../src/picture_store");
const { openKnowledgeStore, upsertImage, recordSighting } = require("../src/knowledge_store");
const { buildBriefing, pictureSourceCheck } = require("../src/briefing_view");

const NOW = 1_790_000_000;
const QQ_FILE = "a".repeat(32);
const IN_STORE = "b".repeat(32);
const GONE = "c".repeat(32);
const NOWHERE = "d".repeat(32);

const aiImage = (hash) => ({
  hash,
  filePath: `C:/nt_data/Pic/2026-11/Ori/${hash}.png`,
  fileSize: 2048,
  fileMtime: NOW,
  container: "png",
  width: 832,
  height: 1216,
  generator: "comfyui",
  prompt: "1girl",
  negativePrompt: "",
  checkpoint: "",
  modelHash: "",
  params: {},
  rawChunks: {},
  loras: [],
  parserVersion: 5,
  parsedAt: NOW,
});

const setup = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brief-good-"));
  const knowledgeDbPath = path.join(root, "knowledge.db");
  const kb = openKnowledgeStore(knowledgeDbPath);
  for (const hash of [QQ_FILE, IN_STORE, GONE, NOWHERE]) {
    upsertImage(kb, aiImage(hash));
    recordSighting(kb, { hash, groupId: "1001", rowId: `${hash}-1`, sentAt: NOW - 600, speaker: "Alice", speakerUin: "111", groupName: "画图群" });
  }
  // Bob reposted IN_STORE; Alice only posted QQ_FILE to two more groups
  // herself. More postings, one person: IN_STORE should still come first.
  recordSighting(kb, { hash: IN_STORE, groupId: "2002", rowId: "repost", sentAt: NOW - 300, speaker: "Bob", speakerUin: "222", groupName: "闲聊群" });
  for (const groupId of ["2002", "3003"]) {
    recordSighting(kb, { hash: QQ_FILE, groupId, rowId: `self-${groupId}`, sentAt: NOW - 500, speaker: "Alice", speakerUin: "111", groupName: "别的群" });
  }
  kb.close();

  const db = messageStore.openStore(path.join(root, "messages.db"));
  pictureStore.ensurePictureSchema(db);
  const insertPicture = db.prepare("INSERT INTO pictures (group_id, row_id, seq, md5, sent_at) VALUES ('1001', ?, 0, ?, ?)");
  insertPicture.run(`${IN_STORE}-1`, IN_STORE, NOW - 600);
  insertPicture.run(`${GONE}-1`, GONE, NOW - 600);
  db.prepare("INSERT INTO picture_files (md5, gone) VALUES (?, 1)").run(GONE);
  return { db, knowledgeDbPath };
};

test("好图 keeps AI pictures QQ has evicted when 画廊's copy can show them", () => {
  const { db, knowledgeDbPath } = setup();
  const pictureSource = pictureSourceCheck(db, (hash) => hash === QQ_FILE);

  assert.equal(pictureSource(QQ_FILE), "qq");
  assert.equal(pictureSource(IN_STORE), "store");
  assert.equal(pictureSource(IN_STORE.toUpperCase()), "store");
  assert.equal(pictureSource(GONE), null);
  assert.equal(pictureSource(NOWHERE), null);

  const briefing = buildBriefing({ db, knowledgeDbPath, watchlist: [], nowUnix: NOW, pictureSource });
  assert.deepEqual(
    briefing.images.map((image) => [image.hash, image.hasFile, image.sightings, image.posters]),
    [[IN_STORE, false, 2, 2], [QQ_FILE, true, 3, 1]],
  );
  db.close();
});

test("好图 falls back to QQ's cache alone on a store without picture tables", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brief-good-bare-"));
  const Database = require("better-sqlite3-multiple-ciphers");
  const db = new Database(path.join(root, "bare.db"));
  const pictureSource = pictureSourceCheck(db, (hash) => hash === QQ_FILE);
  assert.equal(pictureSource(QQ_FILE), "qq");
  assert.equal(pictureSource(IN_STORE), null);
  db.close();
});
