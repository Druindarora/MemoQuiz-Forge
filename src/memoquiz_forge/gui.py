"""Local browser interface, sharing the CLI's question operations."""

from __future__ import annotations

import json
import re
import secrets
import sqlite3
import webbrowser
from dataclasses import asdict
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from urllib.parse import unquote, urlsplit

from memoquiz_forge.database import DEFAULT_DATABASE_PATH, initialize_database
from memoquiz_forge.exporter import QuestionExportError, export_questions
from memoquiz_forge.importer import QuestionImportError, import_questions_payload
from memoquiz_forge.questions import (
    ALLOWED_LEVELS,
    ExactDuplicateError,
    QuestionNotFoundError,
    QuestionValidationError,
    add_question,
    delete_question,
    edit_question,
    get_question,
    list_questions,
    reject_question,
    validate_draft_questions,
    validate_question,
)


STATIC_DIRECTORY = Path(__file__).with_name("static")
MAX_BODY_SIZE = 8 * 1024 * 1024
EXPORT_NAME = re.compile(r"[\w][\w .-]*\.json", re.UNICODE)


def _filters(payload: dict) -> dict:
    filters = {}
    for field in ("domain", "concept", "level"):
        value = payload.get(field)
        if value is not None and not isinstance(value, str):
            raise ValueError(f"Le champ {field} doit être du texte.")
        if value:
            filters[field] = value
    if filters.get("level") not in ALLOWED_LEVELS | {None}:
        raise ValueError("Niveau de difficulté invalide.")
    return filters


def _question_fields(payload: dict) -> dict:
    fields = {}
    for field in ("question", "answer", "domain", "concept", "level"):
        if field in payload:
            if not isinstance(payload[field], str):
                raise ValueError(f"Le champ {field} doit être du texte.")
            fields[field] = payload[field]
    for field in ("question", "answer"):
        if not fields.get(field, "").strip():
            raise ValueError("La question et la réponse sont obligatoires.")
    if "tags" in payload:
        if not isinstance(payload["tags"], list) or not all(
            isinstance(tag, str) for tag in payload["tags"]
        ):
            raise ValueError("Les tags doivent être une liste de textes.")
        fields["tags"] = payload["tags"]
    return fields


class ForgeHTTPServer(ThreadingHTTPServer):
    """Loopback-only server, serializing mutations of the local workspace."""

    def __init__(self, database_path: Path, port: int = 8765):
        if not 0 <= port <= 65535:
            raise ValueError("Le port doit être compris entre 0 et 65535.")
        self.database_path = database_path.resolve()
        self.export_directory = self.database_path.parent / "exports"
        self.token = secrets.token_urlsafe(32)
        self.write_lock = Lock()
        super().__init__(("127.0.0.1", port), ForgeRequestHandler)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_port}"


class ForgeRequestHandler(BaseHTTPRequestHandler):
    server: ForgeHTTPServer

    def log_message(self, format: str, *args: object) -> None:
        """Keep the terminal focused on the launch URL and shutdown."""

    def _send(self, status: int, body: bytes, content_type: str, **headers: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        )
        for key, value in headers.items():
            self.send_header(key.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, payload: object, status: int = HTTPStatus.OK) -> None:
        self._send(status, json.dumps(payload, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def _local_request(self) -> bool:
        allowed_host = urlsplit(self.server.url).netloc
        if self.headers.get("Host") != allowed_host:
            self._json({"error": "Adresse locale invalide. Utilisez l’URL affichée dans le terminal."}, 403)
            return False
        return True

    def do_GET(self) -> None:
        if not self._local_request():
            return
        path = unquote(urlsplit(self.path).path)
        try:
            if path == "/api/state":
                questions = list_questions(self.server.database_path)
                self._json({
                    "questions": [asdict(question) for question in questions],
                    "database": str(self.server.database_path),
                    "export_directory": str(self.server.export_directory),
                })
            elif path in ("/", "/app.css", "/app.js"):
                name, content_type = {
                    "/": ("index.html", "text/html; charset=utf-8"),
                    "/app.css": ("app.css", "text/css; charset=utf-8"),
                    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
                }[path]
                body = (STATIC_DIRECTORY / name).read_bytes()
                if path == "/":
                    body = body.replace(b"__FORGE_TOKEN__", self.server.token.encode())
                self._send(200, body, content_type)
            elif path.startswith("/exports/"):
                name = path.removeprefix("/exports/")
                if not EXPORT_NAME.fullmatch(name):
                    self._json({"error": "Nom de fichier invalide."}, 400)
                    return
                export_path = self.server.export_directory / name
                if export_path.is_symlink():
                    self._json({"error": "Fichier indisponible."}, 404)
                    return
                self._send(200, export_path.read_bytes(), "application/json; charset=utf-8",
                           Content_Disposition="attachment")
            else:
                self._json({"error": "Page introuvable."}, 404)
        except FileNotFoundError:
            self._json({"error": "Fichier introuvable."}, 404)
        except (OSError, sqlite3.Error) as error:
            self._json({"error": str(error)}, 500)

    def do_POST(self) -> None:
        if not self._local_request():
            return
        if self.headers.get("X-Forge-Token") != self.server.token:
            self._json({"error": "Rechargez la page pour rétablir la connexion."}, 403)
            return
        if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
            self._json({"error": "Un contenu JSON est attendu."}, 415)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_BODY_SIZE:
                self._json({"error": "Le contenu doit faire entre 1 octet et 8 Mo."}, 413)
                return
            payload = json.loads(self.rfile.read(size))
            if not isinstance(payload, dict):
                raise ValueError("Un objet JSON est attendu.")
            with self.server.write_lock:
                result = self._action(urlsplit(self.path).path, payload)
            self._json(result)
        except QuestionNotFoundError as error:
            self._json({"error": str(error)}, 404)
        except (ExactDuplicateError, QuestionExportError) as error:
            self._json({"error": str(error)}, 409)
        except (ValueError, UnicodeError, QuestionValidationError, QuestionImportError) as error:
            self._json({"error": str(error)}, 400)
        except (OSError, sqlite3.Error) as error:
            self._json({"error": str(error)}, 500)

    def _action(self, path: str, payload: dict) -> dict:
        database = self.server.database_path
        if path == "/api/questions":
            result = add_question(database, **_question_fields(payload))
            return {**asdict(result), "question": asdict(get_question(database, result.id))}
        match = re.fullmatch(r"/api/questions/([1-9]\d*)/(edit|validate|reject|delete)", path)
        if match:
            question_id, action = int(match[1]), match[2]
            if action == "delete":
                return {"deleted": delete_question(database, question_id)}
            if action == "edit":
                result = edit_question(database, question_id, **_question_fields(payload))
            elif action == "validate":
                result = validate_question(database, question_id)
            else:
                result = reject_question(database, question_id)
            return {**asdict(result), "question": asdict(get_question(database, question_id))}
        if path == "/api/validate-all":
            return asdict(validate_draft_questions(database, **_filters(payload)))
        if path == "/api/import":
            status = payload.get("status", "draft")
            if status not in ("draft", "validated"):
                raise ValueError("Statut d’import invalide.")
            return asdict(import_questions_payload(database, payload.get("questions"), status=status))
        if path == "/api/export":
            name = payload.get("filename", "memoquiz-import.json")
            if not isinstance(name, str) or not EXPORT_NAME.fullmatch(name) or len(name) > 160:
                raise ValueError("Choisissez un nom de fichier .json sans chemin (160 caractères maximum).")
            count = payload.get("count")
            if type(count) is not int or count <= 0:
                raise ValueError("Le nombre de questions doit être un entier strictement positif.")
            force = payload.get("force", False)
            if type(force) is not bool:
                raise ValueError("L’option d’écrasement doit être un booléen.")
            self.server.export_directory.mkdir(parents=True, exist_ok=True)
            output_path = self.server.export_directory / name
            if output_path.is_symlink():
                raise ValueError("La destination ne peut pas être un lien symbolique.")
            result = export_questions(database, output_path, count=count, force=force, **_filters(payload))
            return {
                "exported": result.exported,
                "path": str(result.output_path) if result.output_path else None,
                "download": f"/exports/{name}" if result.output_path else None,
            }
        raise QuestionNotFoundError("Action introuvable.")


def create_server(database_path: Path = DEFAULT_DATABASE_PATH, *, port: int = 8765) -> ForgeHTTPServer:
    """Initialize a workspace and bind only to this machine."""
    server = ForgeHTTPServer(database_path, port)
    try:
        initialize_database(server.database_path)
    except Exception:
        server.server_close()
        raise
    return server


def serve(database_path: Path = DEFAULT_DATABASE_PATH, *, port: int = 8765, open_browser: bool = True) -> None:
    """Run until Ctrl+C, optionally opening the default browser."""
    with create_server(database_path, port=port) as server:
        print(f"MemoQuiz Forge — {server.url}", flush=True)
        print(f"Base locale : {server.database_path}", flush=True)
        print("Ctrl+C pour arrêter l’interface.", flush=True)
        if open_browser:
            webbrowser.open(server.url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nInterface arrêtée.")
