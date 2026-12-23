"use strict";

// The 炼丹配方 job (started by src/server/recipe_ops.js):
//   node src/recipe_run.js <output.json>
// Saved after every answered call, so stopping halfway keeps what was found.

const fs = require("node:fs");
const path = require("node:path");
const messageStore = require("./message_store");
const { ensureBriefingSchema } = require("./briefing_store");
const { ensureUsageSchema, recordUsage } = require("./llm_usage");
const { createClient, setUsageRecorder } = require("./llm_summarizer");
const { resolveLlmRoute, markGrokUnavailable } = require("./llm_route");
const { loadConfig } = require("./server/toolkit_state");
const { readGroups } = require("./group_levels");
const { lowerOwnPriority } = require("./platform");
const { collectRecipes } = require("./recipe_engine");
const { ensureRecipeSchema } = require("./recipe_store");

const STORE_PATH = path.join(__dirname, "..", "store", "messages.db");

const main = async () => {
  const [outputJson] = process.argv.slice(2);
  const config = loadConfig();
  lowerOwnPriority();
  const route = await resolveLlmRoute(config);
  const client = createClient(route.primary, { fallback: route.fallback, onFallback: (error) => markGrokUnavailable(error) });
  const db = ensureRecipeSchema(ensureUsageSchema(ensureBriefingSchema(messageStore.openStore(STORE_PATH))));
  setUsageRecorder((entry) => recordUsage(db, entry));
  try {
    const result = await collectRecipes(db, client, {
      groupIds: readGroups(config.watchlist),
      now: Math.floor(Date.now() / 1000),
      progress: ({ done, total, found }) => console.log(`recipes ${done}/${total} ${found}`),
    });
    if (result.failed > 0 && result.failed === result.done) {
      throw new Error(result.error);
    }
    fs.writeFileSync(outputJson, `${JSON.stringify(result)}\n`, "utf8");
  } finally {
    setUsageRecorder(null);
    db.close();
  }
};

main().catch((error) => {
  console.error(`recipe_run failed: ${error.message}`);
  process.exit(1);
});
