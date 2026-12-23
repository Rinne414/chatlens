"use strict";

// Server glue for 回顾: the calendar, one day's review, 补齐 (backfill a day's
// AI summaries through the background briefing) and topic search.

const path = require("node:path");
const Database = require("better-sqlite3-multiple-ciphers");
const state = require("./toolkit_state");
const readWorker = require("./read_worker");
const { ensureBriefingSchema } = require("../briefing_store");
const background = require("./background");
const { isLlmConfigured: llmConfigured } = require("../llm_route");
const engine = require("../briefing_engine");
const { picturesOnly } = require("../group_levels");
const review = require("../review_store");
const aiJobs = require("./ai_jobs");
const { summarizeUsage } = require("../llm_usage");
const { priceTable } = require("../llm_pricing");

const MAX_CALENDAR_DAYS = 400;
const MAX_QUERY_LENGTH = 80;
const DAY_SECONDS = 86400;

const nowUnix = () => Math.floor(Date.now() / 1000);


// Runs in the read worker: the first count of a cold year reads every day it
// shows (9.6 s measured), and every other page waited for it.
const getCalendarReadOnly = ({ from, to }) => {
  const { start: fromStart } = review.dayBounds(from);
  const { start: toStart } = review.dayBounds(to);
  if (toStart < fromStart || (toStart - fromStart) / DAY_SECONDS > MAX_CALENDAR_DAYS) {
    throw new Error(`日期范围应在 ${MAX_CALENDAR_DAYS} 天以内。`);
  }
  const db = new Database(path.join(state.toolRoot, "store", "messages.db"), { readonly: true, fileMustExist: true });
  try {
    return review.calendar(db, { fromDay: from, toDay: to });
  } finally {
    db.close();
  }
};

const getCalendar = (range) => {
  ensureBriefingSchema(state.getStore());
  return readWorker.call("reviewCalendar", range);
};

const getDay = ({ day }) => {
  const config = state.loadConfig();
  const db = state.getStore();
  const now = nowUnix();
  const usage = summarizeUsage(db, { nowUnix: now, days: 30, prices: priceTable(config) });
  const noAiGroups = picturesOnly(config.watchlist);
  return {
    ...review.dayReview(db, { day, now, noAiGroups }),
    status: {
      backfillChunks: review.planBackfill(db, { day, now, noAiGroups }).length,
      llmConfigured: llmConfigured(config),
      pause: engine.pauseStatus(db, now),
      backgroundRunning: background.getStatus().running,
      // What summarizing 1000 of this user's messages has cost (no merge):
      // the basis of the 补齐 estimate.
      perThousandCost: usage.perThousandMessages?.mapCost ?? null,
    },
  };
};

// Queues the day's unsummarized messages as briefing chunks, then nudges the
// background refresh so the map step picks them up now rather than in 15 min.
const backfill = ({ day }) => {
  const config = state.loadConfig();
  if (!llmConfigured(config)) {
    throw new Error("还没有配置 AI 服务，无法补齐总结。");
  }
  const db = state.getStore();
  const result = review.backfillDay(db, { day, now: nowUnix(), noAiGroups: picturesOnly(config.watchlist) });
  const tick = result.chunks > 0 ? background.runNow({ force: false }) : { started: false, reason: "nothing-to-do" };
  return { ...result, started: tick.started, reason: tick.reason ?? null };
};

const numberOrNull = (value) => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value));

// 「换几种说法再搜」: one AI call for other ways of saying the search words (src/search_expand.js).
const startExpand = ({ q }) => {
  const query = String(q ?? "").trim().slice(0, MAX_QUERY_LENGTH);
  if (query === "") {
    throw new Error("先输入要搜的词。");
  }
  if (!llmConfigured(state.loadConfig())) {
    throw new Error("还没有配置 AI 服务：请在「设置」页登录 Grok 或保存 LLM API key。");
  }
  return aiJobs.startJob("expand", { script: "search_expand.js", args: ["{input}", "{output}"], input: { query }, meta: { query } });
};

const getExpand = () => ({ job: aiJobs.snapshot("expand") });

const search = ({ q, messageOffset = 0, fromUnix = null, toUnix = null, more = false, library = null, also = "" }) => {
  const query = String(q ?? "").slice(0, MAX_QUERY_LENGTH);
  return review.search(state.getStore(), {
    query,
    messageOffset,
    fromUnix: numberOrNull(fromUnix),
    toUnix: numberOrNull(toUnix),
    messagesOnly: more === true,
    library,
    also: String(also ?? "").split("\n").filter(Boolean),
  });
};

module.exports = { getCalendar, getCalendarReadOnly, getDay, backfill, search, startExpand, getExpand };
