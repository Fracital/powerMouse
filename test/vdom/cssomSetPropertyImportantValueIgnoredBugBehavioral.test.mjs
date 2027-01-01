import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCssom() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnCssomObservers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('CSSStyleDeclaration.setProperty ignores values containing trailing !important', async () => {
	const { VirtualCSSStyleDeclaration } = await loadCssom();
	const style = new VirtualCSSStyleDeclaration();

	style.setProperty('color', 'blue');
	style.setProperty('color', 'red !important');
	assert.equal(style.getPropertyValue('color'), 'blue');
	assert.equal(style.getPropertyPriority('color'), '');

	// Spaces between '!' and 'important' are also ignored.
	style.setProperty('color', 'green ! important');
	assert.equal(style.getPropertyValue('color'), 'blue');

	// Setting priority via the 3rd argument works as expected.
	style.setProperty('color', 'red', 'important');
	assert.equal(style.getPropertyValue('color'), 'red');
	assert.equal(style.getPropertyPriority('color'), 'important');
});
