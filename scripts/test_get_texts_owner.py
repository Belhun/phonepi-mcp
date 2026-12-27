#!/usr/bin/env python3
import json
import os
import tempfile
import unittest
from unittest import mock

import importlib.util

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location("get_texts", os.path.join(HERE, "get-texts.py"))
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


class OwnerRoutingTests(unittest.TestCase):
    def test_remote_owner_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "texting-owner")
            with open(path, "w", encoding="utf-8") as f:
                f.write(json.dumps({"owner": "primary"}))
            env = {
                "PHONEPI_TEXTING_OWNER_FILE": path,
                "PHONEPI_REMOTE_TEXTING_OWNER": "primary",
            }
            with mock.patch.dict(os.environ, env, clear=False):
                self.assertTrue(mod.remote_owns_texting())
            env["PHONEPI_REMOTE_TEXTING_OWNER"] = "other"
            with mock.patch.dict(os.environ, env, clear=False):
                self.assertFalse(mod.remote_owns_texting())

    def test_ssh_cmd_requires_target(self):
        with mock.patch.dict(os.environ, {"PHONEPI_SSH_TARGET": ""}, clear=False):
            os.environ.pop("PHONEPI_SSH_TARGET", None)
            with self.assertRaises(RuntimeError):
                mod.ssh_cmd("true")

    def test_ssh_cmd_has_no_hardcoded_host(self):
        env = {
            "PHONEPI_SSH_TARGET": "user@messages-host",
            "PHONEPI_SSH_KEY": "/tmp/id_test",
        }
        with mock.patch.dict(os.environ, env, clear=False):
            cmd = mod.ssh_cmd("get-texts.py -status")
        joined = " ".join(cmd)
        self.assertIn("user@messages-host", joined)
        self.assertNotIn("100.", joined)
        self.assertNotIn("messages-host.example", joined)


if __name__ == "__main__":
    unittest.main()
