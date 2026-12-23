"use strict";

/* ---------- 设置 → 给 AI 助手查询 (computer only) ----------
   The line that adds ChatLens to Claude Code, Codex or another agent, and the
   switch for the members' own messages. */

const agentAccess = { data: null, error: null };

const loadAgentAccess = async () => {
  try {
    agentAccess.data = await api("/api/agent-access");
    agentAccess.error = null;
  } catch (error) {
    agentAccess.error = error.message;
  }
};

const rerenderAgentCard = () => $("#agent-card")?.replaceWith(renderAgentCard());

const copyAgentText = async (text, done) => {
  try {
    await navigator.clipboard.writeText(text);
    notify(done);
  } catch {
    notify("复制失败：浏览器没有给剪贴板权限。", { isError: true });
  }
};

const saveAgentRaw = async (rawMessages) => {
  try {
    agentAccess.data = await api("/api/agent-access", { method: "POST", body: JSON.stringify({ rawMessages }) });
  } catch (error) {
    notifyError(error);
  }
  rerenderAgentCard();
};

const agentCopyButton = (label, text, done) => el("button", { class: "btn", type: "button", onclick: () => copyAgentText(text, done) }, label);

const agentCardBody = ({ claude, codex, json, rawMessages }) => [
  el("div", { class: "row agent-copy" },
    agentCopyButton("复制 Claude Code 命令", claude, "已复制。贴到终端里运行一次就好。"),
    agentCopyButton("复制 Codex 命令", codex, "已复制。贴到终端里运行一次就好。"),
    agentCopyButton("复制 MCP 配置（其他助手）", json, "已复制。贴到那个助手的 MCP 设置里。")),
  backgroundToggle("也给它看群友的原话", "平时只给总结和写好的文章。原话里难免有让 AI 拒绝回答的内容。", rawMessages, saveAgentRaw),
];

const renderAgentCard = () => el("div", { class: "card", id: "agent-card" },
  el("h2", {}, "给 AI 助手查询"),
  el("p", { class: "card-sub" }, "复制一条命令，贴到终端里运行一次。加好以后，可以直接问 Claude Code、Codex 这类助手「我的群这周聊了什么」。它只能查你关注的群，不能改任何东西；查到的内容会发给那个助手用的 AI。"),
  agentAccess.error !== null ? el("div", { class: "notice risk" }, `读取失败：${agentAccess.error}`) : null,
  ...(agentAccess.data === null ? [el("p", { class: "card-sub" }, "正在读取…")] : agentCardBody(agentAccess.data)));
