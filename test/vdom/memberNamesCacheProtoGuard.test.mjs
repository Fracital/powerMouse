import assert from 'node:assert/strict';
import test from 'node:test';
import { memberCache } from '../../scripts/memberNames.mjs';

test('memberCache returns a null-prototype object', () => {
	const cache = memberCache();
	assert.equal(Object.getPrototypeOf(cache), null);
	assert.equal(cache['toString'], undefined);
	assert.equal(cache['constructor'], undefined);
	assert.equal(Object.keys(cache).length > 0, true);
});
