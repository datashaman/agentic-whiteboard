## Agent skills

### Issue tracker

Issues are tracked in GitHub Issues on datashaman/agentic-whiteboard (gh CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five labels: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.

## Whiteboard development

- Keep the Linda profile generic. Build workflow conventions, duties and recovery in workers and coordinators using ordinary entries. Managed Runs, the Tasks preset and built-in job schemas belong to the standard profile.
- Follow the coordinator’s current action offers, including URLs and inputs. Refresh after a stale action or restart. Opening a review must never approve it. Preserve the human’s ability to decline, intervene or stop when offered.
- For recovery changes, test a restart or lost reply. An uncertain outcome must stay visible until resolved. Check for an existing result before repeating an external side effect.

## Local checks

Run from the repository root with Node.js 24. Choose checks that cover the change.

- For shared Go code, run both profiles with `go test ./...` and `go test -tags linda ./...`.
- For example workers and coordinators, run `node --test examples/*.test.mjs`.
- Build the Linda binary with `make standalone-linda`. Use `make standalone standalone-linda` to build both profiles together. Rebuild after Go or bundled web changes.
- For browser tests, install dependencies once with `npm --prefix e2e ci` and `npm --prefix e2e exec -- playwright install --only-shell chromium`. Run `node e2e/workspace.mjs dist/whiteboard-linda` for the workspace or `node e2e/rehearsal.mjs dist/whiteboard-linda` for recovery. These use isolated test data.
- For a persistent offline demo, run `node examples/linda-workspace.mjs dist/whiteboard-linda`. See [the inbox guide](docs/linda-inbox.md) for live mode, which sends source material to OpenAI. Keep credentials, private links and local workspace data out of commits and PRs.
