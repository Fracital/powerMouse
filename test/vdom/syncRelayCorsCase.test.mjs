import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('syncRelay matches CORS response header names case-insensitively', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/inject/dom/syncRelay.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'if (answer.headers[i][0].toLowerCase() === name) return answer.headers[i][1];',
		),
		'syncRelay CORS header lookup must lowercase header names',
	);
});
