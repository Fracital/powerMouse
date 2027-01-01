import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { REQUEST_APPEND_DELIMITERS } from './src/extensions/dnr/indexRule.ts';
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

test('REQUEST_APPEND_DELIMITERS.trailer uses ", " per RFC 9110 6.6.2', async () => {
	const { REQUEST_APPEND_DELIMITERS } = await loadModule();
	assert.equal(REQUEST_APPEND_DELIMITERS.trailer, ', ');
	assert.equal(
		`Content-MD5${REQUEST_APPEND_DELIMITERS.trailer}Expires`,
		'Content-MD5, Expires',
	);
});
