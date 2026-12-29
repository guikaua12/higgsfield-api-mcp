# higgsfield-api-mcp

An MCP server for the [Higgsfield API](https://docs.higgsfield.ai), built on the official TypeScript SDK (`@higgsfield/client`). It bills your **API balance**, not the credits of the Higgsfield web app.

The reason i built this is because the official Higgsfield MCP and CLI doesn't support their own API (lol), it only supports the normal oauth, which bills the web app credits.

This MCP covers every generation endpoint in the API docs: text to image, image editing, text/image/reference to video, video editing and extension, motion transfer and Soul ID characters.

## Setup

You need Node.js 20 or newer and an API key from https://console.higgsfield.ai.

**Claude Code**

```sh
claude mcp add --scope user higgsfield-api -e HF_API_KEY_ID=your_key_id -e HF_API_KEY_SECRET=your_key_secret -- npx -y higgsfield-api-mcp
```

**Other clients** (Claude Desktop, Cursor and others that use the `mcpServers` format)

```json
{
  "mcpServers": {
    "higgsfield-api": {
      "command": "npx",
      "args": ["-y", "higgsfield-api-mcp"],
      "env": {
        "HF_API_KEY_ID": "your_key_id",
        "HF_API_KEY_SECRET": "your_key_secret"
      }
    }
  }
}
```

Environment variables:

| Variable | |
| - | - |
| `HF_API_KEY_ID` and `HF_API_KEY_SECRET` | API key. `HF_CREDENTIALS=KEY_ID:KEY_SECRET` or `HF_API_KEY` and `HF_API_SECRET` also work. |
| `HIGGSFIELD_OUTPUT_DIR` | Where finished files are saved. Default: `~/Downloads/higgsfield`. |
| `HIGGSFIELD_STATE_DIR` | Where the log of submitted requests is kept, prompts included. Default: `~/.higgsfield-api-mcp`. |

## Tools

| Tool | |
| - | - |
| `list_models`, `get_model` | Find a model; get its fields, notes and pricing |
| `estimate_cost` | Price in USD, without generating |
| `generate` | Run any model. Local files in `*_url` and `*_urls` fields are uploaded automatically |
| `get_request`, `cancel_request`, `delete_request_data` | Follow, cancel or erase a request |
| `list_requests` | Recent `generate` calls from this computer, to recover a lost job |
| `upload_file` | Upload a file to reuse its URL |
| `list_presets` | Style and preset IDs |
| `create_character`, `get_character`, `list_characters` | Soul ID |
| `get_usage` | Spend per model |

Uploaded files get a public URL.

## New models

The model list and schemas live in `data/catalog.json`, generated from the Higgsfield docs. To refresh it, run `bun run sync-catalog` and restart the MCP client. Until then, `skip_validation: true` lets `generate` call a model that is not in the catalog.

## Where it goes around the SDK

The SDK's v2 client only submits and polls, so the other endpoints are called directly. Three SDK behaviors are also replaced:

- **Retries.** The SDK repeats failed submissions without an idempotency key, which can bill twice. Here every attempt shares one key, and submissions are logged locally so a later retry repeats the same request exactly.
- **Polling.** The SDK never stops on `canceled`.
- **Uploads.** The SDK leaves out the `x-amz-tagging` header that the upload docs require.

## Development

```sh
bun install
bun run build
claude mcp add --scope user higgsfield-api -- node /absolute/path/to/higgsfield-api-mcp/dist/index.js
```

`bun run test` runs against a local fake API and costs nothing.
