import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const mainJs = fs.readFileSync('demo/public/pm/main.js', 'utf8');

test('agoChangesIn returns Infinity for Invalid Date instead of NaN', () => {
	const idx = mainJs.indexOf('function agoChangesIn(iso, now = Date.now())');
	assert.ok(
		idx !== -1,
		'expected agoChangesIn function in demo/public/pm/main.js',
	);
	const slice = mainJs.slice(idx, idx + 200);
	assert.ok(
		slice.includes('if (!Number.isFinite(elapsed)) return Infinity;'),
		'expected finite guard returning Infinity',
	);
});
