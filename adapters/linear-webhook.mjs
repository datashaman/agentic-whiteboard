import { signedJSONWebhook } from "./signed-json-webhook.mjs";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function linearWebhook({ secret, post, teamId, labelId }) {
  if (typeof teamId !== "string" || !uuid.test(teamId) || typeof labelId !== "string" || !uuid.test(labelId)) {
    throw new TypeError("Provide Linear team and label UUIDs.");
  }
  teamId = teamId.toLowerCase();
  labelId = labelId.toLowerCase();

  return signedJSONWebhook({
    secret, post, path: "/linear", signatureHeader: "linear-signature", successStatus: 200,
    isFresh: payload => Number.isSafeInteger(payload?.webhookTimestamp) &&
      Math.abs(Date.now() - payload.webhookTimestamp) <= 60_000,
    toPost(payload) {
      const { type, action, data, updatedFrom } = payload;
      if (type !== "Issue" || data?.teamId !== teamId ||
          !Array.isArray(data.labelIds) || !data.labelIds.includes(labelId)) return null;
      const previousLabels = updatedFrom?.labelIds;
      const addedLabel = (previousLabels === null || Array.isArray(previousLabels)) &&
        !previousLabels?.includes(labelId);
      if (action !== "create" && (action !== "update" || !addedLabel)) return null;

      const { id, identifier, title } = data;
      const time = Date.parse(action === "create" ? data.createdAt : data.updatedAt);
      if (typeof id !== "string" || !uuid.test(id) || !Number.isFinite(time) ||
          typeof identifier !== "string" || !identifier.trim() ||
          typeof title !== "string" || !title.trim() || typeof payload.url !== "string") {
        throw new TypeError("Invalid Linear issue.");
      }
      const url = new URL(payload.url);
      if (url.origin !== "https://linear.app" || url.username || url.password ||
          !/^\/(?:[^/]+\/)?issue\//.test(url.pathname)) throw new TypeError("Invalid Linear issue URL.");

      return {
        payload: {
          schema: "board/linear-issue-triage@1", kind: "work", action: "issue-triage",
          teamId, issue: identifier, task: "linear:" + id, title, url: url.href,
        },
        key: `linear-issue-label:${id}:${labelId}:${time}`,
      };
    },
  });
}
