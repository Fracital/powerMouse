import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint, plugins = []) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const proxyStubPlugin = {
	name: 'proxy-stub',
	setup(build) {
		build.onResolve({ filter: /^\.\.\/modules\/Proxy$/ }, () => ({
			path: 'stub:proxy',
			namespace: 'stub',
		}));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
			contents: 'export default class ProxyModule {}',
			loader: 'js',
		}));
	},
};

const { relayBeacon } = await loadModule('src/inject/dom/beaconRelay.ts');
const { heldClicks } = await loadModule('src/inject/dom/heldClicks.ts', [
	proxyStubPlugin,
]);

const tagOf = (v) => Object.prototype.toString.call(v).slice(8, -1);

describe('src/inject/dom/beaconRelay and heldClicks behavioral', () => {
	test('relayBeacon handles payload modes, quota, keepalive, and settlement', async () => {
		const own = { bytes: 0 };
		const relayed = new WeakMap();
		const via = {};
		const calls = [];
		const resolvers = [];
		const mockFetch = (url, init) =>
			new Promise((resolve, reject) => {
				calls.push({ url, init });
				resolvers.push({ resolve, reject });
			});

		// Refuses ReadableStream and SharedArrayBuffer (returns null without fetching).
		assert.equal(
			relayBeacon({
				own,
				relayed,
				via,
				url: '/b',
				data: new ReadableStream(),
				tagOf,
				fetch: mockFetch,
			}),
			null,
		);
		assert.equal(
			relayBeacon({
				own,
				relayed,
				via,
				url: '/b',
				data: new SharedArrayBuffer(8),
				tagOf,
				fetch: mockFetch,
			}),
			null,
		);
		assert.equal(calls.length, 0);

		// Null / undefined payload sends no-cors POST with zero quota bytes.
		assert.equal(
			relayBeacon({
				own,
				relayed,
				via,
				url: '/empty',
				data: null,
				tagOf,
				fetch: mockFetch,
			}),
			true,
		);
		assert.equal(calls[0].init.mode, 'no-cors');
		assert.equal(calls[0].init.keepalive, true);
		assert.equal(own.bytes, 0);

		// Non-safelisted Blob switches to cors mode.
		const jsonBlob = new Blob(['{}'], { type: 'application/json' });
		assert.equal(
			relayBeacon({
				own,
				relayed,
				via,
				url: '/json',
				data: jsonBlob,
				tagOf,
				fetch: mockFetch,
			}),
			true,
		);
		assert.equal(calls[1].init.mode, 'cors');
		assert.equal(own.bytes, 2);
		assert.equal(relayed.get(via), 2);

		// Over document quota returns false without issuing fetch.
		assert.equal(
			relayBeacon({
				own,
				relayed,
				via,
				url: '/too-big',
				data: new Uint8Array(65536),
				tagOf,
				fetch: mockFetch,
			}),
			false,
		);
		assert.equal(calls.length, 2);

		// FormData with CRLF / quotes / Unicode counts multipart bytes and releases on settle.
		const fd = new FormData();
		fd.append('k"1', 'a\nb\r\nc');
		assert.equal(
			relayBeacon({
				own,
				relayed,
				via,
				url: '/fd',
				data: fd,
				tagOf,
				fetch: mockFetch,
			}),
			true,
		);
		assert.equal(calls[2].init.mode, 'no-cors');
		assert.ok(own.bytes > 2);

		// Rejecting the fetch still releases quota cleanly.
		resolvers[1].resolve(new Response(null));
		resolvers[2].reject(new Error('net'));
		resolvers[0].resolve(new Response(null));
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(own.bytes, 0);
		assert.equal(relayed.get(via), 0);

		// When ancestor relayed quota is already full, keepalive drops to false.
		relayed.set(via, 65536);
		assert.equal(
			relayBeacon({
				own,
				relayed,
				via,
				url: '/no-keepalive',
				data: 'hi',
				tagOf,
				fetch: mockFetch,
			}),
			true,
		);
		assert.equal(calls[3].init.keepalive, false);
		assert.equal(relayed.get(via), 65536);
		resolvers[3].resolve(new Response(null));
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(own.bytes, 0);
	});

	test('heldClicks cancels native default while preserving page defaultPrevented and returnValue', () => {
		const scheduled = [];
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

		const client = {
			global: {
				Event: FakeEvent,
				setTimeout: (fn) => {
					scheduled.push(fn);
					return scheduled.length;
				},
			},
			getModule: () => ({
				wrapFunction: (orig, handler) =>
					function (...args) {
						return handler(orig, this, args);
					},
			}),
		};

		const hc = heldClicks(client);
		assert.equal(heldClicks(client), hc);

		// Uncancelled held click runs deferred callback.
		const ev1 = new FakeEvent(true);
		let ran1 = 0;
		hc.hold(ev1, () => {
			ran1++;
		});
		assert.equal(hc.held(ev1), true);
		assert.equal(ev1.defaultPrevented, false);
		assert.equal(ev1.returnValue, true);
		scheduled.shift()();
		assert.equal(ran1, 1);

		// Page calling preventDefault suppresses callback.
		const ev2 = new FakeEvent(true);
		let ran2 = 0;
		hc.hold(ev2, () => {
			ran2++;
		});
		ev2.preventDefault();
		assert.equal(ev2.defaultPrevented, true);
		assert.equal(ev2.returnValue, false);
		scheduled.shift()();
		assert.equal(ran2, 0);

		// Page setting returnValue = false suppresses callback.
		const ev3 = new FakeEvent(true);
		let ran3 = 0;
		hc.hold(ev3, () => {
			ran3++;
		});
		ev3.returnValue = false;
		assert.equal(ev3.defaultPrevented, true);
		assert.equal(ev3.returnValue, false);
		scheduled.shift()();
		assert.equal(ran3, 0);
	});
});
