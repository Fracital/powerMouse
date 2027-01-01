import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadToArray() {
	const target = resolve('src/extensions/runtime/api.ts');
	const built = await esbuild.build({
		entryPoints: [target],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'export-to-array',
				setup(build) {
					build.onLoad(
						{ filter: /src\/extensions\/runtime\/api\.ts$/ },
						(a) => {
							const contents =
								readFileSync(a.path, 'utf8') + '\nexport { toArray };\n';
							return { contents, loader: 'ts' };
						},
					);
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return (await import(url)).toArray;
}

function refToArray(css) {
	if (!css) return [0, 0, 0, 0];
	const hex = /^#([0-9a-f]+)$/i.exec(css)?.[1];
	if (hex) {
		const full =
			hex.length <= 4
				? hex
						.split('')
						.map((char) => char + char)
						.join('')
				: hex;
		const value = (at) => parseInt(full.slice(at, at + 2), 16);
		return [value(0), value(2), value(4), full.length === 8 ? value(6) : 255];
	}
	const parts =
		/rgba?\(([^)]+)\)/
			.exec(css)?.[1]
			.split(/[,\s/]+/)
			.filter(Boolean)
			.map(Number) ?? [];
	return [
		parts[0] ?? 0,
		parts[1] ?? 0,
		parts[2] ?? 0,
		parts[3] === undefined ? 255 : Math.round(parts[3] * 255),
	];
}

test('extensions/runtime/api toArray matches reference across hex lengths, rgb(a), null, and invalid inputs', async () => {
	const toArray = await loadToArray();
	const cases = [
		null,
		'',
		'#000',
		'#fff',
		'#f0A',
		'#1234',
		'#FaB8',
		'#000000',
		'#1a2B3c',
		'#FfEeDdCc',
		'#01020304',
		'#f',
		'#ab',
		'#12345',
		'#1234567',
		'#123456789',
		'#ggg',
		'rgb(10, 20, 30)',
		'rgba(10, 20, 30, 0.5)',
		'rgba(10 20 30 / 0.25)',
		'invalid',
	];
	for (const input of cases) {
		assert.deepEqual(
			toArray(input),
			refToArray(input),
			`mismatch for ${String(input)}`,
		);
	}
});
