import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w416-beh-'));
	const out = path.join(dir, 'audio.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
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

test('VirtualRTCPeerConnection negotiates offer/answer, delivers data channel messages, and enforces close', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const sig = new mod.VirtualRTCSignalingContext();
		const pcA = new mod.VirtualRTCPeerConnection({ signalingContext: sig });
		const pcB = new mod.VirtualRTCPeerConnection({ signalingContext: sig });

		assert.equal(pcA.signalingState, 'stable');
		assert.equal(pcA.canTrickleIceCandidates, null);

		let remoteChannel = null;
		const received = [];
		pcB.addEventListener('datachannel', (ev) => {
			remoteChannel = ev.channel;
			remoteChannel.addEventListener('message', (msg) => {
				received.push(msg.data);
			});
		});

		const chA = pcA.createDataChannel('chat');
		const offer = await pcA.createOffer();
		await pcA.setLocalDescription(offer);
		assert.equal(pcA.signalingState, 'have-local-offer');

		await pcB.setRemoteDescription(offer);
		assert.equal(pcB.signalingState, 'have-remote-offer');
		assert.equal(pcB.canTrickleIceCandidates, true);

		const answer = await pcB.createAnswer();
		await pcB.setLocalDescription(answer);
		await pcA.setRemoteDescription(answer);
		assert.equal(pcA.signalingState, 'stable');
		assert.equal(pcB.signalingState, 'stable');

		await new Promise((r) => setTimeout(r, 15));
		assert.ok(remoteChannel !== null, 'expected datachannel on peer B');
		chA.send('hello-peer');
		await new Promise((r) => setTimeout(r, 15));
		assert.deepEqual(received, ['hello-peer']);

		pcA.close();
		assert.equal(pcA.signalingState, 'closed');
		assert.equal(pcA.connectionState, 'closed');
		await assert.rejects(
			() => pcA.createOffer(),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => pcA.createDataChannel('after-close'),
			(err) => err.name === 'InvalidStateError',
		);
		pcB.close();
	} finally {
		await cleanup();
	}
});
