import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('demo/server.js', 'utf8');

test('demo server demoKept uses null-prototype object and validates JSON object', () => {
	assert.ok(
		source.includes(
			'let demoKeptRead = { at: -1, names: Object.create(null) };',
		) &&
			source.includes(
				"parsed && typeof parsed === 'object' && !Array.isArray(parsed)",
			) &&
			source.includes('Object.assign(Object.create(null), parsed)'),
		'expected null-prototype and object guard in demoKept()',
	);
});
