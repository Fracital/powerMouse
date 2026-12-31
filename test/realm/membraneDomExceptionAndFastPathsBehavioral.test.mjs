import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w517-beh-'));
	const out = path.join(dir, 'membrane.mjs');
	await build({
		entryPoints: ['src/realm/membrane.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('CallableMembrane preserves DOMException metadata across host/realm and falls back when ctor throws or is absent', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const hostAdapter = mod.createHostMembraneAdapter('host');

		class RealmTypeError extends Error {}
		class RealmDOMException extends Error {
			constructor(message, name) {
				super(message);
				this.name = name;
				this.code = 0;
			}
		}

		const events = [];
		const realmAdapter = {
			id: 'realm-1',
			TypeErrorCtor: RealmTypeError,
			DOMExceptionCtor: RealmDOMException,
			createWrappedFunction(invoke, name, length) {
				const fn = (...args) => invoke(args);
				Object.defineProperty(fn, 'name', { value: name, configurable: true });
				Object.defineProperty(fn, 'length', {
					value: length,
					configurable: true,
				});
				return fn;
			},
		};

		const membrane = new mod.CallableMembrane(hostAdapter, realmAdapter, (e) =>
			events.push(e),
		);

		// SecurityError-shaped object becomes host DOMException.
		const hostSec = membrane.toHostError({
			name: 'SecurityError',
			message: 'blocked origin',
		});
		assert.ok(hostSec instanceof DOMException);
		assert.equal(hostSec.name, 'SecurityError');
		assert.equal(hostSec.message, 'blocked origin');

		// DOM-shaped object with numeric code patches code on RealmDOMException.
		const realmDom = membrane.toRealmError({
			name: 'QuotaExceededError',
			message: 'disk full',
			code: 22,
		});
		assert.ok(realmDom instanceof RealmDOMException);
		assert.equal(realmDom.name, 'QuotaExceededError');
		assert.equal(realmDom.message, 'disk full');
		assert.equal(realmDom.code, 22);
		assert.equal(events.length, 2);
		assert.equal(events[0].direction, 'realm-to-host');
		assert.equal(events[1].direction, 'host-to-realm');

		// Throwing DOMExceptionCtor falls back to target.TypeErrorCtor with name/code applied.
		const throwingAdapter = {
			...realmAdapter,
			DOMExceptionCtor: function BadDom() {
				throw new Error('ctor boom');
			},
		};
		const membraneFallback = new mod.CallableMembrane(
			hostAdapter,
			throwingAdapter,
			() => {
				throw new Error('debug hook boom');
			},
		);
		const fb = membraneFallback.toRealmError({
			name: 'DataCloneError',
			message: 'cannot clone',
			code: 25,
		});
		assert.ok(fb instanceof RealmTypeError);
		assert.equal(fb.name, 'DataCloneError');
		assert.equal(fb.message, 'cannot clone');
		assert.equal(fb.code, 25);

		// Missing DOMExceptionCtor also falls back cleanly to target.TypeErrorCtor.
		const noDomAdapter = { ...realmAdapter, DOMExceptionCtor: undefined };
		const membraneNoDom = new mod.CallableMembrane(hostAdapter, noDomAdapter);
		const nd = membraneNoDom.toRealmError({
			name: 'SecurityError',
			message: 'no dom',
		});
		assert.ok(nd instanceof RealmTypeError);
		assert.equal(nd.name, 'SecurityError');
		assert.equal(nd.message, 'no dom');
	} finally {
		await cleanup();
	}
});

test('CallableMembrane exercises 0/1/2/3 primitive fast paths, callback wrapping, and exotic function metadata', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const hostAdapter = mod.createHostMembraneAdapter('host');
		const realmAdapter = mod.createHostMembraneAdapter('realm');
		const membrane = new mod.CallableMembrane(hostAdapter, realmAdapter);

		const w0 = membrane.wrapForHost(() => 7);
		const w1 = membrane.wrapForHost((a) => a + 1);
		const w2 = membrane.wrapForHost((a, b) => a + b);
		const w3 = membrane.wrapForHost((a, b, c) => a + b + c);
		const w4 = membrane.wrapForHost((a, b, c, d) => a + b + c + d);

		assert.equal(w0(), 7);
		assert.equal(w1(5), 6);
		assert.equal(w2(3, 4), 7);
		assert.equal(w3(1, 2, 3), 6);
		assert.equal(w4(1, 2, 3, 4), 10);

		// Passing a function callback across the boundary wraps it in the opposite direction.
		const callWithCb = membrane.wrapForHost((cb) => cb(10));
		assert.equal(
			callWithCb((x) => x * 3),
			30,
		);

		// Passing a raw object fails with TypeError.
		assert.throws(() => w1({}), TypeError);

		// Exotic throwing length/name getters do not break wrapForHost.
		function exotic() {
			return 'ok';
		}
		Object.defineProperty(exotic, 'length', {
			get() {
				throw new Error('length boom');
			},
		});
		Object.defineProperty(exotic, 'name', {
			get() {
				throw new Error('name boom');
			},
		});
		const wExotic = membrane.wrapForHost(exotic);
		assert.equal(wExotic(), 'ok');
		assert.equal(wExotic.name, 'wrapped ');
		assert.equal(wExotic.length, 0);
	} finally {
		await cleanup();
	}
});
