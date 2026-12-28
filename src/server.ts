import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ApiError, type HiggsfieldApi, type RequestState } from "./api.js";
import { catalog, findModel, searchModels, validateInput } from "./catalog.js";
import { entries, record } from "./journal.js";
import { checkUpload, download, localPath, mapLocalMedia, outputUrls, uploadFile } from "./media.js";

const TASKS = [...new Set(catalog.models.map((m) => m.task))].sort() as [string, ...string[]];
const PLACEHOLDER = "https://example.com/local-file";
const PRESETS = {
  soul: "/v1/text2image/soul-styles",
  "soul-v2": "/v1/text2image/soul-styles/v2",
  "marketing-studio": "/marketing-studio/image/presets",
  "genjutsu-restyle": "/models/higgsfield/genjutsu/restyle/v1.0/presets",
} as const;

const ok = (data: unknown): CallToolResult => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 1) }] });

/** Failures go back as tool results, so the model can read and fix them. */
const guard = <A extends unknown[]>(run: (...args: A) => Promise<CallToolResult>) => async (...args: A): Promise<CallToolResult> => {
  try {
    return await run(...args);
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
  }
};

/** Checks the input against the documented schema before anything is uploaded or billed. */
async function prepare(model: string, input: Record<string, unknown>, skipValidation: boolean) {
  const known = findModel(model);
  if (skipValidation) return;
  if (!known) {
    const near = searchModels({ query: `${model.split("/")[0]}/` }).slice(0, 12).map((m) => m.id);
    throw new ApiError(
      `Unknown model "${model}".${near.length ? ` From the same provider: ${near.join(", ")}.` : ""} Use list_models. If Higgsfield added it after ${catalog.syncedAt.slice(0, 10)}, set skip_validation to true.`,
    );
  }
  const problems = validateInput(known, await mapLocalMedia(input, () => PLACEHOLDER));
  if (problems.length) throw new ApiError(`Input does not match ${model}, nothing was sent:\n- ${problems.join("\n- ")}\nCall get_model for the full schema.`);
}

const checkLocalFiles = (input: Record<string, unknown>) =>
  mapLocalMedia(input, async (value) => { await checkUpload(localPath(value)); return PLACEHOLDER; });

export function createServer(api: HiggsfieldApi): McpServer {
  const server = new McpServer({ name: "higgsfield-api", version: "0.1.0" }, {
    instructions:
      "Generates images and videos with the Higgsfield API and bills the user's API balance in USD (separate from the Higgsfield web app's credits). " +
      "Flow: list_models, then get_model for the exact input fields, then generate. Each model takes different fields, so never guess them. " +
      "Use estimate_cost first when a job may be expensive, such as long, 4K or batch video. " +
      "Media fields (*_url, *_urls) accept https URLs or absolute local file paths, which are uploaded automatically. " +
      "Videos usually outlast one call: when generate returns queued or in_progress, call get_request with its request_id. Never call generate again for the same job, because that pays twice. If a generate call timed out or its result was lost, find the job with list_requests.",
  });

  const report = async (state: RequestState, save: boolean) => {
    const urls = state.status === "completed" ? outputUrls(state) : [];
    const results = await Promise.allSettled(save ? urls.map((url, i) => download(url, state.request_id, i)) : []);
    const files = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failures = results.flatMap((r) => (r.status === "rejected" ? [(r.reason as Error).message] : []));
    const next =
      state.status === "queued" || state.status === "in_progress" ? `Still running. Call get_request with request_id "${state.request_id}"; do not call generate again.`
      : state.status === "nsfw" ? "Rejected by content moderation. Not charged."
      : state.status === "failed" ? "Generation failed. Not charged."
      : undefined;
    const { status_url: _s, cancel_url: _c, ...rest } = state;
    return ok({ ...rest, ...(files.length && { saved_files: files }), ...(failures.length && { download_errors: failures }), ...(next && { next }) });
  };

  const progress = (extra: { _meta?: { progressToken?: string | number }; sendNotification: (n: any) => Promise<void> }) => {
    const token = extra._meta?.progressToken;
    let count = 0;
    return (state: RequestState) => {
      if (token === undefined) return;
      void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++count, message: `${state.request_id}: ${state.status}` } }).catch(() => {});
    };
  };

  const modelId = z.string().min(1).describe('Model ID from list_models, such as "meta/muse-image-2.0/text-to-image".');
  const input = z.record(z.string(), z.unknown()).describe("The model's own parameters, as given by get_model.");
  const requestId = z.string().min(1).describe("request_id returned by generate.");
  const skipValidation = z.boolean().default(false).describe("Send without checking the bundled schema. Only for a model or parameter newer than the catalog.");
  const save = z.boolean().default(true).describe("Save finished files to the output folder. Higgsfield deletes its copies after about 7 days.");
  const waitSeconds = z.number().int().min(0).max(600).default(45).describe("How long to wait for the result before returning. Keep it below your own tool timeout.");
  const readOnly = { readOnlyHint: true, openWorldHint: true };

  server.registerTool("list_models", {
    description: `List the available models, one per line, with their required and media fields. Tasks: ${TASKS.join(", ")}. The task is a model's main use: many text-to-image models also edit when given image_urls.`,
    inputSchema: {
      kind: z.enum(["image", "video"]).optional().describe("Output type."),
      task: z.enum(TASKS).optional(),
      query: z.string().optional().describe('Words to find in the ID or name, such as "kling 4k".'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guard(async (filter) => {
    const found = searchModels(filter);
    if (!found.length) return ok("No model matches. Try fewer filters.");
    const lines = found.map((m) => {
      const required = (m.schema.required as string[] | undefined) ?? [];
      const media = Object.keys((m.schema.properties as object | undefined) ?? {}).filter((f) => /(image|video|audio|frame|file)\w*_urls?$/.test(f));
      return `${m.id} | ${[m.name, m.workflow].filter(Boolean).join(", ")} | ${m.task} | required: ${required.join(", ") || "see get_model"} | media: ${media.join(", ") || "none"}`;
    });
    return ok(`${found.length} models (catalog from ${catalog.syncedAt.slice(0, 10)})\n${lines.join("\n")}`);
  }));

  server.registerTool("get_model", {
    description: "Get one model's input schema, usage notes, example input and documented pricing. Call this before generate.",
    inputSchema: { model: modelId },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guard(async ({ model }) => {
    const found = findModel(model);
    if (!found) throw new ApiError(`Unknown model "${model}". Use list_models.`);
    return ok(found);
  }));

  server.registerTool("estimate_cost", {
    description: "Get the price in USD of a generation without running it. Local files are not uploaded, so prices that depend on the length of a local video may be off or refused.",
    inputSchema: { model: modelId, input, skip_validation: skipValidation },
    annotations: readOnly,
  }, guard(async ({ model, input, skip_validation }) => {
    await prepare(model, input, skip_validation);
    return ok(await api.estimate(model, await mapLocalMedia(input, () => PLACEHOLDER)));
  }));

  server.registerTool("generate", {
    description: "Generate or edit an image or video with any model. Charges the user's API balance. Waits briefly, then returns either the result or a request_id for get_request.",
    inputSchema: {
      model: modelId, input, wait_seconds: waitSeconds, save,
      skip_validation: skipValidation,
      idempotency_key: z.string().regex(/^[\x21-\x7e]{1,255}$/).optional().describe("Only to retry a call whose outcome is unknown: reuse the key from its error message."),
      webhook_url: z.url({ protocol: /^https$/ }).optional().describe("HTTPS endpoint that receives the result."),
      expires_after: z.number().int().min(3600).optional().describe("Seconds Higgsfield keeps the files and prompt after finishing."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, guard(async (args, extra) => {
    const { signal } = extra;
    let entry = args.idempotency_key ? (await entries()).find((e) => e.key === args.idempotency_key) : undefined;
    if (entry) {
      // A retry must repeat the original body exactly. Uploading a file again would change its URL, and the API would refuse the key.
      const same = isDeepStrictEqual([entry.model, entry.given, entry.webhookUrl, entry.expiresAfter], [args.model, args.input, args.webhook_url, args.expires_after]);
      if (!same) throw new ApiError("This idempotency_key belongs to a different call. Repeat that call unchanged, or leave the key out for a new generation.");
    } else {
      await prepare(args.model, args.input, args.skip_validation);
      await checkLocalFiles(args.input);
      const uploads = new Map<string, Promise<string>>();
      const input = await mapLocalMedia(args.input, (path) => {
        if (!uploads.has(path)) uploads.set(path, uploadFile(api, path, signal));
        return uploads.get(path)!;
      });
      if (signal.aborted) throw new ApiError("Canceled by the client. Nothing was submitted.");
      entry = {
        key: args.idempotency_key ?? randomUUID(), at: new Date().toISOString(), model: args.model, given: args.input, input,
        ...(args.webhook_url && { webhookUrl: args.webhook_url }), ...(args.expires_after && { expiresAfter: args.expires_after }),
      };
      await record(entry);
    }
    let accepted: RequestState;
    if (entry.request_id) accepted = { status: "queued", request_id: entry.request_id };
    else {
      accepted = await api.submit(entry.model, entry.input, { idempotencyKey: entry.key, webhookUrl: entry.webhookUrl, expiresAfter: entry.expiresAfter, signal });
      await record({ key: entry.key, request_id: accepted.request_id });
    }
    if (args.wait_seconds === 0) return report(accepted, args.save);
    try {
      return await report(await api.waitFor(accepted.request_id, args.wait_seconds, progress(extra), signal), args.save);
    } catch (error) {
      // The job exists and may be billed, so its ID must survive a polling failure.
      return ok({ request_id: accepted.request_id, status: "unknown", error: (error as Error).message, next: "The job was accepted. Call get_request with this request_id; do not call generate again." });
    }
  }));

  server.registerTool("get_request", {
    description: "Get a generation's status and output, waiting for it to finish if needed.",
    inputSchema: { request_id: requestId, wait_seconds: waitSeconds, save },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, guard(async (args, extra) => report(await api.waitFor(args.request_id, args.wait_seconds, progress(extra), extra.signal), args.save)));

  server.registerTool("list_requests", {
    description: "List recent generate calls made from this computer, newest first. Use it to find a job whose request_id was lost. An entry without request_id got no answer: repeat that same generate call with its idempotency_key.",
    inputSchema: { limit: z.number().int().min(1).max(100).default(10) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, guard(async ({ limit }) => ok((await entries()).slice(-limit).reverse().map(({ key, at, model, given, webhookUrl, expiresAfter, request_id }) => ({
    at, model, ...(request_id ? { request_id } : { idempotency_key: key }), input: given,
    ...(webhookUrl && { webhook_url: webhookUrl }), ...(expiresAfter && { expires_after: expiresAfter }),
  })))));

  server.registerTool("cancel_request", {
    description: "Cancel a generation that is still queued, with a refund. Fails once it has started.",
    inputSchema: { request_id: requestId },
    annotations: { destructiveHint: true, openWorldHint: true },
  }, guard(async ({ request_id }) => { await api.cancel(request_id); return ok({ request_id, status: "canceled" }); }));

  server.registerTool("delete_request_data", {
    description: "Permanently delete a finished request's files, prompt and parameters from Higgsfield. Local copies stay. Only when the user asks.",
    inputSchema: { request_id: requestId },
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, guard(async ({ request_id }) => ok(await api.deleteData(request_id))));

  server.registerTool("upload_file", {
    description: "Upload a local jpg, png, webp, gif, wav or mp4 and get a public URL. Only needed to reuse one file across calls: generate uploads local paths itself.",
    inputSchema: { path: z.string().min(1).describe("Absolute file path.") },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, guard(async ({ path }) => ok({ url: await uploadFile(api, path) })));

  server.registerTool("list_presets", {
    description: "List style or preset IDs: style_id for SOUL (soul) and SOUL 2 (soul-v2), preset_id for Marketing Studio Image and Genjutsu Restyle.",
    inputSchema: {
      source: z.enum(Object.keys(PRESETS) as [keyof typeof PRESETS]),
      search: z.string().optional().describe("Filter by name."),
      cursor: z.number().int().min(0).default(0).describe("marketing-studio only: offset of the next page."),
    },
    annotations: readOnly,
  }, guard(async ({ source, search, cursor }) => {
    if (source === "marketing-studio") {
      const query = new URLSearchParams({ size: "50", cursor: String(cursor), ...(search && { search }) });
      return ok(await api.call("GET", `${PRESETS[source]}?${query}`));
    }
    const data = await api.call<any>("GET", PRESETS[source]);
    const items: { id: string; name: string; description?: string }[] = Array.isArray(data) ? data : data.items;
    return ok(items.filter((i) => !search || i.name.toLowerCase().includes(search.toLowerCase())).map(({ id, name, description }) => ({ id, name, description })));
  }));

  server.registerTool("create_character", {
    description: "Train a reusable Soul ID character from photos. Charges the API balance. When get_character says completed, pass its ID as custom_reference_id to a SOUL model of the same version.",
    inputSchema: {
      name: z.string().min(1).max(100),
      images: z.array(z.string().min(1)).min(1).max(100).describe("https URLs or absolute local paths."),
      model_version: z.enum(["v1", "v2", "cinema"]).describe("v1 for soul/standard, v2 for soul/v2, cinema for soul/cinema."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, guard(async ({ name, images, model_version }, extra) => {
    const draft = { input_images: images.map((image_url) => ({ type: "image_url", image_url })) };
    await checkLocalFiles(draft);
    const ready = await mapLocalMedia(draft, (path) => uploadFile(api, path, extra.signal));
    if (extra.signal.aborted) throw new ApiError("Canceled by the client. Nothing was submitted.");
    try {
      return ok(await api.call("POST", "/v1/custom-references", { name, model_version, ...ready }));
    } catch (error) {
      // This endpoint takes no idempotency key, so a blind retry could pay for a second training.
      const { status, message } = error as ApiError;
      if (status !== undefined && status < 500) throw error;
      throw new ApiError(`${message} The training may have started anyway. Check list_characters before trying again.`, status);
    }
  }));

  server.registerTool("get_character", {
    description: "Get a Soul ID character's training status.",
    inputSchema: { id: z.string().min(1) },
    annotations: readOnly,
  }, guard(async ({ id }) => ok(await api.call("GET", `/v1/custom-references/${encodeURIComponent(id)}`))));

  server.registerTool("list_characters", {
    description: "List the account's Soul ID characters.",
    inputSchema: { page: z.number().int().min(1).default(1), page_size: z.number().int().min(1).max(100).default(20) },
    annotations: readOnly,
  }, guard(async ({ page, page_size }) => ok(await api.call("GET", `/v1/custom-references/list?page=${page}&page_size=${page_size}`))));

  server.registerTool("get_usage", {
    description: "Get completed generations and estimated spend in USD per model. The API has no balance endpoint; the balance is shown at https://console.higgsfield.ai.",
    inputSchema: {
      start: z.string().optional().describe("ISO 8601. Defaults to 24 hours ago; the range is 31 days at most."),
      end: z.string().optional(),
      timeframe: z.enum(["hour", "day", "week", "month"]).default("day"),
      page: z.number().int().min(1).default(1),
    },
    annotations: readOnly,
  }, guard(async ({ start, end, timeframe, page }) => {
    const query = new URLSearchParams({ timeframe, page: String(page), ...(start && { start }), ...(end && { end }) });
    return ok(await api.call("GET", `/models/usage?${query}`));
  }));

  return server;
}

