import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

const shimSource = fs.readFileSync(
	new URL('../../src/direct/shim.ts', import.meta.url),
	'utf8',
);

const start = shimSource.indexOf('function splitIncompleteWrite(');
const end = shimSource.indexOf('\nfunction isStylesheetRel(');
assert.ok(start >= 0 && end > start, 'splitIncompleteWrite not found');

const fnSource = shimSource.slice(start, end);
const built = esbuild.transformSync(`export ${fnSource}`, {
	loader: 'ts',
	target: 'es2022',
});
const { splitIncompleteWrite } = await import(
	`data:text/javascript;base64,${Buffer.from(built.code).toString('base64')}`
);

test('splitIncompleteWrite: returns plain text without < unchanged', () => {
	assert.deepEqual(splitIncompleteWrite(''), ['', '']);
	assert.deepEqual(splitIncompleteWrite('hello world'), ['hello world', '']);
	const big = 'plain text 1234 '.repeat(1024);
	assert.deepEqual(splitIncompleteWrite(big), [big, '']);
});

test('splitIncompleteWrite: passes through complete HTML markup', () => {
	const html = '<div><p>hi</p><script>1</script><style>a{}</style></div>';
	assert.deepEqual(splitIncompleteWrite(html), [html, '']);
	const wsClose = '<SCRIPT>1</script  ><STYLE>a{}</STYLE\n>';
	assert.deepEqual(splitIncompleteWrite(wsClose), [wsClose, '']);
});

test('splitIncompleteWrite: holds unclosed script, style, and tag fragments', () => {
	assert.deepEqual(splitIncompleteWrite('<div>hi</div><script>const x = 1;'), [
		'<div>hi</div>',
		'<script>const x = 1;',
	]);
	assert.deepEqual(splitIncompleteWrite('<script>ok</script><SCRIPT>next'), [
		'<script>ok</script>',
		'<SCRIPT>next',
	]);
	assert.deepEqual(splitIncompleteWrite('<p>a</p><STYLE>body { color: red'), [
		'<p>a</p>',
		'<STYLE>body { color: red',
	]);
	assert.deepEqual(splitIncompleteWrite('<script>1</script><style>unclosed'), [
		'<script>1</script>',
		'<style>unclosed',
	]);
	assert.deepEqual(splitIncompleteWrite('<p>ok</p><div class="a'), [
		'<p>ok</p>',
		'<div class="a',
	]);
});
