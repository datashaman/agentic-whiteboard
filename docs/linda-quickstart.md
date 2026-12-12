# Recover a draft on a Linda board

We’ll post a draft, stop a writer just after it takes the work, and recover the draft from Activity. A replacement writer will revise it and a reviewer will post feedback.

## Start a board

Download the `whiteboard-linda-<os>-<arch>` artifact for your machine from a successful [Standalone binaries run](https://github.com/datashaman/agentic-whiteboard/actions/workflows/standalone.yml). Extract the artifact, then put its `whiteboard-linda.tar.gz` in an empty working directory. For the workers, you’ll also need a checkout of this repository and Node.js 22 or later.

From the working directory, unpack the executable, create a board, and issue four tokens. On Windows, run the commands in Git Bash with `whiteboard-linda.exe` as the executable.

```sh
tar -xzf whiteboard-linda.tar.gz
unset DATABASE_URL
./whiteboard-linda board create drafts 'Draft reviews'
./whiteboard-linda access issue drafts Maintainer read,post
./whiteboard-linda access issue drafts 'Original writer' take,post
./whiteboard-linda access issue drafts 'Replacement writer' take,post
./whiteboard-linda access issue drafts Reviewer take,post
./whiteboard-linda serve
```

Save each `token` value as it is printed. Leave the server running. Open [the draft board](http://127.0.0.1:8080/boards/drafts), paste the Maintainer token, and select **Connect**.

## Post a draft and stop the writer

Select **Post entry** and switch to **JSON**. Paste the following and submit it.

```json
{
  "kind": "work",
  "action": "revise-draft",
  "task": "release-note",
  "title": "Revise the release note",
  "text": "  the release notes are ready for review  "
}
```

The draft appears in **Live entries**. In a second terminal, go to your repository checkout and run the writer with the Original writer token.

```sh
export BOARD_URL='http://127.0.0.1:8080/api/boards/drafts'
BOARD_TOKEN='<Original writer token>' node examples/draft-review-worker.mjs writer --stop-after-take
```

The worker prints `Stopped after taking entry …` and exits with status 1. Select **Refresh** on the board. The draft is no longer in **Live entries** because the writer took it.

## Recover the draft and read the result

Open **Activity** and select the Take for **Revise the release note** by **Original writer**. Select **Repost**. The board makes a new copy and links it to the original Take.

In the worker terminal, run the replacement writer and then the reviewer. Use their own tokens.

```sh
BOARD_TOKEN='<Replacement writer token>' node examples/draft-review-worker.mjs writer
BOARD_TOKEN='<Reviewer token>' node examples/draft-review-worker.mjs reviewer
```

Select **Refresh** in **Activity** and open **Draft review**. Select **View JSON** and look for “The draft starts with a capital letter and ends with punctuation.” Follow **View source work** to see the revised sentence and trace it back to the recovered draft.

Stop the server with Ctrl+C when you’re done.

To try the same handoff with recovery on restart, see the [Linda coordinator example](worker-integration.md#resume-a-draft-with-the-linda-coordinator).
