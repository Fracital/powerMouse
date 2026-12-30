import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualCSSStyleRule,
					VirtualCSSMediaRule,
					VirtualCSSGenericRule,
				} from './src/vdom/mdnCssomObservers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualCSSStyleRule, VirtualCSSMediaRule, and VirtualCSSGenericRule format cssText cleanly', async () => {
	const { VirtualCSSStyleRule, VirtualCSSMediaRule, VirtualCSSGenericRule } =
		await loadModules();

	const styleRule = new VirtualCSSStyleRule('.btn', 'color: blue;');
	assert.equal(styleRule.selectorText, '.btn');
	assert.ok(styleRule.cssText.includes('color: blue'));

	const mediaRule = new VirtualCSSMediaRule('(min-width: 600px)', [styleRule]);
	assert.equal(mediaRule.conditionText, '(min-width: 600px)');
	assert.equal(mediaRule.cssRules.length, 1);

	const gen = new VirtualCSSGenericRule(
		7,
		'@keyframes fade { from { opacity: 0; } to { opacity: 1; } }',
	);
	assert.ok(gen.cssText.includes('@keyframes fade'));
});
