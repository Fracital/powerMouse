import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/controller/index.ts', 'utf8');

test('controller direct cookie expires guards against Invalid Date RangeError', () => {
	assert.ok(
		source.includes('Number.isFinite(rec.expires)') &&
			source.includes('Math.abs(rec.expires) <= 8.64e15'),
		'expected finite and ECMAScript Date range guard on rec.expires',
	);
	assert.ok(
		source.includes('const rawExpires = now + secs * 1000;') &&
			source.includes('Math.min(rawExpires, 8.64e15)'),
		'expected 8.64e15 cap on max-age computed expiresMs',
	);
});
