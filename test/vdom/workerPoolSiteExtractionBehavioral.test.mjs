import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					extractSchemefulSite,
					defaultMaxWorkers,
					defaultMaxIdleWorkers,
				} from './src/vdom/WorkerPool.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('extractSchemefulSite resolves opaque, IP, blob, file, and multi-part public suffix hosts', async () => {
	const { extractSchemefulSite } = await loadModule();

	assert.equal(extractSchemefulSite(''), 'null');
	assert.equal(extractSchemefulSite('null'), 'null');
	assert.equal(extractSchemefulSite('about:blank'), 'null');
	assert.equal(extractSchemefulSite('about:srcdoc'), 'null');
	assert.equal(extractSchemefulSite('data:text/html,hi'), 'null');
	assert.equal(extractSchemefulSite('javascript:void(0)'), 'null');
	assert.equal(extractSchemefulSite('not a url'), 'null');
	assert.equal(extractSchemefulSite('file:///tmp/index.html'), 'file://');

	assert.equal(
		extractSchemefulSite('https://127.0.0.1:8080/page'),
		'https://127.0.0.1',
	);
	assert.equal(extractSchemefulSite('http://[::1]:3000/a'), 'http://[::1]');
	assert.equal(
		extractSchemefulSite('https://sub.a.example.com./path'),
		'https://example.com',
	);
	assert.equal(
		extractSchemefulSite('https://cdn.shop.co.uk/assets/x.js'),
		'https://shop.co.uk',
	);
	assert.equal(extractSchemefulSite('https://a.b.com.au/'), 'https://b.com.au');
	assert.equal(
		extractSchemefulSite('blob:https://sub.krunk.io/uuid-1'),
		'https://krunk.io',
	);
	assert.equal(
		extractSchemefulSite('https://localhost:8080/'),
		'https://localhost',
	);
});

test('defaultMaxWorkers and defaultMaxIdleWorkers return positive bounded integers', async () => {
	const { defaultMaxWorkers, defaultMaxIdleWorkers } = await loadModule();
	const max = defaultMaxWorkers();
	const idle = defaultMaxIdleWorkers();
	assert.equal(Number.isInteger(max), true);
	assert.equal(Number.isInteger(idle), true);
	assert.ok(max >= 1);
	assert.ok(idle >= 0 && idle <= max);
});
