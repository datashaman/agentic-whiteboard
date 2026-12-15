import { get, node, validOffer } from "./linda-inbox-ui.mjs";

function originLabel(trigger) {
  if (!trigger) return "Manual request";
  if (trigger.type === "schedule") return "Scheduled · " + trigger.cron + " · " + trigger.timezone;
  if (trigger.type === "handoff") return "Published handoff " + trigger.entryId + " · " + trigger.task;
  return "Board entry " + trigger.entryId + " · " + trigger.kind + " · " + trigger.actor;
}

function setupTriggers(ruleForm, sendWork) {
  let proposalId = crypto.randomUUID();
  get("rule-zone").value = Intl.DateTimeFormat().resolvedOptions().timeZone;
  get("rule-type").onchange = () => {
    const type = get("rule-type").value;
    get("rule-schedule").hidden = type !== "schedule";
    get("rule-event").hidden = type !== "event";
    get("rule-match").hidden = type === "schedule";
    get("match-label").textContent = type === "handoff" ? "Exact goal of the published report" : "Exact task (optional)";
  };
  ruleForm.oninput = () => { proposalId = crypto.randomUUID(); };
  ruleForm.onsubmit = event => {
    event.preventDefault();
    const type = get("rule-type").value;
    const post = { kind: "report-request", goal: get("rule-goal").value.trim(), material: get("rule-notes").value };
    const task = get("rule-task").value.trim() || undefined;
    const spec = type === "schedule" ?
      { kind: "schedule", cron: get("rule-cron").value.trim(), timezone: get("rule-zone").value.trim(), post } :
      { kind: "trigger", on: { kind: type === "handoff" ? "handoff-ready" : get("rule-kind").value.trim(), task }, post };
    void sendWork({ id: proposalId, spec }, "/triggers");
  };

  function renderTriggers(registry, observer) {
    if (!registry) return;
    const { warning, rules } = registry;
    get("triggers").hidden = observer && !rules.length;
    get("new-rule").hidden = observer;
    get("trigger-warning").textContent = warning ?? "";
    const pending = rules.filter(rule => ["proposed", "paused"].includes(rule.state)).length;
    get("trigger-title").textContent = "Schedules and triggers" + (warning ? " · scan failed" : pending ? " · " + pending + " pending" : "");
    const labels = { approve: "Approve trigger", pause: "Pause trigger", resume: "Resume trigger", cancel: "Cancel trigger", challenge: "Challenge trigger" };
    get("rules").replaceChildren(...rules.map(rule => {
      const { spec, state, source } = rule;
      const item = node("li", null, "card");
      const when = spec.cron ? spec.cron + " · " + spec.timezone : spec.on?.kind === "handoff-ready" ?
        "After publication · " + spec.on.task : "Board entry · " + (spec.on?.kind ?? spec.event) + (spec.on?.task ? " · " + spec.on.task : "");
      const head = node("header");
      head.append(node("h3", spec.post?.goal ?? when), node("span", state, "tag"));
      item.append(head);
      if (!observer) item.append(node("p", when));
      if (source) item.append(node("p", "Proposed by " + source.actor + " · board entry " + source.entryId, "hint"));
      if (spec.post?.material) item.append(node("pre", spec.post.material));
      item.append(node("p", "Rule " + rule.id + " · " + rule.count + (rule.count === 1 ? " start" : " starts") +
        (rule.until ? " · expires " + new Date(rule.until).toLocaleString() : ""), "hint"));
      if (rule.challenge) item.append(node("p", "Observer objection · " + rule.challenge));
      if (rule.error) item.append(node("p", rule.error));
      if (state === "proposed" && !observer) item.append(node("p", "Approval allows up to 30 local requests over 30 days, including any @files in the goal. Each draft requires review.", "hint"));
      const controls = node("div", null, "controls");
      for (const offer of Array.isArray(rule.actions) ? rule.actions : []) {
        if (!validOffer(offer, labels) || !/^\/triggers\/[a-z0-9-]+\/\d+\/[a-z]+$/.test(offer.href) ||
            offer.href.split("/")[2] !== rule.id) continue;
        const { inputs } = offer;
        if (offer.action === "challenge" ? inputs.length !== 1 || inputs[0].name !== "reason" || !inputs[0].required : inputs.length) continue;
        const button = node("button", labels[offer.action], offer.action === "cancel" ? "danger" : "");
        button.onclick = () => {
          if (offer.action === "cancel" && !confirm("Cancel future starts permanently? Existing requests will continue.")) return;
          const body = {};
          if (offer.action === "challenge") {
            body.reason = prompt("Why should future starts be paused? The operator will see your reason.");
            if (!body.reason) return;
          }
          void sendWork(body, offer.href);
        };
        controls.append(button);
      }
      if (controls.childElementCount) item.append(controls);
      return item;
    }));
  }

  function resetTrigger() {
    get("rule-goal").value = get("rule-notes").value = "";
    get("new-rule").open = false;
    proposalId = crypto.randomUUID();
  }
  return { renderTriggers, resetTrigger };
}

export { originLabel, setupTriggers };
