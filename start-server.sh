#!/bin/bash
cd "$(dirname "$0")"
exec node server/index.js >> /tmp/wealth-server.log 2>&1
