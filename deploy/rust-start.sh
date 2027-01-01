#!/bin/sh
set -eu

snatch-api migrate
exec snatch-api
