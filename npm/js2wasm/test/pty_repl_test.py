#!/usr/bin/env python3
"""Drive the real js2wasm Rust REPL over a Linux PTY and print the verbatim rendered transcript."""

import os
import pty
import re
import select
import subprocess
import sys
import time


def wait_prompt(fd: int, prompt: bytes, max_sec: float = 10.0) -> bytes:
    buf = bytearray()
    deadline = time.monotonic() + max_sec
    while time.monotonic() < deadline:
        rem = min(0.2, max(0.02, deadline - time.monotonic()))
        r, _, _ = select.select([fd], [], [], rem)
        if not r:
            continue
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        buf.extend(chunk)
        if prompt and buf.endswith(prompt):
            break
    return bytes(buf)


def render_terminal(raw: bytes) -> str:
    """Apply basic terminal CR/erase-line semantics so the transcript matches what a human sees."""
    text = raw.decode("utf-8", errors="replace")
    # Remove CSI sequences and normalize CRLF before applying bare-CR line redraws
    text = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)
    text = re.sub(r"\r+\n", "\n", text)
    lines = []
    cur = ""
    for ch in text:
        if ch == "\r":
            cur = ""
        elif ch == "\n":
            lines.append(cur)
            cur = ""
        else:
            cur += ch
    if cur:
        lines.append(cur)
    return "\n".join(lines)


def main() -> int:
    binary = sys.argv[1] if len(sys.argv) > 1 else "rust/js2wasm_cli/target/release/js2wasm"
    master_fd, slave_fd = pty.openpty()
    env = os.environ.copy()
    env["NODE_REPL_HISTORY"] = ""
    env["TERM"] = "xterm-256color"

    proc = subprocess.Popen(
        [binary],
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        env=env,
        close_fds=True,
    )
    os.close(slave_fd)

    transcript = bytearray()
    transcript.extend(wait_prompt(master_fd, b"> ", max_sec=10.0))

    steps = [
        (b"1 + 2\r", b"> "),
        (b"const x = 40;\r", b"> "),
        (b"x + 2\r", b"> "),
        (b"function add(a, b) {\r", b"... "),
        (b"return a + b;\r", b"... "),
        (b"}\r", b"> "),
        (b"({ a: 1, b: [2, 3] })\r", b"> "),
        (b"'hello'\r", b"> "),
        (b".clear\r", b"> "),
        (b".exit\r", b""),
    ]

    for cmd, expect in steps:
        os.write(master_fd, cmd)
        transcript.extend(wait_prompt(master_fd, expect, max_sec=10.0))

    rc = proc.wait(timeout=5.0)
    os.close(master_fd)

    sys.stdout.write(render_terminal(bytes(transcript)))
    sys.stdout.write(f"\n[PTY exit code: {rc}]\n")
    return 0 if rc == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
