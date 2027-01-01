import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebAudioRtc() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('createDataChannel throws TypeError when both maxRetransmits and maxPacketLifeTime are set', async () => {
	const { VirtualRTCPeerConnection } = await loadWebAudioRtc();
	const pc = new VirtualRTCPeerConnection();
	assert.throws(
		() =>
			pc.createDataChannel('bad', {
				maxRetransmits: 1,
				maxPacketLifeTime: 100,
			}),
		{ name: 'TypeError' },
	);
	assert.doesNotThrow(() =>
		pc.createDataChannel('ok-retransmits', {
			maxRetransmits: 1,
			maxPacketLifeTime: null,
		}),
	);
	assert.doesNotThrow(() =>
		pc.createDataChannel('ok-lifetime', { maxPacketLifeTime: 100 }),
	);
	pc.close();
});

test('setLocalDescription rejects answer in stable state with InvalidStateError', async () => {
	const { VirtualRTCPeerConnection } = await loadWebAudioRtc();
	const pc = new VirtualRTCPeerConnection();
	await assert.rejects(
		pc.setLocalDescription({ type: 'answer', sdp: 'v=0\r\n' }),
		(err) => err?.name === 'InvalidStateError',
	);
	const offer = await pc.createOffer();
	await pc.setRemoteDescription(offer);
	const answer = await pc.createAnswer();
	await pc.setLocalDescription(answer);
	assert.equal(pc.signalingState, 'stable');
	pc.close();
});
