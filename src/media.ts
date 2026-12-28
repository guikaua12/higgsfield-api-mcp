import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { ApiError, type HiggsfieldApi } from "./api.js";

/** The only types the API takes. This also keeps non-media files from being uploaded by mistake. */
const CONTENT_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
  ".wav": "audio/wav", ".mp4": "video/mp4",
};
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

const expandHome = (path: string) => path.replace(/^~(?=[\\/]|$)/, () => homedir());

export const outputDir = () => resolve(expandHome(process.env.HIGGSFIELD_OUTPUT_DIR || "~/Downloads/higgsfield"));

const isRemote = (value: string) => /^https?:\/\//i.test(value);

export function localPath(value: string): string {
  const path = value.startsWith("file://") ? fileURLToPath(value) : expandHome(value);
  if (!isAbsolute(path)) throw new ApiError(`"${value}" is neither an https URL nor an absolute file path.`);
  return path;
}

export async function checkUpload(path: string): Promise<string> {
  const type = CONTENT_TYPES[extname(path).toLowerCase()];
  if (!type) throw new ApiError(`Cannot upload ${path}. Supported: ${Object.keys(CONTENT_TYPES).join(", ")}.`);
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new ApiError(`File not found: ${path}`);
  if (info.size === 0 || info.size > MAX_UPLOAD_BYTES) throw new ApiError(`${path} is empty or larger than 500 MB.`);
  return type;
}

/** The SDK's upload() drops the headers the storage URL is signed with, so this follows the documented flow. */
export async function uploadFile(api: HiggsfieldApi, value: string, signal?: AbortSignal): Promise<string> {
  const path = localPath(value);
  const contentType = await checkUpload(path);
  const slot = await api.call<{ public_url: string; upload_url: string; upload_headers?: Record<string, string> }>(
    "POST", "/files/generate-upload-url", { content_type: contentType },
  );
  const response = await fetch(slot.upload_url, {
    method: "PUT",
    headers: slot.upload_headers ?? { "Content-Type": contentType },
    body: await readFile(path),
    signal: AbortSignal.any([AbortSignal.timeout(600_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw new ApiError(`Uploading ${path} failed: storage returned ${response.status}.`);
  return slot.public_url;
}

/** Applies `replace` to every local path found in a *_url or *_urls field, at any depth. */
export async function mapLocalMedia<T>(input: T, replace: (path: string) => Promise<string> | string): Promise<T> {
  const walk = async (value: unknown, isMedia: boolean): Promise<unknown> => {
    if (typeof value === "string") return isMedia && !isRemote(value) ? replace(value) : value;
    if (Array.isArray(value)) return Promise.all(value.map((v) => walk(v, isMedia)));
    if (value && typeof value === "object") {
      return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await walk(v, /(^|_)urls?$/.test(k))])));
    }
    return value;
  };
  return (await walk(input, false)) as T;
}

/** Every output URL in a finished request: images, video, audio and extras such as zip or fbx. */
export function outputUrls(state: Record<string, unknown>): string[] {
  const urls = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      const { url } = value as { url?: unknown };
      if (typeof url === "string") urls.add(url);
      Object.values(value).forEach(walk);
    }
  };
  walk(state);
  return [...urls];
}

export async function download(url: string, requestId: string, index: number, dir = outputDir()): Promise<string> {
  const name = `${requestId.replace(/[^\w-]/g, "_")}-${index + 1}`;
  const existing = async () => (await readdir(dir).catch(() => [])).find((f) => f.startsWith(`${name}.`) && !f.endsWith(".part"));
  const saved = await existing();
  if (saved) return join(dir, saved);
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok || !response.body) throw new ApiError(`Download failed with status ${response.status}`);
  const fromUrl = extname(new URL(url).pathname).toLowerCase();
  const mime = response.headers.get("content-type")?.split(";")[0];
  const extension = /^\.[a-z0-9]{2,5}$/.test(fromUrl) ? fromUrl : (Object.entries(CONTENT_TYPES).find(([, t]) => t === mime)?.[0] ?? ".bin");
  await mkdir(dir, { recursive: true });
  const target = join(dir, `${name}${extension}`);
  const partial = `${target}.${randomUUID()}.part`;
  try {
    await pipeline(Readable.fromWeb(response.body as any), createWriteStream(partial));
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    const other = await existing(); // A parallel call finished first.
    if (other) return join(dir, other);
    throw error;
  }
  return target;
}
