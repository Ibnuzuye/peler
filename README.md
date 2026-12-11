# ShopeePay Web + API Gateway (HTML/CSS/JS + Vercel Ready, No-DB, No-Secret)

## Fitur Lengkap
- **Web Dashboard Modern (`public/index.html`, `public/style.css`, `public/app.js`):**
  - Generate QRIS dinamis dengan kode unik langsung tampil sebagai QR Code di layar.
  - Auto-polling status pembayaran tiap 10 detik.
  - Manajemen QRIS Statis, Session JSON Shopee, Login OTP, dan Debug Mutasi langsung dari browser (`localStorage` sinkron otomatis dengan backend serverless Vercel).
- **Tanpa Database & Tanpa Secret Key:** Tidak butuh MongoDB/SQLite maupun header API Key.
- **Siap Deploy ke Vercel:** Dilengkapi `vercel.json` dan `module.exports = app`.

## Cara Deploy ke Vercel
1. Ekstrak `shopeepay-api-gateway-web-vercel.zip` dan push ke GitHub.
2. Pastikan paket `merchantid` tersedia saat build di Vercel (misalnya taruh file `.tgz`-nya di repo dan arahkan di `package.json`).
3. Import repo ke Vercel lalu klik **Deploy**.
4. Buka URL Vercel kamu di browser untuk mengakses Web Dashboard dan API-nya.
