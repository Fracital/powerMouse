import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAudioRtc() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualAudioRtcDOMException,
				VirtualAudioRtcEvent,
				VirtualAudioRtcEventTarget,
			} from './src/realm/mdnWebAudioRtc.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebAudioRtc.ts event primitives behavioral', () => {
	test('VirtualAudioRtcDOMException maps legacy codes and defaults unknown names to 0', async () => {
		const { VirtualAudioRtcDOMException } = await loadAudioRtc();

		const known = new VirtualAudioRtcDOMException(
			'bad index',
			'IndexSizeError',
		);
		assert.equal(known instanceof Error, true);
		assert.equal(known.name, 'IndexSizeError');
		assert.equal(known.message, 'bad index');
		assert.equal(known.code, 1);

		const unknown = new VirtualAudioRtcDOMException('oops', 'CustomError');
		assert.equal(unknown.name, 'CustomError');
		assert.equal(unknown.code, 0);
	});

	test('VirtualAudioRtcEventTarget dispatches property handlers, once listeners, handleEvent objects, and cancelable return value', async () => {
		const { VirtualAudioRtcEvent, VirtualAudioRtcEventTarget } =
			await loadAudioRtc();

		const target = new VirtualAudioRtcEventTarget();
		const log = [];

		target.onping = (ev) => {
			log.push(`prop:${ev.currentTarget === target}`);
		};
		const fn = (ev) => {
			log.push(`fn:${ev.type}`);
		};
		target.addEventListener('ping', fn);
		target.addEventListener('ping', fn); // duplicate ignored
		target.addEventListener(
			'ping',
			() => {
				log.push('once');
			},
			{ once: true },
		);
		const objListener = {
			handleEvent(ev) {
				log.push(`obj:${ev.type}`);
				ev.preventDefault();
			},
		};
		target.addEventListener('ping', objListener);

		const nonCancelable = new VirtualAudioRtcEvent('ping');
		assert.equal(target.dispatchEvent(nonCancelable), true);
		assert.equal(nonCancelable.defaultPrevented, false);

		const cancelable = new VirtualAudioRtcEvent('ping', { cancelable: true });
		assert.equal(target.dispatchEvent(cancelable), false);
		assert.equal(cancelable.defaultPrevented, true);

		target.removeEventListener('ping', objListener);
		target.dispatchEvent(new VirtualAudioRtcEvent('ping'));

		assert.deepEqual(log, [
			'prop:true',
			'fn:ping',
			'once',
			'obj:ping',
			'prop:true',
			'fn:ping',
			'obj:ping',
			'prop:true',
			'fn:ping',
		]);
	});
});
