import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entry) {
	const result = await build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualSVGSVGElement.setCurrentTime guards NaN and Infinity to 0', async () => {
	const { VirtualSVGSVGElement } = await loadModule('src/vdom/mdnWebGlSvg.ts');
	const svg = new VirtualSVGSVGElement(null, 1, 'svg');

	svg.setCurrentTime(12.5);
	assert.equal(svg.getCurrentTime(), 12.5);
	svg.setCurrentTime(Number.POSITIVE_INFINITY);
	assert.equal(svg.getCurrentTime(), 0);
	svg.setCurrentTime(Number.NEGATIVE_INFINITY);
	assert.equal(svg.getCurrentTime(), 0);
	svg.setCurrentTime(Number.NaN);
	assert.equal(svg.getCurrentTime(), 0);
});

test('CSSStyleDeclaration.item returns empty string for NaN/Infinity', async () => {
	const { VirtualCSSStyleDeclaration } = await loadModule(
		'src/vdom/mdnCssomObservers.ts',
	);
	const style = new VirtualCSSStyleDeclaration();
	style.setProperty('color', 'red');
	assert.equal(style.item(0), 'color');
	assert.equal(style.item(Number.NaN), '');
	assert.equal(style.item(Number.POSITIVE_INFINITY), '');
	assert.equal(style.item(-1), '');
});
