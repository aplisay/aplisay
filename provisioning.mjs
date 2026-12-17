// The provisioning service: desk phones fetch their settings files from it.
// A process of its own, apart from the API server. See docs/phone-provisioning.md.
import dotenv from 'dotenv';
import logger from './lib/logger.js';
import { clearPlaceholders } from './lib/env-placeholders.js';
import { provisioningConfig, createProvisioningServer } from './lib/provisioning/server.js';

dotenv.config();
clearPlaceholders();

let config;
try {
  config = provisioningConfig();
} catch (err) {
  logger.fatal(`provisioning cannot start: ${err.message}`);
  process.exit(1);
}
if (!process.env.PROV_PHONE_ADMIN_KEY) {
  logger.warn('provisioning: PROV_PHONE_ADMIN_KEY is not set, so each fetch gives the phone a new admin password that nobody knows');
}
if (process.env.CREDENTIALS_KEY) {
  logger.warn('provisioning: CREDENTIALS_KEY is set but this service does not use it; take it out of the service\'s settings');
}

const { databaseStarted, stopDatabase } = await import('./lib/database.js');
await databaseStarted;
const { phoneProvisioningReady } = await import('./lib/capabilities.js');
if (!phoneProvisioningReady()) {
  logger.fatal('provisioning cannot start: the database needs an upgrade (tools/agent-admin.js upgrade-db)');
  await stopDatabase?.();
  process.exit(1);
}
const { handleFetch, logRateLimited, startFetchLogPurge } = await import('./lib/provisioning/service.js');

const server = createProvisioningServer(config, { handleFetch, logRateLimited, logger });
const stopPurge = startFetchLogPurge();
server.listen(config.port, () => {
  logger.info({ port: config.port, mode: config.tls ? 'tls' : 'behind a proxy' }, 'provisioning service listening');
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    stopPurge();
    server.close(async () => {
      await stopDatabase?.();
      process.exit(0);
    });
  });
}
