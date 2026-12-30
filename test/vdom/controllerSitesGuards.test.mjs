import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 700) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('sites #ask() attaches catch to raced rpc call', () => {
	const source = read('src/controller/sites.ts');
	const body = sliceAfter(
		source,
		'async #ask<M extends keyof AgentBound>(',
		420,
	);
	assert.match(
		body,
		/const call = agent\.rpc\.call\(method, args\);\s*call\.catch\(ignore\);\s*try\s*\{\s*return await Promise\.race\(\[\s*call,/,
	);
});

test('sites #kill() isolates cleanup, port close, rpc abort, and element remove errors', () => {
	const source = read('src/controller/sites.ts');
	const body = sliceAfter(
		source,
		'#kill(origin: string, error: unknown) {',
		1000,
	);
	assert.match(body, /try\s*\{\s*agent\.cleanup\?\.\(\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*agent\.port\?\.close\(\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*agent\.rpc\.abort\(/);
	assert.match(body, /try\s*\{\s*agent\.port1\?\.close\(\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*agent\.element\.remove\(\);\s*\}\s*catch/);
});
