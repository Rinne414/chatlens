"use strict";

// 角色卡: who a person is in the chats, written from their own words.
//
// 1. observe (one call per batch of material): what this stretch shows about
//    them, every point tied to the lines it came from (E12, M5);
// 2. compose (one call): the card, from all the observations with their lines;
// How a model plays the person from it is persona_role.js, whether that
// convinces is persona_blind.js.
//
// A point whose lines do not exist in the material is dropped, so the card
// cannot say something the chats do not show.

const { callLlm } = require("./llm_summarizer");

const PURPOSE = "persona";
const OBSERVE_MAX_TOKENS = 7000;
const OBSERVE_AT_ONCE = 3;
const COMPOSE_MAX_TOKENS = 5000;
const MAX_POINTS = 12;
const MAX_EXAMPLES = 12;
// What the card's writer is handed, so its prompt stays a size any model
// takes: this many points of one kind (in turn from every batch), each with
// its first lines cut short.
const MAX_OBSERVED = 24;
const COMPOSE_LINES_PER_POINT = 2;
const COMPOSE_LINE_CHARS = 110;
// One field of a point (a view, a way of treating someone).
const POINT_CHARS = 160;
const KINDS = ["stances", "attitudes", "humor", "habits", "interests", "facts"];

const text = (value, max = 600) => {
  const chars = [...String(value ?? "").trim()];
  return chars.length > max ? chars.slice(0, max).join("") : chars.join("");
};
const list = (value) => (Array.isArray(value) ? value : []);
const ID = /^[EM]\d+$/u;
const idsOf = (value, known) => [...new Set(list(value).map((id) => String(id).trim()).filter((id) => ID.test(id) && known.has(id)))];

const SYSTEM = [
  "你在帮用户整理他自己群聊记录里某一个群友的「角色卡」：这个人是怎样的人、怎么说话。材料全部是真实聊天，「TA」就是这个人。",
  "只写材料里看得出来的，不猜测，不评价好坏，不替 TA 圆场；脏话、玩笑、极端说法照实描述。",
  "输出必须是合法 JSON。",
].join("");

const observePrompt = (lines, names) => ({
  system: SYSTEM,
  user: JSON.stringify({
    person: { names },
    material: lines,
    format: "每行开头是编号。E 开头：别人说了一句 → TA 的回复；M 开头：TA 自己说的一段话。",
    task: "从这批材料里找出能说明 TA 是怎样的人的要点。每个要点必须在 ids 里列出依据的行编号（1-4 个）；找不到依据的不要写。",
    kinds: {
      stances: "TA 对某件事、某个东西、某类人的看法或立场（topic 写对象，view 写 TA 怎么看）",
      attitudes: "TA 对某个具体的人怎么说话（toward 写那个人的名字，how 写语气和相处方式：客气、互损、照顾、不耐烦……）",
      humor: "TA 怎么开玩笑、怎么吐槽（kind 写方式）",
      habits: "说话习惯：句子长短、标点、语气词、口头禅、中英夹杂、发语词、怎么开头怎么收尾（pattern）",
      interests: "TA 常聊、懂行的东西（what）",
      facts: "TA 提到过的关于自己的事：做什么、用什么、在哪、习惯（fact）",
    },
    outputSchema: {
      stances: [{ topic: "string", view: "string", ids: ["E1"] }],
      attitudes: [{ toward: "string", how: "string", ids: ["E2"] }],
      humor: [{ kind: "string", ids: ["E3"] }],
      habits: [{ pattern: "string", ids: ["M1"] }],
      interests: [{ what: "string", ids: ["M2"] }],
      facts: [{ fact: "string", ids: ["M3"] }],
    },
  }, null, 2),
  maxTokens: OBSERVE_MAX_TOKENS,
  lightThinking: true,
});

const FIELDS = { stances: ["topic", "view"], attitudes: ["toward", "how"], humor: ["kind"], habits: ["pattern"], interests: ["what"], facts: ["fact"] };

// Keeps only points that say something and point at lines that exist.
const cleanPoints = (raw, known) => Object.fromEntries(KINDS.map((kind) => [kind, list(raw?.[kind]).map((item) => {
  const fields = Object.fromEntries(FIELDS[kind].map((field) => [field, text(item?.[field], POINT_CHARS)]));
  return { ...fields, ids: idsOf(item?.ids, known) };
}).filter((item) => item.ids.length > 0 && FIELDS[kind].every((field) => item[field].length > 0)).slice(0, MAX_POINTS * 2)]));

const requireObject = (raw) => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid LLM JSON. An object is required");
  }
};

// One point from each batch in turn, so a late batch is heard as much as the first.
const inTurn = (lists, limit) => {
  const picked = [];
  for (let round = 0; picked.length < limit && lists.some((items) => round < items.length); round += 1) {
    for (const items of lists) {
      if (round < items.length && picked.length < limit) {
        picked.push(items[round]);
      }
    }
  }
  return picked;
};

// perBatch: [{ stances: [...], ... }] -> the points the card's writer gets.
const pointsForCompose = (perBatch) => Object.fromEntries(KINDS.map((kind) => [kind, inTurn(perBatch.map((points) => points[kind]), MAX_OBSERVED)]));

const shortLine = (line) => {
  const chars = [...String(line ?? "")];
  return chars.length > COMPOSE_LINE_CHARS ? `${chars.slice(0, COMPOSE_LINE_CHARS).join("")}…` : chars.join("");
};

const composePrompt = (observations, lineOf, material) => ({
  system: SYSTEM,
  user: JSON.stringify({
    person: { names: material.names, groups: material.stats.groups, messagesRead: material.stats.exchanges + material.stats.monologues },
    observations: Object.fromEntries(KINDS.map((kind) => [kind, observations[kind].map((item) => ({ ...item, lines: item.ids.slice(0, COMPOSE_LINES_PER_POINT).map((id) => shortLine(lineOf.get(id))) }))])),
    task: [
      "把这些分批得到的要点合成一张角色卡。重复的合并，互相矛盾的两边都写（并说明各在什么场合），只出现一次、依据很弱的丢掉。",
      "每一条都保留 ids（依据的行编号，可以合并多条的编号）。",
      "portrait：150-300 字，写这个人给人的整体印象，要具体到能和别的群友区分开，不要写成谁都适用的套话。",
      "voice：照着写就能模仿出 TA 的说话方式：tone（语气）、sentences（句子怎么组织、长短、标点和语气词）、catchphrases（TA 真的常用的词句，最多 8 个）。",
      `examples：挑最能代表 TA 的 ${MAX_EXAMPLES} 行以内的编号（优先 E 开头的对话，要覆盖不同的人和不同的情绪）。`,
    ],
    outputSchema: {
      oneLine: "一句话说清 TA 是谁（30 字以内）",
      portrait: "string",
      voice: { tone: "string", sentences: "string", catchphrases: ["string"] },
      stances: [{ topic: "string", view: "string", ids: ["E1"] }],
      attitudes: [{ toward: "string", how: "string", ids: ["E2"] }],
      humor: [{ kind: "string", ids: ["E3"] }],
      interests: [{ what: "string", ids: ["M2"] }],
      facts: [{ fact: "string", ids: ["M3"] }],
      examples: ["E1"],
    },
  }),
  maxTokens: COMPOSE_MAX_TOKENS,
});

const requireCard = (raw) => {
  requireObject(raw);
  if (text(raw.portrait).length === 0) {
    throw new Error("Invalid LLM JSON. Required string is missing: portrait");
  }
};

const cleanCard = (raw, known) => {
  const points = cleanPoints(raw, known);
  return {
    oneLine: text(raw.oneLine, 80),
    portrait: text(raw.portrait, 1200),
    voice: {
      tone: text(raw.voice?.tone, 400),
      sentences: text(raw.voice?.sentences, 600),
      catchphrases: list(raw.voice?.catchphrases).map((item) => text(item, 40)).filter((item) => item !== "" && !/^nt_\d+$/u.test(item)).slice(0, 8),
    },
    stances: points.stances.slice(0, MAX_POINTS),
    attitudes: points.attitudes.slice(0, MAX_POINTS),
    humor: points.humor.slice(0, 6),
    interests: points.interests.slice(0, MAX_POINTS),
    facts: points.facts.slice(0, MAX_POINTS),
    examples: idsOf(raw.examples, known).slice(0, MAX_EXAMPLES),
  };
};

/* ---------- the card as a prompt someone can paste ---------- */

const cardText = (card, name, lineOf) => {
  const bullets = (items, render) => (items.length === 0 ? "（材料里看不出来）" : items.map((item) => `- ${render(item)}`).join("\n"));
  return [
    `# ${name}`,
    card.oneLine,
    "",
    "## 这个人",
    card.portrait,
    "",
    "## 说话方式",
    `语气：${card.voice.tone}`,
    `句子：${card.voice.sentences}`,
    card.voice.catchphrases.length > 0 ? `常用的词句：${card.voice.catchphrases.join("、")}` : "",
    "",
    "## 看法和立场",
    bullets(card.stances, (item) => `${item.topic}：${item.view}`),
    "",
    "## 对不同的人",
    bullets(card.attitudes, (item) => `对 ${item.toward}：${item.how}`),
    "",
    "## 怎么开玩笑",
    bullets(card.humor, (item) => item.kind),
    "",
    "## 常聊的东西",
    bullets(card.interests, (item) => item.what),
    "",
    "## 关于自己",
    bullets(card.facts, (item) => item.fact),
    "",
    "## 真实对话",
    card.examples.map((id) => lineOf.get(id)?.replace(/^[EM]\d+ /u, "")).filter(Boolean).join("\n"),
  ].filter((line) => line !== "").join("\n").replace(/\n(## )/gu, "\n\n$1");
};

/* ---------- the whole card ---------- */

// progress(step, done, total): "observe" | "compose".
const buildCard = async (client, material, { progress = () => {} } = {}) => {
  const known = new Set([...material.exchanges, ...material.monologues].map((item) => item.id));
  const lineOf = new Map(material.batches.flat().map((line) => [line.slice(0, line.indexOf(" ")), line]));
  const observed = material.batches.map(() => null);
  let failedBatches = 0;
  let done = 0;
  const observe = async (lines, index) => {
    const inBatch = new Set(lines.map((line) => line.slice(0, line.indexOf(" "))));
    try {
      const raw = await callLlm(client, () => observePrompt(lines, material.names), { purpose: PURPOSE, messages: lines.length, validate: requireObject });
      observed[index] = cleanPoints(raw, inBatch);
    } catch (error) {
      // One refused or broken batch does not end the card; with none left it does.
      failedBatches += 1;
      if (failedBatches === material.batches.length) {
        throw error;
      }
    }
    done += 1;
    progress("observe", done, material.batches.length);
  };
  progress("observe", 0, material.batches.length);
  const waiting = [...material.batches.entries()];
  await Promise.all(Array.from({ length: OBSERVE_AT_ONCE }, async () => {
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
      await observe(next[1], next[0]);
    }
  }));
  const observations = pointsForCompose(observed.filter((points) => points !== null));
  if (KINDS.every((kind) => observations[kind].length === 0)) {
    throw new Error("AI 没有从这些聊天里看出可以写的内容。");
  }
  progress("compose", 0, 1);
  // The card may only rest on lines its writer was given.
  const given = new Set(KINDS.flatMap((kind) => observations[kind].flatMap((item) => item.ids)).filter((id) => known.has(id)));
  const card = cleanCard(await callLlm(client, () => composePrompt(observations, lineOf, material), { purpose: PURPOSE, validate: requireCard }), given);
  const name = material.names[0] ?? material.uin;
  const byId = new Map([...material.exchanges, ...material.monologues].map((item) => [item.id, item]));
  // Every line a point rests on, so the page can show it and jump to it.
  const evidence = Object.fromEntries([...new Set([...KINDS.flatMap((kind) => (card[kind] ?? []).flatMap((item) => item.ids)), ...card.examples])]
    .map((id) => [id, byId.get(id)]).filter(([, item]) => item !== undefined));
  return { card, text: cardText(card, name, lineOf), evidence, failedBatches };
};

module.exports = { buildCard, cleanCard, cleanPoints, observePrompt, composePrompt, pointsForCompose, PURPOSE };
