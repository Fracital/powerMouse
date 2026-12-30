import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 500) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('Cookies changesTold clears timeout timer when all notifications settle first', () => {
	const source = read('src/server/Cookies.ts');
	const body = sliceAfter(source, 'export function changesTold(', 460);
	assert.match(
		body,
		/const all = Promise\.all\(telling\)\.then\(\(\) => \{\}\);/,
	);
	assert.match(body, /all\.then\(clearTimer, clearTimer\);/);
	assert.match(body, /timer = setTimeout\(resolve, ms\);/);
});

test('rewrites CORS preflight race handles late fetch rejection after abort', () => {
	const source = read('src/server/rewrites.ts');
	const body = sliceAfter(
		source,
		'const preflight = rewriter.bare.fetch(',
		480,
	);
	assert.match(body, /preflight\.catch\(\(\) => \{\}\);/);
	assert.match(
		body,
		/const answer = await Promise\.race\(\[preflight, abortedSoon\]\);/,
	);
});
