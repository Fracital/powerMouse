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

test('VirtualHistory.go, VirtualXMLHttpRequest timeout, and VirtualAudioProcessingEvent guard non-finite numbers', async () => {
	const wp = await loadRealmModule('src/realm/mdnWebPlatform.ts');
	const audio = await loadRealmModule('src/realm/mdnWebAudioRtc.ts');

	const navigated = [];
	const hist = new wp.VirtualHistory({
		url: 'https://example.com/',
		onNavigate: (_url, state) => {
			navigated.push(state);
		},
	});
	hist.pushState({ n: 1 }, '', '/one');
	navigated.length = 0;
	hist.go(Number.POSITIVE_INFINITY);
	assert.deepEqual(navigated, [{ n: 1 }]);

	const xhr = new wp.VirtualXMLHttpRequest({
		transport: () => new wp.VirtualResponse('ok', { status: 200 }),
	});
	xhr.open('GET', 'https://example.com/slow');
	xhr.timeout = Number.POSITIVE_INFINITY;
	let timedOut = false;
	let loaded = false;
	await new Promise((resolve) => {
		xhr.addEventListener('timeout', () => {
			timedOut = true;
			resolve();
		});
		xhr.addEventListener('load', () => {
			loaded = true;
			resolve();
		});
		xhr.send();
	});
	assert.equal(timedOut, false);
	assert.equal(loaded, true);

	const buf = new audio.VirtualAudioBuffer({ length: 1, sampleRate: 48000 });
	const ev = new audio.VirtualAudioProcessingEvent('audioprocess', {
		playbackTime: Number.POSITIVE_INFINITY,
		inputBuffer: buf,
		outputBuffer: buf,
	});
	assert.equal(ev.playbackTime, 0);
});
