// Only instances started by this supervisor are known to be local.
// A worker's advertisement is descriptive, never proof of identity.
export function destination(agent, { writer, offline, table, live }) {
  if (offline && agent.agent === "offline" && agent.instance === offline) return null;
  if (agent.agent === "table" && agent.instance === table) return null;
  if (agent.agent === "writer" && agent.instance === writer) {
    return live ? { key: "openai", label: "OpenAI" } : null;
  }
  return { key: JSON.stringify([agent.agent, agent.instance]), label: agent.name + " (connected worker)" };
}

export function permits(permission, target) {
  return !target || (permission?.key === target.key && ["once", "request"].includes(permission.scope));
}

// Each built-in agent has a private channel for context and drafts. Only the
// invitation and receipt cross the board. Consume a turn before opening files.
export function privateTurns() {
  const pending = new Map();
  return {
    async send(turn, context, signal, invite) {
      const exchange = { context, signal };
      pending.set(turn, exchange);
      try {
        await invite();
        if (!exchange.answer) throw new Error("The worker did not finish this turn.");
        return exchange.answer;
      }
      finally { pending.delete(turn); }
    },
    receive: write => async (_context, _signal, turn) => {
      const authorized = pending.get(turn);
      if (!authorized) throw new Error("No permission for this writer turn.");
      pending.delete(turn);
      authorized.signal.throwIfAborted();
      authorized.answer = await write(authorized.context, authorized.signal);
      return { completed: true };
    },
  };
}
