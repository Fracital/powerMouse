import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('uncontrolledCopies.ts clears 30s revoke timer when end() runs early', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/inject/dom/uncontrolledCopies.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'const end = () => { if (ended) return; ended = true; clearTimeout(timer); revoke(live); };',
		),
		'uncontrolledCopies end() must clear the 30s revoke timer',
	);
	assert.ok(
		src.includes('const timer = setTimeout(end, 30_000);'),
		'uncontrolledCopies must store the 30s revoke timeout handle',
	);
});
