"""Runs a command on a PTY for ad-sandboxd, because Node has no PTY support of its own.

usage: pty.py COLS ROWS COMMAND [ARGS...]
stdin and stdout carry the raw terminal bytes. Each "COLS ROWS" line on fd 3 resizes it.
"""

import fcntl
import os
import pty
import select
import struct
import sys
import termios

CONTROL = 3


def resize(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def write_all(fd, data):
    while data:
        data = data[os.write(fd, data) :]


def main():
    cols, rows, command = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]
    pid, master = pty.fork()
    if pid == 0:
        os.closerange(CONTROL, 256)
        resize(0, cols, rows)
        os.execvp(command[0], command)
    os.set_blocking(master, False)
    inputs = {0, CONTROL, master}
    typed = b""
    control = b""
    while True:
        # Stop reading stdin while the program is not reading its input, so a big paste waits.
        reading = [fd for fd in inputs if fd != 0 or len(typed) < 65536]
        ready, writable, _ = select.select(reading, [master] if typed else [], [])
        if writable:
            try:
                typed = typed[os.write(master, typed) :]
            except BlockingIOError:
                pass
            except OSError:
                break
        if master in ready:
            try:
                data = os.read(master, 65536)
            except BlockingIOError:
                continue
            except OSError:  # EIO: every process on the terminal is gone.
                break
            if not data:
                break
            write_all(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:  # The client left: closing the terminal sends SIGHUP.
                break
            typed += data
        if CONTROL in ready:
            data = os.read(CONTROL, 4096)
            if not data:
                inputs.discard(CONTROL)
            *lines, control = (control + data).split(b"\n")
            for line in lines:
                cols, rows = map(int, line.split())
                resize(master, cols, rows)
    os.close(master)
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
    sys.exit(code if code >= 0 else 128 - code)


main()
