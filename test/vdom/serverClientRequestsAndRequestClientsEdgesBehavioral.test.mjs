import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

let seq = 0;

async function loadModules() {
	const entry = `
		export { holdRequest } from './src/server/clientRequests.ts';
		export {
			noteRequestClients,
			noteBlobWorker,
			goneClients,
			creatorOf,
			blobCreatorOf,
			dedicatedOwnerOf,
			requestOwner,
		} from './src/server/requestClients.ts';
		export { CLIENT_ID } from './src/transport/messages.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-client-requests.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${++seq}`;
	return import(url);
}

test('clientRequests: unseen client kept, seen client aborted on vanish, throwing abort isolated, matchAll failure safe', async () => {
	const { holdRequest } = await loadModules();

	const prevSelf = globalThis.self;
	const prevSetTimeout = globalThis.setTimeout;
	const prevClearTimeout = globalThis.clearTimeout;

	const timers = [];
	globalThis.setTimeout = (fn, ms) => {
		const id = { fn, ms, cleared: false };
		timers.push(id);
		return id;
	};
	globalThis.clearTimeout = (id) => {
		if (id) id.cleared = true;
	};

	let liveIds = ['doc-1'];
	let failMatchAll = false;
	globalThis.self = {
		clients: {
			async matchAll() {
				if (failMatchAll) throw new Error('matchAll failed');
				return liveIds.map((id) => ({ id }));
			},
		},
	};

	const runNextTimer = async () => {
		const next = timers.find((t) => !t.cleared);
		assert.ok(next, 'expected a scheduled sweep timer');
		next.cleared = true;
		await next.fn();
	};

	try {
		const aborted = [];
		const release1 = holdRequest('doc-1', () => {
			aborted.push('throw');
			throw new Error('boom');
		});
		holdRequest('doc-1', () => aborted.push('second'));
		// Unseen client missing from liveIds must not be aborted
		const releaseUnseen = holdRequest('unseen-1', () => aborted.push('unseen'));

		// First sweep marks doc-1 as seen
		await runNextTimer();
		assert.deepEqual(aborted, []);

		// matchAll failure is swallowed and reschedules sweep
		failMatchAll = true;
		await runNextTimer();
		assert.deepEqual(aborted, []);

		// doc-1 disappears -> both aborts run despite first throwing
		failMatchAll = false;
		liveIds = [];
		await runNextTimer();
		assert.deepEqual(aborted, ['throw', 'second']);

		// Releasing unseen stops further timers
		release1();
		releaseUnseen();
		assert.equal(timers.filter((t) => !t.cleared).length, 0);
	} finally {
		globalThis.self = prevSelf;
		globalThis.setTimeout = prevSetTimeout;
		globalThis.clearTimeout = prevClearTimeout;
	}
});

test('requestClients: creator chain, dedicated vs shared owner, blob worker identify, about:srcdoc postMessage, goneClients', async () => {
	const {
		noteRequestClients,
		noteBlobWorker,
		goneClients,
		creatorOf,
		blobCreatorOf,
		dedicatedOwnerOf,
		requestOwner,
		CLIENT_ID,
	} = await loadModules();

	const prevClients = globalThis.clients;
	const posted = [];
	const clientMap = new Map([
		[
			'blob-w',
			{
				id: 'blob-w',
				type: 'worker',
				url: 'blob:https://app.example/123#frag',
			},
		],
		[
			'srcdoc-1',
			{
				id: 'srcdoc-1',
				type: 'window',
				url: 'about:srcdoc',
				postMessage: (m) => posted.push(m),
			},
		],
	]);
	let matchAllList = [{ id: 'doc-1' }];
	let failMatchAll = false;
	globalThis.clients = {
		async get(id) {
			return clientMap.get(id);
		},
		async matchAll() {
			if (failMatchAll) throw new Error('matchAll boom');
			return matchAllList;
		},
	};

	try {
		// Empty resultingClientId is ignored
		noteRequestClients('worker', 'doc-1', '');
		assert.equal(creatorOf(''), undefined);

		// Document navigation records null owner (clears any prior sharedworker flag)
		noteRequestClients('sharedworker', 'doc-1', 'res-1');
		assert.equal(dedicatedOwnerOf('res-1'), undefined);
		noteRequestClients('document', 'doc-1', 'res-1');
		assert.equal(creatorOf('res-1'), undefined);

		// Nested dedicated worker chain: doc-1 -> w1 -> w2
		noteRequestClients('worker', 'doc-1', 'w1');
		noteRequestClients('worker', 'w1', 'w2');
		assert.equal(creatorOf('w2'), 'w1');
		assert.equal(requestOwner('w2'), 'doc-1');
		assert.equal(dedicatedOwnerOf('w2'), 'doc-1');

		// Shared worker and its child worker have no dedicatedOwnerOf
		noteRequestClients('sharedworker', 'doc-1', 'sw1');
		noteRequestClients('worker', 'sw1', 'sw-child');
		assert.equal(requestOwner('sw1'), 'doc-1');
		assert.equal(dedicatedOwnerOf('sw1'), undefined);
		assert.equal(dedicatedOwnerOf('sw-child'), undefined);

		// Blob worker identified via stripped hash URL
		noteBlobWorker('blob:https://app.example/123#other', 'doc-1');
		assert.equal(await requestOwner('blob-w'), 'doc-1');
		assert.equal(blobCreatorOf('blob-w'), 'doc-1');
		assert.equal(creatorOf('blob-w'), 'doc-1');

		// about:srcdoc window client receives CLIENT_ID message
		assert.equal(await requestOwner('srcdoc-1'), undefined);
		assert.deepEqual(posted, [{ [CLIENT_ID]: 'srcdoc-1' }]);

		// goneClients empty and error paths
		assert.deepEqual(await goneClients([]), []);
		failMatchAll = true;
		assert.deepEqual(await goneClients(['doc-1', 'blob-w']), []);

		// goneClients forgets missing clients while preserving live ones
		failMatchAll = false;
		matchAllList = [{ id: 'doc-1' }, { id: 'w1' }];
		const gone = await goneClients(['doc-1', 'w1', 'blob-w', 'sw1']);
		assert.deepEqual(gone, ['blob-w', 'sw1']);
		assert.equal(blobCreatorOf('blob-w'), undefined);
		assert.equal(creatorOf('blob-w'), undefined);
		assert.equal(creatorOf('w1'), 'doc-1');
	} finally {
		globalThis.clients = prevClients;
	}
});
