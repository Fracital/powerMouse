import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = path.join(root, 'test', 'out');
mkdirSync(outDir, { recursive: true });

const kernelBundlePath = path.join(outDir, 'stomp-kernel-bundle.mjs');
const cliBundlePath = path.join(outDir, 'stomp-cli-bundle.mjs');

await Promise.all([
	esbuild.build({
		entryPoints: [path.join(root, 'src', 'kernel', 'index.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: kernelBundlePath,
		logLevel: 'silent',
	}),
	esbuild.build({
		entryPoints: [path.join(root, 'src', 'cli', 'stomp.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: cliBundlePath,
		logLevel: 'silent',
	}),
]);

const kernelMod = await import(pathToFileURL(kernelBundlePath).href);
const cliMod = await import(pathToFileURL(cliBundlePath).href);

const {
	createKernel,
	generateStompHomepageHtml,
	HmrEngine,
	STOMP_HOMEPAGE_URL,
	StompKernel,
	TabManager,
} = kernelMod;

const { runCli, STOMP_CLI_VERSION } = cliMod;

const tempDirs = [];
function makeTempDir(prefix) {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createMemoryIO(cwd, env = {}) {
	let stdout = '';
	let stderr = '';
	return {
		io: {
			stdout(text) {
				stdout += text;
			},
			stderr(text) {
				stderr += text;
			},
			cwd() {
				return cwd;
			},
			env,
		},
		get stdout() {
			return stdout;
		},
		get stderr() {
			return stderr;
		},
	};
}

after(() => {
	for (const dir of tempDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('StompKernel microkernel framework', () => {
	test('defaults to web mode with AOT/JIT enabled and zero idle overhead', async () => {
		const kernel = createKernel();
		assert.equal(kernel.mode, 'web');
		assert.equal(kernel.state, 'idle');
		assert.equal(kernel.execution.aot, true);
		assert.equal(kernel.execution.jit, true);
		assert.equal(kernel.execution.executionMode, 'tiered');
		assert.equal(kernel.execution.cachedData, true);
		assert.equal(kernel.renderDelegate.kind, 'web-shadow-dom');

		// Web mode delegates rendering to real Shadow DOM attachShadow().
		let receivedInit = null;
		const fakeShadowRoot = { kind: 'shadow-root' };
		const host = {
			attachShadow(init) {
				receivedInit = init;
				return fakeShadowRoot;
			},
		};
		const attached = kernel.renderDelegate.attachShadow(host, 'open');
		assert.equal(attached, fakeShadowRoot);
		assert.deepEqual(receivedInit, { mode: 'open' });
		assert.equal(kernel.renderDelegate.getAttachedCount(), 1);
	});

	test('boots in dependency order, filters by mode, and shuts down in reverse', async () => {
		const log = [];
		let mounted = false;
		let rendererDisposed = false;

		const nativeKernel = new StompKernel({
			mode: 'native',
			nativeRenderer: {
				name: 'wgpu-skia',
				mount() {
					mounted = true;
					log.push('renderer:mount');
				},
				dispose() {
					rendererDisposed = true;
					log.push('renderer:dispose');
				},
			},
		});

		assert.equal(nativeKernel.renderDelegate.kind, 'native-shell');
		assert.equal(nativeKernel.renderDelegate.isAttached(), true);

		nativeKernel.registerSubsystem({
			name: 'ui',
			dependencies: ['core'],
			modes: ['native'],
			init() {
				log.push('ui:init');
			},
			start() {
				log.push('ui:start');
			},
			stop() {
				log.push('ui:stop');
			},
			dispose() {
				log.push('ui:dispose');
			},
		});

		nativeKernel.registerSubsystem({
			name: 'core',
			init() {
				log.push('core:init');
			},
			start() {
				log.push('core:start');
			},
			stop() {
				log.push('core:stop');
			},
			dispose() {
				log.push('core:dispose');
			},
		});

		nativeKernel.registerSubsystem({
			name: 'web-only',
			modes: ['web'],
			init() {
				log.push('web-only:init');
			},
		});

		await nativeKernel.boot();
		assert.equal(mounted, true);
		assert.equal(nativeKernel.state, 'running');
		assert.deepEqual(nativeKernel.stats().activeSubsystems, ['core', 'ui']);
		assert.deepEqual(log, [
			'renderer:mount',
			'core:init',
			'core:start',
			'ui:init',
			'ui:start',
		]);

		await nativeKernel.shutdown();
		assert.equal(rendererDisposed, true);
		assert.equal(nativeKernel.state, 'stopped');
		assert.deepEqual(log.slice(5), [
			'ui:stop',
			'ui:dispose',
			'core:stop',
			'core:dispose',
			'renderer:dispose',
		]);
	});

	test('hotReloadSubsystem preserves state and rolls back on failure', async () => {
		const events = [];
		const kernel = createKernel({
			onEvent(ev) {
				events.push(ev.type);
			},
		});

		const v1 = {
			name: 'counter',
			version: '1.0',
			value: 41,
			running: false,
			start() {
				this.running = true;
			},
			stop() {
				this.running = false;
			},
			serializeState() {
				return { value: this.value };
			},
			restoreState(state) {
				this.value = state.value;
			},
		};

		kernel.registerSubsystem(v1);
		await kernel.boot();
		assert.equal(v1.running, true);

		// Successful hot reload with state handoff.
		const v2 = {
			name: 'counter',
			version: '2.0',
			value: 0,
			running: false,
			start() {
				this.running = true;
			},
			stop() {
				this.running = false;
			},
			serializeState() {
				return { value: this.value };
			},
			restoreState(state) {
				this.value = state.value + 1;
			},
		};
		await kernel.hotReloadSubsystem('counter', v2);
		assert.equal(kernel.getSubsystem('counter'), v2);
		assert.equal(v2.value, 42);
		assert.equal(v2.running, true);

		// Failing hot reload must roll back to v2 with state intact.
		const broken = {
			name: 'counter',
			version: '3.0-broken',
			start() {
				throw new Error('boom during start');
			},
		};
		await assert.rejects(
			() => kernel.hotReloadSubsystem('counter', broken),
			/boom during start/,
		);
		assert.equal(kernel.getSubsystem('counter'), v2);
		assert.equal(v2.value, 42);
		assert.equal(v2.running, true);
		assert.ok(events.includes('hot-reload-rollback'));

		await kernel.shutdown();
	});

	test('rejects circular subsystem dependencies', async () => {
		const kernel = createKernel();
		kernel.registerSubsystem({ name: 'a', dependencies: ['b'] });
		kernel.registerSubsystem({ name: 'b', dependencies: ['a'] });
		await assert.rejects(() => kernel.boot(), /Circular subsystem dependency/);
	});
});

describe('HmrEngine dependency graph, AOT hot-swap, and rollback', () => {
	test('tracks dependencies, preserves state across hot-swaps, and rolls back on compile/runtime errors', () => {
		const swaps = [];
		const rollbacks = [];
		const hmr = new HmrEngine({
			executionMode: 'tiered',
			onHotSwap(ev) {
				swaps.push(ev);
			},
			onRollback(ev) {
				rollbacks.push(ev);
			},
		});

		const baseRes = hmr.loadModule(
			'math.js',
			'exports.add = function(a, b) { return a + b; };',
		);
		assert.equal(baseRes.ok, true);
		assert.ok(baseRes.cachedDataBytes > 0);

		const appV1 = `
			var math = require('math.js');
			var count = (hot.data.count || 0) + 1;
			hot.dispose(function(data) { data.count = count; });
			exports.version = 1;
			exports.compute = function(x) { return math.add(x, count); };
		`;
		const r1 = hmr.loadModule('app.js', appV1);
		assert.equal(r1.ok, true);
		assert.equal(r1.version, 1);
		assert.equal(r1.exports.compute(10), 11);
		assert.deepEqual(hmr.getDependencies('app.js'), ['math.js']);
		assert.deepEqual(hmr.getDependents('math.js'), ['app.js']);
		assert.deepEqual(hmr.getAffectedModules('math.js'), ['math.js', 'app.js']);

		// Hot-swap app.js: hot.data.count must carry over (1 -> 2).
		const appV2 = `
			var math = require('math.js');
			var count = (hot.data.count || 0) + 1;
			hot.dispose(function(data) { data.count = count; });
			exports.version = 2;
			exports.compute = function(x) { return math.add(x, count) * 10; };
		`;
		const r2 = hmr.updateModule('app.js', appV2);
		assert.equal(r2.ok, true);
		assert.equal(r2.version, 2);
		assert.equal(r2.exports.compute(10), 120);
		assert.equal(swaps.length, 3);

		// Compile error -> automatic rollback to v2.
		const rCompileErr = hmr.updateModule('app.js', 'function broken( {');
		assert.equal(rCompileErr.ok, false);
		assert.equal(rCompileErr.rolledBack, true);
		assert.equal(rCompileErr.version, 2);
		assert.equal(hmr.getModule('app.js').exports.version, 2);
		assert.equal(hmr.getModule('app.js').exports.compute(10), 120);

		// Runtime error -> automatic rollback to v2 with state intact.
		const rRuntimeErr = hmr.updateModule(
			'app.js',
			'hot.data.count = 999; throw new Error("runtime failure");',
		);
		assert.equal(rRuntimeErr.ok, false);
		assert.equal(rRuntimeErr.rolledBack, true);
		assert.equal(hmr.getModule('app.js').version, 2);
		assert.equal(hmr.getModule('app.js').state.count, 1);
		assert.equal(rollbacks.length, 2);
		assert.equal(rollbacks[0].phase, 'compile');
		assert.equal(rollbacks[1].phase, 'runtime');

		hmr.dispose();
		assert.equal(hmr.isDisposed, true);
		assert.throws(() => hmr.loadModule('x.js', '1'), /disposed/);
	});

	test('watchFile reloads module on disk save and cleans up on dispose', async () => {
		const dir = makeTempDir('stomp-hmr-watch-');
		const file = path.join(dir, 'live.js');
		writeFileSync(file, 'exports.val = 1;\n');

		const hmr = new HmrEngine({ debounceMs: 15 });
		const results = [];
		hmr.watchFile(file, (res) => results.push(res));

		assert.equal(results.length, 1);
		assert.equal(results[0].ok, true);
		assert.equal(results[0].exports.val, 1);

		await new Promise((resolve) => {
			const unsub = hmr.onHotSwap((ev) => {
				if (ev.version >= 2) {
					unsub();
					resolve();
				}
			});
			writeFileSync(file, 'exports.val = 42;\n');
		});

		assert.equal(hmr.getModule(file).exports.val, 42);
		hmr.dispose();
	});
});

describe('TabManager lifecycle, homepage, background freezing, and dispose', () => {
	test('creates stomp://home tab, navigates history, freezes background tabs, and disposes cleanly', async () => {
		const homeHtml = generateStompHomepageHtml({
			mode: 'native',
			aotEnabled: true,
			jitEnabled: true,
		});
		assert.ok(homeHtml.includes('id="stomp-home"'));
		assert.ok(homeHtml.includes('mode: native | AOT: on | JIT: on'));

		const mgr = new TabManager();
		const tab1 = await mgr.createTab();
		assert.equal(tab1.url, STOMP_HOMEPAGE_URL);
		assert.equal(tab1.state, 'active');
		assert.equal(tab1.title, 'Stomp');
		assert.ok(tab1.page !== null);
		assert.ok(tab1.page.querySelector('#stomp-omnibox') !== null);

		const nav1 = await mgr.navigate(tab1.id, 'https://example.test/page1', {
			html: '<html><head><title>Page One</title></head><body><h1>One</h1></body></html>',
		});
		assert.equal(nav1.title, 'Page One');
		assert.equal(nav1.canGoBack, true);
		assert.equal(nav1.canGoForward, false);

		await mgr.navigate(tab1.id, 'https://example.test/page2', {
			html: '<html><head><title>Page Two</title></head><body><h1>Two</h1></body></html>',
		});
		assert.equal(mgr.getTab(tab1.id).title, 'Page Two');

		assert.equal(await mgr.back(tab1.id), true);
		assert.equal(mgr.getTab(tab1.id).url, 'https://example.test/page1');
		assert.equal(mgr.getTab(tab1.id).title, 'Page One');
		assert.equal(mgr.getTab(tab1.id).canGoForward, true);

		assert.equal(await mgr.forward(tab1.id), true);
		assert.equal(mgr.getTab(tab1.id).url, 'https://example.test/page2');

		const reloaded = await mgr.reload(tab1.id);
		assert.equal(reloaded.url, 'https://example.test/page2');

		// Create second active tab -> tab1 moves to background.
		const tab2 = await mgr.createTab({
			url: 'https://example.test/second',
			html: '<html><head><title>Second</title></head><body>Hi</body></html>',
		});
		assert.equal(mgr.getActiveTab().id, tab2.id);
		assert.equal(mgr.getTab(tab1.id).state, 'background');

		// Freeze background tabs -> tab1 freezes, tab2 stays active.
		const frozen = mgr.freezeBackgroundTabs();
		assert.deepEqual(frozen, [tab1.id]);
		assert.equal(mgr.getTab(tab1.id).frozen, true);
		assert.equal(mgr.getTab(tab1.id).state, 'frozen');
		assert.equal(mgr.getTab(tab2.id).frozen, false);

		// Switching back to tab1 unfreezes it.
		const switched = mgr.switchTab(tab1.id);
		assert.equal(switched.frozen, false);
		assert.equal(switched.state, 'active');

		const pageRef = mgr.getTab(tab1.id).page;
		assert.equal(pageRef.isDisposed, false);
		assert.equal(mgr.closeTab(tab1.id), true);
		assert.equal(pageRef.isDisposed, true);
		assert.equal(mgr.getActiveTab().id, tab2.id);

		const tab2Page = mgr.getTab(tab2.id).page;
		mgr.dispose();
		assert.equal(mgr.isDisposed, true);
		assert.equal(tab2Page.isDisposed, true);
		assert.equal(mgr.getActiveTab(), null);
	});
});

describe('Stomp CLI (app launch, run, bench, fetch, dev)', () => {
	test('stomp run persists ESTG v1 cachedData in .stomp-cache/ and hits cache on 2nd run', async () => {
		const dir = makeTempDir('stomp-cli-run-');
		const scriptFile = path.join(dir, 'sum.js');
		writeFileSync(
			scriptFile,
			[
				'var sum = 0;',
				'for (var i = 1; i <= 20; i++) {',
				'  sum = sum + i;',
				'}',
				'sum;',
			].join('\n'),
		);

		// 1st run: compiles AOT bytecode and writes .estg file to .stomp-cache/
		const run1IO = createMemoryIO(dir);
		const code1 = await runCli(['run', 'sum.js', '--json'], run1IO.io);
		assert.equal(code1, 0, run1IO.stderr);
		const res1 = JSON.parse(run1IO.stdout);
		assert.equal(res1.result, 210);
		assert.equal(res1.cacheHit, false);
		assert.equal(res1.stats.cachedDataHits, 0);

		const cacheDir = path.join(dir, '.stomp-cache');
		const estgFiles = readdirSync(cacheDir).filter((f) => f.endsWith('.estg'));
		assert.equal(estgFiles.length, 1);

		// 2nd run: loads ESTG v1 cachedData from disk with zero re-parse!
		const run2IO = createMemoryIO(dir);
		const code2 = await runCli(['run', 'sum.js', '--json'], run2IO.io);
		assert.equal(code2, 0, run2IO.stderr);
		const res2 = JSON.parse(run2IO.stdout);
		assert.equal(res2.result, 210);
		assert.equal(res2.cacheHit, true);
		assert.equal(res2.stats.cachedDataHits, 1);
	});

	test('stomp bench compares Tier 1 IC VM, Tier 2 JIT, ESTG v1 cachedData, and Native V8', async () => {
		const dir = makeTempDir('stomp-cli-bench-');
		const benchIO = createMemoryIO(dir);
		const code = await runCli(
			['bench', '--vm', '--iterations=20', '--json'],
			benchIO.io,
		);
		assert.equal(code, 0, benchIO.stderr);
		const report = JSON.parse(benchIO.stdout);
		assert.equal(report.tiers.length, 4);

		const checksums = new Set(report.tiers.map((t) => t.checksum));
		assert.equal(
			checksums.size,
			1,
			'all 4 tiers must compute identical results',
		);

		const tier1 = report.tiers.find((t) => t.mode === 'bytecode');
		const tier2 = report.tiers.find((t) => t.mode === 'tiered');
		const estg = report.tiers.find((t) => t.mode === 'estg-cache');
		const nativeV8 = report.tiers.find((t) => t.mode === 'native');

		assert.ok(tier1 && tier1.stats.icHits > 0);
		assert.ok(tier2 && tier2.stats.jitPromotions >= 1);
		assert.ok(estg && estg.stats.cachedDataHits === 1 && estg.estgBytes > 0);
		assert.ok(nativeV8 && nativeV8.opsPerSec > 0);
	});

	test('stomp fetch queries elements via OfflineBrowser', async () => {
		const server = http.createServer((_req, res) => {
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(
				'<!doctype html><html><head><title>Test Page</title></head><body><h1 data-role="hero">Hello Stomp</h1><p class="item">A</p><p class="item">B</p></body></html>',
			);
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = server.address().port;
		const url = `http://127.0.0.1:${port}/`;

		try {
			const io1 = createMemoryIO(root);
			const c1 = await runCli(['fetch', url, 'h1'], io1.io);
			assert.equal(c1, 0, io1.stderr);
			assert.equal(io1.stdout.trim(), 'Hello Stomp');

			const io2 = createMemoryIO(root);
			const c2 = await runCli(['fetch', url, 'p.item', '--all'], io2.io);
			assert.equal(c2, 0, io2.stderr);
			assert.deepEqual(io2.stdout.trim().split('\n'), ['A', 'B']);

			const io3 = createMemoryIO(root);
			const c3 = await runCli(
				['fetch', url, 'h1', '--attr', 'data-role'],
				io3.io,
			);
			assert.equal(c3, 0, io3.stderr);
			assert.equal(io3.stdout.trim(), 'hero');
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	test('stomp dev --once and bare stomp app launch handle normal and missing-binary paths cleanly', async () => {
		const dir = makeTempDir('stomp-cli-misc-');
		const devFile = path.join(dir, 'app.js');
		writeFileSync(devFile, 'exports.ready = true;\n');

		const devIO = createMemoryIO(dir);
		const devCode = await runCli(['dev', 'app.js', '--once'], devIO.io);
		assert.equal(devCode, 0, devIO.stderr);
		assert.ok(devIO.stdout.includes('[stomp hmr] reloaded app.js v1'));

		// Passing `--engine rust` launches the Rust desktop app and reports missing binary cleanly.
		const appIO = createMemoryIO(dir, { STOMP_NO_PKG_ROOT: '1' });
		const appCode = await runCli(['--engine', 'rust'], appIO.io);
		assert.equal(appCode, 1);
		assert.ok(appIO.stderr.includes('native/stomp-desktop'));
		assert.ok(appIO.stderr.includes('cargo build --release'));

		// Separate `desktop` subcommand is removed; `--help` prints unified usage.
		const helpIO = createMemoryIO(dir, {});
		const helpCode = await runCli(['--help'], helpIO.io);
		assert.equal(helpCode, 0);
		assert.equal(helpIO.stdout.includes('stomp desktop'), false);
		assert.ok(helpIO.stdout.includes('stomp open [url]'));

		// Direct subprocess execution check on bundled CLI.
		const versionOut = execFileSync(
			process.execPath,
			[cliBundlePath, '--version'],
			{
				encoding: 'utf8',
			},
		);
		assert.equal(versionOut.trim(), STOMP_CLI_VERSION);
	});
});
