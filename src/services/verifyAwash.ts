import axios, { AxiosError } from 'axios';
import * as cheerio from 'cheerio';
import logger from '../utils/logger';
import { VerifyResult } from './verifyCBE';
import { buildAwashReceiptUrl, extractAwashToken } from '../utils/awashReference';

export interface AwashReceiptFields {
    transactionType?: string;
    charge?: number;
    vat?: number;
}

export type AwashVerifyResult = VerifyResult & AwashReceiptFields;

function parseMoney(value?: string): number | undefined {
    if (!value) return undefined;
    const parsed = Number.parseFloat(value.replace(/[^\d.]/g, ''));
    return Number.isFinite(parsed) ? parsed : undefined;
}

/** Awash prints Ethiopian local time (UTC+3) with no zone marker. */
function parseAwashDate(value?: string): Date | undefined {
    const match = value?.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
    if (!match) return undefined;
    const date = new Date(`${match[1]}T${match[2]}+03:00`);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * Collect every label/value row on the receipt. Rows are
 * <tr><td>Label</td><td>:</td><td>Value</td></tr>. Labels repeat across the
 * customer and transaction sections, so the first occurrence wins only where
 * the transaction section is what we want (see the "Transaction" lookups).
 */
function readRows(html: string): Map<string, string[]> {
    const $ = cheerio.load(html);
    const rows = new Map<string, string[]>();
    $('table.info-table tr').each((_, tr) => {
        const cells = $(tr).find('td').map((__, td) => $(td).text().replace(/\s+/g, ' ').trim()).get();
        if (cells.length < 3) return;
        const label = cells[0].replace(/\s*:\s*$/, '').toLowerCase();
        const value = cells[cells.length - 1];
        if (!label || !value || value === '-') return;
        const list = rows.get(label) ?? [];
        list.push(value);
        rows.set(label, list);
    });
    return rows;
}

/**
 * Verify an Awash Bank transfer from its receipt link.
 * @param receiptLink e.g. "https://awashpay.awashbank.com:8225/-AB12CD34EF-XY98ZW76"
 */
export async function verifyAwash(receiptLink: string): Promise<AwashVerifyResult> {
    const token = extractAwashToken(receiptLink);
    if (!token) {
        return {
            success: false,
            statusCode: 400,
            error: 'Invalid Awash receipt link. Expected https://awashpay.awashbank.com:8225/<token>.',
        };
    }

    const url = buildAwashReceiptUrl(token);
    logger.info(`🏦 Starting Awash verification for token: ${token}`);

    try {
        const response = await axios.get<string>(url, {
            timeout: 15000,
            maxRedirects: 0,
            maxContentLength: 1_000_000,
            responseType: 'text',
            validateStatus: (status) => status === 200,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
                Accept: 'text/html',
            },
        });

        const html = typeof response.data === 'string' ? response.data : '';

        // Awash answers an unknown token with HTTP 200 and the text "Receipt not found".
        if (!html.includes('info-table')) {
            const notFound = /receipt not found/i.test(html);
            logger.warn(`❌ Awash receipt ${notFound ? 'not found' : 'in unexpected format'} for token: ${token}`);
            return notFound
                ? { success: false, statusCode: 404, error: 'Receipt not found. Check the link.' }
                : { success: false, statusCode: 502, error: 'Awash returned an unexpected response.' };
        }

        const rows = readRows(html);
        const first = (label: string) => rows.get(label)?.[0];

        const reference = first('transaction id');
        const amount = parseMoney(first('amount'));
        const receiver = first('receiver name');
        const payer = first('sender name');

        if (!reference || amount === undefined || !receiver || !payer) {
            logger.error(`❌ Awash receipt missing essential fields for token: ${token}`);
            return { success: false, statusCode: 502, error: 'Could not read the Awash receipt. The layout may have changed.' };
        }

        const result: AwashVerifyResult = {
            success: true,
            payer,
            payerAccount: first('sender account'),
            receiver,
            receiverAccount: first('receiver account'),
            amount,
            date: parseAwashDate(first('transaction date')),
            reference,
            reason: first('reason') ?? null,
            transactionType: first('transaction type'),
            charge: parseMoney(first('charge')),
            vat: parseMoney(first('vat')),
        };

        logger.info(`✅ Awash receipt verified: ${reference}`);
        return result;
    } catch (error) {
        if (error instanceof AxiosError) {
            logger.error(`❌ Awash fetch failed: ${error.code ?? error.message}`);
            const status = error.response?.status;
            if (status === 404) return { success: false, statusCode: 404, error: 'Receipt not found. Check the link.' };
            return { success: false, statusCode: 502, error: 'Could not reach Awash Bank. Try again shortly.' };
        }
        logger.error('❌ Unexpected Awash verification error:', error);
        return { success: false, statusCode: 500, error: 'Unexpected error during Awash verification.' };
    }
}
