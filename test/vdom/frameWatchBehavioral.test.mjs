import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

function makeFakeElement(src) {
	const listeners = new Map();
	return {
		src,
		removed: [],
		addEventListener(type, fn) {
			listeners.set(type, fn);
		},
		removeEventListener(type, fn) {
			if (listeners.get(type) === fn) {
				listeners.delete(type);
				this.removed.push(type);
			}
		},
		hasListener(type) {
			return listeners.has(type);
		},
	};
}

test('frameWatch: reports CSP frame-ancestors, COEP, and invalid URLs', async () => {
	const { watchFrame, FRAME_ANSWER_MS, FRAME_LOAD_MS } = await bundleAndImport(
		'src/controller/frameWatch.ts',
	);
	assert.equal(FRAME_ANSWER_MS, 5000);
	assert.equal(FRAME_LOAD_MS, 60000);

	const savedLoc = Object.getOwnPropertyDescriptor(globalThis, 'location');
	const savedRO = Object.getOwnPropertyDescriptor(
		globalThis,
		'ReportingObserver',
	);
	let lastCallback = null;
	let disconnected = 0;
	class FakeRO {
		constructor(cb) {
			lastCallback = cb;
		}
		observe() {}
		disconnect() {
			disconnected++;
		}
	}
	Object.defineProperty(globalThis, 'location', {
		value: { href: 'https://host.test/page', origin: 'https://host.test' },
		configurable: true,
		writable: true,
	});
	Object.defineProperty(globalThis, 'ReportingObserver', {
		value: FakeRO,
		configurable: true,
		writable: true,
	});
	try {
		// Invalid URL fails immediately.
		let err = null;
		watchFrame(makeFakeElement('http://[::1'), (e) => {
			err = e;
		});
		assert.equal(err?.name, 'ControllerFrameError');

		// Unrelated report is ignored; CSP frame-ancestors report fails.
		err = null;
		const el1 = makeFakeElement('https://proxy.test/frame.html');
		watchFrame(el1, (e) => {
			err = e;
		});
		lastCallback([
			{
				type: 'csp-violation',
				body: {
					toJSON: () => ({
						blockedURL: 'https://other.test/frame.html',
						effectiveDirective: 'frame-ancestors',
						originalPolicy: "frame-ancestors 'none'",
					}),
				},
			},
		]);
		assert.equal(err, null);

		lastCallback([
			{
				type: 'csp-violation',
				body: {
					toJSON: () => ({
						blockedURL: 'https://proxy.test/frame.html',
						effectiveDirective: 'frame-ancestors',
						originalPolicy: "frame-ancestors 'none'",
					}),
				},
			},
		]);
		assert.equal(err?.name, 'ControllerFrameError');
		assert.match(err.message, /frame-ancestors/);
		assert.match(err.message, /https:\/\/host\.test/);
		assert.equal(disconnected, 1);

		// COEP navigation report.
		err = null;
		const el2 = makeFakeElement('https://proxy.test/frame.html');
		watchFrame(el2, (e) => {
			err = e;
		});
		lastCallback([
			{
				type: 'coep',
				body: {
					toJSON: () => ({
						blockedURL: 'https://proxy.test/frame.html',
						type: 'navigation',
					}),
				},
			},
		]);
		assert.equal(err?.name, 'ControllerFrameError');
		assert.match(err.message, /Cross-Origin-Embedder-Policy: require-corp/);

		// COEP corp report.
		err = null;
		const el3 = makeFakeElement('https://proxy.test/frame.html');
		watchFrame(el3, (e) => {
			err = e;
		});
		lastCallback([
			{
				type: 'coep',
				body: {
					toJSON: () => ({
						blockedURL: 'https://proxy.test/frame.html',
						type: 'corp',
					}),
				},
			},
		]);
		assert.equal(err?.name, 'ControllerFrameError');
		assert.match(err.message, /Cross-Origin-Resource-Policy: cross-origin/);

		// stop() cleans up listener and observer.
		const el4 = makeFakeElement('https://proxy.test/frame.html');
		const stop = watchFrame(el4, () => {
			throw new Error('should not fail');
		});
		assert.equal(el4.hasListener('load'), true);
		stop();
		assert.equal(el4.hasListener('load'), false);
		assert.equal(disconnected, 4);
	} finally {
		if (savedLoc) Object.defineProperty(globalThis, 'location', savedLoc);
		else delete globalThis.location;
		if (savedRO)
			Object.defineProperty(globalThis, 'ReportingObserver', savedRO);
		else delete globalThis.ReportingObserver;
	}
});
