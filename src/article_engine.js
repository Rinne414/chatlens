"use strict";

// 写成文章: some groups, some days, one piece of prose to read from top to
// bottom. It is written from the chunk summaries the briefing already made
// (src/briefing_engine.js), so it costs one AI call; what was not summarized
// yet is counted and said, never guessed.

const review = require("./review_store");
const { callLlm, currentDetail, currentModel } = require("./llm_summarizer");
const { profileFor } = require("./llm_profiles");
const { periodBounds } = require("./digest_periods");

const DAY = 86400;
const URL_PATTERN = /^https?:\/\//iu;
const MAX_REFS = 6;
// What each chunk gives, from the most to the least; the first that fits the
// level's input budget is used.
const TRIMS = [
  { topics: 20, details: 8, quotes: 4, things: 20, qa: 12, loose: 8 },
  { topics: 12, details: 5, quotes: 2, things: 10, qa: 6, loose: 4 },
  { topics: 8, details: 3, quotes: 1, things: 6, qa: 4, loose: 2 },
  { topics: 5, details: 1, quotes: 1, things: 4, qa: 2, loose: 0 },
  { topics: 3, details: 0, quotes: 0, things: 2, qa: 1, loose: 0 },
];

const arrayOf = (value) => (Array.isArray(value) ? value : []);
const text = (value, max = 4000) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const texts = (value, count, max) => arrayOf(value).map((item) => text(item, max)).filter(Boolean).slice(0, count);
const parse = (json) => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};
const clock = (unix) => new Date((unix + 8 * 3600) * 1000).toISOString().slice(5, 16).replace("T", " ");

const marks = (list) => list.map(() => "?").join(", ");

const rangeOf = ({ fromDay, toDay }) => ({ startUnix: periodBounds("day", fromDay).startUnix, endUnix: periodBounds("day", toDay).endUnix });

const dayText = (unix) => new Date((unix + 8 * 3600) * 1000).toISOString().slice(0, 10);

// The chosen days on which these groups can have messages: a choice that
// starts long before the first one, or ends in the future, is cut to them.
const daysOf = (db, { groupIds, fromDay, toDay }) => {
  // Two look-ups in the index; one query asking for both reads the whole group.
  const ends = db.prepare("SELECT (SELECT MIN(sent_at) FROM messages WHERE group_id = @groupId) AS first, (SELECT MAX(sent_at) FROM messages WHERE group_id = @groupId) AS last");
  const rows = groupIds.map((groupId) => ends.get({ groupId })).filter((row) => row.first !== null);
  if (rows.length === 0) {
    return [];
  }
  const range = rangeOf({ fromDay, toDay });
  const dayStart = (unix) => rangeOf({ fromDay: dayText(unix), toDay: dayText(unix) }).startUnix;
  const startUnix = Math.max(range.startUnix, dayStart(Math.min(...rows.map((row) => row.first))));
  const endUnix = Math.min(range.endUnix, dayStart(Math.max(...rows.map((row) => row.last))) + DAY);
  return startUnix >= endUnix ? [] : Array.from({ length: Math.round((endUnix - startUnix) / DAY) }, (_, index) => dayText(startUnix + index * DAY));
};

// The finished chunk summaries of the chosen groups and days, by time. `ref`
// is how the article points back at the chat.
const chunksOf = (db, { groupIds, fromDay, toDay }) => {
  const { startUnix, endUnix } = rangeOf({ fromDay, toDay });
  return db.prepare(`
    SELECT c.group_id AS groupId, COALESCE(NULLIF(n.name, ''), c.group_id) AS groupName, c.start_sent_at AS startSentAt,
           c.end_sent_at AS endSentAt, c.first_row_id AS firstRowId, c.message_count AS messageCount, c.partial_json AS partialJson
    FROM summary_chunks c LEFT JOIN group_names n ON n.group_id = c.group_id
    WHERE c.status = 'done' AND c.partial_json IS NOT NULL AND c.end_sent_at >= ? AND c.start_sent_at < ? AND c.group_id IN (${marks(groupIds)})
    ORDER BY c.start_sent_at, c.group_id
  `).all(startUnix, endUnix, ...groupIds)
    .map((row) => ({ ...row, partial: parse(row.partialJson) }))
    .filter((row) => row.partial !== null)
    .map(({ partialJson, ...row }, index) => ({ ...row, ref: index + 1 }));
};

const groupNameOf = (db, groupId) => db.prepare("SELECT name FROM group_names WHERE group_id = ?").get(groupId)?.name || groupId;

const compact = (chunk, trim) => {
  const { partial } = chunk;
  return {
    ref: chunk.ref,
    group: chunk.groupName,
    time: `${clock(chunk.startSentAt)} – ${clock(chunk.endSentAt)}`,
    messages: chunk.messageCount,
    summary: text(partial.summary, 600),
    topics: arrayOf(partial.topics).slice(0, trim.topics).map((topic) => ({
      title: text(topic?.title, 100),
      summary: text(topic?.summary, 600),
      ...(trim.details > 0 ? { details: texts(topic?.details, trim.details, 300) } : {}),
      ...(trim.quotes > 0 ? { quotes: texts(topic?.evidence, trim.quotes, 200) } : {}),
    })),
    newThings: arrayOf(partial.newThings).slice(0, trim.things).map((item) => ({ name: text(item?.name, 100), detail: text(item?.detail, 300), link: URL_PATTERN.test(text(item?.link)) ? text(item.link) : null })),
    qa: arrayOf(partial.qa).slice(0, trim.qa).map((item) => ({ question: text(item?.question, 200), answer: text(item?.answer, 400) || null })),
    ...(trim.loose > 0 ? { loose: arrayOf(partial.uncategorized).slice(0, trim.loose).map((item) => text(`${text(item?.speaker, 40)}：${text(item?.note, 200)}`, 260)) } : {}),
  };
};

// { parts, trimmed }: the fullest version that fits.
const articleInput = (chunks, maxChars) => {
  for (const [index, trim] of TRIMS.entries()) {
    const parts = chunks.map((chunk) => compact(chunk, trim));
    if (JSON.stringify(parts).length <= maxChars || index === TRIMS.length - 1) {
      return { parts, trimmed: index > 0 };
    }
  }
  return { parts: [], trimmed: false };
};

// What the article can and cannot cover, before any AI call, in text messages:
// { messages, summarized, queued, missing }.
const coverageOf = (db, { groupIds, fromDay, toDay }) => {
  const total = { messages: 0, summarized: 0, queued: 0, missing: 0 };
  for (const day of daysOf(db, { groupIds, fromDay, toDay })) {
    const counts = review.summaryCounts(db, { day, groupIds });
    for (const key of Object.keys(total)) {
      total[key] += counts[key];
    }
  }
  return total;
};

const ARTICLE_SCHEMA = {
  title: "string",
  lead: "string",
  sections: [{ heading: "string", paragraphs: ["string"], refs: [1] }],
  links: [{ name: "string", url: "string" }],
};

const buildPrompt = ({ parts, groups, fromDay, toDay, focus, detail }) => ({
  system: [
    "你替一个没空爬楼的人写群聊纪事。读完这一篇，他就不用再去翻聊天记录。",
    "输入是群聊每一段的整理笔记。只根据输入写，不要编造；输入里没有结论的事，就写还没有结论。",
    "输出必须是合法 JSON，不要使用 Markdown，不要输出额外解释。",
  ].join("\n"),
  user: JSON.stringify({
    task: `把${groups.length === 1 ? `「${groups[0]}」` : `${groups.length} 个群`} ${fromDay === toDay ? fromDay : `${fromDay} 到 ${toDay}`} 的聊天写成一篇能从头读到尾的文章。`,
    ...(focus === "" ? {} : { focus: `读者只想看和「${focus}」有关的内容。无关的不要写；如果输入里没有，sections 给空数组，在 lead 里直说没有。` }),
    rules: [
      "title 像文章标题，点出这段时间最大的一件事，不要出现「总结」「纪要」「速览」这类字眼。",
      "读者只有几分钟，写给一个聪明但不在群里的人看：先想清楚哪几件事值得他知道，其余的不写。宁可少写几件，把每件讲明白。",
      "lead 是开头一段，2-3 句，每句不长，先说完最值得知道的事。",
      "sections 按事情分，不按群分，也不按时间记流水账。同一件事几个群都在聊，就写在一起，并写清哪个群怎么说。",
      "每一节只讲一件事：怎么回事，为什么有人在意，关键的分歧或进展，现在到哪一步。第一次提到的工具、黑话，输入里说清楚了是什么，就用半句话带过；没说清楚就直接用原名，绝不猜它是什么、是哪家的。",
      "一段只说一个意思，2-5 句，句子要短。一段里最多出现 3 个人名；谁说的不重要时就写「有人」。不要把一串人名和数字堆在一起。",
      "没有下文的闲聊、没人回答的零碎问题，直接略过，不要写「没有人回答」「没有给出链接」。只有读者会关心结果的大事，才用一句话说还没定。",
      "paragraphs 是完整的段落，不要写成列表。精彩的原话可以用「」直接引用，每节最多一两句，只能引用输入 quotes 里有的话。",
      "人名用输入里的群昵称，太长或带花体、符号的可以缩短到认得出来。",
      "不要写空话和感想：不要「总的来说」「值得注意的是」「引发热议」「可以看出」，也不要在每节末尾总结意义。",
      "最后可以有一节，用一两段收几件真正有用的小事（能领的额度、新出的工具、教程），没有就不要。",
      "refs 写这一节用到的输入编号，最多 6 个，最关键的放前面。",
      "links 只列文章里提到、而且输入里带链接的东西，照抄链接；没有就给空数组。",
      `全文不超过 ${detail === "detailed" ? 3000 : 2000} 字，最多 7 节，最大的事写得最长。事情少就写短，不要凑字数。`,
      "用简体中文。",
    ],
    outputSchema: ARTICLE_SCHEMA,
    input: parts,
  }),
  maxTokens: profileFor(detail).digest.period.maxTokens,
  temperature: 0.5,
});

const requireArticle = (raw) => {
  if (text(raw?.title) === "" || text(raw?.lead) === "") {
    throw new Error("Invalid LLM JSON. Required strings are missing: title, lead");
  }
};

// refs become places in the chat; a link the notes do not contain is dropped.
const normalizeArticle = (raw, chunks) => {
  const byRef = new Map(chunks.map((chunk) => [chunk.ref, chunk]));
  const known = new Set(chunks.flatMap((chunk) => [...arrayOf(chunk.partial.newThings).map((item) => text(item?.link)), ...arrayOf(chunk.partial.links).map((item) => text(item?.url))]));
  const placeOf = ({ groupId, groupName, startSentAt, endSentAt, firstRowId }) => ({ groupId, groupName, startSentAt, endSentAt, rowId: firstRowId });
  return {
    title: text(raw.title, 120),
    lead: text(raw.lead),
    sections: arrayOf(raw.sections)
      .map((section) => ({
        heading: text(section?.heading, 120),
        paragraphs: arrayOf(section?.paragraphs).map((item) => text(item)).filter(Boolean),
        places: [...new Set(arrayOf(section?.refs).map(Number))].filter((ref) => byRef.has(ref)).slice(0, MAX_REFS).map((ref) => placeOf(byRef.get(ref))),
      }))
      .filter((section) => section.paragraphs.length > 0),
    links: arrayOf(raw.links)
      .map((item) => ({ name: text(item?.name, 120), url: text(item?.url, 1000) }))
      .filter((item) => item.name !== "" && URL_PATTERN.test(item.url) && known.has(item.url)),
  };
};

const writeArticle = async (db, client, { groupIds, fromDay, toDay, focus = "" }) => {
  const chunks = chunksOf(db, { groupIds, fromDay, toDay });
  if (chunks.length === 0) {
    throw new Error("这几天还没有总结可以写。先点「先把没总结的补上」，或换几天再试。");
  }
  const groups = [...new Map(chunks.map((chunk) => [chunk.groupId, chunk.groupName]))].map(([groupId, name]) => ({ groupId, name }));
  let trimmed = false;
  const raw = await callLlm(client, (detail) => {
    const input = articleInput(chunks, profileFor(detail).digest.period.inputChars);
    trimmed = input.trimmed;
    return buildPrompt({ parts: input.parts, groups: groups.map((group) => group.name), fromDay, toDay, focus: text(focus, 200), detail });
  }, { purpose: "article", messages: chunks.reduce((total, chunk) => total + chunk.messageCount, 0), validate: requireArticle });
  const written = new Set(groups.map((group) => group.groupId));
  return {
    groups,
    // Chosen, but nothing of it was there to write about.
    silent: groupIds.filter((groupId) => !written.has(groupId)).map((groupId) => groupNameOf(db, groupId)),
    ...normalizeArticle(raw, chunks),
    focus: text(focus, 200),
    trimmed,
    coverage: coverageOf(db, { groupIds, fromDay, toDay }),
    model: currentModel(client),
    detail: currentDetail(client),
  };
};

module.exports = { writeArticle, coverageOf, articleInput, chunksOf, daysOf };
