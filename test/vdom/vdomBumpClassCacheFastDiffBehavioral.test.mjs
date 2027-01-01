import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseHTMLDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('_bumpClassCache single-token prefix/suffix fast diff invalidates single, multi-class, duplicate, and whitespace class changes accurately', async () => {
	const { parseHTMLDocument } = await loadVdom();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body>' +
			'<div id="a" class="card c0"></div>' +
			'<div id="b" class="card active"></div>' +
			'<div id="c" class="act"></div>' +
			'<div id="d" class="active-item"></div>' +
			'<div id="e" class="other"></div>' +
			'</body></html>',
		'https://example.com/',
	);

	// Seed >4 class cache keys (including multi-class and prefix-colliding names).
	const warm = () => {
		void doc.getElementsByClassName('card').length;
		void doc.getElementsByClassName('c0').length;
		void doc.getElementsByClassName('active').length;
		void doc.getElementsByClassName('act').length;
		void doc.getElementsByClassName('active-item').length;
		void doc.getElementsByClassName('card active').length;
		void doc.getElementsByClassName('c0 active').length;
		void doc.getElementsByClassName('other').length;
	};
	warm();

	const el = doc.getElementById('a');
	assert.equal(doc.getElementsByClassName('active').length, 1);
	assert.equal(doc.getElementsByClassName('card active').length, 1);
	assert.equal(doc.getElementsByClassName('c0 active').length, 0);

	// Single-token append via classList.add/toggle hits prefix/suffix fast diff.
	el.classList.add('active');
	assert.equal(doc.getElementsByClassName('active').length, 2);
	assert.equal(doc.getElementsByClassName('card active').length, 2);
	assert.equal(doc.getElementsByClassName('c0 active').length, 1);
	assert.equal(doc.getElementsByClassName('act').length, 1);
	assert.equal(doc.getElementsByClassName('active-item').length, 1);

	// Single-token remove via classList.toggle.
	el.classList.toggle('active');
	assert.equal(doc.getElementsByClassName('active').length, 1);
	assert.equal(doc.getElementsByClassName('card active').length, 1);
	assert.equal(doc.getElementsByClassName('c0 active').length, 0);

	// Duplicate token append is safe (conservative invalidation).
	el.setAttribute('class', 'card c0 card');
	assert.equal(doc.getElementsByClassName('card').length, 2);

	// Tab/newline whitespace falls back to the 3-Set path cleanly.
	warm();
	el.setAttribute('class', 'card c0\tactive\nother');
	assert.equal(doc.getElementsByClassName('active').length, 2);
	assert.equal(doc.getElementsByClassName('card active').length, 2);
	assert.equal(doc.getElementsByClassName('other').length, 2);
});
