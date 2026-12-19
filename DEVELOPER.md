# Express loadlink : guide de reprise pour développeur

État au 18 décembre 2026. Ce dossier contient une API fonctionnelle (prototype avancé) et le prototype d'interface qui l'accompagne. Ce n'est pas un produit prêt pour de vrais utilisateurs : la liste de ce qui reste à faire est en bas de ce document.

## 1. Le produit en bref

Bourse de fret en ligne pour l'Afrique centrale, inspirée de Loadlink (Canada) : les expéditeurs publient des charges, les transporteurs publient des camions et font des offres, le paiement est bloqué en séquestre, et chaque partie note l'autre après la livraison. Particularités locales : fret retour, corridors transfrontaliers, documents par frontière, transport de bétail, paiement mobile money (à intégrer).

## 2. Contenu du dépôt

| Fichier | Rôle |
|---|---|
| `server.js` | Application Express : routes, règles métier, authentification |
| `db.js` | Schéma PostgreSQL (créé au démarrage) et connexion |
| `test.js` | 11 tests d'intégration (`node:test`) contre une vraie base PostgreSQL |
| `render.yaml` | Déploiement sur Render (service web + base) |
| `docker-compose.yml` | PostgreSQL local |
| `.env.example` | Variables d'environnement |
| `prototype/index.html` | Prototype d'interface (une page, données fictives en mémoire, non connecté à l'API) |
| `README.md` | Démarrage, routes, déploiement |

Pile : Node.js 20+, Express 4, PostgreSQL 16, pilote `pg`. Aucune autre dépendance.

## 3. Démarrer

```bash
docker compose up -d
npm ci
export DATABASE_URL=postgres://expressloadlink:expressloadlink@localhost:5432/expressloadlink
export SECRET=une-longue-phrase-aleatoire
npm start

# tests (la base indiquée est VIDÉE à chaque lancement)
docker compose exec db createdb -U expressloadlink expressloadlink_test
export TEST_DATABASE_URL=postgres://expressloadlink:expressloadlink@localhost:5432/expressloadlink_test
npm test
```

## 4. Architecture

- `createApp(pool, secret, opts)` construit l'application sans la démarrer : les tests l'appellent directement sur un port libre.
- Toutes les routes sont `async` et passent par `h()` (capture les erreurs) puis `secured(role, fn)` (authentification et rôle). Les erreurs métier se lancent avec `err(status, message)` et sont rendues en JSON `{ "error": "…" }`.
- Les transactions passent par `tx(fn)` ; les opérations sensibles verrouillent la ligne concernée (`SELECT … FOR UPDATE`).
- Authentification : jeton signé HMAC-SHA256 maison (`sign`/`verify`), valable 7 jours, mots de passe hachés avec scrypt.

## 5. Modèle de données

`users` (rôle `shipper` ou `carrier`) → `loads` (charges) et `trucks` (camions) → `offers` (une offre par transporteur et par charge) → `shipments` (créé à l'acceptation d'une offre) → `ledger` (écritures du séquestre) et `reviews` (une note par auteur et par envoi).

Convention : tous les montants sont des **entiers en FCFA** (BIGINT), jamais de décimales pour l'argent. Les identifiants sont des BIGINT renvoyés comme nombres JavaScript.

## 6. Règles métier à connaître

1. Une charge `open` reçoit des offres. Accepter une offre passe la charge en `assigned`, refuse les autres offres et crée l'envoi (`shipment`) avec le montant, la commission (3 %) et l'acompte (30 %). Constantes `FEE_RATE` et `ADVANCE_RATE` en tête de `server.js`.
2. États d'un envoi : `awaiting_payment` → (expéditeur paie) `funds_held` → (transporteur confirme le chargement, acompte versé) `loaded` → (expéditeur confirme la livraison, solde libéré) `delivered`. Un litige (`disputed`) est possible depuis `funds_held` ou `loaded` et gèle les fonds.
3. Invariant à ne jamais casser : `advance + balance + fee = amount`, et `escrow` revient à 0 après livraison. Le test « séquestre » le vérifie.
4. Les avis ne sont possibles qu'après livraison, une fois par auteur et par envoi, entre les deux parties uniquement. Les trois notes n'ont pas le même sens selon l'auteur (voir le commentaire dans `server.js`).
5. Fret retour : `GET /trucks/:id/matches` renvoie les charges ouvertes **au départ de la ville de déchargement** du camion, avec le même type de véhicule.
6. Bétail : `truck_type = "betail"` exige `species` et `head_count`.

## 7. Ce qui est simulé

- **Aucun vrai paiement.** Le séquestre n'est qu'un registre dans `ledger`. L'intégration d'un partenaire mobile money (MTN MoMo, Orange Money, Airtel Money) doit être choisie après avis juridique (agrément de paiement, BEAC/COBAC en zone CEMAC).
- Le prototype `prototype/index.html` contient aussi des écrans que l'API n'a pas encore : dépôt de documents, niveaux de vérification (Bronze, Argent, Or), alertes sanitaires, suivi étape par étape.

## 8. Chantiers à prévoir (par priorité)

**Avant tout utilisateur réel**
1. Migrations de base versionnées (le schéma est créé par `CREATE TABLE IF NOT EXISTS` : impossible de le faire évoluer proprement). Outil conseillé : node-pg-migrate ou Knex.
2. Remplacer `scryptSync` par la version asynchrone : elle bloque la boucle d'événements à chaque connexion.
3. Authentification : passer à une bibliothèque éprouvée (JWT standard avec rotation de clé, ou sessions), prévoir déconnexion, révocation, réinitialisation du mot de passe et vérification de l'adresse e-mail. Le jeton maison n'a aucune révocation.
4. Limitation de débit : le limiteur actuel est en mémoire, donc inefficace dès qu'il y a plusieurs instances. Le déplacer vers une base partagée ou un service du fournisseur, et l'étendre à toutes les routes.
5. Journalisation structurée, supervision des erreurs, sauvegardes de la base, HTTPS (fourni par l'hébergeur).
6. Avis juridique sur la protection des données et les paiements.

**Fonctionnel**
7. Dépôt et vérification des documents (cartes grises, identité, assurance, visite technique) : stockage chiffré, consentement, expiration, back-office de validation. Cahier des charges dans le document de proposition (annexe 12).
8. Rôle administrateur et modération (avis signalés, litiges, validation des comptes).
9. Intégration du paiement mobile money et rapprochement des écritures `ledger` avec les flux réels.
10. Annulation et expiration des charges et des offres, modification d'une charge.
11. Notifications (SMS, WhatsApp, e-mail) et suivi de position des camions (application chauffeur).
12. Réponse aux avis, délai moyen de paiement des expéditeurs (calculé depuis `ledger`), indice de tarifs.

**Technique**
13. Pagination sur `/trucks` et `/loads/:id/offers`, et requêtes de réputation regroupées (aujourd'hui une requête par ligne).
14. Description OpenAPI de l'API et brancher le prototype dessus (le prototype n'utilise que des données fictives).
15. TypeScript et découpage de `server.js` en modules (routes, services, validation) quand le fichier grandit.

## 9. Points d'attention

- Les tests vident les tables : ne jamais les lancer contre une base qui contient des données.
- `SECRET` doit être fixe en production : le changer déconnecte tous les utilisateurs.
- `CORS_ORIGIN` doit contenir l'adresse exacte du site (voir README).
- Le nom « Express loadlink » ressemble à la marque d'une entreprise existante (Loadlink) : faire vérifier le nom avant tout lancement public.
