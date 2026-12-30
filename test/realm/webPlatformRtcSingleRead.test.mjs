import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRealmModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualBlob, VirtualRTCSessionDescription, and VirtualRTCIceCandidate read init getters once', async () => {
	const webPlatform = await loadRealmModule('src/realm/mdnWebPlatform.ts');
	const webAudioRtc = await loadRealmModule('src/realm/mdnWebAudioRtc.ts');
	const counts = Object.create(null);
	const track = (key, value) => ({
		enumerable: true,
		get() {
			counts[key] = (counts[key] ?? 0) + 1;
			return value;
		},
	});

	const blob = new webPlatform.VirtualBlob(
		['hi'],
		Object.defineProperties({}, { type: track('blobType', 'text/plain') }),
	);
	assert.equal(blob.type, 'text/plain');

	const desc = new webAudioRtc.VirtualRTCSessionDescription(
		Object.defineProperties(
			{},
			{
				type: track('sdpType', 'offer'),
				sdp: track('sdp', 'v=0\r\n'),
			},
		),
	);
	assert.equal(desc.type, 'offer');
	assert.equal(desc.sdp, 'v=0\r\n');

	const cand = new webAudioRtc.VirtualRTCIceCandidate(
		Object.defineProperties(
			{},
			{
				candidate: track(
					'candidate',
					'candidate:1 1 UDP 2130706431 127.0.0.1 9999 typ host',
				),
				sdpMid: track('sdpMid', '0'),
				sdpMLineIndex: track('sdpMLineIndex', 0),
			},
		),
	);
	assert.equal(cand.sdpMid, '0');
	assert.equal(cand.sdpMLineIndex, 0);

	for (const [key, count] of Object.entries(counts)) {
		assert.equal(count, 1, `expected single read for ${key}`);
	}
});
