import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createApp } from './app.js';
import { loadConfig, loadLegacyEnv } from './config.js';

process.umask(0o077);

try {
  loadLegacyEnv();
  const config = loadConfig();
  mkdirSync(dirname(config.database), { recursive: true });
  const app = createApp(config);
  app.server.on('error', error => {
    console.error(error.message);
    process.exit(1);
  });
  app.server.listen(config.port, config.bindHost, () => {
    console.log('MIA handoff is listening on port ' + config.port + '.');
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => { await app.close(); });
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
