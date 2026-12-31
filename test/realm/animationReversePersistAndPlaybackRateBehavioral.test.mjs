import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts VirtualAnimation reverse, persist, playbackRate, and zero-duration behavioral', () => {
	test('reverse, updatePlaybackRate, persist, and duration:0 auto-finish behave as expected', async () => {
		const doc = new VirtualDocument();
		const target = doc.createElement('div');

		const anim = target.animate([{ opacity: 0 }, { opacity: 1 }], {
			duration: 100,
			fill: 'forwards',
		});
		assert.equal(anim.playbackRate, 1);
		assert.equal(anim.replaceState, 'active');

		anim.reverse();
		assert.equal(anim.playbackRate, -1);
		anim.finish();
		assert.equal(target.style.getPropertyValue('opacity'), '0');

		anim.updatePlaybackRate('2.5');
		assert.equal(anim.playbackRate, 2.5);
		anim.reverse();
		assert.equal(anim.playbackRate, -2.5);

		anim.persist();
		assert.equal(anim.replaceState, 'persisted');

		// duration: 0 finishes synchronously inside animate().
		const instant = target.animate([{ opacity: 0.2 }, { opacity: 0.9 }], {
			duration: 0,
			fill: 'forwards',
		});
		assert.equal(instant.playState, 'finished');
		assert.equal(instant.currentTime, 0);
		assert.equal(await instant.finished, instant);
		assert.equal(target.style.getPropertyValue('opacity'), '0.9');
	});
});
