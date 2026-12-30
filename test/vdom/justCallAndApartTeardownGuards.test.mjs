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

test('justCallStomp isolates port.close, attempt.abort, and channel.port2.close', () => {
	const source = read('src/controller/justCallStomp.ts');
	const body = sliceAfter(source, 'else throw new Error(heard.failed);', 520);
	assert.match(
		body,
		/try\s*\{\s*port\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*attempt\.abort\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*channel\.port2\.close\(\);\s*\}\s*catch/,
	);
	const replaceBody = sliceAfter(source, 'this.#routed = routed;', 160);
	assert.match(
		replaceBody,
		/try\s*\{\s*this\.#port\?\.close\(\);\s*\}\s*catch[\s\S]*this\.#port = port;/,
	);
});

test('apart.ts fail() isolates currentRpc.abort() before element.remove() and resolve(null)', () => {
	const source = read('src/controller/apart.ts');
	const body = sliceAfter(source, 'port1 = null;', 260);
	assert.match(
		body,
		/try\s*\{\s*currentRpc\?\.abort\('apart agent timed out'\);\s*\}\s*catch[\s\S]*element\.remove\(\);[\s\S]*resolve\(null\);/,
	);
});
