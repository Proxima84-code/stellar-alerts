import { appRoot } from '@prisma/composer';
import { variable } from '@prisma/composer-prisma-cloud';
import { postgres } from '@prisma/composer-prisma-cloud/orm';
import node from '@prisma/composer/node';
import service, { dbContract } from './apps/api/dist/src/service.mjs';

export default appRoot('l402-gateway', ({ provision }) => {
  const jwtSecret = provision(variable.secret({ name: 'JWT_SECRET' })); // Signs JWT access tokens issued by the auth module.
  const telegramBotToken = provision(variable.secret({ name: 'TELEGRAM_BOT_TOKEN' })); // Sends Telegram alert notifications on behalf of the bot.
  const masterEncryptionKey = provision(variable.secret({ name: 'MASTER_ENCRYPTION_KEY' })); // Encrypts stored webhook secrets (AES-256-GCM).
  const redisUrl = provision(variable({ name: 'REDIS_URL' })); // Addresses the Redis instance backing queues, caches and locks.

  const db = provision(
    postgres({
      name: 'db',
      contract: dbContract,
      config: './apps/api/prisma.config.ts',
      targetRef: '@contract',
    })
  );

  provision(service, {
    deps: { db },
    input: { jwtSecret, telegramBotToken, masterEncryptionKey, redisUrl },
  });
});
