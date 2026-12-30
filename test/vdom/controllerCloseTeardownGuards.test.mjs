import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('StompController close() isolates abort, hub, clock, rpc, port, and worker teardown', () => {
	const source = read('src/controller/index.ts');
	const marker = 'this.#abort.abort();';
	const idx = source.lastIndexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	const body = source.slice(idx - 10, idx + 1250);
	assert.match(
		body,
		/try\s*\{\s*this\.#abort\.abort\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.#extensionHub\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.#clock\?\.terminate\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.#rpc\?\.abort\('Controller closed'\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.#port\?\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.#worker\.terminate\(\);\s*\}\s*catch/,
	);
});

test('StompController blocker port catch isolates ch.port1.close() and ch.port2.close()', () => {
	const source = read('src/controller/index.ts');
	const marker = 'satisfies BlockerServeMessage,';
	const idx = source.lastIndexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	const body = source.slice(idx, idx + 360);
	assert.match(
		body,
		/try\s*\{\s*ch\.port1\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*ch\.port2\.close\(\);\s*\}\s*catch/,
	);
});
