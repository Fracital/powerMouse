import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				evaluateMediaQuery,
				rewriteFontShorthandValue,
			} from './src/vdom/ScopedCSS.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/ScopedCSS.ts media query and font shorthand behavioral', () => {
	test('evaluateMediaQuery handles empty, all, widths, color scheme, comments, print, and comma lists', async () => {
		const { evaluateMediaQuery } = await loadScopedCss();
		const env = {
			width: 1024,
			height: 768,
			colorScheme: 'dark',
			mediaType: 'screen',
		};

		assert.equal(evaluateMediaQuery('', env), true);
		assert.equal(evaluateMediaQuery('/* c */ ALL', env), true);
		assert.equal(
			evaluateMediaQuery('screen and (min-width: 800px)', env),
			true,
		);
		assert.equal(
			evaluateMediaQuery('screen and (max-width: 800px)', env),
			false,
		);
		assert.equal(evaluateMediaQuery('print, (min-width: 900px)', env), true);
		assert.equal(evaluateMediaQuery('(prefers-color-scheme: dark)', env), true);
		assert.equal(
			evaluateMediaQuery('(prefers-color-scheme: light)', env),
			false,
		);
		assert.equal(evaluateMediaQuery('not print', env), true);
	});

	test('rewriteFontShorthandValue maps declared font families after size/line-height', async () => {
		const { rewriteFontShorthandValue } = await loadScopedCss();
		const fontMap = new Map([['inter', 'p1-inter']]);

		assert.equal(
			rewriteFontShorthandValue('14px Inter, sans-serif', new Map()),
			'14px Inter, sans-serif',
		);
		assert.equal(
			rewriteFontShorthandValue('bold 16px/1.5 "Inter", sans-serif', fontMap),
			'bold 16px/1.5 "p1-inter", sans-serif',
		);
		assert.equal(
			rewriteFontShorthandValue('12px Arial, sans-serif', fontMap),
			'12px Arial, sans-serif',
		);
	});
});
