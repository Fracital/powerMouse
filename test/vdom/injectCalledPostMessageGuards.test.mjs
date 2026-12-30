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

test('calledFrames send guards portPost and returns boolean', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/calledFrames.ts'),
		'utf8',
	);
	const body = sliceAfter(
		src,
		'const send = (port: MessagePort, message: object) =>',
		220,
	);
	assert.match(
		body,
		/try\s*\{[\s\S]*Reflect\.apply\(portPost, port, \[message\]\);[\s\S]*return true;[\s\S]*\}\s*catch\s*\(error\)\s*\{[\s\S]*return false;[\s\S]*\}/,
	);
});

test('calledFrames call ends timers and closes port when send or windowPost fails', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/calledFrames.ts'),
		'utf8',
	);
	const body = sliceAfter(src, 'let cancel: (() => void) | undefined;', 2600);
	assert.match(
		body,
		/if\s*\(!send\(port,\s*\{\s*ping:\s*\+\+pings\s*\}\)\)\s*end\(null\);/,
	);
	assert.match(
		body,
		/if\s*\(\s*!send\(port,\s*\{\s*call:\s*\{[\s\S]*?\.\.\.\(how\.policy[\s\S]*?\},?\s*\}\)\s*\)\s*end\(null\);/,
	);
	assert.match(
		body,
		/try\s*\{[\s\S]*?Reflect\.apply\(windowPost, win,[\s\S]*?\}\s*catch\s*\(error\)\s*\{[\s\S]*?cancel\?\.\(\);[\s\S]*?port\.onmessage = null;[\s\S]*?if \(kid\.calling === port\) release\(kid\);[\s\S]*?port\.close\(\);[\s\S]*?return;[\s\S]*?\}/,
	);
});

test('calledHooks tell guards port postMessage and askToken cleans up on failure', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/calledHooks.ts'),
		'utf8',
	);
	const body = sliceAfter(src, 'const tell = (message: object) =>', 900);
	assert.match(
		body,
		/try\s*\{[\s\S]*Reflect\.apply\(post, port, \[message\]\);[\s\S]*return true;[\s\S]*\}\s*catch\s*\(error\)\s*\{[\s\S]*return false;[\s\S]*\}/,
	);
	assert.match(
		body,
		/if\s*\(!tell\(\{\s*op:\s*'token',\s*id,\s*routed\s*\}\)\)\s*\{[\s\S]*?clearTimeout\(timer\);[\s\S]*?asked\.delete\(id\);[\s\S]*?resolve\(null\);[\s\S]*?\}/,
	);
});

test('Adblock replacer slot callback guards port.postMessage', () => {
	const src = readFileSync(
		resolve(root, 'src/inject/dom/modules/Adblock.ts'),
		'utf8',
	);
	const body = sliceAfter(src, '(slot) => {', 180);
	assert.match(
		body,
		/try\s*\{[\s\S]*port\?\.postMessage\(slot\);[\s\S]*\}\s*catch\s*\(error\)\s*\{/,
	);
});
