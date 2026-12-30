import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 800) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('serveTransport connect validates url once and closes socket on invalid url', () => {
	const source = read('src/transport/serveTransport.ts');
	const body = sliceAfter(
		source,
		'connect: async ({ url, protocols, requestHeaders, port: socket }) => {',
		400,
	);
	assert.match(
		body,
		/let parsedUrl: URL;\s*try\s*\{\s*parsedUrl = new URL\(url\);\s*\}\s*catch\s*\{[\s\S]*socket\.close\(\);[\s\S]*return \[\{ result: 'failure', error: 'invalid url' \}, \[\]\];/,
	);
});

test('serveTransport connect clears decorate timer without unhandled finally rejection', () => {
	const source = read('src/transport/serveTransport.ts');
	const body = sliceAfter(
		source,
		'const clearDecorateTimer = () => clearTimeout(decorateTimer);',
		450,
	);
	assert.match(
		body,
		/const decorateCall = decorate\(parsedUrl, given\);\s*decorateCall\.then\(clearDecorateTimer, clearDecorateTimer\);\s*const decorated = await Promise\.race\(\[/,
	);
	assert.doesNotMatch(body, /\.finally\(/);
});
