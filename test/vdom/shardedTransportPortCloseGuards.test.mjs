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

test('ShardedTransport connect() isolates port.close() before onclose and onerror', () => {
	const source = read('src/transport/ShardedTransport.ts');
	const closeBody = sliceAfter(
		source,
		"else if (message.type === 'close') {",
		360,
	);
	assert.match(
		closeBody,
		/try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*onclose\(message\.code, message\.reason\);/,
	);
	const failBody = sliceAfter(
		source,
		'for (const message of pending.splice(0)) deliver(message);',
		360,
	);
	assert.match(
		failBody,
		/try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*onerror\(result\.error\);[\s\S]*try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*onerror\(errorText\(error\)\);/,
	);
});

test('ShardedTransport raw() catch isolates port1.close() before ticket.done()', () => {
	const source = read('src/transport/ShardedTransport.ts');
	const body = sliceAfter(
		source,
		'{ instance: this.#instance, kind, url, port: port2 },',
		220,
	);
	assert.match(
		body,
		/try\s*\{\s*port1\.close\(\);\s*\}\s*catch[\s\S]*ticket\.done\(\);/,
	);
});
