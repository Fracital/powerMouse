import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 360) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('jarDB isolates stale.ac.abort() before closing stale port and switching current', () => {
	const source = read('src/server/jarDB.ts');
	const body = sliceAfter(source, 'for (const stale of dead)', 360);
	assert.match(
		body,
		/try\s*\{\s*stale\.ac\.abort\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*stale\.jar\.port\.close\(\);\s*\}\s*catch/,
	);
});

test('serviceWorkers respond isolates $stompBodyPort.close() when pending is missing', () => {
	const source = read('src/server/serviceWorkers.ts');
	const body = sliceAfter(source, 'respond: async ({ event, answer }) =>', 320);
	assert.match(
		body,
		/try\s*\{\s*answer\.response\.body\.\$stompBodyPort\.close\(\);\s*\}\s*catch/,
	);
});
