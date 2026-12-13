import { parseExactJSON } from "../shared/exact-json.mjs";

export async function publicationSchemas(board, defaults, details) {
  const { strict } = details ?? await board.details();
  if (!strict) return defaults;

  const selected = {};
  let cursor;
  do {
    const page = await board.listSchemas({ cursor });
    const builtIn = new Set(page.builtInSchemas?.map(schema => schema.id));
    const registered = new Set(page.schemas.map(schema => schema.id));
    for (const [name, id] of Object.entries(defaults)) {
      const local = "board/" + name + "@1";
      if (builtIn.has(id)) selected[name] = id;
      else if (!selected[name] && registered.has(local)) selected[name] = local;
    }
    cursor = page.nextCursor;
  } while (cursor && Object.keys(selected).length < Object.keys(defaults).length);

  const missing = Object.keys(defaults).filter(name => !selected[name]);
  if (missing.length) {
    throw new Error("Register the required schemas before starting on a strict board: " +
      missing.map(name => "board/" + name + "@1 (examples/schemas/" + name + ".json)").join(", ") + ".");
  }
  return selected;
}

export async function postStoredEntry(board, input, options, schema, save) {
  try {
    return await board.post(input, options);
  } catch (error) {
    // Only change the saved request after the original key and payload are definitively rejected.
    if (error.code !== "schema_required" || !schema) throw error;
    const payload = parseExactJSON(input);
    if (payload.schema === schema) throw error;
    payload.schema = schema;
    input = JSON.stringify(payload);
    save(input);
    return board.post(input, options);
  }
}
