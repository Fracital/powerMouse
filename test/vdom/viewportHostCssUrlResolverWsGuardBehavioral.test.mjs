import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { fastCanonicalOrigin } = await loadModule('src/urlShape.ts');
const source = fs.readFileSync('src/vdom/ViewportHost.ts', 'utf8');

describe('src/vdom/ViewportHost makeCssUrlResolver ws/wss guard', () => {
	test('guards fastCanonicalOrigin to http/https scheme prefix', () => {
		assert.equal(
			source.includes(
				'rawUrl.length > 0 && rawUrl.charCodeAt(0) === 104\n\t\t\t\t\t? fastCanonicalOrigin(rawUrl)\n\t\t\t\t\t: null;',
			),
			true,
		);
		const guard = (rawUrl) =>
			rawUrl.length > 0 && rawUrl.charCodeAt(0) === 104
				? fastCanonicalOrigin(rawUrl)
				: null;
		assert.equal(guard('ws://example.com/a.png'), null);
		assert.equal(guard('wss://example.com/a.png'), null);
		assert.equal(guard(''), null);
		assert.equal(guard('https://example.com/a.png'), 'https://example.com');
		assert.equal(guard('http://example.com/a.png'), 'http://example.com');
	});
});
