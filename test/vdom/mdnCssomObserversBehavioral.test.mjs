import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCssomObservers() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnCssomObservers.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('camelToKebabCSS, kebabToCamelCSS, and VirtualCSSStyleDeclaration handle properties and priorities', async () => {
	const { camelToKebabCSS, kebabToCamelCSS, VirtualCSSStyleDeclaration } =
		await loadCssomObservers();

	assert.equal(camelToKebabCSS('backgroundColor'), 'background-color');
	assert.equal(camelToKebabCSS('--customProp'), '--customProp');
	assert.equal(kebabToCamelCSS('background-color'), 'backgroundColor');
	assert.equal(kebabToCamelCSS('--custom-prop'), '--custom-prop');

	let changes = 0;
	const decl = new VirtualCSSStyleDeclaration(null, 'color: red;', () => {
		changes++;
	});
	assert.equal(decl.color, 'red');
	assert.equal(decl.length, 1);
	assert.equal(decl[0], 'color');
	assert.equal(decl.item(0), 'color');

	decl.backgroundColor = 'blue !important';
	assert.equal(decl.getPropertyValue('background-color'), 'blue');
	assert.equal(decl.getPropertyPriority('background-color'), 'important');
	assert.equal('backgroundColor' in decl, true);
	assert.ok(changes >= 1);

	decl.backgroundColor = '';
	assert.equal(decl.getPropertyValue('background-color'), '');
	assert.equal(decl.length, 1);
});

test('VirtualMediaList, VirtualCSS.escape, VirtualCSS.supports, and evaluateMediaQueryString work accurately', async () => {
	const { VirtualMediaList, VirtualCSS, evaluateMediaQueryString } =
		await loadCssomObservers();

	const media = new VirtualMediaList('screen, print');
	assert.equal(media.length, 2);
	assert.equal(media.item(0), 'screen');
	assert.equal(media.item(1), 'print');
	media.appendMedium('all');
	assert.equal(media.length, 3);
	media.deleteMedium('print');
	assert.equal(media.mediaText, 'screen, all');

	assert.equal(VirtualCSS.escape('123foo.bar'), '\\31 23foo\\.bar');
	assert.equal(VirtualCSS.supports('display', 'flex'), true);
	assert.equal(VirtualCSS.supports('(display: grid)'), true);

	assert.equal(
		evaluateMediaQueryString('(min-width: 800px)', {
			width: 1024,
			height: 768,
		}),
		true,
	);
	assert.equal(
		evaluateMediaQueryString('(min-width: 1200px)', {
			width: 1024,
			height: 768,
		}),
		false,
	);
});
