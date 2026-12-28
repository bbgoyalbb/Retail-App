"""
Retail Management API — entry point.

All route logic lives in routers/. This file handles:
  - App + DB setup
  - Middleware
  - Static file serving
  - Startup / shutdown lifecycle

IMPORTANT: The in-memory rate limiter (auth.py) is single-worker only.
If running with multiple uvicorn workers, rate limiting will not work correctly.
For production with multiple workers, use Redis-backed rate limiting.
"""
from contextlib import asynccontextmanager
from fastapi import FastAPI, Request, Depends
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.cors import CORSMiddleware
from starlette.middleware.gzip import GZipMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
from dotenv import load_dotenv
import os
import time
import uuid
import logging
from logging.handlers import RotatingFileHandler
from pathlib import Path

from network_config import build_cors_allowlist

import auth as auth_module  # noqa: F401 — imported for side-effects (security obj)

ROOT_DIR = Path(__file__).parent

def _sanitize_environment_from_bom(env_path: Path) -> None:
    if not env_path.exists():
        return
    try:
        raw = env_path.read_bytes()
    except OSError:
        return

    if raw.startswith(b"\xef\xbb\xbf"):
        env_path.write_text(raw.decode("utf-8-sig"), encoding="utf-8", newline="\n")

    for key in list(os.environ):
        if key.startswith("\ufeff"):
            value = os.environ.pop(key)
            os.environ[key.lstrip("\ufeff")] = value


_sanitize_environment_from_bom(ROOT_DIR / ".env")
load_dotenv(ROOT_DIR / ".env")

# ==========================================
# LOGGING
# ==========================================
log_file = ROOT_DIR / "server.log"
error_log_file = ROOT_DIR / "errors.log"

# JSON formatter for structured logging
class JsonFormatter(logging.Formatter):
    def format(self, record):
        import json
        log_entry = {
            "timestamp": self.formatTime(record, self.datefmt),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
            "module": record.module,
            "function": record.funcName,
            "line": record.lineno,
        }
        if record.exc_info:
            log_entry["exception"] = self.formatException(record.exc_info)
        return json.dumps(log_entry)

logging.basicConfig(
    level=logging.INFO,
    format="%(message)s",
    handlers=[
        logging.StreamHandler(),
        RotatingFileHandler(log_file, maxBytes=10 * 1024 * 1024, backupCount=5, encoding="utf-8"),
    ],
)
logger = logging.getLogger(__name__)

# Apply JSON formatter to all handlers
for handler in logging.getLogger().handlers:
    handler.setFormatter(JsonFormatter())

# Separate error logger for stack traces
error_logger = logging.getLogger("error_logger")
error_logger.setLevel(logging.ERROR)
error_handler = RotatingFileHandler(error_log_file, maxBytes=50 * 1024 * 1024, backupCount=10, encoding="utf-8")
error_handler.setFormatter(JsonFormatter())
error_logger.addHandler(error_handler)

# Suppress WinError 10054 noise (browser forcibly closes SSL on Windows)
logging.getLogger("asyncio").setLevel(logging.CRITICAL)

# ==========================================
# DATABASE
# ==========================================
mongo_url = os.environ.get("MONGO_URL")
db_name = os.environ.get("DB_NAME")
if not mongo_url:
    raise RuntimeError(
        "MONGO_URL is not set. Add it to backend/.env before starting the server."
    )
if not db_name:
    raise RuntimeError(
        "DB_NAME is not set. Add it to backend/.env before starting the server."
    )

# Database connection with retry logic and exponential backoff
import asyncio
from pymongo.errors import ConnectionFailure, ServerSelectionTimeoutError

async def connect_to_mongo_with_retry(url: str, db_name: str, max_retries: int = 5, initial_delay: float = 1.0):
    """Connect to MongoDB with exponential backoff retry logic."""
    retry_count = 0
    delay = initial_delay
    
    while retry_count < max_retries:
        try:
            client = AsyncIOMotorClient(url, serverSelectionTimeoutMS=5000)
            # Test connection
            await client.admin.command('ping')
            db = client[db_name]
            logger.info(f"Successfully connected to MongoDB on attempt {retry_count + 1}")
            return client, db
        except (ConnectionFailure, ServerSelectionTimeoutError) as e:
            retry_count += 1
            if retry_count >= max_retries:
                logger.error(f"Failed to connect to MongoDB after {max_retries} attempts")
                raise RuntimeError(f"Could not connect to MongoDB after {max_retries} attempts: {e}")
            
            logger.warning(f"MongoDB connection attempt {retry_count} failed, retrying in {delay}s...")
            await asyncio.sleep(delay)
            delay *= 2  # Exponential backoff
    
    raise RuntimeError(f"Could not connect to MongoDB after {max_retries} attempts")

# Use synchronous connection for module-level initialization
# This is acceptable for startup, but retry logic will be handled in lifespan
client = AsyncIOMotorClient(mongo_url, serverSelectionTimeoutMS=5000)
db = client[db_name]

# Inject db into the shared deps module BEFORE any router is imported.
# This maintains compatibility with the existing global `db` imports
# in routers while we transition to `Depends(get_db)`.
import importlib, importlib.util, sys  # noqa: E402
_spec = importlib.util.spec_from_file_location(
    "routers.deps", ROOT_DIR / "routers" / "deps.py"
)
_deps = importlib.util.module_from_spec(_spec)
sys.modules["routers.deps"] = _deps  # register before routers load
_spec.loader.exec_module(_deps)
_deps.set_db(db)

# ==========================================
# LIFECYCLE
# ==========================================
@asynccontextmanager
async def lifespan(app: FastAPI):
    from pymongo import ASCENDING, DESCENDING

    await db.items.create_index("id",      unique=True)
    await db.items.create_index("ref")
    await db.items.create_index("barcode")
    await db.items.create_index("name")
    await db.items.create_index("date")
    await db.items.create_index("order_no")
    await db.items.create_index("karigar")
    await db.items.create_index("cancelled")
    await db.items.create_index([("cancelled", ASCENDING), ("date", DESCENDING)])
    await db.items.create_index([("cancelled", ASCENDING), ("name", ASCENDING)])

    await db.items.create_index([(  "tailoring_status", ASCENDING), ("date",            DESCENDING)])
    await db.items.create_index([(  "ref",              ASCENDING), ("fabric_pay_mode",  ASCENDING)])
    await db.items.create_index([(  "name",             ASCENDING), ("fabric_pay_mode",  ASCENDING)])
    await db.items.create_index([(  "tailoring_status", ASCENDING), ("labour_paid",      ASCENDING)])
    await db.items.create_index([(  "embroidery_status", ASCENDING), ("emb_labour_paid",  ASCENDING)])
    await db.items.create_index([(  "embroidery_status", ASCENDING), ("date",             DESCENDING)])
    await db.items.create_index("fabric_pay_mode")
    await db.items.create_index("tailoring_pay_mode")
    await db.items.create_index("embroidery_pay_mode")
    await db.items.create_index("addon_pay_mode")

    await db.items.create_index("fabric_pay_date")
    await db.items.create_index("tailoring_pay_date")
    await db.items.create_index("embroidery_pay_date")
    await db.items.create_index("addon_pay_date")
    await db.items.create_index("delivery_date")
    await db.items.create_index([("delivery_date", ASCENDING), ("tailoring_status", ASCENDING)])
    await db.items.create_index(
        [("name", "text"), ("barcode", "text"), ("ref", "text"), ("order_no", "text"), ("karigar", "text"), ("addon_desc", "text")],
        name="items_text_search"
    )

    await db.advances.create_index("id",   unique=True)
    await db.advances.create_index("ref")
    await db.advances.create_index("date")
    await db.advances.create_index([("ref",  ASCENDING), ("date",  ASCENDING)])
    await db.advances.create_index([("date", ASCENDING), ("tally", ASCENDING)])
    await db.items.create_index("created_at")
    await db.settings.create_index("key", unique=True)
    await db.token_blocklist.create_index("jti", unique=True)
    await db.token_blocklist.create_index("created_at", expireAfterSeconds=86400)
    await db.audit_logs.create_index("username")
    await db.audit_logs.create_index("action")
    await db.audit_logs.create_index([("timestamp", DESCENDING)])
    await db.counters.create_index("created_at", expireAfterSeconds=86400 * 90)
    # Custom bill refs are claimed here so concurrent creates can't duplicate
    # a ref (the items.find_one pre-check alone is racy).
    await db.bill_refs.create_index("ref", unique=True)

    # Error logging indexes
    await db.error_logs.create_index("error_id", unique=True)
    await db.error_logs.create_index("timestamp")
    await db.error_logs.create_index("resolved")
    await db.error_logs.create_index("error_type")
    await db.error_logs.create_index([("path", 1), ("timestamp", -1)])

    # Bug report indexes
    await db.bug_reports.create_index("report_id", unique=True)
    await db.bug_reports.create_index("timestamp")
    await db.bug_reports.create_index("status")
    await db.bug_reports.create_index("priority")
    await db.bug_reports.create_index("username")

    # User collection indexes (Fix 2.7)
    await db.users.create_index("username", unique=True)
    await db.users.create_index("role")
    await db.users.create_index("is_active")

    logger.info("MongoDB indexes ensured.")

    yield

    client.close()


# ==========================================
# APP
# ==========================================
_debug = os.environ.get("DEBUG", "false").lower() == "true"
app = FastAPI(
    title="Retail Management API",
    version="2.0.0",
    description="Full-featured retail management system for fabric shops and tailoring businesses.",
    lifespan=lifespan,
    # API docs are disabled by default (internal app — no public schema
    # disclosure). Set ENABLE_API_DOCS=1 to re-enable for development.
    docs_url="/docs" if os.environ.get("ENABLE_API_DOCS") else None,
    redoc_url="/redoc" if os.environ.get("ENABLE_API_DOCS") else None,
    openapi_url="/openapi.json" if os.environ.get("ENABLE_API_DOCS") else None,
    openapi_tags=[
        {"name": "Bills", "description": "Bill creation and dashboard"},
        {"name": "Tailoring", "description": "Tailoring order management"},
        {"name": "Job Work", "description": "Embroidery tracking"},
        {"name": "Reports", "description": "Revenue and customer analytics"},
        {"name": "Settlements", "description": "Payment processing"},
        {"name": "Auth", "description": "Authentication and user management"},
    ],
)

# Attach db to app state for use in Depends(get_db)
app.state.db = db

# Max upload size: 50 MB
MAX_UPLOAD_SIZE = 50 * 1024 * 1024

# ==========================================
# ROUTERS
# ==========================================
from routers import (  # noqa: E402
    bills_router, tailoring_router, jobwork_router,
    settlements_router, daybook_router, labour_router,
    advances_router, orders_router, items_router,
    reports_router, data_router, auth_router,
)
# Note: metrics router requires prometheus_client dependency
# Uncomment the following line after adding prometheus_client to requirements.txt
# from routers.metrics import setup_metrics  # noqa: E402

PREFIX = "/api"
app.include_router(bills_router,       prefix=PREFIX)
app.include_router(tailoring_router,   prefix=PREFIX)
app.include_router(jobwork_router,     prefix=PREFIX)
app.include_router(settlements_router, prefix=PREFIX)
app.include_router(daybook_router,     prefix=PREFIX)
app.include_router(labour_router,      prefix=PREFIX)
app.include_router(advances_router,    prefix=PREFIX)
app.include_router(orders_router,      prefix=PREFIX)
app.include_router(items_router,       prefix=PREFIX)
app.include_router(reports_router,     prefix=PREFIX)
app.include_router(data_router,        prefix=PREFIX)
app.include_router(auth_router,        prefix=PREFIX)

# Setup metrics endpoint (requires prometheus_client dependency)
# setup_metrics(app)

# ==========================================
# MIDDLEWARE
# ==========================================
# NOTE: Middleware must be registered BEFORE routes so Starlette wraps them correctly.

# CORS — allow localhost plus private LAN/static IPs without a brittle one-off allowlist.
# The runtime accepts values from CORS_ORIGINS and also falls back to safe local defaults.
cors_origins = os.environ.get("CORS_ORIGINS")
allow_origins, allow_origin_regex = build_cors_allowlist(
    cors_origins,
    debug=os.environ.get("DEBUG", "").lower() == "true",
)

app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=allow_origins if allow_origins and allow_origins != ["*"] else ["*"],
    allow_origin_regex=allow_origin_regex,
    allow_methods=["*"],
    allow_headers=["*"],
    max_age=600,  # Cache preflight requests for 10 minutes
)

app.add_middleware(GZipMiddleware, minimum_size=2048)  # 2KB threshold for gzip efficiency


# ==========================================
# SECURITY HEADERS MIDDLEWARE (Fix 1.4)
# ==========================================
@app.middleware("http")
async def security_headers(request: Request, call_next):
    """Add security headers to all responses."""
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "SAMEORIGIN"
    response.headers["X-XSS-Protection"] = "1; mode=block"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    # Permissions-Policy removed - was blocking camera on self-signed HTTPS
    return response


# ==========================================
# GLOBAL RATE LIMITING MIDDLEWARE (Fix 1.5)
# ==========================================
# Single-worker in-memory rate limiter for all endpoints
# 200 requests per minute per IP, stricter for expensive endpoints
_RATE_LIMIT_MAX = 200
_RATE_LIMIT_WINDOW = 60  # 1 minute in seconds

# Fixed-window rate limiter: ip -> (window_start_monotonic, count).
# A TTLCache counter refreshes its TTL on every hit, so a busy IP's
# counter would never expire under continuous traffic. Fixed windows
# reset deterministically every _RATE_LIMIT_WINDOW seconds.
_global_rate_limits: dict = {}

@app.middleware("http")
async def global_rate_limit(request: Request, call_next):
    """Apply global rate limiting to all endpoints."""
    # Skip rate limiting for GET requests (read-only)
    if request.method == "GET":
        return await call_next(request)

    client_ip = request.client.host if request.client else "unknown"
    try:
        now = time.monotonic()
        window_start, count = _global_rate_limits.get(client_ip, (0.0, 0))
        if now - window_start >= _RATE_LIMIT_WINDOW:
            window_start, count = now, 0
        if count >= _RATE_LIMIT_MAX:
            return JSONResponse(
                status_code=429,
                content={"detail": f"Rate limit exceeded. Maximum {_RATE_LIMIT_MAX} requests per minute."}
            )
        _global_rate_limits[client_ip] = (window_start, count + 1)
        # Opportunistic sweep so the dict can't grow unboundedly.
        if len(_global_rate_limits) > 5000:
            stale = [k for k, (ws, _) in _global_rate_limits.items() if now - ws >= _RATE_LIMIT_WINDOW]
            for k in stale:
                _global_rate_limits.pop(k, None)
    except Exception:
        pass  # Fail open on rate limit errors

    return await call_next(request)


# ==========================================
# ERROR LOGGING MIDDLEWARE
@app.middleware("http")
async def limit_upload_size(request: Request, call_next):
    if request.method in ("POST", "PUT", "PATCH"):
        content_length = request.headers.get("content-length")
        try:
            too_large = content_length is not None and int(content_length) > MAX_UPLOAD_SIZE
        except ValueError:
            too_large = False
        if too_large:
            return JSONResponse(
                {"detail": f"Request body too large. Maximum allowed size is {MAX_UPLOAD_SIZE // (1024 * 1024)}MB."},
                status_code=413,
            )
    return await call_next(request)


# GET endpoints that may be cached — but only with revalidation.
# "no-cache" forces the browser to revalidate every request, so
# data:changed-driven refetches always hit the network and users never
# see stale money/settings data. Mutations (POST/PUT/DELETE) always
# receive no-store.
_CACHEABLE_GETS: tuple = (
    "/api/settings/public",
    "/api/settings",
    "/api/dashboard",
    "/api/customers",
    "/api/labour/karigars",
    "/api/jobwork/filters",
    "/api/reports/summary",
    "/api/reports/revenue",
    "/api/reports/customers",
    "/api/daybook/dates",
    "/api/daybook/pending-count",
)

@app.middleware("http")
async def cache_control(request: Request, call_next):
    response = await call_next(request)
    if request.method != "GET":
        response.headers["Cache-Control"] = "no-store"
        return response
    path = request.url.path
    if any(path == k or path.startswith(k + "?") for k in _CACHEABLE_GETS):
        response.headers["Cache-Control"] = "no-cache"
    elif path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    elif not (path.startswith("/static/") or path.startswith("/uploads/")):
        # SPA shell (index.html) and other non-API GETs — must always revalidate
        # so a rebuilt frontend bundle is picked up. Hashed /static assets keep
        # their default caching since their filenames change on every build.
        response.headers["Cache-Control"] = "no-store"
    return response


# ==========================================
# ERROR HANDLING & BUG REPORTING
# ==========================================
@app.middleware("http")
async def error_logging_middleware(request: Request, call_next):
    """Log unhandled Python exceptions and 5xx responses.
    NOTE: HTTPExceptions raised by FastAPI endpoints are handled by FastAPI's own
    exception handlers and do NOT reach this middleware as exceptions — they return
    normal responses. This middleware fires only for truly unhandled Python errors.
    """
    try:
        response = await call_next(request)
        # Also log unexpected 5xx responses that slipped through without raising
        if response.status_code >= 500:
            error_logger.warning(f"5xx response {response.status_code} for {request.method} {request.url.path}")
        return response
    except Exception as exc:
        import traceback
        from datetime import datetime, timezone

        # Build detailed error context with UUID for uniqueness (Fix 3.8)
        error_id = f"err_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:8]}"
        stack_trace = traceback.format_exc()

        # Get request body safely — body may be consumed for form/multipart requests
        try:
            body = getattr(request, "_body", None) or await request.body()
            body_preview = body[:1000].decode('utf-8', errors='replace') if body else ""
        except Exception:
            body_preview = "<body unavailable — likely consumed by form parser>"

        client_ip = request.headers.get("x-forwarded-for", request.client.host if request.client else "unknown")
        user_agent = request.headers.get("user-agent", "unknown")

        # Build log entry
        log_entry = f"""
ERROR ID: {error_id}
METHOD: {request.method}
URL: {request.url}
CLIENT IP: {client_ip}
USER AGENT: {user_agent}
BODY PREVIEW: {body_preview[:500]}

STACK TRACE:
{stack_trace}
"""
        # Log to file
        error_logger.error(log_entry)

        # Store in MongoDB for dashboard viewing
        try:
            await db.error_logs.insert_one({
                "error_id": error_id,
                "timestamp": datetime.now(timezone.utc),
                "method": request.method,
                "path": str(request.url.path),
                "query_params": dict(request.query_params),
                "client_ip": client_ip,
                "user_agent": user_agent,
                "error_type": type(exc).__name__,
                "error_message": str(exc),
                "stack_trace": stack_trace,
                "body_preview": body_preview[:1000],
                "resolved": False,
            })
        except Exception as db_err:
            error_logger.error(f"Failed to store error in DB: {db_err}")

        # Return generic error to client (don't leak internals)
        return JSONResponse(
            status_code=500,
            content={
                "detail": "Internal server error",
                "error_id": error_id,
                "message": "The error has been logged. Please report this error ID to support."
            }
        )


# Import auth dependency for bug report endpoint
from routers.deps import get_current_user_dep

@app.post("/api/bug-report", include_in_schema=False)
async def submit_bug_report(request: Request, current_user: dict = Depends(get_current_user_dep)):
    """Receive bug reports from frontend with full context. Requires authentication (Fix 1.7)."""
    from datetime import datetime, timezone

    try:
        data = await request.json()
    except Exception:
        data = {}

    # Extract bug report fields — coerce to expected types so malformed
    # payloads can't crash the endpoint.
    title = str(data.get("title") or "Untitled Bug Report")[:200]
    description = str(data.get("description") or "")[:5000]
    page = str(data.get("page") or "unknown")[:200]
    user_agent = str(data.get("userAgent") or request.headers.get("user-agent", "unknown"))[:500]
    console_logs = data.get("consoleLogs", [])
    if not isinstance(console_logs, list):
        console_logs = []
    console_logs = [str(entry)[:1000] for entry in console_logs[:100]]
    username = str(data.get("username") or "anonymous")[:100]

    # Generate report ID with UUID for uniqueness (Fix 3.9)
    report_id = f"bug_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:8]}"

    # Build bug report document
    bug_report = {
        "report_id": report_id,
        "timestamp": datetime.now(timezone.utc),
        "username": current_user.get("username", username),  # Use authenticated user (Fix 1.7)
        "title": title,
        "description": description,
        "page": page,
        "user_agent": user_agent,
        "console_logs": console_logs,  # already type-checked and capped above
        "client_ip": request.headers.get("x-forwarded-for", request.client.host if request.client else "unknown"),
        "status": "new",  # new, investigating, resolved, wontfix
        "priority": "normal",  # low, normal, high, critical
        "resolved_at": None,
        "resolution_notes": None,
    }

    # Store in MongoDB
    try:
        await db.bug_reports.insert_one(bug_report)
        logger.info(f"Bug report submitted: {report_id} - {title}")
    except Exception as e:
        error_logger.error(f"Failed to store bug report: {e}")
        return JSONResponse(
            status_code=500,
            content={"detail": "Failed to submit bug report"}
        )

    # Also log to file for immediate visibility
    log_entry = f"""
BUG REPORT: {report_id}
USER: {current_user.get('username', username)} (authenticated)
PAGE: {page}
TITLE: {title}
DESCRIPTION: {description[:500]}
CONSOLE LOGS: {len(console_logs)} entries
"""
    error_logger.error(log_entry)

    return {
        "report_id": report_id,
        "message": "Bug report submitted successfully. Thank you!",
        "status": "received"
    }


# ==========================================
# STATIC FILES & HEALTH
# ==========================================
uploads_dir = ROOT_DIR / "static" / "uploads"
uploads_dir.mkdir(parents=True, exist_ok=True)
app.mount("/uploads", StaticFiles(directory=uploads_dir), name="uploads")

@app.get("/health", tags=["Health"])
async def health_check():
    try:
        await db.command("ping")
        return {"status": "ok", "database": "connected"}
    except Exception as exc:
        return JSONResponse({"status": "error", "database": str(exc)}, status_code=503)


build_dir = ROOT_DIR.parent / "frontend" / "build"
static_dir = build_dir / "static"
if static_dir.exists():
    app.mount("/static", StaticFiles(directory=static_dir), name="react-static")

    # Serve root-level files (manifest.json, favicon.ico, etc.) before SPA fallback
    @app.get("/manifest.json", include_in_schema=False)
    async def serve_manifest():
        return FileResponse(str(build_dir / "manifest.json"))

    @app.get("/{full_path:path}", include_in_schema=False)
    async def spa_fallback(full_path: str):
        # Unknown /api/* paths must 404 as JSON — never serve the SPA shell,
        # which would mask missing endpoints as HTML "successes".
        if full_path == "api" or full_path.startswith("api/"):
            return JSONResponse({"detail": "Not found"}, status_code=404)
        return FileResponse(str(build_dir / "index.html"))


