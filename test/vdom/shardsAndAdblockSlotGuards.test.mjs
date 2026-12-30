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

test('shards.ts serveRaw and rawOverPort guard port.postMessage', () => {
	const source = read('src/transport/shards.ts');
	const serve = sliceAfter(source, 'export function serveRaw(', 400);
	assert.match(
		serve,
		/if \(closed\) return;\s*try\s*\{\s*port\.postMessage\(message, transfer\);\s*\}\s*catch/,
	);

	const raw = sliceAfter(source, 'export function rawOverPort(', 600);
	assert.match(
		raw,
		/if \(ended\) return;\s*try\s*\{\s*port\.postMessage\(message, transfer\);\s*\}\s*catch/,
	);
});

test('controller index.ts adblock slot mount, reveal, and collapse guard port.postMessage', () => {
	const source = read('src/controller/index.ts');
	const mount = sliceAfter(source, 'mount: (slotUrl, options) => {', 300);
	assert.match(mount, /try\s*\{\s*port\.postMessage\(\{\s*type: 'mount'/);

	const reveal = sliceAfter(source, 'reveal: () => {', 400);
	assert.match(
		reveal,
		/try\s*\{\s*port\.postMessage\(\{ type: 'reveal', slotId \}\);\s*\}\s*catch/,
	);
	assert.match(
		reveal,
		/try\s*\{\s*port\.postMessage\(\{ type: 'collapse', slotId \}\);\s*\}\s*catch/,
	);
});
