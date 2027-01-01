import { compute } from '@prisma/composer-prisma-cloud';
import { dataContract, postgres } from '@prisma/composer-prisma-cloud/orm';
import node from '@prisma/composer/node';
import { type } from 'arktype';
import { field, secretString } from '@prisma/composer/arktype';
import { pathToFileURL } from 'url';
import contractJson from './prisma/contract.json';
import type { Contract } from './prisma/contract';

/** The Prisma ORM 8 data contract emitted from prisma/schema.prisma. */
export const dbContract = dataContract<Contract>(contractJson as never);

/** Configuration the service reads at boot. Secrets are platform variables. */
export const serviceInput = type({
  // Signs JWT access tokens issued by the auth module.
  jwtSecret: secretString(),
  // Sends Telegram alert notifications on behalf of the bot.
  telegramBotToken: secretString(),
  // Encrypts stored webhook secrets (AES-256-GCM).
  masterEncryptionKey: secretString(),
  // Addresses the Redis instance backing queues, caches and locks.
  redisUrl: field(type('string')),
});

const service = compute({
  name: 'api',
  deps: { db: postgres(dbContract) },
  input: serviceInput,
  build: node({
    module: pathToFileURL(__filename).href,
    dir: '.',
    entry: './server.js',
    dependencies: 'external',
  }),
});

export default service;
