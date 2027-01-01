import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadParseIPv6() {
	const src = fs.readFileSync('src/transport/proxyTunnel.ts', 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `${src}\nexport { parseIPv6 };\n`,
			resolveDir: 'src/transport',
			sourcefile: 'proxyTunnel.ts',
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
	return (await import(url)).parseIPv6;
}

const hex = (bytes) =>
	bytes === null ? null : Buffer.from(bytes).toString('hex');

test('parseIPv6 rejects 8 explicit groups combined with :: compression', async () => {
	const parseIPv6 = await loadParseIPv6();

	assert.equal(parseIPv6('1::2:3:4:5:6:7:8'), null);
	assert.equal(parseIPv6('1:2:3:4:5:6:7:8::'), null);
	assert.equal(parseIPv6('::1:2:3:4:5:6:7:8'), null);
	assert.equal(parseIPv6('[1::2:3:4:5:6:7:8]'), null);
	assert.equal(parseIPv6('1:2:3:4:5:6:7:8:9'), null);
	assert.equal(parseIPv6('1::2::3'), null);
});

test('parseIPv6 parses valid full and compressed IPv6 literals', async () => {
	const parseIPv6 = await loadParseIPv6();

	assert.equal(hex(parseIPv6('::')), '00000000000000000000000000000000');
	assert.equal(hex(parseIPv6('::1')), '00000000000000000000000000000001');
	assert.equal(
		hex(parseIPv6('1:2:3:4:5:6:7:8')),
		'00010002000300040005000600070008',
	);
	assert.equal(
		hex(parseIPv6('[2001:db8::1]')),
		'20010db8000000000000000000000001',
	);
	assert.equal(
		hex(parseIPv6('1:2:3:4:5:6:7::')),
		'00010002000300040005000600070000',
	);
	assert.equal(
		hex(parseIPv6('::1:2:3:4:5:6:7')),
		'00000001000200030004000500060007',
	);
});
