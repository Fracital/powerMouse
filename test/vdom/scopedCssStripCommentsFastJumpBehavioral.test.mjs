import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadStripComments() {
	const src = await readFile('src/vdom/ScopedCSS.ts', 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: src + '\nexport { stripComments };',
			resolveDir: process.cwd() + '/src/vdom',
			sourcefile: 'ScopedCSS.ts',
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return (await import(dataUrl)).stripComments;
}

test('stripComments fast jump preserves exact handling of plain, quoted, escaped, and unclosed comments', async () => {
	const stripComments = await loadStripComments();

	// No comments -> exact same string returned.
	assert.equal(stripComments('a{color:red}'), 'a{color:red}');

	// Plain fast path (no quotes, no backslashes).
	assert.equal(
		stripComments('/* lead */a{/* mid */color:red;}/* trail */'),
		'a{color:red;}',
	);
	assert.equal(stripComments('a{color:red}/* unclosed'), 'a{color:red}');

	// Quoted strings keep /* ... */ intact.
	assert.equal(
		stripComments('a::before{content:"/* keep */"}/* drop */'),
		'a::before{content:"/* keep */"}',
	);
	assert.equal(
		stripComments("a::before{content:'/* keep single */'}/* drop */"),
		"a::before{content:'/* keep single */'}",
	);

	// Escaped quotes inside string do not close string prematurely.
	assert.equal(
		stripComments('a{content:"x\\"/*keep*/y"}/*drop*/'),
		'a{content:"x\\"/*keep*/y"}',
	);
	// Even number of backslashes before closing quote DOES close the string.
	assert.equal(
		stripComments('a{content:"x\\\\"}/*drop*/b{}'),
		'a{content:"x\\\\"}b{}',
	);
	// Escaped quote outside string does not open a string.
	assert.equal(
		stripComments('.foo\\"{color:red}/*drop*/'),
		'.foo\\"{color:red}',
	);
	// Only comment inside string -> original string returned intact.
	assert.equal(
		stripComments('a{content:"/* keep */"}'),
		'a{content:"/* keep */"}',
	);
	// Unclosed quote keeps trailing /* untouched.
	assert.equal(
		stripComments('a{content:"/* keep unclosed'),
		'a{content:"/* keep unclosed',
	);
});
