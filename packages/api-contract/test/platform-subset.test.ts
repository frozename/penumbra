import {
  API_CONTRACT_VERSION,
  CONTRACT_FEATURES,
  PLATFORM_SUBSET,
  platformSubsetManifest,
} from "@penumbra/api-contract";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface JsonSchema {
  $ref?: string;
  anyOf?: JsonSchema[];
  type?: string | string[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
}

const FIXTURES = join(import.meta.dir, "..", "fixtures", "platform");
const MANIFEST = "manifest.json";
// The shared envelope keeps its own optional ids; every other subset field is required.
const OPTIONAL_FIELDS_ALLOWED = new Set(["Attribution"]);

const manifest = platformSubsetManifest(API_CONTRACT_VERSION);
const defs = manifest.$defs as Record<string, JsonSchema>;

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deref(schema: JsonSchema): JsonSchema {
  return schema.$ref === undefined
    ? schema
    : deref(defs[schema.$ref.replace("#/$defs/", "")] ?? {});
}

/** Declared fields the value does not show, and shown fields the subset does not declare. */
function fieldGaps(schemaIn: JsonSchema, value: unknown, path: string): string[] {
  const schema = deref(schemaIn);
  if (schema.anyOf) {
    const branch = schema.anyOf.map(deref).find((s) => s.type !== "null");
    return value === null || branch === undefined ? [] : fieldGaps(branch, value, path);
  }
  if (schema.type === "array" && schema.items && Array.isArray(value)) {
    const items = deref(schema.items);
    if (value.length === 0 && items.type === "object") return [`${path}: empty, shows no item`];
    return value.flatMap((item, i) => fieldGaps(items, item, `${path}[${String(i)}]`));
  }
  const properties = schema.properties;
  if (schema.type !== "object" || properties === undefined || !isRecord(value)) return [];
  const declared = Object.keys(properties);
  const shown = Object.keys(value);
  return [
    ...declared.filter((k) => !shown.includes(k)).map((k) => `${path}.${k}: not in the fixture`),
    ...shown.filter((k) => !declared.includes(k)).map((k) => `${path}.${k}: not in the subset`),
    ...declared
      .filter((k) => shown.includes(k))
      .flatMap((k) => fieldGaps(properties[k] ?? {}, value[k], `${path}.${k}`)),
  ];
}

/** Object fields, anywhere in a schema, that are not required. */
function optionalFields(schema: JsonSchema, path: string): string[] {
  const properties = schema.properties ?? {};
  const required = schema.required ?? [];
  return [
    ...Object.keys(properties)
      .filter((k) => !required.includes(k))
      .map((k) => `${path}.${k}`),
    ...Object.entries(properties).flatMap(([k, s]) => optionalFields(s, `${path}.${k}`)),
    ...(schema.items ? optionalFields(schema.items, `${path}[]`) : []),
    ...(schema.anyOf ?? []).flatMap((s, i) => optionalFields(s, `${path}|${String(i)}`)),
  ];
}

describe("PLATFORM_SUBSET", () => {
  test("route ids and fixture names are unique and features are contract features", () => {
    const ids = PLATFORM_SUBSET.map((r) => r.id);
    const fixtures = PLATFORM_SUBSET.map((r) => r.fixture);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(fixtures).size).toBe(fixtures.length);
    for (const route of PLATFORM_SUBSET) {
      for (const feature of route.features) expect(CONTRACT_FEATURES).toContain(feature);
    }
  });

  test("every contract feature gates at least one subset route", () => {
    const gated = new Set(PLATFORM_SUBSET.flatMap((r) => r.features));
    expect(CONTRACT_FEATURES.filter((feature) => !gated.has(feature))).toEqual([]);
  });

  test("covers the handshake, the start routes, the follow-up turn, the review request and their reads", () => {
    expect(PLATFORM_SUBSET.map((r) => `${r.id} ${r.method} ${r.path} ${String(r.status)}`)).toEqual(
      [
        "health GET /health 200",
        "chains.start POST /chains/start 200",
        "chains.start.replay POST /chains/start 200",
        "chains.list GET /chains?attribution.session=:session 200",
        "handoffs.get GET /handoffs/:id 200",
        "handoffs.artifact_manifest GET /handoffs/:id/artifact-manifest 200",
        "conversations.turns POST /conversations/:id/turns 201",
        "conversations.turns.replay POST /conversations/:id/turns 200",
        "tasks.create POST /tasks 201",
        "tasks.create.replay POST /tasks 200",
        "tasks.get GET /tasks/:id 200",
        "maestro.sessions.adhoc POST /maestro/sessions/adhoc 201",
        "maestro.sessions.adhoc.replay POST /maestro/sessions/adhoc 200",
        "reviews.create POST /reviews 201",
        "reviews.create.content POST /reviews 201",
        "reviews.create.replay POST /reviews 200",
      ],
    );
  });

  test("every route has a fixture and every fixture belongs to a route", () => {
    const files = readdirSync(FIXTURES)
      .filter((f) => f.endsWith(".json") && f !== MANIFEST)
      .sort();
    expect(files).toEqual(PLATFORM_SUBSET.map((r) => r.fixture).sort());
  });

  test("every subset field is required, so a response that drops one fails to parse", () => {
    const optional = Object.entries(defs)
      .filter(([name]) => !OPTIONAL_FIELDS_ALLOWED.has(name))
      .flatMap(([name, schema]) => optionalFields(schema, name));
    expect(optional).toEqual([]);
  });

  for (const route of PLATFORM_SUBSET) {
    test(`${route.id}: the fixture round-trips through the subset schema unchanged`, () => {
      const fixture = readFixture(route.fixture);
      expect(route.schema.parse(fixture)).toEqual(fixture);
    });

    test(`${route.id}: the fixture shows every subset field and nothing else`, () => {
      expect(
        fieldGaps({ $ref: `#/$defs/${route.id}` }, readFixture(route.fixture), route.id),
      ).toEqual([]);
    });
  }

  test("the health fixture advertises this API_CONTRACT_VERSION and every contract feature", () => {
    expect(readFixture("health.json")).toMatchObject({
      contract: { version: API_CONTRACT_VERSION, features: [...CONTRACT_FEATURES] },
    });
  });
});

describe("platform subset manifest", () => {
  test("the published manifest matches the subset (regenerate: bun packages/api-contract/bin/write-platform-manifest.ts)", () => {
    expect(readFixture(MANIFEST)).toEqual(manifest);
  });

  test("names the contract version, each route's schema and fixture, and resolves every $ref", () => {
    expect(manifest.contract_version).toBe(API_CONTRACT_VERSION);
    expect(manifest.routes.map((r) => r.id)).toEqual(PLATFORM_SUBSET.map((r) => r.id));
    for (const route of manifest.routes) {
      expect(route.schema).toEqual({ $ref: `#/$defs/${route.id}` });
      expect(defs[route.id]).toBeDefined();
    }
    const refs = JSON.stringify(manifest.$defs).match(/#\/\$defs\/[^"]+/g) ?? [];
    for (const ref of refs) expect(defs[ref.replace("#/$defs/", "")]).toBeDefined();
  });
});
