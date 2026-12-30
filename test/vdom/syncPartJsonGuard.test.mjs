import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const syncSource = fs.readFileSync('src/server/Sync.ts', 'utf8');

test('Sync.ts guards SYNC_PART_ROUTE JSON parsing and array shape', () => {
	const start = syncSource.indexOf('router.routes.set(SYNC_PART_ROUTE');
	assert.ok(start !== -1, 'expected SYNC_PART_ROUTE handler');
	const slice = syncSource.slice(start, start + 500);
	assert.ok(slice.includes('try {'), 'expected try around request.json()');
	assert.ok(
		slice.includes('return new Response(null, BAD_REQUEST_INIT);'),
		'expected 400 response on malformed JSON',
	);
	assert.ok(
		slice.includes('!Array.isArray(payload) || payload.length < 2'),
		'expected array shape guard before destructuring',
	);
});
