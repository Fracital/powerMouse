import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { parseHTMLDocument } = await loadModule('src/vdom/VirtualDOM.ts');

describe('src/vdom/VirtualDOM checkVisibility styleProp hoist fast path', () => {
	test('preserves display, content-visibility, opacity, visibility, and !important semantics', () => {
		const doc = parseHTMLDocument(
			'<html><body><div id="p"><span id="c">hi</span></div></body></html>',
			'https://example.com/',
		);
		const parent = doc.getElementById('p');
		const child = doc.getElementById('c');

		// No style attribute at all.
		assert.equal(child.checkVisibility(), true);

		// Raw attribute with uppercase and !important.
		child.setAttribute('style', 'COLOR: red; DISPLAY: NONE !IMPORTANT');
		assert.equal(child.checkVisibility(), false);

		// content-visibility: hidden always hides; auto hides descendants only.
		child.setAttribute('style', 'content-visibility: hidden');
		assert.equal(child.checkVisibility(), false);
		child.setAttribute('style', 'content-visibility: auto');
		assert.equal(child.checkVisibility({ contentVisibilityAuto: true }), true);
		child.removeAttribute('style');
		parent.setAttribute('style', 'content-visibility: auto');
		assert.equal(child.checkVisibility({ contentVisibilityAuto: true }), false);
		parent.removeAttribute('style');

		// opacity: 0 and visibility: hidden/collapse respect option flags.
		child.setAttribute('style', 'OPACITY: 0; VISIBILITY: COLLAPSE');
		assert.equal(child.checkVisibility(), true);
		assert.equal(child.checkVisibility({ checkOpacity: true }), false);
		assert.equal(child.checkVisibility({ checkVisibilityCSS: true }), false);

		// Backed by el._style instead of raw attrs.get('style').
		child.removeAttribute('style');
		child.style.setProperty('display', 'none');
		assert.equal(child.checkVisibility(), false);
		child.style.setProperty('display', 'block');
		assert.equal(child.checkVisibility(), true);
	});
});
