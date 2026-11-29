"use strict";

// Pure parts of 补回来 (src/server/qq_fill_ops.js drives QQ through
// scripts/qq_fill.ps1): reading the time labels QQ shows in a chat, and the
// range the next refresh has to read again.

const DAY_SECONDS = 86400;
const WEEKDAYS = "日一二三四五六";
const FILL_RANGE_KEY = "qq_fill_range_v1";
// The range read in, whose messages still wait for a summary.
const FILL_SUMMARY_KEY = "qq_fill_summary_v1";
const BEIJING_OFFSET_SECONDS = 8 * 3600;
const MAX_SUMMARY_DAYS = 14;

const CLOCK = /(\d{1,2}):(\d{2})(?::\d{2})?\s*$/u;
const FULL_DATE = /(\d{4})[/\-年.](\d{1,2})[/\-月.](\d{1,2})/u;
const SHORT_DATE = /(?:^|\D)(\d{1,2})[/\-月.](\d{1,2})(?:日)?\s/u;

const localMidnight = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());

// The day a label names, as a local-midnight Date, or null when it names none.
const labelDay = (label, now) => {
  const today = localMidnight(now);
  const shifted = (days) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days);
  const full = FULL_DATE.exec(label);
  if (full !== null) {
    return new Date(Number(full[1]), Number(full[2]) - 1, Number(full[3]));
  }
  if (label.includes("前天")) {
    return shifted(2);
  }
  if (label.includes("昨天")) {
    return shifted(1);
  }
  const weekday = /(?:星期|周)([日一二三四五六天])/u.exec(label);
  if (weekday !== null) {
    const wanted = weekday[1] === "天" ? 0 : WEEKDAYS.indexOf(weekday[1]);
    // The most recent such day before today (QQ says 昨天, not the weekday, for yesterday).
    const back = (today.getDay() - wanted + 7) % 7 || 7;
    return shifted(back);
  }
  const short = SHORT_DATE.exec(label);
  if (short !== null) {
    const guess = new Date(today.getFullYear(), Number(short[1]) - 1, Number(short[2]));
    // A month and day with no year is the latest such day that is not in the future.
    return guess > today ? new Date(today.getFullYear() - 1, Number(short[1]) - 1, Number(short[2])) : guess;
  }
  return /^\s*\d{1,2}:\d{2}/u.test(label) ? today : null;
};

// "17:46", "昨天 16:48", "星期五 22:52", "2026/11/20 21:15" as QQ shows them
// between messages, in this computer's local time. Unix seconds, or null for
// a label that cannot be read.
const parseStamp = (label, now = new Date()) => {
  const text = String(label ?? "").trim();
  const clock = CLOCK.exec(text);
  if (clock === null || Number(clock[1]) > 23 || Number(clock[2]) > 59) {
    return null;
  }
  const day = labelDay(text, now);
  if (day === null) {
    return null;
  }
  return Math.floor(new Date(day.getFullYear(), day.getMonth(), day.getDate(), Number(clock[1]), Number(clock[2])).getTime() / 1000);
};

// "progress={...}" / "result={...}" lines of the helper.
const parseHelperLine = (line) => {
  const match = /^(progress|result)=(\{.*\})\s*$/u.exec(line);
  if (match === null) {
    return null;
  }
  try {
    return { kind: match[1], data: JSON.parse(match[2]) };
  } catch {
    return null;
  }
};

// The range still to be read again, widened by a new one. QQ stores what it
// downloaded with the messages' own old times, which the regular refresh
// (the last 48 hours) may no longer reach.
const widenRange = (saved, { fromUnix, toUnix }) => {
  const valid = saved !== null && Number.isFinite(saved?.fromUnix) && Number.isFinite(saved?.toUnix);
  return valid
    ? { fromUnix: Math.min(saved.fromUnix, fromUnix), toUnix: Math.max(saved.toUnix, toUnix) }
    : { fromUnix, toUnix };
};

// The part of the saved range the regular re-read (from lateFromUnix on) does
// not cover, or null. A day of margin on the old side: QQ downloads in pages.
const extraReadRange = (saved, lateFromUnix) => {
  if (saved === null || !Number.isFinite(saved?.fromUnix) || saved.fromUnix >= lateFromUnix) {
    return null;
  }
  return { fromUnix: saved.fromUnix - DAY_SECONDS, toUnix: lateFromUnix };
};

// The Beijing days (YYYY-MM-DD) a range touches, newest first, at most
// MAX_SUMMARY_DAYS of them: what a refresh queues for summary after the
// downloaded messages are in (they lie before the last summary, so the
// regular chunker never reaches them).
const daysOfRange = (range) => {
  if (range === null || !Number.isFinite(range?.fromUnix) || !Number.isFinite(range?.toUnix) || range.fromUnix > range.toUnix) {
    return [];
  }
  const dayOf = (unix) => new Date((unix + BEIJING_OFFSET_SECONDS) * 1000).toISOString().slice(0, 10);
  const days = [];
  for (let unix = range.toUnix; days.length < MAX_SUMMARY_DAYS; unix -= DAY_SECONDS) {
    const day = dayOf(Math.max(unix, range.fromUnix));
    if (days.at(-1) !== day) {
      days.push(day);
    }
    if (unix <= range.fromUnix) {
      break;
    }
  }
  return days;
};

module.exports = { parseStamp, parseHelperLine, widenRange, extraReadRange, daysOfRange, FILL_RANGE_KEY, FILL_SUMMARY_KEY };
