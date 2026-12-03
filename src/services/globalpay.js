const DEFAULT_BASE_URL = 'https://paygw.globalpay.com.ng/globalpay-paymentgateway/api';
const MOCK_WEBHOOK_KEY = 'MOCKGLOBALPAYKEY'; // 16-byte AES-128 key for mock simulation

function getBaseUrl(env) {
  return (env?.GLOBALPAY_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

export function getWebhookCryptoKey(env) {
  const raw = (env?.GLOBALPAY_API_KEY || '').trim();
  if (raw && (raw.length === 16 || raw.length === 24 || raw.length === 32)) {
    return raw;
  }
  if ((env?.GLOBALPAY_MODE || 'mock').toLowerCase() !== 'live') {
    return MOCK_WEBHOOK_KEY;
  }
  throw new Error('GLOBALPAY_API_KEY must be configured (16, 24, or 32 characters) for webhook decryption.');
}

async function importAesCbcKey(keyStr, usages) {
  const keyBytes = new TextEncoder().encode(keyStr);
  if (keyBytes.length !== 16 && keyBytes.length !== 24 && keyBytes.length !== 32) {
    throw new Error(`Invalid GlobalPay AES key byte length (${keyBytes.length}). Expected 16, 24, or 32 bytes.`);
  }
  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, usages);
}

export async function decryptGlobalPayWebhook(base64Request, keyStr) {
  if (!base64Request || typeof base64Request !== 'string') {
    throw new Error('Missing encrypted Request payload.');
  }

  const cleanB64 = base64Request.trim();
  const binStr = atob(cleanB64);
  const raw = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    raw[i] = binStr.charCodeAt(i);
  }

  if (raw.length <= 16) {
    throw new Error('Encrypted payload is too short.');
  }

  const iv = raw.slice(0, 16);
  const ciphertext = raw.slice(16);
  const cryptoKey = await importAesCbcKey(keyStr, ['decrypt']);

  const decryptedBuf = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv },
    cryptoKey,
    ciphertext
  );

  const jsonText = new TextDecoder().decode(decryptedBuf);
  return JSON.parse(jsonText);
}

export async function encryptGlobalPayWebhook(payloadObj, keyStr) {
  const iv = new Uint8Array(16);
  crypto.getRandomValues(iv);
  const cryptoKey = await importAesCbcKey(keyStr, ['encrypt']);
  const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));

  const encryptedBuf = await crypto.subtle.encrypt(
    { name: 'AES-CBC', iv },
    cryptoKey,
    plaintext
  );

  const cipherBytes = new Uint8Array(encryptedBuf);
  const combined = new Uint8Array(iv.length + cipherBytes.length);
  combined.set(iv, 0);
  combined.set(cipherBytes, iv.length);

  let bin = '';
  for (let i = 0; i < combined.length; i++) {
    bin += String.fromCharCode(combined[i]);
  }
  return btoa(bin);
}

export async function generateGlobalPayLink(env, {
  amount,
  merchantTransactionReference,
  redirectUrl,
  firstName,
  lastName,
  currency = 'NGN',
  phoneNumber,
  address = 'Port Harcourt, Nigeria',
  emailAddress,
  bookingReference,
}) {
  if (!env?.GLOBALPAY_API_KEY) {
    throw new Error('GLOBALPAY_API_KEY is not configured.');
  }

  const url = `${getBaseUrl(env)}/paymentgateway/generate-payment-link`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      apikey: env.GLOBALPAY_API_KEY,
      language: 'en',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount,
      merchantTransactionReference,
      redirectUrl,
      customer: {
        firstName,
        lastName,
        currency,
        phoneNumber,
        address,
        emailAddress,
        paymentFormCustomFields: bookingReference
          ? [{ name: 'bookingReference', value: bookingReference }]
          : [],
      },
    }),
  });

  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.isSuccessful || !payload?.data?.checkoutUrl) {
    const reason = payload?.error?.responseDescription || payload?.message || `HTTP ${res.status}`;
    throw new Error(`GlobalPay link generation failed: ${reason}`);
  }

  return payload.data;
}

export async function requeryByGlobalPayRef(env, globalpayTransRef) {
  if (!env?.GLOBALPAY_API_KEY) {
    throw new Error('GLOBALPAY_API_KEY is not configured.');
  }
  const url = `${getBaseUrl(env)}/paymentgateway/query-single-transaction/${encodeURIComponent(globalpayTransRef)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      apiKey: env.GLOBALPAY_API_KEY,
      'Content-Type': 'application/json',
    },
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload) {
    throw new Error(`GlobalPay requery failed (HTTP ${res.status}).`);
  }
  return payload;
}

export async function requeryByMerchantRef(env, merchantTransRef) {
  if (!env?.GLOBALPAY_API_KEY) {
    throw new Error('GLOBALPAY_API_KEY is not configured.');
  }
  const url = `${getBaseUrl(env)}/paymentgateway/query-single-transaction-by-merchant-reference/${encodeURIComponent(merchantTransRef)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      apiKey: env.GLOBALPAY_API_KEY,
      'Content-Type': 'application/json',
    },
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload) {
    throw new Error(`GlobalPay merchant requery failed (HTTP ${res.status}).`);
  }
  return payload;
}

export async function downloadReconciliation(env, startDateIso, endDateIso) {
  if (!env?.GLOBALPAY_API_KEY || !env?.GLOBALPAY_SECRET_KEY) {
    throw new Error('GLOBALPAY_API_KEY and GLOBALPAY_SECRET_KEY are required for reconciliation.');
  }
  const url = `${getBaseUrl(env)}/paymentgateway/download-transactions-for-reconciliation`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      apiKey: env.GLOBALPAY_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      startDate: startDateIso,
      endDate: endDateIso,
      secretKey: env.GLOBALPAY_SECRET_KEY,
    }),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.isSuccessful) {
    const reason = payload?.error?.responseDescription || `HTTP ${res.status}`;
    throw new Error(`GlobalPay reconciliation failed: ${reason}`);
  }
  return Array.isArray(payload.data) ? payload.data : [];
}
