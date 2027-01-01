import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStreamsCrypto() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnStreamsCrypto.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualBroadcastChannelHub partitions by origin/name, isolates clones, tracks counts, and cancels closed deliveries', async () => {
	const {
		VirtualBroadcastChannel,
		VirtualBroadcastChannelHub,
		createBroadcastChannelConstructor,
	} = await loadStreamsCrypto();

	assert.throws(() => new VirtualBroadcastChannel('x'), TypeError);
	assert.throws(
		() => new VirtualBroadcastChannel('x', { origin: 'https://a.test' }),
		TypeError,
	);

	const hub = new VirtualBroadcastChannelHub();
	const OrigA = createBroadcastChannelConstructor('https://a.test', hub);
	const OrigB = createBroadcastChannelConstructor('https://b.test', hub);

	const a1 = new OrigA('news');
	const a2 = new OrigA('news');
	const aOther = new OrigA('sports');
	const b1 = new OrigB('news');

	assert.equal(hub.getChannelCount('https://a.test'), 3);
	assert.equal(hub.getChannelCount('https://a.test', 'news'), 2);
	assert.equal(hub.getChannelCount('https://b.test', 'news'), 1);

	const gotA1 = [];
	const gotA2 = [];
	const gotAOther = [];
	const gotB1 = [];
	a1.onmessage = (ev) => gotA1.push({ data: ev.data, origin: ev.origin });
	a2.onmessage = (ev) => gotA2.push({ data: ev.data, origin: ev.origin });
	aOther.onmessage = (ev) => gotAOther.push(ev.data);
	b1.onmessage = (ev) => gotB1.push(ev.data);

	const msg = { count: 1 };
	a1.postMessage(msg);
	msg.count = 99;
	await Promise.resolve();
	await Promise.resolve();

	assert.deepEqual(gotA1, []);
	assert.deepEqual(gotA2, [{ data: { count: 1 }, origin: 'https://a.test' }]);
	assert.deepEqual(gotAOther, []);
	assert.deepEqual(gotB1, []);

	// Closing a peer before the microtask fires drops delivery.
	a1.postMessage('dropped');
	a2.close();
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(gotA2.length, 1);

	assert.throws(
		() => a2.postMessage('after-close'),
		(err) => err && err.name === 'InvalidStateError',
	);

	a1.close();
	aOther.close();
	b1.close();
	assert.equal(hub.getChannelCount('https://a.test'), 0);
	assert.equal(hub.getChannelCount('https://b.test'), 0);
});

test('VirtualCrypto exposes Symbol.toStringTag and VirtualCryptoKey returns defensive usages copy', async () => {
	const { VirtualCrypto } = await loadStreamsCrypto();

	const crypto = new VirtualCrypto();
	assert.equal(crypto[Symbol.toStringTag], 'Crypto');
	assert.equal(Object.prototype.toString.call(crypto), '[object Crypto]');

	const key = await crypto.subtle.generateKey(
		{ name: 'HMAC', hash: 'SHA-256' },
		true,
		['sign', 'verify'],
	);
	assert.equal(key.type, 'secret');
	assert.equal(key.extractable, true);
	assert.equal(key.algorithm.name, 'HMAC');
	assert.deepEqual(key.usages, ['sign', 'verify']);

	const usages = key.usages;
	assert.equal(Object.isFrozen(usages), true);
	assert.throws(() => usages.push('encrypt'), TypeError);
	assert.deepEqual(key.usages, ['sign', 'verify']);
});
