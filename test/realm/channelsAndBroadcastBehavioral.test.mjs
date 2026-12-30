import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadStreamsCrypto() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualMessageChannel,
				VirtualMessagePort,
				VirtualBroadcastChannelHub,
				VirtualBroadcastChannel,
				createBroadcastChannelConstructor,
				VirtualMessageEvent,
			} from './src/realm/mdnStreamsCrypto.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

const flushMicrotasks = () => new Promise((resolve) => queueMicrotask(resolve));

describe('src/realm/mdnStreamsCrypto.ts channels behavioral', () => {
	test('VirtualMessageChannel queues before start, clones payloads, forwards ports, and stops on close', async () => {
		const { VirtualMessageChannel } = await loadStreamsCrypto();
		const ch = new VirtualMessageChannel();
		const transfer = new VirtualMessageChannel();

		const payload = { count: 1, nested: { ok: true } };
		ch.port1.postMessage(payload, [transfer.port1]);
		payload.count = 99;
		payload.nested.ok = false;

		const received = [];
		const listenerEvents = [];
		ch.port2.addEventListener('message', (ev) => {
			listenerEvents.push(ev.data.count);
		});
		// Assigning onmessage implicitly starts port2 and flushes queued events.
		ch.port2.onmessage = (ev) => {
			received.push({ data: ev.data, portsLen: ev.ports.length });
		};

		await flushMicrotasks();
		await flushMicrotasks();

		assert.deepEqual(received, [
			{ data: { count: 1, nested: { ok: true } }, portsLen: 1 },
		]);
		assert.deepEqual(listenerEvents, [1]);

		const onceEvents = [];
		const handler = (ev) => onceEvents.push(ev.data);
		ch.port2.addEventListener('message', handler);
		ch.port1.postMessage('first');
		await flushMicrotasks();
		ch.port2.removeEventListener('message', handler);
		ch.port1.postMessage('second');
		await flushMicrotasks();
		assert.deepEqual(onceEvents, ['first']);

		ch.port1.close();
		ch.port2.postMessage('after-close');
		await flushMicrotasks();
		assert.equal(received.length, 3);
	});

	test('VirtualBroadcastChannel partitions by origin and name, tracks counts, and throws on closed post', async () => {
		const {
			VirtualBroadcastChannelHub,
			VirtualBroadcastChannel,
			createBroadcastChannelConstructor,
		} = await loadStreamsCrypto();

		assert.throws(
			() => new VirtualBroadcastChannel('x', {}),
			/requires \{ origin, hub \}/,
		);

		const hub = new VirtualBroadcastChannelHub();
		const OriginA = createBroadcastChannelConstructor('https://a.example', hub);
		const OriginB = createBroadcastChannelConstructor('https://b.example', hub);

		const a1 = new OriginA('updates');
		const a2 = new OriginA('updates');
		const aOther = new OriginA('other');
		const b1 = new OriginB('updates');

		assert.equal(hub.getChannelCount('https://a.example'), 3);
		assert.equal(hub.getChannelCount('https://a.example', 'updates'), 2);
		assert.equal(hub.getChannelCount('https://b.example', 'updates'), 1);

		const got = { a1: [], a2: [], aOther: [], b1: [] };
		a1.onmessage = (ev) => got.a1.push({ data: ev.data, origin: ev.origin });
		a2.onmessage = (ev) => got.a2.push({ data: ev.data, origin: ev.origin });
		aOther.onmessage = (ev) => got.aOther.push(ev.data);
		b1.onmessage = (ev) => got.b1.push(ev.data);

		const msg = { v: 42 };
		a1.postMessage(msg);
		msg.v = 0;

		await flushMicrotasks();
		await flushMicrotasks();

		assert.deepEqual(got.a1, []);
		assert.deepEqual(got.a2, [
			{ data: { v: 42 }, origin: 'https://a.example' },
		]);
		assert.deepEqual(got.aOther, []);
		assert.deepEqual(got.b1, []);

		a2.close();
		assert.equal(hub.getChannelCount('https://a.example', 'updates'), 1);
		assert.throws(
			() => a2.postMessage('nope'),
			(err) => err.name === 'InvalidStateError',
		);

		a1.close();
		aOther.close();
		b1.close();
		assert.equal(hub.getChannelCount('https://a.example'), 0);
		assert.equal(hub.getChannelCount('https://b.example'), 0);
	});
});
