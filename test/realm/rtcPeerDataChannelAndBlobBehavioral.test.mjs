import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadAudioRtc() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w342-beh-'));
	const out = path.join(dir, 'war.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const war = await import(pathToFileURL(out).href);
	return {
		war,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualRTCPeerConnection offer/answer signaling and VirtualRTCDataChannel messaging', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const ctx = new war.VirtualRTCSignalingContext();
		const pc1 = new war.VirtualRTCPeerConnection({ signalingContext: ctx });
		const pc2 = new war.VirtualRTCPeerConnection({ signalingContext: ctx });

		const dc1 = pc1.createDataChannel('chat', {
			ordered: true,
			protocol: 'v1',
			maxRetransmits: 3,
		});
		assert.equal(dc1.label, 'chat');
		assert.equal(dc1.protocol, 'v1');
		assert.equal(dc1.maxRetransmits, 3);
		assert.equal(dc1.readyState, 'connecting');
		assert.throws(
			() => dc1.send('too-early'),
			(err) => err.name === 'InvalidStateError',
		);

		let dc2 = null;
		const receivedOn2 = [];
		const receivedOn1 = [];
		const dc2Ready = new Promise((resolve) => {
			pc2.ondatachannel = (ev) => {
				dc2 = ev.channel;
				dc2.onmessage = (m) => receivedOn2.push(m.data);
				if (dc2.readyState === 'open') {
					resolve();
				} else {
					dc2.addEventListener('open', () => resolve());
				}
			};
		});
		const dc1Ready = new Promise((resolve) => {
			dc1.addEventListener('open', () => resolve());
			dc1.onmessage = (m) => receivedOn1.push(m.data);
		});

		const offer = await pc1.createOffer();
		assert.equal(offer.type, 'offer');
		await pc1.setLocalDescription(offer);
		assert.equal(pc1.signalingState, 'have-local-offer');

		await pc2.setRemoteDescription(offer);
		assert.equal(pc2.signalingState, 'have-remote-offer');

		const answer = await pc2.createAnswer();
		assert.equal(answer.type, 'answer');
		await pc2.setLocalDescription(answer);
		assert.equal(pc2.signalingState, 'stable');

		await pc1.setRemoteDescription(answer);
		assert.equal(pc1.signalingState, 'stable');

		await Promise.all([dc1Ready, dc2Ready]);
		assert.equal(dc1.readyState, 'open');
		assert.equal(dc2.readyState, 'open');

		dc1.send('hello-peer');
		dc1.send(new Uint8Array([1, 2, 3, 4]));
		dc2.send('reply-peer');

		await new Promise((r) => setTimeout(r, 20));
		assert.equal(receivedOn2.length, 2);
		assert.equal(receivedOn2[0], 'hello-peer');
		assert.deepEqual(Array.from(new Uint8Array(receivedOn2[1])), [1, 2, 3, 4]);
		assert.deepEqual(receivedOn1, ['reply-peer']);

		dc1.close();
		assert.equal(dc1.readyState, 'closed');
		pc1.close();
		pc2.close();
		assert.equal(pc1.connectionState, 'closed');
		assert.equal(pc2.connectionState, 'closed');
	} finally {
		await cleanup();
	}
});

test('VirtualMediaBlob slicing/reading and VirtualBlobEvent guards', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const blob = new war.VirtualMediaBlob(
			['hello ', new Uint8Array([87, 69])],
			'text/plain',
		);
		assert.equal(blob.size, 8);
		assert.equal(blob.type, 'text/plain');
		assert.equal(await blob.text(), 'hello WE');

		const sub = blob.slice(2, 7, 'application/octet-stream');
		assert.equal(sub.size, 5);
		assert.equal(sub.type, 'application/octet-stream');
		assert.equal(await sub.text(), 'llo W');

		const ab = await sub.arrayBuffer();
		assert.equal(ab.byteLength, 5);

		const ev = new war.VirtualBlobEvent('dataavailable', {
			data: sub,
			timecode: 42,
		});
		assert.equal(ev.data, sub);
		assert.equal(ev.timecode, 42);

		assert.throws(
			() => new war.VirtualBlobEvent('dataavailable', null),
			TypeError,
		);
	} finally {
		await cleanup();
	}
});
