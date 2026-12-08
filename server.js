require("dotenv").config();
const express = require("express"), Database = require("better-sqlite3"), bcrypt = require("bcryptjs"),
  jwt = require("jsonwebtoken"), crypto = require("crypto");
const { JWT_SECRET, FLW_SECRET_KEY, FLW_SECRET_HASH, PORT = 3000 } = process.env;
const BASE_URL = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || "http://localhost:3000").replace(/\/$/, "");
if (!JWT_SECRET) throw new Error("JWT_SECRET manquant dans .env");

const DAY = 864e5, XAF = 600;
const fs = require("fs"), path = require("path");
const FAL_KEY = process.env.FAL_KEY, FAL_MODEL = process.env.FAL_MODEL, FAL_USD = Number(process.env.FAL_USD_PER_SEC || 0.1);
const OVERHEAD = Number(process.env.OVERHEAD_USD || 0.05), FREE = Number(process.env.FREE_CREDITS || 0);
const MEDIA = path.resolve(process.env.MEDIA_DIR || "media"); fs.mkdirSync(MEDIA, { recursive: true });
const nodemailer = require("nodemailer");
const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || "backups"), BACKUP_KEEP = Number(process.env.BACKUP_KEEP || 7), MEDIA_DAYS = Number(process.env.MEDIA_DAYS || 30);
fs.mkdirSync(BACKUP_DIR, { recursive: true });
const { SMTP_HOST, SMTP_PORT = 587, SMTP_USER, SMTP_PASS, MAIL_FROM = "ClipPilot <no-reply@example.com>" } = process.env;
const mailer = SMTP_HOST ? nodemailer.createTransport({ host: SMTP_HOST, port: Number(SMTP_PORT), secure: Number(SMTP_PORT) === 465, auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined }) : null;
const REQUIRE_VERIFIED = process.env.REQUIRE_VERIFIED ? process.env.REQUIRE_VERIFIED === "1" : !!mailer;
async function sendMail(to, subject, text) {
  if (!mailer) return console.log(`\n[E-MAIL non configuré] à ${to} : ${subject}\n${text}\n`);
  await mailer.sendMail({ from: MAIL_FROM, to, subject, text });
}
// 100 crédits = 1 vidéo de 5 s. Le coût ne dépend plus du nombre de réseaux (une seule génération par vidéo).
const PLANS = [{ n: "Hobby", p: 19, c: 800 }, { n: "Creator", p: 49, c: 3000 }, { n: "Pro", p: 129, c: 8000 }];
const TOPICS = ["3 habitudes pour mieux dormir", "Comment économiser 100 000 FCFA par mois", "5 outils IA gratuits",
  "Les erreurs des débutants en business", "Recette rapide de poulet DG", "Réussir sa journée en 10 minutes"];
const pick = a => a[Math.floor(Math.random() * a.length)];
const SECS = [5, 8], creditsFor = secs => secs * 20;
const price = (plan, yearly) => yearly ? Math.round(PLANS[plan].p * 12 * 0.8) : PLANS[plan].p;

const db = new Database(process.env.DB_FILE || "clippilot.db");
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL,
  credits INTEGER DEFAULT 0, secs INTEGER DEFAULT 5, yt_refresh TEXT, verified INTEGER DEFAULT 0, accepted_at INTEGER, plan INTEGER, yearly INTEGER DEFAULT 0, end_at INTEGER DEFAULT 0, renew_at INTEGER DEFAULT 0,
  auto INTEGER DEFAULT 0, nets TEXT DEFAULT '[0,1,2]', every INTEGER DEFAULT 1, hhmm TEXT DEFAULT '21:00', next_at INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS videos(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, topic TEXT, nets TEXT, cost INTEGER,
  script TEXT, auto INTEGER DEFAULT 0, at INTEGER, secs INTEGER DEFAULT 5, status TEXT DEFAULT 'queued', file TEXT, err TEXT,
  req TEXT, status_url TEXT, resp_url TEXT, yt_id TEXT, yt_err TEXT);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, tx_ref TEXT UNIQUE, plan INTEGER,
  yearly INTEGER, usd INTEGER, xaf INTEGER, status TEXT DEFAULT 'pending', flw_id TEXT, at INTEGER);`);

db.exec("CREATE TABLE IF NOT EXISTS tokens(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, kind TEXT, hash TEXT UNIQUE, exp INTEGER)");
for (const a of ["ALTER TABLE users ADD COLUMN secs INTEGER DEFAULT 5", "ALTER TABLE videos ADD COLUMN secs INTEGER DEFAULT 5",
  "ALTER TABLE videos ADD COLUMN status TEXT DEFAULT 'ready'", "ALTER TABLE videos ADD COLUMN file TEXT", "ALTER TABLE videos ADD COLUMN err TEXT",
  "ALTER TABLE videos ADD COLUMN req TEXT", "ALTER TABLE videos ADD COLUMN status_url TEXT", "ALTER TABLE videos ADD COLUMN resp_url TEXT",
  "ALTER TABLE users ADD COLUMN yt_refresh TEXT", "ALTER TABLE videos ADD COLUMN yt_id TEXT", "ALTER TABLE videos ADD COLUMN yt_err TEXT",
  "ALTER TABLE users ADD COLUMN verified INTEGER DEFAULT 0", "ALTER TABLE users ADD COLUMN accepted_at INTEGER"]) { try { db.exec(a); } catch {} }
const NETS = ["Facebook", "Instagram", "YouTube", "TikTok", "X", "Threads"];
const q = (s, ...a) => db.prepare(s).run(...a);
const get = (s, ...a) => db.prepare(s).get(...a);
const sha = s => crypto.createHash("sha256").update(s).digest("hex");
function newToken(uid, kind, ttl) {
  const t = crypto.randomBytes(24).toString("hex");
  q("DELETE FROM tokens WHERE user_id=? AND kind=?", uid, kind);
  q("INSERT INTO tokens(user_id,kind,hash,exp) VALUES(?,?,?,?)", uid, kind, sha(t), Date.now() + ttl);
  return t;
}
function useToken(t, kind) {
  const r = get("SELECT * FROM tokens WHERE hash=? AND kind=? AND exp>?", sha(String(t || "")), kind, Date.now());
  if (r) q("DELETE FROM tokens WHERE id=?", r.id);
  return r;
}
async function sendVerify(u) {
  const t = newToken(u.id, "verify", 2 * DAY);
  await sendMail(u.email, "Confirmez votre adresse e-mail", `Bienvenue sur ClipPilot.\nConfirmez votre adresse : ${BASE_URL}/api/verify?token=${t}\nLe lien est valable 48 h.`);
}

function sync(id) {
  const u = get("SELECT * FROM users WHERE id=?", id), n = Date.now();
  if (u.plan !== null) {
    if (u.end_at <= n) q("UPDATE users SET plan=NULL, auto=0 WHERE id=?", id);
    else if (u.yearly && u.renew_at <= n) q("UPDATE users SET credits=?, renew_at=renew_at+? WHERE id=?", PLANS[u.plan].c, 30 * DAY, id);
  }
  return get("SELECT * FROM users WHERE id=?", id);
}
const pub = u => ({ email: u.email, credits: u.credits, plan: u.plan, yearly: !!u.yearly, end_at: u.end_at, auto: !!u.auto,
  nets: JSON.parse(u.nets), every: u.every, hhmm: u.hhmm, next_at: u.next_at, secs: u.secs, yt: !!u.yt_refresh, verified: !!u.verified, media_days: MEDIA_DAYS, cost: creditsFor(u.secs) });

function script(t) {
  const hook = pick([`Personne ne vous dit ça sur « ${t} »`, `« ${t} » : voici ce qui change tout`, `Arrêtez tout : « ${t} »`]);
  return `Accroche : ${hook}\n\n1. Le problème en une phrase.\n2. La solution simple, étape par étape.\n3. Un exemple concret à copier dès aujourd’hui.\n\nAppel à l’action : abonnez-vous pour la suite.\nHashtags : #astuces #viral`;
}
// ---------- Génération vidéo (fal.ai, API de file d'attente) ----------
const falHeaders = { Authorization: `Key ${FAL_KEY}`, "Content-Type": "application/json" };
const refund = db.transaction((id, msg) => {
  const v = get("SELECT * FROM videos WHERE id=?", id);
  if (!v || v.status === "failed" || v.status === "ready") return;
  q("UPDATE videos SET status='failed', err=? WHERE id=?", String(msg).slice(0, 200), id);
  q("UPDATE users SET credits=credits+? WHERE id=?", v.cost, v.user_id);
});
async function renderAndPublish(v) {
  const row = get("SELECT * FROM videos WHERE id=?", v.id);
  if (!FAL_KEY || !FAL_MODEL) return refund(v.id, "Génération non configurée");
  try {
    const extra = JSON.parse((process.env.FAL_PARAMS || "{}").replace(/\{secs\}/g, row.secs));
    const prompt = `Vertical 9:16 short social video, cinematic, dynamic camera, vivid colors, no text, no watermark. Subject: ${row.topic}`;
    const r = await fetch(`https://queue.fal.run/${FAL_MODEL}`, { method: "POST", headers: falHeaders, body: JSON.stringify({ prompt, ...extra }) });
    const j = await r.json();
    if (!r.ok || !j.request_id) throw new Error(JSON.stringify(j).slice(0, 150));
    q("UPDATE videos SET status='rendering', req=?, status_url=?, resp_url=? WHERE id=?", j.request_id, j.status_url, j.response_url, v.id);
  } catch (e) { console.error("fal submit", e.message); refund(v.id, "Échec de la soumission"); }
}
// ---------- YouTube (OAuth + envoi de Shorts) ----------
const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, YT_PRIVACY = "private" } = process.env;
const ytKey = crypto.createHash("sha256").update(JWT_SECRET).digest();
const enc = t => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", ytKey, iv), b = Buffer.concat([c.update(t, "utf8"), c.final()]); return Buffer.concat([iv, c.getAuthTag(), b]).toString("base64"); };
const dec = s => { const b = Buffer.from(s, "base64"), d = crypto.createDecipheriv("aes-256-gcm", ytKey, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"); };
const ytRedirect = `${BASE_URL}/api/youtube/callback`;
const google = async body => {
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID || "", client_secret: GOOGLE_CLIENT_SECRET || "", ...body }) });
  return { ok: r.ok, j: await r.json() };
};
async function publishYouTube(id) {
  const v = get("SELECT * FROM videos WHERE id=?", id);
  if (!v || v.status !== "ready" || v.yt_id) return;
  const u = get("SELECT * FROM users WHERE id=?", v.user_id);
  if (!u.yt_refresh) return;
  try {
    const t = await google({ grant_type: "refresh_token", refresh_token: dec(u.yt_refresh) });
    if (!t.ok) {
      if (t.j.error === "invalid_grant") q("UPDATE users SET yt_refresh=NULL WHERE id=?", u.id);
      throw new Error(t.j.error === "invalid_grant" ? "Reconnectez YouTube" : "Connexion Google refusée");
    }
    const buf = fs.readFileSync(path.join(MEDIA, v.file));
    const meta = { snippet: { title: v.topic.slice(0, 90) + " #Shorts", description: v.script.slice(0, 4000) + "\n#Shorts", categoryId: "22" },
      status: { privacyStatus: YT_PRIVACY, selfDeclaredMadeForKids: false } };
    const init = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", { method: "POST",
      headers: { Authorization: `Bearer ${t.j.access_token}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": "video/mp4", "X-Upload-Content-Length": String(buf.length) },
      body: JSON.stringify(meta) });
    const loc = init.headers.get("location");
    if (!init.ok || !loc) throw new Error(`YouTube a refusé la demande (${init.status})`);
    const up = await fetch(loc, { method: "PUT", headers: { "Content-Type": "video/mp4" }, body: buf });
    const j = await up.json();
    if (!up.ok || !j.id) throw new Error(`Échec de l’envoi YouTube (${up.status})`);
    q("UPDATE videos SET yt_id=?, yt_err=NULL WHERE id=?", j.id, id);
  } catch (e) { console.error("youtube", e.message); q("UPDATE videos SET yt_err=? WHERE id=?", e.message.slice(0, 120), id); }
}
async function autoPublish(id) {
  const v = get("SELECT * FROM videos WHERE id=?", id);
  if (v && JSON.parse(v.nets).includes("YouTube")) await publishYouTube(id);
}
let polling = false;
async function pollVideos() {
  if (polling || !FAL_KEY) return; polling = true;
  try {
    for (const v of db.prepare("SELECT * FROM videos WHERE status='rendering'").all()) {
      try {
        if (Date.now() - v.at > 25 * 60000) { refund(v.id, "Délai dépassé"); continue; }
        const s = await (await fetch(v.status_url, { headers: falHeaders })).json();
        if (s.status !== "COMPLETED") continue;
        const rr = await fetch(v.resp_url, { headers: falHeaders }), d = await rr.json();
        const url = rr.ok && ((d.video && d.video.url) || (d.data && d.data.video && d.data.video.url));
        if (!url) { refund(v.id, "Échec de génération"); continue; }
        const f = crypto.randomBytes(12).toString("hex") + ".mp4";
        fs.writeFileSync(path.join(MEDIA, f), Buffer.from(await (await fetch(url)).arrayBuffer()));
        q("UPDATE videos SET status='ready', file=? WHERE id=?", f, v.id);
        autoPublish(v.id).catch(console.error);
      } catch (e) { console.error("poll", v.id, e.message); }
    }
  } finally { polling = false; }
}

const makeVideo = db.transaction((u, topic, auto) => {
  const nets = JSON.parse(u.nets), cost = creditsFor(u.secs);
  if (!q("UPDATE users SET credits=credits-? WHERE id=? AND credits>=?", cost, u.id, cost).changes) return null;
  const t = topic || pick(TOPICS), at = Date.now();
  const r = q("INSERT INTO videos(user_id,topic,nets,cost,script,auto,at,secs) VALUES(?,?,?,?,?,?,?,?)",
    u.id, t, JSON.stringify(nets.map(i => NETS[i])), cost, script(t), auto ? 1 : 0, at, u.secs);
  return { id: r.lastInsertRowid };
});

function nextAt(hhmm) {
  const [h, m] = hhmm.split(":").map(Number), d = new Date();
  d.setHours(h, m, 0, 0); if (d <= Date.now()) d.setDate(d.getDate() + 1); return +d;
}
setInterval(() => {
  const n = Date.now();
  for (const r of db.prepare("SELECT id FROM users WHERE auto=1 AND next_at>0 AND next_at<=?").all(n)) {
    const u = sync(r.id);
    const v = u.auto && makeVideo(u, "", true);
    if (!v) { q("UPDATE users SET auto=0 WHERE id=?", u.id); continue; }
    renderAndPublish(v).catch(console.error);
    let nx = u.next_at; while (nx <= n) nx += u.every * DAY;
    q("UPDATE users SET next_at=? WHERE id=?", nx, u.id);
  }
}, 30000);

// ---------- Paiement (Flutterwave : cartes Visa + MTN/Orange Money) ----------
const flw = (path, opt = {}) => fetch("https://api.flutterwave.com/v3" + path, {
  ...opt, headers: { Authorization: `Bearer ${FLW_SECRET_KEY}`, "Content-Type": "application/json" } }).then(r => r.json());

const activate = db.transaction((txref, d) => {
  const p = get("SELECT * FROM payments WHERE tx_ref=?", txref);
  if (!p) return false;
  if (p.status === "paid") return true;
  if (d.currency !== "XAF" || Number(d.amount) < p.xaf) return false;
  const n = Date.now();
  q("UPDATE users SET plan=?, yearly=?, credits=?, end_at=?, renew_at=? WHERE id=?",
    p.plan, p.yearly, PLANS[p.plan].c, n + (p.yearly ? 365 : 30) * DAY, n + 30 * DAY, p.user_id);
  q("UPDATE payments SET status='paid', flw_id=? WHERE id=?", String(d.id), p.id);
  return true;
});
async function verify(id, txref) {
  const j = await flw(`/transactions/${encodeURIComponent(id)}/verify`);
  const d = j.data;
  if (j.status !== "success" || !d || d.status !== "successful" || d.tx_ref !== txref) return false;
  return activate(txref, d);
}

// ---------- API ----------
const app = express();
app.use(express.json({ limit: "20kb" }));
app.get(["/", "/index.html"], (req, res) =>
  res.type("html").send(fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8").replace(/__BASE__/g, BASE_URL)));
app.use(express.static("public"));
app.use("/media", express.static(MEDIA));
const hits = new Map();
const limit = (req, res, next) => {
  const k = req.ip, n = Date.now(), a = (hits.get(k) || []).filter(t => n - t < 60000);
  if (a.length >= 10) return res.status(429).json({ error: "Trop de tentatives, réessayez dans une minute." });
  a.push(n); hits.set(k, a); next();
};
const auth = (req, res, next) => {
  try { req.uid = jwt.verify((req.headers.authorization || "").slice(7), JWT_SECRET).id; next(); }
  catch { res.status(401).json({ error: "Session expirée" }); }
};
const token = id => jwt.sign({ id }, JWT_SECRET, { expiresIn: "30d" });
const verified = (req, res, next) => {
  if (REQUIRE_VERIFIED && !get("SELECT verified FROM users WHERE id=?", req.uid).verified)
    return res.status(403).json({ error: "Confirmez d’abord votre e-mail (lien envoyé à votre adresse)." });
  next();
};
const wrap = f => (req, res) => Promise.resolve(f(req, res)).catch(e => { console.error(e); res.status(500).json({ error: "Erreur serveur" }); });

app.post("/api/register", limit, wrap((req, res) => {
  const { email = "", password = "", accept } = req.body;
  if (accept !== true) return res.status(400).json({ error: "Vous devez accepter les conditions d’utilisation et la politique de confidentialité." });
  if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 8) return res.status(400).json({ error: "E-mail invalide ou mot de passe trop court (8 caractères min.)" });
  try {
    const r = q("INSERT INTO users(email,pass,credits,accepted_at) VALUES(?,?,?,?)", email.toLowerCase(), bcrypt.hashSync(password, 10), FREE, Date.now());
    sendVerify(get("SELECT * FROM users WHERE id=?", r.lastInsertRowid)).catch(console.error);
    res.json({ token: token(r.lastInsertRowid) });
  } catch { res.status(409).json({ error: "Cet e-mail est déjà utilisé" }); }
}));
app.post("/api/login", limit, wrap((req, res) => {
  const u = get("SELECT * FROM users WHERE email=?", String(req.body.email || "").toLowerCase());
  if (!u || !bcrypt.compareSync(String(req.body.password || ""), u.pass)) return res.status(401).json({ error: "Identifiants incorrects" });
  res.json({ token: token(u.id) });
}));
app.get("/api/verify", wrap((req, res) => {
  const t = useToken(req.query.token, "verify");
  if (t) q("UPDATE users SET verified=1 WHERE id=?", t.user_id);
  res.redirect(t ? "/?verified=1" : "/?verified=0");
}));
app.post("/api/resend-verification", auth, limit, wrap(async (req, res) => {
  const u = get("SELECT * FROM users WHERE id=?", req.uid);
  if (!u.verified) await sendVerify(u);
  res.json({ ok: true });
}));
app.post("/api/forgot", limit, wrap(async (req, res) => {
  const u = get("SELECT * FROM users WHERE email=?", String(req.body.email || "").toLowerCase());
  if (u) {
    const t = newToken(u.id, "reset", 3600e3);
    await sendMail(u.email, "Réinitialisation de votre mot de passe", `Pour choisir un nouveau mot de passe : ${BASE_URL}/?reset=${t}\nLe lien est valable 1 heure. Si vous n’avez rien demandé, ignorez ce message.`).catch(console.error);
  }
  res.json({ ok: true });
}));
app.post("/api/reset", limit, wrap((req, res) => {
  const password = String(req.body.password || "");
  if (password.length < 8) return res.status(400).json({ error: "Mot de passe trop court (8 caractères min.)" });
  const t = useToken(req.body.token, "reset");
  if (!t) return res.status(400).json({ error: "Lien invalide ou expiré" });
  q("UPDATE users SET pass=?, verified=1 WHERE id=?", bcrypt.hashSync(password, 10), t.user_id);
  res.json({ ok: true });
}));
app.delete("/api/account", auth, limit, wrap((req, res) => {
  const u = get("SELECT * FROM users WHERE id=?", req.uid);
  if (!bcrypt.compareSync(String(req.body.password || ""), u.pass)) return res.status(403).json({ error: "Mot de passe incorrect" });
  for (const v of db.prepare("SELECT file FROM videos WHERE user_id=? AND file IS NOT NULL").all(u.id)) fs.rmSync(path.join(MEDIA, v.file), { force: true });
  q("DELETE FROM videos WHERE user_id=?", u.id); q("DELETE FROM tokens WHERE user_id=?", u.id); q("DELETE FROM users WHERE id=?", u.id);
  res.json({ ok: true });
}));
app.get("/api/me", auth, wrap((req, res) => {
  const u = sync(req.uid);
  res.json({ user: pub(u), videos: db.prepare("SELECT id,topic,nets,cost,script,auto,at,secs,status,file,err,yt_id,yt_err FROM videos WHERE user_id=? ORDER BY id DESC LIMIT 50").all(u.id).map(v => ({ ...v, nets: JSON.parse(v.nets) })) });
}));
app.put("/api/settings", auth, wrap((req, res) => {
  const u = sync(req.uid), { auto, nets, every, hhmm, secs } = req.body;
  if (!Array.isArray(nets) || !nets.length || nets.some(i => !Number.isInteger(i) || i < 0 || i > 5)) return res.status(400).json({ error: "Réseaux invalides" });
  if (!SECS.includes(secs) || ![1, 2, 7].includes(every) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) return res.status(400).json({ error: "Fréquence ou heure invalide" });
  const set = [...new Set(nets)];
  if (auto && u.plan === null) return res.status(402).json({ error: "Le pilote automatique nécessite un abonnement actif." });
  q("UPDATE users SET auto=?, nets=?, every=?, hhmm=?, secs=?, next_at=? WHERE id=?", auto ? 1 : 0, JSON.stringify(set), every, hhmm, secs, auto ? nextAt(hhmm) : 0, u.id);
  res.json({ ok: true });
}));
app.post("/api/videos", auth, verified, wrap((req, res) => {
  const u = sync(req.uid), topic = String(req.body.topic || "").slice(0, 120).trim();
  const v = makeVideo(u, topic, false);
  if (!v) return res.status(402).json({ error: "Crédits insuffisants" });
  renderAndPublish(v).catch(console.error);
  res.json({ ok: true });
}));
app.post("/api/youtube/connect", auth, wrap((req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return res.status(503).json({ error: "YouTube n’est pas configuré sur le serveur" });
  const state = jwt.sign({ id: req.uid, k: "yt" }, JWT_SECRET, { expiresIn: "10m" });
  const p = new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, redirect_uri: ytRedirect, response_type: "code",
    scope: "https://www.googleapis.com/auth/youtube.upload", access_type: "offline", prompt: "consent", state });
  res.json({ link: "https://accounts.google.com/o/oauth2/v2/auth?" + p });
}));
app.get("/api/youtube/callback", wrap(async (req, res) => {
  try {
    const s = jwt.verify(String(req.query.state || ""), JWT_SECRET);
    if (s.k !== "yt" || !req.query.code) throw 0;
    const t = await google({ grant_type: "authorization_code", code: String(req.query.code), redirect_uri: ytRedirect });
    if (!t.ok || !t.j.refresh_token) throw 0;
    q("UPDATE users SET yt_refresh=? WHERE id=?", enc(t.j.refresh_token), s.id);
    res.redirect("/?yt=1");
  } catch { res.redirect("/?yt=0"); }
}));
app.delete("/api/youtube", auth, wrap((req, res) => { q("UPDATE users SET yt_refresh=NULL WHERE id=?", req.uid); res.json({ ok: true }); }));
app.post("/api/videos/:id/youtube", auth, wrap(async (req, res) => {
  const v = get("SELECT * FROM videos WHERE id=? AND user_id=?", Number(req.params.id), req.uid);
  if (!v || v.status !== "ready") return res.status(404).json({ error: "Vidéo introuvable ou pas prête" });
  if (!get("SELECT yt_refresh FROM users WHERE id=?", req.uid).yt_refresh) return res.status(400).json({ error: "Connectez d’abord YouTube" });
  await publishYouTube(v.id);
  const r = get("SELECT yt_id, yt_err FROM videos WHERE id=?", v.id);
  r.yt_id ? res.json({ ok: true }) : res.status(502).json({ error: r.yt_err || "Échec de la publication" });
}));
app.post("/api/pay", auth, verified, wrap(async (req, res) => {
  if (!FLW_SECRET_KEY) return res.status(503).json({ error: "Le paiement n’est pas encore configuré." });
  const plan = Number(req.body.plan), yearly = req.body.yearly ? 1 : 0;
  if (!PLANS[plan]) return res.status(400).json({ error: "Plan invalide" });
  const u = get("SELECT * FROM users WHERE id=?", req.uid), usd = price(plan, yearly), xaf = usd * XAF;
  const tx_ref = "CP-" + crypto.randomBytes(8).toString("hex");
  q("INSERT INTO payments(user_id,tx_ref,plan,yearly,usd,xaf,at) VALUES(?,?,?,?,?,?,?)", u.id, tx_ref, plan, yearly, usd, xaf, Date.now());
  const j = await flw("/payments", { method: "POST", body: JSON.stringify({
    tx_ref, amount: xaf, currency: "XAF", redirect_url: `${BASE_URL}/api/pay/callback`,
    payment_options: "card,mobilemoneyfranco", customer: { email: u.email },
    customizations: { title: "ClipPilot", description: `Plan ${PLANS[plan].n}${yearly ? " (annuel)" : ""}` } }) });
  if (j.status !== "success") { console.error(j); return res.status(502).json({ error: "Paiement indisponible pour le moment" }); }
  res.json({ link: j.data.link });
}));
app.get("/api/pay/callback", wrap(async (req, res) => {
  const { status, tx_ref, transaction_id } = req.query;
  const ok = status === "successful" && tx_ref && transaction_id && await verify(transaction_id, String(tx_ref));
  res.redirect(ok ? "/?paid=1" : "/?paid=0");
}));
app.post("/api/webhook/flutterwave", wrap(async (req, res) => {
  const h = String(req.headers["verif-hash"] || ""), s = String(FLW_SECRET_HASH || "");
  if (!s || h.length !== s.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(s))) return res.sendStatus(401);
  const d = req.body.data;
  if (d && d.id && d.tx_ref && d.status === "successful") await verify(d.id, d.tx_ref);
  res.sendStatus(200);
}));

async function backup() {
  const f = path.join(BACKUP_DIR, `clippilot-${new Date().toISOString().slice(0, 10)}.db`);
  await db.backup(f);
  const old = fs.readdirSync(BACKUP_DIR).filter(n => /^clippilot-.*\.db$/.test(n)).sort().slice(0, -BACKUP_KEEP);
  for (const n of old) fs.rmSync(path.join(BACKUP_DIR, n), { force: true });
}
function cleanup() {
  for (const v of db.prepare("SELECT id,file FROM videos WHERE file IS NOT NULL AND at<?").all(Date.now() - MEDIA_DAYS * DAY)) {
    fs.rmSync(path.join(MEDIA, v.file), { force: true }); q("UPDATE videos SET file=NULL WHERE id=?", v.id);
  }
  q("DELETE FROM tokens WHERE exp<?", Date.now());
}
const daily = () => { backup().catch(e => console.error("backup", e.message)); try { cleanup(); } catch (e) { console.error("cleanup", e.message); } };
setTimeout(daily, 30000); setInterval(daily, DAY);
setInterval(() => pollVideos().catch(console.error), 10000);
app.listen(PORT, () => {
  console.log(`ClipPilot sur ${BASE_URL}`);
  if (!FAL_KEY || !FAL_MODEL) console.warn("⚠ FAL_KEY / FAL_MODEL manquants : les vidéos seront remboursées.");
  const unit = (FAL_USD * 5 + OVERHEAD) / creditsFor(5);
  for (const p of PLANS) { const c = p.c * unit; console.log(`${p.n}: ${p.p} $/mois, coût max ≈ ${c.toFixed(2)} $, marge ≈ ${Math.round((1 - c / p.p) * 100)} % (${p.c / 100} vidéos de 5 s)`); }
});
