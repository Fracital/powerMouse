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

test('serviceWorker crossSite parses routed.url once with try/catch and reuses routedURL', () => {
	const source = read('src/server/serviceWorker.ts');
	const body = sliceAfter(source, 'let routedURL: URL;', 400);
	assert.match(
		body,
		/let routedURL: URL;\s*try\s*\{\s*routedURL = new URL\(routed\.url\);\s*\}\s*catch\s*\{\s*return here\(\);\s*\}/,
	);
	assert.match(
		body,
		/proxyOrigins\(ref\.config\)\.includes\(routedURL\.origin\)/,
	);
	assert.match(body, /unwrapRoute\(routedURL, server\.codec, ref\.directory\)/);

	const coop = sliceAfter(source, "coop?.[3] === 'same-origin' &&", 120);
	assert.match(coop, /!switchesGroup\(coop, '', routedURL\.origin\)/);
});
