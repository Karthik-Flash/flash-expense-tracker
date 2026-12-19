"""CORS allows exactly what the app sends (D-104). The app and the API are on different
origins (Vercel and Render), so every write is preceded by a preflight; a header missing
here makes the browser drop the write before it is sent (the 4F-B bug). The list of what the
app sends is read from frontend/src/api/headers.ts."""

import re
from pathlib import Path

from fastapi.testclient import TestClient

from app import main

HEADERS_TS = Path(__file__).resolve().parents[2] / "frontend" / "src" / "api" / "headers.ts"
ALLOWED = "http://localhost:5173"  # the default CORS_ORIGINS in tests


def client_lists() -> tuple[set[str], set[str], set[str]]:
    text = HEADERS_TS.read_text(encoding="utf-8")
    block = text.split("export const HEADER = {", 1)[1].split("}", 1)[0]
    headers = set(re.findall(r":\s*'([^']+)'", block))
    methods = set(
        re.findall(r"'([A-Z]+)'", text.split("export const METHODS", 1)[1].split("\n")[0])
    )
    exposed = set(re.findall(r"'([^']+)'", text.split("export const EXPOSED", 1)[1].split("\n")[0]))
    return headers, methods, exposed


def test_the_api_allows_exactly_the_client_lists() -> None:
    headers, methods, exposed = client_lists()
    assert {"Idempotency-Key", "X-Defer-Recompute", "Authorization"} <= headers
    assert set(main.REQUEST_HEADERS) == headers
    assert set(main.METHODS) == methods and set(main.EXPOSED) == exposed


def preflight(client: TestClient, origin: str, method: str, headers: set[str]):
    return client.options(
        "/api/v1/senders/s_any",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": method,
            "Access-Control-Request-Headers": ", ".join(sorted(headers)),
        },
    )


def test_a_preflight_for_every_write_is_allowed_from_the_app_origin() -> None:
    headers, methods, _ = client_lists()
    with TestClient(main.app) as client:
        for method in methods:
            answer = preflight(client, ALLOWED, method, headers)
            assert answer.status_code == 200, (method, answer.text)
            assert answer.headers["access-control-allow-origin"] == ALLOWED
            allowed = {
                h.strip().lower() for h in answer.headers["access-control-allow-headers"].split(",")
            }
            assert {h.lower() for h in headers} <= allowed
            assert method in answer.headers["access-control-allow-methods"]


def test_another_origin_or_an_unknown_header_is_refused() -> None:
    headers, _, _ = client_lists()
    with TestClient(main.app) as client:
        other = preflight(client, "https://evil.example", "PUT", headers)
        assert other.status_code == 400 and "access-control-allow-origin" not in other.headers
        extra = preflight(client, ALLOWED, "PUT", headers | {"X-Not-Ours"})
        assert extra.status_code == 400
        assert main.allowed_origins(["*", "https://evil.example"]) == []


def test_the_android_app_origin_when_listed_in_cors_origins() -> None:
    """5A (D-125): the Capacitor WebView is https://localhost. It is allowed only when
    CORS_ORIGINS lists it, exactly (no port), with the same headers as the Vercel app."""
    from fastapi.middleware.cors import CORSMiddleware

    android = main.CAPACITOR_ORIGIN
    assert android == "https://localhost"
    assert main.allowed_origins([android, "https://localhost:8443", "https://localhost.evil"]) == [
        android
    ]
    headers, methods, _ = client_lists()
    wrapped = CORSMiddleware(main.app, **main.cors_options([main.VERCEL_ORIGIN, android]))
    with TestClient(wrapped) as client:
        for method in methods:
            answer = preflight(client, android, method, headers)
            assert answer.status_code == 200, (method, answer.text)
            assert answer.headers["access-control-allow-origin"] == android
        assert preflight(client, "https://localhost:8443", "PUT", headers).status_code == 400
        read = client.get("/health", headers={"Origin": android})
        assert read.headers["access-control-allow-origin"] == android
        assert "etag" in read.headers["access-control-expose-headers"].lower()


def test_etag_is_exposed_to_the_app() -> None:
    with TestClient(main.app) as client:
        answer = client.get("/health", headers={"Origin": ALLOWED})
        assert answer.headers["access-control-allow-origin"] == ALLOWED
        assert "etag" in answer.headers["access-control-expose-headers"].lower()


def test_the_request_log_names_templates_never_values(capsys) -> None:
    from app import requestlog

    lines = []
    handler = requestlog.log.handlers[0]
    emit = handler.emit
    handler.emit = lambda record: lines.append(record.getMessage())
    try:
        with TestClient(main.app) as client:
            preflight(client, ALLOWED, "PUT", {"Idempotency-Key"})
            client.get("/api/v1/transactions/987654?month=2026-01")
    finally:
        handler.emit = emit
    assert lines[0].startswith("OPTIONS /api/v1/senders/{sender_id} 200 ")
    assert lines[1].startswith("GET /api/v1/transactions/{txn_id} ")
    assert all(
        "987654" not in line and "2026-01" not in line and "s_any" not in line for line in lines
    )


def test_500_and_503_db_errors_preserve_cors_headers_and_structured_code() -> None:
    """D-190: unhandled 500s and SQLAlchemy DB connectivity errors (503) stay inside CORS so
    Android WebView (https://localhost) reads the true status/code instead of Failed to fetch."""
    from fastapi import FastAPI
    from fastapi.middleware.cors import CORSMiddleware
    from sqlalchemy.exc import InterfaceError, OperationalError
    from sqlalchemy.exc import TimeoutError as SQLAlchemyTimeoutError

    probe = FastAPI(debug=False)

    @probe.get("/boom")
    def boom():
        raise RuntimeError("TEST unexpected crash")

    @probe.get("/db-op")
    def db_op():
        raise OperationalError("SELECT 1", {}, Exception("connection refused"))

    @probe.get("/db-iface")
    def db_iface():
        raise InterfaceError("SELECT 1", {}, Exception("connection closed"))

    @probe.get("/db-pool")
    def db_pool():
        raise SQLAlchemyTimeoutError("QueuePool limit overflow")

    probe.add_middleware(main.ErrorBoundary)
    probe.add_middleware(
        CORSMiddleware, **main.cors_options([main.VERCEL_ORIGIN, main.CAPACITOR_ORIGIN])
    )

    android = main.CAPACITOR_ORIGIN
    with TestClient(probe, raise_server_exceptions=False) as client:
        r500 = client.get("/boom", headers={"Origin": android})
        assert r500.status_code == 500
        assert r500.headers["access-control-allow-origin"] == android
        assert r500.json() == {"detail": "Internal server error", "code": "server_error"}

        for path in ("/db-op", "/db-iface", "/db-pool"):
            r503 = client.get(path, headers={"Origin": android})
            assert r503.status_code == 503, path
            assert r503.headers["access-control-allow-origin"] == android
            assert r503.json() == {
                "detail": "Database temporarily unavailable",
                "code": "db_unavailable",
            }

        # Disallowed origin must NEVER receive Access-Control-Allow-Origin even on error.
        evil = client.get("/db-op", headers={"Origin": "https://evil.example"})
        assert evil.status_code == 503
        assert "access-control-allow-origin" not in evil.headers


def test_main_app_db_failure_returns_503_with_cors_on_real_route() -> None:
    """Verify the wired main.app middleware stack catches DB OperationalError inside CORS."""
    from fastapi.middleware.cors import CORSMiddleware
    from sqlalchemy.exc import OperationalError

    from app.db import get_session

    def broken_session():
        raise OperationalError("SELECT 1", {}, Exception("TEST pooler down"))

    main.app.dependency_overrides[get_session] = broken_session
    try:
        # Test main.app's own wired CORSMiddleware directly (no extra wrapper).
        with TestClient(main.app, raise_server_exceptions=False) as direct:
            r_direct = direct.get(
                "/api/v1/sync/snapshot",
                headers={"Origin": ALLOWED, "Authorization": "Bearer fake"},
            )
            assert r_direct.status_code == 503
            assert r_direct.headers["access-control-allow-origin"] == ALLOWED
            assert r_direct.json() == {
                "detail": "Database temporarily unavailable",
                "code": "db_unavailable",
            }

        wrapped = CORSMiddleware(
            main.app, **main.cors_options([main.VERCEL_ORIGIN, main.CAPACITOR_ORIGIN])
        )
        with TestClient(wrapped, raise_server_exceptions=False) as client:
            res = client.get(
                "/api/v1/sync/snapshot",
                headers={"Origin": main.CAPACITOR_ORIGIN, "Authorization": "Bearer fake"},
            )
            assert res.status_code == 503
            assert res.headers["access-control-allow-origin"] == main.CAPACITOR_ORIGIN
            assert res.json() == {
                "detail": "Database temporarily unavailable",
                "code": "db_unavailable",
            }
    finally:
        main.app.dependency_overrides.clear()
