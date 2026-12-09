/**
 * Shared smart-router logic behind POST /verify.
 *
 * Returns a plain result object instead of writing to a response, so it can be
 * reused outside an HTTP handler.
 */

import { verifyCBE } from './verifyCBE';
import { verifyTelebirr } from './verifyTelebirr';
import { verifyDashen } from './verifyDashen';
import { verifyAbyssinia } from './verifyAbyssinia';
import { verifyCBEBirr } from './verifyCBEBirr';
import { verifyAwash } from './verifyAwash';
import { isAwashReference } from '../utils/awashReference';
import { verifyEbirr } from './verifyEbirr';
import { isEbirrReference } from '../utils/ebirrReference';
import logger from '../utils/logger';
import { extractLegacyCbeUrlData, isNewCbeReference } from '../utils/cbeReference';

export interface SmartVerifyInput {
  reference: string;
  suffix?: string;
  phoneNumber?: string;
}

export type SmartVerifyProvider =
  | 'CBE'
  | 'CBE_BIRR'
  | 'TELEBIRR'
  | 'DASHEN'
  | 'ABYSSINIA'
  | 'AWASH'
  | 'EBIRR'
  | 'MPESA'
  | 'IMAGE';

export interface SmartVerifyResult {
  success: boolean;
  /** Present when success is true. Shape varies by provider. */
  data?: unknown;
  /** Present when success is false. */
  error?: string;
  details?: unknown;
  /**
   * Detected provider that handled (or attempted) this reference. Undefined
   * only for the initial "invalid reference length" rejection.
   */
  provider?: SmartVerifyProvider;
  /** Suggested HTTP status code for the caller to forward. */
  httpStatus: number;
}

function toFailedProviderResult(
  provider: SmartVerifyProvider,
  result: unknown,
): SmartVerifyResult | null {
  if (!result || typeof result !== 'object') return null;

  const maybeFailure = result as { success?: boolean; error?: string; statusCode?: number };
  if (maybeFailure.success !== false) return null;

  return {
    success: false,
    error: maybeFailure.error ?? 'Verification failed.',
    httpStatus: maybeFailure.statusCode ?? 422,
    provider,
  };
}

export async function runSmartVerify(input: SmartVerifyInput): Promise<SmartVerifyResult> {
  const { suffix, phoneNumber } = input;
  const trimmedRef = input.reference.trim();
  const len = trimmedRef.length;

  // eBirr: receipt link only (there is no lookup by transfer ID)
  if (isEbirrReference(trimmedRef)) {
    if (suffix || phoneNumber) {
      return {
        success: false,
        error: 'eBirr verification expects only the receipt link. Exclude suffix and phoneNumber.',
        httpStatus: 400,
        provider: 'EBIRR',
      };
    }
    const result = await verifyEbirr(trimmedRef);
    const failure = toFailedProviderResult('EBIRR', result);
    if (failure) return failure;
    return { success: true, data: result, httpStatus: 200, provider: 'EBIRR' };
  }

  // Awash Bank: receipt link only (there is no lookup by transaction ID)
  if (isAwashReference(trimmedRef)) {
    if (suffix || phoneNumber) {
      return {
        success: false,
        error: 'Awash verification expects only the receipt link. Exclude suffix and phoneNumber.',
        httpStatus: 400,
        provider: 'AWASH',
      };
    }
    const result = await verifyAwash(trimmedRef);
    const failure = toFailedProviderResult('AWASH', result);
    if (failure) return failure;
    return { success: true, data: result, httpStatus: 200, provider: 'AWASH' };
  }

  const isNewCBE = isNewCbeReference(trimmedRef);
  const legacyCbeLink = extractLegacyCbeUrlData(trimmedRef);

  if (!isNewCBE && !legacyCbeLink && len !== 10 && len !== 12 && len !== 16) {
    return {
      success: false,
      error: 'Invalid reference length for automatic sorting.',
      httpStatus: 400,
    };
  }

  try {
    // Dashen Bank: 16 chars, starts with 3 digits
    if (len === 16 && /^\d{3}/.test(trimmedRef)) {
      if (suffix || phoneNumber) {
        return {
          success: false,
          error: 'Dashen bank verification expects only a reference number. Exclude suffix and phoneNumber.',
          httpStatus: 400,
          provider: 'DASHEN',
        };
      }
      const result = await verifyDashen(trimmedRef);
      const failure = toFailedProviderResult('DASHEN', result);
      if (failure) return failure;
      return { success: true, data: result, httpStatus: 200, provider: 'DASHEN' };
    }

    // Legacy CBE receipt URL carries the FT reference plus an embedded suffix
    if (legacyCbeLink) {
      if (phoneNumber) {
        return {
          success: false,
          error: 'Legacy CBE receipt links do not use phoneNumber.',
          httpStatus: 400,
          provider: 'CBE',
        };
      }

      if (suffix && suffix.trim().length !== 8) {
        return {
          success: false,
          error: 'CBE suffix must be exactly 8 digits when provided.',
          httpStatus: 400,
          provider: 'CBE',
        };
      }

      const result = await verifyCBE(trimmedRef, suffix?.trim());
      const failure = toFailedProviderResult('CBE', result);
      if (failure) return failure;
      return { success: true, data: result, httpStatus: 200, provider: 'CBE' };
    }

    // CBE & Abyssinia: 12 chars, starts with "FT"
    if (len === 12 && trimmedRef.toUpperCase().startsWith('FT')) {
      if (!suffix) {
        return {
          success: false,
          error: 'Transactions starting with "FT" require a suffix (8 digits for CBE, 5 digits for Abyssinia).',
          httpStatus: 400,
        };
      }
      const trimmedSuffix = suffix.trim();
      if (trimmedSuffix.length === 8) {
        const result = await verifyCBE(trimmedRef, trimmedSuffix);
        const failure = toFailedProviderResult('CBE', result);
        if (failure) return failure;
        return { success: true, data: result, httpStatus: 200, provider: 'CBE' };
      } else if (trimmedSuffix.length === 5) {
        const result = await verifyAbyssinia(trimmedRef, trimmedSuffix);
        const failure = toFailedProviderResult('ABYSSINIA', result);
        if (failure) return failure;
        return { success: true, data: result, httpStatus: 200, provider: 'ABYSSINIA' };
      } else {
        return {
          success: false,
          error: 'Suffix must be exactly 8 digits (CBE) or 5 digits (Abyssinia).',
          httpStatus: 400,
        };
      }
    }

    // New CBE token / receipt URL
    if (isNewCBE) {
      if (suffix || phoneNumber) {
        return {
          success: false,
          error: 'New CBE receipt verification expects only the token or receipt URL.',
          httpStatus: 400,
          provider: 'CBE',
        };
      }
      const result = await verifyCBE(trimmedRef);
      const failure = toFailedProviderResult('CBE', result);
      if (failure) return failure;
      return { success: true, data: result, httpStatus: 200, provider: 'CBE' };
    }

    // CBE Birr & Telebirr: 10 alphanumeric chars
    if (len === 10) {
      if (!/^[A-Za-z0-9]{10}$/.test(trimmedRef)) {
        return {
          success: false,
          error: '10-character reference must be alphanumeric.',
          httpStatus: 400,
        };
      }
      if (suffix) {
        return {
          success: false,
          error: 'Suffix is not expected for 10-character transactions.',
          httpStatus: 400,
        };
      }

      if (phoneNumber) {
        const trimmedPhone = phoneNumber.trim();
        if (!trimmedPhone.startsWith('251') || trimmedPhone.length > 12 || trimmedPhone.length < 10) {
          return {
            success: false,
            error: 'Invalid phone number format. Must start with 251 and be 12 digits long.',
            httpStatus: 400,
            provider: 'CBE_BIRR',
          };
        }
        const result = await verifyCBEBirr(trimmedRef, trimmedPhone);
        const failure = toFailedProviderResult('CBE_BIRR', result);
        if (failure) return failure;
        return { success: true, data: result, httpStatus: 200, provider: 'CBE_BIRR' };
      }

      const result = await verifyTelebirr(trimmedRef);
      if (!result) {
        return {
          success: false,
          error: 'Receipt not found or could not be processed.',
          httpStatus: 404,
          provider: 'TELEBIRR',
        };
      }
      return { success: true, data: result, httpStatus: 200, provider: 'TELEBIRR' };
    }

    return {
      success: false,
      error: 'The provided reference does not match any recognised provider format.',
      httpStatus: 400,
    };
  } catch (err: any) {
    logger.error('💥 runSmartVerify failed:', err);
    if (err.name === 'TelebirrVerificationError') {
      return {
        success: false,
        error: err.message,
        details: err.details,
        httpStatus: 502,
        provider: 'TELEBIRR',
      };
    }
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Unknown error during verification.',
      httpStatus: 500,
    };
  }
}
