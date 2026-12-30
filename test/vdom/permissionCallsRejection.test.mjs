import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('permissionCalls positionCall handles request() rejection with fail(DENIED)', () => {
	const src = norm(
		readFileSync(
			resolve(root, 'src/inject/dom/modules/permissionCalls.ts'),
			'utf8',
		),
	);
	assert.ok(
		src.includes("void request(['geolocation']).then("),
		'positionCall must invoke request([geolocation])',
	);
	assert.ok(
		src.includes('() => fail(DENIED), );'),
		'positionCall must handle request([geolocation]) rejection by calling fail(DENIED)',
	);
});
