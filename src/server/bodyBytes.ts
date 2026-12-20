// A response's body read for a rewrite another thread may make: its bytes,
// and the chunks they came in kept besides. The bytes go to a rewrite
// worker as they are (transferred, where a copy of them was made on the
// service worker's thread for each script: 4 ms for Discord's 12.7 MB
// bundle), and they are put together again from the chunks when that
// worker never answers (it closed with its page, or took longer than the
// pool waits) and the service worker rewrites the script itself. The
// chunks are what reading the body as one buffer lets go of at once:
// kept for the rewrite, they take the room the copy took.

const EMPTY_BYTES = new Uint8Array(0);
const EMPTY_CHUNKS: Uint8Array<ArrayBuffer>[] = [];
const ignore = () => {};

export class BodyBytes {
	#bytes: Uint8Array<ArrayBuffer>;
	/** what the bytes were put together from; null when they are the one chunk itself, or none */
	readonly #chunks: Uint8Array<ArrayBuffer>[] | null;
	/** how many bytes the body has */
	readonly size: number;
	constructor(chunks: Uint8Array<ArrayBuffer>[]) {
		let size = 0;
		let nonEmpty = 0;
		let single: Uint8Array<ArrayBuffer> | undefined;
		for (let i = 0; i < chunks.length; i++) {
			const chunk = chunks[i];
			if (chunk.length === 0) continue;
			size += chunk.length;
			nonEmpty++;
			single = chunk;
		}
		this.size = size;
		if (size === 0) {
			this.#bytes = EMPTY_BYTES;
			this.#chunks = null;
		} else if (nonEmpty === 1) {
			this.#bytes = single!;
			this.#chunks = null;
		} else {
			this.#chunks = chunks;
			this.#bytes = join(chunks, size);
		}
	}
	/** the body read to its end, as arrayBuffer() reads it (a chunk that is no bytes is a TypeError) */
	static async read(response: Response): Promise<BodyBytes> {
		const body = response.body;
		if (!body) return EMPTY_BODY;
		const chunks: Uint8Array<ArrayBuffer>[] = [];
		const reader = body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!(value instanceof Uint8Array)) {
					await reader.cancel().catch(ignore);
					throw new TypeError('a body chunk is not a Uint8Array');
				}
				if (value.length) chunks.push(value as Uint8Array<ArrayBuffer>);
			}
		} finally {
			reader.releaseLock();
		}
		return chunks.length ? new BodyBytes(chunks) : EMPTY_BODY;
	}
	/** the bytes, put together again when they were handed over */
	get bytes(): Uint8Array<ArrayBuffer> {
		if (this.#bytes.byteLength !== this.size && this.#chunks)
			this.#bytes = join(this.#chunks, this.size);
		return this.#bytes;
	}
	/**
	 * A buffer of the bytes for another thread, to be transferred: the
	 * bytes' own where the chunks keep them, else a copy (a body of one
	 * chunk, which may be part of a larger buffer)
	 */
	handOver(): ArrayBuffer {
		if (this.size === 0) return new ArrayBuffer(0);
		return this.#chunks ? this.bytes.buffer : this.bytes.slice().buffer;
	}
}

const EMPTY_BODY = new BodyBytes(EMPTY_CHUNKS);

function join(
	chunks: Uint8Array<ArrayBuffer>[],
	size: number,
): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(size);
	let at = 0;
	for (let i = 0; i < chunks.length; i++) {
		const chunk = chunks[i];
		bytes.set(chunk, at);
		at += chunk.length;
	}
	return bytes;
}
