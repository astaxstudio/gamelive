const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { WebcastPushConnection } = require('tiktok-live-connector');

const PORT = process.env.PORT || 3000, DB = path.join(__dirname, 'data.json');
// Yeni oyun eklemek: buraya bir satır + games/<kod>.html dosyası
const OYUNLAR = [
  { kod: 'boss', ad: 'Boss Savaşı', aciklama: 'Ortak canavara saldırın. Yorum, beğeni ve hediye hasar verir.' },
];

// Depolama: DATABASE_URL varsa Postgres (Render'da kalıcı), yoksa data.json (yerel deneme)
let depo;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  const havuz = new Pool({ connectionString: process.env.DATABASE_URL, ssl: /localhost|127\.0\.0\.1|\.internal/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false } });
  const hazir = havuz.query('CREATE TABLE IF NOT EXISTS kullanicilar (ad TEXT PRIMARY KEY, tuz TEXT, parola TEXT, anahtar TEXT UNIQUE)');
  const satir = r => r.rows[0] ? { ad: r.rows[0].ad, tuz: r.rows[0].tuz, parola: r.rows[0].parola, anahtar: r.rows[0].anahtar } : null;
  depo = {
    ad: async ad => { await hazir; return satir(await havuz.query('SELECT * FROM kullanicilar WHERE ad=$1', [ad])); },
    anahtar: async k => { await hazir; return satir(await havuz.query('SELECT * FROM kullanicilar WHERE anahtar=$1', [k])); },
    ekle: async (ad, u) => { await hazir; await havuz.query('INSERT INTO kullanicilar (ad,tuz,parola,anahtar) VALUES ($1,$2,$3,$4)', [ad, u.tuz, u.parola, u.anahtar]); },
  };
} else {
  let db = { users: {} };
  try { db = JSON.parse(fs.readFileSync(DB)); } catch (_) {}
  const t = ad => db.users[ad] ? { ad, ...db.users[ad] } : null;
  depo = {
    ad: async ad => t(ad),
    anahtar: async k => { const ad = Object.keys(db.users).find(a => db.users[a].anahtar === k); return ad ? t(ad) : null; },
    ekle: async (ad, u) => { db.users[ad] = u; fs.writeFileSync(DB, JSON.stringify(db)); },
  };
}
const ozet = (p, s) => crypto.scryptSync(p, s, 32).toString('hex');
const govde = req => new Promise(r => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e4) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(b)); } catch (_) { r({}); } }); });
const yanit = (res, kod, o) => { res.writeHead(kod, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
const dosya = (res, yol, tur = 'text/html; charset=utf-8') => fs.readFile(yol, (h, d) => { if (h) { res.writeHead(404); return res.end('Bulunamadı'); } res.writeHead(200, { 'content-type': tur }); res.end(d); });
const kullaniciAdi = s => String(s || '').replace(/^@/, '').trim().toLowerCase();

const sunucu = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/api/kayit') {
    const { tiktok, parola } = await govde(req), ad = kullaniciAdi(tiktok);
    if (!/^[a-z0-9._]{2,24}$/.test(ad)) return yanit(res, 400, { hata: 'TikTok kullanıcı adı geçersiz.' });
    if (String(parola || '').length < 8) return yanit(res, 400, { hata: 'Parola en az 8 karakter olmalı.' });
    if (await depo.ad(ad)) return yanit(res, 409, { hata: 'Bu kullanıcı adı kayıtlı. Giriş yap.' });
    const tuz = crypto.randomBytes(8).toString('hex'), anahtar = crypto.randomBytes(12).toString('hex');
    await depo.ekle(ad, { tuz, parola: ozet(parola, tuz), anahtar });
    return yanit(res, 200, { tiktok: ad, anahtar });
  }
  if (req.method === 'POST' && url.pathname === '/api/giris') {
    const { tiktok, parola } = await govde(req), u = await depo.ad(kullaniciAdi(tiktok));
    if (!u || ozet(String(parola || ''), u.tuz) !== u.parola) return yanit(res, 401, { hata: 'Kullanıcı adı ya da parola yanlış.' });
    return yanit(res, 200, { tiktok: kullaniciAdi(tiktok), anahtar: u.anahtar });
  }
  if (url.pathname === '/api/oyunlar') return yanit(res, 200, OYUNLAR);
  const m = url.pathname.match(/^\/o\/([a-z0-9-]+)$/);
  if (m && OYUNLAR.some(o => o.kod === m[1])) return dosya(res, path.join(__dirname, 'games', m[1] + '.html'));
  if (url.pathname === '/') return dosya(res, path.join(__dirname, 'public', 'index.html'));
  res.writeHead(404); res.end('Bulunamadı');
});

// ---- TikTok LIVE köprüsü: yayıncı başına tek bağlantı, birden çok oyun sayfası dinleyebilir
const yayinlar = new Map(); // anahtar -> { conn, istemciler:Set, zamanlayici }
const kisi = d => ({ id: String(d.userId || d.uniqueId), ad: d.nickname || d.uniqueId, foto: d.profilePictureUrl || '' });

function yayinAc(anahtar, tiktok) {
  const y = { istemciler: new Set(), conn: new WebcastPushConnection(tiktok), zamanlayici: null };
  const yay = o => { const s = JSON.stringify(o); for (const c of y.istemciler) if (c.readyState === 1) c.send(s); };
  const dene = () => y.conn.connect().then(() => yay({ t: 'durum', d: 'bagli' }))
    .catch(h => {
      const sebep = String((h && h.message) || h || '').slice(0, 90);
      console.error('[' + tiktok + '] TikTok bağlantı hatası:', h);
      yay({ t: 'durum', d: 'bekliyor', mesaj: '@' + tiktok + ' yayını bulunamadı: ' + sebep });
      y.yeniden = setTimeout(dene, 15000);
    });
  y.conn.on('chat', d => yay({ t: 'chat', u: kisi(d), m: d.comment }));
  y.conn.on('like', d => yay({ t: 'like', u: kisi(d), n: d.likeCount }));
  y.conn.on('follow', d => yay({ t: 'follow', u: kisi(d) }));
  y.conn.on('share', d => yay({ t: 'share', u: kisi(d) }));
  y.conn.on('gift', d => { if (d.giftType === 1 && !d.repeatEnd) return; yay({ t: 'gift', u: kisi(d), ad: d.giftName, elmas: d.diamondCount || 1, adet: d.repeatCount || 1 }); });
  y.conn.on('disconnected', () => { yay({ t: 'durum', d: 'bekliyor', mesaj: 'Bağlantı koptu, yeniden deneniyor…' }); y.yeniden = setTimeout(dene, 5000); });
  y.kapat = () => { clearTimeout(y.yeniden); try { y.conn.disconnect(); } catch (_) {} yayinlar.delete(anahtar); };
  dene(); yayinlar.set(anahtar, y); return y;
}

function demo(ws) {
  const adlar = ['Ali', 'Ada', 'Efe', 'Su', 'Kerem', 'Naz', 'Mert', 'Ela'], r = a => a[Math.floor(Math.random() * a.length)];
  ws.send(JSON.stringify({ t: 'durum', d: 'bagli' }));
  const z = setInterval(() => {
    const n = Math.floor(Math.random() * adlar.length), u = { id: 'd' + n, ad: adlar[n], foto: '' }, x = Math.random();
    ws.send(JSON.stringify(x < .6 ? { t: 'chat', u, m: 'saldır' } : x < .9 ? { t: 'like', u, n: 1 + Math.floor(Math.random() * 40) } : { t: 'gift', u, ad: 'Gül', elmas: 1 + Math.floor(Math.random() * 30), adet: 1 }));
  }, 500);
  ws.on('close', () => clearInterval(z));
}

const wss = new WebSocketServer({ server: sunucu, path: '/ws' });
wss.on('connection', async (ws, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  ws.on('message', () => {}); // oyun sayfasının ping'i: Render'ın ücretsiz planında sunucuyu uyanık tutar
  if (q.get('demo')) return demo(ws);
  const u = await depo.anahtar(String(q.get('k') || '')).catch(() => null), ad = u && u.ad;
  if (ws.readyState !== 1) return;
  if (!ad) { ws.send(JSON.stringify({ t: 'durum', d: 'hata', mesaj: 'Link geçersiz. Panelden linkini yeniden kopyala.' })); return ws.close(); }
  const y = yayinlar.get(q.get('k')) || yayinAc(q.get('k'), ad);
  clearTimeout(y.zamanlayici); y.istemciler.add(ws);
  ws.send(JSON.stringify({ t: 'durum', d: 'bekliyor', mesaj: '@' + ad + ' yayınına bağlanılıyor…' }));
  ws.on('close', () => { y.istemciler.delete(ws); if (!y.istemciler.size) y.zamanlayici = setTimeout(y.kapat, 30000); });
});

sunucu.listen(PORT, () => console.log('http://localhost:' + PORT));
