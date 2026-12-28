#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HiggsfieldApi } from "./api.js";
import { createServer } from "./server.js";

await createServer(new HiggsfieldApi()).connect(new StdioServerTransport());
