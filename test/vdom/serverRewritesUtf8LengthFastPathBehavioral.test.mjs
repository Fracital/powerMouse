import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadBodyLength() {
	const entry = path.join(ROOT, 'src/server/rewrites.ts');
	const stubPlugin = {
		name: 'rewrites-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\.\/storeDB$/ }, () => ({
				path: 'storedb-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^storedb-stub$/, namespace: 'stub' }, () => ({
				contents: `
					export function openStoreDB() { return Promise.resolve(null); }
					export function isQuotaExceededError() { return false; }
					export function registerQuotaReclaimer() {}
				`,
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/tldtsTrie$/ }, () => ({
				path: 'trie-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^trie-stub$/, namespace: 'stub' }, () => ({
				contents: `
					export const nodeFlags = new Uint8Array(0);
					export const edgeStart = new Uint16Array(0);
					export const edgeLength = new Uint8Array(0);
					export const edgeChild = new Uint16Array(0);
					export const labelText = '';
					export const rulesRoot = 0;
					export const exceptionsRoot = 0;
				`,
				loader: 'js',
			}));
		},
	};
	const result = await esbuild.build({
		stdin: {
			contents: `export { bodyLength } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins: [stubPlugin],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/server/rewrites.ts bodyLength utf8Length fast path matches Buffer.byteLength', async () => {
	const { bodyLength } = await loadBodyLength();

	for (const sample of [
		'',
		'hello world',
		'a'.repeat(65536),
		'cafe \u00e9',
		'\u4e2d\u6587',
		'\ud83d\ude80',
		'lone-\ud800-high',
		'lone-\udc00-low',
		'mixed-ascii-and-\u00e9-\u4e2d-\ud83d\ude80',
	]) {
		assert.equal(
			bodyLength(sample),
			Buffer.byteLength(sample, 'utf8'),
			`mismatch for length ${sample.length}`,
		);
	}

	assert.equal(bodyLength(new Uint8Array(12)), 12);
	assert.equal(bodyLength(new ArrayBuffer(7)), 7);
	assert.equal(bodyLength(new Blob(['abc'])), 3);
	assert.equal(bodyLength(new FormData()), null);
});
