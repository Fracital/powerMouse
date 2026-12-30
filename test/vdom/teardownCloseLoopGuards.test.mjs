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

test('serviceWorker forget() isolates transport, pool, modules, and port teardown', () => {
	const source = read('src/server/serviceWorker.ts');
	const body = sliceAfter(source, 'function forget(ref: ControllerRef,', 800);
	assert.match(
		body,
		/try\s*\{\s*ref\.transport\.close\(reason\);\s*\}\s*catch/,
	);
	assert.match(body, /try\s*\{\s*ref\.pool\?\.close\(\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*ref\.dropModules\?\.\(\);\s*\}\s*catch/);
	assert.match(body, /try\s*\{\s*ref\.port\.close\(\);\s*\}\s*catch/);
});

test('serviceWorkers #kill() guards instance.port.close before stopping host', () => {
	const source = read('src/server/serviceWorkers.ts');
	const body = sliceAfter(
		source,
		"instance.rpc.abort('The worker stopped');",
		600,
	);
	assert.match(
		body,
		/try\s*\{\s*instance\.port\?\.close\(\);\s*\}\s*catch[\s\S]*instance\.host\.stop\(instance\.id\);/,
	);
});

test('jarDB stale port cleanup guards port.close', () => {
	const source = read('src/server/jarDB.ts');
	const body = sliceAfter(source, 'for (const stale of dead)', 300);
	assert.match(body, /try\s*\{\s*stale\.jar\.port\.close\(\);\s*\}\s*catch/);
});

test('controller index.ts guards adblock port close loops', () => {
	const source = read('src/controller/index.ts');
	const first = sliceAfter(source, 'this.#instance = undefined;', 450);
	assert.match(
		first,
		/for \(const port of this\.#adblockPorts\.values\(\)\)\s*\{\s*try\s*\{\s*port\.close\(\);\s*\}\s*catch/,
	);
	const second = sliceAfter(source, 'this.#worker.terminate();', 350);
	assert.match(
		second,
		/for \(const port of this\.#adblockPorts\.values\(\)\)\s*\{\s*try\s*\{\s*port\.close\(\);\s*\}\s*catch/,
	);
});
