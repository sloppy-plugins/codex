"""Real Codex TUI startup and failure recovery on a private POSIX pseudo-terminal."""
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import shlex
import struct
import subprocess
import sys
import tempfile
import termios
import time


def check(node, binary, crash, setup=None, tick=None, pickers=False, shared=False):
    root = Path(__file__).resolve().parent.parent
    with tempfile.TemporaryDirectory(prefix="codex-real-tui-",
                                     dir="/tmp" if shared and sys.platform == "darwin" else None) as directory, ExitStack() as resources:
        directory = Path(directory)
        codex_home = directory / "codex"
        codex_home.mkdir()
        (codex_home / "config.toml").write_text(
            'model = "gpt-6.1-sol"\nmodel_provider = "fixture"\n'
            '[model_providers.fixture]\nname = "Fixture"\n'
            'base_url = "http://127.0.0.1:9/v1"\nwire_api = "responses"\n'
            'requires_openai_auth = false\n'
            f'[projects.{json.dumps(str(directory))}]\ntrust_level = "trusted"\n'
            '[tui]\nanimations = false\n'
        )
        wrapper = directory / "codex-fixture"
        wrapper.write_text(f'#!/bin/sh\nexec {shlex.quote(node)} '
                           f'{shlex.quote(str(root / "test/fixtures/catalog-codex.mjs"))} "$@"\n')
        wrapper.chmod(0o755)
        progress_file = directory / "progress.json"
        crash_file = directory / "crash"
        env = dict(os.environ, HOME=str(directory), CODEX_HOME=str(codex_home),
                   APPDATA=str(directory), XDG_DATA_HOME=str(directory), TERM="xterm-256color",
                   CODEX_BINARY=str(wrapper), SLOPPY_REAL_CODEX_BINARY=binary,
                   SLOPPY_EXECUTION_DIR=str(directory), SLOPPY_EXECUTION_ID="real-tui-test",
                   SLOPPY_CONNECTION_FILE=str(directory / "offline.json"),
                   SLOPPY_CODEX_TEST_PROGRESS=str(progress_file),
                   SLOPPY_CODEX_TEST_CRASH=str(crash_file))
        if pickers:
            env["SLOPPY_CODEX_TEST_PICKERS"] = "1"
        env.pop("NODE_OPTIONS", None)
        catalog_request = None
        catalog_submitted = False
        catalog_closed = False
        catalog_entered = False
        initial_resumes = 0
        initial_thread = None
        if shared:
            marker = directory / "shared-ready.json"
            shared_env = dict(env, SLOPPY_CODEX_TEST_SHARED_READY=str(marker))
            log = resources.enter_context((directory / "shared.log").open("w+"))
            backend = subprocess.Popen([node, str(root / "test/fixtures/catalog-codex.mjs"),
                                        "app-server", "--listen", "ws://127.0.0.1:0",
                                        "--ws-auth", "capability-token", "--ws-token-sha256", "fixture"],
                                       cwd=directory, env=shared_env, stdout=log, stderr=log,
                                       start_new_session=True)
            def stop_shared():
                if backend.poll() is None:
                    os.killpg(backend.pid, signal.SIGTERM)
                    try:
                        backend.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        os.killpg(backend.pid, signal.SIGKILL)
                        backend.wait(timeout=3)
            resources.callback(stop_shared)
            deadline = time.monotonic() + 10
            while not marker.exists() and backend.poll() is None and time.monotonic() < deadline:
                time.sleep(.05)
            assert marker.exists(), ("Shared fixture failed to start", (directory / "shared.log").read_text())
            initial_thread = json.loads(marker.read_text())[0]
            initial_resumes = 1
        command = setup(env, directory) if setup else [node, str(root / "dist/launch.mjs")]
        if initial_thread:
            command += ["resume", initial_thread]
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 110, 0, 0))
        before = directory / "terminal-before"
        after = directory / "terminal-after"
        shell = (f"stty -g > {shlex.quote(str(before))}\n" + shlex.join(command) +
                 f"\nsloppy_test_status=$?\nstty -g > {shlex.quote(str(after))}\n" +
                 'exit "$sloppy_test_status"\n')
        def control_terminal():
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        # Keep an actual shell as the controlling-session owner. On macOS a
        # session leader's exit revokes its PTY, preventing a post-exit ioctl.
        child = subprocess.Popen(["/bin/sh", "-c", shell], cwd=directory,
                                 env=env, stdin=slave, stdout=slave, stderr=slave,
                                 preexec_fn=control_terminal)
        output = bytearray()
        ready_at = None
        quit_at = None
        submitted = False
        progress = {}
        picker_stage = 0
        picker_at = 0
        picker_listed = 0
        switches = 0
        start = time.monotonic()
        try:
            while time.monotonic() - start < 30:
                if select.select([master], [], [], .05)[0]:
                    data = os.read(master, 65536)
                    output.extend(data)
                    for query, reply in [(b"\x1b[6n", b"\x1b[1;1R"),
                                         (b"\x1b[c", b"\x1b[?1;2c"),
                                         (b"\x1b[?u", b"\x1b[?0u")]:
                        if query in data:
                            os.write(master, reply)
                try:
                    progress = json.loads(progress_file.read_text())
                except (FileNotFoundError, json.JSONDecodeError):
                    pass
                if tick:
                    tick(env, directory, output, master)
                # Newer Codex versions load the marketplace lazily. Exercise the
                # same large native reply through its real Plugins browser.
                thread_ready = progress.get("thread_started") or (shared and progress.get("resumed_ids"))
                if thread_ready and not progress.get("catalog_bytes"):
                    if catalog_request is None:
                        catalog_request = time.monotonic()
                    elif time.monotonic() - catalog_request > 1 and not catalog_submitted:
                        os.write(master, b"/plugins")
                        catalog_submitted = True
                        catalog_request = time.monotonic()
                    elif catalog_submitted and not catalog_entered and time.monotonic() - catalog_request > .3:
                        os.write(master, b"\r")
                        catalog_entered = True
                if catalog_submitted and progress.get("catalog_bytes", 0) > 16 * 1024 * 1024 and not catalog_closed:
                    time.sleep(.4)
                    os.write(master, b"\x1b")
                    catalog_closed = True
                ready = progress.get("catalog_bytes", 0) > 16 * 1024 * 1024 and thread_ready
                if ready and ready_at is None:
                    ready_at = time.monotonic()
                for failure in [b"Failed to start TUI session picker", b"This conversation is read-only or unavailable", b"Failed to resume session"]:
                    assert failure not in output, bytes(output[-4000:]).decode(errors="replace")
                if ready_at and pickers and switches < 2 and time.monotonic() - ready_at > 1:
                    now = time.monotonic()
                    if picker_stage == 0:
                        os.write(master, b"/resume")
                        picker_at, picker_listed, picker_stage = now, progress.get("thread_lists", 0), 1
                    elif picker_stage == 1 and now - picker_at > .3:
                        os.write(master, b"\r")
                        picker_stage = 2
                    elif picker_stage == 2 and progress.get("thread_lists", 0) > picker_listed and now - picker_at > 1:
                        os.write(master, b"\r")
                        picker_stage = 3
                    elif picker_stage == 3 and len(progress.get("resumed_ids", [])) > switches + initial_resumes:
                        picker_stage, picker_at = 4, now
                    elif picker_stage == 4 and now - picker_at > .7:
                        os.write(master, f"/rename Sloppy fixture {switches + 1}".encode())
                        picker_stage, picker_at = 5, now
                    elif picker_stage == 5 and now - picker_at > .3:
                        os.write(master, b"\r")
                        picker_stage = 6
                    elif picker_stage == 6 and progress.get("renames", 0) > switches:
                        switches += 1
                        picker_stage = 0
                        ready_at = now
                    continue
                if ready_at and time.monotonic() - ready_at > 1:
                    if crash:
                        crash_file.touch()
                    elif quit_at is None:
                        os.write(master, b"/quit")
                        quit_at = time.monotonic()
                    elif not submitted and time.monotonic() - quit_at > .3:
                        os.write(master, b"\r")
                        submitted = True
                if child.poll() is not None:
                    break
            for _ in range(64):
                if not select.select([master], [], [], 0)[0]:
                    break
                data = os.read(master, 65536)
                if not data:
                    break
                output.extend(data)
            assert ready_at, ("Real TUI never completed catalog/thread startup", progress,
                              bytes(output[-5000:]).decode(errors="replace"))
            if pickers:
                assert len(set(progress.get("resumed_ids", []))) == 2, ("Did not switch to two distinct Codex sessions", picker_stage, progress, bytes(output[-6000:]).decode(errors="replace"))
                assert progress.get("renames", 0) == 2, ("Resumed conversations must accept operations", progress)
            if shared:
                assert progress["resumed_ids"][0] == initial_thread, progress
                assert backend.poll() is None, "Launcher stopped the shared server"
            assert child.poll() is not None, ("Real TUI did not exit", progress,
                                               bytes(output[-5000:]).decode(errors="replace"))
            assert (child.returncode != 0) == crash, (child.returncode, bytes(output[-3000:]))
            def configured_modes(path):
                state = path.read_text()
                # macOS PENDIN is transient buffered-input state set when leaving
                # raw mode; compare the configured flags, not that pending bit.
                if sys.platform == "darwin":
                    state = re.sub(r"lflag=([0-9a-f]+)",
                                   lambda match: f"lflag={int(match[1], 16) & ~termios.PENDIN:x}", state)
                return state
            assert configured_modes(after) == configured_modes(before), ("Terminal input attributes were left changed", crash, before.read_text(), after.read_text())
            assert b"\x1b[?1003l" in output and b"\x1b[?1006l" in output, "Mouse reporting was left enabled"
            assert b"Codex message is too large" not in output and b"native transport limit" not in output
            if sys.platform == "darwin":
                for noise in [b"listening on:", b"readyz:", b"healthz:", b"To reconnect, run:", b"SLOPPY_CODEX_PROXY_TOKEN", b"Token usage so far:"]:
                    assert noise not in output, ("Launcher leaked helper/exit chatter", noise, bytes(output[-4000:]))
            assert progress["model_turns"] == 0, "Startup test must not send a model prompt"
            return {"mode": "backend_failure" if crash else "clean_exit", **progress,
                    "terminal_restored": True, "exit_code": child.returncode}
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=4)
            os.close(master)
            os.close(slave)


if __name__ == "__main__":
    print(json.dumps([check(sys.argv[1], sys.argv[2], crash) for crash in (False, True)] +
                     [check(sys.argv[1], sys.argv[2], False, pickers=True),
                      check(sys.argv[1], sys.argv[2], False, pickers=True, shared=True)]))
