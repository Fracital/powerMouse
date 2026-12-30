import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '..', '..');

function sliceAfter(source, needle, length) {
	const index = source.indexOf(needle);
	assert.notEqual(index, -1, `Expected to find ${needle}`);
	return source.slice(index, index + length);
}

test('extension Context.post guards BroadcastChannel postMessage and returns boolean', () => {
	const src = readFileSync(
		resolve(root, 'src/extensions/runtime/context.ts'),
		'utf8',
	);
	const body = sliceAfter(src, 'post(message: BusMessage): boolean {', 180);
	assert.match(
		body,
		/try\s*\{[\s\S]*this\.bus\.postMessage\(message\);[\s\S]*return true;[\s\S]*\}\s*catch\s*\{[\s\S]*return false;[\s\S]*\}/,
	);
});

test('extension Context pagehide clears pending announce timer before posting bye', () => {
	const src = readFileSync(
		resolve(root, 'src/extensions/runtime/context.ts'),
		'utf8',
	);
	const body = sliceAfter(
		src,
		"listen(natives.global, 'pagehide', () => {",
		240,
	);
	assert.match(
		body,
		/if\s*\(this\.#announce\)\s*\{[\s\S]*clearTimeout\(this\.#announce\);[\s\S]*this\.#announce = 0;[\s\S]*\}/,
	);
	assert.match(body, /this\.post\(\{\s*t:\s*'bye',\s*ctx:\s*this\.id\s*\}\);/);
});

test('extension messaging finishes immediately when ctx.post fails', () => {
	const src = readFileSync(
		resolve(root, 'src/extensions/runtime/messaging.ts'),
		'utf8',
	);
	assert.match(src, /if\s*\(!ctx\.post\(packet\)\)\s*finish\(undefined\);/);
});
