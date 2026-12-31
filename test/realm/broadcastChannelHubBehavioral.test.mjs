import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w456-beh-'));
	const out = path.join(dir, 'sc.mjs');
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

test('createBroadcastChannelConstructor isolates origins, clones messages, and enforces closed state', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const hub = new mod.VirtualBroadcastChannelHub();
		const A = mod.createBroadcastChannelConstructor('https://a.example', hub);
		const B = mod.createBroadcastChannelConstructor('https://b.example', hub);

		assert.throws(() => new mod.VirtualBroadcastChannel('x', null), TypeError);
		assert.throws(
			() => new mod.VirtualBroadcastChannel('x', { origin: 123, hub }),
			TypeError,
		);

		const a1 = new A('updates');
		const a2 = new A('updates');
		const aOther = new A('other');
		const b1 = new B('updates');

		assert.equal(hub.getChannelCount('https://a.example'), 3);
		assert.equal(hub.getChannelCount('https://a.example', 'updates'), 2);
		assert.equal(hub.getChannelCount('https://b.example', 'updates'), 1);
		assert.equal(hub.getChannelCount('https://missing.example'), 0);

		const receivedA1 = [];
		const receivedA2 = [];
		const receivedOther = [];
		const receivedB1 = [];
		a1.onmessage = (ev) => receivedA1.push(ev.data);
		a2.addEventListener('message', (ev) =>
			receivedA2.push({ data: ev.data, origin: ev.origin }),
		);
		aOther.onmessage = (ev) => receivedOther.push(ev.data);
		b1.onmessage = (ev) => receivedB1.push(ev.data);

		const payload = { nested: { n: 1 } };
		a1.postMessage(payload);
		payload.nested.n = 999;

		await Promise.resolve();
		assert.deepEqual(receivedA1, []);
		assert.deepEqual(receivedOther, []);
		assert.deepEqual(receivedB1, []);
		assert.deepEqual(receivedA2, [
			{ data: { nested: { n: 1 } }, origin: 'https://a.example' },
		]);

		let errorSeen = false;
		a2.onmessageerror = () => {
			errorSeen = true;
		};
		a2._deliverBroadcast(
			new mod.VirtualMessageEvent('messageerror', { data: null }),
		);
		assert.equal(errorSeen, true);

		a1.close();
		a1.close();
		assert.equal(hub.getChannelCount('https://a.example', 'updates'), 1);
		assert.throws(
			() => a1.postMessage('after-close'),
			(err) => err && err.name === 'InvalidStateError',
		);

		a2.close();
		assert.equal(hub.getChannelCount('https://a.example', 'updates'), 0);
	} finally {
		await cleanup();
	}
});
