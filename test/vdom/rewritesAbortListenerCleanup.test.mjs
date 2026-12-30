import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('rewrites.ts removes abort listener in finally block', () => {
	const src = fs.readFileSync('src/server/rewrites.ts', 'utf8');
	assert.match(src, /const abort = \(\) => \{/);
	assert.match(
		src,
		/if \(abortId\) pendingAborts\.delete\(abortId\);\s*signal\?\.removeEventListener\('abort', abort\);/,
	);
});
