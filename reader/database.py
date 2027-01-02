"""Strict, workspace-scoped, read-only access to native tracker comments."""

from __future__ import annotations

import base64
import binascii
import copy
import hashlib
import json
import os
import re
import sqlite3
import time
from contextlib import contextmanager, nullcontext
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator, Mapping

try:
    from .contracts import (
        DEFAULT_LIMIT,
        DEFAULT_CUSTOM_FIELDS_DEPTH,
        DEFAULT_REPORT_LOOKAHEAD_DAYS,
        DEFAULT_TIMELINE_ITEMS,
        MAX_COMMENT_CHARS,
        MAX_CUSTOM_FIELDS_DEPTH,
        MAX_LIMIT,
        MAX_REPORT_LOOKAHEAD_DAYS,
        MAX_RESULT_BYTES,
        MAX_TIMELINE_ITEMS,
        MAX_MILESTONE_REPORT_ITEMS,
        MAX_TIMELINE_RESULT_BYTES,
        MAX_TIMELINE_SELECTOR_SOURCE_ITEMS,
        MAX_TIMELINE_SELECTOR_SOURCE_RELATIONSHIPS,
        MAX_TIMELINE_SELECTOR_TAG_CHARS,
        MAX_TIMELINE_SELECTOR_TAGS,
        MAX_TRACKER_BODY_CHARS,
        REQUIRED_COLUMNS,
        SCHEMA_ADAPTER,
        ReaderError,
    )
    from .query import PredicateCompiler, decode_cursor, encode_cursor, expand_saved_query, predicate_matches, resolve_dispatch_fail_on_policy, resolve_dispatch_scope_policy, sort_sql, validate_sort
    from .registry import bundled_diagnostics, effective_registry
    from .rollup_audit import NO_RELEASE_EXCEPTION, TBD_RELEASE, WORK_TYPES, audit_rollups, releases_above
    from .traverse import archived_explicitly_allowed, edge_matches, neighbor, validate_stage
    from .workspaces import WorkspaceScope, local_issue_key, tracker_scope
except ImportError:  # pragma: no cover - used when server.py runs as a script
    from contracts import (  # type: ignore[no-redef]
        DEFAULT_LIMIT,
        DEFAULT_CUSTOM_FIELDS_DEPTH,
        DEFAULT_REPORT_LOOKAHEAD_DAYS,
        DEFAULT_TIMELINE_ITEMS,
        MAX_COMMENT_CHARS,
        MAX_CUSTOM_FIELDS_DEPTH,
        MAX_LIMIT,
        MAX_REPORT_LOOKAHEAD_DAYS,
        MAX_RESULT_BYTES,
        MAX_TIMELINE_ITEMS,
        MAX_MILESTONE_REPORT_ITEMS,
        MAX_TIMELINE_RESULT_BYTES,
        MAX_TIMELINE_SELECTOR_SOURCE_ITEMS,
        MAX_TIMELINE_SELECTOR_SOURCE_RELATIONSHIPS,
        MAX_TIMELINE_SELECTOR_TAG_CHARS,
        MAX_TIMELINE_SELECTOR_TAGS,
        MAX_TRACKER_BODY_CHARS,
        REQUIRED_COLUMNS,
        SCHEMA_ADAPTER,
        ReaderError,
    )
    from query import PredicateCompiler, decode_cursor, encode_cursor, expand_saved_query, predicate_matches, resolve_dispatch_fail_on_policy, resolve_dispatch_scope_policy, sort_sql, validate_sort  # type: ignore[no-redef]
    from registry import bundled_diagnostics, effective_registry  # type: ignore[no-redef]
    from rollup_audit import NO_RELEASE_EXCEPTION, TBD_RELEASE, WORK_TYPES, audit_rollups, releases_above  # type: ignore[no-redef]
    from traverse import archived_explicitly_allowed, edge_matches, neighbor, validate_stage  # type: ignore[no-redef]
    from workspaces import WorkspaceScope, local_issue_key, tracker_scope


class AmbiguousRelationship(dict):
    def __init__(self, issue_key: str, candidate_ids: list[str]):
        super().__init__(issueKey=issue_key)
        self.candidate_ids = candidate_ids


class NativeTrackerReader:
    """Open a fresh read-only SQLite connection for each bounded operation."""

    def __init__(self, database_path: Path | None = None) -> None:
        self._database_path = database_path
        self._custom_fields_max_depth = DEFAULT_CUSTOM_FIELDS_DEPTH
        self._registry, self._registry_override_active, self._registry_override_error, self._registry_hash = effective_registry(Path.cwd())
        self._bundle_diagnostics = bundled_diagnostics()

    def _load_registry(self, workspace_path: str, read_connection: sqlite3.Connection | None = None) -> None:
        (
            self._registry,
            self._registry_override_active,
            self._registry_override_error,
            self._registry_hash,
        ) = effective_registry(workspace_path)
        with (nullcontext(read_connection) if read_connection is not None else self._connect()) as connection:
            self._status_categories = self._read_status_categories(connection, workspace_path)

    @staticmethod
    def _read_status_categories(connection: sqlite3.Connection, workspace: str) -> dict[tuple[str, str], str]:
        if not connection.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tracker_type_defs'").fetchone():
            return {}
        categories = {}
        for tracker_type, model in connection.execute(
            "SELECT type, model FROM tracker_type_defs WHERE workspace = ? AND deleted_at IS NULL", (workspace,)
        ):
            try:
                definition = json.loads(model)
            except (TypeError, ValueError):
                continue
            for field in definition.get("fields") or [] if isinstance(definition, dict) else []:
                if not isinstance(field, dict) or field.get("name") != "status":
                    continue
                for option in field.get("options") or []:
                    if not isinstance(option, dict):
                        continue
                    value, category = option.get("value"), option.get("category")
                    if isinstance(value, str) and isinstance(category, str) and category.strip():
                        categories[tracker_type, value.strip().lower()] = category.strip().lower()
        return categories

    def list_comments(self, params: Mapping[str, Any]) -> dict[str, Any]:
        parsed = self._validated_params(params)
        self._load_registry(parsed["workspacePath"])
        scope = tracker_scope(parsed["workspacePath"], incoming=local_issue_key(parsed["trackerId"]))
        row, schema_fingerprint = self._find_tracker(scope, parsed["trackerId"])
        data = self._parse_data(row)
        result = {
            "tracker": {**self._tracker_summary(row, data), **scope.describe(row)},
            **self._comment_page(row["id"], data.get("comments"), parsed, scope),
            "source": self._source(schema_fingerprint),
        }
        return self._fit_result(result)

    def get_with_comments(self, params: Mapping[str, Any]) -> dict[str, Any]:
        parsed = self._validated_params(params)
        self._load_registry(parsed["workspacePath"])
        scope = tracker_scope(parsed["workspacePath"], incoming=local_issue_key(parsed["trackerId"]))
        row, schema_fingerprint = self._find_tracker(scope, parsed["trackerId"])
        data = self._parse_data(row)
        body, body_source = self._resolved_body(row, data)
        bounded_body, body_truncated = self._truncate(body, MAX_TRACKER_BODY_CHARS)

        tracker = {
            **self._tracker_summary(row, data),
            **scope.describe(row),
            "primaryType": row["type"],
            "typeTags": self._parse_type_tags(row["type_tags"]),
            "status": self._optional_string(data.get("status")),
            "priority": self._optional_string(data.get("priority")),
            "owner": self._optional_string(data.get("owner")),
            "created": self._optional_string(row["created"]),
            "updated": self._optional_string(row["updated"]),
            "body": bounded_body,
            "bodyTruncated": body_truncated,
            "bodySource": body_source,
        }
        result = {
            "tracker": tracker,
            **self._comment_page(row["id"], data.get("comments"), parsed, scope),
            "source": self._source(schema_fingerprint),
        }
        return self._fit_result(result)

    def schema_fingerprint(self) -> str:
        with self._connect() as connection:
            return self._validate_schema(connection)

    def timeline_snapshot(self, params: Mapping[str, Any]) -> dict[str, Any]:
        return self._timeline_snapshot_with_audit(params)

    def _timeline_snapshot_with_audit(self, params: Mapping[str, Any], as_of: str | None = None) -> dict[str, Any]:
        parsed = self._validated_timeline_params(params)
        self._custom_fields_max_depth = parsed["maxCustomFieldsDepth"]
        with self._connect() as connection:
            connection.execute("BEGIN")
            self._load_registry(parsed["workspacePath"], connection)
            try:
                _, findings, audit_items = self._workspace_rollup_findings(
                    parsed["workspacePath"], as_of or datetime.now(timezone.utc).date().isoformat(),
                    self._custom_fields_max_depth, connection,
                )
            except ReaderError as error:
                if error.code != "SOURCE_LIMIT_EXCEEDED":
                    raise
                findings = [self._finding("rollup-audit-unavailable", "warning", str(error))]
                audit_items = []
            parsed["inheritedTargets"] = {
                item["id"]: item["inheritedTarget"] for item in audit_items if item.get("inheritedTarget")
            }
            result = self._project_timeline_snapshot(parsed, connection)
        if parsed.get("launch") or parsed.get("selector"):
            projected_ids = {item["id"] for item in result["items"] if not item.get("boundary")}
            findings = [finding for finding in findings if not finding["itemIds"] or projected_ids.intersection(finding["itemIds"])]
        result["validation"].extend(findings)
        if "validationCounts" in result["source"]:
            validation = result["validation"]
            result["source"]["validationCounts"] = {
                "total": len(validation),
                **{severity: sum(finding["severity"] == severity for finding in validation)
                   for severity in ("error", "warning", "info")},
            }
        return self._fit_timeline_result(result)

    def _project_timeline_snapshot(self, parsed: Mapping[str, Any], connection: sqlite3.Connection) -> dict[str, Any]:
        if parsed.get("selector"):
            return self._tag_seeded_timeline_snapshot(parsed, connection)
        if parsed.get("launch"):
            return self._launch_timeline_snapshot(parsed, connection)
        link_rows: list[tuple[sqlite3.Row, dict[str, Any]]] = []
        try:
            fingerprint = self._validate_schema(connection)
            schema_discovery = self._schema_discovery(
                parsed["workspacePath"], connection
            )
            relationship_count = connection.execute(
                """SELECT COUNT(*) FROM tracker_items WHERE workspace = ?
                   AND deleted_at IS NULL AND archived = 0 AND type = 'timeline-link'""",
                (parsed["workspacePath"],),
            ).fetchone()[0]
            raw_link_rows = connection.execute(
                """
                SELECT id, issue_key, type, data, content, archived, type_tags, created, updated
                FROM tracker_items
                WHERE workspace = ?
                  AND deleted_at IS NULL
                  AND archived = 0
                  AND type = 'timeline-link'
                ORDER BY updated DESC, id ASC
                LIMIT ?
                """,
                (parsed["workspacePath"], MAX_TIMELINE_SELECTOR_SOURCE_RELATIONSHIPS),
            ).fetchall()

            link_query_truncated = relationship_count > len(raw_link_rows)
            for row in raw_link_rows:
                data = self._parse_data(row)
                link_rows.append((row, self._flatten_custom_fields(data)))

            endpoint_ids = {
                target["itemId"]
                for _, fields in link_rows
                for field in ("sourceItem", "targetItem")
                for target in self._relationship_targets(fields.get(field))
            }
            # Include every live tracker type. Archived rows may only be present as
            # evidence when a selected native relationship explicitly names them.
            endpoint_json = json.dumps(sorted(endpoint_ids))
            rows = connection.execute(
                """
                WITH endpoints AS (SELECT value FROM json_each(?))
                SELECT id, issue_key, type, data, content, archived, type_tags, created, updated
                FROM tracker_items
                WHERE workspace = ? AND deleted_at IS NULL AND type <> 'timeline-link'
                  AND (archived = 0 OR id IN endpoints OR issue_key IN endpoints)
                ORDER BY CASE WHEN id IN endpoints OR issue_key IN endpoints
                              OR type IN ('milestone', 'release', 'timeline-item') THEN 0 ELSE 1 END,
                         updated DESC, id ASC LIMIT ?
                """,
                (endpoint_json, parsed["workspacePath"], parsed["maxItems"] + 1),
            ).fetchall()
        except ReaderError:
            raise
        except sqlite3.OperationalError as error:
            message = str(error).lower()
            if "locked" in message or "busy" in message:
                raise ReaderError(
                    "DATABASE_BUSY",
                    "The Nimbalyst tracker database is busy. Retry the read shortly.",
                ) from None
            raise ReaderError(
                "DATABASE_READ_FAILED",
                "The Nimbalyst tracker database could not be read safely.",
            ) from None

        query_truncated = link_query_truncated or len(rows) > parsed["maxItems"]
        rows = rows[: parsed["maxItems"]]
        items: list[dict[str, Any]] = []
        raw_fields_by_id: dict[str, dict[str, Any]] = {}
        source_revision: str | None = None
        aliases: dict[str, list[str]] = {}
        for row in rows:
            if row["issue_key"]:
                aliases.setdefault(row["issue_key"], []).append(row["id"])
        link_rows = [(row, self._graph_fields(row, aliases)) for row, _ in link_rows]

        for _row, fields in link_rows:
            source_revision = source_revision or self._bounded_string(
                fields.get("sourceRevision"), 200
            )

        for row in rows:
            fields = self._graph_fields(row, aliases)
            source_revision = source_revision or self._bounded_string(
                fields.get("sourceRevision"), 200
            )
            item = self._timeline_item(row, fields)
            self._add_inherited_target(item, parsed["inheritedTargets"])
            if not parsed["includeUnscheduled"] and not self._is_scheduled(item):
                continue
            if not self._in_timeline_range(item, parsed.get("fromMs"), parsed.get("toMs")):
                continue
            items.append(item)
            raw_fields_by_id[item["id"]] = fields

        edges, relationship_findings = self._normalized_relationships(
            items, raw_fields_by_id, link_rows
        )
        self._apply_derived_milestone_progress(items, edges)
        self._apply_launch_rollups(items, edges)
        critical_path, analysis_findings = self._apply_timeline_analysis(items, edges)
        validation = [
            *self._registry_findings(),
            *self._schema_discovery_findings(schema_discovery),
            *relationship_findings,
            *analysis_findings,
            *self._launch_findings(items, edges),
            *self._validate_timeline(items, edges),
        ]
        item_ids = {item["id"] for item in items}
        for edge in edges:
            edge["targetInSnapshot"] = edge["targetId"] in item_ids

        source = self._source(fingerprint, schema_discovery)
        source["sourceRevision"] = source_revision or "unavailable"
        source["relationshipSource"] = (
            "native timeline-link rows" if link_rows else "legacy tracker fields"
        )
        source["relationshipRows"] = len(link_rows)
        source["sourceItemCount"] = len(rows)
        source["sourceRelationshipCount"] = relationship_count
        source["skippedRelationshipRows"] = max(0, relationship_count - len(link_rows))
        source["endpointItems"] = len(items)
        source["milestoneRows"] = sum(item["primaryType"] == "milestone" for item in items)
        source["legacyRelationships"] = sum(edge.get("legacy") is True for edge in edges)
        source["includeArchivedLinkedEvidence"] = bool(link_rows)
        undated_items = [
            item for item in items
            if not item.get("startDate")
            and not item.get("dueDate")
            and not item.get("forecastDate")
            and not item.get("inheritedTarget")
        ]
        source["activeUnscheduledItems"] = sum(
            self._is_active_executable(item) for item in undated_items
        )
        source["excludedUndatedEvidence"] = sum(
            not self._is_active_executable(item) for item in undated_items
        )
        source["milestoneProgressSource"] = "milestone completion, active primary deliverables, or collection members"

        for item in items:
            for key in [entry for entry in item if entry.startswith("_")]:
                item.pop(key, None)

        result = {
            "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "items": items,
            "milestones": [item for item in items if self._is_reportable_milestone(item)],
            "relationships": edges,
            "validation": validation,
            "criticalPath": critical_path,
            "page": {
                "maxItems": parsed["maxItems"],
                "returned": len(items),
                "queryTruncated": query_truncated,
                "responseTruncated": False,
            },
            "source": source,
        }
        return self._fit_timeline_result(result)

    def _tag_seeded_timeline_snapshot(self, parsed: Mapping[str, Any], connection: sqlite3.Connection) -> dict[str, Any]:
        """Build a complete tag-seeded projection with one-hop boundary closure."""
        selector = parsed["selector"]
        launch_tags = list(selector["launchTags"])
        started = time.perf_counter()
        try:
            fingerprint = self._validate_schema(connection)
            schema_discovery = self._schema_discovery(parsed["workspacePath"], connection)
            item_rows = connection.execute(
                """
                SELECT id, issue_key, type, data, content, archived, type_tags, created, updated
                FROM tracker_items
                WHERE workspace = ?
                  AND deleted_at IS NULL
                  AND type <> 'timeline-link'
                ORDER BY id ASC
                LIMIT ?
                """,
                (parsed["workspacePath"], MAX_TIMELINE_SELECTOR_SOURCE_ITEMS + 1),
            ).fetchall()
            link_db_rows = connection.execute(
                """
                SELECT id, issue_key, type, data, content, archived, type_tags, created, updated
                FROM tracker_items
                WHERE workspace = ?
                  AND deleted_at IS NULL
                  AND type = 'timeline-link'
                ORDER BY id ASC
                LIMIT ?
                """,
                (parsed["workspacePath"], MAX_TIMELINE_SELECTOR_SOURCE_RELATIONSHIPS + 1),
            ).fetchall()
        except ReaderError:
            raise
        except sqlite3.OperationalError as error:
            message = str(error).lower()
            if "locked" in message or "busy" in message:
                raise ReaderError("DATABASE_BUSY", "The Nimbalyst tracker database is busy. Retry the read shortly.") from None
            raise ReaderError("DATABASE_READ_FAILED", "The Nimbalyst tracker database could not be read safely.") from None

        if len(item_rows) > MAX_TIMELINE_SELECTOR_SOURCE_ITEMS or len(link_db_rows) > MAX_TIMELINE_SELECTOR_SOURCE_RELATIONSHIPS:
            raise ReaderError(
                "SOURCE_LIMIT_EXCEEDED",
                "The tag selector source exceeded its safe scan limit; no timeline file was replaced.",
                {
                    "itemLimit": MAX_TIMELINE_SELECTOR_SOURCE_ITEMS,
                    "relationshipLimit": MAX_TIMELINE_SELECTOR_SOURCE_RELATIONSHIPS,
                },
            )

        all_items: list[dict[str, Any]] = []
        raw_fields_by_id: dict[str, dict[str, Any]] = {}
        row_by_id: dict[str, sqlite3.Row] = {}
        for row in item_rows:
            fields = self._flatten_custom_fields(self._parse_data(row))
            item = self._timeline_item(row, fields)
            item["archived"] = bool(row["archived"])
            self._add_inherited_target(item, parsed["inheritedTargets"])
            all_items.append(item)
            raw_fields_by_id[item["id"]] = fields
            row_by_id[item["id"]] = row
        items_by_id = {item["id"]: item for item in all_items}
        tag_set = set(launch_tags)
        seed_ids = {
            item["id"]
            for item in all_items
            if not item.get("archived")
            and tag_set.intersection(str(tag).strip().casefold() for tag in item.get("tags", []))
            and (parsed["includeUnscheduled"] or self._is_scheduled(item))
            and self._in_timeline_range(item, parsed.get("fromMs"), parsed.get("toMs"))
        }
        if not seed_ids:
            raise ReaderError(
                "SELECTOR_NO_MATCH",
                "No active tracker items matched selector.launchTags; no timeline file was replaced.",
                {"selector": {"type": "launchTags", "launchTags": launch_tags}},
            )

        link_rows = [
            (row, self._flatten_custom_fields(self._parse_data(row)))
            for row in link_db_rows
        ]
        candidate_link_ids: set[str] = set()
        for row, fields in link_rows:
            if (self._bounded_string(fields.get("status"), 40) or "active") != "active":
                continue
            endpoint_ids = {
                target["itemId"]
                for field_name in ("sourceItem", "targetItem")
                for target in self._relationship_targets(fields.get(field_name))
            }
            if endpoint_ids.intersection(seed_ids):
                candidate_link_ids.add(str(row["id"]))

        edges, normalization_findings = self._normalized_relationships(
            all_items, raw_fields_by_id, link_rows
        )
        candidate_edges = [
            edge for edge in edges
            if edge.get("state") == "active"
            and (
                edge["id"] in candidate_link_ids
                or (
                    edge.get("sourceKind") == "native-inline-field"
                    and edge["relationshipType"] == "in-collection"
                    and edge["sourceId"] in items_by_id
                    and edge["targetId"] in items_by_id
                    and (edge["sourceId"] in seed_ids or edge["targetId"] in seed_ids)
                )
            )
        ]
        archived_edges = [
            edge for edge in candidate_edges
            if self._archived_endpoint_ids(edge, items_by_id)
        ]
        archived_edge_ids = {edge["id"] for edge in archived_edges}
        candidate_edges = [
            edge for edge in candidate_edges if edge["id"] not in archived_edge_ids
        ]
        candidate_link_ids -= archived_edge_ids
        closure_ids = set(seed_ids)
        for edge in candidate_edges:
            closure_ids.update((edge["sourceId"], edge["targetId"]))

        relevant_findings = [
            finding for finding in normalization_findings
            if candidate_link_ids.intersection(finding.get("relationshipIds", []))
        ]
        relevant_findings.extend(
            self._archived_endpoint_finding(edge, items_by_id) for edge in archived_edges
        )
        missing_endpoint_ids: set[str] = set()
        for edge in candidate_edges:
            for endpoint in (edge["sourceId"], edge["targetId"]):
                if endpoint not in items_by_id:
                    missing_endpoint_ids.add(endpoint)
                    relevant_findings.append(self._finding(
                        "orphan-endpoint",
                        "error",
                        f"Relationship {edge.get('issueKey') or edge['id']} has an unavailable endpoint.",
                        item_ids=[endpoint],
                        relationship_ids=[edge["id"]],
                    ))

        if missing_endpoint_ids:
            raise ReaderError(
                "VALIDATION_FAILED",
                "The selected relationship closure has unavailable endpoints; no timeline file was replaced.",
                {"missingEndpointIds": sorted(missing_endpoint_ids)},
            )
        if len(closure_ids) > parsed["maxItems"]:
            raise ReaderError(
                "RESULT_LIMIT_EXCEEDED",
                "The complete selected relationship closure exceeds maxItems; no timeline file was replaced.",
                {"discoveredItems": len(closure_ids), "maxItems": parsed["maxItems"]},
            )
        max_edges = MAX_TIMELINE_SELECTOR_SOURCE_RELATIONSHIPS
        if len(candidate_edges) > max_edges:
            raise ReaderError(
                "RESULT_LIMIT_EXCEEDED",
                "The complete selected relationship closure exceeds the relationship cap; no timeline file was replaced.",
                {"discoveredRelationships": len(candidate_edges), "maxRelationships": max_edges},
            )

        boundary_ids = closure_ids - seed_ids
        items = [items_by_id[item_id] for item_id in sorted(closure_ids)]
        for item in items:
            item["boundary"] = item["id"] in boundary_ids
            item["selectorSeed"] = item["id"] in seed_ids
        selected_edges = sorted(candidate_edges, key=lambda edge: edge["id"])
        self._apply_derived_milestone_progress(items, selected_edges)
        self._apply_launch_rollups(items, selected_edges)
        critical_path, analysis_findings = self._apply_timeline_analysis(items, selected_edges)
        validation = [
            *self._registry_findings(),
            *self._schema_discovery_findings(schema_discovery),
            *relevant_findings,
            *analysis_findings,
            *self._launch_findings(items, selected_edges),
            *self._validate_timeline(items, selected_edges),
        ]
        validation_block = self._validation_block(validation)
        if validation_block["state"] == "fail":
            raise ReaderError(
                "VALIDATION_FAILED",
                "The selected timeline failed validation; no timeline file was replaced.",
                {"validation": validation_block},
            )

        source_revision: str | None = None
        for item_id in sorted(closure_ids):
            source_revision = source_revision or self._bounded_string(
                raw_fields_by_id[item_id].get("sourceRevision"), 200
            )
        link_fields_by_id = {str(row["id"]): fields for row, fields in link_rows}
        for edge in selected_edges:
            source_revision = source_revision or self._bounded_string(
                link_fields_by_id.get(edge["id"], {}).get("sourceRevision"), 200
            )
        for item in items:
            item.pop("archived", None)
            for key in [entry for entry in item if entry.startswith("_")]:
                item.pop(key, None)

        semantic_projection = {
            "selector": {"type": "launchTags", "launchTags": launch_tags},
            "items": items,
            "relationships": selected_edges,
            "criticalPath": critical_path,
            "schemaAdapter": SCHEMA_ADAPTER,
            "schemaFingerprint": fingerprint,
            "registryVersion": self._registry["version"],
            "registryHash": self._registry_hash,
            "readerBundle": copy.deepcopy(self._bundle_diagnostics),
            "sourceRevision": source_revision or "unavailable",
        }
        output_hash = hashlib.sha256(
            json.dumps(semantic_projection, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        ).hexdigest()
        generated_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        source = self._source(fingerprint, schema_discovery)
        source.update({
            "sourceRevision": source_revision or "unavailable",
            "relationshipSource": "native timeline-link rows and local inline collection membership",
            "relationshipRows": len(link_db_rows),
            "sourceItemCount": len(item_rows),
            "sourceRelationshipCount": len(link_db_rows),
            "endpointItems": len(items),
            "milestoneRows": sum(item.get("primaryType") == "milestone" for item in items),
            "selector": {
                "type": "launchTags",
                "launchTags": launch_tags,
                "seedCount": len(seed_ids),
                "seedIds": sorted(seed_ids),
            },
            "closure": {
                "strategy": "active-one-hop-boundary",
                "seedCount": len(seed_ids),
                "boundaryCount": len(boundary_ids),
                "itemCount": len(items),
                "relationshipCount": len(selected_edges),
            },
            "emitted": {
                "itemCount": len(items),
                "relationshipCount": len(selected_edges),
                "milestoneCount": sum(item.get("primaryType") == "milestone" for item in items),
            },
            "validationCounts": {
                "total": len(validation),
                "error": sum(finding.get("severity") == "error" for finding in validation),
                "warning": sum(finding.get("severity") == "warning" for finding in validation),
                "info": sum(finding.get("severity") == "info" for finding in validation),
            },
            "truncation": {"source": False, "cap": False, "response": False},
            "generatedAt": generated_at,
            "generationId": f"tag-selector:{output_hash}",
            "outputHash": output_hash,
        })
        result = {
            "generatedAt": generated_at,
            "items": items,
            "milestones": [
                item for item in items
                if self._is_reportable_milestone(item)
            ],
            "relationships": selected_edges,
            "validation": validation,
            "criticalPath": critical_path,
            "page": {
                "maxItems": parsed["maxItems"],
                "returned": len(items),
                "queryTruncated": False,
                "responseTruncated": False,
            },
            "source": source,
        }
        return self._fit_timeline_result(result)

    def _launch_timeline_snapshot(self, parsed: Mapping[str, Any], connection: sqlite3.Connection) -> dict[str, Any]:
        # Membership pulls direct part-of-launch members of the root launch at
        # depth one. Expand keeps part-of-launch as well so that members which
        # are themselves launch containers (e.g. lanes) surface their own
        # nested part-of-launch members as one-hop boundary context instead of
        # silently dropping registered timeline-item walk steps. Nested members
        # remain boundary nodes: they are excluded from launch rollups and never
        # promoted to direct launch membership.
        relationship_types = list(self._registry["relationshipTypes"])
        graph = self.traverse_graph({
            "workspacePath": parsed["workspacePath"],
            "roots": [parsed["launch"]],
            "maxCustomFieldsDepth": parsed["maxCustomFieldsDepth"],
            "expand": {"relationshipTypes": relationship_types, "direction": "both", "maxDepth": 1, "edgeWhere": {"status": ["active"]}, "externalEndpointBehavior": "boundary"},
            "limits": {"maxNodes": parsed["maxItems"], "maxEdges": MAX_TIMELINE_SELECTOR_SOURCE_RELATIONSHIPS},
            "failOn": {"truncation": False, "validation": False},
        }, scope=WorkspaceScope(parsed["workspacePath"], (parsed["workspacePath"],)), timeline_projection=True, read_connection=connection)
        nodes = list(graph["nodes"])
        boundary_nodes = list(graph["boundaryNodes"])
        root_ids = set(graph["query"].get("resolvedRoots", []))
        for item in nodes:
            item["boundary"] = False
            item["launchMember"] = item["id"] not in root_ids
        for item in boundary_nodes:
            item["boundary"] = True
            item["launchMember"] = False
        items = nodes + boundary_nodes
        for item in items:
            self._add_inherited_target(item, parsed["inheritedTargets"])
        edges = list(graph["edges"])
        self._apply_derived_milestone_progress(items, edges)
        self._apply_launch_rollups(items, edges)
        critical_path, analysis_findings = self._apply_timeline_analysis(items, edges)
        validation = [*graph["validation"]["findings"], *analysis_findings, *self._validate_timeline(items, edges)]
        watermark = graph["watermark"]
        schema_discovery = watermark.get("schemaDiscovery")
        source = self._source(
            watermark["schemaFingerprint"],
            schema_discovery if isinstance(schema_discovery, Mapping) else None,
        )
        source.update({
            "sourceRevision": "unavailable",
            "relationshipSource": "native timeline-link rows",
            "relationshipRows": watermark["sourceRelationshipCount"],
            "sourceItemCount": watermark["sourceItemCount"],
            "sourceRelationshipCount": watermark["sourceRelationshipCount"],
            "endpointItems": len(items),
            "milestoneRows": sum(item.get("primaryType") == "milestone" for item in items),
            "rootLaunch": parsed["launch"],
            "membership": {"memberCount": sum(bool(item.get("launchMember")) for item in items), "boundaryCount": len(boundary_nodes)},
            "relationshipProjection": graph["query"]["relationshipProjection"],
        })
        result = {
            "generatedAt": watermark["generatedAt"],
            "items": items,
            "milestones": [item for item in items if self._is_reportable_milestone(item)],
            "relationships": edges,
            "validation": validation,
            "criticalPath": critical_path,
            "page": {"maxItems": parsed["maxItems"], "returned": len(items), "queryTruncated": graph["page"]["truncated"], "responseTruncated": False},
            "source": source,
        }
        return self._fit_timeline_result(result)

    def query_items(self, params: Mapping[str, Any], *, page_bound: int | None = None) -> dict[str, Any]:
        """Run one bounded, cursor-paged predicate query over tracker items."""
        started = time.perf_counter()
        allowed = {
            "workspacePath", "where", "savedQuery", "sort", "limit", "cursor",
            "includeArchived", "includeRelationshipRecords", "includeTotalCount",
            "maxCustomFieldsDepth",
        }
        unknown = sorted(set(params) - allowed)
        if unknown:
            raise ReaderError("INVALID_PARAMS", f"Unknown parameter(s): {', '.join(unknown)}.")
        workspace_path = params.get("workspacePath")
        if not isinstance(workspace_path, str) or not Path(workspace_path).is_absolute():
            raise ReaderError("WORKSPACE_UNAVAILABLE", "The query requires an open local workspace.")
        self._load_registry(workspace_path)
        self._custom_fields_max_depth = self._validated_custom_fields_depth(params)
        has_where = "where" in params
        has_saved = "savedQuery" in params
        if has_where == has_saved:
            raise ReaderError("QUERY_INVALID", "Exactly one of where or savedQuery is required.")
        expanded: dict[str, Any] = dict(params)
        query_echo: dict[str, Any] = {}
        if has_saved:
            definition, query_echo = expand_saved_query(params["savedQuery"], self._registry, "predicate")
            expanded = {**definition, **{key: value for key, value in params.items() if key not in {"savedQuery"}}}
        where = expanded.get("where")
        compiler = PredicateCompiler(self._registry, self._custom_fields_max_depth)
        compiler.validate(where)
        where_sql, values = compiler.compile(where)
        sort = validate_sort(expanded.get("sort"))
        scope = tracker_scope(workspace_path)
        cursor_scope = self._stable_fingerprint({
            "workspaces": scope.paths, "request": {k: v for k, v in params.items() if k != "cursor"},
        }) if scope.linked else None
        cursor_id = decode_cursor(expanded.get("cursor"), sort, cursor_scope)
        caps = self._registry["caps"]
        limit = expanded.get("limit", caps["queryLimitDefault"])
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= caps["queryLimitMax"]:
            raise ReaderError("QUERY_INVALID", f"limit must be an integer from 1 through {caps['queryLimitMax']}.")
        include_archived = expanded.get("includeArchived", False)
        include_links = expanded.get("includeRelationshipRecords", False)
        include_total = expanded.get("includeTotalCount", True)
        if not all(isinstance(value, bool) for value in (include_archived, include_links, include_total)):
            raise ReaderError("QUERY_INVALID", "Query include flags must be booleans.")
        implicit = ["workspace=current+linked" if scope.linked else "workspace=current", "deleted_at IS NULL"]
        sql_parts = [scope.predicate, "deleted_at IS NULL", where_sql]
        bindings: list[Any] = [*scope.paths, *values]
        if not include_archived:
            sql_parts.append("archived = 0")
            implicit.append("archived = false")
        if not include_links:
            sql_parts.append("type <> 'timeline-link'")
            implicit.append("type != timeline-link")
        predicate_sql = " AND ".join(f"({part})" for part in sql_parts)
        try:
            with self._connect() as connection:
                fingerprint = self._validate_schema(connection)
                schema_discovery = self._schema_discovery(
                    workspace_path, connection
                )
                source_counts = connection.execute(
                    f"SELECT COUNT(*), SUM(CASE WHEN type='timeline-link' THEN 1 ELSE 0 END) FROM tracker_items WHERE {scope.predicate} AND deleted_at IS NULL",
                    scope.paths,
                ).fetchone()
                local_key = self._local_key_column(connection) if scope.linked else "NULL"
                rows = connection.execute(
                    f"SELECT workspace, id, issue_key, {local_key} AS local_key, type, data, content, archived, type_tags, created, updated FROM tracker_items WHERE {predicate_sql} ORDER BY {sort_sql(sort)}",
                    bindings,
                ).fetchall()
                total_count = len(rows) if include_total else None
                validation_rows = connection.execute(
                    f"""SELECT workspace, id, issue_key, type, data, content, archived, type_tags, created, updated
                       FROM tracker_items
                       WHERE {scope.predicate} AND deleted_at IS NULL
                         AND (type <> 'timeline-link' OR json_extract(data,'$.relationshipType')='part-of-launch')
                       ORDER BY id ASC""",
                    scope.paths,
                ).fetchall()
                aliases = self._graph_aliases(validation_rows, scope)
        except ReaderError:
            raise
        except sqlite3.OperationalError:
            raise ReaderError("DATABASE_READ_FAILED", "The Nimbalyst tracker database could not be queried safely.") from None
        start_index = 0
        if cursor_id is not None:
            matching = [index for index, row in enumerate(rows) if str(row["id"]) == cursor_id]
            if len(matching) != 1:
                raise ReaderError("CURSOR_INVALID", "The query cursor no longer identifies a result row.")
            start_index = matching[0] + 1
        page_size = min(limit, page_bound) if page_bound else limit
        page_rows = rows[start_index:start_index + page_size]
        has_more = start_index + len(page_rows) < len(rows)
        nodes: list[dict[str, Any]] = []
        link_rows: list[tuple[sqlite3.Row, dict[str, Any]]] = []
        raw_fields: dict[str, dict[str, Any]] = {}
        for row in page_rows:
            fields = self._graph_fields(row, aliases)
            if row["type"] == "timeline-link":
                link_rows.append((row, fields))
                continue
            item = self._timeline_item(row, fields)
            item["type"] = item["primaryType"]
            item.update(scope.describe(row))
            nodes.append(item)
            raw_fields[item["id"]] = fields
        all_validation_items: list[dict[str, Any]] = []
        all_validation_fields: dict[str, dict[str, Any]] = {}
        all_validation_links: list[tuple[sqlite3.Row, dict[str, Any]]] = []
        for row in validation_rows:
            fields = self._graph_fields(row, aliases)
            if row["type"] == "timeline-link":
                all_validation_links.append((row, fields))
            elif not row["archived"]:
                item = self._timeline_item(row, fields)
                item.update(scope.describe(row))
                all_validation_items.append(item)
                all_validation_fields[item["id"]] = fields

        selected_node_ids = {node["id"] for node in nodes}
        if scope.linked:
            # Deduplicate across the selection before assigning each edge to
            # the page containing the row chosen to represent it.
            matching_ids = {str(row["id"]) for row in rows}
            page_ids = {str(row["id"]) for row in page_rows}
            matching_links = [
                (row, self._graph_fields(row, aliases))
                for row in rows if row["type"] == "timeline-link"
            ]
            edges, edge_findings = self._normalized_relationships(
                [item for item in all_validation_items if item["id"] in matching_ids],
                all_validation_fields, matching_links, scope, emit_rows=page_ids,
            )
            edge_findings = [
                finding for finding in edge_findings
                if page_ids.intersection(finding["itemIds"]) or page_ids.intersection(finding["relationshipIds"])
            ]
        else:
            edges, edge_findings = self._normalized_relationships(nodes, raw_fields, link_rows, scope)
        selected_launch_ids = {
            node["id"] for node in nodes
            if node.get("primaryType") == "launch" and not node.get("archived")
        }
        validation_node_ids = set(selected_node_ids)
        validation_link_ids: set[str] = set()
        incoming_memberships: dict[str, list[tuple[sqlite3.Row, dict[str, Any]]]] = {}
        for row, fields in all_validation_links:
            if bool(row["archived"]):
                continue
            targets = self._relationship_targets(fields.get("targetItem"))
            if len(targets) == 1:
                incoming_memberships.setdefault(targets[0]["itemId"], []).append((row, fields))
        for memberships in incoming_memberships.values():
            memberships.sort(key=lambda entry: str(entry[0]["id"]))

        frontier = sorted(selected_launch_ids)
        inspected_targets: set[str] = set()
        while frontier:
            target_id = frontier.pop(0)
            if target_id in inspected_targets:
                continue
            inspected_targets.add(target_id)
            for row, fields in incoming_memberships.get(target_id, []):
                link_id = str(row["id"])
                validation_link_ids.add(link_id)
                sources = self._relationship_targets(fields.get("sourceItem"))
                targets = self._relationship_targets(fields.get("targetItem"))
                validation_node_ids.update(source["itemId"] for source in sources)
                validation_node_ids.update(target["itemId"] for target in targets)
                if fields.get("status") == "active" and len(sources) == 1:
                    source_id = sources[0]["itemId"]
                    if source_id not in inspected_targets:
                        frontier.append(source_id)
            frontier.sort()

        validation_item_by_id = {
            item["id"]: item for item in [*all_validation_items, *nodes]
        }
        validation_items = [
            validation_item_by_id[item_id]
            for item_id in sorted(validation_node_ids)
            if item_id in validation_item_by_id
        ]
        validation_fields = {
            item_id: (all_validation_fields.get(item_id) or raw_fields.get(item_id, {}))
            for item_id in validation_node_ids
        }
        validation_links = [
            (row, fields) for row, fields in all_validation_links
            if str(row["id"]) in validation_link_ids
        ]
        validation_edges, validation_edge_findings = self._normalized_relationships(
            validation_items, validation_fields, validation_links, scope
        )
        rollup_source_ids = {
            edge["sourceId"] for edge in validation_edges
            if edge.get("relationshipType") == "part-of-launch" and edge.get("state") == "active" and edge.get("scopeRole") in {"core", "acceptance"}
        } | selected_launch_ids
        if rollup_source_ids:
            source_refs = sorted(rollup_source_ids | {
                key for key, candidates in aliases.items() if rollup_source_ids.intersection(candidates)
            })
            placeholders = ",".join("?" for _ in source_refs)
            source_ref = "json_extract(data,'$.sourceItem.itemId')"
            if scope.linked:
                source_ref = f"""CASE WHEN json_type(data,'$.sourceItem')='text'
                    THEN json_extract(data,'$.sourceItem')
                    ELSE COALESCE({source_ref}, json_extract(data,'$.sourceItem.id'),
                                  json_extract(data,'$.sourceItem.issueKey')) END"""
            with self._connect() as connection:
                dependency_rows = connection.execute(
                    f"""SELECT workspace, id, issue_key, type, data, content, archived, type_tags, created, updated
                        FROM tracker_items WHERE {scope.predicate} AND deleted_at IS NULL AND type='timeline-link'
                          AND json_extract(data,'$.relationshipType')='depends-on'
                          AND ({source_ref}) IN ({placeholders})
                        ORDER BY id ASC""",
                    (*scope.paths, *source_refs),
                ).fetchall()
            if dependency_rows:
                dependency_links = [
                    (row, self._graph_fields(row, aliases))
                    for row in dependency_rows
                ]
                validation_links.extend(dependency_links)
                validation_link_ids.update(str(row["id"]) for row, _ in dependency_links)
                for _, fields in dependency_links:
                    for endpoint_name in ("sourceItem", "targetItem"):
                        validation_node_ids.update(
                            endpoint["itemId"]
                            for endpoint in self._relationship_targets(fields.get(endpoint_name))
                        )
                validation_items = [
                    validation_item_by_id[item_id]
                    for item_id in sorted(validation_node_ids)
                    if item_id in validation_item_by_id
                ]
                validation_fields = {
                    item_id: (all_validation_fields.get(item_id) or raw_fields.get(item_id, {}))
                    for item_id in validation_node_ids
                }
                validation_edges, validation_edge_findings = self._normalized_relationships(
                    validation_items, validation_fields, validation_links, scope
                )
        self._apply_launch_rollups(validation_items, validation_edges)
        rollups = {item["id"]: item.get("launchRollup") for item in validation_items if item.get("launchRollup")}
        for node in nodes:
            if node["id"] in rollups:
                node["launchRollup"] = rollups[node["id"]]
                node["progress"] = rollups[node["id"]]["derivedProgress"]
        scoped_item_ids = {item["id"] for item in validation_items}
        # Endpoint availability is judged against the complete live workspace,
        # not the bounded query-local scope: an endpoint that resolves to a
        # live, non-archived item outside the selection is boundary context,
        # not an orphan. Only endpoints that resolve to no live item (deleted,
        # unresolved, or archived) fail closed as orphan-endpoint. (#36)
        endpoint_findings: list[dict[str, Any]] = []
        boundary_endpoint_ids: set[str] = set()
        for edge in validation_edges:
            out_of_scope_ids = sorted({
                endpoint_id
                for endpoint_id in (edge["sourceId"], edge["targetId"])
                if endpoint_id not in scoped_item_ids
            })
            for endpoint_id in out_of_scope_ids:
                if endpoint_id in validation_item_by_id:
                    boundary_endpoint_ids.add(endpoint_id)
                    continue
                endpoint_findings.append(self._finding(
                    "orphan-endpoint",
                    "error",
                    f"Relationship {edge.get('issueKey') or edge['id']} has an unavailable endpoint.",
                    item_ids=[endpoint_id],
                    relationship_ids=[edge["id"]],
                ))
        validation_scope_complete = (
            len(validation_node_ids) <= caps["traverseNodesMax"]
            and len(validation_link_ids) <= caps["traverseEdgesMax"]
        )
        scope_findings = [] if validation_scope_complete else [self._finding(
            "validation-scope-limit-exceeded",
            "error",
            "The query-local validation closure exceeds the configured graph limits.",
        )]
        findings = [
            *self._registry_findings(),
            *self._schema_discovery_findings(schema_discovery),
            *edge_findings,
            *validation_edge_findings,
            *endpoint_findings,
            *scope_findings,
            *self._semantic_duplicate_findings(validation_edges),
            *self._launch_findings(validation_items, validation_edges),
        ]
        validation_scope_payload = {
            "type": "query-local",
            "selectedNodeIds": sorted(selected_node_ids),
            "contextNodeIds": sorted(validation_node_ids - selected_node_ids),
            "relationshipIds": sorted(validation_link_ids),
        }
        validation_scope = {
            "type": validation_scope_payload["type"],
            "selectedNodeCount": len(selected_node_ids),
            "contextNodeCount": len(validation_node_ids - selected_node_ids),
            "relationshipCount": len(validation_link_ids),
            "boundaryEndpointCount": len(boundary_endpoint_ids),
            "complete": validation_scope_complete,
            "fingerprint": self._stable_fingerprint(validation_scope_payload),
        }
        result = {
            "nodes": nodes,
            "edges": sorted(edges, key=lambda edge: edge["id"]),
            "boundaryNodes": [],
            "page": {
                "totalCount": total_count,
                "returnedCount": len(page_rows),
                "hasMore": has_more,
                "nextCursor": encode_cursor(sort, str(page_rows[-1]["id"]), cursor_scope) if has_more and page_rows else None,
                "truncated": False,
                "resultsComplete": not has_more,
                "continuationRequired": has_more,
                "responseTruncated": False,
            },
            "validation": self._validation_block(findings),
            "watermark": self._watermark(
                fingerprint,
                int(source_counts[0] or 0),
                int(source_counts[1] or 0),
                started,
                schema_discovery,
            ),
            "query": {
                **query_echo,
                "where": where,
                "sort": sort,
                "implicit": implicit,
                "limit": limit,
                "cursor": expanded.get("cursor"),
                "includeArchived": include_archived,
                "includeRelationshipRecords": include_links,
                "includeTotalCount": include_total,
                "maxCustomFieldsDepth": self._custom_fields_max_depth,
                "validationScope": validation_scope,
            },
        }
        result["query"]["queryFingerprint"] = self._stable_fingerprint(
            {
                "query": result["query"],
                "schemaAdapter": SCHEMA_ADAPTER,
                "schemaFingerprint": fingerprint,
                "registryVersion": self._registry["version"],
                "registryHash": self._registry_hash,
                "sourceItemCount": int(source_counts[0] or 0),
                "sourceRelationshipCount": int(source_counts[1] or 0),
            }
        )
        if scope.linked and self._json_size(result) > MAX_RESULT_BYTES - 512:
            # Nodes and explicit edge records share one sorted input stream.
            # Refit a prefix so no trimmed record is skipped by the next cursor.
            if len(page_rows) > 1:
                return self.query_items(params, page_bound=len(page_rows) // 2)
            raise ReaderError("RESPONSE_TOO_LARGE", "One linked query record and its validation exceed the response limit.")
        return self._fit_graph_result(result, sort, cursor_scope)

    def traverse_graph(
        self, params: Mapping[str, Any], *, scope: WorkspaceScope | None = None,
        selected_root_ids: frozenset[str] = frozenset(),
        timeline_projection: bool = False,
        read_connection: sqlite3.Connection | None = None,
    ) -> dict[str, Any]:
        """Traverse normalized relationships from one or more bounded roots."""
        started = time.perf_counter()
        allowed = {"workspacePath", "roots", "membership", "expand", "nodeWhere", "limits", "failOn", "savedQuery", "paginate", "cursor", "maxCustomFieldsDepth"}
        unknown = sorted(set(params) - allowed)
        if unknown:
            raise ReaderError("INVALID_PARAMS", f"Unknown parameter(s): {', '.join(unknown)}.")
        workspace_path = params.get("workspacePath")
        if not isinstance(workspace_path, str) or not Path(workspace_path).is_absolute():
            raise ReaderError("WORKSPACE_UNAVAILABLE", "Traversal requires an open local workspace.")
        scope = scope or tracker_scope(workspace_path, incoming=True)
        self._load_registry(workspace_path, read_connection)
        self._custom_fields_max_depth = self._validated_custom_fields_depth(params)
        expanded: dict[str, Any] = dict(params)
        query_echo: dict[str, Any] = {}
        if "savedQuery" in params:
            if "roots" in params:
                raise ReaderError("QUERY_INVALID", "savedQuery and roots cannot be combined.")
            definition, query_echo = expand_saved_query(params["savedQuery"], self._registry, "traversal")
            expanded = {
                **definition,
                "workspacePath": workspace_path,
                **{
                    key: params[key]
                    for key in ("paginate", "cursor", "maxCustomFieldsDepth")
                    if key in params
                },
            }
            if definition.get("mode") == "dispatch-eligible-work-v1":
                paginate = params.get("paginate", False)
                cursor = params.get("cursor")
                if not isinstance(paginate, bool):
                    raise ReaderError("QUERY_INVALID", "paginate must be a boolean.")
                if cursor is not None and (
                    not paginate or not isinstance(cursor, str) or not cursor
                ):
                    raise ReaderError(
                        "CURSOR_INVALID",
                        "Dispatch cursor requires paginate=true and an opaque non-empty cursor.",
                    )
                limits = params.get("limits", {})
                caps = self._registry["caps"]
                if not isinstance(limits, Mapping) or set(limits) - {"maxNodes", "maxEdges"}:
                    raise ReaderError("QUERY_INVALID", "limits is invalid.")
                max_receipts = limits.get("maxNodes", caps["traverseNodesMax"])
                max_edges = limits.get("maxEdges", caps["traverseEdgesMax"])
                if (
                    isinstance(max_receipts, bool)
                    or not isinstance(max_receipts, int)
                    or not 1 <= max_receipts <= caps["traverseNodesMax"]
                ):
                    raise ReaderError(
                        "QUERY_TOO_COMPLEX",
                        f"maxNodes must be at most {caps['traverseNodesMax']}.",
                    )
                if (
                    isinstance(max_edges, bool)
                    or not isinstance(max_edges, int)
                    or not 1 <= max_edges <= caps["traverseEdgesMax"]
                ):
                    raise ReaderError(
                        "QUERY_TOO_COMPLEX",
                        f"maxEdges must be at most {caps['traverseEdgesMax']}.",
                    )
                return self._dispatch_eligible_work(
                    workspace_path,
                    query_echo,
                    started,
                    scope=scope.outbound_scope(),
                    paginate=paginate,
                    cursor=cursor,
                    max_receipts=max_receipts,
                    max_edges=max_edges,
                )
            if definition.get("mode") == "composed-v1":
                if params.get("paginate") or params.get("cursor") is not None:
                    raise ReaderError("QUERY_INVALID", "Composed traversal does not support pagination.")
                return self._composed_saved_traversal(
                    workspace_path,
                    definition,
                    query_echo,
                    started,
                )
        roots = expanded.get("roots")
        caps = self._registry["caps"]
        if not isinstance(roots, list) or not 1 <= len(roots) <= caps["traverseRootsMax"] or not all(isinstance(value, str) and value.strip() for value in roots):
            raise ReaderError("QUERY_TOO_COMPLEX", f"roots must contain 1 through {caps['traverseRootsMax']} non-empty identifiers.")
        node_where = expanded.get("nodeWhere")
        if node_where is not None:
            predicate_compiler = PredicateCompiler(self._registry)
            predicate_compiler.validate(node_where, "nodeWhere")
        limits = expanded.get("limits", {})
        if not isinstance(limits, Mapping) or set(limits) - {"maxNodes", "maxEdges"}:
            raise ReaderError("QUERY_INVALID", "limits is invalid.")
        max_nodes = limits.get("maxNodes", caps["traverseNodesMax"])
        max_edges = limits.get("maxEdges", caps["traverseEdgesMax"])
        node_cap = MAX_TIMELINE_ITEMS if timeline_projection else caps["traverseNodesMax"]
        edge_cap = MAX_TIMELINE_SELECTOR_SOURCE_RELATIONSHIPS if timeline_projection else caps["traverseEdgesMax"]
        if isinstance(max_nodes, bool) or not isinstance(max_nodes, int) or not 1 <= max_nodes <= node_cap:
            raise ReaderError("QUERY_TOO_COMPLEX", f"maxNodes must be at most {node_cap}.")
        if isinstance(max_edges, bool) or not isinstance(max_edges, int) or not 1 <= max_edges <= edge_cap:
            raise ReaderError("QUERY_TOO_COMPLEX", f"maxEdges must be at most {edge_cap}.")
        fail_on = expanded.get("failOn", {})
        if not isinstance(fail_on, Mapping) or set(fail_on) - {"truncation", "validation"} or not all(isinstance(value, bool) for value in fail_on.values()):
            raise ReaderError("QUERY_INVALID", "failOn is invalid.")
        paginate = expanded.get("paginate", False)
        cursor = expanded.get("cursor")
        if not isinstance(paginate, bool):
            raise ReaderError("QUERY_INVALID", "paginate must be a boolean.")
        if cursor is not None and (
            not paginate or not isinstance(cursor, str) or not cursor
        ):
            raise ReaderError(
                "CURSOR_INVALID",
                "Traversal cursor requires paginate=true and an opaque non-empty cursor.",
            )
        try:
            with (nullcontext(read_connection) if read_connection is not None else self._connect()) as connection:
                fingerprint = self._validate_schema(connection)
                schema_discovery = self._schema_discovery(
                    workspace_path, connection
                )
                rows = self._graph_rows(connection, scope)
        except ReaderError:
            raise
        except sqlite3.OperationalError:
            raise ReaderError("DATABASE_READ_FAILED", "The Nimbalyst tracker database could not be traversed safely.") from None
        item_rows = [row for row in rows if row["type"] != "timeline-link"]
        link_db_rows = [row for row in rows if row["type"] == "timeline-link"]
        aliases = self._graph_aliases(item_rows, scope)
        all_items: list[dict[str, Any]] = []
        fields_by_id: dict[str, dict[str, Any]] = {}
        row_by_id: dict[str, dict[str, Any]] = {}
        for row in item_rows:
            fields = self._graph_fields(row, aliases)
            item = self._timeline_item(row, fields)
            item.update(scope.describe(row))
            item["type"] = item["primaryType"]
            item["archived"] = bool(row["archived"])
            all_items.append(item)
            fields_by_id[item["id"]] = fields
            row_by_id[item["id"]] = {key: row[key] for key in row.keys()}
        items_by_id = {item["id"]: item for item in all_items}
        link_rows = [(row, self._graph_fields(row, aliases)) for row in link_db_rows]
        edges, normalization_findings = self._normalized_relationships(all_items, fields_by_id, link_rows, scope)
        incoming_ids = {
            row["id"] for row in item_rows if not scope.can_start_at(row["workspace"])
        }
        edges = [
            edge for edge in edges
            if edge["targetId"] not in incoming_ids
        ] if incoming_ids else edges
        traversal_edges = [
            edge for edge in edges
            if edge.get("state") not in {"retired", "unknown"}
        ]
        archived_edge_ids = {
            edge["id"] for edge in traversal_edges
            if self._archived_endpoint_ids(edge, items_by_id)
        }
        skipped_archived_edge_ids: set[str] = set()
        edges_by_source: dict[str, list[dict[str, Any]]] = {}
        edges_by_target: dict[str, list[dict[str, Any]]] = {}
        for edge in traversal_edges:
            edges_by_source.setdefault(edge["sourceId"], []).append(edge)
            edges_by_target.setdefault(edge["targetId"], []).append(edge)
        for values in [*edges_by_source.values(), *edges_by_target.values()]:
            values.sort(key=lambda value: value["id"])

        def incident(node_id: str, direction: str) -> list[dict[str, Any]]:
            values: dict[str, dict[str, Any]] = {}
            if direction in {"outgoing", "both"}:
                values.update((edge["id"], edge) for edge in edges_by_source.get(node_id, []))
            if direction in {"incoming", "both"}:
                values.update((edge["id"], edge) for edge in edges_by_target.get(node_id, []))
            return [values[key] for key in sorted(values)]

        resolved_roots: list[str] = []
        allow_archived_root = archived_explicitly_allowed(node_where)
        for raw_root in roots:
            if raw_root in selected_root_ids:
                matches = [items_by_id[raw_root]] if raw_root in items_by_id else []
            else:
                matches = [item for item in all_items if raw_root in {
                    item["id"], item.get("issueKey"), item.get("launchKey"), row_by_id[item["id"]]["local_key"],
                }]
            if not allow_archived_root:
                matches = [item for item in matches if not item.get("archived")]
            accessible = [
                item for item in matches
                if item["id"] not in incoming_ids and (
                    not item.get("linked")
                    or (item["id"] == raw_root and raw_root in selected_root_ids)
                    or (item["keyScope"] == "organization" and raw_root != row_by_id[item["id"]]["local_key"])
                )
            ]
            if not accessible:
                private_matches = [
                    item for item in matches
                    if item["id"] not in incoming_ids or local_issue_key(raw_root)
                ]
                if private_matches:
                    raise scope.foreign_local_error(row_by_id[private_matches[0]["id"]]["workspace"])
            matches = accessible
            if not matches:
                raise ReaderError("ROOT_NOT_FOUND", "A traversal root was not found in the current workspace.", {"root": raw_root})
            if len(matches) > 1:
                raise ReaderError("ROOT_AMBIGUOUS", "A traversal root matched more than one item.", {"root": raw_root})
            resolved_roots.append(matches[0]["id"])
        resolved_roots = sorted(set(resolved_roots))
        default_membership_types: list[str] = []
        if any(items_by_id[root].get("primaryType") == "launch" for root in resolved_roots):
            default_membership_types.append("part-of-launch")
        if any(items_by_id[root].get("primaryType") in {"milestone", "release"} for root in resolved_roots):
            default_membership_types.append("in-collection")
        membership_raw = expanded.get("membership")
        if membership_raw is None and default_membership_types:
            membership_raw = {"relationshipTypes": default_membership_types, "direction": "incoming", "status": ["active"], "maxDepth": 1}
        membership = validate_stage(membership_raw, "membership", self._registry, membership=True)
        expand = validate_stage(expanded.get("expand"), "expand", self._registry, membership=False)

        member_ids: set[str] = set()
        selected_edge_ids: set[str] = set()
        node_depth: dict[str, int] = {root: 0 for root in resolved_roots}
        frontier = list(resolved_roots)
        if membership:
            for depth in range(1, membership["maxDepth"] + 1):
                next_frontier: set[str] = set()
                for node_id in sorted(frontier):
                    for edge in incident(node_id, membership["direction"]):
                        if not edge_matches(edge, membership, membership=True):
                            continue
                        next_id = neighbor(edge, node_id, membership["direction"])
                        if next_id and edge["id"] in archived_edge_ids:
                            skipped_archived_edge_ids.add(edge["id"])
                            continue
                        if next_id:
                            selected_edge_ids.add(edge["id"])
                        if next_id and next_id in items_by_id and next_id not in resolved_roots and next_id not in member_ids:
                            next_frontier.add(next_id)
                            node_depth.setdefault(next_id, depth)
                member_ids.update(next_frontier)
                frontier = sorted(next_frontier)
                if not frontier:
                    break

        boundary_ids: set[str] = set()
        if expand:
            context_seen = set(resolved_roots) | member_ids
            frontier = sorted(context_seen)
            stop_at_boundary = membership is not None and expand["externalEndpointBehavior"] == "boundary"
            for depth in range(1, expand["maxDepth"] + 1):
                next_frontier: set[str] = set()
                for node_id in frontier:
                    for edge in incident(node_id, expand["direction"]):
                        if not edge_matches(edge, expand, membership=False):
                            continue
                        next_id = neighbor(edge, node_id, expand["direction"])
                        if not next_id:
                            continue
                        if edge["id"] in archived_edge_ids:
                            skipped_archived_edge_ids.add(edge["id"])
                            continue
                        selected_edge_ids.add(edge["id"])
                        if next_id in items_by_id:
                            if stop_at_boundary and next_id not in context_seen:
                                boundary_ids.add(next_id)
                            elif next_id not in context_seen:
                                next_frontier.add(next_id)
                                node_depth.setdefault(next_id, depth + 10)
                context_seen.update(next_frontier)
                boundary_ids.update(next_frontier - member_ids - set(resolved_roots))
                frontier = sorted(next_frontier)
                if not frontier:
                    break
            if expand["externalEndpointBehavior"] == "exclude":
                boundary_ids.clear()

        kept_member_ids = set(member_ids)
        if node_where is not None:
            kept_member_ids = {
                item_id for item_id in member_ids
                if predicate_matches(row_by_id[item_id], fields_by_id[item_id], node_where, self._registry)
            }
        kept_ids = set(resolved_roots) | kept_member_ids | boundary_ids
        walked_edges = [edge for edge in traversal_edges if edge["id"] in selected_edge_ids]
        findings = [
            *self._registry_findings(),
            *self._schema_discovery_findings(schema_discovery),
            *(
                self._archived_endpoint_finding(edge, items_by_id)
                for edge in traversal_edges
                if edge["id"] in skipped_archived_edge_ids
            ),
        ]
        tolerated_archived_ids: set[str] = set()
        for edge in walked_edges:
            for endpoint in (edge["sourceId"], edge["targetId"]):
                item = items_by_id.get(endpoint)
                if item is not None and item.get("archived"):
                    # Only retained evidence reaches here; other archived
                    # endpoints were skipped with a warning during the walk.
                    tolerated_archived_ids.add(endpoint)
                if item is None:
                    raise ReaderError(
                        "UNRESOLVED_EDGE",
                        "A selected traversal relationship has an unavailable endpoint.",
                        {
                            "relationshipId": edge["id"],
                            "endpointId": endpoint,
                            "resolvedRoots": resolved_roots,
                        },
                    )
        kept_ids = {item_id for item_id in kept_ids if not items_by_id[item_id].get("archived") or item_id in tolerated_archived_ids}
        eligible_edges = [
            edge for edge in edges
            if (
                (membership is not None and edge_matches(edge, membership, membership=True))
                or (expand is not None and edge_matches(edge, expand, membership=False))
            )
        ]
        candidate_edges = [
            edge for edge in eligible_edges
            if edge["sourceId"] in kept_ids and edge["targetId"] in kept_ids
        ]
        selected_edges = list(candidate_edges)
        selected_edge_ids = {edge["id"] for edge in selected_edges}
        findings.extend(
            finding for finding in normalization_findings
            if selected_edge_ids.intersection(finding.get("relationshipIds", []))
            or kept_ids.intersection(finding.get("itemIds", []))
        )
        result_items = [items_by_id[item_id] for item_id in sorted(kept_ids)]
        findings.extend(self._semantic_duplicate_findings(selected_edges))
        findings.extend(self._launch_findings(result_items, selected_edges))
        self._apply_launch_rollups(result_items, selected_edges)
        validation = self._validation_block(findings)

        if validation["state"] != "pass" and fail_on.get("validation", False):
            raise ReaderError("VALIDATION_FAILED", "Traversal validation failed.", {"validation": validation})
        query_receipt = {
            **query_echo,
            **({"workspaceScope": self._stable_fingerprint(
                [scope.paths, sorted(scope.incoming_only)]
            )} if scope.linked else {}),
            "roots": roots,
            "resolvedRoots": resolved_roots,
            "membership": membership,
            "expand": expand,
            "nodeWhere": node_where,
            "limits": {"maxNodes": max_nodes, "maxEdges": max_edges},
            "failOn": dict(fail_on),
            "paginate": paginate,
            "maxCustomFieldsDepth": self._custom_fields_max_depth,
        }
        query_receipt["relationshipProjection"] = self._relationship_projection_receipt(
            edges,
            eligible_edges,
            candidate_edges,
            selected_edges,
            len(link_db_rows),
        )
        query_receipt["queryFingerprint"] = self._stable_fingerprint(
            {
                "query": query_receipt,
                "schemaAdapter": SCHEMA_ADAPTER,
                "schemaFingerprint": fingerprint,
                "registryVersion": self._registry["version"],
                "registryHash": self._registry_hash,
                "sourceItemCount": len(item_rows),
                "sourceRelationshipCount": len(link_db_rows),
            }
        )

        if paginate:
            ordinary_ids = sorted(kept_ids - boundary_ids)
            ordered_boundary_ids = sorted(kept_ids & boundary_ids)
            node_stream = [
                ("node", items_by_id[item_id]) for item_id in ordinary_ids
            ] + [
                ("boundary", items_by_id[item_id])
                for item_id in ordered_boundary_ids
            ]
            edge_stream = sorted(selected_edges, key=lambda edge: edge["id"])
            result_fingerprint = self._stable_fingerprint({
                "queryFingerprint": query_receipt["queryFingerprint"],
                "nodeIds": [item["id"] for _kind, item in node_stream],
                "edgeIds": [edge["id"] for edge in edge_stream],
            })
            node_offset, edge_offset = self._decode_traversal_cursor(
                cursor,
                result_fingerprint,
                len(node_stream),
                len(edge_stream),
            )
            node_page = node_stream[node_offset:node_offset + max_nodes]
            edge_page = edge_stream[edge_offset:edge_offset + max_edges]
            query_receipt["relationshipProjection"] = self._relationship_projection_receipt(
                edges,
                eligible_edges,
                candidate_edges,
                edge_stream,
                len(link_db_rows),
                returned_count=len(edge_page),
            )
            result = {
                "nodes": [item for kind, item in node_page if kind == "node"],
                "edges": edge_page,
                "boundaryNodes": [
                    item for kind, item in node_page if kind == "boundary"
                ],
                "page": {
                    "totalCount": len(node_stream),
                    "totalEdgeCount": len(edge_stream),
                    "returnedCount": len(node_page),
                    "returnedEdgeCount": len(edge_page),
                    "hasMore": False,
                    "nextCursor": None,
                    "truncated": False,
                    "resultsComplete": False,
                    "continuationRequired": False,
                    "responseTruncated": False,
                },
                "validation": validation,
                "watermark": self._watermark(
                    fingerprint,
                    len(item_rows),
                    len(link_db_rows),
                    started,
                    schema_discovery,
                ),
                "query": {
                    **query_receipt,
                    "resultFingerprint": result_fingerprint,
                },
            }
            return self._fit_paginated_traversal_result(
                result,
                node_offset,
                edge_offset,
                len(node_stream),
                len(edge_stream),
                result_fingerprint,
            )

        ordered_levels: dict[int, list[str]] = {}
        for item_id in kept_ids:
            ordered_levels.setdefault(node_depth.get(item_id, 99), []).append(item_id)
        retained_ids: set[str] = set()
        truncated = False
        for depth in sorted(ordered_levels):
            level = sorted(ordered_levels[depth])
            if len(retained_ids) + len(level) > max_nodes:
                truncated = True
                break
            retained_ids.update(level)
        selected_edges = [edge for edge in selected_edges if edge["sourceId"] in retained_ids and edge["targetId"] in retained_ids]
        if len(selected_edges) > max_edges:
            selected_edges = sorted(selected_edges, key=lambda edge: edge["id"])[:max_edges]
            truncated = True
        query_receipt["relationshipProjection"] = self._relationship_projection_receipt(
            edges,
            eligible_edges,
            candidate_edges,
            selected_edges,
            len(link_db_rows),
        )
        if truncated and fail_on.get("truncation", False):
            raise ReaderError("RESULT_TRUNCATED", "Traversal caps prevented a complete graph response. Retry with paginate=true and follow every page.nextCursor.")
        nodes = [items_by_id[item_id] for item_id in sorted(retained_ids - boundary_ids)]
        boundary_nodes = [items_by_id[item_id] for item_id in sorted(retained_ids & boundary_ids)]
        result = {
            "nodes": nodes,
            "edges": sorted(selected_edges, key=lambda edge: edge["id"]),
            "boundaryNodes": boundary_nodes,
            "page": {"totalCount": len(kept_ids), "returnedCount": len(nodes) + len(boundary_nodes), "nextCursor": None, "truncated": truncated},
            "validation": validation,
            "watermark": self._watermark(
                fingerprint,
                len(item_rows),
                len(link_db_rows),
                started,
                schema_discovery,
            ),
            "query": query_receipt,
        }
        fitted = result if timeline_projection else self._fit_graph_result(result)
        if fitted["page"]["truncated"] and fail_on.get("truncation", False):
            raise ReaderError("RESULT_TRUNCATED", "Traversal caps prevented a complete graph response.")
        if fitted["validation"]["state"] != "pass" and fail_on.get("validation", False):
            raise ReaderError("VALIDATION_FAILED", "Traversal validation failed.", {"validation": fitted["validation"]})
        return fitted

    def _composed_saved_traversal(
        self,
        workspace_path: str,
        definition: Mapping[str, Any],
        query_echo: Mapping[str, Any],
        started: float,
    ) -> dict[str, Any]:
        """Select bounded roots, then traverse them as one saved-query result."""
        allowed = {"mode", "select", "traverse", "failOn"}
        if set(definition) - allowed:
            raise ReaderError("QUERY_INVALID", "The composed saved query contains unknown fields.")
        select = definition.get("select")
        traverse = definition.get("traverse", {})
        fail_on = definition.get("failOn", {})
        if not isinstance(select, Mapping) or not isinstance(traverse, Mapping):
            raise ReaderError("QUERY_INVALID", "The composed saved query requires select and traverse objects.")
        if (
            not isinstance(fail_on, Mapping)
            or set(fail_on) - {"truncation", "validation"}
            or not all(isinstance(value, bool) for value in fail_on.values())
        ):
            raise ReaderError("QUERY_INVALID", "The composed saved query failOn policy is invalid.")
        allowed_select = {
            "where", "sort", "limit", "includeArchived",
            "includeRelationshipRecords", "includeTotalCount",
        }
        if set(select) - allowed_select or "where" not in select:
            raise ReaderError("QUERY_INVALID", "The composed root selector is invalid.")
        allowed_traverse = {"membership", "expand", "nodeWhere", "limits"}
        if set(traverse) - allowed_traverse:
            raise ReaderError("QUERY_INVALID", "The composed traversal stage is invalid.")

        max_custom_fields_depth = self._custom_fields_max_depth
        selection = self.query_items(
            {
                "workspacePath": workspace_path,
                "maxCustomFieldsDepth": max_custom_fields_depth,
                **dict(select),
                "includeArchived": False,
                "includeRelationshipRecords": False,
                "includeTotalCount": True,
            }
        )
        root_ids = [str(node["id"]) for node in selection["nodes"]]
        root_cap = self._registry["caps"]["traverseRootsMax"]
        selection_incomplete = bool(
            selection["page"].get("nextCursor")
            or selection["page"].get("truncated")
            or len(root_ids) > root_cap
        )
        if selection_incomplete and fail_on.get("truncation", False):
            raise ReaderError(
                "RESULT_TRUNCATED",
                "The composed root selection exceeded its bounded traversal capacity.",
                {
                    "selectedRootCount": len(root_ids),
                    "rootLimit": root_cap,
                    "selectionComplete": False,
                },
            )
        if (
            selection["validation"]["state"] != "pass"
            and fail_on.get("validation", False)
        ):
            raise ReaderError(
                "VALIDATION_FAILED",
                "Composed root selection validation failed.",
                {"validation": selection["validation"]},
            )

        selection_receipt = {
            "totalCount": selection["page"].get("totalCount"),
            "selectedRootCount": len(root_ids),
            "complete": not selection_incomplete,
            "validationState": selection["validation"]["state"],
            "queryFingerprint": selection["query"].get("queryFingerprint"),
        }
        if not root_ids:
            result = {
                "nodes": [],
                "edges": [],
                "boundaryNodes": [],
                "page": {
                    "totalCount": 0,
                    "returnedCount": 0,
                    "hasMore": False,
                    "nextCursor": None,
                    "truncated": False,
                    "resultsComplete": True,
                    "continuationRequired": False,
                    "responseTruncated": False,
                },
                "validation": selection["validation"],
                "watermark": selection["watermark"],
                "query": {
                    **dict(query_echo),
                    "mode": "composed-v1",
                    "selection": selection_receipt,
                    "resolvedRoots": [],
                    "failOn": dict(fail_on),
                    "maxCustomFieldsDepth": max_custom_fields_depth,
                },
            }
            result["query"]["queryFingerprint"] = self._stable_fingerprint(
                {
                    "query": result["query"],
                    "registryHash": self._registry_hash,
                    "schemaFingerprint": result["watermark"]["schemaFingerprint"],
                }
            )
            return result

        traversal = self.traverse_graph(
            {
                "workspacePath": workspace_path,
                "maxCustomFieldsDepth": max_custom_fields_depth,
                "roots": root_ids[:root_cap],
                **dict(traverse),
                "failOn": {
                    "truncation": bool(fail_on.get("truncation", False)),
                    "validation": bool(fail_on.get("validation", False)),
                },
            },
            selected_root_ids=frozenset(root_ids[:root_cap]),
        )
        traversal["query"] = {
            **dict(query_echo),
            "mode": "composed-v1",
            "selection": selection_receipt,
            "resolvedRoots": traversal["query"]["resolvedRoots"],
            "membership": traversal["query"]["membership"],
            "expand": traversal["query"]["expand"],
            "nodeWhere": traversal["query"]["nodeWhere"],
            "limits": traversal["query"]["limits"],
            "failOn": dict(fail_on),
            "maxCustomFieldsDepth": max_custom_fields_depth,
        }
        traversal["query"]["queryFingerprint"] = self._stable_fingerprint(
            {
                "query": traversal["query"],
                "schemaAdapter": SCHEMA_ADAPTER,
                "schemaFingerprint": traversal["watermark"]["schemaFingerprint"],
                "registryVersion": self._registry["version"],
                "registryHash": self._registry_hash,
            }
        )
        traversal["watermark"]["durationMs"] = round(
            (time.perf_counter() - started) * 1000,
            2,
        )
        fitted = self._fit_graph_result(traversal)
        if fitted["page"]["truncated"] and fail_on.get("truncation", False):
            raise ReaderError("RESULT_TRUNCATED", "The composed graph response was truncated.")
        if fitted["validation"]["state"] != "pass" and fail_on.get("validation", False):
            raise ReaderError(
                "VALIDATION_FAILED",
                "Composed traversal validation failed.",
                {"validation": fitted["validation"]},
            )
        return fitted

    def _dispatch_eligible_work(
        self,
        workspace_path: str,
        query_echo: Mapping[str, Any],
        started: float,
        *,
        scope: WorkspaceScope,
        paginate: bool = False,
        cursor: Any = None,
        max_receipts: int = 500,
        max_edges: int = 1_000,
    ) -> dict[str, Any]:
        """Resolve one deterministic, fail-closed dispatch candidate set."""
        policy = self._registry["dispatchPolicy"]
        posture = self._registry["dispatchPosture"]
        posture_signals = posture["signals"]
        posture_fingerprint = self._stable_fingerprint(posture)
        evidence_mapping = self._registry["dispatchEvidence"]
        evidence_mapping_fingerprint = self._stable_fingerprint(evidence_mapping)
        scope_policy = resolve_dispatch_scope_policy(
            query_echo.get("expanded", {}),
            self._registry,
        )
        fail_on = resolve_dispatch_fail_on_policy(
            query_echo.get("expanded", {}),
        )
        scope_policy_fingerprint = self._stable_fingerprint(scope_policy)
        currentness_sources: list[dict[str, Any]] = []
        for signal, value_type, constraint in (
            ("currentRevision", "string", "equals packetRevision"),
            ("isCurrentRevision", "boolean", "true"),
        ):
            for source in evidence_mapping[signal]["sources"]:
                currentness_sources.append({
                    "logicalEvidence": signal,
                    "type": value_type,
                    "constraint": constraint,
                    **copy.deepcopy(source),
                })
        accepted_logical_sources = {
            "revision-currentness": currentness_sources,
        }
        saved = query_echo["savedQuery"]
        params = dict(saved.get("params", {}))
        launch_keys = [str(value) for value in params.get("launchKeys", [])]
        root_keys = [str(value) for value in params.get("rootKeys", [])]
        if launch_keys and root_keys:
            raise ReaderError(
                "SAVED_QUERY_PARAMS_INVALID",
                "launchKeys and rootKeys cannot be combined.",
            )
        requested_root_keys = root_keys or launch_keys
        root_key_parameter = "rootKeys" if root_keys else "launchKeys" if launch_keys else None
        include_unscoped = bool(params.get("includeUnscoped", False))
        role_id = params.get("roleId")
        if include_unscoped and not policy["admittedUnscopedTypes"]:
            raise ReaderError(
                "UNSCOPED_WORK_NOT_CONFIGURED",
                "includeUnscoped requires at least one dispatchPolicy.admittedUnscopedTypes entry.",
                {
                    "includeUnscoped": True,
                    "admittedUnscopedTypes": [],
                },
            )
        try:
            with self._connect() as connection:
                fingerprint = self._validate_schema(connection)
                schema_discovery = self._schema_discovery(workspace_path, connection)
                rows = self._graph_rows(connection, scope)
        except ReaderError:
            raise
        except sqlite3.OperationalError:
            raise ReaderError(
                "DATABASE_READ_FAILED",
                "The Nimbalyst tracker database could not be queried safely.",
            ) from None

        item_rows = [row for row in rows if row["type"] != "timeline-link"]
        link_db_rows = [row for row in rows if row["type"] == "timeline-link"]
        items: list[dict[str, Any]] = []
        fields_by_id: dict[str, dict[str, Any]] = {}
        aliases = self._graph_aliases(item_rows, scope)
        for row in item_rows:
            fields = self._graph_fields(row, aliases)
            item = self._timeline_item(row, fields)
            item.update(scope.describe(row))
            item["type"] = item["primaryType"]
            item["archived"] = bool(row["archived"])
            items.append(item)
            fields_by_id[item["id"]] = fields
        items_by_id = {item["id"]: item for item in items}
        link_rows = [
            (row, self._graph_fields(row, aliases))
            for row in link_db_rows
        ]
        edges, normalization_findings = self._normalized_relationships(
            items,
            fields_by_id,
            link_rows,
            scope,
        )
        live_edges = [
            edge for edge in edges
            if edge.get("state") not in {"retired", "unknown"}
        ]
        evidence_edges_by_item: dict[str, list[dict[str, Any]]] = {}
        for edge in live_edges:
            evidence_edges_by_item.setdefault(str(edge["sourceId"]), []).append(edge)
            evidence_edges_by_item.setdefault(str(edge["targetId"]), []).append(edge)
        for values in evidence_edges_by_item.values():
            values.sort(key=lambda edge: str(edge["id"]))
        evidence_by_item: dict[str, dict[str, dict[str, Any]]] = {}

        def dispatch_evidence(item_id: str) -> dict[str, dict[str, Any]]:
            if item_id not in evidence_by_item:
                evidence_by_item[item_id] = self._resolve_dispatch_evidence(
                    item_id,
                    fields_by_id[item_id],
                    evidence_edges_by_item.get(item_id, []),
                    evidence_mapping,
                )
            return evidence_by_item[item_id]

        configured_root_types = {
            str(value).casefold() for value in scope_policy["rootTypes"]
        }
        eligible_roots = [
            item for item in items
            if not item.get("archived")
            and str(item.get("primaryType") or "").casefold() in configured_root_types
            and str(dispatch_evidence(item["id"])["workflow"]["value"] or "").casefold()
            in {value.casefold() for value in policy["eligibleLaunchStatuses"]}
        ]
        roots_by_key: dict[str, list[dict[str, Any]]] = {}
        for root in eligible_roots:
            for key in (root.get("id"), root.get("issueKey"), root.get("launchKey")):
                normalized_key = str(key or "").strip()
                if normalized_key:
                    roots_by_key.setdefault(normalized_key.casefold(), []).append(root)
        selected_root_ids: set[str] = set()
        for raw_key in requested_root_keys:
            matches_by_id = {
                str(item["id"]): item
                for item in roots_by_key.get(raw_key.casefold(), [])
            }
            matches = [matches_by_id[key] for key in sorted(matches_by_id)]
            if not matches:
                raise ReaderError(
                    "ROOT_NOT_FOUND",
                    "A configured dispatch root was not found or is not eligible.",
                    {"root": raw_key},
                )
            if len(matches) > 1:
                raise ReaderError(
                    "ROOT_AMBIGUOUS",
                    "A configured dispatch root matched more than one eligible item.",
                    {"root": raw_key},
                )
            selected_root_ids.add(matches[0]["id"])
        if not requested_root_keys:
            if scope_policy["implicitRootSelection"] == "require-explicit":
                raise ReaderError(
                    "DISPATCH_ROOTS_REQUIRED",
                    "The effective dispatch scope policy requires explicit root keys.",
                    {"acceptedParameter": "rootKeys"},
                )
            selected_root_ids = {item["id"] for item in eligible_roots}

        mechanism_by_edge: dict[str, dict[str, Any]] = {}
        adjacency: dict[str, list[tuple[dict[str, Any], str, dict[str, Any]]]] = {}
        for edge in live_edges:
            if edge.get("state") != "active":
                continue
            matched: list[dict[str, Any]] = []
            for mechanism in scope_policy["mechanisms"]:
                if edge.get("relationshipType") != mechanism["relationshipType"]:
                    continue
                if "scopeRoles" in mechanism and edge.get("scopeRole") not in mechanism["scopeRoles"]:
                    continue
                if "contributionRoles" in mechanism and edge.get("contributionRole") not in mechanism["contributionRoles"]:
                    continue
                matched.append(mechanism)
            if len(matched) > 1:
                raise ReaderError(
                    "DISPATCH_SCOPE_AMBIGUOUS",
                    "A relationship matches more than one configured dispatch scope mechanism.",
                    {
                        "relationshipId": edge["id"],
                        "mechanismIds": sorted(value["id"] for value in matched),
                    },
                )
            if not matched:
                continue
            mechanism = matched[0]
            mechanism_by_edge[str(edge["id"])] = mechanism
            if mechanism["direction"] == "outgoing":
                current_id, next_id = str(edge["sourceId"]), str(edge["targetId"])
            else:
                current_id, next_id = str(edge["targetId"]), str(edge["sourceId"])
            adjacency.setdefault(current_id, []).append((edge, next_id, mechanism))
        for values in adjacency.values():
            values.sort(key=lambda value: (str(value[0]["id"]), value[2]["id"]))

        def ancestry(
            item_id: str,
            *,
            include_fallback: bool,
        ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, dict[str, Any]]]:
            ancestry_edges: dict[str, dict[str, Any]] = {}
            ancestry_nodes: dict[str, dict[str, Any]] = {}
            ancestry_mechanisms: dict[str, dict[str, Any]] = {}
            frontier = [item_id]
            seen = {item_id}
            for _depth in range(scope_policy["ancestryDepth"]):
                next_frontier: list[str] = []
                for current_id in sorted(frontier):
                    for edge, next_id, mechanism in adjacency.get(current_id, []):
                        if mechanism["authority"] == "fallback" and not include_fallback:
                            continue
                        target = items_by_id.get(next_id)
                        if target is None or target.get("archived"):
                            ancestry_edges[edge["id"]] = edge
                            ancestry_mechanisms[edge["id"]] = mechanism
                            continue
                        ancestry_edges[edge["id"]] = edge
                        ancestry_mechanisms[edge["id"]] = mechanism
                        ancestry_nodes[next_id] = target
                        if next_id not in seen:
                            seen.add(next_id)
                            next_frontier.append(next_id)
                frontier = next_frontier
                if not frontier:
                    break
            return (
                [ancestry_nodes[key] for key in sorted(ancestry_nodes)],
                [ancestry_edges[key] for key in sorted(ancestry_edges)],
                ancestry_mechanisms,
            )

        dispatch_types = set(policy["dispatchableTypes"])
        source_items = [
            item for item in items
            if item.get("primaryType") in dispatch_types
        ]
        selected_relationships: dict[str, dict[str, Any]] = {}
        validation_item_ids: set[str] = set()
        receipts: list[dict[str, Any]] = []
        pre_admission_exclusions: list[dict[str, Any]] = []
        incomplete: list[dict[str, Any]] = []
        role_definition = (
            self._registry.get("roles", {}).get(str(role_id), {})
        )
        role_aliases = {
            alias.casefold()
            for alias in role_definition.get("ownerAliases", [])
        }
        role_attention_tags = {
            tag.casefold()
            for tag in role_definition.get("attentionTags", [])
        }
        hard_dependencies_by_source: dict[str, list[dict[str, Any]]] = {}
        for edge in live_edges:
            if (
                edge.get("relationshipType") == "depends-on"
                and edge.get("hardness") == "hard-serial"
            ):
                hard_dependencies_by_source.setdefault(edge["sourceId"], []).append(edge)
        for item in sorted(source_items, key=lambda value: value["id"]):
            fields = fields_by_id[item["id"]]
            evidence = dispatch_evidence(item["id"])
            authoritative_nodes, authoritative_edges, authoritative_mechanisms = ancestry(
                item["id"],
                include_fallback=False,
            )
            authoritative_scoped = (
                item["id"] in selected_root_ids
                or any(node["id"] in selected_root_ids for node in authoritative_nodes)
            )
            if authoritative_scoped:
                ancestry_nodes = authoritative_nodes
                ancestry_edges = authoritative_edges
                ancestry_mechanisms = authoritative_mechanisms
                scope_authority = "authoritative"
            else:
                ancestry_nodes, ancestry_edges, ancestry_mechanisms = ancestry(
                    item["id"],
                    include_fallback=True,
                )
                scope_authority = (
                    "fallback"
                    if item["id"] in selected_root_ids
                    or any(node["id"] in selected_root_ids for node in ancestry_nodes)
                    else "none"
                )
            roots = [
                node for node in ancestry_nodes
                if node["id"] in {root["id"] for root in eligible_roots}
            ]
            launches = [
                node for node in ancestry_nodes
                if node.get("primaryType") == "launch"
            ]
            milestones = [
                node for node in ancestry_nodes
                if node.get("primaryType") == "milestone"
            ]
            trains = [
                node for node in ancestry_nodes
                if node.get("primaryType") == "train"
            ]
            scoped_to_selected = (
                item["id"] in selected_root_ids
                or any(node["id"] in selected_root_ids for node in ancestry_nodes)
            )
            has_configured_scope = bool(roots) or item["id"] in {
                root["id"] for root in eligible_roots
            }
            unscoped_admitted = (
                include_unscoped
                and item["primaryType"] in policy["admittedUnscopedTypes"]
                and not has_configured_scope
            )
            admission_reasons: list[str] = []
            if item.get("archived"):
                admission_reasons.append("archived")
            if str(evidence["workflow"]["value"] or "").casefold() not in {
                value.casefold() for value in policy["readyStatuses"]
            }:
                admission_reasons.append("workflow-not-dispatch-ready")
            item_tags = {
                str(tag).strip().casefold()
                for tag in item.get("tags", [])
                if isinstance(tag, str) and tag.strip()
            }
            role_matches = (
                str(item.get("ownerLabel") or "").casefold() in role_aliases
                or bool(item_tags.intersection(role_attention_tags))
            )
            if role_id and not role_matches:
                admission_reasons.append("role-mismatch")
            if not scoped_to_selected and not unscoped_admitted:
                admission_reasons.append("scope-not-admitted")
            if admission_reasons:
                pre_admission_exclusions.append({
                    "itemId": item["id"],
                    "issueKey": item.get("issueKey"),
                    "reasons": sorted(set(admission_reasons)),
                })
                continue

            packet_revision = evidence["packetRevision"]["value"]
            current_revision = evidence["currentRevision"]["value"]
            is_current = evidence["isCurrentRevision"]["value"]
            qa_revision = evidence["qaEvidenceRevision"]["value"]
            qa_status = evidence["qaStatus"]["value"]
            hold_state = evidence["holdState"]["value"]
            database_route = evidence["databaseRouteState"]["value"]
            custody_state = evidence["custodyState"]["value"]
            survivor_state = evidence["survivorState"]["value"]
            collision_state = evidence["collisionState"]["value"]
            execution_constraint = evidence["executionConstraint"]["value"]
            failure_state = evidence["failureState"]["value"]
            superseded_by = evidence["supersededBy"]["value"]
            database_bearing = evidence["databaseBearing"]["value"]
            database_route_rule = posture_signals["databaseRouteState"]
            database_route_required = (
                database_route_rule["classification"] == "required"
                or (
                    database_route_rule["classification"] == "conditional-required"
                    and database_bearing is True
                )
            )
            signal_values = {
                "packetRevision": packet_revision,
                "revisionCurrentness": (
                    True
                    if is_current is True
                    else packet_revision == current_revision
                    if packet_revision is not None and current_revision is not None
                    else None
                ),
                "qaEvidenceRevision": qa_revision,
                "qaStatus": qa_status,
                "holdState": hold_state,
                "databaseRouteState": database_route,
                "custodyState": custody_state,
                "survivorState": survivor_state,
                "collisionState": collision_state,
                "executionConstraint": execution_constraint,
                "failureState": failure_state,
                "supersededBy": superseded_by,
            }
            signal_posture: dict[str, dict[str, Any]] = {}
            for signal in sorted(posture_signals):
                rule = posture_signals[signal]
                classification = rule["classification"]
                active = not (
                    classification == "conditional-required"
                    and database_bearing is not True
                )
                source_evidence = (
                    evidence[signal]
                    if signal in evidence
                    else {
                        "value": signal_values[signal],
                        "source": {
                            "kind": "logical",
                            "signals": ["currentRevision", "isCurrentRevision"],
                        },
                    }
                )
                signal_posture[signal] = {
                    "classification": classification,
                    "disposition": "advisory" if classification == "advisory" else "admission",
                    "active": active,
                    "value": source_evidence["value"],
                    "source": copy.deepcopy(source_evidence["source"]),
                    **(
                        {
                            "condition": {
                                **copy.deepcopy(rule["condition"]),
                                "matched": database_bearing is True,
                                "evidence": copy.deepcopy(evidence["databaseBearing"]),
                            }
                        }
                        if classification == "conditional-required"
                        else {}
                    ),
                }
            reasons: list[str] = []
            if (
                posture_signals["packetRevision"]["classification"] == "required"
                and packet_revision is None
            ):
                reasons.append("packet-revision-missing")
            if (
                posture_signals["revisionCurrentness"]["classification"] == "required"
                and not (
                    is_current is True
                    or (
                        packet_revision is not None
                        and current_revision is not None
                        and packet_revision == current_revision
                    )
                )
            ):
                reasons.append("packet-not-current-revision")
            if posture_signals["qaEvidenceRevision"]["classification"] == "required":
                if qa_revision is None:
                    reasons.append("qa-evidence-revision-missing")
                elif packet_revision is not None and qa_revision != packet_revision:
                    reasons.append("qa-evidence-revision-mismatch")
            if str(qa_status or "").casefold() not in {
                value.casefold() for value in policy["qaPassStatuses"]
            }:
                reasons.append("qa-not-passed")
            hold_is_clear = str(hold_state or "").casefold() in {
                value.casefold() for value in policy["clearHoldStates"]
            }
            hold_classification = posture_signals["holdState"]["classification"]
            if (
                (hold_classification == "required" and not hold_is_clear)
                or (
                    hold_classification == "positive-blocker"
                    and hold_state is not None
                    and not hold_is_clear
                )
            ):
                reasons.append("hold-not-clear")
            if (
                posture_signals["executionConstraint"]["classification"] == "positive-blocker"
                and execution_constraint in {"blocked", "paused", "waiting"}
            ):
                reasons.append(f"execution-{execution_constraint}")
            if database_route_required and str(database_route or "").casefold() not in {
                value.casefold() for value in policy["admissibleDatabaseRoutes"]
            }:
                reasons.append("database-route-inadmissible")
            if (
                posture_signals["custodyState"]["classification"] == "required"
                and str(custody_state or "").casefold() not in {
                value.casefold() for value in policy["clearCustodyStates"]
                }
            ):
                reasons.append("custody-conflict-or-unknown")
            if (
                posture_signals["survivorState"]["classification"] == "required"
                and str(survivor_state or "").casefold() not in {
                value.casefold() for value in policy["survivorStates"]
                }
            ):
                reasons.append("survivor-state-ineligible")
            if (
                posture_signals["collisionState"]["classification"] == "required"
                and str(collision_state or "").casefold() not in {
                value.casefold() for value in policy["clearCollisionStates"]
                }
            ):
                reasons.append("collision-or-overlap")
            if failure_state and failure_state.casefold() not in {"clear", "none", "passed"}:
                reasons.append("failure-present")
            if superseded_by:
                reasons.append("superseded")
            dependencies = sorted(
                hard_dependencies_by_source.get(item["id"], []),
                key=lambda edge: edge["id"],
            )
            if any(edge.get("state") in {"active", "blocked"} for edge in dependencies):
                reasons.append("hard-dependency-unsatisfied")

            evidence_required = True
            required_signals = {
                signal
                for signal, rule in posture_signals.items()
                if rule["classification"] == "required"
            }
            if database_route_required:
                required_signals.add("databaseRouteState")
            missing_fields = sorted(
                signal
                for signal in required_signals
                if signal != "revisionCurrentness" and signal_values[signal] is None
            )
            missing_signals = list(missing_fields)
            if (
                "revisionCurrentness" in required_signals
                and signal_values["revisionCurrentness"] is None
            ):
                missing_signals.append("revision-currentness")
            if evidence_required and missing_signals:
                incomplete_receipt = {
                    "itemId": item["id"],
                    "issueKey": item.get("issueKey"),
                    "missingFields": missing_fields,
                    "missingLogicalSignals": sorted(missing_signals),
                }
                if "revision-currentness" in missing_signals:
                    incomplete_receipt["acceptedSources"] = accepted_logical_sources
                    if fields.get("revisionCurrentness") is not None:
                        incomplete_receipt["unacceptedFieldsPresent"] = [
                            "revisionCurrentness"
                        ]
                incomplete.append(incomplete_receipt)
            if evidence_required:
                validation_item_ids.add(item["id"])
                for edge in [*ancestry_edges, *dependencies]:
                    target = items_by_id.get(edge["targetId"])
                    if target is None or target.get("archived"):
                        raise ReaderError(
                            "UNRESOLVED_EDGE",
                            "A selected dispatch relationship has an unavailable endpoint.",
                            {
                                "relationshipId": edge["id"],
                                "endpointId": edge["targetId"],
                            },
                        )
                    selected_relationships[edge["id"]] = edge
            relationship_ids = sorted(edge["id"] for edge in ancestry_edges)
            scope_fingerprint = self._stable_fingerprint(
                {
                    "itemId": item["id"],
                    "relationshipIds": relationship_ids,
                    "resolvedRootIds": sorted(selected_root_ids),
                    "includeUnscoped": include_unscoped,
                    "scopePolicyFingerprint": scope_policy_fingerprint,
                }
            )
            receipt = {
                "itemId": item["id"],
                "issueKey": item.get("issueKey"),
                "included": not reasons,
                "evidence": evidence,
                "packetRevision": packet_revision,
                "qaEvidenceRevision": qa_revision,
                "ancestry": {
                    "roots": self._dispatch_ancestry_rows(roots, ancestry_edges, ancestry_mechanisms),
                    "launches": self._dispatch_ancestry_rows(launches, ancestry_edges, ancestry_mechanisms),
                    "milestones": self._dispatch_ancestry_rows(milestones, ancestry_edges, ancestry_mechanisms),
                    "trains": self._dispatch_ancestry_rows(trains, ancestry_edges, ancestry_mechanisms),
                },
                "scopeAuthority": scope_authority,
                "scopeMechanismIds": sorted({
                    mechanism["id"] for mechanism in ancestry_mechanisms.values()
                }),
                "dependencyEvidence": [
                    {
                        "relationshipId": edge["id"],
                        "targetId": edge["targetId"],
                        "state": edge.get("state"),
                        "clearingCondition": edge.get("clearingCondition"),
                        "cleared": edge.get("state") == "cleared",
                    }
                    for edge in dependencies
                ],
                "holdState": hold_state,
                "databaseRouteState": database_route,
                "custody": {
                    "state": custody_state,
                    "pullRequest": fields.get("pullRequestCustody"),
                    "session": fields.get("sessionCustody"),
                    "worktree": fields.get("worktreeCustody"),
                },
                "survivorState": survivor_state,
                "collisionState": collision_state,
                "signalPosture": signal_posture,
                "evidenceCompleteness": {
                    "state": "incomplete" if missing_signals else "complete",
                    "missingFields": missing_fields,
                    "missingLogicalSignals": sorted(missing_signals),
                },
                "scopeFingerprint": scope_fingerprint,
                "eligibilityReasons": ["eligible"] if not reasons else [],
                "exclusionReasons": sorted(set(reasons)),
                "frontier": {
                    "branch": self._bounded_string(fields.get("branch"), 500),
                    "train": self._bounded_string(fields.get("train"), 200),
                },
            }
            receipts.append(receipt)

        for edge in live_edges:
            if (
                edge.get("relationshipType") == "precedes"
                and edge.get("state") == "active"
                and edge.get("sourceId") in validation_item_ids
                and edge.get("targetId") in validation_item_ids
            ):
                selected_relationships[edge["id"]] = edge
        selected_edge_list = [
            selected_relationships[key] for key in sorted(selected_relationships)
        ]

        # Validate selected roots against the configured authoritative graph,
        # independently of which dispatchable rows reached detailed receipts.
        # Fallback mechanisms remain available for migration but do not make
        # historical relationships authoritative when the current graph exists.
        incoming_authority: dict[str, list[tuple[dict[str, Any], str]]] = {}
        for edge in live_edges:
            mechanism = mechanism_by_edge.get(str(edge["id"]))
            if mechanism is None or mechanism["authority"] != "authoritative":
                continue
            if mechanism["direction"] == "outgoing":
                container_id, member_id = str(edge["targetId"]), str(edge["sourceId"])
            else:
                container_id, member_id = str(edge["sourceId"]), str(edge["targetId"])
            incoming_authority.setdefault(container_id, []).append((edge, member_id))
        for values in incoming_authority.values():
            values.sort(key=lambda value: str(value[0]["id"]))
        launch_validation_relationships: dict[str, dict[str, Any]] = {}
        validation_frontier = [(root_id, 0) for root_id in sorted(selected_root_ids)]
        inspected_validation_nodes: set[str] = set()
        while validation_frontier:
            container_id, depth = validation_frontier.pop(0)
            if container_id in inspected_validation_nodes:
                continue
            inspected_validation_nodes.add(container_id)
            if depth >= scope_policy["ancestryDepth"]:
                continue
            for edge, member_id in incoming_authority.get(container_id, []):
                for endpoint_id in (str(edge["sourceId"]), str(edge["targetId"])):
                    endpoint = items_by_id.get(endpoint_id)
                    if endpoint is None or endpoint.get("archived"):
                        raise ReaderError(
                            "UNRESOLVED_EDGE",
                            "A configured authoritative scope relationship has an unavailable endpoint.",
                            {
                                "relationshipId": edge["id"],
                                "endpointId": endpoint_id,
                                "resolvedRoots": sorted(selected_root_ids),
                            },
                        )
                launch_validation_relationships[str(edge["id"])] = edge
                if member_id not in inspected_validation_nodes:
                    validation_frontier.append((member_id, depth + 1))
            validation_frontier.sort(key=lambda value: (value[1], value[0]))
        launch_validation_edge_list = [
            launch_validation_relationships[key]
            for key in sorted(launch_validation_relationships)
        ]
        selected_item_ids = {
            receipt["itemId"] for receipt in receipts
        } | {
            endpoint
            for edge in selected_edge_list
            for endpoint in (edge["sourceId"], edge["targetId"])
        }
        validation_relationships = {
            **selected_relationships,
            **launch_validation_relationships,
        }
        validation_root_ids = selected_root_ids
        validation_node_ids = validation_item_ids | validation_root_ids | {
            endpoint
            for edge in selected_edge_list
            for endpoint in (edge["sourceId"], edge["targetId"])
        }
        scoped_normalization_findings = [
            finding for finding in normalization_findings
            if set(finding.get("relationshipIds", [])).intersection(validation_relationships)
            or (finding["code"] == "ambiguous-relationship-key"
                and validation_node_ids.intersection(finding["itemIds"]))
        ]
        selected_nodes = [
            items_by_id[item_id]
            for item_id in sorted(validation_node_ids)
            if item_id in items_by_id
        ]
        launch_validation_node_ids = validation_root_ids | {
            endpoint
            for edge in launch_validation_edge_list
            for endpoint in (edge["sourceId"], edge["targetId"])
        }
        launch_validation_nodes = [
            items_by_id[item_id]
            for item_id in sorted(launch_validation_node_ids)
            if item_id in items_by_id
        ]
        validation_edge_list = [
            validation_relationships[key]
            for key in sorted(validation_relationships)
        ]
        findings = [
            *self._registry_findings(),
            *self._schema_discovery_findings(schema_discovery),
            *scoped_normalization_findings,
            *self._semantic_duplicate_findings(validation_edge_list),
            *self._validate_timeline(selected_nodes, selected_edge_list),
            *(
                self._launch_findings(
                    launch_validation_nodes,
                    launch_validation_edge_list,
                )
                if any(
                    mechanism["authority"] == "authoritative"
                    and mechanism["relationshipType"] == "part-of-launch"
                    for mechanism in scope_policy["mechanisms"]
                )
                else []
            ),
            *self._dispatch_topology_findings(receipts, selected_edge_list),
        ]
        validation = self._validation_block(findings)
        admission_reason_counts: dict[str, int] = {}
        for exclusion in pre_admission_exclusions:
            for reason in exclusion["reasons"]:
                admission_reason_counts[reason] = admission_reason_counts.get(reason, 0) + 1
        admission_receipt = {
            "sourceDispatchableCount": len(source_items),
            "detailedInspectionCount": len(receipts),
            "incompleteEvidenceCount": len(incomplete),
            "preAdmissionExcludedCount": len(pre_admission_exclusions),
            "preAdmissionReasonCounts": dict(sorted(admission_reason_counts.items())),
            "preAdmissionFingerprint": self._stable_fingerprint(pre_admission_exclusions),
            "rule": (
                "Detailed receipts are materialized only after workflow, role, "
                "scope, and archive admission."
            ),
        }
        query_receipt = {
            **query_echo,
            "expandedParameters": {
                "roleId": role_id,
                "launchKeys": launch_keys,
                "rootKeys": root_keys,
                "includeUnscoped": include_unscoped,
                "maxCustomFieldsDepth": self._custom_fields_max_depth,
            },
            "resolvedRoots": sorted(selected_root_ids),
            "boundaryRules": {
                "ancestryDepth": scope_policy["ancestryDepth"],
                "retiredRelationshipsExcluded": True,
                "archivedRecordsExcluded": True,
            },
            "scopePolicy": {
                **copy.deepcopy(scope_policy),
                "fingerprint": scope_policy_fingerprint,
                "rootKeyParameter": root_key_parameter,
                "rootIdentifierFields": ["id", "issueKey", "launchKey"],
            },
            "evidenceMapping": {
                "fingerprint": evidence_mapping_fingerprint,
                "signals": sorted(evidence_mapping),
                "acceptedLogicalSources": accepted_logical_sources,
            },
            "dispatchPosture": {
                "version": posture["version"],
                "signals": copy.deepcopy(posture_signals),
                "fingerprint": posture_fingerprint,
            },
            "pagination": {"cursor": None, "truncated": False},
            "failOn": fail_on,
            "unresolvedEvidenceDisposition": (
                "terminal" if fail_on["unresolvedEvidence"] else "exclude-row"
            ),
        }
        query_receipt["queryFingerprint"] = self._stable_fingerprint(
            {
                "savedQuery": query_receipt["savedQuery"],
                "expandedParameters": query_receipt["expandedParameters"],
                "resolvedRoots": query_receipt["resolvedRoots"],
                "boundaryRules": query_receipt["boundaryRules"],
                "evidenceMapping": query_receipt["evidenceMapping"],
                "dispatchPosture": query_receipt["dispatchPosture"],
                "schemaAdapter": SCHEMA_ADAPTER,
                "schemaFingerprint": fingerprint,
                "registryVersion": self._registry["version"],
                "registryHash": self._registry_hash,
                "sourceItemCount": len(item_rows),
                "sourceRelationshipCount": len(link_db_rows),
                "preAdmissionFingerprint": admission_receipt["preAdmissionFingerprint"],
            }
        )
        watermark = self._watermark(
            fingerprint,
            len(item_rows),
            len(link_db_rows),
            started,
            schema_discovery,
        )
        terminal_receipt = {
            "savedQuery": query_receipt["savedQuery"],
            "queryFingerprint": query_receipt["queryFingerprint"],
            "resolvedRoots": query_receipt["resolvedRoots"],
            "page": {
                "hasMore": False,
                "nextCursor": None,
                "truncated": False,
                "resultsComplete": True,
                "continuationRequired": False,
                "responseTruncated": False,
            },
            "validation": validation,
            "watermark": watermark,
            "candidates": [],
            "admission": admission_receipt,
        }
        if validation["state"] != "pass":
            raise ReaderError(
                "VALIDATION_FAILED",
                "Dispatch eligibility validation did not pass; no candidates or totals are trustworthy.",
                {"receipt": terminal_receipt},
            )
        if incomplete and fail_on["unresolvedEvidence"]:
            terminal_receipt["incompleteEvidence"] = incomplete
            raise ReaderError(
                "DISPATCH_EVIDENCE_INCOMPLETE",
                "Required dispatch evidence is incomplete; no candidates or totals are trustworthy.",
                {"receipt": terminal_receipt},
            )

        included_receipts = [
            receipt for receipt in receipts if receipt["included"]
        ]
        ordered_ids = self._dispatch_order(
            included_receipts,
            selected_edge_list,
            fields_by_id,
            items_by_id,
        )
        receipt_by_id = {receipt["itemId"]: receipt for receipt in receipts}
        nodes = [self._public_graph_item(items_by_id[item_id]) for item_id in ordered_ids]
        boundary_ids = sorted(
            selected_item_ids - {receipt["itemId"] for receipt in receipts}
        )
        launch_totals: dict[str, int] = {}
        for receipt in included_receipts:
            launch_ids = [
                entry["id"] for entry in receipt["ancestry"]["launches"]
            ]
            key = launch_ids[0] if launch_ids else "unscoped"
            launch_totals[key] = launch_totals.get(key, 0) + 1
        receipt_stream = [
            receipt_by_id[item_id]
            for item_id in ordered_ids
        ] + sorted(
            [
                receipt for receipt in receipts
                if not receipt["included"]
            ],
            key=lambda receipt: (
                str(receipt.get("issueKey") or ""),
                receipt["itemId"],
            ),
        )
        boundary_stream = [
            self._public_graph_item(items_by_id[item_id])
            for item_id in boundary_ids
            if item_id in items_by_id
        ]
        result_fingerprint = self._stable_fingerprint({
            "queryFingerprint": query_receipt["queryFingerprint"],
            "nodes": nodes,
            "receipts": receipt_stream,
            "boundaryNodes": boundary_stream,
            "edges": selected_edge_list,
        })
        query_receipt["resultFingerprint"] = result_fingerprint
        result_base = {
            "launchTotals": dict(sorted(launch_totals.items())),
            "admission": admission_receipt,
            "validation": validation,
            "watermark": watermark,
            "query": query_receipt,
        }
        if paginate:
            return self._fit_paginated_dispatch_result(
                result_base,
                receipt_stream,
                {node["id"]: node for node in nodes},
                boundary_stream,
                selected_edge_list,
                cursor,
                max_receipts,
                max_edges,
                len(source_items),
                len(pre_admission_exclusions),
                result_fingerprint,
            )

        result = {
            "nodes": nodes,
            "edges": selected_edge_list,
            "boundaryNodes": boundary_stream,
            "receipts": receipt_stream,
            "excluded": sorted(
                [
                    {
                        "itemId": receipt["itemId"],
                        "issueKey": receipt.get("issueKey"),
                        "exclusionReasons": receipt["exclusionReasons"],
                    }
                    for receipt in receipts
                    if not receipt["included"]
                ],
                key=lambda receipt: (
                    str(receipt.get("issueKey") or ""),
                    receipt["itemId"],
                ),
            ),
            "page": {
                "totalCount": len(nodes),
                "totalEdgeCount": len(selected_edge_list),
                "candidateCount": len(nodes),
                "inspectedCount": len(source_items),
                "detailedReceiptCount": len(receipts),
                "preAdmissionExcludedCount": len(pre_admission_exclusions),
                "returnedCount": len(nodes),
                "returnedReceiptCount": len(receipt_stream),
                "returnedBoundaryCount": len(boundary_stream),
                "returnedEdgeCount": len(selected_edge_list),
                "hasMore": False,
                "nextCursor": None,
                "truncated": False,
                "resultsComplete": True,
                "continuationRequired": False,
                "responseTruncated": False,
            },
            **result_base,
        }
        if self._json_size(result) > MAX_RESULT_BYTES:
            terminal_receipt["page"].update({
                "hasMore": False,
                "truncated": True,
                "resultsComplete": False,
                "continuationRequired": False,
                "responseTruncated": True,
            })
            terminal_receipt["recovery"] = {
                "paginate": True,
                "cursor": None,
            }
            raise ReaderError(
                "RESULT_TRUNCATED",
                "The complete dispatch response exceeded one safe page. Retry with paginate=true and follow every page.nextCursor.",
                {"receipt": terminal_receipt},
            )
        return result

    @staticmethod
    def _public_graph_item(item: Mapping[str, Any]) -> dict[str, Any]:
        return {
            key: copy.deepcopy(value)
            for key, value in item.items()
            if not key.startswith("_")
        }

    @staticmethod
    def _encode_dispatch_cursor(
        result_fingerprint: str,
        entity_offset: int,
        edge_offset: int,
    ) -> str:
        payload = {
            "v": 1,
            "k": "d1",
            "r": result_fingerprint,
            "o": entity_offset,
            "e": edge_offset,
        }
        return base64.urlsafe_b64encode(
            json.dumps(payload, separators=(",", ":")).encode("utf-8")
        ).decode("ascii").rstrip("=")

    @staticmethod
    def _decode_dispatch_cursor(
        raw: Any,
        result_fingerprint: str,
        entity_total: int,
        edge_total: int,
    ) -> tuple[int, int]:
        if raw is None:
            return 0, 0
        if not isinstance(raw, str):
            raise ReaderError("CURSOR_INVALID", "Dispatch cursor must be opaque text.")
        try:
            payload = json.loads(
                base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))
            )
        except (ValueError, UnicodeError, json.JSONDecodeError, binascii.Error):
            raise ReaderError("CURSOR_INVALID", "The dispatch cursor is invalid.") from None
        if (
            not isinstance(payload, Mapping)
            or payload.get("v") != 1
            or payload.get("k") != "d1"
            or payload.get("r") != result_fingerprint
            or isinstance(payload.get("o"), bool)
            or not isinstance(payload.get("o"), int)
            or isinstance(payload.get("e"), bool)
            or not isinstance(payload.get("e"), int)
            or not 0 <= payload["o"] <= entity_total
            or not 0 <= payload["e"] <= edge_total
            or (payload["o"] == entity_total and payload["e"] == edge_total)
        ):
            raise ReaderError(
                "CURSOR_INVALID",
                "The dispatch cursor does not match the current complete result.",
            )
        return payload["o"], payload["e"]

    def _fit_paginated_dispatch_result(
        self,
        result_base: Mapping[str, Any],
        receipt_stream: list[dict[str, Any]],
        candidate_by_id: Mapping[str, dict[str, Any]],
        boundary_stream: list[dict[str, Any]],
        edge_stream: list[dict[str, Any]],
        cursor: Any,
        max_entities: int,
        max_edges: int,
        inspected_count: int,
        pre_admission_excluded_count: int,
        result_fingerprint: str,
    ) -> dict[str, Any]:
        entity_stream: list[tuple[str, dict[str, Any]]] = [
            ("receipt", receipt) for receipt in receipt_stream
        ] + [("boundary", node) for node in boundary_stream]
        entity_offset, edge_offset = self._decode_dispatch_cursor(
            cursor,
            result_fingerprint,
            len(entity_stream),
            len(edge_stream),
        )
        page_entities = entity_stream[entity_offset:entity_offset + max_entities]
        page_edges = edge_stream[edge_offset:edge_offset + max_edges]
        response_truncated = False

        def materialize() -> dict[str, Any]:
            page_receipts = [
                value for kind, value in page_entities if kind == "receipt"
            ]
            page_boundaries = [
                value for kind, value in page_entities if kind == "boundary"
            ]
            page_nodes = [
                candidate_by_id[receipt["itemId"]]
                for receipt in page_receipts
                if receipt["included"]
            ]
            page_excluded = [
                {
                    "itemId": receipt["itemId"],
                    "issueKey": receipt.get("issueKey"),
                    "exclusionReasons": receipt["exclusionReasons"],
                }
                for receipt in page_receipts
                if not receipt["included"]
            ]
            next_entity_offset = entity_offset + len(page_entities)
            next_edge_offset = edge_offset + len(page_edges)
            continuation_required = (
                next_entity_offset < len(entity_stream)
                or next_edge_offset < len(edge_stream)
            )
            return {
                "nodes": page_nodes,
                "edges": page_edges,
                "boundaryNodes": page_boundaries,
                "receipts": page_receipts,
                "excluded": page_excluded,
                "page": {
                    "totalCount": len(candidate_by_id),
                    "totalEdgeCount": len(edge_stream),
                    "candidateCount": len(candidate_by_id),
                    "inspectedCount": inspected_count,
                    "detailedReceiptCount": len(receipt_stream),
                    "preAdmissionExcludedCount": pre_admission_excluded_count,
                    "returnedCount": len(page_nodes),
                    "returnedReceiptCount": len(page_receipts),
                    "returnedBoundaryCount": len(page_boundaries),
                    "returnedEdgeCount": len(page_edges),
                    "hasMore": continuation_required,
                    "nextCursor": (
                        self._encode_dispatch_cursor(
                            result_fingerprint,
                            next_entity_offset,
                            next_edge_offset,
                        )
                        if continuation_required
                        else None
                    ),
                    "truncated": continuation_required,
                    "resultsComplete": not continuation_required,
                    "continuationRequired": continuation_required,
                    "responseTruncated": response_truncated,
                },
                **copy.deepcopy(dict(result_base)),
            }

        result = materialize()
        while self._json_size(result) > MAX_RESULT_BYTES and (
            page_edges or page_entities
        ):
            response_truncated = True
            if page_edges:
                page_edges.pop()
            else:
                page_entities.pop()
            result = materialize()
        if self._json_size(result) > MAX_RESULT_BYTES or (
            not page_entities
            and not page_edges
            and (
                entity_offset < len(entity_stream)
                or edge_offset < len(edge_stream)
            )
        ):
            raise ReaderError(
                "RESPONSE_TOO_LARGE",
                "One dispatch entity cannot fit within the safe response limit.",
                {
                    "entityOffset": entity_offset,
                    "edgeOffset": edge_offset,
                    "resultFingerprint": result_fingerprint,
                },
            )
        return result

    def _resolve_dispatch_evidence(
        self,
        item_id: str,
        fields: Mapping[str, Any],
        incident_edges: list[Mapping[str, Any]],
        mapping: Mapping[str, Any],
    ) -> dict[str, dict[str, Any]]:
        """Resolve only allowlisted dispatch evidence sources with provenance."""
        tags = sorted(
            {
                value.strip()[:100]
                for value in fields.get("tags", [])
                if isinstance(value, str) and value.strip()
            },
            key=lambda value: (value.casefold(), value),
        ) if isinstance(fields.get("tags"), list) else []
        resolved: dict[str, dict[str, Any]] = {}
        for signal in sorted(mapping):
            sources = mapping[signal]["sources"]
            result: dict[str, Any] = {"value": None, "source": None}
            for source in sources:
                kind = source["kind"]
                if kind == "field":
                    raw = fields.get(source["field"])
                    value = (
                        raw if isinstance(raw, bool) else None
                    ) if signal in {"isCurrentRevision", "databaseBearing"} else self._bounded_string(raw, 200)
                    if value is not None:
                        result = {
                            "value": value,
                            "source": {"kind": "field", "field": source["field"]},
                        }
                        break
                elif kind == "tag":
                    match = next(
                        (tag for tag in tags if tag.casefold() == source["tag"].casefold()),
                        None,
                    )
                    if match is not None:
                        result = {
                            "value": source["value"],
                            "source": {"kind": "tag", "tag": match},
                        }
                        break
                elif kind == "tag-prefix":
                    prefix = source["prefix"]
                    match = next(
                        (
                            tag for tag in tags
                            if tag.casefold().startswith(prefix.casefold())
                            and self._bounded_string(tag[len(prefix):], 200) is not None
                        ),
                        None,
                    )
                    if match is not None:
                        result = {
                            "value": self._bounded_string(match[len(prefix):], 200),
                            "source": {
                                "kind": "tag-prefix",
                                "prefix": prefix,
                                "tag": match,
                            },
                        }
                        break
                elif kind == "relationship":
                    match = next(
                        (
                            edge for edge in incident_edges
                            if edge.get("relationshipType") == source["relationshipType"]
                            and edge.get("state") == source["state"]
                            and (
                                source["direction"] == "either"
                                or (
                                    source["direction"] == "outgoing"
                                    and edge.get("sourceId") == item_id
                                )
                                or (
                                    source["direction"] == "incoming"
                                    and edge.get("targetId") == item_id
                                )
                            )
                        ),
                        None,
                    )
                    if match is not None:
                        result = {
                            "value": source["value"],
                            "source": {
                                "kind": "relationship",
                                "relationshipId": match["id"],
                                "relationshipType": match["relationshipType"],
                                "direction": source["direction"],
                                "state": match["state"],
                            },
                        }
                        break
            resolved[signal] = result
        return resolved

    @staticmethod
    def _dispatch_ancestry_rows(
        nodes: list[Mapping[str, Any]],
        edges: list[Mapping[str, Any]],
        mechanisms: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> list[dict[str, Any]]:
        endpoint_relationships: dict[str, list[str]] = {}
        for edge in edges:
            endpoint_relationships.setdefault(
                str(edge["targetId"]),
                [],
            ).append(str(edge["id"]))
        mechanism_map = mechanisms or {}
        rows: list[dict[str, Any]] = []
        for node in sorted(nodes, key=lambda value: str(value["id"])):
            relationship_ids = sorted(endpoint_relationships.get(str(node["id"]), []))
            mechanism_ids = sorted({
                str(mechanism_map[relationship_id]["id"])
                for relationship_id in relationship_ids
                if relationship_id in mechanism_map
            })
            authorities = {
                str(mechanism_map[relationship_id]["authority"])
                for relationship_id in relationship_ids
                if relationship_id in mechanism_map
            }
            rows.append({
                "id": node["id"],
                "issueKey": node.get("issueKey"),
                "launchKey": node.get("launchKey"),
                "relationshipIds": relationship_ids,
                "mechanismIds": mechanism_ids,
                "authority": "fallback" if "fallback" in authorities else "authoritative",
            })
        return rows

    def _dispatch_topology_findings(
        self,
        receipts: list[Mapping[str, Any]],
        edges: list[Mapping[str, Any]],
    ) -> list[dict[str, Any]]:
        candidate_ids = {
            str(receipt["itemId"])
            for receipt in receipts
            if receipt.get("included")
        }
        adjacency: dict[str, set[str]] = {item_id: set() for item_id in candidate_ids}
        indegree = {item_id: 0 for item_id in candidate_ids}
        for edge in edges:
            source = str(edge.get("sourceId"))
            target = str(edge.get("targetId"))
            if source not in candidate_ids or target not in candidate_ids:
                continue
            before, after = (
                (target, source)
                if edge.get("relationshipType") == "depends-on"
                and edge.get("hardness") == "hard-serial"
                and edge.get("state") == "cleared"
                else (source, target)
                if edge.get("relationshipType") == "precedes"
                and edge.get("state") == "active"
                else (None, None)
            )
            if before is not None and after not in adjacency[before]:
                adjacency[before].add(after)
                indegree[after] += 1
        frontier = sorted(item_id for item_id, degree in indegree.items() if degree == 0)
        visited: set[str] = set()
        while frontier:
            current = frontier.pop(0)
            visited.add(current)
            for target in sorted(adjacency[current]):
                indegree[target] -= 1
                if indegree[target] == 0:
                    frontier.append(target)
                    frontier.sort()
        cycle_ids = sorted(candidate_ids - visited)
        if not cycle_ids:
            return []
        return [
            self._finding(
                "dispatch-order-cycle",
                "error",
                "Dispatch dependency and precedes evidence contains a cycle.",
                item_ids=cycle_ids,
            )
        ]

    def _dispatch_order(
        self,
        receipts: list[Mapping[str, Any]],
        edges: list[Mapping[str, Any]],
        fields_by_id: Mapping[str, Mapping[str, Any]],
        items_by_id: Mapping[str, Mapping[str, Any]],
    ) -> list[str]:
        candidate_ids = {str(receipt["itemId"]) for receipt in receipts}
        receipt_by_id = {str(receipt["itemId"]): receipt for receipt in receipts}
        adjacency: dict[str, set[str]] = {item_id: set() for item_id in candidate_ids}
        indegree = {item_id: 0 for item_id in candidate_ids}
        for edge in edges:
            source = str(edge.get("sourceId"))
            target = str(edge.get("targetId"))
            if source not in candidate_ids or target not in candidate_ids:
                continue
            before, after = (
                (target, source)
                if edge.get("relationshipType") == "depends-on"
                and edge.get("hardness") == "hard-serial"
                and edge.get("state") == "cleared"
                else (source, target)
                if edge.get("relationshipType") == "precedes"
                and edge.get("state") == "active"
                else (None, None)
            )
            if before is not None and after not in adjacency[before]:
                adjacency[before].add(after)
                indegree[after] += 1
        priority_rank = {"critical": 4, "high": 3, "medium": 2, "low": 1}

        def numeric(value: Any) -> float:
            return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0.0

        def tie_key(item_id: str) -> tuple[float, float, float, str, str]:
            fields = fields_by_id[item_id]
            launch_priority = max(
                (
                    numeric(fields_by_id.get(entry["id"], {}).get("criticalPathPriority"))
                    for entry in receipt_by_id[item_id]["ancestry"]["launches"]
                ),
                default=0.0,
            )
            critical_priority = numeric(fields.get("criticalPathPriority"))
            native_priority = float(
                priority_rank.get(
                    str(items_by_id[item_id].get("priority") or "").casefold(),
                    0,
                )
            )
            return (
                -launch_priority,
                -critical_priority,
                -native_priority,
                str(items_by_id[item_id].get("issueKey") or ""),
                item_id,
            )

        frontier = sorted(
            [item_id for item_id, degree in indegree.items() if degree == 0],
            key=tie_key,
        )
        ordered: list[str] = []
        while frontier:
            current = frontier.pop(0)
            ordered.append(current)
            for target in sorted(adjacency[current]):
                indegree[target] -= 1
                if indegree[target] == 0:
                    frontier.append(target)
                    frontier.sort(key=tie_key)
        return ordered

    def validate_rollups(self, params: Mapping[str, Any]) -> dict[str, Any]:
        if set(params) - {"workspacePath", "asOf", "limit", "cursor"}:
            raise ReaderError("INVALID_PARAMS", "Unsupported roll-up validation parameter.")
        workspace = params.get("workspacePath")
        if not isinstance(workspace, str) or not Path(workspace).is_absolute():
            raise ReaderError("WORKSPACE_UNAVAILABLE", "Open a local tracker workspace to validate roll-ups.")
        as_of = params.get("asOf", datetime.now(timezone.utc).date().isoformat())
        if not isinstance(as_of, str) or self._date_string(as_of) != as_of:
            raise ReaderError("INVALID_PARAMS", "asOf must be a calendar date in YYYY-MM-DD format.")
        limit = params.get("limit", 100)
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 200:
            raise ReaderError("INVALID_PARAMS", "limit must be an integer from 1 through 200.")
        cursor = params.get("cursor")
        if cursor is not None and (not isinstance(cursor, str) or not re.fullmatch(r"[a-f0-9]{64}:[0-9]{1,7}", cursor)):
            raise ReaderError("CURSOR_INVALID", "Use the previous validation page's nextCursor.")
        self._load_registry(workspace)
        self._custom_fields_max_depth = DEFAULT_CUSTOM_FIELDS_DEPTH
        work_count, findings, items = self._workspace_rollup_findings(workspace, as_of, DEFAULT_CUSTOM_FIELDS_DEPTH)
        findings = [*self._registry_findings(), *findings]
        items_by_id = {item["id"]: item for item in items}
        referenced_ids = sorted({item_id for row in findings for item_id in row["itemIds"]})
        labels = [(item_id, items_by_id[item_id]["issueKey"], items_by_id[item_id]["title"]) for item_id in referenced_ids]
        revision = hashlib.sha256(json.dumps([workspace, as_of, work_count, findings, labels], sort_keys=True).encode()).hexdigest()
        offset = 0
        if cursor:
            prior_revision, position = cursor.split(":")
            if prior_revision != revision:
                raise ReaderError("CURSOR_INVALID", "Tracker findings changed; run validation again for a fresh first page.")
            offset = int(position)
        total = len(findings)
        errors = sum(row["severity"] == "error" for row in findings)
        warnings = sum(row["severity"] == "warning" for row in findings)
        exceptions = sum(row["code"] == NO_RELEASE_EXCEPTION for row in findings)
        page = []
        page_bytes = 0
        for row in findings[offset:offset + limit]:
            ids = row["itemIds"][:12]
            entry = dict(row, itemIds=ids, references=[
                {"id": item_id, "issueKey": item["issueKey"], "title": item["title"][:120]}
                for item_id in ids if (item := items_by_id.get(item_id))
            ])
            page_bytes += self._json_size(entry)
            if page_bytes > MAX_RESULT_BYTES - 1024:
                break
            page.append(entry)
        return {
            "asOf": as_of, "checkedWorkItems": work_count, "state": "fail" if errors else "warn" if warnings else "pass",
            "errorCount": errors, "warningCount": warnings, "exceptionCount": exceptions,
            "findings": page, "revision": revision,
            "nextCursor": f"{revision}:{offset + len(page)}" if offset + len(page) < total else None,
        }

    def _workspace_rollup_findings(
        self, workspace: str, as_of: str, max_depth: int, read_connection: sqlite3.Connection | None = None,
    ):
        self._custom_fields_max_depth = max_depth
        with (nullcontext(read_connection) if read_connection is not None else self._connect()) as connection:
            if not connection.in_transaction:
                connection.execute("BEGIN")
            self._validate_schema(connection)
            rows = connection.execute(
                """SELECT id, issue_key, type, data, content, archived, type_tags, created, updated
                   FROM tracker_items WHERE workspace = ? AND deleted_at IS NULL AND archived = 0
                   ORDER BY id LIMIT 10001""",
                (workspace,),
            ).fetchall()
            if len(rows) > 10000:
                raise ReaderError("SOURCE_LIMIT_EXCEEDED", "Roll-up validation supports up to 10,000 active workspace records.")
            tables = {row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tracker_relationship_index'"
            )}
            placements = connection.execute(
                """SELECT source_item_id, target_item_id FROM tracker_relationship_index
                   WHERE workspace = ? AND source_field_id = 'collection' LIMIT 20001""", (workspace,),
            ).fetchall() if "tracker_relationship_index" in tables else []
            if len(placements) > 20000:
                raise ReaderError("SOURCE_LIMIT_EXCEEDED", "Roll-up validation supports up to 20,000 native collection links.")

        aliases: dict[str, list[str]] = {}
        for row in rows:
            if row["type"] != "timeline-link" and row["issue_key"]:
                aliases.setdefault(row["issue_key"], []).append(row["id"])
        items, links = [], []
        fields_by_id: dict[str, dict[str, Any]] = {}
        for row in rows:
            fields = self._graph_fields(row, aliases)
            if row["type"] == "timeline-link":
                links.append((row, fields))
            else:
                item = self._timeline_item(row, fields)
                items.append(item)
                fields_by_id[row["id"]] = fields
        # The older writer stored single collection IDs directly on the item.
        for item_id, fields in fields_by_id.items():
            for field in ("primaryMilestoneId", "milestoneId", "collectionId"):
                parent = fields.get(field)
                if isinstance(parent, str):
                    placements.append((item_id, parent))
        edges, _ = self._normalized_relationships(items, fields_by_id, links)
        work_count, findings = audit_rollups(items, edges, fields_by_id, placements, as_of, self._registry.get("rollupPolicy", {}))
        return work_count, findings, items

    def milestone_report(self, params: Mapping[str, Any]) -> dict[str, Any]:
        parsed = self._validated_report_params(params)
        self._custom_fields_max_depth = parsed["maxCustomFieldsDepth"]
        as_of = datetime.fromtimestamp(parsed["asOfMs"] / 1000, timezone.utc)
        snapshot = self._timeline_snapshot_with_audit(
            {
                "workspacePath": parsed["workspacePath"],
                "includeUnscheduled": True,
                "maxItems": parsed["maxItems"],
                "maxCustomFieldsDepth": parsed["maxCustomFieldsDepth"],
            }, as_of.date().isoformat()
        )
        milestones = snapshot["milestones"]
        milestone_id = parsed.get("milestoneId")
        if milestone_id:
            milestones = [
                item
                for item in milestones
                if item["id"] == milestone_id or item.get("issueKey") == milestone_id
            ]
            if not milestones:
                raise ReaderError(
                    "MILESTONE_NOT_FOUND",
                    "No matching milestone exists in the current workspace.",
                    {"milestoneId": milestone_id},
                )

        deliverables_by_milestone, milestone_releases = self._milestone_deliverables(snapshot["items"], snapshot["relationships"])
        lookahead = as_of + timedelta(days=parsed["lookaheadDays"])
        sections: list[dict[str, Any]] = []
        risk_order = {"low": 0, "medium": 1, "high": 2, "critical": 3}
        schedule_order = {"on-track": 0, "at-risk": 1, "late": 2}
        findings = [row for row in snapshot["validation"] if row["code"] != NO_RELEASE_EXCEPTION]
        exceptions = [row for row in snapshot["validation"] if row["code"] == NO_RELEASE_EXCEPTION]

        for milestone in milestones:
            deliverables = deliverables_by_milestone[milestone["id"]]
            deliverable_ids = {item["id"] for item in deliverables}
            complete = [item for item in deliverables if self._is_complete(item)]
            overdue = [
                item
                for item in deliverables
                if (item.get("forecastDate") or item.get("dueDate"))
                and self._parse_iso_ms(item.get("forecastDate") or item["dueDate"], "dueDate") < parsed["asOfMs"]
                and not self._is_complete(item)
            ]
            upcoming = [
                item
                for item in deliverables
                if (item.get("forecastDate") or item.get("dueDate"))
                and parsed["asOfMs"] <= self._parse_iso_ms(item.get("forecastDate") or item["dueDate"], "dueDate") <= int(lookahead.timestamp() * 1000)
                and not self._is_complete(item)
            ]
            relevant_ids = {milestone["id"], *deliverable_ids}
            validation_ids = relevant_ids | milestone_releases[milestone["id"]]
            active_dependencies = [
                edge
                for edge in snapshot["relationships"]
                if edge["relationshipType"] == "depends-on"
                and edge["state"] == "active"
                and edge["sourceId"] in relevant_ids
            ]
            relevant_items = [milestone, *deliverables]
            blocked_items = [
                item for item in relevant_items if item.get("executionConstraint") == "blocked"
            ]
            waiting_items = [
                item for item in relevant_items if item.get("executionConstraint") == "waiting"
            ]
            achieved = self._milestone_achieved(milestone)
            progress = 100 if achieved else self._derived_milestone_progress(deliverables)
            schedule_health = max(
                (str(item.get("scheduleHealth", "on-track")) for item in relevant_items),
                key=lambda value: schedule_order.get(value, 0),
            )
            if overdue:
                schedule_health = "late"
            risk_level = max(
                (str(item.get("riskLevel", "low")) for item in relevant_items),
                key=lambda value: risk_order.get(value, 0),
            )
            health = "achieved" if achieved else schedule_health
            milestone_findings = [
                finding
                for finding in findings
                if validation_ids.intersection(finding.get("itemIds", []))
            ]
            sections.append(
                {
                    "milestone": milestone,
                    "health": health,
                    "scheduleHealth": schedule_health,
                    "riskLevel": risk_level,
                    "progress": progress,
                    "deliverableCount": len(deliverables),
                    "completeCount": len(complete),
                    "overdue": overdue,
                    "upcoming": upcoming,
                    "activeDependencies": active_dependencies,
                    "blockedItems": blocked_items,
                    "waitingItems": waiting_items,
                    "validation": milestone_findings,
                }
            )

        audit_counts = {}
        for finding in findings:
            if finding["code"].startswith("rollup-"):
                code = finding["code"]
                audit_counts[code] = audit_counts.get(code, 0) + 1
        audit_markdown = "\n## Workspace roll-up validation\n\n" + "".join(
            f"- {code}: {count}\n" for code, count in sorted(audit_counts.items())
        ) if audit_counts else ""
        if snapshot["page"]["queryTruncated"]:
            audit_markdown += "\nThe source projection reached its item or relationship limit. Milestone counts may be incomplete.\n"
        settings_warnings = [finding["message"] for finding in findings
                             if finding["code"] in {"registry-override-invalid", "rollup-policy-milestone-ambiguous"}]
        if settings_warnings:
            audit_markdown += "\n## Validation settings\n\n" + "".join(f"- {message}\n" for message in settings_warnings)

        def render_markdown(shown_exceptions):
            exception_markdown = ""
            if exceptions:
                exception_markdown = f"\n## Recorded no-release exceptions ({len(exceptions)})\n\n"
                exception_markdown += "".join(f"- {row['message']}\n" for row in shown_exceptions)
            return self._render_milestone_markdown(sections, as_of, parsed["lookaheadDays"]) + audit_markdown + exception_markdown

        result = {
            "generatedAt": snapshot["generatedAt"],
            "asOf": as_of.date().isoformat(),
            "lookaheadDays": parsed["lookaheadDays"],
            "milestones": sections,
            "markdown": render_markdown(exceptions),
            "validation": {**self._validation_block(findings), "exceptionCount": len(exceptions), "recordedExceptions": exceptions},
            "page": snapshot["page"],
            "source": snapshot["source"],
        }
        if self._json_size(result) > MAX_RESULT_BYTES:
            keys = ("overdue", "upcoming", "activeDependencies", "blockedItems", "waitingItems", "validation")
            for section in sections:
                section["detailCounts"] = {key: len(section[key]) for key in keys}
                for key in keys:
                    section[key] = section[key][:3]
            result["validation"]["findingCount"] = len(findings)
            result["validation"]["findings"] = findings[:50]
            result["validation"]["recordedExceptions"] = exceptions[:3]
            result["detailsTruncated"] = True
            result["markdown"] = render_markdown(exceptions[:3])
        if self._json_size(result) > MAX_RESULT_BYTES:
            raise ReaderError("RESPONSE_TOO_LARGE", "The report exceeds the safe output limit even with summarized details. Run it for one milestone using milestoneId.")
        return result

    def _validated_params(self, params: Mapping[str, Any]) -> dict[str, Any]:
        allowed = {"trackerId", "workspacePath", "limit", "cursor", "since", "order"}
        unknown = sorted(set(params) - allowed)
        if unknown:
            raise ReaderError(
                "INVALID_PARAMS",
                f"Unknown parameter(s): {', '.join(unknown)}.",
            )

        tracker_id = params.get("trackerId")
        workspace_path = params.get("workspacePath")
        if not isinstance(tracker_id, str) or not tracker_id.strip():
            raise ReaderError("INVALID_PARAMS", "trackerId is required.")
        if not isinstance(workspace_path, str) or not Path(workspace_path).is_absolute():
            raise ReaderError(
                "WORKSPACE_UNAVAILABLE",
                "The native tracker reader requires an open local workspace.",
            )

        limit = params.get("limit", DEFAULT_LIMIT)
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_LIMIT:
            raise ReaderError("INVALID_PARAMS", "limit must be an integer from 1 through 100.")

        order = params.get("order", "newest")
        if order not in {"newest", "oldest"}:
            raise ReaderError("INVALID_PARAMS", "order must be newest or oldest.")
        cursor = params.get("cursor")
        if cursor is not None and not isinstance(cursor, str):
            raise ReaderError("INVALID_PARAMS", "cursor must be a string.")

        since = params.get("since")
        since_ms = None
        if since is not None:
            if not isinstance(since, str):
                raise ReaderError("INVALID_PARAMS", "since must be an ISO-8601 string.")
            since_ms = self._parse_iso_ms(since, "since")

        return {
            "trackerId": tracker_id.strip(),
            "workspacePath": workspace_path,
            "limit": limit,
            "order": order,
            "cursor": cursor,
            "sinceMs": since_ms,
        }

    def _validated_timeline_params(self, params: Mapping[str, Any]) -> dict[str, Any]:
        allowed = {"workspacePath", "includeUnscheduled", "maxItems", "from", "to", "launch", "selector", "maxCustomFieldsDepth"}
        unknown = sorted(set(params) - allowed)
        if unknown:
            raise ReaderError("INVALID_PARAMS", f"Unknown parameter(s): {', '.join(unknown)}.")
        workspace_path = params.get("workspacePath")
        if not isinstance(workspace_path, str) or not Path(workspace_path).is_absolute():
            raise ReaderError("WORKSPACE_UNAVAILABLE", "The timeline requires an open local workspace.")
        include_unscheduled = params.get("includeUnscheduled", True)
        if not isinstance(include_unscheduled, bool):
            raise ReaderError("INVALID_PARAMS", "includeUnscheduled must be a boolean.")
        max_items = params.get("maxItems", DEFAULT_TIMELINE_ITEMS)
        if isinstance(max_items, bool) or not isinstance(max_items, int) or not 1 <= max_items <= MAX_TIMELINE_ITEMS:
            raise ReaderError("INVALID_PARAMS", f"maxItems must be an integer from 1 through {MAX_TIMELINE_ITEMS}.")
        max_custom_fields_depth = self._validated_custom_fields_depth(params)
        from_value = params.get("from")
        to_value = params.get("to")
        from_ms = self._optional_date_ms(from_value, "from")
        to_ms = self._optional_date_ms(to_value, "to")
        if from_ms is not None and to_ms is not None and from_ms > to_ms:
            raise ReaderError("INVALID_PARAMS", "from must be on or before to.")
        launch = params.get("launch")
        if launch is not None and (not isinstance(launch, str) or not launch.strip() or len(launch.strip()) > 100):
            raise ReaderError("INVALID_PARAMS", "launch must be a non-empty key of at most 100 characters.")
        selector = params.get("selector")
        if launch is not None and selector is not None:
            raise ReaderError("INVALID_PARAMS", "launch and selector cannot be combined.")
        normalized_selector: dict[str, Any] | None = None
        if selector is not None:
            if not isinstance(selector, Mapping) or set(selector) != {"launchTags"}:
                raise ReaderError("INVALID_PARAMS", "selector must contain only launchTags.")
            launch_tags = selector.get("launchTags")
            if not isinstance(launch_tags, list) or not 1 <= len(launch_tags) <= MAX_TIMELINE_SELECTOR_TAGS:
                raise ReaderError("INVALID_PARAMS", f"selector.launchTags must contain 1 through {MAX_TIMELINE_SELECTOR_TAGS} tags.")
            normalized_tags: list[str] = []
            for tag in launch_tags:
                if not isinstance(tag, str) or not tag.strip() or len(tag.strip()) > MAX_TIMELINE_SELECTOR_TAG_CHARS:
                    raise ReaderError("INVALID_PARAMS", f"selector.launchTags values must be non-empty strings of at most {MAX_TIMELINE_SELECTOR_TAG_CHARS} characters.")
                normalized_tags.append(tag.strip().casefold())
            if len(set(normalized_tags)) != len(normalized_tags):
                raise ReaderError("INVALID_PARAMS", "selector.launchTags must be unique after normalization.")
            normalized_selector = {"launchTags": sorted(normalized_tags)}
        return {
            "workspacePath": workspace_path,
            "includeUnscheduled": include_unscheduled,
            "maxItems": max_items,
            "maxCustomFieldsDepth": max_custom_fields_depth,
            "fromMs": from_ms,
            "toMs": to_ms,
            "launch": launch.strip() if isinstance(launch, str) else None,
            "selector": normalized_selector,
        }

    def _validated_report_params(self, params: Mapping[str, Any]) -> dict[str, Any]:
        allowed = {"workspacePath", "milestoneId", "asOf", "lookaheadDays", "maxItems", "maxCustomFieldsDepth"}
        unknown = sorted(set(params) - allowed)
        if unknown:
            raise ReaderError("INVALID_PARAMS", f"Unknown parameter(s): {', '.join(unknown)}.")
        workspace_path = params.get("workspacePath")
        if not isinstance(workspace_path, str) or not Path(workspace_path).is_absolute():
            raise ReaderError("WORKSPACE_UNAVAILABLE", "The report requires an open local workspace.")
        milestone_id = params.get("milestoneId")
        if milestone_id is not None and (not isinstance(milestone_id, str) or not milestone_id.strip()):
            raise ReaderError("INVALID_PARAMS", "milestoneId must be a non-empty string.")
        as_of = params.get("asOf")
        as_of_ms = self._optional_date_ms(as_of, "asOf") if as_of is not None else int(datetime.now(timezone.utc).timestamp() * 1000)
        lookahead = params.get("lookaheadDays", DEFAULT_REPORT_LOOKAHEAD_DAYS)
        if isinstance(lookahead, bool) or not isinstance(lookahead, int) or not 1 <= lookahead <= MAX_REPORT_LOOKAHEAD_DAYS:
            raise ReaderError("INVALID_PARAMS", f"lookaheadDays must be an integer from 1 through {MAX_REPORT_LOOKAHEAD_DAYS}.")
        max_items = params.get("maxItems", MAX_MILESTONE_REPORT_ITEMS)
        if isinstance(max_items, bool) or not isinstance(max_items, int) or not 1 <= max_items <= MAX_MILESTONE_REPORT_ITEMS:
            raise ReaderError("INVALID_PARAMS", f"maxItems must be an integer from 1 through {MAX_MILESTONE_REPORT_ITEMS}.")
        max_custom_fields_depth = self._validated_custom_fields_depth(params)
        return {
            "workspacePath": workspace_path,
            "milestoneId": milestone_id.strip() if isinstance(milestone_id, str) else None,
            "asOfMs": as_of_ms,
            "lookaheadDays": lookahead,
            "maxItems": max_items,
            "maxCustomFieldsDepth": max_custom_fields_depth,
        }

    @staticmethod
    def _local_key_column(connection: sqlite3.Connection) -> str:
        # Machine-local keys were added after the first supported tracker schema.
        return "local_key" if any(row[1] == "local_key" for row in connection.execute("PRAGMA table_info(tracker_items)")) else "NULL"

    def _find_tracker(self, scope: WorkspaceScope, tracker_id: str) -> tuple[sqlite3.Row, str]:
        try:
            with self._connect() as connection:
                fingerprint = self._validate_schema(connection)
                local_key = self._local_key_column(connection)
                rows = connection.execute(
                    f"""
                    SELECT workspace, id, issue_key, {local_key} AS local_key, type, data, content, archived, type_tags, created, updated
                    FROM tracker_items
                    WHERE {scope.predicate}
                      AND deleted_at IS NULL
                      AND (issue_key = ? OR id = ? OR {local_key} = ?)
                    ORDER BY id
                    """,
                    (*scope.paths, tracker_id, tracker_id, tracker_id),
                ).fetchall()
        except ReaderError:
            raise
        except sqlite3.OperationalError as error:
            message = str(error).lower()
            if "locked" in message or "busy" in message:
                raise ReaderError(
                    "DATABASE_BUSY",
                    "The Nimbalyst tracker database is busy. Retry the read shortly.",
                ) from None
            raise ReaderError(
                "DATABASE_READ_FAILED",
                "The Nimbalyst tracker database could not be read safely.",
            ) from None

        if scope.linked:
            rows = [row for row in rows if scope.local(row["workspace"]) or not row["archived"]]
        if not rows:
            raise ReaderError(
                "TRACKER_NOT_FOUND",
                "No matching tracker item exists in the current or linked workspaces." if scope.linked else "No matching tracker item exists in the current workspace.",
                {"trackerId": tracker_id},
            )
        accessible = [row for row in rows if scope.local(row["workspace"]) or
                      (row["issue_key"] and not local_issue_key(row["issue_key"])
                       and not local_issue_key(tracker_id) and tracker_id != row["local_key"])]
        if not accessible:
            raise scope.foreign_local_error(rows[0]["workspace"])
        if len(accessible) > 1:
            raise ReaderError(
                "TRACKER_AMBIGUOUS",
                "More than one matching tracker item exists in the selected workspaces.",
                {"trackerId": tracker_id},
            )
        return accessible[0], fingerprint

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        database_path = self._database_path or self._discover_database_path()
        if not database_path.is_file():
            raise ReaderError(
                "DATABASE_NOT_FOUND",
                "The Nimbalyst SQLite database was not found.",
            )

        connection: sqlite3.Connection | None = None
        try:
            uri = f"{database_path.resolve().as_uri()}?mode=ro"
            connection = sqlite3.connect(uri, uri=True, timeout=1.0)
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA query_only = ON")
            connection.execute("PRAGMA busy_timeout = 1000")
            query_only = connection.execute("PRAGMA query_only").fetchone()[0]
            if query_only != 1:
                raise ReaderError(
                    "READ_ONLY_GUARD_FAILED",
                    "SQLite did not accept the required read-only guard.",
                )
            yield connection
        except sqlite3.OperationalError as error:
            message = str(error).lower()
            if "locked" in message or "busy" in message:
                raise ReaderError(
                    "DATABASE_BUSY",
                    "The Nimbalyst tracker database is busy. Retry the read shortly.",
                ) from None
            if "readonly" in message:
                raise ReaderError(
                    "READ_ONLY_GUARD_FAILED",
                    "The read-only database guard rejected an unsupported operation.",
                ) from None
            raise ReaderError(
                "DATABASE_OPEN_FAILED",
                "The Nimbalyst SQLite database could not be opened in read-only mode.",
            ) from None
        finally:
            if connection is not None:
                connection.close()

    def _discover_database_path(self) -> Path:
        override = os.environ.get("NIMBALYST_SQLITE_PATH")
        if override:
            return Path(override)

        appdata = os.environ.get("APPDATA")
        if not appdata:
            raise ReaderError(
                "PLATFORM_UNSUPPORTED",
                "Version 0.4.1 supports Windows installations with APPDATA available.",
            )
        root = Path(appdata) / "@nimbalyst" / "electron"
        config_path = root / "database-backend.json"
        if not config_path.is_file():
            raise ReaderError(
                "BACKEND_CONFIG_NOT_FOUND",
                "Nimbalyst's database backend configuration was not found.",
            )
        try:
            config = json.loads(config_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            raise ReaderError(
                "BACKEND_CONFIG_INVALID",
                "Nimbalyst's database backend configuration is invalid.",
            ) from None
        if config.get("backend") != "sqlite":
            raise ReaderError(
                "DATABASE_NOT_SQLITE",
                "Tracker+ requires Nimbalyst's SQLite backend.",
            )
        return root / "sqlite-db" / "nimbalyst.sqlite"

    def _validate_schema(self, connection: sqlite3.Connection) -> str:
        table = connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tracker_items'"
        ).fetchone()
        if table is None:
            raise ReaderError(
                "SCHEMA_INCOMPATIBLE",
                "The installed Nimbalyst tracker schema is not supported by this add-on.",
                {"adapter": SCHEMA_ADAPTER, "missingTable": "tracker_items"},
            )

        columns = connection.execute("PRAGMA table_info(tracker_items)").fetchall()
        names = {str(row[1]) for row in columns}
        missing = [name for name in REQUIRED_COLUMNS if name not in names]
        if missing:
            raise ReaderError(
                "SCHEMA_INCOMPATIBLE",
                "The installed Nimbalyst tracker schema is not supported by this add-on.",
                {"adapter": SCHEMA_ADAPTER, "missingColumns": missing},
            )
        fingerprint_input = "|".join(f"{row[1]}:{row[2]}" for row in columns)
        return hashlib.sha256(fingerprint_input.encode("utf-8")).hexdigest()

    def _parse_data(self, row: sqlite3.Row) -> dict[str, Any]:
        raw = row["data"]
        if not isinstance(raw, str):
            raise ReaderError(
                "DATA_JSON_INVALID",
                "The tracker item's data field is not valid JSON.",
                {"trackerId": row["issue_key"] or row["id"]},
            )
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            raise ReaderError(
                "DATA_JSON_INVALID",
                "The tracker item's data field is not valid JSON.",
                {"trackerId": row["issue_key"] or row["id"]},
            ) from None
        if not isinstance(parsed, dict):
            raise ReaderError(
                "DATA_JSON_INVALID",
                "The tracker item's data field is not a JSON object.",
                {"trackerId": row["issue_key"] or row["id"]},
            )
        return parsed

    def _flatten_custom_fields(self, data: Mapping[str, Any]) -> dict[str, Any]:
        fields = dict(data)
        current = data.get("customFields")
        seen: set[int] = {id(data)}
        depth = 0
        while isinstance(current, Mapping):
            identity = id(current)
            if identity in seen:
                break
            if depth >= self._custom_fields_max_depth:
                raise ReaderError(
                    "CUSTOM_FIELDS_NESTING_EXCEEDED",
                    "The tracker item's custom fields exceed this call's nesting limit.",
                    {
                        "maxDepth": self._custom_fields_max_depth,
                        "observedDepthAtLeast": depth + 1,
                        "parameter": "maxCustomFieldsDepth",
                        "hardMaximum": MAX_CUSTOM_FIELDS_DEPTH,
                    },
                )
            seen.add(identity)
            for key, value in current.items():
                fields.setdefault(key, value)
            current = current.get("customFields")
            depth += 1
        return fields

    @staticmethod
    def _validated_custom_fields_depth(params: Mapping[str, Any]) -> int:
        value = params.get("maxCustomFieldsDepth", DEFAULT_CUSTOM_FIELDS_DEPTH)
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_CUSTOM_FIELDS_DEPTH:
            raise ReaderError(
                "INVALID_PARAMS",
                f"maxCustomFieldsDepth must be an integer from 1 through {MAX_CUSTOM_FIELDS_DEPTH}.",
            )
        return value

    @staticmethod
    def _resolved_body(
        row: Mapping[str, Any],
        fields: Mapping[str, Any],
    ) -> tuple[str, str]:
        # Collaborative content can lag its durable local snapshot. Keep one
        # resolution rule for direct reads and derived projection evidence.
        content = row["content"] if isinstance(row["content"], str) else ""
        snapshot = fields.get("description")
        if content.strip():
            return content, "collaborative-content"
        if isinstance(snapshot, str) and snapshot.strip():
            return snapshot, "local-snapshot"
        return content, "empty"

    @classmethod
    def _pull_request_fields(
        cls,
        fields: Mapping[str, Any],
        type_tags: list[str],
    ) -> tuple[int | None, str | None]:
        nested = fields.get("pullRequest")
        nested_fields = nested if isinstance(nested, Mapping) else {}
        origin = fields.get("origin")
        origin_fields = origin if isinstance(origin, Mapping) else {}
        external = origin_fields.get("external")
        external_fields = external if isinstance(external, Mapping) else {}
        is_pull_request = bool(
            {str(value).lower() for value in type_tags}.intersection(
                {"mr", "merge-request", "pull-request", "change-request"}
            )
        )
        url = next(
            (
                cls._bounded_string(value, 2048)
                for value in (
                    fields.get("pullRequestUrl"),
                    fields.get("prUrl"),
                    fields.get("githubPullRequestUrl"),
                    nested_fields.get("url"),
                    external_fields.get("url") if is_pull_request else None,
                )
                if cls._bounded_string(value, 2048)
            ),
            None,
        )
        number_raw = next(
            (
                value
                for value in (
                    fields.get("pullRequestNumber"),
                    fields.get("prNumber"),
                    fields.get("githubPullRequestNumber"),
                    nested_fields.get("number"),
                )
                if value is not None
            ),
            None,
        )
        number = cls._bounded_integer(number_raw, 1, 999_999_999)
        if number is None and isinstance(number_raw, str):
            match = re.fullmatch(r"#?(\d+)", number_raw.strip())
            number = int(match.group(1)) if match else None
        if number is None and url:
            match = re.search(r"/pull/(\d+)(?:[/?#]|$)", url, re.IGNORECASE)
            number = int(match.group(1)) if match else None
        if is_pull_request and (number is None or url is None):
            urn = cls._bounded_string(external_fields.get("urn"), 1024)
            match = re.fullmatch(r"github://([^/]+)/([^#]+)#(\d+)", urn or "")
            if match:
                number = number or int(match.group(3))
                url = url or f"https://github.com/{match.group(1)}/{match.group(2)}/pull/{match.group(3)}"
        return number, url

    @classmethod
    def _has_native_pull_request_fields(
        cls,
        fields: Mapping[str, Any],
        type_tags: list[str],
    ) -> bool:
        nested = fields.get("pullRequest")
        nested_fields = nested if isinstance(nested, Mapping) else {}
        candidates = (
            fields.get("pullRequestNumber"),
            fields.get("pullRequestUrl"),
            fields.get("prNumber"),
            fields.get("prUrl"),
            fields.get("githubPullRequestNumber"),
            fields.get("githubPullRequestUrl"),
            nested_fields.get("number"),
            nested_fields.get("url"),
        )
        if any(value is not None for value in candidates):
            return True
        origin = fields.get("origin")
        origin_fields = origin if isinstance(origin, Mapping) else {}
        external = origin_fields.get("external")
        external_fields = external if isinstance(external, Mapping) else {}
        normalized_tags = {str(value).lower() for value in type_tags}
        return bool(
            normalized_tags.intersection({"mr", "merge-request", "pull-request", "change-request"})
            and external_fields.get("urn") is not None
        )

    @staticmethod
    def _github_repository_from_url(url: str | None) -> str | None:
        match = re.fullmatch(
            r"https://github\.com/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9][A-Za-z0-9_.-]{0,99})/pull/\d+(?:[/?#].*)?",
            url or "",
            re.IGNORECASE,
        )
        return match.group(1) if match else None

    @classmethod
    def _cross_repo_delivery_references(
        cls,
        body: str,
    ) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
        label = re.compile(r"^\s*Cross-repo delivery\s*:\s*(.*?)\s*$", re.IGNORECASE)
        lines = body.splitlines()
        first_nonempty = next((index for index, line in enumerate(lines) if line.strip()), None)
        labeled_lines = [index for index, line in enumerate(lines) if label.fullmatch(line)]
        if not labeled_lines:
            return [], []
        if first_nonempty is None or labeled_lines[0] != first_nonempty:
            return [], [{
                "code": "cross-repo-delivery-not-leading",
                "severity": "warning",
                "message": "Cross-repo delivery evidence was ignored because its declaration is not the leading body line.",
            }]
        if len(labeled_lines) != 1:
            return [], [{
                "code": "cross-repo-delivery-ambiguous",
                "severity": "warning",
                "message": "Cross-repo delivery evidence was ignored because the body contains multiple declarations.",
            }]

        declaration = label.fullmatch(lines[first_nonempty]).group(1).strip()  # type: ignore[union-attr]
        if not declaration:
            return [], [{
                "code": "cross-repo-delivery-malformed",
                "severity": "warning",
                "message": "Cross-repo delivery evidence was ignored because the leading declaration is empty or malformed.",
            }]

        full_reference = re.compile(
            r"(?:https://github\.com/)?"
            r"(?P<repository>[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9][A-Za-z0-9_.-]{0,99})"
            r"(?:/pull/|\s+PR\s+#?|#)(?P<number>\d{1,9})"
            r"(?:[/?#][^\s,;]*)?",
            re.IGNORECASE,
        )
        shorthand = re.compile(r"PR\s+#?(?P<number>\d{1,9})", re.IGNORECASE)
        separator = re.compile(r"\s*(?:,|;|\band\b)\s*", re.IGNORECASE)
        position = 0
        repository: str | None = None
        references: list[dict[str, Any]] = []
        seen: set[tuple[str, int]] = set()
        while position < len(declaration):
            match = full_reference.match(declaration, position)
            if match:
                repository = match.group("repository")
                number = int(match.group("number"))
            else:
                match = shorthand.match(declaration, position)
                if not match or repository is None:
                    return [], [{
                        "code": "cross-repo-delivery-malformed",
                        "severity": "warning",
                        "message": "Cross-repo delivery evidence was ignored because every reference was not repository-qualified.",
                    }]
                number = int(match.group("number"))
            identity = (repository.lower(), number)
            if identity in seen:
                return [], [{
                    "code": "cross-repo-delivery-ambiguous",
                    "severity": "warning",
                    "message": "Cross-repo delivery evidence was ignored because it repeats the same pull request.",
                }]
            seen.add(identity)
            references.append({
                "repository": repository,
                "number": number,
                "url": f"https://github.com/{repository}/pull/{number}",
            })
            position = match.end()
            if position == len(declaration):
                break
            delimiter = separator.match(declaration, position)
            if not delimiter or delimiter.end() == position:
                return [], [{
                    "code": "cross-repo-delivery-malformed",
                    "severity": "warning",
                    "message": "Cross-repo delivery evidence was ignored because the declaration contains unsupported text.",
                }]
            position = delimiter.end()

        references.sort(key=lambda item: (str(item["repository"]).lower(), int(item["number"])))
        return references, []

    @classmethod
    def _delivery_attribution(
        cls,
        row: Mapping[str, Any],
        fields: Mapping[str, Any],
        type_tags: list[str],
        pull_request_number: int | None,
        pull_request_url: str | None,
    ) -> dict[str, Any]:
        native_present = cls._has_native_pull_request_fields(fields, type_tags)
        validation: list[dict[str, str]] = []
        references: list[dict[str, Any]] = []
        authority = "none"
        evidence_source: str | None = None

        if native_present:
            authority = "native-fields"
            if pull_request_number is not None or pull_request_url is not None:
                references.append({
                    "repository": cls._github_repository_from_url(pull_request_url),
                    "number": pull_request_number,
                    "url": pull_request_url,
                })
            else:
                validation.append({
                    "code": "native-delivery-reference-invalid",
                    "severity": "warning",
                    "message": "Native pull-request fields are present but do not contain a valid reference; body evidence was not considered.",
                })
        else:
            body, body_source = cls._resolved_body(row, fields)
            references, validation = cls._cross_repo_delivery_references(body)
            if references or validation:
                authority = "cross-repo-body"
                evidence_source = body_source

        state = "attributed" if references else "invalid" if validation else "unattributed"
        receipt_basis = {
            "authority": authority,
            "state": state,
            "references": references,
            "validation": validation,
            "evidenceSource": evidence_source,
        }
        receipt_id = hashlib.sha256(
            json.dumps(receipt_basis, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        return {**receipt_basis, "receiptId": receipt_id}

    def _is_complete(self, item: Mapping[str, Any]) -> bool:
        if isinstance(item.get("isComplete"), bool):
            return item["isComplete"]
        return str(item.get("workflow", "")).strip().lower() in {
            str(value).lower() for value in self._registry["terminalStatuses"]
        }

    def _effective_deliverable_progress(self, item: Mapping[str, Any]) -> float:
        if self._is_complete(item):
            return 100.0
        progress = item.get("progress")
        if isinstance(progress, bool) or not isinstance(progress, (int, float)):
            return 0.0
        return max(0.0, min(100.0, float(progress)))

    def _derived_milestone_progress(self, deliverables: list[Mapping[str, Any]]) -> int:
        if not deliverables:
            return 0
        average = sum(self._effective_deliverable_progress(item) for item in deliverables) / len(deliverables)
        return int(average + 0.5)

    def _milestone_achieved(self, milestone: Mapping[str, Any]) -> bool:
        return self._is_complete(milestone) and milestone.get("statusCategory") != "cancelled" and str(milestone.get("workflow", "")).lower() not in {"canceled", "cancelled", "retired"}

    @staticmethod
    def _is_reportable_milestone(item: Mapping[str, Any]) -> bool:
        return item.get("primaryType") == "milestone" and not (
            item.get("archived") or item.get("boundary") or item.get("milestoneKind") == "index"
        )

    def _milestone_deliverables(
        self,
        items: list[dict[str, Any]],
        edges: list[dict[str, Any]],
    ) -> tuple[dict[str, list[dict[str, Any]]], dict[str, set[str]]]:
        items_by_id = {item["id"]: item for item in items if not item.get("archived")}
        milestone_ids = {item_id for item_id, item in items_by_id.items()
                         if item["primaryType"] == "milestone" and item.get("milestoneKind") != "index"}
        release_ids = {item_id for item_id, item in items_by_id.items() if item["primaryType"] == "release"}
        primary: dict[str, set[str]] = {item_id: set() for item_id in milestone_ids}
        releases: dict[str, set[str]] = {item_id: set() for item_id in milestone_ids}
        members: dict[str, set[str]] = {}
        collections: dict[str, set[str]] = {}
        contributing_features: dict[str, set[str]] = {}
        for edge in edges:
            if edge["state"] != "active":
                continue
            kind = edge["relationshipType"]
            child, parent = edge["sourceId"], edge["targetId"]
            if kind == "has-item":
                child, parent = parent, child
            if child == parent or child not in items_by_id or parent not in items_by_id:
                continue
            if kind == "contributes-to":
                if parent in milestone_ids and edge.get("primaryContribution"):
                    primary[parent].add(child)
                if items_by_id[parent]["primaryType"] == "feature" and items_by_id[child]["primaryType"] in WORK_TYPES:
                    contributing_features.setdefault(child, set()).add(parent)
            if kind in {"in-collection", "has-item", "part-of-launch"}:
                collections.setdefault(child, set()).add(parent)
            if kind in {"in-collection", "has-item"}:
                members.setdefault(parent, set()).add(child)
                if parent in milestone_ids and child in release_ids:
                    releases[parent].add(child)
            if child in milestone_ids and parent in release_ids and (
                kind in {"in-collection", "has-item"} or kind == "contributes-to" and edge.get("primaryContribution")
            ):
                releases[child].add(parent)

        containers = {"milestone", "release", "launch"}
        work_by_release: dict[str, set[str]] = {}
        if any(releases.values()):
            for child, item in items_by_id.items():
                if item["primaryType"] in containers | {"feature"} or item.get("boundary"):
                    continue
                placements = releases_above(collections.get(child, ()), collections, items_by_id)
                if not placements:
                    inherited = releases_above(contributing_features.get(child, ()), collections, items_by_id)
                    if len(inherited) == 1:
                        placements = inherited
                for release in placements:
                    work_by_release.setdefault(release, set()).add(child)

        result = {}
        for milestone_id in milestone_ids:
            ids = primary[milestone_id] or {
                child for child in members.get(milestone_id, set()) if items_by_id[child]["primaryType"] not in containers
            }
            if releases[milestone_id]:
                ids = set().union(*(work_by_release.get(release, ()) for release in releases[milestone_id]))
            result[milestone_id] = [items_by_id[child] for child in sorted(ids) if not items_by_id[child].get("boundary")]
        return result, releases

    def _apply_derived_milestone_progress(
        self,
        items: list[dict[str, Any]],
        edges: list[dict[str, Any]],
    ) -> None:
        deliverables, _ = self._milestone_deliverables(items, edges)
        for milestone in items:
            if milestone["id"] in deliverables:
                milestone["progress"] = (
                    100 if self._milestone_achieved(milestone)
                    else self._derived_milestone_progress(deliverables[milestone["id"]])
                )

    def _timeline_item(self, row: sqlite3.Row, fields: Mapping[str, Any]) -> dict[str, Any]:
        title = self._bounded_string(fields.get("title"), 500) or "Untitled tracker item"
        primary_type = str(row["type"])
        type_tags = self._parse_type_tags(row["type_tags"])
        if primary_type not in type_tags:
            type_tags.insert(0, primary_type)
        due_date = self._date_string(
            fields.get("targetDate") if primary_type in {"milestone", "release"} else fields.get("dueDate")
        )
        if due_date is None:
            due_date = self._date_string(fields.get("dueDate")) or self._date_string(fields.get("deadline")) or self._date_string(fields.get("targetDate"))
        progress_raw = fields.get("progress")
        progress = None
        if not isinstance(progress_raw, bool) and isinstance(progress_raw, (int, float)):
            progress = max(0, min(100, round(float(progress_raw), 2)))
        owner = fields.get("owner")
        owner_label = self._identity_label(owner)
        stored_status = fields.get("status")
        status = self._bounded_string(stored_status, 100)
        workflow = status
        status_key = (status or "").strip().lower()
        status_category = getattr(self, "_status_categories", {}).get((primary_type, status_key))
        complete = status_category in {"done", "cancelled"} if status_category else self._is_complete({"workflow": workflow})
        if primary_type == "founder-item" and status_key in {
            "approved", "decided", "answered", "withdrawn", "superseded",
        }:
            complete = True
        elif not status_category and status_key == "canceled":
            complete = True
        review_statuses = self._registry.get("rollupPolicy", {}).get("awaitingReviewStatuses", {})
        awaiting_review = (
            not complete and isinstance(stored_status, str)
            and stored_status.strip().lower() in review_statuses.get(primary_type.strip().lower(), ())
        )
        tags = fields.get("tags")
        is_index = primary_type == "milestone" and (
            fields.get("milestoneKind") == "index" or isinstance(tags, list) and "milestone-index" in tags
        )
        schedule_health = self._bounded_string(fields.get("scheduleHealth"), 40)
        execution_constraint = self._bounded_string(fields.get("executionConstraint"), 40)
        if workflow == "blocked":
            workflow = "in-progress"
            execution_constraint = execution_constraint or "blocked"
        elif workflow == "at-risk":
            workflow = "in-progress"
            schedule_health = schedule_health or "at-risk"
        impact = self._bounded_integer(fields.get("impact"), 1, 5)
        likelihood = self._bounded_integer(fields.get("likelihood"), 1, 5)
        start_date = self._date_string(fields.get("startDate"))
        duration_days = 1
        if start_date and due_date:
            start_ms = self._parse_iso_ms(start_date, "startDate")
            due_ms = self._parse_iso_ms(due_date, "dueDate")
            duration_days = max(1, round((due_ms - start_ms) / 86_400_000) + 1)
        launch_scope = self._bounded_string(fields.get("launchScope"), 40)
        pull_request_number, pull_request_url = self._pull_request_fields(fields, type_tags)
        delivery_attribution = self._delivery_attribution(
            row,
            fields,
            type_tags,
            pull_request_number,
            pull_request_url,
        )
        stored_walk_stage = self._bounded_string(fields.get("walkStage"), 40)
        walk_stage = (
            stored_walk_stage
            if stored_walk_stage in {"local-verifiable", "production-only", "mixed"}
            else "unknown"
        )
        stored_build_state = self._bounded_string(fields.get("buildState"), 40)
        build_state = (
            stored_build_state
            if stored_build_state in {"build-complete", "in-build", "not-started"}
            else "unknown"
        )
        stored_readiness = self._bounded_string(fields.get("readiness"), 40)
        readiness = (
            stored_readiness
            if stored_readiness in {"walk-ready", "blocked", "not-ready"}
            else "unknown"
        )
        runtime_available = fields.get("requiredRuntimeAvailable")
        if not isinstance(runtime_available, bool):
            runtime_available = None
        acceptance_content_present = bool(
            self._bounded_string(fields.get("gate"), 200)
            or (
                isinstance(fields.get("exitCriteria"), list)
                and fields.get("exitCriteria")
            )
            or (
                isinstance(fields.get("acceptanceCriteria"), list)
                and fields.get("acceptanceCriteria")
            )
            or self._bounded_string(fields.get("acceptanceCriteria"), 2_000)
        )
        return {
            "id": str(row["id"]),
            "issueKey": row["issue_key"] if isinstance(row["issue_key"], str) else None,
            "primaryType": primary_type,
            "typeTags": type_tags,
            "title": title,
            "workflow": workflow,
            "status": status,
            "isComplete": complete,
            **({"statusCategory": status_category} if status_category else {}),
            **({"awaitingReview": True} if awaiting_review else {}),
            **({"archived": True} if row["archived"] else {}),
            **({"milestoneKind": "index"} if is_index else {}),
            "priority": self._bounded_string(fields.get("priority"), 100),
            "ownerLabel": owner_label,
            "startDate": start_date,
            "dueDate": due_date,
            "forecastDate": self._date_string(fields.get("forecastDate")),
            "progress": progress,
            "_storedProgress": progress_raw is not None,
            "scheduleHealth": schedule_health if schedule_health in {"on-track", "at-risk", "late"} else "on-track",
            "scheduleHealthReasons": [],
            "executionConstraint": execution_constraint if execution_constraint in {"clear", "waiting", "blocked", "paused"} else "clear",
            "impact": impact,
            "likelihood": likelihood,
            "riskScore": impact * likelihood if impact is not None and likelihood is not None else None,
            "riskLevel": "low",
            "riskReasons": [],
            "riskDurability": self._bounded_string(fields.get("riskDurability"), 40),
            "recoverability": self._bounded_string(fields.get("recoverability"), 40),
            "evidenceConfidence": self._bounded_string(fields.get("evidenceConfidence"), 40),
            "technicalUncertainty": self._bounded_string(fields.get("technicalUncertainty"), 40),
            "capacityPressure": self._bounded_string(fields.get("capacityPressure"), 40),
            "gate": self._bounded_string(fields.get("gate"), 200),
            "walkStage": walk_stage,
            "buildState": build_state,
            "readiness": readiness,
            "requiredRuntimeAvailable": runtime_available,
            "walkReadinessProvenance": {
                "walkStage": {
                    "sourceField": "walkStage",
                    "storedValue": stored_walk_stage,
                    "derived": False,
                },
                "buildState": {
                    "sourceField": "buildState",
                    "storedValue": stored_build_state,
                    "derived": False,
                },
                "readiness": {
                    "sourceField": "readiness",
                    "storedValue": stored_readiness,
                    "derived": False,
                },
                "requiredRuntime": {
                    "sourceField": "requiredRuntimeAvailable",
                    "storedValue": runtime_available,
                    "derived": False,
                },
                "acceptanceContentPresent": acceptance_content_present,
            },
            "launchKey": self._bounded_string(fields.get("launchKey"), 100),
            "packetId": self._bounded_string(fields.get("packetId"), 200),
            "tags": [self._bounded_string(value, 100) for value in fields.get("tags", []) if self._bounded_string(value, 100)] if isinstance(fields.get("tags"), list) else [],
            "actualDate": self._date_string(fields.get("actualDate")),
            "_launchOwnerPresent": owner_label is not None,
            "_launchAudienceCount": len(fields.get("audience", [])) if isinstance(fields.get("audience"), list) else 0,
            "_launchScopeRevisionPresent": self._bounded_string(fields.get("scopeRevision"), 200) is not None,
            "_launchEntryCriteriaCount": len(fields.get("entryCriteria", [])) if isinstance(fields.get("entryCriteria"), list) else 0,
            "_launchExitCriteriaCount": len(fields.get("exitCriteria", [])) if isinstance(fields.get("exitCriteria"), list) else 0,
            "launchScoped": launch_scope == "launch",
            "_launchScopeExplicit": launch_scope == "launch",
            "primaryMilestoneId": None,
            "scheduleSlackDays": None,
            "criticalPathSlackDays": None,
            "durationDays": duration_days,
            "isCritical": False,
            "pullRequestNumber": pull_request_number,
            "pullRequestUrl": pull_request_url,
            "deliveryAttribution": delivery_attribution,
            "updated": self._date_time_string(row["updated"]),
        }

    def _graph_rows(self, connection: sqlite3.Connection, scope: WorkspaceScope) -> list[sqlite3.Row]:
        local_key = self._local_key_column(connection)
        return connection.execute(
            f"""SELECT workspace, id, issue_key, {local_key} AS local_key, type, data,
                       content, archived, type_tags, created, updated
                FROM tracker_items WHERE {scope.predicate} AND deleted_at IS NULL ORDER BY id""",
            scope.paths,
        ).fetchall()

    @staticmethod
    def _graph_aliases(rows: list[sqlite3.Row], scope: WorkspaceScope) -> dict[str, list[str]]:
        aliases: dict[str, list[str]] = {}
        if scope.linked:
            for row in rows:
                key = row["issue_key"]
                if row["type"] != "timeline-link" and not row["archived"] and key and not local_issue_key(key):
                    aliases.setdefault(key, []).append(row["id"])
        return aliases

    def _graph_fields(self, row: sqlite3.Row, aliases: Mapping[str, list[str]]) -> dict[str, Any]:
        fields = self._flatten_custom_fields(self._parse_data(row))
        if not aliases:
            return fields

        def resolve(value: Any) -> Any:
            if isinstance(value, list):
                return [resolve(entry) for entry in value]
            if isinstance(value, dict):
                key = value.get("itemId") or value.get("id") or value.get("issueKey")
            else:
                key = value
            if not isinstance(key, str) or key not in aliases:
                return value
            candidates = aliases[key]
            if len(candidates) > 1:
                return AmbiguousRelationship(key, candidates)
            return {**(value if isinstance(value, dict) else {}), "itemId": candidates[0], "issueKey": key}

        for field in ("sourceItem", "targetItem", "collection", "items", "blocks", "blockers", "implements",
                      "waitingOn", "related", "sourceItems", "milestone", "deliverables", "entryEvidence",
                      "exitEvidence", "evidenceSources", "dependsOn", "blocks"):
            if field in fields:
                fields[field] = resolve(fields[field])
        return fields

    def _normalized_relationships(
        self,
        items: list[dict[str, Any]],
        raw_fields_by_id: Mapping[str, Mapping[str, Any]],
        link_rows: list[tuple[sqlite3.Row, dict[str, Any]]],
        scope: WorkspaceScope | None = None,
        *,
        emit_rows: set[str] | None = None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        items_by_id = {item["id"]: item for item in items}
        edges: list[dict[str, Any]] = []
        findings: list[dict[str, Any]] = []

        def report_ambiguous(fields: Mapping[str, Any], *, item_ids: list[str], link_ids: list[str]) -> None:
            for value in fields.values():
                for reference in value if isinstance(value, list) else [value]:
                    if isinstance(reference, AmbiguousRelationship):
                        findings.append(self._finding(
                            "ambiguous-relationship-key", "error",
                            f"Relationship key {reference['issueKey']} matches multiple linked tracker items.",
                            item_ids=sorted(set([*item_ids, *reference.candidate_ids])),
                            relationship_ids=link_ids,
                        ))

        for row, fields in link_rows:
            if bool(row["archived"]):
                continue
            sources = self._relationship_targets(fields.get("sourceItem"))
            targets = self._relationship_targets(fields.get("targetItem"))
            link_id = str(row["id"])
            if scope and scope.linked:
                report_ambiguous(fields, item_ids=[t["itemId"] for t in [*sources, *targets]], link_ids=[link_id])
            if len(sources) != 1 or len(targets) != 1:
                findings.append(
                    self._finding(
                        "invalid-link-endpoints",
                        "error",
                        f"Relationship {row['issue_key'] or link_id} must have exactly one source and one target.",
                        relationship_ids=[link_id],
                    )
                )
                continue
            source = sources[0]
            target = targets[0]
            relationship_type = self._bounded_string(fields.get("relationshipType"), 60)
            if relationship_type not in self._registry["relationshipTypes"]:
                findings.append(
                    self._finding(
                        "invalid-relationship-type",
                        "error",
                        f"Relationship {row['issue_key'] or link_id} has no supported relationship type.",
                        item_ids=[source["itemId"], target["itemId"]],
                        relationship_ids=[link_id],
                    )
                )
                continue
            source_id = source["itemId"]
            target_id = target["itemId"]
            status = self._bounded_string(fields.get("status"), 40)
            allowed_states = {"active", "cleared", "blocked", "retired", "superseded"}
            normalized_state = status if status in allowed_states else "unknown"
            if normalized_state == "unknown":
                findings.append(
                    self._finding(
                        "relationship-state-unknown",
                        "error",
                        f"Relationship {row['issue_key'] or link_id} has an unknown lifecycle state.",
                        item_ids=[source_id, target_id],
                        relationship_ids=[link_id],
                    )
                )
            directedness = self._bounded_string(fields.get("directedness"), 40)
            entry_evidence = self._relationship_targets(fields.get("entryEvidence"))
            exit_evidence = self._relationship_targets(fields.get("exitEvidence"))
            evidence_sources = self._relationship_targets(fields.get("evidenceSources"))
            edge = {
                "id": link_id,
                **(scope.describe(row) if scope else {}),
                "issueKey": row["issue_key"] if isinstance(row["issue_key"], str) else None,
                "sourceId": source_id,
                "sourceIssueKey": source.get("issueKey"),
                "sourceTitle": self._bounded_string(source.get("title"), 300),
                "targetId": target_id,
                "targetIssueKey": target.get("issueKey"),
                "targetTitle": self._bounded_string(target.get("title"), 300),
                "targetType": items_by_id[target_id]["primaryType"]
                if target_id in items_by_id
                else self._bounded_string(target.get("trackerType"), 100),
                "relationshipType": relationship_type,
                "directed": directedness != "symmetric" and relationship_type != "related",
                "state": normalized_state,
                "storedState": status,
                "dependencyMode": self._bounded_string(fields.get("dependencyMode"), 40)
                if relationship_type == "depends-on" else None,
                "hardness": self._bounded_string(fields.get("hardness"), 40)
                if relationship_type == "depends-on" else None,
                "leadLagDays": self._bounded_number(fields.get("leadLagDays"), -365, 365) or 0,
                "clearingCondition": self._bounded_string(fields.get("clearingCondition"), 2_000),
                "ownerLabel": self._identity_label(fields.get("owner")),
                "primaryContribution": fields.get("contributionRole") == "primary",
                "contributionRole": self._bounded_string(fields.get("contributionRole"), 60),
                "scopeRole": self._bounded_string(fields.get("scopeRole"), 60),
                "entryEvidenceIds": [entry["itemId"] for entry in entry_evidence],
                "exitEvidenceIds": [entry["itemId"] for entry in exit_evidence],
                "evidenceSourceIds": [entry["itemId"] for entry in evidence_sources],
                "effectiveRevision": self._bounded_string(fields.get("effectiveRevision"), 200),
                "created": self._date_time_string(row["created"]),
                "updated": self._date_time_string(row["updated"]),
                "targetInSnapshot": target_id in items_by_id,
                "legacy": False,
                "sourceKind": "native-timeline-link",
            }
            if relationship_type == "part-of-launch":
                if edge["scopeRole"] not in self._registry["scopeRoles"]:
                    findings.append(self._finding(
                        "scope-role-invalid", "error",
                        f"Launch membership {row['issue_key'] or link_id} requires a registered scopeRole.",
                        item_ids=[source_id, target_id], relationship_ids=[link_id],
                    ))
                if edge["contributionRole"] is not None or self._bounded_string(fields.get("hardness"), 40) is not None:
                    findings.append(self._finding(
                        "scope-role-conflict", "error",
                        f"Launch membership {row['issue_key'] or link_id} cannot carry contributionRole or hardness.",
                        item_ids=[source_id, target_id], relationship_ids=[link_id],
                    ))
            if source_id in items_by_id:
                edge["sourceTitle"] = items_by_id[source_id]["title"]
                edge["sourceIssueKey"] = items_by_id[source_id].get("issueKey")
            if target_id in items_by_id:
                edge["targetTitle"] = items_by_id[target_id]["title"]
                edge["targetIssueKey"] = items_by_id[target_id].get("issueKey")
                edge["targetType"] = items_by_id[target_id]["primaryType"]
            edges.append(edge)

        explicit_keys = {
            (
                str(edge.get("sourceId") or ""),
                str(edge.get("relationshipType") or ""),
                str(edge.get("targetId") or ""),
                str(edge.get("scopeRole") or ""),
                str(edge.get("contributionRole") or ""),
            )
            for edge in edges
        }
        if emit_rows is not None:
            edges = [edge for edge in edges if edge["id"] in emit_rows]

        # Inline field synthesis: legacy fields plus the native built-in
        # `collection` field (relationshipTypeKey `in-collection`, item →
        # milestone/release container), which stores membership inline on
        # each item rather than as a timeline-link row.
        inline_specs = {
            "blockers": ("depends-on", False, "hard-serial", True),
            "dependsOn": ("depends-on", False, "hard-serial", False),
            "blocks": ("depends-on", True, "hard-serial", False),
            "waitingOn": ("depends-on", False, "soft-coordination", True),
            "related": ("related", False, None, True),
            "sourceItems": ("evidences", True, None, True),
            "milestone": ("contributes-to", False, None, True),
            "deliverables": ("contributes-to", True, None, True),
            "collection": ("in-collection", False, None, False),
            "items": ("in-collection", True, None, False),
        }
        if scope and scope.linked:
            inline_specs.update({
                "implements": ("implements", False, None, False),
            })
        seen_symmetric: set[tuple[str, str, str]] = set()
        for item in items:
            if item.get("archived"):
                continue
            fields = raw_fields_by_id[item["id"]]
            if scope and scope.linked:
                report_ambiguous(fields, item_ids=[item["id"]], link_ids=[])
            for field, (relationship_type, reverse, hardness, legacy) in inline_specs.items():
                if field == "items" and not (scope and scope.linked) and item["primaryType"] not in {"milestone", "release", "launch"}:
                    continue
                for target in self._relationship_targets(fields.get(field)):
                    if field == "items" and not (scope and scope.linked) and target["itemId"] not in items_by_id:
                        continue
                    source_id, target_id = (
                        (target["itemId"], item["id"])
                        if reverse
                        else (item["id"], target["itemId"])
                    )
                    contribution_role = "primary" if field == "milestone" else None
                    key = (
                        source_id,
                        relationship_type,
                        target_id,
                        "",
                        contribution_role or "",
                    )
                    if key in explicit_keys:
                        continue
                    if (scope and scope.linked) or relationship_type == "in-collection" or field in {"blocks", "dependsOn", "blockers"}:
                        # The host may store both inline ends of the same relationship.
                        explicit_keys.add(key)
                    if relationship_type == "related":
                        symmetric_key = (relationship_type, *sorted((source_id, target_id)))
                        if symmetric_key in seen_symmetric:
                            continue
                        seen_symmetric.add(symmetric_key)
                    if emit_rows is not None and item["id"] not in emit_rows:
                        continue
                    target_item = items_by_id.get(target_id)
                    source_item = items_by_id.get(source_id)
                    stable_seed = f"{source_id}|{relationship_type}|{target_id}"
                    id_prefix = "legacy" if legacy else "native"
                    edges.append(
                        {
                            "id": f"{id_prefix}-{hashlib.sha256(stable_seed.encode('utf-8')).hexdigest()[:20]}",
                            **({"sourceWorkspace": item["sourceWorkspace"]} if "sourceWorkspace" in item else {}),
                            "issueKey": None,
                            "sourceId": source_id,
                            "sourceIssueKey": source_item.get("issueKey") if source_item else None,
                            "sourceTitle": source_item.get("title") if source_item else None,
                            "targetId": target_id,
                            "targetIssueKey": target_item.get("issueKey") if target_item else target.get("issueKey"),
                            "targetTitle": target_item.get("title") if target_item else self._bounded_string(target.get("title"), 300),
                            "targetType": target_item.get("primaryType") if target_item else self._bounded_string(target.get("trackerType"), 100),
                            "relationshipType": relationship_type,
                            "directed": relationship_type != "related",
                            "state": "active",
                            "dependencyMode": "finish-to-start" if relationship_type == "depends-on" else None,
                            "hardness": hardness,
                            "leadLagDays": 0,
                            "clearingCondition": None,
                            "ownerLabel": None,
                            "primaryContribution": field == "milestone",
                            "contributionRole": contribution_role,
                            "scopeRole": None,
                            "entryEvidenceIds": [],
                            "exitEvidenceIds": [],
                            "evidenceSourceIds": [],
                            "effectiveRevision": None,
                            "created": None,
                            "updated": item.get("updated"),
                            "targetInSnapshot": target_id in items_by_id,
                            "legacy": legacy,
                            "sourceKind": "legacy-field" if legacy else "native-inline-field",
                        }
                    )
        return edges, findings

    @staticmethod
    def _archived_endpoint_ids(
        edge: Mapping[str, Any],
        items_by_id: Mapping[str, Mapping[str, Any]],
    ) -> list[str]:
        """Archived endpoints that take an edge out of a live projection.

        Active evidence pinned to a revision stays valid after its record is
        archived, so it is retained. An unresolved endpoint is not reported
        here: that is missing data, and callers still fail closed on it.
        """
        if (
            edge.get("relationshipType") == "evidences"
            and edge.get("state") == "active"
            and edge.get("effectiveRevision")
        ):
            return []
        return [
            endpoint for endpoint in (edge["sourceId"], edge["targetId"])
            if endpoint in items_by_id and items_by_id[endpoint].get("archived")
        ]

    def _archived_endpoint_finding(
        self,
        edge: Mapping[str, Any],
        items_by_id: Mapping[str, Mapping[str, Any]],
    ) -> dict[str, Any]:
        # Name only the live side in itemIds: the archived row is not in the
        # projection, and its identity stays out of the result.
        archived_ids = self._archived_endpoint_ids(edge, items_by_id)
        return self._finding(
            "archived-endpoint-skipped",
            "warning",
            f"Relationship {edge.get('issueKey') or edge['id']} points to an archived item and was left out.",
            item_ids=[
                endpoint for endpoint in (edge["sourceId"], edge["targetId"])
                if endpoint not in archived_ids
            ],
            relationship_ids=[edge["id"]],
        )

    @staticmethod
    def _relationship_projection_receipt(
        normalized_edges: list[dict[str, Any]],
        eligible_edges: list[dict[str, Any]],
        candidate_edges: list[dict[str, Any]],
        emitted_edges: list[dict[str, Any]],
        native_row_count: int,
        *,
        returned_count: int | None = None,
    ) -> dict[str, Any]:
        """Reconcile normalized relationship input with the emitted projection."""
        normalized_ids = {edge["id"] for edge in normalized_edges}
        eligible_ids = {edge["id"] for edge in eligible_edges}
        candidate_ids = {edge["id"] for edge in candidate_edges}
        emitted_ids = {edge["id"] for edge in emitted_edges}
        contract_excluded = normalized_ids - eligible_ids
        outside_projection = eligible_ids - candidate_ids
        limited = candidate_ids - emitted_ids
        normalized_native_count = sum(
            edge.get("sourceKind") == "native-timeline-link"
            for edge in normalized_edges
        )
        excluded_types = sorted({
            str(edge.get("relationshipType") or "unknown")
            for edge in normalized_edges
            if edge["id"] in contract_excluded
        })
        return {
            "nativeRowCount": native_row_count,
            "normalizedNativeRowCount": normalized_native_count,
            "normalizationExcludedNativeRowCount": max(0, native_row_count - normalized_native_count),
            "normalizedSourceCount": len(normalized_ids),
            "eligibleCount": len(eligible_ids),
            "emittedCount": len(emitted_ids),
            "returnedCount": len(emitted_ids) if returned_count is None else returned_count,
            "excludedCount": len(normalized_ids - emitted_ids),
            "excludedByReason": {
                "contract": len(contract_excluded),
                "endpointOutsideProjection": len(outside_projection),
                "resultLimit": len(limited),
            },
            "contractExcludedRelationshipTypes": excluded_types,
            "reconciled": normalized_ids == emitted_ids | contract_excluded | outside_projection | limited,
        }

    def _apply_timeline_analysis(
        self,
        items: list[dict[str, Any]],
        edges: list[dict[str, Any]],
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        items_by_id = {item["id"]: item for item in items}
        hard_edges = [
            edge
            for edge in edges
            if edge["relationshipType"] == "depends-on"
            and edge["state"] == "active"
            and edge.get("hardness") == "hard-serial"
            and not any(items_by_id.get(edge[end], {}).get("milestoneKind") == "index" for end in ("sourceId", "targetId"))
            and edge["sourceId"] in items_by_id
            and edge["targetId"] in items_by_id
        ]
        successors: dict[str, list[tuple[str, float, str]]] = {item_id: [] for item_id in items_by_id}
        predecessors: dict[str, list[tuple[str, float, str]]] = {item_id: [] for item_id in items_by_id}
        indegree = {item_id: 0 for item_id in items_by_id}
        connected: set[str] = set()
        for edge in hard_edges:
            predecessor_id = edge["targetId"]
            successor_id = edge["sourceId"]
            predecessor = items_by_id[predecessor_id]
            successor = items_by_id[successor_id]
            lag = float(edge.get("leadLagDays") or 0)
            mode = edge.get("dependencyMode") or "finish-to-start"
            if mode == "start-to-start":
                offset = lag
            elif mode == "finish-to-finish":
                offset = predecessor["durationDays"] - successor["durationDays"] + lag
            elif mode == "start-to-finish":
                offset = -successor["durationDays"] + lag
            else:
                offset = predecessor["durationDays"] + lag
            successors[predecessor_id].append((successor_id, offset, edge["id"]))
            predecessors[successor_id].append((predecessor_id, offset, edge["id"]))
            indegree[successor_id] += 1
            connected.update((predecessor_id, successor_id))

        queue = sorted(item_id for item_id, degree in indegree.items() if degree == 0)
        topological: list[str] = []
        while queue:
            item_id = queue.pop(0)
            topological.append(item_id)
            for successor_id, _offset, _edge_id in successors[item_id]:
                indegree[successor_id] -= 1
                if indegree[successor_id] == 0:
                    queue.append(successor_id)
                    queue.sort()
        cycle_item_ids = sorted(item_id for item_id, degree in indegree.items() if degree > 0)
        findings: list[dict[str, Any]] = []
        critical_ids: list[str] = []
        project_duration = 0.0
        if cycle_item_ids:
            findings.append(
                self._finding(
                    "hard-dependency-cycle",
                    "error",
                    "Hard-serial dependencies contain a cycle; critical-path calculations are suspended for the affected graph.",
                    item_ids=cycle_item_ids,
                    relationship_ids=[
                        edge["id"] for edge in hard_edges
                        if edge["sourceId"] in cycle_item_ids and edge["targetId"] in cycle_item_ids
                    ],
                )
            )
        elif connected:
            earliest = {item_id: 0.0 for item_id in items_by_id}
            for item_id in topological:
                for successor_id, offset, _edge_id in successors[item_id]:
                    earliest[successor_id] = max(earliest[successor_id], earliest[item_id] + offset)
            project_duration = max(
                earliest[item_id] + items_by_id[item_id]["durationDays"]
                for item_id in connected
            )
            latest = {
                item_id: project_duration - items_by_id[item_id]["durationDays"]
                for item_id in items_by_id
            }
            for item_id in reversed(topological):
                for successor_id, offset, _edge_id in successors[item_id]:
                    latest[item_id] = min(latest[item_id], latest[successor_id] - offset)
            for item_id in connected:
                slack = round(latest[item_id] - earliest[item_id], 2)
                item = items_by_id[item_id]
                item["criticalPathSlackDays"] = slack
                item["isCritical"] = slack <= 0
                if item["isCritical"]:
                    critical_ids.append(item_id)

        milestones = {
            item["id"] for item in items if item["primaryType"] == "milestone"
        }
        primary_milestones: dict[str, list[str]] = {}
        for edge in edges:
            if (
                edge["relationshipType"] == "contributes-to"
                and edge["state"] == "active"
                and edge.get("primaryContribution")
                and edge["targetId"] in milestones
            ):
                primary_milestones.setdefault(edge["sourceId"], []).append(edge["targetId"])

        adjacency: dict[str, set[str]] = {item_id: set() for item_id in items_by_id}
        for edge in edges:
            if (
                edge["state"] == "active"
                and edge["sourceId"] in adjacency
                and edge["targetId"] in adjacency
            ):
                adjacency[edge["sourceId"]].add(edge["targetId"])
                adjacency[edge["targetId"]].add(edge["sourceId"])
        active_memberships = [
            edge for edge in edges
            if edge["relationshipType"] == "part-of-launch" and edge["state"] == "active"
        ]
        if active_memberships:
            launch_connected = {edge["sourceId"] for edge in active_memberships}
        else:
            launch_connected = set(milestones)
            launch_queue = sorted(milestones)
            while launch_queue:
                item_id = launch_queue.pop(0)
                for related_id in sorted(adjacency[item_id]):
                    if related_id not in launch_connected:
                        launch_connected.add(related_id)
                        launch_queue.append(related_id)

        today = datetime.now(timezone.utc).date()
        for item in items:
            primary_ids = sorted(set(primary_milestones.get(item["id"], [])))
            if len(primary_ids) == 1:
                item["primaryMilestoneId"] = primary_ids[0]
            item["launchScoped"] = item["launchScoped"] or item["id"] in launch_connected
            endpoint = item.get("forecastDate") or item.get("dueDate")
            if len(primary_ids) == 1 and endpoint and primary_ids[0] in items_by_id:
                milestone_target = items_by_id[primary_ids[0]].get("dueDate")
                if milestone_target:
                    item["scheduleSlackDays"] = self._days_between(endpoint, milestone_target)
            elif item.get("forecastDate") and item.get("dueDate"):
                item["scheduleSlackDays"] = self._days_between(item["forecastDate"], item["dueDate"])
            elif item.get("criticalPathSlackDays") is not None:
                item["scheduleSlackDays"] = item["criticalPathSlackDays"]
            self._derive_item_health_and_risk(item, today)

        return {
            "durationDays": round(project_duration, 2),
            "itemIds": sorted(critical_ids),
            "cycleItemIds": cycle_item_ids,
        }, findings

    def _launch_findings(
        self,
        items: list[dict[str, Any]],
        edges: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        findings: list[dict[str, Any]] = []
        launches = [item for item in items if item.get("primaryType") == "launch"]
        launch_keys: dict[str, list[str]] = {}
        active_memberships = [edge for edge in edges if edge.get("relationshipType") == "part-of-launch" and edge.get("state") == "active"]
        core_targets = {edge["targetId"] for edge in active_memberships if edge.get("scopeRole") == "core"}
        for launch in launches:
            key = str(launch.get("launchKey") or "").strip()
            if not key:
                findings.append(self._finding("launch-key-missing", "error", f"Launch {launch.get('issueKey') or launch['id']} has no launchKey.", item_ids=[launch["id"]]))
            else:
                launch_keys.setdefault(key.lower(), []).append(launch["id"])
            workflow = str(launch.get("workflow") or "draft").lower()
            if workflow != "draft" and (
                not launch.get("_launchOwnerPresent")
                or not launch.get("_launchAudienceCount")
                or not launch.get("_launchScopeRevisionPresent")
                or not launch.get("_launchEntryCriteriaCount")
                or not launch.get("_launchExitCriteriaCount")
                or launch["id"] not in core_targets
            ):
                findings.append(self._finding("launch-fields-incomplete", "error", f"Launch {launch.get('issueKey') or launch['id']} is past draft with incomplete lifecycle fields or no active core member.", item_ids=[launch["id"]]))
            if launch.get("actualDate") and workflow not in {"released", "cancelled"}:
                findings.append(self._finding("launch-actual-date-unreleased", "error", f"Launch {launch.get('issueKey') or launch['id']} has actualDate before release or cancellation.", item_ids=[launch["id"]]))
            if launch.get("_storedProgress"):
                findings.append(self._finding("launch-progress-hand-set", "warning", f"Launch {launch.get('issueKey') or launch['id']} stores progress; derived launch rollup remains authoritative.", item_ids=[launch["id"]]))
        for key, ids in launch_keys.items():
            if len(ids) > 1:
                findings.append(self._finding("launch-key-duplicate", "error", f"Multiple launches share launchKey {key}.", item_ids=sorted(ids)))

        adjacency: dict[str, list[str]] = {}
        for edge in active_memberships:
            adjacency.setdefault(edge["sourceId"], []).append(edge["targetId"])
        visiting: set[str] = set()
        visited: set[str] = set()
        cycle_nodes: set[str] = set()
        def visit(node: str) -> None:
            if node in visiting:
                cycle_nodes.add(node)
                return
            if node in visited:
                return
            visiting.add(node)
            for target in sorted(adjacency.get(node, [])):
                if target in visiting:
                    cycle_nodes.update((node, target))
                visit(target)
            visiting.remove(node)
            visited.add(node)
        for node in sorted(adjacency):
            visit(node)
        if cycle_nodes:
            findings.append(self._finding("membership-cycle", "error", "Active launch memberships contain a cycle.", item_ids=sorted(cycle_nodes), relationship_ids=[edge["id"] for edge in active_memberships if edge["sourceId"] in cycle_nodes and edge["targetId"] in cycle_nodes]))

        # Launch-key tags are legacy selection and migration metadata. They do
        # not create membership and therefore cannot contradict the native
        # graph or affect validation. Active typed part-of-launch edges remain
        # the sole membership and rollup authority.
        return findings

    def _apply_launch_rollups(self, items: list[dict[str, Any]], edges: list[dict[str, Any]]) -> None:
        by_id = {item["id"]: item for item in items}
        memberships = [edge for edge in edges if edge.get("relationshipType") == "part-of-launch" and edge.get("state") == "active"]
        computing: set[str] = set()
        def rollup(launch_id: str) -> dict[str, Any]:
            launch = by_id[launch_id]
            existing = launch.get("launchRollup")
            if isinstance(existing, dict):
                return existing
            if launch_id in computing:
                return {"derivedProgress": 0}
            computing.add(launch_id)
            scoped = [(edge, by_id.get(edge["sourceId"])) for edge in memberships if edge["targetId"] == launch_id]
            core = [item for edge, item in scoped if item and edge.get("scopeRole") == "core"]
            supporting = [item for edge, item in scoped if item and edge.get("scopeRole") == "supporting"]
            reviews = [item for edge, item in scoped if item and edge.get("scopeRole") == "review"]
            progress_values: list[float] = []
            for item in core:
                if item.get("primaryType") == "launch":
                    progress_values.append(float(rollup(item["id"]).get("derivedProgress", 0)))
                else:
                    progress_values.append(self._effective_deliverable_progress(item))
            scoped_ids = {launch_id, *[edge["sourceId"] for edge, _ in scoped if edge.get("scopeRole") in {"core", "acceptance"}]}
            blockers = [edge for edge in edges if edge.get("relationshipType") == "depends-on" and edge.get("state") == "active" and edge.get("hardness") == "hard-serial" and edge.get("sourceId") in scoped_ids and edge.get("targetId") in by_id and not self._is_complete(by_id[edge["targetId"]])]
            result = {
                "coreMilestonesCompleted": sum(item.get("primaryType") == "milestone" and self._is_complete(item) for item in core),
                "coreMilestonesTotal": sum(item.get("primaryType") == "milestone" for item in core),
                "supportingItemsCompleted": sum(self._is_complete(item) for item in supporting),
                "supportingItemsTotal": len(supporting),
                "reviewsCleared": sum(self._is_complete(item) for item in reviews),
                "reviewsTotal": len(reviews),
                "derivedProgress": int(sum(progress_values) / len(progress_values) + 0.5) if progress_values else 0,
                "activeHardBlockers": len(blockers),
            }
            launch["launchRollup"] = result
            launch["progress"] = result["derivedProgress"]
            computing.remove(launch_id)
            return result
        for launch_id in sorted(item["id"] for item in items if item.get("primaryType") == "launch"):
            rollup(launch_id)

    def _derive_item_health_and_risk(self, item: dict[str, Any], today: Any) -> None:
        if item.get("milestoneKind") == "index":
            item.update(scheduleHealth="on-track", scheduleHealthReasons=[], riskScore=None, riskLevel="low", riskReasons=[])
            return
        done = self._is_complete(item)
        health = item.get("scheduleHealth") if item.get("scheduleHealth") in {"on-track", "at-risk", "late"} else "on-track"
        health_reasons: list[str] = []
        if health != "on-track":
            health_reasons.append(f"Stored schedule assessment is {health}.")
        due = self._date_value(item.get("dueDate"))
        forecast = self._date_value(item.get("forecastDate"))
        if not done and due and today > due:
            health = "late"
            health_reasons.append("The target date has passed and workflow is not complete.")
        elif forecast and due and forecast > due:
            health = "late" if today > due else "at-risk"
            health_reasons.append("The forecast date is later than the target date.")
        slack = item.get("scheduleSlackDays")
        if not done and isinstance(slack, (int, float)) and slack <= 0 and health == "on-track":
            health = "at-risk"
            health_reasons.append("Derived schedule slack is zero or negative.")
        if item.get("technicalUncertainty") in {"high", "critical"}:
            health = "at-risk" if health == "on-track" else health
            health_reasons.append("Technical uncertainty is high.")
        if item.get("capacityPressure") in {"high", "critical"}:
            health = "at-risk" if health == "on-track" else health
            health_reasons.append("Capacity pressure is high.")
        if item.get("evidenceConfidence") == "low":
            health = "at-risk" if health == "on-track" else health
            health_reasons.append("Evidence confidence is low.")
        item["scheduleHealth"] = health
        item["scheduleHealthReasons"] = health_reasons

        score = item.get("riskScore")
        if isinstance(score, (int, float)):
            level = "critical" if score >= 17 else "high" if score >= 10 else "medium" if score >= 5 else "low"
            risk_reasons = [f"Likelihood × impact = {score}."]
        else:
            level = "low"
            risk_reasons = ["Likelihood or impact is not set; base risk defaults to low."]
        rank = {"low": 0, "medium": 1, "high": 2, "critical": 3}
        if item.get("isCritical") and (item.get("criticalPathSlackDays") or 0) <= 0 and rank[level] < rank["high"]:
            level = "high"
            risk_reasons.append("Critical-path work with zero or negative slack has a high-risk floor.")
        if item.get("riskDurability") in {"recurring", "structural"} and item.get("recoverability") == "hard" and rank[level] < rank["high"]:
            level = "high"
            risk_reasons.append("Recurring or structural risk with hard recovery has a high-risk floor.")
        if item.get("executionConstraint") == "blocked" and (item.get("dueDate") or item.get("primaryMilestoneId")):
            level = "critical"
            risk_reasons.append("An active execution blocker exists inside the target window.")
        item["riskLevel"] = level
        item["riskReasons"] = risk_reasons

    def _validate_timeline(
        self,
        items: list[dict[str, Any]],
        edges: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        findings: list[dict[str, Any]] = []
        milestones = {item["id"] for item in items if item["primaryType"] == "milestone"}
        active_edges = [edge for edge in edges if edge["state"] == "active"]
        incident: dict[str, int] = {item["id"]: 0 for item in items}
        for edge in edges:
            if edge["state"] not in {"active", "cleared"}:
                continue
            referenced_ids = {
                edge["sourceId"],
                edge["targetId"],
                *edge.get("entryEvidenceIds", []),
                *edge.get("exitEvidenceIds", []),
                *edge.get("evidenceSourceIds", []),
            }
            for item_id in referenced_ids:
                if item_id in incident:
                    incident[item_id] += 1

        for edge in active_edges:
            # Native tracker fields cannot store per-edge controls.
            if (edge["relationshipType"] == "depends-on" and edge.get("hardness") == "hard-serial"
                and edge.get("sourceKind") != "native-inline-field"):
                missing = []
                if not edge.get("ownerLabel"):
                    missing.append("owner")
                if not edge.get("clearingCondition"):
                    missing.append("clearing condition")
                if missing:
                    findings.append(
                        self._finding(
                            "hard-serial-controls-missing",
                            "error",
                            f"Hard-serial relationship {edge.get('issueKey') or edge['id']} is missing {' and '.join(missing)}.",
                            item_ids=[edge["sourceId"], edge["targetId"]],
                            relationship_ids=[edge["id"]],
                        )
                    )
            if edge["relationshipType"] == "reviews":
                if not edge.get("entryEvidenceIds") or not edge.get("exitEvidenceIds"):
                    findings.append(
                        self._finding(
                            "review-evidence-missing",
                            "error",
                            f"Review relationship {edge.get('issueKey') or edge['id']} needs explicit entry and exit evidence.",
                            item_ids=[edge["sourceId"], edge["targetId"]],
                            relationship_ids=[edge["id"]],
                        )
                    )

        for item in items:
            primary = [
                edge for edge in active_edges
                if edge["sourceId"] == item["id"]
                and edge["relationshipType"] == "contributes-to"
                and edge.get("primaryContribution")
                and edge["targetId"] in milestones
            ]
            requires_primary = item.get("_launchScopeExplicit") or bool(primary)
            if requires_primary and self._is_active_executable(item) and len(primary) != 1:
                findings.append(
                    self._finding(
                        "primary-milestone-cardinality",
                        "error",
                        f"Launch-scoped item {item.get('issueKey') or item['id']} must have exactly one primary milestone; found {len(primary)}.",
                        item_ids=[item["id"]],
                        relationship_ids=[edge["id"] for edge in primary],
                    )
                )
            item_types = {item["primaryType"].lower(), *(tag.lower() for tag in item.get("typeTags", []))}
            is_mr = bool(item_types.intersection({"mr", "merge-request", "pull-request", "change-request"}))
            if is_mr:
                reviews = [
                    edge for edge in active_edges
                    if edge["sourceId"] == item["id"]
                    and edge["relationshipType"] == "reviews"
                    and edge["targetId"] in milestones
                ]
                if len(reviews) != 1:
                    findings.append(
                        self._finding(
                            "mr-review-cardinality",
                            "error",
                            f"MR {item.get('issueKey') or item['id']} must have exactly one reviews relationship to a milestone; found {len(reviews)}.",
                            item_ids=[item["id"]],
                            relationship_ids=[edge["id"] for edge in reviews],
                        )
                    )
                if not item.get("ownerLabel"):
                    findings.append(
                        self._finding(
                            "unassigned-mr",
                            "error",
                            f"MR {item.get('issueKey') or item['id']} has no owner.",
                            item_ids=[item["id"]],
                        )
                    )
            governed_types = {"task", "plan", "feature", "adr", "test", "evidence", "evidence-packet"}
            if item["primaryType"] != "milestone" and item_types.intersection(governed_types) and incident[item["id"]] == 0:
                rejected = not item.get("statusCategory") and str(item.get("workflow") or "").strip().lower() == "rejected"
                if item.get("tags") and not item.get("_launchScopeExplicit"):
                    findings.append(self._finding(
                        "standalone-seed",
                        "info",
                        f"{item.get('issueKey') or item['id']} is an intentionally tagged standalone projection seed with no typed relationship.",
                        item_ids=[item["id"]],
                    ))
                elif not self._is_complete(item) and not rejected:
                    findings.append(self._finding(
                        "orphan-item",
                        "warning",
                        f"{item.get('issueKey') or item['id']} has no active or cleared typed relationship or evidence reference.",
                        item_ids=[item["id"]],
                    ))
        return findings

    @staticmethod
    def _finding(
        code: str,
        severity: str,
        message: str,
        item_ids: list[str] | None = None,
        relationship_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        return {
            "code": code,
            "severity": severity,
            "message": message,
            "itemIds": item_ids or [],
            "relationshipIds": relationship_ids or [],
        }

    @staticmethod
    def _date_value(value: Any) -> Any:
        if not isinstance(value, str) or not value:
            return None
        try:
            return datetime.fromisoformat(value[:10]).date()
        except ValueError:
            return None

    @staticmethod
    def _days_between(start: str, end: str) -> int:
        start_date = datetime.fromisoformat(start[:10]).date()
        end_date = datetime.fromisoformat(end[:10]).date()
        return (end_date - start_date).days

    @staticmethod
    def _bounded_integer(value: Any, minimum: int, maximum: int) -> int | None:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        return max(minimum, min(maximum, round(value)))

    @staticmethod
    def _bounded_number(value: Any, minimum: float, maximum: float) -> float | None:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        return max(minimum, min(maximum, float(value)))

    @staticmethod
    def _add_inherited_target(item: dict[str, Any], inherited_targets: Mapping[str, Any]) -> None:
        if not any(item.get(field) for field in ("archived", "isComplete", "startDate", "dueDate", "forecastDate")):
            target = inherited_targets.get(item["id"])
            if target:
                item["inheritedTarget"] = target

    @staticmethod
    def _is_scheduled(item: Mapping[str, Any]) -> bool:
        return bool(
            item.get("startDate")
            or item.get("dueDate")
            or item.get("inheritedTarget")
            or item.get("primaryType") == "milestone"
            or "timeline-item" in item.get("typeTags", [])
        )

    def _is_active_executable(self, item: Mapping[str, Any]) -> bool:
        if self._is_complete(item):
            return False
        executable_types = {str(value).lower() for value in self._registry["executableTypes"]}
        item_types = {
            str(item.get("primaryType") or "").lower(),
            *(str(tag).lower() for tag in item.get("typeTags", [])),
        }
        return bool(item_types.intersection(executable_types))

    def _in_timeline_range(
        self,
        item: Mapping[str, Any],
        from_ms: int | None,
        to_ms: int | None,
    ) -> bool:
        if from_ms is None and to_ms is None:
            return True
        start = self._optional_date_ms(item.get("startDate"), "startDate")
        end = self._optional_date_ms(item.get("dueDate"), "dueDate")
        if start is None and end is None:
            date = self._optional_date_ms((item.get("inheritedTarget") or {}).get("date"), "inheritedTarget")
            if date is None:
                return True
            start = end = date
        effective_start = start if start is not None else end
        effective_end = end if end is not None else start
        if effective_start is None or effective_end is None:
            return True
        if from_ms is not None and effective_end < from_ms:
            return False
        if to_ms is not None and effective_start > to_ms:
            return False
        return True

    @staticmethod
    def _relationship_targets(raw: Any) -> list[dict[str, Any]]:
        values = raw if isinstance(raw, list) else [] if raw is None else [raw]
        result: list[dict[str, Any]] = []
        seen: set[str] = set()
        for value in values:
            if isinstance(value, str):
                target = {"itemId": value}
            elif isinstance(value, dict):
                item_id = value.get("itemId") or value.get("id")
                if not isinstance(item_id, str) or not item_id:
                    continue
                target = {
                    key: value[key]
                    for key in ("itemId", "issueKey", "title", "trackerType")
                    if key in value
                }
                target["itemId"] = item_id
            else:
                continue
            if target["itemId"] in seen:
                continue
            seen.add(target["itemId"])
            result.append(target)
        return result

    def _fit_timeline_result(self, result: dict[str, Any]) -> dict[str, Any]:
        schema_discovery = result.get("source", {}).get("schemaDiscovery")
        if isinstance(schema_discovery, dict):
            projected_count = sum(item.get("primaryType") == "timeline-item" for item in result["items"])
            schema_discovery["projectedRowCount"] = projected_count
            schema_discovery["allLiveRowsProjected"] = projected_count == int(schema_discovery.get("liveRowCount") or 0)
        if self._json_size(result) > MAX_TIMELINE_RESULT_BYTES:
            raise ReaderError(
                "RESPONSE_TOO_LARGE",
                "The timeline exceeds the file projection size limit. Sync one release or launch, narrow the tag/date filters, or lower maxItems. No timeline file was replaced.",
                {"itemCount": len(result["items"]), "relationshipCount": len(result["relationships"]),
                 "maxBytes": MAX_TIMELINE_RESULT_BYTES},
            )
        return result

    def _render_milestone_markdown(
        self,
        sections: list[Mapping[str, Any]],
        as_of: datetime,
        lookahead_days: int,
    ) -> str:
        lines = [
            "# Milestone report",
            "",
            f"Generated for {as_of.date().isoformat()} with a {lookahead_days}-day lookahead.",
            "",
        ]
        if not sections:
            lines.extend(["No milestone tracker items were found.", ""])
            return "\n".join(lines)
        for section in sections:
            milestone = section["milestone"]
            reference = milestone.get("issueKey") or milestone["id"]
            counts = section.get("detailCounts") or {key: len(section[key]) for key in (
                "activeDependencies", "blockedItems", "waitingItems", "overdue", "upcoming", "validation",
            )}
            lines.extend(
                [
                    f"## {milestone['title']} ({reference})",
                    "",
                    f"- Schedule health: **{section['scheduleHealth']}**",
                    f"- Workflow: {milestone.get('workflow') or 'not set'}",
                    f"- Execution constraint: {milestone.get('executionConstraint') or 'clear'}",
                    f"- Risk: **{section['riskLevel']}**",
                    f"- Target: {milestone.get('dueDate') or 'not scheduled'}",
                    f"- Progress: {section['progress']}%",
                    f"- Deliverables: {section['completeCount']} of {section['deliverableCount']} complete",
                    f"- Active dependencies: {counts['activeDependencies']}",
                    f"- Execution blocked: {counts['blockedItems']}",
                    f"- Execution waiting: {counts['waitingItems']}",
                    f"- Overdue: {counts['overdue']}",
                    f"- Upcoming: {counts['upcoming']}",
                    f"- Validation findings: {counts['validation']}",
                    "",
                ]
            )
            if section.get("detailCounts"):
                lines.extend(["Detailed lists show up to three examples each.", ""])
            for heading, entries in (("Overdue work", section["overdue"]), ("Upcoming work", section["upcoming"])):
                if not entries:
                    continue
                lines.extend([f"### {heading}", ""])
                for item in entries:
                    item_ref = item.get("issueKey") or item["id"]
                    lines.append(
                        f"- {item['title']} ({item_ref}) — "
                        f"{item.get('forecastDate') or item.get('dueDate') or 'unscheduled'}"
                    )
                lines.append("")
            if section["validation"]:
                lines.extend(["### Validation", ""])
                for finding in section["validation"]:
                    lines.append(
                        f"- **{finding['severity'].upper()}** `{finding['code']}` — {finding['message']}"
                    )
                lines.append("")
        return "\n".join(lines)

    def _comment_page(
        self,
        tracker_id: str,
        raw_comments: Any,
        params: Mapping[str, Any],
        scope: WorkspaceScope,
    ) -> dict[str, Any]:
        cursor_scope = self._stable_fingerprint([scope.current, scope.paths, tracker_id, params.get("sinceMs")]) if scope.linked else None
        comments = raw_comments if isinstance(raw_comments, list) else []
        normalized = []
        for ordinal, raw in enumerate(comments):
            if not isinstance(raw, dict) or raw.get("deleted") is True:
                continue
            created_ms = self._timestamp_ms(raw.get("createdAt"))
            stable_id = raw.get("id")
            if not isinstance(stable_id, str) or not stable_id:
                seed = f"{tracker_id}|{created_ms}|{ordinal}"
                stable_id = f"generated-{hashlib.sha256(seed.encode('utf-8')).hexdigest()[:24]}"
            body = raw.get("body") if isinstance(raw.get("body"), str) else ""
            bounded_body, truncated = self._truncate(body, MAX_COMMENT_CHARS)
            updated = raw.get("updatedAt")
            normalized.append(
                {
                    "id": stable_id,
                    "body": bounded_body,
                    "createdAt": self._iso_from_ms(created_ms),
                    "updatedAt": None if updated is None else self._iso_from_ms(self._timestamp_ms(updated)),
                    "authorLabel": self._author_label(raw.get("authorIdentity")),
                    "truncated": truncated,
                    "_createdMs": created_ms,
                }
            )

        since_ms = params.get("sinceMs")
        if isinstance(since_ms, int):
            normalized = [item for item in normalized if item["_createdMs"] >= since_ms]

        reverse = params["order"] == "newest"
        normalized.sort(key=lambda item: (item["_createdMs"], item["id"]), reverse=reverse)

        cursor = params.get("cursor")
        if cursor:
            cursor_data = self._decode_cursor(cursor, params["order"], cursor_scope)
            cursor_key = (cursor_data["createdAt"], cursor_data["id"])
            if reverse:
                normalized = [
                    item for item in normalized if (item["_createdMs"], item["id"]) < cursor_key
                ]
            else:
                normalized = [
                    item for item in normalized if (item["_createdMs"], item["id"]) > cursor_key
                ]

        limit = params["limit"]
        page_items = normalized[:limit]
        has_more = len(normalized) > len(page_items)
        return {
            "comments": [self._public_comment(item) for item in page_items],
            "page": {
                "limit": limit,
                "returned": len(page_items),
                "hasMore": has_more,
                "nextCursor": self._encode_cursor(page_items[-1], params["order"], cursor_scope)
                if has_more and page_items
                else None,
            },
            "_cursorOrder": params["order"],
            "_cursorScope": cursor_scope,
        }

    def _fit_result(self, result: dict[str, Any]) -> dict[str, Any]:
        cursor_order = result.pop("_cursorOrder", "newest")
        cursor_scope = result.pop("_cursorScope", None)
        comments = result["comments"]
        while comments and self._json_size(result) > MAX_RESULT_BYTES:
            comments.pop()
            result["page"]["returned"] = len(comments)
            result["page"]["hasMore"] = True
            result["page"]["nextCursor"] = None
        if result["page"]["hasMore"] and comments:
            last_created = self._parse_iso_ms(comments[-1]["createdAt"], "createdAt")
            cursor_item = {
                "id": comments[-1]["id"],
                "_createdMs": last_created,
            }
            result["page"]["nextCursor"] = self._encode_cursor(cursor_item, cursor_order, cursor_scope)
        if self._json_size(result) > MAX_RESULT_BYTES:
            raise ReaderError(
                "RESPONSE_TOO_LARGE",
                "The tracker item cannot fit within the safe response limit.",
            )
        return result

    @staticmethod
    def _tracker_summary(row: sqlite3.Row, data: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "id": row["id"],
            "issueKey": row["issue_key"],
            "title": data.get("title") if isinstance(data.get("title"), str) else "Untitled tracker item",
            "archived": bool(row["archived"]),
        }

    def _source(
        self,
        schema_fingerprint: str,
        schema_discovery: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        source = {
            "backend": "sqlite",
            "mode": "read-only",
            "schemaAdapter": SCHEMA_ADAPTER,
            "schemaFingerprint": schema_fingerprint,
            "registryVersion": self._registry["version"],
            "registryOverrideActive": self._registry_override_active,
            "registryHash": self._registry_hash,
            "readerBundle": copy.deepcopy(self._bundle_diagnostics),
            "maxCustomFieldsDepth": self._custom_fields_max_depth,
        }
        if schema_discovery is not None:
            source["schemaDiscovery"] = dict(schema_discovery)
        return source

    def _registry_findings(self) -> list[dict[str, Any]]:
        if not self._registry_override_error:
            return []
        return [self._finding("registry-override-invalid", "warning", self._registry_override_error)]

    def _schema_discovery(
        self,
        workspace_path: str,
        connection: sqlite3.Connection,
    ) -> dict[str, Any]:
        tracker_type = "timeline-item"
        live_row = connection.execute(
            """
            SELECT COUNT(*)
            FROM tracker_items
            WHERE workspace = ?
              AND deleted_at IS NULL
              AND archived = 0
              AND type = ?
            """,
            (workspace_path, tracker_type),
        ).fetchone()
        live_row_count = int(live_row[0] or 0) if live_row is not None else 0
        registered_schema_path = self._registered_tracker_schema(
            workspace_path, tracker_type
        )
        registered = registered_schema_path is not None
        state = (
            "registered"
            if registered
            else "missing-with-live-rows"
            if live_row_count
            else "not-registered-no-live-rows"
        )
        discovery: dict[str, Any] = {
            "trackerType": tracker_type,
            "state": state,
            "registered": registered,
            "liveRowCount": live_row_count,
            "registryDirectory": ".nimbalyst/trackers",
            "registeredSchemaPath": registered_schema_path,
        }
        if state == "missing-with-live-rows":
            discovery["repair"] = {
                "mode": "manual-preview-required",
                "automaticMutation": False,
                "templateId": "tracker-plus/task-patch-v1",
                "targetRelativePath": ".nimbalyst/trackers/task.patch.yaml",
                "instruction": (
                    "timeline-item is retired. Register the bundled task patch, "
                    "then change each row's type to task with tracker_update. IDs "
                    "stay the same, so timeline-link relationships keep working."
                ),
            }
        return discovery

    @staticmethod
    def _registered_tracker_schema(
        workspace_path: str,
        tracker_type: str,
    ) -> str | None:
        schema_directory = Path(workspace_path) / ".nimbalyst" / "trackers"
        try:
            candidates = sorted(
                (
                    path
                    for path in schema_directory.iterdir()
                    if path.is_file()
                    and path.name.lower().endswith((".yaml", ".yml"))
                ),
                key=lambda path: path.name.lower(),
            )[:256]
        except OSError:
            return None

        type_pattern = re.compile(
            r"^\s*type\s*:\s*['\"]?([^'\"#\s]+)['\"]?\s*(?:#.*)?$",
            re.IGNORECASE | re.MULTILINE,
        )
        for candidate in candidates:
            try:
                with candidate.open("r", encoding="utf-8") as handle:
                    preview = handle.read(16_384)
            except (OSError, UnicodeError):
                continue
            match = type_pattern.search(preview)
            if match and match.group(1).lower() == tracker_type.lower():
                return f".nimbalyst/trackers/{candidate.name}"
        return None

    def _schema_discovery_findings(
        self,
        schema_discovery: Mapping[str, Any],
    ) -> list[dict[str, Any]]:
        if schema_discovery.get("state") != "missing-with-live-rows":
            return []
        live_row_count = int(schema_discovery.get("liveRowCount") or 0)
        noun = "row" if live_row_count == 1 else "rows"
        return [
            self._finding(
                "timeline-item-schema-missing-with-live-rows",
                "warning",
                (
                    f"The workspace has {live_row_count} live legacy timeline-item "
                    f"{noun}, but no timeline-item schema is registered in "
                    ".nimbalyst/trackers. Tracker+ preserved the rows. The type is "
                    "retired: convert them to tasks. Tracker+ will not mutate "
                    "tracker data or schema files."
                ),
            )
        ]

    @staticmethod
    def _validation_block(findings: list[dict[str, Any]]) -> dict[str, Any]:
        state = "fail" if any(item.get("severity") == "error" for item in findings) else (
            "warn" if any(item.get("code") not in {NO_RELEASE_EXCEPTION, TBD_RELEASE} for item in findings) else "pass"
        )
        return {
            "state": state,
            "findings": findings,
            "orphanCount": sum(item.get("code") == "orphan-endpoint" for item in findings),
            "duplicateCount": sum(
                item.get("code") in {"duplicate-active-membership", "duplicate-relationship"}
                for item in findings
            ),
            "cycleCount": sum(item.get("code") == "membership-cycle" for item in findings),
        }

    def _watermark(
        self,
        fingerprint: str,
        item_count: int,
        relationship_count: int,
        started: float,
        schema_discovery: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        watermark = {
            "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "schemaAdapter": SCHEMA_ADAPTER,
            "schemaFingerprint": fingerprint,
            "registryVersion": self._registry["version"],
            "registryOverrideActive": self._registry_override_active,
            "registryHash": self._registry_hash,
            "readerBundle": copy.deepcopy(self._bundle_diagnostics),
            "sourceItemCount": item_count,
            "sourceRelationshipCount": relationship_count,
            "durationMs": round((time.perf_counter() - started) * 1000, 2),
        }
        if schema_discovery is not None:
            watermark["schemaDiscovery"] = dict(schema_discovery)
        return watermark

    def _semantic_duplicate_findings(
        self,
        edges: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """Validate exact semantic identity only inside the selected edge set."""
        by_identity: dict[tuple[str, str, str, str, str], list[dict[str, Any]]] = {}
        for edge in edges:
            if edge.get("state") in {"retired", "unknown"}:
                continue
            identity = (
                str(edge.get("sourceId") or ""),
                str(edge.get("relationshipType") or ""),
                str(edge.get("targetId") or ""),
                str(edge.get("scopeRole") or ""),
                str(edge.get("contributionRole") or ""),
            )
            by_identity.setdefault(identity, []).append(edge)
        findings: list[dict[str, Any]] = []
        for identity, duplicates in sorted(by_identity.items()):
            if len(duplicates) < 2:
                continue
            ordered = sorted(duplicates, key=lambda edge: edge["id"])
            relationship_type = identity[1]
            code = (
                "duplicate-active-membership"
                if relationship_type == "part-of-launch"
                else "duplicate-relationship"
            )
            findings.append(
                self._finding(
                    code,
                    "error",
                    (
                        "Selected traversal contains exact duplicate semantic "
                        f"relationship {identity[0]} → {relationship_type} → {identity[2]}."
                    ),
                    item_ids=[identity[0], identity[2]],
                    relationship_ids=[edge["id"] for edge in ordered],
                )
            )
        return findings

    @staticmethod
    def _stable_fingerprint(value: Any) -> str:
        encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(encoded.encode("utf-8")).hexdigest()

    def _fit_graph_result(self, result: dict[str, Any], sort: list[dict[str, str]] | None = None, cursor_scope: str | None = None) -> dict[str, Any]:
        removed = False
        findings_trimmed = False
        # Trim against a margined budget: page continuation metadata and the
        # findings-truncated marker are appended after trimming, so trimming to
        # the exact limit can leave the final payload just over it.
        trim_budget = MAX_RESULT_BYTES - 512
        while self._json_size(result) > trim_budget and (result["boundaryNodes"] or result["nodes"] or result["edges"] or result["validation"]["findings"]):
            removed = True
            if result["boundaryNodes"]:
                result["boundaryNodes"].pop()
            elif result["nodes"]:
                result["nodes"].pop()
            elif result["edges"]:
                result["edges"].pop()
            else:
                result["validation"]["findings"].pop()
                findings_trimmed = True
        if removed:
            retained = {item["id"] for item in [*result["nodes"], *result["boundaryNodes"]]}
            result["edges"] = [edge for edge in result["edges"] if edge.get("sourceId") in retained and edge.get("targetId") in retained]
            result["page"]["truncated"] = True
            result["page"]["responseTruncated"] = True
            if sort:
                last_id = result["nodes"][-1]["id"] if result["nodes"] else result["edges"][-1]["id"] if result["edges"] else None
                if last_id:
                    result["page"]["nextCursor"] = encode_cursor(sort, last_id, cursor_scope)
        result["page"]["returnedCount"] = len(result["nodes"]) + len(result["boundaryNodes"])
        next_cursor = result["page"].get("nextCursor")
        result["page"]["hasMore"] = next_cursor is not None
        result["page"]["resultsComplete"] = next_cursor is None and not result["page"].get("truncated", False)
        result["page"]["continuationRequired"] = next_cursor is not None
        if findings_trimmed:
            result["validation"]["findings"].append(self._finding(
                "validation-findings-truncated", "warning",
                "Validation findings were truncated to keep the bounded response safe.",
            ))
            result["validation"]["state"] = "fail" if any(item.get("severity") == "error" for item in result["validation"]["findings"]) else "warn"
        if self._json_size(result) > MAX_RESULT_BYTES:
            raise ReaderError("RESPONSE_TOO_LARGE", "The graph response exceeded the safe response limit.")
        for item in result["nodes"]:
            for key in [entry for entry in item if entry.startswith("_")]:
                item.pop(key, None)
        return result

    @staticmethod
    def _encode_traversal_cursor(
        result_fingerprint: str,
        node_offset: int,
        edge_offset: int,
    ) -> str:
        payload = {
            "v": 1,
            "k": "g1",
            "r": result_fingerprint,
            "n": node_offset,
            "e": edge_offset,
        }
        return base64.urlsafe_b64encode(
            json.dumps(payload, separators=(",", ":")).encode("utf-8")
        ).decode("ascii").rstrip("=")

    @staticmethod
    def _decode_traversal_cursor(
        raw: Any,
        result_fingerprint: str,
        node_total: int,
        edge_total: int,
    ) -> tuple[int, int]:
        if raw is None:
            return 0, 0
        if not isinstance(raw, str):
            raise ReaderError("CURSOR_INVALID", "Traversal cursor must be opaque text.")
        try:
            payload = json.loads(
                base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))
            )
        except (ValueError, UnicodeError, json.JSONDecodeError, binascii.Error):
            raise ReaderError("CURSOR_INVALID", "The traversal cursor is invalid.") from None
        if (
            not isinstance(payload, Mapping)
            or payload.get("v") != 1
            or payload.get("k") != "g1"
            or payload.get("r") != result_fingerprint
            or isinstance(payload.get("n"), bool)
            or not isinstance(payload.get("n"), int)
            or isinstance(payload.get("e"), bool)
            or not isinstance(payload.get("e"), int)
            or not 0 <= payload["n"] <= node_total
            or not 0 <= payload["e"] <= edge_total
            or (payload["n"] == node_total and payload["e"] == edge_total)
        ):
            raise ReaderError(
                "CURSOR_INVALID",
                "The traversal cursor does not match the current complete graph.",
            )
        return payload["n"], payload["e"]

    def _fit_paginated_traversal_result(
        self,
        result: dict[str, Any],
        node_offset: int,
        edge_offset: int,
        node_total: int,
        edge_total: int,
        result_fingerprint: str,
    ) -> dict[str, Any]:
        findings_trimmed = False
        response_truncated = False
        initial_entity_count = (
            len(result["nodes"])
            + len(result["boundaryNodes"])
            + len(result["edges"])
        )

        def update_page() -> None:
            next_node_offset = node_offset + len(result["nodes"]) + len(result["boundaryNodes"])
            next_edge_offset = edge_offset + len(result["edges"])
            continuation_required = (
                next_node_offset < node_total or next_edge_offset < edge_total
            )
            result["page"].update({
                "returnedCount": len(result["nodes"]) + len(result["boundaryNodes"]),
                "returnedEdgeCount": len(result["edges"]),
                "nextCursor": (
                    self._encode_traversal_cursor(
                        result_fingerprint,
                        next_node_offset,
                        next_edge_offset,
                    )
                    if continuation_required
                    else None
                ),
                "hasMore": continuation_required,
                "truncated": continuation_required,
                "resultsComplete": not continuation_required,
                "continuationRequired": continuation_required,
                "responseTruncated": response_truncated,
            })

        def trim_to_budget() -> None:
            nonlocal findings_trimmed, response_truncated
            while self._json_size(result) > MAX_RESULT_BYTES and (
                result["edges"]
                or result["boundaryNodes"]
                or result["nodes"]
                or result["validation"]["findings"]
            ):
                response_truncated = True
                if result["edges"]:
                    result["edges"].pop()
                elif result["boundaryNodes"]:
                    result["boundaryNodes"].pop()
                elif result["validation"]["findings"]:
                    result["validation"]["findings"].pop()
                    findings_trimmed = True
                    result["validation"]["findingsComplete"] = False
                else:
                    result["nodes"].pop()
                update_page()

        # Fixed envelope fields participate in the byte budget from the first
        # measurement. This avoids a successful fit being invalidated by
        # metadata added after the trim loop.
        result["validation"]["findingsComplete"] = True
        update_page()
        trim_to_budget()

        if findings_trimmed:
            result["validation"]["findings"].append(self._finding(
                "validation-findings-truncated",
                "warning",
                "Validation findings were truncated to keep the bounded response safe.",
            ))
            result["validation"]["state"] = (
                "fail"
                if any(
                    item.get("severity") == "error"
                    for item in result["validation"]["findings"]
                )
                else "warn"
            )
            result["validation"]["findingsComplete"] = False
        update_page()
        trim_to_budget()
        if findings_trimmed:
            result["validation"]["state"] = (
                "fail"
                if any(
                    item.get("severity") == "error"
                    for item in result["validation"]["findings"]
                )
                else "warn"
            )
        update_page()
        if self._json_size(result) > MAX_RESULT_BYTES:
            raise ReaderError(
                "RESPONSE_TOO_LARGE",
                "The finalized paged traversal envelope exceeded the safe response limit.",
                {"cause": "fixed-envelope", "maxBytes": MAX_RESULT_BYTES},
            )
        if (
            result["page"]["continuationRequired"]
            and not result["nodes"]
            and not result["boundaryNodes"]
            and not result["edges"]
        ):
            raise ReaderError(
                "RESPONSE_TOO_LARGE",
                (
                    "A single paged traversal entity exceeded the safe response limit."
                    if initial_entity_count
                    else "The paged traversal could not make progress within the safe response limit."
                ),
                {
                    "cause": "entity" if initial_entity_count else "no-progress",
                    "maxBytes": MAX_RESULT_BYTES,
                },
            )
        for item in result["nodes"]:
            for key in [entry for entry in item if entry.startswith("_")]:
                item.pop(key, None)
        return result

    @staticmethod
    def _parse_type_tags(raw: Any) -> list[str]:
        if isinstance(raw, str):
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                return []
        else:
            parsed = raw
        return [item for item in parsed if isinstance(item, str)] if isinstance(parsed, list) else []

    @staticmethod
    def _bounded_string(value: Any, limit: int) -> str | None:
        if not isinstance(value, str):
            return None
        stripped = value.strip()
        return stripped[:limit] if stripped else None

    @staticmethod
    def _identity_label(identity: Any) -> str | None:
        if isinstance(identity, str) and identity.strip():
            value = identity.strip()
            return (value.split("@", 1)[0] if "@" in value else value)[:200]
        if not isinstance(identity, dict):
            return None
        for key in ("displayName", "gitName", "name", "username"):
            value = identity.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:200]
        return None

    @staticmethod
    def _date_string(value: Any) -> str | None:
        if isinstance(value, bool) or value is None:
            return None
        try:
            if isinstance(value, (int, float)):
                return datetime.fromtimestamp(value / 1000, timezone.utc).date().isoformat()
            if not isinstance(value, str) or not value.strip():
                return None
            normalized = value.strip()
            normalized = normalized[:-1] + "+00:00" if normalized.endswith("Z") else normalized
            return datetime.fromisoformat(normalized).date().isoformat()
        except (ValueError, OverflowError, OSError):
            return None

    @staticmethod
    def _date_time_string(value: Any) -> str | None:
        return value[:64] if isinstance(value, str) and value else None

    @staticmethod
    def _optional_date_ms(value: Any, field_name: str) -> int | None:
        if value is None:
            return None
        if not isinstance(value, str) or not value.strip():
            raise ReaderError("INVALID_PARAMS", f"{field_name} must be an ISO-8601 date or timestamp.")
        return NativeTrackerReader._parse_iso_ms(value.strip(), field_name)

    @staticmethod
    def _author_label(identity: Any) -> str:
        if not isinstance(identity, dict):
            return "Unknown author"
        for key in ("displayName", "gitName", "name", "username"):
            value = identity.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:200]
        return "Unknown author"

    @staticmethod
    def _truncate(value: str, limit: int) -> tuple[str, bool]:
        if len(value) <= limit:
            return value, False
        return value[:limit], True

    @staticmethod
    def _optional_string(value: Any) -> str | None:
        return value if isinstance(value, str) else None

    @staticmethod
    def _timestamp_ms(value: Any) -> int:
        if isinstance(value, bool):
            return 0
        if isinstance(value, (int, float)):
            return int(value)
        if isinstance(value, str):
            return NativeTrackerReader._parse_iso_ms(value, "comment timestamp")
        return 0

    @staticmethod
    def _parse_iso_ms(value: str, field_name: str) -> int:
        try:
            normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
            parsed = datetime.fromisoformat(normalized)
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return int(parsed.timestamp() * 1000)
        except (ValueError, OverflowError):
            raise ReaderError(
                "INVALID_PARAMS",
                f"{field_name} must be a valid ISO-8601 timestamp.",
            ) from None

    @staticmethod
    def _iso_from_ms(value: int) -> str:
        try:
            return datetime.fromtimestamp(value / 1000, timezone.utc).isoformat(timespec="milliseconds").replace(
                "+00:00", "Z"
            )
        except (ValueError, OverflowError, OSError):
            return "1970-01-01T00:00:00.000Z"

    @staticmethod
    def _encode_cursor(item: Mapping[str, Any], order: str, scope: str | None = None) -> str:
        payload = {
            "v": 1,
            "createdAt": item["_createdMs"],
            "id": item["id"],
            "order": order,
        }
        if scope:
            payload["scope"] = scope
        encoded = base64.urlsafe_b64encode(
            json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
        ).decode("ascii")
        return encoded.rstrip("=")

    @staticmethod
    def _decode_cursor(cursor: str, order: str, scope: str | None = None) -> dict[str, Any]:
        try:
            padding = "=" * (-len(cursor) % 4)
            payload = json.loads(base64.urlsafe_b64decode(cursor + padding).decode("utf-8"))
            if (
                not isinstance(payload, dict)
                or payload.get("v") != 1
                or payload.get("order") != order
                or payload.get("scope") != scope
                or not isinstance(payload.get("createdAt"), int)
                or not isinstance(payload.get("id"), str)
            ):
                raise ValueError
            return payload
        except (ValueError, UnicodeDecodeError, json.JSONDecodeError, binascii.Error):
            raise ReaderError("CURSOR_INVALID", "The pagination cursor is invalid or expired.") from None

    @staticmethod
    def _public_comment(item: Mapping[str, Any]) -> dict[str, Any]:
        return {key: value for key, value in item.items() if not key.startswith("_")}

    @staticmethod
    def _json_size(value: Any) -> int:
        return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
