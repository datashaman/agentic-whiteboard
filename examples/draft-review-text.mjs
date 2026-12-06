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
