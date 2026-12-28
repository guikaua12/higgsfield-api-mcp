import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { type Catalog, parseDocs } from "../src/docs-parser.js";

const SOURCE = "https://docs.higgsfield.ai/llms-full.txt";
const target = new URL("../data/catalog.json", import.meta.url);

const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`${SOURCE} returned ${response.status}`);
const { models, skipped } = parseDocs(await response.text());
if (skipped.length) throw new Error(`Could not parse these pages, catalog left unchanged:\n${skipped.join("\n")}`);
if (models.length < 50) throw new Error(`Only ${models.length} models found; the docs format probably changed.`);

const before = existsSync(target) ? (JSON.parse(readFileSync(target, "utf8")) as Catalog).models.map((m) => m.id) : [];
const after = models.map((m) => m.id);
writeFileSync(target, JSON.stringify({ syncedAt: new Date().toISOString(), source: SOURCE, models }, null, 1) + "\n");
console.log(`${models.length} models written.`);
console.log("Added:", after.filter((id) => !before.includes(id)).join(", ") || "none");
console.log("Removed:", before.filter((id) => !after.includes(id)).join(", ") || "none");
