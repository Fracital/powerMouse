import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('markupPlaces locates inline scripts and handlers with line/column tracking and entity decoding', async () => {
	const { markupScriptSite, codePlace, handlerPlace } = await load(
		'src/inject/dom/markupPlaces.ts',
	);
	const client = {
		url: { url: new URL('https://a.test/page?q=1#frag') },
		markupSoFar:
			'<html>\n<head>\n<script>const x = 1;</script>\n</head>\n<body>\n<!-- <button onclick="go(1)"> -->\n<button onclick="go(&quot;a&quot;)">Hi</button>\n<script>const x = 1;</script>\n</body></html>',
	};

	const site1 = markupScriptSite(client, 'const x = 1;');
	assert.deepEqual(site1, ['https://a.test/page', 3, 9]);
	const site2 = markupScriptSite(client, 'const x = 1;');
	assert.deepEqual(site2, ['https://a.test/page', 8, 9]);
	assert.equal(markupScriptSite(client, 'missing'), undefined);

	assert.deepEqual(codePlace(client, 'const x = 1;'), [2, 8]);
	const hp = handlerPlace(client, 'onclick', 'go("a")');
	assert.deepEqual(hp, [6, 36]);
});

test('cookieStoreMethods enforces validation, __Host- rules, cross-site restrictions, and normalizes items', async () => {
	const { cookieStoreMethods } = await load('src/inject/cookieStoreMethods.ts');
	const writes = [];
	let crossSite = false;
	let jar = [
		{
			id: 'c1',
			name: 'sid',
			value: 'abc',
			domain: 'a.test',
			hostOnly: true,
			path: '/',
			secure: true,
			sameSite: 'lax',
			expires: 99999,
		},
	];
	const cs = cookieStoreMethods({
		global: globalThis,
		base: () => 'https://a.test/sub/page',
		refuseURL: (url) =>
			url && url.origin === 'https://a.test' ? null : 'bad url',
		host: () => 'a.test',
		jar: async () => jar,
		store: async (write) => {
			writes.push(write);
		},
		refused: () => null,
		crossSite: () => crossSite,
		look: async () => {},
	});

	assert.deepEqual(await cs.methods.get(['sid']), {
		domain: null,
		expires: 99999,
		name: 'sid',
		partitioned: false,
		path: '/',
		sameSite: 'lax',
		secure: true,
		value: 'abc',
	});
	assert.equal(await cs.methods.get(['missing']), null);
	await assert.rejects(() => cs.methods.get([]), /must not be empty/);
	await assert.rejects(
		() => cs.methods.getAll([{ url: 'https://other.test/' }]),
		/bad url/,
	);

	await cs.methods.set(['theme', 'dark']);
	assert.equal(writes.length, 1);
	assert.equal(writes[0].name, 'theme');
	assert.equal(writes[0].value, 'dark');
	assert.equal(writes[0].sameSite, 'strict');

	await assert.rejects(
		() => cs.methods.set([{ name: '', value: '' }]),
		/both cannot be empty/,
	);
	await assert.rejects(
		() => cs.methods.set([{ name: 'a=b', value: '1' }]),
		/cannot contain '='$/,
	);
	await assert.rejects(
		() => cs.methods.set([{ name: '__Host-id', value: '1', domain: 'a.test' }]),
		/cannot have a domain/,
	);
	await assert.rejects(
		() => cs.methods.set([{ name: '__Host-id', value: '1', path: '/sub' }]),
		/cannot have a non-"\/" path/,
	);

	crossSite = true;
	await assert.rejects(() => cs.methods.set(['x', '1']), /malformed/);
	await cs.methods.set([{ name: 'x', value: '1', sameSite: 'none' }]);
	assert.equal(writes.length, 2);

	crossSite = false;
	await cs.methods.delete(['sid']);
	assert.equal(writes[2].expires, 0);
	jar = [];
	assert.deepEqual(await cs.methods.getAll([]), []);
});
