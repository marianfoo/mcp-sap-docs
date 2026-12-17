// Keep this first: dependencies may log during module initialization.
import "./lib/stdioConsole.js";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { logger } from "./lib/logger.js";
import { BaseServerHandler } from "./lib/BaseServerHandler.js";
import { getVariantConfig, isToolEnabled } from "./lib/variant.js";
import { prefetchFeatureMatrix } from "./lib/softwareHeroes/abapFeatureMatrix.js";
import { prefetchReleasedObjects } from "./lib/sapReleasedObjects/index.js";
import { prefetchUi5LibDiff } from "./lib/ui5LibDiff/index.js";
import { loadEmbeddingModel } from "./lib/embeddingSearch.js";
import { CONFIG } from "./lib/config.js";

const variant = getVariantConfig();

function createServer() {
  const serverOptions: NonNullable<ConstructorParameters<typeof Server>[1]> & {
    protocolVersions?: string[];
  } = {
    protocolVersions: ["2025-07-09"],
    capabilities: {
      // resources: {},  // DISABLED: Causes 60,000+ resources which breaks Cursor
      tools: {},      // Enable tools capability
      prompts: {}     // Enable prompts capability for 2025-07-09 protocol
    }
  };

  const srv = new Server({
    name: variant.server.stdioName,
    description: variant.server.stdioDescription,
    version: "0.1.0"
  }, serverOptions);

  // Configure server with shared handlers
  BaseServerHandler.configureServer(srv);

  return srv;
}

async function main() {
  // Initialize search system with metadata
  BaseServerHandler.initializeMetadata();

  // Pre-warm the ABAP Feature Matrix (fire-and-forget, never blocks startup)
  const prefetch = new AbortController();
  prefetchFeatureMatrix(prefetch.signal);
  // Pre-load SAP Released Objects data (fire-and-forget, never blocks startup)
  prefetchReleasedObjects();
  // Pre-warm the UI5 Lib Diff data when the tool is enabled (fire-and-forget)
  if (isToolEnabled("ui5LibDiff")) {
    prefetchUi5LibDiff().catch((err: Error) =>
      logger.warn("ui5 lib diff prefetch failed", { error: err.message })
    );
  }
  if (CONFIG.PRELOAD_EMBEDDINGS) {
    // Pre-load the embedding model so the first search is fast (fire-and-forget)
    loadEmbeddingModel().catch((err: Error) =>
      logger.warn("embedding model pre-load failed", { error: err.message })
    );
  }
  
  const srv = createServer();
  
  // Log server startup
  logger.info("MCP SAP Docs server starting up", {
    nodeEnv: process.env.NODE_ENV,
    logLevel: process.env.LOG_LEVEL,
    logFormat: process.env.LOG_FORMAT
  });

  await srv.connect(new StdioServerTransport());

  // Set up performance monitoring (every 10 minutes for stdio servers)
  const performanceInterval = setInterval(() => {
    logger.logPerformanceMetrics();
  }, 10 * 60 * 1000);

  // Let Node drain the event loop. Forced exit can abort ONNX teardown on macOS.
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    prefetch.abort();
    clearInterval(performanceInterval);
    await srv.close();
    logger.info("Stdio server shutdown complete");
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdin.once("end", shutdown);

  console.error("📚 MCP server ready (stdio) with Tools and Prompts support.");

  // Log successful startup
  logger.info("MCP SAP Docs server ready and connected", {
    transport: "stdio",
    pid: process.pid
  });

  // Log the port if we're running in HTTP mode (for debugging)
  if (process.env.PORT) {
    console.error(`📚 MCP server configured for port: ${process.env.PORT}`);
  }
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
}); 
