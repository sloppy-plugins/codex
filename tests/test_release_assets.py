import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import release

SPEC = importlib.util.spec_from_file_location(
    "release_assets", release.ROOT / "release-assets.py"
)
assets = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(assets)


class ReleaseAssetTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.tag = "v1.2.3"
        self.package = {
            "name": f"@sloppy-plugins/{release.PLUGIN_ID}",
            "version": "1.2.3",
        }
        self.manifest = {"plugin": {"id": release.PLUGIN_ID, "version": "1.2.3"}}
        for name, value in [
            ("plugin.json", self.manifest),
            ("package.json", self.package),
            (
                "package-lock.json",
                {"version": "1.2.3", "packages": {"": {"version": "1.2.3"}}},
            ),
        ]:
            (self.root / name).write_text(json.dumps(value))
        self.artifact = self.root / f"sloppy-plugins-{release.PLUGIN_ID}-1.2.3.tgz"
        self.archive()
        self.reader_patch = patch.object(assets, "get_release", return_value=None)
        self.remote = self.reader_patch.start()
        self.addCleanup(self.reader_patch.stop)
        command_patch = patch.object(assets, "run", return_value="")
        self.command = command_patch.start()
        self.addCleanup(command_patch.stop)

    def archive(self):
        with tarfile.open(self.artifact, "w:gz") as archive:
            for name, value in [
                ("package.json", self.package),
                ("plugin.json", self.manifest),
            ]:
                content = json.dumps(value).encode()
                member = tarfile.TarInfo("package/" + name)
                member.size = len(content)
                archive.addfile(member, io.BytesIO(content))

    def report(self, digest=None, draft=False):
        return {
            "draft": draft,
            "prerelease": False,
            "assets": [{"name": self.artifact.name, "digest": digest}],
        }

    def publish(self):
        with contextlib.redirect_stdout(io.StringIO()):
            assets.publish(self.root, self.tag, self.artifact)

    def commands(self):
        return [call.args[0] for call in self.command.call_args_list]

    def test_tag_push_can_create_attach_and_publish_a_release(self):
        self.publish()
        commands = self.commands()
        self.assertEqual(
            [command[1:3] for command in commands],
            [["release", "create"], ["release", "upload"], ["release", "edit"]],
        )
        self.assertIn("--verify-tag", commands[0])
        self.assertIn("--draft", commands[0])
        self.assertIn("--draft=false", commands[2])
        self.assertFalse(any("--clobber" in command for command in commands))

    def test_duplicate_release_event_skips_identical_published_asset(self):
        self.remote.return_value = self.report(
            "sha256:" + hashlib.sha256(self.artifact.read_bytes()).hexdigest()
        )
        self.publish()
        self.command.assert_not_called()

    def test_different_published_bytes_are_never_overwritten(self):
        self.remote.return_value = self.report("sha256:other", draft=True)
        with self.assertRaisesRegex(ValueError, "immutable"):
            self.publish()
        self.command.assert_not_called()

    def test_older_assets_without_a_digest_are_downloaded_and_verified(self):
        self.remote.return_value = self.report()

        def download(command, _root, _context):
            self.assertEqual(command[1:3], ["release", "download"])
            (
                Path(command[command.index("--dir") + 1]) / self.artifact.name
            ).write_bytes(self.artifact.read_bytes())
            return ""

        self.command.side_effect = download
        self.publish()
        self.assertEqual(self.command.call_count, 1)

    def test_retry_finishes_draft_without_uploading_the_same_asset_twice(self):
        self.remote.return_value = self.report(
            "sha256:" + hashlib.sha256(self.artifact.read_bytes()).hexdigest(),
            draft=True,
        )
        self.publish()
        self.assertEqual(self.commands()[0][1:3], ["release", "edit"])
        self.assertEqual(self.command.call_count, 1)

    def test_upload_failure_does_not_publish_an_incomplete_draft(self):
        def fail_upload(command, _root, _context):
            if command[2] == "upload":
                raise RuntimeError("Upload failed")
            return ""

        self.command.side_effect = fail_upload
        with self.assertRaisesRegex(RuntimeError, "Upload failed"):
            self.publish()
        self.assertFalse(any(command[2] == "edit" for command in self.commands()))

    def test_prerelease_and_manifest_mismatches_cannot_publish(self):
        self.remote.return_value = {"prerelease": True}
        with self.assertRaisesRegex(ValueError, "prerelease"):
            self.publish()
        self.remote.return_value = None
        self.manifest["plugin"]["version"] = "9.9.9"
        self.archive()
        with self.assertRaisesRegex(ValueError, "Tarball manifests"):
            self.publish()
        self.command.assert_not_called()

    def test_missing_release_is_distinguished_from_authentication_failure(self):
        self.reader_patch.stop()
        reader = assets.get_release
        with patch.object(
            assets.subprocess,
            "run",
            return_value=subprocess.CompletedProcess([], 1, "", "HTTP 404"),
        ):
            self.assertIsNone(reader(self.root, self.tag))
        with patch.object(
            assets.subprocess,
            "run",
            return_value=subprocess.CompletedProcess([], 1, "", "HTTP 401"),
        ):
            with self.assertRaisesRegex(RuntimeError, "no release was changed"):
                reader(self.root, self.tag)
        self.command.assert_not_called()


if __name__ == "__main__":
    unittest.main()
