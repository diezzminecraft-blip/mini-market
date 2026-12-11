import { getStore } from '@netlify/blobs';
import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const otpDigest = (secret, email, code, expiresAt, purpose) =>
  createHmac('sha256', secret)
    .update(purpose === 'password-reset' ? `${purpose}:${email}:${code}:${expiresAt}` : `${email}:${code}:${expiresAt}`)
    .digest();

function firebaseAuth() {
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!serviceAccount) throw new Error('firebase_service_account_not_configured');
  let credential;
  try { credential = JSON.parse(serviceAccount); }
  catch { throw new Error('firebase_service_account_not_configured'); }
  const app = getApps().length
    ? getApps()[0]
    : initializeApp({ credential: cert(credential) });
  return getAuth(app);
}

async function rateLimit(store, key, limit, windowMs) {
  const now = Date.now();
  const current = await store.get(key, { type: 'json' });
  const state = current && now - current.startedAt < windowMs
    ? current
    : { startedAt: now, count: 0 };
  if (state.count >= limit) return false;
  state.count += 1;
  await store.setJSON(key, state);
  return true;
}

export default async request => {
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;
  const secret = process.env.OTP_SECRET;
  if (!apiKey || !from || !secret || secret.length < 32) {
    return json({ error: 'email_service_not_configured' }, 503);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'invalid_request' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_request' }, 400);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!emailPattern.test(email) || email.length > 254) return json({ error: 'invalid_request' }, 400);

  const store = getStore('registration-otp');
  const emailHash = hash(email);
  const purpose = body.action === 'reset-send' || body.action === 'reset-confirm'
    ? 'password-reset'
    : 'registration';
  const ratePrefix = purpose === 'password-reset' ? 'password-reset:' : '';
  const otpKey = purpose === 'password-reset' ? `otp:password-reset:${emailHash}` : `otp:${emailHash}`;
  if (body.action === 'send' || body.action === 'reset-send') {
    const ip = request.headers.get('x-nf-client-connection-ip') || 'unknown';
    const allowed = await rateLimit(store, `rate:${ratePrefix}email:${emailHash}`, 5, 60 * 60 * 1000)
      && await rateLimit(store, `rate:${ratePrefix}ip:${hash(ip)}`, 20, 60 * 60 * 1000);
    if (!allowed) return json({ error: 'rate_limited' }, 429);

    const rateKey = `send:${ratePrefix}${emailHash}`;
    const recentSend = await store.get(rateKey, { type: 'json' });
    if (recentSend && Date.now() - recentSend.sentAt < 60_000) {
      return json({ error: 'rate_limited' }, 429);
    }

    if (purpose === 'password-reset') {
      try {
        await firebaseAuth().getUserByEmail(email);
      } catch (error) {
        if (error.code === 'auth/user-not-found') return json({ sent: true });
        if (error.message === 'firebase_service_account_not_configured') {
          return json({ error: 'firebase_admin_not_configured' }, 503);
        }
        throw error;
      }
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const expiresAt = Date.now() + 10 * 60 * 1000;
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [email],
        subject: purpose === 'password-reset' ? 'Mini Market — parolni tiklash kodi' : 'Mini Market — tasdiqlash kodi',
        text: `${purpose === 'password-reset' ? 'Parolni tiklash' : "Ro'yxatdan o'tishni tasdiqlash"} kodi: ${code}. Kod 10 daqiqa amal qiladi.`,
        html: `<p>${purpose === 'password-reset' ? 'Parolni tiklash' : "Ro'yxatdan o'tishni tasdiqlash"} kodi:</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p><p>Kod 10 daqiqa amal qiladi. Agar bu so'rov sizdan bo'lmasa, xatni e'tiborsiz qoldiring.</p>`,
      }),
    });
    if (!response.ok) return json({ error: 'email_send_failed' }, 502);

    await store.setJSON(otpKey, {
      expiresAt,
      digest: otpDigest(secret, email, code, expiresAt, purpose).toString('hex'),
      attempts: 0,
    });
    await store.setJSON(rateKey, { sentAt: Date.now() });
    return json({ sent: true });
  }

  if (body.action === 'verify') {
    const code = typeof body.code === 'string' ? body.code : '';
    if (!/^\d{6}$/.test(code)) return json({ error: 'invalid_code' }, 400);
    const key = otpKey;
    const challenge = await store.get(key, { type: 'json' });
    if (!challenge || challenge.expiresAt <= Date.now()) {
      if (challenge) await store.delete(key);
      return json({ error: 'invalid_or_expired_code' }, 400);
    }

    challenge.attempts += 1;
    const submitted = otpDigest(secret, email, code, challenge.expiresAt, purpose);
    const expected = Buffer.from(challenge.digest, 'hex');
    const valid = expected.length === submitted.length && timingSafeEqual(expected, submitted);
    if (!valid) {
      if (challenge.attempts >= 5) await store.delete(key);
      else await store.setJSON(key, challenge);
      return json({ error: 'invalid_or_expired_code' }, 400);
    }

    await store.delete(key);
    return json({ verified: true });
  }

  if (body.action === 'reset-confirm') {
    const code = typeof body.code === 'string' ? body.code : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^\d{6}$/.test(code) || password.length < 6 || password.length > 128) {
      return json({ error: 'invalid_request' }, 400);
    }

    const key = otpKey;
    const challenge = await store.get(key, { type: 'json' });
    if (!challenge || challenge.expiresAt <= Date.now()) {
      if (challenge) await store.delete(key);
      return json({ error: 'invalid_or_expired_code' }, 400);
    }

    challenge.attempts += 1;
    const submitted = otpDigest(secret, email, code, challenge.expiresAt, purpose);
    const expected = Buffer.from(challenge.digest, 'hex');
    const valid = expected.length === submitted.length && timingSafeEqual(expected, submitted);
    if (!valid) {
      if (challenge.attempts >= 5) await store.delete(key);
      else await store.setJSON(key, challenge);
      return json({ error: 'invalid_or_expired_code' }, 400);
    }

    try {
      const auth = firebaseAuth();
      const account = await auth.getUserByEmail(email);
      await auth.updateUser(account.uid, { password });
    } catch (error) {
      if (error.message === 'firebase_service_account_not_configured') {
        return json({ error: 'firebase_admin_not_configured' }, 503);
      }
      if (error.code === 'auth/user-not-found') return json({ error: 'invalid_or_expired_code' }, 400);
      throw error;
    }

    await store.delete(key);
    return json({ reset: true });
  }

  return json({ error: 'invalid_request' }, 400);
};

export const config = { path: '/api/auth-otp' };
