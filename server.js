const express = require('express');
const crypto = require('node:crypto');
const { open } = require('./db');

const FEE_RATE = 0.03;      // commission plateforme
const ADVANCE_RATE = 0.3;   // acompte carburant versé au chargement
const TRUCK_TYPES = ['plateau', 'benne', 'semi', 'frigo', 'citerne', 'conteneur', 'betail'];
const SPECIES = ['bovins', 'ovins', 'caprins', 'camelins'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// ---------- utilitaires ----------
const err = (status, msg) => Object.assign(new Error(msg), { status });
const str = (v, n, max = 120) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw err(400, `${n} invalide`);
  return v.trim();
};
const optStr = (v, n, max = 200) => (v == null || v === '' ? null : str(v, n, max));
const int = (v, n, min = 1, max = 1e12) => {
  if (!Number.isInteger(v) || v < min || v > max) throw err(400, `${n} invalide`);
  return v;
};
const optNum = (v, n) => {
  if (v == null) return null;
  if (typeof v !== 'number' || !(v > 0) || v > 1000) throw err(400, `${n} invalide`);
  return v;
};
const optDate = (v, n) => {
  if (v == null) return null;
  if (typeof v !== 'string' || !DATE.test(v) || isNaN(Date.parse(v))) throw err(400, `${n} invalide (AAAA-MM-JJ)`);
  return v;
};
const oneOf = (v, list, n) => {
  if (!list.includes(v)) throw err(400, `${n} invalide (${list.join(', ')})`);
  return v;
};
const pid = (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw err(404, 'Ressource introuvable');
  return n;
};
const like = (s) => '%' + String(s).slice(0, 80).replace(/[\\%_]/g, '\\$&') + '%';

// ---------- mots de passe et jetons ----------
const hashPw = (pw) => {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
};
const checkPw = (pw, stored) => {
  const [s, k] = stored.split(':');
  const x = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 32);
  return crypto.timingSafeEqual(x, Buffer.from(k, 'hex'));
};
const sign = (payload, secret) => {
  const d = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return d + '.' + crypto.createHmac('sha256', secret).update(d).digest('base64url');
};
const verify = (token, secret) => {
  const [d, s] = String(token).split('.');
  if (!d || !s) return null;
  const e = crypto.createHmac('sha256', secret).update(d).digest('base64url');
  const a = Buffer.from(s), b = Buffer.from(e);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(d, 'base64url'));
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
};

// limiteur simple en mémoire (par IP) pour les routes d'authentification
const limiter = (max, windowMs) => {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now(), k = req.ip;
    const arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return next(err(429, 'Trop de tentatives, réessayez dans une minute'));
    arr.push(now); hits.set(k, arr); next();
  };
};

function createApp(pool, secret = process.env.SECRET, opts = {}) {
  if (!secret) throw new Error('SECRET manquant');
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // derrière le proxy de l'hébergeur : vraie IP du client

  // CORS : liste d'origines autorisées dans CORS_ORIGIN (séparées par des virgules), ou *
  const origins = (opts.corsOrigin ?? process.env.CORS_ORIGIN ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  app.use((q, r, n) => {
    const o = q.get('origin');
    if (o && (origins.includes('*') || origins.includes(o))) {
      r.set('Access-Control-Allow-Origin', origins.includes('*') ? '*' : o);
      r.set('Vary', 'Origin');
      r.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      r.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (q.method === 'OPTIONS') return r.sendStatus(204);
    n();
  });
  app.use(express.json({ limit: '20kb' }));

  const one = async (sql, p = [], c = pool) => (await c.query(sql, p)).rows[0];
  const all = async (sql, p = [], c = pool) => (await c.query(sql, p)).rows;
  const h = (fn) => (req, res, next) => fn(req, res).catch(next);
  const tx = async (fn) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { c.release(); }
  };
  const authenticate = async (req, role) => {
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    const p = m && verify(m[1], secret);
    if (!p) throw err(401, 'Authentification requise');
    const u = await one('SELECT id, role, company FROM users WHERE id = $1', [p.uid]);
    if (!u) throw err(401, 'Compte introuvable');
    if (role && u.role !== role) {
      throw err(403, 'Action réservée au profil ' + (role === 'shipper' ? 'expéditeur' : 'transporteur'));
    }
    req.user = u;
  };
  // gestionnaire protégé : authentification (et rôle), puis la logique de la route
  const secured = (role, fn) => [h(async (q, r) => { await authenticate(q, role); await fn(q, r); })];

  const reputation = (id) =>
    one(`SELECT ROUND(AVG((s1+s2+s3)/3.0)::numeric, 1)::float AS average, COUNT(*)::int AS reviews
         FROM reviews WHERE subject_id = $1`, [id]);
  const tokenFor = (u) => sign({ uid: u.id, exp: Date.now() + 7 * 864e5 }, secret);

  const loadView = async (l) => ({
    id: l.id, origin: l.origin, destination: l.destination, corridor: l.corridor,
    truck_type: l.truck_type, goods: l.goods, weight_t: l.weight_t,
    species: l.species, head_count: l.head_count,
    price: l.price, price_per_head: l.head_count ? Math.round(l.price / l.head_count) : null,
    pickup_date: l.pickup_date, status: l.status,
    shipper: { id: l.shipper_id, company: l.company, ...(await reputation(l.shipper_id)) },
  });
  const LOAD_SQL = 'SELECT l.*, u.company FROM loads l JOIN users u ON u.id = l.shipper_id';

  app.get('/health', h(async (q, r) => { await pool.query('SELECT 1'); r.json({ ok: true }); }));

  // ---------- comptes ----------
  const authLimit = opts.noLimit ? (q, r, n) => n() : limiter(20, 60000);
  app.post('/auth/register', authLimit, h(async (q, r) => {
    const b = q.body || {};
    const email = str(b.email, 'email', 200).toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) throw err(400, 'email invalide');
    const pw = str(b.password, 'mot de passe', 200);
    if (pw.length < 8) throw err(400, 'mot de passe trop court (8 caractères minimum)');
    const role = oneOf(b.role, ['shipper', 'carrier'], 'role');
    const company = str(b.company, 'entreprise');
    try {
      const u = await one('INSERT INTO users(email, pass, role, company) VALUES ($1,$2,$3,$4) RETURNING id, role, company',
        [email, hashPw(pw), role, company]);
      r.status(201).json({ user: u, token: tokenFor(u) });
    } catch (e) {
      if (e.code === '23505') throw err(409, 'Cet email est déjà utilisé');
      throw e;
    }
  }));

  app.post('/auth/login', authLimit, h(async (q, r) => {
    const b = q.body || {};
    const u = typeof b.email === 'string' ? await one('SELECT * FROM users WHERE email = $1', [b.email.toLowerCase()]) : null;
    if (!u || typeof b.password !== 'string' || !checkPw(b.password, u.pass)) {
      throw err(401, 'Email ou mot de passe incorrect');
    }
    r.json({ user: { id: u.id, role: u.role, company: u.company }, token: tokenFor(u) });
  }));

  app.get('/me', ...secured(null, async (q, r) => r.json({ ...q.user, ...(await reputation(q.user.id)) })));

  // ---------- charges ----------
  app.post('/loads', ...secured('shipper', async (q, r) => {
    const b = q.body || {};
    const type = oneOf(b.truck_type, TRUCK_TYPES, 'truck_type');
    let species = null, head = null;
    if (type === 'betail') {
      species = oneOf(b.species, SPECIES, 'species');
      head = int(b.head_count, 'head_count', 1, 2000);
    }
    const row = await one(`INSERT INTO loads(shipper_id, origin, destination, corridor, truck_type, goods,
        weight_t, species, head_count, price, pickup_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [q.user.id, str(b.origin, 'origin'), str(b.destination, 'destination'), optStr(b.corridor, 'corridor'),
        type, str(b.goods, 'goods', 200), optNum(b.weight_t, 'weight_t'), species, head,
        int(b.price, 'price'), optDate(b.pickup_date, 'pickup_date')]);
    r.status(201).json(await loadView(await one(LOAD_SQL + ' WHERE l.id = $1', [row.id])));
  }));

  app.get('/loads', ...secured(null, async (q, r) => {
    const where = ["l.status = 'open'"], a = [];
    const add = (cond, v) => { a.push(v); where.push(cond.replace('?', '$' + a.length)); };
    if (q.query.q) { a.push(like(q.query.q)); where.push(`(l.origin ILIKE $${a.length} OR l.destination ILIKE $${a.length})`); }
    if (q.query.corridor) add('l.corridor = ?', String(q.query.corridor));
    if (q.query.truck_type) add('l.truck_type = ?', String(q.query.truck_type));
    const limit = Math.min(Math.max(parseInt(q.query.limit) || 20, 1), 100);
    const offset = Math.max(parseInt(q.query.offset) || 0, 0);
    const rows = await all(`${LOAD_SQL} WHERE ${where.join(' AND ')} ORDER BY l.id DESC LIMIT $${a.length + 1} OFFSET $${a.length + 2}`,
      [...a, limit, offset]);
    r.json({ count: rows.length, loads: await Promise.all(rows.map(loadView)) });
  }));

  app.get('/loads/:id', ...secured(null, async (q, r) => {
    const l = await one(LOAD_SQL + ' WHERE l.id = $1', [pid(q.params.id)]);
    if (!l) throw err(404, 'Charge introuvable');
    r.json(await loadView(l));
  }));

  // ---------- camions et fret retour ----------
  app.post('/trucks', ...secured('carrier', async (q, r) => {
    const b = q.body || {};
    const t = await one(`INSERT INTO trucks(carrier_id, from_city, to_city, truck_type, capacity_t,
        available_from, return_trip, indicative_rate) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [q.user.id, str(b.from_city, 'from_city'), str(b.to_city, 'to_city'),
        oneOf(b.truck_type, TRUCK_TYPES, 'truck_type'), optNum(b.capacity_t, 'capacity_t'),
        optDate(b.available_from, 'available_from'), !!b.return_trip,
        b.indicative_rate == null ? null : int(b.indicative_rate, 'indicative_rate')]);
    r.status(201).json(t);
  }));

  app.get('/trucks', ...secured(null, async (q, r) => {
    const where = ['TRUE'], a = [];
    if (q.query.q) { a.push(like(q.query.q)); where.push(`(t.from_city ILIKE $${a.length} OR t.to_city ILIKE $${a.length})`); }
    if (q.query.truck_type) { a.push(String(q.query.truck_type)); where.push(`t.truck_type = $${a.length}`); }
    if (q.query.return_trip === 'true') where.push('t.return_trip');
    const rows = await all(`SELECT t.*, u.company FROM trucks t JOIN users u ON u.id = t.carrier_id
        WHERE ${where.join(' AND ')} ORDER BY t.id DESC LIMIT 100`, a);
    const trucks = await Promise.all(rows.map(async (t) => ({
      ...t, carrier: { id: t.carrier_id, company: t.company, ...(await reputation(t.carrier_id)) } })));
    r.json({ count: rows.length, trucks });
  }));

  // fret retour : charges ouvertes au départ de la ville de déchargement du camion
  app.get('/trucks/:id/matches', ...secured('carrier', async (q, r) => {
    const t = await one('SELECT * FROM trucks WHERE id = $1', [pid(q.params.id)]);
    if (!t) throw err(404, 'Camion introuvable');
    if (t.carrier_id !== q.user.id) throw err(403, 'Ce camion ne vous appartient pas');
    const rows = await all(`${LOAD_SQL} WHERE l.status = 'open' AND l.origin = $1 AND l.truck_type = $2
        ORDER BY l.id DESC LIMIT 50`, [t.to_city, t.truck_type]);
    r.json({ count: rows.length, loads: await Promise.all(rows.map(loadView)) });
  }));

  // ---------- offres ----------
  app.post('/loads/:id/offers', ...secured('carrier', async (q, r) => {
    const l = await one('SELECT * FROM loads WHERE id = $1', [pid(q.params.id)]);
    if (!l) throw err(404, 'Charge introuvable');
    if (l.status !== 'open') throw err(409, "Cette charge n'est plus disponible");
    const b = q.body || {};
    let truckId = null;
    if (b.truck_id != null) {
      truckId = int(b.truck_id, 'truck_id');
      const t = await one('SELECT carrier_id FROM trucks WHERE id = $1', [truckId]);
      if (!t || t.carrier_id !== q.user.id) throw err(400, 'truck_id invalide');
    }
    try {
      const o = await one(`INSERT INTO offers(load_id, carrier_id, truck_id, price, message)
          VALUES ($1,$2,$3,$4,$5) RETURNING *`, [l.id, q.user.id, truckId, int(b.price, 'price'), optStr(b.message, 'message')]);
      r.status(201).json(o);
    } catch (e) {
      if (e.code === '23505') throw err(409, 'Vous avez déjà fait une offre sur cette charge');
      throw e;
    }
  }));

  app.get('/loads/:id/offers', ...secured('shipper', async (q, r) => {
    const id = pid(q.params.id);
    const l = await one('SELECT shipper_id FROM loads WHERE id = $1', [id]);
    if (!l) throw err(404, 'Charge introuvable');
    if (l.shipper_id !== q.user.id) throw err(403, 'Cette charge ne vous appartient pas');
    const rows = await all(`SELECT o.*, u.company FROM offers o JOIN users u ON u.id = o.carrier_id
        WHERE o.load_id = $1 ORDER BY o.price ASC`, [id]);
    const offers = await Promise.all(rows.map(async (o) => ({
      ...o, carrier: { id: o.carrier_id, company: o.company, ...(await reputation(o.carrier_id)) } })));
    r.json({ offers });
  }));

  app.post('/offers/:id/accept', ...secured('shipper', async (q, r) => {
    const oid = pid(q.params.id);
    const sid = await tx(async (c) => {
      const o0 = await one('SELECT load_id FROM offers WHERE id = $1', [oid], c);
      if (!o0) throw err(404, 'Offre introuvable');
      // verrou sur la charge : deux acceptations simultanées ne peuvent pas aboutir toutes les deux
      const l = await one('SELECT * FROM loads WHERE id = $1 FOR UPDATE', [o0.load_id], c);
      if (l.shipper_id !== q.user.id) throw err(403, 'Cette charge ne vous appartient pas');
      const o = await one('SELECT * FROM offers WHERE id = $1', [oid], c);
      if (l.status !== 'open' || o.status !== 'pending') throw err(409, 'Offre ou charge non disponible');
      await c.query("UPDATE offers SET status = 'accepted' WHERE id = $1", [o.id]);
      await c.query("UPDATE offers SET status = 'rejected' WHERE load_id = $1 AND id <> $2", [l.id, o.id]);
      await c.query("UPDATE loads SET status = 'assigned' WHERE id = $1", [l.id]);
      return (await one(`INSERT INTO shipments(load_id, offer_id, shipper_id, carrier_id, amount, fee, advance)
          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [l.id, o.id, l.shipper_id, o.carrier_id, o.price,
        Math.round(o.price * FEE_RATE), Math.round(o.price * ADVANCE_RATE)], c)).id;
    });
    r.status(201).json(await shipmentView(sid));
  }));

  // ---------- envois et séquestre (simulé : aucun vrai paiement) ----------
  const shipmentView = async (id) => {
    const s = await one('SELECT * FROM shipments WHERE id = $1', [id]);
    s.ledger = await all('SELECT kind, amount, created_at FROM ledger WHERE shipment_id = $1 ORDER BY id', [id]);
    return s;
  };
  const ledger = async (c, id, kind, amount, escrowDelta) => {
    await c.query('INSERT INTO ledger(shipment_id, kind, amount) VALUES ($1,$2,$3)', [id, kind, amount]);
    await c.query('UPDATE shipments SET escrow = escrow + $1 WHERE id = $2', [escrowDelta, id]);
  };
  const checkParty = (q, s) => {
    if (!s) throw err(404, 'Envoi introuvable');
    if (q.user.id !== s.shipper_id && q.user.id !== s.carrier_id) throw err(403, 'Accès refusé');
  };
  // Chaque étape verrouille la ligne de l'envoi : deux clics simultanés ne paient pas deux fois.
  const step = (from, actor, to, fn) => async (q, r) => {
    const id = pid(q.params.id);
    await tx(async (c) => {
      const s = await one('SELECT * FROM shipments WHERE id = $1 FOR UPDATE', [id], c);
      checkParty(q, s);
      if (actor && q.user.id !== s[actor + '_id']) {
        throw err(403, "Seul l'" + (actor === 'shipper' ? 'expéditeur' : 'transporteur') + ' peut faire cette action');
      }
      if (!from.includes(s.status)) throw err(409, `Action impossible : l'envoi est à l'état « ${s.status} »`);
      await fn(c, s);
      await c.query('UPDATE shipments SET status = $1 WHERE id = $2', [to, s.id]);
    });
    r.json(await shipmentView(id));
  };

  app.get('/shipments/:id', ...secured(null, async (q, r) => {
    const id = pid(q.params.id);
    checkParty(q, await one('SELECT * FROM shipments WHERE id = $1', [id]));
    r.json(await shipmentView(id));
  }));
  app.post('/shipments/:id/pay', ...secured(null, step(['awaiting_payment'], 'shipper', 'funds_held',
    (c, s) => ledger(c, s.id, 'escrow_in', s.amount, s.amount))));
  app.post('/shipments/:id/confirm-loading', ...secured(null, step(['funds_held'], 'carrier', 'loaded',
    (c, s) => ledger(c, s.id, 'advance_to_carrier', s.advance, -s.advance))));
  app.post('/shipments/:id/confirm-delivery', ...secured(null, step(['loaded'], 'shipper', 'delivered', async (c, s) => {
    const balance = s.amount - s.fee - s.advance;
    await ledger(c, s.id, 'balance_to_carrier', balance, -balance);
    await ledger(c, s.id, 'platform_fee', s.fee, -s.fee);
  })));
  app.post('/shipments/:id/dispute', ...secured(null, step(['funds_held', 'loaded'], null, 'disputed',
    (c, s) => ledger(c, s.id, 'dispute_opened', 0, 0))));

  // ---------- avis dans les deux sens ----------
  // Expéditeur → transporteur : ponctualité, état de la marchandise, communication.
  // Transporteur → expéditeur : paiement, chargement prêt, communication.
  app.post('/shipments/:id/reviews', ...secured(null, async (q, r) => {
    const s = await one('SELECT * FROM shipments WHERE id = $1', [pid(q.params.id)]);
    checkParty(q, s);
    if (s.status !== 'delivered') throw err(409, "On ne peut noter qu'après une livraison confirmée");
    const b = q.body || {};
    if (!Array.isArray(b.scores) || b.scores.length !== 3) throw err(400, 'scores : 3 notes de 1 à 5 attendues');
    const sc = b.scores.map((v) => int(v, 'note', 1, 5));
    const subject = q.user.id === s.shipper_id ? s.carrier_id : s.shipper_id;
    try {
      await pool.query('INSERT INTO reviews(shipment_id, author_id, subject_id, s1, s2, s3, comment) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [s.id, q.user.id, subject, sc[0], sc[1], sc[2], optStr(b.comment, 'comment')]);
    } catch (e) {
      if (e.code === '23505') throw err(409, 'Vous avez déjà noté cette livraison');
      throw e;
    }
    r.status(201).json({ ok: true, subject_reputation: await reputation(subject) });
  }));

  app.get('/users/:id/reputation', ...secured(null, async (q, r) => {
    const id = pid(q.params.id);
    const u = await one('SELECT id, role, company FROM users WHERE id = $1', [id]);
    if (!u) throw err(404, 'Utilisateur introuvable');
    const items = await all(`SELECT v.s1, v.s2, v.s3, v.comment, v.created_at, a.company AS author
        FROM reviews v JOIN users a ON a.id = v.author_id WHERE v.subject_id = $1 ORDER BY v.id DESC LIMIT 50`, [id]);
    r.json({ user: u, ...(await reputation(id)), items });
  }));

  // ---------- erreurs ----------
  app.use((q, r, n) => n(err(404, 'Route introuvable')));
  app.use((e, q, r, n) => {
    const status = e.type === 'entity.parse.failed' ? 400 : e.status || 500;
    if (status === 500) console.error(e);
    r.status(status).json({ error: status === 500 ? 'Erreur interne' : status === 400 && !e.status ? 'JSON invalide' : e.message });
  });
  return app;
}

if (require.main === module) {
  (async () => {
    if (!process.env.SECRET) {
      console.error('SECRET manquant : définissez une longue phrase aléatoire (ex. openssl rand -hex 32).');
      process.exit(1);
    }
    const pool = await open();
    const port = process.env.PORT || 3000;
    const srv = createApp(pool).listen(port, '0.0.0.0', () => console.log(`Express loadlink API sur le port ${port}`));
    const stop = () => srv.close(() => pool.end().then(() => process.exit(0)));
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
  })().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { createApp };
