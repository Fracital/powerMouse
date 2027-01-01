import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/integrity.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

const b64u = (alg, bytes) =>
	crypto
		.createHash(alg)
		.update(bytes)
		.digest('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

test('integrityHolds parses marks without regex and picks the strongest valid algorithm', async () => {
	const { integrityHolds } = await loadModule();
	const bytes = new TextEncoder().encode('hello world');
	const h256 = b64u('sha256', bytes);
	const h384 = b64u('sha384', bytes);
	const h512 = b64u('sha512', bytes);

	assert.equal(await integrityHolds(bytes, ''), true);
	assert.equal(await integrityHolds(bytes, '128-abc.256-bad!char.512-'), true);
	assert.equal(await integrityHolds(bytes, `256-${h256}`), true);
	assert.equal(await integrityHolds(bytes, `256-wrong`), false);
	assert.equal(await integrityHolds(bytes, `256-${h256}.384-wrong`), false);
	assert.equal(await integrityHolds(bytes, `256-wrong.384-${h384}`), true);
	assert.equal(
		await integrityHolds(bytes, `512-${h512}.256-wrong.384-wrong`),
		true,
	);
	assert.equal(await integrityHolds(bytes, `.384-wrong..384-${h384}.`), true);
});
