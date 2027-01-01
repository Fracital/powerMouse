import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBadPorts() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { badPort } from './src/server/badPorts.ts';`,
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

test('badPort blocks WHATWG Fetch bad ports and allows default and normal web ports', async () => {
	const { badPort } = await loadBadPorts();

	// Default ports (url.port === '') are allowed
	for (const href of [
		'http://example.com/',
		'https://example.com/',
		'http://example.com:80/',
		'https://example.com:443/',
		'ws://example.com:80/',
		'wss://example.com:443/',
	]) {
		assert.equal(badPort(new URL(href)), false, href);
	}

	// Normal non-blocked explicit ports
	for (const port of [
		81, 3000, 5173, 6001, 6664, 6670, 8080, 8443, 10079, 10081,
	]) {
		assert.equal(
			badPort(new URL(`http://example.com:${port}/`)),
			false,
			String(port),
		);
	}

	// Blocked ports across the Fetch spec list including boundaries
	for (const port of [
		0, 1, 7, 21, 22, 23, 25, 53, 110, 143, 389, 465, 587, 636, 993, 995, 2049,
		3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6669, 6679, 6697, 10080,
	]) {
		assert.equal(
			badPort(new URL(`https://example.com:${port}/`)),
			true,
			String(port),
		);
	}
});
