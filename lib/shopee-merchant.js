/**
 * ShopeePay Merchant (klien TIDAK RESMI) memakai library `merchantid`.
 */
let merchantid = null;
try { merchantid = require('merchantid'); } catch (e) { merchantid = null; }

function resolveDeviceReport() {
  if (process.env.SHOPEE_DEVICE_REPORT) return process.env.SHOPEE_DEVICE_REPORT;
  if (process.env.SHOPEE_USE_SHARED_DEVICE_BLOB === '1' && merchantid && typeof merchantid.SHOPEE_DEVICE_RISK_BLOB === 'string') {
    return merchantid.SHOPEE_DEVICE_RISK_BLOB;
  }
  return undefined;
}
const deviceReport = resolveDeviceReport();

if (merchantid && merchantid.ShopeeAuthClient && merchantid.ShopeeAuthClient.prototype &&
    typeof merchantid.ShopeeAuthClient.prototype.authenticateByPassword === 'function') {
  const originalAuthenticateByPassword = merchantid.ShopeeAuthClient.prototype.authenticateByPassword;
  merchantid.ShopeeAuthClient.prototype.authenticateByPassword = function (phone, password, riskToken) {
    if (!password) return false;
    return originalAuthenticateByPassword.call(this, phone, password, riskToken);
  };
}

function available() { return !!merchantid; }
function hasDeviceReport() { return !!deviceReport; }

function createProvider(session, opts) {
  if (!merchantid || !merchantid.ShopeeProvider) return null;
  const cfg = { session: session || undefined, deviceReport };
  if (opts && typeof opts.onSessionUpdated === 'function') cfg.onSessionUpdated = opts.onSessionUpdated;
  return new merchantid.ShopeeProvider(cfg);
}

async function requestOtp(phone, password) {
  const p = createProvider();
  if (!p) throw new Error('Modul merchantid tidak tersedia (jalankan npm install)');
  try {
    const challenge = await p.requestOtp(phone, { deviceReport, password: password || undefined });
    return { challenge };
  } catch (e) {
    const details = e.details || (e.cause && e.cause.details) || null;
    console.error('[Shopee requestOtp] code=', e.code || e.name || '', '| msg=', e.message,
      '| details=', details ? JSON.stringify(details).slice(0, 500) : null);
    const err = new Error(e.message + (details ? ' | ' + JSON.stringify(details).slice(0, 300) : ''));
    err.code = e.code;
    throw err;
  }
}

async function ensureStore(session) {
  if (!session || session.storeId) return session;
  try {
    let latest = null;
    const p = createProvider(session, { onSessionUpdated: (s) => { latest = s; } });
    if (!p || typeof p.listStores !== 'function' || typeof p.selectStore !== 'function') return session;
    const stores = await p.listStores();
    if (!Array.isArray(stores) || !stores.length) return session;
    const chosen = stores.find(s => s && s.isActive !== false) || stores[0];
    const updated = await p.selectStore(chosen.id);
    return updated || latest || session;
  } catch (e) {
    console.error('[Shopee] gagal memilih store otomatis:', e.message);
    return session;
  }
}

async function verifyAndLogin({ challenge, otp, merchantId, storeId }) {
  const p = createProvider();
  if (!p) throw new Error('Modul merchantid tidak tersedia (jalankan npm install)');
  const session = await p.loginWithOtp({ challenge, otp, merchantId, storeId });
  if (session && session.status === 'merchant-selection-required') {
    return { needSelection: true, merchants: session.merchants || [], verification: session.verification };
  }
  return { needSelection: false, session: await ensureStore(session) };
}

async function completeLogin({ verification, merchantId, storeId }) {
  const p = createProvider();
  if (!p) throw new Error('Modul merchantid tidak tersedia (jalankan npm install)');
  const session = await p.completeLogin({ verification, merchantId, storeId });
  return { session: await ensureStore(session) };
}

const REFRESH_SKEW_MS = 2 * 60 * 1000;
const TRANSIENT_BACKOFF_MS = 60 * 1000;
const EXPIRY_KEYS = ['accessTokenExpiresAt', 'accessTokenExpiry', 'accessTokenExpireAt', 'tokenExpiresAt',
  'expiresAt', 'expiredAt', 'expires_at', 'expireTime', 'exp'];
const TOKEN_KEYS = ['accessToken', 'access_token', 'token', 'authToken', 'jwt'];

let latestSession = null;
let refreshInFlight = null;
let reloginRequired = false;
let blockedUntil = 0;
let lastRefreshAt = 0;

function toMs(v) {
  if (v === undefined || v === null || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const str = String(v).trim();
  if (/^\d{10,13}$/.test(str)) return str.length <= 10 ? Number(str) * 1000 : Number(str);
  const ms = Date.parse(str);
  return isNaN(ms) ? null : ms;
}

function jwtExpMs(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return null;
    const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return json && json.exp ? Number(json.exp) * 1000 : null;
  } catch (e) { return null; }
}

function getSessionExpiry(session) {
  if (!session || typeof session !== 'object') return null;
  const holders = [session, session.tokens, session.auth, session.credentials].filter(o => o && typeof o === 'object');
  for (const h of holders) {
    for (const k of EXPIRY_KEYS) {
      const ms = toMs(h[k]);
      if (ms) return ms;
    }
  }
  for (const h of holders) {
    for (const k of TOKEN_KEYS) {
      if (typeof h[k] === 'string') { const ms = jwtExpMs(h[k]); if (ms) return ms; }
    }
  }
  return null;
}

function isExpiringSoon(session) {
  const exp = getSessionExpiry(session);
  return exp !== null && exp - Date.now() < REFRESH_SKEW_MS;
}

function isAuthError(e) {
  return !!e && (e.code === 'AUTH_FAILED' || e.code === 'AUTH_REQUIRED' ||
    /\b401\b|unauthor|token.*(expired|invalid)|session.*(expired|invalid)|expired token/i.test(String(e.message || '')));
}

function isPermanentRefreshFailure(e) {
  return isAuthError(e) || /refresh.*(expired|invalid|revoked)|invalid.*refresh|\b403\b/i.test(String((e && e.message) || ''));
}

function reloginError(cause) {
  const e = new Error('Sesi ShopeePay berakhir dan tidak bisa diperbarui otomatis. Login OTP ulang di Admin > Pengaturan.' +
    (cause ? ' (' + cause + ')' : ''));
  e.code = 'RELOGIN_REQUIRED';
  return e;
}

function onRotated(session, onSessionUpdated) {
  if (!session) return;
  latestSession = session;
  if (typeof onSessionUpdated === 'function') {
    return Promise.resolve(onSessionUpdated(session)).catch(err =>
      console.error('[Shopee] gagal menyimpan sesi baru:', err.message));
  }
}

function adoptSession(session) {
  latestSession = session || null;
  reloginRequired = false;
  blockedUntil = 0;
}

function getTokenInfo(session) {
  const s = latestSession || session;
  const exp = getSessionExpiry(s);
  return {
    expiresAt: exp ? new Date(exp).toISOString() : null,
    expiresInSec: exp ? Math.round((exp - Date.now()) / 1000) : null,
    expiryKnown: exp !== null,
    lastRefreshAt: lastRefreshAt ? new Date(lastRefreshAt).toISOString() : null,
    reloginRequired,
  };
}

function refreshSessionSafe(baseSession, onSessionUpdated) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    let rotated = null;
    try {
      const p = createProvider(baseSession, { onSessionUpdated: (s) => { rotated = s; } });
      if (!p) throw new Error('Modul merchantid tidak tersedia (jalankan npm install)');
      if (typeof p.refreshSession !== 'function') {
        const e = new Error('Library merchantid ini tidak punya refreshSession.');
        e.code = 'NO_REFRESH';
        throw e;
      }
      const ret = await p.refreshSession();
      let fresh = rotated;
      if (!fresh && ret && typeof ret === 'object' && (ret.merchant || ret.storeId)) fresh = ret;
      if (!fresh && typeof p.getSession === 'function') fresh = p.getSession();
      if (!fresh) fresh = baseSession;
      await onRotated(fresh, onSessionUpdated);
      lastRefreshAt = Date.now();
      reloginRequired = false;
      blockedUntil = 0;
      console.log('[Shopee] token berhasil diperbarui otomatis');
      return fresh;
    } catch (e) {
      if (e.code === 'NO_REFRESH') throw e;
      if (isPermanentRefreshFailure(e)) {
        reloginRequired = true;
        console.error('[Shopee] refresh token ditolak, perlu login OTP ulang:', e.message);
        throw reloginError(e.message);
      }
      blockedUntil = Date.now() + TRANSIENT_BACKOFF_MS;
      console.error('[Shopee] refresh token gagal (sementara):', e.message);
      throw e;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function ensureFreshSession(dbSession, onSessionUpdated) {
  if (reloginRequired) throw reloginError();
  if (refreshInFlight) { try { await refreshInFlight; } catch (e) {} }
  if (reloginRequired) throw reloginError();
  let session = latestSession || dbSession;
  if (isExpiringSoon(session)) {
    if (Date.now() < blockedUntil) return session;
    session = await refreshSessionSafe(session, onSessionUpdated);
  }
  return session;
}

async function recoverScope(session, onSessionUpdated, storeIdHint) {
  let cur = await refreshSessionSafe(latestSession || session, onSessionUpdated);
  let p = createProvider(cur, { onSessionUpdated: (s) => { cur = s; return onRotated(s, onSessionUpdated); } });
  if (p && p.getPaymentScope()) return cur;
  if (p && typeof p.listStores === 'function' && typeof p.selectStore === 'function') {
    const stores = await p.listStores();
    if (Array.isArray(stores) && stores.length) {
      const want = String(storeIdHint || cur.storeId || '');
      const chosen = stores.find(x => x && String(x.id) === want) || stores.find(x => x && x.isActive !== false) || stores[0];
      const updated = await p.selectStore(chosen.id);
      if (updated && typeof updated === 'object') cur = updated;
      await onRotated(cur, onSessionUpdated);
      console.log('[Shopee] store dipilih ulang otomatis:', chosen.id);
    }
  }
  return cur;
}

async function listRecentTransactionsStrict(dbSession, sinceMs, untilMs, onSessionUpdated, storeIdHint) {
  if (!merchantid) throw new Error('Modul merchantid tidak tersedia (jalankan npm install)');

  const fetchWith = async (session) => {
    const p = createProvider(session, { onSessionUpdated: (s) => onRotated(s, onSessionUpdated) });
    if (!p) throw new Error('Modul merchantid tidak tersedia (jalankan npm install)');
    const scope = p.getPaymentScope();
    if (!scope) {
      const e = new Error('Scope pembayaran Shopee tidak ditemukan (store belum dipilih atau sesi tidak lengkap). Hubungkan ulang akun di Pengaturan.');
      e.code = 'NO_SCOPE';
      throw e;
    }
    const res = await p.getTransactionFeed().listRecent({
      scope,
      startTime: new Date(sinceMs),
      endTime: new Date(untilMs || Date.now()),
      pageSize: 30,
      maxPages: 3,
    });
    return (res && res.transactions) || [];
  };

  let session = await ensureFreshSession(dbSession, onSessionUpdated);
  try {
    return await fetchWith(session);
  } catch (e) {
    if (e.code === 'RELOGIN_REQUIRED') throw e;
    if (e.code === 'NO_SCOPE') {
      session = await recoverScope(session, onSessionUpdated, storeIdHint);
      try { return await fetchWith(session); }
      catch (e2) {
        if (e2.code === 'NO_SCOPE') e2.message += ' Sudah dicoba refresh token + pilih ulang store otomatis; login OTP ulang di Pengaturan.';
        throw e2;
      }
    }
    if (!isAuthError(e)) throw e;
    session = await refreshSessionSafe(latestSession || session, onSessionUpdated);
    return await fetchWith(session);
  }
}

async function forceRefresh(dbSession, onSessionUpdated) {
  if (!merchantid) throw new Error('Modul merchantid tidak tersedia (jalankan npm install)');
  reloginRequired = false; blockedUntil = 0;
  return refreshSessionSafe(latestSession || dbSession, onSessionUpdated);
}

async function keepAlive(dbSession, onSessionUpdated, storeIdHint) {
  if (!merchantid || !dbSession || !dbSession.merchant) return { skipped: true };
  const base = latestSession || dbSession;
  if (getSessionExpiry(base) !== null) {
    const s = await ensureFreshSession(dbSession, onSessionUpdated);
    return { refreshed: s !== base };
  }
  await listRecentTransactionsStrict(dbSession, Date.now() - 60 * 1000, Date.now(), onSessionUpdated, storeIdHint);
  return { pinged: true };
}

function buildDynamicQris(staticQris, amount) {
  if (!merchantid) throw new Error('Modul merchantid tidak tersedia (jalankan npm install)');
  if (typeof merchantid.staticToDynamicQris !== 'function') {
    throw new Error('Fitur QRIS dinamis tidak tersedia di versi merchantid ini.');
  }
  return merchantid.staticToDynamicQris(staticQris, amount);
}

module.exports = {
  adoptSession,
  ensureFreshSession,
  forceRefresh,
  keepAlive,
  getTokenInfo,
  getSessionExpiry,
  available,
  hasDeviceReport,
  createProvider,
  requestOtp,
  verifyAndLogin,
  completeLogin,
  ensureStore,
  listRecentTransactionsStrict,
  buildDynamicQris,
};
