import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 360) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('h3Thread connect() maybeClosePort() isolates port1.close()', () => {
	const source = read('src/transport/http3/h3Thread.ts');
	const body = sliceAfter(source, 'if (readEnded && writeEnded) {', 180);
	assert.match(body, /try\s*\{\s*port1\.close\(\);\s*\}\s*catch/);
});

test('h3Thread connect() catch isolates port1.close() before reader.cancel() and writer.close()', () => {
	const source = read('src/transport/http3/h3Thread.ts');
	const body = sliceAfter(
		source,
		'readEnded = true;\n\t\t\t\twriteEnded = true;',
		260,
	);
	assert.match(
		body,
		/try\s*\{\s*port1\.close\(\);\s*\}\s*catch[\s\S]*reader\.cancel\(\)\.catch\(ignore\);[\s\S]*writer\.close\(\)\.catch\(ignore\);/,
	);
});
