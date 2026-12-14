import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))

from core.integration_promotion import TrevorIntegrationPromoter
from tools import promote_trevor_integration as promotion_cli


class _Runner:
    def __init__(self, *, branch='trevor/integration', status='', pull_requests=None):
        self.branch = branch
        self.status = status
        self.pull_requests = pull_requests if pull_requests is not None else []
        self.calls = []

    def __call__(self, command, **kwargs):
        args = [str(value) for value in command]
        self.calls.append(args)
        stdout = ''
        if args[:3] == ['git', 'branch', '--show-current']:
            stdout = self.branch + '\n'
        elif args[:3] == ['git', 'status', '--porcelain']:
            stdout = self.status
        elif args[:3] == ['gh', 'pr', 'list']:
            stdout = json.dumps(self.pull_requests)
        elif args[:3] == ['gh', 'pr', 'create']:
            stdout = 'https://github.com/example/repo/pull/9\n'
        return subprocess.CompletedProcess(args, 0, stdout=stdout, stderr='')


class IntegrationPromotionTests(unittest.TestCase):
    def _promoter(self, root, runner, validation_commands=()):
        repository = Path(root) / 'repo'
        repository.mkdir()
        return TrevorIntegrationPromoter(
            repository,
            Path(root) / 'data',
            runner=runner,
            validation_commands=validation_commands,
        )

    def test_default_runs_local_validation_without_remote_calls(self):
        runner = _Runner(branch='feature/task', status=' M local-change.py\n')
        with tempfile.TemporaryDirectory() as tmp:
            result = self._promoter(
                tmp,
                runner,
                validation_commands=(('python', '-m', 'unittest'),),
            ).promote()

        self.assertTrue(result['ok'])
        self.assertEqual(result['status'], 'validated_local')
        self.assertEqual(result['branch'], 'feature/task')
        self.assertIn(['git', 'diff', '--check'], runner.calls)
        self.assertIn(['python', '-m', 'unittest'], runner.calls)
        self.assertFalse(any(call[:2] == ['git', 'push'] for call in runner.calls))
        self.assertFalse(any(call and call[0] == 'gh' for call in runner.calls))

    def test_publish_pushes_and_returns_awaiting_human_review_without_merge(self):
        runner = _Runner()
        with tempfile.TemporaryDirectory() as tmp:
            result = self._promoter(tmp, runner).promote(publish=True)

        self.assertTrue(result['ok'])
        self.assertEqual(result['status'], 'awaiting_human_review')
        self.assertTrue(result['created'])
        self.assertEqual('https://github.com/example/repo/pull/9', result['pull_request'])
        self.assertIn(['git', 'push', 'origin', 'trevor/integration'], runner.calls)
        create_command = [
            'gh', 'pr', 'create',
            '--head', 'trevor/integration',
            '--base', 'main',
            '--title', 'Trevor integration',
            '--body', 'Automated Trevor integration promotion guarded by required CI.',
        ]
        self.assertIn(create_command, runner.calls)
        self.assertFalse(any(call[:3] == ['gh', 'pr', 'merge'] for call in runner.calls))
        self.assertNotIn('auto_merge', result)
        self.assertNotIn('merge_method', result)

    def test_publish_reuses_existing_pr_without_create_or_merge(self):
        runner = _Runner(
            pull_requests=[{'number': 4, 'url': 'https://github.com/example/repo/pull/4'}]
        )
        with tempfile.TemporaryDirectory() as tmp:
            result = self._promoter(tmp, runner).promote(publish=True)

        self.assertEqual(result['status'], 'awaiting_human_review')
        self.assertFalse(result['created'])
        self.assertEqual('https://github.com/example/repo/pull/4', result['pull_request'])
        self.assertFalse(any(call[:3] == ['gh', 'pr', 'create'] for call in runner.calls))
        self.assertFalse(any(call[:3] == ['gh', 'pr', 'merge'] for call in runner.calls))

    def test_publish_wrong_branch_or_dirty_worktree_blocks_before_remote_calls(self):
        for runner, error in (
            (_Runner(branch='main'), 'integration_branch_required'),
            (_Runner(status=' M unsafe.py\n'), 'integration_worktree_dirty'),
        ):
            with self.subTest(error=error), tempfile.TemporaryDirectory() as tmp:
                promoter = self._promoter(tmp, runner)
                with self.assertRaisesRegex(RuntimeError, error):
                    promoter.promote(publish=True)
                self.assertFalse(any(call[:2] == ['git', 'push'] for call in runner.calls))
                self.assertFalse(any(call and call[0] == 'gh' for call in runner.calls))
                self.assertNotIn(['git', 'diff', '--check'], runner.calls)

    def test_cli_defaults_to_local_and_requires_publish_flag(self):
        captured = []

        class FakePromoter:
            def __init__(self, repository_root, data_root):
                pass

            def promote(self, *, title, body, publish):
                captured.append(publish)
                return {'ok': True, 'status': 'awaiting_human_review' if publish else 'validated_local'}

        for argv, expected in (
            (['promote_trevor_integration.py'], False),
            (['promote_trevor_integration.py', '--publish'], True),
        ):
            stdout = io.StringIO()
            with patch.object(promotion_cli, 'TrevorIntegrationPromoter', FakePromoter), \
                 patch.object(promotion_cli, 'resolve_data_root', return_value=Path('data')), \
                 patch.object(sys, 'argv', argv), \
                 contextlib.redirect_stdout(stdout):
                exit_code = promotion_cli.main()
            self.assertEqual(exit_code, 0)
            expected_status = 'awaiting_human_review' if expected else 'validated_local'
            self.assertEqual(json.loads(stdout.getvalue())['status'], expected_status)

        self.assertEqual(captured, [False, True])


if __name__ == '__main__':
    unittest.main()
