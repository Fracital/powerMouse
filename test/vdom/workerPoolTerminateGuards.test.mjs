import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('WorkerPool guards slot.worker.terminate in eviction, dispose, and detach paths', () => {
	const src = readFileSync(`${root}src/vdom/WorkerPool.ts`, 'utf8');
	const matches = src.match(
		/try\s*\{\s*slot\.worker\.terminate\(\);\s*\}\s*catch/g,
	);
	assert.equal(matches?.length, 4);
});
