import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/server/rewrites.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { withRefreshMeta } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('withRefreshMeta injects meta after doctype even with leading comments', () => {
	assert.equal(
		withRefreshMeta('<!-- lead -->\n<!doctype html><html></html>', '5;url=/a'),
		'<!-- lead -->\n<!doctype html><meta http-equiv="refresh" content="5;url=/a"><html></html>',
	);
	assert.equal(
		withRefreshMeta('\uFEFF<!-- a --><!-- b --><!DOCTYPE html><body>', '0'),
		'\uFEFF<!-- a --><!-- b --><!DOCTYPE html><meta http-equiv="refresh" content="0"><body>',
	);
	assert.equal(
		withRefreshMeta('<!-- only comment --><html></html>', '1'),
		'<meta http-equiv="refresh" content="1"><!-- only comment --><html></html>',
	);
});
