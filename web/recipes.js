"use strict";

/* ---------- 炼丹配方 (a tab of 咒语库) ----------
   What people in the groups reported about training and making pictures, in
   tables that can be sorted and compared (src/recipe_engine.js). Every row
   opens the chat it was said in. */

const RECIPES_POLL_MS = 3000;
const RECIPES_ORIGIN = { view: "recipes", label: "炼丹配方" };

const recipeNumber = (value, digits = 2) => (typeof value === "number" ? String(Number(value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : digits))) : "");
const recipeSeconds = (value) => (typeof value !== "number" ? "" : value >= 90 ? `${recipeNumber(value / 60, 1)} 分` : `${recipeNumber(value)} 秒`);
const recipePerMegapixel = (seconds, recipe) => (typeof seconds === "number" && recipe.megapixels > 0 ? seconds / recipe.megapixels : null);
const recipeRate = (typed) => {
  const match = /(\d+(?:\.\d+)?)(?:e-(\d+))?/iu.exec(typed ?? "");
  return match === null ? null : Number(match[1]) * 10 ** -Number(match[2] ?? 0);
};

const RECIPE_COLUMNS = {
  model: { label: "模型", text: (item) => item.model },
  gpu: { label: "显卡", text: (item) => `${item.gpu}${item.gpuCount > 1 ? ` ×${item.gpuCount}` : ""}` },
  resolution: { label: "分辨率", text: (item) => (item.resolution ?? "").replace(/[*×✕]/gu, "x"), order: (item) => item.megapixels },
  batch: { label: "batch", number: true, text: (item) => recipeNumber(item.batch), order: (item) => item.batch },
  steps: { label: "步数", number: true, text: (item) => recipeNumber(item.steps), order: (item) => item.steps },
  perStep: { label: "每步", number: true, text: (item) => recipeSeconds(item.secondsPerStep), order: (item) => item.secondsPerStep },
  perImage: { label: "每张", number: true, text: (item) => recipeSeconds(item.secondsPerImage), order: (item) => item.secondsPerImage },
  stepRate: {
    label: "每步每百万像素", number: true, title: "每步用时 ÷ batch ÷ 每张图的百万像素。分辨率和 batch 不同的，看这一列比较",
    order: (item) => recipePerMegapixel(typeof item.batch === "number" ? item.secondsPerStep / item.batch : null, item),
    text: (item) => recipeSeconds(RECIPE_COLUMNS.stepRate.order(item)),
  },
  imageRate: {
    label: "每百万像素", number: true, title: "每张用时 ÷ 百万像素。分辨率不同的，看这一列比较",
    order: (item) => recipePerMegapixel(item.secondsPerImage, item),
    text: (item) => recipeSeconds(RECIPE_COLUMNS.imageRate.order(item)),
  },
  vram: { label: "占显存", number: true, text: (item) => (typeof item.vramGb === "number" ? `${recipeNumber(item.vramGb)} GB` : ""), order: (item) => item.vramGb },
  method: { label: "方法", text: (item) => [item.method, item.rank ? `rank ${item.rank}` : ""].filter(Boolean).join(" ") },
  rate: { label: "学习率", number: true, text: (item) => item.learningRate, order: (item) => recipeRate(item.learningRate) },
  optimizer: { label: "优化器", text: (item) => item.optimizer },
  note: { label: "条件", text: (item) => item.note, wide: true },
};

const RECIPE_TABLES = {
  trainSpeed: { label: "训练速度", has: (item) => item.kind === "train" && (item.secondsPerStep || item.vramGb), columns: ["model", "perStep", "stepRate", "gpu", "resolution", "batch", "vram", "method", "note"], sort: "perStep" },
  image: { label: "出图速度", has: (item) => item.kind === "image" && (item.secondsPerImage || item.secondsPerStep || item.vramGb), columns: ["model", "perImage", "imageRate", "gpu", "resolution", "steps", "perStep", "vram", "note"], sort: "perImage" },
  trainSetup: { label: "学习率和参数", has: (item) => item.kind === "train" && item.learningRate, columns: ["model", "rate", "method", "batch", "steps", "resolution", "optimizer", "note"], sort: "rate" },
  video: { label: "出视频速度", has: (item) => item.kind === "video", columns: ["model", "perImage", "gpu", "resolution", "steps", "perStep", "vram", "note"], sort: "perImage" },
};

const recipesState = { data: null, pending: null, table: "trainSpeed", sort: null, down: false, model: "", gpu: "", hidden: null, error: null, pollTimer: null };

const recipesRunning = () => recipesState.data?.job?.status === "running";
const recipesShown = () => app.view === "knowledge" && app.knowledgeTab.surface === "recipes";
const recipesRedraw = () => {
  if (recipesShown()) {
    renderKnowledgeView();
  }
};

/* ---------- loading ---------- */

const loadRecipes = async () => {
  try {
    recipesState.data = await api("/api/recipes");
    recipesState.error = null;
  } catch (error) {
    recipesState.error = error.message;
  }
  recipesRedraw();
  recipesPoll();
};

const loadRecipesPending = async () => {
  try {
    recipesState.pending = await api("/api/recipes/pending");
  } catch {
    // Only the count on the button is missing.
    recipesState.pending = null;
  }
  recipesRedraw();
};

const recipesPoll = () => {
  clearTimeout(recipesState.pollTimer);
  if (!recipesShown() || !recipesRunning()) {
    return;
  }
  recipesState.pollTimer = setTimeout(async () => {
    await loadRecipes();
    if (!recipesRunning()) {
      loadRecipesPending();
    }
  }, RECIPES_POLL_MS);
};

const startRecipes = async () => {
  try {
    recipesState.data.job = await api("/api/recipes", { method: "POST", body: "{}" });
  } catch (error) {
    notifyError(error);
  }
  recipesRedraw();
  recipesPoll();
};

const hideRecipe = async (item, hidden) => {
  try {
    await api("/api/recipes/hide", { method: "POST", body: JSON.stringify({ id: item.id, hidden }) });
    recipesState.hidden = hidden ? item : null;
    await loadRecipes();
  } catch (error) {
    notifyError(error);
  }
};

/* ---------- the table ---------- */

const recipeName = (item) => [item.model, item.gpu].filter(Boolean).join(" · ");

const recipeOpenChat = (item) => openMessagesView({
  groupId: item.groupId, groupName: item.groupName, fromUnix: item.sentAt - 1200,
  scrollToTime: item.sentAt, scrollToRowIds: [item.rowId], origin: RECIPES_ORIGIN,
});

// Rows without the sorted value go last in both directions.
const sortedRecipes = (items, table) => {
  const key = recipesState.sort !== null && table.columns.includes(recipesState.sort) ? recipesState.sort : recipesState.sort === "when" ? "when" : table.sort;
  const column = RECIPE_COLUMNS[key];
  const orderOf = key === "when" ? (item) => -item.sentAt : column.order ?? ((item) => column.text(item) || null);
  const direction = recipesState.down ? -1 : 1;
  const compare = (left, right) => (typeof left === "string" ? left.localeCompare(right, "zh-CN", { numeric: true }) : left - right);
  const missing = (value) => value === null || value === undefined || value === "";
  return {
    key,
    rows: [...items].sort((left, right) => {
      const [a, b] = [orderOf(left), orderOf(right)];
      return missing(a) || missing(b) ? Number(missing(a)) - Number(missing(b)) : direction * compare(a, b) || right.sentAt - left.sentAt;
    }),
  };
};

const sortRecipesBy = (key, current) => {
  recipesState.down = key === current ? !recipesState.down : false;
  recipesState.sort = key;
  recipesRedraw();
};

const recipeHead = (key, column, current) => el("th", { class: column.number ? "number" : "", "aria-sort": key === current ? (recipesState.down ? "descending" : "ascending") : "none" },
  el("button", { type: "button", title: column.title ?? null, onclick: () => sortRecipesBy(key, current) }, column.label, el("span", { class: "recipe-arrow", "aria-hidden": "true" }, key === current ? (recipesState.down ? "↓" : "↑") : "")));

const recipeRow = (item, table) => el("tr", {},
  table.columns.map((key) => {
    const column = RECIPE_COLUMNS[key];
    return el("td", { class: [column.number ? "number" : "", column.wide ? "wide" : "", key === table.sort ? "main" : ""].filter(Boolean).join(" ") }, column.text(item) || "");
  }),
  el("td", { class: "recipe-who" }, el("button", { class: "recipe-chat", type: "button", title: `「${item.quote}」\n${item.groupName}`, onclick: () => recipeOpenChat(item) }, `${unixToHkt(item.sentAt).slice(5, 10)} ${item.speaker || "有人"}`)),
  el("td", {}, el("button", { class: "recipe-off", type: "button", title: "这条不对，去掉", "aria-label": `去掉 ${recipeName(item)} 这一条`, onclick: () => hideRecipe(item, true) }, "×")));

const recipeTable = (items, table) => {
  const { key, rows } = sortedRecipes(items, table);
  return el("div", { class: "recipe-scroll" }, el("table", { class: "recipe-table" },
    el("thead", {}, el("tr", {},
      table.columns.map((name) => recipeHead(name, RECIPE_COLUMNS[name], key)),
      recipeHead("when", { label: "谁说的" }, key),
      el("th", {}))),
    el("tbody", {}, rows.map((item) => recipeRow(item, table)))));
};

/* ---------- the page ---------- */

const recipeFilter = (field, label, items) => {
  const counts = new Map();
  for (const item of items) {
    if (item[field]) {
      counts.set(item[field], (counts.get(item[field]) ?? 0) + 1);
    }
  }
  const chosen = recipesState[field];
  if (chosen !== "" && !counts.has(chosen)) {
    counts.set(chosen, 0);
  }
  return el("select", { "aria-label": label, onchange: (event) => { recipesState[field] = event.target.value; recipesRedraw(); } },
    el("option", { value: "", selected: chosen === "" }, `全部${label}`),
    [...counts].sort((left, right) => right[1] - left[1]).map(([value, count]) => el("option", { value, selected: value === chosen }, `${value}（${count}）`)));
};

const recipesProgress = (job) => {
  const match = /recipes (\d+)\/(\d+) (\d+)/u.exec([...(job.logTail ?? [])].reverse().find((line) => line.startsWith("recipes ")) ?? "");
  return match === null ? "正在找报过设置的消息" : `正在读，第 ${Math.min(Number(match[1]) + 1, Number(match[2]))} / ${match[2]} 批，已找到 ${match[3]} 条`;
};

const recipesAction = ({ recipes, job, aiReady }) => {
  if (recipesRunning()) {
    return el("p", { class: "kb-meta" }, waiting(recipesProgress(job), "", Date.parse(job.startedAt)));
  }
  const { pending } = recipesState;
  if (!aiReady) {
    return el("p", { class: "kb-meta" }, "整理要用 AI，先在设置里配置。");
  }
  if (pending === null || pending.messages === 0) {
    return null;
  }
  return el("button", { class: recipes.length === 0 ? "btn primary" : "btn small", type: "button", onclick: startRecipes }, recipes.length === 0 ? `从 ${pending.messages.toLocaleString()} 条消息里整理` : `再整理新的 ${pending.messages.toLocaleString()} 条消息`);
};

const recipesBody = ({ recipes }) => {
  const table = RECIPE_TABLES[recipesState.table];
  const all = recipes.filter(table.has);
  const items = all.filter((item) => (recipesState.model === "" || item.model === recipesState.model) && (recipesState.gpu === "" || item.gpu === recipesState.gpu));
  return [
    el("div", { class: "recipe-bar" },
      el("div", { class: "row" }, Object.entries(RECIPE_TABLES).map(([key, entry]) => el("button", {
        class: `chip ${key === recipesState.table ? "on" : ""}`, type: "button", "aria-pressed": String(key === recipesState.table),
        onclick: () => { Object.assign(recipesState, { table: key, sort: null, down: false }); recipesRedraw(); },
      }, `${entry.label} ${recipes.filter(entry.has).length}`))),
      el("div", { class: "row" }, recipeFilter("model", "模型", all), table.columns.includes("gpu") ? recipeFilter("gpu", "显卡", all) : null)),
    items.length === 0 ? el("p", { class: "kb-meta" }, "没有符合的。") : recipeTable(items, table),
  ];
};

const renderRecipes = () => {
  const { data, hidden, error } = recipesState;
  if (data === null && error === null) {
    loadRecipes();
    loadRecipesPending();
  }
  if (data === null) {
    return error === null ? el("p", { class: "kb-meta" }, waiting("正在读取")) : el("div", { class: "notice risk" }, error);
  }
  const failed = data.job?.status === "failed" ? data.job.error : null;
  return el("div", { class: "recipe-page" },
    el("div", { class: "recipe-top" },
      el("p", { class: "kb-meta" }, "群友自己报的训练和出图设置，数字都来自原话。点名字看当时怎么说的。"),
      recipesAction(data)),
    failed === null ? null : el("div", { class: "notice risk" }, `没有整理完：${failed}`),
    hidden === null ? null : el("div", { class: "notice row" }, `已去掉 ${recipeName(hidden)}`, el("button", { class: "btn small", type: "button", onclick: () => hideRecipe(hidden, false) }, "撤销")),
    data.recipes.length === 0 ? null : recipesBody(data));
};

const openRecipesView = () => {
  replaceKnowledgeTab({ surface: "recipes" });
  showView("knowledge");
  ensureKnowledgeLoaded();
  recipesPoll();
};
