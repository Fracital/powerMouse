import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				evaluateMediaQuery,
				rewriteFontShorthandValue,
			} from './src/vdom/ScopedCSS.ts';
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

const { evaluateMediaQuery, rewriteFontShorthandValue } = mod;

describe('src/vdom/ScopedCSS.ts evaluateMediaQuery and font shorthand rewrite behavioral', () => {
	test('evaluateMediaQuery handles empty/all, comments, OR lists, not, dimensions, and color scheme', () => {
		const env = {
			width: 1024,
			height: 768,
			colorScheme: 'dark',
			mediaType: 'screen',
		};
		assert.equal(evaluateMediaQuery('', env), true);
		assert.equal(evaluateMediaQuery('all', env), true);
		assert.equal(
			evaluateMediaQuery('/* c */ screen and (min-width: 900px)', env),
			true,
		);
		assert.equal(
			evaluateMediaQuery('screen and (min-width: 1200px)', env),
			false,
		);
		assert.equal(
			evaluateMediaQuery('screen and (max-width: 1024px)', env),
			true,
		);
		assert.equal(
			evaluateMediaQuery('print, screen and (max-width: 1024px)', env),
			true,
		);
		assert.equal(evaluateMediaQuery('not screen', env), false);
		assert.equal(evaluateMediaQuery('(orientation: landscape)', env), true);
		assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), true);
		assert.equal(
			evaluateMediaQuery('(prefers-color-scheme: light)', env),
			false,
		);
	});

	test('rewriteFontShorthandValue maps family list after size/line-height and preserves prefix', () => {
		const empty = new Map();
		assert.equal(
			rewriteFontShorthandValue('bold 16px/1.5 Inter', empty),
			'bold 16px/1.5 Inter',
		);

		const map = new Map([['inter', 'vdom_inter']]);
		assert.equal(
			rewriteFontShorthandValue(
				'italic bold 14px/20px "Inter", var(--fb), sans-serif',
				map,
			),
			'italic bold 14px/20px "vdom_inter", var(--fb), sans-serif',
		);
		assert.equal(
			rewriteFontShorthandValue('16px Georgia, serif', map),
			'16px Georgia, serif',
		);
	});
});
