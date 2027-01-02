// Portable standalone JavaScript rewriter entry point (`@sysce/stomp/rewriter`).
// Decoupled from STomp's ServiceWorker, DOM, StompURL, Config, and `self.__stomp*`
// globals so it runs inside plain Web Workers, browsers, and Node.js (>=22).

import {
	compileModule,
	compileModuleSync,
	memberInstance,
	type BufferInstance,
	type ModuleSource,
} from '../wasm/module';
import {
	buildSourceMapV3,
	inlineSourceMapComment,
	type SourceMapV3,
} from './sourceMap';

export type { ModuleSource } from '../wasm/module';
export type { SourceMapV3 } from './sourceMap';

const REVISION = '22';

const FLAG_MODULE = 2;
const FLAG_HOLDER = 4;
const FLAG_PARAMS = 8;
const FLAG_META = 16;
const FLAG_REVISION = 32;
const FLAG_PARSES = 64;
const FLAG_SINGLE = 128;
const FLAG_APART = 1024;
const FLAG_LINK = 2048;

const ROUTE_IMPORT = 1;
const ROUTE_SOURCE_MAP = 2;

const DEFAULT_MEMORY_LIMIT = 64 * 1024 * 1024;

export interface RewriterNames {
	/** Access helper property name on global/Number.prototype (default: `$s$j`) */
	access?: string;
	/** Client identifier name (default: `$P$s`) */
	client?: string;
	/** Expression used to reach the runtime helper API (default: `0..<access>`) */
	api?: string;
	/** Stand-in marker property for location/eval (default: `$s$L`) */
	globalProxy?: string;
	/** Stand-in name marker property (default: `$s$N`) */
	globalName?: string;
	/** Temporary parameter names `[target, prop, value]` (default: `['t$t', 't$p', 't$v']`) */
	temps?: [target: string, prop: string, value: string];
}

export interface RewriterPasses {
	/** Rewrite static `import`/`export ... from` and dynamic `import()` (default: true) */
	imports?: boolean;
	/** Also pass bare ESM specifiers (`import "pkg"`) to `resolveImport` (default: false) */
	bareImports?: boolean;
	/** Route bare reads/writes/refs and static member accesses of `routedGlobals` (default: true) */
	globals?: boolean;
	/** Rewrite direct `eval(...)` calls (default: true) */
	eval?: boolean;
	/** Rewrite `postMessage` calls/reads and `with` scoping (default: true) */
	postMessage?: boolean;
	/** Rewrite computed/index member access, `super`, `in`, spreads, destructuring (default: true) */
	memberAccess?: boolean;
	/** Insert `/*key.start.len*\/` marks on functions/methods/arrows (default: true) */
	functionMarks?: boolean;
	/** Strip `debugger;` statements (default: true) */
	stripDebugger?: boolean;
	/** Rewrite unshadowed CommonJS `require` references to `<api>.require` (default: false) */
	cjs?: boolean;
	/** Rewrite `import.meta` to `<api>.meta(url)` (default: false) */
	importMeta?: boolean;
	/**
	 * Guard routed global reads and `typeof` with `typeof x < "u" ? x : void 0`
	 * so undeclared host globals (such as `process`, `Buffer`, or `window` in a
	 * Web Worker) never throw ReferenceError. Defaults to `true` when
	 * `routedGlobals` is provided, else `false`.
	 */
	safeGlobals?: boolean;
}

export interface ImportResolveMeta {
	moduleType?: string;
	url?: string;
}

export interface RewriterOptions {
	names?: RewriterNames;
	/** Global identifiers routed through `<api>.get` / `<api>.set1` (default: `['eval', 'location', 'top', client]`) */
	routedGlobals?: string[];
	passes?: RewriterPasses;
	/** Maximum WASM linear memory in bytes before recycling the instance (default: 64 MiB) */
	memoryLimit?: number;
	/** Resolve static ESM `import`/`export ... from` specifiers; return null to keep original */
	resolveImport?: (specifier: string, meta: ImportResolveMeta) => string | null;
	/** Resolve `//# sourceMappingURL=...` directives; return null to keep original */
	resolveSourceMap?: (url: string) => string | null;
}

export interface RewriteOptions {
	/** Source URL used for dynamic `import()` base resolution and `resolveImport` metadata */
	url?: string;
	/** Parse and rewrite as an ES module (default: false) */
	module?: boolean;
	/** Code inserted after directive prologue / hashbang */
	preamble?: string;
	/** Embed the original source holder statement (`FLAG_HOLDER`, default: false) */
	embedSource?: boolean;
	/** Emit a SourceMap v3: `true` / `'external'` returns `{ map }`, `'inline'` also appends `//# sourceMappingURL=data:...` */
	sourceMap?: boolean | 'external' | 'inline';
	/** Source filename placed in `map.sources[0]` (defaults to `url` or `'input.js'`) */
	sourceFile?: string;
	/** Generated filename placed in `map.file` */
	file?: string;
	/** Optional `sourceRoot` placed in the generated SourceMap v3 */
	sourceRoot?: string;
	/** Include `sourcesContent` in the generated SourceMap v3 (default: true) */
	includeSourcesContent?: boolean;
	/** Per-call override for `resolveImport` */
	resolveImport?: RewriterOptions['resolveImport'];
	/** Per-call override for `resolveSourceMap` */
	resolveSourceMap?: RewriterOptions['resolveSourceMap'];
}

export interface RewriteResult {
	code: string;
	map?: SourceMapV3;
	marks: number;
	key: string;
}

export interface JsRewriter {
	/** Rewrite a JavaScript source string and optionally return a SourceMap v3 */
	rewrite(code: string, options?: RewriteOptions): RewriteResult;
	/** Rewrite UTF-8 JavaScript bytes directly */
	rewriteBytes(bytes: Uint8Array, options?: RewriteOptions): Uint8Array;
	/** Check whether `code` parses as valid JS (or as a single expression when `singleExpression` is true) */
	parses(code: string, singleExpression?: boolean): boolean;
	/** Merge an import cycle of ES modules into one merged module plus facades, or null on failure */
	link(modules: string[]): string[] | null;
	/** Release the underlying WASM instance */
	dispose(): void;
}

function buildConfigText(options: RewriterOptions): string {
	const lines: string[] = [];
	const names = options.names;
	if (names?.access !== undefined) lines.push(`access\t${names.access}`);
	if (names?.client !== undefined) lines.push(`client\t${names.client}`);
	if (names?.api !== undefined) lines.push(`api\t${names.api}`);
	if (names?.globalProxy !== undefined)
		lines.push(`globalProxy\t${names.globalProxy}`);
	if (names?.globalName !== undefined)
		lines.push(`globalName\t${names.globalName}`);
	if (names?.temps) {
		lines.push(`tempTarget\t${names.temps[0]}`);
		lines.push(`tempProp\t${names.temps[1]}`);
		lines.push(`tempValue\t${names.temps[2]}`);
	}
	if (options.routedGlobals !== undefined) {
		lines.push(`routed\t${options.routedGlobals.join(',')}`);
	}
	const passes = options.passes;
	if (passes) {
		const add = (key: string, val: boolean | undefined) => {
			if (val !== undefined) lines.push(`pass.${key}\t${val ? '1' : '0'}`);
		};
		add('imports', passes.imports);
		add('bareImports', passes.bareImports);
		add('globals', passes.globals);
		add('eval', passes.eval);
		add('postMessage', passes.postMessage);
		add('memberAccess', passes.memberAccess);
		add('functionMarks', passes.functionMarks);
		add('stripDebugger', passes.stripDebugger);
		add('cjs', passes.cjs);
		add('importMeta', passes.importMeta);
		add(
			'safeGlobals',
			passes.safeGlobals ??
				(options.routedGlobals !== undefined ? true : undefined),
		);
	} else if (options.routedGlobals !== undefined) {
		lines.push('pass.safeGlobals\t1');
	}
	return lines.join('\n');
}

const ANY_SURROGATE = /[\uD800-\uDFFF]/;
const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const identity = (out: string) => out;

function substituteLoneSurrogates(script: string): {
	text: string;
	restore: (out: string) => string;
} {
	// Fast path: 99.9% of scripts contain no UTF-16 surrogate code units at all.
	// A simple character-class scan avoids V8's lookbehind/lookahead engine.
	if (!ANY_SURROGATE.test(script)) {
		return { text: script, restore: identity };
	}
	if (!LONE_SURROGATE.test(script)) {
		LONE_SURROGATE.lastIndex = 0;
		return { text: script, restore: identity };
	}
	LONE_SURROGATE.lastIndex = 0;
	const toStandIn = new Map<string, string>();
	const fromStandIn = new Map<string, string>();
	let nextCode = 0xe000;
	const text = script.replace(LONE_SURROGATE, (unit) => {
		let sub = toStandIn.get(unit);
		if (!sub) {
			while (
				nextCode <= 0xf8ff &&
				script.includes(String.fromCharCode(nextCode))
			) {
				nextCode++;
			}
			if (nextCode > 0xf8ff) return unit;
			sub = String.fromCharCode(nextCode++);
			toStandIn.set(unit, sub);
			fromStandIn.set(sub, unit);
		}
		return sub;
	});
	if (!fromStandIn.size) return { text: script, restore: (out) => out };
	if (fromStandIn.size === 1) {
		const entry = fromStandIn.entries().next().value!;
		const k = entry[0];
		const v = entry[1];
		return {
			text,
			restore: (out) => out.replaceAll(k, v),
		};
	}
	const restoreRe = new RegExp(
		`[${Array.from(fromStandIn.keys()).join('')}]`,
		'g',
	);
	return {
		text,
		restore: (out) => out.replace(restoreRe, (ch) => fromStandIn.get(ch) ?? ch),
	};
}

class StandaloneJsRewriter implements JsRewriter {
	private module: WebAssembly.Module;
	private options: RewriterOptions;
	private configText: string;
	private hasMarks: boolean;
	private memoryLimit: number;
	private instance: BufferInstance | null = null;
	private activeRoute: ((kind: number, text: string) => string | null) | null =
		null;

	constructor(module: WebAssembly.Module, options: RewriterOptions = {}) {
		this.module = module;
		this.options = options;
		this.configText = buildConfigText(options);
		this.hasMarks = options.passes?.functionMarks !== false;
		this.memoryLimit = options.memoryLimit ?? DEFAULT_MEMORY_LIMIT;
		const inst = this.acquire();
		const rev = inst.call('', FLAG_REVISION);
		if ('status' in rev || rev.output !== REVISION) {
			throw new Error(
				`@sysce/stomp/rewriter: core.wasm revision mismatch (expected ${REVISION}, got ${'status' in rev ? `status ${rev.status}` : rev.output})`,
			);
		}
	}

	private acquire(): BufferInstance {
		if (!this.instance) {
			const inst = memberInstance(this.module, 'rewriter', (kind, text) =>
				this.activeRoute ? this.activeRoute(kind, text) : null,
			);
			if (this.configText) {
				inst.configure(this.configText);
			}
			this.instance = inst;
		}
		return this.instance;
	}

	private recycleIfLarge(inst: BufferInstance) {
		if (inst.memoryBytes > this.memoryLimit) {
			this.instance = null;
		}
	}

	private makeRoute(
		options?: RewriteOptions,
	): (kind: number, text: string) => string | null {
		const resolveImport =
			options?.resolveImport ?? this.options.resolveImport ?? null;
		const resolveSourceMap =
			options?.resolveSourceMap ?? this.options.resolveSourceMap ?? null;
		const url = options?.url;
		return (kind: number, text: string): string | null => {
			if (kind === ROUTE_IMPORT) {
				const colon = text.indexOf(':');
				if (colon < 0) return null;
				let typeLen = 0;
				if (colon === 1) {
					const c0 = text.charCodeAt(0);
					typeLen = c0 >= 48 && c0 <= 57 ? c0 - 48 : Number(text.slice(0, colon));
				} else if (colon > 0 && colon <= 15) {
					let isInt = true;
					for (let ti = 0; ti < colon; ti++) {
						const tc = text.charCodeAt(ti);
						if (tc < 48 || tc > 57) {
							isInt = false;
							break;
						}
						typeLen = typeLen * 10 + (tc - 48);
					}
					if (!isInt) typeLen = Number(text.slice(0, colon));
				} else {
					typeLen = Number(text.slice(0, colon));
				}
				const moduleType =
					typeLen > 0 ? text.slice(colon + 1, colon + 1 + typeLen) : undefined;
				const specifier = text.slice(colon + 1 + typeLen);
				if (!resolveImport) return specifier;
				return resolveImport(specifier, { moduleType, url }) ?? specifier;
			}
			if (kind === ROUTE_SOURCE_MAP) {
				if (!resolveSourceMap) return text;
				return resolveSourceMap(text) ?? text;
			}
			return null;
		};
	}

	rewrite(code: string, options: RewriteOptions = {}): RewriteResult {
		const inst = this.acquire();
		const { text: safeCode, restore } = substituteLoneSurrogates(code);
		const url = options.url ?? '';
		const pre = options.preamble ?? '';
		const wantMap = Boolean(options.sourceMap);
		let flags = 0;
		if (options.module) flags |= FLAG_MODULE;
		if (options.embedSource) flags |= FLAG_HOLDER;
		if (wantMap) flags |= FLAG_APART;

		this.activeRoute = this.makeRoute(options);
		try {
			if (url !== '' || pre !== '') {
				const paramStatus = inst.call(`${url}\n\n\n${pre}`, FLAG_PARAMS);
				if ('status' in paramStatus) {
					throw new Error(
						`@sysce/stomp/rewriter: invalid rewrite params (status ${paramStatus.status})`,
					);
				}
			}
			const res = inst.call(safeCode, flags);
			if ('status' in res) {
				// Invalid JS (status 7) or parse failure (status 4): return input unchanged.
				if (res.status === 7 || res.status === 4) {
					return { code, marks: 0, key: '' };
				}
				throw new Error(
					`@sysce/stomp/rewriter: rewrite failed (status ${res.status})`,
				);
			}
			let marks = 0;
			let key = '';
			let apartMap = '';
			if (wantMap || this.hasMarks) {
				const meta = inst.call('', FLAG_META);
				if (!('status' in meta)) {
					const raw = meta.output;
					const t1 = raw.indexOf('\t');
					if (t1 === -1) {
						marks = Number(raw || 0);
					} else {
						marks = Number(raw.slice(0, t1) || 0);
						const t2 = raw.indexOf('\t', t1 + 1);
						if (t2 === -1) {
							key = raw.slice(t1 + 1);
						} else {
							key = raw.slice(t1 + 1, t2);
							apartMap = raw.slice(t2 + 1);
						}
					}
				}
			}

			let outCode = restore(res.output);
			let map: SourceMapV3 | undefined;
			if (wantMap && apartMap) {
				map = buildSourceMapV3(code, outCode, apartMap, {
					file: options.file,
					sourceRoot: options.sourceRoot,
					sourceFile: options.sourceFile ?? (url || 'input.js'),
					includeSourcesContent: options.includeSourcesContent,
				});
				if (options.sourceMap === 'inline') {
					outCode += inlineSourceMapComment(map);
				}
			}
			return { code: outCode, map, marks, key };
		} finally {
			this.activeRoute = null;
			this.recycleIfLarge(inst);
		}
	}

	rewriteBytes(bytes: Uint8Array, options: RewriteOptions = {}): Uint8Array {
		const inst = this.acquire();
		const url = options.url ?? '';
		const pre = options.preamble ?? '';
		let flags = 0;
		if (options.module) flags |= FLAG_MODULE;
		if (options.embedSource) flags |= FLAG_HOLDER;

		this.activeRoute = this.makeRoute(options);
		try {
			if (url !== '' || pre !== '') {
				const paramStatus = inst.call(`${url}\n\n\n${pre}`, FLAG_PARAMS);
				if ('status' in paramStatus) {
					throw new Error(
						`@sysce/stomp/rewriter: invalid rewrite params (status ${paramStatus.status})`,
					);
				}
			}
			const res = inst.callBytes(bytes, flags);
			if ('status' in res) {
				if (res.status === 7 || res.status === 4) return bytes;
				throw new Error(
					`@sysce/stomp/rewriter: rewriteBytes failed (status ${res.status})`,
				);
			}
			// Copy out of WASM linear memory so subsequent calls cannot overwrite it.
			return res.bytes.slice();
		} finally {
			this.activeRoute = null;
			this.recycleIfLarge(inst);
		}
	}

	parses(code: string, singleExpression = false): boolean {
		const inst = this.acquire();
		const res = inst.call(code, singleExpression ? FLAG_SINGLE : FLAG_PARSES);
		this.recycleIfLarge(inst);
		return !('status' in res) && res.output === '1';
	}

	link(modules: string[]): string[] | null {
		const inst = this.acquire();
		const res = inst.call(modules.join('\0'), FLAG_LINK);
		this.recycleIfLarge(inst);
		if ('status' in res) return null;
		return res.output.split('\0');
	}

	dispose(): void {
		this.instance = null;
	}
}

/**
 * Compiles `wasm` (`core.wasm`) asynchronously and returns a standalone JS
 * rewriter instance suitable for browsers, Web Workers, and Node.js.
 */
export async function createRewriter(
	wasm: ModuleSource,
	options?: RewriterOptions,
): Promise<JsRewriter> {
	const module = await compileModule(wasm);
	return new StandaloneJsRewriter(module, options);
}

/**
 * Compiles `wasm` (`core.wasm`) synchronously from bytes or a precompiled
 * `WebAssembly.Module` and returns a standalone JS rewriter instance.
 */
export function createRewriterSync(
	wasm: BufferSource | WebAssembly.Module,
	options?: RewriterOptions,
): JsRewriter {
	const module =
		wasm instanceof WebAssembly.Module ? wasm : compileModuleSync(wasm);
	return new StandaloneJsRewriter(module, options);
}
