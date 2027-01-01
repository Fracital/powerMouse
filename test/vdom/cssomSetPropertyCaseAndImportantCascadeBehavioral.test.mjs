import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadObservers() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnCssomObservers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('CSSStyleDeclaration lowercases non-custom property names and preserves !important in cssText', async () => {
	const { VirtualCSSStyleDeclaration, VirtualCSSStyleSheet } =
		await loadObservers();

	// E3952: ASCII-lowercase standard properties, keep --* custom properties case-sensitive.
	const decl = new VirtualCSSStyleDeclaration();
	decl.setProperty('color', 'red');
	decl.setProperty('COLOR', 'blue');
	assert.equal(decl.getPropertyValue('color'), 'blue');
	assert.equal(decl.getPropertyValue('COLOR'), 'blue');
	assert.equal(decl.length, 1);

	decl.setProperty('--CaseTest', '1');
	assert.equal(decl.getPropertyValue('--CaseTest'), '1');
	assert.equal(decl.getPropertyValue('--casetest'), '');
	assert.equal(decl.removeProperty('COLOR'), 'blue');
	assert.equal(decl.getPropertyValue('color'), '');

	// CamelCase JS property access still maps to kebab-case via Proxy.
	decl.backgroundColor = 'yellow';
	assert.equal(decl.getPropertyValue('background-color'), 'yellow');

	// E3958: non-important declaration after !important inside cssText does not overwrite it.
	decl.cssText = 'color: red !important; color: blue;';
	assert.equal(decl.getPropertyValue('color'), 'red');
	assert.equal(decl.getPropertyPriority('color'), 'important');

	// Later !important declaration still overrides earlier !important.
	decl.cssText = 'color: red !important; color: green !important;';
	assert.equal(decl.getPropertyValue('color'), 'green');
	assert.equal(decl.getPropertyPriority('color'), 'important');

	// Same rule applies during CSSStyleSheet.replaceSync bulk load.
	const sheet = new VirtualCSSStyleSheet();
	sheet.replaceSync('p { color: red !important; color: blue; }');
	assert.equal(sheet.cssRules[0].style.getPropertyValue('color'), 'red');
	assert.equal(
		sheet.cssRules[0].style.getPropertyPriority('color'),
		'important',
	);
});
