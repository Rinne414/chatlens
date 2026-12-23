"use strict";

// The AI part of a background round, run the way the console runs it: its own
// process, in a copy of the program with its own config and store, against a
// local stand-in for the AI service.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const messageStore = require("../src/message_store");
const { ensureBriefingSchema } = require("../src/briefing_store");

const ROOT = path.join(__dirname, "..");
const HOUR = 3600;

const startMock = (t) => new Promise((resolve) => {
  const prompts = [];
  const topic = { title: "重要的事", summary: "讨论", importance: "high", messageCountEstimate: 3, details: [], evidence: [] };
  const answer = { ok: true, items: [], summary: "摘要", topics: [topic], newThings: [], qa: [], timeline: [], uncategorized: [], links: [] };
  const server = http.createServer((request, response) => {
    const parts = [];
    request.on("data", (part) => parts.push(part));
    request.on("end", () => {
      prompts.push(Buffer.concat(parts).toString("utf8"));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(answer) } }] }));
    });
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1", () => resolve({ prompts, url: `http://127.0.0.1:${server.address().port}/v1` }));
});

const makeCopy = (t, { url, watchlist }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chatlens-round-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, "src"), path.join(root, "src"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(root, "package.json"));
  for (const name of ["config", "store"]) {
    fs.mkdirSync(path.join(root, name));
  }
  fs.writeFileSync(path.join(root, "config", "defaults.json"), JSON.stringify({ watchlist, llm: { baseUrl: url, model: "m", apiKeyEnv: "CHATLENS_TEST_KEY" } }));
  return root;
};

const fillStore = (root, now) => {
  const db = ensureBriefingSchema(messageStore.openStore(path.join(root, "store", "messages.db")));
  for (const groupId of ["1", "2", "3"]) {
    const start = now - 5 * HOUR;
    const messages = Array.from({ length: 40 }, (_, index) => ({
      groupId, rowId: `${groupId}${100 + index}`, msgSeq: `${index}`, sentAt: start + index * 10, senderUin: "222", senderName: "Alice", text: `群${groupId}的话 ${index}`, isSelf: false, atUins: [], atAll: false, replyTo: null,
    }));
    messageStore.ingestExport(db, { groupIds: [groupId], groupNames: {}, startUnix: start, endUnix: now, coveredFromUnix: start, messages, mediaMessages: [] }, `run-${groupId}`);
  }
  db.close();
};

const runRound = (root, now) => new Promise((resolve, reject) => {
  const code = `require("./src/pipeline/refresh_run").runBriefing({ config: require("./src/server/toolkit_state").loadConfig(), groupIds: ["1", "2", "3"], now: ${now}, force: true })
    .then((result) => console.log("RESULT " + JSON.stringify(result)))
    .catch((error) => { console.error(error); process.exit(1); });`;
  // The packages come from the real folder: a link inside the copy could be followed when it is deleted.
  const child = spawn(process.execPath, ["-e", code], { cwd: root, env: { ...process.env, NODE_PATH: path.join(ROOT, "node_modules"), CHATLENS_TEST_KEY: "k" }, windowsHide: true });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  child.on("error", reject);
  child.on("close", () => {
    const line = output.split(/\r?\n/u).find((item) => item.startsWith("RESULT "));
    return line === undefined ? reject(new Error(output.slice(-2000))) : resolve(JSON.parse(line.slice(7)));
  });
});

test("a round summarizes 细读 and 只看大事 groups and never sends a word of a 只收图 one", async (t) => {
  const now = Math.floor(Date.now() / 1000);
  const mock = await startMock(t);
  const root = makeCopy(t, { url: mock.url, watchlist: [{ groupId: "1", name: "一" }, { groupId: "2", name: "二", level: "brief" }, { groupId: "3", name: "三", level: "pictures" }] });
  fillStore(root, now);

  const result = await runRound(root, now);

  assert.equal(result.map.done, 2);
  assert.equal(result.reduce.updated, 2);
  assert.ok(mock.prompts.some((prompt) => prompt.includes("群1的话")));
  assert.ok(mock.prompts.some((prompt) => prompt.includes("群2的话")));
  assert.equal(mock.prompts.some((prompt) => prompt.includes("群3的话")), false);
});
