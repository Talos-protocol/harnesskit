#!/bin/sh
# Run one test file and propagate its exit code.
exec node --test "$1"
