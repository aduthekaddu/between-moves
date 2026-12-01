import { makeSignature } from 'better-auth/crypto';
import { e2eAuthSecret } from '../environment';

const sessionCookieName = 'between-moves.session_token';

/** The signed value of the Better Auth session cookie for a fixture Member's session token. */
export async function signedSessionValue(token: string): Promise<string> {
  return `${token}.${await makeSignature(token, e2eAuthSecret)}`;
}

/** A `cookie` header value that signs a fixture Member in. */
export async function signedCookie(token: string): Promise<string> {
  return `${sessionCookieName}=${await signedSessionValue(token)}`;
}

/** A browser cookie that signs a fixture Member in, for contexts that send it on every request. */
export async function sessionCookie(token: string, origin: string) {
  return {
    name: sessionCookieName,
    value: await signedSessionValue(token),
    url: origin,
    httpOnly: true,
    sameSite: 'Lax' as const,
  };
}
