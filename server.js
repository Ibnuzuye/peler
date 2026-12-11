require('dotenv').config();
const path = require('path');
const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const shopee = require('./lib/shopee-merchant');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 5000;
const IS_VERCEL = !!process.env.VERCEL;
const INVOICE_EXPIRE_MINUTES = Number(process.env.INVOICE_EXPIRE_MINUTES || 15);

function parseInitialSession() {
  if (!process.env.SHOPEE_SESSION_JSON) return null;
  try {
    return JSON.parse(process.env.SHOPEE_SESSION_JSON);
  } catch (_) {
    return null;
  }
}

const memStore = {
  session: parseInitialSession(),
  storeId: null,
  merchantId: null,
  staticQris: process.env.SHOPEE_STATIC_QRIS || '',
  invoices: new Map(),
};

function getEffectiveSession(req) {
  if (req && req.body && req.body.session && typeof req.body.session === 'object') {
    return req.body.session;
  }
  const headerSess = req && (req.headers['x-shopee-session'] || req.query.session);
  if (headerSess && typeof headerSess === 'string') {
    try {
      return JSON.parse(headerSess);
    } catch (_) {}
  }
  return memStore.session;
}

function getEffectiveStaticQris(req) {
  if (req && req.body && req.body.static_qris) return String(req.body.static_qris).trim();
  if (req && (req.headers['x-static-qris'] || req.query.static_qris)) {
    return String(req.headers['x-static-qris'] || req.query.static_qris).trim();
  }
  return (memStore.staticQris || process.env.SHOPEE_STATIC_QRIS || '').trim();
}

function allocateUniqueAmount(baseAmount) {
  const now = Date.now();
  const used = new Set();
  for (const inv of memStore.invoices.values()) {
    if (inv.status === 'PENDING' && inv.expiresAt > now) {
      used.add(Number(inv.payAmount));
    }
  }
  for (let code = 1; code <= 500; code++) {
    const candidate = baseAmount + code;
    if (!used.has(candidate)) {
      return { uniqueCode: code, payAmount: candidate };
    }
  }
  throw new Error('Slot kode unik penuh');
}

async function sendWebhook(invoice) {
  if (!invoice.callbackUrl) return;
  try {
    await axios.post(invoice.callbackUrl, {
      event: 'payment.paid',
      gatewayId: invoice.gatewayId,
      referenceId: invoice.referenceId,
      baseAmount: invoice.baseAmount,
      payAmount: invoice.payAmount,
      status: 'PAID',
      paidAt: invoice.paidAt,
      shopeeTxId: invoice.shopeeTxId,
    }, { timeout: 10000 });
  } catch (e) {
    console.error('[Webhook] gagal:', e.message);
  }
}

async function checkPaidForInvoice(invoice, session, storeId) {
  const now = Date.now();
  if (invoice.status === 'PENDING' && invoice.expiresAt <= now) {
    invoice.status = 'EXPIRED';
    return invoice;
  }
  if (invoice.status !== 'PENDING' || !session) return invoice;

  const txs = await shopee.listRecentTransactionsStrict(
    session,
    new Date(invoice.createdAt).getTime() - 60 * 1000,
    now,
    async (newSession) => {
      memStore.session = newSession;
    },
    storeId || memStore.storeId || session.storeId
  );

  for (const tx of txs) {
    const txAmount = Number(tx.amount || tx.totalAmount || 0);
    const txId = String(tx.id || tx.transactionId || tx.orderId || '');
    const txTime = new Date(tx.timestamp || tx.createdAt || now).getTime();
    if (!txAmount || !txId) continue;

    const alreadyUsed = Array.from(memStore.invoices.values()).some(
      item => item.shopeeTxId === txId && item.referenceId !== invoice.referenceId
    );
    if (alreadyUsed) continue;

    if (txAmount === Number(invoice.payAmount) && txTime >= new Date(invoice.createdAt).getTime() - 30000) {
      invoice.status = 'PAID';
      invoice.paidAt = new Date().toISOString();
      invoice.shopeeTxId = txId;
      await sendWebhook(invoice);
      break;
    }
  }
  return invoice;
}

// ================== API ENDPOINTS ==================
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    mode: 'no-database-no-secret-key',
    runtime: IS_VERCEL ? 'vercel-serverless' : 'node-server',
    moduleAvailable: shopee.available(),
    hasDeviceReport: shopee.hasDeviceReport(),
    connected: !!memStore.session,
    hasStaticQris: !!getEffectiveStaticQris(req),
  });
});

app.post('/api/config', (req, res) => {
  const { static_qris, session, merchantId, storeId } = req.body || {};
  if (typeof static_qris === 'string') memStore.staticQris = static_qris.trim();
  if (session && typeof session === 'object') {
    shopee.adoptSession(session);
    memStore.session = session;
    memStore.merchantId = session.merchantId || merchantId || memStore.merchantId;
    memStore.storeId = session.storeId || storeId || memStore.storeId;
  }
  if (merchantId) memStore.merchantId = String(merchantId);
  if (storeId) memStore.storeId = String(storeId);

  res.json({
    success: true,
    connected: !!memStore.session,
    merchantId: memStore.merchantId,
    storeId: memStore.storeId,
    hasStaticQris: !!memStore.staticQris,
  });
});

app.all('/admin/shopee/debug', async (req, res) => {
  const session = getEffectiveSession(req);
  const storeId = (req.body && req.body.store_id) || req.query.store_id || memStore.storeId || (session && session.storeId) || null;
  let feedSample = [];
  let feedError = null;

  if (session) {
    try {
      const txs = await shopee.listRecentTransactionsStrict(
        session,
        Date.now() - 24 * 60 * 60 * 1000,
        Date.now(),
        async (newSession) => { memStore.session = newSession; },
        storeId
      );
      feedSample = txs.slice(0, 10);
    } catch (e) {
      feedError = { code: e.code || 'ERROR', message: e.message };
    }
  }

  res.json({
    ok: true,
    moduleAvailable: shopee.available(),
    hasDeviceReport: shopee.hasDeviceReport(),
    connected: !!session,
    merchantId: memStore.merchantId || (session && session.merchantId) || null,
    storeId,
    hasStaticQris: !!getEffectiveStaticQris(req),
    tokenInfo: shopee.getTokenInfo(session),
    feedError,
    feedSample,
  });
});

app.post('/admin/shopee/request-otp', async (req, res) => {
  try {
    const { phone, password } = req.body || {};
    if (!phone) return res.status(400).json({ success: false, message: 'phone wajib diisi' });
    const data = await shopee.requestOtp(phone, password);
    res.json({ success: true, ...data });
  } catch (e) {
    res.status(400).json({ success: false, code: e.code, message: e.message });
  }
});

app.post('/admin/shopee/verify-otp', async (req, res) => {
  try {
    const { challenge, otp, merchantId, storeId } = req.body || {};
    const result = await shopee.verifyAndLogin({ challenge, otp, merchantId, storeId });
    if (result.needSelection) {
      return res.json({ success: true, needSelection: true, merchants: result.merchants, verification: result.verification });
    }
    shopee.adoptSession(result.session);
    memStore.session = result.session;
    memStore.merchantId = result.session.merchantId || merchantId || null;
    memStore.storeId = result.session.storeId || storeId || null;
    res.json({
      success: true,
      connected: true,
      session: result.session,
      merchantId: memStore.merchantId,
      storeId: memStore.storeId,
    });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
});

app.post('/admin/shopee/complete-login', async (req, res) => {
  try {
    const { verification, merchantId, storeId } = req.body || {};
    const result = await shopee.completeLogin({ verification, merchantId, storeId });
    shopee.adoptSession(result.session);
    memStore.session = result.session;
    memStore.merchantId = result.session.merchantId || merchantId || null;
    memStore.storeId = result.session.storeId || storeId || null;
    res.json({
      success: true,
      connected: true,
      session: result.session,
      merchantId: memStore.merchantId,
      storeId: memStore.storeId,
    });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
});

app.post('/api/v1/payment/create', async (req, res) => {
  try {
    const { reference_id, amount, callback_url, use_unique_code = true } = req.body || {};
    const baseAmount = Math.floor(Number(amount));
    if (!reference_id || !baseAmount || baseAmount < 100) {
      return res.status(400).json({ success: false, message: 'reference_id dan amount (>= 100) wajib valid' });
    }

    const key = String(reference_id);
    if (memStore.invoices.has(key)) {
      return res.json({ success: true, data: memStore.invoices.get(key) });
    }

    const { uniqueCode, payAmount } = use_unique_code
      ? allocateUniqueAmount(baseAmount)
      : { uniqueCode: 0, payAmount: baseAmount };

    const staticQris = getEffectiveStaticQris(req);
    const qrisString = staticQris ? shopee.buildDynamicQris(staticQris, payAmount) : '';
    const gatewayId = 'SPG-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    const now = Date.now();

    const invoice = {
      referenceId: key,
      gatewayId,
      baseAmount,
      uniqueCode,
      payAmount,
      qrisString,
      callbackUrl: callback_url || '',
      status: 'PENDING',
      paidAt: null,
      shopeeTxId: null,
      createdAt: new Date(now).toISOString(),
      expiresAt: now + INVOICE_EXPIRE_MINUTES * 60 * 1000,
      expiresAtIso: new Date(now + INVOICE_EXPIRE_MINUTES * 60 * 1000).toISOString(),
    };

    memStore.invoices.set(key, invoice);
    res.json({ success: true, data: invoice });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.get('/api/v1/payment/list', (req, res) => {
  const list = Array.from(memStore.invoices.values()).reverse();
  res.json({ success: true, data: list });
});

app.post('/api/v1/payment/check', async (req, res) => {
  try {
    const { reference_id, session, store_id, invoice_snapshot } = req.body || {};
    let invoice = memStore.invoices.get(String(reference_id || ''));
    if (!invoice && invoice_snapshot && invoice_snapshot.referenceId) {
      invoice = invoice_snapshot;
      memStore.invoices.set(String(invoice.referenceId), invoice);
    }
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });
    }
    const activeSession = session || memStore.session;
    const updated = await checkPaidForInvoice(invoice, activeSession, store_id);
    res.json({ success: true, data: updated, session: memStore.session || activeSession || null });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

app.get('/api/v1/payment/status/:referenceId', async (req, res) => {
  try {
    const invoice = memStore.invoices.get(String(req.params.referenceId));
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice tidak ditemukan' });
    }
    const session = getEffectiveSession(req);
    const updated = await checkPaidForInvoice(invoice, session, req.query.store_id);
    res.json({ success: true, data: updated });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Fallback ke index.html untuk route web
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

if (!IS_VERCEL) {
  app.listen(PORT, () => {
    console.log(`🚀 ShopeePay Web + API Gateway berjalan di http://localhost:${PORT}`);
  });
}

module.exports = app;
