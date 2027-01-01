import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-heldclicks-fetchlater-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const ownStub = join(dir, 'ownCollections.mjs');
		const proxyStub = join(dir, 'proxy.mjs');
		const fetchStub = join(dir, 'fetch.mjs');
		const errorsStub = join(dir, 'errors.mjs');
		writeFileSync(
			ownStub,
			`export const LazyWeakMap = WeakMap;\nexport const LazyWeakSet = WeakSet;\n`,
		);
		writeFileSync(
			proxyStub,
			`
export default class ProxyModule {}
export function catchRequiredArguments(len, req, owner, fn, global) {
	if (len < req) throw new global.TypeError(\`Failed to execute '\${fn}' on '\${owner}': \${req} argument required\`);
}
`,
		);
		writeFileSync(
			fetchStub,
			`export function isRequest(v) { return v instanceof Request; }\n`,
		);
		writeFileSync(errorsStub, `export function withStack(e) { return e; }\n`);
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export { heldClicks } from ${JSON.stringify(join(rootDir, 'src/inject/dom/heldClicks.ts'))};
export { fetchLater } from ${JSON.stringify(join(rootDir, 'src/inject/dom/fetchLater.ts'))};
`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /ownCollections$/ }, () => ({
							path: ownStub,
						}));
						build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
							path: proxyStub,
						}));
						build.onResolve({ filter: /modules\/Fetch$/ }, () => ({
							path: fetchStub,
						}));
						build.onResolve({ filter: /nativeErrors$/ }, () => ({
							path: errorsStub,
						}));
					},
				},
			],
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('heldClicks caches per client, hides native defaultPrevented, and runs deferred action unless page cancels', async () => {
	const { heldClicks } = await loadModules();

	const timers = [];
	class FakeEvent {
		#defaultPrevented = false;
		constructor(cancelable = true) {
			this.cancelable = cancelable;
		}
		preventDefault() {
			if (this.cancelable) this.#defaultPrevented = true;
		}
		get defaultPrevented() {
			return this.#defaultPrevented;
		}
		get returnValue() {
			return !this.#defaultPrevented;
		}
		set returnValue(v) {
			if (!v && this.cancelable) this.#defaultPrevented = true;
		}
	}

	const global = {
		Event: FakeEvent,
		setTimeout(fn) {
			timers.push(fn);
			return timers.length;
		},
	};
	const proxyModule = {
		wrapFunction(target, wrapper) {
			return function (...args) {
				return wrapper(target, this, args);
			};
		},
	};
	const client = {
		global,
		getModule: () => proxyModule,
	};

	const hc = heldClicks(client);
	assert.equal(heldClicks(client), hc);

	// uncancelled held click runs deferred callback
	let ran1 = 0;
	const ev1 = new FakeEvent(true);
	hc.hold(ev1, () => ran1++);
	assert.equal(hc.held(ev1), true);
	assert.equal(ev1.defaultPrevented, false);
	assert.equal(ev1.returnValue, true);
	timers.shift()();
	assert.equal(ran1, 1);

	// page-cancelled click via preventDefault suppresses deferred callback
	let ran2 = 0;
	const ev2 = new FakeEvent(true);
	hc.hold(ev2, () => ran2++);
	ev2.preventDefault();
	assert.equal(ev2.defaultPrevented, true);
	assert.equal(ev2.returnValue, false);
	timers.shift()();
	assert.equal(ran2, 0);

	// page-cancelled click via returnValue = false suppresses deferred callback
	let ran3 = 0;
	const ev3 = new FakeEvent(true);
	hc.hold(ev3, () => ran3++);
	ev3.returnValue = false;
	assert.equal(ev3.defaultPrevented, true);
	timers.shift()();
	assert.equal(ran3, 0);
});

test('fetchLater validates args/init, sends keepalive once on timer or pagehide, and honors abort', async () => {
	const { fetchLater } = await loadModules();

	const states = new WeakMap();
	const listeners = new Map();
	const timers = [];
	const fetches = [];
	const realm = {
		client: { baseHref: 'https://app.example/page' },
		global: globalThis,
		states,
		resultPrototype: {},
		fetch: async (url, init) => {
			fetches.push({ url, init });
		},
		setTimeout(fn, ms) {
			timers.push({ fn, ms });
			return timers.length;
		},
		add(type, fn) {
			listeners.set(type, fn);
		},
		remove(type, fn) {
			if (listeners.get(type) === fn) listeners.delete(type);
		},
		requestURL: Object.getOwnPropertyDescriptor(Request.prototype, 'url').get,
	};

	const native = () => 'native-fallback';
	assert.throws(() => fetchLater(realm, native, globalThis, []), TypeError);
	assert.throws(
		() => fetchLater(realm, native, globalThis, ['/a', { activateAfter: -1 }]),
		RangeError,
	);
	assert.throws(
		() =>
			fetchLater(realm, native, globalThis, [
				'/a',
				{ activateAfter: Number.NaN },
			]),
		RangeError,
	);
	const aborted = new AbortController();
	aborted.abort();
	assert.throws(
		() =>
			fetchLater(realm, native, globalThis, ['/a', { signal: aborted.signal }]),
		(e) => e.name === 'AbortError',
	);
	assert.throws(
		() =>
			fetchLater(realm, native, globalThis, [
				'/a',
				{ method: 'POST', body: new ReadableStream() },
			]),
		TypeError,
	);
	assert.throws(
		() => fetchLater(realm, native, globalThis, ['/a', { body: 'x' }]),
		TypeError,
	);

	// timer fires keepalive once and removes pagehide listener
	const r1 = fetchLater(realm, native, globalThis, [
		'/beacon',
		{ method: 'POST', body: 'hi', activateAfter: 50 },
	]);
	assert.equal(states.get(r1).activated, false);
	assert.equal(timers[0].ms, 50);
	timers.shift().fn();
	assert.equal(states.get(r1).activated, true);
	assert.equal(listeners.has('pagehide'), false);
	assert.equal(fetches.length, 1);
	assert.equal(fetches[0].url, 'https://app.example/beacon');
	assert.equal(fetches[0].init.keepalive, true);

	// abort before timer suppresses send
	const ac = new AbortController();
	const r2 = fetchLater(realm, native, globalThis, [
		'/never',
		{ signal: ac.signal, activateAfter: 10 },
	]);
	ac.abort();
	timers.shift().fn();
	assert.equal(states.get(r2).activated, false);
	assert.equal(fetches.length, 1);
});
