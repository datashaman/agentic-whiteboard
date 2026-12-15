const get = id => document.getElementById(id);
const sessionKey = "linda-inbox";
let token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
try {
  if (!token && performance.getEntriesByType("navigation")[0]?.type === "reload") {
    token = sessionStorage.getItem(sessionKey) ?? "";
  } else {
    sessionStorage.removeItem(sessionKey);
  }
} catch {
  // Private browsing may restrict storage. The original link still works.
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function message(text, error = false) {
  const status = get("status");
  status.textContent = text;
  status.classList.toggle("error", error);
}

function call(path, options = {}) {
  return fetch(path, {
    ...options, cache: "no-store", redirect: "error",
    headers: { Authorization: "Bearer " + token, ...options.headers },
  });
}

function validOffer(offer, labels) {
  return offer?.method === "POST" && typeof offer.action === "string" && Object.hasOwn(labels, offer.action) &&
    typeof offer.href === "string" && offer.href.endsWith("/" + offer.action) &&
    Array.isArray(offer.inputs) && offer.inputs.every(field =>
      field?.type === "string" && typeof field.name === "string" && field.name.trim() && typeof field.required === "boolean");
}

export { get, node, message, call, validOffer, token, sessionKey };
