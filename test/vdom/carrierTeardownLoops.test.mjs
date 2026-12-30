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

test('carrierClient isolates rider teardown loops', () => {
	const source = read('src/transport/carrierClient.ts');
	const gone = sliceAfter(
		source,
		"rpc.abort('the carrier host is gone');",
		260,
	);
	assert.match(
		gone,
		/for \(const end of \[\.\.\.link\.riders\]\)\s*\{\s*try\s*\{\s*end\(true\);\s*\}\s*catch/,
	);

	const hide = sliceAfter(
		source,
		"addEventListener('pagehide', (event) => {",
		360,
	);
	assert.match(
		hide,
		/for \(const end of \[\.\.\.link\.riders\]\)\s*\{\s*try\s*\{\s*end\(false\);\s*\}\s*catch/,
	);
});

test('carrierHost forget() and sweep isolate rider drop and port close', () => {
	const source = read('src/transport/carrierHost.ts');
	const forget = sliceAfter(source, 'if (!clients.delete(rpc)) return;', 560);
	assert.match(
		forget,
		/for \(const rider of \[\.\.\.client\.riders\]\)\s*\{\s*try\s*\{\s*rider\.relay\.drop\(rider\);\s*\}\s*catch/,
	);
	assert.match(forget, /try\s*\{\s*client\.watch\?\.close\(\);\s*\}\s*catch/);
	assert.match(forget, /try\s*\{\s*client\.port\.close\(\);\s*\}\s*catch/);

	const sweep = sliceAfter(source, 'if (silent >= client.goneMs) {', 600);
	assert.match(
		sweep,
		/for \(const rider of \[\.\.\.client\.riders\]\)\s*\{\s*try\s*\{\s*rider\.relay\.drop\(rider\);\s*\}\s*catch/,
	);
	assert.match(sweep, /try\s*\{\s*client\.watch\?\.close\(\);\s*\}\s*catch/);
	assert.match(sweep, /try\s*\{\s*client\.port\.close\(\);\s*\}\s*catch/);
});
