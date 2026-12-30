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
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualAudioBuffer.getChannelData coerces channel index only once on error', async () => {
	const mod = await loadWebAudioRtc();
	const buf = new mod.VirtualAudioBuffer({
		length: 4,
		numberOfChannels: 1,
		sampleRate: 48000,
	});
	let calls = 0;
	const idx = {
		valueOf() {
			calls++;
			return 9;
		},
	};
	assert.throws(
		() => buf.getChannelData(idx),
		(err) => err.name === 'IndexSizeError' && err.message.includes('9'),
	);
	assert.equal(calls, 1);
});
