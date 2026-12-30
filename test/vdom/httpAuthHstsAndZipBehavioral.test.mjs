import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const authMod = await loadTsModule('src/server/httpAuth.ts');
const hstsMod = await loadTsModule('src/server/hsts.ts');
const packMod = await loadTsModule('src/extensions/pack.ts');
const zipMod = await loadTsModule('src/extensions/zip.ts');

test('httpAuth requestIdentity decodes credentials safely and forgetAuthorizations clears cache', () => {
	const url = new URL('https://api.example.com/private');
	const basic = authMod.requestIdentity(
		'alice:s%3Aecret https://api.example.com/private',
		url,
	);
	assert.deepEqual(basic, { user: 'alice', password: 's:ecret' });

	// scheme upgrade keeps credentials
	assert.deepEqual(
		authMod.requestIdentity('alice:pw http://api.example.com/private', url),
		{ user: 'alice', password: 'pw' },
	);

	// redirect hop mismatch drops credentials
	assert.equal(
		authMod.requestIdentity('alice:pw https://other.example.com/private', url),
		null,
	);
	assert.equal(
		authMod.requestIdentity('alice:pw https://api.example.com/other', url),
		null,
	);

	// malformed target URL returns null
	assert.equal(authMod.requestIdentity('alice:pw not-a-url', url), null);

	// null header returns null
	assert.equal(authMod.requestIdentity(null, url), null);

	// malformed percent escapes do not throw URIError
	const badPct = authMod.requestIdentity('u%zz:p%1', url);
	assert.deepEqual(badPct, { user: 'u%zz', password: 'p%1' });

	authMod.forgetAuthorizations();
	assert.equal(authMod.authorizationAhead(url, 'GET'), null);
});

test('hsts parseHsts enforces max-age ceiling, quoted directives, duplicates, and ipLiteral', () => {
	assert.deepEqual(hstsMod.parseHsts('max-age=3600; includeSubDomains'), {
		maxAge: 3600,
		includeSubDomains: true,
	});
	// max-age=0 forgets host
	assert.deepEqual(hstsMod.parseHsts('max-age=0'), {
		maxAge: 0,
		includeSubDomains: false,
	});
	// max-age clamped to Chrome's 1-year ceiling (31536000)
	const clamped = hstsMod.parseHsts('max-age=999999999');
	assert.equal(clamped?.maxAge, 31_536_000);
	// quoted value accepted
	assert.deepEqual(hstsMod.parseHsts('max-age="60"'), {
		maxAge: 60,
		includeSubDomains: false,
	});
	// duplicate max-age rejected
	assert.equal(hstsMod.parseHsts('max-age=60; max-age=120'), null);
	// missing max-age or invalid value rejected
	assert.equal(hstsMod.parseHsts('includeSubDomains'), null);
	assert.equal(hstsMod.parseHsts('max-age=-1'), null);
	assert.equal(hstsMod.parseHsts(null), null);

	assert.equal(hstsMod.ipLiteral('127.0.0.1'), true);
	assert.equal(hstsMod.ipLiteral('[::1]'), true);
	assert.equal(hstsMod.ipLiteral('example.com'), false);
});

test('extensions pack writeZip round-trips through zip readZip cleanly', async () => {
	const repeated = 'console.log("hello world");\n'.repeat(20);
	const files = {
		'manifest.json': new TextEncoder().encode('{"name":"test"}'),
		'js/bg.js': new TextEncoder().encode(repeated),
		'empty.txt': new Uint8Array(0),
	};
	const archive = await packMod.writeZip(files);
	assert.ok(archive instanceof Uint8Array && archive.byteLength > 0);
	const entries = zipMod.readZip(archive);
	const byName = new Map(entries.map((entry) => [entry.name, entry]));
	assert.equal(byName.size, 3);
	assert.equal(
		new TextDecoder().decode(await byName.get('manifest.json').read()),
		'{"name":"test"}',
	);
	assert.equal(byName.get('js/bg.js').method, 8);
	assert.equal(
		new TextDecoder().decode(await byName.get('js/bg.js').read()),
		repeated,
	);
	assert.equal(byName.get('empty.txt').method, 0);
	assert.equal((await byName.get('empty.txt').read()).byteLength, 0);
});
