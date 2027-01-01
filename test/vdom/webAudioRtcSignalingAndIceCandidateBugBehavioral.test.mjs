import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadWebAudioRtc() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualRTCIceCandidate,
					VirtualRTCPeerConnection,
				} from './src/realm/mdnWebAudioRtc.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('RTCPeerConnection.setRemoteDescription rejects answer and pranswer in wrong signaling state', async () => {
	const { VirtualRTCPeerConnection } = await loadWebAudioRtc();
	const pc = new VirtualRTCPeerConnection();
	assert.equal(pc.signalingState, 'stable');

	await assert.rejects(
		() => pc.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' }),
		(err) => err?.name === 'InvalidStateError',
	);
	assert.equal(pc.signalingState, 'stable');

	await assert.rejects(
		() => pc.setRemoteDescription({ type: 'pranswer', sdp: 'v=0\r\n' }),
		(err) => err?.name === 'InvalidStateError',
	);
	assert.equal(pc.signalingState, 'stable');

	const caller = new VirtualRTCPeerConnection();
	const callee = new VirtualRTCPeerConnection();
	const offer = await caller.createOffer();
	await callee.setRemoteDescription(offer);
	assert.equal(callee.signalingState, 'have-remote-offer');

	await assert.rejects(
		() => callee.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' }),
		(err) => err?.name === 'InvalidStateError',
	);
	assert.equal(callee.signalingState, 'have-remote-offer');

	await caller.setLocalDescription(offer);
	assert.equal(caller.signalingState, 'have-local-offer');
	const answer = await callee.createAnswer();
	await callee.setLocalDescription(answer);
	await caller.setRemoteDescription(answer);
	assert.equal(caller.signalingState, 'stable');
	assert.equal(callee.signalingState, 'stable');

	pc.close();
	caller.close();
	callee.close();
});

test('VirtualRTCIceCandidate rejects empty dict while preserving null and explicit empty candidate', () => {
	return loadWebAudioRtc().then(({ VirtualRTCIceCandidate }) => {
		assert.throws(() => new VirtualRTCIceCandidate({}), TypeError);
		assert.throws(() => new VirtualRTCIceCandidate(), TypeError);
		assert.throws(
			() => new VirtualRTCIceCandidate({ sdpMid: null, sdpMLineIndex: null }),
			TypeError,
		);

		const valid = new VirtualRTCIceCandidate({
			candidate: 'candidate:1 1 UDP 123 127.0.0.1 9000 typ host',
			sdpMid: '0',
		});
		assert.equal(valid.sdpMid, '0');
		assert.equal(valid.sdpMLineIndex, null);

		const fromNull = new VirtualRTCIceCandidate(null);
		assert.equal(fromNull.candidate, '');

		const explicitEmpty = new VirtualRTCIceCandidate({ candidate: '' });
		assert.equal(explicitEmpty.candidate, '');
	});
});
