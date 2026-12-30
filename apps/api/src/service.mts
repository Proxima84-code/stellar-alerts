import { compute } from '@prisma/composer-prisma-cloud';
import { dataContract, postgres } from '@prisma/composer-prisma-cloud/orm';
import node from '@prisma/composer/node';
import { field, secretString } from '@prisma/composer/arktype';
import { type } from 'arktype';
import contractJson from './prisma/contract.json' with { type: 'json' };

// The app's emitted Prisma ORM 8 contract (see prisma.config.ts).
const catalogData = dataContract(contractJson);

// The API service declaration. The Fastify server reads its database binding
// (src/lib/prisma.ts) and its inputs (src/config/env.ts) from this node at
// boot; `prisma deploy` wires it in module.mjs at the repository root.
export default compute({
  name: 'api',
  deps: { db: postgres(catalogData) },
  build: node({
    module: import.meta.url,
    dir: '../dist',
    entry: 'src/server.js',
    dependencies: 'external',
  }),
  input: type({
    // Signs the API's JWT auth tokens.
    jwtSecret: secretString(),
    // Sends Telegram alert notifications.
    telegramBotToken: secretString(),
    // Encrypts webhook secrets at rest (AES-256-GCM).
    masterEncryptionKey: secretString(),
    // Cache, rate-limit and BullMQ queue backend.
    redisUrl: field(type('string')),
  }),
});
