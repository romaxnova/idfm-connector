/**
 * Entry point: wires configuration, storage, the PRIM client, the stops referential and the HTTP app together.
 */
import { join } from 'node:path';
import { loadConfig, ConfigError } from './config.js';
import { createLogger } from './log.js';
import { checkpoint, cleanupExpired, compact, fileSizes, openDatabase } from './db.js';
import { memoryReport } from './memory.js';
import { AuthStore } from './auth/store.js';
import { ClientRegistry } from './auth/clients.js';
import { ConnectorOAuthProvider } from './auth/provider.js';
import { createApp } from './app.js';
import { PrimClient } from './prim/client.js';
import { BulkFeed } from './prim/idfm.js';
import { ReferentialStore } from './prim/referential.js';
import { allTools } from './mcp/tools/index.js';
import { VERSION } from './version.js';

const DAY_S = 24 * 60 * 60;

function main(): void {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
  const log = createLogger(config.logLevel);
  if (config.storageWarning) log.warn(config.storageWarning);
  if (!config.primApiKey) log.warn('PRIM_API_KEY is not set: the tools answer with setup instructions until it is');
  const db = openDatabase(config.dbPath);
  const store = new AuthStore(db);
  const clients = new ClientRegistry(store, { allowedRedirectUris: config.allowedRedirectUris, cimdAllowedHosts: config.cimdAllowedHosts, dcrEnabled: config.dcrEnabled }, log);
  const provider = new ConnectorOAuthProvider(
    store,
    clients,
    { mcpUrl: config.mcpUrl, consentPath: '/consent', accessTokenTtlSeconds: config.accessTokenTtlSeconds, refreshTokenTtlSeconds: config.refreshTokenTtlSeconds },
    log,
  );
  const prim = new PrimClient({ apiKey: config.primApiKey, baseUrl: config.primBaseUrl, log });
  const referential = new ReferentialStore({
    baseUrl: config.opendataBaseUrl,
    cachePath: config.dbPath === ':memory:' ? undefined : join(config.dataDir, 'referential.json.gz'),
    refreshHours: config.cache.referentialHours,
    log,
  });
  const bulk = new BulkFeed(prim, config.cache);
  const app = createApp({ config, log, store, clients, provider, tools: allTools, prim, referential, bulk });
  const server = app.listen(config.port, '0.0.0.0', (err?: Error) => {
    if (err) {
      log.error('could not start listening', { port: config.port, error: err.message });
      process.exit(1);
    }
    log.info('listening', { version: VERSION, port: config.port, mcpUrl: config.mcpUrl.href, tools: allTools.length });
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 5 * 60_000;

  // Stops and lines are ready before the first question (from the volume, or downloaded once).
  referential.get().catch(() => undefined);

  const logMemory = () => {
    const sizes = fileSizes(db);
    log.info('memory', { ...memoryReport(), dbMb: Math.round((sizes.pages * sizes.pageSize) / 104857.6) / 10 });
  };
  logMemory();

  const housekeeping = setInterval(
    () => {
      try {
        cleanupExpired(db);
        store.pruneClients(30 * DAY_S);
        compact(db);
        // Refreshes the referential in the background once it is older than REFERENTIAL_REFRESH_HOURS.
        referential.get().catch(() => undefined);
        logMemory();
      } catch (err) {
        log.warn('housekeeping failed', { error: err instanceof Error ? err.message : String(err) });
      }
    },
    60 * 60 * 1000,
  );
  housekeeping.unref();

  const shutdown = (signal: string) => {
    log.info('shutting down', { signal });
    clearInterval(housekeeping);
    server.close(() => {
      try {
        checkpoint(db, 'TRUNCATE');
      } catch {
        /* best effort */
      }
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
