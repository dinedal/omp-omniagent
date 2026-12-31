"""Bind the same runner-owned terminal as `omni antigravity`, without attaching a TTY."""
import asyncio
import sys

import httpx
from omnigent.host.daemon_launch import launch_or_reuse_daemon_runner, wait_for_runner_online
from omnigent.native.native_terminal import bind_session_runner


async def main(origin, host, session, workspace, mode):
    # Binding waits for cold-start model discovery, not just runner registration.
    timeout = httpx.Timeout(30.0, read=120.0)
    async with httpx.AsyncClient(base_url=origin, timeout=timeout, trust_env=False) as client:
        runner = await launch_or_reuse_daemon_runner(
            client, host_id=host, session_id=session, workspace=workspace, fresh=mode == "fresh"
        )
        await wait_for_runner_online(client, runner, timeout_s=30)
        await bind_session_runner(client, session, runner)


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:]))
