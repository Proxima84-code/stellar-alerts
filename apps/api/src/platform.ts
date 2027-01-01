/**
 * Boot shim for the app runtime (Prisma Compute, `prisma dev`).
 *
 * The legacy config layer (`src/config/env.ts`) parses the process
 * environment, and on Compute nothing but the service node carries values,
 * so this module — imported by every entry point before anything else —
 * moves the service input into place first. Outside the app runtime (tsx
 * dev scripts, tests) `service.input()` is unavailable and the shell/`.env`
 * keep supplying these values, exactly as before.
 */
import service from './service';

try {
  const input = service.input();
  process.env.JWT_SECRET = input.jwtSecret.expose();
  process.env.TELEGRAM_BOT_TOKEN = input.telegramBotToken.expose();
  process.env.MASTER_ENCRYPTION_KEY = input.masterEncryptionKey.expose();
  process.env.REDIS_URL = input.redisUrl;
} catch {
  // Not running under the app runtime (dev scripts, tests).
}

export {};
