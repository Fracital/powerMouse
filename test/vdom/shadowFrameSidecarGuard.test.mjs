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

test('vdom/ShadowFrame.ts guards remoteSidecar.postMessage', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/vdom/ShadowFrame.ts'),
		'utf8',
	);
	const body = sliceAfter(source, "customKind === 'REMOTE_SW_POST'", 260);
	assert.match(
		body,
		/try\s*\{\s*this\.remoteSidecar\.postMessage\([\s\S]*?\);\s*\}\s*catch\s*\{/,
	);
});
