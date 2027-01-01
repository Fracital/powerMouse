import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWebAudioRtc() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualAudioContext,
					VirtualRTCPeerConnection,
					VirtualRTCDataChannel,
				} from './src/realm/mdnWebAudioRtc.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualAudioContext creates GainNode, validates params, and closes cleanly', async () => {
	const { VirtualAudioContext } = await loadWebAudioRtc();
	const ctx = new VirtualAudioContext({ sampleRate: 48000 });

	assert.equal(ctx.sampleRate, 48000);
	assert.equal(ctx.state, 'running');

	const gain = ctx.createGain();
	assert.equal(gain.gain.value, 1);
	gain.gain.value = 0.25;
	assert.equal(gain.gain.value, 0.25);

	// Connect and disconnect from destination.
	assert.equal(gain.connect(ctx.destination), ctx.destination);
	assert.doesNotThrow(() => gain.disconnect());

	// setValueAtTime rejects non-finite value with TypeError.
	assert.throws(() => {
		gain.gain.setValueAtTime(Number.NaN, 0);
	}, TypeError);

	await ctx.close();
	assert.equal(ctx.state, 'closed');
});

test('VirtualRTCPeerConnection creates RTCDataChannel, validates label/state, and closes cleanly', async () => {
	const { VirtualRTCPeerConnection, VirtualRTCDataChannel } =
		await loadWebAudioRtc();
	const pc = new VirtualRTCPeerConnection(null);

	assert.equal(pc.connectionState, 'new');
	assert.equal(pc.signalingState, 'stable');

	const dc = pc.createDataChannel('chat', { ordered: false });
	assert.ok(dc instanceof VirtualRTCDataChannel);
	assert.equal(dc.label, 'chat');
	assert.equal(dc.ordered, false);
	assert.equal(dc.readyState, 'connecting');

	// Closing channel transitions readyState to closed.
	dc.close();
	assert.equal(dc.readyState, 'closed');

	// Closing peer connection transitions state to closed and rejects new channels.
	pc.close();
	assert.equal(pc.connectionState, 'closed');
	assert.equal(pc.signalingState, 'closed');
	assert.throws(
		() => pc.createDataChannel('late'),
		(err) => err.name === 'InvalidStateError',
	);
});
