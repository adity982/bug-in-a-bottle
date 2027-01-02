"""Reruns a command in a fresh process until it stops passing.

A failing run opens its debugger, which waits for input, so the loop stops there
by itself with that run's memory intact.
"""
import signal
import subprocess
import sys
from pathlib import Path

# Each run starts on a cleared screen, so a visitor sees only the failing one.
NEW_RUN = "\x1b[2J\x1b[3J\x1b[H"


def main():
    count_file, argv = Path(sys.argv[1]), sys.argv[2:]
    # Ctrl+C belongs to the debugger. A handler, unlike SIG_IGN, is not inherited.
    signal.signal(signal.SIGINT, lambda *_: None)
    run = 0
    while True:
        run += 1
        count_file.write_text(str(run))
        print(f"{NEW_RUN}Run {run}", flush=True)
        code = subprocess.call(argv)
        if code:
            print(f"Run {run} ended with exit code {code}.", flush=True)
            return code


if __name__ == "__main__":
    sys.exit(main())
