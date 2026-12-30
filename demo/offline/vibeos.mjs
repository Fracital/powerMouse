// vibeOS in offline.html: the archive scripts/offline-vibeos.mjs put in the
// file, read the first time the page switches to vibeOS (pm/main.js
// loadVibe), never before. Each file becomes a Blob with a blob: URL of its
// own, the stylesheet's placeholders replaced with the URLs of the files it
// names, which come before it (a game's page names its files as data: URLs
// already). What the page gets is what the served demo
// has from its server: the module and the stylesheet to load, and a
// resolver for vibeOS's own requests (BrowserHost.assets), each of its
// root-relative paths to its file's URL, `data:,` for one the file does not
// carry, so no path is ever asked of file:.

const ID = 'pm-vibeos';
const PLACEHOLDER = /@@pm-vibeos:(\d+)@@/g;
// vibeOS resolves its root-relative paths against `location.origin`, which
// Firefox reads as "null" on file: (`new URL('/icons/x.svg', 'null')`
// throws, and the desktop never loaded): its module reads `file://` there,
// as Chrome reads a file: page's origin
const NULL_ORIGIN =
	location.protocol === 'file:' && location.origin === 'null'
		? (text) =>
				text.replaceAll(
					'location.origin',
					'(location.origin==="null"?"file://":location.origin)',
				)
		: null;

/** whether this file carries vibeOS */
export const hasVibeOS = () => !!document.getElementById(ID);

let unpacked = null;

/**
 * v86 starts its sound's worklet from a blob: URL of its own (libv86.js,
 * SpeakerWorkletDAC), which a worklet of a file: page refuses: the page's
 * blob: URLs are of an opaque origin, and a worklet's module is fetched in
 * cors mode as the page's. Such a module is added as a data: URL of its
 * text instead (a data: URL is a worklet's own), only on such a page.
 */
function workletsFromData() {
	const Worklet = globalThis.Worklet;
	if (
		typeof Worklet !== 'function' ||
		(location.protocol !== 'file:' && location.origin !== 'null')
	)
		return;
	const add = Worklet.prototype.addModule;
	Object.defineProperty(Worklet.prototype, 'addModule', {
		value: async function addModule(url, ...rest) {
			const given = String(url);
			if (!given.startsWith('blob:'))
				return Reflect.apply(add, this, [url, ...rest]);
			const text = await (await fetch(given)).text();
			return Reflect.apply(add, this, [
				`data:text/javascript;charset=utf-8,${encodeURIComponent(text)}`,
				...rest,
			]);
		},
		configurable: true,
		writable: true,
	});
}

async function unpack() {
	const element = document.getElementById(ID);
	if (!element) throw new Error('this file carries no vibeOS');
	const packed = Uint8Array.fromBase64(element.textContent.trim());
	const plain = new Uint8Array(
		await new Response(
			new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip')),
		).arrayBuffer(),
	);
	const length =
		((plain[0] << 24) | (plain[1] << 16) | (plain[2] << 8) | plain[3]) >>> 0;
	const index = JSON.parse(
		new TextDecoder().decode(plain.subarray(4, 4 + length)),
	);
	const urls = [];
	const byPath = new Map();
	let at = 4 + length;
	for (const [path, type, size, text] of index) {
		const bytes = plain.subarray(at, at + size);
		at += size;
		let body = text
			? new TextDecoder()
					.decode(bytes)
					.replace(PLACEHOLDER, (_, n) => urls[Number(n)] ?? 'data:,')
			: bytes;
		if (NULL_ORIGIN && path === 'embed.js')
			body = NULL_ORIGIN(text ? body : new TextDecoder().decode(bytes));
		const url = URL.createObjectURL(new Blob([body], { type }));
		urls.push(url);
		byPath.set(path, url);
	}
	// the text is not needed again: its files are Blobs now
	element.remove();
	workletsFromData();
	return {
		module: byPath.get('embed.js'),
		sheet: byPath.get('embed.css'),
		assets: (path) => byPath.get(path.replace(/^\//, '')) ?? 'data:,',
	};
}

/** vibeOS's module, stylesheet and file resolver, unpacked once */
export function vibeosFiles() {
	unpacked ??= unpack().catch((error) => {
		unpacked = null;
		throw error;
	});
	return unpacked;
}
