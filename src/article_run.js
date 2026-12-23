"use strict";

// The 写成文章 job (started by src/server/article_ops.js):
//   node src/article_run.js <input.json> <output.json>
// input { groupIds, fromDay, toDay, focus }; the output is the saved article.

const fs = require("node:fs");
const path = require("node:path");
const messageStore = require("./message_store");
const { ensureBriefingSchema } = require("./briefing_store");
const { ensureUsageSchema, recordUsage } = require("./llm_usage");
const { createClient, setUsageRecorder } = require("./llm_summarizer");
const { resolveLlmRoute, markGrokUnavailable } = require("./llm_route");
const { loadConfig } = require("./server/toolkit_state");
const { writeArticle } = require("./article_engine");
const { ensureArticleSchema, saveArticle } = require("./article_store");

const STORE_PATH = path.join(__dirname, "..", "store", "messages.db");

const main = async () => {
  const [inputJson, outputJson] = process.argv.slice(2);
  const input = JSON.parse(fs.readFileSync(inputJson, "utf8"));
  const route = await resolveLlmRoute(loadConfig());
  const client = createClient(route.primary, { fallback: route.fallback, onFallback: (error) => markGrokUnavailable(error) });
  const db = ensureArticleSchema(ensureUsageSchema(ensureBriefingSchema(messageStore.openStore(STORE_PATH))));
  setUsageRecorder((entry) => recordUsage(db, entry));
  try {
    const now = Math.floor(Date.now() / 1000);
    const { groups, ...result } = await writeArticle(db, client, input);
    const id = saveArticle(db, { madeAt: now, fromDay: input.fromDay, toDay: input.toDay, groups, result });
    fs.writeFileSync(outputJson, `${JSON.stringify({ id })}\n`, "utf8");
    console.log(`article done id=${id} sections=${result.sections.length}`);
  } finally {
    setUsageRecorder(null);
    db.close();
  }
};

main().catch((error) => {
  console.error(`article_run failed: ${error.message}`);
  process.exit(1);
});
