"use strict";

// How closely a followed group is read. Kept on its entry in config.watchlist
// as `level`; an entry without one is read in full, as every group was before
// levels existed.
//
//   full      细读       summarized at the user's own detail level
//   brief     只看大事   summarized cheaply and less often; the briefing lists
//                        only its important topics
//   pictures  只收图     no AI at all: messages and pictures still come in,
//                        and an @ still counts

const LEVELS = ["full", "brief", "pictures"];
const DEFAULT_LEVEL = "full";

const HOUR = 3600;
// Chunk size, waits and merge spacing for 只看大事, whatever the detail level.
const BRIEF_ENGINE = {
  maxMessages: 400,
  tailMaxAgeSeconds: 3 * HOUR,
  reduceIntervalSeconds: 6 * HOUR,
};
// Someone who looked at the briefing this recently is taken to be reading it:
// merges are then made at once instead of being spaced out.
const READING_SECONDS = 30 * 60;

const isLevel = (value) => LEVELS.includes(value);
const levelOf = (entry) => (isLevel(entry?.level) ? entry.level : DEFAULT_LEVEL);

const idOf = (entry) => String((typeof entry === "string" ? entry : entry?.groupId) ?? "").trim();

// Map groupId -> level of every followed group.
const levelMap = (watchlist) => new Map((watchlist ?? []).map((entry) => [idOf(entry), levelOf(entry)]));

// groupIds split by level, in their own order. One that is not followed (any
// more) is in none of them, so it is not read.
const splitByLevel = (groupIds, watchlist) => {
  const levels = levelMap(watchlist);
  const at = (level) => groupIds.filter((groupId) => levels.get(String(groupId)) === level);
  return { full: at("full"), brief: at("brief"), pictures: at("pictures") };
};

const picturesOnly = (watchlist) => (watchlist ?? []).filter((entry) => levelOf(entry) === "pictures").map(idOf);
// The groups whose chat may go to the AI: followed, and not 只收图.
const readGroups = (watchlist) => (watchlist ?? []).filter((entry) => levelOf(entry) !== "pictures").map(idOf);

// Topics the briefing lists from a group: the unimportant ones never, and from
// a 只看大事 group only the important ones.
const isShownTopic = (level, topic) => (level === "brief" ? topic?.importance === "high" : topic?.importance !== "low");

const isReading = (visit, now) => {
  const at = Number(visit?.at);
  return Number.isFinite(at) && at > 0 && now - at < READING_SECONDS;
};

module.exports = { LEVELS, DEFAULT_LEVEL, BRIEF_ENGINE, READING_SECONDS, isLevel, levelOf, levelMap, splitByLevel, picturesOnly, readGroups, isShownTopic, isReading };
