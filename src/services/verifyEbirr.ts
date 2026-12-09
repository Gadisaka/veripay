import axios, { AxiosError } from 'axios';
import * as cheerio from 'cheerio';
import logger from '../utils/logger';
import { VerifyResult } from './verifyCBE';
import { buildEbirrReceiptUrl, extractEbirrReceipt } from '../utils/ebirrReference';

export interface EbirrReceiptFields {
    institution?: string;
    status?: string;
    totalPaid?: number;
    charge?: number;
    vat?: number;
    disasterManagementCharge?: number;
    paymentMode?: string;
    paymentChannel?: string;
}

export type EbirrVerifyResult = VerifyResult & EbirrReceiptFields;

/** First number in a string such as "ETB 501.2" or "500". */
function parseMoney(value?: string): number | undefined {
    const match = value?.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
    if (!match) return undefined;
    const parsed = Number.parseFloat(match[0]);
    // eBirr prints float noise such as 0.15000000000000002.
    return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : undefined;
}

/** "2026-08-06 09:14:00 +0300 EAT" -> Date. */
function parseEbirrDate(value?: string): Date | undefined {
    const match = value?.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\s*([+-])(\d{2}):?(\d{2}))?/);
    if (!match) return undefined;
    const offset = match[3] ? `${match[3]}${match[4]}:${match[5]}` : '+03:00';
    const date = new Date(`${match[1]}T${match[2]}${offset}`);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Keep the first 4 and last 3 digits of phone-like numbers: 0912345678 -> 0912***678. */
function maskNumber(value?: string): string | undefined {
    if (!value) return undefined;
    return value.replace(/\d{8,}/g, (digits) => `${digits.slice(0, 4)}${'*'.repeat(digits.length - 7)}${digits.slice(-3)}`);
}

/**
 * The receipt mixes layouts: some labels sit beside their value, others sit
 * above it. Reading every leaf cell in document order and taking the cell after
 * a label handles both.
 */
function readFields(html: string): Map<string, string> {
    const $ = cheerio.load(html);
    const cells = $('td')
        .filter((_, el) => $(el).find('td').length === 0)
        .map((_, el) => $(el).text().replace(/\s+/g, ' ').trim())
        .get();

    const labels = [
        'RECEIPT NO:', 'DATE:', 'AMOUNT:',
        'Sender Name', 'Sender Ebirr no.', 'Sender Type',
        'Receiver name', 'Receiver Account/Mobile', 'transaction status',
        'CHARGES', 'VAT', 'Disaster Management Charge', 'Total Amount Paid',
        'Payment Mode', 'Payment Reason', 'Payment channel',
    ];

    const fields = new Map<string, string>();
    cells.forEach((text, i) => {
        const lower = text.toLowerCase();
        for (const label of labels) {
            if (fields.has(label) || !lower.endsWith(label.toLowerCase())) continue;
            const value = cells.slice(i + 1).find((c) => c !== '' && c !== ' ');
            if (value) fields.set(label, value);
        }
    });
    return fields;
}

/**
 * Verify an eBirr transfer from its receipt link.
 * @param receiptLink e.g. "https://receipt.ebirr.com/kaafimf/<token>"
 */
export async function verifyEbirr(receiptLink: string): Promise<EbirrVerifyResult> {
    const ref = extractEbirrReceipt(receiptLink);
    if (!ref) {
        return {
            success: false,
            statusCode: 400,
            error: 'Invalid eBirr receipt link. Expected https://receipt.ebirr.com/<institution>/<token>.',
        };
    }

    const url = buildEbirrReceiptUrl(ref);
    logger.info(`🏦 Starting eBirr verification (${ref.institution})`);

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
        const fields = readFields(html);

        // An unknown token answers HTTP 200 with a "Not Found Page" body.
        if (!fields.has('RECEIPT NO:')) {
            const notFound = /not found/i.test(html);
            logger.warn(`❌ eBirr receipt ${notFound ? 'not found' : 'in unexpected format'} (${ref.institution})`);
            return notFound
                ? { success: false, statusCode: 404, error: 'Receipt not found. Check the link.' }
                : { success: false, statusCode: 502, error: 'Could not read the eBirr receipt. The layout may have changed.' };
        }

        const reference = fields.get('RECEIPT NO:');
        const amount = parseMoney(fields.get('AMOUNT:'));
        const payer = fields.get('Sender Name');
        const status = fields.get('transaction status');
        const reasonRaw = fields.get('Payment Reason');

        if (!reference || amount === undefined || !payer) {
            logger.error(`❌ eBirr receipt missing essential fields (${ref.institution})`);
            return { success: false, statusCode: 502, error: 'Could not read the eBirr receipt. The layout may have changed.' };
        }

        if (status && !/^(completed|success(ful)?)$/i.test(status)) {
            return { success: false, statusCode: 422, error: `Transaction is not completed (status: ${status}).` };
        }

        // The structured "Receiver name" is often a generic "Wallet to Wallet CH";
        // the real recipient only appears in the free-text payment reason.
        const recipient = reasonRaw?.match(/\bto\s+(.+?)\s*\((\+?\d{6,15})\)/i);
        const receiver = recipient?.[1]?.trim() || fields.get('Receiver name');
        const receiverAccount = maskNumber(recipient?.[2] ?? fields.get('Receiver Account/Mobile'));

        const result: EbirrVerifyResult = {
            success: true,
            payer,
            payerAccount: maskNumber(fields.get('Sender Ebirr no.')),
            receiver,
            receiverAccount,
            amount,
            date: parseEbirrDate(fields.get('DATE:')),
            reference,
            reason: maskNumber(reasonRaw) ?? null,
            institution: ref.institution,
            status,
            totalPaid: parseMoney(fields.get('Total Amount Paid')),
            charge: parseMoney(fields.get('CHARGES')),
            vat: parseMoney(fields.get('VAT')),
            disasterManagementCharge: parseMoney(fields.get('Disaster Management Charge')),
            paymentMode: fields.get('Payment Mode'),
            paymentChannel: fields.get('Payment channel'),
        };

        logger.info(`✅ eBirr receipt verified: ${reference}`);
        return result;
    } catch (error) {
        if (error instanceof AxiosError) {
            logger.error(`❌ eBirr fetch failed: ${error.code ?? error.message}`);
            if (error.response?.status === 404) return { success: false, statusCode: 404, error: 'Receipt not found. Check the link.' };
            return { success: false, statusCode: 502, error: 'Could not reach eBirr. Try again shortly.' };
        }
        logger.error('❌ Unexpected eBirr verification error:', error);
        return { success: false, statusCode: 500, error: 'Unexpected error during eBirr verification.' };
    }
}
