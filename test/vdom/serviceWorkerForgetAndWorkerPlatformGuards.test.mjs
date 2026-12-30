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

test('serviceWorker forget() isolates ref.rpc.abort() before closing transport/pool/port', () => {
	const source = read('src/server/serviceWorker.ts');
	const body = sliceAfter(
		source,
		'remoteExtensions.delete(ref.directory);',
		260,
	);
	assert.match(
		body,
		/try\s*\{\s*ref\.rpc\.abort\(reason\);\s*\}\s*catch[\s\S]*ref\.transport\.close\(reason\);/,
	);
});

test('WorkerPlatformApis terminate() isolates worker.terminate() errors', () => {
	const source = read('src/vdom/WorkerPlatformApis.ts');
	const body = sliceAfter(source, 'this.nativeWorker = null;', 260);
	assert.match(
		body,
		/try\s*\{\s*worker\?\.terminate\(\);\s*\}\s*catch[\s\S]*finally\s*\{\s*this\.revokeOwnedBlobUrls\(\);\s*\}/,
	);
});
