import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('VirtualCookieStore.set skips non-finite Expires timestamps instead of emitting Invalid Date', () => {
	const src = readFileSync('src/realm/mdnIndexedDbAndWorkers.ts', 'utf8');
	assert.match(
		src,
		/const ts = expires instanceof Date \? expires\.getTime\(\) : Number\(expires\);\s*if \(Number\.isFinite\(ts\)\) \{\s*parts\.push\(`Expires=\$\{new Date\(ts\)\.toUTCString\(\)\}`\);/,
	);
});
