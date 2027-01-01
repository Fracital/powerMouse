import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadClientHints() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parsePermissionsPolicy } from './src/server/clientHints';`,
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

test('parsePermissionsPolicy requires closing quote on bare quoted item', async () => {
	const { parsePermissionsPolicy } = await loadClientHints();

	const valid = parsePermissionsPolicy('camera="https://good.example"');
	assert.deepEqual(valid.get('camera')?.origins, ['https://good.example']);

	const emptyQuoted = parsePermissionsPolicy('camera=""');
	assert.deepEqual(emptyQuoted.get('camera')?.origins, []);

	const singleQuoteChar = parsePermissionsPolicy('camera="');
	assert.deepEqual(singleQuoteChar.get('camera')?.origins, []);

	const unclosed = parsePermissionsPolicy('camera="https://evil.com');
	assert.deepEqual(unclosed.get('camera')?.origins, []);

	const innerUnclosed = parsePermissionsPolicy('camera=("https://evil.com)');
	assert.deepEqual(innerUnclosed.get('camera')?.origins, []);
});
