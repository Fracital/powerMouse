import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('controller header maps use Object.create(null) to avoid prototype collisions', () => {
	const src = readFileSync('src/controller/index.ts', 'utf8');
	assert.match(
		src,
		/const loopbackHeaders: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const nativeHeaders: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const responseHeaders: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const headerMap: Record<string, string> = Object\.create\(null\);/,
	);
});
