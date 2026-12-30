import { appRoot } from '@prisma/composer';
import { variable } from '@prisma/composer-prisma-cloud';
import { dataContract, postgres } from '@prisma/composer-prisma-cloud/orm';
import contractJson from './apps/api/src/prisma/contract.json' with { type: 'json' };
import apiService from './apps/api/src/service.mts';

// The app's emitted Prisma ORM 8 contract (see apps/api/prisma.config.ts).
const catalogData = dataContract(contractJson);

export default appRoot('l402-gateway', ({ provision }) => {
  // Every deploy migrates the database to the contract this commit emits.
  const db = postgres({
    name: 'database',
    contract: catalogData,
    config: './apps/api/prisma.config.ts',
    targetRef: '@contract',
  });

  // Signs the API's JWT auth tokens.
  const jwtSecret = provision(variable.secret({ name: 'JWT_SECRET' }));
  // Sends Telegram alert notifications.
  const telegramBotToken = provision(variable.secret({ name: 'TELEGRAM_BOT_TOKEN' }));
  // Encrypts webhook secrets at rest (AES-256-GCM).
  const masterEncryptionKey = provision(variable.secret({ name: 'MASTER_ENCRYPTION_KEY' }));
  // Cache, rate-limit and BullMQ queue backend.
  const redisUrl = provision(variable({ name: 'REDIS_URL' }));

  provision(apiService, {
    deps: { db: provision(db) },
    input: { jwtSecret, telegramBotToken, masterEncryptionKey, redisUrl },
  });
});
