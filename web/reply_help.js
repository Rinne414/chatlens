"use strict";

/* ---------- 帮我接话 (src/reply_help.js) ----------
   A few ways to answer one message, laid out like the choices of a visual
   novel: what each one does to the talk, and the lines as they would be sent.
   A click copies. Nothing is sent from here. */

const REPLY_POLL_MS = 1200;

const replyLines = (option) => option.messages.join("\n");

const copyReply = async (option, button) => {
  try {
    await navigator.clipboard.writeText(replyLines(option));
    button.parentElement.querySelectorAll(".reply-option").forEach((other) => other.classList.toggle("copied", other === button));
    notify("已复制，去群里粘贴就行。");
  } catch {
    notify("复制失败：浏览器没有给剪贴板权限。", { isError: true });
  }
};

const replyOption = (option) => el("button", {
  class: "reply-option", type: "button", title: "点一下复制",
  onclick: (event) => copyReply(option, event.currentTarget),
},
  el("span", { class: "reply-intent" }, option.intent || "回一句"),
  el("span", { class: "reply-lines" }, option.messages.map((line) => el("span", { class: "reply-line" }, line))));

// item: { groupId, rowId, speaker, text }
const openReplyHelp = (item) => {
  const answers = el("div", { class: "reply-options", "aria-live": "polite" });
  const wish = el("input", { type: "text", maxlength: "200", placeholder: isPhoneLayout() ? "想表达什么（可以不填）" : "想表达什么（可以不填），例如：婉拒他" });
  const again = el("button", { class: "btn", type: "submit" }, "换一批");
  const { mask } = showModal("帮我接话",
    el("p", { class: "reply-to" }, el("strong", {}, item.speaker || "群友"), `：${item.text}`),
    answers,
    el("form", { class: "reply-form", onsubmit: (event) => { event.preventDefault(); ask(); } }, wish, again),
    el("p", { class: "kb-meta" }, "按你平时在群里的说法写的，点一条就复制，不会替你发出去。这段聊天和你以前的一些回复会发给你配置的 AI 服务。"));
  const isOpen = () => document.body.contains(mask);
  const say = (text, isError = false) => setChildren(answers, el("p", { class: isError ? "notice risk" : "bg-status busy" }, text));

  const wait = async (id) => {
    while (isOpen()) {
      const { job } = await api("/api/reply-help");
      if (job === null || job.id !== id) {
        throw new Error("这次的结果被另一个窗口的请求换掉了，再点一次「换一批」。");
      }
      if (job.status === "failed") {
        throw new Error(job.error ?? "未知错误");
      }
      if (job.status === "done") {
        return job.result.options;
      }
      await new Promise((resolve) => setTimeout(resolve, REPLY_POLL_MS));
    }
    return null;
  };

  async function ask() {
    again.disabled = true;
    say("AI 在想怎么回，大约 20 秒…");
    try {
      const started = await api("/api/reply-help", { method: "POST", body: JSON.stringify({ groupId: item.groupId, rowId: item.rowId, wish: wish.value.trim() }) });
      const options = await wait(started.id);
      if (options !== null) {
        setChildren(answers, options.map(replyOption));
      }
    } catch (error) {
      say(`没有写成：${error.message}`, true);
    }
    again.disabled = false;
  }
  ask();
};

const openReplyHelpFor = (item) => openReplyHelp({ groupId: item.groupId, rowId: item.rowId, speaker: item.speaker, text: displayText(item) });

// On the one message 简报 sent the user to because it was said to them.
const replyHereButton = (item) => (app.msg.answerRowId !== item.rowId || item.isMedia === 1 ? null : el("button", {
  class: "btn small reply-here", type: "button",
  onclick: (event) => {
    event.stopPropagation();
    openReplyHelpFor(item);
  },
}, emojiLabel("💬", "帮我接话")));

// The button on the bar that shows once a message is chosen.
const replyHelpButton = () => {
  const { selA, selB, items } = app.msg;
  const item = selA === null || selB !== null ? undefined : items.find((message) => message.rowId === selA.rowId);
  return item === undefined || item.isMedia === 1 ? null : el("button", {
    class: "btn small", type: "button",
    onclick: () => openReplyHelpFor(item),
  }, emojiLabel("💬", "帮我接话"));
};
