// Stomp native WebView automation driver SDK (JSON-RPC over stdio).
// Drives `native/stomp-webview/stomp-webview --driver` and exposes a
// Playwright-compatible API (`launchStompBrowser`, `launchPersistentContext`,
// `stompChromium`, `StompBrowser`, `StompContext`, `StompPage`).
// Uses dynamic Node builtin loading via process.getBuiltinModule so TypeScript
// checks cleanly without @types/node.

interface NodeFsLike {
	existsSync(path: string): boolean;
	readFileSync(path: string, encoding?: 'utf8'): string | Uint8Array;
	statSync(path: string): { isFile(): boolean; mtimeMs: number };
	unlinkSync(path: string): void;
	mkdirSync(path: string, options?: { recursive?: boolean }): void;
}

interface NodePathLike {
	resolve(...segments: string[]): string;
	join(...segments: string[]): string;
	dirname(p: string): string;
}

interface NodeOsLike {
	platform(): string;
	tmpdir(): string;
	homedir?(): string;
}

interface NodeUrlLike {
	fileURLToPath?(url: string): string;
}

interface NodeWritableLike {
	write(chunk: string): boolean;
	end(): void;
}

interface NodeReadableLike {
	on(event: string, listener: (chunk: Uint8Array | string) => void): void;
}

interface NodeChildProcessHandle {
	pid?: number;
	stdin?: NodeWritableLike | null;
	stdout?: NodeReadableLike | null;
	stderr?: NodeReadableLike | null;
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

interface NodeProcessLike {
	env: Record<string, string | undefined>;
	cwd(): string;
	pid: number;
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

export interface StompLaunchOptions {
	headless?: boolean;
	executablePath?: string;
	binaryPath?: string;
	profile?: string;
	userDataDir?: string;
	ephemeral?: boolean;
	width?: number;
	height?: number;
	viewport?: { width: number; height: number } | null;
	timeout?: number;
	timeoutMs?: number;
	cwd?: string;
	env?: Record<string, string | undefined>;
	autoBuild?: boolean;
	args?: string[];
	[key: string]: unknown;
}

export interface StompContextOptions {
	viewport?: { width: number; height: number } | null;
	profile?: string;
	ephemeral?: boolean;
	timeout?: number;
	[key: string]: unknown;
}

export interface StompGotoOptions {
	waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
	timeout?: number;
	waitMs?: number;
}

export interface StompGotoResponse {
	url(): string;
	status(): number;
	ok(): boolean;
	headers(): Record<string, string>;
	title: string;
	finalUrl: string;
}

export interface StompWaitSelectorOptions {
	timeout?: number;
	state?: 'attached' | 'visible' | 'hidden' | 'detached';
}

export interface StompWaitFunctionOptions {
	timeout?: number;
	polling?: number;
}

export interface StompScreenshotOptions {
	path?: string;
	fullPage?: boolean;
	type?: 'png' | 'jpeg';
}

export interface StompConsoleMessage {
	type(): string;
	text(): string;
	level: string;
	args(): unknown[];
}

export interface StompCookie {
	name: string;
	value: string;
	domain?: string;
	path?: string;
	url?: string;
	expires?: number;
	httpOnly?: boolean;
	secure?: boolean;
	sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface StompLocator {
	click(opts?: { timeout?: number }): Promise<void>;
	fill(value: string, opts?: { timeout?: number }): Promise<void>;
	press(key: string, opts?: { timeout?: number }): Promise<void>;
	textContent(): Promise<string | null>;
	innerText(): Promise<string>;
	innerHTML(): Promise<string>;
	getAttribute(name: string): Promise<string | null>;
	count(): Promise<number>;
	waitFor(opts?: StompWaitSelectorOptions): Promise<void>;
	isVisible(): Promise<boolean>;
	first(): StompLocator;
	nth(index: number): StompLocator;
}

export interface StompFrame {
	url(): string;
	name(): string;
	goto(url: string, opts?: StompGotoOptions): Promise<StompGotoResponse>;
	evaluate<T = unknown, A = unknown>(
		fnOrStr: string | ((arg: A) => T | Promise<T>),
		arg?: A,
	): Promise<T>;
	click(selector: string, opts?: { timeout?: number }): Promise<void>;
	fill(
		selector: string,
		value: string,
		opts?: { timeout?: number },
	): Promise<void>;
	waitForSelector(
		selector: string,
		opts?: StompWaitSelectorOptions,
	): Promise<unknown>;
	waitForFunction<T = unknown, A = unknown>(
		fnOrStr: string | ((arg: A) => T | Promise<T>),
		arg?: A,
		opts?: StompWaitFunctionOptions,
	): Promise<T>;
	content(): Promise<string>;
	title(): Promise<string>;
	locator(selector: string): StompLocator;
	childFrames(): StompFrame[];
	parentFrame(): StompFrame | null;
}

export interface StompBrowserServer {
	wsEndpoint(): string;
	close(): Promise<void>;
	process(): null;
}

type EventListener = (...args: unknown[]) => void;

class SimpleEmitter {
	private listeners = new Map<string, Set<EventListener>>();

	on(event: string, fn: EventListener): this {
		let set = this.listeners.get(event);
		if (!set) {
			set = new Set();
			this.listeners.set(event, set);
		}
		set.add(fn);
		return this;
	}

	off(event: string, fn: EventListener): this {
		this.listeners.get(event)?.delete(fn);
		return this;
	}

	removeListener(event: string, fn: EventListener): this {
		return this.off(event, fn);
	}

	once(event: string, fn: EventListener): this {
		const wrapper: EventListener = (...args: unknown[]) => {
			this.off(event, wrapper);
			fn(...args);
		};
		return this.on(event, wrapper);
	}

	protected emit(event: string, ...args: unknown[]): void {
		const set = this.listeners.get(event);
		if (!set) return;
		for (const fn of [...set]) {
			try {
				fn(...args);
			} catch {
				// Listener exceptions should not break RPC dispatch.
			}
		}
	}
}

function resolveRepoRoot(
	cwd: string,
	env: Record<string, string | undefined>,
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
				let dir = path.dirname(url.fileURLToPath(import.meta.url));
				for (let depth = 0; depth < 5; depth++) {
					if (fs.existsSync(path.join(dir, 'package.json'))) {
						return dir;
					}
					const parent = path.dirname(dir);
					if (parent === dir) break;
					dir = parent;
				}
			}
		} catch {
			// Fall back to cwd search.
		}
	}
	let dir = path.resolve(cwd);
	for (let depth = 0; depth < 5; depth++) {
		if (fs.existsSync(path.join(dir, 'package.json'))) {
			return dir;
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function canBuildWebview(cp: NodeChildProcessLike): boolean {
	const makeRes = cp.spawnSync('make', ['--version'], { stdio: 'ignore' });
	if (makeRes.error || makeRes.status !== 0) return false;
	const pkgRes = cp.spawnSync('pkg-config', ['--exists', 'webkit2gtk-4.1'], {
		stdio: 'ignore',
	});
	return !pkgRes.error && pkgRes.status === 0;
}

/**
 * Resolves `native/stomp-webview/stomp-webview`, automatically building via
 * `make -C native/stomp-webview` when missing or stale relative to `stomp_webview.c`.
 */
export function resolveDriverBinary(
	options: {
		binaryPath?: string;
		cwd?: string;
		env?: Record<string, string | undefined>;
		autoBuild?: boolean;
	} = {},
): string {
	const fs = getBuiltin<NodeFsLike>('node:fs');
	const path = getBuiltin<NodePathLike>('node:path');
	const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
	const os = getBuiltin<NodeOsLike>('node:os');
	const proc = getNodeProcess();
	const env = options.env ?? proc?.env ?? {};
	const cwd = options.cwd ?? proc?.cwd() ?? '.';

	const explicit = options.binaryPath || env.STOMP_WEBVIEW_BIN;
	if (explicit) {
		try {
			if (fs.existsSync(explicit) && fs.statSync(explicit).isFile()) {
				return explicit;
			}
		} catch {
			// Fall through to repo lookup.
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
		const srcPath = path.join(dir, 'stomp_webview.c');
		const mkPath = path.join(dir, 'Makefile');
		const hasBin = (() => {
			try {
				return fs.existsSync(bin) && fs.statSync(bin).isFile();
			} catch {
				return false;
			}
		})();
		const hasSrc = fs.existsSync(srcPath);

		if (hasBin && !hasSrc) return bin;
		if (hasBin && hasSrc) {
			let stale = false;
			try {
				const binMtime = fs.statSync(bin).mtimeMs;
				const srcMtime = fs.statSync(srcPath).mtimeMs;
				const mkMtime = fs.existsSync(mkPath) ? fs.statSync(mkPath).mtimeMs : 0;
				stale = srcMtime > binMtime || mkMtime > binMtime;
			} catch {
				// Ignore stat failures.
			}
			if (!stale || options.autoBuild === false) return bin;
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
		if (canBuildWebview(cp)) {
			const res = cp.spawnSync('make', ['-C', buildDir], {
				stdio: 'pipe',
				encoding: 'utf8',
			});
			if (!res.error && res.status === 0) {
				try {
					if (
						fs.existsSync(candidateBin) &&
						fs.statSync(candidateBin).isFile()
					) {
						return candidateBin;
					}
				} catch {
					// Fall through.
				}
			}
		}
		try {
			if (fs.existsSync(candidateBin) && fs.statSync(candidateBin).isFile()) {
				return candidateBin;
			}
		} catch {
			// Fall through.
		}
	}

	const homeDir =
		(typeof os.homedir === 'function' ? os.homedir() : '') || env.HOME || '';
	const installed = [
		...(homeDir ? [path.join(homeDir, '.local', 'libexec', binName)] : []),
		path.join('/usr/local/libexec', binName),
	];
	for (const inst of installed) {
		try {
			if (fs.existsSync(inst) && fs.statSync(inst).isFile()) {
				return inst;
			}
		} catch {
			// Continue.
		}
	}

	throw new Error(
		`Could not find or build native/stomp-webview/${binName}. Run \`make -C native/stomp-webview\` first.`,
	);
}

function buildDriverSpawnSpec(
	binaryPath: string,
	args: string[],
	headless: boolean,
	env: Record<string, string | undefined>,
): { command: string; args: string[] } {
	const os = getBuiltin<NodeOsLike>('node:os');
	const hasDisplay = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
	if (headless && !hasDisplay && os.platform() === 'linux') {
		return {
			command: 'xvfb-run',
			args: ['-a', binaryPath, ...args],
		};
	}
	return { command: binaryPath, args };
}

function serializeEvalSource(
	fnOrStr: string | ((...args: unknown[]) => unknown),
	hasArg: boolean,
	arg: unknown,
): string {
	if (typeof fnOrStr === 'string') {
		return fnOrStr;
	}
	const src = fnOrStr.toString();
	if (hasArg) {
		return `(${src})(${JSON.stringify(arg)})`;
	}
	return `(${src})()`;
}

function sleep(ms: number): Promise<void> {
	const delay = Number.isFinite(ms) ? Math.min(Math.max(0, ms), 0x7fffffff) : 0;
	return new Promise((resolve) => setTimeout(resolve, delay));
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface PageSpawnConfig {
	binaryPath: string;
	headless: boolean;
	profile?: string;
	ephemeral: boolean;
	width: number;
	height: number;
	cwd: string;
	env: Record<string, string | undefined>;
	defaultTimeout: number;
}

const DRIVER_TEXT_DECODER = new TextDecoder();

export class StompPage extends SimpleEmitter {
	private child: NodeChildProcessHandle | null = null;
	private nextId = 1;
	private pending = new Map<number, PendingRequest>();
	private stdoutBuf = '';
	private stderrTail = '';
	private closed = false;
	private currentUrl = 'about:blank';
	private viewport: { width: number; height: number };
	private defaultTimeout: number;
	private readyPromise: Promise<void>;
	private contextRef: StompContext;
	private mainFrameRef: StompFrame;

	constructor(context: StompContext, config: PageSpawnConfig) {
		super();
		this.contextRef = context;
		this.viewport = { width: config.width, height: config.height };
		this.defaultTimeout = config.defaultTimeout;
		this.mainFrameRef = this.createMainFrame();
		this.readyPromise = this.spawnDriver(config);
	}

	/** Waits until the underlying `stomp-webview --driver` emits its ready event. */
	async waitUntilReady(): Promise<void> {
		await this.readyPromise;
	}

	private spawnDriver(config: PageSpawnConfig): Promise<void> {
		const cp = getBuiltin<NodeChildProcessLike>('node:child_process');
		const driverArgs = [
			'--driver',
			config.headless ? '--headless' : '--headful',
			'--width',
			String(config.width),
			'--height',
			String(config.height),
		];
		if (config.profile && !config.ephemeral) {
			driverArgs.push('--profile', config.profile);
		} else {
			driverArgs.push('--ephemeral');
		}

		const spec = buildDriverSpawnSpec(
			config.binaryPath,
			driverArgs,
			config.headless,
			config.env,
		);

		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const startupTimer = setTimeout(
				() => {
					if (!settled) {
						settled = true;
						this.forceKill();
						reject(
							new Error(
								`Timed out waiting for stomp-webview --driver ready event${this.stderrTail ? `: ${this.stderrTail.trim()}` : ''}`,
							),
						);
					}
				},
				Number.isFinite(config.defaultTimeout) && config.defaultTimeout > 0
					? Math.max(config.defaultTimeout, 20000)
					: 20000,
			);

			const child = cp.spawn(spec.command, spec.args, {
				stdio: ['pipe', 'pipe', 'pipe'],
				cwd: config.cwd,
				env: config.env,
			});
			this.child = child;

			child.stderr?.on('data', (chunk) => {
				const text =
					typeof chunk === 'string'
						? chunk
						: DRIVER_TEXT_DECODER.decode(chunk as Uint8Array);
				this.stderrTail = (this.stderrTail + text).slice(-2000);
			});

			child.stdout?.on('data', (chunk) => {
				const text =
					typeof chunk === 'string'
						? chunk
						: DRIVER_TEXT_DECODER.decode(chunk as Uint8Array);
				const buf = this.stdoutBuf + text;
				let start = 0;
				let nl = buf.indexOf('\n');
				while (nl !== -1) {
					const line = buf.slice(start, nl).trim();
					start = nl + 1;
					if (line.length > 0) {
						this.handleLine(line, () => {
							if (!settled) {
								settled = true;
								clearTimeout(startupTimer);
								resolve();
							}
						});
					}
					nl = buf.indexOf('\n', start);
				}
				this.stdoutBuf =
					start === 0 ? buf : start === buf.length ? '' : buf.slice(start);
			});

			child.once('error', (err) => {
				const error =
					err instanceof Error
						? err
						: new Error(`Driver error: ${String(err)}`);
				if (!settled) {
					settled = true;
					clearTimeout(startupTimer);
					reject(error);
				}
				this.failAllPending(error);
			});

			child.once('exit', (code, signal) => {
				const msg = `stomp-webview --driver exited (code=${String(code)}, signal=${String(signal)})${this.stderrTail ? `: ${this.stderrTail.trim()}` : ''}`;
				if (!settled) {
					settled = true;
					clearTimeout(startupTimer);
					reject(new Error(msg));
				}
				this.failAllPending(new Error(msg));
				if (!this.closed) {
					this.closed = true;
					this.contextRef._removePage(this);
					this.emit('close', this);
				}
			});
		});
	}

	private handleLine(line: string, onReady: () => void): void {
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}

		if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
			return;
		}
		if (typeof msg.event === 'string') {
			if (msg.event === 'ready') {
				if (typeof msg.width === 'number' && typeof msg.height === 'number') {
					this.viewport = { width: msg.width, height: msg.height };
				}
				onReady();
				return;
			}
			if (msg.event === 'console') {
				const level = typeof msg.level === 'string' ? msg.level : 'log';
				const text = typeof msg.text === 'string' ? msg.text : '';
				const consoleMsg: StompConsoleMessage = {
					type: () => level,
					text: () => text,
					level,
					args: () => [],
				};
				this.emit('console', consoleMsg);
				return;
			}
			if (msg.event === 'pageerror') {
				const text =
					typeof msg.text === 'string' ? msg.text : 'Unknown page error';
				this.emit('pageerror', new Error(text));
				return;
			}
			return;
		}

		if (typeof msg.id === 'number') {
			const pending = this.pending.get(msg.id);
			if (!pending) return;
			this.pending.delete(msg.id);
			clearTimeout(pending.timer);
			if (msg.ok === true) {
				pending.resolve(msg.result);
			} else {
				const errText =
					typeof msg.error === 'string' ? msg.error : 'Driver command failed';
				pending.reject(new Error(errText));
			}
		}
	}

	private failAllPending(err: Error): void {
		for (const [id, req] of this.pending) {
			clearTimeout(req.timer);
			req.reject(err);
			this.pending.delete(id);
		}
	}

	private forceKill(): void {
		try {
			this.child?.stdin?.end();
		} catch {
			// Ignore.
		}
		try {
			if (this.child && !this.child.killed && this.child.exitCode === null) {
				this.child.kill('SIGTERM');
			}
		} catch {
			// Ignore.
		}
	}

	private async rpc<T = unknown>(
		cmd: string,
		params: Record<string, unknown> = {},
		timeoutMs = this.defaultTimeout,
	): Promise<T> {
		await this.readyPromise;
		if (this.closed || !this.child?.stdin) {
			throw new Error(`Cannot execute "${cmd}": page is closed`);
		}
		const id = this.nextId++;
		const payload = JSON.stringify({ id, cmd, ...params }) + '\n';
		const delayMs =
			Number.isFinite(timeoutMs) && timeoutMs > 0
				? Math.min(timeoutMs, 0x7fffffff)
				: Number.isFinite(this.defaultTimeout) && this.defaultTimeout > 0
					? Math.min(this.defaultTimeout, 0x7fffffff)
					: 20000;
		return await new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(
					new Error(`Driver command "${cmd}" timed out after ${delayMs}ms`),
				);
			}, delayMs);
			this.pending.set(id, {
				resolve: resolve as (v: unknown) => void,
				reject,
				timer,
			});
			try {
				this.child!.stdin!.write(payload);
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	context(): StompContext {
		return this.contextRef;
	}

	isClosed(): boolean {
		return this.closed;
	}

	setDefaultTimeout(timeoutMs: number): void {
		this.defaultTimeout = timeoutMs;
	}

	url(): string {
		return this.currentUrl;
	}

	viewportSize(): { width: number; height: number } {
		return { ...this.viewport };
	}

	async goto(
		url: string,
		opts: StompGotoOptions = {},
	): Promise<StompGotoResponse> {
		const timeoutMs = opts.timeout ?? this.defaultTimeout;
		const waitMs = opts.waitMs ?? 0;
		const res = await this.rpc<{ url?: string; title?: string }>(
			'goto',
			{ url, waitMs, timeoutMs },
			timeoutMs + 5000,
		);
		const finalUrl = typeof res?.url === 'string' && res.url ? res.url : url;
		const pageTitle = typeof res?.title === 'string' ? res.title : '';
		this.currentUrl = finalUrl;
		await this.contextRef._applyPendingCookies(this);
		this.emit('load', this);
		return {
			url: () => finalUrl,
			status: () => 200,
			ok: () => true,
			headers: () => ({}),
			title: pageTitle,
			finalUrl,
		};
	}

	async evaluate<T = unknown, A = unknown>(
		fnOrStr: string | ((arg: A) => T | Promise<T>),
		arg?: A,
	): Promise<T> {
		const js = serializeEvalSource(
			fnOrStr as string | ((...args: unknown[]) => unknown),
			arguments.length >= 2,
			arg,
		);
		return await this.rpc<T>(
			'eval',
			{ js, timeoutMs: this.defaultTimeout },
			this.defaultTimeout + 5000,
		);
	}

	async click(
		selector: string,
		opts: { timeout?: number } = {},
	): Promise<void> {
		const timeoutMs = opts.timeout ?? this.defaultTimeout;
		await this.rpc('click', { selector }, timeoutMs);
	}

	async fill(
		selector: string,
		value: string,
		opts: { timeout?: number } = {},
	): Promise<void> {
		const timeoutMs = opts.timeout ?? this.defaultTimeout;
		await this.rpc('fill', { selector, value }, timeoutMs);
	}

	async type(
		selector: string,
		text: string,
		opts: { delay?: number; timeout?: number } = {},
	): Promise<void> {
		const timeoutMs = opts.timeout ?? this.defaultTimeout;
		const js = `(() => {
			const el = document.querySelector(${JSON.stringify(selector)});
			if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
			if (typeof el.focus === 'function') el.focus();
			const chars = ${JSON.stringify(text)};
			for (const ch of chars) {
				el.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
				el.dispatchEvent(new KeyboardEvent('keypress', { key: ch, bubbles: true }));
				if ('value' in el) {
					el.value = String(el.value ?? '') + ch;
				}
				el.dispatchEvent(new Event('input', { bubbles: true }));
				el.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
			}
			el.dispatchEvent(new Event('change', { bubbles: true }));
			return true;
		})()`;
		await this.rpc('eval', { js, timeoutMs }, timeoutMs + 5000);
	}

	async press(
		selector: string,
		key: string,
		opts: { timeout?: number } = {},
	): Promise<void> {
		const timeoutMs = opts.timeout ?? this.defaultTimeout;
		await this.rpc('press', { selector, key }, timeoutMs);
	}

	async waitForSelector(
		selector: string,
		opts: StompWaitSelectorOptions = {},
	): Promise<unknown> {
		const timeoutMs = opts.timeout ?? this.defaultTimeout;
		if (opts.state === 'hidden' || opts.state === 'detached') {
			await this.waitForFunction(
				({ sel, st }: { sel: string; st: string }) => {
					const el = document.querySelector(sel);
					if (!el) return true;
					if (st === 'detached') return false;
					const style = getComputedStyle(el);
					const rect = el.getBoundingClientRect();
					return (
						style.display === 'none' ||
						style.visibility === 'hidden' ||
						style.opacity === '0' ||
						(rect.width === 0 && rect.height === 0)
					);
				},
				{ sel: selector, st: opts.state },
				{ timeout: timeoutMs },
			);
			return null;
		}
		await this.rpc('waitSelector', { selector, timeoutMs }, timeoutMs + 5000);
		return { selector };
	}

	async waitForFunction<T = unknown, A = unknown>(
		fnOrStr: string | ((arg: A) => T | Promise<T>),
		arg?: A,
		opts: StompWaitFunctionOptions = {},
	): Promise<T> {
		const timeoutMs = opts.timeout ?? this.defaultTimeout;
		const pollingMs = opts.polling ?? 50;
		const hasArg = arguments.length >= 2 && arg !== undefined;
		const deadline = Date.now() + timeoutMs;
		let lastErr: Error | null = null;
		while (Date.now() < deadline) {
			try {
				const value = hasArg
					? await this.evaluate(fnOrStr, arg as A)
					: await this.evaluate(fnOrStr as string | (() => T | Promise<T>));
				if (value) return value;
			} catch (err) {
				lastErr = err instanceof Error ? err : new Error(String(err));
			}
			await sleep(pollingMs);
		}
		throw new Error(
			`waitForFunction timed out after ${timeoutMs}ms${lastErr ? ` (${lastErr.message})` : ''}`,
		);
	}

	async waitForLoadState(
		state: 'load' | 'domcontentloaded' | 'networkidle' = 'load',
		opts: { timeout?: number } = {},
	): Promise<void> {
		const timeout = opts.timeout ?? this.defaultTimeout;
		if (state === 'domcontentloaded') {
			await this.waitForFunction(
				() =>
					document.readyState === 'interactive' ||
					document.readyState === 'complete',
				undefined,
				{ timeout },
			);
			return;
		}
		await this.waitForFunction(
			() => document.readyState === 'complete',
			undefined,
			{ timeout },
		);
	}

	async waitForTimeout(ms: number): Promise<void> {
		await sleep(ms);
	}

	async screenshot(opts: StompScreenshotOptions = {}): Promise<Uint8Array> {
		const fs = getBuiltin<NodeFsLike>('node:fs');
		const path = getBuiltin<NodePathLike>('node:path');
		const os = getBuiltin<NodeOsLike>('node:os');
		const proc = getNodeProcess();
		const tempFile = !opts.path;
		const outPath = opts.path
			? path.resolve(opts.path)
			: path.join(
					os.tmpdir(),
					`stomp-shot-${proc?.pid ?? 0}-${Date.now()}-${Math.random().toString(36).slice(2)}.png`,
				);
		fs.mkdirSync(path.dirname(outPath), { recursive: true });
		await this.rpc('screenshot', { path: outPath }, this.defaultTimeout + 5000);
		const raw = fs.readFileSync(outPath) as Uint8Array;
		const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
		if (tempFile) {
			try {
				fs.unlinkSync(outPath);
			} catch {
				// Best-effort cleanup.
			}
		}
		return bytes;
	}

	async content(): Promise<string> {
		const html = await this.rpc<string>('content');
		return typeof html === 'string' ? html : '';
	}

	async title(): Promise<string> {
		const t = await this.rpc<string>('title');
		if (typeof t === 'string' && t.length > 0) return t;
		const docTitle = await this.evaluate<string>(
			'typeof document !== "undefined" ? String(document.title || "") : ""',
		).catch(() => '');
		return typeof docTitle === 'string' ? docTitle : '';
	}

	async goBack(): Promise<void> {
		await this.rpc('back');
		const u = await this.rpc<string>('url').catch(() => this.currentUrl);
		if (typeof u === 'string' && u) this.currentUrl = u;
	}

	async goForward(): Promise<void> {
		await this.rpc('forward');
		const u = await this.rpc<string>('url').catch(() => this.currentUrl);
		if (typeof u === 'string' && u) this.currentUrl = u;
	}

	async reload(): Promise<void> {
		await this.rpc('reload');
		const u = await this.rpc<string>('url').catch(() => this.currentUrl);
		if (typeof u === 'string' && u) this.currentUrl = u;
		this.emit('load', this);
	}

	async setViewportSize(size: {
		width: number;
		height: number;
	}): Promise<void> {
		await this.rpc('setViewport', { width: size.width, height: size.height });
		this.viewport = { width: size.width, height: size.height };
	}

	locator(selector: string, index?: number): StompLocator {
		const pickExpr =
			index === undefined
				? `document.querySelector(${JSON.stringify(selector)})`
				: `document.querySelectorAll(${JSON.stringify(selector)})[${index}]`;
		const loc: StompLocator = {
			click: async (opts) => {
				if (index === undefined) {
					await this.click(selector, opts);
					return;
				}
				await this.evaluate(`(() => {
					const el = ${pickExpr};
					if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
					el.scrollIntoView({ block: 'center', inline: 'center' });
					if (typeof el.focus === 'function') el.focus();
					el.click();
					return true;
				})()`);
			},
			fill: async (value, opts) => {
				if (index === undefined) {
					await this.fill(selector, value, opts);
					return;
				}
				await this.evaluate(`(() => {
					const el = ${pickExpr};
					if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
					if (typeof el.focus === 'function') el.focus();
					el.value = ${JSON.stringify(value)};
					el.dispatchEvent(new Event('input', { bubbles: true }));
					el.dispatchEvent(new Event('change', { bubbles: true }));
					return true;
				})()`);
			},
			press: async (key, opts) => {
				await this.press(selector, key, opts);
			},
			textContent: async () => {
				return await this.evaluate<string | null>(
					`(() => { const el = ${pickExpr}; return el ? el.textContent : null; })()`,
				);
			},
			innerText: async () => {
				return await this.evaluate<string>(
					`(() => { const el = ${pickExpr}; return el ? String(el.innerText ?? '') : ''; })()`,
				);
			},
			innerHTML: async () => {
				return await this.evaluate<string>(
					`(() => { const el = ${pickExpr}; return el ? String(el.innerHTML ?? '') : ''; })()`,
				);
			},
			getAttribute: async (name: string) => {
				return await this.evaluate<string | null>(
					`(() => { const el = ${pickExpr}; return el ? el.getAttribute(${JSON.stringify(name)}) : null; })()`,
				);
			},
			count: async () => {
				return await this.evaluate<number>(
					`document.querySelectorAll(${JSON.stringify(selector)}).length`,
				);
			},
			waitFor: async (opts) => {
				await this.waitForSelector(selector, opts);
			},
			isVisible: async () => {
				return await this.evaluate<boolean>(`(() => {
					const el = ${pickExpr};
					if (!el) return false;
					const st = getComputedStyle(el);
					const r = el.getBoundingClientRect();
					return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && (r.width > 0 || r.height > 0);
				})()`);
			},
			first: () => this.locator(selector, 0),
			nth: (i: number) => this.locator(selector, i),
		};
		return loc;
	}

	private createMainFrame(): StompFrame {
		const frame: StompFrame = {
			url: () => this.url(),
			name: () => '',
			goto: (u, o) => this.goto(u, o),
			evaluate: <T = unknown, A = unknown>(
				fn: string | ((arg: A) => T | Promise<T>),
				...rest: [A?]
			) =>
				rest.length > 0
					? this.evaluate(fn, rest[0] as A)
					: this.evaluate(fn as string | (() => T | Promise<T>)),
			click: (s, o) => this.click(s, o),
			fill: (s, v, o) => this.fill(s, v, o),
			waitForSelector: (s, o) => this.waitForSelector(s, o),
			waitForFunction: (fn, a, o) => this.waitForFunction(fn, a, o),
			content: () => this.content(),
			title: () => this.title(),
			locator: (s) => this.locator(s),
			childFrames: () => [],
			parentFrame: () => null,
		};
		return frame;
	}

	mainFrame(): StompFrame {
		return this.mainFrameRef;
	}

	frames(): StompFrame[] {
		return [this.mainFrameRef];
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		try {
			await this.rpc('close', {}, 2000);
		} catch {
			// Process may already be exiting.
		}
		this.forceKill();
		this.failAllPending(new Error('Page closed'));
		this.contextRef._removePage(this);
		this.emit('close', this);
	}
}

export class StompContext extends SimpleEmitter {
	private browserRef: StompBrowser;
	private openPages: StompPage[] = [];
	private closed = false;
	private defaultTimeout: number;
	private viewport: { width: number; height: number };
	private profile?: string;
	private ephemeral: boolean;
	private pendingCookies: StompCookie[] = [];

	constructor(
		browser: StompBrowser,
		options: {
			viewport: { width: number; height: number };
			profile?: string;
			ephemeral: boolean;
			defaultTimeout: number;
		},
	) {
		super();
		this.browserRef = browser;
		this.viewport = options.viewport;
		this.profile = options.profile;
		this.ephemeral = options.ephemeral;
		this.defaultTimeout = options.defaultTimeout;
	}

	browser(): StompBrowser {
		return this.browserRef;
	}

	pages(): StompPage[] {
		return [...this.openPages];
	}

	setDefaultTimeout(timeoutMs: number): void {
		this.defaultTimeout = timeoutMs;
		for (const page of this.openPages) {
			page.setDefaultTimeout(timeoutMs);
		}
	}

	async newPage(): Promise<StompPage> {
		if (this.closed) {
			throw new Error('Cannot create page: context is closed');
		}
		const cfg = this.browserRef._getSpawnBase();
		const page = new StompPage(this, {
			...cfg,
			width: this.viewport.width,
			height: this.viewport.height,
			profile: this.profile,
			ephemeral: this.ephemeral,
			defaultTimeout: this.defaultTimeout,
		});
		await page.waitUntilReady();
		this.openPages.push(page);
		this.emit('page', page);
		return page;
	}

	/** @internal */
	_removePage(page: StompPage): void {
		const idx = this.openPages.indexOf(page);
		if (idx !== -1) this.openPages.splice(idx, 1);
	}

	/** @internal */
	async _applyPendingCookies(page: StompPage): Promise<void> {
		if (this.pendingCookies.length === 0) return;
		const toApply = this.pendingCookies;
		await page
			.evaluate((list: StompCookie[]) => {
				const utcCache = new Map<number, string>();
				for (const c of list) {
					let line = `${c.name}=${c.value}`;
					if (c.path) line += `; path=${c.path}`;
					if (c.domain) line += `; domain=${c.domain}`;
					if (c.secure) line += '; secure';
					if (c.sameSite) line += `; samesite=${c.sameSite}`;
					const expiresMs =
						typeof c.expires === 'number' ? c.expires * 1000 : NaN;
					if (
						Number.isFinite(expiresMs) &&
						expiresMs > 0 &&
						expiresMs <= 8.64e15
					) {
						const sec = Math.floor(expiresMs / 1000);
						let exp = utcCache.get(sec);
						if (exp === undefined) {
							exp = new Date(sec * 1000).toUTCString();
							if (utcCache.size >= 256) {
								const oldest = utcCache.keys().next().value;
								if (oldest !== undefined) utcCache.delete(oldest);
							}
							utcCache.set(sec, exp);
						}
						line += `; expires=${exp}`;
					}
					try {
						document.cookie = line;
					} catch {
						// Ignore on opaque origins like data: or about:blank.
					}
				}
			}, toApply)
			.catch(() => {});
	}

	async addCookies(cookies: StompCookie[]): Promise<void> {
		for (const cookie of cookies) {
			this.pendingCookies.push(cookie);
		}
		for (const page of this.openPages) {
			await this._applyPendingCookies(page);
		}
	}

	async cookies(urls?: string | string[]): Promise<StompCookie[]> {
		const filterUrls =
			typeof urls === 'string' ? [urls] : Array.isArray(urls) ? urls : [];
		const page = this.openPages[0];
		const out: StompCookie[] = [];
		if (page && !page.isClosed()) {
			const raw = await page
				.evaluate(() => {
					try {
						return {
							cookie: document.cookie,
							host: location.hostname,
							path: location.pathname || '/',
						};
					} catch {
						return { cookie: '', host: '', path: '/' };
					}
				})
				.catch(() => ({ cookie: '', host: '', path: '/' }));
			if (raw.cookie) {
				const cookie = raw.cookie;
				const cLen = cookie.length;
				let pos = 0;
				while (pos <= cLen) {
					let semi = cookie.indexOf(';', pos);
					if (semi === -1) semi = cLen;
					const eq = cookie.indexOf('=', pos);
					if (eq !== -1 && eq < semi) {
						let nLo = pos;
						let nHi = eq;
						while (nLo < nHi && cookie.charCodeAt(nLo) <= 32) nLo++;
						while (nHi > nLo && cookie.charCodeAt(nHi - 1) <= 32) nHi--;
						if (nLo < nHi) {
							let vLo = eq + 1;
							let vHi = semi;
							while (vLo < vHi && cookie.charCodeAt(vLo) <= 32) vLo++;
							while (vHi > vLo && cookie.charCodeAt(vHi - 1) <= 32) vHi--;
							out.push({
								name: cookie.slice(nLo, nHi),
								value: cookie.slice(vLo, vHi),
								domain: raw.host,
								path: raw.path,
								expires: -1,
								httpOnly: false,
								secure: false,
								sameSite: 'Lax',
							});
						}
					}
					if (semi === cLen) break;
					pos = semi + 1;
				}
			}
		}
		if (out.length === 0 && this.pendingCookies.length > 0) {
			for (const c of this.pendingCookies) {
				out.push({
					name: c.name,
					value: c.value,
					domain: c.domain ?? '',
					path: c.path ?? '/',
					expires: c.expires ?? -1,
					httpOnly: Boolean(c.httpOnly),
					secure: Boolean(c.secure),
					sameSite: c.sameSite ?? 'Lax',
				});
			}
		}
		if (filterUrls.length === 0) return out;
		const hosts = new Set<string>();
		for (const u of filterUrls) {
			if (!u || u.indexOf(':') === -1) continue;
			try {
				hosts.add(new URL(u).hostname);
			} catch {
				// Ignore invalid URL.
			}
		}
		return out.filter((c) => !c.domain || hosts.has(c.domain));
	}

	async clearCookies(): Promise<void> {
		this.pendingCookies = [];
		for (const page of this.openPages) {
			if (page.isClosed()) continue;
			await page
				.evaluate(() => {
					try {
						const cookie = document.cookie;
						const cLen = cookie.length;
						let pos = 0;
						while (pos <= cLen) {
							let semi = cookie.indexOf(';', pos);
							if (semi === -1) semi = cLen;
							const eq = cookie.indexOf('=', pos);
							let nLo = pos;
							let nHi = eq !== -1 && eq < semi ? eq : semi;
							while (nLo < nHi && cookie.charCodeAt(nLo) <= 32) nLo++;
							while (nHi > nLo && cookie.charCodeAt(nHi - 1) <= 32) nHi--;
							if (nLo < nHi) {
								document.cookie = `${cookie.slice(nLo, nHi)}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
							}
							if (semi === cLen) break;
							pos = semi + 1;
						}
					} catch {
						// Ignore opaque origins.
					}
				})
				.catch(() => {});
		}
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		for (const page of [...this.openPages]) {
			await page.close();
		}
		this.openPages = [];
		this.browserRef._removeContext(this);
		this.emit('close', this);
	}
}

export class StompBrowser extends SimpleEmitter {
	private connected = true;
	private openContexts: StompContext[] = [];
	private binaryPath: string;
	private headless: boolean;
	private profile?: string;
	private ephemeral: boolean;
	private viewport: { width: number; height: number };
	private cwd: string;
	private env: Record<string, string | undefined>;
	private defaultTimeout: number;

	constructor(options: {
		binaryPath: string;
		headless: boolean;
		profile?: string;
		ephemeral: boolean;
		width: number;
		height: number;
		cwd: string;
		env: Record<string, string | undefined>;
		defaultTimeout: number;
	}) {
		super();
		this.binaryPath = options.binaryPath;
		this.headless = options.headless;
		this.profile = options.profile;
		this.ephemeral = options.ephemeral;
		this.viewport = { width: options.width, height: options.height };
		this.cwd = options.cwd;
		this.env = options.env;
		this.defaultTimeout = options.defaultTimeout;
	}

	/** @internal */
	_getSpawnBase(): {
		binaryPath: string;
		headless: boolean;
		cwd: string;
		env: Record<string, string | undefined>;
	} {
		return {
			binaryPath: this.binaryPath,
			headless: this.headless,
			cwd: this.cwd,
			env: this.env,
		};
	}

	/** @internal */
	_removeContext(ctx: StompContext): void {
		const idx = this.openContexts.indexOf(ctx);
		if (idx !== -1) this.openContexts.splice(idx, 1);
	}

	isConnected(): boolean {
		return this.connected;
	}

	version(): string {
		return 'stomp-webview/webkit2gtk';
	}

	contexts(): StompContext[] {
		return [...this.openContexts];
	}

	async newContext(opts: StompContextOptions = {}): Promise<StompContext> {
		if (!this.connected) {
			throw new Error('Cannot create context: browser is closed');
		}
		const viewport =
			opts.viewport && typeof opts.viewport.width === 'number'
				? { width: opts.viewport.width, height: opts.viewport.height }
				: { ...this.viewport };
		const ctx = new StompContext(this, {
			viewport,
			profile: opts.profile ?? this.profile,
			ephemeral: opts.ephemeral ?? this.ephemeral,
			defaultTimeout: opts.timeout ?? this.defaultTimeout,
		});
		this.openContexts.push(ctx);
		return ctx;
	}

	async newPage(opts: StompContextOptions = {}): Promise<StompPage> {
		const ctx = await this.newContext(opts);
		return await ctx.newPage();
	}

	async close(): Promise<void> {
		if (!this.connected) return;
		this.connected = false;
		for (const ctx of [...this.openContexts]) {
			await ctx.close();
		}
		this.openContexts = [];
		this.emit('disconnected', this);
	}
}

/**
 * Launches a `StompBrowser` backed by `native/stomp-webview/stomp-webview --driver`.
 */
export async function launchStompBrowser(
	options: StompLaunchOptions = {},
): Promise<StompBrowser> {
	const proc = getNodeProcess();
	const env = options.env ?? proc?.env ?? {};
	const cwd = options.cwd ?? proc?.cwd() ?? '.';
	const binaryPath = resolveDriverBinary({
		binaryPath: options.binaryPath,
		cwd,
		env,
		autoBuild: options.autoBuild,
	});
	const profile = options.profile ?? options.userDataDir;
	const ephemeral = options.ephemeral ?? !profile;
	const width = options.viewport?.width ?? options.width ?? 1280;
	const height = options.viewport?.height ?? options.height ?? 800;
	const defaultTimeout = options.timeout ?? options.timeoutMs ?? 20000;
	return new StompBrowser({
		binaryPath,
		headless: options.headless !== false,
		profile,
		ephemeral,
		width,
		height,
		cwd,
		env,
		defaultTimeout,
	});
}

/**
 * Launches a persistent `StompContext` backed by `--profile <userDataDir>` with
 * one initial page open (matching Playwright's `launchPersistentContext`).
 */
export async function launchPersistentContext(
	userDataDir: string,
	options: StompLaunchOptions = {},
): Promise<StompContext> {
	const browser = await launchStompBrowser({
		...options,
		profile: userDataDir,
		ephemeral: false,
	});
	const ctx = await browser.newContext({
		viewport: options.viewport,
		profile: userDataDir,
		ephemeral: false,
		timeout: options.timeout ?? options.timeoutMs,
	});
	await ctx.newPage();
	const origClose = ctx.close.bind(ctx);
	ctx.close = async () => {
		await origClose();
		await browser.close();
	};
	return ctx;
}

/**
 * Drop-in Playwright `chromium` replacement backed by `stomp-webview --driver`.
 */
export const stompChromium = {
	name: () => 'stomp-webview',
	launch: (options: StompLaunchOptions = {}): Promise<StompBrowser> =>
		launchStompBrowser(options),
	launchPersistentContext: (
		userDataDir: string,
		options: StompLaunchOptions = {},
	): Promise<StompContext> => launchPersistentContext(userDataDir, options),
	connect: (
		_wsEndpoint: string,
		options: StompLaunchOptions = {},
	): Promise<StompBrowser> => launchStompBrowser(options),
	launchServer: async (
		_options: StompLaunchOptions = {},
	): Promise<StompBrowserServer> => ({
		wsEndpoint: () => 'stomp-driver://local',
		close: async () => {},
		process: () => null,
	}),
};
