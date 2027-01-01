import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnCssomObservers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('CSSRuleList.item returns rule or null for out-of-bounds indices', async () => {
	const { VirtualCSSStyleSheet, VirtualCSSMediaRule } = await loadModules();
	const sheet = new VirtualCSSStyleSheet();
	sheet.insertRule('.a { color: red; }');
	sheet.insertRule('@media screen { .b { color: blue; } }', 1);

	assert.equal(sheet.cssRules.item(0), sheet.cssRules[0]);
	assert.equal(sheet.cssRules.item(1), sheet.cssRules[1]);
	assert.equal(sheet.cssRules.item(-1), null);
	assert.equal(sheet.cssRules.item(2), null);
	assert.equal(sheet.cssRules.item(NaN), null);

	const media = sheet.cssRules[1];
	assert.ok(media instanceof VirtualCSSMediaRule);
	assert.equal(media.cssRules.item(0), media.cssRules[0]);
	assert.equal(media.cssRules.item(1), null);
	assert.equal(media.cssRules.item(-1), null);

	// Inserting @import inside @media must throw HierarchyRequestError.
	assert.throws(
		() => media.insertRule('@import url("late.css");'),
		(err) => err && err.name === 'HierarchyRequestError',
	);
	assert.equal(media.cssRules.length, 1);
});
