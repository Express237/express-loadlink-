const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('./db');
const { createApp } = require('./server');

let server, base, db;
const T = {}; // jetons et identifiants
before(async () => {
  db = await open(process.env.TEST_DATABASE_URL || 'postgres://expressloadlink:expressloadlink@localhost/expressloadlink_test');
  await db.query('TRUNCATE users, loads, trucks, offers, shipments, ledger, reviews RESTART IDENTITY CASCADE');
  server = createApp(db, 'test-secret', { noLimit: true, corsOrigin: 'https://app.example.com' }).listen(0);
  base = `http://localhost:${server.address().port}`;
});
after(async () => { server.close(); await db.end(); });

const api = async (method, path, body, token) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const reg = async (email, role, company) => {
  const r = await api('POST', '/auth/register', { email, password: 'motdepasse1', role, company });
  assert.equal(r.status, 201);
  return r.body;
};

test('comptes : inscription, doublon, mot de passe faible, connexion', async () => {
  const s = await reg('sahel@ex.cm', 'shipper', 'Sahel Import');
  T.shipper = s.token; T.shipperId = s.user.id;
  const c = await reg('oubangui@ex.cm', 'carrier', 'Oubangui Cargo');
  T.carrier = c.token; T.carrierId = c.user.id;
  T.carrier2 = (await reg('tchad@ex.td', 'carrier', 'Tchad Trans')).token;
  T.shipper2 = (await reg('autre@ex.cm', 'shipper', 'Autre SARL')).token;

  assert.equal((await api('POST', '/auth/register', { email: 'sahel@ex.cm', password: 'motdepasse1', role: 'shipper', company: 'X' })).status, 409);
  assert.equal((await api('POST', '/auth/register', { email: 'a@b.cm', password: 'court', role: 'shipper', company: 'X' })).status, 400);
  assert.equal((await api('POST', '/auth/register', { email: 'a@b.cm', password: 'motdepasse1', role: 'admin', company: 'X' })).status, 400);
  const ok = await api('POST', '/auth/login', { email: 'SAHEL@ex.cm', password: 'motdepasse1' });
  assert.equal(ok.status, 200);
  assert.equal((await api('POST', '/auth/login', { email: 'sahel@ex.cm', password: 'mauvais-mdp' })).status, 401);
  assert.equal((await api('POST', '/auth/login', { email: 'inconnu@ex.cm', password: 'motdepasse1' })).status, 401);
  assert.ok(!JSON.stringify(ok.body).includes('scrypt') && !('pass' in ok.body.user), 'le hash ne doit jamais sortir');
  const stored = (await db.query('SELECT pass FROM users WHERE id = $1', [T.shipperId])).rows[0].pass;
  assert.ok(!stored.includes('motdepasse1'), 'mot de passe stocké en clair');
});

test('sécurité : accès sans jeton, jeton falsifié, JSON invalide', async () => {
  assert.equal((await api('GET', '/loads')).status, 401);
  assert.equal((await api('GET', '/loads', undefined, T.shipper + 'x')).status, 401);
  const [d, s] = T.shipper.split('.');
  const forged = Buffer.from(JSON.stringify({ uid: T.carrierId, exp: Date.now() + 1e9 })).toString('base64url') + '.' + s;
  assert.equal((await api('GET', '/me', undefined, forged)).status, 401);
  assert.equal((await api('POST', '/auth/login', '{pas du json')).status, 400);
  assert.equal((await api('GET', '/inconnu', undefined, T.shipper)).status, 404);
});

test('charges : création, rôles, validation, bétail, filtres', async () => {
  const load = { origin: 'Douala', destination: 'Bangui', corridor: 'Douala – Bangui', truck_type: 'semi', goods: 'Ciment, 30 t', weight_t: 30, price: 2400000, pickup_date: '2026-10-02' };
  assert.equal((await api('POST', '/loads', load, T.carrier)).status, 403);
  assert.equal((await api('POST', '/loads', load)).status, 401);
  assert.equal((await api('POST', '/loads', { ...load, price: -5 }, T.shipper)).status, 400);
  assert.equal((await api('POST', '/loads', { ...load, truck_type: 'avion' }, T.shipper)).status, 400);
  assert.equal((await api('POST', '/loads', { ...load, pickup_date: '02/10/2026' }, T.shipper)).status, 400);
  const r = await api('POST', '/loads', load, T.shipper);
  assert.equal(r.status, 201);
  T.loadId = r.body.id;

  const noHead = { ...load, truck_type: 'betail', goods: 'Bovins' };
  assert.equal((await api('POST', '/loads', noHead, T.shipper)).status, 400);
  const cattle = await api('POST', '/loads', { ...noHead, origin: "N'Djamena", destination: 'Douala', corridor: "Douala – N'Djamena", species: 'bovins', head_count: 35, price: 2300000 }, T.shipper);
  assert.equal(cattle.status, 201);
  assert.equal(cattle.body.price_per_head, 65714);

  const all = await api('GET', '/loads', undefined, T.carrier);
  assert.equal(all.body.count, 2);
  assert.equal((await api('GET', '/loads?truck_type=betail', undefined, T.carrier)).body.count, 1);
  assert.equal((await api('GET', '/loads?corridor=' + encodeURIComponent('Douala – Bangui'), undefined, T.carrier)).body.count, 1);
  assert.equal((await api('GET', '/loads?q=Bangui', undefined, T.carrier)).body.count, 1);
  const inj = await api('GET', '/loads?q=' + encodeURIComponent("' OR 1=1 --"), undefined, T.carrier);
  assert.equal(inj.status, 200); assert.equal(inj.body.count, 0);
  assert.ok(!JSON.stringify(all.body).includes('@'), "l'email ne doit pas être exposé");
});

test('camions : création et rôles', async () => {
  const t = { from_city: 'Bangui', to_city: 'Douala', truck_type: 'semi', capacity_t: 30, available_from: '2026-10-02', return_trip: true, indicative_rate: 2200000 };
  assert.equal((await api('POST', '/trucks', t, T.shipper)).status, 403);
  assert.equal((await api('POST', '/trucks', { ...t, capacity_t: -1 }, T.carrier)).status, 400);
  const r = await api('POST', '/trucks', t, T.carrier);
  assert.equal(r.status, 201);
  T.truckId = r.body.id;
});

test('fret retour : le camion déchargé à Douala voit les charges au départ de Douala', async () => {
  const t = await api('POST', '/trucks', { from_city: 'Bangui', to_city: 'Douala', truck_type: 'semi', return_trip: true }, T.carrier2);
  const m = await api('GET', `/trucks/${t.body.id}/matches`, undefined, T.carrier2);
  assert.equal(m.body.count, 1);
  assert.equal(m.body.loads[0].id, T.loadId);
  assert.equal((await api('GET', `/trucks/${t.body.id}/matches`, undefined, T.carrier)).status, 403, "le camion d'un autre transporteur");
  const list = await api('GET', '/trucks?return_trip=true', undefined, T.shipper);
  assert.ok(list.body.count >= 2);
});

test('offres : création, doublon, accès, acceptation', async () => {
  assert.equal((await api('POST', `/loads/${T.loadId}/offers`, { price: 2300000 }, T.shipper)).status, 403);
  assert.equal((await api('POST', `/loads/${T.loadId}/offers`, { price: 0 }, T.carrier)).status, 400);
  assert.equal((await api('POST', '/loads/9999/offers', { price: 1000 }, T.carrier)).status, 404);
  const o1 = await api('POST', `/loads/${T.loadId}/offers`, { price: 2400000, message: 'Disponible le 2' }, T.carrier);
  assert.equal(o1.status, 201); T.offer1 = o1.body.id;
  assert.equal((await api('POST', `/loads/${T.loadId}/offers`, { price: 2300000 }, T.carrier)).status, 409);
  const o2 = await api('POST', `/loads/${T.loadId}/offers`, { price: 2500000 }, T.carrier2);
  assert.equal(o2.status, 201); T.offer2 = o2.body.id;

  assert.equal((await api('GET', `/loads/${T.loadId}/offers`, undefined, T.shipper2)).status, 403);
  assert.equal((await api('GET', `/loads/${T.loadId}/offers`, undefined, T.carrier)).status, 403);
  const list = await api('GET', `/loads/${T.loadId}/offers`, undefined, T.shipper);
  assert.equal(list.body.offers.length, 2);
  assert.equal(list.body.offers[0].price, 2400000, 'triées par prix croissant');

  assert.equal((await api('POST', `/offers/${T.offer1}/accept`, undefined, T.shipper2)).status, 403);
  const acc = await api('POST', `/offers/${T.offer1}/accept`, undefined, T.shipper);
  assert.equal(acc.status, 201);
  assert.equal(acc.body.amount, 2400000);
  assert.equal(acc.body.fee, 72000);
  assert.equal(acc.body.advance, 720000);
  assert.equal(acc.body.status, 'awaiting_payment');
  T.ship = acc.body.id;
  assert.equal((await api('POST', `/offers/${T.offer2}/accept`, undefined, T.shipper)).status, 409, 'autre offre refusée');
  assert.equal((await api('POST', `/loads/${T.loadId}/offers`, { price: 1 }, T.carrier2)).status, 409, 'charge plus ouverte');
  assert.equal((await api('GET', '/loads?q=Bangui', undefined, T.carrier)).body.count, 0, 'charge attribuée retirée de la bourse');
});

test('séquestre : ordre des étapes et montants', async () => {
  const s = T.ship;
  assert.equal((await api('POST', `/shipments/${s}/confirm-loading`, undefined, T.carrier)).status, 409, 'chargement avant paiement');
  assert.equal((await api('POST', `/shipments/${s}/pay`, undefined, T.carrier)).status, 403, 'le transporteur ne paie pas');
  assert.equal((await api('POST', `/shipments/${s}/pay`, undefined, T.shipper2)).status, 403, 'étranger à la transaction');
  let r = await api('POST', `/shipments/${s}/pay`, undefined, T.shipper);
  assert.equal(r.body.status, 'funds_held'); assert.equal(r.body.escrow, 2400000);
  assert.equal((await api('POST', `/shipments/${s}/pay`, undefined, T.shipper)).status, 409, 'double paiement');
  assert.equal((await api('POST', `/shipments/${s}/confirm-delivery`, undefined, T.shipper)).status, 409, 'livraison avant chargement');
  assert.equal((await api('POST', `/shipments/${s}/confirm-loading`, undefined, T.shipper)).status, 403);
  r = await api('POST', `/shipments/${s}/confirm-loading`, undefined, T.carrier);
  assert.equal(r.body.status, 'loaded'); assert.equal(r.body.escrow, 1680000);

  // avis impossible avant la livraison
  assert.equal((await api('POST', `/shipments/${s}/reviews`, { scores: [5, 5, 5] }, T.shipper)).status, 409);

  assert.equal((await api('POST', `/shipments/${s}/confirm-delivery`, undefined, T.carrier)).status, 403, 'seul le destinataire confirme');
  r = await api('POST', `/shipments/${s}/confirm-delivery`, undefined, T.shipper);
  assert.equal(r.body.status, 'delivered'); assert.equal(r.body.escrow, 0);
  const k = Object.fromEntries(r.body.ledger.map((l) => [l.kind, l.amount]));
  assert.deepEqual(k, { escrow_in: 2400000, advance_to_carrier: 720000, balance_to_carrier: 1608000, platform_fee: 72000 });
  assert.equal(k.advance_to_carrier + k.balance_to_carrier + k.platform_fee, k.escrow_in, 'aucun FCFA créé ni perdu');
  assert.equal((await api('GET', `/shipments/${s}`, undefined, T.shipper2)).status, 403);
});

test('litige : les fonds restent bloqués', async () => {
  const l = await api('POST', '/loads', { origin: 'Kribi', destination: 'Yaoundé', truck_type: 'citerne', goods: 'Huile', price: 620000 }, T.shipper);
  const o = await api('POST', `/loads/${l.body.id}/offers`, { price: 620000 }, T.carrier);
  const sh = (await api('POST', `/offers/${o.body.id}/accept`, undefined, T.shipper)).body.id;
  await api('POST', `/shipments/${sh}/pay`, undefined, T.shipper);
  const d = await api('POST', `/shipments/${sh}/dispute`, undefined, T.carrier);
  assert.equal(d.body.status, 'disputed'); assert.equal(d.body.escrow, 620000);
  assert.equal((await api('POST', `/shipments/${sh}/confirm-loading`, undefined, T.carrier)).status, 409);
  assert.equal((await api('POST', `/shipments/${sh}/confirm-delivery`, undefined, T.shipper)).status, 409);
});

test('avis dans les deux sens, une fois par livraison, réservés aux participants', async () => {
  const s = T.ship;
  assert.equal((await api('POST', `/shipments/${s}/reviews`, { scores: [5, 5, 5] }, T.shipper2)).status, 403);
  assert.equal((await api('POST', `/shipments/${s}/reviews`, { scores: [5, 5] }, T.shipper)).status, 400);
  assert.equal((await api('POST', `/shipments/${s}/reviews`, { scores: [5, 6, 5] }, T.shipper)).status, 400);
  const a = await api('POST', `/shipments/${s}/reviews`, { scores: [5, 4, 3], comment: 'Livré à temps' }, T.shipper);
  assert.equal(a.status, 201); assert.equal(a.body.subject_reputation.average, 4);
  assert.equal((await api('POST', `/shipments/${s}/reviews`, { scores: [1, 1, 1] }, T.shipper)).status, 409, 'une seule note par livraison');
  const b = await api('POST', `/shipments/${s}/reviews`, { scores: [5, 5, 4], comment: 'Paiement rapide' }, T.carrier);
  assert.equal(b.status, 201); assert.equal(b.body.subject_reputation.average, 4.7);

  const rep = await api('GET', `/users/${T.carrierId}/reputation`, undefined, T.shipper2);
  assert.equal(rep.body.reviews, 1); assert.equal(rep.body.items[0].comment, 'Livré à temps');
  assert.equal(rep.body.items[0].author, 'Sahel Import');
  assert.ok(!JSON.stringify(rep.body).includes('@'));
  const lst = await api('GET', '/trucks', undefined, T.shipper);
  assert.equal(lst.body.trucks.find((t) => t.carrier_id === T.carrierId).carrier.average, 4);
});

test('concurrence : une seule acceptation et un seul paiement', async () => {
  const l = (await api('POST', '/loads', { origin: 'Libreville', destination: 'Douala', truck_type: 'benne', goods: 'Sable', price: 1100000 }, T.shipper)).body.id;
  const o1 = (await api('POST', `/loads/${l}/offers`, { price: 1100000 }, T.carrier)).body.id;
  const o2 = (await api('POST', `/loads/${l}/offers`, { price: 1000000 }, T.carrier2)).body.id;
  const acc = await Promise.all([o1, o2].map((o) => api('POST', `/offers/${o}/accept`, undefined, T.shipper)));
  assert.deepEqual(acc.map((x) => x.status).sort(), [201, 409]);
  const sh = acc.find((x) => x.status === 201).body.id;
  const pay = await Promise.all([1, 2, 3].map(() => api('POST', `/shipments/${sh}/pay`, undefined, T.shipper)));
  assert.deepEqual(pay.map((x) => x.status).sort(), [200, 409, 409]);
  const v = await api('GET', `/shipments/${sh}`, undefined, T.shipper);
  assert.equal(v.body.escrow, v.body.amount);
  assert.equal(v.body.ledger.filter((x) => x.kind === 'escrow_in').length, 1, 'un seul encaissement');
});

test('CORS, identifiants invalides et santé', async () => {
  const pre = await fetch(base + '/loads', { method: 'OPTIONS', headers: { origin: 'https://app.example.com' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://app.example.com');
  const bad = await fetch(base + '/loads', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
  assert.equal((await api('GET', '/loads/abc', undefined, T.shipper)).status, 404);
  assert.equal((await api('GET', '/loads/99999999999999999999', undefined, T.shipper)).status, 404);
  assert.equal((await api('GET', '/health')).status, 200);
});
