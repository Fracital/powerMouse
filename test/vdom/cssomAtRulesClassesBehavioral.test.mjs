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

test('CSSStyleSheet parses @import, @layer statement, @container, and @keyframes rules', async () => {
	const {
		VirtualCSSStyleSheet,
		VirtualCSSImportRule,
		VirtualCSSLayerStatementRule,
		VirtualCSSContainerRule,
		VirtualCSSKeyframesRule,
	} = await loadObservers();

	const sheet = new VirtualCSSStyleSheet();
	sheet.replaceSync(`
		@import url("theme.css") layer(base) supports(display: grid) screen;
		@layer reset, base, theme;
		@container card (min-width: 400px) { .title { font-size: 20px; } }
		@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
	`);

	assert.equal(sheet.cssRules.length, 4);

	const rImport = sheet.cssRules[0];
	assert.ok(rImport instanceof VirtualCSSImportRule);
	assert.equal(rImport.href, 'theme.css');
	assert.equal(rImport.layerName, 'base');
	assert.equal(rImport.supportsText, 'display: grid');
	assert.equal(rImport.media.mediaText, 'screen');

	const rLayer = sheet.cssRules[1];
	assert.ok(rLayer instanceof VirtualCSSLayerStatementRule);
	assert.deepEqual(rLayer.nameList, ['reset', 'base', 'theme']);
	assert.equal(rLayer.cssText, '@layer reset, base, theme;');

	const rContainer = sheet.cssRules[2];
	assert.ok(rContainer instanceof VirtualCSSContainerRule);
	assert.equal(rContainer.conditionText, 'card (min-width: 400px)');
	assert.equal(rContainer.containerName, 'card');
	assert.equal(rContainer.containerQuery, '(min-width: 400px)');
	assert.equal(rContainer.cssRules.length, 1);

	const rKeyframes = sheet.cssRules[3];
	assert.ok(rKeyframes instanceof VirtualCSSKeyframesRule);
	assert.equal(rKeyframes.name, 'fadeIn');
	assert.equal(rKeyframes.cssRules.length, 2);
	assert.ok(rKeyframes.findRule('from'));
	rKeyframes.appendRule('50% { opacity: 0.5; }');
	assert.equal(rKeyframes.cssRules.length, 3);
	rKeyframes.deleteRule('50%');
	assert.equal(rKeyframes.cssRules.length, 2);
});
