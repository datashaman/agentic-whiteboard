# Queue work from a drop folder

Run a scan to upload regular files from a local inbox and post one work entry for each filename and content version. The entry carries an authenticated Whiteboard file URL, the original filename, size, and SHA-256. The inbox stays in place.

Run the command with Node.js 22 or later on macOS or Linux and use a Whiteboard with built-in file storage. Issue a Read/Post token so the intake command can upload a file and verify any existing copy after an interrupted run.

```sh
whiteboard schemas register demo examples/schemas/file-drop.json
whiteboard access issue demo "File drop" read,post
```

Set `BOARD_URL` to the board API URL and `BOARD_TOKEN` to the issued token. Then run the scan manually or call the same command periodically from cron or a systemd timer.

```sh
node examples/file-drop.mjs /path/to/inbox
```

Publish a completed file by renaming it from a hidden staging filename or moving it atomically into the inbox. The scan handles direct children up to 64 MiB and skips hidden files, links, and subdirectories. It reports individual failures and exits nonzero so your scheduler can surface them. If upload succeeds and Post fails, the next scan confirms the stored bytes and retries the same Post. Use the same board URL and token across runs to preserve replay behavior.

A worker can Take with `{"schema":"board/file-drop@1","kind":"work"}`, download `file.uri` using a Read token, and Post a result linked by `sourceEntryId`.
