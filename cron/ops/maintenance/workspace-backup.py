#!/usr/bin/env python3
"""Outgoing-only backup: preflight, commit, always retry push, verify remote SHA.

No pull/reset/force/remote edits. Git output is captured, never logged (URLs may
contain credentials). A private --report holds filenames/rule names, not secrets.
"""
import argparse
import datetime as dt
import fcntl
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import zipfile

MAX_BYTES = 95 * 1024 * 1024
RULES = {
    'private_key': rb'-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----',
    'github_token': rb'\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b',
    'google_oauth': rb'\b(?:ya29\.[A-Za-z0-9_-]{25,}|1//[A-Za-z0-9_-]{40,})',
    'telegram_token': rb'\b\d{8,12}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])',
    'credential_url': rb'https?://[^\s/<>"\x27]+:[^\s/<>"\x27]+@',
    'jwt': rb'\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{15,}\b',
    'secret_assignment': rb'(?<![A-Za-z0-9_])(?:access_token|refresh_token|api_key|client_secret|password)["\x27]?\s*[:=]\s*["\x27][^"\x27\s]{16,}["\x27]',
}
RULES = {name: re.compile(pattern, re.I) for name, pattern in RULES.items()}
TRIGGERS = {
    'private_key': (b'private key-----',),
    'github_token': (b'ghp_', b'gho_', b'ghu_', b'ghs_', b'ghr_', b'github_pat_'),
    'google_oauth': (b'ya29.', b'1//'),
    'telegram_token': (b':',),
    'credential_url': (b'http://', b'https://'),
    'jwt': (b'eyj',),
    'secret_assignment': (b'access_token', b'refresh_token', b'api_key', b'client_secret', b'password'),
}
SENSITIVE_NAME = re.compile(r'^(?:\.env(?:\..+)?|secrets?(?:\..+)?|credentials?(?:\..+)?|auth\.json|id_rsa|id_ed25519)$', re.I)
CACHE_DIRS = {'node_modules', '.venv', '__pycache__', '.cache', '.playwright-mcp'}


class Failure(Exception):
    pass


def emit(**fields):
    print(json.dumps(fields, ensure_ascii=True), flush=True)


def inspect_content(name, data, depth=0):
    issues = []
    parts = Path(name).parts
    if any(p in CACHE_DIRS for p in parts):
        issues.append('cache_path')
    if any(SENSITIVE_NAME.fullmatch(p) for p in parts):
        issues.append('credential_path')
    if len(data) > MAX_BYTES:
        issues.append('oversized_blob')
    lower = data.lower()
    issues.extend(k for k, pattern in RULES.items()
                  if any(trigger in lower for trigger in TRIGGERS[k]) and pattern.search(data))
    # ZIP/Office files must not conceal a credential or a cache directory.
    if data.startswith(b'PK\x03\x04'):
        if depth >= 2:
            issues.append('nested_archive_requires_review')
        else:
            try:
                with zipfile.ZipFile(io.BytesIO(data)) as archive:
                    entries = archive.infolist()
                    if len(entries) > 10000 or sum(x.file_size for x in entries) > 512 * 1024 * 1024:
                        issues.append('archive_budget_exceeded')
                    else:
                        for entry in entries:
                            if entry.is_dir():
                                continue
                            if entry.flag_bits & 1 or entry.file_size > MAX_BYTES:
                                issues.append('archive_member_requires_review')
                                continue
                            if inspect_content(entry.filename, archive.read(entry), depth + 1):
                                issues.append('unsafe_archive_member')
            except (zipfile.BadZipFile, RuntimeError, NotImplementedError):
                issues.append('unreadable_archive')
    return issues


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='no staging, commit or push')
    parser.add_argument('--report', help='private candidate manifest outside the workspace')
    args = parser.parse_args()
    repo_var = os.environ.get('REPO_DIR')
    if not repo_var:
        raise Failure('REPO_DIR_required')
    repo = Path(repo_var).expanduser().resolve(strict=True)
    remote = os.environ.get('BACKUP_REMOTE', 'origin')
    if not re.fullmatch(r'[A-Za-z0-9_.-]+', remote) or remote.startswith('-'):
        raise Failure('invalid_remote_name')
    env = dict(os.environ, GIT_TERMINAL_PROMPT='0', GIT_LITERAL_PATHSPECS='1')
    for key in ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'):
        env.pop(key, None)

    def git(*cmd, allowed=(0,)):
        p = subprocess.run(['git', '-C', str(repo), *cmd], env=env,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=300)
        if p.returncode not in allowed:
            raise Failure('git_' + cmd[0] + '_failed_exit_' + str(p.returncode))
        return p.stdout

    if Path(os.fsdecode(git('rev-parse', '--show-toplevel')).strip()).resolve() != repo:
        raise Failure('REPO_DIR_must_be_repository_root')
    branch = os.fsdecode(git('symbolic-ref', '--quiet', '--short', 'HEAD')).strip()
    if branch != os.environ.get('BACKUP_BRANCH', branch):
        raise Failure('unexpected_branch')
    git('check-ref-format', 'refs/heads/' + branch)
    common = Path(os.fsdecode(git('rev-parse', '--git-common-dir')).strip())
    if not common.is_absolute():
        common = repo / common
    with open(common / 'workspace-backup.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Failure('backup_already_running')
        for marker in ('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'):
            p = Path(os.fsdecode(git('rev-parse', '--git-path', marker)).strip())
            if not p.is_absolute():
                p = repo / p
            if p.exists():
                raise Failure('git_operation_in_progress')
        if git('ls-files', '-u', '-z'):
            raise Failure('unmerged_index')
        if git('diff', '--cached', '--name-only', '-z'):
            raise Failure('preexisting_staged_changes_preserved')

        def remote_head():
            rows = git('ls-remote', '--exit-code', remote, 'refs/heads/' + branch).splitlines()
            if len(rows) != 1:
                raise Failure('remote_branch_not_unique')
            return rows[0].split()[0].decode('ascii')

        before = git('rev-parse', 'HEAD').decode().strip()
        upstream = remote_head()
        git('merge-base', '--is-ancestor', upstream, before)
        pending = git('rev-list', upstream + '..HEAD').decode().splitlines()
        findings = []
        # Scan every unpublished commit, including commits left by failed pushes.
        for sha in pending:
            data = git('show', '-s', '--format=%B', sha)
            findings.extend({'path': '(commit message)', 'rule': r}
                            for r in inspect_content('commit-message', data))
            entries = git('diff-tree', '--root', '-r', '-m', '--no-commit-id', '--no-renames',
                          '--name-only', '--diff-filter=ACMRT', '-z', sha).split(b'\0')
            for entry in filter(None, entries):
                name = os.fsdecode(entry)
                data = git('show', sha + ':' + name)
                findings.extend({'path': name, 'rule': r} for r in inspect_content(name, data))
        names = set(filter(None, (git('diff', '--name-only', '--no-renames', '-z', 'HEAD') +
                                  git('ls-files', '--others', '--exclude-standard', '-z')).split(b'\0')))
        manifest = []
        for raw in sorted(names):
            name = os.fsdecode(raw)
            file = repo / name
            if file.is_symlink():
                raise Failure('changed_symlink_requires_review')
            data = file.read_bytes() if file.exists() else b''
            findings.extend({'path': name, 'rule': r} for r in inspect_content(name, data))
            manifest.append({'path': name, 'bytes': len(data), 'deleted': not file.exists()})
        summary = dict(candidates=len(manifest), bytes=sum(x['bytes'] for x in manifest),
                       pending_commits=len(pending), findings=len(findings), branch=branch,
                       head=before, remote_head=upstream)
        if args.report:
            report = Path(args.report).expanduser().resolve()
            if report == repo or repo in report.parents:
                raise Failure('report_must_be_outside_workspace')
            fd = os.open(report, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, 'w') as f:
                json.dump(dict(summary, files=manifest, issues=findings), f, ensure_ascii=True, indent=2)
        emit(event='preflight', **summary)
        if findings:
            raise Failure('safety_findings_review_private_manifest')
        if args.check:
            return
        if manifest:
            git('add', '-A', '--', '.')
            # Inspect actual staged blobs, not only mutable working files.
            staged = git('diff', '--cached', '--name-only', '--no-renames',
                         '--diff-filter=ACMRT', '-z').split(b'\0')
            for raw in filter(None, staged):
                name = os.fsdecode(raw)
                if inspect_content(name, git('show', ':' + name)):
                    raise Failure('staged_content_changed_safety_check_failed_index_preserved')
            if git('diff', '--cached', '--name-only', '-z'):
                git('commit', '-m', 'chore: workspace backup ' + dt.datetime.now().astimezone().isoformat(timespec='seconds'))
        head = git('rev-parse', 'HEAD').decode().strip()
        emit(event='commit', created=head != before, head=head)
        # Outside the dirty-tree condition: a clean tree may have unpushed commits.
        git('push', '--porcelain', remote, 'HEAD:refs/heads/' + branch)
        actual = remote_head()
        if actual != head:
            raise Failure('remote_head_verification_failed')
        emit(event='verified', head=head, remote_head=actual,
             time=dt.datetime.now().astimezone().isoformat(timespec='seconds'))


if __name__ == '__main__':
    try:
        main()
    except (Failure, OSError, subprocess.TimeoutExpired) as error:
        reason = str(error) if isinstance(error, Failure) else type(error).__name__
        print(json.dumps({'event': 'failed', 'reason': reason}), file=sys.stderr)
        sys.exit(1)
