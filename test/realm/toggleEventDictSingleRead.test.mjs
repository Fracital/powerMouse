import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/vdom/VirtualDOM.ts', 'utf8');

test('VirtualToggleEvent reads oldState and newState once each', () => {
	const start = source.indexOf('export class VirtualToggleEvent');
	assert.ok(start !== -1, 'expected VirtualToggleEvent class');
	const slice = source.slice(start, start + 420);
	assert.ok(
		slice.includes('const rawOldState = opts.oldState;') &&
			slice.includes('const rawNewState = opts.newState;'),
		'expected single-read locals for oldState and newState',
	);
	assert.ok(
		!slice.includes('opts.oldState !== undefined ? String(opts.oldState)') &&
			!slice.includes('opts.newState !== undefined ? String(opts.newState)'),
		'expected no double reads of oldState/newState',
	);
});
