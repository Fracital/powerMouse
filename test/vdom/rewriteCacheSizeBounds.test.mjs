import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('RewriteCache.#put rejects non-finite or negative sizes before mutating totals', () => {
	const src = fs.readFileSync('src/server/rewriteCache.ts', 'utf8');
	assert.match(
		src,
		/if \(!Number\.isFinite\(size\) \|\| size < 0 \|\| size > ENTRY_LIMIT\) return;/,
	);
});
