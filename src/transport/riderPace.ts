// A carrier host's rider read at the pace of this realm's body readers:
// the transport's own (carrierClient.ts riderCarrier) and each shard
// worker's (`ride`, wispSplit.ts lanePipe). Epoxy keeps whatever a stream
// receives until its body is read (wisp has no flow control toward the
// client), and the host, a thread of its own, can read the relay faster
// than they take it, where a carrier of this realm's own was read no
// faster than this thread runs. A packet past PACED_AHEAD bytes ahead of
// them waits here, the host sends RIDER_WINDOW (carrierClient.ts) past
// what was let through, and stops reading the relay past that: the
// session holds the server back, as a reader holds a socket's back
// natively. Readers that stop (a paused one) hold nothing back.
//
// A connection with stream credit (Wisp 0xE2, streamCredit.ts) needs none
// of that: the relay sends each stream no more than its reader in epoxy
// granted, so what epoxy keeps is bounded per stream, and packets held here
// in one line would hold every stream of the realm behind one slow body.
// Its packets go to epoxy as they come, unless PACED_AHEAD_CREDITED bytes
// (past anything epoxy grants) are ahead of the readers: a backstop.
import { bodiesTaken } from './bodyPort';
import { StreamCreditWatch } from './streamCredit';

/** a rider of the relay for another realm (a shard's worker), and whether the host takes its `{ took }` */
export interface Ride {
	port: MessagePort;
	credit: boolean;
}

/** what a rider tells the host it took, at least, each time (bytes) */
const TOOK_STEP = 1024 * 1024;
/**
 * DATA a rider hands epoxy ahead of what this realm's body readers took,
 * at most, while they read: 64 ms at a gigabit, and what a body read
 * through the worker leaves in epoxy's memory (abandoned-bodies allows 16 MB
 * of growth, and 16 here measured 14 to 18)
 */
const PACED_AHEAD = 8 * 1024 * 1024;
/**
 * the same with stream credit: past what epoxy grants (64 MiB of window
 * growth across a connection's streams, 256 KiB each before it grows), so
 * only a relay that sends past its grants is held back here
 */
const PACED_AHEAD_CREDITED = 128 * 1024 * 1024;
/** readers that took nothing for this long are not reading: nothing waits for them */
const PACED_QUIET_MS = 250;
const CONNECT = 0x01;
const DATA = 0x02;
const CLOSE = 0x04;
/** a CONNECT's stream type: UDP */
const UDP = 0x02;
const streamOf = (bytes: Uint8Array) =>
	(bytes[1] | (bytes[2] << 8) | (bytes[3] << 16) | (bytes[4] << 24)) >>> 0;

export interface RiderPace {
	/** the host's packets: handed to epoxy as the readers take them */
	take(packets: ArrayBuffer[]): void;
	/** the rider ended; `hand`: what waits goes to epoxy first (the host's end comes after its packets) */
	end(hand: boolean): void;
	/** a packet epoxy sends on the rider: a UDP stream's CONNECT makes its datagrams go past what waits */
	sent(packet: Uint8Array): void;
}

/** the packets of the rider on `port`, handed on to `enqueue` at the readers' pace */
export function paceRider(
	port: MessagePort,
	enqueue: (packet: ArrayBuffer) => void,
): RiderPace {
	const held: ArrayBuffer[] = [];
	const heldTypes: number[] = [];
	let heldHead = 0;
	/**
	 * the UDP streams epoxy opened: a datagram never waits for body readers
	 * (a native UDP socket is no one else's), and its stream holds nothing
	 * back, so it goes past what waits
	 */
	const udp = new Set<number>();
	let over = false;
	let delivered = 0;
	let start = 0;
	let untold = 0;
	let quiet: ReturnType<typeof setTimeout> | undefined;
	/** the relay's INFO comes through take, epoxy's through sent */
	const credit = new StreamCreditWatch();
	const hand = (packet: ArrayBuffer, type: number) => {
		if (packet.byteLength > 5 && type === DATA)
			delivered += packet.byteLength - 5;
		untold += packet.byteLength;
		enqueue(packet);
	};
	const pass = () => {
		clearTimeout(quiet);
		if (!over && heldHead < held.length) {
			const isQuiet = performance.now() - bodiesTaken.at > PACED_QUIET_MS;
			const limit = credit.on ? PACED_AHEAD_CREDITED : PACED_AHEAD;
			while (!over && heldHead < held.length) {
				if (isQuiet) start = delivered - bodiesTaken.bytes;
				else if (delivered - bodiesTaken.bytes - start >= limit) break;
				const packet = held[heldHead];
				const type = heldTypes[heldHead];
				held[heldHead++] = undefined!;
				if (heldHead === held.length) {
					held.length = 0;
					heldTypes.length = 0;
					heldHead = 0;
				}
				hand(packet, type);
			}
		}
		const empty = heldHead === held.length;
		if (!over && (untold >= TOOK_STEP || (empty && untold))) {
			try {
				port.postMessage({ took: untold });
			} catch {
				// gone already
			}
			untold = 0;
		}
		if (over || empty) bodiesTaken.waiters.delete(pass);
		else {
			bodiesTaken.waiters.add(pass);
			quiet = setTimeout(pass, PACED_QUIET_MS);
		}
	};
	return {
		take(packets) {
			if (over) return;
			for (let i = 0; i < packets.length; i++) {
				const packet = packets[i];
				let type = -1;
				if (packet.byteLength >= 5) {
					const bytes = new Uint8Array(packet, 0, 5);
					type = bytes[0];
					const id = streamOf(bytes);
					// (its first on stream 0: the relay's INFO, or a v1 relay's CONTINUE)
					if (!id) credit.fromServer(new Uint8Array(packet));
					else if (udp.size && udp.has(id)) {
						if (type === CLOSE) udp.delete(id);
						hand(packet, type);
						continue;
					}
				}
				held.push(packet);
				heldTypes.push(type);
			}
			pass();
		},
		sent(packet) {
			credit.fromClient(packet);
			if (packet.length < 6) return;
			const id = streamOf(packet);
			if (packet[0] === CONNECT && packet[5] === UDP) udp.add(id);
			else if (packet[0] === CONNECT || packet[0] === CLOSE) udp.delete(id);
		},
		end(handing) {
			if (over) return;
			over = true;
			credit.end();
			clearTimeout(quiet);
			bodiesTaken.waiters.delete(pass);
			for (let i = heldHead; i < held.length; i++) {
				const packet = held[i];
				held[i] = undefined!;
				if (handing) enqueue(packet);
			}
			held.length = 0;
			heldTypes.length = 0;
			heldHead = 0;
		},
	};
}
