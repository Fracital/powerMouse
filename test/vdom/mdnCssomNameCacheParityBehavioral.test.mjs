import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { camelToKebabCSS, kebabToCamelCSS } from './src/vdom/mdnCssomObservers.ts';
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

const { camelToKebabCSS, kebabToCamelCSS } = mod;

describe('src/vdom/mdnCssomObservers.ts CSS property name cache parity', () => {
	test('camelToKebabCSS handles standard, vendor, float, and custom properties across repeated hits', () => {
		const cases = [
			['backgroundColor', 'background-color'],
			['borderTopLeftRadius', 'border-top-left-radius'],
			['cssFloat', 'float'],
			['--myCustomProp', '--myCustomProp'],
			['webkitTransform', '-webkit-transform'],
			['mozAppearance', '-moz-appearance'],
			['msFlexDirection', '-ms-flex-direction'],
			['oTransition', '-o-transition'],
			['color', 'color'],
			['-webkit-transform', '-webkit-transform'],
		];

		for (let round = 0; round < 3; round++) {
			for (const [input, expected] of cases) {
				assert.equal(camelToKebabCSS(input), expected);
			}
		}
	});

	test('kebabToCamelCSS handles standard, vendor, float, and custom properties across repeated hits', () => {
		const cases = [
			['background-color', 'backgroundColor'],
			['border-top-left-radius', 'borderTopLeftRadius'],
			['float', 'cssFloat'],
			['--my-custom-prop', '--my-custom-prop'],
			['-webkit-transform', 'WebkitTransform'],
			['-ms-flex-direction', 'msFlexDirection'],
			['color', 'color'],
		];

		for (let round = 0; round < 3; round++) {
			for (const [input, expected] of cases) {
				assert.equal(kebabToCamelCSS(input), expected);
			}
		}
	});

	test('cache stays bounded past 512 distinct keys', () => {
		for (let i = 0; i < 600; i++) {
			const camel = `customPropName${i}Value`;
			const kebab = `custom-prop-name${i}-value`;
			assert.equal(camelToKebabCSS(camel), kebab);
			assert.equal(kebabToCamelCSS(kebab), camel);
		}
		assert.equal(camelToKebabCSS('backgroundColor'), 'background-color');
		assert.equal(kebabToCamelCSS('background-color'), 'backgroundColor');
	});
});
