import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APIError, Whiteboard, createBoard, numberText } from './whiteboard.mjs';

const url = 'https://whiteboard.example.com/api/boards/demo';

function stub(...replies) {
  const calls = [];
  const fetch = async (target, init) => {
    calls.push({ target, init });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return new Response(reply.body ?? null, { status: reply.status });
  };
  return { calls, fetch };
}

const entry = '{"id":"e1","payload":{"n":12345678901234567890.5},"postedAt":"now"}';
const keyOf = call => call.init.headers.get('Idempotency-Key');

test('retries a lost reply once with the same key and body', async () => {
  const { calls, fetch } = stub(new TypeError('fetch failed'), { status: 201, body: entry });
  const board = new Whiteboard(url, 'token', { fetch });
  const posted = await board.post('{"n":12345678901234567890.5}', { expiresAt: '2026-12-01T00:00:00.000Z' });
  assert.equal(calls.length, 2);
  assert.equal(keyOf(calls[0]), keyOf(calls[1]));
  assert.equal(calls[1].init.body, '{"payload":{"n":12345678901234567890.5},"expiresAt":"2026-12-01T00:00:00.000Z"}');
  assert.equal(numberText(posted.payload.n), '12345678901234567890.5');
  assert.equal(JSON.stringify(posted.payload), '{"n":12345678901234567890.5}');
});

test('keeps the key after an unconfirmed failure and clears it after a confirmed one', async () => {
  const { calls, fetch } = stub(
    { status: 503 }, { status: 503 },
    { status: 409, body: '{"code":"already_taken","message":"Taken."}' },
    { status: 204 },
  );
  const board = new Whiteboard(url, 'token', { fetch });
  await assert.rejects(board.take({ entryId: 'e1' }), APIError);
  await assert.rejects(board.take({ entryId: 'e1' }), { code: 'already_taken' });
  assert.equal(await board.take({ entryId: 'e1' }), null);
  assert.equal(new Set(calls.slice(0, 3).map(keyOf)).size, 1);
  assert.notEqual(keyOf(calls[3]), keyOf(calls[0]));
});

test('names the request key when neither attempt is confirmed', async () => {
  const { calls, fetch } = stub(new TypeError('fetch failed'), new TypeError('fetch failed'));
  const board = new Whiteboard(url, 'token', { fetch });
  await assert.rejects(board.repost('e1'), error => error.message.includes(keyOf(calls[0])));
  assert.equal(calls[0].target, url + '/entries/e1/repost');
});

test('returns null when a pattern has no match', async () => {
  const { calls, fetch } = stub({ status: 204 });
  const board = new Whiteboard(url, 'token', { fetch });
  assert.equal(await board.read({ kind: 'work' }, { waitMs: 50 }), null);
  assert.equal(calls[0].target, url + '/read');
  assert.equal(calls[0].init.body, '{"pattern":{"kind":"work"},"waitMs":50}');
});

test('passes exact filter text through Read, Browse and Take', async () => {
  const { calls, fetch } = stub({ status: 204 }, { status: 200, body: '{"entries":[]}' }, { status: 204 });
  const board = new Whiteboard(url, 'token', { fetch });
  const where = '{"path":["round"],"op":"lt","value":9007199254740993}';
  await board.read(undefined, { where, waitMs: 50 });
  await board.browse({ kind: 'review' }, { where, cursor: '10' });
  await board.take({ where }, { key: 'revision' });
  assert.equal(calls[0].init.body, '{"where":' + where + ',"waitMs":50}');
  assert.equal(calls[1].target, url + '/browse?cursor=10');
  assert.equal(calls[1].init.body, '{"pattern":{"kind":"review"},"where":' + where + '}');
  assert.equal(calls[2].init.body, '{"where":' + where + '}');
  assert.equal(keyOf(calls[2]), 'revision');
});

test('lists and registers schemas with exact definitions and a pagination cursor', async () => {
  const id = 'board/bug-report@1';
  const definition = '{"type":"object","properties":{"issue":{"const":9007199254740993}}}';
  const schema = '{"id":"' + id + '","definition":' + definition + '}';
  const builtIn = '{"id":"whiteboard/uppercase-work@1","definition":{"type":"object"}}';
  const { calls, fetch } = stub(
    { status: 201, body: schema },
    { status: 200, body: '{"schemas":[' + schema + '],"builtInSchemas":[' + builtIn + '],"nextCursor":"' + id + '"}' },
    { status: 200, body: '{"schemas":[]}' },
  );
  const board = new Whiteboard(url, 'manager', { fetch });
  assert.equal(JSON.stringify(await board.registerSchema(id, definition)), schema);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, schema);
  assert.equal(calls[0].init.headers.get('Authorization'), 'Bearer manager');
  assert.equal(keyOf(calls[0]), null);

  const page = await board.listSchemas();
  assert.equal(calls[1].init.method, 'GET');
  assert.equal(calls[1].target, url + '/schemas');
  assert.equal(JSON.stringify(page.schemas[0]), schema);
  assert.equal(JSON.stringify(page.builtInSchemas[0]), builtIn);
  await board.listSchemas({ cursor: page.nextCursor });
  assert.equal(calls[2].target, url + '/schemas?cursor=board%2Fbug-report%401');
});

test('surfaces immutable schema conflicts and does not retry unconfirmed registrations', async () => {
  const { calls, fetch } = stub(
    { status: 409, body: '{"code":"schema_exists","message":"This schema version already exists."}' },
    new TypeError('fetch failed'),
  );
  const board = new Whiteboard(url, 'manager', { fetch });
  await assert.rejects(board.registerSchema('board/bug-report@1', {}), { status: 409, code: 'schema_exists' });
  await assert.rejects(board.registerSchema('board/bug-report@2', {}), /fetch failed/);
  assert.equal(calls.length, 2);
});

test('creates a board and rejects a reply without a token', async () => {
  const token = 'a'.repeat(43);
  const { calls, fetch } = stub(
    { status: 201, body: JSON.stringify({ id: 'demo', tokenId: 't1', token }) },
    { status: 201, body: '{"id":"demo"}' },
  );
  const details = { slug: 'demo', name: 'Demo', actor: 'Maintainer' };
  assert.equal((await createBoard('https://boards.example.com', 'create', details, { fetch })).token, token);
  assert.equal(calls[0].target, 'https://boards.example.com/api/boards');
  assert.equal(calls[0].init.credentials, 'omit');
  await assert.rejects(createBoard('https://boards.example.com', 'create', details, { fetch }), /did not return/);
});

test('rejects unsafe board URLs', () => {
  assert.throws(() => new Whiteboard('http://whiteboard.example.com/api/boards/demo', 't'), /HTTPS/);
  assert.throws(() => new Whiteboard('https://u:p@whiteboard.example.com/api/boards/demo', 't'), /credentials/);
  assert.throws(() => new Whiteboard('//evil.example.com/api', 't'), /absolute/);
  assert.equal(new Whiteboard('http://127.0.0.1:8080/api/boards/demo/', 't').url, 'http://127.0.0.1:8080/api/boards/demo');
  assert.equal(new Whiteboard('/api/boards/demo', 't').url, '/api/boards/demo');
});

test('identical concurrent Takes require independent operation identities', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const keys = [];
  const board = new Whiteboard(url, 'token', { fetch: async (_, init) => {
    keys.push(init.headers.get('Idempotency-Key'));
    started.resolve();
    await finish.promise;
    return new Response(null, { status: 204 });
  } });
  const target = { pattern: {} };
  const first = board.take(target);
  await started.promise;
  await assert.rejects(board.take(target), /identical request/);
  const second = board.take(target, { key: 'second' });
  finish.resolve();
  await Promise.all([first, second]);
  assert.equal(new Set(keys).size, 2);
});
