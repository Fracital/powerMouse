import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('refreshTorSnapshot skips setInterval for non-finite or non-positive minutes', () => {
	const src = fs.readFileSync('demo/torSnapshot.js', 'utf8');
	assert.match(
		src,
		/if \(!Number\.isFinite\(minutes\) \|\| minutes <= 0\) return \(\) => \{\};/,
	);
});
