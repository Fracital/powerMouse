// The extensions layer's types (docs/extensions.md): what the host's
// `controller.extensions` takes and answers, the manifest as the worker
// reads it, and what travels between the service worker, the controller's
// hub and the runtime in extension contexts. Types and constants only: the
// controller, the worker and the runtime asset all import this file.

export type Icons = Record<string, string>;

export interface ManifestAction {
	default_icon?: string | Icons;
	default_title?: string;
	default_popup?: string;
}

export type RunAt = 'document_start' | 'document_end' | 'document_idle';
export type World = 'ISOLATED' | 'MAIN' | 'USER_SCRIPT';

export interface ManifestContentScript {
	matches?: string[];
	exclude_matches?: string[];
	include_globs?: string[];
	exclude_globs?: string[];
	js?: string[];
	css?: string[];
	run_at?: RunAt;
	all_frames?: boolean;
	match_about_blank?: boolean;
	match_origin_as_fallback?: boolean;
	world?: World;
}

/** manifest.json, as much of it as STomp reads (anything else is kept as it is) */
export interface Manifest {
	name: string;
	short_name?: string;
	description?: string;
	version?: string;
	manifest_version?: number;
	default_locale?: string;
	key?: string;
	icons?: Icons;
	action?: ManifestAction;
	browser_action?: ManifestAction;
	page_action?: ManifestAction;
	background?: {
		service_worker?: string;
		type?: 'module' | 'classic';
		page?: string;
		scripts?: string[];
		persistent?: boolean;
	};
	content_scripts?: ManifestContentScript[];
	options_page?: string;
	options_ui?: { page?: string; open_in_tab?: boolean };
	permissions?: string[];
	optional_permissions?: string[];
	host_permissions?: string[];
	declarative_net_request?: {
		rule_resources?: { id: string; enabled?: boolean; path: string }[];
	};
	commands?: Record<
		string,
		{ description?: string; suggested_key?: Record<string, string> }
	>;
	web_accessible_resources?:
		| string[]
		| { resources?: string[]; matches?: string[]; extension_ids?: string[] }[];
	update_url?: string;
	[key: string]: unknown;
}

/**
 * An unpacked extension: its files by path (`manifest.json` among them), as
 * text or bytes. A folder picked with `<input webkitdirectory>` can be
 * handed over as its FileList or File[] too: each File's
 * `webkitRelativePath` names it, the folder's own name taken off.
 */
export type ExtensionFiles = Record<
	string,
	string | ArrayBuffer | ArrayBufferView | Blob
>;

/**
 * What `extensions.install()` takes: a .crx or .zip as bytes, a Blob or a
 * File; a Chrome Web Store id or a Web Store (or update service) URL, which
 * the worker downloads through the transport; an unpacked extension's file
 * map, or a folder's files.
 */
export type ExtensionSource =
	| ArrayBuffer
	| ArrayBufferView
	| Blob
	| string
	| ExtensionFiles
	| FileList
	| File[];

export interface InstallOptions {
	/** a name for the package, for an id when it carries none (default: the File's name) */
	filename?: string;
	/** installed turned off (default: on; an update keeps the extension's state) */
	enabled?: boolean;
	/**
	 * Installed by policy (as an enterprise policy installs one in Chrome):
	 * an MV3 extension may then block in webRequest. Default false.
	 */
	policy?: boolean;
}

/** where an installed extension came from */
export type ExtensionOrigin = 'package' | 'webstore' | 'unpacked';

/** an installed extension, as `list()` and `get()` answer */
export interface ExtensionInfo {
	id: string;
	/** a theme (manifest.theme) runs nothing and has no permissions: `extensions.theme()` reads it */
	type: 'extension' | 'theme';
	name: string;
	shortName: string;
	version: string;
	description: string;
	manifestVersion: number;
	enabled: boolean;
	/** installed by policy (InstallOptions.policy) */
	policy: boolean;
	installedAt: number;
	updatedAt: number;
	source: ExtensionOrigin;
	/** the Web Store id it updates from, for an extension installed from there */
	webStoreId: string | null;
	/** the largest icon's URL, routable through the controller (`frame.go`, `<img>` via `route`) */
	iconUrl: string | null;
	/** the URL of its options page, null without one */
	optionsUrl: string | null;
	/** whether it has a toolbar action (action / browser_action / page_action) */
	hasAction: boolean;
	permissions: string[];
	hostPermissions: string[];
	/** how many content_scripts entries it has */
	contentScripts: number;
	/** its background: none, a page (MV2), or a service worker (MV3, emulated in a page) */
	background: 'none' | 'page' | 'service_worker';
	/** the manifest, localized (`__MSG_*__` filled in) */
	manifest: Manifest;
	/** what went wrong reading parts of it (an unreadable ruleset, a missing content script) */
	warnings: string[];
	/**
	 * Its button is pinned to the toolbar (`pin()`). Chrome 157 pins an
	 * extension with a button when it is installed (Chrome's "pinned by
	 * default"), never on an update
	 */
	pinned: boolean;
	/** its place among the pinned buttons (lower is further left), null when unpinned */
	pinOrder: number | null;
	/**
	 * Its button's icon by size (16 and 32 pixels, for a device pixel ratio
	 * of 1 and of 2): the action's `default_icon`, else the extension's
	 * icons; empty when it has neither (Chrome draws a letter tile then)
	 */
	actionIcons: Record<string, string>;
	/** where it reads and changes sites (Chrome's site access, `setSiteAccess()`, `setSiteHosts()`) */
	siteAccess: SiteAccess;
	/**
	 * The sites it asks to read and change: its host permissions and its
	 * content scripts' matches (Chrome's requested host permissions)
	 */
	requestedHosts: string[];
	/**
	 * It asks for every site (`<all_urls>`, or a pattern of any host):
	 * Chrome's extension page offers the site access select then, and a list
	 * of `requestedHosts` to turn on one by one otherwise
	 */
	allHostsRequested: boolean;
	/** where its name in its menu leads: `homepage_url`, else its Web Store page for one installed from there */
	homepageUrl: string | null;
	/** its Chrome Web Store page, for a store install */
	webStoreUrl: string | null;
	/** its files' size in bytes (what Chrome's Size row counts: the unpacked files) */
	size: number;
	/** where it was loaded from: an unpacked folder's name, a package's file name; null for a Web Store install */
	path: string | null;
	/** its errors are collected (Chrome's Collect errors: on by default for an unpacked one) */
	collectErrors: boolean;
	/** how many errors (manifest and runtime) are kept for it */
	errorCount: number;
	/**
	 * What it can do, in Chrome's words, each with its lines; the sites'
	 * lines are left out for one that asks for sites (Chrome shows its site
	 * access there instead)
	 */
	permissionWarnings: { message: string; details: string[] }[];
}

/** an error Chrome's error console keeps for an extension (`extensions.errors()`) */
export interface ExtensionErrorEntry {
	id: number;
	type: 'manifest' | 'runtime';
	message: string;
	severity: 'log' | 'warn' | 'error';
	/** the script it came from (chrome-extension:// for the extension's files), `manifest.json` for a manifest error */
	source: string;
	/** the document it happened in (a content script's page, an extension page's chrome-extension:// URL) */
	contextUrl: string;
	stackTrace: {
		url: string;
		lineNumber: number;
		columnNumber: number;
		functionName: string;
	}[];
	/** the same error again counts here (Chrome's ErrorMap) */
	occurrences: number;
	timestamp: number;
	/** a manifest error's key, and what in it */
	manifestKey?: string;
	manifestSpecific?: string;
	/** a runtime error came from the extension's service worker */
	isServiceWorker?: boolean;
}

/** what a context reports (the worker fills in the rest) */
export interface ReportedError {
	message: string;
	severity: 'warn' | 'error';
	/** stack frames as the context read them (routed URLs: the worker turns them into real ones) */
	stackTrace: ExtensionErrorEntry['stackTrace'];
	/** the document's real URL */
	contextUrl: string;
	isServiceWorker?: boolean;
}

/** a page or background of an extension (Inspect views) */
export interface ExtensionView {
	kind:
		'background' | 'service_worker' | 'popup' | 'options' | 'tab' | 'offscreen';
	/** its URL, routable through the controller */
	url: string;
	/** the same as `chrome-extension://...` */
	displayUrl: string;
	/** a background that runs (a service worker shows as inactive otherwise) */
	active: boolean;
}

/** what `extensions.pack()` makes */
export interface PackResult {
	/** the CRX3 */
	crx: Blob;
	/** a new private key as PKCS#8 PEM (Chrome's .pem), null when one was given */
	key: string | null;
	/** the id the key gives */
	id: string;
}

/**
 * An extension's site access, as Chrome keeps it (runtime host
 * permissions): every site it asks for (`withheld` false: "On all sites"),
 * or only the sites in `sites` ("On <site>"; none: "When you click the
 * extension"), where a click on its button grants the tab until it
 * navigates. A site is an origin (`https://example.com`, as its menu's "On
 * <site>" adds it) or a match pattern (`*://*.example.com/*`, as
 * `setSiteHosts()` keeps one, the extensions page's list of sites).
 */
export interface SiteAccess {
	withheld: boolean;
	sites: string[];
}

/**
 * How the extension stands with the tab's site (Chrome's SiteInteraction):
 * `none` it asks for no access there, `granted` it has it, `withheld` it
 * asks and waits for a click (or "On <site>"), `activeTab` it has activeTab
 * and runs on a click
 */
export type SiteInteraction = 'none' | 'granted' | 'withheld' | 'activeTab';

/** an extension's toolbar button, for one tab or its defaults */
export interface ActionState {
	title: string;
	/** a URL an `<img>` can show directly: a data: URL, or the icon's routed URL */
	iconUrl: string | null;
	badgeText: string;
	/**
	 * The badge's background as Chrome draws it (made opaque), a CSS
	 * color; null for Chrome's default (#F2F2F2, #282828 in a dark theme)
	 */
	badgeColor: string | null;
	/**
	 * The badge's text color, a CSS color: the one the extension set, else
	 * white or #202124, whichever stands out more on its background; null
	 * with the default background (#202124 on it, white in a dark theme)
	 */
	badgeTextColor: string | null;
	/** the popup page's URL, null when a click fires `action.onClicked` */
	popupUrl: string | null;
	/**
	 * Enabled for the tab: a disabled one is greyed (a page action not
	 * shown, `action.disable()`, declarativeContent's rules not met), and a
	 * click on it opens its menu
	 */
	enabled: boolean;
	/** how it stands with the tab's site (its tooltip's second line, the extensions menu's section) */
	siteInteraction: SiteInteraction;
	/** the tooltip Chrome gives the button: its title, then a line on its site access */
	tooltip: string;
	/**
	 * Scripts of its wait on the tab for a click (its site access withholds
	 * the site): Chrome rings its icon with a white circle
	 */
	wantsToRun: boolean;
	/** visible on the tab (a hidden one can still be enabled, by its site access) */
	visible: boolean;
}

/** `actions()`'s rows: one per enabled extension that has an action, the pinned first in their order */
export interface ExtensionAction extends ActionState {
	id: string;
	name: string;
	pinned: boolean;
}

/**
 * One row of an extension's menu (`extensions.contextMenu()`), as Chrome's
 * ExtensionContextMenuModel makes it: `command` says what choosing it does
 * (the host does `home`, `options`, `uninstall`, `manage`, `permissions`,
 * `inspect` and `learnMore`; `pin`, `unpin`, `site:*` and `item` go back
 * through `runMenuCommand`)
 */
export interface ExtensionMenuEntry {
	type: 'item' | 'separator' | 'checkbox' | 'radio' | 'submenu';
	command?: string;
	label?: string;
	enabled?: boolean;
	checked?: boolean;
	/** the URL a `home` or `learnMore` entry opens */
	url?: string;
	/** a contextMenus item's id (`command` `item`) */
	menuItemId?: string;
	children?: ExtensionMenuEntry[];
}

/** what `onChange` hears */
export interface ExtensionsChange {
	type:
		| 'installed'
		| 'updated'
		| 'removed'
		| 'enabled'
		| 'disabled'
		| 'action'
		| 'notification'
		| 'menus'
		| 'tab'
		| 'settings'
		| 'popup'
		| 'ready'
		| 'theme'
		| 'errors'
		| 'commands';
	/** the extension it is about (none for `ready`; for `theme`, the theme now shown, none for the default) */
	id?: string;
	/** the tab it is about (an action change for one tab) */
	tabId?: number;
	/**
	 * `tab`: a tab the extension opened (tabs.create, its options page)
	 * while the host has none to open it from: the host opens it, as it
	 * would in onOpen
	 */
	url?: string;
	/**
	 * `popup`: the extension asked to show its popup (`action.openPopup()`)
	 * or its `_execute_action` command ran: the host shows it for `tabId`
	 * as it does for a click (`mountPopup`)
	 */
	popup?: boolean;
	/** `notification`: what the extension showed or cleared */
	notification?: ExtensionNotification;
}

export interface ExtensionNotification {
	id: string;
	cleared?: boolean;
	type?: string;
	title?: string;
	message?: string;
	iconUrl?: string;
	buttons?: { title: string }[];
	requireInteraction?: boolean;
	silent?: boolean;
}

/**
 * `clickAction()`'s answer: `popup` to show, `clicked` (action.onClicked
 * went to its background), `granted` (the click only let its waiting
 * scripts run on the tab, as Chrome's first click on a withheld extension
 * does), `disabled` (Chrome opens the button's menu instead)
 */
export type ClickResult = 'popup' | 'clicked' | 'granted' | 'disabled';

/** a keyboard shortcut of an extension's (manifest `commands`), `extensions.commands()` */
export interface ExtensionShortcut {
	/** the extension's id */
	id: string;
	/** the command's name: `_execute_action` (and MV2's `_execute_browser_action`, `_execute_page_action`) clicks its button */
	name: string;
	/** the manifest's, or `Activate the extension` for `_execute_action` */
	description: string;
	/**
	 * The shortcut it runs on now, `Ctrl+Shift+Y`; empty when none: the
	 * manifest's suggestion for this platform at install (unless another
	 * extension held it), then what `setShortcut()` set
	 */
	shortcut: string;
	/** In Chrome or Global (`setCommandScope()`) */
	scope: 'chrome' | 'global';
}

/** what `extensions.runCommand()` did: what a click does, or `command` (commands.onCommand) */
export type CommandResult = ClickResult | 'command';

/**
 * What the host asks the user before the Chrome Web Store's page installs
 * or removes an extension (`extensions.onPrompt`): Chrome's install dialog
 * ("Add "<name>"?", what it can do, Add extension) or its uninstall dialog
 * ("Remove "<name>"?", Remove). The worker made it from the store's call
 * and checked the page is the store's; the page draws none of it.
 */
export interface ExtensionPromptRequest {
	/** `theme`: a theme's install, which Chrome makes on the click with no dialog (the host is not asked) */
	kind: 'install' | 'uninstall' | 'theme';
	id: string;
	/** its name as the store gave it (localized), or as installed */
	name: string;
	/** its icon as a data: URL (the store's image, or the installed extension's), null for Chrome's default */
	iconUrl: string | null;
	/** what it can do, in Chrome's words, each with its lines below it (the sites of a host warning) */
	permissions: { message: string; details: string[] }[];
	/** the real URL of the page that asked */
	url: string;
	/** that page's service worker client (the host finds its frame) */
	client: string;
	/** the controller read the page's click when the page called (Controllerbound.extensionGesture) */
	gestured?: true;
}

/** the user's answer: `gesture` when the page asked without a user's click, which shows no dialog */
export type ExtensionPromptAnswer = 'accept' | 'cancel' | 'gesture';

/** what `extensions.onPrompt`'s handler is asked: the request, with the frame of the page that asked (null when it is not one of the host's) */
export interface ExtensionPrompt<F = unknown> extends Omit<
	ExtensionPromptRequest,
	'client' | 'kind'
> {
	/** (a theme's install asks no one) */
	kind: 'install' | 'uninstall';
	frame: F | null;
}

/** why a call of the extensions API failed (ExtensionError.code) */
export type ExtensionErrorCode =
	| 'bad-source'
	| 'bad-package'
	| 'no-manifest'
	| 'bad-manifest'
	| 'not-found'
	| 'webstore'
	| 'no-update'
	| 'no-popup'
	| 'no-controller'
	| 'unsupported';

/** an error of the extensions API: `code` says which, the message says what to do */
export class ExtensionError extends Error {
	readonly code: ExtensionErrorCode;
	constructor(code: ExtensionErrorCode, message: string) {
		super(message);
		this.name = 'ExtensionError';
		this.code = code;
	}
}

/** the popup a host showed (`mountPopup`, `openPopup`) */
export interface PopupHandle {
	readonly id: string;
	readonly tabId: number | null;
	readonly element: HTMLIFrameElement;
	/** the popup's document's size, clamped as Chrome clamps it (25-800 x 25-600), once it reported one */
	readonly size: { width: number; height: number } | null;
	/** called with each size the popup reports */
	onResize(listener: (size: { width: number; height: number }) => void): void;
	/** called once, when the popup closed itself (`window.close()`) or `close()` was called */
	onClose(listener: () => void): void;
	/** unload the popup (and remove its element when `openPopup` made it) */
	close(): void;
}

/** what `options()` answers */
export interface ExtensionOptions {
	/** the page's URL, to `frame.go()` or `mountOptions()` */
	url: string;
	/** the same as `chrome-extension://<id>/...`, for an address bar */
	displayUrl: string;
	/** Chrome opens it in a tab rather than in the extensions page */
	openInTab: boolean;
}

// ---- what travels between the worker, the hub and the runtime -------------

/** one content_scripts entry (or scripting registration) as a document's shell carries it */
export interface ShippedEntry {
	/** its key in the worker's script routes and the runtime's table */
	key: string;
	runAt: RunAt;
	world: World;
	/** has scripts (the shell loaded a route that defines its function) */
	js: boolean;
	/** its stylesheets, rewritten, joined */
	css: string;
	/**
	 * an all_frames entry that runs in the frames whose document is no URL
	 * of its own (registry.ts ScriptEntry `local`): its creator's runtime
	 * runs it there
	 */
	local?: 'about' | 'origin';
}

/** what an extension context knows about its extension (the hook payload carries it) */
export interface ShippedExtension {
	id: string;
	name: string;
	version: string;
	manifestVersion: number;
	/** the extension's origin, `https://<id>.invalid` */
	origin: string;
	/** the manifest as getManifest answers it: localized as Chrome localizes it (content scripts get it too: getManifest is synchronous) */
	manifest: Manifest;
	/** i18n messages, most specific locale first (lowercased keys) */
	messages: Record<
		string,
		{ message: string; placeholders?: Record<string, { content: string }> }
	>[];
	/** the browser's UI locale, `en_US` */
	uiLocale: string;
	/** granted permissions and host permissions */
	permissions: string[];
	/** may block in webRequest (MV2 with webRequestBlocking, or policy-installed) */
	blocking: boolean;
	/** userScripts.configureWorld gave the USER_SCRIPT world messaging */
	userScriptMessaging?: boolean;
	/** the install's generation, which its scripts' routes name */
	generation?: number;
	/** each command's shortcut as the user set it (commands.getAll) */
	shortcuts?: Record<string, string>;
	/** report errors to the worker's error console (developer mode on and collecting for it) */
	collect?: boolean;
	/** a content document's entries that match it */
	entries?: ShippedEntry[];
	/**
	 * Its site access withholds the document's site: its entries wait for a
	 * click on its button (the hub's `unblock` for the tab), as Chrome
	 * holds an extension's scripts until it runs them on the click
	 */
	blocked?: boolean;
}

/** what the shell hands the runtime (its `prepare`) */
export interface RuntimePayload {
	/** the BroadcastChannel names' prefix: the controller's address */
	channel: string;
	/** this document's service worker client id, '' when unknown */
	client: string;
	/** the document's real URL */
	url: string;
	/** the outermost proxied document of its frame */
	top: boolean;
	/** what the worker checks on a content document's calls, by extension */
	tokens: Record<string, string>;
	/** the inject's access API's name (src/helperNames.ts), which an isolated world asks a window's `location` and `top` of */
	access?: string;
	/** a content document: the extensions whose scripts run in it */
	content?: ShippedExtension[];
	/** an extension page: its extension, and what the worker made of its path */
	page?: ShippedExtension & { kind: ContextKind };
	/** an extension page that emulates an MV3 service worker: its script, module or classic */
	serviceWorker?: { url: string; module: boolean };
	/** a text document (JSON, plain text) served as Chrome's HTML of it: the type document.contentType reads */
	contentType?: string;
	/** a page of the Chrome Web Store: its chrome.webstorePrivate and chrome.management, and the channel the extensions' changes come on */
	store?: { changes: string; token: string };
}

/** the kinds of extension context */
export type ContextKind =
	'background' | 'popup' | 'tab' | 'offscreen' | 'content';

/**
 * The window name the hub gives an extension page's frame (read by the
 * runtime with the native getter, before the inject shadows it): the kind
 * and, for a popup, its tab
 */
export const CONTEXT_NAME_PREFIX = 'ext-context:';

/** the global the runtime asset leaves for the shell's scripts (deleted as the page's document opens) */
export const RUNTIME_GLOBAL = '__extensionRuntime';

/** the name an isolated world's bundle leaves its factory under, in the world's realm (taken at once) */
export const WORLD_FACTORY = '__extensionWorld';

/** the generated page an extension's background runs in */
export const BACKGROUND_PAGE = '_generated_background_page.html';

/** the generated page an MV3 extension's service worker is emulated in */
export const SERVICE_WORKER_PAGE = '_generated_service_worker.html';

/** the meta of a service worker's page that lists the imports it loaded ahead (the runtime's importScripts skips them) */
export const IMPORTED_META = 'imported-scripts';

/**
 * Where an MV3 service worker's page is: in its script's folder, so what the
 * script resolves against its own URL (a fetch of `../config/x`, a relative
 * importScripts) resolves as in the worker. The folder is the path's as
 * Chrome resolves it from the root: SponsorBlock's `./js/background.js` is
 * in `js/`
 */
export function serviceWorkerPage(script: string): string {
	const q = script.indexOf('?');
	const h = script.indexOf('#');
	let end = script.length;
	if (q !== -1 && q < end) end = q;
	if (h !== -1 && h < end) end = h;
	const lastSlash = script.lastIndexOf('/', end - 1);
	if (lastSlash === -1) return SERVICE_WORKER_PAGE;
	if (lastSlash > 0) {
		const c0 = script.charCodeAt(0);
		if (c0 !== 47 && c0 !== 46) {
			const dir = script.slice(0, lastSlash);
			if (dir.indexOf('//') === -1 && dir.indexOf('/.') === -1) {
				return `${dir}/${SERVICE_WORKER_PAGE}`;
			}
		}
	}
	const path = end === script.length ? script : script.slice(0, end);
	const folder: string[] = [];
	const pLen = path.length;
	let pos = 0;
	while (pos < pLen) {
		const slash = path.indexOf('/', pos);
		if (slash === -1) break;
		const segLen = slash - pos;
		if (segLen === 2 && path.charCodeAt(pos) === 46 && path.charCodeAt(pos + 1) === 46) {
			folder.pop();
		} else if (segLen > 0 && !(segLen === 1 && path.charCodeAt(pos) === 46)) {
			folder.push(path.slice(pos, slash));
		}
		pos = slash + 1;
	}
	if (folder.length === 0) return SERVICE_WORKER_PAGE;
	let out = folder[0];
	for (let i = 1; i < folder.length; i++) out += '/' + folder[i];
	return `${out}/${SERVICE_WORKER_PAGE}`;
}

/** the worker's route for an extension context's calls (`<directory>extapi`) */
export const EXTENSION_API_ROUTE = 'extapi';

/** the route kind of a content script's rewritten function (`<directory>extcs/...`) */
export const CONTENT_SCRIPT_ROUTE = 'extcs';

/** the emulated origin's host suffix: `https://<id>.invalid` */
export const EXTENSION_HOST_SUFFIX = '.invalid';

/** a webRequest listener a background context registered, as the hub pushes it to the worker */
export interface WebRequestListener {
	extensionId: string;
	event:
		| 'onBeforeRequest'
		| 'onBeforeSendHeaders'
		| 'onSendHeaders'
		| 'onHeadersReceived'
		| 'onResponseStarted'
		| 'onCompleted'
		| 'onErrorOccurred';
	urls: string[];
	types?: string[];
	tabId?: number;
	/** `extraInfoSpec` has 'blocking' and the extension may block */
	blocking: boolean;
	/** `extraInfoSpec` (requestHeaders, responseHeaders, requestBody, extraHeaders) */
	extra: string[];
}

/** what a webRequest listener is told (Chrome's details object) */
export interface WebRequestDetails {
	requestId: string;
	url: string;
	method: string;
	type: string;
	tabId: number;
	frameId: number;
	parentFrameId: number;
	initiator?: string;
	timeStamp: number;
	statusCode?: number;
	statusLine?: string;
	fromCache?: boolean;
	error?: string;
	requestHeaders?: { name: string; value: string }[];
	responseHeaders?: { name: string; value: string }[];
	/** the service worker client of the document that made it (the hub turns it into tabId, frameId) */
	client?: string;
}

/** what blocking listeners answered, merged */
export interface WebRequestVerdict {
	cancel?: boolean;
	redirectUrl?: string;
	requestHeaders?: { name: string; value: string }[];
	responseHeaders?: { name: string; value: string }[];
}

/** a command the controller sends the worker's extension backend (`extensions` RPC) */
export type ExtensionCommand =
	| {
			op: 'install';
			bytes?: ArrayBuffer;
			files?: Record<string, ArrayBuffer>;
			webStore?: string;
			filename?: string;
			/** where it was loaded from (an unpacked folder's name) */
			path?: string;
			enabled?: boolean;
			policy?: boolean;
	  }
	| { op: 'list' }
	| { op: 'get'; id: string }
	| { op: 'enable'; id: string; enabled: boolean }
	| { op: 'remove'; id: string }
	| { op: 'update'; id: string }
	| { op: 'webRequest'; listeners: WebRequestListener[] }
	| { op: 'storage'; id: string; area: string; call: string; args: unknown[] }
	| { op: 'state'; id: string; key: string; value?: unknown; write?: boolean }
	| {
			op: 'dnr';
			id: string;
			call: string;
			args: unknown[];
	  }
	/** a hub tells which tab a client's document is in (declarativeNetRequest's tab ids) */
	| { op: 'place'; client: string; tabId: number }
	/** the host sends a tab to a URL: the main frame's request is that tab's */
	| { op: 'expect'; url: string; tabId: number }
	/** a click on the extension's button granted it activeTab for the tab */
	| { op: 'grant'; id: string; tabId: number }
	/** its declarativeContent rules, kept as Chrome keeps them (set when `rules` is given) */
	| { op: 'contentRules'; id: string; rules?: Record<string, unknown>[] }
	/** pin its button to the toolbar, or unpin it */
	| { op: 'pin'; id: string; pinned: boolean }
	/** its site access: on a click, on the site of `url`, or on every site it asks for */
	| {
			op: 'siteAccess';
			id: string;
			access: 'click' | 'site' | 'all';
			url?: string;
	  }
	/** a nested document's frame id, which the worker keeps (its requests carry it too) */
	| { op: 'frame'; client: string }
	/** a frame's next document (its window reported it) keeps the frame id of its last */
	| { op: 'sameFrame'; client: string; previous: string }
	/** the theme shown now (ThemePayload, null for the default), and every installed theme */
	| { op: 'theme' }
	| { op: 'themes' }
	/** Chrome's Reset to default: every theme is uninstalled */
	| { op: 'resetTheme' }
	/** the error console (Chrome's ErrorConsole) */
	| { op: 'errors'; id: string }
	| { op: 'clearErrors'; id: string; ids?: number[] }
	| { op: 'collectErrors'; id: string; on: boolean }
	/** developer mode: the error console collects only while it is on (read it when `on` is absent) */
	| { op: 'developerMode'; on?: boolean }
	/** site access on exactly these sites (match patterns; none: on a click), as the extensions page's list sets it */
	| { op: 'siteHosts'; id: string; hosts: string[] }
	| { op: 'commands' }
	| { op: 'setShortcut'; id: string; name: string; shortcut: string }
	| { op: 'setCommandScope'; id: string; name: string; scope: string }
	| { op: 'reload'; id: string }
	/** an installed extension's files, to pack */
	| { op: 'files'; id: string };

/**
 * manifest.theme as Chrome reads it, with Chrome's key names and values as
 * the manifest wrote them: `colors` ([r, g, b] or [r, g, b, a]), `tints`
 * ([h, s, l], -1 for unchanged), `properties` (ntp_background_alignment,
 * ntp_background_repeat, ntp_logo_alternate, ...), and `images`, each a file
 * of the package (or a file per scale, `{"100_percent": ...}`) as `I`
 */
export interface ChromeTheme<I = string> {
	colors: Record<string, unknown>;
	tints: Record<string, unknown>;
	properties: Record<string, unknown>;
	images: Record<string, I | Record<string, I>>;
}

/** an image of a theme as the worker hands it over: its bytes (the host page makes its blob: URL) */
export interface ThemeImageFile {
	path: string;
	type: string;
	bytes: ArrayBuffer;
}

/** an installed theme, as `extensions.theme()`, `themes()` and `onTheme` give it */
export interface ThemeInfo {
	/** `chrome-theme:<extensionId>` */
	id: string;
	extensionId: string;
	/** localized (`__MSG_*__` filled in) */
	name: string;
	description: string;
	version: string;
	source: ExtensionOrigin;
	/** the theme shown now; a theme another one replaced stays installed, off, until Chrome would drop it */
	enabled: boolean;
	/** its images as blob: URLs of the host page's, valid while the theme is installed */
	theme: ChromeTheme<string>;
}

/** a theme as the worker answers it, its images' bytes in it */
export interface ThemePayload extends Omit<ThemeInfo, 'theme'> {
	updatedAt: number;
	theme: ChromeTheme<ThemeImageFile>;
}
