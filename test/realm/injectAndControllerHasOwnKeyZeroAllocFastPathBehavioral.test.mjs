import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const FILES = [
	'src/controller/index.ts',
	'src/inject/dom/calledHooks.ts',
	'src/controller/justCallStomp.ts',
];

function hasOnlyOwnKey(obj, key) {
	let sawKey = false;
	for (const k in obj) {
		if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
		if (k === key) sawKey = true;
		else return false;
	}
	return sawKey;
}

test('inject and controller avoid Object.keys().length allocations', () => {
	for (const file of FILES) {
		const src = readFileSync(file, 'utf8');
		assert.equal(
			/Object\.keys\([^)]*\)\.length/.test(src),
			false,
			`expected no Object.keys().length in ${file}`,
		);
	}
});

test('hasOnlyOwnKey matches Object.keys().length === 1 across message shapes', () => {
	const cases = [
		{},
		{ stop: true },
		{ stop: true, extra: 1 },
		{ other: true },
		Object.create({ stop: true }),
		Object.assign(Object.create({ inherited: 1 }), { stop: true }),
		Object.assign(Object.create(null), { stop: true }),
		Object.assign(Object.create(null), { stop: true, extra: false }),
	];
	for (const obj of cases) {
		const expected = obj.stop === true && Object.keys(obj).length === 1;
		assert.equal(obj.stop === true && hasOnlyOwnKey(obj, 'stop'), expected);
	}
	const nonEnum = Object.defineProperty({}, 'stop', { value: true });
	assert.equal(hasOnlyOwnKey(nonEnum, 'stop'), false);
});
