import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualKeyframeEffect,
			} from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, VirtualKeyframeEffect } = mod;

describe('src/vdom/VirtualDOM.ts expandKeyframes and raw text end scanning behavioral', () => {
	test('expandKeyframes handles object-form uneven arrays, meta keys, scalar broadcast, and array filtering', () => {
		const doc = new VirtualDocument();
		const target = doc.createElement('div');

		const uneven = new VirtualKeyframeEffect(target, {
			opacity: [0, 0.5, 1],
			color: ['red', 'blue'],
			easing: ['ease-in', 'ease-out'],
			offset: [0, 0.4, 1],
			empty: [],
			transform: 'none',
		});
		assert.deepEqual(uneven.getKeyframes(), [
			{ opacity: 0, color: 'red', offset: 0, transform: 'none' },
			{ opacity: 0.5, color: 'blue', offset: 0.4, transform: 'none' },
			{ opacity: 1, color: 'blue', offset: 1, transform: 'none' },
		]);

		const singleObj = new VirtualKeyframeEffect(target, { opacity: 0.25 });
		assert.deepEqual(singleObj.getKeyframes(), [{ opacity: 0.25 }]);

		const filtered = new VirtualKeyframeEffect(target, [
			null,
			{ opacity: 0 },
			'bad',
			{ opacity: 1 },
		]);
		assert.deepEqual(filtered.getKeyframes(), [{ opacity: 0 }, { opacity: 1 }]);
	});

	test('findRawTextEnd requires valid delimiter, matches case-insensitively, and handles unclosed tags', () => {
		const doc = new VirtualDocument();
		const box = doc.createElement('div');
		box.innerHTML =
			'<script>const s = "</scriptfoo>"; const t = "</scripted>";</SCRIPT >' +
			'<style>.a::after{content:"</stylebar>"}</StYlE/>' +
			'<span id="ok">yes</span>';

		assert.equal(box.childNodes.length, 3);
		assert.equal(
			box.childNodes[0].textContent,
			'const s = "</scriptfoo>"; const t = "</scripted>";',
		);
		assert.equal(
			box.childNodes[1].textContent,
			'.a::after{content:"</stylebar>"}',
		);
		assert.equal(box.childNodes[2].getAttribute('id'), 'ok');

		const unclosed = doc.createElement('div');
		unclosed.innerHTML = '<script>const x = 1; // no close';
		assert.equal(unclosed.childNodes.length, 1);
		assert.equal(
			unclosed.childNodes[0].textContent,
			'const x = 1; // no close',
		);
	});
});
