import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('filterHeaders locationURL resolves relative and escapes high bytes', () => {
	const { locationURL } = loadTs('src/server/filterHeaders.ts');
	const base = new URL('https://example.test/dir/page');

	assert.equal(
		locationURL('/next?a=1', base)?.href,
		'https://example.test/next?a=1',
	);
	assert.equal(
		locationURL('/utf8/\xe2\x98\x83', base)?.href,
		'https://example.test/utf8/%E2%98%83',
	);
	assert.equal(
		locationURL('/raw/\xff', base)?.href,
		'https://example.test/raw/%FF',
	);
	assert.equal(locationURL('http://[::bad', base), null);
});

test('embedderPolicies stores, strips fragments, promotes clientId, and clears policies', () => {
	const { embedderPolicyOf, rememberEmbedderPolicy } = loadTs(
		'src/server/embedderPolicies.ts',
	);

	assert.equal(embedderPolicyOf('c1', 'https://proxy.test/doc'), null);

	const policy = { policy: 'credentialless', frame: true };
	rememberEmbedderPolicy('https://proxy.test/doc#a', undefined, policy);
	assert.deepEqual(embedderPolicyOf('c1', 'https://proxy.test/doc#b'), policy);
	// Promoted into keptClients.
	assert.deepEqual(embedderPolicyOf('c1', 'https://proxy.test/other'), policy);

	rememberEmbedderPolicy('https://proxy.test/doc', 'c1', null);
	assert.equal(embedderPolicyOf('c1', 'https://proxy.test/doc'), null);
});
