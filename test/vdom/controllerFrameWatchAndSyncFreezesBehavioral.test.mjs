import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ctrl-fw-sf-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFw = join(outDir, 'frameWatch.mjs');
	const outSf = join(outDir, 'syncFreezes.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/controller/frameWatch.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outFw,
		}),
		esbuild.build({
			entryPoints: ['src/controller/syncFreezes.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outSf,
		}),
	]);
	const [fw, sf] = await Promise.all([
		import(pathToFileURL(outFw).href),
		import(pathToFileURL(outSf).href),
	]);
	return {
		fw,
		sf,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('controller frameWatch and syncFreezes behavioral', async () => {
	const { fw, sf, cleanup } = await loadModules();
	const prevLocation = globalThis.location;
	const prevRO = globalThis.ReportingObserver;
	const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	try {
		assert.equal(fw.FRAME_ANSWER_MS, 5000);
		assert.equal(fw.FRAME_LOAD_MS, 60000);

		globalThis.location = {
			href: 'https://host.example/app',
			origin: 'https://host.example',
		};

		// Invalid URL triggers ControllerFrameError immediately
		const badErrors = [];
		const makeFakeFrame = (src) => {
			const listeners = new Map();
			return {
				src,
				listeners,
				addEventListener: (t, fn) => listeners.set(t, fn),
				removeEventListener: (t) => listeners.delete(t),
			};
		};
		fw.watchFrame(makeFakeFrame('http://[::invalid'), (err) =>
			badErrors.push(err),
		);
		assert.equal(badErrors.length, 1);
		assert.equal(badErrors[0].name, 'ControllerFrameError');

		// ReportingObserver csp-violation and coep handling
		let roCallback = null;
		let disconnected = 0;
		globalThis.ReportingObserver = class {
			constructor(cb) {
				roCallback = cb;
			}
			observe() {}
			disconnect() {
				disconnected++;
			}
		};

		const cspErrors = [];
		const f1 = makeFakeFrame('https://proxy.example/stomp/frame.html');
		fw.watchFrame(f1, (err) => cspErrors.push(err));
		// Unrelated origin ignored
		roCallback([
			{
				type: 'csp-violation',
				body: {
					toJSON: () => ({
						blockedURL: 'https://other.example/x',
						effectiveDirective: 'frame-ancestors',
						originalPolicy: "frame-ancestors 'none'",
					}),
				},
			},
		]);
		assert.equal(cspErrors.length, 0);
		roCallback([
			{
				type: 'csp-violation',
				body: {
					toJSON: () => ({
						blockedURL: 'https://proxy.example/stomp/frame.html',
						effectiveDirective: 'frame-ancestors',
						originalPolicy: "frame-ancestors 'self'",
					}),
				},
			},
		]);
		assert.equal(cspErrors.length, 1);
		assert.equal(cspErrors[0].name, 'ControllerFrameError');
		assert.match(cspErrors[0].message, /frame-ancestors/);
		assert.match(cspErrors[0].message, /https:\/\/host\.example/);
		assert.equal(disconnected, 1);

		const coepErrors = [];
		const f2 = makeFakeFrame('https://proxy.example/stomp/frame.html');
		fw.watchFrame(f2, (err) => coepErrors.push(err));
		roCallback([
			{
				type: 'coep',
				body: {
					toJSON: () => ({
						blockedURL: 'https://proxy.example/stomp/frame.html',
						type: 'navigation',
					}),
				},
			},
		]);
		assert.equal(coepErrors.length, 1);
		assert.match(coepErrors[0].message, /Cross-Origin-Embedder-Policy/);

		const corpErrors = [];
		const f3 = makeFakeFrame('https://proxy.example/stomp/frame.html');
		const stop3 = fw.watchFrame(f3, (err) => corpErrors.push(err));
		roCallback([
			{
				type: 'coep',
				body: {
					toJSON: () => ({
						blockedURL: 'https://proxy.example/stomp/frame.html',
						type: 'corp',
					}),
				},
			},
		]);
		assert.equal(corpErrors.length, 1);
		assert.match(corpErrors[0].message, /Cross-Origin-Resource-Policy/);
		stop3();

		// syncFreezes: fast-path for Chromium/Firefox UA, null when no Worker/indexedDB
		Object.defineProperty(globalThis, 'navigator', {
			value: { userAgent: 'Mozilla/5.0 Chrome/157.0.0.0' },
			configurable: true,
		});
		assert.equal(await sf.syncFreezes(), false);
		sf.measureSyncFreezesEarly();
		assert.equal(await sf.takeSyncFreezes(), false);

		Object.defineProperty(globalThis, 'navigator', {
			value: { userAgent: 'Mozilla/5.0 Safari/605.1.15' },
			configurable: true,
		});
		assert.equal(await sf.syncFreezes(), null);
	} finally {
		if (prevLocation === undefined) delete globalThis.location;
		else globalThis.location = prevLocation;
		if (prevRO === undefined) delete globalThis.ReportingObserver;
		else globalThis.ReportingObserver = prevRO;
		if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
		cleanup();
	}
});
