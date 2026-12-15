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
import { createVirtualPage } from '../vdom/OfflineBrowser';

export const STOMP_CLI_VERSION = '4.2.0';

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
	statSync(path: string): { isFile(): boolean; mode: number };
	realpathSync?(path: string): string;
}

interface NodePathLike {
	resolve(...segments: string[]): string;
	join(...segments: string[]): string;
	basename(p: string): string;
	dirname(p: string): string;
}

interface NodeChildProcessLike {
	spawnSync(
		command: string,
		args: string[],
		options?: { stdio?: 'inherit' | 'pipe'; cwd?: string },
	): { status: number | null; error?: Error };
}

interface NodeUrlLike {
	pathToFileURL(p: string): { href: string };
	fileURLToPath?(url: string): string;
}

interface NodeProcessLike {
	argv: string[];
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
				console.log(text.replace(/\n$/, ''));
			}
		},
		stderr(text: string) {
			if (proc?.stderr) {
				proc.stderr.write(text);
			} else {
				console.error(text.replace(/\n$/, ''));
			}
		},
		cwd() {
			return proc ? proc.cwd() : '.';
		},
		env: proc ? proc.env : {},
	};
}

function toHex(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		out += bytes[i].toString(16).padStart(2, '0');
	}
	return out;
}

function parseFlags(args: string[]): {
	positional: string[];
	flags: Map<string, string | boolean>;
} {
	const positional: string[] = [];
	const flags = new Map<string, string | boolean>();

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--') {
			positional.push(...args.slice(i + 1));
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
					!next.startsWith('-') &&
					(key === 'cache-dir' ||
						key === 'mode' ||
						key === 'hot-threshold' ||
						key === 'iterations' ||
						key === 'attr')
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
	io.stdout(
		[
			`stomp v${STOMP_CLI_VERSION} - Stomp browser & runtime`,
			'',
			'Usage:',
			'  stomp [url] [--width W] [--height H] [--web-root DIR] [--html FILE] [--headless-screenshot PATH.png]',
			'  stomp run <file.js> [--mode=tiered|bytecode|native] [--cache-dir=.stomp-cache] [--no-cache] [--json]',
			'  stomp dev <file.js> [--mode=tiered|bytecode|native]',
			'  stomp fetch <url> [selector] [--all] [--html] [--attr=<name>]',
			'  stomp bench [--iterations=200] [--json]',
			'',
			'Running `stomp` with no arguments (or with a URL / window flags) launches the Stomp app.',
			'',
			'Options:',
			'  -h, --help       Show this help message',
			'  -v, --version    Show CLI version',
			'',
		].join('\n'),
	);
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
			new TextEncoder().encode(`${resolvedFile}\0${source}`),
		);
		const cacheName = `${path.basename(resolvedFile).replace(/[^a-zA-Z0-9._-]/g, '_')}-${toHex(keyBytes).slice(0, 16)}.estg`;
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
		log: (...args: unknown[]) => io.stdout(`${args.map(String).join(' ')}\n`),
		info: (...args: unknown[]) => io.stdout(`${args.map(String).join(' ')}\n`),
		warn: (...args: unknown[]) => io.stderr(`${args.map(String).join(' ')}\n`),
		error: (...args: unknown[]) => io.stderr(`${args.map(String).join(' ')}\n`),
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
				log: (...args: unknown[]) =>
					io.stdout(`${args.map(String).join(' ')}\n`),
				warn: (...args: unknown[]) =>
					io.stderr(`${args.map(String).join(' ')}\n`),
				error: (...args: unknown[]) =>
					io.stderr(`${args.map(String).join(' ')}\n`),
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

async function handleBench(
	flags: Map<string, string | boolean>,
	io: CliIO,
): Promise<number> {
	const iterFlag = flags.get('iterations');
	const iterations =
		typeof iterFlag === 'string' && Number.isFinite(Number(iterFlag))
			? Math.max(1, Math.floor(Number(iterFlag)))
			: 200;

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

const APP_FLAGS = new Set([
	'--web-root',
	'--headless-screenshot',
	'--width',
	'--height',
	'--html',
	'--url',
]);

function isAppLaunchArg(arg: string): boolean {
	if (/^https?:\/\//i.test(arg) || arg.startsWith('about:')) return true;
	const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
	return APP_FLAGS.has(flagName);
}

function normalizeAppArgs(args: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (i === 0 && (/^https?:\/\//i.test(a) || a.startsWith('about:'))) {
			out.push('--url', a);
		} else {
			out.push(a);
		}
	}
	return out;
}

function resolvePackageRoot(fs: NodeFsLike, path: NodePathLike): string | null {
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
			return path.resolve(path.dirname(selfPath), '..');
		}
	} catch {
		// Fall back to cwd-only resolution.
	}
	return null;
}

function handleLaunchApp(args: string[], io: CliIO): number {
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const cwd = io.cwd();
	const pkgRoot =
		io.env.STOMP_NO_PKG_ROOT === '1' ? null : resolvePackageRoot(fs, path);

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
	const roots = [cwd, ...(pkgRoot && pkgRoot !== cwd ? [pkgRoot] : [])];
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
				'Stomp native app binary not found.',
				'Checked paths:',
				...candidates.map((c) => `  - ${c}`),
				'',
				'Build the Stomp native app first (or set STOMP_APP_BIN):',
				'  cd native/stomp-desktop && cargo build --release',
				'',
			].join('\n'),
		);
		return 1;
	}

	const normalizedArgs = normalizeAppArgs(args);
	const hasExplicitSource = normalizedArgs.some(
		(a) =>
			a === '--web-root' ||
			a.startsWith('--web-root=') ||
			a === '--html' ||
			a.startsWith('--html=') ||
			a === '--url' ||
			a.startsWith('--url='),
	);
	let launchCwd = cwd;
	if (
		!hasExplicitSource &&
		pkgRoot &&
		!fs.existsSync(path.join(cwd, 'demo/public'))
	) {
		const pkgWebRoot = path.join(pkgRoot, 'demo/public');
		if (fs.existsSync(pkgWebRoot)) {
			normalizedArgs.push('--web-root', pkgWebRoot);
			launchCwd = pkgRoot;
		}
	}

	const result = cp.spawnSync(found, normalizedArgs, {
		stdio: 'inherit',
		cwd: launchCwd,
	});
	if (result.error) {
		io.stderr(`Failed to launch ${found}: ${result.error.message}\n`);
		return 1;
	}
	return result.status ?? 0;
}

/** Main Stomp CLI dispatcher. Returns a POSIX exit code. */
export async function runCli(
	argv: string[],
	io: CliIO = defaultCliIO(),
): Promise<number> {
	const cmd = argv[0];
	if (!cmd) {
		return handleLaunchApp([], io);
	}
	if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
		printHelp(io);
		return 0;
	}
	if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
		io.stdout(`${STOMP_CLI_VERSION}\n`);
		return 0;
	}
	if (isAppLaunchArg(cmd)) {
		return handleLaunchApp(argv, io);
	}

	const rest = argv.slice(1);
	const { positional, flags } = parseFlags(rest);
	if (flags.get('help') === true) {
		printHelp(io);
		return 0;
	}

	try {
		switch (cmd) {
			case 'run':
				return await handleRun(positional, flags, io);
			case 'dev':
				return await handleDev(positional, flags, io);
			case 'fetch':
				return await handleFetch(positional, flags, io);
			case 'bench':
				return await handleBench(flags, io);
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
