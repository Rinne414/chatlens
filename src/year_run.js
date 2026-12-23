"use strict";

// The 年度回顾 job (started by src/server/year_ops.js):
//   node src/year_run.js <input.json> <output.json>
// input { year, storyOnly }. The numbers are saved as soon as they are counted;
// the stories follow when an AI service is set up.

const fs = require("node:fs");
const path = require("node:path");
const messageStore = require("./message_store");
const { ensureBriefingSchema } = require("./briefing_store");
const { ensureDigestSchema } = require("./digest_store");
const { ensureUsageSchema, recordUsage } = require("./llm_usage");
const { createClient, currentModel, setUsageRecorder } = require("./llm_summarizer");
const { isLlmConfigured, resolveLlmRoute, markGrokUnavailable } = require("./llm_route");
const { loadConfig } = require("./server/toolkit_state");
const { readGroups } = require("./group_levels");
const { lowerOwnPriority } = require("./platform");
const { collectYear } = require("./year_stats");
const { materialOf, topicsShown, writeStory } = require("./year_engine");
const { ensureYearSchema, saveStats, saveStory, getYear } = require("./year_store");

const STORE_PATH = path.join(__dirname, "..", "store", "messages.db");

const countYear = (db, { year, config, material }) => {
  console.log("year step=count 0");
  const { uins } = messageStore.getSelfIdentity(db, messageStore.selfUinsFromDataPath(config.ntDbDir));
  const stats = collectYear(db, { year, myUins: uins, progress: (messages) => console.log(`year step=count ${messages}`) });
  if (stats === null) {
    throw new Error(`${year} 年还没有收到消息。`);
  }
  saveStats(db, { year, madeAt: Math.floor(Date.now() / 1000), stats: { ...stats, topics: topicsShown(material) } });
};

const main = async () => {
  const [inputJson, outputJson] = process.argv.slice(2);
  const { year, storyOnly } = JSON.parse(fs.readFileSync(inputJson, "utf8"));
  const config = loadConfig();
  lowerOwnPriority();
  const db = ensureYearSchema(ensureUsageSchema(ensureDigestSchema(ensureBriefingSchema(messageStore.openStore(STORE_PATH)))));
  setUsageRecorder((entry) => recordUsage(db, entry));
  try {
    const material = materialOf(db, year, readGroups(config.watchlist));
    if (storyOnly !== true || getYear(db, year) === null) {
      countYear(db, { year, config, material });
    }
    if (isLlmConfigured(config) && material.months.length > 0) {
      console.log("year step=story 0");
      const route = await resolveLlmRoute(config);
      const client = createClient(route.primary, { fallback: route.fallback, onFallback: (error) => markGrokUnavailable(error) });
      const { phrases } = getYear(db, year).stats;
      const story = await writeStory(client, { year, material, phrases: phrases.map((phrase) => `${phrase.text} ×${phrase.count}`) });
      saveStory(db, { year, story: { ...story, model: currentModel(client) } });
    }
    fs.writeFileSync(outputJson, `${JSON.stringify({ year })}\n`, "utf8");
  } finally {
    setUsageRecorder(null);
    db.close();
  }
};

main().catch((error) => {
  console.error(`year_run failed: ${error.message}`);
  process.exit(1);
});
