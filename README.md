# StoryLife

> Turn your life into private and public story. Like Snapchat but for free and forever!
> (you are able to connect your own cloud storage/provider to save your story)

- Stories **privées** 🔒, **chiffrées de bout en bout** (AES-256-GCM, clé tirée du mot de passe, jamais envoyée au serveur),
  ou **partagées** 👥 avec tes amis (suivi mutuel) et les amis de tes amis. Elles n'expirent jamais.
- Modération des stories partagées : empreintes **PDQ** (Meta) comparées à des listes de contenus illégaux connus,
  signalements par les utilisateurs, file d'attente admin. Les stories privées, chiffrées, ne sont ni analysables ni visibles par d'autres.
- Tout est stocké **sur l'appareil** (IndexedDB), avec synchro optionnelle vers **ton** cloud :
  WebDAV (Nextcloud, ownCloud, kDrive, NAS…) ou S3 compatible (AWS, Backblaze B2, Wasabi, MinIO…).
- Ou bien **15 Go offerts** sur le serveur StoryLife (`storylife.len-studio.me`), sans option premium.
  Tous les **3 Go envoyés**, une archive `.zip` est générée automatiquement pour que chacun puisse récupérer ses données sans devoir payer.
- Comptes, abonnements entre amis et fil des stories publiques. Pas de pub. Export/import en JSON.

## Architecture

Une seule base de code web dans `www/` (HTML/CSS/JS sans framework ni étape de build) :

| Plateforme | Comment |
|---|---|
| PWA (iPhone, tout navigateur) | `www/` déployé sur GitHub Pages. Sur iPhone : Safari → Partager → « Sur l'écran d'accueil » |
| Android (.apk / .aab Play Store) | Capacitor (`capacitor.config.json`), build par GitHub Actions |
| iOS (.ipa non signé) | Capacitor + Xcode sur runner macOS, pour AltStore / SideStore / TrollStore |
| Windows Phone 8 / 8.1 / 10 | Phase ultérieure, voir [`windows-phone/`](windows-phone/README.md) |

## Serveur (`server/`, Docker)

Un seul conteneur sert la PWA sur `/` et l'API sur `/api/v1`. Données (SQLite + médias + archives) dans le volume `/data`.

```bash
cp .env.example .env             # puis remplir les secrets
docker compose up -d --build     # écoute sur 127.0.0.1:18468 (Cloudflare Tunnel → storylife.len-studio.me)
```

Deux conteneurs : `storylife` (app + API) et `pdq` (analyse PDQ, non exposé). La liste d'empreintes est dans
le volume `pdq-data` (`pdq-hashes.txt`, une empreinte hexadécimale par ligne). Quand un admin bloque une story,
son empreinte y est ajoutée automatiquement.

Image publiée par la CI : `ghcr.io/len12-dev/storylife:latest` (et `:vX.Y.Z` sur les tags).

| Variable | Défaut | Rôle |
|---|---|---|
| `DEFAULT_QUOTA_BYTES` | 15 Gio | quota par compte |
| `ARCHIVE_EVERY_BYTES` | 3 Gio | zip automatique tous les N octets envoyés |
| `MAX_UPLOAD_BYTES` | 1 Gio | taille max d'un fichier |
| `ALLOW_REGISTRATION` | `true` | ouvrir/fermer les inscriptions |
| `ADMIN_USERNAMES` | | comptes modérateurs (séparés par des virgules) |
| `MODERATION_WEBHOOK_URL` | | service d'analyse (`http://pdq:8000/scan` dans le compose) |
| `MODERATION_WEBHOOK_TOKEN` | | secret partagé entre l'API et le service PDQ |
| `MODERATION_REPORT_THRESHOLD` | 3 | nombre de signalements qui masquent une story (immédiat pour « mise en danger d'enfant ») |
| `MODERATION_DEFAULT` | `ok` | sans service d'analyse : `ok` (visible direct) ou `review` (validation admin) |
| `SALT_SECRET` | aléatoire | à fixer, sinon `/auth/salt` change à chaque redémarrage pour les comptes inconnus |

API `v1` : `auth/register`, `auth/login`, `auth/logout`, `me`, `stories` (GET/POST/PATCH/DELETE), `media/:id`,
`users/:username` (+ `/follow`), `friends`, `feed`, `stories/:id/report`, `admin/queue`, `admin/stories/:id/(approve|block)`, `auth/salt`, `archives` (+ `/:id/download`), `proxy` (relais WebDAV/S3 anti-CORS, https uniquement, réseaux privés refusés).

Tests : `cd server && npm test`.

## Développement

```bash
npm install
cd server && npm install && WEB_DIR=../www npm start   # http://localhost:3000 (PWA + API)
```

Android en local (Android Studio requis) : `npx cap add android && npx cap open android`.

## Releases

Pousser un tag `vX.Y.Z` lance `.github/workflows/build.yml`, qui attache à la release GitHub :
`StoryLife.apk`, `StoryLife.aab`, `StoryLife-unsigned.ipa` et les sources Windows Phone.

### Signature Android (obligatoire pour le Play Store)

```bash
keytool -genkey -v -keystore release.jks -alias storylife -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 release.jks
```

Secrets du dépôt : `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`.
Sans ces secrets, le workflow produit un APK *debug*.

### CORS (PWA uniquement)

Dans le navigateur, ton serveur WebDAV/S3 doit autoriser l'origine de la PWA (méthodes `PUT, DELETE, PROPFIND, MKCOL`,
en-têtes `Authorization, Content-Type, x-amz-*`). Les apps natives n'en ont pas besoin (CapacitorHttp).

## Licence

MIT
