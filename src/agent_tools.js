"use strict";

// What an agent (Claude Code, Codex, Cursor and so on) can look up here: the
// MCP server (src/agent_mcp.js) hands these functions to it, read-only, over the
// summaries already made.
//
// An agent refuses, or stops trusting what it reads, when it is handed a
// group's raw chat. So by default it gets the AI's notes and not the chat
// itself, and topics that are about adult things are left out and counted.
// Raw messages are given only when the user turned them on in 设置.

const { formatHkt } = require("./unviewed_range");
const { levelOf, readGroups } = require("./group_levels");
const { digestsWithin } = require("./digest_store");
const { isAdult } = require("./adult_words");
const { periodBounds, isValidPeriod } = require("./digest_periods");

const DAY = 86400;
const TOPICS_PAGE = 40;
const MESSAGES_PAGE = 100;
const MAX_TERMS = 6;

const parse = (json) => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

const exists = (db, table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

const dayOf = (unix) => formatHkt(unix).slice(0, 10);

const checkedDay = (value, name) => {
  if (!isValidPeriod("day", value)) {
    throw new Error(`${name} must be a day written as YYYY-MM-DD.`);
  }
  return value;
};

// { from, to } as [startUnix, endUnix): the last `days` days when not given.
const rangeOf = ({ from_day: fromDay, to_day: toDay }, { now, days }) => {
  const last = toDay === undefined ? dayOf(now) : checkedDay(toDay, "to_day");
  const endUnix = periodBounds("day", last).endUnix;
  const first = fromDay === undefined ? dayOf(endUnix - days * DAY) : checkedDay(fromDay, "from_day");
  const startUnix = periodBounds("day", first).startUnix;
  if (startUnix >= endUnix) {
    throw new Error("from_day must not be after to_day.");
  }
  return { startUnix, endUnix, fromDay: first, toDay: last };
};

const offsetOf = (value) => Math.max(0, Number.parseInt(value, 10) || 0);

// The groups the user follows. One set to 只收图 is listed and not read.
const NOT_READ = "pictures";
const followed = ({ db, watchlist }) => {
  const name = db.prepare("SELECT name FROM group_names WHERE group_id = ?");
  return (watchlist ?? []).map((entry) => {
    const groupId = String(typeof entry === "string" ? entry : entry.groupId);
    return { groupId, name: name.get(groupId)?.name || entry.name || groupId, level: levelOf(entry) };
  });
};

// `group` is a number or part of a name.
const chosenGroups = (context, group) => {
  const groups = followed(context);
  const wanted = String(group ?? "").trim().toLowerCase();
  if (wanted.length === 0) {
    return groups.filter((item) => item.level !== NOT_READ);
  }
  const exact = groups.filter((item) => item.groupId === wanted || item.name.toLowerCase() === wanted);
  const found = exact.length > 0 ? exact : groups.filter((item) => item.name.toLowerCase().includes(wanted));
  if (found.length === 0) {
    throw new Error(`No followed group matches "${group}". Call list_groups to see their names.`);
  }
  const readable = found.filter((item) => item.level !== NOT_READ);
  if (readable.length === 0) {
    throw new Error(`The user set "${found[0].name}" to pictures only: no AI reads its chat.`);
  }
  return readable;
};

const listGroups = (context) => {
  const { db, now } = context;
  const recent = db.prepare("SELECT COUNT(*) AS messages, MAX(sent_at) AS last FROM messages WHERE group_id = ? AND sent_at >= ?");
  const noted = db.prepare("SELECT MIN(start_sent_at) AS first, MAX(end_sent_at) AS last FROM summary_chunks WHERE group_id = ? AND status = 'done'");
  return {
    groups: followed(context).map(({ groupId, name, level }) => {
      const week = recent.get(groupId, now - 7 * DAY);
      const notes = noted.get(groupId);
      return {
        id: groupId,
        name,
        messages_last_7_days: week.messages,
        summarized: notes.first === null ? null : { from_day: dayOf(notes.first), to_day: dayOf(notes.last) },
        ...(level === "pictures" ? { note: "The user collects only pictures from this group, so its chat is not summarized and cannot be read." } : {}),
      };
    }),
  };
};

// Every note of the finished pieces in range, newest first.
const notesOf = ({ db }, groups, { startUnix, endUnix }) => {
  const names = new Map(groups.map((group) => [group.groupId, group.name]));
  return db.prepare(`
    SELECT group_id AS groupId, start_sent_at AS startSentAt, end_sent_at AS endSentAt, partial_json AS partialJson
    FROM summary_chunks
    WHERE status = 'done' AND end_sent_at >= ? AND start_sent_at < ? AND group_id IN (SELECT value FROM json_each(?))
    ORDER BY end_sent_at DESC
  `).all(startUnix, endUnix, JSON.stringify([...names.keys()]))
    .map((row) => ({ ...row, groupName: names.get(row.groupId), partial: parse(row.partialJson) }))
    .filter((row) => row.partial !== null);
};

const RANK = { high: 0, medium: 1, low: 2 };

const topicsOf = (note) => (note.partial.topics ?? []).map((topic) => ({
  group: note.groupName,
  time: formatHkt(note.startSentAt).slice(0, 16),
  title: topic.title,
  summary: topic.summary,
  importance: topic.importance ?? "medium",
}));

// Shared end of every answer that lists topics.
const page = (all, { offset, includeAdult }) => {
  const kept = includeAdult ? all : all.filter((item) => !isAdult(item.title, item.summary));
  const items = kept.slice(offset, offset + TOPICS_PAGE);
  const next = offset + items.length;
  return {
    total: kept.length,
    items,
    ...(next < kept.length ? { next_offset: next } : {}),
    ...(kept.length < all.length ? { left_out_adult: all.length - kept.length } : {}),
  };
};

const readSummaries = (context, args) => {
  const range = rangeOf(args, { now: context.now, days: 1 });
  const groups = chosenGroups(context, args.group);
  const topics = notesOf(context, groups, range).flatMap(topicsOf)
    .filter((topic) => args.important_only !== true || topic.importance === "high");
  const { items, ...rest } = page(topics.sort((left, right) => (RANK[left.importance] ?? 1) - (RANK[right.importance] ?? 1)), { offset: offsetOf(args.offset), includeAdult: args.include_adult === true });
  return { from_day: range.fromDay, to_day: range.toDay, ...rest, topics: items };
};

const termsOf = (query) => {
  const terms = [...new Set(String(query ?? "").trim().toLowerCase().split(/\s+/u).filter((term) => term.length > 0))].slice(0, MAX_TERMS);
  if (terms.length === 0) {
    throw new Error("query must not be empty.");
  }
  return terms;
};

const has = (terms, texts) => {
  const text = texts.flat().filter((value) => typeof value === "string").join("\n").toLowerCase();
  return terms.every((term) => text.includes(term));
};

const hitsOf = (note, terms) => {
  const base = { group: note.groupName, time: formatHkt(note.startSentAt).slice(0, 16) };
  const { topics = [], newThings = [], qa = [], links = [] } = note.partial;
  return [
    ...topics.filter((item) => has(terms, [item.title, item.summary, item.details ?? []])).map((item) => ({ ...base, kind: "topic", title: item.title, summary: item.summary })),
    ...newThings.filter((item) => has(terms, [item.name, item.detail])).map((item) => ({ ...base, kind: "new_thing", title: item.name, summary: item.detail, ...(item.link ? { link: item.link } : {}) })),
    ...qa.filter((item) => has(terms, [item.question, item.answer])).map((item) => ({ ...base, kind: "question", title: item.question, summary: item.answer || "(not answered)" })),
    ...links.filter((item) => has(terms, [item.title, item.why, item.url])).map((item) => ({ ...base, kind: "link", title: item.title || item.url, summary: item.why ?? "", link: item.url })),
  ];
};

const search = (context, args) => {
  const terms = termsOf(args.query);
  const range = rangeOf(args, { now: context.now, days: 90 });
  const hits = notesOf(context, chosenGroups(context, args.group), range).flatMap((note) => hitsOf(note, terms));
  const { items, ...rest } = page(hits, { offset: offsetOf(args.offset), includeAdult: args.include_adult === true });
  return { from_day: range.fromDay, to_day: range.toDay, ...rest, results: items };
};

// Reports written from groups that may all be read. One that also covers
// another group (since unfollowed, or set to 只收图) is counted, not shown.
const reportsOf = ({ db, watchlist }) => {
  const groupIds = readGroups(watchlist);
  const digests = exists(db, "period_digests") ? db.prepare("SELECT kind, period, input_key AS inputKey, summary_json AS json FROM period_digests ORDER BY start_unix DESC, kind").all() : [];
  const articles = exists(db, "articles") ? db.prepare("SELECT id, title, from_day, to_day, groups_json AS groupsJson, result_json AS json FROM articles WHERE deleted_at IS NULL ORDER BY id DESC").all() : [];
  const mayRead = {
    digests: digests.length === 0 ? [] : digests.filter(digestsWithin(db, groupIds)),
    articles: articles.filter((article) => (parse(article.groupsJson) ?? [null]).every((group) => groupIds.includes(String(group?.groupId)))),
  };
  return { ...mayRead, leftOut: digests.length + articles.length - mayRead.digests.length - mayRead.articles.length };
};

const listReports = (context) => {
  const { digests, articles, leftOut } = reportsOf(context);
  return {
    digests: digests.map(({ kind, period, json }) => ({ id: `${kind}:${period}`, headline: parse(json)?.headline ?? "" })),
    articles: articles.map(({ id, title, from_day, to_day }) => ({ id: `article:${id}`, title, from_day, to_day })),
    ...(leftOut > 0 ? { left_out_other_groups: leftOut } : {}),
  };
};

// A finished report without what is about adult things: such a line, or an entry
// with such a line of its own, goes. -> { report, left } (left: how many went)
const cleanReport = (report) => {
  let left = 0;
  const clean = (value) => {
    if (Array.isArray(value)) {
      return value.filter((item) => {
        const own = typeof item === "string" ? [item] : Object.values(item ?? {});
        const adult = isAdult(...own);
        left += adult ? 1 : 0;
        return !adult;
      }).map(clean);
    }
    return value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)])) : value;
  };
  const whole = Object.fromEntries(Object.entries(clean(report)).map(([key, value]) => {
    const adult = typeof value === "string" && isAdult(value);
    left += adult ? 1 : 0;
    return [key, adult ? "" : value];
  }));
  return { report: whole, left };
};

const readReport = (context, args) => {
  const [kind, key] = String(args.id ?? "").split(/:(.*)/su);
  const { digests, articles } = reportsOf(context);
  const row = kind === "article" ? articles.find((article) => String(article.id) === key) : digests.find((digest) => digest.kind === kind && digest.period === key);
  const report = row ? parse(row.json) : null;
  if (report === null) {
    throw new Error(`There is no report "${args.id}". Call list_reports for the ids.`);
  }
  const { title, lead, sections, links } = report;
  const whole = kind !== "article" ? report : { title, lead, sections: sections.map(({ heading, paragraphs }) => ({ heading, paragraphs })), links };
  if (args.include_adult === true) {
    return whole;
  }
  const { report: cleaned, left } = cleanReport(whole);
  return left > 0 ? { ...cleaned, left_out_adult: left } : cleaned;
};

const readMessages = (context, args) => {
  const range = rangeOf(args, { now: context.now, days: 1 });
  const groups = chosenGroups(context, args.group);
  const terms = args.query === undefined ? [] : termsOf(args.query);
  const offset = offsetOf(args.offset);
  const names = new Map(groups.map((group) => [group.groupId, group.name]));
  const rows = context.db.prepare(`
    SELECT group_id AS groupId, sent_at AS sentAt, speaker, text FROM messages
    WHERE is_media = 0 AND sent_at >= ? AND sent_at < ? AND group_id IN (SELECT value FROM json_each(?))
      ${terms.map(() => "AND instr(lower(text), ?) > 0").join(" ")}
    ORDER BY sent_at, row_id LIMIT ${MESSAGES_PAGE + 1} OFFSET ?
  `).all(range.startUnix, range.endUnix, JSON.stringify([...names.keys()]), ...terms, offset);
  return {
    from_day: range.fromDay,
    to_day: range.toDay,
    ...(rows.length > MESSAGES_PAGE ? { next_offset: offset + MESSAGES_PAGE } : {}),
    messages: rows.slice(0, MESSAGES_PAGE).map((row) => ({ group: names.get(row.groupId), time: formatHkt(row.sentAt).slice(0, 16), speaker: row.speaker, text: row.text })),
  };
};

const text = (description) => ({ type: "string", description });
const RANGE = {
  from_day: text("First day, YYYY-MM-DD, Beijing time."),
  to_day: text("Last day, YYYY-MM-DD, Beijing time. Today when left out."),
};
const GROUP = { group: text("A group's id or part of its name. Every followed group when left out.") };
const OFFSET = { offset: { type: "integer", minimum: 0, description: "Where to go on: the next_offset of the last answer." } };
const INCLUDE_ADULT = { include_adult: { type: "boolean", description: "Also list topics about adult content. They are left out, and counted in left_out_adult, unless this is true." } };

const TOOLS = [
  {
    name: "list_groups",
    description: "The group chats the user follows: id, name, how busy each was in the last 7 days, and from which day to which day it has summaries.",
    properties: {},
    run: listGroups,
  },
  {
    name: "read_summaries",
    description: "What was talked about, as topics with a title and a short summary, most important first. The last day unless from_day and to_day say otherwise.",
    properties: { ...GROUP, ...RANGE, important_only: { type: "boolean", description: "Only the topics marked as important." }, ...INCLUDE_ADULT, ...OFFSET },
    run: readSummaries,
  },
  {
    name: "search_summaries",
    description: "Find topics, new tools and models, questions with their answers, and links by words. Every word must appear; the chat is mostly in Simplified Chinese, so search in Simplified Chinese and try other wordings when nothing is found. The last 90 days unless from_day says otherwise.",
    properties: { query: text("One or more words, separated by spaces."), ...GROUP, ...RANGE, ...INCLUDE_ADULT, ...OFFSET },
    required: ["query"],
    run: search,
  },
  {
    name: "list_reports",
    description: "The daily, weekly and monthly reports and the articles already written, with their ids. A quick way to learn what happened over a longer time.",
    properties: {},
    run: listReports,
  },
  {
    name: "read_report",
    description: "One report or article in full.",
    properties: { id: text("An id from list_reports, such as week:2026-12-14 or article:3."), ...INCLUDE_ADULT },
    required: ["id"],
    run: readReport,
  },
  {
    name: "read_messages",
    description: "The members' own messages, word for word, oldest first. Casual, unfiltered chat between strangers: use the summaries first and this only to check something exact.",
    properties: { ...GROUP, ...RANGE, query: text("Only messages with all of these words."), ...OFFSET },
    raw: true,
    run: readMessages,
  },
];

// rawMessages: the user's switch in 设置.
const toolsFor = ({ rawMessages }) => TOOLS.filter((tool) => tool.raw !== true || rawMessages === true);

// context: { db, watchlist, now, rawMessages }
const callTool = (context, name, args = {}) => {
  const tool = toolsFor(context).find((item) => item.name === name);
  if (tool === undefined) {
    throw new Error(TOOLS.some((item) => item.name === name)
      ? "Raw messages are turned off. The user can turn them on in ChatLens: 设置 → 给 AI 助手查询."
      : `There is no tool called "${name}".`);
  }
  const missing = (tool.required ?? []).find((key) => args[key] === undefined);
  if (missing !== undefined) {
    throw new Error(`${name} needs "${missing}".`);
  }
  return tool.run(context, args);
};

module.exports = { toolsFor, callTool, isAdult, TOPICS_PAGE, MESSAGES_PAGE };
