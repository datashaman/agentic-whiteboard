export function requesterClient(address, token) {
  if (!token || !address) throw new Error("Set LINDA_ACTION_URL and LINDA_REQUESTER_TOKEN.");
  const origin = new URL(address);
  if (origin.username || origin.password || !(origin.protocol === "https:" ||
      (origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))) {
    throw new Error("Use an HTTPS coordinator URL or HTTP on loopback.");
  }
  async function call(path, options = {}) {
    const url = new URL(path, origin);
    if (url.origin !== origin.origin) throw new Error("The action points to a different coordinator.");
    const response = await fetch(url, {
      ...options, redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { ...options.headers, Authorization: "Bearer " + token },
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? "The coordinator could not complete the request.");
    return data;
  }

  const read = () => call("/run");
  function act(state, action, input = {}) {
    const offer = state.actions.find(item => item.action === action);
    if (!offer) throw new Error("The coordinator does not offer " + action + " while the run is " + state.status + ".");
    return call(offer.href, {
      method: offer.method, body: JSON.stringify(input),
      headers: { "Content-Type": "application/json", "Idempotency-Key": action + ":" + (state.objection?.id ?? state.terms?.id ?? state.roundId) },
    });
  }
  return { read, act };
}
