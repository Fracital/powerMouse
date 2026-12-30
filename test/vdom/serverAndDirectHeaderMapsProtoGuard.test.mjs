import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('server and direct HTTP header maps use Object.create(null)', () => {
	const directIndex = fs.readFileSync('src/direct/index.ts', 'utf8');
	assert.match(
		directIndex,
		/function normalizeHeaders\([\s\S]*?const headers: Record<string, string> = Object\.create\(null\);/,
	);

	const directShim = fs.readFileSync('src/direct/shim.ts', 'utf8');
	assert.match(
		directShim,
		/function headersFromInit\([\s\S]*?const out: Record<string, string> = Object\.create\(null\);/,
	);

	const serverSync = fs.readFileSync('src/server/Sync.ts', 'utf8');
	assert.match(
		serverSync,
		/function headersToObject\(headers: Headers\): Record<string, string> \{\s*const out: Record<string, string> = Object\.create\(null\);/,
	);
});
