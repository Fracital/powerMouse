// Lazy origin-scoped Web Platform API installer for Worker-DOM realms.
// Installs storage, worker, messaging, WebAudio, and WebRTC globals via
// memoized Object.defineProperty getters so boot allocates zero instances
// until a page actually reads an API.

import type { VirtualCookieJar } from '../realm/environment';
import {
	createVirtualMessageChannel,
	SharedWorkerRegistry,
	VirtualCache,
	VirtualCacheStorage,
	VirtualCookieStore,
	VirtualIDBFactory,
	VirtualIDBKeyRange,
	VirtualLockManager,
	VirtualMessagePort,
	VirtualNavigation,
	VirtualPermissions,
	VirtualSharedWorker,
	VirtualWorker,
	type CacheOriginRegistry,
	type IDBOriginRegistry,
	type LockOriginRegistry,
	type VirtualPermissionState,
	type VirtualSharedWorkerOptions,
	type VirtualWorkerOptions,
} from '../realm/mdnIndexedDbAndWorkers';
import {
	VirtualAnalyserNode,
	VirtualAudioBuffer,
	VirtualAudioContext,
	VirtualBiquadFilterNode,
	VirtualGainNode,
	VirtualMediaStream,
	VirtualMediaStreamTrack,
	VirtualOfflineAudioContext,
	VirtualOscillatorNode,
	VirtualRTCDataChannel,
	VirtualRTCIceCandidate,
	VirtualRTCPeerConnection,
	VirtualRTCSessionDescription,
	VirtualRTCSignalingContext,
	type VirtualAudioContextOptions,
	type VirtualRTCConfiguration,
} from '../realm/mdnWebAudioRtc';
import { fastCanonicalOrigin } from '../urlShape';
import { markNative, markNativePrototype } from './nativeSpoof';

export interface WorkerPlatformApisOptions {
	url: string;
	getUrl?: () => string;
	onUrlChange?: (url: string, options?: { replace?: boolean }) => void;
	origin: string;
	fetchFn?: typeof fetch;
	idbRegistry?: IDBOriginRegistry;
	cacheRegistry?: CacheOriginRegistry;
	lockRegistry?: LockOriginRegistry;
	sharedWorkerRegistry?: SharedWorkerRegistry;
	cookieJar?: VirtualCookieJar;
	signalingContext?: VirtualRTCSignalingContext;
	initialPermissions?: Record<string, VirtualPermissionState>;
	scriptLoader?: (url: string) => string | Promise<string>;
	syncScriptLoader?: (url: string) => string;
	resolveBlobUrl?: (url: string) => Blob | undefined;
	getNavigatorSnapshot?: () => Record<string, unknown>;
}

export interface WorkerPlatformApisHandle {
	dispose(): void;
}

export class VirtualMessageChannel {
	readonly port1: VirtualMessagePort;
	readonly port2: VirtualMessagePort;

	constructor() {
		const { port1, port2 } = createVirtualMessageChannel();
		this.port1 = port1;
		this.port2 = port2;
	}
}
Object.defineProperty(VirtualMessageChannel.prototype, Symbol.toStringTag, {
	value: 'MessageChannel',
	configurable: true,
});

interface InstalledProperty {
	obj: Record<string, unknown>;
	key: string;
	previous: PropertyDescriptor | undefined;
}

function hasUrlScheme(s: string): boolean {
	const len = s.length;
	if (len < 2) return false;
	const c0 = s.charCodeAt(0) | 32;
	if (c0 < 97 || c0 > 122) return false;
	for (let i = 1; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c === 58) return true;
		const low = c | 32;
		if (
			(low >= 97 && low <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 43 ||
			c === 45 ||
			c === 46
		) {
			continue;
		}
		return false;
	}
	return false;
}

function resolveSafeUrlAndOrigin(
	rawUrl: string,
	rawOrigin: string,
): { url: string; origin: string } {
	const trimmedUrl = String(rawUrl || '').trim();
	const trimmedOrigin = String(rawOrigin || '').trim();

	let parsedUrl: URL | null = null;
	if (trimmedUrl) {
		if (hasUrlScheme(trimmedUrl)) {
			try {
				parsedUrl = new URL(trimmedUrl);
			} catch {
				if (trimmedOrigin) {
					try {
						parsedUrl = new URL(trimmedUrl, trimmedOrigin);
					} catch {
						parsedUrl = null;
					}
				}
			}
		} else if (trimmedOrigin) {
			try {
				parsedUrl = new URL(trimmedUrl, trimmedOrigin);
			} catch {
				parsedUrl = null;
			}
		}
	}
	if (!parsedUrl && trimmedOrigin) {
		try {
			parsedUrl = new URL(trimmedOrigin);
		} catch {
			parsedUrl = null;
		}
	}

	const url = parsedUrl ? parsedUrl.href : 'https://example.invalid/';
	let origin = trimmedOrigin;
	if (!origin) {
		origin = parsedUrl ? parsedUrl.origin : 'https://example.invalid';
	} else {
		const fast = fastCanonicalOrigin(origin);
		if (fast !== null) {
			origin = fast;
		} else if (origin !== 'null' && origin.indexOf(':') !== -1) {
			try {
				origin = new URL(origin).origin;
			} catch {
				// Keep non-URL origin tokens verbatim.
			}
		}
	}
	return { url, origin };
}

function defineLazyProperty(
	obj: Record<string, unknown>,
	key: string,
	factory: () => unknown,
	installed: InstalledProperty[],
): void {
	const previous = Object.getOwnPropertyDescriptor(obj, key);
	let initialized = false;
	let memoized: unknown;

	const get = markNative(
		function lazyGet(): unknown {
			if (!initialized) {
				memoized = factory();
				initialized = true;
			}
			try {
				Object.defineProperty(obj, key, {
					value: memoized,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			} catch {
				// Keep accessor if redefining fails on a proxy or exotic object.
			}
			return memoized;
		},
		`get ${key}`,
		0,
	);

	const set = markNative(
		function lazySet(next: unknown): void {
			memoized = next;
			initialized = true;
			try {
				Object.defineProperty(obj, key, {
					value: next,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			} catch {
				// Keep accessor if redefining fails on a proxy or exotic object.
			}
		},
		`set ${key}`,
		1,
	);

	try {
		Object.defineProperty(obj, key, {
			configurable: true,
			enumerable: true,
			get,
			set,
		});
		installed.push({ obj, key, previous });
	} catch {
		// Skip non-configurable properties on the target object.
	}
}

const MAX_PREFETCHED_IMPORT_SCRIPTS = 16;
const MAX_NATIVE_MODULE_WORKER_GRAPH = 64;
const DYN_IMPORT_HELPER_NAME = '__stomp_vdom_dyn_import__';
const DYN_IMPORT_HELPER_EXPR = `self.${DYN_IMPORT_HELPER_NAME}`;

function isRegexPrefixKeyword(keyword: string): boolean {
	switch (keyword.length) {
		case 2:
			return keyword === 'in' || keyword === 'of' || keyword === 'do';
		case 3:
			return keyword === 'new';
		case 4:
			return keyword === 'case' || keyword === 'void' || keyword === 'else';
		case 5:
			return keyword === 'throw' || keyword === 'await' || keyword === 'yield';
		case 6:
			return (
				keyword === 'return' ||
				keyword === 'delete' ||
				keyword === 'typeof' ||
				keyword === 'export'
			);
		case 7:
			return keyword === 'default';
		case 10:
			return keyword === 'instanceof';
		default:
			return false;
	}
}

function isMethodPrefixKeyword(token: string): boolean {
	return (
		token === 'static' ||
		token === 'async' ||
		token === 'get' ||
		token === 'set'
	);
}

function isJsIdentStart(code: number): boolean {
	return (
		code === 36 || // $
		code === 95 || // _
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		code >= 0x80
	);
}

function isJsIdentPart(code: number): boolean {
	return isJsIdentStart(code) || (code >= 48 && code <= 57);
}

function isJsWhitespace(code: number): boolean {
	return (
		code === 32 ||
		code === 9 ||
		code === 10 ||
		code === 13 ||
		code === 12 ||
		code === 11 ||
		code === 0xa0 ||
		code === 0xfeff
	);
}

function skipJsWsAndComments(source: string, pos: number): number {
	const len = source.length;
	let i = pos;
	while (i < len) {
		const code = source.charCodeAt(i);
		if (isJsWhitespace(code)) {
			i++;
			continue;
		}
		if (code === 47 && i + 1 < len) {
			const next = source.charCodeAt(i + 1);
			if (next === 47) {
				i += 2;
				while (
					i < len &&
					source.charCodeAt(i) !== 10 &&
					source.charCodeAt(i) !== 13
				) {
					i++;
				}
				continue;
			}
			if (next === 42) {
				i += 2;
				while (
					i + 1 < len &&
					!(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)
				) {
					i++;
				}
				i = i + 1 < len ? i + 2 : len;
				continue;
			}
		}
		break;
	}
	return i;
}

const hexNib = (code: number): number => {
	if (code >= 48 && code <= 57) return code - 48;
	const lower = code | 32;
	if (lower >= 97 && lower <= 102) return lower - 87;
	return -1;
};

function readJsStringLiteral(
	source: string,
	start: number,
): { end: number; value: string; quote: string } | null {
	if (start >= source.length) return null;
	const quote = source[start];
	if (quote !== "'" && quote !== '"') return null;
	const quoteCode = quote.charCodeAt(0);
	let value = '';
	let chunkStart = start + 1;
	let i = chunkStart;
	while (i < source.length) {
		const code = source.charCodeAt(i);
		if (code === 92 && i + 1 < source.length) {
			if (i > chunkStart) value += source.slice(chunkStart, i);
			const esc = source[i + 1]!;
			if (esc === 'n') {
				value += '\n';
				i += 2;
			} else if (esc === 'r') {
				value += '\r';
				i += 2;
			} else if (esc === 't') {
				value += '\t';
				i += 2;
			} else if (esc === 'x' && i + 3 < source.length) {
				const h0 = hexNib(source.charCodeAt(i + 2));
				const h1 = h0 >= 0 ? hexNib(source.charCodeAt(i + 3)) : -1;
				if (h1 >= 0) {
					value += String.fromCharCode((h0 << 4) | h1);
					i += 4;
				} else {
					value += esc;
					i += 2;
				}
			} else if (esc === 'u' && i + 2 < source.length) {
				if (source[i + 2] === '{') {
					const close = source.indexOf('}', i + 3);
					if (close > i + 3) {
						let cp = 0;
						let ok = true;
						for (let k = i + 3; k < close; k++) {
							const d = hexNib(source.charCodeAt(k));
							if (d < 0) {
								ok = false;
								break;
							}
							cp = cp * 16 + d;
							if (cp > 0x10ffff) {
								ok = false;
								break;
							}
						}
						if (ok) {
							value += String.fromCodePoint(cp);
							i = close + 1;
							chunkStart = i;
							continue;
						}
					}
				} else if (i + 5 < source.length) {
					const h0 = hexNib(source.charCodeAt(i + 2));
					const h1 = h0 >= 0 ? hexNib(source.charCodeAt(i + 3)) : -1;
					const h2 = h1 >= 0 ? hexNib(source.charCodeAt(i + 4)) : -1;
					const h3 = h2 >= 0 ? hexNib(source.charCodeAt(i + 5)) : -1;
					if (h3 >= 0) {
						value += String.fromCharCode(
							(h0 << 12) | (h1 << 8) | (h2 << 4) | h3,
						);
						i += 6;
						chunkStart = i;
						continue;
					}
				}
				value += esc;
				i += 2;
			} else if (esc === '\r' && source[i + 2] === '\n') {
				i += 3;
			} else if (esc === '\n' || esc === '\r') {
				i += 2;
			} else {
				value += esc;
				i += 2;
			}
			chunkStart = i;
			continue;
		}
		if (code === quoteCode) {
			const finalValue =
				chunkStart === start + 1
					? source.slice(chunkStart, i)
					: i > chunkStart
						? value + source.slice(chunkStart, i)
						: value;
			return { end: i + 1, value: finalValue, quote };
		}
		if (code === 10 || code === 13) {
			return null;
		}
		i++;
	}
	return null;
}

function skipJsRegexLiteral(source: string, start: number): number {
	const len = source.length;
	let i = start + 1;
	let inClass = false;
	while (i < len) {
		const code = source.charCodeAt(i);
		if (code === 92) {
			i += 2;
			continue;
		}
		if (code === 91) {
			inClass = true;
			i++;
			continue;
		}
		if (code === 93) {
			inClass = false;
			i++;
			continue;
		}
		if (code === 47 && !inClass) {
			i++;
			while (i < len && isJsIdentPart(source.charCodeAt(i))) {
				i++;
			}
			return i;
		}
		if (code === 10 || code === 13) {
			return start + 1;
		}
		i++;
	}
	return start + 1;
}

function findMatchingImportParen(
	source: string,
	openParenIdx: number,
): { closeIdx: number; argRanges: Array<[number, number]> } | null {
	const len = source.length;
	let i = openParenIdx + 1;
	let parenDepth = 1;
	let bracketDepth = 0;
	let braceDepth = 0;
	const templateStack: number[] = [];
	let canStartRegex = true;
	let argStart = i;
	const argRanges: Array<[number, number]> = [];

	const scanTemplateSegment = (): void => {
		while (i < len) {
			const c = source.charCodeAt(i);
			if (c === 92) {
				i += 2;
				continue;
			}
			if (c === 96) {
				i++;
				canStartRegex = false;
				return;
			}
			if (c === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
				templateStack.push(braceDepth);
				braceDepth++;
				i += 2;
				canStartRegex = true;
				return;
			}
			i++;
		}
	};

	while (i < len) {
		const code = source.charCodeAt(i);
		if (isJsWhitespace(code)) {
			i++;
			continue;
		}
		// Comments
		if (code === 47 && i + 1 < len) {
			const next = source.charCodeAt(i + 1);
			if (next === 47 || next === 42) {
				i = skipJsWsAndComments(source, i);
				continue;
			}
			if (canStartRegex) {
				i = skipJsRegexLiteral(source, i);
				canStartRegex = false;
				continue;
			}
		}
		// Strings
		if (code === 39 || code === 34) {
			const lit = readJsStringLiteral(source, i);
			i = lit ? lit.end : i + 1;
			canStartRegex = false;
			continue;
		}
		// Template literals
		if (code === 96) {
			i++;
			scanTemplateSegment();
			continue;
		}
		// Identifiers
		if (isJsIdentStart(code)) {
			const idStart = i;
			i++;
			while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
			const ident = source.slice(idStart, i);
			canStartRegex = isRegexPrefixKeyword(ident);
			continue;
		}
		// Numbers
		if (code >= 48 && code <= 57) {
			i++;
			while (
				i < len &&
				(isJsIdentPart(source.charCodeAt(i)) || source.charCodeAt(i) === 46)
			) {
				i++;
			}
			canStartRegex = false;
			continue;
		}
		if (code === 40) {
			parenDepth++;
			canStartRegex = true;
			i++;
			continue;
		}
		if (code === 41) {
			parenDepth--;
			if (parenDepth === 0) {
				argRanges.push([argStart, i]);
				return { closeIdx: i, argRanges };
			}
			canStartRegex = false;
			i++;
			continue;
		}
		if (code === 91) {
			bracketDepth++;
			canStartRegex = true;
			i++;
			continue;
		}
		if (code === 93) {
			if (bracketDepth > 0) bracketDepth--;
			canStartRegex = false;
			i++;
			continue;
		}
		if (code === 123) {
			braceDepth++;
			canStartRegex = true;
			i++;
			continue;
		}
		if (code === 125) {
			if (braceDepth > 0) braceDepth--;
			if (
				templateStack.length > 0 &&
				templateStack[templateStack.length - 1] === braceDepth
			) {
				templateStack.pop();
				i++;
				scanTemplateSegment();
				continue;
			}
			canStartRegex = true;
			i++;
			continue;
		}
		if (
			code === 44 &&
			parenDepth === 1 &&
			bracketDepth === 0 &&
			braceDepth === 0
		) {
			argRanges.push([argStart, i]);
			argStart = i + 1;
			canStartRegex = true;
			i++;
			continue;
		}
		if (
			(code === 43 && source.charCodeAt(i + 1) === 43) ||
			(code === 45 && source.charCodeAt(i + 1) === 45)
		) {
			canStartRegex = false;
			i += 2;
			continue;
		}
		canStartRegex = true;
		i++;
	}
	return null;
}

function parsePureStringLiteralExpr(
	expr: string,
): { value: string; quote: string } | null {
	const start = skipJsWsAndComments(expr, 0);
	const lit = readJsStringLiteral(expr, start);
	if (!lit) return null;
	const end = skipJsWsAndComments(expr, lit.end);
	if (end !== expr.length) return null;
	return { value: lit.value, quote: lit.quote };
}

function scanStaticImportClauseFrom(
	source: string,
	afterImportIdx: number,
): { specStart: number; specEnd: number; value: string; quote: string } | null {
	const len = source.length;
	let i = afterImportIdx;
	let braceDepth = 0;
	while (i < len) {
		i = skipJsWsAndComments(source, i);
		if (i >= len) return null;
		const code = source.charCodeAt(i);
		if (code === 59 || code === 40 || code === 61) return null; // ; ( =
		if (code === 123) {
			braceDepth++;
			i++;
			continue;
		}
		if (code === 125) {
			if (braceDepth === 0) return null;
			braceDepth--;
			i++;
			continue;
		}
		if (code === 42 || code === 44) {
			// * ,
			i++;
			continue;
		}
		if (code === 39 || code === 34) {
			// String export/import name inside { "a" as b }
			const lit = readJsStringLiteral(source, i);
			if (!lit) return null;
			i = lit.end;
			continue;
		}
		if (isJsIdentStart(code)) {
			const idStart = i;
			i++;
			while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
			const ident = source.slice(idStart, i);
			if (ident === 'from' && braceDepth === 0) {
				const specStart = skipJsWsAndComments(source, i);
				const lit = readJsStringLiteral(source, specStart);
				if (!lit) return null;
				return {
					specStart,
					specEnd: lit.end,
					value: lit.value,
					quote: lit.quote,
				};
			}
			continue;
		}
		return null;
	}
	return null;
}

function scanStaticExportFrom(
	source: string,
	afterExportIdx: number,
): { specStart: number; specEnd: number; value: string; quote: string } | null {
	const len = source.length;
	let i = afterExportIdx;
	if (i >= len) return null;
	const firstCode = source.charCodeAt(i);
	if (firstCode === 42) {
		// export * [as ns] from 'spec'
		i = skipJsWsAndComments(source, i + 1);
		if (i < len && isJsIdentStart(source.charCodeAt(i))) {
			const idStart = i;
			while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
			const ident = source.slice(idStart, i);
			if (ident === 'as') {
				i = skipJsWsAndComments(source, i);
				if (i >= len) return null;
				const c = source.charCodeAt(i);
				if (c === 39 || c === 34) {
					const lit = readJsStringLiteral(source, i);
					if (!lit) return null;
					i = lit.end;
				} else if (isJsIdentStart(c)) {
					while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
				} else {
					return null;
				}
				i = skipJsWsAndComments(source, i);
				const fromStart = i;
				while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
				if (source.slice(fromStart, i) !== 'from') return null;
			} else if (ident !== 'from') {
				return null;
			}
			const specStart = skipJsWsAndComments(source, i);
			const lit = readJsStringLiteral(source, specStart);
			if (!lit) return null;
			return {
				specStart,
				specEnd: lit.end,
				value: lit.value,
				quote: lit.quote,
			};
		}
		return null;
	}
	if (firstCode === 123) {
		// export { ... } from 'spec'
		let braceDepth = 1;
		i++;
		while (i < len && braceDepth > 0) {
			i = skipJsWsAndComments(source, i);
			if (i >= len) return null;
			const c = source.charCodeAt(i);
			if (c === 39 || c === 34) {
				const lit = readJsStringLiteral(source, i);
				if (!lit) return null;
				i = lit.end;
			} else if (c === 123) {
				braceDepth++;
				i++;
			} else if (c === 125) {
				braceDepth--;
				i++;
			} else {
				i++;
			}
		}
		if (braceDepth !== 0) return null;
		i = skipJsWsAndComments(source, i);
		const fromStart = i;
		while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
		if (source.slice(fromStart, i) !== 'from') return null;
		const specStart = skipJsWsAndComments(source, i);
		const lit = readJsStringLiteral(source, specStart);
		if (!lit) return null;
		return {
			specStart,
			specEnd: lit.end,
			value: lit.value,
			quote: lit.quote,
		};
	}
	return null;
}

function scanModuleWorkerSource(
	source: string,
	moduleUrl: string,
	resolveSpecifier:
		((specifier: string, importerUrl: string) => string | null) | null,
	dynamicImportHelper?: string,
): {
	code: string;
	fromSpecs: string[];
	bareSpecs: string[];
	dynSpecs: string[];
} {
	if (source.indexOf('import') === -1 && source.indexOf('export') === -1) {
		return { code: source, fromSpecs: [], bareSpecs: [], dynSpecs: [] };
	}
	const len = source.length;
	const metaUrlJson = JSON.stringify(moduleUrl);
	const fromSpecs: string[] = [];
	const bareSpecs: string[] = [];
	const dynSpecs: string[] = [];
	const edits: Array<{ start: number; end: number; replacement: string }> = [];

	let i = 0;
	let braceDepth = 0;
	const templateStack: number[] = [];
	let canStartRegex = true;
	let prevToken = '';

	const scanTemplateSegment = (): void => {
		while (i < len) {
			const c = source.charCodeAt(i);
			if (c === 92) {
				i += 2;
				continue;
			}
			if (c === 96) {
				i++;
				canStartRegex = false;
				prevToken = 'template';
				return;
			}
			if (c === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
				templateStack.push(braceDepth);
				braceDepth++;
				i += 2;
				canStartRegex = true;
				prevToken = '${';
				return;
			}
			i++;
		}
	};

	while (i < len) {
		const code = source.charCodeAt(i);
		if (isJsWhitespace(code)) {
			i++;
			continue;
		}
		if (code === 47 && i + 1 < len) {
			const next = source.charCodeAt(i + 1);
			if (next === 47 || next === 42) {
				i = skipJsWsAndComments(source, i);
				continue;
			}
			if (canStartRegex) {
				i = skipJsRegexLiteral(source, i);
				canStartRegex = false;
				prevToken = 'regex';
				continue;
			}
		}
		if (code === 39 || code === 34) {
			const lit = readJsStringLiteral(source, i);
			i = lit ? lit.end : i + 1;
			canStartRegex = false;
			prevToken = 'string';
			continue;
		}
		if (code === 96) {
			i++;
			scanTemplateSegment();
			continue;
		}
		if (code >= 48 && code <= 57) {
			i++;
			while (
				i < len &&
				(isJsIdentPart(source.charCodeAt(i)) || source.charCodeAt(i) === 46)
			) {
				i++;
			}
			canStartRegex = false;
			prevToken = 'number';
			continue;
		}
		if (isJsIdentStart(code)) {
			const idStart = i;
			i++;
			while (i < len && isJsIdentPart(source.charCodeAt(i))) i++;
			const idEnd = i;
			const ident = source.slice(idStart, idEnd);

			if (prevToken !== '.' && prevToken !== '?.') {
				if (ident === 'import') {
					const afterImport = skipJsWsAndComments(source, idEnd);
					if (afterImport < len) {
						const nextChar = source.charCodeAt(afterImport);
						// 1. import.meta.url
						if (nextChar === 46) {
							const metaStart = skipJsWsAndComments(source, afterImport + 1);
							if (
								metaStart < len &&
								isJsIdentStart(source.charCodeAt(metaStart))
							) {
								let metaEnd = metaStart + 1;
								while (
									metaEnd < len &&
									isJsIdentPart(source.charCodeAt(metaEnd))
								) {
									metaEnd++;
								}
								if (source.slice(metaStart, metaEnd) === 'meta') {
									const dot2 = skipJsWsAndComments(source, metaEnd);
									if (dot2 < len && source.charCodeAt(dot2) === 46) {
										const urlStart = skipJsWsAndComments(source, dot2 + 1);
										if (
											urlStart < len &&
											isJsIdentStart(source.charCodeAt(urlStart))
										) {
											let urlEnd = urlStart + 1;
											while (
												urlEnd < len &&
												isJsIdentPart(source.charCodeAt(urlEnd))
											) {
												urlEnd++;
											}
											if (source.slice(urlStart, urlEnd) === 'url') {
												if (resolveSpecifier) {
													edits.push({
														start: idStart,
														end: urlEnd,
														replacement: metaUrlJson,
													});
												}
												i = urlEnd;
												canStartRegex = false;
												prevToken = 'ident';
												continue;
											}
										}
									}
								}
							}
						}
						// 2. Dynamic import(...)
						if (nextChar === 40 && prevToken !== 'function') {
							const match = findMatchingImportParen(source, afterImport);
							if (match) {
								const afterClose = skipJsWsAndComments(
									source,
									match.closeIdx + 1,
								);
								const isMethodDef =
									afterClose < len &&
									source.charCodeAt(afterClose) === 123 &&
									(prevToken === '{' ||
										prevToken === ',' ||
										prevToken === ';' ||
										prevToken === '}' ||
										prevToken === '*' ||
										isMethodPrefixKeyword(prevToken));
								if (!isMethodDef) {
									const argRanges = match.argRanges;
									let argCount = argRanges.length;
									while (argCount > 1) {
										const tr = argRanges[argCount - 1]!;
										const ts = tr[0];
										const te = tr[1];
										let blank = true;
										for (let k = ts; k < te; k++) {
											const c = source.charCodeAt(k);
											if (
												c === 32 ||
												c === 9 ||
												c === 10 ||
												c === 13 ||
												c === 12 ||
												c === 11
											) {
												continue;
											}
											blank =
												c >= 128
													? source.slice(ts, te).trim().length === 0
													: false;
											break;
										}
										if (!blank) break;
										argCount--;
									}
									if (argCount >= 1) {
										const fr = argRanges[0]!;
										const firstArg = source.slice(fr[0], fr[1]);
										const pureLit = parsePureStringLiteralExpr(firstArg);
										if (pureLit) {
											dynSpecs.push(pureLit.value);
										}
										if (resolveSpecifier) {
											let rewrittenRest = '';
											let restChanged = false;
											for (let ai = 1; ai < argCount; ai++) {
												const r = argRanges[ai]!;
												const rawArg = source.slice(r[0], r[1]);
												const rw = rewriteModuleWorkerSpecifiers(
													rawArg,
													moduleUrl,
													resolveSpecifier,
													dynamicImportHelper
														? { dynamicImportHelper }
														: undefined,
												);
												if (rw !== rawArg) restChanged = true;
												rewrittenRest =
													ai === 1 ? rw : `${rewrittenRest},${rw}`;
											}
											if (pureLit) {
												const mapped = resolveSpecifier(
													pureLit.value,
													moduleUrl,
												);
												if (mapped !== null) {
													const restPart = rewrittenRest
														? `,${rewrittenRest}`
														: '';
													edits.push({
														start: idStart,
														end: match.closeIdx + 1,
														replacement: `import(${pureLit.quote}${mapped}${pureLit.quote}${restPart})`,
													});
												} else if (dynamicImportHelper) {
													const restPart = rewrittenRest
														? `, ${rewrittenRest.trim()}`
														: '';
													edits.push({
														start: idStart,
														end: match.closeIdx + 1,
														replacement: `${dynamicImportHelper}(${firstArg.trim()}, ${metaUrlJson}${restPart})`,
													});
												} else if (restChanged) {
													edits.push({
														start: idStart,
														end: match.closeIdx + 1,
														replacement: `import(${firstArg},${rewrittenRest})`,
													});
												}
											} else {
												const rewrittenFirst = rewriteModuleWorkerSpecifiers(
													firstArg,
													moduleUrl,
													resolveSpecifier,
													dynamicImportHelper
														? { dynamicImportHelper }
														: undefined,
												);
												if (dynamicImportHelper) {
													const restPart = rewrittenRest
														? `, ${rewrittenRest.trim()}`
														: '';
													edits.push({
														start: idStart,
														end: match.closeIdx + 1,
														replacement: `${dynamicImportHelper}(${rewrittenFirst.trim()}, ${metaUrlJson}${restPart})`,
													});
												} else if (rewrittenFirst !== firstArg || restChanged) {
													const restPart = rewrittenRest
														? `,${rewrittenRest}`
														: '';
													edits.push({
														start: idStart,
														end: match.closeIdx + 1,
														replacement: `import(${rewrittenFirst}${restPart})`,
													});
												}
											}
										}
									}
									i = match.closeIdx + 1;
									canStartRegex = false;
									prevToken = ')';
									continue;
								}
							}
						}
						// 3. Bare side-effect import 'spec'
						if (nextChar === 39 || nextChar === 34) {
							const lit = readJsStringLiteral(source, afterImport);
							if (lit) {
								bareSpecs.push(lit.value);
								if (resolveSpecifier) {
									const mapped = resolveSpecifier(lit.value, moduleUrl);
									if (mapped !== null) {
										edits.push({
											start: afterImport,
											end: lit.end,
											replacement: `${lit.quote}${mapped}${lit.quote}`,
										});
									}
								}
								i = lit.end;
								canStartRegex = false;
								prevToken = 'string';
								continue;
							}
						}
						// 4. Static import ... from 'spec'
						const staticImport = scanStaticImportClauseFrom(
							source,
							afterImport,
						);
						if (staticImport) {
							fromSpecs.push(staticImport.value);
							if (resolveSpecifier) {
								const mapped = resolveSpecifier(staticImport.value, moduleUrl);
								if (mapped !== null) {
									edits.push({
										start: staticImport.specStart,
										end: staticImport.specEnd,
										replacement: `${staticImport.quote}${mapped}${staticImport.quote}`,
									});
								}
							}
							i = staticImport.specEnd;
							canStartRegex = false;
							prevToken = 'string';
							continue;
						}
					}
				} else if (ident === 'export') {
					const afterExport = skipJsWsAndComments(source, idEnd);
					const staticExport = scanStaticExportFrom(source, afterExport);
					if (staticExport) {
						fromSpecs.push(staticExport.value);
						if (resolveSpecifier) {
							const mapped = resolveSpecifier(staticExport.value, moduleUrl);
							if (mapped !== null) {
								edits.push({
									start: staticExport.specStart,
									end: staticExport.specEnd,
									replacement: `${staticExport.quote}${mapped}${staticExport.quote}`,
								});
							}
						}
						i = staticExport.specEnd;
						canStartRegex = false;
						prevToken = 'string';
						continue;
					}
				}
			}

			canStartRegex = isRegexPrefixKeyword(ident);
			prevToken = ident;
			continue;
		}

		// Punctuators
		if (code === 123) {
			braceDepth++;
			canStartRegex = true;
			prevToken = '{';
			i++;
			continue;
		}
		if (code === 125) {
			if (braceDepth > 0) braceDepth--;
			if (
				templateStack.length > 0 &&
				templateStack[templateStack.length - 1] === braceDepth
			) {
				templateStack.pop();
				i++;
				scanTemplateSegment();
				continue;
			}
			canStartRegex = true;
			prevToken = '}';
			i++;
			continue;
		}
		if (code === 41 || code === 93) {
			canStartRegex = false;
			prevToken = source[i]!;
			i++;
			continue;
		}
		if (code === 63 && i + 1 < len && source.charCodeAt(i + 1) === 46) {
			canStartRegex = true;
			prevToken = '?.';
			i += 2;
			continue;
		}
		if (code === 46) {
			canStartRegex = false;
			prevToken = '.';
			i++;
			continue;
		}
		if (
			(code === 43 && i + 1 < len && source.charCodeAt(i + 1) === 43) ||
			(code === 45 && i + 1 < len && source.charCodeAt(i + 1) === 45)
		) {
			canStartRegex = false;
			prevToken = source.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (code === 61 && i + 1 < len && source.charCodeAt(i + 1) === 62) {
			canStartRegex = true;
			prevToken = '=>';
			i += 2;
			continue;
		}
		canStartRegex = true;
		prevToken = source[i]!;
		i++;
	}

	if (edits.length === 0) {
		return { code: source, fromSpecs, bareSpecs, dynSpecs };
	}

	let out = '';
	let cursor = 0;
	for (const edit of edits) {
		out += source.slice(cursor, edit.start) + edit.replacement;
		cursor = edit.end;
	}
	out += source.slice(cursor);
	return { code: out, fromSpecs, bareSpecs, dynSpecs };
}

/**
 * Rewrites static ES module `import` / `export ... from` specifiers,
 * `import.meta.url`, and dynamic `import(...)` expressions inside a module
 * worker script so a same-origin HTTP(S) module worker fetched via the proxied
 * loader can execute natively inside a nested `new Worker(blobUrl, { type: 'module' })`
 * without hitting the host origin or triggering CORS failures.
 *
 * When `options.dynamicImportHelper` is provided, dynamic `import(expr)` calls
 * whose specifier is non-literal (or not pre-resolved by `resolveSpecifier`) are
 * routed through `${dynamicImportHelper}(expr, importerUrl[, options])`.
 */
export function rewriteModuleWorkerSpecifiers(
	source: string,
	moduleUrl: string,
	resolveSpecifier: (specifier: string, importerUrl: string) => string | null,
	options?: { dynamicImportHelper?: string },
): string {
	return scanModuleWorkerSource(
		source,
		moduleUrl,
		resolveSpecifier,
		options?.dynamicImportHelper,
	).code;
}

/**
 * Extracts static and string-literal dynamic ES module specifiers from source,
 * resolved against `moduleUrl`, skipping comments, strings, and regex literals.
 */
export function discoverModuleWorkerDependencies(
	source: string,
	moduleUrl: string,
): string[] {
	const deps: string[] = [];
	const seen = new Set<string>();
	const add = (raw: string): void => {
		const trimmed = raw.trim();
		if (!trimmed) return;
		try {
			const resolved = new URL(trimmed, moduleUrl);
			if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
				return;
			}
			const href = resolved.href;
			if (!seen.has(href)) {
				seen.add(href);
				deps.push(href);
			}
		} catch {
			// Ignore malformed/bare specifiers.
		}
	};
	const { fromSpecs, bareSpecs, dynSpecs } = scanModuleWorkerSource(
		source,
		moduleUrl,
		null,
	);
	for (const spec of fromSpecs) add(spec);
	for (const spec of bareSpecs) add(spec);
	for (const spec of dynSpecs) add(spec);
	return deps;
}

/**
 * Discovers statically known `importScripts(...)` target URLs inside a classic
 * worker script so async-transport runtimes (without `crossOriginIsolated`
 * SharedArrayBuffer/Atomics) can pre-fetch them before evaluating the worker.
 *
 * Covers both direct literal calls (`importScripts('a.js', 'b.js')`) and
 * webpack 5 classic worker chunk maps (`i.p="/assets/"`,
 * `i.u=e=>""+({123:"hash",...})[e]+".js"`).
 */
const WORKER_IMPORT_SCRIPTS_DIRECT_RE = /\bimportScripts\s*\(([^)]*)\)/g;
const WORKER_IMPORT_SCRIPTS_STR_RE = /(["'`])([^"'`\\]+)\1/g;
const WORKER_WEBPACK_PUB_PATH_RE =
	/(?:^|[;,({\s])([$_a-zA-Z][$_a-zA-Z0-9]*)\.p\s*=\s*(["'])([^"']+)\2/g;
const WORKER_WEBPACK_MAP_RE =
	/([$_a-zA-Z][$_a-zA-Z0-9]*)\.u\s*=\s*(?:[$_a-zA-Z][$_a-zA-Z0-9]*|\([^)]*\))\s*=>\s*(?:["']{2}\s*\+\s*)?\(\{([^}]+)\}\)\s*\[[^\]]+\]\s*\+\s*(["'])(\.[a-zA-Z0-9._-]+)\3/g;
const WORKER_WEBPACK_ENTRY_RE = /:\s*(["'])([^"'\\]+)\1/g;

export function discoverClassicWorkerImportScripts(
	source: string,
	scriptUrl: string,
): string[] {
	if (!source || !source.includes('importScripts')) return [];
	const discovered: string[] = [];
	const seen = new Set<string>();
	const addUrl = (raw: string, base: string): void => {
		if (discovered.length >= MAX_PREFETCHED_IMPORT_SCRIPTS) return;
		const trimmed = raw.trim();
		if (!trimmed) return;
		try {
			const resolved = new URL(trimmed, base);
			if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
				return;
			}
			const href = resolved.href;
			if (!seen.has(href)) {
				seen.add(href);
				discovered.push(href);
			}
		} catch {
			// Ignore malformed URLs.
		}
	};

	// 1. Direct static string literal calls: importScripts('a.js', "b.js")
	WORKER_IMPORT_SCRIPTS_DIRECT_RE.lastIndex = 0;
	let directMatch: RegExpExecArray | null;
	while (
		(directMatch = WORKER_IMPORT_SCRIPTS_DIRECT_RE.exec(source)) !== null
	) {
		const argsSrc = directMatch[1] ?? '';
		WORKER_IMPORT_SCRIPTS_STR_RE.lastIndex = 0;
		let strMatch: RegExpExecArray | null;
		while ((strMatch = WORKER_IMPORT_SCRIPTS_STR_RE.exec(argsSrc)) !== null) {
			if (strMatch[2] && !strMatch[2].includes('${')) {
				addUrl(strMatch[2], scriptUrl);
			}
		}
	}

	// 2. Webpack 5 classic worker chunk loader:
	//    i.p="/assets/"
	//    i.u=e=>""+({276171:"d6f391d398ea9189",...})[e]+".js"
	if (source.includes('.u')) {
		let publicPaths: Map<string, string> | null = null;
		if (source.includes('.p')) {
			WORKER_WEBPACK_PUB_PATH_RE.lastIndex = 0;
			let pubMatch: RegExpExecArray | null;
			while ((pubMatch = WORKER_WEBPACK_PUB_PATH_RE.exec(source)) !== null) {
				if (pubMatch[1] && pubMatch[3] !== undefined) {
					if (!publicPaths) publicPaths = new Map();
					publicPaths.set(pubMatch[1], pubMatch[3]);
				}
			}
		}

		WORKER_WEBPACK_MAP_RE.lastIndex = 0;
		let mapMatch: RegExpExecArray | null;
		while ((mapMatch = WORKER_WEBPACK_MAP_RE.exec(source)) !== null) {
			const ident = mapMatch[1] ?? '';
			const mapBody = mapMatch[2] ?? '';
			const ext = mapMatch[4] ?? '.js';
			const pubPath = publicPaths?.get(ident) ?? './';
			let baseForChunks: string;
			try {
				baseForChunks = new URL(pubPath, scriptUrl).href;
			} catch {
				baseForChunks = scriptUrl;
			}
			WORKER_WEBPACK_ENTRY_RE.lastIndex = 0;
			let entryMatch: RegExpExecArray | null;
			while ((entryMatch = WORKER_WEBPACK_ENTRY_RE.exec(mapBody)) !== null) {
				if (entryMatch[2]) {
					addUrl(`${entryMatch[2]}${ext}`, baseForChunks);
				}
			}
		}
	}

	return discovered;
}

export function installWorkerPlatformApis(
	target: Record<string, unknown>,
	options: WorkerPlatformApisOptions,
): WorkerPlatformApisHandle {
	const { url, origin } = resolveSafeUrlAndOrigin(options.url, options.origin);
	const getCurrentUrl = (): string => {
		const live = options.getUrl?.();
		return live ? resolveSafeUrlAndOrigin(live, origin).url : url;
	};
	const installed: InstalledProperty[] = [];

	let disposed = false;
	let activeWorkers: Set<VirtualWorker> | null = null;
	let ownedSharedWorkerRegistry: SharedWorkerRegistry | null = null;
	let activeAudioContexts: Set<VirtualAudioContext> | null = null;
	let ownedSignalingContext: VirtualRTCSignalingContext | null = null;
	let activePeerConnections: Set<VirtualRTCPeerConnection> | null = null;
	let audioContextCtor:
		| (new (ctxOptions?: VirtualAudioContextOptions) => VirtualAudioContext)
		| null = null;

	const getDefaultScriptLoader = ():
		((scriptUrl: string) => string | Promise<string>) | undefined => {
		if (options.scriptLoader) return options.scriptLoader;
		const fetchFn = options.fetchFn;
		if (!fetchFn) return undefined;
		return async (scriptUrl: string): Promise<string> => {
			const res = await fetchFn(scriptUrl);
			if (!res.ok) {
				throw new Error(
					`Failed to load worker script ${scriptUrl}: HTTP ${res.status}`,
				);
			}
			return await res.text();
		};
	};

	const getAudioContextCtor = () => {
		if (!audioContextCtor) {
			class ScopedAudioContext extends VirtualAudioContext {
				constructor(ctxOptions?: VirtualAudioContextOptions) {
					super(ctxOptions);
					if (!activeAudioContexts) activeAudioContexts = new Set();
					activeAudioContexts.add(this);
				}

				override async close(): Promise<void> {
					activeAudioContexts?.delete(this);
					return VirtualAudioContext.prototype.close.call(this);
				}
			}
			markNativePrototype(ScopedAudioContext, 'AudioContext');
			audioContextCtor = ScopedAudioContext;
		}
		return audioContextCtor;
	};

	// Origin-scoped storage and navigation instances
	defineLazyProperty(
		target,
		'indexedDB',
		() => {
			markNativePrototype(VirtualIDBFactory, 'IDBFactory');
			return new VirtualIDBFactory(origin, options.idbRegistry);
		},
		installed,
	);
	defineLazyProperty(
		target,
		'IDBKeyRange',
		() => {
			markNativePrototype(VirtualIDBKeyRange, 'IDBKeyRange');
			return VirtualIDBKeyRange;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'caches',
		() => {
			markNativePrototype(VirtualCache, 'Cache');
			markNativePrototype(VirtualCacheStorage, 'CacheStorage');
			return new VirtualCacheStorage(origin, {
				registry: options.cacheRegistry,
				fetch: options.fetchFn,
			});
		},
		installed,
	);
	defineLazyProperty(
		target,
		'Cache',
		() => {
			markNativePrototype(VirtualCache, 'Cache');
			return VirtualCache;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'CacheStorage',
		() => {
			markNativePrototype(VirtualCacheStorage, 'CacheStorage');
			return VirtualCacheStorage;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'cookieStore',
		() => {
			markNativePrototype(VirtualCookieStore, 'CookieStore');
			return new VirtualCookieStore(getCurrentUrl(), options.cookieJar);
		},
		installed,
	);
	defineLazyProperty(
		target,
		'navigation',
		() => {
			markNativePrototype(VirtualNavigation, 'Navigation');
			return new VirtualNavigation(getCurrentUrl(), options.onUrlChange);
		},
		installed,
	);

	// Workers and messaging
	defineLazyProperty(
		target,
		'Worker',
		() => {
			const defaultScriptLoader = getDefaultScriptLoader();
			const canUseNativeNestedWorker =
				typeof Worker === 'function' &&
				typeof WorkerGlobalScope !== 'undefined' &&
				typeof self !== 'undefined' &&
				self instanceof WorkerGlobalScope &&
				typeof URL !== 'undefined' &&
				typeof URL.createObjectURL === 'function' &&
				typeof URL.revokeObjectURL === 'function';

			const isVirtualPortLike = (val: unknown): val is VirtualMessagePort =>
				val instanceof VirtualMessagePort;

			const isNativeMessagePort = (val: unknown): val is MessagePort =>
				typeof MessagePort !== 'undefined' && val instanceof MessagePort;

			const isWorkerOffscreenCanvasLike = (
				val: unknown,
			): val is { getNativeOffscreen: () => OffscreenCanvas | null } => {
				if (!val || typeof val !== 'object') return false;
				if ('tagName' in val) return false;
				return (
					typeof (val as { getNativeOffscreen?: unknown })
						.getNativeOffscreen === 'function'
				);
			};

			const transferredNativePorts = new WeakSet<MessagePort>();
			const portBridgeCleanups = new WeakMap<
				Map<VirtualMessagePort, MessagePort>,
				Array<() => void>
			>();
			const trackBridgeCleanup = (
				bridgedPorts: Map<VirtualMessagePort, MessagePort>,
				cleanup: () => void,
			): void => {
				let list = portBridgeCleanups.get(bridgedPorts);
				if (!list) {
					list = [];
					portBridgeCleanups.set(bridgedPorts, list);
				}
				list.push(cleanup);
			};

			const markTransferredPorts = (transfers: Transferable[]): void => {
				for (const item of transfers) {
					if (isNativeMessagePort(item)) {
						transferredNativePorts.add(item);
					}
				}
			};

			const bridgeVirtualPortToNative = (
				vPort: VirtualMessagePort,
				bridgedPorts: Map<VirtualMessagePort, MessagePort>,
				nativeToVirtualPorts: Map<MessagePort, VirtualMessagePort>,
				nativeTransfers: Transferable[],
			): MessagePort => {
				const existing = bridgedPorts.get(vPort);
				if (existing) {
					if (
						!transferredNativePorts.has(existing) &&
						!nativeTransfers.includes(existing)
					) {
						nativeTransfers.push(existing);
					}
					return existing;
				}
				const ch = new MessageChannel();
				bridgedPorts.set(vPort, ch.port2);
				nativeToVirtualPorts.set(ch.port2, vPort);
				nativeTransfers.push(ch.port2);
				ch.port1.onmessage = (ev) => {
					const data = rewriteNativeToVirtual(
						ev.data,
						bridgedPorts,
						nativeToVirtualPorts,
					);
					const evPorts = ev.ports;
					if (evPorts && evPorts.length > 0) {
						const forwardedPorts: Array<
							MessagePort | ReturnType<typeof bridgeNativePortToVirtual>
						> = new Array(evPorts.length);
						for (let pi = 0; pi < evPorts.length; pi++) {
							const port = evPorts[pi];
							forwardedPorts[pi] = isNativeMessagePort(port)
								? bridgeNativePortToVirtual(
										port,
										bridgedPorts,
										nativeToVirtualPorts,
									)
								: port;
						}
						vPort.postMessage(data, forwardedPorts);
					} else {
						vPort.postMessage(data);
					}
				};
				ch.port1.start();
				const onVirtualMessage = (ev: Event) => {
					const transfers: Transferable[] = [];
					const data = rewriteVirtualToNative(
						(ev as MessageEvent).data,
						bridgedPorts,
						nativeToVirtualPorts,
						transfers,
					);
					const evPorts = (ev as { ports?: readonly unknown[] }).ports;
					if (evPorts && evPorts.length > 0) {
						for (const port of evPorts) {
							if (isVirtualPortLike(port)) {
								bridgeVirtualPortToNative(
									port,
									bridgedPorts,
									nativeToVirtualPorts,
									transfers,
								);
							}
						}
					}
					if (transfers.length > 0) {
						ch.port1.postMessage(data, transfers);
						markTransferredPorts(transfers);
					} else {
						ch.port1.postMessage(data);
					}
				};
				vPort.addEventListener('message', onVirtualMessage);
				vPort.start();
				trackBridgeCleanup(bridgedPorts, () => {
					try {
						vPort.removeEventListener('message', onVirtualMessage);
					} catch {
						// Ignore listener removal errors during teardown.
					}
					try {
						ch.port1.onmessage = null;
						ch.port1.close();
					} catch {
						// Ignore port close errors during teardown.
					}
				});
				return ch.port2;
			};

			const bridgeNativePortToVirtual = (
				nPort: MessagePort,
				bridgedPorts: Map<VirtualMessagePort, MessagePort>,
				nativeToVirtualPorts: Map<MessagePort, VirtualMessagePort>,
			): VirtualMessagePort => {
				const existing = nativeToVirtualPorts.get(nPort);
				if (existing) return existing;
				const { port1, port2 } = createVirtualMessageChannel();
				nativeToVirtualPorts.set(nPort, port2);
				bridgedPorts.set(port2, nPort);
				nPort.onmessage = (ev) => {
					const data = rewriteNativeToVirtual(
						ev.data,
						bridgedPorts,
						nativeToVirtualPorts,
					);
					const evPorts = ev.ports;
					if (evPorts && evPorts.length > 0) {
						const forwardedPorts: Array<
							MessagePort | ReturnType<typeof bridgeNativePortToVirtual>
						> = new Array(evPorts.length);
						for (let pi = 0; pi < evPorts.length; pi++) {
							const port = evPorts[pi];
							forwardedPorts[pi] = isNativeMessagePort(port)
								? bridgeNativePortToVirtual(
										port,
										bridgedPorts,
										nativeToVirtualPorts,
									)
								: port;
						}
						port1.postMessage(data, forwardedPorts);
					} else {
						port1.postMessage(data);
					}
				};
				nPort.start();
				const onVirtualMessage = (ev: Event) => {
					const transfers: Transferable[] = [];
					const data = rewriteVirtualToNative(
						(ev as MessageEvent).data,
						bridgedPorts,
						nativeToVirtualPorts,
						transfers,
					);
					const evPorts = (ev as { ports?: readonly unknown[] }).ports;
					if (evPorts && evPorts.length > 0) {
						for (const port of evPorts) {
							if (isVirtualPortLike(port)) {
								bridgeVirtualPortToNative(
									port,
									bridgedPorts,
									nativeToVirtualPorts,
									transfers,
								);
							}
						}
					}
					if (transfers.length > 0) {
						nPort.postMessage(data, transfers);
						markTransferredPorts(transfers);
					} else {
						nPort.postMessage(data);
					}
				};
				port1.addEventListener('message', onVirtualMessage);
				port1.start();
				trackBridgeCleanup(bridgedPorts, () => {
					try {
						port1.removeEventListener('message', onVirtualMessage);
					} catch {
						// Ignore listener removal errors during teardown.
					}
					try {
						nPort.onmessage = null;
						nPort.close();
					} catch {
						// Ignore port close errors during teardown.
					}
				});
				return port2;
			};

			const rewriteVirtualToNative = (
				val: unknown,
				bridgedPorts: Map<VirtualMessagePort, MessagePort>,
				nativeToVirtualPorts: Map<MessagePort, VirtualMessagePort>,
				nativeTransfers: Transferable[],
				seen?: WeakMap<object, unknown>,
			): unknown => {
				if (isVirtualPortLike(val)) {
					return bridgeVirtualPortToNative(
						val,
						bridgedPorts,
						nativeToVirtualPorts,
						nativeTransfers,
					);
				}
				if (isWorkerOffscreenCanvasLike(val)) {
					const native = val.getNativeOffscreen();
					if (native && typeof native === 'object') return native;
					return val;
				}
				if (!val || typeof val !== 'object') return val;
				if (seen?.has(val)) return seen.get(val);
				if (Array.isArray(val)) {
					if (!seen) seen = new WeakMap<object, unknown>();
					const copy = new Array<unknown>(val.length);
					seen.set(val, copy);
					let changed = false;
					for (let i = 0; i < val.length; i++) {
						if (i in val) {
							const next = rewriteVirtualToNative(
								val[i],
								bridgedPorts,
								nativeToVirtualPorts,
								nativeTransfers,
								seen,
							);
							copy[i] = next;
							if (next !== val[i]) changed = true;
						}
					}
					if (!changed) {
						seen.set(val, val);
						return val;
					}
					return copy;
				}
				const proto = Object.getPrototypeOf(val);
				if (proto === Object.prototype || proto === null) {
					if (!seen) seen = new WeakMap<object, unknown>();
					const copy: Record<string, unknown> =
						proto === null ? Object.create(null) : {};
					seen.set(val, copy);
					let changed = false;
					const rec = val as Record<string, unknown>;
					for (const k in rec) {
						if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
						const v = rec[k];
						const next = rewriteVirtualToNative(
							v,
							bridgedPorts,
							nativeToVirtualPorts,
							nativeTransfers,
							seen,
						);
						if (k === '__proto__') {
							Object.defineProperty(copy, k, {
								value: next,
								writable: true,
								enumerable: true,
								configurable: true,
							});
						} else {
							copy[k] = next;
						}
						if (next !== v) changed = true;
					}
					if (!changed) {
						seen.set(val, val);
						return val;
					}
					return copy;
				}
				return val;
			};

			const rewriteNativeToVirtual = (
				val: unknown,
				bridgedPorts: Map<VirtualMessagePort, MessagePort>,
				nativeToVirtualPorts: Map<MessagePort, VirtualMessagePort>,
				seen?: WeakMap<object, unknown>,
			): unknown => {
				if (isNativeMessagePort(val)) {
					return bridgeNativePortToVirtual(
						val,
						bridgedPorts,
						nativeToVirtualPorts,
					);
				}
				if (!val || typeof val !== 'object') return val;
				if (seen?.has(val)) return seen.get(val);
				if (Array.isArray(val)) {
					if (!seen) seen = new WeakMap<object, unknown>();
					const copy = new Array<unknown>(val.length);
					seen.set(val, copy);
					let changed = false;
					for (let i = 0; i < val.length; i++) {
						if (i in val) {
							const next = rewriteNativeToVirtual(
								val[i],
								bridgedPorts,
								nativeToVirtualPorts,
								seen,
							);
							copy[i] = next;
							if (next !== val[i]) changed = true;
						}
					}
					if (!changed) {
						seen.set(val, val);
						return val;
					}
					return copy;
				}
				const proto = Object.getPrototypeOf(val);
				if (proto === Object.prototype || proto === null) {
					if (!seen) seen = new WeakMap<object, unknown>();
					const copy: Record<string, unknown> =
						proto === null ? Object.create(null) : {};
					seen.set(val, copy);
					let changed = false;
					const rec = val as Record<string, unknown>;
					for (const k in rec) {
						if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
						const v = rec[k];
						const next = rewriteNativeToVirtual(
							v,
							bridgedPorts,
							nativeToVirtualPorts,
							seen,
						);
						if (k === '__proto__') {
							Object.defineProperty(copy, k, {
								value: next,
								writable: true,
								enumerable: true,
								configurable: true,
							});
						} else {
							copy[k] = next;
						}
						if (next !== v) changed = true;
					}
					if (!changed) {
						seen.set(val, val);
						return val;
					}
					return copy;
				}
				return val;
			};

			const FETCH_PORT_MSG_KEY = '__stomp_vdom_fetch_port__';
			const DYN_IMPORT_OP = 'dyn_import';
			const isNullBodyStatus = (status: number): boolean =>
				status === 101 || status === 204 || status === 205 || status === 304;

			type DynamicModuleLoader = (
				targetUrl: string,
				onCreatedBlobUrl: (blobUrl: string) => void,
			) => Promise<{ blobUrl: string; blobMap: Record<string, string> }>;

			interface HttpModuleWorkerBundle {
				entryBlob: Blob;
				extraBlobUrls: string[];
				preResolved: Record<string, string>;
				loadDynamicModule: DynamicModuleLoader;
			}

			const createDynamicModuleGraph = (
				loader: (url: string) => string | Promise<string>,
			) => {
				const sources = new Map<string, string>();
				const blobUrlsByModuleUrl = new Map<string, string>();
				const inFlightDynamic = new Map<
					string,
					Promise<{ blobUrl: string; blobMap: Record<string, string> }>
				>();

				const fetchGraphFrom = async (
					rootUrl: string,
					maxNewModules: number,
				): Promise<void> => {
					const queue: string[] = [rootUrl];
					const queued = new Set<string>([rootUrl]);
					let head = 0;
					let fetchedCount = 0;
					while (head < queue.length) {
						const targetUrl = queue[head++];
						if (sources.has(targetUrl)) continue;
						if (fetchedCount >= maxNewModules) break;
						const source = await loader(targetUrl);
						sources.set(targetUrl, source);
						fetchedCount++;
						const deps = discoverModuleWorkerDependencies(source, targetUrl);
						for (const depUrl of deps) {
							if (!sources.has(depUrl) && !queued.has(depUrl)) {
								queued.add(depUrl);
								queue.push(depUrl);
							}
						}
					}
				};

				const materialize = (
					modUrl: string,
					visiting: Set<string>,
					createdBlobUrls: string[],
					newBlobMap: Record<string, string>,
				): Blob => {
					const rawSource = sources.get(modUrl) ?? '';
					visiting.add(modUrl);
					const rewritten = rewriteModuleWorkerSpecifiers(
						rawSource,
						modUrl,
						(specifier, importerUrl) => {
							let resolvedHref: string;
							try {
								const parsed = new URL(specifier, importerUrl);
								if (
									parsed.protocol !== 'http:' &&
									parsed.protocol !== 'https:'
								) {
									return null;
								}
								resolvedHref = parsed.href;
							} catch {
								return null;
							}
							const existingBlob = blobUrlsByModuleUrl.get(resolvedHref);
							if (existingBlob) return existingBlob;
							if (!sources.has(resolvedHref) || visiting.has(resolvedHref)) {
								return null;
							}
							const depBlob = materialize(
								resolvedHref,
								visiting,
								createdBlobUrls,
								newBlobMap,
							);
							const depBlobUrl = URL.createObjectURL(depBlob);
							blobUrlsByModuleUrl.set(resolvedHref, depBlobUrl);
							newBlobMap[resolvedHref] = depBlobUrl;
							createdBlobUrls.push(depBlobUrl);
							return depBlobUrl;
						},
						{ dynamicImportHelper: DYN_IMPORT_HELPER_EXPR },
					);
					visiting.delete(modUrl);
					return new Blob([rewritten], { type: 'text/javascript' });
				};

				const loadDynamicModule: DynamicModuleLoader = (
					targetUrl,
					onCreatedBlobUrl,
				) => {
					const cached = blobUrlsByModuleUrl.get(targetUrl);
					if (cached) {
						return Promise.resolve({ blobUrl: cached, blobMap: {} });
					}
					const inFlight = inFlightDynamic.get(targetUrl);
					if (inFlight) return inFlight;
					const task = (async () => {
						const createdBlobUrls: string[] = [];
						const newBlobMap: Record<string, string> = Object.create(null);
						try {
							await fetchGraphFrom(targetUrl, MAX_NATIVE_MODULE_WORKER_GRAPH);
							const existing = blobUrlsByModuleUrl.get(targetUrl);
							if (existing) {
								return { blobUrl: existing, blobMap: {} };
							}
							const visiting = new Set<string>();
							const targetBlob = materialize(
								targetUrl,
								visiting,
								createdBlobUrls,
								newBlobMap,
							);
							const targetBlobUrl = URL.createObjectURL(targetBlob);
							blobUrlsByModuleUrl.set(targetUrl, targetBlobUrl);
							newBlobMap[targetUrl] = targetBlobUrl;
							createdBlobUrls.push(targetBlobUrl);
							for (const u of createdBlobUrls) {
								onCreatedBlobUrl(u);
							}
							return { blobUrl: targetBlobUrl, blobMap: newBlobMap };
						} catch (err) {
							for (const key in newBlobMap) {
								if (
									Object.prototype.hasOwnProperty.call(newBlobMap, key) &&
									blobUrlsByModuleUrl.get(key) === newBlobMap[key]
								) {
									blobUrlsByModuleUrl.delete(key);
								}
							}
							for (const u of createdBlobUrls) {
								try {
									URL.revokeObjectURL(u);
								} catch {
									// Ignore revoke errors on cleanup.
								}
							}
							throw err;
						} finally {
							inFlightDynamic.delete(targetUrl);
						}
					})();
					inFlightDynamic.set(targetUrl, task);
					return task;
				};

				return {
					sources,
					blobUrlsByModuleUrl,
					fetchGraphFrom,
					materialize,
					loadDynamicModule,
				};
			};

			const buildNestedWorkerFetchShim = (
				creatorUrl: string,
				shimOptions?: {
					enableFetch?: boolean;
					enableDynamicImport?: boolean;
					preResolved?: Record<string, string>;
				},
			): string => {
				const enableFetch = shimOptions?.enableFetch !== false;
				const enableDynamicImport = shimOptions?.enableDynamicImport === true;
				const baseJson = JSON.stringify(creatorUrl);
				const preResolved = shimOptions?.preResolved;
				const preResolvedJson = preResolved
					? JSON.stringify(preResolved)
					: '{}';
				const fetchBlock = enableFetch
					? `var nativeFetch=typeof self.fetch==='function'?self.fetch.bind(self):null;` +
						`if(nativeFetch){` +
						`function proxiedFetch(input,init){` +
						`var isReq=typeof Request!=='undefined'&&input instanceof Request;` +
						`var rawUrl=isReq?input.url:(typeof input==='string'?input:(input&&typeof input.href==='string'?input.href:String(input)));` +
						`if(isLocalUrl(rawUrl))return nativeFetch(input,init);` +
						`var resolved=resolveGuestUrl(rawUrl);` +
						`if(isLocalUrl(resolved))return nativeFetch(input,init);` +
						`var signal=(init&&init.signal)||(isReq?input.signal:null);` +
						`if(signal&&signal.aborted){return Promise.reject(typeof DOMException==='function'?new DOMException('The operation was aborted.','AbortError'):new Error('The operation was aborted.'));}` +
						`var method=String((init&&init.method)||(isReq?input.method:'GET')||'GET').toUpperCase();` +
						`var initHeaders=init?init.headers:undefined;` +
						`var headers=initHeaders?(isReq?mergeHeaders(input.headers,initHeaders):toHeaderPairs(initHeaders)):(isReq?toHeaderPairs(input.headers):[]);` +
						`var rawBody=init?init.body:undefined;` +
						`var bodyPromise;` +
						`if(method==='GET'||method==='HEAD'){bodyPromise=Promise.resolve(null);}` +
						`else if(rawBody===undefined||rawBody===null){bodyPromise=isReq&&typeof input.arrayBuffer==='function'?input.arrayBuffer().then(function(b){return b.byteLength?b:null;}):Promise.resolve(null);}` +
						`else if(typeof rawBody==='string'){bodyPromise=Promise.resolve(rawBody);}` +
						`else if(rawBody instanceof ArrayBuffer){bodyPromise=Promise.resolve(rawBody.slice(0));}` +
						`else if(ArrayBuffer.isView(rawBody)){bodyPromise=Promise.resolve(rawBody.buffer.slice(rawBody.byteOffset,rawBody.byteOffset+rawBody.byteLength));}` +
						`else if(typeof Blob!=='undefined'&&rawBody instanceof Blob){bodyPromise=rawBody.arrayBuffer();}` +
						`else if(typeof URLSearchParams!=='undefined'&&rawBody instanceof URLSearchParams){bodyPromise=Promise.resolve(rawBody.toString());}` +
						`else if(typeof Response!=='undefined'){bodyPromise=new Response(rawBody).arrayBuffer();}` +
						`else{bodyPromise=Promise.resolve(rawBody);}` +
						`return bodyPromise.then(function(body){return new Promise(function(resolve,reject){` +
						`var id=nextId++;var cleanup=null;` +
						`if(signal&&typeof signal.addEventListener==='function'){` +
						`if(signal.aborted){reject(typeof DOMException==='function'?new DOMException('The operation was aborted.','AbortError'):new Error('The operation was aborted.'));return;}` +
						`var onAbort=function(){var e=pending.get(id);if(!e)return;pending.delete(id);reject(typeof DOMException==='function'?new DOMException('The operation was aborted.','AbortError'):new Error('The operation was aborted.'));};` +
						`signal.addEventListener('abort',onAbort,{once:true});` +
						`cleanup=function(){try{signal.removeEventListener('abort',onAbort);}catch(_){}};` +
						`}` +
						`pending.set(id,{kind:'fetch',resolve:resolve,reject:reject,cleanup:cleanup});` +
						`var transfers=body instanceof ArrayBuffer?[body]:null;` +
						`sendMsg({id:id,url:resolved,method:method,headers:headers,body:body},transfers);` +
						`});});` +
						`}` +
						`self.fetch=proxiedFetch;` +
						`}`
					: '';
				const dynImportBlock = enableDynamicImport
					? `var dynCache=Object.create(null);` +
						`var preMap=${preResolvedJson};` +
						`var preKeys=Object.keys(preMap);` +
						`for(var pk=0;pk<preKeys.length;pk++){dynCache[preKeys[pk]]=preMap[preKeys[pk]];}` +
						`function resolveDynUrl(spec,importer){` +
						`var s=typeof spec==='string'?spec:(spec&&typeof spec.href==='string'?spec.href:String(spec));` +
						`if(isLocalUrl(s))return Promise.resolve(s);` +
						`var resolved;` +
						`try{resolved=new URL(s,importer||baseUrl).href;}catch(_){return Promise.resolve(s);}` +
						`if(isLocalUrl(resolved)||!/^https?:/i.test(resolved))return Promise.resolve(resolved);` +
						`var hit=dynCache[resolved];` +
						`if(typeof hit==='string')return Promise.resolve(hit);` +
						`if(hit&&typeof hit.then==='function')return hit;` +
						`var id=nextId++;` +
						`var p=new Promise(function(resolve,reject){` +
						`pending.set(id,{kind:'${DYN_IMPORT_OP}',resolve:resolve,reject:reject});` +
						`sendMsg({id:id,op:'${DYN_IMPORT_OP}',url:resolved,importerUrl:importer||baseUrl},null);` +
						`}).then(function(blobUrl){dynCache[resolved]=blobUrl;return blobUrl;},function(err){delete dynCache[resolved];throw err;});` +
						`dynCache[resolved]=p;` +
						`return p;` +
						`}` +
						`function dynImport(spec,importer,opts){` +
						`return resolveDynUrl(spec,importer).then(function(targetUrl){` +
						`if(typeof self.__stomp_vdom_native_import__==='function'){return self.__stomp_vdom_native_import__(targetUrl,opts);}` +
						`return opts!==undefined?import(targetUrl,opts):import(targetUrl);` +
						`});` +
						`}` +
						`Object.defineProperty(self,'${DYN_IMPORT_HELPER_NAME}',{value:dynImport,configurable:true,writable:true});`
					: '';
				return (
					`(function(){try{` +
					`if(typeof self==='undefined'||typeof self.addEventListener!=='function')return;` +
					`var baseUrl=${baseJson};` +
					`var proxyPort=null;` +
					`var nextId=1;` +
					`var pending=new Map();` +
					`var queued=[];` +
					`function isLocalUrl(u){return /^(?:data|blob):/i.test(String(u||'').trim());}` +
					`function resolveGuestUrl(u){var s=String(u);try{return new URL(s,baseUrl).href;}catch(_){return s;}}` +
					`function toHeaderPairs(h){var out=[];if(!h)return out;if(typeof h.forEach==='function'){h.forEach(function(v,k){out.push([String(k),String(v)]);});return out;}if(Array.isArray(h)){for(var i=0;i<h.length;i++){var p=h[i];if(p&&p.length>=2)out.push([String(p[0]),String(p[1])]);}return out;}if(typeof h==='object'){var keys=Object.keys(h);out=new Array(keys.length);for(var j=0;j<keys.length;j++){var k=keys[j];out[j]=[k,String(h[k])];}}return out;}` +
					`function mergeHeaders(base,extra){var h=new Headers();var bp=toHeaderPairs(base);for(var i=0;i<bp.length;i++)h.append(bp[i][0],bp[i][1]);var ep=toHeaderPairs(extra);if(ep.length>0){h=new Headers(h);var seen={};for(var j=0;j<ep.length;j++){var k=ep[j][0].toLowerCase();if(!seen[k]){seen[k]=1;h.delete(ep[j][0]);}h.append(ep[j][0],ep[j][1]);}}return toHeaderPairs(h);}` +
					`function onProxyMessage(ev){var msg=ev&&ev.data;if(!msg||typeof msg.id!=='number')return;var entry=pending.get(msg.id);if(!entry)return;pending.delete(msg.id);if(entry.cleanup)entry.cleanup();if(msg.error){entry.reject(new TypeError(String(msg.error)));return;}if(entry.kind==='${DYN_IMPORT_OP}'){if(msg.blobMap&&typeof msg.blobMap==='object'){var bmKeys=Object.keys(msg.blobMap);for(var bi=0;bi<bmKeys.length;bi++){dynCache[bmKeys[bi]]=msg.blobMap[bmKeys[bi]];}}entry.resolve(String(msg.blobUrl||''));return;}var status=typeof msg.status==='number'&&Number.isInteger(msg.status)&&msg.status>=200&&msg.status<=599?msg.status:200;var isNull=status===204||status===205||status===304;var res=new Response(isNull?null:msg.body,{status:status,statusText:msg.statusText||'',headers:msg.headers||[]});if(msg.url){try{Object.defineProperty(res,'url',{value:String(msg.url),configurable:true});}catch(_){}}entry.resolve(res);}` +
					`function sendMsg(msg,transfers){if(proxyPort){if(transfers&&transfers.length)proxyPort.postMessage(msg,transfers);else proxyPort.postMessage(msg);}else{queued.push([msg,transfers]);}}` +
					`function onInitMessage(ev){var d=ev&&ev.data;if(!d||d.${FETCH_PORT_MSG_KEY}!==true)return;if(typeof ev.stopImmediatePropagation==='function')ev.stopImmediatePropagation();var port=(ev.ports&&ev.ports[0])||d.port;if(!port)return;proxyPort=port;proxyPort.onmessage=onProxyMessage;if(typeof proxyPort.start==='function')proxyPort.start();self.removeEventListener('message',onInitMessage);for(var i=0;i<queued.length;i++){var item=queued[i];if(item[1]&&item[1].length)proxyPort.postMessage(item[0],item[1]);else proxyPort.postMessage(item[0]);}queued.length=0;}` +
					`self.addEventListener('message',onInitMessage);` +
					fetchBlock +
					dynImportBlock +
					`}catch(_){}})();\n`
				);
			};

			class NativeNestedWorkerWrapper extends EventTarget {
				readonly scriptURL: string;
				readonly name: string;
				private nativeWorker: Worker | null = null;
				private readonly ownedBlobUrls: string[] = [];
				private pendingPosts: Array<{
					data: unknown;
					transfer?: unknown;
				}> = [];
				private fetchProxyPort: MessagePort | null = null;
				private readonly bridgedPorts = new Map<
					VirtualMessagePort,
					MessagePort
				>();
				private readonly nativeToVirtualPorts = new Map<
					MessagePort,
					VirtualMessagePort
				>();
				private readonly errorListeners = new Map<
					EventListenerOrEventListenerObject,
					{ once: boolean; signal?: AbortSignal; onAbort?: () => void }
				>();
				private terminated = false;
				private onmessageHandler: ((ev: MessageEvent) => void) | null = null;
				private onmessageerrorHandler: ((ev: MessageEvent) => void) | null =
					null;
				private onerrorHandler: ((ev: ErrorEvent) => void) | null = null;

				constructor(
					scriptURL: string,
					blobOrLoader: Blob | (() => Promise<HttpModuleWorkerBundle>),
					workerOptions?: VirtualWorkerOptions,
					fetchFn?: typeof fetch,
					creatorUrl?: string,
				) {
					super();
					this.scriptURL = scriptURL;
					this.name = workerOptions?.name ?? '';
					if (typeof blobOrLoader === 'function') {
						Promise.resolve()
							.then(() => blobOrLoader())
							.then(
								({
									entryBlob,
									extraBlobUrls,
									preResolved,
									loadDynamicModule,
								}) => {
									for (const u of extraBlobUrls) {
										this.ownedBlobUrls.push(u);
									}
									if (this.terminated) {
										this.revokeOwnedBlobUrls();
										return;
									}
									try {
										this.startNativeWorker(
											entryBlob,
											workerOptions,
											fetchFn,
											creatorUrl,
											preResolved,
											loadDynamicModule,
										);
										const queued = this.pendingPosts.splice(0);
										for (const item of queued) {
											if (this.terminated) break;
											this.deliverPostMessage(item.data, item.transfer);
										}
									} catch (err) {
										this.emitErrorEvent(err);
									}
								},
							)
							.catch((err) => {
								if (this.terminated) return;
								this.emitErrorEvent(err);
							});
					} else {
						this.startNativeWorker(
							blobOrLoader,
							workerOptions,
							fetchFn,
							creatorUrl,
						);
					}
				}

				private startNativeWorker(
					blob: Blob,
					workerOptions?: VirtualWorkerOptions,
					fetchFn?: typeof fetch,
					creatorUrl?: string,
					preResolved?: Record<string, string>,
					dynamicModuleLoader?: DynamicModuleLoader,
				): void {
					const useFetchProxy =
						typeof fetchFn === 'function' &&
						typeof MessageChannel === 'function';
					const useDynImportProxy =
						workerOptions?.type === 'module' &&
						typeof MessageChannel === 'function' &&
						(typeof dynamicModuleLoader === 'function' ||
							typeof fetchFn === 'function');
					const useProxyPort = useFetchProxy || useDynImportProxy;
					let effectiveDynLoader = dynamicModuleLoader;
					if (useDynImportProxy && !effectiveDynLoader && fetchFn) {
						const graph = createDynamicModuleGraph(async (targetUrl) => {
							const res = await fetchFn(targetUrl);
							if (!res.ok) {
								throw new Error(
									`Failed to fetch dynamically imported module: ${targetUrl} (HTTP ${res.status})`,
								);
							}
							return await res.text();
						});
						effectiveDynLoader = graph.loadDynamicModule;
					}
					let fetchShim = '';
					if (useProxyPort) {
						const rawShim = buildNestedWorkerFetchShim(creatorUrl || origin, {
							enableFetch: useFetchProxy,
							enableDynamicImport: useDynImportProxy,
							preResolved,
						});
						let end = rawShim.length;
						while (end > 0 && rawShim.charCodeAt(end - 1) === 10) end--;
						fetchShim =
							end === rawShim.length ? rawShim : rawShim.slice(0, end);
					}
					const unhandledRejectionShim = `(function(){try{if(typeof self!=='undefined'&&typeof self.addEventListener==='function'){self.addEventListener('unhandledrejection',function(e){if(typeof console!=='undefined'&&typeof console.error==='function'){console.error('[NativeNestedWorker] unhandled rejection:',e&&e.reason);}});}}catch(_){}})();`;
					// vdomWorker cannot forward a native MediaSourceHandle from a nested worker
					// onto the host <video>, so advertise MSE-in-Workers as unavailable here so
					// players (e.g. Twitch Amazon IVS) fall back to the bridged main-thread MediaSource.
					const disableWorkerMseShim = `(function(){try{if(typeof self!=='undefined'&&self.MediaSource&&self.MediaSource.canConstructInDedicatedWorker){try{Object.defineProperty(self.MediaSource,'canConstructInDedicatedWorker',{value:false,configurable:true,writable:true});}catch(_){}try{Object.defineProperty(self,'MediaSourceHandle',{value:undefined,configurable:true,writable:true});}catch(_){}}}catch(_){}})();`;
					const preamble =
						(workerOptions?.type === 'module'
							? disableWorkerMseShim + fetchShim
							: unhandledRejectionShim + disableWorkerMseShim + fetchShim) +
						'\n';
					const workerBlob = new Blob([preamble, blob], {
						type: blob.type || 'text/javascript',
					});
					const nativeBlobUrl = URL.createObjectURL(workerBlob);
					this.ownedBlobUrls.push(nativeBlobUrl);
					const nativeOpts: WorkerOptions = {};
					if (workerOptions?.type === 'module') nativeOpts.type = 'module';
					if (workerOptions?.name) nativeOpts.name = workerOptions.name;
					const worker = new Worker(nativeBlobUrl, nativeOpts);
					this.nativeWorker = worker;
					if (useProxyPort) {
						const ch = new MessageChannel();
						this.fetchProxyPort = ch.port1;
						const port = ch.port1;
						port.onmessage = (ev) => {
							if (this.terminated) return;
							const msg = ev?.data as
								| {
										id?: number;
										op?: string;
										url?: string;
										importerUrl?: string;
										method?: string;
										headers?: Array<[string, string]>;
										body?: BodyInit | null;
								  }
								| undefined;
							if (!msg || typeof msg.id !== 'number') return;
							const id = msg.id;
							if (msg.op === DYN_IMPORT_OP) {
								if (!effectiveDynLoader) {
									try {
										port.postMessage({
											id,
											error: 'Dynamic module import loader unavailable',
										});
									} catch {
										// Port may already be closed.
									}
									return;
								}
								const base =
									typeof msg.importerUrl === 'string' && msg.importerUrl
										? msg.importerUrl
										: creatorUrl || origin;
								let targetHref = String(msg.url ?? '');
								try {
									const parsed = new URL(targetHref, base);
									if (
										parsed.protocol !== 'http:' &&
										parsed.protocol !== 'https:'
									) {
										port.postMessage({
											id,
											error: `Unsupported dynamic import protocol: ${parsed.protocol}`,
										});
										return;
									}
									targetHref = parsed.href;
								} catch {
									try {
										port.postMessage({
											id,
											error: `Failed to resolve dynamically imported module: ${targetHref}`,
										});
									} catch {
										// Port may already be closed.
									}
									return;
								}
								Promise.resolve()
									.then(() =>
										effectiveDynLoader!(targetHref, (u) => {
											this.ownedBlobUrls.push(u);
										}),
									)
									.then(({ blobUrl, blobMap }) => {
										if (this.terminated) {
											this.revokeOwnedBlobUrls();
											return;
										}
										port.postMessage({ id, blobUrl, blobMap });
									})
									.catch((err) => {
										if (this.terminated) return;
										try {
											port.postMessage({
												id,
												error: err instanceof Error ? err.message : String(err),
											});
										} catch {
											// Port may already be closed.
										}
									});
								return;
							}
							if (!fetchFn) {
								try {
									port.postMessage({
										id,
										error: 'Fetch proxy unavailable',
									});
								} catch {
									// Port may already be closed.
								}
								return;
							}
							const base = creatorUrl || origin;
							let resolvedUrl = String(msg.url ?? '');
							try {
								resolvedUrl = new URL(resolvedUrl, base).href;
							} catch {
								// Keep raw URL string if URL resolution fails.
							}
							const rawMethod =
								typeof msg.method === 'string' && msg.method
									? msg.method
									: msg.method
										? String(msg.method)
										: 'GET';
							let method: string;
							switch (rawMethod) {
								case 'GET':
								case 'POST':
								case 'HEAD':
								case 'PUT':
								case 'DELETE':
								case 'OPTIONS':
								case 'PATCH':
									method = rawMethod;
									break;
								default:
									method = rawMethod.toUpperCase();
									break;
							}
							const init: RequestInit = { method };
							if (Array.isArray(msg.headers) && msg.headers.length > 0) {
								init.headers = msg.headers;
							}
							if (
								msg.body !== null &&
								msg.body !== undefined &&
								method !== 'GET' &&
								method !== 'HEAD'
							) {
								init.body = msg.body;
							}
							Promise.resolve()
								.then(() => fetchFn(resolvedUrl, init))
								.then(async (res) => {
									if (this.terminated) return;
									const body = isNullBodyStatus(res.status)
										? null
										: await res.arrayBuffer();
									if (this.terminated) return;
									const headers: Array<[string, string]> = [];
									res.headers.forEach((value, key) => {
										headers.push([key, value]);
									});
									const responsePayload = {
										id,
										ok: res.ok,
										status: res.status,
										statusText: res.statusText,
										url: res.url || resolvedUrl,
										headers,
										body,
									};
									if (body instanceof ArrayBuffer) {
										port.postMessage(responsePayload, [body]);
									} else {
										port.postMessage(responsePayload);
									}
								})
								.catch((err) => {
									if (this.terminated) return;
									try {
										port.postMessage({
											id,
											error: err instanceof Error ? err.message : String(err),
										});
									} catch {
										// Port may already be closed.
									}
								});
						};
						port.start();
						worker.postMessage({ [FETCH_PORT_MSG_KEY]: true, port: ch.port2 }, [
							ch.port2,
						]);
					}
					worker.onmessage = (ev) => {
						if (this.terminated) return;
						if (
							ev.data &&
							typeof ev.data === 'object' &&
							(ev.data as Record<string, unknown>).__stomp_vdom_internal__ ===
								true
						) {
							return;
						}
						const data = rewriteNativeToVirtual(
							ev.data,
							this.bridgedPorts,
							this.nativeToVirtualPorts,
						);
						const evPorts = ev.ports;
						let bridgedPorts: Array<
							MessagePort | ReturnType<typeof bridgeNativePortToVirtual>
						>;
						if (evPorts && evPorts.length > 0) {
							bridgedPorts = new Array(evPorts.length);
							for (let pi = 0; pi < evPorts.length; pi++) {
								const port = evPorts[pi];
								bridgedPorts[pi] = isNativeMessagePort(port)
									? bridgeNativePortToVirtual(
											port,
											this.bridgedPorts,
											this.nativeToVirtualPorts,
										)
									: port;
							}
						} else {
							bridgedPorts = [];
						}
						const msgEvent = new MessageEvent('message', {
							data,
							origin: ev.origin,
							lastEventId: ev.lastEventId,
							ports: [],
						});
						if (bridgedPorts.length > 0) {
							Object.defineProperty(msgEvent, 'ports', {
								value: Object.freeze(bridgedPorts),
								enumerable: true,
								configurable: true,
							});
						}
						this.dispatchEvent(msgEvent);
					};
					worker.onmessageerror = (ev) => {
						if (this.terminated) return;
						this.dispatchEvent(
							new MessageEvent('messageerror', {
								data: ev.data,
								origin: ev.origin,
							}),
						);
					};
					worker.onerror = (ev) => {
						if (this.terminated) return;
						const errorEvent = new ErrorEvent('error', {
							message: ev.message,
							filename: ev.filename || this.scriptURL,
							lineno: ev.lineno,
							colno: ev.colno,
							error: ev.error,
						});
						this.dispatchErrorEvent(errorEvent, ev.message || ev.error);
					};
				}

				private emitErrorEvent(err: unknown): void {
					const message = err instanceof Error ? err.message : String(err);
					const errorEvent = new ErrorEvent('error', {
						message,
						filename: this.scriptURL,
						error: err,
					});
					this.dispatchErrorEvent(errorEvent, err);
				}

				private dispatchErrorEvent(
					errorEvent: ErrorEvent,
					rawError: unknown,
				): void {
					const hadHandler =
						this.onerrorHandler !== null || this.errorListeners.size > 0;
					this.dispatchEvent(errorEvent);
					for (const [listener, meta] of this.errorListeners) {
						if (meta.once) {
							if (meta.signal && meta.onAbort) {
								meta.signal.removeEventListener('abort', meta.onAbort);
							}
							this.errorListeners.delete(listener);
						}
					}
					if (
						!hadHandler &&
						typeof console !== 'undefined' &&
						typeof console.error === 'function'
					) {
						console.error(
							`[NativeNestedWorker] unhandled worker error (${this.scriptURL}):`,
							rawError || errorEvent,
						);
					}
				}

				private revokeOwnedBlobUrls(): void {
					const urls = this.ownedBlobUrls.splice(0);
					for (const u of urls) {
						try {
							URL.revokeObjectURL(u);
						} catch {
							// Ignore revoke errors.
						}
					}
				}

				override addEventListener(
					type: string,
					listener: EventListenerOrEventListenerObject | null,
					options?: boolean | AddEventListenerOptions,
				): void {
					if (type === 'error' && listener) {
						const opts =
							options && typeof options === 'object' ? options : undefined;
						const signal = opts?.signal;
						if (signal?.aborted) return;
						const prev = this.errorListeners.get(listener);
						if (!prev) {
							const meta: {
								once: boolean;
								signal?: AbortSignal;
								onAbort?: () => void;
							} = {
								once: Boolean(opts?.once),
							};
							if (signal) {
								const onAbort = () => {
									this.errorListeners.delete(listener);
								};
								meta.signal = signal;
								meta.onAbort = onAbort;
								signal.addEventListener('abort', onAbort, { once: true });
							}
							this.errorListeners.set(listener, meta);
						}
					}
					super.addEventListener(type, listener, options);
				}

				override removeEventListener(
					type: string,
					listener: EventListenerOrEventListenerObject | null,
					options?: boolean | EventListenerOptions,
				): void {
					if (type === 'error' && listener) {
						const prev = this.errorListeners.get(listener);
						if (prev) {
							if (prev.signal && prev.onAbort) {
								prev.signal.removeEventListener('abort', prev.onAbort);
							}
							this.errorListeners.delete(listener);
						}
					}
					super.removeEventListener(type, listener, options);
				}

				get onmessage(): ((ev: MessageEvent) => void) | null {
					return this.onmessageHandler;
				}
				set onmessage(fn: ((ev: MessageEvent) => void) | null) {
					if (this.onmessageHandler) {
						this.removeEventListener(
							'message',
							this.onmessageHandler as EventListener,
						);
					}
					this.onmessageHandler = typeof fn === 'function' ? fn : null;
					if (this.onmessageHandler) {
						this.addEventListener(
							'message',
							this.onmessageHandler as EventListener,
						);
					}
				}

				get onmessageerror(): ((ev: MessageEvent) => void) | null {
					return this.onmessageerrorHandler;
				}
				set onmessageerror(fn: ((ev: MessageEvent) => void) | null) {
					if (this.onmessageerrorHandler) {
						this.removeEventListener(
							'messageerror',
							this.onmessageerrorHandler as EventListener,
						);
					}
					this.onmessageerrorHandler = typeof fn === 'function' ? fn : null;
					if (this.onmessageerrorHandler) {
						this.addEventListener(
							'messageerror',
							this.onmessageerrorHandler as EventListener,
						);
					}
				}

				get onerror(): ((ev: ErrorEvent) => void) | null {
					return this.onerrorHandler;
				}
				set onerror(fn: ((ev: ErrorEvent) => void) | null) {
					if (this.onerrorHandler) {
						this.removeEventListener(
							'error',
							this.onerrorHandler as EventListener,
						);
					}
					this.onerrorHandler = typeof fn === 'function' ? fn : null;
					if (this.onerrorHandler) {
						this.addEventListener(
							'error',
							this.onerrorHandler as EventListener,
						);
					}
				}

				postMessage(data: unknown, transfer?: unknown): void {
					if (this.terminated) return;
					if (!this.nativeWorker) {
						this.pendingPosts.push({ data, transfer });
						return;
					}
					this.deliverPostMessage(data, transfer);
				}

				private deliverPostMessage(data: unknown, transfer?: unknown): void {
					const worker = this.nativeWorker;
					if (this.terminated || !worker) return;
					const nativeTransfers: Transferable[] = [];
					const payload = rewriteVirtualToNative(
						data,
						this.bridgedPorts,
						this.nativeToVirtualPorts,
						nativeTransfers,
					);
					const rawList = Array.isArray(transfer)
						? transfer
						: transfer &&
							  typeof transfer === 'object' &&
							  Array.isArray((transfer as { transfer?: unknown[] }).transfer)
							? ((transfer as { transfer: unknown[] }).transfer ?? [])
							: [];
					for (const item of rawList) {
						if (isVirtualPortLike(item)) {
							bridgeVirtualPortToNative(
								item,
								this.bridgedPorts,
								this.nativeToVirtualPorts,
								nativeTransfers,
							);
						} else if (isWorkerOffscreenCanvasLike(item)) {
							const native = item.getNativeOffscreen();
							if (
								native &&
								typeof native === 'object' &&
								!nativeTransfers.includes(native as Transferable)
							) {
								nativeTransfers.push(native as Transferable);
							}
						} else if (item && typeof item === 'object') {
							if (!nativeTransfers.includes(item as Transferable)) {
								nativeTransfers.push(item as Transferable);
							}
						}
					}
					if (nativeTransfers.length > 0) {
						worker.postMessage(payload, nativeTransfers);
						markTransferredPorts(nativeTransfers);
					} else {
						worker.postMessage(payload);
					}
				}

				terminate(): void {
					if (this.terminated) return;
					this.terminated = true;
					this.pendingPosts.length = 0;
					activeWorkers?.delete(this as unknown as VirtualWorker);
					if (this.fetchProxyPort) {
						try {
							this.fetchProxyPort.onmessage = null;
							this.fetchProxyPort.close();
						} catch {
							// Ignore close errors during teardown.
						}
						this.fetchProxyPort = null;
					}
					const cleanups = portBridgeCleanups.get(this.bridgedPorts);
					if (cleanups) {
						portBridgeCleanups.delete(this.bridgedPorts);
						for (const cleanup of cleanups) {
							cleanup();
						}
					}
					this.bridgedPorts.clear();
					this.nativeToVirtualPorts.clear();
					for (const meta of this.errorListeners.values()) {
						if (meta.signal && meta.onAbort) {
							meta.signal.removeEventListener('abort', meta.onAbort);
						}
					}
					this.errorListeners.clear();
					const worker = this.nativeWorker;
					this.nativeWorker = null;
					try {
						worker?.terminate();
					} catch {
						// Ignore worker termination errors during teardown.
					} finally {
						this.revokeOwnedBlobUrls();
					}
				}
			}

			const buildHttpModuleWorkerBlobs = async (
				entryUrl: string,
				loader: (url: string) => string | Promise<string>,
			): Promise<HttpModuleWorkerBundle> => {
				const graph = createDynamicModuleGraph(loader);
				await graph.fetchGraphFrom(entryUrl, MAX_NATIVE_MODULE_WORKER_GRAPH);

				const extraBlobUrls: string[] = [];
				const preResolved: Record<string, string> = Object.create(null);
				const visiting = new Set<string>();

				try {
					const entryBlob = graph.materialize(
						entryUrl,
						visiting,
						extraBlobUrls,
						preResolved,
					);
					return {
						entryBlob,
						extraBlobUrls,
						preResolved,
						loadDynamicModule: graph.loadDynamicModule,
					};
				} catch (err) {
					for (const u of extraBlobUrls) {
						try {
							URL.revokeObjectURL(u);
						} catch {
							// Ignore revoke errors on cleanup.
						}
					}
					throw err;
				}
			};

			class ScopedWorker extends VirtualWorker {
				constructor(
					scriptURL: string | URL,
					workerOptions?: VirtualWorkerOptions,
				) {
					const urlStr = String(scriptURL);
					const baseScriptLoader =
						workerOptions?.scriptLoader ?? defaultScriptLoader;
					let urlWs = 0;
					while (urlWs < urlStr.length && urlStr.charCodeAt(urlWs) <= 32)
						urlWs++;
					const isBlobUrl =
						(urlStr.length - urlWs >= 5 &&
							(urlStr.charCodeAt(urlWs) | 32) === 98 &&
							(urlStr.charCodeAt(urlWs + 1) | 32) === 108 &&
							(urlStr.charCodeAt(urlWs + 2) | 32) === 111 &&
							(urlStr.charCodeAt(urlWs + 3) | 32) === 98 &&
							urlStr.charCodeAt(urlWs + 4) === 58) ||
						(urlWs < urlStr.length &&
							urlStr.charCodeAt(urlWs) > 127 &&
							urlStr.trim().toLowerCase().startsWith('blob:'));
					if (canUseNativeNestedWorker && isBlobUrl) {
						const resolveBlob =
							workerOptions?.resolveBlobUrl ?? options.resolveBlobUrl;
						const blob = resolveBlob?.(urlStr);
						if (blob) {
							try {
								const wrapper = new NativeNestedWorkerWrapper(
									urlStr,
									blob,
									workerOptions,
									workerOptions?.fetchFn ?? options.fetchFn,
									getCurrentUrl(),
								);
								if (!activeWorkers) activeWorkers = new Set();
								activeWorkers.add(wrapper as unknown as VirtualWorker);
								return wrapper as unknown as ScopedWorker;
							} catch (err) {
								if (
									typeof console !== 'undefined' &&
									typeof console.error === 'function'
								) {
									console.error(
										`[ScopedWorker] native nested Worker failed for ${urlStr}, falling back to VirtualWorker:`,
										err,
									);
								}
								// Fall back to VirtualWorker when native nested Worker is blocked.
							}
						}
					}
					if (
						canUseNativeNestedWorker &&
						workerOptions?.type === 'module' &&
						!workerOptions?.executor &&
						workerOptions?.scriptSource === undefined &&
						typeof baseScriptLoader === 'function'
					) {
						const creatorOrigin = workerOptions?.origin ?? origin;
						let resolvedUrl: URL | null = null;
						try {
							resolvedUrl = new URL(urlStr, getCurrentUrl());
						} catch {
							// Invalid URL falls through to VirtualWorker.
						}
						if (
							resolvedUrl &&
							(resolvedUrl.protocol === 'http:' ||
								resolvedUrl.protocol === 'https:')
						) {
							if (resolvedUrl.origin !== creatorOrigin) {
								const err =
									typeof DOMException === 'function'
										? new DOMException(
												`Failed to construct 'Worker': Script at '${resolvedUrl.href}' cannot be accessed from origin '${creatorOrigin}'.`,
												'SecurityError',
											)
										: Object.assign(
												new Error(
													`Failed to construct 'Worker': Script at '${resolvedUrl.href}' cannot be accessed from origin '${creatorOrigin}'.`,
												),
												{ name: 'SecurityError' },
											);
								throw err;
							}
							try {
								const entryHref = resolvedUrl.href;
								const wrapper = new NativeNestedWorkerWrapper(
									entryHref,
									() => buildHttpModuleWorkerBlobs(entryHref, baseScriptLoader),
									workerOptions,
									workerOptions?.fetchFn ?? options.fetchFn,
									entryHref,
								);
								if (!activeWorkers) activeWorkers = new Set();
								activeWorkers.add(wrapper as unknown as VirtualWorker);
								return wrapper as unknown as ScopedWorker;
							} catch (err) {
								if (
									typeof console !== 'undefined' &&
									typeof console.error === 'function'
								) {
									console.error(
										`[ScopedWorker] native nested module Worker failed for ${urlStr}, falling back to VirtualWorker:`,
										err,
									);
								}
								// Fall back to VirtualWorker when native nested module Worker is blocked.
							}
						}
					}
					const baseSyncScriptLoader =
						workerOptions?.syncScriptLoader ?? options.syncScriptLoader;
					const resolveBlob =
						workerOptions?.resolveBlobUrl ?? options.resolveBlobUrl;
					let effectiveScriptLoader = baseScriptLoader;
					let effectiveSyncScriptLoader = baseSyncScriptLoader;
					let effectiveResolveBlobUrl = resolveBlob;
					const isClassicWithoutSyncLoader =
						workerOptions?.type !== 'module' &&
						!workerOptions?.scriptSource &&
						typeof baseScriptLoader === 'function' &&
						typeof baseSyncScriptLoader !== 'function';
					if (isClassicWithoutSyncLoader) {
						let parsedUrl: URL | null;
						try {
							parsedUrl = new URL(urlStr, getCurrentUrl());
						} catch {
							parsedUrl = null;
						}
						const isHttpUrl =
							parsedUrl !== null &&
							(parsedUrl.protocol === 'http:' ||
								parsedUrl.protocol === 'https:');
						const pinnedBlob =
							parsedUrl !== null && parsedUrl.protocol === 'blob:'
								? resolveBlob?.(parsedUrl.href)
								: undefined;
						if (isHttpUrl || pinnedBlob) {
							const prefetchedChunks = new Map<string, string>();
							const blobEntryHref = pinnedBlob ? parsedUrl!.href : null;
							// When we pin the blob here, omit resolveBlobUrl from super()
							// so VirtualWorker loads through effectiveScriptLoader and
							// prefetches any statically referenced importScripts() URLs.
							if (pinnedBlob) {
								effectiveResolveBlobUrl = undefined;
							}
							effectiveScriptLoader = async (
								targetUrl: string,
							): Promise<string> => {
								const source =
									pinnedBlob && targetUrl === blobEntryHref
										? await pinnedBlob.text()
										: await baseScriptLoader(targetUrl);
								if (
									typeof source === 'string' &&
									source.includes('importScripts')
								) {
									const seen = new Set<string>([targetUrl]);
									let frontier = discoverClassicWorkerImportScripts(
										source,
										targetUrl,
									).filter((u) => !seen.has(u));
									while (
										frontier.length > 0 &&
										prefetchedChunks.size < MAX_PREFETCHED_IMPORT_SCRIPTS
									) {
										const remaining =
											MAX_PREFETCHED_IMPORT_SCRIPTS - prefetchedChunks.size;
										const batch = frontier.slice(0, remaining);
										for (const u of batch) seen.add(u);
										const nextFrontier: string[] = [];
										await Promise.all(
											batch.map(async (chunkUrl) => {
												try {
													const chunkSource = await baseScriptLoader(chunkUrl);
													if (typeof chunkSource === 'string') {
														prefetchedChunks.set(chunkUrl, chunkSource);
														if (chunkSource.includes('importScripts')) {
															for (const nested of discoverClassicWorkerImportScripts(
																chunkSource,
																chunkUrl,
															)) {
																if (!seen.has(nested)) {
																	nextFrontier.push(nested);
																}
															}
														}
													}
												} catch {
													// Best-effort prefetch; missing chunk throws NetworkError if actually imported.
												}
											}),
										);
										frontier = nextFrontier;
									}
								}
								return source;
							};
							effectiveSyncScriptLoader = (resolvedUrl: string): string => {
								const cached = prefetchedChunks.get(resolvedUrl);
								if (cached !== undefined) return cached;
								const err = new Error(
									`loader is asynchronous and script was not pre-fetched`,
								);
								err.name = 'NetworkError';
								throw err;
							};
						}
					}
					super(scriptURL, {
						...workerOptions,
						origin: workerOptions?.origin ?? origin,
						scriptLoader: effectiveScriptLoader,
						syncScriptLoader: effectiveSyncScriptLoader,
						resolveBlobUrl: effectiveResolveBlobUrl,
						navigatorSnapshot:
							workerOptions?.navigatorSnapshot ??
							options.getNavigatorSnapshot?.(),
						fetchFn: workerOptions?.fetchFn ?? options.fetchFn,
					});
					if (!activeWorkers) activeWorkers = new Set();
					activeWorkers.add(this);
				}

				override terminate(): void {
					activeWorkers?.delete(this);
					VirtualWorker.prototype.terminate.call(this);
				}
			}
			markNativePrototype(ScopedWorker, 'Worker');
			return ScopedWorker;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'SharedWorker',
		() => {
			const defaultScriptLoader = getDefaultScriptLoader();
			class ScopedSharedWorker extends VirtualSharedWorker {
				constructor(
					scriptURL: string | URL,
					workerOptions?: VirtualSharedWorkerOptions & {
						resolveBlobUrl?: (url: string) => Blob | undefined;
						navigatorSnapshot?: Record<string, unknown>;
						fetchFn?: typeof fetch;
					},
				) {
					const registry =
						workerOptions?.registry ??
						options.sharedWorkerRegistry ??
						(ownedSharedWorkerRegistry ??= new SharedWorkerRegistry());
					const forwardedOptions = {
						...workerOptions,
						origin: workerOptions?.origin ?? origin,
						registry,
						scriptLoader: workerOptions?.scriptLoader ?? defaultScriptLoader,
						resolveBlobUrl:
							workerOptions?.resolveBlobUrl ?? options.resolveBlobUrl,
						navigatorSnapshot:
							workerOptions?.navigatorSnapshot ??
							options.getNavigatorSnapshot?.(),
						fetchFn: workerOptions?.fetchFn ?? options.fetchFn,
					};
					super(scriptURL, forwardedOptions as VirtualSharedWorkerOptions);
				}
			}
			markNativePrototype(ScopedSharedWorker, 'SharedWorker');
			return ScopedSharedWorker;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'MessageChannel',
		() => {
			markNativePrototype(VirtualMessageChannel, 'MessageChannel');
			return VirtualMessageChannel;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'MessagePort',
		() => {
			markNativePrototype(VirtualMessagePort, 'MessagePort');
			return VirtualMessagePort;
		},
		installed,
	);

	// WebAudio APIs
	defineLazyProperty(target, 'AudioContext', getAudioContextCtor, installed);
	defineLazyProperty(
		target,
		'webkitAudioContext',
		getAudioContextCtor,
		installed,
	);
	defineLazyProperty(
		target,
		'OfflineAudioContext',
		() => {
			markNativePrototype(VirtualOfflineAudioContext, 'OfflineAudioContext');
			return VirtualOfflineAudioContext;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'AudioBuffer',
		() => {
			markNativePrototype(VirtualAudioBuffer, 'AudioBuffer');
			return VirtualAudioBuffer;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'GainNode',
		() => {
			markNativePrototype(VirtualGainNode, 'GainNode');
			return VirtualGainNode;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'OscillatorNode',
		() => {
			markNativePrototype(VirtualOscillatorNode, 'OscillatorNode');
			return VirtualOscillatorNode;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'AnalyserNode',
		() => {
			markNativePrototype(VirtualAnalyserNode, 'AnalyserNode');
			return VirtualAnalyserNode;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'BiquadFilterNode',
		() => {
			markNativePrototype(VirtualBiquadFilterNode, 'BiquadFilterNode');
			return VirtualBiquadFilterNode;
		},
		installed,
	);

	// WebRTC and MediaStream APIs
	defineLazyProperty(
		target,
		'RTCPeerConnection',
		() => {
			class ScopedRTCPeerConnection extends VirtualRTCPeerConnection {
				constructor(configuration?: VirtualRTCConfiguration) {
					const signalingContext =
						configuration?.signalingContext ??
						options.signalingContext ??
						(ownedSignalingContext ??= new VirtualRTCSignalingContext());
					super({
						...configuration,
						signalingContext,
					});
					if (!activePeerConnections) activePeerConnections = new Set();
					activePeerConnections.add(this);
				}

				override close(): void {
					activePeerConnections?.delete(this);
					VirtualRTCPeerConnection.prototype.close.call(this);
				}
			}
			markNativePrototype(ScopedRTCPeerConnection, 'RTCPeerConnection');
			return ScopedRTCPeerConnection;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'RTCSessionDescription',
		() => {
			markNativePrototype(
				VirtualRTCSessionDescription,
				'RTCSessionDescription',
			);
			return VirtualRTCSessionDescription;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'RTCIceCandidate',
		() => {
			markNativePrototype(VirtualRTCIceCandidate, 'RTCIceCandidate');
			return VirtualRTCIceCandidate;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'RTCDataChannel',
		() => {
			markNativePrototype(VirtualRTCDataChannel, 'RTCDataChannel');
			return VirtualRTCDataChannel;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'MediaStream',
		() => {
			markNativePrototype(VirtualMediaStream, 'MediaStream');
			return VirtualMediaStream;
		},
		installed,
	);
	defineLazyProperty(
		target,
		'MediaStreamTrack',
		() => {
			markNativePrototype(VirtualMediaStreamTrack, 'MediaStreamTrack');
			return VirtualMediaStreamTrack;
		},
		installed,
	);

	// Navigator extensions (permissions, locks)
	const nav = target.navigator;
	if (nav !== null && typeof nav === 'object') {
		const navObj = nav as Record<string, unknown>;
		defineLazyProperty(
			navObj,
			'permissions',
			() => {
				markNativePrototype(VirtualPermissions, 'Permissions');
				return new VirtualPermissions(origin, {
					initialStates: options.initialPermissions,
				});
			},
			installed,
		);
		defineLazyProperty(
			navObj,
			'locks',
			() => {
				markNativePrototype(VirtualLockManager, 'LockManager');
				return new VirtualLockManager(origin, {
					registry: options.lockRegistry,
				});
			},
			installed,
		);
	}

	return {
		dispose(): void {
			if (disposed) return;
			disposed = true;

			if (activeWorkers) {
				const workers = new Array<
					typeof activeWorkers extends Set<infer T> ? T : never
				>(activeWorkers.size);
				let idx = 0;
				for (const worker of activeWorkers) workers[idx++] = worker;
				for (let i = 0; i < workers.length; i++) {
					try {
						workers[i].terminate();
					} catch {
						// Ignore worker termination errors during teardown.
					}
				}
				activeWorkers.clear();
				activeWorkers = null;
			}

			if (ownedSharedWorkerRegistry) {
				try {
					ownedSharedWorkerRegistry.terminateAll();
				} catch {
					// Ignore shared worker termination errors during teardown.
				}
				ownedSharedWorkerRegistry = null;
			}

			if (activeAudioContexts) {
				const ctxs = new Array<
					typeof activeAudioContexts extends Set<infer T> ? T : never
				>(activeAudioContexts.size);
				let idx = 0;
				for (const ctx of activeAudioContexts) ctxs[idx++] = ctx;
				for (let i = 0; i < ctxs.length; i++) {
					try {
						const result = ctxs[i].close();
						if (result && typeof result.catch === 'function') {
							result.catch(() => {});
						}
					} catch {
						// Ignore audio context close errors during teardown.
					}
				}
				activeAudioContexts.clear();
				activeAudioContexts = null;
			}

			if (activePeerConnections) {
				const pcs = new Array<
					typeof activePeerConnections extends Set<infer T> ? T : never
				>(activePeerConnections.size);
				let idx = 0;
				for (const pc of activePeerConnections) pcs[idx++] = pc;
				for (let i = 0; i < pcs.length; i++) {
					try {
						pcs[i].close();
					} catch {
						// Ignore peer connection close errors during teardown.
					}
				}
				activePeerConnections.clear();
				activePeerConnections = null;
			}

			ownedSignalingContext = null;

			for (let i = installed.length - 1; i >= 0; i--) {
				const { obj, key, previous } = installed[i];
				try {
					if (previous) {
						Object.defineProperty(obj, key, previous);
					} else {
						delete obj[key];
					}
				} catch {
					// Ignore non-configurable properties during teardown.
				}
			}
			installed.length = 0;
		},
	};
}
