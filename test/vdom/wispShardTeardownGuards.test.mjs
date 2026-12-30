import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 320) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('wispWebTransport isolates synchronous close errors on losing and unused carriers', () => {
	const source = read('src/transport/wispWebTransport.ts');
	const loserBody = sliceAfter(
		source,
		'const loser = (other: Promise<OpenCarrier | null>) =>',
		260,
	);
	assert.match(loserBody, /try\s*\{\s*open\?\.close\(\);\s*\}\s*catch/);
	const choiceBody = sliceAfter(source, 'void this.#choice?.then(', 260);
	assert.match(choiceBody, /try\s*\{\s*open\?\.close\(\);\s*\}\s*catch/);
});

test('ShardedTransport close() isolates rpc.abort() before worker.terminate()', () => {
	const source = read('src/transport/ShardedTransport.ts');
	const body = sliceAfter(source, 'const end = () => {', 300);
	assert.match(
		body,
		/try\s*\{\s*this\.#rpc\.abort\('the transport shard closed'\);\s*\}\s*catch[\s\S]*this\.#worker\.terminate\(\);/,
	);
});
