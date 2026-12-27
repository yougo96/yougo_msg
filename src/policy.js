// Règles de navigation, de fenêtres, de permissions et de veille des messageries. Fonctions pures, testées dans test/.

// `hosts` contient des suffixes de domaine : 'facebook.com' couvre www.facebook.com, pas evilfacebook.com.
function hostMatches(hostname, hosts = []) {
  const host = hostname.toLowerCase();
  return hosts.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function parse(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

// Liens de redirection des services vers l'extérieur : on ouvre directement la vraie destination.
const LINK_SHIMS = {
  'l.facebook.com': 'u',
  'lm.facebook.com': 'u',
  'l.messenger.com': 'u',
  'l.instagram.com': 'u',
  'www.google.com': 'q', // https://www.google.com/url?q=…
};

function unwrapLink(url) {
  const parsed = parse(url);
  const param = parsed && LINK_SHIMS[parsed.hostname];
  if (!param || (parsed.hostname === 'www.google.com' && parsed.pathname !== '/url')) return url;
  const target = parse(parsed.searchParams.get(param) ?? '');
  return target && ['http:', 'https:'].includes(target.protocol) ? target.href : url;
}

// Liens qu'on accepte de confier au système (navigateur, client mail, téléphone).
function canOpenExternally(url) {
  const parsed = parse(url);
  return Boolean(parsed) && ['http:', 'https:', 'mailto:', 'tel:'].includes(parsed.protocol);
}

function rewriteFor(service, url) {
  for (const [pattern, target] of service.rewrites ?? []) if (pattern.test(url)) return target;
  return null;
}

// Navigation de la page principale d'une vue : 'allow', 'external' (navigateur), 'block' ou { rewrite: url }.
function navigationDecision(service, url) {
  const rewrite = rewriteFor(service, url);
  if (rewrite) return { rewrite };
  const parsed = parse(url);
  if (!parsed) return 'block';
  if (parsed.protocol === 'about:') return 'allow';
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return canOpenExternally(url) ? 'external' : 'block';
  return hostMatches(parsed.hostname, service.hosts) ? 'allow' : 'external';
}

// window.open d'une page : 'window' (fenêtre de l'app, session du compte), 'external', 'blank' ou 'deny'.
// 'blank' : about:blank, que la page remplit ensuite ; on décidera à sa première vraie navigation.
function popupDecision(service, url) {
  if (!url || url === 'about:blank') return 'blank';
  if ((service.popups ?? []).some((pattern) => pattern.test(url))) return 'window';
  return canOpenExternally(url) ? 'external' : 'deny';
}

// Permissions accordées aux messageries, et seulement sur leurs domaines.
const ALLOWED_PERMISSIONS = new Set([
  'notifications',
  'media', // micro et caméra pour les appels
  'display-capture', // partage d'écran (nom utilisé à partir d'Electron 45)
  'speaker-selection',
  'clipboard-sanitized-write',
  'fullscreen',
  'storage-access',
  'top-level-storage-access',
  'persistent-storage', // WhatsApp la demande : protège ses données (donc la session) de l'éviction
]);

function permissionAllowed(service, permission, origin, details = {}) {
  if (permission === 'openExternal') return /^(mailto|tel):/.test(details.externalURL ?? '');
  if (!ALLOWED_PERMISSIONS.has(permission)) return false;
  if (permission === 'media' && (details.mediaTypes ?? []).some((type) => type !== 'audio' && type !== 'video')) return false;
  const parsed = parse(origin ?? '');
  // Sans origine connue (ex. vérification faite pour un service worker), on s'en tient à la liste.
  if (!parsed || parsed.origin === 'null') return true;
  return parsed.protocol === 'https:' && hostMatches(parsed.hostname, service.hosts);
}

// Veille : un compte quitté depuis SLEEP_AFTER ferme sa page, ce qui rend sa mémoire (100 à 400 Mo). Seulement
// s'il est réglé pour, ou s'il attend une connexion (une page de connexion ne reçoit rien). Jamais le compte
// affiché, ni pendant un appel (fenêtre ouverte) ou un son.
const SLEEP_AFTER = 10 * 60e3;

function shouldSleep({ enabled, loggedOut, active, busy, leftAt }, now = Date.now()) {
  if (active || busy || !(enabled || loggedOut)) return false;
  return now - leftAt >= SLEEP_AFTER;
}

// Après un chargement, la page met du temps à afficher ses non-lus : d'ici là, un « 0 » ne veut rien dire.
const SETTLE_DELAY = 60e3;

// Relève : un compte en veille réglé pour rouvre sa page, masquée, le temps de lire son compteur.
const RELAY_EVERY = 15 * 60e3;
const RELAY_STABLE = 10e3;
const RELAY_MAX = 3 * 60e3;

// Le compte à relever maintenant : celui qui dort depuis le plus longtemps, ou null.
function nextRelay(accounts, now = Date.now()) {
  const due = accounts.filter(({ enabled, asleepAt }) => enabled && now - asleepAt >= RELAY_EVERY);
  return due.sort((a, b) => a.asleepAt - b.asleepAt)[0]?.id ?? null;
}

// 'wait', 'done' ou 'failed'. Une hausse stable se croit vite ; un compteur égal ou plus bas peut venir d'une page
// pas encore prête. L'échec passe d'abord : après une mise en veille du PC, les délais sont écoulés sans que la
// page ait travaillé.
function relayOutcome({ ready, known, risen, startedAt, loadedAt, changedAt }, now = Date.now()) {
  if (now - startedAt >= RELAY_MAX) return 'failed';
  if (!ready || !known) return 'wait';
  return now - loadedAt >= SETTLE_DELAY || (risen && now - changedAt >= RELAY_STABLE) ? 'done' : 'wait';
}

module.exports = {
  hostMatches,
  unwrapLink,
  canOpenExternally,
  navigationDecision,
  popupDecision,
  permissionAllowed,
  ALLOWED_PERMISSIONS,
  shouldSleep,
  SLEEP_AFTER,
  SETTLE_DELAY,
  nextRelay,
  relayOutcome,
  RELAY_EVERY,
  RELAY_STABLE,
  RELAY_MAX,
};
