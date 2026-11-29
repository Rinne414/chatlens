"use strict";

/* ---------- 群: how time reads ----------
   Both lists of the page (现在在聊 → 按时间, and 在聊什么) are grouped by day:
   the date is said once, in the day's heading, and a row only says its
   clock time. Stretches QQ never stored on this computer
   (src/message_gaps.js) get a row of their own between the topics, so a day
   with two topics reads as "the rest was not received", not as a quiet day. */

const GROUP_WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const DAY_STRIP_KEY = "cc-group-day-strip";
const GAP_HOUR_SHARE = 0.5;

const dayOfUnix = (unix) => unixToHkt(unix).slice(0, 10);
const clockOfUnix = (unix) => unixToHkt(unix).slice(11, 16);

// "11月28日 周六", and 今天 / 昨天 beside it for the two days people call so.
const groupDayHeading = (day, extra = null) => {
  const near = day === todayDay() ? "今天" : day === shiftDay(todayDay(), -1) ? "昨天" : "";
  return el("h4", { class: "gp-day-head" },
    el("span", {}, `${shortDay(day)} 周${GROUP_WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]}`),
    near ? el("span", { class: "gp-day-near" }, near) : null,
    extra);
};

// A moment as read from a row of `day`: the clock alone on that day, 次日 for
// the day after, the date otherwise.
const momentFromDay = (day, unix) => {
  const other = dayOfUnix(unix);
  if (other === day) {
    return clockOfUnix(unix);
  }
  return `${other === shiftDay(day, 1) ? "次日" : shortDay(other)} ${clockOfUnix(unix)}`;
};

const clockSpan = (startUnix, endUnix) => (endUnix === null || clockOfUnix(endUnix) === clockOfUnix(startUnix) && dayOfUnix(endUnix) === dayOfUnix(startUnix)
  ? clockOfUnix(startUnix)
  : `${clockOfUnix(startUnix)}–${momentFromDay(dayOfUnix(startUnix), endUnix)}`);

/* --- a stretch QQ did not store --- */

const GAP_HELP = [
  "QQ 没开或没联网时收不到消息，再打开后只下载每个群最新的一部分。",
  "在 QQ 里打开这个群往上翻到这段，QQ 才会下载；之后 ChatLens 刷新时自己收进来（超过两天的，每周补查一次）。",
  "收进来的消息要到「回顾」补齐那一天才会总结。",
];

// The row sits under `day`: the gap's own first day, or the first day shown
// when it began earlier.
const gapRow = (gap, day) => {
  const id = `gap-${gap.fromAt}`;
  const open = app.groupPage.expanded.has(id);
  const beganEarlier = dayOfUnix(gap.fromAt) !== day;
  return el("div", { class: "gp-gap" },
    el("span", { class: "gp-gap-time" }, beganEarlier ? `到 ${clockOfUnix(gap.toAt)}` : `${clockOfUnix(gap.fromAt)} 起`),
    el("span", { class: "gp-gap-main" },
      el("strong", {}, "QQ 没收到这段消息"),
      el("span", { class: "gp-gap-facts" },
        beganEarlier ? `从 ${shortDay(dayOfUnix(gap.fromAt))} ${clockOfUnix(gap.fromAt)} 起` : `${gap.open ? "至少到" : "到"} ${momentFromDay(day, gap.toAt)}`,
        ` · 约 ${briefNumber(gap.missing)} 条`),
      el("button", { class: "kb-facet-more gp-gap-how", type: "button", "aria-expanded": String(open), onclick: () => toggleGroupExpanded(id) }, open ? "收起" : "怎么补")),
    open ? el("div", { class: "gp-gap-help" }, GAP_HELP.map((line) => el("p", {}, linked(line)))) : null);
};

/* --- 在聊什么: days of topics with the gaps between them --- */

const topicStartOf = (item) => item.stats?.firstAt ?? item.stats?.startAt ?? null;

// [{ day, items, gaps }] newest day first: the server's days, plus a day for
// a gap that begins on one without topics. A gap that began before the first
// shown moment goes under that moment's day.
const daysWithGaps = (timeline, gaps, fromUnix) => {
  const byDay = new Map(timeline.map((day) => [day.day, { day: day.day, items: day.items, gaps: [] }]));
  for (const gap of gaps) {
    const day = dayOfUnix(Math.max(gap.fromAt, fromUnix));
    const entry = byDay.get(day) ?? { day, items: [], gaps: [] };
    byDay.set(day, { ...entry, gaps: [...entry.gaps, gap] });
  }
  return [...byDay.values()].sort((left, right) => right.day.localeCompare(left.day));
};

// One day's rows in reading order. While some of the day's topics are still
// folded (`partial`), a gap past the last shown topic waits with them.
const dayRows = (day, items, order, partial) => {
  const dayStart = dayStartUnix(day.day);
  const rows = [
    ...items.map((item) => ({ at: topicStartOf(item) ?? dayStart, topic: item })),
    ...day.gaps.map((gap) => ({ at: Math.max(gap.fromAt, dayStart), gap })),
  ].sort((left, right) => (order === "newest" ? right.at - left.at : left.at - right.at));
  return partial ? rows.slice(0, rows.findLastIndex((row) => row.topic !== undefined) + 1) : rows;
};

/* --- the day at a glance: 24 hours, how busy, and what was not received --- */

const dayStripOn = () => wallReadPref(DAY_STRIP_KEY, "0") === "1";

const gapShareOfHour = (gaps, hourStart) => gaps.reduce((share, gap) =>
  share + Math.max(0, Math.min(gap.toAt, hourStart + 3600) - Math.max(gap.fromAt, hourStart)) / 3600, 0);

const dayStrip = (day, hourly, gaps, peak) => {
  const hours = hourly.find((entry) => entry.day === day)?.hours ?? Array.from({ length: 24 }, () => 0);
  const dayStart = dayStartUnix(day);
  const now = Math.floor(Date.now() / 1000);
  return el("span", { class: "gp-strip", role: "img", "aria-label": `${shortDay(day)} 每小时的消息数` },
    hours.map((count, hour) => {
      const hourStart = dayStart + hour * 3600;
      const missing = gapShareOfHour(gaps, hourStart) >= GAP_HOUR_SHARE;
      const state = hourStart > now ? "later" : missing ? "gap" : count === 0 ? "none" : "some";
      return el("span", {
        class: `gp-strip-hour ${state}`,
        style: state === "some" ? `--level: ${(0.25 + 0.75 * Math.sqrt(count / peak)).toFixed(2)}` : undefined,
        title: `${hour} 点：${state === "gap" ? "QQ 没收到" : state === "later" ? "还没到" : `${briefNumber(count)} 条`}`,
      }, hour % 6 === 0 ? el("i", {}, String(hour)) : null);
    }));
};

const stripPeak = (hourly) => Math.max(1, ...hourly.flatMap((entry) => entry.hours));

/* --- 现在在聊 → 按时间: the brief's stretches, by day --- */

// Newest first: the brief's own stretches and the gaps inside its window.
const briefRows = (items, gaps, brief) => {
  const to = brief.updatedAt;
  const from = Number.isFinite(brief.windowStart) ? brief.windowStart : 0;
  return [
    ...items.map((item) => ({ at: hktToUnix(item.start), item })),
    ...gaps.filter((gap) => gap.toAt > from && gap.fromAt < to).map((gap) => ({ at: gap.fromAt, gap })),
  ].sort((left, right) => (right.at ?? 0) - (left.at ?? 0));
};

const briefMomentRow = ({ at, item }) => el(at === null ? "div" : "button", {
  class: "gp-brief-moment",
  type: at === null ? undefined : "button",
  title: item.summary,
  onclick: at === null ? undefined : () => openGroupChatAt(at),
},
el("span", { class: "gp-brief-moment-time" }, at === null ? "" : clockSpan(at, hktToUnix(item.end))),
el("strong", {}, item.title),
item.summary ? el("span", { class: "gp-brief-moment-sum" }, item.summary) : null);

// Consecutive rows of one day under one heading.
const briefDays = (rows) => {
  const days = [];
  for (const row of rows) {
    const day = row.at === null ? "" : dayOfUnix(row.at);
    if (days.at(-1)?.day === day) {
      days.at(-1).rows.push(row);
    } else {
      days.push({ day, rows: [row] });
    }
  }
  return el("div", { class: "gp-brief-days" }, days.map(({ day, rows: dayRowList }) => el("div", { class: "gp-brief-day" },
    day === "" ? null : groupDayHeading(day),
    el("ol", {}, dayRowList.map((row) => el("li", {}, row.gap ? gapRow(row.gap, day) : briefMomentRow(row)))))));
};
