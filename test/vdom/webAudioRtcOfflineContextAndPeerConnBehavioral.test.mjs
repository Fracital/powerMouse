import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadWebAudioRtc() {
	const entry = path.resolve('src/realm/mdnWebAudioRtc.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualOfflineAudioContext, VirtualRTCPeerConnection, VirtualRTCSignalingContext } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebAudioRtc.ts OfflineAudioContext, AudioNode, and RTCPeerConnection', () => {
	it('VirtualOfflineAudioContext validates options, renders once, and guards closed state', async () => {
		const { VirtualOfflineAudioContext } = await loadWebAudioRtc();

		assert.throws(
			() => new VirtualOfflineAudioContext(33, 128, 48000),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() => new VirtualOfflineAudioContext(1, 0, 48000),
			(err) => err.name === 'NotSupportedError',
		);

		const ctx = new VirtualOfflineAudioContext({
			numberOfChannels: 2,
			length: 256,
			sampleRate: 48000,
		});
		await assert.rejects(
			() => ctx.suspend(-1),
			(err) => err.name === 'InvalidStateError',
		);

		let completedBuffer = null;
		ctx.addEventListener('complete', (ev) => {
			completedBuffer = ev.renderedBuffer;
		});
		const rendered = await ctx.startRendering();
		assert.equal(rendered.numberOfChannels, 2);
		assert.equal(rendered.length, 256);
		assert.equal(rendered.sampleRate, 48000);
		assert.equal(completedBuffer, rendered);
		assert.equal(ctx.state, 'closed');
		assert.equal(ctx.currentTime, 256 / 48000);

		await assert.rejects(
			() => ctx.startRendering(),
			(err) => err.name === 'InvalidStateError',
		);
		await assert.rejects(
			() => ctx.resume(),
			(err) => err.name === 'InvalidStateError',
		);
	});

	it('VirtualAudioNode validates channel settings and connect guards', async () => {
		const { VirtualOfflineAudioContext } = await loadWebAudioRtc();
		const ctx1 = new VirtualOfflineAudioContext(1, 128, 44100);
		const ctx2 = new VirtualOfflineAudioContext(1, 128, 44100);
		const gain1 = ctx1.createGain();
		const gain2 = ctx2.createGain();

		assert.throws(
			() => {
				gain1.channelCount = 0;
			},
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(() => {
			gain1.channelCountMode = 'invalid';
		}, TypeError);
		assert.throws(() => {
			gain1.channelInterpretation = 'invalid';
		}, TypeError);

		assert.throws(
			() => gain1.connect(gain2),
			(err) => err.name === 'InvalidAccessError',
		);
		assert.throws(
			() => gain1.connect(ctx1.destination, 2, 0),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => gain1.connect(ctx1.destination, 0, 5),
			(err) => err.name === 'IndexSizeError',
		);
		assert.equal(gain1.connect(ctx1.destination), ctx1.destination);
	});

	it('VirtualRTCPeerConnection handles offer/answer state transitions and close guards', async () => {
		const { VirtualRTCPeerConnection, VirtualRTCSignalingContext } =
			await loadWebAudioRtc();
		const signaling = new VirtualRTCSignalingContext();
		const caller = new VirtualRTCPeerConnection({
			signalingContext: signaling,
		});
		const callee = new VirtualRTCPeerConnection({
			signalingContext: signaling,
		});

		assert.equal(caller.signalingState, 'stable');
		assert.equal(caller.canTrickleIceCandidates, null);
		await assert.rejects(
			() => caller.createAnswer(),
			(err) => err.name === 'InvalidStateError',
		);

		const offer = await caller.createOffer();
		await caller.setLocalDescription(offer);
		assert.equal(caller.signalingState, 'have-local-offer');
		assert.equal(caller.pendingLocalDescription?.type, 'offer');

		await callee.setRemoteDescription(offer);
		assert.equal(callee.signalingState, 'have-remote-offer');
		assert.equal(callee.canTrickleIceCandidates, true);

		const answer = await callee.createAnswer();
		await callee.setLocalDescription(answer);
		assert.equal(callee.signalingState, 'stable');

		await caller.setRemoteDescription(answer);
		assert.equal(caller.signalingState, 'stable');
		assert.equal(caller.currentLocalDescription?.type, 'offer');
		assert.equal(caller.currentRemoteDescription?.type, 'answer');

		caller.close();
		callee.close();
		assert.equal(caller.signalingState, 'closed');
		assert.equal(caller.connectionState, 'closed');
		assert.throws(
			() => caller.setConfiguration({}),
			(err) => err.name === 'InvalidStateError',
		);
		await assert.rejects(
			() => caller.createOffer(),
			(err) => err.name === 'InvalidStateError',
		);
	});
});
