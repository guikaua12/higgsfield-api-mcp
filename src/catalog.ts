import { readFileSync } from "node:fs";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { Catalog, Model } from "./docs-parser.js";

export const catalog: Catalog = JSON.parse(readFileSync(new URL("../data/catalog.json", import.meta.url), "utf8"));

const byId = new Map(catalog.models.map((m) => [m.id, m]));
export const findModel = (id: string): Model | undefined => byId.get(id);

export function searchModels(filter: { kind?: string; task?: string; query?: string }): Model[] {
  const words = (filter.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return catalog.models.filter((m) => {
    const text = `${m.id} ${m.name} ${m.workflow} ${m.task}`.toLowerCase();
    return (!filter.kind || m.kind === filter.kind) && (!filter.task || m.task === filter.task) && words.every((w) => text.includes(w));
  });
}

const ajv = new Ajv2020({ strict: false, allErrors: true, multipleOfPrecision: 6 });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);
const validators = new Map<string, ValidateFunction>();

/** Returns readable problems, or an empty list when the input matches the documented schema. */
export function validateInput(model: Model, input: unknown): string[] {
  let validate = validators.get(model.id);
  if (!validate) validators.set(model.id, (validate = ajv.compile(model.schema)));
  if (validate(input)) return [];
  const problems = (validate.errors ?? []).map((e) => {
    const extra =
      e.keyword === "enum" ? `: ${(e.params.allowedValues as unknown[]).join(", ")}`
      : e.keyword === "additionalProperties" ? `: ${e.params.additionalProperty}`
      : "";
    return `${e.instancePath || "input"} ${e.message}${extra}`;
  });
  return [...new Set(problems)];
}
