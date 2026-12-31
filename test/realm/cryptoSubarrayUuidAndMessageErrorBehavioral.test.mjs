import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w520-beh-'));
	const out = path.join(dir, 'streams-crypto.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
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

test('VirtualCrypto fills subarray byteOffset safely and falls back to v4 randomUUID', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const crypto = new mod.VirtualCrypto();
		const backing = new Uint8Array(16).fill(0xaa);
		const view = new Int32Array(backing.buffer, 4, 2);
		const ret = crypto.getRandomValues(view);
		assert.equal(ret, view);
		// Bytes outside [4, 12) must remain untouched.
		assert.deepEqual(Array.from(backing.slice(0, 4)), [0xaa, 0xaa, 0xaa, 0xaa]);
		assert.deepEqual(
			Array.from(backing.slice(12, 16)),
			[0xaa, 0xaa, 0xaa, 0xaa],
		);

		const uuid = crypto.randomUUID();
		assert.match(
			uuid,
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);

		// Exercise manual RFC 4122 v4 fallback when host randomUUID is absent.
		const origDesc = Object.getOwnPropertyDescriptor(
			globalThis.crypto,
			'randomUUID',
		);
		const protoDesc = Object.getOwnPropertyDescriptor(
			Object.getPrototypeOf(globalThis.crypto),
			'randomUUID',
		);
		try {
			Object.defineProperty(globalThis.crypto, 'randomUUID', {
				value: undefined,
				configurable: true,
			});
			const fb1 = crypto.randomUUID();
			const fb2 = crypto.randomUUID();
			assert.match(
				fb1,
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
			assert.notEqual(fb1, fb2);
		} finally {
			if (origDesc) {
				Object.defineProperty(globalThis.crypto, 'randomUUID', origDesc);
			} else if (protoDesc) {
				delete globalThis.crypto.randomUUID;
			}
		}
	} finally {
		await cleanup();
	}
});

test('VirtualMessagePort and VirtualBroadcastChannel dispatch messageerror and track hub counts', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ch = new mod.VirtualMessageChannel();
		const portSeen = [];
		ch.port2.onmessageerror = (ev) => portSeen.push(['prop', ev.data]);
		ch.port2.addEventListener('messageerror', (ev) =>
			portSeen.push(['listener', ev.data]),
		);
		ch.port2.start();
		ch.port2._receive(
			new mod.VirtualMessageEvent('messageerror', { data: 'bad-port-msg' }),
		);
		await new Promise((r) => setTimeout(r, 5));
		assert.deepEqual(portSeen, [
			['prop', 'bad-port-msg'],
			['listener', 'bad-port-msg'],
		]);

		const hub = new mod.VirtualBroadcastChannelHub();
		const a = new mod.VirtualBroadcastChannel('room-1', {
			origin: 'https://a.example',
			hub,
		});
		const b = new mod.VirtualBroadcastChannel('room-2', {
			origin: 'https://a.example',
			hub,
		});
		assert.equal(hub.getChannelCount('https://a.example'), 2);
		assert.equal(hub.getChannelCount('https://a.example', 'room-1'), 1);
		assert.equal(hub.getChannelCount('https://missing.example'), 0);

		const bcSeen = [];
		a.onmessageerror = (ev) => bcSeen.push(['prop', ev.data]);
		a.addEventListener('messageerror', (ev) =>
			bcSeen.push(['listener', ev.data]),
		);
		a._deliverBroadcast(
			new mod.VirtualMessageEvent('messageerror', { data: 'bad-bc-msg' }),
		);
		assert.deepEqual(bcSeen, [
			['prop', 'bad-bc-msg'],
			['listener', 'bad-bc-msg'],
		]);

		a.close();
		b.close();
		assert.equal(hub.getChannelCount('https://a.example'), 0);
		assert.equal(hub.getChannelCount('https://a.example', 'room-1'), 0);
	} finally {
		await cleanup();
	}
});
