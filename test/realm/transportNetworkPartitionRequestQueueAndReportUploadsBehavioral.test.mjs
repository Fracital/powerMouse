import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-np-rq-rep-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						NETWORK_PARTITION,
						networkPartitionName,
					} from './src/transport/networkPartition.ts';
					export {
						REQUEST_QUEUE,
						SEEN_URGENCY,
						FIRST_IMAGES_URGENCY,
						queueValue,
					} from './src/transport/requestQueue.ts';
					export { reportingEndpoints } from './src/server/reportUploads.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('networkPartitionName formats opaque, same-site, and cross-site partition keys', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.NETWORK_PARTITION, '$stomp$network');
		assert.equal(mod.networkPartitionName(null, null, false), 'opaque');
		assert.equal(mod.networkPartitionName(null, null, true), 'opaque');
		assert.equal(
			mod.networkPartitionName('https://a.test', 'https://a.test', false),
			'https://a.test same-site',
		);
		assert.equal(
			mod.networkPartitionName(null, 'https://a.test', false),
			'https://a.test same-site',
		);
		assert.equal(
			mod.networkPartitionName('https://a.test', 'https://b.test', false),
			'https://a.test cross-site',
		);
		assert.equal(
			mod.networkPartitionName('https://a.test', 'https://a.test', true),
			'https://a.test cross-site',
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('requestQueue queueValue formats urgency, credentials, id, timestamp, and image flag', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.equal(mod.REQUEST_QUEUE, '$stomp$queue');
		assert.equal(mod.SEEN_URGENCY, 1);
		assert.equal(mod.FIRST_IMAGES_URGENCY, 2);
		assert.equal(
			mod.queueValue(1, true, 'r1', 12345, false),
			'1 credentialed r1 12345',
		);
		assert.equal(
			mod.queueValue(2, false, 'r2', 67890, true),
			'2 anonymous r2 67890 image',
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('reportingEndpoints parses HTTPS dictionaries, filters untrustworthy URLs, and keeps last dup', async () => {
	const { mod, dir } = await loadModules();
	try {
		const httpsUrl = new URL('https://example.com/dir/page.html');
		const httpUrl = new URL('http://example.com/dir/page.html');

		assert.equal(mod.reportingEndpoints(null, httpsUrl), undefined);
		assert.equal(mod.reportingEndpoints('', httpsUrl), undefined);
		assert.equal(
			mod.reportingEndpoints('csp="https://rep.example/csp"', httpUrl),
			undefined,
		);
		assert.equal(
			mod.reportingEndpoints('bad="http://insecure.example/r"', httpsUrl),
			undefined,
		);

		const parsed = mod.reportingEndpoints(
			'csp="/reports", dup="https://one.example/a", dup="https://two.example/b", lb="http://127.0.0.1:8080/r", lbh="http://localhost/r", v6="http://[::1]:9000/r", esc="https://rep.example/a\\b"',
			httpsUrl,
		);
		assert.deepEqual(Object.assign({}, parsed), {
			csp: 'https://example.com/reports',
			dup: 'https://two.example/b',
			lb: 'http://127.0.0.1:8080/r',
			lbh: 'http://localhost/r',
			v6: 'http://[::1]:9000/r',
			esc: 'https://rep.example/ab',
		});
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
