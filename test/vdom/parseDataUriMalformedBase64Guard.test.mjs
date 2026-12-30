import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadParseDataURI() {
	const result = await esbuild.build({
		entryPoints: ['src/routeURL.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).parseDataURI;
}

test('parseDataURI keeps raw body when base64 payload is malformed', async () => {
	const parseDataURI = await loadParseDataURI();
	const parsed = parseDataURI('text/javascript;base64,!!!not-base64!!!');
	assert.equal(parsed.mime, 'text/javascript');
	assert.deepEqual(parsed.attributes, ['base64']);
	assert.equal(parsed.data, '!!!not-base64!!!');

	const valid = parseDataURI('text/plain;base64,aGVsbG8=');
	assert.equal(valid.data, 'hello');
});
