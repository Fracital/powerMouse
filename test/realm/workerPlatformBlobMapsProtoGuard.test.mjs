import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerPlatformApis module blob maps use Object.create(null)', () => {
	const src = fs.readFileSync('src/vdom/WorkerPlatformApis.ts', 'utf8');
	assert.match(
		src,
		/const newBlobMap: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		src,
		/const preResolved: Record<string, string> = Object\.create\(null\);/,
	);
});
