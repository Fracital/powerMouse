import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadMetaScan() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { collectMetaTags } from './src/server/metaScan.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { collectMetaTags } = await loadMetaScan();

describe('collectMetaTags RCDATA skipping', () => {
	test('skips meta-like text inside title and textarea while keeping real meta tags', () => {
		assert.deepEqual(
			collectMetaTags('<title><meta charset="latin1"></title>'),
			[],
		);
		assert.deepEqual(
			collectMetaTags(
				'<TITLE></titlex><meta name="fake"></TITLE><meta charset="utf-8">',
			),
			['<meta charset="utf-8">'],
		);
		assert.deepEqual(
			collectMetaTags(
				'<textarea></textareax><meta name="in-ta"></TEXTAREA><meta name="ok">',
			),
			['<meta name="ok">'],
		);
		assert.deepEqual(
			collectMetaTags('<textarea><meta name="unclosed-ta">'),
			[],
		);
	});
});
