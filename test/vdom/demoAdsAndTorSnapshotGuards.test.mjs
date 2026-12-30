import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const adsSource = fs.readFileSync('demo/public/pm/ads.js', 'utf8');
const torSource = fs.readFileSync('demo/torSnapshot.js', 'utf8');

test('demo ads readAdFreeUntil guards Number.isFinite and positive values', () => {
	assert.ok(
		adsSource.includes('Number.isFinite(rawPrimary) && rawPrimary > 0') &&
			adsSource.includes('Number.isFinite(rawLegacy) && rawLegacy > 0'),
		'expected finite positive timestamp guards in readAdFreeUntil()',
	);
});

test('demo torSnapshot clamps refresh setInterval delay to 32-bit signed int', () => {
	assert.ok(
		torSource.includes('Number.isFinite(minutes) && minutes > 0') &&
			torSource.includes(
				'Math.min(0x7fffffff, Math.max(1000, minutes * 60_000))',
			),
		'expected finite clamped setInterval delay in torSnapshot.js',
	);
});
