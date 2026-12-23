"use strict";

// 炼丹配方 for the page: the table, how many messages were not read yet, start
// the job (src/recipe_run.js), take a wrong row off and bring it back.

const path = require("node:path");
const Database = require("better-sqlite3-multiple-ciphers");
const state = require("./toolkit_state");
const aiJobs = require("./ai_jobs");
const readWorker = require("./read_worker");
const recipeStore = require("../recipe_store");
const { pendingTalks } = require("../recipe_engine");
const { ensureBriefingSchema } = require("../briefing_store");
const { readGroups } = require("../group_levels");
const { isLlmConfigured } = require("../llm_route");

const store = () => recipeStore.ensureRecipeSchema(ensureBriefingSchema(state.getStore()));

const status = () => ({ recipes: recipeStore.listRecipes(store()), job: aiJobs.snapshot("recipes"), aiReady: isLlmConfigured(state.loadConfig()) });

// Goes through every message the first time (8 s for a million): read worker only.
const pendingReadOnly = (groupIds) => {
  const db = new Database(path.join(state.toolRoot, "store", "messages.db"), { readonly: true, fileMustExist: true });
  try {
    const talks = pendingTalks(db, groupIds);
    return { talks: talks.length, messages: talks.reduce((total, talk) => total + talk.candidates.length, 0) };
  } finally {
    db.close();
  }
};

const pending = () => {
  store();
  return readWorker.call("recipesPending", readGroups(state.loadConfig().watchlist));
};

const start = () => aiJobs.startJob("recipes", { script: "recipe_run.js", args: ["{output}"] });

const hide = ({ id, hidden }) => {
  if (!Number.isInteger(id) || !recipeStore.setHidden(store(), { id, hidden: hidden === true })) {
    throw new Error("没有找到这一条。");
  }
  return { ok: true };
};

module.exports = { status, pending, pendingReadOnly, start, hide };
