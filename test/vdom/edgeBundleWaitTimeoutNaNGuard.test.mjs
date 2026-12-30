import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/edgeBundle.ts', 'utf8');

test('edgeBundle guards backoffMs, waitTimeoutMs, and waitCap against NaN/Infinity', () => {
	assert.ok(
		source.includes(
			'this.backoffMs = clampNonNeg(opts.backoffMs, DEFAULT_BACKOFF_MS);',
		),
		'expected clampNonNeg guard on backoffMs',
	);
	assert.ok(
		source.includes('this.waitTimeoutMs = clampNonNeg(') &&
			source.includes('opts.waitTimeoutMs,'),
		'expected clampNonNeg guard on waitTimeoutMs',
	);
	assert.ok(
		source.includes('const waitCap = Number.isFinite(this.waitTimeoutMs)') &&
			source.includes('? Math.min(this.waitTimeoutMs, MAX_WAIT_TIMEOUT_MS)'),
		'expected finite guard on waitCap before Math.min',
	);
});
