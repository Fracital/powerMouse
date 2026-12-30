// STomp demo: Powermouse-styled landing page, a browser view with tabs, and
// an early-Android style navigation bar. Everything uses the public
// StompController / Frame API from dist/Controller.js.

// the served file names, when a host vendors dist/ under names of its own
// (init.assets; a host sets globalThis.STOMP_ASSETS before this script). The
// service worker registered below is named from it too, so no file name of
// the bundle is written here
const ASSETS = { ...(globalThis.STOMP_ASSETS ?? {}) };
const assetName = (key) => ASSETS[key] || StompController.DEFAULT_ASSETS[key];
const SEARCH_TEMPLATE = 'https://duckduckgo.com/?q=%s';
function createFallbackSearch(template) {
	return {
		template,
		query(input) {
			const text = String(input ?? '').trim();
			const search = () => template.replace('%s', encodeURIComponent(text));
			if (!text) return search();
			if (/^[a-z][a-z\d+.-]*:/i.test(text)) {
				try {
					return new URL(text).href;
				} catch {
					return search();
				}
			}
			if (/^[^\s/?#]+\.[^\s/?#]+(?:[/?#]|$)/.test(text)) {
				try {
					return new URL(`https://${text}`).href;
				} catch {
					return search();
				}
			}
			return search();
		},
	};
}
const SearchBuilderCtor =
	typeof SearchBuilder === 'function'
		? SearchBuilder
		: typeof globalThis.SearchBuilder === 'function'
			? globalThis.SearchBuilder
			: null;
const SEARCH = SearchBuilderCtor
	? new SearchBuilderCtor(SEARCH_TEMPLATE)
	: createFallbackSearch(SEARCH_TEMPLATE);
const QUICK_LINKS = [
	['Reddit', 'https://www.reddit.com/', 'orange'],
	['Google', 'https://www.google.com/', 'green'],
	['YouTube', 'https://www.youtube.com/', 'red'],
	['Discord', 'https://discord.com/login', 'blue'],
];

const $ = (id) => document.getElementById(id);

// The protected site's HTML is served as it is written, so its build names
// the page Browser there (scripts/build-demo-site.mjs); this script's strings
// are encrypted, and it gives the page its name back as it starts: the tab's
// title, the heading and the Download link's tooltip
const BRAND = 'powerMouse';
if (document.title === 'Browser') document.title = BRAND;
const heading = document.querySelector('h1 > a');
if (heading?.textContent === 'Browser') heading.textContent = BRAND;
// the protected build's HTML has a neutral tooltip: "wisp server" is a
// phrase demo/estrogen.toml keeps, so it ships here, encrypted
if ($('offlineDownload'))
	$('offlineDownload').title =
		`Save ${BRAND} as one HTML file that runs from your computer through this page's wisp server`;

// Console badges, after the two-tone "%c Browser %c ..." lines krunker's
// dev console prints: a grey label cell and a coloured value cell. The
// deployment facts (mode, origins, transport, version) go here, not on the
// page.
const BADGE_LEFT =
	'padding: 1px 4px; border-radius: 3px 0 0 3px; color: #fff; background: #606060;';
const BADGE_RIGHT =
	'padding: 1px 4px; border-radius: 0 3px 3px 0; color: #fff; background: ';
const BADGE = {
	blue: '#1475b2',
	green: '#2e9e4f',
	orange: '#f2a20d',
	red: '#c0392b',
	grey: '#606060',
};
// The menu's About shows what each label said last.
const badgeFacts = new Map();
function badge(label, value, color = 'blue') {
	badgeFacts.set(label, value);
	console.info(
		`%c ${label} %c ${value} `,
		BADGE_LEFT,
		BADGE_RIGHT + (BADGE[color] || color) + ';',
	);
}
const landing = $('landing');
const browser = $('browser');
const framesContainer = $('frames');
const recentsPanel = $('recentsPanel');
const recentsList = $('recentsList');
const landingStatus = $('logMsg');
const chromeStatus = $('chromeStatus');
const transportSelect = $('transport');
// The protected build renames the transports' names in every string
// (demo/estrogen.toml names), and the select's values with them, but not
// inside "epoxy transport" and "libcurl transport", which it keeps and
// ships encrypted: the UI names a transport from these
const TRANSPORT_LABELS = {
	epoxy: 'epoxy transport',
	libcurl: 'libcurl transport',
};
/** `epoxy transport` */
const transportLabel = (name) => TRANSPORT_LABELS[name] ?? `${name} transport`;
/** `epoxy` */
const transportShown = (name) =>
	transportLabel(name).replace(/ transport$/, '');
for (const option of transportSelect.options)
	option.textContent = transportShown(option.value);
const adblockToggle = $('adblock');
const torToggle = $('tor');
const javascriptToggle = $('javascript');
const workerModeToggle = $('workerMode');
const remoteModeToggle = $('remoteMode');
const quickLoadToggle = $('quickLoad');
const omni = $('omni');
const mainForm = $('mainForm');
// The home screen puts the caret in its address box, as Chrome's new tab
// page does on a desktop. A touch screen's browser does not: focusing a text
// box there opens the on-screen keyboard over the page, so on one (no hover,
// a coarse pointer) Home, the tab manager closing and a new tab leave it be.
const TOUCH_ONLY = matchMedia('(hover: none) and (pointer: coarse)');
function focusHomeAddress() {
	if (
		typeof menuPopover !== 'undefined' &&
		(menuPopover.isOpen() || subMenuOpen())
	)
		return;
	if (!TOUCH_ONLY.matches) mainForm.url.focus();
}

// Escape is Chrome's Stop (IDC_STOP) where nothing of the browser's takes
// it: the focus in the page (whose key it is first: one the page prevented
// stops nothing) or on the toolbar, no menu, dialog, panel or the tab
// manager open. In the address bar Escape first closes its list (the
// omnibox module's), then reverts an edit, as Chrome's does, and only then
// stops. Whether something was open is read before anything closes it
// (this listener is the first), what to do once the key went everywhere
let escapeFree = null; // the Escape keydown that found nothing open
let escapeInLoad = null; // a page's Escape, forwarded, that went down while it loaded
addEventListener(
	'keydown',
	(event) => {
		if (event.key !== 'Escape') return;
		escapeFree =
			!browser.classList.contains('hidden') &&
			!document.body.classList.contains('recents') &&
			!popoverStack.length &&
			!bookmarksOpen() &&
			!requestsOpen() &&
			!shieldsPageOpen() &&
			!document.querySelector('[aria-modal="true"]:not([aria-hidden="true"])')
				? event
				: null;
	},
	true,
);
addEventListener('keydown', (event) => {
	if (event.key !== 'Escape' || escapeFree !== event) return;
	escapeFree = null;
	const tab = activeTab;
	if (
		!tab ||
		event.defaultPrevented ||
		event.altKey ||
		event.ctrlKey ||
		event.metaKey ||
		event.shiftKey
	)
		return;
	const focused = document.activeElement;
	if (focused === omni.url) {
		const shown = barUrl(shownUrl(tab));
		if (omni.url.value !== shown) {
			event.preventDefault();
			omni.url.value = shown;
			omni.url.select();
			return;
		}
	} else if (
		focused !== tab.element &&
		focused !== document.body &&
		!(focused?.localName !== 'iframe' && focused?.closest('#browser .chrome'))
	)
		return;
	const inLoad = escapeInLoad === event && focused === tab.element;
	escapeInLoad = null;
	if (!tab.loading && !inLoad) return;
	event.preventDefault();
	stopTab(tab, inLoad);
});

// Deployment config comes from /config.js (demo/server.js renders it from the
// environment); anything missing falls back to the local-development defaults.
const CFG = window.STOMP_CONFIG || {};
// The backend keeps both Chrome identities current. Device capability, never
// the host's UA string, chooses the one every proxied realm and request shares.
// Only a Chromium engine (the one with User-Agent Client Hints) takes one: a
// Chrome identity over Gecko's or WebKit's JavaScript is a spoof Google's
// sign-in sees, and it refused every Firefox sign-in with "This browser or
// app may not be secure" (Firefox 153, 2026-11-30), where Firefox as itself
// reaches the account's next step.
const USER_AGENT = !('userAgentData' in navigator)
	? undefined
	: typeof CFG.userAgent === 'string'
		? CFG.userAgent
		: TOUCH_ONLY.matches || /\b(?:Android|Mobile)\b/i.test(navigator.userAgent)
			? CFG.userAgent?.mobile
			: CFG.userAgent?.desktop;
// the offline-html build (scripts/build-offline.mjs): no service worker, the
// page serves the proxy itself (demo/offline/host.mjs)
const OFFLINE = globalThis.STOMP_OFFLINE ?? null;

// Origin isolation: the proxy (dist/, transports, wisp, every proxied page)
// can be served from a different origin than this page, so proxied content is
// a cross-origin, sandboxed frame that can neither read this page nor navigate
// it. STOMP_PROXY_ORIGIN selects that; locally, opening the demo as localhost
// uses 127.0.0.1 (same server) as the proxy origin. Without either, the demo
// runs the same-origin controller, which is NOT a security boundary.
const PROXY_ORIGIN =
	'proxyOrigin' in CFG
		? CFG.proxyOrigin || null
		: location.hostname === 'localhost'
			? location.origin.replace('localhost', '127.0.0.1')
			: null;
// Dialing (just call stomp, StompController.justCallStomp, docs/dialing.md)
// is how the demo shows a tab: every proxied document is written into a
// fresh frame of one constant page the worker serves (its call page), and
// no frame is navigated to a site, so the browser has the call page's
// neutral URL for every frame of every tab. The call pages are on the
// content slots (STOMP_SLOT_PORTS, docs/content-slots.md), origins apart
// from this page's, or on this page's own origin where the server has none
// or none answers (production). The page shows its tabs the classic way
// (frames navigated to their routes) only where it cannot dial:
// - the browser lacks the Navigation API, which a dialed document's history
//   is (justCallStomp() throws NotSupportedError there): said on the status
//   line and in About's Dialing row, never a blank tab;
// - a configured remote controller (STOMP_PROXY_ORIGIN) stays isolated: it
//   does not dial yet;
// - offline.html where its host does not dial (demo/offline/host.mjs
//   dialing, the same check), which writes its documents into call pages
//   of its own there;
// - a server that runs the suites' classic path (STOMP_DIALING=0, test/
//   run.mjs), where a suite asks for dialing with ?mode=just-call-stomp.
// No address of the page turns dialing off.
const REMOTE_ISOLATION = !!PROXY_ORIGIN && PROXY_ORIGIN !== location.origin;
const DIALING_UNSUPPORTED =
	!('navigation' in globalThis) || !('NavigateEvent' in globalThis)
		? 'this browser lacks the Navigation API'
		: null;
// a library that refused to dial for a reason the check above did not
// foresee (createTab): this browser tab's next load shows tabs classically
const NO_DIAL_KEY = 'stomp-demo:no-dialing';
const DIALING_REFUSED = (() => {
	try {
		return sessionStorage.getItem(NO_DIAL_KEY);
	} catch {
		return null;
	}
})();
const DIALING_WANTED =
	(!OFFLINE || OFFLINE.dialing) &&
	!('proxyOrigin' in CFG && REMOTE_ISOLATION) &&
	(CFG.dialing !== false ||
		new URLSearchParams(location.search).get('mode') === 'just-call-stomp');
// why a page that would dial does not (null when it dials, or never would)
const DIAL_FALLBACK = DIALING_WANTED
	? (DIALING_UNSUPPORTED ?? DIALING_REFUSED)
	: null;
const JUST_CALL = DIALING_WANTED && !DIAL_FALLBACK;
// what the browser has for a dialed frame is its call page's URL alone:
// the server's neutral scope for the mode and its call page's name
// (STOMP_DIAL_DIRECTORY), unless the host named a call page itself
// what the page keeps of its own (settings, bookmarks, history): in Tor
// mode this page's, read through to the normal mode's (pm/profile.js)
const PMProfile =
	globalThis.PMProfile ||
	(globalThis.PMProfile = Object.freeze({
		id: '',
		tor: false,
		continuing: false,
		storage: (() => {
			try {
				return localStorage;
			} catch {
				return {
					getItem: () => null,
					setItem() {},
					removeItem() {},
					clear() {},
					key: () => null,
					length: 0,
				};
			}
		})(),
		setTor: () => false,
		sessionKey: (k) => k,
		storeName: (k) => k,
		TOR_KEY: 'stomp-demo:tor',
		TAB_KEY: 'stomp-demo:tab-tor',
	}));
let UI_STORAGE = PMProfile.storage;
function safeStorageSet(storage, key, value) {
	try {
		storage.setItem(key, value);
		return true;
	} catch {
		// Reclaim space under QuotaExceededError and retry once.
		try {
			if (storage === UI_STORAGE || storage === localStorage) {
				if (key !== 'omnibox:visits') {
					const rawVisits = storage.getItem('omnibox:visits');
					if (rawVisits) {
						const parsed = JSON.parse(rawVisits);
						if (Array.isArray(parsed) && parsed.length > 0) {
							const trimmed = parsed
								.slice(0, Math.max(1, Math.floor(parsed.length / 2)))
								.map((v) => {
									if (!v || typeof v !== 'object' || !('icon' in v)) return v;
									const { icon: _drop, ...rest } = v;
									return rest;
								});
							storage.setItem('omnibox:visits', JSON.stringify(trimmed));
						}
					}
				}
				for (let i = storage.length - 1; i >= 0; i--) {
					const k = storage.key(i);
					if (k && k.startsWith('$stomp$held:') && k !== key) {
						storage.removeItem(k);
					}
				}
			} else if (storage === sessionStorage) {
				if (typeof BAR_KEY === 'string' && key !== BAR_KEY) {
					const rawBar = storage.getItem(BAR_KEY);
					if (rawBar) {
						const parsed = JSON.parse(rawBar);
						if (Array.isArray(parsed) && parsed.length > 8) {
							storage.setItem(BAR_KEY, JSON.stringify(parsed.slice(-8)));
						}
					}
				}
			}
			storage.setItem(key, value);
			return true;
		} catch {
			return false;
		}
	}
}
// Interactive tabs default to classic iframe mode (`controller.createFrame`),
// ignoring stale persisted worker-mode keys unless an explicit opt-in is passed
// (`CFG.renderMode === 'shadow'` or `?engine=shadow`).
const WORKER_MODE_KEY = 'stomp-demo:worker-mode';
const LEGACY_WORKER_MODE_KEY = 'pm:workerMode';
const REMOTE_MODE_KEY = 'stomp-demo:remote-mode';
let WORKER_MODE = (() => {
	try {
		if (new URLSearchParams(location.search).get('engine') === 'shadow')
			return true;
	} catch {}
	return CFG.renderMode === 'shadow';
})();
let REMOTE_MODE = false;
try {
	UI_STORAGE.removeItem(REMOTE_MODE_KEY);
} catch {}
const isRemoteEngine = () => false;
const isShadowEngine = () => WORKER_MODE || REMOTE_MODE;
// Experimental server-side state resuming (PB_FLAG.SSR), separate from fast
// /_pb network asset bundling. Stored via the same settings store as renderMode.
const QUICK_LOAD_KEY = 'stomp-demo:quick-load';
let QUICK_LOAD = (() => {
	try {
		const raw = UI_STORAGE.getItem(QUICK_LOAD_KEY);
		if (raw === '1') return true;
		if (raw === '0') return false;
	} catch {}
	return Boolean(CFG.quickLoad);
})();
try {
	CFG.quickLoad = QUICK_LOAD;
} catch {}
const DIAL = JUST_CALL && CFG.dial ? CFG.dial : null;
if (DIAL && !ASSETS.callPage) ASSETS.callPage = DIAL.page;
let ISOLATED =
	!JUST_CALL &&
	REMOTE_ISOLATION &&
	!(isShadowEngine() && !('proxyOrigin' in CFG));
// The Tor choice is for STomp's proxied traffic, not the host page. A
// separate Wisp relay must route TCP through Tor; with no relay, a saved Tor
// choice is an error rather than a silent direct connection. Tor mode is a
// profile of its own (pm/profile.js, docs/tor.md "Profiles"): STomp's
// stores and the page's own data apart from the normal mode's, and gone
// once no tab is in Tor mode.
const TOR_KEY = PMProfile.TOR_KEY;
let TOR_REQUESTED = PMProfile.tor;
let PROFILE = PMProfile.id;
// Tor mode's routes are encrypted (the siv codec, docs/codec.md): a request
// no service worker answers (a forced reload, a document no worker
// controls) reaches this page's server at its route, which must tell the
// server nothing of the site (docs/tor.md). Normal mode keeps xor, and so
// does offline.html, whose routes reach no server at all (its worker runs
// in the page) and whose file carries only the light inject bundles.
let CODEC = TOR_REQUESTED && !OFFLINE ? 'siv' : 'xor';
// The in-browser Tor client (docs/tor-over-wisp.md) is Tor mode: its
// circuits are built in the transport worker and the Wisp server carries
// only TCP to Tor relays, so neither it nor this server sees where a page
// goes. config.js says whether the server offers it (STOMP_TOR_CLIENT=0
// turns Tor mode off); there is no server-side relay. A host that serves
// the client's files under names of its own gives them as an object:
// `{ module, sharedWorker, wasm }`, the transport module, the SharedWorker's
// script (false: none, the transport runs its client itself) and arti's
// wasm, each a URL, any left out where the demo's server has it
// (/tor-client/). `bootstrap`, the URL of a directory snapshot, is there
// only where a server serves one (STOMP_TOR_BOOTSTRAP).
const TOR_FILES =
	typeof CFG.torClient === 'object' && CFG.torClient !== null
		? CFG.torClient
		: {};
const TOR_CLIENT = CFG.torClient === true || TOR_FILES === CFG.torClient;
const TOR_UNAVAILABLE = 'Tor is not available here. Turn Tor off to browse.';
// this page's channel to its Tor client (its bootstrap progress, New
// Identity, New circuit for this site): the transport worker is this
// origin's unless the controller runs in the proxy's frame
const TOR_CLIENT_CHANNEL = `stomp-tor-client:${crypto.randomUUID()}`;
// A separate service worker scope prevents an old controller from taking a
// new Tor-mode route, and its worker keeps the Tor profile's stores (the
// cookie jar, storage, caches, extensions: src/profile.ts) apart from the
// normal mode's. A change reloads the host rather than leaving direct
// requests in flight.
let DIRECTORY = DIAL
	? TOR_REQUESTED
		? DIAL.torDirectory
		: DIAL.directory
	: TOR_REQUESTED
		? '/stomp-tor/'
		: '/stomp/';
// HTTP cache in the service worker, on by default (Tor mode's is its
// profile's, gone with it); ?nocache turns it off for a visit
const CACHE = !new URLSearchParams(location.search).has('nocache');
// emulated service workers for the proxied pages (docs/service-workers.md),
// on by default; ?nosw turns them off for a visit (?sw=<ms> sets how long a
// worker may take to answer, for the suites)
const SERVICE_WORKERS = !new URLSearchParams(location.search).has('nosw');
const SERVICE_WORKER_TIMEOUT =
	Number(new URLSearchParams(location.search).get('sw')) || undefined;
// ?swdelay=<ms>: every service worker event reaches the pages that much
// later than the answers to their calls (the suites' race check)
const SERVICE_WORKER_EVENT_DELAY =
	Number(new URLSearchParams(location.search).get('swdelay')) || undefined;
// HTTP/3 over wisp UDP for origins that offer it (docs/http3.md), on by
// default as in Chrome; STOMP_HTTP3=0 on the server turns it off, and
// ?http3=0 (off) or ?http3 (on) on this page decides for one visit
let HTTP3 =
	!TOR_REQUESTED &&
	(new URLSearchParams(location.search).has('http3')
		? new URLSearchParams(location.search).get('http3') !== '0'
		: CFG.http3 !== false);
// The site pool (ControllerInit.sitePool, docs/site-pool.md): the server
// answers on more ports (STOMP_SITE_POOL, none by default), and the
// controller shows every proxied site from one of them, so a page and a
// frame of another site in it get a process each; ?nopool leaves it out for
// a visit. The slots are ports of the proxy's host: this page's in the same
// origin mode, the proxy origin's in the isolated one. The controller falls
// back to the proxy's own origin by itself where a slot does not answer.
// A page that dials uses the content slots (CFG.contentSlots) instead; the
// site pool's are for the classic tabs alone.
function computeSitePool() {
	const ports = JUST_CALL ? CFG.contentSlots : CFG.sitePool;
	if (!Array.isArray(ports) || !ports.length) return null;
	const query = new URLSearchParams(location.search);
	// Tor mode has none: a slot is another origin, whose stores the Tor
	// profile's wipe on this one cannot reach
	if (query.has('nopool') || TOR_REQUESTED) return null;
	const proxy = ISOLATED ? new URL(PROXY_ORIGIN) : location;
	return ports.map((port) => `${proxy.protocol}//${proxy.hostname}:${port}`);
}
let SITE_POOL = computeSitePool();
// the built-in content blocker (docs/adblock.md), on unless something says
// off. In order: ?noadblock and ?adblock on this page (one load), the toggle
// in Settings > Proxy (remembered), STOMP_ADBLOCK=0 on the server.
// On, the controller is given nothing (the blocker is the library's default)
// or the lists STOMP_ADBLOCK named; off, `adblock: false`
function computeAdblock() {
	const query = new URLSearchParams(location.search);
	let on = CFG.adblock !== false;
	try {
		const saved = UI_STORAGE.getItem('stomp-demo:adblock');
		if (saved !== null) on = saved === '1';
	} catch {}
	if (query.has('adblock')) on = true;
	if (query.has('noadblock')) on = false;
	if (!on) return { adblock: false };
	return typeof CFG.adblock === 'object' ? { adblock: CFG.adblock } : {};
}
let ADBLOCK = computeAdblock();

// Per-site shields (the content blocker's UI, docs/adblock.md). The state is
// host-keyed and kept in this page's own localStorage; the controller carries
// it to the service worker, which applies each layer (the ad/tracker blocker,
// HTTPS upgrading, the cookie policy) for that site. onShieldsChange persists
// every change the panel makes.
const SHIELDS_KEY = 'stomp-demo:shields';
function loadShields() {
	try {
		const raw = JSON.parse(UI_STORAGE.getItem(SHIELDS_KEY));
		return Array.isArray(raw) ? raw : [];
	} catch {
		return [];
	}
}
function persistShields() {
	safeStorageSet(
		UI_STORAGE,
		SHIELDS_KEY,
		JSON.stringify(controller.shields.all().map(keptShields)),
	);
}
// With Block ads off the shields are down on every site: each entry goes to
// the controller with `enabled: false` (and a '*' entry covers the hosts with
// none), so the worker applies none of their layers, and the button and panel
// read down. What a site was set to is kept as it was, so turning Block ads
// on again brings every site's shields back as the user left them.
let SHIELDS_FORCED_DOWN = ADBLOCK.adblock === false;
// each host's own `enabled` as stored, while Block ads is off
const storedEnabled = new Map();
function keptShields(entry) {
	if (!SHIELDS_FORCED_DOWN) return entry;
	const kept = { ...entry };
	const stored = storedEnabled.get(entry.host);
	if (stored === undefined) delete kept.enabled;
	else kept.enabled = stored;
	return kept;
}
function forcedDown(list) {
	if (!SHIELDS_FORCED_DOWN) return list;
	if (CFG.shieldsDefaults !== false && !list.some((e) => e && e.host === '*'))
		list.push({ host: '*' });
	return list
		.filter((entry) => entry && entry.host)
		.map((entry) => {
			const host = String(entry.host).toLowerCase();
			storedEnabled.set(host, entry.enabled);
			return { ...entry, host, enabled: false };
		});
}
// a host's shields as the button and panel show them
function shownShields(host) {
	const state = controller.shields.get(host);
	return SHIELDS_FORCED_DOWN ? { ...state, enabled: false } : state;
}
// the shields the controller starts with: what this page kept, plus a '*'
// default entry so every host with no entry of its own gets the "goodies on"
// defaults (the blocker on, HTTPS upgraded, fingerprint protected, third-party
// cookies blocked; DEFAULT_SHIELDS). STOMP_SHIELDS_DEFAULTS=0 on the server
// (the native-parity test suites) leaves it out, so no-entry hosts stay neutral
// and those suites compare against native behaviour.
function initialShields() {
	const list = loadShields();
	if (CFG.shieldsDefaults !== false && !list.some((e) => e && e.host === '*'))
		list.push({ host: '*' });
	return forcedDown(list);
}
// how many requests the blocker stopped or redirected for each tab's frame,
// for the omnibar badge and the panel's count; reset when a tab navigates
const blockedCounts = new Map();
// real Encrypted Client Hello where a site's HTTPS DNS record has a config,
// looked up over DoH by epoxy (STOMP_ECH_DNS on the server; ?noech sends
// GREASE ECH only, as before)
const ECH_DNS =
	TOR_REQUESTED || new URLSearchParams(location.search).has('noech')
		? null
		: CFG.echDns;
// Wisp over the relay's WebTransport session (STOMP_WISP_WEBTRANSPORT on the
// server, docs/webtransport.md "Wisp over WebTransport"), its WebSocket when
// the relay has none; ?wt=0 (off) or ?wt (on) on this page decides for one
// visit
// the transport's verbose log on this page's console (a `[net]` line per
// connection, ControllerInit.debugTransport): ?transportdebug for a visit, or
// localStorage['stomp:debug-transport'] = '1' on this origin, which the
// controller reads itself
const TRANSPORT_DEBUG_QUERY = new URLSearchParams(location.search).has(
	'transportdebug',
);
const transportDebugOn = () => {
	if (TRANSPORT_DEBUG_QUERY) return true;
	try {
		return localStorage.getItem('stomp:debug-transport') === '1';
	} catch {
		return false;
	}
};
window.__pmAdsOpenUrl = (url, opts) => {
	if (url) {
		void navigate(url, {
			newTab: true,
			fromAd: Boolean(opts && opts.fromAd),
		});
	}
};
// how many threads the transport's TLS runs on (TransportDescriptor.shards):
// ?shards=1 runs it in the transport worker alone, for one visit;
// ?shardstart=N starts N of them at once
const SHARD_START = new URLSearchParams(location.search).get('shardstart');
const SHARDS = new URLSearchParams(location.search).has('shards')
	? SHARD_START
		? {
				max: Number(new URLSearchParams(location.search).get('shards')),
				start: Number(SHARD_START),
			}
		: Number(new URLSearchParams(location.search).get('shards'))
	: null;
let WEB_TRANSPORT =
	!TOR_REQUESTED &&
	(new URLSearchParams(location.search).has('wt')
		? new URLSearchParams(location.search).get('wt') !== '0' &&
			(CFG.webTransport || true)
		: CFG.webTransport);
const UPSTREAM_PROXY_KEY = 'stomp-demo:proxy';
const DEFAULT_PROXY_PORTS = {
	socks5: 1080,
	socks4a: 1080,
	socks4: 1080,
	http: 8080,
	https: 443,
};
function decodeBase64ByteLen(value) {
	const trimmed = String(value || '').trim();
	if (!trimmed) return -1;
	try {
		return atob(trimmed).length;
	} catch {
		return -1;
	}
}
function parseWgIniClient(text) {
	let section = '';
	const out = {
		privateKey: '',
		peerPublicKey: '',
		endpoint: '',
		address: '',
		presharedKey: '',
		dns: '',
		mtu: '',
		keepalive: '',
	};
	for (const rawLine of String(text || '').split(/\r?\n/)) {
		const line = rawLine.replace(/[#;].*$/, '').trim();
		if (!line) continue;
		const sec = line.match(/^\[(.+)\]$/);
		if (sec) {
			section = sec[1].trim().toLowerCase();
			continue;
		}
		const eq = line.indexOf('=');
		if (eq < 0) continue;
		const key = line.slice(0, eq).trim().toLowerCase();
		const val = line.slice(eq + 1).trim();
		if (section === 'interface') {
			if (key === 'privatekey') out.privateKey = val;
			else if (key === 'address') out.address = val.split(',')[0].trim();
			else if (key === 'dns') out.dns = val.split(',')[0].trim();
			else if (key === 'mtu') out.mtu = val;
		} else if (section === 'peer') {
			if (key === 'publickey') out.peerPublicKey = val;
			else if (key === 'presharedkey') out.presharedKey = val;
			else if (key === 'endpoint') out.endpoint = val;
			else if (key === 'persistentkeepalive') out.keepalive = val;
		}
	}
	return out;
}
function formatWgIniClient(wg) {
	const iface = ['[Interface]'];
	if (wg.privateKey) iface.push(`PrivateKey = ${wg.privateKey}`);
	if (wg.address) iface.push(`Address = ${wg.address}`);
	if (wg.dns) iface.push(`DNS = ${wg.dns}`);
	if (wg.mtu) iface.push(`MTU = ${wg.mtu}`);
	const peer = ['[Peer]'];
	if (wg.peerPublicKey) peer.push(`PublicKey = ${wg.peerPublicKey}`);
	if (wg.presharedKey) peer.push(`PresharedKey = ${wg.presharedKey}`);
	if (wg.endpoint) peer.push(`Endpoint = ${wg.endpoint}`);
	if (wg.keepalive) peer.push(`PersistentKeepalive = ${wg.keepalive}`);
	return `${iface.join('\n')}\n\n${peer.join('\n')}\n`;
}
function parseConnectionString(raw) {
	const text = String(raw || '').trim();
	if (!text) return { mode: 'direct' };
	if (text.startsWith('{')) {
		try {
			const parsed = JSON.parse(text);
			if (parsed && parsed.mode === 'proxy') {
				return {
					mode: 'proxy',
					type: parsed.type || 'socks5',
					host: String(parsed.host || '').trim(),
					port:
						Number(parsed.port) ||
						DEFAULT_PROXY_PORTS[parsed.type || 'socks5'] ||
						1080,
					username: String(parsed.username || ''),
					password: String(parsed.password || ''),
				};
			}
			if (parsed && parsed.mode === 'wireguard') {
				return {
					mode: 'wireguard',
					privateKey: String(parsed.privateKey || '').trim(),
					peerPublicKey: String(parsed.peerPublicKey || '').trim(),
					endpoint: String(parsed.endpoint || '').trim(),
					address: String(parsed.address || '').trim(),
					presharedKey: String(parsed.presharedKey || '').trim(),
					dns: String(parsed.dns || '').trim(),
					mtu: parsed.mtu ? String(parsed.mtu) : '',
					keepalive: parsed.keepalive ? String(parsed.keepalive) : '',
					bridge: String(parsed.bridge || '').trim(),
					module: String(parsed.module || '').trim(),
				};
			}
			return { mode: 'direct' };
		} catch {
			return { mode: 'direct' };
		}
	}
	if (/^\[interface\]/i.test(text)) {
		return {
			mode: 'wireguard',
			...parseWgIniClient(text),
			bridge: '',
			module: '',
		};
	}
	try {
		const url = new URL(text);
		const proto = url.protocol.replace(/:$/, '').toLowerCase();
		if (proto === 'wireguard' || proto === 'wg') {
			const p = url.searchParams;
			const port = url.port || '51820';
			const host = url.hostname.includes(':')
				? `[${url.hostname}]`
				: url.hostname;
			return {
				mode: 'wireguard',
				privateKey: p.get('privateKey') || p.get('private_key') || '',
				peerPublicKey:
					p.get('publicKey') ||
					p.get('peerPublicKey') ||
					p.get('public_key') ||
					'',
				endpoint: host ? `${host}:${port}` : '',
				address: p.get('address') || '10.0.0.2/32',
				presharedKey: p.get('presharedKey') || p.get('psk') || '',
				dns: p.get('dns') || '',
				mtu: p.get('mtu') || '',
				keepalive: p.get('keepalive') || '',
				bridge: p.get('bridge') || '',
				module: p.get('module') || '',
			};
		}
		const typeMap = {
			socks5: 'socks5',
			socks5h: 'socks5',
			socks: 'socks5',
			socks4: 'socks4',
			socks4a: 'socks4a',
			http: 'http',
			https: 'https',
		};
		const type = Object.hasOwn(typeMap, proto) ? typeMap[proto] : undefined;
		if (type) {
			return {
				mode: 'proxy',
				type,
				host: url.hostname,
				port: Number(url.port) || DEFAULT_PROXY_PORTS[type],
				username: decodeURIComponent(url.username || ''),
				password: decodeURIComponent(url.password || ''),
			};
		}
	} catch {}
	return { mode: 'direct' };
}
function loadConnectionConfig() {
	try {
		return parseConnectionString(UI_STORAGE.getItem(UPSTREAM_PROXY_KEY) || '');
	} catch {
		return { mode: 'direct' };
	}
}
function formatConnectionSummary(cfg) {
	if (!cfg || cfg.mode === 'direct') return '';
	if (cfg.mode === 'proxy') {
		const auth = cfg.username ? `${encodeURIComponent(cfg.username)}@` : '';
		const host =
			cfg.host.includes(':') && !cfg.host.startsWith('[')
				? `[${cfg.host}]`
				: cfg.host;
		return `${cfg.type}://${auth}${host}:${cfg.port}`;
	}
	if (cfg.mode === 'wireguard') {
		return cfg.endpoint ? `wireguard://${cfg.endpoint}` : 'wireguard';
	}
	return '';
}
function formatConnectionBadge(cfg) {
	if (TOR_REQUESTED) return { label: 'Tor', tone: 'active' };
	if (!cfg || cfg.mode === 'direct') return { label: 'Direct', tone: '' };
	if (cfg.mode === 'proxy') {
		return {
			label: `${cfg.type.toUpperCase()} · ${cfg.host}:${cfg.port}`,
			tone: 'active',
		};
	}
	if (cfg.mode === 'wireguard') {
		return {
			label: `WireGuard · ${cfg.endpoint || cfg.bridge || 'configured'}`,
			tone: 'active',
		};
	}
	return { label: 'Direct', tone: '' };
}
function validateConnectionConfig(cfg) {
	if (!cfg || cfg.mode === 'direct') return null;
	if (cfg.mode === 'proxy') {
		if (!cfg.host) return 'Proxy host is required.';
		const port = Number(cfg.port);
		if (!Number.isInteger(port) || port < 1 || port > 65535)
			return 'Proxy port must be an integer between 1 and 65535.';
		return null;
	}
	if (cfg.mode === 'wireguard') {
		if (decodeBase64ByteLen(cfg.privateKey) !== 32)
			return 'WireGuard PrivateKey must be 32-byte base64.';
		if (decodeBase64ByteLen(cfg.peerPublicKey) !== 32)
			return 'WireGuard Peer PublicKey must be 32-byte base64.';
		if (cfg.presharedKey && decodeBase64ByteLen(cfg.presharedKey) !== 32)
			return 'WireGuard PresharedKey must be 32-byte base64.';
		if (!cfg.endpoint || !cfg.endpoint.includes(':'))
			return 'WireGuard Endpoint must be host:port.';
		if (!cfg.address)
			return 'WireGuard Interface Address (e.g. 10.66.66.2/32) is required.';
		if (cfg.mtu) {
			const mtu = Number(cfg.mtu);
			if (!Number.isInteger(mtu) || mtu < 576 || mtu > 65535)
				return 'WireGuard MTU must be between 576 and 65535.';
		}
		if (cfg.keepalive) {
			const ka = Number(cfg.keepalive);
			if (!Number.isInteger(ka) || ka < 0 || ka > 65535)
				return 'WireGuard PersistentKeepalive must be a non-negative integer.';
		}
		return null;
	}
	return 'Unknown connection mode.';
}
function savedUpstreamProxy() {
	const cfg = loadConnectionConfig();
	if (cfg.mode === 'proxy' && cfg.host) {
		return {
			type: cfg.type,
			host: cfg.host,
			port: Number(cfg.port) || DEFAULT_PROXY_PORTS[cfg.type] || 1080,
			...(cfg.username && { username: cfg.username }),
			...(cfg.password && { password: cfg.password }),
		};
	}
	if (cfg.mode === 'wireguard' && cfg.privateKey && cfg.peerPublicKey) {
		return {
			type: 'wireguard',
			privateKey: cfg.privateKey,
			peerPublicKey: cfg.peerPublicKey,
			endpoint: cfg.endpoint,
			address: cfg.address,
			...(cfg.presharedKey && { presharedKey: cfg.presharedKey }),
			...(cfg.dns && { dns: cfg.dns }),
			...(cfg.mtu && { mtu: Number(cfg.mtu) }),
			...(cfg.keepalive && { keepalive: Number(cfg.keepalive) }),
			...((cfg.bridge || CFG.wireguardBridge) && {
				bridge: cfg.bridge || CFG.wireguardBridge,
			}),
			...((cfg.module || CFG.wireguardModule) && {
				module: cfg.module || CFG.wireguardModule,
			}),
		};
	}
	return null;
}
function hasUpstreamProxy() {
	return Boolean(savedUpstreamProxy());
}
function edgeBundleEnabled() {
	return !TOR_REQUESTED && !hasUpstreamProxy();
}
function effectiveQuickLoad() {
	return Boolean(CFG.quickLoad) && edgeBundleEnabled();
}
function persistConnectionConfig(cfg) {
	try {
		if (!cfg || cfg.mode === 'direct')
			UI_STORAGE.removeItem(UPSTREAM_PROXY_KEY);
		else UI_STORAGE.setItem(UPSTREAM_PROXY_KEY, JSON.stringify(cfg));
	} catch {}
}
function syncProfileGlobals() {
	TOR_REQUESTED = PMProfile.tor;
	PROFILE = PMProfile.id;
	CODEC = TOR_REQUESTED && !OFFLINE ? 'siv' : 'xor';
	UI_STORAGE = PMProfile.storage;
	DIRECTORY = DIAL
		? TOR_REQUESTED
			? DIAL.torDirectory
			: DIAL.directory
		: TOR_REQUESTED
			? '/stomp-tor/'
			: '/stomp/';
	HTTP3 =
		!TOR_REQUESTED &&
		(new URLSearchParams(location.search).has('http3')
			? new URLSearchParams(location.search).get('http3') !== '0'
			: CFG.http3 !== false);
	WEB_TRANSPORT =
		!TOR_REQUESTED &&
		(new URLSearchParams(location.search).has('wt')
			? new URLSearchParams(location.search).get('wt') !== '0' &&
				(CFG.webTransport || true)
			: CFG.webTransport);
	SITE_POOL = computeSitePool();
	ADBLOCK = computeAdblock();
	SHIELDS_FORCED_DOWN = ADBLOCK.adblock === false;
	SESSION_KEY = PMProfile.sessionKey('stomp-demo:session');
	BAR_KEY = PMProfile.sessionKey('stomp-demo:bar');
}
// the transports and the built-in wisp live on the proxy origin
const proxyBase = () => (ISOLATED ? PROXY_ORIGIN : '');
// each transport's directory: the server names it by the hash of its files
// (`/epoxy/<hash>/`), which the browser keeps for good, so a reload does not
// revalidate the module and its wasm before the transport can start
const transportPath = (name) => CFG.transports?.[name] || `/${name}/`;
// STOMP_WISP_URL points the transports at an external wisp server (in
// production, the edge relay); otherwise the demo server's own /wisp/
const directRelayURL = () =>
	CFG.wisp ||
	`${(ISOLATED ? PROXY_ORIGIN : location.origin).replace(/^http/, 'ws')}/wisp/`;
const relayURL = () => {
	// in Tor mode, the client's own Wisp connection, to Tor relays only
	if (TOR_REQUESTED && !TOR_CLIENT) throw new Error(TOR_UNAVAILABLE);
	return directRelayURL();
};

// transports are described, not constructed: the controller imports and
// constructs the module in a dedicated worker (in isolation mode inside the
// controller frame on the proxy origin), off this page's thread, so a
// proxied page's synchronous XHR can be answered while it spins
const transports = {
	epoxy: () => ({
		// a test run's epoxy that also reaches the suites' fixture hosts
		// (demo/public/test/mixed-transport.mjs)
		module: CFG.testTransport
			? `${proxyBase()}/test/mixed-transport.mjs`
			: `${proxyBase()}${transportPath('epoxy')}index.mjs`,
		// Wisp v2: a relay that offers stream credit (0xE2) then holds back a
		// body read slowly on its own stream alone, as a socket's receive
		// window does (docs/webtransport.md, "Stream credit"); v1 has no
		// INFO to agree on it in
		options: [
			{
				wisp: relayURL(),
				wisp_v2: true,
				...(ECH_DNS && { ech_dns: ECH_DNS }),
			},
		],
		// stomp-h3 is looked for next to the transport module, and the test
		// transport is not next to epoxy's
		...(HTTP3 && {
			http3: CFG.testTransport
				? { module: `${proxyBase()}/epoxy/h3/stomp_h3.js` }
				: true,
		}),
		...(WEB_TRANSPORT && { webTransport: WEB_TRANSPORT }),
		...(SHARDS !== null && { shards: SHARDS }),
		...(savedUpstreamProxy() && { proxy: savedUpstreamProxy() }),
		...(OFFLINE && { host: OFFLINE.transportHost }),
	}),
	libcurl: () => ({
		module: `${proxyBase()}${transportPath('libcurl')}index.mjs`,
		// libcurl.js 0.7's default pool (50 total, 6 per host) deadlocks once a
		// page fans out more requests than that; see CHANGELOG known limitations
		options: [{ wisp: relayURL(), connections: [500, 400, 200] }],
		...(savedUpstreamProxy() && { proxy: savedUpstreamProxy() }),
		...(OFFLINE && { host: OFFLINE.transportHost }),
	}),
	// Tor mode's transport with the in-browser client, whichever of the
	// others is chosen for normal mode
	torClient: () => ({
		// the suites' stand-in (STOMP_TOR_CLIENT=stand-in): epoxy, which
		// reaches their fixture
		module: CFG.torStandIn
			? `${proxyBase()}/test/tor-stand-in.mjs`
			: (TOR_FILES.module ?? `${proxyBase()}/tor-client/transport.mjs`),
		options: [
			{
				wisp: relayURL(),
				channel: TOR_CLIENT_CHANNEL,
				// a new Tor session's first page (torSession)
				...(torSession.token && { session: torSession.token }),
				// (resolved here: the transport worker's base is its script's)
				...(typeof TOR_FILES.wasm === 'string' && {
					wasm: new URL(TOR_FILES.wasm, location.href).href,
				}),
				// the server's directory snapshot, a first visit's directory in
				// one fetch (tor-client/snapshot.mjs)
				...(typeof TOR_FILES.bootstrap === 'string' && {
					bootstrap: new URL(TOR_FILES.bootstrap, location.href).href,
				}),
				// offline.html's: a port to the client's worker of its own
				...OFFLINE?.torOptions?.(),
			},
		],
		// one Tor client for every tab (tor-client/shared.mjs), so no
		// shards of the transport either: each would run a client
		...(!CFG.torStandIn && {
			...(TOR_FILES.sharedWorker !== false && {
				sharedWorker:
					TOR_FILES.sharedWorker ?? `${proxyBase()}/tor-client/shared.mjs`,
			}),
			shards: 1,
		}),
		...(OFFLINE && { host: OFFLINE.transportHost }),
	}),
};
/** the descriptor of transport `name` in this page's mode */
const transportFor = (name) => transports[TOR_REQUESTED ? 'torClient' : name]();

let controller;

/** @type {{ frame: Frame, element: HTMLIFrameElement, url: string }[]} */
const tabs = [];
let activeTab = null;
/** vibeOS's desktop once loaded (pm/main.js "vibeOS"), and a tab its browser asks for */
let vibe = null;
let vibeCreating = false;

// hooks for the live reload client (/pm/dev.js, loaded by index.html under
// `npm run dev` only): it reloads the proxied frames when an inject bundle or
// the service worker is rebuilt, and needs to know which controller runs
if (CFG.dev) {
	window.__stompDev = Object.assign(window.__stompDev || {}, {
		tabs: () => tabs,
		reloadFrames: () => {
			for (const tab of tabs) tab.frame.reload();
			return tabs.length;
		},
	});
	// read when used: boot() falls back to same origin where isolation cannot run
	Object.defineProperty(window.__stompDev, 'isolated', {
		get: () => ISOLATED,
		configurable: true,
	});
}

function formatStatusPill(text, error) {
	if (!error) return text;
	const raw = String(text ?? '').trim();
	if (!raw) return 'Error';
	if (raw.length <= 24 && !/^Error:\s/i.test(raw)) return raw;
	const lower = raw.toLowerCase();
	if (
		lower.includes('invaliddnsname') ||
		lower.includes('dns') ||
		lower.includes('nxdomain') ||
		lower.includes('enotfound') ||
		lower.includes('name or service not known') ||
		lower.includes('failed to lookup address')
	) {
		return 'DNS error';
	}
	if (
		lower.includes('invalid url') ||
		lower.includes('invalid uri') ||
		lower.includes('malformed url') ||
		lower.includes('bad url')
	) {
		return 'Invalid URL';
	}
	if (
		lower.includes('timed out') ||
		lower.includes('timeout') ||
		lower.includes('etimedout') ||
		lower.includes('deadline exceeded')
	) {
		return 'Timed out';
	}
	if (
		lower.includes('blocked') ||
		lower.includes('forbidden') ||
		lower.includes('refused by policy')
	) {
		return 'Blocked';
	}
	if (
		lower.includes('econnrefused') ||
		lower.includes('connection refused') ||
		lower.includes('connection reset') ||
		lower.includes('hyper_util') ||
		lower.includes('hyper client') ||
		lower.includes('network') ||
		lower.includes('tls') ||
		lower.includes('ssl') ||
		lower.includes('certificate')
	) {
		return 'Connection error';
	}
	return 'Error';
}

function setStatus(text, error = false) {
	// the landing line, the live bar and every card's copy of the bar. It
	// says what the service worker, the transport and the tab's load are
	// doing, nothing of the extensions (their buttons and the Extensions
	// page say theirs, as Chrome's do)
	const fullText = String(text ?? '');
	const pillText = formatStatusPill(fullText, error);
	landingStatus.textContent = fullText;
	landingStatus.title = fullText;
	landingStatus.classList.toggle('error', error);
	const chips = document.querySelectorAll('.cardLabel .status');
	for (const node of [chromeStatus, ...chips]) {
		node.textContent = pillText;
		node.title = fullText;
		node.classList.toggle('error', error);
	}
}

// the address box's text stops short of the status chip and the star over
// its right end, whatever the status says; the cards' copies take the same
// room (--omni-end), so a card's bar stays a picture of the live one
// (none on a phone's bar, where only the token and passkey buttons stay
// there; the bar's last width while the bar is not drawn)
new ResizeObserver(() => {
	const end = $('omniEnd');
	if (end.offsetParent)
		document.documentElement.style.setProperty(
			'--omni-end',
			`${end.offsetWidth}px`,
		);
}).observe($('omniEnd'));

function preferredTransport() {
	try {
		const saved = UI_STORAGE.getItem('stomp-demo:transport');
		if (saved in transports && saved !== 'torClient') return saved;
	} catch {}
	return 'epoxy';
}

function rememberTransport(name) {
	try {
		UI_STORAGE.setItem('stomp-demo:transport', name);
	} catch {}
	transportSelect.value = name;
}

// the page's callbacks, the same for both controllers
// what a proxied page may use: the proxy origin is another origin than this
// page in isolation mode, and its frame gets no feature without its name,
// where a top has every one its browser lets this page have (fullscreen,
// autoplay, encrypted media, the motion sensors, payment, passkeys...).
// STomp keeps each site's answer to the powerful ones (docs/permissions.md).
// In a cross-origin isolated page, cross-origin-isolated is the
// controller's to name, for each slot
const FRAME_FEATURES = [
	'geolocation',
	'camera',
	'microphone',
	'clipboard-read',
	'clipboard-write',
	'midi',
	'display-capture',
	'screen-wake-lock',
	'local-fonts',
	'idle-detection',
	'window-management',
	'captured-surface-control',
	'local-network-access',
	'speaker-selection',
	// each site lists only the devices it chose (docs/permissions.md)
	'usb',
	'hid',
	'serial',
	'bluetooth',
];
const FRAME_ALLOW = (() => {
	let features = FRAME_FEATURES;
	try {
		features = document.featurePolicy.allowedFeatures();
	} catch {
		// no featurePolicy (not Chrome): the powerful ones
	}
	return features
		.filter(
			(feature) =>
				feature !== 'cross-origin-isolated' || !globalThis.crossOriginIsolated,
		)
		.join('; ');
})();

const PERMISSION_WORDS = {
	geolocation: 'know your location',
	camera: 'use your camera',
	microphone: 'use your microphone',
	notifications: 'show notifications',
	'clipboard-read': 'see text and images copied to the clipboard',
	midi: 'use your MIDI devices',
};

/**
 * A proxied site asks for a permission the browser already gave this proxy
 * for another site: ask the user for this one. Resolves true (Allow),
 * false (Block) or null (closed); one prompt at a time, newest last.
 */
let permissionQueue = Promise.resolve();
function askPermission({ origin, permission }) {
	const asked = permissionQueue.then(
		() =>
			new Promise((resolve) => {
				const box = document.createElement('div');
				box.id = 'permissionPrompt';
				box.className = 'permissionPrompt';
				box.setAttribute('role', 'dialog');
				const text = document.createElement('p');
				let host = origin;
				try {
					host = new URL(origin).host;
				} catch (error) {
					// shown as it came
				}
				text.textContent = `${host} wants to ${
					PERMISSION_WORDS[permission] ?? `use ${permission}`
				}`;
				const buttons = document.createElement('div');
				const button = (label, className, answer) => {
					const element = document.createElement('button');
					element.type = 'button';
					element.className = `btn ${className}`;
					element.textContent = label;
					element.addEventListener('click', () => {
						box.remove();
						resolve(answer);
					});
					buttons.append(element);
				};
				button('Block', 'block', false);
				button('Allow', 'allow btn-blu', true);
				button('Close', 'close', null);
				box.append(text, buttons);
				document.body.append(box);
			}),
	);
	permissionQueue = asked.catch(() => {});
	return asked;
}

// Passkeys for proxied sites (docs/passkeys.md): STomp is the passkey
// provider, in both modes. The service worker holds the keys and signs; this
// page is where the user is asked, in a sheet like Chrome's, about every
// passkey a site makes and every sign-in with one. `?passkeys=` is for the
// suites: `off` leaves the option out, `test` takes a page's timeout as given
// (as Chrome takes it with a virtual authenticator).
const PASSKEY_FLAGS = (
	new URLSearchParams(location.search).get('passkeys') ?? ''
).split(',');

/** the host a relying party id or an origin names, for the sheet's text */
const hostOf = (origin) => {
	try {
		return new URL(origin).host;
	} catch (error) {
		return origin;
	}
};

// User verification. A site is told the user was verified only when this
// page really verified them: with the platform's own user-verifying
// authenticator (Windows Hello, Touch ID, the device's screen lock) in a
// WebAuthn ceremony on this page's own origin, which no proxied page can
// answer. That needs a platform authenticator and an origin WebAuthn takes
// (a domain, not an address); without them the option says the host
// verifies nobody, sites see no user-verifying authenticator and get no UV
// flag, as natively on a machine without one.
const UNLOCK_KEY = 'pm.passkeyUnlock';
const hostDomain = !/^(\d+\.){3}\d+$|^\[/.test(location.hostname);

/** whether this page can verify the user (asked once, before the controller starts) */
async function hostVerifies() {
	try {
		if (
			!isSecureContext ||
			!hostDomain ||
			typeof PublicKeyCredential === 'undefined'
		) {
			return false;
		}
		return await Promise.race([
			PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
			new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
	} catch (error) {
		return false;
	}
}

const randomBytes = (length) => crypto.getRandomValues(new Uint8Array(length));
const toB64URL = (bytes) => {
	const arr = new Uint8Array(bytes);
	let text = '';
	for (let at = 0; at < arr.length; at += 0x8000)
		text += String.fromCharCode(...arr.subarray(at, at + 0x8000));
	return btoa(text)
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
};
const fromB64URL = (text) => {
	const std = text.replace(/-/g, '+').replace(/_/g, '/');
	const pad = std.length % 4;
	const padded = pad ? std + '='.repeat(4 - pad) : std;
	return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};
/** the UV flag of authenticator data (WebAuthn 6.1: bit 2 of the flags byte) */
const verifiedIn = (authData) => (new Uint8Array(authData)[32] & 0x04) !== 0;

/**
 * Verify the user with the platform authenticator, on this page's origin:
 * the first time, a credential of this page's own ("STomp passkeys") made
 * with user verification required, then an assertion of it with the same.
 * True only when the browser's own authenticator says it verified the user.
 */
async function verifyUser() {
	try {
		const kept = UI_STORAGE.getItem(UNLOCK_KEY);
		if (kept) {
			try {
				const assertion = await navigator.credentials.get({
					publicKey: {
						rpId: location.hostname,
						challenge: randomBytes(32),
						allowCredentials: [{ type: 'public-key', id: fromB64URL(kept) }],
						userVerification: 'required',
						timeout: 120000,
					},
				});
				return verifiedIn(assertion.response.authenticatorData);
			} catch (error) {
				// a declined verification is no verification. The platform may
				// no longer hold the credential (the user removed it), which reads
				// the same: the next verification makes one again
				UI_STORAGE.removeItem(UNLOCK_KEY);
				return false;
			}
		}
		const made = await navigator.credentials.create({
			publicKey: {
				rp: { id: location.hostname, name: 'STomp' },
				user: {
					id: randomBytes(16),
					name: 'STomp passkeys',
					displayName: 'STomp passkeys',
				},
				challenge: randomBytes(32),
				pubKeyCredParams: [
					{ type: 'public-key', alg: -7 },
					{ type: 'public-key', alg: -257 },
				],
				authenticatorSelection: {
					authenticatorAttachment: 'platform',
					residentKey: 'discouraged',
					userVerification: 'required',
				},
				attestation: 'none',
				timeout: 120000,
			},
		});
		UI_STORAGE.setItem(UNLOCK_KEY, toB64URL(made.rawId));
		return verifiedIn(made.response.getAuthenticatorData());
	} catch (error) {
		return false;
	}
}

/** how long a sheet ignores clicks and keys after it shows (Chrome's dialogs do the same), so a key meant for the page cannot confirm it */
const SHEET_GUARD_MS = 500;

/**
 * The classes of a sheet's parts: the passkey sheet's own, or the
 * extension dialogs' (Chrome's install and uninstall dialogs), which are
 * the Remove bubble's head and the settings dialog's buttons on the
 * settings dialog's surface
 */
const SHEET_LOOKS = {
	passkey: {
		box: 'permissionPrompt passkeyPrompt',
		head: 'passkeyHead',
		icon: '',
		title: 'title',
		detail: 'detail',
		items: 'items',
		buttons: 'passkeyButtons',
		button: 'btn',
		close: 'close',
	},
	extension: {
		box: 'extInstall',
		head: 'extDialogHead',
		icon: 'extDialogIcon',
		title: 'extDialogTitle',
		detail: 'extInstallLead',
		items: 'extInstallList',
		buttons: 'spRowButtons extDialogButtons',
		button: 'spBtn',
		close: 'ghost close',
	},
};

/**
 * One passkey sheet: a `title`, lines of `detail` (and `items`, a list of
 * `{ message, details }`), a button per entry of `choices` ([label, answer,
 * className, sub]) and one that closes it. `icon` is the image beside the
 * title (the passkey's by default). `look` names its SHEET_LOOKS, and
 * `focusClose` starts the focus on the closing button instead of the first
 * choice.
 * Resolves the chosen answer, or null when it was closed, Escape was
 * pressed, or `signal` aborted (the page gave up). A modal dialog: the focus
 * moves into it and stays there, and goes back where it was after.
 */
let passkeyQueue = Promise.resolve();
function passkeyPrompt({
	title,
	detail = [],
	items = [],
	icon: iconSrc = '/pm/icons/passkey.svg',
	trustedOnly = false,
	look: lookName = 'passkey',
	focusClose = false,
	choices,
	close,
	signal,
}) {
	const look = SHEET_LOOKS[lookName];
	const asked = passkeyQueue.then(
		() =>
			new Promise((resolve) => {
				if (signal.aborted) return resolve(null);
				const opener = document.activeElement;
				const box = document.createElement('div');
				box.id = 'passkeyPrompt';
				box.className = look.box;
				box.setAttribute('role', 'dialog');
				box.setAttribute('aria-modal', 'true');
				box.setAttribute('aria-labelledby', 'passkeyPromptTitle');
				const settle = (answer) => {
					box.remove();
					removeEventListener('keydown', onKey, true);
					if (opener && opener.isConnected && opener !== document.body)
						opener.focus?.();
					resolve(answer);
				};
				signal.addEventListener('abort', () => settle(null), { once: true });
				const head = document.createElement('div');
				head.className = look.head;
				const icon = document.createElement('img');
				if (look.icon) icon.className = look.icon;
				icon.src = iconSrc;
				icon.alt = '';
				const line = document.createElement('p');
				line.id = 'passkeyPromptTitle';
				line.className = look.title;
				line.textContent = title;
				head.append(icon, line);
				box.append(head);
				const more = document.createElement('div');
				more.id = 'passkeyPromptDetail';
				for (const text of detail.filter(Boolean)) {
					const row = document.createElement('p');
					row.className = look.detail;
					row.textContent = text;
					more.append(row);
				}
				if (items.length) {
					const list = document.createElement('ul');
					list.className = look.items;
					for (const item of items) {
						const entry = document.createElement('li');
						entry.textContent = item.message;
						if (item.details?.length) {
							const sub = document.createElement('ul');
							for (const text of item.details) {
								const line = document.createElement('li');
								line.textContent = text;
								sub.append(line);
							}
							entry.append(sub);
						}
						list.append(entry);
					}
					more.append(list);
				}
				// (an extension that asks for nothing has no "It can:", as Chrome's)
				if (more.childNodes.length || lookName === 'passkey') {
					box.append(more);
					box.setAttribute('aria-describedby', 'passkeyPromptDetail');
				}
				const buttons = document.createElement('div');
				buttons.className = look.buttons;
				const all = [];
				const button = (label, className, answer, sub) => {
					const element = document.createElement('button');
					element.type = 'button';
					element.className = `${look.button} ${className}`.trim();
					element.textContent = label;
					if (sub) {
						const small = document.createElement('small');
						small.textContent = sub;
						element.append(small);
					}
					element.disabled = true;
					element.addEventListener('click', (event) => {
						if (!trustedOnly || event.isTrusted) settle(answer);
					});
					buttons.append(element);
					all.push(element);
				};
				for (const [label, answer, className, sub] of choices)
					button(label, className ?? 'account btn-blu', answer, sub);
				button(close, look.close, null);
				const closer = all.at(-1);
				box.append(buttons);
				const onKey = (event) => {
					if (!box.isConnected) return;
					if (event.key === 'Escape') {
						event.preventDefault();
						event.stopPropagation();
						settle(null);
					} else if (event.key === 'Tab') {
						// the focus stays in the sheet
						const live = all.filter((element) => !element.disabled);
						if (!live.length) return event.preventDefault();
						const at = live.indexOf(document.activeElement);
						const next = event.shiftKey
							? (at <= 0 ? live.length : at) - 1
							: (at + 1) % live.length;
						event.preventDefault();
						live[next].focus();
					}
				};
				addEventListener('keydown', onKey, true);
				document.body.append(box);
				// nothing confirms before the guard has passed: a key or a click
				// meant for the page under the sheet does not
				setTimeout(() => {
					for (const element of all) element.disabled = false;
					(focusClose
						? closer
						: (all.find((element) => element !== closer) ?? closer)
					).focus();
				}, SHEET_GUARD_MS);
				box.tabIndex = -1;
				box.focus();
			}),
	);
	passkeyQueue = asked.catch(() => {});
	return asked;
}

/**
 * The Chrome Web Store's dialogs (controller.extensions.onPrompt), as
 * Chrome words them: "Add "<name>"?" with what the extension can do and
 * Add extension, or "Remove "<name>"?" with Remove. The store's page asked
 * on a click of its button; the worker made the request and checked the
 * page is the store's. Chrome's install dialog starts on Cancel.
 */
function askExtension(prompt) {
	const install = prompt.kind === 'install';
	return passkeyPrompt({
		trustedOnly: true,
		look: 'extension',
		focusClose: install,
		title: install ? `Add "${prompt.name}"?` : `Remove "${prompt.name}"?`,
		icon: prompt.iconUrl || '/pm/icons/extensions.svg',
		detail: install && prompt.permissions.length ? ['It can:'] : [],
		items: install ? prompt.permissions : [],
		choices: [[install ? 'Add extension' : 'Remove', true, '']],
		close: 'Cancel',
		signal: new AbortController().signal,
	}).then((answer) => answer === true);
}

/** the line a request made in a frame of another site adds */
const framedOn = (request) =>
	request.topOrigin ? `Asked in a frame on ${hostOf(request.topOrigin)}.` : '';

/** the account chooser of a sign-in: one button per passkey that may answer */
function choosePasskey(request) {
	const site = request.rpId;
	if (!request.credentials.length)
		return passkeyPrompt({
			title: `You don't have a passkey for ${site} saved here`,
			detail: [
				'Passkeys saved in STomp are kept in this browser.',
				framedOn(request),
			],
			choices: [],
			close: 'Close',
			signal: request.signal,
		});
	return passkeyPrompt({
		title: `Use a saved passkey for ${site}`,
		detail: [framedOn(request)],
		choices: request.credentials.map((credential) => [
			credential.userName || credential.userDisplayName || 'Passkey',
			{ credential: credential.id },
			'account btn-blu',
			credential.userDisplayName &&
			credential.userDisplayName !== credential.userName
				? credential.userDisplayName
				: '',
		]),
		close: 'Cancel',
		signal: request.signal,
	});
}

/** the answer, verified by the platform when this page can and the site wants it */
async function withVerification(request, answer) {
	if (!answer) return null;
	if (!passkeysVerify || request.userVerification === 'discouraged')
		return answer;
	if (await verifyUser()) return { ...answer, userVerified: true };
	// a site that requires verification gets none without it
	return request.userVerification === 'required' ? null : answer;
}

/** the sheet of a registration: Create, or OK for a passkey the site already has */
async function createPasskey(request) {
	const site = request.rpId;
	const account = request.user.name || request.user.displayName;
	const answer = await passkeyPrompt(
		request.excluded
			? {
					title: `A passkey for ${site} is already saved here`,
					detail: [
						`For ${account}. The site will be told so.`,
						framedOn(request),
					],
					choices: [['OK', {}, 'allow btn-blu']],
					close: 'Cancel',
					signal: request.signal,
				}
			: {
					title: `Create a passkey for ${site}`,
					detail: [
						`For ${account}.`,
						'It is saved in this browser, for STomp only, and is not synced.',
						framedOn(request),
					],
					choices: [['Create', {}, 'allow btn-blu']],
					close: 'Cancel',
					signal: request.signal,
				},
	);
	// an excluded credential is said to the site without a verification
	return request.excluded ? answer : withVerification(request, answer);
}

/**
 * A proxied site makes a passkey or asks for a sign-in with one
 * (`passkeys.onRequest`): nothing is made or signed until the user says so
 * here, in this page, where no proxied page can click. A site that waits in
 * the background (conditional mediation) gets no sheet: the key button in
 * the address bar offers its passkeys (or, for a conditional create, to
 * save one) while its tab is in front.
 */
async function askPasskey(request) {
	if (!request.conditional)
		return request.type === 'create'
			? createPasskey(request)
			: withVerification(request, await choosePasskey(request));
	// conditional: wait for the user to ask, for as long as the page waits
	if (request.type === 'get' && !request.credentials.length) return null;
	const tab = tabs.find((t) => t.frame === request.frame) ?? activeTab;
	if (!tab) return null;
	return new Promise((resolve) => {
		const offer = {
			request,
			take: async () => {
				const answer =
					request.type === 'create'
						? await createPasskey(request)
						: await choosePasskey(request);
				if (!answer) return; // closed: the site still waits
				if (tab.passkeyOffer === offer) tab.passkeyOffer = null;
				syncPasskeyButton();
				resolve(
					request.type === 'create'
						? answer
						: await withVerification(request, answer),
				);
			},
		};
		tab.passkeyOffer = offer;
		syncPasskeyButton();
		request.signal.addEventListener(
			'abort',
			() => {
				if (tab.passkeyOffer === offer) tab.passkeyOffer = null;
				syncPasskeyButton();
				resolve(null);
			},
			{ once: true },
		);
	});
}

/** whether this page verifies users (hostVerifies, asked as the controller starts) */
let passkeysVerify = false;

/** the address bar's passkey button: there while the tab's site waits for one */
function syncPasskeyButton() {
	const button = $('toolPasskey');
	if (!button) return;
	const offer = activeTab?.passkeyOffer;
	button.hidden = !offer;
	const label =
		offer?.request.type === 'create'
			? 'Save a passkey'
			: 'Sign in with a passkey';
	button.title = label;
	button.setAttribute('aria-label', label);
}

// ---- the browser's keys ------------------------------------------------------
//
// Chrome's own shortcuts for the tab, as powerMouse's: Ctrl+R and F5 reload
// the tab, Ctrl+Shift+R, Shift+F5 and Ctrl+F5 reload it past the caches
// (Frame.reload's bypassCache, Chrome's hard reload), Ctrl+T opens a new tab
// with its address bar focused, Ctrl+Shift+T reopens the last tab closed
// (then the one before it) and Ctrl+W closes the tab. A Mac's are Cmd's,
// with no F5. The page's real reload never happens: in a text field too, as
// in Chrome, where these keys are no editing keys.
//
// In a tab Chrome keeps Ctrl+T, Ctrl+Shift+T and Ctrl+W (and Ctrl+N) for
// itself: no page gets them, so they open, reopen or close Chrome's own tab
// and powerMouse never hears of them, and nothing here pretends otherwise.
// In fullscreen a page gets them, and powerMouse also asks for them with
// the Keyboard Lock API (lockBrowserKeys); in the installed app's window
// Chrome reserves no shortcut at all (demo/README.md, The installed app).
// There they reach this page first and are its tabs'.

/** whether Chrome's shortcuts are Cmd's (a Mac's) rather than Ctrl's */
const MAC = /Mac/i.test(navigator.platform);

/** what runBrowserKey takes */
function isBrowserCommand(name) {
	return (
		name === 'reload' ||
		name === 'hardReload' ||
		name === 'newTab' ||
		name === 'restoreTab' ||
		name === 'closeTab'
	);
}

/**
 * The browser's command `event` is (Chrome's accelerators), null for any
 * other key. The letter is the one the keyboard's layout types, else (a
 * layout with no Latin letters) the key's place, as Chrome falls back to.
 * Its source runs in the proxied documents too (KEY_HOOK): it reads nothing
 * but its arguments.
 */
function browserKeyOf(event, mac) {
	if (event.altKey) return null;
	const letter = /^[a-z]$/i.test(event.key)
		? event.key.toLowerCase()
		: /^Key[A-Z]$/.test(event.code)
			? event.code.slice(3).toLowerCase()
			: '';
	const primary = mac
		? event.metaKey && !event.ctrlKey
		: event.ctrlKey && !event.metaKey;
	if (primary) {
		if (letter === 'r') return event.shiftKey ? 'hardReload' : 'reload';
		if (letter === 't') return event.shiftKey ? 'restoreTab' : 'newTab';
		if (letter === 'w' && !event.shiftKey) return 'closeTab';
		return null;
	}
	if (mac || event.metaKey || event.key !== 'F5') return null;
	return event.ctrlKey || event.shiftKey ? 'hardReload' : 'reload';
}

/** whether a tab is shown (else the home screen, the new tab page) */
const tabShown = () => !browser.classList.contains('hidden') && !!activeTab;

/**
 * A browser key on this page (a press in a proxied page comes from KEY_HOOK
 * once its page had it). A held key's repeats do nothing more, as one press
 * of Reload is one reload
 */
function runBrowserKey(command, repeat = false) {
	if (repeat) return;
	// vibeOS's browser window on top has the key
	if (vibeShown()) return vibe.runKey(command);
	const inTab = tabShown();
	if (command === 'reload' || command === 'hardReload') {
		// (the home screen's own reload keys are the browser's: onBrowserKey)
		if (inTab) reloadActiveTab({ bypassCache: command === 'hardReload' });
	} else if (command === 'newTab') openNewTab();
	else if (command === 'restoreTab') restoreClosedTab();
	else if (command === 'closeTab' && inTab) closeTab(activeTab);
}

/** a browser key pressed on this page, or in a tab's frame before its first document */
function onBrowserKey(event) {
	const command = browserKeyOf(event, MAC);
	if (!command) return;
	// a key on this page while vibeOS shows is the desktop's own (its
	// browser's shortcuts); a frame's, before its first document, is run here
	if (vibeShown() && event.currentTarget === window) return;
	// a reload key on the home screen (no tab shown) is the browser's own:
	// it reloads powerMouse, as on any page
	if (
		(command === 'reload' || command === 'hardReload') &&
		event.currentTarget === window &&
		!vibeShown() &&
		!tabShown()
	)
		return;
	event.preventDefault();
	runBrowserKey(command, event.repeat);
}
addEventListener('keydown', onBrowserKey, true);

// The demo's own keys (Ctrl+Shift+X, Escape, Alt+Left and Alt+Right) while
// a proxied page has focus: its key events never reach this window, so a
// host hook in every proxied document hands them over, as a browser's own
// shortcuts work whatever page has focus. Registered after the inject's
// hooks and the document's open, before the page's first script; the page
// still gets the keys (Ctrl+Shift+X with its default prevented, as here)
const KEY_MESSAGE = '$stompDemo$key';
//
// The extensions' keyboard shortcuts are the browser's too: the host hands
// a document the keys over a port of its own, and a key of one never
// reaches the page (Chrome's accelerators take it first). Chrome keeps
// them in the browser, so a document holds nothing of them until a key
// first can reach it: it asks for the port when it first gets the focus
// (or a key, for one focused from its start; a shortcut's modifier,
// pressed first, gives the answer time to arrive before the shortcut's
// own key). An ad frame the focus never reaches pays nothing.
//
// The browser's own keys (browserKeyOf) are this window's too. A reload key
// reaches the page first, as Chrome's does, and a page that cancels it keeps
// it: the frame's own reload is cancelled at once (it would reload the host
// page, every tab with it), and the tab reloads once the page had the key
// (stomp.holdDefault). Ctrl+T, Ctrl+Shift+T and Ctrl+W never reach a page in
// a Chrome tab; one reaches a frame only in fullscreen (where this window
// also holds those keys with the Keyboard Lock API, lockBrowserKeys) or in
// the installed app's window, and it is the host's alone there too.
const KEY_HOOK = `
if (stomp.kind === 'document') {
	const win = stomp.window;
	const browserKeyOf = ${browserKeyOf};
	let extensionKeys = null;
	const askKeys = () => {
		if (extensionKeys !== null) return;
		extensionKeys = [];
		if (win.top === win) return;
		const channel = new win.MessageChannel();
		channel.port1.onmessage = (event) => {
			extensionKeys = (event.data && event.data.keys) || [];
		};
		win.top.postMessage({ ${JSON.stringify(KEY_MESSAGE)}: { port: true } }, '*', [channel.port2]);
	};
	win.addEventListener('focus', askKeys, { once: true });
	win.addEventListener('keydown', (event) => {
		askKeys();
		const command = browserKeyOf(event, ${MAC});
		if (command) {
			const repeat = event.repeat;
			const post = () => win.top.postMessage({ ${JSON.stringify(KEY_MESSAGE)}: { browser: command, repeat } }, '*');
			if (command === 'reload' || command === 'hardReload') {
				if (stomp.holdDefault) stomp.holdDefault(event, post);
				else {
					event.preventDefault();
					post();
				}
				return;
			}
			event.preventDefault();
			event.stopImmediatePropagation();
			post();
			return;
		}
		const shortcut = event.ctrlKey && event.shiftKey && !event.altKey && event.code === 'KeyX';
		const arrow = event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight');
		const code = (event.ctrlKey ? '1' : '0') + (event.altKey ? '1' : '0') +
			(event.shiftKey ? '1' : '0') + (event.metaKey ? '1' : '0') + ':' + event.code;
		const extension = extensionKeys.includes(code);
		if (!shortcut && !arrow && !extension && event.key !== 'Escape') return;
		if (shortcut || extension) event.preventDefault();
		if (extension) event.stopImmediatePropagation();
		// (whether the document was still loading as the key went down: the
		// browser's own Stop, which follows a key the page left alone, may
		// have completed it by the time the host hears of the key)
		const loading = win.document.readyState !== 'complete';
		const post = () => win.top.postMessage({ ${JSON.stringify(KEY_MESSAGE)}: {
			key: event.key, code: event.code, ctrlKey: event.ctrlKey,
			shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey,
			prevented: event.defaultPrevented, loading,
		} }, '*');
		// Escape is the browser's once the page is done with it, as Chrome's
		// Stop takes it (a page that prevents it keeps it)
		if (!shortcut && !arrow && !extension) win.setTimeout(post, 0);
		else post();
	}, true);
}`;
// A tab's page is loading from the start of a navigation the page makes
// (Chrome's load starts there, not at the next document) and from the
// first script of its document until the document is complete (or
// stopped, which completes it): the document tells the host, so the
// address bar's Reload is Stop meanwhile, whoever started the load (a link
// of the page's as much as the bar). Each word carries an id of its own: a
// document left while it loads completes too, and that is not the end of
// the load after it. A navigation the page intercepts (the Navigation
// API's) loads until its handlers are done, as in Chrome. A word of a
// start carries when it was said (a navigation's, when it started), on
// the host's clock, so one that comes after the tab's load was stopped or
// ended counts for nothing (a document's word can come after the frame's
// load event, which ended that load). A document that is the browser's
// top (a popup the page opened keeps a window of its own) has no tab to
// tell, and its word would be a message to the page itself
const LOAD_MESSAGE = '$stompDemo$load';
const LOAD_HOOK = `
if (stomp.kind === 'document' && stomp.isTop && stomp.window.top !== stomp.window) {
	const win = stomp.window;
	const doc = win.document;
	const origin = win.performance.timeOrigin;
	const tell = (state, id, at) => win.top.postMessage({ ${JSON.stringify(LOAD_MESSAGE)}: { state, id, at } }, '*');
	if (doc.readyState !== 'complete') {
		const id = String(Math.random());
		tell('start', id, origin + win.performance.now());
		const done = () => {
			if (doc.readyState !== 'complete') return;
			doc.removeEventListener('readystatechange', done);
			tell('done', id);
		};
		doc.addEventListener('readystatechange', done);
	}
	const navigation = win.navigation;
	if (navigation) navigation.addEventListener('navigate', (event) => {
		if (event.downloadRequest !== null || (event.destination.sameDocument && !event.canIntercept)) return;
		const at = origin + event.timeStamp;
		// (once the page's own listeners had it: one may cancel it or intercept it)
		win.setTimeout(() => {
			if (event.defaultPrevented) return;
			const transition = navigation.transition;
			if (!transition && event.destination.sameDocument) return;
			const id = String(Math.random());
			tell('leave', id, at);
			if (transition) transition.finished.then(() => tell('done', id), () => tell('done', id));
		}, 0);
	});
}`;
addEventListener('message', (event) => {
	const key = event.data?.[KEY_MESSAGE];
	if (!key) return;
	if (key.port) {
		// a document's port for the shortcuts' keys (the last 256 kept). Only
		// the hooks' raw code reaches this window, and what it gets is the
		// shortcuts' keys, so the port is taken without a frame lookup: every
		// frame the focus reaches asks once, and the host reads nothing of
		// its windows for it
		const port = event.ports[0];
		if (!port) return;
		extKeyPorts.add(port);
		if (extKeyPorts.size > 256)
			extKeyPorts.delete(extKeyPorts.values().next().value);
		port.postMessage({ keys: [...extShortcuts.keys()] });
		return;
	}
	if (key.browser !== undefined) {
		// the tab's page had the key (an extension's popup has no tab to act on)
		if (
			isBrowserCommand(key.browser) &&
			activeTab &&
			isFrameOf(activeTab.element, event.source)
		)
			runBrowserKey(key.browser, !!key.repeat);
		return;
	}
	if (!(
		tabs.some((tab) => isFrameOf(tab.element, event.source)) ||
		isFrameOf(extPopup, event.source)
	))
		return;
	const forwarded = new KeyboardEvent('keydown', {
		key: String(key.key),
		code: String(key.code),
		ctrlKey: !!key.ctrlKey,
		shiftKey: !!key.shiftKey,
		altKey: !!key.altKey,
		metaKey: !!key.metaKey,
		cancelable: true,
	});
	// the page prevented it: what the browser does with an unhandled key
	// (Escape's Stop) is not done
	if (key.prevented) forwarded.preventDefault();
	// Escape in a document that was loading: its load is stopped, though
	// the document may have completed since
	else if (key.key === 'Escape' && key.loading) escapeInLoad = forwarded;
	dispatchEvent(forwarded);
});
/**
 * Whether `source` is the window of `element` (or of the iframe in it: the
 * extension popup's box) or a frame inside it, found
 * from the tab down: by index into each window's frames, which no page
 * script answers, and a count read with this page's own getter. Never up
 * by `parent`: in same-origin mode that read runs the frame's own getter,
 * as the page's own read would, and nothing this page reads may change
 * what a page sees
 */
const frameCount = Object.getOwnPropertyDescriptor(window, 'length').get;
function isFrameOf(element, source) {
	const search = (window, depth) => {
		if (window === source) return true;
		if (depth >= 16) return false;
		let count = 0;
		try {
			count = Reflect.apply(frameCount, window, []);
		} catch {
			// a window of another origin (isolated mode): its count is the
			// browser's whatever its page did
			count = window.length;
		}
		for (let index = 0; index < count; index++)
			if (search(window[index], depth + 1)) return true;
		return false;
	};
	const tab =
		element.contentWindow ??
		element.querySelector?.('iframe')?.contentWindow ??
		null;
	return tab !== null && search(tab, 0);
}

// A bookmark keeps its site's icon as a small picture. The host page cannot
// load it itself: it is outside the service worker's scope, so its request
// would leave the proxy. Every proxied top document hands the host a port
// (not a popup, which is its own top: its page would hear the message),
// and any of them loads any bookmark's icon on request, as a picture: an
// <img> whose src the inject routes (so neither the page's CSP nor a
// cross-origin icon host's missing CORS headers stop it), read back with
// createImageBitmap as it was before the inject's hooks (the route is the
// page's own origin to the browser), at 64 px at the most. The same port
// gives a page's description (its meta description, else its og:description)
// when the user bookmarks it, and at no other time
const ICON_MESSAGE = '$stompDemo$icon';
const ICON_HOOK = `
if (stomp.kind === 'document' && stomp.isTop && stomp.window.top !== stomp.window) {
	const win = stomp.window;
	const apply = win.Reflect.apply;
	const bitmap = win.createImageBitmap;
	const Image = win.Image;
	const query = win.Document.prototype.querySelector;
	const read = win.Element.prototype.getAttribute;
	const document = win.document;
	const channel = new win.MessageChannel();
	const describe = () => {
		for (const selector of [
			'meta[name="description" i]',
			'meta[property="og:description" i]',
		]) {
			const meta = apply(query, document, [selector]);
			const content = meta && apply(read, meta, ['content']);
			if (content && content.trim()) return content;
		}
		return null;
	};
	channel.port1.onmessage = async (event) => {
		const { id, url } = event.data || {};
		if (event.data && event.data.describe) {
			// the head is parsed by then
			if (document.readyState === 'loading')
				await new win.Promise((resolve) =>
					document.addEventListener('DOMContentLoaded', resolve, { once: true }),
				);
			let description = null;
			try {
				description = describe();
			} catch {}
			channel.port1.postMessage({ id, description });
			return;
		}
		let picture = null;
		try {
			const image = new Image();
			image.src = url;
			await image.decode();
			const width = image.naturalWidth || 64;
			const height = image.naturalHeight || 64;
			const scale = Math.min(1, 64 / Math.max(width, height));
			picture = await apply(bitmap, win, [image, {
				resizeWidth: Math.max(1, Math.round(width * scale)),
				resizeHeight: Math.max(1, Math.round(height * scale)),
				resizeQuality: 'high',
			}]);
		} catch {}
		channel.port1.postMessage({ id, picture }, picture ? [picture] : []);
	};
	win.top.postMessage({ ${JSON.stringify(ICON_MESSAGE)}: true }, '*', [channel.port2]);
}`;
addEventListener('message', (event) => {
	if (!event.data?.[ICON_MESSAGE] || !event.ports[0]) return;
	const tab = tabs.find((t) => t.element.contentWindow === event.source);
	if (!tab) return;
	tab.iconPort = event.ports[0];
	fillIcons(); // a bookmark that waited for a page to ask through
	fillDescriptions();
});

// "Sign in with token" for Discord, mirroring the well-known community
// bookmarklet: the user pastes their OWN Discord account token into the
// chrome button (#toolToken) and it is written straight into the proxied
// discord.com page's OWN localStorage, so Discord logs in on reload.
//
// SECURITY: the token never leaves this browser. It is handed to the proxied
// Discord document over a same-browser MessagePort only, written only into
// that document's localStorage, and nowhere else: never a network request,
// never logged, never stored anywhere else. The host side (the click
// handler below) posts it to the page's port; the page writes it and
// navigates. Everything is gated strictly to the real host discord.com /
// *.discord.com, read from the page's real URL (stomp.origin), so no other
// site ever gets the port or the button.
//
// This is a `post` hook (after the inject installed its storage hooks,
// before the page's first script): the token must go into the SAME store
// Discord's client reads, which under STomp is the inject's per-origin
// localStorage, and that store exists only once the hooks are installed.
// It still runs before Discord's own scripts, which delete window.localStorage
// early, so the captured store keeps working after that deletion.
const TOKEN_MESSAGE = '$stompDemo$token';
const TOKEN_HOOK = `
if (stomp.kind === 'document' && stomp.isTop && stomp.window.top !== stomp.window) {
	const win = stomp.window;
	let host = '';
	try { host = new win.URL(stomp.origin).hostname; } catch {}
	if (host === 'discord.com' || host.endsWith('.discord.com')) {
		// the page's own localStorage, captured now before Discord deletes it:
		// the token is written here and nowhere else; it never leaves the browser
		const store = win.localStorage;
		const channel = new win.MessageChannel();
		channel.port1.onmessage = (event) => {
			const token = event.data && event.data.token;
			if (typeof token !== 'string') return;
			try {
				store.token = win.JSON.stringify(token);
				// go to the home route so Discord logs in with the token, as the
				// bookmarklet's reload does. This is raw host code: win.location
				// is the real, unrouted location, so a click on an <a> is used
				// instead, whose href the inject routes (as every proxied link),
				// keeping the navigation inside the proxy.
				const link = win.document.createElement('a');
				link.href = '/channels/@me';
				(win.document.body || win.document.documentElement).appendChild(link);
				link.click();
				link.remove();
			} catch {}
		};
		win.top.postMessage({ ${JSON.stringify(TOKEN_MESSAGE)}: true }, '*', [channel.port2]);
	}
}`;
addEventListener('message', (event) => {
	if (!event.data?.[TOKEN_MESSAGE] || !event.ports[0]) return;
	const tab = tabs.find((t) => t.element.contentWindow === event.source);
	if (!tab) return;
	tab.tokenPort = event.ports[0];
	syncTokenButton(); // the button can show now the page can take the token
});

const controllerCallbacks = {
	hooks: {
		init: {
			pre: { source: ICON_HOOK },
			post: { source: `${KEY_HOOK}\n${LOAD_HOOK}\n${TOKEN_HOOK}` },
		},
	},
	// per-site shields (the content blocker's UI): the state this page kept,
	// and a callback to persist each change back to it
	shields: initialShields(),
	onShieldsChange: persistShields,
	onAdSlot: (slot, frame) => window.__pmAds?.handleAdSlot?.(slot, frame),
	// a site asks for a permission another site was given (the browser's own
	// prompt asked for the first)
	onPermissionRequest: askPermission,
	// the demo's own page for a document the proxy could not produce
	errorPage: '/error.html',
	// every proxied request, for the request viewer
	onRequest: recordRequest,
	...(TRANSPORT_DEBUG_QUERY && { debugTransport: true }),
	// a page's window.open / target=_blank becomes a tab here, never a
	// bare proxied popup (the page sees null, like a popup blocker)
	onOpen: (url) => navigate(url, { newTab: true }),
	// the page reports its URL and title as they change
	onNavigate: (info, frame) => {
		const tab = tabs.find((t) => t.frame === frame);
		if (!tab) return;
		// while a navigation is on its way, the document it leaves still
		// reports: that is not where the tab is going
		tab.reported = info.url;
		tab.stayedOn = null;
		settleGoing(tab);
		if (!tab.goingTo) {
			tab.url = info.url;
			tab.onionLocation = info.onionLocation ?? null;
		}
		tab.icon = info.icon;
		recordUrl(tab);
		// its load ended before its address was known: the page is there
		if (tab.loadedUnknown && info.url && !tab.loading) {
			tab.loadedUnknown = false;
			if (tab === activeTab) setStatus('Ready');
		}
		if (tab === activeTab) syncOmnibox();
		syncCardBar(tab); // its card in the switcher, if there is one
		fillIcons(); // its page may have declared an icon a bookmark lacks
		fillDescriptions(); // or be the page a new bookmark waits for
	},
};

let controllerStartGen = 0;

function disposeControllerSafe(ctrl) {
	if (!ctrl) return;
	try {
		if (typeof ctrl.dispose === 'function') ctrl.dispose();
		else ctrl.close?.();
	} catch {}
	try {
		ctrl.element?.remove?.();
	} catch {}
}

async function startController(name) {
	const gen = ++controllerStartGen;
	badge(
		'Mode',
		ISOLATED
			? `isolated: proxy on ${PROXY_ORIGIN}${SITE_POOL ? ` and a pool of ${SITE_POOL.length} more ports` : ''}, host on ${location.origin}`
			: SITE_POOL
				? `same origin (${location.origin}), sites on a pool of ${SITE_POOL.length} more ports`
				: `same origin (${location.origin})`,
		'green',
	);
	// how the tabs are shown (the frames' URLs: the call page's, or each
	// document's route where the page cannot dial)
	if (JUST_CALL)
		badge(
			'Dialing',
			`on: every frame is the call page ${DIRECTORY}${assetName('callPage')}`,
			'green',
		);
	else if (DIAL_FALLBACK)
		badge(
			'Dialing',
			`off (${DIAL_FALLBACK}): tabs are shown the classic way, each frame at its page's route`,
			'orange',
		);
	transportName = name;
	// the console's line is the transport's own ([wisp], when it connects);
	// About shows the fact
	badgeFacts.set('Transport', transportFact(name));

	// no id is given: the controller keeps one per open tab from visit to
	// visit, so the browser keeps the compiled code of the scripts proxied
	// pages load (it does so only for the same URL, and routed URLs start
	// with the id)
	// `?fedcm=test` is for the suites: a proxied page's FedCM requests end
	// without the delays Chrome gives them, as under DevTools' FedCm.enable
	if (new URLSearchParams(location.search).get('fedcm') === 'test')
		controllerCallbacks.fedcmTesting = true;
	// passkeys for proxied sites, asked about here (docs/passkeys.md), with
	// a real user verification when this page can make one
	if (!PASSKEY_FLAGS.includes('off')) {
		passkeysVerify = await hostVerifies();
		if (gen !== controllerStartGen) return false;
		controllerCallbacks.passkeys = {
			onRequest: askPasskey,
			...(passkeysVerify && { userVerification: true }),
			...(PASSKEY_FLAGS.includes('test') && { testing: true }),
		};
	}
	const shadowMode = isShadowEngine();
	let nextController;
	if (shadowMode && !OFFLINE) {
		setStatus(`Loading ${transportLabel(name)}…`);
		nextController = new StompController({
			serviceWorker: false,
			directOnly: true,
			renderMode: 'shadow',
			quickLoad: effectiveQuickLoad(),
			transport: transportFor(name),
			directory: DIRECTORY,
			...(PROFILE && { profile: PROFILE }),
			assets: ASSETS,
			codec: CODEC,
			...(USER_AGENT && { userAgent: USER_AGENT }),
			...(new URLSearchParams(location.search).get('carrierhost') === '0' && {
				carrierHost: false,
			}),
			...ADBLOCK,
			...controllerCallbacks,
		});
	} else if (ISOLATED) {
		setStatus('Starting controller frame…');
		nextController = new StompRemoteController({
			proxyOrigin: PROXY_ORIGIN,
			directory: DIRECTORY,
			...(PROFILE && { profile: PROFILE, freshProfile: torSession.fresh }),
			assets: ASSETS,
			transport: transportFor(name),
			codec: CODEC,
			...(USER_AGENT && { userAgent: USER_AGENT }),
			cache: CACHE,
			serviceWorkers: SERVICE_WORKERS,
			serviceWorkerTimeout: SERVICE_WORKER_TIMEOUT,
			serviceWorkerEventDelay: SERVICE_WORKER_EVENT_DELAY,
			...(SITE_POOL && { sitePool: { origins: SITE_POOL } }),
			...ADBLOCK,
			...controllerCallbacks,
		});
	} else {
		setStatus('Registering service worker…');
		// registers serviceWorker.js from the directory with that scope; the
		// controller waits for the worker to activate before its first
		// handshake, so it is made at once (not after
		// StompController.register(), which resolves once the worker is
		// activated): its transport, the transport worker, epoxy's module and
		// the wisp carrier, comes up while a first visit's worker installs.
		// register()'s own promise goes to it unawaited, so that the
		// controller's modules start while the script is fetched too.
		// register() with the script URL a registration already has checks
		// for no update: a worker of an earlier deploy would stay in charge
		// until the browser's own check. One of the protected build speaks
		// none of this page's messages (estrogen renames them every build)
		// and never answers its handshake, so the update is asked for now,
		// and the controller binds to the new worker as it activates
		const registration = OFFLINE
			? await OFFLINE.ready
			: navigator.serviceWorker
					.register(
						`${DIRECTORY}${assetName('serviceWorker')}${StompController.profileWorker(PROFILE)}`,
						{ scope: DIRECTORY, updateViaCache: 'none' },
					)
					.then((made) => {
						if (gen !== controllerStartGen || isShadowEngine()) {
							made.unregister().catch(() => {});
							return made;
						}
						if (made.active && !made.installing && !made.waiting)
							queueDeferredSwUpdate(made);
						return made;
					});
		if (gen !== controllerStartGen) return false;
		setStatus(`Loading ${transportLabel(name)}…`);
		nextController = new StompController({
			serviceworker: registration,
			transport: transportFor(name),
			directory: DIRECTORY,
			...(PROFILE && { profile: PROFILE }),
			assets: ASSETS,
			codec: CODEC,
			...(USER_AGENT && { userAgent: USER_AGENT }),
			// dialing's call page and calls exist for this
			// controller only (justCallStomp)
			...(JUST_CALL && { dialing: true }),
			renderMode: shadowMode ? 'shadow' : 'iframe',
			quickLoad: effectiveQuickLoad(),
			// ?carrierhost=0: this visit's transport opens its own carrier
			...(new URLSearchParams(location.search).get('carrierhost') === '0' && {
				carrierHost: false,
			}),
			// (a content slot's agent and worker start with the first site
			// shown from it, never as a spare: docs/content-slots.md)
			...(SITE_POOL && {
				sitePool: { origins: SITE_POOL, ...(JUST_CALL && { warm: false }) },
			}),
			cache: CACHE,
			serviceWorkers: SERVICE_WORKERS,
			serviceWorkerTimeout: SERVICE_WORKER_TIMEOUT,
			serviceWorkerEventDelay: SERVICE_WORKER_EVENT_DELAY,
			...ADBLOCK,
			...controllerCallbacks,
			...OFFLINE?.controllerInit,
		});
	}
	if (gen !== controllerStartGen) {
		disposeControllerSafe(nextController);
		return false;
	}
	controller = nextController;
	window.controller = nextController; // handy from devtools
	nextController.extensions.onPrompt(askExtension);
	watchCarrier(nextController);

	setStatus(
		nextController.directOnly
			? `Starting ${transportLabel(name)}…`
			: 'Waiting for the service worker…',
	);
	try {
		await nextController.wait(5000);
	} catch (error) {
		if (gen !== controllerStartGen || controller !== nextController) {
			disposeControllerSafe(nextController);
			return false;
		}
		throw error;
	}
	if (gen !== controllerStartGen || controller !== nextController) {
		disposeControllerSafe(nextController);
		return false;
	}
	flushWispAssets();
	window.__pmAds?.onControllerReady?.(nextController);
	return true;
}

let booted = null;
let deferredSwUpdate = null;
function scheduleDeferredSwUpdate(reg) {
	if (!reg?.active || reg.installing || reg.waiting) return;
	const run = () => {
		if (reg.active && !reg.installing && !reg.waiting)
			reg.update().catch(() => {});
	};
	if (typeof requestIdleCallback === 'function')
		requestIdleCallback(run, { timeout: 4000 });
	else setTimeout(run, 4000);
}
function queueDeferredSwUpdate(reg) {
	if (!reg?.active || reg.installing || reg.waiting) return;
	if (!booted) {
		deferredSwUpdate = reg;
		return;
	}
	booted?.then(
		() => scheduleDeferredSwUpdate(reg),
		() => scheduleDeferredSwUpdate(reg),
	);
}

function prewarmShadowWasm(scope) {
	if (!isShadowEngine()) return;
	const vdom = globalThis.STompVdom;
	if (typeof vdom?.prewarmVdomWasmModules === 'function') {
		try {
			void vdom.prewarmVdomWasmModules(scope);
		} catch {
			// Ignore prewarm failures; navigation will load lazily.
		}
	}
}

const hotPrerenders = new Map();
const HOT_PRERENDER_MAX =
	typeof navigator !== 'undefined' && navigator.hardwareConcurrency >= 8
		? 4
		: 2;
const HOT_PRERENDER_TTL_MS = 120_000;

function clearHotPrerenders() {
	for (const entry of hotPrerenders.values()) {
		if (entry.timer) clearTimeout(entry.timer);
		try {
			entry.frame?.dispose?.();
		} catch {}
		try {
			entry.element?.remove?.();
		} catch {}
	}
	hotPrerenders.clear();
}

function startHotPrerender(rawUrl) {
	const useShadow = isShadowEngine();
	if (
		REMOTE_MODE ||
		TOR_REQUESTED ||
		OFFLINE ||
		!controller ||
		switchingPromise
	) {
		return;
	}
	if (useShadow && typeof controller.createShadowFrame !== 'function') {
		return;
	}
	if (!useShadow && typeof controller.createFrame !== 'function') {
		return;
	}
	const norm = normalizeUrl(rawUrl);
	if (!norm || !/^https?:/i.test(norm) || hotPrerenders.has(norm)) return;
	if (
		useShadow &&
		norm.startsWith('https://discord.com/') &&
		typeof controller.prewarmShadowWebSocket === 'function'
	) {
		controller.prewarmShadowWebSocket(
			'wss://remote-auth-gateway.discord.gg/?v=2',
			'https://discord.com',
		);
	}
	while (hotPrerenders.size >= HOT_PRERENDER_MAX) {
		const oldestKey = hotPrerenders.keys().next().value;
		const oldest = hotPrerenders.get(oldestKey);
		hotPrerenders.delete(oldestKey);
		if (oldest) {
			if (oldest.timer) clearTimeout(oldest.timer);
			try {
				oldest.frame?.dispose?.();
			} catch {}
			try {
				oldest.element?.remove?.();
			} catch {}
		}
	}
	const element = document.createElement(useShadow ? 'div' : 'iframe');
	element.className = 'frame prerender-hot';
	if (useShadow) {
		element.tabIndex = -1;
		element.setAttribute('data-render-engine', 'shadow');
	} else {
		element.setAttribute('data-native-realm', '');
		element.title = 'Proxied page';
		element.allow = FRAME_ALLOW;
	}
	// Keep opacity:0 instead of visibility:hidden/display:none so Discord's
	// layout, WebSocket, and QR code SVG boot live at full viewport dimensions.
	element.style.position = 'fixed';
	element.style.inset = '0';
	element.style.width = '100vw';
	element.style.height = '100vh';
	element.style.opacity = '0';
	element.style.pointerEvents = 'none';
	element.style.zIndex = '-1';
	element.inert = true;
	// Mount on document.body because #browser has display:none on the homepage;
	// Discord needs full viewport dimensions to boot its WebSocket and QR SVG.
	document.body.append(element);
	if (useShadow) {
		element.addEventListener('keydown', onBrowserKey, true);
		element.addEventListener('keydown', onShadowHostKey, true);
	} else {
		element.contentWindow?.addEventListener('keydown', onBrowserKey, true);
	}
	let boundTab = null;
	const frame = useShadow
		? createShadowTabFrame(element, () => boundTab, {
				transparent: false,
			})
		: controller.createFrame(element);
	const entry = {
		url: norm,
		isShadow: useShadow,
		element,
		frame,
		createdAt: Date.now(),
		timer: setTimeout(() => {
			if (hotPrerenders.get(norm) !== entry) return;
			hotPrerenders.delete(norm);
			try {
				frame?.dispose?.();
			} catch {}
			try {
				element?.remove?.();
			} catch {}
		}, HOT_PRERENDER_TTL_MS),
		bindTab(tab) {
			boundTab = tab;
		},
	};
	hotPrerenders.set(norm, entry);
	try {
		const nav = useShadow
			? frame.go(norm, { userInitiated: false })
			: frame.go(norm);
		void nav?.catch?.(() => {});
	} catch {}
}

function takeHotPrerender(rawUrl) {
	const norm = normalizeUrl(rawUrl);
	const entry = hotPrerenders.get(norm);
	if (!entry) return null;
	hotPrerenders.delete(norm);
	if (entry.timer) clearTimeout(entry.timer);
	entry.element.classList.remove('prerender-hot');
	entry.element.inert = false;
	entry.element.style.position = '';
	entry.element.style.inset = '';
	entry.element.style.width = '';
	entry.element.style.height = '';
	entry.element.style.opacity = '';
	entry.element.style.pointerEvents = '';
	entry.element.style.zIndex = '';
	framesContainer.append(entry.element);
	return entry;
}

function prewarmShadowRuntime(ctrl) {
	if (isShadowEngine()) {
		const scope = ctrl?.directory || ctrl?.config?.scope || DIRECTORY;
		prewarmShadowWasm(scope);
		const standbyCount = navigator.hardwareConcurrency >= 8 ? 4 : 2;
		if (typeof ctrl?.prewarmShadowPool === 'function') {
			try {
				ctrl.prewarmShadowPool(standbyCount);
			} catch {
				// Ignore prewarm failures; navigation will spawn lazily.
			}
		} else if (typeof ctrl?.shadowPool?.prewarm === 'function') {
			try {
				ctrl.shadowPool.prewarm(standbyCount);
			} catch {
				// Ignore prewarm failures; navigation will spawn lazily.
			}
		}
	}
	if (
		!REMOTE_MODE &&
		!TOR_REQUESTED &&
		!OFFLINE &&
		typeof ctrl?.wait === 'function'
	) {
		void ctrl
			.wait()
			.then(() => {
				if (controller !== ctrl || switchingPromise || tabs.length > 0) return;
				if (
					isShadowEngine() &&
					typeof ctrl.prewarmShadowWebSocket === 'function'
				) {
					ctrl.prewarmShadowWebSocket(
						'wss://remote-auth-gateway.discord.gg/?v=2',
						'https://discord.com',
					);
				}
				startHotPrerender('https://discord.com/login');
				if (isShadowEngine()) {
					setTimeout(() => {
						if (controller !== ctrl || switchingPromise) return;
						ctrl.prefetchShadowUrls?.([
							'https://www.reddit.com/',
							'https://www.google.com/',
						]);
					}, 200);
					setTimeout(() => {
						if (controller !== ctrl || switchingPromise || tabs.length > 0)
							return;
						startHotPrerender('https://www.youtube.com/');
					}, 4500);
				}
			})
			.catch(() => {});
	}
}

async function boot() {
	if (!OFFLINE && !isShadowEngine() && !('serviceWorker' in navigator))
		throw new Error('This browser does not support service workers.');
	if (TOR_REQUESTED && !TOR_CLIENT) throw new Error(TOR_UNAVAILABLE);

	const name = preferredTransport();
	rememberTransport(name);
	if (isShadowEngine()) {
		prewarmShadowWasm(DIRECTORY);
	}
	await beginTorSession();
	const bootGen = controllerStartGen;

	let started = false;
	try {
		started = await startController(name);
	} catch (error) {
		if (controllerStartGen !== bootGen + 1) return;
		// localhost's proxy origin, 127.0.0.1, is another site: a browser that
		// blocks third-party cookies (Brave and incognito windows by default)
		// gives its frame no service worker, and nothing would load. Isolation
		// the deployment asked for (STOMP_PROXY_ORIGIN) stays an error; the
		// local default runs same origin instead, as 127.0.0.1 and the live
		// demo do.
		if (
			!ISOLATED ||
			error.name !== 'StorageBlockedError' ||
			'proxyOrigin' in CFG
		)
			throw error;
		badge('Isolation', error.message, 'orange');
		controller?.element?.remove?.();
		ISOLATED = false;
		started = await startController(name);
	}
	if (!started || !controller) return;
	prewarmShadowRuntime(controller);
	// a deploy can leave an older service worker in charge for a moment: the
	// controller keeps working on it and rebinds when the new one activates.
	// A tab open during a deploy is the other way round: its page is the
	// older build, and only a reload brings the two together
	const readyStatus = () =>
		!controller?.stale
			? TOR_REQUESTED
				? torReadyStatus()
				: DIAL_FALLBACK
					? `Ready (classic tabs: ${DIAL_FALLBACK})`
					: 'Ready'
			: controller?.stale?.newer === 'worker'
				? 'Ready (STomp was updated: reload the page)'
				: 'Ready (service worker updating)';
	const showReady = () => {
		const text = readyStatus();
		setStatus(
			text,
			TOR_REQUESTED &&
				(torStatus?.state === 'failed' || torStatus?.state === 'off'),
		);
	};
	controller.addEventListener('stale', showReady);
	controller.addEventListener('rebind', showReady);
	torStatusShown = showReady;
	showReady();
	badge('Controller', `ready, codec ${controller.config.codec}`, 'green');
}

let torSwitching = false;
let switchingPromise = null;
let userNavigatedDuringSwitch = false;
async function switchTorMode(enable, { preserveTabs = true } = {}) {
	if (torSwitching || workerModeSwitching || remoteModeSwitching) return;
	if (enable && !TOR_CLIENT) {
		torToggle.checked = TOR_REQUESTED;
		setStatus(TOR_UNAVAILABLE, true);
		return;
	}
	torSwitching = true;
	controllerStartGen++;
	let resolveSwitch;
	const releaseSwitch = () => {
		if (!resolveSwitch) return;
		const done = resolveSwitch;
		resolveSwitch = null;
		switchingPromise = null;
		done();
	};
	switchingPromise = new Promise((resolve) => {
		resolveSwitch = resolve;
	});
	userNavigatedDuringSwitch = false;
	torToggle.disabled = true;
	const prevTor = TOR_REQUESTED;
	const prevTorStatus = torStatus;
	const wasBrowsing = !browser.classList.contains('hidden');
	const savedTabs = preserveTabs
		? tabs
				.map((tab) => ({
					url: tab.url || tab.pending || '',
					active: tab === activeTab,
				}))
				.filter((entry) => entry.url)
		: [];
	try {
		// Tear down the old frames and controller first so nothing in flight
		// can cross between normal and Tor profiles, then reopen the saved
		// tabs on the new controller once it is ready.
		clearHotPrerenders();
		for (const tab of [...tabs]) {
			tab.frame?.dispose?.();
			tab.frame?.element?.remove?.();
			tab.element?.remove?.();
		}
		tabs.length = 0;
		activeTab = null;
		closedTabs.length = 0;
		if (wasBrowsing && !savedTabs.length && !userNavigatedDuringSwitch)
			showLanding();
		torStatusShown = null;
		try {
			if (typeof controller?.dispose === 'function') controller.dispose();
			else controller?.close?.();
		} catch {}
		controller = null;
		if (torSession.release) {
			torSession.release();
			torSession.release = null;
			torSession.lock = null;
		}
		PMProfile.setTor(enable);
		syncProfileGlobals();
		const url = new URL(location.href);
		url.searchParams.delete('tor');
		url.searchParams.delete('notor');
		history.replaceState(null, '', url.href);

		torToggle.checked = TOR_REQUESTED;
		torLabel.title = !TOR_CLIENT
			? 'Tor is not available on this server.'
			: TOR_REQUESTED
				? `Tor selected. ${TOR_SCOPE_NOTE}`
				: `Route proxied TCP traffic through Tor (switches live). ${TOR_SCOPE_NOTE}`;
		torStatus = TOR_REQUESTED
			? { state: 'starting', progress: 0, summary: 'Connecting to Tor' }
			: { state: 'off', progress: 0, summary: '' };
		showTorStatus();
		syncTorMenuUI();
		syncOnionButton();
		transportSelect.disabled = TOR_REQUESTED;
		adblockToggle.checked = ADBLOCK.adblock !== false;
		syncJavascriptToggle();

		if (TOR_REQUESTED && !TOR_CLIENT) {
			if (wasBrowsing) showLanding();
			setStatus(TOR_UNAVAILABLE, true);
			return;
		}
		const name = preferredTransport();
		rememberTransport(name);
		if (TOR_REQUESTED) await beginTorSession();
		else watchTorTabs();

		try {
			await startController(name);
		} catch (error) {
			if (
				!ISOLATED ||
				error.name !== 'StorageBlockedError' ||
				'proxyOrigin' in CFG
			)
				throw error;
			badge('Isolation', error.message, 'orange');
			controller?.element?.remove?.();
			ISOLATED = false;
			await startController(name);
		}
		const readyStatus = () =>
			!controller?.stale
				? TOR_REQUESTED
					? torReadyStatus()
					: DIAL_FALLBACK
						? `Ready (classic tabs: ${DIAL_FALLBACK})`
						: 'Ready'
				: controller?.stale?.newer === 'worker'
					? 'Ready (STomp was updated: reload the page)'
					: 'Ready (service worker updating)';
		const showReady = () => {
			const text = readyStatus();
			setStatus(
				text,
				TOR_REQUESTED &&
					(torStatus?.state === 'failed' || torStatus?.state === 'off'),
			);
		};
		controller.addEventListener('stale', showReady);
		controller.addEventListener('rebind', showReady);
		torStatusShown = showReady;
		showReady();
		badge('Controller', `ready, codec ${controller.config.codec}`, 'green');
		applyAdblockConfigOnBoot();
		watchExtensions();

		const shouldRestore = savedTabs.length && !userNavigatedDuringSwitch;
		releaseSwitch();
		if (shouldRestore) {
			let shown = null;
			let shownUrl = '';
			for (const entry of savedTabs) {
				const tab = createTab();
				if (entry.active && !shown) {
					shown = tab;
					shownUrl = entry.url;
				} else {
					tab.url = entry.url;
					tab.frame.go(entry.url).catch(() => {});
				}
			}
			if (!shown) {
				shown = tabs[0];
				shownUrl = savedTabs[0].url;
			}
			activateTab(shown);
			if (wasBrowsing) showBrowser();
			void navigate(shownUrl, { tab: shown });
		}
	} catch (error) {
		try {
			PMProfile.setTor(prevTor);
			syncProfileGlobals();
		} catch {}
		torToggle.checked = TOR_REQUESTED;
		torStatus = prevTorStatus;
		transportSelect.disabled = TOR_REQUESTED;
		syncTorMenuUI();
		syncOnionButton();
		if (!controller) {
			try {
				if (TOR_REQUESTED) await beginTorSession();
				else watchTorTabs();
				await startController(preferredTransport());
			} catch (recoverError) {
				console.error('Tor switch recovery failed:', recoverError);
			}
		}
		if (wasBrowsing && !tabs.length && !userNavigatedDuringSwitch)
			showLanding();
		badge('Error', error.message, 'red');
		console.error(error);
		setStatus(`Error: ${error.message}`, true);
	} finally {
		releaseSwitch();
		torSwitching = false;
		torToggle.disabled = !TOR_CLIENT && !TOR_REQUESTED;
		if (subMenuOpen() && subMenuOwner?.id === 'menuProxy') cancelSubmenuClose();
		if (shieldsPageOpen()) {
			if (shieldsPage.dataset.view === 'connection') buildConnectionPage();
			else if (shieldsPage.dataset.view === 'settings') buildSettingsPage();
		}
	}
}

async function switchAdblock(on) {
	adblockToggle.disabled = true;
	try {
		try {
			UI_STORAGE.setItem('stomp-demo:adblock', on ? '1' : '0');
		} catch {}
		const url = new URL(location.href);
		url.searchParams.delete('adblock');
		url.searchParams.delete('noadblock');
		history.replaceState(null, '', url.href);
		ADBLOCK = on
			? typeof CFG.adblock === 'object'
				? { adblock: CFG.adblock }
				: {}
			: { adblock: false };
		SHIELDS_FORCED_DOWN = !on;
		if (controller?.setAdblock) {
			setStatus(
				on ? 'Enabling content blocker…' : 'Disabling content blocker…',
			);
			await controller.setAdblock(
				on ? (typeof CFG.adblock === 'object' ? CFG.adblock : true) : false,
			);
			// Restore or force down per-site shields without touching stored user picks
			const nextShields = forcedDown(loadShields());
			for (const entry of nextShields) {
				await controller.shields.set(entry.host, entry).catch(() => {});
			}
			setStatus(TOR_REQUESTED ? torReadyStatus() : 'Ready');
			if (activeTab && !browser.classList.contains('hidden')) reloadActiveTab();
		}
	} catch (error) {
		setStatus(`Adblock failed: ${error.message}`, true);
	} finally {
		adblockToggle.disabled = false;
		if (subMenuOpen() && subMenuOwner?.id === 'menuProxy') cancelSubmenuClose();
	}
}

async function switchTransport(name) {
	rememberTransport(name);
	setStatus(`Switching to ${transportShown(name)}…`);
	try {
		while (switchingPromise) await switchingPromise.catch(() => {});
		if (!controller) await ensureController();
		if (!controller) throw new Error('Controller is not available.');
		// until the new transport's carrier event says what it rides
		transportName = name;
		badgeFacts.set('Transport', transportFact(name));
		await controller.setTransport(transportFor(name));
		const nextQuickLoad = effectiveQuickLoad();
		controller.setQuickLoad?.(nextQuickLoad);
		for (const tab of tabs) {
			tab.shadow?.setQuickLoad?.(nextQuickLoad);
		}
		setStatus('Ready');
		if (activeTab && !browser.classList.contains('hidden')) reloadActiveTab();
	} catch (error) {
		setStatus(`Transport failed: ${error.message}`, true);
	}
}

// ---- tabs -----------------------------------------------------------------

function createShadowIconPort(shadow) {
	if (typeof MessageChannel !== 'function' || !shadow) return null;
	const channel = new MessageChannel();
	channel.port1.onmessage = async (event) => {
		const { id, url, describe } = event.data || {};
		if (describe) {
			channel.port1.postMessage({
				id,
				description:
					typeof shadow.description === 'string' && shadow.description.trim()
						? shadow.description.trim()
						: null,
			});
			return;
		}
		let picture = null;
		try {
			if (
				typeof url === 'string' &&
				url &&
				typeof shadow.fetchBinary === 'function'
			) {
				const res = await shadow.fetchBinary(url);
				if (
					res &&
					res.status >= 200 &&
					res.status < 400 &&
					res.body?.byteLength
				) {
					const contentType = res.headers?.['content-type'] || 'image/x-icon';
					const blob = new Blob([res.body], { type: contentType });
					if (typeof createImageBitmap === 'function') {
						const raw = await createImageBitmap(blob);
						try {
							const width = raw.width || 64;
							const height = raw.height || 64;
							const scale = Math.min(1, 64 / Math.max(width, height));
							picture = await createImageBitmap(raw, {
								resizeWidth: Math.max(1, Math.round(width * scale)),
								resizeHeight: Math.max(1, Math.round(height * scale)),
								resizeQuality: 'high',
							});
						} finally {
							raw.close?.();
						}
					}
				}
			}
		} catch {}
		channel.port1.postMessage({ id, picture }, picture ? [picture] : []);
	};
	return channel.port2;
}

function onShadowHostKey(event) {
	if (shieldsPageOpen() || browser.classList.contains('hidden')) return;
	if (
		event.altKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.shiftKey &&
		(event.key === 'ArrowLeft' || event.key === 'ArrowRight')
	) {
		event.preventDefault();
		if (event.key === 'ArrowLeft') goBack(activeTab);
		else goForward(activeTab);
		return;
	}
	if (
		event.key === 'Escape' &&
		!event.altKey &&
		!event.ctrlKey &&
		!event.metaKey &&
		!event.shiftKey &&
		escapeFree === event
	) {
		const tab = activeTab;
		if (!tab || !tab.loading || !tab.goingTo) return;
		setTimeout(() => {
			if (event.defaultPrevented) return;
			if (escapeFree === event) escapeFree = null;
			stopTab(tab, true);
		}, 0);
	}
}

function createShadowTabFrame(element, getTab, { transparent = false } = {}) {
	let currentUrl = '';
	let currentTitle = '';
	let currentIcon = null;
	let currentThemeColor = null;
	let loading = false;
	let disposed = false;
	let navSeq = 0;
	const historyEntries = [];
	let historyIndex = -1;
	const events = new EventTarget();

	const adapter = {
		shadow: null,
		element,
		get url() {
			return (
				currentUrl ||
				(adapter.shadow?.url && adapter.shadow.url !== 'about:blank'
					? adapter.shadow.url
					: null)
			);
		},
		get title() {
			return currentTitle;
		},
		get canGoBack() {
			return historyIndex > 0;
		},
		get canGoForward() {
			return historyIndex >= 0 && historyIndex < historyEntries.length - 1;
		},
		get lastNavigate() {
			return {
				url: this.url,
				title: currentTitle,
				canGoBack: this.canGoBack,
				canGoForward: this.canGoForward,
				icon: currentIcon,
			};
		},
		addEventListener: (type, fn, opts) =>
			events.addEventListener(type, fn, opts),
		removeEventListener: (type, fn, opts) =>
			events.removeEventListener(type, fn, opts),
		dispatchEvent: (ev) => events.dispatchEvent(ev),
		async go(
			url,
			{
				replace = false,
				pushHistory = true,
				userInitiated = false,
				method,
				body,
				headers,
				contentType,
			} = {},
		) {
			if (disposed) return;
			const target = normalizeUrl(url);
			const seq = ++navSeq;
			if (pushHistory) {
				if (replace && historyIndex >= 0) {
					historyEntries[historyIndex] = target;
				} else if (historyEntries[historyIndex] !== target) {
					historyEntries.length = historyIndex + 1;
					historyEntries.push(target);
					historyIndex = historyEntries.length - 1;
				}
			}
			currentUrl = target;
			currentIcon = null;
			loading = true;
			const tab = getTab();
			if (tab) {
				tab.url = target;
				setLoading(tab, true);
			}
			const navOpts = {};
			if (userInitiated) navOpts.userInitiated = true;
			if (method) navOpts.method = method;
			if (body !== undefined && body !== null) navOpts.body = body;
			if (headers || contentType) {
				navOpts.headers = {
					...(contentType && { 'content-type': contentType }),
					...(headers && headers),
				};
			}
			try {
				await adapter.shadow.navigate(
					target,
					Object.keys(navOpts).length > 0 ? navOpts : undefined,
				);
			} catch (err) {
				if (!disposed && seq === navSeq) {
					loading = false;
					if (tab) setLoading(tab, false);
				}
				throw err;
			}
			if (disposed || seq !== navSeq) return;
			const shadowUrl =
				adapter.shadow.url && adapter.shadow.url !== 'about:blank'
					? adapter.shadow.url
					: '';
			currentUrl =
				currentUrl && currentUrl !== target ? currentUrl : shadowUrl || target;
			if (pushHistory && historyIndex >= 0) {
				historyEntries[historyIndex] = currentUrl;
			}
			if (adapter.shadow.title && adapter.shadow.title.trim()) {
				currentTitle = adapter.shadow.title.trim();
			}
			currentIcon = adapter.shadow.icon || currentIcon;
			currentThemeColor = adapter.shadow.themeColor || null;
			if (disposed || seq !== navSeq) return;
			loading = false;
			if (tab) {
				tab.url = currentUrl;
				tab.reported = currentUrl;
				tab.title = currentTitle;
				tab.icon = currentIcon;
				tab.themeColor = currentThemeColor;
				if (tab === activeTab) {
					globalThis.PMTheme?.paintTitleBar?.(currentThemeColor);
				}
			}
			controllerCallbacks.onNavigate(
				{
					url: currentUrl,
					title: currentTitle,
					canGoBack: this.canGoBack,
					canGoForward: this.canGoForward,
					icon: currentIcon,
					onionLocation: null,
				},
				adapter,
			);
			element.dispatchEvent(new Event('load'));
		},
		async back() {
			if (historyIndex <= 0) return false;
			historyIndex -= 1;
			await this.go(historyEntries[historyIndex], { pushHistory: false });
			return true;
		},
		async forward() {
			if (historyIndex >= historyEntries.length - 1) return false;
			historyIndex += 1;
			await this.go(historyEntries[historyIndex], { pushHistory: false });
			return true;
		},
		async reload() {
			const target = currentUrl || getTab()?.url;
			if (!target) return false;
			await this.go(target, { pushHistory: false });
			return true;
		},
		async stop() {
			navSeq += 1;
			loading = false;
			adapter.shadow?.stop?.();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			navSeq += 1;
			historyEntries.length = 0;
			historyIndex = -1;
			adapter.shadow?.dispose?.();
			adapter.shadow = null;
		},
	};

	adapter.shadow = controller.createShadowFrame(element, {
		...(transparent && { transparent: true }),
		...(isRemoteEngine() && {
			remoteWorkerUrl: CFG.remoteWorker || '/_rw',
			onExecutionMigrated: (info) =>
				badge(
					'Offload',
					info.direction === 'to-remote'
						? `returned to remote (${info.reason}, ${info.elapsedMs}ms)`
						: `migrated to browser (${info.reason}, ${info.elapsedMs}ms)`,
					info.direction === 'to-remote' ? 'green' : 'blue',
				),
		}),
		edgeBundle: {
			enabled: edgeBundleEnabled(),
			endpoint: '/_pb',
			readyState: effectiveQuickLoad(),
			fetchImpl: (input, init) => {
				if (!edgeBundleEnabled()) {
					return Promise.reject(
						new Error('Page bundle bypassed while upstream proxy is active'),
					);
				}
				return fetch(input, init);
			},
		},
		onHostInteract: () => {
			if (popoverStack.length || subMenuOpen()) closePopovers();
		},
		onRequest: (info) => {
			if (disposed) return;
			recordRequest({ ...info, frame: adapter });
		},
		onNavigate: (navUrl, navInit) => {
			if (!navUrl) return;
			if (/^\s*javascript:/i.test(String(navUrl))) return;
			const tab = getTab();
			const openNewTab = navInit?.target === '_blank';
			if (!tab && !openNewTab) return;
			const reqInit = {};
			if (navInit?.method) reqInit.method = navInit.method;
			if (navInit?.body !== undefined && navInit?.body !== null) {
				reqInit.body = navInit.body;
			}
			if (navInit?.contentType) {
				reqInit.headers = { 'content-type': navInit.contentType };
			}
			const hasReqInit = Object.keys(reqInit).length > 0;
			void navigate(navUrl, {
				...(openNewTab
					? { newTab: true, ...(transparent && { fromAd: true }) }
					: { tab }),
				...(hasReqInit && { navInit: reqInit }),
			});
		},
		onOpen: (req) => {
			if (req?.url && !/^\s*javascript:/i.test(String(req.url))) {
				void navigate(req.url, {
					newTab: true,
					...(transparent && { fromAd: true }),
					...(req.popupId &&
						adapter.shadow && {
							openerFrame: adapter.shadow,
							popupId: req.popupId,
						}),
				});
			}
		},
		onTitleChange: (title) => {
			currentTitle = String(title || '');
			const tab = getTab();
			if (tab) {
				tab.title = currentTitle;
				if (tab === activeTab) syncOmnibox();
				syncCardBar(tab);
			}
		},
		onIconChange: (icon) => {
			currentIcon = icon || null;
			const tab = getTab();
			if (tab) {
				tab.icon = currentIcon;
				syncCardBar(tab);
				fillIcons();
				fillDescriptions();
			}
		},
		onThemeColorChange: (themeColor) => {
			currentThemeColor = themeColor || null;
			const tab = getTab();
			if (tab) {
				tab.themeColor = currentThemeColor;
				if (tab === activeTab) {
					globalThis.PMTheme?.paintTitleBar?.(currentThemeColor);
				}
			}
		},
		onUrlChange: (url, meta) => {
			if (!url) return;
			currentUrl = String(url);
			if (meta?.replace && historyIndex >= 0) {
				historyEntries[historyIndex] = currentUrl;
			} else if (historyEntries[historyIndex] !== currentUrl) {
				historyEntries.length = historyIndex + 1;
				historyEntries.push(currentUrl);
				historyIndex = historyEntries.length - 1;
			}
			const tab = getTab();
			if (tab) {
				tab.reported = currentUrl;
				tab.stayedOn = null;
				settleGoing(tab, currentUrl);
				if (!tab.goingTo) tab.url = currentUrl;
				recordUrl(tab);
				if (tab === activeTab) syncOmnibox();
				syncCardBar(tab);
			}
		},
		onLoadStateChange: (isLoading) => {
			loading = Boolean(isLoading);
			if (!loading) {
				element.querySelector('.shadowCrashOverlay')?.remove();
			}
			const tab = getTab();
			if (tab) {
				setLoading(tab, loading);
				if (
					!loading &&
					tab === activeTab &&
					(chromeStatus.textContent === 'Loading…' ||
						chromeStatus.textContent === '…' ||
						/^Error:/.test(chromeStatus.textContent || ''))
				) {
					setStatus('Ready');
				}
			}
		},
		onAdSlot: (slot) => {
			window.__pmAds?.handleAdSlot?.(slot, adapter);
		},
		onError: (err) => {
			const msg = err?.message || String(err || '');
			if (msg) console.warn('[shadow]', msg);
			const crashed =
				/terminated|crashed|unresponsive|worker.*(exit|abort|die|lost|timeout|fail)/i.test(
					msg,
				);
			if (!crashed || disposed || element.querySelector('.shadowCrashOverlay'))
				return;
			const overlay = document.createElement('div');
			overlay.className = 'shadowCrashOverlay';
			const heading = document.createElement('h3');
			heading.textContent = 'Tab crashed';
			const detail = document.createElement('p');
			detail.textContent = msg || 'The tab worker stopped unexpectedly.';
			const reloadBtn = document.createElement('button');
			reloadBtn.type = 'button';
			reloadBtn.textContent = 'Reload';
			reloadBtn.addEventListener('click', () => {
				overlay.remove();
				const tab = getTab();
				const target = tab?.url || currentUrl;
				if (tab && target) void navigate(target, { tab });
				else if (activeTab === tab) reloadActiveTab();
			});
			overlay.append(heading, detail, reloadBtn);
			element.append(overlay);
		},
	});
	return adapter;
}

/**
 * a new tab, at `at` among the tabs (the end by default); `id` names a tab
 * kept from before this page was loaded (restoreTabs)
 */
function createTab(id = 0, at = tabs.length, { fromAd = false } = {}) {
	const useShadow =
		isShadowEngine() && typeof controller?.createShadowFrame === 'function';
	const element = document.createElement(useShadow ? 'div' : 'iframe');
	element.className = 'frame hidden';
	if (useShadow) {
		element.tabIndex = -1;
		element.setAttribute('data-render-engine', 'shadow');
	} else {
		// The protected host's VM must leave this frame's native realm to STomp.
		element.setAttribute('data-native-realm', '');
		element.title = 'Proxied page';
		element.allow = FRAME_ALLOW;
	}
	element.inert = true; // in the background until activateTab shows it
	framesContainer.append(element);
	// until its first document comes the frame shows its initial
	// about:blank, of this page's origin, where no hook runs: a key pressed
	// there is this page's (Ctrl+R would reload it, every tab with it)
	if (useShadow) {
		element.addEventListener('keydown', onBrowserKey, true);
		element.addEventListener('keydown', onShadowHostKey, true);
	} else {
		element.contentWindow?.addEventListener('keydown', onBrowserKey, true);
	}
	let tab = null;
	const frame = useShadow
		? createShadowTabFrame(element, () => tab, { transparent: fromAd })
		: OFFLINE
			? OFFLINE.createFrame(controller, element, controllerCallbacks, JUST_CALL)
			: controller.createFrame(element);
	// Each tab keeps a list of the pages it reached, for browsers without the
	// Navigation API. Where the frame can tell (frame.canGoBack) it is the
	// authority: the list over-counts when a site redirects or replaces its
	// URL, and a history.back() past the frame's first entry walks the shared
	// session history, which backs the whole demo page out of the site.
	tab = {
		frame,
		...(useShadow && { shadow: frame.shadow }),
		element,
		// the tab's id in this browser tab's session (the top URL's tokens)
		sid: id || ++session.tab,
		url: '',
		title: '',
		history: [],
		index: -1,
		traversal: null, // { from, target } while a Back/Forward step is in flight
		pending: Promise.resolve(false), // queue of back/forward presses
		goingTo: null, // { url, from }: a navigation not yet committed (navigate)
		stayedOn: null, // the URL a stopped navigation left the tab on, until it reports
		reported: null, // the URL the tab's document last reported
		onionLocation: null, // validated Onion-Location header advertised by the page
		icon: null, // the icon the page declared (NavigateInfo.icon)
		themeColor: null, // the page's <meta name="theme-color"> for the app title bar
		iconPort: useShadow ? createShadowIconPort(frame.shadow) : null, // its document's port for fetching that icon (ICON_HOOK)
		tokenPort: null, // a Discord page's port for its login token (TOKEN_HOOK)
		passkeyOffer: null, // a passkey sign-in its site waits for (askPasskey)
		loading: false, // a load is in progress: the bar's Reload is Stop (setLoading)
		loadingDocument: null, // the id of the document whose load that is (LOAD_HOOK), null for the host's
		loadedUnknown: false, // its last load ended before its frame knew its address (loaded, onNavigate)
		settledAt: 0, // when its load last ended (Stop, the load event, a navigation that stayed), on the clock of LOAD_HOOK's words
	};
	const loaded = async () => {
		// the document and its frames are loaded: the load is over
		setLoading(tab, false);
		// a RemoteFrame's url is polled: refresh before recording, or a redirect
		// leaves both the requested and the final URL in the list
		if (frame.refresh) await frame.refresh();
		// a document loaded: the navigation committed, whatever its URL
		tab.goingTo = null;
		tab.stayedOn = null;
		recordUrl(tab);
		// a frame of the site pool's can end its load before its agent has
		// its document's address: its report says it then (onNavigate)
		tab.loadedUnknown = !frame.url;
		if (tab === activeTab) {
			setStatus(frame.url ? 'Ready' : 'Loaded');
			syncOmnibox();
		}
		syncCardBar(tab);
	};
	element.addEventListener('load', loaded);
	// a navigation answered with no document (a 204, a download): as in
	// Chrome, nothing commits, the bar shows the page the tab stayed on and
	// the load is over at once
	frame.addEventListener('stayed', () => {
		stopGoing(tab);
		setLoading(tab, false);
		if (tab === activeTab) setStatus('Ready');
	});
	if (JUST_CALL && !useShadow) {
		// each document gets a frame of its own in the tab's element's place
		frame.addEventListener('element', ({ detail }) => {
			tab.element = detail;
			detail.addEventListener('load', loaded);
			if (typeof attachVaultToTab === 'function') attachVaultToTab(tab);
		});
		// a dial starts (the bar's, or a page's own navigation, which the
		// frame takes from it): the tab loads from now
		frame.addEventListener('dial', () => {
			setLoading(tab, true);
			if (tab === activeTab) setStatus('Loading…');
		});
		// each change of the tab's history: the top URL's token follows
		frame.addEventListener('entries', () => calledEntries(tab));
		// (a tab kept from before this page was reloaded shows again)
		tab.calling = StompController.justCallStomp(frame, undefined, {
			key: `tab-${tab.sid}`,
		});
		tab.calling.catch(refusedDialing);
	}
	session.tab = Math.max(session.tab, tab.sid);
	if (typeof attachVaultToTab === 'function') attachVaultToTab(tab);
	tabs.splice(Math.min(Math.max(at, 0), tabs.length), 0, tab);
	keepTabs();
	// while vibeOS shows, a tab opened here (a page's window.open) is a tab
	// of its browser's, as its own new tabs are (vibeHost.createTab)
	if (vibeShown() && !vibeCreating) {
		element.classList.remove('hidden');
		element.inert = false;
		vibe.adopt(hostTabOf(tab));
	}
	return tab;
}

/**
 * A library that will not dial in this browser (justCallStomp's
 * NotSupportedError) would leave every tab blank: the page loads again
 * showing its tabs the classic way (DIALING_REFUSED), at the same address,
 * whose token reopens them, and says why
 */
function refusedDialing(error) {
	if (error?.name !== 'NotSupportedError') return;
	try {
		if (sessionStorage.getItem(NO_DIAL_KEY) !== null) return;
		sessionStorage.setItem(NO_DIAL_KEY, error.message || 'dialing refused');
	} catch {
		return void setStatus(`Dialing failed: ${error.message}`, true);
	}
	setStatus('Dialing is not supported here: loading the classic tabs…');
	location.reload();
}

/** note a URL the frame reached, unless it was our own back/forward */
const normalizeUrl = (url) => {
	try {
		return new URL(url).href;
	} catch {
		return url;
	}
};

function recordUrl(tab) {
	// the requested URL and the one the frame reports can differ only by
	// normalisation ("https://a.com" vs "https://a.com/"); that is not a new entry
	const url = normalizeUrl(tab.frame.url);
	if (!url) return;
	// the address bars' history (attachOmniboxes)
	visitHistory?.record(tab, { url, title: visitTitle(tab, url) });
	if (tab.traversal) {
		// A frame can report its destination *inside* frame.back()/forward(),
		// before the returned promise resolves and step() updates tab.index.
		// Compare with the entry we actually left, not an index that changes
		// depending on whether the awaited frame method has resolved yet.
		if (url === tab.traversal.from) return;
		tab.index = tab.traversal.target;
		tab.traversal = null;
		// landed somewhere else (the entry redirected or replaced its URL): that
		// is what this entry really is, not a new one
		tab.history[tab.index] = url;
		keepTabs();
		return;
	}
	if (url === tab.history[tab.index]) return;
	// a step the browser took in the frame (its Back or Forward, the page's
	// history.back()), to the entry beside this one: the frame can go
	// forward after it, which a new entry never leaves it able to. Firefox
	// leaves this page's address as it was over the frame's step, so its
	// token does not say so there (one step forward to the last entry
	// lands where a new entry would)
	const back = url === tab.history[tab.index - 1];
	if (
		(back || url === tab.history[tab.index + 1]) &&
		tab.frame.canGoForward === true
	) {
		tab.index += back ? -1 : 1;
		keepTabs();
		return;
	}
	tab.history.length = tab.index + 1;
	tab.history.push(url);
	tab.index = tab.history.length - 1;
	keepTabs();
}

/**
 * Step the tab's own history. Presses queue up per tab so each one is a
 * single step even while the previous page is still loading. Resolves false
 * when there was nothing to go to; the frame itself never walks the host page.
 */
function step(tab, direction) {
	if (!tab) return Promise.resolve(false);
	const run = async () => {
		const back = direction === 'back';
		stopGoing(tab); // a step ends a navigation on its way, as a browser's
		// no Navigation API: our list is all there is, and history.back() from
		// the first entry would leave the site
		if (back ? tab.frame.canGoBack === null : tab.frame.canGoForward === null) {
			const can = back ? tab.index > 0 : tab.index < tab.history.length - 1;
			if (!can) return false;
		}
		const from = normalizeUrl(tab.frame.url || tab.history[tab.index] || '');
		const target = Math.min(
			Math.max(tab.index + (back ? -1 : 1), 0),
			tab.history.length - 1,
		);
		const traversal = { from, target };
		tab.traversal = traversal;
		const went = await (back ? tab.frame.back() : tab.frame.forward());
		if (!went) {
			if (tab.traversal === traversal) tab.traversal = null;
			return false;
		}
		// recordUrl() may already have run as part of the frame's method.
		// Never move a second entry if it committed before this await resumed.
		tab.index = target;
		// Different history entries may name the same URL (a reload, a
		// pushState of the same address). No URL report can distinguish such
		// an entry from the one we left; once the frame says it stepped,
		// clear the traversal so the next unrelated navigation is recorded
		// as a new entry rather than replacing the one we stepped back to.
		if (
			tab.traversal === traversal &&
			normalizeUrl(tab.history[target]) === from &&
			normalizeUrl(tab.frame.url) === from
		)
			tab.traversal = null;
		return true;
	};
	tab.pending = tab.pending.then(run, run);
	return tab.pending;
}

const goBack = (tab) => step(tab, 'back');
const goForward = (tab) => step(tab, 'forward');

/** the tab the browser's state is about (vibeOS's focused window shows it) */
function useTab(tab) {
	if (tab !== activeTab) extTabChanged();
	activeTab = tab;
	keepTabs();
	// the tab chrome.tabs.query({ active: true }) answers, and whose badges
	// the extensions' buttons show
	if (controller) controller.activeTab = tab.shadow ? null : tab.frame;
	globalThis.PMTheme?.paintTitleBar?.(tab?.themeColor ?? null);
	syncExtensions();
}

function activateTab(tab) {
	useTab(tab);
	if (typeof hideVaultAutofill === 'function') hideVaultAutofill();
	window.__pmAds?.setActiveFrame?.(tab.frame);
	// vibeOS's windows show the tabs: none is hidden, the view stays
	if (vibeShown()) return;
	for (const other of tabs) {
		// a tab in the background keeps its layout box, out of sight
		// (main.css) and out of reach: its focus, selection and scroll stay
		other.element.classList.toggle('hidden', other !== tab);
		other.element.inert = other !== tab;
	}
	landing.classList.add('hidden');
	browser.classList.remove('hidden');
	document.body.classList.add('browsing');
	tab.shadow?.notifyViewportResize?.();
	// the live bar first: an expanding card's bar copy is a copy of it
	syncOmnibox(true);
	syncToolbar();
	syncReload(true); // another tab's load: at once, under the pointer too
	hideRecents(tab); // animates the card back to full screen if the manager is open
}

// "Forget me when I close this site" (shields): when the last tab on a host
// with that toggle on closes, clear its cookie jar and its virtualized storage
// (localStorage, sessionStorage, IndexedDB, Cache Storage), and with it the
// site's STomp passkeys (forgetStorage forgets those whose relying party id
// is the host or a suffix of it). The controller carries the toggle; this is
// the host-side half.
function forgetSiteOnClose(tab) {
	if (!controller || !controller.shields) return;
	let origin, host;
	try {
		const url = new URL(pageUrl(tab) || '');
		origin = url.origin;
		host = url.hostname;
	} catch {
		return;
	}
	if (!host || !controller.shields.get(host).forget) return;
	// another open tab still on this host: keep its data
	if (tabs.some((other) => other !== tab && activeHostOf(other) === host))
		return;
	controller.cookies.clear(origin).catch(() => {});
	controller.forgetStorage?.(origin).catch(() => {});
}

function activeHostOf(tab) {
	try {
		return new URL(pageUrl(tab) || '').hostname || null;
	} catch {
		return null;
	}
}

// The tabs closed, newest last, for Ctrl+Shift+T: each with the page it
// showed and its place among the tabs, as Chrome's TabRestoreService keeps
// them (its newest 25, and no tab that never left the new tab page). Its
// history is the frame's own, which no page script can rebuild: a reopened
// tab starts its history at the page it showed.
const closedTabs = [];
const CLOSED_KEPT = 25;

/** the new tab page, its address bar focused: the tab manager's + and Ctrl+T */
function openNewTab() {
	showLanding();
}

/** reopen the tab closed last, where it was (Ctrl+Shift+T) */
function restoreClosedTab() {
	const closed = closedTabs.pop();
	if (closed) navigate(closed.url, { newTab: true, at: closed.index });
}

function closeTab(tab, { stayInRecents = false } = {}) {
	const index = tabs.indexOf(tab);
	if (index === -1) return;
	const shown = normalizeUrl(shownUrl(tab));
	if (shown && shown !== 'about:blank') {
		closedTabs.push({ url: shown, index });
		if (closedTabs.length > CLOSED_KEPT) closedTabs.shift();
	}
	forgetSiteOnClose(tab);
	if (typeof detachVaultFromTab === 'function') detachVaultFromTab(tab);
	if (typeof hideVaultAutofill === 'function') hideVaultAutofill();
	tabs.splice(index, 1);
	window.__pmAds?.clearFrameSlots?.(tab.frame);
	try {
		tab.tokenPort?.close?.();
		tab.tokenPort = null;
	} catch {}
	try {
		tab.iconPort?.close?.();
		tab.iconPort = null;
	} catch {}
	try {
		tab.calling?.close?.();
		tab.calling = null;
	} catch {}
	try {
		tab.frame?.dispose?.();
	} catch {}
	try {
		tab.frame?.destroy?.();
	} catch {}
	try {
		tab.shadow?.dispose?.();
	} catch {}
	try {
		if (tab.element?.tagName === 'IFRAME') {
			tab.element.src = 'about:blank';
		}
	} catch {}
	try {
		tab.element?.removeEventListener?.('keydown', onBrowserKey, true);
		tab.element?.removeEventListener?.('keydown', onShadowHostKey, true);
	} catch {}
	tab.element.remove();
	labelFor.get(tab)?.remove();
	labelFor.delete(tab);
	requestLogs.delete(tab.frame);
	blockedCounts.delete(tab.frame);
	const frames = controller?.frames?.indexOf(tab.frame) ?? -1;
	if (frames !== -1) controller.frames.splice(frames, 1);
	if (tab === activeTab) activeTab = tabs[Math.max(0, index - 1)] || null;
	if (!activeTab) {
		if (controller) controller.activeTab = null;
		globalThis.PMTheme?.paintTitleBar?.(null);
	}
	keepTabs();
	if (vibeShown()) return void tabChanged(tab);
	if (stayInRecents) {
		recentsIndex = Math.min(recentsIndex, Math.max(0, tabs.length - 1));
		if (tabs.length) renderRecents();
		else showLanding(); // slides the dock buttons back into the tiles
		return;
	}
	if (activeTab) activateTab(activeTab);
	else showLanding();
}

function tabTitle(tab) {
	if (tab.frame.title) return tab.frame.title; // remote and shadow frames report it
	if (tab.title) return tab.title;
	// (a tab on a slot of the site pool is of another origin: its page
	// reports its title)
	const reported = SITE_POOL ? tab.frame.lastNavigate?.title : '';
	try {
		return (
			tab.element.contentDocument?.title || reported || tab.url || 'New tab'
		);
	} catch {
		return reported || tab.url || 'New tab';
	}
}

// ---- views -----------------------------------------------------------------

function showBrowser() {
	landing.classList.add('hidden');
	browser.classList.remove('hidden');
	document.body.classList.add('browsing');
	activeTab?.shadow?.notifyViewportResize?.();
	hideRecents();
}

// Home screen entrance, like a launcher coming back into view: its pieces
// fade in while scaling down from 1.08 to 1. Each piece animates on its own
// but around the same point (the viewport centre), which reads as one zoom of
// the whole screen. The tiles row is left out while it is FLIPping in from
// the switcher's dock, so the two animations never fight.
function zoomLanding(includeTiles) {
	const pieces = [
		...landing.querySelectorAll(
			'.head, .inputWrapper > :not(#button-container), .lbottom, .rbottom',
		),
	];
	if (includeTiles) pieces.push($('button-container'));
	landing.classList.remove('entering');
	for (const el of pieces) {
		el.classList.remove('zoom');
		el.style.transformOrigin = '';
	}
	void landing.offsetHeight; // restart cleanly if it was still playing
	landing.classList.add('entering');
	const cx = innerWidth / 2;
	const cy = (innerHeight - 48) / 2;
	for (const el of pieces) {
		const r = el.getBoundingClientRect();
		el.style.transformOrigin = `${cx - r.left}px ${cy - r.top}px`;
		el.classList.add('zoom');
	}
	const finish = () => {
		landing.classList.remove('entering');
		for (const el of pieces) {
			el.classList.remove('zoom');
			el.style.transformOrigin = '';
		}
	};
	setTimeout(finish, 260);
}

function showLanding() {
	const dockRects = document.body.classList.contains('recents')
		? rectsOf(dockButtons)
		: null;
	browser.classList.add('hidden');
	// the landing is visible on first paint, so "was hidden" alone means
	// "coming back into view": no animation on initial load
	const wasHidden = landing.classList.contains('hidden');
	landing.classList.remove('hidden');
	// coming back from the browser view, or out of the switcher (where the
	// landing was only visibility-hidden under the stage)
	if (wasHidden || dockRects) zoomLanding(!dockRects);
	askCommits();
	document.body.classList.remove('browsing');
	hideRecents();
	if (dockRects) slideFrom(homeTiles, dockRects);
	// home names no page: the address keeps only the page's own flags
	addressWrites++;
	history.replaceState(hostState(), '', addressFor(''));
	focusHomeAddress();
}

// The recents screen never moves the iframes (that would reload them). It
// adds body.recents, which turns .frames into a fixed stage, and positions
// every frame with a transform so the cards are live, scaled-down previews.
let recentsIndex = 0;
let recentsReturn = 'landing';

const recentsLabels = $('recentsLabels');
const recentsCount = $('recentsCount');

let recentsDrag = 0; // horizontal offset while swiping, in px
let recentsLift = { index: -1, dy: 0 }; // card being swiped up to close
let recentsCardWidth = 1; // card pitch from the last layout, for snapping

// A card is a scaled preview of the whole browser view: the address bar and
// the page as one block with the view's own aspect. The block is drawn by two
// elements that share one transform, because moving an iframe into a wrapper
// would reload it: the tab's label overlay is the block (its top is a copy of
// the chrome bar, the rest is transparent) and the frame sits inside the
// block at the bar's height, scaled along with it. Expanding a card is one
// transform of the block back to translate(0,0) scale(1): the bar copy lands
// exactly over the real bar and the frame on its resting box, so nothing
// moves or resizes when the stage goes away.
const chromeBar = browser.querySelector('.chrome');
const chromeHeight = () => chromeBar.offsetHeight || 49;
const restingTransform = () => `translate(0px, ${chromeHeight()}px) scale(1)`;

function layoutRecents(animated = false) {
	const vw = innerWidth;
	const vh = innerHeight - 48; // the browser view: chrome bar + frame
	const ch = chromeHeight();
	const fh = vh - ch; // the frame's resting height
	const availH = vh - 100 - 220; // top controls, Close all + dock
	// scale by the available height so cards stay tall; cap the width
	const k = Math.max(0.15, Math.min(availH / vh, 0.72));
	const w = vw * k;
	const h = vh * k;
	const gap = 24;
	const x0 = (vw - w) / 2;
	const y0 = 100;

	tabs.forEach((tab, i) => {
		const x = x0 + (i - recentsIndex) * (w + gap) + recentsDrag;
		const lift = i === recentsLift.index ? recentsLift.dy : 0;
		const y = y0 + lift;
		const transform = `translate(${x}px, ${y}px) scale(${k})`;
		// the radius is applied before the scale, so express it in page pixels
		const radius = `${18 / k}px`;
		const { element } = tab;
		element.style.width = `${vw}px`;
		element.style.height = `${fh}px`;
		// the frame is the lower part of the block: below the scaled bar
		element.style.transform = `translate(${x}px, ${y + ch * k}px) scale(${k})`;
		// square on top, where the bar copy meets it; rounded at the bottom
		element.style.clipPath = `inset(0 round 0 0 ${radius} ${radius})`;
		element.classList.toggle('shade', i !== recentsIndex);
		element.classList.toggle(
			'dragging',
			!animated && (recentsDrag !== 0 || lift !== 0),
		);
		// the card fades as it is pushed up: the frame and its bar copy
		// together, as one block (the bar going first left a half card)
		const fade = lift ? Math.max(0, 1 - Math.abs(lift) / h) : 1;
		element.style.opacity = lift ? String(fade) : '';

		// the label is the block itself (bar copy on top, transparent below)
		// with the block's transform, so it can never fall out of step with the
		// frame while animating
		const label = labelFor.get(tab);
		if (label) {
			label.style.width = `${vw}px`;
			label.style.height = `${vh}px`;
			label.style.transform = transform;
			label.style.borderRadius = radius;
			label.style.setProperty('--k', String(k));
			label.style.setProperty('--ch', `${ch}px`);
			label.style.opacity = String((i === recentsIndex ? 1 : 0.6) * fade);
			label.classList.toggle(
				'dragging',
				!animated && (recentsDrag !== 0 || lift !== 0),
			);
		}
	});
	recentsCardWidth = w + gap;

	recentsCount.textContent = `${tabs.length} active tab${tabs.length === 1 ? '' : 's'}`;
}

// one label element per tab, kept across renders so it can transition in
// step with its frame (rebuilding labels made them jump into place)
const labelFor = new Map();
const TOOL_IDS = ['toolBack', 'toolForward', 'toolReload', 'toolSaved'];

/** the card's bar copy shows what the live bar would for this tab */
function syncCardBar(tab) {
	tabChanged(tab);
	const label = labelFor.get(tab);
	if (!label) return;
	// landing on the live bar: it must match that, whatever the tab does
	if (label.classList.contains('expanding')) return mirrorLiveBar(label);
	const tools = label.querySelectorAll('.toolbtn');
	tools[0].classList.toggle('disabled', !canStep(tab, 'back'));
	tools[1].classList.toggle('disabled', !canStep(tab, 'forward'));
	tools[2].classList.toggle('stopping', tab.loading);
	label.querySelector('.urlText').textContent = barUrl(shownUrl(tab));
	syncStar(label.querySelector('.starbtn'), tab);
}

/** the expanding card's bar copy shows exactly what the live bar does */
function mirrorLiveBar(label) {
	const tools = label.querySelectorAll('.toolbtn');
	TOOL_IDS.forEach((id, i) => {
		tools[i].classList.toggle('disabled', $(id).disabled);
		tools[i].classList.toggle('stopping', $(id).classList.contains('stopping'));
	});
	label.querySelector('.urlText').textContent = omni.url.value;
	const star = label.querySelector('.starbtn');
	const live = $('toolStar');
	star.disabled = live.disabled;
	star.setAttribute('aria-pressed', live.getAttribute('aria-pressed'));
	label.querySelector('.cardExtensions')?.replaceWith(extensionsCopy());
}

/**
 * A picture of the bar's extension buttons and puzzle piece, for a card's
 * copy of the bar: the same boxes, so the address box is as wide as the
 * live one it lands on
 */
function extensionsCopy() {
	const copy = document.createElement('span');
	copy.className = 'cardExtensions';
	copy.setAttribute('aria-hidden', 'true');
	const actions = $('extActions').cloneNode(true);
	actions.removeAttribute('id');
	for (const button of actions.querySelectorAll('button')) {
		const picture = document.createElement('span');
		picture.className = button.className;
		picture.append(...button.childNodes);
		button.replaceWith(picture);
	}
	const puzzle = document.createElement('span');
	puzzle.className = 'toolbtn extbtn';
	puzzle.hidden = $('toolExtensions').hidden;
	puzzle.append($('toolExtensions').querySelector('img').cloneNode());
	copy.append(actions, puzzle);
	return copy;
}

function createLabel(tab) {
	const label = document.createElement('div');
	label.className = 'cardLabel';

	const hit = document.createElement('div');
	hit.className = 'hit';

	// a copy of the chrome bar, built from the same classes so it renders
	// exactly like the real one it will land on: Back, Forward and Reload
	// greyed out as they would be for this tab, the address box with the
	// tab's URL, the chip the same service worker status as the live bar.
	// A picture but for the star, which bookmarks the tab's page as the live
	// bar's does: a press anywhere else on it opens the tab.
	const chrome = document.createElement('div');
	chrome.className = 'cardChrome';
	for (const id of TOOL_IDS) {
		const tool = document.createElement('span');
		tool.className = 'toolbtn';
		tool.dataset.tool = id;
		tool.setAttribute('aria-hidden', 'true');
		// (Reload's two pictures: Stop shows while the tab loads)
		for (const img of $(id).querySelectorAll('img'))
			tool.append(img.cloneNode());
		chrome.append(tool);
	}
	// the address box and, over its right end, the status chip and the star,
	// as the live bar's form holds them
	const box = document.createElement('div');
	box.className = 'urlBox';
	const url = document.createElement('div');
	url.className = 'form-text omnibox url';
	const urlText = document.createElement('span');
	urlText.className = 'urlText';
	urlText.setAttribute('aria-hidden', 'true');
	url.append(urlText);
	const end = document.createElement('div');
	end.className = 'omniEnd';
	const star = document.createElement('button');
	star.type = 'button';
	star.className = 'starbtn';
	star.setAttribute('aria-label', "Bookmark this tab's page");
	star.addEventListener('click', (event) => {
		event.stopPropagation(); // not a press on the card
		toggleBookmark(tab);
	});
	const status = document.createElement('span');
	status.className = 'select status';
	status.setAttribute('aria-hidden', 'true');
	status.textContent = chromeStatus.textContent;
	status.title = chromeStatus.title;
	status.classList.toggle('error', chromeStatus.classList.contains('error'));
	// a non-interactive copy of the live shields button so the card's chip
	// sits where the live one does (the live omniEnd is status, shields, star);
	// it mirrors the live button's shown state, saturation and badge
	const liveShields = $('toolShields');
	const liveBadge = $('shieldsBadge');
	const shields = document.createElement('button');
	shields.type = 'button';
	shields.className = 'shieldsbtn';
	shields.tabIndex = -1;
	shields.setAttribute('aria-hidden', 'true');
	shields.hidden = liveShields.hidden;
	shields.classList.toggle('up', liveShields.classList.contains('up'));
	const shieldsImg = document.createElement('img');
	shieldsImg.src = '/pm/logo.png';
	shieldsImg.width = 24;
	shieldsImg.height = 24;
	shieldsImg.alt = '';
	shieldsImg.draggable = false;
	const shieldsBadgeCopy = document.createElement('span');
	shieldsBadgeCopy.className = 'shieldsBadge';
	shieldsBadgeCopy.hidden = liveBadge.hidden;
	shieldsBadgeCopy.textContent = liveBadge.textContent;
	shields.append(shieldsImg, shieldsBadgeCopy);
	end.append(status, shields, star);
	box.append(url, end);
	// the menu button after the address box, a picture as Back is
	const menu = document.createElement('span');
	menu.className = 'menubtn';
	menu.setAttribute('aria-hidden', 'true');
	menu.append($('toolMenu').querySelector('img').cloneNode());
	chrome.append(box, extensionsCopy(), menu);

	const close = document.createElement('button');
	close.className = 'close';
	close.title = 'Close tab';
	close.setAttribute('aria-label', 'Close tab');
	close.textContent = '×';
	close.addEventListener('click', (event) => {
		event.stopPropagation();
		closeTab(tab, { stayInRecents: true });
	});

	label.append(hit, chrome, close);
	label.addEventListener('click', () => {
		if (recentsSwiped) return;
		const i = tabs.indexOf(tab);
		if (i === -1) return;
		if (i === recentsIndex) activateTab(tab);
		else {
			recentsIndex = i;
			layoutRecents();
		}
	});
	return label;
}

/**
 * Build or refresh the cards. Entering the manager `from` a tab, the active
 * card zooms out of the full-screen view and the others fade in in place;
 * `from` home, where no tab was on screen, every card appears in its slot
 */
function renderRecents(from = null) {
	const fromFullScreen = from === 'tab';
	for (const empty of recentsLabels.querySelectorAll('.recentsEmpty'))
		empty.remove();

	for (const tab of tabs) {
		// labels show where the frame actually is, redirects included (or
		// where it is going)
		if (!tab.goingTo) tab.url = tab.frame.url || tab.url;

		let label = labelFor.get(tab);
		if (!label) {
			label = createLabel(tab);
			labelFor.set(tab, label);
			recentsLabels.append(label);
		}
		syncCardBar(tab);
		label.querySelector('.hit').title = tabTitle(tab);
	}

	// nothing open: no cards, no Close all, just the message
	recentsPanel.classList.toggle('empty', !tabs.length);
	if (!tabs.length) {
		const empty = document.createElement('div');
		empty.className = 'recentsEmpty';
		empty.textContent = 'No recently used websites';
		recentsLabels.append(empty);
	}

	if (fromFullScreen) {
		// start every label where its frame currently is (the active frame is
		// full screen, the others invisible) so both animate into place together
		const vw = innerWidth;
		const vh = innerHeight - 48;
		const fh = vh - chromeHeight();
		const rest = restingTransform();
		for (const tab of tabs) {
			const label = labelFor.get(tab);
			label.style.width = `${vw}px`;
			label.style.height = `${vh}px`;
			label.style.transform = 'translate(0px, 0px) scale(1)';
			label.style.setProperty('--k', '1');
			label.style.setProperty('--ch', `${chromeHeight()}px`);
			label.style.opacity = tab === activeTab ? '1' : '0';
			tab.element.style.width = `${vw}px`;
			tab.element.style.height = `${fh}px`;
			tab.element.style.transform = rest;
			if (tab !== activeTab) {
				tab.element.style.opacity = '0';
				// the other tabs were never on screen: they appear in their slots
				// and only fade in, instead of sliding out of the full-screen box
				label.style.transition = 'opacity 0.25s ease';
				tab.element.style.transition = 'opacity 0.25s ease';
			}
		}
		void recentsLabels.offsetHeight; // flush, so the next layout transitions
	}
	// from home no card moves, it fades in in its slot: the labels with the
	// switcher, each frame on its own in step. Without this every card flew
	// in from wherever its boxes last were (the frame from the full view, the
	// label from where its card last opened), as layoutRecents reads the
	// bar's height before placing them: the page zoomed out of a full-screen
	// box under a bar copy that stayed put
	if (from === 'home')
		for (const tab of tabs) {
			labelFor.get(tab).style.transition = 'none';
			tab.element.style.opacity = '0';
			tab.element.style.transition = 'opacity 0.25s ease';
		}

	layoutRecents();

	if (fromFullScreen) {
		// the slots are applied now, without a transform transition; later
		// moves animate again
		void recentsLabels.offsetHeight;
		for (const tab of tabs) {
			if (tab === activeTab) continue;
			labelFor.get(tab).style.transition = '';
			tab.element.style.transition = '';
		}
	}
	if (from === 'home') {
		void recentsLabels.offsetHeight; // placed; later moves animate again
		for (const tab of tabs) {
			labelFor.get(tab).style.transition = '';
			tab.element.style.transition = '';
		}
	}
}

function showRecents() {
	if (!document.body.classList.contains('recents'))
		recentsReturn = browser.classList.contains('hidden')
			? 'landing'
			: 'browser';
	recentsIndex = Math.max(
		0,
		activeTab ? tabs.indexOf(activeTab) : tabs.length - 1,
	);
	const fromBrowser = recentsReturn === 'browser' && !!activeTab;
	const fromHome = recentsReturn === 'landing';
	const tileRects = fromHome ? rectsOf(homeTiles) : null;
	document.body.classList.toggle('recents-from-home', fromHome);
	// the active card's bar copy takes over from the live bar, which is
	// hidden at once: the copy is solid from the first frame of its zoom out
	document.body.classList.toggle('recents-from-tab', fromBrowser);
	document.body.classList.add('recents');
	recentsPanel.classList.remove('hidden');
	renderRecents(fromBrowser ? 'tab' : 'home');
	void recentsPanel.offsetHeight; // flush, so the fade-in transitions
	document.body.classList.add('recents-visible');
	if (tileRects) slideFrom(dockButtons, tileRects);
}

let recentsClosing = false;

function teardownRecents() {
	document.body.classList.remove(
		'recents',
		'recents-visible',
		'recents-from-home',
		'recents-from-tab',
		'recents-closing',
	);
	recentsPanel.classList.add('hidden');
	recentsLift = { index: -1, dy: 0 };
	recentsDrag = 0;
	recentsClosing = false;
	for (const label of labelFor.values())
		label.classList.remove('expanding', 'gone');
	for (const tab of tabs) {
		tab.element.style.cssText = '';
		tab.element.classList.remove('shade', 'dragging', 'gone');
	}
	if (recentsReturn === 'landing' && browser.classList.contains('hidden'))
		focusHomeAddress();
}

/**
 * Close the manager. With `expand`, that tab's frame and label first animate
 * back to full screen (the exact reverse of opening), then the stage goes away.
 */
function hideRecents(expand = null) {
	if (!document.body.classList.contains('recents') || recentsClosing) return;
	if (!expand || !tabs.includes(expand)) return teardownRecents();

	recentsClosing = true;
	// the backdrop fades under the card; the dock is no longer pinned above
	// the cards (it is while the manager was entered from home, having slid
	// out of the tiles)
	document.body.classList.remove('recents-visible', 'recents-from-home');
	// the controls go at once (they are drawn over every page, so fading
	// painted them over the opening card); the labels container stays solid:
	// the expanding card's bar copy is what the user sees until the real bar
	// takes over at teardown
	document.body.classList.add('recents-closing');
	const label = labelFor.get(expand);
	// a frame created while the stage is up (new tab from the dock) has no box
	// yet: give it the resting one so it lands where the stage will leave it
	const rest = restingTransform();
	expand.element.classList.remove('shade', 'dragging');
	expand.element.style.opacity = '1';
	expand.element.style.width = `${innerWidth}px`;
	expand.element.style.height = `${innerHeight - 48 - chromeHeight()}px`;
	expand.element.style.transform = rest;
	expand.element.style.clipPath = 'inset(0 round 0px)';
	if (label) {
		label.classList.remove('dragging');
		// the bar copy lands on the real bar: show what the real bar will show,
		// and keep showing it while the page moves on underneath
		label.classList.add('expanding');
		mirrorLiveBar(label);
		label.style.transform = 'translate(0px, 0px) scale(1)';
		label.style.borderRadius = '0px';
		label.style.setProperty('--k', '1');
		label.style.opacity = '1';
	}
	// the other cards go at once, as in One UI. They cannot stay under the
	// opening card: every label (bar copy, close button) is drawn over every
	// frame, so a neighbour fading out painted its bar over the opening page,
	// and a later tab's frame faded over it too.
	for (const tab of tabs) {
		if (tab === expand) continue;
		tab.element.classList.add('gone');
		tab.element.style.opacity = '0';
	}
	for (const other of labelFor.values()) {
		if (other === label) continue;
		other.classList.add('gone');
		other.style.opacity = '0';
	}

	setTimeout(teardownRecents, 260);
}

/** leave the switcher the way it was entered: expand the active tab or go home */
function leaveRecents() {
	if (!document.body.classList.contains('recents')) return;
	if (recentsReturn === 'browser' && activeTab) activateTab(activeTab);
	else showLanding(); // measures the dock first, so the tiles slide out of it
}

function toggleRecents() {
	if (document.body.classList.contains('recents')) leaveRecents();
	else showRecents();
}

let recentsResizeRaf = 0;
addEventListener('resize', () => {
	if (!document.body.classList.contains('recents') || recentsResizeRaf) return;
	recentsResizeRaf = requestAnimationFrame(() => {
		recentsResizeRaf = 0;
		if (document.body.classList.contains('recents')) layoutRecents();
	});
});

// Gestures on the stage: a horizontal swipe scrolls through the cards, a
// vertical swipe on a card pushes it off the top and closes it. The pointer
// is only captured once a drag is recognised, so plain clicks on cards and
// their close buttons still arrive as clicks.
let recentsSwiped = false;
{
	let startX = 0;
	let startY = 0;
	let pointer = null;
	// recent pointer samples, so the release velocity reflects the last
	// ~80ms of movement rather than the whole gesture
	let samples = [];
	const recordSample = (x, y, t) => {
		samples.push([x, y, t]);
		while (samples.length > 1 && t - samples[0][2] > 80) samples.shift();
	};
	const velocityOf = (axisIndex, t) => {
		const first = samples[0];
		const last = samples[samples.length - 1];
		if (!first || first === last) return 0;
		return (
			(last[axisIndex] - first[axisIndex]) / Math.max(1, last[2] - first[2])
		); // px per ms
	};
	let axis = null; // 'x' | 'y' once the gesture is recognised
	let liftTab = null;

	// momentum: a flick keeps travelling and decelerates onto a card. The
	// settle duration grows with the distance so fast flicks feel continuous.
	const settle = (velocity) => {
		const pitch = recentsCardWidth;
		const projected = velocity * 320; // px the flick would carry on for
		const travel = -(recentsDrag + projected) / pitch;
		const target = Math.min(
			tabs.length - 1,
			Math.max(0, Math.round(recentsIndex + travel)),
		);
		const cards = Math.abs(target - recentsIndex);
		const ms = Math.min(650, 220 + cards * 110);
		recentsIndex = target;
		recentsDrag = 0;
		document.documentElement.style.setProperty('--recents-settle', `${ms}ms`);
		layoutRecents(true);
		setTimeout(
			() => document.documentElement.style.removeProperty('--recents-settle'),
			ms,
		);
	};

	let flyingOut = false;
	const finishLift = (velocity) => {
		const tab = liftTab;
		const dy = recentsLift.dy;
		liftTab = null;
		// far enough up, or a quick upward flick: throw the card off the top,
		// then close it (closeTab goes home if it was the last one)
		if (tab && dy < 0 && (-dy > 120 || velocity < -0.5)) {
			flyingOut = true;
			recentsLift = { index: tabs.indexOf(tab), dy: -(innerHeight + 100) };
			layoutRecents(true);
			setTimeout(() => {
				flyingOut = false;
				recentsLift = { index: -1, dy: 0 };
				closeTab(tab, { stayInRecents: true });
			}, 220);
			return;
		}
		recentsLift = { index: -1, dy: 0 };
		layoutRecents(true);
	};

	recentsLabels.addEventListener('pointerdown', (event) => {
		if (event.button !== 0 || !tabs.length || flyingOut) return;
		if (event.target.closest('.close, .starbtn')) return; // a button, not a gesture
		pointer = event.pointerId;
		startX = event.clientX;
		startY = event.clientY;
		samples = [];
		recordSample(event.clientX, event.clientY, event.timeStamp);
		axis = null;
		recentsSwiped = false;
		const label = event.target.closest('.cardLabel');
		liftTab = label
			? [...labelFor.entries()].find(([, l]) => l === label)?.[0] || null
			: null;
	});
	let recentsMoveRaf = 0;
	recentsLabels.addEventListener('pointermove', (event) => {
		if (event.pointerId !== pointer) return;
		const dx = event.clientX - startX;
		const dy = event.clientY - startY;
		recordSample(event.clientX, event.clientY, event.timeStamp);
		if (!axis) {
			if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
			axis = Math.abs(dx) >= Math.abs(dy) || !liftTab ? 'x' : 'y';
			recentsSwiped = true;
			document.body.classList.add('swiping');
			recentsLabels.setPointerCapture(pointer);
		}
		if (axis === 'x') {
			// resist dragging past either end
			const atEdge =
				(recentsIndex === 0 && dx > 0) ||
				(recentsIndex === tabs.length - 1 && dx < 0);
			recentsDrag = atEdge ? dx / 3 : dx;
		} else {
			// only upward; pulling down just resists
			recentsLift = { index: tabs.indexOf(liftTab), dy: dy < 0 ? dy : dy / 4 };
		}
		if (!recentsMoveRaf) {
			recentsMoveRaf = requestAnimationFrame(() => {
				recentsMoveRaf = 0;
				if (pointer !== null) layoutRecents();
			});
		}
	});
	const finish = (event) => {
		if (event.pointerId !== pointer) return;
		pointer = null;
		if (recentsMoveRaf) {
			cancelAnimationFrame(recentsMoveRaf);
			recentsMoveRaf = 0;
		}
		document.body.classList.remove('swiping');
		if (!recentsSwiped) {
			liftTab = null;
			return;
		}
		recordSample(event.clientX, event.clientY, event.timeStamp);
		if (axis === 'x') settle(velocityOf(0, event.timeStamp));
		else finishLift(velocityOf(1, event.timeStamp));
		axis = null;
		// let the click that follows pointerup see recentsSwiped, then reset
		setTimeout(() => (recentsSwiped = false), 0);
	};
	recentsLabels.addEventListener('pointerup', finish);
	recentsLabels.addEventListener('pointercancel', finish);

	let wheelLock = 0;
	recentsPanel.addEventListener(
		'wheel',
		(event) => {
			const delta =
				Math.abs(event.deltaX) > Math.abs(event.deltaY)
					? event.deltaX
					: event.deltaY;
			if (!delta) return;
			event.preventDefault();
			const now = event.timeStamp;
			if (now - wheelLock < 250) return; // one card per gesture burst
			wheelLock = now;
			const next = recentsIndex + Math.sign(delta);
			if (next < 0 || next >= tabs.length) return;
			recentsIndex = next;
			layoutRecents();
		},
		{ passive: false },
	);
}

// ---- navigation ----------------------------------------------------------

/** move focus from the host's controls into a tab's page */
function focusFrame(tab) {
	if (!tab || tab.element.classList.contains('hidden')) return;
	// For a shadow host whose inner closed ShadowRoot already holds focus,
	// document.activeElement is tab.element; blurring it would kick focus
	// out of an autofocused input/textarea inside the ShadowRoot.
	if (
		tab.element.dataset.renderEngine === 'shadow' &&
		document.activeElement === tab.element
	) {
		return;
	}
	if (document.activeElement instanceof HTMLElement)
		document.activeElement.blur();
	tab.element.focus({ preventScroll: true });
}

// Obfuscated link targets: keep real external URLs out of DOM `href` attributes
// so page scanners do not flag GitHub / store links while clicks still open in
// the proxy.
const OBF_LINK_TARGETS = new WeakMap();
const DEFAULT_REPO_URL = atob(
	'aHR0cHM6Ly9naXRodWIuY29tL0ZyYWNpdGFsL3Bvd2VyTW91c2U=',
);
function setObfLink(link, url) {
	if (!link || !url) return;
	OBF_LINK_TARGETS.set(link, url);
	if (link.getAttribute('href') !== '#') link.setAttribute('href', '#');
	link.rel = 'noopener noreferrer';
}
setObfLink($('commitsRepo'), DEFAULT_REPO_URL);
for (const fork of document.querySelectorAll('.gitFork')) {
	setObfLink(fork.closest('a'), DEFAULT_REPO_URL);
}

// every link of the demo's own pages (Fork us on GitHub, the repository, the
// commits) opens in the proxy, never in the real browser: a click in the
// current tab, Ctrl, Cmd, Shift or the middle button in a new one
function proxyLink(event) {
	if (
		event.defaultPrevented ||
		(event.type === 'auxclick' && event.button !== 1)
	)
		return;
	const link = event.target.closest?.('a[href]');
	if (!link) return;
	const obfTarget = OBF_LINK_TARGETS.get(link);
	let url;
	try {
		url = new URL(obfTarget || link.href, location.href);
	} catch {
		return;
	}
	if (!/^https?:$/.test(url.protocol) || url.origin === location.origin) return;
	event.preventDefault();
	navigate(url.href, {
		newTab:
			event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey,
	});
}
document.addEventListener('click', proxyLink);
document.addEventListener('auxclick', proxyLink);

/** a page was asked for before the controller was up (navigate) */
let pressedEarly = false;

async function navigate(
	input,
	{
		newTab = false,
		at,
		tab: into = null,
		fromAd = false,
		userInitiated = false,
		openerFrame = null,
		popupId = '',
		navInit = null,
	} = {},
) {
	const typed = input.trim();
	// an extension's page, as the bar shows it (chrome-extension://<id>/...)
	// or as its extension serves it, opens as that page: no search for it
	const extensions = controller?.extensions;
	const url = normalizeUrl(
		extensions &&
			(/^chrome-extension:\/\//i.test(typed) || extensions.extensionOf(typed))
			? extensions.resolveUrl(typed)
			: SEARCH.query(typed),
	);
	if ((!controller || switchingPromise) && !vibeShown()) {
		// still booting or switching modes (service worker, transport module):
		// a press must switch to the browser view at once, not get dropped.
		// Show the view now and open the tab once the controller is up; the
		// frame loads in view.
		pressedEarly = true; // it wins over a page the fragment names
		if (switchingPromise && (userInitiated || pressedEarly)) {
			userNavigatedDuringSwitch = true;
		}
		showBrowser();
		syncToolbar(); // no tab yet: nothing to go back to
		omni.url.value = url;
		setStatus('Loading…');
		while (switchingPromise) await switchingPromise.catch(() => {});
		if (booted) await booted.catch(() => {});
		if (!controller) await ensureController();
		if (!controller) return; // boot/switch failed; the status line says why
		if (browser.classList.contains('hidden')) return; // the user went home
	}
	// a site opened from the tab manager (a dock link, a page's popup) shows
	// on the next frame: the manager goes at once, no card animating up to
	// full screen while the bar is still hidden
	if (
		!vibeShown() &&
		!navInit &&
		!openerFrame &&
		!fromAd &&
		!into &&
		(newTab || !activeTab)
	) {
		const hot = takeHotPrerender(url);
		if (hot) {
			if (document.body.classList.contains('recents')) teardownRecents();
			const tab = {
				frame: hot.frame,
				...(hot.isShadow && { shadow: hot.frame.shadow }),
				element: hot.element,
				sid: ++session.tab,
				url: hot.frame.url || url,
				title: hot.frame.title || '',
				history: [hot.frame.url || url],
				index: 0,
				traversal: null,
				pending: Promise.resolve(false),
				goingTo: null,
				stayedOn: null,
				reported: hot.frame.url || url,
				onionLocation: null,
				icon: hot.frame.icon || null,
				themeColor: hot.frame.themeColor || null,
				iconPort: hot.isShadow ? createShadowIconPort(hot.frame.shadow) : null,
				tokenPort: null,
				passkeyOffer: null,
				loading: false,
			};
			if (!hot.isShadow) {
				hot.element.addEventListener('load', async () => {
					setLoading(tab, false);
					if (hot.frame.refresh) await hot.frame.refresh();
					tab.goingTo = null;
					tab.stayedOn = null;
					recordUrl(tab);
					tab.loadedUnknown = !hot.frame.url;
					if (tab === activeTab) {
						setStatus(hot.frame.url ? 'Ready' : 'Loaded');
						syncOmnibox();
					}
					syncCardBar(tab);
				});
				hot.frame.addEventListener?.('stayed', () => {
					stopGoing(tab);
					setLoading(tab, false);
					if (tab === activeTab) setStatus('Ready');
				});
			}
			hot.bindTab(tab);
			tabs.push(tab);
			activateTab(tab);
			syncOmnibox(true);
			syncToolbar();
			syncCardBar(tab);
			focusFrame(tab);
			return;
		}
	}
	if (vibeShown()) {
		// vibeOS's window of the tab shows it: the view stays as it is
		if (switchingPromise && (userInitiated || pressedEarly)) {
			userNavigatedDuringSwitch = true;
		}
		while (switchingPromise) await switchingPromise.catch(() => {});
		if (booted) await booted.catch(() => {});
		if (!controller) return;
		if (!into) {
			into = newTab || !activeTab ? createTab(0, at, { fromAd }) : activeTab;
		}
	} else {
		if (document.body.classList.contains('recents')) teardownRecents();
		if (into) activateTab(into);
		else if (newTab || !activeTab) {
			activateTab(createTab(0, at, { fromAd }));
		} else showBrowser();
	}
	const tab = into ?? activeTab;
	if (
		openerFrame &&
		popupId &&
		typeof tab?.shadow?.attachOpener === 'function'
	) {
		tab.shadow.attachOpener(openerFrame, popupId, {
			onClose: () => closeTab(tab),
			onFocus: () => {
				if (tabs.includes(tab)) activateTab(tab);
			},
		});
	}
	// the page the tab is on: what the bar shows once this navigation is
	// over without committing (a navigation still on its way never committed)
	const from = tab.goingTo ? tab.goingTo.from : normalizeUrl(shownUrl(tab));
	tab.url = url;
	// the address bar, the card and the star show where the tab is going
	// from now until the new document commits, as a browser's do; if it never
	// does (a download, a 204), the page it stayed on again
	const going = { url, from };
	tab.goingTo = going;
	tab.stayedOn = null;
	// a load starts, unless the URL is the page's own but for its fragment
	// (a same-document navigation, which loads nothing)
	const sameDocument =
		url.includes('#') && from && url.split('#')[0] === from.split('#')[0];
	if (!sameDocument) {
		setLoading(tab, true);
		tab.onionLocation = null;
	}
	// a fresh navigation: the blocked count starts over for this tab's page
	blockedCounts.set(tab.frame, 0);
	window.__pmAds?.clearFrameSlots?.(tab.frame);
	if (tab === activeTab) omni.url.value = barUrl(url);
	syncToolbar();
	syncCardBar(tab);
	// the page a browser navigates to from its address bar has focus (its
	// document.hasFocus() is true, its keyboard events arrive), not the
	// address bar: the frame takes it, and the document it loads keeps it
	focusFrame(tab);
	setStatus('Loading…');
	try {
		const goOpts = {
			...(userInitiated && { userInitiated: true }),
			...(navInit && navInit),
		};
		await tab.frame.go(
			url,
			Object.keys(goOpts).length > 0 ? goOpts : undefined,
		);
		void writeAddress(tab);
		settleGoing(tab);
		// the frame answered without moving (the leaving document reported, or
		// nothing came): give the navigation the time a browser would, then
		// show the page the tab stayed on, its load over (a download, a 204)
		if (tab.goingTo === going)
			setTimeout(() => {
				if (tab.goingTo !== going) return;
				stopGoing(tab);
				setLoading(tab, false);
			}, 30000);
	} catch (error) {
		if (tab.goingTo === going) {
			stopGoing(tab);
			setLoading(tab, false);
		}
		setStatus(`Error: ${error.message}`, true);
	}
}

/**
 * Whether a load is in progress in the tab: from a navigation's start (the
 * bar's, Reload) or its document's first script (a page's own navigation,
 * LOAD_HOOK) until its load event or Stop. The active tab's shows as the
 * bar's Reload turned Stop, and its card's copy of the bar shows the same
 */
function setLoading(tab, loading, documentId = null) {
	tab.loadingDocument = loading ? documentId : null;
	if (!loading) tab.settledAt = performance.timeOrigin + performance.now();
	if (tab.loading === loading) return;
	tab.loading = loading;
	if (tab === activeTab) syncReload();
	syncCardBar(tab);
}

/**
 * Chrome's Stop (the button, Escape): the tab's load ends where it got to.
 * A navigation not committed yet never commits (the bar shows the page the
 * tab stayed on again), and a document still arriving keeps what it has
 * (Frame.stop). `anyway`: a load that may have ended a moment ago (a page's
 * Escape, which the browser's own Stop may have reached first) is stopped
 * too, so what the service worker still reads of it goes as well
 */
function stopTab(tab, anyway = false) {
	if (!tab?.loading && !anyway) return;
	stopGoing(tab);
	setLoading(tab, false);
	if (tab === activeTab) setStatus('Ready');
	// (offline.html's written frame has no stop(): its document stops only
	// on the browser's own Stop)
	tab.frame.stop?.()?.catch(() => {});
}

// a tab's document says it started or finished loading (LOAD_HOOK): its
// top document only, by its window
addEventListener('message', (event) => {
	const word = event.data?.[LOAD_MESSAGE];
	const state = word?.state;
	if (state !== 'start' && state !== 'leave' && state !== 'done') return;
	const tab = tabs.find((t) => t.element.contentWindow === event.source);
	if (!tab) return;
	const id = String(word.id);
	// a document or a navigation of the page's that started before the
	// tab's load last ended (its word came late, after Stop or the load
	// event): that load is over
	if (state !== 'done' && !(Number(word.at) >= tab.settledAt)) return;
	if (state !== 'done') {
		setLoading(tab, true, id);
		if (tab === activeTab) setStatus('Loading…');
	} else if (tab.loadingDocument === id) setLoading(tab, false);
});

/** the URL a tab's address bar shows: where it is going, else where it is */
const shownUrl = (tab) =>
	tab.goingTo?.url || tab.stayedOn || tab.frame.url || tab.url || '';

/** a URL as the address bar shows it: an extension's page as chrome-extension:// */
const barUrl = (url) => controller?.extensions?.displayUrl(url) ?? url;

/** the frame has a document other than the one the navigation leaves: committed */
function settleGoing(tab, reported = tab.reported) {
	if (!tab.goingTo) return;
	const now = normalizeUrl(reported || '');
	if (now && now !== tab.goingTo.from) tab.goingTo = null;
}

/** a navigation that will not commit (stopped, replaced, failed) */
function stopGoing(tab) {
	if (!tab.goingTo) return;
	// the frame may already name the URL it was sent to (a remote frame
	// does): the page it stayed on is the one the bar showed before
	tab.stayedOn = tab.goingTo.from || null;
	tab.goingTo = null;
	if (tab === activeTab) syncOmnibox(true);
	syncCardBar(tab);
}

// keep the omnibox and the top URL in sync with the active tab (pushState included)
function syncOmnibox(force = false) {
	if (!activeTab || browser.classList.contains('hidden')) return;
	const url = shownUrl(activeTab);
	if (!url) return;
	if (!activeTab.goingTo) activeTab.url = url;
	recordUrl(activeTab);
	syncToolbar();
	void writeAddress(activeTab);
	if (!force && document.activeElement === omni.url) return;
	const shown = barUrl(url);
	if (omni.url.value !== shown) omni.url.value = shown;
}

// ---- the top URL ------------------------------------------------------------
//
// The page's own address names no page a tab shows. Each entry of the
// session history the demo shows gets a token, the bare query `?1`, `?2`,
// and on (a counter of this browser tab's), after the page's own flags
// (`?nopool&3`); what a token stands for (the tab, its entry, the page's
// URL and title) is kept in sessionStorage alone, which a reload and the
// browser's session restore keep and which goes with the browser tab. The
// browser's history, its tab list and back list, and an extension's tabs
// and history see the demo's address and a number. A token this browser
// tab never wrote (a copied link, another window) opens home.
//
// A proxied frame's navigation already makes an entry of the browser's
// joint session history, and that entry shares the page's own with the
// entry before it, so every entry of a frame's walk shows the newest token:
// the page only replaces its address (writeAddress), and history.length
// grows no more than the frame's navigations make it. A dialed tab (the
// default, JUST_CALL) is never navigated, so each new entry of its
// history is a pushState here (calledEntries), and Back and Forward come
// back as popstate events that step the tab to the token's entry.
//
// A page framed by its embedder (SystemYA's /ui/ frame), or one whose
// STOMP_CONFIG.addressFragment is 'sealed', also writes the sealed route of
// the page on show as its fragment (`#html/<sealed>`), as it always did: the
// embedder reads it and decides what its own address shows.
// offline.html keeps its Settings restart choice in the entry's state
const hostState = () => (OFFLINE ? history.state : null);
const ADDRESS_FRAGMENT =
	(CFG.addressFragment ?? (window.parent !== window ? 'sealed' : 'token')) ===
	'sealed';
// (in Tor mode the profile's key, pm/profile.js: forgotten with it)
let SESSION_KEY = PMProfile.sessionKey('stomp-demo:session');
const TOKENS_KEPT = 256;

/** the query's parts that are no token: the page's flags (nopool, mode=...) */
const queryFlags = () =>
	location.search
		.slice(1)
		.split('&')
		.filter((part) => part && !/^\d+=?$/.test(part));

/** the token of the page's address, '' for none */
function addressToken() {
	const parts = location.search
		.slice(1)
		.split('&')
		.filter((part) => /^\d+=?$/.test(part));
	return parts.length ? parts[parts.length - 1].replace('=', '') : '';
}

/** the page's address at `token` ('' for home), with its flags and `hash` */
function addressFor(token, hash = '') {
	const query = [...queryFlags(), ...(token ? [String(token)] : [])].join('&');
	return `${location.pathname}${query ? `?${query}` : ''}${hash}`;
}

/**
 * This browser tab's session: the last token and tab id given out, what
 * each token stands for (`{ tab, index, entry?, key?, url, title }`: the
 * tab, its entry by place and, in a dialed tab, by the CalledEntry's id and
 * key), and the tabs open (`{ id, url }`) with the one on show
 */
const session = (() => {
	try {
		const kept = JSON.parse(sessionStorage.getItem(SESSION_KEY));
		if (kept && typeof kept.tokens === 'object' && Array.isArray(kept.tabs))
			return kept;
	} catch {}
	return { next: 0, tab: 0, tokens: {}, tabs: [], active: 0 };
})();
let sessionKept = '';
function keepSession() {
	const numbers = Object.keys(session.tokens)
		.map(Number)
		.sort((a, b) => a - b);
	for (const old of numbers.slice(0, -TOKENS_KEPT)) delete session.tokens[old];
	const text = JSON.stringify(session);
	if (text === sessionKept) return;
	sessionKept = text;
	safeStorageSet(sessionStorage, SESSION_KEY, text);
}

/** the tabs open and the one on show, for a load at a token (restoreTabs) */
function keepTabs() {
	session.tabs = tabs.map((tab) => ({
		id: tab.sid,
		url: normalizeUrl(tab.frame.url || tab.url || ''),
	}));
	session.active = activeTab?.sid ?? 0;
	keepSession();
}

/** a new token for an entry of `tab` */
function mintToken(tab, fields) {
	const token = String(++session.next);
	session.tokens[token] = { tab: tab.sid, ...fields };
	keepSession();
	return token;
}

/** the newest token of `tab` whose record `matches` */
function tokenWhere(tab, matches) {
	let found = '';
	for (const [token, record] of Object.entries(session.tokens))
		if (
			record.tab === tab.sid &&
			matches(record) &&
			Number(token) > Number(found)
		)
			found = token;
	return found;
}

/** the CalledEntry a dialed tab shows */
const calledEntry = (tab) => tab.frame.called?.entries[tab.frame.called.index];

/**
 * The token of the entry `tab` shows: the address's own while it names
 * that entry, else the one that entry had, else a new one. Null while the
 * tab shows no committed page.
 */
function entryToken(tab) {
	const shown = session.tokens[addressToken()];
	const title = tabTitle(tab);
	const entry = calledEntry(tab);
	if (tab.frame.called) {
		if (!entry) return null;
		const fields = {
			index: tab.frame.called.index,
			entry: entry.id,
			key: entry.key,
			url: entry.url,
			title: entry.title || title,
		};
		const token = tokenWhere(tab, (record) => record.entry === entry.id);
		if (!token) return mintToken(tab, fields);
		Object.assign(session.tokens[token], fields);
		return token;
	}
	if (tab.goingTo) return null; // the document the navigation leaves
	const url = normalizeUrl(tab.frame.url || '');
	if (!url) return null;
	const fields = { index: tab.index, url, title };
	const token =
		(shown?.tab === tab.sid && shown.url === url && addressToken()) ||
		tokenWhere(
			tab,
			(record) => record.url === url && record.index === tab.index,
		);
	if (!token) return mintToken(tab, fields);
	Object.assign(session.tokens[token], fields);
	return token;
}

// the sealed route of the page on show, for an address with the fragment
let sealed = { url: '', hash: '' };
async function sealedHash(url) {
	if (sealed.url !== url)
		try {
			const route = new URL(await controller.route(url));
			sealed = {
				url,
				hash: `#${route.pathname.split('/').slice(-2).join('/')}${route.hash}`,
			};
		} catch {
			return '';
		}
	return sealed.hash;
}

// a popstate is stepping a tab to its token's entry: the address is there
// already, and stays until the tab is
let stepping = '';
let addressWrites = 0;
/**
 * Put the token of the entry the active tab shows in the page's address,
 * by replacing the address's entry, or by a new entry (`push`, a dialed
 * tab's new entry while the address names one)
 */
async function writeAddress(tab, { push = false } = {}) {
	const write = ++addressWrites;
	const current = () =>
		write === addressWrites &&
		tab === activeTab &&
		!stepping &&
		!browser.classList.contains('hidden');
	if (!tab || !current()) return;
	const token = entryToken(tab);
	if (!token) return;
	const record = session.tokens[token];
	const hash = ADDRESS_FRAGMENT ? await sealedHash(record.url) : '';
	if (!current()) return;
	const address = addressFor(token, hash);
	if (`${location.pathname}${location.search}${location.hash}` !== address) {
		// (an address whose token names nothing is replaced)
		if (push && session.tokens[addressToken()] && addressToken() !== token)
			history.pushState(hostState(), '', address);
		else history.replaceState(hostState(), '', address);
	}
	const text = barUrl(record.url);
	keepBarText(token, text);
	if (hash) keepBarText(hash, text);
}

/** a dialed tab's history changed (CalledFrame's `entries`) */
function calledEntries(tab) {
	keepTabs();
	const entry = calledEntry(tab);
	if (!entry || tab !== activeTab || stepping) return;
	const known = tokenWhere(tab, (record) => record.entry === entry.id);
	const shown = session.tokens[addressToken()];
	if (known) {
		if (known === addressToken()) return void writeAddress(tab);
		// a step of the tab's own (its Back button, the page's history.go):
		// the address goes to that entry's token where this page has it
		return traverseTo(tab, known);
	}
	// the entry the address names, replaced (its key stays): the token names
	// the new one
	if (shown && shown.tab === tab.sid && shown.key === entry.key) {
		shown.entry = entry.id;
		return void writeAddress(tab);
	}
	void writeAddress(tab, { push: true });
}

/** move the address to the nearest entry of this document at `token`, else write it */
function traverseTo(tab, token) {
	const navigation = window.navigation;
	const at = navigation?.currentEntry?.index ?? -1;
	const found = (navigation?.entries() ?? [])
		.filter(
			(entry) =>
				entry.sameDocument &&
				entry.index !== at &&
				tokenOf(entry.url) === token,
		)
		.sort((a, b) => Math.abs(a.index - at) - Math.abs(b.index - at))[0];
	if (!found) return void writeAddress(tab);
	navigation.traverseTo(found.key).finished.catch(() => {});
}

/** the token of an address of this page */
function tokenOf(url) {
	try {
		const parts = new URL(url).search
			.slice(1)
			.split('&')
			.filter((part) => /^\d+=?$/.test(part));
		return parts.length ? parts[parts.length - 1].replace('=', '') : '';
	} catch {
		return '';
	}
}

// Back and Forward between the page's own entries (a dialed tab's, which
// this page pushed): the tab of the token on show, stepped to its entry
addEventListener('popstate', () => {
	const token = addressToken();
	const record = token ? session.tokens[token] : null;
	if (!token && !location.hash && !browser.classList.contains('hidden'))
		return showLanding();
	const tab = record && tabs.find((open) => open.sid === record.tab);
	if (!tab) {
		// An entry from a closed tab, or a token removed from this session:
		// the browser may still step to it, but there is no page to restore.
		if (token) showLanding();
		return;
	}
	stepping = token;
	if (tab !== activeTab) activateTab(tab);
	else showBrowser();
	const called = tab.frame.called;
	const index = called
		? called.entries.findIndex((entry) => entry.id === record.entry)
		: -1;
	if (!called || index === -1 || index === called.index) {
		if (!called && record.url && record.url !== tab.url) {
			tab.url = record.url;
			const run = () => tab.frame.go(record.url).catch(() => false);
			tab.pending = tab.pending.then(run, run);
			tab.pending.then(() => {
				if (stepping === token) stepping = '';
				if (tab === activeTab) syncToolbar();
			});
			return;
		}
		stepping = '';
		return void writeAddress(tab);
	}
	const run = () => called.step(index - called.index).catch(() => false);
	tab.pending = tab.pending.then(run, run);
	tab.pending.then(() => {
		if (stepping === token) stepping = '';
		if (tab === activeTab) syncToolbar();
	});
});

/**
 * A load at a token this browser tab wrote (a reload, a restored session,
 * Back to an entry of the page before it): the tabs that were open, the
 * token's tab on show at the token's entry
 */
function restoreTabs(token, record) {
	const kept = session.tabs.filter((tab) => tab && tab.id);
	const recordUrl = typeof record?.url === 'string' ? record.url : '';
	const keptUrl = kept.find((tab) => tab.id === record?.tab)?.url;
	const targetUrl = recordUrl || (typeof keptUrl === 'string' ? keptUrl : '');
	if (record?.tab && !kept.some((tab) => tab.id === record.tab))
		kept.push({ id: record.tab, url: targetUrl });
	let shown = null;
	const shadowMode = isShadowEngine();
	if (JUST_CALL && !shadowMode) stepping = token; // the kept tabs show their entries first
	for (const { id, url } of kept) {
		const tab = createTab(id);
		if (id === record?.tab) shown = tab;
		else if ((!JUST_CALL || shadowMode) && url) {
			tab.url = url;
			tab.frame.go(url).catch(() => {});
		}
	}
	shown = shown || tabs[0] || createTab();
	const hasCalled =
		JUST_CALL &&
		!shadowMode &&
		(Boolean(shown.calling) || Boolean(shown.frame?.called?.entries?.length));
	if (!targetUrl && !hasCalled) {
		if (stepping === token) stepping = '';
		showLanding();
		return;
	}
	activateTab(shown);
	if (!JUST_CALL || shadowMode) {
		if (targetUrl) void navigate(targetUrl);
		return;
	}
	const callPromise = shown.calling;
	if (!callPromise) {
		if (stepping === token) stepping = '';
		if (targetUrl) void navigate(targetUrl);
		else showLanding();
		return;
	}
	callPromise
		.then(async (called) => {
			const index = called.entries.findIndex(
				(entry) => entry.id === record?.entry,
			);
			if (index !== -1 && index !== called.index)
				await called.step(index - called.index);
			return called.entries.length > 0;
		})
		.catch(async () => {
			try {
				await controller?.wait?.();
			} catch {}
			return false;
		})
		.then((shows) => {
			if (stepping === token) stepping = '';
			if (shows) return void writeAddress(shown);
			// a tab that kept nothing goes to the token's page, in its entry
			delete session.tokens[token];
			if (targetUrl) void navigate(targetUrl);
			else showLanding();
		});
}

// the token the page was loaded at, and what this browser tab kept of it;
// a token it never wrote (a copied link, another window) is dropped, and
// the page opens home
const openedToken = addressToken();
const openedRecord = (openedToken && session.tokens[openedToken]) || null;
if (openedToken && !openedRecord)
	history.replaceState(hostState(), '', addressFor('', location.hash));

// What the address bar showed at each token (and fragment) written, so a
// load at one (a reload, a restored session) has the page's address in the
// bar from the first paint (index.html), before the controller is up. Kept
// in sessionStorage with the tokens, the newest BAR_KEPT only; it was once
// in localStorage, which a page's address never goes to now.
let BAR_KEY = PMProfile.sessionKey('stomp-demo:bar');
const BAR_KEPT = 32;
try {
	UI_STORAGE.removeItem('stomp-demo:bar');
} catch {}
let barKept = { key: '', text: '' };
function keepBarText(key, text) {
	if (!key || (barKept.key === key && barKept.text === text)) return;
	barKept = { key, text };
	editBarTexts((kept) => [
		...kept.filter((entry) => entry[0] !== key).slice(1 - BAR_KEPT),
		[key, text],
	]);
}
function editBarTexts(edit) {
	try {
		const kept = JSON.parse(sessionStorage.getItem(BAR_KEY));
		safeStorageSet(
			sessionStorage,
			BAR_KEY,
			JSON.stringify(edit(Array.isArray(kept) ? kept : [])),
		);
	} catch {}
}
/** forget the tokens whose bar showed `text` (a page forgotten from the history), or the token or fragment `key` */
function forgetBarText({ text, key }) {
	barKept = { key: '', text: '' };
	editBarTexts((kept) =>
		kept.filter((entry) => entry[0] !== key && entry[1] !== text),
	);
}

/** the page the fragment names (an old link, an embedder's), '' for none */
async function readHash() {
	const text = location.hash.slice(1);
	if (/^html[^/]*\/[^/]+$/.test(text.split('#')[0]))
		return (
			(await controller
				.unroute(
					new URL(
						`${controller.config.directory}${text}`,
						ISOLATED ? PROXY_ORIGIN : location.origin,
					).href,
				)
				.catch(() => null)) ?? ''
		);
	// a fragment written before routes were (the URL itself), in an old
	// bookmark: it opens as it did
	try {
		return decodeURIComponent(text);
	} catch {
		return '';
	}
}
// the address bar's Back and Forward are greyed out with nowhere to go: the
// frame says where it can (Navigation API), else the tab's own list does
function canStep(tab, direction) {
	if (!tab) return false;
	const frame =
		direction === 'back' ? tab.frame.canGoBack : tab.frame.canGoForward;
	if (typeof frame === 'boolean') return frame;
	return direction === 'back'
		? tab.index > 0
		: tab.index < tab.history.length - 1;
}

function syncToolbar() {
	const tab = activeTab;
	$('toolBack').disabled = !canStep(tab, 'back');
	$('toolForward').disabled = !canStep(tab, 'forward');
	syncReload();
	syncStar($('toolStar'), tab);
	syncTokenButton();
	syncOnionButton();
	syncShields();
}

function isOnionUrl(url) {
	if (!url) return false;
	try {
		const host = new URL(url).hostname.toLowerCase();
		return host.endsWith('.onion') && host.length > 6;
	} catch {
		return false;
	}
}

function onionTargetForTab(tab) {
	if (!tab) return null;
	if (tab.onionLocation) {
		return {
			url: tab.onionLocation,
			label: TOR_REQUESTED ? '.onion' : '.onion available',
			title: TOR_REQUESTED
				? `Open ${tab.onionLocation}`
				: `Open .onion version in Tor (${tab.onionLocation})`,
		};
	}
	const current = tab.goingTo?.url || pageUrl(tab) || tab.url;
	if (!TOR_REQUESTED && isOnionUrl(current)) {
		return {
			url: current,
			label: 'Open in Tor',
			title: `Connect to ${current} over Tor`,
		};
	}
	return null;
}

function syncOnionButton() {
	const button = $('toolOnion');
	if (!button) return;
	const target = onionTargetForTab(activeTab);
	if (!target) {
		button.hidden = true;
		button.dataset.onionUrl = '';
		return;
	}
	button.hidden = false;
	button.dataset.onionUrl = target.url;
	button.title = TOR_CLIENT || TOR_REQUESTED ? target.title : TOR_UNAVAILABLE;
	button.disabled = (!TOR_CLIENT && !TOR_REQUESTED) || torSwitching;
	const label = $('onionLabel');
	if (label) label.textContent = target.label;
}

async function openInTor(targetUrl) {
	if (!targetUrl) return;
	if (!TOR_REQUESTED) {
		if (!TOR_CLIENT) {
			setStatus(TOR_UNAVAILABLE, true);
			return;
		}
		await switchTorMode(true, { preserveTabs: false });
		if (!TOR_REQUESTED || !controller) return;
	}
	await navigate(targetUrl);
}
globalThis.__pmOpenInTor = openInTor;

$('toolOnion')?.addEventListener('click', () => {
	const target = $('toolOnion')?.dataset.onionUrl;
	if (target) void openInTor(target);
});

/** whether a URL's real host is Discord: discord.com or a subdomain of it */
function isDiscordHost(url) {
	try {
		const host = new URL(url).hostname;
		return host === 'discord.com' || host.endsWith('.discord.com');
	} catch {
		return false;
	}
}

function syncShadowTokenPort(tab) {
	if (!tab?.shadow) return;
	const current = pageUrl(tab);
	let origin = '';
	if (current && isDiscordHost(current)) {
		try {
			origin = new URL(current).origin;
		} catch {
			origin = '';
		}
	}
	if (!origin) {
		if (tab.tokenPort) {
			try {
				tab.tokenPort.close?.();
			} catch {}
			tab.tokenPort = null;
			tab.tokenOrigin = '';
		}
		return;
	}
	if (tab.tokenPort && tab.tokenOrigin === origin) return;
	if (tab.tokenPort) {
		try {
			tab.tokenPort.close?.();
		} catch {}
	}
	const channel = new MessageChannel();
	const targetOrigin = origin;
	channel.port1.onmessage = (event) => {
		const token = event.data && event.data.token;
		if (typeof token !== 'string' || !tab.shadow) return;
		const live = pageUrl(tab);
		if (!live || !isDiscordHost(live)) return;
		try {
			if (new URL(live).origin !== targetOrigin) return;
			tab.shadow.writeOriginLocalStorage?.(
				'token',
				JSON.stringify(token),
				targetOrigin,
			);
			void navigate(`${targetOrigin}/channels/@me`, { tab });
		} catch {}
	};
	channel.port1.start?.();
	tab.tokenPort = channel.port2;
	tab.tokenOrigin = targetOrigin;
}

// "Sign in with token" shows only on a Discord page, and only once that page
// has handed over its port (TOKEN_HOOK, or syncShadowTokenPort in Worker mode):
// off Discord, or before the port arrives, there is nothing the button could
// do, so it stays hidden. It refreshes with the toolbar (syncToolbar, so with
// the star), and again when a port arrives.
function syncTokenButton() {
	const button = $('toolToken');
	if (!button) return;
	const tab = activeTab;
	if (tab?.shadow) syncShadowTokenPort(tab);
	button.hidden = !tab || !tab.tokenPort || !isDiscordHost(pageUrl(tab));
	syncPasskeyButton();
}

// pages report navigation through onNavigate; this is only a safety net
setInterval(() => {
	if (!document.hidden && !browser.classList.contains('hidden')) syncOmnibox();
}, 5000);

// The address bars' suggestions (dist's omnibox module, src/omnibox/, loaded
// by the name the host serves it under): the open tabs to switch to, the
// pages the tabs visited (kept in this browser alone, under omnibox:visits,
// with the pages of the open tabs' own histories), the bookmarks and the
// search engine's completions, which the controller asks through the
// transport as a request of this page's (controller.suggest), so no server
// of the host's sees what was typed. Local rows show at once, the engine's
// after a pause; the arrows, Tab, Enter and Escape work as in Chrome's
// address bar, and Shift+Delete forgets a page of the history.
let visitHistory = null;

/** the title a visit keeps: none while the tab shows its address or "New tab" in its place */
function visitTitle(tab, url) {
	const title = tabTitle(tab);
	return title === url || title === tab.url || title === 'New tab' ? '' : title;
}

function loadOmnibox() {
	const loaded = (script) =>
		new Promise((resolve, reject) => {
			script.addEventListener('load', () => resolve(globalThis.Omnibox));
			script.addEventListener('error', () =>
				reject(new Error(`${script.src} did not load`)),
			);
		});
	const byName = () => {
		const script = document.createElement('script');
		script.src = `${DIRECTORY}${assetName('omnibox')}`;
		const done = loaded(script);
		document.head.append(script);
		return done;
	};
	if (globalThis.Omnibox) return Promise.resolve(globalThis.Omnibox);
	// the page names the module itself, deferred, so the demo's server
	// stamps it with the file's hash and a reload asks for it nowhere; a page
	// without the tag, or whose tag fails, loads it by the name the host
	// serves it under
	const named = document.querySelector('script[data-omnibox]');
	return named ? loaded(named).catch(byName) : byName();
}

function attachOmniboxes(Omnibox) {
	visitHistory = Omnibox.visitHistory({ store: UI_STORAGE });
	const tabIds = new WeakMap();
	let lastTabId = 0;
	const tabId = (tab) => {
		if (!tabIds.has(tab)) tabIds.set(tab, ++lastTabId);
		return tabIds.get(tab);
	};
	// the history, with the open tabs' pages it does not have (a tab's own
	// history from before it was kept, or storage that keeps nothing)
	const visits = () => {
		const kept = visitHistory.visits();
		const known = new Set(kept.map((visit) => Omnibox.canonicalUrl(visit.url)));
		const extra = [];
		const now = Date.now();
		for (const tab of tabs)
			tab.history.forEach((url, i) => {
				const page = Omnibox.canonicalUrl(url);
				if (known.has(page)) return;
				known.add(page);
				extra.push({
					url,
					title: url === shownUrl(tab) ? visitTitle(tab, url) : '',
					at: now - (tab.history.length - i),
				});
			});
		return extra.length ? [...extra, ...kept] : kept;
	};
	const engine = SEARCH.template;
	for (const input of [mainForm.url, omni.url]) {
		const addressBar = input === omni.url;
		// the landing opens a new tab, so every tab is another; the address
		// bar's tab is the one on show
		const otherTabs = () =>
			tabs
				.filter((tab) => !(addressBar && tab === activeTab))
				.map((tab) => ({
					id: tabId(tab),
					url: shownUrl(tab),
					title: visitTitle(tab, shownUrl(tab)),
					activate: () => activateTab(tab),
				}));
		const list = document.createElement('div');
		list.className = 'suggestions';
		input.parentElement.append(list);
		const box = Omnibox.attachOmnibox({
			input,
			list,
			search: engine,
			toUrl: (text) => SEARCH.query(text.trim()),
			typedOnly: addressBar,
			local: (text) => {
				const visitList = visits();
				const extraSites = [
					...bookmarks.map((b) => b.url),
					...visitList.map((v) => v.url),
				];
				return [
					...(Omnibox.typoRows ? Omnibox.typoRows(text, { extraSites }) : []),
					...Omnibox.tabRows(text, otherTabs()),
					...Omnibox.historyRows(text, visitList, (url) => {
						visitHistory.forget(url);
						forgetBarText({ text: barUrl(url) });
					}),
					...Omnibox.bookmarkRows(text, bookmarks),
				];
			},
			complete: (text, signal) =>
				controller
					? controller.suggest(text, { engine, signal })
					: Promise.resolve([]),
			picks: () => ({
				// a page open in a tab, the one on show too, shows as its tab
				...Omnibox.historyPicks(visits(), tabs.map(shownUrl)),
				openTabs: Omnibox.tabRows('', otherTabs()),
			}),
			// the form's own submit opens it, as typing it and Enter does
			navigate: (row) => {
				input.value = row.url;
				input.form.requestSubmit();
			},
			rowClass: 'auto-fill ns',
			// the list hangs from the box, as wide as it: on a narrow phone the
			// box's padding for the status and the star makes it wider than its
			// form
			toggled: (open) => {
				input.form.classList.toggle('suggesting', open);
				if (open) list.style.minWidth = `${input.offsetWidth}px`;
			},
		});
		input.form.addEventListener('submit', () => box.close());
	}
}

loadOmnibox()
	.then(attachOmniboxes)
	.catch((error) =>
		console.warn('The address bars have no suggestions:', error),
	);

mainForm.addEventListener('submit', (event) => {
	event.preventDefault();
	// the landing page acts as the new-tab page
	navigate(mainForm.url.value, { newTab: true, userInitiated: true });
	mainForm.url.value = '';
});

omni.addEventListener('submit', (event) => {
	event.preventDefault();
	navigate(omni.url.value, { userInitiated: true });
});

// bottom navigation bar: back, home, recents (tab manager)
$('back').addEventListener('click', async () => {
	if (!recentsPanel.classList.contains('hidden')) {
		leaveRecents();
		return;
	}
	// on the home screen Back does nothing: re-entering the tab from here made
	// repeated presses bounce between home and the last page
	if (browser.classList.contains('hidden')) return;
	const tab = activeTab;
	const went = await goBack(tab);
	// nothing to go back to: home, like Android (unless the user moved on)
	if (!went && tab === activeTab && !browser.classList.contains('hidden'))
		showLanding();
});
$('home').addEventListener('click', showLanding);
// address bar: Back, Forward and Reload act on the active tab only (Back at
// the start of its history stays put, unlike the navigation bar's)
const stepActive = async (direction) => {
	const tab = activeTab;
	if (!tab) return;
	if (direction === 'back') await goBack(tab);
	else await goForward(tab);
	if (tab === activeTab) syncToolbar();
};
$('toolBack').addEventListener('click', () => stepActive('back'));
$('toolForward').addEventListener('click', () => stepActive('forward'));
// Reload is Stop while the active tab loads, as Chrome's ReloadButton is:
// its picture and its names change at once, but not under the pointer. A
// load that ends while the pointer is on Stop leaves Stop there, disabled,
// until the pointer leaves or STOP_TO_RELOAD_MS pass (a press already down
// then lifts on nothing: a stop never turns into a reload), and a load
// that starts within the double-click time of a press on Reload waits that
// long (a double click is not Reload then Stop). A second press on Reload
// within that time does nothing.
//
// Chrome's toolbar buttons take no focus from a press, and its Reload
// keeps the keyboard's focus through a change of mode. Here a press on
// Stop takes no focus either (so a hold never has the focus to drop), and
// a load that ends while the focus is on Stop makes it Reload in that same
// task, never held: a disabled button would leave the focus on the page's
// body. A press that went down on Stop still reloads nothing on release.
const reloadButton = $('toolReload');
const RELOAD_LOOK = {
	reload: 'Reload this page',
	stop: 'Stop loading this page',
};
/** Chrome's: the platform's double-click time, and stop_to_reload_timer_delay_ */
const DOUBLE_CLICK_MS = 500;
const STOP_TO_RELOAD_MS = 1350;
const reloadMode = {
	visible: 'reload',
	intended: 'reload',
	held: false, // Stop shown, disabled, for a load that ended under the pointer
	doubleClick: 0, // the double-click timer after a press on Reload
	stopToReload: 0,
	// the pointer is on the button (ReloadButton's IsMouseHovered), from its
	// own events: :hover can still match for a moment after pointerleave,
	// and a load that ended then held Stop under a pointer already gone
	hovered: false,
	pressedStop: false, // the press going on began on Stop
};
function showReloadMode(mode) {
	reloadMode.visible = mode;
	reloadButton.classList.toggle('stopping', mode === 'stop');
	reloadButton.title = RELOAD_LOOK[mode];
	reloadButton.setAttribute('aria-label', RELOAD_LOOK[mode]);
}
/** ReloadButton::ChangeMode: `force` changes it whatever the pointer does */
function changeReloadMode(mode, force = false) {
	reloadMode.intended = mode;
	const hovered = reloadMode.hovered;
	if (
		force ||
		!hovered ||
		(mode === 'stop'
			? !reloadMode.doubleClick
			: reloadMode.visible !== 'stop' ||
				document.activeElement === reloadButton)
	) {
		clearTimeout(reloadMode.doubleClick);
		clearTimeout(reloadMode.stopToReload);
		reloadMode.doubleClick = reloadMode.stopToReload = 0;
		if (mode !== reloadMode.visible) showReloadMode(mode);
		reloadMode.held = false;
	} else if (reloadMode.visible !== 'reload') {
		reloadMode.held = true;
		if (!reloadMode.stopToReload)
			reloadMode.stopToReload = setTimeout(() => {
				reloadMode.stopToReload = 0;
				changeReloadMode(reloadMode.intended, true);
			}, STOP_TO_RELOAD_MS);
	}
	reloadButton.disabled = !activeTab || reloadMode.held;
}
/** the button for the active tab's load (`force`: another tab's, at once) */
function syncReload(force = false) {
	changeReloadMode(activeTab?.loading ? 'stop' : 'reload', force);
}
reloadButton.addEventListener('pointerenter', () => {
	reloadMode.hovered = true;
});
reloadButton.addEventListener('mousedown', (event) => {
	reloadMode.pressedStop = reloadMode.visible === 'stop';
	if (reloadMode.pressedStop) event.preventDefault();
});
reloadButton.addEventListener('pointerleave', () => {
	reloadMode.hovered = false;
	changeReloadMode(reloadMode.intended, true);
});
reloadButton.addEventListener('click', (event) => {
	const tab = activeTab;
	const pressedStop = reloadMode.pressedStop;
	reloadMode.pressedStop = false;
	if (!tab) return;
	// (a press that began on Stop, whose load ended before the release; a
	// key's click, detail 0, is no press's)
	if (pressedStop && event.detail > 0 && reloadMode.visible === 'reload')
		return;
	if (reloadMode.visible === 'stop') {
		stopTab(tab);
		// pressed: Reload at once, under the pointer too
		changeReloadMode('reload', true);
		return;
	}
	if (reloadMode.doubleClick) return;
	reloadMode.doubleClick = setTimeout(() => {
		reloadMode.doubleClick = 0;
		changeReloadMode(reloadMode.intended);
	}, DOUBLE_CLICK_MS);
	reloadActiveTab({ bypassCache: event.shiftKey || event.ctrlKey });
});
$('recents').addEventListener('click', toggleRecents);
$('newTab').addEventListener('click', openNewTab);
$('closeAll').addEventListener('click', () => {
	clearHotPrerenders();
	for (const tab of [...tabs]) closeTab(tab, { stayInRecents: true });
});
const dockButtons = [];
for (const [label, url, color] of QUICK_LINKS) {
	const button = document.createElement('button');
	button.className = `dockButton bnt-${color}`;
	button.textContent = label;
	button.addEventListener('pointerenter', () => {
		if (!isShadowEngine() || TOR_REQUESTED) return;
		startHotPrerender(url);
	});
	button.addEventListener('click', () => navigate(url, { newTab: true }));
	$('dock').append(button);
	dockButtons.push(button);
}

// Shared-element move between the home tiles and the dock buttons (FLIP):
// start each element where its counterpart was and let it slide into place.
const rectsOf = (elements) => elements.map((el) => el.getBoundingClientRect());

function slideFrom(elements, fromRects) {
	// measure every destination first, then take the movers out of the flow
	// (absolute, at their destination) so animating one element's size never
	// shifts its siblings; glyphs are never scaled, only the box animates
	const targets = elements.map((el) => el.getBoundingClientRect());
	const moving = [];
	// the containers are bottom-anchored and sized by their children; freeze
	// their boxes so taking the children out of the flow doesn't move them
	const frozen = new Map();
	for (const el of elements) {
		const parent = el.offsetParent;
		if (parent && !frozen.has(parent)) {
			const r = parent.getBoundingClientRect();
			frozen.set(parent, [parent.style.height, parent.style.minHeight]);
			parent.style.height = `${r.height}px`;
			parent.style.minHeight = `${r.height}px`;
		}
	}
	let pending = 0;
	const release = () => {
		if (--pending > 0) return;
		for (const [parent, [h, mh]] of frozen) {
			parent.style.height = h;
			parent.style.minHeight = mh;
		}
	};
	elements.forEach((el, i) => {
		const from = fromRects[i];
		const to = targets[i];
		if (!from || !from.width || !to.width) return;
		const parent = el.offsetParent?.getBoundingClientRect() || {
			left: 0,
			top: 0,
		};
		moving.push([el, to]);
		pending++;
		el.style.transition = 'none';
		el.style.position = 'absolute';
		el.style.left = `${to.left - parent.left}px`;
		el.style.top = `${to.top - parent.top}px`;
		el.style.margin = '0';
		el.style.flex = 'none';
		el.style.boxSizing = 'border-box';
		el.style.width = `${from.width}px`;
		el.style.height = `${from.height}px`;
		el.style.lineHeight = `${from.height}px`;
		el.style.transform = `translate(${from.left - to.left}px, ${from.top - to.top}px)`;
	});
	void document.body.offsetHeight; // flush the start state
	for (const [el, to] of moving) {
		el.style.transition =
			'transform 0.25s ease, width 0.25s ease, height 0.25s ease, line-height 0.25s ease';
		el.style.width = `${to.width}px`;
		el.style.height = `${to.height}px`;
		el.style.lineHeight = `${to.height}px`;
		el.style.transform = '';
		let finished = false;
		const done = (event) => {
			if (event && event.propertyName !== 'transform') return;
			if (finished) return;
			finished = true;
			el.removeEventListener('transitionend', done);
			release();
			for (const prop of [
				'transition',
				'position',
				'left',
				'top',
				'margin',
				'flex',
				'boxSizing',
				'width',
				'height',
				'lineHeight',
				'transform',
			])
				el.style[prop] = '';
		};
		el.addEventListener('transitionend', done);
		setTimeout(() => done(), 400); // safety net if the event never fires
	}
}

// keyboard: Alt+Left / Alt+Right like a desktop browser, Escape closes recents
addEventListener('keydown', (event) => {
	// an open dialog's keys are its own (About opened from the tab manager:
	// Enter on its Close button is no press on the centred card)
	if (shieldsPageOpen()) return;
	if (event.key === 'Escape') leaveRecents();
	if (document.body.classList.contains('recents') && !event.altKey) {
		if (event.key === 'ArrowLeft' && recentsIndex > 0) {
			recentsIndex--;
			layoutRecents();
		} else if (event.key === 'ArrowRight' && recentsIndex < tabs.length - 1) {
			recentsIndex++;
			layoutRecents();
		} else if (event.key === 'Enter' && tabs[recentsIndex]) {
			activateTab(tabs[recentsIndex]);
		}
		return;
	}
	if (!event.altKey || browser.classList.contains('hidden')) return;
	if (event.key === 'ArrowLeft') goBack(activeTab);
	else if (event.key === 'ArrowRight') goForward(activeTab);
});

transportSelect.addEventListener('change', () =>
	switchTransport(transportSelect.value),
);
transportSelect.closest('.proxyMenuRow')?.addEventListener('click', (event) => {
	if (event.target === transportSelect || transportSelect.disabled) return;
	try {
		transportSelect.showPicker?.();
	} catch {
		transportSelect.focus();
	}
});

// Tor's state is its client's, in this page's transport worker: the
// transport tells it on TOR_CLIENT_CHANNEL (bootstrapping with Tor
// Browser's phases, ready, failed) and the page shows it on the Tor toggle
// and in the status line; error.html reads it from here to load a failed
// page again once Tor is ready.
let torStatus = TOR_REQUESTED
	? TOR_CLIENT
		? { state: 'unknown' }
		: { state: 'off' }
	: null;
let torStatusShown = null; // boot()'s status line, once the controller is up
function torStatusText(status = torStatus) {
	switch (status?.state) {
		case 'off':
			return TOR_UNAVAILABLE;
		case 'starting':
			return 'Tor is connecting...';
		case 'bootstrapping':
			// what holds it up, where the client knows (docs/tor-over-wisp.md
			// "Bootstrap progress and failures")
			return `Tor is connecting${status.progress != null ? ` (${status.progress}%)` : ''}${status.summary ? `: ${status.summary}` : ''}${status.blocked?.message ? `. Blocked: ${status.blocked.message}` : ''}`;
		case 'ready':
			return 'Tor connected';
		case 'failed':
			return `Tor could not connect${status.summary ? `: ${status.summary}` : ''}`;
		default:
			return 'Tor route selected';
	}
}
const torReadyStatus = () =>
	torStatus?.state === 'ready'
		? 'Ready (Tor connected)'
		: torStatus?.state === 'unknown'
			? 'Ready (Tor route selected)'
			: torStatusText();
function showTorStatus() {
	const state = TOR_REQUESTED ? (torStatus?.state ?? '') : '';
	// the toggle carries no badge of its own, as no other toggle does: its
	// state and the bootstrap's progress are its tooltip and the status line
	if (state) torLabel.dataset.torState = state;
	else delete torLabel.dataset.torState;
	if (TOR_REQUESTED) torLabel.title = `${torStatusText()}. ${TOR_SCOPE_NOTE}`;
	torStatusShown?.();
}
// Switching Tor needs a fresh controller and a separate service worker
// scope: setTransport() lets old in-flight direct requests finish. A saved
// Tor choice never silently falls back to normal Wisp if its relay is gone.
const TOR_SCOPE_NOTE = `This browser builds the Tor circuits; this server sees that you use Tor and which Tor guard you use, never the sites you visit (bridges, which would hide that, are future work). Proxied TCP only, the host page stays outside Tor. Tor mode has its own cookies, storage, history and no extensions, gone when no tab is in Tor mode.`;

// ---- Tor mode's session (docs/tor.md "Profiles") ----------------------------
// Brave keeps a Tor window's profile off the record and drops it with the
// last Tor window. Here each Tor-mode page holds a Web Lock of its own
// (TOR_TAB_LOCK and a random name) while it is open, and the Tor profile
// (STomp's stores of it, StompController.forgetProfile, and the page's own
// under its keys) is forgotten when none holds one: by the first Tor-mode
// page of a new session before its controller starts, by every page of
// this origin when it starts (a browser closed with a Tor tab open), and
// by the open pages TOR_GRACE_MS after the last Tor-mode page is gone (a
// reload, which continues its session, takes its lock again before that).
// One page at a time decides, under TOR_FORGET_LOCK.
const TOR_TAB_LOCK = 'pm-tor-tab:';
const TOR_FORGET_LOCK = 'pm-tor-forget';
const TOR_CHANNEL = 'pm-tor-tabs';
let torTabChannel = null;
function openTorTabChannel() {
	try {
		torTabChannel?.close?.();
	} catch {}
	torTabChannel = null;
	try {
		torTabChannel = new BroadcastChannel(TOR_CHANNEL);
	} catch {
		torTabChannel = null;
	}
	return torTabChannel;
}
const TOR_GRACE_MS = 10000;
// `token`: a new session's, which the Tor client hears from this page's
// transport (TorService.newSession): it outlives the last session's pages
// (extendedLifetime), and uses none of their circuits in this one
const torSession = { fresh: false, lock: '', token: '' };
/** the Tor-mode pages open (their locks), but `except` */
async function torTabsOpen(except = '') {
	const { held = [] } = (await navigator.locks?.query()) ?? {};
	return held
		.map((lock) => lock.name ?? '')
		.filter((name) => name.startsWith(TOR_TAB_LOCK) && name !== except);
}
/** forget the Tor profile on this origin and, in the isolated mode, the proxy's */
async function forgetTorProfile() {
	const own = await StompController.forgetProfile('tor');
	const proxy =
		ISOLATED && !TOR_REQUESTED && controller?.forgetProfile
			? await controller.forgetProfile('tor')
			: null;
	const left = [...own.left, ...(proxy?.left ?? [])];
	if (left.length)
		badge('Tor', `could not forget ${left.join(', ')}`, 'orange');
	window.__pmTorForgotten = { at: Date.now(), own, proxy };
}
/** forget the Tor profile unless a Tor-mode page is open */
function forgetTorIfOver() {
	if (!navigator.locks) return Promise.resolve();
	return navigator.locks.request(TOR_FORGET_LOCK, async () => {
		if ((await torTabsOpen()).length) return;
		await forgetTorProfile().catch((error) =>
			badge('Tor', `could not forget its profile: ${error.message}`, 'orange'),
		);
	});
}
/** a Tor-mode page's start: a new session forgets the last one's profile first */
async function beginTorSession() {
	if (!TOR_REQUESTED || !navigator.locks) return;
	const name = `${TOR_TAB_LOCK}${crypto.randomUUID()}`;
	await navigator.locks.request(TOR_FORGET_LOCK, async () => {
		torSession.fresh = !PMProfile.continuing && !(await torTabsOpen()).length;
		if (torSession.fresh) {
			torSession.token = crypto.randomUUID();
			await StompController.forgetProfile('tor').catch(() => {});
			// this tab's own session, written again after its keys went
			sessionKept = '';
			keepSession();
		}
		// held until the page goes (or Tor mode is turned off live)
		await new Promise((held) =>
			navigator.locks.request(name, () => {
				held();
				return new Promise((release) => {
					torSession.release = release;
				});
			}),
		);
	});
	torSession.lock = name;
	try {
		openTorTabChannel()?.postMessage('open');
	} catch {}
}
/** a normal page's watch: the Tor profile goes once the last Tor-mode page has */
function watchTorTabs() {
	if (TOR_REQUESTED || !navigator.locks) return;
	// this tab was in Tor mode a moment ago (the toggle): its old page's
	// lock goes with no reload to wait for
	let left = false;
	try {
		left = sessionStorage.getItem('stomp-demo:left|tor') !== null;
		sessionStorage.removeItem('stomp-demo:left|tor');
	} catch {}
	const waiting = new Set();
	const look = async () => {
		for (const name of await torTabsOpen()) {
			if (waiting.has(name)) continue;
			waiting.add(name);
			navigator.locks
				.request(name, () => {})
				.then(async () => {
					waiting.delete(name);
					await new Promise((wait) =>
						setTimeout(wait, left ? 0 : TOR_GRACE_MS),
					);
					left = false;
					await forgetTorIfOver();
				});
		}
	};
	try {
		const ch = openTorTabChannel();
		if (ch) ch.onmessage = look;
	} catch {}
	look();
	forgetTorIfOver();
}
torToggle.checked = TOR_REQUESTED;
torToggle.disabled = !TOR_CLIENT && !TOR_REQUESTED;
transportSelect.disabled = TOR_REQUESTED;
const torLabel = $('torLabel');
torLabel.title = !TOR_CLIENT
	? 'Tor is not available on this server.'
	: TOR_REQUESTED
		? `Tor selected. ${TOR_SCOPE_NOTE}`
		: `Route proxied TCP traffic through Tor (switches live). ${TOR_SCOPE_NOTE}`;
torLabel.toggleAttribute('data-unavailable', !TOR_CLIENT);
if (TOR_REQUESTED) showTorStatus();
torToggle.addEventListener('change', () => {
	switchTorMode(torToggle.checked);
});

// the blocker switches live via controller.setAdblock() without reloading
adblockToggle.checked = ADBLOCK.adblock !== false;
adblockToggle.addEventListener('change', () => {
	switchAdblock(adblockToggle.checked);
});

function syncJavascriptToggle() {
	if (!javascriptToggle) return;
	const blocked = controller
		? !!globalShields()?.blockScripts
		: !!loadShields().find((entry) => entry.host === '*')?.blockScripts;
	javascriptToggle.checked = !blocked;
}
syncJavascriptToggle();
javascriptToggle?.addEventListener('change', () => {
	if (controller?.shields) {
		setGlobalShield({ blockScripts: !javascriptToggle.checked });
	}
});
let workerModeSwitching = false;
async function switchWorkerMode(enable) {
	const next = !!enable;
	if (
		workerModeSwitching ||
		remoteModeSwitching ||
		torSwitching ||
		(next === WORKER_MODE && (next || !REMOTE_MODE))
	) {
		if (workerModeToggle) workerModeToggle.checked = isShadowEngine();
		return;
	}
	workerModeSwitching = true;
	controllerStartGen++;
	let resolveSwitch;
	const releaseSwitch = () => {
		if (!resolveSwitch) return;
		const done = resolveSwitch;
		resolveSwitch = null;
		switchingPromise = null;
		done();
	};
	switchingPromise = new Promise((resolve) => {
		resolveSwitch = resolve;
	});
	userNavigatedDuringSwitch = false;
	if (workerModeToggle) {
		workerModeToggle.disabled = true;
		workerModeToggle.checked = next;
	}
	const prevMode = WORKER_MODE;
	const prevRemoteMode = REMOTE_MODE;
	const wasBrowsing = !browser.classList.contains('hidden');
	const savedTabs = tabs
		.map((tab) => ({
			url:
				(typeof tab.url === 'string' && tab.url) ||
				(typeof tab.goingTo?.url === 'string' && tab.goingTo.url) ||
				(tab === activeTab ? omni?.value?.trim() || '' : ''),
			active: tab === activeTab,
		}))
		.filter((entry) => entry.url);
	try {
		setStatus(
			next ? 'Switching to Workers mode…' : 'Switching to Iframe mode…',
		);
		clearHotPrerenders();

		// Tear down all open tabs (Iframe Frames and ShadowFrames), detaching
		// listeners, clearing iframe src, and removing DOM hosts.
		for (const tab of [...tabs]) {
			try {
				stopGoing(tab);
				tab.loading = false;
			} catch {}
			try {
				tab.frame?.stop?.();
			} catch {}
			try {
				window.__pmAds?.clearFrameSlots?.(tab.frame);
			} catch {}
			try {
				tab.calling?.close?.();
				tab.calling = null;
			} catch {}
			try {
				tab.frame?.dispose?.();
			} catch {}
			try {
				tab.frame?.destroy?.();
			} catch {}
			try {
				tab.shadow?.dispose?.();
			} catch {}
			try {
				if (tab.element?.tagName === 'IFRAME') {
					tab.element.src = 'about:blank';
				}
			} catch {}
			try {
				tab.element?.removeEventListener?.('keydown', onBrowserKey, true);
			} catch {}
			try {
				tab.frame?.element?.remove?.();
			} catch {}
			try {
				tab.element?.remove?.();
			} catch {}
			try {
				labelFor.get(tab)?.remove();
				labelFor.delete(tab);
			} catch {}
			try {
				requestLogs.delete(tab.frame);
			} catch {}
		}
		tabs.length = 0;
		activeTab = null;
		closedTabs.length = 0;
		blockedCounts.clear();
		if (framesContainer) {
			while (framesContainer.firstChild) {
				framesContainer.firstChild.remove();
			}
		}
		if (!next) {
			for (const el of document.querySelectorAll('style[data-stomp-fonts]')) {
				el.remove();
			}
		}
		if (wasBrowsing && !savedTabs.length && !userNavigatedDuringSwitch)
			showLanding();

		// Dispose the previous controller completely (SW RPC, TransportWorker,
		// RewriteWorkers, WorkerPool, ShadowFrames, timers, listeners).
		torStatusShown = null;
		const prevController = controller;
		controller = null;
		if (prevController) {
			try {
				if (typeof prevController.dispose === 'function') {
					prevController.dispose();
				} else {
					prevController.close?.();
				}
			} catch {}
			try {
				prevController.element?.remove?.();
			} catch {}
		}

		// Iframe -> Worker: unregister the STomp Service Worker for our scope so
		// it is completely dismantled and consumes zero CPU/RAM.
		if (next && !OFFLINE) {
			try {
				const unregisterTask = (async () => {
					if (typeof StompController.unregisterServiceWorker === 'function') {
						await StompController.unregisterServiceWorker(DIRECTORY);
					} else if ('serviceWorker' in navigator) {
						const scopeUrl = new URL(DIRECTORY, location.href).href;
						const regs = await navigator.serviceWorker.getRegistrations();
						await Promise.all(
							regs
								.filter(
									(reg) =>
										reg.scope === scopeUrl || reg.scope.startsWith(scopeUrl),
								)
								.map((reg) => reg.unregister().catch(() => false)),
						);
					}
				})();
				await Promise.race([
					unregisterTask,
					new Promise((resolve) => setTimeout(resolve, 2000)),
				]);
			} catch {}
		}

		// Persist in PMProfile.storage (UI_STORAGE), never in the browser URL.
		WORKER_MODE = next;
		try {
			UI_STORAGE.setItem(WORKER_MODE_KEY, next ? '1' : '0');
			UI_STORAGE.removeItem(LEGACY_WORKER_MODE_KEY);
			if (!next && REMOTE_MODE) {
				REMOTE_MODE = false;
				UI_STORAGE.setItem(REMOTE_MODE_KEY, '0');
			}
		} catch {}
		if (new URLSearchParams(location.search).has('engine')) {
			const clean = new URL(location.href);
			clean.searchParams.delete('engine');
			try {
				history.replaceState(history.state, '', clean.href);
			} catch {}
		}

		ISOLATED =
			!JUST_CALL &&
			REMOTE_ISOLATION &&
			!(isShadowEngine() && !('proxyOrigin' in CFG));

		if (!OFFLINE && !isShadowEngine() && !('serviceWorker' in navigator)) {
			throw new Error('This browser does not support service workers.');
		}

		const name = preferredTransport();
		rememberTransport(name);
		try {
			await startController(name);
		} catch (error) {
			if (
				!ISOLATED ||
				error.name !== 'StorageBlockedError' ||
				'proxyOrigin' in CFG
			)
				throw error;
			badge('Isolation', error.message, 'orange');
			controller?.element?.remove?.();
			ISOLATED = false;
			await startController(name);
		}

		const readyStatus = () =>
			!controller?.stale
				? TOR_REQUESTED
					? torReadyStatus()
					: WORKER_MODE
						? 'Ready'
						: DIAL_FALLBACK
							? `Ready (classic tabs: ${DIAL_FALLBACK})`
							: 'Ready'
				: controller?.stale?.newer === 'worker'
					? 'Ready (STomp was updated: reload the page)'
					: 'Ready (service worker updating)';
		const showReady = () => {
			const text = readyStatus();
			setStatus(
				text,
				TOR_REQUESTED &&
					(torStatus?.state === 'failed' || torStatus?.state === 'off'),
			);
		};
		controller.addEventListener('stale', showReady);
		controller.addEventListener('rebind', showReady);
		torStatusShown = showReady;
		showReady();
		badge(
			'Controller',
			WORKER_MODE
				? 'ready, workers mode (no SW)'
				: `ready, codec ${controller.config.codec}`,
			'green',
		);
		applyAdblockConfigOnBoot();
		watchExtensions();

		const shouldRestore = savedTabs.length && !userNavigatedDuringSwitch;
		releaseSwitch();
		if (shouldRestore) {
			const activeIndex = Math.max(
				0,
				savedTabs.findIndex((entry) => entry.active),
			);
			let shown = null;
			let shownUrl = '';
			savedTabs.forEach((entry, index) => {
				const tab = createTab();
				if (index === activeIndex) {
					shown = tab;
					shownUrl = entry.url;
				} else {
					tab.url = entry.url;
					tab.frame.go(entry.url).catch(() => {});
				}
			});
			activateTab(shown);
			if (wasBrowsing) showBrowser();
			void navigate(shownUrl, { tab: shown });
		} else if (!userNavigatedDuringSwitch) {
			syncToolbar();
		}
	} catch (error) {
		WORKER_MODE = prevMode;
		REMOTE_MODE = prevRemoteMode;
		try {
			UI_STORAGE.setItem(WORKER_MODE_KEY, prevMode ? '1' : '0');
			UI_STORAGE.setItem(REMOTE_MODE_KEY, prevRemoteMode ? '1' : '0');
		} catch {}
		ISOLATED =
			!JUST_CALL &&
			REMOTE_ISOLATION &&
			!(isShadowEngine() && !('proxyOrigin' in CFG));
		if (workerModeToggle) workerModeToggle.checked = isShadowEngine();
		if (remoteModeToggle) remoteModeToggle.checked = REMOTE_MODE;
		if (!controller) {
			try {
				await startController(preferredTransport());
			} catch (recoverError) {
				console.error('Worker mode switch recovery failed:', recoverError);
			}
		}
		if (wasBrowsing && !tabs.length && !userNavigatedDuringSwitch)
			showLanding();
		badge('Error', error.message, 'red');
		console.error(error);
		setStatus(`Error: ${error.message}`, true);
	} finally {
		releaseSwitch();
		workerModeSwitching = false;
		if (workerModeToggle) {
			workerModeToggle.disabled = false;
			workerModeToggle.checked = isShadowEngine();
		}
		if (remoteModeToggle) {
			remoteModeToggle.checked = REMOTE_MODE;
		}
		if (subMenuOpen() && subMenuOwner?.id === 'menuProxy') cancelSubmenuClose();
	}
}
if (workerModeToggle) {
	workerModeToggle.checked = isShadowEngine();
	workerModeToggle.addEventListener('change', () => {
		switchWorkerMode(workerModeToggle.checked);
	});
}
let remoteModeSwitching = false;
async function switchRemoteMode() {
	REMOTE_MODE = false;
	try {
		UI_STORAGE.removeItem(REMOTE_MODE_KEY);
	} catch {}
	if (remoteModeToggle) {
		remoteModeToggle.checked = false;
		remoteModeToggle.disabled = true;
	}
	return;
	const next = false;
	if (
		remoteModeSwitching ||
		workerModeSwitching ||
		torSwitching ||
		next === REMOTE_MODE
	) {
		if (remoteModeToggle) remoteModeToggle.checked = REMOTE_MODE;
		return;
	}
	remoteModeSwitching = true;
	controllerStartGen++;
	let resolveSwitch;
	const releaseSwitch = () => {
		if (!resolveSwitch) return;
		const done = resolveSwitch;
		resolveSwitch = null;
		switchingPromise = null;
		done();
	};
	switchingPromise = new Promise((resolve) => {
		resolveSwitch = resolve;
	});
	userNavigatedDuringSwitch = false;
	if (remoteModeToggle) {
		remoteModeToggle.disabled = true;
		remoteModeToggle.checked = next;
	}
	const prevMode = REMOTE_MODE;
	const wasBrowsing = !browser.classList.contains('hidden');
	const savedTabs = tabs
		.map((tab) => ({
			url:
				(typeof tab.url === 'string' && tab.url) ||
				(typeof tab.goingTo?.url === 'string' && tab.goingTo.url) ||
				(tab === activeTab ? omni?.value?.trim() || '' : ''),
			active: tab === activeTab,
		}))
		.filter((entry) => entry.url);
	try {
		setStatus(
			next ? 'Switching to Remote mode…' : 'Switching from Remote mode…',
		);
		clearHotPrerenders();
		for (const tab of [...tabs]) {
			try {
				stopGoing(tab);
				tab.loading = false;
			} catch {}
			try {
				tab.frame?.stop?.();
			} catch {}
			try {
				window.__pmAds?.clearFrameSlots?.(tab.frame);
			} catch {}
			try {
				tab.calling?.close?.();
				tab.calling = null;
			} catch {}
			try {
				tab.frame?.dispose?.();
			} catch {}
			try {
				tab.frame?.destroy?.();
			} catch {}
			try {
				tab.shadow?.dispose?.();
			} catch {}
			try {
				if (tab.element?.tagName === 'IFRAME') {
					tab.element.src = 'about:blank';
				}
			} catch {}
			try {
				tab.element?.removeEventListener?.('keydown', onBrowserKey, true);
			} catch {}
			try {
				tab.frame?.element?.remove?.();
			} catch {}
			try {
				tab.element?.remove?.();
			} catch {}
			try {
				labelFor.get(tab)?.remove();
				labelFor.delete(tab);
			} catch {}
			try {
				requestLogs.delete(tab.frame);
			} catch {}
		}
		tabs.length = 0;
		activeTab = null;
		closedTabs.length = 0;
		blockedCounts.clear();
		if (framesContainer) {
			while (framesContainer.firstChild) {
				framesContainer.firstChild.remove();
			}
		}
		if (wasBrowsing && !savedTabs.length && !userNavigatedDuringSwitch)
			showLanding();

		torStatusShown = null;
		const prevController = controller;
		controller = null;
		if (prevController) {
			try {
				if (typeof prevController.dispose === 'function') {
					prevController.dispose();
				} else {
					prevController.close?.();
				}
			} catch {}
			try {
				prevController.element?.remove?.();
			} catch {}
		}

		if (next && !OFFLINE) {
			try {
				const unregisterTask = (async () => {
					if (typeof StompController.unregisterServiceWorker === 'function') {
						await StompController.unregisterServiceWorker(DIRECTORY);
					} else if ('serviceWorker' in navigator) {
						const scopeUrl = new URL(DIRECTORY, location.href).href;
						const regs = await navigator.serviceWorker.getRegistrations();
						await Promise.all(
							regs
								.filter(
									(reg) =>
										reg.scope === scopeUrl || reg.scope.startsWith(scopeUrl),
								)
								.map((reg) => reg.unregister().catch(() => false)),
						);
					}
				})();
				await Promise.race([
					unregisterTask,
					new Promise((resolve) => setTimeout(resolve, 2000)),
				]);
			} catch {}
		}

		REMOTE_MODE = next;
		const persisted = safeStorageSet(
			UI_STORAGE,
			REMOTE_MODE_KEY,
			next ? '1' : '0',
		);
		if (persisted && !OFFLINE) {
			setStatus(
				next
					? 'Reloading into Remote mode...'
					: 'Reloading out of Remote mode...',
			);
			location.reload();
			return;
		}
		ISOLATED =
			!JUST_CALL &&
			REMOTE_ISOLATION &&
			!(isShadowEngine() && !('proxyOrigin' in CFG));

		if (!OFFLINE && !isShadowEngine() && !('serviceWorker' in navigator)) {
			throw new Error('This browser does not support service workers.');
		}

		const name = preferredTransport();
		rememberTransport(name);
		try {
			await startController(name);
		} catch (error) {
			if (
				!ISOLATED ||
				error.name !== 'StorageBlockedError' ||
				'proxyOrigin' in CFG
			)
				throw error;
			badge('Isolation', error.message, 'orange');
			controller?.element?.remove?.();
			ISOLATED = false;
			await startController(name);
		}

		const readyStatus = () =>
			!controller?.stale
				? TOR_REQUESTED
					? torReadyStatus()
					: isShadowEngine()
						? 'Ready'
						: DIAL_FALLBACK
							? `Ready (classic tabs: ${DIAL_FALLBACK})`
							: 'Ready'
				: controller?.stale?.newer === 'worker'
					? 'Ready (STomp was updated: reload the page)'
					: 'Ready (service worker updating)';
		const showReady = () => {
			const text = readyStatus();
			setStatus(
				text,
				TOR_REQUESTED &&
					(torStatus?.state === 'failed' || torStatus?.state === 'off'),
			);
		};
		controller.addEventListener('stale', showReady);
		controller.addEventListener('rebind', showReady);
		torStatusShown = showReady;
		showReady();
		badge(
			'Controller',
			REMOTE_MODE
				? 'ready, remote worker mode'
				: WORKER_MODE
					? 'ready, workers mode (no SW)'
					: `ready, codec ${controller.config.codec}`,
			'green',
		);
		applyAdblockConfigOnBoot();
		watchExtensions();

		const shouldRestore = savedTabs.length && !userNavigatedDuringSwitch;
		releaseSwitch();
		if (shouldRestore) {
			const activeIndex = Math.max(
				0,
				savedTabs.findIndex((entry) => entry.active),
			);
			let shown = null;
			let shownUrl = '';
			savedTabs.forEach((entry, index) => {
				const tab = createTab();
				if (index === activeIndex) {
					shown = tab;
					shownUrl = entry.url;
				} else {
					tab.url = entry.url;
					tab.frame.go(entry.url).catch(() => {});
				}
			});
			activateTab(shown);
			if (wasBrowsing) showBrowser();
			void navigate(shownUrl, { tab: shown });
		} else if (!userNavigatedDuringSwitch) {
			syncToolbar();
		}
	} catch (error) {
		REMOTE_MODE = prevMode;
		try {
			UI_STORAGE.setItem(REMOTE_MODE_KEY, prevMode ? '1' : '0');
		} catch {}
		ISOLATED =
			!JUST_CALL &&
			REMOTE_ISOLATION &&
			!(isShadowEngine() && !('proxyOrigin' in CFG));
		if (remoteModeToggle) remoteModeToggle.checked = REMOTE_MODE;
		if (!controller) {
			try {
				await startController(preferredTransport());
			} catch (recoverError) {
				console.error('Remote mode switch recovery failed:', recoverError);
			}
		}
		if (wasBrowsing && !tabs.length && !userNavigatedDuringSwitch)
			showLanding();
		badge('Error', error.message, 'red');
		console.error(error);
		setStatus(`Error: ${error.message}`, true);
	} finally {
		releaseSwitch();
		remoteModeSwitching = false;
		if (remoteModeToggle) {
			remoteModeToggle.disabled = false;
			remoteModeToggle.checked = REMOTE_MODE;
		}
		if (workerModeToggle) {
			workerModeToggle.checked = isShadowEngine();
		}
		if (subMenuOpen() && subMenuOwner?.id === 'menuProxy') cancelSubmenuClose();
	}
}
if (remoteModeToggle) {
	remoteModeToggle.checked = REMOTE_MODE;
	remoteModeToggle.addEventListener('change', () => {
		switchRemoteMode(remoteModeToggle.checked);
	});
}
if (quickLoadToggle) {
	quickLoadToggle.checked = Boolean(CFG.quickLoad);
	quickLoadToggle.addEventListener('change', () => {
		const enabled = Boolean(quickLoadToggle.checked);
		QUICK_LOAD = enabled;
		try {
			CFG.quickLoad = enabled;
		} catch {}
		safeStorageSet(UI_STORAGE, QUICK_LOAD_KEY, enabled ? '1' : '0');
		const effective = effectiveQuickLoad();
		controller?.setQuickLoad?.(effective);
		for (const tab of tabs) {
			tab.shadow?.setQuickLoad?.(effective);
		}
	});
}
$('proxyConnectionBtn')?.addEventListener('click', () => {
	openShieldsPage('connection');
});

const homeTiles = [];
for (const [label, url, color] of QUICK_LINKS) {
	const button = document.createElement('div');
	button.className = `ns btn-fancy bnt-${color}`;
	button.textContent = label;
	button.addEventListener('pointerenter', () => {
		if (!isShadowEngine() || TOR_REQUESTED) return;
		startHotPrerender(url);
	});
	button.addEventListener('click', () => navigate(url, { newTab: true }));
	$('button-container').append(button);
	homeTiles.push(button);
}

// server status line: uptime + version. The server is asked every 10 s;
// between answers the counter keeps ticking from the last one, so it moves
// every second like a clock instead of jumping on each poll.
let loggedVersion = false;
let serverStatus = null; // the last answer, for the menu's About
let uptimeAt = null; // [server uptime in s, Date.now() when it was fetched]
function uptimeText() {
	if (!uptimeAt) return null;
	const uptime = uptimeAt[0] + (Date.now() - uptimeAt[1]) / 1000;
	const h = Math.floor(uptime / 3600);
	const m = Math.floor((uptime % 3600) / 60);
	const s = Math.floor(uptime % 60);
	return `${h} hours, ${m} minutes, ${s} seconds`;
}
/** the About page's server line, from the last answer, ticking as uptimeText does */
function serverFact() {
	const node = serverStatus?.node;
	if (!node) return null;
	const up = uptimeText();
	return `Node ${node}${up ? `, up ${up}` : ''}`;
}
let lastUptimeText = '';
let lastServerFact = '';
function renderUptime() {
	if (document.hidden) return;
	if (uptimeAt && browser.classList.contains('hidden')) {
		const next = uptimeText();
		if (next && next !== lastUptimeText) {
			lastUptimeText = next;
			$('uptime').textContent = next;
		}
	}
	// an open About page's Server line moves every second too
	const server = shieldsPageOpen()
		? shieldsPage.querySelector('#aboutSession [data-fact="server"] dd')
		: null;
	if (server) {
		const nextFact = serverFact();
		if (nextFact && nextFact !== lastServerFact) {
			lastServerFact = nextFact;
			server.textContent = nextFact;
		}
	}
}
async function pollStatus() {
	try {
		serverStatus = await (await fetch('/api/status')).json();
		const { uptime, version, startedAt, build } = serverStatus;
		let effectiveUptime = typeof uptime === 'number' && uptime > 0 ? uptime : 0;
		if (effectiveUptime <= 0) {
			const originMs =
				typeof startedAt === 'number' && startedAt > 0
					? startedAt
					: build?.date
						? Date.parse(build.date)
						: NaN;
			if (Number.isFinite(originMs) && originMs > 0) {
				effectiveUptime = Math.max(0, (Date.now() - originMs) / 1000);
			} else if (uptimeAt) {
				effectiveUptime = uptimeAt[0] + (Date.now() - uptimeAt[1]) / 1000;
			}
		}
		uptimeAt = [effectiveUptime, Date.now()];
		renderUptime();
		const resolvedVersion =
			(typeof version === 'string' && version) ||
			(typeof build?.version === 'string' && build.version) ||
			(typeof CFG.version === 'string' && CFG.version) ||
			(typeof CFG.build?.version === 'string' && CFG.build.version) ||
			'';
		if (resolvedVersion) {
			const nextVersion = `STomp ${resolvedVersion}`;
			if ($('version').textContent !== nextVersion)
				$('version').textContent = nextVersion;
			if (!loggedVersion) {
				loggedVersion = true;
				badge(
					'STomp',
					`${resolvedVersion}, up ${Math.floor(effectiveUptime / 3600)}h`,
				);
			}
		}
	} catch {
		uptimeAt = null;
		if (lastUptimeText !== 'unavailable') {
			lastUptimeText = 'unavailable';
			$('uptime').textContent = 'unavailable';
		}
	}
}
pollStatus();
setInterval(() => {
	if (!document.hidden) pollStatus();
}, 10000);
setInterval(() => {
	if (!document.hidden && browser.classList.contains('hidden')) renderUptime();
}, 1000);
document.addEventListener('visibilitychange', () => {
	if (!document.hidden) renderUptime();
});

// the repository's latest commits (/api/commits, the server's merge of
// GitHub's answer and its own checkout, kept current over
// /api/commits/stream), drawn as a git log: a rail with a dot per commit, the
// author's avatar, the message's first line, who and when, the short sha
const AGO_UNITS = [
	[31536000, 'year'],
	[2592000, 'month'],
	[604800, 'week'],
	[86400, 'day'],
	[3600, 'hour'],
	[60, 'minute'],
];
function ago(iso, now = Date.now()) {
	const seconds = (now - new Date(iso)) / 1000;
	for (const [unit, name] of AGO_UNITS) {
		const n = Math.floor(seconds / unit);
		if (n >= 1) return `${n} ${name}${n > 1 ? 's' : ''} ago`;
	}
	return 'just now';
}
/** milliseconds until ago(iso) says something else: the next whole count of
 * its unit, or the start of the next larger unit, whichever comes first */
function agoChangesIn(iso, now = Date.now()) {
	const elapsed = now - new Date(iso);
	if (!Number.isFinite(elapsed)) return Infinity;
	const at = AGO_UNITS.findIndex(([unit]) => elapsed >= unit * 1000);
	if (at === -1) return AGO_UNITS.at(-1)[0] * 1000 - elapsed; // just now
	const unit = AGO_UNITS[at][0] * 1000;
	let next = (Math.floor(elapsed / unit) + 1) * unit;
	if (at > 0) next = Math.min(next, AGO_UNITS[at - 1][0] * 1000);
	return next - elapsed;
}
// The commits' times stay current: one timer brings every row's <time> up
// to date and sets itself for when the soonest of them changes, so a minute
// ticks over on time. None runs while the page is hidden; showing it again
// brings them up to date at once.
let commitTimesTimer = 0;
function tickCommitTimes() {
	clearTimeout(commitTimesTimer);
	commitTimesTimer = 0;
	if (document.hidden) return;
	const now = Date.now();
	let soonest = Infinity;
	for (const time of $('commitList').querySelectorAll('time[datetime]')) {
		const label = ago(time.dateTime, now);
		if (time.textContent !== label) time.textContent = label;
		const wait = agoChangesIn(time.dateTime, now);
		if (wait < soonest) soonest = wait;
	}
	if (soonest === Infinity) return;
	// a moment past the change, and at most a day ahead (a longer delay
	// overflows setTimeout's range)
	commitTimesTimer = setTimeout(
		tickCommitTimes,
		Math.min(soonest + 50, 86400000),
	);
}
document.addEventListener('visibilitychange', tickCommitTimes);
function element(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}
// Fetch GitHub avatars (and live commits in offline.html) straight over the
// controller's Wisp transport so the browser never contacts GitHub directly
// and avatars still load when running from offline.html.
let wispTransport = null;
const wispAvatarCache = new Map();
const MAX_WISP_AVATARS = 64;
const pendingWispAvatars = [];
let offlineCommitsFetched = false;

function getWispTransport() {
	if (!controller?.isReady || typeof controller.directTransport !== 'function')
		return null;
	if (!wispTransport) wispTransport = controller.directTransport();
	return wispTransport;
}

function headerOf(res, nameLower) {
	const lookup = (h) => {
		if (!h) return null;
		if (typeof h.get === 'function') {
			const v = h.get(nameLower);
			return Array.isArray(v) ? v[0] : v;
		}
		if (Array.isArray(h)) {
			for (let i = 0; i < h.length; i++) {
				if (String(h[i][0]).toLowerCase() === nameLower) {
					const v = h[i][1];
					return Array.isArray(v) ? v[0] : v;
				}
			}
			return null;
		}
		for (const k of Object.keys(h)) {
			if (k.toLowerCase() === nameLower) {
				const v = h[k];
				return Array.isArray(v) ? v[0] : v;
			}
		}
		return null;
	};
	return lookup(res?.headers) || lookup(res?.rawHeaders) || null;
}

function sniffImageMime(bytes) {
	if (!bytes || bytes.length < 4) return null;
	if (
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47
	) {
		return 'image/png';
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return 'image/jpeg';
	}
	if (
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38
	) {
		return 'image/gif';
	}
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return 'image/webp';
	}
	return null;
}

async function wispFetchBytes(rawUrl, headers = {}) {
	const transport = getWispTransport();
	if (!transport) return null;
	if (!transport.ready) await transport.init();
	let current = new URL(rawUrl);
	const reqHeaders = Object.entries({
		'user-agent': 'stomp-demo',
		'accept-encoding': 'identity',
		...headers,
	});
	for (let hops = 0; hops < 6; hops++) {
		const res = await transport.request(current, 'GET', null, reqHeaders);
		const loc = headerOf(res, 'location');
		if (
			loc &&
			(res.status === 301 ||
				res.status === 302 ||
				res.status === 303 ||
				res.status === 307 ||
				res.status === 308)
		) {
			current = new URL(loc, current);
			continue;
		}
		if (res.status < 200 || res.status >= 300 || !res.body) return null;
		const chunks = [];
		let total = 0;
		const reader = res.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value?.byteLength) {
				chunks.push(value);
				total += value.byteLength;
			}
		}
		let bytes = new Uint8Array(total);
		let offset = 0;
		for (const c of chunks) {
			bytes.set(c, offset);
			offset += c.byteLength;
		}
		if (
			bytes.length >= 2 &&
			bytes[0] === 0x1f &&
			bytes[1] === 0x8b &&
			typeof DecompressionStream === 'function'
		) {
			const buf = await new Response(
				new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
			).arrayBuffer();
			bytes = new Uint8Array(buf);
		}
		const type = headerOf(res, 'content-type') || 'application/octet-stream';
		return { bytes, type };
	}
	return null;
}

function loadWispAvatar(avatarUrl) {
	if (!avatarUrl) return Promise.resolve(null);
	const cached = wispAvatarCache.get(avatarUrl);
	if (cached) {
		wispAvatarCache.delete(avatarUrl);
		wispAvatarCache.set(avatarUrl, cached);
		return cached;
	}
	const task = wispFetchBytes(avatarUrl, { accept: 'image/*' })
		.then((res) => {
			if (!res || !res.bytes?.byteLength) return null;
			const mime =
				res.type && /^image\//i.test(res.type)
					? res.type
					: sniffImageMime(res.bytes);
			if (!mime) return null;
			return URL.createObjectURL(new Blob([res.bytes], { type: mime }));
		})
		.catch(() => null)
		.then((url) => {
			if (!url && wispAvatarCache.get(avatarUrl) === task) {
				wispAvatarCache.delete(avatarUrl);
			}
			return url;
		});
	wispAvatarCache.set(avatarUrl, task);
	while (wispAvatarCache.size > MAX_WISP_AVATARS) {
		const oldestKey = wispAvatarCache.keys().next().value;
		const oldestTask = wispAvatarCache.get(oldestKey);
		wispAvatarCache.delete(oldestKey);
		if (oldestTask) {
			void oldestTask.then((url) => {
				if (typeof url === 'string' && url.startsWith('blob:')) {
					try {
						URL.revokeObjectURL(url);
					} catch {
						// Ignore revoke errors on eviction.
					}
				}
			});
		}
	}
	return task;
}

function applyWispAvatar(placeholder, avatarUrl, fallbackSrc) {
	const swapToImg = (src) => {
		if (!placeholder.parentNode) return;
		const img = element('img', 'commitAvatar');
		img.alt = '';
		img.width = 24;
		img.height = 24;
		img.src = src;
		placeholder.replaceWith(img);
	};
	const run = () => {
		void loadWispAvatar(avatarUrl).then((blobUrl) => {
			if (blobUrl) swapToImg(blobUrl);
			else if (fallbackSrc) swapToImg(fallbackSrc);
		});
	};
	if (getWispTransport()) run();
	else pendingWispAvatars.push(run);
}

const GH_API_BASE = atob('aHR0cHM6Ly9hcGkuZ2l0aHViLmNvbS9yZXBvcy8=');
const GH_WEB_BASE = atob('aHR0cHM6Ly9naXRodWIuY29tLw==');

async function fetchOfflineCommitsOverWisp() {
	if (offlineCommitsFetched || !getWispTransport()) return;
	if (!OFFLINE && $('commits')?.querySelectorAll('li').length > 0) {
		const hasAvatar = $('commits').querySelector('img.commitAvatar');
		if (hasAvatar) return;
	}
	offlineCommitsFetched = true;
	try {
		const repo = $('commitsRepo')?.textContent?.trim() || 'Fracital/powerMouse';
		if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return;
		const res = await wispFetchBytes(
			`${GH_API_BASE}${repo}/commits?per_page=30`,
			{
				accept: 'application/vnd.github+json',
			},
		);
		if (!res) return;
		const raw = JSON.parse(new TextDecoder().decode(res.bytes));
		if (!Array.isArray(raw) || !raw.length) return;
		const commits = raw.map((c) => {
			const av = c.author?.avatar_url
				? `${c.author.avatar_url}${c.author.avatar_url.includes('?') ? '&' : '?'}s=48`
				: null;
			return {
				sha: String(c.sha || '').slice(0, 7),
				url: c.html_url || `${GH_WEB_BASE}${repo}/commit/${c.sha}`,
				message: String(c.commit?.message || '').split('\n')[0],
				author:
					c.commit?.author?.name ||
					c.commit?.committer?.name ||
					c.author?.login ||
					'unknown',
				avatarUrl: av,
				date: c.commit?.author?.date || c.commit?.committer?.date || '',
				deployed: true,
			};
		});
		renderCommits({ repo, url: `${GH_WEB_BASE}${repo}`, commits });
	} catch {
		// keep built-in offline commits
	}
}

function flushWispAssets() {
	while (pendingWispAvatars.length) {
		const fn = pendingWispAvatars.shift();
		try {
			fn();
		} catch {}
	}
	void fetchOfflineCommitsOverWisp();
}

/** one commit's row, made once and updated in place after */
function commitRow(commit) {
	const link = element('a', 'commit');
	setObfLink(link, commit.url); // opens in the proxy (proxyLink)
	const wispAv =
		commit.avatarUrl ||
		(OFFLINE && commit.author && /^[\w-]+$/.test(commit.author)
			? `${GH_WEB_BASE}${encodeURIComponent(commit.author)}.png?size=48`
			: null);
	if (wispAv) {
		const placeholder = element('span', 'commitAvatar');
		link.append(placeholder);
		applyWispAvatar(placeholder, wispAv, commit.avatar || null);
	} else if (commit.avatar) {
		const avatar = element('img', 'commitAvatar');
		avatar.alt = '';
		avatar.width = 24;
		avatar.height = 24;
		avatar.src = commit.avatar;
		link.append(avatar);
	} else link.append(element('span', 'commitAvatar'));
	const body = element('div', 'commitBody');
	const message = element('div', 'commitMsg', commit.message);
	message.title = commit.message;
	const meta = element('div', 'commitMeta');
	meta.append(`${commit.author}, `);
	if (commit.date) {
		const when = element('time', null, ago(commit.date));
		when.dateTime = commit.date;
		when.title = new Date(commit.date).toLocaleString();
		meta.append(when);
	}
	body.append(message, meta);
	link.append(body, element('code', 'commitSha', commit.sha));
	const item = element('li');
	item.dataset.sha = commit.sha;
	item.append(link);
	return item;
}
/** a commit GitHub has and this server's checkout does not yet (the
 * server says only where it has a checkout to tell): a hollow dot */
function markDeployed(item, commit) {
	const pending = commit.deployed === false;
	item.classList.toggle('pending', pending);
	const link = item.firstChild;
	if (pending) link.title = 'Pushed, not deployed yet';
	else link.removeAttribute('title');
}
/**
 * An answer of /api/commits as the server sent it: the protected site's
 * comes as `{ k, v }`, its JSON XORed with the key `k`, both in base64
 * (demo/server.js); any other is the answer itself
 */
function commitsData(data) {
	if (typeof data?.v !== 'string' || typeof data.k !== 'string') return data;
	const key = Uint8Array.from(atob(data.k), (c) => c.charCodeAt(0));
	const bytes = Uint8Array.from(
		atob(data.v),
		(c, at) => c.charCodeAt(0) ^ key[at % key.length],
	);
	return JSON.parse(new TextDecoder().decode(bytes));
}
/** the repository's links (the commits' heading and Fork us on GitHub) as `data` names it */
function repoLinks(data) {
	if (
		typeof data?.url !== 'string' ||
		!/^https:\/\/github\.com\//.test(data.url)
	)
		return;
	const repoLink = $('commitsRepo');
	if (typeof data.repo === 'string' && repoLink.textContent !== data.repo)
		repoLink.textContent = data.repo;
	setObfLink(repoLink, data.url);
	for (const fork of document.querySelectorAll('.gitFork')) {
		const link = fork.closest('a');
		if (link) setObfLink(link, data.url);
	}
}
/** the list as `data` has it, newest first: rows already shown stay the
 * same elements (their avatar loaded, their hover kept), new ones go in
 * where they belong (a push: at the top), and the room is fitted again in
 * the same task, so no frame shows the list unfitted */
function renderCommits(data) {
	const list = $('commitList');
	repoLinks(data);
	const knownAuthorAvatars = new Map();
	for (const commit of data.commits) {
		if (
			commit.author &&
			commit.avatar &&
			!knownAuthorAvatars.has(commit.author)
		) {
			knownAuthorAvatars.set(commit.author, commit.avatar);
		}
	}
	for (const el of list.children) {
		const img = el.querySelector('img.commitAvatar');
		const meta = el.querySelector('.commitMeta');
		if (img && img.src && meta) {
			const name = meta.firstChild?.nodeValue?.replace(/,\s*$/, '')?.trim();
			if (name && !knownAuthorAvatars.has(name)) {
				knownAuthorAvatars.set(name, img.getAttribute('src') || img.src);
			}
		}
	}
	const shown = new Map(
		[...list.children].map((item) => [item.dataset.sha, item]),
	);
	const live = list.children.length > 0;
	if (!live) {
		const fragment = document.createDocumentFragment();
		for (const commit of data.commits) {
			const rowData =
				!commit.avatar && knownAuthorAvatars.has(commit.author)
					? { ...commit, avatar: knownAuthorAvatars.get(commit.author) }
					: commit;
			const item = commitRow(rowData);
			markDeployed(item, commit);
			fragment.append(item);
		}
		list.append(fragment);
	} else {
		data.commits.forEach((commit, index) => {
			let item = shown.get(commit.sha);
			shown.delete(commit.sha);
			const fallbackAvatar =
				commit.avatar || knownAuthorAvatars.get(commit.author) || null;
			if (!item) {
				const rowData =
					!commit.avatar && fallbackAvatar
						? { ...commit, avatar: fallbackAvatar }
						: commit;
				item = commitRow(rowData);
				item.classList.add('arrived');
				item.addEventListener(
					'animationend',
					() => item.classList.remove('arrived'),
					{ once: true },
				);
			} else if (commit.avatarUrl || fallbackAvatar) {
				const placeholder = item.querySelector('span.commitAvatar');
				if (placeholder) {
					if (commit.avatarUrl)
						applyWispAvatar(placeholder, commit.avatarUrl, fallbackAvatar);
					else if (fallbackAvatar) {
						const img = element('img', 'commitAvatar');
						img.alt = '';
						img.width = 24;
						img.height = 24;
						img.src = fallbackAvatar;
						placeholder.replaceWith(img);
					}
				}
			}
			markDeployed(item, commit);
			if (list.children[index] !== item)
				list.insertBefore(item, list.children[index] ?? null);
		});
		for (const item of shown.values()) item.remove();
	}
	$('commitsNote').textContent = data.commits.length ? '' : 'No commits yet';
	fitCommits();
	tickCommitTimes();
}
async function showCommits() {
	try {
		const rev = CFG.build?.commit
			? `?v=${encodeURIComponent(String(CFG.build.commit).slice(0, 12))}`
			: '';
		const response = await fetch(`/api/commits${rev}`, { cache: 'no-cache' });
		const data = commitsData(await response.json());
		if (!response.ok) {
			repoLinks(data);
			throw new Error(data.error || `status ${response.status}`);
		}
		renderCommits(data);
		// a server that pushes changes says where (demo/server.js); a host
		// that answers /api/commits itself (offline.html, SystemYA) does
		// not, and its list stays as it came
		if (data.live?.stream) followCommits(data.live);
	} catch (error) {
		$('commitsNote').textContent =
			`GitHub did not answer (${error.message}). The repository is linked above.`;
	}
}
// Live commits: the server's one poller asks GitHub and pushes each change
// over Server-Sent Events, so a push shows on every open page within about
// a minute and no page asks GitHub itself. The stream is open only while the
// page is visible (a hidden tab holds no connection: on HTTP/1.1 a browser
// has six per origin for all its tabs), and shown again it reconnects and
// gets the list at once. A stream that fails is tried again later, waiting
// longer each time, and until it is back the page asks /api/commits at the
// poller's interval.
const COMMITS_RETRY = [2000, 60000 * 5];
const commitsLive = {
	config: null,
	source: null,
	retry: COMMITS_RETRY[0],
	retryTimer: 0,
	pollTimer: 0,
};
function followCommits(config) {
	commitsLive.config = config;
	document.removeEventListener('visibilitychange', commitsVisibility);
	document.addEventListener('visibilitychange', commitsVisibility);
	commitsVisibility();
}
function commitsVisibility() {
	if (document.hidden) stopCommitsLive();
	else if (!commitsLive.source && !commitsLive.retryTimer) openCommitsStream();
}
function stopCommitsLive() {
	commitsLive.source?.close();
	commitsLive.source = null;
	clearTimeout(commitsLive.retryTimer);
	clearTimeout(commitsLive.pollTimer);
	commitsLive.retryTimer = commitsLive.pollTimer = 0;
}
function openCommitsStream() {
	commitsLive.retryTimer = 0;
	const source = new EventSource(commitsLive.config.stream);
	commitsLive.source = source;
	source.addEventListener('commits', (event) => {
		if (commitsLive.source !== source) return;
		commitsLive.retry = COMMITS_RETRY[0];
		clearTimeout(commitsLive.pollTimer);
		commitsLive.pollTimer = 0;
		try {
			renderCommits(commitsData(JSON.parse(event.data)));
		} catch {
			// a bad event leaves the list as it was
		}
	});
	source.addEventListener('error', () => {
		if (commitsLive.source !== source) return;
		// the browser's own reconnect has no backoff of its own: ours
		source.close();
		commitsLive.source = null;
		if (document.hidden) return;
		commitsLive.retryTimer = setTimeout(
			openCommitsStream,
			commitsLive.retry * (0.75 + Math.random() / 2),
		);
		commitsLive.retry = Math.min(commitsLive.retry * 2, COMMITS_RETRY[1]);
		if (!commitsLive.pollTimer) pollCommits();
	});
}
/** while the stream is down: /api/commits at the poller's interval */
function pollCommits() {
	commitsLive.pollTimer = setTimeout(async () => {
		try {
			const response = await fetch('/api/commits', { cache: 'no-cache' });
			if (response.ok && !commitsLive.source?.readyState)
				renderCommits(commitsData(await response.json()));
		} catch {
			// the server is away: the list stays, and the next poll tries again
		}
		if (commitsLive.pollTimer && !document.hidden) pollCommits();
	}, commitsLive.config.interval || 60000);
}
// asked once; a page opened from the fragment asks after its tab (or when
// home shows first), so they never come before it
let commitsAsked = false;
function askCommits() {
	if (commitsAsked) return;
	commitsAsked = true;
	showCommits();
}
if (!document.documentElement.classList.contains('opening')) askCommits();
// as many commits as the room holds, whole rows only: the rest are hidden
// (and shown again when the window grows), so the list never scrolls
function fitCommits() {
	const list = $('commitList');
	const items = [...list.children];
	if (!items.length) return;
	for (const item of items) item.classList.remove('hidden', 'last');
	const room = list.clientHeight;
	if (!room) return; // the home page is not showing: fitted when it is
	// All commit rows share a uniform single-line height; read once instead of per row
	const rowHeight = items[0].offsetHeight;
	const fitCount = rowHeight > 0 ? Math.floor(room / rowHeight) : 0;
	const lastIndex = Math.min(fitCount, items.length) - 1;
	for (let i = 0; i < items.length; i++) {
		if (i > lastIndex) items[i].classList.add('hidden');
	}
	if (lastIndex >= 0) items[lastIndex].classList.add('last');
	list.closest('.commits').classList.toggle('none', lastIndex < 0);
}
let fitCommitsRaf = 0;
function scheduleFitCommits() {
	if (fitCommitsRaf) return;
	fitCommitsRaf = requestAnimationFrame(() => {
		fitCommitsRaf = 0;
		fitCommits();
	});
}
// Re-fit on any change to the room. Observe the .commits box, not the list:
// it is anchored to the viewport (top/bottom), so it grows and shrinks with
// the window and comes back from nothing when the home page returns. The list
// itself cannot be observed for growth, because trimmed rows are display:none,
// so a fitted list keeps its short box when the window grows and never fires.
new ResizeObserver(scheduleFitCommits).observe(
	$('commitList').closest('.commits'),
);

// ---- request viewer ---------------------------------------------------------
// The controller reports every proxied request (onRequest). Closed, the viewer
// costs one ring buffer push per request: rows are only built while the panel
// is up, and dropped when it goes down. It shows the active tab's requests,
// newest first, and slides up from above the navigation bar like the switcher.

const REQUEST_LOG_SIZE = 300;
const requestsPanel = $('requests');
const requestsList = $('requestsList');
const requestsTitle = $('requestsTitle');
const requestsCount = $('requestsCount');
const requestsEmpty = $('requestsEmpty');

/** @type {Map<Frame, { entries: object[], total: number, cached: number, failed: number }>} */
const requestLogs = new Map();
let requestsTab = null; // the tab whose rows are on screen
let pendingRequests = []; // reports that arrived while open, rendered next frame
let requestsFlush = 0;

const requestsOpen = () => requestsPanel.classList.contains('open');

function recordRequest(info) {
	// a document the proxy failed to produce (the error page) never reports a
	// client id, so its report carries no frame: it belongs to the tab that
	// asked for that URL. Anything else without a frame has nothing to go to.
	if (!info.frame && info.kind) {
		const tab = tabs.find((t) => t.url === info.url);
		if (tab) info = { ...info, frame: tab.frame };
	}
	if (!info.frame) return;
	let log = requestLogs.get(info.frame);
	if (!log) {
		log = { entries: [], total: 0, cached: 0, failed: 0 };
		requestLogs.set(info.frame, log);
	}
	log.entries.push(info);
	if (log.entries.length > REQUEST_LOG_SIZE) log.entries.shift();
	log.total++;
	if (info.cached) log.cached++;
	if (info.status === 0) log.failed++;
	// the content blocker stopped or redirected this request (the only reports
	// whose error names it): count it for this frame's shields badge
	if (info.error && info.error.includes('content blocker')) {
		blockedCounts.set(info.frame, (blockedCounts.get(info.frame) || 0) + 1);
		if (activeTab && activeTab.frame === info.frame) scheduleShieldsBadge();
	}
	if (!requestsOpen() || !activeTab || activeTab.frame !== info.frame) return;
	// bursts (a page fanning out its assets) become one DOM update per frame
	pendingRequests.push(info);
	if (!requestsFlush) requestsFlush = requestAnimationFrame(flushRequests);
}

function formatBytes(bytes) {
	if (bytes === null || bytes === undefined) return '';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function requestRow(info) {
	const row = document.createElement('div');
	row.className = info.status === 0 ? 'req failed' : 'req';
	const cell = (className, text) => {
		const span = document.createElement('span');
		span.className = className;
		span.textContent = text;
		row.append(span);
		return span;
	};
	cell('method', info.method);
	cell(`status s${Math.floor(info.status / 100)}`, String(info.status));
	const url = cell('url', '');
	url.title = info.url;
	let parsed = null;
	try {
		parsed = new URL(info.url);
	} catch {}
	if (parsed) {
		const host = document.createElement('b');
		host.className = 'host';
		host.textContent = parsed.host;
		// the path is two spans: the head gives way (text-overflow) and the
		// tail keeps its last characters, so the ellipsis lands in the middle
		const path = document.createElement('span');
		path.className = 'path';
		const rest = parsed.pathname + parsed.search;
		const cut = Math.max(0, rest.length - 18);
		const head = document.createElement('span');
		head.className = 'pathHead';
		head.textContent = rest.slice(0, cut);
		const tail = document.createElement('span');
		tail.className = 'pathTail';
		tail.textContent = rest.slice(cut);
		path.append(head, tail);
		url.append(host, path);
	} else url.textContent = info.url;
	if (info.error) {
		const error = document.createElement('span');
		error.className = 'error';
		error.textContent = info.kind ? `${info.kind}: ${info.error}` : info.error;
		url.append(error);
	}
	cell('dest', info.destination || 'fetch');
	cell('ms', `${Math.round(info.ms)} ms`);
	cell('size', formatBytes(info.bytes));
	cell('tag', info.cached ? 'cached' : info.revalidated ? '304' : '');
	return row;
}

function renderRequestCounts(log) {
	const total = log ? log.total : 0;
	requestsCount.textContent = `${total} request${total === 1 ? '' : 's'} ${
		log ? log.cached : 0
	} cached ${log ? log.failed : 0} failed`;
	requestsEmpty.classList.toggle('hidden', !!log && log.entries.length > 0);
}

function renderRequests() {
	const tab = activeTab;
	requestsTab = tab;
	pendingRequests = [];
	requestsTitle.textContent = tab ? tabTitle(tab) : 'No tab';
	requestsList.textContent = '';
	const log = tab ? requestLogs.get(tab.frame) : null;
	if (log) {
		const fragment = document.createDocumentFragment();
		for (let i = log.entries.length - 1; i >= 0; i--)
			fragment.append(requestRow(log.entries[i]));
		requestsList.append(fragment);
	}
	requestsList.scrollTop = 0;
	renderRequestCounts(log);
}

function flushRequests() {
	requestsFlush = 0;
	if (!requestsOpen()) return;
	// the active tab changed under the panel (a page opened a tab): start over
	if (requestsTab !== activeTab) return renderRequests();
	const infos = pendingRequests;
	pendingRequests = [];
	if (infos.length) {
		const fragment = document.createDocumentFragment();
		for (let i = infos.length - 1; i >= 0; i--)
			fragment.append(requestRow(infos[i]));
		const scrolled = requestsList.scrollTop > 0;
		const height = requestsList.scrollHeight;
		requestsList.prepend(fragment);
		// the reader has scrolled down: keep what they are looking at in place
		if (scrolled) requestsList.scrollTop += requestsList.scrollHeight - height;
		while (requestsList.childElementCount > REQUEST_LOG_SIZE)
			requestsList.lastElementChild.remove();
	}
	requestsTitle.textContent = requestsTab ? tabTitle(requestsTab) : 'No tab';
	renderRequestCounts(requestsTab ? requestLogs.get(requestsTab.frame) : null);
}

function showRequests() {
	renderRequests();
	requestsPanel.classList.add('open');
	requestsPanel.setAttribute('aria-hidden', 'false');
}

function hideRequests() {
	if (!requestsOpen()) return;
	requestsPanel.classList.remove('open');
	requestsPanel.setAttribute('aria-hidden', 'true');
	requestsTab = null;
	pendingRequests = [];
	// the rows go once the panel has slid away; nothing is kept up to date
	// while it is closed
	setTimeout(() => {
		if (!requestsOpen()) requestsList.textContent = '';
	}, 300);
}

const toggleRequests = () => (requestsOpen() ? hideRequests() : showRequests());

$('requestsClear').addEventListener('click', () => {
	if (requestsTab) requestLogs.delete(requestsTab.frame);
	pendingRequests = [];
	requestsList.textContent = '';
	renderRequestCounts(null);
});

// nothing in the panel is selectable but the URLs; a click on one copies it
requestsList.addEventListener('click', (event) => {
	const url = event.target.closest('.url');
	if (!url || getSelection().toString()) return; // a drag-select, not a click
	const flash = () => {
		url.classList.add('copied');
		setTimeout(() => url.classList.remove('copied'), 900);
	};
	if (navigator.clipboard) {
		navigator.clipboard.writeText(url.title).then(flash, () => {});
		return;
	}
	// http://192.168.x.x: no clipboard API outside a secure context
	const range = document.createRange();
	range.selectNodeContents(url);
	getSelection().removeAllRanges();
	getSelection().addRange(range);
	if (document.execCommand('copy')) flash();
	getSelection().removeAllRanges();
});

// A long press on Recents (500 ms) toggles the viewer. Clicks are handled in
// the capture phase at the document, ahead of the buttons' own handlers: the
// release after a long press is not a Recents click, Back closes the panel
// instead of stepping, and Home or a short Recents press take it down on
// their way to what they do.
{
	const recentsButton = $('recents');
	let timer = 0;
	let longPressed = false;
	recentsButton.addEventListener('pointerdown', (event) => {
		if (event.button !== 0) return;
		longPressed = false;
		clearTimeout(timer);
		timer = setTimeout(() => {
			longPressed = true;
			toggleRequests();
		}, 500);
	});
	const cancel = () => clearTimeout(timer);
	for (const type of ['pointerup', 'pointerleave', 'pointercancel'])
		recentsButton.addEventListener(type, cancel);
	// a touch long press would open the context menu
	recentsButton.addEventListener('contextmenu', (event) =>
		event.preventDefault(),
	);
	document.addEventListener(
		'click',
		(event) => {
			const button = event.target.closest('.navbar .navbtn');
			if (!button) return;
			if (button === recentsButton && longPressed) {
				longPressed = false;
				event.stopImmediatePropagation();
				return;
			}
			if (!requestsOpen()) return;
			hideRequests();
			if (button.id === 'back') event.stopImmediatePropagation();
		},
		true,
	);
}

// Ctrl+Shift+X toggles the viewer (key events inside a proxied frame never
// reach this window; Ctrl+Shift+R was the browser's hard reload); Escape
// closes it before anything else sees the key
addEventListener(
	'keydown',
	(event) => {
		if (
			event.ctrlKey &&
			event.shiftKey &&
			!event.altKey &&
			event.code === 'KeyX'
		) {
			event.preventDefault();
			toggleRequests();
		} else if (event.key === 'Escape' && requestsOpen()) {
			hideRequests();
			event.stopImmediatePropagation();
		}
	},
	true,
);

// ---- bookmarks --------------------------------------------------------------
// Kept in localStorage beside the demo's other choices, one list for every
// window of the demo (the storage event brings another window's changes):
// the real URL (what the address bar shows, never a route), the title, the
// page's description where it gave one and the icon as a small PNG data URL,
// newest first, one per URL. The stars in the address bar and on the cards
// and the sidebar all draw from it.

const BOOKMARKS_KEY = 'stomp-demo:bookmarks';
// The defaults' icons and tile colours are curated, as Fracital's quick
// links are: Fracital's and Krunker's are copies of Fracital's
// public/icon.svg and krunker.png (Apache-2.0, the same owner), estrogen's
// estrogen.png is estro.help's own PWA icon (its manifest's
// /icons/icon-192.png, the @sysce/estrogen site of the same owner, fetched
// 2026-11-20 and stored at 64 px as the others), Flying Gorilla's
// flyinggorilla.png is its page's own icon (TemplateData/icons/icon-192.png,
// fetched 2026-11-21 and stored at 64 px), vibeOS (which declares
// none) has the Tango computer from vibeOS's own icon set (at 32 px, the
// largest it serves), and globe.png, the Tango web
// browser from the same set, stands in for a page whose icon could not be
// had. The quick links follow them, at the URLs their tiles open, in their
// tiles' colours, then the Chrome Web Store, which the Extensions page
// installs from, then N SVG, which vibeOS's app menu opens as Nsvg. Their
// titles, descriptions and icons are what their pages gave (2026-11;
// reddit.png, google.png, discord.png and chromewebstore.png are the icons
// the pages declared, at 64 px). N SVG's page declares no icon, so nsvg.png
// is the one vibeOS gives it, Tango's svg mimetype (public domain), at
// 32 px as vibeOS's tango/mimetypes/32/svg.png. Reddit answers with its bot
// wall, so its name only; Google's, Fracital's, vibeOS's and N SVG's pages
// declare no description.
const DEFAULT_BOOKMARKS = [
	{
		title: 'Fracital',
		url: 'https://fracit.al/',
		icon: '/pm/icons/fracital.svg',
		color: '#fb74fe',
	},
	{
		title: 'vibeOS',
		url: 'https://vibeos.fracit.al/',
		icon: '/pm/icons/vibeos.png',
		color: '#3465a4',
	},
	{
		title: 'estrogen',
		url: 'https://estro.help/',
		description:
			'Estrogen transforms your JavaScript to be more fun for internet crawlers. Running @sysce/estrogen in WASM.',
		icon: '/pm/icons/estrogen.png',
		// black, its manifest's theme and background colour, the ground its
		// icon is drawn for: the orange syringe stands out on it. The #33b5e5
		// accent is the brand's colour on that black, not a ground of its own
		color: '#000',
	},
	{
		title: 'Krunk',
		url: 'https://krunk.io/',
		description:
			'Play Krunker Box Office: the Krunker FPS rebuilt as a native engine. Free fast-paced multiplayer in your browser or as a desktop client. No download required.',
		icon: '/pm/icons/krunker.png',
		color: '#ffd95c',
	},
	{
		title: 'Flying Gorilla',
		url: 'https://pages.eli.gift/fg/',
		description: 'Flying Gorilla - swing, fling and glide as far as you can.',
		icon: '/pm/icons/flyinggorilla.png',
		// its page's theme colour
		color: '#1B7F3B',
	},
	{
		title: 'Roblox',
		url: 'https://roblox.fracit.al/',
		description:
			'Play the Fracital Roblox portal in your browser with native Luau and a 51,495-game archive.',
		icon: '/pm/icons/globe.png',
		color: '#232527',
	},
	{
		title: 'Reddit',
		url: 'https://www.reddit.com/',
		icon: '/pm/icons/reddit.png',
		color: '#d2612a',
	},
	{
		title: 'Google',
		url: 'https://www.google.com/',
		icon: '/pm/icons/google.png',
		// its many-coloured G on white, as Fracital's link cards draw it: on
		// the tile's green its own green would be lost
		color: '#ffffff',
	},
	{
		title: 'YouTube',
		url: 'https://www.youtube.com/',
		description:
			'Enjoy the videos and music you love, upload original content, and share it all with friends, family, and the world on YouTube.',
		icon: '/pm/icons/youtube.svg',
		color: '#ff0000',
	},
	{
		title: 'Discord',
		url: 'https://discord.com/login',
		description:
			'Discord is great for playing games and chilling with friends, or even building a worldwide community. Customize your own space to talk, play, and hang out.',
		icon: '/pm/icons/discord.png',
		color: '#2a4cd2',
	},
	{
		title: 'Chrome Web Store',
		url: 'https://chromewebstore.google.com/',
		description:
			'Add new features to your browser and personalize your browsing experience.',
		icon: '/pm/icons/chromewebstore.png',
		// it declares no theme colour: the blue of its own Chrome mark, on
		// which its white bag reads (on white only the bag's grey band shows)
		color: '#4989f4',
	},
	{
		title: 'N SVG',
		url: 'https://cojmar.github.io/nsvg/',
		icon: '/pm/icons/nsvg.png',
		// it declares no theme colour: Tango's dark green, from the icon's own
		// palette, on which its white page reads (on white it would not)
		color: '#4e9a06',
	},
];
const GLOBE_ICON = '/pm/icons/globe.png';
// A default's earlier fields, by URL. A profile seeded before the change
// keeps them, and the sidebar edits no bookmark, so a field still at its old
// value is the default's untouched one and takes the new value; a field that
// differs (a bookmark the user made of the page has the page's own title and
// icon) is kept. Estro became estrogen (2026-11).
const FORMER_DEFAULTS = new Map([
	[
		'https://estro.help/',
		{
			title: 'Estro',
			description: 'Estro: three coding models, one key.',
			icon: '/pm/icons/estro.svg',
			color: '#9a5ae7',
		},
	],
]);
// a site whose own icon reads poorly on a tile has a curated one, by host,
// whatever icon its bookmark kept: YouTube's white logo on its red, as
// Fracital's link cards draw it
const SITE_ICONS = new Map([
	['youtube.com', { icon: '/pm/icons/youtube.svg', color: '#ff0000' }],
]);
// icons drawn as a whole tile (their own rounded square, art to the edges)
// fill the tile instead of sitting in its middle
function isFullTileIcon(src) {
	return (
		src === '/pm/icons/krunker.png' || src === '/pm/icons/flyinggorilla.png'
	);
}
const bookmarksPanel = $('bookmarks');
const bookmarksList = $('bookmarksList');
const bookmarksTab = $('bookmarksTab');

/** a page's description as a bookmark keeps it: one line, at most 300 characters */
const cleanDescription = (text) =>
	String(text).replace(/\s+/g, ' ').trim().slice(0, 300);

function loadBookmarks() {
	let list = [];
	try {
		list = JSON.parse(UI_STORAGE.getItem(BOOKMARKS_KEY) || '[]');
	} catch {}
	if (!Array.isArray(list)) return [];
	const seen = new Set();
	const kept = [];
	for (const stored of list) {
		if (typeof stored?.url !== 'string' || seen.has(stored.url)) continue;
		seen.add(stored.url);
		// a default seeded before it had its curated icon gets it now, and
		// one seeded before it changed takes the new fields it left untouched
		const curated = DEFAULT_BOOKMARKS.find((other) => other.url === stored.url);
		const former = FORMER_DEFAULTS.get(stored.url);
		const entry = { ...stored };
		if (former && curated)
			for (const [field, value] of Object.entries(former))
				if (entry[field] === value) entry[field] = curated[field];
		const icon =
			typeof entry.icon === 'string' &&
			(entry.icon.startsWith('data:image/') ||
				/^\/pm\/icons\/[\w.-]+$/.test(entry.icon))
				? entry.icon
				: curated?.icon || null;
		const color =
			typeof entry.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(entry.color)
				? entry.color
				: curated?.color || null;
		const description =
			(typeof entry.description === 'string' &&
				cleanDescription(entry.description)) ||
			curated?.description ||
			null;
		kept.push({
			url: entry.url,
			title: typeof entry.title === 'string' ? entry.title : '',
			...(description && { description }),
			icon,
			...(color && { color }),
		});
	}
	return kept;
}

let bookmarks = loadBookmarks();

function saveBookmarks() {
	safeStorageSet(UI_STORAGE, BOOKMARKS_KEY, JSON.stringify(bookmarks));
	renderBookmarks();
}

addEventListener('storage', (event) => {
	if (event.key !== BOOKMARKS_KEY && event.key !== null) return;
	bookmarks = loadBookmarks();
	renderBookmarks();
	fillIcons();
});

/** the URL the address bar shows for a tab, when it is a page to bookmark */
function pageUrl(tab) {
	const url = tab ? normalizeUrl(shownUrl(tab)) : '';
	return /^https?:\/\//i.test(url) ? url : null;
}

/** a routed URL (one the frame's location could show) as the real one */
async function realUrl(url) {
	const scopes = [location.origin, PROXY_ORIGIN]
		.filter(Boolean)
		.map((origin) => `${origin}${DIRECTORY}`);
	if (!scopes.some((scope) => url.startsWith(scope))) return url;
	return (await controller.unroute(url).catch(() => null)) || null;
}

const bookmarkOf = (url) =>
	url ? bookmarks.find((entry) => entry.url === url) || null : null;

function syncStar(button, tab) {
	if (!button) return;
	const url = pageUrl(tab);
	const on = !!bookmarkOf(url);
	button.disabled = !url;
	button.setAttribute('aria-pressed', String(on));
	button.title = on ? 'Remove this bookmark' : 'Bookmark this page';
}

function syncStars() {
	syncStar($('toolStar'), activeTab);
	for (const [tab, label] of labelFor) {
		// the opening card shows the live bar's state, which is this tab's
		if (!label.classList.contains('expanding'))
			syncStar(label.querySelector('.starbtn'), tab);
		else mirrorLiveBar(label);
	}
}

async function toggleBookmark(tab) {
	const shown = pageUrl(tab);
	const url = shown && (await realUrl(shown));
	if (!url) return;
	const at = bookmarks.findIndex((entry) => entry.url === url);
	if (at !== -1) {
		bookmarks.splice(at, 1);
		saveBookmarks();
		return;
	}
	// still on its way: the title is the page it leaves, so none yet
	const title = tab.goingTo ? shown : tabTitle(tab);
	bookmarks.unshift({ url, title: title === shown ? '' : title, icon: null });
	saveBookmarks();
	describing.add(url);
	fillDescriptions();
	fillIcons();
}

// Every bookmark without an icon gets one as soon as some tab's page can ask:
// the icon its page declared where a tab shows it (whatever its query or
// fragment became since: a soft navigation), else the site's /favicon.ico,
// as a browser tries.
// It runs when a bookmark is made, when a page hands over its port or
// reports (a soft navigation too), when another window changes the list,
// and on load, so a bookmark kept without an icon fills itself in. A
// candidate the page answered without a picture is not asked again this
// visit; one that went unanswered (the page went away) is.
const iconMisses = new Map(); // bookmark URL -> icon URLs with no picture
let iconsRunning = false;
let iconsAgain = false;

const originOf = (url) => {
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
};
/** the page a URL names, without its query and fragment */
const pageOf = (url) => {
	try {
		const parsed = new URL(url);
		return parsed.origin + parsed.pathname;
	} catch {
		return null;
	}
};

async function fillIcons() {
	if (iconsRunning) {
		iconsAgain = true;
		return;
	}
	iconsRunning = true;
	try {
		do {
			iconsAgain = false;
			for (const entry of bookmarks.filter((other) => !other.icon)) {
				const origin = originOf(entry.url);
				if (!origin) continue;
				const misses = iconMisses.get(entry.url) || new Set();
				iconMisses.set(entry.url, misses);
				const sameSite = tabs.filter(
					(tab) => originOf(pageUrl(tab)) === origin,
				);
				const showing = sameSite.filter(
					(tab) => pageOf(pageUrl(tab)) === pageOf(entry.url),
				);
				const candidates = [
					...new Set([
						...showing.map((tab) => tab.icon).filter(Boolean),
						`${origin}/favicon.ico`,
					]),
				].filter((url) => !misses.has(url));
				for (const url of candidates) {
					// ask through the bookmarked page itself, else its site's,
					// where one is open
					const via =
						showing.find((tab) => tab.iconPort) ||
						sameSite.find((tab) => tab.iconPort) ||
						(activeTab?.iconPort ? activeTab : null) ||
						tabs.find((tab) => tab.iconPort);
					if (!via) return; // a port arriving runs this again
					const icon = await fetchIcon(via, url);
					if (icon === undefined) break; // unanswered: next time
					if (!icon) {
						misses.add(url);
						continue;
					}
					// the list may have changed meanwhile, here or in another window
					bookmarks = loadBookmarks();
					const kept = bookmarkOf(entry.url);
					if (kept && !kept.icon) {
						kept.icon = icon;
						saveBookmarks();
					}
					break;
				}
			}
		} while (iconsAgain);
	} finally {
		iconsRunning = false;
	}
}

let iconRequest = 0;
/** what a tab's page answers over its port, undefined when it does not */
function askPage(tab, message) {
	const port = tab.iconPort;
	const id = ++iconRequest;
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(undefined), 8000);
		port.addEventListener('message', function answer(event) {
			if (event.data?.id !== id) return;
			port.removeEventListener('message', answer);
			clearTimeout(timer);
			resolve(event.data);
		});
		port.start();
		port.postMessage({ ...message, id });
	});
}

// A bookmark the user makes keeps its page's description where the page
// gives one: the page its tab shows is asked once it is there (a bookmark
// made while it is on its way waits for it), over the port the icons come
// through. A kept bookmark is never asked again.
const describing = new Set(); // bookmark URLs whose page is still to ask
let describeRunning = false;
let describeAgain = false;

async function fillDescriptions() {
	if (describeRunning) {
		describeAgain = true;
		return;
	}
	describeRunning = true;
	try {
		do {
			describeAgain = false;
			for (const url of [...describing]) {
				if (!bookmarkOf(url)) {
					describing.delete(url); // removed meanwhile
					continue;
				}
				const tab = tabs.find(
					(other) =>
						other.iconPort &&
						!other.goingTo &&
						pageOf(pageUrl(other)) === pageOf(url),
				);
				if (!tab) continue; // its page arriving runs this again
				const reply = await askPage(tab, { describe: true });
				if (reply === undefined) continue; // unanswered: next time
				describing.delete(url);
				const description =
					typeof reply.description === 'string' &&
					cleanDescription(reply.description);
				if (!description) continue;
				// the list may have changed meanwhile, here or in another window
				bookmarks = loadBookmarks();
				const kept = bookmarkOf(url);
				if (kept && !kept.description) {
					kept.description = description;
					saveBookmarks();
				}
			}
		} while (describeAgain);
	} finally {
		describeRunning = false;
	}
}

/**
 * The icon at `url` through the tab's page, as a 64 px PNG data URL; null
 * when the page answered without a picture, undefined when it did not answer
 */
async function fetchIcon(tab, url) {
	const reply = await askPage(tab, { url });
	if (!reply) return undefined;
	const picture = reply.picture;
	if (!(picture instanceof ImageBitmap)) return null;
	try {
		const size = 64;
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = size;
		const scale = Math.min(size / picture.width, size / picture.height);
		const width = picture.width * scale;
		const height = picture.height * scale;
		const context = canvas.getContext('2d');
		context.drawImage(
			picture,
			(size - width) / 2,
			(size - height) / 2,
			width,
			height,
		);
		// nothing drawn (an SVG sprite sheet): no icon, the globe stands in
		const { data } = context.getImageData(0, 0, size, size);
		if (!data.some((value, i) => i % 4 === 3 && value)) return null;
		return canvas.toDataURL('image/png');
	} catch {
		return null;
	} finally {
		picture.close();
	}
}

const bookmarksOpen = () => bookmarksPanel.classList.contains('open');

function bookmarkRow(entry) {
	const row = element('li', 'bookmark');
	const open = element('button', 'bookmarkOpen');
	open.type = 'button';
	open.title = entry.url;
	let host = '';
	try {
		host = new URL(entry.url).hostname.replace(/^www\./, '');
	} catch {}
	// the icon on a rounded tile, in the site's colour where it has one (as
	// Fracital's link cards), else white, which most icons are drawn for
	const site = SITE_ICONS.get(host.replace(/^m\./, ''));
	const src = site?.icon || entry.icon;
	const color = site?.color || entry.color;
	const tile = element('span', 'bookmarkTile');
	if (color) tile.style.setProperty('--tile', color);
	const icon = element('img', 'bookmarkIcon');
	icon.alt = '';
	icon.width = 22;
	icon.height = 22;
	icon.src = src || GLOBE_ICON;
	if (!src) icon.classList.add('globe');
	if (isFullTileIcon(src)) icon.classList.add('full');
	tile.append(icon);
	open.append(tile);
	const text = element('span', 'bookmarkText');
	text.append(
		element('span', 'bookmarkTitle', entry.title || host || entry.url),
	);
	// the page's description, muted, on a line of its own (whole on hover)
	if (entry.description) {
		const description = element(
			'span',
			'bookmarkDescription',
			entry.description,
		);
		description.title = entry.description;
		text.append(description);
	}
	text.append(element('span', 'bookmarkUrl', entry.url));
	open.append(text);
	// a click opens it in the current tab; Ctrl, Cmd or the middle button in
	// a new one, as a browser's links do
	const go = (newTab) => {
		closeBookmarks(false, { instant: true });
		navigate(entry.url, { newTab });
	};
	open.addEventListener('click', (event) => {
		if (dragEnded) return; // the release of a drag, not a click
		go(event.ctrlKey || event.metaKey || event.shiftKey);
	});
	open.addEventListener('mousedown', (event) => {
		if (event.button === 1) event.preventDefault(); // no autoscroll
	});
	open.addEventListener('auxclick', (event) => {
		if (event.button === 1) go(true);
	});
	const remove = element('button', 'bookmarkRemove', '×');
	remove.type = 'button';
	remove.title = 'Remove';
	remove.setAttribute(
		'aria-label',
		`Remove bookmark ${entry.title || host || entry.url}`,
	);
	remove.addEventListener('click', () => {
		const rows = [...bookmarksList.children];
		const next = rows[rows.indexOf(row) + 1] || rows[rows.indexOf(row) - 1];
		bookmarks = bookmarks.filter((other) => other.url !== entry.url);
		saveBookmarks();
		// keep the keyboard in the list: on the next row, else the close button
		const url = next?.querySelector('.bookmarkOpen')?.title;
		const target = [...bookmarksList.querySelectorAll('.bookmarkOpen')].find(
			(button) => button.title === url,
		);
		(target || $('bookmarksClose')).focus();
	});
	row.append(open, remove);
	row.dataset.url = entry.url;
	return row;
}

/** move a bookmark to another place in the list and keep the order */
function moveBookmark(url, to) {
	const from = bookmarks.findIndex((entry) => entry.url === url);
	if (from === -1 || to === from || to < 0 || to >= bookmarks.length) return;
	const [entry] = bookmarks.splice(from, 1);
	bookmarks.splice(to, 0, entry);
	saveBookmarks();
}

// Dragging a row reorders the list: the row lifts and follows the pointer,
// the others slide aside, the order is kept on release. A mouse or pen drag
// starts after a few pixels of movement (a click still opens the bookmark);
// a finger has to rest on the row first (a long press), else it scrolls the
// list as ever. Near the list's top or bottom edge the list scrolls along.
let dragEnded = false;
{
	const START = 5; // px a mouse moves before a press is a drag
	const HOLD = 350; // ms a finger rests before a press is a drag
	const EDGE = 40; // px from the list's edges where it scrolls along
	let press = null; // { pointer, row, x, y, touch, timer }
	let drag = null; // { row, rows, from, to, startY, startScroll, height, y }
	let scrolling = 0;
	let dragPlaceRaf = 0;

	const place = () => {
		const { row, rows, from, startY, startScroll, height } = drag;
		const dy = drag.y - startY + (bookmarksList.scrollTop - startScroll);
		row.style.transform = `translateY(${dy}px) scale(1.02)`;
		// the place whose middle the lifted row's middle has passed
		const middle = drag.tops[from] + dy + height / 2;
		let to = 0;
		for (let i = 0; i < rows.length; i++)
			if (middle > drag.tops[i] + drag.heights[i] / 2) to = i;
		drag.to = to;
		rows.forEach((other, i) => {
			if (other === row) return;
			const shift =
				i > from && i <= to ? -height : i < from && i >= to ? height : 0;
			other.style.transform = shift ? `translateY(${shift}px)` : '';
		});
	};
	const autoscroll = () => {
		scrolling = 0;
		if (!drag) return;
		const box = bookmarksList.getBoundingClientRect();
		const step =
			drag.y < box.top + EDGE
				? -Math.ceil((box.top + EDGE - drag.y) / 4)
				: drag.y > box.bottom - EDGE
					? Math.ceil((drag.y - box.bottom + EDGE) / 4)
					: 0;
		if (!step) return;
		const before = bookmarksList.scrollTop;
		bookmarksList.scrollTop += step;
		if (bookmarksList.scrollTop !== before) place();
		scrolling = requestAnimationFrame(autoscroll);
	};
	const begin = () => {
		const { row } = press;
		const rows = [...bookmarksList.children];
		drag = {
			row,
			rows,
			from: rows.indexOf(row),
			to: rows.indexOf(row),
			tops: rows.map((other) => other.offsetTop),
			heights: rows.map((other) => other.offsetHeight),
			height: row.offsetHeight,
			startY: press.y,
			startScroll: bookmarksList.scrollTop,
			y: press.y,
		};
		bookmarksList.classList.add('sorting');
		row.classList.add('dragging');
		bookmarksList.setPointerCapture(press.pointer);
	};
	const finish = (keep) => {
		clearTimeout(press?.timer);
		press = null;
		cancelAnimationFrame(scrolling);
		scrolling = 0;
		cancelAnimationFrame(dragPlaceRaf);
		dragPlaceRaf = 0;
		if (!drag) return;
		const { row, rows, to } = drag;
		const url = row.dataset.url;
		const moved = keep && to !== drag.from;
		drag = null;
		bookmarksList.classList.remove('sorting');
		row.classList.remove('dragging');
		for (const other of rows) other.style.transform = '';
		// the click that follows the release is not a press on the row
		dragEnded = true;
		setTimeout(() => (dragEnded = false), 0);
		if (moved) {
			moveBookmark(url, to);
			bookmarksList
				.querySelector(`.bookmark[data-url="${CSS.escape(url)}"] .bookmarkOpen`)
				?.focus();
		}
	};

	bookmarksList.addEventListener('pointerdown', (event) => {
		const row = event.target.closest('.bookmark');
		if (!row || event.button !== 0 || event.target.closest('.bookmarkRemove'))
			return;
		finish(false);
		const touch = event.pointerType === 'touch';
		press = {
			pointer: event.pointerId,
			row,
			x: event.clientX,
			y: event.clientY,
			touch,
		};
		if (touch)
			press.timer = setTimeout(() => {
				if (press && !drag) begin();
			}, HOLD);
	});
	bookmarksList.addEventListener('pointermove', (event) => {
		if (!press || event.pointerId !== press.pointer) return;
		if (!drag) {
			const far = Math.hypot(event.clientX - press.x, event.clientY - press.y);
			if (press.touch) {
				if (far > 10) finish(false); // a scroll, not a long press
				return;
			}
			if (far < START) return;
			begin();
		}
		drag.y = event.clientY;
		if (!dragPlaceRaf) {
			dragPlaceRaf = requestAnimationFrame(() => {
				dragPlaceRaf = 0;
				if (drag) place();
			});
		}
		if (!scrolling) scrolling = requestAnimationFrame(autoscroll);
	});
	bookmarksList.addEventListener('pointerup', (event) => {
		if (press && event.pointerId === press.pointer) finish(true);
	});
	bookmarksList.addEventListener('pointercancel', () => finish(false));
	// a finger that has lifted a row moves it, not the list
	bookmarksList.addEventListener(
		'touchmove',
		(event) => {
			if (drag) event.preventDefault();
		},
		{ passive: false },
	);
	// a long press is a drag, not the browser's menu
	bookmarksList.addEventListener('contextmenu', (event) => {
		if (press?.touch || drag) event.preventDefault();
	});
	// Alt+Up and Alt+Down move the focused bookmark
	bookmarksList.addEventListener('keydown', (event) => {
		if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown'))
			return;
		const row = event.target.closest('.bookmark');
		if (!row) return;
		event.preventDefault();
		const at = bookmarks.findIndex((entry) => entry.url === row.dataset.url);
		moveBookmark(row.dataset.url, at + (event.key === 'ArrowUp' ? -1 : 1));
	});
	// a list redrawn under a drag (another window changed it) ends the drag
	new MutationObserver(() => {
		if (drag && !drag.row.isConnected) finish(false);
	}).observe(bookmarksList, { childList: true });
}

function renderBookmarks() {
	syncStars();
	$('bookmarksCount').textContent = String(bookmarks.length);
	$('bookmarksEmpty').classList.toggle('hidden', bookmarks.length > 0);
	// the rows are built while the sidebar is up only
	if (!bookmarksOpen()) return;
	const focused = bookmarksList.contains(document.activeElement)
		? document.activeElement
				.closest('.bookmark')
				?.querySelector('.bookmarkOpen')?.title
		: null;
	const fragment = document.createDocumentFragment();
	for (const entry of bookmarks) fragment.append(bookmarkRow(entry));
	bookmarksList.replaceChildren(fragment);
	if (focused)
		[...bookmarksList.querySelectorAll('.bookmarkOpen')]
			.find((button) => button.title === focused)
			?.focus();
}

// the button that opened the sidebar: the home page's tab or the bar's
// Saved pages, which gets the focus back
let bookmarksOpener = bookmarksTab;

function openBookmarks(opener = bookmarksTab) {
	if (bookmarksOpen()) return;
	bookmarksOpener = opener;
	bookmarksPanel.classList.remove('shut');
	bookmarksPanel.classList.add('open');
	bookmarksPanel.setAttribute('aria-hidden', 'false');
	$('bookmarksScrim').classList.remove('shut');
	$('bookmarksScrim').classList.add('open');
	opener.setAttribute('aria-expanded', 'true');
	// the keyboard stays in the sidebar
	landing.inert = true;
	browser.inert = true;
	renderBookmarks();
	(bookmarksList.querySelector('.bookmarkOpen') || $('bookmarksClose')).focus();
}

/** `instant`: a bookmark is opening, nothing slides or fades over its page */
function closeBookmarks(restoreFocus = true, { instant = false } = {}) {
	if (!bookmarksOpen()) return;
	bookmarksPanel.classList.toggle('shut', instant);
	bookmarksPanel.classList.remove('open');
	bookmarksPanel.setAttribute('aria-hidden', 'true');
	$('bookmarksScrim').classList.toggle('shut', instant);
	$('bookmarksScrim').classList.remove('open');
	bookmarksOpener.setAttribute('aria-expanded', 'false');
	landing.inert = false;
	browser.inert = false;
	if (restoreFocus) bookmarksOpener.focus();
	// the rows go once the sidebar has slid away
	setTimeout(() => {
		if (!bookmarksOpen()) bookmarksList.textContent = '';
	}, 300);
}

bookmarksTab.addEventListener('click', () => openBookmarks(bookmarksTab));
$('extensionsTab').addEventListener('click', () => openExtensionsPage());
// the home page's Customize: the menu's Settings, where the themes are
$('customizeTab').addEventListener('click', () => openShieldsPage('settings'));
$('toolSaved').addEventListener('click', () => openBookmarks($('toolSaved')));
$('bookmarksClose').addEventListener('click', () => closeBookmarks());
$('bookmarksScrim').addEventListener('click', () => closeBookmarks());
$('toolStar').addEventListener('click', () => toggleBookmark(activeTab));
// a site that waits for a passkey in the background: its chooser
$('toolPasskey').addEventListener('click', () => {
	activeTab?.passkeyOffer?.take();
});
// "Sign in with token": the user pastes their own Discord token; it is sent
// to the proxied page over its MessagePort and written into that page's own
// localStorage there. The token is never sent over the network or logged; it
// stays in this browser. A cancelled, empty, or whitespace-bearing entry
// sends nothing; a token pasted with its JSON quotes is unwrapped once.
$('toolToken').addEventListener('click', () => {
	const tab = activeTab;
	if (!tab || !tab.tokenPort) return;
	let token = prompt('Paste your Discord token');
	if (token === null) return; // cancelled
	token = token.trim();
	try {
		token = JSON.parse(token); // strip surrounding quotes if the user pasted them
	} catch {}
	if (typeof token !== 'string' || !token || /\s/.test(token)) {
		setStatus('That does not look like a token', true);
		return;
	}
	tab.tokenPort.start?.();
	tab.tokenPort.postMessage({ token });
});
// Escape closes the sidebar before anything else sees the key, and the
// navigation bar takes it down on the way to what it does (Back only closes)
addEventListener(
	'keydown',
	(event) => {
		if (event.key !== 'Escape' || !bookmarksOpen()) return;
		closeBookmarks();
		event.stopImmediatePropagation();
	},
	true,
);
document.addEventListener(
	'click',
	(event) => {
		const button = event.target.closest('.navbar .navbtn');
		if (!button || !bookmarksOpen()) return;
		closeBookmarks(false);
		if (button.id === 'back') event.stopImmediatePropagation();
	},
	true,
);
// Each default is bookmarked once, on the first visit after it became one
// (after the user's own): a marker beside the list keeps the URLs already
// offered, so one the user removes stays removed and a default added later
// still comes to a list seeded before it. The marker was '1' while the
// defaults were the first four.
const SEEDED_KEY = 'stomp-demo:bookmarks-seeded';
{
	let seeded = [];
	try {
		const marker = UI_STORAGE.getItem(SEEDED_KEY);
		seeded =
			marker === '1'
				? DEFAULT_BOOKMARKS.slice(0, 4).map((entry) => entry.url)
				: JSON.parse(marker || '[]');
	} catch {}
	if (!Array.isArray(seeded)) seeded = [];
	const fresh = DEFAULT_BOOKMARKS.filter(
		(entry) => !seeded.includes(entry.url),
	);
	if (fresh.length) {
		for (const entry of fresh)
			if (!bookmarkOf(entry.url)) bookmarks.push({ ...entry });
		try {
			UI_STORAGE.setItem(
				SEEDED_KEY,
				JSON.stringify([...seeded, ...fresh.map((entry) => entry.url)]),
			);
		} catch {}
		saveBookmarks();
	}
}
renderBookmarks();

// ---------------------------------------------------------------------------
// Shields: the content blocker's per-site panel (docs/adblock.md). The omnibar
// button shows the powerMouse mark saturated when shields are up and grey when
// down, with the tab's blocked count on a badge. Clicking it opens a popover
// modelled on Brave Shields. Every control is real: the master toggle, the
// "block trackers & ads" mode and count, HTTPS upgrade, block scripts, block
// fingerprinting, the third-party-cookie policy, and "forget me on close" all
// take effect in the service worker and the inject. The protective ones are on
// by default (the DEFAULT_SHIELDS the controller carries, applied to every
// host through the '*' default below); block scripts and forget-on-close are
// destructive and stay off.
const shieldsButton = $('toolShields');
const shieldsBadge = $('shieldsBadge');
const shieldsPanel = $('shieldsPanel');
const shieldsScrim = $('shieldsScrim');

function activeHost() {
	const url = pageUrl(activeTab);
	// (an extension's own page has no shields, as in Chrome)
	if (url && controller?.extensions?.extensionOf(url)) return null;
	try {
		return url ? new URL(url).hostname : null;
	} catch {
		return null;
	}
}

// the active tab's blocked count, for the badge and the open panel
function shieldsCountNow() {
	return activeTab ? blockedCounts.get(activeTab.frame) || 0 : 0;
}

function syncShields() {
	const host = activeHost();
	if (!host || !controller || !controller.shields) {
		shieldsButton.hidden = true;
		return;
	}
	shieldsButton.hidden = false;
	// no seeding on mere navigation: a host with no entry stays neutral in the
	// worker (the blocker still runs, STomp's default), so simply browsing never
	// turns on the per-site layers (HTTPS upgrade, cookie policy) that would
	// change requests out from under a page. The entry, with its "goodies on"
	// defaults, is written when the user opens Shields for the site (openShields)
	const state = shownShields(host);
	shieldsButton.classList.toggle('up', !!state.enabled);
	const count = shieldsCountNow();
	// the global "Show the number of blocked items on the shields icon" setting
	// hides the count badge everywhere when off (Global Settings page)
	shieldsBadge.hidden = count === 0 || !state.enabled || !shieldsShowBadge();
	shieldsBadge.textContent = count > 999 ? '999+' : String(count);
	// keep an open panel's live numbers in step with the badge
	if (
		!shieldsPanel.classList.contains('hidden') &&
		shieldsPanel.dataset.host === host
	)
		refreshShieldsCount(count);
}

let shieldsRaf = 0;
function scheduleShieldsBadge() {
	if (shieldsRaf) return;
	shieldsRaf = requestAnimationFrame(() => {
		shieldsRaf = 0;
		syncShields();
	});
}

function refreshShieldsCount(count) {
	const big = shieldsPanel.querySelector('.shieldsCount b');
	if (big) big.textContent = String(count);
	const inline = shieldsPanel.querySelector('.adsCount');
	if (inline) inline.textContent = count ? String(count) : '';
}

// small line icons, in the panel's own colour (stroke: currentColor)
const SHIELD_ICONS = {
	gear: '<path fill="currentColor" fill-rule="evenodd" d="M8.75 3.63C8.907 2.69 9.72 2 10.675 2h2.65c.955 0 1.769.69 1.925 1.63l.219 1.31c.017.104.095.23.256.319q.127.07.25.145c.157.095.306.1.405.062L17.624 5a1.95 1.95 0 0 1 2.374.852l1.325 2.296a1.95 1.95 0 0 1-.45 2.482l-1.026.845c-.081.067-.151.198-.148.38a8 8 0 0 1 0 .29c-.003.182.067.313.148.38l1.027.845c.736.606.926 1.656.45 2.482l-1.326 2.296a1.95 1.95 0 0 1-2.375.852l-1.243-.466c-.099-.037-.248-.033-.405.062q-.123.075-.25.145c-.16.089-.24.215-.256.32l-.219 1.309A1.95 1.95 0 0 1 13.326 22h-2.652c-.953 0-1.767-.69-1.924-1.63l-.218-1.31c-.018-.104-.096-.23-.256-.319a8 8 0 0 1-.251-.145c-.157-.095-.306-.1-.405-.062L6.377 19a1.95 1.95 0 0 1-2.375-.852l-1.325-2.296a1.95 1.95 0 0 1 .45-2.482l1.026-.845.51.619-.51-.619c.081-.067.151-.198.148-.38a8 8 0 0 1 0-.29c.003-.182-.067-.313-.148-.38l-1.027-.845a1.95 1.95 0 0 1-.45-2.482l1.326-2.296A1.95 1.95 0 0 1 6.377 5l1.243.466c.1.037.248.033.405-.062q.124-.075.25-.145c.161-.089.24-.215.257-.32zm1.925-.027a.35.35 0 0 0-.344.29l-.218 1.31c-.11.66-.543 1.171-1.061 1.458a6 6 0 0 0-.199.115c-.507.306-1.167.426-1.795.191l-1.244-.466a.35.35 0 0 0-.424.152L4.065 8.95a.35.35 0 0 0 .08.444l1.027.845c.516.425.742 1.054.731 1.647a6 6 0 0 0 0 .23c.011.593-.215 1.222-.731 1.647l-1.027.845-.51-.618.51.618a.35.35 0 0 0-.08.444l1.325 2.296a.35.35 0 0 0 .424.152l1.244-.466c.628-.235 1.288-.115 1.795.191q.099.06.199.115c.518.287.95.797 1.06 1.458l.219 1.31a.35.35 0 0 0 .344.29h2.65a.35.35 0 0 0 .344-.29l.219-1.31c.11-.66.543-1.171 1.06-1.458a6 6 0 0 0 .199-.115c.508-.306 1.167-.426 1.795-.191l1.244.466c.16.06.339-.005.424-.152l1.325-2.296a.35.35 0 0 0-.08-.444l-1.026-.845c-.517-.425-.743-1.054-.732-1.647a6 6 0 0 0 0-.23c-.011-.593.215-1.222.732-1.647l1.026-.845a.35.35 0 0 0 .08-.444L18.61 6.653a.35.35 0 0 0-.424-.152l-1.244.466c-.628.235-1.287.115-1.795-.191a6 6 0 0 0-.199-.115c-.518-.287-.95-.797-1.06-1.458l-.219-1.31a.35.35 0 0 0-.343-.29zM12 9.735a2.265 2.265 0 1 0 0 4.53 2.265 2.265 0 0 0 0-4.53M8.132 12a3.868 3.868 0 1 1 7.735 0 3.868 3.868 0 0 1-7.735 0" clip-rule="evenodd"/>',
	chevron:
		'<path fill="currentColor" fill-rule="evenodd" d="M12.566 15.316a.8.8 0 0 1-1.132 0l-5.5-5.5a.8.8 0 1 1 1.132-1.132L12 13.62l4.934-4.935a.8.8 0 0 1 1.132 1.132z" clip-rule="evenodd"/>',
	caret:
		'<path fill="currentColor" fill-rule="evenodd" d="M15.316 11.434a.8.8 0 0 1 0 1.132l-5.5 5.5a.8.8 0 1 1-1.132-1.132L13.62 12 8.684 7.066a.8.8 0 1 1 1.132-1.132z" clip-rule="evenodd"/>',
	ads: '<path fill="currentColor" d="M12.495 21.5h-1.77a6.713 6.713 0 0 1-6.708-6.708V7.63a2.18 2.18 0 0 1 2.762-2.096V4.99a2.18 2.18 0 0 1 2.893-2.052A2.17 2.17 0 0 1 11.715 1.5c.938 0 1.745.596 2.043 1.438.228-.079.465-.123.719-.123 1.192 0 2.166.973 2.166 2.175v4.603a2.18 2.18 0 0 1 2.709.29c.824.824.842 2.156.053 3.007v1.692a5.37 5.37 0 0 1-1.579 3.814l-1.517 1.517a5.37 5.37 0 0 1-3.814 1.578zM6.191 7.033a.597.597 0 0 0-.596.596v7.163a5.13 5.13 0 0 0 5.13 5.13h1.77a3.82 3.82 0 0 0 2.7-1.114l1.518-1.517a3.8 3.8 0 0 0 1.113-2.7V12.82c0-.369.15-.71.404-.974a.593.593 0 0 0 0-.833c-.22-.228-.614-.219-.833 0a2.57 2.57 0 0 0-.754 1.798v1.324a.786.786 0 0 1-.79.789 3.1 3.1 0 0 0-1.315.29 3 3 0 0 0-.912.64.789.789 0 0 1-1.113-1.114q.603-.604 1.377-.956a4.6 4.6 0 0 1 1.183-.368V4.998a.595.595 0 0 0-.587-.596.59.59 0 0 0-.588.596v5.849c0 .438-.35.789-.789.789a.786.786 0 0 1-.789-.79V3.684a.597.597 0 0 0-1.193 0V4.99l.07 5.19a.79.79 0 0 1-.78.798c-.464-.017-.789-.342-.798-.78l-.07-5.19a.597.597 0 0 0-.587-.606.597.597 0 0 0-.596.596v6.506c0 .439-.351.79-.79.79a.786.786 0 0 1-.789-.79V7.63a.595.595 0 0 0-.587-.596z"/>',
	https:
		'<path fill="currentColor" fill-rule="evenodd" d="M8.667 7A3.337 3.337 0 0 1 12 3.667 3.337 3.337 0 0 1 15.333 7v1.667H8.667zm9.166 1.667H17V7c0-2.758-2.242-5-5-5S7 4.242 7 7v1.667h-.833a2.503 2.503 0 0 0-2.5 2.5V19.5c0 1.378 1.121 2.5 2.5 2.5h11.666c1.379 0 2.5-1.122 2.5-2.5v-8.333c0-1.379-1.121-2.5-2.5-2.5m.834 10.833c0 .46-.375.833-.834.833H6.167a.834.834 0 0 1-.834-.833v-8.333c0-.46.374-.834.834-.834h11.666c.46 0 .834.374.834.834zm-8.334-4.167a.833.833 0 1 1-1.666 0 .833.833 0 0 1 1.666 0m1.667.834a.833.833 0 1 0 0-1.667.833.833 0 0 0 0 1.667m3.333-.834a.833.833 0 1 1-1.666 0 .833.833 0 0 1 1.666 0" clip-rule="evenodd"/>',
	scripts:
		'<path fill="currentColor" fill-rule="evenodd" d="M14.206 3.175a.85.85 0 0 1 .619 1.031l-4 16a.85.85 0 1 1-1.65-.412l4-16a.85.85 0 0 1 1.031-.619M7.601 7.4a.85.85 0 0 1 0 1.202L4.202 12l3.399 3.399a.85.85 0 0 1-1.202 1.202l-4-4a.85.85 0 0 1 0-1.202l4-4a.85.85 0 0 1 1.202 0m8.798 0a.85.85 0 0 1 1.202 0l4 4a.85.85 0 0 1 0 1.202l-4 4a.85.85 0 0 1-1.202-1.202L19.798 12l-3.4-3.399a.85.85 0 0 1 0-1.202" clip-rule="evenodd"/>',
	fingerprint:
		'<path fill="currentColor" fill-rule="evenodd" d="M21.298 12.15a.834.834 0 0 1-.954-.692c-.144-.897-.451-1.912-.802-2.647a.834.834 0 0 1 1.503-.719c.421.883.775 2.043.944 3.104a.834.834 0 0 1-.69.955m-2.237-4.98a.83.83 0 0 1-.658-.322 8.18 8.18 0 0 0-6.49-3.181c-1.354 0-2.626.282-3.78.839a.834.834 0 0 1-.725-1.501C8.791 2.338 10.307 2 11.913 2a9.84 9.84 0 0 1 7.806 3.823.835.835 0 0 1-.658 1.346m-8.667-1.125a.83.83 0 0 1-.424 1.1C8.04 8 6.693 10.001 6.693 12.012q0 .434.016.79a.834.834 0 0 1-.8.867h-.034a.833.833 0 0 1-.832-.8q-.016-.385-.017-.857c0-2.65 1.755-5.279 4.268-6.393a.833.833 0 0 1 1.1.425m-6.728 5.943c0 1.159.132 1.87.27 2.625.116.63.236 1.283.297 2.216a.834.834 0 0 1-.777.886l-.055.002a.833.833 0 0 1-.831-.78 16 16 0 0 0-.273-2.024C2.15 14.12 2 13.3 2 11.988c0-2.973 1.12-5.626 3.155-7.47a.833.833 0 1 1 1.119 1.235c-1.682 1.524-2.608 3.738-2.608 6.235m1.87 6.597c.135-.4.223-.665.223-1.076 0-.771-.132-1.259-.26-1.73l-.09-.34a.834.834 0 0 1 1.619-.4l.08.303c.141.523.318 1.175.318 2.167 0 .683-.157 1.153-.31 1.606-.06.183-.127.382-.191.618a.834.834 0 0 1-1.61-.431c.073-.274.15-.505.221-.717m2.685 1.688c.355-.785.589-1.304.589-2.62 0-1.904-.204-2.587-.402-3.247-.175-.584-.355-1.185-.355-2.394 0-2.219 1.66-3.893 3.86-3.893q.386.001.757.068a.833.833 0 1 1-.296 1.64 2.6 2.6 0 0 0-.461-.04c-1.291 0-2.193.915-2.193 2.225 0 .964.125 1.385.284 1.915.222.74.472 1.577.472 3.726 0 1.675-.358 2.467-.736 3.305-.069.153-.14.311-.212.483a.834.834 0 0 1-1.536-.65q.117-.274.23-.518m4.449-3.078h-.008a.834.834 0 0 1-.826-.84 11.6 11.6 0 0 0-.418-3.196c-.127-.457.097-.96.542-1.123.418-.155.88.048 1.008.476.242.807.55 2.18.535 3.858a.834.834 0 0 1-.833.825m-.806 1.593a.833.833 0 1 1 1.654.2c-.22 1.83-.866 2.608-.993 2.745a.833.833 0 0 1-1.237-1.117c.027-.035.423-.56.575-1.828m3.469-8.86c.38.565.644 1.254.786 2.047l.047.263c.313 1.729.607 3.361.052 7.064-.003.015-.246 1.554-.6 2.218a.834.834 0 1 1-1.471-.783c.124-.234.34-1.136.423-1.683.514-3.43.256-4.862-.044-6.52l-.047-.266c-.1-.564-.279-1.037-.53-1.409a.834.834 0 0 1 1.384-.93m-3.262-3.2a.834.834 0 0 1 .119-1.663c3.943.282 6.006 2.973 6.622 5.398l.06.231c.512 2.018.726 2.854.685 5.323a16.7 16.7 0 0 1-.5 3.83.834.834 0 0 1-1.613-.42c.155-.598.42-1.839.446-3.437.037-2.247-.133-2.912-.634-4.885l-.06-.232c-.472-1.861-2.066-3.927-5.125-4.145" clip-rule="evenodd"/>',
	cookie:
		'<path fill="currentColor" d="M10.47 9.77a1.326 1.326 0 1 0 0-2.65 1.326 1.326 0 0 0 0 2.65m-2.042 5.096a1.326 1.326 0 1 0 .002-2.651 1.326 1.326 0 0 0-.002 2.651M15 16.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3"/><path fill="currentColor" fill-rule="evenodd" d="M19.08 6.991a3.05 3.05 0 0 0 .467 2.82c.581.778 1.498 1.293 2.418 1.367C22.448 17.026 17.831 22 12 22c-5.52 0-10-4.474-10-9.987C2 6.475 7.022.873 13.887 2.196c-.45 2.958 2.232 5.5 5.194 4.795m-6.825-3.35.028.165c.414 2.503 2.407 4.492 4.92 4.866l.143.022.027.141a4.95 4.95 0 0 0 2.863 3.552l.13.059-.01.141c-.303 4.504-4.111 7.782-8.356 7.782-4.613 0-8.367-3.75-8.367-8.356 0-1.736.714-3.866 2.123-5.544 1.413-1.683 3.531-2.917 6.332-2.833z" clip-rule="evenodd"/>',
	forget:
		'<path fill="currentColor" fill-rule="evenodd" d="M21.366 2.122a.792.792 0 1 0-1.316-.881l-4.33 6.463-1.101-.738a.79.79 0 0 0-1.099.217v.002l-.007.009-.028.04-.12.167a16.7 16.7 0 0 1-2.253 2.471c-1.528 1.363-3.539 2.591-5.73 2.522a.792.792 0 0 0-.802.945l.777-.153-.777.154v.003l.002.005.002.012a3 3 0 0 0 .04.162q.04.155.131.422c.124.351.325.836.644 1.397.638 1.123 1.744 2.543 3.617 3.797s3.607 1.736 4.89 1.9c.639.08 1.164.082 1.536.062a6 6 0 0 0 .605-.064l.012-.002.005-.001h.002c.001 0 .002 0-.152-.778l.154.777a.792.792 0 0 0 .568-1.101c-.898-2-.528-4.327.15-6.259a16.7 16.7 0 0 1 1.427-3.024q.071-.116.109-.174l.027-.042.006-.01a.79.79 0 0 0-.217-1.099l-1.101-.738zm-7.25 6.895q.138-.168.25-.313l1.132.757 1.131.757a18 18 0 0 0-.73 1.428l-2.574-1.724c.308-.33.573-.639.79-.905m-1.947 2.037 3.123 2.092v.002c-.627 1.784-1.101 4.124-.48 6.375a8 8 0 0 1-.706-.057 9 9 0 0 1-.865-.157c-.308-1.044-.303-2.133-.104-3.202a.792.792 0 1 0-1.557-.29c-.172.925-.228 1.906-.086 2.895a11 11 0 0 1-1.595-.89c-1.646-1.102-2.59-2.33-3.122-3.264a8 8 0 0 1-.322-.632c2.318-.282 4.3-1.612 5.713-2.87zM1.345 16.203a.792.792 0 0 0 0 1.584h2.112a.792.792 0 1 0 0-1.584zm-.792 3.96c0-.437.354-.792.792-.792h4.224a.792.792 0 0 1 0 1.584H1.345a.79.79 0 0 1-.792-.792m.74-5.597a.792.792 0 1 0 0-1.584.792.792 0 0 0 0 1.584" clip-rule="evenodd"/>',
	back: '<path fill="currentColor" fill-rule="evenodd" d="M6.701 11.167h11.466a.833.833 0 0 1 0 1.666H6.7l5.656 5.221a.833.833 0 0 1-1.13 1.225l-6.78-6.258a1.39 1.39 0 0 1 0-2.042l6.78-6.258a.833.833 0 1 1 1.13 1.225z" clip-rule="evenodd"/>',
	// the menu's: four corners going out, coming in, and an i in a ring
	fullscreen:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9m6 0h3.5A1.5 1.5 0 0 1 20 5.5V9m0 6v3.5a1.5 1.5 0 0 1-1.5 1.5H15m-6 0H5.5A1.5 1.5 0 0 1 4 18.5V15"/>',
	fullscreenExit:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M9 4v3.5A1.5 1.5 0 0 1 7.5 9H4m16 0h-3.5A1.5 1.5 0 0 1 15 7.5V4m0 16v-3.5a1.5 1.5 0 0 1 1.5-1.5H20M4 15h3.5A1.5 1.5 0 0 1 9 16.5V20"/>',
	info: '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.7"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M12 11v5.5"/><circle cx="12" cy="7.75" r="1.15" fill="currentColor"/>',
};
function shieldIcon(name, cls = 'shieldsIcon') {
	return `<svg class="${cls}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${SHIELD_ICONS[name] || ''}</svg>`;
}

const escapeHtml = (text) =>
	String(text).replace(
		/[&<>"]/g,
		(c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
	);

// a custom dropdown (a native <select> cannot be styled like Brave's and its
// open list is not captured in a screenshot): a button and a list of options
function drop(id, current, opts, extra = '') {
	const selected = opts.find((o) => o.v === current) || opts[0];
	const items = opts
		.map(
			(o) =>
				`<li role="option" data-value="${o.v}"${o.v === current ? ' aria-selected="true"' : ''}>${o.label}</li>`,
		)
		.join('');
	return `<div class="shieldsDrop" id="${id}" data-value="${current}">
		<button type="button" class="shieldsDropBtn" aria-haspopup="listbox" aria-expanded="false">
			<span class="shieldsDropLabel">${selected.label}</span>
			${extra}
			${shieldIcon('chevron', 'shieldsIcon chev')}
		</button>
		<ul class="shieldsDropList" role="listbox" hidden>${items}</ul>
	</div>`;
}

function setShield(host, patch) {
	controller.shields.set(host, patch);
	syncShields();
	// most shields take effect only on a fresh load (block scripts,
	// fingerprinting, HTTPS upgrade, cookies, the blocker's mode): reload the
	// open page so the change applies
	if (activeTab && activeTab.frame) activeTab.frame.reload();
}

// --- Fingerprinting protections (the "Block fingerprinting" > detail) --------
// Brave-style, per surface. `performanceMemory` is match-native and ON by
// default: STomp synthesizes a per-site performance.memory so a frame does not
// read the shared process heap of the page that embeds it (the one cross-site
// tell a shared renderer leaks, and the signal Cloudflare Turnstile reads), and
// a real-looking figure helps pass bot checks. The rest are opt-in and OFF by
// default: they farble (canvas, WebGL, audio) or limit/round (fonts, screen,
// CPU cores, device memory, media devices, locale), which makes STomp diverge
// from a real Chrome. A farbled canvas or a capped core count is itself a signal
// a strict bot check can reject, the opposite of STomp's "look like real Chrome"
// baseline, so they default off and a site opts in. Keep this in step with
// src/blocker/types.ts FP_SURFACES / FP_DEFAULT_ON and src/server/shields.ts.
const FP_SURFACE_INFO = [
	{
		id: 'performanceMemory',
		icon: 'memory',
		label: 'Memory (per-site heap)',
		on: true,
		note: 'Reports a per-site performance.memory, so a frame can’t be matched to the page that embeds it by heap size. On by default; keeps bot checks passing.',
	},
	{
		id: 'canvas',
		icon: 'fingerprint',
		label: 'Canvas',
		on: false,
		note: 'Adds per-site noise to canvas readbacks (toDataURL, toBlob, getImageData).',
	},
	{
		id: 'webgl',
		icon: 'fingerprint',
		label: 'WebGL',
		on: false,
		note: 'Noises readPixels and spoofs the unmasked GPU vendor/renderer.',
	},
	{
		id: 'audio',
		icon: 'fingerprint',
		label: 'Audio',
		on: false,
		note: 'Adds tiny per-site noise to AudioBuffer and analyser readbacks.',
	},
	{
		id: 'fonts',
		icon: 'fingerprint',
		label: 'Fonts',
		on: false,
		note: 'Limits font enumeration (measureText and document.fonts) to a standard set.',
	},
	{
		id: 'screen',
		icon: 'fingerprint',
		label: 'Screen size',
		on: false,
		note: 'Rounds screen and window dimensions to a bucket.',
	},
	{
		id: 'hardwareConcurrency',
		icon: 'fingerprint',
		label: 'CPU cores',
		on: false,
		note: 'Caps navigator.hardwareConcurrency low (2).',
	},
	{
		id: 'deviceMemory',
		icon: 'memory',
		label: 'Device memory',
		on: false,
		note: 'Caps navigator.deviceMemory low (4).',
	},
	{
		id: 'mediaDevices',
		icon: 'fingerprint',
		label: 'Media devices',
		on: false,
		note: 'Reports one input/output of each kind, so the device count can’t enumerate.',
	},
	{
		id: 'locale',
		icon: 'fingerprint',
		label: 'Language & timezone',
		on: false,
		note: 'Reports a standard language list (en-US) and timezone (UTC).',
	},
];
// User Agent: deferred. Brave freezes/reduces it, but a reduced UA breaks
// STomp's "look like real Chrome" badly (it is the strongest bot-check signal),
// so it is not offered here. See the report / docs/adblock.md.

// a surface's default on/off, from FP_SURFACE_INFO (mirrors FP_DEFAULT_ON)
const fpDefaultOn = (id) => !!FP_SURFACE_INFO.find((s) => s.id === id)?.on;

// whether STomp protects a surface for this state; mirrors the service worker's
// ShieldsStore.fingerprintSurface (master off -> nothing; else the surface's own
// flag, or its default when it has none)
function fpEmulated(state, id) {
	if (state.blockFingerprinting === false) return false;
	const flag = state.fingerprint?.[id];
	return flag === undefined ? fpDefaultOn(id) : flag;
}

// the per-site note under the main panel's "Block fingerprinting" row
function fpSummary(state) {
	if (state.blockFingerprinting === false)
		return 'This site reads your browser’s own values.';
	const extra = FP_SURFACE_INFO.filter((s) => !s.on && fpEmulated(state, s.id));
	if (!extra.length) return '';
	if (extra.length === 1)
		return `${extra[0].label} protection on for this site.`;
	return `${extra.length} extra protections on for this site.`;
}

// Play the directional cross-fade when navigating between the panel's views
// (into a detail submenu and Back). The panel re-renders by swapping innerHTML,
// so a true two-pane slide would mean holding both views at once; this instead
// fades the freshly-rendered view in with a small directional offset. The
// animation is re-triggered by clearing the class and forcing a reflow before
// re-adding it; reduced motion neutralises it in CSS.
function playShieldsNav(dir) {
	shieldsPanel.classList.remove('shAnimFwd', 'shAnimBack');
	void shieldsPanel.offsetWidth; // reflow so the animation restarts
	shieldsPanel.classList.add(dir === 'back' ? 'shAnimBack' : 'shAnimFwd');
}

// The site's icon in the Shields panel, fetched through its tab's page as a
// bookmark's is (fetchIcon) and shown as the PNG that comes back. The icon
// URL the page declared is never loaded by this page itself: that request
// would leave from the host, outside the proxy, with the host's address.
const shieldsIcons = new Map(); // icon URL -> PNG data URL, null for none
function shieldsFavicon() {
	const tab = activeTab;
	const url = tab?.icon;
	if (!url) return GLOBE_ICON;
	if (url.startsWith('data:image/')) return url;
	if (shieldsIcons.has(url)) return shieldsIcons.get(url) || GLOBE_ICON;
	if (tab.iconPort) {
		shieldsIcons.set(url, null);
		fetchIcon(tab, url).then(
			(icon) => {
				// unanswered: asked again the next time the panel opens
				if (icon === undefined) return shieldsIcons.delete(url);
				shieldsIcons.set(url, icon);
				const shown = shieldsPanel.querySelector('.shieldsFavicon');
				if (icon && shown && activeTab?.icon === url)
					shown.style.backgroundImage = `url('${icon}')`;
			},
			() => shieldsIcons.delete(url),
		);
	}
	return GLOBE_ICON;
}

function buildShieldsPanel(host) {
	const state = shownShields(host);
	const count = shieldsCountNow();
	const favicon = shieldsFavicon();
	shieldsPanel.classList.toggle('down', !state.enabled);

	const head = `
		<div class="shieldsHead">
			<span class="shieldsFavicon" style="background-image:url('${escapeHtml(favicon)}')"></span>
			<span class="shieldsDomain" dir="ltr" title="${escapeHtml(host)}">${escapeHtml(host)}</span>
			<span class="shieldsState">Shields <b>${state.enabled ? 'up' : 'down'}</b> ${SHIELDS_FORCED_DOWN ? 'while Block ads is off' : 'for this site'}</span>
			<input type="checkbox" class="shieldsToggle" id="shMaster" ${state.enabled ? 'checked' : ''} ${SHIELDS_FORCED_DOWN ? 'disabled title="Turn on Block ads to raise shields"' : ''} aria-label="Shields up for this site" />
		</div>`;

	const footer = `
		<div class="shieldsFooter">
			<button type="button" id="shFilterLists">Filter lists</button>
			<button type="button" id="shGlobal">Global Settings</button>
		</div>`;

	if (!state.enabled) {
		shieldsPanel.innerHTML =
			`<div class="shieldsCard shieldsCardOff">` + head + `</div>` + footer;
	} else {
		// every row ends with a .shieldsDetail slot so the toggles and dropdowns
		// share one right edge; the slot holds the > on the rows that have one
		// (trackers & ads, fingerprinting) and is empty but reserved on the rest
		const detail = (inner = '') => `<div class="shieldsDetail">${inner}</div>`;
		const rows = `
			<div class="shieldsRow">
				${shieldIcon('ads')}
				<div class="shieldsRowMain">
					${drop(
						'shAds',
						state.mode,
						[
							{
								v: 'aggressive',
								label: 'Aggressively block trackers &amp; ads',
							},
							{ v: 'standard', label: 'Block trackers &amp; ads' },
							{ v: 'allow', label: 'Allow all trackers &amp; ads' },
						],
						`<span class="count adsCount">${count || ''}</span>`,
					)}
				</div>
				${detail(
					`<button class="shieldsMore" id="shAdsMore" aria-label="Trackers and ads details">${shieldIcon('caret', 'shieldsIcon')}</button>`,
				)}
			</div>
			<div class="shieldsRow">
				${shieldIcon('https')}
				<div class="shieldsRowMain">
					${drop('shHttps', state.httpsUpgrade, [
						{ v: 'strict', label: 'Only connect with HTTPS' },
						{ v: 'upgrade', label: 'Upgrade connections to HTTPS' },
						{ v: 'off', label: "Don't upgrade HTTP connections" },
					])}
				</div>
				${detail()}
			</div>
			<div class="shieldsRow">
				${shieldIcon('scripts')}
				<div class="shieldsRowMain">
					<div class="shieldsRowLabel">Block scripts</div>
				</div>
				<input type="checkbox" class="shieldsToggle small" id="shScripts" ${state.blockScripts ? 'checked' : ''} aria-label="Block scripts" />
				${detail()}
			</div>
			<div class="shieldsRow">
				${shieldIcon('fingerprint')}
				<div class="shieldsRowMain">
					<div class="shieldsRowLabel">Block fingerprinting</div>
					<div class="shieldsNote" id="shFpNote"></div>
				</div>
				<input type="checkbox" class="shieldsToggle small" id="shFp" ${state.blockFingerprinting ? 'checked' : ''} aria-label="Block fingerprinting" />
				${detail(
					`<button class="shieldsMore" id="shFpMore" aria-label="Fingerprinting protections">${shieldIcon('caret', 'shieldsIcon')}</button>`,
				)}
			</div>
			<div class="shieldsRow">
				${shieldIcon('cookie')}
				<div class="shieldsRowMain">
					${drop('shCookies', state.cookies, [
						{ v: 'all', label: 'Block all cookies' },
						{ v: 'third-party', label: 'Block third-party cookies' },
						{ v: 'allow', label: 'Allow all cookies' },
					])}
				</div>
				${detail()}
			</div>
			<div class="shieldsRow">
				${shieldIcon('forget')}
				<div class="shieldsRowMain">
					<div class="shieldsRowLabel">Forget me when I close this site</div>
				</div>
				<input type="checkbox" class="shieldsToggle small" id="shForget" ${state.forget ? 'checked' : ''} aria-label="Forget me when I close this site" />
				${detail()}
			</div>`;

		const advOpen = shieldsAdvancedOpen();
		shieldsPanel.innerHTML =
			`<div class="shieldsCard">` +
			head +
			`<div class="shieldsCount"><b>${count}</b> trackers, ads, and more blocked</div></div>
			<div class="shieldsAdvanced${advOpen ? '' : ' closed'}" id="shAdvanced">
				<button class="shieldsAdvancedHead" id="shAdvancedHead" aria-expanded="${advOpen}">
					${shieldIcon('gear')}
					<span>Advanced options</span>
					${shieldIcon('chevron', 'shieldsIcon chev')}
				</button>
				<div class="shieldsRows">${rows}</div>
			</div>` +
			footer +
			`<div class="shieldsHint">If this site seems broken, try Shields down. This may reduce STomp's privacy protections.</div>`;
	}

	wireShieldsPanel(host);
}

function wireShieldsPanel(host) {
	const q = (sel) => shieldsPanel.querySelector(sel);
	q('#shMaster').addEventListener('change', (event) => {
		setShield(host, { enabled: event.target.checked });
		buildShieldsPanel(host); // the layout changes between up and down
	});
	q('#shFilterLists')?.addEventListener('click', () => {
		closeShields();
		openShieldsPage('filters');
	});
	q('#shGlobal')?.addEventListener('click', () => {
		closeShields();
		openShieldsPage('global');
	});

	const advanced = q('#shAdvanced');
	q('#shAdvancedHead')?.addEventListener('click', () => {
		const closed = advanced.classList.toggle('closed');
		q('#shAdvancedHead').setAttribute('aria-expanded', String(!closed));
		setShieldsAdvancedOpen(!closed);
	});

	wireDrop('shAds', (v) => setShield(host, { mode: v }));
	wireDrop('shHttps', (v) => setShield(host, { httpsUpgrade: v }));
	wireDrop('shCookies', (v) => setShield(host, { cookies: v }));
	q('#shScripts')?.addEventListener('change', (e) =>
		setShield(host, { blockScripts: e.target.checked }),
	);
	q('#shForget')?.addEventListener('change', (e) =>
		setShield(host, { forget: e.target.checked }),
	);
	q('#shAdsMore')?.addEventListener('click', () => {
		shieldsComingSoon('Trackers & ads');
		playShieldsNav('fwd');
	});
	// a click anywhere else in the panel closes an open dropdown
	shieldsPanel.onclick = (e) => {
		if (!e.target.closest('.shieldsDrop')) closeAllDrops();
	};

	// The master "Block fingerprinting": on (the default) STomp emulates every
	// surface to match a native Chrome; off, the site reads this browser's own
	// values for all of them (src/server/shields.ts). It is all-on/all-off over
	// the per-surface set in the > submenu, so turning it on clears any surfaces
	// a site had turned off individually. The note summarises the per-site state.
	const fp = q('#shFp');
	const fpNote = q('#shFpNote');
	if (fpNote) fpNote.textContent = fpSummary(controller.shields.get(host));
	fp?.addEventListener('change', (e) => {
		const on = e.target.checked;
		setShield(host, {
			blockFingerprinting: on,
			...(on ? { fingerprint: {} } : {}),
		});
		if (fpNote) fpNote.textContent = fpSummary(controller.shields.get(host));
	});
	q('#shFpMore')?.addEventListener('click', () => {
		buildFpSubmenu(host);
		playShieldsNav('fwd');
	});
}

// The "Block fingerprinting" detail submenu: a sub-view inside the panel, after
// Brave's fingerprinting detail. A back arrow returns to the per-site panel.
// Every surface is a real toggle now: the match-native one (performanceMemory,
// on by default) and the Brave-style opt-in protections (off by default, since
// farbling/limiting makes STomp diverge from a real Chrome and can fail a
// strict bot check). The applied count is the live number of active surfaces.
function fpRow(state, s, masterOff) {
	const on = fpEmulated(state, s.id);
	return `
		<div class="shieldsRow">
			${shieldIcon(s.icon)}
			<div class="shieldsRowMain">
				<div class="shieldsRowLabel">${escapeHtml(s.label)}</div>
				<div class="shieldsNote">${escapeHtml(s.note)}</div>
			</div>
			<input type="checkbox" class="shieldsToggle small" id="shFp_${s.id}" data-surface="${s.id}" ${on ? 'checked' : ''} ${masterOff ? 'disabled' : ''} aria-label="${escapeHtml(s.label)}" />
			<div class="shieldsDetail"></div>
		</div>`;
}

function buildFpSubmenu(host) {
	const state = controller.shields.get(host);
	const masterOff = state.blockFingerprinting === false;
	const active = masterOff
		? 0
		: FP_SURFACE_INFO.filter((s) => fpEmulated(state, s.id)).length;

	const baseline = FP_SURFACE_INFO.filter((s) => s.on)
		.map((s) => fpRow(state, s, masterOff))
		.join('');
	const optIn = FP_SURFACE_INFO.filter((s) => !s.on)
		.map((s) => fpRow(state, s, masterOff))
		.join('');

	shieldsPanel.innerHTML = `
		<div class="shieldsSubHead">
			<button type="button" class="shieldsBack" id="shFpBack" aria-label="Back to Shields">${shieldIcon('back', 'shieldsIcon')}</button>
			<div class="shieldsSubTitleBlock">
				<div class="shieldsSubTitle">Fingerprinting protections (${active})</div>
				<div class="shieldsSubDomain" dir="ltr" title="${escapeHtml(host)}">${escapeHtml(host)}</div>
			</div>
		</div>
		<div class="shieldsSubNote">
			STomp protects the reading that sharing one browser would otherwise leak
			across sites. A protection applied does not mean this site tried to
			fingerprint you.
		</div>
		${masterOff ? '<div class="shieldsSubNote shieldsSubWarn">Block fingerprinting is off for this site, so every surface reads native. Turn it on to adjust them.</div>' : ''}
		<div class="shieldsRows">
			${baseline}
			<div class="shieldsSubSection">Extra protections (off by default)</div>
			<div class="shieldsSubNote shieldsSubWarn">
				Turning these on makes this site’s values differ from a real Chrome’s,
				which can make some sites’ bot checks (Cloudflare, Turnstile) fail. Turn
				them on per site if a site is fingerprinting you.
			</div>
			${optIn}
		</div>`;

	wireFpSubmenu(host);
}

function wireFpSubmenu(host) {
	const q = (sel) => shieldsPanel.querySelector(sel);
	q('#shFpBack')?.addEventListener('click', () => {
		buildShieldsPanel(host);
		playShieldsNav('back');
	});
	for (const input of shieldsPanel.querySelectorAll('[data-surface]'))
		input.addEventListener('change', (e) => {
			const surface = e.target.dataset.surface;
			const current = controller.shields.get(host).fingerprint || {};
			setShield(host, {
				fingerprint: { ...current, [surface]: e.target.checked },
			});
			buildFpSubmenu(host); // refresh the applied-count and any dependents
		});
}

function closeAllDrops() {
	for (const list of shieldsPanel.querySelectorAll('.shieldsDropList')) {
		list.hidden = true;
		list.classList.remove('flipUp');
	}
	for (const btn of shieldsPanel.querySelectorAll('.shieldsDropBtn'))
		btn.setAttribute('aria-expanded', 'false');
}

function wireDrop(id, onPick) {
	const root = shieldsPanel.querySelector(`#${id}`);
	if (!root) return;
	const btn = root.querySelector('.shieldsDropBtn');
	const list = root.querySelector('.shieldsDropList');
	const items = () => [...list.querySelectorAll('li')];
	const pickItem = (item) => {
		const value = item.dataset.value;
		root.dataset.value = value;
		root.querySelector('.shieldsDropLabel').innerHTML = item.innerHTML;
		for (const other of items()) other.removeAttribute('aria-selected');
		item.setAttribute('aria-selected', 'true');
		closeAllDrops();
		btn.focus();
		onPick(value);
	};
	const openDrop = () => {
		list.classList.remove('flipUp');
		list.hidden = false;
		btn.setAttribute('aria-expanded', 'true');
		const listRect = list.getBoundingClientRect();
		const panelRect = shieldsPanel.getBoundingClientRect();
		const limitBottom = Math.min(innerHeight - 8, panelRect.bottom - 8);
		if (listRect.bottom > limitBottom) {
			list.classList.add('flipUp');
		}
	};
	btn.addEventListener('click', (event) => {
		event.stopPropagation();
		const wasClosed = list.hidden;
		closeAllDrops();
		if (wasClosed) openDrop();
	});
	btn.addEventListener('keydown', (event) => {
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			if (list.hidden) {
				closeAllDrops();
				openDrop();
			}
			const all = items();
			if (!all.length) return;
			const target = event.key === 'ArrowDown' ? all[0] : all[all.length - 1];
			target.focus();
		}
	});
	for (const item of items()) {
		item.tabIndex = 0;
		item.addEventListener('click', () => pickItem(item));
		item.addEventListener('keydown', (event) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				pickItem(item);
				return;
			}
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				const all = items();
				const idx = all.indexOf(item);
				if (idx < 0) return;
				const next =
					all[
						(idx + (event.key === 'ArrowDown' ? 1 : -1) + all.length) %
							all.length
					];
				next.focus();
			}
		});
	}
}

// ---- Shields settings pages -------------------------------------------------
// Two full-overlay pages the Shields panel's footer opens, after Brave's
// brave://settings/shields and .../shields/filters: "Content Filters" (the
// filter-list editor, with the custom-filters code editor) and "Global
// Settings" (the defaults behind the per-site shields, the '*' entry). Both
// are real: the Global rows write the controller's '*' shields default, so
// they change new-site behaviour; the Filter Lists editor calls
// controller.setAdblockLists, which rebuilds the blocker's engine LIVE (the
// old lists keep serving until the new ones compile). The custom-filters
// editor feeds the user's own uBlock-syntax rules as one inline, untrusted
// list (docs/adblock.md "Changing the lists").

const shieldsPage = $('shieldsPage');
const shieldsPageScrim = $('shieldsPageScrim');

// a few optional community lists STomp can fetch, beyond the eight defaults
// (the "Additional popular community lists" box). Plain third-party lists are
// untrusted: only uBlock Origin's own carry the trusted-* scriptlets, and the
// user did not write these, so they stay as published. These are not uBO's, so
// untrusted all round.
const OPTIONAL_LISTS = [
	{
		url: 'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt',
		name: 'Cookie notice blocker',
		source: 'EasyList Cookie',
	},
	{
		url: 'https://secure.fanboy.co.nz/fanboy-annoyance.txt',
		name: 'Annoying distractions blocker',
		source: "Fanboy's Annoyances",
	},
	{
		url: 'https://secure.fanboy.co.nz/fanboy-social.txt',
		name: 'Social media buttons blocker',
		source: "Fanboy's Social",
	},
];

// the host-owned editor state, kept in this page's own localStorage and
// applied to the blocker. `off`: default-list URLs the user unchecked; `on`:
// optional-list URLs the user checked; `custom`: user-added list URLs
// (untrusted); `filters`: the custom-filters editor's text; `developer`: the
// developer-mode switch that reveals the custom-filters editor.
const ADBLOCK_CONFIG_KEY = 'stomp-demo:adblock-config';
const SHIELDS_BADGE_KEY = 'stomp-demo:shields-badge';
const SHIELDS_ADVANCED_KEY = 'stomp-demo:shields-advanced';

function loadAdblockConfig() {
	try {
		const raw = JSON.parse(UI_STORAGE.getItem(ADBLOCK_CONFIG_KEY));
		if (raw && typeof raw === 'object')
			return {
				off: Array.isArray(raw.off)
					? raw.off.filter((u) => typeof u === 'string')
					: [],
				on: Array.isArray(raw.on)
					? raw.on.filter((u) => typeof u === 'string')
					: [],
				custom: Array.isArray(raw.custom)
					? raw.custom.filter((e) => e && typeof e.url === 'string')
					: [],
				filters: typeof raw.filters === 'string' ? raw.filters : '',
				developer: !!raw.developer,
			};
	} catch {}
	return { off: [], on: [], custom: [], filters: '', developer: false };
}

let adblockConfig = loadAdblockConfig();

function persistAdblockConfig() {
	safeStorageSet(UI_STORAGE, ADBLOCK_CONFIG_KEY, JSON.stringify(adblockConfig));
}

// whether this config asks for anything but the eight defaults: a fresh visit
// (nothing of its own) loads the defaults with no extra engine build
function adblockConfigCustomized() {
	return (
		adblockConfig.off.length > 0 ||
		adblockConfig.on.length > 0 ||
		adblockConfig.custom.length > 0 ||
		adblockConfig.filters.trim() !== ''
	);
}

// the lists to hand the blocker: the enabled defaults, the enabled optional
// lists, the user's custom URL lists (untrusted), then the custom-filters
// editor's text as one inline, untrusted list
function effectiveAdblockLists() {
	const defaults = controller.adblockDefaults
		? controller.adblockDefaults()
		: [];
	const lists = [];
	for (const list of defaults)
		if (!adblockConfig.off.includes(list.url)) lists.push(list);
	for (const opt of OPTIONAL_LISTS)
		if (adblockConfig.on.includes(opt.url))
			lists.push({ url: opt.url, name: opt.name });
	for (const entry of adblockConfig.custom)
		lists.push({
			url: entry.url,
			name: entry.name || entry.url,
			trusted: false,
		});
	const filters = adblockConfig.filters.trim();
	if (filters)
		lists.push({
			url: 'stomp-filters:my-filters',
			name: 'My filters',
			filters: adblockConfig.filters,
			trusted: false,
		});
	return lists;
}

// push the current config to the blocker, rebuilding its engine live. Reports
// honestly whether it applied ('live') or the blocker is off ('off', nothing
// to apply); never claims "applied" when it did not.
async function applyAdblockLists(note = 'Filter lists updated', reload = true) {
	if (!controller?.setAdblockLists) return null;
	try {
		const result = await controller.setAdblockLists(effectiveAdblockLists());
		if (result.applied === 'live') {
			// setAdblockLists resolves once the engine is rebuilt and serving, so
			// a reload here re-serves the page with the new filter set (the live
			// change filters new requests; a reload also re-hides, re-runs the
			// cosmetic side the already-built page kept)
			if (reload) {
				reloadActiveTab();
				setShieldsPageStatus(
					`${note}. The page was reloaded with the updated filters.`,
				);
			} else
				setShieldsPageStatus(
					`${note}. New requests are filtered by the updated lists.`,
				);
		} else
			setShieldsPageStatus(
				'The content blocker is off. Turn it on (the shield toggle by the transport) to apply filter lists.',
				true,
			);
		return result;
	} catch (error) {
		setShieldsPageStatus(`Could not apply: ${error.message}`, true);
		return null;
	}
}

// on boot, a kept non-default config is applied once the controller is ready;
// a fresh config does nothing, so a first visit builds the defaults only. No
// reload here: the page the controller restores loads with the config already
// in force
function applyAdblockConfigOnBoot() {
	if (controller?.directOnly && !isShadowEngine()) return;
	if (adblockConfigCustomized())
		applyAdblockLists('Filter lists restored', false);
}

// Reload the active tab: the reload button, Ctrl+R and F5 (past the caches
// with `bypassCache`: Ctrl+Shift+R, Shift+F5, Ctrl+F5), and a shields or
// filter change that only takes effect on a fresh load. A no-op with no
// active tab (the shields pages open from a site, so there is one)
function reloadActiveTab({ bypassCache = false } = {}) {
	const tab = activeTab;
	if (!tab) return;
	stopGoing(tab); // the reload stays on the page the tab shows
	setStatus('Loading…');
	// the page's blocked count starts over on a reload, as on a navigation
	blockedCounts.set(tab.frame, 0);
	setLoading(tab, true);
	tab.frame.reload({ bypassCache }).then(
		(reloaded) => {
			if (!reloaded) setLoading(tab, false);
		},
		() => setLoading(tab, false),
	);
}

function shieldsShowBadge() {
	try {
		return UI_STORAGE.getItem(SHIELDS_BADGE_KEY) !== '0';
	} catch {
		return true;
	}
}
function setShieldsShowBadge(on) {
	try {
		UI_STORAGE.setItem(SHIELDS_BADGE_KEY, on ? '1' : '0');
	} catch {}
	syncShields();
}

// Whether the Advanced options section is expanded, remembered across popup
// opens (and reloads) in this page's own localStorage. Defaults to open.
function shieldsAdvancedOpen() {
	try {
		return UI_STORAGE.getItem(SHIELDS_ADVANCED_KEY) !== '0';
	} catch {
		return true;
	}
}
function setShieldsAdvancedOpen(on) {
	try {
		UI_STORAGE.setItem(SHIELDS_ADVANCED_KEY, on ? '1' : '0');
	} catch {}
}

// the '*' default shields entry (the baseline behind every site with no entry
// of its own): what the Global Settings rows read and write
function globalShields() {
	return controller.shields.get('*');
}
function setGlobalShield(patch) {
	controller.shields.set('*', patch);
	syncShields();
	syncJavascriptToggle();
	// the per-layer defaults (mode, HTTPS upgrade, cookies, fingerprint, block
	// scripts) take effect when a page is served, so reload the active tab so
	// its site, if it has no entry of its own, re-serves under the new defaults
	reloadActiveTab();
}

// a short status line at the foot of the page, cleared after a while
let shieldsPageStatusTimer = 0;
function setShieldsPageStatus(text, bad = false) {
	const line = shieldsPage.querySelector('.spStatus');
	if (!line) return;
	line.textContent = text;
	line.classList.toggle('bad', bad);
	line.classList.toggle('show', true);
	clearTimeout(shieldsPageStatusTimer);
	shieldsPageStatusTimer = setTimeout(() => {
		line.classList.remove('show');
	}, 6000);
}

// lightweight uBlock-syntax highlighting for the custom-filters editor: a
// coloured <pre> backdrop behind a transparent textarea (the caret and
// selection stay native). Comments, the cosmetic separators (##, #@#, #?#),
// network options after $, and @@ exceptions are tinted; everything else is
// plain. Cheap: one pass of small regexps per line, only on input.
function highlightFilters(text) {
	const esc = (s) => escapeHtml(s);
	return text
		.split('\n')
		.map((line) => {
			if (line === '') return '<span class="cmPlain"> </span>';
			const trimmed = line.trimStart();
			if (trimmed.startsWith('!') || trimmed.startsWith('# '))
				return `<span class="cmComment">${esc(line)}</span>`;
			// cosmetic rule: domains ## selector (or #@#, #?#, #$#)
			const cosmetic = line.match(/^(.*?)(#@?\$?\??#)(.*)$/);
			if (cosmetic)
				return (
					`<span class="cmDomain">${esc(cosmetic[1])}</span>` +
					`<span class="cmSep">${esc(cosmetic[2])}</span>` +
					`<span class="cmSelector">${esc(cosmetic[3])}</span>`
				);
			// network rule: optional @@ exception, a pattern, optional $options
			let html = '';
			let rest = line;
			if (rest.startsWith('@@')) {
				html += '<span class="cmException">@@</span>';
				rest = rest.slice(2);
			}
			const opt = rest.match(/^(.*?)(\$)([^$]*)$/);
			if (opt)
				html +=
					`<span class="cmPlain">${esc(opt[1])}</span>` +
					`<span class="cmSep">$</span>` +
					`<span class="cmOption">${esc(opt[3])}</span>`;
			else html += `<span class="cmPlain">${esc(rest)}</span>`;
			return html;
		})
		.join('\n');
}

// a monospace code editor: a line-number gutter and a textarea over a
// syntax-highlighted backdrop. Returns the textarea so callers can read it.
function buildFilterEditor(initial) {
	const wrap = element('div', 'cmEditor');
	const gutter = element('div', 'cmGutter');
	const area = element('div', 'cmArea');
	const pre = element('pre', 'cmHighlight');
	pre.setAttribute('aria-hidden', 'true');
	const code = element('code', 'cmCode');
	pre.append(code);
	const input = element('textarea', 'cmInput');
	input.spellcheck = false;
	input.autocapitalize = 'off';
	input.setAttribute('autocomplete', 'off');
	input.setAttribute('autocorrect', 'off');
	input.setAttribute(
		'aria-label',
		'Custom filters, one uBlock-syntax rule per line',
	);
	input.value = initial;
	area.append(pre, input);
	wrap.append(gutter, area);

	const sync = () => {
		code.innerHTML = highlightFilters(input.value);
		const lines = input.value.split('\n').length;
		let nums = '';
		for (let i = 1; i <= lines; i++) nums += `${i}\n`;
		gutter.textContent = nums;
	};
	let scrollRaf = 0;
	const scroll = () => {
		if (scrollRaf) return;
		scrollRaf = requestAnimationFrame(() => {
			scrollRaf = 0;
			const top = input.scrollTop;
			const left = input.scrollLeft;
			pre.scrollTop = top;
			pre.scrollLeft = left;
			gutter.scrollTop = top;
		});
	};
	input.addEventListener('input', sync);
	input.addEventListener('scroll', scroll);
	// a Tab inserts two spaces instead of leaving the editor
	input.addEventListener('keydown', (event) => {
		if (event.key !== 'Tab' || event.shiftKey) return;
		event.preventDefault();
		const start = input.selectionStart;
		const end = input.selectionEnd;
		input.value = `${input.value.slice(0, start)}  ${input.value.slice(end)}`;
		input.selectionStart = input.selectionEnd = start + 2;
		sync();
	});
	sync();
	wrap._input = input;
	return wrap;
}

// count the real filter rules in the editor text (non-blank, non-comment),
// for the honest "N rules" status
function countFilterRules(text) {
	return text.split('\n').filter((line) => {
		const t = line.trim();
		return t && !t.startsWith('!') && !t.startsWith('# ');
	}).length;
}

function buildFilterListsPage() {
	const defaults = controller.adblockDefaults
		? controller.adblockDefaults()
		: [];
	const blockerOff = defaults.length === 0;
	shieldsPage.dataset.view = 'filters';
	shieldsPage.innerHTML = `
		<div class="spHead">
			<button class="spBack" id="spBack" type="button" aria-label="Back">
				${shieldIcon('caret', 'shieldsIcon')}
			</button>
			<h2 class="spTitle" id="shieldsPageTitle">Content Filters</h2>
			<button class="spClose" id="spClose" type="button" aria-label="Close">×</button>
		</div>
		<div class="spBody">
			${
				blockerOff
					? `<div class="spCallout warn">The content blocker is off. Turn it on with the shield toggle beside the transport selector to edit and apply filter lists.</div>`
					: ''
			}
			<section class="spSection">
				<h3 class="spSectionTitle">Filter lists</h3>
				<p class="spSectionNote">Additional popular community lists. Note that enabling too many filters will degrade browsing speeds.</p>
				<div class="spListBox" id="spListBox"></div>
				<div class="spRowButtons">
					<button class="spBtn ghost" id="spShowFull" type="button">Show full list</button>
					<button class="spBtn ghost" id="spUpdate" type="button">Update lists</button>
				</div>
			</section>

			<section class="spSection">
				<h3 class="spSectionTitle">Add custom filter lists</h3>
				<p class="spSectionNote">Add additional lists created and maintained by your trusted community. Only subscribe to lists from entities you trust.</p>
				<p class="spSectionNote good">Lists are fetched through the proxy, so the list server never sees your address, only the wisp server's. A custom list is untrusted: it cannot run the trusted-* scriptlets that edit a page's cookies, storage or responses.</p>
				<div class="spAddRow">
					<input class="spInput" id="spCustomUrl" type="url" inputmode="url" placeholder="Enter filter list URL" aria-label="Filter list URL" />
					<button class="spBtn" id="spCustomAdd" type="button">Add</button>
				</div>
				<div class="spCustomList" id="spCustomList"></div>
			</section>

			<section class="spSection">
				<div class="spToggleRow">
					<div class="spRowText">
						<div class="spRowLabel">Developer mode</div>
						<div class="spRowSub">Allow adding custom filters and scriptlets.</div>
					</div>
					<input type="checkbox" class="shieldsToggle small" id="spDeveloper" ${adblockConfig.developer ? 'checked' : ''} aria-label="Developer mode" />
				</div>
			</section>

			<div id="spDevArea" class="${adblockConfig.developer ? '' : 'hidden'}">
				<section class="spSection">
					<h3 class="spSectionTitle">Create custom filters</h3>
					<p class="spSectionNote">Add custom filters you've created, one per line, in the field below. Be sure to use the Adblock filter syntax.</p>
					<div id="spEditorMount"></div>
					<div class="spRowButtons">
						<span class="spEditorStat" id="spEditorStat"></span>
						<button class="spBtn" id="spSaveFilters" type="button">Save changes</button>
					</div>
				</section>

				<section class="spSection">
					<h3 class="spSectionTitle">Custom scriptlets</h3>
					<p class="spSectionNote warn">Not available in STomp. Scriptlets run with the trusted-* powers that edit a page's cookies, storage and responses, so STomp never runs scriptlets a user typed. Only the maintained lists' own scriptlets run, and only from lists marked trusted.</p>
				</section>
			</div>

			<div class="spStatus" id="spStatus" aria-live="polite"></div>
		</div>`;

	// the filter-list rows: the eight defaults (checked unless unchecked) then
	// the optional community lists (checked only when the user added them)
	const box = shieldsPage.querySelector('#spListBox');
	const rowFor = (url, name, source, on, trusted) => {
		const row = element('label', 'spListRow');
		const check = element('input');
		check.type = 'checkbox';
		check.className = 'spCheck';
		check.checked = on;
		check.disabled = blockerOff;
		const text = element('span', 'spListText');
		const title = element('span', 'spListName', name);
		if (trusted) {
			const tag = element('span', 'spTag', 'trusted');
			title.append(' ', tag);
		}
		text.append(title, element('span', 'spListSource', source));
		row.append(check, text);
		return { row, check };
	};
	for (const list of defaults) {
		const on = !adblockConfig.off.includes(list.url);
		const { row, check } = rowFor(
			list.url,
			list.name || list.url,
			shortListUrl(list.url),
			on,
			list.trusted,
		);
		check.addEventListener('change', () => {
			adblockConfig.off = adblockConfig.off.filter((u) => u !== list.url);
			if (!check.checked) adblockConfig.off.push(list.url);
			persistAdblockConfig();
			applyAdblockLists();
		});
		box.append(row);
	}
	for (const opt of OPTIONAL_LISTS) {
		const on = adblockConfig.on.includes(opt.url);
		const { row, check } = rowFor(opt.url, opt.name, opt.source, on, false);
		check.addEventListener('change', () => {
			adblockConfig.on = adblockConfig.on.filter((u) => u !== opt.url);
			if (check.checked) adblockConfig.on.push(opt.url);
			persistAdblockConfig();
			applyAdblockLists();
		});
		box.append(row);
	}

	renderCustomLists();

	const editor = buildFilterEditor(adblockConfig.filters);
	shieldsPage.querySelector('#spEditorMount').append(editor);
	const editorInput = editor._input;
	const stat = shieldsPage.querySelector('#spEditorStat');
	const showStat = () => {
		const n = countFilterRules(editorInput.value);
		stat.textContent = n ? `${n} rule${n === 1 ? '' : 's'}` : 'No rules yet';
	};
	editorInput.addEventListener('input', showStat);
	showStat();

	shieldsPage
		.querySelector('#spBack')
		.addEventListener('click', backShieldsPage);
	shieldsPage
		.querySelector('#spClose')
		.addEventListener('click', closeShieldsPage);
	shieldsPage
		.querySelector('#spShowFull')
		.addEventListener('click', () =>
			setShieldsPageStatus(
				'STomp ships the eight default lists and these optional ones; a fuller catalogue is a later phase. Add any list by URL below.',
			),
		);
	shieldsPage.querySelector('#spUpdate').addEventListener('click', async () => {
		setShieldsPageStatus('Updating lists…');
		const result = await controller.refreshAdblockLists?.();
		if (result?.applied === 'live') {
			reloadActiveTab();
			setShieldsPageStatus(
				'Lists re-fetched and recompiled through the proxy; the page was reloaded.',
			);
		} else if (result?.applied === 'off')
			setShieldsPageStatus(
				'The content blocker is off; nothing to update.',
				true,
			);
	});
	shieldsPage
		.querySelector('#spDeveloper')
		.addEventListener('change', (event) => {
			adblockConfig.developer = event.target.checked;
			persistAdblockConfig();
			shieldsPage
				.querySelector('#spDevArea')
				.classList.toggle('hidden', !event.target.checked);
		});
	shieldsPage.querySelector('#spSaveFilters').addEventListener('click', () => {
		adblockConfig.filters = editorInput.value;
		persistAdblockConfig();
		applyAdblockLists('Custom filters saved');
	});
	const addInput = shieldsPage.querySelector('#spCustomUrl');
	const addList = () => {
		const url = addInput.value.trim();
		if (!url) return;
		let parsed;
		try {
			parsed = new URL(url);
		} catch {
			setShieldsPageStatus('That is not a valid URL.', true);
			return;
		}
		if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
			setShieldsPageStatus('A filter list must be an http(s) URL.', true);
			return;
		}
		if (
			adblockConfig.custom.some((e) => e.url === parsed.href) ||
			[...defaults, ...OPTIONAL_LISTS].some((l) => l.url === parsed.href)
		) {
			setShieldsPageStatus('That list is already in the list.', true);
			return;
		}
		adblockConfig.custom.push({ url: parsed.href });
		addInput.value = '';
		persistAdblockConfig();
		renderCustomLists();
		applyAdblockLists('Custom list added');
	};
	shieldsPage.querySelector('#spCustomAdd').addEventListener('click', addList);
	addInput.addEventListener('keydown', (event) => {
		if (event.key === 'Enter') {
			event.preventDefault();
			addList();
		}
	});
}

// the shortest readable form of a list URL for the grey source line
function shortListUrl(url) {
	try {
		const u = new URL(url);
		return u.hostname.replace(/^www\./, '') + u.pathname;
	} catch {
		return url;
	}
}

function renderCustomLists() {
	const box = shieldsPage.querySelector('#spCustomList');
	if (!box) return;
	box.replaceChildren();
	if (!adblockConfig.custom.length) return;
	for (const entry of adblockConfig.custom) {
		const row = element('div', 'spCustomRow');
		const text = element('span', 'spCustomUrlText', entry.url);
		const remove = element('button', 'spCustomRemove', '×');
		remove.type = 'button';
		remove.title = 'Remove';
		remove.setAttribute('aria-label', `Remove ${entry.url}`);
		remove.addEventListener('click', () => {
			adblockConfig.custom = adblockConfig.custom.filter(
				(e) => e.url !== entry.url,
			);
			persistAdblockConfig();
			renderCustomLists();
			applyAdblockLists('Custom list removed');
		});
		row.append(text, remove);
		box.append(row);
	}
}

// a native select styled like the panel's dropdowns, for the Global rows
function spSelect(id, value, options) {
	const sel = element('select', 'shieldsSelect spSelect');
	sel.id = id;
	for (const opt of options) {
		const o = element('option', null, opt.label);
		o.value = opt.v;
		if (opt.v === value) o.selected = true;
		sel.append(o);
	}
	return sel;
}

function buildGlobalPage() {
	const g = globalShields();
	shieldsPage.dataset.view = 'global';
	shieldsPage.innerHTML = `
		<div class="spHead">
			<h2 class="spTitle" id="shieldsPageTitle">Shields</h2>
			<button class="spClose" id="spClose" type="button" aria-label="Close">×</button>
		</div>
		<div class="spBody">
			<div class="spCallout">
				<div class="spCalloutTitle">Block trackers and ads which follow you across the web</div>
				<p>These are the default Shields settings. They apply to all websites unless you change something in the Shields panel on a particular site. Changing these won't affect your existing per-site settings.</p>
			</div>

			<div class="spRows">
				<div class="spSettingRow">
					<div class="spRowText"><div class="spRowLabel">Show the number of blocked items on the shields icon</div></div>
					<input type="checkbox" class="shieldsToggle small" id="spBadge" ${shieldsShowBadge() ? 'checked' : ''} aria-label="Show the number of blocked items on the shields icon" />
				</div>
				<div class="spSettingRow">
					<div class="spRowText"><div class="spRowLabel">Trackers &amp; ads blocking</div></div>
					<div class="spRowControl" id="spModeMount"></div>
				</div>
				<div class="spSettingRow">
					<div class="spRowText"><div class="spRowLabel">Upgrade connections to HTTPS</div></div>
					<div class="spRowControl" id="spHttpsMount"></div>
				</div>
				<div class="spSettingRow">
					<div class="spRowText"><div class="spRowLabel">Block scripts</div></div>
					<input type="checkbox" class="shieldsToggle small" id="spScripts" ${g.blockScripts ? 'checked' : ''} aria-label="Block scripts" />
				</div>
				<div class="spSettingRow">
					<div class="spRowText"><div class="spRowLabel">Block fingerprinting</div></div>
					<input type="checkbox" class="shieldsToggle small" id="spFp" ${g.blockFingerprinting !== false ? 'checked' : ''} aria-label="Block fingerprinting" />
				</div>
				<div class="spSettingRow">
					<div class="spRowText"><div class="spRowLabel">Block cookies</div></div>
					<div class="spRowControl" id="spCookiesMount"></div>
				</div>
				<div class="spSettingRow">
					<div class="spRowText">
						<div class="spRowLabel">Forget me when I close this site</div>
						<div class="spRowSub">Clears cookies, passkeys and other site data when you close a site.</div>
					</div>
					<input type="checkbox" class="shieldsToggle small" id="spForget" ${g.forget ? 'checked' : ''} aria-label="Forget me when I close this site" />
				</div>
				<button class="spSettingRow nav" id="spContentFiltering" type="button">
					<div class="spRowText"><div class="spRowLabel">Content filtering</div><div class="spRowSub">Filter lists and your own custom filters.</div></div>
					${shieldIcon('caret', 'shieldsIcon')}
				</button>
				<button class="spSettingRow nav" id="spPasskeys" type="button">
					<div class="spRowText"><div class="spRowLabel">Passkeys</div><div class="spRowSub">Passkeys saved in this browser for sites you visit through STomp.</div></div>
					${shieldIcon('caret', 'shieldsIcon')}
				</button>
			</div>

			<div class="spStatus" id="spStatus" aria-live="polite"></div>
		</div>`;

	shieldsPage.querySelector('#spModeMount').append(
		spSelect('spMode', g.mode, [
			{ v: 'aggressive', label: 'Aggressive' },
			{ v: 'standard', label: 'Standard' },
			{ v: 'allow', label: 'Allow all trackers & ads' },
		]),
	);
	shieldsPage.querySelector('#spHttpsMount').append(
		spSelect('spHttps', g.httpsUpgrade, [
			{ v: 'strict', label: 'Only connect with HTTPS' },
			{ v: 'upgrade', label: 'Upgrade connections to HTTPS' },
			{ v: 'off', label: "Don't upgrade connections" },
		]),
	);
	shieldsPage.querySelector('#spCookiesMount').append(
		spSelect('spCookies', g.cookies, [
			{ v: 'all', label: 'Block all cookies' },
			{ v: 'third-party', label: 'Block third-party cookies' },
			{ v: 'allow', label: 'Allow all cookies' },
		]),
	);

	const q = (sel) => shieldsPage.querySelector(sel);
	q('#spClose').addEventListener('click', closeShieldsPage);
	q('#spBadge').addEventListener('change', (e) =>
		setShieldsShowBadge(e.target.checked),
	);
	q('#spMode').addEventListener('change', (e) =>
		setGlobalShield({ mode: e.target.value }),
	);
	q('#spHttps').addEventListener('change', (e) =>
		setGlobalShield({ httpsUpgrade: e.target.value }),
	);
	q('#spScripts').addEventListener('change', (e) =>
		setGlobalShield({ blockScripts: e.target.checked }),
	);
	q('#spFp').addEventListener('change', (e) =>
		setGlobalShield({ blockFingerprinting: e.target.checked }),
	);
	q('#spCookies').addEventListener('change', (e) =>
		setGlobalShield({ cookies: e.target.value }),
	);
	q('#spForget').addEventListener('change', (e) =>
		setGlobalShield({ forget: e.target.checked }),
	);
	q('#spContentFiltering').addEventListener('click', () =>
		openShieldsPage('filters', 'global'),
	);
	q('#spPasskeys').addEventListener('click', () =>
		openShieldsPage('passkeys', 'global'),
	);
}

// The Passkeys page (Global Settings > Passkeys): the passkeys the service
// worker holds for proxied sites (docs/passkeys.md), one section per relying
// party id, each passkey with a Delete button and each site with Delete all.
// The labels name the account and the site, so a delete asks nothing more.
// After a delete the list is read again and the focus moves to the passkey
// (or site) that took the deleted one's place, else to the back arrow.
const passkeyDate = (ms) =>
	new Date(ms).toLocaleDateString(undefined, {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
	});

/** every passkey the controller holds, or none when it has no passkeys */
async function listPasskeys() {
	if (!controller?.passkeys?.list) return [];
	const list = await controller.passkeys.list();
	return Array.isArray(list) ? list : [];
}

function buildPasskeysPage() {
	shieldsPage.dataset.view = 'passkeys';
	shieldsPage.innerHTML = `
		<div class="spHead">
			<button class="spBack" id="spBack" type="button" aria-label="Back">
				${shieldIcon('caret', 'shieldsIcon')}
			</button>
			<h2 class="spTitle" id="shieldsPageTitle">Passkeys</h2>
			<button class="spClose" id="spClose" type="button" aria-label="Close">×</button>
		</div>
		<div class="spBody">
			<p class="spSectionNote">Passkeys STomp saved in this browser for the sites you visit through it. They are not synced. Deleting one here does not remove it from your account on the site.</p>
			<div id="spPasskeyList" aria-busy="true"></div>
			<div class="spStatus" id="spStatus" aria-live="polite"></div>
		</div>`;
	shieldsPage
		.querySelector('#spBack')
		.addEventListener('click', backShieldsPage);
	shieldsPage
		.querySelector('#spClose')
		.addEventListener('click', closeShieldsPage);
	renderPasskeys();
}

let passkeysRender = 0;
/**
 * Fill the Passkeys page from the controller. `focus` says where the focus
 * goes once it is drawn: `{ passkey: i }` the i-th Delete button (or the
 * last), `{ site: i }` the i-th site's first one (or the last site's).
 */
async function renderPasskeys(focus = null) {
	const render = ++passkeysRender;
	let list = [];
	let failed = false;
	try {
		list = await listPasskeys();
	} catch {
		failed = true;
	}
	const box = shieldsPage.querySelector('#spPasskeyList');
	// the page moved on (or a newer render started) while the list was read
	if (render !== passkeysRender || !box) return;
	box.replaceChildren();
	box.removeAttribute('aria-busy');
	if (failed) setShieldsPageStatus('Could not read the passkeys.', true);

	const sites = new Map();
	for (const key of list) {
		const site = String(key.rpId ?? '');
		if (!sites.has(site)) sites.set(site, []);
		sites.get(site).push(key);
	}
	if (!sites.size) {
		box.append(element('p', 'spSectionNote', 'No passkeys saved.'));
	}
	const order = [...sites.keys()].sort((a, b) => a.localeCompare(b));
	for (const site of order) {
		const keys = sites
			.get(site)
			.sort(
				(a, b) =>
					String(a.userName ?? '').localeCompare(String(b.userName ?? '')) ||
					(a.created ?? 0) - (b.created ?? 0),
			);
		const section = element('section', 'spSection');
		section.dataset.site = site;
		const title = element('h3', 'spSectionTitle', site);
		title.dir = 'ltr';
		const rows = element('div', 'spCustomList');
		for (const key of keys) {
			const name = key.userName || key.userDisplayName || 'Unnamed account';
			const row = element('div', 'spCustomRow');
			const text = element('div', 'spRowText');
			text.append(element('div', 'spListName', name));
			if (key.userDisplayName && key.userDisplayName !== name)
				text.append(element('div', 'spListSource', key.userDisplayName));
			text.append(
				element(
					'div',
					'spListSource',
					`Created ${passkeyDate(key.created)} · ${
						key.lastUsed == null
							? 'Not used yet'
							: `Last used ${passkeyDate(key.lastUsed)}`
					}`,
				),
			);
			const remove = element('button', 'spBtn ghost', 'Delete');
			remove.type = 'button';
			remove.dataset.passkey = key.id;
			remove.setAttribute(
				'aria-label',
				`Delete the passkey for ${name} on ${site}`,
			);
			remove.addEventListener('click', async () => {
				const at = [...box.querySelectorAll('[data-passkey]')].indexOf(remove);
				let deleted = false;
				try {
					deleted = await controller.passkeys.delete(key.id);
				} catch {
					// said below, as not deleted
				}
				setShieldsPageStatus(
					deleted
						? `Deleted the passkey for ${name} on ${site}.`
						: `Could not delete the passkey for ${name} on ${site}.`,
					!deleted,
				);
				renderPasskeys({ passkey: at });
			});
			row.append(text, remove);
			rows.append(row);
		}
		const buttons = element('div', 'spRowButtons');
		const clear = element('button', 'spBtn ghost', 'Delete all');
		clear.type = 'button';
		clear.setAttribute(
			'aria-label',
			`Delete all ${keys.length} passkey${keys.length === 1 ? '' : 's'} for ${site}`,
		);
		clear.addEventListener('click', async () => {
			const at = [...box.querySelectorAll('section[data-site]')].indexOf(
				section,
			);
			let cleared = true;
			try {
				await controller.passkeys.clear(site);
			} catch {
				cleared = false;
			}
			setShieldsPageStatus(
				cleared
					? `Deleted the passkeys for ${site}.`
					: `Could not delete the passkeys for ${site}.`,
				!cleared,
			);
			renderPasskeys({ site: at });
		});
		buttons.append(clear);
		section.append(title, rows, buttons);
		box.append(section);
	}

	if (!focus) return;
	let target = null;
	if (focus.passkey !== undefined) {
		const all = box.querySelectorAll('[data-passkey]');
		target = all[Math.min(focus.passkey, all.length - 1)];
	} else if (focus.site !== undefined) {
		const all = box.querySelectorAll('section[data-site]');
		target =
			all[Math.min(focus.site, all.length - 1)]?.querySelector(
				'[data-passkey]',
			);
	}
	(target ?? shieldsPage.querySelector('#spBack')).focus();
}

// which page opened this one, so the Filter Lists back arrow returns to Global
// Settings when that is where it came from, else closes
let shieldsPageFrom = null;
let shieldsPageOpener = null;

// what the open page made inert: everything else in the body (the tab
// manager and the navigation bar too, not only the page under it), so the
// focus stays in the dialog
let shieldsPageInert = [];

function openShieldsPage(view, from = null) {
	// no menu or popup stays behind the dialog (a menu's Manage extension)
	closePopovers();
	shieldsPageFrom = from;
	if (!shieldsPageOpener) shieldsPageOpener = document.activeElement;
	if (view === 'global') buildGlobalPage();
	else if (view === 'passkeys') buildPasskeysPage();
	else if (view === 'about') buildAboutPage();
	else if (view === 'settings') buildSettingsPage();
	else if (view === 'connection') buildConnectionPage();
	else if (view === 'extensions') buildExtensionsPage();
	else if (view === 'passwords') buildVaultPage();
	else buildFilterListsPage();
	if (!shieldsPageOpen()) {
		shieldsPageInert = [...document.body.children].filter(
			(element) =>
				element !== shieldsPage &&
				element !== shieldsPageScrim &&
				!element.inert,
		);
		for (const element of shieldsPageInert) element.inert = true;
	}
	shieldsPage.classList.remove('hidden');
	shieldsPage.setAttribute('aria-hidden', 'false');
	shieldsPageScrim.classList.remove('hidden');
	shieldsPage.scrollTop = 0;
	(shieldsPage.querySelector('.spClose') || shieldsPage).focus();
}

function backShieldsPage() {
	const view = shieldsPage.dataset.view;
	if (shieldsPageFrom !== 'global') return closeShieldsPage();
	openShieldsPage('global');
	// back on Global Settings at the row that opened the Passkeys page
	if (view === 'passkeys') shieldsPage.querySelector('#spPasskeys')?.focus();
}

function closeShieldsPage() {
	shieldsPage.classList.add('hidden');
	shieldsPage.setAttribute('aria-hidden', 'true');
	shieldsPageScrim.classList.add('hidden');
	for (const element of shieldsPageInert) element.inert = false;
	shieldsPageInert = [];
	shieldsPageFrom = null;
	const opener = shieldsPageOpener;
	shieldsPageOpener = null;
	if (opener && opener.isConnected) opener.focus();
}

const shieldsPageOpen = () => !shieldsPage.classList.contains('hidden');

shieldsPageScrim.addEventListener('click', closeShieldsPage);
addEventListener(
	'keydown',
	(event) => {
		if (!shieldsPageOpen()) return;
		// Tab goes round the dialog's controls, never out of it to the
		// browser's own (everything else in the page is inert)
		if (event.key === 'Tab') {
			const controls = [
				...shieldsPage.querySelectorAll(
					'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
				),
			].filter(
				(control) => !control.disabled && control.getClientRects().length,
			);
			// (from outside it, a sheet over it, the browser's order is right)
			const end = event.shiftKey ? controls[0] : controls.at(-1);
			if (!end || document.activeElement !== end) return;
			event.preventDefault();
			(event.shiftKey ? controls.at(-1) : controls[0]).focus();
			return;
		}
		// (a popover in front of it closes first)
		if (event.key !== 'Escape' || popoverStack.length) return;
		if (
			['filters', 'passkeys'].includes(shieldsPage.dataset.view) &&
			shieldsPageFrom === 'global'
		)
			backShieldsPage();
		else closeShieldsPage();
		event.stopImmediatePropagation();
	},
	true,
);

// the detail views and the panel's own popovers are placeholders in phase 1
function shieldsComingSoon(title) {
	const back = shieldsPanel.dataset.host;
	shieldsPanel.classList.remove('down');
	shieldsPanel.innerHTML = `
		<div class="shieldsHead">
			<button class="shieldsMore" id="shBack" aria-label="Back" style="transform:rotate(180deg)">${shieldIcon('caret', 'shieldsIcon')}</button>
			<span class="shieldsDomain" dir="ltr" style="grid-column:2">${escapeHtml(title)}</span>
		</div>
		<div class="shieldsReport">Coming in a later phase.</div>`;
	shieldsPanel.querySelector('#shBack').addEventListener('click', () => {
		buildShieldsPanel(back);
		playShieldsNav('back');
	});
}

/**
 * A popover under a button (the Shields panel, the menus, an extension's
 * popup): `panel` (a .popover) over `scrim` (a .popoverScrim), which covers
 * the window, the proxied page's frames included, and takes the press
 * outside it. It fades in when it opens and is gone at once when it closes,
 * however it closes (its button again, a press outside, Escape, an item
 * chosen, the window losing focus, another tab): the global .hidden, so
 * nothing of it is left to see, click or focus. The focus goes back to its
 * button when it was in the popover. `onClose` hears each close (an
 * extension's popup unloads then); `onOutside` hears a press on its scrim
 * once it has closed (`event`, for what was under it); `place` puts it
 * somewhere else than under its button's right edge (given the button's
 * box).
 *
 * One at a time, as Chrome's menus and bubbles are: opening one closes the
 * others, except the one its button is in (an extension's menu from a row
 * of the extensions list keeps the list), and it is put in front of that
 * one, its scrim too. So the open ones are a chain, the front one last in
 * `popoverStack`: closing one closes those in front of it, Escape closes
 * the front one before anything else sees the key, and a press outside
 * the front one closes it (and the ones behind it, where the press is
 * outside them too). A press on a scrim is that scrim's only: the click
 * does nothing else, and a right click there opens the menu of what is
 * under it (an extension's button) rather than the browser's.
 */
const popoverStack = [];
/** the z-index of the first popover's scrim; its panel is one more, and each one in front three more (its submenu between) */
const POPOVER_Z = 60;
/** the same over the settings dialog (.shieldsPage, 63, and its sheets, 64) */
const POPOVER_OVER_DIALOG_Z = 65;
/** whether listenPopovers() has run */
let popoversHeard = false;

function popover(
	panel,
	scrim,
	{ onClose = null, onOutside = null, place = null } = {},
) {
	let anchor = null;
	let resizeRaf = 0;
	const isOpen = () => !panel.classList.contains('hidden');
	const position = (preReadRect = null) => {
		const rect = preReadRect || anchor.getBoundingClientRect();
		if (place) return place(rect);
		const panelHeight = panel.offsetHeight || 0;
		const rawTop = rect.bottom + 4;
		const maxTop = Math.max(8, innerHeight - panelHeight - 8);
		const nextTop = `${Math.round(Math.max(8, Math.min(rawTop, maxTop)))}px`;
		const nextRight = `${Math.max(8, Math.round(innerWidth - rect.right))}px`;
		if (panel.style.top !== nextTop) panel.style.top = nextTop;
		if (panel.style.left !== 'auto') panel.style.left = 'auto';
		if (panel.style.right !== nextRight) panel.style.right = nextRight;
	};
	const self = { panel, scrim, onOutside, isOpen };
	self.open = (button) => {
		for (const other of [...popoverStack].reverse())
			if (other !== self && !other.panel.contains(button)) other.close();
		anchor?.setAttribute('aria-expanded', 'false');
		anchor = button;
		const at = popoverStack.indexOf(self);
		if (at >= 0) popoverStack.splice(at, 1);
		popoverStack.push(self);
		// Read anchor geometry before mutating panel/scrim styles to avoid forced reflows
		const rect = button.getBoundingClientRect();
		// over a settings dialog open under it too (an extension's shortcut
		// or action.openPopup() while the Extensions page shows), which made
		// everything else inert
		const z =
			(shieldsPageOpen() ? POPOVER_OVER_DIALOG_Z : POPOVER_Z) +
			3 * (popoverStack.length - 1);
		const zStr = String(z);
		const zPanelStr = String(z + 1);
		if (scrim.style.zIndex !== zStr) scrim.style.zIndex = zStr;
		if (panel.style.zIndex !== zPanelStr) panel.style.zIndex = zPanelStr;
		scrim.inert = false;
		panel.inert = false;
		panel.classList.remove('hidden');
		position(rect);
		panel.setAttribute('aria-hidden', 'false');
		scrim.classList.remove('hidden');
		button.setAttribute('aria-expanded', 'true');
	};
	self.close = () => {
		const at = popoverStack.indexOf(self);
		if (at >= 0) {
			for (const above of popoverStack.slice(at + 1).reverse()) above.close();
			popoverStack.splice(at, 1);
		}
		if (!isOpen()) return;
		const inside = panel.contains(document.activeElement);
		panel.classList.add('hidden');
		panel.setAttribute('aria-hidden', 'true');
		scrim.classList.add('hidden');
		anchor.setAttribute('aria-expanded', 'false');
		if (inside && anchor.isConnected) anchor.focus();
		onClose?.();
	};
	// a right click on the scrim: the menu of what is under it, not the
	// browser's (Chrome opens the button's menu with one press)
	scrim.addEventListener('contextmenu', (event) => {
		event.preventDefault();
		const stack = document.elementsFromPoint
			? document.elementsFromPoint(event.clientX, event.clientY)
			: [document.elementFromPoint(event.clientX, event.clientY)].filter(
					Boolean,
				);
		const under = stack.find((el) => !el.closest('.popoverScrim'));
		if (!under || under.closest('iframe')) return;
		under.dispatchEvent(new MouseEvent('contextmenu', event));
	});
	addEventListener('resize', () => {
		if (!isOpen() || resizeRaf) return;
		resizeRaf = requestAnimationFrame(() => {
			resizeRaf = 0;
			if (isOpen()) position();
		});
	});
	if (!popoversHeard) {
		// (made with the first popover, after the submenus' keys: Escape
		// closes an open submenu alone)
		popoversHeard = true;
		listenPopovers();
	}
	return self;
}

/** every popover closed (the window lost focus, another tab, a settings page) */
function closePopovers() {
	popoverStack[0]?.close();
	closeSubmenu();
}

/**
 * What closes the popovers, wherever it happens: a press outside the front
 * one (by a mouse as it goes down, as Chrome's menus close; by a finger or
 * a pen as it clicks, so the tap does not reach what was under the scrim),
 * Escape, the window losing the focus or going hidden. A press in the
 * proxied page's frame or an extension's popup is on a scrim (it covers
 * them), so it is heard here too.
 */
function listenPopovers() {
	const press = (event) => {
		const touch = event.pointerType === 'touch' || event.pointerType === 'pen';
		if ((event.type === 'click') !== touch || !popoverStack.length) return;
		const target = event.target;
		while (popoverStack.length) {
			const front = popoverStack[popoverStack.length - 1];
			if (front.panel.contains(target) || subMenu.contains(target)) return;
			front.close();
			if (target === front.scrim) return front.onOutside?.(event);
		}
	};
	addEventListener('pointerdown', press, true);
	addEventListener('click', press, true);
	addEventListener(
		'keydown',
		(event) => {
			if (event.key !== 'Escape' || !popoverStack.length) return;
			const front = popoverStack[popoverStack.length - 1];
			if (
				front.panel === shieldsPanel &&
				shieldsPanel.querySelector('.shieldsDropList:not([hidden])')
			) {
				const openBtn = shieldsPanel.querySelector(
					'.shieldsDropBtn[aria-expanded="true"]',
				);
				closeAllDrops();
				openBtn?.focus();
				event.preventDefault();
				event.stopImmediatePropagation();
				return;
			}
			front.close();
			event.stopImmediatePropagation();
		},
		true,
	);
	// (the focus going into a frame of this page blurs the window too: an
	// extension's popup takes it when it shows; opening a native <select>
	// dropdown in a submenu can also blur the window on desktop Chrome)
	addEventListener('blur', () =>
		setTimeout(() => {
			if (document.hasFocus() || !popoverStack.length) return;
			if (workerModeSwitching || remoteModeSwitching || torSwitching) return;
			const active = document.activeElement;
			if (
				subMenuOpen() &&
				subMenuOwner?.id === 'menuProxy' &&
				active?.tagName === 'IFRAME'
			)
				return;
			if (
				(active?.tagName === 'IFRAME' || active?.tagName === 'SELECT') &&
				(subMenu.contains(active) ||
					popoverStack.some((open) => open.panel.contains(active)))
			)
				return;
			closePopovers();
		}),
	);
	document.addEventListener('visibilitychange', () => {
		if (document.hidden) closePopovers();
	});
}

// A menu item's submenu (the menu's Proxy, Extensions and Themes, an
// extension's site access and its own items' children): beside its item,
// over the menu. Hovering a submenu trigger (non-touch) opens its submenu
// automatically, with ~220ms hover-intent / diagonal-path grace when moving
// onto non-submenu sibling rows; moving into the submenu or another submenu
// trigger cancels the close timer immediately. Click, touch, and keyboard
// navigation (ArrowRight, ArrowLeft, Escape) are preserved.
const subMenu = element('div', 'popover pmMenu extSubmenu hidden');
subMenu.setAttribute('role', 'menu');
subMenu.setAttribute('aria-hidden', 'true');
document.body.append(subMenu);
/** each submenu item's rows, made when it opens */
const submenuBuilders = new WeakMap();
const watchedSubmenuParents = new WeakSet();
const SUBMENU_CLOSE_DELAY_MS = 220;
let subMenuOwner = null;
let subMenuCloseTimer = 0;
let subMenuHoverPendingClick = null;
let subMenuHoverOpenedAt = 0;
const subMenuOpen = () => !subMenu.classList.contains('hidden');
const submenuRows = () =>
	[...subMenu.querySelectorAll('.pmMenuItem, .proxyMenuControl')].filter(
		(item) => !item.disabled && !item.hidden,
	);
function cancelSubmenuClose() {
	if (subMenuCloseTimer) {
		clearTimeout(subMenuCloseTimer);
		subMenuCloseTimer = 0;
	}
}
function scheduleSubmenuClose() {
	cancelSubmenuClose();
	if (!subMenuOpen()) return;
	subMenuCloseTimer = setTimeout(() => {
		subMenuCloseTimer = 0;
		if (!subMenuOpen()) return;
		if (subMenu.contains(document.activeElement)) return;
		try {
			if (subMenu.matches(':hover') || subMenuOwner?.matches(':hover')) return;
		} catch {}
		closeSubmenu();
	}, SUBMENU_CLOSE_DELAY_MS);
}
subMenu.addEventListener('pointerenter', (event) => {
	if (event.pointerType === 'touch') return;
	cancelSubmenuClose();
});
subMenu.addEventListener(
	'pointerdown',
	(event) => {
		if (event.target?.closest?.('#proxySettings')) cancelSubmenuClose();
	},
	true,
);
subMenu.addEventListener(
	'click',
	(event) => {
		if (event.target?.closest?.('#proxySettings')) cancelSubmenuClose();
	},
	true,
);
subMenu.addEventListener('pointerleave', (event) => {
	if (event.pointerType === 'touch') return;
	if (!subMenu.contains(document.activeElement)) scheduleSubmenuClose();
});
// its menu closing (a choice, Tab, a click outside) closes it too
const subMenuParent = new MutationObserver(() => {
	if (subMenuOwner?.closest('.popover')?.classList.contains('hidden'))
		closeSubmenu();
});

function watchSubmenuParent(parent) {
	if (!parent || watchedSubmenuParents.has(parent)) return;
	watchedSubmenuParents.add(parent);
	parent.addEventListener('pointerover', (event) => {
		if (event.pointerType === 'touch' || !subMenuOpen()) return;
		const row = event.target?.closest?.('.pmMenuItem, [role="menuitem"]');
		if (!row || !parent.contains(row)) return;
		if (submenuBuilders.has(row) || row === subMenuOwner) {
			cancelSubmenuClose();
			return;
		}
		if (!subMenu.contains(document.activeElement)) scheduleSubmenuClose();
	});
	parent.addEventListener('pointerleave', (event) => {
		if (event.pointerType === 'touch' || !subMenuOpen()) return;
		if (!subMenu.contains(document.activeElement)) scheduleSubmenuClose();
	});
}

/** make `owner` a submenu's item: `build` gives the submenu's rows */
function submenuItem(owner, build) {
	submenuBuilders.set(owner, build);
	owner.setAttribute('aria-haspopup', 'menu');
	owner.setAttribute('aria-expanded', 'false');
	owner.insertAdjacentHTML(
		'beforeend',
		shieldIcon('submenuArrow', 'shieldsIcon pmSubmenuArrow'),
	);
	owner.addEventListener('pointerenter', (event) => {
		if (event.pointerType === 'touch') return;
		cancelSubmenuClose();
		if (subMenuOwner !== owner || !subMenuOpen()) {
			openSubmenu(owner);
			subMenuHoverPendingClick = owner;
			subMenuHoverOpenedAt = Date.now();
		}
	});
	owner.addEventListener('pointerleave', (event) => {
		if (event.pointerType === 'touch') return;
		if (subMenuOwner === owner && subMenuOpen()) {
			if (!subMenu.contains(document.activeElement)) scheduleSubmenuClose();
		}
	});
	owner.addEventListener('click', () => {
		if (
			subMenuHoverPendingClick === owner &&
			Date.now() - subMenuHoverOpenedAt < 600
		) {
			subMenuHoverPendingClick = null;
			if (!subMenuOpen()) openSubmenu(owner);
			return;
		}
		subMenuHoverPendingClick = null;
		if (subMenuOwner === owner && subMenuOpen()) closeSubmenu();
		else openSubmenu(owner);
	});
}

function openSubmenu(owner) {
	cancelSubmenuClose();
	if (subMenuOwner === owner && subMenuOpen()) return;
	closeSubmenu();
	const build = submenuBuilders.get(owner);
	if (!build || owner.disabled) return;
	const parent = owner.closest('.popover');
	// Read owner rect before mutating submenu DOM to avoid extra forced reflow
	const ownerBox = owner.getBoundingClientRect();
	subMenuOwner = owner;
	owner.setAttribute('aria-expanded', 'true');
	subMenu.replaceChildren(...build());
	// in front of its menu, under a popover in front of that one
	const nextZ = String((Number(parent?.style.zIndex) || 61) + 1);
	if (subMenu.style.zIndex !== nextZ) subMenu.style.zIndex = nextZ;
	subMenu.inert = false;
	subMenu.classList.remove('hidden');
	subMenu.setAttribute('aria-hidden', 'false');
	placeSubmenu(ownerBox);
	if (parent) {
		watchSubmenuParent(parent);
		subMenuParent.observe(parent, {
			attributes: true,
			attributeFilter: ['class'],
		});
	}
}

const subMenuSizeCache = new Map();
function isDynamicSubmenu(id) {
	return (
		id === 'menuAccount' ||
		id === 'menuPasswords' ||
		id === 'menuExtensions' ||
		id === 'menuThemes' ||
		id === 'menuTorCircuit' ||
		id === 'menuProxy'
	);
}
addEventListener('resize', () => {
	subMenuSizeCache.clear();
});

/** beside its item, on the side with room; under it where neither side has room (a phone) */
function placeSubmenu(preReadBox = null, forceMeasure = false) {
	const box = preReadBox || subMenuOwner.getBoundingClientRect();
	const dynamicOwner = subMenuOwner ? isDynamicSubmenu(subMenuOwner.id) : false;
	let size =
		!forceMeasure && !dynamicOwner && subMenuOwner
			? subMenuSizeCache.get(subMenuOwner)
			: null;
	if (!size) {
		const subRect = subMenu.getBoundingClientRect();
		size = { width: subRect.width, height: subRect.height };
		if (subMenuOwner && !dynamicOwner && size.width > 0 && size.height > 0)
			subMenuSizeCache.set(subMenuOwner, size);
	}
	const { width, height } = size;
	let left = box.right;
	let top = box.top - 6;
	if (box.right + width + 8 > innerWidth) left = box.left - width;
	if (left < 8) {
		left = Math.min(innerWidth - width - 8, box.right - width);
		top = box.bottom + 2;
	}
	const nextLeft = `${Math.round(Math.max(8, left))}px`;
	const nextTop = `${Math.round(Math.max(8, Math.min(innerHeight - height - 8, top)))}px`;
	if (subMenu.style.right !== 'auto') subMenu.style.right = 'auto';
	if (subMenu.style.left !== nextLeft) subMenu.style.left = nextLeft;
	if (subMenu.style.top !== nextTop) subMenu.style.top = nextTop;
}

/** its rows made again (what they show changed), the focus kept on the same row */
function refreshSubmenu() {
	if (!subMenuOpen()) return;
	const rows = submenuRows();
	const at = rows.indexOf(document.activeElement);
	subMenu.replaceChildren(...submenuBuilders.get(subMenuOwner)());
	placeSubmenu(null, true);
	if (at >= 0) submenuRows()[Math.min(at, submenuRows().length - 1)]?.focus();
}

function closeSubmenu() {
	cancelSubmenuClose();
	subMenuHoverPendingClick = null;
	subMenuHoverOpenedAt = 0;
	if (!subMenuOpen()) return;
	subMenuParent.disconnect();
	const inside = subMenu.contains(document.activeElement);
	// The native Proxy controls retain their IDs, state and event listeners
	// between openings. Keep them in the document for boot and other settings.
	if (subMenuOwner?.id === 'menuProxy')
		$('proxySettingsStore').append($('proxySettings'));
	subMenu.classList.add('hidden');
	subMenu.setAttribute('aria-hidden', 'true');
	subMenuOwner?.setAttribute('aria-expanded', 'false');
	if (inside && subMenuOwner?.isConnected) subMenuOwner.focus();
	subMenuOwner = null;
}

addEventListener(
	'keydown',
	(event) => {
		const focused = document.activeElement;
		if (event.key === 'ArrowRight' && submenuBuilders.has(focused)) {
			event.preventDefault();
			event.stopImmediatePropagation();
			openSubmenu(focused);
			submenuRows()[0]?.focus();
			return;
		}
		if (!subMenuOpen()) return;
		const inside = subMenu.contains(focused);
		const isEditable =
			focused &&
			(focused.tagName === 'INPUT' ||
				focused.tagName === 'TEXTAREA' ||
				focused.isContentEditable);
		if (
			event.key === 'Escape' ||
			(inside && event.key === 'ArrowLeft' && !isEditable)
		) {
			event.preventDefault();
			event.stopImmediatePropagation();
			const owner = subMenuOwner;
			closeSubmenu();
			owner?.focus();
			return;
		}
		if (!inside) return;
		if (subMenu.querySelector('.vaultSubPanel')) {
			// Vault submenus contain full forms and interactive tabs; let native
			// keyboard navigation and text editing work unobstructed.
			return;
		}
		const rows = submenuRows();
		const at = rows.indexOf(focused);
		if (event.key === 'Tab') {
			const next = at + (event.shiftKey ? -1 : 1);
			if (next >= 0 && next < rows.length) {
				event.preventDefault();
				rows[next].focus();
			} else {
				closeSubmenu();
				popoverStack.at(-1)?.close();
			}
			event.stopImmediatePropagation();
			return;
		}
		// Select's arrows change the actual transport option, rather than
		// moving the focus to another menu row.
		if (focused.tagName === 'SELECT' && /^(ArrowUp|ArrowDown)$/.test(event.key))
			return;
		const next = {
			ArrowDown: (at + 1) % rows.length,
			ArrowUp: (at <= 0 ? rows.length : at) - 1,
			Home: 0,
			End: rows.length - 1,
		}[event.key];
		// (Enter and Space choose the row; Tab is the menu's)
		if (next === undefined) return;
		event.preventDefault();
		event.stopImmediatePropagation();
		rows[next]?.focus();
	},
	true,
);

const shieldsPopover = popover(shieldsPanel, shieldsScrim);
const closeShields = shieldsPopover.close;
const shieldsOpen = shieldsPopover.isOpen;

/** `anchor`: what the panel opens under (the menu's button on a phone's bar) */
function openShields(anchor = shieldsButton) {
	const host = activeHost();
	if (!host) return;
	if (!controller.shields.has(host))
		controller.shields.set(host, SHIELDS_FORCED_DOWN ? { enabled: false } : {});
	shieldsPanel.dataset.host = host;
	// clear any leftover view-swap class so reopening plays only the panel-in
	// animation, not a stale per-child one
	shieldsPanel.classList.remove('shAnimFwd', 'shAnimBack');
	buildShieldsPanel(host);
	shieldsPopover.open(anchor);
}

shieldsButton.addEventListener('click', () => {
	if (shieldsOpen()) closeShields();
	else openShields();
});

// ---- Download: offline.html -------------------------------------------------
// The home page's Download, left of Fork us on GitHub, saves powerMouse as
// one HTML file (offline.html, scripts/build-offline.mjs) that runs from the
// user's disk through the wisp server this page uses. The file comes from
// this deployment's /offline.html (demo/server.js), or from where a host that
// vendors the UI names it as STOMP_ASSETS.offline: a URL, which may be
// another origin's (stomp.fracit.al's answers any origin), or a name of
// DIRECTORY's as the service worker's is. The wisp server the file was built
// with is JSON in one element at the top of its head, and this page's
// direct one (directRelayURL()) takes its place there; nothing else of this
// page or its profile goes in. The file has Tor mode of its own (its
// client runs in a worker of the file's page), over that wisp server too.
const OFFLINE_FILE = ASSETS.offline
	? new URL(ASSETS.offline, new URL(DIRECTORY, location.href)).href
	: '/offline.html';
// (the element's id is built from char codes so neither this script inlined
// into the saved file nor a deployment's build-time word renamer turns it
// into another name)
const OFFLINE_WISP = new RegExp(
	`(<script type="application/json" id="${String.fromCharCode(112, 109, 45, 119, 105, 115, 112)}">)[^<]*(</script>)`,
);

/** offline.html as this deployment serves it, with this page's wisp server */
async function offlineWithRelay() {
	const response = await fetch(OFFLINE_FILE, { cache: 'no-cache' });
	if (!response.ok) throw new Error(`${OFFLINE_FILE}: ${response.status}`);
	const text = await response.text();
	if (!OFFLINE_WISP.test(text))
		throw new Error(`${OFFLINE_FILE} names no wisp server to change`);
	const wisp = new URL(directRelayURL(), location.href).href;
	return text.replace(
		OFFLINE_WISP,
		(whole, open, close) =>
			`${open}${JSON.stringify(wisp).replaceAll('<', '\\u003c')}${close}`,
	);
}

(() => {
	const link = $('offlineDownload');
	if (!link) return;
	// offline.html itself: it is the file, and Settings names its wisp server
	if (OFFLINE) {
		link.hidden = true;
		return;
	}
	link.href = OFFLINE_FILE;
	const label = [...link.querySelector('.git').childNodes].find(
		(node) => node.nodeType === Node.TEXT_NODE && node.data.trim(),
	);
	let saving = false;
	// every click saves it, a middle or modified one too: the file as it is
	// served names another wisp server, and a link of another origin would
	// open in the proxy (proxyLink)
	const save = async (event) => {
		if (event.type === 'auxclick' && event.button !== 1) return;
		event.preventDefault();
		if (saving) return;
		saving = true;
		link.setAttribute('aria-busy', 'true');
		try {
			const blob = new Blob([await offlineWithRelay()], { type: 'text/html' });
			const url = URL.createObjectURL(blob);
			const saved = document.createElement('a');
			saved.href = url;
			saved.download = 'offline.html';
			saved.click();
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
		} catch (error) {
			console.warn('offline.html was not saved:', error);
			const was = label.data;
			label.data = 'Not available';
			setTimeout(() => (label.data = was), 3000);
		} finally {
			saving = false;
			link.removeAttribute('aria-busy');
		}
	};
	link.addEventListener('click', save);
	link.addEventListener('auxclick', save);
})();

// ---- the menu: Fullscreen, Extensions, Themes, Proxy and Settings ----------
// The button beside the address box (and its twin in the tab manager, which
// hides the bar) opens the Shields panel's popover as a menu: Fullscreen puts
// this page, STomp's window, in fullscreen and takes it out again, Extensions
// lists the extensions as the puzzle piece does (which a narrow bar has no
// room for); Proxy has the transport, blocker and Tor switches; Settings
// has the theme picker, and About shows the proxy's build. The home Settings
// tab opens the same menu beside the home Customize tab.
const menuPanel = $('pmMenu');
let cachedMenuSig = '';
let cachedMenuHeight = 0;
addEventListener('resize', () => {
	cachedMenuSig = '';
	cachedMenuHeight = 0;
});
const menuPopover = popover(menuPanel, $('menuScrim'), {
	onClose: () => closeSubmenu(),
	// The homepage Settings button is near the bottom on short phones. Open
	// above it if the menu cannot fit below, without changing the browser's
	// hamburger, which opens downward from its top bar.
	place(rect) {
		let sig = '';
		for (const child of menuPanel.children)
			sig += child.hidden || child.classList.contains('hidden') ? '0' : '1';
		let height = cachedMenuHeight;
		if (!height || sig !== cachedMenuSig) {
			height = menuPanel.offsetHeight;
			cachedMenuSig = sig;
			cachedMenuHeight = height;
		}
		const below = rect.bottom + 4;
		const top =
			below + height <= innerHeight - 8
				? below
				: Math.max(
						8,
						Math.min(rect.top - height - 4, innerHeight - height - 8),
					);
		const nextTop = `${Math.round(top)}px`;
		const nextRight = `${Math.max(8, Math.round(innerWidth - rect.right))}px`;
		if (menuPanel.style.top !== nextTop) menuPanel.style.top = nextTop;
		if (menuPanel.style.left !== 'auto') menuPanel.style.left = 'auto';
		if (menuPanel.style.right !== nextRight) menuPanel.style.right = nextRight;
	},
});
const menuFullscreen = $('menuFullscreen');
const menuAccount = $('menuAccount');
const menuPasswords = $('menuPasswords');
const menuProxy = $('menuProxy');
const menuSettings = $('menuSettings');
const menuAbout = $('menuAbout');

// The Fullscreen API on this page's root, or null where the page cannot be
// made fullscreen (an iPhone's Safari has it for videos only, a frame may
// not be allowed it): the menu does not offer it then. Safari before 16.4
// has it under its prefix only.
const fullscreen = (() => {
	const root = document.documentElement;
	if (document.fullscreenEnabled && root.requestFullscreen)
		return {
			element: () => document.fullscreenElement,
			enter: () => root.requestFullscreen(),
			exit: () => document.exitFullscreen(),
			change: 'fullscreenchange',
		};
	if (document.webkitFullscreenEnabled && root.webkitRequestFullscreen)
		return {
			element: () => document.webkitFullscreenElement,
			enter: () => root.webkitRequestFullscreen(),
			exit: () => document.webkitExitFullscreen(),
			change: 'webkitfullscreenchange',
		};
	return null;
})();

/** the Fullscreen item says what choosing it does */
function syncFullscreenItem() {
	menuFullscreen.hidden = !fullscreen;
	if (!fullscreen) return;
	const on = !!fullscreen.element();
	menuFullscreen.innerHTML = `${shieldIcon(on ? 'fullscreenExit' : 'fullscreen')}<span>${on ? 'Exit fullscreen' : 'Fullscreen'}</span>`;
}
menuSettings.innerHTML = `${shieldIcon('gear')}<span>Settings</span>`;
menuAbout.innerHTML = `${shieldIcon('info')}<span>About</span>`;
// submenuArrow is drawn by submenuItem() at once, so it is defined before the
// first submenu entry (Proxy, just below) rather than with the extension icons
Object.assign(SHIELD_ICONS, {
	account:
		'<circle cx="12" cy="8.5" r="3.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="M5.5 19a6.5 6.5 0 0 1 13 0"/>',
	key: '<circle cx="8.5" cy="12" r="3.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M12 12h8m-3 0v3m3-3v2.5"/>',
	proxy:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M4 8h15m-4-4 4 4-4 4M20 16H5m4-4-4 4 4 4"/>',
	submenuArrow:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="m10 7 5 5-5 5"/>',
});
menuAccount.innerHTML = `${shieldIcon('account')}<span>Account</span>`;
submenuItem(menuAccount, () => buildAccountSubmenu());
menuPasswords.innerHTML = `${shieldIcon('key')}<span>Password Manager</span>`;
submenuItem(menuPasswords, () => buildPasswordsSubmenu());
menuProxy.innerHTML = `${shieldIcon('proxy')}<span>Proxy</span>`;
submenuItem(menuProxy, () => [$('proxySettings')]);
if (typeof initVaultUI === 'function') {
	initVaultUI({
		getActiveUrl: () => (activeTab ? shownUrl(activeTab) : ''),
		getActiveTab: () => activeTab,
		openShieldsPage,
		closeShieldsPage,
		closePopovers,
		openMenu,
		openSubmenu,
		refreshSubmenu,
		placeSubmenu,
		shieldIcon,
	});
}

// ---- the in-browser Tor client (docs/tor-over-wisp.md) ------------------------
// Its transport tells this page how its bootstrap goes, in Tor Browser's
// phases, and the menu has Tor Browser's New Identity and New circuit for
// this site while the page is in Tor mode with the client.
const menuNewIdentity = $('menuNewIdentity');
const menuNewCircuit = $('menuNewCircuit');
let torClientChannel = null;
// Tor Browser's "Circuit for this site" (docs/tor-over-wisp.md "Circuit
// display"), a submenu, and Forget Tor state (the client's guards and
// directory, "Guard persistence"): what the client can tell of the active
// tab's site's circuits, asked of its transport on the same channel
const menuTorCircuit = element('button', 'pmMenuItem');
const menuForgetTorState = element('button', 'pmMenuItem');
for (const item of [menuTorCircuit, menuForgetTorState]) {
	item.type = 'button';
	item.tabIndex = -1;
	item.hidden = true;
	item.setAttribute('role', 'menuitem');
}
menuTorCircuit.id = 'menuTorCircuit';
menuForgetTorState.id = 'menuForgetTorState';
menuNewCircuit.after(menuTorCircuit, menuForgetTorState);
let torMenuBuilt = false;
/** the client's answers, by the id of what was asked */
const torAsked = new Map();
let torAskedNext = 1;
/** the last circuit the client told, for its URL */
let torCircuit = null;
/** what the client says of the circuits of `url`'s site (TorService.circuitFor), or null */
function askTorCircuit(url) {
	if (!torClientChannel) return Promise.resolve(null);
	const id = torAskedNext++;
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			torAsked.delete(id);
			resolve(null);
		}, 5000);
		torAsked.set(id, (data) => {
			clearTimeout(timer);
			resolve(data.circuit ?? null);
		});
		torClientChannel.postMessage({ type: 'circuit', id, url });
	});
}
/** a relay as the circuit display names it */
function torRelayName(relay) {
	if (!relay) return '';
	const id = relay.fingerprint ? `$${relay.fingerprint.slice(0, 8)}` : '';
	return [relay.nickname, id, relay.address].filter(Boolean).join(' ');
}
/** the circuit display's rows for the active tab, from the last answer */
function torCircuitRows() {
	const url = activeTab?.url ?? '';
	let host = '';
	try {
		host = new URL(url).hostname;
	} catch {}
	const shown = torCircuit?.url === url ? torCircuit.circuit : null;
	const hop = (role, text, note = '') => {
		const row = element('div', 'torCircuitHop');
		row.append(element('span', 'torCircuitRole', role));
		row.append(element('span', 'torCircuitRelay', text));
		if (note) row.append(element('span', 'torCircuitNote', note));
		return row;
	};
	const box = element('div', 'torCircuit');
	box.setAttribute('role', 'presentation');
	box.append(
		element('div', 'torCircuitHead', host ? `Circuit for ${host}` : 'Circuit'),
	);
	if (!host) {
		box.append(element('div', 'torCircuitNote', 'No site in this tab.'));
		return [box];
	}
	const guard = shown?.guard;
	box.append(
		hop('This browser', ''),
		hop(
			'Guard',
			guard
				? torRelayName(guard)
				: shown
					? 'none known yet'
					: 'asking the Tor client...',
			shown?.guardFrom === 'link'
				? 'the one relay a link is open to'
				: guard && !guard.linked
					? 'no link open to it now: the guard tried first'
					: '',
		),
		hop('Relay', 'not told by the Tor client'),
		hop('Exit', 'not told by the Tor client'),
		hop(
			host,
			'',
			shown?.since
				? `in use since ${new Date(shown.since).toLocaleTimeString()}, ${shown.streams} stream${shown.streams === 1 ? '' : 's'}`
				: shown
					? 'no circuit yet: its first request builds one'
					: '',
		),
	);
	box.dataset.guard = guard?.fingerprint ?? '';
	box.dataset.site = shown?.site ?? '';
	return [box];
}
/** the circuit display filled with what the client says now */
async function refreshTorCircuit() {
	const url = activeTab?.url;
	if (!url) return;
	const circuit = await askTorCircuit(url);
	torCircuit = { url, circuit };
	window.__pmTorCircuit = torCircuit;
	if (subMenuOwner === menuTorCircuit) refreshSubmenu();
}
// Forget Tor state: the guards and the directory the client keeps across
// sessions and New Identity ("Guard persistence"), gone, and the client
// started again with new guards. Tor Browser offers no such thing; here the
// operator of the Wisp server sees the guard, so a user may want it changed.
// Every Tor tab shares the client, so each one connects again.
menuForgetTorState.addEventListener('click', () => {
	menuPopover.close();
	if (!torClientChannel) return;
	// (its id: every transport of this page hears it, the client acts once)
	torClientChannel.postMessage({
		type: 'forgetState',
		id: crypto.randomUUID(),
	});
	torCircuit = null;
	badge(
		'Tor',
		'Forgetting Tor state: new guards from the next bootstrap',
		'blue',
	);
});
/** a message of the client's that is not its status: answers and Forget Tor state's end */
function torClientHeard(data) {
	if (data?.type === 'circuit') {
		torAsked.get(data.id)?.(data);
		torAsked.delete(data.id);
		return true;
	}
	if (data?.type === 'forgotten') {
		window.__pmTorForgottenState = { at: Date.now(), ...data };
		badge(
			'Tor',
			`Tor state forgotten (${data.forgotten ?? 0} entries); connecting again`,
			'blue',
		);
		return true;
	}
	return false;
}
/** sync Tor menu items and the client BroadcastChannel after boot or a live toggle */
function syncTorMenuUI() {
	if (torClientChannel) {
		try {
			torClientChannel.close();
		} catch {}
		torClientChannel = null;
	}
	torCircuit = null;
	if (subMenuOwner === menuTorCircuit) closeSubmenu();

	// the isolated mode's transport worker is the proxy origin's, which no
	// channel of this page reaches
	const active =
		TOR_REQUESTED &&
		TOR_CLIENT &&
		!ISOLATED &&
		typeof BroadcastChannel === 'function';
	if (active) {
		try {
			torClientChannel = new BroadcastChannel(TOR_CLIENT_CHANNEL);
		} catch {
			torClientChannel = null;
		}
	}
	const show = !!torClientChannel;
	if (show && !torMenuBuilt) {
		torMenuBuilt = true;
		menuNewIdentity.innerHTML = `${shieldIcon('forget')}<span>New Identity</span>`;
		menuNewCircuit.innerHTML = `${shieldIcon('https')}<span>New Tor circuit for this site</span>`;
		menuTorCircuit.innerHTML = `${shieldIcon('info')}<span>Tor circuit for this site</span>`;
		menuForgetTorState.innerHTML = `${shieldIcon('fingerprint')}<span>Forget Tor state</span>`;
		menuTorCircuit.title =
			"The relays of this site's Tor circuit, as far as the Tor client tells them";
		menuForgetTorState.title =
			'Forget the Tor guards and directory this browser keeps across Tor sessions, and connect to Tor again with new guards';
		submenuItem(menuTorCircuit, () => {
			refreshTorCircuit();
			return torCircuitRows();
		});
	}
	menuNewIdentity.hidden = !show;
	menuNewCircuit.hidden = !show;
	menuTorCircuit.hidden = !show;
	menuForgetTorState.hidden = !show;
	if (!torClientChannel) return;

	let last = '';
	torClientChannel.onmessage = ({ data }) => {
		if (torClientHeard(data)) return;
		if (data?.type !== 'status') return;
		torStatus =
			data.state === 'ready'
				? { state: 'ready' }
				: {
						state: data.state,
						progress: data.progress,
						summary: data.summary,
						blocked: data.blocked,
					};
		window.__pmTorClient = data;
		const key = `${torStatus.state} ${torStatus.progress} ${torStatus.summary} ${torStatus.blocked?.message}`;
		if (key === last) return;
		last = key;
		badge(
			'Tor',
			torStatusText(),
			data.state === 'ready'
				? 'green'
				: data.state === 'failed'
					? 'red'
					: 'orange',
		);
		showTorStatus();
	};
	torClientChannel.postMessage({ type: 'ask' });
}
syncTorMenuUI();
menuNewCircuit.addEventListener('click', () => {
	menuPopover.close();
	if (!activeTab?.url) return;
	torClientChannel?.postMessage({ type: 'newCircuit', url: activeTab.url });
	badge('Tor', 'New circuit for this site', 'blue');
	activeTab.frame.reload();
});
// New Identity, as Tor Browser's: new circuits for everything and nothing of
// the Tor profile kept (cookies, storage, caches). The page loads again as a
// new Tor session: its transport worker, and the client's circuits with it,
// start over, and the profile is forgotten when no other Tor tab uses it.
// The client's guards and directory stay, as Tor Browser keeps them.
menuNewIdentity.addEventListener('click', async () => {
	menuPopover.close();
	const others = await torTabsOpen(torSession.lock);
	if (others.length) {
		badge(
			'Tor',
			`close the other ${others.length} Tor tab${others.length === 1 ? '' : 's'} first: they share this identity`,
			'orange',
		);
		return;
	}
	torClientChannel?.postMessage({ type: 'newIdentity' });
	// after profile.js's own pagehide: not a reload that continues the session
	addEventListener('pagehide', () => {
		try {
			sessionStorage.removeItem('stomp-demo:left|tor');
		} catch {}
	});
	location.reload();
});

// ---- what the wisp connection rides ------------------------------------------
// The controller's `carrier` (every transport given a wisp URL: with
// `webTransport`, docs/webtransport.md "Wisp over WebTransport", or without,
// on its WebSocket): WebTransport, on UDP, or the WebSocket, on TCP. About's
// Transport row says which, where, how fast and, on TCP, why not UDP; it
// follows the `carrier` event, so a revived transport that chose the other
// shows at once. The console has the transport's own line ([wisp]).
/** the transport the bar's select chose, for the Transport fact */
let transportName = '';
const transportFact = (name) =>
	`${transportShown(name)} over ${relayURL()}${TOR_REQUESTED ? ', Tor TCP route' : HTTP3 && name === 'epoxy' ? ', HTTP/3 on' : ''}`;

function showCarrier(info) {
	const udp = info.carrier === 'webtransport';
	const what = udp ? 'WebTransport (UDP)' : 'WebSocket (TCP)';
	// `off`: the transport has no `webTransport` (STOMP_WISP_WEBTRANSPORT=0)
	const notUdp = info.why === 'off' ? 'WebTransport off' : info.why;
	badgeFacts.set(
		'Transport',
		`${transportFact(transportName)}; Wisp over ${what} to ${info.url}, ${info.ms} ms${notUdp ? `; not UDP: ${notUdp}` : ''}`,
	);
	if (shieldsPageOpen() && shieldsPage.dataset.view === 'about') fillAbout();
}

/** follow a controller's carrier (StompController or the remote one) */
function watchCarrier(target) {
	target.addEventListener('carrier', (event) => showCarrier(event.detail));
	if (target.carrier) showCarrier(target.carrier);
}
syncFullscreenItem();
// Escape and the browser's own controls leave fullscreen without the menu
if (fullscreen)
	document.addEventListener(fullscreen.change, () => {
		syncFullscreenItem();
		lockBrowserKeys();
	});

async function toggleFullscreen() {
	try {
		if (fullscreen.element()) await fullscreen.exit();
		else await fullscreen.enter();
	} catch (error) {
		console.warn('Fullscreen:', error.message);
	}
}

// In fullscreen this page holds Ctrl+T and Ctrl+W (Ctrl+Shift+T with them)
// with the Keyboard Lock API, which Chrome honours only for a top-level
// page in fullscreen: the keys reach the page instead of Chrome, and are
// powerMouse's (browserKeyOf). Escape stays Chrome's way out. Out of
// fullscreen the lock is let go, and Chrome has its keys again.
const LOCKED_KEYS = ['KeyT', 'KeyW'];
function lockBrowserKeys() {
	const keyboard = navigator.keyboard;
	if (!keyboard?.lock || !fullscreen) return;
	if (fullscreen.element())
		keyboard.lock(LOCKED_KEYS).catch((error) => {
			console.warn('Keyboard Lock:', error.message);
		});
	else keyboard.unlock();
}

const menuItems = () =>
	[...menuPanel.querySelectorAll('[role="menuitem"]')].filter(
		(item) => !item.hidden && !item.disabled,
	);

// the menu is the tab's: its button is on the tab's bar, and the tab
// manager has none (only its new-tab button)
const menuButton = $('toolMenu');
/** the button the menu was opened from (the bar's, or a vibeOS window's) */
let menuAnchor = menuButton;
function openMenu(anchor) {
	if (menuPopover.isOpen()) return menuPopover.close();
	syncFullscreenItem();
	syncThemesItem();
	syncVibeItem();
	syncPhoneMenu(anchor);
	if (typeof syncVaultMenuBadges === 'function') syncVaultMenuBadges();
	menuAnchor = anchor;
	menuPopover.open(anchor);
	menuItems()[0]?.focus();
}
menuButton.addEventListener('click', () => openMenu(menuButton));
$('settingsTab').addEventListener('click', () => openMenu($('settingsTab')));

// a menu's keys: the arrows, Home and End move between the items, Tab
// leaves the menu, and while it is open no key reaches the tab manager
// (Enter and Space still choose the focused item)
addEventListener(
	'keydown',
	(event) => {
		if (!menuPopover.isOpen()) return;
		if (subMenuOpen() && subMenu.contains(document.activeElement)) return;
		const items = menuItems();
		const at = items.indexOf(document.activeElement);
		const next = {
			ArrowDown: (at + 1) % items.length,
			ArrowUp: (at <= 0 ? items.length : at) - 1,
			Home: 0,
			End: items.length - 1,
		}[event.key];
		if (event.key === 'Tab') return menuPopover.close();
		event.stopImmediatePropagation();
		if (next === undefined) return;
		event.preventDefault();
		items[next]?.focus();
	},
	true,
);

menuFullscreen.addEventListener('click', () => {
	menuPopover.close();
	toggleFullscreen();
});
menuSettings.addEventListener('click', () => {
	menuPopover.close();
	openShieldsPage('settings');
});
menuAbout.addEventListener('click', () => {
	menuPopover.close();
	openShieldsPage('about');
});

// A phone's bar is the address box and the menu alone (main.css): what the
// rest of the bar does is in the menu's phone part, at its top. The page's
// row (Back, Forward, Reload or Stop, the star), as Chrome's menu on
// Android has it, then Saved pages and Shields. Each does what the bar's
// own button does, and shows its state as it is when the menu opens.
const PHONE_BAR = matchMedia('only screen and (max-width: 599px)');
const phoneTools = element('div', 'pmMenuTools');
phoneTools.setAttribute('role', 'group');
phoneTools.setAttribute('aria-label', 'Page');
/** the row's copy of the bar's button `id`, with its pictures */
function phoneTool(id, label) {
	const button = element('button', 'toolbtn');
	button.type = 'button';
	button.tabIndex = -1;
	button.setAttribute('role', 'menuitem');
	button.setAttribute('aria-label', label);
	button.title = label;
	button.dataset.tool = id;
	for (const img of $(id).querySelectorAll('img'))
		button.append(img.cloneNode());
	button.addEventListener('click', () => {
		menuPopover.close();
		$(id).click();
	});
	return button;
}
const phoneStar = element('button', 'starbtn');
phoneStar.type = 'button';
phoneStar.tabIndex = -1;
phoneStar.setAttribute('role', 'menuitem');
phoneStar.addEventListener('click', () => {
	menuPopover.close();
	toggleBookmark(activeTab);
});
phoneTools.append(
	phoneTool('toolBack', 'Back'),
	phoneTool('toolForward', 'Forward'),
	phoneTool('toolReload', 'Reload'),
	phoneStar,
);
/** a menu item of the phone part: a picture and its label */
function phoneItem(id, src, label) {
	const item = element('button', 'pmMenuItem');
	item.id = id;
	item.type = 'button';
	item.tabIndex = -1;
	item.setAttribute('role', 'menuitem');
	const picture = element('img', 'pmMenuLogo');
	picture.src = src;
	picture.alt = '';
	picture.draggable = false;
	const text = element('span');
	text.textContent = label;
	item.append(picture, text);
	return item;
}
const menuSaved = phoneItem(
	'menuSaved',
	'/pm/icons/bookmarks.svg',
	'Saved pages',
);
menuSaved.addEventListener('click', () => {
	menuPopover.close();
	openBookmarks(menuButton);
});
const menuShields = phoneItem('menuShields', '/pm/logo.png', 'Shields');
menuShields.addEventListener('click', () => {
	menuPopover.close();
	openShields(menuButton);
});
menuPanel.prepend(phoneTools, menuSaved, menuShields);

/** the phone part shows for the bar's menu on a phone, as the bar is then */
function syncPhoneMenu(anchor) {
	const shown = PHONE_BAR.matches && anchor === menuButton;
	phoneTools.hidden = !shown;
	// (each of the row's items too: the menu's keys and its readers list
	// the items not hidden)
	for (const tool of phoneTools.children) tool.hidden = !shown;
	menuSaved.hidden = !shown;
	menuShields.hidden = !shown || shieldsButton.hidden;
	if (!shown) return;
	for (const tool of phoneTools.querySelectorAll('[data-tool]')) {
		const live = $(tool.dataset.tool);
		tool.disabled = live.disabled;
		tool.classList.toggle('stopping', live.classList.contains('stopping'));
		const label = live.getAttribute('aria-label') || live.title;
		tool.setAttribute('aria-label', label);
		tool.title = label;
	}
	syncStar(phoneStar, activeTab);
	phoneStar.setAttribute('aria-label', phoneStar.title);
	// the blocked count the bar's badge has
	menuShields.lastChild.textContent = shieldsBadge.hidden
		? 'Shields'
		: `Shields (${shieldsBadge.textContent} blocked)`;
}

// ---- vibeOS -------------------------------------------------------------------
// vibeOS (Fracital/vibeOS, the submodule at vendor/vibeOS, built into
// dist/vibeos/ by scripts/vibeos.mjs) is a desktop this page can switch to:
// the tab manager's vibeOS button and the menu's vibeOS item. Nothing of it
// loads before the first switch: config.js names its directory when the
// server has it (a neutral one, `/<8 hex>/`, with neutral names for the
// pages its windows show in frames), and the switch imports its module then. Each tab becomes a
// window of its browser that shows the tab's own frame element, moved there
// with an atomic move (moveBefore), which keeps its document alive: the page,
// its scroll, what was typed, its timers and its frames go on as they were,
// and come back the same way. A browser without moveBefore keeps the frames
// where they are and vibeOS lays each one over its window (body.vibeos-overlay).
// The tabs of its browser are this page's tabs (vibeHost.createTab): there is
// one list of tabs, shown two ways. offline.html carries it inside itself
// (demo/offline/vibeos.mjs, unpacked at the first switch): its module,
// stylesheet and files are blob: URLs there, which vibeOS asks the page for
// (vibeHost.assets).
const VIBEOS = OFFLINE
	? OFFLINE.vibeos
	: typeof CFG.vibeos?.base === 'string'
		? async () => ({
				module: `${CFG.vibeos.base}embed.js`,
				sheet: `${CFG.vibeos.base}embed.css`,
			})
		: null;
const ATOMIC_MOVE = typeof Element.prototype.moveBefore === 'function';
const vibeShown = () => !!vibe?.shown();
let vibeLoading = null;

/** what vibeOS's browser knows of a tab (vibeOS src/dom/types.ts HostTab) */
const hostTabs = new WeakMap();
const tabOfHost = new WeakMap();
const tabWatchers = new WeakMap();
function hostTabOf(tab) {
	let host = hostTabs.get(tab);
	if (host) return host;
	host = {
		get element() {
			return tab.element;
		},
		url: () => barUrl(normalizeUrl(shownUrl(tab)) || ''),
		title: () => tabTitle(tab),
		icon: () => null,
		loading: () => tab.loading,
		canGoBack: () => canStep(tab, 'back'),
		canGoForward: () => canStep(tab, 'forward'),
		navigate: (url) => {
			useTab(tab);
			navigate(url, { tab });
		},
		back: () => goBack(tab),
		forward: () => goForward(tab),
		reload: (hard = false) => {
			useTab(tab);
			reloadActiveTab({ bypassCache: hard });
		},
		stop: () => stopTab(tab),
		close: () => closeTab(tab),
		closed: () => !tabs.includes(tab),
		watch: (callback) => {
			const set = tabWatchers.get(tab) ?? new Set();
			tabWatchers.set(tab, set);
			set.add(callback);
			return () => set.delete(callback);
		},
	};
	hostTabs.set(tab, host);
	tabOfHost.set(host, tab);
	return host;
}

/** the tab's window follows what it shows (and that it closed) */
function tabChanged(tab) {
	for (const callback of [...(tabWatchers.get(tab) ?? [])]) callback();
}

const vibeHost = {
	pages: CFG.vibeos?.pages,
	leaveLabel: 'powerMouse',
	leave: () => leaveVibe(),
	controller: async () => {
		await booted;
		if (!controller) throw new Error('the proxy did not start');
		return controller;
	},
	createTab: (url) => {
		vibeCreating = true;
		let tab;
		try {
			tab = createTab();
		} finally {
			vibeCreating = false;
		}
		tab.element.classList.remove('hidden');
		tab.element.inert = false;
		useTab(tab);
		navigate(url, { tab });
		return hostTabOf(tab);
	},
	activate: (host) => {
		const tab = tabOfHost.get(host);
		if (tab && tabs.includes(tab) && tab !== activeTab) useTab(tab);
	},
	// back among the frames, the frame its document will swap in (a dialed
	// tab's next document, loading beside it) with it
	returnTab: (host) => {
		const tab = tabOfHost.get(host);
		const from = tab?.element.parentNode;
		if (!tab || !from || from === framesContainer || !ATOMIC_MOVE) return;
		for (const frame of [...from.children])
			if (frame.localName === 'iframe') framesContainer.moveBefore(frame, null);
	},
	openMenu: (anchor) => openMenu(anchor),
	// the network as the proxy reaches it: what vibeOS fetches that it does
	// not carry (its emulator, from pinned sources, which it checks by hash)
	// uses the selected transport, never directly from this page to another
	// site
	fetch: async (url, { method = 'GET', headers = {}, signal } = {}) => {
		await booted;
		if (!controller) throw new Error('the proxy did not start');
		// (a remote controller's transport is in its frame, on the proxy
		// origin: an isolated host has none here)
		if (!controller.transport)
			throw new Error('the proxy has no transport in this page');
		const answer = await controller.transport.request(
			new URL(url),
			method,
			null,
			Object.entries(headers),
			signal,
		);
		const empty = [101, 103, 204, 205, 304].includes(answer.status);
		return new Response(empty ? null : answer.body, {
			status: answer.status,
			statusText: answer.statusText,
			headers: answer.headers,
		});
	},
	// the guest network of vibeOS's emulator: the proxy's own relay, and
	// none in Tor mode, whose traffic goes to Tor relays only
	get relay() {
		return TOR_REQUESTED ? null : directRelayURL();
	},
	// an installed web app's window: a frame of the proxy's that is no tab
	mountWebview: async (element, url) => {
		element.setAttribute('data-native-realm', '');
		await booted;
		const frame = controller.createFrame(element);
		if (JUST_CALL)
			await StompController.justCallStomp(frame, undefined, {
				key: `app-${crypto.randomUUID()}`,
			});
		await frame.go(url);
		return () => {
			const at = controller.frames.indexOf(frame);
			if (at !== -1) controller.frames.splice(at, 1);
		};
	},
};

/** vibeOS's module and stylesheet, fetched the first time only */
function loadVibe() {
	vibeLoading ??= (async () => {
		const files = await VIBEOS();
		if (files.assets) vibeHost.assets = files.assets;
		const sheet = document.createElement('link');
		sheet.rel = 'stylesheet';
		sheet.href = files.sheet;
		const styled = new Promise((resolve, reject) => {
			sheet.onload = resolve;
			sheet.onerror = () => reject(new Error('its stylesheet did not load'));
		});
		document.head.append(sheet);
		const [module] = await Promise.all([import(files.module), styled]);
		// its own font (dist/vibeos/fonts/) before the desktop shows, never
		// another for a moment
		await Promise.all(
			[400, 600, 700].map((weight) =>
				document.fonts.load(`${weight} 16px "Open Sans"`).catch(() => {}),
			),
		);
		await booted;
		vibe = module.mountDesktop(vibeHost);
		return vibe;
	})().catch((error) => {
		vibeLoading = null;
		setStatus(`vibeOS did not load: ${error.message}`, true);
		return null;
	});
	return vibeLoading;
}

/** the desktop takes the page, each tab in its window, at once */
async function enterVibe() {
	if (vibeShown() || !(await loadVibe()) || vibeShown()) return;
	const inRecents = document.body.classList.contains('recents');
	// the tab the tab manager shows in the middle, or the one on screen
	const focus = inRecents
		? (tabs[recentsIndex] ?? activeTab)
		: browser.classList.contains('hidden')
			? null
			: activeTab;
	closePopovers();
	// no card goes back to full screen: the stage goes, the frames stay live
	if (inRecents) teardownRecents();
	for (const tab of tabs) {
		tab.element.classList.remove('hidden');
		tab.element.inert = false;
	}
	document.body.classList.add('vibeos');
	document.body.classList.toggle('vibeos-overlay', !ATOMIC_MOVE);
	landing.inert = true;
	browser.inert = ATOMIC_MOVE;
	vibe.show(tabs.map(hostTabOf), focus && hostTabOf(focus));
	if (focus) useTab(focus);
	syncVibeItem();
}

/** this page's own view again, the tab of vibeOS's window on top showing */
function leaveVibe() {
	if (!vibeShown()) return;
	closePopovers();
	const { focus } = vibe.hide();
	document.body.classList.remove('vibeos', 'vibeos-overlay');
	landing.inert = false;
	browser.inert = false;
	const tab = (focus && tabOfHost.get(focus)) || activeTab;
	if (tab && tabs.includes(tab)) activateTab(tab);
	else showLanding();
	syncVibeItem();
}

const toggleVibe = () => (vibeShown() ? leaveVibe() : enterVibe());

Object.assign(SHIELD_ICONS, {
	// a desktop: a screen on its stand, a window on it
	desktop:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M4.5 4h15A1.5 1.5 0 0 1 21 5.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 15.5v-10A1.5 1.5 0 0 1 4.5 4M9 20h6M12 17v3M7 8h6v5H7z"/>',
});
// the tab manager's button and the menu's item exist only where the server
// has vibeOS: elsewhere the page is as it was without it
const menuVibe = element('button', 'pmMenuItem');
/** the menu's vibeOS item says which way it switches */
function syncVibeItem() {
	menuVibe.innerHTML = `${shieldIcon('desktop')}<span>${vibeShown() ? 'Leave vibeOS' : 'vibeOS'}</span>`;
}
if (VIBEOS) {
	menuVibe.id = 'menuVibe';
	menuVibe.type = 'button';
	menuVibe.tabIndex = -1;
	menuVibe.setAttribute('role', 'menuitem');
	menuSettings.before(menuVibe);
	syncVibeItem();
	menuVibe.addEventListener('click', () => {
		menuPopover.close();
		toggleVibe();
	});
	// beside the new-tab button: every tab in a window of vibeOS's desktop
	const vibeSwitch = element('button', 'recentsMore recentsVibe');
	vibeSwitch.id = 'vibeSwitch';
	vibeSwitch.type = 'button';
	vibeSwitch.title = 'vibeOS';
	vibeSwitch.setAttribute('aria-label', 'Switch to vibeOS');
	vibeSwitch.innerHTML = shieldIcon('desktop');
	vibeSwitch.addEventListener('click', () => enterVibe());
	$('newTab').before(vibeSwitch);
}

// ---- the installed app ---------------------------------------------------------
// powerMouse installs as an app with a window of its own (demo/README.md
// "The installed app"). Only this site's own page is the app: index.html
// links the manifest only on the top page at the site's root, and so the
// app worker (app-worker.js, scope /, the page shown when the network is
// down) is registered only where the manifest is, once the proxy is up,
// and only in Chrome and its kin: elsewhere nothing installs it, and it
// would only stand in front of this page's own requests. The menu offers
// Install powerMouse while Chrome offers the app (beforeinstallprompt), as
// Chrome's menu has Install <app>, and never in the app's own window.
// The manifest's shortcuts, its web+stomp: links and a URL shared to the
// app come as ?launch= and ?url= on the page's address, at a launch or
// later (launchQueue, the manifest's focus-existing): the window and its
// tabs stay, and the address shows none of it.
// (offline.html is never the app: it has no worker, and no manifest to name)
const APP = !OFFLINE && !!$('pmAppManifest');
const appWindow = matchMedia(
	'(display-mode: standalone), (display-mode: window-controls-overlay), (display-mode: minimal-ui)',
);
const menuInstall = $('menuInstall');
Object.assign(SHIELD_ICONS, {
	// Chrome's install icon: a screen with an arrow down into it
	install:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M9 5H5.5A1.5 1.5 0 0 0 4 6.5v9A1.5 1.5 0 0 0 5.5 17h13a1.5 1.5 0 0 0 1.5-1.5V13M9 20h6M12 17v3M16 4v7m-3-3 3 3 3-3"/>',
});
// Older embedded copies of the shell have no install menu item.
if (menuInstall)
	menuInstall.innerHTML = `${shieldIcon('install')}<span>Install powerMouse…</span>`;
/** Chrome's offer to install the app, kept for the menu's item */
let installOffer = null;
function syncInstallItem() {
	if (menuInstall) menuInstall.hidden = !installOffer || appWindow.matches;
}
addEventListener('beforeinstallprompt', (event) => {
	if (!APP || !menuInstall) return;
	event.preventDefault(); // offered from the menu, not by Chrome on its own
	installOffer = event;
	syncInstallItem();
});
addEventListener('appinstalled', () => {
	installOffer = null;
	syncInstallItem();
});
appWindow.addEventListener('change', syncInstallItem);
menuInstall?.addEventListener('click', async () => {
	menuPopover.close();
	const offer = installOffer;
	if (!offer) return;
	// an offer prompts once: Chrome makes a new one if this is turned down
	installOffer = null;
	syncInstallItem();
	try {
		await offer.prompt();
	} catch (error) {
		console.warn('Install:', error.message);
	}
});

function registerAppWorker() {
	if (isShadowEngine() || !APP || !('BeforeInstallPromptEvent' in window))
		return;
	navigator.serviceWorker
		?.register('/app-worker.js', { scope: '/', updateViaCache: 'none' })
		.catch((error) => console.warn('App worker:', error.message));
}

/** what a launch at `href` asks for: a shortcut, a web+stomp: link, a share */
function launchApp(href) {
	let query;
	try {
		query = new URL(href).searchParams;
	} catch {
		return;
	}
	const asked = query.get('launch') ?? '';
	if (/^web\+stomp:/i.test(asked)) {
		const target = asked.replace(/^web\+stomp:(\/\/)?/i, '');
		if (target) navigate(target, { newTab: true });
		return;
	}
	// a new tab is the home screen, as the tab manager's + has it
	if (asked === 'new-tab')
		return landing.classList.contains('hidden') ||
			document.body.classList.contains('recents')
			? showLanding()
			: focusHomeAddress();
	if (asked === 'settings') return openShieldsPage('settings');
	if (asked === 'extensions')
		return booted
			? booted.then(
					() => openExtensionsPage(),
					() => {},
				)
			: Promise.resolve();
	// a share: its URL, else the first URL in its text, else the text
	const text = query.get('text') ?? '';
	const shared =
		query.get('url') || /\bhttps?:\/\/\S+/i.exec(text)?.[0] || text.trim();
	if (shared) navigate(shared, { newTab: true });
}
const LAUNCH_KEYS = ['launch', 'url', 'text', 'title'];
const launchedAt = location.href;
/** the launch this load is (a shortcut opening the app's window), once */
function launchFromAddress() {
	const query = new URLSearchParams(location.search);
	if (!APP || !LAUNCH_KEYS.some((key) => query.has(key))) return;
	for (const key of LAUNCH_KEYS) query.delete(key);
	const rest = query.toString();
	history.replaceState(
		history.state,
		'',
		`${location.pathname}${rest ? `?${rest}` : ''}${location.hash}`,
	);
	launchApp(launchedAt);
}
/**
 * the launches into the open window; the first one names this load, which
 * launchFromAddress has taken already
 */
function watchLaunches() {
	if (!APP || !('launchQueue' in window)) return;
	let first = true;
	window.launchQueue.setConsumer(({ targetURL }) => {
		const skip = first && targetURL === launchedAt;
		first = false;
		if (targetURL && !skip) launchApp(targetURL);
	});
}

// ---- extensions ------------------------------------------------------------------
// Chrome extensions (docs/extensions.md) on the bar after the address box,
// as Chrome 157 has them: the pinned buttons in their order (Chrome pins an
// extension with a button when it is installed), then the one an unpinned
// extension pops out while its popup shows, then the puzzle piece. A button
// shows its icon for the tab (16 px, 32 on a 2x screen, a letter tile
// without one), its badge as Chrome draws it, greyed when it is off for
// the tab, ringed when scripts of its wait for a click, and Chrome's
// tooltip. A click does what Chrome's does (ExecuteUserAction): a button
// that is off opens its menu, a waiting extension runs on the tab, else its
// popup shows under the button or its background hears action.onClicked.
// A right click opens its menu, entry for entry Chrome's
// (extensions.contextMenu), drawn as the menu's popover. The puzzle piece's
// list is Chrome's extensions menu: the extensions by their access to the
// site, each with its pin and its More options menu, then Manage
// extensions. The menu's Extensions submenu is Chrome's (below). Keyboard
// shortcuts in their manifests work wherever the focus is, a proxied page
// included (KEY_HOOK hands them over before the page sees them).
const extActions = $('extActions');
const extButton = $('toolExtensions');
const extPanel = $('extPanel');
const extMenu = $('extMenu');
const extPopup = $('extPopup');
const menuExtensions = $('menuExtensions');
/** pinned buttons the bar has room for (Chrome hides the ones its toolbar has no room for) */
const EXT_ON_BAR = 6;
/** Chrome's badge: 14 px high, its text at most 23 px wide, 2 px each side, 14 px at least */
const EXT_BADGE = { height: 14, text: 23, padding: 2, wide: 20 };
Object.assign(SHIELD_ICONS, {
	puzzle:
		'<path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="M4.5 8.5h3.6a2.4 2.4 0 1 1 4.3-1.6c0 .6-.1 1.1-.5 1.6h3.6v3.6a2.4 2.4 0 1 1 1.6 4.3c-.6 0-1.1-.1-1.6-.5v3.6h-11v-4.2a2.4 2.4 0 1 0 0-3.6z"/>',
	more: '<circle cx="12" cy="5.5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="18.5" r="1.7"/>',
	remove:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
	pin: '<path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="M9 4h6l-1 6 3 3v1H7v-1l3-3zM12 14v6"/>',
	pinned:
		'<path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="M9 4h6l-1 6 3 3v1H7v-1l3-3zM12 14v6"/><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="M5 4l14 16"/>',
	close:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="m7 7 10 10M17 7 7 17"/>',
	palette:
		'<path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="M12 3.5a8.5 8.5 0 1 0 0 17c1.2 0 1.8-.8 1.8-1.7 0-1.2-1-1.6-1-2.6 0-.9.7-1.5 1.7-1.5h2.2c2.1 0 3.8-1.6 3.8-3.9 0-4.1-3.8-7.3-8.5-7.3z"/><circle cx="7.6" cy="11.2" r="1.3"/><circle cx="10.2" cy="7.4" r="1.3"/><circle cx="14.8" cy="7.6" r="1.3"/>',
	reset:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M5.5 12a6.5 6.5 0 1 0 2-4.7M5 4.5v3.5h3.5"/>',
});
menuExtensions.innerHTML = `${shieldIcon('puzzle')}<span>Extensions</span>`;

// ---- the menu's Extensions and Themes ----------------------------------------
// Extensions is Chrome 157's (app_menu_model.cc, ExtensionsMenuModel):
// Manage extensions and Visit Chrome Web Store. Where the bar has no room
// for the puzzle piece (a phone), the extensions come first, each one's
// click as its button's, as the puzzle piece's list would have them.
// Themes is powerMouse's (Chrome keeps its theme in Settings), over
// globalThis.PMTheme (docs/themes.md): the themes with a check on the one
// shown, Get themes (the Web Store's themes) and Reset to default (Chrome's,
// on while a theme other than Default is shown: Default back, and the theme
// shown uninstalled when it is a Web Store one). Without PMTheme the menu
// has no Themes. (THEME_STORE is Settings' own, below.)
const EXT_STORE = 'https://chromewebstore.google.com/category/extensions';
const menuThemes = element('button', 'pmMenuItem');
menuThemes.id = 'menuThemes';
menuThemes.type = 'button';
menuThemes.tabIndex = -1;
menuThemes.setAttribute('role', 'menuitem');
menuThemes.innerHTML = `${shieldIcon('palette')}<span>Themes</span>`;
menuExtensions.after(menuThemes);
submenuItem(menuExtensions, appExtensionsMenu);
submenuItem(menuThemes, appThemesMenu);

/** the Web Store's icon, as Chrome's branded builds show it on these rows */
const storeIcon = () => {
	const icon = element('img', 'pmMenuLead');
	icon.src = '/pm/icons/chromewebstore.png';
	icon.alt = '';
	icon.draggable = false;
	return icon;
};

/** a row of the menu's submenus: its icon (or a check's column), its label, what choosing it does */
function appMenuRow(
	label,
	run,
	{ icon = null, command = '', checked = null } = {},
) {
	const row = element('button', 'pmMenuItem extMenuEntry');
	row.type = 'button';
	row.tabIndex = -1;
	row.dataset.command = command;
	row.setAttribute('role', checked === null ? 'menuitem' : 'menuitemradio');
	if (checked !== null) row.setAttribute('aria-checked', String(checked));
	if (typeof icon === 'string')
		row.insertAdjacentHTML(
			'beforeend',
			shieldIcon(icon, 'shieldsIcon pmMenuLead'),
		);
	else row.append(icon ?? element('span', 'extMenuMark'));
	row.append(element('span', 'extMenuLabel', label));
	row.addEventListener('click', () => {
		closeSubmenu();
		menuPopover.close();
		run();
	});
	return row;
}

function appExtensionsMenu() {
	const rows = [];
	if (!extButton.getClientRects().length && extInstalled.length) {
		const byName = [...extInstalled].sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		for (const info of byName) {
			const action = extShown.find((shown) => shown.id === info.id);
			const row = appMenuRow(
				info.name,
				() =>
					action
						? runExtAction(info.id, menuAnchor)
						: openExtMenu(info.id, extAnchor(menuAnchor)),
				{
					icon: extIcon(
						info.name,
						action?.iconUrl ?? info.iconUrl,
						'pmMenuLead',
					),
					command: 'extension',
				},
			);
			row.dataset.ext = info.id;
			// a right click: its menu, as on its row of the extensions list
			row.addEventListener('contextmenu', (event) => {
				event.preventDefault();
				openExtMenu(
					info.id,
					extAnchor(menuAnchor),
					{ x: event.clientX, y: event.clientY },
					'menu',
				);
			});
			rows.push(row);
		}
		rows.push(element('div', 'extMenuRule'));
	}
	rows.push(
		appMenuRow('Manage extensions', () => openExtensionsPage(), {
			icon: 'puzzle',
			command: 'manage',
		}),
		appMenuRow(
			'Visit Chrome Web Store',
			() => navigate(EXT_STORE, { newTab: true }),
			{ icon: storeIcon(), command: 'webstore' },
		),
	);
	return rows;
}

function appThemesMenu() {
	const themes = globalThis.PMTheme;
	if (!themes) return [];
	const shown = themes.current()?.id;
	const all = themes.list();
	const rows = all.map((theme) => {
		const row = appMenuRow(theme.name, () => themes.apply(theme.id), {
			command: 'theme',
			checked: theme.id === shown,
		});
		row.dataset.theme = theme.id;
		return row;
	});
	const reset = appMenuRow('Reset to default', resetAppTheme, {
		icon: 'reset',
		command: 'resetTheme',
	});
	// (only the theme shown counts: an installed theme that is not shown,
	// such as the default theme a new profile has, is no reason to reset)
	reset.disabled = shown === 'default';
	rows.push(
		element('div', 'extMenuRule'),
		appMenuRow('Get themes', () => navigate(THEME_STORE, { newTab: true }), {
			icon: storeIcon(),
			command: 'getThemes',
		}),
		reset,
	);
	return rows;
}

/**
 * Chrome's Reset to default: Default shown, and the theme shown uninstalled
 * when it is a Web Store theme, as Chrome removes its theme. A Web Store
 * theme that is installed and not shown stays.
 */
async function resetAppTheme() {
	const themes = globalThis.PMTheme;
	const shown = themes?.current();
	if (shown?.source === 'webstore') {
		const api = extApi();
		try {
			if (shown.extensionId && (await api?.get(shown.extensionId)))
				await api.remove(shown.extensionId);
		} catch (error) {
			extFailed(error);
		}
		// (the worker's removal takes it out of the theme system as well)
		await themes.remove(shown.id).catch(() => {});
	}
	themes?.apply('default');
}

// Themes shows while the theme system is there (it is read as the menu
// opens), and its submenu follows the theme shown
const themesWatched = new WeakSet();
function syncThemesItem() {
	const themes = globalThis.PMTheme;
	menuThemes.hidden = !themes;
	if (!themes || themesWatched.has(themes)) return;
	themesWatched.add(themes);
	themes.addEventListener('change', () => {
		if (subMenuOwner === menuThemes) refreshSubmenu();
	});
}
menuThemes.hidden = !globalThis.PMTheme;

let extPopupHandle = null;
/** where a right click opened the menu (the menu opens there, as Chrome's) */
let extMenuPoint = null;
const extMenuPopover = popover(extMenu, $('extMenuScrim'), {
	place: (rect) => {
		const at = extMenuPoint ?? { x: rect.right, y: rect.bottom + 4 };
		const width = extMenu.offsetWidth || 220;
		const height = extMenu.offsetHeight || 0;
		const left = extMenuPoint ? at.x : at.x - width;
		extMenu.style.right = 'auto';
		extMenu.style.left = `${Math.round(Math.max(8, Math.min(innerWidth - width - 8, left)))}px`;
		extMenu.style.top = `${Math.round(Math.max(8, Math.min(innerHeight - height - 8, at.y)))}px`;
	},
	onClose: () => {
		closeSubmenu();
		extMenuPoint = null;
		if (extPoppedOut && !extPopupHandle) {
			extPoppedOut = null;
			renderExtActions();
		}
	},
});
const extPanelPopover = popover(extPanel, $('extScrim'));
const extPopupPopover = popover(extPopup, $('extPopupScrim'), {
	// Chrome's bubble: its content's right edge 1 px inside the button's,
	// its top 1 px below it, its 1 px border around
	place: (rect) => {
		extPopup.style.left = 'auto';
		extPopup.style.right = `${Math.max(0, Math.round(innerWidth - rect.right))}px`;
		extPopup.style.top = `${Math.round(rect.bottom)}px`;
	},
	// however it closes, the popup's document unloads (Chrome's does), and
	// the button it popped out goes back
	onClose: () => {
		const handle = extPopupHandle;
		extPopupHandle = null;
		handle?.close();
		extPopup.replaceChildren();
		if (extPoppedOut) {
			extPoppedOut = null;
			renderExtActions();
		}
	},
	// a click outside the popup closes it; on another extension's button
	// (or the puzzle piece) it is that button's click too, as in Chrome
	onOutside: (event) => {
		if (event.button !== 0) return;
		const under = document.elementFromPoint(event.clientX, event.clientY);
		const button = under?.closest?.('.extAction, #toolExtensions');
		if (button && button !== extPopupAnchor) button.click();
	},
});

/** the installed extensions and the active tab's buttons, as last read */
let extInstalled = [];
let extShown = [];
/** the extensions' keyboard shortcuts, by their keys (shortcutCode) */
let extShortcuts = new Map();
let extSyncs = 0;
let extSyncTimer = 0;
/** the unpinned extension whose button is on the bar while its popup or dialog shows */
let extPoppedOut = null;
/** the button the open popup hangs from */
let extPopupAnchor = null;
/** the button the puzzle piece's list opened from (the puzzle, or the menu's) */
let extPanelAnchor = extButton;

const extApi = () => controller?.extensions ?? null;

/** read the extensions and the active tab's buttons again, and redraw */
async function syncExtensions() {
	const api = extApi();
	if (!api) return;
	const sync = ++extSyncs;
	let installed;
	let actions;
	let commands;
	try {
		[installed, actions, commands] = await Promise.all([
			api.list(),
			api.actions(),
			api.commands(),
		]);
	} catch (error) {
		console.warn('Extensions:', error.message);
		return;
	}
	if (sync !== extSyncs) return; // a newer read is on its way
	// (themes are not listed, as chrome://extensions lists none)
	extInstalled = installed.filter((info) => info.type !== 'theme');
	extShown = actions;
	setExtShortcuts(commands);
	renderExtActions();
	if (extPanelPopover.isOpen()) renderExtPanel();
	if (shieldsPageOpen() && shieldsPage.dataset.view === 'extensions')
		renderExtensionsPage();
}

/** a burst of changes (badges as a page loads) is one read */
function scheduleExtSync() {
	clearTimeout(extSyncTimer);
	extSyncTimer = setTimeout(syncExtensions, 40);
}

/** an extension's icon (its action's for the tab), or its initial without one */
function extIcon(name, iconUrl, className = 'extIcon') {
	// Chrome's placeholder: the name's first character, its case kept
	const letter = () =>
		element('span', `${className} extLetter`, [...(name || '?').trim()][0]);
	if (iconUrl) {
		const image = element('img', className);
		// (a picture that does not decode is the placeholder, as in Chrome,
		// never a broken image)
		image.addEventListener('error', () => image.replaceWith(letter()), {
			once: true,
		});
		image.src = iconUrl;
		image.alt = '';
		image.draggable = false;
		return image;
	}
	return letter();
}

const badgeMeasure = document.createElement('canvas').getContext('2d');

/**
 * The badge, as Chrome's IconWithBadgeImageSource draws it: 14 px high,
 * its text's width (at most 23 px, the rest cut off on both sides) and
 * 2 px each side, as even as the icon's 28 px area, 14 px at least; at the
 * area's bottom, on its right, or in its middle once 20 px wide
 */
function extBadge(action) {
	const badge = element('span', 'extBadge');
	const text = action?.badgeText ?? '';
	badge.hidden = !text;
	if (!text) return badge;
	badge.append(element('span', 'extBadgeText', text));
	badgeMeasure.font = '700 9px system-ui, sans-serif';
	let width =
		Math.min(Math.ceil(badgeMeasure.measureText(text).width), EXT_BADGE.text) +
		EXT_BADGE.padding * 2;
	if (width % 2) width += 1;
	width = Math.max(EXT_BADGE.height, width);
	badge.style.width = `${width}px`;
	badge.classList.toggle('wide', width >= EXT_BADGE.wide);
	if (action.badgeColor) badge.style.background = action.badgeColor;
	if (action.badgeTextColor) badge.style.color = action.badgeTextColor;
	return badge;
}

/** an action's 28 px icon area: its icon, greyed when off, ringed when it waits, and its badge */
function extIconArea(action, name) {
	const area = element('span', 'extIconArea');
	area.classList.toggle('off', !!action && !action.enabled);
	area.classList.toggle('wants', !!action?.wantsToRun);
	area.append(extIcon(name, action?.iconUrl ?? null), extBadge(action));
	return area;
}

/** the bar's buttons: the pinned ones, then a popped-out one, each kept from draw to draw */
function renderExtActions() {
	const kept = new Map(
		[...extActions.children].map((button) => [button.dataset.ext, button]),
	);
	const shown = extShown.filter((action) => action.pinned).slice(0, EXT_ON_BAR);
	const popped = extShown.find(
		(action) => action.id === extPoppedOut && !shown.includes(action),
	);
	if (popped) shown.push(popped);
	const buttons = shown.map((action) => {
		let button = kept.get(action.id);
		if (!button) {
			button = element('button', 'extAction');
			button.type = 'button';
			button.dataset.ext = action.id;
			button.setAttribute('aria-haspopup', 'dialog');
			button.addEventListener('click', () => runExtAction(action.id, button));
			button.addEventListener('contextmenu', (event) => {
				event.preventDefault();
				openExtMenu(action.id, button, {
					x: event.clientX,
					y: event.clientY,
				});
			});
			// the down arrow opens its menu (Chrome's)
			button.addEventListener('keydown', (event) => {
				if (event.key !== 'ArrowDown') return;
				event.preventDefault();
				openExtMenu(action.id, button);
			});
		}
		// Chrome's tooltip: the title, and its access to the site
		button.title = action.tooltip;
		button.setAttribute('aria-label', action.tooltip);
		button.replaceChildren(extIconArea(action, action.name));
		return button;
	});
	extActions.replaceChildren(...buttons);
}

/**
 * a failed call of the extensions API: the Extensions page's status line
 * when it is open, the console otherwise. The address bar's status chip is
 * the service worker's and the transport's alone; Chrome shows an
 * extension's state on its button and in chrome://extensions only
 */
function extFailed(error) {
	if (shieldsPageOpen() && shieldsPage.dataset.view === 'extensions')
		setShieldsPageStatus(error.message, true);
	else console.warn('Extensions:', error.message);
}

/**
 * Chrome's words for a screen reader as a pin changes ("Extension pinned",
 * "Extension unpinned"): said, never shown
 */
let extAnnouncer = null;
function announceExt(text) {
	if (!extAnnouncer) {
		extAnnouncer = element('div', 'extAnnouncer');
		extAnnouncer.setAttribute('aria-live', 'polite');
		document.body.append(extAnnouncer);
	}
	extAnnouncer.textContent = '';
	requestAnimationFrame(() => (extAnnouncer.textContent = text));
}

/** a visible button to anchor a popup or a menu at, for one that is hidden */
const extAnchor = (button) =>
	button?.isConnected && button.getClientRects().length
		? button
		: extButton.getClientRects().length
			? extButton
			: menuAnchor;

/** the extension's button on the bar, popped out when it is not pinned (Chrome's) */
function extBarButton(id) {
	const action = extShown.find((shown) => shown.id === id);
	if (action && !action.pinned) {
		extPoppedOut = id;
		renderExtActions();
	}
	return extAnchor(extActions.querySelector(`[data-ext="${CSS.escape(id)}"]`));
}

/** what a click on an extension's button does (Chrome's ExecuteUserAction) */
async function runExtAction(id, anchor) {
	const api = extApi();
	extPanelPopover.close();
	extMenuPopover.close();
	if (extPopupHandle?.id === id && extPopupPopover.isOpen())
		return extPopupPopover.close(); // its button again closes it
	let result;
	try {
		result = await api.clickAction(id);
	} catch (error) {
		return extFailed(error);
	}
	// `clicked`: the background heard action.onClicked; `granted`: its
	// scripts ran on the tab; `disabled`: Chrome opens its menu instead
	if (result === 'popup') showExtPopup(id);
	else if (result === 'disabled') openExtMenu(id, extAnchor(anchor));
}

/** how long a loaded popup that never said its size waits before it shows anyway */
const EXT_POPUP_UNSIZED_MS = 500;

/**
 * The extension's popup, under its button (popped out when unpinned): one
 * at a time, sized as its document asks (clamped as Chrome clamps it) and
 * hidden until that first size is in, as Chrome sizes its bubble to the
 * document before it shows it; then shown with the Shields panel's open
 * animation (.popover's, which .loading holds back) and focused. A later
 * size is taken at once. `byUser` false (action.openPopup) leaves the
 * button unpressed
 */
async function showExtPopup(id, { byUser = true } = {}) {
	extPopupPopover.close();
	extPanelPopover.close();
	extMenuPopover.close();
	const anchor = extBarButton(id);
	const frame = element('iframe', 'extPopupFrame');
	frame.title = 'Extension popup';
	extPopup.replaceChildren(frame);
	extPopup.classList.add('loading');
	extPopupAnchor = anchor;
	extPopupPopover.open(anchor);
	if (!byUser) anchor.setAttribute('aria-expanded', 'false');
	let shown = false;
	const show = () => {
		if (shown || !extPopup.contains(frame)) return;
		shown = true;
		extPopup.classList.remove('loading');
		frame.focus();
	};
	// (a document that never says its size shows at the size it has)
	frame.addEventListener('load', () => {
		if (frame.src && frame.src !== 'about:blank')
			setTimeout(show, EXT_POPUP_UNSIZED_MS);
	});
	let handle;
	try {
		handle = await extApi().mountPopup(id, frame);
	} catch (error) {
		extPopupPopover.close();
		return extFailed(error);
	}
	// closed while it mounted
	if (!extPopup.contains(frame)) return handle.close();
	extPopupHandle = handle;
	handle.onResize(({ width, height }) => {
		frame.style.width = `${width}px`;
		frame.style.height = `${height}px`;
		show();
	});
	// its window.close(), its Escape
	handle.onClose(() => {
		if (extPopupHandle === handle) extPopupPopover.close();
	});
}

/** another tab: its popup and any menu close (Chrome's do) */
function extTabChanged() {
	if (
		workerModeSwitching ||
		remoteModeSwitching ||
		torSwitching ||
		(subMenuOpen() && subMenuOwner?.id === 'menuProxy')
	)
		return;
	closePopovers();
}

/** Chrome's sections of its extensions menu, by the extensions' access to the site */
const EXT_SECTIONS = [
	{
		of: (interaction) => interaction === 'granted',
		title: 'Full access',
		note: 'These extensions can see and change information on this site.',
	},
	{
		of: (interaction) =>
			interaction === 'withheld' || interaction === 'activeTab',
		title: 'Access requested',
		note: 'To give an extension access to this site, click it.',
	},
	{
		of: () => true,
		title: 'No access needed',
		note: "These extensions don't need to see and change information on this site.",
	},
];

/** the puzzle piece's list: Chrome's extensions menu */
function renderExtPanel() {
	const focused = extPanel.contains(document.activeElement)
		? document.activeElement.dataset.ext
		: null;
	const head = element('div', 'extPanelTitle');
	head.append(element('span', '', 'Extensions'));
	const close = element('button', 'extRowMore extPanelClose');
	close.type = 'button';
	close.dataset.ext = 'close';
	close.title = 'Close';
	close.setAttribute('aria-label', 'Close');
	close.innerHTML = shieldIcon('close');
	close.addEventListener('click', () => extPanelPopover.close());
	head.append(close);
	extPanel.replaceChildren(head);
	const enabled = extInstalled.filter((info) => info.enabled);
	if (!enabled.length)
		extPanel.append(
			element(
				'p',
				'extPanelNote',
				extInstalled.length
					? 'Every extension is turned off.'
					: 'No extensions yet. Add one from the Chrome Web Store, a file or a folder.',
			),
		);
	const rows = enabled
		.map((info) => ({
			info,
			action: extShown.find((shown) => shown.id === info.id) ?? null,
		}))
		.sort((a, b) =>
			a.info.name.toLowerCase().localeCompare(b.info.name.toLowerCase()),
		);
	const used = new Set();
	for (const section of EXT_SECTIONS) {
		const members = rows.filter(
			(row) =>
				!used.has(row) &&
				section.of(row.action?.siteInteraction ?? extNoActionAccess(row.info)),
		);
		if (!members.length) continue;
		extPanel.append(
			element('div', 'extPanelHead', section.title),
			element('p', 'extPanelNote', section.note),
		);
		for (const row of members) {
			used.add(row);
			extPanel.append(extPanelRow(row.info, row.action));
		}
	}
	extPanel.append(element('div', 'extMenuRule'));
	const manage = element('button', 'pmMenuItem extManage');
	manage.type = 'button';
	manage.dataset.ext = 'manage';
	manage.innerHTML = `${shieldIcon('gear')}<span>Manage extensions</span>`;
	manage.addEventListener('click', () => {
		extPanelPopover.close();
		openExtensionsPage();
	});
	extPanel.append(manage);
	if (focused)
		extPanel.querySelector(`[data-ext="${CSS.escape(focused)}"]`)?.focus();
}

/** the section of an extension without a button: what it asks of the site */
function extNoActionAccess(info) {
	const page = activeTab ? pageUrl(activeTab) : '';
	if (!/^https?:/.test(page) || !info.requestedHosts.length) return 'none';
	return info.siteAccess.withheld ? 'withheld' : 'granted';
}

/** a row of the extensions menu: its button (icon, badge, name), its pin, its More options */
function extPanelRow(info, action) {
	const row = element('div', 'extRow');
	row.dataset.ext = info.id;
	const main = element('button', 'pmMenuItem extRowMain');
	main.type = 'button';
	main.dataset.ext = info.id;
	main.title = action?.tooltip ?? info.name;
	main.append(
		action
			? extIconArea(action, info.name)
			: extIconArea({ iconUrl: info.iconUrl, enabled: true }, info.name),
		element('span', 'extRowName', info.name),
	);
	// a button that is off for the tab is a disabled row (Chrome's); one
	// without a button has its menu
	main.disabled = !!action && !action.enabled;
	main.addEventListener('click', () =>
		action ? runExtAction(info.id, extPanelAnchor) : openExtMenu(info.id, main),
	);
	// a right click on the row opens its More options menu there
	row.addEventListener('contextmenu', (event) => {
		event.preventDefault();
		openExtMenu(info.id, main, { x: event.clientX, y: event.clientY }, 'menu');
	});
	row.append(main);
	if (action) {
		const pin = element(
			'button',
			`extRowMore extPin${info.pinned ? ' on' : ''}`,
		);
		pin.type = 'button';
		pin.dataset.ext = `${info.id}:pin`;
		pin.title = info.pinned ? 'Unpin' : 'Pin';
		pin.setAttribute(
			'aria-label',
			`${info.pinned ? 'Unpin' : 'Pin'} ${info.name}`,
		);
		pin.setAttribute('aria-pressed', String(info.pinned));
		pin.innerHTML = shieldIcon(info.pinned ? 'pinned' : 'pin');
		pin.addEventListener('click', async () => {
			try {
				await extApi().pin(info.id, !info.pinned);
				announceExt(info.pinned ? 'Extension unpinned' : 'Extension pinned');
			} catch (error) {
				extFailed(error);
			}
			syncExtensions();
		});
		row.append(pin);
	}
	const more = element('button', 'extRowMore');
	more.type = 'button';
	more.dataset.ext = `${info.id}:more`;
	more.title = 'More options';
	more.setAttribute('aria-label', `More options for ${info.name}`);
	more.setAttribute('aria-haspopup', 'menu');
	more.innerHTML = shieldIcon('more');
	more.addEventListener('click', () =>
		openExtMenu(info.id, more, null, 'menu'),
	);
	row.append(more);
	return row;
}

function openExtPanel(anchor) {
	extPanelAnchor = anchor;
	extPopupPopover.close();
	renderExtPanel();
	extPanelPopover.open(anchor);
	extPanel.querySelector('.extRowMain, .extManage')?.focus();
	syncExtensions();
}

extButton.addEventListener('click', () => {
	if (extPanelPopover.isOpen()) return extPanelPopover.close();
	openExtPanel(extButton);
});

/**
 * An extension's menu, entry for entry Chrome's (extensions.contextMenu):
 * from its button (`toolbar`, with Pin or Unpin) at the pointer of a right
 * click or under the button, or from its row's More options (`menu`)
 */
let extMenuOpenToken = 0;
async function openExtMenu(id, anchor, point = null, source = 'toolbar') {
	const token = ++extMenuOpenToken;
	const info = extInstalled.find((installed) => installed.id === id);
	if (!info) return;
	let entries;
	try {
		entries = await extApi().contextMenu(id, {
			source,
			developerMode: !!adblockConfig.developer,
			browserName: 'powerMouse',
		});
	} catch (error) {
		if (token !== extMenuOpenToken) return;
		return extFailed(error);
	}
	if (token !== extMenuOpenToken) return;
	if (!anchor || !anchor.isConnected || anchor.getClientRects().length === 0)
		return;
	closeSubmenu();
	extMenu.replaceChildren(...extMenuNodes(info, entries));
	extMenuPoint = point;
	extMenuPopover.open(anchor);
	extMenuItems(extMenu)[0]?.focus();
}

/** a menu's entries as the menu popover's rows */
function extMenuNodes(info, entries) {
	return entries.map((entry) => {
		if (entry.type === 'separator') return element('div', 'extMenuRule');
		const button = element('button', 'pmMenuItem extMenuEntry');
		button.type = 'button';
		button.tabIndex = -1;
		button.dataset.command = entry.command ?? '';
		button.setAttribute(
			'role',
			entry.type === 'radio'
				? 'menuitemradio'
				: entry.type === 'checkbox'
					? 'menuitemcheckbox'
					: 'menuitem',
		);
		if (entry.type === 'radio' || entry.type === 'checkbox')
			button.setAttribute('aria-checked', String(!!entry.checked));
		button.disabled = entry.enabled === false;
		button.append(
			element('span', `extMenuMark ${entry.type}`),
			element('span', 'extMenuLabel', entry.label ?? ''),
		);
		if (entry.type === 'submenu') {
			submenuItem(button, () => extMenuNodes(info, entry.children ?? []));
			return button;
		}
		button.addEventListener('click', () => {
			closeSubmenu();
			extMenuPopover.close();
			extPanelPopover.close();
			runExtMenuEntry(info, entry);
		});
		return button;
	});
}

const extMenuItems = (menu) =>
	[...menu.querySelectorAll('.pmMenuItem')].filter((item) => !item.disabled);

/** what an entry of an extension's menu does: the host's own, or the hub's */
async function runExtMenuEntry(info, entry) {
	const api = extApi();
	switch (entry.command) {
		case 'home':
		case 'learnMore':
			if (entry.url) navigate(entry.url, { newTab: true });
			return;
		case 'options':
			return openExtOptions(info.id);
		case 'uninstall':
			return confirmExtRemoval(info);
		case 'manage':
			return openExtensionsPage({ focus: info.id });
		case 'permissions':
			return openExtensionsPage({ focus: info.id, permissions: info.id });
		case 'inspect':
			// (the popup, without Chrome's developer tools: the host has none)
			return showExtPopup(info.id);
		default:
			try {
				await api.runMenuCommand(info.id, entry);
				if (entry.command === 'pin' || entry.command === 'unpin')
					announceExt(
						entry.command === 'pin' ? 'Extension pinned' : 'Extension unpinned',
					);
			} catch (error) {
				extFailed(error);
			}
			scheduleExtSync();
	}
}

/**
 * Chrome's removal dialog: 'Remove "<name>"?' with its icon, Remove and
 * Cancel, a bubble under its button (popped out) or the puzzle piece
 */
function confirmExtRemoval(info) {
	const anchor = info.hasAction ? extBarButton(info.id) : extAnchor(extButton);
	const dialog = element('div', 'extDialog');
	const head = element('div', 'extDialogHead');
	head.append(
		extIcon(info.name, info.iconUrl, 'extDialogIcon'),
		element('div', 'extDialogTitle', `Remove "${info.name}"?`),
	);
	const buttons = element('div', 'spRowButtons extDialogButtons');
	const remove = element('button', 'spBtn', 'Remove');
	remove.type = 'button';
	const cancel = element('button', 'spBtn ghost', 'Cancel');
	cancel.type = 'button';
	remove.addEventListener('click', async () => {
		extMenuPopover.close();
		try {
			// (its button leaves the bar: Chrome says nothing more)
			await extApi().remove(info.id);
		} catch (error) {
			extFailed(error);
		}
		syncExtensions();
	});
	cancel.addEventListener('click', () => extMenuPopover.close());
	buttons.append(remove, cancel);
	dialog.append(head, buttons);
	extMenu.replaceChildren(dialog);
	extMenuPoint = null;
	extMenuPopover.open(anchor);
	remove.focus();
}

/** its options page, in a tab of its own (the bar shows chrome-extension://) */
async function openExtOptions(id) {
	try {
		const options = await extApi().options(id);
		navigate(options.displayUrl, { newTab: true });
	} catch (error) {
		extFailed(error);
	}
}

// the extension menu's keys, as the menu's: the arrows, Home and End move
// (its submenu has its own), Tab leaves it, and no key reaches the tab
// manager behind it
addEventListener(
	'keydown',
	(event) => {
		if (!extMenuPopover.isOpen()) return;
		const items = extMenuItems(extMenu);
		const at = items.indexOf(document.activeElement);
		const next = {
			ArrowDown: (at + 1) % items.length,
			ArrowUp: (at <= 0 ? items.length : at) - 1,
			Home: 0,
			End: items.length - 1,
		}[event.key];
		if (event.key === 'Tab') return extMenuPopover.close();
		if (event.key === 'Escape') return; // the popover's own
		event.stopImmediatePropagation();
		if (next === undefined) return;
		event.preventDefault();
		items[next]?.focus();
	},
	true,
);

/** a key as the extensions' shortcuts are kept: its modifiers and its code */
const shortcutCode = (event) =>
	`${event.ctrlKey ? 1 : 0}${event.altKey ? 1 : 0}${event.shiftKey ? 1 : 0}${event.metaKey ? 1 : 0}:${event.code}`;

/** a manifest's suggested key (`Ctrl+Shift+Y`) as shortcutCode has it, null when it is none */
function manifestShortcut(text) {
	const mac = /Mac/i.test(navigator.platform);
	const keys = {
		ctrlKey: false,
		altKey: false,
		shiftKey: false,
		metaKey: false,
	};
	let code = '';
	for (const part of String(text)
		.split('+')
		.map((token) => token.trim())) {
		if (part === 'Ctrl') keys[mac ? 'metaKey' : 'ctrlKey'] = true;
		else if (part === 'Command') keys.metaKey = true;
		else if (part === 'MacCtrl') keys.ctrlKey = true;
		else if (part === 'Alt') keys.altKey = true;
		else if (part === 'Shift') keys.shiftKey = true;
		else if (/^[A-Z]$/i.test(part)) code = `Key${part.toUpperCase()}`;
		else if (/^[0-9]$/.test(part)) code = `Digit${part}`;
		else if (/^(Up|Down|Left|Right)$/.test(part)) code = `Arrow${part}`;
		else code = part;
	}
	return code ? shortcutCode({ ...keys, code }) : null;
}

/** the documents' ports that take the shortcuts' keys (KEY_HOOK) */
const extKeyPorts = new Set();

function setExtShortcuts(commands) {
	extShortcuts = new Map();
	for (const command of commands) {
		const code = command.shortcut && manifestShortcut(command.shortcut);
		if (code && !extShortcuts.has(code)) extShortcuts.set(code, command);
	}
	const keys = [...extShortcuts.keys()];
	for (const port of extKeyPorts) port.postMessage({ keys });
}

// an extension's shortcut, wherever the focus is: `_execute_action`
// clicks its button (or closes its open popup), any other command goes to
// commands.onCommand
addEventListener(
	'keydown',
	(event) => {
		const command = extShortcuts.get(shortcutCode(event));
		if (!command) return;
		event.preventDefault();
		runExtShortcut(command);
	},
	true,
);

async function runExtShortcut(command) {
	const execute = /^_execute_(page_|browser_)?action$/.test(command.name);
	if (execute && extPopupHandle?.id === command.id && extPopupPopover.isOpen())
		return extPopupPopover.close();
	let result;
	try {
		result = await extApi().runCommand(command.id, command.name);
	} catch (error) {
		return extFailed(error);
	}
	if (result === 'popup') showExtPopup(command.id);
}

/** follow the extensions once the controller is up */
function watchExtensions() {
	const api = extApi();
	if (!api) {
		extButton.hidden = true;
		menuExtensions.hidden = true;
		return;
	}
	extButton.hidden = false;
	menuExtensions.hidden = false;
	api.onChange((change) => {
		// an extension opened a tab while the host had none to open it from
		if (change.type === 'tab' && change.url)
			navigate(barUrl(change.url), { newTab: true });
		// action.openPopup(): its popup, for the tab it is about
		if (
			change.type === 'popup' &&
			activeTab &&
			change.tabId === controller.tabIdOf(activeTab.frame)
		)
			showExtPopup(change.id, { byUser: false });
		// another tab's badge: nothing on this bar changes
		if (
			change.type === 'action' &&
			change.tabId !== undefined &&
			activeTab &&
			change.tabId !== controller.tabIdOf(activeTab.frame)
		)
			return;
		// a Web Store theme the worker uninstalled (the store's Remove from
		// Chrome, a new theme that replaced it, Reset to default) leaves the
		// theme system too, shown or not
		if (change.type === 'removed' && change.id) forgetChromeTheme(change.id);
		scheduleExtSync();
	});
	api.onTheme(showChromeTheme);
	syncExtensions();
}

/** a Chrome theme (extensions.onTheme, themes()) as the theme system keeps it */
const pmThemeOf = (themes, theme) => ({
	...themes.fromChrome(theme.theme, theme),
	id: theme.id,
	name: theme.name,
	source: 'webstore',
	extensionId: theme.extensionId,
});

/** the theme system forgets the Web Store theme of an extension the worker removed */
function forgetChromeTheme(extensionId) {
	const themes = globalThis.PMTheme;
	const kept = themes
		?.list()
		.find(
			(theme) =>
				theme.source === 'webstore' && theme.extensionId === extensionId,
		);
	if (kept) themes.remove(kept.id).catch(() => {});
}

/** the Chrome theme shown (extensions.onTheme), as PMTheme last installed it */
let chromeThemeId = null;

/** hand a Chrome theme to the demo's theme system, when it has one (PMTheme owns the look) */
function showChromeTheme(theme) {
	const themes = globalThis.PMTheme;
	if (!themes?.fromChrome || !themes.install) return;
	// (one Chrome theme at a time: a new one replaces the last)
	if (chromeThemeId && chromeThemeId !== theme?.id)
		themes.uninstall?.(chromeThemeId);
	chromeThemeId = null;
	if (!theme) return;
	themes.install(pmThemeOf(themes, theme));
	chromeThemeId = theme.id;
}

// The default theme. A new profile has the Chrome Web Store theme Shooting
// Star (pink) installed and not shown, the way Chrome installs its default
// apps: an external extension named by its update URL, downloaded from the
// store's update service on the first run and recorded as offered, so one
// the user removes stays removed. It is seeded after boot, when the page is
// idle, through the controller's own Web Store install (the transport, the
// store's signature checked), and nothing waits for it: a download that
// fails is tried again on the next visit. A profile seeded before a default
// was added gets that one on its next visit. The package is not part of the
// demo: it is the author's, under the store's terms, and its pictures
// are under Flaticon's and Freepik's licences, none of which let it be
// redistributed. The deployment's config can name other ids
// (`defaultThemes`, the server's STOMP_DEFAULT_THEMES; the test suites turn
// it off, as Playwright starts Chrome with --disable-default-apps).
const DEFAULT_THEMES = Array.isArray(CFG.defaultThemes)
	? CFG.defaultThemes.filter((id) => /^[a-p]{32}$/.test(id))
	: ['joaodcepoceejhgkojhmnjknhaikcgoi'];
const THEMES_SEEDED_KEY = 'stomp-demo:themes-seeded';

function seededThemes() {
	try {
		const seeded = JSON.parse(UI_STORAGE.getItem(THEMES_SEEDED_KEY) || '[]');
		return Array.isArray(seeded) ? seeded : [];
	} catch {
		return [];
	}
}

/** install each default theme not offered yet, off; one at a time across the demo's windows */
async function seedDefaultThemes() {
	const api = extApi();
	const themes = globalThis.PMTheme;
	if (!api?.themes || !themes?.install) return;
	if (!DEFAULT_THEMES.some((id) => !seededThemes().includes(id))) return;
	const seed = async () => {
		for (const id of DEFAULT_THEMES) {
			if (seededThemes().includes(id)) continue;
			try {
				const find = async () =>
					(await api.themes()).find((theme) => theme.extensionId === id);
				// (already there: the user installed it, or a seed the page
				// closed under kept the worker's half)
				let theme = await find();
				if (!theme) {
					await api.install(id, { enabled: false });
					theme = await find();
				}
				if (!theme) continue;
				if (!themes.list().some((kept) => kept.id === theme.id))
					await themes.install(pmThemeOf(themes, theme), {
						show: theme.enabled,
					});
				safeStorageSet(
					UI_STORAGE,
					THEMES_SEEDED_KEY,
					JSON.stringify([...seededThemes(), id]),
				);
			} catch (error) {
				console.warn(`The default theme ${id} was not installed:`, error);
			}
		}
	};
	if (navigator.locks)
		await navigator.locks.request(
			THEMES_SEEDED_KEY,
			{ ifAvailable: true },
			(lock) => lock && seed(),
		);
	else await seed();
}

/** About: the proxy's build and what the console badges said */
function buildAboutPage() {
	shieldsPage.dataset.view = 'about';
	shieldsPage.innerHTML = `
		<div class="spHead">
			<img class="aboutMark" src="/pm/logo.png" width="28" height="28" alt="" draggable="false" />
			<h2 class="spTitle" id="shieldsPageTitle">About STomp</h2>
			<button class="spClose" id="spClose" type="button" aria-label="Close">×</button>
		</div>
		<div class="spBody">
			<section class="spSection">
				<h3 class="spSectionTitle">Build</h3>
				<dl class="aboutFacts" id="aboutBuild"></dl>
			</section>
			<section class="spSection">
				<h3 class="spSectionTitle">This session</h3>
				<dl class="aboutFacts" id="aboutSession"></dl>
			</section>
		</div>`;
	shieldsPage
		.querySelector('#spClose')
		.addEventListener('click', closeShieldsPage);
	fillAbout();
	refreshAbout();
}

/** the server's answer as it is now, not the last poll's */
async function refreshAbout() {
	try {
		serverStatus = await (await fetch('/api/status')).json();
		uptimeAt = [serverStatus.uptime, Date.now()];
	} catch {
		if (!serverStatus) serverStatus = { unavailable: true };
	}
	if (shieldsPageOpen() && shieldsPage.dataset.view === 'about') fillAbout();
}

function fillAbout() {
	const status = serverStatus;
	const build = status?.build;
	const list = (id, rows) => {
		const facts = shieldsPage.querySelector(`#${id}`);
		facts.replaceChildren();
		for (const [fact, label, value, datetime, title] of rows) {
			if (value === undefined || value === null || value === '') continue;
			const row = document.createElement('div');
			row.className = 'aboutRow';
			row.dataset.fact = fact;
			const term = document.createElement('dt');
			term.textContent = label;
			const detail = document.createElement('dd');
			if (title) detail.title = title;
			if (datetime) {
				const time = document.createElement('time');
				time.dateTime = datetime;
				time.textContent = value;
				detail.append(time);
			} else detail.textContent = value;
			row.append(term, detail);
			facts.append(row);
		}
	};
	const date = build?.date ? new Date(build.date) : null;
	// a page or a service worker of another build than the server's (a deploy
	// under way) says so; the same build is not repeated
	const running = (value) =>
		value && build?.build && value !== build.build ? value : null;
	list(
		'aboutBuild',
		status && !status.unavailable
			? [
					['version', 'Version', build?.version ?? status.version],
					['build', 'Build', build?.build],
					['commit', 'Commit', build?.commit?.slice(0, 7), null, build?.commit],
					[
						'date',
						'Build date',
						date &&
							new Intl.DateTimeFormat(undefined, {
								dateStyle: 'long',
								timeStyle: 'short',
							}).format(date),
						build?.date,
					],
					['page', 'This page', running(controller?.build)],
					['worker', 'Service worker', running(controller?.config?.build)],
				]
			: [['status', 'Status', status?.unavailable ? 'Unavailable' : 'Loading']],
	);
	// the console badges' facts (mode, transport, controller), and the server
	list('aboutSession', [
		...[...badgeFacts]
			.filter(([label]) => label !== 'STomp')
			.map(([label, value]) => [label.toLowerCase(), label, value]),
		[
			'transportlog',
			'Transport log',
			transportDebugOn()
				? 'On: a [net] line on the console for each connection'
				: "Off; ?transportdebug, or localStorage['stomp:debug-transport'] = '1' and a reload, puts a [net] line for each connection on the console",
		],
		['server', 'Server', serverFact()],
	]);
}

// ---- Settings: the theme -----------------------------------------------------
// The menu's Settings (the settings-page dialog): the theme picker, over
// globalThis.PMTheme (pm/theme.js, docs/themes.md). Default, Light, Dark,
// SystemYA Light, Follow system, then Chrome Web Store themes with
// Remove; installing one there switches to it, as in Chrome. The choice is
// kept in this page's localStorage, as the other settings are.
const THEME_STORE = 'https://chromewebstore.google.com/category/themes';

/** a theme's swatch: its frame, its bar, its page and its accent */
function themeSwatch(theme) {
	const swatch = element('span', 'spThemeSwatch');
	swatch.setAttribute('aria-hidden', 'true');
	const builtinPreview = (id) =>
		globalThis.PMTheme?.list?.().find((other) => other.id === id)?.preview;
	const halves =
		theme.id === 'system'
			? [builtinPreview('light'), builtinPreview('dark')].filter(Boolean)
			: [
					theme.preview ?? {
						frame: theme.tokens.frame,
						toolbar: theme.tokens.toolbar,
						ntp: theme.tokens.ntp,
						accent: theme.tokens.accent,
						text: theme.tokens['ntp-text'],
					},
				];
	for (const colours of halves) {
		const part = element('span', 'spThemeHalf');
		part.style.setProperty('--frame', colours.frame);
		part.style.setProperty('--bar', colours.toolbar);
		part.style.setProperty('--page', colours.ntp);
		part.style.setProperty('--dot', colours.accent);
		// (a picture per scale: the one at 100%, else the first)
		let frameImage = theme.images?.theme_frame;
		if (frameImage && typeof frameImage === 'object')
			frameImage = frameImage['100_percent'] ?? Object.values(frameImage)[0];
		if (typeof frameImage === 'string' && frameImage !== 'stored')
			part.style.setProperty(
				'--frame-image',
				`url("${String(frameImage).replace(/"/g, '%22')}")`,
			);
		swatch.append(part);
	}
	return swatch;
}

function themeNote(theme) {
	if (theme.id === 'system')
		return `Light or Dark, as your system is set (${theme.scheme} now)`;
	if (theme.id === 'default') return 'The powerMouse look';
	if (theme.id === 'dark') return 'The powerMouse look, solid black top bar';
	if (theme.id === 'systemya-light')
		return 'Original black homepage, solid white bars';
	if (theme.source === 'builtin') return 'Built in';
	return 'From the Chrome Web Store';
}

function renderThemes(focusId = null) {
	const themes = globalThis.PMTheme;
	const box = shieldsPage.querySelector('#spThemes');
	if (!box || !themes) return;
	const chosen = themes.current().id;
	box.replaceChildren();
	for (const theme of themes.list()) {
		const row = element('div', 'spTheme');
		const pick = element('button', 'spThemePick');
		pick.type = 'button';
		pick.setAttribute('role', 'radio');
		pick.setAttribute('aria-checked', String(theme.id === chosen));
		pick.tabIndex = theme.id === chosen ? 0 : -1;
		pick.dataset.theme = theme.id;
		const text = element('span', 'spRowText');
		text.append(
			element('span', 'spRowLabel', theme.name),
			element('span', 'spRowSub', themeNote(theme)),
		);
		pick.append(themeSwatch(theme), text, element('span', 'spThemeMark'));
		// the change event redraws the list, the focus on the chosen one
		pick.addEventListener('click', () => themes.apply(theme.id));
		row.append(pick);
		if (theme.source !== 'builtin') {
			const remove = element('button', 'spBtn ghost spThemeRemove', 'Remove');
			remove.type = 'button';
			remove.dataset.theme = theme.id;
			remove.setAttribute('aria-label', `Remove ${theme.name}`);
			remove.addEventListener('click', async () => {
				// a Web Store theme is uninstalled, as Chrome removes the theme
				// it resets; the theme system forgets it either way
				if (theme.extensionId && extApi())
					await Promise.resolve()
						.then(() => extApi().remove(theme.extensionId))
						.catch(() => {});
				await themes.remove(theme.id);
				setShieldsPageStatus(`Removed ${theme.name}.`);
				renderThemes(themes.current().id);
			});
			row.append(remove);
		}
		box.append(row);
	}
	if (focusId)
		box
			.querySelector(`.spThemePick[data-theme="${CSS.escape(focusId)}"]`)
			?.focus();
}

// Page appearance: Chrome's mode (Settings > Appearance, and Customize
// Chrome's Light, Dark and Device), which is what the pages' prefers-color-scheme
// is. Match theme stands for Device: the theme's own scheme, Default's dark.
const PAGE_MODES = [
	['theme', 'Match theme'],
	['light', 'Light'],
	['dark', 'Dark'],
];

function pageModeNote(mode) {
	if (mode === 'theme') {
		const scheme = globalThis.PMTheme?.current?.()?.scheme;
		return scheme
			? `Light or dark as the theme is (${scheme} now)`
			: 'Light or dark as the theme is';
	}
	return `Pages are shown ${mode}, whatever the theme`;
}

function renderPageModes(focusMode = null) {
	const themes = globalThis.PMTheme;
	const box = shieldsPage.querySelector('#spPageModes');
	if (!box || !themes) return;
	const chosen = themes.pageMode();
	box.replaceChildren();
	for (const [mode, name] of PAGE_MODES) {
		const pick = element('button', 'spThemePick spModePick');
		pick.type = 'button';
		pick.setAttribute('role', 'radio');
		pick.setAttribute('aria-checked', String(mode === chosen));
		pick.tabIndex = mode === chosen ? 0 : -1;
		pick.dataset.pageMode = mode;
		const text = element('span', 'spRowText');
		text.append(
			element('span', 'spRowLabel', name),
			element('span', 'spRowSub', pageModeNote(mode)),
		);
		pick.append(text, element('span', 'spThemeMark'));
		pick.addEventListener('click', () => themes.setPageMode(mode));
		box.append(pick);
	}
	if (focusMode)
		box
			.querySelector(`.spModePick[data-page-mode="${CSS.escape(focusMode)}"]`)
			?.focus();
}

/** a radio group's keys: the arrows move the choice along `selector`'s picks */
function radioKeys(group, selector) {
	group.addEventListener('keydown', (event) => {
		const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[
			event.key
		];
		if (!step) return;
		const picks = [...group.querySelectorAll(selector)];
		const at = picks.indexOf(document.activeElement);
		if (at < 0) return;
		event.preventDefault();
		const next = picks[(at + step + picks.length) % picks.length];
		next.focus();
		next.click();
	});
}

function buildSettingsPage() {
	shieldsPage.dataset.view = 'settings';
	shieldsPage.innerHTML = `
		<div class="spHead">
			<h2 class="spTitle" id="shieldsPageTitle">Settings</h2>
			<button class="spClose" id="spClose" type="button" aria-label="Close">×</button>
		</div>
		<div class="spBody">
			<section class="spSection">
				<h3 class="spSectionTitle" id="spThemeTitle">Theme</h3>
				<p class="spSectionNote">The colours of the bars, menus, dialogs and the home page. A theme from the Chrome Web Store installs here too, and is shown as soon as it is added.</p>
				<div class="spThemes" id="spThemes" role="radiogroup" aria-labelledby="spThemeTitle"></div>
				<div class="spRowButtons">
					<button class="spBtn ghost" id="spGetThemes" type="button">Get themes</button>
				</div>
			</section>
			<section class="spSection">
				<h3 class="spSectionTitle" id="spPageModeTitle">Page appearance</h3>
				<p class="spSectionNote">Whether websites are shown light or dark, as Chrome's mode sets it: what pages read for prefers-color-scheme and send as Sec-CH-Prefers-Color-Scheme. Open pages change with it.</p>
				<div class="spThemes" id="spPageModes" role="radiogroup" aria-labelledby="spPageModeTitle"></div>
			</section>
			<section class="spSection">
				<h3 class="spSectionTitle">Network</h3>
				<div class="spRows">
					<button class="spSettingRow nav" id="spOpenConnection" type="button">
						<span class="spRowText">
							<span class="spRowLabel">Connection settings</span>
							<span class="spRowSub">${escapeHtml(formatConnectionBadge(loadConnectionConfig()).label)}</span>
						</span>
					</button>
				</div>
			</section>${
				OFFLINE
					? `
			<section class="spSection">
				<h3 class="spSectionTitle">Wisp server</h3>
				<p class="spSectionNote">This file is not served by a STomp server, so it tunnels through the wisp server named here. Empty means the one it was built with, ${escapeHtml(OFFLINE.wisp.builtIn)}. The page starts again with the new one.</p>
				<div class="spAddRow">
					<input class="spInput" id="spWisp" type="url" inputmode="url" placeholder="${escapeHtml(OFFLINE.wisp.builtIn)}" value="${escapeHtml(OFFLINE.wisp.saved ?? '')}" aria-label="Wisp server URL" />
					<button class="spBtn" id="spWispSave" type="button">Save</button>
				</div>
			</section>`
					: ''
			}
			<div class="spStatus" id="spStatus" aria-live="polite"></div>
		</div>`;
	const page = (selector) => shieldsPage.querySelector(selector);
	page('#spClose').addEventListener('click', closeShieldsPage);
	if (OFFLINE)
		page('#spWispSave').addEventListener('click', () => {
			const asked = page('#spWisp').value.trim();
			if (asked && !/^wss?:\/\//i.test(asked)) {
				page('#spStatus').textContent =
					'A wisp server address starts with wss:// or ws://';
				return;
			}
			OFFLINE.wisp.save(asked);
		});
	page('#spGetThemes').addEventListener('click', () => {
		closeShieldsPage();
		navigate(THEME_STORE, { newTab: true });
	});
	page('#spOpenConnection')?.addEventListener('click', () => {
		openShieldsPage('connection', 'settings');
	});
	radioKeys(page('#spThemes'), '.spThemePick');
	radioKeys(page('#spPageModes'), '.spModePick');
	renderThemes();
	renderPageModes();
}

function buildConnectionPage() {
	shieldsPage.dataset.view = 'connection';
	const backBtn =
		shieldsPageFrom === 'settings'
			? '<button class="spBack" id="spBack" type="button" aria-label="Back to Settings">‹</button>'
			: '';
	shieldsPage.innerHTML = `
		<div class="spHead">
			${backBtn}
			<h2 class="spTitle" id="shieldsPageTitle">Connection settings</h2>
			<button class="spClose" id="spClose" type="button" aria-label="Close">×</button>
		</div>
		<div class="spBody">
			<section class="spSection" id="spConnection">
				<h3 class="spSectionTitle" id="spConnTitle">Connection type</h3>
				<p class="spSectionNote">Choose how proxied traffic connects. Changes apply live without reloading your tabs.</p>
				<div class="spThemes" id="spConnModes" role="radiogroup" aria-labelledby="spConnTitle"></div>
				<div id="spConnCard"></div>
			</section>
			<div class="spStatus" id="spStatus" aria-live="polite"></div>
		</div>`;
	const page = (selector) => shieldsPage.querySelector(selector);
	page('#spClose').addEventListener('click', closeShieldsPage);
	page('#spBack')?.addEventListener('click', () => openShieldsPage('settings'));
	radioKeys(page('#spConnModes'), '.spConnPick');
	renderConnectionSettings();
}

function renderConnectionSettings(selectedMode) {
	const modesEl = shieldsPage.querySelector('#spConnModes');
	const cardEl = shieldsPage.querySelector('#spConnCard');
	const statusEl = shieldsPage.querySelector('#spStatus');
	if (!modesEl || !cardEl) return;

	const saved = loadConnectionConfig();
	const activeMode = selectedMode ?? (TOR_REQUESTED ? 'tor' : saved.mode);

	const setConnStatus = (text, bad = false) => {
		if (!statusEl) return;
		statusEl.textContent = text;
		statusEl.className = `spStatus${text ? ' show' : ''}${bad ? ' bad' : ''}`;
	};

	const modeOptions = [
		{ id: 'direct', label: 'Direct', note: 'Default relay connection' },
		{ id: 'proxy', label: 'Proxy', note: 'SOCKS5, SOCKS4/4a, HTTP, or HTTPS' },
		{ id: 'wireguard', label: 'WireGuard', note: 'VPN tunnel configuration' },
		...(TOR_CLIENT
			? [{ id: 'tor', label: 'Tor', note: '.onion and Tor exit' }]
			: []),
	];
	modesEl.innerHTML = modeOptions
		.map(
			(m) => `
			<button class="spThemePick spConnPick" type="button" role="radio"
				aria-checked="${activeMode === m.id ? 'true' : 'false'}"
				tabindex="${activeMode === m.id ? '0' : '-1'}"
				data-conn-mode="${m.id}">
				<span class="spRowText">
					<span class="spRowLabel">${escapeHtml(m.label)}</span>
					<span class="spRowSub">${escapeHtml(m.note)}</span>
				</span>
				<span class="spThemeMark" aria-hidden="true"></span>
			</button>`,
		)
		.join('');
	for (const btn of modesEl.querySelectorAll('.spConnPick')) {
		btn.addEventListener('click', () => {
			setConnStatus('');
			renderConnectionSettings(btn.dataset.connMode);
		});
	}

	if (activeMode === 'direct') {
		cardEl.innerHTML = `
			<div class="spConnCard">
				<div class="spConnHint">Traffic connects directly through the default relay${TOR_REQUESTED ? ' (Tor is currently active; Apply switches back to Direct).' : '.'}</div>
				<div class="spRowButtons">
					<button class="spBtn" id="spConnApply" type="button">Use Direct</button>
				</div>
			</div>`;
		cardEl.querySelector('#spConnApply').addEventListener('click', async () => {
			setConnStatus('Switching to Direct…');
			persistConnectionConfig({ mode: 'direct' });
			if (TOR_REQUESTED) {
				await switchTorMode(false);
			} else {
				await switchTransport(preferredTransport());
			}
			setConnStatus('Connected directly.');
			renderConnectionSettings('direct');
		});
		return;
	}

	if (activeMode === 'tor') {
		cardEl.innerHTML = `
			<div class="spConnCard">
				<div class="spConnHint">${
					TOR_REQUESTED
						? escapeHtml(torReadyStatus())
						: 'Routes proxied TCP traffic through the in-browser Tor client and enables .onion addresses.'
				}</div>
				<div class="spRowButtons">
					<button class="spBtn" id="spConnTorToggle" type="button">${
						TOR_REQUESTED ? 'Disable Tor' : 'Enable Tor'
					}</button>
					${
						TOR_REQUESTED
							? '<button class="spBtn ghost" id="spConnTorNewId" type="button">New identity</button>'
							: ''
					}
				</div>
			</div>`;
		cardEl
			.querySelector('#spConnTorToggle')
			.addEventListener('click', async () => {
				setConnStatus(TOR_REQUESTED ? 'Disabling Tor…' : 'Enabling Tor…');
				await switchTorMode(!TOR_REQUESTED);
			});
		cardEl.querySelector('#spConnTorNewId')?.addEventListener('click', () => {
			requestTorNewIdentity();
			setConnStatus('Requested a fresh Tor circuit.');
		});
		return;
	}

	if (activeMode === 'proxy') {
		const p =
			saved.mode === 'proxy'
				? saved
				: { type: 'socks5', host: '', port: 1080, username: '', password: '' };
		cardEl.innerHTML = `
			<div class="spConnCard">
				${
					TOR_REQUESTED
						? '<div class="spCallout warn">Tor mode is currently active. Applying a proxy switches Tor off live.</div>'
						: ''
				}
				<div class="spConnField">
					<label for="spProxyType">Protocol</label>
					<select class="shieldsSelect" id="spProxyType">
						<option value="socks5"${p.type === 'socks5' ? ' selected' : ''}>SOCKS5 (remote DNS)</option>
						<option value="socks4a"${p.type === 'socks4a' ? ' selected' : ''}>SOCKS4a</option>
						<option value="socks4"${p.type === 'socks4' ? ' selected' : ''}>SOCKS4</option>
						<option value="http"${p.type === 'http' ? ' selected' : ''}>HTTP CONNECT</option>
						<option value="https"${p.type === 'https' ? ' selected' : ''}>HTTPS CONNECT</option>
					</select>
				</div>
				<div class="spConnGrid hostPort">
					<div class="spConnField">
						<label for="spProxyHost">Server hostname or IP</label>
						<input class="spInput" id="spProxyHost" type="text" autocomplete="off" spellcheck="false"
							placeholder="127.0.0.1 or proxy.example.com" value="${escapeHtml(p.host)}" />
					</div>
					<div class="spConnField">
						<label for="spProxyPort">Port</label>
						<input class="spInput" id="spProxyPort" type="number" min="1" max="65535"
							placeholder="${DEFAULT_PROXY_PORTS[p.type] || 1080}" value="${escapeHtml(String(p.port || ''))}" />
					</div>
				</div>
				<div class="spConnGrid">
					<div class="spConnField">
						<label for="spProxyUser">Username (optional)</label>
						<input class="spInput" id="spProxyUser" type="text" autocomplete="off" spellcheck="false"
							value="${escapeHtml(p.username || '')}" />
					</div>
					<div class="spConnField">
						<label for="spProxyPass">Password (optional)</label>
						<input class="spInput" id="spProxyPass" type="password" autocomplete="off"
							value="${escapeHtml(p.password || '')}" />
					</div>
				</div>
				<div class="spRowButtons">
					<button class="spBtn" id="spConnApply" type="button">Apply proxy</button>
					<button class="spBtn ghost" id="spConnReset" type="button">Reset to Direct</button>
				</div>
			</div>`;
		const typeEl = cardEl.querySelector('#spProxyType');
		const hostEl = cardEl.querySelector('#spProxyHost');
		const portEl = cardEl.querySelector('#spProxyPort');
		const userEl = cardEl.querySelector('#spProxyUser');
		const passEl = cardEl.querySelector('#spProxyPass');
		typeEl.addEventListener('change', () => {
			portEl.placeholder = String(DEFAULT_PROXY_PORTS[typeEl.value] || 1080);
		});
		// Auto-parse if user pastes a full proxy URL into Host
		hostEl.addEventListener('paste', (event) => {
			const pasted = (event.clipboardData?.getData('text') || '').trim();
			if (!/:\/\//.test(pasted)) return;
			const parsed = parseConnectionString(pasted);
			if (parsed.mode === 'proxy') {
				event.preventDefault();
				typeEl.value = parsed.type;
				hostEl.value = parsed.host;
				portEl.value = String(parsed.port);
				userEl.value = parsed.username || '';
				passEl.value = parsed.password || '';
			}
		});
		cardEl.querySelector('#spConnApply').addEventListener('click', async () => {
			const type = typeEl.value;
			const cfg = {
				mode: 'proxy',
				type,
				host: hostEl.value.trim(),
				port: Number(portEl.value.trim() || DEFAULT_PROXY_PORTS[type] || 1080),
				username: userEl.value,
				password: passEl.value,
			};
			const err = validateConnectionConfig(cfg);
			if (err) {
				setConnStatus(err, true);
				return;
			}
			setConnStatus(
				`Connecting via ${cfg.type.toUpperCase()} ${cfg.host}:${cfg.port}…`,
			);
			persistConnectionConfig(cfg);
			if (TOR_REQUESTED) await switchTorMode(false);
			else await switchTransport(preferredTransport());
			setConnStatus(
				`Active: ${cfg.type.toUpperCase()} ${cfg.host}:${cfg.port}`,
			);
			renderConnectionSettings('proxy');
		});
		cardEl.querySelector('#spConnReset').addEventListener('click', async () => {
			persistConnectionConfig({ mode: 'direct' });
			if (TOR_REQUESTED) await switchTorMode(false);
			else await switchTransport(preferredTransport());
			setConnStatus('Reset to Direct.');
			renderConnectionSettings('direct');
		});
		return;
	}

	// WireGuard mode
	const wg =
		saved.mode === 'wireguard'
			? saved
			: {
					privateKey: '',
					peerPublicKey: '',
					endpoint: '',
					address: '10.66.66.2/32',
					presharedKey: '',
					dns: '',
					mtu: '',
					keepalive: '',
					bridge: '',
					module: '',
				};
	cardEl.innerHTML = `
		<div class="spConnCard">
			${
				TOR_REQUESTED
					? '<div class="spCallout warn">Tor mode is currently active. Applying WireGuard switches Tor off live.</div>'
					: ''
			}
			<div class="spConnTools">
				<button class="spBtn ghost" id="spWgImportBtn" type="button">Import .conf</button>
				<button class="spBtn ghost" id="spWgPasteBtn" type="button">Paste wg0.conf</button>
				<input id="spWgFile" type="file" accept=".conf,.ini,.txt" hidden />
			</div>
			<div class="spConnField" id="spWgIniWrap" hidden>
				<label for="spWgIni">wg-quick configuration ([Interface] / [Peer])</label>
				<textarea class="spConnTextarea" id="spWgIni" spellcheck="false" placeholder="[Interface]\nPrivateKey = ...\nAddress = 10.66.66.2/32\n\n[Peer]\nPublicKey = ...\nEndpoint = vpn.example.com:51820"></textarea>
			</div>
			<div class="spConnGrid">
				<div class="spConnField">
					<label for="spWgPrivateKey">Private key</label>
					<div class="spConnSecretRow">
						<input class="spInput" id="spWgPrivateKey" type="password" autocomplete="off" spellcheck="false"
							placeholder="32-byte base64" value="${escapeHtml(wg.privateKey)}" />
						<button class="spBtn ghost spConnSecretBtn" id="spWgReveal" type="button">Show</button>
					</div>
				</div>
				<div class="spConnField">
					<label for="spWgPeerKey">Peer public key</label>
					<input class="spInput" id="spWgPeerKey" type="text" autocomplete="off" spellcheck="false"
						placeholder="32-byte base64" value="${escapeHtml(wg.peerPublicKey)}" />
				</div>
			</div>
			<div class="spConnGrid">
				<div class="spConnField">
					<label for="spWgEndpoint">Endpoint</label>
					<input class="spInput" id="spWgEndpoint" type="text" autocomplete="off" spellcheck="false"
						placeholder="vpn.example.com:51820" value="${escapeHtml(wg.endpoint)}" />
				</div>
				<div class="spConnField">
					<label for="spWgAddress">Interface address</label>
					<input class="spInput" id="spWgAddress" type="text" autocomplete="off" spellcheck="false"
						placeholder="10.66.66.2/32" value="${escapeHtml(wg.address)}" />
				</div>
			</div>
			<details class="spConnAdvanced">
				<summary>Advanced</summary>
				<div class="spConnAdvancedBody">
					<div class="spConnGrid">
						<div class="spConnField">
							<label for="spWgDns">DNS (optional)</label>
							<input class="spInput" id="spWgDns" type="text" autocomplete="off" spellcheck="false"
								placeholder="1.1.1.1" value="${escapeHtml(wg.dns)}" />
						</div>
						<div class="spConnField">
							<label for="spWgMtu">MTU (optional)</label>
							<input class="spInput" id="spWgMtu" type="number" min="576" max="65535"
								placeholder="1280" value="${escapeHtml(wg.mtu)}" />
						</div>
					</div>
					<div class="spConnGrid">
						<div class="spConnField">
							<label for="spWgPsk">Preshared key (optional)</label>
							<input class="spInput" id="spWgPsk" type="password" autocomplete="off" spellcheck="false"
								placeholder="32-byte base64" value="${escapeHtml(wg.presharedKey)}" />
						</div>
						<div class="spConnField">
							<label for="spWgKeepalive">Persistent keepalive (s)</label>
							<input class="spInput" id="spWgKeepalive" type="number" min="0" max="65535"
								placeholder="25" value="${escapeHtml(wg.keepalive)}" />
						</div>
					</div>
				</div>
			</details>
			<div class="spRowButtons">
				<button class="spBtn" id="spConnApply" type="button">Apply WireGuard</button>
				<button class="spBtn ghost" id="spConnReset" type="button">Reset to Direct</button>
			</div>
		</div>`;

	const privEl = cardEl.querySelector('#spWgPrivateKey');
	const pubEl = cardEl.querySelector('#spWgPeerKey');
	const epEl = cardEl.querySelector('#spWgEndpoint');
	const addrEl = cardEl.querySelector('#spWgAddress');
	const dnsEl = cardEl.querySelector('#spWgDns');
	const mtuEl = cardEl.querySelector('#spWgMtu');
	const pskEl = cardEl.querySelector('#spWgPsk');
	const kaEl = cardEl.querySelector('#spWgKeepalive');
	const iniWrap = cardEl.querySelector('#spWgIniWrap');
	const iniEl = cardEl.querySelector('#spWgIni');
	const fileEl = cardEl.querySelector('#spWgFile');
	const revealBtn = cardEl.querySelector('#spWgReveal');

	const readWgForm = () => ({
		mode: 'wireguard',
		privateKey: privEl.value.trim(),
		peerPublicKey: pubEl.value.trim(),
		endpoint: epEl.value.trim(),
		address: addrEl.value.trim(),
		presharedKey: pskEl.value.trim(),
		dns: dnsEl.value.trim(),
		mtu: mtuEl.value.trim(),
		keepalive: kaEl.value.trim(),
	});
	const fillFromIni = (text) => {
		const parsed = parseWgIniClient(text);
		if (parsed.privateKey) privEl.value = parsed.privateKey;
		if (parsed.peerPublicKey) pubEl.value = parsed.peerPublicKey;
		if (parsed.endpoint) epEl.value = parsed.endpoint;
		if (parsed.address) addrEl.value = parsed.address;
		if (parsed.presharedKey) pskEl.value = parsed.presharedKey;
		if (parsed.dns) dnsEl.value = parsed.dns;
		if (parsed.mtu) mtuEl.value = parsed.mtu;
		if (parsed.keepalive) kaEl.value = parsed.keepalive;
	};
	revealBtn.addEventListener('click', () => {
		const showing = privEl.type === 'text';
		privEl.type = showing ? 'password' : 'text';
		revealBtn.textContent = showing ? 'Show' : 'Hide';
	});
	cardEl.querySelector('#spWgImportBtn').addEventListener('click', () => {
		fileEl.click();
	});
	fileEl.addEventListener('change', async () => {
		const file = fileEl.files?.[0];
		if (!file) return;
		const text = await file.text();
		fillFromIni(text);
		iniEl.value = text;
		setConnStatus(`Imported ${file.name}.`);
	});
	cardEl.querySelector('#spWgPasteBtn').addEventListener('click', () => {
		const willShow = iniWrap.hidden;
		iniWrap.hidden = !willShow;
		if (willShow && !iniEl.value.trim())
			iniEl.value = formatWgIniClient(readWgForm());
		if (willShow) iniEl.focus();
	});
	iniEl.addEventListener('input', () => {
		fillFromIni(iniEl.value);
	});
	cardEl.querySelector('#spConnApply').addEventListener('click', async () => {
		const cfg = readWgForm();
		const err = validateConnectionConfig(cfg);
		if (err) {
			setConnStatus(err, true);
			return;
		}
		setConnStatus(`Connecting WireGuard (${cfg.endpoint})…`);
		persistConnectionConfig(cfg);
		if (TOR_REQUESTED) await switchTorMode(false);
		else await switchTransport(preferredTransport());
		setConnStatus(`Active: WireGuard (${cfg.endpoint})`);
		renderConnectionSettings('wireguard');
	});
	cardEl.querySelector('#spConnReset').addEventListener('click', async () => {
		persistConnectionConfig({ mode: 'direct' });
		if (TOR_REQUESTED) await switchTorMode(false);
		else await switchTransport(preferredTransport());
		setConnStatus('Reset to Direct.');
		renderConnectionSettings('direct');
	});
}

// another window, Follow system or an install changed the theme: the open
// picker follows
globalThis.PMTheme?.addEventListener?.('change', () => {
	if (shieldsPageOpen() && shieldsPage.dataset.view === 'settings') {
		const inside = shieldsPage.contains(document.activeElement);
		const focused = document.activeElement?.dataset ?? {};
		renderThemes(inside ? (focused.theme ?? null) : null);
		renderPageModes(inside ? (focused.pageMode ?? null) : null);
	}
});

// A page named in the address (a reload or a restored session at a token,
// an old link's or an embedder's fragment) is in the browser view from the
// first paint (index.html's .opening), never after a frame of the home
// screen: the view's classes take that over here, and the tab comes as soon
// as the controller is up, in the view a press before Ready shows (navigate)
const opening = document.documentElement.classList.contains('opening');
const openedAt = openedRecord ? openedToken : location.hash;
if (opening) {
	showBrowser();
	syncToolbar(); // no tab yet: nothing to go back to
}
document.documentElement.classList.remove('opening');

async function bootWithRetry() {
	let lastError;
	for (let attempt = 0; attempt < 3; attempt++) {
		const genBefore = controllerStartGen;
		try {
			return await boot();
		} catch (error) {
			if (
				controllerStartGen > genBefore + 1 ||
				remoteModeSwitching ||
				workerModeSwitching ||
				torSwitching
			) {
				return;
			}
			lastError = error;
			const msg = error?.message || String(error || '');
			const transient =
				/service worker|registration|redundant|controller closed|timed out|abort|network/i.test(
					msg,
				);
			if (!transient || attempt === 2) throw error;
			await new Promise((resolve) => setTimeout(resolve, 150));
			if (
				controllerStartGen > genBefore + 1 ||
				remoteModeSwitching ||
				workerModeSwitching ||
				torSwitching
			) {
				return;
			}
			try {
				controller?.close?.();
			} catch {}
			controller = null;
		}
	}
	throw lastError;
}

let ensureControllerPromise = null;
function ensureController() {
	if (controller) return Promise.resolve(controller);
	if (ensureControllerPromise) return ensureControllerPromise;
	ensureControllerPromise = bootWithRetry()
		.then(() => controller)
		.catch((error) => {
			badge('Error', error.message, 'red');
			console.error(error);
			setStatus(`Error: ${error.message}`, true);
			return null;
		})
		.finally(() => {
			ensureControllerPromise = null;
		});
	booted = ensureControllerPromise;
	return ensureControllerPromise;
}

booted = bootWithRetry();
// a launch of the installed app (a shortcut, a link, a share), and its
// worker once the proxy is up and the page idle
launchFromAddress();
watchLaunches();
booted
	.catch(() => {})
	.then(() =>
		(globalThis.requestIdleCallback ?? setTimeout)(registerAppWorker, {
			timeout: 3000,
		}),
	);
let bootSettled = false;
const clearStuckBootClasses = () => {
	document.documentElement.classList.remove('opening', 'restoring');
};
const bootStallTimer = setTimeout(clearStuckBootClasses, 15000);
window.__pmBooted = true;
try {
	sessionStorage.removeItem('pm:boot-recover');
} catch {}
booted
	.then(async () => {
		try {
			// a kept, non-default filter-list config is applied once the controller
			// is up (a fresh visit loads the defaults with no extra engine build)
			applyAdblockConfigOnBoot();
			watchTorTabs(); // a normal page forgets the Tor profile once it is over
			watchExtensions(); // the bar's extension buttons
			// the default theme, once the page is idle (never before its first paint)
			(globalThis.requestIdleCallback ?? setTimeout)(
				() => seedDefaultThemes().catch(() => {}),
				{ timeout: 3000 },
			);
			// the tabs again at the token the page was loaded at (a reload, a
			// restored session), else the page a fragment names; unless a page
			// was asked for while the controller came up, or the user went home,
			// which leaves neither
			const kept =
				!!openedRecord &&
				addressToken() === openedToken &&
				!activeTab &&
				!pressedEarly;
			const restore = kept ? openedRecord.url : await readHash();
			if (kept) restoreTabs(openedToken, openedRecord);
			else if (restore && !activeTab && !pressedEarly)
				navigate(restore, { newTab: true });
			else if (
				opening &&
				!restore &&
				!pressedEarly &&
				!browser.classList.contains('hidden')
			)
				showLanding(); // the fragment named no page it can open
			else if (browser.classList.contains('hidden')) focusHomeAddress();
			if (opening && !restore) {
				// the address index.html put in the bar was of a page it cannot open
				forgetBarText({ key: openedAt });
				if (!activeTab && !pressedEarly) omni.url.value = '';
			}
		} finally {
			bootSettled = true;
			clearTimeout(bootStallTimer);
			clearStuckBootClasses();
		}
		if (deferredSwUpdate) {
			const reg = deferredSwUpdate;
			deferredSwUpdate = null;
			scheduleDeferredSwUpdate(reg);
		}
		askCommits();
	})
	.catch((error) => {
		bootSettled = true;
		clearTimeout(bootStallTimer);
		clearStuckBootClasses();
		if (!activeTab && !pressedEarly && !browser.classList.contains('hidden')) {
			showLanding();
		}
		badge('Error', error.message, 'red');
		console.error(error);
		setStatus(`Error: ${error.message}`, true);
		clearStuckBootClasses();
		if (deferredSwUpdate) {
			const reg = deferredSwUpdate;
			deferredSwUpdate = null;
			scheduleDeferredSwUpdate(reg);
		}
		askCommits();
	})
	.finally(() => {
		bootSettled = true;
		clearTimeout(bootStallTimer);
		clearStuckBootClasses();
	});

window.addEventListener('pageshow', (ev) => {
	clearStuckBootClasses();
	const browserHidden = browser.classList.contains('hidden');
	const landingHidden = landing.classList.contains('hidden');
	if (ev?.persisted && browserHidden && landingHidden) {
		if (activeTab?.url) showBrowser();
		else showLanding();
		return;
	}
	if (!browserHidden) {
		if (!activeTab) {
			if (ev?.persisted || (bootSettled && !pressedEarly)) showLanding();
			return;
		}
		const tabUrl = activeTab.url || '';
		let frameBlank = false;
		if (activeTab.shadow) {
			const shadowUrl = activeTab.shadow.url || '';
			const el = activeTab.element;
			const hasViewport =
				el &&
				el.isConnected !== false &&
				(Boolean(el.shadowRoot?.childNodes?.length) ||
					Boolean(el.childNodes?.length));
			frameBlank =
				Boolean(activeTab.shadow.disposed) ||
				!shadowUrl ||
				shadowUrl === 'about:blank' ||
				!hasViewport;
		} else if (activeTab.element?.tagName === 'IFRAME') {
			const iframeSrc = activeTab.element.getAttribute?.('src') || '';
			let docHref = '';
			try {
				docHref = activeTab.element.contentWindow?.location?.href || '';
			} catch {
				// cross-origin iframe is alive and not about:blank
				docHref = activeTab.frame?.url || tabUrl;
			}
			frameBlank =
				(!iframeSrc || iframeSrc === 'about:blank') &&
				(!docHref || docHref === 'about:blank');
		}
		if (frameBlank) {
			if (tabUrl && tabUrl !== 'about:blank') void navigate(tabUrl);
			else showLanding();
		} else {
			activeTab.shadow?.notifyViewportResize?.();
		}
	}
});
