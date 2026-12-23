"use strict";

// 年度回顾: the numbers are counted from the stored messages, the stories are
// written only from groups an AI may read and point back at the chat.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const store = require("../src/briefing_store");
const { ensureDigestSchema, saveDigest } = require("../src/digest_store");
const { collectYear, phraseOf } = require("../src/year_stats");
const { materialOf, topicsShown, writeStory } = require("../src/year_engine");
const { ensureYearSchema, getYear, saveStats, saveStory } = require("../src/year_store");
const { createClient } = require("../src/llm_summarizer");

const at = (text) => Date.parse(`${text}+08:00`) / 1000;
const ME = "999";

const openDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatlens-year-"));
  const db = ensureYearSchema(ensureDigestSchema(store.ensureBriefingSchema(messageStore.openStore(path.join(dir, "messages.db")))));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return db;
};

let row = 100;
const say = (sentAt, senderUin, text, { senderName = `人${senderUin}`, isSelf = false, atUins = [], replyTo = null } = {}) => {
  row += 1;
  return { rowId: String(row), msgSeq: String(row), sentAt, senderUin, senderName, text, isSelf, atUins, atAll: false, replyTo };
};

const ingest = (db, groupId, messages) => messageStore.ingestExport(db, {
  groupIds: [groupId], groupNames: { [groupId]: `群${groupId}` }, startUnix: messages[0].sentAt, endUnix: messages.at(-1).sentAt + 1, coveredFromUnix: messages[0].sentAt,
  messages: messages.map((message) => ({ ...message, groupId })), mediaMessages: [],
}, `run-${groupId}-${messages[0].rowId}`);

const count = (db, options = {}) => collectYear(db, { year: 2026, myUins: [ME], ...options });

test("a year is cut at midnight in Beijing, and an empty one has no review", (t) => {
  const db = openDb(t);
  assert.equal(count(db), null);
  ingest(db, "1", [say(at("2025-12-31T23:59:59"), "1", "去年的"), say(at("2026-01-01T00:00:00"), "1", "今年的"), say(at("2026-12-31T23:59:59"), "2", "最后一句"), say(at("2027-01-01T00:00:00"), "2", "明年的")]);
  const stats = count(db);
  assert.equal(stats.messages, 2);
  assert.deepEqual(stats.days, [["2026-01-01", 1], ["2026-12-31", 1]]);
});

test("the busiest day and hour, and who talks at night", (t) => {
  const db = openDb(t);
  ingest(db, "1", [say(at("2026-08-01T10:00:00"), "1", "早")]);
  ingest(db, "2", [
    say(at("2026-08-02T03:00:00"), "2", "睡不着", { senderName: "旧名字" }),
    say(at("2026-08-02T03:10:00"), "2", "还是睡不着", { senderName: "夜猫子" }),
    say(at("2026-08-02T05:00:00"), "3", "起床了"),
  ]);
  const stats = count(db);
  assert.deepEqual(stats.busiestDay, { day: "2026-08-02", count: 3 });
  assert.deepEqual(stats.busiestHour, { groupId: "2", name: "群2", startUnix: at("2026-08-02T03:00:00"), count: 2 });
  assert.deepEqual(stats.nightOwls, [{ uin: "2", name: "夜猫子", count: 2 }], "the newest name; five o'clock is morning");
});

test("a chain is different people saying the same thing in a row", (t) => {
  const db = openDb(t);
  const start = at("2026-08-01T12:00:00");
  ingest(db, "1", [
    ...["1", "2", "3", "4", "5", "6"].map((uin, index) => say(start + index, uin, "开源是好文明")),
    say(start + 10, "1", "别的"),
    ...Array.from({ length: 9 }, (_, index) => say(start + 20 + index, "7", "一个人刷屏")),
  ]);
  const stats = count(db);
  assert.deepEqual(stats.chains.map((chain) => [chain.text, chain.people, chain.name]), [["开源是好文明", 6, "群1"]]);
});

test("a phrase belongs to everyone only when many said it; plain answers and bot commands are left out", (t) => {
  const db = openDb(t);
  const start = at("2026-08-01T12:00:00");
  const everyone = (text) => Array.from({ length: 90 }, (_, index) => say(start + index, String(1000 + index), text));
  ingest(db, "1", [...everyone("难绷"), ...everyone("是的"), ...everyone("nt_1"), ...Array.from({ length: 200 }, (_, index) => say(start + 500 + index, "1", "饿啊"))]);
  assert.deepEqual(count(db).phrases.map((phrase) => [phrase.text, phrase.count]), [["难绷", 90]]);
  assert.equal(phraseOf("?"), "？");
  assert.equal(phraseOf("/汪汪"), null);
});

test("what I did: my messages, whom I answered, who answered me", (t) => {
  const db = openDb(t);
  const start = at("2026-08-01T22:00:00");
  ingest(db, "1", [
    say(start, "1", "在吗", { atUins: [ME] }),
    say(start + 1, ME, "在", { isSelf: true, replyTo: { uin: "1", seq: "1" } }),
    say(start + 2, "1", "好", { replyTo: { uin: ME, seq: "2" } }),
  ]);
  const { me, talkers } = count(db);
  assert.equal(me.messages, 1);
  assert.equal(me.hours[22], 1);
  assert.equal(me.at, 1);
  assert.deepEqual([me.repliedTo.uin, me.repliedTo.count, me.repliedBy.uin, me.repliedBy.count], ["1", 1, "1", 1]);
  assert.deepEqual(talkers.map((person) => person.uin), ["1"], "I am not in the ranking of the others");
});

const addTopic = (db, groupId, start, title) => {
  const messages = [say(start, "1", "a"), say(start + 60, "2", "b")];
  ingest(db, groupId, messages);
  const id = store.insertChunk(db, { groupId, startSentAt: start, endSentAt: start + 60, firstRowId: messages[0].rowId, lastRowId: messages[1].rowId, messageCount: 2, createdAt: start });
  store.saveChunkResult(db, id, { detail: "detailed", partial: { summary: "s", topics: [{ title, summary: "讲了一阵", importance: "high", messageCountEstimate: 20 }], newThings: [], qa: [], uncategorized: [], links: [] } });
};

const startMock = (t, answer) => new Promise((resolve) => {
  const prompts = [];
  const server = http.createServer((request, response) => {
    const parts = [];
    request.on("data", (part) => parts.push(part));
    request.on("end", () => {
      prompts.push(JSON.parse(Buffer.concat(parts).toString("utf8")).messages[1].content);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(answer) } }] }));
    });
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1", () => resolve({ prompts, client: createClient({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "k", model: "m", detail: "standard" }) }));
});

test("the stories come from groups an AI may read and point back at the chat", async (t) => {
  const db = openDb(t);
  addTopic(db, "1", at("2026-08-05T12:00:00"), "八月的梗");
  addTopic(db, "1", at("2026-09-05T12:00:00"), "九月的事");
  addTopic(db, "2", at("2026-08-06T12:00:00"), "只收图的群");
  const chunks = new Map(db.prepare("SELECT group_id AS groupId, chunk_id AS id FROM summary_chunks ORDER BY chunk_id DESC").all().map((chunk) => [chunk.groupId, chunk.id]));
  const digest = (day, inputKey, headline) => saveDigest(db, { kind: "day", period: day, startUnix: 1, endUnix: 2, inputKey, detail: "detailed", model: "m", summary: { headline }, generatedAt: 3, complete: true });
  digest("2026-08-05", `${chunks.get("1")}d`, "一个群的一天");
  digest("2026-08-06", `${chunks.get("1")}d,${chunks.get("2")}`, "两个群的一天");
  const material = materialOf(db, 2026, ["1"]);
  assert.deepEqual(material.headlines.map((item) => item.headline), ["一个群的一天"], "a day's headline speaks of every group in it");
  assert.deepEqual(topicsShown(material).map((month) => [month.month, month.topics.map((topic) => topic.title)]), [["2026-08", ["八月的梗"]], ["2026-09", ["九月的事"]]]);
  const { prompts, client } = await startMock(t, {
    months: [{ month: "2026-08", title: "大家都在玩梗", story: "从一句话开始。", refs: [1, 1, 99] }, { month: "2026-05", title: "没有的月份", story: "编的", refs: [] }],
    jokes: [{ name: "八月的梗", what: "谁都接得上", refs: [1] }, { name: "没说明白", what: "" }],
  });
  const story = await writeStory(client, { year: 2026, material });
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /只收图的群|两个群的一天/u);
  assert.deepEqual(story.months.map((month) => [month.month, month.places.map((place) => place.groupId)]), [["2026-08", ["1"]]]);
  assert.deepEqual(story.jokes.map((joke) => joke.name), ["八月的梗"]);
});

test("counting again keeps the stories already written", (t) => {
  const db = openDb(t);
  saveStats(db, { year: 2026, madeAt: 1, stats: { messages: 1 } });
  assert.equal(getYear(db, 2026).story, null);
  saveStory(db, { year: 2026, story: { months: [], jokes: [] } });
  saveStats(db, { year: 2026, madeAt: 2, stats: { messages: 2 } });
  assert.deepEqual([getYear(db, 2026).stats.messages, getYear(db, 2026).story], [2, { months: [], jokes: [] }]);
  assert.equal(getYear(db, 2025), null);
});
