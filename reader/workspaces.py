"""Direct tracker workspace links configured by the desktop user."""

from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

try:
    from .contracts import ReaderError
except ImportError:
    from contracts import ReaderError


def local_issue_key(value: Any) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"(?:[A-Z]{2,5}\.\d+|LC-\d+)", value))


def _path_key(path: str) -> str:
    return os.path.normcase(os.path.normpath(path))


@dataclass
class WorkspaceScope:
    current: str
    paths: tuple[str, ...]
    incoming_only: frozenset[str] = frozenset()

    @property
    def linked(self) -> bool:
        return len(self.paths) > 1

    @property
    def predicate(self) -> str:
        if not self.linked:
            return "workspace = ?"
        # The host can store either slash style on Windows.
        column = "replace(workspace, '/', char(92)) COLLATE NOCASE" if os.name == "nt" else "workspace"
        return f"{column} IN ({','.join('?' for _ in self.paths)})"

    def local(self, path: str) -> bool:
        return _path_key(path) == _path_key(self.current)

    def can_start_at(self, path: str) -> bool:
        return _path_key(path) not in self.incoming_only

    def outbound_scope(self) -> WorkspaceScope:
        if not self.incoming_only:
            return self
        paths = tuple(path for path in self.paths if self.can_start_at(path))
        return WorkspaceScope(self.current, paths if len(paths) > 1 else (self.current,))

    def label(self, path: str) -> str:
        name = Path(path).name or "workspace"
        if sum(Path(other).name.casefold() == name.casefold() for other in self.paths) > 1:
            suffix = hashlib.sha256(_path_key(path).encode()).hexdigest()[:8]
            return f"{name} ({suffix})"
        return name

    def describe(self, row: Any) -> dict[str, Any]:
        if not self.linked:
            return {}
        linked = not self.local(row["workspace"])
        return {
            "sourceWorkspace": self.label(row["workspace"]),
            "linked": linked,
            "linkReadOnly": linked,
            **({"writeGuidance": "Please ask Tracker Scribe to make changes in the owning workspace."} if linked else {}),
            "keyScope": "organization" if row["issue_key"] and not local_issue_key(row["issue_key"]) else "local",
            **({"localKey": row["local_key"]} if "local_key" in row.keys() and row["local_key"] else {}),
        }

    def foreign_local_error(self, path: str) -> ReaderError:
        name = self.label(path)
        return ReaderError("TRACKER_OTHER_WORKSPACE",
                           f"This row lives in another workspace ({name}). Its local key works there. "
                           "Please ask Tracker Scribe to make any changes.",
                           {"sourceWorkspace": name, "keyScope": "local", "linkReadOnly": True})


def tracker_scope(current: str, *, incoming: bool = False) -> WorkspaceScope:
    config = Path.home() / ".nimbalyst" / "tracker-workspaces.json"
    try:
        with config.open("rb") as source:
            contents = source.read(65537)
        if len(contents) > 65536:
            raise ValueError
        settings = json.loads(contents)
        if not isinstance(settings, dict) or set(settings) != {"workspaces"} or not isinstance(settings["workspaces"], dict):
            raise ValueError
        paths = {_path_key(current): current}
        outgoing = set(paths)
        for owner, entry in settings["workspaces"].items():
            if not Path(owner).is_absolute() or not isinstance(entry, dict) or set(entry) != {"linkedTrackerWorkspaces"}:
                raise ValueError
            links = entry["linkedTrackerWorkspaces"]
            if not isinstance(links, list):
                raise ValueError
            for link in links:
                if isinstance(link, dict):
                    if set(link) - {"path", "readOnly"} or not isinstance(link.get("readOnly", False), bool):
                        raise ValueError
                    link = link.get("path")
                if not isinstance(link, str) or not Path(link).is_absolute():
                    raise ValueError
                if _path_key(owner) == _path_key(current):
                    key = _path_key(link)
                    paths.setdefault(key, os.path.normpath(link))
                    outgoing.add(key)
                if incoming and _path_key(link) == _path_key(current):
                    paths.setdefault(_path_key(owner), os.path.normpath(owner))
        if len(paths) > 1:
            return WorkspaceScope(
                current, tuple(sorted(os.path.normpath(p) for p in paths.values())),
                frozenset(paths.keys() - outgoing),
            )
    except FileNotFoundError:
        pass
    except (OSError, ValueError, TypeError, RecursionError):
        raise ReaderError("TRACKER_LINK_CONFIG_INVALID", "Check the linked tracker workspace settings in your user profile.") from None
    return WorkspaceScope(current, (current,))
