"use strict";

// Server-side glue for the home-page briefing: builds it from the store,
// marks it read, and feeds the post-refresh notifications.

const crypto = require("node:crypto");
const path = require("node:path");
const state = require("./toolkit_state");
const background = require("./background");
const knowledge = require("./knowledge_ops");
const { isLlmConfigured: llmConfigured, detailLevel } = require("../llm_route");
const { profileFor } = require("../llm_profiles");
const briefingStore = require("../briefing_store");
const { getSelfIdentity, selfUinsFromDataPath } = require("../message_store");
const engine = require("../briefing_engine");
const briefWindow = require("../brief_window");
const { levelOf } = require("../group_levels");
const { suggestLevels } = require("../group_level_suggest");
const { applyLevels } = require("../briefing_by_level");
const { buildBriefing } = require("../briefing_view");
const goodPictures = require("../good_pictures");
const { MAX_WORDS, normalizeWords } = require("../watch_words");
const { summarizeUsage } = require("../llm_usage");
const { priceTable } = require("../llm_pricing");

const knowledgeDbPath = path.join(state.toolRoot, "store", "knowledge.db");

// On Windows the data path names the QQ account; used as a fallback identity
// until the store has seen one of the user's own messages.
const uinFromPath = selfUinsFromDataPath;

const watchlistOf = (config) =>
  (config.watchlist ?? [])
    .map((item) => (typeof item === "string" ? { groupId: item.trim(), name: "", level: levelOf(item) } : { groupId: String(item?.groupId ?? "").trim(), name: item?.name ?? "", level: levelOf(item) }))
    .filter((item) => /^\d+$/u.test(item.groupId));

// A hand-edited config with a bad list must not break the home page.
const watchWordsOf = (config) => {
  const words = Array.isArray(config.watchWords) ? config.watchWords : [];
  // Cut to the limit before the whole-list check, which throws past it.
  return normalizeWords(words.filter((word) => {
    try {
      return normalizeWords([word]).length === 1;
    } catch {
      return false;
    }
  }).slice(0, MAX_WORDS));
};

// 关注词 from the home page: validated, saved to the config, returned as stored.
const saveWatchWords = ({ words }) => {
  const normalized = normalizeWords(words);
  const raw = state.loadRawConfig();
  state.writeConfig({ ...raw, watchWords: normalized });
  return { words: normalized };
};

// The newest stored message: "the data goes up to here" on the home page and
// the rail. idx_messages_time makes it one index step.
const newestMessageAt = (db) => db.prepare("SELECT MAX(sent_at) AS last FROM messages").get().last ?? null;

const statusOf = (db, config, nowUnix) => ({
  llmConfigured: llmConfigured(config),
  background: background.getStatus(),
  newestMessageAt: newestMessageAt(db),
  budget: engine.budgetStatus(db, nowUnix, profileFor(detailLevel(config)).engine.dailyLlmCallLimit),
  pause: engine.pauseStatus(db, nowUnix),
  spendToday: summarizeUsage(db, { nowUnix, days: 1, prices: priceTable(config) }).today.cost,
  // The last refresh stopped asking the AI because the account was refused.
  aiProblem: llmConfigured(config) ? engine.routeProblem(db) : null,
});

const briefingNow = () => {
  const config = state.loadConfig();
  const db = briefingStore.ensureBriefingSchema(state.getStore());
  const nowUnix = Math.floor(Date.now() / 1000);
  const displayable = knowledge.openDisplayableCheck(state.toolRoot);
  try {
    return buildBriefing({
      db,
      knowledgeDbPath,
      watchlist: watchlistOf(config),
      watchWords: watchWordsOf(config),
      nowUnix,
      extraSelfUins: uinFromPath(config.ntDbDir),
      hasQqFile: displayable.has,
      status: statusOf(db, config, nowUnix),
    });
  } finally {
    displayable.close();
  }
};

// A cheap fingerprint of everything the briefing is built from. The home page
// polls with it while the background works and gets { unchanged } instead of
// a full briefing (~1 s to build, ~180 KB) when nothing moved.
const briefingStamp = (db, config, nowUnix) => {
  const refresh = background.getStatus();
  const facts = [
    briefingStore.getState(db, "briefing_since", null),
    briefWindow.windowInfo(db),
    db.prepare("SELECT MAX(rowid) AS n FROM messages").get().n,
    db.prepare("SELECT COUNT(*) AS n, MAX(updated_at) AS at, TOTAL(length(chunk_key)) AS keys FROM group_briefs").get(),
    db.prepare("SELECT status, redo, COUNT(*) AS n, MAX(summarized_at) AS at FROM summary_chunks GROUP BY status, redo").all(),
    engine.pauseStatus(db, nowUnix),
    engine.routeProblem(db),
    watchlistOf(config).map((item) => [item.groupId, item.level]),
    watchWordsOf(config),
    db.prepare("SELECT COUNT(*) AS n, TOTAL(length(name)) AS chars FROM group_names").get(),
    // Reading a chat moves its mark, which the group list shows as 看完了 / 没看 N 条.
    db.prepare("SELECT COUNT(*) AS n, MAX(updated_at) AS at, TOTAL(sent_at) AS marks FROM read_marks").get(),
    // Settings the page reflects (AI set up or not, level, refresh cadence).
    [llmConfigured(config), detailLevel(config), refresh.settings.enabled, refresh.settings.intervalMinutes, refresh.settings.autoSummarize, refresh.settings.notifyWatchWords],
    [refresh.running, refresh.lastFinishedAt, refresh.lastError, refresh.readinessProblem],
    // 「不是好图」 and putting one back change the picture list.
    goodPictures.ensureHiddenSchema(db).prepare("SELECT COUNT(*) AS n, MAX(hidden_at) AS at FROM good_picture_hidden").get(),
  ];
  return crypto.createHash("sha1").update(JSON.stringify(facts)).digest("hex").slice(0, 16);
};

// known = the stamp the page already shows.
const getBriefing = ({ known = null } = {}) => {
  const config = state.loadConfig();
  const db = briefingStore.ensureBriefingSchema(state.getStore());
  const stamp = briefingStamp(db, config, Math.floor(Date.now() / 1000));
  return known !== null && known === stamp ? { unchanged: true, stamp } : { ...briefingNow(), window: briefWindow.windowInfo(db), stamp };
};

const PICTURE_MD5 = /^[0-9a-f]{32}$/u;

// 「不是好图」 (hidden: true) and 「放回来」 (hidden: false). Only 好图 leaves
// them out; 画廊 and 全部图片 still show them.
const hideGoodPictures = (body) => {
  const md5s = [...new Set((Array.isArray(body?.md5s) ? body.md5s : []).map((md5) => String(md5).toLowerCase()))];
  if (md5s.length === 0 || md5s.some((md5) => !PICTURE_MD5.test(md5))) {
    return { error: "md5s 不对" };
  }
  const changed = goodPictures.setHidden(state.getStore(), md5s, body.hidden !== false, Math.floor(Date.now() / 1000));
  return { changed, hidden: goodPictures.hiddenPictures(state.getStore()) };
};

const hiddenGoodPictures = () => ({ hidden: goodPictures.hiddenPictures(state.getStore()) });

// "重试": summaries that were given up on go back into the queue (at the
// detailed level as job work, so a big batch cannot crowd out new messages).
const retryFailed = () => {
  const db = briefingStore.ensureBriefingSchema(state.getStore());
  // The ones the page counts: given up on, ending inside the briefing window.
  const fromUnix = Number(briefingStore.getState(db, "briefing_since", 0)) || 0;
  const requeued = engine.requeueFailedChunks(db, { asJob: detailLevel(state.loadConfig()) === "detailed", fromUnix });
  const tick = requeued > 0 ? background.runNow({ force: false }) : { started: false };
  return { requeued, started: tick.started === true };
};

// "看完了": the next briefing covers only what arrives after this moment.
const markSeen = ({ seenUnix }) => {
  const db = briefingStore.ensureBriefingSchema(state.getStore());
  const now = Math.floor(Date.now() / 1000);
  const value = Number.isFinite(Number(seenUnix)) ? Math.min(Number(seenUnix), now) : now;
  briefWindow.markSeen(db, { value, now });
  return { windowStart: value };
};

// The briefing page was opened: with the start on 自动 and after a while away,
// the briefing now begins where the last one had got to.
// What a look at the briefing is measured against. Without summaries being
// made (no AI, 自动 AI 总结 off, refresh off) nothing is waited for.
const lookContext = (config) => {
  const settings = background.getStatus().settings ?? {};
  return {
    now: Math.floor(Date.now() / 1000),
    // A 只收图 group is never summarized: waiting for it would hold the start in place for good.
    groupIds: watchlistOf(config).filter((item) => item.level !== "pictures").map((item) => item.groupId),
    summarizing: llmConfigured(config) && settings.autoSummarize !== false && settings.enabled !== false,
  };
};

const visit = () => {
  const db = briefingStore.ensureBriefingSchema(state.getStore());
  const moved = briefWindow.visit(db, lookContext(state.loadConfig()));
  // Merges the last refresh put off because nobody was reading: someone is now.
  const status = background.getStatus();
  if (Number(status.lastResult?.briefing?.reduce?.deferred) > 0 && !status.running && status.settings.autoSummarize && status.settings.enabled
    && detailLevel(state.loadConfig()) === "detailed") {
    background.runNow({ force: false });
  }
  return { moved, ...briefWindow.windowInfo(db) };
};

// { mode: "auto" | "manual" } or { restore: true } (back to the start before this one).
const setWindow = ({ mode, restore } = {}) => {
  const db = briefingStore.ensureBriefingSchema(state.getStore());
  const moved = restore === true ? briefWindow.restorePrevious(db) : false;
  if (mode !== undefined) {
    briefWindow.setMode(db, String(mode));
  }
  briefWindow.recordLook(db, lookContext(state.loadConfig()));
  return { moved, ...briefWindow.windowInfo(db) };
};

// After the followed groups or their levels changed.
const applyGroupLevels = () => applyLevels(briefingStore.ensureBriefingSchema(state.getStore()), watchlistOf(state.loadConfig()));

// 「按我平时看的自动分」 on the followed groups' page; nothing is saved here.
const suggestGroupLevels = () => {
  const config = state.loadConfig();
  const db = state.getStore();
  return suggestLevels(db, {
    groupIds: watchlistOf(config).map((item) => item.groupId),
    identity: getSelfIdentity(db, uinFromPath(config.ntDbDir)),
    nowUnix: Math.floor(Date.now() / 1000),
  });
};

const afterTick = async ({ ok, result }) => {
  if (!ok) {
    return;
  }
  const briefing = briefingNow();
  await background.notifyAfterTick({
    db: state.getStore(),
    briefing,
    // Old replies added this tick (src/backfill_replies.js) are not news:
    // they are older than where each group's refresh window began.
    lateBefore: Number(result?.replyBackfill?.lastInserted) > 0 ? result.windowStarts ?? null : null,
    getState: briefingStore.getState,
    setState: briefingStore.setState,
  });
};

module.exports = { applyGroupLevels, suggestGroupLevels, getBriefing, hideGoodPictures, hiddenGoodPictures, markSeen, visit, setWindow, retryFailed, saveWatchWords, afterTick, watchlistOf, watchWordsOf, uinFromPath, newestMessageAt };
