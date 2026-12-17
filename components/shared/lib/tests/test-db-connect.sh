#!/bin/bash

# =================================================================
# Integration Test Runner for the Database Service
# =================================================================
# This script configures and runs the multi-process integration test
# against a LIVE, RUNNING database instance.
#
# INSTRUCTIONS:
# 1.  Fill in the connection details for the database you want to test below.
# 2.  Make this script executable: `chmod +x test-db-connect.sh`
# 3.  Run the script: `./test-db-connect.sh`
# =================================================================

echo "Setting up environment for LIVE database integration test..."

# --- Configure ArangoDB Connection ---
export ARANGO_URL="http://localhost:8529"
export ARANGO_DB="test-node-services"
export ARANGO_USER="root"
export ARANGO_PASSWORD="test" # <-- IMPORTANT: SET YOUR PASSWORD

# --- Run the Test ---
echo "Starting integration test against ArangoDB..."
echo "--------------------------------------------------"

node stress-test.js

# --- Cleanup ---
echo "--------------------------------------------------"
echo "Test run complete. Unsetting environment variables."

unset ARANGO_URL
unset ARANGO_DB
unset ARANGO_USER
unset ARANGO_PASSWORD
