import { parseExactJSON } from '../../shared/exact-json.mjs';
import { jsonObject } from './api';

// One composer row. Text values post as JSON strings; JSON values post verbatim.
export interface Field { key: string; value: string; json: boolean }

// Splits a JSON object into rows, keeping exact number text.
export function toFields(text: string): Field[] {
  const object = parseExactJSON(jsonObject(text)) as Record<string, unknown>;
  return Object.entries(object).map(([key, value]) =>
    typeof value === 'string' ? { key, value, json: false } : { key, value: JSON.stringify(value), json: true });
}

// Joins rows into JSON object text. Rows with no name and no value are skipped.
export function fromFields(fields: Field[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const { key, value, json } of fields) {
    if (!key && !value) continue;
    if (seen.has(key)) throw new Error(`Use each field name once: ${key || '(empty)'}.`);
    seen.add(key);
    if (json) {
      try {
        JSON.parse(value);
      } catch {
        throw new Error(`Enter valid JSON for ${key || 'the unnamed field'}, such as 42, true, null or "text".`);
      }
    }
    lines.push(`  ${JSON.stringify(key)}: ${json ? value.trim() : JSON.stringify(value)}`);
  }
  return lines.length ? `{\n${lines.join(',\n')}\n}` : '{}';
}

// Rows for a schema's top-level properties, required first. Values already typed are kept.
export function schemaFields(id: string, definition: Record<string, unknown>, current: Field[]): Field[] {
  const properties = (definition.properties ?? {}) as Record<string, unknown>;
  const required = new Set(Array.isArray(definition.required) ? definition.required : []);
  const kept = new Map(current.filter(field => field.key).map(field => [field.key, field]));
  const keys = Object.keys(properties).filter(key => key !== 'schema')
    .sort((a, b) => Number(required.has(b)) - Number(required.has(a)));
  const rows: Field[] = [{ key: 'schema', value: id, json: false }];
  for (const key of keys) {
    const spec = typeof properties[key] === 'object' && properties[key] !== null ? properties[key] as Record<string, unknown> : {};
    const fixed = Object.hasOwn(spec, 'const');
    const text = fixed ? typeof spec.const === 'string' : spec.type === 'string';
    const preset = !fixed ? '' : typeof spec.const === 'string' ? spec.const : JSON.stringify(spec.const);
    rows.push(kept.get(key) ?? { key, value: preset, json: !text });
  }
  for (const field of current) {
    if (field.key && field.key !== 'schema' && !Object.hasOwn(properties, field.key)) rows.push(field);
  }
  return rows;
}
