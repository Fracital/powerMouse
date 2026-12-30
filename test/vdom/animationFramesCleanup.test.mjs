import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');

test('AnimationFrames unwatch clears lifting, callbacks, parked queue, and flushing flag', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/modules/AnimationFrames.ts'),
		'utf8',
	);
	const start = src.indexOf('const unwatch = () => {');
	assert.ok(start > 0, 'expected unwatch handler');
	const body = src.slice(start, start + 500);
	assert.ok(body.includes('lifting = null;'), 'must clear lifting reference');
	assert.ok(body.includes('callbacks.clear();'), 'must clear callbacks map');
	assert.ok(body.includes('parked.length = 0;'), 'must clear parked queue');
	assert.ok(body.includes('flushing = false;'), 'must reset flushing flag');
});
