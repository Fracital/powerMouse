import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadOrb() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { orbSniff } from './src/server/orb.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

const enc = new TextEncoder();

test('orbSniff classifies JSON, HTML, XML, JS, CSS, and plain text payloads', async () => {
	const { orbSniff } = await loadOrb();

	// JSON (orbSniff returns true to block, false to allow)
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode('{"ok":true}'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/octet-stream' }),
			200,
			enc.encode(')]}\'\n{"ok":true}'),
		),
		true,
	);

	// HTML
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('<!doctype html><html><body>hi</body></html>'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('console.log(1);'),
		),
		false,
	);

	// XML
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/xml' }),
			200,
			enc.encode('<?xml version="1.0"?><root/>'),
		),
		true,
	);

	// JavaScript and CSS sniff cleanly as not blocked (false)
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			200,
			enc.encode('window.__loaded = true;'),
		),
		false,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/css' }),
			200,
			enc.encode('body { color: red; }'),
		),
		false,
	);

	// Plain text with HTML/non-matching body
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			200,
			enc.encode('just plain text'),
		),
		false,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			200,
			enc.encode('<html><body>secret</body></html>'),
		),
		true,
	);
});
