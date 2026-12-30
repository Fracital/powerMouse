import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('vdomWorker teardownSession guards peerPort close errors', () => {
	const src = readFileSync(
		new URL('../../src/vdom/vdomWorker.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/for \(const entry of this\.peerPorts\.values\(\)\) \{\s*try \{\s*entry\.port\.onmessage = null;\s*entry\.port\.close\?\.\(\);\s*\} catch \{/,
	);
});

test('OfflineBrowser dispose guards abortController.abort errors', () => {
	const src = readFileSync(
		new URL('../../src/vdom/OfflineBrowser.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/dispose\(\) \{\s*if \(disposed\) return;\s*disposed = true;\s*try \{\s*abortController\.abort\(\);\s*\} catch \{/,
	);
});
