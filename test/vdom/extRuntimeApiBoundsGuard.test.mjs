import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/extensions/runtime/api.ts', 'utf8');

test('extensions runtime api guards pickSizes keys and executeScript frameId', () => {
	assert.ok(
		source.includes('const n = Number(k);') &&
			source.includes('return Number.isFinite(n) && n > 0;'),
		'expected finite positive size filter in pickSizes()',
	);
	assert.ok(
		source.includes('const rawFrameId = Number(m.frameId);') &&
			source.includes(
				'frameId: Number.isInteger(rawFrameId) ? rawFrameId : 0,',
			),
		'expected integer guard on executeScript frameId',
	);
});
