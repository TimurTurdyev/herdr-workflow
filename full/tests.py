"""Filesystem tests on temporary homes with no service or network."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import install


class Installation(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        target = patch.multiple(install, HOME=self.home, KIT=self.home / "kit")
        target.start()
        self.addCleanup(target.stop)

    def test_partial_install_resumes_without_overwriting(self):
        a, b = self.home / "bin/a", self.home / "bin/b"
        install.put(a, b"one", True)
        inode = a.stat().st_ino
        for path, data in [(a, b"one"), (b, b"two")]:
            install.put(path, data, True)
        self.assertEqual(inode, a.stat().st_ino)
        self.assertTrue(os.access(b, os.X_OK))
        with self.assertRaises(ValueError):
            install.put(a, b"new", True)
        self.assertEqual(b"one", a.read_bytes())

    def test_concurrent_file_creation_and_interrupted_copy(self):
        target = self.home / "result"
        left = install.KIT / "pending/unfinished"
        left.parent.mkdir(parents=True)
        left.write_bytes(b"partial")
        install.put(target, b"complete")
        with self.assertRaises(FileExistsError):
            install.commit_file(left, target)
        self.assertEqual(b"complete", target.read_bytes())
        self.assertEqual(1, target.stat().st_nlink)

    def test_linked_targets_and_parents(self):
        original = self.home / "data"
        original.write_bytes(b"old")
        os.link(original, self.home / "other")
        (self.home / "link").symlink_to(original)
        (self.home / "dir").symlink_to(self.home)
        for path in ["other", "link", "dir/new"]:
            with self.assertRaises(ValueError):
                install.put(self.home / path, b"old")
        self.assertFalse((self.home / "new").exists())
        self.assertEqual(b"old", original.read_bytes())

    def test_project_scope_and_existing_settings(self):
        project = self.home / "example"
        repo = project / "repo"
        (repo / ".git").mkdir(parents=True, mode=0o700)
        with self.assertRaises(ValueError):
            install.project_dir(repo)
        workspace = install.project_dir(project)
        plan = {}
        install.connect_project(plan, workspace)
        for path, data in plan.items():
            install.put(path, data)
        self.assertEqual(1, len(plan))
        folder = self.home / ".claude"
        folder.mkdir()
        (folder / "settings.json").write_text("{}")
        plan = {}
        install.connect_project(plan, workspace)
        install.profiles(plan, True)
        self.assertEqual({}, plan)


if __name__ == "__main__":
    unittest.main()
