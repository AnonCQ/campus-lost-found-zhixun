"""
SQLAlchemy Database Engine & Session Management
Supports SQLite (local default, zero config) and MySQL (via DATABASE_URL).
"""

from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import declarative_base, sessionmaker
from backend.config import DATABASE_URL

is_sqlite = DATABASE_URL.startswith("sqlite")

connect_args = {"check_same_thread": False} if is_sqlite else {}
engine = create_engine(
    DATABASE_URL,
    connect_args=connect_args,
    pool_pre_ping=True,
    future=True,
)

if is_sqlite:
    @event.listens_for(engine, "connect")
    def _set_sqlite_pragma(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine, future=True)
Base = declarative_base()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def init_db():
    from backend import models  # noqa: F401
    Base.metadata.create_all(bind=engine)
    # Lightweight additive column migration for existing SQLite databases
    if is_sqlite:
        migrations = {
            "items": [
                ("detected_objects", "JSON"),
                ("visual_description", "TEXT"),
            ],
            "recognition_tasks": [
                ("detected_objects", "JSON"),
                ("visual_description", "TEXT"),
            ],
            "claims": [
                ("handover_mode", "VARCHAR(32)"),
                ("meeting_note", "VARCHAR(200)"),
            ],
        }
        with engine.begin() as conn:
            for table, cols in migrations.items():
                existing_cols = {
                    row[1]
                    for row in conn.execute(text(f"PRAGMA table_info({table})")).fetchall()
                }
                for col_name, col_type in cols:
                    if col_name not in existing_cols:
                        conn.execute(
                            text(f"ALTER TABLE {table} ADD COLUMN {col_name} {col_type}")
                        )
