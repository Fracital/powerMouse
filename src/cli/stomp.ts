#!/usr/bin/env node
// Stomp unified CLI & app entrypoint: launching `stomp` directly starts the
// app; subcommands cover run, dev (HMR), fetch (OfflineBrowser), and bench.
// Uses dynamic Node builtin loading via process.getBuiltinModule so TypeScript
// checks cleanly without @types/node and importing as a module has zero side effects.
import { HmrEngine } from '../kernel/HmrEngine';
import {
	sha256Bytes,
	type BytecodeRuntimeStats,
	type ExecutionMode,
} from '../realm/BytecodeEngine';
import { createContext, disposeContext, Script } from '../realm/StompVM';
import {
	discoverHolyWispRuntime,
	getHolyWispRuntimeCandidates,
	getSystemHostsPath,
	HolyWispControlClient,
	isLoopbackHost,
	LoopbackRouter,
	parseHostsFile,
	readSystemHostsFile,
	UnifiedHostsTable,
	type DiscoveredHolyWispRuntime,
	type HolyWispHostEntry,
	type HolyWispInfo,
	type HolyWispListenerEntry,
	type HolyWispRuntimeManifest,
} from '../transport/localNetwork';
import { createVirtualPage } from '../vdom/OfflineBrowser';

const utf8Encoder = new TextEncoder();

export {
	discoverHolyWispRuntime,
	getHolyWispRuntimeCandidates,
	getSystemHostsPath,
	HolyWispControlClient,
	isLoopbackHost,
	LoopbackRouter,
	parseHostsFile,
	readSystemHostsFile,
	UnifiedHostsTable,
	type DiscoveredHolyWispRuntime,
	type HolyWispHostEntry,
	type HolyWispInfo,
	type HolyWispListenerEntry,
	type HolyWispRuntimeManifest,
};

export const STOMP_CLI_VERSION = '4.2.0';

function resolveInstalledCliVersion(): string {
	try {
		const fs = getBuiltin<NodeFsLike>('node:fs');
		const path = getBuiltin<NodePathLike>('node:path');
		const urlMod = getBuiltin<NodeUrlLike>('node:url');
		if (
			typeof import.meta?.url === 'string' &&
			import.meta.url.startsWith('file:') &&
			typeof urlMod.fileURLToPath === 'function'
		) {
			const rawSelf = urlMod.fileURLToPath(import.meta.url);
			const selfPath =
				typeof fs.realpathSync === 'function'
					? fs.realpathSync(rawSelf)
					: rawSelf;
			let dir = path.dirname(selfPath);
			for (let depth = 0; depth < 4; depth++) {
				const pkgPath = path.join(dir, 'package.json');
				if (fs.existsSync(pkgPath)) {
					const raw = fs.readFileSync(pkgPath, 'utf8');
					if (typeof raw === 'string') {
						const parsed = JSON.parse(raw) as {
							name?: string;
							version?: string;
						};
						if (
							parsed &&
							typeof parsed === 'object' &&
							parsed.name === '@sysce/stomp' &&
							typeof parsed.version === 'string' &&
							parsed.version.length > 0
						) {
							return parsed.version;
						}
					}
					break;
				}
				const parent = path.dirname(dir);
				if (parent === dir) break;
				dir = parent;
			}
		}
	} catch {
		// Fall back to STOMP_CLI_VERSION when running standalone without package.json.
	}
	return STOMP_CLI_VERSION;
}

export interface CliIO {
	stdout(text: string): void;
	stderr(text: string): void;
	cwd(): string;
	env: Record<string, string | undefined>;
}

export interface RunCommandResult {
	file: string;
	result: unknown;
	cacheHit: boolean;
	cachePath: string | null;
	stats: BytecodeRuntimeStats;
	elapsedMs: number;
}

export interface BenchTierResult {
	name: string;
	mode: string;
	iterations: number;
	totalMs: number;
	avgMs: number;
	opsPerSec: number;
	checksum: unknown;
	stats?: BytecodeRuntimeStats;
	estgBytes?: number;
}

export interface BenchCommandResult {
	iterations: number;
	tiers: BenchTierResult[];
}

interface NodeFsLike {
	existsSync(path: string): boolean;
	mkdirSync(path: string, options?: { recursive?: boolean }): void;
	readFileSync(path: string, encoding?: 'utf8'): string | Uint8Array;
	writeFileSync(path: string, data: Uint8Array | string): void;
	statSync(path: string): { isFile(): boolean; mode: number; mtimeMs: number };
	readdirSync?(path: string): string[];
	realpathSync?(path: string): string;
	copyFileSync?(src: string, dest: string): void;
	chmodSync?(path: string, mode: number): void;
	symlinkSync?(target: string, path: string): void;
	unlinkSync?(path: string): void;
	lstatSync?(path: string): { isSymbolicLink?(): boolean };
}

interface NodePathLike {
	resolve(...segments: string[]): string;
	join(...segments: string[]): string;
	basename(p: string): string;
	dirname(p: string): string;
}

interface NodeStreamLike {
	on(event: string, listener: (chunk: Uint8Array | string) => void): void;
}

interface NodeChildProcessHandle {
	pid?: number;
	stdout?: NodeStreamLike | null;
	stderr?: NodeStreamLike | null;
	exitCode: number | null;
	killed: boolean;
	kill(signal?: string): boolean;
	on(event: string, listener: (...args: unknown[]) => void): void;
	once(event: string, listener: (...args: unknown[]) => void): void;
}

interface NodeChildProcessLike {
	spawnSync(
		command: string,
		args: string[],
		options?: {
			stdio?: 'inherit' | 'pipe' | 'ignore';
			cwd?: string;
			env?: Record<string, string | undefined>;
			encoding?: 'utf8';
		},
	): {
		status: number | null;
		stdout?: string | Uint8Array | null;
		stderr?: string | Uint8Array | null;
		error?: Error;
	};
	spawn(
		command: string,
		args: string[],
		options?: {
			stdio?:
				'inherit' | 'pipe' | 'ignore' | Array<'inherit' | 'pipe' | 'ignore'>;
			cwd?: string;
			env?: Record<string, string | undefined>;
		},
	): NodeChildProcessHandle;
}

interface NodeNetServerLike {
	once(event: string, listener: (...args: unknown[]) => void): void;
	listen(port: number, host: string, cb: () => void): void;
	address(): { port: number } | string | null;
	close(cb: (err?: Error) => void): void;
}

interface NodeNetLike {
	createServer(): NodeNetServerLike;
}

interface NodeOsLike {
	platform(): string;
	homedir?(): string;
}

interface NodeUrlLike {
	pathToFileURL(p: string): { href: string };
	fileURLToPath?(url: string): string;
}

interface NodeProcessLike {
	argv: string[];
	execPath?: string;
	env: Record<string, string | undefined>;
	cwd(): string;
	exitCode?: number;
	stdout: { write(chunk: string): boolean };
	stderr: { write(chunk: string): boolean };
	on?(event: string, listener: () => void): void;
	off?(event: string, listener: () => void): void;
	getBuiltinModule?(id: string): unknown;
}

function getNodeProcess(): NodeProcessLike | null {
	const proc = (globalThis as { process?: NodeProcessLike }).process;
	return proc ?? null;
}

function getBuiltin<T>(id: string): T {
	const proc = getNodeProcess();
	if (!proc || typeof proc.getBuiltinModule !== 'function') {
		throw new Error(`Node >=22 getBuiltinModule is required for ${id}`);
	}
	const mod = proc.getBuiltinModule(id) as T | undefined;
	if (!mod) {
		throw new Error(`Builtin module '${id}' is unavailable`);
	}
	return mod;
}

function defaultCliIO(): CliIO {
	const proc = getNodeProcess();
	return {
		stdout(text: string) {
			if (proc?.stdout) {
				proc.stdout.write(text);
			} else {
				console.log(
					text.charCodeAt(text.length - 1) === 10 ? text.slice(0, -1) : text,
				);
			}
		},
		stderr(text: string) {
			if (proc?.stderr) {
				proc.stderr.write(text);
			} else {
				console.error(
					text.charCodeAt(text.length - 1) === 10 ? text.slice(0, -1) : text,
				);
			}
		},
		cwd() {
			return proc ? proc.cwd() : '.';
		},
		env: proc ? proc.env : {},
	};
}

const HEX_CHARS = '0123456789abcdef';
const HEX_BYTE: string[] = new Array(256);
for (let i = 0; i < 256; i++) {
	HEX_BYTE[i] = HEX_CHARS[i >> 4] + HEX_CHARS[i & 15];
}

function toHex(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		out += HEX_BYTE[bytes[i]];
	}
	return out;
}

const VALUE_FLAGS = new Set([
	'cache-dir',
	'mode',
	'hot-threshold',
	'iterations',
	'attr',
	'out',
	'js',
	'width',
	'height',
	'wait-ms',
	'wait-selector',
	'timeout-ms',
	'server',
	'rounds',
	'engine',
	'filter',
	'title',
	'profile',
	'url',
	'web-root',
	'html',
	'headless-screenshot',
	'prefix',
]);

export function parseFlags(args: string[]): {
	positional: string[];
	flags: Map<string, string | boolean>;
} {
	const positional: string[] = [];
	const flags = new Map<string, string | boolean>();

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--') {
			for (let j = i + 1; j < args.length; j++) {
				positional.push(args[j]);
			}
			break;
		}
		if (arg.startsWith('--')) {
			const eq = arg.indexOf('=');
			if (eq !== -1) {
				flags.set(arg.slice(2, eq), arg.slice(eq + 1));
			} else {
				const key = arg.slice(2);
				const next = args[i + 1];
				if (
					next !== undefined &&
					VALUE_FLAGS.has(key) &&
					(key === 'js' || !next.startsWith('--'))
				) {
					flags.set(key, next);
					i++;
				} else {
					flags.set(key, true);
				}
			}
		} else if (arg === '-h') {
			flags.set('help', true);
		} else if (arg === '-v') {
			flags.set('version', true);
		} else {
			positional.push(arg);
		}
	}
	return { positional, flags };
}

function printHelp(io: CliIO): void {
	const ver = resolveInstalledCliVersion();
	io.stdout(
		[
			`stomp v${ver} - Stomp browser, WebView automation & runtime`,
			'',
			'Usage:',
			'  stomp [open] [url] [--worker] [--attach] [--server URL] [--width W] [--height H] [--title STR] [--profile DIR] [--ephemeral] [--devtools] [--dump-console] [--engine webview|rust]',
			'  stomp screenshot [url-or-home] --out <path.png> [--width W] [--height H] [--wait-ms MS] [--wait-selector CSS] [--timeout-ms MS] [--server URL] [--headful]',
			'  stomp eval [url-or-home] --js "<expr>" [--wait-ms MS] [--wait-selector CSS] [--timeout-ms MS] [--server URL] [--headful]',
			'  stomp bench [--rounds N] [--engine shadow|iframe|both] [--json] [--vm] [--headful]',
			'  stomp runtime [--json]',
			'  stomp hosts [list | add <host> <ip> | remove <host>] [--json]',
			'  stomp listeners [--json]',
			'  stomp install [--prefix <dir>] [--json]',
			'  stomp completion [bash|zsh|fish|powershell] [--install] [--prefix <dir>] [--json]',
			'  stomp test [--filter <pattern>] [--webview] [--headful]',
			'  stomp suite <name> [--server URL]',
			'  stomp driver [--ephemeral | --profile DIR] [--width W] [--height H] [--headful]',
			'  stomp check [--webview]',
			'  stomp run <file.js> [--mode=tiered|bytecode|native] [--cache-dir=.stomp-cache] [--no-cache] [--json]',
			'  stomp dev <file.js> [--mode=tiered|bytecode|native]',
			'  stomp fetch <url> [selector] [--all] [--html] [--attr=<name>]',
			'',
			'Running `stomp` with no arguments (or `stomp open [url]`) starts a local PowerMouse',
			'server and opens the native WebView (use `--engine rust` for native/stomp-desktop).',
			'',
			'Options:',
			'  -h, --help            Show this help message',
			'  -v, --version [--json] Show CLI version (or machine-readable JSON)',
			'',
		].join('\n'),
	);
}

function formatConsoleLine(args: unknown[]): string {
	const n = args.length;
	if (n === 0) return '\n';
	if (n === 1) return `${String(args[0])}\n`;
	let out = String(args[0]);
	for (let i = 1; i < n; i++) out += ` ${String(args[i])}`;
	return `${out}\n`;
}

/** Runs a JS file through StompVM.Script + BytecodeEngine with persistent ESTG v1 disk cache. */
export function runScriptFile(
	filePath: string,
	options: {
		cwd?: string;
		cacheDir?: string;
		useCache?: boolean;
		executionMode?: ExecutionMode;
		hotThreshold?: number;
		io?: CliIO;
	} = {},
): RunCommandResult {
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const io = options.io ?? defaultCliIO();
	const cwd = options.cwd ?? io.cwd();
	const resolvedFile = path.resolve(cwd, filePath);
	const source = fs.readFileSync(resolvedFile, 'utf8') as string;

	const executionMode: ExecutionMode = options.executionMode ?? 'tiered';
	const hotThreshold = options.hotThreshold ?? 20;
	const useCache = options.useCache !== false && executionMode !== 'native';

	let cachePath: string | null = null;
	let diskCachedData: Uint8Array | undefined;

	if (useCache) {
		const cacheDir = path.resolve(cwd, options.cacheDir ?? '.stomp-cache');
		const keyBytes = sha256Bytes(
			utf8Encoder.encode(`${resolvedFile}\0${source}`),
		);
		const rawBase = path.basename(resolvedFile);
		let safeBase = '';
		let runStart = 0;
		for (let i = 0; i < rawBase.length; i++) {
			const c = rawBase.charCodeAt(i);
			if (
				(c >= 97 && c <= 122) ||
				(c >= 65 && c <= 90) ||
				(c >= 48 && c <= 57) ||
				c === 46 ||
				c === 95 ||
				c === 45
			) {
				continue;
			}
			safeBase += rawBase.slice(runStart, i) + '_';
			runStart = i + 1;
		}
		const cleanBase =
			runStart === 0 ? rawBase : safeBase + rawBase.slice(runStart);
		const cacheName = `${cleanBase}-${toHex(keyBytes).slice(0, 16)}.estg`;
		cachePath = path.join(cacheDir, cacheName);

		if (fs.existsSync(cachePath)) {
			const raw = fs.readFileSync(cachePath) as Uint8Array;
			diskCachedData = new Uint8Array(
				raw.buffer,
				raw.byteOffset,
				raw.byteLength,
			);
		}
	}

	const t0 = performance.now();
	const script = new Script(source, {
		filename: resolvedFile,
		executionMode,
		hotThreshold,
		cachedData: diskCachedData,
		produceCachedData: useCache && diskCachedData === undefined,
	});

	if (useCache && cachePath) {
		if (!diskCachedData && script.cachedDataProduced) {
			const cacheDir = path.resolve(cwd, options.cacheDir ?? '.stomp-cache');
			fs.mkdirSync(cacheDir, { recursive: true });
			fs.writeFileSync(cachePath, script.createCachedData());
		} else if (diskCachedData && script.cachedDataRejected) {
			try {
				const cacheDir = path.resolve(cwd, options.cacheDir ?? '.stomp-cache');
				fs.mkdirSync(cacheDir, { recursive: true });
				fs.writeFileSync(cachePath, script.createCachedData());
			} catch {
				// Ignore if script is outside bytecode subset.
			}
		}
	}

	const scriptConsole = {
		log: (...args: unknown[]) => io.stdout(formatConsoleLine(args)),
		info: (...args: unknown[]) => io.stdout(formatConsoleLine(args)),
		warn: (...args: unknown[]) => io.stderr(formatConsoleLine(args)),
		error: (...args: unknown[]) => io.stderr(formatConsoleLine(args)),
	};

	const ctx = createContext(
		{ console: scriptConsole },
		{ name: `cli:${path.basename(resolvedFile)}` },
	);
	let result: unknown;
	try {
		result = script.runInContext(ctx);
	} finally {
		disposeContext(ctx);
	}

	const elapsedMs = performance.now() - t0;
	const stats = script.stats();
	return {
		file: resolvedFile,
		result,
		cacheHit: stats.cachedDataHits > 0 && !script.cachedDataRejected,
		cachePath,
		stats,
		elapsedMs,
	};
}

/** Runs the 4-way benchmark: Tier 1 IC VM, Tier 2 JIT, ESTG v1 cachedData reload, Native V8. */
export function runBenchmark(iterations = 200): BenchCommandResult {
	const benchSource = [
		'function work(n) {',
		'  var acc = 0;',
		'  var obj = { a: 3, b: 7 };',
		'  for (var i = 0; i < n; i++) {',
		'    acc = acc + ((i * obj.a + obj.b) & 255);',
		'  }',
		'  return acc;',
		'}',
		'var total = 0;',
		'for (var r = 0; r < 25; r++) {',
		'  total = total + work(40);',
		'}',
		'total;',
	].join('\n');

	const tiers: BenchTierResult[] = [];

	// 1. Tier 1 IC VM (bytecode-only, no JIT promotion)
	{
		const script = new Script(benchSource, {
			filename: 'bench-tier1.js',
			executionMode: 'bytecode',
			produceCachedData: true,
		});
		const ctx = createContext({}, { name: 'bench-tier1' });
		let last: unknown;
		const t0 = performance.now();
		for (let i = 0; i < iterations; i++) {
			last = script.runInContext(ctx);
		}
		const totalMs = Math.max(0.001, performance.now() - t0);
		const stats = script.stats();
		disposeContext(ctx);
		tiers.push({
			name: 'Tier 1 IC VM',
			mode: 'bytecode',
			iterations,
			totalMs,
			avgMs: totalMs / iterations,
			opsPerSec: (iterations / totalMs) * 1000,
			checksum: last,
			stats,
		});
	}

	// 2. Tier 2 JIT (default tiered mode)
	{
		const script = new Script(benchSource, {
			filename: 'bench-tier2.js',
			executionMode: 'tiered',
			hotThreshold: 5,
		});
		const ctx = createContext({}, { name: 'bench-tier2' });
		// Warm up promotion threshold once before timing steady state.
		script.runInContext(ctx);
		let last: unknown;
		const t0 = performance.now();
		for (let i = 0; i < iterations; i++) {
			last = script.runInContext(ctx);
		}
		const totalMs = Math.max(0.001, performance.now() - t0);
		const stats = script.stats();
		disposeContext(ctx);
		tiers.push({
			name: 'Tier 2 JIT',
			mode: 'tiered',
			iterations,
			totalMs,
			avgMs: totalMs / iterations,
			opsPerSec: (iterations / totalMs) * 1000,
			checksum: last,
			stats,
		});
	}

	// 3. ESTG v1 cachedData reload (deserialize + run, skipping AST parse)
	{
		const seed = new Script(benchSource, {
			filename: 'bench-estg.js',
			executionMode: 'bytecode',
			produceCachedData: true,
		});
		const estgBuffer = seed.createCachedData();
		const reloadCount = Math.max(10, Math.min(iterations, 100));
		const ctx = createContext({}, { name: 'bench-estg' });
		let last: unknown;
		let lastStats: BytecodeRuntimeStats | undefined;
		const t0 = performance.now();
		for (let i = 0; i < reloadCount; i++) {
			const reloaded = new Script(benchSource, {
				filename: 'bench-estg.js',
				executionMode: 'bytecode',
				cachedData: estgBuffer,
			});
			last = reloaded.runInContext(ctx);
			lastStats = reloaded.stats();
		}
		const totalMs = Math.max(0.001, performance.now() - t0);
		disposeContext(ctx);
		tiers.push({
			name: 'ESTG v1 cachedData reload',
			mode: 'estg-cache',
			iterations: reloadCount,
			totalMs,
			avgMs: totalMs / reloadCount,
			opsPerSec: (reloadCount / totalMs) * 1000,
			checksum: last,
			stats: lastStats,
			estgBytes: estgBuffer.byteLength,
		});
	}

	// 4. Native V8 (vm.Script)
	{
		const script = new Script(benchSource, {
			filename: 'bench-native.js',
			executionMode: 'native',
		});
		const ctx = createContext({}, { name: 'bench-native' });
		let last: unknown;
		const t0 = performance.now();
		for (let i = 0; i < iterations; i++) {
			last = script.runInContext(ctx);
		}
		const totalMs = Math.max(0.001, performance.now() - t0);
		const stats = script.stats();
		disposeContext(ctx);
		tiers.push({
			name: 'Native V8',
			mode: 'native',
			iterations,
			totalMs,
			avgMs: totalMs / iterations,
			opsPerSec: (iterations / totalMs) * 1000,
			checksum: last,
			stats,
		});
	}

	return { iterations, tiers };
}

async function handleRun(
	positional: string[],
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const file = positional[0];
	if (!file) {
		io.stderr('Usage: stomp run <file.js>\n');
		return 1;
	}

	const modeFlag = flags.get('mode');
	const executionMode: ExecutionMode =
		modeFlag === 'bytecode' || modeFlag === 'native' || modeFlag === 'tiered'
			? modeFlag
			: 'tiered';
	const hotFlag = flags.get('hot-threshold');
	const hotThreshold =
		typeof hotFlag === 'string' && Number.isFinite(Number(hotFlag))
			? Number(hotFlag)
			: 20;
	const cacheDir =
		typeof flags.get('cache-dir') === 'string'
			? (flags.get('cache-dir') as string)
			: '.stomp-cache';
	const useCache = flags.get('no-cache') !== true;

	const runResult = runScriptFile(file, {
		cwd: io.cwd(),
		cacheDir,
		useCache,
		executionMode,
		hotThreshold,
		io,
	});

	if (flags.get('json') === true) {
		io.stdout(`${JSON.stringify(runResult, null, 2)}\n`);
	} else if (runResult.result !== undefined) {
		io.stdout(`${String(runResult.result)}\n`);
	}
	return 0;
}

async function handleDev(
	positional: string[],
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const file = positional[0];
	if (!file) {
		io.stderr('Usage: stomp dev <file.js>\n');
		return 1;
	}
	const path = getBuiltin<NodePathLike>('node:path');
	const resolvedFile = path.resolve(io.cwd(), file);
	const modeFlag = flags.get('mode');
	const executionMode: ExecutionMode =
		modeFlag === 'bytecode' || modeFlag === 'native' || modeFlag === 'tiered'
			? modeFlag
			: 'tiered';

	const hmr = new HmrEngine({
		executionMode,
		globals: {
			console: {
				log: (...args: unknown[]) => io.stdout(formatConsoleLine(args)),
				warn: (...args: unknown[]) => io.stderr(formatConsoleLine(args)),
				error: (...args: unknown[]) => io.stderr(formatConsoleLine(args)),
			},
		},
	});

	io.stdout(`[stomp dev] watching ${resolvedFile} (mode=${executionMode})\n`);
	hmr.watchFile(resolvedFile, (res) => {
		if (res.ok) {
			io.stdout(
				`[stomp hmr] reloaded ${path.basename(res.id)} v${res.version} (tier=${res.stats?.tier ?? 'unknown'}, estg=${res.cachedDataBytes ?? 0}B)\n`,
			);
		} else {
			const msg =
				res.error instanceof Error ? res.error.message : String(res.error);
			io.stderr(
				`[stomp hmr] error in ${path.basename(res.id)} (${res.rolledBack ? `rolled back to v${res.version}` : 'no previous version'}): ${msg}\n`,
			);
		}
	});

	if (flags.get('once') === true) {
		hmr.dispose();
		return 0;
	}

	const proc = getNodeProcess();
	await new Promise<void>((resolve) => {
		const cleanup = (): void => {
			hmr.dispose();
			proc?.off?.('SIGINT', cleanup);
			proc?.off?.('SIGTERM', cleanup);
			resolve();
		};
		proc?.on?.('SIGINT', cleanup);
		proc?.on?.('SIGTERM', cleanup);
	});
	return 0;
}

async function handleFetch(
	positional: string[],
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const url = positional[0];
	const selector = positional[1];
	if (!url) {
		io.stderr('Usage: stomp fetch <url> [selector]\n');
		return 1;
	}

	const page = await createVirtualPage(url, {
		fetch:
			typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined,
	});
	try {
		if (!selector) {
			if (flags.get('html') === true) {
				io.stdout(`${page.serialize()}\n`);
			} else {
				const title = page.querySelector('title')?.textContent.trim() ?? '';
				io.stdout(`URL: ${page.url}\n`);
				if (title) io.stdout(`Title: ${title}\n`);
				io.stdout(`${page.serialize()}\n`);
			}
			return 0;
		}

		const matches =
			flags.get('all') === true
				? page.querySelectorAll(selector)
				: (() => {
						const single = page.querySelector(selector);
						return single ? [single] : [];
					})();

		if (matches.length === 0) {
			io.stderr(`No elements matched selector: ${selector}\n`);
			return 1;
		}

		const attrName =
			typeof flags.get('attr') === 'string'
				? (flags.get('attr') as string)
				: null;
		const asHtml = flags.get('html') === true;

		for (const el of matches) {
			if (attrName !== null) {
				io.stdout(`${el.getAttribute(attrName) ?? ''}\n`);
			} else if (asHtml) {
				io.stdout(`${el.outerHTML}\n`);
			} else {
				io.stdout(`${el.textContent.trim()}\n`);
			}
		}
		return 0;
	} finally {
		page.dispose();
	}
}

export interface WebviewBinaryResolution {
	binaryPath: string | null;
	checked: string[];
	rebuilt: boolean;
	buildError?: string;
}

export interface WebviewCommandSpec {
	command: string;
	args: string[];
}

export interface EphemeralServerHandle {
	url: string;
	port: number;
	stop(): Promise<void>;
}

export interface WebviewBenchRound {
	engine: 'iframe' | 'shadow';
	round: number;
	wallMs: number;
	bootMs: number;
	domContentLoadedMs: number;
	loadEventMs: number;
	uptimeHydratedMs: number | null;
	uptimeText: string;
	commitsLoadMs: number | null;
	commitCount: number;
	domNodes: number;
	hasSettingsMenu: boolean;
	title: string;
}

export interface WebviewBenchEngineSummary {
	engine: 'iframe' | 'shadow';
	rounds: number;
	medianWallMs: number;
	meanWallMs: number;
	medianBootMs: number;
	medianUptimeMs: number | null;
	medianCommitsMs: number | null;
	medianCommitCount: number;
	medianDomNodes: number;
}

export interface WebviewBenchReport {
	mode: 'webview';
	rounds: number;
	engines: Array<'iframe' | 'shadow'>;
	summary: WebviewBenchEngineSummary[];
	samples: WebviewBenchRound[];
}

function getStringFlag(
	flags: Map<string, string | boolean>,
	name: string,
): string | undefined {
	const value = flags.get(name);
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getPositiveIntFlag(
	flags: Map<string, string | boolean>,
	name: string,
	fallback: number,
): number {
	const raw = flags.get(name);
	if (typeof raw === 'string' && Number.isFinite(Number(raw))) {
		return Math.max(1, Math.floor(Number(raw)));
	}
	return fallback;
}

function isHttpOrHttpsUrl(s: string): boolean {
	const len = s.length;
	if (len < 7) return false;
	if (
		(s.charCodeAt(0) | 32) !== 104 ||
		(s.charCodeAt(1) | 32) !== 116 ||
		(s.charCodeAt(2) | 32) !== 116 ||
		(s.charCodeAt(3) | 32) !== 112
	) {
		return false;
	}
	const c4 = s.charCodeAt(4);
	if (c4 === 58) {
		return s.charCodeAt(5) === 47 && s.charCodeAt(6) === 47;
	}
	return (
		len >= 8 &&
		(c4 | 32) === 115 &&
		s.charCodeAt(5) === 58 &&
		s.charCodeAt(6) === 47 &&
		s.charCodeAt(7) === 47
	);
}

function isAbsoluteUrl(value: string): boolean {
	return (
		isHttpOrHttpsUrl(value) ||
		value.startsWith('data:') ||
		value.startsWith('about:') ||
		value.startsWith('file:') ||
		value.startsWith('stomp://')
	);
}

/** Resolves the repository root via fs.realpathSync so `stomp` works from any cwd. */
export function resolveRepoRoot(
	cwd?: string,
	env: Record<string, string | undefined> = {},
): string | null {
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	if (env.STOMP_NO_PKG_ROOT !== '1') {
		try {
			const url = getBuiltin<NodeUrlLike>('node:url');
			if (
				typeof import.meta?.url === 'string' &&
				import.meta.url.startsWith('file:') &&
				typeof url.fileURLToPath === 'function'
			) {
				const rawPath = url.fileURLToPath(import.meta.url);
				const selfPath =
					typeof fs.realpathSync === 'function'
						? fs.realpathSync(rawPath)
						: rawPath;
				let dir = path.dirname(selfPath);
				for (let depth = 0; depth < 5; depth++) {
					if (fs.existsSync(path.join(dir, 'package.json'))) {
						return dir;
					}
					const parent = path.dirname(dir);
					if (parent === dir) break;
					dir = parent;
				}
				return path.resolve(path.dirname(selfPath), '..');
			}
		} catch {
			// Fall back to cwd-based search.
		}
	}
	if (cwd) {
		let dir = path.resolve(cwd);
		for (let depth = 0; depth < 5; depth++) {
			if (
				fs.existsSync(path.join(dir, 'package.json')) &&
				fs.existsSync(path.join(dir, 'demo/server.js'))
			) {
				return dir;
			}
			const parent = path.dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
	}
	return null;
}

function canBuildLinuxWebview(cp: NodeChildProcessLike): boolean {
	const makeRes = cp.spawnSync('make', ['--version'], { stdio: 'ignore' });
	if (makeRes.error || makeRes.status !== 0) return false;
	const pkgRes = cp.spawnSync('pkg-config', ['--exists', 'webkit2gtk-4.1'], {
		stdio: 'ignore',
	});
	return !pkgRes.error && pkgRes.status === 0;
}

/**
 * Resolves `native/stomp-webview/stomp-webview`, rebuilding automatically via
 * `make -C native/stomp-webview` when missing or stale relative to `stomp_webview.c`.
 */
export function resolveWebviewBinary(
	options: {
		cwd?: string;
		env?: Record<string, string | undefined>;
		autoBuild?: boolean;
		io?: CliIO;
	} = {},
): WebviewBinaryResolution {
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const os = getBuiltin<NodeOsLike>('node:os');
	const env = options.env ?? defaultCliIO().env;
	const cwd = options.cwd ?? defaultCliIO().cwd();
	const checked: string[] = [];

	const envBin = env.STOMP_WEBVIEW_BIN;
	if (envBin) {
		checked.push(envBin);
		try {
			if (fs.existsSync(envBin) && fs.statSync(envBin).isFile()) {
				return { binaryPath: envBin, checked, rebuilt: false };
			}
		} catch {
			// Continue to default search.
		}
	}

	const repoRoot = resolveRepoRoot(cwd, env);
	const roots = repoRoot && repoRoot !== cwd ? [cwd, repoRoot] : [cwd];
	const binName =
		os.platform() === 'win32' ? 'stomp-webview.exe' : 'stomp-webview';

	let buildDir: string | null = null;
	let candidateBin: string | null = null;

	for (const root of roots) {
		const dir = path.resolve(root, 'native/stomp-webview');
		const bin = path.join(dir, binName);
		checked.push(bin);
		const hasBin = (() => {
			try {
				return fs.existsSync(bin) && fs.statSync(bin).isFile();
			} catch {
				return false;
			}
		})();
		const srcPath = path.join(dir, 'stomp_webview.c');
		const makefilePath = path.join(dir, 'Makefile');
		const hasSrc = fs.existsSync(srcPath);

		if (hasBin && !hasSrc) {
			return { binaryPath: bin, checked, rebuilt: false };
		}

		if (hasBin && hasSrc) {
			let stale = false;
			try {
				const binMtime = fs.statSync(bin).mtimeMs;
				const srcMtime = fs.statSync(srcPath).mtimeMs;
				const mkMtime = fs.existsSync(makefilePath)
					? fs.statSync(makefilePath).mtimeMs
					: 0;
				stale = srcMtime > binMtime || mkMtime > binMtime;
			} catch {
				// Leave stale as false if stat fails.
			}
			if (!stale || options.autoBuild === false) {
				return { binaryPath: bin, checked, rebuilt: false };
			}
			buildDir = dir;
			candidateBin = bin;
			break;
		}

		if (!hasBin && hasSrc && !buildDir) {
			buildDir = dir;
			candidateBin = bin;
		}
	}

	if (buildDir && candidateBin && options.autoBuild !== false) {
		if (canBuildLinuxWebview(cp)) {
			const buildRes = cp.spawnSync('make', ['-C', buildDir], {
				stdio: 'pipe',
				encoding: 'utf8',
			});
			if (!buildRes.error && buildRes.status === 0) {
				try {
					if (
						fs.existsSync(candidateBin) &&
						fs.statSync(candidateBin).isFile()
					) {
						return { binaryPath: candidateBin, checked, rebuilt: true };
					}
				} catch {
					// Fall through to error return.
				}
			}
			const stderrText =
				typeof buildRes.stderr === 'string' ? buildRes.stderr.trim() : '';
			const errMsg = buildRes.error
				? buildRes.error.message
				: stderrText || `make exited with status ${buildRes.status ?? 1}`;
			// If an older binary already existed, still return it with buildError noted.
			try {
				if (fs.existsSync(candidateBin) && fs.statSync(candidateBin).isFile()) {
					return {
						binaryPath: candidateBin,
						checked,
						rebuilt: false,
						buildError: errMsg,
					};
				}
			} catch {
				// No existing binary.
			}
			return {
				binaryPath: null,
				checked,
				rebuilt: false,
				buildError: errMsg,
			};
		}
		// Build tools missing; if an existing binary is present, use it.
		try {
			if (fs.existsSync(candidateBin) && fs.statSync(candidateBin).isFile()) {
				return { binaryPath: candidateBin, checked, rebuilt: false };
			}
		} catch {
			// No existing binary.
		}
	}

	// Check standard installed libexec locations as fallback.
	const homeDir =
		(typeof os.homedir === 'function' ? os.homedir() : '') || env.HOME || '';
	const installedCandidates = [
		...(homeDir ? [path.join(homeDir, '.local', 'libexec', binName)] : []),
		path.join('/usr/local/libexec', binName),
	];
	for (const inst of installedCandidates) {
		checked.push(inst);
		try {
			if (fs.existsSync(inst) && fs.statSync(inst).isFile()) {
				return { binaryPath: inst, checked, rebuilt: false };
			}
		} catch {
			// Continue.
		}
	}

	return { binaryPath: null, checked, rebuilt: false };
}

/**
 * Wraps `stomp-webview` with `xvfb-run -a` on Linux when running headless
 * automation commands without DISPLAY / WAYLAND_DISPLAY.
 */
export function buildWebviewCommand(
	binaryPath: string,
	args: string[],
	options: {
		headless: boolean;
		env: Record<string, string | undefined>;
		platform?: string;
	},
): WebviewCommandSpec {
	const platform =
		options.platform ?? getBuiltin<NodeOsLike>('node:os').platform();
	const hasDisplay = Boolean(
		options.env.DISPLAY || options.env.WAYLAND_DISPLAY,
	);
	if (options.headless && !hasDisplay && platform === 'linux') {
		return {
			command: 'xvfb-run',
			args: ['-a', binaryPath, ...args],
		};
	}
	return { command: binaryPath, args };
}

async function findFreePort(): Promise<number> {
	const net = getBuiltin<NodeNetLike>('node:net');
	return await new Promise<number>((resolve, reject) => {
		const srv = net.createServer();
		srv.once('error', (err) => reject(err));
		srv.listen(0, '127.0.0.1', () => {
			const addr = srv.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;
			srv.close((err) => {
				if (err) reject(err);
				else resolve(port);
			});
		});
	});
}

function sleep(ms: number): Promise<void> {
	const delay = Number.isFinite(ms) ? Math.min(Math.max(0, ms), 0x7fffffff) : 0;
	return new Promise((resolve) => setTimeout(resolve, delay));
}

function stripTrailingSlashes(url: string): string {
	let end = url.length;
	while (end > 0 && url.charCodeAt(end - 1) === 47) end--;
	return end === url.length ? url : url.slice(0, end);
}

async function probePowerMouseServer(
	httpUrl: string,
	timeoutMs = 800,
): Promise<boolean> {
	if (typeof globalThis.fetch !== 'function') return false;
	const base = stripTrailingSlashes(httpUrl);
	const controller =
		typeof AbortController === 'function' ? new AbortController() : null;
	const delayMs =
		Number.isFinite(timeoutMs) && timeoutMs > 0
			? Math.min(timeoutMs, 0x7fffffff)
			: 800;
	const timer = controller
		? setTimeout(() => controller.abort(), delayMs)
		: null;
	try {
		const res = await globalThis.fetch(`${base}/api/status`, {
			method: 'GET',
			signal: controller?.signal,
		});
		return res.status === 200;
	} catch {
		return false;
	} finally {
		if (timer !== null) clearTimeout(timer);
	}
}

async function resolveHolyWispSession(
	io: CliIO,
	explicitServer: string | undefined,
	attach: boolean,
): Promise<{
	runtime: DiscoveredHolyWispRuntime | null;
	serverUrl: string | undefined;
}> {
	const runtime = await discoverHolyWispRuntime({ env: io.env }).catch(
		() => null,
	);
	if (attach && !explicitServer && runtime?.httpUrl) {
		const servesPm = await probePowerMouseServer(runtime.httpUrl);
		if (servesPm) {
			return { runtime, serverUrl: runtime.httpUrl };
		}
	}
	return { runtime, serverUrl: explicitServer };
}

async function startEphemeralServer(options: {
	repoRoot: string;
	env: Record<string, string | undefined>;
	testMode?: boolean;
	timeoutMs?: number;
	holyWispRuntime?: DiscoveredHolyWispRuntime | null;
}): Promise<EphemeralServerHandle> {
	const path = getBuiltin<NodePathLike>('node:path');
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const proc = getNodeProcess();
	const port = await findFreePort();
	const serverScript = path.join(options.repoRoot, 'demo/server.js');
	const nodeBin = proc?.execPath || 'node';
	const childEnv: Record<string, string | undefined> = {
		...options.env,
		PORT: String(port),
	};
	if (options.holyWispRuntime) {
		if (!childEnv.STOMP_WISP_URL && options.holyWispRuntime.wsUrl) {
			childEnv.STOMP_WISP_URL = options.holyWispRuntime.wsUrl;
		}
		if (!childEnv.HOLYWISP_CONTROL_URL && options.holyWispRuntime.controlUrl) {
			childEnv.HOLYWISP_CONTROL_URL = options.holyWispRuntime.controlUrl;
		}
		if (!childEnv.HOLYWISP_AUTH_TOKEN && options.holyWispRuntime.authToken) {
			childEnv.HOLYWISP_AUTH_TOKEN = options.holyWispRuntime.authToken;
		}
	}
	if (options.testMode) {
		childEnv.STOMP_LIVE_USER_AGENT = '0';
	}

	const child = cp.spawn(nodeBin, [serverScript], {
		cwd: options.repoRoot,
		env: childEnv,
		stdio: ['ignore', 'pipe', 'pipe'],
	});

	let stderrTail = '';
	let exited = false;
	let exitCode: number | null = null;

	const decoder = new TextDecoder();
	const appendLog = (chunk: Uint8Array | string): void => {
		const text =
			typeof chunk === 'string'
				? chunk
				: decoder.decode(chunk, { stream: true });
		stderrTail = (stderrTail + text).slice(-2000);
	};
	child.stdout?.on('data', () => {
		// Drain stdout so the child never blocks on a full pipe buffer.
	});
	child.stderr?.on('data', appendLog);
	child.once('exit', (code) => {
		exited = true;
		exitCode = typeof code === 'number' ? code : null;
	});

	const stop = async (): Promise<void> => {
		if (exited) return;
		await new Promise<void>((resolve) => {
			const done = (): void => {
				clearTimeout(killTimer);
				resolve();
			};
			child.once('exit', done);
			try {
				child.kill('SIGTERM');
			} catch {
				done();
				return;
			}
			const killTimer = setTimeout(() => {
				if (!exited) {
					try {
						child.kill('SIGKILL');
					} catch {
						// Ignore if already exited.
					}
				}
				resolve();
			}, 1500);
		});
	};

	const baseUrl = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + (options.timeoutMs ?? 15000);
	while (Date.now() < deadline) {
		if (exited) {
			throw new Error(
				`Local PowerMouse server exited early (code ${exitCode ?? 'unknown'}): ${stderrTail.trim()}`,
			);
		}
		try {
			const res = await globalThis.fetch(`${baseUrl}/api/status`);
			if (res.status === 200) {
				return { url: baseUrl, port, stop };
			}
		} catch {
			// Server still starting.
		}
		await sleep(100);
	}

	await stop();
	throw new Error(
		`Timed out waiting for local PowerMouse server on ${baseUrl}/api/status`,
	);
}

function resolveTargetSpec(
	rawTarget: string | undefined,
	options: {
		serverUrl?: string;
		worker?: boolean;
		proxy?: boolean;
	},
): {
	needsEphemeralServer: boolean;
	buildUrl(serverOrigin: string | null): string;
} {
	const normalizedServer = options.serverUrl
		? stripTrailingSlashes(options.serverUrl)
		: null;
	const suffix = options.worker ? '?engine=shadow' : '';

	if (!rawTarget || rawTarget === 'home') {
		return {
			needsEphemeralServer: !normalizedServer,
			buildUrl(origin) {
				const base = normalizedServer ?? origin;
				if (!base) throw new Error('PowerMouse server URL is unavailable');
				return `${base}/${suffix}`;
			},
		};
	}

	if (
		rawTarget.startsWith('/') ||
		rawTarget.startsWith('?') ||
		rawTarget.startsWith('#')
	) {
		return {
			needsEphemeralServer: !normalizedServer,
			buildUrl(origin) {
				const base = normalizedServer ?? origin;
				if (!base) throw new Error('PowerMouse server URL is unavailable');
				return `${base}${rawTarget}`;
			},
		};
	}

	const fullUrl = isAbsoluteUrl(rawTarget) ? rawTarget : `https://${rawTarget}`;
	if (options.worker || options.proxy || normalizedServer) {
		return {
			needsEphemeralServer: !normalizedServer,
			buildUrl(origin) {
				const base = normalizedServer ?? origin;
				if (!base) throw new Error('PowerMouse server URL is unavailable');
				return `${base}/${suffix}#${fullUrl}`;
			},
		};
	}

	return {
		needsEphemeralServer: false,
		buildUrl() {
			return fullUrl;
		},
	};
}

function requireWebviewBinary(io: CliIO): string | null {
	const resolved = resolveWebviewBinary({ cwd: io.cwd(), env: io.env, io });
	if (!resolved.binaryPath) {
		const lines = [
			'Stomp native WebView binary not found.',
			'Checked paths:',
		];
		for (let i = 0; i < resolved.checked.length; i++) {
			lines.push(`  - ${resolved.checked[i]}`);
		}
		if (resolved.buildError) {
			lines.push('', `Auto-build failed: ${resolved.buildError}`);
		}
		lines.push('', 'Build it with:', '  npm run build:webview', '');
		io.stderr(lines.join('\n'));
		return null;
	}
	return resolved.binaryPath;
}

async function runWebviewProcess(
	binaryPath: string,
	webviewArgs: string[],
	options: {
		headless: boolean;
		capture: boolean;
		cwd: string;
		env: Record<string, string | undefined>;
	},
): Promise<{ status: number; stdout: string; stderr: string }> {
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const cmdSpec = buildWebviewCommand(binaryPath, webviewArgs, {
		headless: options.headless,
		env: options.env,
	});

	if (options.capture) {
		const res = cp.spawnSync(cmdSpec.command, cmdSpec.args, {
			cwd: options.cwd,
			env: options.env,
			stdio: 'pipe',
			encoding: 'utf8',
		});
		if (res.error) {
			return {
				status: 1,
				stdout: '',
				stderr: `Failed to launch ${cmdSpec.command}: ${res.error.message}\n`,
			};
		}
		return {
			status: res.status ?? 0,
			stdout: typeof res.stdout === 'string' ? res.stdout : '',
			stderr: typeof res.stderr === 'string' ? res.stderr : '',
		};
	}

	return await new Promise<{ status: number; stdout: string; stderr: string }>(
		(resolve) => {
			const child = cp.spawn(cmdSpec.command, cmdSpec.args, {
				cwd: options.cwd,
				env: options.env,
				stdio: 'inherit',
			});
			const proc = getNodeProcess();
			const onSignal = (): void => {
				try {
					child.kill('SIGTERM');
				} catch {
					// Ignore.
				}
			};
			proc?.on?.('SIGINT', onSignal);
			proc?.on?.('SIGTERM', onSignal);
			child.once('error', (err) => {
				proc?.off?.('SIGINT', onSignal);
				proc?.off?.('SIGTERM', onSignal);
				const msg = err instanceof Error ? err.message : String(err);
				resolve({
					status: 1,
					stdout: '',
					stderr: `Failed to launch ${cmdSpec.command}: ${msg}\n`,
				});
			});
			child.once('exit', (code) => {
				proc?.off?.('SIGINT', onSignal);
				proc?.off?.('SIGTERM', onSignal);
				resolve({
					status: typeof code === 'number' ? code : 0,
					stdout: '',
					stderr: '',
				});
			});
		},
	);
}

function parseEvalOutput(stdout: string): unknown {
	const trimmed = stdout.trim();
	if (!trimmed) {
		throw new Error('stomp-webview --eval returned empty stdout');
	}
	try {
		return JSON.parse(trimmed);
	} catch {
		let end = trimmed.length;
		while (end > 0) {
			const nl = trimmed.lastIndexOf('\n', end - 1);
			const start = nl === -1 ? 0 : nl + 1;
			let s = start;
			let e = end;
			while (s < e && trimmed.charCodeAt(s) <= 32) s++;
			while (e > s && trimmed.charCodeAt(e - 1) <= 32) e--;
			if (s < e) {
				try {
					return JSON.parse(trimmed.slice(s, e));
				} catch {
					// Try previous line.
				}
			}
			if (nl === -1) break;
			end = nl;
		}
		throw new Error(
			`stomp-webview --eval returned non-JSON output: ${trimmed.slice(0, 300)}`,
		);
	}
}

function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? (sorted[mid - 1] + sorted[mid]) / 2
		: sorted[mid];
}

function mean(values: number[]): number {
	if (values.length === 0) return 0;
	let sum = 0;
	for (const v of values) sum += v;
	return sum / values.length;
}

const POWERMOUSE_BENCH_JS = `(async () => {
	const tStart = performance.now();
	const nav = performance.getEntriesByType('navigation')[0];
	const bootMs = nav ? (nav.loadEventEnd || nav.domContentLoadedEventEnd || performance.now()) : performance.now();
	const domContentLoadedMs = nav ? (nav.domContentLoadedEventEnd || 0) : 0;
	const loadEventMs = nav ? (nav.loadEventEnd || 0) : 0;

	const waitUntil = async (fn, maxMs) => {
		const deadline = performance.now() + maxMs;
		while (performance.now() < deadline) {
			if (fn()) return performance.now();
			await new Promise((r) => setTimeout(r, 25));
		}
		return null;
	};

	const isUptimeReady = () => {
		const el = document.getElementById('uptime');
		if (!el) return false;
		const text = (el.textContent || '').trim();
		return text.length > 0 && text !== '\\u2026' && text !== '...' && text !== 'unavailable';
	};

	const uptimeDone = await waitUntil(isUptimeReady, 5000);
	const commitsDone = await waitUntil(() => {
		const list = document.getElementById('commitList');
		if (list && list.querySelectorAll('li').length > 0) return true;
		const note = document.getElementById('commitsNote');
		const text = (note && note.textContent ? note.textContent : '').trim();
		return text.length > 0 && !/loading commits/i.test(text);
	}, 5000);

	const uptimeEl = document.getElementById('uptime');
	const listEl = document.getElementById('commitList');
	return {
		bootMs: Number(bootMs.toFixed(2)),
		domContentLoadedMs: Number(domContentLoadedMs.toFixed(2)),
		loadEventMs: Number(loadEventMs.toFixed(2)),
		uptimeHydratedMs: uptimeDone === null ? null : Number(uptimeDone.toFixed(2)),
		uptimeText: uptimeEl ? (uptimeEl.textContent || '').trim() : '',
		commitsLoadMs: commitsDone === null ? null : Number(commitsDone.toFixed(2)),
		commitCount: listEl ? listEl.querySelectorAll('li').length : 0,
		domNodes: document.querySelectorAll('*').length,
		hasSettingsMenu: Boolean(document.querySelector('#pmMenu, #settingsMenu')),
		title: document.title || '',
		evalElapsedMs: Number((performance.now() - tStart).toFixed(2)),
	};
})()`;

async function handleScreenshot(
	positional: string[],
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const outFlag = getStringFlag(flags, 'out');
	if (!outFlag) {
		io.stderr(
			'Usage: stomp screenshot [url-or-home] --out <path.png> [--width W] [--height H] [--wait-ms MS] [--wait-selector CSS] [--timeout-ms MS] [--server URL]\n',
		);
		return 1;
	}

	const binaryPath = requireWebviewBinary(io);
	if (!binaryPath) return 1;

	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const outPath = path.resolve(io.cwd(), outFlag);
	const outDir = path.dirname(outPath);
	if (!fs.existsSync(outDir)) {
		fs.mkdirSync(outDir, { recursive: true });
	}

	const rawTarget = positional[0] ?? getStringFlag(flags, 'url');
	const session = await resolveHolyWispSession(
		io,
		getStringFlag(flags, 'server'),
		flags.get('attach') === true,
	);
	const targetSpec = resolveTargetSpec(rawTarget, {
		serverUrl: session.serverUrl,
		worker: flags.get('worker') === true,
		proxy: flags.get('proxy') === true,
	});

	let server: EphemeralServerHandle | null = null;
	if (targetSpec.needsEphemeralServer) {
		const repoRoot = resolveRepoRoot(io.cwd(), io.env);
		if (!repoRoot) {
			io.stderr(
				'Could not locate PowerMouse repository root for demo/server.js\n',
			);
			return 1;
		}
		server = await startEphemeralServer({
			repoRoot,
			env: io.env,
			testMode: true,
			holyWispRuntime: session.runtime,
		});
	}

	try {
		const targetUrl = targetSpec.buildUrl(server ? server.url : null);
		const headless = flags.get('headful') !== true;
		const webviewArgs = [
			'--ephemeral',
			headless ? '--headless' : '--headful',
			'--url',
			targetUrl,
			'--screenshot',
			outPath,
		];
		const width = getStringFlag(flags, 'width');
		const height = getStringFlag(flags, 'height');
		const waitMs = getStringFlag(flags, 'wait-ms');
		const waitSelector = getStringFlag(flags, 'wait-selector');
		const timeoutMs = getStringFlag(flags, 'timeout-ms');
		if (width) webviewArgs.push('--width', width);
		if (height) webviewArgs.push('--height', height);
		if (waitMs) webviewArgs.push('--wait-ms', waitMs);
		if (waitSelector) webviewArgs.push('--wait-selector', waitSelector);
		if (timeoutMs) webviewArgs.push('--timeout-ms', timeoutMs);
		if (flags.get('dump-console') === true) webviewArgs.push('--dump-console');

		const res = await runWebviewProcess(binaryPath, webviewArgs, {
			headless,
			capture: true,
			cwd: io.cwd(),
			env: io.env,
		});
		if (res.stdout) io.stdout(res.stdout);
		if (res.stderr) io.stderr(res.stderr);
		return res.status;
	} finally {
		if (server) await server.stop();
	}
}

async function handleEval(
	positional: string[],
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const jsExpr = getStringFlag(flags, 'js');
	if (!jsExpr) {
		io.stderr(
			'Usage: stomp eval [url-or-home] --js "<expr>" [--wait-ms MS] [--wait-selector CSS] [--timeout-ms MS] [--server URL]\n',
		);
		return 1;
	}

	const binaryPath = requireWebviewBinary(io);
	if (!binaryPath) return 1;

	const rawTarget = positional[0] ?? getStringFlag(flags, 'url');
	const session = await resolveHolyWispSession(
		io,
		getStringFlag(flags, 'server'),
		flags.get('attach') === true,
	);
	const targetSpec = resolveTargetSpec(rawTarget, {
		serverUrl: session.serverUrl,
		worker: flags.get('worker') === true,
		proxy: flags.get('proxy') === true,
	});

	let server: EphemeralServerHandle | null = null;
	if (targetSpec.needsEphemeralServer) {
		const repoRoot = resolveRepoRoot(io.cwd(), io.env);
		if (!repoRoot) {
			io.stderr(
				'Could not locate PowerMouse repository root for demo/server.js\n',
			);
			return 1;
		}
		server = await startEphemeralServer({
			repoRoot,
			env: io.env,
			testMode: true,
			holyWispRuntime: session.runtime,
		});
	}

	try {
		const targetUrl = targetSpec.buildUrl(server ? server.url : null);
		const headless = flags.get('headful') !== true;
		const webviewArgs = [
			'--ephemeral',
			headless ? '--headless' : '--headful',
			'--url',
			targetUrl,
			'--eval',
			jsExpr,
		];
		const width = getStringFlag(flags, 'width');
		const height = getStringFlag(flags, 'height');
		const waitMs = getStringFlag(flags, 'wait-ms');
		const waitSelector = getStringFlag(flags, 'wait-selector');
		const timeoutMs = getStringFlag(flags, 'timeout-ms');
		if (width) webviewArgs.push('--width', width);
		if (height) webviewArgs.push('--height', height);
		if (waitMs) webviewArgs.push('--wait-ms', waitMs);
		if (waitSelector) webviewArgs.push('--wait-selector', waitSelector);
		if (timeoutMs) webviewArgs.push('--timeout-ms', timeoutMs);
		if (flags.get('dump-console') === true) webviewArgs.push('--dump-console');

		const res = await runWebviewProcess(binaryPath, webviewArgs, {
			headless,
			capture: true,
			cwd: io.cwd(),
			env: io.env,
		});
		if (res.stdout) io.stdout(res.stdout);
		if (res.stderr) io.stderr(res.stderr);
		return res.status;
	} finally {
		if (server) await server.stop();
	}
}

async function handleVmBench(
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const iterations = getPositiveIntFlag(flags, 'iterations', 200);
	const report = runBenchmark(iterations);
	if (flags.get('json') === true) {
		io.stdout(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	}

	io.stdout(`Stomp Runtime Benchmark (${report.iterations} iterations)\n`);
	for (const tier of report.tiers) {
		const extra: string[] = [];
		if (tier.stats) {
			extra.push(`tier=${tier.stats.tier}`);
			if (tier.stats.jitPromotions > 0) {
				extra.push(`jitPromotions=${tier.stats.jitPromotions}`);
			}
			if (tier.stats.icHits > 0) {
				extra.push(`icHits=${tier.stats.icHits}`);
			}
			if (tier.stats.cachedDataHits > 0) {
				extra.push(`cachedDataHits=${tier.stats.cachedDataHits}`);
			}
		}
		if (tier.estgBytes !== undefined) {
			extra.push(`estg=${tier.estgBytes}B`);
		}
		io.stdout(
			`  ${tier.name.padEnd(26)} ${tier.totalMs.toFixed(2).padStart(8)} ms  ${Math.round(tier.opsPerSec).toString().padStart(8)} ops/s  (${extra.join(', ')})\n`,
		);
	}
	return 0;
}

async function handleBench(
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	if (flags.get('vm') === true) {
		return handleVmBench(flags, io);
	}

	const binaryPath = requireWebviewBinary(io);
	if (!binaryPath) return 1;

	const rounds = getPositiveIntFlag(flags, 'rounds', 3);
	const engineArg = (getStringFlag(flags, 'engine') ?? 'both').toLowerCase();
	if (
		engineArg !== 'shadow' &&
		engineArg !== 'iframe' &&
		engineArg !== 'both'
	) {
		io.stderr(
			`Invalid --engine value "${engineArg}". Expected shadow, iframe, or both.\n`,
		);
		return 1;
	}
	const engines: Array<'iframe' | 'shadow'> =
		engineArg === 'both' ? ['iframe', 'shadow'] : [engineArg];

	const session = await resolveHolyWispSession(
		io,
		getStringFlag(flags, 'server'),
		flags.get('attach') === true,
	);
	const serverFlag = session.serverUrl;
	let server: EphemeralServerHandle | null = null;
	if (!serverFlag) {
		const repoRoot = resolveRepoRoot(io.cwd(), io.env);
		if (!repoRoot) {
			io.stderr(
				'Could not locate PowerMouse repository root for demo/server.js\n',
			);
			return 1;
		}
		server = await startEphemeralServer({
			repoRoot,
			env: io.env,
			testMode: true,
			holyWispRuntime: session.runtime,
		});
	}

	const baseOrigin = stripTrailingSlashes(serverFlag ?? server?.url ?? '');
	const headless = flags.get('headful') !== true;
	const samples: WebviewBenchRound[] = [];

	try {
		for (let round = 1; round <= rounds; round++) {
			for (const engine of engines) {
				const url =
					engine === 'shadow'
						? `${baseOrigin}/?engine=shadow`
						: `${baseOrigin}/`;
				const t0 = performance.now();
				const res = await runWebviewProcess(
					binaryPath,
					[
						'--ephemeral',
						headless ? '--headless' : '--headful',
						'--url',
						url,
						'--wait-selector',
						'#uptime',
						'--wait-ms',
						'150',
						'--timeout-ms',
						'20000',
						'--eval',
						POWERMOUSE_BENCH_JS,
					],
					{
						headless,
						capture: true,
						cwd: io.cwd(),
						env: io.env,
					},
				);
				const wallMs = Number((performance.now() - t0).toFixed(2));
				if (res.status !== 0) {
					io.stderr(
						`Bench failed (engine=${engine}, round=${round}, status=${res.status}): ${res.stderr.trim()}\n`,
					);
					return res.status || 1;
				}
				const data = parseEvalOutput(res.stdout) as Record<string, unknown>;
				samples.push({
					engine,
					round,
					wallMs,
					bootMs: Number(data.bootMs ?? 0),
					domContentLoadedMs: Number(data.domContentLoadedMs ?? 0),
					loadEventMs: Number(data.loadEventMs ?? 0),
					uptimeHydratedMs:
						typeof data.uptimeHydratedMs === 'number'
							? data.uptimeHydratedMs
							: null,
					uptimeText: String(data.uptimeText ?? ''),
					commitsLoadMs:
						typeof data.commitsLoadMs === 'number' ? data.commitsLoadMs : null,
					commitCount: Number(data.commitCount ?? 0),
					domNodes: Number(data.domNodes ?? 0),
					hasSettingsMenu: Boolean(data.hasSettingsMenu),
					title: String(data.title ?? ''),
				});
			}
		}
	} finally {
		if (server) await server.stop();
	}

	const summary: WebviewBenchEngineSummary[] = engines.map((engine) => {
		const group = samples.filter((s) => s.engine === engine);
		const uptimeVals = group
			.map((s) => s.uptimeHydratedMs)
			.filter((v): v is number => v !== null);
		const commitVals = group
			.map((s) => s.commitsLoadMs)
			.filter((v): v is number => v !== null);
		return {
			engine,
			rounds: group.length,
			medianWallMs: Number(median(group.map((s) => s.wallMs)).toFixed(2)),
			meanWallMs: Number(mean(group.map((s) => s.wallMs)).toFixed(2)),
			medianBootMs: Number(median(group.map((s) => s.bootMs)).toFixed(2)),
			medianUptimeMs:
				uptimeVals.length > 0 ? Number(median(uptimeVals).toFixed(2)) : null,
			medianCommitsMs:
				commitVals.length > 0 ? Number(median(commitVals).toFixed(2)) : null,
			medianCommitCount: Math.round(median(group.map((s) => s.commitCount))),
			medianDomNodes: Math.round(median(group.map((s) => s.domNodes))),
		};
	});

	const report: WebviewBenchReport = {
		mode: 'webview',
		rounds,
		engines,
		summary,
		samples,
	};

	if (flags.get('json') === true) {
		io.stdout(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	}

	io.stdout(
		`PowerMouse WebView Benchmark (${rounds} round${rounds === 1 ? '' : 's'}, engines: ${engines.join(', ')})\n`,
	);
	io.stdout(
		'  Engine    Wall(med)   Boot(med)   Uptime(med)  Commits(med)  Commits  DOM Nodes\n',
	);
	io.stdout(
		'  --------  ----------  ----------  -----------  ------------  -------  ---------\n',
	);
	for (const row of summary) {
		const fmtMs = (v: number | null): string =>
			v === null ? 'n/a' : `${v.toFixed(1)} ms`;
		io.stdout(
			`  ${row.engine.padEnd(8)}  ${fmtMs(row.medianWallMs).padStart(10)}  ${fmtMs(row.medianBootMs).padStart(10)}  ${fmtMs(row.medianUptimeMs).padStart(11)}  ${fmtMs(row.medianCommitsMs).padStart(12)}  ${String(row.medianCommitCount).padStart(7)}  ${String(row.medianDomNodes).padStart(9)}\n`,
		);
	}
	return 0;
}

function collectUnitTestFiles(repoRoot: string): string[] {
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const files: string[] = [];

	const storeNames = path.join(repoRoot, 'test/store-names.mjs');
	if (fs.existsSync(storeNames)) {
		files.push('test/store-names.mjs');
	}

	const dirs = ['test/vdom', 'test/realm', 'test/adversarial'];
	for (const relDir of dirs) {
		const fullDir = path.join(repoRoot, relDir);
		if (!fs.existsSync(fullDir) || typeof fs.readdirSync !== 'function') {
			continue;
		}
		const entries = fs
			.readdirSync(fullDir)
			.filter((name) => name.endsWith('.test.mjs'))
			.sort();
		for (const entry of entries) {
			files.push(`${relDir}/${entry}`);
		}
	}
	return files;
}

async function runWebviewSmokeCheck(
	repoRoot: string,
	serverFlag: string | undefined,
	io: CliIO,
	headless = true,
): Promise<number> {
	const binaryPath = requireWebviewBinary(io);
	if (!binaryPath) return 1;

	let server: EphemeralServerHandle | null = null;
	if (!serverFlag) {
		server = await startEphemeralServer({
			repoRoot,
			env: io.env,
			testMode: true,
		});
	}

	const targetUrl = `${stripTrailingSlashes(serverFlag ?? server?.url ?? '')}/`;
	const smokeJs = `(async () => {
		const waitUntil = async (fn, maxMs) => {
			const deadline = performance.now() + maxMs;
			while (performance.now() < deadline) {
				if (fn()) return true;
				await new Promise((r) => setTimeout(r, 40));
			}
			return false;
		};
		const uptimeReady = await waitUntil(() => {
			const el = document.getElementById('uptime');
			const t = el ? (el.textContent || '').trim() : '';
			return t.length > 0 && t !== '\\u2026' && t !== '...' && t !== 'unavailable';
		}, 6000);
		const commitsReady = await waitUntil(() => {
			const list = document.getElementById('commitList');
			return Boolean(list && list.querySelectorAll('li').length > 0);
		}, 6000);
		const uptimeText = (document.getElementById('uptime')?.textContent || '').trim();
		const commitCount = document.querySelectorAll('#commitList li').length;
		const hasSettingsMenu = Boolean(
			document.querySelector('#settingsMenu, #pmMenu'),
		);
		const hasSettingsButton = Boolean(document.querySelector('#settingsTab'));
		return {
			title: document.title || '',
			uptimeReady,
			uptimeText,
			commitsReady,
			commitCount,
			hasSettingsMenu,
			hasSettingsButton,
		};
	})()`;

	try {
		const res = await runWebviewProcess(
			binaryPath,
			[
				'--ephemeral',
				headless ? '--headless' : '--headful',
				'--dump-console',
				'--url',
				targetUrl,
				'--wait-selector',
				'#uptime',
				'--wait-ms',
				'200',
				'--timeout-ms',
				'20000',
				'--eval',
				smokeJs,
			],
			{
				headless,
				capture: true,
				cwd: repoRoot,
				env: io.env,
			},
		);

		if (res.status !== 0) {
			io.stderr(
				`[stomp test --webview] WebView exited with status ${res.status}\n${res.stderr}`,
			);
			return res.status || 1;
		}

		const data = parseEvalOutput(res.stdout) as {
			title: string;
			uptimeReady: boolean;
			uptimeText: string;
			commitsReady: boolean;
			commitCount: number;
			hasSettingsMenu: boolean;
			hasSettingsButton: boolean;
		};

		const errRe =
			/\[(error|onerror|unhandledrejection)\]|Uncaught |ReferenceError|TypeError|SyntaxError/i;
		const pageErrors = errRe.test(res.stderr)
			? res.stderr.split(/\r?\n/).filter((line) => errRe.test(line))
			: [];

		const failures: string[] = [];
		if (!data.uptimeReady) {
			failures.push(`uptime did not hydrate (text="${data.uptimeText}")`);
		}
		if (!data.commitsReady || data.commitCount === 0) {
			failures.push(`commits did not load (count=${data.commitCount})`);
		}
		if (!data.hasSettingsMenu) {
			failures.push('settings menu (#pmMenu / #settingsMenu) not found');
		}
		if (pageErrors.length > 0) {
			failures.push(
				`page reported ${pageErrors.length} error(s): ${pageErrors[0]}`,
			);
		}

		if (failures.length > 0) {
			io.stderr(`[stomp test --webview] FAIL:\n`);
			for (const f of failures) io.stderr(`  - ${f}\n`);
			return 1;
		}

		io.stdout(
			`[stomp test --webview] PASS: title="${data.title}", uptime="${data.uptimeText}", commits=${data.commitCount}, settingsMenu=ok, errors=0\n`,
		);
		return 0;
	} finally {
		if (server) await server.stop();
	}
}

async function handleTest(
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const proc = getNodeProcess();
	const repoRoot = resolveRepoRoot(io.cwd(), io.env);
	if (!repoRoot) {
		io.stderr('Could not locate PowerMouse repository root.\n');
		return 1;
	}

	const allFiles = collectUnitTestFiles(repoRoot);
	if (allFiles.length === 0) {
		io.stderr('No unit test files found.\n');
		return 1;
	}

	const filter = getStringFlag(flags, 'filter');
	let selectedFiles = allFiles;
	const nodeArgs = ['--test'];

	if (filter) {
		const lower = filter.toLowerCase();
		const byPath = allFiles.filter((f) => f.toLowerCase().includes(lower));
		if (byPath.length > 0) {
			selectedFiles = byPath;
		} else {
			nodeArgs.push('--test-name-pattern', filter);
		}
	}

	for (const file of selectedFiles) {
		nodeArgs.push(file);
	}
	const nodeBin = proc?.execPath || 'node';
	const unitRes = cp.spawnSync(nodeBin, nodeArgs, {
		cwd: repoRoot,
		env: io.env,
		stdio: 'inherit',
	});
	if (unitRes.error) {
		io.stderr(`Failed to run node --test: ${unitRes.error.message}\n`);
		return 1;
	}
	if ((unitRes.status ?? 0) !== 0) {
		return unitRes.status ?? 1;
	}

	if (flags.get('webview') === true) {
		return await runWebviewSmokeCheck(
			repoRoot,
			getStringFlag(flags, 'server'),
			io,
			flags.get('headful') !== true,
		);
	}
	return 0;
}

async function handleCheck(
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const repoRoot = resolveRepoRoot(io.cwd(), io.env);
	if (!repoRoot) {
		io.stderr('Could not locate PowerMouse repository root.\n');
		return 1;
	}

	const steps: Array<{ label: string; command: string; args: string[] }> = [
		{ label: 'prettier', command: 'npx', args: ['prettier', '--check', '.'] },
		{ label: 'build', command: 'npm', args: ['run', 'build'] },
		{ label: 'lint', command: 'npm', args: ['run', 'lint'] },
		{ label: 'check:prose', command: 'npm', args: ['run', 'check:prose'] },
	];

	for (const step of steps) {
		io.stdout(`[stomp check] ${step.label}...\n`);
		const res = cp.spawnSync(step.command, step.args, {
			cwd: repoRoot,
			env: io.env,
			stdio: 'inherit',
		});
		if (res.error) {
			io.stderr(`[stomp check] ${step.label} failed: ${res.error.message}\n`);
			return 1;
		}
		if ((res.status ?? 0) !== 0) {
			return res.status ?? 1;
		}
	}

	io.stdout('[stomp check] test...\n');
	return await handleTest(flags, io);
}

const APP_FLAGS = new Set([
	'--web-root',
	'--headless-screenshot',
	'--width',
	'--height',
	'--html',
	'--url',
	'--title',
	'--profile',
	'--ephemeral',
	'--devtools',
	'--dump-console',
	'--timeout-ms',
	'--server',
	'--worker',
	'--engine',
	'--proxy',
	'--attach',
]);

function isAppLaunchArg(arg: string): boolean {
	if (isAbsoluteUrl(arg) || arg.startsWith('/')) {
		return true;
	}
	const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
	return APP_FLAGS.has(flagName);
}

function normalizeRustAppArgs(args: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--engine') {
			i++;
			continue;
		}
		if (a.startsWith('--engine=')) {
			continue;
		}
		if (i === 0 && isAbsoluteUrl(a)) {
			out.push('--url', a);
		} else {
			out.push(a);
		}
	}
	return out;
}

function handleLaunchRustApp(args: string[], io: CliIO): number {
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const cwd = io.cwd();
	const pkgRoot = resolveRepoRoot(cwd, io.env);

	const relPaths = [
		'native/stomp-desktop/target/release/stomp',
		'native/stomp-desktop/target/release/stomp-desktop',
		'native/stomp-desktop/target/debug/stomp',
		'native/stomp-desktop/target/debug/stomp-desktop',
		'native/stomp-desktop',
		'native/target/release/stomp-desktop',
		'native/build/stomp-desktop',
	];

	const rawCandidates: Array<string | undefined> = [
		io.env.STOMP_APP_BIN,
		io.env.STOMP_DESKTOP_BIN,
	];
	const roots = pkgRoot && pkgRoot !== cwd ? [cwd, pkgRoot] : [cwd];
	for (const root of roots) {
		for (const rel of relPaths) {
			rawCandidates.push(path.resolve(root, rel));
		}
	}
	const candidates = Array.from(
		new Set(
			rawCandidates.filter(
				(p): p is string => typeof p === 'string' && p.length > 0,
			),
		),
	);

	const found = candidates.find((candidate) => {
		try {
			return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
		} catch {
			return false;
		}
	});

	if (!found) {
		io.stderr(
			[
				'Stomp Rust desktop binary not found.',
				'Checked paths:',
				...candidates.map((c) => `  - ${c}`),
				'',
				'Build the Rust desktop app first (or set STOMP_APP_BIN):',
				'  cd native/stomp-desktop && cargo build --release',
				'',
			].join('\n'),
		);
		return 1;
	}

	const normalizedArgs = normalizeRustAppArgs(args);
	const hasWebRoot = normalizedArgs.some(
		(a) => a === '--web-root' || a.startsWith('--web-root='),
	);
	if (!hasWebRoot) {
		const cwdWebRoot = path.join(cwd, 'demo/public');
		const pkgWebRoot = pkgRoot ? path.join(pkgRoot, 'demo/public') : null;
		if (fs.existsSync(cwdWebRoot)) {
			normalizedArgs.push('--web-root', cwdWebRoot);
		} else if (pkgWebRoot && fs.existsSync(pkgWebRoot)) {
			normalizedArgs.push('--web-root', pkgWebRoot);
		}
	}

	const result = cp.spawnSync(found, normalizedArgs, {
		stdio: 'inherit',
		cwd,
	});
	if (result.error) {
		io.stderr(`Failed to launch ${found}: ${result.error.message}\n`);
		return 1;
	}
	return result.status ?? 0;
}

async function handleLaunchApp(args: string[], io: CliIO): Promise<number> {
	const { positional, flags } = parseFlags(args);
	if (flags.get('help') === true) {
		printHelp(io);
		return 0;
	}
	const engine = (getStringFlag(flags, 'engine') ?? 'webview').toLowerCase();
	if (engine === 'rust') {
		return handleLaunchRustApp(args, io);
	}
	if (engine !== 'webview') {
		io.stderr(`Unknown --engine "${engine}". Expected webview or rust.\n`);
		return 1;
	}

	const binaryPath = requireWebviewBinary(io);
	if (!binaryPath) return 1;

	const rawTarget = positional[0] ?? getStringFlag(flags, 'url');
	const session = await resolveHolyWispSession(
		io,
		getStringFlag(flags, 'server'),
		flags.get('attach') === true,
	);
	const targetSpec = resolveTargetSpec(rawTarget, {
		serverUrl: session.serverUrl,
		worker: flags.get('worker') === true,
		proxy: flags.get('proxy') === true,
	});

	let server: EphemeralServerHandle | null = null;
	if (targetSpec.needsEphemeralServer) {
		const repoRoot = resolveRepoRoot(io.cwd(), io.env);
		if (!repoRoot) {
			io.stderr(
				'Could not locate PowerMouse repository root for demo/server.js\n',
			);
			return 1;
		}
		server = await startEphemeralServer({
			repoRoot,
			env: io.env,
			testMode: false,
			holyWispRuntime: session.runtime,
		});
	}

	try {
		const targetUrl = targetSpec.buildUrl(server ? server.url : null);
		const webviewArgs = ['--url', targetUrl];
		const width = getStringFlag(flags, 'width');
		const height = getStringFlag(flags, 'height');
		const title = getStringFlag(flags, 'title');
		const profile = getStringFlag(flags, 'profile');
		const timeoutMs = getStringFlag(flags, 'timeout-ms');
		if (width) webviewArgs.push('--width', width);
		if (height) webviewArgs.push('--height', height);
		if (title) webviewArgs.push('--title', title);
		if (profile) webviewArgs.push('--profile', profile);
		if (timeoutMs) webviewArgs.push('--timeout-ms', timeoutMs);
		if (flags.get('ephemeral') === true) webviewArgs.push('--ephemeral');
		if (flags.get('devtools') === true) webviewArgs.push('--devtools');
		if (flags.get('dump-console') === true) webviewArgs.push('--dump-console');

		const res = await runWebviewProcess(binaryPath, webviewArgs, {
			headless: false,
			capture: false,
			cwd: io.cwd(),
			env: io.env,
		});
		if (res.stderr) io.stderr(res.stderr);
		return res.status;
	} finally {
		if (server) await server.stop();
	}
}

const STOMP_CLI_CAPABILITIES = [
	'webview',
	'driver',
	'screenshot',
	'eval',
	'bench',
	'test',
	'suite',
	'runtime-attach',
	'loopback',
	'hosts',
] as const;

async function handleDriver(
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const { binaryPath, buildError } = resolveWebviewBinary({
		cwd: io.cwd(),
		env: io.env,
		autoBuild: true,
		io,
	});
	if (!binaryPath) {
		io.stderr(
			`stomp-webview binary is unavailable${buildError ? `: ${buildError}` : ''}\n`,
		);
		return 1;
	}

	const headless = flags.get('headful') !== true;
	const driverArgs = ['--driver', headless ? '--headless' : '--headful'];
	const width = getStringFlag(flags, 'width');
	const height = getStringFlag(flags, 'height');
	const profile = getStringFlag(flags, 'profile');
	if (width) driverArgs.push('--width', width);
	if (height) driverArgs.push('--height', height);
	if (profile) {
		driverArgs.push('--profile', profile);
	} else if (flags.get('ephemeral') === true) {
		driverArgs.push('--ephemeral');
	}

	const spec = buildWebviewCommand(binaryPath, driverArgs, {
		headless,
		env: io.env,
	});
	const res = cp.spawnSync(spec.command, spec.args, {
		cwd: io.cwd(),
		env: io.env,
		stdio: 'inherit',
	});
	if (res.error) {
		io.stderr(`Failed to run stomp-webview --driver: ${res.error.message}\n`);
		return 1;
	}
	return res.status ?? 0;
}

async function handleSuite(
	positional: string[],
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const rawName = positional[0];
	if (!rawName) {
		io.stderr('Usage: stomp suite <name> [--server URL]\n');
		return 1;
	}
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const proc = getNodeProcess();
	const repoRoot = resolveRepoRoot(io.cwd(), io.env);
	if (!repoRoot) {
		io.stderr('Could not locate PowerMouse repository root.\n');
		return 1;
	}

	const fileName = rawName.endsWith('.mjs') ? rawName : `${rawName}.mjs`;
	const suitePath = path.join(repoRoot, 'test', 'suites', fileName);
	if (!fs.existsSync(suitePath)) {
		io.stderr(`Suite not found: ${suitePath}\n`);
		return 1;
	}

	const driverBundle = path.join(repoRoot, 'dist', 'stomp-driver.mjs');
	if (!fs.existsSync(driverBundle)) {
		io.stderr(
			'dist/stomp-driver.mjs is missing; run `npm run build` before `stomp suite`.\n',
		);
		return 1;
	}

	const env: Record<string, string | undefined> = {
		...io.env,
		STOMP_DRIVER: '1',
	};
	const serverUrl = getStringFlag(flags, 'server');
	if (serverUrl) {
		try {
			const parsed = new URL(serverUrl);
			if (parsed.port) env.PORT = parsed.port;
		} catch {
			// Leave PORT unchanged if server URL cannot be parsed.
		}
	}

	const nodeBin = proc?.execPath || 'node';
	const res = cp.spawnSync(nodeBin, [suitePath, ...positional.slice(1)], {
		cwd: repoRoot,
		env,
		stdio: 'inherit',
	});
	if (res.error) {
		io.stderr(`Failed to run suite ${rawName}: ${res.error.message}\n`);
		return 1;
	}
	return res.status ?? 0;
}

function resolveSelfBinPath(): string {
	try {
		const urlMod = getBuiltin<NodeUrlLike>('node:url');
		if (
			typeof import.meta?.url === 'string' &&
			import.meta.url.startsWith('file:') &&
			typeof urlMod.fileURLToPath === 'function'
		) {
			return urlMod.fileURLToPath(import.meta.url);
		}
	} catch {
		// Fall back to process.argv[1].
	}
	return getNodeProcess()?.argv?.[1] ?? 'stomp';
}

function buildVersionJson(io: CliIO): {
	name: string;
	version: string;
	bin: string;
	webview: string | null;
	webview_available: boolean;
	capabilities: string[];
} {
	const webviewRes = resolveWebviewBinary({
		cwd: io.cwd(),
		env: io.env,
		autoBuild: false,
	});
	return {
		name: 'stomp',
		version: resolveInstalledCliVersion(),
		bin: resolveSelfBinPath(),
		webview: webviewRes.binaryPath,
		webview_available: Boolean(webviewRes.binaryPath),
		capabilities: [...STOMP_CLI_CAPABILITIES],
	};
}

async function handleRuntime(
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const runtime = await discoverHolyWispRuntime({ env: io.env });
	const asJson = flags.get('json') === true;

	if (!runtime) {
		if (asJson) {
			io.stdout(`${JSON.stringify({ running: false }, null, 2)}\n`);
		} else {
			io.stdout('holyWisp runtime: not running\n');
		}
		return 0;
	}

	const payload = {
		running: true,
		source: runtime.source,
		manifest_path: runtime.manifestPath,
		pid: runtime.manifest.pid,
		version: runtime.manifest.version,
		ws_url: runtime.wsUrl,
		wt_url: runtime.wtUrl,
		http_url: runtime.httpUrl,
		control_url: runtime.controlUrl,
		capabilities: runtime.manifest.capabilities ?? [],
	};
	if (asJson) {
		io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
		return 0;
	}

	io.stdout(`holyWisp runtime: running (${runtime.source})\n`);
	if (runtime.manifestPath)
		io.stdout(`  manifest:     ${runtime.manifestPath}\n`);
	io.stdout(`  pid:          ${runtime.manifest.pid}\n`);
	io.stdout(`  version:      ${runtime.manifest.version}\n`);
	if (runtime.wsUrl) io.stdout(`  ws_url:       ${runtime.wsUrl}\n`);
	if (runtime.wtUrl) io.stdout(`  wt_url:       ${runtime.wtUrl}\n`);
	if (runtime.httpUrl) io.stdout(`  http_url:     ${runtime.httpUrl}\n`);
	if (runtime.controlUrl) io.stdout(`  control_url:  ${runtime.controlUrl}\n`);
	if (runtime.manifest.capabilities?.length) {
		io.stdout(`  capabilities: ${runtime.manifest.capabilities.join(', ')}\n`);
	}
	return 0;
}

async function handleHosts(
	positional: string[],
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const action = (positional[0] ?? 'list').toLowerCase();
	const asJson = flags.get('json') === true;
	const runtime = await discoverHolyWispRuntime({ env: io.env });
	const client = runtime?.controlUrl
		? new HolyWispControlClient({
				baseUrl: runtime.controlUrl,
				authToken: runtime.authToken,
			})
		: null;

	if (action === 'list' || action === 'ls') {
		const table = new UnifiedHostsTable();
		const osEntries = readSystemHostsFile({ env: io.env });
		table.replaceSource('os', osEntries);
		let live = false;
		if (client) {
			await table.syncFromControlClient(client);
			live = true;
		}
		const entries = table.entries();
		if (asJson) {
			io.stdout(
				`${JSON.stringify(
					{
						source: live ? 'unified' : 'os',
						readonly: !live,
						hosts: entries,
					},
					null,
					2,
				)}\n`,
			);
			return 0;
		}
		if (entries.length === 0) {
			io.stdout('No host entries found.\n');
			return 0;
		}
		for (const entry of entries) {
			io.stdout(
				`${entry.ip.padEnd(18)} ${entry.host.padEnd(32)} (${entry.source})\n`,
			);
		}
		return 0;
	}

	if (action === 'add' || action === 'set') {
		const host = positional[1];
		const ip = positional[2];
		if (!host || !ip) {
			io.stderr('Usage: stomp hosts add <host> <ip> [--json]\n');
			return 1;
		}
		if (!client) {
			io.stderr(
				'holyWisp runtime is not running; cannot add host entry without /_hw/ control API.\n',
			);
			return 1;
		}
		const result = await client.upsertHost(host, ip, 'stomp');
		if (asJson) {
			io.stdout(`${JSON.stringify({ ok: true, host, ip, result }, null, 2)}\n`);
		} else {
			io.stdout(`Added host ${host} -> ${ip}\n`);
		}
		return 0;
	}

	if (action === 'remove' || action === 'rm' || action === 'delete') {
		const host = positional[1];
		if (!host) {
			io.stderr('Usage: stomp hosts remove <host> [--json]\n');
			return 1;
		}
		if (!client) {
			io.stderr(
				'holyWisp runtime is not running; cannot remove host entry without /_hw/ control API.\n',
			);
			return 1;
		}
		const result = await client.deleteHost(host);
		if (asJson) {
			io.stdout(`${JSON.stringify({ ok: true, host, result }, null, 2)}\n`);
		} else {
			io.stdout(`Removed host ${host}\n`);
		}
		return 0;
	}

	io.stderr(
		`Unknown hosts action "${action}". Expected list, add, or remove.\n`,
	);
	return 1;
}

async function handleListeners(
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const asJson = flags.get('json') === true;
	const runtime = await discoverHolyWispRuntime({ env: io.env });
	if (!runtime?.controlUrl) {
		if (asJson) {
			io.stdout(
				`${JSON.stringify({ running: false, listeners: [] }, null, 2)}\n`,
			);
		} else {
			io.stdout('holyWisp runtime: not running (no active listeners)\n');
		}
		return 0;
	}

	const client = new HolyWispControlClient({
		baseUrl: runtime.controlUrl,
		authToken: runtime.authToken,
	});
	const listeners = await client.listListeners();
	if (asJson) {
		io.stdout(`${JSON.stringify({ running: true, listeners }, null, 2)}\n`);
		return 0;
	}
	if (listeners.length === 0) {
		io.stdout('No active loopback/VLAN listeners.\n');
		return 0;
	}
	for (const l of listeners) {
		const owner = l.owner ? ` (${l.owner})` : '';
		io.stdout(`${String(l.proto).padEnd(6)} ${l.ip}:${l.port}${owner}\n`);
	}
	return 0;
}

export type CompletionShell = 'bash' | 'zsh' | 'fish' | 'powershell';

export interface ShellCompletionInstallResult {
	ok: boolean;
	shell: CompletionShell;
	completionPath: string;
	rcFilesUpdated: string[];
	rcFilesSkipped: boolean;
}

/** Generates a Bash 3.2+ compatible completion script for the stomp CLI. */
export function generateBashCompletion(): string {
	return [
		'# bash completion for stomp (Bash 3.2+ compatible)',
		'_stomp_completions() {',
		'  COMPREPLY=()',
		'  local cur prev prev2 cmd i word',
		'  cur="${COMP_WORDS[COMP_CWORD]}"',
		'  prev=""',
		'  prev2=""',
		'  if [ "$COMP_CWORD" -gt 0 ]; then',
		'    prev="${COMP_WORDS[COMP_CWORD-1]}"',
		'  fi',
		'  if [ "$COMP_CWORD" -gt 1 ]; then',
		'    prev2="${COMP_WORDS[COMP_CWORD-2]}"',
		'  fi',
		'',
		'  local top_cmds="open screenshot eval bench runtime hosts listeners install completion completions test suite driver check run dev fetch help version -h --help -v --version"',
		'  local open_flags="--worker --attach --server --width --height --title --profile --ephemeral --devtools --dump-console --engine -h --help"',
		'',
		'  if [ "$COMP_CWORD" -eq 1 ]; then',
		'    case "$cur" in',
		'      --*=*)',
		'        ;;',
		'      -*)',
		'        COMPREPLY=( $(compgen -W "-h --help -v --version $open_flags" -- "$cur") )',
		'        return 0',
		'        ;;',
		'      *)',
		'        COMPREPLY=( $(compgen -W "$top_cmds" -- "$cur") )',
		'        return 0',
		'        ;;',
		'    esac',
		'  fi',
		'',
		'  cmd=""',
		'  i=1',
		'  while [ "$i" -lt "$COMP_CWORD" ]; do',
		'    word="${COMP_WORDS[$i]}"',
		'    case "$word" in',
		'      open|screenshot|eval|bench|runtime|hosts|listeners|install|completion|completions|test|suite|driver|check|run|dev|fetch|help|version)',
		'        cmd="$word"',
		'        break',
		'        ;;',
		'      --worker|--attach|--ephemeral|--devtools|--dump-console|--headful|--vm|--json|--webview|--no-cache|--all|--html|--install|-h|--help|-v|--version)',
		'        ;;',
		'      --*=*)',
		'        ;;',
		'      --*)',
		'        if [ $((i + 1)) -lt "$COMP_CWORD" ] && [ "${COMP_WORDS[$((i + 1))]}" = "=" ]; then',
		'          i=$((i + 2))',
		'        else',
		'          i=$((i + 1))',
		'        fi',
		'        ;;',
		'      *)',
		'        cmd="open"',
		'        break',
		'        ;;',
		'    esac',
		'    i=$((i + 1))',
		'  done',
		'  if [ -z "$cmd" ]; then',
		'    cmd="open"',
		'  fi',
		'',
		'  local val_flag="" val_cur="$cur" val_prefix=""',
		'  case "$cur" in',
		'    --*=*)',
		'      val_flag="${cur%%=*}"',
		'      val_cur="${cur#*=}"',
		'      val_prefix="${val_flag}="',
		'      ;;',
		'    *)',
		'      if [ "$prev" = "=" ] && [ -n "$prev2" ]; then',
		'        case "$prev2" in',
		'          --*)',
		'            val_flag="$prev2"',
		'            val_cur="$cur"',
		'            val_prefix=""',
		'            ;;',
		'        esac',
		'      elif [ -n "$prev" ]; then',
		'        case "$prev" in',
		'          --*)',
		'            val_flag="$prev"',
		'            val_cur="$cur"',
		'            val_prefix=""',
		'            ;;',
		'        esac',
		'      fi',
		'      ;;',
		'  esac',
		'',
		'  case "$val_flag" in',
		'    --engine)',
		'      if [ "$cmd" = "bench" ]; then',
		'        COMPREPLY=( $(compgen -P "$val_prefix" -W "shadow iframe both" -- "$val_cur") )',
		'      else',
		'        COMPREPLY=( $(compgen -P "$val_prefix" -W "webview rust" -- "$val_cur") )',
		'      fi',
		'      return 0',
		'      ;;',
		'    --mode)',
		'      COMPREPLY=( $(compgen -P "$val_prefix" -W "tiered bytecode native" -- "$val_cur") )',
		'      return 0',
		'      ;;',
		'    --out)',
		"      local IFS=$'\\n'",
		'      COMPREPLY=( $(compgen -P "$val_prefix" -f -- "$val_cur") )',
		'      return 0',
		'      ;;',
		'    --profile|--prefix|--cache-dir)',
		"      local IFS=$'\\n'",
		'      COMPREPLY=( $(compgen -P "$val_prefix" -d -- "$val_cur") )',
		'      return 0',
		'      ;;',
		'    --server|--width|--height|--title|--wait-ms|--wait-selector|--timeout-ms|--rounds|--js|--filter|--attr|--hot-threshold|--iterations)',
		'      return 0',
		'      ;;',
		'  esac',
		'',
		'  local cmd_flags=""',
		'  case "$cmd" in',
		'    open) cmd_flags="$open_flags" ;;',
		'    screenshot) cmd_flags="--out --width --height --wait-ms --wait-selector --timeout-ms --server --headful -h --help" ;;',
		'    eval) cmd_flags="--js --wait-ms --wait-selector --timeout-ms --server --headful -h --help" ;;',
		'    bench) cmd_flags="--rounds --engine --json --vm --headful -h --help" ;;',
		'    runtime) cmd_flags="--json -h --help" ;;',
		'    hosts) cmd_flags="--json -h --help" ;;',
		'    listeners) cmd_flags="--json -h --help" ;;',
		'    install) cmd_flags="--prefix --json -h --help" ;;',
		'    completion|completions) cmd_flags="--install --prefix --json -h --help" ;;',
		'    test) cmd_flags="--filter --webview --headful -h --help" ;;',
		'    suite) cmd_flags="--server -h --help" ;;',
		'    driver) cmd_flags="--ephemeral --profile --width --height --headful -h --help" ;;',
		'    check) cmd_flags="--webview -h --help" ;;',
		'    run) cmd_flags="--mode --cache-dir --no-cache --json -h --help" ;;',
		'    dev) cmd_flags="--mode -h --help" ;;',
		'    fetch) cmd_flags="--all --html --attr -h --help" ;;',
		'    version) cmd_flags="--json -h --help" ;;',
		'    help) cmd_flags="-h --help" ;;',
		'  esac',
		'',
		'  case "$cur" in',
		'    -*)',
		'      COMPREPLY=( $(compgen -W "$cmd_flags" -- "$cur") )',
		'      return 0',
		'      ;;',
		'  esac',
		'',
		'  case "$cmd" in',
		'    hosts)',
		'      local has_action=0',
		'      i=1',
		'      while [ "$i" -lt "$COMP_CWORD" ]; do',
		'        case "${COMP_WORDS[$i]}" in',
		'          list|ls|add|set|remove|rm|delete) has_action=1; break ;;',
		'        esac',
		'        i=$((i + 1))',
		'      done',
		'      if [ "$has_action" -eq 0 ]; then',
		'        COMPREPLY=( $(compgen -W "list add remove" -- "$cur") )',
		'      else',
		'        COMPREPLY=( $(compgen -W "$cmd_flags" -- "$cur") )',
		'      fi',
		'      return 0',
		'      ;;',
		'    completion|completions)',
		'      local has_shell=0',
		'      i=1',
		'      while [ "$i" -lt "$COMP_CWORD" ]; do',
		'        case "${COMP_WORDS[$i]}" in',
		'          bash|zsh|fish|powershell) has_shell=1; break ;;',
		'        esac',
		'        i=$((i + 1))',
		'      done',
		'      if [ "$has_shell" -eq 0 ]; then',
		'        COMPREPLY=( $(compgen -W "bash zsh fish powershell" -- "$cur") )',
		'      else',
		'        COMPREPLY=( $(compgen -W "$cmd_flags" -- "$cur") )',
		'      fi',
		'      return 0',
		'      ;;',
		'    suite)',
		'      if [ -d "./test/suites" ]; then',
		'        local suites="" f',
		'        for f in ./test/suites/*.mjs; do',
		'          [ -e "$f" ] || continue',
		'          f="${f##*/}"',
		'          f="${f%.mjs}"',
		'          suites="${suites} ${f}"',
		'        done',
		'        COMPREPLY=( $(compgen -W "$suites" -- "$cur") )',
		'      fi',
		'      return 0',
		'      ;;',
		'    run|dev)',
		"      local IFS=$'\\n'",
		'      COMPREPLY=( $(compgen -f -- "$cur") )',
		'      return 0',
		'      ;;',
		'    *)',
		'      COMPREPLY=( $(compgen -W "$cmd_flags" -- "$cur") )',
		'      return 0',
		'      ;;',
		'  esac',
		'}',
		'complete -F _stomp_completions stomp',
		'',
	].join('\n');
}

/** Generates a Zsh completion script for the stomp CLI. */
export function generateZshCompletion(): string {
	return [
		'#compdef stomp',
		'',
		'_stomp_suites() {',
		'  if [[ -d ./test/suites ]]; then',
		'    local -a suites',
		'    suites=(./test/suites/*.mjs(N:t:r))',
		'    _describe "suite" suites',
		'  fi',
		'}',
		'',
		'_stomp() {',
		'  local -a top_commands',
		'  top_commands=(',
		'    "open:Start PowerMouse server and open WebView"',
		'    "screenshot:Capture a PNG screenshot"',
		'    "eval:Evaluate JS in the target page"',
		'    "bench:Run WebView or VM benchmark"',
		'    "runtime:Inspect discovered holyWisp runtime"',
		'    "hosts:List, add, or remove host mappings"',
		'    "listeners:List active holyWisp listeners"',
		'    "install:Install stomp binary and completions"',
		'    "completion:Generate or install shell completions"',
		'    "completions:Alias for completion"',
		'    "test:Run unit tests and optional WebView smoke check"',
		'    "suite:Run a named test suite"',
		'    "driver:Launch WebView in WebDriver mode"',
		'    "check:Run formatting, build, lint, prose, and tests"',
		'    "run:Run a JS file through StompVM"',
		'    "dev:Watch and HMR-reload a JS file"',
		'    "fetch:Fetch a URL with OfflineBrowser"',
		'    "help:Show help message"',
		'    "version:Show CLI version"',
		'  )',
		'',
		'  if (( CURRENT == 2 )); then',
		'    if [[ "${words[2]}" == -* ]]; then',
		'      _arguments -s \\',
		'        "--worker[Use shadow worker engine]" \\',
		'        "--attach[Attach to running holyWisp runtime]" \\',
		'        "--server[Server URL]:url:" \\',
		'        "--width[Window width]:width:" \\',
		'        "--height[Window height]:height:" \\',
		'        "--title[Window title]:title:" \\',
		'        "--profile[Profile directory]:dir:_directories" \\',
		'        "--ephemeral[Use ephemeral profile]" \\',
		'        "--devtools[Open DevTools]" \\',
		'        "--dump-console[Print console output]" \\',
		'        "--engine[Select engine]:engine:(webview rust)" \\',
		'        "-h[Show help]" "--help[Show help]" \\',
		'        "-v[Show version]" "--version[Show version]"',
		'      return',
		'    fi',
		'    _describe "command" top_commands',
		'    return',
		'  fi',
		'',
		'  local subcmd="${words[2]}"',
		'  case "$subcmd" in',
		'    open)',
		'      _arguments "--worker" "--attach" "--server:url:" "--width:w:" "--height:h:" "--title:title:" "--profile:dir:_directories" "--ephemeral" "--devtools" "--dump-console" "--engine:engine:(webview rust)" "-h" "--help" "*:url:"',
		'      ;;',
		'    screenshot)',
		'      _arguments "--out:file:_files" "--width:w:" "--height:h:" "--wait-ms:ms:" "--wait-selector:css:" "--timeout-ms:ms:" "--server:url:" "--headful" "-h" "--help" "*:target:"',
		'      ;;',
		'    eval)',
		'      _arguments "--js:expr:" "--wait-ms:ms:" "--wait-selector:css:" "--timeout-ms:ms:" "--server:url:" "--headful" "-h" "--help" "*:target:"',
		'      ;;',
		'    bench)',
		'      _arguments "--rounds:n:" "--engine:engine:(shadow iframe both)" "--json" "--vm" "--headful" "-h" "--help"',
		'      ;;',
		'    runtime|listeners)',
		'      _arguments "--json" "-h" "--help"',
		'      ;;',
		'    hosts)',
		'      _arguments "--json" "-h" "--help" "1:action:(list add remove)" "*:arg:"',
		'      ;;',
		'    install)',
		'      _arguments "--prefix:dir:_directories" "--json" "-h" "--help"',
		'      ;;',
		'    completion|completions)',
		'      _arguments "--install" "--prefix:dir:_directories" "--json" "-h" "--help" "1:shell:(bash zsh fish powershell)"',
		'      ;;',
		'    test)',
		'      _arguments "--filter:pattern:" "--webview" "--headful" "-h" "--help"',
		'      ;;',
		'    suite)',
		'      _arguments "--server:url:" "-h" "--help" "1:suite:_stomp_suites"',
		'      ;;',
		'    driver)',
		'      _arguments "--ephemeral" "--profile:dir:_directories" "--width:w:" "--height:h:" "--headful" "-h" "--help"',
		'      ;;',
		'    check)',
		'      _arguments "--webview" "-h" "--help"',
		'      ;;',
		'    run)',
		'      _arguments "--mode:mode:(tiered bytecode native)" "--cache-dir:dir:_directories" "--no-cache" "--json" "-h" "--help" "1:file:_files"',
		'      ;;',
		'    dev)',
		'      _arguments "--mode:mode:(tiered bytecode native)" "-h" "--help" "1:file:_files"',
		'      ;;',
		'    fetch)',
		'      _arguments "--all" "--html" "--attr:name:" "-h" "--help" "1:url:" "2:selector:"',
		'      ;;',
		'  esac',
		'}',
		'',
		'compdef _stomp stomp',
		'',
	].join('\n');
}

/** Generates a Fish completion script for the stomp CLI. */
export function generateFishCompletion(): string {
	return [
		'# fish completion for stomp',
		'set -l stomp_cmds open screenshot eval bench runtime hosts listeners install completion completions test suite driver check run dev fetch help version',
		'',
		'complete -c stomp -f',
		'complete -c stomp -n "__fish_use_subcommand" -a "$stomp_cmds"',
		'complete -c stomp -n "__fish_use_subcommand" -s h -l help -d "Show help message"',
		'complete -c stomp -n "__fish_use_subcommand" -s v -l version -d "Show CLI version"',
		'',
		'# open / global app flags',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l worker',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l attach',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l server -r',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l width -r',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l height -r',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l title -r',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l profile -r -a "(__fish_complete_directories)"',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l ephemeral',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l devtools',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l dump-console',
		'complete -c stomp -n "__fish_use_subcommand; or __fish_seen_subcommand_from open" -l engine -r -f -a "webview rust"',
		'',
		'# screenshot',
		'complete -c stomp -n "__fish_seen_subcommand_from screenshot" -l out -r -F',
		'complete -c stomp -n "__fish_seen_subcommand_from screenshot" -l width -r',
		'complete -c stomp -n "__fish_seen_subcommand_from screenshot" -l height -r',
		'complete -c stomp -n "__fish_seen_subcommand_from screenshot" -l wait-ms -r',
		'complete -c stomp -n "__fish_seen_subcommand_from screenshot" -l wait-selector -r',
		'complete -c stomp -n "__fish_seen_subcommand_from screenshot" -l timeout-ms -r',
		'complete -c stomp -n "__fish_seen_subcommand_from screenshot" -l server -r',
		'complete -c stomp -n "__fish_seen_subcommand_from screenshot" -l headful',
		'',
		'# eval',
		'complete -c stomp -n "__fish_seen_subcommand_from eval" -l js -r',
		'complete -c stomp -n "__fish_seen_subcommand_from eval" -l wait-ms -r',
		'complete -c stomp -n "__fish_seen_subcommand_from eval" -l wait-selector -r',
		'complete -c stomp -n "__fish_seen_subcommand_from eval" -l timeout-ms -r',
		'complete -c stomp -n "__fish_seen_subcommand_from eval" -l server -r',
		'complete -c stomp -n "__fish_seen_subcommand_from eval" -l headful',
		'',
		'# bench',
		'complete -c stomp -n "__fish_seen_subcommand_from bench" -l rounds -r',
		'complete -c stomp -n "__fish_seen_subcommand_from bench" -l engine -r -f -a "shadow iframe both"',
		'complete -c stomp -n "__fish_seen_subcommand_from bench" -l json',
		'complete -c stomp -n "__fish_seen_subcommand_from bench" -l vm',
		'complete -c stomp -n "__fish_seen_subcommand_from bench" -l headful',
		'',
		'# runtime / hosts / listeners',
		'complete -c stomp -n "__fish_seen_subcommand_from runtime hosts listeners" -l json',
		'complete -c stomp -n "__fish_seen_subcommand_from hosts; and not __fish_seen_subcommand_from list add remove" -a "list add remove"',
		'',
		'# install',
		'complete -c stomp -n "__fish_seen_subcommand_from install" -l prefix -r -a "(__fish_complete_directories)"',
		'complete -c stomp -n "__fish_seen_subcommand_from install" -l json',
		'',
		'# completion / completions',
		'complete -c stomp -n "__fish_seen_subcommand_from completion completions; and not __fish_seen_subcommand_from bash zsh fish powershell" -a "bash zsh fish powershell"',
		'complete -c stomp -n "__fish_seen_subcommand_from completion completions" -l install',
		'complete -c stomp -n "__fish_seen_subcommand_from completion completions" -l prefix -r -a "(__fish_complete_directories)"',
		'complete -c stomp -n "__fish_seen_subcommand_from completion completions" -l json',
		'',
		'# test / suite / driver / check',
		'complete -c stomp -n "__fish_seen_subcommand_from test" -l filter -r',
		'complete -c stomp -n "__fish_seen_subcommand_from test" -l webview',
		'complete -c stomp -n "__fish_seen_subcommand_from test" -l headful',
		'complete -c stomp -n "__fish_seen_subcommand_from suite" -l server -r',
		'complete -c stomp -n "__fish_seen_subcommand_from suite" -a "(test -d ./test/suites; and printf \'%s\\n\' ./test/suites/*.mjs | sed \'s|.*/||; s|\\.mjs$||\')"',
		'complete -c stomp -n "__fish_seen_subcommand_from driver" -l ephemeral',
		'complete -c stomp -n "__fish_seen_subcommand_from driver" -l profile -r -a "(__fish_complete_directories)"',
		'complete -c stomp -n "__fish_seen_subcommand_from driver" -l width -r',
		'complete -c stomp -n "__fish_seen_subcommand_from driver" -l height -r',
		'complete -c stomp -n "__fish_seen_subcommand_from driver" -l headful',
		'complete -c stomp -n "__fish_seen_subcommand_from check" -l webview',
		'',
		'# run / dev / fetch',
		'complete -c stomp -n "__fish_seen_subcommand_from run dev" -l mode -r -f -a "tiered bytecode native"',
		'complete -c stomp -n "__fish_seen_subcommand_from run" -l cache-dir -r -a "(__fish_complete_directories)"',
		'complete -c stomp -n "__fish_seen_subcommand_from run" -l no-cache',
		'complete -c stomp -n "__fish_seen_subcommand_from run" -l json',
		'complete -c stomp -n "__fish_seen_subcommand_from run dev" -F',
		'complete -c stomp -n "__fish_seen_subcommand_from fetch" -l all',
		'complete -c stomp -n "__fish_seen_subcommand_from fetch" -l html',
		'complete -c stomp -n "__fish_seen_subcommand_from fetch" -l attr -r',
		'',
	].join('\n');
}

/** Generates a PowerShell Native ArgumentCompleter script for the stomp CLI. */
export function generatePowershellCompletion(): string {
	return [
		'# PowerShell completion for stomp (PowerShell 5.1+ / 7+)',
		"Register-ArgumentCompleter -Native -CommandName @('stomp', 'stomp.cmd', 'stomp.exe') -ScriptBlock {",
		'  param($wordToComplete, $commandAst, $cursorPosition)',
		'  $tokens = @()',
		'  if ($null -ne $commandAst -and $null -ne $commandAst.CommandElements) {',
		'    foreach ($el in $commandAst.CommandElements) {',
		'      $tokens += $el.Extent.Text',
		'    }',
		'  }',
		'  $topCommands = @(',
		"    'open', 'screenshot', 'eval', 'bench', 'runtime', 'hosts', 'listeners',",
		"    'install', 'completion', 'completions', 'test', 'suite', 'driver',",
		"    'check', 'run', 'dev', 'fetch', 'help', 'version', '-h', '--help', '-v', '--version'",
		'  )',
		'  $openFlags = @(',
		"    '--worker', '--attach', '--server', '--width', '--height', '--title',",
		"    '--profile', '--ephemeral', '--devtools', '--dump-console', '--engine', '-h', '--help'",
		'  )',
		'  $cmdFlagMap = @{',
		'    open = $openFlags',
		"    screenshot = @('--out', '--width', '--height', '--wait-ms', '--wait-selector', '--timeout-ms', '--server', '--headful', '-h', '--help')",
		"    eval = @('--js', '--wait-ms', '--wait-selector', '--timeout-ms', '--server', '--headful', '-h', '--help')",
		"    bench = @('--rounds', '--engine', '--json', '--vm', '--headful', '-h', '--help')",
		"    runtime = @('--json', '-h', '--help')",
		"    hosts = @('--json', '-h', '--help')",
		"    listeners = @('--json', '-h', '--help')",
		"    install = @('--prefix', '--json', '-h', '--help')",
		"    completion = @('--install', '--prefix', '--json', '-h', '--help')",
		"    completions = @('--install', '--prefix', '--json', '-h', '--help')",
		"    test = @('--filter', '--webview', '--headful', '-h', '--help')",
		"    suite = @('--server', '-h', '--help')",
		"    driver = @('--ephemeral', '--profile', '--width', '--height', '--headful', '-h', '--help')",
		"    check = @('--webview', '-h', '--help')",
		"    run = @('--mode', '--cache-dir', '--no-cache', '--json', '-h', '--help')",
		"    dev = @('--mode', '-h', '--help')",
		"    fetch = @('--all', '--html', '--attr', '-h', '--help')",
		"    version = @('--json', '-h', '--help')",
		"    help = @('-h', '--help')",
		'  }',
		'  $subCmd = $null',
		'  $prior = @()',
		'  if ($tokens.Count -gt 1) {',
		'    $limit = if ([string]::IsNullOrEmpty($wordToComplete)) { $tokens.Count - 1 } else { $tokens.Count - 2 }',
		'    for ($i = 1; $i -le $limit; $i++) {',
		'      $t = $tokens[$i]',
		'      $prior += $t',
		'      if ($null -eq $subCmd -and $cmdFlagMap.ContainsKey($t)) {',
		'        $subCmd = $t',
		'      }',
		'    }',
		'  }',
		'  if ($null -eq $subCmd -and $prior.Count -eq 0) {',
		'    $pool = if ($wordToComplete -like "-*") { @("-h", "--help", "-v", "--version") + $openFlags } else { $topCommands }',
		'    $out = @()',
		'    foreach ($item in $pool) {',
		'      if ($item -like "$wordToComplete*") {',
		"        $out += [System.Management.Automation.CompletionResult]::new($item, $item, 'ParameterValue', $item)",
		'      }',
		'    }',
		'    return $out',
		'  }',
		'  if ($null -eq $subCmd) { $subCmd = "open" }',
		'  $prev = if ($prior.Count -gt 0) { $prior[$prior.Count - 1] } else { "" }',
		'  $valFlag = $null',
		'  $valCur = $wordToComplete',
		'  $valPrefix = ""',
		'  if ($wordToComplete -match "^(--[^=]+)=(.*)$") {',
		'    $valFlag = $Matches[1]',
		'    $valCur = $Matches[2]',
		'    $valPrefix = "$valFlag="',
		'  } elseif ($prev -like "--*") {',
		'    $valFlag = $prev',
		'  }',
		'  if ($valFlag -eq "--engine") {',
		'    $vals = if ($subCmd -eq "bench") { @("shadow", "iframe", "both") } else { @("webview", "rust") }',
		'    $out = @()',
		'    foreach ($item in $vals) {',
		'      if ($item -like "$valCur*") {',
		'        $res = "$valPrefix$item"',
		"        $out += [System.Management.Automation.CompletionResult]::new($res, $res, 'ParameterValue', $res)",
		'      }',
		'    }',
		'    return $out',
		'  }',
		'  if ($valFlag -eq "--mode") {',
		'    $out = @()',
		'    foreach ($item in @("tiered", "bytecode", "native")) {',
		'      if ($item -like "$valCur*") {',
		'        $res = "$valPrefix$item"',
		"        $out += [System.Management.Automation.CompletionResult]::new($res, $res, 'ParameterValue', $res)",
		'      }',
		'    }',
		'    return $out',
		'  }',
		'  if ($wordToComplete -like "-*") {',
		'    $out = @()',
		'    foreach ($item in $cmdFlagMap[$subCmd]) {',
		'      if ($item -like "$wordToComplete*") {',
		"        $out += [System.Management.Automation.CompletionResult]::new($item, $item, 'ParameterName', $item)",
		'      }',
		'    }',
		'    return $out',
		'  }',
		'  if ($subCmd -eq "hosts") {',
		'    $hasAction = $false',
		'    foreach ($p in $prior) { if ($p -in @("list", "add", "remove")) { $hasAction = $true; break } }',
		'    if (-not $hasAction) {',
		'      $out = @()',
		'      foreach ($item in @("list", "add", "remove")) {',
		'        if ($item -like "$wordToComplete*") {',
		"          $out += [System.Management.Automation.CompletionResult]::new($item, $item, 'ParameterValue', $item)",
		'        }',
		'      }',
		'      return $out',
		'    }',
		'  }',
		'  if ($subCmd -eq "completion" -or $subCmd -eq "completions") {',
		'    $hasShell = $false',
		'    foreach ($p in $prior) { if ($p -in @("bash", "zsh", "fish", "powershell")) { $hasShell = $true; break } }',
		'    if (-not $hasShell) {',
		'      $out = @()',
		'      foreach ($item in @("bash", "zsh", "fish", "powershell")) {',
		'        if ($item -like "$wordToComplete*") {',
		"          $out += [System.Management.Automation.CompletionResult]::new($item, $item, 'ParameterValue', $item)",
		'        }',
		'      }',
		'      return $out',
		'    }',
		'  }',
		'  if ($subCmd -eq "suite" -and (Test-Path "./test/suites")) {',
		'    $out = @()',
		'    foreach ($file in (Get-ChildItem -Path "./test/suites" -Filter "*.mjs")) {',
		'      $name = $file.BaseName',
		'      if ($name -like "$wordToComplete*") {',
		"        $out += [System.Management.Automation.CompletionResult]::new($name, $name, 'ParameterValue', $name)",
		'      }',
		'    }',
		'    return $out',
		'  }',
		'  return @()',
		'}',
		'',
	].join('\n');
}

function normalizeCompletionShell(raw: string | undefined): CompletionShell {
	const value = (raw ?? 'bash').trim().toLowerCase();
	if (value === 'pwsh' || value === 'ps1') return 'powershell';
	if (
		value === 'bash' ||
		value === 'zsh' ||
		value === 'fish' ||
		value === 'powershell'
	) {
		return value;
	}
	throw new Error(
		`Unknown shell "${raw ?? ''}". Expected bash, zsh, fish, or powershell.`,
	);
}

function generateCompletionForShell(shell: CompletionShell): string {
	switch (shell) {
		case 'bash':
			return generateBashCompletion();
		case 'zsh':
			return generateZshCompletion();
		case 'fish':
			return generateFishCompletion();
		case 'powershell':
			return generatePowershellCompletion();
	}
}

function upsertMarkedBlock(
	fs: NodeFsLike,
	path: NodePathLike,
	filePath: string,
	startMarker: string,
	endMarker: string,
	blockBody: string,
): boolean {
	const dir = path.dirname(filePath);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	const existing = fs.existsSync(filePath)
		? (fs.readFileSync(filePath, 'utf8') as string)
		: '';
	const fullBlock = `${startMarker}\n${blockBody}\n${endMarker}`;
	const startIdx = existing.indexOf(startMarker);
	const endIdx = startIdx !== -1 ? existing.indexOf(endMarker, startIdx) : -1;

	let nextContent: string;
	if (startIdx !== -1 && endIdx !== -1) {
		const before = existing.slice(0, startIdx);
		const after = existing.slice(endIdx + endMarker.length);
		nextContent = `${before}${fullBlock}${after}`;
	} else {
		const sep =
			existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
		nextContent = `${existing}${sep}${fullBlock}\n`;
	}

	if (nextContent === existing) {
		return false;
	}
	fs.writeFileSync(filePath, nextContent);
	return true;
}

/** Installs shell completion script and idempotently wires interactive RC files. */
export function installShellCompletion(
	options: {
		shell?: string;
		prefix?: string;
		io?: CliIO;
	} = {},
): ShellCompletionInstallResult {
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const os = getBuiltin<NodeOsLike>('node:os');
	const io = options.io ?? defaultCliIO();
	const shell = normalizeCompletionShell(options.shell);

	const homeDir =
		io.env.HOME ||
		io.env.USERPROFILE ||
		(typeof os.homedir === 'function' ? os.homedir() : '') ||
		io.cwd();
	const prefix = path.resolve(
		io.cwd(),
		options.prefix ?? path.join(homeDir, '.local'),
	);

	let completionPath: string;
	if (shell === 'bash') {
		completionPath = path.join(
			prefix,
			'share',
			'bash-completion',
			'completions',
			'stomp',
		);
	} else if (shell === 'zsh') {
		completionPath = path.join(
			prefix,
			'share',
			'zsh',
			'site-functions',
			'_stomp',
		);
	} else if (shell === 'fish') {
		completionPath = options.prefix
			? path.join(prefix, 'share', 'fish', 'vendor_completions.d', 'stomp.fish')
			: path.join(homeDir, '.config', 'fish', 'completions', 'stomp.fish');
	} else {
		completionPath = path.join(
			prefix,
			'share',
			'stomp',
			'completions',
			'stomp.ps1',
		);
	}

	fs.mkdirSync(path.dirname(completionPath), { recursive: true });
	fs.writeFileSync(completionPath, generateCompletionForShell(shell));

	const rcFilesUpdated: string[] = [];
	const skipRc = io.env.STOMP_NO_COMPLETIONS === '1';

	if (!skipRc) {
		const posixPath = completionPath.replace(/\\/g, '/');
		if (shell === 'bash') {
			const startMarker = '# >>> stomp bash completion >>>';
			const endMarker = '# <<< stomp bash completion <<<';
			const block = `[[ -n "\${BASH_VERSION:-}" && -r "${posixPath}" ]] && . "${posixPath}"`;
			const bashrcPath = path.join(homeDir, '.bashrc');
			if (
				upsertMarkedBlock(fs, path, bashrcPath, startMarker, endMarker, block)
			) {
				rcFilesUpdated.push(bashrcPath);
			}
			if (os.platform() === 'darwin') {
				const bashProfilePath = path.join(homeDir, '.bash_profile');
				if (fs.existsSync(bashProfilePath)) {
					const bpText = fs.readFileSync(bashProfilePath, 'utf8') as string;
					if (!/\.bashrc\b/.test(bpText)) {
						if (
							upsertMarkedBlock(
								fs,
								path,
								bashProfilePath,
								startMarker,
								endMarker,
								block,
							)
						) {
							rcFilesUpdated.push(bashProfilePath);
						}
					}
				}
			}
		} else if (shell === 'zsh') {
			const compDir = path.dirname(completionPath).replace(/\\/g, '/');
			const startMarker = '# >>> stomp zsh completion >>>';
			const endMarker = '# <<< stomp zsh completion <<<';
			const block = `fpath=("${compDir}" $fpath)\nautoload -Uz compinit && compinit -C`;
			const zshrcPath = path.join(homeDir, '.zshrc');
			if (
				upsertMarkedBlock(fs, path, zshrcPath, startMarker, endMarker, block)
			) {
				rcFilesUpdated.push(zshrcPath);
			}
		} else if (shell === 'powershell') {
			const psProfile =
				io.env.POWERSHELL_PROFILE ||
				(os.platform() === 'win32'
					? path.join(
							homeDir,
							'Documents',
							'PowerShell',
							'Microsoft.PowerShell_profile.ps1',
						)
					: path.join(
							homeDir,
							'.config',
							'powershell',
							'Microsoft.PowerShell_profile.ps1',
						));
			const startMarker = '# >>> stomp powershell completion >>>';
			const endMarker = '# <<< stomp powershell completion <<<';
			const escapedPsPath = completionPath.replace(/'/g, "''");
			const block = `if (Test-Path -LiteralPath '${escapedPsPath}') { . '${escapedPsPath}' }`;
			if (
				upsertMarkedBlock(fs, path, psProfile, startMarker, endMarker, block)
			) {
				rcFilesUpdated.push(psProfile);
			}
		}
	}

	return {
		ok: true,
		shell,
		completionPath,
		rcFilesUpdated,
		rcFilesSkipped: skipRc,
	};
}

async function handleCompletion(
	positional: string[],
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const shell = normalizeCompletionShell(positional[0]);
	const asJson = flags.get('json') === true;
	const doInstall = flags.get('install') === true;

	if (!doInstall) {
		const script = generateCompletionForShell(shell);
		if (asJson) {
			io.stdout(`${JSON.stringify({ ok: true, shell, script }, null, 2)}\n`);
		} else {
			io.stdout(script);
		}
		return 0;
	}

	const result = installShellCompletion({
		shell,
		prefix: getStringFlag(flags, 'prefix'),
		io,
	});
	if (asJson) {
		io.stdout(`${JSON.stringify(result, null, 2)}\n`);
		return 0;
	}

	io.stdout(
		`Installed ${result.shell} completion to ${result.completionPath}\n`,
	);
	for (const rc of result.rcFilesUpdated) {
		io.stdout(`Updated ${rc}\n`);
	}
	if (result.shell === 'bash' && !result.rcFilesSkipped) {
		io.stdout('Reload your shell or run: source ~/.bashrc\n');
	}
	return 0;
}

async function handleInstall(
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const os = getBuiltin<NodeOsLike>('node:os');
	const asJson = flags.get('json') === true;

	const homeDir =
		io.env.HOME ||
		io.env.USERPROFILE ||
		(typeof os.homedir === 'function' ? os.homedir() : '') ||
		io.cwd();
	const prefix = path.resolve(
		io.cwd(),
		getStringFlag(flags, 'prefix') ?? path.join(homeDir, '.local'),
	);
	const binDir = path.join(prefix, 'bin');
	const libexecDir = path.join(prefix, 'libexec');
	fs.mkdirSync(binDir, { recursive: true });
	fs.mkdirSync(libexecDir, { recursive: true });

	const cliSource = resolveSelfBinPath();
	const isWin = os.platform() === 'win32';
	const installedBin = path.join(binDir, isWin ? 'stomp.cmd' : 'stomp');

	if (isWin) {
		const cmdBody = `@echo off\r\nnode "${cliSource}" %*\r\n`;
		fs.writeFileSync(installedBin, cmdBody);
	} else {
		try {
			if (fs.existsSync(installedBin) || fs.lstatSync?.(installedBin)) {
				fs.unlinkSync?.(installedBin);
			}
		} catch {
			// Ignore if not present.
		}
		if (typeof fs.symlinkSync === 'function') {
			fs.symlinkSync(cliSource, installedBin);
		} else {
			fs.writeFileSync(
				installedBin,
				`#!/bin/sh\nexec node "${cliSource}" "$@"\n`,
			);
		}
		try {
			fs.chmodSync?.(cliSource, 0o755);
			fs.chmodSync?.(installedBin, 0o755);
		} catch {
			// Best-effort chmod.
		}
	}

	const webviewRes = resolveWebviewBinary({
		cwd: io.cwd(),
		env: io.env,
		autoBuild: true,
		io,
	});
	let installedWebview: string | null = null;
	if (webviewRes.binaryPath) {
		const destWebview = path.join(
			libexecDir,
			isWin ? 'stomp-webview.exe' : 'stomp-webview',
		);
		if (path.resolve(webviewRes.binaryPath) !== path.resolve(destWebview)) {
			if (typeof fs.copyFileSync === 'function') {
				fs.copyFileSync(webviewRes.binaryPath, destWebview);
			} else {
				const bytes = fs.readFileSync(webviewRes.binaryPath);
				fs.writeFileSync(destWebview, bytes);
			}
			try {
				fs.chmodSync?.(destWebview, 0o755);
			} catch {
				// Best-effort chmod.
			}
		}
		installedWebview = destWebview;
	}

	let bashCompletionPath: string | null = null;
	if (io.env.STOMP_NO_COMPLETIONS !== '1') {
		const compResult = installShellCompletion({
			shell: 'bash',
			prefix,
			io,
		});
		bashCompletionPath = compResult.completionPath;
	}

	const summary: Record<string, unknown> = {
		ok: true,
		prefix,
		bin: installedBin,
		cli_target: cliSource,
		webview: installedWebview,
		webview_rebuilt: webviewRes.rebuilt,
		bash_completion: bashCompletionPath,
	};
	if (webviewRes.buildError) {
		summary.webview_note = webviewRes.buildError;
	}

	if (asJson) {
		io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
		return 0;
	}

	io.stdout(`Installed stomp into ${prefix}\n`);
	io.stdout(`  bin:     ${installedBin} -> ${cliSource}\n`);
	if (installedWebview) {
		io.stdout(
			`  webview: ${installedWebview}${webviewRes.rebuilt ? ' (built)' : ''}\n`,
		);
	} else {
		io.stdout(
			`  webview: not installed (${webviewRes.buildError ?? 'binary unavailable'})\n`,
		);
	}
	if (bashCompletionPath) {
		io.stdout(`  bash_completion: ${bashCompletionPath}\n`);
	}
	return 0;
}

/** Main Stomp CLI dispatcher. Returns a POSIX exit code. */
export async function runCli(
	argv: string[],
	io: CliIO = defaultCliIO(),
): Promise<number> {
	const cmd = argv[0];
	if (!cmd) {
		return await handleLaunchApp([], io);
	}
	if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
		printHelp(io);
		return 0;
	}
	if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
		const { flags: verFlags } = parseFlags(argv.slice(1));
		if (verFlags.get('json') === true) {
			io.stdout(`${JSON.stringify(buildVersionJson(io), null, 2)}\n`);
		} else {
			io.stdout(`${resolveInstalledCliVersion()}\n`);
		}
		return 0;
	}
	if (isAppLaunchArg(cmd)) {
		return await handleLaunchApp(argv, io);
	}

	const rest = argv.slice(1);
	const { positional, flags } = parseFlags(rest);
	if (flags.get('help') === true) {
		printHelp(io);
		return 0;
	}

	try {
		switch (cmd) {
			case 'open':
				return await handleLaunchApp(rest, io);
			case 'screenshot':
				return await handleScreenshot(positional, flags, io);
			case 'eval':
				return await handleEval(positional, flags, io);
			case 'bench':
				return await handleBench(flags, io);
			case 'runtime':
				return await handleRuntime(flags, io);
			case 'hosts':
				return await handleHosts(positional, flags, io);
			case 'listeners':
				return await handleListeners(flags, io);
			case 'install':
				return await handleInstall(flags, io);
			case 'completion':
			case 'completions':
				return await handleCompletion(positional, flags, io);
			case 'test':
				return await handleTest(flags, io);
			case 'suite':
				return await handleSuite(positional, flags, io);
			case 'driver':
				return await handleDriver(flags, io);
			case 'check':
				return await handleCheck(flags, io);
			case 'run':
				return await handleRun(positional, flags, io);
			case 'dev':
				return await handleDev(positional, flags, io);
			case 'fetch':
				return await handleFetch(positional, flags, io);
			default:
				io.stderr(`Unknown command: ${cmd}\n`);
				printHelp(io);
				return 1;
		}
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		io.stderr(`Error: ${msg}\n`);
		return 1;
	}
}

function isDirectEntrypoint(): boolean {
	try {
		const proc = getNodeProcess();
		const entry = proc?.argv?.[1];
		if (!entry) return false;
		const urlMod = getBuiltin<NodeUrlLike>('node:url');
		if (urlMod.pathToFileURL(entry).href === import.meta.url) return true;
		const fsMod = getBuiltin<{ realpathSync?: (p: string) => string }>(
			'node:fs',
		);
		if (typeof fsMod.realpathSync === 'function') {
			return (
				urlMod.pathToFileURL(fsMod.realpathSync(entry)).href === import.meta.url
			);
		}
		return false;
	} catch {
		return false;
	}
}

if (isDirectEntrypoint()) {
	const proc = getNodeProcess();
	runCli(proc ? proc.argv.slice(2) : []).then((code) => {
		if (proc) proc.exitCode = code;
	});
}
