import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCssomObservers() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnCssomObservers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualCSSStyleDeclaration.setProperty coerces value only once', async () => {
	const mod = await loadCssomObservers();
	const style = new mod.VirtualCSSStyleDeclaration();
	let calls = 0;
	const value = {
		toString() {
			calls++;
			return calls === 1 ? 'red' : '';
		},
	};
	style.setProperty('color', value);
	assert.equal(calls, 1);
	assert.equal(style.getPropertyValue('color'), 'red');
});
