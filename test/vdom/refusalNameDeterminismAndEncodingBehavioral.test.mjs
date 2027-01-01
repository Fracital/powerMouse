import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRefusalName() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { namedRefusal } from './src/refusalName.ts';
				export { refusalNamed, NAMED_REFUSAL } from './src/csp.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('namedRefusal encodes URLs deterministically, strips hash, and roundtrips via refusalNamed', async () => {
	const { namedRefusal, refusalNamed, NAMED_REFUSAL } = await loadRefusalName();

	const url = 'https://example.com/path/to/page?a=1#frag';
	const encoded1 = namedRefusal(url);
	const encoded2 = namedRefusal(url);
	assert.equal(encoded1, encoded2);
	assert.ok(encoded1.startsWith('https://'));
	assert.ok(encoded1.endsWith(`${NAMED_REFUSAL}:1/`));
	assert.equal(
		refusalNamed(new URL(encoded1).hostname),
		'https://example.com/path/to/page?a=1',
	);

	// Very long URL falls back to encoding its origin alone
	const longUrl = `https://example.com/${'segment/'.repeat(40)}end`;
	const longEncoded = namedRefusal(longUrl);
	assert.ok(longEncoded.endsWith(`${NAMED_REFUSAL}:1/`));
	assert.equal(
		refusalNamed(new URL(longEncoded).hostname),
		'https://example.com/',
	);

	// Non-refusal host returns null from refusalNamed
	assert.equal(refusalNamed('example.com'), null);
});
