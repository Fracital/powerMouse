import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { createDataURI, parseDataURI } from './src/routeURL.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { createDataURI, parseDataURI } = mod;

describe('src/routeURL.ts parseDataURI and createDataURI base64 token rules', () => {
	test('decodes only trailing ;base64 case-insensitively in parseDataURI', () => {
		assert.equal(parseDataURI('text/plain;BASE64,SGVsbG8=').data, 'Hello');
		assert.equal(
			parseDataURI('text/plain;charset=utf-8;Base64,SGVsbG8=').data,
			'Hello',
		);
		assert.equal(
			parseDataURI('text/plain;base64;charset=utf-8,Hello%20World').data,
			'Hello World',
		);
	});

	test('encodes only trailing ;base64 case-insensitively in createDataURI', () => {
		assert.equal(
			createDataURI({
				mime: 'text/plain',
				attributes: ['BASE64'],
				data: 'Hello',
			}),
			'data:text/plain;BASE64,SGVsbG8=',
		);
		assert.equal(
			createDataURI({
				mime: 'text/plain',
				attributes: ['base64', 'charset=utf-8'],
				data: 'Hello World',
			}),
			'data:text/plain;base64;charset=utf-8,Hello%20World',
		);
	});
});
