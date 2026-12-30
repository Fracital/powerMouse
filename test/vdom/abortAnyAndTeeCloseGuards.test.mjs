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

test('VirtualAbortSignal.any() isolates cleanup errors before aborting composite', () => {
	const source = read('src/vdom/mdnDomCore.ts');
	const body = sliceAfter(
		source,
		'const onSourceAbort = (source: VirtualAbortSignal): void => {',
		280,
	);
	assert.match(
		body,
		/for \(const off of cleanups\)\s*\{\s*try\s*\{\s*off\(\);\s*\}\s*catch[\s\S]*cleanups\.length = 0;\s*composite\._abort\(source\.reason\);/,
	);
});

test('VirtualReadableStream.tee() isolates branch1/branch2 close and error calls', () => {
	const source = read('src/realm/mdnStreamsCrypto.ts');
	const body = sliceAfter(
		source,
		'const pullAlgorithm = (): Promise<void> => {',
		1200,
	);
	assert.match(
		body,
		/try\s*\{\s*branch1Controller\.close\(\);\s*\}\s*catch[\s\S]*try\s*\{\s*branch2Controller\.close\(\);\s*\}\s*catch/,
	);
	assert.match(
		body,
		/try\s*\{\s*branch1Controller\.error\(err\);\s*\}\s*catch[\s\S]*try\s*\{\s*branch2Controller\.error\(err\);\s*\}\s*catch/,
	);
});
