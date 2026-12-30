import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/edgeBundle.ts', 'utf8');

test('edgeBundle guards backoffMs, waitTimeoutMs, and waitCap against NaN/Infinity', () => {
	assert.ok(
		source.includes(
			'const rawBackoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS;',
		) && source.includes('this.backoffMs = Number.isFinite(rawBackoffMs)'),
		'expected finite guard on backoffMs',
	);
	assert.ok(
		source.includes(
			'const rawWaitTimeoutMs = opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;',
		) &&
			source.includes('this.waitTimeoutMs = Number.isFinite(rawWaitTimeoutMs)'),
		'expected finite guard on waitTimeoutMs',
	);
	assert.ok(
		source.includes('const waitCap = Number.isFinite(this.waitTimeoutMs)') &&
			source.includes('? Math.min(this.waitTimeoutMs, MAX_WAIT_TIMEOUT_MS)'),
		'expected finite guard on waitCap before Math.min',
	);
});
