// Starts the service from environment variables: `npm start`.
import { startService } from 'service-surfaces-host';
import { checkDatabase } from './database-check.ts';
import { ConfigError, configFromEnvironment, serviceSettings } from './settings.ts';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

let config;
try {
  config = configFromEnvironment(process.env);
} catch (error) {
  if (error instanceof ConfigError) fail(error.message);
  throw error;
}

let service;
try {
  await checkDatabase(config.databaseUrl);
  service = await startService(serviceSettings(config));
} catch (error) {
  // The runtime's refusals (settings, token check, schema and handlers, the
  // tenant wall) say what is wrong; anything else is shown whole.
  fail(`media-wishlist-service can't start: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
}

const address = service.http1?.address();
console.log(`media-wishlist-service is listening on port ${typeof address === 'object' && address ? address.port : config.port}`);

const stop = () => {
  service.close().then(
    () => process.exit(0),
    (error: unknown) => fail(`media-wishlist-service didn't stop cleanly: ${String(error)}`),
  );
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
