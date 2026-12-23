"use strict";

// The 帮我接话 job (started by src/server/reply_ops.js):
//   node src/reply_run.js <input.json> <output.json>
// input { groupId, rowId, wish }; writes { options: [{ intent, messages }] }.

const fs = require("node:fs");
const path = require("node:path");
const messageStore = require("./message_store");
const { ensureUsageSchema, recordUsage } = require("./llm_usage");
const { createClient, setUsageRecorder } = require("./llm_summarizer");
const { resolveLlmRoute, markGrokUnavailable } = require("./llm_route");
const { loadConfig } = require("./server/toolkit_state");
const { materialOf, suggestReplies } = require("./reply_help");

const STORE_PATH = path.join(__dirname, "..", "store", "messages.db");

const main = async () => {
  const [inputJson, outputJson] = process.argv.slice(2);
  const { groupId, rowId, wish } = JSON.parse(fs.readFileSync(inputJson, "utf8"));
  const config = loadConfig();
  const db = ensureUsageSchema(messageStore.openStore(STORE_PATH));
  setUsageRecorder((entry) => recordUsage(db, entry));
  try {
    const { uins } = messageStore.getSelfIdentity(db, messageStore.selfUinsFromDataPath(config.ntDbDir));
    const material = materialOf(db, { groupId, rowId, myUins: uins, now: Math.floor(Date.now() / 1000) });
    const route = await resolveLlmRoute(config);
    const client = createClient(route.primary, { fallback: route.fallback, onFallback: (error) => markGrokUnavailable(error) });
    fs.writeFileSync(outputJson, `${JSON.stringify({ options: await suggestReplies(client, { ...material, wish }) })}\n`, "utf8");
  } finally {
    setUsageRecorder(null);
    db.close();
  }
};

main().catch((error) => {
  console.error(`reply_run failed: ${error.message}`);
  process.exit(1);
});
