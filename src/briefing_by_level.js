"use strict";

// One background briefing round over groups that are read at different levels
// (src/group_levels.js): the engine's own steps, with each level's chunk size,
// client and merge spacing. 只收图 groups never reach the AI.

const engine = require("./briefing_engine");
const { parkChunks } = require("./briefing_store");
const levels = require("./group_levels");

// The same connection asked for standard-level answers. `state` stays shared:
// a provider that went down is down for both.
const cheaperClient = (client) => ({ ...client, detail: "standard" });

const briefLevelGate = (gate) => ({
  ...gate,
  ...levels.BRIEF_ENGINE,
  // Someone who set merges further apart still gets their own spacing.
  reduceIntervalSeconds: Math.max(levels.BRIEF_ENGINE.reduceIntervalSeconds, gate.reduceIntervalSeconds ?? 0),
});

// Before anything of a round, and as soon as a level is changed.
const applyLevels = (db, watchlist) => {
  const pictures = levels.picturesOnly(watchlist);
  return parkChunks(db, { pictures, read: [...levels.levelMap(watchlist).keys()].filter((groupId) => !pictures.includes(groupId)) });
};

const closeChunks = (db, groupIds, { watchlist, now, force, gate }) => {
  const split = levels.splitByLevel(groupIds, watchlist);
  return engine.closeChunks(db, split.full, { now, force, ...gate })
    + engine.closeChunks(db, split.brief, { now, force, ...briefLevelGate(gate) });
};

const mapChunks = (db, client, { watchlist, now, log, gate }) => {
  const levelOf = levels.levelMap(watchlist);
  const cheap = cheaperClient(client);
  return engine.mapPendingChunks(db, client, {
    now,
    log,
    ...gate,
    clientFor: (chunk) => (levelOf.get(String(chunk.groupId)) === "brief" ? cheap : client),
  });
};

const addOutcomes = (left, right) => ({
  updated: left.updated + right.updated,
  unchanged: left.unchanged + right.unchanged,
  cleared: left.cleared + right.cleared,
  deferred: left.deferred + right.deferred,
  skippedForBudget: left.skippedForBudget + right.skippedForBudget,
  blockedBy: left.blockedBy ?? right.blockedBy,
});

// mergeAtOnce: the reader is looking at the briefing, so nothing waits for its
// interval (the group's brief is still only merged when it has something new).
const mergeBriefs = async (db, client, groupIds, { watchlist, now, force, log, gate, mergeAtOnce = false }) => {
  const split = levels.splitByLevel(groupIds, watchlist);
  const spaced = (options) => (mergeAtOnce ? { ...options, reduceIntervalSeconds: 0 } : options);
  const full = await engine.reduceBriefs(db, client, split.full, { now, force, log, ...spaced(gate) });
  const brief = await engine.reduceBriefs(db, cheaperClient(client), split.brief, { now, force, log, ...spaced(briefLevelGate(gate)) });
  return addOutcomes(full, brief);
};

module.exports = { applyLevels, closeChunks, mapChunks, mergeBriefs };
