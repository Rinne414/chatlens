"use strict";

// The numbers of 年度回顾: one pass over a year of stored messages, group by
// group in the order they were said. Everything here is counted, nothing is
// judged; the stories come from src/year_engine.js.

const { formatHkt } = require("./unviewed_range");

const HOUR = 3600;
const BEIJING = 8 * HOUR;
const MAX_PHRASE = 10;
// A phrase is everyone's when this many people said it: what a bot answers, or
// one person's catchphrase, is not.
const PHRASE_PEOPLE = 40;
const COLLECT_PEOPLE_AFTER = 40;
const CHAIN_PEOPLE = 5;
// Said by everyone everywhere: nothing about this year or these groups.
const BLAND = new Set(["对", "对的", "对啊", "是", "是的", "不是", "好", "好的", "好吧", "嗯", "嗯嗯", "哦", "哦哦", "可以", "没有", "没", "有", "不知道", "行", "这个", "看看", "什么", "谢谢"]);
// What is typed at a bot (nt_1), not said to people.
const COMMAND = /^[a-z]*[\d_][\w ]*$|\b\w+_\w+/iu;
const ONLY_BRACKETS = /^[（）()。.，,…]+$/u;
const isWorthTelling = (text) => !BLAND.has(text) && !ONLY_BRACKETS.test(text) && (!COMMAND.test(text) || /^6+$/u.test(text));
// Messages without a known sender are stored under this number.
const NOBODY = "0";
const NIGHT = [2, 5];
const PROGRESS_EVERY = 200000;
const TOP = { phrases: 14, chains: 3, groups: 8, people: 5, days: 1 };

const yearBounds = (year) => ({
  startUnix: Date.UTC(year, 0, 1) / 1000 - BEIJING,
  endUnix: Date.UTC(year + 1, 0, 1) / 1000 - BEIJING,
});

const add = (map, key, by = 1) => map.set(key, (map.get(key) ?? 0) + by);
const topOf = (map, count, valueOf = (value) => value) => [...map].sort((left, right) => valueOf(right[1]) - valueOf(left[1])).slice(0, count);

// The same thing typed in two widths is one phrase.
const phraseOf = (text) => {
  const phrase = text.trim().replaceAll("?", "？").replaceAll("!", "！").replaceAll("(", "（").replaceAll(")", "）");
  return phrase === "" || phrase.length > MAX_PHRASE || /^[@/#]|\n|https?:/u.test(phrase) ? null : phrase;
};

const newPhrases = () => {
  const counts = new Map();
  const people = new Map();
  return {
    say: (phrase, uin) => {
      const count = (counts.get(phrase) ?? 0) + 1;
      counts.set(phrase, count);
      if (count >= COLLECT_PEOPLE_AFTER) {
        people.set(phrase, (people.get(phrase) ?? new Set()).add(uin));
      }
    },
    everyones: () => [...people].filter(([text, uins]) => uins.size >= PHRASE_PEOPLE && isWorthTelling(text))
      .map(([text, uins]) => ({ text, count: counts.get(text), people: uins.size }))
      .sort((left, right) => right.count - left.count),
  };
};

// The same words from different people one right after another, in one group.
const newChains = () => {
  const found = [];
  let run = null;
  const close = () => {
    if (run !== null && run.uins.size >= CHAIN_PEOPLE) {
      found.push({ text: run.text.slice(0, 60), people: run.uins.size, groupId: run.groupId, rowId: run.rowId, sentAt: run.sentAt });
    }
    run = null;
  };
  return {
    hear: (row, text) => {
      if (run === null || run.groupId !== row.groupId || run.text !== text) {
        close();
        run = { text, groupId: row.groupId, rowId: row.rowId, sentAt: row.sentAt, uins: new Set() };
      }
      run.uins.add(row.uin);
    },
    longest: () => {
      close();
      return found.sort((left, right) => right.people - left.people).slice(0, TOP.chains);
    },
  };
};

const ROWS = `
  SELECT group_id AS groupId, row_id AS rowId, sent_at AS sentAt, speaker_uin AS uin, speaker, is_self AS isSelf, is_media AS isMedia,
         at_uins AS atUins, reply_to_uin AS replyTo, CASE WHEN is_media = 1 THEN '' ELSE text END AS text
  FROM messages WHERE group_id = ? AND sent_at >= ? AND sent_at < ? ORDER BY sent_at, row_id`;

// myUins: every account that is the user's. progress(done) is told how many messages were read.
const collectYear = (db, { year, myUins, progress = () => {} }) => {
  const { startUnix, endUnix } = yearBounds(year);
  const mine = new Set(myUins.map(String));
  const groups = new Map(db.prepare("SELECT group_id AS id, name FROM group_names").all().map((row) => [row.id, row.name]));
  const days = new Map();
  const hours = new Map();
  const perGroup = new Map();
  const people = new Map();
  const phrases = newPhrases();
  const myPhrases = new Map();
  const chains = newChains();
  const me = { messages: 0, hours: Array(24).fill(0), groups: new Map(), repliedTo: new Map(), repliedBy: new Map(), at: 0 };
  let messages = 0;
  let media = 0;
  let first = null;
  let last = null;

  const personOf = (row) => {
    const person = people.get(row.uin) ?? { name: "", named: 0, messages: 0, media: 0, night: 0 };
    if (row.speaker !== "" && row.sentAt >= person.named) {
      person.name = row.speaker;
      person.named = row.sentAt;
    }
    people.set(row.uin, person);
    return person;
  };

  const count = (row) => {
    messages += 1;
    if (messages % PROGRESS_EVERY === 0) {
      progress(messages);
    }
    first = first === null ? row.sentAt : Math.min(first, row.sentAt);
    last = last === null ? row.sentAt : Math.max(last, row.sentAt);
    const local = row.sentAt + BEIJING;
    const hour = Math.floor((local % 86400) / HOUR);
    add(days, Math.floor(local / 86400));
    add(hours, `${row.groupId}|${Math.floor(row.sentAt / HOUR)}`);
    add(perGroup, row.groupId);
    const isMine = row.isSelf === 1 || mine.has(row.uin);
    if (row.uin !== "" && row.uin !== NOBODY) {
      const person = personOf(row);
      person.messages += 1;
      person.media += row.isMedia;
      person.night += hour >= NIGHT[0] && hour < NIGHT[1] ? 1 : 0;
      person.isMe = isMine;
    }
    if (isMine) {
      me.messages += 1;
      me.hours[hour] += 1;
      add(me.groups, row.groupId);
      if (row.replyTo !== null && row.replyTo !== "" && !mine.has(row.replyTo)) {
        add(me.repliedTo, row.replyTo);
      }
    } else if (mine.has(row.replyTo)) {
      add(me.repliedBy, row.uin);
    }
    if (!isMine && row.atUins !== "" && row.atUins !== null && [...mine].some((uin) => row.atUins.includes(uin))) {
      me.at += 1;
    }
    if (row.isMedia === 1) {
      media += 1;
      return;
    }
    const text = row.text.trim();
    const phrase = phraseOf(text);
    if (phrase !== null) {
      phrases.say(phrase, row.uin);
      if (isMine) {
        add(myPhrases, phrase);
      }
    }
    if (text !== "") {
      chains.hear(row, text);
    }
  };

  for (const { id } of db.prepare("SELECT DISTINCT group_id AS id FROM scan_ranges UNION SELECT group_id FROM group_names").all()) {
    for (const row of db.prepare(ROWS).iterate(id, startUnix, endUnix)) {
      count(row);
    }
  }
  if (messages === 0) {
    return null;
  }

  const nameOf = (uin) => people.get(uin)?.name || uin;
  const groupOf = (groupId) => ({ groupId, name: groups.get(groupId) || groupId });
  const others = new Map([...people].filter(([, person]) => person.isMe !== true));
  const topPeople = (key) => topOf(others, TOP.people, (person) => person[key]).map(([uin, person]) => ({ uin, name: person.name || uin, count: person[key] })).filter((person) => person.count > 0);
  const dayText = (day) => formatHkt(day * 86400 - BEIJING + 12 * HOUR).slice(0, 10);
  const [busiestDay] = topOf(days, 1);
  const [busiestHour] = topOf(hours, 1);
  const person = (entry) => (entry === undefined ? null : { uin: entry[0], name: nameOf(entry[0]), count: entry[1] });
  return {
    year,
    messages,
    media,
    groups: perGroup.size,
    people: people.size,
    firstUnix: first,
    lastUnix: last,
    days: [...days].sort((left, right) => left[0] - right[0]).map(([day, value]) => [dayText(day), value]),
    topGroups: topOf(perGroup, TOP.groups).map(([groupId, value]) => ({ ...groupOf(groupId), count: value })),
    busiestDay: { day: dayText(busiestDay[0]), count: busiestDay[1] },
    busiestHour: { ...groupOf(busiestHour[0].split("|")[0]), startUnix: Number(busiestHour[0].split("|")[1]) * HOUR, count: busiestHour[1] },
    talkers: topPeople("messages"),
    nightOwls: topPeople("night"),
    posters: topPeople("media"),
    phrases: phrases.everyones().slice(0, TOP.phrases),
    chains: chains.longest().map(({ groupId, ...rest }) => ({ ...rest, ...groupOf(groupId) })),
    me: me.messages === 0 ? null : {
      messages: me.messages,
      hours: me.hours,
      groups: topOf(me.groups, 3).map(([groupId, value]) => ({ ...groupOf(groupId), count: value })),
      groupCount: me.groups.size,
      phrases: topOf(new Map([...myPhrases].filter(([text]) => isWorthTelling(text))), 5).map(([text, value]) => ({ text, count: value })),
      repliedTo: person(topOf(me.repliedTo, 1)[0]),
      repliedBy: person(topOf(me.repliedBy, 1)[0]),
      at: me.at,
    },
  };
};

module.exports = { collectYear, yearBounds, phraseOf };
