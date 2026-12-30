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

test('serviceWorker guards SW_REVIVE broadcast and permission reply postMessage', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/server/serviceWorker.ts'),
		'utf8',
	);
	const revive = sliceAfter(source, 'setTimeout(async () => {', 450);
	assert.match(revive, /try\s*\{[\s\S]*client\.postMessage\(/);
	assert.match(revive, /catch\s*\{[\s\S]*client navigated away/);

	const permReply = sliceAfter(
		source,
		'// reply port closed before work settled',
		100,
	);
	assert.match(permReply, /reply port closed before work settled/);
});
