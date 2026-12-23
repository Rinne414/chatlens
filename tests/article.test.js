"use strict";

// 写成文章: written from the finished summaries of the chosen groups and days
// only, pointing back at the chat, and honest about what was not summarized.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const store = require("../src/briefing_store");
const articleStore = require("../src/article_store");
const { articleInput, chunksOf, coverageOf, daysOf, writeArticle } = require("../src/article_engine");
const { createClient } = require("../src/llm_summarizer");

const DAY1 = Date.parse("2026-12-18T00:00:00+08:00") / 1000;
const HOUR = 3600;
const CHOICE = { groupIds: ["1", "2"], fromDay: "2026-12-18", toDay: "2026-12-19" };

const openDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatlens-article-"));
  const db = articleStore.ensureArticleSchema(store.ensureBriefingSchema(messageStore.openStore(path.join(dir, "messages.db"))));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
};

let row = 100;
const addPiece = (db, groupId, start, { title, link = null, summarized = true, count = 10 }) => {
  const messages = Array.from({ length: count }, (_, index) => {
    row += 1;
    return { groupId, rowId: String(row), msgSeq: String(row), sentAt: start + index * 60, senderUin: "222", senderName: "Alice", text: `消息 ${index}`, isSelf: false, atUins: [], atAll: false, replyTo: null };
  });
  messageStore.ingestExport(db, { groupIds: [groupId], groupNames: { [groupId]: `群${groupId}` }, startUnix: start, endUnix: start + count * 60, coveredFromUnix: start, messages, mediaMessages: [] }, `run-${groupId}-${start}`);
  if (!summarized) {
    return;
  }
  const id = store.insertChunk(db, { groupId, startSentAt: start, endSentAt: messages.at(-1).sentAt, firstRowId: messages[0].rowId, lastRowId: messages.at(-1).rowId, messageCount: count, createdAt: start });
  store.saveChunkResult(db, id, { detail: "detailed", partial: {
    summary: "s", topics: [{ title, summary: "讲了一阵", importance: "high", details: ["d1", "d2"], evidence: ["Alice：真的好用"] }],
    newThings: link === null ? [] : [{ name: "工具", detail: "新出的", link }], qa: [], uncategorized: [], links: [],
  } });
};

const fill = (db) => {
  addPiece(db, "1", DAY1 + 10 * HOUR, { title: "第一件事", link: "https://example.com/tool" });
  addPiece(db, "2", DAY1 + 30 * HOUR, { title: "第二件事" });
  addPiece(db, "2", DAY1 + 40 * HOUR, { title: "没总结的", summarized: false, count: 7 });
  addPiece(db, "3", DAY1 + 11 * HOUR, { title: "没选的群" });
  addPiece(db, "1", DAY1 - 5 * HOUR, { title: "前一天的事" });
};

const startMock = (t, answer) => new Promise((resolve) => {
  const prompts = [];
  const server = http.createServer((request, response) => {
    const parts = [];
    request.on("data", (part) => parts.push(part));
    request.on("end", () => {
      prompts.push(JSON.parse(JSON.parse(Buffer.concat(parts).toString("utf8")).messages[1].content));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(answer) } }] }));
    });
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1", () => resolve({ prompts, client: createClient({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "k", model: "m", detail: "standard" }) }));
});

test("only the chosen groups and days are used, in the order they happened", (t) => {
  const db = openDb(t);
  fill(db);
  assert.deepEqual(chunksOf(db, CHOICE).map((chunk) => [chunk.ref, chunk.groupName, chunk.partial.topics[0].title]), [[1, "群1", "第一件事"], [2, "群2", "第二件事"]]);
  assert.deepEqual(coverageOf(db, CHOICE), { messages: 27, summarized: 20, queued: 0, missing: 7 });
  // A choice of a thousand years only goes through the days there is something of.
  const ages = { ...CHOICE, fromDay: "1971-01-01", toDay: "2999-12-31" };
  assert.ok(daysOf(db, ages).length <= 5, `${daysOf(db, ages).length} days`);
  assert.deepEqual(daysOf(db, { ...ages, groupIds: ["77"] }), []);
});

test("sections point back at the chat, and invented places and links are dropped", async (t) => {
  const db = openDb(t);
  fill(db);
  const mock = await startMock(t, {
    title: "两天两件事", lead: "先说结论。",
    sections: [
      { heading: "第一件", paragraphs: ["第一段。", "", "第二段。"], refs: [1, 99, 1] },
      { heading: "空的一节", paragraphs: [], refs: [2] },
    ],
    links: [{ name: "工具", url: "https://example.com/tool" }, { name: "编的", url: "https://example.com/made-up" }, { name: "脚本", url: "javascript:alert(1)" }],
  });
  const article = await writeArticle(db, mock.client, { ...CHOICE, groupIds: ["1", "2", "77"], focus: "工具" });
  assert.deepEqual(article.silent, ["77"]);
  assert.deepEqual(article.sections.map((section) => [section.heading, section.paragraphs, section.places.map((place) => [place.groupId, place.startSentAt])]),
    [["第一件", ["第一段。", "第二段。"], [["1", DAY1 + 10 * HOUR]]]]);
  assert.deepEqual(article.links, [{ name: "工具", url: "https://example.com/tool" }]);
  assert.deepEqual(article.groups, [{ groupId: "1", name: "群1" }, { groupId: "2", name: "群2" }]);
  assert.equal(article.coverage.missing, 7);
  assert.match(mock.prompts[0].focus, /工具/u);
  assert.equal(JSON.stringify(mock.prompts[0].input).includes("没选的群"), false);
});

test("nothing summarized in those days is said, not written about", async (t) => {
  const db = openDb(t);
  addPiece(db, "1", DAY1 + HOUR, { title: "x", summarized: false });
  const mock = await startMock(t, {});
  await assert.rejects(writeArticle(db, mock.client, CHOICE), /还没有总结可以写/u);
  assert.equal(mock.prompts.length, 0);
});

test("too much material is thinned out evenly instead of cutting off the last days", (t) => {
  const db = openDb(t);
  for (let hour = 0; hour < 40; hour += 1) {
    addPiece(db, "1", DAY1 + hour * HOUR, { title: `第 ${hour} 小时` });
  }
  const chunks = chunksOf(db, CHOICE);
  const full = articleInput(chunks, 1e9);
  const thin = articleInput(chunks, Math.floor(JSON.stringify(full.parts).length * 0.9));
  assert.deepEqual([full.trimmed, thin.trimmed, thin.parts.length], [false, true, 40]);
  assert.ok(JSON.stringify(thin.parts).length < JSON.stringify(full.parts).length);
});

test("a deleted article leaves the list and can be brought back", (t) => {
  const db = openDb(t);
  const result = { title: "题目", lead: "开头", sections: [], links: [] };
  const id = articleStore.saveArticle(db, { madeAt: DAY1, fromDay: "2026-12-18", toDay: "2026-12-19", groups: [{ groupId: "1", name: "群1" }], result });
  articleStore.setDeleted(db, id, DAY1);
  assert.deepEqual([articleStore.listArticles(db), articleStore.getArticle(db, id)], [[], null]);
  articleStore.setDeleted(db, id, null);
  assert.equal(articleStore.getArticle(db, id).title, "题目");
});
