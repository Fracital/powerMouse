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

test('VirtualCSSKeyframesRule stores VirtualCSSKeyframeRule children with keyText', async () => {
	const {
		VirtualCSSStyleSheet,
		VirtualCSSKeyframeRule,
		VirtualCSSKeyframesRule,
	} = await loadModules();
	const sheet = new VirtualCSSStyleSheet();
	sheet.insertRule(
		'@keyframes fade { 0% { opacity: 0; } 50% { opacity: 0.5; } 100% { opacity: 1; } }',
	);
	const kfRule = sheet.cssRules[0];
	assert.ok(kfRule instanceof VirtualCSSKeyframesRule);
	assert.equal(kfRule.cssRules.length, 3);

	const mid = kfRule.findRule('50%');
	assert.ok(mid instanceof VirtualCSSKeyframeRule);
	assert.equal(mid.type, 8);
	assert.equal(mid.keyText, '50%');
	assert.equal(mid.style.opacity, '0.5');
	assert.equal(mid.cssText, '50% { opacity: 0.5; }');

	mid.keyText = '60%';
	assert.equal(kfRule.findRule('50%'), null);
	assert.equal(kfRule.findRule('60%'), mid);

	kfRule.appendRule('75% { opacity: 0.75; }');
	const appended = kfRule.findRule('75%');
	assert.ok(appended instanceof VirtualCSSKeyframeRule);
	assert.equal(appended.keyText, '75%');
	assert.equal(appended.style.opacity, '0.75');

	kfRule.deleteRule('60%');
	assert.equal(kfRule.findRule('60%'), null);
	assert.equal(kfRule.cssRules.length, 3);
});
