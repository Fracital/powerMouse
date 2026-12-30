import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const syncSource = fs.readFileSync('src/server/Sync.ts', 'utf8');

function clampWait(waitRaw, keepMs) {
	const wait = Number(waitRaw);
	return wait > 0 ? Math.min(wait, keepMs) : 0;
}

test('Sync.ts clamps waitRaw against negative, NaN, and Infinity values', () => {
	assert.ok(
		syncSource.includes('wait > 0 ? Math.min(wait, KEEP_MS) : 0'),
		'expected Sync.ts to clamp waitRaw to [0, KEEP_MS]',
	);
	const keepMs = 60_000;
	assert.equal(clampWait('-1000', keepMs), 0);
	assert.equal(clampWait('-Infinity', keepMs), 0);
	assert.equal(clampWait('NaN', keepMs), 0);
	assert.equal(clampWait('abc', keepMs), 0);
	assert.equal(clampWait('', keepMs), 0);
	assert.equal(clampWait(null, keepMs), 0);
	assert.equal(clampWait('0', keepMs), 0);
	assert.equal(clampWait('250', keepMs), 250);
	assert.equal(clampWait('Infinity', keepMs), keepMs);
	assert.equal(clampWait('999999', keepMs), keepMs);
});
