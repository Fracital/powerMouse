import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('registry #contentScriptFile decodes key once inside try/catch', () => {
	const src = fs.readFileSync('src/server/extensions/registry.ts', 'utf8');
	const start = src.indexOf('#contentScriptFile(');
	assert.ok(start !== -1, '#contentScriptFile should exist');
	const slice = src.slice(start, start + 1200);
	assert.ok(
		slice.includes('decodedKey = decodeURIComponent(key);'),
		'#contentScriptFile should decode key once into decodedKey',
	);
	assert.ok(
		slice.includes('try {') && slice.includes('catch {'),
		'#contentScriptFile should wrap decodeURIComponent in try/catch',
	);
	assert.ok(
		slice.includes('candidate.key === decodedKey'),
		'#contentScriptFile should compare against decodedKey',
	);
});
