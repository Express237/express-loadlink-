# Express loadlink API (prototype)

API de la bourse de fret Express loadlink : comptes, charges, camions et fret retour, offres, séquestre simulé, avis dans les deux sens.
Technologies : Node.js 20+, Express, PostgreSQL.

## Développement local

```bash
docker compose up -d            # base PostgreSQL locale (ou utilisez votre propre PostgreSQL)
cp .env.example .env            # puis chargez ces variables dans votre terminal
npm ci
export DATABASE_URL=postgres://expressloadlink:expressloadlink@localhost:5432/expressloadlink SECRET=une-longue-phrase
npm start                       # http://localhost:3000, les tables sont créées au démarrage
```

Tests (ils vident la base indiquée, utilisez une base de test) :

```bash
createdb expressloadlink_test          # ou : docker compose exec db createdb -U expressloadlink expressloadlink_test
export TEST_DATABASE_URL=postgres://expressloadlink:expressloadlink@localhost:5432/expressloadlink_test
npm test                        # 11 tests, dont la concurrence (double clic, acceptations simultanées)
```

## Déploiement sur Render

1. Mettez ce dossier dans un dépôt GitHub (le fichier `.gitignore` exclut `node_modules` et `.env`).
2. Sur render.com : **New +** puis **Blueprint**, et choisissez le dépôt. Render lit `render.yaml` et crée le service web et la base PostgreSQL.
3. Renseignez `CORS_ORIGIN` : l'adresse de votre site web (ex. `https://expressloadlink.example.com`), plusieurs adresses possibles séparées par des virgules.
4. Une fois le déploiement terminé, Render affiche l'adresse publique (du type `https://express-loadlink-api-xxxx.onrender.com`). Vérifiez `https://…/health` : la réponse doit être `{"ok":true}`.

Points d'attention :
- `SECRET` est généré par Render. Ne le changez pas : cela déconnecterait tous les utilisateurs.
- Les formules gratuites de Render sont limitées (mise en veille du service, base qui expire). Vérifiez leurs conditions actuelles et passez à une formule payante pour de vrais utilisateurs.
- Autres hébergeurs possibles (Railway, Fly.io, serveur à vous) : il suffit de définir `DATABASE_URL`, `SECRET`, `CORS_ORIGIN` et de lancer `npm start`.

## Variables d'environnement

| Variable | Rôle |
|---|---|
| `DATABASE_URL` | adresse de la base PostgreSQL (obligatoire) |
| `SECRET` | clé de signature des connexions (obligatoire, longue et aléatoire) |
| `PORT` | port d'écoute (3000 par défaut, fourni par l'hébergeur) |
| `CORS_ORIGIN` | sites autorisés à appeler l'API depuis un navigateur |
| `PGSSL=disable` | désactive SSL vers la base (hébergeurs qui le demandent) |

## Routes principales

Toutes demandent `Authorization: Bearer <token>` sauf `/health`, `/auth/register` et `/auth/login`.

| Méthode | Route | Qui | Rôle |
|---|---|---|---|
| POST | /auth/register, /auth/login | tous | créer un compte, se connecter |
| GET | /me | connecté | mon profil et ma note |
| POST / GET | /loads, /loads/:id | expéditeur / tous | publier, chercher (q, corridor, truck_type, limit, offset) |
| POST / GET | /trucks | transporteur / tous | publier un camion (q, truck_type, return_trip=true) |
| GET | /trucks/:id/matches | transporteur | fret retour : charges au départ de sa ville de déchargement |
| POST | /loads/:id/offers | transporteur | faire une offre |
| GET | /loads/:id/offers | expéditeur propriétaire | voir les offres, triées par prix |
| POST | /offers/:id/accept | expéditeur propriétaire | accepter : crée l'envoi |
| POST | /shipments/:id/pay | expéditeur | bloquer les fonds |
| POST | /shipments/:id/confirm-loading | transporteur | verser l'acompte de 30 % |
| POST | /shipments/:id/confirm-delivery | expéditeur | libérer le solde (commission de 3 %) |
| POST | /shipments/:id/dispute | les deux | geler les fonds |
| POST | /shipments/:id/reviews | les deux | noter, après livraison, une fois |
| GET | /users/:id/reputation | connecté | note moyenne et avis |

## Ce qui est simulé ou manquant

- **Aucun vrai paiement** : le séquestre est un registre comptable (table `ledger`). Il faut un partenaire de paiement mobile money agréé et un avis juridique.
- **Pas de dépôt de documents** (cartes grises, pièces d'identité) ni de vérification : à construire avec un stockage chiffré.
- Pas de notifications (SMS, WhatsApp), de suivi GPS, ni de back-office de modération.
- Pas de migrations versionnées : le schéma est créé au démarrage (`CREATE TABLE IF NOT EXISTS`). À remplacer par un outil de migration avant d'évoluer en production.
- À prévoir avant la production : sauvegardes de la base, journalisation et supervision, limitation de débit globale, validation par un juriste de la protection des données.
