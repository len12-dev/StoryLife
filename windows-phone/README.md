# StoryLife pour Windows Phone (phase ultérieure)

| Cible | Approche | État |
|---|---|---|
| Windows 10 Mobile | UWP "Hosted Web App" qui charge la PWA (Edge, IndexedDB OK), packagé en `.appx` installable par WinAppDeployCmd / mode développeur | à faire |
| Windows Phone 8.1 | App WinJS (`.appx`) qui embarque `www/`, IE11 → nécessite polyfills (Promise, fetch, `<dialog>`) | à faire |
| Windows Phone 8.0 | App Silverlight `.xap` avec un `WebBrowser` (IE10) → mêmes polyfills, pas de Web Crypto (donc pas de S3) | à faire |

Le Store Windows Phone est fermé : l'installation se fera uniquement en sideload (appareil déverrouillé développeur).
Le build demande Visual Studio 2015 + SDK Windows Phone 8/8.1, donc une machine Windows. GitHub Actions ne le fournit plus.
