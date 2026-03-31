# flake8: noqa
# Patched version of tenant_to_brand.py
# Original bug: needs_migration() returns True on fresh installs where
# django_migrations exists (from a partial first boot) but authentik_brands
# hasn't migrated yet — then run() crashes because authentik_tenants_tenant
# does not exist on fresh 2024.10+ installs.
# Fix: check that the source table exists before attempting the rename.
from lifecycle.migrate import BaseMigration

SQL_STATEMENT = """
BEGIN TRANSACTION;
ALTER TABLE authentik_tenants_tenant RENAME TO authentik_brands_brand;
UPDATE django_migrations SET app = replace(app, 'authentik_tenants', 'authentik_brands');
UPDATE django_content_type SET app_label = replace(app_label, 'authentik_tenants', 'authentik_brands');
COMMIT;
"""


class Migration(BaseMigration):
    def needs_migration(self) -> bool:
        self.cur.execute(
            "select * from information_schema.tables where table_name = 'django_migrations';"
        )
        # No migration table, assume new installation
        if not bool(self.cur.rowcount):
            return False
        # If the source tenant table doesn't exist, this is a fresh install —
        # authentik_brands_brand will be created directly by Django migrations.
        self.cur.execute(
            "select * from information_schema.tables where table_name = 'authentik_tenants_tenant';"
        )
        if not bool(self.cur.rowcount):
            return False
        self.cur.execute("select * from django_migrations where app = 'authentik_brands';")
        return not bool(self.cur.rowcount)

    def run(self):
        self.cur.execute(SQL_STATEMENT)
