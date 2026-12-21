import type { AuthTokenPayload, PlayerRecord } from './domain/types.js';

declare module 'fastify' {
  interface FastifyRequest {
    player?: PlayerRecord;
    authPayload?: AuthTokenPayload;
  }
}
