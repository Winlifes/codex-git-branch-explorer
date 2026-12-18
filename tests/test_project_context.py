"""Regression tests for a shared MCP process opened from different Codex tasks."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from mcp_server import Server
from git_explorer import GitError
from project_context import ProjectContext
from github_setup import project_path


class ProjectContextTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.home = self.root / "codex-data"
        self.home.mkdir()
        self.empty = self.root / "empty directory"
        self.empty.mkdir()
        self.repo_a = self.root / "项目 A"
        self.repo_b = self.root / "项目 B"
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        self.env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
                        GIT_AUTHOR_NAME="Test", GIT_AUTHOR_EMAIL="test@example.test",
                        GIT_COMMITTER_NAME="Test", GIT_COMMITTER_EMAIL="test@example.test")
        for repo, branch in ((self.repo_a, "project-a"), (self.repo_b, "project-b")):
            repo.mkdir()
            self.git(repo, "init", "-b", branch)
            (repo / "hello.txt").write_text(branch)
            self.git(repo, "add", ".")
            self.git(repo, "commit", "-m", branch + " first commit")
        self.server = Server(cwd="/", codex_home=self.home)

    def git(self, repo, *args):
        return subprocess.check_output(["git", "-C", str(repo), "-c", "commit.gpgsign=false",
            "-c", "core.hooksPath=" + str(self.root / "no-hooks"), *args], env=self.env, stderr=subprocess.PIPE)

    def task(self, identifier, cwd, has_user_event=1):
        # The connection context commits but leaves the file locked on Windows.
        with closing(sqlite3.connect(self.home / "state_5.sqlite")) as connection:
            connection.execute("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, cwd TEXT, has_user_event INTEGER)")
            connection.execute("INSERT OR REPLACE INTO threads VALUES (?, ?, ?)", (identifier, str(cwd), has_user_event))
            connection.commit()

    def desktop(self, assignments):
        state = {"thread-project-assignments": assignments,
                 "local-projects": {"a": {"rootPaths": [str(self.repo_a)]},
                                    "b": {"rootPaths": [str(self.repo_b)]}},
                 "selected-project": "b"}
        (self.home / ".codex-global-state.json").write_text(json.dumps(state))
        return state

    def call(self, identifier, name="git_panel", **arguments):
        result = self.server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": name, "arguments": arguments,
                       "_meta": {"thread_id": identifier, "threadId": identifier}}})["result"]
        self.assertFalse(result.get("isError"), result)
        return result["_meta"]["gitExplorer"]

    def test_slash_process_cwd_uses_calling_task_and_finds_repo_from_subdirectory(self):
        subdir = self.repo_a / "src"
        subdir.mkdir()
        self.task("task-a", subdir)
        before = (self.home / "state_5.sqlite").read_bytes()
        result = self.call("task-a")
        self.assertEqual(result["repository"]["path"], str(self.repo_a))
        history = self.call("task-a", "git_query", action="commits")
        self.assertEqual(history["commits"][0]["subject"], "project-a first commit")
        self.assertEqual((self.home / "state_5.sqlite").read_bytes(), before)

    def test_interleaved_tasks_never_share_a_selected_repository(self):
        self.task("task-a", self.repo_a)
        self.task("task-b", self.repo_b)
        for identifier, repo in [("task-a", self.repo_a), ("task-b", self.repo_b), ("task-a", self.repo_a)]:
            self.assertEqual(self.call(identifier)["repository"]["path"], str(repo))

    def test_new_desktop_task_before_first_turn_uses_its_project_assignment(self):
        self.desktop({"fresh-task": {"projectKind": "local", "projectId": "a"}})
        self.assertFalse((self.home / "state_5.sqlite").exists())
        self.assertEqual(self.call("fresh-task")["repository"]["path"], str(self.repo_a))
        self.assertFalse((self.home / "state_5.sqlite").exists())

    def test_task_worktree_wins_over_saved_project_main_checkout(self):
        worktree = self.root / "worktree"
        self.git(self.repo_a, "worktree", "add", "-b", "worktree-branch", str(worktree))
        self.task("task-a", worktree)
        self.desktop({"task-a": {"projectKind": "local", "projectId": "a"}})
        result = self.call("task-a")
        self.assertEqual(result["repository"]["path"], str(worktree))
        self.assertEqual(result["repository"]["current_ref"], "refs/heads/worktree-branch")

    def test_non_git_task_does_not_fall_back_to_another_project_or_process_cwd(self):
        self.task("non-git-task", self.empty)
        self.server = Server(cwd=self.repo_b, codex_home=self.home)
        self.desktop({"non-git-task": {"projectKind": "local", "projectId": "a"}})
        result = self.call("non-git-task")
        self.assertTrue(result["needs_repository"])
        self.assertEqual(result["suggested_path"], str(self.empty))
        self.assertIn("不是 Git 仓库", result["reason"])
        self.assertEqual(result["context"]["message_status"], "sent")
        self.assertEqual(result["context"]["repository_status"], "not_found")
        self.assertEqual(result["context"]["paths"], [str(self.empty)])

    def test_old_task_after_project_move_uses_its_updated_project_assignment(self):
        self.task("old-task", self.root / "removed-old-checkout")
        self.desktop({"old-task": {"projectKind": "local", "projectId": "a"}})
        self.assertEqual(self.call("old-task")["repository"]["path"], str(self.repo_a))

    def test_missing_context_returns_empty_picker_and_refresh_can_recover(self):
        self.desktop({"other-task": {"projectKind": "local", "projectId": "b"}})
        result = self.call("new-task")
        self.assertTrue(result["needs_repository"])
        self.assertEqual(result["suggested_path"], "")
        self.assertEqual(result["context"]["message_status"], "unknown")
        self.assertEqual(result["context"]["repository_status"], "pending")
        self.task("new-task", self.repo_a)
        result = self.call("new-task", "git_query", action="branches")
        self.assertEqual(result["repository"]["path"], str(self.repo_a))

    def test_multiple_project_roots_require_selection_and_manual_choice_wins(self):
        state = self.desktop({"task-a": {"projectKind": "local", "projectId": "a"}})
        state["local-projects"]["a"]["rootPaths"].append(str(self.repo_b))
        (self.home / ".codex-global-state.json").write_text(json.dumps(state))
        result = self.call("task-a")
        self.assertTrue(result["needs_repository"])
        self.assertEqual({repo["path"] for repo in result["repositories"]}, {str(self.repo_a), str(self.repo_b)})
        result = self.call("task-a", "git_query", action="branches", repo=str(self.repo_b))
        self.assertEqual(result["repository"]["path"], str(self.repo_b))

    def test_workspace_with_sibling_repositories_opens_the_selected_history(self):
        self.task("workspace", self.root)
        result = self.call("workspace")
        self.assertTrue(result["needs_repository"])
        self.assertEqual(result["context"]["repository_status"], "multiple")
        self.assertEqual([item["path"] for item in result["repositories"]], [str(self.repo_a), str(self.repo_b)])
        for candidate, branch in zip(result["repositories"], ("project-a", "project-b")):
            path = candidate["path"]
            branches = self.call("workspace", "git_query", action="branches", repo=path)
            self.assertEqual(branches["repository"]["current_ref"], "refs/heads/" + branch)
            history = self.call("workspace", "git_query", action="commits", repo=path, all_branches=True)
            self.assertEqual([item["subject"] for item in history["commits"]], [branch + " first commit"])
        rechecked = self.call("workspace", "git_query", action="branches")
        self.assertEqual(rechecked["repositories"], result["repositories"])

    @unittest.skipUnless(os.name == "nt", "Windows extended paths")
    def test_extended_workspace_path_matches_git_roots_and_excludes_home(self):
        self.task("workspace", "\\\\?\\" + str(self.root))
        result = self.call("workspace")
        self.assertEqual([item["path"] for item in result["repositories"]], [str(self.repo_a), str(self.repo_b)])
        with patch.object(Path, "home", return_value=self.root):
            self.assertEqual(self.call("workspace")["repositories"], [])
            with self.assertRaises(GitError):
                project_path("\\\\?\\" + str(self.root))

    def test_disappearing_candidate_does_not_hide_siblings_or_auto_select(self):
        candidates = []

        def compare(left, right):
            if right in (self.repo_a, self.repo_b):
                candidates.append(right)
                if len(candidates) == 1:
                    raise FileNotFoundError()
            return left == right

        with patch("repository_discovery.same_directory", side_effect=compare):
            result = self.call("task", repo=str(self.root))
        self.assertEqual(result["context"]["repository_status"], "partial")
        self.assertEqual(len(candidates), 2)
        self.assertEqual([repo["path"] for repo in result["repositories"]], [str(candidates[1])])

    def test_manual_workspace_uses_the_same_picker_as_the_task(self):
        self.task("workspace", self.root)
        expected = self.call("workspace")["repositories"]
        self.assertEqual(len(expected), 2)
        manual = self.call("other-task", "git_query", action="branches", repo=str(self.root))
        self.assertEqual(manual["repositories"], expected)
        self.assertEqual(manual["context"]["manual_path"], str(self.root))
        self.assertNotIn("manual_path", self.call("workspace")["context"])
        empty = self.call("other-task", repo=str(self.empty))
        self.assertEqual(empty["context"]["manual_path"], str(self.empty))
        self.assertEqual(empty["context"]["repository_status"], "not_found")
        self.assertEqual(self.call("other-task", repo=str(self.root))["repositories"], expected)
        with patch.dict(os.environ, HOME=str(self.root.parent), USERPROFILE=str(self.root.parent)):
            self.assertEqual(self.call("other-task", repo="~/" + self.root.name)["repositories"], expected)

    def test_explicit_parent_cannot_redirect_queries_or_writes_to_its_only_child(self):
        self.repo_a.rename(self.empty / "child")
        self.assertEqual(self.call("task", repo=str(self.empty))["repository"]["name"], "child")
        with patch("mcp_server.discover") as discovery:
            for name, action in (("git_query", "status"), ("git_prepare", "commit"), ("git_apply", None)):
                args = {"action": action} if action else {"token": "invalid"}
                with self.subTest(tool=name), self.assertRaises(GitError):
                    self.server.call(name, dict(args, repo=str(self.empty)))
            discovery.assert_not_called()

    def test_nested_worktree_is_discovered_but_other_tasks_keep_their_own_checkout(self):
        group = self.empty / "group"
        group.mkdir()
        worktree = group / "feature worktree"
        self.git(self.repo_a, "worktree", "add", "-b", "feature", str(worktree))
        self.task("workspace", self.empty)
        self.task("task-a", self.repo_a)
        self.assertEqual(self.call("workspace")["repository"]["path"], str(worktree))
        self.assertEqual(self.call("task-a")["repository"]["path"], str(self.repo_a))

    def test_discovery_does_not_follow_a_directory_symlink_or_probe_process_cwd(self):
        alias = self.empty / "directory link"
        try:
            alias.symlink_to(self.repo_a, target_is_directory=True)
        except OSError as error:
            self.skipTest(str(error))
        self.task("workspace", self.empty)
        result = self.call("workspace")
        self.assertEqual(result["context"]["repository_status"], "not_found")
        self.assertEqual(result["repositories"], [])
        # A less specific launcher cwd is not a task workspace, even if it
        # contains repositories. Keep the preexisting exact cwd lookup.
        launcher = Server(cwd=self.root, codex_home=self.home)
        result = launcher.call("git_panel", {})["_meta"]["gitExplorer"]
        self.assertEqual(result["repositories"], [])

    def test_scan_limit_is_not_reported_as_no_git_repository(self):
        for name in ("first", "second"):
            (self.empty / name).mkdir()
        self.task("workspace", self.empty)
        with patch("repository_discovery.MAX_ENTRIES", 1):
            result = self.call("workspace")
        self.assertEqual(result["context"]["repository_status"], "partial")
        self.assertEqual(result["suggested_path"], str(self.empty))

    def test_invalid_or_conflicting_metadata_and_unreadable_state_never_guess(self):
        context = ProjectContext(self.home)
        for meta in ({"threadId": []}, {"threadId": "../escape"}, {"threadId": "a", "thread_id": "b"}):
            self.assertEqual(context.paths(meta), [])
        (self.home / "state_5.sqlite").write_bytes(b"not a database")
        (self.home / ".codex-global-state.json").write_text("{")
        self.assertEqual(context.paths({"threadId": "task-a"}), [])
        self.assertEqual(context.inspect({"threadId": "task-a"})["message_status"], "unknown")
        self.assertIsNone(context.paths({}))

    def test_persisted_no_message_flag_and_refresh_after_first_message(self):
        self.task("draft", self.empty, has_user_event=0)
        result = self.call("draft")
        self.assertEqual(result["context"]["message_status"], "not_sent")
        self.assertEqual(result["context"]["repository_status"], "not_found")
        self.task("draft", self.empty, has_user_event=1)
        result = self.call("draft", "git_query", action="branches")
        self.assertEqual(result["context"]["message_status"], "sent")
        self.assertEqual(result["context"]["repository_status"], "not_found")
        self.git(self.empty, "init", "-b", "main")
        result = self.call("draft", "git_query", action="branches")
        self.assertEqual(result["repository"]["path"], str(self.empty))

    def test_ephemeral_task_never_claims_no_messages_or_no_repository(self):
        self.task("other-task", self.repo_a)
        self.desktop({"other-task": {"projectKind": "local", "projectId": "a"}})
        result = self.call("ephemeral-host-task")
        self.assertEqual(result["context"]["message_status"], "unknown")
        self.assertEqual(result["context"]["repository_status"], "pending")
        self.assertEqual(result["context"]["paths"], [])
        self.assertNotIn("不是 Git 仓库", result["reason"])

    def test_git_and_directory_errors_are_not_reported_as_missing_repository(self):
        self.task("task-a", self.repo_a)
        with patch("repository_discovery.Repository", side_effect=GitError("找不到 Git。", "git_unavailable")):
            result = self.call("task-a")
        self.assertEqual(result["context"]["repository_status"], "unavailable")
        self.assertEqual(result["context"]["error"], "找不到 Git。")
        self.task("missing-directory", self.root / "does-not-exist")
        result = self.call("missing-directory")
        self.assertEqual(result["context"]["message_status"], "sent")
        self.assertEqual(result["context"]["repository_status"], "unavailable")
        self.assertIn("不存在", result["context"]["error"])

    def test_older_schema_without_message_flag_remains_usable(self):
        with closing(sqlite3.connect(self.home / "state_5.sqlite")) as connection:
            connection.execute("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT)")
            connection.execute("INSERT INTO threads VALUES (?, ?)", ("older-task", str(self.empty)))
            connection.commit()
        result = self.call("older-task")
        self.assertEqual(result["context"]["message_status"], "unknown")
        self.assertEqual(result["context"]["repository_status"], "not_found")


if __name__ == "__main__":
    unittest.main()
