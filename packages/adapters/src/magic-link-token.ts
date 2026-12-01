import { randomBytes } from 'node:crypto';

export function generateMagicLinkToken(): string {
  return randomBytes(32).toString('base64url');
}
