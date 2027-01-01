import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualEventTarget, VirtualDOMStringList } from './src/realm/mdnIndexedDbAndWorkers.ts';
				export { VirtualAudioRtcEventTarget } from './src/realm/mdnWebAudioRtc.ts';
				export { VirtualMessageChannel, VirtualMessageEvent } from './src/realm/mdnStreamsCrypto.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualDOMStringList exposes sorted numeric index properties (E163)', async () => {
	const { VirtualDOMStringList } = await loadModules();
	const list = new VirtualDOMStringList(['gamma', 'alpha', 'beta']);

	assert.equal(list.length, 3);
	assert.equal(list[0], 'alpha');
	assert.equal(list[1], 'beta');
	assert.equal(list[2], 'gamma');
	assert.equal(list[3], undefined);
	assert.equal(list.item(1), 'beta');
	assert.equal(list.contains('gamma'), true);
	assert.deepEqual([...list], ['alpha', 'beta', 'gamma']);
});

test('EventTarget variants honor AbortSignal in addEventListener (E164-E166)', async () => {
	const {
		VirtualEventTarget,
		VirtualAudioRtcEventTarget,
		VirtualMessageChannel,
		VirtualMessageEvent,
	} = await loadModules();

	const targets = [
		new VirtualEventTarget(),
		new VirtualAudioRtcEventTarget(),
		new VirtualMessageChannel().port1,
	];

	for (const target of targets) {
		const ac = new AbortController();
		let calls = 0;
		const onPing = () => {
			calls++;
		};

		target.addEventListener('ping', onPing, { signal: ac.signal });
		target.dispatchEvent(new VirtualMessageEvent('ping'));
		assert.equal(calls, 1);

		ac.abort();
		target.dispatchEvent(new VirtualMessageEvent('ping'));
		assert.equal(calls, 1);

		// Already-aborted signal must not register the listener.
		let abortedCalls = 0;
		target.addEventListener(
			'ping',
			() => {
				abortedCalls++;
			},
			{ signal: ac.signal },
		);
		target.dispatchEvent(new VirtualMessageEvent('ping'));
		assert.equal(abortedCalls, 0);
	}
});
