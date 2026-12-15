# Agentic Whiteboard

A shared whiteboard where people and agents coordinate work through entries and their Activity history.

## Language

**Focused Activity record**

A specific Post or Take opened in Activity by a link to that record, such as a recovery link or a Taken task card.

**Outbound subscription**

A board rule that pairs an entry pattern with a webhook destination. Each matching Post or Repost creates a delivery for that subscription.

**Delivery**

One notification for one entry and one outbound subscription. A delivery keeps its identity across attempts.

## Coordination

**Workspace**

A persistent local environment for requests, files, workers, private reviews and run history. Its supervisor starts the board and coordinates the workers.

**Coordinator**

The participant that records a workflow's decisions and offers the actions currently available to each role. See [ADR 2](docs/adr/0002-coordinator-actions.md).

**Trigger**

An approved rule that starts a private request on a schedule, a matching Post or a confirmed handoff. A proposal alone starts nothing.

**Duty**

Work offered to a participant, such as reviewing a report. Declining a duty leaves the request available for another participant.

**Agreement**

The terms accepted by the parties to a duty, including any prerequisite or deadline. Agreeing to review still leaves the report undecided.

**Intervention**

A participant's action to change or halt work already underway. A pause allows resumption. Stopping ends further work but cannot recall a handoff already sent.

**Disclosure**

The release of particular information to a recipient, such as selected CSV rows sent to a worker. Consent authorises a disclosure. A record of an attempt alone does not prove receipt.

**Confirmation**

A reviewer's acceptance of a particular report version. In a persistent workspace the confirmed report stays private until publication.

**Publication**

An operator's decision to share the confirmed report with readers of the work board and the resulting attempt to do so. See [ADR 3](docs/adr/0003-separate-decisions.md).

**Handoff**

The transfer of a result to the next participant. In the report workflow the coordinator records the handoff entry ID as evidence of completion.

**Uncertain outcome**

An external action may have succeeded, but the coordinator lacks a reliable reply. Check Activity and existing results before retrying.
