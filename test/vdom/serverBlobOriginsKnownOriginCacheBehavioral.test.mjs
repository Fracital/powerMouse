import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/blobOrigins.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('knownOriginOf caches parsed origin URLs across normal, opaque, and invalid origins', async () => {
	const { recordInlineOrigin, recordBlobOrigin, knownOriginOf } =
		await loadModule();

	recordInlineOrigin('https://proxy.test/inline:a/doc', 'https://example.com');
	const u1 = await knownOriginOf('https://proxy.test/inline:a/doc');
	const u2 = await knownOriginOf('https://proxy.test/inline:a/doc#frag');
	assert.ok(u1);
	assert.equal(u1.origin, 'https://example.com');
	assert.strictEqual(u1, u2);

	recordBlobOrigin('blob:https://proxy.test/1', 'null', 'client-1');
	const op1 = await knownOriginOf('blob:https://proxy.test/1');
	const op2 = await knownOriginOf('blob:https://proxy.test/1');
	assert.ok(op1);
	assert.equal(op1.origin, 'null');
	assert.strictEqual(op1, op2);

	recordInlineOrigin('https://proxy.test/inline:bad/doc', 'not-a-url');
	assert.equal(await knownOriginOf('https://proxy.test/inline:bad/doc'), null);
	assert.equal(await knownOriginOf('https://proxy.test/inline:miss/doc'), null);
});
