import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWorkerPool() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/WorkerPool.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('WorkerPool extractSchemefulSite and extractOriginValue reuse fastCanonicalOrigin accurately', async () => {
	const src = readFileSync('src/vdom/WorkerPool.ts', 'utf8');
	assert.match(
		src,
		/target\.length > 0 && target\.charCodeAt\(0\) === 104\s*\?\s*fastCanonicalOrigin\(target\)\s*:\s*null;/,
	);
	assert.match(src, /const fast = fastCanonicalOrigin\(siteOrUrl\);/);

	const { extractSchemefulSite } = await loadWorkerPool();
	const cases = [
		['https://sub.example.com/a/b?c=1', 'https://example.com'],
		['http://a.b.example.org/x', 'http://example.org'],
		['https://foo.bar.co.uk/page', 'https://bar.co.uk'],
		['https://krunk.io/', 'https://krunk.io'],
		['https://localhost:8080/x', 'https://localhost'],
		['http://127.0.0.1:3000/test', 'http://127.0.0.1'],
		['blob:https://sub.example.com/uuid', 'https://example.com'],
		['file:///tmp/index.html', 'file://'],
		['about:blank', 'null'],
		['data:text/html,hi', 'null'],
		['javascript:void(0)', 'null'],
		['', 'null'],
	];

	for (const [input, expected] of cases) {
		assert.equal(
			extractSchemefulSite(input),
			expected,
			`extractSchemefulSite(${JSON.stringify(input)})`,
		);
	}
});
