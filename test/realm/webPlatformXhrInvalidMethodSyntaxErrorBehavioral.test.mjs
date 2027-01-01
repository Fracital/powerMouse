import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualXMLHttpRequest.open throws SyntaxError DOMException on invalid HTTP method tokens', async () => {
	const { VirtualXMLHttpRequest, VirtualDOMException } =
		await loadWebPlatform();

	for (const badMethod of ['bad method', 'GET\r', '']) {
		const xhr = new VirtualXMLHttpRequest({
			baseURL: 'https://example.com/',
		});
		assert.throws(
			() => {
				xhr.open(badMethod, '/x');
			},
			(err) => err instanceof VirtualDOMException && err.name === 'SyntaxError',
			`expected SyntaxError for method ${JSON.stringify(badMethod)}`,
		);
	}
});
