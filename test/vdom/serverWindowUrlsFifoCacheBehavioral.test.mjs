import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadWindowURLs() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { addWindowRoutes, windowURL } from './src/server/windowURLs.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('windowURL caches hits, nulls, clears on reader change, and evicts FIFO past 2048', async () => {
	const { addWindowRoutes, windowURL } = await loadWindowURLs();

	// Fast exits before any reader is registered.
	assert.equal(windowURL(''), null);
	assert.equal(windowURL('https://proxy.test/stomp/html/a'), null);

	let calls = 0;
	const reader = (url) => {
		calls++;
		if (url.includes('/bad')) return 'not-a-url';
		if (url.includes('/null')) return null;
		if (url.startsWith('https://proxy.test/stomp/'))
			return `https://site.test/${url.slice('https://proxy.test/stomp/'.length)}`;
		return undefined;
	};
	addWindowRoutes('/stomp/', reader);

	assert.equal(windowURL('about:blank'), null);
	assert.equal(windowURL('blob:https://proxy.test/123'), null);
	assert.equal(calls, 0);

	const first = windowURL('https://proxy.test/stomp/u0');
	assert.equal(first?.href, 'https://site.test/u0');
	assert.equal(windowURL('https://proxy.test/stomp/u0'), first);
	assert.equal(calls, 1);

	assert.equal(windowURL('https://proxy.test/stomp/bad'), null);
	assert.equal(windowURL('https://proxy.test/stomp/bad'), null);
	assert.equal(windowURL('https://proxy.test/stomp/null'), null);
	assert.equal(windowURL('https://proxy.test/stomp/null'), null);
	assert.equal(calls, 3);

	// Re-registering the same reader function preserves the cache.
	addWindowRoutes('/stomp/', reader);
	assert.equal(windowURL('https://proxy.test/stomp/u0'), first);
	assert.equal(calls, 3);

	// Filling past SEEN_LIMIT (2048) evicts u0 FIFO despite recent hit.
	for (let i = 1; i <= 2048; i++) {
		windowURL(`https://proxy.test/stomp/u${i}`);
	}
	const callsBefore = calls;
	windowURL('https://proxy.test/stomp/u0');
	assert.equal(calls, callsBefore + 1);

	// Registering a new reader clears the cache.
	addWindowRoutes('/stomp/', () => 'https://other.test/');
	assert.equal(
		windowURL('https://proxy.test/stomp/u2048')?.href,
		'https://other.test/',
	);
});
