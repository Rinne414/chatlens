"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const messageStore = require("../src/message_store");
const pictureStore = require("../src/picture_store");
const { openKnowledgeStore, upsertImage, recordSighting, recordPromptRequest } = require("../src/knowledge_store");
const { buildBriefing } = require("../src/briefing_view");
const { goodPictures, setHidden, hiddenPictures } = require("../src/good_pictures");

const NOW = 1_790_000_000;
const md5Of = (letter) => letter.repeat(32);
const ASKED = md5Of("a");
const REPLIED = md5Of("b");
const ONE_REPLY = md5Of("c");
const REPOSTED = md5Of("d");
const CROSS_POSTED = md5Of("e");
const STICKER = md5Of("f");
const GUESSED = md5Of("1");
const PROMPT_ONLY = md5Of("2");
const WITH_TEXT = md5Of("3");

const picture = (md5, overrides = {}) => ({ md5, fileId: "", size: 300000, width: 832, height: 1216, format: 1001, sticker: false, ...overrides });

// One exported media message; `seq` is what replies quote.
const media = (rowId, seq, senderUin, md5, overrides = {}) => ({
  groupId: "1001", groupName: "画图群", rowId, msgSeq: seq, sentAt: NOW - 3000, senderUin, senderName: `user${senderUin}`,
  mediaRefs: [{ kind: "image", hash: md5 }], pictures: [picture(md5)], ...overrides,
});

const reply = (rowId, senderUin, toSeq, overrides = {}) => ({
  groupId: "1001", groupName: "画图群", rowId, msgSeq: `9${rowId}`, sentAt: NOW - 2000, senderUin, senderName: `user${senderUin}`,
  text: "好看", replyTo: { uin: "1", seq: toSeq }, ...overrides,
});

const setup = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brief-good-"));
  const db = messageStore.openStore(path.join(root, "messages.db"));
  pictureStore.ensurePictureSchema(db);
  messageStore.ingestExport(db, {
    startUnix: NOW - 4000,
    endUnix: NOW,
    mediaMessages: [
      media("10", "510", "1", ASKED),
      media("11", "511", "1", REPLIED),
      media("12", "512", "1", ONE_REPLY),
      media("13", "513", "1", REPOSTED),
      media("14", "514", "2", REPOSTED, { groupId: "2002", groupName: "闲聊群" }),
      media("15", "515", "1", CROSS_POSTED),
      media("16", "516", "1", CROSS_POSTED, { groupId: "2002", groupName: "闲聊群" }),
      media("17", "517", "1", STICKER),
      media("18", "518", "3", STICKER, { pictures: [picture(STICKER, { sticker: true })], mediaRefs: [{ kind: "sticker", hash: STICKER }] }),
      media("19", "519", "1", GUESSED),
      media("20", "520", "1", PROMPT_ONLY),
      media("21", "521", "1", WITH_TEXT),
    ],
    messages: [
      reply("30", "2", "511"),
      reply("31", "3", "511"),
      // The poster answering their own picture does not count.
      reply("32", "1", "511"),
      reply("33", "2", "512"),
      reply("34", "2", "517"),
      reply("35", "3", "517"),
      // A picture posted together with text: the text row holds the seq.
      { groupId: "1001", groupName: "画图群", rowId: "21", msgSeq: "521", sentAt: NOW - 3000, senderUin: "1", senderName: "user1", text: "看这张" },
      reply("36", "2", "521"),
      reply("37", "3", "521"),
    ],
  }, "test");

  const knowledgeDbPath = path.join(root, "knowledge.db");
  const kb = openKnowledgeStore(knowledgeDbPath);
  upsertImage(kb, {
    hash: PROMPT_ONLY, filePath: `C:/nt_data/Pic/2026-11/Ori/${PROMPT_ONLY}.png`, fileSize: 2048, fileMtime: NOW, container: "png",
    width: 832, height: 1216, generator: "comfyui", prompt: "1girl", negativePrompt: "", checkpoint: "", modelHash: "",
    params: {}, rawChunks: {}, loras: [], parserVersion: 5, parsedAt: NOW,
  });
  recordSighting(kb, { hash: PROMPT_ONLY, groupId: "1001", rowId: "m20", sentAt: NOW - 3000, speaker: "user1", speakerUin: "1", groupName: "画图群" });
  const ask = (hash, rowId, confidence, intent) => recordPromptRequest(kb, {
    groupId: "1001", askRowId: rowId, askSentAt: NOW - 2500, intent, rule: "kk:o", asker: "Dan", askText: "kko",
    imageHash: hash, imageOwner: "user1", imageSentAt: NOW - 3000, targetVia: "reply-quote", confidence,
  });
  ask(ASKED, "ask-1", "high", "prompt");
  ask(ASKED, "ask-2", "medium", "original");
  ask(GUESSED, "ask-3", "low", "original");
  kb.close();
  return { db, knowledgeDbPath };
};

const list = (db, knowledgeDbPath, extra = {}) => goodPictures(db, { knowledgeDbPath, fromUnix: NOW - 4000, toUnix: NOW, ...extra });

test("好图 lists pictures people reacted to, strongest first, with the reason", () => {
  const { db, knowledgeDbPath } = setup();
  const { images, hidden } = list(db, knowledgeDbPath);

  assert.deepEqual(
    images.map((image) => [image.hash, image.asks, image.promptAsks, image.repliers, image.posters]),
    [
      [ASKED, 2, 1, 0, 1],
      [REPLIED, 0, 0, 2, 1],
      [WITH_TEXT, 0, 0, 2, 1],
      [REPOSTED, 0, 0, 0, 2],
    ],
  );
  assert.equal(hidden, 0);
  db.close();
});

test("好图 leaves out one reply, self cross-posting, stickers, guessed asks and prompt-only pictures", () => {
  const { db, knowledgeDbPath } = setup();
  const hashes = new Set(list(db, knowledgeDbPath).images.map((image) => image.hash));

  for (const md5 of [ONE_REPLY, CROSS_POSTED, STICKER, GUESSED, PROMPT_ONLY]) {
    assert.equal(hashes.has(md5), false, md5);
  }
  db.close();
});

test("「不是好图」 takes a picture out of 好图 and 放回来 brings it back", () => {
  const { db, knowledgeDbPath } = setup();

  setHidden(db, [REPLIED, REPOSTED], true, NOW);
  const after = list(db, knowledgeDbPath);
  assert.deepEqual(after.images.map((image) => image.hash), [ASKED, WITH_TEXT]);
  assert.equal(after.hidden, 2);
  assert.deepEqual(hiddenPictures(db).map((row) => row.md5).sort(), [REPLIED, REPOSTED].sort());

  setHidden(db, [REPLIED], false, NOW);
  const back = list(db, knowledgeDbPath);
  assert.deepEqual(back.images.map((image) => image.hash), [ASKED, REPLIED, WITH_TEXT]);
  assert.equal(back.hidden, 1);
  db.close();
});

test("a media row stored without its seq gets it when the message is read again", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brief-good-seq-"));
  const db = messageStore.openStore(path.join(root, "messages.db"));
  pictureStore.ensurePictureSchema(db);
  const old = media("11", "511", "1", REPLIED);
  messageStore.ingestExport(db, { startUnix: NOW - 4000, endUnix: NOW, mediaMessages: [{ ...old, msgSeq: undefined }], messages: [] }, "old");
  assert.equal(db.prepare("SELECT msg_seq FROM messages WHERE row_id = 'm11'").get().msg_seq, "");

  const again = messageStore.ingestExport(db, { startUnix: NOW - 4000, endUnix: NOW, mediaMessages: [old], messages: [] }, "new");
  assert.equal(db.prepare("SELECT msg_seq FROM messages WHERE row_id = 'm11'").get().msg_seq, "511");
  assert.equal(again.inserted, 0);
  db.close();
});

test("the briefing carries 好图 and how many are hidden; the picture kinds filter is honoured", () => {
  const { db, knowledgeDbPath } = setup();
  setHidden(db, [REPOSTED], true, NOW);
  db.exec("ALTER TABLE picture_files ADD COLUMN kind TEXT NOT NULL DEFAULT ''");
  db.prepare("INSERT INTO picture_files (md5, kind) VALUES (?, 'screenshot') ON CONFLICT(md5) DO UPDATE SET kind = excluded.kind").run(REPLIED);
  briefingStoreWindow(db);

  const briefing = buildBriefing({ db, knowledgeDbPath, watchlist: [], nowUnix: NOW, hasQqFile: (md5) => md5 === ASKED, pictureKinds: ["artwork"] });
  // WITH_TEXT has not been looked at by the classifier yet: it stays.
  assert.deepEqual(briefing.images.map((image) => [image.hash, image.hasFile]), [[ASKED, true], [WITH_TEXT, false]]);
  assert.equal(briefing.hiddenImages, 1);
  db.close();
});

function briefingStoreWindow(db) {
  const briefingStore = require("../src/briefing_store");
  briefingStore.ensureBriefingSchema(db);
  briefingStore.setState(db, "briefing_since", NOW - 4000);
}
