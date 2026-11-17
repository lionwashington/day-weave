"""Isolated local Git/cron-runner tests; no production cron, network or credentials."""
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'cron/ops/maintenance/workspace-backup.sh'
spec = importlib.util.spec_from_file_location('backup', SCRIPT.with_suffix('.py'))
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class BackupTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='workspace-backup-test-')
        self.base = Path(self.tmp.name)
        self.repo = self.base / 'work space'
        self.remote = self.base / 'remote.git'
        self.repo.mkdir()
        self.env = dict(os.environ, REPO_DIR=str(self.repo), BACKUP_BRANCH='master',
                        GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1',
                        GIT_AUTHOR_NAME='Synthetic Test', GIT_AUTHOR_EMAIL='test@example.invalid',
                        GIT_COMMITTER_NAME='Synthetic Test', GIT_COMMITTER_EMAIL='test@example.invalid')
        self.cmd('git', 'init', '--bare', str(self.remote))
        self.git('init', '-b', 'master')
        self.write('.gitignore', '/private/\n/.cache/\n')
        self.git('add', '.')
        self.git('commit', '-m', 'initial')
        self.git('remote', 'add', 'origin', str(self.remote))
        self.git('push', 'origin', 'master')

    def tearDown(self):
        self.tmp.cleanup()

    def cmd(self, *args, check=True, env=None):
        return subprocess.run(args, env=env or self.env, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, check=check, timeout=30)

    def git(self, *args):
        return self.cmd('git', '-C', str(self.repo), *args).stdout.decode().strip()

    def write(self, name, text):
        file = self.repo / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def run_backup(self, *args, ok=True, env=None):
        p = self.cmd('bash', str(SCRIPT), *args, check=False, env=env)
        self.assertEqual(p.returncode == 0, ok, (p.stdout, p.stderr))
        return p

    def remote_sha(self):
        return self.cmd('git', '--git-dir', str(self.remote), 'rev-parse', 'master').stdout.decode().strip()

    def test_backup_and_no_change(self):
        self.write('data/health/sample.json', '{"synthetic":true}\n')
        self.write('memory/raw/new.md', 'synthetic note')
        self.write('private/do-not-upload.txt', 'excluded')
        self.write('.cache/download', 'excluded')
        self.run_backup()
        head = self.git('rev-parse', 'HEAD')
        self.assertEqual(head, self.remote_sha())
        self.assertNotIn('private/', self.git('ls-files'))
        p = self.run_backup()
        self.assertIn(b'"created": false', p.stdout)
        self.assertEqual(head, self.git('rev-parse', 'HEAD'))

    def test_push_failure_retried_when_clean(self):
        hook = self.remote / 'hooks/pre-receive'
        hook.write_text('#!/bin/sh\nexit 1\n')
        hook.chmod(0o700)
        old = self.remote_sha()
        self.write('new.md', 'synthetic')
        self.run_backup(ok=False)
        head = self.git('rev-parse', 'HEAD')
        self.assertNotEqual(old, head)
        self.assertEqual(self.git('status', '--porcelain'), '')
        hook.unlink()
        p = self.run_backup()
        self.assertIn(b'"pending_commits": 1', p.stdout)
        self.assertEqual(head, self.remote_sha())
        self.assertEqual(head, self.git('rev-parse', 'HEAD'))

    def test_check_does_not_stage(self):
        self.write('new.md', 'synthetic')
        old = self.git('rev-parse', 'HEAD')
        report = self.base / 'manifest.json'
        self.run_backup('--check', '--report', str(report))
        self.assertEqual(old, self.git('rev-parse', 'HEAD'))
        self.assertEqual('', self.git('diff', '--cached', '--name-only'))
        self.assertEqual(report.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(report.read_text())['candidates'], 1)

    def test_secret_blocked_without_disclosure(self):
        secret = 'gh' + 'p_' + 'X' * 36
        self.write('notes.md', secret)
        p = self.run_backup(ok=False)
        self.assertNotIn(secret.encode(), p.stdout + p.stderr)
        self.assertEqual('', self.git('diff', '--cached', '--name-only'))

    def test_pending_commit_secret_blocked(self):
        old = self.remote_sha()
        self.write('notes.md', 'gh' + 'p_' + 'Y' * 36)
        self.git('add', '.')
        self.git('commit', '-m', 'synthetic unsafe commit')
        self.run_backup(ok=False)
        self.assertEqual(old, self.remote_sha())

    def test_archive_secret_blocked(self):
        with zipfile.ZipFile(self.repo / 'bundle.zip', 'w') as archive:
            archive.writestr('secrets.yaml', 'synthetic')
        self.run_backup(ok=False)

    def test_safe_archive(self):
        with zipfile.ZipFile(self.repo / 'bundle.zip', 'w') as archive:
            archive.writestr('document.md', 'synthetic research')
        self.run_backup()

    def test_credential_and_cache_paths_blocked(self):
        self.write('.env', 'synthetic')
        self.run_backup(ok=False)
        (self.repo / '.env').unlink()
        self.write('.playwright-mcp/page.yml', 'synthetic')
        self.run_backup(ok=False)

    def test_staged_work_preserved(self):
        self.write('partial.md', 'one')
        self.git('add', 'partial.md')
        self.write('partial.md', 'two')
        tree = self.git('write-tree')
        self.run_backup(ok=False)
        self.assertEqual(tree, self.git('write-tree'))
        self.assertEqual((self.repo / 'partial.md').read_text(), 'two')

    def test_branch_pin_and_detached_head(self):
        self.run_backup(ok=False, env=dict(self.env, BACKUP_BRANCH='other'))
        self.git('checkout', '--detach')
        self.run_backup(ok=False)

    def test_remote_divergence_no_force(self):
        other = self.base / 'other'
        self.cmd('git', 'clone', str(self.remote), str(other))
        (other / 'remote-only').write_text('synthetic')
        self.cmd('git', '-C', str(other), 'add', '.')
        self.cmd('git', '-C', str(other), 'commit', '-m', 'remote advance')
        self.cmd('git', '-C', str(other), 'push')
        self.write('local-only', 'synthetic')
        old = self.git('rev-parse', 'HEAD')
        self.run_backup(ok=False)
        self.assertEqual(old, self.git('rev-parse', 'HEAD'))
        self.assertEqual('', self.git('diff', '--cached', '--name-only'))

    def test_lock(self):
        with open(self.repo / '.git/workspace-backup.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.run_backup(ok=False)

    def test_size_guard(self):
        original = backup.MAX_BYTES
        try:
            backup.MAX_BYTES = 8
            self.assertIn('oversized_blob', backup.inspect_content('file.pdf', b'123456789'))
        finally:
            backup.MAX_BYTES = original

    def test_binary_signatures_without_alphabet_false_positive(self):
        # Binary tables can contain digit:alphabet runs, not actual bot tokens.
        table = b'\0' + b'123456789:' + b'A' * 40 + b'\x81'
        self.assertNotIn('telegram_token', backup.inspect_content('sample.pdf', table))
        token = b'123456789:' + b'A' * 35
        self.assertIn('telegram_token', backup.inspect_content('sample.bin', b'\0' + token))

    def test_deleted_and_spaced_paths(self):
        self.write('old file', 'synthetic')
        self.run_backup()
        (self.repo / 'old file').unlink()
        self.write('new file', 'synthetic')
        self.run_backup()
        self.assertNotIn('old file', self.git('ls-files'))
        self.assertIn('new file', self.git('ls-files'))

    def test_missing_repo_no_default(self):
        env = dict(self.env)
        del env['REPO_DIR']
        self.run_backup(ok=False, env=env)

    def test_real_cron_runner_isolated(self):
        runtime = self.base / 'runtime'
        shutil.copytree(ROOT / 'shared/ops', runtime / 'shared/ops')
        shutil.copytree(ROOT / 'cron/ops', runtime / 'cron/ops')
        config = self.base / 'cron.yaml'
        config.write_text('jobs:\n  - name: backup-test\n    kind: shell\n'
                          '    command: bash "$KA_HOME/cron/ops/maintenance/workspace-backup.sh"\n')
        env = dict(self.env, KA_HOME=str(runtime), KA_CRON_CONFIG=str(config),
                   KA_CRON_LOG_DIR=str(self.base / 'logs'), KA_CRON_LOCK_DIR=str(self.base / 'locks'),
                   NVM_DIR=str(self.base / 'no-nvm'))
        self.write('real-runner.md', 'synthetic')
        runner = runtime / 'cron/ops/cron-run.sh'
        self.cmd('bash', str(runner), 'backup-test', env=env)
        log = (self.base / 'logs/backup-test.log').read_text()
        self.assertIn('exit=0', log)
        self.assertIn('"event": "verified"', log)
        head = self.git('rev-parse', 'HEAD')
        self.cmd('bash', str(runner), 'backup-test', env=env)
        self.assertEqual(head, self.git('rev-parse', 'HEAD'))
        self.assertEqual(head, self.remote_sha())


if __name__ == '__main__':
    unittest.main()
