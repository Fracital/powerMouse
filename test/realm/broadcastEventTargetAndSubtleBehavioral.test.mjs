import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w338-beh-'));
	const scOut = path.join(dir, 'sc.mjs');
	const idbOut = path.join(dir, 'idb.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: scOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: idbOut,
			logLevel: 'silent',
		}),
	]);
	const [sc, idb] = await Promise.all([
		import(pathToFileURL(scOut).href),
		import(pathToFileURL(idbOut).href),
	]);
	return {
		sc,
		idb,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualBroadcastChannel hub isolation, cloning, multiple peers, and close semantics', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const { VirtualBroadcastChannelHub, VirtualBroadcastChannel } = sc;
		const hub = new VirtualBroadcastChannelHub();

		assert.throws(() => new VirtualBroadcastChannel('chan', null), TypeError);

		const a = new VirtualBroadcastChannel('room', {
			origin: 'https://a.example',
			hub,
		});
		const b = new VirtualBroadcastChannel('room', {
			origin: 'https://a.example',
			hub,
		});
		const c = new VirtualBroadcastChannel('room', {
			origin: 'https://a.example',
			hub,
		});
		const otherName = new VirtualBroadcastChannel('other', {
			origin: 'https://a.example',
			hub,
		});
		const otherOrigin = new VirtualBroadcastChannel('room', {
			origin: 'https://b.example',
			hub,
		});

		assert.equal(hub.getChannelCount('https://a.example'), 4);
		assert.equal(hub.getChannelCount('https://a.example', 'room'), 3);
		assert.equal(hub.getChannelCount('https://b.example', 'room'), 1);

		const seen = { a: [], b: [], c: [], otherName: [], otherOrigin: [] };
		a.onmessage = (ev) => seen.a.push(ev.data);
		b.onmessage = (ev) => {
			seen.b.push(ev.data);
			// mutate delivered clone to verify c gets an independent copy
			ev.data.nested.value = 999;
		};
		c.onmessage = (ev) => seen.c.push(ev.data);
		otherName.onmessage = (ev) => seen.otherName.push(ev.data);
		otherOrigin.onmessage = (ev) => seen.otherOrigin.push(ev.data);

		const payload = { nested: { value: 1 } };
		a.postMessage(payload);
		payload.nested.value = 2;

		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.equal(seen.a.length, 0);
		assert.equal(seen.otherName.length, 0);
		assert.equal(seen.otherOrigin.length, 0);
		assert.equal(seen.b.length, 1);
		assert.equal(seen.c.length, 1);
		assert.equal(seen.c[0].nested.value, 1);

		// close before microtask delivery suppresses receipt
		a.postMessage({ nested: { value: 3 } });
		c.close();
		c.close(); // idempotent
		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.equal(seen.b.length, 2);
		assert.equal(seen.c.length, 1);
		assert.equal(hub.getChannelCount('https://a.example', 'room'), 2);

		assert.throws(
			() => c.postMessage('after-close'),
			(err) => err.name === 'InvalidStateError',
		);

		a.close();
		b.close();
		otherName.close();
		otherOrigin.close();
		assert.equal(hub.getChannelCount('https://a.example'), 0);
	} finally {
		await cleanup();
	}
});

test('VirtualEventTarget dedup, once, handleEvent, preventDefault, and re-entrant removal', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const { VirtualEventTarget, VirtualEvent } = idb;
		const target = new VirtualEventTarget();
		const log = [];

		const onEvt = function (ev) {
			log.push(['prop', ev.type, this === target]);
		};
		target.ontest = onEvt;

		const dup = () => log.push('dup');
		target.addEventListener('test', dup);
		target.addEventListener('test', dup);

		target.addEventListener('test', () => log.push('once'), { once: true });
		target.addEventListener('test', {
			handleEvent: () => log.push('obj'),
		});

		const removable = () => log.push('should-not-run');
		target.addEventListener('test', () => {
			log.push('remover');
			target.removeEventListener('test', removable);
		});
		target.addEventListener('test', removable);

		const notCancelled = target.dispatchEvent(
			new VirtualEvent('test', { cancelable: true }),
		);
		assert.equal(notCancelled, true);
		assert.deepEqual(log, [
			['prop', 'test', true],
			'dup',
			'once',
			'obj',
			'remover',
		]);

		log.length = 0;
		target.addEventListener('test', (ev) => ev.preventDefault());
		const cancelled = target.dispatchEvent(
			new VirtualEvent('test', { cancelable: true }),
		);
		assert.equal(cancelled, false);
		assert.equal(log.includes('once'), false);
	} finally {
		await cleanup();
	}
});

test('VirtualSubtleCrypto AES-CBC round-trip, HKDF deriveBits, and error paths', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const subtle = new sc.VirtualSubtleCrypto();
		const key = await subtle.generateKey(
			{ name: 'AES-CBC', length: 256 },
			false,
			['encrypt', 'decrypt'],
		);
		const iv = new Uint8Array(16);
		iv.fill(7);
		const plain = new TextEncoder().encode('hello-cbc-realm');

		const cipher = await subtle.encrypt({ name: 'AES-CBC', iv }, key, plain);
		const decrypted = await subtle.decrypt(
			{ name: 'AES-CBC', iv },
			key,
			cipher,
		);
		assert.equal(new TextDecoder().decode(decrypted), 'hello-cbc-realm');

		// non-extractable exportKey rejects
		await assert.rejects(() => subtle.exportKey('raw', key));

		// invalid IV length rejects
		await assert.rejects(() =>
			subtle.encrypt({ name: 'AES-CBC', iv: new Uint8Array(8) }, key, plain),
		);

		// corrupted ciphertext rejects
		const badCipher = new Uint8Array(cipher);
		badCipher[badCipher.length - 1] ^= 0xff;
		await assert.rejects(() =>
			subtle.decrypt({ name: 'AES-CBC', iv }, key, badCipher),
		);

		// forged non-VirtualCryptoKey rejects
		await assert.rejects(() =>
			subtle.encrypt({ name: 'AES-CBC', iv }, {}, plain),
		);

		// HKDF deriveBits
		const baseKey = await subtle.importKey(
			'raw',
			new TextEncoder().encode('ikm-material'),
			'HKDF',
			false,
			['deriveBits'],
		);
		const derived = await subtle.deriveBits(
			{
				name: 'HKDF',
				hash: 'SHA-256',
				salt: new Uint8Array([1, 2, 3]),
				info: new Uint8Array([4, 5]),
			},
			baseKey,
			256,
		);
		assert.equal(derived.byteLength, 32);

		// non-multiple-of-8 or missing hash rejects
		await assert.rejects(() =>
			subtle.deriveBits(
				{
					name: 'HKDF',
					hash: 'NO-SUCH-HASH',
					salt: new Uint8Array(0),
					info: new Uint8Array(0),
				},
				baseKey,
				256,
			),
		);
	} finally {
		await cleanup();
	}
});
