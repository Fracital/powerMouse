import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { settledSends, acknowledgedSends } = await loadModule(
	'src/transport/socketSends.ts',
);
const { PacketBatch, ownBuffer, wispFeed } = await loadModule(
	'src/transport/packetBatch.ts',
);

describe('src/transport/socketSends', () => {
	test('serializes epoxy socket sends and restores connect_websocket', async () => {
		const order = [];
		let releaseFirst;
		const firstDone = new Promise((resolve) => {
			releaseFirst = resolve;
		});
		const fakeSocket = {
			send: async (data) => {
				if (data === 'first') {
					order.push('start:first');
					await firstDone;
					order.push('end:first');
				} else {
					const label =
						data instanceof ArrayBuffer
							? new TextDecoder().decode(data)
							: String(data);
					order.push(`send:${label}`);
				}
			},
			close: async (code, reason) => {
				order.push(`close:${code}:${reason}`);
			},
		};
		const originalOpen = async () => fakeSocket;
		class FakeEpoxy {
			constructor() {
				this.client = { connect_websocket: originalOpen };
			}
			connect() {
				void this.client.connect_websocket();
				return [() => {}, () => {}];
			}
		}

		const Wrapped = settledSends(FakeEpoxy);
		const inst = new Wrapped();
		const [send, close] = inst.connect(
			'wss://site.example/',
			[],
			{},
			() => {},
			() => {},
			() => {},
			() => {},
		);
		assert.equal(inst.client.connect_websocket, originalOpen);

		const p1 = send('first');
		const p2 = send(new Blob(['blob']));
		close(1000, 'bye');

		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(order, ['start:first']);
		releaseFirst();
		await Promise.all([p1, p2]);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(order, [
			'start:first',
			'end:first',
			'send:blob',
			'close:1000:bye',
		]);
	});

	test('acknowledges sends in strict FIFO order across sync, throwing, and async sends', async () => {
		const acked = [];
		let resolveAsync;
		let count = 0;
		const wrapped = acknowledgedSends(
			(data) => {
				const id = data;
				if (id === 'async') {
					return new Promise((resolve) => {
						resolveAsync = () => resolve(id);
					});
				}
				if (id === 'throw') throw new Error('sync fail');
				if (id === 'reject') return Promise.reject(new Error('async fail'));
				return undefined;
			},
			() => acked.push(++count),
		);

		wrapped('sync0');
		assert.deepEqual(acked, [1]);

		wrapped('async');
		wrapped('sync1');
		wrapped('throw');
		wrapped('reject');
		assert.deepEqual(acked, [1]);

		resolveAsync();
		await new Promise((resolve) => setTimeout(resolve, 15));
		assert.deepEqual(acked, [1, 2, 3, 4, 5]);
	});
});

describe('src/transport/packetBatch', () => {
	test('batches packets up to max, clears dropped packets, and copies subarrays', () => {
		const full = new Uint8Array([1, 2, 3, 4]);
		assert.equal(ownBuffer(full), full.buffer);
		const slice = full.subarray(1, 3);
		assert.notEqual(ownBuffer(slice), full.buffer);
		assert.deepEqual([...new Uint8Array(ownBuffer(slice))], [2, 3]);

		const sent = [];
		const batch = new PacketBatch((items) => sent.push(items), { max: 5 });
		batch.push(new ArrayBuffer(2));
		assert.equal(sent.length, 0);
		batch.push(new ArrayBuffer(3));
		assert.equal(sent.length, 1);
		assert.equal(sent[0].length, 2);

		batch.push(new ArrayBuffer(1));
		batch.clear();
		batch.flush();
		assert.equal(sent.length, 1);
	});

	test('defers CLOSE behind DATA on the same stream until next task or flush', async () => {
		const mk = (type, id) => {
			const buf = new ArrayBuffer(5);
			const view = new Uint8Array(buf);
			view[0] = type;
			view[1] = id & 0xff;
			return buf;
		};
		const delivered = [];
		const feed = wispFeed((packet) => {
			const v = new Uint8Array(packet);
			delivered.push(`${v[0]}:${v[1]}`);
		});

		feed.push(mk(0x02, 7));
		feed.push(mk(0x04, 8));
		feed.push(mk(0x04, 7));
		feed.push(mk(0x02, 9));
		assert.deepEqual(delivered, ['2:7', '4:8']);

		feed.flush();
		assert.deepEqual(delivered, ['2:7', '4:8', '4:7', '2:9']);

		await new Promise((resolve) => setTimeout(resolve, 10));
	});
});
