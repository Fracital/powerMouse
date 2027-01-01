import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPartition() {
	const built = await esbuild.build({
		entryPoints: ['src/partition.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('parseNestedMark handles canonical, flagged, sandboxed, nonce, query, and fallback marks', async () => {
	const { parseNestedMark } = await loadPartition();

	assert.deepEqual(parseNestedMark('https://top.example'), {
		top: 'https://top.example',
		crossAncestor: false,
		topOpenerSameOrigin: false,
		nonce: null,
		sandbox: null,
		embedder: {
			origin: 'https://top.example',
			coep: false,
			group: false,
			delegates: 'none',
			origins: [],
			credentialless: false,
			later: false,
			apart: false,
		},
	});

	const complex =
		'https://top.example/xcgs/~scripts.same-origin/!n123?https%3A%2F%2Fparent.example&https%3A%2F%2Fa.example&invalid&https://b.example';
	assert.deepEqual(parseNestedMark(complex), {
		top: 'https://top.example',
		crossAncestor: true,
		topOpenerSameOrigin: false,
		nonce: 'n123',
		sandbox: ['allow-scripts', 'allow-same-origin'],
		embedder: {
			origin: 'https://parent.example',
			coep: true,
			group: true,
			delegates: 'self',
			origins: ['https://a.example', 'https://b.example'],
			credentialless: false,
			later: false,
			apart: false,
		},
	});

	// Fallback path for port/uppercase/non-canonical mark.
	const port = parseNestedMark(
		'https://TOP.EXAMPLE:8443/oa?http://127.0.0.1:8080',
	);
	assert.ok(port);
	assert.equal(port.top, 'https://top.example:8443');
	assert.equal(port.topOpenerSameOrigin, true);
	assert.equal(port.embedder.delegates, 'any');
	assert.equal(port.embedder.origin, 'http://127.0.0.1:8080');

	assert.equal(parseNestedMark('not-a-url'), null);
});
