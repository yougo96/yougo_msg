// Test de bout en bout de la vraie app, sur les vraies pages des messageries (déconnectées), lancé par
// run-smoke.js avec un profil temporaire. N'affiche aucune notification système et n'ouvre pas le navigateur.
const { app, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { NsisUpdater, DebUpdater } = require('electron-updater');

if (!process.env.YOUGO_MSG_USER_DATA) throw new Error('profil de test manquant (lancer via npm run smoke)');
const OUT = process.env.YOUGO_MSG_SMOKE_OUT;

// Windows : une fenêtre recouverte, ou l'écran éteint pendant le test, rend toutes les pages « hidden ». Ce calcul
// de Chromium est voulu dans l'app ; ici, on vérifie seulement que l'app masque et montre les bonnes vues.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const opened = [];
shell.openExternal = async (url) => void opened.push(url);

const { getHub } = require('../src/main.js');
const views = require('../src/views.js');
const updates = require('../src/updates.js');
const { SLEEP_AFTER, SETTLE_DELAY, RELAY_STABLE, RELAY_MAX } = require('../src/policy.js');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  console.log(`SMOKE ${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` : ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs, stepMs = 250) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (await predicate()) return true;
    } catch {}
    await sleep(stepMs);
  }
  return false;
}
const page = (hub, id, code) => hub.views.get(id).webContents.executeJavaScript(code, true);

async function run() {
  await waitFor(() => getHub()?.win, 15000);
  const hub = getHub();
  hub.showWindow();
  hub.win.maximize();
  const ids = hub.accounts.map((account) => account.id);
  check('7 comptes par défaut', ids.length === 7, ids.join(','));

  const loaded = await waitFor(() => hub.accounts.every((account) => ['ready', 'login'].includes(views.displayStatus(hub.rt(account.id)))), 90000, 500);
  check(
    'toutes les pages chargées',
    loaded,
    Object.fromEntries(hub.accounts.map((account) => [account.id, `${views.displayStatus(hub.rt(account.id))} ${hub.rt(account.id).url}`])),
  );
  const sidebarCount = await hub.win.webContents.executeJavaScript('document.querySelectorAll(".account").length');
  check('barre latérale', sidebarCount === ids.length, `${sidebarCount} icônes`);

  // Interception des notifications, passkey et pastille installées partout, rien d'exposé à la page.
  await sleep(1500);
  for (const id of ids) {
    try {
      const info = await page(
        hub,
        id,
        `({
          shim: !/\\[native code\\]/.test(Function.prototype.toString.call(Notification)),
          permission: Notification.permission,
          exposed: Object.keys(window).filter((key) => /yougo|hpMessage|__hp/i.test(key)),
          conditional: window.PublicKeyCredential ? String(/\\[native code\\]/.test(String(PublicKeyCredential.isConditionalMediationAvailable))) : 'n/a',
          badge: 'setAppBadge' in Navigator.prototype ? !/\\[native code\\]/.test(String(Navigator.prototype.setAppBadge)) : 'n/a',
          visibility: document.visibilityState,
          ua: navigator.userAgent,
          title: document.title,
        })`,
      );
      const active = id === hub.prefs.activeId;
      check(`${id} : Notification remplacée`, info.shim && info.permission === 'granted', info.permission);
      check(`${id} : pont invisible pour la page`, info.exposed.length === 0, info.exposed);
      check(`${id} : passkey silencieuse neutralisée`, info.conditional === 'false' || info.conditional === 'n/a', info.conditional);
      check(`${id} : setAppBadge intercepté`, info.badge === true || info.badge === 'n/a', String(info.badge));
      check(`${id} : visibilité ${active ? 'visible (affiché)' : 'hidden (masqué)'}`, info.visibility === (active ? 'visible' : 'hidden'), info.visibility);
      check(`${id} : UA Chrome sans jeton Electron`, /Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/.test(info.ua) && !/Electron|Yougo/i.test(info.ua), info.ua);
    } catch (error) {
      check(`${id} : inspection de la page`, false, error.message);
    }
  }

  // Notification d'une page masquée : relayée avec le nom du compte, clic rejoué dans la bonne page.
  const target = ids.find((id) => id !== hub.prefs.activeId);
  const shown = [];
  const realShow = hub.notifier.show.bind(hub.notifier);
  hub.notifier.show = (account, options) => shown.push({ account: account.id, ...options });
  await page(hub, target, `window.__smoke = 0; const n = new Notification('Bonjour', { body: 'Corps', tag: 'conv-1' }); n.onclick = () => (window.__smoke += 1); n.addEventListener('click', () => (window.__smoke += 10)); 1`);
  await waitFor(() => shown.length > 0, 3000);
  const relayed = shown[0];
  check('notification relayée', relayed && relayed.account === target && relayed.title === `${hub.account(target).name} · Bonjour` && relayed.body === 'Corps', relayed && { title: relayed.title, body: relayed.body });
  if (relayed?.frame) {
    relayed.frame.send('service:notification-click', relayed.pageId);
    await sleep(500);
    const clicked = await page(hub, target, 'window.__smoke');
    check('clic rejoué dans la page (onclick + listener)', clicked === 11, String(clicked));
  }
  hub.setDnd('on');
  const before = hub.rt(target).stats.suppressed;
  await page(hub, target, `new Notification('Pendant ne pas déranger'); 1`);
  await sleep(500);
  check('ne pas déranger bloque', hub.rt(target).stats.suppressed === before + 1 && shown.length === 1, hub.rt(target).stats);
  hub.setDnd('off');
  // Messenger passe parfois des éléments React.
  await page(hub, target, `new Notification({ props: { content: ['Marie'] } }, { body: { props: { content: ['Salut'] } } }); 1`);
  await waitFor(() => shown.length > 1, 3000);
  check('titres non textuels convertis', shown[1]?.title?.endsWith('· Marie') && shown[1]?.body === 'Salut', shown[1] && { title: shown[1].title, body: shown[1].body });
  hub.notifier.show = realShow;

  // Compteur de non-lus depuis le titre, total et titre de la fenêtre.
  const counted = ids.find((id) => id === 'whatsapp') ?? ids[0];
  await page(hub, counted, `document.title = '(3) Test'; 1`);
  const rose = await waitFor(() => hub.rt(counted).unread.count === 3, 3000);
  check('compteur lu dans le titre', rose, hub.rt(counted).unread);
  await sleep(300);
  check('titre de la fenêtre', hub.win.getTitle().startsWith('(3'), hub.win.getTitle());
  const badgeReady = await waitFor(() => hub.badgeImages.get('3')?.tray, 3000);
  check('pastille dessinée pour la zone de notification', badgeReady);
  if (badgeReady && OUT) fs.writeFileSync(path.join(OUT, 'tray-3.png'), hub.badgeImages.get('3').tray.toPNG({ scaleFactor: 2 }));
  if (OUT && hub.badgeImages.get('')?.tray) fs.writeFileSync(path.join(OUT, 'tray-idle.png'), hub.badgeImages.get('').tray.toPNG({ scaleFactor: 2 }));
  if (OUT && hub.badgeImages.get('3')?.overlay) fs.writeFileSync(path.join(OUT, 'overlay-3.png'), hub.badgeImages.get('3').overlay.toPNG({ scaleFactor: 2 }));
  hub.toggleMuted(counted);
  await sleep(300);
  check('compte coupé exclu du total', !hub.win.getTitle().startsWith('(3'), hub.win.getTitle());
  hub.toggleMuted(counted);
  if (hub.views.has('discord')) {
    await page(hub, 'discord', `document.title = '• Discord | Amis'; 1`);
    check('Discord : pastille sans nombre', await waitFor(() => hub.rt('discord').unread.dot === true, 3000), hub.rt('discord').unread);
  }

  // Navigation et fenêtres : le reste du web part dans le navigateur.
  const navId = ids.find((id) => id === 'discord') ?? ids[0];
  const hostBefore = new URL(hub.views.get(navId).webContents.getURL()).host;
  await page(hub, navId, `window.open('https://example.org/popup'); 1`);
  await page(hub, navId, `location.href = 'https://example.org/navigation'; 1`);
  await sleep(1500);
  check('window.open externe -> navigateur', opened.includes('https://example.org/popup'), opened);
  const hostAfter = new URL(hub.views.get(navId).webContents.getURL()).host;
  check('navigation externe -> navigateur, la vue reste', opened.includes('https://example.org/navigation') && hostAfter === hostBefore, hostAfter);
  check('aucune fenêtre parasite', hub.rt(navId).popups.size === 0, hub.rt(navId).popups.size);

  // Permissions.
  const permissions = await page(
    hub,
    navId,
    `Promise.all(['geolocation', 'notifications', 'camera'].map((name) => navigator.permissions.query({ name }).then((s) => name + '=' + s.state, (e) => name + '=' + e.name)))`,
  );
  check('permissions (géoloc refusée, notifications accordées)', permissions.includes('geolocation=denied') && permissions.includes('notifications=granted'), permissions);

  // Passkey silencieuse : en attente jusqu'à l'annulation, jamais transmise à Windows Hello.
  const passkey = await page(
    hub,
    navId,
    `(async () => {
      const controller = new AbortController();
      const pending = navigator.credentials.get({ mediation: 'conditional', publicKey: { challenge: new Uint8Array(32) }, signal: controller.signal });
      const state = await Promise.race([pending.then(() => 'résolue', () => 'rejetée'), new Promise((r) => setTimeout(() => r('en attente'), 300))]);
      controller.abort();
      const after = await pending.then(() => 'résolue', (e) => 'rejetée:' + e.name);
      const already = await navigator.credentials.get({ mediation: 'conditional', publicKey: { challenge: new Uint8Array(32) }, signal: AbortSignal.abort() }).then(() => 'résolue', (e) => 'rejetée:' + e.name);
      return [state, after, already, await PublicKeyCredential.isConditionalMediationAvailable()].join(' ');
    })()`,
  );
  check('passkey silencieuse : attente puis annulation', passkey === 'en attente rejetée:AbortError rejetée:AbortError false', passkey);

  // Hors ligne : la vue passe en erreur, la barre latérale le montre, nouvelle tentative programmée.
  const offlineId = ids.find((id) => id === 'snapchat') ?? ids[1];
  views.load(hub, offlineId, 'https://yougo-msg-smoke.invalid/');
  const offline = await waitFor(() => hub.rt(offlineId).status === 'offline', 15000);
  await sleep(1500);
  check('page injoignable -> hors ligne, nouvelle tentative programmée', offline && hub.rt(offlineId).status === 'offline' && hub.rt(offlineId).retryAt > Date.now(), { status: hub.rt(offlineId).status, retryAt: hub.rt(offlineId).retryAt });
  views.home(hub, offlineId);
  check('retour à la normale', await waitFor(() => ['ready', 'login'].includes(views.displayStatus(hub.rt(offlineId))), 30000), views.displayStatus(hub.rt(offlineId)));

  // Page plantée : relancée automatiquement.
  const crashId = ids.find((id) => id === 'googlemessages') ?? ids[2];
  hub.views.get(crashId).webContents.forcefullyCrashRenderer();
  const crashed = await waitFor(() => hub.rt(crashId).status === 'crashed', 5000);
  const recovered = await waitFor(() => ['ready', 'login'].includes(views.displayStatus(hub.rt(crashId))), 30000);
  check('page plantée -> relancée seule', crashed && recovered, views.displayStatus(hub.rt(crashId)));

  // Changement de compte : seul le compte affiché est « visible ».
  hub.select(ids[3]);
  await sleep(500);
  const visibility = await Promise.all(ids.map((id) => page(hub, id, 'document.visibilityState')));
  check('un seul compte visible après changement', visibility.filter((state) => state === 'visible').length === 1 && visibility[3] === 'visible', {
    visibility,
    activeId: hub.prefs.activeId,
    views: ids.map((id) => `${id}:${hub.views.get(id).getVisible?.()}:${views.displayStatus(hub.rt(id))}:${hub.rt(id).popups.size}`),
  });

  // Veille : un compte réglé pour, ou en attente de connexion, ferme sa page (et son processus) 10 min après
  // qu'on l'a quitté ; il se recharge quand on le rouvre. Messenger n'a pas d'URL de connexion : il est « prêt ».
  const leftLongAgo = Date.now() - SLEEP_AFTER;
  const asleepPids = ['messenger', 'instagram'].map((id) => hub.views.get(id).webContents.getOSProcessId());
  hub.toggleSleep('messenger');
  for (const id of ['messenger', 'instagram', 'whatsapp']) hub.rt(id).leftAt = leftLongAgo;
  views.sleepIdle(hub);
  const gone = await waitFor(() => !app.getAppMetrics().some((metric) => asleepPids.includes(metric.pid)), 10000);
  const states = Object.fromEntries(ids.map((id) => [id, hub.snapshot().accounts.find((account) => account.id === id).status]));
  check(
    'veille : réglée ou connexion requise -> page et processus fermés, les autres restent',
    gone && !hub.views.has('messenger') && !hub.views.has('instagram') && hub.views.has('whatsapp') && states.messenger === 'asleep' && states.instagram === 'login',
    states,
  );
  hub.select('messenger');
  const woken = await waitFor(() => views.displayStatus(hub.rt('messenger')) === 'ready', 30000);
  const awake = await page(hub, 'messenger', '({ visibility: document.visibilityState, shim: !/\\[native code\\]/.test(Function.prototype.toString.call(Notification)) })');
  check('veille : réveil à l’ouverture du compte, page visible et préchargement en place', woken && awake.visibility === 'visible' && awake.shim, awake);
  hub.toggleSleep('messenger');
  hub.select(ids[3]);

  // Veille avec relève : le compteur reste affiché, la page se rouvre masquée le temps de le relire, puis se referme.
  // Minuteries de l'app comprises : relayTick peut aussi passer tout seul, les vérifications le supportent.
  const relayId = 'whatsapp';
  const relayRt = () => hub.rt(relayId);
  const relayStatus = () => hub.snapshot().accounts.find((account) => account.id === relayId).status;
  const announced = [];
  hub.notifier.show = (account, options) => announced.push({ account: account.id, title: options.title, body: options.body });
  await page(hub, relayId, `document.title = '(1) Test'; 1`);
  await waitFor(() => relayRt().unread.count === 1, 5000);
  hub.toggleSleep(relayId, 'relay');
  relayRt().leftAt = leftLongAgo;
  views.sleepIdle(hub);
  check('relève : en veille, compteur gardé', !hub.views.has(relayId) && relayStatus() === 'asleep' && relayRt().unread.count === 1, { statut: relayStatus(), unread: relayRt().unread });

  views.relayTick(hub);
  check('relève : pas avant 15 min', !hub.views.has(relayId));
  const startRelay = async () => {
    relayRt().asleepAt = 0;
    views.relayTick(hub);
    return waitFor(() => relayRt().relay && relayRt().status === 'ready', 30000);
  };
  const relayed1 = await startRelay();
  const during = await page(hub, relayId, 'document.visibilityState');
  check('relève : page rouverte masquée et muette, rien ne change à l’écran', relayed1 && during === 'hidden' && relayStatus() === 'asleep' && relayRt().unread.count === 1 && hub.prefs.activeId === ids[3] && hub.views.get(relayId).webContents.isAudioMuted(), { visibilite: during, statut: relayStatus(), unread: relayRt().unread });
  const openedBefore = opened.length;
  await page(hub, relayId, `new Notification('Ancien message'); window.open('https://example.org/releve'); document.title = '(3) Test'; 1`);
  await waitFor(() => relayRt().tracker.state.count === 3, 5000);
  relayRt().relay.changedAt = Date.now() - RELAY_STABLE;
  views.relayTick(hub);
  await waitFor(() => announced.length > 0, 8000);
  await sleep(1000);
  check(
    'relève : hausse -> page refermée, compteur à jour, une seule notification, navigateur jamais ouvert',
    !hub.views.has(relayId) && relayRt().unread.count === 3 && announced.length === 1 && announced[0].title === 'WhatsApp · Nouveau message' && announced[0].body === '3 non lus' && opened.length === openedBefore,
    { unread: relayRt().unread, announced, statut: relayStatus() },
  );

  // Page d'erreur du site (« 502 Bad Gateway », sans compteur) : jamais lue comme « 0 non lu ».
  await startRelay();
  relayRt().httpError = true;
  relayRt().loadedAt = Date.now() - SETTLE_DELAY;
  views.relayTick(hub);
  check('relève : une page d’erreur ne remet pas le compteur à zéro', Boolean(relayRt().relay) && relayRt().unread.count === 3, relayRt().unread);

  // Échec : l'ancien compteur reste, le compte se signale.
  relayRt().relay.startedAt = Date.now() - RELAY_MAX;
  views.relayTick(hub);
  check('relève ratée : compteur gardé, compte signalé, nouvel essai dû', !hub.views.has(relayId) && relayRt().unread.count === 3 && relayStatus() === 'offline' && relayRt().asleepAt === 0, { unread: relayRt().unread, statut: relayStatus() });

  // Compte ouvert en pleine relève : la même page, sans rechargement, que la relève ne ferme plus.
  await startRelay();
  const relayPage = hub.views.get(relayId).webContents.id;
  hub.select(relayId);
  await sleep(300);
  views.relayTick(hub);
  const adopted = await page(hub, relayId, 'document.visibilityState');
  check('relève : compte ouvert entre-temps -> même page, affichée, plus de relève', hub.views.get(relayId)?.webContents.id === relayPage && adopted === 'visible' && relayRt().relay === null && relayStatus() === 'ready', { visibilite: adopted, statut: relayStatus() });
  hub.select(ids[3]);

  // Veille simple choisie en pleine relève : la page se ferme tout de suite, sans compteur ni notification.
  relayRt().leftAt = leftLongAgo;
  views.sleepIdle(hub);
  await startRelay();
  hub.toggleSleep(relayId);
  check('relève : veille simple choisie entre-temps -> page fermée, compteur oublié', !hub.views.has(relayId) && relayRt().unread.count === null && relayStatus() === 'asleep' && announced.length === 1, { unread: relayRt().unread, statut: relayStatus() });
  hub.toggleSleep(relayId);
  await waitFor(() => relayRt().status === 'ready', 30000);
  hub.notifier.show = realShow;

  // Mise à jour : la vraie mécanique d'electron-updater, contre un serveur local qui annonce une version 99.0.0
  // (faux installeur, jamais lancé). Le cache de téléchargement est dans le profil de test (run-smoke.js).
  const infos = [];
  hub.notifier.info = (title, body) => infos.push({ title, body });
  const fake = crypto.randomBytes(256 * 1024);
  const sha512 = crypto.createHash('sha512').update(fake).digest('base64');
  const file = `Yougo-Msg-99.0.0.${process.platform === 'win32' ? 'exe' : 'deb'}`;
  const feed = ['version: 99.0.0', 'files:', `  - url: ${file}`, `    sha512: ${sha512}`, `    size: ${fake.length}`, `path: ${file}`, `sha512: ${sha512}`, `releaseDate: '${new Date().toISOString()}'`, ''].join('\n');
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1'); // electron-updater ajoute ?noCache=…
    if (/^\/latest(-linux)?\.yml$/.test(pathname)) res.end(feed);
    else if (pathname === `/${file}`) res.end(fake);
    else res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const config = path.join(app.getPath('userData'), 'app-update.yml');
  fs.writeFileSync(config, ['provider: generic', `url: http://127.0.0.1:${server.address().port}/`, 'updaterCacheDirName: yougo-msg-updater', ''].join('\n'));
  const updater = process.platform === 'win32' ? new NsisUpdater() : new DebUpdater();
  updater.forceDevUpdateConfig = true;
  updater.updateConfigPath = config;
  updater.disableDifferentialDownload = true;
  // Jamais de vraie installation. « Redémarrer », à la fin du test, l'appelle juste avant de quitter : le
  // résultat s'écrit tout de suite, le processus se termine aussitôt après.
  updater.install = function (isSilent, isForceRunAfter) {
    this.quitAndInstallCalled = true;
    const pagesClosed = [...hub.views.values()].every((view) => !view.webContents || view.webContents.isDestroyed());
    // Windows : l'installeur relance l'app ; .deb : l'app se relance elle-même.
    check('Redémarrer : pages fermées, puis installeur silencieux', pagesClosed && isSilent && isForceRunAfter === (process.platform === 'win32'), { pagesClosed, isSilent, isForceRunAfter });
    finish();
    return true;
  };
  updates.start(updater, 0);
  const ready = await waitFor(() => updates.state.status === 'ready', 20000);
  check('mise à jour trouvée et téléchargée (electron-updater, serveur local)', ready && updates.state.version === '99.0.0', updates.describe());
  check('mise à jour : notification « prête »', infos.length === 1 && infos[0].title === 'Mise à jour prête', infos);
  await sleep(300);
  const dot = await hub.win.webContents.executeJavaScript('document.getElementById("menu").classList.contains("update")');
  check('mise à jour : pastille sur ⋯', dot);
  const offered = [updates.menuItems()[0]?.label, updates.trayItems()[0]?.label];
  check('mise à jour : menu ⋯ et zone de notification proposent de redémarrer', offered.every((label) => label === 'Redémarrer pour passer à la version 99.0.0'), offered);

  if (OUT) fs.writeFileSync(path.join(OUT, 'sidebar.png'), (await hub.win.webContents.capturePage()).toPNG());

  // Mode discret : Ctrl+D masque la barre latérale et la page prend toute la largeur ; une seconde fois, tout revient.
  const shownX = hub.views.get(ids[3]).getBounds().x;
  const sidebarShown = () => hub.win.webContents.executeJavaScript('getComputedStyle(document.getElementById("sidebar")).display !== "none"');
  const pressDiscreet = (shift = false) => {
    let taken = false;
    hub.handleShortcut({ preventDefault: () => (taken = true) }, { type: 'keyDown', code: 'KeyD', control: true, shift });
    return taken;
  };
  // Ctrl+Maj+D reste à la page (Discord : couper le son).
  const leftToPage = !pressDiscreet(true) && hub.prefs.discreet === false;
  pressDiscreet();
  const discreet = await waitFor(async () => hub.views.get(ids[3]).getBounds().x === 0 && !(await sidebarShown()), 3000);
  const discreetVisibility = await page(hub, ids[3], 'document.visibilityState');
  if (OUT) fs.writeFileSync(path.join(OUT, 'discreet.png'), (await hub.win.webContents.capturePage()).toPNG());
  pressDiscreet();
  const restored = await waitFor(async () => hub.views.get(ids[3]).getBounds().x === shownX && (await sidebarShown()), 3000);
  check('mode discret : barre masquée puis rendue (Ctrl+D), Ctrl+Maj+D laissé à la page', leftToPage && shownX > 200 && discreet && discreetVisibility === 'visible' && restored && hub.prefs.discreet === false, {
    ctrlMajD: leftToPage ? 'page' : 'pris',
    avant: shownX,
    discret: discreet,
    visibilite: discreetVisibility,
    apres: hub.views.get(ids[3]).getBounds().x,
  });

  // Fenêtre étroite : la liste se replie en colonne d'icônes, et les pages suivent.
  const listX = hub.views.get(ids[3]).getBounds().x;
  hub.win.unmaximize();
  await sleep(300);
  hub.win.setContentSize(900, 700);
  const compact = await waitFor(
    async () => hub.views.get(ids[3]).getBounds().x < listX && (await hub.win.webContents.executeJavaScript('document.body.classList.contains("compact")')),
    3000,
  );
  check('barre en liste, repliée quand la fenêtre est étroite', listX > 200 && compact, { liste: listX, repliee: hub.views.get(ids[3]).getBounds().x });
  if (OUT) fs.writeFileSync(path.join(OUT, 'sidebar-compact.png'), (await hub.win.webContents.capturePage()).toPNG());
  check('réglages enregistrés', fs.existsSync(path.join(app.getPath('userData'), 'settings.json')));
  check('journal écrit', fs.existsSync(path.join(app.getPath('userData'), 'logs', 'yougo-msg.log')));

  // Fin : « Redémarrer pour mettre à jour » doit fermer les pages avant l'installeur, puis quitter vite
  // (run-smoke.js mesure la fermeture). Sous Linux, l'app se relancerait elle-même : pas pendant le test.
  app.relaunch = () => {};
  console.log(`SMOKE_QUIT ${Date.now()}`);
  if (updates.state.status === 'ready') {
    return void updates.restart().catch((error) => {
      check('Redémarrer : pages fermées, puis installeur silencieux', false, error.message);
      finish();
      app.quit();
    });
  }
  check('Redémarrer : pages fermées, puis installeur silencieux', false, 'aucune mise à jour prête');
  finish();
  app.quit();

  function finish() {
    server.close();
    const failed = results.filter((result) => !result.ok);
    console.log(`SMOKE_RESULT ${JSON.stringify({ total: results.length, failed: failed.length })}`);
    if (OUT) fs.writeFileSync(path.join(OUT, 'smoke-results.json'), JSON.stringify(results, null, 2));
  }
}

app.whenReady().then(() =>
  run().catch((error) => {
    console.log(`SMOKE FAIL exception : ${error.stack}`);
    console.log(`SMOKE_QUIT ${Date.now()}`);
    app.quit();
  }),
);
