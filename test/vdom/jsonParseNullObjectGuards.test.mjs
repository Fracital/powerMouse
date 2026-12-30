import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const permissionsSource = fs.readFileSync('src/server/permissions.ts', 'utf8');
const shadowFrameSource = fs.readFileSync('src/vdom/ShadowFrame.ts', 'utf8');

test('permissions.ts validates JSON.parse result is a non-null non-array object', () => {
	const idx = permissionsSource.indexOf('body = JSON.parse(text);');
	assert.ok(idx !== -1, 'expected JSON.parse in permissions.ts');
	assert.ok(
		permissionsSource
			.slice(idx, idx + 140)
			.includes(
				"if (!body || typeof body !== 'object' || Array.isArray(body))",
			),
		'expected object guard after JSON.parse(text)',
	);
});

test('ShadowFrame.ts validates procedural JSON.parse results are non-null objects', () => {
	const matches = shadowFrameSource.match(
		/f &&\s+typeof f === 'object' &&\s+f\.action\?\.type === 'style'/g,
	);
	assert.equal(matches?.length, 2, 'expected both procedural sites guarded');
});
