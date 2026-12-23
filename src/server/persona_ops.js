"use strict";

// 角色卡 for the person page: start the job (src/persona_run.js), poll it,
// read the saved card, delete it.

const state = require("./toolkit_state");
const aiJobs = require("./ai_jobs");
const personaStore = require("../persona_store");
const { isLlmConfigured } = require("../llm_route");
const { UIN } = require("../group_person");
const { cardPng } = require("../persona_png");

const store = () => personaStore.ensurePersonaSchema(state.getStore());

const validUin = (uin) => {
  const value = String(uin ?? "");
  if (!UIN.test(value)) {
    throw new Error("QQ 号无效。");
  }
  return value;
};

const startPersona = ({ uin, name }) => {
  const who = validUin(uin);
  if (!isLlmConfigured(state.loadConfig())) {
    throw new Error("还没有配置 AI 服务：请在「设置」页登录 Grok 或保存 LLM API key。");
  }
  return aiJobs.startJob("persona", {
    script: "persona_run.js",
    args: ["{input}", "{output}"],
    input: { uin: who },
    meta: { uin: who, name: String(name ?? "").slice(0, 80) },
  });
};

// job: the running or last job, whoever it is for (one card is made at a time).
const getPersona = ({ uin }) => {
  const who = validUin(uin);
  return { job: aiJobs.snapshot("persona"), card: personaStore.getPersona(store(), who), llmConfigured: isLlmConfigured(state.loadConfig()) };
};

const deletePersona = ({ uin }) => ({ deleted: personaStore.deletePersona(store(), validUin(uin)) });

const AVATAR_TIMEOUT_MS = 8000;
const UNSAFE_IN_NAME = /[\\/:*?"<>|\p{Cc}]/gu;

// Without a network the card still comes, with the program's icon on it.
const avatarOf = async (uin) => {
  try {
    const response = await fetch(`https://q1.qlogo.cn/g?b=qq&nk=${uin}&s=640`, { signal: AbortSignal.timeout(AVATAR_TIMEOUT_MS) });
    return response.ok ? Buffer.from(await response.arrayBuffer()) : null;
  } catch {
    return null;
  }
};

// The card as a file a tavern imports: { bytes, contentType, name }.
const cardFile = async ({ uin, format }) => {
  const who = validUin(uin);
  const saved = personaStore.getPersona(store(), who);
  if (!saved?.tavern) {
    throw new Error("这张卡还不能导入酒馆：重新生成一次就可以。");
  }
  const name = saved.name.replaceAll(UNSAFE_IN_NAME, "").trim() || who;
  return format === "json"
    ? { bytes: Buffer.from(JSON.stringify(saved.tavern, null, 2), "utf8"), contentType: "application/json; charset=utf-8", name: `${name}.json` }
    : { bytes: cardPng(saved.tavern, await avatarOf(who)), contentType: "image/png", name: `${name}.png` };
};

module.exports = { startPersona, getPersona, deletePersona, cardFile };
