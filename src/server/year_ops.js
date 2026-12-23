"use strict";

// 年度回顾 for the page: which years there are, the one made, start the job
// (src/year_run.js).

const state = require("./toolkit_state");
const aiJobs = require("./ai_jobs");
const { ensureYearSchema, getYear } = require("../year_store");
const { isLlmConfigured } = require("../llm_route");
const { formatHkt } = require("../unviewed_range");

const yearOf = (unix) => Number(formatHkt(unix).slice(0, 4));

// Every year with stored messages, newest first.
const yearsWithMessages = (db) => {
  const { first, last } = db.prepare("SELECT (SELECT MIN(sent_at) FROM messages) AS first, (SELECT MAX(sent_at) FROM messages) AS last").get();
  return first === null ? [] : Array.from({ length: yearOf(last) - yearOf(first) + 1 }, (_, index) => yearOf(last) - index);
};

const checkedYear = (db, value) => {
  const years = yearsWithMessages(db);
  const year = value === null || value === undefined ? years[0] : Number(value);
  if (!years.includes(year)) {
    throw new Error("这一年没有收到过消息。");
  }
  return { year, years };
};

const status = ({ year: wanted }) => {
  const db = ensureYearSchema(state.getStore());
  if (yearsWithMessages(db).length === 0) {
    return { year: null, years: [], review: null, job: null, aiReady: false };
  }
  const { year, years } = checkedYear(db, wanted);
  return { year, years, review: getYear(db, year), job: aiJobs.snapshot("year"), aiReady: isLlmConfigured(state.loadConfig()) };
};

const start = ({ year: wanted, storyOnly }) => {
  const { year } = checkedYear(state.getStore(), wanted);
  return aiJobs.startJob("year", { script: "year_run.js", args: ["{input}", "{output}"], input: { year, storyOnly: storyOnly === true }, meta: { year } });
};

module.exports = { status, start, yearsWithMessages };
