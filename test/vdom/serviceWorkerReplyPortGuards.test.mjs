import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');

function sliceAfter(source, marker, length) {
	const index = source.indexOf(marker);
	assert.notEqual(index, -1, `missing marker: ${marker}`);
	return source.slice(index, index + length);
}

test('server/serviceWorker.ts guards reply and chooser port postMessage calls', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/serviceWorker.ts'),
		'utf8',
	);
	const permEarly = sliceAfter(
		source,
		'if (!reply || !ref || !ready || !source) {',
		160,
	);
	assert.match(
		permEarly,
		/try\s*\{\s*reply\?\.postMessage\(null\);\s*\}\s*catch\s*\{/,
	);

	const goneBody = sliceAfter(
		source,
		"reply.addEventListener('close', () => gone.port1.close());",
		220,
	);
	assert.match(
		goneBody,
		/try\s*\{\s*gone\.port1\.postMessage\(null\);\s*\}\s*catch\s*\{/,
	);

	const passkeyBody = sliceAfter(
		source,
		"if ('error' in ceremony || !('type' in ceremony)) {",
		160,
	);
	assert.match(
		passkeyBody,
		/try\s*\{\s*reply\.postMessage\(ceremony\);\s*\}\s*catch\s*\{/,
	);

	const swApiBody = sliceAfter(
		source,
		'const answer = (value: ApiReply) => {',
		300,
	);
	assert.match(
		swApiBody,
		/catch\s*\(error\)\s*\{\s*try\s*\{\s*reply\?\.postMessage\(/,
	);
});
