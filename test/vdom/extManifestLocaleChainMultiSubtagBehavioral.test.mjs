import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadLocaleChain() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { localeChain } from './src/extensions/manifest.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('localeChain replaces all hyphens in multi-subtag BCP-47 language tags', async () => {
	const { localeChain } = await loadLocaleChain();

	assert.deepEqual(localeChain('en', 'zh-Hant-TW'), ['zh_Hant_TW', 'zh', 'en']);
	assert.deepEqual(localeChain('en', 'sr-Latn-RS'), ['sr_Latn_RS', 'sr', 'en']);
	assert.deepEqual(localeChain('en', 'en-US'), ['en_US', 'en']);
	assert.deepEqual(localeChain(undefined, 'pt-BR'), ['pt_BR', 'pt']);
});
