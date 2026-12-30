import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VirtualRequest reads init.headers and init.body getters only once', async () => {
	const { VirtualRequest } = await loadWebPlatform();
	let headerReads = 0;
	let bodyReads = 0;
	const init = {
		method: 'POST',
		get headers() {
			headerReads++;
			return { 'x-test': '1' };
		},
		get body() {
			bodyReads++;
			return 'hello';
		},
	};
	const req = new VirtualRequest('https://example.com/submit', init);
	assert.equal(headerReads, 1);
	assert.equal(bodyReads, 1);
	assert.equal(req.headers.get('x-test'), '1');
	assert.equal(await req.text(), 'hello');
});
