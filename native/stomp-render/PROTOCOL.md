# STomp server-side render frame protocol (`PAINT_FRAME`)

This document specifies the binary wire format emitted by `native/stomp-render` and `native/stomp-remote-worker/rw_render.c` to stream real server-rendered RGBA8 frames over the existing STomp WireProtocol v1 (`SW\x01`) WebSocket channel.

## Transport envelope

Frames ride the existing `WIRE_OP_CUSTOM` (`0x7f`) opcode through the same `rw_v8_send_fn` callback used for VDOM `MUTATIONS` frames.

Header (12 bytes, little-endian, matching `src/vdom/WireProtocol.ts` and `native/stomp-remote-worker/rw_server.c`):

| Offset | Size | Field      | Value                                                      |
| ------ | ---- | ---------- | ---------------------------------------------------------- |
| 0      | 2    | `magic`    | `0x53, 0x57` (`"SW"`)                                      |
| 2      | 1    | `version`  | `1`                                                        |
| 3      | 1    | `flags`    | `0` (no envelope LZ4; frame payload carries its own codec) |
| 4      | 1    | `opcode`   | `0x7f` (`WIRE_OP_CUSTOM`)                                  |
| 5      | 1    | `reserved` | `0`                                                        |
| 6      | 2    | `seq`      | `uint16` sequence number (0 for unsolicited push)          |
| 8      | 4    | `rawLen`   | `uint32` byte length of the payload following byte 12      |

## Tagged object payload

Immediately after the 12-byte header, the payload is a standard WireProtocol v1 tagged object (`TAG.OBJECT = 0x0a`, property count varuint, followed by string-tagged key/value pairs):

| Key           | Wire type              | Description                                                                                                                                            |
| ------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`        | string                 | `"PAINT_FRAME"`                                                                                                                                        |
| `frameId`     | int32 (zigzag varuint) | Monotonic frame counter starting at 1                                                                                                                  |
| `timestampUs` | float64                | Monotonic microseconds since session start                                                                                                             |
| `width`       | int32 (zigzag varuint) | Full framebuffer width in pixels                                                                                                                       |
| `height`      | int32 (zigzag varuint) | Full framebuffer height in pixels                                                                                                                      |
| `stride`      | int32 (zigzag varuint) | Full framebuffer row stride in bytes (`width * 4`)                                                                                                     |
| `format`      | string                 | `"annexb"` for H.264, `"rgba8"` for png/zlib/raw                                                                                                       |
| `full`        | bool                   | `true` for a full-frame update, `false` for dirty-rect delta                                                                                           |
| `keyframe`    | bool                   | `true` on IDR keyframes (with inline SPS/PPS) and bitmap frames                                                                                        |
| `codec`       | string                 | `"h264"`, `"raw"`, `"zlib"`, or `"png"`                                                                                                                |
| `codecString` | string (optional)      | WebCodecs codec string for `"h264"` (e.g. `"avc1.42E020"` for 720p60, `"avc1.42E02A"` for 1080p60)                                                     |
| `dirty`       | bytes                  | Packed array of dirty rects: `rectCount` x 16 bytes, each `[x:i32, y:i32, w:i32, h:i32]` little-endian                                                 |
| `data`        | bytes                  | Encoded frame payload. For `"h264"`, an Annex B Constrained Baseline access unit (inline SPS+PPS on every IDR). For `"png"`, a valid single RGBA8 PNG. |

Note (2026-12-22): `TAG.INT32` (`0x04`) uses zigzag varuint encoding (`(v << 1) ^ (v >> 31)` written as unsigned LEB128), matching `src/vdom/WireProtocol.ts` and `native/stomp-remote-worker/rw_server.c`. Fixed 4-byte little-endian `i32` is only used inside the packed `dirty` bytes array.

## Dirty-rect binary layout (`dirty`)

Each dirty rect is 16 bytes, little-endian:

```c
struct sr_wire_rect {
    int32_t x;
    int32_t y;
    int32_t w;
    int32_t h;
};
```

For `full: true`, `dirty` contains exactly one rect `[0, 0, width, height]`.

## Payload codecs

1. `"raw"`: Uncompressed straight RGBA8 scanlines. Length is `sum(rect.w * rect.h * 4)`.
2. `"zlib"`: RFC 1950 zlib-compressed (`compress2`, level 6) raw scanlines for each dirty rect in order. Inflates directly into `rect.w * rect.h * 4` bytes per rect.
3. `"png"`: Complete RGBA8 PNG (signature, `IHDR`, `IDAT`, `IEND`, filter byte 0) for the dirty rect (used by default when sending a single full frame or a single merged dirty region, because browsers can decode it with `createImageBitmap(new Blob([data], { type: 'image/png' }))`).

## What `src/vdom/` client code needs to implement

When `src/vdom/` receives a `WIRE_OP_CUSTOM` (`0x7f`) frame whose decoded object has `kind === "PAINT_FRAME"`:

1. Allocate or resize an HTML `<canvas>` (or `OffscreenCanvas`) to `(msg.width, msg.height)` with a 2D context (`getContext('2d')`).
2. Parse `msg.dirty` (`DataView` over `Uint8Array`, 16 bytes per rect: `x`, `y`, `w`, `h` as `getInt32(off, true)`).
3. Decode `msg.data` according to `msg.codec`:
   - `"png"`: `const bmp = await createImageBitmap(new Blob([msg.data], { type: 'image/png' })); ctx.drawImage(bmp, rect.x, rect.y); bmp.close();`
   - `"raw"`: wrap each rect slice in `new Uint8ClampedArray(...)`, construct `new ImageData(slice, rect.w, rect.h)`, and call `ctx.putImageData(img, rect.x, rect.y)`.
   - `"zlib"`: inflate with `DecompressionStream('deflate')` (or zlib/wasm), then `putImageData` per rect.
4. Keep track of `lastFrameId = msg.frameId`; drop out-of-order frames with `msg.frameId <= lastFrameId`.
5. Forward pointer/keyboard events from the canvas back to the remote worker using the existing `WIRE_OP.EVENT` channel.
