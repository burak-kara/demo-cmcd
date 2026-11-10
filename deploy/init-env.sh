#!/bin/sh
# Copyright 2026 The MOQtail Authors
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Writes deploy/.env.production for the production stack (compose.prod.yaml) from
# .env.production.example: the host name and email given, and a random password for each
# *_PASSWORD. Never overwrites the file: its passwords are in ClickHouse's volume already.
#
#   deploy/init-env.sh <host name> <email>
set -eu

if [ $# -ne 2 ]; then
  echo "usage: $0 <host name> <email>" >&2
  exit 2
fi
dir=$(dirname "$0")
target="$dir/.env.production"
if [ -e "$target" ]; then
  echo "$target exists; not overwriting it" >&2
  exit 1
fi

# 24 random bytes as hex: no character needs quoting in the env file or in a URL.
password() {
  od -An -tx1 -N24 /dev/urandom | tr -d ' \n'
}

umask 077
while IFS= read -r line; do
  case "$line" in
    CMCD_HOST=) echo "CMCD_HOST=$1" ;;
    ACME_EMAIL=) echo "ACME_EMAIL=$2" ;;
    *_PASSWORD=) echo "$line$(password)" ;;
    *) echo "$line" ;;
  esac
done < "$dir/.env.production.example" > "$target"
echo "wrote $target"
