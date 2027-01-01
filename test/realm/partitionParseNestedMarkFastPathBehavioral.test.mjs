import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('parseNestedMark preserves exact parity across simple origins, flags, sandbox, nonce, and queries', async () => {
	const { parseNestedMark } = await loadModule('src/partition.ts');

	assert.deepEqual(parseNestedMark('https://news.example'), {
		top: 'https://news.example',
		crossAncestor: false,
		topOpenerSameOrigin: false,
		nonce: null,
		sandbox: null,
		embedder: {
			origin: 'https://news.example',
			coep: false,
			group: false,
			delegates: 'none',
			origins: [],
			credentialless: false,
			later: false,
			apart: false,
		},
	});

	assert.deepEqual(parseNestedMark('http://example.com'), {
		top: 'http://example.com',
		crossAncestor: false,
		topOpenerSameOrigin: false,
		nonce: null,
		sandbox: null,
		embedder: {
			origin: 'http://example.com',
			coep: false,
			group: false,
			delegates: 'none',
			origins: [],
			credentialless: false,
			later: false,
			apart: false,
		},
	});

	// Default port still normalizes via URL().
	assert.equal(
		parseNestedMark('https://news.example:443')?.top,
		'https://news.example',
	);
	assert.equal(
		parseNestedMark('http://localhost:8080')?.top,
		'http://localhost:8080',
	);

	// Flags, sandbox tokens, and nonce.
	assert.deepEqual(
		parseNestedMark('https://news.example/xcglbd/~scripts.same-origin/!n123'),
		{
			top: 'https://news.example',
			crossAncestor: true,
			topOpenerSameOrigin: false,
			nonce: 'n123',
			sandbox: ['allow-scripts', 'allow-same-origin'],
			embedder: {
				origin: 'https://news.example',
				coep: true,
				group: true,
				delegates: 'none',
				origins: [],
				credentialless: true,
				later: true,
				apart: true,
			},
		},
	);

	// Parent and delegated origins in query string.
	const q = parseNestedMark(
		'https://news.example/xoa?https%3A%2F%2Fframe.test&https%3A%2F%2Fcdn.test',
	);
	assert.equal(q?.crossAncestor, true);
	assert.equal(q?.topOpenerSameOrigin, true);
	assert.equal(q?.embedder.origin, 'https://frame.test');
	assert.equal(q?.embedder.delegates, 'any');
	assert.deepEqual(q?.embedder.origins, ['https://cdn.test']);

	// Invalid marks return null.
	assert.equal(parseNestedMark('not-a-url'), null);
});
