// The chrome object one context sees (docs/extensions.md "API coverage"):
// content scripts get Chrome's content-script subset, extension pages the
// rest by their manifest. What lives in the worker (storage, rules,
// registered scripts, cookies, management) is a call there; what lives with
// the controller (tabs, the action, popups, offscreen documents) a call of
// the hub; messaging is the bus. Ported from STicks (src/api/*).
import { getMessage } from '../manifest';
import { matchesAny } from '../match';
import {
	chromeExtensionURL,
	cleanPath,
	displayExtensionURL,
	extensionOfURL,
	extensionURL,
	resolveExtensionURL,
} from '../origin';
import { ApiError, copy, type Context } from './context';
import { connect, sendMessage } from './messaging';
import { natives } from './natives';

type Fn = (...args: any[]) => unknown;

/** a path of the extension's, given as one or as its URL (getURL's chrome-extension:// one too) */
const ownPath = (given: string) =>
	cleanPath(
		extensionOfURL(given)
			? new URL(resolveExtensionURL(given)).pathname
			: given,
	);

function isExtensionId(s: string): boolean {
	if (s.length !== 32) return false;
	for (let i = 0; i < 32; i++) {
		const c = s.charCodeAt(i);
		if (c < 97 || c > 112) return false;
	}
	return true;
}

/** Chrome's defaults of the ChromeSettings an extension may read (privacy.*, proxy.settings) */
const SETTING_DEFAULTS: Record<string, unknown> = {
	'privacy.network.webRTCIPHandlingPolicy': 'default',
	'privacy.websites.doNotTrackEnabled': false,
	'proxy.settings': { mode: 'system' },
};

/** a ChromeSetting's path (`privacy.network.networkPredictionEnabled`), from a call's path */
const EXECUTION_ID_NONCE = Math.random().toString(36).slice(2, 8);
let executionIdSeq = 0;

const SETTING =
	/^(privacy\.[a-zA-Z]+\.[a-zA-Z]+|proxy\.settings)\.(get|set|clear)$/;

/** what a call of a namespace STomp does not implement answers: a list for a list, a setting for a setting */
function stubAnswer(
	path: string,
	args: unknown[],
	settings: Map<string, unknown>,
): unknown {
	const setting = SETTING.exec(path);
	if (setting) {
		const [, name, op] = setting;
		if (op === 'set') {
			settings.set(name, (args[0] as { value?: unknown } | undefined)?.value);
			return undefined;
		}
		if (op === 'clear') {
			settings.delete(name);
			return undefined;
		}
		const own = settings.has(name);
		return {
			value: own
				? settings.get(name)
				: name in SETTING_DEFAULTS
					? SETTING_DEFAULTS[name]
					: true,
			levelOfControl: own
				? 'controlled_by_this_extension'
				: 'controllable_by_this_extension',
		};
	}
	// getFontList, getAll, query and their kind: an empty list, not nothing
	if (/\.(get[A-Z]\w*List|getAll\w*|query|list)$/.test(path)) return [];
	return undefined;
}

function isEventPropertyName(key: string): boolean {
	if (key.length < 3 || key.charCodeAt(0) !== 111 || key.charCodeAt(1) !== 110)
		return false;
	const c2 = key.charCodeAt(2);
	return c2 >= 65 && c2 <= 90;
}

function isLowerHexDigit(c: number): boolean {
	return (c >= 48 && c <= 57) || (c >= 97 && c <= 102);
}

function isHexOrRgbColor(text: string): boolean {
	const len = text.length;
	if (len >= 4 && text.charCodeAt(0) === 35) {
		if (len !== 4 && len !== 5 && len !== 7 && len !== 9) return false;
		for (let i = 1; i < len; i++) {
			if (!isLowerHexDigit(text.charCodeAt(i))) return false;
		}
		return true;
	}
	if (len >= 6 && text.startsWith('rgb') && text.charCodeAt(len - 1) === 41) {
		const c3 = text.charCodeAt(3);
		return c3 === 40 || (len >= 7 && c3 === 97 && text.charCodeAt(4) === 40);
	}
	return false;
}

function endsWithBase64Param(head: string): boolean {
	const len = head.length;
	return (
		len >= 7 &&
		head.charCodeAt(len - 7) === 59 &&
		(head.charCodeAt(len - 6) | 32) === 98 &&
		(head.charCodeAt(len - 5) | 32) === 97 &&
		(head.charCodeAt(len - 4) | 32) === 115 &&
		(head.charCodeAt(len - 3) | 32) === 101 &&
		head.charCodeAt(len - 2) === 54 &&
		head.charCodeAt(len - 1) === 52
	);
}

/** a namespace that only keeps its events: calls answer what a list or a setting would, events never fire */
function stubNamespace(ctx: Context, name: string): unknown {
	const settings = new Map<string, unknown>();
	const make = (path: string): unknown =>
		new Proxy(function stub() {}, {
			get(_target, key) {
				if (typeof key === 'symbol' || key === 'then') return undefined;
				if (isEventPropertyName(key)) return ctx.event(`${path}.${key}`).api;
				return make(`${path}.${key}`);
			},
			apply(_target, _that, args) {
				const callback =
					typeof args[args.length - 1] === 'function'
						? (args[args.length - 1] as (value: unknown) => void)
						: null;
				const answer = stubAnswer(
					path,
					callback ? args.slice(0, -1) : args,
					settings,
				);
				if (callback) {
					natives.setTimeout(() => callback(answer), 0);
					return undefined;
				}
				return natives.Promise.resolve(answer);
			},
		});
	return make(name);
}

const platformInfo = () => {
	const agent = natives.userAgent;
	const os = agent.includes('Windows')
		? 'win'
		: agent.includes('Mac OS X')
			? 'mac'
			: agent.includes('CrOS')
				? 'cros'
				: agent.includes('Android')
					? 'android'
					: 'linux';
	const arch = /arm|aarch64/i.test(agent) ? 'arm64' : 'x86-64';
	return { os, arch, nacl_arch: arch };
};

function messageArgs(args: unknown[]): {
	target: string | null;
	message: unknown;
} {
	if (args.length >= 3)
		return { target: (args[0] as string) ?? null, message: args[1] };
	if (
		args.length === 2 &&
		typeof args[0] === 'string' &&
		isExtensionId(args[0])
	)
		return { target: args[0], message: args[1] };
	return { target: null, message: args[0] };
}

export function runtimeApi(ctx: Context) {
	const { ext } = ctx;
	const m = ctx.method.bind(ctx);
	const content = ctx.kind === 'content';
	const api: Record<string, unknown> = {
		id: ext.id,
		// (an extension that asks for no dynamic URL has its id there)
		dynamicId: ext.id,
		getURL: ctx.sync((path: unknown) => chromeExtensionURL(ext.id, path)),
		getManifest: ctx.sync(() => copy(ext.manifest)),
		sendMessage: m((...args: unknown[]) => {
			const { target, message } = messageArgs(args);
			if (target && target !== ext.id)
				throw new ApiError(
					'Messaging another extension is not supported by STomp.',
				);
			return sendMessage(ctx, { kind: 'ext' }, message);
		}),
		connect: (...args: unknown[]) => {
			if (typeof args[0] === 'string') args.shift();
			const info = (args[0] ?? {}) as { name?: string };
			return connect(ctx, { kind: 'ext' }, String(info.name ?? ''));
		},
		onMessage: ctx.event('runtime.onMessage').api,
		onConnect: ctx.event('runtime.onConnect').api,
		OnInstalledReason: {
			INSTALL: 'install',
			UPDATE: 'update',
			CHROME_UPDATE: 'chrome_update',
			SHARED_MODULE_UPDATE: 'shared_module_update',
		},
		ContextType: {
			TAB: 'TAB',
			POPUP: 'POPUP',
			BACKGROUND: 'BACKGROUND',
			OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT',
			SIDE_PANEL: 'SIDE_PANEL',
		},
		PlatformOs: {
			MAC: 'mac',
			WIN: 'win',
			ANDROID: 'android',
			CROS: 'cros',
			LINUX: 'linux',
			OPENBSD: 'openbsd',
			FUCHSIA: 'fuchsia',
		},
		PlatformArch: {
			ARM: 'arm',
			ARM64: 'arm64',
			X86_32: 'x86-32',
			X86_64: 'x86-64',
			MIPS: 'mips',
			MIPS64: 'mips64',
			RISCV64: 'riscv64',
		},
		PlatformNaclArch: {
			ARM: 'arm',
			X86_32: 'x86-32',
			X86_64: 'x86-64',
			MIPS: 'mips',
			MIPS64: 'mips64',
		},
		OnRestartRequiredReason: {
			APP_UPDATE: 'app_update',
			OS_UPDATE: 'os_update',
			PERIODIC: 'periodic',
		},
		RequestUpdateCheckStatus: {
			THROTTLED: 'throttled',
			NO_UPDATE: 'no_update',
			UPDATE_AVAILABLE: 'update_available',
		},
	};
	if (!content) {
		for (const name of [
			'onInstalled',
			'onStartup',
			'onSuspend',
			'onSuspendCanceled',
			'onUpdateAvailable',
			'onRestartRequired',
			'onMessageExternal',
			'onConnectExternal',
			'onUserScriptMessage',
			'onUserScriptConnect',
		])
			api[name] = ctx.event(`runtime.${name}`).api;
		const types: Record<string, string> = {
			background: 'BACKGROUND',
			popup: 'POPUP',
			tab: 'TAB',
			offscreen: 'OFFSCREEN_DOCUMENT',
		};
		Object.assign(api, {
			getPlatformInfo: m(() => platformInfo()),
			getBackgroundPage: m(() => null),
			openOptionsPage: m(() => ctx.hub('openOptions'), { voidResult: true }),
			setUninstallURL: m(() => undefined, { voidResult: true }),
			reload: () => {
				ctx.hub('reload').catch(() => {});
			},
			requestUpdateCheck: m(() => ({ status: 'no_update' })),
			restart: () => {},
			restartAfterDelay: m(() => undefined, { voidResult: true }),
			getContexts: m((filter: { contextTypes?: string[] } | null = {}) => {
				const contextTypes = filter?.contextTypes;
				const origin = `chrome-extension://${ext.id}`;
				const out: Record<string, unknown>[] = [];
				const pushIf = (presence: ReturnType<typeof ctx.presence>) => {
					if (presence.kind === 'content') return;
					const contextType = types[presence.kind] ?? 'TAB';
					if (contextTypes && !contextTypes.includes(contextType)) return;
					out.push({
						contextType,
						contextId: presence.ctx,
						tabId: presence.tabId,
						windowId: presence.tabId >= 0 ? 1 : -1,
						frameId: presence.frameId,
						documentUrl: displayExtensionURL(presence.url),
						documentOrigin: origin,
						incognito: false,
					});
				};
				pushIf(ctx.presence());
				for (const presence of ctx.peers.values()) pushIf(presence);
				return out;
			}),
		});
	}
	natives.defineProperty(api, 'lastError', {
		enumerable: true,
		get: () => {
			ctx.lastErrorChecked = true;
			return ctx.lastError;
		},
	});
	// a content script whose extension was disabled, removed or reloaded
	// under it reads no id (Chrome's invalidated context)
	if (content)
		natives.defineProperty(api, 'id', {
			enumerable: true,
			configurable: true,
			get: () => (ctx.invalidated ? undefined : ext.id),
		});
	return api;
}

export function storageApi(ctx: Context) {
	const m = ctx.method.bind(ctx);
	const QUOTAS: Record<string, Record<string, number>> = {
		local: { QUOTA_BYTES: 10_485_760 },
		sync: {
			QUOTA_BYTES: 102_400,
			QUOTA_BYTES_PER_ITEM: 8192,
			MAX_ITEMS: 512,
			MAX_WRITE_OPERATIONS_PER_HOUR: 1800,
			MAX_WRITE_OPERATIONS_PER_MINUTE: 120,
		},
		session: { QUOTA_BYTES: 10_485_760 },
		managed: {},
	};
	const area = (name: string) => ({
		...QUOTAS[name],
		get: m((keys?: unknown) =>
			ctx.worker('storage', 'get', name, keys ?? null),
		),
		getKeys: m(() => ctx.worker('storage', 'getKeys', name)),
		getBytesInUse: m((keys?: unknown) =>
			ctx.worker('storage', 'getBytesInUse', name, keys ?? null),
		),
		set: m(
			(items: unknown) => ctx.worker('storage', 'set', name, copy(items)),
			{
				voidResult: true,
			},
		),
		remove: m((keys: unknown) => ctx.worker('storage', 'remove', name, keys), {
			voidResult: true,
		}),
		clear: m(() => ctx.worker('storage', 'clear', name), { voidResult: true }),
		setAccessLevel: m(
			(options: unknown) =>
				ctx.worker('storage', 'setAccessLevel', name, options),
			{ voidResult: true },
		),
		onChanged: ctx.event(`storage.${name}.onChanged`).api,
	});
	ctx.on('storage', (message) => {
		const changes = message.changes as Record<string, unknown>;
		const name = String(message.area);
		ctx.event('storage.onChanged').dispatch([copy(changes), name]);
		ctx.event(`storage.${name}.onChanged`).dispatch([copy(changes)]);
	});
	return {
		local: area('local'),
		sync: area('sync'),
		session: area('session'),
		managed: area('managed'),
		onChanged: ctx.event('storage.onChanged').api,
		AccessLevel: {
			TRUSTED_CONTEXTS: 'TRUSTED_CONTEXTS',
			TRUSTED_AND_UNTRUSTED_CONTEXTS: 'TRUSTED_AND_UNTRUSTED_CONTEXTS',
		},
	};
}

export function i18nApi(ctx: Context) {
	const { ext } = ctx;
	const special: Record<string, string> = {
		'@@extension_id': ext.id,
		'@@ui_locale': ext.uiLocale,
		'@@bidi_dir': 'ltr',
		'@@bidi_reversed_dir': 'rtl',
		'@@bidi_start_edge': 'left',
		'@@bidi_end_edge': 'right',
	};
	return {
		getMessage: ctx.sync((name: unknown, substitutions: unknown) =>
			getMessage(ext.messages, String(name), substitutions, special),
		),
		getUILanguage: ctx.sync(() => natives.language || 'en-US'),
		getAcceptLanguages: ctx.method(() => [...natives.languages]),
		detectLanguage: ctx.method(() => ({ isReliable: false, languages: [] })),
	};
}

/**
 * What an extension page's window is marked with (entry.ts pageContext):
 * its extension, its kind and its tab, read as getViews walks the frames.
 * A registered symbol is every realm's own, so a page of the extension
 * finds the mark another realm of it left.
 */
export const VIEW_MARK = Symbol.for('extension view');

export interface ViewMark {
	readonly id: string;
	readonly kind: string;
	readonly tabId: number;
}

/**
 * The extension's pages under this window's top (Chrome's views of the
 * extension in its process): its tabs, its popup and, for a background page
 * (MV2), the background, each the page's own window. A service worker's
 * stand-in page and an offscreen document are no view.
 */
export function extensionViews(
	ctx: Context,
	filter: { type?: string; tabId?: number; windowId?: number } | null = {},
): Window[] {
	const opts = filter ?? {};
	const views: Window[] = [];
	const mv3 = Number(ctx.ext.manifest.manifest_version) >= 3;
	const visit = (win: Window, depth: number) => {
		let mark: ViewMark | undefined;
		try {
			mark = (win as unknown as Record<symbol, ViewMark | undefined>)[
				VIEW_MARK
			];
		} catch (error) {
			// another origin's window: only its frames can be reached
		}
		if (mark && mark.id === ctx.ext.id) {
			const kind = mark.kind;
			const type =
				kind === 'popup' ? 'popup' : kind === 'background' ? null : 'tab';
			const wanted =
				kind === 'offscreen' || (kind === 'background' && mv3)
					? false
					: opts.type === undefined
						? true
						: opts.type === type;
			if (
				wanted &&
				(opts.tabId === undefined || opts.tabId === mark.tabId) &&
				(opts.windowId === undefined ||
					opts.windowId === -2 ||
					opts.windowId === 1 ||
					kind === 'background')
			)
				views.push(win);
		}
		if (depth > 32) return;
		let length: number;
		try {
			length = win.length;
		} catch (error) {
			return;
		}
		for (let index = 0; index < length; index++) {
			let child: Window | null;
			try {
				child = (win as unknown as Record<number, Window>)[index];
			} catch (error) {
				continue;
			}
			if (child) visit(child, depth + 1);
		}
	};
	visit((natives.global.top ?? natives.global) as Window, 0);
	return views;
}

export function extensionApi(ctx: Context) {
	const page = ctx.kind !== 'content';
	const background = () =>
		page && Number(ctx.ext.manifest.manifest_version) < 3
			? (extensionViews(ctx).find(
					(view) =>
						(view as unknown as Record<symbol, ViewMark>)[VIEW_MARK]?.kind ===
						'background',
				) ?? null)
			: null;
	const api: Record<string, unknown> = {
		getURL: ctx.sync((path: unknown) => chromeExtensionURL(ctx.ext.id, path)),
		inIncognitoContext: false,
		getBackgroundPage: background,
		getViews: (fetch?: { type?: string; tabId?: number; windowId?: number }) =>
			page ? extensionViews(ctx, fetch ?? {}) : [],
		isAllowedIncognitoAccess: ctx.method(() => false),
		isAllowedFileSchemeAccess: ctx.method(() => false),
		setUpdateUrlData: () => {},
	};
	natives.defineProperty(api, 'lastError', {
		enumerable: true,
		get: () => ctx.lastError,
	});
	return api;
}

// ---- the action, tabs and windows: the hub's --------------------------------

type Details = { tabId?: number | null } | undefined;

const NAMED: Record<string, string> = Object.assign(
	Object.create(null) as Record<string, string>,
	{
		red: '#ff0000',
		green: '#008000',
		blue: '#0000ff',
		black: '#000000',
		white: '#ffffff',
		transparent: 'rgba(0,0,0,0)',
	},
);

function toCss(color: unknown): string {
	if (Array.isArray(color)) {
		const len = color.length;
		const r = len > 0 && color[0] !== undefined ? Number(color[0]) : 0;
		const g = len > 1 && color[1] !== undefined ? Number(color[1]) : 0;
		const b = len > 2 && color[2] !== undefined ? Number(color[2]) : 0;
		const a = len > 3 && color[3] !== undefined ? Number(color[3]) : 255;
		return `rgba(${r}, ${g}, ${b}, ${a / 255})`;
	}
	if (typeof color === 'string') {
		const direct = NAMED[color];
		if (direct) return direct;
	}
	const text = String(color).trim().toLowerCase();
	const named = NAMED[text];
	if (named) return named;
	if (isHexOrRgbColor(text)) return text;
	throw new ApiError('The color specification could not be parsed.');
}

function isHexString(s: string, start: number): boolean {
	const len = s.length;
	if (len <= start) return false;
	for (let i = start; i < len; i++) {
		const c = s.charCodeAt(i);
		if (!(
			(c >= 48 && c <= 57) ||
			(c >= 97 && c <= 102) ||
			(c >= 65 && c <= 70)
		))
			return false;
	}
	return true;
}

function hexNibble(code: number): number {
	return code <= 57 ? code - 48 : (code | 32) - 87;
}

function extractRgbBody(css: string): string | null {
	const len = css.length;
	let pos = 0;
	while (pos < len) {
		const open = css.indexOf('(', pos);
		if (open === -1) return null;
		let start = -1;
		if (
			open >= 3 &&
			css.charCodeAt(open - 3) === 114 &&
			css.charCodeAt(open - 2) === 103 &&
			css.charCodeAt(open - 1) === 98
		)
			start = open + 1;
		else if (
			open >= 4 &&
			css.charCodeAt(open - 4) === 114 &&
			css.charCodeAt(open - 3) === 103 &&
			css.charCodeAt(open - 2) === 98 &&
			css.charCodeAt(open - 1) === 97
		)
			start = open + 1;
		if (start !== -1) {
			const close = css.indexOf(')', start);
			if (close === -1) return null;
			if (close > start) return css.slice(start, close);
		}
		pos = open + 1;
	}
	return null;
}

function toArray(css: string | null): number[] {
	if (!css) return [0, 0, 0, 0];
	if (css.charCodeAt(0) === 35 && isHexString(css, 1)) {
		const len = css.length - 1;
		if (len === 3 || len === 4) {
			const r = hexNibble(css.charCodeAt(1)) * 17;
			const g = hexNibble(css.charCodeAt(2)) * 17;
			const b = hexNibble(css.charCodeAt(3)) * 17;
			const a = len === 4 ? hexNibble(css.charCodeAt(4)) * 17 : 255;
			return [r, g, b, a];
		}
		if (len === 6 || len === 8) {
			const r =
				(hexNibble(css.charCodeAt(1)) << 4) | hexNibble(css.charCodeAt(2));
			const g =
				(hexNibble(css.charCodeAt(3)) << 4) | hexNibble(css.charCodeAt(4));
			const b =
				(hexNibble(css.charCodeAt(5)) << 4) | hexNibble(css.charCodeAt(6));
			const a =
				len === 8
					? (hexNibble(css.charCodeAt(7)) << 4) | hexNibble(css.charCodeAt(8))
					: 255;
			return [r, g, b, a];
		}
		const hex = css.slice(1);
		let full = hex;
		if (len < 3) {
			full = '';
			for (let i = 0; i < hex.length; i++) full += hex[i] + hex[i];
		}
		const value = (at: number) => parseInt(full.slice(at, at + 2), 16);
		return [value(0), value(2), value(4), full.length === 8 ? value(6) : 255];
	}
	const body = extractRgbBody(css);
	if (!body) return [0, 0, 0, 255];
	let p0 = 0;
	let p1 = 0;
	let p2 = 0;
	let p3: number | undefined;
	let count = 0;
	let tokStart = -1;
	let useFallback = false;
	const blen = body.length;
	for (let i = 0; i <= blen; i++) {
		const c = i < blen ? body.charCodeAt(i) : 32;
		if (c >= 127) {
			useFallback = true;
			break;
		}
		const isSep = c === 44 || c === 47 || c === 32 || (c >= 9 && c <= 13);
		if (isSep) {
			if (tokStart !== -1) {
				const n = Number(body.slice(tokStart, i));
				if (count === 0) p0 = n;
				else if (count === 1) p1 = n;
				else if (count === 2) p2 = n;
				else if (count === 3) p3 = n;
				count++;
				tokStart = -1;
			}
		} else if (tokStart === -1) {
			tokStart = i;
		}
	}
	if (useFallback) {
		p0 = 0;
		p1 = 0;
		p2 = 0;
		p3 = undefined;
		count = 0;
		let start = -1;
		for (let i = 0; i <= body.length; i++) {
			const c = i < body.length ? body.charCodeAt(i) : 32;
			if (c === 32 || c === 44 || c === 47 || c === 9 || c === 10 || c === 13) {
				if (start !== -1) {
					const n = Number(body.slice(start, i));
					if (count === 0) p0 = n;
					else if (count === 1) p1 = n;
					else if (count === 2) p2 = n;
					else if (count === 3) p3 = n;
					count++;
					start = -1;
				}
			} else if (start === -1) {
				start = i;
			}
		}
	}
	return [p0, p1, p2, p3 === undefined ? 255 : Math.round(p3 * 255)];
}

function imageDataUrl(data: {
	width: number;
	height: number;
	data: ArrayLike<number>;
}) {
	const canvas = document.createElement('canvas');
	canvas.width = data.width;
	canvas.height = data.height;
	canvas
		.getContext('2d')
		?.putImageData(
			new ImageData(new Uint8ClampedArray(data.data), data.width, data.height),
			0,
			0,
		);
	return canvas.toDataURL('image/png');
}

/**
 * setIcon's path or imageData, at the toolbar's two sizes (16 and 32
 * pixels): for each, the nearest bigger one given, else the nearest smaller
 */
function pickSizes<T>(value: T | Record<string, T>): Record<string, T> {
	if (!value || typeof value !== 'object' || 'width' in (value as object))
		return { 16: value as T, 32: value as T };
	const map = value as Record<string, T>;
	let up16 = Infinity;
	let val16: T | undefined;
	let up32 = Infinity;
	let val32: T | undefined;
	let maxN = -Infinity;
	let maxVal: T | undefined;
	for (const k in map) {
		if (!Object.prototype.hasOwnProperty.call(map, k)) continue;
		const n = Number(k);
		if (!Number.isFinite(n) || n <= 0) continue;
		const v = map[k];
		if (n >= 16 && n < up16) {
			up16 = n;
			val16 = v;
		}
		if (n >= 32 && n < up32) {
			up32 = n;
			val32 = v;
		}
		if (n > maxN) {
			maxN = n;
			maxVal = v;
		}
	}
	const out: Record<string, T> = {};
	const f16 = val16 !== undefined ? val16 : maxVal;
	if (f16 !== undefined) out[16] = f16;
	const f32 = val32 !== undefined ? val32 : maxVal;
	if (f32 !== undefined) out[32] = f32;
	return out;
}

/**
 * setIcon's path as Chrome's bindings take it (extensions/renderer/
 * resources/set_icon.js): fetched (a relative path from the extension's
 * root, where Chrome's is the context's: the same for a worker at the
 * root), decoded, and kept as the picture, so the toolbar never loads the
 * path itself (the host page cannot: an extension's files answer only its
 * own contexts). A file the package does not have, or one that is no
 * image, fails the whole call in Chrome's words and leaves the icon as it
 * was (Tampermonkey sets images/icon_grey.png, which it does not ship, at
 * every start). Another site's URL is kept as given (the host shows the
 * placeholder for it).
 */
async function loadIcon(ctx: Context, given: string): Promise<string> {
	const failed = (why: string) =>
		new ApiError(`Failed to set icon '${given}': ${why}`);
	const resolved = resolveExtensionURL(given);
	let data: string | null;
	if (
		resolved.length >= 5 &&
		(resolved.charCodeAt(0) | 32) === 100 &&
		(resolved.charCodeAt(1) | 32) === 97 &&
		(resolved.charCodeAt(2) | 32) === 116 &&
		(resolved.charCodeAt(3) | 32) === 97 &&
		resolved.charCodeAt(4) === 58
	)
		data = resolved;
	else {
		let url: URL;
		try {
			url = new natives.URL(resolved, extensionURL(ctx.ext.id));
		} catch (error) {
			throw failed('Failed to fetch');
		}
		if (extensionOfURL(url.href) !== ctx.ext.id) return url.href;
		let path: string;
		try {
			const rawPath = url.pathname;
			path = rawPath.includes('%') ? decodeURIComponent(rawPath) : rawPath;
		} catch (error) {
			throw failed('Failed to fetch');
		}
		data = (await ctx.worker('icon', 'read', path)) as string | null;
	}
	const comma = data ? data.indexOf(',') : -1;
	if (!data || comma < 0) throw failed('Failed to fetch');
	const head = data.slice(5, comma);
	let blob: Blob;
	try {
		const isBase64 = endsWithBase64Param(head);
		const rawBody = data.slice(comma + 1);
		const body = isBase64
			? natives.atob(rawBody)
			: rawBody.includes('%')
				? decodeURIComponent(rawBody)
				: rawBody;
		const bytes = new Uint8Array(body.length);
		for (let i = 0; i < body.length; i++) bytes[i] = body.charCodeAt(i);
		blob = new natives.Blob([bytes], {
			type: isBase64 ? head.slice(0, -7) : head,
		});
	} catch (error) {
		throw failed('Failed to fetch');
	}
	try {
		(await natives.createImageBitmap(blob)).close();
	} catch (error) {
		throw failed(
			(error as Error)?.message || 'The source image could not be decoded.',
		);
	}
	return data;
}

function cloneRuleJson(value: unknown, skipKey?: string): unknown {
	if (
		value === null ||
		typeof value === 'boolean' ||
		typeof value === 'string'
	) {
		return value;
	}
	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : null;
	}
	if (Array.isArray(value)) {
		const out = new Array(value.length);
		for (let i = 0; i < value.length; i++) {
			const item = value[i];
			out[i] =
				item === undefined ||
				typeof item === 'function' ||
				typeof item === 'symbol'
					? null
					: cloneRuleJson(item);
		}
		return out;
	}
	if (typeof value === 'object') {
		const toJSON = (value as { toJSON?: unknown }).toJSON;
		if (typeof toJSON === 'function') {
			return cloneRuleJson(toJSON.call(value));
		}
		const out: Record<string, unknown> = {};
		const rec = value as Record<string, unknown>;
		for (const k in rec) {
			if (!Object.prototype.hasOwnProperty.call(rec, k) || k === skipKey) {
				continue;
			}
			const v = rec[k];
			if (v !== undefined && typeof v !== 'function' && typeof v !== 'symbol') {
				out[k] = cloneRuleJson(v);
			}
		}
		return out;
	}
	return undefined;
}

/** declarativeContent's rules as they travel to the hub: SetIcon's imageData as pictures */
function contentRulesOut(rules: unknown): Record<string, unknown>[] {
	if (!Array.isArray(rules) || rules.length === 0) return [];
	const out: Record<string, unknown>[] = new Array(rules.length);
	for (let i = 0; i < rules.length; i++) {
		const rule = rules[i] as Record<string, unknown>;
		const clonedRule =
			rule && typeof rule === 'object'
				? (cloneRuleJson(rule, 'actions') as Record<string, unknown>)
				: {};
		const rawActions = Array.isArray(rule?.actions) ? rule.actions : [];
		const actions: Record<string, unknown>[] = new Array(rawActions.length);
		for (let j = 0; j < rawActions.length; j++) {
			const action = rawActions[j] as Record<string, unknown>;
			const plain =
				action && typeof action === 'object'
					? (cloneRuleJson(action, 'imageData') as Record<string, unknown>)
					: {};
			if (action?.imageData) {
				const picked = pickSizes(
					action.imageData as Record<
						string,
						{ width: number; height: number; data: ArrayLike<number> }
					>,
				);
				const icons: Record<string, string> = {};
				for (const size in picked) {
					if (Object.prototype.hasOwnProperty.call(picked, size)) {
						icons[size] = imageDataUrl(picked[size]);
					}
				}
				plain.icons = icons;
			}
			actions[j] = plain;
		}
		clonedRule.actions = actions;
		out[i] = clonedRule;
	}
	return out;
}

export function actionApi(ctx: Context, kind: string) {
	const m = ctx.method.bind(ctx);
	const tabOf = (details: Details) =>
		details?.tabId === undefined || details?.tabId === null
			? null
			: details.tabId;
	const set = (details: Details, patch: Record<string, unknown>) =>
		ctx.hub('action.set', tabOf(details), patch);
	const get = async (details: Details, key: string) =>
		((await ctx.hub('action.get', tabOf(details))) as Record<string, unknown>)[
			key
		];
	const tabArg = (value: unknown): Details =>
		typeof value === 'number' ? { tabId: value } : undefined;
	const v = { voidResult: true };
	return {
		setBadgeText: m((details: Details & { text?: string | null }) => {
			const text = String(details?.text ?? '');
			let bytes = 0;
			for (const char of text) {
				const code = char.codePointAt(0)!;
				bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
			}
			if (bytes > 100)
				throw new ApiError(
					`Badge text size is ${bytes} bytes which exceeds the limit of 100 bytes.`,
				);
			return set(details, { badgeText: text });
		}, v),
		getBadgeText: m((details: Details) => get(details, 'badgeText')),
		setBadgeBackgroundColor: m(
			(details: Details & { color: unknown }) =>
				set(details, { badgeColor: toCss(details.color) }),
			v,
		),
		getBadgeBackgroundColor: m(async (details: Details) =>
			toArray((await get(details, 'badgeColor')) as string),
		),
		setBadgeTextColor: m(
			(details: Details & { color: unknown }) =>
				set(details, { badgeTextColor: toCss(details.color) }),
			v,
		),
		getBadgeTextColor: m(async (details: Details) =>
			toArray((await get(details, 'badgeTextColor')) as string),
		),
		setTitle: m(
			(details: Details & { title: string }) =>
				set(details, { title: String(details.title ?? '') }),
			v,
		),
		getTitle: m(
			async (details: Details) => (await get(details, 'title')) ?? ctx.ext.name,
		),
		setIcon: m(
			async (
				details: Details & {
					path?: string | Record<string, string>;
					imageData?: unknown;
				},
			) => {
				const icons: Record<string, string> = {};
				if (details.imageData) {
					const sizes = pickSizes(
						details.imageData as Record<
							string,
							{ width: number; height: number; data: ArrayLike<number> }
						>,
					);
					for (const [size, data] of Object.entries(sizes))
						if (data) icons[size] = imageDataUrl(data);
				} else if (details.path) {
					// every path given is loaded (one that fails fails the call),
					// the toolbar's two sizes picked from what loaded
					const given =
						typeof details.path === 'object'
							? details.path
							: { 0: details.path };
					const loaded: Record<string, string> = {};
					await natives.Promise.all(
						Object.entries(given).map(async ([size, path]) => {
							if (typeof path === 'string' && path)
								loaded[size] = await loadIcon(ctx, path);
						}),
					);
					if (typeof details.path === 'object')
						Object.assign(icons, pickSizes(loaded));
					else if (loaded[0]) Object.assign(icons, pickSizes(loaded[0]));
				}
				let hasIcon = false;
				for (const k in icons) {
					if (Object.prototype.hasOwnProperty.call(icons, k)) {
						hasIcon = true;
						break;
					}
				}
				if (!hasIcon)
					throw new ApiError('Either path or imageData must be specified.');
				return set(details, { icons });
			},
			v,
		),
		setPopup: m((details: Details & { popup: string }) => {
			let popup = String(details.popup ?? '');
			if (
				popup.length >= 52 &&
				popup.charCodeAt(51) === 47 &&
				popup.startsWith('chrome-extension://')
			) {
				let valid = true;
				for (let i = 19; i < 51; i++) {
					const c = popup.charCodeAt(i);
					if (c < 97 || c > 112) {
						valid = false;
						break;
					}
				}
				if (valid) popup = popup.slice(52);
			}
			if (
				popup.length >= 49 &&
				popup.startsWith('.invalid/', 40) &&
				popup.startsWith('https://')
			) {
				let valid = true;
				for (let i = 8; i < 40; i++) {
					const c = popup.charCodeAt(i);
					if (c < 97 || c > 112) {
						valid = false;
						break;
					}
				}
				if (valid) popup = popup.slice(49);
			}
			// (an empty one is no popup on the tab, whatever the manifest says)
			return set(details, { popup: popup ? cleanPath(popup) : '' });
		}, v),
		getPopup: m(async (details: Details) => {
			const popup = (await get(details, 'popup')) as string | null;
			return popup ? chromeExtensionURL(ctx.ext.id, popup) : '';
		}),
		enable: m((tabId?: number) => set(tabArg(tabId), { enabled: true }), v),
		disable: m((tabId?: number) => set(tabArg(tabId), { enabled: false }), v),
		isEnabled: m((tabId?: number) => get(tabArg(tabId), 'enabled')),
		show: m((tabId?: number) => set(tabArg(tabId), { enabled: true }), v),
		hide: m((tabId?: number) => set(tabArg(tabId), { enabled: false }), v),
		openPopup: m(
			(options?: { windowId?: number }) => ctx.hub('openPopup', options ?? {}),
			v,
		),
		getUserSettings: m(() => ctx.hub('action.settings')),
		onClicked: ctx.event(`${kind}.onClicked`).api,
		onUserSettingsChanged: ctx.event(`${kind}.onUserSettingsChanged`).api,
	};
}

type Target = {
	tabId: number;
	frameIds?: number[];
	allFrames?: boolean;
	documentIds?: string[];
};

type InjectionResult = {
	frameId: number;
	result?: unknown;
	documentId?: string;
};

/** each context's injections waiting for their documents' answers, by id (one exec-res handler per context) */
const injections = new WeakMap<
	Context,
	Map<string, (m: Record<string, unknown>) => void>
>();

function injectionsOf(ctx: Context) {
	let waiting = injections.get(ctx);
	if (!waiting) {
		const made = new Map<string, (m: Record<string, unknown>) => void>();
		injections.set(ctx, (waiting = made));
		ctx.on('exec-res', (m) => made.get(String(m.id))?.(m));
	}
	return waiting;
}

/** run code (an injection the worker prepared) in a tab's documents of this extension */
async function inject(
	ctx: Context,
	target: Target,
	source: { files?: string[]; code?: string; world?: string },
	css?: { remove?: boolean; key: string },
): Promise<{ frameId: number; result?: unknown; documentId?: string }[]> {
	if (typeof target?.tabId !== 'number' || !Number.isInteger(target.tabId))
		throw new ApiError('A target tab is required.');
	const prepared = css
		? null
		: ((await ctx.worker('execute', 'prepare', source)) as {
				route: string;
				key: string;
			});
	const cssText =
		css && !css.remove
			? ((await ctx.worker('css', 'prepare', source)) as string)
			: '';
	const frames = target.frameIds ?? (target.allFrames ? null : [0]);
	// one answer per document: its own context's (a world's context in the
	// same frame runs nothing injected, and waiting for it held every call
	// to the 10 s bound)
	const left = new Set<string>();
	for (const presence of ctx.peers.values()) {
		if (
			presence.kind === 'content' &&
			presence.x === true &&
			presence.tabId === target.tabId &&
			(frames === null || frames.includes(presence.frameId))
		) {
			left.add(presence.ctx);
		}
	}
	if (!left.size)
		throw new ApiError(
			`Cannot access contents of the page. Extension manifest must request permission to access the respective host.`,
		);
	const id = `${ctx.id}.x${EXECUTION_ID_NONCE}${(++executionIdSeq).toString(36)}`;
	const waiting = injectionsOf(ctx);
	return new natives.Promise((resolve) => {
		const results: InjectionResult[] = [];
		const finish = () => {
			natives.clearTimeout(timer);
			waiting.delete(id);
			if (results.length > 1) {
				let sorted = true;
				for (let i = 1; i < results.length; i++) {
					if (results[i].frameId < results[i - 1].frameId) {
						sorted = false;
						break;
					}
				}
				if (!sorted) results.sort((a, b) => a.frameId - b.frameId);
			}
			resolve(results);
		};
		waiting.set(id, (m) => {
			const ctxId = typeof m.ctx === 'string' ? m.ctx : String(m.ctx);
			if (!left.delete(ctxId)) return;
			const rawFrameId = Number(m.frameId);
			const row: { frameId: number; documentId: string; result?: unknown } = {
				frameId: Number.isInteger(rawFrameId) ? rawFrameId : 0,
				documentId: ctxId,
			};
			if (m.error === undefined) row.result = m.result;
			results.push(row);
			if (!left.size) finish();
		});
		const timer = natives.setTimeout(finish, 10_000);
		const msg: Record<string, unknown> & { t: string } = {
			t: 'exec',
			id,
			from: ctx.id,
			tabId: target.tabId,
			frames,
		};
		if (prepared) {
			msg.route = prepared.route;
			msg.key = prepared.key;
			msg.world = source.world ?? 'ISOLATED';
		}
		if (css) {
			msg.css = cssText;
			msg.cssKey = css.key;
			msg.remove = !!css.remove;
		}
		ctx.post(msg);
	});
}

function hasScheme(url: string): boolean {
	const len = url.length;
	if (len < 2) return false;
	const c0 = url.charCodeAt(0) | 32;
	if (c0 < 97 || c0 > 122) return false;
	for (let i = 1; i < len; i++) {
		const c = url.charCodeAt(i);
		if (c === 58) return true;
		const l = c | 32;
		if (
			(l >= 97 && l <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 43 ||
			c === 45 ||
			c === 46
		)
			continue;
		return false;
	}
	return false;
}

export function tabsApi(ctx: Context) {
	const m = ctx.method.bind(ctx);
	const v = { voidResult: true };
	const active = async () => {
		const tab = (await ctx.hub('tabs.active')) as { id: number } | null;
		if (!tab) throw new ApiError('No active tab.');
		return tab.id;
	};
	const resolve = (url: string) => {
		if (url.startsWith('chrome-extension://')) {
			if (url.length >= 52 && url.charCodeAt(51) === 47) {
				let valid = true;
				for (let i = 19; i < 51; i++) {
					const c = url.charCodeAt(i);
					if (c < 97 || c > 112) {
						valid = false;
						break;
					}
				}
				if (valid) {
					return `https://${url.slice(19, 51)}.invalid/${url.slice(52)}`;
				}
			}
			return url;
		}
		if (hasScheme(url)) return url;
		return new URL(url, ctx.url).href;
	};
	const legacy = (
		run: (tabId: number, details: Record<string, unknown>) => unknown,
	) =>
		m(async (a: unknown, b: unknown) => {
			const [tabId, details] =
				typeof a === 'number'
					? [a, (b ?? {}) as Record<string, unknown>]
					: [await active(), (a ?? {}) as Record<string, unknown>];
			return run(tabId, details);
		});
	const targetOf = (
		tabId: number,
		details: Record<string, unknown>,
	): Target => {
		const target: Target = { tabId, allFrames: !!details.allFrames };
		if (Number.isInteger(details.frameId))
			target.frameIds = [details.frameId as number];
		return target;
	};
	const sourceOf = (details: Record<string, unknown>) =>
		typeof details.code === 'string'
			? { code: details.code }
			: { files: [String(details.file ?? '')] };
	const api: Record<string, unknown> = {
		TAB_ID_NONE: -1,
		TAB_INDEX_NONE: -1,
		MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND: 2,
		query: m((info: Record<string, unknown> | null = {}) =>
			ctx.hub('tabs.query', copy(info ?? {})),
		),
		get: m((tabId: number) => ctx.hub('tabs.get', tabId)),
		getCurrent: m(() => (ctx.place.tab ? ctx.place.tab : undefined)),
		create: m((props: Record<string, unknown> | null = {}) => {
			const p = props ?? {};
			return ctx.hub('tabs.create', {
				...copy(p),
				url: resolve(String(p.url ?? 'about:blank')),
			});
		}),
		update: m(async (a: unknown, b: unknown) => {
			const [tabId, props] =
				typeof a === 'number'
					? [a, (b ?? {}) as Record<string, unknown>]
					: [await active(), (a ?? {}) as Record<string, unknown>];
			const out = copy(props);
			if (typeof props.url === 'string') out.url = resolve(props.url);
			return ctx.hub('tabs.update', tabId, out);
		}),
		remove: m((ids: number | number[]) => ctx.hub('tabs.remove', ids), v),
		reload: m(
			async (a?: unknown) =>
				ctx.hub('tabs.reload', typeof a === 'number' ? a : await active()),
			v,
		),
		goBack: m(
			async (a?: unknown) =>
				ctx.hub('tabs.back', typeof a === 'number' ? a : await active()),
			v,
		),
		goForward: m(
			async (a?: unknown) =>
				ctx.hub('tabs.forward', typeof a === 'number' ? a : await active()),
			v,
		),
		sendMessage: m(
			(tabId: number, message: unknown, options: { frameId?: number } = {}) =>
				sendMessage(
					ctx,
					{ kind: 'tab', tabId, frameId: options?.frameId },
					message,
				),
		),
		connect: (
			tabId: number,
			info: { name?: string; frameId?: number } | null = {},
		) => {
			const opts = info ?? {};
			return connect(
				ctx,
				{ kind: 'tab', tabId, frameId: opts.frameId },
				String(opts.name ?? ''),
			);
		},
		executeScript: legacy(async (tabId, details) =>
			(await inject(ctx, targetOf(tabId, details), sourceOf(details))).map(
				(result) => result.result,
			),
		),
		insertCSS: legacy(async (tabId, details) => {
			await inject(ctx, targetOf(tabId, details), sourceOf(details), {
				key: natives.JSON.stringify(sourceOf(details)),
			});
		}),
		removeCSS: legacy(async (tabId, details) => {
			await inject(ctx, targetOf(tabId, details), sourceOf(details), {
				key: natives.JSON.stringify(sourceOf(details)),
				remove: true,
			});
		}),
		setZoom: m(() => undefined, v),
		getZoom: m(() => 1),
		getZoomSettings: m(() => ({
			mode: 'automatic',
			scope: 'per-origin',
			defaultZoomFactor: 1,
		})),
		detectLanguage: m(() => 'und'),
		captureVisibleTab: m(() => {
			throw new ApiError('captureVisibleTab is not supported by STomp.');
		}),
		discard: m((tabId?: number) =>
			tabId === undefined ? undefined : ctx.hub('tabs.get', tabId),
		),
		duplicate: m(async (tabId: number) => {
			const tab = (await ctx.hub('tabs.get', tabId)) as { url: string };
			return ctx.hub('tabs.create', { url: tab.url });
		}),
		highlight: m(async (info: { tabs: number | number[] }) => {
			const first = Array.isArray(info.tabs) ? info.tabs[0] : info.tabs;
			if (typeof first === 'number')
				await ctx.hub('tabs.update', first, { active: true });
			return ctx.hub('windows.get');
		}),
		move: m((ids: number | number[]) =>
			Array.isArray(ids)
				? natives.Promise.all(ids.map((id) => ctx.hub('tabs.get', id)))
				: ctx.hub('tabs.get', ids),
		),
	};
	for (let i = 0; i < TABS_EVENTS.length; i++) {
		const name = TABS_EVENTS[i];
		api[name] = ctx.event(`tabs.${name}`).api;
	}
	return api;
}

const TABS_EVENTS = [
	'onCreated',
	'onUpdated',
	'onActivated',
	'onRemoved',
	'onReplaced',
	'onMoved',
	'onHighlighted',
	'onAttached',
	'onDetached',
	'onZoomChange',
];
const WEB_NAV_EVENTS = [
	'onBeforeNavigate',
	'onCommitted',
	'onDOMContentLoaded',
	'onCompleted',
	'onErrorOccurred',
	'onCreatedNavigationTarget',
	'onReferenceFragmentUpdated',
	'onTabReplaced',
	'onHistoryStateUpdated',
];

function upperEnum(list: readonly string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < list.length; i++) {
		const name = list[i];
		out[name.toUpperCase()] = name;
	}
	return out;
}

/** webNavigation: the hub's events of the tabs' documents, and the frames it knows of them */
export function webNavigationApi(ctx: Context) {
	const m = ctx.method.bind(ctx);
	const api: Record<string, unknown> = {
		TransitionType: upperEnum([
			'link',
			'typed',
			'auto_bookmark',
			'auto_subframe',
			'manual_subframe',
			'generated',
			'start_page',
			'form_submit',
			'reload',
			'keyword',
			'keyword_generated',
		]),
		TransitionQualifier: upperEnum([
			'client_redirect',
			'server_redirect',
			'forward_back',
			'from_address_bar',
		]),
		getFrame: m(
			(details: { tabId?: number; frameId?: number; documentId?: string }) =>
				ctx.hub(
					'webNavigation.getFrame',
					details?.tabId,
					details?.frameId,
					details?.documentId,
				),
		),
		getAllFrames: m((details: { tabId: number }) =>
			ctx.hub('webNavigation.getAllFrames', details?.tabId),
		),
	};
	for (let i = 0; i < WEB_NAV_EVENTS.length; i++) {
		const name = WEB_NAV_EVENTS[i];
		api[name] = ctx.event(`webNavigation.${name}`).api;
	}
	return api;
}

export function windowsApi(ctx: Context) {
	const m = ctx.method.bind(ctx);
	const current = (info?: { populate?: boolean }) =>
		ctx.hub('windows.get', !!info?.populate);
	return {
		WINDOW_ID_NONE: -1,
		WINDOW_ID_CURRENT: -2,
		get: m((_id: number, info?: { populate?: boolean }) => current(info)),
		getCurrent: m((info?: { populate?: boolean }) => current(info)),
		getLastFocused: m((info?: { populate?: boolean }) => current(info)),
		getAll: m(async (info?: { populate?: boolean }) => [await current(info)]),
		create: m(async (data: { url?: string | string[] } | null = {}) => {
			const opts = data ?? {};
			for (const url of Array.isArray(opts.url)
				? opts.url
				: opts.url
					? [opts.url]
					: [])
				await ctx.hub('tabs.create', { url });
			return current({ populate: true });
		}),
		update: m(() => current()),
		remove: m(() => undefined, { voidResult: true }),
		onCreated: ctx.event('windows.onCreated').api,
		onRemoved: ctx.event('windows.onRemoved').api,
		onFocusChanged: ctx.event('windows.onFocusChanged').api,
		onBoundsChanged: ctx.event('windows.onBoundsChanged').api,
	};
}

export function scriptingApi(ctx: Context) {
	const m = ctx.method.bind(ctx);
	const v = { voidResult: true };
	return {
		ExecutionWorld: { ISOLATED: 'ISOLATED', MAIN: 'MAIN' },
		StyleOrigin: { AUTHOR: 'AUTHOR', USER: 'USER' },
		executeScript: m(
			async (injection: {
				target: Target;
				func?: Fn;
				function?: Fn;
				args?: unknown[];
				files?: string[];
				world?: string;
			}) => {
				const fn = injection.func ?? injection.function;
				if (!fn && !injection.files?.length)
					throw new ApiError(
						'Exactly one of func and files must be specified.',
					);
				const source = fn
					? {
							code: `$result((${String(fn)}).apply(this, ${injection.args ? natives.JSON.stringify(injection.args) : '[]'}));`,
							world: injection.world,
						}
					: { files: injection.files, world: injection.world };
				return inject(ctx, injection.target, source);
			},
		),
		insertCSS: m(
			async (injection: { target: Target; css?: string; files?: string[] }) => {
				const source =
					typeof injection.css === 'string'
						? { code: injection.css }
						: { files: injection.files ?? [] };
				await inject(ctx, injection.target, source, {
					key: natives.JSON.stringify(source),
				});
			},
			v,
		),
		removeCSS: m(
			async (injection: { target: Target; css?: string; files?: string[] }) => {
				const source =
					typeof injection.css === 'string'
						? { code: injection.css }
						: { files: injection.files ?? [] };
				await inject(ctx, injection.target, source, {
					key: natives.JSON.stringify(source),
					remove: true,
				});
			},
			v,
		),
		registerContentScripts: m(
			(scripts: unknown) =>
				ctx.worker('scripting', 'registerContentScripts', copy(scripts)),
			v,
		),
		getRegisteredContentScripts: m((filter?: unknown) =>
			ctx.worker(
				'scripting',
				'getRegisteredContentScripts',
				copy(filter ?? null),
			),
		),
		unregisterContentScripts: m(
			(filter?: unknown) =>
				ctx.worker(
					'scripting',
					'unregisterContentScripts',
					copy(filter ?? null),
				),
			v,
		),
		updateContentScripts: m(
			(scripts: unknown) =>
				ctx.worker('scripting', 'updateContentScripts', copy(scripts)),
			v,
		),
	};
}

// ---- the rest -------------------------------------------------------------

export function alarmsApi(ctx: Context) {
	const m = ctx.method.bind(ctx);
	const alarms = new Map<
		string,
		{
			name: string;
			scheduledTime: number;
			periodInMinutes?: number;
			timer: number;
		}
	>();
	const info = (alarm: {
		name: string;
		scheduledTime: number;
		periodInMinutes?: number;
	}) => {
		const out: {
			name: string;
			scheduledTime: number;
			periodInMinutes?: number;
		} = {
			name: alarm.name,
			scheduledTime: alarm.scheduledTime,
		};
		if (alarm.periodInMinutes) out.periodInMinutes = alarm.periodInMinutes;
		return out;
	};
	const clear = (name: string) => {
		const alarm = alarms.get(name);
		if (!alarm) return false;
		natives.clearTimeout(alarm.timer);
		alarms.delete(name);
		return true;
	};
	const timeoutDelay = (ms: number) =>
		Math.min(0x7fffffff, Math.max(0, Number.isFinite(ms) ? ms : 0));
	const schedule = (name: string, when: number, periodInMinutes?: number) => {
		clear(name);
		const safeWhen = Number.isFinite(when) ? when : Date.now();
		const safePeriod =
			typeof periodInMinutes === 'number' &&
			Number.isFinite(periodInMinutes) &&
			periodInMinutes > 0
				? periodInMinutes
				: undefined;
		const fire = () => {
			const alarm = alarms.get(name);
			if (!alarm) return;
			ctx.event('alarms.onAlarm').dispatch([info(alarm)]);
			if (alarms.get(name) !== alarm) return;
			if (alarm.periodInMinutes) {
				const periodMs = alarm.periodInMinutes * 60_000;
				alarm.scheduledTime = Date.now() + periodMs;
				alarm.timer = natives.setTimeout(
					fire,
					timeoutDelay(periodMs),
				) as unknown as number;
			} else alarms.delete(name);
		};
		alarms.set(name, {
			name,
			scheduledTime: safeWhen,
			periodInMinutes: safePeriod,
			timer: natives.setTimeout(
				fire,
				timeoutDelay(safeWhen - Date.now()),
			) as unknown as number,
		});
	};
	return {
		create: m(
			(a?: unknown, b?: unknown) => {
				const [name, options] =
					typeof a === 'string'
						? [a, (b ?? {}) as Record<string, number>]
						: ['', (a ?? {}) as Record<string, number>];
				const rawPeriod = options.periodInMinutes;
				const periodInMinutes =
					typeof rawPeriod === 'number' &&
					Number.isFinite(rawPeriod) &&
					rawPeriod > 0
						? rawPeriod
						: undefined;
				const optWhen = options.when;
				const optDelay = options.delayInMinutes;
				const rawWhen =
					optWhen !== undefined
						? Number(optWhen)
						: Date.now() +
							(Number.isFinite(optDelay) ? optDelay : (periodInMinutes ?? 0)) *
								60_000;
				const when = Number.isFinite(rawWhen) ? rawWhen : Date.now();
				schedule(name, when, periodInMinutes);
			},
			{ voidResult: true },
		),
		get: m((name = '') => {
			const alarm = alarms.get(String(name));
			return alarm ? info(alarm) : undefined;
		}),
		getAll: m(() => {
			const out: ReturnType<typeof info>[] = [];
			for (const alarm of alarms.values()) out.push(info(alarm));
			return out;
		}),
		clear: m((name = '') => clear(String(name))),
		clearAll: m(() => {
			for (const name of alarms.keys()) clear(name);
			return true;
		}),
		onAlarm: ctx.event('alarms.onAlarm').api,
	};
}

const WEB_REQUEST_EVENTS = [
	'onBeforeRequest',
	'onBeforeSendHeaders',
	'onSendHeaders',
	'onHeadersReceived',
	'onAuthRequired',
	'onResponseStarted',
	'onBeforeRedirect',
	'onCompleted',
	'onErrorOccurred',
	'onActionIgnored',
];

/** an enum of Chrome's API schema: its values, keyed in upper snake case */
const enumOf = (...values: string[]) => {
	const out: Record<string, string> = {};
	for (let vi = 0; vi < values.length; vi++) {
		const value = values[vi];
		let key = '';
		let from = 0;
		for (let i = 1; i < value.length; i++) {
			const prev = value.charCodeAt(i - 1);
			const curr = value.charCodeAt(i);
			if (prev >= 97 && prev <= 122 && curr >= 65 && curr <= 90) {
				key += `${value.slice(from, i)}_`;
				from = i;
			}
		}
		out[(from === 0 ? value : `${key}${value.slice(from)}`).toUpperCase()] =
			value;
	}
	return out;
};

/** webRequest's enums, as Chrome's schema has them (Privacy Badger and Violentmonkey read them at startup) */
const WEB_REQUEST_ENUMS = {
	OnBeforeRequestOptions: enumOf('blocking', 'requestBody', 'extraHeaders'),
	OnBeforeSendHeadersOptions: enumOf(
		'requestHeaders',
		'blocking',
		'extraHeaders',
	),
	OnSendHeadersOptions: enumOf('requestHeaders', 'extraHeaders'),
	OnHeadersReceivedOptions: enumOf(
		'blocking',
		'responseHeaders',
		'extraHeaders',
	),
	OnAuthRequiredOptions: enumOf(
		'responseHeaders',
		'blocking',
		'asyncBlocking',
		'extraHeaders',
	),
	OnResponseStartedOptions: enumOf('responseHeaders', 'extraHeaders'),
	OnBeforeRedirectOptions: enumOf('responseHeaders', 'extraHeaders'),
	OnCompletedOptions: enumOf('responseHeaders', 'extraHeaders'),
	OnErrorOccurredOptions: enumOf('extraHeaders'),
	IgnoredActionType: enumOf(
		'redirect',
		'request_headers',
		'response_headers',
		'auth_credentials',
	),
};

/** declarativeContent: its rules are kept, and the action stays shown (no page state is judged) */
export function declarativeContentApi(ctx: Context) {
	const rule = (type: string) =>
		function (
			this: Record<string, unknown>,
			options?: Record<string, unknown>,
		) {
			Object.assign(this, options ?? {}, { instanceType: type });
		};
	// the rules live in the hub, which judges them on each page and keeps
	// them (Chrome keeps them across restarts)
	const event = ctx.event('declarativeContent.onPageChanged').api;
	const answer = (cb: unknown, value: unknown) => {
		if (typeof cb === 'function') (cb as (value: unknown) => void)(value);
	};
	const call = (op: string, given: unknown, cb: unknown) => {
		ctx
			.hub('content.rules', op, given)
			.then((value) => answer(cb, value))
			.catch((error: unknown) => ctx.listenerError(error));
	};
	return {
		onPageChanged: {
			...event,
			addRules: (rules: unknown, cb?: unknown) =>
				call('add', contentRulesOut(rules), cb),
			removeRules: (ids?: unknown, cb?: unknown) =>
				typeof ids === 'function'
					? call('remove', null, ids)
					: call('remove', ids ?? null, cb),
			getRules: (ids?: unknown, cb?: unknown) =>
				typeof ids === 'function'
					? call('get', null, ids)
					: call('get', ids ?? null, cb),
		},
		PageStateMatcher: rule('declarativeContent.PageStateMatcher'),
		ShowAction: rule('declarativeContent.ShowAction'),
		ShowPageAction: rule('declarativeContent.ShowPageAction'),
		SetIcon: rule('declarativeContent.SetIcon'),
		RequestContentScript: rule('declarativeContent.RequestContentScript'),
	};
}

/** webRequest: the listeners go to the worker, which asks this context as requests pass */
export function webRequestApi(ctx: Context) {
	let pending = 0;
	const push = () => {
		if (pending) return;
		pending = natives.setTimeout(() => {
			pending = 0;
			const listeners: unknown[] = [];
			for (const name of WEB_REQUEST_EVENTS) {
				const event = ctx.events.get(`webRequest.${name}`);
				for (const listener of event?.listeners ?? []) {
					const [filter, extra] = (listener.options ?? []) as [
						{ urls?: string[]; types?: string[]; tabId?: number } | undefined,
						string[] | undefined,
					];
					const entry: Record<string, unknown> = {
						extensionId: ctx.ext.id,
						event: name,
						urls: filter?.urls ?? [],
					};
					if (filter?.types) entry.types = filter.types;
					if (typeof filter?.tabId === 'number') entry.tabId = filter.tabId;
					entry.blocking = !!extra?.includes('blocking');
					entry.extra = extra ?? [];
					listeners.push(entry);
				}
			}
			ctx
				.worker('webRequest', 'register', listeners)
				.catch((error) =>
					console.warn('STomp: webRequest listeners not registered:', error),
				);
		}, 0) as unknown as number;
	};
	const api: Record<string, unknown> = {
		MAX_HANDLER_BEHAVIOR_CHANGED_CALLS_PER_10_MINUTES: 20,
		...WEB_REQUEST_ENUMS,
		ResourceType: upperEnum([
			'main_frame',
			'sub_frame',
			'stylesheet',
			'script',
			'image',
			'font',
			'object',
			'xmlhttprequest',
			'ping',
			'csp_report',
			'media',
			'websocket',
			'webbundle',
			'webtransport',
			'other',
		]),
		handlerBehaviorChanged: ctx.method(() => undefined, { voidResult: true }),
	};
	for (const name of WEB_REQUEST_EVENTS) {
		const event = ctx.event(`webRequest.${name}`);
		const add = event.api.addListener as Fn;
		const remove = event.api.removeListener as Fn;
		api[name] = {
			...event.api,
			addListener: (fn: unknown, filter?: unknown, extra?: unknown) => {
				if (!filter || !Array.isArray((filter as { urls?: unknown }).urls))
					throw new natives.TypeError(
						`Error in invocation of webRequest.${name}.addListener: filter.urls is required.`,
					);
				add(fn, filter, extra);
				push();
			},
			removeListener: (fn: unknown) => {
				remove(fn);
				push();
			},
		};
	}
	// the worker asks: the listeners this context registered, by tab
	ctx.on('wr', async (message) => {
		if (message.context !== ctx.id) return;
		const details = message.details as Record<string, unknown>;
		const client = String(message.client ?? '');
		if (client) {
			const place = (await ctx
				.hub('tabs.ofClient', client)
				.catch(() => null)) as { tabId: number; frameId: number } | null;
			if (place) {
				details.tabId = place.tabId;
				details.frameId = place.frameId;
			}
		}
		const event = ctx.events.get(`webRequest.${String(message.event)}`);
		const verdicts: Record<string, unknown>[] = [];
		const rawListeners = event?.listeners;
		if (!rawListeners || rawListeners.length === 0) {
			return { verdicts };
		}
		const listeners =
			rawListeners.length === 1 ? rawListeners : rawListeners.slice();
		for (let i = 0; i < listeners.length; i++) {
			const listener = listeners[i];
			const [filter] = (listener.options ?? []) as [
				{ tabId?: number; urls?: string[] }?,
			];
			if (typeof filter?.tabId === 'number' && filter.tabId !== details.tabId)
				continue;
			if (!matchesAny(filter?.urls, String(details.url))) continue;
			try {
				const result = listener.fn(copy(details));
				if (result && typeof result === 'object')
					verdicts.push(result as Record<string, unknown>);
			} catch (error) {
				ctx.listenerError(error);
			}
		}
		if (!message.blocking) return;
		const verdict: Record<string, unknown> = {};
		for (const result of verdicts) {
			if (result.cancel) verdict.cancel = true;
			if (typeof result.redirectUrl === 'string' && !verdict.redirectUrl)
				verdict.redirectUrl = result.redirectUrl;
			if (Array.isArray(result.requestHeaders))
				verdict.requestHeaders = copy(result.requestHeaders);
			if (Array.isArray(result.responseHeaders))
				verdict.responseHeaders = copy(result.responseHeaders);
		}
		ctx.post({ t: 'wr-reply', id: message.id, verdict });
	});
	return api;
}

export function declarativeNetRequestApi(ctx: Context) {
	const m = ctx.method.bind(ctx);
	const v = { voidResult: true };
	const call = (name: string) => (options?: unknown) =>
		options === undefined
			? ctx.worker('dnr', name)
			: ctx.worker('dnr', name, copy(options));
	return {
		MAX_NUMBER_OF_RULES: 330_000,
		GUARANTEED_MINIMUM_STATIC_RULES: 30_000,
		MAX_NUMBER_OF_DYNAMIC_RULES: 30_000,
		MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES: 5000,
		MAX_NUMBER_OF_SESSION_RULES: 5000,
		MAX_NUMBER_OF_UNSAFE_SESSION_RULES: 5000,
		MAX_NUMBER_OF_REGEX_RULES: 1000,
		MAX_NUMBER_OF_STATIC_RULESETS: 100,
		MAX_NUMBER_OF_ENABLED_STATIC_RULESETS: 50,
		MAX_GETMATCHEDRULES_CALLS_PER_INTERVAL: 20,
		GETMATCHEDRULES_QUOTA_INTERVAL: 10,
		DYNAMIC_RULESET_ID: '_dynamic',
		SESSION_RULESET_ID: '_session',
		RuleActionType: {
			BLOCK: 'block',
			REDIRECT: 'redirect',
			ALLOW: 'allow',
			UPGRADE_SCHEME: 'upgradeScheme',
			MODIFY_HEADERS: 'modifyHeaders',
			ALLOW_ALL_REQUESTS: 'allowAllRequests',
		},
		ResourceType: upperEnum([
			'main_frame',
			'sub_frame',
			'stylesheet',
			'script',
			'image',
			'font',
			'object',
			'xmlhttprequest',
			'ping',
			'csp_report',
			'media',
			'websocket',
			'webtransport',
			'webbundle',
			'other',
		]),
		DomainType: { FIRST_PARTY: 'firstParty', THIRD_PARTY: 'thirdParty' },
		HeaderOperation: { APPEND: 'append', SET: 'set', REMOVE: 'remove' },
		RequestMethod: upperEnum([
			'connect',
			'delete',
			'get',
			'head',
			'options',
			'patch',
			'post',
			'put',
			'other',
		]),
		updateDynamicRules: m(call('updateDynamicRules'), v),
		getDynamicRules: m(call('getDynamicRules')),
		updateSessionRules: m(call('updateSessionRules'), v),
		getSessionRules: m(call('getSessionRules')),
		updateEnabledRulesets: m(call('updateEnabledRulesets'), v),
		getEnabledRulesets: m(call('getEnabledRulesets')),
		getAvailableStaticRuleCount: m(call('getAvailableStaticRuleCount')),
		updateStaticRules: m(call('updateStaticRules'), v),
		getDisabledRuleIds: m(call('getDisabledRuleIds')),
		isRegexSupported: m(call('isRegexSupported')),
		getMatchedRules: m(call('getMatchedRules')),
		testMatchOutcome: m(call('testMatchOutcome')),
		setExtensionActionOptions: m(call('setExtensionActionOptions'), v),
		onRuleMatchedDebug: ctx.event('declarativeNetRequest.onRuleMatchedDebug')
			.api,
	};
}

function workerNamespace(
	ctx: Context,
	area: string,
	calls: string[],
	events: string[],
	voids: string[] = [],
) {
	const api: Record<string, unknown> = {};
	for (const name of calls)
		api[name] = ctx.method(
			(...args: unknown[]) => ctx.worker(area, name, ...copy(args)),
			{
				voidResult: voids.includes(name),
			},
		);
	for (const name of events) api[name] = ctx.event(`${area}.${name}`).api;
	return api;
}

export function cookiesApi(ctx: Context) {
	return {
		SameSiteStatus: {
			NO_RESTRICTION: 'no_restriction',
			LAX: 'lax',
			STRICT: 'strict',
			UNSPECIFIED: 'unspecified',
		},
		OnChangedCause: {
			EVICTED: 'evicted',
			EXPIRED: 'expired',
			EXPLICIT: 'explicit',
			EXPIRED_OVERWRITE: 'expired_overwrite',
			OVERWRITE: 'overwrite',
		},
		...workerNamespace(
			ctx,
			'cookies',
			['get', 'getAll', 'set', 'remove', 'getAllCookieStores'],
			['onChanged'],
		),
	};
}

export function permissionsApi(ctx: Context) {
	const api = workerNamespace(
		ctx,
		'permissions',
		['contains', 'getAll', 'request', 'remove'],
		['onAdded', 'onRemoved'],
	);
	return {
		...api,
		addHostAccessRequest: ctx.method(() => undefined, { voidResult: true }),
		removeHostAccessRequest: ctx.method(() => undefined, { voidResult: true }),
	};
}

export function managementApi(ctx: Context) {
	return workerNamespace(
		ctx,
		'management',
		['getSelf', 'get', 'getAll', 'setEnabled', 'uninstallSelf'],
		['onInstalled', 'onUninstalled', 'onEnabled', 'onDisabled'],
		['setEnabled', 'uninstallSelf'],
	);
}

const CONTEXT_TYPE: Readonly<Record<string, string>> = Object.freeze({
	ALL: 'all',
	PAGE: 'page',
	FRAME: 'frame',
	SELECTION: 'selection',
	LINK: 'link',
	EDITABLE: 'editable',
	IMAGE: 'image',
	VIDEO: 'video',
	AUDIO: 'audio',
	LAUNCHER: 'launcher',
	BROWSER_ACTION: 'browser_action',
	PAGE_ACTION: 'page_action',
	ACTION: 'action',
});

export function contextMenusApi(ctx: Context) {
	let next = 1;
	const m = ctx.method.bind(ctx);
	return {
		ACTION_MENU_TOP_LEVEL_LIMIT: 6,
		ContextType: CONTEXT_TYPE,
		create: (
			properties: Record<string, unknown> | null = {},
			callback?: () => void,
		) => {
			const props = properties ?? {};
			const id = String(props.id ?? `menu-${next++}`);
			const finish = () => {
				if (typeof callback === 'function') callback();
			};
			ctx
				.hub('menus.set', id, copy({ ...props, onclick: undefined, id }))
				.then(finish, finish);
			return id;
		},
		update: m(
			(id: unknown, properties: unknown) =>
				ctx.hub('menus.set', String(id), copy(properties)),
			{
				voidResult: true,
			},
		),
		remove: m((id: unknown) => ctx.hub('menus.remove', String(id)), {
			voidResult: true,
		}),
		removeAll: m(() => ctx.hub('menus.remove', null), { voidResult: true }),
		onClicked: ctx.event('contextMenus.onClicked').api,
	};
}

export function notificationsApi(ctx: Context) {
	const m = ctx.method.bind(ctx);
	return {
		TemplateType: {
			BASIC: 'basic',
			IMAGE: 'image',
			LIST: 'list',
			PROGRESS: 'progress',
		},
		PermissionLevel: { GRANTED: 'granted', DENIED: 'denied' },
		create: m((a?: unknown, b?: unknown) => {
			const [id, options] =
				typeof a === 'string'
					? [a || natives.randomUUID(), b ?? {}]
					: [natives.randomUUID(), a ?? {}];
			return ctx.hub('notify', id, copy(options)).then(() => id);
		}),
		update: m((id: string, options: unknown) =>
			ctx.hub('notify', id, copy(options), true),
		),
		clear: m((id: string) => ctx.hub('notify.clear', id)),
		getAll: m(() => ctx.hub('notify.all')),
		getPermissionLevel: m(() => 'granted'),
		onClicked: ctx.event('notifications.onClicked').api,
		onClosed: ctx.event('notifications.onClosed').api,
		onButtonClicked: ctx.event('notifications.onButtonClicked').api,
		onPermissionLevelChanged: ctx.event(
			'notifications.onPermissionLevelChanged',
		).api,
	};
}

const OFFSCREEN_REASON: Readonly<Record<string, string>> = Object.freeze({
	TESTING: 'TESTING',
	AUDIO_PLAYBACK: 'AUDIO_PLAYBACK',
	IFRAME_SCRIPTING: 'IFRAME_SCRIPTING',
	DOM_SCRAPING: 'DOM_SCRAPING',
	BLOBS: 'BLOBS',
	DOM_PARSER: 'DOM_PARSER',
	USER_MEDIA: 'USER_MEDIA',
	DISPLAY_MEDIA: 'DISPLAY_MEDIA',
	WEB_RTC: 'WEB_RTC',
	CLIPBOARD: 'CLIPBOARD',
	LOCAL_STORAGE: 'LOCAL_STORAGE',
	WORKERS: 'WORKERS',
	BATTERY_STATUS: 'BATTERY_STATUS',
	MATCH_MEDIA: 'MATCH_MEDIA',
	GEOLOCATION: 'GEOLOCATION',
});

export function offscreenApi(ctx: Context) {
	const m = ctx.method.bind(ctx);
	return {
		Reason: OFFSCREEN_REASON,
		createDocument: m(
			(parameters: { url: string }) =>
				ctx.hub('offscreen.create', ownPath(String(parameters?.url ?? ''))),
			{ voidResult: true },
		),
		closeDocument: m(() => ctx.hub('offscreen.close'), { voidResult: true }),
		hasDocument: m(() => ctx.hub('offscreen.has')),
	};
}

export function commandsApi(ctx: Context) {
	const commands = (ctx.ext.manifest.commands ?? {}) as Record<
		string,
		{ description?: string; suggested_key?: Record<string, string> }
	>;
	const shortcuts = ctx.ext.shortcuts ?? {};
	return {
		// (the shortcuts the user set on the extensions page, as the worker keeps them)
		getAll: ctx.method(() =>
			ctx.worker('commands', 'getAll').catch(() => {
				const out: { name: string; description: string; shortcut: string }[] =
					[];
				for (const name in commands) {
					if (Object.prototype.hasOwnProperty.call(commands, name)) {
						out.push({
							name,
							description: commands[name].description ?? '',
							shortcut: shortcuts[name] ?? '',
						});
					}
				}
				return out;
			}),
		),
		onCommand: ctx.event('commands.onCommand').api,
	};
}

export function idleApi(ctx: Context) {
	return {
		IdleState: { ACTIVE: 'active', IDLE: 'idle', LOCKED: 'locked' },
		queryState: ctx.method(() => 'active'),
		setDetectionInterval: () => {},
		getAutoLockDelay: ctx.method(() => 0),
		onStateChanged: ctx.event('idle.onStateChanged').api,
	};
}

function isNotNamespace(name: string): boolean {
	switch (name) {
		case 'activeTab':
		case 'background':
		case 'clipboardRead':
		case 'clipboardWrite':
		case 'declarativeNetRequestFeedback':
		case 'declarativeNetRequestWithHostAccess':
		case 'geolocation':
		case 'unlimitedStorage':
		case 'webRequestBlocking':
		case 'webRequestAuthProvider':
			return true;
		default:
			return false;
	}
}

/** the chrome object of a context */
export function buildChrome(ctx: Context): Record<string, unknown> {
	const manifest = ctx.ext.manifest;
	const chrome: Record<string, unknown> = {
		runtime: runtimeApi(ctx),
		storage: storageApi(ctx),
		i18n: i18nApi(ctx),
		extension: extensionApi(ctx),
		dom: {
			openOrClosedShadowRoot: (element: Element) =>
				(element as Element & { openOrClosedShadowRoot?: ShadowRoot })
					?.shadowRoot ?? null,
		},
	};
	if (ctx.kind === 'content') {
		// Chrome's namespaces are made on first read. Once the extension is
		// disabled, removed or reloaded under the script, one it never read
		// reads undefined, and one it read stays, its calls throwing
		// "Extension context invalidated." (Context.method)
		for (const key of natives.ownKeys(chrome)) {
			const value = chrome[key as string];
			let read = false;
			natives.defineProperty(chrome, key, {
				enumerable: true,
				configurable: true,
				get: () => {
					if (ctx.invalidated && !read) return undefined;
					read = true;
					return value;
				},
			});
		}
		return chrome;
	}
	const mv3 = Number(manifest.manifest_version) >= 3;
	const granted = new Set(ctx.ext.permissions);
	Object.assign(chrome, {
		tabs: tabsApi(ctx),
		windows: windowsApi(ctx),
		alarms: alarmsApi(ctx),
		permissions: permissionsApi(ctx),
		contextMenus: contextMenusApi(ctx),
		notifications: notificationsApi(ctx),
		commands: commandsApi(ctx),
		idle: idleApi(ctx),
		management: managementApi(ctx),
		webRequest: webRequestApi(ctx),
		cookies: cookiesApi(ctx),
		declarativeNetRequest: declarativeNetRequestApi(ctx),
	});
	if (granted.has('declarativeContent'))
		chrome.declarativeContent = declarativeContentApi(ctx);
	if (granted.has('webNavigation'))
		chrome.webNavigation = webNavigationApi(ctx);
	if (granted.has('userScripts'))
		chrome.userScripts = workerNamespace(
			ctx,
			'userScripts',
			[
				'register',
				'update',
				'unregister',
				'getScripts',
				'configureWorld',
				'getWorldConfigurations',
				'resetWorldConfiguration',
			],
			[],
			[
				'register',
				'update',
				'unregister',
				'configureWorld',
				'resetWorldConfiguration',
			],
		);
	if (granted.has('userScripts'))
		// a user script run once in a tab's frames, in the USER_SCRIPT world
		(chrome.userScripts as Record<string, unknown>).execute = ctx.method(
			async (injection: {
				js?: { code?: string; file?: string }[];
				target: Target;
			}) => {
				const js = injection?.js ?? [];
				const jsLen = js.length;
				if (!jsLen) throw new ApiError('At least one js source is required.');
				let source: { files: string[] } | { code: string } | null = null;
				if (typeof js[0].file === 'string') {
					const files: string[] = new Array(jsLen);
					files[0] = js[0].file;
					let allFiles = true;
					for (let i = 1; i < jsLen; i++) {
						const f = js[i].file;
						if (typeof f !== 'string') {
							allFiles = false;
							break;
						}
						files[i] = f;
					}
					if (allFiles) source = { files };
				} else if (typeof js[0].code === 'string') {
					let code = js[0].code;
					let allCode = true;
					for (let i = 1; i < jsLen; i++) {
						const c = js[i].code;
						if (typeof c !== 'string') {
							allCode = false;
							break;
						}
						code += '\n;\n' + c;
					}
					if (allCode) source = { code };
				}
				if (!source)
					throw new ApiError(
						'STomp runs a userScripts.execute whose sources are all code or all files.',
					);
				return inject(ctx, injection.target, {
					...source,
					world: 'USER_SCRIPT',
				});
			},
		);
	if (mv3)
		Object.assign(chrome, {
			action: actionApi(ctx, 'action'),
			scripting: scriptingApi(ctx),
			offscreen: offscreenApi(ctx),
		});
	else {
		chrome.browserAction = actionApi(ctx, 'browserAction');
		if (manifest.page_action) chrome.pageAction = actionApi(ctx, 'pageAction');
		if (granted.has('scripting')) chrome.scripting = scriptingApi(ctx);
	}
	if (granted.has('contextMenus')) chrome.menus = chrome.contextMenus;
	for (const permission of granted) {
		const dot = permission.indexOf('.');
		const name = dot === -1 ? permission : permission.slice(0, dot);
		let isIdent = name.length >= 2;
		if (isIdent) {
			const c0 = name.charCodeAt(0);
			if (c0 < 97 || c0 > 122) {
				isIdent = false;
			} else {
				for (let i = 1; i < name.length; i++) {
					const c = name.charCodeAt(i);
					if ((c < 97 || c > 122) && (c < 65 || c > 90)) {
						isIdent = false;
						break;
					}
				}
			}
		}
		if (isIdent && !(name in chrome) && !isNotNamespace(name))
			chrome[name] = stubNamespace(ctx, name);
	}
	return chrome;
}
