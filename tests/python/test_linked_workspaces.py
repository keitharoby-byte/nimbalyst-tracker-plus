import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from reader.contracts import ReaderError
from reader.database import NativeTrackerReader


class LinkedWorkspaceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        home = Path(temporary.name)
        home_patch = patch("reader.workspaces.Path.home", return_value=home)
        home_patch.start()
        self.addCleanup(home_patch.stop)
        self.config = home / ".nimbalyst" / "tracker-workspaces.json"
        self.config.parent.mkdir()
        self.cell, self.hub, self.other = (str(home / name) for name in ("Companion", "Factory-Common", "Other"))
        self.configure([{"path": self.hub, "readOnly": True}])
        self.db = home / "tracker.sqlite"
        self.reader = NativeTrackerReader(self.db)
        schema = Path(__file__).resolve().parents[2] / "fixtures/sql/tracker-schema-current.sql"
        with closing(sqlite3.connect(self.db)) as db:
            db.executescript(schema.read_text())
            db.execute("ALTER TABLE tracker_items ADD COLUMN local_key TEXT")
            rows = [
                (self.hub, "release", "FAC-1017", None, "release", {}),
                (self.hub, "plan", "FAC-1033", "FAC.5", "task", {"comments": [{"body": "Ready", "createdAt": 1234}]}),
                (self.hub, "feature", "PRE-467", None, "feature", {}),
                (self.hub, "private", None, "DEI.18", "task", {"title": "local-only title"}),
                (self.hub, "legacy", "LC-42", None, "task", {}),
                (self.cell, "work", "CMP-1", "CMP.1", "task", {
                    "collection": {"issueKey": "FAC-1017"}, "blocks": ["PRE-467"], "implements": "PRE-467",
                }),
                (self.cell, "unrelated", "CMP-2", "CMP.2", "idea", {}),
                (self.other, "outside", "OUT-1", "OUT.1", "task", {}),
            ]
            for workspace, item_id, key, local, kind, fields in rows:
                db.execute("""INSERT INTO tracker_items
                    (workspace,id,issue_key,local_key,type,data,created,updated,last_indexed)
                    VALUES (?,?,?,?,?,?,'2026-01-01','2026-01-01','2026-01-01')""",
                           (workspace, item_id, key, local, kind, json.dumps({"title": item_id, **fields})))
            db.commit()

    def configure(self, links):
        self.config.write_text(json.dumps({"workspaces": {self.cell: {"linkedTrackerWorkspaces": links}}}), encoding="utf-8")

    def get(self, key, workspace=None):
        return self.reader.get_with_comments({"workspacePath": workspace or self.cell, "trackerId": key})

    def test_get_and_local_key_diagnostics(self):
        result = self.get("FAC-1033")
        self.assertEqual(result["tracker"]["sourceWorkspace"], "Factory-Common")
        self.assertTrue(result["tracker"]["linked"])
        self.assertTrue(result["tracker"]["linkReadOnly"])
        self.assertIn("Tracker Scribe", result["tracker"]["writeGuidance"])
        self.assertEqual(result["comments"][0]["body"], "Ready")
        for key in ("DEI.18", "LC-42", "FAC.5", "private"):
            with self.subTest(key=key), self.assertRaises(ReaderError) as caught:
                self.get(key)
            self.assertEqual(caught.exception.code, "TRACKER_OTHER_WORKSPACE")
            self.assertIn("This row lives in another workspace (Factory-Common)", caught.exception.message)
            self.assertIn("Tracker Scribe", caught.exception.message)
            self.assertNotIn("local-only title", str(caught.exception.to_dict()))
        self.assertEqual(self.get("CMP.1")["tracker"]["id"], "work")
        with self.assertRaises(ReaderError) as inbound:
            self.get("CMP.1", self.hub)
        self.assertEqual(inbound.exception.code, "TRACKER_OTHER_WORKSPACE")
        self.assertEqual(self.get("DEI.18", self.hub)["tracker"]["id"], "private")
        with self.assertRaises(ReaderError) as caught:
            self.get("OUT.1")
        self.assertEqual(caught.exception.code, "TRACKER_NOT_FOUND")

    def test_query_pages_cover_exactly_the_direct_sources(self):
        self.configure([self.hub])
        request = {"workspacePath": self.cell, "where": {"field": "type", "op": "eq", "value": "task"},
                   "sort": [{"field": "id", "direction": "asc"}], "limit": 1}
        nodes = []
        while True:
            result = self.reader.query_items(request)
            nodes.extend(result["nodes"])
            self.assertEqual(result["page"]["totalCount"], 4)
            if result["page"]["resultsComplete"]:
                break
            request["cursor"] = result["page"]["nextCursor"]
        self.assertEqual([n["id"] for n in nodes], ["legacy", "plan", "private", "work"])
        self.assertEqual([n["keyScope"] for n in nodes], ["local", "organization", "local", "organization"])
        self.assertEqual(nodes[-1]["sourceWorkspace"], "Companion")
        self.assertTrue(all(n["linkReadOnly"] for n in nodes[:-1]))
        self.assertFalse(nodes[-1]["linkReadOnly"])
        self.assertNotIn("writeGuidance", nodes[-1])
        self.assertEqual(nodes[-2]["localKey"], "DEI.18")
        self.configure([])
        with self.assertRaises(ReaderError) as caught:
            self.reader.query_items(request)
        self.assertEqual(caught.exception.code, "CURSOR_INVALID")
        del request["cursor"]
        result = self.reader.query_items(request)
        self.assertEqual(result["page"]["totalCount"], 1)
        self.assertNotIn("sourceWorkspace", result["nodes"][0])

    def test_release_traversal_follows_incoming_members_and_feature_links(self):
        result = self.reader.traverse_graph({"workspacePath": self.hub, "roots": ["FAC-1017"]})
        self.assertEqual({n["id"] for n in result["nodes"]}, {"release", "work"})
        self.assertEqual(result["edges"][0]["sourceWorkspace"], "Companion")
        with self.assertRaises(ReaderError) as caught:
            self.reader.traverse_graph({"workspacePath": self.hub, "roots": ["CMP-2"]})
        self.assertEqual(caught.exception.code, "ROOT_NOT_FOUND")
        result = self.reader.traverse_graph({
            "workspacePath": self.cell, "roots": ["CMP-1"],
            "expand": {"relationshipTypes": ["implements", "depends-on"], "direction": "both", "maxDepth": 1},
        })
        self.assertEqual({(e["sourceId"], e["relationshipType"], e["targetId"]) for e in result["edges"]},
                         {("work", "implements", "feature"), ("feature", "depends-on", "work")})
        with self.assertRaises(ReaderError) as caught:
            self.reader.traverse_graph({"workspacePath": self.cell, "roots": ["DEI.18"]})
        self.assertEqual(caught.exception.code, "TRACKER_OTHER_WORKSPACE")

    def test_ambiguous_reference_is_scoped_to_affected_results(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE tracker_items SET issue_key='PRE-467' WHERE id='plan'")
            db.commit()
        for item_id, is_ambiguous in (("release", False), ("work", True)):
            result = self.reader.query_items({
                "workspacePath": self.cell, "where": {"field": "id", "op": "eq", "value": item_id},
            })
            self.assertEqual([node["id"] for node in result["nodes"]], [item_id])
            self.assertEqual(any(f["code"] == "ambiguous-relationship-key"
                                 for f in result["validation"]["findings"]), is_ambiguous)
        result = self.reader.traverse_graph({"workspacePath": self.cell, "roots": ["FAC-1017"]})
        self.assertIn("release", {node["id"] for node in result["nodes"]})

    def test_paged_edges_match_a_single_page_with_reciprocal_fields(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE tracker_items SET data=json_set(data,'$.items',json('[\"CMP-1\"]')) WHERE id='release'")
            db.execute("UPDATE tracker_items SET data=json_set(data,'$.blockers',json('[\"CMP-1\"]')) WHERE id='feature'")
            db.commit()
        request = {"workspacePath": self.cell, "where": {"field": "type", "op": "in", "value": ["task", "release", "feature"]}}
        expected = self.reader.query_items(request)["edges"]
        self.assertEqual(len(expected), 3)
        paged = []
        while True:
            result = self.reader.query_items({**request, "limit": 1})
            paged.extend(result["edges"])
            if not result["page"]["hasMore"]:
                break
            request["cursor"] = result["page"]["nextCursor"]
        self.assertEqual(sorted(paged, key=lambda edge: edge["id"]), expected)

    def test_archived_local_rows_remain_readable_with_an_outgoing_link(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE tracker_items SET archived=1 WHERE id IN ('work','plan')")
            db.commit()
        self.assertEqual(self.get("CMP-1")["tracker"]["id"], "work")
        with self.assertRaises(ReaderError) as caught:
            self.get("FAC-1033")
        self.assertEqual(caught.exception.code, "TRACKER_NOT_FOUND")

    def test_query_launch_rollup_includes_dependencies_with_issue_key_endpoints(self):
        with closing(sqlite3.connect(self.db)) as db:
            entries = (
                ("launch", "FAC-1018", "launch", {"title": "Launch"}),
                ("member-link", None, "timeline-link", {
                    "sourceItem": {"itemId": "work"}, "targetItem": {"itemId": "launch"},
                    "relationshipType": "part-of-launch", "status": "active", "scopeRole": "core",
                }),
                ("blocking-link", None, "timeline-link", {
                    "sourceItem": {"issueKey": "CMP-1"}, "targetItem": {"itemId": "plan"},
                    "relationshipType": "depends-on", "status": "active", "hardness": "hard-serial",
                }),
            )
            for item_id, key, kind, data in entries:
                db.execute("""INSERT INTO tracker_items
                    (workspace,id,issue_key,type,data,created,updated,last_indexed)
                    VALUES (?,?,?,?,?,'2026-01-01','2026-01-01','2026-01-01')""",
                           (self.hub, item_id, key, kind, json.dumps(data)))
            db.commit()
        result = self.reader.query_items({
            "workspacePath": self.cell, "where": {"field": "id", "op": "eq", "value": "launch"},
        })
        self.assertEqual(result["nodes"][0]["launchRollup"]["activeHardBlockers"], 1)

    def test_composed_traversal_accepts_its_selected_linked_row_ids(self):
        query_path = Path(self.cell) / ".nimbalyst" / "tracker-plus.queries.json"
        query_path.parent.mkdir(parents=True)
        query_path.write_text(json.dumps({
            "version": 1,
            "queries": {
                "workspace-linked-selector": {
                    "version": 1, "kind": "composed", "params": [],
                    "definition": {
                        "mode": "composed-v1",
                        "select": {"where": {"field": "id", "op": "eq", "value": "private"}},
                        "traverse": {},
                    },
                }
            },
        }), encoding="utf-8")
        result = self.reader.traverse_graph({
            "workspacePath": self.cell, "savedQuery": {"id": "workspace-linked-selector", "params": {}},
        })
        self.assertEqual([node["id"] for node in result["nodes"]], ["private"])
        with self.assertRaises(ReaderError) as caught:
            self.reader.traverse_graph({"workspacePath": self.cell, "roots": ["private"]})
        self.assertEqual(caught.exception.code, "TRACKER_OTHER_WORKSPACE")

    def test_ambiguous_issue_keys_and_invalid_links_fail_closed(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("UPDATE tracker_items SET issue_key='FAC-1033' WHERE id='work'")
            db.commit()
        with self.assertRaises(ReaderError) as caught:
            self.get("FAC-1033")
        self.assertEqual(caught.exception.code, "TRACKER_AMBIGUOUS")
        self.configure([self.hub, "relative"])
        with self.assertRaises(ReaderError) as caught:
            self.get("FAC-1033")
        self.assertEqual(caught.exception.code, "TRACKER_LINK_CONFIG_INVALID")
