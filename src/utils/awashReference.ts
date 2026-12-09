/**
 * Awash Bank receipt links look like
 *   https://awashpay.awashbank.com:8225/-AB12CD34EF-XY98ZW76
 *
 * Awash has no lookup by transaction ID, so the link is the only key. Bare
 * tokens are deliberately not accepted: they are indistinguishable from new
 * CBE tokens.
 *
 * The server never fetches the caller's URL. It extracts the token and builds
 * the request URL itself, so the host can't be steered anywhere else.
 */

export const AWASH_RECEIPT_HOST = 'awashpay.awashbank.com';
export const AWASH_RECEIPT_PORT = '8225';

const AWASH_TOKEN_REGEX = /^[A-Za-z0-9-]{8,40}$/;

export function extractAwashToken(input: string): string | null {
  try {
    const url = new URL(input.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.hostname.toLowerCase() !== AWASH_RECEIPT_HOST) return null;
    if (url.port && url.port !== AWASH_RECEIPT_PORT) return null;
    if (url.username || url.password) return null;

    const token = url.pathname.replace(/^\/+|\/+$/g, '');
    return AWASH_TOKEN_REGEX.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function isAwashReference(input: string): boolean {
  return extractAwashToken(input) !== null;
}

export function buildAwashReceiptUrl(token: string): string {
  return `https://${AWASH_RECEIPT_HOST}:${AWASH_RECEIPT_PORT}/${token}`;
}
