"""Keep Omnigent's built-in Claude credential resolver and inference relay on macOS."""

import asyncio
from dataclasses import replace
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic

from omnigent.inner.claude_model_access import ClaudeAuthRequired, resolve_claude_model_access
from omnigent.inner.egress.ca import ensure_ca
from omnigent.util.tls import resolve_ca_file


def subscription(config):
    # Never inherit API credentials, proxy settings or project configuration. Omnigent
    # 0.27 only knows the default Keychain service, not other Claude profiles.
    result = subprocess.run(["claude", "auth", "status", "--json"], capture_output=True, timeout=10)
    status = json.loads(result.stdout) if result.returncode == 0 else {}
    if not (status.get("loggedIn") is True and status.get("authMethod") == "claude.ai"
            and status.get("apiProvider") == "firstParty"):
        sys.exit(2)
    # 0.27 checks its Linux credentials file *before* the Mac Keychain. An
    # expired fallback can shadow a valid Mac login. Keep that lookup empty
    # for the full relay lifetime; the Keychain service stays the default.
    access = resolve_claude_model_access({"CLAUDE_CONFIG_DIR": str(config)})
    if not access.oauth or access.host != "api.anthropic.com" or not access.placeholder.startswith("oa_cred_"):
        sys.exit(2)

    # Wrap the resolver used by both preflight and live requests. On macOS the
    # raw Omnigent 0.27 resolver raises ClaudeAuthRequired on OAuth expiry;
    # Keychain and decoding errors are distinct until worker_environment wraps them.
    read = access.credential
    retry_after = 0

    def credential():
        nonlocal retry_after
        try:
            return read()
        except ClaudeAuthRequired:
            if monotonic() < retry_after:
                raise

        # Other workers may have renewed the same Mac login while we waited.
        lock = Path(os.environ["OMP_OMNIGENT_STATE_DIR"]) / "claude-refresh.lock"
        fd = os.open(lock, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            try:
                return read()
            except ClaudeAuthRequired:
                if monotonic() < retry_after:
                    raise

            # Let Claude Code rotate its own Keychain entry. /model is local
            # (zero inference turns); its exit status alone doesn't prove renewal.
            # Don't launch a process per request if a live login can't be renewed.
            retry_after = monotonic() + 60
            subprocess.run(
                ["claude", "--safe-mode", "--no-session-persistence", "--strict-mcp-config",
                 "--tools", "", "--model", "haiku", "--output-format", "json", "-p", "/model"],
                cwd="/", stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, timeout=12,
            )
            token = read()
            retry_after = 0
            return token
        finally:
            os.close(fd)

    access = replace(access, credential=credential)
    try:
        access.worker_environment({}, Path("/home/worker"))
    except ClaudeAuthRequired:
        sys.exit(5 if retry_after else 3)
    return access


async def serve(access, box, ssh_options):
    # No Mac listening port. Only this VM's SSH connection can reach the
    # private socket, and only the two native inference routes are granted.
    with TemporaryDirectory(prefix="omp-model-", dir="/private/tmp") as directory:
        root = Path(directory)
        cert, key = ensure_ca(root)
        proxy = access.create_proxy([], cert, key, upstream_ca_bundle=Path(resolve_ca_file()))
        socket = root / "relay.sock"
        await proxy.start_unix(socket)
        tunnel = await asyncio.create_subprocess_exec(
            "/usr/bin/ssh", *ssh_options, "-R", f"127.0.0.1:6768:{socket}", f"worker@{box}",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        )
        try:
            if await asyncio.wait_for(tunnel.stdout.readexactly(5), 15) != b"READY":
                sys.exit(4)
            # The guest receives a random per-boot handle and public CA, never a
            # Claude access token, refresh token, private key, or host settings.
            bootstrap = await asyncio.create_subprocess_exec(
                "/usr/local/bin/container", "exec", "-i", "-w", "/home/worker", box,
                "/usr/local/bin/omni-boot", "claude-host", stdin=asyncio.subprocess.PIPE,
                stdout=subprocess.DEVNULL,
            )
            await bootstrap.communicate(access.placeholder.encode() + b"\n" + cert.read_bytes())
            if bootstrap.returncode or tunnel.returncode is not None:
                sys.exit(4)
            print("READY", flush=True)
            # A crashed coordinator can reconnect to a pending native turn.
            # Stopping the VM closes sshd; even an abandoned VM has a hard limit.
            await asyncio.wait_for(tunnel.wait(), 33 * 60)
        finally:
            if tunnel.returncode is None:
                tunnel.kill()
                await tunnel.wait()
            await proxy.stop()


if __name__ == "__main__":
    os.umask(0o077)
    with TemporaryDirectory(prefix="omp-profile-") as config:
        access = subscription(config)
        if sys.argv[1] != "--check":
            asyncio.run(serve(access, sys.argv[1], sys.argv[2:]))
