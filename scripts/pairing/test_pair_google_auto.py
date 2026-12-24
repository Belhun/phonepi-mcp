#!/usr/bin/env python3
"""Unit tests for pairing helpers. No network, cookies, or browser."""
import os
import tempfile
import unittest
from unittest import mock

import importlib.util

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location(
    "pair_google_auto", os.path.join(HERE, "pair-google-auto.py")
)
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


class PairGoogleAutoTests(unittest.TestCase):
    def test_redacts_long_blobs(self):
        blob = "A" * 40
        self.assertEqual(mod.safe("token " + blob), "token <redacted>")
        self.assertNotIn(blob, mod.safe("SID=" + blob))

    def test_local_mode_without_ssh_target(self):
        args = mod.parse_args(["--local"])
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PHONEPI_SSH_TARGET", None)
            cfg = mod.Config(args)
        self.assertTrue(cfg.local)
        self.assertFalse(cfg.use_socks)

    def test_remote_mode_enables_socks_by_default(self):
        args = mod.parse_args(["--ssh-target", "user@messages-host"])
        cfg = mod.Config(args)
        self.assertFalse(cfg.local)
        self.assertTrue(cfg.use_socks)
        self.assertEqual(cfg.ssh_target, "user@messages-host")

    def test_status_file_does_not_need_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "status")
            args = mod.parse_args(["--local", "--status-file", path])
            mod.CFG = mod.Config(args)
            mod.status("COOKIES_CAPTURED: 6 cookies (values not shown)")
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
            self.assertIn("COOKIES_CAPTURED", text)
            self.assertNotIn("SAPISID", text)


if __name__ == "__main__":
    unittest.main()
