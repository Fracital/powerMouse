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

test('controller rewriteWorkers isolates port.close() in hand and ports loops', () => {
	const source = read('src/controller/rewriteWorkers.ts');
	const handBody = sliceAfter(
		source,
		'for (let i = count; i < ports.length; i++)',
		160,
	);
	assert.match(handBody, /try\s*\{\s*ports\[i\]\.close\(\);\s*\}\s*catch/);
	const portsBody = sliceAfter(source, 'ports(): MessagePort[] {', 520);
	assert.match(
		portsBody,
		/try\s*\{\s*channel\.port1\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*channel\.port2\.close\(\);\s*\}\s*catch/,
	);
});

test('controller remote close() isolates #rpc.abort() before element.remove() and releaseProfile()', () => {
	const source = read('src/controller/remote.ts');
	const idx = source.lastIndexOf('this.#stopWatch = undefined;');
	assert.notEqual(idx, -1, 'missing stopWatch marker');
	const body = source.slice(idx, idx + 220);
	assert.match(
		body,
		/try\s*\{\s*this\.#rpc\?\.abort\('Controller closed'\);\s*\}\s*catch[\s\S]*this\.element\.remove\(\);[\s\S]*releaseProfile\(\);/,
	);
});
