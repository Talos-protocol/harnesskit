/**
 * Submission-schema validation for the harness kernel (design doc 15 §4).
 *
 * A deliberately small JSON Schema subset, enough for the submit schemas
 * recipes write: `type` (one or a list), `enum`, `const`, `properties`,
 * `required`, `additionalProperties` (boolean or schema), `items`,
 * `minLength`, `minItems`, `minimum`, `maximum`. Unknown keywords are
 * ignored rather than rejected, so a richer schema still validates the parts
 * this checker understands. Returns the first problem as a sentence an agent
 * can act on, or null.
 */

export type JsonSchema = Record<string, unknown>;

export function validatePayload(schema: JsonSchema, value: unknown, path = "payload"): string | null {
  const types = schema["type"] === undefined ? [] : Array.isArray(schema["type"]) ? (schema["type"] as string[]) : [schema["type"] as string];
  if (types.length && !types.some((t) => isType(value, t))) return `${path} must be ${types.join(" or ")}, got ${typeName(value)}`;

  if (Array.isArray(schema["enum"]) && !(schema["enum"] as unknown[]).some((e) => same(e, value))) {
    return `${path} must be one of ${(schema["enum"] as unknown[]).map((e) => JSON.stringify(e)).join(", ")}`;
  }
  if ("const" in schema && !same(schema["const"], value)) return `${path} must be ${JSON.stringify(schema["const"])}`;

  if (typeof value === "string" && typeof schema["minLength"] === "number" && Array.from(value).length < (schema["minLength"] as number)) {
    return `${path} must be at least ${schema["minLength"]} characters`;
  }
  if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < (schema["minimum"] as number)) return `${path} must be >= ${schema["minimum"]}`;
    if (typeof schema["maximum"] === "number" && value > (schema["maximum"] as number)) return `${path} must be <= ${schema["maximum"]}`;
  }

  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < (schema["minItems"] as number)) return `${path} must have at least ${schema["minItems"]} items`;
    const items = schema["items"];
    if (items && typeof items === "object") {
      for (let i = 0; i < value.length; i++) {
        const p = validatePayload(items as JsonSchema, value[i], `${path}[${i}]`);
        if (p) return p;
      }
    }
  }

  if (isObject(value)) {
    const props = (schema["properties"] ?? {}) as Record<string, JsonSchema>;
    for (const k of Array.isArray(schema["required"]) ? (schema["required"] as string[]) : []) {
      if (!(k in value)) return `${path}.${k} is required`;
    }
    for (const [k, v] of Object.entries(value)) {
      if (k in props) {
        const p = validatePayload(props[k]!, v, `${path}.${k}`);
        if (p) return p;
      } else if (schema["additionalProperties"] === false) {
        return `${path}.${k} is not allowed (allowed: ${Object.keys(props).join(", ") || "none"})`;
      } else if (isObject(schema["additionalProperties"])) {
        const p = validatePayload(schema["additionalProperties"] as JsonSchema, v, `${path}.${k}`);
        if (p) return p;
      }
    }
  }
  return null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isType(v: unknown, t: string): boolean {
  switch (t) {
    case "object":
      return isObject(v);
    case "array":
      return Array.isArray(v);
    case "string":
      return typeof v === "string";
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
    case "boolean":
      return typeof v === "boolean";
    case "null":
      return v === null;
    default:
      return true;
  }
}

function typeName(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
