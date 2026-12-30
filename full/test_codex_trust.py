from pathlib import Path
import os
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).parent / "skills/chain/scripts"))
import kinds


class CodexTrustTest(unittest.TestCase):
    """Expected answers are those of Codex 0.180.0 itself, started in folders of the same shape."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(os.path.realpath(tmp.name))

    def make(self, *paths):
        for path in paths:
            target = self.root / path
            if target.name == "HEAD":
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text("ref: refs/heads/main\n")
            else:
                target.mkdir(parents=True, exist_ok=True)

    def opens(self, folder, **levels):
        return kinds.codex_opens({str(self.root / k): v for k, v in levels.items()}, str(self.root / folder),
                                 self.root / "codex-home")

    def test_only_a_repository_or_a_codex_folder_needs_a_saved_trust(self):
        self.make("up/plain", "up/wrap/app/.git/HEAD", "up/repo/.git/HEAD", "up/repo/x", "up/dot/.codex", "up/dot/x",
                  "up/empty/.git")
        for folder in ("up/plain", "up/wrap", "up/dot/x", "up/empty"):
            self.assertTrue(self.opens(folder), folder)
            self.assertTrue(self.opens(folder, up="untrusted"), folder)
        for folder in ("up/wrap/app", "up/repo", "up/repo/x", "up/dot"):
            self.assertFalse(self.opens(folder), folder)
            self.assertFalse(self.opens(folder, up="trusted"), folder + ": a plain parent gives no trust")
        self.assertTrue(self.opens("up/repo/x", **{"up/repo": "trusted"}))
        self.assertFalse(self.opens("up/repo/x", **{"up/repo": "trusted", "up/repo/x": "untrusted"}))
        self.assertFalse(self.opens("up/plain", **{"up/plain": "untrusted"}))

    def test_worktree_takes_the_trust_of_its_main_repository(self):
        self.make("main/.git/HEAD", "main/.git/worktrees/wt", "wt/x", "stray")
        (self.root / "main/.git/worktrees/wt/gitdir").write_text(f"{self.root}/wt/.git\n")
        for name in ("wt", "stray"):
            (self.root / name / ".git").write_text(f"gitdir: {self.root}/main/.git/worktrees/wt\n")
        self.assertTrue(self.opens("wt/x", main="trusted"))
        self.assertFalse(self.opens("wt/x"))
        self.assertFalse(self.opens("stray", main="trusted"), "the repository does not know this checkout")

    def test_every_codex_folder_up_to_the_root_must_be_trusted(self):
        self.make("repo/.git/HEAD", "repo/.codex", "repo/x/.codex", "repo/x/y")
        self.assertTrue(self.opens("repo/x/y", repo="trusted"))
        self.assertFalse(self.opens("repo/x/y", repo="trusted", **{"repo/x": "untrusted"}))
        self.assertFalse(self.opens("repo/x/y", **{"repo/x": "trusted"}))

    def test_both_trust_screens_stop_the_start(self):
        for text in ("Trust this folder? Codex can read, edit, and run files here",
                     "Config, hooks, and exec policies from untrusted\n  folders stay disabled. Trusted project"):
            self.assertEqual(kinds.Codex().start_block(f"  Folder access\n  /tmp/x\n\n  {text}")[0], "доверие")


if __name__ == "__main__":
    unittest.main()
