import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('mdnIndexedDbAndWorkers wraps both transferPortIdsJson JSON.parse calls in try/catch', () => {
	const src = fs.readFileSync('src/realm/mdnIndexedDbAndWorkers.ts', 'utf8');
	const guarded = src.match(
		/try \{\s*const ids = JSON\.parse\(transferPortIdsJson\);/g,
	);
	assert.equal(
		guarded?.length,
		2,
		'both host and worker transferPortIdsJson JSON.parse calls must be wrapped in try/catch',
	);
});
