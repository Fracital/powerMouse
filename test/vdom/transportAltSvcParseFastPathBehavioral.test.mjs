import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/http3/altSvc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('parseAltSvc handles clear, non-h3 miss, quoted separators, percent-encoded h3, and host matching', async () => {
	const { parseAltSvc } = await loadModule();

	assert.equal(parseAltSvc('  CLEAR  ', 'example.com'), 'clear');
	assert.equal(
		parseAltSvc('h2=":443"; ma=3600, quic=":443"', 'example.com'),
		null,
	);
	assert.deepEqual(
		parseAltSvc(
			'h3-29=":443"; ma=86400, h3=":443"; ma=2592000; persist="1,2;3", h3=":8443"; MA="3600"',
			'example.com',
		),
		[
			{ port: 443, maxAge: 2592000 },
			{ port: 8443, maxAge: 3600 },
		],
	);
	assert.deepEqual(parseAltSvc('%68%33=":443"', 'example.com'), [
		{ port: 443, maxAge: 86400 },
	]);
	assert.deepEqual(parseAltSvc('h3="example.com:443"; ma=600', 'EXAMPLE.COM'), [
		{ port: 443, maxAge: 600 },
	]);
	assert.equal(parseAltSvc('h3="other.com:443"; ma=600', 'example.com'), null);
	assert.deepEqual(parseAltSvc('h3="[::1]:8443"; ma=120', '::1'), [
		{ port: 8443, maxAge: 120 },
	]);
});
