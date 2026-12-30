import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAudioRtc() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualRTCDataChannel,
				VirtualRTCDataChannelEvent,
				VirtualRTCPeerConnectionIceEvent,
				VirtualRTCIceCandidate,
			} from './src/realm/mdnWebAudioRtc.ts';`,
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

describe('src/realm/mdnWebAudioRtc.ts VirtualRTCDataChannel behavioral', () => {
	test('links peers, delivers string and binary messages, tracks stats, and cascades close', async () => {
		const {
			VirtualRTCDataChannel,
			VirtualRTCDataChannelEvent,
			VirtualRTCPeerConnectionIceEvent,
			VirtualRTCIceCandidate,
		} = await loadAudioRtc();

		const chA = new VirtualRTCDataChannel('chat', {
			protocol: 'v1',
			id: 7,
		});
		const chB = new VirtualRTCDataChannel('chat', { id: 7 });

		assert.equal(chA.readyState, 'connecting');
		assert.equal(chA.ordered, true);
		assert.equal(chA.protocol, 'v1');
		assert.throws(
			() => chA.send('early'),
			(err) => err.name === 'InvalidStateError',
		);

		const lifecycleA = [];
		const lifecycleB = [];
		for (const evName of ['open', 'closing', 'close']) {
			chA.addEventListener(evName, (ev) => lifecycleA.push(ev.type));
			chB.addEventListener(evName, (ev) => lifecycleB.push(ev.type));
		}

		chA._linkPeer(chB);
		chB._linkPeer(chA);
		assert.equal(chA.readyState, 'open');
		assert.equal(chB.readyState, 'open');

		const received = [];
		chB.onmessage = (ev) => received.push(ev.data);

		chA.send('hi');
		const bytes = new Uint8Array([1, 2, 3, 4]);
		chA.send(bytes);
		bytes[0] = 99;
		assert.equal(chA.bufferedAmount, 6);

		await flushMicrotasks();
		await flushMicrotasks();

		assert.equal(chA.bufferedAmount, 0);
		assert.equal(received[0], 'hi');
		assert.deepEqual([...new Uint8Array(received[1])], [1, 2, 3, 4]);

		const stats = chA._getStatsSummary();
		assert.equal(stats.messagesSent, 2);
		assert.equal(stats.bytesSent, 6);
		assert.equal(stats.state, 'open');

		const dcEvent = new VirtualRTCDataChannelEvent('datachannel', {
			channel: chA,
		});
		assert.equal(dcEvent.channel, chA);

		const cand = new VirtualRTCIceCandidate({
			candidate: 'candidate:1 1 udp 100 127.0.0.1 9000 typ host',
			sdpMid: '0',
			sdpMLineIndex: 0,
		});
		const iceEvent = new VirtualRTCPeerConnectionIceEvent('icecandidate', {
			candidate: cand,
		});
		assert.equal(iceEvent.candidate, cand);

		chA.close();
		chA.close(); // idempotent
		assert.equal(chA.readyState, 'closed');
		assert.equal(chB.readyState, 'closed');
		assert.deepEqual(lifecycleA, ['open', 'closing', 'close']);
		assert.deepEqual(lifecycleB, ['open', 'closing', 'close']);
	});
});
