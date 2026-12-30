import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/server/extensions/api.ts', 'utf8');

test('server extensions api guards tabId and clearErrors ids with Number.isInteger', () => {
	const tabIdGuards = source.match(/if \(Number\.isInteger\(tabId\)\)/g);
	assert.equal(tabIdGuards?.length, 3, 'expected 3 tabId integer guards');
	assert.ok(
		source.includes('command.ids.map(Number).filter(Number.isInteger)'),
		'expected integer filter on clearErrors ids',
	);
});
