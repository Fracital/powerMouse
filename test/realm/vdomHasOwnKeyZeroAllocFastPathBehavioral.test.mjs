import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const FILES = [
	'src/vdom/WorkerBrowserParityApis.ts',
	'src/vdom/HeapSuspend.ts',
	'src/vdom/ShadowFrame.ts',
	'src/vdom/ViewportHost.ts',
	'src/vdom/WorkerDomBridge.ts',
	'src/vdom/vdomWorker.ts',
];

function hasOwnKey(obj) {
	for (const k in obj) {
		if (Object.prototype.hasOwnProperty.call(obj, k)) return true;
	}
	return false;
}

test('src/vdom emptiness checks avoid Object.keys().length allocations', () => {
	for (const file of FILES) {
		const src = readFileSync(file, 'utf8');
		assert.equal(
			/Object\.keys\([^)]*\)\.length/.test(src),
			false,
			`expected no Object.keys().length in ${file}`,
		);
	}
});

test('hasOwnKey matches Object.keys().length > 0 across object shapes', () => {
	const cases = [
		{},
		{ a: 1 },
		{ a: undefined },
		Object.create({ inherited: 1 }),
		Object.assign(Object.create({ inherited: 1 }), { own: 2 }),
		Object.create(null),
		Object.assign(Object.create(null), { own: 'x' }),
	];
	for (const obj of cases) {
		assert.equal(hasOwnKey(obj), Object.keys(obj).length > 0);
	}
});
