import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualCSSStyleDeclaration } from './src/vdom/mdnCssomObservers.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualCSSStyleDeclaration } = mod;

describe('src/vdom/mdnCssomObservers.ts VirtualCSSStyleDeclaration.setProperty priority behavioral', () => {
	test('ignores invalid priority without overwriting value or firing onChange', () => {
		let changes = 0;
		const decl = new VirtualCSSStyleDeclaration(null, '', () => {
			changes += 1;
		});

		decl.setProperty('background-color', 'blue');
		assert.equal(decl.getPropertyValue('background-color'), 'blue');
		assert.equal(decl.getPropertyPriority('background-color'), '');
		assert.equal(changes, 1);

		decl.setProperty('background-color', 'green', 'INVALID');
		assert.equal(decl.getPropertyValue('background-color'), 'blue');
		assert.equal(decl.getPropertyPriority('background-color'), '');
		assert.equal(changes, 1);

		decl.setProperty('color', 'red', ' important ');
		assert.equal(decl.getPropertyValue('color'), '');
		assert.equal(changes, 1);

		decl.setProperty('background-color', 'red', 'IMPORTANT');
		assert.equal(decl.getPropertyValue('background-color'), 'red');
		assert.equal(decl.getPropertyPriority('background-color'), 'important');
		assert.equal(changes, 2);

		decl.setProperty('background-color', 'yellow', null);
		assert.equal(decl.getPropertyValue('background-color'), 'yellow');
		assert.equal(decl.getPropertyPriority('background-color'), '');
		assert.equal(changes, 3);
	});
});
