const { Pool, types } = require('pg');

// Les BIGINT (identifiants, montants en FCFA) et les NUMERIC reviennent en nombres,
// les DATE restent des chaînes « AAAA-MM-JJ ».
types.setTypeParser(20, (v) => parseInt(v, 10));
types.setTypeParser(1700, (v) => parseFloat(v));
types.setTypeParser(1082, (v) => v);

// Tous les montants sont des entiers en FCFA (pas de décimales pour l'argent).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  pass TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('shipper','carrier')),
  company TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS loads (
  id BIGSERIAL PRIMARY KEY,
  shipper_id BIGINT NOT NULL REFERENCES users(id),
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  corridor TEXT,
  truck_type TEXT NOT NULL,
  goods TEXT NOT NULL,
  weight_t DOUBLE PRECISION,
  species TEXT,
  head_count INTEGER,
  price BIGINT NOT NULL CHECK (price > 0),
  pickup_date DATE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','assigned','cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_loads_route ON loads(status, origin, destination);

CREATE TABLE IF NOT EXISTS trucks (
  id BIGSERIAL PRIMARY KEY,
  carrier_id BIGINT NOT NULL REFERENCES users(id),
  from_city TEXT NOT NULL,
  to_city TEXT NOT NULL,
  truck_type TEXT NOT NULL,
  capacity_t DOUBLE PRECISION,
  available_from DATE,
  return_trip BOOLEAN NOT NULL DEFAULT FALSE,
  indicative_rate BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS offers (
  id BIGSERIAL PRIMARY KEY,
  load_id BIGINT NOT NULL REFERENCES loads(id),
  carrier_id BIGINT NOT NULL REFERENCES users(id),
  truck_id BIGINT REFERENCES trucks(id),
  price BIGINT NOT NULL CHECK (price > 0),
  message TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (load_id, carrier_id)
);

CREATE TABLE IF NOT EXISTS shipments (
  id BIGSERIAL PRIMARY KEY,
  load_id BIGINT UNIQUE NOT NULL REFERENCES loads(id),
  offer_id BIGINT NOT NULL REFERENCES offers(id),
  shipper_id BIGINT NOT NULL REFERENCES users(id),
  carrier_id BIGINT NOT NULL REFERENCES users(id),
  amount BIGINT NOT NULL,
  fee BIGINT NOT NULL,
  advance BIGINT NOT NULL,
  escrow BIGINT NOT NULL DEFAULT 0 CHECK (escrow >= 0),
  status TEXT NOT NULL DEFAULT 'awaiting_payment'
    CHECK (status IN ('awaiting_payment','funds_held','loaded','delivered','disputed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ledger (
  id BIGSERIAL PRIMARY KEY,
  shipment_id BIGINT NOT NULL REFERENCES shipments(id),
  kind TEXT NOT NULL,
  amount BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reviews (
  id BIGSERIAL PRIMARY KEY,
  shipment_id BIGINT NOT NULL REFERENCES shipments(id),
  author_id BIGINT NOT NULL REFERENCES users(id),
  subject_id BIGINT NOT NULL REFERENCES users(id),
  s1 SMALLINT NOT NULL CHECK (s1 BETWEEN 1 AND 5),
  s2 SMALLINT NOT NULL CHECK (s2 BETWEEN 1 AND 5),
  s3 SMALLINT NOT NULL CHECK (s3 BETWEEN 1 AND 5),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (shipment_id, author_id)
);
CREATE INDEX IF NOT EXISTS idx_reviews_subject ON reviews(subject_id);
`;

async function open(url = process.env.DATABASE_URL) {
  if (!url) throw new Error('DATABASE_URL manquante');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  const pool = new Pool({
    connectionString: url,
    max: 10,
    ssl: local || process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
  });
  await pool.query(SCHEMA);
  return pool;
}

module.exports = { open };
