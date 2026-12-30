import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/edgeBundle.ts', 'utf8');

test('edgeBundle checks own property on plainGlobals instead of in operator', () => {
	assert.ok(
		source.includes('!Object.prototype.hasOwnProperty.call(plainGlobals, key)'),
		'expected hasOwnProperty guard on plainGlobals in edgeBundle.ts',
	);
	assert.ok(
		!source.includes('!(key in plainGlobals)'),
		'expected no `key in plainGlobals` prototype lookup',
	);
});
