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

test('CSSStyleSheet.replaceSync bulk-loads parsed declarations with exact parity', async () => {
	const { VirtualCSSStyleSheet } = await loadObservers();
	const sheet = new VirtualCSSStyleSheet();
	sheet.replaceSync(`
		.card { Color: red !important; background-color: #fff; --BrandColor: #123456; padding: 8px 12px; }
		.card:hover { color: blue; }
	`);

	assert.equal(sheet.cssRules.length, 2);
	const r0 = sheet.cssRules[0];
	assert.equal(r0.selectorText, '.card');
	assert.equal(r0.style.getPropertyValue('color'), 'red');
	assert.equal(r0.style.getPropertyPriority('color'), 'important');
	assert.equal(r0.style.getPropertyValue('background-color'), '#fff');
	assert.equal(r0.style.getPropertyValue('--BrandColor'), '#123456');
	assert.equal(r0.style.getPropertyValue('--brandcolor'), '');
	assert.equal(r0.style.getPropertyValue('padding'), '8px 12px');

	// Verify later mutations still trigger normal setProperty behavior.
	r0.style.setProperty('margin', '4px');
	assert.equal(r0.style.getPropertyValue('margin'), '4px');
	assert.equal(sheet.cssRules[1].style.getPropertyValue('color'), 'blue');
});
