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

test('VirtualSharedWorker guards workerPort postMessage and close', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/realm/mdnIndexedDbAndWorkers.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		'const workerPort = workerPorts.get(portId);',
		900,
	);
	assert.match(
		body,
		/try\s*\{\s*workerPort\.postMessage\(parsed\);\s*\}\s*catch\s*\(err\)\s*\{/,
	);
	assert.match(body, /try\s*\{\s*workerPort\.close\(\);\s*\}\s*catch\s*\{/);
});

test('environment.ts #trackConnection uses then(remove, remove) on closed promise', () => {
	const source = fs.readFileSync(
		path.join(repoRoot, 'src/realm/environment.ts'),
		'utf8',
	);
	const body = sliceAfter(
		source,
		"if (evTarget.closed && typeof evTarget.closed.then === 'function')",
		220,
	);
	assert.match(body, /evTarget\.closed\.then\(remove,\s*remove\);/);
	assert.doesNotMatch(body, /\.finally\(/);
});
