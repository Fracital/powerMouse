#!/usr/bin/env node
/**
 * Fetches @mdn/browser-compat-data and builds a compact MDN Web API catalog
 * at tools/mdn-mcp/data/mdn-api-index.json.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(__dirname, 'data');
const OUT_PATH = resolve(DATA_DIR, 'mdn-api-index.json');
const REPO_ROOT = resolve(__dirname, '..', '..');

const SOURCES = [
	'https://unpkg.com/@mdn/browser-compat-data/data.json',
	'https://cdn.jsdelivr.net/npm/@mdn/browser-compat-data/data.json',
];

const EXACT_CATEGORIES = new Map([
	// DOM
	['Document', 'DOM'],
	['Element', 'DOM'],
	['Node', 'DOM'],
	['NodeList', 'DOM'],
	['HTMLCollection', 'DOM'],
	['NamedNodeMap', 'DOM'],
	['Attr', 'DOM'],
	['CharacterData', 'DOM'],
	['Text', 'DOM'],
	['Comment', 'DOM'],
	['CDATASection', 'DOM'],
	['DocumentFragment', 'DOM'],
	['DocumentType', 'DOM'],
	['DOMTokenList', 'DOM'],
	['DOMStringMap', 'DOM'],
	['DOMImplementation', 'DOM'],
	['DOMParser', 'DOM'],
	['XMLSerializer', 'DOM'],
	['ShadowRoot', 'DOM'],
	['Range', 'DOM'],
	['StaticRange', 'DOM'],
	['AbstractRange', 'DOM'],
	['Selection', 'DOM'],
	['TreeWalker', 'DOM'],
	['NodeIterator', 'DOM'],
	['NodeFilter', 'DOM'],
	['DOMRect', 'DOM'],
	['DOMRectReadOnly', 'DOM'],
	['DOMPoint', 'DOM'],
	['DOMPointReadOnly', 'DOM'],
	['DOMMatrix', 'DOM'],
	['DOMMatrixReadOnly', 'DOM'],
	['DOMQuad', 'DOM'],
	['DOMException', 'DOM'],
	['CustomElementRegistry', 'DOM'],
	['ElementInternals', 'DOM'],
	['AbortController', 'DOM'],
	['AbortSignal', 'DOM'],
	['XPathEvaluator', 'DOM'],
	['XPathResult', 'DOM'],
	['XPathExpression', 'DOM'],

	// Events
	['Event', 'Events'],
	['EventTarget', 'Events'],
	['CustomEvent', 'Events'],
	['UIEvent', 'Events'],
	['MouseEvent', 'Events'],
	['PointerEvent', 'Events'],
	['KeyboardEvent', 'Events'],
	['InputEvent', 'Events'],
	['FocusEvent', 'Events'],
	['WheelEvent', 'Events'],
	['TouchEvent', 'Events'],
	['Touch', 'Events'],
	['TouchList', 'Events'],
	['DragEvent', 'Events'],
	['DataTransfer', 'Events'],
	['DataTransferItem', 'Events'],
	['DataTransferItemList', 'Events'],
	['ClipboardEvent', 'Events'],
	['Clipboard', 'Events'],
	['ClipboardItem', 'Events'],
	['MessageEvent', 'Events'],
	['ErrorEvent', 'Events'],
	['PromiseRejectionEvent', 'Events'],
	['HashChangeEvent', 'Events'],
	['PopStateEvent', 'Events'],
	['PageTransitionEvent', 'Events'],
	['BeforeUnloadEvent', 'Events'],
	['StorageEvent', 'Events'],
	['SubmitEvent', 'Events'],
	['FormDataEvent', 'Events'],
	['ProgressEvent', 'Events'],
	['CloseEvent', 'Events'],
	['TransitionEvent', 'Events'],
	['AnimationEvent', 'Events'],
	['CompositionEvent', 'Events'],
	['SecurityPolicyViolationEvent', 'Events'],

	// Fetch & Network
	['fetch', 'Fetch & Network'],
	['Headers', 'Fetch & Network'],
	['Request', 'Fetch & Network'],
	['Response', 'Fetch & Network'],
	['FormData', 'Fetch & Network'],
	['Blob', 'Fetch & Network'],
	['File', 'Fetch & Network'],
	['FileList', 'Fetch & Network'],
	['FileReader', 'Fetch & Network'],
	['XMLHttpRequest', 'Fetch & Network'],
	['XMLHttpRequestEventTarget', 'Fetch & Network'],
	['XMLHttpRequestUpload', 'Fetch & Network'],
	['EventSource', 'Fetch & Network'],
	['Cache', 'Fetch & Network'],
	['CacheStorage', 'Fetch & Network'],

	// WebRTC & Sockets
	['WebSocket', 'WebRTC & Sockets'],
	['WebSocketStream', 'WebRTC & Sockets'],
	['WebTransport', 'WebRTC & Sockets'],
	['WebTransportBidirectionalStream', 'WebRTC & Sockets'],
	['WebTransportDatagramDuplexStream', 'WebRTC & Sockets'],
	['WebTransportReceiveStream', 'WebRTC & Sockets'],
	['WebTransportSendStream', 'WebRTC & Sockets'],
	['WebTransportError', 'WebRTC & Sockets'],
	['BroadcastChannel', 'WebRTC & Sockets'],
	['MessageChannel', 'WebRTC & Sockets'],
	['MessagePort', 'WebRTC & Sockets'],

	// URL & Encoding
	['URL', 'URL & Encoding'],
	['URLSearchParams', 'URL & Encoding'],
	['URLPattern', 'URL & Encoding'],
	['TextEncoder', 'URL & Encoding'],
	['TextDecoder', 'URL & Encoding'],
	['TextEncoderStream', 'URL & Encoding'],
	['TextDecoderStream', 'URL & Encoding'],
	['atob', 'URL & Encoding'],
	['btoa', 'URL & Encoding'],
	['structuredClone', 'URL & Encoding'],

	// Storage & Cookies
	['Storage', 'Storage & Cookies'],
	['StorageManager', 'Storage & Cookies'],
	['CookieStore', 'Storage & Cookies'],
	['CookieStoreManager', 'Storage & Cookies'],
	['CookieChangeEvent', 'Storage & Cookies'],
	['IDBFactory', 'Storage & Cookies'],
	['IDBDatabase', 'Storage & Cookies'],
	['IDBObjectStore', 'Storage & Cookies'],
	['IDBTransaction', 'Storage & Cookies'],
	['IDBRequest', 'Storage & Cookies'],
	['IDBOpenDBRequest', 'Storage & Cookies'],
	['IDBCursor', 'Storage & Cookies'],
	['IDBCursorWithValue', 'Storage & Cookies'],
	['IDBIndex', 'Storage & Cookies'],
	['IDBKeyRange', 'Storage & Cookies'],
	['IDBVersionChangeEvent', 'Storage & Cookies'],
	['FileSystemHandle', 'Storage & Cookies'],
	['FileSystemFileHandle', 'Storage & Cookies'],
	['FileSystemDirectoryHandle', 'Storage & Cookies'],
	['FileSystemWritableFileStream', 'Storage & Cookies'],

	// Window & Timers
	['Window', 'Window & Timers'],
	['WindowClient', 'Window & Timers'],
	['Screen', 'Window & Timers'],
	['ScreenOrientation', 'Window & Timers'],
	['VisualViewport', 'Window & Timers'],
	['Navigator', 'Window & Timers'],
	['WorkerNavigator', 'Window & Timers'],
	['Console', 'Window & Timers'],
	['console', 'Window & Timers'],
	['setTimeout', 'Window & Timers'],
	['clearTimeout', 'Window & Timers'],
	['setInterval', 'Window & Timers'],
	['clearInterval', 'Window & Timers'],
	['queueMicrotask', 'Window & Timers'],
	['requestAnimationFrame', 'Window & Timers'],
	['cancelAnimationFrame', 'Window & Timers'],
	['requestIdleCallback', 'Window & Timers'],
	['cancelIdleCallback', 'Window & Timers'],
	['IdleDeadline', 'Window & Timers'],
	['reportError', 'Window & Timers'],
	['createImageBitmap', 'Window & Timers'],

	// Navigation & History
	['Location', 'Navigation & History'],
	['History', 'Navigation & History'],
	['Navigation', 'Navigation & History'],
	['NavigationHistoryEntry', 'Navigation & History'],
	['NavigationTransition', 'Navigation & History'],
	['NavigationDestination', 'Navigation & History'],
	['NavigateEvent', 'Navigation & History'],
	['NavigationCurrentEntryChangeEvent', 'Navigation & History'],
	['NavigationActivation', 'Navigation & History'],

	// CSSOM & Styling
	['CSS', 'CSSOM & Styling'],
	['CSSStyleDeclaration', 'CSSOM & Styling'],
	['CSSStyleSheet', 'CSSOM & Styling'],
	['StyleSheet', 'CSSOM & Styling'],
	['StyleSheetList', 'CSSOM & Styling'],
	['CSSRule', 'CSSOM & Styling'],
	['CSSRuleList', 'CSSOM & Styling'],
	['CSSStyleRule', 'CSSOM & Styling'],
	['CSSMediaRule', 'CSSOM & Styling'],
	['CSSKeyframesRule', 'CSSOM & Styling'],
	['CSSKeyframeRule', 'CSSOM & Styling'],
	['CSSImportRule', 'CSSOM & Styling'],
	['CSSSupportsRule', 'CSSOM & Styling'],
	['CSSFontFaceRule', 'CSSOM & Styling'],
	['CSSLayerBlockRule', 'CSSOM & Styling'],
	['CSSLayerStatementRule', 'CSSOM & Styling'],
	['CSSContainerRule', 'CSSOM & Styling'],
	['MediaQueryList', 'CSSOM & Styling'],
	['MediaQueryListEvent', 'CSSOM & Styling'],
	['MediaList', 'CSSOM & Styling'],
	['FontFace', 'CSSOM & Styling'],
	['FontFaceSet', 'CSSOM & Styling'],
	['Animation', 'CSSOM & Styling'],
	['KeyframeEffect', 'CSSOM & Styling'],
	['DocumentTimeline', 'CSSOM & Styling'],

	// Observers
	['MutationObserver', 'Observers'],
	['MutationRecord', 'Observers'],
	['IntersectionObserver', 'Observers'],
	['IntersectionObserverEntry', 'Observers'],
	['ResizeObserver', 'Observers'],
	['ResizeObserverEntry', 'Observers'],
	['ResizeObserverSize', 'Observers'],
	['PerformanceObserver', 'Observers'],
	['PerformanceObserverEntryList', 'Observers'],
	['ReportingObserver', 'Observers'],
	['Report', 'Observers'],

	// Streams
	['ReadableStream', 'Streams'],
	['ReadableStreamDefaultReader', 'Streams'],
	['ReadableStreamBYOBReader', 'Streams'],
	['ReadableStreamDefaultController', 'Streams'],
	['ReadableByteStreamController', 'Streams'],
	['ReadableStreamBYOBRequest', 'Streams'],
	['WritableStream', 'Streams'],
	['WritableStreamDefaultWriter', 'Streams'],
	['WritableStreamDefaultController', 'Streams'],
	['TransformStream', 'Streams'],
	['TransformStreamDefaultController', 'Streams'],
	['ByteLengthQueuingStrategy', 'Streams'],
	['CountQueuingStrategy', 'Streams'],
	['CompressionStream', 'Streams'],
	['DecompressionStream', 'Streams'],

	// WebCrypto
	['Crypto', 'WebCrypto'],
	['SubtleCrypto', 'WebCrypto'],
	['CryptoKey', 'WebCrypto'],

	// Performance & Timing
	['Performance', 'Performance & Timing'],
	['PerformanceEntry', 'Performance & Timing'],
	['PerformanceMark', 'Performance & Timing'],
	['PerformanceMeasure', 'Performance & Timing'],
	['PerformanceNavigationTiming', 'Performance & Timing'],
	['PerformanceResourceTiming', 'Performance & Timing'],
	['PerformancePaintTiming', 'Performance & Timing'],
	['PerformanceTiming', 'Performance & Timing'],
	['PerformanceEventTiming', 'Performance & Timing'],
	['PerformanceServerTiming', 'Performance & Timing'],

	// Canvas & Graphics
	['CanvasRenderingContext2D', 'Canvas & Graphics'],
	['OffscreenCanvas', 'Canvas & Graphics'],
	['OffscreenCanvasRenderingContext2D', 'Canvas & Graphics'],
	['ImageBitmap', 'Canvas & Graphics'],
	['ImageBitmapRenderingContext', 'Canvas & Graphics'],
	['ImageData', 'Canvas & Graphics'],
	['Path2D', 'Canvas & Graphics'],
	['CanvasGradient', 'Canvas & Graphics'],
	['CanvasPattern', 'Canvas & Graphics'],
	['TextMetrics', 'Canvas & Graphics'],

	// Workers & ServiceWorkers
	['Worker', 'Workers & ServiceWorkers'],
	['SharedWorker', 'Workers & ServiceWorkers'],
	['WorkerGlobalScope', 'Workers & ServiceWorkers'],
	['DedicatedWorkerGlobalScope', 'Workers & ServiceWorkers'],
	['SharedWorkerGlobalScope', 'Workers & ServiceWorkers'],
	['ServiceWorker', 'Workers & ServiceWorkers'],
	['ServiceWorkerContainer', 'Workers & ServiceWorkers'],
	['ServiceWorkerRegistration', 'Workers & ServiceWorkers'],
	['ServiceWorkerGlobalScope', 'Workers & ServiceWorkers'],
	['Client', 'Workers & ServiceWorkers'],
	['Clients', 'Workers & ServiceWorkers'],
	['FetchEvent', 'Workers & ServiceWorkers'],
	['ExtendableEvent', 'Workers & ServiceWorkers'],
	['ExtendableMessageEvent', 'Workers & ServiceWorkers'],
	['Worklet', 'Workers & ServiceWorkers'],
	['WorkletGlobalScope', 'Workers & ServiceWorkers'],

	// Security & Permissions
	['Permissions', 'Security & Permissions'],
	['PermissionStatus', 'Security & Permissions'],
	['CredentialsContainer', 'Security & Permissions'],
	['Credential', 'Security & Permissions'],
	['PublicKeyCredential', 'Security & Permissions'],
	['AuthenticatorResponse', 'Security & Permissions'],
	['TrustedTypePolicy', 'Security & Permissions'],
	['TrustedTypePolicyFactory', 'Security & Permissions'],
	['TrustedHTML', 'Security & Permissions'],
	['TrustedScript', 'Security & Permissions'],
	['TrustedScriptURL', 'Security & Permissions'],
	['Sanitizer', 'Security & Permissions'],
]);

function classifyInterface(name) {
	const exact = EXACT_CATEGORIES.get(name);
	if (exact) return exact;

	if (/^HTML.*Element$/.test(name) || name === 'HTMLElement') {
		return 'HTML & Forms';
	}
	if (/^SVG/.test(name)) return 'Canvas & Graphics';
	if (/^MathML/.test(name)) return 'HTML & Forms';
	if (/^CSS/.test(name) || /^Style/.test(name) || /FontFace/.test(name)) {
		return 'CSSOM & Styling';
	}
	if (/^WebGL|^GPU|^XR/.test(name)) return 'WebGL & WebGPU';
	if (/^RTC/.test(name) || /^WebSocket|^WebTransport/.test(name)) {
		return 'WebRTC & Sockets';
	}
	if (
		/Audio|Media|Video|Speech|MIDI|SourceBuffer|TextTrack|VTTCue|ImageCapture|CanvasCapture|PictureInPicture/.test(
			name,
		)
	) {
		return 'Audio & Media';
	}
	if (/^IDB|^Storage|^Cookie|^FileSystem/.test(name)) {
		return 'Storage & Cookies';
	}
	if (
		/Worker|Worklet|PushManager|PushSubscription|SyncManager|BackgroundFetch/.test(
			name,
		)
	) {
		return 'Workers & ServiceWorkers';
	}
	if (/Observer/.test(name)) return 'Observers';
	if (/Stream|QueuingStrategy/.test(name)) return 'Streams';
	if (/Crypto/.test(name)) return 'WebCrypto';
	if (/Performance/.test(name)) return 'Performance & Timing';
	if (/Navigation|NavigateEvent|History|Location/.test(name)) {
		return 'Navigation & History';
	}
	if (/Canvas|ImageBitmap|ImageData|Path2D/.test(name)) {
		return 'Canvas & Graphics';
	}
	if (
		/Permission|Credential|Authenticator|Trusted|Sanitizer|Lock|Geolocation|Notification|Bluetooth|USB|HID|Serial|NFC|Gamepad|Sensor|Accelerometer|Gyroscope|Magnetometer|WakeLock|Battery/.test(
			name,
		)
	) {
		return 'Security & Permissions';
	}
	if (/Event$|EventTarget$/.test(name)) return 'Events';
	if (/Form|ValidityState|RadioNodeList|Submit/.test(name)) {
		return 'HTML & Forms';
	}
	if (
		/DOM|Node|Element|Document|Range|Selection|Shadow|Slot|XML|XPath|XSLT/.test(
			name,
		)
	) {
		return 'DOM';
	}
	if (/URL|TextEn|TextDe/.test(name)) return 'URL & Encoding';
	if (
		/Fetch|Request|Response|Headers|XMLHttpRequest|Blob|File|Cache/.test(name)
	) {
		return 'Fetch & Network';
	}
	return 'Other';
}

function isEngineSupported(entry) {
	if (!entry) return false;
	const items = Array.isArray(entry) ? entry : [entry];
	for (const item of items) {
		if (!item || typeof item !== 'object') continue;
		if (item.flags && item.flags.length > 0) continue;
		if (item.version_removed) continue;
		if (item.version_added && item.version_added !== false) {
			return true;
		}
	}
	return false;
}

function computeBaseline(support) {
	if (!support || typeof support !== 'object') return false;
	return (
		isEngineSupported(support.chrome) &&
		isEngineSupported(support.firefox) &&
		isEngineSupported(support.safari)
	);
}

function normalizeMemberName(rawName, ifaceName) {
	if (rawName === ifaceName) {
		return { name: rawName, kind: 'ctor' };
	}
	if (rawName.endsWith('_event')) {
		return { name: rawName.slice(0, -6), kind: 'event' };
	}
	if (rawName.endsWith('_static')) {
		return { name: rawName.slice(0, -7), kind: 'static' };
	}
	if (rawName.endsWith('_secure_context')) {
		return { name: rawName.slice(0, -15), kind: 'member' };
	}
	return { name: rawName, kind: 'member' };
}

function extractCatalog(bcd) {
	const apiRoot = bcd.api || {};
	const interfaces = {};
	let totalMembers = 0;

	for (const [ifaceName, node] of Object.entries(apiRoot)) {
		if (!node || typeof node !== 'object' || ifaceName === '__compat') continue;
		const compat = node.__compat || {};
		const status = compat.status || {};
		const standard = status.standard_track !== false ? 1 : 0;
		const deprecated = status.deprecated === true ? 1 : 0;
		const experimental = status.experimental === true ? 1 : 0;
		const baseline = computeBaseline(compat.support) ? 1 : 0;

		const members = [];
		const seen = new Set();

		for (const [rawKey, child] of Object.entries(node)) {
			if (rawKey === '__compat' || !child || typeof child !== 'object')
				continue;
			const childCompat = child.__compat;
			if (!childCompat) continue;

			const { name, kind } = normalizeMemberName(rawKey, ifaceName);
			// Skip BCD sub-feature notes (e.g. worker_support, options_parameter,
			// code_param_enforces_trusted_types) that are not actual JS members.
			if (
				rawKey.includes('_support') ||
				rawKey.includes('_context') ||
				rawKey.startsWith('@@') ||
				(kind === 'member' &&
					name.includes('_') &&
					name !== name.toUpperCase() &&
					!childCompat.mdn_url)
			) {
				continue;
			}
			const dedupeKey = `${kind}:${name}`;
			if (seen.has(dedupeKey)) continue;
			seen.add(dedupeKey);

			const cStatus = childCompat.status || {};
			const mEntry = {
				n: name,
				k: kind,
				s: cStatus.standard_track !== false ? 1 : 0,
				d: cStatus.deprecated === true ? 1 : 0,
				e: cStatus.experimental === true ? 1 : 0,
				b: computeBaseline(childCompat.support) ? 1 : 0,
			};
			if (childCompat.mdn_url) {
				const prefix = 'https://developer.mozilla.org/docs/Web/API/';
				const prefixEn = 'https://developer.mozilla.org/en-US/docs/Web/API/';
				if (childCompat.mdn_url.startsWith(prefix)) {
					mEntry.u = childCompat.mdn_url.slice(prefix.length);
				} else if (childCompat.mdn_url.startsWith(prefixEn)) {
					mEntry.u = childCompat.mdn_url.slice(prefixEn.length);
				}
			}
			members.push(mEntry);
			totalMembers++;
		}

		members.sort((a, b) => a.n.localeCompare(b.n));

		let mdnSlug = ifaceName;
		if (compat.mdn_url) {
			const prefix = 'https://developer.mozilla.org/docs/Web/API/';
			const prefixEn = 'https://developer.mozilla.org/en-US/docs/Web/API/';
			if (compat.mdn_url.startsWith(prefix)) {
				mdnSlug = compat.mdn_url.slice(prefix.length);
			} else if (compat.mdn_url.startsWith(prefixEn)) {
				mdnSlug = compat.mdn_url.slice(prefixEn.length);
			}
		}

		interfaces[ifaceName] = {
			c: classifyInterface(ifaceName),
			u: mdnSlug,
			s: standard,
			d: deprecated,
			e: experimental,
			b: baseline,
			m: members,
		};
	}

	return {
		schemaVersion: 1,
		source: '@mdn/browser-compat-data',
		bcdVersion: bcd.__meta?.version || 'unknown',
		generatedAt: new Date().toISOString().slice(0, 10),
		stats: {
			interfaces: Object.keys(interfaces).length,
			members: totalMembers,
		},
		interfaces,
	};
}

async function loadBcdSource() {
	const localPkg = resolve(
		REPO_ROOT,
		'node_modules/@mdn/browser-compat-data/data.json',
	);
	if (existsSync(localPkg)) {
		console.error(`[update-catalog] Reading local ${localPkg}`);
		return JSON.parse(readFileSync(localPkg, 'utf8'));
	}

	let lastErr = null;
	for (const url of SOURCES) {
		try {
			console.error(`[update-catalog] Fetching ${url}`);
			const res = await fetch(url, {
				headers: { 'user-agent': 'powermouse-mdn-mcp/1.0' },
			});
			if (!res.ok) {
				throw new Error(`HTTP ${res.status} ${res.statusText}`);
			}
			return await res.json();
		} catch (err) {
			lastErr = err;
			console.error(
				`[update-catalog] Failed ${url}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	throw lastErr || new Error('Failed to load @mdn/browser-compat-data');
}

async function main() {
	mkdirSync(DATA_DIR, { recursive: true });
	try {
		const bcd = await loadBcdSource();
		const catalog = extractCatalog(bcd);
		writeFileSync(OUT_PATH, JSON.stringify(catalog) + '\n', 'utf8');
		console.log(
			`Wrote ${OUT_PATH}: ${catalog.stats.interfaces} interfaces, ${catalog.stats.members} members (BCD ${catalog.bcdVersion})`,
		);
	} catch (err) {
		if (existsSync(OUT_PATH)) {
			console.error(
				`[update-catalog] Network/source error (${err instanceof Error ? err.message : String(err)}); keeping existing ${OUT_PATH}`,
			);
			process.exit(0);
		}
		console.error(
			`[update-catalog] Failed to build catalog: ${err instanceof Error ? err.message : String(err)}`,
		);
		process.exit(1);
	}
}

main();
