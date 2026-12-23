"use strict";

// 炼丹配方: picked locally, read once by the AI, and only kept as far as the
// chat itself says it.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const { ensureBriefingSchema } = require("../src/briefing_store");
const { createClient } = require("../src/llm_summarizer");
const scan = require("../src/recipe_scan");
const { checkedRecipe, collectRecipes, pendingTalks } = require("../src/recipe_engine");
const { ensureRecipeSchema, listRecipes, setHidden } = require("../src/recipe_store");
const { gpuName, modelName } = require("../src/recipe_names");

const START = Date.parse("2026-12-18T12:00:00+08:00") / 1000;
const NOW = START + 86400;

const openDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatlens-recipes-"));
  const db = ensureRecipeSchema(ensureBriefingSchema(messageStore.openStore(path.join(dir, "messages.db"))));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
};

let row = 100;
const talk = (db, groupId, start, lines) => {
  const messages = lines.map(([senderUin, text], index) => {
    row += 1;
    return { groupId, rowId: String(row), msgSeq: String(row), sentAt: start + index * 20, senderUin, senderName: `人${senderUin}`, text, isSelf: false, atUins: [], atAll: false, replyTo: null };
  });
  messageStore.ingestExport(db, { groupIds: [groupId], groupNames: { [groupId]: `炼丹群${groupId}` }, startUnix: start, endUnix: start + 3600, coveredFromUnix: start, messages, mediaMessages: [] }, `run-${groupId}-${start}`);
};

const startMock = (t, answers) => new Promise((resolve) => {
  const prompts = [];
  const server = http.createServer((request, response) => {
    const parts = [];
    request.on("data", (part) => parts.push(part));
    request.on("end", () => {
      prompts.push(JSON.parse(JSON.parse(Buffer.concat(parts).toString("utf8")).messages[1].content));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(answers.shift()) } }] }));
    });
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1", () => resolve({ prompts, client: createClient({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "k", model: "m", detail: "standard" }) }));
});

test("reports are picked, everyday talk is not", () => {
  for (const text of ["3s一步", "我这 2.75 s/it", "5090 150w分辨率 12s一张图", "半分钟一张", "昨天用 2e-4 炖了 300ep", "2000步花了半小时", "bs2 炼 lora 显存吃 14g"]) {
    assert.equal(scan.isCandidate(text), true, text);
  }
  for (const text of ["一步一步来", "等我三分钟", "今天 12 月 18 日", "这显卡 5090 要一万六", "哈哈哈", "第 3 张图好看"]) {
    assert.equal(scan.isCandidate(text), false, text);
  }
});

test("seconds count only when the words give them", () => {
  assert.equal(scan.saysSeconds("差不多 2s/it", 2), true);
  assert.equal(scan.saysSeconds("能跑 4it/s", 0.25), true);
  assert.equal(scan.saysSeconds("2-3s一步", 2.5), true);
  assert.equal(scan.saysSeconds("2000 步花了 40 分钟", 1.2), true);
  assert.equal(scan.saysSeconds("一分钟一张", 60), true);
  assert.equal(scan.saysSeconds("大概 13 秒一张", 7), false);
});

test("what people type becomes one name per card and model, and a size in megapixels", () => {
  assert.deepEqual(["4070tis", "4070 ti super", "rtx4070 Ti S"].map(gpuName), ["4070 Ti Super", "4070 Ti Super", "4070 Ti Super"]);
  assert.deepEqual(["5090d", "3080", "A100", "4080s", "3060 12g", ""].map(gpuName), ["5090 D", "3080", "A100", "4080 Super", "3060", ""]);
  assert.deepEqual(["阿尼玛", "anima2.9b", "MOSS", "某个新模型"].map(modelName), ["Anima", "Anima", "MOSS-Image", "某个新模型"]);
  assert.deepEqual(["base模型", "官模base1", "k2turbo", "flue2 4b", "illustrous"].map(modelName), ["", "", "Krea 2", "FLUX.2 Klein", "Illustrious XL"]);
  assert.equal(scan.megapixelsOf("1024"), 1);
  assert.equal(scan.megapixelsOf("512 1024"), 0.5);
  assert.equal(scan.megapixelsOf("2mp"), 2);
  assert.equal(scan.megapixelsOf("150w分辨率"), 1.5);
  assert.equal(scan.megapixelsOf("很大"), null);
});

const LINES = [
  { rowId: "1", sentAt: 1, speaker: "甲", uin: "1", text: "你什么卡" },
  { rowId: "2", sentAt: 2, speaker: "乙", uin: "2", text: "4070tis 炼 anima" },
  { rowId: "3", sentAt: 3, speaker: "乙", uin: "2", text: "bs2 1024 大概 3.7s一步" },
];
const TALK = { groupId: "9", groupName: "群", lines: LINES };

test("a report keeps what the talk says and loses what it does not", () => {
  const kept = checkedRecipe({ line: 3, kind: "train", model: "anima", gpu: "4070tis", batch: 2, resolution: "1024", secondsPerStep: 3.7, vramGb: 14, rank: 32, learningRate: "1e-4", optimizer: "AdamW" }, TALK);
  assert.equal(kept.rowId, "3");
  assert.deepEqual([kept.model, kept.gpu, kept.batch, kept.secondsPerStep], ["anima", "4070tis", 2, 3.7]);
  assert.deepEqual([kept.vramGb, kept.rank, kept.learningRate, kept.optimizer], [null, null, "", ""], "none of these was said");
  assert.equal(checkedRecipe({ line: 3, kind: "train", model: "anima", secondsPerStep: 9 }, TALK), null, "an invented speed leaves nothing worth a row");
  assert.equal(checkedRecipe({ line: 3, kind: "train", gpu: "5090", secondsPerStep: 3.7 }, TALK), null, "a speed without a card or model compares with nothing");
  assert.equal(checkedRecipe({ line: 1, kind: "train", model: "anima", secondsPerStep: 3.7 }, TALK), null, "somebody else's number is not this person's");
  assert.equal(checkedRecipe({ line: 8, kind: "train", model: "anima", secondsPerStep: 3.7 }, TALK), null);
  assert.equal(checkedRecipe({ line: 3, kind: "other", model: "anima", secondsPerStep: 3.7 }, TALK), null);
});

test("only groups an AI may read are sent, and a message is asked about once", async (t) => {
  const db = openDb(t);
  talk(db, "1", START, [["2", "4070tis 炼 anima"], ["2", "3.7s一步"]]);
  talk(db, "2", START, [["3", "3060 炼 anima 10s一步"]]);
  const { prompts, client } = await startMock(t, [{ reports: [{ talk: 1, line: 2, kind: "train", model: "anima", gpu: "4070tis", secondsPerStep: 3.7 }] }]);
  const result = await collectRecipes(db, client, { groupIds: ["1"], now: NOW });
  assert.deepEqual([result.done, result.found, result.failed], [1, 1, 0]);
  assert.deepEqual(prompts[0].talks.map((item) => item.group), ["炼丹群1"]);
  assert.deepEqual(listRecipes(db).map((item) => [item.model, item.gpu, item.secondsPerStep, item.groupName]), [["Anima", "4070 Ti Super", 3.7, "炼丹群1"]]);
  assert.equal((await collectRecipes(db, client, { groupIds: ["1"], now: NOW })).total, 0);
  assert.equal(prompts.length, 1);
});

test("a group that is read later still has its old messages looked at", async (t) => {
  const db = openDb(t);
  talk(db, "1", START, [["2", "4070 炼 anima 3.7s一步"]]);
  talk(db, "2", START, [["3", "3060 炼 anima 10s一步"]]);
  const { client } = await startMock(t, [{ reports: [] }]);
  await collectRecipes(db, client, { groupIds: ["1"], now: START + 90 * 86400 });
  assert.equal(pendingTalks(db, ["1", "2"]).length, 1);
  assert.equal(pendingTalks(db, ["2"])[0].groupId, "2");
});

test("an answer that cannot be read is asked again, three times at most", async (t) => {
  const db = openDb(t);
  talk(db, "1", START, [["2", "4070 炼 anima 3.7s一步"]]);
  const { client } = await startMock(t, Array.from({ length: 12 }, () => ({ nothing: true })));
  for (let run = 0; run < 3; run += 1) {
    assert.equal(pendingTalks(db, ["1"]).length, 1);
    assert.equal((await collectRecipes(db, client, { groupIds: ["1"], now: NOW })).failed, 1);
  }
  assert.equal(pendingTalks(db, ["1"]).length, 0);
});

test("a wrong row can be taken off and brought back", async (t) => {
  const db = openDb(t);
  talk(db, "1", START, [["2", "4070 炼 anima 3.7s一步"]]);
  const { client } = await startMock(t, [{ reports: [{ talk: 1, line: 1, kind: "train", model: "anima", gpu: "4070", secondsPerStep: 3.7 }] }]);
  await collectRecipes(db, client, { groupIds: ["1"], now: NOW });
  const [{ id }] = listRecipes(db);
  assert.equal(setHidden(db, { id, hidden: true }), true);
  assert.equal(listRecipes(db).length, 0);
  setHidden(db, { id, hidden: false });
  assert.equal(listRecipes(db).length, 1);
});
