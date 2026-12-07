#!/bin/sh
# Replace bearer tokens and key=value secrets with <REDACTED>.
sed -E 's/(Bearer |token=|key=)[A-Za-z0-9._-]+/\1<REDACTED>/g'
