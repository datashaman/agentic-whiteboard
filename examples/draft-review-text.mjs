export function reviseDraft(text) {
  const sentence = text.trim().replace(/\s+/g, " ").replace(/^./u, first => first.toUpperCase());
  return /[.!?]$/.test(sentence) ? sentence : sentence + ".";
}

export function reviewDraft(text) {
  const feedback = [];
  if (!/^\p{Lu}/u.test(text)) feedback.push("Start with a capital letter.");
  if (!/[.!?]$/.test(text)) feedback.push("End with a period, question mark, or exclamation point.");
  if (!feedback.length) feedback.push("The draft starts with a capital letter and ends with punctuation.");
  return feedback;
}

export const draftOutputSchemas = {
  "draft-review-work": "whiteboard/draft-review-work@1",
  "draft-review-result": "whiteboard/draft-review-result@1",
};

export function draftHandoff(work, writing, schemas = draftOutputSchemas) {
  const { task, issue, text } = work.payload;
  if (typeof task !== "string" || !task.trim() || typeof text !== "string" || !text.trim()) {
    throw new Error("Entry " + work.id + " needs a task ID and nonempty text.");
  }

  const source = { task, issue, sourceEntryId: work.id };
  if (writing) {
    return {
      ...source, kind: "work", action: "review-draft", title: "Review the revised draft",
      schema: schemas["draft-review-work"],
      text: reviseDraft(text),
    };
  }
  return {
    ...source, schema: schemas["draft-review-result"], kind: "result", title: "Draft review",
    feedback: reviewDraft(text),
  };
}
