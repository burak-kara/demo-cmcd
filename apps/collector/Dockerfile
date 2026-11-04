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

# The collector image. Build it from the repository root, with the submodule checked out: the
# collector depends on vendor/moqtail by path (.dockerignore keeps the context to what it needs).
#
#   docker build -f apps/collector/Dockerfile --build-arg COMMIT="$(git rev-parse --short HEAD)" .

FROM rust:1.93-slim-trixie AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY vendor/moqtail vendor/moqtail
COPY apps/collector apps/collector
# The build has no .git, so build.rs takes the commit it reports from here.
ARG COMMIT=unknown
RUN CMCD_COLLECTOR_COMMIT="$COMMIT" cargo build --release --locked -p cmcd-collector

FROM debian:trixie-slim
# The relay's certificate (--relay-url) is checked against the system CA store.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/cmcd-collector /usr/local/bin/cmcd-collector
USER 65532:65532
EXPOSE 4443/udp
ENTRYPOINT ["cmcd-collector"]
