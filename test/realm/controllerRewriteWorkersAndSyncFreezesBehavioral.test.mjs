import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

function makeFakeWorker() {
	return {
		messages: [],
		terminated: false,
		onerror: null,
		onmessage: null,
		onmessageerror: null,
		postMessage(msg, transfer) {
			this.messages.push({ msg, transfer });
		},
		terminate() {
			this.terminated = true;
		},
	};
}

test('defaultRewriteWorkers and RewriteWorkers manage pool lifecycle and ports', () => {
	const { default: RewriteWorkers, defaultRewriteWorkers } = loadTs(
		'src/controller/rewriteWorkers.ts',
	);
	const { REWRITE_MODULES, REWRITE_PORT, REWRITE_WARM_BLOCKER } = loadTs(
		'src/transport/messages.ts',
	);

	const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	const setNav = (nav) =>
		Object.defineProperty(globalThis, 'navigator', {
			value: nav,
			configurable: true,
		});
	try {
		setNav({ userAgent: 'Mozilla/5.0 Firefox/130.0', hardwareConcurrency: 16 });
		assert.equal(defaultRewriteWorkers(), 1);

		setNav({ userAgent: 'Chrome/130.0', hardwareConcurrency: 2 });
		assert.equal(defaultRewriteWorkers(), 1);

		setNav({
			userAgent: 'Chrome/130.0',
			hardwareConcurrency: 8,
			deviceMemory: 2,
		});
		assert.equal(defaultRewriteWorkers(), 1);

		setNav({
			userAgent: 'Chrome/130.0',
			hardwareConcurrency: 4,
			deviceMemory: 8,
		});
		assert.equal(defaultRewriteWorkers(), 2);

		setNav({
			userAgent: 'Chrome/130.0',
			hardwareConcurrency: 8,
			deviceMemory: 8,
		});
		assert.equal(defaultRewriteWorkers(), 4);

		setNav({
			userAgent: 'Chrome/130.0',
			hardwareConcurrency: 32,
			deviceMemory: 16,
		});
		assert.equal(defaultRewriteWorkers(), 6);
	} finally {
		if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
		else delete globalThis.navigator;
	}

	const w1 = makeFakeWorker();
	const w2 = makeFakeWorker();
	const extra = makeFakeWorker();
	const pool = new RewriteWorkers(new URL('https://example.test/rw.js'), 2, [
		w1,
		w2,
		extra,
	]);
	assert.equal(pool.size, 2);
	assert.equal(extra.terminated, true);

	w1.onmessage({ data: { [REWRITE_MODULES]: ['core', 'js2wasm'] } });
	assert.deepEqual(pool.held(), [['core', 'js2wasm'], []]);

	const modObj = { core: {} };
	pool.adopt(modObj);
	assert.deepEqual(w1.messages[0].msg, { [REWRITE_MODULES]: modObj });
	assert.deepEqual(w2.messages[0].msg, { [REWRITE_MODULES]: modObj });

	pool.warmBlocker({});
	assert.ok(REWRITE_WARM_BLOCKER in w1.messages[1].msg);
	assert.equal(w2.messages.length, 1);

	let closedExtra = false;
	const p1 = { close() {} };
	const p2 = { close() {} };
	const p3 = {
		close() {
			closedExtra = true;
		},
	};
	pool.servePorts([p1, p2, p3]);
	assert.equal(w1.messages[2].msg[REWRITE_PORT], true);
	assert.equal(w1.messages[2].transfer[0], p1);
	assert.equal(w2.messages[1].transfer[0], p2);
	assert.equal(closedExtra, true);

	w2.onerror(new Error('worker died'));
	assert.equal(w2.terminated, true);
	assert.equal(pool.size, 1);

	pool.terminate();
	assert.equal(w1.terminated, true);
	assert.equal(pool.size, 0);
	assert.deepEqual(pool.held(), []);
});

test('syncFreezes returns false on Chrome/Firefox UA and null without Worker/indexedDB', async () => {
	const { measureSyncFreezesEarly, syncFreezes, takeSyncFreezes } = loadTs(
		'src/controller/syncFreezes.ts',
	);

	const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	const setNav = (nav) =>
		Object.defineProperty(globalThis, 'navigator', {
			value: nav,
			configurable: true,
		});
	try {
		setNav({ userAgent: 'Mozilla/5.0 Chrome/135.0' });
		assert.equal(await syncFreezes(), false);

		setNav({ userAgent: 'Mozilla/5.0 Firefox/135.0' });
		assert.equal(await syncFreezes(), false);

		setNav({ userAgent: 'Mozilla/5.0 Safari/605.1.15' });
		assert.equal(await syncFreezes(), null);

		setNav({ userAgent: 'Mozilla/5.0 Chrome/135.0' });
		measureSyncFreezesEarly();
		assert.equal(await takeSyncFreezes(), false);
		assert.equal(await takeSyncFreezes(), false);
	} finally {
		if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
		else delete globalThis.navigator;
	}
});
