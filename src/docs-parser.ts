/** Turns the Higgsfield docs dump (llms-full.txt) into a model catalog. */
export type OutputKind = "image" | "video";

export interface Model {
  id: string;
  name: string;
  workflow: string;
  kind: OutputKind;
  task: string;
  notes: string[];
  pricing?: string;
  example?: Record<string, unknown>;
  schema: Record<string, unknown>;
}

export interface Catalog {
  syncedAt: string;
  source: string;
  models: Model[];
}

const section = (page: string, title: string) =>
  page.match(new RegExp(`^## ${title}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m"))?.[1]?.trim();

/** Tasks are named by what goes in and what comes out, so callers can filter on them. */
export function taskFor(id: string, kind: OutputKind): string {
  if (/motion-control|motion-transfer/.test(id)) return "motion-transfer";
  if (/object-swap|restyle|video-edit/.test(id)) return "video-edit";
  if (/finalize-draft/.test(id)) return "finalize-draft";
  if (/(video-)?extend$/.test(id)) return "video-extend";
  if (/\/edit$/.test(id)) return kind === "video" ? "video-edit" : "image-edit";
  if (/first-last-frame|image-to-video/.test(id)) return "image-to-video";
  if (/reference/.test(id)) return "reference-to-video";
  if (/text-to-video/.test(id)) return "text-to-video";
  return kind === "video" ? "multi-mode-video" : "text-to-image";
}

export function parseDocs(raw: string): { models: Model[]; skipped: string[] } {
  const models: Model[] = [];
  const skipped: string[] = [];
  const pages = raw.replace(/\r/g, "").split(/\n(?=# [^\n]+\nSource: https)/);
  for (const page of pages) {
    const id = page.match(/^\*\*Endpoint ID:\*\* `([^`]+)`/m)?.[1];
    if (!id) continue;
    const block = page.match(/Complete JSON schema\n>[ ]*\n((?:>.*(?:\n|$))+)/)?.[1];
    const response = section(page, "Response");
    try {
      if (!block || !response) throw new Error("page has no schema or response section");
      const schema = JSON.parse(block.replace(/^> ?/gm, "").replace(/^```.*$/gm, ""));
      const kind: OutputKind = /"videos?":/.test(response) ? "video" : "image";
      const [name = id, workflow = ""] = (page.match(/^# (.+)$/m)?.[1] ?? id).replace(/ API$/, "").split(" — ");
      const example = page.match(/--data '(\{[\s\S]*?\n\})'/)?.[1];
      const pricing = section(page, "Pricing") ?? section(page, "Approximate pricing");
      models.push({
        id, name, workflow, kind,
        task: taskFor(id, kind),
        notes: (section(page, "Usage notes") ?? "").split("\n").filter((l) => l.startsWith("* ")).map((l) => l.slice(2)),
        ...(pricing && { pricing: pricing.replace(/\\\$/g, "$") }),
        ...(example && { example: JSON.parse(example.replace(/'\\''/g, "'")) }),
        schema,
      });
    } catch (error) {
      skipped.push(`${id}: ${(error as Error).message}`);
    }
  }
  return { models: models.sort((a, b) => a.id.localeCompare(b.id)), skipped };
}
