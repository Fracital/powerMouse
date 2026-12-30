import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('controller responseHeaders and shadow localStorage maps use Object.create(null)', () => {
	const src = fs.readFileSync('src/controller/index.ts', 'utf8');
	assert.match(
		src,
		/const responseHeaders: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const payload: Record<string, Record<string, string>> =\s*Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const obj: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const out: Record<string, string> = Object\.create\(null\);/,
	);
});
