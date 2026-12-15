// Salle de visioconférence simulée : tous les participants sont dans ce même
// onglet (pas de réseau entre eux). Un seul micro physique, attribué au
// participant qui « parle » ; le participant qui « écoute » entend la
// traduction dans sa langue. Comme le recommande le guide d'intégration :
//   - un flux par micro, une session WebSocket par langue cible ;
//   - chaque orateur a un X-Speaker-Id opaque et stable, enrôlé une fois
//     avec son consentement ;
//   - les phrases traduites (live_audio + WAV) sont diffusées dans l'ordre,
//     au fil de l'eau ; les messages "live" servent de sous-titres ;
//   - un participant enrôlé passe le verrou biométrique en entrant (unlock_token
//     dans le start), un invité non enrôlé entre directement (voix de synthèse) ;
//   - micro coupé : message mute, sessions gardées ; lectures signalées par playback.
// La clé API reste côté serveur (server.js) : le navigateur parle à /ws/translate
// et /voice/:speakerId, que le serveur relaie vers CandyVoice.

// --- Langues ------------------------------------------------------------------
// Remplacées au démarrage par GET /api/speech-translation/voices (source_languages,
// target_languages, voice_languages) ; ces listes ne servent que si l'API ne répond pas.
let SOURCE_LANGUAGES = 'af ar az bg ca cs cy da de en es et eu fi fr gl hi ht hu hy id is it lt lv mk ml mr mt nl pl pt ru sk sq sv tl tr uk ur vi zh'.split(' ');
let TARGET_LANGUAGES = [...SOURCE_LANGUAGES, 'el', 'he', 'ro', 'sw'].sort();
let VOICED_TARGETS = new Set('ar bg ca cs cy da de el en es et eu fi fr he hi hu hy id is it lv ml mr nl pl pt ro ru sk sq sv sw tr uk ur vi zh'.split(' '));
const SPEAKER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ENROLL_MIN_SECONDS = 30;
const ENROLL_MAX_SECONDS = 600;
const ENROLL_SAMPLE_RATE = 16000;
// Verrou biométrique : lecture de 3 à 60 s.
const LOCK_MIN_SECONDS = 3;
const LOCK_MAX_SECONDS = 60;
// Marge avant expiration : un jeton qui expire dans la minute n'est plus proposé.
const TOKEN_MARGIN_MS = 60 * 1000;
const STORAGE_KEY = 'cv-integration-room-v1';
const LOG_MAX_LINES = 600;

const displayNames = (() => {
  try {
    return new Intl.DisplayNames(['fr'], { type: 'language' });
  } catch {
    return null;
  }
})();
const langName = (code) => {
  const name = displayNames?.of(code);
  return name && name !== code ? `${name.charAt(0).toUpperCase()}${name.slice(1)}` : code;
};

// --- Petits utilitaires DOM -------------------------------------------------
const $ = (selector) => document.querySelector(selector);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function toast(message, kind = '') {
  const node = el('div', { class: `toast ${kind}`, text: message });
  $('#toasts').append(node);
  setTimeout(() => node.remove(), ['error', 'warn'].includes(kind) ? 9000 : 5000);
}

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function tail(text, max = 180) {
  if (!text || text.length <= max) return text || '';
  const cut = text.slice(-max);
  const space = cut.indexOf(' ');
  return `…${space > 0 && space < 30 ? cut.slice(space + 1) : cut}`;
}

function randomSpeakerId() {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return `kz-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function colorFor(id) {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 55% 42%)`;
}

function initials(name) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
}

async function errorText(response) {
  try {
    const data = await response.json();
    if (typeof data.detail === 'string') return data.detail;
    if (typeof data.error === 'string') return data.error;
    return JSON.stringify(data);
  } catch {
    return `HTTP ${response.status}`;
  }
}

// --- État de la salle (persistant : les X-Speaker-Id doivent rester stables) --
function defaultRoom() {
  return {
    participants: [
      { id: 'p1', name: 'Moi', speakerId: randomSpeakerId(), spoken: 'fr', listen: 'fr' },
      { id: 'p2', name: 'Alice', speakerId: randomSpeakerId(), spoken: 'en', listen: 'en' },
      { id: 'p3', name: 'Bruno', speakerId: randomSpeakerId(), spoken: 'es', listen: 'es' },
    ],
    speakingAs: 'p1',
    listeningAs: 'p2',
    volume: 1,
    // Noms dans l'ordre où ils ont été cochés : le premier l'emporte si
    // deux vocabulaires ont le même sigle.
    vocabularies: [],
    vocabularyDefinitions: false,
    personalMicrophone: false,
    playbackMarkers: true,
  };
}

function loadRoom() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && Array.isArray(saved.participants) && saved.participants.length) {
      // Salle gardée avant les vocabulaires multiples : un seul nom.
      const vocabularies = Array.isArray(saved.vocabularies) ? saved.vocabularies : [saved.vocabulary].filter(Boolean);
      const { vocabulary: _legacy, ...rest } = saved;
      return { ...defaultRoom(), ...rest, vocabularies };
    }
  } catch {
    // Stockage indisponible ou illisible : salle par défaut.
  }
  return defaultRoom();
}

const room = loadRoom();

function saveRoom() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(room));
  } catch {
    // Navigation privée, stockage bloqué : la salle n'est simplement pas gardée.
  }
}

const participantById = (id) => room.participants.find((p) => p.id === id) || null;
const speaker = () => participantById(room.speakingAs) || room.participants[0];
const listener = () => participantById(room.listeningAs);

let apiConfig = null; // GET /api/speech-translation/config
let vocabularies = []; // GET /api/speech-translation/vocabularies
const enrollment = new Map(); // speakerId -> { status } | { error }

// Jetons du verrou biométrique, en mémoire seulement : speakerId -> { token, expiresAt }.
// Un jeton sert à démarrer des sessions de ce locuteur jusqu'à expiresAt
// (reconnexions comprises) ; une session démarrée à temps va jusqu'à son terme.
const unlockTokens = new Map();

function validToken(speakerId) {
  const entry = unlockTokens.get(speakerId);
  if (entry && entry.expiresAt - TOKEN_MARGIN_MS > Date.now()) return entry.token;
  unlockTokens.delete(speakerId);
  return null;
}

// Le verrou ne concerne que les participants enrôlés, en mode own_voice. Un
// invité non enrôlé ouvre sa session sans jeton, en voix de synthèse.
function needsLock(p) {
  return apiConfig?.imitation_mode === 'own_voice' && Boolean(enrollment.get(p.speakerId)?.status?.complete);
}

const clockTime = (ms) => new Date(ms).toLocaleTimeString('fr', { hour: '2-digit', minute: '2-digit' });

// --- Journal -------------------------------------------------------------------
const logLines = [];

function log(scope, direction, payload) {
  if (direction !== '!' && payload?.type === 'live' && !$('#log-live').checked) return;
  const time = new Date().toISOString().slice(11, 23);
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  logLines.push(`${time} [${scope}] ${direction} ${body}`);
  if (logLines.length > LOG_MAX_LINES) logLines.splice(0, logLines.length - LOG_MAX_LINES);
  const pre = $('#log');
  const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
  pre.textContent = logLines.join('\n');
  if (stick) pre.scrollTop = pre.scrollHeight;
}

// --- Micro ---------------------------------------------------------------------
// raw (enrôlement) : aucun traitement du navigateur. Sa suppression de bruit
// et son gain automatique laissent des artefacts que le détecteur de voix de
// synthèse de l'API prend pour un deepfake (422 à l'enrôlement) ; l'API filtre
// elle-même le bruit, après cette détection. En direct, on garde seulement
// l'annulation d'écho, comme le site CandyVoice (mic-recorder.ts).
async function openMic(onChunk, { raw = false } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Micro indisponible : ouvrez la page en HTTPS ou via http://localhost (tunnel SSH).');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    // L'annulation d'écho évite que le micro retranscrive la traduction diffusée.
    audio: { echoCancellation: !raw, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
  });
  const ctx = new AudioContext();
  try {
    if (ctx.state === 'suspended') await ctx.resume();
    await ctx.audioWorklet.addModule('pcm-worklet.js');
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'pcm-capture', {
      numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit',
    });
    // Relié à la destination via un gain nul : le graphe est tiré, sans retour du micro.
    const silent = ctx.createGain();
    silent.gain.value = 0;
    source.connect(node);
    node.connect(silent);
    silent.connect(ctx.destination);
    node.port.onmessage = (event) => onChunk(event.data);
    return {
      sampleRate: ctx.sampleRate,
      async close() {
        node.port.onmessage = null;
        stream.getTracks().forEach((track) => track.stop());
        await ctx.close().catch(() => {});
      },
    };
  } catch (err) {
    stream.getTracks().forEach((track) => track.stop());
    await ctx.close().catch(() => {});
    throw err;
  }
}

function rms(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

function toPcm16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

// Rééchantillonnage linéaire incrémental (enrôlement : 16 kHz suffit, et
// 10 min restent sous la limite d'upload).
class Downsampler {
  constructor(from, to) {
    this.ratio = from / to;
    this.pos = 0;
    this.last = 0;
    this.chunks = [];
    this.length = 0;
  }

  push(chunk) {
    const out = new Int16Array(Math.ceil((chunk.length + 1) / this.ratio) + 1);
    let n = 0;
    while (this.pos < chunk.length - 1) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      const a = i < 0 ? this.last : chunk[i];
      const b = chunk[i + 1];
      const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
      out[n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      this.pos += this.ratio;
    }
    this.pos -= chunk.length;
    this.last = chunk[chunk.length - 1];
    this.chunks.push(out.subarray(0, n));
    this.length += n;
  }
}

function encodeWav(chunks, length, sampleRate) {
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);
  const write = (offset, text) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  write(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, length * 2, true);
  let offset = 44;
  for (const chunk of chunks) {
    new Int16Array(buffer, offset, chunk.length).set(chunk);
    offset += chunk.length * 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

function wavSampleRate(buffer) {
  if (buffer.byteLength < 28) return null;
  const view = new DataView(buffer);
  return view.getUint32(0, false) === 0x52494646 ? view.getUint32(24, true) : null;
}

// --- Lecture des phrases traduites, dans l'ordre, sans trou ----------------------
const playback = {
  ctx: null,
  gain: null,
  playHead: 0,
  chain: Promise.resolve(),
  playing: 0,
  sources: new Set(),
};

function ensurePlayback() {
  // Créé sur un geste utilisateur (clic micro) : sinon le navigateur le bloque.
  if (!playback.ctx) {
    playback.ctx = new AudioContext();
    playback.gain = playback.ctx.createGain();
    playback.gain.gain.value = room.volume;
    playback.gain.connect(playback.ctx.destination);
  }
  if (playback.ctx.state === 'suspended') playback.ctx.resume();
}

function enqueuePlayback(wav, tileId) {
  if (!playback.ctx) return;
  // Le décodage est asynchrone : la chaîne garantit l'ordre d'arrivée.
  playback.chain = playback.chain.then(async () => {
    let audio;
    try {
      audio = await playback.ctx.decodeAudioData(wav);
    } catch (err) {
      log('lecture', '!', `WAV illisible : ${err.message}`);
      return;
    }
    const source = playback.ctx.createBufferSource();
    source.buffer = audio;
    source.connect(playback.gain);
    const startAt = Math.max(playback.ctx.currentTime + 0.02, playback.playHead);
    playback.playHead = startAt + audio.duration;
    const delayMs = (startAt - playback.ctx.currentTime) * 1000;
    // Phrase arrêtée avant d'avoir commencé (changement d'auditeur) : ni début ni fin.
    let started = false;
    setTimeout(() => {
      if (!playback.sources.has(source)) return;
      started = true;
      setPlaying(tileId, +1);
      markPlayback(+1);
    }, delayMs);
    source.onended = () => {
      playback.sources.delete(source);
      if (!started) return;
      setPlaying(tileId, -1);
      markPlayback(-1);
    };
    playback.sources.add(source);
    source.start(startAt);
  });
}

function stopPlayback() {
  for (const source of playback.sources) {
    try {
      source.stop();
    } catch {
      // Déjà arrêtée.
    }
  }
  playback.sources.clear();
  playback.playHead = 0;
}

// Marqueurs playback : l'app joue un son que le micro peut réentendre. Un
// "start" quand la première lecture commence réellement, un "end" quand la
// dernière se termine (les phrases s'enchaînent : un seul couple pour une suite).
// L'API remplace l'audio du micro par du silence entre les deux (+ 0,3 s d'écho).
// Envoyés sur le même WebSocket que l'audio, dans l'ordre.
function markPlayback(delta) {
  const before = playback.playing;
  playback.playing = Math.max(0, before + delta);
  if (!room.playbackMarkers) return;
  if (before === 0 && playback.playing > 0) sendControl({ type: 'playback', state: 'start' });
  else if (before > 0 && playback.playing === 0) sendControl({ type: 'playback', state: 'end' });
}

// Message de contrôle à toutes les sessions prêtes du micro en cours.
function sendControl(msg) {
  for (const s of live.sessions) {
    if (s.state === 'prête' && s.ws.readyState === WebSocket.OPEN) {
      log(sessionLabel(s), '→', msg);
      s.ws.send(JSON.stringify(msg));
    }
  }
}

const playingTiles = new Map();
function setPlaying(tileId, delta) {
  const count = Math.max(0, (playingTiles.get(tileId) || 0) + delta);
  playingTiles.set(tileId, count);
  document.querySelector(`.tile[data-id="${tileId}"]`)?.classList.toggle('is-playing', count > 0);
}

// --- Sessions en direct : une par langue cible ---------------------------------------
const live = {
  state: 'idle', // idle | starting | live | finishing
  capture: null,
  sessions: [],
  speakerId: null, // participant qui parle pendant cette session
  sampleRate: 48000,
  startedAt: 0,
  tick: null,
  lastTalk: 0,
  muted: false, // micro coupé par l'utilisateur, sessions ouvertes (message mute)
};
const sentences = [];

function neededTargets(who) {
  const targets = new Set();
  for (const p of room.participants) {
    if (p.id !== who.id && p.listen !== who.spoken) targets.add(p.listen);
  }
  // Personne à traduire : une session de transcription seule pour les sous-titres.
  return targets.size ? [...targets] : [null];
}

function sessionLabel(s) {
  return s.target ? `${s.source}→${s.target}` : `${s.source} (transcription)`;
}

function openSession(who, target, sampleRate) {
  const session = {
    key: `${who.speakerId}:${target || '-'}:${Date.now()}`,
    source: who.spoken,
    target,
    vocabularies: [...room.vocabularies],
    vocabularyDefinitions: Boolean(room.vocabularies.length && room.vocabularyDefinitions),
    speakerId: who.speakerId,
    speakerName: who.name,
    ws: null,
    state: 'connexion',
    maxSeconds: null,
    sentAudioSeconds: 0,
    text: { transcript: '', transcript_pending: '', translation: '', translation_pending: '' },
    pendingHeader: null,
    sentences: 0,
    imitated: 0,
    delays: [],
    result: null,
    error: null,
    speakerMismatch: false,
    // Champs de ready : biometric_lock ("unlocked" | "missing" | "invalid",
    // absent pour un locuteur non enrôlé) et voice_gate (avec personal_microphone).
    biometricLock: undefined,
    voiceGate: undefined,
    lockStopped: null, // imitation_stopped faute de verrou passé : "missing" | "invalid"
    personalMicrophone: room.personalMicrophone,
    // speaker_verification reçu de l'API (VOICE_VERIFY_SHOW_SCORES ou admin) :
    // dernier contrôle, nombre de contrôles notés et d'écarts (score sous le seuil).
    verify: { last: null, checks: 0, below: 0 },
    closeCode: null,
    openedAt: performance.now(),
    readyMs: null,
  };
  const url = new URL('ws/translate', window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  session.ws = ws;
  const scope = sessionLabel(session);

  ws.onopen = () => {
    const start = {
      type: 'start',
      sample_rate: sampleRate,
      source_language: who.spoken,
      speaker_id: who.speakerId,
    };
    if (target) start.target_language = target;
    if (session.vocabularies.length) start.vocabulary = session.vocabularies;
    if (session.vocabularyDefinitions) start.vocabulary_definitions = true;
    // Jeton du verrou biométrique, pour un participant enrôlé qui l'a passé.
    const token = validToken(who.speakerId);
    if (token) start.unlock_token = token;
    // Une seule personne parle dans ce micro : porte vocale (jamais en salle partagée).
    if (session.personalMicrophone) start.personal_microphone = true;
    log(scope, '→', token ? { ...start, unlock_token: '…' } : start);
    ws.send(JSON.stringify(start));
  };

  ws.onmessage = (event) => {
    if (typeof event.data !== 'string') {
      const header = session.pendingHeader;
      session.pendingHeader = null;
      const rate = wavSampleRate(event.data);
      log(scope, '←', `[WAV ${(event.data.byteLength / 1024).toFixed(1)} Ko, ${rate ?? '?'} Hz] phrase ${header?.index ?? '?'}`);
      onSentenceAudio(session, header, event.data, rate);
      return;
    }
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      log(scope, '←', event.data);
      return;
    }
    log(scope, '←', msg);
    switch (msg.type) {
      case 'auth_ok':
        session.state = 'authentifiée';
        break;
      case 'ready':
        session.state = 'prête';
        session.maxSeconds = msg.max_seconds;
        session.readyMs = Math.round(performance.now() - session.openedAt);
        session.biometricLock = msg.biometric_lock;
        session.voiceGate = msg.voice_gate;
        // Jeton refusé (expiré, autre locuteur) : il faudra repasser le verrou.
        if (msg.biometric_lock === 'invalid') unlockTokens.delete(session.speakerId);
        // Micro coupé avant que cette session soit prête : elle doit le savoir aussi.
        if (live.muted) {
          log(scope, '→', { type: 'mute', state: 'start' });
          ws.send(JSON.stringify({ type: 'mute', state: 'start' }));
        }
        if (live.state === 'starting') setLiveState('live');
        break;
      case 'live':
        for (const key of Object.keys(session.text)) if (typeof msg[key] === 'string') session.text[key] = msg[key];
        renderCaptions();
        break;
      case 'live_audio':
        session.pendingHeader = msg;
        break;
      case 'stage':
        if (msg.stage === 'finishing') session.state = 'finalisation';
        break;
      case 'imitation_stopped':
        // Verrou obligatoire pas passé (VOICE_LOCK_MODE=enforce) : voix de
        // synthèse pour toute la session, dès son début.
        if (msg.biometric_lock) {
          flagLockMissing(session, msg.biometric_lock);
          break;
        }
        // Sans verrou en mode optional : vérification continue, voix différente.
        if (msg.speaker_verification) session.verify.last = msg.speaker_verification;
        flagSpeakerMismatch(session);
        break;
      case 'mute_error':
      case 'playback_error':
        toast(`${scope} : ${msg.type} · ${msg.error}`, 'warn');
        break;
      case 'limit_reached':
        toast(`${scope} : durée maximale de session atteinte (${msg.max_seconds} s).`);
        session.state = 'finalisation';
        if (live.state === 'live') stopLive();
        break;
      case 'result':
        session.result = msg;
        session.state = 'terminée';
        if (msg.speaker_mismatch) flagSpeakerMismatch(session);
        if (typeof msg.transcript === 'string') session.text.transcript = msg.transcript;
        if (typeof msg.translation === 'string') session.text.translation = msg.translation;
        session.text.transcript_pending = '';
        session.text.translation_pending = '';
        renderCaptions();
        break;
      case 'error':
        session.error = msg.error || JSON.stringify(msg);
        session.state = 'erreur';
        if (msg.speaker_mismatch) flagSpeakerMismatch(session);
        toast(`${scope} : ${session.error}`, 'error');
        break;
      default:
        break;
    }
    renderSessions();
  };

  ws.onclose = (event) => {
    session.closeCode = event.code;
    log(scope, '×', `fermeture ${event.code}${event.reason ? ` (${event.reason})` : ''}`);
    if (!['terminée', 'erreur'].includes(session.state)) {
      session.state = 'fermée';
      if (event.code === 4403) session.error = 'Origine refusée (4403) par l\'API.';
      else if (event.code !== 1000) session.error = session.error || `Connexion fermée (${event.code}).`;
      if (session.error) toast(`${scope} : ${session.error}`, 'error');
    }
    renderSessions();
    if (live.sessions.every((s) => s.ws.readyState === WebSocket.CLOSED)) endLive();
  };

  ws.onerror = () => log(scope, '!', 'erreur WebSocket');
  return session;
}

// Participant enrôlé sans verrou passé : toute la session en voix de synthèse.
// Un seul toast pour toutes les langues cibles.
function flagLockMissing(session, state) {
  if (session.lockStopped) return;
  const first = !live.sessions.some((s) => s.lockStopped);
  session.lockStopped = state;
  if (first) {
    const why = state === 'invalid' ? 'jeton expiré ou d\'un autre locuteur' : 'pas de jeton';
    toast(`${session.speakerName} n'a pas passé le verrou biométrique (${why}) : traductions en voix de synthèse pour toute la session.`, 'warn');
  }
  renderGrid();
  renderBanner();
}

// Voix différente de l'enrôlement (sans verrou, VOICE_LOCK_MODE=optional) : l'API coupe l'imitation
// jusqu'à la fin de la session. Un seul toast pour toutes les langues cibles.
function flagSpeakerMismatch(session) {
  if (session.speakerMismatch) return;
  const first = !live.sessions.some((s) => s.speakerMismatch);
  session.speakerMismatch = true;
  if (first) toast(`⚠ ${session.speakerName} : la voix ne correspond pas à l'enrôlement. Imitation arrêtée, voix de synthèse jusqu'à la fin de la session.`, 'warn');
  renderGrid();
  renderBanner();
}

function onSentenceAudio(session, header, wav, rate) {
  session.sentences += 1;
  if (header?.imitation_applied) session.imitated += 1;
  if (typeof header?.delay_ms === 'number') session.delays.push(header.delay_ms);
  const check = header?.speaker_verification;
  if (check) {
    session.verify.last = check;
    // Sans score : pas encore assez de parole, ou session déjà coupée.
    if (typeof check.score === 'number') {
      session.verify.checks += 1;
      if (check.below) session.verify.below += 1;
    }
  }

  const heard = heardSession();
  const audible = heard === session;
  const entry = {
    session: sessionLabel(session),
    speakerName: session.speakerName,
    index: header?.index,
    text: header?.text || '',
    delayMs: header?.delay_ms,
    imitation: header?.imitation_applied,
    check: typeof check?.score === 'number' ? check : null,
    rate,
    url: URL.createObjectURL(new Blob([wav], { type: 'audio/wav' })),
    heard: audible,
  };
  sentences.push(entry);
  renderSentence(entry);
  if (audible) enqueuePlayback(wav.slice(0), listener().id);
  renderSessions();
}

// Session dont l'auditeur choisi entend la voix : celle de sa langue d'écoute.
// S'il écoute dans la langue parlée, il entendrait l'orateur directement (pas de
// traduction à lire) ; et l'orateur ne s'entend pas lui-même.
function heardSession() {
  const who = listener();
  if (!who || who.id === live.speakerId) return null;
  return live.sessions.find((s) => s.target && s.target === who.listen) || null;
}

function onMicChunk(samples) {
  // Micro coupé : plus d'audio envoyé, les sessions restent ouvertes (message mute).
  if (live.muted) {
    document.querySelector(`.tile[data-id="${live.speakerId}"]`)?.classList.remove('is-talking');
    return;
  }
  const pcm = toPcm16(samples).buffer;
  for (const s of live.sessions) {
    if (s.state === 'prête' && s.ws.readyState === WebSocket.OPEN) {
      s.ws.send(pcm);
      s.sentAudioSeconds += samples.length / live.sampleRate;
    }
  }
  const talking = rms(samples) > 0.02;
  const now = performance.now();
  if (talking) live.lastTalk = now;
  document.querySelector(`.tile[data-id="${live.speakerId}"]`)
    ?.classList.toggle('is-talking', now - live.lastTalk < 300);
}

async function startLive() {
  const who = speaker();
  ensurePlayback();
  // Participant enrôlé : verrou biométrique à l'entrée, sauf jeton encore valable.
  // Invité non enrôlé : session directe, sans écran de lecture.
  if (needsLock(who) && !validToken(who.speakerId)) {
    const outcome = await openLock(who);
    if (outcome === 'cancel') return;
  }
  setLiveState('starting');
  live.muted = false;
  live.speakerId = who.id;
  live.sessions = [];
  try {
    live.capture = await openMic(onMicChunk);
  } catch (err) {
    toast(`Micro : ${err.message}`, 'error');
    setLiveState('idle');
    return;
  }
  live.sampleRate = live.capture.sampleRate;
  live.startedAt = performance.now();
  live.sessions = neededTargets(who).map((target) => openSession(who, target, live.sampleRate));
  live.tick = setInterval(updateClock, 250);
  renderAll();
}

async function stopLive() {
  if (live.state !== 'live' && live.state !== 'starting') return;
  live.muted = false;
  setLiveState('finishing');
  const capture = live.capture;
  live.capture = null;
  await capture?.close();
  for (const s of live.sessions) {
    if (s.ws.readyState === WebSocket.CONNECTING) {
      s.ws.close(1000);
      continue;
    }
    if (s.ws.readyState !== WebSocket.OPEN) continue;
    if (s.state === 'prête') {
      log(sessionLabel(s), '→', { type: 'stop' });
      s.ws.send(JSON.stringify({ type: 'stop' }));
      s.state = 'finalisation';
    } else if (!['finalisation', 'terminée', 'erreur'].includes(s.state)) {
      s.ws.close(1000); // pas encore prête : rien à finaliser
    }
  }
  renderSessions();
  if (live.sessions.every((s) => s.ws.readyState === WebSocket.CLOSED)) endLive();
}

function endLive() {
  if (live.state === 'idle') return;
  live.capture?.close();
  live.capture = null;
  clearInterval(live.tick);
  live.tick = null;
  document.querySelectorAll('.tile.is-talking').forEach((t) => t.classList.remove('is-talking'));
  setLiveState('idle');
  updateClock();
  renderAll();
}

function setLiveState(state) {
  live.state = state;
  const mic = $('#mic');
  const label = $('#mic-label');
  mic.setAttribute('aria-pressed', String(state === 'live' || state === 'starting'));
  mic.classList.toggle('is-busy', state === 'finishing' || state === 'starting');
  mic.disabled = state === 'finishing';
  label.textContent = {
    idle: 'Hors session',
    starting: 'Ouverture…',
    live: live.muted ? 'En direct · micro coupé' : 'En direct',
    finishing: 'Finalisation…',
  }[state];
  const mute = $('#mute');
  mute.disabled = state !== 'live';
  mute.setAttribute('aria-pressed', String(live.muted));
  mute.textContent = live.muted ? '🎙 Rouvrir le micro' : '🔇 Couper le micro';
  $('#speaking-as').disabled = state !== 'idle';
  $('#personal-microphone').disabled = state !== 'idle';
  for (const box of $('#vocabularies').querySelectorAll('input')) box.disabled = state !== 'idle';
  $('#vocabulary-definitions').disabled = state !== 'idle' || !room.vocabularies.length;
  renderParticipants();
}

// Micro coupé par l'utilisateur : les sessions restent ouvertes. "start" avant
// d'arrêter l'audio (l'API valide tout de suite la phrase en cours), "end"
// avant de le reprendre. Sans ce message, une session sans audio se ferme au
// bout de 20 s. onMicChunk lit live.muted : l'ordre message / audio est garanti.
function setMuted(muted) {
  if (live.state !== 'live' || live.muted === muted) return;
  live.muted = muted;
  sendControl({ type: 'mute', state: muted ? 'start' : 'end' });
  setLiveState(live.state);
}

function updateClock() {
  const clock = $('#clock');
  if (live.state === 'idle' || !live.startedAt) {
    clock.textContent = '0:00';
    return;
  }
  const elapsed = (performance.now() - live.startedAt) / 1000;
  const max = Math.min(...live.sessions.map((s) => s.maxSeconds || Infinity));
  clock.textContent = Number.isFinite(max) ? `${formatClock(elapsed)} / ${formatClock(max)}` : formatClock(elapsed);
}

// --- Rendu : grille ----------------------------------------------------------------
function renderGrid() {
  const grid = $('#grid');
  grid.replaceChildren();
  const who = speaker();
  const heard = listener();
  for (const p of room.participants) {
    const isSpeaker = p.id === who.id;
    const status = enrollment.get(p.speakerId)?.status;
    const tile = el('div', {
      class: `tile${isSpeaker ? ' is-speaker' : ''}${heard?.id === p.id ? ' is-listener' : ''}${playingTiles.get(p.id) ? ' is-playing' : ''}`,
      'data-id': p.id,
    },
    el('div', { class: 'avatar', style: `background:${colorFor(p.speakerId)}`, text: initials(p.name) }),
    el('div', { class: 'tile-name' },
      el('span', { text: p.name }),
      el('span', { class: 'muted', text: `${p.spoken.toUpperCase()} → ${p.listen.toUpperCase()}` })),
    el('div', { class: 'tile-badges' },
      isSpeaker ? el('span', { class: 'badge speak', text: '🎙 parle' }) : null,
      heard?.id === p.id ? el('span', { class: 'badge listen', text: '🎧 écoute' }) : null,
      status ? el('span', { class: `badge ${status.complete ? 'ok' : 'warn'}`, text: status.complete ? 'voix enrôlée' : 'non enrôlé' }) : null,
      isSpeaker && live.sessions.some((s) => s.speakerMismatch) ? el('span', { class: 'badge danger', text: '⚠ voix non reconnue' }) : null,
      isSpeaker && live.sessions.some((s) => s.lockStopped) ? el('span', { class: 'badge danger', text: '⚠ verrou non passé' }) : null,
      isSpeaker && live.muted ? el('span', { class: 'badge warn', text: '🔇 micro coupé' }) : null),
    el('div', { class: 'caption' }));
    grid.append(tile);
  }
  renderCaptions();
}

// Sous-titres : l'orateur voit sa transcription, chaque auditeur la traduction
// dans sa langue (ou la transcription s'il écoute dans la langue parlée).
function renderCaptions() {
  const sessions = live.sessions;
  const who = participantById(live.speakerId) || speaker();
  const any = sessions[0];
  for (const p of room.participants) {
    const caption = document.querySelector(`.tile[data-id="${p.id}"] .caption`);
    if (!caption) continue;
    caption.replaceChildren();
    if (!any) continue;
    let label;
    let committed;
    let pending;
    if (p.id === who.id || p.listen === any.source) {
      label = p.id === who.id ? `Transcription (${any.source})` : `Original (${any.source})`;
      committed = any.text.transcript;
      pending = any.text.transcript_pending;
    } else {
      const s = sessions.find((x) => x.target === p.listen);
      if (!s) continue;
      label = `Traduction (${s.target})${VOICED_TARGETS.has(s.target) ? '' : ' · texte seul'}`;
      committed = s.text.translation;
      pending = s.text.translation_pending;
    }
    if (!committed && !pending) continue;
    caption.append(
      el('span', { class: 'label', text: label }),
      el('span', {}, tail(committed, 160), committed && pending ? ' ' : '', pending ? el('span', { class: 'pending', text: tail(pending, 80) }) : null),
    );
  }
}

// --- Rendu : contrôles ----------------------------------------------------------------
function renderSelects() {
  const fill = (select, value, withNobody) => {
    select.replaceChildren(
      ...(withNobody ? [el('option', { value: '', text: '— personne (muet) —' })] : []),
      ...room.participants.map((p) => el('option', { value: p.id, text: `${p.name} (${p.spoken.toUpperCase()})` })),
    );
    select.value = value || '';
  };
  fill($('#speaking-as'), speaker().id, false);
  const listenSelect = $('#listening-as');
  listenSelect.replaceChildren(
    el('option', { value: '', text: '— personne (muet) —' }),
    ...room.participants.map((p) => el('option', { value: p.id, text: `${p.name} (écoute ${p.listen.toUpperCase()})` })),
  );
  listenSelect.value = listener()?.id || '';
}

// --- Rendu : panneau Participants ---------------------------------------------------------
function enrollmentLabel(p) {
  const entry = enrollment.get(p.speakerId);
  if (!entry) return { text: 'état de la voix…', cls: 'muted' };
  if (entry.error) return { text: `voix : ${entry.error}`, cls: 'warn' };
  const s = entry.status;
  if (s.complete) return { text: `voix enrôlée · ${s.language} · ${Math.round(s.seconds)} s`, cls: 'ok' };
  return { text: 'non enrôlé : voix de synthèse standard', cls: 'warn' };
}

function lockLabel(p) {
  if (!needsLock(p)) return null;
  const token = validToken(p.speakerId);
  return token
    ? { text: `verrou passé · jeton jusqu'à ${clockTime(unlockTokens.get(p.speakerId).expiresAt)}`, cls: 'ok' }
    : { text: 'verrou à passer', cls: 'warn' };
}

function renderParticipants() {
  const list = $('#participant-list');
  list.replaceChildren();
  const busy = live.state !== 'idle';
  for (const p of room.participants) {
    const label = enrollmentLabel(p);
    const complete = enrollment.get(p.speakerId)?.status?.complete;
    const lockState = lockLabel(p);
    list.append(el('li', { class: 'pitem' },
      el('div', { class: 'pitem-head' },
        el('strong', { text: p.name }),
        el('span', { class: 'muted', text: `parle ${langName(p.spoken)} · écoute ${langName(p.listen)}` })),
      el('div', { class: 'pitem-meta' }, el('code', { text: p.speakerId }), ' · ', el('span', { class: `badge ${label.cls}`, text: label.text }),
        lockState ? [' · ', el('span', { class: `badge ${lockState.cls}`, text: lockState.text })] : null),
      el('div', { class: 'pitem-actions' },
        el('button', { class: 'btn small', disabled: busy, onclick: () => openEnroll(p), text: complete ? 'Ré-enrôler' : 'Enrôler la voix' }),
        lockState ? el('button', { class: 'btn small', disabled: busy, onclick: () => openLock(p), text: 'Passer le verrou' }) : null,
        el('button', { class: 'btn small danger', disabled: busy, onclick: () => deleteVoice(p), text: 'Supprimer ma voix' }),
        el('button', { class: 'btn small ghost', onclick: () => refreshEnrollment(p), text: '↻' }),
        el('button', { class: 'btn small ghost', disabled: busy, onclick: () => openParticipantDialog(p), text: 'Modifier' }),
        el('button', { class: 'btn small ghost', disabled: busy || room.participants.length <= 1, onclick: () => removeParticipant(p), text: 'Retirer' }))));
  }
  $('#add-participant').disabled = busy;
}

const percent = (x) => `${Math.round(x * 100)} %`;

// Vérification de la voix telle que reçue : similarité du dernier contrôle
// face au seuil, compte d'écarts consécutifs avant coupure, part des
// contrôles en écart.
function verifySummary(s) {
  const { last, checks, below } = s.verify;
  if (!last) {
    // Verrou passé : plus aucune vérification de la voix pendant la session.
    if (s.biometricLock === 'unlocked' || s.lockStopped) return null;
    return apiConfig?.imitation_mode === 'own_voice' && s.sentences && s.biometricLock !== undefined
      ? 'scores non communiqués par l\'API (VOICE_VERIFY_SHOW_SCORES=1 côté API)' : null;
  }
  const parts = [];
  if (typeof last.score === 'number') parts.push(`similarité ${percent(last.score)} (seuil ${percent(last.threshold)})`);
  else if (!checks) parts.push('pas encore assez de parole');
  if (last.consecutive_needed) parts.push(`écarts de suite ${last.consecutive ?? 0}/${last.consecutive_needed}`);
  if (checks) parts.push(`${percent(below / checks)} des contrôles en écart (${below}/${checks})`);
  if (last.mode && last.mode !== 'enforce') parts.push(`mode ${last.mode}`);
  return parts.join(' · ');
}

// --- Rendu : panneau Sessions -----------------------------------------------------------
function renderSessions() {
  const box = $('#session-list');
  const sessions = live.sessions;
  if (!sessions.length) {
    box.replaceChildren(el('p', { class: 'hint', text: 'Aucune session. Activez le micro pour en ouvrir.' }));
    return;
  }
  box.replaceChildren(...sessions.map((s) => {
    const avg = s.delays.length ? Math.round(s.delays.reduce((a, b) => a + b, 0) / s.delays.length) : null;
    const r = s.result;
    const stateClass = { prête: 'ready', erreur: 'error', terminée: 'done' }[s.state] || '';
    const rows = [
      ['Orateur', `${s.speakerName} · ${s.speakerId}`],
      ['Vocabulaires', s.vocabularies.length ? `${s.vocabularies.join(' → ')}${s.vocabularyDefinitions ? ' · définitions' : ''}` : null],
      ['Prête en', s.readyMs !== null ? `${s.readyMs} ms` : null],
      ['biometric_lock', s.readyMs === null || apiConfig?.imitation_mode !== 'own_voice' ? null : ({
        unlocked: 'unlocked · voix imitée toute la session, sans vérification',
        missing: 'missing · pas de jeton',
        invalid: 'invalid · jeton expiré ou d\'un autre locuteur',
      }[s.biometricLock] ?? (s.biometricLock || 'absent · locuteur non enrôlé, voix de synthèse'))],
      ['Verrou', s.lockStopped ? '⚠ verrou non passé : voix de synthèse pour toute la session' : null],
      ['voice_gate', s.voiceGate === undefined ? (s.personalMicrophone && s.readyMs !== null ? 'absent' : null)
        : (s.voiceGate ? 'true · seule la voix enrôlée est transcrite' : 'false · pas de voix enrôlée ou verrou pas passé')],
      ['max_seconds', s.maxSeconds],
      ['Audio envoyé', `${s.sentAudioSeconds.toFixed(1)} s`],
      ['Phrases reçues', s.sentences],
      ['Voix de l\'orateur', s.sentences ? `${s.imitated} / ${s.sentences} (imitation_applied)` : null],
      ['Vérification voix', s.speakerMismatch ? '⚠ voix différente de l\'enrôlement : imitation arrêtée' : null],
      ['Détection d\'écart', verifySummary(s)],
      ['delay_ms', avg !== null ? `moy. ${avg} · max ${Math.max(...s.delays)}` : null],
      ['Erreur', s.error],
    ];
    if (r) {
      rows.push(
        ['recording_seconds', r.recording_seconds],
        ['live_sentence_delay_ms', r.live_sentence_delay_ms ? JSON.stringify(r.live_sentence_delay_ms) : null],
        ['voice_model', r.voice_model],
        ['imitation_applied', r.imitation_applied === undefined ? null : String(r.imitation_applied)],
        ['Similarité min.', typeof r.speaker_verification?.score === 'number'
          ? `${percent(r.speaker_verification.score)} sur ${r.speaker_verification.checks ?? '?'} contrôles` : null],
        ['live_playback', r.live_playback ? JSON.stringify(r.live_playback) : null],
        ['Avertissements', [r.translation_error, r.tts_error, r.imitation_error].filter(Boolean).join(' · ') || null],
        ['Offre', r.plan ? `${r.plan} · ${r.max_session_seconds} s` : null],
      );
    }
    return el('div', { class: `session${s.speakerMismatch || s.lockStopped ? ' is-mismatch' : ''}` },
      el('h3', {}, el('span', { text: sessionLabel(s) }),
        el('span', {},
          s.speakerMismatch ? el('span', { class: 'state warn', text: 'voix non reconnue' }) : null,
          s.lockStopped ? el('span', { class: 'state warn', text: 'verrou non passé' }) : null,
          ' ', el('span', { class: `state ${stateClass}`, text: s.state }))),
      el('dl', {}, rows.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => [el('dt', { text: k }), el('dd', { text: String(v) })])),
      r?.output_url ? el('p', {},
        el('a', { href: r.output_url, target: '_blank', rel: 'noopener', text: 'Piste traduite entière' }),
        r.tts_output_url && r.tts_output_url !== r.output_url ? [' · ', el('a', { href: r.tts_output_url, target: '_blank', rel: 'noopener', text: 'voix de synthèse seule' })] : null,
        el('span', { class: 'hint', text: ' (lien valable 1 h)' })) : null,
      r ? el('details', {}, el('summary', { class: 'hint', text: 'Résultat brut' }), el('pre', { class: 'log', text: JSON.stringify(r, null, 2) })) : null);
  }));
}

// --- Rendu : panneau Phrases ------------------------------------------------------------
function renderSentence(entry) {
  const list = $('#sentence-list');
  list.append(el('li', {},
    el('div', { class: 'meta' },
      el('strong', { text: `#${entry.index ?? '?'}` }),
      el('span', { text: entry.session }),
      el('span', { text: entry.speakerName }),
      entry.delayMs !== undefined ? el('span', { text: `${entry.delayMs} ms` }) : null,
      el('span', { class: entry.imitation ? 'badge ok' : 'badge warn', text: entry.imitation ? 'voix de l\'orateur' : 'voix standard' }),
      entry.check ? el('span', {
        class: `badge ${entry.check.below ? 'danger' : 'ok'}`,
        title: `Similarité avec l'enrôlement, seuil ${percent(entry.check.threshold)}`,
        text: `similarité ${percent(entry.check.score)}${entry.check.below ? ` · écart ${entry.check.consecutive}/${entry.check.consecutive_needed}` : ''}`,
      }) : null,
      entry.rate ? el('span', { text: `${entry.rate / 1000} kHz` }) : null,
      entry.heard ? el('span', { class: 'badge listen', text: 'diffusée' }) : null),
    el('div', { text: entry.text }),
    el('audio', { controls: true, preload: 'none', src: entry.url, style: 'width:100%;height:30px;margin-top:4px' })));
  list.lastElementChild.scrollIntoView({ block: 'nearest' });
}

// --- Bandeau d'avertissements ------------------------------------------------------------
function renderBanner() {
  const notes = [];
  const mismatch = live.sessions.find((s) => s.speakerMismatch);
  if (mismatch) {
    notes.push(el('strong', { text: `⚠ Voix de ${mismatch.speakerName} différente de son enrôlement : l'imitation est arrêtée, les traductions sont lues avec la voix de synthèse jusqu'à la fin de la session.` }));
  }
  const unlocked = live.sessions.find((s) => s.lockStopped);
  if (unlocked) {
    notes.push(el('strong', { text: `⚠ ${unlocked.speakerName} n'a pas passé le verrou biométrique : toute la session est lue avec la voix de synthèse. Fermez la session, passez le verrou, puis rouvrez-la.` }));
  }
  if (!window.isSecureContext) {
    notes.push('Page non sécurisée : le navigateur refusera le micro. Ouvrez-la via http://localhost (tunnel SSH) ou en HTTPS.');
  }
  if (apiConfig && apiConfig.imitation_mode !== 'own_voice') {
    notes.push(`L'API est en mode « ${apiConfig.imitation_mode} » : la traduction n'est pas lue avec la voix de l'orateur, l'enrôlement est indisponible.`);
  }
  const who = speaker();
  const status = enrollment.get(who.speakerId)?.status;
  if (apiConfig?.imitation_mode === 'own_voice' && status && !status.complete) {
    notes.push(`${who.name} n'est pas enrôlé : ses traductions seront lues avec la voix de synthèse standard, sans verrou biométrique.`);
  }
  if (live.state === 'idle' && needsLock(who) && !validToken(who.speakerId)) {
    notes.push(`${who.name} est enrôlé : le verrou biométrique lui sera demandé à l'ouverture du micro (lecture de 3 à 4 phrases).`);
  }
  if (room.personalMicrophone) {
    notes.push('Micro personnel (personal_microphone) : seule la voix enrôlée de l\'orateur sera transcrite. À ne jamais utiliser pour un micro de salle partagé.');
  }
  for (const vocab of vocabularies.filter((v) => room.vocabularies.includes(v.name))) {
    if (vocab.language && vocab.language !== who.spoken) {
      notes.push(`Le vocabulaire « ${vocab.name} » est prévu pour ${langName(vocab.language)}, ${who.name} parle ${langName(who.spoken)} : peu de sigles seront corrigés.`);
    }
  }
  const targets = neededTargets(who).filter(Boolean);
  const silent = targets.filter((t) => !VOICED_TARGETS.has(t));
  if (silent.length) notes.push(`Traduction en texte seul (pas de voix) pour : ${silent.join(', ')}.`);
  if (targets.length > 1) notes.push(`${targets.length} sessions seront ouvertes (${targets.join(', ')}) : chacune occupe un worker de traduction.`);
  const banner = $('#banner');
  banner.hidden = !notes.length;
  banner.replaceChildren(...notes.flatMap((n, i) => (i ? [el('br'), n] : [n])));
}

function renderAll() {
  renderSelects();
  renderGrid();
  renderParticipants();
  renderSessions();
  renderBanner();
}

// --- Voix : état, suppression -------------------------------------------------------------
async function refreshEnrollment(p) {
  try {
    const response = await fetch(`voice/${encodeURIComponent(p.speakerId)}`);
    if (response.ok) enrollment.set(p.speakerId, { status: await response.json() });
    else enrollment.set(p.speakerId, { error: await errorText(response) });
  } catch (err) {
    enrollment.set(p.speakerId, { error: err.message });
  }
  renderParticipants();
  renderGrid();
  renderBanner();
}

async function deleteVoice(p) {
  if (!confirm(`Supprimer toute la voix conservée de ${p.name} (${p.speakerId}) : enrôlement et enregistrements de ses sessions ?`)) return;
  try {
    const response = await fetch(`voice/${encodeURIComponent(p.speakerId)}`, { method: 'DELETE' });
    if (!response.ok) throw new Error(await errorText(response));
    enrollment.set(p.speakerId, { status: await response.json() });
    unlockTokens.delete(p.speakerId);
    toast(`Voix de ${p.name} supprimée.`, 'ok');
  } catch (err) {
    toast(`Suppression impossible : ${err.message}`, 'error');
  }
  renderAll();
}

// --- Participants : ajout, modification, retrait ---------------------------------------------
function fillLanguageSelect(select, codes, value) {
  select.replaceChildren(...codes.map((c) => el('option', { value: c, text: `${langName(c)} (${c})` })));
  select.value = value;
}

let editing = null;
function openParticipantDialog(p = null) {
  editing = p;
  const form = $('#participant-form');
  $('#participant-dialog-title').textContent = p ? `Modifier ${p.name}` : 'Nouveau participant';
  form.name.value = p?.name || `Participant ${room.participants.length + 1}`;
  form.speakerId.value = p?.speakerId || randomSpeakerId();
  fillLanguageSelect(form.spoken, SOURCE_LANGUAGES, p?.spoken || 'en');
  fillLanguageSelect(form.listen, TARGET_LANGUAGES, p?.listen || p?.spoken || 'en');
  $('#participant-dialog').showModal();
}

$('#participant-dialog').addEventListener('close', () => {
  if ($('#participant-dialog').returnValue !== 'save') return;
  const form = $('#participant-form');
  const speakerId = form.speakerId.value.trim();
  if (!SPEAKER_ID_PATTERN.test(speakerId)) return toast('Identifiant invalide : 1 à 64 caractères A-Z a-z 0-9 _ -', 'error');
  if (room.participants.some((x) => x !== editing && x.speakerId === speakerId)) return toast('Cet identifiant est déjà utilisé dans la salle.', 'error');
  const values = { name: form.name.value.trim() || 'Sans nom', speakerId, spoken: form.spoken.value, listen: form.listen.value };
  if (editing) Object.assign(editing, values);
  else {
    const p = { id: `p${Date.now().toString(36)}`, ...values };
    room.participants.push(p);
    editing = p;
  }
  saveRoom();
  renderAll();
  refreshEnrollment(editing);
});

function removeParticipant(p) {
  if (!confirm(`Retirer ${p.name} de la salle ? (Sa voix éventuellement enrôlée reste sur le serveur.)`)) return;
  room.participants = room.participants.filter((x) => x !== p);
  if (room.speakingAs === p.id) room.speakingAs = room.participants[0].id;
  if (room.listeningAs === p.id) room.listeningAs = '';
  saveRoom();
  renderAll();
}

// --- Enrôlement ------------------------------------------------------------------------------
const enroll = { participant: null, capture: null, downsampler: null, startedAt: 0, tick: null, blob: null, previewUrl: null, seconds: 0 };

function enrollMessage(text, kind = '') {
  const box = $('#enroll-message');
  box.hidden = !text;
  box.className = `message ${kind}`;
  box.textContent = text || '';
}

async function openEnroll(p) {
  enroll.participant = p;
  enroll.blob = null;
  $('#enroll-name').textContent = p.name;
  $('#enroll-language').textContent = langName(p.spoken);
  $('#enroll-consent').checked = false;
  $('#enroll-record').disabled = true;
  $('#enroll-upload').disabled = true;
  $('#enroll-timer').textContent = '0:00';
  $('#enroll-preview').hidden = true;
  $('#enroll-sentences').replaceChildren(el('li', { class: 'muted', text: 'Chargement des phrases…' }));
  enrollMessage('');
  $('#enroll-dialog').showModal();

  let count = enrollment.get(p.speakerId)?.status?.sentences;
  if (!count) {
    await refreshEnrollment(p);
    count = enrollment.get(p.speakerId)?.status?.sentences || 25;
  }
  $('#enroll-count').textContent = count;
  try {
    // GET /api/speech-translation/corpus : les phrases mêmes que le verrou
    // biométrique tirera ensuite.
    const response = await fetch(`corpus/${p.spoken}`);
    if (!response.ok) throw new Error(await errorText(response));
    const lines = (await response.json()).sentences.slice(0, count);
    $('#enroll-sentences').replaceChildren(...lines.map((line) => el('li', { dir: 'auto', text: line })));
  } catch (err) {
    $('#enroll-sentences').replaceChildren();
    enrollMessage(`Corpus indisponible pour ${p.spoken} : ${err.message}`, 'error');
  }
  const error = enrollment.get(p.speakerId)?.error;
  if (error) enrollMessage(`L'API refuse l'enrôlement pour cette clé : ${error}`, 'error');
}

$('#enroll-consent').addEventListener('change', (e) => {
  $('#enroll-record').disabled = !e.target.checked && !enroll.capture;
  $('#enroll-upload').disabled = !e.target.checked || !enroll.blob;
});

$('#enroll-record').addEventListener('click', async () => {
  if (enroll.capture) return stopEnrollRecording();
  enrollMessage('');
  enroll.blob = null;
  $('#enroll-upload').disabled = true;
  $('#enroll-preview').hidden = true;
  try {
    let downsampler = null;
    enroll.capture = await openMic((samples) => {
      if (!downsampler) return;
      downsampler.push(samples);
      $('#enroll-level').style.width = `${Math.min(100, rms(samples) * 400)}%`;
    }, { raw: true });
    downsampler = new Downsampler(enroll.capture.sampleRate, ENROLL_SAMPLE_RATE);
    enroll.downsampler = downsampler;
  } catch (err) {
    enroll.capture = null;
    enrollMessage(`Micro : ${err.message}`, 'error');
    return;
  }
  enroll.startedAt = performance.now();
  $('#enroll-record').textContent = '■ Arrêter';
  enroll.tick = setInterval(() => {
    const seconds = (performance.now() - enroll.startedAt) / 1000;
    $('#enroll-timer').textContent = formatClock(seconds);
    if (seconds >= ENROLL_MAX_SECONDS) stopEnrollRecording();
  }, 250);
});

async function stopEnrollRecording() {
  clearInterval(enroll.tick);
  const capture = enroll.capture;
  enroll.capture = null;
  await capture?.close();
  $('#enroll-level').style.width = '0';
  $('#enroll-record').textContent = '● Recommencer';
  $('#enroll-record').disabled = !$('#enroll-consent').checked;
  const d = enroll.downsampler;
  if (!d || !d.length) return;
  enroll.seconds = d.length / ENROLL_SAMPLE_RATE;
  enroll.blob = encodeWav(d.chunks, d.length, ENROLL_SAMPLE_RATE);
  enroll.downsampler = null;
  if (enroll.previewUrl) URL.revokeObjectURL(enroll.previewUrl);
  enroll.previewUrl = URL.createObjectURL(enroll.blob);
  const preview = $('#enroll-preview');
  preview.src = enroll.previewUrl;
  preview.hidden = false;
  if (enroll.seconds < ENROLL_MIN_SECONDS) {
    enrollMessage(`Enregistrement trop court (${enroll.seconds.toFixed(1)} s) : ${ENROLL_MIN_SECONDS} s minimum. Lisez toutes les phrases.`, 'error');
    enroll.blob = null;
  } else {
    enrollMessage(`${enroll.seconds.toFixed(1)} s enregistrées (${(enroll.blob.size / 1048576).toFixed(1)} Mo). Réécoutez, puis envoyez.`);
  }
  $('#enroll-upload').disabled = !enroll.blob || !$('#enroll-consent').checked;
}

$('#enroll-upload').addEventListener('click', async () => {
  const p = enroll.participant;
  if (!p || !enroll.blob || !$('#enroll-consent').checked) return;
  $('#enroll-upload').disabled = true;
  enrollMessage('Envoi de l\'enrôlement…');
  try {
    const query = new URLSearchParams({ language: p.spoken, consent: 'true' });
    const response = await fetch(`voice/${encodeURIComponent(p.speakerId)}?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: enroll.blob,
    });
    if (!response.ok) throw new Error(`${response.status} · ${await errorText(response)}`);
    const status = await response.json();
    enrollment.set(p.speakerId, { status });
    log('voix', '←', status);
    enrollMessage(`Voix enrôlée : ${status.sentences} phrases, ${status.language}, ${Math.round(status.seconds)} s, complete = ${status.complete}.`, 'ok');
    renderAll();
  } catch (err) {
    enrollMessage(`Échec de l'enrôlement : ${err.message}`, 'error');
    $('#enroll-upload').disabled = false;
  }
});

$('#enroll-cancel').addEventListener('click', () => $('#enroll-dialog').close());
$('#enroll-dialog').addEventListener('close', () => {
  if (enroll.capture) {
    clearInterval(enroll.tick);
    enroll.capture.close();
    enroll.capture = null;
  }
  $('#enroll-record').textContent = '● Enregistrer';
  $('#enroll-preview').pause();
});

// --- Verrou biométrique à l'entrée de la salle ------------------------------------------------
// 1. POST /lock/:speakerId quand le locuteur appuie sur « Enregistrer » : les
//    phrases ne s'affichent qu'une fois le micro lancé, jamais avant ;
// 2. POST /lock/:speakerId/:challengeId avec la lecture (WAV brut) ;
// 3. réussi : unlock_token, ajouté au start des sessions de ce locuteur.
// Raté : nouvelles phrases à chaque essai (3 par défi), puis nouveau défi.
const LOCK_REASONS = {
  text_mismatch: 'Lisez bien toutes les phrases affichées, en entier.',
  voice_too_short: 'Lisez les phrases en entier, sans couper l\'enregistrement trop tôt.',
  voice_mismatch: 'Votre voix n\'a pas été reconnue. Rapprochez-vous du micro et réessayez.',
  synthetic_voice: 'La lecture doit être faite de vive voix.',
};

const lock = {
  participant: null,
  challenge: null, // { id, sentences, attemptsLeft, expiresAt }
  capture: null,
  downsampler: null,
  startedAt: 0,
  tick: null,
  busy: false,
  outcome: 'cancel', // 'unlocked' | 'skip' | 'cancel'
  resolve: null,
};

function lockMessage(text, kind = '') {
  const box = $('#lock-message');
  box.hidden = !text;
  box.className = `message ${kind}`;
  box.textContent = text || '';
}

function hideLockSentences(text) {
  $('#lock-sentences').replaceChildren(el('li', { class: 'muted', text }));
}

function lockAttempts() {
  const c = lock.challenge;
  $('#lock-attempts').textContent = c ? `${c.attemptsLeft} essai${c.attemptsLeft > 1 ? 's' : ''} sur ce défi` : '';
}

function setLockButton(text, disabled = false) {
  $('#lock-record').textContent = text;
  $('#lock-record').disabled = disabled;
}

// Rend 'unlocked', 'skip' (session sans jeton, voix de synthèse) ou 'cancel'.
function openLock(p) {
  return new Promise((resolve) => {
    lock.participant = p;
    lock.challenge = null;
    lock.outcome = 'cancel';
    lock.resolve = resolve;
    $('#lock-name').textContent = p.name;
    $('#lock-who').textContent = p.name;
    $('#lock-language').textContent = langName(enrollment.get(p.speakerId)?.status?.language || p.spoken);
    $('#lock-timer').textContent = '0:00';
    hideLockSentences('Les phrases s\'afficheront au début de l\'enregistrement.');
    lockAttempts();
    lockMessage('');
    setLockButton('● Enregistrer');
    $('#lock-skip').hidden = live.state !== 'idle' || speaker() !== p;
    $('#lock-dialog').showModal();
  });
}

async function newChallenge(p) {
  const response = await fetch(`lock/${encodeURIComponent(p.speakerId)}`, { method: 'POST' });
  if (!response.ok) {
    const detail = await errorText(response);
    if (response.status === 409) throw new Error(`${detail} (enrôlez d'abord la voix)`);
    if (response.status === 429) throw new Error('Trop de requêtes : attendez quelques secondes.');
    throw new Error(`${response.status} · ${detail}`);
  }
  const data = await response.json();
  log('verrou', '←', data);
  lock.challenge = {
    id: data.challenge_id,
    sentences: data.sentences,
    attemptsLeft: data.attempts_left,
    expiresAt: Date.now() + data.expires_in * 1000,
  };
}

async function startLockReading() {
  const p = lock.participant;
  lockMessage('');
  lock.busy = true;
  setLockButton('● Enregistrer', true);
  try {
    if (!lock.challenge || lock.challenge.expiresAt <= Date.now()) await newChallenge(p);
    let downsampler = null;
    // Même réglage qu'à l'enrôlement : sans traitement du navigateur, que le
    // détecteur de voix de synthèse prendrait pour un deepfake.
    lock.capture = await openMic((samples) => {
      if (!downsampler) return;
      downsampler.push(samples);
      $('#lock-level').style.width = `${Math.min(100, rms(samples) * 400)}%`;
    }, { raw: true });
    downsampler = new Downsampler(lock.capture.sampleRate, ENROLL_SAMPLE_RATE);
    lock.downsampler = downsampler;
    // Fenêtre fermée pendant l'ouverture du micro : on le referme.
    if (!$('#lock-dialog').open) {
      await stopLockCapture();
      return;
    }
  } catch (err) {
    lock.capture = null;
    lockMessage(`Verrou indisponible : ${err.message}`, 'error');
    setLockButton('● Enregistrer');
    return;
  } finally {
    lock.busy = false;
  }
  // Phrases affichées seulement maintenant, micro lancé. dir=auto : de droite
  // à gauche pour l'arabe, l'hébreu, le persan, l'ourdou.
  $('#lock-sentences').replaceChildren(...lock.challenge.sentences.map((text) => el('li', { dir: 'auto', text })));
  lockAttempts();
  lock.startedAt = performance.now();
  setLockButton('■ Terminer');
  lock.tick = setInterval(() => {
    const seconds = (performance.now() - lock.startedAt) / 1000;
    $('#lock-timer').textContent = formatClock(seconds);
    if (seconds >= LOCK_MAX_SECONDS) finishLockReading();
  }, 250);
}

async function stopLockCapture() {
  clearInterval(lock.tick);
  lock.tick = null;
  const capture = lock.capture;
  lock.capture = null;
  await capture?.close();
  $('#lock-level').style.width = '0';
  const d = lock.downsampler;
  lock.downsampler = null;
  return d;
}

async function finishLockReading() {
  if (!lock.capture) return;
  const d = await stopLockCapture();
  const seconds = d ? d.length / ENROLL_SAMPLE_RATE : 0;
  if (seconds < LOCK_MIN_SECONDS) {
    lockMessage(`Lecture trop courte (${seconds.toFixed(1)} s) : lisez toutes les phrases, puis « Terminer ».`, 'error');
    setLockButton('● Recommencer');
    return;
  }
  const p = lock.participant;
  const c = lock.challenge;
  lock.busy = true;
  setLockButton('Vérification…', true);
  lockMessage('Vérification de la lecture (texte, voix, voix de synthèse)…');
  hideLockSentences('Lecture envoyée.');
  try {
    const response = await fetch(`lock/${encodeURIComponent(p.speakerId)}/${encodeURIComponent(c.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: encodeWav(d.chunks, d.length, ENROLL_SAMPLE_RATE),
    });
    if (response.status === 404) {
      lock.challenge = null;
      throw new Error('Défi expiré ou sans essai restant : un nouveau sera tiré au prochain enregistrement.');
    }
    if (response.status === 503) {
      // L'essai est compté ; les phrases restent les mêmes.
      c.attemptsLeft -= 1;
      if (c.attemptsLeft <= 0) lock.challenge = null;
      throw new Error('La lecture n\'a pas pu être vérifiée (serveur chargé) : réessayez dans quelques secondes. L\'essai est compté.');
    }
    if (!response.ok) throw new Error(`${response.status} · ${await errorText(response)}`);
    const data = await response.json();
    log('verrou', '←', data.unlocked ? { ...data, unlock_token: '…' } : data);
    if (data.unlocked) {
      unlockTokens.set(p.speakerId, { token: data.unlock_token, expiresAt: Date.now() + data.expires_in * 1000 });
      lock.outcome = 'unlocked';
      toast(`${p.name} : verrou passé, jeton valable jusqu'à ${clockTime(Date.now() + data.expires_in * 1000)}.`, 'ok');
      $('#lock-dialog').close();
      renderAll();
      return;
    }
    const heard = data.reason === 'text_mismatch' && data.heard ? ` Compris : « ${data.heard} ».` : '';
    const hint = `${LOCK_REASONS[data.reason] || data.reason}${heard}`;
    if (data.attempts_left > 0 && data.sentences) {
      // Nouvelles phrases : les précédentes ne sont plus acceptées.
      c.sentences = data.sentences;
      c.attemptsLeft = data.attempts_left;
      lockMessage(`${hint} De nouvelles phrases s'afficheront au prochain enregistrement.`, 'error');
    } else {
      lock.challenge = null;
      lockMessage(`${hint} Plus d'essai sur ce défi : un nouveau sera tiré au prochain enregistrement.`, 'error');
    }
  } catch (err) {
    lockMessage(err.message, 'error');
  } finally {
    lock.busy = false;
  }
  hideLockSentences('Les phrases s\'afficheront au début de l\'enregistrement.');
  lockAttempts();
  setLockButton('● Réessayer');
}

$('#lock-record').addEventListener('click', () => {
  if (lock.busy) return;
  if (lock.capture) finishLockReading();
  else startLockReading();
});
$('#lock-cancel').addEventListener('click', () => $('#lock-dialog').close());
$('#lock-skip').addEventListener('click', () => {
  lock.outcome = 'skip';
  $('#lock-dialog').close();
});
$('#lock-dialog').addEventListener('close', () => {
  if (lock.capture) stopLockCapture();
  const resolve = lock.resolve;
  lock.resolve = null;
  resolve?.(lock.outcome);
});

// --- Câblage -------------------------------------------------------------------------------
$('#mic').addEventListener('click', () => {
  if (live.state === 'idle') startLive();
  else stopLive();
});

$('#mute').addEventListener('click', () => setMuted(!live.muted));

$('#personal-microphone').checked = room.personalMicrophone;
$('#personal-microphone').addEventListener('change', (e) => {
  room.personalMicrophone = e.target.checked;
  saveRoom();
  renderBanner();
});

$('#playback-markers').checked = room.playbackMarkers;
$('#playback-markers').addEventListener('change', (e) => {
  room.playbackMarkers = e.target.checked;
  saveRoom();
});

$('#speaking-as').addEventListener('change', (e) => {
  room.speakingAs = e.target.value;
  saveRoom();
  renderAll();
});

$('#vocabularies').addEventListener('change', (e) => {
  const { value, checked } = e.target;
  room.vocabularies = room.vocabularies.filter((name) => name !== value);
  if (checked) room.vocabularies.push(value);
  saveRoom();
  renderVocabularies();
  renderBanner();
});

$('#vocabulary-definitions').addEventListener('change', (e) => {
  room.vocabularyDefinitions = e.target.checked;
  saveRoom();
});

$('#listening-as').addEventListener('change', (e) => {
  room.listeningAs = e.target.value;
  saveRoom();
  // Les phrases déjà programmées pour l'ancien auditeur sont coupées.
  stopPlayback();
  renderGrid();
});

$('#volume').value = room.volume;
$('#volume').addEventListener('input', (e) => {
  room.volume = Number(e.target.value);
  if (playback.gain) playback.gain.gain.value = room.volume;
  saveRoom();
});

$('#add-participant').addEventListener('click', () => openParticipantDialog());
$('#clear-log').addEventListener('click', () => {
  logLines.length = 0;
  $('#log').textContent = '';
});

document.querySelectorAll('.tabs button').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
    document.querySelectorAll('.tab-body').forEach((body) => { body.hidden = body.dataset.panel !== tab.dataset.tab; });
  });
});

window.addEventListener('beforeunload', () => {
  for (const s of live.sessions) {
    if (s.ws.readyState === WebSocket.OPEN) s.ws.close(1000);
  }
});

async function init() {
  saveRoom();
  renderAll();
  try {
    const response = await fetch('config');
    const data = await response.json();
    apiConfig = data.api_config;
    const host = new URL(data.api_url).host;
    $('#api-info').textContent = apiConfig ? `${host} · ${apiConfig.imitation_mode}` : `${host} · injoignable`;
  } catch {
    $('#api-info').textContent = 'serveur local injoignable';
  }
  await loadLanguages();
  await loadVocabularies();
  renderBanner();
  await Promise.all(room.participants.map(refreshEnrollment));
}

// Langues proposées par l'API (GET /api/speech-translation/voices) :
// source_languages (parlées), target_languages (traduction), voice_languages
// (traduction lue à voix haute ; les autres en texte seul).
async function loadLanguages() {
  try {
    const response = await fetch('voices');
    if (!response.ok) throw new Error(await errorText(response));
    const data = await response.json();
    if (Array.isArray(data.source_languages) && data.source_languages.length) SOURCE_LANGUAGES = data.source_languages;
    if (Array.isArray(data.target_languages) && data.target_languages.length) TARGET_LANGUAGES = data.target_languages;
    if (Array.isArray(data.voice_languages)) VOICED_TARGETS = new Set(data.voice_languages);
  } catch (err) {
    log('langues', '!', `listes par défaut : ${err.message}`);
  }
}

// Une case par vocabulaire, avec son rang de priorité une fois coché.
function renderVocabularies() {
  const idle = live.state === 'idle';
  $('#vocabularies').replaceChildren(
    ...(vocabularies.length ? [] : [el('span', { text: '— aucun —' })]),
    ...vocabularies.map((v) => {
      const rank = room.vocabularies.indexOf(v.name);
      const box = el('input', { type: 'checkbox', value: v.name });
      box.checked = rank >= 0;
      box.disabled = !idle;
      const label = `${rank >= 0 ? `${rank + 1}. ` : ''}${v.name}${v.language ? ` (${v.language})` : ''} · ${v.terms} sigles`;
      return el('label', { class: 'row-inline' }, [box, label]);
    }),
  );
  $('#vocabulary-definitions').checked = room.vocabularyDefinitions;
  $('#vocabulary-definitions').disabled = !idle || !room.vocabularies.length;
}

// Vocabulaires métier proposés par l'API ; ceux gardés dans la salle sont
// oubliés s'ils n'existent plus (l'API refuserait la session : 400).
async function loadVocabularies() {
  try {
    const response = await fetch('vocabularies');
    if (!response.ok) throw new Error(await errorText(response));
    vocabularies = (await response.json()).vocabularies || [];
  } catch (err) {
    vocabularies = [];
    log('vocabulaires', '!', err.message);
  }
  room.vocabularies = room.vocabularies.filter((name) => vocabularies.some((v) => v.name === name));
  renderVocabularies();
  saveRoom();
}

init();
