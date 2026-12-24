"use strict";

/* ---------- 写成文章 ----------
   Some groups, some days, one piece to read from top to bottom
   (src/article_engine.js). It belongs to 回顾 in the rail; a group's page
   opens it with that group and its range already chosen. */

const ARTICLE_POLL_MS = 2500;
// Counting what is summarized goes through every message of the choice, so it
// is asked less often, and no more once nothing has moved for ten minutes.
const ARTICLE_FILL_POLL_MS = 10000;
const ARTICLE_FILL_QUIET_POLLS = 60;
const ARTICLE_ORIGIN = { view: "article", label: "文章" };
const ARTICLE_RANGES = [["今天", 1, 0], ["昨天", 1, 1], ["最近 3 天", 3, 0], ["最近 7 天", 7, 0], ["最近 30 天", 30, 0]];

const ARTICLE_PHONE_GROUPS = 8;

const articleState = {
  groupIds: [],
  allGroups: false,
  fromDay: null,
  toDay: null,
  focus: "",
  plan: null,
  planKey: "",
  filling: false,
  quietPolls: 0,
  list: [],
  hasMore: false,
  job: null,
  // The article on screen; null shows the form.
  current: null,
  removed: null,
  error: null,
  pollTimer: null,
};

const articleRunning = () => articleState.job?.status === "running";
const articleDayText = (day) => `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;
const articleDaysText = ({ fromDay, toDay }) => (fromDay === toDay ? articleDayText(fromDay) : `${articleDayText(fromDay)} – ${articleDayText(toDay)}`);
const articleGroupName = (groupId) => groupChoices().find((group) => group.groupId === groupId)?.name ?? groupId;
const articleAt = (path) => `/api/article${path}`;
const articlePost = (path, body) => api(articleAt(path), { method: "POST", body: JSON.stringify(body) });

const articleShow = () => {
  if (app.view === "article") {
    renderArticleView();
  }
};

/* ---------- loading ---------- */

const loadArticleList = async ({ append = false } = {}) => {
  const result = await api(articleAt(`?offset=${append ? articleState.list.length : 0}`));
  articleState.job = result.job;
  articleState.list = append ? [...articleState.list, ...result.articles] : result.articles;
  articleState.hasMore = result.articles.length === result.pageSize;
};

const articleChoice = () => ({ groupIds: articleState.groupIds, fromDay: articleState.fromDay, toDay: articleState.toDay });

// How much of the choice is summarized already; an answer for an older choice is dropped.
const loadArticlePlan = async () => {
  const choice = articleChoice();
  const key = JSON.stringify(choice);
  articleState.planKey = key;
  if (choice.groupIds.length === 0) {
    articleState.plan = null;
    articleShow();
    return;
  }
  try {
    const plan = await api(articleAt(`/plan?groupIds=${choice.groupIds.join(",")}&from=${choice.fromDay}&to=${choice.toDay}`));
    if (articleState.planKey === key) {
      articleState.plan = plan;
      articleState.error = null;
    }
  } catch (error) {
    if (articleState.planKey === key) {
      articleState.plan = null;
      articleState.error = error.message;
    }
  }
  articleShow();
};

const articlePoll = () => {
  const isFilling = articleState.filling && app.view === "article";
  if (articleState.pollTimer !== null || (!articleRunning() && !isFilling)) {
    return;
  }
  articleState.pollTimer = setTimeout(async () => {
    articleState.pollTimer = null;
    const wasRunning = articleRunning();
    try {
      await loadArticleList();
      if (wasRunning && articleState.job?.status === "done") {
        await openArticle(articleState.job.result.id);
      } else if (wasRunning && articleState.job?.status === "failed") {
        articleState.error = articleState.job.error;
      }
      if (articleState.filling && !articleRunning()) {
        const before = articleState.plan?.queued;
        await loadArticlePlan();
        const queued = Number(articleState.plan?.queued) || 0;
        articleState.quietPolls = queued === before ? articleState.quietPolls + 1 : 0;
        articleState.filling = queued > 0 && articleState.quietPolls < ARTICLE_FILL_QUIET_POLLS;
        articleShow();
      }
    } catch (error) {
      articleState.error = error.message;
    }
    if (wasRunning && !articleRunning()) {
      articleShow();
    }
    articlePoll();
  }, articleRunning() ? ARTICLE_POLL_MS : ARTICLE_FILL_POLL_MS);
};

/* ---------- actions ---------- */

const openArticle = async (id, { step = true } = {}) => {
  articleState.current = await api(articleAt(`/item?id=${id}`));
  articleState.removed = null;
  if (app.view === "article") {
    if (step) {
      markViewStep({ id });
    }
    renderArticleView();
    window.scrollTo(0, 0);
  }
};

const articleCompose = ({ step = true } = {}) => {
  articleState.current = null;
  if (step) {
    markViewStep({ id: null });
  }
  renderArticleView();
};

const chooseArticleRange = (fromDay, toDay) => {
  articleState.fromDay = fromDay;
  articleState.toDay = toDay;
  renderArticleView();
  loadArticlePlan();
};

const toggleArticleGroup = (groupId) => {
  articleState.groupIds = articleState.groupIds.includes(groupId)
    ? articleState.groupIds.filter((id) => id !== groupId)
    : [...articleState.groupIds, groupId];
  renderArticleView();
  loadArticlePlan();
};

const startArticle = async () => {
  articleState.error = null;
  try {
    articleState.job = await articlePost("", { ...articleChoice(), focus: articleState.focus });
  } catch (error) {
    articleState.error = error.message;
  }
  renderArticleView();
  articlePoll();
};

const fillArticle = async () => {
  articleState.error = null;
  try {
    await articlePost("/fill", articleChoice());
    articleState.filling = true;
    articleState.quietPolls = 0;
    await loadArticlePlan();
  } catch (error) {
    articleState.error = error.message;
    renderArticleView();
  }
  articlePoll();
};

const removeArticle = async (article) => {
  await articlePost("/delete", { id: article.id });
  articleState.list = articleState.list.filter((item) => item.id !== article.id);
  articleState.removed = article;
  articleCompose();
};

const bringArticleBack = async () => {
  const { id } = articleState.removed;
  await articlePost("/restore", { id });
  await loadArticleList();
  await openArticle(id);
};

// The same groups, days and topic again, ready to change.
const articleAgain = (article) => {
  articleState.groupIds = article.groups.map((group) => group.groupId);
  articleState.fromDay = article.fromDay;
  articleState.toDay = article.toDay;
  articleState.focus = article.focus ?? "";
  articleCompose();
  loadArticlePlan();
};

const articleMarkdown = (article) => [
  `# ${article.title}`,
  `${article.groups.map((group) => group.name).join("、")} · ${articleDaysText(article)}`,
  article.lead,
  ...article.sections.flatMap((section) => [section.heading === "" ? null : `## ${section.heading}`, ...section.paragraphs]),
  article.links.length === 0 ? null : article.links.map((link) => `- [${link.name}](${link.url})`).join("\n"),
].filter(Boolean).join("\n\n");

const copyArticle = async (article) => {
  try {
    await navigator.clipboard.writeText(articleMarkdown(article));
    notify("已复制全文。");
  } catch {
    notify("复制失败：浏览器没有给剪贴板权限。", { isError: true });
  }
};

/* ---------- the form ---------- */

const articleGroupPicker = () => {
  const everyGroup = groupsByLevel(groupChoices()).flatMap((part) => part.groups);
  // On a phone the list would push the days and the button off the screen.
  const isShort = isPhoneLayout() && !articleState.allGroups && everyGroup.length > ARTICLE_PHONE_GROUPS;
  const groups = isShort ? everyGroup.filter((group, index) => index < ARTICLE_PHONE_GROUPS || articleState.groupIds.includes(group.groupId)) : everyGroup;
  const sets = app.state?.groupSets ?? [];
  return el("section", { class: "article-field" },
    el("h3", {}, "哪些群", articleState.groupIds.length > 0 ? el("span", { class: "kb-meta" }, `已选 ${articleState.groupIds.length} 个`) : null),
    sets.length === 0 ? null : el("div", { class: "chips article-sets" }, el("span", { class: "kb-meta" }, "常用组合"),
      sets.map((set) => el("button", {
        class: "chip",
        type: "button",
        onclick: () => {
          articleState.groupIds = [...set.groupIds];
          renderArticleView();
          loadArticlePlan();
        },
      }, set.name))),
    el("div", { class: "chips" }, groups.map((group) => {
      const on = articleState.groupIds.includes(group.groupId);
      return el("button", { class: `chip ${on ? "on" : ""}`, type: "button", "aria-pressed": String(on), onclick: () => toggleArticleGroup(group.groupId) }, group.name);
    }), isShort ? el("button", { class: "chip article-all-groups", type: "button", onclick: () => { articleState.allGroups = true; renderArticleView(); } }, `全部 ${everyGroup.length} 个群`) : null));
};

const articleDayPicker = () => {
  const today = digestToday();
  const { fromDay, toDay } = articleState;
  return el("section", { class: "article-field" },
    el("h3", {}, "哪几天"),
    el("div", { class: "row" },
      el("div", { class: "chips" }, ARTICLE_RANGES.map(([label, days, back]) => {
        const to = digestShiftDay(today, -back);
        const from = digestShiftDay(to, -(days - 1));
        return el("button", { class: `chip ${from === fromDay && to === toDay ? "on" : ""}`, type: "button", onclick: () => chooseArticleRange(from, to) }, label);
      })),
      el("span", { class: "article-dates" },
        el("input", { type: "date", value: fromDay, max: today, "aria-label": "开始日期", onchange: (event) => {
          const day = event.target.value;
          return day && chooseArticleRange(day, day > toDay ? day : toDay);
        } }),
        " 到 ",
        el("input", { type: "date", value: toDay, max: today, "aria-label": "结束日期", onchange: (event) => {
          const day = event.target.value;
          return day && chooseArticleRange(day < fromDay ? day : fromDay, day);
        } }))));
};

const articlePlanLine = () => {
  const { plan, groupIds } = articleState;
  if (groupIds.length === 0 || plan === null) {
    return null;
  }
  if (plan.messages === 0) {
    return el("p", { class: "article-plan" }, "这几天这些群没有收到消息。");
  }
  return el("div", { class: "article-plan row" },
    el("span", {}, `${briefNumber(plan.messages)} 条消息${plan.missing + plan.queued + plan.unread === 0 ? "" : plan.summarized === 0 ? "，都还没总结，现在写不了" : `，总结过 ${briefNumber(plan.summarized)} 条`}`),
    plan.queued > 0 ? el("span", { class: "kb-meta" }, `${briefNumber(plan.queued)} 条在排队总结`) : null,
    plan.unread > 0 ? el("span", { class: "kb-meta" }, `${briefNumber(plan.unread)} 条在「只收图」的群里，不总结`) : null,
    plan.missing > 0 ? el("button", { class: "btn small", type: "button", onclick: fillArticle }, `先把没总结的 ${briefNumber(plan.missing)} 条补上`) : null);
};

const articleForm = () => {
  const focus = el("input", {
    class: "article-focus", type: "text", maxlength: 200, value: articleState.focus,
    placeholder: "例如：训练 LoRA、显卡、某个人；不填就什么都写",
    "aria-label": "只想看什么",
    oninput: (event) => { articleState.focus = event.target.value; },
  });
  const ready = articleState.groupIds.length > 0 && Number(articleState.plan?.summarized) > 0;
  return el("section", { class: "card article-form" },
    articleGroupPicker(),
    articleDayPicker(),
    el("section", { class: "article-field" }, el("h3", {}, "只想看什么"), focus),
    articlePlanLine(),
    el("div", { class: "row" },
      el("button", { class: "btn primary", type: "button", disabled: articleRunning() || !ready, onclick: startArticle }, "写成文章"),
      el("span", { class: "kb-meta" }, "用 1 次 AI，通常几分钟")));
};

const articleWaiting = () => {
  const { meta } = articleState.job;
  return el("section", { class: "card article-waiting" },
    waiting(`正在写「${meta.groupIds.map(articleGroupName).join("、")}」${articleDaysText(meta)}`, "写好会自己打开；可以先去看别的页面。", Date.parse(articleState.job.startedAt)));
};

/* ---------- reading ---------- */

// The group's name is only said when the section draws on more than one.
const articlePlace = (place, _, places) => el("button", {
  class: "article-place",
  type: "button",
  title: `打开「${place.groupName}」当时的聊天`,
  onclick: () => openMessagesView({
    groupId: place.groupId, groupName: place.groupName, fromUnix: place.startSentAt - 600,
    scrollToTime: place.startSentAt, scrollToRowIds: place.rowId ? [place.rowId] : [], origin: ARTICLE_ORIGIN,
  }),
}, `${new Set(places.map((item) => item.groupId)).size > 1 ? `${place.groupName} ` : ""}${unixToHkt(place.startSentAt).slice(5, 16)}`);

const articleSection = (section) => el("section", { class: "article-section" },
  section.heading === "" ? null : el("h3", {}, section.heading),
  section.paragraphs.map((paragraph) => el("p", {}, paragraph)),
  section.places.length === 0 ? null : el("p", { class: "article-places" }, "原话 ", section.places.map(articlePlace)));

const articleNote = ({ coverage, trimmed, focus, model, silent }) => [
  focus ? `只写了和「${focus}」有关的。` : null,
  `这几天共 ${briefNumber(coverage.messages)} 条消息${coverage.missing + coverage.queued > 0 ? `，其中 ${briefNumber(coverage.missing + coverage.queued)} 条当时还没总结，没有写进来` : ""}。`,
  (silent ?? []).length > 0 ? `「${silent.join("」「")}」这几天没有内容可写。` : null,
  trimmed ? "内容太多，次要的细节略过了。" : null,
  `由 ${model} 写成。`,
].filter(Boolean).join("");

const articleReader = (article) => el("article", { class: "card article-paper" },
  el("header", {},
    el("h2", {}, article.title),
    el("p", { class: "kb-meta" }, `${article.groups.map((group) => group.name).join("、")} · ${articleDaysText(article)}`)),
  el("p", { class: "article-lead" }, article.lead),
  article.sections.map(articleSection),
  article.links.length === 0 ? null : el("section", { class: "article-section" },
    el("h3", {}, "提到的链接"),
    el("ul", { class: "article-links" }, article.links.filter((link) => safeHref(link.url) !== null)
      .map((link) => el("li", {}, el("a", { href: safeHref(link.url), target: "_blank", rel: "noreferrer noopener" }, link.name))))),
  el("footer", {},
    el("p", { class: "kb-meta" }, articleNote(article)),
    el("div", { class: "row" },
      el("button", { class: "btn small", type: "button", onclick: () => copyArticle(article) }, "复制全文"),
      el("button", { class: "btn small", type: "button", onclick: () => articleAgain(article) }, "改一下条件再写"),
      el("button", { class: "btn small danger", type: "button", onclick: () => removeArticle(article).catch(notifyError) }, "删除"))));

const articleList = () => el("section", { class: "ask-history" },
  articleState.current === null ? null : el("button", { class: "btn article-new", type: "button", onclick: () => articleCompose() }, "写一篇新的"),
  el("h4", {}, "写过的文章"),
  articleState.list.length === 0
    ? el("p", { class: "brief-meta" }, "还没有。")
    : el("ul", {}, articleState.list.map((item) => el("li", { class: articleState.current?.id === item.id ? "on" : "" },
      el("button", { class: "ask-history-row", type: "button", onclick: () => openArticle(item.id).catch(notifyError) },
        el("span", {}, item.title),
        el("span", { class: "brief-meta" }, `${item.groups.map((group) => group.name).join("、")} · ${articleDaysText(item)}`))))),
  articleState.hasMore ? el("button", { class: "btn small ghost", type: "button", onclick: () => loadArticleList({ append: true }).then(renderArticleView, notifyError) }, "更早的文章") : null);

const renderArticleView = () => {
  const root = $("#view-article");
  if (root === null) {
    return;
  }
  const { current, removed, error } = articleState;
  setChildren(root, el("div", { class: "article-page" },
    el("div", { class: "article-main" },
      error ? el("div", { class: "notice risk" }, error) : null,
      removed === null ? null : el("div", { class: "notice row" }, `已删除「${removed.title}」`, el("button", { class: "btn small", type: "button", onclick: () => bringArticleBack().catch(notifyError) }, "撤销")),
      articleRunning() ? articleWaiting() : null,
      current === null ? articleForm() : articleReader(current)),
    el("aside", { class: "ask-side" }, articleList())));
};

/* ---------- opening ---------- */

// preset: { groupIds, fromDay, toDay } fills the form in; { id } opens one article.
const openArticleView = async (preset = {}) => {
  const today = digestToday();
  articleState.fromDay = preset.fromDay ?? articleState.fromDay ?? digestShiftDay(today, -2);
  articleState.toDay = preset.toDay ?? articleState.toDay ?? today;
  if (preset.groupIds !== undefined) {
    articleState.groupIds = preset.groupIds.map(String);
  }
  if (preset.groupIds !== undefined || preset.id !== undefined) {
    articleState.current = null;
  }
  articleState.error = null;
  showView("article");
  if (preset.id === undefined) {
    markViewStep({ id: null });
  }
  renderArticleView();
  loadArticlePlan();
  try {
    await loadArticleList();
    if (preset.id !== undefined && preset.id !== null) {
      await openArticle(preset.id, { step: false });
    }
  } catch (error) {
    articleState.error = error.message;
  }
  articleShow();
  articlePoll();
};

VIEW_STEP_RESTORERS.article = (step) => {
  const id = step?.id ?? null;
  if (id === null) {
    showView("article");
    articleCompose({ step: false });
    return;
  }
  // Back from the chat to the article that is still loaded: shown at once, where it was.
  if (articleState.current?.id === id) {
    showView("article");
    renderArticleView();
    return;
  }
  openArticleView({ id });
};
