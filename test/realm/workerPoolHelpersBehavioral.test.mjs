import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWorkerPool() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				extractSchemefulSite,
				defaultMaxWorkers,
				defaultMaxIdleWorkers,
			} from './src/vdom/WorkerPool.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/WorkerPool.ts helpers behavioral', () => {
	test('extractSchemefulSite handles opaque schemes, blob, file, IPs, subdomains, and multi-part suffixes', async () => {
		const { extractSchemefulSite } = await loadWorkerPool();

		assert.equal(extractSchemefulSite(''), 'null');
		assert.equal(extractSchemefulSite('about:blank'), 'null');
		assert.equal(extractSchemefulSite('about:srcdoc'), 'null');
		assert.equal(extractSchemefulSite('data:text/html,hi'), 'null');
		assert.equal(extractSchemefulSite('javascript:void(0)'), 'null');
		assert.equal(extractSchemefulSite('not a url'), 'null');
		assert.equal(extractSchemefulSite('file:///tmp/a.html'), 'file://');
		assert.equal(
			extractSchemefulSite('blob:https://sub.example.com/uuid-1'),
			'https://example.com',
		);
		assert.equal(
			extractSchemefulSite('https://127.0.0.1:8080/path'),
			'https://127.0.0.1',
		);
		assert.equal(
			extractSchemefulSite('https://a.b.example.com./foo'),
			'https://example.com',
		);
		assert.equal(
			extractSchemefulSite('https://shop.foo.co.uk/bar'),
			'https://foo.co.uk',
		);
		assert.equal(
			extractSchemefulSite('http://localhost:3000/'),
			'http://localhost',
		);
	});

	test('defaultMaxWorkers and defaultMaxIdleWorkers return bounded integers', async () => {
		const { defaultMaxWorkers, defaultMaxIdleWorkers } = await loadWorkerPool();

		const max = defaultMaxWorkers();
		const idle = defaultMaxIdleWorkers();
		assert.equal(Number.isInteger(max) && max >= 1 && max <= 32, true);
		assert.equal(Number.isInteger(idle) && idle >= 2 && idle <= 4, true);
	});
});
