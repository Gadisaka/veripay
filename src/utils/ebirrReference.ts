/**
 * eBirr receipt links look like
 *   https://receipt.ebirr.com/<institution>/<token>
 * for example https://receipt.ebirr.com/kaafimf/AbCdEfGhIjKlMnOpQrStUv
 *
 * eBirr has no lookup by transfer ID, so the link is the only key. Bare
 * tokens are not accepted: the institution is part of the address.
 *
 * The server never fetches the caller's URL. It extracts the institution and
 * token and builds the request URL itself, so the host can't be steered
 * anywhere else.
 */

export const EBIRR_RECEIPT_HOST = 'receipt.ebirr.com';

const INSTITUTION_REGEX = /^[A-Za-z0-9_-]{2,40}$/;
const TOKEN_REGEX = /^[A-Za-z0-9_-]{16,40}$/;

export interface EbirrReceiptRef {
  institution: string;
  token: string;
}

export function extractEbirrReceipt(input: string): EbirrReceiptRef | null {
  try {
    const url = new URL(input.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.hostname.toLowerCase() !== EBIRR_RECEIPT_HOST) return null;
    if (url.port && url.port !== '443' && url.port !== '80') return null;
    if (url.username || url.password) return null;

    const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length !== 2) return null;

    const [institution, token] = parts;
    if (!INSTITUTION_REGEX.test(institution) || !TOKEN_REGEX.test(token)) return null;
    return { institution, token };
  } catch {
    return null;
  }
}

export function isEbirrReference(input: string): boolean {
  return extractEbirrReceipt(input) !== null;
}

export function buildEbirrReceiptUrl(ref: EbirrReceiptRef): string {
  return `https://${EBIRR_RECEIPT_HOST}/${ref.institution}/${ref.token}`;
}
