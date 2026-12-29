"""Sign-in, sessions, roles and user management.

Every /api route is denied unless `enforce` allows it, so a new endpoint is
protected without doing anything. Roles:
  viewer    read everything
  operator  viewer + scan, edit inventory, blocks and dependencies, discovery
  admin     operator + manage users

Passwords are hashed with scrypt. A session is a random token in an HttpOnly
cookie; only its SHA-256 is stored, so a database leak yields no usable session.

Recovery if every admin is locked out:
  docker compose exec backend python -m app.auth reset <username>
"""

import base64
import hashlib
import hmac
import logging
import os
import re
import secrets
import sys
from datetime import timedelta
from typing import Literal
from urllib.parse import urlsplit

import psycopg
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import audit
from .database import pool

log = logging.getLogger("ipsphere.auth")

router = APIRouter(prefix="/api/auth", tags=["Authentication"])
users_router = APIRouter(prefix="/api/users", tags=["Users"])

COOKIE = "ipsphere_session"
COOKIE_SECURE = os.getenv("COOKIE_SECURE", "false").lower() == "true"  # true when served over HTTPS
SESSION_TTL = timedelta(hours=float(os.getenv("SESSION_HOURS", "8")))
REMEMBER_TTL = timedelta(days=float(os.getenv("SESSION_REMEMBER_DAYS", "30")))
# Activity keeps a session alive, but never past this age: a stolen cookie stops working.
SESSION_MAX_AGE = timedelta(hours=float(os.getenv("SESSION_MAX_HOURS", "24")))
TOUCH_EVERY = timedelta(seconds=60)

MAX_FAILURES_USER = 5
MAX_FAILURES_IP = 20
LOCK_WINDOW = timedelta(minutes=15)

MIN_PASSWORD = 10
MAX_PASSWORD = 128
SCRYPT = {"n": 2**15, "r": 8, "p": 1}
SCRYPT_MAXMEM = 64 * 1024 * 1024

BAD_LOGIN = "Incorrect username or password"
USERNAME_RE = re.compile(r"[a-z0-9][a-z0-9._-]{1,31}")
Role = Literal["admin", "operator", "viewer"]

MIGRATIONS = """
CREATE TABLE IF NOT EXISTS users (
    id                   SERIAL PRIMARY KEY,
    username             TEXT NOT NULL UNIQUE,
    full_name            TEXT,
    password_hash        TEXT NOT NULL,
    role                 TEXT NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
    active               BOOLEAN NOT NULL DEFAULT true,
    must_change_password BOOLEAN NOT NULL DEFAULT false,
    last_login           TIMESTAMPTZ,
    last_login_ip        TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    remember   BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

-- Keyed by name or address, not user id, so unknown usernames lock the same way
-- as real ones and the response reveals nothing about which accounts exist.
CREATE TABLE IF NOT EXISTS login_attempts (
    key          TEXT PRIMARY KEY,
    failed       INT NOT NULL,
    window_start TIMESTAMPTZ NOT NULL,
    locked_until TIMESTAMPTZ
);
"""


def migrate() -> None:
    with pool.connection() as conn:
        conn.execute(MIGRATIONS)


def bootstrap() -> None:
    """Create the first admin on an empty users table."""
    with pool.connection() as conn:
        if conn.execute("SELECT 1 FROM users LIMIT 1").fetchone():
            return
        username = normalize_username(os.getenv("ADMIN_USERNAME") or "admin")
        password = os.getenv("ADMIN_PASSWORD") or ""
        generated = not password
        if generated:
            password = secrets.token_urlsafe(12)
        conn.execute(
            """INSERT INTO users (username, full_name, password_hash, role, must_change_password)
               VALUES (%s, 'Administrator', %s, 'admin', true)""",
            (username, hash_password(password)),
        )
    audit.record(audit.SYSTEM, "users", "Added user", username, "First admin account")
    if generated:
        log.warning("Created admin user '%s' with temporary password: %s", username, password)
    else:
        log.warning("Created admin user '%s' from ADMIN_PASSWORD", username)


# ---------------------------------------------------------------- passwords

def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, maxmem=SCRYPT_MAXMEM, **SCRYPT)
    encode = lambda b: base64.b64encode(b).decode()
    return f"scrypt${SCRYPT['n']}${SCRYPT['r']}${SCRYPT['p']}${encode(salt)}${encode(digest)}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, n, r, p, salt, digest = stored.split("$")
        expected = base64.b64decode(digest)
        actual = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
                                maxmem=SCRYPT_MAXMEM, dklen=len(expected))
    except ValueError:
        return False
    return hmac.compare_digest(actual, expected)


# Verified against when the username doesn't exist, so timing doesn't reveal it.
DUMMY_HASH = hash_password(secrets.token_urlsafe(16))


def check_policy(password: str, username: str) -> None:
    if len(password) < MIN_PASSWORD:
        raise HTTPException(400, f"Password must be at least {MIN_PASSWORD} characters")
    if username.lower() in password.lower():
        raise HTTPException(400, "Password must not contain the username")


def normalize_username(value: str) -> str:
    name = value.strip().lower()
    if not USERNAME_RE.fullmatch(name):
        raise HTTPException(400, "Username must be 2-32 characters: letters, digits, dot, dash or underscore")
    return name


# ---------------------------------------------------------------- lockout

def _user_key(username: str) -> str:
    """Hashed: this is whatever was typed, which may be a misplaced password."""
    return "user:" + hashlib.sha256(username.encode()).hexdigest()


def _lock_seconds(conn, keys: list[str]) -> int:
    row = conn.execute(
        """SELECT ceil(extract(epoch FROM max(locked_until) - now()))::int AS seconds
           FROM login_attempts WHERE key = ANY(%s) AND locked_until > now()""",
        (keys,),
    ).fetchone()
    return row["seconds"] or 0


def _record_failure(conn, key: str, limit: int) -> None:
    failed = conn.execute(
        """INSERT INTO login_attempts AS a (key, failed, window_start) VALUES (%(k)s, 1, now())
           ON CONFLICT (key) DO UPDATE SET
               failed       = CASE WHEN a.window_start < now() - %(w)s THEN 1 ELSE a.failed + 1 END,
               window_start = CASE WHEN a.window_start < now() - %(w)s THEN now() ELSE a.window_start END,
               locked_until = NULL
           RETURNING failed""",
        {"k": key, "w": LOCK_WINDOW},
    ).fetchone()["failed"]
    if failed >= limit:
        conn.execute("UPDATE login_attempts SET locked_until = now() + %s WHERE key = %s", (LOCK_WINDOW, key))


def _throw_if_locked(seconds: int) -> None:
    if seconds:
        minutes = max(1, round(seconds / 60))
        raise HTTPException(429, f"Too many failed attempts. Try again in {minutes} minute{'s' if minutes != 1 else ''}.",
                            headers={"Retry-After": str(seconds)})


# ---------------------------------------------------------------- sessions

def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def session_user(token: str) -> dict | None:
    if not token:
        return None
    with pool.connection() as conn:
        user = conn.execute(
            """SELECT u.id, u.username, u.full_name, u.role, u.must_change_password, u.last_login,
                      s.remember, now() - s.last_seen AS idle
               FROM sessions s JOIN users u ON u.id = s.user_id
               WHERE s.token_hash = %s AND s.expires_at > now() AND u.active
                 AND s.created_at > now() - CASE WHEN s.remember THEN %s ELSE %s END""",
            (_token_hash(token), REMEMBER_TTL, SESSION_MAX_AGE),
        ).fetchone()
        if user and user["idle"] > TOUCH_EVERY:
            conn.execute(
                "UPDATE sessions SET last_seen = now(), expires_at = now() + %s WHERE token_hash = %s",
                (REMEMBER_TTL if user["remember"] else SESSION_TTL, _token_hash(token)),
            )
    return user


def revoke_sessions(conn, user_id: int, keep_token: str | None = None) -> None:
    conn.execute(
        "DELETE FROM sessions WHERE user_id = %s AND token_hash IS DISTINCT FROM %s",
        (user_id, _token_hash(keep_token) if keep_token else None),
    )


def _public_user(u: dict) -> dict:
    return {k: u[k] for k in ("id", "username", "full_name", "role", "must_change_password")}


# ---------------------------------------------------------------- access control

PUBLIC = {("POST", "/api/auth/login"), ("GET", "/api/health")}
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
# Personal settings every role may change (the handlers check the rest).
SELF_SERVICE = ("/api/saved-filters",)
ADMIN_ONLY = ("/api/users", "/api/activity", "/api/backups", "/api/alerts/settings")


def _denied(status: int, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail}, status_code=status)


def _permitted(role: str, method: str, path: str) -> bool:
    if any(path == p or path.startswith(p + "/") for p in ADMIN_ONLY):
        return role == "admin"
    if path.startswith("/api/auth/") or method in SAFE_METHODS:
        return True
    if any(path == p or path.startswith(p + "/") for p in SELF_SERVICE):
        return True
    return role in ("admin", "operator")


async def enforce(request: Request, call_next):
    """HTTP middleware: the only gate between the network and every /api route."""
    method, path = request.method, request.scope["path"]
    if not path.startswith("/api"):
        return await call_next(request)

    # SameSite stops other sites, but not another app on this host on another port.
    origin = request.headers.get("origin")
    cross_origin = method not in SAFE_METHODS and origin and urlsplit(origin).netloc != request.headers.get("host")
    public = (method, path) in PUBLIC

    user = None
    if cross_origin or not public:
        user = await run_in_threadpool(session_user, request.cookies.get(COOKIE))
    if cross_origin:
        if user:  # a real session used from another page: worth seeing in the log
            await audit.denied(request, user, "Cross-origin request refused")
        return _denied(403, "Cross-origin request refused")

    if public:
        return await audit.track(request, call_next, None)
    if not user:
        return _denied(401, "Sign in required")
    if user["must_change_password"] and not path.startswith("/api/auth/"):
        return _denied(403, "Change your password to continue")
    if not _permitted(user["role"], method, path):
        await audit.denied(request, user, f"Not allowed for role {user['role']}")
        return _denied(403, "Your role doesn't allow this action")

    request.state.user = user
    return await audit.track(request, call_next, user)


# ---------------------------------------------------------------- sign-in

class LoginRequest(BaseModel):
    username: str = Field(..., max_length=64)
    password: str = Field(..., max_length=MAX_PASSWORD)
    remember: bool = False


class PasswordChange(BaseModel):
    current_password: str = Field(..., max_length=MAX_PASSWORD)
    new_password: str = Field(..., max_length=MAX_PASSWORD)


@router.post("/login")
def login(req: LoginRequest, request: Request, response: Response):
    username = req.username.strip().lower()
    ip = audit.client_ip(request)
    keys = [_user_key(username), f"ip:{ip}"]

    with pool.connection() as conn:
        _throw_if_locked(_lock_seconds(conn, keys))
        user = conn.execute("SELECT * FROM users WHERE username = %s", (username,)).fetchone()

    # People type passwords into this box by mistake, and a password can look just
    # like a username. So text that isn't a real account never goes in any log.
    known_name = username if user else audit.UNKNOWN_USER
    audit.note(actor=known_name)

    # Outside the transaction: scrypt is deliberately slow.
    password_ok = verify_password(req.password, user["password_hash"] if user else DUMMY_HASH)

    with pool.connection() as conn:
        if not (password_ok and user and user["active"]):
            _record_failure(conn, keys[0], MAX_FAILURES_USER)
            _record_failure(conn, keys[1], MAX_FAILURES_IP)
            conn.commit()
            log.warning("Failed sign-in for '%s' from %s", known_name, ip)
            reason = "Unknown username" if not user else "Wrong password" if not password_ok else "Account inactive"
            audit.note(detail=reason)
            if _lock_seconds(conn, keys):
                audit.note(detail=f"{reason}; locked for {int(LOCK_WINDOW.total_seconds() / 60)} minutes")
            _throw_if_locked(_lock_seconds(conn, keys))
            raise HTTPException(401, BAD_LOGIN)

        conn.execute("DELETE FROM login_attempts WHERE key = %s", (keys[0],))
        conn.execute("DELETE FROM sessions WHERE expires_at <= now()")
        conn.execute("DELETE FROM login_attempts WHERE window_start < now() - %s AND COALESCE(locked_until, now()) <= now()", (LOCK_WINDOW,))
        token = secrets.token_urlsafe(32)
        ttl = REMEMBER_TTL if req.remember else SESSION_TTL
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, remember, expires_at) VALUES (%s, %s, %s, now() + %s)",
            (_token_hash(token), user["id"], req.remember, ttl),
        )
        conn.execute("UPDATE users SET last_login = now(), last_login_ip = %s WHERE id = %s", (ip, user["id"]))

    response.set_cookie(
        COOKIE, token, httponly=True, samesite="strict", secure=COOKIE_SECURE, path="/",
        max_age=int(ttl.total_seconds()) if req.remember else None,
    )
    log.info("Sign-in for '%s' from %s", username, ip)
    return _public_user(user)


@router.post("/logout", status_code=204)
def logout(request: Request, response: Response):
    with pool.connection() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = %s", (_token_hash(request.cookies.get(COOKIE, "")),))
    response.delete_cookie(COOKIE, path="/")


@router.get("/me")
def me(request: Request):
    return _public_user(request.state.user)


@router.post("/password")
def change_password(req: PasswordChange, request: Request):
    me_ = request.state.user
    key = _user_key(me_["username"])
    with pool.connection() as conn:
        _throw_if_locked(_lock_seconds(conn, [key]))
        stored = conn.execute("SELECT password_hash FROM users WHERE id = %s", (me_["id"],)).fetchone()["password_hash"]

    if not verify_password(req.current_password, stored):
        audit.note(detail="Current password was wrong")
        with pool.connection() as conn:
            _record_failure(conn, key, MAX_FAILURES_USER)
        raise HTTPException(400, "Current password is incorrect")
    check_policy(req.new_password, me_["username"])
    if req.new_password == req.current_password:
        raise HTTPException(400, "New password must be different from the current one")

    with pool.connection() as conn:
        conn.execute(
            "UPDATE users SET password_hash = %s, must_change_password = false, updated_at = now() WHERE id = %s",
            (hash_password(req.new_password), me_["id"]),
        )
        revoke_sessions(conn, me_["id"], keep_token=request.cookies.get(COOKIE))
    return {"changed": True}


# ---------------------------------------------------------------- user management (admin)

class UserCreate(BaseModel):
    username: str = Field(..., max_length=64)
    full_name: str | None = Field(None, max_length=128)
    role: Role = "viewer"
    password: str = Field(..., max_length=MAX_PASSWORD)
    must_change_password: bool = True


class UserUpdate(BaseModel):
    full_name: str | None = Field(None, max_length=128)
    role: Role | None = None
    active: bool | None = None


class PasswordReset(BaseModel):
    password: str = Field(..., max_length=MAX_PASSWORD)
    must_change_password: bool = True


USER_COLUMNS = """u.id, u.username, u.full_name, u.role, u.active, u.must_change_password,
                  u.last_login, u.last_login_ip, u.created_at,
                  (SELECT count(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > now()) AS sessions,
                  COALESCE((SELECT a.locked_until > now() FROM login_attempts a WHERE a.key = 'user:' || encode(sha256(u.username::bytea), 'hex')), false) AS locked"""


def _load_user(conn, user_id: int) -> dict:
    user = conn.execute(f"SELECT {USER_COLUMNS} FROM users u WHERE u.id = %s", (user_id,)).fetchone()
    if not user:
        raise HTTPException(404, "User not found")
    return user


def _guard_admin_access(conn, me_id: int, target_id: int, action: str) -> None:
    """Refuse anything that could leave nobody able to manage users."""
    if target_id == me_id:
        raise HTTPException(400, f"You can't {action} your own account")
    # Row locks stop two admins demoting each other at the same moment.
    admins = conn.execute("SELECT id FROM users WHERE role = 'admin' AND active ORDER BY id FOR UPDATE").fetchall()
    if not [a for a in admins if a["id"] != target_id]:
        raise HTTPException(400, "At least one active admin is required")


@users_router.get("")
def list_users():
    with pool.connection() as conn:
        return conn.execute(f"SELECT {USER_COLUMNS} FROM users u ORDER BY u.username").fetchall()


@users_router.post("", status_code=201)
def create_user(req: UserCreate):
    username = normalize_username(req.username)
    audit.note(target=username, detail=f"Role {req.role}")
    check_policy(req.password, username)
    try:
        with pool.connection() as conn:
            uid = conn.execute(
                """INSERT INTO users (username, full_name, password_hash, role, must_change_password)
                   VALUES (%s, %s, %s, %s, %s) RETURNING id""",
                (username, (req.full_name or "").strip() or None, hash_password(req.password),
                 req.role, req.must_change_password),
            ).fetchone()["id"]
            return _load_user(conn, uid)
    except psycopg.errors.UniqueViolation:
        raise HTTPException(409, f"User '{username}' already exists")


@users_router.put("/{user_id}")
def update_user(user_id: int, req: UserUpdate, request: Request):
    fields = req.model_dump(exclude_unset=True)
    me_id = request.state.user["id"]
    with pool.connection() as conn:
        user = _load_user(conn, user_id)
        audit.note(target=user["username"])
        demoting = "role" in fields and fields["role"] != user["role"]
        disabling = fields.get("active") is False and user["active"]
        if demoting or disabling:
            _guard_admin_access(conn, me_id, user_id, "change the role of or deactivate")
        if "full_name" in fields:
            fields["full_name"] = (fields["full_name"] or "").strip() or None
        if "role" in fields and fields["role"] is None:
            del fields["role"]
        if "active" in fields and fields["active"] is None:
            del fields["active"]
        audit.note(detail=audit.changes(user, fields))
        if fields:
            sets = ", ".join(f"{k} = %s" for k in fields)
            conn.execute(f"UPDATE users SET {sets}, updated_at = now() WHERE id = %s", (*fields.values(), user_id))
        if demoting or disabling:
            revoke_sessions(conn, user_id)
        return _load_user(conn, user_id)


@users_router.post("/{user_id}/reset-password")
def reset_password(user_id: int, req: PasswordReset, request: Request):
    if user_id == request.state.user["id"]:
        raise HTTPException(400, "Use Change password for your own account")
    with pool.connection() as conn:
        user = _load_user(conn, user_id)
        audit.note(target=user["username"])
        check_policy(req.password, user["username"])
        conn.execute(
            "UPDATE users SET password_hash = %s, must_change_password = %s, updated_at = now() WHERE id = %s",
            (hash_password(req.password), req.must_change_password, user_id),
        )
        revoke_sessions(conn, user_id)
        conn.execute("DELETE FROM login_attempts WHERE key = %s", (_user_key(user["username"]),))
    return {"reset": True}


@users_router.post("/{user_id}/unlock")
def unlock_user(user_id: int):
    with pool.connection() as conn:
        user = _load_user(conn, user_id)
        audit.note(target=user["username"])
        conn.execute("DELETE FROM login_attempts WHERE key = %s", (_user_key(user["username"]),))
    return {"unlocked": True}


@users_router.post("/{user_id}/sign-out")
def sign_out_user(user_id: int, request: Request):
    if user_id == request.state.user["id"]:
        raise HTTPException(400, "Use Sign out for your own session")
    with pool.connection() as conn:
        audit.note(target=_load_user(conn, user_id)["username"])
        revoke_sessions(conn, user_id)
    return {"signed_out": True}


@users_router.delete("/{user_id}", status_code=204)
def delete_user(user_id: int, request: Request):
    with pool.connection() as conn:
        audit.note(target=_load_user(conn, user_id)["username"])
        _guard_admin_access(conn, request.state.user["id"], user_id, "delete")
        conn.execute("DELETE FROM users WHERE id = %s", (user_id,))


# ---------------------------------------------------------------- recovery CLI

def _cli_reset(username: str) -> int:
    password = secrets.token_urlsafe(12)
    pool.open(wait=True, timeout=30)
    try:
        with pool.connection() as conn:
            row = conn.execute(
                """UPDATE users SET password_hash = %s, must_change_password = true, active = true, updated_at = now()
                   WHERE username = %s RETURNING id""",
                (hash_password(password), username.strip().lower()),
            ).fetchone()
            if not row:
                print(f"No such user: {username}", file=sys.stderr)
                return 1
            revoke_sessions(conn, row["id"])
            conn.execute("DELETE FROM login_attempts WHERE key = %s", (_user_key(username.strip().lower()),))
        audit.record(audit.SYSTEM, "users", "Reset password", username.strip().lower(), "From the server command line")
    finally:
        pool.close()
    print(f"Temporary password for {username}: {password}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "reset":
        sys.exit("usage: python -m app.auth reset <username>")
    sys.exit(_cli_reset(sys.argv[2]))
