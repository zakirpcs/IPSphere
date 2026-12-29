"""Saved filters: named searches on the Inventory, Alerts and Activity pages.

Each belongs to the user who saved it and follows them to any browser.
Operators and admins can share one with everyone; others see it but only its
owner (or an admin) can change or delete it. Viewers save private ones, so the
auth middleware lets every role write here (see auth.SELF_SERVICE).

Only the known filter keys of each page are stored, as short strings.
"""

from typing import Literal

import psycopg
from psycopg.types.json import Jsonb
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

from . import audit
from .database import pool

router = APIRouter(prefix="/api/saved-filters", tags=["Saved filters"])

Page = Literal["inventory", "alerts", "activity"]
KEYS = {
    "inventory": ("q", "subnet_id", "category"),
    "alerts": ("q", "state", "kind"),
    "activity": ("q", "category", "outcome", "since", "until"),
}
ADMIN_PAGES = {"activity"}       # the page itself is admins only
MAX_PER_USER = 100

MIGRATIONS = """
CREATE TABLE IF NOT EXISTS saved_filters (
    id          SERIAL PRIMARY KEY,
    user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page        TEXT NOT NULL,
    name        TEXT NOT NULL,
    params      JSONB NOT NULL,
    shared      BOOLEAN NOT NULL DEFAULT false,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, page, name)
);
"""


def migrate() -> None:
    with pool.connection() as conn:
        conn.execute(MIGRATIONS)


class FilterIn(BaseModel):
    page: Page
    name: str = Field(..., min_length=1, max_length=60)
    params: dict[str, str] = Field(..., max_length=10)
    shared: bool = False

    @field_validator("name")
    @classmethod
    def strip_name(cls, v):
        v = " ".join(v.split())
        if not v:
            raise ValueError("Give the filter a name")
        return v


class FilterUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=60)
    params: dict[str, str] | None = Field(None, max_length=10)
    shared: bool | None = None


def _clean(page: str, params: dict) -> dict:
    unknown = set(params) - set(KEYS[page])
    if unknown:
        raise HTTPException(400, f"Unknown filter {', '.join(sorted(unknown))} for this page")
    out = {k: v.strip() for k, v in params.items() if v and v.strip()}
    if any(len(v) > 200 for v in out.values()):
        raise HTTPException(400, "A filter value is longer than 200 characters")
    if not out:
        raise HTTPException(400, "Set a search or filter first: there's nothing to save")
    return out


def _check_page(user: dict, page: str) -> None:
    if page in ADMIN_PAGES and user["role"] != "admin":
        raise HTTPException(403, "Only admins can use the Activity page")


def _check_share(user: dict, shared: bool | None) -> None:
    if shared and user["role"] == "viewer":
        raise HTTPException(403, "Viewers can save filters for themselves only")


COLUMNS = """f.id, f.page, f.name, f.params, f.shared, f.updated_at, u.username AS owner, f.user_id"""


def _out(row: dict, user: dict) -> dict:
    mine = row.pop("user_id") == user["id"]
    return {**row, "mine": mine, "can_edit": mine or (row["shared"] and user["role"] == "admin")}


@router.get("")
def list_filters(page: Page, request: Request):
    user = request.state.user
    _check_page(user, page)
    with pool.connection() as conn:
        rows = conn.execute(
            f"""SELECT {COLUMNS} FROM saved_filters f JOIN users u ON u.id = f.user_id
                WHERE f.page = %s AND (f.user_id = %s OR f.shared)
                ORDER BY (f.user_id = %s) DESC, lower(f.name)""", (page, user["id"], user["id"])).fetchall()
    return [_out(r, user) for r in rows]


def _get(conn, filter_id: int, user: dict) -> dict:
    row = conn.execute(f"SELECT {COLUMNS} FROM saved_filters f JOIN users u ON u.id = f.user_id WHERE f.id = %s",
                       (filter_id,)).fetchone()
    if not row or not (row["user_id"] == user["id"] or row["shared"]):
        raise HTTPException(404, "Saved filter not found")
    if row["user_id"] != user["id"] and not (row["shared"] and user["role"] == "admin"):
        raise HTTPException(403, f"This filter belongs to {row['owner']}: only they or an admin can change it")
    return row


@router.post("", status_code=201)
def create_filter(req: FilterIn, request: Request):
    user = request.state.user
    _check_page(user, req.page)
    _check_share(user, req.shared)
    params = _clean(req.page, req.params)
    audit.note(target=req.name, detail=f"{req.page}{' · shared' if req.shared else ''}")
    with pool.connection() as conn:
        n = conn.execute("SELECT count(*) AS n FROM saved_filters WHERE user_id = %s", (user["id"],)).fetchone()["n"]
        if n >= MAX_PER_USER:
            raise HTTPException(400, f"You have {MAX_PER_USER} saved filters already: delete some first")
        try:
            fid = conn.execute(
                "INSERT INTO saved_filters (user_id, page, name, params, shared) VALUES (%s, %s, %s, %s, %s) RETURNING id",
                (user["id"], req.page, req.name, Jsonb(params), req.shared)).fetchone()["id"]
        except psycopg.errors.UniqueViolation:
            raise HTTPException(409, f"You already have a filter called “{req.name}”")
        return _out(_get(conn, fid, user), user)


@router.put("/{filter_id}")
def update_filter(filter_id: int, req: FilterUpdate, request: Request):
    user = request.state.user
    with pool.connection() as conn:
        row = _get(conn, filter_id, user)
        _check_page(user, row["page"])
        if req.shared is not None and row["user_id"] != user["id"] and req.shared != row["shared"]:
            raise HTTPException(403, "Only the owner can share or unshare a filter")
        _check_share(user, req.shared)
        sets, args = [], []
        if req.name is not None:
            name = " ".join(req.name.split())
            if not name:
                raise HTTPException(400, "Give the filter a name")
            sets.append("name = %s"); args.append(name)
        if req.params is not None:
            sets.append("params = %s"); args.append(Jsonb(_clean(row["page"], req.params)))
        if req.shared is not None:
            sets.append("shared = %s"); args.append(req.shared)
        audit.note(target=row["name"], detail=", ".join(s.split(" =")[0] for s in sets) or "No changes")
        if sets:
            try:
                conn.execute(f"UPDATE saved_filters SET {', '.join(sets)}, updated_at = now() WHERE id = %s",
                             [*args, filter_id])
            except psycopg.errors.UniqueViolation:
                raise HTTPException(409, f"You already have a filter called “{req.name}”")
        return _out(_get(conn, filter_id, user), user)


@router.delete("/{filter_id}", status_code=204)
def delete_filter(filter_id: int, request: Request):
    user = request.state.user
    with pool.connection() as conn:
        row = _get(conn, filter_id, user)
        audit.note(target=row["name"], detail=f"{row['page']}, saved by {row['owner']}")
        conn.execute("DELETE FROM saved_filters WHERE id = %s", (filter_id,))
