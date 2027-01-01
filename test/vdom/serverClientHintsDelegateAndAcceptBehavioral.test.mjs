import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadClientHints() {
	const entry = path.resolve('src/server/clientHints.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('parseDelegateCH and parseAllowAttribute filter invalid hints and origins', async () => {
	const { parseDelegateCH, parseAllowAttribute, allowlistMatches } =
		await loadClientHints();

	const delegated = parseDelegateCH(
		'Sec-CH-DPR https://cdn.test ftp://bad.test not-a-url; x-unknown https://a.test; sec-ch-viewport-width https://sub.test/path',
	);
	assert.deepEqual(delegated.get('sec-ch-dpr'), ['https://cdn.test']);
	assert.deepEqual(delegated.get('sec-ch-viewport-width'), [
		'https://sub.test',
	]);
	assert.equal(delegated.has('x-unknown'), false);

	assert.equal(parseAllowAttribute('', 'https://frame.test').size, 0);
	const allow = parseAllowAttribute(
		"CH-DPR; CH-Width 'self' 'src' https://*.cdn.test; CH-ECT 'none'; CH-RTT '*'",
		'https://frame.test',
	);
	assert.deepEqual(allow.get('ch-dpr'), {
		all: false,
		self: false,
		origins: ['https://frame.test'],
	});
	const width = allow.get('ch-width');
	assert.ok(width !== undefined);
	assert.equal(
		allowlistMatches(width, 'https://a.cdn.test', 'https://self.test'),
		true,
	);
	assert.equal(
		allowlistMatches(width, 'https://self.test', 'https://self.test'),
		true,
	);
	assert.equal(
		allowlistMatches(width, 'https://other.test', 'https://self.test'),
		false,
	);
	assert.deepEqual(allow.get('ch-ect'), {
		all: false,
		self: false,
		origins: [],
	});
	assert.equal(allow.get('ch-rtt')?.all, true);
});

test('metaHints fast-exits without hint tokens, deduplicates accept-ch, and merges delegate-ch', async () => {
	const { metaHints } = await loadClientHints();

	const empty = metaHints('<html><head><title>Hi</title></head></html>');
	assert.deepEqual(empty.accept, []);
	assert.equal(empty.delegate.size, 0);

	const html = [
		'<meta http-equiv="Accept-CH" content="Sec-CH-DPR, Sec-CH-Width">',
		'<meta http-equiv="Accept-CH" content="sec-ch-dpr, Sec-CH-Viewport-Width">',
		'<meta http-equiv="Accept-CH">',
		'<meta http-equiv="delegate-ch" content="sec-ch-dpr https://a.test">',
		'<meta http-equiv="delegate-ch" content="sec-ch-dpr https://b.test">',
		'<meta http-equiv="refresh" content="5">',
	].join('\n');
	const parsed = metaHints(html);
	assert.deepEqual(parsed.accept, [
		'sec-ch-dpr',
		'sec-ch-width',
		'sec-ch-viewport-width',
	]);
	assert.deepEqual(parsed.delegate.get('sec-ch-dpr'), [
		'https://a.test',
		'https://b.test',
	]);
});
