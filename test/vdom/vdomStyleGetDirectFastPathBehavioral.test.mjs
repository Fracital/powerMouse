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

test('style proxy and getPropertyValue/Priority direct Map fast path preserve casing and custom property semantics', async () => {
	const { parseHTMLDocument } = await loadVdom();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body><div id="el" style="display: flex; background-color: red !important; --ThemeColor: blue;"></div></body></html>',
		'https://example.com/',
	);
	const el = doc.getElementById('el');
	assert.ok(el);

	assert.equal(el.style.display, 'flex');
	assert.equal(el.style.backgroundColor, 'red');
	assert.equal(el.style.color, '');
	assert.equal(el.style.getPropertyValue('display'), 'flex');
	assert.equal(el.style.getPropertyValue('DISPLAY'), 'flex');
	assert.equal(el.style.getPropertyValue('BACKGROUND-COLOR'), 'red');
	assert.equal(el.style.getPropertyValue('--ThemeColor'), 'blue');
	assert.equal(el.style.getPropertyValue('--themecolor'), '');
	assert.equal(el.style.getPropertyPriority('background-color'), 'important');
	assert.equal(el.style.getPropertyPriority('BACKGROUND-COLOR'), 'important');
	assert.equal(el.style.getPropertyPriority('display'), '');
	assert.equal(el.style.getPropertyPriority('--ThemeColor'), '');
	assert.equal(el.style.getPropertyPriority('--themecolor'), '');
});
