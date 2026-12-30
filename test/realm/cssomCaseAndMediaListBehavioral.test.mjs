import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					camelToKebabCSS,
					kebabToCamelCSS,
					VirtualCSSStyleDeclaration,
					VirtualMediaList,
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

test('CSS case converters, VirtualCSSStyleDeclaration, and VirtualMediaList handle edge cases', async () => {
	const {
		camelToKebabCSS,
		kebabToCamelCSS,
		VirtualCSSStyleDeclaration,
		VirtualMediaList,
	} = await loadModules();

	assert.equal(camelToKebabCSS('backgroundColor'), 'background-color');
	assert.equal(camelToKebabCSS('--customProp'), '--customProp');
	assert.equal(
		kebabToCamelCSS('border-top-left-radius'),
		'borderTopLeftRadius',
	);
	assert.equal(kebabToCamelCSS('--custom-var'), '--custom-var');

	const decl = new VirtualCSSStyleDeclaration();
	decl.setProperty('display', 'flex', 'important');
	assert.equal(decl.getPropertyValue('display'), 'flex');
	assert.equal(decl.getPropertyPriority('display'), 'important');
	assert.equal(decl.length, 1);
	assert.equal(decl.item(0), 'display');
	decl.removeProperty('display');
	assert.equal(decl.length, 0);

	const ml = new VirtualMediaList('screen');
	assert.equal(ml.length, 1);
	assert.equal(ml.item(0), 'screen');
	ml.appendMedium('print');
	assert.equal(ml.length, 2);
	ml.deleteMedium('screen');
	assert.equal(ml.mediaText, 'print');
});
