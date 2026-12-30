import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 350) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('RevivingTransport guards backoff race against late abort rejection', () => {
	const source = read('src/transport/RevivingTransport.ts');
	const body = sliceAfter(
		source,
		'const waitingBackoff = backoff(attempt, signal).then(() => false);',
		200,
	);
	assert.match(body, /waitingBackoff\.catch\(ignore\);/);
	assert.match(body, /await Promise\.race\(\[refused, waitingBackoff\]\)/);
});

test('Http3Transport clears #pending via then handlers instead of unhandled finally()', () => {
	const source = read('src/transport/http3/Http3Transport.ts');
	const body = sliceAfter(source, 'pending = this.#connect(origin, alt);', 260);
	assert.match(body, /pending\.then\(clearPending, clearPending\);/);
	assert.doesNotMatch(body, /\.finally\(/);
});
