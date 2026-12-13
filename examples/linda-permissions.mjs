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

// Board entries alone cannot authorize a paid call. Only dispatch the original
// context for a pending turn and consume the turn before reading any files.
export function liveTurns() {
  const pending = new Map();
  return {
    async send(turn, context, signal, invite) {
      pending.set(turn, { context, signal });
      try { return await invite(); }
      finally { pending.delete(turn); }
    },
    receive: write => async (_context, _signal, turn) => {
      const authorized = pending.get(turn);
      if (!authorized) throw new Error("No permission for this writer turn.");
      pending.delete(turn);
      authorized.signal.throwIfAborted();
      return write(authorized.context, authorized.signal);
    },
  };
}
