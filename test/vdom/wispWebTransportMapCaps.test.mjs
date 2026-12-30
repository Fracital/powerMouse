import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('wispWebTransport caps laneCaps, lastCarrier, and quietNoted via capMapSet', () => {
	const src = fs.readFileSync('src/transport/wispWebTransport.ts', 'utf8');
	assert.match(src, /const MAX_RELAY_CACHE = 256;/);
	assert.match(src, /function capMapSet<V>/);
	assert.doesNotMatch(src, /\b(?:laneCaps|lastCarrier|quietNoted)\.set\(/);
	assert.match(src, /capMapSet\(laneCaps, plan\.key, took\);/);
	assert.match(src, /capMapSet\(lastCarrier, key, info\.carrier\);/);
	assert.match(src, /capMapSet\(quietNoted, key,/);
	assert.match(src, /capMapSet\(quietNoted, plan\.key, quiet\.until\);/);
});
