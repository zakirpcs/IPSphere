import os

from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

DATABASE_URL = os.getenv(
    "DATABASE_URL", "postgresql://ipsphere:ipsphere@db:5432/ipsphere"
)

# Opened in the FastAPI lifespan. `with pool.connection() as conn:` commits on
# success and rolls back on exception.
pool = ConnectionPool(
    DATABASE_URL,
    min_size=1,
    max_size=10,
    kwargs={"row_factory": dict_row},
    open=False,
)
