import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleCombined() {
	const entry = `
		export { seenImages } from './src/inject/dom/seenImages.ts';
		export { IMAGES_SEEN } from './src/transport/messages.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeEnv({ readyState = 'loading', images = [] } = {}) {
	const rafQueue = [];
	const observed = [];
	const unobserved = [];
	const workerPosts = [];
	let disconnected = 0;
	let openCb = null;
	let observerCb = null;

	class FakeIO {
		constructor(cb) {
			observerCb = cb;
		}
		observe(img) {
			observed.push(img);
		}
		unobserve(img) {
			unobserved.push(img);
		}
		disconnect() {
			disconnected += 1;
		}
	}

	const doc = {
		readyState,
		images,
	};
	const client = {
		global: {
			document: doc,
			requestAnimationFrame(cb) {
				rafQueue.push(cb);
			},
		},
		postToWorker(msg) {
			workerPosts.push(msg);
		},
	};

	const natives = [
		client.global.requestAnimationFrame,
		FakeIO,
		FakeIO.prototype.observe,
		FakeIO.prototype.unobserve,
		FakeIO.prototype.disconnect,
		function () {
			return this.images;
		},
		function () {
			return this.length;
		},
		function () {
			return this.complete;
		},
		function () {
			return this.src;
		},
		function () {
			return this.target;
		},
		function () {
			return this.isIntersecting;
		},
	];

	const onOpen = (_g, cb) => {
		openCb = cb;
	};

	return {
		client,
		doc,
		natives,
		onOpen,
		observed,
		unobserved,
		workerPosts,
		getDisconnected: () => disconnected,
		flushRaf: () => {
			if (rafQueue.length) rafQueue.shift()();
		},
		fireIntersect: (entries) => observerCb(entries),
		fireOpen: () => openCb?.(),
	};
}

test('seenImages returns false with missing natives or fully loaded document', async () => {
	const { seenImages } = await bundleCombined();
	const loaded = makeEnv({
		readyState: 'complete',
		images: [{ complete: true, src: 'https://a.test/done.png' }],
	});
	assert.equal(seenImages(loaded.client, null, loaded.onOpen), false);
	assert.equal(seenImages(loaded.client, loaded.natives, loaded.onOpen), false);
	assert.equal(loaded.workerPosts.length, 0);
});

test('seenImages observes incomplete images, reports visible ones once, and disconnects when done', async () => {
	const { seenImages, IMAGES_SEEN } = await bundleCombined();
	const doneImg = { complete: true, src: 'https://a.test/done.png' };
	const img1 = { complete: false, src: 'https://a.test/1.png' };
	const img2 = { complete: false, src: 'https://a.test/2.png' };
	const env = makeEnv({ readyState: 'loading', images: [doneImg, img1, img2] });

	assert.equal(seenImages(env.client, env.natives, env.onOpen), true);
	env.flushRaf();
	assert.deepEqual(env.observed, [img1, img2]);

	// Reports only intersecting incomplete images and unobserves them.
	env.fireIntersect([
		{ target: img1, isIntersecting: true },
		{ target: img2, isIntersecting: false },
	]);
	assert.deepEqual(env.unobserved, [img1]);
	assert.deepEqual(env.workerPosts, [
		{ [IMAGES_SEEN]: ['https://a.test/1.png'] },
	]);

	// Once parsed and all images complete, disconnects after the next rendering ticks.
	img1.complete = true;
	img2.complete = true;
	env.doc.readyState = 'complete';
	env.flushRaf(); // tick -> schedules nextStop
	env.flushRaf(); // nextStop -> schedules stop
	env.flushRaf(); // stop -> disconnects
	assert.equal(env.getDisconnected(), 1);

	// document.open() restarts scanning.
	const img3 = { complete: false, src: 'https://a.test/3.png' };
	env.doc.images = [img3];
	env.doc.readyState = 'loading';
	env.fireOpen();
	env.flushRaf();
	assert.equal(env.observed.at(-1), img3);
});
