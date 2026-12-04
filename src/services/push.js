function base64urlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < arr.length; i++) {
    bin += String.fromCharCode(arr[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlDecode(str) {
  const padded = String(str).replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (String(str).length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function concatBytes(...arrays) {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function createVapidAuthHeader(endpoint, subject, publicKeyB64, privateKeyB64) {
  const origin = new URL(endpoint).origin;
  const pubBytes = base64urlDecode(publicKeyB64);
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error('Invalid VAPID_PUBLIC_KEY format.');
  }

  const x = base64urlEncode(pubBytes.slice(1, 33));
  const y = base64urlEncode(pubBytes.slice(33, 65));

  const signingKey = await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x, y, d: privateKeyB64 },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const now = Math.floor(Date.now() / 1000);
  const header = base64urlEncode(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = base64urlEncode(
    new TextEncoder().encode(
      JSON.stringify({
        aud: origin,
        exp: now + 12 * 3600,
        sub: subject || 'mailto:depalmshotelphc@gmail.com',
      })
    )
  );

  const signingInput = `${header}.${payload}`;
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingKey,
    new TextEncoder().encode(signingInput)
  );

  const jwt = `${signingInput}.${base64urlEncode(new Uint8Array(sig))}`;
  return `vapid t=${jwt}, k=${publicKeyB64}`;
}

async function encryptWebPushPayload(payloadObj, p256dhB64, authB64) {
  const uaPubBytes = base64urlDecode(p256dhB64);
  const authSecret = base64urlDecode(authB64);

  const uaPubKey = await crypto.subtle.importKey(
    'raw',
    uaPubBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const asKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const asPubBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));

  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPubKey },
      asKeyPair.privateKey,
      256
    )
  );

  const webPushInfo = concatBytes(
    new TextEncoder().encode('WebPush: info\0'),
    uaPubBytes,
    asPubBytes
  );

  const sharedKey = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveBits']);
  const ikmBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: webPushInfo },
      sharedKey,
      256
    )
  );

  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);

  const ikmKey = await crypto.subtle.importKey('raw', ikmBytes, 'HKDF', false, ['deriveBits']);
  const cekBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: new TextEncoder().encode('Content-Encoding: aes128gcm\0'),
      },
      ikmKey,
      128
    )
  );
  const nonceBytes = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: new TextEncoder().encode('Content-Encoding: nonce\0'),
      },
      ikmKey,
      96
    )
  );

  const cekKey = await crypto.subtle.importKey('raw', cekBytes, { name: 'AES-GCM' }, false, ['encrypt']);
  const plaintext = concatBytes(
    new TextEncoder().encode(JSON.stringify(payloadObj)),
    new Uint8Array([0x02])
  );

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceBytes }, cekKey, plaintext)
  );

  const header = new Uint8Array(16 + 4 + 1 + asPubBytes.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = asPubBytes.length;
  header.set(asPubBytes, 21);

  return concatBytes(header, ciphertext);
}

export async function sendFrontDeskPushAlert(db, env, alert) {
  if (!db) return { sent: 0, skipped: 'no_db' };

  const publicKey = (env?.VAPID_PUBLIC_KEY || '').trim();
  const privateKey = (env?.VAPID_PRIVATE_KEY || '').trim();
  if (!publicKey || !privateKey) {
    return { sent: 0, skipped: 'vapid_not_configured' };
  }

  const subsRes = await db
    .prepare('SELECT id, endpoint, p256dh, auth FROM dpb_push_subscriptions')
    .all();

  const subs = subsRes.results || [];
  if (subs.length === 0) {
    return { sent: 0, skipped: 'no_subscriptions' };
  }

  const payload = {
    title: alert.title || 'De Palms Front Desk Alert',
    body: alert.message || 'New reservation activity requires attention.',
    tag: alert.tag || `dpb-${alert.reservationId || Date.now()}`,
    url: alert.url || '/frontdesk/',
    playTone: true,
    urgency: 'high',
  };

  let sent = 0;
  let removed = 0;

  for (const sub of subs) {
    try {
      const authHeader = await createVapidAuthHeader(
        sub.endpoint,
        env.VAPID_SUBJECT || 'mailto:depalmshotelphc@gmail.com',
        publicKey,
        privateKey
      );
      const encryptedBody = await encryptWebPushPayload(payload, sub.p256dh, sub.auth);

      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: '86400',
          Urgency: 'high',
        },
        body: encryptedBody,
      });

      if (res.status === 404 || res.status === 410) {
        await db.prepare('DELETE FROM dpb_push_subscriptions WHERE id = ?').bind(sub.id).run();
        removed++;
      } else if (res.ok || res.status === 201 || res.status === 202) {
        sent++;
      } else {
        const text = await res.text().catch(() => '');
        console.warn('[WebPush] Delivery non-2xx:', res.status, text.slice(0, 150));
      }
    } catch (err) {
      console.warn('[WebPush] Error sending to subscription:', err.message);
    }
  }

  return { sent, removed, total: subs.length };
}
