"""HTTP integration tests for the graphical workspace."""

import json
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import quote

from memoquiz_forge.gui import create_server


class GraphicalInterfaceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.database = Path(self.directory.name) / "data" / "forge.db"
        self.server = create_server(self.database, port=0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.directory.cleanup()

    def request(self, path, payload=None, *, token=True, host=None):
        connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        headers = {}
        if host is not None:
            headers["Host"] = host
        if payload is not None:
            headers["Content-Type"] = "application/json"
            if token:
                headers["X-Forge-Token"] = self.server.token
        try:
            connection.request("GET" if payload is None else "POST", path,
                               body=None if payload is None else json.dumps(payload), headers=headers)
            response = connection.getresponse()
            body = response.read()
            if response.getheader("Content-Type").startswith("application/json"):
                body = json.loads(body)
            return response.status, body
        finally:
            connection.close()

    def add(self, **overrides):
        payload = {
            "question": "À quoi sert un index SQL ?",
            "answer": "À accélérer certaines recherches.",
            "domain": "sql", "concept": "indexes", "level": "basic", "tags": ["database"],
        }
        payload.update(overrides)
        status, result = self.request("/api/questions", payload)
        self.assertEqual(status, 200, result)
        return result["question"]

    def test_serves_packaged_assets_and_initializes_database(self):
        status, page = self.request("/")
        self.assertEqual(status, 200)
        self.assertIn(self.server.token.encode(), page)
        self.assertNotIn(b"__FORGE_TOKEN__", page)
        for asset in ("app.css", "app.js"):
            self.assertEqual(self.request("/" + asset)[0], 200)
        status, state = self.request("/api/state")
        self.assertEqual(status, 200)
        self.assertEqual(state["questions"], [])
        self.assertEqual(state["database"], str(self.database))

    def test_create_edit_validate_reject_and_duplicate_controls(self):
        question = self.add()
        self.assertEqual(question["status"], "draft")
        payload = {key: question[key] for key in ("question", "answer", "domain", "concept", "level", "tags")}
        self.assertEqual(self.request("/api/questions", payload)[0], 409)
        payload.update(answer="Une structure de recherche.", tags=[])
        status, result = self.request("/api/questions/1/edit", payload)
        self.assertEqual(status, 200)
        self.assertEqual(result["question"]["tags"], [])
        self.assertEqual(self.request("/api/questions/1/validate", {})[1]["question"]["status"], "validated")
        self.assertEqual(self.request("/api/questions/1/reject", {})[1]["question"]["status"], "rejected")
        self.assertEqual(self.request("/api/questions/99/reject", {})[0], 404)

    def test_import_is_transactional_and_bulk_validation_reports_missing_fields(self):
        item = {"question": "Question importée", "answer": "Réponse"}
        status, _ = self.request("/api/import", {"questions": [item, {"question": "Incomplète"}]})
        self.assertEqual(status, 400)
        self.assertEqual(self.request("/api/state")[1]["questions"], [])
        self.assertEqual(self.request("/api/import", {"questions": [item], "status": "validated"})[0], 400)
        self.assertEqual(self.request("/api/import", {"questions": [item]})[1]["imported"], 1)
        self.add()
        status, result = self.request("/api/validate-all", {"domain": "sql"})
        self.assertEqual(status, 200)
        self.assertEqual(result["validated"], 1)
        status, result = self.request("/api/validate-all", {})
        self.assertEqual(len(result["incomplete"]), 1)
        self.assertIn("domain", result["incomplete"][0]["problem"])

    def test_delete_removes_only_rejected_question_and_allows_reimport(self):
        question = self.add()
        other = self.add(question="À quoi sert git status ?", domain="git")
        payload = {key: question[key] for key in ("question", "answer", "domain", "concept", "level", "tags")}
        self.request("/api/questions/1/reject", {})
        self.assertEqual(len(self.request("/api/state")[1]["questions"]), 2)
        self.assertEqual(self.request("/api/questions", payload)[0], 409)

        status, result = self.request("/api/questions/1/delete", {})
        self.assertEqual(status, 200)
        self.assertEqual(result, {"deleted": 1})
        self.assertEqual(self.request("/api/state")[1]["questions"], [other])
        self.assertEqual(self.request("/api/questions/1/delete", {})[0], 404)
        self.assertEqual(self.request("/api/import", {"questions": [payload]})[1]["imported"], 1)

    def test_delete_requires_rejection_and_preserves_existing_export_file(self):
        self.add()
        self.assertEqual(self.request("/api/questions/1/delete", {})[0], 400)
        self.request("/api/questions/1/validate", {})
        self.assertEqual(self.request("/api/questions/1/delete", {})[0], 400)
        _, exported = self.request("/api/export", {"filename": "saved.json", "count": 1})
        before = Path(exported["path"]).read_bytes()
        self.request("/api/questions/1/reject", {})
        self.assertEqual(self.request("/api/questions/1/delete", {}, token=False)[0], 403)
        self.assertEqual(self.request("/api/questions/1/delete", {})[0], 200)
        self.assertEqual(self.request("/api/state")[1]["questions"], [])
        self.assertEqual(Path(exported["path"]).read_bytes(), before)

    def test_export_persists_download_and_marks_only_selected_rows(self):
        self.add()
        self.request("/api/questions/1/validate", {})
        self.add(question="À quoi sert git status ?", domain="git")
        self.request("/api/questions/2/validate", {})
        payload = {"filename": "série sql.json", "count": 20, "domain": "sql"}
        status, result = self.request("/api/export", payload)
        self.assertEqual(status, 200)
        self.assertEqual(result["exported"], 1)
        status, exported = self.request(quote(result["download"]))
        self.assertEqual(status, 200)
        self.assertEqual(set(exported[0]), {"question", "answer"})
        self.assertTrue(Path(result["path"]).is_file())
        rows = self.request("/api/state")[1]["questions"]
        self.assertEqual([row["exported"] for row in rows], [True, False])
        self.assertEqual(self.request("/api/export", {**payload, "domain": "git"})[0], 409)
        self.assertFalse(self.request("/api/state")[1]["questions"][1]["exported"])
        self.assertEqual(self.request("/api/export", {**payload, "domain": "git", "force": True})[1]["exported"], 1)
        self.assertEqual(self.request("/api/export", {"filename": "empty.json", "count": 2})[1]["exported"], 0)
        self.assertFalse((self.server.export_directory / "empty.json").exists())

    def test_rejects_foreign_requests_invalid_fields_and_export_paths(self):
        self.assertEqual(self.request("/api/questions", {}, token=False)[0], 403)
        self.assertEqual(self.request("/api/state", host="foreign.example")[0], 403)
        for payload in ({"question": [], "answer": "A"}, {"question": "Q", "answer": "A", "tags": "tag"}):
            self.assertEqual(self.request("/api/questions", payload)[0], 400)
        for filename in ("../forge.json", "/tmp/forge.json", "forge.txt"):
            self.assertEqual(self.request("/api/export", {"filename": filename, "count": 1})[0], 400)
        self.assertEqual(self.request("/api/export", {"filename": "test.json", "count": True})[0], 400)
        self.assertEqual(self.request("/exports/..%2Fforge.json")[0], 400)
        self.assertEqual(self.request("/api/validate-all", {"domain": []})[0], 400)
        self.assertEqual(self.request("/api/state")[1]["questions"], [])
