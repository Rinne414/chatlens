"use strict";

// 关注群分三级: 细读 as before, 只看大事 cheaper and only its important topics,
// 只收图 never reaches the AI.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const store = require("../src/briefing_store");
const levels = require("../src/group_levels");
const levelRun = require("../src/briefing_by_level");
const { buildBriefing } = require("../src/briefing_view");
const { windowTopics } = require("../src/brief_things");
const { profileFor } = require("../src/llm_profiles");
const { createClient } = require("../src/llm_summarizer");
const { railStatus } = require("../src/rail_status");

const NOW = 1_800_000_000;
const HOUR = 3600;
const WATCHLIST = [{ groupId: "1", name: "细读群" }, { groupId: "2", name: "大事群", level: "brief" }, { groupId: "3", name: "图群", level: "pictures" }];
const IDS = WATCHLIST.map((entry) => entry.groupId);

const startMock = () => new Promise((resolve) => {
  const calls = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const prompt = JSON.parse(body.messages[1].content);
      calls.push({ kind: prompt.partials === undefined ? "map" : "merge", maxTokens: body.max_tokens });
      const topic = (title, importance) => ({ title, summary: "讨论", importance, messageCountEstimate: 3, details: [], evidence: [] });
      const content = {
        summary: "摘要",
        topics: [topic("重要的事", "high"), topic("普通的事", "medium")],
        newThings: [{ kind: "model", name: "新模型", detail: "发布", link: "", speaker: "A", hkt: "2027-01-15 08:00" }],
        qa: [], timeline: [], uncategorized: [], links: [],
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(content) } }] }));
    });
  });
  server.listen(0, "127.0.0.1", () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}/v1` }));
});

const openDb = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatlens-levels-"));
  const db = store.ensureBriefingSchema(messageStore.openStore(path.join(dir, "messages.db")));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.setState(db, "briefing_since", NOW - 24 * HOUR);
  return db;
};

// `count` messages per group, one every `step` seconds from `start`.
let nextRow = 1;
const addMessages = (db, groupId, { count, start, step = 10 }) => {
  const messages = Array.from({ length: count }, (_, index) => {
    const rowId = String(nextRow);
    nextRow += 1;
    return { groupId, rowId, msgSeq: rowId, sentAt: start + index * step, senderUin: "222", senderName: "Alice", text: `消息 ${index}`, isSelf: false, atUins: [], atAll: false, replyTo: null };
  });
  messageStore.ingestExport(db, {
    groupIds: [groupId], groupNames: {}, startUnix: start, endUnix: start + count * step, coveredFromUnix: start, messages, mediaMessages: [],
  }, `run-${groupId}-${start}`);
};

const chunksOf = (db, groupId) => db.prepare("SELECT message_count AS n, status FROM summary_chunks WHERE group_id = ? ORDER BY start_sent_at").all(groupId);

test("an entry without a level, or with an unknown one, is read in full", () => {
  assert.equal(levels.levelOf({ groupId: "1" }), "full");
  assert.equal(levels.levelOf("1"), "full");
  assert.equal(levels.levelOf({ groupId: "1", level: "nonsense" }), "full");
  assert.deepEqual(levels.splitByLevel(["3", "1", "2", "9"], WATCHLIST), { full: ["1"], brief: ["2"], pictures: ["3"] }, "9 is not followed: not read at all");
  assert.deepEqual(levels.readGroups([...WATCHLIST, "8"]), ["1", "2", "8"]);
});

test("只收图 never becomes a chunk; 只看大事 waits for bigger ones and is asked at the standard level", async (t) => {
  const mock = await startMock();
  t.after(() => mock.server.close());
  const db = openDb(t);
  const gate = profileFor("detailed").engine;
  for (const groupId of IDS) {
    addMessages(db, groupId, { count: 300, start: NOW - 2 * HOUR });
  }

  levelRun.closeChunks(db, IDS, { watchlist: WATCHLIST, now: NOW, force: false, gate });
  assert.deepEqual(chunksOf(db, "1").map((row) => row.n), [250, 50], "细读 keeps the detailed level's own size");
  assert.deepEqual(chunksOf(db, "2"), [], "300 messages two hours old are not enough yet");
  assert.deepEqual(chunksOf(db, "3"), []);

  // Two hours later the quiet tail of 只看大事 is old enough.
  levelRun.closeChunks(db, IDS, { watchlist: WATCHLIST, now: NOW + 2 * HOUR, force: false, gate });
  assert.deepEqual(chunksOf(db, "2").map((row) => row.n), [300]);
  assert.deepEqual(chunksOf(db, "3"), [], "and 只收图 still costs nothing");

  const client = createClient({ baseUrl: mock.url, apiKey: "k", model: "m", detail: "detailed" });
  const mapped = await levelRun.mapChunks(db, client, { watchlist: WATCHLIST, now: NOW + 2 * HOUR, log: () => {}, gate });
  assert.equal(mapped.done, 3);
  const asked = mock.calls.map((call) => call.maxTokens).sort((left, right) => left - right);
  assert.deepEqual(asked, [profileFor("standard").map.singleMaxTokens, profileFor("detailed").map.singleMaxTokens, profileFor("detailed").map.singleMaxTokens]);
});

// One more finished chunk in every summarized group.
const addDoneChunk = (db, at) => {
  for (const groupId of ["1", "2"]) {
    const id = store.insertChunk(db, { groupId, startSentAt: at, endSentAt: at + 60, firstRowId: String(at), lastRowId: String(at + 1), messageCount: 10, createdAt: at });
    store.saveChunkResult(db, id, { partial: { summary: "s", topics: [{ title: "t", summary: "s", importance: "high", messageCountEstimate: 5, details: [], evidence: [] }], newThings: [], qa: [], timeline: [], uncategorized: [], links: [] }, detail: "detailed" });
  }
};

test("merges are spaced out while nobody reads, and made at once while someone does", async (t) => {
  const mock = await startMock();
  t.after(() => mock.server.close());
  const db = openDb(t);
  const client = createClient({ baseUrl: mock.url, apiKey: "k", model: "m", detail: "detailed" });
  const merge = (now, mergeAtOnce = false) =>
    levelRun.mergeBriefs(db, client, IDS, { watchlist: WATCHLIST, now, force: false, log: () => {}, gate: profileFor("detailed").engine, mergeAtOnce });

  addDoneChunk(db, NOW - 5 * HOUR);
  addDoneChunk(db, NOW - 4 * HOUR);
  assert.equal((await merge(NOW)).updated, 2, "the first merge never waits");

  addDoneChunk(db, NOW);
  const soon = await merge(NOW + HOUR);
  assert.deepEqual([soon.updated, soon.deferred], [0, 2], "an hour later nobody is reading");

  const later = await merge(NOW + 3 * HOUR);
  assert.deepEqual([later.updated, later.deferred], [1, 1], "after two hours 细读 is due, 只看大事 is not");

  const reading = await merge(NOW + 3 * HOUR + 60, true);
  assert.deepEqual([reading.updated, reading.unchanged, reading.deferred], [1, 1, 0], "someone looks: only what has something new is merged");
});

test("the briefing lists only the important topics of a 只看大事 group and nothing of a 只收图 one", (t) => {
  const db = openDb(t);
  const summary = {
    summary: "摘要",
    topics: [{ title: "重要的事", summary: "s", importance: "high", messageCountEstimate: 9 }, { title: "普通的事", summary: "s", importance: "medium", messageCountEstimate: 9 }],
    newThings: [{ kind: "model", name: "新模型", detail: "发布", link: null }],
    qa: [{ question: "怎么装", answer: "看教程", resolved: true }],
  };
  for (const groupId of IDS) {
    addMessages(db, groupId, { count: 10, start: NOW - HOUR });
    store.saveGroupBrief(db, groupId, { windowStart: NOW - 24 * HOUR, chunkKey: "1", updatedAt: NOW, summary });
  }

  const data = buildBriefing({ db, knowledgeDbPath: "", watchlist: WATCHLIST, nowUnix: NOW, hasQqFile: () => false });
  const titles = data.highlights.hotTopics.map((topic) => `${topic.groupId}:${topic.title}`).sort();
  assert.deepEqual(titles, ["1:重要的事", "1:普通的事", "2:重要的事"].sort());
  assert.deepEqual([...new Set(data.highlights.newThings.map((item) => item.groupId))], ["1"]);
  assert.deepEqual([...new Set(data.highlights.qa.map((item) => item.groupId))], ["1"]);

  const byId = new Map(data.groups.map((group) => [group.groupId, group]));
  assert.deepEqual(IDS.map((id) => byId.get(id).level), ["full", "brief", "pictures"]);
  assert.equal(byId.get("2").summary, "摘要", "its own summary is still there to open");
  assert.equal(byId.get("3").summary, null);
  assert.equal(byId.get("3").unsummarized, 0, "nothing of it is waiting for the AI");

  const topics = windowTopics(db, WATCHLIST.map((entry) => ({ ...entry, level: levels.levelOf(entry) })), NOW - 24 * HOUR);
  assert.deepEqual(topics.map((topic) => topic.key).sort(), ["1|重要的事", "1|普通的事", "2|重要的事"].sort());
});

test("the rail knows each group's level", (t) => {
  const db = openDb(t);
  const status = railStatus(db, { watchlist: WATCHLIST, identity: { uins: [], names: [] }, nowUnix: NOW });
  assert.deepEqual(Object.fromEntries(status.groups.map((group) => [group.groupId, group.level])), { 1: "full", 2: "brief", 3: "pictures" });
});

test("looked at within half an hour counts as reading", () => {
  assert.equal(levels.isReading({ at: NOW - 60 }, NOW), true);
  assert.equal(levels.isReading({ at: NOW - 31 * 60 }, NOW), false);
  assert.equal(levels.isReading(null, NOW), false);
});

test("pieces already queued when a group becomes 只收图 are never sent, and wait for it to be read again", async (t) => {
  const mock = await startMock();
  t.after(() => mock.server.close());
  const db = openDb(t);
  const gate = profileFor("detailed").engine;
  const client = createClient({ baseUrl: mock.url, apiKey: "k", model: "m", detail: "detailed" });
  addMessages(db, "1", { count: 300, start: NOW - 2 * HOUR });
  const asFull = [{ groupId: "1", name: "一" }];
  const asPictures = [{ groupId: "1", name: "一", level: "pictures" }];
  levelRun.closeChunks(db, ["1"], { watchlist: asFull, now: NOW, force: true, gate });
  assert.equal(chunksOf(db, "1").length, 2);

  levelRun.applyLevels(db, asPictures);
  const none = await levelRun.mapChunks(db, client, { watchlist: asPictures, now: NOW, log: () => {}, gate });
  assert.deepEqual([none.done, mock.calls.length], [0, 0]);
  assert.equal(store.chunkStatsInWindow(db, 0)[0].queued, 0, "the briefing does not wait for them either");

  levelRun.applyLevels(db, []);
  const unfollowed = await levelRun.mapChunks(db, client, { watchlist: [], now: NOW, log: () => {}, gate });
  assert.equal(unfollowed.done, 0, "no longer following the group does not send them either");

  levelRun.applyLevels(db, asFull);
  const both = await levelRun.mapChunks(db, client, { watchlist: asFull, now: NOW, log: () => {}, gate });
  assert.equal(both.done, 2);
});

test("a level changed in the middle of a round stops the pieces not sent yet", async (t) => {
  const mock = await startMock();
  t.after(() => mock.server.close());
  const db = openDb(t);
  const gate = { ...profileFor("detailed").engine, mapConcurrency: 1 };
  const client = createClient({ baseUrl: mock.url, apiKey: "k", model: "m", detail: "detailed" });
  addMessages(db, "1", { count: 750, start: NOW - 3 * HOUR });
  const watchlist = [{ groupId: "1", name: "一" }];
  levelRun.closeChunks(db, ["1"], { watchlist, now: NOW, force: true, gate });
  const log = (line) => {
    if (line.startsWith("briefing map ok")) {
      levelRun.applyLevels(db, [{ groupId: "1", name: "一", level: "pictures" }]);
    }
  };
  const map = await levelRun.mapChunks(db, client, { watchlist, now: NOW, log, gate });
  assert.deepEqual([map.done, mock.calls.length], [1, 1]);
});
