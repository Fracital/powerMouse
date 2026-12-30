import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/inject/legacyFileSystem.ts', 'utf8');

test('legacyFileSystem guards new URL(location.href) fallback with try/catch', () => {
	const idx = source.indexOf('let real = (client as { realOrigin');
	assert.ok(idx !== -1, 'expected realOrigin fallback block');
	const slice = source.slice(idx, idx + 220);
	assert.ok(
		slice.includes('try {') &&
			slice.includes('real = new URL(client.global.location.href).origin;') &&
			slice.includes('real = page.origin;'),
		'expected try/catch falling back to page.origin',
	);
});
