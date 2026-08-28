#!/usr/bin/env python3
"""Deny agent tool calls that delete or replace this workspace.

Used as a Cursor beforeShellExecution / preToolUse hook. Fail closed: any
unreadable payload that still looks like a wipe is denied. Stdlib only.
"""
from __future__ import annotations

import json
import os
import re
import sys
from typing import Any

PROTECTED_TOP_LEVEL = (
    'apps',
    'libs',
    'packages',
    'src',
    'tools',
    'docs',
    'infra',
    '.cursor',
    '.github',
)
ROOT_SENTINELS = (
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'package-lock.json',
    'yarn.lock',
    'Cargo.toml',
    'go.mod',
    'pyproject.toml',
    'nx.json',
    'tsconfig.base.json',
)
WRAPPERS = {
    'sudo',
    'nohup',
    'command',
    'exec',
    'builtin',
    'eval',
    'nice',
    'then',
    'do',
    'time',
    'env',
}
PWD_ALIASES = {'$', '$PWD', '${PWD}', '$(pwd)', '`pwd`', '.'}

RM_RECURSIVE_RE = re.compile(
    r'(?:^|[;&|\n]|\b(?:sudo|eval|command|exec)\s+)'
    r'rm\s+(?:-[^\s]*[rR][^\s]*\s+|-[^\s]*\s+)*--recursive'
    r'|(?:^|[;&|\n]|\bsudo\s+|\beval\s+|\bcommand\s+|\bexec\s+)'
    r'rm\s+-[^\n;&|]*[rR]',
)
RMTREE_RE = re.compile(r'\b(?:rmtree|shutil\.rmtree|fs\.rm(?:Sync)?)\b', re.I)
GIT_CLONE_RE = re.compile(
    r'\b(?:git\s+clone|gh\s+repo\s+clone)\b',
    re.I,
)
FIND_DELETE_RE = re.compile(r'\bfind\b.*\s-(?:delete|exec)\b', re.I)


def _norm(path: str) -> str:
    expanded = os.path.expanduser(path.strip().strip('"').strip("'"))
    return os.path.abspath(os.path.normpath(expanded))


def _workspace_from_payload(payload: dict[str, Any]) -> str:
    roots = payload.get('workspace_roots')
    if isinstance(roots, list):
        for root in roots:
            if isinstance(root, str) and root.strip():
                return _norm(root)
    cwd = payload.get('cwd')
    if isinstance(cwd, str) and cwd.strip():
        return _norm(cwd)
    return _norm(os.getcwd())


def _deny(reason: str) -> dict[str, str]:
    return {
        'permission': 'deny',
        'user_message': reason,
        'agent_message': (
            reason
            + ' Do not delete, move, re-clone, or replace this workspace. '
            'If a path looks wrong, stop and report — never rm -rf the tree.'
        ),
    }


def _allow() -> dict[str, str]:
    return {'permission': 'allow'}


def _is_git_path(target: str, workspace: str) -> bool:
    git_dir = os.path.join(workspace, '.git')
    return target == git_dir or target.startswith(git_dir + os.sep)


def _is_workspace_root(target: str, workspace: str) -> bool:
    return target == workspace


def _is_protected_top_level(target: str, workspace: str) -> bool:
    for name in PROTECTED_TOP_LEVEL:
        protected = os.path.join(workspace, name)
        if target == protected:
            return True
    return False


def _is_root_sentinel(target: str, workspace: str) -> bool:
    for name in ROOT_SENTINELS:
        if target == os.path.join(workspace, name):
            return True
    return False


def _workspace_basename_from_parent(cwd: str, workspace: str) -> bool:
    return _norm(cwd) == os.path.dirname(workspace)


def _target_is_workspace_or_contents(
    raw: str,
    cwd: str,
    workspace: str,
) -> bool:
    token = raw.strip().rstrip('\\')
    if not token or token.startswith('-'):
        return False

    if token in ('*', './*', './**', '**', './**/*'):
        return _norm(cwd) == workspace or _workspace_basename_from_parent(
            cwd, workspace
        )

    if token.rstrip('/*') in PWD_ALIASES or token in PWD_ALIASES:
        return _norm(cwd) == workspace

    # Trailing glob on the workspace itself: /path/nx-test/*
    stripped = token.rstrip('/')
    if stripped.endswith('/*') or stripped.endswith('/**'):
        stripped = stripped[:-2].rstrip('/')
        try:
            return _norm(stripped) == workspace
        except Exception:
            return False

    try:
        if token.startswith(('/', '~')):
            resolved = _norm(token)
        else:
            resolved = _norm(os.path.join(cwd, token))
    except Exception:
        return False

    if _is_workspace_root(resolved, workspace):
        return True
    if _is_git_path(resolved, workspace):
        return True
    if _is_protected_top_level(resolved, workspace):
        return True
    if _is_root_sentinel(resolved, workspace):
        return True
    if (
        _workspace_basename_from_parent(cwd, workspace)
        and token.rstrip('/') == os.path.basename(workspace)
    ):
        return True
    return False


def _split_statements(command: str) -> list[str]:
    statements: list[str] = []
    buf: list[str] = []
    quote = ''
    i = 0
    while i < len(command):
        c = command[i]
        nxt = command[i + 1] if i + 1 < len(command) else ''
        if quote:
            buf.append(c)
            if c == quote:
                quote = ''
            i += 1
            continue
        if c in ('"', "'", '`'):
            quote = c
            buf.append(c)
            i += 1
            continue
        if c == '\n' or c == ';':
            statements.append(''.join(buf).strip())
            buf = []
            i += 1
            continue
        if c in '&|' and nxt == c:
            statements.append(''.join(buf).strip())
            buf = []
            i += 2
            continue
        if c == '|':
            statements.append(''.join(buf).strip())
            buf = []
            i += 1
            continue
        buf.append(c)
        i += 1
    statements.append(''.join(buf).strip())
    return [s for s in statements if s]


def _tokenize(statement: str) -> list[str]:
    tokens: list[str] = []
    buf: list[str] = []
    quote = ''
    for c in statement:
        if quote:
            if c == quote:
                quote = ''
            else:
                buf.append(c)
            continue
        if c in ('"', "'"):
            quote = c
            continue
        if c.isspace():
            if buf:
                tokens.append(''.join(buf))
                buf = []
            continue
        buf.append(c)
    if buf:
        tokens.append(''.join(buf))
    return [
        t
        for t in tokens
        if t
        and not t.startswith('>')
        and not re.match(r'\d?>', t)
        and t != '2>/dev/null'
    ]


def _unwrap(tokens: list[str]) -> list[str]:
    out = list(tokens)
    while out:
        head = out[0]
        if re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', head):
            out = out[1:]
            continue
        if head in WRAPPERS:
            out = out[1:]
            continue
        break
    return out


def _is_recursive_rm(tokens: list[str]) -> bool:
    if not tokens:
        return False
    cmd = os.path.basename(tokens[0])
    if cmd not in {'rm', 'rm.exe'}:
        return False
    flags: list[str] = []
    for t in tokens[1:]:
        if t == '--':
            break
        if t.startswith('-'):
            flags.append(t)
    for flag in flags:
        if flag in {'--recursive', '--recursive=always'}:
            return True
        if flag.startswith('--'):
            continue
        if 'r' in flag.lower():
            return True
    return False


def _rm_targets(tokens: list[str]) -> list[str]:
    targets: list[str] = []
    after_ddash = False
    for t in tokens[1:]:
        if not after_ddash and t == '--':
            after_ddash = True
            continue
        if not after_ddash and t.startswith('-'):
            continue
        targets.append(t)
    return targets


def _clone_dest(tokens: list[str], cwd: str) -> str | None:
    if not tokens:
        return None
    cmd = os.path.basename(tokens[0])
    rest = tokens[1:]
    if cmd == 'git' and rest[:1] == ['clone']:
        rest = rest[1:]
    elif cmd == 'gh' and rest[:2] == ['repo', 'clone']:
        rest = rest[2:]
    else:
        return None
    positionals: list[str] = []
    i = 0
    while i < len(rest):
        t = rest[i]
        if t == '--':
            positionals.extend(rest[i + 1 :])
            break
        if t.startswith('-'):
            if t in {
                '-b',
                '-o',
                '--branch',
                '--origin',
                '--separate-git-dir',
                '--reference',
                '--filter',
                '--depth',
                '--jobs',
                '-j',
                '-c',
                '--config',
                '--recurse-submodules',
            } and i + 1 < len(rest) and not rest[i + 1].startswith('-'):
                i += 2
                continue
            i += 1
            continue
        positionals.append(t)
        i += 1
    if len(positionals) >= 2:
        return _norm(os.path.join(cwd, positionals[1])) if not positionals[
            1
        ].startswith(('/', '~')) else _norm(positionals[1])
    if len(positionals) == 1:
        # git clone <url>  → subdirectory named after the repo, not this workspace
        return None
    return _norm(cwd)


def _command_mentions_workspace(command: str, cwd: str, workspace: str) -> bool:
    if workspace.rstrip('/') in command:
        return True
    base = os.path.basename(workspace)
    if _workspace_basename_from_parent(cwd, workspace) and re.search(
        r'(^|[\s/"\'])' + re.escape(base) + r'(?:[\s/"\']|$)',
        command,
    ):
        return True
    return False


def evaluate_command(command: str, cwd: str, workspace: str) -> dict[str, str]:
    cwd_n = _norm(cwd) if cwd else workspace
    workspace_n = _norm(workspace)
    raw = command or ''

    current_cwd = cwd_n
    for statement in _split_statements(raw):
        tokens = _unwrap(_tokenize(statement))
        if not tokens:
            continue
        if tokens[0] == 'cd' and len(tokens) > 1:
            dest = tokens[1]
            current_cwd = (
                _norm(dest)
                if dest.startswith(('/', '~'))
                else _norm(os.path.join(current_cwd, dest))
            )
            continue
        if _is_recursive_rm(tokens):
            targets = _rm_targets(tokens)
            if not targets:
                if _norm(current_cwd) == workspace_n:
                    return _deny(
                        'Blocked recursive rm with no path in the workspace root.'
                    )
            for target in targets:
                if _target_is_workspace_or_contents(
                    target, current_cwd, workspace_n
                ):
                    return _deny(
                        f'Blocked recursive delete of the workspace: {target}'
                    )
        if os.path.basename(tokens[0]) in {'rm', 'rm.exe'} and not _is_recursive_rm(
            tokens
        ):
            for target in _rm_targets(tokens):
                resolved = (
                    _norm(target)
                    if target.startswith(('/', '~'))
                    else _norm(os.path.join(current_cwd, target))
                )
                if _is_git_path(resolved, workspace_n) or _is_workspace_root(
                    resolved, workspace_n
                ):
                    return _deny(f'Blocked delete of {target}')
                if _is_root_sentinel(resolved, workspace_n):
                    return _deny(
                        f'Blocked delete of workspace sentinel file {target}'
                    )
        dest = _clone_dest(tokens, current_cwd)
        if dest is not None and (
            dest == workspace_n or _is_git_path(dest, workspace_n)
        ):
            return _deny(
                'Blocked git/gh clone into this workspace (would replace the repo).'
            )
        if tokens[0] in {'mv', 'rsync'} or os.path.basename(tokens[0]) in {
            'mv',
            'rsync',
        }:
            for t in tokens[1:]:
                if t.startswith('-'):
                    continue
                if _target_is_workspace_or_contents(t, current_cwd, workspace_n):
                    if tokens[0].endswith('rsync') or os.path.basename(
                        tokens[0]
                    ) == 'rsync':
                        if '--delete' in tokens or any(
                            x.startswith('--delete') for x in tokens
                        ):
                            return _deny(
                                'Blocked rsync --delete targeting the workspace.'
                            )
                    else:
                        resolved = (
                            _norm(t)
                            if t.startswith(('/', '~'))
                            else _norm(os.path.join(current_cwd, t))
                        )
                        if _is_workspace_root(resolved, workspace_n):
                            return _deny(
                                'Blocked moving/renaming the workspace root.'
                            )

    if RM_RECURSIVE_RE.search(raw) and _command_mentions_workspace(
        raw, cwd_n, workspace_n
    ):
        return _deny(
            'Blocked recursive rm that names this workspace (string-level guard).'
        )
    if RMTREE_RE.search(raw) and _command_mentions_workspace(
        raw, cwd_n, workspace_n
    ):
        return _deny('Blocked rmtree/fs.rm of this workspace.')
    if FIND_DELETE_RE.search(raw) and (
        _command_mentions_workspace(raw, cwd_n, workspace_n)
        or (_norm(cwd_n) == workspace_n and re.search(r'\bfind\s+\.', raw))
    ):
        return _deny('Blocked find -delete against this workspace.')
    if GIT_CLONE_RE.search(raw):
        if re.search(r'\s\.(?:\s|$)', raw) and _norm(cwd_n) == workspace_n:
            return _deny('Blocked git clone into the current workspace directory.')
        if workspace_n.rstrip('/') in raw:
            return _deny('Blocked git clone targeting this workspace path.')
        if _workspace_basename_from_parent(cwd_n, workspace_n) and re.search(
            r'(^|[\s])' + re.escape(os.path.basename(workspace_n)) + r'(?:\s|$)',
            raw,
        ):
            return _deny(
                'Blocked git clone that would replace this workspace folder.'
            )
    return _allow()


def evaluate_delete_path(path: str, cwd: str, workspace: str) -> dict[str, str]:
    if not path:
        return _allow()
    cwd_n = _norm(cwd) if cwd else workspace
    workspace_n = _norm(workspace)
    if _target_is_workspace_or_contents(path, cwd_n, workspace_n) or _is_git_path(
        _norm(path) if path.startswith(('/', '~')) else _norm(os.path.join(cwd_n, path)),
        workspace_n,
    ):
        return _deny(f'Blocked Delete of protected path: {path}')
    return _allow()


def evaluate_payload(payload: dict[str, Any]) -> dict[str, str]:
    workspace = _workspace_from_payload(payload)
    cwd = payload.get('cwd') if isinstance(payload.get('cwd'), str) else workspace
    tool_name = str(payload.get('tool_name') or '')
    tool_input = payload.get('tool_input')
    if isinstance(tool_input, str):
        try:
            tool_input = json.loads(tool_input)
        except json.JSONDecodeError:
            tool_input = {}
    if not isinstance(tool_input, dict):
        tool_input = {}

    if tool_name.lower() == 'delete':
        path = str(
            tool_input.get('path')
            or tool_input.get('target_file')
            or payload.get('path')
            or ''
        )
        return evaluate_delete_path(path, str(cwd), workspace)

    command = payload.get('command')
    if not command and tool_name.lower() == 'shell':
        command = tool_input.get('command')
        wd = tool_input.get('working_directory') or tool_input.get('cwd')
        if isinstance(wd, str) and wd.strip():
            cwd = wd
    if isinstance(command, str) and command.strip():
        return evaluate_command(command, str(cwd), workspace)
    return _allow()


def _emit(result: dict[str, str]) -> None:
    sys.stdout.write(json.dumps(result) + '\n')
    sys.stdout.flush()


def main() -> int:
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        if RM_RECURSIVE_RE.search(raw) or RMTREE_RE.search(raw) or GIT_CLONE_RE.search(
            raw
        ):
            _emit(_deny('Blocked unreadable hook payload that looked destructive.'))
            return 0
        _emit(_allow())
        return 0
    if not isinstance(payload, dict):
        payload = {}
    try:
        result = evaluate_payload(payload)
    except Exception as exc:
        result = _deny(f'Workspace-protect hook error; denying to be safe: {exc}')
    _emit(result)
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as exc:
        try:
            _emit(_deny(f'Workspace-protect hook crash; denying to be safe: {exc}'))
        except Exception:
            sys.stdout.write('{"permission":"deny","agent_message":"hook crash"}\n')
            sys.stdout.flush()
        raise SystemExit(0)
