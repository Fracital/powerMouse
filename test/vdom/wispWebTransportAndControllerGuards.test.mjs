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

test('wispWebTransport #choice close attaches rejection handler', () => {
	const source = read('src/transport/wispWebTransport.ts');
	const body = sliceAfter(
		source,
		'// no transport will ride what was opened',
		320,
	);
	assert.match(
		body,
		/this\.#choice\?\.then\(\s*\(\{ open \}\) => \{[\s\S]*?open\?\.close\(\);[\s\S]*?\},\s*\(\) => \{\},?\s*\);/,
	);
});

test('site.ts guards bus relay postMessage', () => {
	const source = read('src/controller/site.ts');
	const body = sliceAfter(source, "if (typeof message.id === 'string')", 200);
	assert.match(
		body,
		/try\s*\{\s*buses\.get\(message\.id\)\?\.postMessage\(message\.m\);\s*\}\s*catch/,
	);
});

test('justCallStomp guards failed, save, and write postMessage calls', () => {
	const source = read('src/controller/justCallStomp.ts');
	const failCatch = sliceAfter(source, 'if (error === STOPPED) return;', 250);
	assert.match(
		failCatch,
		/try\s*\{\s*this\.#port\?\.postMessage\(\{ failed: true \}\);\s*\}\s*catch/,
	);

	const save = sliceAfter(source, 'const done = saved(port);', 250);
	assert.match(save, /try\s*\{\s*port\.postMessage\(\{\s*save: downloadName\(/);

	const write = sliceAfter(
		source,
		'if (told) void this.#told(told, port);',
		250,
	);
	assert.match(
		write,
		/try\s*\{\s*port\.postMessage\(\{\s*write: \{ url: shown,[\s\S]*?\}\);\s*\}\s*catch\s*\{\s*port\.close\(\);\s*\}/,
	);
});
