import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualRequest covers VirtualURL input, init propagation, header override, and GET/HEAD body guards', async () => {
	const { VirtualRequest, VirtualURL, VirtualURLSearchParams } =
		await loadWebPlatform();

	const ac = new AbortController();
	const req = new VirtualRequest(new VirtualURL('https://example.com/submit'), {
		method: 'post',
		body: new VirtualURLSearchParams('a=1&b=2'),
		cache: 'no-store',
		credentials: 'include',
		destination: 'fetch',
		integrity: 'sha256-abc',
		isHistoryNavigation: true,
		keepalive: true,
		mode: 'same-origin',
		redirect: 'manual',
		referrer: 'https://ref.test/',
		referrerPolicy: 'no-referrer',
		signal: ac.signal,
	});

	assert.equal(req.url, 'https://example.com/submit');
	assert.equal(req.method, 'POST');
	assert.equal(
		req.headers.get('content-type'),
		'application/x-www-form-urlencoded;charset=UTF-8',
	);

	const cloned = req.clone();
	req.headers.set('x-only-orig', '1');
	assert.equal(cloned.headers.get('x-only-orig'), null);
	assert.equal(cloned.cache, 'no-store');
	assert.equal(cloned.credentials, 'include');
	assert.equal(cloned.destination, 'fetch');
	assert.equal(cloned.duplex, 'half');
	assert.equal(cloned.integrity, 'sha256-abc');
	assert.equal(cloned.isHistoryNavigation, true);
	assert.equal(cloned.keepalive, true);
	assert.equal(cloned.mode, 'same-origin');
	assert.equal(cloned.redirect, 'manual');
	assert.equal(cloned.referrer, 'https://ref.test/');
	assert.equal(cloned.referrerPolicy, 'no-referrer');
	assert.equal(cloned.signal, ac.signal);

	assert.equal(await req.text(), 'a=1&b=2');
	assert.throws(() => req.clone(), TypeError);
	assert.equal(await cloned.text(), 'a=1&b=2');

	const customCt = new VirtualRequest('https://example.com/raw', {
		method: 'POST',
		headers: { 'Content-Type': 'text/custom' },
		body: new VirtualURLSearchParams('k=v'),
	});
	assert.equal(customCt.headers.get('content-type'), 'text/custom');

	assert.throws(
		() =>
			new VirtualRequest('https://example.com/', { method: 'GET', body: 'x' }),
		TypeError,
	);
	assert.throws(
		() =>
			new VirtualRequest('https://example.com/', { method: 'HEAD', body: 'x' }),
		TypeError,
	);
	const postWithBody = new VirtualRequest('https://example.com/', {
		method: 'POST',
		body: 'data',
	});
	assert.throws(
		() => new VirtualRequest(postWithBody, { method: 'HEAD' }),
		TypeError,
	);
});

test('VirtualResponse covers status bounds, null body statuses, redirect/json/error statics, and clone', async () => {
	const { VirtualResponse, VirtualURL } = await loadWebPlatform();

	for (const badStatus of [199, 600, 200.5, NaN]) {
		assert.throws(
			() => new VirtualResponse(null, { status: badStatus }),
			RangeError,
		);
	}

	for (const nullStatus of [204, 205, 304]) {
		assert.throws(
			() => new VirtualResponse('non-empty', { status: nullStatus }),
			TypeError,
		);
		const empty = new VirtualResponse(null, { status: nullStatus });
		assert.equal(empty.status, nullStatus);
		assert.equal(empty.ok, nullStatus >= 200 && nullStatus <= 299);
	}

	const redir = VirtualResponse.redirect(
		new VirtualURL('https://example.com/next'),
		302.9,
	);
	assert.equal(redir.status, 302);
	assert.equal(redir.headers.get('location'), 'https://example.com/next');
	for (const badRedir of [200, 304, NaN]) {
		assert.throws(
			() => VirtualResponse.redirect('https://example.com/', badRedir),
			RangeError,
		);
	}

	assert.throws(() => VirtualResponse.json(undefined), TypeError);
	const jDefault = VirtualResponse.json({ ok: true });
	assert.equal(jDefault.headers.get('content-type'), 'application/json');
	assert.deepEqual(await jDefault.json(), { ok: true });

	const jCustom = VirtualResponse.json(
		{ ok: true },
		{ headers: { 'content-type': 'application/vnd.api+json' } },
	);
	assert.equal(jCustom.headers.get('content-type'), 'application/vnd.api+json');

	const err = VirtualResponse.error();
	assert.equal(err.type, 'error');
	assert.equal(err.status, 0);
	assert.equal(err.ok, false);
	const errClone = err.clone();
	assert.equal(errClone.type, 'error');
	assert.equal(errClone.status, 0);
});

test('VirtualFormData covers filename guard, Blob/File wrapping, in-place set deduplication, and forEach thisArg', async () => {
	const { VirtualFormData, VirtualBlob, VirtualFile } = await loadWebPlatform();

	const fd = new VirtualFormData();
	assert.throws(() => fd.append('x', 'text', 'file.txt'), TypeError);
	assert.throws(() => fd.set('x', 'text', 'file.txt'), TypeError);

	fd.append('b', new VirtualBlob(['abc'], { type: 'text/plain' }));
	const wrapped = fd.get('b');
	assert.ok(wrapped instanceof VirtualFile);
	assert.equal(wrapped.name, 'blob');
	assert.equal(wrapped.type, 'text/plain');

	const origFile = new VirtualFile(['xyz'], 'orig.bin', {
		type: 'application/octet-stream',
		lastModified: 12345,
	});
	fd.append('f', origFile, 'renamed.bin');
	const renamed = fd.get('f');
	assert.ok(renamed instanceof VirtualFile);
	assert.equal(renamed.name, 'renamed.bin');
	assert.equal(renamed.type, 'application/octet-stream');
	assert.equal(renamed.lastModified, 12345);

	fd.append('k', '1');
	fd.append('mid', 'm');
	fd.append('k', '2');
	fd.set('k', 'replaced');
	assert.deepEqual(
		Array.from(fd.entries())
			.filter(([k]) => k === 'k' || k === 'mid')
			.map(([k, v]) => [k, v]),
		[
			['k', 'replaced'],
			['mid', 'm'],
		],
	);

	const ctx = { prefix: 'p:' };
	const seen = [];
	fd.forEach(function (v, k, parent) {
		if (k === 'k' || k === 'mid') {
			seen.push([this.prefix + k, v, parent === fd]);
		}
	}, ctx);
	assert.deepEqual(seen, [
		['p:k', 'replaced', true],
		['p:mid', 'm', true],
	]);
});
