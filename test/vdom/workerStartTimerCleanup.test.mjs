import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('workerStart.ts clears PRIVATE_URL_MS timer when release runs early', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/inject/workerStart.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'const release = () => { if (released) return; released = true; clearTimeout(timer);',
		),
		'workerStart release() must clear the PRIVATE_URL_MS timer',
	);
	assert.ok(
		src.includes('const timer = setTimeout(release, PRIVATE_URL_MS);'),
		'workerStart must store the PRIVATE_URL_MS timeout handle',
	);
});
