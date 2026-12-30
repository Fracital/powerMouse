import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('demo/commits.js', 'utf8');

test('demo commits guards avatars null prototype and rate limit headers', () => {
	assert.ok(
		source.includes('avatars: Object.create(null)') &&
			source.includes('Object.assign(Object.create(null), loaded.avatars)'),
		'expected null-prototype avatars map on init and reload',
	);
	assert.ok(
		source.includes(
			'github.remaining = Number.isFinite(rawRemaining) ? rawRemaining : null;',
		) &&
			source.includes(
				'github.reset = Number.isFinite(reset) && reset > 0 ? reset : 0;',
			),
		'expected finite guards on x-ratelimit-remaining and x-ratelimit-reset',
	);
});
