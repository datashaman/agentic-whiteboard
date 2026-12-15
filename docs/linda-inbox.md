# Human duties and operator recovery

Use the local inbox to follow several running [file coordinators](file-handoff.md#run-an-agent-to-human-handoff) and [draft coordinators](worker-integration.md#follow-the-coordinators-actions). The coordinator owns each decision and its SQLite database. The inbox reads the current offers without opening any database or taking work from the board.

## Start a persistent workspace

Run from the repository root with Node.js 24 and a Linda binary. Build the binary once with `make standalone-linda`. With `OPENAI_API_KEY` in the ignored `.env.local` file, start the workspace with

```sh
node --env-file=.env.local examples/linda-workspace.mjs dist/whiteboard-linda --live
```

For a separate offline workspace, run `node examples/linda-workspace.mjs dist/whiteboard-linda`. The offline writer collects notes and records revision requests verbatim. It makes no model calls.

1. Open the **Private inbox** link printed in the terminal. Describe a goal such as “Compare sales by region and flag duplicate transaction IDs.” Paste text or CSV into **Source material** and choose **Start request**. Each request has its own review thread.
2. Respond to any sharing request. If the agent needs more information, answer its question in **In progress**. Once ready, choose **Review now**. Request changes or confirm. Confirmation leaves the report private.
3. Under **Needs attention**, open **Preview publication** and check the goal, report and checksum. Choose **Publish to board** to share the confirmed version, or cancel to keep it private.
4. Use **Run history** to read saved report versions. Completed, cancelled and fully stopped requests leave the inbox. An uncertain handoff or pending Activity stays visible until resolved. **Inspect run** links to Activity. Use the read-only board token printed in the terminal when prompted. Open **New request** to start more work.
5. Stop with Ctrl+C. Run the same command from the same directory and open the newly printed private link. Pending questions, decisions, unexpired invitations, reports and handoffs survive restart. If you lost an invitation, choose **More options** and **Replace review link**.

### Schedule work or react to an event

Open **Schedules and triggers → Propose a trigger**. Choose when to start, enter the goal and optionally supply fixed notes or reference uploaded files in the goal. Save the proposal and review it before choosing **Approve trigger**. Opening a proposal does nothing. The example worker runs alongside the persistent workspace and checks every five seconds. The Linda server has no scheduler.

- **On a schedule** uses five fields. Minute, hour and weekday accept a number or `*`. The day of month and month must both be `*`. Weekdays run from Sunday (0) through Saturday (6). For example, `0 8 * * 1` in `Africa/Johannesburg` runs on Mondays at 08:00. Set `* * * * *` to try the next minute, then pause it. The worker follows real minutes in the selected time zone. A skipped local minute never fires and a repeated one can fire twice.
- **When a board entry arrives** matches new Posts on the workspace work board by exact `kind` and optional exact `task`. For example, a webhook adapter can Post a `ledger-ready` entry. The entry signals readiness. Its contents cannot replace the approved instructions. Anyone allowed to Post a match can cause a start. Give adapters a stable idempotency key per delivery. Separate Posts with distinct IDs count as distinct events.
- **After a report is published** matches an exact published goal. The worker checks the workspace coordinator’s handoff receipt. Approval alone, an uncertain delivery or a handoff posted by another client cannot start the next request. The next run records its parent and starts with its own inputs. A chain skips any rule it has already used.

Approval lasts for **30 starts or 30 days**, whichever comes first. Each run uses local workers and a private draft with its own review and publication decisions. Automated starts never grant access to OpenAI or connected workers. No notes means the writer may ask for more information. **Run history** shows the cause, rule ID, approval time and source entry when available. Search by rule ID to find its runs.

**Pause trigger** prevents future starts. In the separate `--oversight` inbox, **Challenge trigger** pauses a rule and sends the reason to the operator. Observers see the rule ID, schedule or event kind, state, expiry and count. Only the operator can resume or permanently cancel a rule. Resume skips the paused interval and preserves the approval limits. Manage existing runs separately.

During downtime the worker keeps no timers running. On restart an active schedule catches up its latest missed occurrence only. The worker reads unprocessed board history oldest first and skips expired entries, Takes and Reposts. It reuses a stable request ID for each rule and scheduled minute or source entry, including after a lost reply. A failed start pauses the rule for inspection. Resuming starts with future events.

#### Let an agent propose a rule

An agent with Post access to the work board can submit either ordinary entry below. These proposals are visible to board readers, so keep private inputs in the workspace. The operator can decline with **Cancel trigger**. The worker ignores unsupported proposals and reserves internal agent, file transfer and workflow entry kinds.

```json
{
  "kind": "schedule",
  "cron": "0 8 * * 1",
  "timezone": "Africa/Johannesburg",
  "post": { "kind": "report-request", "goal": "Prepare the weekly sales report" }
}
```

```json
{
  "kind": "trigger",
  "on": { "kind": "ledger-ready", "task": "December" },
  "post": { "kind": "report-request", "goal": "Review December figures", "material": "Check the closing balance." }
}
```

For a follow-up after publication, use `"on": { "kind": "handoff-ready", "task": "Review December figures" }`. The worker accepts only the documented fields. Workspace proposals created in the browser stay local.

### Find a past run

Open **Run history** in the persistent workspace. Search by request, file, participant or outcome, including **Cancelled**, **Stopped** and **Uncertain**. Each row shows the writer, start time and elapsed duration. Reopen the dialog to refresh its snapshot. Older requests may have undated events and no recorded start time.

Expand a row to inspect the original inputs, report versions, disclosure records, objection evidence and decision timeline. The handoff link opens the published entry when one exists. A publication attempt alone does not establish delivery. For an uncertain outcome, check board Activity and follow the current recovery offers in **Needs attention**.

**Run again** opens an editable copy of the original goal, source material, file references and assignment preferences. For a limited disclosure, this restores the full original inputs. Check the selection before choosing **Start request**. The new request has its own identity and needs fresh sharing decisions. Answers, agreements, review links, approvals and publication decisions stay with the previous run.

Anyone with the private workspace link can read this history, including original inputs and evidence. Keep it private. The separate observer inbox and one-shot links have no access to the workspace history. Temporary rehearsals remove their data on exit.

### Review privately and publish deliberately

New requests use a separate review board. The workspace operator has access to all versions. A review link lasting up to one hour grants access to the current draft and a single response. It cannot publish, browse other versions or open the file library. After a response the link is spent. Requesting changes starts another review round with a fresh invitation.

**Looks good** confirms the reviewed bytes. The operator can pause, stop or publish after confirmation. Publication checks the preview against the confirmed SHA-256 hash and verifies the stored bytes again. All readers of the work board then see the goal, confirmed file, result entry and handoff. The review history and earlier drafts stay on the review board. **Inspect run** links to shared Activity. The workspace keeps the operator decision, time and digest in its local receipt.

A file can become visible before the handoff entry arrives. If publication is uncertain, check Files and Activity. A retry checks the existing destination and reuses the same entry keys. Stopping cannot recall a file already copied.

Older requests continue on their original board. Existing copies and revisions of those requests remain accessible there. Start a new request for private review. Standalone file coordinators outside the workspace retain their original handoff flow.

### Control what the workspace sends

Select **Only use built-in local agents for this request** to restrict assignment and reassignment to the offline writer and the local table checker. Both are available in live mode too. Otherwise, the workspace asks before inviting a connected worker or sending a draft request to OpenAI. The prompt identifies the recipient and lists the referenced files. Preview them before deciding.

- **Allow once** covers one attempt. Clarifications, retries and revisions require fresh consent. A failed or interrupted attempt consumes the grant.
- **Allow for this request** covers the same recipient and pinned files, including later answers, drafts, corrections and review feedback. The grant survives a workspace restart. A replacement worker instance or reassignment needs a new decision.
- **Don’t share** leaves the work on hold without spending an attempt. Choose **Reconsider** to see the question again. Before the first report, you can also reassign or cancel.
- **Revoke permission** stops future sends under the grant. Data already sent cannot be recalled. The next attempt needs new consent.

Open **Request history** or **Inspect run** to see decisions. Consent to share never approves a report.

### Negotiate what an agent receives

Try this offline with **Scoped table checker**. It runs locally as an example connected worker, uses the encrypted worker protocol and makes no model calls. Pick it explicitly in **Who should take this?**. Upload a CSV such as this one.

```csv
Month,Name,Amount
Nov,Alex,700
Dec,Sam,15
Dec,Jo,20
```

1. Start the request. When the checker asks for a label and amount, open **Choose what to share**. Enter “Total December” as the purpose. This replaces the original goal for drafting and publication.
2. Include the CSV. Enter `2-3` for **Data rows** and `1,3` for **Columns**. Choose **Preview selection**. You should see the month and amount for December only.
3. Choose **Ask about this scope**. The agent receives the purpose, selected filenames, sizes and row and column counts. It can ask for a change or explain its limitations. Try offering three columns to see a counteroffer. Neither step sends cell values, headers, text excerpts or images.
4. Read the response and preview, then **Agree and send once**, **Change selection** or **Don’t share**. Agreement sends the selected extract. The sample total is 35. Review and publication still require their own decisions.

**Choose what to share** also works before the first draft with other connected workers and OpenAI. Workers without a negotiation handler skip the discussion. Use a continuous excerpt of pasted text, TXT or Markdown. Leave pasted text blank to omit it. Select whole images or omit them. Simple CSV uses one-based numbers, commas and inclusive ranges. The header is retained and doesn't count as a data row. Blank ranges include all rows or columns. Quoted CSV is offered as plain text. Prepare a separate extract for complex tables.

The workspace pins the previewed bytes, purpose, recipient and stated limitations. The agreement lasts one attempt. Clarifications, corrections and retries require a new preview and consent. They reuse the restricted sources. Earlier drafts and feedback appear in the preview when included. The original uploads remain in the private library. **Disclosure history** records the purpose, agreement digest and hashes of the extracts. A purpose limits what the workspace dispatches. It cannot control a recipient’s later use of data.

### Disclosure history

Open **Disclosure history** on a request to see each external drafting attempt, including OpenAI. The workspace records the recipient, purpose, categories of input, filenames and SHA-256 hashes, operator consent and timestamps in local SQLite. Connected workers are identified by their instance key. Anyone holding the private inbox link can act as the operator. The history cannot distinguish individual people using that link.

An attempt can fail before delivery. For connected workers, the history distinguishes an invitation, the start of a file transfer, a receipt after decryption and a draft reply. If the worker receives files and crashes before replying, its saved receipt survives a workspace restart. A missing receipt leaves delivery uncertain. A receipt cannot prove how the worker used or retained the data. Earlier versions have only their original request events.

**What board readers see** depends on where the work runs.

- Built-in agents exchange inputs and drafts inside the workspace process. The shared board carries worker advertisements and encrypted exchanges. Check the goal and report for sensitive material before publication. The offline writer copies text into its report.
- Consenting to OpenAI sends the selected material to OpenAI without creating a separate board copy of the original files.
- Each connected worker invitation allows one encrypted transfer of just the referenced files within 60 seconds. Cancellation, revocation or a workspace restart closes an unused invitation. A recipient can retain anything already sent. Other board readers can see encrypted traffic in Activity, including its timing and size.

Only give board access to trusted participants. Anyone with the private workspace link can preview the entire source library.

### Attach files and paste screenshots

Open **New request**. Choose files, drop them onto the form, or paste a screenshot while the form has focus. To turn copied text into a file, click **Paste as file** and paste. Ordinary text pastes into the goal or source material as usual. A paste over 500 characters in the goal becomes a text file automatically.

New uploads go into the private workspace SQLite database and insert an `@filename` into your goal. Spaces in filenames become underscores. You can edit the goal, for example **Compare @sales.csv with @budget.csv and explain the difference.** Only names in the goal select files. Remove a reference to leave it out of the request. Under **Reuse a file**, select an earlier workspace upload and choose **Preview** or **Add to goal**. A different file with the same name needs a new name.

Use up to five files per request. UTF-8 CSV, TXT and Markdown share a 12,000-byte limit with pasted source material. PNG and JPEG images share a separate 5 MiB limit. The offline writer includes text and lists images. With consent, the live report writer sends referenced text and images to OpenAI when drafting or revising. The table checker only reads simple text tables. For several files, ask for an independent check and put each total on its own line, such as `Total @sales.csv: 3.10`.

The library and preview show where each file is stored. **Workspace only** means the original file has no known board copy. **Shared on board** includes uploads from earlier versions. **Board copy unconfirmed** means an older transfer may have created a readable copy. Check the board’s Files list. New transfers leave existing copies unchanged.

Each request pins its filenames and SHA-256 hashes. Built-in agents verify the local bytes or read legacy files from their existing board URLs. Use the workspace card to preview the sources. Each report includes the filenames and hashes for review and handoff. A one-shot reviewer sees the report, which may quote source content. The link grants no additional access to the file library.

### Choose an agent

Open **Meet the agents** for capabilities and availability. Under **Who should take this?**, invite a particular agent or choose **Any available match**. A named request waits for that agent. Open requests prefer an available table checker for totals or repeated labels in two-column data, otherwise an available report writer. The chosen agent stays with the request through clarification and revisions.

Try **Total the payments and flag repeated labels** with this source material.

```csv
Account,Amount
Alice,1.20
Alice,2.15
Bob,-0.25
```

The local table checker totals all three rows to 3.10 and flags Alice. It accepts a header and simple comma-separated labels and amounts with up to two decimal places. It asks for missing rows and declines unsupported input, such as a paragraph of prose. The refusal leaves the decision with you. Use **Reassign** to invite another agent.

While waiting for a first draft, open **Manage request** to pause, resume, reassign or cancel. A paused question survives restart. Reassignment retains previous answers and closes any unanswered question. Cancellation is final. A late reply from an interrupted turn cannot become a report, though an external call already sent may still incur a charge. Once the first draft has been saved for publication, the coordinator controls review and recovery.

### Check a draft before review

The built-in report writer asks the local table checker for help when it recognises rows of two-column numeric data. Choose **Ask the table checker to verify the total independently** to require a check even if the writer would skip it. Once a draft has been checked, later versions are checked too.

The checker receives the source rows or file references in a separate invitation, without the draft or feedback. The workspace compares the count against a single line such as `Total: 3.10`. Missing or ambiguous totals and unreadable tables are marked as unchecked. Agreement covers the total only.

### Resolve a disagreement

Try this offline with the three payment rows above as source material. Choose **Report agent**, leave the independent check box clear and enter this two-line goal.

```text
Summarise the payments.
Total: 4.00
```

The offline writer copies the goal and asks for a check. The checker finds 3.10. The workspace holds the draft before uploading or publishing it. Open **Read disputed draft** and choose how to proceed.

- **Ask for a correction** sends the draft, finding and your note back to the writer. For this offline example enter exactly `Total: 3.10`. The writer replaces the total and the checker counts again. A correction spends one of the four writer attempts.
- **Send both totals to review** forwards the saved draft with the disagreement visible. It uses no additional writer attempt. A reviewer still has to decide whether to confirm or request changes.

The conversation keeps the consultation, finding and your response together, including after restart. Earlier turns appear under **Earlier replies**. The same choices apply to disputed revisions. A paused or stopped coordinator cannot publish a revision. Local checks use no model calls.

### Connect another trusted worker

[serveAgent](../examples/linda-agents.mjs) takes a Whiteboard client with Read, Post and Take access, a profile, an async response function and an abort signal. Give each worker a unique stable `agent` ID, a `name`, a `description` and a `capability` of `report` or `table`. Return `{ report, instruction }` for a draft, `{ report: "", instruction: question }` for clarification before drafting, or `{ refusal: reason }` to decline. A report writer can add `delegate: "table"` to a draft response to request one local check. The workspace chooses the checker and source data. No external destination or nested delegation is supported. See the independent worker in [the workspace test](../e2e/workspace.mjs).

To negotiate before drafting, advertise a `scopeRequest` string in the worker profile and pass a fifth argument to `serveAgent`, an async function receiving `(proposal, signal)`. The proposal contains `purpose`, `materialBytes` and `files` with names, sizes and optional row and column counts. Return `{ request: "…" }` to ask for a change or `{ limitation: "…" }` to describe the work possible within these bounds. Keep each message within 1,000 characters. Only after explicit consent does the draft handler get the selected material and `context.agreement`. A lost negotiation reply never authorizes a draft.

For requests with attachments, the encrypted invitation includes names, sizes, SHA-256 hashes and a fresh ticket. The updated `serveAgent` posts a `source-request` with the ticket and takes the encrypted `source-part` entries. Only the active turn can release that bundle. The worker posts a `source-received` entry with a random receipt found inside the sealed bundle. The helper supplies the decrypted bytes as base64 in `context.files[].content`. Wrap your responder with [withSources](../examples/linda-attachments.mjs) to verify the files before responding. It supplies text in `context.files` and passes images as a third argument.

Workers Post ordinary `agent-available` entries every 30 seconds with a 75-second expiry. The workspace checks the board every five seconds and uses the newest advertisement per ID. Busy means the workspace has assigned an active turn. A worker Takes an `agent-invitation` for its current instance and Posts an `agent-response` with the matching turn ID. The workspace waits up to 60 seconds. Assignment, refusal and human decisions are saved in workspace SQLite. Worker discovery adds no special board types.

Restart connected workers using the updated `serveAgent` helper. The instance identifier is now a public key. Older UUID advertisements are ignored. The sender uses a fresh key for each turn. The [exchange helper](../examples/linda-exchange.mjs) encrypts the context and response separately. Workers running the older helper cannot request the new file bundle.

Only grant credentials to trusted workers. Names and capabilities are self-reported. Encryption protects message contents from other board readers. It does not verify an advertised identity or restrict what the selected worker does with the material.

### Privacy and limits

Keep the terminal, private links and workspace directory private. Anyone with the workspace inbox link can start requests, answer proposals as requester, review reports and act as operator. The live report agent sends the goal, supplied text, clarification answers, previous draft and review feedback to OpenAI. Use only material you can share. Check the output yourself before approving. Each request has a four-attempt budget across restarts, including clarifications, refusals, revisions and interrupted calls. An interrupted generation requires an explicit retry. Source text is limited to 12,000 bytes and the model context to 32 KiB.

### Storage

The local supervisor stores the board, uploaded files, credentials, saved model output and coordinator databases under `.whiteboard/workspace/live/` or `.whiteboard/workspace/offline/`. Stop the process before backing up the entire directory. Restore it as a unit on the same machine with its loopback ports free. The workspace is for small, trusted local projects. Each active review has a coordinator. Once a review ends and its outcome and Activity are settled, the workspace saves its final history and closes the coordinator. Opening Run history reads the saved versions without restarting finished coordinators. The board and Linda operations are unchanged.

## Open a private inbox

Run the following in a trusted terminal with Node.js 24 and the coordinator credentials. Use one entry per coordinator. Each entry needs a unique name, an HTTPS origin or loopback HTTP origin, and at least one role token. Include only the roles this inbox should exercise. Use distinct tokens for each role. An optional `requester` token lets the inbox answer review proposals on behalf of the requesting agent.

```sh
node examples/linda-inbox.mjs <<EOF_INBOX
[
  {
    "name": "Quarterly report",
    "url": "http://127.0.0.1:8082",
    "operator": "$LINDA_OPERATOR_TOKEN",
    "approver": "$LINDA_APPROVER_TOKEN"
  }
]
EOF_INBOX
```

Open the printed link on the same machine. Anyone with that link can exercise the configured inbox actions until the process exits. Keep the terminal output private. The page removes the secret from the address bar and keeps the inbox credential in tab session storage for reloads. A fresh tab or a browser that blocks session storage needs the original link. Use **Refresh** to check for changes. If a refresh fails, the last results stay visible with actions disabled until you reconnect. Stop the inbox with Ctrl+C. Restart it to change credentials or coordinators.

## Respond to an agent

Use `node examples/linda-report-agent.mjs request 'Check the figures against the draft.'` in the configured agent terminal. A file coordinator with a pending request appears under **Review requests**.

Choose **Review now** to open the report in a new tab. If your browser blocks the tab, choose **Open review** in the inbox. The agent’s instructions carry over to a private invitation lasting up to one hour. Opening it leaves the decision pending. Read the report and write a reply if you like. **Looks good** confirms the report. **Request changes** sends your feedback for a revision. For standalone coordinators both publish your words on the configured board. The persistent workspace keeps new reviews on its separate review board. If you leave without responding, the link expires and an approver can issue another.

The inbox also offers **More options**.

- **Suggest different terms** lets you negotiate the instructions before taking the duty.
- **I’ll review it later** records that you took responsibility. Report confirmation remains a separate step.
- **I can’t help** leaves the request for reassignment. The coordinator keeps the optional reason private.
- **Ask someone else** lets you edit the instructions unless already agreed, then create a link to share privately with one reviewer. A replacement invalidates the previous unused link. If delivery of the link is uncertain, issue a replacement explicitly. A remote reviewer needs a reachable HTTPS coordinator.
- **Ask an operator to step in** pauses the run and shares the reason. An operator must decide whether to resume or stop.

## Negotiate a review

Before accepting or delegating a new review, choose **More options** → **Suggest different terms**. Write the full instructions you would accept, for example “Check the December total against the summary. Leave individual transactions out of scope.”

The workspace inbox can act for both sides. **Agree as requester** accepts the reviewer’s proposal. **Make a counteroffer** sends revised instructions back to the reviewer, who can choose **Agree to review**, suggest another change or decline. With separate credentials, the requester can [answer from the agent terminal](file-handoff.md#answer-a-review-proposal) or a requester-only inbox. The workspace never answers automatically.

While a proposal is open, the coordinator withholds review links and confirmation. You can still decline or escalate, and an operator can pause or stop the run. Declining an initial proposal on an unrestricted request leaves the original request available for reassignment. Agreement fixes the instructions for this report version, including any one-shot review link. The report still needs a separate decision.

Terms describe the review. They do not filter the report, grant file access or change publication permissions. A reviewer can still see the whole report. Keep sensitive details out of proposals.

### Set a prerequisite or deadline

1. Under **More options**, choose **Suggest different terms**. Keep or revise the instructions. Try “The accountant has reconciled the ledger” in **Prerequisite for review** and choose a future local deadline.
2. Once both sides agree, the duty waits under **Verification needed** in **Needs attention**. An operator checks the prerequisite and chooses **Verify prerequisite** to record the evidence. This is a human attestation. The coordinator does not independently check the evidence. Keep sensitive material out of the note because the coordinator roles can read it.
3. Prepare a fresh link and review the report. Verifying a prerequisite never confirms or publishes the report.

The inbox shows a reminder during the last 24 hours. At the deadline, the coordinator blocks confirmation and delegation, and the operator sees **Review overdue**. One-shot links expire at the earlier of one hour or the review deadline. Reminders appear in the inbox only. Pausing the run does not stop the clock.

### Renegotiate or extend a review

Before confirmation, choose **Renegotiate review** as the reviewer or **Revise as requester**. Set a new future deadline to request an extension. A blank field carries forward an existing condition or deadline. Sending new terms immediately invalidates the old link and blocks review. Either party can propose a change, but the other party must agree.

If renegotiation fails, the duty stays blocked until a new agreement or an operator stop. An agreed prerequisite needs fresh evidence after a change. Use a new review link after agreement. Separate report versions have separate duties.

## Follow a review thread

The approver’s inbox keeps each report and its revisions together. Each request links to the corresponding board entry. Follow the conversation through changes, pauses, confirmation and handoff. Open **Earlier replies** to read older messages. The visible inbox checks for updates every three seconds, including after approval and while a coordinator restarts. Close expanded details and dialogs or use **Refresh** to catch up.

In the standalone inbox, look under **Following** when a review no longer needs a decision. In the persistent workspace, find finished requests in **Run history**. If you also have operator access, a recovery may appear under **Needs attention** with the same conversation. The coordinator saves messages alongside decisions in SQLite. An existing database starts with its current request. Previous events remain in board Activity. Private decline reasons stay out of the thread. A one-shot reviewer sees only the current invitation and report.

## Challenge a report independently

Run `node examples/linda-workspace.mjs dist/whiteboard-linda --oversight` to open a second, independent inbox. The second link gives its holder oversight of **all current and future reviews and triggers in this workspace** until shutdown. Keep the first link and the board token private. Restarting creates fresh links. Open objections survive even if you restart without the flag.

In the observer inbox, **Following** tracks each request number, entry, fingerprint and status. Compare the SHA-256 fingerprint against an independently obtained copy. The observer gets no draft, goal, attachments or reviewer link. **Raise an objection** requires a reason and evidence. Anyone with access to the review board can see the reason in Activity. Evidence stays in the coordinator database and is visible to the operator and observer.

A challenge suspends review and handoff immediately when committed. It invalidates outstanding invitations and publication previews. In **Needs attention**, explain your decision.

- **Ask for a revision** sends your instructions to the writer. The replacement needs a fresh review even if someone confirmed the previous version.
- **More options → Dismiss objection** restores the available actions. An existing confirmation still counts. Open a new publication preview or issue a fresh invitation as appropriate.
- **More options → Uphold and stop** ends the run permanently.

The workspace observer cannot veto. A [standalone file coordinator](file-handoff.md#configure-independent-oversight) can explicitly grant that authority. Observation adds no mandatory waiting period. Once handoff is committed, an objection cannot recall it.

### Rehearse intervention after approval

```sh
node examples/linda-rehearsal.mjs dist/whiteboard-linda --oversight
```

Open the private inbox, prepare the review and confirm the first sample report. A checker with separate read access checks the approved bytes, flags the missing calculation and blocks handoff. Choose **Ask for a revision**, enter “Please show the calculation” and confirm the new version after checking it. Then follow the [lost reply exercise](#rehearse-a-lost-reply) from the coordinator restart. Choosing **Uphold and stop** instead ends the exercise before handoff.

## Investigate a run

Open **Inspect run** to follow links to the board entries or Activity without taking responsibility. **Needs attention** appears when an operator has a recovery to investigate. Pause and Stop are under **More options** when available.

| Recovery | Evidence and next step |
| --- | --- |
| Verification needed | Check the prerequisite and record the evidence before review can begin. |
| Review overdue | The reviewer or requester can propose an extension. The operator can pause or stop the run. |
| Stalled | Publication needs a retry, an invitation expired, or intervention records still need to reach Activity. Check the cause before retrying, ask an approver to reassign an expired invitation, or sync Activity. |
| Disputed | A reviewer declined, requested changes or raised a concern, or an operator paused work. Check the reason and use the available role actions. The agent supplies a revised report when changes are required. |
| Uncertain | A handoff started without a recorded reply. Check Activity for a handoff linked to the acceptance entry. Retry only through the coordinator so it reuses its saved request identity. A stopped run cannot send another handoff. |
| Unavailable | Check the coordinator process, URL and role token. Other coordinators remain accessible. |

The inbox shows explicit coordinator state. An ordinary Take does not tell the inbox when a worker should finish. A successful Stop cannot recall work already sent. If a reply is lost, refresh before deciding what to do. Closing the page never retries an action.

## Rehearse a lost reply

Try this from a checkout with Node.js 24, Go and npm, or use a downloaded Linda binary in the second command.

```sh
make standalone-linda
node examples/linda-rehearsal.mjs dist/whiteboard-linda
```

The rehearsal uses a temporary local board, fresh credentials, a sample report and its own coordinator database. Keep the terminal open and its output private. It waits for you to make each decision.

1. Open the printed **Private inbox** link. Choose **Review now** for the regional report.
2. In the new tab, ask “Please show the calculation” and choose **Request changes**. Return to the inbox. The sample agent adds the calculation once, regardless of your wording. Read the reply in the same thread, choose **Review now** again and check that 12 plus 18 equals 30. Choose **Looks good**. You can also approve the first report directly.
3. Watch the terminal. The agent requests a handoff. After the board commits it, the rehearsal exits the coordinator before it can save the reply. It restarts the coordinator on the same database and port.
4. Return to the original inbox tab and wait a few seconds. If needed, use the page’s **Refresh** button. Under **Needs attention**, find **Uncertain**, open board Activity and paste the temporary read-only board token from the terminal. Find the handoff and check its source against the printed acceptance ID.
5. Return to the inbox and select **Retry**. The coordinator sends the saved request with its original key. The rehearsal checks the recovered ID and counts handoffs in Activity. Expect `Recovered exactly one handoff`.

You can also decline and reassign, or escalate and resume from the operator queue. A second request for changes or a Stop ends this exercise. Stopping after the interruption leaves the committed handoff in place until cleanup. Completion or Ctrl+C shuts down the temporary services and deletes their files. Downloaded copies in your browser remain on your machine.

## Try the live report agent

With Node.js 24, the Linda binary and `OPENAI_API_KEY` in the ignored project file `.env.local`, run

```sh
node --env-file=.env.local examples/linda-rehearsal.mjs dist/whiteboard-linda --live
```

The first draft takes a few seconds. Open the private inbox link, choose **Review now**. Try asking “Show each region’s share of the total, rounded to one decimal place” and choose **Request changes**. Return to the inbox to read the agent’s reply. Check the revised report before approving it. The sample contains regional counts only. An agent would need transaction records to check for duplicates.

Live mode uses the OpenAI Responses API and incurs API charges. Use sample data only and tell anyone you invite that feedback goes to OpenAI. The worker sends the task, regional counts, calculated total, previous verified report, latest change request and up to eight recent review instructions and change requests. It excludes operator notes, private decline reasons and credentials. The adapter sets `store: false`. The default model is `gpt-4.1-mini`. Set `OPENAI_MODEL` to use another compatible model.

Each rehearsal allows four model calls, including the first draft, with a 45-second timeout, 32 KiB of input context and 700 output tokens per call. There are no automatic model retries. After three revisions, another change request ends the rehearsal. An API failure also ends the temporary exercise. The regular rehearsal and CI use the scripted writer and need no key.

The [worker](../examples/linda-report-worker.mjs) reads a regional task through the board API. It writes text files and result entries with a Read/Post token. The coordinator’s requester offers let it return revisions for review. A human retains approval and stop controls. The worker checks the current offer after generation and after upload. A pause or stop cannot recall a model request, upload or board write already in flight. The coordinator checks the offer again before accepting a revision.

To run the browser check against the live model, install the Playwright dependencies as in CI and run `node --env-file=.env.local e2e/rehearsal.mjs dist/whiteboard-linda --live`. This spends API credits and checks that a specific edit reaches the report before approval and recovery.
