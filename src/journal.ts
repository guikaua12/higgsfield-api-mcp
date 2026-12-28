import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** One submission. `given` is what the caller sent; `input` is what went to the API, with uploaded URLs. */
export interface Entry {
  key: string;
  at: string;
  model: string;
  given: Record<string, unknown>;
  input: Record<string, unknown>;
  webhookUrl?: string;
  expiresAfter?: number;
  request_id?: string;
}

const dir = () => process.env.HIGGSFIELD_STATE_DIR || join(homedir(), ".higgsfield-api-mcp");
const file = () => join(dir(), "requests.jsonl");

/** Written before and after each submission, so a paid job can be found again when its response was lost. */
export async function record(entry: Entry | { key: string; request_id: string }): Promise<void> {
  try {
    await mkdir(dir(), { recursive: true });
    await appendFile(file(), JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch (error) {
    console.error(`Could not write ${file()}: ${(error as Error).message}`);
  }
}

/** Oldest first. */
export async function entries(): Promise<Entry[]> {
  const found = new Map<string, Entry>();
  for (const line of (await readFile(file(), "utf8").catch(() => "")).split("\n")) {
    try {
      const row = JSON.parse(line) as Entry;
      found.set(row.key, { ...found.get(row.key), ...row });
    } catch { /* blank or half-written line */ }
  }
  return [...found.values()].filter((e) => e.model);
}
