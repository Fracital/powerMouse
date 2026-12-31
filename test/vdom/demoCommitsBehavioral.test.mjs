import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCommits } from '../../demo/commits.js';

function makeRes() {
	const headers = {};
	const chunks = [];
	const res = new EventEmitter();
	res.statusCode = 200;
	res.flushed = false;
	res.ended = false;
	res.sentJson = undefined;
	res.sentBody = undefined;
	res.status = (code) => {
		res.statusCode = code;
		return res;
	};
	res.set = (keyOrObj, value) => {
		if (typeof keyOrObj === 'string') headers[keyOrObj.toLowerCase()] = value;
		else {
			for (const [k, v] of Object.entries(keyOrObj)) {
				headers[k.toLowerCase()] = v;
			}
		}
		return res;
	};
	res.type = (value) => {
		headers['content-type'] = value;
		return res;
	};
	res.sendStatus = (code) => {
		res.statusCode = code;
		res.ended = true;
		return res;
	};
	res.send = (body) => {
		res.sentBody = body;
		res.ended = true;
		return res;
	};
	res.json = (value) => {
		res.sentJson = value;
		res.ended = true;
		return res;
	};
	res.writeHead = (code, hdrs) => {
		res.statusCode = code;
		for (const [k, v] of Object.entries(hdrs)) {
			headers[k.toLowerCase()] = v;
		}
	};
	res.flushHeaders = () => {
		res.flushed = true;
	};
	res.write = (chunk) => {
		chunks.push(String(chunk));
		return true;
	};
	res.end = (body) => {
		if (body !== undefined) chunks.push(body);
		res.ended = true;
	};
	res.headers = headers;
	res.chunks = chunks;
	return res;
}

function makeReq(params = {}) {
	return {
		params,
		socket: {
			noDelay: false,
			timeout: null,
			setNoDelay(v) {
				this.noDelay = v;
			},
			setTimeout(v) {
				this.timeout = v;
			},
		},
	};
}

test('createCommits with api off serves local git commits, returns 502 without checkout, and disables stream', async () => {
	const empty = createCommits({
		repo: 'owner/empty-test',
		token: undefined,
		api: 'off',
		interval: 3600_000,
		checkout: null,
	});
	await empty.ready;

	const res502 = makeRes();
	await empty.list(makeReq(), res502);
	assert.equal(res502.statusCode, 502);
	assert.equal(JSON.parse(res502.sentBody).error, 'no answer from GitHub yet');

	const res404Stream = makeRes();
	empty.stream(makeReq(), res404Stream);
	assert.equal(res404Stream.statusCode, 404);

	const encodedEmpty = createCommits({
		repo: 'owner/encoded-empty',
		token: undefined,
		api: 'off',
		interval: 3600_000,
		checkout: null,
		encode: (json) => ({ k: 'b64', v: Buffer.from(json).toString('base64') }),
	});
	await encodedEmpty.ready;
	const resEnc502 = makeRes();
	await encodedEmpty.list(makeReq(), resEnc502);
	assert.equal(resEnc502.statusCode, 502);
	const encPayload = JSON.parse(resEnc502.sentBody);
	assert.equal(encPayload.k, 'b64');
	assert.equal(
		JSON.parse(Buffer.from(encPayload.v, 'base64').toString('utf8')).repo,
		'owner/encoded-empty',
	);

	const local = createCommits({
		repo: 'owner/local-checkout',
		token: undefined,
		api: 'off',
		interval: 3600_000,
		checkout: process.cwd(),
	});
	await local.ready;
	const resLocal = makeRes();
	await local.list(makeReq(), resLocal);
	assert.equal(resLocal.statusCode, 200);
	assert.equal(resLocal.headers['cache-control'], 'public, max-age=60');
	assert.ok(Array.isArray(resLocal.sentJson.commits));
	assert.ok(resLocal.sentJson.commits.length > 0);
	assert.equal(resLocal.sentJson.commits[0].deployed, true);
});

test('createCommits polls mock API, streams SSE commits, and caches avatars', async (t) => {
	const pngBytes = Buffer.from(
		'89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
		'hex',
	);
	let avatarHits = 0;
	let apiHits = 0;
	let apiBase = '';
	const server = createServer((req, res) => {
		if (req.url === '/repos/owner/repo/commits?per_page=30') {
			apiHits++;
			res.writeHead(200, {
				'Content-Type': 'application/json',
				ETag: '"etag-1"',
				'x-ratelimit-remaining': '59',
				'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
			});
			res.end(
				JSON.stringify([
					{
						sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
						commit: {
							message: 'feat: mock remote commit\n\nbody line',
							author: {
								name: 'Alice',
								email: '12345+alice@users.noreply.github.com',
								date: '2026-12-30T00:00:00Z',
							},
						},
						author: {
							login: 'alice',
							avatar_url: `${apiBase}/avatars/u/12345`,
						},
						html_url: 'https://github.com/owner/repo/commit/aaaa',
					},
				]),
			);
			return;
		}
		if (req.url.startsWith('/avatars/')) {
			avatarHits++;
			res.writeHead(200, { 'Content-Type': 'image/png' });
			res.end(pngBytes);
			return;
		}
		res.writeHead(404);
		res.end();
	});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	apiBase = `http://127.0.0.1:${port}`;
	const stateFile = join(
		tmpdir(),
		`stomp-demo-commits2-owner_repo-${createHash('sha256').update(apiBase).digest('hex').slice(0, 8)}.json`,
	);

	t.after(() => {
		server.close();
		rmSync(stateFile, { force: true });
	});

	const commits = createCommits({
		repo: 'owner/repo',
		token: undefined,
		api: apiBase,
		interval: 3600_000,
		checkout: null,
		avatars: '/api/commits/avatars/',
	});
	await commits.ready;

	assert.equal(apiHits, 1);

	const resList = makeRes();
	await commits.list(makeReq(), resList);
	assert.equal(resList.statusCode, 200);
	assert.equal(resList.sentJson.commits.length, 1);
	const row = resList.sentJson.commits[0];
	assert.equal(row.message, 'feat: mock remote commit');
	assert.ok(row.avatar && row.avatar.startsWith('/api/commits/avatars/'));

	const avatarName = row.avatar.slice('/api/commits/avatars/'.length);

	// Unknown avatar name returns 404.
	const missingAvatarRes = makeRes();
	await commits.avatar(makeReq({ name: 'does-not-exist' }), missingAvatarRes);
	assert.equal(missingAvatarRes.statusCode, 404);

	// Known avatar fetches once from mock host and serves cached bytes with nosniff.
	const avRes1 = makeRes();
	await commits.avatar(makeReq({ name: avatarName }), avRes1);
	assert.equal(avRes1.headers['content-type'], 'image/png');
	assert.equal(avRes1.headers['x-content-type-options'], 'nosniff');
	assert.equal(Buffer.concat(avRes1.chunks).equals(pngBytes), true);

	const avRes2 = makeRes();
	await commits.avatar(makeReq({ name: avatarName }), avRes2);
	assert.equal(avatarHits, 1);

	// SSE stream emits retry + initial commits event and cleans up on close.
	const sseReq = makeReq();
	const sseRes = makeRes();
	commits.stream(sseReq, sseRes);
	assert.equal(sseRes.statusCode, 200);
	assert.equal(sseRes.flushed, true);
	assert.equal(sseReq.socket.noDelay, true);
	assert.equal(sseReq.socket.timeout, 0);
	assert.equal(
		sseRes.headers['content-type'],
		'text/event-stream; charset=utf-8',
	);
	const sseText = sseRes.chunks.join('');
	assert.ok(sseText.includes('retry: 5000'));
	assert.ok(sseText.includes('event: commits'));
	assert.ok(sseText.includes('feat: mock remote commit'));
	sseRes.emit('close');
});
