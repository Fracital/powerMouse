import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('controller onSubresourceCached headerMap uses Object.create(null)', () => {
	const src = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.match(
		src,
		/const headerMap: Record<string, string> =\s*Object\.create\(null\);/,
	);
});
