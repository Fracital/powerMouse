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

describe('src/vdom/VirtualDOM.ts VirtualAnimation cancel, reset, ready, and infinite iterations behavioral', () => {
	test('infinite animation stays running, cancel rejects finished and fires oncancel, play resets promise', async () => {
		const doc = new VirtualDocument();
		const target = doc.createElement('div');
		const anim = target.animate(
			[
				{ '--accent': 'red', backgroundColor: 'black' },
				{ '--accent': 'blue', backgroundColor: 'white' },
			],
			{ duration: 1000, iterations: Infinity, fill: 'forwards' },
		);

		assert.equal(anim.playState, 'running');
		assert.equal(anim.ready, anim.ready);
		assert.equal(await anim.ready, anim);

		let cancelEvents = 0;
		anim.oncancel = () => {
			cancelEvents++;
		};
		const pendingFinished = anim.finished;
		anim.cancel();
		assert.equal(anim.playState, 'idle');
		assert.equal(cancelEvents, 1);
		await assert.rejects(pendingFinished, (err) => err?.name === 'AbortError');

		// Calling play() after cancel() resets finished promise so finish() resolves it.
		anim.play();
		assert.equal(anim.playState, 'running');
		const nextFinished = anim.finished;
		assert.notEqual(nextFinished, pendingFinished);

		anim.finish();
		assert.equal(anim.playState, 'finished');
		assert.equal(await nextFinished, anim);
		assert.equal(target.style.getPropertyValue('--accent'), 'blue');
		assert.equal(target.style.getPropertyValue('background-color'), 'white');
	});
});
