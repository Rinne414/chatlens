"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const briefingStore = require("../src/briefing_store");
const review = require("../src/review_store");

// Beijing wall clock -> unix seconds (UTC+8, no DST).
const beijing = (year, month, day, hour, minute = 0) => Date.UTC(year, month - 1, day, hour - 8, minute) / 1000;
const NOW = beijing(2026, 9, 24, 20);

const message = (groupId, rowId, sentAt, text) => ({
  groupId, rowId: String(rowId), msgSeq: String(rowId), sentAt,
  senderUin: "222", senderName: "Alice", text, isSelf: false, atUins: [], atAll: false, replyTo: null,
});

const PARTIAL = {
  summary: "讨论 Qwen Image 的 int8 精度",
  topics: [{ title: "Qwen Image int8 CLIP 问题", summary: "int8 导致构图偏移", importance: "high", details: ["换 bf16 就好"] }],
  newThings: [
    { kind: "model", name: "Qwen Image", detail: "图像模型", hkt: "2026-09-22 10:12:00" },
    { kind: "tool", name: "前一天的东西", detail: "不该出现在 22 日", hkt: "2026-09-21 23:59:00" },
  ],
  qa: [{ question: "5070ti 能跑吗？", answer: "能", resolved: true, hkt: "2026-09-22 10:15:00" }],
  timeline: [{ start: "2026-09-22 10:10", end: "2026-09-22 10:19", title: "int8 讨论", summary: "换 bf16 解决" }],
  links: [],
};

// Group 1001: 30 messages on 09-22 from 10:00 (rows 100-129) with rows
// 110-119 already summarized, plus 10 fresh ones on 09-24. Group 2002: five
// messages on 09-22 afternoon.
const seed = () => {
  const db = briefingStore.ensureBriefingSchema(
    messageStore.openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "review-")), "messages.db")),
  );
  const morning = beijing(2026, 9, 22, 10);
  const messages = [
    ...Array.from({ length: 30 }, (_, index) => message("1001", 100 + index, morning + index * 60, `画图 ${index}`)),
    ...Array.from({ length: 10 }, (_, index) => message("1001", 500 + index, beijing(2026, 9, 24, 18) + index * 60, `今天 ${index}`)),
    ...Array.from({ length: 5 }, (_, index) => message("2002", 700 + index, beijing(2026, 9, 22, 15) + index * 60, `Flux 模型 100% 好用 ${index}`)),
  ];
  messageStore.ingestExport(db, {
    groupIds: ["1001", "2002"],
    groupNames: { 1001: "画图群", 2002: "闲聊群" },
    startUnix: beijing(2026, 9, 20, 0),
    endUnix: NOW,
    coveredFromUnix: beijing(2026, 9, 20, 0),
    messages,
    mediaMessages: [],
  }, "run");
  const chunkId = briefingStore.insertChunk(db, {
    groupId: "1001",
    startSentAt: morning + 10 * 60,
    endSentAt: morning + 19 * 60,
    firstRowId: "110",
    lastRowId: "119",
    messageCount: 10,
    createdAt: NOW - 3 * 86400,
  });
  briefingStore.saveChunkResult(db, chunkId, { partial: PARTIAL });
  // The live briefing window began yesterday evening.
  briefingStore.setState(db, "briefing_since", NOW - 86400);
  return db;
};

test("dayBounds maps a Beijing date to its unix range and rejects bad dates", () => {
  assert.deepEqual(review.dayBounds("2026-09-24"), { start: beijing(2026, 9, 24, 0), end: beijing(2026, 9, 25, 0) });
  assert.throws(() => review.dayBounds("2026-02-30"), /无效/u);
  assert.throws(() => review.dayBounds("24/09/2026"), /格式/u);
  assert.equal(review.hktToUnix("2026-09-22 10:12"), beijing(2026, 9, 22, 10, 12));
  assert.equal(review.hktToUnix("not a time"), null);
});

test("tagCoverage compares row ids numerically across a digit rollover", () => {
  const at = 1000;
  const messages = [
    { sentAt: at, rowId: "9999998" },
    { sentAt: at, rowId: "9999999" },
    { sentAt: at, rowId: "10000000" },
    { sentAt: at + 1, rowId: "10000001" },
  ];
  const chunks = [{ startSentAt: at, firstRowId: "9999999", endSentAt: at, lastRowId: "10000000", status: "done" }];
  const tags = review.tagCoverage(messages, chunks);
  assert.deepEqual(tags, [null, "done", "done", null]);
  assert.deepEqual(review.uncoveredRuns(messages, tags).map((run) => run.map((item) => item.rowId)), [["9999998"], ["10000001"]]);
});

test("tagCoverage tells apart real 19-digit QQ ids of one second (a double cannot)", () => {
  const at = 1790700000;
  // Real ids of one second differ in the last digits; as doubles all three are equal.
  const messages = [
    { sentAt: at, rowId: "7552461346541412001" },
    { sentAt: at, rowId: "7552461346541412002" },
    { sentAt: at, rowId: "7552461346541412003" },
  ];
  assert.equal(Number(messages[0].rowId), Number(messages[2].rowId));
  const chunks = [{ startSentAt: at, firstRowId: "7552461346541412002", endSentAt: at, lastRowId: "7552461346541412002", status: "done" }];
  const tags = review.tagCoverage(messages, chunks);
  assert.deepEqual(tags, [null, "done", null]);
  assert.deepEqual(review.uncoveredRuns(messages, tags).map((run) => run.map((item) => item.rowId)), [["7552461346541412001"], ["7552461346541412003"]]);
});

test("calendar reports volume per day and which days have AI summaries", () => {
  const db = seed();
  const result = review.calendar(db, { fromDay: "2026-09-20", toDay: "2026-09-24" });
  assert.equal(result.firstDay, "2026-09-22");
  assert.equal(result.lastDay, "2026-09-24");
  assert.deepEqual(result.days, [
    { day: "2026-09-22", textMessages: 35, mediaMessages: 0, groups: 2, summarized: true },
    { day: "2026-09-24", textMessages: 10, mediaMessages: 0, groups: 1, summarized: false },
  ]);
  db.close();
});

test("dayReview assembles a day from cached summaries without calling AI", () => {
  const db = seed();
  const day = review.dayReview(db, { day: "2026-09-22", now: NOW });
  assert.deepEqual(day.totals, { groups: 2, textMessages: 35, mediaMessages: 0, readable: 35, summarized: 10, queued: 0, uncovered: 25, backfillable: 25 });
  const drawing = day.groups.find((group) => group.groupId === "1001");
  assert.equal(drawing.name, "画图群");
  assert.equal(drawing.sections.length, 1);
  assert.equal(drawing.sections[0].timeline[0].startSentAt, beijing(2026, 9, 22, 10, 10));
  // Items stamped with another day are left out of this day's view.
  assert.deepEqual(day.highlights.newThings.map((item) => [item.name, item.groupName]), [["Qwen Image", "画图群"]]);
  assert.equal(day.highlights.qa.length, 1);
  db.close();
});

test("a 只收图 group has nothing waiting to be summarized", () => {
  const db = seed();
  const options = { day: "2026-09-22", now: NOW, noAiGroups: ["1001"] };
  const day = review.dayReview(db, options);
  assert.deepEqual([day.totals.readable, day.totals.summarized, day.totals.uncovered, day.totals.backfillable], [15, 10, 5, 5]);
  assert.deepEqual(review.planBackfill(db, options).map((plan) => plan.groupId), ["2002"]);
  assert.deepEqual(review.backfillDay(db, options), { chunks: 1, messages: 5 });
  db.close();
});

test("pieces every attempt failed on are missing, not queued, and can be tried again", () => {
  const db = seed();
  const choice = { day: "2026-09-22", groupIds: ["2002"] };
  review.backfillDay(db, { ...choice, now: NOW });
  const { chunkId } = db.prepare("SELECT chunk_id AS chunkId FROM summary_chunks WHERE group_id = '2002'").get();
  assert.deepEqual(review.summaryCounts(db, choice), { messages: 5, summarized: 0, queued: 5, missing: 0 });
  for (let attempt = 0; attempt < briefingStore.MAX_CHUNK_ATTEMPTS; attempt += 1) {
    briefingStore.saveChunkResult(db, chunkId, { error: "bad answer" });
  }
  assert.deepEqual(review.summaryCounts(db, choice), { messages: 5, summarized: 0, queued: 0, missing: 5 });
  assert.equal(review.retryGivenUp(db, choice), 1);
  assert.deepEqual(review.summaryCounts(db, choice), { messages: 5, summarized: 0, queued: 5, missing: 0 });
  db.close();
});

test("backfill turns only uncovered, pre-live messages into chunks, once", () => {
  const db = seed();
  const plans = review.planBackfill(db, { day: "2026-09-22", now: NOW });
  // 1001 splits around the summarized rows 110-119; 2002 is one run.
  assert.deepEqual(plans.map((plan) => [plan.groupId, plan.firstRowId, plan.lastRowId, plan.messageCount]), [
    ["1001", "100", "109", 10],
    ["1001", "120", "129", 10],
    ["2002", "700", "704", 5],
  ]);
  assert.deepEqual(review.backfillDay(db, { day: "2026-09-22", now: NOW }), { chunks: 3, messages: 25 });
  const after = review.dayReview(db, { day: "2026-09-22", now: NOW });
  assert.equal(after.totals.queued, 25);
  assert.equal(after.totals.uncovered, 0);
  assert.deepEqual(review.backfillDay(db, { day: "2026-09-22", now: NOW }), { chunks: 0, messages: 0 });

  // Today's messages are the live chunker's; backfill leaves them alone.
  const today = review.dayReview(db, { day: "2026-09-24", now: NOW });
  assert.equal(today.totals.uncovered, 10);
  assert.equal(today.totals.backfillable, 0);
  assert.deepEqual(review.planBackfill(db, { day: "2026-09-24", now: NOW }), []);
  db.close();
});

test("search finds topics in cached summaries and raw messages, by day", () => {
  const db = seed();
  const topic = review.search(db, { query: "qwen  INT8" });
  assert.deepEqual(topic.terms, ["qwen", "int8"]);
  assert.deepEqual(topic.summaries.items.map((hit) => [hit.kind, hit.title, hit.groupName, hit.day]), [
    ["topic", "Qwen Image int8 CLIP 问题", "画图群", "2026-09-22"],
  ]);
  assert.deepEqual(topic.summaries.byDay, [{ day: "2026-09-22", count: 1 }]);

  const raw = review.search(db, { query: "flux" });
  assert.equal(raw.summaries.total, 0);
  assert.equal(raw.messages.total, 5);
  assert.deepEqual(raw.messages.byDay, [{ day: "2026-09-22", count: 5 }]);
  assert.equal(raw.messages.items[0].groupName, "闲聊群");

  // LIKE wildcards in the query are literal.
  assert.equal(review.search(db, { query: "100%" }).messages.total, 5);
  assert.equal(review.search(db, { query: "_" }).messages.total, 0);
  assert.equal(review.search(db, { query: "   " }).terms.length, 0);
  db.close();
});

test("search keeps to a date range, and a further page brings only the next messages", () => {
  const db = seed();
  // "画图" is in 30 messages on 09-22; "今天" in 10 on 09-24.
  const all = review.search(db, { query: "画图" });
  assert.equal(all.messages.total, 30);
  const range = { fromUnix: beijing(2026, 9, 24, 0), toUnix: beijing(2026, 9, 25, 0) };
  const onlyThe24th = review.search(db, { query: "画图", ...range });
  assert.equal(onlyThe24th.messages.total, 0);
  assert.equal(review.search(db, { query: "今天", ...range }).messages.total, 10);
  // The summary hit (09-22) is outside the range too.
  assert.equal(review.search(db, { query: "int8", ...range }).summaries.total, 0);
  assert.ok(review.search(db, { query: "int8" }).summaries.total > 0);

  const more = review.search(db, { query: "画图", messageOffset: 20, messagesOnly: true });
  assert.equal(more.messages.items.length, 10);
  assert.equal(more.summaries, undefined);
  assert.equal(more.messages.byDay, undefined);
});

test("the two libraries list one kind of note without a search word, and search inside it with one", () => {
  const db = seed();
  // one more stretch with an unanswered question, a thing with a link and two shared links (one not a web address)
  const at = review.dayBounds("2026-09-22").start + 15 * 3600;
  const chunkId = briefingStore.insertChunk(db, { groupId: "2002", startSentAt: at, endSentAt: at + 600, firstRowId: "700", lastRowId: "704", messageCount: 5, createdAt: NOW });
  briefingStore.saveChunkResult(db, chunkId, { partial: {
    summary: "下午闲聊",
    topics: [{ title: "显卡", summary: "聊显卡", importance: "low", details: [] }],
    newThings: [{ kind: "tool", name: "某个工具", detail: "开源的", link: "https://example.com/tool", speaker: "老王", hkt: "2026-09-22 15:02:00" }],
    qa: [{ question: "有人用过 5090 吗？", answer: null, asker: "小雨", answerer: null, resolved: false, hkt: "2026-09-22 15:05:00" }],
    timeline: [],
    links: [{ title: "教程", url: "https://example.com/guide", why: "讲怎么装" }, { title: "坏的", url: "javascript:alert(1)", why: "不是网址" }, { title: "工具的网址", url: "https://example.com/tool", why: "和上面的工具是同一个" }],
  } });

  const qa = review.search(db, { query: "", library: "qa" });
  assert.equal(qa.library, "qa");
  assert.deepEqual(qa.summaries.items.map((hit) => [hit.kind, hit.title, hit.answered, hit.asker]), [
    ["qa", "有人用过 5090 吗？", false, "小雨"],
    ["qa", "5070ti 能跑吗？", true, null],
  ]);
  assert.equal(qa.messages.total, 0, "a library does not search the raw messages");
  assert.deepEqual(review.search(db, { query: "5090", library: "qa" }).summaries.items.map((hit) => hit.title), ["有人用过 5090 吗？"]);

  const resources = review.search(db, { query: "", library: "resource" });
  assert.deepEqual(resources.summaries.items.map((hit) => [hit.kind, hit.title, hit.url]).sort(), [
    ["link", "教程", "https://example.com/guide"],
    ["newThing", "Qwen Image", null],
    ["newThing", "前一天的东西", null],
    ["newThing", "某个工具", "https://example.com/tool"],
  ].sort());
  assert.equal(resources.summaries.items.find((hit) => hit.title === "某个工具").by, "老王");
  // a date range holds for a library too
  const afternoon = review.search(db, { query: "", library: "resource", fromUnix: review.dayBounds("2026-09-22").start + 14 * 3600 });
  assert.deepEqual(afternoon.summaries.items.map((hit) => hit.title).sort(), ["教程", "某个工具"].sort());
  // only the unanswered questions; and a page at a time from an offset
  assert.deepEqual(review.search(db, { query: "", library: "qa", answered: "no" }).summaries.items.map((hit) => hit.title), ["有人用过 5090 吗？"]);
  assert.deepEqual(review.search(db, { query: "", library: "qa", answered: "yes" }).summaries.items.map((hit) => hit.title), ["5070ti 能跑吗？"]);
  const second = review.search(db, { query: "", library: "qa", summaryOffset: 1 });
  assert.deepEqual([second.summaries.total, second.summaries.items.map((hit) => hit.title)], [2, ["5070ti 能跑吗？"]]);
  // without a library an empty search is still nothing, and an unknown library is the ordinary search
  assert.equal(review.search(db, { query: "" }).summaries.total, 0);
  assert.equal(review.search(db, { query: "", library: "nope" }).summaries.total, 0);
  // the ordinary search now also finds a shared link
  assert.ok(review.search(db, { query: "教程" }).summaries.items.some((hit) => hit.kind === "link"));
  db.close();
});

test("with other ways of saying it, any one of the words is enough; without them every typed word is needed", () => {
  const db = seed();
  // the fixture's summary talks about "int8" and never says "量化"
  assert.equal(review.search(db, { query: "量化" }).summaries.total, 0);
  const widened = review.search(db, { query: "量化", also: ["int8", "INT8", "量化", "x"] });
  assert.deepEqual(widened.also, ["int8"], "repeats, the typed word and one-letter words are dropped");
  assert.ok(widened.summaries.total > 0);
  assert.deepEqual(widened.terms, ["量化", "int8"]);
  // raw messages too
  const raw = review.search(db, { query: "没有人说过的词", also: ["flux"] });
  assert.ok(raw.messages.total > 0);
  // nothing typed: the added words alone do not search
  assert.equal(review.search(db, { query: "", also: ["flux"] }).messages.total, 0);
  db.close();
});

test("the AI's other ways of saying it are tidied before use", () => {
  const { cleanTerms } = require("../src/search_expand");
  assert.deepEqual(cleanTerms({ terms: ["LoRA", "lora", " 模型微调 ", "a", "炼丹", "x".repeat(40), "炼丹", null] }, "lora 训练"), ["模型微调", "炼丹"]);
});
