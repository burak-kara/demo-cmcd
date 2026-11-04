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

# The web app image: the built page, served over plain HTTP on port 80 by Caddy. The production
# stack's Caddy (deploy/compose.prod.yaml) ends TLS in front of it. Build it from the repository
# root, with the submodule checked out:
#
#   docker build -f apps/web/Dockerfile --build-arg COMMIT="$(git rev-parse --short HEAD)" .
#
# The page needs no settings: its collector field starts at the host that serves it
# (apps/web/src/config.ts).

FROM node:22-trixie-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY vendor/moqtail/libs/moqtail-ts vendor/moqtail/libs/moqtail-ts
COPY packages packages
COPY apps/web apps/web
RUN npm ci
RUN npm run setup && npm run build:packages
ARG COMMIT=unknown
RUN VITE_BUILD_COMMIT="$COMMIT" npm --workspace web run build

FROM caddy:2.10.2
COPY apps/web/docker/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/apps/web/dist /srv
EXPOSE 80
