import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

test('ScopedCSS stripComments uses ConsString concat and preserves comment/string/escape semantics', () => {
	const src = readFileSync(path.join(root, 'src/vdom/ScopedCSS.ts'), 'utf8');
	const match = src.match(/function stripComments\([\s\S]*?\n\}/);
	assert.ok(match, 'stripComments helper should exist');
	assert.match(match[0], /let out = '';/);
	assert.doesNotMatch(match[0], /parts\.push/);

	const js = esbuild.transformSync(match[0], { loader: 'ts' }).code;
	const stripComments = new Function(`${js}; return stripComments;`)();

	assert.equal(stripComments('a{color:red}'), 'a{color:red}');
	assert.equal(stripComments('/*lead*/a{color:red}'), 'a{color:red}');
	assert.equal(stripComments('a{/*1*/color:/*2*/red;/*3*/}'), 'a{color:red;}');
	assert.equal(stripComments('a{content:"/*keep*/"}'), 'a{content:"/*keep*/"}');
	assert.equal(stripComments("a{content:'/*keep*/'}"), "a{content:'/*keep*/'}");
	assert.equal(
		stripComments('a{content:"a\\"/*keep*/b"}/*drop*/'),
		'a{content:"a\\"/*keep*/b"}',
	);
	assert.equal(stripComments('a{x:\\/*keep*/}'), 'a{x:\\/*keep*/}');
	assert.equal(stripComments('a{color:red}/*unclosed'), 'a{color:red}');
});
