"use strict";

/* ---------- 年度回顾 ----------
   The year as one very long chat: a line for every day down the left (the
   longer, the more was said), what each month was about beside it, what
   everyone says as their bubbles and my own on the right. Counted by
   src/year_stats.js, told by src/year_engine.js; it belongs to 回顾. */

const YEAR_POLL_MS = 2000;
const YEAR_ORIGIN = { view: "year", label: "年度回顾" };
const YEAR_SECONDS_A_MESSAGE = 3;
const YEAR_CHAIN_SHOWN = 6;
const YEAR_PEOPLE_SHOWN = 3;

const yearState = { data: null, error: null, pollTimer: null, hideNames: false, saving: false };

const yearRunning = () => yearState.data?.job?.status === "running";
const yearNumber = (value) => Number(value).toLocaleString("zh-CN");
const yearDayText = (day) => `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;

const yearShow = () => {
  if (app.view === "year") {
    renderYearView();
  }
};

/* ---------- loading ---------- */

const loadYear = async (year = yearState.data?.year ?? null) => {
  try {
    yearState.data = await api(`/api/year${year === null ? "" : `?year=${year}`}`);
    yearState.error = null;
  } catch (error) {
    yearState.error = error.message;
  }
};

const yearPoll = () => {
  clearTimeout(yearState.pollTimer);
  if (app.view !== "year" || !yearRunning()) {
    return;
  }
  yearState.pollTimer = setTimeout(async () => {
    await loadYear();
    yearShow();
    yearPoll();
  }, YEAR_POLL_MS);
};

const startYear = async ({ storyOnly = false } = {}) => {
  try {
    yearState.data.job = await api("/api/year", { method: "POST", body: JSON.stringify({ year: yearState.data.year, storyOnly }) });
  } catch (error) {
    notifyError(error);
  }
  yearShow();
  yearPoll();
};

/* ---------- pieces ---------- */

const yearOpenChat = (place) => openMessagesView({
  groupId: place.groupId, groupName: place.groupName ?? place.name, fromUnix: place.startSentAt - 600,
  scrollToTime: place.startSentAt, scrollToRowIds: place.rowId ? [place.rowId] : [], origin: YEAR_ORIGIN,
});

const yearChatLink = (place, label = "看当时") => el("button", { class: "year-link", type: "button", onclick: () => yearOpenChat(place) }, label);

// A name, or what stands in for it when the picture must not show any.
const yearName = (name, instead) => (yearState.hideNames ? instead : name);

const yearSay = (side, ...children) => el("div", { class: `year-say ${side}` }, children);

const yearSection = (title, ...children) => el("section", { class: "year-section" }, el("h3", {}, title), children);

const yearHeader = (stats) => {
  const days = Math.round((stats.messages * YEAR_SECONDS_A_MESSAGE) / 86400);
  return el("header", { class: "year-head" },
    el("h2", {}, String(stats.year)),
    el("p", { class: "year-total" }, el("strong", {}, yearNumber(stats.messages)), " 条消息"),
    el("p", {}, `来自 ${yearNumber(stats.groups)} 个群的 ${yearNumber(stats.people)} 个人。`,
      days >= 2 ? `一条看 ${YEAR_SECONDS_A_MESSAGE} 秒，不吃不睡要看 ${yearNumber(days)} 天。` : ""));
};

/* the days, one line each */

const yearDayLine = ([day, count], most) => el("button", {
  class: `year-day ${count === most ? "most" : ""}`,
  type: "button",
  tabindex: "-1",
  title: `${yearDayText(day)}，${yearNumber(count)} 条`,
  "aria-label": `${yearDayText(day)}，${yearNumber(count)} 条，打开这一天`,
  onclick: () => openReviewView({ day }),
}, el("i", { style: `width:${Math.max(1.5, (count / most) * 100).toFixed(1)}%` }));

// Every day of the month up to the last one with messages: a day without any is a gap.
const yearMonthDays = (stats, month) => {
  const counts = new Map(stats.days);
  const from = stats.days[0][0];
  const to = stats.days.at(-1)[0];
  const length = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  return Array.from({ length }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`)
    .filter((day) => day >= from && day <= to)
    .map((day) => [day, counts.get(day) ?? 0]);
};

const yearMonthTold = (month, story, topics) => {
  if (yearState.hideNames) {
    return null;
  }
  if (story !== undefined) {
    return [
      el("h4", {}, story.title),
      el("p", {}, story.story),
      story.places.length === 0 ? null : el("p", { class: "year-links" }, story.places.map((place) => yearChatLink(place, `${place.groupName} ${unixToHkt(place.startSentAt).slice(5, 10)}`))),
    ];
  }
  return el("ul", { class: "year-topics" }, topics.map((topic) => el("li", {}, yearChatLink(topic, topic.title))));
};

const yearMonths = (stats, story) => {
  const most = Math.max(...stats.days.map(([, count]) => count));
  const months = [...new Set(stats.days.map(([day]) => day.slice(0, 7)))];
  return el("section", { class: "year-months", "aria-label": "每个月" }, el("p", { class: "year-aside" }, "左边一条线是一天，越长越热闹。"), months.map((month) => {
    const days = yearMonthDays(stats, month);
    const total = days.reduce((sum, [, count]) => sum + count, 0);
    const busiest = days.some(([day]) => day === stats.busiestDay.day);
    return el("div", { class: "year-month" },
      el("div", { class: "year-days" }, days.map((day) => yearDayLine(day, most))),
      el("div", { class: "year-month-text" },
        el("p", { class: "year-month-name" }, el("strong", {}, `${Number(month.slice(5))}月`), ` ${yearNumber(total)} 条`),
        yearMonthTold(month, story?.months.find((item) => item.month === month), stats.topics.find((item) => item.month === month)?.topics ?? []),
        busiest ? el("p", { class: "year-peak" }, `最吵的一天是 ${yearDayText(stats.busiestDay.day)}：${yearNumber(stats.busiestDay.count)} 条。`) : null));
  }));
};

/* what everyone says */

const yearPhrases = ({ phrases }) => {
  if (phrases.length === 0) {
    return null;
  }
  const most = Math.sqrt(phrases[0].count);
  return yearSection("大家说得最多的",
    el("div", { class: "year-phrases" }, phrases.map((phrase) => el("div", { class: "year-phrase", title: `${yearNumber(phrase.people)} 个人说过` },
      el("div", { class: "year-say theirs", style: `font-size:${(15 + 27 * (Math.sqrt(phrase.count) / most)).toFixed(1)}px` }, phrase.text),
      el("span", { class: "year-count" }, `${yearNumber(phrase.count)} 次`)))));
};

const yearChain = ({ chains }) => {
  const [longest] = chains;
  if (longest === undefined) {
    return null;
  }
  return yearSection("最长的一次复读",
    el("div", { class: "year-chain" }, Array.from({ length: Math.min(YEAR_CHAIN_SHOWN, longest.people) }, () => yearSay("theirs", longest.text)),
      longest.people > YEAR_CHAIN_SHOWN ? el("p", { class: "year-aside" }, `……还有 ${longest.people - YEAR_CHAIN_SHOWN} 条一样的`) : null),
    el("p", {}, `${longest.people} 个人一个接一个，中间没有人打断。${unixToHkt(longest.sentAt).slice(5, 10).replace("-", "月")}日，${yearName(`「${longest.name}」`, "某个群")}。`,
      yearChatLink({ groupId: longest.groupId, groupName: longest.name, startSentAt: longest.sentAt, rowId: longest.rowId })));
};

const yearJokes = (story) => (story === null || story.jokes.length === 0 || yearState.hideNames ? null : yearSection("今年的梗",
  el("div", { class: "year-jokes" }, story.jokes.map((joke) => el("div", { class: "year-joke" },
    yearSay("theirs", joke.name),
    el("p", {}, joke.what, joke.places.length === 0 ? null : yearChatLink(joke.places[0])))))));

/* me */

const yearHours = (hours) => {
  const most = Math.max(...hours);
  return el("div", { class: "year-hours", role: "img", "aria-label": `说话最多的是 ${hours.indexOf(most)} 点` },
    hours.map((count, hour) => el("span", { class: count === most ? "most" : "", title: `${hour} 点，${yearNumber(count)} 句` }, el("i", { style: `height:${Math.max(3, (count / most) * 100).toFixed(1)}%` }), hour % 6 === 0 ? el("small", {}, String(hour)) : null)));
};

const yearMe = ({ me }) => {
  if (me === null) {
    return null;
  }
  const top = me.hours.indexOf(Math.max(...me.hours));
  return yearSection("我",
    yearSay("mine", `我说了 ${yearNumber(me.messages)} 句`, me.groupCount > 1 ? `，在 ${me.groupCount} 个群里` : ""),
    me.groups.length > 0 && me.groupCount > 1 ? yearSay("mine", `最常待在${yearName(`「${me.groups[0].name}」`, "一个群")}，${yearNumber(me.groups[0].count)} 句`) : null,
    yearSay("mine wide", el("p", {}, `${top} 点话最多`), yearHours(me.hours)),
    me.phrases.length === 0 ? null : yearSay("mine", `口头禅：${me.phrases.slice(0, 3).map((phrase) => `${phrase.text} ×${yearNumber(phrase.count)}`).join("，")}`),
    me.at > 0 ? el("p", { class: "year-note" }, `有人 @ 了我 ${yearNumber(me.at)} 次。`) : null,
    me.repliedTo === null ? null : el("p", { class: "year-note" }, `我回得最多的是${yearName(me.repliedTo.name, "一位群友")}，${yearNumber(me.repliedTo.count)} 次。`,
      me.repliedBy === null ? "" : me.repliedBy.uin === me.repliedTo.uin ? `回我最多的也是这个人，${yearNumber(me.repliedBy.count)} 次。` : `回我最多的是${yearName(me.repliedBy.name, "另一位")}，${yearNumber(me.repliedBy.count)} 次。`));
};

/* the most of everything */

const yearRanking = (label, people, unit) => (people.length === 0 ? null : el("div", { class: "year-rank" },
  el("dt", {}, label),
  el("dd", {}, people.slice(0, YEAR_PEOPLE_SHOWN).map((person, index) => el("span", {}, el("b", {}, yearName(person.name, `第 ${index + 1} 名`)), ` ${yearNumber(person.count)} ${unit}`)))));

const yearMosts = (stats) => {
  const { busiestHour, topGroups } = stats;
  return yearSection("群里的第一名",
    el("dl", { class: "year-ranks" },
      yearRanking("最热闹的群", topGroups, "条"),
      yearRanking("说得最多", stats.talkers, "条"),
      yearRanking("凌晨 2 到 5 点还在说", stats.nightOwls, "条"),
      yearRanking("发图最多", stats.posters, "张"),
      el("div", { class: "year-rank" },
        el("dt", {}, "最吵的一小时"),
        el("dd", {}, el("span", {}, `${yearDayText(unixToHkt(busiestHour.startUnix).slice(0, 10))} ${Number(unixToHkt(busiestHour.startUnix).slice(11, 13))} 点，${yearName(`「${busiestHour.name}」`, "一个群")}一小时说了 ${yearNumber(busiestHour.count)} 条。`,
          yearChatLink({ groupId: busiestHour.groupId, groupName: busiestHour.name, startSentAt: busiestHour.startUnix }))))));
};

/* ---------- the page ---------- */

const yearRoll = ({ stats, story }) => el("article", { class: "year-roll", id: "year-roll" },
  yearHeader(stats),
  yearMonths(stats, story),
  yearPhrases(stats),
  yearChain(stats),
  yearJokes(story),
  yearMe(stats),
  yearMosts(stats),
  el("footer", { class: "year-foot" }, `${yearDayText(stats.days[0][0])}到 ${yearDayText(stats.days.at(-1)[0])}，这台电脑收到的消息。没收到的不在里面。`));

const yearProgress = (job) => {
  const line = [...(job.logTail ?? [])].reverse().find((item) => item.startsWith("year step=")) ?? "";
  const match = /year step=(\w+) (\d+)/u.exec(line);
  return match?.[1] === "story" ? "正在写每个月的故事" : `正在数消息${Number(match?.[2]) > 0 ? `，已数 ${yearNumber(match[2])} 条` : ""}`;
};

const yearWaiting = (job) => el("div", { class: "card year-waiting" }, waiting(yearProgress(job), "可以先去看别的页面。", Date.parse(job.startedAt)));

const yearIntro = ({ year, aiReady }) => el("section", { class: "card year-intro" },
  el("h2", {}, `${year} 年度回顾`),
  el("p", {}, `把 ${year} 年收到的消息全部数一遍：每个月发生了什么、大家说得最多的话、你自己说了多少。`),
  el("div", { class: "row" },
    el("button", { class: "btn primary", type: "button", onclick: () => startYear() }, "做一份"),
    el("span", { class: "kb-meta" }, aiReady ? "用 1 次 AI，通常几分钟" : "没有配置 AI，所以只有数字，没有每个月的故事")));

const yearTools = ({ year, years, review, job, aiReady }) => {
  const failed = job?.status === "failed" ? job.error : null;
  return el("div", { class: "year-tools" },
    years.length > 1 ? el("div", { class: "row" }, years.map((item) => el("button", { class: `chip ${item === year ? "on" : ""}`, type: "button", "aria-pressed": String(item === year), onclick: () => loadYear(item).then(yearShow) }, `${item} 年`))) : null,
    failed === null ? null : el("div", { class: "notice risk" }, `没有做完：${failed}`),
    review === null ? null : el("div", { class: "row" },
      el("button", { class: "btn", type: "button", disabled: yearState.saving, onclick: () => saveYearPicture() }, yearState.saving ? "正在存…" : "存成一张长图"),
      el("label", { class: "year-hide" }, el("input", { type: "checkbox", checked: yearState.hideNames, onchange: (event) => { yearState.hideNames = event.target.checked; renderYearView(); } }), "不带人名、群名和故事"),
      el("span", { class: "year-spacer" }),
      aiReady ? el("button", { class: "btn small ghost", type: "button", disabled: yearRunning(), onclick: () => startYear({ storyOnly: true }) }, review.story === null ? "写每个月的故事" : "故事换一版") : null,
      el("button", { class: "btn small ghost", type: "button", disabled: yearRunning(), onclick: () => startYear() }, "重新数一遍")));
};

const renderYearView = () => {
  const root = $("#view-year");
  if (root === null) {
    return;
  }
  const { data, error } = yearState;
  if (data === null) {
    setChildren(root, error === null ? el("div", { class: "card" }, waiting("正在读取")) : el("div", { class: "notice risk" }, error));
    return;
  }
  if (data.year === null) {
    setChildren(root, el("div", { class: "card" }, el("p", {}, "还没有收到消息。")));
    return;
  }
  setChildren(root, el("div", { class: "year-page" },
    yearTools(data),
    yearRunning() ? yearWaiting(data.job) : data.review === null ? yearIntro(data) : null,
    data.review === null ? null : yearRoll(data.review)));
};

const openYearView = async () => {
  showView("year");
  renderYearView();
  await loadYear();
  yearShow();
  yearPoll();
};

/* ---------- one long picture ---------- */

const YEAR_PICTURE_SCALE = 2;
// The tallest canvas browsers draw.
const YEAR_PICTURE_MAX_SIDE = 16000;
const YEAR_PICTURE_PAD = 28;

// The page's colours and fonts as they are now, so that night mode gives a dark picture.
const yearPictureStyle = async () => {
  const css = await (await fetch("/year.css")).text();
  const page = getComputedStyle(document.documentElement);
  const tokens = [...new Set([...css.matchAll(/var\((--[\w-]+)/gu)].map((match) => match[1]))].map((name) => `${name}:${page.getPropertyValue(name)}`).join(";");
  const body = getComputedStyle(document.body);
  const base = `${tokens};box-sizing:border-box;padding:${YEAR_PICTURE_PAD}px;background:${page.getPropertyValue("--bg")};color:${body.color};font-family:${body.fontFamily};font-size:14px;line-height:1.6`;
  return { css, base: base.replaceAll("&", "&amp;").replaceAll("\"", "'") };
};

const yearPicture = async (roll) => {
  const { css, base } = await yearPictureStyle();
  const copy = roll.cloneNode(true);
  for (const link of copy.querySelectorAll(".year-link, .year-links")) {
    if (!link.closest(".year-topics")) {
      link.remove();
    }
  }
  // Without its links the copy is shorter than the page: measured where the page's styles apply.
  copy.style.cssText = `position:absolute;visibility:hidden;width:${roll.offsetWidth}px`;
  roll.after(copy);
  const width = roll.offsetWidth + YEAR_PICTURE_PAD * 2;
  const height = copy.offsetHeight + YEAR_PICTURE_PAD * 2;
  copy.remove();
  copy.removeAttribute("style");
  // Names can hold characters no XML may contain.
  const markup = new XMLSerializer().serializeToString(copy).replaceAll(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, "");
  const scale = Math.min(YEAR_PICTURE_SCALE, YEAR_PICTURE_MAX_SIDE / height);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}"><foreignObject width="${width}" height="${height}"><div xmlns="http://www.w3.org/1999/xhtml" style="${base}"><style>*{box-sizing:border-box}${css.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</style>${markup}</div></foreignObject></svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d").drawImage(image, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob === null ? reject(new Error("图片太大，这个浏览器存不了。")) : resolve(blob)), "image/png");
  });
};

const saveYearPicture = async () => {
  yearState.saving = true;
  renderYearView();
  try {
    const blob = await yearPicture($("#year-roll"));
    const url = URL.createObjectURL(blob);
    const link = el("a", { href: url, download: `ChatLens ${yearState.data.year} 年度回顾.png` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    notify("已存到浏览器的下载文件夹。");
  } catch (error) {
    notifyError(error);
  } finally {
    yearState.saving = false;
    renderYearView();
  }
};
