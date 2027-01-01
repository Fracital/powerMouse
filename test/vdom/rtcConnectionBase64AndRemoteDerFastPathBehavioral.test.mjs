import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const connectionSource = fs.readFileSync(
	path.resolve('src/rtc/connection.ts'),
	'utf8',
);

const hexStart = connectionSource.indexOf('function hexNibble(');
const hexEnd = connectionSource.indexOf('\nfunction parseServers(');
assert.ok(hexStart >= 0 && hexEnd > hexStart, 'hexNibble not found');

const derStart = connectionSource.indexOf('\t#remoteDer():');
const derEnd = connectionSource.indexOf(
	'\n\t/**\n\t * Closed for the page at once.',
	derStart,
);
assert.ok(derStart >= 0 && derEnd > derStart, '#remoteDer not found');

assert.ok(
	connectionSource.includes(
		"import { encodeBase64 as base64 } from '../base64';",
	),
	'connection.ts must import encodeBase64 as base64',
);

const derMethod = connectionSource
	.slice(derStart, derEnd)
	.replace('\t#remoteDer()', 'export function remoteDer(der: string | null)')
	.replace("\t\tconst { der } = this.#control({ op: 'remote_cert' });\n", '');

const built = esbuild.buildSync({
	stdin: {
		contents: `
			export { encodeBase64 } from './src/base64.ts';
			${connectionSource.slice(hexStart, hexEnd)}
			${derMethod}
		`,
		resolveDir: path.resolve('.'),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});

const { encodeBase64, remoteDer } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('rtc connection base64 matches Buffer base64 across sizes', () => {
	for (const len of [0, 1, 2, 3, 32, 48, 49, 1024, 4096]) {
		const bytes = new Uint8Array(len);
		for (let i = 0; i < len; i++) bytes[i] = (i * 37 + 13) & 255;
		assert.equal(encodeBase64(bytes), Buffer.from(bytes).toString('base64'));
	}
});

test('rtc connection #remoteDer decodes lower and upper hex and handles empty/null', () => {
	assert.equal(remoteDer(null), null);
	assert.equal(remoteDer(''), null);
	const sample = new Uint8Array(1024);
	for (let i = 0; i < sample.length; i++) sample[i] = (i * 53 + 7) & 255;
	const lower = Buffer.from(sample).toString('hex');
	const upper = lower.toUpperCase();
	assert.deepEqual(remoteDer(lower), sample);
	assert.deepEqual(remoteDer(upper), sample);
	assert.deepEqual(
		remoteDer('00090a0fA0Ff'),
		new Uint8Array([0, 9, 10, 15, 0xa0, 0xff]),
	);
});
