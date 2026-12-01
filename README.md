# StoryLife

> Turn your life into private and public story. Like Snapchat but for free and forever!
> (you are able to connect your own cloud storage/provider to save your story)

- Stories **privées** 🔒 ou **publiques** 🌍, qui n'expirent jamais.
- Tout est stocké **sur l'appareil** (IndexedDB), avec synchro optionnelle vers **ton** cloud :
  WebDAV (Nextcloud, ownCloud, kDrive, NAS…) ou S3 compatible (AWS, Backblaze B2, Wasabi, MinIO…).
- Aucun serveur StoryLife, pas de compte, pas de pub. Export/import en JSON.

## Architecture

Une seule base de code web dans `www/` (HTML/CSS/JS sans framework ni étape de build) :

| Plateforme | Comment |
|---|---|
| PWA (iPhone, tout navigateur) | `www/` déployé sur GitHub Pages. Sur iPhone : Safari → Partager → « Sur l'écran d'accueil » |
| Android (.apk / .aab Play Store) | Capacitor (`capacitor.config.json`), build par GitHub Actions |
| iOS (.ipa non signé) | Capacitor + Xcode sur runner macOS, pour AltStore / SideStore / TrollStore |
| Windows Phone 8 / 8.1 / 10 | Phase ultérieure, voir [`windows-phone/`](windows-phone/README.md) |

## Développement

```bash
npm install
npm run serve        # http://localhost:8080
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
