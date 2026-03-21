#!/bin/bash
# Creates the 'noco' database for NocoDB metadata on first Postgres init.
# Runs automatically from /docker-entrypoint-initdb.d/ on a fresh volume.
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -c "SELECT 'CREATE DATABASE noco'\
      WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'noco')\gexec"
