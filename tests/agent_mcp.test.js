"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const test = require("node:test");
const messageStore = require("../src/message_store");
const { ensureBriefingSchema } = require("../src/briefing_store");
const { ensureDigestSchema } = require("../src/digest_store");
const { callTool, toolsFor } = require("../src/agent_tools");
const { isAdult, isAdultTalk } = require("../src/adult_words");

const ROOT = path.join(__dirname, "..");
const at = (text) => Math.floor(Date.parse(`${text}+08:00`) / 1000);
const NOW = at("2026-12-20T20:00:00");
const WATCHLIST = [{ groupId: "1", name: "画图群" }, { groupId: "2", name: "闲聊群", level: "brief" }];

const topic = (title, summary, importance = "medium") => ({ title, summary, importance, details: [], evidence: ["某人：原话在这里"] });

const fillStore = (file) => {
  const db = ensureDigestSchema(ensureBriefingSchema(messageStore.openStore(file)));
  const say = (groupId, rowId, sentAt, text) => ({ groupId, rowId, msgSeq: rowId, sentAt, senderUin: "222", senderName: "Alice", text, isSelf: false, atUins: [], atAll: false, replyTo: null });
  const groups = { 1: "画图群", 2: "闲聊群", 3: "没关注的群" };
  messageStore.ingestExport(db, {
    groupIds: Object.keys(groups), groupNames: groups, startUnix: at("2026-12-01T00:00:00"), endUnix: NOW, coveredFromUnix: at("2026-12-01T00:00:00"), mediaMessages: [],
    messages: [say("1", "11", at("2026-12-20T10:00:00"), "今天的 LoRA 炼好了"), say("2", "21", at("2026-12-19T10:00:00"), "吃了吗"), say("3", "31", at("2026-12-20T11:00:00"), "没关注的话")],
  }, "run-1");
  const add = db.prepare("INSERT INTO summary_chunks (group_id, start_sent_at, end_sent_at, first_row_id, last_row_id, message_count, status, partial_json, created_at) VALUES (?, ?, ?, '1', '2', 5, 'done', ?, ?)");
  const note = (groupId, day, partial) => add.run(groupId, at(`${day}T10:00:00`), at(`${day}T11:00:00`), JSON.stringify(partial), NOW);
  note("1", "2026-12-20", { topics: [topic("画风 LoRA 对比", "两版都能用。"), topic("求色图", "有人要图。"), topic("新模型发布", "可以下载了。", "high")], qa: [{ question: "LoRA 要几步", answer: "" }], links: [{ title: "LoRA 教程", url: "https://example.com/a", why: "入门" }], newThings: [] });
  note("2", "2026-12-19", { topics: [topic("晚饭吃什么", "没有结论。", "low")] });
  note("3", "2026-12-20", { topics: [topic("别人的事", "LoRA")] });
  const digest = db.prepare("INSERT INTO period_digests (kind, period, start_unix, end_unix, input_key, detail, model, summary_json, generated_at, complete) VALUES (?, ?, 1, 2, ?, 'standard', 'm', ?, 3, 1)");
  digest.run("day", "2026-12-19", "2", JSON.stringify({ headline: "平静的一天", summary: "没什么事。" }));
  digest.run("day", "2026-12-20", "1d,3d", JSON.stringify({ headline: "也写了没关注的群", summary: "LoRA" }));
  digest.run("week", "2026-12-14", "2026-12-19@3,2026-12-20@3", JSON.stringify({ headline: "这周也写了", summary: "LoRA" }));
  return db;
};

const withContext = (t, extra = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chatlens-agent-"));
  const db = fillStore(path.join(dir, "messages.db"));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, watchlist: WATCHLIST, now: NOW, rawMessages: false, ...extra };
};

test("a day's topics come most important first, adult ones counted and left out, not the chat itself", (t) => {
  const context = withContext(t);
  const day = callTool(context, "read_summaries", {});
  assert.deepEqual(day.topics.map((item) => item.title), ["新模型发布", "画风 LoRA 对比"]);
  assert.equal(day.left_out_adult, 1);
  assert.doesNotMatch(JSON.stringify(day), /原话在这里|今天的 LoRA/u);
  assert.equal(callTool(context, "read_summaries", { include_adult: true }).total, 3);
  assert.equal(callTool(context, "read_summaries", { important_only: true }).total, 1);
  assert.deepEqual(callTool(context, "read_summaries", { from_day: "2026-12-19", to_day: "2026-12-19", group: "闲聊" }).topics.map((item) => item.title), ["晚饭吃什么"]);
});

test("a search goes through topics, questions and links of followed groups only", (t) => {
  const { results } = callTool(withContext(t), "search_summaries", { query: "lora" });
  assert.deepEqual(results.map((item) => item.kind), ["topic", "question", "link"]);
  assert.equal(results[1].summary, "(not answered)");
});

test("a group the user does not follow cannot be read, by name, number or its messages", (t) => {
  const context = withContext(t, { rawMessages: true });
  assert.deepEqual(callTool(context, "list_groups").groups.map((group) => group.name), ["画图群", "闲聊群"]);
  for (const group of ["3", "没关注"]) {
    assert.throws(() => callTool(context, "read_messages", { group }), /No followed group/u);
  }
  assert.doesNotMatch(JSON.stringify(callTool(context, "read_messages", {})), /没关注的话/u);
});

test("a report that also covers a group nobody may read is counted, not shown", (t) => {
  const context = withContext(t);
  assert.deepEqual(callTool(context, "list_reports"), { digests: [{ id: "day:2026-12-19", headline: "平静的一天" }], articles: [], left_out_other_groups: 2 });
  assert.equal(callTool(context, "read_report", { id: "day:2026-12-19" }).summary, "没什么事。");
  assert.throws(() => callTool(context, "read_report", { id: "week:2026-12-14" }), /There is no report/u);
});

test("what a report says about adult things is counted and left out, unless asked for", (t) => {
  const context = withContext(t);
  context.db.prepare("INSERT INTO period_digests (kind, period, start_unix, end_unix, input_key, detail, model, summary_json, generated_at, complete) VALUES ('day', '2026-12-18', 1, 2, '2', 'standard', 'm', ?, 3, 1)")
    .run(JSON.stringify({ headline: "两件事", summary: "有人发色图。", topics: [{ title: "新模型", points: ["能下载了", "有人拿它画 nsfw"], refs: [1] }, { title: "求色图", points: [] }] }));
  assert.deepEqual(callTool(context, "read_report", { id: "day:2026-12-18" }), { headline: "两件事", summary: "", topics: [{ title: "新模型", points: ["能下载了"], refs: [1] }], left_out_adult: 3 });
  assert.equal(callTool(context, "read_report", { id: "day:2026-12-18", include_adult: true }).topics.length, 2);
});

test("a group set to 只收图 is listed but not read", (t) => {
  const context = withContext(t, { rawMessages: true, watchlist: [WATCHLIST[0], { groupId: "2", name: "闲聊群", level: "pictures" }] });
  assert.equal(callTool(context, "list_groups").groups.length, 2);
  assert.throws(() => callTool(context, "read_messages", { group: "闲聊" }), /pictures only/u);
  assert.doesNotMatch(JSON.stringify(callTool(context, "read_messages", { from_day: "2026-12-19" })), /吃了吗/u);
});

test("raw messages are offered only when the user turned them on", (t) => {
  const context = withContext(t);
  assert.equal(toolsFor(context).some((tool) => tool.name === "read_messages"), false);
  assert.throws(() => callTool(context, "read_messages", { group: "画图群" }), /turned off/u);
  assert.equal(callTool({ ...context, rawMessages: true }, "read_messages", { group: "画图群", query: "lora" }).messages[0].text, "今天的 LoRA 炼好了");
});

test("ordinary art talk is not taken for adult talk", () => {
  for (const title of ["角色 LoRA 怎么改衣服和动作", "写完稿之后要不要裸考四六级", "成人高考报名", "胸有成竹的一次训练", "日本子公司裁员", "笔记本子系统装不上"]) {
    assert.equal(isAdult(title), false, title);
  }
  assert.equal(isAdult("昔涟本子链接"), true);
});

/* ---------- the protocol, against the real process ---------- */

const startServer = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chatlens-mcp-"));
  fs.cpSync(path.join(ROOT, "src"), path.join(root, "src"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(root, "package.json"));
  fs.mkdirSync(path.join(root, "config"));
  fs.mkdirSync(path.join(root, "store"));
  const saveConfig = (agent) => fs.writeFileSync(path.join(root, "config", "defaults.json"), JSON.stringify({ watchlist: WATCHLIST, agent }));
  saveConfig({});
  fillStore(path.join(root, "store", "messages.db")).close();
  const child = spawn(process.execPath, [path.join(root, "src", "agent_mcp.js")], { cwd: os.tmpdir(), env: { ...process.env, NODE_PATH: path.join(ROOT, "node_modules") }, windowsHide: true });
  const waiting = [];
  readline.createInterface({ input: child.stdout }).on("line", (line) => waiting.shift()?.(JSON.parse(line)));
  const closed = new Promise((resolve) => {
    child.on("close", resolve);
  });
  t.after(async () => {
    child.stdin.end();
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const send = (line) => new Promise((resolve) => {
    waiting.push(resolve);
    child.stdin.write(`${typeof line === "string" ? line : JSON.stringify({ jsonrpc: "2.0", ...line })}\n`);
  });
  return { send, tell: (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`), saveConfig, child, closed };
};

test("an older client shakes hands, lists the tools and calls one; a switch counts at once; closing ends it", async (t) => {
  const { send, tell, saveConfig, child, closed } = startServer(t);
  const hello = await send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal(hello.result.protocolVersion, "2025-06-18");
  assert.match(hello.result.instructions, /do not do it/u);
  tell({ method: "notifications/initialized" });
  const names = async (id) => (await send({ id, method: "tools/list" })).result.tools.map((tool) => tool.name);
  assert.equal((await names(2)).includes("read_messages"), false);
  saveConfig({ rawMessages: true });
  assert.equal((await names(3)).includes("read_messages"), true);

  const found = await send({ id: 4, method: "tools/call", params: { name: "search_summaries", arguments: { query: "LoRA", from_day: "2026-12-01", to_day: "2026-12-20" } } });
  assert.equal(found.result.isError, false);
  assert.equal(JSON.parse(found.result.content[0].text).total, 3);
  const wrong = await send({ id: 5, method: "tools/call", params: { name: "read_report", arguments: {} } });
  assert.equal(wrong.result.isError, true);
  assert.equal((await send({ id: 6, method: "resources/list" })).error.code, -32601);
  assert.equal((await send("{not json")).error.code, -32700);

  child.stdin.end();
  assert.equal(await closed, 0);
});

test("a 2026-07-28 client is served without a handshake, and told which version to use", async (t) => {
  const { send } = startServer(t);
  const meta = (version) => ({ _meta: { "io.modelcontextprotocol/protocolVersion": version } });
  const discovered = await send({ id: 1, method: "server/discover", params: meta("2026-07-28") });
  assert.deepEqual(discovered.result.supportedVersions, ["2026-07-28"]);
  assert.equal(discovered.result.resultType, "complete");
  const listed = await send({ id: 2, method: "tools/list", params: meta("2026-07-28") });
  assert.equal(listed.result.resultType, "complete");
  assert.equal(typeof listed.result.ttlMs, "number");
  const refused = await send({ id: 3, method: "tools/list", params: meta("2030-01-01") });
  assert.deepEqual([refused.error.code, refused.error.data.supported], [-32022, ["2026-07-28"]]);
});
