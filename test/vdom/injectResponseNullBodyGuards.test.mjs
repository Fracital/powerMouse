import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('inject Response constructors pass null body for 204/205/304 statuses', () => {
	const sw = fs.readFileSync('src/inject/serviceWorkerObjects.ts', 'utf8');
	assert.match(
		sw,
		/record\.response\.status === 204 \|\|\s*record\.response\.status === 205 \|\|\s*record\.response\.status === 304\s*\?\s*null\s*:\s*record\.response\.body/,
	);

	const fetchMod = fs.readFileSync('src/inject/modules/Fetch.ts', 'utf8');
	assert.match(
		fetchMod,
		/status === 204 \|\| status === 205 \|\| status === 304\s*\?\s*null\s*:\s*nativeBodyOf\(response\)/,
	);
});
