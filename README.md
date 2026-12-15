# Exemple d'intégration — traduction vocale CandyVoice en visioconférence

Ce dépôt montre une intégration complète de la route de traduction vocale en
direct de CandyVoice (`/ws/speech-translation`) dans une application de
visioconférence. Il complète le guide d'intégration Kizwork : chaque
recommandation du guide est appliquée dans le code, que vous pouvez reprendre
tel quel.

Pour rester simple, il n'y a pas de réseau entre participants : toute la salle
tient dans un onglet, et le micro de l'ordinateur est attribué au participant
qui parle. Les échanges avec CandyVoice sont, eux, exactement ceux d'une
intégration réelle.

## Démarrage rapide

Prérequis : Node.js 18 ou plus récent, une clé API CandyVoice (`cvk_…`).

```bash
git clone <ce dépôt>
cd IntegrationTest
cp .env.example .env     # renseignez CANDYVOICE_API_KEY
npm install
npm start                # http://127.0.0.1:8090
```

| Variable | Rôle |
|---|---|
| `CANDYVOICE_API_KEY` | Votre clé `cvk_…`. Elle reste côté serveur et n'est jamais envoyée au navigateur. |
| `CANDYVOICE_API_URL` | `https://saas-api.candyvoice.com` (par défaut) |
| `INTEGRATION_HOST` / `INTEGRATION_PORT` | Adresse d'écoute, `127.0.0.1:8090` par défaut |

Le navigateur n'autorise le micro que sur `localhost` ou en HTTPS. Si
l'exemple tourne sur une machine distante, passez par un tunnel SSH :

```bash
ssh -L 8090:127.0.0.1:8090 <serveur>
# puis http://localhost:8090
```

> **Attention :** ce serveur d'exemple n'a pas d'authentification et fait ses
> appels avec votre clé API. Ne l'exposez pas sur Internet.

## Architecture

```
Navigateur ──WS  /ws/translate──────▶ server.js ──WSS /ws/speech-translation────────────▶ CandyVoice
           ──HTTP /voice/:speakerId─▶ (votre    ──HTTPS /api/speech-translation/voice────────▶
           ──HTTP /lock/:speakerId──▶  backend)  ──HTTPS /api/speech-translation/biometric-lock─▶
                                                    + X-API-Key
```

`server.js` joue le rôle de **votre backend**. C'est lui qui détient la clé
API et l'ajoute aux appels : message `auth` sur le WebSocket, en-tête
`X-API-Key` sur les routes HTTP. Le navigateur ne se connecte jamais
directement à CandyVoice, qui refuse les origines inconnues (code de
fermeture `4403`).

| Fichier | Contenu |
|---|---|
| [`server.js`](server.js) | Relais WebSocket authentifié et proxy HTTP des routes de voix, du verrou biométrique, du corpus et des langues (~250 lignes, seule dépendance : `ws`) |
| [`public/app.js`](public/app.js) | Client : capture micro, verrou biométrique, sessions, micro coupé, sous-titres, lecture des phrases traduites, enrôlement |
| [`public/pcm-worklet.js`](public/pcm-worklet.js) | `AudioWorklet` qui découpe le micro en blocs d'environ 85 ms |

Le corpus d'enrôlement (phrases à lire) et les listes de langues viennent de
l'API (`GET /api/speech-translation/corpus` et `/voices`, routes publiques) :
rien à tenir à jour dans ce dépôt.

## Le protocole en bref

### 1. Authentification (côté serveur)

À l'ouverture du WebSocket, votre backend envoie la clé, puis attend
`auth_ok` avant de relayer quoi que ce soit (voir le relais dans
[`server.js`](server.js)) :

```json
{ "type": "auth", "api_key": "cvk_..." }
```

### 2. Verrou biométrique (participant enrôlé)

Un participant dont la voix est enrôlée passe **une fois, en entrant dans la
salle**, le verrou biométrique : il lit à voix haute 3 ou 4 phrases tirées au
hasard parmi celles de son enrôlement. Réussi, l'API rend un `unlock_token`
à passer dans le `start` ; sa voix est alors imitée toute la session, sans
autre vérification. Sans jeton valable, l'API (mode `enforce`) lit toute la
session en **voix de synthèse**. Un invité non enrôlé n'a pas d'écran de
lecture : il ouvre sa session sans jeton.

| Requête | Effet |
|---|---|
| `POST /api/speech-translation/biometric-lock` | Tire le défi : `challenge_id`, `sentences`, `expires_in` (5 min), `attempts_left` (3) |
| `POST /api/speech-translation/biometric-lock/{challenge_id}` | Envoie la lecture (WAV brut, 3 à 60 s) : `unlocked` + `unlock_token` + `expires_in`, ou `unlocked: false` + `reason` + nouvelles `sentences` |

En-têtes : `X-API-Key` et `X-Speaker-Id`, comme pour l'enrôlement. Voir
`openLock`, `startLockReading` et `finishLockReading` dans
[`public/app.js`](public/app.js) :

- le défi n'est demandé **qu'au clic sur « Enregistrer »**, et les phrases ne
  s'affichent qu'une fois le micro lancé : rien à préparer à l'avance ;
- un essai raté (`text_mismatch`, `voice_mismatch`, `voice_too_short`,
  `synthetic_voice`) donne un message adapté et de **nouvelles phrases**,
  elles aussi cachées jusqu'au prochain enregistrement ; après 3 essais, ou
  sur un 404 (défi expiré), un nouveau défi est tiré ; un 503 se réessaie ;
- le jeton est gardé en mémoire et réutilisé pour les sessions suivantes du
  même participant tant qu'il est valable (`expires_in` : 1 h avec une clé
  API) ; recharger la page oblige à repasser le verrou.

Le guide complet est `docs/KIZWORK_VERROU_BIOMETRIQUE.md` de CandyvoiceAPI.

### 3. Ouverture de la session

```json
{
  "type": "start",
  "sample_rate": 48000,
  "source_language": "fr",
  "target_language": "en",
  "speaker_id": "a1b2c3d4",
  "unlock_token": "q8V3mZx0...",
  "vocabulary": ["common", "gendarmerie"],
  "vocabulary_definitions": true
}
```

- **Une session par micro et par langue cible.** Si trois auditeurs écoutent
  en anglais, espagnol et allemand, l'app ouvre trois sessions qui reçoivent
  le même flux audio. Sans `target_language`, la session ne fait que la
  transcription (utile pour les sous-titres quand personne n'a besoin de
  traduction).
- `speaker_id` est un identifiant **opaque et stable** de l'orateur. Il
  permet de retrouver sa voix enrôlée. N'y mettez pas d'e-mail ni de nom.
- `unlock_token` : le jeton du verrou biométrique (étape 2), seulement pour
  un participant enrôlé qui l'a passé.
- `personal_microphone: true` (case « Micro : personnel ») : une seule
  personne parle dans ce micro (casque, PC portable). L'API ne transcrit
  alors que la voix enrôlée de l'orateur, et écarte celle des autres
  participants réentendue par les haut-parleurs. **Jamais pour un micro de
  salle partagé** : les autres personnes présentes ne seraient plus
  transcrites. Il faut une voix enrôlée et le verrou passé.
- `vocabulary` (facultatif) : un nom ou une liste de noms de vocabulaires
  métier (5 au plus), par ordre de priorité — le premier l'emporte si deux
  vocabulaires ont le même sigle. Leurs sigles sont corrigés dans la
  transcription (« gigne » → « GIGN ») et gardés tels quels à la traduction.
  La liste vient de `GET /api/speech-translation/vocabularies` ; un nom
  inconnu fait échouer la session (400). Avec `vocabulary_definitions: true`,
  la transcription affichée ajoute la définition de chaque sigle à sa
  première occurrence : « le GIGN (Groupe d'Intervention de la Gendarmerie
  Nationale) », et la traduction la définition traduite. La voix lit le
  texte sans définitions.
- Deux champs du `start` que cet exemple n'utilise pas : `target_languages`
  (jusqu'à 4 langues cibles dans une même session, modifiables en cours de
  session par `update_targets` : une session par micro suffit alors) et
  `participants` (noms des personnes présentes, pour qu'ils soient bien
  écrits et jamais traduits ; gardés le temps de la session seulement).
  Voir `docs/API.md` de CandyvoiceAPI, section `WSS /ws/speech-translation`.

La session répond `ready` (avec `max_seconds`, la durée maximale autorisée
par votre offre). Vous pouvez alors envoyer l'audio. Pour un participant
enrôlé, `ready` porte `biometric_lock` : `unlocked` (jeton valable),
`missing` (pas de jeton) ou `invalid` (jeton expiré ou d'un autre locuteur).
Avec `personal_microphone`, il porte `voice_gate` (`true` : porte vocale
active). Le panneau Sessions affiche ces deux champs.

### 4. Envoi de l'audio

Trames **binaires** de PCM 16 bits signé, mono, à la fréquence annoncée dans
`sample_rate`, par blocs d'environ 85 ms (voir `toPcm16` et `onMicChunk`
dans [`public/app.js`](public/app.js)). Activez l'annulation d'écho du
micro : sinon il capte la traduction diffusée par les haut-parleurs.

Deux messages de contrôle, sur **le même WebSocket que l'audio, dans l'ordre** :

- **Micro coupé** (bouton « Couper le micro ») : `{"type": "mute", "state":
  "start"}`, puis plus d'audio ; `{"type": "mute", "state": "end"}` avant de
  le reprendre. La phrase en cours est validée tout de suite, et la session
  reste ouverte. Sans ce message, une session sans audio se ferme au bout de
  20 s. Voir `setMuted`.
- **Lecture d'une traduction** (case « marqueurs playback ») : `{"type":
  "playback", "state": "start"}` quand l'app commence réellement à jouer une
  phrase traduite, `"end"` quand la dernière se termine. L'API remplace
  alors l'audio du micro par du silence : la voix diffusée n'est pas
  retranscrite. Ce que l'orateur dit pendant une lecture est perdu. Voir
  `markPlayback`.

### 5. Messages reçus

| Message | Usage |
|---|---|
| `live` | Sous-titres : `transcript`, `translation` et leurs parties encore en cours `transcript_pending`, `translation_pending` |
| `live_audio` | En-tête d'une phrase traduite (`index`, `text`, `delay_ms`, `imitation_applied`), **immédiatement suivi d'une trame binaire WAV** contenant sa voix |
| `ready` | Session prête : `max_seconds`, `biometric_lock`, `voice_gate` |
| `imitation_stopped` | Avec `biometric_lock` : verrou pas passé, toute la session en voix de synthèse |
| `mute_error`, `playback_error` | Message de contrôle invalide ; la session continue |
| `stage` | Avancement, par exemple `finishing` après `stop` |
| `limit_reached` | `max_seconds` atteint : la session se termine |
| `result` | Bilan final : texte complet, `output_url` (piste traduite entière, lien valable 1 h), délais, avertissements |
| `error` | Erreur de la session |

Jouez les WAV **dans l'ordre d'arrivée et sans trou** : la file de lecture de
[`public/app.js`](public/app.js) (`enqueuePlayback`) montre comment
enchaîner les phrases avec la Web Audio API.

### 6. Fin de session

Envoyez `{ "type": "stop" }`, puis attendez le message `result` avant de
fermer la connexion.

## Voix de l'orateur (enrôlement)

Par défaut, la traduction est lue avec une voix de synthèse standard. Si
l'orateur enregistre sa voix une fois, les phrases traduites sont lues avec
**sa propre voix** (`imitation_applied: true`).

| Requête | Effet |
|---|---|
| `POST /api/speech-translation/voice` | Enrôle la voix (WAV, de 30 s à 10 min) |
| `GET /api/speech-translation/voice` | État de la voix enrôlée |
| `DELETE /api/speech-translation/voice` | Supprime la voix et les enregistrements de l'orateur |

En-têtes : `X-API-Key`, `X-Speaker-Id`, et pour le `POST`
`X-Source-Language` et `X-Speaker-Consent: true`.

**Consentement :** `X-Speaker-Consent: true` atteste que l'orateur a
accepté l'enregistrement de sa voix. Dans cet exemple, il n'est envoyé que si
l'orateur a coché la case de consentement ; sans lui, l'API répond `403`.
Proposez toujours aussi la suppression (« Supprimer ma voix »).

Dans l'UI, l'orateur lit les phrases du corpus de sa langue, servies par
l'API (`GET /api/speech-translation/corpus?language=<code>`) : ce sont celles
que le verrou biométrique tire ensuite. L'enregistrement est rééchantillonné
en 16 kHz avant l'envoi.

**Vérification continue (API sans verrou obligatoire).** Avec
`VOICE_LOCK_MODE=optional` côté API, une session ouverte sans jeton compare
encore la voix de chaque phrase à l'enrôlement, et coupe l'imitation après
plusieurs écarts consécutifs (`imitation_stopped` avec `speaker_mismatch`).
Si l'API tourne avec `VOICE_VERIFY_SHOW_SCORES=1` (environnement de test
uniquement), chaque `live_audio` porte aussi `speaker_verification` : le
panneau Sessions et les phrases affichent alors les similarités. Avec un
verrou passé, il n'y a plus aucune vérification pendant la session.

## Utiliser l'interface

- **Participants** : chacun a un nom, un `speaker_id` (gardé dans le
  `localStorage`), une langue parlée et une langue d'écoute.
- **Je parle en tant que** : attribue le micro à un participant. Le bouton
  micro ouvre une session par langue d'écoute des autres participants, après
  le verrou biométrique si l'orateur est enrôlé. Le bouton « Couper le
  micro » coupe l'audio sans fermer les sessions.
- **Passer le verrou** (onglet Participants) : passe le verrou à l'avance ;
  le badge indique jusqu'à quand le jeton est valable.
- **Micro : personnel / marqueurs playback** : voir `personal_microphone` et
  `playback` plus haut.
- **J'écoute en tant que** : choisit le participant dont vous entendez la
  traduction. Les autres phrases restent réécoutables dans l'onglet
  *Phrases*.
- **Vocabulaires métier / définitions** : choisis avant d'activer le micro,
  envoyés dans le `start` de chaque session (`vocabulary`,
  `vocabulary_definitions`). Plusieurs vocabulaires peuvent être cochés ;
  l'ordre dans lequel ils le sont (numéro affiché) est leur priorité.
- **Sous-titres** : sur chaque tuile, la transcription pour l'orateur, la
  traduction pour les autres. La partie encore en cours est en italique.
- **Sessions / Journal** : état de chaque session, délais, résultat final,
  et tous les messages échangés avec l'API. Le journal est le meilleur point
  de départ pour comprendre le protocole.

## Scénarios à essayer

1. Avec Moi (fr), Alice (en) et Bruno (es), parlez en tant que Moi : deux
   sessions s'ouvrent, `fr→en` et `fr→es`. Écoutez en tant qu'Alice, puis
   passez à Bruno en cours de session.
2. Enrôlez la voix de Moi, puis refaites le scénario 1 : le verrou
   biométrique s'ouvre ; lisez les phrases affichées, et les traductions sont
   lues avec la voix de l'orateur (`biometric_lock: unlocked`).
3. Cliquez sur « Supprimer ma voix », puis relancez : retour à la voix
   standard.
4. Choisissez une langue d'écoute sans voix de synthèse (`az`, `ht`) : la
   traduction est disponible en sous-titres seulement.
5. Choisissez le vocabulaire `gendarmerie`, parlez en tant que Moi (fr) en
   citant des sigles (« le GIGN et la BRI interviennent… ») : ils sont écrits
   correctement dans les sous-titres, avec leur définition si la case est
   cochée.
6. Au verrou, cliquez sur « Continuer en voix de synthèse » : la session
   s'ouvre sans jeton, l'API répond `imitation_stopped` (`biometric_lock:
   missing`) et toute la session est lue avec la voix de synthèse.
7. Au verrou, lisez autre chose que les phrases affichées : refus
   `text_mismatch`, avec ce qui a été compris, et de nouvelles phrases.
8. En session, cliquez sur « Couper le micro », attendez plus de 20 s, puis
   rouvrez-le : la session est toujours ouverte (`mute`).

## Langues

Les langues parlées, les langues de traduction et les langues lues à voix
haute viennent de `GET /api/speech-translation/voices` (`source_languages`,
`target_languages`, `voice_languages`). Les listes en tête de
[`public/app.js`](public/app.js) ne servent que si l'API ne répond pas.
