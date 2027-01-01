import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadWebAudioRtc() {
	const entry = path.resolve('src/realm/mdnWebAudioRtc.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualAudioRtcEvent, VirtualAudioRtcEventTarget } from ${JSON.stringify(entry)};`,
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

describe('src/realm/mdnWebAudioRtc.ts VirtualAudioRtcEvent flags and stopImmediatePropagation', () => {
	it('sets composed from init and defaults isTrusted to false', async () => {
		const { VirtualAudioRtcEvent } = await loadWebAudioRtc();

		const plain = new VirtualAudioRtcEvent('ended');
		assert.equal(plain.type, 'ended');
		assert.equal(plain.bubbles, false);
		assert.equal(plain.cancelable, false);
		assert.equal(plain.composed, false);
		assert.equal(plain.isTrusted, false);

		const configured = new VirtualAudioRtcEvent('statechange', {
			bubbles: true,
			cancelable: true,
			composed: true,
		});
		assert.equal(configured.bubbles, true);
		assert.equal(configured.cancelable, true);
		assert.equal(configured.composed, true);
		assert.equal(configured.isTrusted, false);
	});

	it('stops remaining listeners when stopImmediatePropagation is called', async () => {
		const { VirtualAudioRtcEvent, VirtualAudioRtcEventTarget } =
			await loadWebAudioRtc();

		const target = new VirtualAudioRtcEventTarget();
		const log = [];
		target.addEventListener('ping', (ev) => {
			log.push(1);
			ev.stopImmediatePropagation();
		});
		target.addEventListener('ping', () => {
			log.push(2);
		});

		const event = new VirtualAudioRtcEvent('ping');
		const ok = target.dispatchEvent(event);
		assert.equal(ok, true);
		assert.deepEqual(log, [1]);

		// Verify the flag is reset after dispatch so a subsequent event still runs.
		const target2 = new VirtualAudioRtcEventTarget();
		const log2 = [];
		target2.addEventListener('ping', () => log2.push('a'));
		target2.addEventListener('ping', () => log2.push('b'));
		target2.dispatchEvent(event);
		assert.deepEqual(log2, ['a', 'b']);

		// Property handler calling stopImmediatePropagation also blocks listeners.
		const target3 = new VirtualAudioRtcEventTarget();
		const log3 = [];
		target3.onping = (ev) => {
			log3.push('prop');
			ev.stopImmediatePropagation();
		};
		target3.addEventListener('ping', () => {
			log3.push('listener');
		});
		target3.dispatchEvent(new VirtualAudioRtcEvent('ping'));
		assert.deepEqual(log3, ['prop']);
	});
});
