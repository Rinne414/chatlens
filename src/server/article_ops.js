"use strict";

// 写成文章 for the page: what a choice of groups and days covers, start the
// job (src/article_run.js), browse, delete and bring back articles.

const path = require("node:path");
const Database = require("better-sqlite3-multiple-ciphers");
const state = require("./toolkit_state");
const aiJobs = require("./ai_jobs");
const background = require("./background");
const articleStore = require("../article_store");
const review = require("../review_store");
const { coverageOf, daysOf } = require("../article_engine");
const { ensureBriefingSchema } = require("../briefing_store");
const { isValidPeriod } = require("../digest_periods");
const { isLlmConfigured } = require("../llm_route");
const { readGroups } = require("../group_levels");

const MAX_FOCUS = 200;

const nowUnix = () => Math.floor(Date.now() / 1000);
const store = () => articleStore.ensureArticleSchema(ensureBriefingSchema(state.getStore()));

const checkedChoice = ({ groupIds, fromDay, toDay }) => {
  const ids = [...new Set((Array.isArray(groupIds) ? groupIds : String(groupIds ?? "").split(",")).map((id) => String(id).trim()))].filter((id) => /^\d+$/u.test(id));
  if (ids.length === 0) {
    throw new Error("先选至少一个群。");
  }
  if (!isValidPeriod("day", fromDay) || !isValidPeriod("day", toDay)) {
    throw new Error("日期格式应为 YYYY-MM-DD。");
  }
  if (fromDay > toDay) {
    throw new Error("开始日期不能晚于结束日期。");
  }
  return { groupIds: ids, fromDay, toDay };
};

const needLlm = () => {
  if (!isLlmConfigured(state.loadConfig())) {
    throw new Error("还没有配置 AI 服务：请在「设置」页登录 Grok 或保存 LLM API key。");
  }
};

// Counting a month of every group takes seconds: asked through the read worker.
const planReadOnly = (query) => {
  const choice = checkedChoice(query);
  const db = new Database(path.join(state.toolRoot, "store", "messages.db"), { readonly: true, fileMustExist: true });
  const read = readGroups(state.loadConfig().watchlist);
  const countOf = (groupIds) => coverageOf(db, { ...choice, groupIds });
  try {
    const plan = countOf(choice.groupIds.filter((groupId) => read.includes(groupId)));
    const other = countOf(choice.groupIds.filter((groupId) => !read.includes(groupId)));
    // unread: in groups no AI reads (any more), so nothing will summarize them.
    return { messages: plan.messages + other.messages, summarized: plan.summarized + other.summarized, queued: plan.queued, missing: plan.missing, unread: other.queued + other.missing };
  } finally {
    db.close();
  }
};

// Lets the pages that are waiting be answered between two days.
const breathe = () => new Promise((resolve) => {
  setImmediate(resolve);
});

// 「先把没总结的补上」: queues the unsummarized messages as briefing pieces and
// starts a refresh, which summarizes them.
const fill = async (body) => {
  const choice = checkedChoice(body);
  needLlm();
  const read = readGroups(state.loadConfig().watchlist);
  const groupIds = choice.groupIds.filter((groupId) => read.includes(groupId));
  if (groupIds.length === 0) {
    throw new Error("选的群是「只收图」，不会用 AI 总结。想总结它，先在「关注群」改成「只看大事」或「细读」。");
  }
  const db = store();
  let messages = 0;
  let retried = 0;
  for (const day of daysOf(db, { ...choice, groupIds })) {
    messages += review.backfillDay(db, { day, now: nowUnix(), groupIds }).messages;
    retried += review.retryGivenUp(db, { day, groupIds });
    await breathe();
  }
  const tick = messages + retried > 0 ? background.runNow({ force: false }) : { started: false };
  return { messages, started: tick.started };
};

const start = (body) => {
  const choice = checkedChoice(body);
  needLlm();
  const focus = String(body.focus ?? "").trim().slice(0, MAX_FOCUS);
  return aiJobs.startJob("article", {
    script: "article_run.js",
    args: ["{input}", "{output}"],
    input: { ...choice, focus },
    meta: { ...choice, focus },
  });
};

const status = ({ offset }) => ({ job: aiJobs.snapshot("article"), articles: articleStore.listArticles(store(), { offset }), pageSize: articleStore.PAGE });

const item = ({ id }) => {
  const article = articleStore.getArticle(store(), id);
  if (article === null) {
    throw new Error("找不到这篇文章。");
  }
  return article;
};

const remove = ({ id }) => ({ deleted: articleStore.setDeleted(store(), id, nowUnix()) });
const restore = ({ id }) => ({ restored: articleStore.setDeleted(store(), id, null) });

module.exports = { planReadOnly, fill, start, status, item, remove, restore };
