import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

function sliceAfter(source, marker, length = 420) {
	const idx = source.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return source.slice(idx, idx + length);
}

test('StompVM disposeContext() isolates environment and backend dispose()', () => {
	const source = read('src/realm/StompVM.ts');
	const body = sliceAfter(source, 'export function disposeContext(', 380);
	assert.match(
		body,
		/try\s*\{\s*record\.environment\.dispose\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*record\.backend\.dispose\(\);\s*\}\s*catch/,
	);
});

test('StompRealm dispose() isolates membrane, environment, and backend dispose()', () => {
	const source = read('src/realm/StompRealm.ts');
	const body = sliceAfter(
		source,
		'ORIGIN_REALMS.delete(this.#registeredOrigin);',
		540,
	);
	assert.match(
		body,
		/try\s*\{\s*this\.#membrane\.dispose\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*this\.environment\.dispose\(\);\s*\}\s*catch[\s\S]*this\.#moduleCache\.clear\(\);[\s\S]*try\s*\{\s*this\.#backend\.dispose\(\);\s*\}\s*catch/,
	);
});
