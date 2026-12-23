"use strict";

// 设置 → 给 AI 助手查询: how to add src/agent_mcp.js to an agent, and whether it
// may also read the members' own messages. The agent starts that script
// itself; the console has no part in it.

const path = require("node:path");
const state = require("./toolkit_state");

const NAME = "chatlens";

const getAccess = () => {
  const command = process.execPath;
  const script = path.join(state.toolRoot, "src", "agent_mcp.js");
  const start = `"${command}" "${script}"`;
  return {
    rawMessages: state.loadRawConfig().agent?.rawMessages === true,
    claude: `claude mcp add ${NAME} -s user -- ${start}`,
    codex: `codex mcp add ${NAME} -- ${start}`,
    json: JSON.stringify({ mcpServers: { [NAME]: { command, args: [script] } } }, null, 2),
  };
};

const saveAccess = ({ rawMessages }) => {
  if (typeof rawMessages !== "boolean") {
    throw new Error("rawMessages 只能是 true 或 false。");
  }
  const config = state.loadRawConfig();
  state.writeConfig({ ...config, agent: { ...config.agent, rawMessages } });
  return getAccess();
};

module.exports = { getAccess, saveAccess };
