"""Run with the Python interpreter beside omni. No Mac credential reads or network."""
import asyncio
import json
import os
from pathlib import Path
import runpy
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from omnigent.inner.claude_model_access import ClaudeAuthRequired, _ClaudeCredential

subscription = runpy.run_path(str(Path(__file__).parents[1] / "src/claude_relay.py"))["subscription"]


class RelayLogin(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.source = self.directory / ".credentials.json"
        self.save(expired=True)
        self.status = {"loggedIn": True, "authMethod": "claude.ai", "apiProvider": "firstParty"}
        self.renew = True
        self.attempts = 0
        env = patch.dict(os.environ, {"OMP_OMNIGENT_STATE_DIR": temp.name})
        env.start()
        self.addCleanup(env.stop)
        cli = patch.object(subprocess, "run", self.cli)
        cli.start()
        self.addCleanup(cli.stop)

    def save(self, *, expired):
        self.source.write_text(json.dumps({"claudeAiOauth": {
            "expiresAt": 1 if expired else 10**14, "accessToken": "fixture-only-not-a-real-token",
        }}))

    def cli(self, args, **options):
        if args == ["claude", "auth", "status", "--json"]:
            return subprocess.CompletedProcess(args, 0, stdout=json.dumps(self.status))
        self.attempts += 1
        self.assertEqual(args[0], "claude")
        self.assertEqual(args[args.index("-p") + 1], "/model")
        self.assertIn("--safe-mode", args)
        self.assertEqual(args[args.index("--tools") + 1], "")
        self.assertIn("--strict-mcp-config", args)
        self.assertIn("--no-session-persistence", args)
        self.assertEqual(options["cwd"], "/")
        if self.renew:
            self.save(expired=False)
        # /model can succeed locally even if the server refused renewal.
        return subprocess.CompletedProcess(args, 0)

    def test_expired_at_preflight(self):
        access = subscription(self.directory)
        self.assertEqual(self.attempts, 1)
        worker = {}
        access.worker_environment(worker, Path("/home/worker"))
        self.assertTrue(access.oauth)
        self.assertTrue(worker["CLAUDE_CODE_OAUTH_TOKEN"].startswith("oa_cred_"))
        self.assertNotIn("fixture-only", str(worker))
        self.assertEqual(self.attempts, 1)

    def test_expires_during_native_tool_loop(self):
        self.save(expired=False)
        access = subscription(self.directory)
        self.assertEqual(self.attempts, 0)
        self.save(expired=True)
        signer = _ClaudeCredential(access.credential)
        self.assertEqual(asyncio.run(signer.token_for_request()), "fixture-only-not-a-real-token")
        self.assertEqual(self.attempts, 1)
        signer.invalidate_after_unauthorized()
        self.save(expired=True)
        self.renew = False
        for _ in range(2):
            with self.assertRaises(ClaudeAuthRequired):
                asyncio.run(signer.token_for_request())
        self.assertEqual(self.attempts, 2)
        self.save(expired=False)
        self.assertEqual(asyncio.run(signer.token_for_request()), "fixture-only-not-a-real-token")

    def test_another_worker_already_renewed_before_lock(self):
        with patch("fcntl.flock", side_effect=lambda *_: self.save(expired=False)):
            subscription(self.directory)
        self.assertEqual(self.attempts, 0)

    def test_still_expired_is_not_a_keychain_lock(self):
        self.renew = False
        with self.assertRaises(SystemExit) as error:
            subscription(self.directory)
        self.assertEqual(error.exception.code, 5)
        self.assertEqual(self.attempts, 1)

    def test_unreadable_source_and_non_subscription_never_trigger_refresh(self):
        self.source.write_text("invalid")
        with self.assertRaises(SystemExit) as error:
            subscription(self.directory)
        self.assertEqual(error.exception.code, 3)
        self.status["authMethod"] = "apiKey"
        with self.assertRaises(SystemExit) as error:
            subscription(self.directory)
        self.assertEqual(error.exception.code, 2)
        self.assertEqual(self.attempts, 0)


if __name__ == "__main__":
    unittest.main()
