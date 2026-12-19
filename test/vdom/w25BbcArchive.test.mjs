import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let workerMod;
let vdomMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w25-bbc-archive-'));
	const workerOut = path.join(tmpDir, 'vdomWorker.mjs');
	const vdomOut = path.join(tmpDir, 'VirtualDOM.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/vdomWorker.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: workerOut,
			logLevel: 'silent',
		}),
		esbuild.build({
			entryPoints: [path.join(REPO_ROOT, 'src/vdom/VirtualDOM.ts')],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: vdomOut,
			logLevel: 'silent',
		}),
	]);
	workerMod = await import(pathToFileURL(workerOut).href);
	vdomMod = await import(pathToFileURL(vdomOut).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function makeRejectionEvent(reason, preventImpl) {
	let prevented = false;
	const ev = {
		reason,
		preventDefault() {
			prevented = true;
			if (preventImpl) preventImpl();
		},
	};
	return {
		ev,
		wasPrevented: () => prevented,
	};
}

describe('w25 BBC News + Archive.org unhandledrejection reporter', () => {
	test('calls preventDefault and logs bounded, deduplicated reasons', () => {
		const logged = [];
		const handler = workerMod.createUnhandledRejectionReporter(
			(msg, reason) => logged.push({ msg, reason }),
			3,
		);

		const err1 = new TypeError('Cannot read properties of undefined');
		const e1 = makeRejectionEvent(err1);
		handler(e1.ev);
		assert.equal(e1.wasPrevented(), true);
		assert.equal(logged.length, 1);
		assert.match(
			logged[0].msg,
			/\[vdomWorker\] unhandledrejection \(1\/3\): TypeError: Cannot read properties of undefined/,
		);
		assert.equal(logged[0].reason, err1);

		// Duplicate Error with same name+message is deduplicated, still prevented.
		const e1Dup = makeRejectionEvent(
			new TypeError('Cannot read properties of undefined'),
		);
		handler(e1Dup.ev);
		assert.equal(e1Dup.wasPrevented(), true);
		assert.equal(logged.length, 1);

		// String reason consumes slot 2.
		const e2 = makeRejectionEvent('lit update failed');
		handler(e2.ev);
		assert.equal(e2.wasPrevented(), true);
		assert.equal(logged.length, 2);
		assert.match(logged[1].msg, /\(2\/3\): lit update failed/);

		// Duplicate string reason does not consume slot 3.
		const e2Dup = makeRejectionEvent('lit update failed');
		handler(e2Dup.ev);
		assert.equal(e2Dup.wasPrevented(), true);
		assert.equal(logged.length, 2);

		// Unstringifiable reason consumes slot 3.
		const badReason = {
			toString() {
				throw new Error('boom');
			},
		};
		const e3 = makeRejectionEvent(badReason);
		handler(e3.ev);
		assert.equal(e3.wasPrevented(), true);
		assert.equal(logged.length, 3);
		assert.match(
			logged[2].msg,
			/\(3\/3\): \[unstringifiable rejection reason\]/,
		);

		// Past cap: still prevented, no longer logged.
		const e4 = makeRejectionEvent(new Error('fourth unique error'));
		handler(e4.ev);
		assert.equal(e4.wasPrevented(), true);
		assert.equal(logged.length, 3);
	});

	test('default cap is 20 per reporter instance', () => {
		const logged = [];
		const handler = workerMod.createUnhandledRejectionReporter((msg) =>
			logged.push(msg),
		);
		for (let i = 0; i < 30; i++) {
			const e = makeRejectionEvent(new Error(`err-${i}`));
			handler(e.ev);
			assert.equal(e.wasPrevented(), true);
		}
		assert.equal(logged.length, 20);
		assert.match(logged[19], /\(20\/20\): Error: err-19/);
	});

	test('tolerates throwing preventDefault and throwing logger', () => {
		const handler = workerMod.createUnhandledRejectionReporter(() => {
			throw new Error('logger failed');
		});
		const e = makeRejectionEvent('x', () => {
			throw new Error('not cancelable');
		});
		assert.doesNotThrow(() => handler(e.ev));
		assert.equal(e.wasPrevented(), true);
	});

	test('VirtualDOM HTML parser decodes &amp; in static script src attributes', () => {
		const doc = new vdomMod.VirtualDocument();
		const container = doc.createElement('div');
		container.innerHTML =
			'<script src="https://secure-us.imrworldwide.com/cgi-bin/m?ci=us-804789h&amp;cg=0&amp;cc=1"></script>';
		const script = container.querySelector('script');
		assert.ok(script);
		assert.equal(
			script.getAttribute('src'),
			'https://secure-us.imrworldwide.com/cgi-bin/m?ci=us-804789h&cg=0&cc=1',
		);
	});
});
