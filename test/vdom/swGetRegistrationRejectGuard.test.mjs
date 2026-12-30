import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('extensions runtime serviceWorker getRegistration rejects on invalid URL', () => {
	const src = fs.readFileSync(
		'src/extensions/runtime/serviceWorker.ts',
		'utf8',
	);
	const start = src.indexOf("ownMethod(container, 'getRegistration'");
	assert.ok(start !== -1, 'getRegistration handler should exist');
	const slice = src.slice(start, start + 350);
	assert.ok(
		slice.includes('try {') &&
			slice.includes('return natives.Promise.reject(error);'),
		'getRegistration should catch URL errors and return a rejected promise',
	);
});
