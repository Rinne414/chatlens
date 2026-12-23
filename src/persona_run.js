"use strict";

// The 角色卡 job (started from a person's page, src/server/persona_ops.js):
//   node src/persona_run.js <input.json> <output.json>
// input { uin, days }. Prints "persona step=<name> <done>/<total>" lines the
// page shows as progress; writes { uin } when the card is saved.

const fs = require("node:fs");
const path = require("node:path");
const messageStore = require("./message_store");
const { ensureBriefingSchema } = require("./briefing_store");
const { ensureUsageSchema, recordUsage } = require("./llm_usage");
const { createClient, currentModel, setUsageRecorder } = require("./llm_summarizer");
const { resolveLlmRoute, markGrokUnavailable } = require("./llm_route");
const { loadConfig } = require("./server/toolkit_state");
const { gather, enough, DEFAULT_DAYS, MIN_OWN_MESSAGES } = require("./persona_material");
const { buildCard, PURPOSE } = require("./persona_card");
const { gatherScenes } = require("./persona_scenes");
const { isAdultTalk } = require("./adult_words");
const { measureStyle, styleRules, reallySaid, sayingsRule } = require("./persona_style");
const { writeRole } = require("./persona_role");
const { tavernCard, roleText } = require("./persona_tavern");
const { blindTest } = require("./persona_blind");
const { ensurePersonaSchema, savePersona } = require("./persona_store");

const DAY = 86400;
const STORE_PATH = path.join(__dirname, "..", "store", "messages.db");

// Fewer than this show no way of talking.
const MIN_SCENES = 6;

// The card as something a model can play, and how well that convinces. The
// card on the page stands without either; the page says what went wrong.
const makeRole = async (client, { card, scenes, name, now, groupName, progress }) => {
  const notTested = { questions: [], asked: 0, spotted: 0 };
  const style = measureStyle(scenes.bursts);
  const sayings = [...new Set([...reallySaid(card.voice.catchphrases, scenes.bursts), ...style.whole])].filter((phrase) => !isAdultTalk(phrase));
  const rules = [...styleRules(style), sayingsRule(sayings)].filter(Boolean);
  if (scenes.scenes.length < MIN_SCENES) {
    return { rules, tavern: null, test: notTested };
  }
  let role = null;
  let tavern = null;
  try {
    progress("role", 0, 1);
    role = await writeRole(client, { card, scenes: scenes.scenes, openers: scenes.openers, rules }, { purpose: PURPOSE });
    tavern = tavernCard({ name, card, role, rules, builtAt: now });
    progress("test", 0, 1);
    const test = await blindTest(client, (said) => roleText(tavern, said), scenes.heldOut, { purpose: PURPOSE, groupName });
    return { rules, reactions: role.reactions, tavern, text: roleText(tavern), test };
  } catch (error) {
    return { rules, reactions: role?.reactions ?? [], tavern, ...(tavern === null ? {} : { text: roleText(tavern) }), test: { ...notTested, error: error.message } };
  }
};

const run = async (db, client, { uin, days: asked }, { now = Math.floor(Date.now() / 1000), log = console.log } = {}) => {
  log("persona step=material 0/1");
  const days = Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_DAYS;
  const scenes = gatherScenes(db, { uin, fromUnix: now - days * DAY, toUnix: now + 60 });
  const material = gather(db, { uin, now, days, heldOut: scenes.heldOut });
  if (!enough(material)) {
    throw new Error(`TA 在这段时间只有 ${material.stats.ownMessages} 条文字发言，不到 ${MIN_OWN_MESSAGES} 条，写不出像样的角色卡。`);
  }
  const progress = (step, done, total) => log(`persona step=${step} ${done}/${total}`);
  const built = await buildCard(client, material, { progress });
  const name = material.names[0] ?? String(uin);
  const nameOf = db.prepare("SELECT name FROM group_names WHERE group_id = ?");
  const role = await makeRole(client, { card: built.card, scenes, name, now, groupName: (groupId) => nameOf.get(groupId)?.name || groupId, progress });
  savePersona(db, {
    uin, builtAt: now, name, model: currentModel(client),
    result: { days: material.days, range: material.range, stats: material.stats, names: material.names, ...built, ...role },
  });
  return { uin: String(uin), name };
};

const main = async () => {
  const [inputJson, outputJson] = process.argv.slice(2);
  const input = JSON.parse(fs.readFileSync(inputJson, "utf8"));
  const route = await resolveLlmRoute(loadConfig());
  const client = createClient(route.primary, { fallback: route.fallback, onFallback: (error) => markGrokUnavailable(error) });
  const db = ensurePersonaSchema(ensureUsageSchema(ensureBriefingSchema(messageStore.openStore(STORE_PATH))));
  setUsageRecorder((entry) => recordUsage(db, entry));
  try {
    const result = await run(db, client, input);
    fs.writeFileSync(outputJson, `${JSON.stringify(result)}\n`, "utf8");
    console.log(`persona done uin=${result.uin}`);
  } finally {
    setUsageRecorder(null);
    db.close();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error(`persona_run failed: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { run, makeRole };
