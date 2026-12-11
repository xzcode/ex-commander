#!/usr/bin/env python3
"""Remote Commander Native Agent PTY bridge for Linux/macOS (Python 3 standard library).

stdin/stdout carry terminal bytes. File descriptor 3 carries newline-delimited
JSON control messages (start first, then resize). The child runs in its own
controlling terminal/session, so sudo, password prompts, Ctrl+C and stty work.
No networking, credentials, or elevated privileges are implemented here.
"""
import errno
import fcntl
import json
import os
import pty
import selectors
import signal
import struct
import sys
import termios

MAX_CONTROL_BYTES = 96 * 1024
MAX_IO_CHUNK = 65536


def _dimensions(cols, rows):
    if not isinstance(cols, int) or isinstance(cols, bool) or not 20 <= cols <= 500:
        raise ValueError("Invalid PTY columns")
    if not isinstance(rows, int) or isinstance(rows, bool) or not 5 <= rows <= 300:
        raise ValueError("Invalid PTY rows")
    return struct.pack("HHHH", rows, cols, 0, 0)


def _write_all(fd, data):
    while data:
        count = os.write(fd, data)
        if count <= 0:
            raise BrokenPipeError("PTY output consumer closed")
        data = data[count:]


def _read_line(fd, data):
    while b"\n" not in data:
        if len(data) > MAX_CONTROL_BYTES:
            raise ValueError("PTY control frame too large")
        more = os.read(fd, 4096)
        if not more:
            raise EOFError("PTY control channel closed")
        data += more
    line, remaining = data.split(b"\n", 1)
    if len(line) > MAX_CONTROL_BYTES:
        raise ValueError("PTY control frame too large")
    return json.loads(line.decode("utf-8")), remaining


def _signal_group(pid, signum):
    try:
        os.killpg(pid, signum)
    except ProcessLookupError:
        pass


def main():
    control = bytearray()
    start, remaining = _read_line(3, control)
    if not isinstance(start, dict) or start.get("type") != "start":
        raise ValueError("PTY start frame required")
    shell = start.get("shell")
    command = start.get("command")
    if not isinstance(shell, str) or not os.path.isabs(shell) or not os.path.isfile(shell):
        raise ValueError("PTY shell must be an absolute executable file")
    if command is not None and (not isinstance(command, str) or len(command) > 65536):
        raise ValueError("Invalid PTY command")
    initial_size = _dimensions(start.get("cols"), start.get("rows"))

    child, master = pty.fork()
    if child == 0:
        # The shell must not inherit the Agent's private control channel.
        try:
            os.close(3)
        except OSError:
            pass
        env = dict(os.environ)
        env["TERM"] = "xterm-256color"
        env.pop("RCM_AGENT_TOKEN_FILE", None)
        args = [shell, "-c", command] if command else [shell, "-i"]
        try:
            os.execve(shell, args, env)
        except Exception:
            os._exit(127)

    stopped = False

    def shutdown(_signum, _frame):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    fcntl.ioctl(master, termios.TIOCSWINSZ, initial_size)
    _signal_group(child, signal.SIGWINCH)
    sel = selectors.DefaultSelector()
    sel.register(master, selectors.EVENT_READ, "pty")
    sel.register(0, selectors.EVENT_READ, "input")
    sel.register(3, selectors.EVENT_READ, "control")
    control = bytearray(remaining)
    status = None
    try:
        while not stopped:
            # Control may arrive in the same OS read as the first start frame.
            while b"\n" in control:
                line, _, tail = control.partition(b"\n")
                control = bytearray(tail)
                packet = json.loads(line.decode("utf-8"))
                if not isinstance(packet, dict) or packet.get("type") != "resize":
                    raise ValueError("Invalid PTY control message")
                fcntl.ioctl(master, termios.TIOCSWINSZ,
                            _dimensions(packet.get("cols"), packet.get("rows")))
                _signal_group(child, signal.SIGWINCH)

            for key, _mask in sel.select(timeout=0.15):
                if key.data == "pty":
                    try:
                        data = os.read(master, MAX_IO_CHUNK)
                    except OSError as exc:
                        if exc.errno in (errno.EIO, errno.EBADF):
                            data = b""
                        else:
                            raise
                    if not data:
                        stopped = True
                        break
                    _write_all(1, data)
                elif key.data == "input":
                    data = os.read(0, MAX_IO_CHUNK)
                    if data:
                        _write_all(master, data)
                    else:
                        sel.unregister(0)
                elif key.data == "control":
                    data = os.read(3, 4096)
                    if data:
                        control.extend(data)
                        if len(control) > MAX_CONTROL_BYTES:
                            raise ValueError("PTY control frame too large")
                    else:
                        stopped = True
                        break
            if status is None:
                waited, result = os.waitpid(child, os.WNOHANG)
                if waited == child:
                    status = result
                    # One last read remains possible after child exit; EIO ends the loop.
    except (BrokenPipeError, OSError):
        pass
    finally:
        sel.close()
        # Kill the entire child process group on forced stop or Agent disconnect.
        # No orphan interactive shell should outlive a revoked/closed session.
        _signal_group(child, signal.SIGTERM)
        if status is None:
            import time
            for _attempt in range(10):
                try:
                    waited, result = os.waitpid(child, os.WNOHANG)
                except ChildProcessError:
                    status = 0
                    break
                if waited == child:
                    status = result
                    break
                time.sleep(0.1)
            if status is None:
                _signal_group(child, signal.SIGKILL)
                try:
                    _, status = os.waitpid(child, 0)
                except ChildProcessError:
                    status = 0
        os.close(master)
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, EOFError, json.JSONDecodeError) as exc:
        print("PTY_HELPER_ERROR: " + str(exc), file=sys.stderr)
        sys.exit(2)
