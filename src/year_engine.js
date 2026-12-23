"use strict";

// The stories of 年度回顾: what each month was about and the year's running
// jokes, written in one AI call from the summaries already made.

const { formatHkt } = require("./unviewed_range");
const { callLlm } = require("./llm_summarizer");
const { profileFor } = require("./llm_profiles");
const { digestsWithin } = require("./digest_store");
const { yearBounds } = require("./year_stats");

const MONTH_TOPICS = 45;
const MONTH_TOPICS_PER_GROUP = 7;
const JOKE_TOPICS = 60;
const JOKE = /梗|复读|名场面|黑话|绰号|外号|出典|烂话/u;
const SUMMARY_CHARS = [220, 140, 80, 40];
const MAX_REFS = 3;
const SHOWN_TOPICS = 3;

const text = (value, limit = 4000) => (typeof value === "string" ? value.trim().slice(0, limit) : "");
const arrayOf = (value) => (Array.isArray(value) ? value : []);

const parse = (json) => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

// groupIds: the groups an AI may read (src/group_levels.js readGroups).
const topicsOfYear = (db, year, groupIds) => {
  const { startUnix, endUnix } = yearBounds(year);
  const rows = db.prepare(`
    SELECT c.group_id AS groupId, COALESCE(NULLIF(n.name, ''), c.group_id) AS groupName, c.start_sent_at AS startSentAt,
           c.first_row_id AS rowId, c.partial_json AS partialJson
    FROM summary_chunks c LEFT JOIN group_names n ON n.group_id = c.group_id
    WHERE c.status = 'done' AND c.group_id IN (SELECT value FROM json_each(?)) AND c.end_sent_at >= ? AND c.start_sent_at < ? ORDER BY c.start_sent_at
  `).iterate(JSON.stringify(groupIds), startUnix, endUnix);
  const topics = [];
  for (const { partialJson, ...place } of rows) {
    const day = formatHkt(place.startSentAt).slice(0, 10);
    for (const topic of arrayOf(parse(partialJson)?.topics)) {
      const size = (Number(topic.messageCountEstimate) || 0) * (topic.importance === "high" ? 2 : topic.importance === "low" ? 0.5 : 1);
      topics.push({ ...place, day, month: day.slice(0, 7), title: text(topic.title, 120), summary: text(topic.summary, SUMMARY_CHARS[0]), size });
    }
  }
  return topics.filter((topic) => topic.title !== "");
};

const largest = (topics, count, perGroup = Infinity) => {
  const used = new Map();
  return [...topics].sort((left, right) => right.size - left.size).filter((topic) => {
    const taken = used.get(topic.groupId) ?? 0;
    used.set(topic.groupId, taken + 1);
    return taken < perGroup;
  }).slice(0, count);
};

// What the stories are written from, by month; `ref` is how one points back.
const materialOf = (db, year, groupIds) => {
  const topics = topicsOfYear(db, year, groupIds);
  const months = [...new Set(topics.map((topic) => topic.month))].sort().map((month) => ({
    month,
    topics: largest(topics.filter((topic) => topic.month === month), MONTH_TOPICS, MONTH_TOPICS_PER_GROUP),
  }));
  const jokes = largest(topics.filter((topic) => JOKE.test(`${topic.title}${topic.summary}`)), JOKE_TOPICS, 6);
  const chosen = [...new Set([...months.flatMap((month) => month.topics), ...jokes])];
  const refOf = new Map(chosen.map((topic, index) => [topic, index + 1]));
  const headlines = db.prepare("SELECT kind, period, period AS day, input_key AS inputKey, summary_json AS json FROM period_digests WHERE kind = 'day' AND period LIKE ? ORDER BY period").all(`${year}-%`)
    .filter(digestsWithin(db, groupIds)).map(({ day, json }) => ({ day, headline: text(parse(json)?.headline, 160) })).filter((item) => item.headline !== "");
  return { months, jokes, refOf, headlines, topics: new Map([...refOf].map(([topic, ref]) => [ref, topic])) };
};

const inputOf = ({ months, jokes, refOf, headlines }, summaryChars) => {
  const brief = (topic) => ({ ref: refOf.get(topic), day: topic.day.slice(5), group: topic.groupName, title: topic.title, summary: topic.summary.slice(0, summaryChars) });
  return {
    months: months.map(({ month, topics }) => ({
      month,
      headlines: headlines.filter((item) => item.day.startsWith(month)).map((item) => `${item.day.slice(8)}日 ${item.headline}`),
      topics: topics.map(brief),
    })),
    aboutJokes: jokes.map(brief),
  };
};

const STORY_SCHEMA = {
  months: [{ month: "YYYY-MM", title: "string", story: "string", refs: [1] }],
  jokes: [{ name: "string", what: "string", refs: [1] }],
};

const buildPrompt = ({ year, input, detail }) => ({
  system: [
    "你替一个人写他那些群聊的年度回顾。他自己就在这些群里，看的是热闹和回忆。",
    "只根据输入写，不要编造。输出必须是合法 JSON，不要使用 Markdown，不要输出额外解释。",
  ].join("\n"),
  user: JSON.stringify({
    task: `写 ${year} 年每个月发生了什么，和这一年群里的梗。`,
    rules: [
      "months 每个有内容的月份写一条，按时间排。",
      "story 分两截，合起来 90 到 160 字。前一截讲这个月好几个群都在聊、聊了不止一天的那件大事：是什么、大家为什么激动、后来怎样（headlines 和 topics 里反复出现的就是）。后一截讲一件最好笑或最有画面的小事。两截之间自然接上，不要写「大事」「小事」这种标签。",
      "写给一年后回头看的他：句子完整顺口，一读就懂。整个月最多出现两个人名，其余写「有人」「群友」「群里」。不要一句一句转述对话，不要写几点几分。",
      "title 是这个月的大事，8 到 16 个字，具体到东西或事件，像群友说起那个月会说的话。",
      "每个月的大事不能重复；都是新模型时，写出这一个和别的不一样在哪。",
      "jokes 挑 6 到 8 个这一年群里真的反复玩的梗、绰号或口头禅。name 是梗本身的原话；what 一句话说清它怎么来的、什么时候用，不超过 60 字。看不出来历的不要写。",
      "拿真人的身体、长相、隐私开的玩笑不要写进来，露骨的色情内容也不要。",
      "refs 写用到的输入编号，最多 3 个，最能看到那件事的放前面。",
      "不要写「总的来说」「见证了」「热议」「掀起」「标志着」这类套话，不要抒情，不要总结意义。",
      "第一次提到的产品，输入没说清是什么就直接用原名，绝不猜。",
      "用简体中文。",
    ],
    outputSchema: STORY_SCHEMA,
    input,
  }),
  maxTokens: profileFor(detail).digest.period.maxTokens,
  temperature: 0.6,
});

const placeOf = ({ groupId, groupName, startSentAt, rowId }) => ({ groupId, groupName, startSentAt, rowId });

const normalizeStory = (raw, material) => {
  const placesOf = (refs) => [...new Set(arrayOf(refs).map(Number))].filter((ref) => material.topics.has(ref)).slice(0, MAX_REFS).map((ref) => placeOf(material.topics.get(ref)));
  const known = new Set(material.months.map((month) => month.month));
  return {
    months: arrayOf(raw.months)
      .map((item) => ({ month: text(item?.month, 7), title: text(item?.title, 60), story: text(item?.story, 600), places: placesOf(item?.refs) }))
      .filter((item) => known.has(item.month) && item.title !== "" && item.story !== ""),
    jokes: arrayOf(raw.jokes)
      .map((item) => ({ name: text(item?.name, 40), what: text(item?.what, 200), places: placesOf(item?.refs) }))
      .filter((item) => item.name !== "" && item.what !== ""),
  };
};

// What a month shows when no AI wrote about it: its largest topics.
const topicsShown = (material) => material.months.map(({ month, topics }) => ({
  month,
  topics: largest(topics, SHOWN_TOPICS, 1).map((topic) => ({ title: topic.title, ...placeOf(topic) })),
}));

const writeStory = async (client, { year, material }) => {
  const raw = await callLlm(client, (detail) => {
    const limit = profileFor(detail).digest.period.inputChars;
    const inputs = SUMMARY_CHARS.map((chars) => inputOf(material, chars));
    const input = inputs.find((item) => JSON.stringify(item).length <= limit) ?? inputs.at(-1);
    return buildPrompt({ year, input, detail });
  }, {
    purpose: "year",
    messages: 0,
    validate: (answer) => {
      if (arrayOf(answer?.months).length === 0) {
        throw new Error("Invalid LLM JSON. Required array is missing: months");
      }
    },
  });
  return normalizeStory(raw, material);
};

module.exports = { materialOf, topicsShown, writeStory, normalizeStory };
