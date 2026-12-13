import assert from "node:assert/strict";
import test from "node:test";
import { postStoredEntry, publicationSchemas } from "./publication-schemas.mjs";

test("strict publication resolves required built-in and registered schemas across pages", async () => {
  const defaults = { "draft-review-work": "whiteboard/draft-review-work@1", "handoff-ready": undefined };
  const cursors = [];
  const board = {
    async listSchemas({ cursor }) {
      cursors.push(cursor);
      return cursor ? { schemas: [{ id: "board/handoff-ready@1" }] } : {
        builtInSchemas: [{ id: "whiteboard/draft-review-work@1" }], schemas: [], nextCursor: "board/example@1",
      };
    },
  };
  assert.equal(await publicationSchemas(board, defaults, { strict: false }), defaults);
  assert.deepEqual(await publicationSchemas(board, defaults, { strict: true }), {
    "draft-review-work": "whiteboard/draft-review-work@1", "handoff-ready": "board/handoff-ready@1",
  });
  assert.deepEqual(cursors, [undefined, "board/example@1"]);
  await assert.rejects(publicationSchemas(board, { "workflow-event": undefined }, { strict: true }),
    /board\/workflow-event@1 \(examples\/schemas\/workflow-event.json\)/);
});

test("stored Posts replay first and upgrade only a rejected schema without rounding data", async () => {
  const old = '{"issue":9007199254740993}';
  const options = { key: "saved-key" };
  const schema = "board/workflow-event@1";
  const sent = [];
  let reject;
  const board = {
    async post(input, options) {
      sent.push([input, options.key]);
      if (input === old && reject) throw reject;
      return { id: "1" };
    },
  };
  const save = () => assert.fail("Do not change a successful or unconfirmed request");
  await postStoredEntry(board, old, options, schema, save);
  reject = new TypeError("Connection closed");
  await assert.rejects(postStoredEntry(board, old, options, schema, save), reject);
  const updated = '{"issue":9007199254740993,"schema":"board/workflow-event@1"}';
  reject = { code: "schema_required" };
  await postStoredEntry(board, old, options, schema, input => {
    assert.equal(input, updated);
    assert.equal(sent.length, 3, "Save before sending the migrated input");
  });
  assert.deepEqual(sent, [[old, options.key], [old, options.key], [old, options.key], [updated, options.key]]);
});
