"use strict";

// 炼丹配方: the AI reads the talks src/recipe_scan.js picked and writes down
// who reported which setup. Nothing it says is taken on trust: a number, a
// card or a model that is not in the talk itself is left out.

const { callLlm, shouldFallBack } = require("./llm_summarizer");
const { profileFor } = require("./llm_profiles");
const scan = require("./recipe_scan");
const store = require("./recipe_store");

const KINDS = new Set(["train", "image", "video"]);
const TALKS_PER_CALL = 25;
const CHARS_PER_CALL = 9000;
const CALLS_AT_ONCE = 3;
const MAX_QUOTE_CHARS = 160;
// Slower than this for one step, or one picture, is a total somebody misread.
const MAX_STEP_SECONDS = 600;
const MAX_IMAGE_SECONDS = 4 * 3600;

const SYSTEM = "你从群聊里整理炼丹（训练 LoRA 等）和出图的实测数据。只记说话的人自己跑出来或正在用的设置，不推断，不补全。输出必须是合法 JSON，不要使用 Markdown，不要输出额外解释。";

const RULES = [
  "每一段是同一个群里连着的几句话，每句前面是编号。reports 里一条是一个人报的一组设置；一个人比较了两张显卡或两种设置，就写成两条。",
  "kind：train 是训练（每步多久、batch、学习率、rank、步数），image 是出图（一张多久、步数、分辨率），video 是出视频。",
  "line 是报出数字的那一句的编号。",
  "只写这一段里说了的；没说的字段不要写。不能从常识推断显卡、模型或分辨率。说话的人在前后几句里交代过的显卡、模型可以用上。",
  "不要写的：提问、猜测、听说、愿望、玩笑、别人的宣传数字、给别人的建议里没有实测的数字、在线服务和机器人的速度。只有学习率也可以写，前提是他说自己在用或试过。",
  "secondsPerStep 是每一步多少秒，secondsPerImage 是一张图（一个视频）多少秒，都换算成秒：2it/s 写 0.5，40 分钟 2000 步写 1.2，2-3 秒写 2.5。",
  "model、gpu、method、optimizer、resolution、learningRate 照原话里的写法。gpu 只写型号，例如 4070 Ti Super。gpuCount 只在明说多张卡时写。",
  "vramGb 是跑的时候实际占了多少显存，不是显卡有多大。",
  "note 写一句会影响快慢的条件（例如 开了 block swap、8 步加速 LoRA、int8、梯度累积 4、卸载文本编码器），不超过 25 个字，没有就不写。",
  "拿不准的整条不要写。",
];

const SCHEMA = {
  reports: [{ talk: 1, line: 3, kind: "train | image | video", model: "string", gpu: "string", gpuCount: 1, resolution: "string", batch: 1, steps: 1000, secondsPerStep: 2.5, secondsPerImage: 12, vramGb: 10, method: "LoRA | LoKr | ...", rank: 16, learningRate: "1e-4", optimizer: "string", note: "string" }],
};

const buildPrompt = (talks, detail) => ({
  system: SYSTEM,
  user: JSON.stringify({
    task: "把下面每一段里报出来的设置整理成 reports。没有就给空数组。",
    rules: RULES,
    outputSchema: SCHEMA,
    talks: talks.map((talk, index) => ({ talk: index + 1, group: talk.groupName, lines: talk.lines.map((line, at) => `${at + 1} ${line.speaker || "有人"}：${line.text}`) })),
  }),
  maxTokens: profileFor(detail).digest.period.maxTokens,
  temperature: 0,
  // 17,000 tokens of thinking and five minutes a call at the detailed level (measured 2026-12-24).
  lightThinking: true,
});

const numberOr = (value, isGood) => (typeof value === "number" && Number.isFinite(value) && value > 0 && isGood(value) ? value : null);
const words = (value, limit) => (typeof value === "string" ? value.trim().slice(0, limit) : "");

// One report as it may be kept, or null. What it claims is looked up in the
// words of the talk (and the group's name, which often names the model).
const checkedRecipe = (raw, talk) => {
  const line = talk?.lines[Number(raw?.line) - 1];
  if (line === undefined || !KINDS.has(raw.kind)) {
    return null;
  }
  const mine = talk.lines.filter((item) => item.uin === line.uin).map((item) => item.text).join("\n");
  const all = `${talk.groupName}\n${talk.lines.map((item) => item.text).join("\n")}`;
  const said = (value, text = all) => (scan.saysText(text, value) ? value : "");
  const count = (value) => numberOr(value, (number) => scan.saysNumber(all, number));
  const resolution = said(words(raw.resolution, 40));
  const recipe = {
    model: said(words(raw.model, 40)),
    gpu: said(words(raw.gpu, 40)),
    gpuCount: count(raw.gpuCount),
    resolution,
    batch: count(raw.batch),
    steps: count(raw.steps),
    secondsPerStep: numberOr(raw.secondsPerStep, (value) => value <= MAX_STEP_SECONDS && scan.saysSeconds(mine, value)),
    secondsPerImage: numberOr(raw.secondsPerImage, (value) => value <= MAX_IMAGE_SECONDS && scan.saysSeconds(mine, value)),
    vramGb: count(raw.vramGb),
    method: said(words(raw.method, 30)),
    rank: count(raw.rank),
    learningRate: said(words(raw.learningRate, 30)),
    optimizer: said(words(raw.optimizer, 30)),
    note: words(raw.note, 40),
  };
  const isWorthKeeping = recipe.secondsPerStep !== null || recipe.secondsPerImage !== null || recipe.vramGb !== null || recipe.learningRate !== "";
  // A number with neither a card nor a model beside it compares with nothing.
  if (!isWorthKeeping || (recipe.model === "" && recipe.gpu === "")) {
    return null;
  }
  return { ...recipe, kind: raw.kind, groupId: talk.groupId, rowId: line.rowId, sentAt: line.sentAt, speaker: line.speaker, quote: line.text.slice(0, MAX_QUOTE_CHARS) };
};

const callsOf = (talks) => {
  const calls = [];
  let size = Infinity;
  for (const talk of talks) {
    const chars = talk.lines.reduce((total, line) => total + line.text.length + 12, 0);
    if (size + chars > CHARS_PER_CALL || calls.at(-1).length >= TALKS_PER_CALL) {
      calls.push([]);
      size = 0;
    }
    calls.at(-1).push(talk);
    size += chars;
  }
  return calls;
};

const requireReports = (raw) => {
  if (!Array.isArray(raw?.reports)) {
    throw new Error("Invalid LLM JSON. Required array is missing: reports");
  }
};

const pendingTalks = (db, groupIds) => {
  const settled = store.settledKeys(db);
  return groupIds.flatMap((groupId) => scan.talksOf(scan.candidatesOf(db, { groupIds: [groupId], fromUnix: store.scanFrom(db, groupId), settled })));
};

// groupIds: the groups an AI may read. progress({ done, total, found }) after every call.
const collectRecipes = async (db, client, { groupIds, now, progress = () => {} }) => {
  const nameOf = db.prepare("SELECT name FROM group_names WHERE group_id = ?");
  const talks = pendingTalks(db, groupIds).map((talk) => ({ ...talk, groupName: nameOf.get(talk.groupId)?.name || talk.groupId, lines: scan.linesOf(db, talk) }));
  const calls = callsOf(talks);
  const result = { done: 0, total: calls.length, found: 0, failed: 0, error: null };
  progress(result);
  const waiting = [...calls];
  const work = async () => {
    for (let batch = waiting.shift(); batch !== undefined; batch = waiting.shift()) {
      const current = batch;
      const candidates = current.flatMap((talk) => talk.candidates);
      try {
        const raw = await callLlm(client, (detail) => buildPrompt(current, detail), { purpose: "recipes", messages: candidates.length, validate: requireReports });
        const recipes = raw.reports.map((report) => checkedRecipe(report, current[Number(report?.talk) - 1])).filter((recipe) => recipe !== null);
        store.saveAnswer(db, { recipes, candidates });
        result.found += recipes.length;
      } catch (error) {
        result.failed += 1;
        result.error = error.message;
        if (shouldFallBack(error)) {
          // The service is down: nothing is counted against these messages.
          waiting.length = 0;
        } else {
          store.saveFailure(db, candidates);
        }
      }
      result.done += 1;
      progress(result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CALLS_AT_ONCE, calls.length) }, work));
  if (result.failed === 0) {
    store.setScannedUntil(db, groupIds, now);
  }
  return result;
};

module.exports = { collectRecipes, pendingTalks, checkedRecipe, callsOf };
