import { signedJSONWebhook } from "./signed-json-webhook.mjs";

export function githubWebhook({ secret, toPost, post, path = "/github" }) {
  if (typeof toPost !== "function") throw new TypeError("Provide a GitHub event mapper.");
  return signedJSONWebhook({
    secret, post, path, signatureHeader: "x-hub-signature-256", signaturePrefix: "sha256=", successStatus: 202,
    toPost(payload, headers) {
      const event = headers["x-github-event"];
      if (typeof event !== "string" || !event) throw new TypeError("Provide a GitHub event name.");
      return toPost(event, payload);
    },
  });
}
