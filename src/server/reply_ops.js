"use strict";

// 帮我接话: start the job for one message (src/reply_run.js) and poll it.

const state = require("./toolkit_state");
const aiJobs = require("./ai_jobs");
const { isLlmConfigured } = require("../llm_route");

const MAX_WISH_CHARS = 200;

const startReplyHelp = ({ groupId, rowId, wish = "" }) => {
  if (!/^\d+$/u.test(String(groupId ?? "")) || !/^\w+$/u.test(String(rowId ?? ""))) {
    throw new Error("没有指明是哪条消息。");
  }
  if (!isLlmConfigured(state.loadConfig())) {
    throw new Error("还没有配置 AI 服务：请在「设置」页登录 Grok 或保存 LLM API key。");
  }
  return aiJobs.startJob("reply", {
    script: "reply_run.js",
    args: ["{input}", "{output}"],
    input: { groupId: String(groupId), rowId: String(rowId), wish: String(wish).slice(0, MAX_WISH_CHARS) },
    meta: { groupId: String(groupId), rowId: String(rowId) },
  });
};

const getReplyHelp = () => ({ job: aiJobs.snapshot("reply") });

module.exports = { startReplyHelp, getReplyHelp };
