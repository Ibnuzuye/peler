const LS_KEYS = {
  SESSION: 'lz_shopee_session',
  STATIC_QRIS: 'lz_shopee_static_qris',
  INVOICES: 'lz_shopee_invoices',
};

let activeInvoice = null;
let pollTimer = null;

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function getSavedSession() {
  try {
    const raw = localStorage.getItem(LS_KEYS.SESSION);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function getSavedStaticQris() {
  return localStorage.getItem(LS_KEYS.STATIC_QRIS) || '';
}

function getSavedInvoices() {
  try {
    const raw = localStorage.getItem(LS_KEYS.INVOICES);
    return raw ? JSON.parse(raw) : [];
  } catch (_) {
    return [];
  }
}

function saveInvoiceToLocal(inv) {
  const list = getSavedInvoices();
  const idx = list.findIndex(x => x.referenceId === inv.referenceId);
  if (idx >= 0) list[idx] = inv;
  else list.unshift(inv);
  localStorage.setItem(LS_KEYS.INVOICES, JSON.stringify(list.slice(0, 50)));
  renderInvoiceTable();
}

function formatRupiah(n) {
  return 'Rp ' + Number(n || 0).toLocaleString('id-ID');
}

// Tabs navigation
document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(btn.dataset.tab).classList.add('active');
  });
});

async function refreshHealth() {
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    const pillMod = document.getElementById('pillModule');
    const pillDev = document.getElementById('pillDevice');
    const pillConn = document.getElementById('pillConn');

    pillMod.textContent = 'Module: ' + (data.moduleAvailable ? 'OK' : 'Missing');
    pillMod.className = 'pill ' + (data.moduleAvailable ? 'pill-ok' : 'pill-warn');

    pillDev.textContent = 'Device: ' + (data.hasDeviceReport ? 'Ready' : 'None');
    pillDev.className = 'pill ' + (data.hasDeviceReport ? 'pill-ok' : 'pill-warn');

    const hasSession = data.connected || !!getSavedSession();
    pillConn.textContent = 'Session: ' + (hasSession ? 'Aktif' : 'Belum Login');
    pillConn.className = 'pill ' + (hasSession ? 'pill-ok' : 'pill-warn');
  } catch (_) {}
}

function renderActiveInvoice(inv) {
  activeInvoice = inv;
  document.getElementById('invoiceEmpty').classList.add('hidden');
  document.getElementById('invoiceBox').classList.remove('hidden');

  document.getElementById('viewRef').textContent = inv.referenceId;
  document.getElementById('viewPayAmount').textContent = formatRupiah(inv.payAmount);
  document.getElementById('viewTxId').textContent = inv.shopeeTxId || '-';

  const stEl = document.getElementById('viewStatus');
  stEl.textContent = inv.status;
  stEl.className = 'badge ' + (
    inv.status === 'PAID' ? 'badge-paid' :
    inv.status === 'EXPIRED' ? 'badge-expired' : 'badge-pending'
  );

  const qrContainer = document.getElementById('qrcode');
  qrContainer.innerHTML = '';
  if (inv.qrisString && typeof QRCode !== 'undefined') {
    new QRCode(qrContainer, {
      text: inv.qrisString,
      width: 210,
      height: 210,
      correctLevel: QRCode.CorrectLevel.M,
    });
  } else {
    qrContainer.innerHTML = '<div style="color:#111;font-size:12px;padding:12px;max-width:210px;">QRIS Statis belum diisi di tab Koneksi Shopee.</div>';
  }
}

function renderInvoiceTable() {
  const tbody = document.getElementById('invoiceTableBody');
  const list = getSavedInvoices();
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="center muted">Belum ada transaksi.</td></tr>';
    return;
  }
  tbody.innerHTML = list.map(inv => `
    <tr>
      <td><strong>${inv.referenceId}</strong></td>
      <td>${formatRupiah(inv.payAmount)}</td>
      <td><span class="badge ${inv.status === 'PAID' ? 'badge-paid' : inv.status === 'EXPIRED' ? 'badge-expired' : 'badge-pending'}">${inv.status}</span></td>
      <td>${inv.shopeeTxId || '-'}</td>
      <td><button type="button" class="btn btn-secondary btn-sm" onclick="selectInvoice('${inv.referenceId}')">Lihat</button></td>
    </tr>
  `).join('');
}

window.selectInvoice = function(refId) {
  const found = getSavedInvoices().find(x => x.referenceId === refId);
  if (found) renderActiveInvoice(found);
};

async function checkActiveInvoice(silent = false) {
  if (!activeInvoice) return;
  try {
    const res = await fetch('/api/v1/payment/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reference_id: activeInvoice.referenceId,
        session: getSavedSession(),
        invoice_snapshot: activeInvoice,
      }),
    });
    const json = await res.json();
    if (json.success && json.data) {
      if (json.session) {
        localStorage.setItem(LS_KEYS.SESSION, JSON.stringify(json.session));
      }
      saveInvoiceToLocal(json.data);
      renderActiveInvoice(json.data);
      if (!silent) showToast('Status: ' + json.data.status);
    } else if (!silent) {
      showToast(json.message || 'Gagal cek mutasi');
    }
  } catch (e) {
    if (!silent) showToast('Error: ' + e.message);
  }
}

document.getElementById('formCreateInvoice').addEventListener('submit', async (e) => {
  e.preventDefault();
  const reference_id = document.getElementById('refId').value.trim();
  const amount = Number(document.getElementById('amount').value);
  const callback_url = document.getElementById('callbackUrl').value.trim();
  const use_unique_code = document.getElementById('useUnique').checked;

  try {
    const res = await fetch('/api/v1/payment/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reference_id,
        amount,
        callback_url,
        use_unique_code,
        static_qris: getSavedStaticQris(),
      }),
    });
    const json = await res.json();
    if (!json.success) return showToast(json.message || 'Gagal membuat tagihan');
    saveInvoiceToLocal(json.data);
    renderActiveInvoice(json.data);
    showToast('Tagihan QRIS berhasil dibuat');
  } catch (err) {
    showToast('Error: ' + err.message);
  }
});

document.getElementById('btnCheckNow').addEventListener('click', () => checkActiveInvoice(false));

document.getElementById('btnCopyQris').addEventListener('click', async () => {
  if (!activeInvoice || !activeInvoice.qrisString) return showToast('String QRIS kosong');
  await navigator.clipboard.writeText(activeInvoice.qrisString);
  showToast('String QRIS disalin ke clipboard');
});

document.getElementById('btnClearLocal').addEventListener('click', () => {
  localStorage.removeItem(LS_KEYS.INVOICES);
  renderInvoiceTable();
  showToast('Riwayat lokal dibersihkan');
});

// Tab 2: Koneksi Shopee
document.getElementById('btnSaveConfig').addEventListener('click', async () => {
  const staticQris = document.getElementById('staticQrisInput').value.trim();
  const sessionText = document.getElementById('sessionJsonInput').value.trim();
  let parsedSession = null;

  if (sessionText) {
    try {
      parsedSession = JSON.parse(sessionText);
    } catch (_) {
      return showToast('Format Session JSON tidak valid');
    }
  }

  localStorage.setItem(LS_KEYS.STATIC_QRIS, staticQris);
  if (parsedSession) localStorage.setItem(LS_KEYS.SESSION, JSON.stringify(parsedSession));

  const res = await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ static_qris: staticQris, session: parsedSession }),
  });
  const json = await res.json();
  document.getElementById('debugOutput').textContent = JSON.stringify(json, null, 2);
  refreshHealth();
  showToast('Konfigurasi disimpan & disinkronkan');
});

document.getElementById('btnDebugShopee').addEventListener('click', async () => {
  const res = await fetch('/admin/shopee/debug', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session: getSavedSession(),
      static_qris: getSavedStaticQris(),
    }),
  });
  const json = await res.json();
  document.getElementById('debugOutput').textContent = JSON.stringify(json, null, 2);
  refreshHealth();
});

document.getElementById('btnRequestOtp').addEventListener('click', async () => {
  const phone = document.getElementById('phoneInput').value.trim();
  const res = await fetch('/admin/shopee/request-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone }),
  });
  const json = await res.json();
  document.getElementById('debugOutput').textContent = JSON.stringify(json, null, 2);
  if (json.success && json.challenge) {
    document.getElementById('challengeInput').value = typeof json.challenge === 'string'
      ? json.challenge
      : JSON.stringify(json.challenge);
    showToast('OTP terkirim, cek SMS/WA/Aplikasi Shopee');
  } else {
    showToast(json.message || 'Gagal kirim OTP');
  }
});

document.getElementById('btnVerifyOtp').addEventListener('click', async () => {
  let challenge = document.getElementById('challengeInput').value.trim();
  try { challenge = JSON.parse(challenge); } catch (_) {}
  const otp = document.getElementById('otpInput').value.trim();

  const res = await fetch('/admin/shopee/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challenge, otp }),
  });
  const json = await res.json();
  document.getElementById('debugOutput').textContent = JSON.stringify(json, null, 2);
  if (json.success && json.session) {
    localStorage.setItem(LS_KEYS.SESSION, JSON.stringify(json.session));
    document.getElementById('sessionJsonInput').value = JSON.stringify(json.session, null, 2);
    refreshHealth();
    showToast('Login berhasil! Sesi tersimpan');
  } else {
    showToast(json.message || 'Verifikasi gagal');
  }
});

// Init halaman
(function init() {
  document.getElementById('refId').value = 'INV-' + Date.now();
  document.getElementById('staticQrisInput').value = getSavedStaticQris();
  const sess = getSavedSession();
  if (sess) document.getElementById('sessionJsonInput').value = JSON.stringify(sess, null, 2);

  const origin = window.location.origin;
  document.getElementById('apiDocsBox').textContent =
`# 1. Buat Tagihan QRIS (Tanpa Secret Key)
curl -X POST ${origin}/api/v1/payment/create \
  -H "Content-Type: application/json" \
  -d '{
    "reference_id": "ORDER-1001",
    "amount": 15000,
    "static_qris": "000201010211...",
    "callback_url": "https://bot-kamu.com/webhook"
  }'

# 2. Cek Status & Mutasi Pembayaran
curl -X POST ${origin}/api/v1/payment/check \
  -H "Content-Type: application/json" \
  -d '{
    "reference_id": "ORDER-1001",
    "session": { ... }
  }'`;

  renderInvoiceTable();
  refreshHealth();

  pollTimer = setInterval(() => {
    if (activeInvoice && activeInvoice.status === 'PENDING') {
      checkActiveInvoice(true);
    }
  }, 10000);
})();
